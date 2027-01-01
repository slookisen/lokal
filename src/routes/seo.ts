/**
 * SEO Frontend Routes v2 — Professional server-rendered HTML pages
 *
 * Complete redesign: consumer-first landing page, rich producer profiles,
 * modern city pages, clean search results. All pages include Schema.org
 * markup for Google Rich Results.
 *
 * Routes:
 *   GET /                     → Landing page with search, categories, featured producers
 *   GET /sok?q=...            → Search results page
 *   GET /:city                → City page with all producers in that city
 *   GET /produsent/:slug      → Individual producer profile page
 *   GET /personvern            → Privacy policy (GDPR)
 *   GET /kjopsvilkar           → Terms of purchase + refund rules (rfb-kjopsvilkar.ts)
 *   GET /for-produsenter       → «Slik fungerer … for produsenter» FAQ (rfb-for-produsenter.ts; FOR_PRODUSENTER_PAGE_ENABLED)
 *   GET /sitemap.xml          → Dynamic sitemap for Google
 *   GET /robots.txt           → Crawl instructions
 */

import { resolveSitemapCacheTtlMs, logSlowSitemap } from "./sitemap-cache-util";
import express, { Router, Request, Response, NextFunction } from "express";
import { createHash } from "node:crypto";
import { RFB_CHATGPT_APP_URL, RFB_CLAUDE_CONNECTOR_URL } from "../config/distribution-channels";
import { marketplaceRegistry, PRODUCT_CATEGORY_KEYWORDS, isPlaceWord, sameCategoryKey, type DiscoverMeta } from "../services/marketplace-registry";
import { safeHonestCatalogCount } from "../services/honest-count";
import { resolveRouteIntent } from "../services/route-intent";
import { productAutoSyncEnabled } from "../services/product-import/auto-sync";
import { knowledgeService, productPriceText, parseProductPrice, OWNER_PRODUCT_SOURCES, publicOwnerAboutText } from "../services/knowledge-service";
import { formatVariantList } from "../services/product-variants";
import { catalogNameNorm, softStockByNameNorm, stockSoftExpiryBuyerText, type SoftStockFields } from "../services/stock-soft-expiry";
import { containsOrganicClaim } from "../services/organic-claims";
import { publicFieldChoices, publicFieldChoicesForMany, withoutHiddenFields, hidesAddress, hidesPrices, debioSwitchOffAgentIds, affiliationsPageMode, categoriesSwitchOffAgentIds } from "../owner-features/enforce";
import { producerAffiliationRows } from "../services/producer-affiliations";
import { debioApprovalText, debioProcessText, debioRegisterSyncEnabled, finnokoSearchUrl, readDebioStatusRow } from "../services/debio-approval";
import { publicCountsShown } from "../services/public-stats-threshold";
import { emailRevealGuardEnabled, emailRevealTrapRetryAfterSeconds, isCcBotUserAgent, revealEmailFor } from "../services/email-reveal-guard";
import { redactEmailsInText } from "../services/email-text-redact";
import { EMAIL_TRAP_ROBOTS_DISALLOW, EMAIL_TRAP_ROUTE_PATHS, emailTrapHandler, emailTrapLinkFor } from "../services/email-reveal-trap";
import {
  CONTACT_FORM_EMAIL_MAX, CONTACT_FORM_HONEYPOT_FIELD, CONTACT_FORM_MESSAGE_MAX, CONTACT_FORM_NAME_MAX,
  buildContactFormMail, contactFormEnabled, contactFormHoneypotFilled, contactFormRateCheck, contactFormRecordSend,
  isContactFormOnly, logContactFormEvent, withContactFormOnlyProducerEmailNull, sendContactFormMail, validateContactFormInput, type ContactFormField,
} from "../services/contact-form-only";
// dev-request 2026-10-17-integrasjonstest-oppfolging, I-G: knowledge list
// fields read by type (see "knowledge fields read by type" below).
import { textEntries } from "../utils/text-entries";
// Server values written into the producer page's inline <script> (agentId and
// its language strings) go through serializeJsonForScript(), so a value with
// "</script>" or "<!--<script>" cannot end or swallow the element; for the
// UUIDs and fixed texts they hold today the bytes are unchanged (FUNN
// rfb-seo-ra-json-stringify-inline, lokal#1105 review). The JSON-LD in
// shell() keeps its own `<` escape: moving it would change bytes (`&`).
import { serializeJsonForScript } from "../services/safe-script-json";
import { getConfig } from "../config/vertical-config";
import { renderKjopsvilkarContent, KJOPSVILKAR_PATH } from "./rfb-kjopsvilkar";
import { shoppingPlannerEnabled } from "../services/shopping-planner";
import { renderSlikRangererViRfb, slikRangererViMeta, SLIK_RANGERER_VI_PATH } from "./slik-rangerer-vi";
import { CLAIM_BANNER_REF, claimBannerText, isProdusentloftetEnabled, LOFTET_GREETING_CSS, loftetGreetingHtml } from "../services/produsentloftet";
import { renderForProdusenterPage, FOR_PRODUSENTER_PATH, forProdusenterPageCss, isForProdusenterPageEnabled, forProdusenterSitemapPaths, forProducersNavHref, buildForProdusenterFaqLd } from "./rfb-for-produsenter";
// A2A dev-request 2026-11-06-faq-fra-forsiden-begge-plattformer: «Spørsmål og
// svar» on the front page + menu/footer link, behind FOR_PRODUSENTER_PAGE_ENABLED.
import { FRONT_PAGE_FAQ_ANCHOR, FRONT_PAGE_FAQ_LABELS, RFB_FRONT_FAQ_QUESTIONS, RFB_FRONT_FAQ_CSS, pickFaqPairs, renderFrontPageFaqColumns } from "./front-page-faq";
import { renderProdusentvilkarContent } from "./rfb-produsentvilkar";
import { guideByPath, guideCss, guideFaqJsonLd, guidePaths, guideSitemapPaths, renderGuideContent } from "./produsentguider";
import { isProdusentguiderEnabled } from "../services/produsent-ai-flater";
import { PRODUSENTVILKAR_PATH } from "../config/producer-terms";
import { generalLimiter } from "../middleware/security";
import { geocodingService } from "../services/geocoding-service";
import { analyticsService, parseUserAgent, getVerticalFromHost } from "../services/analytics-service";
import { readSearchText, geocodeSearchPlace, discoveryQueryOf, outsideNorwayText, noProductMatchText } from "../services/rfb-search-reading";
import { runSokSearch } from "../services/rfb-sok-search";
import { rfbWebMcpScriptTags } from "../services/webmcp-flags";
import { isValidLatLng, resolveSearchRadiusKm, formatPlaceLabel } from "../utils/geo-query";
import { capFreeText } from "../utils/free-text";
import { getDb } from "../database/init";
import { conversationService, buildRequestMeta, thirdPersonAutoReply, AUTO_REPLY_MARKER, AUTO_REPLY_MARKER_LINE } from "../services/conversation-service";
import { withoutSellerEmailAlways } from "../services/conversation-email-guard";
import { isPublicQueryTerm } from "../services/a2a-traffic-classifier";
import { isHumanInitiatedUA } from "../services/traffic-classifier";
import { publicMessage } from "../utils/public-record";
import { getTrafficStats, getTrafficStatsSnapshot } from "../services/traffic-stats";
import { publicTrafficYearBlock, TRAFFIC_YEAR_KEYS, trafficYearCell, trafficYearLangOf, type TrafficYearKey } from "../services/traffic-year-compute";
import { aiDeliveriesYearPeriodLabel } from "../services/profile-year-compute";
import { isDisplayablePhone } from "../services/contact-normalizer";
import { isJunkDescription, stripInternalNotes, normalizeProse, readableProse } from "../services/description-quality";
import { getProfileActivity } from "../services/profile-activity-service";
import { recordAiPageDelivery } from "../services/profile-ai-deliveries";
import { recordAiProfileClick } from "../services/profile-ai-clicks";
import { aiClicksPfStatFor } from "../services/profile-ai-clicks-tile";
import { aiAttributionClientJs } from "../services/contact-ai-attribution";
import { searchTrafficClass } from "../services/search-tracking";
import {
  AI_DELIVERIES_LABEL, AI_DELIVERIES_SUBTITLE, aiDeliveriesCountingSince,
} from "../services/profile-ai-deliveries-compute";
import { slugify } from "../utils/slug";
import { rfbFooterTipsLinkHtml, rfbSearchTipsHtml } from "../services/profile-request-links";
import type { RequestPageRenderer } from "./profile-requests";
import { normalizeBmEventTime } from "../utils/bm-event-time";
// dev-request 2026-10-01-rfb-skjult-testprodusent-for-ordreflyt: ONE shared
// public-listability predicate (catalog_hidden fixture + RFB vertical).
import { HIDDEN_CONTACT_NOTE_NB, publicListableSql, isPubliclyListable, isAsPublicView, failsProducerRoleGate, isAgentIdPubliclyVisible, ownerPauseEnabled, ownerVisibilityEnforced, isProfileOwnerHidden, ownerHiddenChoices, ownerHiddenAgentIds, isAwaitingSelfRegisteredReview } from "../services/agent-visibility";
import { verifyOwnerSession, isVerifiedOwner } from "./owner-portal";
import { ownerShellLinks } from "../owner-ui/shell";
import { umbrellaHasContent, indexableUmbrellas, marketPlacesInUse, shownUmbrellaType } from "../services/umbrella-indexability";
import { lastMarketDay } from "../services/rfb-market-search";
// dev-request 2026-10-16-rfb-strukturerte-data-tredjepartsrating-og-places-treffvakt:
// rating markup, Offer return/shipping terms, the visible rating text and
// whether the producer page has Product nodes (S6 del B).
import { buildRatingJsonLd, buildOfferPolicyJsonLd, formatRatingDisplay, producerPageProductNodes } from "../services/structured-data-policy";
import { isHandelisteEnabled, buildHandelistePage, HANDELISTE_PATH_NO, HANDELISTE_PATH_EN, HANDELISTE_MAX_ITEMS, handelisteOrderHref, ORDER_BUTTON_LABEL } from "./handleliste-page";
import { handlelisteV2, handlelisteV2Shell } from "./rfb-handleliste-v2";
import { findProducerOrderables } from "../services/catalog-offers";
import { withAutoConfirmNotices } from "../services/order-auto-confirm";
import { isPaymentsEnabled, isPaymentsLifecycleActive } from "../services/payment-service";
import { renderBetalingContent, renderPrepaymentPrivacy, BETALING_PATH } from "./rfb-betaling";
import { isBuyerReceiptsEnabled } from "../services/order-receipt-service";
import {
  SALGSKANAL_CATEGORY_SLUGS,
  SALGSKANAL_CATEGORY_NAMES,
  saysOwnFarmShop,
  type SalgskanalCategorySlug,
} from "../services/salgskanal-matcher";
import { addUtmParams, withRequestQuery } from "../utils/url-utm";
// dev-request 2026-09-24-ai-sok-bli-svaret-rfb, slice B6: /mat/<kategori>/<sted>.
import {
  isRfbMatLandingEnabled,
  isMatLandingComboIndexable,
  matCategoryBySlug,
  matLandingPath,
  collectMatLandingCombos,
  buildMatLandingAnswerFirst,
  buildMatLandingFaqJsonLd,
  matCategoriesOf,
  matCategoryWord,
  matNationalPath,
  MAT_CATEGORIES,
  MAT_NATIONAL_MAX_ROWS,
  type MatCategory,
  type MatLandingCombo,
  type MatLandingChannels,
} from "../services/rfb-mat-landing";
import {
  buildPlaceEntries,
  fylkePlaces,
  isRfbPlaceLinksEnabled,
  isRfbGoodsLinksEnabled,
  goodsPagesForProducer,
  nearbyPlaces,
  placesInFylke,
  sameGoodsElsewhere,
  type GoodsAtPlace,
  type PlaceEntry,
} from "../services/rfb-place-links";
import {
  normalizeOpeningHours,
  parseOpeningHoursText,
  parseDayLabel,
  weekdaysLabel,
  entryDaysLabel,
  weekdayOfTodaysHours,
  openingStatusAt,
  isSeasonalEntry,
  clockTime,
  WEEKDAY_NAMES,
  type OpeningHoursEntry,
} from "../utils/opening-hours";
import { INDEXNOW_KEY } from "../services/indexnow-service";
import { t, htmlLangAttr, ogLocale, localizedPath, isSvLocaleEnabled, type Lang, isLangCookieRedirectEnabled } from "../i18n/t";
import { rfbLangSessionMiddleware } from "../i18n/middleware";
import { translateProductName, translateDeliveryTerm, type TranslateProductNameOptions } from "../i18n/product-glossary";
import {
  HVORDAN_DET_FUNGERER_PATH, MARKEDSNETTVERK_ANCHOR, MARKEDSNETTVERK_PATH, RFB_FORSIDE_V2_CSS, SALGSKANAL_ANCHOR, SLIK_TELLER_VI_PATH, V2_BROWSE_CSS, V2_CATEGORY_EMOJI,
  V2_FOOTER_LABELS, V2_FOOTER_TAGLINE, V2_NAV_CSS, V2_PAGE_CSS, V2_SEARCH_CSS, applyV2FooterLinks, dailySelection, hasTradeWords, hvordanDescription, isRfbForsideV2Enabled, markedsnettverkMeta, markedsnettverkWords, osloDayIndex,
  renderHvordanDetFungerer, renderMarkedsnettverk, renderRfbForsideV2, renderSlikTellerVi, renderSokStart, slikTellerViMeta, slikTellerViSumLine, sokStartHeading, sokStartLede, rfbForsideV2Text, v2PeriodText,
  type V2Lang, type V2Producer, type V2Question,
} from "./rfb-forside-v2";
import { renderRfbForsideV3, rfbForsideV3Css } from "./rfb-forside-v3";
import { nyeForsiderPreloads } from "./rfb-nye-forsider-grunn";
import { renderRfbProfilV2, rfbProfilV2Css } from "./rfb-profil-v2";
import { listSearchForm, renderRfbListeV2, rfbListerV2Css, type ListRow } from "./rfb-lister-v2";
import { mapboxAttribution } from "../services/mapbox-attribution";
import { nettverkV2Css, reiseV2Css, renderNettverkV2, renderReiseV2, rfbSiderV2Css, rfbSideV2, type SideV2 } from "./rfb-sider-v2";
import { PROFIL_TEKST, VEIEN_TEKST } from "./rfb-undersider-tekster";
import { googleRouteUrl, VEIEN_LINK_ID, veienPanel } from "./rfb-veien-felt";
import { isVeienDitEnabled } from "../services/veien-dit-service";
import { isCartContactSweepLive } from "../services/cart-contact-sweep";
import { kart3dEntryUrl } from "../services/rfb-kart-filer";
import { mapNeighbours } from "../services/rfb-kart";
import { DELER_EN, REISE_EN, tekster, type SideLang } from "./rfb-engelske-tekster";
import { groundUrl } from "../services/rfb-terreng";
import { conversationOfTheDayIn } from "../services/rfb-samtale";
import { inNewLook, isNyeForsiderPreview, isRfbHandelV2Enabled, isRfbListerV2Enabled, isRfbProfilV2Enabled, isRfbSiderV2Enabled, isRfbSmasiderV2Enabled, RFB_FOR_PRODUSENTER_V2_FLAG, RFB_FORSIDE_V3_FLAG } from "../services/rfb-nye-forsider-flags";
import { getsNewPage, isPartlyOpen } from "../services/rfb-andel";
import { RFB_PREVIEW_BADGE } from "../middleware/rfb-forhandsvisning";
import { isRfbAiSjekkEnabled, isRfbProfileRequestsEnabled } from "../services/veier-inn-flags";
import { forProdusenterV2Css, SELGER_LOGIN_HREF } from "./rfb-for-produsenter-v2";
import { reviewedQuestionKey, reviewedQuestionKeys } from "../config/forside-ekte-sporsmal";
import { getPublishedProfileTranslationsBulk } from "../services/profile-translations";
import { fieldHasOnlyInferenceSources } from "../services/cross-source-validator";
import { getPublishedProfileTranslations } from "../services/profile-translations";
// dev-request 2026-10-17-integrasjonstest-oppfolging, I-E: visible FAQ from the
// FAQPage object (SD-01) and fylke-named place pages (SD-02).
import { faqPairsFromJsonLd, renderFaqSection } from "../services/faq-section";
import { normaliseFylke, EQUIVALENCE_CLASSES } from "../services/norway-fylke";
import { placeByName, producerPlaceFylke, type PlaceCoord } from "../services/producer-fylke";
import {
  parseIsoOrSqlite,
  formatUpdatedPrettyNo,
  formatUpdatedPretty,
  titleFreshnessSuffix,
  sitemapHintsForStatus,
  lastmodForDate,
} from "../utils/freshness";

const router = Router();

// S-A4 (dev-request 2026-09-09-epost-eksponering-skjerming-mot-masseinnhosting):
// the e-mail trap path, first so no catch-all (/:citySlug) takes it. Switch
// EMAIL_REVEAL_GUARD_RFB off → next() (the app's ordinary 404, as on main).
router.get(EMAIL_TRAP_ROUTE_PATHS, emailTrapHandler("rfb"));
// Daniel 2026-09-03: the language a person chose follows them across pages
// (session cookie; URL still wins; off unless LANG_COOKIE_REDIRECT_ENABLED).
// Mounted on THIS router so it is scoped to the RFB host by construction.
router.use(rfbLangSessionMiddleware);

// ─── Helpers ────────────────────────────────────────────────



function escapeHtml(text: string): string {
  if (!text) return "";
  return String(text).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

// Repairs a string destined for <meta name="description">/og:description/
// twitter:description before it's escaped. Producer-reported bug (Olestølen
// Mikroysteri, 2026-07): the live meta description ended "...opplevelser p�" —
// a Unicode replacement character (U+FFFD) landing in a DB-stored description,
// almost certainly from a byte-level cut through a multi-byte UTF-8 character
// (æ/ø/å are 2-byte UTF-8 in a JS string, so a byte-offset slice — as opposed
// to a JS string .slice()/.substring(), which is code-unit safe — can chop one
// in half). We don't know every upstream write path that could reintroduce a
// "�", so this is a render-time safety net: strip a trailing run of "�" (and
// any dangling partial word left behind) so a corrupted DB value never reaches
// a live meta tag, no matter how it got corrupted. Leading/interior "�" runs
// are also collapsed defensively, though the reported bug was trailing-only.
//
// dev-request 2026-07-01-cs-corrections-profile-quality item C (catalog-wide
// truncation sweep): exported so the admin cleanup endpoint in
// admin-knowledge.ts can reuse this EXACT repair logic as the one-time DB
// backfill for rows already corrupted before this render-time guard (and the
// write-time gate) existed. Do not duplicate this logic elsewhere — import it.
//
// dev-request 2026-07-11 truncation-sweep fix-up: the trailing-run regex is
// also exported on its own (TRAILING_REPLACEMENT_CHAR_REGEX). Both helpers now
// live in the dependency-free ../utils/meta-description module (extracted so
// admin-knowledge.ts's sweep can reuse them WITHOUT importing this heavyweight
// route module — see that file's header for the isolated-CI-hang it fixed).
// Imported for internal use below AND re-exported so existing importers of
// `./seo` keep their API unchanged.
import { safeMetaDescription, TRAILING_REPLACEMENT_CHAR_REGEX } from "../utils/meta-description";
export { safeMetaDescription, TRAILING_REPLACEMENT_CHAR_REGEX };
import { formatAddressLine } from "../utils/address-format";
import { aboutAsMetaDescription, nameForPlaceSentence, networkNameWithTowns } from "../utils/page-meta";
export { aboutAsMetaDescription, nameForPlaceSentence };
import { isOwnerSessionSlidingEnabled, ownerSessionIdleDays, ownerSessionMaxDays } from "../services/owner-session-sliding";
export { formatAddressLine };
// dev-request 2026-07-25-reisesok…, Fase 2c — the /reise corridor page.
import { CAPPED_STRAIGHT_LINE_PROVIDER, corridorSearch, DEFAULT_MAX_DETOUR_KM } from "../services/route-corridor-service";
// A2A dev-request 2026-10-08-juridisk-info-nettsteder-agentplatform-as (+T1–T3):
// the operator facts (footer line, /kontakt facts, /personvern controller,
// JSON-LD parentOrganization) all come from COMPANY_INFO via these helpers;
// the front page's Organization from config/brand-entities.ts (G3-S1).
import {
  companyContactBlockHtml,
  companyControllerSentenceHtml,
  companyFooterLineHtml,
  organizationJsonLd,
  toSiteLang,
} from "../services/company-legal";

const BASE_URL = process.env.BASE_URL || "https://rettfrabonden.com";

const CITY_COORDS: Record<string, { lat: number; lng: number }> = {
  oslo: { lat: 59.91, lng: 10.75 },
  bergen: { lat: 60.39, lng: 5.32 },
  trondheim: { lat: 63.43, lng: 10.40 },
  stavanger: { lat: 58.97, lng: 5.73 },
  kristiansand: { lat: 58.15, lng: 7.99 },
  tromso: { lat: 69.65, lng: 18.96 },
  drammen: { lat: 59.74, lng: 10.20 },
  fredrikstad: { lat: 59.22, lng: 10.93 },
  bodo: { lat: 67.28, lng: 14.40 },
  alesund: { lat: 62.47, lng: 6.15 },
};

const MONTH_NAMES = ["", "Jan", "Feb", "Mar", "Apr", "Mai", "Jun", "Jul", "Aug", "Sep", "Okt", "Nov", "Des"];
const MONTH_NAMES_EN = ["", "Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const MONTH_NAMES_SV = ["", "Jan", "Feb", "Mar", "Apr", "Maj", "Jun", "Jul", "Aug", "Sep", "Okt", "Nov", "Dec"];
/**
 * A day key in the page language: "sat", "saturday" and "Lørdag" are
 * "Saturday" on /en. Enrichment stores ranges as one row ("mon-sun",
 * "mon-fri", "man-fre"): live on Gvarv 2026-09-03 the raw key rendered in
 * BOTH languages, so a range of known days renders "Monday–Sunday" /
 * "Mandag–Søndag". Anything else is shown as written. The day tables
 * and the range rule live in utils/opening-hours.ts since slice I-H, shared
 * with lokal_info, the A2A auto-reply and "open now". The hours card no
 * longer calls this (it uses entryDaysLabel); kept, as a thin wrapper, for
 * backwards compatibility with callers and tests that import it.
 */
export function dayName(key: string, lang: Lang): string {
  const days = parseDayLabel(key || "");
  return days ? weekdaysLabel(days, WEEKDAY_NAMES[lang]) : key;
}
export function monthAbbr(m: number, lang: Lang): string {
  const arr = lang === "en" ? MONTH_NAMES_EN : lang === "sv" ? MONTH_NAMES_SV : MONTH_NAMES;
  return arr[m] || String(m);
}

/** The rows whose description applyPublishedTranslations() has put in English. */
const inEnglish = new WeakSet<object>();

/**
 * Daniel 2026-09-03: related/featured/search/city/category cards on /en showed
 * Norwegian descriptions — the cards read agents.description straight from
 * the row, never the translation store. Swap in the PUBLISHED translation of
 * description/about where one exists (bulk, one query per list). Respects the
 * serve flag through getPublishedProfileTranslationsBulk (returns {} when
 * off), so with the flag off every list renders byte-identically. Norwegian:
 * no-op. Returns copies of the rows it changes, so use what it returns: the
 * rows are often the registry's own, shared for a minute with the Norwegian
 * pages and the answers to assistants. `knowledgeById` is the caller's own map,
 * and gets copies too.
 */
export function applyPublishedTranslations<T extends { id: string; description?: string | null; about?: string | null }>(
  rows: T[],
  lang: Lang,
  knowledgeById?: Map<string, { about?: string | null }>,
): T[] {
  if (lang === "no" || !rows.length) return rows;
  let map: Map<string, Record<string, string>>;
  try {
    map = getPublishedProfileTranslationsBulk(getDb(), "rfb", "agent", rows.map((r) => r.id), lang);
  } catch (e) {
    console.error("[seo] applyPublishedTranslations failed — cards keep Norwegian:", e);
    return rows;
  }
  return rows.map((row) => {
    const t = map.get(row.id);
    if (!t) return row;
    const r = { ...row };
    if (t.description && r.description) { r.description = t.description; if (lang === "en") inEnglish.add(r); }
    // Økologi S3c-2: a published translation of an owner-written about loses
    // its organic sentences as the Norwegian text does (gate off = t.about).
    const tAbout = t.about ? publicOwnerAboutText(r.id, t.about) : t.about;
    if (tAbout && "about" in r && r.about) r.about = tAbout;
    const k = knowledgeById?.get(r.id);
    if (k && tAbout && k.about) knowledgeById!.set(r.id, { ...k, about: tAbout });
    return r;
  });
}

// Daniel 2026-09-03 (screenshot): category chips read "Kjøtt / Grønnsaker /
// Frukt" on /en. `name` stays the Norwegian label every existing caller
// reads; `en`/`sv` are the display labels for the prefixed pages, reached
// through catLabel(cat, lang) below.
const CATEGORY_MAP: Record<string, { name: string; en: string; sv: string; emoji: string }> = {
  vegetables: { name: "Gr\u00f8nnsaker", en: "Vegetables", sv: "Gr\u00f6nsaker", emoji: "&#127813;" },
  fruit: { name: "Frukt", en: "Fruit", sv: "Frukt", emoji: "&#127822;" },
  berries: { name: "B\u00e6r", en: "Berries", sv: "B\u00e4r", emoji: "&#127827;" },
  dairy: { name: "Meieri", en: "Dairy", sv: "Mejeri", emoji: "&#129472;" },
  eggs: { name: "Egg", en: "Eggs", sv: "\u00c4gg", emoji: "&#129370;" },
  meat: { name: "Kj\u00f8tt", en: "Meat", sv: "K\u00f6tt", emoji: "&#129385;" },
  fish: { name: "Fisk", en: "Fish", sv: "Fisk", emoji: "&#128031;" },
  bread: { name: "Br\u00f8d", en: "Bread", sv: "Br\u00f6d", emoji: "&#127858;" },
  honey: { name: "Honning", en: "Honey", sv: "Honung", emoji: "&#127855;" },
  herbs: { name: "Urter", en: "Herbs", sv: "\u00d6rter", emoji: "&#127807;" },
};

// Badge-label-only translations for platform categories (search-enrich.ts
// PLATFORM_CATEGORIES) that are intentionally NOT in CATEGORY_MAP above.
// CATEGORY_MAP also drives the homepage category chip row (see categoryChips
// below) — adding a browsable chip per category is a separate decision from
// just translating a card badge, so these stay label-only. Without this,
// producer-card badges fell back to the raw English key (e.g. "🌱 beverages"
// on the Kringler Gjestegård card) — dev-request
// 2026-07-04-rfb-datakvalitet-synlige-feil item 4.
const CATEGORY_BADGE_LABELS_ONLY: Record<string, string> = {
  bakery: "Bakeri", beverages: "Drikke", preserves: "Syltetøy", other: "Annet",
};
// Display only, and not in CATEGORY_NAME_TO_KEY below: a product named «Ost»,
// «Kaffe» or «Sopp» is a product, not a category word (isCategoryWord()
// decides what the cart and the offers take for a product).
const CATEGORY_DISPLAY_LABELS: Record<string, string> = {
  reko: "REKO-ring", market: "Marked", "farm-shop": "Gårdsbutikk", "farm-pickup": "Henting på gården",
  grain: "Korn", seafood: "Sjømat", cheese: "Ost", mushrooms: "Sopp", coffee: "Kaffe", chocolate: "Sjokolade", cakes: "Kaker", beer: "Øl",
};
const CATEGORY_BADGE_LABELS_EN: Record<string, string> = {
  bakery: "Bakery", beverages: "Beverages", preserves: "Preserves", other: "Other",
  reko: "REKO ring", "farm-shop": "Farm shop", "farm-pickup": "Farm pickup",
};
const CATEGORY_BADGE_LABELS_SV: Record<string, string> = {
  bakery: "Bageri", beverages: "Dryck", preserves: "Sylt", other: "Annat",
  reko: "REKO-ring", market: "Marknad", "farm-shop": "Gårdsbutik", "farm-pickup": "Hämtning på gården",
  grain: "Spannmål", seafood: "Fisk och skaldjur", cheese: "Ost", mushrooms: "Svamp", coffee: "Kaffe", chocolate: "Choklad", cakes: "Kakor", beer: "Öl",
};

/**
 * Display label for a category key in the page's language. Norwegian is the
 * existing formatCat() text (byte-identical); en/sv come from the maps above
 * and fall back to the capitalised key so an unmapped key never renders as a
 * raw slug in another language either.
 */
/** A stored category can be named like a part of every object («__proto__»): that is not one of ours. */
const own = <T>(labels: Record<string, T>, cat: string): T | undefined => (Object.hasOwn(labels, cat) ? labels[cat] : undefined);

export function catLabel(cat: string, lang: Lang): string {
  if (!cat) return "";
  if (lang === "en") return own(CATEGORY_MAP, cat)?.en || own(CATEGORY_BADGE_LABELS_EN, cat) || cat.charAt(0).toUpperCase() + cat.slice(1);
  if (lang === "sv") return own(CATEGORY_MAP, cat)?.sv || own(CATEGORY_BADGE_LABELS_SV, cat) || cat.charAt(0).toUpperCase() + cat.slice(1);
  return formatCat(cat);
}

// ─── Salgskanal (sales-channel) category display + membership ───────────
// dev-request 2026-07-06-rfb-salgskanal-kategorier, public-facing slice
// (work items 3-5). The datamodel + auto-matcher (work items 1-2) already
// ship; this surfaces the auto-derived membership as browsable pages, a
// homepage section, and a machine-readable JSON/MCP endpoint.
//
// Names come from the matcher's canonical maps (single source of truth);
// emoji + intro copy live here since they are presentation-only.
const SALGSKANAL_DISPLAY: Record<
  SalgskanalCategorySlug,
  { emoji: string; introNo: string; introEn: string }
> = {
  selvplukk: {
    emoji: "\u{1F353}", // strawberry
    introNo: "Produsenter der du kan plukke bær, frukt, grønnsaker og blomster selv rett fra åkeren.",
    introEn: "Producers where you can pick berries, fruit, vegetables and flowers yourself, straight from the field.",
  },
  hjemlevering: {
    emoji: "\u{1F69A}", // delivery truck
    introNo: "Produsenter som kjører varene helt hjem til deg.",
    introEn: "Producers who deliver the goods all the way to your door.",
  },
  gardsbutikk: {
    emoji: "\u{1F3EA}", // shop
    introNo: "Produsenter med egen gårdsbutikk eller gårdsutsalg du kan besøke.",
    introEn: "Producers with their own farm shop you can visit.",
  },
  "gardskafe-servering": {
    emoji: "☕", // coffee
    introNo: "Produsenter med egen kafé eller servering på gården.",
    introEn: "Producers with their own café or food service on the farm.",
  },
  "reko-ring": {
    emoji: "\u{1F4E6}", // package
    introNo: "Produsenter som selger via en REKO-ring med fast henteordning.",
    introEn: "Producers who sell through a REKO-ring pickup network.",
  },
};

function isSalgskanalSlug(s: string): s is SalgskanalCategorySlug {
  return (SALGSKANAL_CATEGORY_SLUGS as string[]).includes(s);
}

/**
 * Loads salgskanal membership joined against the live active-producer set, so
 * the counts shown on the homepage/category pages always equal the number of
 * cards actually rendered (a producer tagged by the matcher but later
 * deactivated must not inflate the count). Reuses the caller's already-loaded
 * agents array when given, to avoid a second registry scan on the homepage.
 */
function loadSalgskanalMembers(preloadedAgents?: any[]): {
  byCategory: Map<SalgskanalCategorySlug, any[]>;
  counts: Record<SalgskanalCategorySlug, number>;
} {
  const byCategory = new Map<SalgskanalCategorySlug, any[]>();
  for (const slug of SALGSKANAL_CATEGORY_SLUGS) byCategory.set(slug, []);
  const counts = Object.fromEntries(
    SALGSKANAL_CATEGORY_SLUGS.map((s) => [s, 0]),
  ) as Record<SalgskanalCategorySlug, number>;

  try {
    const agents = preloadedAgents ?? marketplaceRegistry.getActiveAgents();
    const byId = new Map<string, any>(agents.map((a: any) => [a.id, a]));
    const rows = getDb()
      .prepare("SELECT agent_id, category_slug FROM agent_salgskanal")
      .all() as Array<{ agent_id: string; category_slug: string }>;
    for (const r of rows) {
      if (!isSalgskanalSlug(r.category_slug)) continue;
      const a = byId.get(r.agent_id);
      if (!a) continue; // tagged but no longer active/discoverable
      byCategory.get(r.category_slug)!.push(a);
    }
    for (const slug of SALGSKANAL_CATEGORY_SLUGS) {
      const list = byCategory.get(slug)!;
      // Verified first, then trust desc, then name — same ordering intent as
      // the homepage featured sort, so the best-known producers lead.
      list.sort((x: any, y: any) => {
        if (x.isVerified && !y.isVerified) return -1;
        if (!x.isVerified && y.isVerified) return 1;
        const dt = (y.trustScore || 0) - (x.trustScore || 0);
        if (dt !== 0) return dt;
        return String(x.name || "").localeCompare(String(y.name || ""), "nb");
      });
      counts[slug] = list.length;
    }
  } catch (e) {
    // Defensive: pre-migration dev DBs may lack the table — degrade to empty
    // (the homepage section render-gates on count > 0, so it just disappears).
    console.warn("[seo salgskanal] member load failed:", e);
  }
  return { byCategory, counts };
}

/**
 * «Markedsnettverk i Norge»: the national networks, largest first. "" when
 * there are none or the query fails. On the front page; with
 * RFB_FORSIDE_V2_ENABLED on the search page instead, and all of them
 * (`wrap` false: the cards alone) on /markedsnettverk.
 */
function buildUmbrellaHomeSection(lang: Lang, limit: number = 6, wrap: boolean = true): string {
    // Phase 5.11 A6: Top-level umbrella shortcut (national-level only).
    // parent_umbrella_id IS NULL filters out lokallag/venues — those are
    // reachable via drilldown from the national umbrella profile.
    // Render-gated: if there are zero rows, the section is omitted.
    let umbrellaCards = "";
    let umbrellaSectionHtml = "";
    try {
      const umbDb = getDb();
      const umbRows = umbDb.prepare(`
        SELECT id, name, umbrella_type, umbrella_member_count
        FROM agents
        WHERE umbrella_type IS NOT NULL
          AND umbrella_type NOT IN ('venue', 'bm_venue')
          AND is_active = 1
          AND parent_umbrella_id IS NULL
        ORDER BY COALESCE(umbrella_member_count, 0) DESC, name ASC
        LIMIT ?
      `).all(limit) as Array<{ id: string; name: string; umbrella_type: string; umbrella_member_count: number | null }>;

      if (umbRows.length > 0) {
        const umbBadgeLabel = lang === "en" ? "Market network" : "Marked-nettverk";
        const umbCountSuffix = lang === "en" ? "local chapters" : "lokallag";
        umbrellaCards = umbRows.map((u) => {
          const slug = slugify(u.name);
          const memberCount = u.umbrella_member_count || 0;
          const metaLine = memberCount > 0
            ? `${memberCount} ${escapeHtml(umbCountSuffix)}`
            : (lang === "en" ? "National network" : "Nasjonalt nettverk");
          return `<a href="${localizedPath("/produsent/" + slug, lang)}" class="umb-card">
            <span class="umb-card-badge">${escapeHtml(umbBadgeLabel)}</span>
            <div class="umb-card-name">${escapeHtml(u.name)}</div>
            <div class="umb-card-meta">${metaLine}</div>
          </a>`;
        }).join("");
        if (!wrap) return `<div class="umb-grid">${umbrellaCards}</div>`;

        const umbLabel = lang === "en" ? "Markets & Networks" : "Markeder og paraplyer";
        const umbTitle = lang === "en" ? "Norwegian market networks" : "Markedsnettverk i Norge";
        const umbSub = lang === "en"
          ? "Discover food networks like Bondens marked — local farmers' markets nationwide."
          : "Oppdag matnettverk som Bondens marked — lokale bondemarkeder over hele landet.";

        umbrellaSectionHtml = `
    <section class="sec umb-section">
      <div class="sh">
        <div class="sh-label">${escapeHtml(umbLabel)}</div>
        <div class="sh-title">${escapeHtml(umbTitle)}</div>
        <div class="sh-sub">${escapeHtml(umbSub)}</div>
      </div>
      <div class="umb-grid">${umbrellaCards}</div>
    </section>`;
      }
    } catch (umbErr) {
      // Defensive: if the umbrella query fails (e.g. column missing in dev
      // DB pre-migration), skip the section entirely rather than crash the
      // homepage. Logged at warn-level.
      console.warn("[seo /] umbrella discovery query failed:", umbErr);
    }
    return umbrellaSectionHtml;
}

/** Homepage "browse by sales channel" section. Render-gated: categories with
 *  zero live members are dropped, and the whole section disappears if none
 *  have members (so a thin cohort never shows a dead card — dev-request risk
 *  #2). Sorted largest-cohort-first per the dev-request's sizing note. */
function buildSalgskanalHomeSection(
  counts: Record<SalgskanalCategorySlug, number>,
  lang: Lang,
): string {
  const cards = [...SALGSKANAL_CATEGORY_SLUGS]
    .filter((slug) => (counts[slug] || 0) > 0)
    .sort((a, b) => (counts[b] || 0) - (counts[a] || 0))
    .map((slug) => {
      const n = counts[slug] || 0;
      return `<a href="${localizedPath("/kategori/" + slug, lang)}" class="cat-card">
          <span class="cat-emoji">${SALGSKANAL_DISPLAY[slug].emoji}</span>
          <div class="cat-name">${escapeHtml(SALGSKANAL_CATEGORY_NAMES[slug])}</div>
          <div class="cat-count">${n} ${escapeHtml(isRfbForsideV2Enabled() && n === 1 ? (lang === "en" ? "producer" : "produsent") : t(lang, "home.cats_count_suffix"))}</div>
        </a>`;
    })
    .join("");
  if (!cards) return "";

  const label = lang === "en" ? "Ways to buy" : "Slik får du varene";
  const title = lang === "en" ? "Browse by sales channel" : "Bla etter salgskanal";
  const sub = lang === "en"
    ? "Find producers by how you get the goods — self-picking, farm shop, home delivery, café, or REKO-ring."
    : "Finn produsenter etter hvordan du får tak i varene — selvplukk, gårdsbutikk, hjemlevering, kafé eller REKO-ring.";
  return `
    <section class="cats-section" style="background:var(--white);">
      <div class="sh" style="max-width:1100px;margin:0 auto 28px;">
        <div class="sh-label">${escapeHtml(label)}</div>
        <div class="sh-title">${escapeHtml(title)}</div>
        <div class="sh-sub">${escapeHtml(sub)}</div>
      </div>
      <div class="cats-grid">${cards}</div>
    </section>`;
}

// Exported for unit tests (translation-completeness sweep).
export function formatCat(cat: string): string {
  return own(CATEGORY_MAP, cat)?.name || own(CATEGORY_BADGE_LABELS_ONLY, cat) || own(CATEGORY_DISPLAY_LABELS, cat) || cat;
}
// English category display label — sibling to formatCat() above, which
// returns a NORWEGIAN label via CATEGORY_MAP. Category keys themselves
// (vegetables/fruit/berries/dairy/eggs/meat/fish/bread/honey/herbs/bakery/
// beverages/preserves/other) are already English words in the DB, so this
// just capitalizes them. dev-request 2026-07-19-en-produsentsider-engelsk-
// innhold: used to build the EN producer-page meta-description entirely
// from structured fields (never formatCat()'s NB text). Do not reuse
// formatCat for English pages.
export function formatCatEn(cat: string): string {
  return catLabel(cat, "en");
}

// Reverse map: Norwegian category word (lower-cased) -> category key.
const CATEGORY_NAME_TO_KEY: Record<string, string> = Object.fromEntries([
  ...Object.entries(CATEGORY_MAP).map(([k, v]) => [v.name.toLowerCase(), k]),
  ...Object.entries(CATEGORY_BADGE_LABELS_ONLY).map(([k, v]) => [v.toLowerCase(), k]),
]);

/**
 * dev-request 2026-09-29-gsc-strukturerte-data-og-5xx (A): strict NOK price parser.
 * Returns a finite number > 0, or null ("unpriced") when the text is empty,
 * zero/negative, a range ("150-200"), a per-unit-quantity price ("275/500g"),
 * has ambiguous thousand/decimal separators ("1.200", "1,500") or is prose
 * ("på forespørsel"). Never guesses: a wrong price is worse than none
 * (Google requires the price to match the visible page).
 */
export function parseNokPrice(raw: unknown): number | null {
  if (typeof raw === "number") return Number.isFinite(raw) && raw > 0 ? raw : null;
  if (typeof raw !== "string") return null;
  const s = raw.trim();
  if (!s) return null;
  // Ranges: "150–200", "kr 150 - kr 200", "150 til 200"
  if (/\d\s*(?:[–—\u2212\u2012\u2010\u2011\u2015-]|til|to)\s*(?:kr\.?\s*)?\d/i.test(s)) return null;
  // Multi-buy / quantity text: "2 for 100", "100 kr for 2", "2 x 50", "99 kr per 100g"
  if (/\bfor\s*\d/i.test(s) || /\d\s*[x×]\s*\d/i.test(s) || /\b(?:per|pr)\.?\s*\d/i.test(s)) return null;
  const m = s.match(/\d{1,3}(?:[ \u00a0]\d{3})+(?:[.,]\d{1,2})?(?!\d|[.,]\d)|\d[\d.,]*/);
  if (!m) return null;
  const after = s.slice((m.index || 0) + m[0].length);
  // Per-unit quantity ("275/500g") and bare weights/volumes ("500g") are not prices.
  if (/^\s*\/\s*\d/.test(after) || /^[ \u00a0]+\d/.test(after)) return null;
  if (/^\s*(?:g|kg|l|dl|cl|ml|stk)\b/i.test(after) && !/^\s*kr/i.test(after)) return null;
  let tok = m[0].replace(/[ \u00a0]/g, "").replace(/[.,]+$/, "");
  let num: number;
  const dots = (tok.match(/\./g) || []).length;
  const commas = (tok.match(/,/g) || []).length;
  if (!dots && !commas) {
    num = Number(tok);
  } else if (dots && commas) {
    if (/^\d{1,3}(?:\.\d{3})+,\d{1,2}$/.test(tok)) num = Number(tok.replace(/\./g, "").replace(",", "."));
    else if (/^\d{1,3}(?:,\d{3})+\.\d{1,2}$/.test(tok)) num = Number(tok.replace(/,/g, ""));
    else return null;
  } else {
    const sep = dots ? "." : ",";
    const parts = tok.split(sep);
    if (parts.length === 2 && /^\d{1,2}$/.test(parts[1])) {
      num = Number(parts[0] + "." + parts[1]);
    } else if (parts.length > 2 && parts.slice(1).every(g => /^\d{3}$/.test(g)) && /^\d{1,3}$/.test(parts[0])) {
      num = Number(parts.join(""));
    } else {
      return null; // "1.200" / "1,500" are ambiguous
    }
  }
  return Number.isFinite(num) && num > 0 ? num : null;
}

/**
 * dev-request 2026-09-29-gsc-strukturerte-data-og-5xx (B): schema.org Event for a
 * Bondens marked market day. Only known fields; no offers; no undefined keys.
 * start/end keep their wall-clock; a "+00:00"/"Z" label (BM writes Oslo local time
 * with it) is corrected to the real Europe/Oslo offset via normalizeBmEventTime.
 */
export function buildBmEventJsonLd(
  r: { event_name: string; location_text?: string | null; start_at: string; end_at?: string | null; source_url?: string | null; venue_name: string; lat?: number | null; lng?: number | null; city?: string | null },
  imageUrl: string | null,
  baseUrl: string,
): Record<string, any> {
  const place: any = { "@type": "Place", "name": r.venue_name };
  if (r.city) {
    place.address = { "@type": "PostalAddress", "addressLocality": r.city, "addressCountry": "NO" };
  }
  if (r.lat && r.lng) {
    place.geo = { "@type": "GeoCoordinates", "latitude": r.lat, "longitude": r.lng };
  }
  const date = r.start_at.slice(0, 10);
  const time = r.start_at.slice(11, 16);
  const endTime = r.end_at ? r.end_at.slice(11, 16) : "";
  const when = time ? `${date} kl. ${time}${endTime ? "–" + endTime : ""}` : date;
  const description = `${r.event_name} hos ${r.venue_name}${r.city ? " i " + r.city : ""}, ${when}.`;
  const image = imageUrl && /^https?:\/\//i.test(imageUrl) ? imageUrl : `${baseUrl}/logo-512.png`;
  const ev: any = {
    "@context": "https://schema.org",
    "@type": "Event",
    "name": r.event_name,
    "description": description,
    "startDate": normalizeBmEventTime(r.start_at),
    "eventStatus": "https://schema.org/EventScheduled",
    "eventAttendanceMode": "https://schema.org/OfflineEventAttendanceMode",
    "location": place,
    "image": image,
    "organizer": { "@type": "Organization", "name": "Bondens marked Norge", "url": "https://bondensmarked.no" },
  };
  if (r.end_at) ev.endDate = normalizeBmEventTime(r.end_at);
  if (r.source_url) ev.url = r.source_url;
  return ev;
}

/**
 * Display label for a PRODUCT name in the page language. Live 2026-09-03:
 * many producers list their products as bare category words ("Kjøtt",
 * "Grønnsaker", "Frukt"), so the English opening line read "sells Kjøtt,
 * Grønnsaker, Frukt". A product name that is exactly a known category word
 * is the same product under its category label; everything else is the
 * producer's own wording and is returned unchanged. Norwegian: unchanged.
 *
 * Økologi S3e: `opts.organicAllowed` (default false) is passed to the
 * glossary — an organic word is translated only for a producer with a valid
 * Debio status (`info.agent.debioVerified`); without it a name with an
 * organic claim stays the producer's own Norwegian text. The category
 * shortcut is checked the same way (no CATEGORY_MAP word is organic today;
 * the guard keeps it so if one is added).
 */
export function productLabel(name: string, lang: Lang, opts: TranslateProductNameOptions = {}): string {
  if (!name || lang === "no") return name;
  const key = CATEGORY_NAME_TO_KEY[name.trim().toLowerCase()];
  if (key && (opts.organicAllowed === true || !containsOrganicClaim(name))) return catLabel(key, lang);
  // Daniel 2026-09-03: «ja kjør ordlisten for produktene også» — everything
  // that is not a bare category word goes through the curated glossary,
  // which returns the name unchanged unless every word of it is known.
  return translateProductName(name, lang, opts);
}

/** True iff a product name is exactly a known category word (any case). */
export function isCategoryWord(name: string): boolean {
  return !!CATEGORY_NAME_TO_KEY[(name || "").trim().toLowerCase()];
}

/**
 * dev-request 2026-10-16-rfb-strukturerte-data-tredjepartsrating-og-places-treffvakt
 * (S6 del A): the producer-page JSON-LD name and price of a product whose
 * price field holds no price, read from its name ("Lammelår – kr 275/kg" →
 * "Lammelår", 275). A price it gives is always a "kr" price the visible name
 * shows.
 * - "kr" must come right before the number. Before, any dash before a digit
 *   split the name: "Sesonggrønnsaker (40-50 sorter)" became
 *   «Sesonggrønnsaker (40» at an invented 50, "Gardsmjølk – 2 liter/veke
 *   abonnement" «Gardsmjølk» at 2, and "Poteter 5-10 kg" the Thing «Poteter 5».
 * - A multi-buy ("Gave - 2 for kr 100", "2 x kr 100", "pr kr 50") and a name
 *   with more than one kr price ("Kake – kr 50 (liten), kr 90 (stor)") give
 *   no price: no single number is the product's price.
 * - The name is cut only when a price was found, and a parenthesis the price
 *   part closes is closed: "Selvplukk bringebær (kurv 300g - kr 50)" →
 *   "Selvplukk bringebær (kurv 300g)", not "(kurv 300g".
 * - The cut name goes through productLabel like a whole name, so EN pages
 *   translate it ("Honning - kr. 150" → "Honey").
 * - A price after the number ("Egg – 60 kr") gives none: the 2026-10-17
 *   feed had no name of that form, and parseNokPrice stays the one judge of
 *   the number.
 * Without a price: the whole name (through productLabel) and null.
 */
export function splitNamePrice(rawName: string, lang: Lang, opts: TranslateProductNameOptions = {}): { name: string; price: number | null } {
  const whole = { name: productLabel(rawName, lang, opts), price: null };
  const m = rawName.match(/^(.+?)\s*[–\-—]\s*(kr\.?\s*\d.*)$/i)
    || rawName.match(/^(.+?)\s+(kr\.?\s*\d.*)$/i);
  if (!m) return whole;
  const head = m[1].trim();
  if (/(?:\b(?:for|per|pr)\.?|(?:^|[\s\d])[x×])\s*$/i.test(head)) return whole;
  if ((rawName.match(/\bkr\.?\s*\d/gi) || []).length > 1) return whole;
  const price = parseNokPrice(m[2]);
  if (price === null) return whole;
  const depth = (s: string): number => (s.match(/\(/g) || []).length - (s.match(/\)/g) || []).length;
  const closes = Math.max(0, Math.min(depth(head), -depth(m[2])));
  return { name: productLabel(head + ")".repeat(closes), lang, opts), price };
}

function catEmoji(cat: string): string {
  // P2-4: bread wore a pot and bakery, drinks and preserves a seedling.
  if (isRfbForsideV2Enabled() && V2_CATEGORY_EMOJI[cat]) return V2_CATEGORY_EMOJI[cat];
  return CATEGORY_MAP[cat]?.emoji || "&#127793;";
}

// ─── CSS Design System ──────────────────────────────────────

const CSS = `
<style>
  * { margin: 0; padding: 0; box-sizing: border-box; }
  :root {
    --green-900: #1a3d0a; --green-700: #2D5016; --green-600: #3a6b1e;
    --green-100: #e8f5e0; --green-50: #f0f7ed;
    --orange: #D4A373; --orange-light: #fff3e0;
    --charcoal: #1a1a1a; --g700: #374151; --g500: #6b7280;
    --g300: #d1d5db; --g200: #e5e7eb; --g100: #f3f4f6; --g50: #f9fafb;
    --white: #ffffff;
    --shadow-sm: 0 1px 2px rgba(0,0,0,0.05);
    --shadow-md: 0 4px 6px -1px rgba(0,0,0,0.1);
    --shadow-lg: 0 10px 25px -3px rgba(0,0,0,0.1);
    --r-sm: 6px; --r-md: 10px; --r-lg: 16px; --r-xl: 24px;
  }
  body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; color: var(--charcoal); background: var(--white); line-height: 1.6; -webkit-font-smoothing: antialiased; }
  a { color: var(--green-700); text-decoration: none; }
  a:hover { text-decoration: underline; }

  /* Nav */
  .nav { position: sticky; top: 0; z-index: 100; background: rgba(255,255,255,0.95); backdrop-filter: blur(12px); -webkit-backdrop-filter: blur(12px); border-bottom: 1px solid rgba(0,0,0,0.06); padding: 0 32px; height: 56px; display: flex; align-items: center; justify-content: space-between; }
  .nav-logo { font-weight: 800; font-size: 1.2rem; color: var(--green-700); letter-spacing: -0.5px; display: flex; align-items: center; gap: 8px; text-decoration: none; }
  .nav-logo:hover { text-decoration: none; }
  .nav-icon { width: 26px; height: 26px; background: var(--green-700); border-radius: 7px; display: flex; align-items: center; justify-content: center; color: white; font-size: 0.8rem; }
  .nav-links { display: flex; gap: 24px; align-items: center; }
  .nav-links a { font-size: 0.85rem; color: var(--g500); font-weight: 500; transition: color 0.2s; text-decoration: none; }
  .nav-links a:hover { color: var(--green-700); text-decoration: none; }
  .nav-cta { padding: 7px 18px; background: var(--green-700); color: var(--white) !important; border-radius: 8px; font-weight: 600; font-size: 0.82rem; transition: all 0.2s; }
  .nav-cta:hover { background: var(--green-900); }
  /* Mobile «Meny» (A2A 2026-10-22-rfb-for-produsenter-faq-side F2b): shown only <=768px */
  .nav-menu-btn { display: none; }

  /* Breadcrumb */
  .bc { max-width: 1100px; margin: 0 auto; padding: 14px 24px 0; font-size: 0.8rem; color: var(--g500); }
  .bc a { color: var(--green-700); }
  .bc span { margin: 0 6px; opacity: 0.5; }

  /* Container */
  .container { max-width: 1100px; margin: 0 auto; padding: 0 24px; }

  /* Section headers */
  .sh { text-align: center; margin-bottom: 36px; }
  .sh-label { font-size: 0.75rem; font-weight: 700; text-transform: uppercase; letter-spacing: 1px; color: var(--green-700); margin-bottom: 6px; }
  .sh-title { font-size: 1.9rem; font-weight: 800; letter-spacing: -0.5px; color: var(--charcoal); margin-bottom: 8px; }
  .sh-sub { font-size: 0.95rem; color: var(--g500); max-width: 480px; margin: 0 auto; }

  /* Tags & badges */
  .badge { display: inline-flex; align-items: center; gap: 4px; padding: 3px 11px; border-radius: 20px; font-size: 0.72rem; font-weight: 600; }
  .badge-v { background: var(--green-100); color: var(--green-700); }
  .badge-o { background: var(--orange-light); color: #b45309; }
  .badge-c { background: var(--g100); color: var(--g700); }
  .tag { display: inline-block; padding: 3px 10px; background: var(--g100); border-radius: 12px; font-size: 0.73rem; color: var(--g500); font-weight: 500; margin-right: 4px; margin-bottom: 4px; }

  /* Cards */
  .card { background: var(--white); border-radius: var(--r-lg); border: 1px solid var(--g100); transition: all 0.3s; }
  .card:hover { transform: translateY(-3px); box-shadow: var(--shadow-md); border-color: var(--green-100); }
  .card-head { padding: 18px 22px; border-bottom: 1px solid var(--g100); display: flex; align-items: center; gap: 10px; }
  .card-head h3 { font-size: 0.95rem; font-weight: 700; }
  .card-body { padding: 18px 22px; }

  /* Buttons */
  .btn-p { display: inline-flex; align-items: center; justify-content: center; gap: 8px; padding: 11px 22px; background: var(--green-700); color: var(--white); border: none; border-radius: var(--r-md); font-weight: 700; font-size: 0.88rem; cursor: pointer; transition: all 0.2s; text-decoration: none; }
  .btn-p:hover { background: var(--green-900); transform: translateY(-1px); text-decoration: none; }
  .btn-s { display: inline-flex; align-items: center; justify-content: center; gap: 8px; padding: 9px 20px; background: var(--white); color: var(--g700); border: 1px solid var(--g300); border-radius: var(--r-md); font-weight: 600; font-size: 0.82rem; cursor: pointer; transition: all 0.2s; text-decoration: none; }
  .btn-s:hover { border-color: var(--green-700); color: var(--green-700); text-decoration: none; }

  /* Producer cards (shared by city, search, featured) */
  .pc { background: var(--white); border-radius: var(--r-lg); border: 1px solid var(--g100); padding: 22px; transition: all 0.3s; display: block; text-decoration: none; color: var(--charcoal); }
  .pc:hover { transform: translateY(-3px); box-shadow: var(--shadow-lg); border-color: var(--green-100); text-decoration: none; }
  .pc-top { display: flex; justify-content: space-between; align-items: flex-start; margin-bottom: 10px; }
  .pc-name { font-weight: 700; font-size: 1.02rem; color: var(--charcoal); }
  .pc-city { font-size: 0.8rem; color: var(--g500); margin-top: 2px; }
  .pc-desc { font-size: 0.85rem; color: var(--g500); line-height: 1.5; margin-bottom: 12px; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
  .pc-tags { margin-bottom: 12px; }
  .pc-foot { display: flex; justify-content: flex-end; align-items: center; padding-top: 12px; border-top: 1px solid var(--g100); }
  .pc-link { font-size: 0.8rem; font-weight: 600; color: var(--green-700); }

  /* Footer */
  .ft { background: var(--charcoal); color: var(--white); padding: 44px 32px; }
  .ft-inner { max-width: 1100px; margin: 0 auto; display: grid; grid-template-columns: 2fr 1fr 1fr 1fr; gap: 28px; }
  .ft-brand { font-weight: 800; font-size: 1.1rem; margin-bottom: 6px; }
  .ft-desc { font-size: 0.82rem; opacity: 0.5; line-height: 1.5; max-width: 260px; }
  .ft-col h4 { font-size: 0.72rem; font-weight: 700; text-transform: uppercase; letter-spacing: 0.5px; opacity: 0.4; margin-bottom: 10px; }
  .ft-col a { display: block; font-size: 0.85rem; color: rgba(255,255,255,0.65); margin-bottom: 7px; }
  .ft-col a:hover { color: white; text-decoration: none; }
  .ft-bottom { max-width: 1100px; margin: 24px auto 0; padding-top: 20px; border-top: 1px solid rgba(255,255,255,0.08); font-size: 0.75rem; opacity: 0.35; text-align: center; }
  .ft-company { max-width: 1100px; margin: 6px auto 0; font-size: 0.75rem; opacity: 0.55; text-align: center; }
  .ft-company a { color: inherit; text-decoration: underline; }

  /* Responsive */
  @media (max-width: 768px) {
    .nav { padding: 0 16px; }
    .nav-links { display: none; }
    .nav-menu-btn { display: inline-flex; align-items: center; gap: 8px; min-height: 40px; padding: 8px 14px; border: 1px solid var(--g300); border-radius: 8px; background: var(--white); color: var(--charcoal); font: inherit; font-size: 0.9rem; font-weight: 600; cursor: pointer; }
    .nav-menu-btn:focus-visible { outline: 2px solid var(--green-700); outline-offset: 2px; }
    .nav-menu-icon, .nav-menu-icon::before, .nav-menu-icon::after { display: block; width: 16px; height: 2px; border-radius: 1px; background: currentColor; transition: transform 0.2s, background 0.2s; }
    .nav-menu-icon { position: relative; }
    .nav-menu-icon::before, .nav-menu-icon::after { content: ""; position: absolute; left: 0; }
    .nav-menu-icon::before { top: -5px; }
    .nav-menu-icon::after { top: 5px; }
    .nav-menu-btn[aria-expanded="true"] .nav-menu-icon { background: transparent; }
    .nav-menu-btn[aria-expanded="true"] .nav-menu-icon::before { transform: translateY(5px) rotate(45deg); }
    .nav-menu-btn[aria-expanded="true"] .nav-menu-icon::after { transform: translateY(-5px) rotate(-45deg); }
    .nav-links.is-open { display: flex; position: absolute; top: 100%; left: 0; right: 0; flex-direction: column; align-items: stretch; gap: 0; background: var(--white); border-bottom: 1px solid var(--g200); box-shadow: var(--shadow-lg); padding: 8px 16px 16px; max-height: calc(100vh - 56px); overflow-y: auto; }
    .nav-links.is-open > a { padding: 12px 4px; border-bottom: 1px solid var(--g100); font-size: 1rem; color: var(--g700); }
    .nav-links.is-open > a.nav-cta { margin-top: 12px; padding: 12px 18px; border-bottom: 0; text-align: center; font-size: 1rem; }
    .nav-links.is-open .lang-switch { margin: 12px 0 0; }
    .nav-links.is-open .lang-switch .ls-menu { position: static; box-shadow: none; margin-top: 6px; }
    .container { padding: 0 16px; }
    .ft-inner { grid-template-columns: 1fr 1fr; gap: 20px; }
  }
</style>`;

// ─── Mobile «Meny» (<=768px) ────────────────────────────────
// A2A dev-request 2026-10-22-rfb-for-produsenter-faq-side, slice F2b: below
// 768px the header links used to vanish with no way to reach them. The
// button toggles .is-open on #navLinks (the same links, language switch and
// «For produsenter» as on desktop — one list, so the mobile menu can never
// drift from the desktop one), keeps aria-expanded in sync, closes on Esc
// (focus back to the button), on a click outside and when the window grows
// past the breakpoint. Above 768px the button is display:none and nothing
// changes. No JS: a <noscript> style shows the links wrapped in the header.
export const NAV_MENU_JS = `<script>
  (function(){
    var btn = document.getElementById('navMenuBtn');
    var panel = document.getElementById('navLinks');
    if (!btn || !panel) return;
    function isOpen(){ return btn.getAttribute('aria-expanded') === 'true'; }
    function set(open, focusBtn){
      panel.classList.toggle('is-open', open);
      btn.setAttribute('aria-expanded', open ? 'true' : 'false');
      if (!open && focusBtn) btn.focus();
    }
    btn.addEventListener('click', function(e){ e.stopPropagation(); set(!isOpen(), false); });
    document.addEventListener('keydown', function(e){ if ((e.key === 'Escape' || e.key === 'Esc') && isOpen()) set(false, true); });
    document.addEventListener('click', function(e){ if (isOpen() && !panel.contains(e.target)) set(false, false); });
    if (window.matchMedia) {
      var mq = window.matchMedia('(min-width: 769px)');
      var onWide = function(){ if (mq.matches && isOpen()) set(false, false); };
      if (mq.addEventListener) mq.addEventListener('change', onWide); else if (mq.addListener) mq.addListener(onWide);
    }
  })();
  </script>`;

// ─── «Spørsmål og svar» on the front page ───────────────────
// A2A dev-request 2026-11-06-faq-fra-forsiden-begge-plattformer. Behind
// FOR_PRODUSENTER_PAGE_ENABLED: with the flag off every helper returns "",
// so the front page, header and footer are byte-identical to before. The Q/A
// are picked from the FAQPage objects the FAQ pages themselves render
// (/for-produsenter and /guide-mat-ai), never retyped (front-page-faq.ts).

function rfbFrontFaqHref(lang: Lang): string {
  return `${localizedPath("/", lang)}#${FRONT_PAGE_FAQ_ANCHOR}`;
}

function rfbFrontFaqLabels(lang: Lang) {
  return lang === "en" ? FRONT_PAGE_FAQ_LABELS.rfb.en : FRONT_PAGE_FAQ_LABELS.rfb.no;
}

/** Header link to the front-page block; "" while the flag is off. */
export function rfbFrontFaqNavLink(lang: Lang): string {
  if (!isForProdusenterPageEnabled()) return "";
  return `\n      <a href="${rfbFrontFaqHref(lang)}">${escapeHtml(rfbFrontFaqLabels(lang).nav)}</a>`;
}

/** Footer link to the front-page block; "" while the flag is off. */
export function rfbFrontFaqFooterLink(lang: Lang): string {
  if (!isForProdusenterPageEnabled()) return "";
  return `<a href="${rfbFrontFaqHref(lang)}">${escapeHtml(rfbFrontFaqLabels(lang).nav)}</a>`;
}

/** The two front-page columns, each read from its FAQ page's own FAQPage object. Exported for tests. */
export function rfbFrontPageFaqColumns(lang: Lang) {
  const L = rfbFrontFaqLabels(lang);
  const en = lang === "en";
  const producersUrl = `${BASE_URL}${localizedPath(FOR_PRODUSENTER_PATH, lang)}`;
  const buyersUrl = `${BASE_URL}${localizedPath("/guide-mat-ai", lang)}`;
  const producerPairs = faqPairsFromJsonLd(buildForProdusenterFaqLd(lang, producersUrl));
  const buyerPairs = faqPairsFromJsonLd(buildMcpGuideFaqJsonLd(lang, buyersUrl));
  return [
    {
      id: "kjopere",
      title: L.buyers,
      pairs: pickFaqPairs(buyerPairs, en ? RFB_FRONT_FAQ_QUESTIONS.buyers.en : RFB_FRONT_FAQ_QUESTIONS.buyers.no),
      moreHref: localizedPath("/guide-mat-ai", lang),
      moreLabel: L.moreBuyers,
    },
    {
      id: "produsenter",
      title: L.producers,
      pairs: pickFaqPairs(producerPairs, en ? RFB_FRONT_FAQ_QUESTIONS.producers.en : RFB_FRONT_FAQ_QUESTIONS.producers.no),
      moreHref: localizedPath(FOR_PRODUSENTER_PATH, lang),
      moreLabel: L.moreProducers,
    },
  ];
}

/** The front-page block; "" while FOR_PRODUSENTER_PAGE_ENABLED is off. Exported for tests. */
export function renderRfbFrontPageFaq(lang: Lang): string {
  if (!isForProdusenterPageEnabled()) return "";
  const L = rfbFrontFaqLabels(lang);
  return `<section class="sec fq-sec" id="${FRONT_PAGE_FAQ_ANCHOR}" aria-labelledby="fq-title">
      <div class="sh">
        <h2 class="sh-title" id="fq-title">${escapeHtml(L.heading)}</h2>
      </div>
      ${renderFrontPageFaqColumns(rfbFrontPageFaqColumns(lang))}
    </section>`;
}

// ─── Inbound links to /for-produsenter (F3) ─────────────────
// A2A dev-request 2026-10-22-rfb-for-produsenter-faq-side, AC7: /teknologi
// and the unclaimed-profile banner link to /for-produsenter. Behind
// FOR_PRODUSENTER_PAGE_ENABLED: with the flag off both helpers return "", so
// the pages are byte-identical to before (and never link to a 404).

/** «Er du produsent?» box at the end of /teknologi; "" while the flag is off. Exported for tests. */
export function renderTeknologiProducerBox(lang: Lang): string {
  if (!isForProdusenterPageEnabled()) return "";
  const en = lang === "en";
  return `
  <section class="tech-sec" id="for-produsenter">
    <div class="setup-guide">
      <h3>${escapeHtml(en ? "Are you a producer?" : "Er du produsent?")}</h3>
      <p><a href="${localizedPath(FOR_PRODUSENTER_PATH, lang)}">${escapeHtml(en ? "Read how Rett fra Bonden works for producers" : "Les hvordan Rett fra Bonden fungerer for produsenter")}</a></p>
    </div>
  </section>`;
}

/** Footer link to «Slik rangerer vi» (Produsentløftet P1-2); "" while PRODUSENTLOFTET_ENABLED is off, so the footer is byte-identical. Exported for tests. */
export function slikRangererViFooterLink(lang: Lang): string {
  if (!isProdusentloftetEnabled()) return "";
  return `<a href="${localizedPath(SLIK_RANGERER_VI_PATH, lang)}">${lang === "en" ? "How we rank" : "Slik rangerer vi"}</a>`;
}

/** Extra «Les hvordan det fungerer» line in the «Eier denne butikken?» banner; "" while the flag is off. Exported for tests. */
/**
 * «Produsentløftet» T3 (A2A dev-request 2026-12-15-produsentloftet-p1, P1-3):
 * the banner on a profile nobody has taken over, while PRODUSENTLOFTET_ENABLED
 * is on. The headline is the variant without a number. When the profile shows
 * public counts, it also carries the variant with a number as a template
 * (data-claim-banner-count), and the page's own statistics script fills it in
 * from the very value and period the «Med i AI-søk» tile gets
 * (rfbClaimBannerCountJs), and only with at least one. The button carries
 * `ref=profilbanner`, so the click and the claim can be counted.
 */
export function rfbClaimBannerLoftetHtml(agentId: string, name: string, lang: Lang, publicCountsOn: boolean): string {
  const tx = claimBannerText(lang === "en" ? "en" : "no", name);
  const countAttrs = publicCountsOn
    ? ` data-claim-banner-count="${escapeHtml(tx.countTemplate)}" data-claim-banner-one="${escapeHtml(tx.times.one)}" data-claim-banner-many="${escapeHtml(tx.times.many)}"`
    : "";
  return `<div class="claim-hero" data-loftet="banner">
           <div>
             <h2${countAttrs}>${escapeHtml(tx.plain)}</h2>
             <p>${escapeHtml(tx.body)}</p>${claimHeroHowItWorksLink(lang)}
           </div>
           <a href="/selger?agent=${encodeURIComponent(agentId)}&amp;ref=${CLAIM_BANNER_REF}" class="claim-hero-btn">${escapeHtml(tx.button)}</a>
         </div>`;
}

/**
 * The lines of the profile's statistics script that put the number into the
 * banner's headline: `d` is the year's «Med i AI-søk» count, `lb` the period
 * labels and `fmt` the number format, all three the tile's own. "" while the
 * flag is off, so the page is byte-identical to before. The period wording
 * mirrors claimBannerPeriod() in services/produsentloftet.ts.
 */
export function rfbClaimBannerCountJs(lang: Lang, env: NodeJS.ProcessEnv = process.env): string {
  if (!isProdusentloftetEnabled(env)) return "";
  return `
            var bn = document.querySelector("[data-claim-banner-count]");
            if (bn && d && d.value > 0 && lb.aiDeliveries) {
              var per = lb.aiDeliveries;${lang === "en" ? `
              if (per.indexOf("last") === 0) per = "in the " + per;` : `
              per = per.replace(/^siste (\\d+) måneder$/, "de siste $1 månedene");`}
              var one = bn.getAttribute("data-claim-banner-one"), many = bn.getAttribute("data-claim-banner-many");
              bn.textContent = bn.getAttribute("data-claim-banner-count")
                .replace("{n}", function () { return fmt(d.value); })
                .replace("{ganger}", function () { return d.value === 1 ? one : many; })
                .replace("{periode}", function () { return per; });
            }`;
}

export function claimHeroHowItWorksLink(lang: Lang): string {
  if (!isForProdusenterPageEnabled()) return "";
  const en = lang === "en";
  return `
             <p class="claim-hero-more"><a href="${localizedPath(FOR_PRODUSENTER_PATH, lang)}#eierskap">${escapeHtml(en ? "Read how it works" : "Les hvordan det fungerer")}</a></p>`;
}

// ─── Page shell ─────────────────────────────────────────────

/**
 * «Produsentløftet» P4: the shell around «Vi lager profilen for deg» and
 * «Tips oss om en produsent» (routes/profile-requests.ts gets it injected
 * from index.ts, so that file does not import this one). The pages are
 * forms: noindex.
 */
export const rfbProfileRequestPage: RequestPageRenderer = (o) =>
  shell(`${o.title} | Rett fra Bonden`, o.title, o.main, {
    canonical: BASE_URL + (o.lang === "en" ? "/en" : "") + o.path,
    pathForAlternate: o.path,
    extraCss: o.css,
    lang: o.lang,
    robots: "noindex, nofollow",
  });

/**
 * The picture a shared link shows: the site's own table with food on it and
 * the front page's own heading. The words stand in the picture, so there is
 * one per language (Swedish has the logo), and no number that grows old. The
 * files are in src/public/og/.
 */
export function shareImage(lang: Lang): { path: string; width: number; height: number } {
  if (lang === "sv") return { path: "/logo-512.png", width: 512, height: 512 };
  return { path: `/og/rett-fra-bonden${lang === "en" ? "-en" : ""}.jpg`, width: 1200, height: 630 };
}

export function shell(
  title: string,
  description: string,
  content: string,
  extra?: { canonical?: string; jsonLd?: object | object[]; extraCss?: string; lang?: Lang; pathForAlternate?: string; robots?: string; alternateUrls?: { no: string; en: string };
    /** S2c-2 (visibility.english off): no EN hreflang alternate and no EN switcher link. */
    noEnglish?: boolean;
    /**
     * The WebMCP producer search tool (A2A dev-request 2026-12-21-webmcp-forsok-…):
     * the front page and /sok pass true. Adds the two script tags only while
     * RFB_WEBMCP_ENABLED is on; off, the page is byte for byte as before.
     */
    webmcp?: boolean;
    /** Preload links, first in <head> so they are asked for before the styles are read. */
    preloads?: string;
    /** «Logg inn» in the menu bar itself, on phones too («For produsenter»). */
    navLoginHref?: string;
    /** What the page is, for the new look (rfb-sider-v2.ts), when its address does not say it. */
    side?: SideV2 }
): string {
  const lang: Lang = extra?.lang || "no";
  const share = shareImage(lang);
  // The rest of the pages in the look of the new ones: the same words, moved. See routes/rfb-sider-v2.ts.
  const moved = inNewLook(lang, isRfbSiderV2Enabled()) ? rfbSideV2(extra?.pathForAlternate, content, sideWords(sideLang(lang)), extra?.side) : null;
  if (moved !== null) {
    content = moved;
    extra = { ...extra, extraCss: rfbSiderV2Css(), preloads: nyeForsiderPreloads() };
  }
  const canonicalUrl = extra?.canonical || BASE_URL;
  // Safety net: repair a "�"-mangled description before it reaches any meta
  // tag, regardless of which route/DB value produced it (see
  // safeMetaDescription doc comment above).
  description = safeMetaDescription(description);

  // Build hreflang alternates from the route's NO path.
  // pathForAlternate is the canonical NO path (e.g. "/sok?q=mat").
  // We derive the EN URL by prepending /en. If pathForAlternate is missing,
  // fall back to canonical; this still produces valid (if less precise) hreflang.
  const noPath = extra?.pathForAlternate || (canonicalUrl.startsWith(BASE_URL) ? canonicalUrl.slice(BASE_URL.length) || "/" : "/");
  const enPath = noPath === "/" ? "/en" : "/en" + noPath;
  // alternateUrls: pages whose EN path is not "/en" + NO path (handleliste ↔
  // shopping-list) pass both URLs explicitly; no sv alternate is emitted then.
  const noUrl = extra?.alternateUrls?.no || BASE_URL + (noPath === "/" ? "" : noPath);
  const enUrl = extra?.alternateUrls?.en || BASE_URL + enPath;
  // dev-request 2026-09-02-flerspraklige-profiler-rfb-og-opplevagent: Swedish
  // alternate + switcher entry, ONLY while SV_LOCALE_ENABLED === "true" (with
  // the flag off /sv/* is not even routed, so advertising it would be a lie).
  const svEnabled = isSvLocaleEnabled() && !extra?.alternateUrls;
  const svPath = noPath === "/" ? "/sv" : "/sv" + noPath;
  const svUrl = BASE_URL + svPath;

  const jsonLdScript = extra?.jsonLd
    ? (Array.isArray(extra.jsonLd)
        ? extra.jsonLd.map(j => `<script type="application/ld+json">${JSON.stringify(j).replace(/</g, "\\u003c")}</script>`).join("\n")
        : `<script type="application/ld+json">${JSON.stringify(extra.jsonLd).replace(/</g, "\\u003c")}</script>`)
    : "";

  const langSwitcherCss = `
  .lang-switch{position:relative;display:inline-block;margin-right:14px;}
  .lang-switch button{display:inline-flex;align-items:center;gap:6px;background:transparent;border:1px solid var(--border,#e0e0e0);color:var(--ink,#222);padding:6px 12px;border-radius:18px;font-size:14px;cursor:pointer;font-weight:500;}
  .lang-switch button:hover{background:#f5f5f5;}
  .lang-switch .ls-flag{font-size:14px;line-height:1;}
  .lang-switch .ls-caret{font-size:10px;opacity:.6;}
  .lang-switch .ls-menu{position:absolute;top:calc(100% + 6px);right:0;background:#fff;border:1px solid var(--border,#e0e0e0);border-radius:10px;box-shadow:0 8px 24px rgba(0,0,0,.08);min-width:140px;padding:6px;display:none;z-index:200;}
  .lang-switch.is-open .ls-menu{display:block;}
  .lang-switch .ls-menu a{display:flex;align-items:center;gap:8px;padding:8px 10px;border-radius:6px;text-decoration:none;color:var(--ink,#222);font-size:14px;}
  .lang-switch .ls-menu a:hover{background:#f5f5f5;}
  .lang-switch .ls-menu a.is-active{font-weight:600;background:#fafafa;}
  @media (max-width:640px){.lang-switch button{padding:5px 8px;font-size:13px;} .lang-switch{margin-right:8px;}}
`;

  // With the language session on, each switcher link records the choice
  // server-side (i18n/middleware.ts rfbLangSessionMiddleware step 1). "Norsk"
  // NEEDS this: without ?setlang=no the unprefixed URL would bounce straight
  // back to /en. With the flag off the links are byte-identical to before.
  const withSetlang = (url: string, l: Lang) =>
    isLangCookieRedirectEnabled() ? `${url}${url.includes("?") ? "&" : "?"}setlang=${l}` : url;
  const flag = (l: Lang) => l === "en" ? "🇬🇧" : l === "sv" ? "🇸🇪" : "🇳🇴";
  const labelShort = (l: Lang) => l === "en" ? "EN" : l === "sv" ? "SV" : "NO";

  const langSwitcher = `
    <div class="lang-switch" id="langSwitch">
      <button type="button" aria-label="${escapeHtml(t(lang, "nav.language"))}" aria-haspopup="true" aria-expanded="false" id="langSwitchBtn">
        <span class="ls-flag">${flag(lang)}</span><span>${labelShort(lang)}</span><span class="ls-caret">▾</span>
      </button>
      <div class="ls-menu" role="menu">
        <a href="${withSetlang(noUrl, "no")}" hreflang="nb" class="${lang === "no" ? "is-active" : ""}" role="menuitem"><span class="ls-flag">🇳🇴</span> ${escapeHtml(t(lang, "nav.lang_no"))}</a>
        ${extra?.noEnglish ? "" : `<a href="${withSetlang(enUrl, "en")}" hreflang="en" class="${lang === "en" ? "is-active" : ""}" role="menuitem"><span class="ls-flag">🇬🇧</span> ${escapeHtml(t(lang, "nav.lang_en"))}</a>`}${svEnabled ? `
        <a href="${withSetlang(svUrl, "sv")}" hreflang="sv" class="${lang === "sv" ? "is-active" : ""}" role="menuitem"><span class="ls-flag">🇸🇪</span> ${escapeHtml(t(lang, "nav.lang_sv"))}</a>` : ""}
      </div>
    </div>`;

  const langSwitcherJs = `
  <script>
  (function(){
    var sw = document.getElementById('langSwitch');
    if (!sw) return;
    var btn = document.getElementById('langSwitchBtn');
    btn.addEventListener('click', function(e){
      e.stopPropagation();
      sw.classList.toggle('is-open');
      btn.setAttribute('aria-expanded', sw.classList.contains('is-open') ? 'true' : 'false');
    });
    document.addEventListener('click', function(){ sw.classList.remove('is-open'); btn.setAttribute('aria-expanded','false'); });
    // Persist the user's choice (for client-only views like /selger).
    sw.querySelectorAll('.ls-menu a').forEach(function(a){
      a.addEventListener('click', function(){ try{ var l = a.hreflang === 'en' ? 'en' : a.hreflang === 'sv' ? 'sv' : 'no'; localStorage.setItem('rfb_lang', l); document.cookie = 'lang=' + l + '; path=/; max-age=' + (60*60*24*365); }catch(_){} });
    });
  })();
  </script>`;

  const page = `<!DOCTYPE html>
<html lang="${htmlLangAttr(lang)}">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <link rel="icon" href="/favicon.svg" type="image/svg+xml">
  <link rel="icon" href="/favicon.ico" sizes="any">
  <link rel="icon" href="/favicon-192.png" sizes="192x192" type="image/png">
  <link rel="icon" href="/favicon-512.png" sizes="512x512" type="image/png">
  <link rel="apple-touch-icon" href="/logo-200.png">
  <link rel="manifest" href="/manifest.json">
  <meta name="theme-color" content="#2D5016">
  <script>if('serviceWorker' in navigator&&!/finn-tannlege\.com|opplevagent\.no/.test(location.hostname)){window.addEventListener('load',function(){navigator.serviceWorker.register('/sw.js').catch(function(){});});}</script>
  <script defer src="/install-prompt.js"></script>${extra?.webmcp ? rfbWebMcpScriptTags() : ""}
  ${extra?.preloads ?? ""}<title>${escapeHtml(title)}</title>
  <meta name="description" content="${escapeHtml(description)}">
  <link rel="canonical" href="${canonicalUrl}">
  <meta property="og:title" content="${escapeHtml(title)}">
  <meta property="og:description" content="${escapeHtml(description)}">
  <meta property="og:url" content="${canonicalUrl}">
  <meta property="og:type" content="website">
  <meta property="og:locale" content="${ogLocale(lang)}">
  <meta property="og:site_name" content="${getConfig().display_name}">
  <meta property="og:image" content="${BASE_URL}${share.path}">
  <meta property="og:image:width" content="${share.width}">
  <meta property="og:image:height" content="${share.height}">
  <meta property="og:image:alt" content="${getConfig().display_name} — lokal mat rett fra bonden i Norge">
  <meta name="twitter:card" content="summary_large_image">
  <meta name="twitter:title" content="${escapeHtml(title)}">
  <meta name="twitter:description" content="${escapeHtml(description)}">
  <meta name="twitter:image" content="${BASE_URL}${share.path}">
  <meta name="twitter:image:alt" content="${getConfig().display_name} — lokal mat rett fra bonden i Norge">
  <meta name="robots" content="${extra?.robots || "index, follow, max-snippet:-1, max-image-preview:large"}">
  <link rel="alternate" hreflang="nb" href="${noUrl}">
  ${extra?.noEnglish ? "" : `<link rel="alternate" hreflang="en" href="${enUrl}">`}${svEnabled ? `
  <link rel="alternate" hreflang="sv" href="${svUrl}">` : ""}
  <link rel="alternate" hreflang="x-default" href="${noUrl}">
  ${jsonLdScript}
  ${CSS}
  <style>${langSwitcherCss}</style>
  <noscript><style>@media (max-width: 768px) { .nav-menu-btn { display: none !important; } .nav { height: auto; min-height: 56px; flex-wrap: wrap; padding: 8px 16px; } .nav-links { display: flex; flex-wrap: wrap; gap: 8px 16px; width: 100%; padding: 4px 0 8px; } }</style></noscript>
  ${extra?.extraCss ? `<style>${extra.extraCss}</style>` : ""}${isRfbForsideV2Enabled() ? `<style>${V2_NAV_CSS}</style>` : ""}
</head>
<body>
  <nav class="nav">
    <a href="${localizedPath("/", lang)}" class="nav-logo"><div class="nav-icon">🌱</div> <span translate="no">${getConfig().display_name}</span></a>
    <button type="button" class="nav-menu-btn" id="navMenuBtn" aria-expanded="false" aria-controls="navLinks"><span class="nav-menu-icon" aria-hidden="true"></span><span>${escapeHtml(t(lang, "nav.menu"))}</span></button>
    <div class="nav-links" id="navLinks">
      <a href="${localizedPath("/sok", lang)}">${escapeHtml(t(lang, "nav.search"))}</a>
      <a href="${localizedPath(isRfbForsideV2Enabled() ? HVORDAN_DET_FUNGERER_PATH : "/teknologi", lang)}">${escapeHtml(t(lang, "nav.how_it_works"))}</a>
      <a href="${localizedPath("/om", lang)}">${escapeHtml(t(lang, "nav.about"))}</a>${rfbFrontFaqNavLink(lang)}
      ${langSwitcher}
      <a href="${forProducersNavHref(lang)}" class="nav-cta">${escapeHtml(t(lang, "nav.for_producers"))}</a>
    </div>${extra?.navLoginHref ? `
    <a href="${extra.navLoginHref}" class="nav-login">${escapeHtml(t(lang, "footer.login"))}</a>` : ""}
  </nav>
  ${content}
  <footer class="ft">
    <div class="ft-inner">
      <div>
        <div class="ft-brand"><span translate="no">${getConfig().display_name}</span></div>
        <div class="ft-desc">${escapeHtml(isRfbForsideV2Enabled() ? V2_FOOTER_TAGLINE[lang === "en" ? "en" : "no"] : t(lang, "footer.tagline"))}</div>
      </div>
      <div class="ft-col">
        <h4>${escapeHtml(t(lang, "footer.platform"))}</h4>
        <a href="${localizedPath("/sok", lang)}">${escapeHtml(t(lang, "footer.search_producers"))}</a><a href="${localizedPath("/reise", lang)}">${lang === "en" ? "Along your route" : "Langs ruten"}</a><a href="${localizedPath("/kategori", lang)}">${lang === "en" ? "Sales channels" : "Salgskanaler"}</a><a href="${localizedPath("/teknologi", lang)}">${escapeHtml(t(lang, "footer.how_it_works"))}</a><a href="${localizedPath("/om", lang)}">${escapeHtml(t(lang, "footer.about_link"))}</a><a href="${localizedPath("/personvern", lang)}">${escapeHtml(t(lang, "footer.privacy"))}</a><a href="${localizedPath(KJOPSVILKAR_PATH, lang)}">${escapeHtml(t(lang, "footer.terms_of_purchase"))}</a>${slikRangererViFooterLink(lang)}<a href="/samtaler">${escapeHtml(t(lang, "nav.conversations"))}</a><a href="${localizedPath("/kontakt", lang)}">${lang === "en" ? "Contact us" : "Kontakt oss"}</a>${rfbFrontFaqFooterLink(lang)}
      </div>
      <div class="ft-col">
        <h4>${escapeHtml(t(lang, "footer.for_producers"))}</h4>
        ${isForProdusenterPageEnabled() ? `<a href="${localizedPath(FOR_PRODUSENTER_PATH, lang)}">${lang === "en" ? "How it works for producers" : "Slik fungerer det"}</a>` : ""}<a href="/selger">${escapeHtml(t(lang, "footer.register"))}</a><a href="/selger">${escapeHtml(t(lang, "footer.login"))}</a>${rfbFooterTipsLinkHtml(lang === "en" ? "en" : "no")}
      </div>
      <div class="ft-col">
        <h4>${escapeHtml(t(lang, "footer.for_developers"))}</h4>
        ${isRfbForsideV2Enabled() ? `<a href="${localizedPath("/teknologi", lang)}">${escapeHtml(V2_FOOTER_LABELS[lang === "en" ? "en" : "no"].technology)}</a>` : ""}<a href="/api/marketplace/search?q=mat">${escapeHtml(t(lang, "footer.api"))}</a><a href="https://github.com/slookisen/lokal">${escapeHtml(t(lang, "footer.github"))}</a><a href="https://www.npmjs.com/package/lokal-mcp">${escapeHtml(isRfbForsideV2Enabled() ? V2_FOOTER_LABELS[lang === "en" ? "en" : "no"].aiConnection : t(lang, "footer.mcp_server"))}</a>
      </div>
    </div>
    <div class="ft-bottom">${escapeHtml(t(lang, "footer.copyright", { year: new Date().getFullYear() }))}</div>
    <div class="ft-company">${companyFooterLineHtml(toSiteLang(lang), { contactHref: localizedPath("/kontakt", lang) })}</div>
  </footer>${isNyeForsiderPreview() ? RFB_PREVIEW_BADGE : ""}
  ${langSwitcherJs}
  ${NAV_MENU_JS}
</body>
</html>`;
  // P2: in the footer «Hvordan det fungerer» goes to the page for buyers, and
  // the market networks get a link beside the sales channels. Done on the
  // finished footer so the column's own line stays as it is.
  if (!isRfbForsideV2Enabled()) return page;
  const v2L: V2Lang = lang === "en" ? "en" : "no";
  return applyV2FooterLinks(page, {
    howFrom: `<a href="${localizedPath("/teknologi", lang)}">${escapeHtml(t(lang, "footer.how_it_works"))}</a>`,
    howTo: `<a href="${localizedPath(HVORDAN_DET_FUNGERER_PATH, lang)}">${escapeHtml(t(lang, "footer.how_it_works"))}</a>`,
    channels: `<a href="${localizedPath("/kategori", lang)}">${lang === "en" ? "Sales channels" : "Salgskanaler"}</a>`,
    networks: `<a href="${localizedPath(MARKEDSNETTVERK_PATH, lang)}">${escapeHtml(V2_FOOTER_LABELS[v2L].networks)}</a>`,
  });
}

// ─── Producer card HTML (reused across pages) ───────────────

// ─── Card location line — the distance honesty rule ─────────
// dev-request 2026-07-25-reisesok-korridor-discovery-og-naerhetssok, Fase 1c.
//
// The three producer cards below all rendered `city · X km` straight off
// location.distanceKm. discover() now WITHHOLDS distanceKm for producers whose
// position is a city/kommune centroid (services/geo-precision.ts) — writing
// "2,4 km" from a centroid is a number we invented. `distanceLabel` is the
// server's honest alternative; in a card the city name is already on the line,
// so the suffix is the short "omtrentlig posisjon" rather than repeating it.
// Producers with unknown provenance (geo_precision NULL — every pre-Fase-1
// row) still carry distanceKm and render exactly as before.
function cardLocationText(a: any, suffix: string = ""): string {
  const city = a.city || a.location?.city || "";
  const base = `${escapeHtml(city)}${suffix}`;
  const distKm = a.location?.distanceKm;
  if (distKm != null) {
    return `${base} &middot; ${distKm < 1 ? (distKm * 1000).toFixed(0) + " m" : distKm.toFixed(1) + " km"}`;
  }
  if (a.location?.distanceLabel) return `${base} &middot; omtrentlig posisjon`;
  return base;
}

/**
 * P2-4: the profile's own «om oss» text for a card on a Norwegian page, so a
 * profile whose short description is stored in English shows its Norwegian
 * text where it has one. "" while RFB_FORSIDE_V2_ENABLED is off, on other
 * languages, and when the profile has no such text. Read as the profile page
 * reads it: publicOwnerAboutText, then normalizeProse, which takes out the
 * enrichment job's internal notes («NB: …», «kontakt bør bekreftes av
 * verifier») and decodes HTML entities; then cut to card length.
 */
function norwegianCardAbout(agentId: unknown, lang: Lang): string {
  if (lang !== "no" || typeof agentId !== "string" || !agentId || !isRfbForsideV2Enabled()) return "";
  try {
    const row = getDb().prepare("SELECT about FROM agent_knowledge WHERE agent_id = ?").get(agentId) as { about: string | null } | undefined;
    const raw = publicOwnerAboutText(agentId, typeof row?.about === "string" ? row.about.trim() : "");
    if (!raw || isJunkDescription(raw)) return "";
    // readableProse: read straight from the table, so codes for tags and a tag
    // the scrape cut off are taken away here, as getKnowledge() does elsewhere.
    const about = normalizeProse(readableProse(raw)).replace(/\s+/g, " ").trim();
    if (about.length <= 20) return "";
    return about.length > 180 ? `${about.slice(0, 177).trimEnd()}…` : about;
  } catch {
    return "";
  }
}

/** What a list says about a producer, in both looks. */
function cardDescription(a: any, lang: Lang): string {
  const desc = norwegianCardAbout(a.id, lang) || a.description || "";
  if (!isJunkDescription(desc)) return desc;
  console.log(`[description-guard] suppressed junk description (producerCard) for ${a.id} (${a.name})`);
  return "";
}

/** The language of a page in the new look (Swedish keeps the old one). */
const sideLang = (lang: Lang): SideLang => (lang === "en" ? "en" : "no");

/** The same producer as a row in the new look's lists (rfb-lister-v2.ts). */
const listRow = (lang: SideLang) => (a: any): ListRow => {
  return {
    id: String(a.id),
    href: localizedPath("/produsent/" + slugify(a.name), lang),
    name: String(a.name || ""),
    placeHtml: cardLocationText(a),
    about: cardDescription(a, lang),
    aboutNb: lang !== "no" && !inEnglish.has(a),
    kinds: [...new Set<string>((a.categories || []).filter((c: unknown) => typeof c === "string" && c).map((c: string) => catLabel(c, lang)))],
    verified: !!a.isVerified,
  };
};

/** What every list page in the new look needs from this file. */
const listPageWords = (lang: SideLang) => ({ lang, allKinds: Object.keys(CATEGORY_MAP).map((key) => ({ key, label: catLabel(key, lang) })), searchButton: t(lang, "home.search_btn") });
export const sideWords = (lang: SideLang = "no") => ({ ...listPageWords(lang), home: t(lang, "nav.home"), searchAria: t(lang, "home.search_aria") });
const listHome = (lang: SideLang) => ({ name: t(lang, "nav.home"), href: localizedPath("/", lang) });
/** What the page about a place says of its producers, in English (cityPageHandler has the Norwegian). */
function cityInEnglish(goods: string[], verified: number): string {
  const kinds = goods.filter(Boolean);
  const list = kinds.length > 1 ? `${kinds.slice(0, -1).join(", ")} and ${kinds[kinds.length - 1]}` : kinds[0];
  return [
    list ? DELER_EN.vanligeVarer.replace("{varer}", () => list) : "",
    verified === 0 ? DELER_EN.taKontakt : verified === 1 ? DELER_EN.enVerifisert : DELER_EN.flereVerifisert.replace("{n}", String(verified)),
  ].filter(Boolean).join(" ");
}
/** Over a list on an English page, when a text in it is the producer's own Norwegian. */
const norwegianTextsNote = (rows: ListRow[]): string => (rows.some((r) => r.aboutNb && r.about) ? `<p class="li2-kilde" style="margin:0 0 16px">${escapeHtml(DELER_EN.norskeTekster)}</p>` : "");

function producerCard(a: any, _matchReasons?: string[], lang: Lang = "no"): string {
  const cityText = cardLocationText(a);
  const slug = slugify(a.name);
  const cats = (a.categories || []).slice(0, 3).map((c: string) => `<span class="tag">${catEmoji(c)} ${escapeHtml(catLabel(c, lang))}</span>`).join("");
  const desc = cardDescription(a, lang);
  const verified = a.isVerified ? `<span class="badge badge-v">&#10003; ${escapeHtml(t(lang, "producer.verified"))}</span>` : "";
  // EN viewers see a discreet "Norwegian original" hint when descriptions
  // have not been translated yet (we only have NO descriptions for now).
  const noteHtml = (lang === "en" && desc) ? `<div class="pc-note" title="${escapeHtml(t(lang, "common.translate_note"))}" style="font-size:11px;color:#888;margin-top:4px;">\u{1F1F3}\u{1F1F4} ${escapeHtml(t(lang, "common.from_norwegian"))}</div>` : "";

  return `<a href="${localizedPath("/produsent/" + slug, lang)}" class="pc">
    <div class="pc-top">
      <div>
        <div class="pc-name" translate="no">${escapeHtml(a.name)}</div>
        <div class="pc-city" translate="no">${cityText}</div>
      </div>
      ${verified}
    </div>
    ${desc ? `<div class="pc-desc"${lang === "en" ? ' lang="nb"' : ""}>${escapeHtml(desc)}</div>${noteHtml}` : ""}
    <div class="pc-tags">${cats}</div>
    <div class="pc-foot">
      <span class="pc-link">${escapeHtml(t(lang, "common.see_profile"))}</span>
    </div>
  </a>`;
}

// ─── Integration test 2026-10-17 (I-G): knowledge fields read by type ─────
// The knowledge columns are JSON whose shape nothing enforces. getAgentInfo
// (I-F) hands each list over in its declared shape, but the fields inside a
// product or an opening-hours entry are typed where they are read. Before
// this, the producer page showed a price stored as an object as
// "[object Object]" and hours without times as "undefined – undefined", and
// answered 500 on a day that is a number, a month list stored as text or a
// seasonality entry whose months are not a list; the front page answered 500
// when a featured producer's hours held a number. Well-formed values give
// exactly the text they gave before.

/** A product entry's name: a text entry is its own name, an object its text `name`; anything else has none. */
function productNameText(p: unknown): string {
  if (typeof p === "string") return p;
  const name = p !== null && typeof p === "object" ? (p as { name?: unknown }).name : undefined;
  return typeof name === "string" ? name : "";
}

// ─── Produktimport skive 2: the products card's date line ───────────────
// dev-request 2026-10-21-rfb-produktimport-fra-egen-nettside. Above the
// products: «Priser hentet fra hommelstad.no 21. okt. 2026 · bekreftet av
// eier» (imported / auto-synced) or «Oppdatert av eier 21. okt. 2026» (typed
// by the owner), from the newest dated owner product with a shown price, plus
// the price caveat. Only owner-stated products (ProductInfo.source) are dated;
// a list without one gives "" and the card is exactly as before.

/** A date as «21. okt. 2026» / «21 Oct 2026», Norwegian time; "" if not a date. */
function productDateText(iso: unknown, lang: Lang): string {
  const at = typeof iso === "string" ? Date.parse(iso) : NaN;
  if (!Number.isFinite(at)) return "";
  const locale = lang === "en" ? "en-GB" : lang === "sv" ? "sv-SE" : "nb-NO";
  return new Date(at).toLocaleDateString(locale, { timeZone: "Europe/Oslo", day: "numeric", month: "short", year: "numeric" });
}

/** The products card's date line + price caveat as HTML, or "" when no owner product has a date. */
export function productDateLineHtml(products: unknown[], lang: Lang, env: NodeJS.ProcessEnv = process.env): string {
  let newest: { at: number; iso: string; host: string; confirmed: boolean; auto: boolean } | null = null;
  for (const p of products) {
    if (!p || typeof p !== "object") continue;
    const { source, sourceUrl, fetchedAt, confirmedAt } = p as Record<string, unknown>;
    // Only a product that shows a price is dated: the line is about prices
    // (an owner who hides prices gets no line).
    if (!OWNER_PRODUCT_SOURCES.includes(source as any) || !productPriceText((p as { price?: unknown }).price)) continue;
    let host = "";
    if (source !== "owner_manual" && typeof sourceUrl === "string") {
      try { host = new URL(sourceUrl).hostname.replace(/^www\./, ""); } catch { host = ""; }
    }
    // Imported: the fetch date (owner confirmation as a suffix); typed: the owner's date.
    const iso = host && typeof fetchedAt === "string" ? fetchedAt : confirmedAt;
    const at = typeof iso === "string" ? Date.parse(iso) : NaN;
    if (!Number.isFinite(at) || (newest && at <= newest.at)) continue;
    newest = {
      at, iso: iso as string, host: iso === fetchedAt ? host : "", confirmed: typeof confirmedAt === "string" && !!confirmedAt,
      auto: source === "owner_auto_sync",
    };
  }
  if (!newest) return "";
  const date = productDateText(newest.iso, lang);
  if (!date) return "";
  // Skive 4-2a: the newest price came from the weekly auto-sync → «Oppdatert
  // automatisk fra <domene> <dato>» (only with PRODUCT_AUTO_SYNC_ENABLED on;
  // off = exactly the line above).
  const line = newest.host && newest.auto && productAutoSyncEnabled(env)
    ? t(lang, "producer.products_auto_updated", { host: newest.host, date })
    : newest.host
    ? t(lang, "producer.products_prices_fetched", { host: newest.host, date }) +
      (newest.confirmed ? ` \u00b7 ${t(lang, "producer.products_confirmed_by_owner")}` : "")
    : t(lang, "producer.products_updated_by_owner", { date });
  return `<p class="prod-dates" style="margin:0 0 10px;font-size:0.8rem;color:var(--g500);">${escapeHtml(line)}<br>${escapeHtml(t(lang, "producer.products_price_caveat"))}</p>`;
}

/**
 * The rows of the producer page's hours card ("Åpningstider"), from the
 * entries of utils/opening-hours.ts (slice I-H). An entry with times is
 * "<days> | <open> – <close> (<period; note>)"; an entry without times is
 * "<days> | <note>", or the note alone in the time column when it has no day
 * (a text entry, {note}, or a marker day such as "by-appointment"). Days are
 * in the page language ("Lørdag" is "Saturday" on /en); a label that names no
 * weekday ("Varierer", "Påske") is shown as written. `today` (Monday = 0, in
 * Norway) highlights every entry that covers it, ranges too, except an entry
 * that holds only in part of the year: a period ("Mai–September") or, slice
 * I-O, a season note ("Sesongåpent til ca. 20. september"; isSeasonalEntry).
 * It may not hold today. null (weekdayOfTodaysHours: a holiday) highlights
 * none. For the declared form ({day, open, close, note}) the rows are the ones
 * I-G gave.
 */
export function openingHoursCardHtml(entries: readonly OpeningHoursEntry[], lang: Lang, today: number | null): string {
  return entries.map((h) => {
    const label = entryDaysLabel(h, lang);
    const qualifier = [h.period, h.note].filter(Boolean).join("; ");
    const time = h.open !== undefined && h.close !== undefined
      ? `${escapeHtml(h.open)} \u2013 ${escapeHtml(h.close)}${qualifier ? ` (${escapeHtml(qualifier)})` : ""}`
      : escapeHtml(qualifier);
    if (!label) return `<div class="hrs-day"></div><div class="hrs-time">${time}</div>`;
    const isToday = today !== null && !isSeasonalEntry(h) && h.days.includes(today as OpeningHoursEntry["days"][number]);
    const cls = isToday ? " hrs-today" : "";
    const todayBadge = isToday ? `<span class="hrs-open"><span class="hrs-dot"></span> ${escapeHtml(t(lang, "producer.today"))}</span>` : "";
    return `<div class="hrs-day${cls}">${escapeHtml(label)}${todayBadge}</div><div class="hrs-time${cls}">${time}</div>`;
  }).join("");
}

// ─── PR-84: "Open now" computation from openingHours ───────

/**
 * The front-page card's "Åpent nå" / "Stengt" line. Slice I-H: the day and
 * interval rule of utils/opening-hours.ts (openingStatusAt, Europe/Oslo), so
 * "monday", "Lørdag", "mon-sun" and "Man-fre" count as well as "mon" (they
 * never matched before, and the card said "Stengt" in opening hours), and
 * hours past midnight ("12:00–01:30") are open until the closing time on the
 * next day. null (no line) when no entry says which days and times it is open.
 * Slice I-O: free text for the whole field in the day-and-time form ("Man-Fre
 * 07-22, Lor 08-22") counts as its day rows, as on the producer page; other
 * text still says nothing. An entry with a season note counts for nothing,
 * as one with a period. No line on a holiday either.
 */
export function isOpenNow(openingHours: unknown, at: Date = new Date()): { isOpen: boolean; todayLabel?: string } | null {
  const status = openingStatusAt(normalizeOpeningHours(openingHours), at);
  if (!status) return null;
  const today = status.today;
  return today ? { isOpen: status.isOpen, todayLabel: `${today.open}–${today.close}` } : { isOpen: false };
}

// ─── PR-84: Ultra-rich card for positions 1-3 (claimed top producers) ───

function producerCardUltraRich(a: any, knowledge: any, lang: Lang = "no", organicAllowed = false): string {
  const postal = knowledge?.postalCode ? ` ${escapeHtml(knowledge.postalCode)}` : "";
  const cityText = cardLocationText(a, postal);
  const slug = slugify(a.name);
  const cats = (a.categories || []).slice(0, 5).map((c: string) => `<span class="tag">${catEmoji(c)} ${escapeHtml(catLabel(c, lang))}</span>`).join("");

  // Description: prefer knowledge.about, fall back to agent description. Cap at 350 chars.
  let desc = (knowledge?.about && knowledge.about.length > 20) ? knowledge.about : (a.description || "");
  if (isJunkDescription(desc)) {
    console.log(`[description-guard] suppressed junk description (producerCardUltraRich) for ${a.id} (${a.name})`);
    desc = "";
  }
  if (desc.length > 350) desc = desc.slice(0, 347).trimEnd() + "…";

  const verified = `<span class="badge badge-v">&#10003; ${escapeHtml(t(lang, "producer.verified"))}</span>`;

  // Rating: "★ 4.7 · 159 anmeldelser på Google". The stored rating is Google's,
  // so the source is always named (dev-request 2026-10-16-rfb-strukturerte-data-
  // tredjepartsrating-og-places-treffvakt, S2). Nothing in RATING_DISPLAY_MODE
  // 'hidden', the mode since S4-A1a.
  const ratingDisplay = formatRatingDisplay({ rating: knowledge?.googleRating, count: knowledge?.googleReviewCount, source: "google" }, lang);
  const rating = ratingDisplay ? `<span class="pc-rating">${escapeHtml(ratingDisplay.text)}</span>` : "";

  // Product summary line: top 3 product names with category-emoji + "+N produkter"
  const products = Array.isArray(knowledge?.products) ? knowledge.products : [];
  let productLine = "";
  if (products.length) {
    // I-G: a text entry is its own name (it used to show as the emoji alone).
    const top = products.slice(0, 3).map((p: any) => `${catEmoji(p.category || "")} ${escapeHtml(productLabel(productNameText(p), lang, { organicAllowed }))}`).join(", ");
    const more = products.length > 3 ? ` <span class="pc-more">+${products.length - 3} ${escapeHtml(lang === "en" ? "products" : "produkter")}</span>` : "";
    productLine = `<div class="pc-products">${top}${more}</div>`;
  }

  // Address
  const addressLine = knowledge?.address
    ? `<div class="pc-meta-line">📍 ${escapeHtml(knowledge.address)}</div>`
    : "";

  // Open-now indicator (only if openingHours present)
  let openLine = "";
  const openInfo = isOpenNow(knowledge?.openingHours);
  if (openInfo) {
    const label = openInfo.isOpen
      ? `<span class="pc-open-now">${escapeHtml(lang === "en" ? "Open now" : "Åpent nå")}</span>`
      : `<span class="pc-closed">${escapeHtml(lang === "en" ? "Closed" : "Stengt")}</span>`;
    const hours = openInfo.todayLabel ? ` <span class="pc-hours">${escapeHtml(openInfo.todayLabel)}</span>` : "";
    openLine = `<div class="pc-meta-line">🕒 ${label}${hours}</div>`;
  }

  // Phone
  const phoneLine = isDisplayablePhone(knowledge?.phone)
    ? `<div class="pc-meta-line">📞 ${escapeHtml(knowledge.phone)}</div>`
    : "";

  // TODO PR-84-followup: image support when knowledge.images populates
  const noteHtml = (lang === "en" && desc) ? `<div class="pc-note" title="${escapeHtml(t(lang, "common.translate_note"))}" style="font-size:11px;color:#888;margin-top:4px;">\u{1F1F3}\u{1F1F4} ${escapeHtml(t(lang, "common.from_norwegian"))}</div>` : "";

  return `<a href="${localizedPath("/produsent/" + slug, lang)}" class="pc pc-ultra">
    <div class="pc-top">
      <div>
        <div class="pc-name" translate="no">${escapeHtml(a.name)}${rating}</div>
        <div class="pc-city" translate="no">${cityText}</div>
      </div>
      ${verified}
    </div>
    ${desc ? `<div class="pc-desc"${lang === "en" ? ' lang="nb"' : ""}>${escapeHtml(desc)}</div>${noteHtml}` : ""}
    ${productLine}
    <div class="pc-meta">
      ${addressLine}
      ${openLine}
      ${phoneLine}
    </div>
    <div class="pc-tags">${cats}</div>
    <div class="pc-foot">
      <span class="pc-link">${escapeHtml(t(lang, "common.see_profile"))}</span>
    </div>
  </a>`;
}

// ─── PR-84: Medium-rich card for positions 4-11 (claimed producers) ───

function producerCardMediumRich(a: any, knowledge: any, lang: Lang = "no"): string {
  // `city` is still needed on its own below: the address line falls back to it
  // when knowledge carries no street address. cardLocationText() owns only the
  // distance half of the location line.
  const city = a.city || a.location?.city || "";
  const cityText = cardLocationText(a);
  const slug = slugify(a.name);
  const cats = (a.categories || []).slice(0, 3).map((c: string) => `<span class="tag">${catEmoji(c)} ${escapeHtml(catLabel(c, lang))}</span>`).join("");

  // Description: keep existing truncation behavior (~180 chars)
  let desc = a.description || "";
  if (isJunkDescription(desc)) {
    console.log(`[description-guard] suppressed junk description (producerCardMediumRich) for ${a.id} (${a.name})`);
    desc = "";
  }
  if (desc.length > 180) desc = desc.slice(0, 177).trimEnd() + "…";

  const verified = `<span class="badge badge-v">&#10003; ${escapeHtml(t(lang, "producer.verified"))}</span>`;

  // Same attributed rating text as the ultra-rich card (S2).
  const ratingDisplay = formatRatingDisplay({ rating: knowledge?.googleRating, count: knowledge?.googleReviewCount, source: "google" }, lang);
  const rating = ratingDisplay ? `<span class="pc-rating">${escapeHtml(ratingDisplay.text)}</span>` : "";

  // Address line: full address, or fall back to city
  const addressVal = knowledge?.address || city;
  const addressLine = addressVal
    ? `<div class="pc-meta-line">📍 ${escapeHtml(addressVal)}</div>`
    : "";

  // Phone OR website (first available)
  let contactLine = "";
  if (isDisplayablePhone(knowledge?.phone)) {
    contactLine = `<div class="pc-meta-line">📞 ${escapeHtml(knowledge.phone)}</div>`;
  } else if (knowledge?.website) {
    const cleanWeb = String(knowledge.website).replace(/^https?:\/\//, "").replace(/\/$/, "");
    contactLine = `<div class="pc-meta-line">🌐 ${escapeHtml(cleanWeb)}</div>`;
  }

  // Product count
  const products = Array.isArray(knowledge?.products) ? knowledge.products : [];
  const productLine = products.length
    ? `<div class="pc-meta-line">🛒 ${products.length} ${escapeHtml(lang === "en" ? "products" : "produkter")}</div>`
    : "";

  // TODO PR-84-followup: image support when knowledge.images populates
  const noteHtml = (lang === "en" && desc) ? `<div class="pc-note" title="${escapeHtml(t(lang, "common.translate_note"))}" style="font-size:11px;color:#888;margin-top:4px;">\u{1F1F3}\u{1F1F4} ${escapeHtml(t(lang, "common.from_norwegian"))}</div>` : "";

  return `<a href="${localizedPath("/produsent/" + slug, lang)}" class="pc pc-medium">
    <div class="pc-top">
      <div>
        <div class="pc-name" translate="no">${escapeHtml(a.name)}${rating}</div>
        <div class="pc-city" translate="no">${cityText}</div>
      </div>
      ${verified}
    </div>
    ${desc ? `<div class="pc-desc"${lang === "en" ? ' lang="nb"' : ""}>${escapeHtml(desc)}</div>${noteHtml}` : ""}
    <div class="pc-meta">
      ${addressLine}
      ${contactLine}
      ${productLine}
    </div>
    <div class="pc-tags">${cats}</div>
    <div class="pc-foot">
      <span class="pc-link">${escapeHtml(t(lang, "common.see_profile"))}</span>
    </div>
  </a>`;
}

// ─── The front page in five parts (RFB_FORSIDE_V2_ENABLED) ──
// A2A dev-request 2026-12-15-produsentloftet-p2-forsidene-ryddes. The texts,
// the daily selection and the markup are in routes/rfb-forside-v2.ts.

/**
 * What a question on the front page may be made of, next to the search's own
 * words for goods and its place names. A search on the site makes a
 * conversation, so the question is free text from anyone, and part 2 shows it
 * under our name, right above an answer about a named producer (first and
 * second review of lokal#1830, B1). A list of allowed words was not enough:
 * «er», «et» and a category word make a sentence about someone («… er et
 * svin»), and signs that are not letters were never read. So a question is
 * shown only when it has one of a few fixed shapes (frontPageQuestionText).
 */
const FRONT_PAGE_OPENINGS: string[][] = [
  "hvor kan jeg kjøpe", "hvor kan man kjøpe", "hvor kan jeg finne", "hvor finner jeg", "hvor får jeg kjøpt", "hvor får jeg tak i",
  "hvem selger", "finnes det", "fins det", "where can i buy", "where can i find", "where to buy", "who sells",
].map((phrase) => phrase.split(" "));
/** Words that may stand in front of the goods. They describe the goods; none of them judges. */
const FRONT_PAGE_MODIFIERS = new Set(["fersk", "ferske", "ferskt", "økologisk", "økologiske", "lokal", "lokale", "lokalt", "kortreist", "kortreiste", "fresh", "local", "organic"]);
/** Goods and ways of selling that are no category keyword of the search. */
const FRONT_PAGE_GOODS = new Set(["lokalmat", "gårdsmat", "gårdsbutikk", "gårdsbutikker", "gårdsutsalg", "selvplukk", "reko", "rekoring"]);
const FRONT_PAGE_JOINS = new Set(["og", "eller", "and", "or"]);
/** What may stand between the goods and the place, the longest first. */
const FRONT_PAGE_PLACE_LINKS: string[][] = ["i nærheten av", "i", "på", "ved", "nær", "rundt", "near", "in", "around"].map((phrase) => phrase.split(" "));
/**
 * Place names that are also everyday words, some of them pronouns or verbs
 * («hennes» is a postal town in Hadsel, «his» one in Arendal). The search
 * knows them as places as before; the front page shows no question with one
 * of them, since «pølser i hennes» reads as something else than a search
 * (third review of lokal#1830, R-2).
 */
const FRONT_PAGE_PLACE_WORDS_NOT_SHOWN = new Set(["hennes", "his", "son", "herre", "ler", "tro", "fall", "drag", "hole", "hell"]);
/**
 * A word the front page may show as a place. The list is read without
 * hyphens, as isPlaceWord() reads the word: «hen-nes» is «hennes» to both
 * (fourth review of lokal#1830, R-1).
 */
const isFrontPagePlace = (w: string): boolean => !FRONT_PAGE_PLACE_WORDS_NOT_SHOWN.has(w.replace(/-/g, "")) && isPlaceWord(w);
/** Plain letters in words, one space or hyphen between them, and at most one question mark at the end. Nothing else: no digit, no sign, no dot. */
const FRONT_PAGE_QUESTION_TEXT = /^[a-zæøåéèêóòôüöä]+(?:[ -][a-zæøåéèêóòôüöä]+)*\??$/;
const FRONT_PAGE_QUESTION_MAX_LENGTH = 80;
/**
 * How many of the newest conversations part 2 looks through for one it may
 * show. The part says «Spurt nylig», so it does not look further back than
 * this; a question on the list that nobody has asked lately is not shown.
 */
export const FRONT_PAGE_QUESTION_LOOKBACK = 24;

let frontPageCategoryWords: Set<string> | null = null;
/** Every word of the search's category keywords («egg», «poteter», «honning», «rå melk» as «rå» and «melk»). */
function categoryWordsOfSearch(): Set<string> {
  if (!frontPageCategoryWords) {
    const words = new Set<string>();
    for (const [category, keywords] of Object.entries(PRODUCT_CATEGORY_KEYWORDS)) {
      for (const keyword of [category, ...keywords]) for (const w of keyword.toLowerCase().match(/\p{L}+/gu) || []) words.add(w);
    }
    frontPageCategoryWords = words;
  }
  return frontPageCategoryWords;
}

/**
 * The text of a question as the front page may show it, or null when it may
 * not be shown. Two ways in:
 *
 *   1. The whole question is the name of a producer in the catalog, letter
 *      for letter (case and runs of spaces aside). The text shown is the
 *      name as the catalog has it.
 *   2. The question is written with plain letters only
 *      (FRONT_PAGE_QUESTION_TEXT) and has this shape: an optional opening
 *      («hvor kan jeg kjøpe», «finnes det», …), then goods (category
 *      keywords of the search, joined by «og»/«eller», each with optional
 *      words like «ferske» in front), then optionally a link word («i»,
 *      «i nærheten av», …) and one place word. Or one place word alone.
 *
 * Everything else is passed over: a digit, an emoji, a letter-like sign, a
 * dot, a word outside the lists, a person's name next to goods. The
 * question still stands on /samtaler as before. The sign check is the only
 * lock against signs next to a place word: isPlaceWord() looks a place up
 * with every sign removed, so «Hamar🖕» is «hamar» to it. What is left:
 * goods that are also words for people («svin»), and the place names that
 * are also other words and do not stand in
 * FRONT_PAGE_PLACE_WORDS_NOT_SHOWN, can be shown as what they are in a
 * search, alone or as «goods in place».
 * `producerNames` is read only when the shape does not fit.
 */
export function frontPageQuestionText(question: string, producerNames: () => string[]): string | null {
  const raw = String(question ?? "").normalize("NFC").replace(/ +/g, " ").trim();
  if (!raw || raw.length > FRONT_PAGE_QUESTION_MAX_LENGTH) return null;
  const lower = raw.toLowerCase();
  if (FRONT_PAGE_QUESTION_TEXT.test(lower) && frontPageQuestionHasShape(lower.replace(/\?$/, "").split(" "))) return raw;
  try {
    const fold = (text: string): string => String(text ?? "").normalize("NFC").replace(/\s+/g, " ").trim().toLowerCase();
    const name = producerNames().find((n) => fold(n) === lower);
    return name ? String(name).replace(/\s+/g, " ").trim() : null;
  } catch {
    return null;
  }
}

/** Whether a question may stand on the front page as «Et ekte spørsmål» (frontPageQuestionText says what is shown). */
export function frontPageQuestionMayBeShown(question: string, producerNames: () => string[]): boolean {
  return frontPageQuestionText(question, producerNames) !== null;
}

/** The second way in of frontPageQuestionText: [opening] goods [link place] | place. `tokens` are lower-case words. */
function frontPageQuestionHasShape(tokens: string[]): boolean {
  const categoryWords = categoryWordsOfSearch();
  const isGoods = (w: string | undefined): boolean => !!w && (categoryWords.has(w) || FRONT_PAGE_GOODS.has(w));
  const startsAt = (phrases: string[][], at: number): string[] | undefined => phrases.find((ph) => ph.every((w, k) => tokens[at + k] === w));
  const opening = startsAt(FRONT_PAGE_OPENINGS, 0);
  let i = opening ? opening.length : 0;
  let goods = 0;
  while (i < tokens.length && goods < 4) {
    let j = i;
    if (goods > 0 && FRONT_PAGE_JOINS.has(tokens[j]!)) j++;
    while (j < tokens.length && FRONT_PAGE_MODIFIERS.has(tokens[j]!)) j++;
    if (!isGoods(tokens[j])) break;
    goods++;
    i = j + 1;
  }
  if (i === tokens.length) return goods > 0;
  // What is left is a place: after goods it needs its link word, alone it is one word and nothing else.
  const link = startsAt(FRONT_PAGE_PLACE_LINKS, i);
  if (goods === 0) return !opening && !link && tokens.length === 1 && isFrontPagePlace(tokens[0]!);
  if (!link) return false;
  const place = tokens.slice(i + link.length);
  return place.length === 1 && isFrontPagePlace(place[0]!);
}

/** A line of an automatic answer that starts its contact part or what follows it (address, phone, e-mail, web, profile link, delivery, payment). */
const AUTO_REPLY_CONTACT_LINE = /^(?:Kontakt(?: oss)?:|\u{1F4CD}|\u{1F4DE}|\u2709|\u{1F310}|\u{1F517}|\u{1F69A}|\u{1F4B3}|Ta kontakt med )/u;

/**
 * The part of an automatic answer the front page shows: its lines up to the
 * contact part (what the profile says it has, and the opening hours), as one
 * line of at most 240 characters. A line with an e-mail address or a link is
 * left out wherever it stands (the owner's own text can hold one). First
 * review of lokal#1830 (R1): the whole answer, flattened, put the address,
 * the e-mail address and a raw link on the front page.
 */
export function frontPageAnswerText(body: string): string {
  const kept: string[] = [];
  for (const raw of String(body ?? "").split("\n")) {
    const line = raw.trim();
    if (!line) continue;
    if (AUTO_REPLY_CONTACT_LINE.test(line) || line === HIDDEN_CONTACT_NOTE_NB) break;
    if (/@|https?:\/\/|www\./i.test(line)) continue;
    kept.push(line);
  }
  // The answer is written for a chat: drop its bold and italic marks and line breaks.
  const answer = kept.join(" ").replace(/\*\*|(^|\s)_|_(\s|$)/g, "$1$2").replace(/\s+/g, " ").trim();
  // Second review (R-3): a thin profile leaves only the heading («Ifølge profilen til X:»). That is no answer.
  if (answer.endsWith(":")) return "";
  return answer.length > 240 ? `${answer.slice(0, 240).trimEnd()}…` : answer;
}

/**
 * Part 2: the newest conversation whose question is on the list that has
 * been read through in advance (config/forside-ekte-sporsmal.ts; Daniel
 * 2026-12-18, post 20, alternative a), that may be shown (no phone number,
 * e-mail address or national identity number, no machine text, and one of
 * the shapes frontPageQuestionText accepts), that got an automatic answer
 * with something in it, and whose producer is on the public lists today.
 * null when there is none: the part is then left out. An empty list gives
 * null before anything is read, and nothing here falls back to a question
 * that is not on the list.
 *
 * The producer: the answer names the producer and says what its profile
 * says. A profile that has since been hidden, paused by its owner or taken
 * off the lists is on no public list (getActiveAgents()), and must not stand
 * on the front page in an old answer either.
 *
 * `reviewed` is a parameter so a test can give its own list.
 */
export function pickFrontPageQuestion(reviewed: ReadonlySet<string> = reviewedQuestionKeys()): V2Question | null {
  try {
    if (reviewed.size === 0) return null;
    const convs = withoutSellerEmailAlways(conversationService.listConversations({ limit: FRONT_PAGE_QUESTION_LOOKBACK }));
    let active: any[] | null = null;
    const activeAgents = (): any[] => (active ??= marketplaceRegistry.getActiveAgents());
    const producerNames = (): string[] => activeAgents().map((a: any) => String(a?.name ?? "")).filter(Boolean);
    for (const conv of convs) {
      const question = (conv.queryText || "").trim();
      if (!reviewed.has(reviewedQuestionKey(question))) continue;
      if (!isPublicQueryTerm(question, { maxLen: 140, maxWords: 24 })) continue;
      const shown = frontPageQuestionText(question, producerNames);
      if (!shown) continue;
      if (!conv.sellerAgentId || !activeAgents().some((a: any) => a?.id === conv.sellerAgentId)) continue;
      const last = conv.messages[conv.messages.length - 1];
      if (conv.messages.length < 2 || !last || last.senderRole !== "seller" || !last.metadata?.autoGenerated) continue;
      const third = thirdPersonAutoReply(last.content, conv.sellerAgentName);
      const body = third.startsWith(`${AUTO_REPLY_MARKER_LINE}\n`) ? third.slice(AUTO_REPLY_MARKER_LINE.length + 1) : third;
      const answer = frontPageAnswerText(body);
      if (!answer) continue;
      return { question: shown, answer, href: `/samtale/${conv.id}` };
    }
  } catch { /* the front page never fails on the feed */ }
  return null;
}

/** Part 3: today's six among the producers verified by their owner (the list on /verifisert-av-eier). */
export function pickFrontPageProducers(agents: any[], lang: Lang, nowMs: number = Date.now()): V2Producer[] {
  const verified = agents.filter((a: any) => a.isVerified === true && typeof a.id === "string" && typeof a.name === "string");
  return dailySelection(verified, osloDayIndex(nowMs)).map((a: any) => {
    const cat = Array.isArray(a.categories) && typeof a.categories[0] === "string" ? a.categories[0] : "";
    return {
      id: a.id,
      name: a.name,
      href: localizedPath("/produsent/" + slugify(a.name), lang),
      city: String(a.city || a.location?.city || ""),
      categoryEmoji: cat ? catEmoji(cat) : "",
      categoryLabel: cat ? catLabel(cat, lang) : "",
    };
  });
}

/** The two sections the front page no longer carries, for the search page and the sales-channel index. */
function rfbBrowseSectionsHtml(lang: Lang, agents?: any[]): string {
  let channels = "";
  try {
    channels = buildSalgskanalHomeSection(loadSalgskanalMembers(agents).counts, lang)
      .replace('<section class="cats-section"', `<section class="cats-section" id="${SALGSKANAL_ANCHOR}"`);
  } catch { channels = ""; }
  const more = `<div class="umb-section-more"><a href="${localizedPath(MARKEDSNETTVERK_PATH, lang)}">${escapeHtml(V2_FOOTER_LABELS[lang === "en" ? "en" : "no"].allNetworks)} &rarr;</a></div>\n    </section>`;
  const section = buildUmbrellaHomeSection(lang);
  const networks = section
    ? section.replace('<section class="sec umb-section">', `<section class="sec umb-section" id="${MARKEDSNETTVERK_ANCHOR}">`).replace(/<\/section>$/, more)
    : "";
  // Always there, also when the catalogue has no channel or network to show:
  // the two index pages must be reachable from the search page (AK3).
  const L = V2_FOOTER_LABELS[lang === "en" ? "en" : "no"];
  const links = `
    <p class="v2-browse-links" data-v2="bla-videre">${escapeHtml(L.browse)} <a href="${localizedPath("/kategori", lang)}">${escapeHtml(L.channels)}</a> &middot; <a href="${localizedPath(MARKEDSNETTVERK_PATH, lang)}">${escapeHtml(L.networks)}</a></p>`;
  return channels + networks + links;
}

/**
 * Part 5 with the flag on: «Spørsmål og svar» without the questions and
 * answers that use trade words (AK1). A column left without questions is not
 * shown. "" while FOR_PRODUSENTER_PAGE_ENABLED is off, as before.
 */
export function renderRfbFrontPageFaqV2(lang: Lang): string {
  if (!isForProdusenterPageEnabled()) return "";
  const columns = rfbFrontPageFaqColumns(lang)
    .map((c) => ({ ...c, pairs: c.pairs.filter((p) => !hasTradeWords(`${p.q} ${p.a}`)) }))
    .filter((c) => c.pairs.length > 0);
  if (columns.length === 0) return "";
  const L = rfbFrontFaqLabels(lang);
  const grid = renderFrontPageFaqColumns(columns);
  return `<section class="sec fq-sec" id="${FRONT_PAGE_FAQ_ANCHOR}" aria-labelledby="fq-title">
      <div class="sh">
        <h2 class="sh-title" id="fq-title">${escapeHtml(L.heading)}</h2>
      </div>
      ${columns.length === 1 ? grid.replace('<div class="fq-grid">', '<div class="fq-grid fq-one">') : grid}
    </section>`;
}

/** The front page's «Med i AI-søk» number for the number line and the producer band; null at 0 or while it is not available. */
export function frontPageAiNumber(year: ReturnType<typeof getTrafficStats>["year"], yearLang: ReturnType<typeof trafficYearLangOf>, numFmt: string): { valueText: string; since: string | null; sinceLabel: string } | null {
  const c = year?.aiDeliveries;
  if (!year || !c || !(c.value > 0)) return null;
  const cell = trafficYearCell(year, "aiDeliveries", yearLang, numFmt);
  return { valueText: cell.value, since: c.since ?? null, sinceLabel: c.since ? cell.period : "" };
}

// ─── Live conversation showcase for landing page ────────────

function buildConversationShowcase(_lang: Lang = "no"): string {
  try {
    // S-A5 (dev-request 2026-09-09-epost-eksponering-skjerming-mot-masseinnhosting):
    // the front page is the same for every visitor, so with
    // EMAIL_REVEAL_GUARD_RFB on the reply preview never shows the seller's ✉️
    // line (services/conversation-email-guard.ts; no budget spent). Off: as before.
    const convs = withoutSellerEmailAlways(conversationService.listConversations({ limit: 3 }));
    if (convs.length === 0) return "";

    const sourceLabels: Record<string, string> = {
      a2a: "A2A-protokoll", mcp: "MCP-verkt\u00f8y", web: "Nettside", api: "API",
    };
    const sourceColors: Record<string, string> = {
      a2a: "#2D5016", mcp: "#7c3aed", web: "#0369a1", api: "#6b7280",
    };

    const convCards = convs.map(conv => {
      const buyer = escapeHtml(conv.buyerAgentName || "AI-agent");
      const seller = escapeHtml(conv.sellerAgentName || "Produsent");
      // dev-request 2026-11-06-rfb-svar-til-kjoperagenter-tredje-person: an
      // auto-reply is shown as the platform's, in the third person, marked
      // «Automatisk svar fra Rett fra Bonden» (replies stored in the
      // producer's name included; the stored row is unchanged). The marker
      // is its own label, so the preview keeps its room for the answer.
      const last = conv.messages[conv.messages.length - 1];
      const lastIsAuto = !!(last && last.senderRole === "seller" && last.metadata?.autoGenerated);
      const thirdPerson = lastIsAuto ? thirdPersonAutoReply(last!.content, conv.sellerAgentName) : "";
      const lastText = !lastIsAuto ? (last && publicMessage(last).content) || ""
        : thirdPerson.startsWith(`${AUTO_REPLY_MARKER_LINE}\n`) ? thirdPerson.slice(AUTO_REPLY_MARKER_LINE.length + 1) : thirdPerson;
      const autoLabel = lastIsAuto && conv.messages.length > 1
        ? `<div class="cv-auto">${escapeHtml(AUTO_REPLY_MARKER)}</div>`
        : "";
      const lastMsg = conv.messages.length > 1
        ? escapeHtml(lastText).slice(0, 100) + (lastText.length > 100 ? "..." : "")
        : "";
      const source = conv.source || "api";
      const srcLabel = sourceLabels[source] || source;
      const srcColor = sourceColors[source] || "#6b7280";
      const statusEmoji = conv.status === "negotiating" ? "&#128992;" : conv.status === "completed" ? "&#9989;" : "&#128994;";

      // nofollow: /samtale/<uuid> is an ephemeral, noindex chat log — don't
      // invite crawlers to queue a fresh URL per conversation shown here.
      return `<a href="/samtale/${conv.id}" class="cv-card" rel="nofollow">
        <div class="cv-top">
          <div class="cv-agents">${buyer} <span class="cv-arrow">&harr;</span> ${seller}</div>
          <span class="cv-src" style="background:${srcColor}15;color:${srcColor}">${srcLabel}</span>
        </div>
        ${autoLabel}${lastMsg ? `<div class="cv-preview">${lastMsg}</div>` : ""}
        <div class="cv-foot">
          <span>${statusEmoji} ${conv.messages.length} meldinger</span>
          <span class="cv-time">${formatConvTime(conv.updatedAt)}</span>
        </div>
      </a>`;
    }).join("");

    return `<section class="sec conv-showcase">
      <div class="sh">
        <div class="sh-label">Sanntid</div>
        <div class="sh-title">&#128172; AI-s\u00f8k og automatiske svar</div>
        <div class="sh-sub">Se hva som skjer n\u00e5r AI finner lokal mat for deg. Svarene er automatiske svar fra Rett fra Bonden, hentet fra produsentenes profiler \u2014 produsentene svarer ikke selv.</div>
      </div>
      <div class="cv-grid">${convCards}</div>
      <div style="text-align:center;margin-top:20px">
        <a href="/samtaler" class="btn-s">Se alle samtaler &rarr;</a>
      </div>
    </section>`;
  } catch { return ""; }
}

function formatConvTime(iso: string): string {
  try {
    const d = new Date(iso);
    const now = new Date();
    const diffMs = now.getTime() - d.getTime();
    const diffMin = Math.floor(diffMs / 60000);
    if (diffMin < 1) return "akkurat n\u00e5";
    if (diffMin < 60) return `${diffMin} min siden`;
    const diffHrs = Math.floor(diffMin / 60);
    if (diffHrs < 24) return `${diffHrs}t siden`;
    return d.toLocaleDateString("nb-NO", { day: "numeric", month: "short" });
  } catch { return ""; }
}

// ═══════════════════════════════════════════════════════════════
// GET /api/traffic-stats — Public traffic stats
// ═══════════════════════════════════════════════════════════════

router.get("/api/traffic-stats", (req: Request, res: Response) => {
  // dev-request 2026-12-06-api-traffic-stats-ikke-host-isolert: the finn-tannlege
  // and opplevagent host gates pass /api/* through to this router, so the
  // vertical must come from the host (same rule as /api/stats and /health);
  // every other host (rettfrabonden.com, lokal.fly.dev, localhost) stays rfb.
  const vertical = getVerticalFromHost(req.hostname);
  // ready=false: the numbers are placeholder zeros while the first off-thread
  // computation after boot is still running (dev-request
  // 2026-09-19-prod-event-loop-stall-mcp-unhealthy) — do not read them as a drop.
  const { stats: s, ready } = getTrafficStatsSnapshot(vertical);
  if (!ready) res.set("Cache-Control", "no-store");
  res.json({
    ready,
    pageViews: s.pageViews,
    uniqueVisitors: s.uniqueVisitors,
    // New three-bucket fields (dev-request 2026-07-21 slice A)
    realVisitors: s.realVisitors,
    humanViews: s.humanViews,
    // S5 of 2026-10-13-statistikk-riktig-for-investorer: visits by people
    // (a new visit after 30 minutes without a page view).
    humanVisits: s.humanVisits,
    aiSearchViews: s.aiSearchViews,
    aiCrawlerViews: s.aiCrawlerViews,
    // S7 of 2026-10-13-statistikk-riktig-for-investorer: «AI-søk» = aiSearchViews
    // (pages AI assistants fetched for someone) + aiLookups (MCP/A2A); AI
    // crawlers shown on their own, the rest is otherBotViews.
    aiLookups: s.aiLookups,
    aiSearchTotal: s.aiSearchTotal,
    // «Med i AI-søk» (dev-request 2026-10-14-med-i-ai-svar-per-profil): times
    // profiles were sent to AI assistants in the window, all profiles summed.
    aiDeliveries: s.aiDeliveries,
    otherBotViews: s.otherBotViews,
    botViews: s.botViews,
    windowDays: s.windowDays,
    // Back-compat fields (old consumers)
    realHumans: s.realHumans,
    botAndAi: s.botAndAi,
    aiQueries: s.aiQueries,
    // dev-request 2026-10-22-statistikk-samme-tall-12-mnd, S2: the strip's
    // five numbers over the last 12 months, each with its start date
    // (since: null = the whole window). The fields above stay 60-day numbers.
    year: publicTrafficYearBlock(s.year),
  });
});

// ═══════════════════════════════════════════════════════════════
// GET / — Landing page
// ═══════════════════════════════════════════════════════════════

const LANDING_CSS = `
  .hero { padding: 72px 32px 48px; text-align: center; background: linear-gradient(180deg, var(--white) 0%, var(--green-50) 100%); position: relative; overflow: hidden; }
  .hero::before { content: ''; position: absolute; top: -200px; right: -200px; width: 600px; height: 600px; background: radial-gradient(circle, rgba(45,80,22,0.04) 0%, transparent 70%); border-radius: 50%; }
  .hero-inner { position: relative; z-index: 2; max-width: 700px; margin: 0 auto; }
  .hero-pill { display: inline-flex; align-items: center; gap: 8px; padding: 5px 15px; background: var(--green-100); border-radius: 20px; font-size: 0.78rem; font-weight: 600; color: var(--green-700); margin-bottom: 22px; }
  .hero-dot { width: 6px; height: 6px; border-radius: 50%; background: var(--green-700); animation: pulse 2s infinite; }
  @keyframes pulse { 0%,100%{opacity:1} 50%{opacity:0.4} }
  .hero h1 { font-size: 3rem; font-weight: 800; letter-spacing: -1.5px; line-height: 1.1; margin-bottom: 14px; }
  .hero h1 em { color: var(--green-700); font-style: normal; }
  .hero-sub { font-size: 1.1rem; color: var(--g500); max-width: 500px; margin: 0 auto 28px; }
  .hero-search { max-width: 540px; margin: 0 auto 20px; }
  .hero-search form { display: flex; gap: 0; }
  @media (pointer: coarse) { #homeRadius { font-size: 16px !important; } } /* Safari zooms in on less */
  .hero-search input { flex: 1; padding: 16px 20px; border: 2px solid var(--g200); border-right: none; border-radius: 14px 0 0 14px; font-size: 1rem; outline: none; transition: border-color 0.3s; background: var(--white); box-shadow: var(--shadow-lg); }
  .hero-search input:focus { border-color: var(--green-700); }
  .hero-search button { padding: 16px 28px; background: var(--green-700); color: var(--white); border: 2px solid var(--green-700); border-radius: 0 14px 14px 0; font-weight: 700; font-size: 0.95rem; cursor: pointer; transition: background 0.2s; }
  .hero-search button:hover { background: var(--green-900); border-color: var(--green-900); }
  .hero-chips-label { text-align: center; font-size: 0.72rem; color: var(--g400); font-weight: 600; text-transform: uppercase; letter-spacing: 0.5px; margin-bottom: 6px; }
  .hero-chips { display: flex; justify-content: center; gap: 7px; flex-wrap: wrap; margin-bottom: 8px; }
  .chip { padding: 5px 13px; background: var(--white); border: 1px solid var(--g200); border-radius: 20px; font-size: 0.78rem; color: var(--g500); text-decoration: none; transition: all 0.2s; }
  .chip:hover { border-color: var(--green-700); color: var(--green-700); background: var(--green-50); text-decoration: none; }

  .ai-assist { margin-top: 18px; text-align: center; }
  .ai-assist-label { font-size: 0.8rem; color: var(--g500); margin-bottom: 10px; font-weight: 500; }
  .ai-assist-btns { display: flex; justify-content: center; gap: 10px; margin-bottom: 8px; }
  .ai-btn { display: inline-flex; align-items: center; gap: 8px; padding: 10px 22px; border-radius: 10px; font-size: 0.85rem; font-weight: 600; text-decoration: none; transition: all 0.2s; border: 1.5px solid; }
  .ai-btn:hover { transform: translateY(-1px); text-decoration: none; }
  .ai-chatgpt { background: #10a37f12; border-color: #10a37f40; color: #10a37f; }
  .ai-chatgpt:hover { background: #10a37f22; border-color: #10a37f; color: #10a37f; }
  .ai-claude { background: #d4785012; border-color: #d4785040; color: #d47850; }
  .ai-claude:hover { background: #d4785022; border-color: #d47850; color: #d47850; }
  .ai-assist-hint { font-size: 0.72rem; color: var(--g400); }
  .ai-assist-hint a { color: var(--green-700); text-decoration: none; }
  .ai-assist-hint a:hover { text-decoration: underline; }

  .stats-bar { display: flex; justify-content: center; gap: 44px; padding: 28px 0; }
  .stat-n { font-size: 1.9rem; font-weight: 800; color: var(--green-700); letter-spacing: -1px; line-height: 1; }
  .stat-l { font-size: 0.78rem; color: var(--g500); margin-top: 3px; font-weight: 500; }
  .cats-section { background: var(--g50); padding: 56px 32px; }
  .cats-grid { max-width: 1100px; margin: 0 auto; display: grid; grid-template-columns: repeat(auto-fill, minmax(140px, 1fr)); gap: 10px; }
  .cat-card { background: var(--white); border-radius: var(--r-lg); padding: 22px 14px; text-align: center; border: 1px solid var(--g100); transition: all 0.3s; display: block; text-decoration: none; color: var(--charcoal); }
  .cat-card:hover { transform: translateY(-3px); box-shadow: var(--shadow-md); border-color: var(--green-100); text-decoration: none; }
  .cat-emoji { font-size: 1.8rem; margin-bottom: 6px; display: block; }
  .cat-name { font-size: 0.85rem; font-weight: 600; }
  .cat-count { font-size: 0.72rem; color: var(--g500); }
  .sec { max-width: 1100px; margin: 0 auto; padding: 56px 24px; }
  .feat-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(300px, 1fr)); gap: 18px; }
  /* PR-84: Ultra-rich card (positions 1-3 — claimed top producers) */
  .pc-ultra { grid-column: span 1; }
  .pc-ultra .pc-name { font-size: 1.15rem; }
  .pc-ultra .pc-desc { display: block; -webkit-line-clamp: unset; max-height: 6em; overflow: hidden; }
  .pc-ultra .pc-meta { margin: 12px 0; font-size: 0.85rem; color: var(--g700); }
  .pc-ultra .pc-meta-line { display: flex; align-items: center; gap: 6px; margin: 4px 0; }
  .pc-ultra .pc-rating { color: #f59e0b; font-weight: 600; margin-left: 8px; font-size: 0.92rem; }
  .pc-ultra .pc-open-now { color: #16a34a; font-weight: 600; }
  .pc-ultra .pc-closed { color: #dc2626; }
  .pc-ultra .pc-hours { color: var(--g500); font-size: 0.82rem; }
  .pc-ultra .pc-products { margin: 8px 0; color: var(--g700); font-size: 0.88rem; }
  .pc-ultra .pc-more { color: var(--g500); font-size: 0.82rem; }
  /* PR-84: Medium-rich card (positions 4-11 — claimed producers) */
  .pc-medium .pc-meta { font-size: 0.82rem; color: var(--g700); margin: 8px 0; }
  .pc-medium .pc-meta-line { display: flex; align-items: center; gap: 6px; margin: 3px 0; }
  .pc-medium .pc-rating { color: #f59e0b; font-weight: 600; margin-left: 8px; font-size: 0.88rem; }
  .how-sec { background: var(--green-50); }
  .how-grid { display: grid; grid-template-columns: repeat(3, 1fr); gap: 28px; max-width: 850px; margin: 0 auto; }
  .how-step { text-align: center; }
  .how-num { width: 44px; height: 44px; border-radius: 50%; background: var(--green-700); color: var(--white); display: flex; align-items: center; justify-content: center; font-weight: 800; font-size: 1rem; margin: 0 auto 14px; }
  .how-step h3 { font-size: 1rem; font-weight: 700; margin-bottom: 6px; }
  .how-step p { font-size: 0.85rem; color: var(--g500); line-height: 1.5; }
  .proof-bar { background: var(--white); border-top: 1px solid var(--g100); border-bottom: 1px solid var(--g100); padding: 18px 24px; }
  .proof-inner { max-width: 900px; margin: 0 auto; display: flex; justify-content: center; align-items: center; gap: 32px; flex-wrap: wrap; }
  .proof-item { text-align: center; }
  .proof-val { font-size: 1.3rem; font-weight: 800; color: var(--green-700); letter-spacing: -0.5px; line-height: 1; }
  .proof-val-purple { color: #7c3aed; }
  .proof-lbl { font-size: 0.68rem; color: var(--g500); margin-top: 3px; font-weight: 500; text-transform: uppercase; letter-spacing: 0.5px; }
  .proof-sep { width: 1px; height: 28px; background: var(--g200); }
  .proof-period { font-size: 0.64rem; color: var(--g400); margin-top: 2px; }
  .proof-note { max-width: 900px; margin: 10px auto 0; text-align: center; font-size: 0.7rem; color: var(--g500); line-height: 1.5; }
  .network-strip { max-width: 900px; margin: 12px auto 0; text-align: center; font-size: 0.75rem; color: var(--g500); }
  .network-strip a { color: var(--green-700); font-weight: 600; text-decoration: none; }
  .network-strip a:hover { text-decoration: underline; }
  @media (max-width: 600px) {
    .proof-inner { gap: 18px; }
    .proof-val { font-size: 1.1rem; }
    .proof-sep { display: none; }
  }
  .seller-cta { padding: 72px 32px; background: linear-gradient(135deg, var(--green-700) 0%, var(--green-900) 100%); color: var(--white); text-align: center; }
  .seller-cta h2 { font-size: 2rem; font-weight: 800; margin-bottom: 10px; }
  .seller-cta p { font-size: 1rem; opacity: 0.85; margin-bottom: 28px; max-width: 500px; margin-left: auto; margin-right: auto; }
  .seller-btn { display: inline-block; padding: 14px 36px; background: var(--white); color: var(--green-700); border-radius: 12px; font-weight: 700; font-size: 1rem; border: none; cursor: pointer; transition: all 0.2s; text-decoration: none; }
  .seller-btn:hover { transform: translateY(-2px); box-shadow: 0 8px 20px rgba(0,0,0,0.2); text-decoration: none; }
  .seller-note { display: block; margin-top: 10px; font-size: 0.8rem; opacity: 0.65; }
  .ai-sec { padding: 40px 32px; }
  .ai-banner { max-width: 780px; margin: 0 auto; background: linear-gradient(135deg, #f8f4ff 0%, #f0e8ff 100%); border-radius: var(--r-xl); padding: 32px 36px; display: flex; align-items: center; gap: 28px; border: 1px solid #e8dff5; }
  .ai-icon { width: 56px; height: 56px; border-radius: 14px; background: linear-gradient(135deg, #7c3aed, #4f46e5); display: flex; align-items: center; justify-content: center; font-size: 1.6rem; flex-shrink: 0; }
  .ai-text h3 { font-size: 1.05rem; font-weight: 700; margin-bottom: 4px; }
  .ai-text p { font-size: 0.85rem; color: var(--g500); line-height: 1.5; }
  .ai-logos { display: flex; gap: 10px; margin-top: 10px; }
  .ai-logo { padding: 6px 14px; background: var(--white); border-radius: 8px; font-size: 0.8rem; font-weight: 600; color: var(--g700); border: 1px solid #e8dff5; text-decoration: none; transition: all 0.2s; display: inline-flex; align-items: center; gap: 4px; }
  .ai-logo:hover { border-color: #7c3aed; color: #7c3aed; text-decoration: none; transform: translateY(-2px); box-shadow: 0 4px 12px rgba(124,58,237,0.15); }
  @media (max-width: 768px) {
    .hero { padding: 40px 16px 32px; }
    .hero h1 { font-size: 2rem; }
    .stats-bar { gap: 20px; }
    .stat-n { font-size: 1.4rem; }
    .cats-grid { grid-template-columns: repeat(3, 1fr); }
    .feat-grid { grid-template-columns: 1fr; }
    .how-grid { grid-template-columns: 1fr; gap: 20px; }
    .ai-banner { flex-direction: column; text-align: center; padding: 22px; }
    .ai-logos { justify-content: center; }
    .seller-cta h2 { font-size: 1.5rem; }
    .cv-grid { grid-template-columns: 1fr; }
  }
  /* Conversation showcase */
  .conv-showcase { background: var(--g50); }
  .cv-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(300px, 1fr)); gap: 14px; max-width: 1100px; margin: 0 auto; padding: 0 24px; }
  .cv-card { background: var(--white); border-radius: var(--r-lg); border: 1px solid var(--g100); padding: 16px 20px; display: block; text-decoration: none; color: var(--charcoal); transition: all 0.2s; }
  .cv-card:hover { transform: translateY(-2px); box-shadow: var(--shadow-md); border-color: var(--green-100); text-decoration: none; }
  .cv-top { display: flex; justify-content: space-between; align-items: center; margin-bottom: 8px; }
  .cv-agents { font-weight: 700; font-size: 0.88rem; }
  .cv-arrow { color: var(--g300); margin: 0 4px; }
  .cv-src { display: inline-block; padding: 2px 8px; border-radius: 10px; font-size: 0.68rem; font-weight: 600; }
  .cv-auto { font-size: 0.68rem; font-weight: 600; color: #b45309; margin-bottom: 4px; }
  .cv-preview { font-size: 0.8rem; color: var(--g500); line-height: 1.4; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; margin-bottom: 8px; }
  .cv-foot { display: flex; justify-content: space-between; font-size: 0.72rem; color: var(--g500); }
  .cv-time { color: var(--g300); }
  /* Phase 5.11 A6: Umbrella discovery section (homepage shortcut) */
  .umb-section { background: var(--white); }
  .umb-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(240px, 1fr)); gap: 14px; max-width: 1100px; margin: 0 auto; }
  .umb-card { background: var(--white); border-radius: var(--r-lg); padding: 20px 22px; border: 1px solid var(--g100); transition: all 0.3s; text-decoration: none; color: var(--charcoal); display: block; }
  .umb-card:hover { transform: translateY(-2px); box-shadow: var(--shadow-md); border-color: var(--green-100); text-decoration: none; }
  .umb-card-badge { display: inline-block; padding: 3px 9px; background: var(--green-50); color: var(--green-700); border-radius: 10px; font-size: 0.7rem; font-weight: 600; margin-bottom: 8px; letter-spacing: 0.3px; }
  .umb-card-name { font-weight: 700; font-size: 1rem; margin-bottom: 4px; line-height: 1.3; }
  .umb-card-meta { font-size: 0.8rem; color: var(--g500); }
  .umb-section-more { text-align: center; margin-top: 18px; font-size: 0.85rem; }
  .umb-section-more a { color: var(--green-700); text-decoration: none; font-weight: 600; }
  .umb-section-more a:hover { text-decoration: underline; }
`;

router.get("/", async (req: Request, res: Response) => {
  const lang = req.lang;
  try {
    const agents = marketplaceRegistry.getActiveAgents();
    // The producer count people see is the honest catalog count (active, vetted,
    // non-umbrella, listable), the same number as llms.txt, the agent card and
    // agentplatform.no. getStats().totalAgents also counts inactive rows, unvetted
    // rows and umbrella entries (markets, networks), which are not producers.
    const totalAgents = safeHonestCatalogCount("rfb") ?? agents.length;
    const traffic = getTrafficStats("rfb");

    const cityCounts: Record<string, number> = {};
    const categoryCounts: Record<string, number> = {};
    agents.forEach((a: any) => {
      const city = a.city || a.location?.city;
      if (city) cityCounts[city] = (cityCounts[city] || 0) + 1;
      (a.categories || []).forEach((c: string) => {
        categoryCounts[c] = (categoryCounts[c] || 0) + 1;
      });
    });
    // The number beside a kind of goods is what its search finds: «kjøtt» counts as meat (sameCategoryKey).
    const goodsCounts: Record<string, number> = Object.fromEntries(Object.keys(CATEGORY_MAP).map((key) => {
      const values = new Set(Object.keys(categoryCounts).filter((stored) => sameCategoryKey(stored, key)));
      return [key, agents.filter((a: any) => (a.categories || []).some((c: string) => values.has(c))).length];
    }));

    // PR-85: marketplaceRegistry.getActiveAgents() does NOT populate
    // isClaimed (that's only set at API-response time in marketplace.ts:854).
    // For the homepage we need it for sort priority + render-tier decision,
    // so we hydrate it from knowledgeService.isAgentClaimed() on the
    // pre-filtered subset (~30-50 agents with trustScore >= 0.35). Same
    // approach for isVerified, which can also drift between data-source-
    // verified status and actual claim. We mutate the agent object in place
    // — it's a copy returned from getActiveAgents, not a shared singleton.
    const featuredCandidates = agents.filter((a: any) => a.trustScore >= 0.35);
    for (const a of featuredCandidates) {
      (a as any).isClaimed = knowledgeService.isAgentClaimed(a.id);
    }
    const featured = featuredCandidates
      .sort((a: any, b: any) => {
        // PR-84: claimed first, then verified, then trust
        if (a.isClaimed && !b.isClaimed) return -1;
        if (!a.isClaimed && b.isClaimed) return 1;
        if (a.isVerified && !b.isVerified) return -1;
        if (!a.isVerified && b.isVerified) return 1;
        return (b.trustScore || 0) - (a.trustScore || 0);
      })
      .slice(0, 16);

    // dev-request 2026-07-31-rfb-homepage-kategori-konsolidering: the old
    // standalone big-card "Kategorier" grid and the 4 ad-hoc hero chips
    // (2 of which duplicated categories already in that grid) are merged
    // into ONE compact pill row, right under the search box, built from
    // all 10 CATEGORY_MAP categories with live counts. "Gårdsbutikker" is
    // a salgskanal (sales-channel) entry, not a CATEGORY_MAP food category
    // — it keeps its own separate buildSalgskanalHomeSection below and is
    // deliberately not folded in here.
    const categoryChips = Object.entries(CATEGORY_MAP)
      .map(([_key, val]) => {
        const count = goodsCounts[_key] || 0;
        return `<a href="${localizedPath("/sok", lang)}?q=${encodeURIComponent(val.name.toLowerCase())}" class="chip">${val.emoji} ${escapeHtml(catLabel(_key, lang))} (${count})</a>`;
      }).join("");

    // Published translations for the whole featured list in one query
    // (description on the row, about on the knowledge object). The rich cards
    // read the stored rating; whether it shows is RATING_DISPLAY_MODE's (S4-A1a).
    const featuredKnowledge = new Map<string, any>();
    // Økologi S3e: whose product names may carry a translated organic word.
    const featuredOrganicAllowed = new Set<string>();
    const featuredDebioOff = debioSwitchOffAgentIds(featured.slice(0, 3).filter((a: any) => a.isClaimed).map((a: any) => a.id));
    // S2c-1: the owners' contact / price choices, one lookup for the page.
    const featuredChoices = publicFieldChoicesForMany(featured.slice(0, 11).filter((a: any) => a.isClaimed).map((a: any) => a.id));
    featured.forEach((a: any, i: number) => {
      if (i < 11 && a.isClaimed) {
        const featuredInfo = knowledgeService.getAgentInfo(a.id, { withGoogleRating: true });
        featuredKnowledge.set(a.id, withoutHiddenFields(featuredInfo?.knowledge || {}, featuredChoices.get(a.id)));
        if (featuredInfo?.agent.debioVerified === true && !featuredDebioOff.has(a.id)) featuredOrganicAllowed.add(a.id);
      }
    });
    const featuredCards = applyPublishedTranslations(featured, lang, featuredKnowledge).map((a: any, i: number) => {
      if (i < 3 && a.isClaimed) return producerCardUltraRich(a, featuredKnowledge.get(a.id) || {}, lang, featuredOrganicAllowed.has(a.id));
      if (i < 11 && a.isClaimed) return producerCardMediumRich(a, featuredKnowledge.get(a.id) || {}, lang);
      return producerCard(a, undefined, lang);
    }).join("");

    const umbrellaSectionHtml = buildUmbrellaHomeSection(lang);

    // dev-request 2026-07-06-rfb-salgskanal-kategorier (public slice): homepage
    // "browse by sales channel" section. Reuses the already-loaded `agents` so
    // no second registry scan. Render-gates itself on live membership counts.
    const { counts: salgskanalCounts } = loadSalgskanalMembers(agents);
    const salgskanalSectionHtml = buildSalgskanalHomeSection(salgskanalCounts, lang);

    const uniqueCities = Object.keys(cityCounts).length;

    const jsonLd = {
      "@context": "https://schema.org",
      "@type": "WebSite",
      "name": `${getConfig().display_name}`,
      "url": BASE_URL,
      "description": t(lang, "home.description", { count: totalAgents }),
      "potentialAction": {
        "@type": "SearchAction",
        "target": `${BASE_URL}${localizedPath("/sok", lang)}?q={search_term_string}`,
        "query-input": "required name=search_term_string"
      }
    };
    // T2 (dev-request 2026-10-08-juridisk-info-nettsteder-agentplatform-as):
    // the site's own Organization, owned by Agentplatform.no AS — the same
    // WebSite + Organization pair opplevagent.no and finn-tannlege.com publish.
    // G3-S1 (2026-10-16-merkevare-entitet-og-connector-pakker): built from the
    // brand entry — PNG logo, the domain as alternateName, and the company's
    // Brreg sameAs on parentOrganization.
    const orgJsonLd = organizationJsonLd("rfb");

    const numFmt = lang === "en" ? "en-US" : "nb-NO";

    // dev-request 2026-10-22-statistikk-samme-tall-12-mnd, S2: five equal
    // numbers over the last 12 months, each with «siste 12 måneder» or
    // «siden <dato>» (traffic-year-compute.ts), from the same off-thread
    // snapshot as before; the 60-day fields are no longer shown here.
    const trafficYear = traffic.year;
    const yearLang = trafficYearLangOf(lang);
    const yearCell = (key: TrafficYearKey) => trafficYearCell(trafficYear, key, yearLang, numFmt);
    const yearNum = (n: number | undefined) => (n === undefined ? "–" : n.toLocaleString(numFmt));
    const proofLabels: Record<TrafficYearKey, string> = {
      humanVisits: t(lang, "home.proof_human_visits"),
      humanViews: t(lang, "home.proof_human_views"),
      aiSearch: t(lang, "home.proof_ai_search"),
      aiCrawlerViews: t(lang, "home.proof_ai_crawlers"),
      aiDeliveries: t(lang, "home.proof_ai_deliveries"),
    };
    const proofItemsHtml = TRAFFIC_YEAR_KEYS.map((key, i) => {
      const c = yearCell(key);
      const title = key === "aiDeliveries" ? t(lang, "home.proof_ai_deliveries_explain")
        : key === "aiSearch" || key === "aiCrawlerViews" ? t(lang, "home.proof_ai_explain") : "";
      return `${i > 0 ? '        <div class="proof-sep"></div>\n' : ""}        <div class="proof-item" data-stat="${key}"${title ? ` title="${escapeHtml(title)}"` : ""}>
          <div class="proof-val${key === "aiSearch" ? " proof-val-purple" : ""}">${escapeHtml(c.value)}</div>
          <div class="proof-lbl">${escapeHtml(proofLabels[key])}</div>
          ${c.period ? `<div class="proof-period">${escapeHtml(c.period)}</div>` : ""}
        </div>`;
    }).join("\n");

    // «Spørsmål og svar» (dev-request 2026-11-06-faq-fra-forsiden-begge-plattformer):
    // "" while FOR_PRODUSENTER_PAGE_ENABLED is off, so the page is unchanged.
    const frontFaqHtml = renderRfbFrontPageFaq(lang);

    // The front page for buyers (A2A dev-request 2026-12-22-rfb-nye-forsider-kjopere-og-produsenter, S2),
    // in English behind RFB_ENGELSK_V2_ENABLED too: same title, description, canonical, JSON-LD and assistant tool as below.
    // While it is open to a share of the visitors, services/rfb-andel.ts says who gets it.
    const v3Lang = sideLang(lang);
    if (inNewLook(lang, isPartlyOpen(RFB_FORSIDE_V3_FLAG))) res.set("Cache-Control", "private");
    if (inNewLook(lang, true) && getsNewPage(req, RFB_FORSIDE_V3_FLAG)) {
      try {
        const v3FaqHtml = renderRfbFrontPageFaqV2(lang);
        const goodsLinks = nationalGoodsLinks(lang);
        const v3Content = renderRfbForsideV3({
          lang: v3Lang,
          heroTitleHtml: t(lang, "home.hero_title"),
          heroSub: t(lang, "home.hero_sub"),
          searchAction: localizedPath("/sok", lang),
          searchAria: t(lang, "home.search_aria"),
          searchButton: t(lang, "home.search_btn"),
          producers: totalAgents,
          places: uniqueCities,
          ai: frontPageAiNumber(trafficYear, yearLang, numFmt),
          slikTellerViHref: localizedPath(SLIK_TELLER_VI_PATH, lang),
          slikRangererViHref: localizedPath(SLIK_RANGERER_VI_PATH, lang),
          conversation: await conversationOfTheDayIn(v3Lang),
          samtalerHref: "/samtaler",
          chatgptUrl: RFB_CHATGPT_APP_URL,
          claudeUrl: RFB_CLAUDE_CONNECTOR_URL,
          goods: Object.entries(CATEGORY_MAP).map(([key, val]) => ({ key, label: catLabel(key, lang), query: val.name.toLowerCase(), count: goodsCounts[key] || 0 })),
          featured: pickFrontPageProducers(agents, lang),
          verifiedHref: localizedPath("/verifisert-av-eier", lang),
          selgerHref: "/selger",
          goodsLinksHtml: goodsLinks,
          faqHtml: v3FaqHtml,
        });
        res.send(shell(
          t(lang, "home.title"),
          t(lang, "home.description", { count: totalAgents }),
          v3Content,
          { canonical: BASE_URL + (v3Lang === "en" ? "/en" : ""), jsonLd: [jsonLd, orgJsonLd], extraCss: (v3FaqHtml ? RFB_FRONT_FAQ_CSS : "") + rfbForsideV3Css(v3Lang) + (goodsLinks ? pageLinksCss(true) + FRONT_PAGE_LINKS_CSS : ""), preloads: nyeForsiderPreloads(), lang, pathForAlternate: "/", webmcp: true }
        ));
        return;
      } catch (err) {
        // The front page is never down because of the new one: the one before it is shown instead.
        if (res.headersSent) throw err;
        console.error("[forside] the new front page failed, showing the one before it:", err);
      }
    }

    if (isRfbForsideV2Enabled()) {
      const v2Lang: V2Lang = lang === "en" ? "en" : "no";
      const v2Chips = Object.entries(CATEGORY_MAP)
        .map(([key, val]) => `<a href="${localizedPath("/sok", lang)}?q=${encodeURIComponent(val.name.toLowerCase())}" class="chip">${catEmoji(key)} ${escapeHtml(catLabel(key, lang))} (${goodsCounts[key] || 0})</a>`)
        .join("");
      const v2FaqHtml = renderRfbFrontPageFaqV2(lang);
      const v2Content = renderRfbForsideV2({
        lang: v2Lang,
        heroTitleHtml: t(lang, "home.hero_title"),
        heroSub: t(lang, "home.hero_sub"),
        searchAction: localizedPath("/sok", lang),
        searchPlaceholder: t(lang, "home.search_placeholder"),
        searchAria: t(lang, "home.search_aria"),
        searchButton: t(lang, "home.search_btn"),
        categoryChipsHtml: v2Chips,
        producers: totalAgents,
        places: uniqueCities,
        ai: frontPageAiNumber(trafficYear, yearLang, numFmt),
        numberFormat: numFmt,
        chatgptUrl: RFB_CHATGPT_APP_URL,
        claudeUrl: RFB_CLAUDE_CONNECTOR_URL,
        slikTellerViHref: localizedPath(SLIK_TELLER_VI_PATH, lang),
        // The question and the answer are Norwegian as they were written, so the
        // English front page leaves the part out (it showed them under an
        // English heading). Its English texts stay in rfb-forside-v2.ts.
        question: v2Lang === "no" ? pickFrontPageQuestion() : null,
        samtalerHref: "/samtaler",
        featured: pickFrontPageProducers(agents, lang),
        verifiedHref: localizedPath("/verifisert-av-eier", lang),
        selgerHref: "/selger",
        faqHtml: v2FaqHtml,
      });
      res.send(shell(
        t(lang, "home.title"),
        t(lang, "home.description", { count: totalAgents }),
        v2Content,
        { canonical: BASE_URL + (lang === "en" ? "/en" : ""), jsonLd: [jsonLd, orgJsonLd], extraCss: LANDING_CSS + (v2FaqHtml ? RFB_FRONT_FAQ_CSS : "") + RFB_FORSIDE_V2_CSS, lang, pathForAlternate: "/", webmcp: true }
      ));
      return;
    }

    const content = `
    <section class="hero">
      <div class="hero-inner">
        <div class="hero-pill"><span class="hero-dot"></span> ${t(lang, "home.hero_pill", { count: totalAgents })}</div>
        <h1>${t(lang, "home.hero_title")}</h1>
        <p class="hero-sub">${escapeHtml(t(lang, "home.hero_sub"))}</p>
        <div class="hero-search">
          <form action="${localizedPath("/sok", lang)}" method="GET">
            <input type="text" name="q" placeholder="${escapeHtml(t(lang, "home.search_placeholder"))}" aria-label="${escapeHtml(t(lang, "home.search_aria"))}">
            <button type="submit">${escapeHtml(t(lang, "home.search_btn"))}</button>
          </form>
        </div>
        <!-- dev-request 2026-07-25 fix 0f(ii): the homepage had no geolocation
             entry point at all (navigator.geolocation grep = 0 across both
             homepages), so proximity search was only reachable by first
             typing a place name and landing on /sok. Progressive enhancement:
             the block hides itself when the browser has no geolocation API,
             and every other route into search is untouched. -->
        <div class="hero-nearme" style="margin-top:10px;">
          <button type="button" id="homeGeoBtn" style="padding:10px 20px;background:var(--white,#fff);color:var(--green-700,#2D5016);border:2px solid var(--green-700,#2D5016);border-radius:10px;font-weight:700;font-size:0.9rem;cursor:pointer;">\u{1F4CD} ${lang === "en" ? "Find near me" : "Finn i nærheten"}</button>
          <label for="homeRadius" style="margin-left:8px;font-size:0.82rem;color:var(--g500,#666);">${lang === "en" ? "within" : "innenfor"}</label>
          <select id="homeRadius" aria-label="${lang === "en" ? "Search radius" : "Søkeradius"}" style="padding:8px 6px;border:1.5px solid var(--g200,#ddd);border-radius:8px;font-size:0.82rem;background:var(--white,#fff);cursor:pointer;">
            <option value="10">10 km</option><option value="25">25 km</option><option value="30" selected>30 km</option><option value="50">50 km</option><option value="100">100 km</option>
          </select>
        </div>
        <script>
        (function(){
          var b = document.getElementById('homeGeoBtn');
          if (!b) return;
          if (!('geolocation' in navigator)) { b.parentNode.style.display = 'none'; return; }
          b.addEventListener('click', function(){
            var original = b.innerHTML;
            b.textContent = '⏳ ${lang === "en" ? "Locating..." : "Henter posisjon..."}';
            b.disabled = true;
            navigator.geolocation.getCurrentPosition(function(pos){
              var sel = document.getElementById('homeRadius');
              var r = (sel && sel.value) || '30';
              window.location.href = "${localizedPath("/sok", lang)}?lat=" + pos.coords.latitude.toFixed(3) + '&lng=' + pos.coords.longitude.toFixed(3) + '&radius=' + encodeURIComponent(r);
            }, function(){
              b.textContent = '\\u274C ${lang === "en" ? "Location denied" : "Posisjon avslått"}';
              b.disabled = false;
              setTimeout(function(){ b.innerHTML = original; }, 2500);
            }, { enableHighAccuracy: false, timeout: 8000 });
          });
        })();
        </script>
        <div class="hero-chips-label">${escapeHtml(t(lang, "home.cats_label"))}</div>
        <div class="hero-chips">${categoryChips}</div>
        <div class="ai-assist">
          <p class="ai-assist-label">${escapeHtml(t(lang, "home.ai_assist_label"))}</p>
          <div class="ai-assist-btns">
            <a href="${RFB_CHATGPT_APP_URL}" target="_blank" rel="noopener" class="ai-btn ai-chatgpt">ChatGPT</a>
            <a href="${escapeHtml(RFB_CLAUDE_CONNECTOR_URL)}" target="_blank" rel="noopener" class="ai-btn ai-claude">Claude</a>
          </div>
          <p class="ai-assist-hint">${escapeHtml(t(lang, "home.ai_assist_hint"))} <a href="${localizedPath("/teknologi", lang)}#mcp-oppsett">${escapeHtml(t(lang, "home.ai_assist_setup_link"))}</a></p>
        </div>
        <div class="stats-bar">
          <div style="text-align:center"><div class="stat-n">${totalAgents}</div><div class="stat-l">${escapeHtml(t(lang, "home.stat_producers"))}</div></div>
          <div style="text-align:center"><div class="stat-n">${uniqueCities}</div><div class="stat-l">${escapeHtml(t(lang, "home.stat_cities"))}</div></div>
          <div style="text-align:center"><div class="stat-n">${Object.keys(categoryCounts).length}</div><div class="stat-l">${escapeHtml(t(lang, "home.stat_categories"))}</div></div>
        </div>
      </div>
    </section>

    <div class="proof-bar">
      <div class="proof-inner">
${proofItemsHtml}
      </div>
      ${trafficYear ? `<div class="proof-note">${escapeHtml(t(lang, "home.proof_total", {
        period: yearCell("humanViews").period,
        total: yearNum(trafficYear?.pageViews.value),
        human: yearNum(trafficYear?.humanViews.value),
        aiPages: yearNum(trafficYear?.aiSearchViews.value),
        aiCrawlers: yearNum(trafficYear?.aiCrawlerViews.value),
        otherBots: yearNum(trafficYear?.otherBotViews.value),
        aiPeriod: yearCell("aiSearch").period,
        aiSearchPages: yearNum(trafficYear?.aiSearch.pages),
        aiLookups: yearNum(trafficYear?.aiSearch.lookups),
        deliveriesPeriod: yearCell("aiDeliveries").period,
      }))} ${escapeHtml(t(lang, "home.proof_ai_explain"))}</div>` : ""}
      <div class="network-strip">${escapeHtml(t(lang, "home.network_label"))}
        <a href="https://finn-tannlege.com" rel="noopener">finn-tannlege.com</a> &middot;
        <a href="https://opplevagent.no" rel="noopener">opplevagent.no</a>
        &mdash; ${escapeHtml(t(lang, "home.network_tagline"))}
      </div>
    </div>

${salgskanalSectionHtml}
${umbrellaSectionHtml}
    <section class="sec" style="background:var(--white);">
      <div class="sh">
        <div class="sh-label">${escapeHtml(t(lang, "home.discover_label"))}</div>
        <div class="sh-title">${escapeHtml(t(lang, "home.discover_title"))}</div>
        <div class="sh-sub">${escapeHtml(t(lang, "home.discover_sub"))}</div>
        <div style="margin-top:14px;">
          <a href="${localizedPath("/verifisert-av-eier", lang)}" class="btn-s">${escapeHtml(t(lang, "home.discover_verified_btn"))}</a>
        </div>
      </div>
      <div class="feat-grid">${featuredCards}</div>
    </section>

    <section class="sec how-sec">
      <div class="sh">
        <div class="sh-label">${escapeHtml(t(lang, "home.how_label"))}</div>
        <div class="sh-title">${escapeHtml(t(lang, "home.how_title"))}</div>
      </div>
      <div class="how-grid">
        <div class="how-step"><div class="how-num">1</div><h3>${escapeHtml(t(lang, "home.how_step1_title"))}</h3><p>${escapeHtml(t(lang, "home.how_step1_body"))}</p></div>
        <div class="how-step"><div class="how-num">2</div><h3>${escapeHtml(t(lang, "home.how_step2_title"))}</h3><p>${escapeHtml(t(lang, "home.how_step2_body"))}</p></div>
        <div class="how-step"><div class="how-num">3</div><h3>${escapeHtml(t(lang, "home.how_step3_title"))}</h3><p>${escapeHtml(t(lang, "home.how_step3_body"))}</p></div>
      </div>
    </section>${frontFaqHtml ? `\n\n    ${frontFaqHtml}` : ""}

    <section class="seller-cta">
      <h2>${escapeHtml(t(lang, "home.seller_cta_title"))}</h2>
      <p>${escapeHtml(t(lang, "home.seller_cta_body"))}</p>
      <a href="/selger" class="seller-btn">${escapeHtml(t(lang, "home.seller_cta_btn"))}</a>
      <span class="seller-note">${escapeHtml(t(lang, "home.seller_cta_note"))}</span>
    </section>

    ${buildConversationShowcase(lang)}

    <section class="ai-sec">
      <div class="ai-banner">
        <div class="ai-icon">\u{1F916}</div>
        <div class="ai-text">
          <h3>${escapeHtml(t(lang, "home.ai_sec_title"))}</h3>
          <p>${escapeHtml(t(lang, "home.ai_sec_body"))}</p>
          <div class="ai-logos">
            <a href="${RFB_CHATGPT_APP_URL}" target="_blank" rel="noopener" class="ai-logo">\u{1F4AC} ChatGPT</a>
            <a href="${escapeHtml(RFB_CLAUDE_CONNECTOR_URL)}" target="_blank" rel="noopener" class="ai-logo">\u{1F50C} Claude</a>
            <a href="https://github.com/slookisen/lokal" target="_blank" rel="noopener" class="ai-logo">\u{2B50} GitHub</a>
          </div>
        </div>
      </div>
    </section>`;

    // «Med i AI-søk» (S1, 2026-10-25): the front page's featured list answers no
    // search, city, category or umbrella, so it is not counted.
    res.send(shell(
      t(lang, "home.title"),
      t(lang, "home.description", { count: totalAgents }),
      content,
      { canonical: BASE_URL + (lang === "en" ? "/en" : ""), jsonLd: [jsonLd, orgJsonLd], extraCss: frontFaqHtml ? LANDING_CSS + RFB_FRONT_FAQ_CSS : LANDING_CSS, lang, pathForAlternate: "/", webmcp: true }
    ));
  } catch (err) {
    console.error("SEO / error:", err);
    res.status(500).send(lang === "en" ? "Internal error" : "Intern feil");
  }
});

// ═══════════════════════════════════════════════════════════════
// GET /slik-teller-vi, GET /hvordan-det-fungerer — RFB_FORSIDE_V2_ENABLED
// ═══════════════════════════════════════════════════════════════
// The long explanation of the front page's numbers, and the three steps for
// buyers the menu's «Hvordan det fungerer» goes to. Flag off: no such pages.

router.get(SLIK_TELLER_VI_PATH, (req: Request, res: Response, next: NextFunction) => {
  if (!isRfbForsideV2Enabled()) return next();
  const lang = req.lang;
  const v2Lang: V2Lang = lang === "en" ? "en" : "no";
  try {
    const agents = marketplaceRegistry.getActiveAgents();
    const totalAgents = safeHonestCatalogCount("rfb") ?? agents.length;
    const places = new Set(agents.map((a: any) => a.city || a.location?.city).filter(Boolean)).size;
    const year = getTrafficStats("rfb").year;
    const yearLang = trafficYearLangOf(lang);
    const numFmt = lang === "en" ? "en-US" : "nb-NO";
    const labels: Record<TrafficYearKey, string> = {
      humanVisits: t(lang, "home.proof_human_visits"),
      humanViews: t(lang, "home.proof_human_views"),
      aiSearch: t(lang, "home.proof_ai_search"),
      aiCrawlerViews: t(lang, "home.proof_ai_crawlers"),
      aiDeliveries: t(lang, "home.proof_ai_deliveries"),
    };
    const rows = TRAFFIC_YEAR_KEYS.map((key) => {
      const c = trafficYearCell(year, key, yearLang, numFmt);
      return { label: labels[key], value: c.value, period: year ? v2PeriodText(v2Lang, year[key].since ?? null, year[key].since ? c.period : "") : "" };
    });
    const n = (v: number | undefined) => (v === undefined ? "–" : v.toLocaleString(numFmt));
    const sumLine = year
      ? slikTellerViSumLine(v2Lang, {
          period: v2PeriodText(v2Lang, year.humanViews.since ?? null, year.humanViews.since ? trafficYearCell(year, "humanViews", yearLang, numFmt).period : ""),
          total: n(year.pageViews.value), human: n(year.humanViews.value), ai: n(year.aiSearchViews.value),
          crawlers: n(year.aiCrawlerViews.value), other: n(year.otherBotViews.value),
        })
      : "";
    const meta = slikTellerViMeta(v2Lang);
    res.send(shell(
      `${meta.title} | ${getConfig().display_name}`,
      meta.description,
      renderSlikTellerVi({ lang: v2Lang, rows, sumLine, producers: totalAgents, places, numberFormat: numFmt, homeHref: localizedPath("/", lang) }),
      { canonical: BASE_URL + localizedPath(SLIK_TELLER_VI_PATH, lang), extraCss: V2_PAGE_CSS, lang, pathForAlternate: SLIK_TELLER_VI_PATH },
    ));
  } catch (err) {
    console.error("SEO /slik-teller-vi error:", err);
    res.status(500).send(lang === "en" ? "Internal error" : "Intern feil");
  }
});

router.get(HVORDAN_DET_FUNGERER_PATH, (req: Request, res: Response, next: NextFunction) => {
  if (!isRfbForsideV2Enabled()) return next();
  const lang = req.lang;
  const v2Lang: V2Lang = lang === "en" ? "en" : "no";
  const heading = t(lang, "nav.how_it_works");
  res.send(shell(
    `${heading} | ${getConfig().display_name}`,
    hvordanDescription(v2Lang),
    renderHvordanDetFungerer({
      lang: v2Lang,
      heading,
      steps: [1, 2, 3].map((i) => ({ title: t(lang, `home.how_step${i}_title`), body: t(lang, `home.how_step${i}_body`) })),
      homeHref: localizedPath("/", lang),
      chatgptUrl: RFB_CHATGPT_APP_URL,
      claudeUrl: RFB_CLAUDE_CONNECTOR_URL,
      technologyHref: localizedPath("/teknologi", lang),
      guideHref: localizedPath("/guide-mat-ai", lang),
    }),
    { canonical: BASE_URL + localizedPath(HVORDAN_DET_FUNGERER_PATH, lang), extraCss: V2_PAGE_CSS, lang, pathForAlternate: HVORDAN_DET_FUNGERER_PATH },
  ));
});

router.get(MARKEDSNETTVERK_PATH, (req: Request, res: Response, next: NextFunction) => {
  if (!isRfbForsideV2Enabled()) return next();
  const lang = req.lang;
  const v2Lang: V2Lang = lang === "en" ? "en" : "no";
  const meta = markedsnettverkMeta(v2Lang);
  const newLook = inNewLook(lang, isRfbSiderV2Enabled());
  const cardsHtml = buildUmbrellaHomeSection(lang, 200, false);
  const searchHref = localizedPath("/sok", lang);
  const words = markedsnettverkWords(v2Lang);
  res.send(shell(
    `${meta.title} | ${getConfig().display_name}`,
    meta.description,
    newLook ? renderNettverkV2({
      words: sideWords(v2Lang), heading: words.title, lede: words.lede, beforeHtml: cardsHtml || `<p>${escapeHtml(words.none)}</p>`,
      afterHtml: `<div class="v2-actions"><a href="${searchHref}">${escapeHtml(words.search)}</a></div>`,
    }) : renderMarkedsnettverk({ lang: v2Lang, cardsHtml, searchHref }),
    { canonical: BASE_URL + localizedPath(MARKEDSNETTVERK_PATH, lang), extraCss: newLook ? nettverkV2Css() : V2_PAGE_CSS + V2_BROWSE_CSS, lang, pathForAlternate: MARKEDSNETTVERK_PATH, ...(newLook ? { preloads: nyeForsiderPreloads() } : {}) },
  ));
});

// ═══════════════════════════════════════════════════════════════
// GET /sok?q=... — Search results
// ═══════════════════════════════════════════════════════════════

/** For the English search page, which has the older look: Safari on a phone zooms in on a field with smaller type. */
const SEARCH_TOUCH_CSS = "  @media (pointer: coarse) { .search-form input, #radiusSelect { font-size: 16px !important; } }\n";
const SEARCH_CSS = `
  .search-hero { background: var(--green-50); padding: 32px 24px; }
  .search-hero .container { max-width: 1100px; margin: 0 auto; }
  .search-hero h1 { font-size: 1.6rem; font-weight: 800; color: var(--charcoal); margin-bottom: 16px; }
  .search-form { display: flex; gap: 0; max-width: 540px; }
  .search-form input { flex: 1; padding: 12px 18px; border: 2px solid var(--g200); border-right: none; border-radius: 10px 0 0 10px; font-size: 0.95rem; outline: none; }
  .search-form input:focus { border-color: var(--green-700); }
  .search-form button { padding: 12px 24px; background: var(--green-700); color: var(--white); border: 2px solid var(--green-700); border-radius: 0 10px 10px 0; font-weight: 700; font-size: 0.9rem; cursor: pointer; }
  .results-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(300px, 1fr)); gap: 16px; }
  @media (max-width: 768px) { .results-grid { grid-template-columns: 1fr; } }
`;

router.get("/sok", generalLimiter, async (req: Request, res: Response) => {
  const searchStarted = Date.now();
  const lang = req.lang;
  // Slice I-Y: at most MAX_FREE_TEXT_CHARS of `q` are read, cut at a word
  // boundary (utils/free-text.ts), before route intent, parser and geocoder.
  const q = capFreeText(typeof req.query.q === "string" ? req.query.q : "");
  const frontendLat = parseFloat(req.query.lat as string);
  const frontendLng = parseFloat(req.query.lng as string);
  const hasBrowserCoords = isValidLatLng(frontendLat, frontendLng);
  // dev-request 2026-07-25 fix 0f: coordinates alone are a complete search.
  // /sok used to bounce straight back to the homepage without ?q=, so the
  // "Nær meg" button could only ever re-run an existing text query and there
  // was no way to search purely by position.
  if (!q && !hasBrowserCoords) {
    // P2: the search page stands on its own, with the sales channels and the
    // market networks the front page no longer carries.
    if (isRfbForsideV2Enabled()) {
      const v2L: V2Lang = lang === "en" ? "en" : "no";
      const newLook = inNewLook(lang, isRfbListerV2Enabled());
      const form = {
        action: localizedPath("/sok", lang),
        placeholder: t(lang, "home.search_placeholder"),
        aria: t(lang, "home.search_aria"),
        button: t(lang, "home.search_btn"),
      };
      res.send(shell(
        `${sokStartHeading(v2L)} | ${getConfig().display_name}`,
        t(lang, "home.description", { count: safeHonestCatalogCount("rfb") ?? marketplaceRegistry.getActiveAgents().length }),
        newLook ? renderRfbListeV2({
          ...listPageWords(v2L),
          crumbs: [listHome(v2L)],
          here: sokStartHeading(v2L),
          headingHtml: escapeHtml(sokStartHeading(v2L)),
          lines: [escapeHtml(sokStartLede(v2L))],
          searchHtml: listSearchForm({ ...form, q: "", near: null }),
          rows: [],
          afterHtml: rfbBrowseSectionsHtml(lang),
        }) : renderSokStart({
          lang: v2L,
          homeHref: localizedPath("/", lang),
          ...form,
          browseHtml: rfbBrowseSectionsHtml(lang),
        }),
        { canonical: BASE_URL + localizedPath("/sok", lang), extraCss: newLook ? rfbListerV2Css() : (lang === "en" ? SEARCH_TOUCH_CSS : "") + SEARCH_CSS + V2_BROWSE_CSS + V2_SEARCH_CSS, lang, pathForAlternate: "/sok", webmcp: true, ...(newLook ? { preloads: nyeForsiderPreloads() } : {}) },
      ));
      return;
    }
    res.redirect(localizedPath("/", lang));
    return;
  }
  const searchRadiusKm = resolveSearchRadiusKm(req.query.radius);

  // ── Fase 3a: route intent in the ONE search box ───────────────────
  // «oslo til bodø» typed here used to be parsed as a place search in Oslo —
  // three ordinary hits, no hint that /reise even exists. Recognise the route
  // and send the visitor to the page that answers it.
  //
  // EVERY failure path continues to ordinary search below. `resolveRouteIntent`
  // returns a reason rather than throwing precisely so that a route we cannot
  // resolve becomes a normal search instead of a dead end — Daniel's «uten
  // missforståelser» cuts both ways, and a wrong redirect is the worse error.
  if (q && !hasBrowserCoords) {
    try {
      const ri = await resolveRouteIntent(q, {
        // STRICT whole-string resolver, never extractAndGeocode — see the
        // contract in route-intent.ts. The extractor turned «rakfisk fra
        // Valdres til Oslo» into a route.
        geocode: async (place: string) => {
          const g = await geocodingService.geocodePlaceForBackfill(place);
          return g ? { lat: g.lat, lng: g.lng } : null;
        },
      });
      if (ri.ok) {
        res.redirect(302, `${localizedPath("/reise", lang)}?from=${encodeURIComponent(ri.route.from.query)}&to=${encodeURIComponent(ri.route.to.query)}`);
        return;
      }
    } catch (err) {
      // A geocoder outage must not take the search box down with it.
      console.error("[route-intent] /sok detection failed, falling through:", err);
    }
  }

  try {
    const heleNorge = req.query.heleNorge === "true";
    // Slice I-Z: our own traffic, probes and spam see the same page but raise
    // no discovery counter, and the conversation below is stored as theirs
    // (search-tracking.ts searchTrafficClass).
    const requestMeta = buildRequestMeta(req);
    const trafficClass = searchTrafficClass({ meta: requestMeta, text: q });
    const trackDiscovery = trafficClass === "external";
    // The search itself (reading, place, discover() and the widening ladder)
    // is runSokSearch() (services/rfb-sok-search.ts), shared with the WebMCP
    // search tool's endpoint (routes/rfb-webmcp.ts) so both give the same
    // producers in the same order.
    const sok = await runSokSearch({
      q,
      coords: hasBrowserCoords ? { lat: frontendLat, lng: frontendLng } : null,
      radiusKm: searchRadiusKm,
      heleNorge,
      trackDiscovery,
    });
    const { outsideNorway, parsed, proximityIntent, nameQuery, unmatchedTerms, geoDropped, nearCount, tagsDropped, appliedRadiusKm } = sok;
    const results = sok.results;
    // The markets the text asks for («bondens marked oslo»), as rows before the producers.
    const markets = sok.markets.map((m) => ({
      id: m.id, name: m.name, city: m.city, description: m.description, categories: [], isVerified: false,
      ...(m.distanceKm != null ? { location: { city: m.city, distanceKm: m.distanceKm } } : {}),
    }));
    let geoPlaceLabel: string | undefined;
    if (!outsideNorway && !heleNorge) {
      if (hasBrowserCoords) geoPlaceLabel = lang === "en" ? "your location" : "din posisjon";
      else if (sok.place) geoPlaceLabel = formatPlaceLabel(sok.place.name);
    }

    // fix 0e — the user asked for "near me" but gave us no position. The page
    // triggers the browser geolocation prompt instead of quietly answering a
    // different question with a nationwide trust-ranked list.
    const needsLocation = proximityIntent && !parsed.location && !heleNorge;

    // dev-request 2026-07-25 fix 0b: once the geo filter has been dropped, the
    // page may not keep claiming «Resultater filtrert etter sted» — it says
    // «Ingen treff nær <sted> — utvidet til hele Norge» instead.
    const geoFiltered = !!parsed.location && !heleNorge && !geoDropped && (results.length > 0 || markets.length === 0);

    // ── Total-count probe ─────────────────────────────────────
    // The display block above renders `results.length` (capped at 30) — but
    // before this fix the header literally said "${N} treff" which made
    // every search look identical at "30 treff". Run one extra discover()
    // with a higher limit (capped at the schema max of 100) so we can
    // truthfully say "viser N av M" or "M+ treff". We don't need the rows;
    // just the count. Cheap because discover() is in-memory ranked.
    let totalCount = results.length;
    let totalAtMax = false;
    if (results.length >= 30) {
      try {
        // The product words, and slice I-AA's unknown words; no name query, as before.
        const countQuery = discoveryQueryOf(parsed, {
          location: heleNorge ? undefined : parsed.location,
          maxDistanceKm: heleNorge ? undefined : parsed.maxDistanceKm,
          limit: 100, offset: 0,
        }, ["_productTerms", "_unknownTerms", "_named"]);
        // Count-only: these rows are never shown, so they are not "discovered".
        const countResults = marketplaceRegistry.discover(countQuery, undefined, { trackDiscovery: false });
        totalCount = countResults.length;
        totalAtMax = totalCount >= 100;
      } catch { /* keep results.length as fallback */ }
    }
    const headerText = results.length >= totalCount
      ? `${totalCount + markets.length}${totalAtMax ? "+" : ""} ${lang === "en" ? "results" : "treff"}`
      : `${lang === "en" ? "showing" : "viser"} ${results.length} ${lang === "en" ? "of" : "av"} ${totalCount}${totalAtMax ? "+" : ""}`;

    // ─── Fuzzy-match banner ──────────────────────────────────────
    // If discover() returned only relaxed matches ("Mulig navnematch"),
    // surface a small note so the user understands they got similar
    // names rather than exact matches. This is what Daniel hit when
    // searching "Dyrøy Sjømat" — actual producer is "Dyrøymat".
    const allFuzzy = results.length > 0 && results.every(
      (r: any) => r.matchReasons?.some((m: string) => m.startsWith("Mulig navnematch")),
    );

    // ─── Log web search as conversation (source: "web") ─────────
    // Captures human frontend searches in /samtaler alongside AI traffic.
    // Only top 1 match to avoid noise from casual browsing.
    // Crawlers are excluded: every Googlebot hit on /sok?q= used to mint a
    // fresh /samtale/<uuid> page that the homepage then linked, feeding
    // Google an endless supply of new noindex URLs (GSC 2026-07: 808 pages
    // excluded by noindex and climbing).
    // dev-request 2026-10-13-statistikk-riktig-for-investorer, S2: every
    // search on this page is a search (bots too, classed at write time so the
    // dashboard can tell them apart). A coordinates-only search is stored as
    // "[nær meg]": counted, but kept out of the top search terms.
    analyticsService.logWebSearch(req, Date.now() - searchStarted, {
      query: q.trim() || "[nær meg]",
      resultCount: results.length + markets.length,
    });

    const searcherIsBot = parseUserAgent(req.get("user-agent") || "").isBot;
    // A search with the visitor's position («Nær meg») is no conversation:
    // those are open to everyone, and the producer nearest to the visitor
    // tells roughly where that is. logWebSearch above counts it.
    if (results.length > 0 && !searcherIsBot && !hasBrowserCoords) {
      try {
        conversationService.startConversation({
          sellerAgentId: results[0].agent.id,
          queryText: q,
          source: "web",
          buyerAgentName: "Besøkende",
          requestMeta, // (item 3) internal-traffic classification
          trafficClass, // slice I-Z: a probe or spam is no countable conversation
          autoRespond: true,
        });
      } catch { /* non-critical — don't break search if logging fails */ }
    }

    const shown = applyPublishedTranslations(results.map((r: any) => r.agent), lang);
    const newLook = inNewLook(lang, isRfbListerV2Enabled());
    const newLang = sideLang(lang);
    const resultCards = newLook ? "" : markets.map((m) => producerCard(m, undefined, lang)).join("") + results.map((r: any, i: number) => producerCard(shown[i], r.matchReasons, lang)).join("");

    // REVIEW FOLLOW-UP item 7: on a coordinates-only search this used to build
    // `?q=&heleNorge=true`, which hits the "no q and no coords" branch at the
    // top of this handler and 302s straight back to the homepage. Carry the
    // coordinates through so the link actually lands on a result page.
    const heleNorgeParams = new URLSearchParams();
    if (q) heleNorgeParams.set("q", q);
    if (hasBrowserCoords) {
      heleNorgeParams.set("lat", String(frontendLat));
      heleNorgeParams.set("lng", String(frontendLng));
    }
    heleNorgeParams.set("heleNorge", "true");
    const heleNorgeHref = `${localizedPath("/sok", lang)}?${heleNorgeParams.toString()}`;
    const heleNorgeLink = geoFiltered
      ? `<a href="${heleNorgeHref}" style="display:inline-block;margin-top:12px;padding:7px 18px;background:var(--green-100,#e8f0e0);color:var(--green-700,#2D5016);border:1.5px solid var(--green-700,#2D5016);border-radius:8px;text-decoration:none;font-weight:600;font-size:0.85rem;">\u{1F30D} ${lang === "en" ? "Show all of Norway" : "Vis hele Norge"}</a>`
      : "";

    // ── fix 0b: honest banner when the geo filter was dropped ──────────
    // The three notes below are mutually exclusive and cover every state the
    // search can end in: geo applied / geo dropped / geo asked for but unknown.
    const placeLabel = escapeHtml(geoPlaceLabel || (lang === "en" ? "that place" : "stedet du søkte på"));
    // REVIEW FOLLOW-UP B1: geoDropped is now also set when discover() widened a
    // NAME search on its own, so the banner distinguishes the two cases the
    // same way the API's `note` does.
    const few = nearCount > 0 ? `${lang === "en" ? "Only" : "Bare"} ${nearCount}` : lang === "en" ? "No" : "Ingen";
    const relaxedBody = nameQuery
      ? (lang === "en"
          ? `${few} «${escapeHtml(nameQuery)}» ${nearCount === 1 ? "match" : "matches"} near ${placeLabel} — showing name matches from all of Norway.`
          : `${few} treff på «${escapeHtml(nameQuery)}» nær ${placeLabel} — viser navnetreff fra hele Norge.`)
      : (lang === "en"
          ? `${few} ${nearCount === 1 ? "match" : "matches"} near ${placeLabel} — expanded to all of Norway.`
          : `${few} treff nær ${placeLabel} — utvidet til hele Norge.`);
    const relaxedNote = geoDropped
      ? `<p id="geoRelaxedNote" style="color:var(--g700,#444);font-size:0.9rem;margin-top:8px;padding:9px 14px;background:#fff8e6;border:1px solid #f0d99a;border-radius:8px;">\u{1F30D} ${relaxedBody}</p>`
      : "";

    // dev-request 2026-09-06-rfb-sok-adjektiv-tags-er-hardt-filter: same
    // honesty rule as the geo banner above — say so, never widen silently.
    const tagsRelaxedBody = lang === "en"
      ? "One of the search words (e.g. «fresh», «budget», «seasonal») isn't recorded data for enough producers to filter on here — that filter was dropped to show matches."
      : "Et av ordene i søket (f.eks. «fersk», «billig», «sesong») er ikke registrert som data hos nok produsenter til å brukes som filter her — det ble sluppet for å vise treff.";
    const tagsRelaxedNote = tagsDropped
      ? `<p id="tagsRelaxedNote" style="color:var(--g700,#444);font-size:0.9rem;margin-top:8px;padding:9px 14px;background:#fff8e6;border:1px solid #f0d99a;border-radius:8px;">\u{1F3F7}️ ${tagsRelaxedBody}</p>`
      : "";

    const needsLocationBody = lang === "en"
      ? "To show what is near you we need your location — allow it in your browser, or type a place name."
      : "For å vise hva som er nær deg trenger vi posisjonen din — tillat den i nettleseren, eller skriv inn et stedsnavn.";
    const needsLocationNote = needsLocation
      ? `<p id="needsLocationNote" style="color:var(--g700,#444);font-size:0.9rem;margin-top:8px;padding:9px 14px;background:#eef5ff;border:1px solid #b9d3f5;border-radius:8px;">\u{1F4CD} ${needsLocationBody}</p>`
      : "";

    const geoNote = geoFiltered
      ? `<p style="color:var(--g500,#666);font-size:0.85rem;margin-top:8px;">${lang === "en" ? "Results filtered by location." : "Resultater filtrert etter sted."} ${heleNorgeLink}</p>`
      : "";

    // fix 0f: the radius is a user control, not a hardcoded 30 in the button's
    // click handler. Feeds both the plain form submit and the geolocation jump.
    //
    // REVIEW FOLLOW-UP item 8: `?radius=` accepts anything in 1–500, so a value
    // off the preset ladder (e.g. ?radius=75) left NO option selected and the
    // control silently showed "10 km" while the search really ran at 75 km —
    // the control misreporting the applied radius is the same class of dishonesty
    // as 0b. Splice the actual value into the list when it is not already there.
    const radiusChoices = Array.from(new Set([10, 25, 30, 50, 100, 200, searchRadiusKm]))
      .sort((a, b) => a - b);
    const radiusOptions = radiusChoices
      .map((km) => `<option value="${km}"${km === searchRadiusKm ? " selected" : ""}>${km} km</option>`)
      .join("");

    // fix 0f: with no text query the page is "producers near you", not
    // "search results for ''".
    //
    // REVIEW FOLLOW-UP B3: …but only when the search REALLY was near you. With
    // geoDropped the page used to render
    //   <h1>Produsenter nær deg (30 km) — 4 treff</h1>
    // directly above its own «Ingen treff nær din posisjon — utvidet til hele
    // Norge» banner, with a Tromsø producer 1 150 km down the list. The <title>
    // and og:description are built from the same string, so the contradiction
    // shipped to search engines and link previews too. Fall back to a neutral
    // heading whenever the geo filter did not survive.
    const queryLabel = q
      ? `\u201c${escapeHtml(q)}\u201d`
      : (lang === "en" ? "your location" : "din posisjon");
    // Slice I-AA: an empty page says why, in lokal_search's words: a place
    // outside Norway, or words that no product name matches (also after the
    // ladder looked in all of Norway). Otherwise as before.
    const textLang = lang === "en" ? "en" : "no";
    const nullNote = outsideNorway ? outsideNorwayText(outsideNorway, textLang)
      : unmatchedTerms ? noProductMatchText(unmatchedTerms, textLang) : null;
    const emptyLine = nullNote
      ? `<p id="searchNullNote" style="font-size:1.1rem;">${escapeHtml(nullNote)}</p>`
      : `<p style="font-size:1.1rem;">${lang === "en" ? "No results for" : "Ingen resultater for"} ${queryLabel}</p>`;
    // REVIEW FOLLOW-UP R2: `heleNorge=true` is the OTHER way a coordinates-only
    // page ends up nationwide, and it was not covered by the geoDropped guard —
    // /sok?lat=..&lng=..&heleNorge=true rendered «Produsenter nær deg (30 km)»
    // over a list containing a producer 1 150 km away. Milder than B3 (there is
    // no false «filtrert etter sted» banner), but item 7's fix made the page
    // reachable in one click from the «Vis hele Norge» link, and og:description
    // is what gets shared and indexed.
    const nationwide = geoDropped || heleNorge;
    const pageHeading = q
      ? `${lang === "en" ? "Search results for" : "S\u00f8keresultater for"} ${queryLabel}`
      : nationwide
        ? (lang === "en" ? "Producers across Norway" : "Produsenter i hele Norge")
        // …and the km figure is the radius ACTUALLY applied, not the one asked
        // for: the auto-expand ladder may have widened 30 km to 100 km to find
        // three results, and a heading that still said "(30 km)" would be the
        // same misreport as item 8's radius control.
        : `${lang === "en" ? "Producers near you" : "Produsenter n\u00e6r deg"} (${appliedRadiusKm ?? searchRadiusKm} km)`;

    const similarNames = `${lang === "en" ? "No exact name match for" : "Fant ingen eksakte navnematch for"} ${queryLabel} \u2014 ${lang === "en" ? "showing producers with similar names." : "viser produsenter med lignende navn."}`;
    const v2BrowseHtml = isRfbForsideV2Enabled() ? rfbBrowseSectionsHtml(lang) : "";
    const words = rfbForsideV2Text(newLang);
    const rows = newLook ? [...markets, ...shown].map(listRow(newLang)) : [];
    const content = newLook ? renderRfbListeV2({
      ...listPageWords(newLang),
      crumbs: [listHome(newLang)],
      here: `${t(lang, "search.page_title")}: ${q ? `\u201c${q}\u201d` : lang === "en" ? "your location" : "din posisjon"}`,
      headingHtml: `${q ? pageHeading.replace(queryLabel, () => `<em>${queryLabel}</em>`) : pageHeading} <small>${headerText}</small>`,
      lines: [allFuzzy ? similarNames : ""],
      searchHtml: listSearchForm({
        action: localizedPath("/sok", lang), q, aria: t(lang, "search.btn_search"), placeholder: t(lang, "home.search_placeholder"), button: t(lang, "search.btn_search"),
        near: { button: lang === "en" ? "Near me" : "N\u00e6r meg", radiusAria: lang === "en" ? "Search radius" : "S\u00f8keradius", radius: searchRadiusKm, choices: radiusChoices, needed: needsLocation, waiting: words.locating, denied: words.denied },
      }) + [
        needsLocation ? `<p class="li2-merk" id="needsLocationNote">${needsLocationBody}</p>` : "",
        geoDropped ? `<p class="li2-merk" id="geoRelaxedNote">${relaxedBody}</p>` : "",
        tagsDropped ? `<p class="li2-merk" id="tagsRelaxedNote">${tagsRelaxedBody}</p>` : "",
        geoFiltered ? `<p class="li2-merk">${lang === "en" ? "Results filtered by location." : "Resultater filtrert etter sted."} <a href="${escapeHtml(heleNorgeHref)}">${lang === "en" ? "Show all of Norway" : "Vis hele Norge"}</a></p>` : "",
      ].join(""),
      beforeHtml: norwegianTextsNote(rows),
      rows,
      food: results.length && parsed.categories?.length === 1 ? parsed.categories[0] : undefined,
      emptyHtml: `<p${nullNote ? ' id="searchNullNote"' : ""}>${nullNote ? escapeHtml(nullNote) : `${lang === "en" ? "No results for" : "Ingen resultater for"} ${queryLabel}`}</p><p><a href="${localizedPath("/", lang)}">${lang === "en" ? "Try a different search" : "Pr\u00f8v et annet s\u00f8k"}</a></p>${rfbSearchTipsHtml(newLang, q)}`,
      afterHtml: v2BrowseHtml,
    }) : `
    <section class="search-hero">
      <div class="container">
        <div class="bc" style="padding:0 0 12px;"><a href="${localizedPath("/", lang)}">${lang === "en" ? "Home" : "Hjem"}</a><span>/</span>${escapeHtml(t(lang, "search.page_title"))}: ${queryLabel}</div>
        <h1>${pageHeading} \u2014 ${headerText}</h1>
        ${allFuzzy ? `<p style="color:var(--g500,#666);font-size:0.9rem;margin-top:4px;">${similarNames}</p>` : ""}
        <form class="search-form" action="${localizedPath("/sok", lang)}" method="GET">
          <input type="text" name="q" value="${escapeHtml(q)}" aria-label="${escapeHtml(t(lang, "search.btn_search"))}">
          <select name="radius" id="radiusSelect" aria-label="${lang === "en" ? "Search radius" : "S\u00f8keradius"}" style="padding:12px 8px;border:2px solid var(--g200);border-left:none;border-right:none;font-size:0.85rem;background:var(--white,#fff);cursor:pointer;">${radiusOptions}</select>
          <button type="button" id="geoBtn" style="padding:12px 16px;background:var(--green-100,#e8f0e0);color:var(--green-700,#2D5016);border:2px solid var(--green-700,#2D5016);border-left:none;font-weight:700;font-size:0.85rem;cursor:pointer;white-space:nowrap;">\u{1F4CD} ${lang === "en" ? "Near me" : "N\u00e6r meg"}</button>
          <button type="submit">${escapeHtml(t(lang, "search.btn_search"))}</button>
        </form>
        ${needsLocationNote}
        ${relaxedNote}
        ${tagsRelaxedNote}
        ${geoNote}
      </div>
    </section>
    <section class="sec">
      ${results.length + markets.length > 0
        ? `<div class="results-grid">${resultCards}</div>`
        : `<div style="text-align:center;padding:48px 0;color:var(--g500);">
            ${emptyLine}
            <p style="margin-top:8px;"><a href="${localizedPath("/", lang)}">${lang === "en" ? "Try a different search" : "Pr\u00f8v et annet s\u00f8k"}</a></p>${rfbSearchTipsHtml(lang === "en" ? "en" : "no", q)}
          </div>`
      }
    </section>
    <script>
    (function() {
      var geoBtn = document.getElementById('geoBtn');
      if (!geoBtn || !navigator.geolocation) { if(geoBtn) geoBtn.style.display='none'; return; }
      function go(pos) {
        var form = geoBtn.closest('form');
        var q = form.querySelector('input[name=q]').value;
        var sel = document.getElementById('radiusSelect');
        var radius = (sel && sel.value) || '${searchRadiusKm}';
        window.location.href = "${localizedPath("/sok", lang)}?q=" + encodeURIComponent(q) + '&lat=' + pos.coords.latitude.toFixed(3) + '&lng=' + pos.coords.longitude.toFixed(3) + '&radius=' + encodeURIComponent(radius);
      }
      function ask() {
        geoBtn.textContent = '\u23F3 Henter...';
        geoBtn.disabled = true;
        navigator.geolocation.getCurrentPosition(go, function() {
          geoBtn.textContent = '\\u274C Avsl\u00e5tt';
          geoBtn.disabled = false;
          setTimeout(function() { geoBtn.innerHTML = '&#128205; N\u00e6r meg'; }, 2000);
        }, { enableHighAccuracy: false, timeout: 8000 });
      }
      geoBtn.addEventListener('click', ask);
      /* dev-request 2026-07-25 fix 0e \u2014 REVISED after review (item 9).
         This used to call ask() unconditionally when needsLocation, i.e. fire
         the browser permission prompt with NO user gesture. Combined with the
         deliberately broad /\\bn\u00e6rmeste\\b/ intent pattern that is a real
         hazard: searching for a producer literally called "N\u00e6rmeste G\u00e5rd AS"
         would pop a location prompt. A gesture-less prompt is also what
         browsers penalise (Chrome auto-blocks on low-acceptance origins), so
         auto-firing risks burning the permission for the button that
         legitimately needs it. Instead: draw attention to the button and let
         the user press it. */
      if (${needsLocation ? "true" : "false"}) {
        geoBtn.setAttribute('data-needs-location', '1');
        geoBtn.style.boxShadow = '0 0 0 3px rgba(45,80,22,.25)';
        try { geoBtn.focus({ preventScroll: true }); } catch (e) { /* older browsers */ }
      }
    })();
    </script>`;

    recordAiPageDelivery(req, res, "ai_page_list", results.map((r: any) => r.agent.id));
    res.send(shell(
      q ? `${q} \u2014 ${t(lang, "search.title")}` : pageHeading,
      // B3: the meta description must not claim proximity either when the geo
      // filter was dropped — it is what link previews and SERPs show.
      q
        ? `${lang === "en" ? "Search results for" : "S\u00f8keresultater for"} \u201c${q}\u201d.`
        // geoDropped is a FALLBACK (we tried and found nothing); heleNorge is
        // what the user explicitly asked for. Neither may claim proximity, but
        // only the first is an apology.
        : geoDropped
          ? (lang === "en"
              ? `${nearCount > 0 ? "Few" : "No"} local food producers found near your location \u2014 showing producers across Norway.`
              : `${nearCount > 0 ? "F\u00e5" : "Ingen"} matprodusenter funnet n\u00e6r posisjonen din \u2014 viser produsenter i hele Norge.`)
        : heleNorge
          ? (lang === "en"
              ? "Local food producers across Norway."
              : "Lokale matprodusenter i hele Norge.")
          : (lang === "en" ? "Local food producers near your location." : "Lokale matprodusenter n\u00e6r posisjonen din."),
      newLook ? content : content + v2BrowseHtml,
      // noindex: /sok?q= is an unbounded query space — GSC 2026-07 showed ~1k
      // of these stuck in "crawled, not indexed". follow keeps link equity
      // flowing to the producer pages listed in the results.
      { canonical: `${BASE_URL}${localizedPath("/sok", lang)}?q=${encodeURIComponent(q)}`, extraCss: newLook ? rfbListerV2Css() : (lang === "en" ? SEARCH_TOUCH_CSS : "") + SEARCH_CSS + (v2BrowseHtml ? V2_BROWSE_CSS + V2_SEARCH_CSS : ""), lang, pathForAlternate: `/sok?q=${encodeURIComponent(q)}`, robots: "noindex, follow", webmcp: true, ...(newLook ? { preloads: nyeForsiderPreloads() } : {}) }
    ));
  } catch (err) {
    console.error("SEO /sok error:", err);
    res.status(500).send(lang === "en" ? "Internal error" : "Intern feil");
  }
});


// ═══════════════════════════════════════════════════════════════
// GET /om — Mission / About page
// ═══════════════════════════════════════════════════════════════

const OM_CSS = `
  .om-hero { background: linear-gradient(135deg, var(--green-50) 0%, #f0f7f4 100%); padding: 64px 24px 48px; text-align: center; }
  .om-hero h1 { font-size: 2.6rem; font-weight: 800; color: var(--charcoal); letter-spacing: -1.5px; margin-bottom: 16px; }
  .om-hero h1 em { color: var(--green-700); font-style: normal; }
  .om-hero p { font-size: 1.15rem; color: var(--g500); max-width: 600px; margin: 0 auto; line-height: 1.7; }
  .om-sec { max-width: 760px; margin: 0 auto; padding: 48px 24px; }
  .om-sec h2 { font-size: 1.6rem; font-weight: 800; color: var(--charcoal); margin-bottom: 16px; }
  .om-sec p { font-size: 1rem; color: var(--g700); line-height: 1.8; margin-bottom: 16px; }
  .om-values { display: grid; grid-template-columns: repeat(auto-fill, minmax(220px, 1fr)); gap: 20px; margin: 32px 0; }
  .om-val { background: var(--white); border: 1px solid var(--g100); border-radius: var(--r-lg); padding: 24px; }
  .om-val-icon { font-size: 1.8rem; margin-bottom: 10px; display: block; }
  .om-val h3 { font-size: 1rem; font-weight: 700; margin-bottom: 6px; }
  .om-val p { font-size: 0.88rem; color: var(--g500); margin-bottom: 0; }
  .om-quote { background: var(--green-50); border-left: 4px solid var(--green-700); border-radius: 0 12px 12px 0; padding: 24px 28px; margin: 32px 0; }
  .om-quote p { font-size: 1.05rem; font-style: italic; color: var(--green-900); margin-bottom: 0; }
  @media (max-width: 768px) {
    .om-hero h1 { font-size: 1.8rem; }
    .om-values { grid-template-columns: 1fr; }
  }
`;

router.get("/om", (req: Request, res: Response) => {
  const lang = req.lang;
  const brand = `<span translate="no">${getConfig().display_name}</span>`;
  const en = lang === "en";
  // «Produsentløftet» (A2A dev-request 2026-12-15-produsentloftet-p1): while
  // the flag is on the page gets the greeting «Hvorfor er dette gratis?» (T2,
  // P1-5), says «gratis» without «i dag» (P1-1) and does not use the word
  // «protokoll» (rule 7). Off: the page is byte-identical to before.
  const pl = isProdusentloftetEnabled();
  const hilsen = pl ? `
    ${loftetGreetingHtml("rfb", en ? "en" : "no", "om-h-hilsen")}` : "";
  const content = en ? `
  <section class="om-hero">
    <h1>Food deserves to be <em>found</em></h1>
    <p>${brand} makes local food producers visible \u2014 not only to people, but to the AI assistants that help them shop.</p>
  </section>

  <section class="om-sec">
    <h2>Why we're building this</h2>
    <p>Norway has hundreds of farm shops, markets and small-scale producers making outstanding food. Yet most of them are invisible online. They have no marketing department, no SEO strategy, and when someone asks an AI assistant \u201cwhere can I find fresh vegetables near me?\u201d \u2014 they never get the answer.</p>
    <p>So customers shop at the big chains. Not because the food is better, but because the big chains are visible and the small ones aren't.</p>
    <p>We're changing that.</p>

    <div class="om-quote">
      <p>\u201cIf your AI assistant doesn't know the farm shop exists, it doesn't exist for you.\u201d</p>
    </div>

    <h2>What we do</h2>
    <p>${brand} is an open catalogue that automatically collects information about local ${pl ? "food producers" : getConfig().domain_dictionary.entity_plural_long} \u2014 products, opening hours, contact info, certifications \u2014 and makes it all available ${pl ? "in a format AI systems understand" : "through standard protocols that AI systems understand"}.</p>
    <p>When someone asks ChatGPT, Claude or another AI assistant about local food in Norway, they find the answers here.</p>

    <div class="om-values">
      <div class="om-val">
        <span class="om-val-icon">&#127793;</span>
        <h3>Straight from the farmer</h3>
        <p>No middlemen. The customer finds the producer and buys directly.</p>
      </div>
      <div class="om-val">
        <span class="om-val-icon">&#129302;</span>
        <h3>AI visibility</h3>
        <p>Structured data that AI assistants understand. Not just text on a website.</p>
      </div>
      <div class="om-val">
        <span class="om-val-icon">&#128275;</span>
        <h3>Open platform</h3>
        <p>Free to join. No ads, no paid placements, no algorithms that favour the big players.</p>
      </div>
      <div class="om-val">
        <span class="om-val-icon">&#127987;</span>
        <h3>Norway first</h3>
        <p>Built for Norwegian farms, markets and food traditions.</p>
      </div>
    </div>

    <h2>Our vision</h2>
    <p>We believe the future of commerce is about visibility. Whoever gets found, gets the customer. We're building the infrastructure that lets local producers compete on equal terms with the big chains \u2014 in a world where more and more shopping happens through AI.</p>
    <p>${pl ? "Free to be listed. Run by AGENTPLATFORM.NO AS." : "Free to join today. Run by AGENTPLATFORM.NO AS."} The code is open source.</p>${hilsen}
  </section>` : `
  <section class="om-hero">
    <h1>Maten fortjener \u00e5 bli <em>funnet</em></h1>
    <p>${brand} gj\u00f8r lokale ${getConfig().domain_dictionary.entity_plural_long} synlige \u2014 ikke bare for mennesker, men for AI-assistentene som hjelper dem \u00e5 handle.</p>
  </section>

  <section class="om-sec">
    <h2>Hvorfor vi bygger dette</h2>
    <p>Norge har hundrevis av g\u00e5rdsbutikker, markeder og sm\u00e5skalaprodusenter som lager fantastisk mat. Men de fleste er usynlige p\u00e5 nett. De har ingen markedsavdeling, ingen SEO-strategi, og n\u00e5r noen sp\u00f8r en AI-assistent \u00abhvor finner jeg ferske gr\u00f8nnsaker n\u00e6r meg?\u00bb \u2014 f\u00e5r de aldri svaret.</p>
    <p>Det betyr at kundene handler hos de store kjedene. Ikke fordi maten er bedre, men fordi de store er synlige og de sm\u00e5 ikke er det.</p>
    <p>Vi endrer p\u00e5 det.</p>

    <div class="om-quote">
      <p>\u00abHvis AI-assistenten din ikke vet at g\u00e5rdsbutikken finnes, finnes den ikke for deg.\u00bb</p>
    </div>

    <h2>Hva vi gj\u00f8r</h2>
    <p>${brand} er en \u00e5pen katalog som automatisk samler informasjon om lokale ${getConfig().domain_dictionary.entity_plural_long} \u2014 produkter, \u00e5pningstider, kontaktinfo, sertifiseringer \u2014 og gj\u00f8r alt tilgjengelig ${pl ? "i et format AI-systemer forst\u00e5r" : "via standardprotokoller som AI-systemer forst\u00e5r"}.</p>
    <p>N\u00e5r noen sp\u00f8r ChatGPT, Claude eller en annen AI-assistent om lokal mat i Norge, finner de svarene her.</p>

    <div class="om-values">
      <div class="om-val">
        <span class="om-val-icon">&#127793;</span>
        <h3>Direkte fra bonden</h3>
        <p>Ingen mellomledd. Kunden finner produsenten og handler direkte.</p>
      </div>
      <div class="om-val">
        <span class="om-val-icon">&#129302;</span>
        <h3>AI-synlighet</h3>
        <p>Strukturert data som AI-assistenter forst\u00e5r. Ikke bare tekst p\u00e5 en nettside.</p>
      </div>
      <div class="om-val">
        <span class="om-val-icon">&#128275;</span>
        <h3>\u00c5pen plattform</h3>
        <p>Gratis \u00e5 v\u00e6re med. Ingen annonser, ingen betalte plasseringer, ingen algoritmer som favoriserer de store.</p>
      </div>
      <div class="om-val">
        <span class="om-val-icon">&#127987;</span>
        <h3>Norsk f\u00f8rst</h3>
        <p>Bygget for norske g\u00e5rder, markeder og mattradisjoner.</p>
      </div>
    </div>

    <h2>Visjonen v\u00e5r</h2>
    <p>Vi tror at fremtidens handel handler om synlighet. Den som blir funnet, f\u00e5r kunden. Vi bygger infrastrukturen som gj\u00f8r at lokale produsenter konkurrerer p\u00e5 like vilk\u00e5r med de store kjedene \u2014 i en verden der stadig flere handler gjennom AI.</p>
    <p>${pl ? "Gratis \u00e5 st\u00e5 oppf\u00f8rt. Drevet av AGENTPLATFORM.NO AS." : "Gratis \u00e5 v\u00e6re med i dag. Drevet av AGENTPLATFORM.NO AS."} Koden er \u00e5pen kildekode.</p>${hilsen}
  </section>`;

  res.send(shell(
    t(lang, "about.title"),
    t(lang, "about.description"),
    content,
    { canonical: `${BASE_URL}${localizedPath("/om", lang)}`, extraCss: pl ? `${OM_CSS}${LOFTET_GREETING_CSS}  .om-sec .pl-hilsen { border-color: var(--g200); background: var(--white); }\n` : OM_CSS, lang, pathForAlternate: "/om" }
  ));
});

// ═══════════════════════════════════════════════════════════════
// GET /teknologi — How it works (technical) page
// ═══════════════════════════════════════════════════════════════

const TECH_CSS = `
  .tech-hero { background: linear-gradient(135deg, #f8f4ff 0%, #f0e8ff 100%); padding: 64px 24px 48px; text-align: center; }
  .tech-hero h1 { font-size: 2.4rem; font-weight: 800; color: var(--charcoal); letter-spacing: -1.2px; margin-bottom: 16px; }
  .tech-hero p { font-size: 1.15rem; color: var(--g500); max-width: 620px; margin: 0 auto; line-height: 1.7; }
  .tech-sec { max-width: 760px; margin: 0 auto; padding: 48px 24px; }
  .tech-sec h2 { font-size: 1.5rem; font-weight: 800; color: var(--charcoal); margin-bottom: 16px; }
  .tech-sec p { font-size: 1rem; color: var(--g700); line-height: 1.8; margin-bottom: 16px; }
  .tech-compare { display: grid; grid-template-columns: 1fr 1fr; gap: 20px; margin: 32px 0; }
  .tech-card { border-radius: var(--r-lg); padding: 28px; border: 1px solid var(--g100); }
  .tech-card.old { background: #fff8f8; border-color: #fecaca; }
  .tech-card.new { background: #f0fdf4; border-color: #bbf7d0; }
  .tech-card h3 { font-size: 1.05rem; font-weight: 700; margin-bottom: 12px; display: flex; align-items: center; gap: 8px; }
  .tech-card ul { list-style: none; padding: 0; }
  .tech-card li { font-size: 0.88rem; color: var(--g700); padding: 4px 0; padding-left: 20px; position: relative; }
  .tech-card.old li::before { content: "\u2717"; position: absolute; left: 0; color: #ef4444; }
  .tech-card.new li::before { content: "\u2713"; position: absolute; left: 0; color: #16a34a; }
  .tech-proto { display: grid; grid-template-columns: repeat(auto-fill, minmax(200px, 1fr)); gap: 16px; margin: 32px 0; }
  .proto-card { background: var(--white); border: 1px solid var(--g100); border-radius: var(--r-lg); padding: 22px; text-align: center; }
  .proto-icon { font-size: 2rem; margin-bottom: 8px; display: block; }
  .proto-card h3 { font-size: 0.95rem; font-weight: 700; margin-bottom: 6px; }
  .proto-card p { font-size: 0.82rem; color: var(--g500); margin-bottom: 0; }
  .tech-code { background: #1e293b; color: #e2e8f0; border-radius: 12px; padding: 20px 24px; font-family: "SF Mono", "Fira Code", monospace; font-size: 0.82rem; line-height: 1.7; overflow-x: auto; margin: 20px 0; }
  .tech-code .comment { color: #64748b; }
  .tech-code .key { color: #7dd3fc; }
  .tech-code .val { color: #86efac; }
  .setup-guide { background: var(--white); border: 1px solid var(--g100); border-radius: var(--r-lg); padding: 28px; margin: 24px 0; }
  .setup-cta { display: inline-flex; align-items: center; gap: 6px; padding: 8px 16px; background: var(--charcoal); color: var(--white); border-radius: 10px; font-weight: 600; font-size: 0.9rem; text-decoration: none; }
  .setup-guide h3 { font-size: 1.1rem; font-weight: 700; margin-bottom: 12px; }
  .setup-guide p { font-size: 0.9rem; }
  .setup-guide code { background: #f1f5f9; padding: 2px 8px; border-radius: 4px; font-size: 0.85rem; font-family: "SF Mono", "Fira Code", monospace; color: var(--green-700); }
  .setup-steps { display: flex; flex-direction: column; gap: 12px; }
  .setup-step { display: flex; gap: 14px; align-items: flex-start; }
  .step-n { width: 28px; height: 28px; background: var(--green-700); color: white; border-radius: 50%; display: flex; align-items: center; justify-content: center; font-size: 0.82rem; font-weight: 700; flex-shrink: 0; }
  .setup-step div { font-size: 0.9rem; color: var(--g700); line-height: 1.6; }
  .setup-step a { color: var(--green-700); }
  @media (max-width: 768px) {
    .tech-hero h1 { font-size: 1.7rem; }
    .tech-compare { grid-template-columns: 1fr; }
    .tech-proto { grid-template-columns: 1fr 1fr; }
  }
`;

router.get("/teknologi", (req: Request, res: Response) => {
  const lang = req.lang;
  // Honest catalog count, same as the front page (see router.get("/") above).
  const totalAgents = safeHonestCatalogCount("rfb") ?? marketplaceRegistry.getActiveAgents().length;
  const brand = `<span translate="no">${getConfig().display_name}</span>`;
  const en = lang === "en";
  const content = en ? `
  <section class="tech-hero">
    <h1>How your AI finds the food</h1>
    <p>Traditional SEO is about ranking high on Google. We're building something different: structured data that AI assistants understand directly.</p>
  </section>

  <section class="tech-sec">
    <h2>The problem with Google search</h2>
    <p>When you search for "local food in <span translate="no">Oslo</span>" on Google, you get ads, big grocery chains, and maybe a blog post. The small producers drown.</p>
    <p>AI assistants work differently. They don't read websites \u2014 they fetch structured data from protocols designed for machine-to-machine communication.</p>

    <div class="tech-compare">
      <div class="tech-card old">
        <h3>&#128269; Traditional search</h3>
        <ul>
          <li>Based on website ranking</li>
          <li>Favours large players with SEO budgets</li>
          <li>Ads dominate the results</li>
          <li>Text designed for humans</li>
        </ul>
      </div>
      <div class="tech-card new">
        <h3>&#129302; AI-driven search</h3>
        <ul>
          <li>Based on structured, verified data</li>
          <li>Equal terms for all producers</li>
          <li>No ads in the results</li>
          <li>Data designed for machines</li>
        </ul>
      </div>
    </div>

    <h2>The protocols we use</h2>
    <p>${brand} uses open standards that let any AI assistant find and understand information about Norwegian food producers:</p>

    <div class="tech-proto">
      <div class="proto-card">
        <span class="proto-icon">&#127760;</span>
        <h3 translate="no">A2A</h3>
        <p>Google's Agent-to-Agent protocol. Agents communicate directly with each other.</p>
      </div>
      <div class="proto-card">
        <span class="proto-icon">&#128268;</span>
        <h3 translate="no">MCP</h3>
        <p>Anthropic's Model Context Protocol. Claude and other AIs fetch data as tools.</p>
      </div>
      <div class="proto-card">
        <span class="proto-icon">&#128214;</span>
        <h3 translate="no">Schema.org</h3>
        <p>Structured markup that Google Rich Results understands.</p>
      </div>
      <div class="proto-card">
        <span class="proto-icon">&#128736;</span>
        <h3 translate="no">OpenAPI</h3>
        <p>Standard API specification. Any developer can integrate.</p>
      </div>
    </div>

    <h2>How it works in practice</h2>
    <p>Here's an example of what happens when you ask an AI assistant "where can I find fresh vegetables in <span translate="no">Oslo</span>?":</p>

    <div class="tech-code">
      <span class="comment">// 1. The AI assistant sends a request via the A2A protocol</span><br>
      <span class="key">POST</span> rettfrabonden.com/api/a2a<br><br>
      <span class="comment">// 2. Our agent finds relevant producers</span><br>
      { <span class="key">"query"</span>: <span class="val">"vegetables oslo"</span>, <span class="key">"results"</span>: [...] }<br><br>
      <span class="comment">// 3. Structured data returns with opening hours, contact info, certifications</span><br>
      { <span class="key">"name"</span>: <span class="val">"Gr\u00f8nn Bonde"</span>, <span class="key">"hours"</span>: <span class="val">"Mon\u2013Sat 08\u201316"</span> }
    </div>

    <p>Everything happens automatically. The producer doesn't have to do anything \u2014 we collect data from public sources, verify it, and make it available to all AI platforms.</p>

    <h2 id="mcp-oppsett">Set up MCP \u2014 search from your AI</h2>
    <p>MCP (Model Context Protocol) lets your AI assistant search our database of ${totalAgents}+ food producers directly. Here's how to set it up:</p>

    <div id="chatgpt-mcp" class="setup-guide">
      <h3>&#128154; ChatGPT (easiest)</h3>
      <div class="setup-steps">
        <div class="setup-step"><span class="step-n">1</span><div>Go to <a href="https://chatgpt.com" target="_blank">chatgpt.com</a> and open a new conversation</div></div>
        <div class="setup-step"><span class="step-n">2</span><div>Click the tools icon (&#128295;) in the message field and choose <strong>"Add an MCP Server"</strong></div></div>
        <div class="setup-step"><span class="step-n">3</span><div>Paste this URL: <code>https://rettfrabonden.com/mcp</code></div></div>
        <div class="setup-step"><span class="step-n">4</span><div>Done! Try for example <em>"Find honey in <span translate="no">Bergen</span>"</em></div></div>
      </div>
    </div>

    <div id="claude-mcp" class="setup-guide">
      <h3>&#129520; Claude</h3>
      <p><strong>Method 1 \u2014 From Claude's directory (recommended, no install):</strong></p>
      <p><a class="setup-cta" href="${escapeHtml(RFB_CLAUDE_CONNECTOR_URL)}" target="_blank" rel="noopener">Use in Claude &#8594;</a> \u2014 opens Rett fra Bonden in Claude's connector directory, where you connect it. Or add it by hand as a custom connector:</p>
      <div class="setup-steps">
        <div class="setup-step"><span class="step-n">1</span><div>In Claude (web or desktop app), open <strong>Customize</strong> &rarr; <strong>Connectors</strong></div></div>
        <div class="setup-step"><span class="step-n">2</span><div>Click <strong>"+"</strong> and choose <strong>"Add custom connector"</strong></div></div>
        <div class="setup-step"><span class="step-n">3</span><div>Name: <code>Rett fra Bonden</code> \u2014 URL: <code>https://rettfrabonden.com/mcp</code> \u2014 click <strong>Add</strong></div></div>
        <div class="setup-step"><span class="step-n">4</span><div>Done! Try for example <em>"Find lamb in <span translate="no">Trondheim</span>"</em></div></div>
      </div>
      <p style="font-size:0.82rem;color:var(--g500);">When you add it by hand: free Claude accounts can add one custom connector. On Team and Enterprise plans, an Owner adds the connector for the organisation. Rett fra Bonden is an independent service; it is not made or endorsed by Anthropic.</p>
      <p style="font-size:0.82rem;color:var(--g500);margin-top:14px;"><strong>Method 2 \u2014 Local npm package</strong> (for developers, Claude Code, or other local MCP clients):</p>
      <div class="setup-steps">
        <div class="setup-step"><span class="step-n">1</span><div>Install <a href="https://nodejs.org" target="_blank">Node.js</a> &rarr; Open Claude Desktop &rarr; Settings &rarr; Developer &rarr; <strong>Edit Config</strong></div></div>
        <div class="setup-step"><span class="step-n">2</span><div>Add:
          <div class="tech-code" style="margin:8px 0 0;font-size:0.8rem;">
{<br>
&nbsp;&nbsp;<span class="key">"mcpServers"</span>: {<br>
&nbsp;&nbsp;&nbsp;&nbsp;<span class="key">"lokal"</span>: {<br>
&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;<span class="key">"command"</span>: <span class="val">"npx"</span>,<br>
&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;<span class="key">"args"</span>: [<span class="val">"lokal-mcp"</span>]<br>
&nbsp;&nbsp;&nbsp;&nbsp;}<br>
&nbsp;&nbsp;}<br>
}
          </div>
        </div></div>
        <div class="setup-step"><span class="step-n">3</span><div>Save (Ctrl+S) and restart Claude Desktop.</div></div>
      </div>
    </div>

    <div class="setup-guide">
      <h3>&#9881;&#65039; Other AI platforms</h3>
      <p>Any platform that supports MCP Streamable HTTP can connect: <code>https://rettfrabonden.com/mcp</code></p>
      <p>For REST-based integrations, see our <a href="/openapi.json">OpenAPI specification</a>.</p>
    </div>

    <h2>Open source</h2>
    <p>The whole project is open source. We believe infrastructure for food visibility should be a shared good, not a commercial product.</p>
    <p><a href="https://github.com/slookisen/lokal" style="display:inline-flex;align-items:center;gap:8px;padding:10px 20px;background:var(--charcoal);color:var(--white);border-radius:10px;font-weight:600;font-size:0.9rem;">See the code on GitHub &#8594;</a></p>
  </section>` : `
  <section class="tech-hero">
    <h1>Slik finner AI-en din maten</h1>
    <p>Tradisjonell SEO handler om \u00e5 rangere h\u00f8yt i Google. Vi bygger noe annet: strukturert data som AI-assistenter forst\u00e5r direkte.</p>
  </section>

  <section class="tech-sec">
    <h2>Problemet med Google-s\u00f8k</h2>
    <p>N\u00e5r du s\u00f8ker \u00ablokal mat i Oslo\u00bb p\u00e5 Google, f\u00e5r du annonser, store matvarekjeder, og kanskje en bloggpost. De sm\u00e5 produsentene drukner.</p>
    <p>AI-assistenter fungerer annerledes. De leser ikke nettsider \u2014 de henter strukturert data fra protokoller som er designet for maskin-til-maskin-kommunikasjon.</p>

    <div class="tech-compare">
      <div class="tech-card old">
        <h3>&#128269; Tradisjonelt s\u00f8k</h3>
        <ul>
          <li>Basert p\u00e5 nettside-rangering</li>
          <li>Favoriserer store akt\u00f8rer med SEO-budsjett</li>
          <li>Annonser dominerer resultatene</li>
          <li>Tekst designet for mennesker</li>
        </ul>
      </div>
      <div class="tech-card new">
        <h3>&#129302; AI-drevet s\u00f8k</h3>
        <ul>
          <li>Basert p\u00e5 strukturert, verifisert data</li>
          <li>Like vilk\u00e5r for alle produsenter</li>
          <li>Ingen annonser i resultatene</li>
          <li>Data designet for maskiner</li>
        </ul>
      </div>
    </div>

    <h2>Protokollene vi bruker</h2>
    <p>${brand} bruker \u00e5pne standarder som gj\u00f8r at enhver AI-assistent kan finne og forst\u00e5 informasjon om norske ${getConfig().domain_dictionary.entity_plural_long}:</p>

    <div class="tech-proto">
      <div class="proto-card">
        <span class="proto-icon">&#127760;</span>
        <h3>A2A</h3>
        <p>Googles Agent-to-Agent-protokoll. Agenter kommuniserer direkte med hverandre.</p>
      </div>
      <div class="proto-card">
        <span class="proto-icon">&#128268;</span>
        <h3>MCP</h3>
        <p>Anthropics Model Context Protocol. Claude og andre AI-er henter data som verkt\u00f8y.</p>
      </div>
      <div class="proto-card">
        <span class="proto-icon">&#128214;</span>
        <h3>Schema.org</h3>
        <p>Strukturert markup som Google Rich Results forst\u00e5r.</p>
      </div>
      <div class="proto-card">
        <span class="proto-icon">&#128736;</span>
        <h3>OpenAPI</h3>
        <p>Standard API-spesifikasjon. Alle utviklere kan integrere.</p>
      </div>
    </div>

    <h2>Slik fungerer det i praksis</h2>
    <p>Her er et eksempel p\u00e5 hva som skjer n\u00e5r du sp\u00f8r en AI-assistent \u00abhvor finner jeg ferske gr\u00f8nnsaker i Oslo?\u00bb:</p>

    <div class="tech-code">
      <span class="comment">// 1. AI-assistenten sender en foresp\u00f8rsel via A2A-protokollen</span><br>
      <span class="key">POST</span> rettfrabonden.com/api/a2a<br><br>
      <span class="comment">// 2. V\u00e5r agent finner relevante produsenter</span><br>
      { <span class="key">"query"</span>: <span class="val">"gr\u00f8nnsaker oslo"</span>, <span class="key">"results"</span>: [...] }<br><br>
      <span class="comment">// 3. Strukturert data returneres med \u00e5pningstider, kontaktinfo, sertifiseringer</span><br>
      { <span class="key">"name"</span>: <span class="val">"Gr\u00f8nn Bonde"</span>, <span class="key">"hours"</span>: <span class="val">"Man-L\u00f8r 08-16"</span> }
    </div>

    <p>Alt skjer automatisk. Produsenten trenger ikke gj\u00f8re noe \u2014 vi samler data fra offentlige kilder, verifiserer det, og gj\u00f8r det tilgjengelig for alle AI-plattformer.</p>

    <h2 id="mcp-oppsett">Sett opp MCP &mdash; s\u00f8k fra din AI</h2>
    <p>MCP (Model Context Protocol) lar AI-assistenten din s\u00f8ke direkte i v\u00e5r database med ${totalAgents}+ ${getConfig().domain_dictionary.entity_plural_long}. Her er hvordan du setter det opp:</p>

    <div id="chatgpt-mcp" class="setup-guide">
      <h3>&#128154; ChatGPT (enklest)</h3>
      <div class="setup-steps">
        <div class="setup-step"><span class="step-n">1</span><div>G\u00e5 til <a href="https://chatgpt.com" target="_blank">chatgpt.com</a> og \u00e5pne en ny samtale</div></div>
        <div class="setup-step"><span class="step-n">2</span><div>Klikk p\u00e5 verkt\u00f8y-ikonet (&#128295;) i meldingsfeltet og velg <strong>&laquo;Add an MCP Server&raquo;</strong></div></div>
        <div class="setup-step"><span class="step-n">3</span><div>Lim inn denne URL-en: <code>https://rettfrabonden.com/mcp</code></div></div>
        <div class="setup-step"><span class="step-n">4</span><div>Ferdig! Sp\u00f8r f.eks. <em>&laquo;Finn \u00f8kologisk honning i Bergen&raquo;</em></div></div>
      </div>
    </div>

    <div id="claude-mcp" class="setup-guide">
      <h3>&#129520; Claude</h3>
      <p><strong>Metode 1 \u2014 Fra Claudes katalog (anbefalt, ingen installasjon):</strong></p>
      <p><a class="setup-cta" href="${escapeHtml(RFB_CLAUDE_CONNECTOR_URL)}" target="_blank" rel="noopener">Bruk i Claude &#8594;</a> \u2014 \u00e5pner Rett fra Bonden i Claudes katalog, der du kobler den til. Eller legg den til for h\u00e5nd som egendefinert connector:</p>
      <div class="setup-steps">
        <div class="setup-step"><span class="step-n">1</span><div>I Claude (nett eller skrivebordsappen), \u00e5pne <strong>Customize</strong> &rarr; <strong>Connectors</strong></div></div>
        <div class="setup-step"><span class="step-n">2</span><div>Klikk <strong>&laquo;+&raquo;</strong> og velg <strong>&laquo;Add custom connector&raquo;</strong></div></div>
        <div class="setup-step"><span class="step-n">3</span><div>Navn: <code>Rett fra Bonden</code> \u2014 URL: <code>https://rettfrabonden.com/mcp</code> \u2014 klikk <strong>Add</strong></div></div>
        <div class="setup-step"><span class="step-n">4</span><div>Ferdig! Sp\u00f8r f.eks. <em>&laquo;Finn lammekj\u00f8tt i Trondheim&raquo;</em></div></div>
      </div>
      <p style="font-size:0.82rem;color:var(--g500);">N\u00e5r du legger den til for h\u00e5nd: Gratis Claude-kontoer kan legge til \u00e9n egendefinert connector. P\u00e5 Team- og Enterprise-planer legger en Owner til connectoren for hele organisasjonen. Rett fra Bonden er en uavhengig tjeneste og er ikke laget eller anbefalt av Anthropic.</p>
      <p style="font-size:0.82rem;color:var(--g500);margin-top:14px;"><strong>Metode 2 \u2014 Lokal npm-pakke</strong> (for utviklere, Claude Code eller andre lokale MCP-klienter):</p>
      <div class="setup-steps">
        <div class="setup-step"><span class="step-n">1</span><div>Installer <a href="https://nodejs.org" target="_blank">Node.js</a> &rarr; \u00c5pne Claude Desktop &rarr; Settings &rarr; Developer &rarr; <strong>Edit Config</strong></div></div>
        <div class="setup-step"><span class="step-n">2</span><div>Legg til:
          <div class="tech-code" style="margin:8px 0 0;font-size:0.8rem;">
{<br>
&nbsp;&nbsp;<span class="key">"mcpServers"</span>: {<br>
&nbsp;&nbsp;&nbsp;&nbsp;<span class="key">"lokal"</span>: {<br>
&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;<span class="key">"command"</span>: <span class="val">"npx"</span>,<br>
&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;<span class="key">"args"</span>: [<span class="val">"lokal-mcp"</span>]<br>
&nbsp;&nbsp;&nbsp;&nbsp;}<br>
&nbsp;&nbsp;}<br>
}
          </div>
        </div></div>
        <div class="setup-step"><span class="step-n">3</span><div>Lagre (Ctrl+S) og start Claude Desktop p\u00e5 nytt.</div></div>
      </div>
    </div>

    <div class="setup-guide">
      <h3>&#9881;&#65039; Andre AI-plattformer</h3>
      <p>Alle plattformer som st\u00f8tter MCP Streamable HTTP kan koble seg til: <code>https://rettfrabonden.com/mcp</code></p>
      <p>For REST-baserte integrasjoner, se v\u00e5r <a href="/openapi.json">OpenAPI-spesifikasjon</a>.</p>
    </div>

    <h2>\u00c5pen kildekode</h2>
    <p>Hele prosjektet er \u00e5pen kildekode. Vi tror at infrastruktur for matsynlighet b\u00f8r v\u00e6re et fellesgode, ikke et kommersielt produkt.</p>
    <p><a href="https://github.com/slookisen/lokal" style="display:inline-flex;align-items:center;gap:8px;padding:10px 20px;background:var(--charcoal);color:var(--white);border-radius:10px;font-weight:600;font-size:0.9rem;">Se koden p\u00e5 GitHub &#8594;</a></p>
  </section>`;

  res.send(shell(
    t(lang, "tech.title"),
    t(lang, "tech.description"),
    content + renderTeknologiProducerBox(lang),
    { canonical: `${BASE_URL}${localizedPath("/teknologi", lang)}`, extraCss: TECH_CSS, lang, pathForAlternate: "/teknologi" }
  ));
});


// ═══════════════════════════════════════════════════════════════
// GET /guide-mat-ai — "Finn norsk lokalmat via AI/MCP" usage guide
// (dev-request 2026-06-30-mcp-distribution-traffic-growth, Track C:
// usage-content — autonomous, in-charter: improving discoverability of the
// already-shipped `lokal` MCP server, not a new feature/vertical.)
//
// Static, hand-authored how-to page cross-referencing the REAL lokal_*
// tools registered in src/routes/mcp.ts — never invented names. Cross-links
// to /teknologi#mcp-oppsett for the ChatGPT/Claude Desktop setup steps
// rather than repeating them here (that page already owns setup).
// ═══════════════════════════════════════════════════════════════

const GUIDE_MAT_AI_CSS = `
  .gma-hero { background: linear-gradient(135deg, #f0f7ed 0%, #e8f5e0 100%); padding: 64px 24px 48px; text-align: center; }
  .gma-hero h1 { font-size: 2.3rem; font-weight: 800; color: var(--charcoal); letter-spacing: -1.1px; margin-bottom: 16px; }
  .gma-hero p { font-size: 1.1rem; color: var(--g500); max-width: 640px; margin: 0 auto; line-height: 1.7; }
  .gma-sec { max-width: 780px; margin: 0 auto; padding: 44px 24px; }
  .gma-sec h2 { font-size: 1.4rem; font-weight: 800; color: var(--charcoal); margin-bottom: 14px; }
  .gma-sec p { font-size: 1rem; color: var(--g700); line-height: 1.75; margin-bottom: 14px; }
  .gma-group-label { font-size: 0.75rem; font-weight: 700; text-transform: uppercase; letter-spacing: 0.6px; color: var(--green-700); margin: 24px 0 8px; }
  .gma-tools { display: grid; gap: 12px; margin: 8px 0 20px; }
  .gma-tool { background: var(--white); border: 1px solid var(--g100); border-radius: var(--r-lg); padding: 16px 20px; }
  .gma-tool code { background: #f1f5f9; padding: 2px 8px; border-radius: 4px; font-family: "SF Mono", "Fira Code", monospace; font-size: 0.86rem; color: var(--green-700); font-weight: 700; }
  .gma-tool p { margin: 8px 0 0; font-size: 0.9rem; color: var(--g700); }
  .gma-examples { background: #f8fafc; border-radius: var(--r-lg); padding: 20px 24px; margin: 8px 0 20px; }
  .gma-examples li { font-size: 0.94rem; color: var(--g700); margin-bottom: 8px; font-style: italic; }
  .gma-cta { display: inline-flex; align-items: center; gap: 8px; padding: 10px 20px; background: var(--green-700); color: var(--white); border-radius: 10px; font-weight: 600; font-size: 0.9rem; }
  .gma-faq-item { margin-bottom: 18px; }
  .gma-faq-item h3 { font-size: 1rem; font-weight: 700; color: var(--charcoal); margin-bottom: 6px; }
  .gma-faq-item p { font-size: 0.92rem; color: var(--g700); margin: 0; }
  @media (max-width: 768px) { .gma-hero h1 { font-size: 1.7rem; } }
`;

// Static FAQ content for /guide-mat-ai. Unlike buildProducerFaqJsonLd this
// content is fixed/curated editorial copy, not derived from a possibly-thin
// DB row, so there is no 2-real-facts quality gate here — the page always
// emits its FAQPage block. Exported for tests.
// Prices, here and in the tool cards on the page, are worded the way
// lokal_search and lokal_info describe them: products «med pris der
// produsenten har oppgitt den» / "with a price where the producer has stated
// one", never a full price list, since most producers list no prices
// (dev-request 2026-10-17-integrasjonstest-oppfolging, I-P / MCP2-02).
export function buildMcpGuideFaqJsonLd(lang: Lang, url: string): any {
  const en = lang === "en";
  // Shopping planner: only while SHOPPING_PLANNER_ENABLED is on.
  const planTool = !shoppingPlannerEnabled() ? "" : en
    ? " lokal_plan_shopping takes a whole shopping list and returns up to three round trips of nearby producers, with driving time;"
    : " lokal_plan_shopping tar en hel handleliste og gir opptil tre rundturer til produsenter i nærheten, med kjøretid;";
  const qas: Array<{ q: string; a: string }> = en ? [
    {
      q: "Which AI assistants can I use to find local food producers?",
      a: "Any assistant that supports the Model Context Protocol (MCP) can connect — including Claude Desktop, ChatGPT (Developer Mode / custom connectors), Cursor, and other MCP clients. Connect via https://rettfrabonden.com/mcp or the lokal-mcp npm package.",
    },
    {
      q: "What tools does the lokal MCP server expose?",
      a: `lokal_search and lokal_discover find producers by name, product, or location; lokal_info returns a producer's listed products, with a price where the producer has stated one, and contact details; lokal_find_offers looks up, per shopping-list item, which nearby producers sell it and whether an order can be placed with them;${planTool} lokal_geocode resolves Norwegian place names to coordinates; lokal_list_umbrellas, lokal_get_umbrella_members, and lokal_get_producer_affiliations cover markets (Bondens marked, REKO) and certifications (Debio); lokal_bm_next_markets lists upcoming market days; and a cart flow (lokal_cart_create, lokal_cart_add_item, lokal_cart_view, lokal_cart_submit, lokal_order_status) lets a pickup order be placed directly from the conversation.`,
    },
    {
      q: "Does it cost anything to use the MCP server?",
      a: "No — the MCP server is free and open source. There is no subscription and no per-query fee for AI assistants or their users.",
    },
    {
      q: "Can I order food directly through my AI assistant?",
      a: isPaymentsEnabled()
        ? "Yes — the cart tools let you build a shopping list and submit a pickup order per producer. Producers that take prepayment send a Stripe payment link that you open and approve yourself; the money goes straight to the producer and is only charged when they confirm. Everyone else is paid directly on pickup."
        : "Yes — the cart tools let you build a shopping list and submit a pickup order per producer. There is no payment inside the AI flow; you pay the producer directly on pickup.",
    },
    {
      q: "How do I set up MCP in Claude Desktop or ChatGPT?",
      a: "See the full setup guide at rettfrabonden.com/teknologi#mcp-oppsett for step-by-step instructions for ChatGPT, Claude Desktop, and other MCP clients.",
    },
  ] : [
    {
      q: "Hvilke AI-assistenter kan jeg bruke for å finne lokale matprodusenter?",
      a: "Alle assistenter som støtter Model Context Protocol (MCP) kan kobles til — inkludert Claude Desktop, ChatGPT (Developer Mode / egendefinerte koblinger), Cursor og andre MCP-klienter. Koble til via https://rettfrabonden.com/mcp eller npm-pakken lokal-mcp.",
    },
    {
      q: "Hvilke verktøy har lokal MCP-serveren?",
      a: `lokal_search og lokal_discover finner produsenter etter navn, produkt eller sted; lokal_info returnerer produktene og kontaktinfo for én produsent, med pris der produsenten har oppgitt den; lokal_find_offers finner, for hver vare på en handleliste, hvilke produsenter i nærheten som selger den og om du kan bestille hos dem;${planTool} lokal_geocode slår opp norske stedsnavn som koordinater; lokal_list_umbrellas, lokal_get_umbrella_members og lokal_get_producer_affiliations dekker markeder (Bondens marked, REKO) og sertifiseringer (Debio); lokal_bm_next_markets lister kommende markedsdager; og en handlekurv-flyt (lokal_cart_create, lokal_cart_add_item, lokal_cart_view, lokal_cart_submit, lokal_order_status) lar deg legge inn en henteordre direkte fra samtalen.`,
    },
    {
      q: "Koster det noe å bruke MCP-serveren?",
      a: "Nei — MCP-serveren er gratis og åpen kildekode. Det er verken abonnement eller kostnad per forespørsel for AI-assistenter eller brukerne deres.",
    },
    {
      q: "Kan jeg bestille mat direkte gjennom AI-assistenten?",
      a: isPaymentsEnabled()
        ? "Ja — handlekurv-verktøyene lar deg bygge en handleliste og sende en henteordre per produsent. Produsenter som tar imot forhåndsbetaling, sender en betalingslenke fra Stripe som du åpner og godkjenner selv. Pengene går rett til produsenten og trekkes først når produsenten bekrefter. Alle andre betaler du direkte ved henting."
        : "Ja — handlekurv-verktøyene lar deg bygge en handleliste og sende en henteordre per produsent. Det er ingen betaling i AI-flyten — du betaler produsenten direkte ved henting.",
    },
    {
      q: "Hvordan setter jeg opp MCP i Claude Desktop eller ChatGPT?",
      a: "Se den fullstendige oppsettsguiden på rettfrabonden.com/teknologi#mcp-oppsett for steg-for-steg-instruksjoner for ChatGPT, Claude Desktop og andre MCP-klienter.",
    },
  ];

  return {
    "@context": "https://schema.org",
    "@type": "FAQPage",
    "@id": `${url}#faq`,
    "mainEntity": qas.map(({ q, a }) => ({
      "@type": "Question",
      "name": q,
      "acceptedAnswer": { "@type": "Answer", "text": a },
    })),
  };
}

// ─── /reise — korridor-discovery langs en kjørerute ──────────────────
// dev-request 2026-07-25-reisesok-korridor-discovery-og-naerhetssok, Fase 2c
// (the RFB half; the OpplevAgent twin lives in experiences-seo.ts).
//
// «om jeg skriver et stedsnavn, eller jeg skal reise fra oslo til bodø, så
//  skal vi ha en algoritme/løsning for å få forslag til stopp underveis.»
//
// Registered HERE, above router.get("/:city") at ≈3026 — that handler is a
// catch-all with a hardcoded reserved-slug list, and "reise" is added to it as
// well (belt and braces: this file already does both for /sok, /kontakt,
// /kategori).
//
// ── UX decisions, and why ──────────────────────────────────────────
// • Two fields and ONE slider, nothing else above the fold. Daniel asked for
//   «ett felt … smart … uten missforståelser»; the smart-single-field parsing
//   that routes «oslo til bodø» here from /sok is Fase 3, so this page keeps
//   an explicit from/to rather than pretending to guess. It degrades to a
//   plain GET form with no JavaScript.
// • Results are ONE ordered column, not a grid. A grid reads as "ranked"; a
//   traveller reads this as an itinerary, so the vertical order has to be the
//   only order. Each row leads with «etter N km» — the along-track position —
//   because that is the question being asked ("when do I pass it?").
// • The detour figure is rendered as «N km fra ruten», never «N km å kjøre».
//   In Norway those are wildly different numbers (Molde→Vestnes: 12.8 km
//   apart, 104 km / 118 min to drive) and Fase 4 is what closes the gap.
// • Imprecisely-placed producers get their own section BELOW the itinerary
//   with no numbers at all — see the corridor service's honesty rule. They are
//   shown, not hidden: a third of the catalogue has no street-level position,
//   and silently dropping it would be its own kind of lying.
// • noindex. The page is a query surface with unbounded from/to combinations —
//   exactly the scaled-template pattern Google's March-2026 update penalises.
//   Fase 8 adds 10-20 HAND-WRITTEN corridor pages that ARE indexable.
const REISE_CSS = `
.reise-hero{background:linear-gradient(160deg,#f0f7f0,#fff);padding:40px 0 28px}
.reise-form{display:flex;flex-wrap:wrap;gap:10px;align-items:flex-end;margin:18px 0 6px}
.reise-form label{display:block;font-size:.8rem;color:var(--g500);margin-bottom:4px;font-weight:600}
.reise-form input[type=text]{padding:11px 13px;border:1px solid #d6ded6;border-radius:8px;font-size:1rem;min-width:190px}
.reise-form .rf-range{min-width:230px}
.reise-form input[type=range]{width:100%}
.reise-form button{padding:12px 20px;border:0;border-radius:8px;background:var(--green-700);color:#fff;font-size:1rem;font-weight:600;cursor:pointer}
.reise-note{background:#fff8e6;border:1px solid #f0dca8;border-radius:8px;padding:11px 14px;margin:14px 0;font-size:.92rem;line-height:1.5}
.reise-meta{color:var(--g500);font-size:.9rem;margin:6px 0 18px}
.reise-list{list-style:none;padding:0;margin:0;border-left:2px solid #dfe8df;margin-left:10px}
.reise-item{position:relative;padding:14px 0 14px 22px}
.reise-item:before{content:"";position:absolute;left:-7px;top:22px;width:12px;height:12px;border-radius:50%;background:var(--green-700);border:2px solid #fff}
.reise-along{font-size:.8rem;color:var(--g500);text-transform:uppercase;letter-spacing:.04em}
.reise-name{font-size:1.06rem;font-weight:600;margin:2px 0 3px}
.reise-name a{color:inherit;text-decoration:none}
.reise-name a:hover{text-decoration:underline}
.reise-detour{font-size:.9rem;color:#3d6b3d}
.reise-cats{font-size:.82rem;color:var(--g500);margin-top:3px}
.reise-approx{margin-top:34px;padding-top:20px;border-top:1px solid #e6ece6}
.reise-approx h2{font-size:1.1rem;margin-bottom:4px}
.reise-approx-place{margin:16px 0 0}
.reise-approx-place h3{font-size:.95rem;margin:0 0 4px}
.reise-approx-place ul{margin:0;padding-left:18px;font-size:.94rem;line-height:1.7}
.reise-empty{background:#f6f8f6;border-radius:10px;padding:22px;margin:18px 0;line-height:1.6}
`;

/** What the search has to say about the way (services/route-corridor-service.ts), for the English page in the new look. */
function reiseInEnglish(r: Awaited<ReturnType<typeof corridorSearch>>, from: string, to: string): { reason: string; notes: string[] } {
  const unknown = (place: string) => REISE_EN.ukjentSted.replace("{sted}", () => place);
  const reason = r.failure === "no_routing_provider" ? REISE_EN.ingenRute : r.failure === "unknown_origin" ? unknown(from)
    : r.failure === "unknown_destination" ? unknown(to) : REISE_EN.ikkeSvar;
  const notes: string[] = [];
  if (r.ok && r.route && r.route.kind !== "road") notes.push(r.route.provider === CAPPED_STRAIGHT_LINE_PROVIDER ? REISE_EN.luftlinjeKvote : REISE_EN.luftlinje);
  if (r.ok && r.stops.length === 0 && r.approximate.length > 0) notes.push(REISE_EN.bareOmtrent);
  return { reason, notes };
}

router.get("/reise", async (req: Request, res: Response) => {
  const lang = req.lang;
  const en = lang === "en";
  const from = typeof req.query.from === "string" ? req.query.from.trim() : "";
  const to = typeof req.query.to === "string" ? req.query.to.trim() : "";
  const drinkOnly = req.query.drink === "true";
  const detourRaw = parseInt(String(req.query.detour || ""), 10);
  const detourKm = Number.isFinite(detourRaw) ? Math.min(100, Math.max(1, detourRaw)) : DEFAULT_MAX_DETOUR_KM;

  const title = from && to
    ? (en ? `Stops between ${from} and ${to} — ${getConfig().display_name}`
          : `Stopp mellom ${from} og ${to} — ${getConfig().display_name}`)
    : (en ? `Find farm shops along your route — ${getConfig().display_name}`
          : `Finn gårdsutsalg langs ruten — ${getConfig().display_name}`);
  const desc = en
    ? "Plan a Norwegian road trip around real local food. Enter where you are driving from and to, and we list farm shops, bakeries and drink producers along the way, in travel order."
    : "Planlegg kjøreturen rundt ekte lokalmat. Skriv hvor du kjører fra og til, så lister vi gårdsutsalg, bakerier og drikkeprodusenter langs veien — i reiserekkefølge.";

  const form = `
<form class="reise-form" method="GET" action="${localizedPath("/reise", lang)}">
  <div><label for="rf-from">${en ? "From" : "Fra"}</label>
    <input type="text" id="rf-from" name="from" value="${escapeHtml(from)}" placeholder="${en ? "e.g. Oslo" : "f.eks. Oslo"}" required></div>
  <div><label for="rf-to">${en ? "To" : "Til"}</label>
    <input type="text" id="rf-to" name="to" value="${escapeHtml(to)}" placeholder="${en ? "e.g. Trondheim" : "f.eks. Trondheim"}" required></div>
  <div class="rf-range"><label for="rf-detour">${en ? `Max detour: ${detourKm} km` : `Maks omvei: ${detourKm} km`}</label>
    <input type="range" id="rf-detour" name="detour" min="5" max="60" step="5" value="${detourKm}"
      oninput="document.querySelector('label[for=rf-detour]').textContent='${en ? "Max detour: " : "Maks omvei: "}'+this.value+' km'"></div>
  <div><label for="rf-drink">${en ? "Drink only" : "Bare drikke"}</label>
    <input type="checkbox" id="rf-drink" name="drink" value="true"${drinkOnly ? " checked" : ""} style="width:22px;height:22px"></div>
  <div><button type="submit">${en ? "Find stops" : "Finn stopp"}</button></div>
</form>`;

  const newLook = inNewLook(lang, isRfbSiderV2Enabled());
  const newLang = sideLang(lang);
  const look = newLook ? { extraCss: reiseV2Css(), preloads: nyeForsiderPreloads() } : { extraCss: REISE_CSS };
  const formValues = { from, to, detourKm, drinkOnly };

  // No query yet → the form and an honest description of what it does.
  if (!from || !to) {
    const intro = `
<section class="reise-hero"><div class="wrap">
  <h1>${en ? "What is along the way?" : "Hva ligger langs veien?"}</h1>
  <p class="lede">${escapeHtml(desc)}</p>
  ${form}
</div></section>
<section class="wrap">
  <div class="reise-empty">
    <p>${en
      ? "We measure each producer's distance from your actual driving route, and list them in the order you will pass them."
      : "Vi måler hver produsent mot den faktiske kjøreruten din, og lister dem i den rekkefølgen du passerer dem."}</p>
    <p>${en
      ? "We only quote a distance when we know a producer's street address. Producers we can only place to a town or municipality are listed separately, without a number — because a made-up number is worse than none."
      : "Vi oppgir bare avstand når vi kjenner produsentens gateadresse. Produsenter vi bare kan plassere til et sted eller en kommune, lister vi for seg — uten tall. Et oppdiktet tall er verre enn ingen."}</p>
  </div>
</section>`;
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.send(shell(title, desc, newLook ? renderReiseV2({ words: sideWords(newLang), heading: en ? "What is along the way?" : "Hva ligger langs veien?", lede: desc, form: formValues, stops: [], beforeHtml: /<div class="reise-empty">[\s\S]*?<\/div>/.exec(intro)![0] }) : intro, {
      canonical: `${BASE_URL}${localizedPath("/reise", lang)}`,
      pathForAlternate: "/reise",
      ...look,
      lang,
      robots: "noindex, follow",
    }));
    return;
  }

  let result;
  try {
    result = await corridorSearch({
      from, to,
      maxDetourKm: detourKm,
      drinkOnly,
      // RFB page, RFB catalogue. Cross-vertical routes are Fase 7 and need an
      // architecture decision; host isolation is not something this page bends.
      sources: ["rfb"],
      limit: 30,
      // A robot gets the page without a metered (Mapbox) route call.
      meteredRouting: isHumanInitiatedUA(String(req.headers["user-agent"] || "")),
    });
  } catch {
    res.status(500).send(en ? "Internal error" : "Intern feil");
    return;
  }

  // The new look in English says these in English, and leads to the English profiles.
  const said = newLook && en ? reiseInEnglish(result, from, to) : { reason: result.reason || "", notes: result.notes };
  const profileUrl = (url: string): string => (newLook && en ? url.replace(/^(https?:\/\/[^/]+)?\/produsent\//, (_, host = "") => `${host}/en/produsent/`) : url);
  let body: string;
  let parts: Pick<Parameters<typeof renderReiseV2>[0], "way" | "stops" | "beforeHtml" | "emptyHtml" | "afterHtml"> = { stops: [] };
  if (!result.ok) {
    body = `<div class="reise-empty"><p><strong>${escapeHtml(said.reason)}</strong></p></div>`;
    parts.beforeHtml = body;
  } else {
    const notes = said.notes.map((n) => `<div class="reise-note">${escapeHtml(n)}</div>`).join("");

    const meta = `<p class="reise-meta">${
      result.route && result.route.distanceKm != null
        ? escapeHtml(en
            ? `${Math.round(result.route.distanceKm)} km driving, about ${Math.round((result.route.durationMinutes || 0) / 60)} h.`
            : `${Math.round(result.route.distanceKm)} km kjøring, cirka ${Math.round((result.route.durationMinutes || 0) / 60)} timer.`)
        : ""
    } ${escapeHtml(en
      ? `${result.stops.length} stops within ${detourKm} km of the route.`
      : `${result.stops.length} stopp innenfor ${detourKm} km fra ruten.`)}</p>`;

    const stops: ListRow[] = [];
    const items = result.stops.map((s) => {
      // The detour line is the honest one: `label` comes from
      // formatRfbDistanceLabel, which refuses to print a km figure for
      // anything that is not an address-precision coordinate, and is null in
      // straight-line mode. Never write the number by hand here.
      const detour = s.detourKm != null
        ? escapeHtml(en
            ? `${s.detourKm.toFixed(1)} km from the route`
            : `${s.detourKm.toLocaleString("nb-NO", { minimumFractionDigits: 1, maximumFractionDigits: 1 })} km fra ruten`)
        : escapeHtml(en ? "along the route" : "langs ruten");
      if (newLook) stops.push({
        id: String(s.id), href: profileUrl(s.url), name: s.name, about: "", verified: false, whenHtml: escapeHtml(`${en ? "after" : "etter"} ${Math.round(s.alongKm)} km`),
        placeHtml: `${detour}${s.place ? " · " + escapeHtml(s.place) : ""}`, kinds: [...new Set<string>(s.categories.filter((c: unknown) => typeof c === "string" && c).map((c: string) => catLabel(c, newLang)))],
      });
      return `<li class="reise-item">
  <div class="reise-along">${escapeHtml(en ? `after ${Math.round(s.alongKm)} km` : `etter ${Math.round(s.alongKm)} km`)}</div>
  <div class="reise-name"><a href="${escapeHtml(s.url)}">${escapeHtml(s.name)}</a></div>
  <div class="reise-detour">${detour}${s.place ? " · " + escapeHtml(s.place) : ""}</div>
  ${s.categories.length ? `<div class="reise-cats">${escapeHtml(s.categories.map((c: string) => catLabel(c, lang)).join(", "))}</div>` : ""}
</li>`;
    }).join("");

    const approx = result.approximate.length === 0 ? "" : `
<section class="reise-approx">
  <h2>${en ? "Places along the route" : "Steder langs ruten"}</h2>
  <p class="reise-meta">${en
    ? "We know these producers are in these places, but not their exact address — so we will not tell you how far off your route they are."
    : "Vi vet at disse produsentene ligger på disse stedene, men ikke nøyaktig hvor — så vi sier ikke hvor langt fra ruten de er."}</p>
  ${result.approximate.map((g) => `<div class="reise-approx-place">
    <h3>${escapeHtml(g.place)}</h3>
    <ul>${g.items.map((i) => `<li><a href="${escapeHtml(profileUrl(i.url))}">${escapeHtml(i.name)}</a></li>`).join("")}</ul>
  </div>`).join("")}
</section>`;

    const empty = result.stops.length === 0 && result.approximate.length === 0
      ? `<div class="reise-empty"><p>${en
          ? "We found nothing along this route yet. Coverage is thinnest north of Trondheim — try Østlandet, Trøndelag or Sørlandet, or widen the detour."
          : "Vi fant ingenting langs denne ruten ennå. Dekningen er tynnest nord for Trondheim — prøv Østlandet, Trøndelag eller Sørlandet, eller øk omveien."}</p></div>`
      : "";

    const credit = mapboxAttribution(result.route?.provider, en ? "en" : "no");

    body = `${notes}${meta}${result.stops.length ? `<ul class="reise-list">${items}</ul>` : ""}${empty}${credit}${approx}`;
    const at = (p: { lat: number; lng: number }): [number, number] => [Number(p.lat.toFixed(3)), Number(p.lng.toFixed(3))];
    parts = { stops, beforeHtml: notes + meta, emptyHtml: empty, afterHtml: credit + approx, ...(result.from && result.to ? { way: [at(result.from), at(result.to)] } : {}) };
  }

  const content = `
<section class="reise-hero"><div class="wrap">
  <h1>${escapeHtml(en ? `${from} → ${to}` : `${from} → ${to}`)}</h1>
  ${form}
</div></section>
<section class="wrap">${body}</section>`;

  res.setHeader("Content-Type", "text/html; charset=utf-8");
  if (result.noStore) res.setHeader("Cache-Control", "no-store");
  res.send(shell(title, desc, newLook ? renderReiseV2({ words: sideWords(newLang), heading: `${from} → ${to}`, form: formValues, ...parts }) : content, {
    canonical: `${BASE_URL}${localizedPath("/reise", lang)}`,
    pathForAlternate: "/reise",
    ...look,
    lang,
    // See the header comment: unbounded from/to combinations are exactly the
    // scaled-template pattern Google penalises. Fase 8's hand-written corridor
    // pages are the indexable surface.
    robots: "noindex, follow",
  }));
});

// GET /guide-bli-funnet-av-ai, /guide-sju-opplysninger, /guide-reko-uten-nettside
// — the guides for producers («Produsentløftet» P5-4, A2A dev-request
// 2026-12-15-produsentloftet-p5-ai-flatene-svarer-produsenter). Behind
// PRODUSENTGUIDER_ENABLED: off (default) => next(), so the address is answered
// by router.get("/:city") below exactly as before the guides existed.
// Norwegian only: /en/<guide> redirects to the Norwegian address.
// Text: produsentguider-tekster.ts. Registered above router.get("/:city").
router.get(guidePaths("rfb"), (req: Request, res: Response, next: express.NextFunction) => {
  if (!isProdusentguiderEnabled()) return next();
  const guide = guideByPath("rfb", req.path);
  if (!guide) return next();
  if (req.lang === "en") return res.redirect(302, guide.path);
  const canonical = `${BASE_URL}${guide.path}`;
  res.send(shell(
    `${guide.title} | Rett fra Bonden`,
    guide.metaDescription,
    renderGuideContent(guide, { layout: "gma", aboutPage: isForProdusenterPageEnabled() }),
    {
      canonical,
      extraCss: GUIDE_MAT_AI_CSS + guideCss("gma"),
      lang: "no",
      pathForAlternate: guide.path,
      noEnglish: true,
      jsonLd: [guideFaqJsonLd(guide, canonical)],
    }
  ));
});

router.get("/guide-mat-ai", (req: Request, res: Response) => {
  const lang = req.lang;
  const en = lang === "en";
  const canonical = `${BASE_URL}${localizedPath("/guide-mat-ai", lang)}`;
  const teknologiHref = localizedPath("/teknologi", lang);
  const sokHref = localizedPath("/sok", lang);

  const content = en ? `
  <section class="gma-hero">
    <h1>Find Norwegian local food via AI/MCP</h1>
    <p>Ask Claude, ChatGPT, or any other MCP-compatible AI assistant to search Rett fra Bonden's registry of Norwegian local food producers — no browser tab needed.</p>
  </section>

  <section class="gma-sec">
    <h2>What is this?</h2>
    <p>Rett fra Bonden runs a remote <a href="${teknologiHref}">MCP (Model Context Protocol)</a> server at <code>https://rettfrabonden.com/mcp</code>. Once connected, your AI assistant can search, filter, and read our verified producer catalog directly — the same data that powers <a href="${sokHref}">the search page</a>, but callable as tools inside a conversation.</p>
    <p>This guide lists the exact tools the server exposes and how to phrase requests to your assistant. For the connection steps themselves (ChatGPT, Claude, or the <code>lokal-mcp</code> npm package), see <a href="${teknologiHref}#mcp-oppsett">the setup guide on /teknologi</a>.</p>

    <h2>The tools, exactly as registered</h2>
    <p class="gma-group-label">Search &amp; discovery</p>
    <div class="gma-tools">
      <div class="gma-tool"><code>lokal_search</code><p>Natural-language search by producer name, product, or location (e.g. "honey Trondheim"). Returns contact info and the listed products for specific matches, with a price where the producer has stated one.</p></div>
      <div class="gma-tool"><code>lokal_discover</code><p>Structured search filtered by category, tags, and geographic distance.</p></div>
      <div class="gma-tool"><code>lokal_geocode</code><p>Resolves a Norwegian place name (city, kommune, fylke) to lat/lng coordinates for use with <code>lokal_discover</code>'s distance filter.</p></div>
      <div class="gma-tool"><code>lokal_stats</code><p>Platform statistics — total producers and cities covered.</p></div>
    </div>
    <p class="gma-group-label">Producer detail</p>
    <div class="gma-tools">
      <div class="gma-tool"><code>lokal_info</code><p>A single producer's listed products, with a price where the producer has stated one, plus contact details, opening hours, and delivery options.</p></div>
    </div>
    <p class="gma-group-label">Markets, venues &amp; certifications</p>
    <div class="gma-tools">
      <div class="gma-tool"><code>lokal_list_umbrellas</code><p>All umbrella organizations — market networks (Bondens marked, REKO), venues (Mathallen) and industry orgs (Hanen).</p></div>
      <div class="gma-tool"><code>lokal_get_umbrella_members</code><p>Producers that belong to a given umbrella — e.g. everyone selling at a named market, or every Mathallen tenant. Debio approval is not an umbrella: it comes from Debio's public register and shows on the producer's profile.</p></div>
      <div class="gma-tool"><code>lokal_get_producer_affiliations</code><p>Which umbrellas a specific producer belongs to (which markets they sell at, which certifications they hold).</p></div>
      <div class="gma-tool"><code>lokal_bm_next_markets</code><p>Upcoming Bondens marked market days for a region or venue, refreshed daily.</p></div>
    </div>
    <p class="gma-group-label">Shopping cart (pickup${isPaymentsEnabled() ? "" : ", no online payment"})</p>
    <div class="gma-tools">
      <div class="gma-tool"><code>lokal_cart_create</code> · <code>lokal_cart_add_item</code> · <code>lokal_cart_view</code> · <code>lokal_cart_submit</code> · <code>lokal_order_status</code><p>Build a shopping list from listed products, submit it as a pickup order per producer, and check order status. ${isPaymentsEnabled() ? "Producers that take prepayment send a Stripe payment link you approve yourself; everyone else is paid directly on pickup." : "No payment happens in the AI flow — you pay the producer directly on pickup."}</p></div>
    </div>

    <h2>Try asking your assistant</h2>
    <div class="gma-examples">
      <ul>
        <li>"Find vegetables near Bergen"</li>
        <li>"What does Bjørndal Gård sell, and how much does it cost?"</li>
        <li>"Which farmers sell at Bondens marked in Oslo, and when is the next market day?"</li>
        <li>"Where can I buy honey near Trondheim?"</li>
        <li>"Add two jars of honey from that producer to my cart"</li>
      </ul>
    </div>

    <h2>Get started</h2>
    <p>Full connection steps for ChatGPT, Claude, and other MCP clients live on our technology page — we keep setup instructions in one place so they stay current.</p>
    <p>Using Claude? <a href="${escapeHtml(RFB_CLAUDE_CONNECTOR_URL)}" target="_blank" rel="noopener">Use in Claude</a> opens Rett fra Bonden in Claude's connector directory.</p>
    <p><a class="gma-cta" href="${teknologiHref}#mcp-oppsett">Set up MCP on /teknologi →</a></p>
  </section>

  <section class="gma-sec">
    <h2>Frequently asked questions</h2>
    <div class="gma-faq">
      ${buildMcpGuideFaqJsonLd(lang, canonical).mainEntity.map((qa: any) =>
        `<div class="gma-faq-item"><h3>${escapeHtml(qa.name)}</h3><p>${escapeHtml(qa.acceptedAnswer.text)}</p></div>`
      ).join("")}
    </div>
  </section>` : `
  <section class="gma-hero">
    <h1>Finn norsk lokalmat via AI/MCP</h1>
    <p>Be Claude, ChatGPT, eller en annen MCP-kompatibel AI-assistent om å søke i Rett fra Bondens register over norske matprodusenter — uten å åpne en nettleser.</p>
  </section>

  <section class="gma-sec">
    <h2>Hva er dette?</h2>
    <p>Rett fra Bonden kjører en ekstern <a href="${teknologiHref}">MCP (Model Context Protocol)</a>-server på <code>https://rettfrabonden.com/mcp</code>. Når AI-assistenten din er koblet til, kan den søke, filtrere og lese vårt verifiserte produsentregister direkte — samme data som driver <a href="${sokHref}">søkesiden</a>, men tilgjengelig som verktøy i en samtale.</p>
    <p>Denne guiden lister verktøyene serveren eksponerer, og hvordan du kan formulere forespørsler til assistenten din. For selve tilkoblingsstegene (ChatGPT, Claude eller npm-pakken <code>lokal-mcp</code>), se <a href="${teknologiHref}#mcp-oppsett">oppsettsguiden på /teknologi</a>.</p>

    <h2>Verktøyene, slik de faktisk er registrert</h2>
    <p class="gma-group-label">Søk og oppdagelse</p>
    <div class="gma-tools">
      <div class="gma-tool"><code>lokal_search</code><p>Naturlig-språk-søk etter produsentnavn, produkt eller sted (f.eks. «honning Trondheim»). Returnerer kontaktinfo og produktene for spesifikke treff, med pris der produsenten har oppgitt den.</p></div>
      <div class="gma-tool"><code>lokal_discover</code><p>Strukturert søk filtrert på kategori, tags og geografisk avstand.</p></div>
      <div class="gma-tool"><code>lokal_geocode</code><p>Slår opp et norsk stedsnavn (by, kommune, fylke) som lat/lng-koordinater for bruk med avstandsfilteret i <code>lokal_discover</code>.</p></div>
      <div class="gma-tool"><code>lokal_stats</code><p>Plattformstatistikk — totalt antall produsenter og byer dekket.</p></div>
    </div>
    <p class="gma-group-label">Produsentdetaljer</p>
    <div class="gma-tools">
      <div class="gma-tool"><code>lokal_info</code><p>Én produsents produkter, med pris der produsenten har oppgitt den, og kontaktdetaljer, åpningstider og leveringsalternativer.</p></div>
    </div>
    <p class="gma-group-label">Markeder, salgssteder og sertifiseringer</p>
    <div class="gma-tools">
      <div class="gma-tool"><code>lokal_list_umbrellas</code><p>Alle paraplyorganisasjoner — marked-nettverk (Bondens marked, REKO), salgssteder (Mathallen) og bransjeorganisasjoner (Hanen).</p></div>
      <div class="gma-tool"><code>lokal_get_umbrella_members</code><p>Produsenter som tilhører en gitt paraply — f.eks. alle som selger på et navngitt marked, eller alle leietakerne i Mathallen. Debio-godkjenning er ikke en paraply: den hentes fra Debios offentlige register og vises på produsentens profil.</p></div>
      <div class="gma-tool"><code>lokal_get_producer_affiliations</code><p>Hvilke paraplyer en spesifikk produsent tilhører (hvilke markeder de selger på, hvilke sertifiseringer de har).</p></div>
      <div class="gma-tool"><code>lokal_bm_next_markets</code><p>Kommende Bondens marked-dager for en region eller et salgssted, oppdatert daglig.</p></div>
    </div>
    <p class="gma-group-label">Handlekurv (henting${isPaymentsEnabled() ? "" : ", ingen nettbetaling"})</p>
    <div class="gma-tools">
      <div class="gma-tool"><code>lokal_cart_create</code> · <code>lokal_cart_add_item</code> · <code>lokal_cart_view</code> · <code>lokal_cart_submit</code> · <code>lokal_order_status</code><p>Bygg en handleliste fra produktene, send den som en henteordre per produsent, og sjekk ordrestatus. ${isPaymentsEnabled() ? "Produsenter som tar imot forhåndsbetaling, sender en betalingslenke fra Stripe som du godkjenner selv. Alle andre betaler du direkte ved henting." : "Det skjer ingen betaling i AI-flyten — du betaler produsenten direkte ved henting."}</p></div>
    </div>

    <h2>Prøv å spørre assistenten din</h2>
    <div class="gma-examples">
      <ul>
        <li>«Finn grønnsaker nær Bergen»</li>
        <li>«Hva selger Bjørndal Gård, og hva koster det?»</li>
        <li>«Hvilke bønder selger på Bondens marked i Oslo, og når er neste markedsdag?»</li>
        <li>«Hvor kan jeg kjøpe honning nær Trondheim?»</li>
        <li>«Legg to glass honning fra den produsenten i handlekurven min»</li>
      </ul>
    </div>

    <h2>Kom i gang</h2>
    <p>Fullstendige tilkoblingssteg for ChatGPT, Claude og andre MCP-klienter finner du på teknologisiden vår — vi holder oppsettsinstruksjonene ett sted slik at de alltid er oppdaterte.</p>
    <p>Bruker du Claude? <a href="${escapeHtml(RFB_CLAUDE_CONNECTOR_URL)}" target="_blank" rel="noopener">Bruk i Claude</a> åpner Rett fra Bonden i Claudes katalog.</p>
    <p><a class="gma-cta" href="${teknologiHref}#mcp-oppsett">Sett opp MCP på /teknologi →</a></p>
  </section>

  <section class="gma-sec">
    <h2>Ofte stilte spørsmål</h2>
    <div class="gma-faq">
      ${buildMcpGuideFaqJsonLd(lang, canonical).mainEntity.map((qa: any) =>
        `<div class="gma-faq-item"><h3>${escapeHtml(qa.name)}</h3><p>${escapeHtml(qa.acceptedAnswer.text)}</p></div>`
      ).join("")}
    </div>
  </section>`;

  const description = en
    ? "How to use Claude, ChatGPT, and other AI assistants with the lokal MCP server to find Norwegian local food producers — every tool explained."
    : "Slik bruker du Claude, ChatGPT og andre AI-assistenter med lokal MCP-serveren for å finne norske matprodusenter — alle verktøyene forklart.";

  res.send(shell(
    en ? "Find Norwegian local food via AI/MCP | Rett fra Bonden" : "Finn norsk lokalmat via AI/MCP | Rett fra Bonden",
    description,
    content,
    {
      canonical,
      extraCss: GUIDE_MAT_AI_CSS,
      lang,
      pathForAlternate: "/guide-mat-ai",
      jsonLd: [buildMcpGuideFaqJsonLd(lang, canonical)],
    }
  ));
});


// ═══════════════════════════════════════════════════════════════
// GET /personvern — Privacy policy (GDPR-compliant, factual)
// ═══════════════════════════════════════════════════════════════

const PERSONVERN_CSS = `
  .pv-hero { background: linear-gradient(135deg, #f8f9fa 0%, #f0f4f3 100%); padding: 64px 24px 48px; text-align: center; }
  .pv-hero h1 { font-size: 2.2rem; font-weight: 800; color: var(--charcoal); letter-spacing: -1px; margin-bottom: 12px; }
  .pv-hero p { font-size: 1.05rem; color: var(--g500); max-width: 600px; margin: 0 auto; line-height: 1.7; }
  .pv-sec { max-width: 760px; margin: 0 auto; padding: 48px 24px; }
  .pv-sec h2 { font-size: 1.4rem; font-weight: 800; color: var(--charcoal); margin-top: 36px; margin-bottom: 12px; }
  .pv-sec h3 { font-size: 1.1rem; font-weight: 700; color: var(--charcoal); margin-top: 24px; margin-bottom: 8px; }
  .pv-sec p { font-size: 0.95rem; color: var(--g700); line-height: 1.8; margin-bottom: 12px; }
  .pv-sec ul { margin: 8px 0 16px 20px; }
  .pv-sec li { font-size: 0.95rem; color: var(--g700); line-height: 1.7; margin-bottom: 4px; }
  .pv-table { width: 100%; border-collapse: collapse; margin: 16px 0 24px; font-size: 0.9rem; }
  .pv-table th { text-align: left; padding: 10px 12px; background: var(--green-50); border-bottom: 2px solid var(--g200); font-weight: 700; color: var(--charcoal); }
  .pv-table td { padding: 10px 12px; border-bottom: 1px solid var(--g100); color: var(--g700); }
  .pv-updated { font-size: 0.85rem; color: var(--g400); margin-top: 48px; padding-top: 16px; border-top: 1px solid var(--g100); }
  .pv-form { border: 1px solid var(--g200); border-radius: 8px; padding: 12px 16px; margin: 12px 0 24px; background: var(--green-50); }
  .pv-form p { margin: 6px 0; }
  @media (max-width: 768px) {
    .pv-hero h1 { font-size: 1.6rem; }
    .pv-table { font-size: 0.8rem; }
    .pv-table th, .pv-table td { padding: 8px 6px; }
  }
`;

router.get("/personvern", (req: Request, res: Response) => {
  const lang = req.lang;
  const brand = `<span translate="no">${getConfig().display_name}</span>`;
  const en = lang === "en";
  // Prepayment (prerequisite 7): Stripe as a recipient, only while the
  // payment lifecycle is on — otherwise the page is exactly as before.
  const pp = isPaymentsLifecycleActive() ? renderPrepaymentPrivacy(lang) : null;
  const rc = isBuyerReceiptsEnabled();
  // «Veien dit» on the Norwegian profiles: Mapbox as a recipient, only while it is on.
  const veien = isVeienDitEnabled("rfb");
  // OWNER_SESSION_SLIDING_ENABLED (dev-request 2026-11-09-rfb-eierokt-fornyes-
  // ved-bruk): the sign-in cookie sentence in Daniel's approved wording
  // (2026-11-09), numbers from the same settings as the session code. Off →
  // the sentence exactly as before.
  const sliding = isOwnerSessionSlidingEnabled();
  const loginCookieEn = sliding
    ? `a sign-in session cookie for sellers who verify a magic link (httpOnly, expires after ${ownerSessionIdleDays()} days without use and after ${ownerSessionMaxDays()} days at the latest) or a farm-shop ownership claim (httpOnly, expires after 7 days)`
    : `a sign-in session cookie for sellers who verify a magic link or a farm-shop ownership claim (httpOnly, expires after 7 days)`;
  const loginCookieNb = sliding
    ? `en innloggings-cookie for selgere som verifiserer en magisk lenke (httpOnly, utløper etter ${ownerSessionIdleDays()} dager uten bruk og senest etter ${ownerSessionMaxDays()} dager) eller et gårdssalg-eierskapskrav (httpOnly, utløper etter 7 dager)`
    : `en innloggings-cookie for selgere som verifiserer en magisk lenke eller et gårdssalg-eierskapskrav (httpOnly, utløper etter 7 dager)`;
  // The nightly job deletes the buyers' contact details only while CART_CONTACT_SWEEP_LIVE is on
  // (services/cart-contact-sweep.ts), so the page promises it only then. It does not reach the send log.
  const buyerSweep = isCartContactSweepLive();
  const content = en ? `
  <section class="pv-hero">
    <h1>Privacy</h1>
    <p>How ${brand} handles data \u2014 honestly, without filler.</p>
  </section>

  <section class="pv-sec">
    <h2>Who we are</h2>
    <p>${brand} is an open catalogue of local food producers in Norway, available at rettfrabonden.com. ${companyControllerSentenceHtml("en", { siteName: getConfig().display_name, siteEmail: `kontakt@${getConfig().domain}` })}</p>

    <h2>What we collect</h2>
    <p>We collect different types of data depending on how you use the service. Here is the full overview:</p>

    <h3>Website visitors (everyone)</h3>
    <p>When you visit rettfrabonden.com we register:</p>
    <ul>
      <li>Which page you visit (URL path)</li>
      <li>Referrer URL (where you came from)</li>
      <li>A pseudonymised, salted hash of your IP address (SHA-256, truncated \u2014 we do not store your full IP address) and a separate hash of your browser type</li>
      <li>For human visitors, a coarse device category (mobile / tablet / desktop) \u2014 in this log never your full, raw browser string. Automated tools and crawlers (e.g. GPTBot, Googlebot) are instead identified by their own self-declared, non-personal client name, so we can see which bots and AI crawlers visit the site</li>
      <li>Timestamp of the visit</li>
      <li>A classification of the client (human, AI assistant, search engine or other bot), derived from the browser string when the visit was recorded</li>
      <li>The marker on the link you arrived from (<code>utm_source</code>, <code>utm_medium</code>, <code>utm_campaign</code>), if it has one</li>
    </ul>
    <h3>Visits from AI answers and contact clicks</h3>
    <p>Links to producer pages that we give AI assistants such as ChatGPT and Claude carry a marker (for example <code>utm_source=claude&amp;utm_campaign=ai_search</code>). The marker only says which AI service the link was given to — it contains nothing about you. Together with the referrer it lets us count visits that came from an AI answer. These visits are summed per day, page and AI service, without the IP hash or any other link to the visitor, and the totals are shown on the producer pages.</p>
    <p>When you click a contact button on a producer page (email, phone, website or social media), we count the click: which producer, which button, the time, which source the visit came from (for example an AI answer) and the visit ID. The visit ID contains the same salted, truncated hash of your IP address as the page visits (never the full IP address). Unlike the page visits, contact clicks are not deleted automatically today. Producers see the number of clicks in their dashboard.</p>
    <p>We use only a small number of essential cookies: ${loginCookieEn}, and one or two cookies that remember your language choice — a cookie set when you use the language switcher (expires after 1 year), and a session-only cookie the server may set when you follow a language-specific link (cleared when you close your browser). We set no third-party analytics, advertising or tracking cookies such as Google Analytics — all analysis happens in our own database.</p>
    <p>Your browser also remembers some choices for you: the language, your shopping list and whether you have stopped the motion on the page. If you are a producer, it also remembers your sign-in and a claim to a profile that you have started. All of this stays in your browser until you delete it. Where you came from, for example an AI answer, it remembers until you close the tab.</p>

    <h3>Search and AI queries</h3>
    <p>When you search for producers \u2014 via the website, ChatGPT, Claude MCP or the API \u2014 we store:</p>
    <ul>
      <li>The text you searched for</li>
      <li>Selected category and city</li>
      <li>Number of results returned</li>
      <li>Which channel was used (the website, API, MCP, A2A)</li>
      <li>Pseudonymised IP hash and the same classification of the client as for page visits (so that searches by robots can be kept out of the figures)</li>
    </ul>
    <p>We store this to understand which searches give good results and to improve the service.</p>
    <p><strong>Searches can be shown openly:</strong> Searches from the search page and from AI assistants can be shown openly on the website, for example on the “Samtaler” (conversations) page. It shows the search text, the time, a producer that matched and which AI assistant asked when we recognise it, but not who you are. We hide email addresses and phone numbers that we recognise.</p>
    <p><strong>Place names:</strong> When you search, our server may look up words from your search with the Norwegian Mapping Authority (<span translate="no">Kartverket</span>) to find out whether they are a place. The authority is not told who searched.</p>
    <p><strong>Your location:</strong> The website uses your location only if you say yes when your browser asks. We then find producers near you. We do not store the location. On the search page it is part of the page address, so if you share the link, you also share roughly where you are. If you ask through an AI assistant, the assistant decides whether it sends us a place or a location.</p>

    <h3>MCP/A2A tool calls</h3>
    <p>When an AI tool (e.g. ChatGPT or Claude) calls one of our MCP or A2A tools, we log — separately from the search log above, per call — which tool was used, which protocol (MCP/A2A), response time, and the caller's full browser/client string (User-Agent) — this is stored as-is, NOT hashed, unlike the page-visit hash above, so we can tell which AI clients actually use the service. We also store a salted IP hash (see “Security” below). This log is deleted automatically after 60 days (see “How long we keep data”).</p>
    <p>When you use ${brand} via ChatGPT or Claude, your request passes through that provider's own infrastructure (run by OpenAI or Anthropic respectively) before it ever reaches our server — we have no control over or visibility into how they handle your data before the call reaches us.</p>
    <p>The <code>lokal_geocode</code> tool (place name → coordinates) forwards your search text to the Norwegian Mapping Authority's public geocoding API (Kartverket, ws.geonorge.no) to look it up.</p>
    <p><strong>API key (optional):</strong> If you get a free API key, we store a hash of the key and the name and email address you may give. We also count calls per day for each tool or web address the key is used on.</p>

    <h3>Producer profiles we create</h3>
    <p>Most profiles in the catalogue were created by us, without the producer signing up. They are built from information that is already public, including from the Brønnøysund Register Centre, Debio, Google Places, directories of local food and farm shops, web searches and the producer's own website or official Facebook page (see <a href="${localizedPath("/proveniens", lang)}" style="color:var(--green-700);">how we verify our data</a>). For each profile we store, among other things:</p>
    <ul>
      <li>The name of the farm or business, organisation number and address</li>
      <li>Phone, email and website published for the business</li>
      <li>Products, sales channels, opening hours and a short description</li>
      <li>Which source each field came from, and when it was last checked</li>
    </ul>
    <p>If the producer is a sole proprietorship, some of this can also be personal data about the owner, for example when the business carries the owner's name or address. The profile is public and can be fetched by AI assistants and other services (see “Who receives the data”).</p>
    <p>We may email the public email address on the profile to say that the profile exists and how it can be confirmed or corrected. If you reply “fjern” (remove) to that email, we delete the profile. The emails we have sent you and your replies (email address, name and content) are kept in our customer-service system and in a send log. They are not deleted automatically when the profile is removed, but you can ask us to delete them too. Translated versions of the profile text (English and Swedish) are deleted together with the profile. When a profile is removed on request, we keep some identifiers on a do-not-re-add list — for example website domain, email address and name — so the profile is not created again, and a log entry that the profile was deleted.</p>

    <p><strong>Messages through the contact form on a profile:</strong> When you send a message through the form on a producer's profile, we forward your name, your email address and the message to the producer's email address via Resend (USA). We do not store the message itself. We keep a technical log without names, email addresses or message text. The basis is our legitimate interest in passing on the enquiry you ask us to send.</p>

    <h3>Forms you send to us</h3>
    <ul>
      <li><strong>Our contact form:</strong> the name, email address, subject and message you write on the contact page. We store them in our customer-service system and get a copy by email, so that we can answer you.</li>
      <li><strong>Tips about a producer:</strong> the name and the place you write. We store nothing about you together with the tip.</li>
      <li><strong>When you ask us to create a profile:</strong> the name of the farm or business, the place, the link or phone number you give, and your email address. We use the email address to answer you and to check whether the request has been sent before or is blocked, and delete it from the request when the request has been dealt with. The name, the place and the link or phone number stay. If we have answered you by email, the address can still be in the send log.</li>
    </ul>

    <h3>Sellers who register (claim)</h3>
    <p>When you register as a ${getConfig().domain_dictionary.entity} to manage your profile, we collect:</p>
    <ul>
      <li>Name, email address and optionally phone number</li>
      <li>A 6-digit verification code sent to your email</li>
      <li>Claim token (cryptographic key for sign-in, expires after 30 days)</li>
    </ul>
    <p>After verification you can yourself add and edit: address, opening hours, products, certifications, description and contact info. Everything you add is visible on your public profile page.</p>

    <h3>Sign-in</h3>
    <p>We do not use passwords. You sign in with a link we send to your email. The link to the seller page, and the link you get when an ownership claim is approved, work for 15 minutes and can be used once. The link to the owner page works for 7 days. Once you have used it, it works for as long as the sign-in lasts, so do not pass it on. We do not store passwords because we do not have any.</p>

    <h3>AI at Anthropic</h3>
    <p>We use AI services from <span translate="no">Anthropic</span> (Claude) to find and check public information about producers — for example whether a website or a register match belongs to the right business — to write short producer descriptions from the producer's own web pages, and to translate profile text into English and Swedish. Claude also helps us read and answer emails and forms sent to us. Profile data, text from public web pages and the content of emails and forms can then be processed by <span translate="no">Anthropic</span> in the USA. <span translate="no">Anthropic</span> has two roles in this work, explained under “Who receives the data”. An AI assessment on its own never counts as confirmation of a field.</p>

    <h3>Conversations between agents</h3>
    <p>${brand} supports the A2A protocol (agent-to-agent). When an AI agent contacts a producer agent, the conversation text, status and any transaction info are stored in the database.</p>

    <h3>Shopping cart, orders and buyer token</h3>
    <p>When you create a shopping cart (via the website or the MCP tools <code>lokal_cart_create</code> etc.) we store the cart's contents (chosen products and producers) and a capability token (buyer_ref) needed to manage it further — a cart is valid for 7 days. ${buyerSweep ? "If you provide contact details when ordering (name, email, phone, delivery note), that is kept until the order is finally resolved (completed/declined/cancelled), then deleted automatically 30 days after that (or 30 days after submission if no real order was created)." : "If you provide contact details when ordering (name, email, phone, delivery note), we store them with the order. They are not deleted automatically today, but you can ask us to delete them."} Your contact details are passed to a producer only if you agree to share them when you submit the order; otherwise no producer sees them. ${pp ? "We never charge a card ourselves: producers that take prepayment are paid through Stripe (see «Prepayment with Stripe» below), and there the producer also sees the email address you enter at Stripe." : "Orders carry no payment — we never charge a card."}${rc ? " When a producer confirms, declines or cancels your order, we email you a receipt at the address you gave." : ""} An order is sent by email only to producers who have verified their listing and opted in to receiving orders through the platform; for any other producer in the cart you get their public contact details and get in touch yourself.</p>
${pp ? pp.section : ""}

    <h2>What we do not collect</h2>
    <ul>
      <li>We use only essential cookies (seller sign-in session, language choice) — never advertising or tracking cookies</li>
      <li>We have no third-party tracking (no Google Analytics, Facebook Pixel, etc.)</li>
      <li>We do not store full IP addresses \u2014 only a truncated hash</li>
      <li>We do not store passwords (passwordless sign-in)</li>
      <li>${pp ? pp.notCollected : "We do not collect payment information"}</li>
      <li>We never sell data to third parties</li>
    </ul>

    <h2>Who receives the data</h2>
    <ul>
      <li><strong>Everyone who uses the service.</strong> Producer profiles are public. They are shown on the website and can be fetched by AI assistants and other services via MCP, A2A and the API, for example ChatGPT and Claude. What those services do with the data afterwards is governed by their own terms.</li>
      <li><strong>Producers you order from.</strong> Your contact details in an order go only to producers you have agreed to share them with (see “Shopping cart, orders and buyer token”).</li>
      <li><strong>Providers we use:</strong> <span translate="no">Fly.io</span> (server hosting), <span translate="no">Tigris</span> (database backups, provided via <span translate="no">Fly.io</span>), <span translate="no">Anthropic</span> (AI checks, descriptions, translation, and handling of emails and forms), <span translate="no">Resend</span> (sending and receiving email), <span translate="no">Google</span> (Gmail, where emails to us are read) and <span translate="no">Brave Search</span> (web search for the producer's website; the query contains the name and place of the business).</li>
      <li><strong>Anthropic in two roles.</strong> AI checks and short descriptions on our server go through the API of <span translate="no">Anthropic</span>. <span translate="no">Anthropic</span> then processes the data on our behalf, as a data processor. When we work in Claude ourselves to check and translate profiles and to read and answer enquiries, profile data and the content of emails and forms can go to <span translate="no">Anthropic Ireland, Limited</span>, which is an independent data controller for what it receives and may transfer it on to the USA. The basis for sharing the data is our legitimate interest in correct profiles and in being able to answer enquiries.</li>
      <li><strong>Cloudflare (Turnstile)</strong> checks that the contact form, the tip form or the form for asking us to create a profile is not being used by a robot. When you open a page with one of these forms, the script is loaded from Cloudflare, which can then process your IP address and information about your browser.</li>
      <li><strong><span translate="no">Kartverket</span></strong> receives words from the search when we look for a place, and the search text when the <code>lokal_geocode</code> tool is used.</li>
      <li><strong><span translate="no">Kartverket</span> and <span translate="no">Mapbox</span>.</strong> When you search along a route, <span translate="no">Kartverket</span> (the Norwegian Mapping Authority) may get the place names you type, and <span translate="no">Mapbox</span> (USA) gets the coordinates of the places to work out the driving route. The search goes from our server, so they do not get your IP address.</li>
    </ul>

    <h2>Legal basis</h2>
    <p>We process personal data based on:</p>
    <table class="pv-table">
      <thead><tr><th>Data type</th><th>Basis</th><th>Explanation</th></tr></thead>
      <tbody>
        <tr><td>Analytics (page visits, searches)</td><td>Legitimate interest</td><td>To improve the service. IP addresses are stored only as a salted hash (pseudonymised).</td></tr>
        <tr><td>Producer profiles from public sources</td><td>Legitimate interest</td><td>To give consumers and AI assistants an up-to-date overview of local food producers. The profile is built from information that is already public, and you can object at any time (see “Your rights”).</td></tr>
        <tr><td>Emails to producers about their profile</td><td>Legitimate interest</td><td>To say that the profile exists, and to make it possible to confirm, correct or remove it.</td></tr>
        <tr><td>Emails and forms you send us, and our replies</td><td>Legitimate interest</td><td>To read, answer and follow up your enquiry.</td></tr>
        <tr><td>AI at Anthropic</td><td>Legitimate interest</td><td>Correct information about the right business, short descriptions from the producer's own web pages, profiles in more than one language, and answers to enquiries.</td></tr>
        <tr><td>Backups</td><td>Legitimate interest</td><td>To be able to restore the service after an error or data loss.</td></tr>
        <tr><td>Robot check on the forms</td><td>Legitimate interest</td><td>To prevent spam and misuse of the forms.</td></tr>
        <tr><td>Do-not-re-add list after removal</td><td>Legitimate interest</td><td>To respect your wish not to be added again.</td></tr>
        <tr><td>Seller registration</td><td>Consent</td><td>You actively provide data when you register. You can withdraw consent.</td></tr>
        <tr><td>Information you add to your profile yourself</td><td>Consent</td><td>You choose what to add, and you can remove it. Everything is visible on your profile page.</td></tr>
        <tr><td>API keys</td><td>Consent</td><td>The key is optional, and you choose yourself whether to give a name and email address.</td></tr>
        <tr><td>Pickup orders</td><td>Contract</td><td>To pass your order on to the producer you order from.</td></tr>
${pp ? `        ${pp.legalBasisRow}\n` : ""}      </tbody>
    </table>

    <h2>Where data is stored</h2>
    <p>The database is on a server hosted by <span translate="no">Fly.io</span> in the <span translate="no">Stockholm</span> region (ARN). <span translate="no">Fly.io</span> is a US company. Data can also be processed outside the EU/EEA in these cases:</p>
    <ul>
      <li>Database backups are stored with the storage service <span translate="no">Tigris</span>, provided via <span translate="no">Fly.io</span>. <span translate="no">Tigris</span> is a US company</li>
      <li>AI checks, descriptions, translation and handling of emails and forms take place at <span translate="no">Anthropic</span> (USA)</li>
      <li>Web searches for the producer's website go through <span translate="no">Brave Search</span> (USA)</li>
      <li>Driving routes are worked out at <span translate="no">Mapbox</span> (USA) when you search along a route</li>
      <li>The robot check on the forms is provided by <span translate="no">Cloudflare</span>, which is a US company</li>
      <li>Email is sent and received via <span translate="no">Resend</span> (USA) — verification codes, magic links, orders and emails to producers — and emails to us are read in <span translate="no">Gmail</span> (<span translate="no">Google</span>, USA)</li>${pp ? `
      ${pp.transfer}` : ""}
    </ul>
    <p>The source code is open and available on <a href="https://github.com/slookisen/lokal" style="color:var(--green-700);">GitHub</a>.</p>

    <h2>How long we keep data</h2>
    <table class="pv-table">
      <thead><tr><th>Data type</th><th>Retention</th></tr></thead>
      <tbody>
        <tr><td>Page-visit analytics</td><td>Individual page visits (with the pseudonymised IP hash) are deleted automatically after 60 days. Before deletion they are summed into figures per day, week and month (number of page views, visits and unique visitors, per page, source and type of client), with no IP hash or other link to the visitor, and those figures are kept.</td></tr>
        <tr><td>Search logs</td><td>Individual searches (with the pseudonymised IP hash) are deleted automatically after 60 days. Before deletion they are summed into figures per day, week and month per search text and per channel, without any link to who searched, and those figures are kept.</td></tr>
        <tr><td>Searches that can be shown openly</td><td>The search text, the time and the producers that matched, in “Samtaler” (conversations) and in the log behind it. We also store a pseudonymised IP hash and the full browser string, which shows the browser and the type of device, but do not show them. Not deleted automatically today.</td></tr>
        <tr><td>Visits from AI answers</td><td>Kept only as daily totals per page and AI service, with no IP hash or other link to the visitor. Not deleted automatically today.</td></tr>
        <tr><td>Contact clicks</td><td>Stored with the visit ID (which contains the salted IP hash). Not deleted automatically today.</td></tr>
        <tr><td>Claims to take over a profile, and verification codes</td><td>The code works for 24 hours. The name, email address and phone number you gave are not deleted automatically today, not even when the claim is rejected or expires. We delete them on request.</td></tr>
        <tr><td>Sign-in links</td><td>Expire after 15 minutes (the seller page and approved ownership claims) or 7 days (the owner page). Links that expired more than 1 hour ago are deleted the next time someone signs in on the seller page.</td></tr>
        <tr><td>Claim token (sign-in)</td><td>Expires after 30 days. Renewed at next sign-in.</td></tr>
        <tr><td>Producer profile</td><td>For as long as the profile is relevant to the catalogue. Profiles of businesses that have closed down or were registered by mistake are hidden, but stay in the database. If you ask us to remove the profile, we delete it; translated versions of the profile text are deleted with it.</td></tr>
        <tr><td>API keys</td><td>The name and email address you may have given are not deleted automatically today. You can delete them yourself with <code>POST /api/keys/erase</code>, or ask us to. The hash of the key and the count of calls stay.</td></tr>
        <tr><td>MCP/A2A tool-call log</td><td>Deleted automatically after 60 days, in the same daily pass as page visits and searches. From this log we keep only the number of searches per day, week and month per channel (MCP or A2A), with no client string, IP hash or other link to the caller.</td></tr>
        <tr><td>Shopping cart (no contact details yet)</td><td>Valid 7 days, then rejected on use. The contents of carts and orders (products, producers, pickup time and status) are not deleted automatically today.</td></tr>
        <tr><td>Buyer contact details (name/email/phone/note)</td><td>${buyerSweep ? "Deleted automatically 30 days after the order is finally resolved (completed/declined/cancelled), or 30 days after submission if no order was created. If we have emailed you about the order, your address can still be in our send log, which is not deleted automatically today." : "Not deleted automatically today. We delete it on request."}</td></tr>
        <tr><td>Database backups</td><td>Daily copies at <span translate="no">Tigris</span> are kept for 7 days, and one copy per week for 4 more weeks. Before larger changes we also sometimes take a manual copy on the server; the ten newest are kept, and never longer than 30 days. Deleted information can therefore remain in a backup for a while after it is deleted.</td></tr>
        <tr><td>Email correspondence, contact-form messages and send log</td><td>No automatic deletion today. We delete it on request.</td></tr>
        <tr><td>Tips about producers and requests to create a profile</td><td>Your email address is deleted from the request when the request has been dealt with. The name, the place and the link or phone number stay and are not deleted automatically today. We delete them on request.</td></tr>
        <tr><td>Do-not-re-add list</td><td>For as long as the service exists, so a removed profile is not created again.</td></tr>
      </tbody>
    </table>

    <h2>Your rights</h2>
    <p>Under the Norwegian Personal Data Act and the GDPR you have the right to:</p>
    <ul>
      <li><strong>Request access</strong> \u2014 we can tell you what we have stored about you</li>
      <li><strong>Correct errors</strong> \u2014 sellers can update their profile directly via the dashboard, and anyone else can contact us</li>
      <li><strong>Delete data</strong> \u2014 contact us, or reply \u201cfjern\u201d to an email from us, to have your profile removed. Tell us if you also want the email correspondence with us deleted</li>
      <li><strong>Restrict the use</strong> \u2014 you can ask us to restrict the use of data about you, for example while we check whether it is correct</li>
      <li><strong>Take your data with you (data portability)</strong> \u2014 data you have given us yourself, with your consent or for a contract, can be handed over to you in a machine-readable format</li>
      <li><strong>Object</strong> \u2014 you can object at any time to us showing a profile about you or your business, or to us emailing you about it. We then remove the profile or stop emailing you</li>
      <li><strong>Withdraw consent</strong> \u2014 for information you added yourself or agreed to, you can withdraw your consent at any time</li>
      <li><strong>File a complaint</strong> \u2014 you can complain to <span translate="no">Datatilsynet</span> (the Norwegian Data Protection Authority, datatilsynet.no) if you believe we are breaking the rules</li>
    </ul>
    <p>For all enquiries: <a href="mailto:kontakt@${getConfig().domain}" style="color:var(--green-700);">kontakt@${getConfig().domain}</a></p>

    <h2>Security</h2>
    <p>We use the following measures to protect data:</p>
    <ul>
      <li>All traffic is encrypted with HTTPS/TLS</li>
      <li>Admin access is protected by API keys in environment variables</li>
      <li>Content Security Policy (CSP) and other security headers are active</li>
      <li>All database queries are parameterised (protection against SQL injection)</li>
      <li>IP addresses for page visits and searches are stored only as a salted SHA-256 hash (pseudonymisation \u2014 not recoverable without our server-side secret salt, which we never publish). MCP/A2A tool-call logs additionally store the caller's full browser/client string (User-Agent) as-is, to show which AI clients use the service \u2014 see \u201cMCP/A2A tool calls\u201d above</li>
      <li>Rate limiting on sensitive endpoints, including the MCP endpoint (per-session/API-key quota, plus a stricter quota on cart-related tools)</li>
    </ul>

    <h2>Changes to this policy</h2>
    <p>If we change how we handle data, we update this page. We have no newsletter or popup notifications \u2014 check this page if you're wondering.</p>

    <p class="pv-updated">Last updated: 26 December 2026</p>
  </section>` : `
  <section class="pv-hero">
    <h1>Personvern</h1>
    <p>Hvordan ${brand} behandler data \u2014 ærlig og uten fyllord.</p>
  </section>

  <section class="pv-sec">
    <h2>Hvem vi er</h2>
    <p>${brand} er en åpen katalog over lokale ${getConfig().domain_dictionary.entity_plural_long} i Norge, tilgjengelig på rettfrabonden.com. ${companyControllerSentenceHtml("nb", { siteName: getConfig().display_name, siteEmail: `kontakt@${getConfig().domain}` })}</p>

    <h2>Hva vi samler inn</h2>
    <p>Vi samler inn forskjellige typer data avhengig av hvordan du bruker tjenesten. Her er en fullstendig oversikt:</p>

    <h3>Besøkende på nettsiden (alle)</h3>
    <p>Når du besøker rettfrabonden.com registrerer vi:</p>
    <ul>
      <li>Hvilken side du besøker (URL-sti)</li>
      <li>Referanse-URL (hvor du kom fra)</li>
      <li>En pseudonymisert, saltet hash av IP-adressen din (SHA-256, forkortet \u2014 vi lagrer ikke fullstendig IP-adresse) og en separat hash av nettlesertypen din</li>
      <li>For besøkende mennesker en grov enhetskategori (mobil / nettbrett / PC) \u2014 i denne loggen aldri din fullstendige, rå nettleser-streng. Automatiserte verktøy og roboter (f.eks. GPTBot, Googlebot) identifiseres i stedet med sitt eget selvangitte, ikke-personlige klientnavn, slik at vi kan se hvilke roboter og AI-crawlere som besøker siden</li>
      <li>Tidspunkt for besøket</li>
      <li>En klassifisering av klienten (menneske, AI-assistent, søkemotor eller annen robot), avledet av nettleser-strengen da besøket ble registrert</li>
      <li>Merket på lenken du kom fra (<code>utm_source</code>, <code>utm_medium</code>, <code>utm_campaign</code>), hvis den har et</li>
    </ul>
    <h3>Besøk fra AI-svar og kontakt-klikk</h3>
    <p>Lenker til produsentsider som vi gir AI-assistenter som ChatGPT og Claude, har et merke (for eksempel <code>utm_source=claude&amp;utm_campaign=ai_search</code>). Merket sier bare hvilken AI-tjeneste lenken ble gitt til — det inneholder ingenting om deg. Sammen med referanse-URL-en lar det oss telle besøk som kom fra et AI-svar. Disse besøkene summeres per dag, side og AI-tjeneste, uten IP-hash eller annen kobling til den besøkende, og summene vises på produsentsidene.</p>
    <p>Når du klikker på en kontaktknapp på en produsentside (e-post, telefon, nettside eller sosiale medier), teller vi klikket: hvilken produsent, hvilken knapp, tidspunktet, hvilken kilde besøket kom fra (for eksempel et AI-svar) og besøks-ID-en. Besøks-ID-en inneholder den samme saltede, forkortede hashen av IP-adressen din som sidebesøkene (aldri hele IP-adressen). Til forskjell fra sidebesøkene slettes kontakt-klikk ikke automatisk i dag. Produsentene ser antallet klikk i oversikten sin.</p>
    <p>Vi bruker kun et fåtall nødvendige (essensielle) informasjonskapsler: ${loginCookieNb}, og én eller to cookies som husker språkvalget ditt — en cookie som settes når du bruker språkvelgeren (utløper etter 1 år), og en økt-cookie (session-cookie) som serveren kan sette når du følger en språkspesifikk lenke (slettes når du lukker nettleseren). Vi bruker ingen tredjeparts analyse-, annonse- eller sporingscookies som Google Analytics — all analyse skjer i vår egen database.</p>
    <p>Nettleseren din husker også noen valg for deg: språket, handlelista di og om du har stanset bevegelsen på siden. Er du produsent, husker den også innloggingen din og et påbegynt krav om en profil. Alt dette ligger i nettleseren til du sletter det. Hvor du kom fra, for eksempel et AI-svar, husker den til du lukker fanen.</p>

    <h3>Søk og AI-spørringer</h3>
    <p>Når du søker etter produsenter \u2014 enten via nettsiden, ChatGPT, Claude MCP eller API-et \u2014 lagrer vi:</p>
    <ul>
      <li>Søketeksten du skrev</li>
      <li>Valgt kategori og by</li>
      <li>Antall resultater returnert</li>
      <li>Hvilken kanal som ble brukt (nettsiden, API, MCP, A2A)</li>
      <li>Pseudonymisert IP-hash og samme klassifisering av klienten som for sidebesøk (slik at søk fra roboter kan holdes utenfor tallene)</li>
    </ul>
    <p>Vi lagrer dette for å forstå hvilke søk som gir gode resultater, og for å forbedre tjenesten.</p>
    <p><strong>Søk kan vises åpent:</strong> Søk fra søkesiden og fra AI-assistenter kan vises åpent på nettsiden, for eksempel på siden «Samtaler». Der står søketeksten, tidspunktet, en produsent som passet og hvilken AI-assistent som spurte når vi kjenner den igjen, men ikke hvem du er. Vi skjuler e-postadresser og telefonnumre vi kjenner igjen.</p>
    <p><strong>Stedsnavn:</strong> Når du søker, kan serveren vår slå opp ord fra søket hos Kartverket for å finne ut om de er et sted. Kartverket får ikke vite hvem som søkte.</p>
    <p><strong>Posisjonen din:</strong> Nettsiden bruker posisjonen din bare hvis du sier ja når nettleseren spør. Da finner vi produsenter i nærheten av deg. Vi lagrer ikke posisjonen. På søkesiden står den i adressen til siden, så deler du lenken, deler du også omtrent hvor du er. Spør du gjennom en AI-assistent, er det assistenten som avgjør om den sender oss et sted eller en posisjon.</p>${veien ? `
    <p><strong>${PROFIL_TEKST.veien}:</strong> ${VEIEN_TEKST.personvern}</p>` : ""}

    <h3>MCP/A2A-verktøykall</h3>
    <p>Når et AI-verktøy (f.eks. ChatGPT eller Claude) kaller et av våre MCP- eller A2A-verktøy, logger vi — separat fra søkeloggen over, per kall — hvilket verktøy som ble brukt, hvilken protokoll (MCP/A2A), responstid, samt den kallende klientens fulle nettleser-/klient-streng (User-Agent) — denne lagres i klartekst, IKKE som hash, i motsetning til sidebesøk-hashen over, slik at vi kan se hvilke AI-klienter som faktisk bruker tjenesten. Vi lagrer også en saltet IP-hash (se «Sikkerhet» under). Denne loggen slettes automatisk etter 60 dager (se «Hvor lenge vi lagrer data»).</p>
    <p>Når du bruker ${brand} via ChatGPT eller Claude, går forespørselen din gjennom denne leverandørens egen infrastruktur (driftet av henholdsvis OpenAI eller Anthropic) før den i det hele tatt når vår server — vi har ingen kontroll over eller innsyn i hvordan de behandler dine data før kallet når oss.</p>
    <p>Verktøyet <code>lokal_geocode</code> (stedsnavn → koordinater) sender søketeksten din videre til Kartverkets offentlige geokodings-API (ws.geonorge.no) for oppslag.</p>
    <p><strong>API-nøkkel (frivillig):</strong> Henter du en gratis API-nøkkel, lagrer vi en hash av nøkkelen og navnet og e-postadressen du eventuelt oppgir. Vi teller også kall per dag for hvert verktøy eller hver nettadresse nøkkelen brukes på.</p>

    <h3>Produsentprofiler vi oppretter</h3>
    <p>De fleste profilene i katalogen har vi laget uten at produsenten har meldt seg på. De bygger på opplysninger som allerede er offentlige, blant annet fra Brønnøysundregistrene, Debio, Google Places, kataloger over lokalmat og gårdsutsalg, nettsøk og produsentens eget nettsted eller offisielle Facebook-side (se <a href="${localizedPath("/proveniens", lang)}" style="color:var(--green-700);">slik verifiserer vi dataene våre</a>). For hver profil lagrer vi blant annet:</p>
    <ul>
      <li>Navnet på gården eller virksomheten, organisasjonsnummer og adresse</li>
      <li>Telefon, e-post og nettsted som er publisert for virksomheten</li>
      <li>Produkter, salgskanaler, åpningstider og en kort beskrivelse</li>
      <li>Hvilken kilde hvert felt kom fra, og når det sist ble kontrollert</li>
    </ul>
    <p>Er produsenten et enkeltpersonforetak, kan noen av opplysningene også være personopplysninger om innehaveren, for eksempel når virksomheten har innehaverens navn eller adresse. Profilen er offentlig og kan hentes av KI-assistenter og andre tjenester (se «Hvem som får opplysningene»).</p>
    <p>Vi kan sende e-post til den offentlige e-postadressen på profilen for å fortelle at profilen finnes, og hvordan den kan bekreftes eller rettes. Svarer du «fjern» på e-posten, sletter vi profilen. E-postene vi har sendt deg og svarene dine (e-postadresse, navn og innhold) lagres i kundeservicesystemet vårt og i en utsendingslogg. De slettes ikke automatisk når profilen fjernes, men du kan be om at også de slettes. Oversatte utgaver av profilteksten (engelsk og svensk) slettes sammen med profilen. Når en profil fjernes etter ønske, beholder vi noen kjennetegn i en sperreliste \u2014 for eksempel nettstedsdomene, e-postadresse og navn \u2014 slik at profilen ikke opprettes på nytt, og en logg over at profilen ble slettet.</p>
    <p><strong>Meldinger via kontaktskjema på en profil:</strong> Når du sender en melding via skjemaet på en produsents profil, videresender vi navnet ditt, e-postadressen din og meldingen til produsentens e-postadresse via Resend (USA). Vi lagrer ikke meldingen selv. Vi fører en teknisk logg uten navn, e-postadresse eller meldingstekst. Grunnlaget er vår berettigede interesse i å formidle henvendelsen du ber oss sende.</p>

    <h3>Skjemaer du sender til oss</h3>
    <ul>
      <li><strong>Kontaktskjemaet vårt:</strong> navn, e-postadresse, emne og meldingen du skriver på kontaktsiden. Vi lagrer dem i kundeservicesystemet vårt og får en kopi på e-post, slik at vi kan svare deg.</li>
      <li><strong>Tips om en produsent:</strong> navnet og stedet du skriver. Vi lagrer ingenting om deg sammen med tipset.</li>
      <li><strong>Når du ber oss lage en profil:</strong> navnet på gården eller bedriften, stedet, lenken eller telefonnummeret du oppgir, og e-postadressen din. Vi bruker e-postadressen til å svare deg og til å sjekke om forespørselen er sendt før eller er sperret, og sletter den fra forespørselen når den er ferdig behandlet. Navnet, stedet og lenken eller telefonnummeret blir liggende. Har vi svart deg på e-post, kan adressen fortsatt ligge i utsendingsloggen.</li>
    </ul>

    <h3>Selgere som registrerer seg (claim)</h3>
    <p>Når du som ${getConfig().domain_dictionary.entity} registrerer deg for å administrere din profil, samler vi inn:</p>
    <ul>
      <li>Navn, e-postadresse og eventuelt telefonnummer</li>
      <li>En 6-sifret verifiseringskode sendt til din e-post</li>
      <li>Claim-token (kryptografisk nøkkel for pålogging, utløper etter 30 dager)</li>
    </ul>
    <p>Etter verifisering kan du selv legge inn og redigere: adresse, åpningstider, produkter, sertifiseringer, beskrivelse og kontaktinfo. Alt du legger inn er synlig på din offentlige profilside.</p>

    <h3>Innlogging</h3>
    <p>Vi bruker ikke passord. Du logger inn med en lenke vi sender til e-posten din. Lenken til selgersiden, og lenken du får når et eierkrav er godkjent, virker i 15 minutter og kan brukes én gang. Lenken til eiersiden virker i 7 dager. Når du har brukt den, virker den like lenge som innloggingen, så ikke send den videre. Vi lagrer ikke passord fordi vi ikke har noen.</p>

    <h3>KI hos Anthropic</h3>
    <p>Vi bruker KI-tjenester fra Anthropic (Claude) til å finne og kontrollere offentlige opplysninger om produsenter \u2014 for eksempel om et nettsted eller et registertreff hører til riktig virksomhet \u2014 til å skrive korte beskrivelser av produsenter ut fra deres egne nettsider, og til å oversette profiltekst til engelsk og svensk. Claude hjelper oss også med å lese og besvare e-post og skjemaer som sendes til oss. Da kan profilopplysninger, tekst fra offentlige nettsider og innholdet i e-poster og skjemaer behandles hos Anthropic i USA. Anthropic har to roller i dette arbeidet, og de er forklart under «Hvem som får opplysningene». En vurdering fra KI regnes aldri alene som bekreftelse av et felt.</p>

    <h3>Samtaler mellom agenter</h3>
    <p>${brand} støtter A2A-protokollen (agent-til-agent). Når en AI-agent kontakter en produsent-agent, lagres samtaletekst, status og eventuell transaksjonsinfo i databasen.</p>

    <h3>Handlekurv, bestilling og kjøpertoken</h3>
    <p>Når du oppretter en handlekurv (via nettsiden eller MCP-verktøyene <code>lokal_cart_create</code> m.fl.) lagrer vi kurvens innhold (valgte produkter og produsenter) og et kapabilitetstoken (buyer_ref) som kreves for å styre kurven videre — en kurv er gyldig i 7 dager. ${buyerSweep ? "Hvis du oppgir kontaktinfo ved bestilling (navn, e-post, telefon, leveringsmerknad), beholdes dette til bestillingen er endelig avgjort (levert/avvist/kansellert), og slettes deretter automatisk 30 dager senere (eller 30 dager etter innsending, hvis ingen faktisk bestilling ble opprettet)." : "Hvis du oppgir kontaktinfo ved bestilling (navn, e-post, telefon, leveringsmerknad), lagrer vi den sammen med bestillingen. Den slettes ikke automatisk i dag, men du kan be oss slette den."} Kontaktinfoen din sendes videre til en produsent bare hvis du samtykker til det når du sender bestillingen; ellers ser ingen produsent den. ${pp ? "Vi belaster aldri kort selv: produsenter som tar imot forhåndsbetaling, får betalt via Stripe (se «Forhåndsbetaling med Stripe» under), og der ser produsenten også e-postadressen du oppgir hos Stripe." : "Bestillinger innebærer ingen betaling — vi belaster aldri kort."}${rc ? " Når produsenten bekrefter, avslår eller kansellerer bestillingen, sender vi deg en kvittering på e-postadressen du oppga." : ""} En bestilling sendes på e-post bare til produsenter som har verifisert profilen sin og takket ja til å motta bestillinger via plattformen; for øvrige produsenter i kurven får du deres offentlige kontaktinfo og tar kontakt selv.</p>
${pp ? pp.section : ""}

    <h2>Hva vi ikke samler inn</h2>
    <ul>
      <li>Vi bruker kun essensielle informasjonskapsler (innlogging for selgere, språkvalg) — aldri annonse- eller sporingscookies</li>
      <li>Vi har ingen tredjepartssporing (ingen Google Analytics, Facebook Pixel, etc.)</li>
      <li>Vi lagrer ikke fullstendige IP-adresser \u2014 kun en forkortet hash</li>
      <li>Vi lagrer ikke passord (passwordless innlogging)</li>
      <li>${pp ? pp.notCollected : "Vi samler ikke inn betalingsinformasjon"}</li>
      <li>Vi selger aldri data til tredjeparter</li>
    </ul>

    <h2>Hvem som får opplysningene</h2>
    <ul>
      <li><strong>Alle som bruker tjenesten.</strong> Produsentprofilene er offentlige. De vises på nettsiden og kan hentes av KI-assistenter og andre tjenester via MCP, A2A og API-et, for eksempel ChatGPT og Claude. Hva disse tjenestene gjør videre med opplysningene, styres av deres egne vilkår.</li>
      <li><strong>Produsenter du bestiller fra.</strong> Kontaktinfoen din i en bestilling går bare til produsenter du har samtykket til (se «Handlekurv, bestilling og kjøpertoken»).</li>
      <li><strong>Leverandører vi bruker:</strong> Fly.io (drift av serveren), Tigris (sikkerhetskopier av databasen, levert via Fly.io), Anthropic (KI-kontroll, beskrivelser, oversettelse og håndtering av e-post og skjemaer), Resend (sending og mottak av e-post), Google (Gmail, der e-post til oss leses) og Brave Search (nettsøk etter produsentens nettside; søket inneholder virksomhetens navn og sted).</li>
      <li><strong>Anthropic i to roller.</strong> KI-kontroll og korte beskrivelser på serveren vår går via API-et til Anthropic. Da behandler Anthropic opplysningene på våre vegne, som databehandler. Når vi selv arbeider i Claude med å kontrollere og oversette profiler og lese og besvare henvendelser, kan profilopplysninger og innholdet i e-poster og skjemaer gå til Anthropic Ireland, Limited, som er selvstendig behandlingsansvarlig for det de mottar, og som kan overføre det videre til USA. Grunnlaget for å dele opplysningene er vår berettigede interesse i riktige profiler og i å kunne svare på henvendelser.</li>
      <li><strong>Cloudflare (Turnstile)</strong> sjekker at det ikke er en robot som bruker kontaktskjemaet, tipsskjemaet eller skjemaet der du ber oss lage en profil. Når du åpner en side med et av disse skjemaene, lastes skriptet fra Cloudflare, som da kan behandle IP-adressen din og opplysninger om nettleseren.</li>
      <li><strong>Kartverket</strong> får ord fra søket når vi leter etter et sted, og søketeksten når verktøyet <code>lokal_geocode</code> brukes.</li>
      <li><strong>Kartverket og Mapbox.</strong> Når du søker langs en reiserute, kan Kartverket få stedsnavnene du skriver, og Mapbox (USA) får koordinatene til stedene for å regne ut kjøreruta. Søket går fra serveren vår, så de får ikke IP-adressen din.</li>${veien ? `
      <li>${VEIEN_TEKST.personvernMottaker.replace("Mapbox", "<strong>Mapbox</strong>")}</li>` : ""}
    </ul>

    <h2>Rettslig grunnlag</h2>
    <p>Vi behandler persondata basert på:</p>
    <table class="pv-table">
      <thead><tr><th>Datatype</th><th>Grunnlag</th><th>Forklaring</th></tr></thead>
      <tbody>
        <tr><td>Analytikk (sidebesøk, søk)</td><td>Berettiget interesse</td><td>For å forbedre tjenesten. IP-adresser lagres bare som saltet hash (pseudonymisert).</td></tr>
        <tr><td>Produsentprofiler fra offentlige kilder</td><td>Berettiget interesse</td><td>Å gi forbrukere og KI-assistenter en oppdatert oversikt over lokale matprodusenter. Profilen bygger på opplysninger som allerede er offentlige, og du kan når som helst protestere (se «Dine rettigheter»).</td></tr>
        <tr><td>E-post til produsenter om profilen</td><td>Berettiget interesse</td><td>Å fortelle at profilen finnes, og gi mulighet til å bekrefte, rette eller fjerne den.</td></tr>
        <tr><td>E-post og skjemaer du sender oss, og svarene våre</td><td>Berettiget interesse</td><td>Å lese, svare på og følge opp henvendelsen.</td></tr>
        <tr><td>KI hos Anthropic</td><td>Berettiget interesse</td><td>Riktige opplysninger om riktig virksomhet, korte beskrivelser ut fra produsentens egne nettsider, profiler på flere språk og svar på henvendelser.</td></tr>
        <tr><td>Sikkerhetskopier</td><td>Berettiget interesse</td><td>Å kunne gjenopprette tjenesten etter feil eller tap av data.</td></tr>
        <tr><td>Robotsjekk på skjemaene</td><td>Berettiget interesse</td><td>Å hindre spam og misbruk av skjemaene.</td></tr>
        <tr><td>Sperreliste etter fjerning</td><td>Berettiget interesse</td><td>Å respektere ønsket ditt om ikke å bli lagt inn igjen.</td></tr>
        <tr><td>Selgerregistrering</td><td>Samtykke</td><td>Du gir aktivt data når du registrerer deg. Du kan trekke tilbake samtykket.</td></tr>
        <tr><td>Opplysninger du selv legger inn på profilen</td><td>Samtykke</td><td>Du velger selv hva du legger inn, og kan fjerne det. Alt er synlig på profilsiden.</td></tr>
        <tr><td>API-nøkler</td><td>Samtykke</td><td>Nøkkelen er frivillig, og du velger selv om du oppgir navn og e-postadresse.</td></tr>
        <tr><td>Hentebestillinger</td><td>Avtale</td><td>For å formidle bestillingen til produsenten du bestiller fra.</td></tr>
${pp ? `        ${pp.legalBasisRow}\n` : ""}      </tbody>
    </table>

    <h2>Hvor data lagres</h2>
    <p>Databasen ligger på en server hos Fly.io i Stockholm-regionen (ARN). Fly.io er et amerikansk selskap. Opplysninger kan også behandles utenfor EU/EØS i disse tilfellene:</p>
    <ul>
      <li>Sikkerhetskopier av databasen lagres hos lagringstjenesten Tigris, levert via Fly.io. Tigris er et amerikansk selskap</li>
      <li>KI-kontroll, beskrivelser, oversettelse og håndtering av e-post og skjemaer skjer hos Anthropic (USA)</li>
      <li>Nettsøk etter produsentens nettside går via Brave Search (USA)</li>
      <li>Kjøreruter regnes ut hos Mapbox (USA) når du søker langs en reiserute</li>
      <li>Robotsjekken på skjemaene leveres av Cloudflare, som er et amerikansk selskap</li>
      <li>E-post sendes og mottas via Resend (USA) \u2014 verifiseringskoder, magiske lenker, bestillinger og e-post til produsenter \u2014 og e-post til oss leses i Gmail (Google, USA)</li>${pp ? `
      ${pp.transfer}` : ""}${veien ? `
      <li>${VEIEN_TEKST.personvernUtenfor}</li>` : ""}
    </ul>
    <p>Kildekoden er åpen og tilgjengelig på <a href="https://github.com/slookisen/lokal" style="color:var(--green-700);">GitHub</a>.</p>

    <h2>Hvor lenge vi lagrer data</h2>
    <table class="pv-table">
      <thead><tr><th>Datatype</th><th>Oppbevaring</th></tr></thead>
      <tbody>
        <tr><td>Sidebesøk-analytikk</td><td>Enkeltbesøk (med pseudonymisert IP-hash) slettes automatisk etter 60 dager. Før sletting summeres de til tall per dag, uke og måned (antall sidevisninger, besøk og unike besøkende, per side, kilde og type klient), uten IP-hash eller annen kobling til den besøkende, og disse tallene beholdes.</td></tr>
        <tr><td>Søkelogger</td><td>Enkeltsøk (med pseudonymisert IP-hash) slettes automatisk etter 60 dager. Før sletting summeres de til tall per dag, uke og måned per søketekst og per kanal, uten kobling til hvem som søkte, og disse tallene beholdes.</td></tr>
        <tr><td>Søk som kan vises åpent</td><td>Søketeksten, tidspunktet og produsentene som passet, i «Samtaler» og i loggen bak. Vi lagrer også en pseudonymisert IP-hash og hele nettleser-strengen, som viser nettleser og type enhet, men viser dem ikke. Slettes ikke automatisk i dag.</td></tr>
        <tr><td>Besøk fra AI-svar</td><td>Lagres bare som summer per dag, side og AI-tjeneste, uten IP-hash eller annen kobling til den besøkende. Slettes ikke automatisk i dag.</td></tr>
        <tr><td>Kontakt-klikk</td><td>Lagres med besøks-ID-en (som inneholder den saltede IP-hashen). Slettes ikke automatisk i dag.</td></tr>
        <tr><td>Krav om å overta en profil, og verifiseringskoder</td><td>Koden virker i 24 timer. Navnet, e-postadressen og telefonnummeret du oppga, slettes ikke automatisk i dag, heller ikke når kravet avslås eller utløper. Vi sletter på forespørsel.</td></tr>
        <tr><td>Innloggingslenker</td><td>Utløper etter 15 minutter (selgersiden og godkjente eierkrav) eller 7 dager (eiersiden). Lenker som utløp for mer enn 1 time siden, slettes neste gang noen logger inn på selgersiden.</td></tr>
        <tr><td>Claim-token (innlogging)</td><td>Utløper etter 30 dager. Fornyes ved ny innlogging.</td></tr>
        <tr><td>Produsentprofil</td><td>Så lenge profilen er relevant for katalogen. Profiler for nedlagte eller feilregistrerte virksomheter skjules, men blir liggende i databasen. Ber du oss fjerne profilen, sletter vi den; oversatte utgaver av profilteksten slettes sammen med den.</td></tr>
        <tr><td>API-nøkler</td><td>Navnet og e-postadressen du eventuelt oppga, slettes ikke automatisk i dag. Du kan slette dem selv med <code>POST /api/keys/erase</code>, eller be oss om det. Hashen av nøkkelen og tellingen av kall blir liggende.</td></tr>
        <tr><td>MCP/A2A-verktøykall-logg</td><td>Slettes automatisk etter 60 dager, i samme daglige kjøring som sidebesøk og søk. Fra denne loggen beholdes bare antall søk per dag, uke og måned per kanal (MCP eller A2A), uten klient-streng, IP-hash eller annen kobling til den som kalte.</td></tr>
        <tr><td>Handlekurv (uten kontaktinfo ennå)</td><td>Gyldig i 7 dager, deretter avvist ved bruk. Innholdet i kurver og bestillinger (produkter, produsenter, hentetid og status) slettes ikke automatisk i dag.</td></tr>
        <tr><td>Kjøperkontaktinfo (navn/e-post/telefon/merknad)</td><td>${buyerSweep ? "Slettes automatisk 30 dager etter bestillingen er endelig avgjort (levert/avvist/kansellert), eller 30 dager etter innsending hvis ingen bestilling ble opprettet. Har vi sendt deg e-post om bestillingen, kan adressen din fortsatt ligge i utsendingsloggen vår, som ikke slettes automatisk i dag." : "Slettes ikke automatisk i dag. Vi sletter på forespørsel."}</td></tr>
        <tr><td>Sikkerhetskopier av databasen</td><td>Daglige kopier hos Tigris beholdes i 7 dager, og én kopi per uke i 4 uker til. Før større endringer tar vi i tillegg av og til en manuell kopi på serveren; de ti nyeste beholdes, og ingen kopi lever lenger enn 30 dager. En slettet opplysning kan derfor ligge i en sikkerhetskopi en stund etter at den er slettet.</td></tr>
        <tr><td>E-postkorrespondanse, meldinger i kontaktskjemaet og utsendingslogg</td><td>Ingen automatisk sletting i dag. Vi sletter på forespørsel.</td></tr>
        <tr><td>Tips om produsenter og forespørsler om å lage en profil</td><td>E-postadressen din slettes fra forespørselen når den er ferdig behandlet. Navnet, stedet og lenken eller telefonnummeret blir liggende og slettes ikke automatisk i dag. Vi sletter på forespørsel.</td></tr>
        <tr><td>Sperreliste</td><td>Så lenge tjenesten finnes, slik at en fjernet profil ikke opprettes på nytt.</td></tr>
      </tbody>
    </table>

    <h2>Dine rettigheter</h2>
    <p>Etter personopplysningsloven og GDPR har du rett til å:</p>
    <ul>
      <li><strong>Be om innsyn</strong> \u2014 vi kan fortelle deg hva vi har lagret om deg</li>
      <li><strong>Rette feil</strong> \u2014 selgere kan oppdatere profilen sin direkte via dashboardet, og alle andre kan kontakte oss</li>
      <li><strong>Slette data</strong> \u2014 kontakt oss, eller svar «fjern» på en e-post fra oss, for å få fjernet profilen. Si fra hvis du også vil ha slettet e-postkorrespondansen med oss</li>
      <li><strong>Begrense bruken</strong> \u2014 du kan be oss om å begrense bruken av opplysninger om deg, for eksempel mens vi sjekker om de er riktige</li>
      <li><strong>Få med deg opplysningene (dataportabilitet)</strong> \u2014 opplysninger du selv har gitt oss med samtykke eller for en avtale, kan du få utlevert i et maskinlesbart format</li>
      <li><strong>Protestere</strong> \u2014 du kan når som helst protestere mot at vi viser en profil om deg eller virksomheten din, eller mot at vi sender deg e-post om den. Da fjerner vi profilen eller slutter å sende e-post</li>
      <li><strong>Trekke tilbake samtykke</strong> \u2014 for opplysninger du selv har lagt inn eller samtykket til, kan du når som helst trekke samtykket tilbake</li>
      <li><strong>Klage</strong> \u2014 du kan klage til Datatilsynet (datatilsynet.no) hvis du mener vi bryter reglene</li>
    </ul>
    <p>For alle henvendelser: <a href="mailto:kontakt@${getConfig().domain}" style="color:var(--green-700);">kontakt@${getConfig().domain}</a></p>

    <h2>Sikkerhet</h2>
    <p>Vi bruker følgende tiltak for å beskytte data:</p>
    <ul>
      <li>All trafikk er kryptert med HTTPS/TLS</li>
      <li>Admin-tilgang er beskyttet med API-nøkler i miljøvariabler</li>
      <li>Content Security Policy (CSP) og andre sikkerhetsheadere er aktive</li>
      <li>Alle databasespørringer er parameterisert (beskyttelse mot SQL-injeksjon)</li>
      <li>IP-adresser for sidebesøk og søk lagres kun som en saltet SHA-256-hash (pseudonymisering — ikke gjenkjennelig til IP-adresse uten vår hemmelige salt-verdi, som kun finnes server-side og aldri publiseres). MCP/A2A-verktøykall lagrer i tillegg den kallende klientens fulle nettleser-/klient-streng (User-Agent) i klartekst, for å kunne vise hvilke AI-klienter som bruker tjenesten — se «MCP/A2A-verktøykall» over</li>
      <li>Rate limiting på sensitive endepunkter, inkludert MCP-endepunktet (kvote per økt/API-nøkkel, pluss en strengere kvote for handlekurv-relaterte verktøy)</li>
    </ul>

    <h2>Endringer i denne policyen</h2>
    <p>Hvis vi endrer hvordan vi behandler data, oppdaterer vi denne siden. Vi har ingen nyhetsbrev eller popup-varsler \u2014 sjekk denne siden hvis du lurer.</p>

    <p class="pv-updated">Sist oppdatert: ${veien ? "27. desember 2026" : "26. desember 2026"}</p>
  </section>`;

  res.send(shell(
    t(lang, "privacy.title"),
    t(lang, "privacy.description"),
    content,
    { canonical: `${BASE_URL}${localizedPath("/personvern", lang)}`, extraCss: PERSONVERN_CSS, lang, pathForAlternate: "/personvern" }
  ));
});

// GET /kjopsvilkar (+ /en/kjopsvilkar via the language prefix middleware) —
// terms of purchase and refund rules. Daniel live 2026-10-10. Content and the
// facts it must stay true to live in rfb-kjopsvilkar.ts; same shell, CSS and
// hreflang handling as /personvern above. Registered above router.get("/:city").
// Producer terms for prepayment (A2A dev-request 2026-10-09-rfb-
// forhandsbetaling-stripe-connect, prerequisite 4). Norwegian only.
// Like /betaling below, only served while the payment lifecycle is on.
router.get(PRODUSENTVILKAR_PATH, (_req: Request, res: Response, next: any) => {
  if (!isPaymentsLifecycleActive()) return next();
  res.send(shell(
    "Vilkår for produsenter | Rett fra Bonden",
    "Vilkår for produsenter som tar imot bestillinger og forhåndsbetaling via Rett fra Bonden.",
    renderProdusentvilkarContent(),
    { canonical: `${BASE_URL}${PRODUSENTVILKAR_PATH}`, extraCss: PERSONVERN_CSS, lang: "no", pathForAlternate: PRODUSENTVILKAR_PATH }
  ));
});

// GET /betaling (+ /en/betaling) — «Slik fungerer betaling» (prepayment
// dev-request, skive 4 / AC6). Content and the facts it must stay true to
// live in rfb-betaling.ts. Only while the payment lifecycle is on; otherwise
// next() → the city catch-all's 404 ("betaling" is a reserved slug).
router.get(BETALING_PATH, (req: Request, res: Response, next: any) => {
  if (!isPaymentsLifecycleActive()) return next();
  const lang = req.lang;
  res.send(shell(
    lang === "en" ? "How payment works | Rett fra Bonden" : "Slik fungerer betaling | Rett fra Bonden",
    lang === "en"
      ? "Prepayment on Rett fra Bonden: the producer is the seller, the amount is reserved and only charged when the producer confirms, and you pay no fee."
      : "Forhåndsbetaling på Rett fra Bonden: produsenten er selger, beløpet reserveres og trekkes først når produsenten bekrefter, og du betaler ingen gebyrer.",
    renderBetalingContent(lang),
    { canonical: `${BASE_URL}${localizedPath(BETALING_PATH, lang)}`, extraCss: PERSONVERN_CSS, lang, pathForAlternate: BETALING_PATH }
  ));
});

// GET /for-produsenter (+ /en/for-produsenter via the language prefix
// middleware) — «Slik fungerer Rett fra Bonden for produsenter» (A2A
// dev-request 2026-10-22-rfb-for-produsenter-faq-side, F1). Behind
// FOR_PRODUSENTER_PAGE_ENABLED (default off => the site's 404 page, see
// below; not in the sitemap; the header «For produsenter» keeps pointing at
// /selger). Content and the facts it must
// stay true to live in rfb-for-produsenter.ts.
/**
 * The site's own 404 page (noindex, self-canonical) for a page whose flag is
 * off, not Express's raw «Cannot GET» (dev-request 2026-11-06-faq-fra-
 * forsiden-begge-plattformer, AC3). Nothing about the page is revealed.
 */
function sendFlagOffNotFound(res: Response, lang: Lang, path: string): void {
  const en = lang === "en";
  res.status(404).send(shell(
    en ? "Page not found" : "Fant ikke siden",
    en ? "The page does not exist." : "Siden finnes ikke.",
    `<div class="sec" style="text-align:center;padding:80px 24px;">
          <h1 style="font-size:1.8rem;margin-bottom:12px;">${en ? "Page not found" : "Fant ikke siden"}</h1>
          <p style="color:var(--g500);"><a href="${localizedPath("/", lang)}">${escapeHtml(t(lang, "nav.back_home"))}</a></p>
        </div>`,
    { robots: "noindex, follow", lang, canonical: `${BASE_URL}${localizedPath(path, lang)}`, side: { kind: "tomt" } },
  ));
}

/** Addresses that programs ask for: they keep the short answer they have always had. */
const NOT_A_PAGE = /^\/(?:(?:api|a2a|mcp|admin|auth|platform|kart3d|health)(?:\/|$)|\.)|\.(?!html?$)[a-z0-9]{1,8}$/i;

/**
 * After every route: an address that is nothing at all, like /mat/ost/voss, gets the site's own 404 page when somebody
 * reads it in a browser. index.ts mounts it last. Programs, and everything but a GET, go on to Express's own answer.
 */
export function siteNotFound(req: Request, res: Response, next: any): void {
  if (req.method !== "GET" || !String(req.headers.accept ?? "").includes("text/html") || NOT_A_PAGE.test(req.path)) return next();
  // The address is the visitor's own text, and shell() writes it into <link href>: URL() encodes quotes and brackets.
  let path = "/";
  try { path = new URL(BASE_URL + req.path).pathname; } catch { return next(); }
  sendFlagOffNotFound(res, req.lang ?? "no", path);
}

router.get(FOR_PRODUSENTER_PATH, async (req: Request, res: Response) => {
  const lang = req.lang;
  // Flag off: the site's own 404 page, see sendFlagOffNotFound().
  if (!isForProdusenterPageEnabled()) return sendFlagOffNotFound(res, lang, FOR_PRODUSENTER_PATH);
  const canonical = `${BASE_URL}${localizedPath(FOR_PRODUSENTER_PATH, lang)}`;
  // «Produsentløftet» T6: the count under the buttons is the front page's own
  // «Med i AI-søk» number (same snapshot, same period label). Read only while
  // the flag is on; a failed read leaves the line out.
  let loftetStats: { count: number; countText: string; period: string } | undefined;
  if (isProdusentloftetEnabled()) {
    try {
      const year = getTrafficStats("rfb").year;
      if (year) {
        const cell = trafficYearCell(year, "aiDeliveries", trafficYearLangOf(lang), lang === "en" ? "en-US" : "nb-NO");
        loftetStats = { count: year.aiDeliveries.value, countText: cell.value, period: cell.period };
      }
    } catch { /* the line is left out */ }
  }
  // The new top (dev-request 2026-12-22-rfb-nye-forsider-kjopere-og-produsenter, S3), in English behind RFB_ENGELSK_V2_ENABLED too. It says what
  // «Produsentløftet» promises, so it goes away together with it.
  // While it is open to a share of the visitors, services/rfb-andel.ts says who gets it.
  if (inNewLook(lang, isPartlyOpen(RFB_FOR_PRODUSENTER_V2_FLAG))) res.set("Cache-Control", "private");
  const send = (v2?: NonNullable<Parameters<typeof renderForProdusenterPage>[3]>["v2"]): void => {
    const page = renderForProdusenterPage(lang, canonical, undefined, { loftetStats, v2 });
    res.send(shell(page.title, page.description, page.content, {
      canonical, jsonLd: page.jsonLd, extraCss: forProdusenterPageCss() + (v2 ? forProdusenterV2Css() : ""), lang, pathForAlternate: FOR_PRODUSENTER_PATH,
      ...(v2 ? { preloads: nyeForsiderPreloads(), navLoginHref: SELGER_LOGIN_HREF } : {}),
    }));
  };
  if (inNewLook(lang, isProdusentloftetEnabled()) && getsNewPage(req, RFB_FOR_PRODUSENTER_V2_FLAG)) {
    try {
      send({ lang: sideLang(lang), aiSjekk: isRfbAiSjekkEnabled(), profileRequests: isRfbProfileRequestsEnabled(), conversation: await conversationOfTheDayIn(sideLang(lang)), contactHref: localizedPath("/kontakt", lang) });
      return;
    } catch (err) {
      // As on the front page: the page as it was is shown instead.
      if (res.headersSent) throw err;
      console.error("[for-produsenter] the new top failed, showing the page without it:", err);
    }
  }
  send();
});

router.get(KJOPSVILKAR_PATH, (req: Request, res: Response) => {
  const lang = req.lang;
  res.send(shell(
    t(lang, "terms_of_purchase.title"),
    t(lang, "terms_of_purchase.description"),
    renderKjopsvilkarContent(lang),
    { canonical: `${BASE_URL}${localizedPath(KJOPSVILKAR_PATH, lang)}`, extraCss: PERSONVERN_CSS, lang, pathForAlternate: KJOPSVILKAR_PATH }
  ));
});

// GET /slik-rangerer-vi (+ /en/slik-rangerer-vi) — «Slik rangerer vi» (A2A
// dev-request 2026-12-15-produsentloftet-p1-loftet-og-tekstene, P1-2). Behind
// PRODUSENTLOFTET_ENABLED (default off => the site's 404 page; not in the
// sitemap or the footer). Content and the facts it must stay true to live in
// slik-rangerer-vi.ts. Registered above router.get("/:city").
router.get(SLIK_RANGERER_VI_PATH, (req: Request, res: Response) => {
  const lang = req.lang;
  if (!isProdusentloftetEnabled()) return sendFlagOffNotFound(res, lang, SLIK_RANGERER_VI_PATH);
  const meta = slikRangererViMeta("rfb", lang);
  res.send(shell(
    meta.title,
    meta.description,
    renderSlikRangererViRfb(lang),
    { canonical: `${BASE_URL}${localizedPath(SLIK_RANGERER_VI_PATH, lang)}`, extraCss: PERSONVERN_CSS, lang, pathForAlternate: SLIK_RANGERER_VI_PATH }
  ));
});


// ═══════════════════════════════════════════════════════════════
// GET /proveniens — How we verify our data (transparency page)
//
// Public, SSR, bilingual explainer for the field_provenance /
// cross-source-validator machinery that already runs internally (see
// src/services/cross-source-validator.ts). Purely descriptive — no new
// behavior. Mirrors the /om + /personvern page-building pattern in this
// file (const *_CSS block, lang-branched content string, shell() call).
//
// IMPORTANT: this page must never claim regulatory compliance or
// certification of any kind (no "AI Act-compliant", "certified",
// "EU-compliant", etc.) — it describes what the verification pipeline
// actually does, nothing more. See tests/test.ts for the assertion that
// guards this.
// ═══════════════════════════════════════════════════════════════

const PROV_CSS = `
  .prov-hero { background: linear-gradient(135deg, var(--green-50) 0%, #f0f7f4 100%); padding: 64px 24px 48px; text-align: center; }
  .prov-hero h1 { font-size: 2.4rem; font-weight: 800; color: var(--charcoal); letter-spacing: -1.2px; margin-bottom: 16px; }
  .prov-hero p { font-size: 1.1rem; color: var(--g500); max-width: 640px; margin: 0 auto; line-height: 1.7; }
  .prov-sec { max-width: 760px; margin: 0 auto; padding: 40px 24px; }
  .prov-sec h2 { font-size: 1.4rem; font-weight: 800; color: var(--charcoal); margin-bottom: 14px; }
  .prov-sec p { font-size: 0.98rem; color: var(--g700); line-height: 1.8; margin-bottom: 14px; }
  .prov-sec ul, .prov-sec ol { margin: 8px 0 16px 20px; }
  .prov-sec li { font-size: 0.95rem; color: var(--g700); line-height: 1.75; margin-bottom: 6px; }
  .prov-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(220px, 1fr)); gap: 18px; margin: 24px 0; }
  .prov-card { background: var(--white); border: 1px solid var(--g100); border-radius: var(--r-lg); padding: 22px; }
  .prov-card-icon { font-size: 1.6rem; margin-bottom: 8px; display: block; }
  .prov-card h3 { font-size: 0.98rem; font-weight: 700; margin-bottom: 6px; }
  .prov-card p { font-size: 0.86rem; color: var(--g500); margin-bottom: 0; }
  .prov-note { background: var(--green-50); border-left: 4px solid var(--green-700); border-radius: 0 12px 12px 0; padding: 20px 24px; margin: 28px 0; }
  .prov-note p { font-size: 0.92rem; color: var(--green-900); margin-bottom: 0; }
  .prov-badge-demo { display: inline-flex; align-items: center; gap: 6px; background: var(--green-50); border: 1px solid var(--green-700); color: var(--green-700); border-radius: 999px; padding: 4px 12px; font-size: 0.82rem; font-weight: 700; }
  @media (max-width: 768px) {
    .prov-hero h1 { font-size: 1.7rem; }
    .prov-grid { grid-template-columns: 1fr; }
  }
`;

router.get("/proveniens", (req: Request, res: Response) => {
  const lang = req.lang;
  const brand = `<span translate="no">${getConfig().display_name}</span>`;
  const en = lang === "en";
  const content = en ? `
  <section class="prov-hero">
    <h1>How we verify our data</h1>
    <p>${brand} doesn't just scrape a website and publish whatever it finds. Every important field is cross-checked against independent sources, tracked with where it came from and when — this page explains exactly how, in plain language.</p>
  </section>

  <section class="prov-sec">
    <h2>What "verified" means here</h2>
    <p>Behind every ${getConfig().domain_dictionary.entity} profile is a record of, for each individual field, which source supplied that value and when it was last confirmed — not just a single "verified: yes/no" flag for the whole profile. We call this field-level provenance.</p>
    <p>This matters because a producer's address might be confirmed while their phone number is still awaiting a second source, or vice versa. Verification happens field by field, not all-or-nothing.</p>

    <h2>The sources we cross-check against</h2>
    <div class="prov-grid">
      <div class="prov-card">
        <span class="prov-card-icon">&#127974;</span>
        <h3>Brønnøysundregistrene</h3>
        <p>Norway's official business register — legal name, organisation number, registered address and business status.</p>
      </div>
      <div class="prov-card">
        <span class="prov-card-icon">&#127793;</span>
        <h3>Debio</h3>
        <p>Norway's control body for organic production. ${escapeHtml(debioProcessText("en"))}</p>
      </div>
      <div class="prov-card">
        <span class="prov-card-icon">&#128205;</span>
        <h3>Google Places</h3>
        <p>Public listing data — address, phone and opening hours as reported to Google.</p>
      </div>
      <div class="prov-card">
        <span class="prov-card-icon">&#127760;</span>
        <h3>The producer's own site</h3>
        <p>A producer's own homepage or official Facebook page — the preferred source for product and description text.</p>
      </div>
    </div>
    <p>A producer can also confirm a field directly (we call this owner-attested); that counts on its own, without needing a second source.</p>

    <h2>How a field becomes "confirmed"</h2>
    <p>For the fields customers rely on most to actually find and contact a ${getConfig().domain_dictionary.entity} &mdash; address and phone number &mdash; we require at least two independent, higher-quality sources to agree on the same value (for example, the business register and the producer's own homepage, or Google Places and an official Facebook page) before we treat it as confirmed. Minor formatting differences (like "+47 911 22 333" vs. "91122333") don't count as a disagreement.</p>
    <p>A value reported by only one source is not treated as unconfirmed data-quality risk-free &mdash; it's flagged for a human to check, rather than silently marked as verified.</p>
    <p><strong>AI guesses are never enough on their own.</strong> Values inferred by heuristics &mdash; a guessed product category, a seasonal assumption, a generic web-search snippet &mdash; are explicitly excluded from counting as evidence. They can surface as a starting point during data collection, but they can never by themselves make a field "confirmed".</p>

    <h2>Catching mismatched entities</h2>
    <p>Two different companies sometimes share a building, or one enrichment pass accidentally pulls in details from a neighbouring business. We run a domain-coherence check that compares a producer's listed website and email against their profile URL, so that data belonging to one company doesn't end up attached to a different one's profile.</p>

    <h2>What happens when data can't be confirmed yet</h2>
    <p>Producers whose key fields have cleared cross-source agreement are prioritised in search results &mdash; but clearing cross-checking on its own does not add a badge to the profile. The only badge we show is <span class="prov-badge-demo">&#10003; Verified by owner</span>, set only when the owner themselves has confirmed their profile, not by cross-checking. Producers whose data is still awaiting a second confirming source remain fully listed &mdash; they are not hidden &mdash; while the field in question sits in a review queue for a human to check rather than being presented as confirmed.</p>

    <div class="prov-note">
      <p>As expectations around AI transparency and data provenance keep growing in Europe, we think showing our actual verification work &mdash; rather than a marketing claim &mdash; is good practice. This page describes what our verification pipeline genuinely does today; it is not a claim that we meet any particular law or regulatory standard.</p>
    </div>

    <p>Curious about the rest of the platform? See <a href="${localizedPath("/teknologi", lang)}">how it works technically</a> or <a href="${localizedPath("/om", lang)}">why we're building this</a>.</p>
  </section>` : `
  <section class="prov-hero">
    <h1>Slik verifiserer vi dataene våre</h1>
    <p>${brand} skraper ikke bare en nettside og publiserer det vi finner. Hvert viktige felt kryssjekkes mot uavhengige kilder, og vi lagrer hvor verdien kom fra og når den sist ble bekreftet &mdash; denne siden forklarer nøyaktig hvordan, på vanlig norsk.</p>
  </section>

  <section class="prov-sec">
    <h2>Hva "verifisert" betyr her</h2>
    <p>Bak hver ${getConfig().domain_dictionary.entity}-profil ligger det, for hvert enkelt felt, en oversikt over hvilken kilde som ga oss verdien og når den sist ble bekreftet &mdash; ikke bare ett samlet "verifisert: ja/nei"-flagg for hele profilen. Vi kaller dette felt-nivå proveniens.</p>
    <p>Dette betyr at en produsents adresse kan være bekreftet mens telefonnummeret fortsatt venter på en ny kilde, eller omvendt. Verifisering skjer felt for felt, ikke alt-eller-ingenting.</p>

    <h2>Kildene vi kryssjekker mot</h2>
    <div class="prov-grid">
      <div class="prov-card">
        <span class="prov-card-icon">&#127974;</span>
        <h3>Brønnøysundregistrene</h3>
        <p>Norges offisielle foretaksregister &mdash; juridisk navn, organisasjonsnummer, registrert adresse og forretningsstatus.</p>
      </div>
      <div class="prov-card">
        <span class="prov-card-icon">&#127793;</span>
        <h3>Debio</h3>
        <p>Norges kontrollorgan for økologisk produksjon. ${escapeHtml(debioProcessText("no"))}</p>
      </div>
      <div class="prov-card">
        <span class="prov-card-icon">&#128205;</span>
        <h3>Google Places</h3>
        <p>Offentlig oppføringsdata &mdash; adresse, telefon og åpningstider slik de er rapportert til Google.</p>
      </div>
      <div class="prov-card">
        <span class="prov-card-icon">&#127760;</span>
        <h3>Produsentens egen side</h3>
        <p>Produsentens egen hjemmeside eller offisielle Facebook-side &mdash; foretrukket kilde for produkt- og beskrivelsestekst.</p>
      </div>
    </div>
    <p>En produsent kan også bekrefte et felt direkte (vi kaller dette eierbekreftet); det teller alene, uten at det trengs en ny kilde i tillegg.</p>

    <h2>Slik blir et felt "bekreftet"</h2>
    <p>For feltene kundene er mest avhengige av for faktisk å finne og kontakte en ${getConfig().domain_dictionary.entity} &mdash; adresse og telefonnummer &mdash; krever vi at minst to uavhengige kilder av høy kvalitet er enige om samme verdi (for eksempel foretaksregisteret og produsentens egen hjemmeside, eller Google Places og en offisiell Facebook-side) før vi behandler feltet som bekreftet. Små formateringsforskjeller (som "+47 911 22 333" vs. "91122333") regnes ikke som uenighet.</p>
    <p>En verdi som bare én kilde har oppgitt, blir ikke stemplet som bekreftet &mdash; den flagges for at et menneske skal sjekke den, i stedet for å bli stille markert som verifisert.</p>
    <p><strong>KI-gjetninger er aldri nok alene.</strong> Verdier utledet av heuristikk &mdash; en gjettet produktkategori, en sesongantakelse, et generisk søkeresultat &mdash; telles eksplisitt ikke som bevis. De kan være et utgangspunkt under datainnsamling, men kan aldri alene gjøre et felt "bekreftet".</p>

    <h2>Fanger opp forvekslede selskaper</h2>
    <p>To ulike selskaper deler noen ganger bygning, eller en berikelsesrunde henter ved en feil inn detaljer fra en nabobedrift. Vi kjører en domenesammenheng-sjekk som sammenligner en produsents oppgitte nettside og e-post mot profil-URL-en, slik at data som tilhører ett selskap ikke havner på et annet selskaps profil.</p>

    <h2>Hva skjer når data ikke kan bekreftes ennå</h2>
    <p>Produsenter der de viktigste feltene har bestått kryssjekkingen, prioriteres i søkeresultatene &mdash; men selve kryssjekkingen gir ikke noe merke på profilen. Det eneste merket vi viser fram er <span class="prov-badge-demo">&#10003; Verifisert av eier</span>, og det settes bare når eieren selv har bekreftet profilen sin, ikke av kryssjekkingen. Produsenter der dataene fortsatt venter på en ny bekreftende kilde, forblir fullt synlige på plattformen &mdash; de skjules ikke &mdash; mens feltet det gjelder ligger i en gjennomgangskø for at et menneske skal sjekke det, i stedet for å vises som bekreftet.</p>

    <div class="prov-note">
      <p>Etter hvert som forventningene til åpenhet rundt KI og datagrunnlag øker i Europa, mener vi at å vise selve verifiseringsarbeidet vårt &mdash; fremfor en markedsføringspåstand &mdash; er god praksis. Denne siden beskriver hva verifiseringsløpet vårt faktisk gjør i dag; det er ikke en påstand om sertifisering eller samsvar med noe bestemt regelverk.</p>
    </div>

    <p>Nysgjerrig på resten av plattformen? Se <a href="${localizedPath("/teknologi", lang)}">hvordan det fungerer teknisk</a> eller <a href="${localizedPath("/om", lang)}">hvorfor vi bygger dette</a>.</p>
  </section>`;

  res.send(shell(
    t(lang, "provenance.title"),
    t(lang, "provenance.description"),
    content,
    { canonical: `${BASE_URL}${localizedPath("/proveniens", lang)}`, extraCss: PROV_CSS, lang, pathForAlternate: "/proveniens" }
  ));
});


// ═══════════════════════════════════════════════════════════════
// GET /:city — City page
// ═══════════════════════════════════════════════════════════════

const CITY_CSS = `
  .city-hero { background: var(--green-50); padding: 40px 24px; }
  .city-hero h1 { font-size: 2rem; font-weight: 800; color: var(--charcoal); margin-bottom: 6px; }
  .city-hero p { font-size: 1rem; color: var(--g500); }
  .city-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(300px, 1fr)); gap: 16px; }
  @media (max-width: 768px) { .city-grid { grid-template-columns: 1fr; } }
`;

// ─── Fylke-named place pages ────────────────────────────────────────────────
// dev-request 2026-10-17-integrasjonstest-oppfolging, I-E (SD-02). The place
// route lists the producers whose `city` slugs to the requested slug. Some
// `agents.city` values are a fylke name (live: Vestland, Akershus, Vestfold,
// Agder, Troms; city-normalizer.ts documents this pollution), so /vestland was
// a "city" page holding the one producer whose city reads "Vestland" (Aarvik
// Gård, whose address is in Fredrikstad), and its FAQPage stated "Det er 1
// lokale produsenter registrert i Vestland-området" as fact.
//
// A slug that names a current fylke now renders a fylke page: the producers
// whose own place lies in that fylke. The rule is producerPlaceFylke()
// (services/producer-fylke.ts): the SSB kommune table, the curated town table
// and Posten's register. When they disagree (Bø, Os: the same name in two
// fylker) or none knows the name, the producer is not placed; it is never
// guessed. A city value that is
// itself a fylke name says nothing about where in the fylke the producer is
// (and was wrong for Aarvik), so it places no one. Oslo is both a fylke and a
// city and keeps its city page.
//
// A name match alone is not enough either (review B1 on lokal#1109):
// `agents.city` is a place, not a kommune. A read-only check of every live
// place page against Kartverket's point lookup found "Sande" (every live
// producer is in Sande i Vestfold) placed in Møre og Romsdal, "Nes" (Nes på
// Hedmark, Nes i Ådal) in Akershus, and producers whose coordinate lies far
// from their city (a "Hamar" producer in Rana). So the producer's own
// coordinate vetoes a placement outside the fylke's bounding box
// (services/fylke-bounds.ts). For a name that is also a place in another
// fylke (Nes, Sande, Hemnes, Osen, Åmot) the coordinate must lie in that
// kommune's own box, and without one the producer is not placed. A missing or
// implausible coordinate (0/0) says nothing, so the name decides as before.
//
// placeSlugsForCity() is the one predicate for the route and the sitemap, so
// the sitemap lists exactly the place pages that have producers.

export { producerPlaceFylke };

// The 2020-2023 merged names (Viken, Vestfold og Telemark, Troms og Finnmark)
// are no longer fylker. EQUIVALENCE_CLASSES lists each merged name first.
const LEGACY_MERGED_FYLKER: ReadonlySet<string> = new Set(EQUIVALENCE_CLASSES.map((cls) => cls[0]));

const ownPlaceSlugCache = new Map<string, string | null>();
const fylkePageSlugCache = new Map<string, string | null>();

/**
 * The current fylke a place slug names ("vestland" -> "Vestland",
 * "more-og-romsdal" -> "Møre og Romsdal"), or null for every other slug:
 * a city, an old name ("hordaland", "viken"), a spelling that is not the
 * fylke's own slug, and "oslo", which stays a city page.
 */
export function fylkeForPlaceSlug(slug: string): string | null {
  const fylke = normaliseFylke(slug);
  if (!fylke || slugify(fylke) !== slug || LEGACY_MERGED_FYLKER.has(fylke)) return null;
  return placeByName(fylke).fylke ? null : fylke;
}

/** The page slug of a fylke ("Møre og Romsdal" -> "more-og-romsdal"), or null for Oslo, which has none. */
function fylkePageSlug(fylke: string): string | null {
  let slug = fylkePageSlugCache.get(fylke);
  if (slug === undefined) {
    slug = fylkeForPlaceSlug(slugify(fylke)) === fylke ? slugify(fylke) : null;
    fylkePageSlugCache.set(fylke, slug);
  }
  return slug;
}

/**
 * The place pages a producer is listed on: the city page of its `city` value,
 * unless the value is a fylke name, and the page of the fylke it is placed in
 * (producerPlaceFylke(), with its coordinate).
 */
export function placeSlugsForCity(city: string | null | undefined, coord?: PlaceCoord): readonly string[] {
  const raw = typeof city === "string" ? city : "";
  let own = ownPlaceSlugCache.get(raw);
  if (own === undefined) {
    const slug = slugify(raw);
    own = slug && !fylkeForPlaceSlug(slug) ? slug : null;
    ownPlaceSlugCache.set(raw, own);
  }
  const slugs: string[] = own ? [own] : [];
  const fylke = producerPlaceFylke(raw, coord);
  const fylkeSlug = fylke ? fylkePageSlug(fylke) : null;
  if (fylkeSlug) slugs.push(fylkeSlug);
  return slugs;
}

// ─── Visible FAQ on producer and place pages ────────────────────────────────
// dev-request 2026-10-17-integrasjonstest-oppfolging, I-E (SD-01): the FAQPage
// JSON-LD had no visible counterpart. The section is rendered from the same
// FAQPage object the page serialises. buildProducerFaqJsonLd() and
// buildCityFaqJsonLd() write Norwegian on every page (no language parameter;
// SD-10 is a separate finding), so on /en and /sv the section says lang="nb".
function rfbFaqSectionHtml(faqJsonLd: unknown, lang: Lang): string {
  return renderFaqSection(faqPairsFromJsonLd(faqJsonLd), {
    heading: "Ofte stilte spørsmål",
    lang: lang === "no" ? undefined : "nb",
  });
}

// Styles for rfbFaqSectionHtml(), added only to a page that renders it.
const FAQ_SECTION_CSS = `
  .faq { max-width: 1080px; margin: 0 auto; padding: 32px 24px 48px; }
  .faq h2 { font-size: 1.2rem; font-weight: 700; color: var(--green-700); margin-bottom: 14px; letter-spacing: -0.2px; }
  .faq-item { max-width: 760px; margin-bottom: 16px; }
  .faq-item h3 { font-size: 1rem; font-weight: 700; color: var(--charcoal); margin-bottom: 4px; }
  .faq-item p { font-size: 0.92rem; color: var(--g700); line-height: 1.6; margin: 0; }
  @media (max-width: 560px) { .faq { padding: 24px 16px 40px; } }
`;

// ═══════════════════════════════════════════════════════════════
// GET /kategori and /kategori/:slug — Salgskanal (sales-channel) pages
// dev-request 2026-07-06-rfb-salgskanal-kategorier, public-facing slice
// (work item 3). Browsable by HOW you get the goods; membership is the
// auto-derived agent_salgskanal set (work items 1-2, already shipped).
// ═══════════════════════════════════════════════════════════════

const SALGSKANAL_CSS = `
  .sk-hero { background: var(--green-50); padding: 40px 24px 28px; }
  .sk-hero .container { max-width: 1100px; margin: 0 auto; }
  .sk-hero .sk-emoji { font-size: 2.6rem; display: block; margin-bottom: 8px; }
  .sk-hero h1 { font-size: 1.9rem; font-weight: 800; color: var(--charcoal); margin-bottom: 8px; }
  .sk-hero p { color: var(--g600, #4b5563); font-size: 1rem; max-width: 640px; }
  .sk-count { display: inline-block; margin-top: 12px; padding: 4px 12px; background: var(--white); border: 1px solid var(--g100); border-radius: 14px; font-size: 0.85rem; font-weight: 600; color: var(--green-700); }
  .sk-crumbs { max-width: 1100px; margin: 0 auto; padding: 14px 24px 0; font-size: 0.82rem; color: var(--g500); }
  .sk-crumbs a { color: var(--green-700); text-decoration: none; }
  .sk-grid { max-width: 1100px; margin: 0 auto; padding: 28px 24px 56px; display: grid; grid-template-columns: repeat(auto-fill, minmax(300px, 1fr)); gap: 16px; }
  .sk-empty { max-width: 640px; margin: 0 auto; padding: 48px 24px; text-align: center; color: var(--g500); }
  .sk-index-grid { max-width: 1100px; margin: 0 auto; padding: 28px 24px 56px; display: grid; grid-template-columns: repeat(auto-fill, minmax(220px, 1fr)); gap: 16px; }
  .sk-cat-card { background: var(--white); border-radius: var(--r-lg); padding: 22px 20px; border: 1px solid var(--g100); transition: all 0.3s; text-decoration: none; color: var(--charcoal); display: block; }
  .sk-cat-card:hover { transform: translateY(-2px); box-shadow: var(--shadow-md); border-color: var(--green-100); text-decoration: none; }
  .sk-cat-emoji { font-size: 2rem; display: block; margin-bottom: 8px; }
  .sk-cat-name { font-weight: 700; font-size: 1.05rem; margin-bottom: 4px; }
  .sk-cat-desc { font-size: 0.82rem; color: var(--g500); line-height: 1.4; margin-bottom: 8px; }
  .sk-cat-count { font-size: 0.78rem; font-weight: 600; color: var(--green-700); }
  @media (max-width: 768px) { .sk-grid { grid-template-columns: 1fr; } }
`;

// GET /kategori — index of all sales-channel categories.
router.get("/kategori", (req: Request, res: Response) => {
  const lang = req.lang;
  try {
    const { byCategory, counts } = loadSalgskanalMembers();
    const ordered = [...SALGSKANAL_CATEGORY_SLUGS].sort(
      (a, b) => (counts[b] || 0) - (counts[a] || 0),
    );

    const cards = ordered
      .map((slug) => {
        const d = SALGSKANAL_DISPLAY[slug];
        const n = counts[slug] || 0;
        const intro = lang === "en" ? d.introEn : d.introNo;
        const countLabel = lang === "en"
          ? `${n} producer${n === 1 ? "" : "s"}`
          : `${n} produsent${n === 1 ? "" : "er"}`;
        return `<a href="${localizedPath("/kategori/" + slug, lang)}" class="sk-cat-card">
          <span class="sk-cat-emoji">${d.emoji}</span>
          <div class="sk-cat-name">${escapeHtml(SALGSKANAL_CATEGORY_NAMES[slug])}</div>
          <div class="sk-cat-desc">${escapeHtml(intro)}</div>
          <div class="sk-cat-count">${escapeHtml(countLabel)} →</div>
        </a>`;
      })
      .join("");

    const title = lang === "en"
      ? "Sales channels — how to buy local food | " + getConfig().display_name
      : "Salgskanaler — slik får du varene | " + getConfig().display_name;
    const desc = lang === "en"
      ? "Browse Norwegian food producers by sales channel: self-picking, farm shop, home delivery, farm café, and REKO-ring."
      : "Bla i norske matprodusenter etter salgskanal: selvplukk, gårdsbutikk, hjemlevering, gårdskafé og REKO-ring.";
    const h1 = lang === "en" ? "Browse by sales channel" : "Bla etter salgskanal";
    const lede = lang === "en"
      ? "Find local producers by how you actually get the goods — not just what they sell."
      : "Finn lokale produsenter etter hvordan du faktisk får tak i varene — ikke bare hva de selger.";

    const jsonLd = {
      "@context": "https://schema.org",
      "@type": "CollectionPage",
      name: h1,
      description: desc,
      url: BASE_URL + localizedPath("/kategori", lang),
      hasPart: ordered.map((slug) => ({
        "@type": "CollectionPage",
        name: SALGSKANAL_CATEGORY_NAMES[slug],
        url: BASE_URL + localizedPath("/kategori/" + slug, lang),
      })),
    };

    const links = lang === "no"
      ? pageLinks((i) => linkBlock("Varer", nationalLinks(i)) + linkBlock("Fylker", fylkePlaces(i.places).map(placeLink)))
      : "";
    const newLook = inNewLook(lang, isRfbListerV2Enabled());
    const newLang = sideLang(lang);
    const content = newLook ? renderRfbListeV2({
      ...listPageWords(newLang),
      crumbs: [listHome(newLang)],
      here: lang === "en" ? "Sales channels" : "Salgskanaler",
      headingHtml: escapeHtml(h1),
      lines: [escapeHtml(lede)],
      rows: [],
      beforeHtml: `<ul class="li2-kanaler">${ordered.map((slug) => {
        const n = counts[slug] || 0;
        return `<li><a href="${localizedPath("/kategori/" + slug, lang)}"><b>${escapeHtml(SALGSKANAL_CATEGORY_NAMES[slug])}</b> <span>${escapeHtml(lang === "en" ? SALGSKANAL_DISPLAY[slug].introEn : SALGSKANAL_DISPLAY[slug].introNo)}</span> <small>${n} ${lang === "en" ? `producer${n === 1 ? "" : "s"}` : `produsent${n === 1 ? "" : "er"}`}</small></a></li>`;
      }).join("")}</ul>`,
      afterHtml: links,
    }) : `
    <section class="sk-hero">
      <div class="container">
        <h1>${escapeHtml(h1)}</h1>
        <p>${escapeHtml(lede)}</p>
      </div>
    </section>
    <div class="sk-index-grid">${cards}</div>${links}`;

    void byCategory; // members not needed on the index page
    res.send(shell(title, desc, content, {
      canonical: BASE_URL + localizedPath("/kategori", lang),
      jsonLd,
      extraCss: (newLook ? rfbListerV2Css() : SALGSKANAL_CSS) + (links ? pageLinksCss(newLook) : ""),
      lang,
      pathForAlternate: "/kategori",
      ...(newLook ? { preloads: nyeForsiderPreloads() } : {}),
    }));
  } catch (err) {
    console.error("SEO /kategori error:", err);
    res.status(500).send(lang === "en" ? "Internal error" : "Intern feil");
  }
});

// GET /kategori/:slug — producers in one sales-channel category.
router.get("/kategori/:slug", (req: Request, res: Response) => {
  const lang = req.lang;
  const slug = String(req.params.slug || "").toLowerCase();

  if (!isSalgskanalSlug(slug)) {
    return res.status(404).send(shell(
      lang === "en" ? "Unknown category" : "Ukjent kategori",
      lang === "en" ? "Unknown sales-channel category." : "Ukjent salgskanal-kategori.",
      `<div class="sk-empty">
        <h1 style="font-size:1.6rem;margin-bottom:12px;">${lang === "en" ? "Unknown category" : "Ukjent kategori"} “${escapeHtml(slug)}”</h1>
        <p><a href="${localizedPath("/kategori", lang)}">${lang === "en" ? "See all sales channels" : "Se alle salgskanaler"}</a></p>
      </div>`,
      {
        robots: "noindex, follow",
        lang,
        // dev-request 2026-07-28-rfb-404-indexerbar-og-sitemap-duplikater: self-canonical,
        // not the shell() BASE_URL default — a 404 must never claim the homepage as its
        // canonical URL. encodeURIComponent: `slug` is unvalidated req.params input and
        // shell() interpolates canonicalUrl into the <link> href with NO HTML-attribute
        // escaping (seo.ts's own `canonicalUrl` usage) — round-1 independent review
        // (fresh context) caught a reflected-XSS sink here before this shipped.
        canonical: BASE_URL + localizedPath("/kategori/" + encodeURIComponent(slug), lang),
        side: { kind: "tomt" },
      },
    ));
  }

  try {
    const { byCategory, counts } = loadSalgskanalMembers();
    const members = applyPublishedTranslations(byCategory.get(slug) || [], lang);
    const n = counts[slug] || 0;
    const d = SALGSKANAL_DISPLAY[slug];
    const name = SALGSKANAL_CATEGORY_NAMES[slug];
    const intro = lang === "en" ? d.introEn : d.introNo;

    const countLabel = lang === "en"
      ? `${n} producer${n === 1 ? "" : "s"}`
      : `${n} produsent${n === 1 ? "" : "er"}`;

    const newLook = inNewLook(lang, isRfbListerV2Enabled());
    const newLang = sideLang(lang);
    const rows = newLook ? members.map(listRow(newLang)) : [];
    const cards = newLook ? "" : members.map((a: any) => producerCard(a, undefined, lang)).join("");
    const emptyText = lang === "en"
      ? "No producers listed here yet — this page fills in automatically as producers mention this channel in their profile."
      : "Ingen produsenter her ennå — siden fylles automatisk etter hvert som produsenter nevner denne kanalen i profilen sin.";
    const body = members.length > 0
      ? `<div class="sk-grid">${cards}</div>`
      : `<div class="sk-empty"><p>${emptyText}</p></div>`;

    // «gårdsutsalg» is searched for as often as «gårdsbutikk», and is the same page.
    const title = lang === "no" && slug === "gardsbutikk" ? `Gårdsutsalg og gårdsbutikker i Norge — ${countLabel}` : `${name} — ${countLabel} | ${getConfig().display_name}`;
    const metaDesc = `${intro} ${countLabel}.`;

    const jsonLd = {
      "@context": "https://schema.org",
      "@type": "CollectionPage",
      name,
      description: intro,
      url: BASE_URL + localizedPath("/kategori/" + slug, lang),
      mainEntity: {
        "@type": "ItemList",
        numberOfItems: members.length,
        itemListElement: members.slice(0, 100).map((a: any, i: number) => ({
          "@type": "ListItem",
          position: i + 1,
          url: BASE_URL + localizedPath("/produsent/" + slugify(a.name), lang),
          name: a.name,
        })),
      },
    };

    const crumbLabel = lang === "en" ? "Sales channels" : "Salgskanaler";
    const goodsLinks = nationalGoodsLinks(lang);
    const content = newLook ? renderRfbListeV2({
      ...listPageWords(newLang),
      crumbs: [listHome(newLang), { name: crumbLabel, href: localizedPath("/kategori", lang) }],
      here: name,
      headingHtml: escapeHtml(name),
      lines: [escapeHtml(intro), escapeHtml(countLabel)],
      afterHtml: goodsLinks,
      beforeHtml: norwegianTextsNote(rows),
      rows,
      emptyHtml: `<p>${emptyText}</p>`,
      wholeArea: true,
    }) : `
    <div class="sk-crumbs"><a href="${localizedPath("/kategori", lang)}">${escapeHtml(crumbLabel)}</a> › ${escapeHtml(name)}</div>
    <section class="sk-hero">
      <div class="container">
        <span class="sk-emoji">${d.emoji}</span>
        <h1>${escapeHtml(name)}</h1>
        <p>${escapeHtml(intro)}</p>
        <div class="sk-count">${escapeHtml(countLabel)}</div>
      </div>
    </section>
    ${body}${goodsLinks}`;

    // GEO: BreadcrumbList JSON-LD (dev-request 2026-09-24-ai-sok-bli-svaret-rfb,
    // slice B3) — mirrors the visible .sk-crumbs nav above exactly: Forside/Home
    // › Salgskanaler (index) › this category. Purely additive alongside the
    // existing CollectionPage jsonLd (own <script> tag via shell()'s array
    // rendering — see rfb-bm-event-jsonld.test.ts for that convention).
    const breadcrumbJsonLd = buildBreadcrumbJsonLd([
      { name: t(lang, "nav.home"), url: `${BASE_URL}${localizedPath("/", lang)}` },
      { name: crumbLabel, url: BASE_URL + localizedPath("/kategori", lang) },
      { name, url: BASE_URL + localizedPath("/kategori/" + slug, lang) },
    ]);

    recordAiPageDelivery(req, res, "ai_page_list", members.map((a: any) => a.id));
    res.send(shell(title, metaDesc, content, {
      canonical: BASE_URL + localizedPath("/kategori/" + slug, lang),
      jsonLd: [jsonLd, breadcrumbJsonLd],
      extraCss: (newLook ? rfbListerV2Css() : SALGSKANAL_CSS) + (goodsLinks ? pageLinksCss(newLook) : ""),
      lang,
      pathForAlternate: "/kategori/" + slug,
      ...(newLook ? { preloads: nyeForsiderPreloads() } : {}),
    }));
  } catch (err) {
    console.error("SEO /kategori/:slug error:", err);
    res.status(500).send(lang === "en" ? "Internal error" : "Intern feil");
  }
});

// ═══════════════════════════════════════════════════════════════
// GET /mat/:kategori/:sted — produkt×sted landing pages
// dev-request 2026-09-24-ai-sok-bli-svaret-rfb, slice B6. The pattern of
// Opplevagent's /kategori/:category/:kommune (one gate for route + sitemap,
// answer-first opening, FAQPage) on the RFB catalogue; the taxonomy, the gate
// and the text builders live in services/rfb-mat-landing.ts. Behind
// RFB_MAT_LANDING_ENABLED (default off: the route falls through to the normal
// 404 and the sitemap has no /mat/ entries). `/kategori/<slug>` stays the
// sales-channel page.
// ═══════════════════════════════════════════════════════════════

/**
 * The producers a /mat page may list and count: the public list surfaces'
 * set (getActiveAgents(): active, vetted, listable, non-umbrella, not
 * delisted), minus a non-producer role (the /produsent role gate), the
 * owner's visibility.profile / visibility.search_engines choices (empty
 * unless OWNER_FEATURES_ENFORCE is on), and the slugs the sitemap leaves out
 * because /produsent/<slug> would 404.
 */
function matLandingBaseAgents(): any[] {
  const hidden = new Set<string>([...ownerHiddenAgentIds("profile"), ...ownerHiddenAgentIds("search_engines")]);
  return marketplaceRegistry.getActiveAgents().filter((a: any) => {
    if (failsProducerRoleGate(a.role, false)) return false;
    if (hidden.has(a.id)) return false;
    const slug = slugify(String(a.name || ""));
    return slug.length >= 2 && !SITEMAP_EXCLUDED_PRODUCER_SLUGS.has(slug);
  });
}

/** Ids among `ids` that have an agent_knowledge row — one query. */
function matLandingKnowledgeIds(ids: readonly string[]): Set<string> {
  if (ids.length === 0) return new Set();
  const rows = getDb()
    .prepare(`SELECT agent_id FROM agent_knowledge WHERE agent_id IN (${ids.map(() => "?").join(",")})`)
    .all(...ids) as Array<{ agent_id: string }>;
  return new Set(rows.map((r) => r.agent_id));
}

/**
 * THE gate for /mat/<kategori>/<sted>: the combinations the route serves and
 * the sitemap lists, each with its listed producers. A producer counts when it
 * passes matLandingBaseAgents() and would get a producer page in the sitemap
 * (WO-17: a knowledge row or a claim); a combination is kept when
 * isMatLandingComboIndexable() holds for that count. One registry pass and one
 * knowledge lookup per call — no query per combination. `knowledgeIds` lets
 * the sitemap reuse the knowledge rows it has already read.
 */
function matLandingGatedCombos(opts: {
  only?: { categorySlug: string; placeSlug: string };
  knowledgeIds?: (ids: readonly string[]) => Set<string>;
} = {}): MatLandingCombo<any>[] {
  const combos = collectMatLandingCombos(matLandingBaseAgents(), {
    categoriesOf: (a: any) => a.categories,
    placeSlugsOf: (a: any) => placeSlugsForCity(a.city || a.location?.city || "", a.location),
    only: opts.only,
  });
  const candidates = new Set<any>();
  for (const c of combos.values()) for (const a of c.producers) candidates.add(a);
  const listable = matLandingListable([...candidates], opts.knowledgeIds);
  const out: MatLandingCombo<any>[] = [];
  for (const c of combos.values()) {
    const producers = c.producers.filter((a: any) => listable.has(a.id));
    if (isMatLandingComboIndexable(producers.length)) out.push({ ...c, producers });
  }
  return out.sort((x, y) => matLandingPath(x.category.slug, x.placeSlug).localeCompare(matLandingPath(y.category.slug, y.placeSlug)));
}

/** The place in the title of /mat/<vare>/<sted>: the fylke, or the place as its first producer writes it. */
function matPlaceName(placeSlug: string, producers: readonly any[]): string {
  const first = producers[0];
  return fylkeForPlaceSlug(placeSlug) ?? String(first?.city || first?.location?.city || placeSlug);
}

/** The ids among `agents` with a producer page in the sitemap: a knowledge row or a claim (WO-17). */
function matLandingListable(agents: readonly any[], knowledgeIds = matLandingKnowledgeIds): Set<string> {
  const known = knowledgeIds(agents.map((a) => a.id));
  return new Set(agents.filter((a) => known.has(a.id) || !!(a.claimed_by_user_id ?? a.claimed_by)).map((a) => a.id));
}

/**
 * The gate for /mat/<kategori>, the same goods in the whole country: the same producers and the
 * same threshold as the place pages, in the order of every list without a search
 * (getActiveAgents(), described on «Slik rangerer vi»).
 */
function matNationalGated(opts: {
  only?: string;
  knowledgeIds?: (ids: readonly string[]) => Set<string>;
} = {}): Array<{ category: MatCategory; producers: any[] }> {
  const byCategory = new Map<MatCategory, any[]>();
  for (const a of matLandingBaseAgents()) {
    for (const cat of matCategoriesOf(a.categories)) {
      if (opts.only && cat.slug !== opts.only) continue;
      if (!byCategory.has(cat)) byCategory.set(cat, []);
      byCategory.get(cat)!.push(a);
    }
  }
  const listable = matLandingListable([...new Set([...byCategory.values()].flat())], opts.knowledgeIds);
  return MAT_CATEGORIES.map((category) => ({
    category,
    producers: (byCategory.get(category) ?? []).filter((a) => listable.has(a.id)),
  })).filter((c) => isMatLandingComboIndexable(c.producers.length));
}

// ─── Links between the place pages and the /mat pages ───────────────────────
// A2A dev-request 2026-12-24-rfb-internlenker-og-landssider-per-vare. Which
// pages to link to is decided in services/rfb-place-links.ts; here are the
// producers behind it, and the blocks. Norwegian pages only, as the /mat pages.

interface PlaceLinkIndex {
  places: Map<string, PlaceEntry>;
  goods: GoodsAtPlace[];
  national: Array<{ category: MatCategory; producers: number }>;
}

/** One index for all pages, rebuilt at most this often: a new page is linked to within that time. */
const PLACE_LINK_INDEX_TTL_MS = 10 * 60 * 1000;
let placeLinkIndexCache: { db: unknown; at: number; index: PlaceLinkIndex } | null = null;

export function __resetPlaceLinkIndexForTesting(): void {
  placeLinkIndexCache = null;
}

function placeLinkIndex(): PlaceLinkIndex {
  const db = getDb();
  if (placeLinkIndexCache && placeLinkIndexCache.db === db && Date.now() - placeLinkIndexCache.at < PLACE_LINK_INDEX_TTL_MS) {
    return placeLinkIndexCache.index;
  }
  const city = (a: any): string => a.city || a.location?.city || "";
  const mat = isRfbMatLandingEnabled();
  const index: PlaceLinkIndex = {
    places: buildPlaceEntries(marketplaceRegistry.getActiveAgents() as any[], {
      city,
      coord: (a) => a.location,
      slugsOf: (a) => placeSlugsForCity(city(a), a.location),
      fylkeOf: fylkeForPlaceSlug,
    }),
    goods: mat ? matLandingGatedCombos().map((c) => ({ category: c.category, placeSlug: c.placeSlug, placeName: matPlaceName(c.placeSlug, c.producers), producers: c.producers.length })) : [],
    national: mat ? matNationalGated().map((c) => ({ category: c.category, producers: c.producers.length })) : [],
  };
  placeLinkIndexCache = { db, at: Date.now(), index };
  return index;
}

interface PageLink { href: string; text: string; producers: number }

const placeLink = (p: PlaceEntry): PageLink => ({ href: `/${p.slug}`, text: p.name, producers: p.producers });

function linkBlock(headingHtml: string, links: readonly PageLink[]): string {
  if (links.length === 0) return "";
  return `<section class="rl"><h2>${headingHtml}</h2><ul>${links
    .map((l) => `<li><a href="${escapeHtml(l.href)}">${escapeHtml(l.text)} <small>${l.producers}</small></a></li>`)
    .join("")}</ul></section>`;
}

/** A page without its links is better than no page: a failed index prints nothing. */
function pageLinks(build: (i: PlaceLinkIndex) => string): string {
  if (!isRfbPlaceLinksEnabled()) return "";
  try {
    return build(placeLinkIndex());
  } catch (e) {
    console.error("[seo links] failed:", e);
    return "";
  }
}

const goodsAt = (i: PlaceLinkIndex, placeSlug: string, notCategory?: string): PageLink[] =>
  i.goods
    .filter((g) => g.placeSlug === placeSlug && g.category.slug !== notCategory)
    .map((g) => ({ href: matLandingPath(g.category.slug, placeSlug), text: g.category.label, producers: g.producers }));

/** /<sted>: the goods found there, and the places in the fylke or around the place. */
function placePageLinks(placeSlug: string, placeName: string): string {
  return pageLinks((i) => {
    const here = `<span translate="no">${escapeHtml(placeName)}</span>`;
    const place = i.places.get(placeSlug);
    const parent = place?.parent ? i.places.get(place.parent) : undefined;
    const around = place?.fylke
      ? linkBlock(`Steder i ${here}`, placesInFylke(i.places, placeSlug).map(placeLink))
      : linkBlock("Steder i nærheten", [...(parent ? [parent] : []), ...nearbyPlaces(i.places, placeSlug)].map(placeLink));
    return linkBlock(`Varer i ${here}`, goodsAt(i, placeSlug)) + around;
  });
}

/** /mat/<vare>/<sted>: other goods there, and the same goods elsewhere. */
function goodsPageLinks(category: MatCategory, placeSlug: string, placeName: string): string {
  return pageLinks((i) => {
    const at = (p: PlaceEntry): PageLink => ({
      href: matLandingPath(category.slug, p.slug),
      text: p.name,
      producers: i.goods.find((g) => g.category.slug === category.slug && g.placeSlug === p.slug)!.producers,
    });
    const national = i.national.find((c) => c.category.slug === category.slug);
    return linkBlock(`Andre varer i <span translate="no">${escapeHtml(placeName)}</span>`, goodsAt(i, placeSlug, category.slug)) +
      linkBlock(`${escapeHtml(category.label)} andre steder`, [
        ...(national ? [{ href: matNationalPath(category.slug), text: "Hele Norge", producers: national.producers }] : []),
        ...sameGoodsElsewhere(i.places, i.goods, category.slug, placeSlug).map(at),
      ]);
  });
}

const nationalLinks = (i: PlaceLinkIndex, notCategory?: string): PageLink[] =>
  i.national
    .filter((c) => c.category.slug !== notCategory)
    .map((c) => ({ href: matNationalPath(c.category.slug), text: c.category.label, producers: c.producers }));

/** Links with the goods pages' own titles, without the number, and no heading (B9: no other new text). */
function goodsTitleLinks(links: ReadonlyArray<{ href: string; text: string }>): string {
  if (links.length === 0) return "";
  return `<section class="rl rl-varer"><ul>${links.map((l) => `<li><a href="${escapeHtml(l.href)}">${escapeHtml(l.text)}</a></li>`).join("")}</ul></section>`;
}

/** /produsent/<slug>: the producer's own goods in its own place or fylke, at most three pages. */
function producerGoodsLinks(agent: any, lang: Lang): string {
  if (lang !== "no" || !isRfbGoodsLinksEnabled()) return "";
  return pageLinks((i) => goodsTitleLinks(goodsPagesForProducer(
    i.goods,
    matCategoriesOf(agent.categories).map((c) => c.slug),
    placeSlugsForCity(agent.city || agent.location?.city || "", agent.location),
  ).map((g) => ({ href: matLandingPath(g.category.slug, g.placeSlug), text: `${g.category.label} i ${g.placeName}` }))));
}

/** «/» and /kategori/<slug>: every goods page for the whole country. */
function nationalGoodsLinks(lang: Lang): string {
  if (lang !== "no" || !isRfbGoodsLinksEnabled()) return "";
  return pageLinks((i) => goodsTitleLinks(i.national.map((c) => ({ href: matNationalPath(c.category.slug), text: `${c.category.label} i Norge` }))));
}

/** The new list pages have a column for the text; on the older ones the block sets its own width. */
const pageLinksCss = (inColumn: boolean): string => `${inColumn ? "" : `
  .rl { max-width: 1100px; margin: 0 auto; padding: 0 24px 24px; }`}
  .rl h2 { margin: 0 0 12px; } .rl ul { display: grid; grid-template-columns: repeat(auto-fill, minmax(min(100%, 170px), 1fr)); gap: 0 20px; margin: 0; padding: 0; list-style: none; }
  .rl a { display: flex; align-items: center; justify-content: space-between; gap: 10px; min-height: 46px; border-top: 1px solid #d9d8c6; color: #2D5016; font-weight: 600; text-decoration: none; } .rl a:hover { text-decoration: underline; text-underline-offset: 4px; }
  .rl small { font-size: 15px; font-weight: 500; color: #46553e; }
`;

/** On the front page the block stands on its own between two parts, in line with them. */
const FRONT_PAGE_LINKS_CSS = `
  .v3 .rl-varer { padding: clamp(32px, 4vw, 56px) var(--kant) 0; }
`;

/** Pickup/delivery channel counts for the listed producers (agent_salgskanal), one query; zeros on a failed read. */
function matLandingChannels(ids: readonly string[]): MatLandingChannels {
  const ch: MatLandingChannels = { gardsbutikk: 0, rekoRing: 0, selvplukk: 0, hjemlevering: 0 };
  if (ids.length === 0) return ch;
  try {
    const rows = getDb()
      .prepare(`SELECT DISTINCT agent_id, category_slug FROM agent_salgskanal WHERE agent_id IN (${ids.map(() => "?").join(",")})`)
      .all(...ids) as Array<{ agent_id: string; category_slug: string }>;
    for (const r of rows) {
      if (r.category_slug === "gardsbutikk") ch.gardsbutikk++;
      else if (r.category_slug === "reko-ring") ch.rekoRing++;
      else if (r.category_slug === "selvplukk") ch.selvplukk++;
      else if (r.category_slug === "hjemlevering") ch.hjemlevering++;
    }
  } catch (e) {
    console.warn("[seo /mat] salgskanal read failed:", e);
  }
  return ch;
}

const MAT_LANDING_CSS = `
  .mat-answer { font-size: 1.05rem; color: var(--charcoal); max-width: 760px; line-height: 1.6; margin-top: 8px; }
  .mat-more { max-width: 1100px; margin: 0 auto; padding: 0 24px 24px; font-size: 0.95rem; }
  .mat-more a { color: var(--green-700); }
`;

// GET /mat/:kategori — the same goods in the whole country (A2A dev-request
// 2026-12-24-rfb-internlenker-og-landssider-per-vare): the page over the place
// pages, built from the same texts, with a link to each fylke that has them.
router.get("/mat/:kategori", (req: Request, res: Response, next: any) => {
  if (!isRfbMatLandingEnabled() || (req.lang || "no") !== "no") return next();
  const lang: Lang = "no";
  const rawCat = String(req.params.kategori || "");
  const catSlug = rawCat.toLowerCase();
  const category = matCategoryBySlug(catSlug);
  if (!category) return next();
  try {
    const producers = matNationalGated({ only: catSlug })[0]?.producers;
    if (!producers) return next();
    const path = matNationalPath(catSlug);
    if (rawCat !== catSlug) return res.redirect(301, path);

    const n = producers.length;
    const shown = producers.slice(0, MAT_NATIONAL_MAX_ROWS);
    const producerNames = producers.map((a: any) => String(a.name || ""));
    const channels = matLandingChannels(producers.map((a: any) => a.id));
    const placeName = "Norge";
    const url = BASE_URL + path;
    const answerFirst = buildMatLandingAnswerFirst({ category, placeName, producerNames, channels }) ?? "";
    const faqJsonLd = buildMatLandingFaqJsonLd({ category, placeName, url, producerNames, verifiedCount: producers.filter((a: any) => a.isVerified).length, channels });
    const faqSectionHtml = rfbFaqSectionHtml(faqJsonLd, lang);
    const heading = `${category.label} fra lokale produsenter i ${placeName}`;
    let hasFylker = false;
    const links = pageLinks((i) => {
      const at = new Map(i.goods.filter((g) => g.category.slug === catSlug).map((g) => [g.placeSlug, g.producers]));
      const fylker = fylkePlaces(i.places).filter((p) => at.has(p.slug));
      hasFylker = fylker.length > 0;
      return linkBlock(`${escapeHtml(category.label)} etter fylke`, fylker.map((p) => ({ href: matLandingPath(catSlug, p.slug), text: p.name, producers: at.get(p.slug)! }))) +
        linkBlock("Andre varer", nationalLinks(i, catSlug));
    });
    const partLine = shown.length < n ? `Listen viser ${shown.length} av ${n}.${hasFylker ? " Velg fylke for å se flere." : ""}` : "";

    const jsonLd: object[] = [
      {
        "@context": "https://schema.org",
        "@type": "CollectionPage",
        name: heading,
        description: answerFirst,
        url,
        mainEntity: {
          "@type": "ItemList",
          numberOfItems: n,
          itemListElement: shown.map((a: any, i: number) => ({
            "@type": "ListItem",
            position: i + 1,
            url: BASE_URL + "/produsent/" + slugify(a.name),
            name: a.name,
          })),
        },
      },
      buildBreadcrumbJsonLd([
        { name: t(lang, "nav.home"), url: `${BASE_URL}/` },
        { name: category.label, url },
      ]),
    ];
    if (faqJsonLd) jsonLd.push(faqJsonLd);

    const newLook = isRfbListerV2Enabled();
    const content = newLook ? renderRfbListeV2({
      ...listPageWords("no"),
      crumbs: [listHome("no")],
      here: category.label,
      headingHtml: escapeHtml(heading),
      lines: [escapeHtml(answerFirst), escapeHtml(partLine)],
      rows: shown.map(listRow("no")),
      afterHtml: links,
      faqHtml: faqSectionHtml,
      food: category.key,
    }) : `
    <section class="city-hero">
      <div class="container">
        <div class="bc" style="padding:0 0 12px;"><a href="/">${escapeHtml(t(lang, "nav.home"))}</a><span>/</span>${escapeHtml(category.label)}</div>
        <h1>${escapeHtml(heading)}</h1>
        <p class="mat-answer">${escapeHtml(answerFirst)}</p>
        ${partLine ? `<p>${escapeHtml(partLine)}</p>` : ""}
      </div>
    </section>
    <section class="sec">
      <div class="city-grid">${shown.map((a: any) => producerCard(a, undefined, lang)).join("")}</div>
    </section>
    ${links}${faqSectionHtml}`;

    const metaDesc = `${n} lokale produsenter av ${category.noun} i ${placeName}: ${producerNames.slice(0, 3).join(", ")}${n > 3 ? " m.fl." : ""}. Kontakt produsentene direkte.`;
    recordAiPageDelivery(req, res, "ai_page_list", shown.map((a: any) => a.id));
    res.send(shell(`${category.label} i ${placeName} — ${n} lokale produsenter | ${getConfig().display_name}`, metaDesc, content, {
      canonical: url,
      jsonLd,
      extraCss: (newLook ? rfbListerV2Css() : CITY_CSS + MAT_LANDING_CSS + (faqSectionHtml ? FAQ_SECTION_CSS : "")) + (links ? pageLinksCss(newLook) : ""),
      lang,
      pathForAlternate: path,
      noEnglish: true,
      ...(newLook ? { preloads: nyeForsiderPreloads() } : {}),
    }));
  } catch (err) {
    console.error(`SEO /mat/${catSlug} error:`, err);
    res.status(500).send("Intern feil");
  }
});

router.get("/mat/:kategori/:sted", (req: Request, res: Response, next: any) => {
  if (!isRfbMatLandingEnabled()) return next();
  // Norwegian only: the text is generated in Norwegian, so /en and /sv fall
  // through to the 404 and the page announces no EN alternate.
  const lang: Lang = req.lang || "no";
  if (lang !== "no") return next();
  const rawCat = String(req.params.kategori || "");
  const rawPlace = String(req.params.sted || "");
  const catSlug = rawCat.toLowerCase();
  const placeSlug = rawPlace.toLowerCase();
  const category = matCategoryBySlug(catSlug);
  if (!category || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(placeSlug)) return next();

  let combo: MatLandingCombo<any> | undefined;
  try {
    combo = matLandingGatedCombos({ only: { categorySlug: catSlug, placeSlug } })[0];
  } catch (e) {
    console.error(`[seo /mat] ${catSlug}/${placeSlug} gate failed:`, e);
    return next();
  }
  if (!combo) return next(); // unknown or below the gate: 404, never listed
  const path = matLandingPath(catSlug, placeSlug);
  // Upper-case variants of a served page: one canonical URL.
  if (rawCat !== catSlug || rawPlace !== placeSlug) return res.redirect(301, path);

  try {
    const producers = combo.producers;
    const n = producers.length;
    const placeName = matPlaceName(placeSlug, producers);
    const producerNames = producers.map((a: any) => String(a.name || ""));
    const verifiedCount = producers.filter((a: any) => a.isVerified).length;
    const channels = matLandingChannels(producers.map((a: any) => a.id));
    const url = BASE_URL + path;

    const answerFirst = buildMatLandingAnswerFirst({ category, placeName, producerNames, channels })
      || `${category.label} i ${placeName}.`;
    const faqJsonLd = buildMatLandingFaqJsonLd({ category, placeName, url, producerNames, verifiedCount, channels });
    const faqSectionHtml = rfbFaqSectionHtml(faqJsonLd, lang);

    const collectionJsonLd = {
      "@context": "https://schema.org",
      "@type": "CollectionPage",
      name: `${category.label} i ${placeName}`,
      description: answerFirst,
      url,
      mainEntity: {
        "@type": "ItemList",
        numberOfItems: n,
        itemListElement: producers.slice(0, 100).map((a: any, i: number) => ({
          "@type": "ListItem",
          position: i + 1,
          url: BASE_URL + "/produsent/" + slugify(a.name),
          name: a.name,
        })),
      },
    };
    const placeUrl = BASE_URL + "/" + placeSlug;
    const breadcrumbJsonLd = buildBreadcrumbJsonLd([
      { name: t(lang, "nav.home"), url: `${BASE_URL}/` },
      { name: placeName, url: placeUrl },
      { name: category.label, url },
    ]);
    const jsonLd: object[] = [collectionJsonLd, breadcrumbJsonLd];
    if (faqJsonLd) jsonLd.push(faqJsonLd);

    const placeHtml = `<span translate="no">${escapeHtml(placeName)}</span>`;
    const links = goodsPageLinks(category, placeSlug, placeName);
    const newLook = isRfbListerV2Enabled();
    const cards = newLook ? "" : producers.map((a: any) => producerCard(a, undefined, lang)).join("");
    const content = newLook ? renderRfbListeV2({
      ...listPageWords("no"),
      crumbs: [listHome("no"), { name: placeName, href: `/${placeSlug}` }],
      here: category.label,
      headingHtml: `${escapeHtml(category.label)} fra lokale produsenter i <em translate="no">${escapeHtml(placeName)}</em>`,
      lines: [escapeHtml(answerFirst)],
      rows: producers.map(listRow("no")),
      afterHtml: `<p class="li2-videre"><a href="/${placeSlug}">Alle lokale produsenter i ${placeHtml}</a></p>` + links,
      faqHtml: faqSectionHtml,
      wholeArea: true,
      food: category.key,
    }) : `
    <section class="city-hero">
      <div class="container">
        <div class="bc" style="padding:0 0 12px;"><a href="/">${escapeHtml(t(lang, "nav.home"))}</a><span>/</span><a href="/${placeSlug}">${escapeHtml(placeName)}</a><span>/</span>${escapeHtml(category.label)}</div>
        <h1>${escapeHtml(category.label)} fra lokale produsenter i ${placeHtml}</h1>
        <p class="mat-answer">${escapeHtml(answerFirst)}</p>
      </div>
    </section>
    <section class="sec">
      <div class="city-grid">${cards}</div>
    </section>
    <div class="mat-more"><a href="/${placeSlug}">Alle lokale produsenter i ${placeHtml} →</a></div>${links}${faqSectionHtml ? `\n    ${faqSectionHtml}` : ""}`;

    const shownNames = producerNames.slice(0, 3);
    const metaDesc = `${n} lokale produsenter av ${category.noun} i ${placeName}: ${shownNames.join(", ")}${n > shownNames.length ? " m.fl." : ""}. Kontakt produsentene direkte.`;
    const title = `${category.label} i ${placeName} — ${n} lokale produsenter | ${getConfig().display_name}`;

    recordAiPageDelivery(req, res, "ai_page_list", producers.map((a: any) => a.id));
    res.send(shell(title, metaDesc, content, {
      canonical: url,
      jsonLd,
      extraCss: (newLook ? rfbListerV2Css() : CITY_CSS + MAT_LANDING_CSS + (faqSectionHtml ? FAQ_SECTION_CSS : "")) + (links ? pageLinksCss(newLook) : ""),
      lang,
      pathForAlternate: path,
      noEnglish: true,
      ...(newLook ? { preloads: nyeForsiderPreloads() } : {}),
    }));
  } catch (err) {
    console.error(`SEO /mat/${catSlug}/${placeSlug} error:`, err);
    res.status(500).send("Intern feil");
  }
});

// GET /verifisert-av-eier — dev-request
// 2026-07-30-rettfrabonden-verifisert-av-eier-badge-og-filter: browse-all page
// for producers with agent.isVerified === true (the owner-claim/manual
// verification badge, renamed "Verifisert av eier" / "Verified by owner" on
// this same slice — see producer.verified i18n key). Distinct from
// agent.brregVerified ("Registrert i Brønnøysund"), which this page does not
// filter on. Follows the exact /kategori/:slug pattern (hero, live count,
// empty state, CollectionPage JSON-LD, breadcrumb, producerCard reuse).
// Registered above router.get("/:city") (below) so it isn't swallowed as an
// unmatched city-slug — same belt-and-braces reserved-slug entry as
// /kategori and /reise in that handler.
router.get("/verifisert-av-eier", (req: Request, res: Response) => {
  const lang = req.lang;

  try {
    const agents = marketplaceRegistry.getActiveAgents();
    const members = applyPublishedTranslations(agents.filter((a: any) => a.isVerified === true), lang);
    const n = members.length;

    const countLabel = lang === "en"
      ? `${n} producer${n === 1 ? "" : "s"}`
      : `${n} produsent${n === 1 ? "" : "er"}`;

    const h1 = lang === "en" ? "Verified by owner" : "Verifisert av eier";
    const lede = lang === "en"
      ? "Producers whose owner has personally claimed and confirmed this profile."
      : "Produsenter der eieren selv har krevd og bekreftet profilen.";

    const newLook = inNewLook(lang, isRfbListerV2Enabled());
    const newLang = sideLang(lang);
    const rows = newLook ? members.map(listRow(newLang)) : [];
    const cards = newLook ? "" : members.map((a: any) => producerCard(a, undefined, lang)).join("");
    const emptyText = lang === "en"
      ? "No verified-by-owner producers yet — this page fills in automatically as producers claim and confirm their profile."
      : "Ingen verifisert-av-eier-produsenter ennå — siden fylles automatisk etter hvert som produsenter krever og bekrefter profilen sin.";
    const body = members.length > 0
      ? `<div class="sk-grid">${cards}</div>`
      : `<div class="sk-empty"><p>${emptyText}</p></div>`;

    const title = `${h1} — ${countLabel} | ${getConfig().display_name}`;
    const metaDesc = `${lede} ${countLabel}.`;

    const jsonLd = {
      "@context": "https://schema.org",
      "@type": "CollectionPage",
      name: h1,
      description: lede,
      url: BASE_URL + localizedPath("/verifisert-av-eier", lang),
      mainEntity: {
        "@type": "ItemList",
        numberOfItems: members.length,
        itemListElement: members.slice(0, 100).map((a: any, i: number) => ({
          "@type": "ListItem",
          position: i + 1,
          url: BASE_URL + localizedPath("/produsent/" + slugify(a.name), lang),
          name: a.name,
        })),
      },
    };

    const crumbLabel = lang === "en" ? "Home" : "Forsiden";
    const content = newLook ? renderRfbListeV2({
      ...listPageWords(newLang),
      crumbs: [listHome(newLang)],
      here: h1,
      headingHtml: escapeHtml(h1),
      lines: [escapeHtml(lede), escapeHtml(countLabel)],
      beforeHtml: norwegianTextsNote(rows),
      rows,
      emptyHtml: `<p>${emptyText}</p>`,
      wholeArea: true,
    }) : `
    <div class="sk-crumbs"><a href="${localizedPath("/", lang)}">${escapeHtml(crumbLabel)}</a> › ${escapeHtml(h1)}</div>
    <section class="sk-hero">
      <div class="container">
        <h1>${escapeHtml(h1)}</h1>
        <p>${escapeHtml(lede)}</p>
        <div class="sk-count">${escapeHtml(countLabel)}</div>
      </div>
    </section>
    ${body}`;

    res.send(shell(title, metaDesc, content, {
      canonical: BASE_URL + localizedPath("/verifisert-av-eier", lang),
      jsonLd,
      extraCss: newLook ? rfbListerV2Css() : SALGSKANAL_CSS,
      lang,
      pathForAlternate: "/verifisert-av-eier",
      ...(newLook ? { preloads: nyeForsiderPreloads() } : {}),
    }));
  } catch (err) {
    console.error("SEO /verifisert-av-eier error:", err);
    res.status(500).send(lang === "en" ? "Internal error" : "Intern feil");
  }
});

// GET /handleliste (NO) + /en/shopping-list (EN) — dev-request
// 2026-09-16-handleliste-med-produsentvalg-og-bestillingsflyt, Slice 3.
// Behind HANDLELISTE_ENABLED (default off => next(), i.e. the normal 404;
// not linked, not in the sitemap). noindex: one URL hosts every cart/result
// step. Registered above router.get("/:city") (see the reserved-slug entries
// there). langMiddleware strips "/en", so the EN page arrives as
// "/shopping-list" with req.lang === "en"; each path only answers in its own
// language (NO path under /en and EN path without /en fall through to 404).
router.get([HANDELISTE_PATH_NO, HANDELISTE_PATH_EN], (req: Request, res: Response, next: any) => {
  if (!isHandelisteEnabled()) return next();
  const lang = req.lang;
  const isEnPath = req.path === HANDELISTE_PATH_EN;
  if ((lang === "en") !== isEnPath) return next();

  try {
    // Skive 3: ?produsent=<agent_id> (from «Bestill for henting» on
    // /produsent/:slug) pre-fills the producer's orderable products. A
    // missing, malformed, unknown, ineligible or not publicly visible id is
    // ignored silently: no preselect and the page is as before. The
    // visibility check («gated», like /agents/:id/card) keeps the hidden test
    // fixture and unvetted self-registered rows out of anyone's reach by UUID.
    const rawProducer = req.query.produsent;
    const orderables = typeof rawProducer === "string" && rawProducer
      && isAgentIdPubliclyVisible(getDb(), rawProducer, { surface: "gated" })
      ? findProducerOrderables(rawProducer, { limit: HANDELISTE_MAX_ITEMS })
      : null;
    // S-D2: a contact-form-only producer's e-mail is null in the pre-selected
    // offers (CONTACT_FORM_RFB on; switch off → the same offers, flag not read).
    const page = buildHandelistePage(lang, orderables ? { producer_name: orderables.producer.name, offers: withAutoConfirmNotices(withContactFormOnlyProducerEmailNull(orderables.offers)) } : null);
    const noPath = HANDELISTE_PATH_NO;
    const localized = lang === "en" ? "/en" + HANDELISTE_PATH_EN : noPath;
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Robots-Tag", "noindex, follow");
    const moved = inNewLook(lang, isRfbHandelV2Enabled()) ? handlelisteV2(page.content, sideLang(lang)) : null;
    res.send(shell(page.title, page.description, moved ?? page.content, {
      canonical: BASE_URL + localized,
      ...(moved ? handlelisteV2Shell(page.planner) : { extraCss: page.extraCss }),
      lang,
      pathForAlternate: HANDELISTE_PATH_NO,
      alternateUrls: { no: BASE_URL + HANDELISTE_PATH_NO, en: BASE_URL + "/en" + HANDELISTE_PATH_EN },
      robots: "noindex, follow",
    }));
  } catch (err) {
    console.error("SEO /handleliste error:", err);
    res.status(500).send(lang === "en" ? "Internal error" : "Intern feil");
  }
});

router.get("/:city", (req: Request, res: Response, next: any) => {
  const citySlug = (req.params.city as string).toLowerCase();

  if (citySlug.startsWith("api") || citySlug.startsWith(".") || citySlug === "health"
      || citySlug === "a2a" || citySlug === "mcp" || citySlug === "sok"
      || citySlug === "produsent" || citySlug === "sitemap.xml" || citySlug === "robots.txt"
      || citySlug === "openapi.json" || citySlug === "openapi.yaml" || citySlug === "favicon.ico"
      || citySlug === "selger" || citySlug === "admin" || citySlug === "om" || citySlug === "teknologi"
      || citySlug === "personvern" || citySlug === "privacy" || citySlug === "privacy-policy"
      || citySlug === "kjopsvilkar"
      // /for-produsenter: registered above behind FOR_PRODUSENTER_PAGE_ENABLED;
      // reserved regardless of the flag so a city slug never shadows it.
      || citySlug === "for-produsenter"
      // /slik-rangerer-vi: registered above behind PRODUSENTLOFTET_ENABLED.
      || citySlug === "slik-rangerer-vi"
      || citySlug === "produsentvilkar"
      || citySlug === "betaling"
      || citySlug === "proveniens"
      || citySlug === "terms" || citySlug === "terms-of-service" || citySlug === "tos" || citySlug === "vilkar"
      || citySlug === "llms.txt" || citySlug === "llms-full.txt"
      || citySlug === `${INDEXNOW_KEY}.txt`
      || citySlug === "agents" || citySlug === "docs" || citySlug === "samtaler" || citySlug === "samtale"
      || citySlug === "en" || citySlug === "no" || citySlug === "kontakt"
      || citySlug === "kategori"
      // dev-request 2026-07-25-reisesok…, Fase 2c: /reise is registered above
      // this catch-all, but the reserved list is the file's belt-and-braces
      // convention (see /sok, /kontakt, /kategori) — a kommune slugging to
      // "reise" must never shadow the corridor page.
      || citySlug === "reise"
      // dev-request 2026-07-30-rettfrabonden-verifisert-av-eier-badge-og-filter:
      // /verifisert-av-eier is registered above this catch-all too, but same
      // belt-and-braces convention as /kategori and /reise above.
      || citySlug === "verifisert-av-eier"
      // Slice 3 (handleliste): registered above this catch-all behind
      // HANDLELISTE_ENABLED; reserved so a city slug never shadows it.
      || citySlug === "handleliste" || citySlug === "shopping-list"
      || citySlug.includes(".")) {
    return next();
  }
  const lang = req.lang;

  try {
    const agents = marketplaceRegistry.getActiveAgents();
    // A fylke slug lists the producers placed in that fylke, by their city
    // and their own coordinate; see placeSlugsForCity() (SD-02). Every other
    // slug works as before.
    const fylke = fylkeForPlaceSlug(citySlug);
    const cityAgents = applyPublishedTranslations(agents.filter((a: any) => {
      const city = a.city || a.location?.city || "";
      return placeSlugsForCity(city, a.location).includes(citySlug);
    }), lang);

    if (cityAgents.length === 0) {
      return res.status(404).send(shell(
        lang === "en" ? "No producers found" : "Fant ingen produsenter",
        lang === "en" ? "No producers found." : "Ingen produsenter funnet.",
        `<div class="sec" style="text-align:center;padding:80px 24px;">
          <h1 style="font-size:1.8rem;margin-bottom:12px;">${lang === "en" ? "No producers found for" : "Fant ingen produsenter for"} \u201c${escapeHtml(citySlug)}\u201d</h1>
          <p style="color:var(--g500);"><a href="${localizedPath("/", lang)}">${escapeHtml(t(lang, "nav.back_home"))}</a></p>
        </div>`,
        {
          robots: "noindex, follow",
          lang,
          // dev-request 2026-07-28-rfb-404-indexerbar-og-sitemap-duplikater: self-canonical,
          // not the shell() BASE_URL default — a 404 must never claim the homepage as its
          // canonical URL. encodeURIComponent: `citySlug` is unvalidated req.params input
          // and shell() interpolates canonicalUrl into the <link> href with NO
          // HTML-attribute escaping — round-1 independent review (fresh context) caught a
          // reflected-XSS sink here before this shipped.
          canonical: BASE_URL + localizedPath("/" + encodeURIComponent(citySlug), lang),
          side: { kind: "tomt" },
        }
      ));
    }

    const cityName = fylke ?? ((cityAgents[0] as any).city || (cityAgents[0] as any).location?.city || citySlug);

    // NO trackAgentView here (2026-10-04, view-stats honesty): this used to
    // book every city-page visit as a PROFILE view of cityAgents[0] — the
    // city's highest-trust producer — which put e.g. test/placeholder agents
    // in the top-producer list. The city visit itself is already recorded as
    // a page view by the analytics middleware.

    const newLook = inNewLook(lang, isRfbListerV2Enabled());
    const newLang = sideLang(lang);
    const rows = newLook ? cityAgents.map(listRow(newLang)) : [];
    const producerCards = newLook ? "" : cityAgents.map((a: any) => producerCard(a, undefined, lang)).join("");

    // City-specific context paragraph (SEO: gives Google unique content per city
    // instead of a template-only page). All values are computed from the live
    // registry so each city page gets a factually grounded, distinct lede.
    const CATEGORY_LABELS_NO: Record<string, string> = {
      vegetables: "gr\u00f8nnsaker", fruit: "frukt", berries: "b\u00e6r",
      meat: "kj\u00f8tt", dairy: "meieri", cheese: "ost", eggs: "egg",
      honey: "honning", bakery: "bakeri", fish: "fisk", seafood: "sj\u00f8mat",
      herbs: "urter", grain: "korn", grains: "korn", flour: "mel", juice: "saft",
      beer: "\u00f8l", wine: "vin", cider: "sider", coffee: "kaffe",
      preserves: "syltet\u00f8y", pickles: "syltede", beverages: "drikke",
      oil: "olje", mushrooms: "sopp", nuts: "n\u00f8tter",
    };
    const goodsWords = new Set(Object.values(CATEGORY_LABELS_NO));
    // Kinds of goods only: «market», «reko» and «farm-pickup» are ways to sell, and a word we have no label for says nothing here.
    const goodsWord = (category: string): string => {
      const k = matCategoryWord(category);
      return own(CATEGORY_LABELS_NO, k) ?? (goodsWords.has(k) ? k : "");
    };
    const categoryCounts = new Map<string, number>();
    const inEn = new Map<string, string>();
    let verifiedCount = 0;
    for (const a of cityAgents) {
      if ((a as any).isVerified) verifiedCount++;
      // «meat» and «kjøtt» are the same kind, and one producer counts once for it.
      const kinds = new Set<string>(((a as any).categories || []).filter(Boolean).map((c: unknown) => goodsWord(String(c))));
      for (const word of kinds) if (word) categoryCounts.set(word, (categoryCounts.get(word) || 0) + 1);
      if (newLook && newLang === "en") for (const c of (a as any).categories || []) if (c) inEn.set(goodsWord(String(c)), catLabel(String(c), "en").toLowerCase());
    }
    const topCategories = Array.from(categoryCounts.entries())
      .sort((a, b) => b[1] - a[1])
      .slice(0, 3)
      .map(([word]) => word);
    // Natural Norwegian list — "A, B og C" / "A og B" / "A" / ""
    let categoriesText = "";
    if (topCategories.length === 3) categoriesText = `${topCategories[0]}, ${topCategories[1]} og ${topCategories[2]}`;
    else if (topCategories.length === 2) categoriesText = `${topCategories[0]} og ${topCategories[1]}`;
    else if (topCategories.length === 1) categoriesText = topCategories[0];
    const contextSentences: string[] = [];
    if (categoriesText) {
      contextSentences.push(`Popul\u00e6re kategorier her er ${categoriesText}.`);
    }
    if (verifiedCount > 0) {
      contextSentences.push(`${verifiedCount} av produsentene er verifiserte, og du kan kontakte dem direkte \u2014 uten mellomledd eller annonser.`);
    } else {
      contextSentences.push(`Alle produsenter kan kontaktes direkte \u2014 uten mellomledd eller annonser.`);
    }
    const contextPara = contextSentences.join(" ");

    // Schema.org
    // S2c-1: the owners' contact choices, one lookup for the page.
    const cityChoices = publicFieldChoicesForMany(cityAgents.slice(0, 50).map((a: any) => a.id));
    const jsonLdItems = cityAgents.slice(0, 50).map((a: any) => {
      const info = knowledgeService.getAgentInfo(a.id);
      const choices = cityChoices.get(a.id);
      const k = withoutHiddenFields(info?.knowledge || {} as any, choices);
      let itemDesc = a.description || "";
      if (isJunkDescription(itemDesc)) {
        console.log(`[description-guard] suppressed junk description (city JSON-LD) for ${a.id} (${a.name})`);
        itemDesc = "";
      }
      const item: any = {
        "@context": "https://schema.org", "@type": "LocalBusiness",
        "name": a.name, "description": itemDesc,
        "url": `${BASE_URL}/produsent/${slugify(a.name)}`,
      };
      // On a fylke page the locality is the producer's own place, not the fylke.
      const locality = fylke ? (a.city || a.location?.city) : cityName;
      if (k.address) item.address = { "@type": "PostalAddress", "streetAddress": k.address, "addressLocality": locality, "addressCountry": "NO" };
      if (isDisplayablePhone(k.phone)) item.telephone = k.phone;
      if (a.location?.lat && a.location?.lng && !hidesAddress(choices)) item.geo = { "@type": "GeoCoordinates", "latitude": a.location.lat, "longitude": a.location.lng };
      return item;
    });

    const cityCanonicalUrl = `${BASE_URL}${localizedPath("/" + citySlug, lang)}`;
    const cityFaqJsonLd = buildCityFaqJsonLd({
      cityName,
      url: cityCanonicalUrl,
      producerCount: cityAgents.length,
      topCategories,
      verifiedCount,
      isFylke: !!fylke,
    });
    if (cityFaqJsonLd) jsonLdItems.push(cityFaqJsonLd);
    const faqSectionHtml = rfbFaqSectionHtml(cityFaqJsonLd, lang);

    // GEO: BreadcrumbList JSON-LD (dev-request 2026-09-24-ai-sok-bli-svaret-rfb,
    // slice B3) — mirrors the visible .bc nav rendered just below exactly:
    // Forside/Home › this kommune. Purely additive alongside the existing
    // LocalBusiness + FAQPage jsonLdItems entries (own <script> tag per array
    // element — see shell()'s jsonLd array rendering).
    jsonLdItems.push(buildBreadcrumbJsonLd([
      { name: t(lang, "nav.home"), url: `${BASE_URL}${localizedPath("/", lang)}` },
      { name: cityName, url: cityCanonicalUrl },
    ]));

    // A fylke page holds the producers placed in the fylke's kommuner, not an
    // "område" around one place (SD-02).
    const placeHtml = `<span translate="no">${escapeHtml(cityName)}</span>`;
    const countLine = lang === "en"
      ? (fylke
        ? `${cityAgents.length} local producers in the municipalities of ${placeHtml}.`
        : `${cityAgents.length} local producers in and around ${placeHtml}.`)
      : (fylke
        ? `${cityAgents.length} lokale ${getConfig().domain_dictionary.entity_plural_long} i kommunene i ${placeHtml}.`
        : `${cityAgents.length} lokale ${getConfig().domain_dictionary.entity_plural_long} i ${placeHtml}-omr\u00e5det.`);

    const links = lang === "no" ? placePageLinks(citySlug, String(cityName)) : "";
    const content = newLook ? renderRfbListeV2({
      ...listPageWords(newLang),
      crumbs: [listHome(newLang)],
      here: String(cityName),
      headingHtml: `${lang === "en" ? "Local food in" : "Lokal mat i"} <em translate="no">${escapeHtml(cityName)}</em>`,
      lines: [countLine, escapeHtml(newLang === "en" ? cityInEnglish(topCategories.map((word) => inEn.get(word) || ""), verifiedCount) : contextPara)],
      beforeHtml: norwegianTextsNote(rows),
      rows,
      afterHtml: links,
      faqHtml: faqSectionHtml,
      wholeArea: true,
    }) : `
    <section class="city-hero">
      <div class="container">
        <div class="bc" style="padding:0 0 12px;"><a href="${localizedPath("/", lang)}">${escapeHtml(t(lang, "nav.home"))}</a><span>/</span>${escapeHtml(cityName)}</div>
        <h1>${lang === "en" ? `Local food in ${placeHtml}` : `Lokal mat i ${placeHtml}`}</h1>
        <p>${countLine}</p>
        ${contextPara ? `<p style="margin-top:8px;color:var(--g500);">${escapeHtml(contextPara)}</p>` : ""}
      </div>
    </section>
    <section class="sec">
      <div class="city-grid">${producerCards}</div>
    </section>${links}${faqSectionHtml ? `\n    ${faqSectionHtml}` : ""}`;

    recordAiPageDelivery(req, res, "ai_page_list", cityAgents.map((a: any) => a.id));
    res.send(shell(
      cityPageTitle(lang, cityName, cityAgents),
      t(lang, "city.description", { count: cityAgents.length, city: cityName }),
      content,
      { canonical: cityCanonicalUrl, jsonLd: jsonLdItems, extraCss: (newLook ? rfbListerV2Css() : CITY_CSS + (faqSectionHtml ? FAQ_SECTION_CSS : "")) + (links ? pageLinksCss(newLook) : ""), lang, pathForAlternate: "/" + citySlug, ...(newLook ? { preloads: nyeForsiderPreloads() } : {}) }
    ));
  } catch (err) {
    console.error(`SEO /${citySlug} error:`, err);
    res.status(500).send(lang === "en" ? "Internal error" : "Intern feil");
  }
});

// ═══════════════════════════════════════════════════════════════
// GET /produsent/:slug — Producer profile page
// ═══════════════════════════════════════════════════════════════

const PROFILE_CSS = `
  .pf-header { max-width: 1100px; margin: 0 auto; padding: 20px 24px 0; display: grid; grid-template-columns: 1fr 340px; gap: 28px; align-items: start; }
  .pf-hero { padding: 28px 0; }
  .pf-badges { display: flex; gap: 6px; flex-wrap: wrap; margin-bottom: 10px; }
  .pf-debio { margin: -4px 0 10px; font-size: .85rem; }
  .pf-name { font-size: 2.2rem; font-weight: 800; letter-spacing: -1px; line-height: 1.15; margin-bottom: 6px; }
  .pf-loc { display: flex; align-items: center; gap: 6px; font-size: 0.95rem; color: var(--g500); margin-bottom: 14px; }
  .pf-answer { font-size: 1.05rem; font-weight: 600; color: var(--charcoal); line-height: 1.6; max-width: 580px; margin-bottom: 6px; }
  .pf-desc { font-size: 1rem; color: var(--g700); line-height: 1.7; max-width: 580px; }
  .pf-desc-extra { font-size: 0.9rem; color: var(--g500); line-height: 1.6; max-width: 580px; margin-top: 6px; font-style: italic; }
  .pf-stats { display: flex; gap: 22px; margin-top: 18px; flex-wrap: wrap; }
  .pf-stat { display: flex; align-items: center; gap: 8px; }
  .pf-stat-icon { width: 34px; height: 34px; border-radius: 8px; display: flex; align-items: center; justify-content: center; font-size: 0.95rem; }
  .pf-stat-icon.r { background: #fef3c7; }
  .pf-stat-icon.h { background: #dbeafe; }
  .pf-stat-icon.a { background: #ede9fe; }
  .pf-stat strong { display: block; font-size: 0.9rem; }
  .pf-stat small { font-size: 0.72rem; color: var(--g500); line-height: 1.25; }
  .pf-stat-meta { font-size: 0.66rem; color: var(--g400, #999); display: block; margin-top: 1px; }
  .ct-card { background: var(--white); border-radius: var(--r-lg); box-shadow: var(--shadow-lg); padding: 24px; position: sticky; top: 70px; }
  .ct-card h3 { font-size: 1rem; font-weight: 700; margin-bottom: 16px; }
  .ct-item { display: flex; align-items: flex-start; gap: 10px; padding: 9px 0; border-bottom: 1px solid var(--g100); font-size: 0.88rem; }
  .ct-item:last-of-type { border-bottom: none; }
  .ct-icon { width: 30px; height: 30px; border-radius: 7px; background: var(--green-50); display: flex; align-items: center; justify-content: center; flex-shrink: 0; font-size: 0.82rem; }
  .ct-label { font-size: 0.68rem; text-transform: uppercase; letter-spacing: 0.5px; color: var(--g500); font-weight: 600; margin-bottom: 1px; }
  .ct-val { color: var(--charcoal); font-weight: 500; }
  .ct-val a { color: var(--green-700); font-weight: 600; }
  .ct-actions { display: flex; flex-direction: column; gap: 7px; margin-top: 18px; }
  .pf-content { max-width: 1100px; margin: 0 auto; padding: 0 24px 56px; display: grid; grid-template-columns: 1fr 340px; gap: 28px; }
  .pf-main { display: flex; flex-direction: column; gap: 24px; }
  .prod-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(220px, 1fr)); gap: 10px; }
  .prod-item { display: flex; align-items: center; justify-content: space-between; padding: 10px 14px; background: var(--g100); border-radius: var(--r-md); transition: background 0.2s; }
  .prod-item:hover { background: var(--green-50); }
  .prod-name { font-weight: 600; font-size: 0.88rem; }
  .prod-price { font-size: 0.8rem; color: #2d5f2e; font-weight: 600; white-space: nowrap; }
  .prod-meta { display: flex; align-items: center; gap: 5px; }
  .prod-season { font-size: 0.7rem; color: var(--g500); background: var(--white); padding: 2px 7px; border-radius: 10px; }
  .prod-org { font-size: 0.66rem; font-weight: 700; color: var(--green-700); background: var(--green-100); padding: 2px 7px; border-radius: 10px; }
  .hrs-grid { display: grid; grid-template-columns: 110px 1fr; }
  .hrs-day { padding: 8px 0; font-weight: 600; font-size: 0.88rem; border-bottom: 1px solid var(--g100); }
  .hrs-time { padding: 8px 0; font-size: 0.88rem; color: var(--g700); border-bottom: 1px solid var(--g100); }
  .hrs-today { background: var(--green-50); border-radius: 4px; padding-left: 6px; margin-left: -6px; font-weight: 700; }
  .hrs-open { display: inline-flex; align-items: center; gap: 5px; margin-left: 8px; font-size: 0.72rem; font-weight: 700; color: var(--green-700); }
  .hrs-dot { width: 5px; height: 5px; border-radius: 50%; background: var(--green-700); animation: pulse 2s infinite; }
  .certs-row { display: flex; flex-wrap: wrap; gap: 8px; }
  .cert-item { display: flex; align-items: center; gap: 7px; padding: 8px 14px; background: var(--green-50); border-radius: var(--r-md); border: 1px solid var(--green-100); }
  .cert-text { font-size: 0.82rem; font-weight: 600; color: var(--green-700); }
  .claim-bar { background: linear-gradient(135deg, var(--green-700), var(--green-900)); color: var(--white); border-radius: var(--r-lg); padding: 24px 28px; display: flex; align-items: center; justify-content: space-between; gap: 16px; }
  /* Phase 5.4a M2 — Variant A: hero claim banner shown for unclaimed agents.
     Server-rendered (visible to AI bots) above the fold. */
  .claim-hero { background: linear-gradient(135deg, #2D5016, #1a3d0a); color: var(--white); border-radius: var(--r-lg); padding: 20px 24px; margin: 0 0 20px; display: flex; align-items: center; justify-content: space-between; gap: 16px; flex-wrap: wrap; }
  .claim-hero h2 { font-size: 1.15rem; font-weight: 700; margin: 0 0 4px; color: var(--white); }
  .claim-hero p { font-size: 0.9rem; opacity: 0.9; margin: 0; }
  .claim-hero p.claim-hero-more { margin-top: 6px; }
  .claim-hero p.claim-hero-more a { color: var(--white); text-decoration: underline; }
  .claim-hero a.claim-hero-btn { display: inline-flex; align-items: center; min-height: 44px; padding: 12px 24px; background: #D4A373; color: #1a1a1a; border-radius: 8px; font-weight: 700; font-size: 0.95rem; text-decoration: none; white-space: nowrap; }
  .claim-hero a.claim-hero-btn:hover, .claim-hero a.claim-hero-btn:focus { background: #e8c9a0; outline: 2px solid #fff; }
  @media (max-width: 600px) { .claim-hero { flex-direction: column; align-items: stretch; text-align: center; } .claim-hero a.claim-hero-btn { width: 100%; justify-content: center; } }
  .claim-bar h3 { font-size: 1.05rem; font-weight: 700; margin-bottom: 4px; }
  .claim-bar p { font-size: 0.85rem; opacity: 0.85; }
  .claim-btn { padding: 10px 22px; background: var(--white); color: var(--green-700); border: none; border-radius: var(--r-md); font-weight: 700; font-size: 0.85rem; cursor: pointer; white-space: nowrap; }
  .data-src { display: inline-flex; align-items: center; gap: 5px; padding: 5px 11px; background: var(--g100); border-radius: 20px; font-size: 0.72rem; color: var(--g500); margin-top: 14px; }
  .data-dot { width: 5px; height: 5px; border-radius: 50%; }
  .data-dot.auto { background: var(--orange); }
  .data-dot.owner { background: var(--green-700); }
  .rel-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; }
  .rel-card { padding: 14px; background: var(--g100); border-radius: var(--r-md); transition: all 0.2s; display: block; text-decoration: none; color: var(--charcoal); }
  .rel-card:hover { background: var(--green-50); transform: translateY(-2px); box-shadow: var(--shadow-md); text-decoration: none; }
  .rel-name { font-weight: 700; font-size: 0.88rem; margin-bottom: 3px; }
  .rel-meta { font-size: 0.75rem; color: var(--g500); }
  /* Tier 2: Images */
  .img-grid { display: grid; grid-template-columns: repeat(3, 1fr); gap: 8px; }
  .img-item img { width: 100%; height: 140px; object-fit: cover; border-radius: var(--r-md); background: var(--g100); }
  /* Tier 2: Seasonality calendar */
  .season-grid { display: flex; flex-direction: column; gap: 10px; }
  .season-row { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; padding: 6px 0; border-bottom: 1px solid var(--g100); }
  .season-row:last-child { border-bottom: none; }
  .season-name { font-weight: 600; font-size: 0.88rem; min-width: 120px; display: flex; align-items: center; gap: 5px; }
  .season-live { color: var(--green-700); font-size: 0.6rem; }
  .season-bar { display: flex; gap: 2px; font-size: 0.62rem; font-weight: 600; }
  .season-bar span { width: 22px; height: 22px; display: flex; align-items: center; justify-content: center; border-radius: 4px; }
  .sm-on { background: var(--green-100); color: var(--green-700); }
  .sm-now { background: var(--green-700); color: var(--white); }
  .sm-off { background: var(--g100); color: var(--g400); }
  .season-note { font-size: 0.75rem; color: var(--g500); width: 100%; }
  /* Tier 2: Delivery */
  .del-grid { display: flex; flex-direction: column; gap: 8px; }
  .del-item { font-size: 0.88rem; color: var(--g700); }
  .del-item strong { color: var(--charcoal); }
  /* Tier 2: External links */
  .ext-links { display: flex; flex-wrap: wrap; gap: 8px; }
  .ext-link { display: inline-flex; align-items: center; gap: 5px; padding: 7px 14px; background: var(--g100); border-radius: var(--r-md); font-size: 0.82rem; font-weight: 600; color: var(--charcoal); text-decoration: none; transition: all 0.2s; }
  .ext-link:hover { background: var(--green-50); color: var(--green-700); transform: translateY(-1px); }
  /* Tier 2: Languages */
  .lang-row { display: flex; gap: 6px; flex-wrap: wrap; }
  .lang-tag { padding: 5px 12px; background: var(--g100); border-radius: 20px; font-size: 0.8rem; font-weight: 600; color: var(--g700); }
  .reviews-grid { display: flex; flex-direction: column; gap: 14px; }
  .review-item { padding: 14px; background: var(--g50, #f9fafb); border-radius: 10px; border-left: 3px solid var(--green-200, #bbf7d0); }
  .review-stars { font-size: 0.85rem; margin-bottom: 4px; }
  .review-text { font-size: 0.9rem; color: var(--g700); line-height: 1.6; margin: 0; font-style: italic; }
  .review-author { font-size: 0.78rem; color: var(--g500); margin-top: 6px; }
  @media (max-width: 840px) {
    .pf-header { grid-template-columns: 1fr; }
    .pf-content { grid-template-columns: 1fr; }
    .ct-card { position: static; }
    .pf-name { font-size: 1.7rem; }
    .claim-bar { flex-direction: column; text-align: center; }
    .rel-grid { grid-template-columns: 1fr; }
    .img-grid { grid-template-columns: 1fr 1fr; }
    .season-bar span { width: 18px; height: 18px; font-size: 0.55rem; }
    .season-name { min-width: 100px; }
  }
  /* Visibility tiles (humans / AI) — hidden until JS confirms there is data */
  .pf-stat[data-stat] { display: none; }
  /* dev-request 2026-07-03-agent-profile-conversations-stats slice 2:
     server-rendered "Aktivitet" panel — replaces the old client-hydrated
     "Siste samtaler" quote list (raw conversation text) with aggregated,
     non-fabricated numbers computed in profile-activity-service.ts. */
  .act-grid { display: flex; flex-wrap: wrap; gap: 14px; margin-bottom: 4px; }
  .act-stat { flex: 1 1 140px; padding: 12px 14px; background: var(--g100); border-radius: var(--r-md); }
  .act-stat strong { display: block; font-size: 1.3rem; }
  .act-stat small { font-size: 0.72rem; color: var(--g500); }
  .act-terms { display: flex; flex-wrap: wrap; gap: 8px; }
  .act-term { padding: 6px 12px; background: var(--green-50); color: var(--green-700); border-radius: 20px; font-size: 0.8rem; font-weight: 600; }
  .act-badges { display: flex; flex-wrap: wrap; gap: 8px; }
  .act-badge { display: inline-flex; align-items: center; gap: 5px; padding: 5px 12px; background: var(--g100); border-radius: 20px; font-size: 0.78rem; font-weight: 600; color: var(--g700); }
  .act-sub { font-size: 0.72rem; text-transform: uppercase; letter-spacing: 0.5px; color: var(--g500); font-weight: 600; margin: 14px 0 8px; }
  .act-sub:first-child { margin-top: 0; }
  /* PR-30: freshness badge — subtle, sits between badges and name */
  .profile-meta { margin: 0 0 8px; font-size: 0.78rem; color: var(--g500); }
  .profile-meta .updated-at { color: var(--g500); }
  /* Phase 5.11 A2: umbrella affiliations badges (producer view) + umbrella stub */
  .aff-grid { display: flex; flex-wrap: wrap; gap: 8px; }
  .aff-item { display: flex; align-items: center; gap: 8px; padding: 8px 14px; background: var(--green-50); border-radius: var(--r-md); border: 1px solid var(--green-100); text-decoration: none; color: var(--green-700); transition: all 0.2s; }
  .aff-item:hover { background: var(--green-100); transform: translateY(-1px); }
  .aff-icon { font-size: 1.05rem; }
  .aff-name { font-size: 0.86rem; font-weight: 600; }
  .aff-labels { font-size: 0.7rem; color: var(--g500); margin-left: 4px; }
  /* PR-58: pending_confirmation + inferred (auto-tagged via organic-cert detector) */
  .affiliation-pending { opacity: 0.7; border-style: dashed; cursor: help; }
  /* Umbrella profile (Phase 5.11 — stub in A2, filled in A4/Phase B) */
  .umb-hero { padding: 24px 0; }
  .umb-type-badge { display: inline-block; padding: 4px 10px; background: var(--green-100); color: var(--green-700); border-radius: 12px; font-size: 0.75rem; font-weight: 600; margin-bottom: 10px; }
  .umb-about { font-size: 0.95rem; color: var(--g700); line-height: 1.7; margin-top: 8px; max-width: 720px; }
  .umb-member-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(220px, 1fr)); gap: 12px; }
  .umb-member-card { padding: 12px 14px; background: var(--g100); border-radius: var(--r-md); text-decoration: none; color: var(--charcoal); transition: all 0.2s; }
  .umb-member-card:hover { background: var(--green-50); transform: translateY(-1px); }
  .umb-member-name { font-weight: 700; font-size: 0.88rem; margin-bottom: 3px; }
  .umb-member-meta { font-size: 0.72rem; color: var(--g500); }
  .umb-empty { color: var(--g500); font-size: 0.9rem; padding: 24px; background: var(--g100); border-radius: var(--r-md); text-align: center; }
  .umb-parent-link { font-size: 0.82rem; color: var(--g500); margin-bottom: 10px; }
  .umb-parent-link a { color: var(--green-700); text-decoration: none; }
  .umb-parent-link a:hover { text-decoration: underline; }
  .umb-child-type { display: inline-block; padding: 2px 7px; margin-left: 6px; background: var(--green-100); color: var(--green-700); border-radius: 8px; font-size: 0.65rem; font-weight: 600; }
`;

// ─── Producer slug fuzzy matcher ──────────────────────────────
// Why: AI engines (Perplexity, ChatGPT, Claude) and link-shorteners often
// invent /produsent/<slug> URLs by slugifying a producer name they've
// seen elsewhere — but our canonical slugs include locality suffixes
// (e.g. request "bondens-marked-grunerlokka" vs. real
// "bondens-marked-birkelunden-grunerlokka"). A naive 404 there is dead
// traffic. This helper picks a high-confidence redirect target when the
// requested tokens are a unique subset of one canonical slug, and falls
// back to Jaccard-similarity suggestions otherwise.
function findProducerMatches(
  requestSlug: string,
  agents: any[]
): { redirect?: any; suggestions: any[] } {
  // Stop tokens: short Norwegian connectors that add noise to the
  // similarity score without carrying meaning ("Frukt og Grønt" etc.).
  const STOP = new Set(["og", "av", "i", "pa", "fra", "til", "for", "med", "the", "of"]);
  const tokenize = (s: string) =>
    new Set(
      s.split("-").filter((t) => t.length > 1 && !STOP.has(t))
    );

  const reqTokens = tokenize(requestSlug);
  if (reqTokens.size === 0) return { suggestions: [] };

  const subsetMatches: any[] = [];
  const scored: Array<{ agent: any; score: number }> = [];

  for (const a of agents) {
    const slug = slugify(a.name);
    if (!slug) continue;
    const tokens = tokenize(slug);
    if (tokens.size === 0) continue;

    // Subset rule: every requested token is present in the canonical slug
    let allPresent = true;
    for (const t of reqTokens) {
      if (!tokens.has(t)) { allPresent = false; break; }
    }
    if (allPresent) subsetMatches.push(a);

    // Jaccard fallback for partial overlap
    let intersect = 0;
    for (const t of reqTokens) if (tokens.has(t)) intersect++;
    const union = reqTokens.size + tokens.size - intersect;
    const jaccard = union > 0 ? intersect / union : 0;
    if (jaccard >= 0.25) scored.push({ agent: a, score: jaccard });
  }

  // Single unambiguous subset match → high-confidence redirect target
  if (subsetMatches.length === 1) {
    return { redirect: subsetMatches[0], suggestions: [] };
  }

  // Multiple subset matches → all become suggestions, ranked by trust
  if (subsetMatches.length > 1) {
    return {
      suggestions: subsetMatches
        .sort((a, b) => (b.trustScore || 0) - (a.trustScore || 0))
        .slice(0, 6),
    };
  }

  // No subset match → top Jaccard-scored suggestions
  scored.sort(
    (a, b) =>
      b.score - a.score ||
      (b.agent.trustScore || 0) - (a.agent.trustScore || 0)
  );
  return { suggestions: scored.slice(0, 6).map((s) => s.agent) };
}

// ─── PR-29: related-producers data access ───────────────────
//
// Why direct SQL instead of filtering getActiveAgents() in memory:
//   1. We need the agent_knowledge.about column for the preview snippet,
//      which marketplaceRegistry doesn't surface on the cached agent objects.
//   2. We want verified/rich agents to bubble up first, and that signal lives
//      on agent_knowledge — joining at the DB layer keeps the ranking honest
//      even when the marketplace cache is cold.
//   3. RANDOM() at the SQL layer gives each request a different slice of the
//      "good enough" pool, which spreads internal-link juice across more
//      producer pages over time (the actual SEO goal of this PR).
//
// Both queries deliberately use plain LIKE on categories (a JSON-encoded TEXT
// column) rather than a JSON1 extension call — better-sqlite3 ships JSON1 by
// default but we keep the query portable for any future migrate-to-Postgres.
export interface RelatedProducerRow {
  id: string;
  name: string;
  city: string | null;
  about: string | null;
  description: string | null;
  categories: string | null;
  verification_status: string | null;
  enrichment_status: string | null;
}

export function getRelatedBySameCity(
  db: any,
  agentId: string,
  cityName: string,
  limit: number = 5,
): RelatedProducerRow[] {
  if (!cityName || !agentId) return [];
  // Ordering rationale:
  //   verified DESC → trusted producers first (matches search rank logic)
  //   rich DESC    → producers with full data render the best preview
  //   RANDOM()     → break ties without favouring alphabetical order
  // is_active = 1 keeps the city block in sync with the live registry.
  // dev-request 2026-08-03-mikhailo-quarantine-gates (Gate 1 extension):
  // raw SQL, not routed through getActiveAgents() — needs its own
  // is_vetted = 1 filter so a self-registered, not-yet-vetted producer's
  // name/preview never surfaces in another producer's "related" section.
  // Same for the shared public-listability predicate (dev-request
  // 2026-10-01-rfb-skjult-testprodusent-for-ordreflyt) — getRelatedBySameCategory too.
  return db.prepare(`
    SELECT a.id, a.name, a.city, a.description, a.categories,
           k.about, k.verification_status, k.enrichment_status
    FROM agents a
    LEFT JOIN agent_knowledge k ON k.agent_id = a.id
    WHERE a.city = ?
      AND a.id != ?
      AND a.is_active = 1
      AND a.role = 'producer'
      AND a.is_vetted = 1
      AND ${publicListableSql("a")}
    ORDER BY
      CASE WHEN k.verification_status = 'verified' THEN 0 ELSE 1 END,
      CASE WHEN k.enrichment_status = 'rich' THEN 0
           WHEN k.enrichment_status = 'partial' THEN 1
           ELSE 2 END,
      RANDOM()
    LIMIT ?
  `).all(cityName, agentId, limit) as RelatedProducerRow[];
}

export function getRelatedBySameCategory(
  db: any,
  agentId: string,
  primaryCategory: string,
  excludeCity: string | null,
  limit: number = 5,
): RelatedProducerRow[] {
  if (!primaryCategory || !agentId) return [];
  // categories is stored as a JSON array like ["vegetables","eggs"].
  // LIKE '%"<cat>"%' is the cheapest way to match a single token without
  // false positives (e.g. "egg" vs "eggs"). The quotes are essential.
  const needle = `%"${primaryCategory}"%`;
  // Økologi S0b: an organic category («organic») only links producers with a
  // valid Debio status (debio_verified = 1), like discover()'s category match.
  // We try to avoid duplicating the same-city block. If excludeCity is set,
  // prefer producers from OTHER cities — surfaces the "in Norway" framing
  // and adds geographic diversity to internal links. If we run out of
  // non-same-city producers we still fall back to same-city (covered by the
  // ORDER BY tiebreak below) rather than render an empty section.
  // dev-request 2026-08-03-mikhailo-quarantine-gates (Gate 1 extension):
  // same is_vetted = 1 filter as getRelatedBySameCity above.
  return db.prepare(`
    SELECT a.id, a.name, a.city, a.description, a.categories,
           k.about, k.verification_status, k.enrichment_status
    FROM agents a
    LEFT JOIN agent_knowledge k ON k.agent_id = a.id
    WHERE a.id != ?
      AND a.is_active = 1
      AND a.role = 'producer'
      AND a.is_vetted = 1
      AND ${publicListableSql("a")}
      AND a.categories LIKE ?${containsOrganicClaim(primaryCategory) ? "\n      AND a.debio_verified = 1" : ""}
    ORDER BY
      CASE WHEN ? IS NOT NULL AND a.city = ? THEN 1 ELSE 0 END,
      CASE WHEN k.verification_status = 'verified' THEN 0 ELSE 1 END,
      CASE WHEN k.enrichment_status = 'rich' THEN 0
           WHEN k.enrichment_status = 'partial' THEN 1
           ELSE 2 END,
      RANDOM()
    LIMIT ?
  `).all(agentId, needle, excludeCity, excludeCity, limit) as RelatedProducerRow[];
}

// Format a producer description into a 1-2 sentence preview for the
// related-producers card. We split on sentence-ending punctuation and
// take up to two sentences, capped at ~180 chars so the card height
// stays predictable on mobile.
export function formatRelatedPreview(text: string | null | undefined, maxChars: number = 180): string {
  if (!text) return "";
  const cleaned = String(text).replace(/\s+/g, " ").trim();
  if (!cleaned) return "";
  // Match one or two sentences ending in . ! ? — fall back to char-cap.
  const sentenceMatch = cleaned.match(/^[^.!?]+[.!?](?:\s+[^.!?]+[.!?])?/);
  let preview = sentenceMatch ? sentenceMatch[0] : cleaned;
  if (preview.length > maxChars) {
    preview = preview.slice(0, maxChars - 1).replace(/\s+\S*$/, "") + "…";
  }
  return preview;
}

export function renderRelatedSection(
  rows: RelatedProducerRow[],
  heading: string,
  lang: Lang = "no",
  /** In the new look a text with a published translation is not marked as Norwegian. */
  newLook = false,
): string {
  if (!rows.length) return "";
  const items = rows.map((r) => {
    const slug = slugify(r.name);
    // Økologi S3c-2: the about preview (only when there is no description)
    // gets the owner-text read step (gate off = r.about unchanged).
    // readableProse: these rows are read straight from the tables, so HTML
    // codes in the stored text are decoded here (escaped again below).
    let previewSource = readableProse(publicOwnerAboutText(r.id, r.description) || publicOwnerAboutText(r.id, r.about)) || "";
    if (previewSource && isJunkDescription(previewSource)) {
      console.log(`[description-guard] suppressed junk description (related-producer preview) for ${r.id} (${r.name})`);
      previewSource = "";
    }
    // S-A6a («fritekst»): this card never shows the other producer's e-mail
    // field, so with EMAIL_REVEAL_GUARD_RFB on its preview never shows an
    // address from the free text either (redacted before the sentence cut,
    // which would otherwise split an address at its dot). Off → as before.
    if (previewSource && emailRevealGuardEnabled("rfb")) previewSource = redactEmailsInText(previewSource);
    const preview = formatRelatedPreview(previewSource, 180);
    const cityLabel = r.city ? escapeHtml(r.city) : "";
    return `<a href="${localizedPath("/produsent/" + slug, lang)}" class="rp-card">
      <div class="rp-name">${escapeHtml(r.name)}</div>
      ${cityLabel ? `<div class="rp-city">&#128205; ${cityLabel}</div>` : ""}
      ${preview ? `<p class="rp-preview"${lang === "en" && !(newLook && inEnglish.has(r)) ? ' lang="nb"' : ""}>${escapeHtml(preview)}</p>` : ""}
    </a>`;
  }).join("");
  return `<section class="rp-sec" aria-labelledby="rp-${slugify(heading)}">
    <h2 class="rp-h" id="rp-${slugify(heading)}">${escapeHtml(heading)}</h2>
    <div class="rp-grid">${items}</div>
  </section>`;
}

// CSS for the PR-29 related-producers sections. Lightweight, reuses the
// shared --green-* tokens, and is appended to PROFILE_CSS only on the
// producer page so other routes don't pay the byte cost.
export const RELATED_PRODUCERS_CSS = `
  .rp-sec { max-width: 1080px; margin: 32px auto 0; padding: 0 24px; }
  .rp-h { font-size: 1.2rem; font-weight: 700; color: var(--green-700); margin-bottom: 14px; letter-spacing: -0.2px; }
  .rp-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(240px, 1fr)); gap: 12px; }
  .rp-card { display: block; padding: 14px 16px; background: var(--green-50); border: 1px solid var(--green-100); border-radius: var(--r-md); color: var(--charcoal); text-decoration: none; transition: all 0.15s; }
  .rp-card:hover { background: var(--white); border-color: var(--green-700); transform: translateY(-1px); box-shadow: var(--shadow-sm); text-decoration: none; }
  .rp-name { font-weight: 700; color: var(--green-700); font-size: 0.95rem; margin-bottom: 4px; }
  .rp-city { font-size: 0.78rem; color: var(--g500); margin-bottom: 6px; }
  .rp-preview { font-size: 0.82rem; color: var(--g700); line-height: 1.5; margin: 0; }
  @media (max-width: 560px) {
    .rp-sec { padding: 0 16px; margin-top: 24px; }
    .rp-grid { grid-template-columns: 1fr; }
  }
`;


// GEO: FAQPage JSON-LD for producer pages (dev-request 2026-06-30-geo-content-structured-data).
// Answers are built strictly from catalog fields already on the profile — never fabricated.
// Quality-gated: returns null unless at least 2 questions have real, catalog-backed answers,
// so thin/incomplete profiles emit no FAQ schema at all.
export function buildProducerFaqJsonLd(params: {
  name: string;
  url: string;
  cityName: string;
  productsList: any[];
  categories: string[];
  hoursList: any[];
  hoursText: string;
  website?: string;
  address?: string;
}): any | null {
  const qas: Array<{ q: string; a: string }> = [];

  const productNames = (params.productsList || [])
    .map((p: unknown) => productNameText(p))
    .filter(Boolean)
    .slice(0, 8);
  // Cap at 3 to match buildProducerAnswerFirstOpening's fallback cap — same
  // source, same "maks 3" rule (dev-request 2026-09-09-rfb-profil-intro-
  // setning-selger-bestill-direkte).
  const catLabels = (params.categories || []).map((c: string) => formatCat(c)).filter(Boolean).slice(0, 3);
  const sellItems = productNames.length ? productNames : catLabels;
  if (sellItems.length) {
    qas.push({
      q: `Hva selger ${params.name}?`,
      a: `${params.name} tilbyr ${sellItems.join(", ")}.`,
    });
  }

  if (params.cityName) {
    const addressPart = params.address ? `${params.address}, ` : "";
    qas.push({
      q: `Hvor ligger ${params.name}?`,
      a: `${nameForPlaceSentence(params.name, params.cityName)} holder til i ${addressPart}${params.cityName}.`,
    });
  }

  const hasHours = (params.hoursList || []).length > 0 || !!params.hoursText;
  const hasWebsite = !!params.website;
  if (hasHours || hasWebsite) {
    const parts: string[] = [];
    if (hasHours) parts.push("har åpningstider oppført på profilen");
    if (hasWebsite) parts.push(`kan kontaktes/bestilles via ${params.website}`);
    qas.push({
      q: `Kan jeg besøke eller bestille fra ${params.name}?`,
      a: `Ja — ${params.name} ${parts.join(" og ")}.`,
    });
  }

  if (qas.length < 2) return null;

  return {
    "@context": "https://schema.org",
    "@type": "FAQPage",
    "@id": `${params.url}#faq`,
    "mainEntity": qas.map(({ q, a }) => ({
      "@type": "Question",
      "name": q,
      "acceptedAnswer": { "@type": "Answer", "text": a },
    })),
  };
}

// GEO: answer-first SSR opening for producer pages (dev-request
// 2026-06-30-geo-content-structured-data, answer-first-opening slice). AI
// engines (ChatGPT/Perplexity/Google AI Overviews) weight relevance heavily
// on a page's opening text, so this composes one lead sentence that states
// upfront what the shop sells and where — using the EXACT same catalog
// fields already verified real for buildProducerFaqJsonLd above (never
// fabricated). Quality-gated the same way: needs >=2 real facts (what they
// sell + where), otherwise returns null so the caller falls back to the
// existing about/description block untouched, and the caller MUST log the
// fallback rather than silently swallow it (a silent catch-and-null shipped
// a feature tests-green but broken in prod once already — PR-149).
//
// dev-request 2026-09-09-rfb-profil-intro-setning-selger-bestill-direkte:
// the sentence used to ALWAYS claim "selger ... bestill direkte", which was
// false for producers with no direct-sale channel (or whose sellItems were
// just generic category-tag fallback, not a real catalog) — confirmed wrong
// live for Smaken av Grimstad, Øverland Andelslandbruk, Soli Brug. Two new
// optional signals drive a 3-way verb choice; both default false so any
// existing caller that doesn't pass them gets the conservative wording
// (never a claim this function can't back up), not the old wrong default:
//   - category-tag fallback (no real product list)      → "tilbyr"
//   - real product list, confirmed direct-sale signal    → "selger"
//   - real product list, no confirmed direct-sale signal → "produserer"
// The closing clause is always "finn kontaktinfo" (no "bestill direkte" any more, 2026-10-18).
//
// Extracted so the DB-derivation logic used by the /produsent/:slug route
// handler is directly unit-testable without a DB — round-2 review found two
// successive malformed-shape bugs here (missing field_provenance entry
// entirely; present but with no `value` key, the phase51_backfill_
// provenance_v1 legacy shape) that no test caught because only the pure
// buildProducerAnswerFirstOpening() itself was tested, always with the two
// signals hand-supplied as literal booleans.
export function deriveProductsAreSourced(productsList: any[], fieldProvenanceProducts: unknown): boolean {
  const provArr: any[] = Array.isArray(fieldProvenanceProducts)
    ? fieldProvenanceProducts
    : (fieldProvenanceProducts ? [fieldProvenanceProducts] : []);
  const hasValidProductProvenance = provArr.some((r) => r && typeof r.value === "string" && r.value.trim() !== "");
  return (productsList || []).length > 0 && hasValidProductProvenance && !fieldHasOnlyInferenceSources(fieldProvenanceProducts as any);
}

export function buildProducerAnswerFirstOpening(params: {
  name: string;
  cityName: string;
  productsList: any[];
  categories: string[];
  /** Page language — Daniel 2026-09-03: this line rendered Norwegian on /en. */
  lang?: Lang;
  /** Real, sourced product catalog (not inference-only) backs productsList — see cross-source-validator.fieldHasOnlyInferenceSources. */
  productsAreSourced?: boolean;
  /** Confirmed direct-sale-channel signal (agent_salgskanal membership, etc). */
  hasDirectSaleSignal?: boolean;
  /** Økologi S3e: the producer has a valid Debio status (info.agent.debioVerified) — organic words may be translated. Default false. */
  organicAllowed?: boolean;
  /** The page has an address, a number, an e-mail, a form or a website to show. Without any the sentence does not send the reader to them. Default true. */
  hasContactInfo?: boolean;
}): string | null {
  const lang: Lang = params.lang || "no";
  const productsAreSourced = params.productsAreSourced ?? false;
  const hasDirectSaleSignal = params.hasDirectSaleSignal ?? false;
  const productNames = (params.productsList || [])
    .map((p: unknown) => productNameText(p))
    .filter(Boolean)
    .map((n: string) => productLabel(n, lang, { organicAllowed: params.organicAllowed === true }))
    .slice(0, 4);
  const catLabels = (params.categories || []).map((c: string) => catLabel(c, lang)).filter(Boolean).slice(0, 3);
  const usingRealProducts = productNames.length > 0 && productsAreSourced;
  // Gate the DISPLAYED item list on the same signal as the verb — not just
  // "is there any productsList at all". An unsourced products array (no
  // caller-supplied evidence) must fall back to category tags for the
  // sentence's content too, or an inference-only/wrong product name (the
  // Bærsentralen "jordbær" class of bug — see cross-source-validator.ts)
  // would still surface verbatim under the softer "tilbyr" verb.
  const sellItems = usingRealProducts ? productNames : catLabels;

  const hasSellItems = sellItems.length > 0;
  const hasCity = !!params.cityName;
  if ((hasSellItems ? 1 : 0) + (hasCity ? 1 : 0) < 2) return null;

  const verbNo = !usingRealProducts ? "tilbyr" : hasDirectSaleSignal ? "selger" : "produserer";
  const verbEn = !usingRealProducts ? "offers" : hasDirectSaleSignal ? "sells" : "produces";
  // dev-request 2026-10-08-malsetning-bestill-direkte-ordlyd-produsentside (Daniel, alt. C):
  // the closing clause no longer urges "bestill direkte" on any page, also with a confirmed
  // sale signal (a producer owner objected). The signal still picks the verb ("selger").
  const hasContactInfo = params.hasContactInfo ?? true;
  const closingNo = hasContactInfo ? " \u2014 finn kontaktinfo under" : "";
  const closingEn = hasContactInfo ? " \u2014 find contact details below" : "";

  if (lang === "en") {
    const whatPartEn = sellItems.slice(0, 3).join(", ") + (sellItems.length > 3 ? " and more" : "");
    return `${nameForPlaceSentence(params.name, params.cityName)} in ${params.cityName} ${verbEn} ${whatPartEn}${closingEn}.`;
  }
  const whatPart = sellItems.slice(0, 3).join(", ") + (sellItems.length > 3 ? " med mer" : "");
  return `${nameForPlaceSentence(params.name, params.cityName)} i ${params.cityName} ${verbNo} ${whatPart}${closingNo}.`;
}

// GEO: FAQPage JSON-LD for city pages (dev-request 2026-06-30-geo-content-structured-data,
// city/category slice). Same quality gate as buildProducerFaqJsonLd: only real, catalog-derived
// facts, never fabricated, and null unless at least 2 questions have an answer — a city page with
// no distinguishing catalog data (no category signal, nobody verified) stays without FAQ schema.
//
// isFylke (dev-request 2026-10-17-integrasjonstest-oppfolging, I-E / SD-02): on a fylke page
// the count is the producers whose registered place lies in the fylke (placeSlugsForCity), so
// the answer says exactly that instead of claiming every producer in the "område". City pages
// are unchanged.
export function buildCityFaqJsonLd(params: {
  cityName: string;
  url: string;
  producerCount: number;
  topCategories: string[];
  verifiedCount: number;
  isFylke?: boolean;
}): any | null {
  const qas: Array<{ q: string; a: string }> = [];

  if (params.producerCount > 0) {
    const producers = params.producerCount === 1 ? "lokal produsent" : "lokale produsenter";
    qas.push({
      q: `Hvor mange lokale produsenter finnes i ${params.cityName}?`,
      a: params.isFylke
        ? `Rett fra Bonden har ${params.producerCount} ${producers} med registrert sted i ${params.cityName}.`
        : `Det er ${params.producerCount} lokale produsenter registrert i ${params.cityName}-området.`,
    });
  }

  if (params.topCategories.length) {
    qas.push({
      q: `Hva slags lokalmat kan jeg finne i ${params.cityName}?`,
      a: `Populære kategorier blant produsentene i ${params.cityName} er ${params.topCategories.join(", ")}.`,
    });
  }

  if (params.verifiedCount > 0) {
    qas.push({
      q: `Er produsentene i ${params.cityName} verifiserte?`,
      a: `Ja — ${params.verifiedCount} av produsentene i ${params.cityName} er verifiserte, og kan kontaktes direkte uten mellomledd.`,
    });
  }

  if (qas.length < 2) return null;

  return {
    "@context": "https://schema.org",
    "@type": "FAQPage",
    "@id": `${params.url}#faq`,
    "mainEntity": qas.map(({ q, a }) => ({
      "@type": "Question",
      "name": q,
      "acceptedAnswer": { "@type": "Answer", "text": a },
    })),
  };
}

// GEO: BreadcrumbList JSON-LD (dev-request 2026-09-24-ai-sok-bli-svaret-rfb,
// slice B3). Pure and unit-testable in isolation, mirroring the
// buildProducerFaqJsonLd/buildCityFaqJsonLd convention above: every item
// passed in must already be real, on-page data (the visible `.bc` breadcrumb
// nav, a canonical URL, a page name) — this function never invents a label,
// it only shapes whatever the caller already renders elsewhere on the page
// into schema.org's ListItem array. No quality gate (unlike the FAQ
// builders) — a breadcrumb trail is always well-formed once the caller has
// at least a "Forside"/home entry, so this always returns an object, never
// null.
export function buildBreadcrumbJsonLd(items: Array<{ name: string; url: string }>): any {
  return {
    "@context": "https://schema.org",
    "@type": "BreadcrumbList",
    "itemListElement": items.map((item, i) => ({
      "@type": "ListItem",
      "position": i + 1,
      "name": item.name,
      "item": item.url,
    })),
  };
}

/** Title of a place page: the words people search for. «gårdsutsalg» only where the name or text the page shows for a producer says it. */
function cityPageTitle(lang: Lang, city: string, producers: readonly any[]): string {
  if (lang !== "no") return t(lang, "city.title", { city });
  const shop = producers.some((a) => saysOwnFarmShop(String(a.name || "")) || saysOwnFarmShop(cardDescription(a, "no")));
  return `${shop ? "Lokalmat og gårdsutsalg" : "Lokalmat"} i ${city}${producers.length >= 3 ? ` — ${producers.length} produsenter` : ""}`;
}

// ─── dev-request 2026-07-19-en-produsentsider-engelsk-innhold ──────────────
// /en/produsent/<slug> pages were reusing the NB <title> and meta-description
// almost verbatim (Google flags them as thin duplicates of /produsent/<slug>).
// These two builders are pure functions — extracted out of the route handler
// specifically so they're directly unit-testable (see
// src/routes/rfb-producer-en-seo.test.ts), following the same pattern as
// experiences-seo.ts's seoPageTitle(). The NB/"no" branch of each is
// byte-for-byte the pre-existing inline template-literal behavior; only the
// "en" branch is new. Zero LLM/API calls — template/field-based only, per
// the dev-request spec.

/**
 * What a producer page shows that people search for next to the name, in the
 * title's words: «åpningstider, adresse og varer». "" with fewer than two.
 */
export function titleFacts(has: { hours: boolean; address: boolean; products: boolean; phone: boolean }): string {
  const words = [has.hours && "åpningstider", has.address && "adresse", has.products && "varer", has.phone && "telefon"].filter(Boolean).slice(0, 3) as string[];
  return words.length < 2 ? "" : `${words.slice(0, -1).join(", ")} og ${words[words.length - 1]}`;
}

/** True when an address says where to go: a house number, not only the town and postcode or a PO box. */
export function hasStreetAddress(address: unknown): boolean {
  return typeof address === "string" && /\d/.test(address.replace(/\b(postboks|p\.?\s?b\.?)\s*\d+/gi, "").replace(/\b\d{4}(?=\s+\p{L}|\s*$)/gu, ""));
}

/**
 * Half of the producer pages carry titleFacts() in the title, by their slug
 * (A2A dev-request 2026-12-25-rfb-titler-etter-sok): the other half is what the
 * clicks are compared with. A2A scripts/title-test-report.py splits the same way.
 */
export function inTitleTest(slug: string): boolean {
  return createHash("sha256").update(slug).digest()[0] % 2 === 1;
}

/**
 * Producer-page <title>. NB output is unchanged. EN output gets a distinct
 * fallback suffix when cityName is empty, so an English page for a cityless
 * agent no longer renders a title byte-identical to the NB page's title.
 */
export function buildProducerPageTitle(
  agentName: string,
  cityName: string,
  lang: Lang,
  updatedAtDate: Date | null,
  now: Date = new Date(),
  facts: string = ""
): string {
  if (facts && lang === "no") {
    const name = cityName ? nameForPlaceSentence(agentName, cityName) : agentName;
    // «Bakeriet i Lom», not «Bakeriet i Lom i Lom».
    const saysTown = !cityName || ` ${name.toLowerCase()}`.endsWith(` ${cityName.toLowerCase()}`);
    return `${name}${saysTown ? "" : ` i ${cityName}`}: ${facts}`;
  }
  let suffix: string;
  if (cityName) {
    suffix = t(lang, "producer.title_suffix", { city: cityName });
  } else if (lang === "en") {
    suffix = t(lang, "producer.title_suffix_no_city");
  } else {
    suffix = "";
  }
  // dev-request 2026-10-27-produsentside-sted-dobbelt: «Tverås Gårdsmat — Malm
  // — Lokal matprodusent i Malm» → «Tverås Gårdsmat — Lokal matprodusent i
  // Malm». Only when the city suffix is actually added; otherwise unchanged.
  const titleName = cityName ? nameForPlaceSentence(agentName, cityName) : agentName;
  return `${titleName}${suffix}${titleFreshnessSuffix(updatedAtDate, now, 30, lang)}`;
}


/**
 * Producer-page <meta name="description">. NB output is built from the raw NB
 * `safeDescription` via safeMetaDescription(); the page passes the start of the
 * longer text (aboutAsMetaDescription) for a profile without one. EN
 * output is built ENTIRELY from structured/templated fields — agentName,
 * cityName, primaryCategory, productCount — and never touches
 * safeDescription/rawDescription, so untranslated NB prose can never leak
 * into an EN <meta> tag.
 */
export function buildProducerMetaDescription(
  agentName: string,
  cityName: string,
  lang: Lang,
  safeDescription: string,
  primaryCategory: string,
  productCount: number
): string {
  if (lang !== "en") {
    return `${cityName ? `${nameForPlaceSentence(agentName, cityName)} i ${cityName}` : agentName}. ${safeMetaDescription(safeDescription) || "Lokalprodusert mat i Norge."}`;
  }
  let desc = cityName
    ? `${nameForPlaceSentence(agentName, cityName)} is a local food producer in ${cityName}, Norway.`
    : `${agentName} is a local food producer in Norway.`;
  if (primaryCategory) desc += ` ${formatCatEn(primaryCategory)}.`;
  if (productCount > 0) desc += ` ${productCount} product${productCount === 1 ? "" : "s"} listed.`;
  return desc;
}

// ─── Role/vetted gate for /produsent/:slug (dev-request 2026-07-23-crm-
// house-bucket-kimaere-opprydding, extracted as a reusable helper by
// dev-request 2026-09-03-rfb-korrigering-navn-sted-kategorier, Mål 1) ──────
// This route serves two intentional kinds of public page: real producers
// (role='producer') and umbrella-tagged agents (lokallag/venues/market
// networks, discriminated by `umbrella_type` being non-null regardless of
// `role`). ANY other active agent — role='logistics', 'consumer', 'quality',
// 'price-intel', or a legacy row with an unexpected role — must never get a
// public producer page just because it's `is_active=1` and its slugified
// name happens to match. A self-registered profile that hasn't been vetted
// by a human yet must also be refused, exactly like an unknown slug — never
// leak "this exists but is hidden".
//
// Factored out so BOTH the primary agent lookup below AND a slug-alias hit
// (Mål 1 — an old, abandoned slug resolving to the agent's current page) run
// through the exact same SQL/logic: a revived alias must never reach a
// non-producer, non-umbrella, or not-yet-vetted agent's page either.
//
// `requestedSlug` is only used for the log lines below (so a suppressed
// alias hit still logs against the URL a visitor actually typed).
function passesRoleGate(
  agent: { id: string; name: string; role?: string },
  requestedSlug: string,
): boolean {
  return roleGateVerdict(agent, requestedSlug) === "pass";
}

/**
 * passesRoleGate with the reason: "pending_review" = the row fails ONLY
 * because it is a self-registered profile not yet vetted (role gate and
 * listability both pass); every other failure is "fail". Same query, same
 * log lines as before.
 */
function roleGateVerdict(
  agent: { id: string; name: string; role?: string },
  requestedSlug: string,
): "pass" | "pending_review" | "fail" {
  let roleGateUmbrellaType: string | null = null;
  let roleGateIsVetted = 1;
  let roleGateListable = true;
  let roleGateAwaitingReview = false;
  try {
    const row = getDb()
      .prepare("SELECT umbrella_type, is_vetted, catalog_hidden, vertical_id, origin FROM agents WHERE id = ?")
      .get(agent.id) as { umbrella_type: string | null; is_vetted: number | null; catalog_hidden: number | null; vertical_id: string | null; origin: string | null } | undefined;
    roleGateUmbrellaType = row ? row.umbrella_type : null;
    roleGateAwaitingReview = row ? isAwaitingSelfRegisteredReview(row) : false;
    // is_vetted defaults to 1 in the schema (see database/init.ts) — a
    // NULL/undefined read (shouldn't happen post-migration, but this
    // route never fabricates trust either way) is treated as vetted.
    roleGateIsVetted = row && row.is_vetted != null ? row.is_vetted : 1;
    // dev-request 2026-10-01-rfb-skjult-testprodusent-for-ordreflyt (AC3):
    // the hidden test fixture and dental/experiences rows in `agents` 404
    // here exactly like an unknown slug (shared predicate, agent-visibility.ts).
    roleGateListable = row ? isPubliclyListable(row) : true;
  } catch (e) {
    console.error("[seo] role-gate umbrella lookup failed:", e);
  }
  const agentIsUmbrellaForGate = !!roleGateUmbrellaType;
  const failsRoleGate = failsProducerRoleGate(agent.role, agentIsUmbrellaForGate);
  if (failsRoleGate || !roleGateIsVetted || !roleGateListable) {
    if (!roleGateListable) {
      console.log(`[seo:listability-gate] suppressed hidden/non-RFB agent ${agent.id} on /produsent/${requestedSlug}`);
    } else if (!roleGateIsVetted) {
      console.log(`[seo:quarantine-gate] suppressed not-yet-vetted agent ${agent.id} (${agent.name}) on /produsent/${requestedSlug}`);
    } else {
      console.log(`[seo:role-gate] suppressed non-producer, non-umbrella agent ${agent.id} (${agent.name}, role=${agent.role}) on /produsent/${requestedSlug}`);
    }
    return !failsRoleGate && roleGateListable && !roleGateIsVetted && roleGateAwaitingReview ? "pending_review" : "fail";
  }
  return "pass";
}

// ─── Owner view of an unvetted self-registered profile (dev-request
// 2026-11-10-rfb-registreringer-og-eierkrav-folges-opp, S4a) ──────────────
// OWNER_PENDING_PROFILE_VIEW_ENABLED ("1"/"true", read at call time, default
// OFF): a verified owner (isVerifiedOwner, session for exactly this agent)
// who opens their own self-registered profile while it waits for
// self-registered-review-approve gets a private 200 «Under godkjenning» page
// instead of the 404. Everyone else — and everything with the flag off —
// keeps today's 404. Only the name is shown; nothing is written, nothing
// becomes public, no sitemap entry. Flag off = no session lookup, no query.
export const OWNER_PENDING_PROFILE_VIEW_FLAG = "OWNER_PENDING_PROFILE_VIEW_ENABLED";

export function ownerPendingProfileViewEnabled(): boolean {
  const v = process.env[OWNER_PENDING_PROFILE_VIEW_FLAG];
  return v === "1" || v === "true";
}

function renderOwnerPendingProfilePage(agent: { id: string; name: string }, slug: string, lang: Lang): string {
  const en = lang === "en";
  const name = String(agent.name || "");
  const portalHref = ownerShellLinks(agent.id).oversikt;
  return shell(
    en ? `Under review — ${name}` : `Under godkjenning — ${name}`,
    en ? "Your profile is under review" : "Profilen din er under godkjenning",
    `<div class="sec" style="text-align:center;padding:64px 24px 32px;">
            <h1 style="font-size:2rem;margin-bottom:12px;">${escapeHtml(name)}</h1>
            <p style="font-size:1.2rem;margin-bottom:12px;"><strong>${escapeHtml(en ? "Your profile is under review" : "Profilen din er under godkjenning")}</strong></p>
            <p style="color:var(--g500);max-width:640px;margin:0 auto 28px;">${escapeHtml(en
              ? "We review the profile within two working days. Until it is approved, only you can see this page. Questions? Reply to our e-mail or contact customer service."
              : "Vi ser over profilen innen to virkedager. Til den er godkjent, er det bare du som ser denne siden. Har du spørsmål, svar på e-posten fra oss eller skriv til kundeservice.")}</p>
            <a href="${escapeHtml(portalHref)}" class="city-pill">${escapeHtml(en ? "Go to your owner page →" : "Gå til eiersiden din →")}</a>
          </div>`,
    { lang, robots: "noindex", canonical: `${BASE_URL}${localizedPath("/produsent/" + slug, lang)}`, pathForAlternate: `/produsent/${encodeURIComponent(slug)}`, ...(isRfbSmasiderV2Enabled() ? { side: { kind: "tomt", own: true } as SideV2 } : {}) },
  );
}

// ─── E-mail on the producer profile (dev-request
// 2026-09-09-epost-eksponering-skjerming-mot-masseinnhosting, slice 3: S-A1 and
// S-A3 on rettfrabonden.com /produsent/:slug) ──────────────────────────────
// With EMAIL_REVEAL_GUARD_RFB on, the profile page gives the producer's
// e-mail (the mailto: line on the producer and the umbrella contact card, and
// JSON-LD `email`) only within the per-IP limit of
// services/email-reveal-guard.ts — one RFB counter per client, which the
// later REST/A2A/MCP slice (S-A5) shares, and a profile seen again in the
// window is free. Over the limit the contact card shows «Vis e-post», a plain
// link to GET /produsent/:slug/epost (no script), and the address is nowhere
// in the HTML; JSON-LD has no `email`. CCBot (S-A3) gets neither the address
// nor «Vis e-post», also on its first request. With the switch on the page
// depends on the client, so it is Cache-Control: private. Switch off:
// revealEmailFor is not called and the page and its headers are
// byte-identical to main. Platform addresses (kontakt@…) are not producer
// e-mail and are left alone. The guard's log line carries profile ids and
// counts only, never an address or an IP.
const RFB_EMAIL_REVEAL_LABEL: Readonly<Record<Lang, string>> = { no: "Vis e-post", en: "Show e-mail", sv: "Visa e-post" };

/** The path of the «Vis e-post» endpoint for a producer slug (localized like the profile). */
export function rfbEmailRevealPath(slug: string, lang: Lang = "no"): string {
  return localizedPath(`/produsent/${encodeURIComponent(slug)}/epost`, lang);
}

/**
 * How the profile shows the producer's e-mail to this request: null = switch
 * off (change nothing); "show" = as today; "reveal" = «Vis e-post» without the
 * address; "none" = nothing (CCBot, or no e-mail shown).
 */
function rfbProfileEmailView(req: Request, res: Response, agentId: string, email: unknown): "show" | "reveal" | "none" | null {
  if (!emailRevealGuardEnabled("rfb")) return null;
  res.set("Cache-Control", "private");
  if (!email || !agentId) return "none";
  const allowed = revealEmailFor(req, "rfb", [agentId]);
  if (allowed !== null && allowed.has(agentId)) return "show";
  return isCcBotUserAgent(req.get("user-agent")) ? "none" : "reveal";
}

/** The contact-card line for «Vis e-post» (same markup as the e-mail line, the link instead of the address). */
function rfbEmailRevealItem(slug: string, lang: Lang): string {
  return `<div class="ct-item"><div class="ct-icon">&#9993;</div><div><div class="ct-label">${escapeHtml(t(lang, "producer.email"))}</div><div class="ct-val"><a href="${escapeHtml(rfbEmailRevealPath(slug, lang))}" rel="nofollow">${escapeHtml(RFB_EMAIL_REVEAL_LABEL[lang] || RFB_EMAIL_REVEAL_LABEL.no)}</a></div></div></div>`;
}

// ─── S-D1: contact form instead of e-mail (dev-request
// 2026-09-09-epost-eksponering-skjerming-mot-masseinnhosting, «Kontaktskjema
// som valg per profil») ────────────────────────────────────────────────────
// Only with CONTACT_FORM_RFB on and agents.contact_form_only = 1 (set by an
// admin when the producer asks). The page then carries this form in place of
// the e-mail line (and of «Vis e-post»), JSON-LD has no `email`, and POST
// /produsent/:slug/kontakt forwards the message (services/contact-form-only.ts).
// A plain HTML form post, no script. S-D2 (REST/A2A/MCP) and S-D3 (dental,
// experiences) are later slices.
type ContactFormCopy = {
  label: string; name: string; email: string; message: string; note: string; send: string; honey: string;
  thanksTitle: string; thanks: string; back: string; invalidTitle: string; invalid: Record<ContactFormField, string>;
  limitedTitle: string; limited: string; failedTitle: string; failed: string; notFound: string; findProducers: string;
};
const RFB_CONTACT_FORM_COPY: Readonly<Record<"no" | "en", ContactFormCopy>> = {
  no: {
    label: "Send melding til produsenten",
    name: "Navn",
    email: "Din e-post (for svar)",
    message: "Melding",
    note: "Rett fra Bonden sender meldingen videre til produsenten. Produsenten svarer direkte til e-postadressen du oppgir.",
    send: "Send melding",
    honey: "Ikke fyll ut dette feltet",
    thanksTitle: "Takk for meldingen",
    thanks: "Meldingen er sendt videre til produsenten. Svaret kommer direkte fra produsenten til e-postadressen du oppga.",
    back: "Tilbake til",
    invalidTitle: "Meldingen ble ikke sendt",
    invalid: {
      name: `Skriv inn navnet ditt (høyst ${CONTACT_FORM_NAME_MAX} tegn).`,
      reply_email: "Skriv inn en gyldig e-postadresse, så produsenten kan svare deg.",
      message: `Skriv en melding (høyst ${CONTACT_FORM_MESSAGE_MAX} tegn).`,
    },
    limitedTitle: "For mange meldinger",
    limited: "Det er sendt for mange meldinger herfra den siste timen. Prøv igjen senere.",
    failedTitle: "Meldingen ble ikke sendt",
    failed: "Noe gikk galt da meldingen skulle sendes. Prøv igjen senere.",
    notFound: "Ikke funnet",
    findProducers: "Finn produsenter →",
  },
  en: {
    label: "Send a message to the producer",
    name: "Name",
    email: "Your e-mail (for the reply)",
    message: "Message",
    note: "Rett fra Bonden forwards your message to the producer. The producer replies directly to the e-mail address you give.",
    send: "Send message",
    honey: "Leave this field empty",
    thanksTitle: "Thank you for your message",
    thanks: "Your message has been forwarded to the producer. The reply comes directly from the producer to the e-mail address you gave.",
    back: "Back to",
    invalidTitle: "The message was not sent",
    invalid: {
      name: `Enter your name (at most ${CONTACT_FORM_NAME_MAX} characters).`,
      reply_email: "Enter a valid e-mail address so the producer can reply.",
      message: `Write a message (at most ${CONTACT_FORM_MESSAGE_MAX} characters).`,
    },
    limitedTitle: "Too many messages",
    limited: "Too many messages have been sent from here in the last hour. Please try again later.",
    failedTitle: "The message was not sent",
    failed: "Something went wrong while sending the message. Please try again later.",
    notFound: "Not found",
    findProducers: "Find producers →",
  },
};
function rfbContactFormCopy(lang: Lang): ContactFormCopy {
  return lang === "en" ? RFB_CONTACT_FORM_COPY.en : RFB_CONTACT_FORM_COPY.no;
}

/** The path of the contact-form POST for a producer slug (localized like the profile). */
export function rfbContactFormPath(slug: string, lang: Lang = "no"): string {
  return localizedPath(`/produsent/${encodeURIComponent(slug)}/kontakt`, lang);
}

/** The contact-card item with the form (replaces the e-mail line). */
function rfbContactFormItem(slug: string, lang: Lang): string {
  const c = rfbContactFormCopy(lang);
  const field = "display:block;width:100%;box-sizing:border-box;padding:8px 10px;margin:4px 0 10px;border:1px solid #d1d5db;border-radius:6px;font:inherit";
  return `<div class="ct-item" id="kontaktskjema"><div class="ct-icon">&#9993;</div><div style="flex:1;min-width:0"><div class="ct-label">${escapeHtml(c.label)}</div><div class="ct-val">`
    + `<form method="post" action="${escapeHtml(rfbContactFormPath(slug, lang))}" class="pf-contact-form">`
    + `<div hidden aria-hidden="true" style="display:none"><label>${escapeHtml(c.honey)} <input type="text" name="${CONTACT_FORM_HONEYPOT_FIELD}" value="" tabindex="-1" autocomplete="off"></label></div>`
    + `<label style="display:block">${escapeHtml(c.name)}<input type="text" name="name" required maxlength="${CONTACT_FORM_NAME_MAX}" autocomplete="name" style="${field}"></label>`
    + `<label style="display:block">${escapeHtml(c.email)}<input type="email" name="reply_email" required maxlength="${CONTACT_FORM_EMAIL_MAX}" autocomplete="email" style="${field}"></label>`
    + `<label style="display:block">${escapeHtml(c.message)}<textarea name="message" required maxlength="${CONTACT_FORM_MESSAGE_MAX}" rows="5" style="${field};resize:vertical"></textarea></label>`
    + `<p style="font-size:.82rem;color:var(--g500);margin:0 0 10px">${escapeHtml(c.note)}</p>`
    + `<button type="submit" style="background:var(--green-700,#15803d);color:#fff;padding:9px 20px;border:none;border-radius:6px;font-weight:600;cursor:pointer">${escapeHtml(c.send)}</button>`
    + `</form></div></div></div>`;
}

/** A market place or network between two seasons: says so, with the last market day we know of. "" while a market is open or ahead, or when none is known. */
function betweenSeasonsCard(agentId: string): string {
  const last = lastMarketDay(agentId);
  if (!last) return "";
  const day = new Date(`${last}T12:00:00Z`).toLocaleDateString("nb-NO", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });
  return `
        <div class="card">
          <div class="card-head"><span>&#128197;</span><h3>Kommende markedsdager</h3></div>
          <div class="card-body"><p>Ingen markedsdager er satt opp akkurat nå. Den siste vi kjenner til, var ${escapeHtml(day)}.</p></div>
        </div>`;
}

router.get("/produsent/:slug", (req: Request, res: Response) => {
  const lang = req.lang;
  const slug = (req.params.slug as string).toLowerCase();

  try {
    // Phase 5.11 A4.4 (PR-50 hotfix): the main agent lookup must include
    // umbrella-tagged agents — A4.3's migration tagged 14 lokallag + 58
    // venues, and PR-48's filter (umbrella_type IS NULL) on getActiveAgents()
    // was hiding all 70+ of those slugs from this route, returning 404 for
    // /produsent/bondens-marked-norge, /produsent/bondens-marked-mandal, etc.
    // The dedicated method below queries `WHERE is_active = 1` (no umbrella
    // filter). Downstream logic in this handler already branches on
    // umbrellaRow.umbrella_type to render either the umbrella-stub OR the
    // producer template, so all we need to do is let the lookup find them.
    //
    // The `agents` list below is still producer-only — it powers suggestions,
    // related producers, and the fuzzy fallback. Suggestions on the 404 page
    // should be PRODUCERS (humans typing producer names), not umbrellas, so
    // getActiveAgents()'s filter is correct there.
    let agent = marketplaceRegistry.getAgentBySlugIncludingUmbrellas(slug);
    const agents = marketplaceRegistry.getActiveAgents();

    // ─── Role gate (dev-request 2026-07-23-crm-house-bucket-kimaere-opprydding) ──
    // This route serves two intentional kinds of public page: real producers
    // (role='producer') and umbrella-tagged agents (Phase 5.11 A4.3/A4.4 above —
    // lokallag/venues/market networks, discriminated by `umbrella_type` being
    // non-null regardless of `role`). ANY other active agent — role='logistics',
    // 'consumer', 'quality', 'price-intel', or a legacy row with an unexpected
    // role — must never get a public producer page just because it's
    // `is_active=1` and its slugified name happens to match. Concretely: agent
    // 2b5fc7a6 ("Rett fra Bonden", role='logistics') is a de-facto CRM house
    // bucket that also inherited a real producer's data via a batch mismatch,
    // and was rendering live at /produsent/rett-fra-bonden with that data in
    // its JSON-LD. This is a general rule, not a special case for that one id:
    // any non-producer, non-umbrella agent is treated exactly like "not
    // found" below, so the URL 404s / fuzzy-redirects like any unknown slug.
    //
    // Legacy rows with role=null are tolerated (same convention as the
    // producer/umbrella guard in admin-affiliations.ts) — only an EXPLICIT
    // non-producer role is rejected. Umbrella-tagged agents are exempted from
    // the role check entirely: they're looked up by the same call but are a
    // distinct, intentional rendering path (see isUmbrella below).
    // dev-request 2026-08-03-mikhailo-quarantine-gates (Gate 1): a
    // self-registered profile that hasn't been vetted by a human yet must
    // 404 exactly like an unknown slug — never leak "this exists but is
    // hidden". Unconditional (applies to producers AND umbrella rows
    // alike, though umbrellas are never self-registered in practice).
    if (agent) {
      const gate = roleGateVerdict(agent, slug);
      if (gate !== "pass") {
        // S4a: the verified owner's own pending profile → «Under godkjenning»
        // (private, noindex). Flag off: short-circuits before any session lookup.
        if (gate === "pending_review" && ownerPendingProfileViewEnabled() && isVerifiedOwner(agent.id, verifyOwnerSession(req))) {
          console.log(`[seo:quarantine-gate] owner pending view for agent ${agent.id}`);
          res.setHeader("X-Robots-Tag", "noindex");
          res.setHeader("Cache-Control", "private, no-store");
          return res.status(200).send(renderOwnerPendingProfilePage(agent, slug, lang));
        }
        agent = undefined;
      }
    }

    // dev-request 2026-10-22-rfb-mine-valg-eierbrytere S1b punkt 6: an
    // owner-paused profile is not a 404 — the page says «Midlertidig pause»
    // and asks not to be indexed. OWNER_PAUSE_ENABLED off = never reached.
    // S2c-2: the same page for visibility.profile off (isProfileOwnerHidden;
    // no query unless OWNER_PAUSE_ENABLED or OWNER_FEATURES_ENFORCE is on).
    if (agent && (ownerPauseEnabled() || ownerVisibilityEnforced())) {
      if (isProfileOwnerHidden(getDb(), agent.id)) {
        const en = lang === "en";
        const name = String(agent.name || "");
        res.setHeader("X-Robots-Tag", "noindex");
        return res.status(200).send(shell(
          en ? `Temporarily paused — ${name}` : `Midlertidig pause — ${name}`,
          en ? `${name} has temporarily paused their profile.` : `${name} har satt profilen sin på midlertidig pause.`,
          `<div class="sec" style="text-align:center;padding:64px 24px 32px;">
            <h1 style="font-size:2rem;margin-bottom:12px;">${escapeHtml(name)}</h1>
            <p style="font-size:1.2rem;margin-bottom:12px;"><strong>${en ? "Temporarily paused" : "Midlertidig pause"}</strong></p>
            <p style="color:var(--g500);max-width:640px;margin:0 auto 28px;">${en ? "The producer has paused this profile for now." : "Produsenten har satt profilen på pause en periode."}</p>
            <a href="${localizedPath("/sok", lang)}" class="city-pill">${en ? "Find other producers →" : "Finn andre produsenter →"}</a>
          </div>`,
          { lang, robots: "noindex", canonical: `${BASE_URL}${localizedPath("/produsent/" + slug, lang)}`, pathForAlternate: `/produsent/${encodeURIComponent(slug)}`, side: { kind: "tomt", own: true } },
        ));
      }
    }

    // S2c-2: the owner's other visibility choices for this page — empty,
    // without a query, unless OWNER_FEATURES_ENFORCE is on and the profile is
    // allowlisted.
    //   english off        → no /en page: 302 to the Norwegian page (with
    //                        ?setlang=no while the language session is on, so
    //                        the session cannot bounce it back to /en), and
    //                        no EN hreflang / switcher link on the NO page.
    //   search_engines off → noindex (meta + X-Robots-Tag).
    const ownerHidden = agent ? ownerHiddenChoices(agent.id) : null;
    if (agent && lang === "en" && ownerHidden?.has("english")) {
      const noUrl = "/produsent/" + encodeURIComponent(slug);
      return res.redirect(302, isLangCookieRedirectEnabled() ? `${noUrl}?setlang=no` : noUrl);
    }
    const ownerNoIndex = !!ownerHidden?.has("search_engines");
    if (agent && ownerNoIndex) res.setHeader("X-Robots-Tag", "noindex");

    if (!agent) {
      // ─── Slug-alias check (dev-request 2026-09-03-rfb-korrigering-navn-
      // sted-kategorier, Mål 1) ───────────────────────────────────────────
      // An exact historical-rename match is stronger evidence than the
      // fuzzy name-similarity guess below, so it's checked FIRST. Runs the
      // alias hit through the exact same role/is_vetted gate as the primary
      // lookup above (passesRoleGate) — a revived alias must never become a
      // back door to a non-producer, non-umbrella, or not-yet-vetted
      // agent's page. No hit, or gate failure -> fall through unchanged to
      // the existing fuzzy fallback.
      const aliasHit = marketplaceRegistry.resolveAgentSlugAlias(slug);
      if (aliasHit && passesRoleGate(aliasHit, slug)) {
        const canonical = slugify(aliasHit.name);
        if (canonical && canonical !== slug) {
          // 301 tells crawlers to update their index — same rationale as
          // the fuzzy-match redirect below, but backed by an exact
          // historical record instead of a similarity guess.
          return res.redirect(301, withRequestQuery(localizedPath("/produsent/" + canonical, lang), req.originalUrl));
        }
      }

      // Fuzzy fallback so AI-engine traffic that constructs slugs from
      // names (e.g. Perplexity citing "bondens-marked-grunerlokka" when
      // the canonical is "bondens-marked-birkelunden-grunerlokka") gets
      // a useful page instead of a dead end.
      const match = findProducerMatches(slug, agents);

      if (match.redirect) {
        const canonical = slugify(match.redirect.name);
        if (canonical && canonical !== slug) {
          // 301 tells crawlers to update their index — preserves SEO juice
          // and teaches Perplexity/ChatGPT/Claude the canonical URL.
          return res.redirect(301, withRequestQuery(localizedPath("/produsent/" + canonical, lang), req.originalUrl));
        }
      }

      const totalAgents = agents.length;
      const enS = lang === "en";
      const suggestionsHtml = match.suggestions.length
        ? `<div class="sec">
            <h2 style="font-size:1.4rem;margin-bottom:8px;">${enS ? "Did you mean any of these?" : "Mente du noen av disse?"}</h2>
            <p style="color:var(--g500);margin-bottom:24px;">${enS ? `We have ${totalAgents}+ producers. These are the closest matches for what you searched.` : `Vi har ${totalAgents}+ produsenter. Disse ligner mest på det du søkte etter.`}</p>
            <div class="grid">${applyPublishedTranslations(match.suggestions, lang).map((a: any) => producerCard(a, undefined, lang)).join("")}</div>
          </div>`
        : "";

      // HTTP 404 status (soft-200 hurts Google ranking) but rich body so
      // AI agents and humans can still find what they were after.
      const en = lang === "en";
      return res.status(404).send(shell(
        en ? `Producer not found — ${getConfig().display_name}` : `Produsent ikke funnet — ${getConfig().display_name}`,
        en
          ? `We couldn't find a producer at URL «${slug}». Search or browse our ${totalAgents}+ food producers across Norway.`
          : `Vi fant ingen produsent med URL «${slug}». Søk eller bla blant ${totalAgents}+ ${getConfig().domain_dictionary.entity_plural_long} i hele Norge.`,
        `<div class="sec" style="text-align:center;padding:64px 24px 32px;">
          <h1 style="font-size:2rem;margin-bottom:12px;">${en ? "Producer not found" : "Produsent ikke funnet"}</h1>
          <p style="color:var(--g500);max-width:640px;margin:0 auto 28px;">${en ? "The URL" : "URL-en"} <code style="background:var(--g100);padding:2px 8px;border-radius:4px;">/produsent/${escapeHtml(slug)}</code> ${en ? "doesn't match any producer in our network. The link may be outdated, or the producer name may have changed." : "matcher ingen produsent i nettverket vårt. Lenken kan være utdatert, eller produsentnavnet kan ha endret seg."}</p>
          <form action="${localizedPath("/sok", lang)}" method="get" style="max-width:520px;margin:0 auto 24px;display:flex;gap:8px;">
            <input type="text" name="q" placeholder="${en ? "Search for food, place or producer…" : "Søk etter mat, sted eller produsent…"}" aria-label="${en ? "Search producers" : "Søk produsenter"}" style="flex:1;padding:14px 16px;border:1px solid var(--g300);border-radius:10px;font-size:1rem;">
            <button type="submit" style="padding:14px 24px;background:var(--green);color:#fff;border:0;border-radius:10px;font-weight:600;cursor:pointer;">${en ? "Search" : "Søk"}</button>
          </form>
          <div style="display:flex;gap:12px;justify-content:center;flex-wrap:wrap;">
            <a href="${localizedPath("/oslo", lang)}" class="city-pill">Oslo</a>
            <a href="${localizedPath("/bergen", lang)}" class="city-pill">Bergen</a>
            <a href="${localizedPath("/trondheim", lang)}" class="city-pill">Trondheim</a>
            <a href="${localizedPath("/stavanger", lang)}" class="city-pill">Stavanger</a>
            <a href="${localizedPath("/sok", lang)}" class="city-pill">${en ? "See all " + totalAgents + "+ producers →" : "Se alle " + totalAgents + "+ produsenter →"}</a>
          </div>
        </div>
        ${suggestionsHtml}`,
        {
          extraCss: `.city-pill{display:inline-block;padding:10px 18px;background:var(--g100);color:var(--g700);border-radius:999px;font-weight:500;text-decoration:none;transition:all .15s;}.city-pill:hover{background:var(--green);color:#fff;}`,
          lang,
          // encodeURIComponent (2026-07-30): `slug` is unvalidated req.params input reaching
          // this 404 branch WITHOUT having matched any real record — unlike every other
          // pathForAlternate call site in this file (all in success branches where the slug
          // already matched a real, pre-sanitized DB row). shell() interpolates
          // pathForAlternate into hreflang <link> tags with no HTML-attribute escaping, so an
          // unencoded slug here is a reflected-XSS sink (round-1 independent review, fresh
          // context, caught this — same class as the `canonical` field below).
          pathForAlternate: "/produsent/" + encodeURIComponent(slug),
          robots: "noindex, follow",
          // dev-request 2026-07-28-rfb-404-indexerbar-og-sitemap-duplikater: self-canonical,
          // not the shell() BASE_URL default — a 404 must never claim the homepage as its
          // canonical URL. encodeURIComponent: same reflected-XSS sink as pathForAlternate
          // above.
          canonical: BASE_URL + localizedPath("/produsent/" + encodeURIComponent(slug), lang),
          side: { kind: "tomt", perhaps: match.suggestions.map((a: any) => ({ id: String(a.id), href: localizedPath("/produsent/" + slugify(a.name), lang), name: String(a.name || ""), place: String(a.city || a.location?.city || "") })) },
        }
      ));
    }

    // Track producer page view for analytics dashboard (is_owner, traffic
    // class and Referer-derived source are read off the request).
    const cityName = (agent as any).city || (agent as any).location?.city || "";
    analyticsService.trackAgentView(req, agent.id, agent.name, cityName);

    // ── PR-30: freshness signal ─────────────────────────────────────
    // agent_knowledge.updated_at (TEXT, ISO 8601) is bumped on every
    // enrichment write (PR-24/PR-28 wired this into the hourly verifier).
    // We surface that as:
    //   1. A visible <time> badge near the top of this page
    //   2. A "(oppdatert <month>)" suffix on <title> when <30d old
    //   3. <lastmod> per URL in /sitemap.xml
    // Fallback: created_at if updated_at is null (legacy rows).
    let updatedAtDate: Date | null = null;
    try {
      const fresh = getDb()
        .prepare("SELECT updated_at, created_at FROM agent_knowledge WHERE agent_id = ?")
        .get(agent.id) as { updated_at?: string; created_at?: string } | undefined;
      if (fresh) {
        updatedAtDate = parseIsoOrSqlite(fresh.updated_at) || parseIsoOrSqlite(fresh.created_at);
      }
    } catch (e) {
      console.error("[seo] freshness query failed:", e);
    }

    // Phase 5.4a M2 — claim status (server-rendered so AI bots see CTA per A3).
    // FIX 2026-05-10: PR-8 used agents.claimed_at directly, but canonical claim signal
    // is agent_claims.status='verified' (used by /api/marketplace/agents and elsewhere).
    // M1's magic-link-verify doesn't currently write to agents.claimed_at, so the
    // direct-column probe always returned false, breaking Variant A.
    let isClaimed = false;
    try {
      isClaimed = knowledgeService.isAgentClaimed(agent.id);
    } catch (e) {
      console.error("[seo] claim status query failed:", e);
    }

    // withGoogleRating: the profile stat reads it, RATING_DISPLAY_MODE decides (S4-A1a).
    // Økologi S1.7: the owner's auto.debio switch off → no organic display at
    // all (getAgentInfo then filters as for a producer without status).
    const debioSwitchOff = debioSwitchOffAgentIds([agent.id]).has(agent.id);
    const info = knowledgeService.getAgentInfo(agent.id, { withGoogleRating: true, debioSwitchOff });
    // Økologi S3e: product names on /en and /sv translate an organic word only
    // for a producer with a valid Debio status (same signal as the badge).
    const productOrganicOpts = { organicAllowed: info?.agent.debioVerified === true };
    // dev-request 2026-10-22-rfb-mine-valg-eierbrytere S2c-1: the owner's
    // contact / price / stats choices (null = not enforced, page as before).
    const ownerChoices = publicFieldChoices(agent.id);
    // «Mine valg» S2f (Daniel 2026-10-28): the public counts (the tiles below
    // and the «Aktivitet» numbers) need at least PUBLIC_STATS_MIN_VIEWS (20)
    // page views from people over 12 months, the owner's own «Sett» (same
    // path as owner-stats: slugify(name)); stats.public_counts off always hides.
    const publicCountsOn = publicCountsShown(getDb(), agent.id, `/produsent/${slugify(String(agent.name || ""))}`, ownerChoices ? ownerChoices.publicCounts : null);
    const k = withoutHiddenFields((info?.knowledge || {}) as any, ownerChoices);
    const meta = (info?.meta || {}) as any;
    // Slice 3 (S-A1/S-A3): the e-mail this request may see. Switch off → null
    // → k.email, exactly as before.
    // S-D1: a profile with the contact-form-only flag (CONTACT_FORM_RFB on)
    // shows a contact form instead of the e-mail, «Vis e-post» and JSON-LD
    // `email`; the guard is then asked about no e-mail (nothing counted).
    // Switch off → the flag is not read, exactly as before.
    const contactFormOnly = contactFormEnabled("rfb") && isContactFormOnly(getDb(), agent.id);
    const contactFormShown = contactFormOnly && typeof k.email === "string" && k.email.trim() !== "";
    const emailView = rfbProfileEmailView(req, res, agent.id, contactFormOnly ? null : k.email);
    const shownEmail = contactFormOnly ? null : emailView === null || emailView === "show" ? k.email : null;
    // S-A6a («fritekst»): where this request does not get the stored e-mail
    // (guard on and withheld or CCBot, or contact-form-only), an address in
    // the description / about free text (and their published translations) is
    // replaced too — hero, umbrella text, JSON-LD and meta description all
    // read the values below. Switches off → the text as before.
    const redactFreeText = (emailView !== null || contactFormOnly)
      && typeof k.email === "string" && k.email.trim() !== "" && !shownEmail;
    const freeText = <V,>(v: V): V => (redactFreeText ? redactEmailsInText(v) : v);

    // Render-time guard: nav/boilerplate scraped text masquerading as a real
    // description must never render (dev-request 2026-07-04-rfb-datakvalitet
    // item 1, render-guard-only slice — mirrors item 3's isDisplayablePhone
    // pattern). Computed once here and reused by every section below (hero
    // lede, umbrella "about", LocalBusiness JSON-LD, <meta name="description">)
    // so a junk value never reaches any public output for this page.
    const rawDescription = agent.description || "";
    // Økologi: agent.description (registry), k.about (getAgentInfo) and the
    // published translations below already come without organic claims for a
    // producer without a valid Debio status.
    const rawAbout = k.about || "";
    // stripInternalNotes: an enrichment routine's own working note appended to
    // real producer prose ("… NB: nettside midlertidig utilgjengelig — kontakt
    // bør bekreftes av verifier.") must not reach a customer, but the prose in
    // front of it must survive — so the note is stripped, not the field
    // (Daniel 2026-09-03, "Interne notater skal ikke vises"). A value that is
    // NOTHING but a note is already reported by isJunkDescription below.
    const safeDescription = isJunkDescription(rawDescription) ? "" : freeText(normalizeProse(rawDescription));
    const safeAbout = isJunkDescription(rawAbout) ? "" : freeText(normalizeProse(rawAbout));
    // dev-request 2026-09-02-flerspraklige-profiler-rfb-og-opplevagent: on
    // /en and /sv, swap in the PUBLISHED, reviewed+verified translation of
    // each prose field when one exists. getPublishedProfileTranslations()
    // returns {} unless PROFILE_TRANSLATIONS_SERVE_ENABLED === "true", so with
    // the flag off this page renders byte-identically to before. The Norwegian
    // columns are never touched; a field WITHOUT a translation keeps the
    // existing lang="nb" wrapper + 🇳🇴 badge (mixed language stays declared).
    const profileTranslations = lang !== "no"
      ? getPublishedProfileTranslations(getDb(), "rfb", "agent", agent.id, lang)
      : {};
    const displayDescription = (safeDescription && freeText(profileTranslations.description)) || safeDescription;
    const aboutTranslation = freeText(profileTranslations.about);
    const displayAbout = (safeAbout && aboutTranslation) || safeAbout;
    const descriptionIsNb = lang !== "no" && !!safeDescription && !profileTranslations.description;
    const aboutIsNb = lang !== "no" && !!safeAbout && !aboutTranslation;
    if (rawDescription && !safeDescription) {
      console.log(`[description-guard] suppressed junk agent.description for ${agent.id} (${agent.name}) on /produsent/${slug}`);
    }
    if (rawAbout && !safeAbout) {
      console.log(`[description-guard] suppressed junk knowledge.about for ${agent.id} (${agent.name}) on /produsent/${slug}`);
    }

    // ─── Phase 5.11 A2: umbrella-fields + affiliations lookup ─────────
    // The A1 migration added umbrella_type/parent_umbrella_id/etc. as
    // nullable columns. We read them directly here rather than threading
    // them through marketplaceRegistry.RegisteredAgent for now (keeps the
    // type changes scoped to seo.ts). When A3 ships admin write endpoints,
    // we'll consider promoting these into the RegisteredAgent shape.
    const umbDb = getDb();
    let umbrellaRow: any = null;
    try {
      umbrellaRow = umbDb.prepare(
        "SELECT umbrella_type, parent_umbrella_id, umbrella_member_count, umbrella_scrape_config, umbrella_venues FROM agents WHERE id = ?"
      ).get(agent.id);
    } catch (e) {
      // If columns are missing (pre-A1 deploy somehow) treat as non-umbrella.
      console.error("[seo:phase5.11] umbrella row lookup failed:", e);
    }
    const isUmbrella = !!(umbrellaRow && umbrellaRow.umbrella_type);

    // Affiliations FOR a producer (forward direction):
    //   "What umbrellas is this producer a member of?"
    // Used to render the conditional "Tilknytninger" card + memberOf JSON-LD.
    // PR-58 (2026-05-16): also surface pending_confirmation+inferred rows so
    // the producer page shows "antatt sertifisert via Debio (ikke bekreftet)"
    // for auto-tagged organic-cert links until the producer accepts/rejects.
    type Affiliation = {
      umbrella_id: string;
      umbrella_name: string;
      umbrella_slug: string;
      labels: string[];
      status: string;   // 'active' | 'pending_confirmation'
      source: string;   // 'self_claimed' | 'scraped' | 'admin' | 'umbrella_confirmed' | 'inferred'
    };
    // «Mine valg» S3-1: the owner's auto.affiliations switch off → no
    // affiliations card and no memberOf (forward direction only; the query
    // is skipped). S3-2: with the key live, the rows the owner hid are left
    // out (same query plus `owner_hidden_at IS NULL`); outside the gate the
    // query is the one from before. A failed lookup → none (fail closed).
    const affiliationsMode = isUmbrella ? "as_before" : affiliationsPageMode(agent.id);
    let affiliations: Affiliation[] = [];
    if (!isUmbrella) {
      try {
        // Økologi S0 fix-up (review B2): an inactive umbrella (the Debio
        // umbrella was set is_active = 0 on 2026-07-06, its affiliation rows
        // kept) is no chip — same rule as MCP lokal_get_producer_affiliations.
        // Without a valid Debio status no certification-type umbrella and no
        // umbrella or label carrying an organic word (organic-claims.ts) is
        // shown either: «Debio (antatt — ikke bekreftet)» is an organic claim.
        // The selection lives in services/producer-affiliations.ts (shared
        // with the owner's list in «Mine valg»).
        const shownRows = affiliationsMode === "none" ? [] : producerAffiliationRows(umbDb, agent.id, {
          organicShown: info?.agent.debioVerified === true,
          ownerHidden: affiliationsMode === "hide_owner_hidden" ? "exclude" : "ignore",
        });
        affiliations = shownRows.map(r => ({
          umbrella_id: r.umbrella_id,
          umbrella_name: r.umbrella_name,
          umbrella_slug: slugify(r.umbrella_name),
          labels: r.labels ? (() => { try { return JSON.parse(r.labels); } catch { return []; } })() : [],
          status: r.status,
          source: r.source,
        }));
      } catch (e) {
        // No agent_affiliations table → fall through with empty array.
        console.error("[seo:phase5.11] affiliations forward query failed:", e);
      }
    }

    // Affiliations FOR an umbrella (reverse direction):
    //   "Which producers are members of this umbrella?"
    // Used by the umbrella stub template's "Produsenter i nettverket" section.
    // ─── Phase 5.11 A5: umbrella children come from TWO sources ──────
    // 1. Direct hierarchy (agents.parent_umbrella_id = this umbrella):
    //    national → lokallag, lokallag → venues, venue → producers (rare).
    // 2. Affiliations table (independent producers tied to umbrellas
    //    via agent_affiliations, e.g. Erga Gårdsutsalg ↔ Bondens marked).
    // We merge + dedupe by id, preserving umbrella_type so the render
    // code can choose the right section label and JSON-LD subtype.
    type UmbrellaChild = {
      producer_id: string;
      producer_name: string;
      producer_slug: string;
      city: string | null;
      umbrella_type: string | null;
      member_count?: number;
    };
    let umbrellaChildren: UmbrellaChild[] = [];
    if (isUmbrella) {
      const byId = new Map<string, UmbrellaChild>();

      // Source 1: direct children via parent_umbrella_id
      try {
        const rows = umbDb.prepare(`
          SELECT id, name, city, umbrella_type, umbrella_member_count
          FROM agents
          WHERE parent_umbrella_id = ?
            AND is_active = 1
            AND ${publicListableSql()}
          ORDER BY name ASC
        `).all(agent.id) as any[];
        for (const r of rows) {
          byId.set(r.id, {
            producer_id: r.id,
            producer_name: r.name,
            producer_slug: slugify(r.name),
            city: r.city,
            umbrella_type: r.umbrella_type || null,
            member_count: typeof r.umbrella_member_count === "number" ? r.umbrella_member_count : undefined,
          });
        }
      } catch (e) {
        console.error("[seo:phase5.11] direct children query failed:", e);
      }

      // Source 2: affiliated producers via agent_affiliations
      try {
        const rows = umbDb.prepare(`
          SELECT a.id AS producer_id, a.name AS producer_name, a.city AS city, a.umbrella_type AS umbrella_type
          FROM agent_affiliations aff
          INNER JOIN agents a ON a.id = aff.producer_id
          WHERE aff.umbrella_id = ?
            AND aff.status = 'active'
            AND a.is_active = 1
            AND ${publicListableSql("a")}
          ORDER BY a.trust_score DESC, a.name ASC
          LIMIT 100
        `).all(agent.id) as any[];
        for (const r of rows) {
          if (!byId.has(r.producer_id)) {
            byId.set(r.producer_id, {
              producer_id: r.producer_id,
              producer_name: r.producer_name,
              producer_slug: slugify(r.producer_name),
              city: r.city,
              umbrella_type: r.umbrella_type || null,
            });
          }
        }
      } catch (e) {
        console.error("[seo:phase5.11] affiliations reverse query failed:", e);
      }

      umbrellaChildren = Array.from(byId.values());
    }

    // ─── Phase 5.11 A2: umbrella stub render ─────────────────────────
    // Render a minimal umbrella-profile page when umbrella_type is set.
    // This is a STUB: Stage A2 ships the role-branching plumbing; Stage A4
    // and Phase B populate venues + members and refine the visual design.
    // For now: hero (umbrella_type badge + name + "Hva er X?" placeholder),
    // optional venues list, member-producer grid. JSON-LD uses Organization
    // type with `member` (reverse direction of producer's `memberOf`).
    if (isUmbrella) {
      const umbType = shownUmbrellaType(umbrellaRow.umbrella_type);
      const umbTypeNo: Record<string, string> = {
        "market_network": "Marked-nettverk",
        "venue": "Salgsvenue",
        "industry_org": "Bransjeorganisasjon",
        "certification": "Sertifiseringsorganisasjon",
        "cooperative": "Samvirke",
      };
      const umbTypeBadge = umbTypeNo[umbType] || umbType;
      const newLook = inNewLook(lang, isRfbSiderV2Enabled());
      // The English page in the new look has these in English; the one before it has them in Norwegian.
      const D = newLook && lang === "en" ? DELER_EN : null;
      const aboutText = (safeAbout || safeDescription || "").trim();
      const venuesList = (() => {
        try { return umbrellaRow.umbrella_venues ? JSON.parse(umbrellaRow.umbrella_venues) : []; }
        catch { return []; }
      })();

      // ─── Phase 5.11 A5 Fix #2: parent breadcrumb back-link ─────────
      // If this umbrella has a parent, render a "← Del av: <parent>"
      // link above the H1. Walks one level only; deep hierarchies render
      // their lineage one hop at a time via the chain of profile pages.
      let umbParentHtml = "";
      let umbParentJsonLd: { name: string; slug: string } | null = null;
      if (umbrellaRow.parent_umbrella_id) {
        try {
          const parent = umbDb.prepare("SELECT name FROM agents WHERE id = ?").get(umbrellaRow.parent_umbrella_id) as any;
          if (parent?.name) {
            const parentSlug = slugify(parent.name);
            umbParentJsonLd = { name: parent.name, slug: parentSlug };
            umbParentHtml = `<div class="umb-parent-link">&larr; <a href="${localizedPath("/produsent/" + parentSlug, lang)}">${escapeHtml(t(lang, "producer.part_of"))} ${escapeHtml(parent.name)}</a></div>`;
          }
        } catch (e) { /* parent not found — ignore */ }
      }

      // ─── Phase 5.11 A5 Fix #1: contact card (reuses producer pattern) ──
      // Same contactItems shape as the producer template. Hidden entirely
      // if no contact fields are set. Maps search always falls back to
      // "<name>, <city>, Norge" even if address is missing.
      const umbContactItems: string[] = [];
      if (k.address) umbContactItems.push(`<div class="ct-item"><div class="ct-icon">&#128205;</div><div><div class="ct-label">${escapeHtml(t(lang, "producer.address"))}</div><div class="ct-val">${escapeHtml(formatAddressLine(k.address, k.postalCode, cityName))}</div></div></div>`);
      if (isDisplayablePhone(k.phone)) umbContactItems.push(`<div class="ct-item"><div class="ct-icon">&#128222;</div><div><div class="ct-label">${escapeHtml(t(lang, "producer.phone"))}</div><div class="ct-val"><a href="tel:${k.phone.replace(/\s+/g, "")}">${escapeHtml(k.phone)}</a></div></div></div>`);
      if (shownEmail) umbContactItems.push(`<div class="ct-item"><div class="ct-icon">&#9993;</div><div><div class="ct-label">${escapeHtml(t(lang, "producer.email"))}</div><div class="ct-val"><a href="mailto:${shownEmail}">${escapeHtml(shownEmail)}</a></div></div></div>`);
      else if (emailView === "reveal") umbContactItems.push(rfbEmailRevealItem(slug, lang));
      else if (contactFormShown) umbContactItems.push(rfbContactFormItem(slug, lang));
      if (k.website) umbContactItems.push(`<div class="ct-item"><div class="ct-icon">&#127760;</div><div><div class="ct-label">${escapeHtml(t(lang, "producer.website"))}</div><div class="ct-val"><a href="${escapeHtml(addUtmParams(k.website))}" target="_blank" rel="noopener">${escapeHtml(k.website.replace(/^https?:\/\//, ""))}</a></div></div></div>`);
      // Google Maps search — search by name + (address|city), never raw coords.
      if (k.address || isDisplayablePhone(k.phone) || k.email || k.website) {
        const umbMapsParts = [agent.name];
        if (k.address) umbMapsParts.push(k.address);
        if (cityName) umbMapsParts.push(cityName);
        umbMapsParts.push("Norge");
        const umbMapsUrl = `https://www.google.com/maps/search/${encodeURIComponent(umbMapsParts.join(", "))}`;
        umbContactItems.push(`<div class="ct-item"><div class="ct-icon">&#128506;</div><div><div class="ct-label">${escapeHtml(t(lang, "producer.map"))}</div><div class="ct-val"><a href="${umbMapsUrl}" target="_blank" rel="noopener">${escapeHtml(t(lang, "producer.show_on_google_maps"))}</a></div></div></div>`);
      }
      const umbContactHtml = umbContactItems.length
        ? `<div class="card"><div class="card-head"><span>&#128242;</span><h3>${D?.kontakt ?? "Kontakt"}</h3></div><div class="card-body">${umbContactItems.join("")}</div></div>`
        : "";

      // ─── Phase 5.11 A5 Fix #4: section label varies by children's type ──
      const childTypes = new Set(umbrellaChildren.map(c => c.umbrella_type || "producer"));
      let sectionLabel = "";
      if (umbType === "venue") {
        // Venues are leaves in the hierarchy — no children section.
        sectionLabel = "";
      } else if (umbrellaChildren.length === 0) {
        // Non-venue umbrella with no children → keep the existing
        // empty-state copy so producers know how to opt in.
        sectionLabel = "Produsenter i nettverket";
      } else if (childTypes.size === 1 && childTypes.has("market_network")) {
        sectionLabel = "Lokallag i nettverket";
      } else if (childTypes.size === 1 && childTypes.has("venue")) {
        sectionLabel = "Markedsplasser";
      } else if (childTypes.has("market_network") && childTypes.has("venue")) {
        sectionLabel = "Lokallag og markedsplasser";
      } else {
        sectionLabel = "Produsenter i nettverket";
      }
      if (D) sectionLabel = { "": "", "Lokallag i nettverket": D.lokallag, "Markedsplasser": D.markedsplasser, "Lokallag og markedsplasser": D.lokallagOgMarkedsplasser }[sectionLabel] ?? D.produsenterINettverket;

      // Per-child cards include a small umbrella_type badge so users
      // immediately understand the hierarchy at a glance.
      const memberGridHtml = umbrellaChildren.length
        ? umbrellaChildren.map(m => {
            const countSuffix = m.umbrella_type && m.member_count
              ? ` &middot; ${m.member_count} ${m.umbrella_type === 'venue' ? 'produsenter' : 'markedsplasser'}`
              : "";
            return `<a href="${localizedPath("/produsent/" + m.producer_slug, lang)}" class="umb-member-card">` +
              `<div class="umb-member-name">${escapeHtml(m.producer_name)}</div>` +
              `<div class="umb-member-meta">${m.city ? escapeHtml(m.city) : ""}${countSuffix}</div>` +
              `</a>`;
          }).join("")
        : "";

      // ─── PR-56 (2026-05-16): Kommende Bondens marked-arrangementer ───
      // Renders only when this umbrella is in the Bondens marked tree
      // (national / lokallag / venue). Reads bm_market_events populated by
      // the daily scraper. Quietly omitted on empty/missing-table.
      let bmEventsHtml = "";
      let bmEventsCountHeader = "";
      // dev-request 2026-09-24-ai-sok-bli-svaret-rfb, slice B2: parallel
      // schema.org Event JSON-LD array, built alongside bmEventsHtml below
      // from the same eventRows. Stays [] on any query failure (same
      // silent-omit behavior as bmEventsHtml — shares this try/catch, no
      // second one) and on the empty-events path, so a page/day with no
      // upcoming events emits byte-identical jsonLd to before this change.
      let bmEventsJsonLd: any[] = [];
      try {
        // Decide whether this umbrella participates in the BM tree.
        const isVenue = umbType === "venue";
        const isLokallag = umbrellaRow.umbrella_type === "market_network" && !!umbrellaRow.parent_umbrella_id;
        const isNational = agent.name.toLowerCase() === "bondens marked norge";

        if (isVenue || isLokallag || isNational) {
          let eventRows: Array<{ event_name: string; location_text: string; start_at: string; end_at: string | null; source_url: string; venue_name: string; venue_id: string; lat: number | null; lng: number | null; city: string | null }> = [];
          const nowIso = new Date().toISOString();
          if (isVenue) {
            eventRows = umbDb.prepare(`
              SELECT e.event_name, e.location_text, e.start_at, e.end_at, e.source_url,
                     a.id AS venue_id, a.name AS venue_name, a.lat AS lat, a.lng AS lng, a.city AS city
              FROM bm_market_events e INNER JOIN agents a ON a.id = e.venue_agent_id
              WHERE e.venue_agent_id = ? AND e.start_at >= ?
                AND (a.umbrella_type != \'bm_venue\' OR a.agent_review_status = \'confirmed\')
              ORDER BY e.start_at ASC LIMIT 5
            `).all(agent.id, nowIso) as any[];
          } else if (isLokallag) {
            eventRows = umbDb.prepare(`
              SELECT e.event_name, e.location_text, e.start_at, e.end_at, e.source_url,
                     a.id AS venue_id, a.name AS venue_name, a.lat AS lat, a.lng AS lng, a.city AS city
              FROM bm_market_events e INNER JOIN agents a ON a.id = e.venue_agent_id
              WHERE (a.parent_umbrella_id = ? OR e.venue_agent_id = ?) AND e.start_at >= ?
                AND (a.umbrella_type != \'bm_venue\' OR a.agent_review_status = \'confirmed\')
              ORDER BY e.start_at ASC LIMIT 10
            `).all(agent.id, agent.id, nowIso) as any[];
          } else {
            // National: top-5 + counts
            eventRows = umbDb.prepare(`
              SELECT e.event_name, e.location_text, e.start_at, e.end_at, e.source_url,
                     a.id AS venue_id, a.name AS venue_name, a.lat AS lat, a.lng AS lng, a.city AS city
              FROM bm_market_events e INNER JOIN agents a ON a.id = e.venue_agent_id
              WHERE e.start_at >= ?
                AND (a.umbrella_type != \'bm_venue\' OR a.agent_review_status = \'confirmed\')
              ORDER BY e.start_at ASC LIMIT 5
            `).all(nowIso) as any[];
            const weekIso = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();
            const monthIso = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString();
            // The same market days as the list above: none at a place that is not confirmed.
            const countSql = `SELECT COUNT(*) AS c FROM bm_market_events e INNER JOIN agents a ON a.id = e.venue_agent_id
              WHERE e.start_at >= ? AND e.start_at <= ? AND (a.umbrella_type != 'bm_venue' OR a.agent_review_status = 'confirmed')`;
            const countWeek = umbDb.prepare(
              countSql
            ).get(nowIso, weekIso) as { c: number } | undefined;
            const countMonth = umbDb.prepare(
              countSql
            ).get(nowIso, monthIso) as { c: number } | undefined;
            if ((countWeek?.c || 0) > 0 || (countMonth?.c || 0) > 0) {
              bmEventsCountHeader = `<div class="bm-events-counts">
                <strong>${countWeek?.c || 0}</strong> ${D?.markederUka ?? "markeder denne uka"} &middot;
                <strong>${countMonth?.c || 0}</strong> ${D?.markeder30 ?? "markeder neste 30 dager"}
              </div>`;
            }
          }

          if (eventRows.length > 0) {
            const items = eventRows.map(r => {
              const date = (r.start_at || "").slice(0, 10);
              const time = (r.start_at || "").slice(11, 16);
              const endTime = r.end_at ? (r.end_at || "").slice(11, 16) : "";
              const timeStr = time ? ` ${escapeHtml(time)}${endTime ? "&ndash;" + escapeHtml(endTime) : ""}` : "";
              // Show venue annotation when this isn't a venue page itself.
              const venueAnno = !isVenue ? ` &middot; <a href="${localizedPath("/produsent/" + slugify(r.venue_name), lang)}">${escapeHtml(r.venue_name)}</a>` : "";
              const loc = r.location_text ? ` (${escapeHtml(r.location_text)})` : "";
              const what = `${escapeHtml(r.event_name)}${loc}`;
              return `<li><strong>${escapeHtml(date)}</strong>${timeStr} &mdash; ${D ? `<span lang="nb">${what}</span>` : what}${venueAnno}</li>`;
            }).join("");
            // dev-request 2026-09-24-ai-sok-bli-svaret-rfb, slice B2:
            // schema.org Event per row with a name + start date. Same
            // "only assign if we have data" style as the producer page's
            // own jsonLd.address/jsonLd.geo (~line 5195) — no undefined
            // keys are ever assigned, so JSON.stringify emits nothing for
            // a missing field rather than a literal "undefined".
            bmEventsJsonLd = eventRows
              .filter(r => r.event_name && r.start_at)
              .map(r => {
                let venueImg: string | null = null;
                try {
                  const kr = umbDb.prepare("SELECT images FROM agent_knowledge WHERE agent_id = ?").get(r.venue_id) as { images?: string } | undefined;
                  const imgs = kr?.images ? JSON.parse(kr.images) : [];
                  if (Array.isArray(imgs)) venueImg = imgs.find((u: any) => typeof u === "string" && /^https?:\/\//i.test(u)) || null;
                } catch { /* fall back to site logo */ }
                return buildBmEventJsonLd(r, venueImg, BASE_URL);
              });
            bmEventsHtml = `
        <div class="card">
          <div class="card-head"><span>&#128197;</span><h3>${D?.markedsdager ?? "Kommende markedsdager"}${eventRows.length ? ` (${eventRows.length})` : ""}</h3></div>
          <div class="card-body">
            ${bmEventsCountHeader}
            <ul class="bm-events-list">${items}</ul>
          </div>
        </div>`;
          } else if (lang === "no" && !isNational) {
            bmEventsHtml = betweenSeasonsCard(agent.id);
          }
        }
      } catch (e) {
        // Table missing or query failed — silently omit the section.
        // Most common cause: bm_market_events not yet populated by the
        // daily scraper, which is fine on a fresh deploy.
      }

      const umbJsonLd: any = {
        "@context": "https://schema.org",
        "@type": "Organization",
        "@id": `${BASE_URL}/produsent/${slug}#org`,
        "name": agent.name,
        "description": aboutText || `${umbTypeBadge} på rettfrabonden.com`,
        "url": `${BASE_URL}/produsent/${slug}`,
      };
      if (umbParentJsonLd) {
        umbJsonLd.subOrganization = {
          "@type": "Organization",
          "@id": `${BASE_URL}/produsent/${umbParentJsonLd.slug}#org`,
          "name": umbParentJsonLd.name,
          "url": `${BASE_URL}/produsent/${umbParentJsonLd.slug}`,
        };
      }
      // ─── Phase 5.11 A5 Fix #5: JSON-LD member type tracks child type ──
      if (umbrellaChildren.length) {
        umbJsonLd.member = umbrellaChildren.map(m => ({
          "@type": m.umbrella_type === "market_network" ? "Organization" : "LocalBusiness",
          "name": m.producer_name,
          "url": `${BASE_URL}/produsent/${m.producer_slug}`,
        }));
      }

      const umbNoMembersHtml = `<div class="umb-empty">${D ? escapeHtml(D.ingenMedlemmer.replace("{navn}", () => agent.name)) : `Ingen produsenter er ennå koblet til ${escapeHtml(agent.name)}. Hvis du er produsent og selger gjennom denne paraplyen, kan du opprette en tilknytning fra din profilside.`}</div>`;
      const umbVenuesHtml = venuesList.length ? `
        <div class="card">
          <div class="card-head"><span>&#128205;</span><h3>${D?.markedsplasser ?? "Markedsplasser"}</h3></div>
          <div class="card-body"><ul>${venuesList.slice(0, 50).map((v: any) =>
            `<li>${escapeHtml(typeof v === "string" ? v : (v.name || ""))}${typeof v === "object" && v.city ? ` — ${escapeHtml(v.city)}` : ""}</li>`
          ).join("")}</ul></div>
        </div>` : "";
      const umbContent = `
    <div class="bc"><a href="${localizedPath("/", lang)}">${escapeHtml(t(lang, "nav.home"))}</a><span>/</span>${escapeHtml(agent.name)}</div>

    <div class="pf-header" style="grid-template-columns: 1fr;">
      <div class="umb-hero">
        ${umbParentHtml}
        <span class="umb-type-badge">${escapeHtml(umbTypeBadge)}</span>
        <h1 class="pf-name" translate="no">${escapeHtml(agent.name)}</h1>
        ${aboutText ? `<p class="umb-about">${escapeHtml(aboutText)}</p>` : `<p class="umb-empty">Beskrivelse av denne paraplyen blir lagt til snart.</p>`}
      </div>
    </div>

    <div class="pf-content" style="grid-template-columns: 1fr;">
      <div class="pf-main">
        ${umbContactHtml}

        ${bmEventsHtml}

        ${sectionLabel ? `
        <div class="card">
          <div class="card-head"><span>&#128101;</span><h3>${escapeHtml(sectionLabel)}${umbrellaChildren.length ? ` (${umbrellaChildren.length})` : ""}</h3></div>
          <div class="card-body">
            ${memberGridHtml ? `<div class="umb-member-grid">${memberGridHtml}</div>` : umbNoMembersHtml}
          </div>
        </div>` : ""}

        ${umbVenuesHtml}
      </div>
    </div>`;

      // dev-request 2026-10-06-rfb-sitemap-rollesperre-bm-event-og-paraply-canonical
      // (Skive B, option A): the umbrella page is its own canonical (it used
      // to fall through to shell()'s BASE_URL default, i.e. the front page),
      // and an EMPTY umbrella — no members and no market day in the last season or ahead — is
      // noindex. Same predicate as the sitemap (umbrella-indexability.ts),
      // so a noindex umbrella is never listed there. null (query failed) =
      // fail-open, indexable as before.
      const umbIsEmpty = umbrellaHasContent(umbDb, agent.id) === false;
      const umbKindEn: Record<string, string> = { market_network: DELER_EN.nettverk, venue: DELER_EN.salgssted, industry_org: DELER_EN.bransjeorganisasjon, certification: DELER_EN.sertifisering, cooperative: DELER_EN.samvirke };
      const umbPage = newLook ? renderNettverkV2({
        words: sideWords(sideLang(lang)), kind: D ? umbKindEn[umbType] || umbType : umbTypeBadge, heading: String(agent.name || ""), lede: aboutText || (D?.ingenBeskrivelse ?? "Beskrivelse av denne paraplyen blir lagt til snart."),
        ledeNb: !!D && !!aboutText,
        ...(umbParentJsonLd ? { parent: { name: umbParentJsonLd.name, href: localizedPath("/produsent/" + umbParentJsonLd.slug, lang) } } : {}),
        beforeHtml: umbContactHtml + bmEventsHtml,
        listHeading: sectionLabel ? `${sectionLabel}${umbrellaChildren.length ? ` (${umbrellaChildren.length})` : ""}` : undefined,
        rows: umbrellaChildren.map((m) => ({
          id: String(m.producer_id), href: localizedPath("/produsent/" + m.producer_slug, lang), name: m.producer_name, about: "", kinds: [], verified: false,
          placeHtml: [escapeHtml(m.city || ""), m.umbrella_type && m.member_count ? `${m.member_count} ${m.umbrella_type === "venue" ? D?.antallProdusenter ?? "produsenter" : D?.antallMarkedsplasser ?? "markedsplasser"}` : ""].filter(Boolean).join(" · "),
        })),
        emptyHtml: sectionLabel ? umbNoMembersHtml : undefined,
        afterHtml: umbVenuesHtml,
      }) : umbContent;
      // Norwegian page of a market network: the towns of the market places in
      // use. Other languages keep the name alone.
      const inUse = umbType === "market_network" && lang === "no" ? marketPlacesInUse(umbDb, agent.id) : null;
      const umbTitle = inUse ? networkNameWithTowns(agent.name, cityName, [
        ...(inUse.has(agent.id) ? [cityName] : []),
        ...umbrellaChildren.filter((m) => shownUmbrellaType(m.umbrella_type) === "venue" && inUse.has(m.producer_id)).map((m) => m.city || ""),
      ]) : agent.name;
      return res.send(shell(
        `${umbTitle} — ${getConfig().display_name}`,
        aboutAsMetaDescription(aboutText || "") || `${umbTypeBadge} på rettfrabonden.com${umbrellaChildren.length ? ` med ${umbrellaChildren.length} medlemsprodusenter` : ""}`,
        // S-A4: the hidden trap link, only while the switch is on.
        umbPage + (emailView === null ? "" : emailTrapLinkFor("rfb")),
        {
          extraCss: newLook ? nettverkV2Css() : PROFILE_CSS,
          ...(newLook ? { preloads: nyeForsiderPreloads() } : {}),
          lang,
          canonical: `${BASE_URL}${localizedPath("/produsent/" + slug, lang)}`,
          ...(umbIsEmpty ? { robots: "noindex" } : {}),
          // dev-request 2026-09-24-ai-sok-bli-svaret-rfb, slice B2: only
          // widen to an array when there's at least one upcoming BM event —
          // zero events keeps emitting exactly today's single Organization
          // object, zero behavior change on pages/days with no events.
          jsonLd: bmEventsJsonLd.length ? [umbJsonLd, ...bmEventsJsonLd] : umbJsonLd,
          pathForAlternate: "/produsent/" + slug,
        }
      ));
    }


    // Badges
    const badges: string[] = [];
    if (agent.isVerified) badges.push(`<span class="badge badge-v">&#10003; ${escapeHtml(t(lang, "producer.verified"))}</span>`);
    // dev-request 2026-06-30-brreg-verification-gate, catalog-sweep + badge
    // slice: agents.brreg_verified=1 (set at registration time or by the
    // GET/POST /admin/agents/brreg-catalog-sweep backlog sweep) surfaces a
    // separate public badge. Distinct from `isVerified` (manual/legacy
    // verification) — an agent can have one, both, or neither.
    if (agent.brregVerified) badges.push(`<span class="badge badge-v">&#10003; ${escapeHtml(t(lang, "producer.badge_brreg"))}</span>`);
    // I-G: the list fields are read with textEntries (text entries only), as
    // getAgentInfo hands them over; for that shape this is the list itself.
    const certs = textEntries(k.certifications);
    // Økologi S0 (A2A dev-request 2026-10-28-rfb-okologisk-merking-debio-
    // register-og-tekstrevisjon): «🌱 Økologisk» only for a valid Debio
    // status (until S1: agents.debio_verified = 1) — never from a substring
    // of the certification texts, which made «Hevder økologisk» show it.
    // Økologi S1 (AC1.5): the badge reads «Debio-godkjent»; a register-checked
    // producer also gets «Godkjent av Debio for {hovedproduktgruppe(r)} —
    // sjekket {dato}» linking to Debio's own search. Never «✓ Debio-
    // verifisert», never the Ø-mark or the EU logo.
    let debioApprovalHtml = "";
    if (info?.agent.debioVerified === true) {
      badges.push(`<span class="badge badge-o">&#127793; ${escapeHtml(t(lang, "producer.badge_organic"))}</span>`);
      // Flag off (rollback): no register line, the S0 badge only.
      const dr = debioRegisterSyncEnabled() ? readDebioStatusRow(getDb(), agent.id) : null;
      if (dr?.debio_status === "okologisk") {
        debioApprovalHtml = `<p class="pf-debio"><a href="${escapeHtml(finnokoSearchUrl(String(agent.name || "")))}" target="_blank" rel="noopener">${escapeHtml(debioApprovalText(lang, dr.debio_product_groups, dr.debio_checked_at))}</a></p>`;
      }
    }
    (agent.categories || []).slice(0, 3).forEach((c: string) => badges.push(`<span class="badge badge-c">${escapeHtml(catLabel(c, lang))}</span>`));

    // Contact items
    const contactItems: string[] = [];
    if (k.address) contactItems.push(`<div class="ct-item"><div class="ct-icon">&#128205;</div><div><div class="ct-label">${escapeHtml(t(lang, "producer.address"))}</div><div class="ct-val">${escapeHtml(formatAddressLine(k.address, k.postalCode, cityName))}</div></div></div>`);
    // ─── dev-request 2026-07-03-agent-profile-conversations-stats slice 2
    // (work item 3): mailto:/tel: get a data-track-kind hook (beacon fired
    // by a delegated click listener at the bottom of this page — see the
    // <script> block below; addEventListener only, no inline onclick= —
    // this platform's CSP/SES setup forbids inline handlers). The beacon
    // is fire-and-forget and never blocks navigation, so these links keep
    // working identically with JS disabled or if the beacon call fails.
    if (isDisplayablePhone(k.phone)) contactItems.push(`<div class="ct-item"><div class="ct-icon">&#128222;</div><div><div class="ct-label">${escapeHtml(t(lang, "producer.phone"))}</div><div class="ct-val"><a href="tel:${k.phone.replace(/\s+/g, "")}" data-track-kind="phone">${escapeHtml(k.phone)}</a></div></div></div>`);
    if (shownEmail) contactItems.push(`<div class="ct-item"><div class="ct-icon">&#9993;</div><div><div class="ct-label">${escapeHtml(t(lang, "producer.email"))}</div><div class="ct-val"><a href="mailto:${escapeHtml(shownEmail)}" data-track-kind="email">${escapeHtml(shownEmail)}</a></div></div></div>`);
    else if (emailView === "reveal") contactItems.push(rfbEmailRevealItem(slug, lang));
    else if (contactFormShown) contactItems.push(rfbContactFormItem(slug, lang));
    // Website now routes through the counting redirect (GET /ut/:agentId/website,
    // src/routes/contact-tracking.ts) instead of linking straight to
    // agent_knowledge.website. This works with JS fully disabled (it's a
    // plain server-side 302), and still carries the same default UTM tags
    // the direct link used to (resolveRedirectUrl applies addUtmParams for
    // the "website" kind specifically — see that file).
    if (k.website) contactItems.push(`<div class="ct-item"><div class="ct-icon">&#127760;</div><div><div class="ct-label">${escapeHtml(t(lang, "producer.website"))}</div><div class="ct-val"><a href="/ut/${encodeURIComponent(agent.id)}/website" target="_blank" rel="noopener">${escapeHtml(k.website.replace(/^https?:\/\//, ""))}</a></div></div></div>`);

    // Google Maps link — ALWAYS search by business name, never raw coordinates.
    // Our lat/lng are often just city-center approximations, not actual business
    // locations. Google Maps search finds the real registered business listing.
    const mapsSearchParts = [agent.name];
    if (k.address) mapsSearchParts.push(k.address);
    if (cityName) mapsSearchParts.push(cityName);
    mapsSearchParts.push("Norge");
    const mapsUrl = `https://www.google.com/maps/search/${encodeURIComponent(mapsSearchParts.join(", "))}`;
    contactItems.push(`<div class="ct-item"><div class="ct-icon">&#128506;</div><div><div class="ct-label">${escapeHtml(t(lang, "producer.map"))}</div><div class="ct-val"><a href="${mapsUrl}" target="_blank" rel="noopener">${escapeHtml(t(lang, "producer.show_on_google_maps"))}</a></div></div></div>`);

    // Products — guard against string data (some agents have free-text or plain string arrays)
    const productsList = Array.isArray(k.products) ? k.products : [];
    // Skive 2: the footer's date is the newer of the owner's and enrichment's,
    // labelled by which it is. getAgentInfo's knowledge carries neither date,
    // so the footer used to show none (its k.lastEnrichedAt was always unset);
    // both are read here.
    const kDates = getDb().prepare(
      "SELECT owner_updated_at, last_enriched_at FROM agent_knowledge WHERE agent_id = ?",
    ).get(agent.id) as { owner_updated_at: string | null; last_enriched_at: string | null } | undefined;
    const ownerAt = kDates?.owner_updated_at ? Date.parse(kDates.owner_updated_at) : NaN;
    const enrichedAt = kDates?.last_enriched_at ? Date.parse(kDates.last_enriched_at) : NaN;
    const footerDate: { iso: string; byOwner: boolean } | null =
      Number.isFinite(ownerAt) && !(enrichedAt >= ownerAt) ? { iso: kDates!.owner_updated_at as string, byOwner: true }
      : Number.isFinite(enrichedAt) ? { iso: kDates!.last_enriched_at as string, byOwner: false } : null;
    // B2b-2 (bestillinger, «myk utløp»): the producer's catalog rows in the
    // soft window, by name. Empty unless STOCK_SOFT_EXPIRY_ENABLED is on and
    // the producer is on the owner-features allowlist — then nothing below
    // changes. A product whose row is in the window shows the date it was
    // last confirmed and that the producer confirms the order (HTML text with
    // data-stock-confirmed-at / data-needs-producer-confirmation, and the same
    // text as the JSON-LD node's description).
    const softStock = softStockByNameNorm(getDb(), agent.id);
    const softStockOf = (p: any, name: string): SoftStockFields | undefined =>
      softStock.size ? softStock.get(catalogNameNorm(typeof p === "object" ? parseProductPrice(p).cleanName : name)) : undefined;
    const softLang: "no" | "en" = lang === "en" ? "en" : "no";
    const productsHtml = productsList.length
      ? productsList.map((p: any) => {
          // Handle both object products ({name, category, price}) and plain strings ("brød").
          // I-G: each field is read by its type. A price that is not text or a
          // positive number (an object showed as "[object Object]") is no price,
          // the unit counts only as text, and the months only as a list of
          // month numbers (or their text, which MONTH_NAMES also indexes).
          const name = productNameText(p);
          if (!name) return "";
          const isObject = typeof p === "object";
          const rawMonths = isObject ? (p.months || p.seasonMonths) : undefined;
          const months: Array<number | string> = Array.isArray(rawMonths)
            ? rawMonths.filter((m: unknown) => typeof m === "number" || typeof m === "string")
            : [];
          const seasonal = isObject && p.seasonal && months.length
            ? `<span class="prod-season">${escapeHtml(months.map((m) => MONTH_NAMES[m as number] || m).join("\u2013"))}</span>` : "";
          const org = isObject && p.organic ? `<span class="prod-org">&#127793; \u00d8ko</span>` : "";
          const priceText = isObject ? productPriceText(p.price) : "";
          const priceUnit = isObject && typeof p.priceUnit === "string" ? p.priceUnit : "";
          // K17 punkt 7: a product the owner published from their website
          // without a price says so («Pris ikke oppgitt»); such a row cannot
          // be ordered. Other products without a price show none, as before.
          // Hidden prices (products.show_prices off) show no price line at all:
          // `price` is already stripped from `k`, which is not «ikke oppgitt».
          const importedUnpriced = !hidesPrices(ownerChoices) && !priceText && isObject && (p.source === "owner_import" || p.source === "owner_auto_sync");
          const price = priceText
            ? `<span class="prod-price">${escapeHtml(priceText)}${priceUnit && priceUnit !== 'kr' ? ' ' + escapeHtml(priceUnit) : ''}</span>`
            : importedUnpriced ? `<span class="prod-price" data-price-not-given="1">${escapeHtml(t(lang, "producer.price_not_given"))}</span>` : "";
          // Variant names (dev-request 2026-11-21-…-lagerstatus-og-fullstendighet,
          // point 2): «Finnes i: B1, B2, …» on the product line, under the name.
          const variantText = isObject ? formatVariantList(p.variants, lang === "en" ? "en" : "nb") : null;
          const variantsHtml = variantText
            ? `<span class="prod-variants" data-variant-list="1" style="display:block;font-size:0.72rem;color:var(--g500);font-weight:400">${escapeHtml(variantText)}</span>`
            : "";
          const soft = softStockOf(p, name);
          if (soft) {
            const note = `<div class="prod-stock" data-stock-confirmed-at="${escapeHtml(soft.stock_confirmed_at)}" data-needs-producer-confirmation="true" style="flex-basis:100%;font-size:0.72rem;color:var(--g500);margin-top:4px">${escapeHtml(stockSoftExpiryBuyerText(soft.stock_confirmed_at, softLang))}</div>`;
            return `<div class="prod-item" style="flex-wrap:wrap"><span class="prod-name">${escapeHtml(productLabel(name, lang, productOrganicOpts))}${variantsHtml}</span>${price}<div class="prod-meta">${seasonal}${org}</div>${note}</div>`;
          }
          return `<div class="prod-item"><span class="prod-name">${escapeHtml(productLabel(name, lang, productOrganicOpts))}${variantsHtml}</span>${price}<div class="prod-meta">${seasonal}${org}</div></div>`;
        }).filter(Boolean).join("") : "";

    // Opening hours — guard against string data (some agents have free-text like "Man-Fre 10-17")
    // I-H: one reading of every stored form (utils/opening-hours.ts), shared
    // with lokal_info and the A2A auto-reply; "today" is the day in Norway
    // (it was the server's day, UTC on Fly) and covers ranges too.
    // I-O: free text in the day-and-time form ("Man-Fre 07-22, Lor 08-22,
    // Son 09-18", Hevd) is its day rows, card and JSON-LD; other free text
    // keeps its own row (hoursText), byte for byte as before.
    const hoursList = Array.isArray(k.openingHours)
      ? normalizeOpeningHours(k.openingHours)
      : typeof k.openingHours === "string" ? parseOpeningHoursText(k.openingHours) ?? [] : [];
    const hoursText = !Array.isArray(k.openingHours) && typeof k.openingHours === "string" && k.openingHours ? k.openingHours : "";
    const hoursHtml = hoursList.length
      ? openingHoursCardHtml(hoursList, lang, weekdayOfTodaysHours(new Date()))
      : hoursText ? `<div class="hrs-day">${escapeHtml(hoursText)}</div>` : "";

    // Certifications
    const certsHtml = certs.length
      ? certs.map((c: string) => `<div class="cert-item"><span style="font-size:1.1rem;">&#127942;</span><span class="cert-text">${escapeHtml(c)}</span></div>`).join("") : "";

    // Related producers in same city
    const related = cityName
      ? agents.filter((a: any) => {
          const c = a.city || a.location?.city || "";
          return c === cityName && a.id !== agent.id;
        }).sort((a: any, b: any) => (b.trustScore || 0) - (a.trustScore || 0)).slice(0, 4)
      : [];

    const relatedHtml = related.map((a: any) => {
      const cats = (a.categories || []).slice(0, 2).map((c: string) => `<span class="tag" style="font-size:0.66rem;">${escapeHtml(catLabel(c, lang))}</span>`).join("");
      return `<a href="${localizedPath("/produsent/" + slugify(a.name), lang)}" class="rel-card">
        <div class="rel-name">${escapeHtml(a.name)}</div>
        <div class="rel-meta">${escapeHtml(cityName)}</div>
        <div style="margin-top:6px;">${cats}</div>
      </a>`;
    }).join("");

    // Images gallery
    const imagesList = Array.isArray(k.images) ? k.images.filter((u: string) => u && u.startsWith("http")) : [];
    const imagesHtml = imagesList.length
      ? imagesList.slice(0, 6).map((url: string) =>
          `<div class="img-item"><img src="${escapeHtml(url)}" alt="${escapeHtml(agent.name)}" loading="lazy" onerror="this.parentElement.style.display='none'"></div>`
        ).join("")
      : "";

    // Seasonality calendar
    const seasonList = Array.isArray(k.seasonality) ? k.seasonality : [];
    const currentMonth = new Date().getMonth() + 1; // 1-12
    const seasonHtml = seasonList.length
      ? seasonList.map((s: any) => {
          // I-G: a text entry is the product; in an object the product and the
          // note count only as text and the months only as a list.
          const product = typeof s === "string" ? s : typeof s?.product === "string" ? s.product : "";
          const note = typeof s?.note === "string" ? s.note : "";
          const months: unknown[] = Array.isArray(s?.months) ? s.months : [];
          const inSeason = months.includes(currentMonth);
          const monthDots = Array.from({ length: 12 }, (_, i) => {
            const m = i + 1;
            const active = months.includes(m);
            const cls = active ? (m === currentMonth ? "sm-now" : "sm-on") : "sm-off";
            return `<span class="${cls}" title="${monthAbbr(m, lang)}">${monthAbbr(m, lang).charAt(0)}</span>`;
          }).join("");
          return `<div class="season-row">
            <div class="season-name">${inSeason ? '<span class="season-live">&#9679;</span>' : ""}${escapeHtml(productLabel(product, lang, productOrganicOpts))}</div>
            <div class="season-bar">${monthDots}</div>
            ${note ? `<div class="season-note"${lang !== "no" ? ' lang="nb"' : ""}>${escapeHtml(note)}</div>` : ""}
          </div>`;
        }).join("")
      : "";

    // Delivery info
    const deliveryParts: string[] = [];
    if (k.deliveryRadius) deliveryParts.push(`<div class="del-item"><strong>${escapeHtml(t(lang, "producer.delivery_radius"))}</strong> ${escapeHtml(String(k.deliveryRadius))} km</div>`);
    if (k.minOrderValue) deliveryParts.push(`<div class="del-item"><strong>${escapeHtml(t(lang, "producer.min_order"))}</strong> ${escapeHtml(String(k.minOrderValue))} kr</div>`);
    const deliveryOptions = textEntries(k.deliveryOptions);
    const paymentMethods = textEntries(k.paymentMethods);
    if (deliveryOptions.length) deliveryParts.push(`<div class="del-item"><strong>${escapeHtml(t(lang, "producer.delivery_methods"))}</strong> ${escapeHtml([...new Set(deliveryOptions.map((v) => translateDeliveryTerm(v, lang)))].join(", "))}</div>`);
    if (paymentMethods.length) deliveryParts.push(`<div class="del-item"><strong>${escapeHtml(t(lang, "producer.payment"))}</strong> ${escapeHtml([...new Set(paymentMethods.map((v) => translateDeliveryTerm(v, lang)))].join(", "))}</div>`);
    const deliveryHtml = deliveryParts.join("");

    // ─── Phase 5.11 A2: affiliations card (producer view) ───────────
    // Hidden when affiliations is empty (matches the existing hide-when-empty
    // pattern used by imagesHtml, productsHtml, hoursHtml, etc.).
    const affiliationsHtml = affiliations.length
      ? affiliations.map(a => {
          const labelsTxt = a.labels.length ? ` <span class="aff-labels">${a.labels.map(l => escapeHtml(l)).join(" · ")}</span>` : "";
          // PR-58: pending_confirmation + inferred rows render with a
          // dashed "antatt — ikke bekreftet" treatment until the producer
          // confirms (via owner-portal) or rejects (via /opt-out).
          const isPending = a.status === "pending_confirmation" && a.source === "inferred";
          const pendingClass = isPending ? " affiliation-pending" : "";
          const pendingSuffix = isPending ? " (antatt — ikke bekreftet)" : "";
          const pendingTitle = isPending
            ? ` title="Vi har gjettet denne tilknytningen basert på tekst på din nettside. Logg inn på eier-portalen for å bekrefte eller avvise."`
            : "";
          return `<a href="${localizedPath("/produsent/" + a.umbrella_slug, lang)}" class="aff-item${pendingClass}" rel="related"${pendingTitle}>` +
                 `<span class="aff-icon">&#129309;</span>` +  // 🤝 handshake
                 `<span class="aff-name">${escapeHtml(a.umbrella_name)}${pendingSuffix}</span>${labelsTxt}` +
                 `</a>`;
        }).join("")
      : "";

    // Languages
    const agentLangs: string[] = info?.agent?.languages || ["no"];
    const langMap: Record<string, string> = { no: "Norsk", en: "English", se: "Samisk", de: "Deutsch", pl: "Polski", sv: "Svenska", da: "Dansk" };
    const langsHtml = agentLangs.length > 1 || (agentLangs.length === 1 && agentLangs[0] !== "no")
      ? `<div class="lang-row">${agentLangs.map(l => `<span class="lang-tag">${escapeHtml(langMap[l] || l)}</span>`).join("")}</div>`
      : "";

    // External links (social media etc.)
    // dev-request 2026-07-03-agent-profile-conversations-stats slice 2 (work
    // item 3): route each link through GET /ut/:agentId/external:<type>
    // (contact-tracking.ts) instead of linking to l.url directly, so a click
    // is recorded server-side — same no-JS-required counting redirect as the
    // website link above. resolveRedirectUrl() looks the target up by
    // `externalLinks.find(link => link.type === type)` — i.e. the FIRST link
    // of that type — so if an agent ever has two links sharing the same
    // `type` (no DB constraint prevents it), rewriting both to the same
    // /ut/ URL would silently redirect the second one to the first one's
    // target. Guard against that by only tracking types that are unique
    // among this agent's own externalLinks; anything else falls back to the
    // untracked direct link so navigation is never wrong.
    const linksList = Array.isArray(k.externalLinks) ? k.externalLinks : [];
    const linkTypeCounts = new Map<string, number>();
    for (const l of linksList) {
      const t = typeof l?.type === "string" ? l.type.trim().toLowerCase() : "";
      if (t) linkTypeCounts.set(t, (linkTypeCounts.get(t) || 0) + 1);
    }
    const linksHtml = linksList.length
      ? linksList.map((l: any) => {
          const icon = l.type === "social" && l.label?.toLowerCase().includes("facebook") ? "&#128101;"
            : l.type === "social" && l.label?.toLowerCase().includes("instagram") ? "&#128247;"
            : l.type === "maps" ? "&#128506;"
            : l.type === "shop" ? "&#128722;"
            : "&#128279;";
          const rawType = typeof l.type === "string" ? l.type.trim().toLowerCase() : "";
          const canTrack = !!rawType && /^[a-z0-9_-]{1,40}$/.test(rawType) && linkTypeCounts.get(rawType) === 1;
          const href = canTrack
            ? `/ut/${encodeURIComponent(agent.id)}/external:${rawType}`
            : escapeHtml(l.url);
          return `<a href="${href}" class="ext-link" target="_blank" rel="noopener">${icon} ${escapeHtml(l.label || "Lenke")}</a>`;
        }).join("")
      : "";

    // Schema.org JSON-LD — Rich LocalBusiness structured data for Google Rich Results
    const jsonLd: any = {
      "@context": "https://schema.org",
      "@type": "LocalBusiness",
      "@id": `${BASE_URL}/produsent/${slug}#business`,
      "name": agent.name,
      "description": safeDescription || safeAbout || `Lokal ${getConfig().domain_dictionary.entity} i ${cityName || "Norge"}`,
      "url": `${BASE_URL}/produsent/${slug}`,
    };

    // Address
    if (k.address) {
      jsonLd.address = {
        "@type": "PostalAddress",
        "streetAddress": k.address,
        "postalCode": k.postalCode || "",
        "addressLocality": cityName,
        "addressRegion": cityName,
        "addressCountry": "NO",
      };
    }

    // Contact
    if (isDisplayablePhone(k.phone)) jsonLd.telephone = k.phone;
    if (shownEmail) jsonLd.email = shownEmail;
    if (k.website) jsonLd.url = k.website;

    // Geo coordinates
    if (agent.location?.lat && agent.location?.lng && !hidesAddress(ownerChoices)) {
      jsonLd.geo = {
        "@type": "GeoCoordinates",
        "latitude": agent.location.lat,
        "longitude": agent.location.lng,
      };
    }

    // Images — Google requires image for LocalBusiness and merchant listings
    if (imagesList.length) {
      jsonLd.image = imagesList.length === 1 ? imagesList[0] : imagesList;
    } else {
      // Fallback: use platform logo so Google doesn't reject the listing
      jsonLd.image = `${BASE_URL}/logo.png`;
    }

    // sameAs — website + all social/external links
    const sameAsUrls: string[] = [];
    if (k.website) sameAsUrls.push(k.website);
    linksList.forEach((l: any) => { if (l.url) sameAsUrls.push(l.url); });
    if (sameAsUrls.length) jsonLd.sameAs = sameAsUrls.length === 1 ? sameAsUrls[0] : sameAsUrls;

    // Opening hours — Schema.org format. I-G: only entries with a day and both
    // times; a text entry used to give "https://schema.org/undefined". I-H:
    // dayOfWeek is a schema.org DayOfWeek for every weekday spelling ("mon",
    // "saturday", "Lørdag"; one entry for a range such as "mon-fri" lists
    // each day). An entry whose label names no weekday ("Varierer", "Påske")
    // or that holds only in a period ("Mai–September") has no valid
    // OpeningHoursSpecification without validity dates and is left out; it
    // used to give "https://schema.org/Varierer" or a range key as the day.
    // opens/closes are clock times as "HH:MM" ("12.00" and the number 10 are
    // "12:00" and "10:00"; stored "HH:MM" is unchanged); an entry whose times
    // are not clock times is left out (it gave "opens": "closed").
    // I-J: an entry in schema.org's own form whose period is two ISO dates in
    // order (validFrom/validThrough of utils/opening-hours.ts; Hovdneset Gård,
    // Fridays 1.7.–31.10.2026) has the validity dates, so it is stated with
    // them: schema.org's way to give seasonal hours, and the source's own
    // values. Any other period (text, one end, or dates that are not ISO
    // dates or out of order) is still left out, as I-H decided.
    // I-O (SD2-01): so is an entry with a season note ("Sesongåpent til ca.
    // 20. september", Bjørke Gård; "Åkerbutikk i sommarsesongen", Hima Grønt;
    // isSeasonalEntry): it gave year-round hours after the season had ended.
    // With validity dates it is stated with them, as above (Hovdneset Gård).
    const specHours = hoursList.flatMap((h) => {
      const validity = h.validFrom && h.validThrough ? { validFrom: h.validFrom, validThrough: h.validThrough } : null;
      if (!h.days.length || (isSeasonalEntry(h) && !validity) || h.open === undefined || h.close === undefined) return [];
      const opens = clockTime(h.open);
      const closes = clockTime(h.close);
      return opens && closes ? [{ days: h.days, opens, closes, validity }] : [];
    });
    if (specHours.length) {
      const schemaDay = (d: number) => `https://schema.org/${WEEKDAY_NAMES.en[d]}`;
      jsonLd.openingHoursSpecification = specHours.map((h) => ({
        "@type": "OpeningHoursSpecification",
        "dayOfWeek": h.days.length === 1 ? schemaDay(h.days[0]!) : h.days.map(schemaDay),
        "opens": h.opens,
        "closes": h.closes,
        ...(h.validity ?? {}),
      }));
    }

    // dev-request 2026-10-16-rfb-strukturerte-data-tredjepartsrating-og-places-treffvakt
    // (S1): the stored rating and externalReviews come from third parties
    // (Google Places), and Google's review-snippet guidelines only accept
    // ratings a site collects itself, so neither becomes rating/review
    // markup (the policy module returns null for any non-first-party
    // source). The rating could be shown as text naming Google (S2), but not
    // in RATING_DISPLAY_MODE 'hidden', the mode since S4-A1a; reviewsHtml
    // below is unchanged.
    const ratingJsonLd = buildRatingJsonLd({ source: "google", rating: k.googleRating, count: k.googleReviewCount });
    if (ratingJsonLd) jsonLd.aggregateRating = ratingJsonLd;
    const profileRating = formatRatingDisplay({ rating: k.googleRating, count: k.googleReviewCount, source: "google" }, lang);

    // Build visible reviews HTML
    const reviewsList = Array.isArray(k.externalReviews) ? k.externalReviews : [];
    const reviewsHtml = reviewsList.length
      ? reviewsList.slice(0, 5).map((r: any) => {
          const stars = r.rating ? "&#11088;".repeat(Math.min(Math.round(r.rating), 5)) : "";
          const author = r.author || "Kunde";
          const source = r.source ? ` — ${escapeHtml(r.source)}` : "";
          const date = r.date ? ` (${new Date(r.date).toLocaleDateString("nb-NO")})` : "";
          return `<div class="review-item">
            ${stars ? `<div class="review-stars">${stars}</div>` : ""}
            <p class="review-text">\u201c${escapeHtml(r.text || "")}\u201d</p>
            <div class="review-author">${escapeHtml(author)}${source}${date}</div>
          </div>`;
        }).join("")
      : "";

    // Products as makesOffer — Google requires price + priceCurrency in every
    // Offer. Since S6 del B a priced product is a plain Offer from the farm
    // (name, price, priceCurrency), not a Product: structured-data-policy.ts
    // rule 7.
    if (productsList.length) {
      const unpricedItems: any[] = [];
      const pricedOffers = productsList.slice(0, 20).map((p: any) => {
        const rawName = productNameText(p);
        if (!rawName) return null;

        // Parse price from name if not in price field (e.g. "Lammelår – kr 275/kg")
        let productName = productLabel(rawName, lang, productOrganicOpts);
        let priceValue = typeof p === "object" ? (p.price || "") : "";

        // Extract numeric price from various formats (strict parser, see parseNokPrice)
        let priceNum = hidesPrices(ownerChoices) ? null : parseNokPrice(priceValue);
        if (priceNum === null) {
          // S6 del A: only a "kr" price the name shows, and the name is cut
          // only when it has one (splitNamePrice).
          const fromName = splitNamePrice(rawName, lang, productOrganicOpts);
          productName = fromName.name;
          priceNum = hidesPrices(ownerChoices) ? null : fromName.price;
        }

        // dev-request 2026-09-29-gsc-strukturerte-data-og-5xx (A): Google
        // rejects Offer without price, so unpriced products are NOT emitted
        // as Offer/Product; they go to a non-validating OfferCatalog of
        // name-only Things (keeps AI visibility from 2026-09-24 B1, no fake price).
        // B2b-2: a product whose catalog row is in the soft window states the
        // confirmation date in the node's description (schema.org Thing/Offer
        // `description`); `availability` stays a schema.org value. {} otherwise.
        const soft = softStockOf(p, rawName);
        const softLd = soft ? { "description": stockSoftExpiryBuyerText(soft.stock_confirmed_at, softLang) } : {};
        if (priceNum === null) {
          unpricedItems.push({ "@type": "Thing", "name": productName, ...softLd });
          return null;
        }

        // dev-request 2026-10-16-rfb-strukturerte-data-tredjepartsrating-og-places-treffvakt
        // (S6 del B): no Product node on a producer page (policy rule 7). The
        // Offer sits in the farm's own makesOffer, so it needs no seller; it
        // claims no stock status (no product data holds one), brand or
        // description — except B2b-2's confirmation-date description above.
        if (!producerPageProductNodes()) {
          return { "@type": "Offer", "name": productName, "price": priceNum, "priceCurrency": "NOK", ...softLd };
        }

        // Rollback mode only (PRODUCER_PAGE_PRODUCT_NODES = true): the Product
        // form as before S6 del B, with del A's names and prices.
        const product: any = {
          "@type": "Product",
          "name": productName,
          "description": `${productName} fra ${agent.name}`,
          // WO-17: brand satisfies Google's "global identifier OR brand" rule
          // for MerchantListing (fresh-farm goods rarely have GTINs).
          "brand": {
            "@type": "Brand",
            "name": agent.name,
          },
          "offers": {
            "@type": "Offer",
            "price": priceNum,
            "priceCurrency": "NOK",
            "availability": "https://schema.org/InStock",
            "seller": { "@type": "LocalBusiness", "name": agent.name },
            // dev-request 2026-10-16-rfb-strukturerte-data-tredjepartsrating-og-places-treffvakt
            // (S1): return and shipping terms only from the producer's own
            // policy. WO-17's fixed "14 days free return by post, 0 kr
            // shipping" was a claim the platform cannot back (pickup sale of
            // fresh goods). No per-producer policy is stored, so this adds
            // nothing.
            ...buildOfferPolicyJsonLd(null),
          },
        };

        // Add image if producer has one (Google requires image for merchant listings)
        if (imagesList.length) {
          product.image = imagesList[0];
        }

        // No rating/review on the Product: a producer's rating is not a
        // rating of this product (WO-17's copy is gone with the source, S1).

        return {
          "@type": "Offer",
          "itemOffered": product,
          "price": priceNum,
          "priceCurrency": "NOK",
          "availability": "https://schema.org/InStock",
        };
      }).filter(Boolean);
      if (pricedOffers.length) jsonLd.makesOffer = pricedOffers;
      if (unpricedItems.length) {
        jsonLd.hasOfferCatalog = { "@type": "OfferCatalog", "name": "Produkter", "itemListElement": unpricedItems };
      }
    }

    // Certifications as hasCredential / keywords
    if (certs.length) {
      jsonLd.keywords = certs.join(", ");
    }

    // ─── Phase 5.11 A2: memberOf — producer ↔ umbrella crawler signal ──
    // schema.org/memberOf is the canonical primitive AI crawlers (Google,
    // Perplexity, ChatGPT, Claude) use to navigate producer → umbrella.
    // Always-array shape per schema.org — even with 1 entry, callers expect
    // memberOf as a list.
    if (affiliations.length) {
      jsonLd.memberOf = affiliations.map(a => {
        // PR-58: skip pending_confirmation + inferred — emitting an
        // unverified guess as schema.org/memberOf would mislead crawlers.
        if (a.status === "pending_confirmation" && a.source === "inferred") return null;
        return {
          "@type": "Organization",
          "@id": `${BASE_URL}/produsent/${a.umbrella_slug}#org`,
          "name": a.umbrella_name,
          "url": `${BASE_URL}/produsent/${a.umbrella_slug}`,
          ...(a.labels.length ? { "additionalType": a.labels.join(", ") } : {}),
        };
      }).filter(Boolean);
      // Hide the key entirely if every row was pending — keeps JSON-LD clean.
      if (!jsonLd.memberOf.length) delete jsonLd.memberOf;
    }

    // Payment methods
    if (paymentMethods.length) {
      jsonLd.paymentAccepted = paymentMethods.join(", ");
    }

    // Categories as additionalType
    if ((agent.categories || []).length) {
      jsonLd.additionalType = (agent.categories as string[]).map((c: string) => catLabel(c, lang)).join(", ");
    }

    // GEO: FAQPage JSON-LD — see buildProducerFaqJsonLd for the quality gate.
    const faqJsonLd = buildProducerFaqJsonLd({
      name: agent.name,
      url: `${BASE_URL}/produsent/${slug}`,
      cityName,
      productsList,
      categories: (agent.categories as string[]) || [],
      hoursList,
      hoursText,
      website: k.website,
      address: k.address,
    });
    // Visible half of the same FAQPage (SD-01), below the related producers.
    const faqSectionHtml = rfbFaqSectionHtml(faqJsonLd, lang);

    // GEO: BreadcrumbList JSON-LD (dev-request 2026-09-24-ai-sok-bli-svaret-rfb,
    // slice B3) — mirrors the visible .bc nav rendered further below exactly:
    // Forside/Home › (kommune, if known) › this producer. Purely additive
    // alongside the existing LocalBusiness + FAQPage jsonLd (own <script> tag
    // per array element — see shell()'s jsonLd array rendering).
    const breadcrumbItems: Array<{ name: string; url: string }> = [
      { name: t(lang, "nav.home"), url: `${BASE_URL}${localizedPath("/", lang)}` },
    ];
    if (cityName) {
      breadcrumbItems.push({ name: cityName, url: `${BASE_URL}${localizedPath("/" + slugify(cityName), lang)}` });
    }
    breadcrumbItems.push({ name: agent.name, url: `${BASE_URL}${localizedPath("/produsent/" + slug, lang)}` });
    const breadcrumbJsonLd = buildBreadcrumbJsonLd(breadcrumbItems);

    // GEO: answer-first SSR opening — see buildProducerAnswerFirstOpening for
    // the quality gate. Reuses the exact same real catalog fields as the FAQ
    // builder above. null (insufficient real facts) is a normal, expected
    // outcome for thin profiles — logged below (not swallowed) so a
    // regression here is visible in Fly logs, then the page render falls
    // back to the existing about/description block untouched.
    //
    // dev-request 2026-09-09-rfb-profil-intro-setning-selger-bestill-direkte:
    // productsAreSourced/hasDirectSaleSignal drive the "tilbyr"/"selger"/
    // "produserer" + "bestill direkte"/"finn kontaktinfo" wording choice.
    // Fail-safe to false/false (most conservative wording) on any lookup
    // error — never throw, never crash the page render. See
    // deriveProductsAreSourced()'s own comment for why this needs both a
    // non-empty AND a valued provenance record, not just "present".
    let productsAreSourced = false;
    try {
      const fpRow = getDb()
        .prepare("SELECT field_provenance FROM agent_knowledge WHERE agent_id = ?")
        .get(agent.id) as { field_provenance: string } | undefined;
      const fieldProvenance = fpRow?.field_provenance ? JSON.parse(fpRow.field_provenance) : {};
      productsAreSourced = deriveProductsAreSourced(productsList, fieldProvenance.products);
    } catch (e) {
      console.error(`[seo] /produsent/${slug} field_provenance lookup for products failed:`, e);
      productsAreSourced = false;
    }
    let hasDirectSaleSignal = false;
    try {
      // «Mine valg» S3-3: with the owner's auto.categories switch off (or its
      // lookup failed — fail closed, logged), only 'manual' channel rows count,
      // without waiting for the next sweep. Outside the gate: no lookup, the
      // query as before.
      const categoriesOff = categoriesSwitchOffAgentIds([agent.id]).has(agent.id);
      hasDirectSaleSignal = !!getDb()
        .prepare(categoriesOff
          ? "SELECT 1 FROM agent_salgskanal WHERE agent_id = ? AND source = 'manual' LIMIT 1"
          : "SELECT 1 FROM agent_salgskanal WHERE agent_id = ? LIMIT 1")
        .get(agent.id);
    } catch (e) {
      console.error(`[seo] /produsent/${slug} agent_salgskanal lookup failed:`, e);
      hasDirectSaleSignal = false;
    }

    let answerFirstOpening: string | null = null;
    try {
      answerFirstOpening = buildProducerAnswerFirstOpening({
        name: agent.name,
        cityName,
        productsList,
        categories: (agent.categories as string[]) || [],
        productsAreSourced,
        hasDirectSaleSignal,
        lang,
        organicAllowed: productOrganicOpts.organicAllowed,
        hasContactInfo: contactItems.length > 1, // the last one is the link to the map, which every profile has
      });
      if (!answerFirstOpening) {
        console.log(`[seo] /produsent/${slug}: answer-first opening skipped (insufficient real facts) — falling back to existing description block`);
      }
    } catch (e) {
      console.error(`[seo] /produsent/${slug} answer-first opening failed:`, e);
      answerFirstOpening = null;
    }

    // A2A protocol versioning (custom extension in JSON-LD)
    const agentInfo = info?.agent as any;
    if (agentInfo?.schemaVersion || agentInfo?.agentVersion) {
      jsonLd["x-a2a"] = {
        "schemaVersion": agentInfo?.schemaVersion || "urn:a2a:1.0",
        "agentVersion": agentInfo?.agentVersion || 1,
      };
    }

    // Phase 5.4a M2 — Variant A hero claim banner for unclaimed agents.
    // Renders above the fold, server-rendered so AI bots see it (A3).
    const heroClaimHtml = !isClaimed
      ? isProdusentloftetEnabled() ? rfbClaimBannerLoftetHtml(agent.id, String(agent.name || ""), lang, publicCountsOn) : `<div class="claim-hero">
           <div>
             <h2>${lang === "en" ? "Do you own this shop?" : "Eier denne butikken?"}</h2>
             <p>${lang === "en" ? "Take ownership of " + escapeHtml(agent.name) + " and manage your own profile." : "Ta eierskap over " + escapeHtml(agent.name) + " og styr din egen profil."}</p>${claimHeroHowItWorksLink(lang)}
           </div>
           <a href="/selger?agent=${encodeURIComponent(agent.id)}" class="claim-hero-btn">${lang === "en" ? "Take ownership here" : "Ta eierskap her"}</a>
         </div>`
      : "";

    // ─── PR-29: related-producers (internal-link SEO boost) ───
    // Fetch up to 5 producers in the same city and up to 5 in the
    // same primary category. Both queries fail-quiet — if anything
    // goes wrong we render the page without the sections rather
    // than 500'ing on what is supplementary content.
    let relCitySection = "";
    let relCategorySection = "";
    try {
      const db = getDb();
      const primaryCategory = ((agent.categories as string[] | undefined) || [])[0] || "";
      if (cityName) {
        const cityRows = getRelatedBySameCity(db, agent.id, cityName, 5);
        const heading = lang === "en"
          ? `Other local food producers in ${cityName}`
          : `Andre lokale matprodusenter i ${cityName}`;
        relCitySection = renderRelatedSection(applyPublishedTranslations(cityRows, lang), heading, lang, inNewLook(lang, isRfbProfilV2Enabled()));
      }
      if (primaryCategory) {
        const catRows = getRelatedBySameCategory(db, agent.id, primaryCategory, cityName || null, 5);
        const catWord = catLabel(primaryCategory, lang).toLowerCase();
        const heading = lang === "en"
          ? `Other ${catWord} producers in Norway`
          : `Andre ${catWord}-produsenter i Norge`;
        relCategorySection = renderRelatedSection(applyPublishedTranslations(catRows, lang), heading, lang, inNewLook(lang, isRfbProfilV2Enabled()));
      }
    } catch (e) {
      // Non-fatal — the producer page must still render. SEO sections
      // simply won't appear, which is exactly the "hide if 0 rows" rule.
      console.error("[seo] related-producers query failed:", e);
    }

    // ─── dev-request 2026-07-03-agent-profile-conversations-stats slice 2
    // (work item 4): server-rendered "Aktivitet" panel, replacing the old
    // client-hydrated "Siste samtaler" (raw conversation quotes) block.
    // All numbers come straight from profile-activity-service.ts — see
    // that file for exactly which tables/columns back each figure and why
    // (e.g. why query-term aggregation uses conversations.query_text and
    // not analytics_queries). Fail-quiet, same pattern as every other
    // supplementary section on this page: a query error hides the section,
    // it never 500s the whole profile.
    const PLATFORM_BADGE_LABELS: Record<string, { en: string; no: string; icon: string }> = {
      web: { en: "Web", no: "Web", icon: "&#127760;" },
      chatgpt: { en: "ChatGPT", no: "ChatGPT", icon: "&#129302;" },
      claude: { en: "Claude", no: "Claude", icon: "&#129302;" },
      a2a: { en: "A2A", no: "A2A", icon: "&#128260;" },
      mcp: { en: "MCP", no: "MCP", icon: "&#128268;" },
    };
    let activityHtml = "";
    let activityBodyHtml = "";
    try {
      const activity = getProfileActivity(getDb(), agent.id, `/produsent/${slug}`);
      const showCounts = publicCountsOn;
      const { views30, platforms } = activity;
      // Økologi S0b: without a valid Debio status, no visitor search term
      // carrying an organic word («økologisk kjøtt») — organic-claims.ts. With
      // every term gone the panel renders as with no search data.
      const organicTermsShown = info?.agent.debioVerified === true;
      const topQueryTerms = (!ownerChoices || ownerChoices.publicSearchTerms ? activity.topQueryTerms : [])
        .filter((q) => organicTermsShown || !containsOrganicClaim(q.term));
      const hasAnyActivity = (showCounts && (views30.human > 0 || views30.ai > 0)) || topQueryTerms.length > 0 || platforms.length > 0;

      if (hasAnyActivity) {
        const statsHtml = !showCounts ? "" : `<div class="act-grid">
          <div class="act-stat"><strong>${views30.human.toLocaleString(lang === "en" ? "en-GB" : "nb-NO")}</strong><small>${lang === "en" ? `Profile views · ${views30.days}d` : `Profilvisninger · ${views30.days}d`}</small></div>
          <div class="act-stat"><strong>${views30.ai.toLocaleString(lang === "en" ? "en-GB" : "nb-NO")}</strong><small>${lang === "en" ? `AI-agent lookups · ${views30.days}d` : `AI-agent-oppslag · ${views30.days}d`}</small></div>
        </div>`;

        const termsHtml = topQueryTerms.length
          ? `<div class="act-sub">${lang === "en" ? "What people search for" : "Hva folk søker etter"}</div>
             <div class="act-terms">${topQueryTerms.map(q => `<span class="act-term">${escapeHtml(q.term)}</span>`).join("")}</div>`
          : "";

        const badgesHtml = platforms.length
          ? `<div class="act-sub">${lang === "en" ? "Discovered / contacted via" : "Oppdaget / tatt kontakt via"}</div>
             <div class="act-badges">${platforms.map(p => {
               const meta = PLATFORM_BADGE_LABELS[p];
               return `<span class="act-badge">${meta.icon} ${escapeHtml(lang === "en" ? meta.en : meta.no)}</span>`;
             }).join("")}</div>`
          : "";

        activityBodyHtml = `${statsHtml}${termsHtml}${badgesHtml}`;
        activityHtml = `<div class="card">
          <div class="card-head"><span>&#128200;</span><h3>${lang === "en" ? "Activity" : "Aktivitet"}</h3></div>
          <div class="card-body">${activityBodyHtml}</div>
        </div>`;
      }
    } catch (e) {
      console.error("[seo] profile-activity query failed:", e);
    }

    // Skive 3 (dev-request 2026-10-21-rfb-bestillinger-klar-for-forste-ekte-
    // handel): «Bestill for henting» → /handleliste?produsent=<id>, only when
    // HANDLELISTE_ENABLED is on AND the producer passes the ONE real-order gate
    // (cart-service.isEligibleForRealOrder, the same one submit uses) AND has at
    // least one orderable product — the very list the link pre-fills
    // (findProducerOrderables, which applies that gate itself). Both are
    // evaluated per request (the page sets no shared-cache header; Express's
    // ETag is over the body, so it follows the button). Empty string otherwise,
    // so every other producer's contact CTA is byte-identical; a gate error
    // counts as «not eligible» and never breaks the page.
    let orderButtonHtml = "";
    if (isHandelisteEnabled()) {
      let canOrder = false;
      try {
        canOrder = findProducerOrderables(agent.id, { limit: 1 }) !== null;
      } catch (e) {
        console.error(`[seo] /produsent/${slug} real-order gate failed:`, e);
      }
      if (canOrder) {
        orderButtonHtml = `<a href="${escapeHtml(handelisteOrderHref(agent.id, lang))}" class="btn-p" data-order-cta="1">&#128722; ${escapeHtml(ORDER_BUTTON_LABEL[lang === "en" ? "en" : "no"])}</a>`;
      }
    }

    // The pieces both looks of the page are put together of (the new one: rfb-profil-v2.ts, behind
    // RFB_PROFIL_V2_ENABLED, Norwegian only). Each fact and each choice of the owner's is worked out once, above.
    const description = (() => {
      const desc = displayDescription;
      const about = displayAbout;
      const only = (text: string, nb: boolean) => ({ primary: text, primaryNb: nb, secondary: null as string | null, secondaryNb: false });
      if (!desc && !about) return null;
      // If only one exists, use it
      if (!desc) return only(about, aboutIsNb);
      if (!about) return only(desc, descriptionIsNb);
      // If they're the same text, just show one
      if (desc === about || about.length < 20) return only(desc, descriptionIsNb);
      // Both exist and differ — pick the most informative as primary,
      // show the other as supplementary if it adds unique context
      const descIsPrimary = desc.length >= about.length;
      const primary = descIsPrimary ? desc : about;
      const secondary = descIsPrimary ? about : desc;
      const secondaryAddsInfo = !primary.toLowerCase().includes(secondary.substring(0, Math.min(30, secondary.length)).toLowerCase());
      return {
        primary, primaryNb: descIsPrimary ? descriptionIsNb : aboutIsNb,
        secondary: secondaryAddsInfo && secondary.length > 30 ? secondary : null, secondaryNb: descIsPrimary ? aboutIsNb : descriptionIsNb,
      };
    })();
    const nbAttr = (nb: boolean) => (nb ? ' lang="nb"' : "");
    const descriptionHtml = !description ? "" : `<p class="pf-desc"${nbAttr(description.primaryNb)}>${escapeHtml(description.primary)}</p>`
      + (description.secondary ? `<p class="pf-desc-extra"${nbAttr(description.secondaryNb)}>${escapeHtml(description.secondary)}</p>` : "");
    const statTilesHtml = `${profileRating ? `<div class="pf-stat"><div class="pf-stat-icon r">&#11088;</div><div><strong>${escapeHtml(profileRating.score)} / 5</strong><small>${escapeHtml(profileRating.attribution)}</small></div></div>` : ""}
          ${!publicCountsOn ? "" : `<div class="pf-stat" data-stat="human" title="${lang === "en" ? "Page views from humans" : "Sidevisninger fra mennesker"}"><div class="pf-stat-icon h">&#127760;</div><div><strong data-fill="human">0</strong><small>${lang === "en" ? "Page views" : "Sidevisninger"}<br><span class="pf-stat-meta">${lang === "en" ? "humans" : "mennesker"}</span></small></div></div>
          <div class="pf-stat" data-stat="ai" title="${lang === "en" ? `Every profile has this statistic. It shows that your information is being found by people searching via ChatGPT, Claude and similar AI services` : `Alle profiler har denne statistikken. Den viser at informasjonen din blir funnet av mennesker som søker via ChatGPT, Claude og lignende AI-tjenester`}"><div class="pf-stat-icon a">&#129302;</div><div><strong data-fill="ai">0</strong><small>${lang === "en" ? "Page views" : "Sidevisninger"}<br><span class="pf-stat-meta">${lang === "en" ? "AI agents" : "AI-agenter"}</span></small></div></div>
          <div class="pf-stat" data-stat="aiDeliveries" title="${lang === "en" ? `Number of times this profile was among the results an AI assistant such as ChatGPT or Claude fetched for someone who asked (a search, a place, a category, the profile page, MCP or A2A), ${escapeHtml(aiDeliveriesYearPeriodLabel(aiDeliveriesCountingSince(), Date.now(), "en"))}. It does not show how many people saw it.` : `Antall ganger profilen var blant treffene en AI-assistent som ChatGPT eller Claude hentet for noen som spurte (søk, sted, kategori, profilsiden, MCP eller A2A), ${escapeHtml(aiDeliveriesYearPeriodLabel(aiDeliveriesCountingSince(), Date.now(), "nb"))}. Tallet viser ikke hvor mange som så den.`}"><div class="pf-stat-icon a">&#128228;</div><div><strong data-fill="aiDeliveries">0</strong><small>${lang === "en" ? AI_DELIVERIES_LABEL.en : AI_DELIVERIES_LABEL.nb}<br><span class="pf-stat-meta">${lang === "en" ? AI_DELIVERIES_SUBTITLE.en : AI_DELIVERIES_SUBTITLE.nb} &middot; ${escapeHtml(aiDeliveriesYearPeriodLabel(aiDeliveriesCountingSince(), Date.now(), lang === "en" ? "en" : "nb"))}</span></small></div></div>
          ${aiClicksPfStatFor(agent.id, lang === "en" ? "en" : "nb")}`}`;
    const claimBarHtml = isClaimed ? `<div class="claim-bar" style="padding:16px 20px;font-size:0.95rem;">
          <div>
            <h3 style="font-size:0.95rem;">${lang === "en" ? "Are you also an owner?" : "Er du ogs\u00e5 eier?"}</h3>
            <p style="font-size:0.8rem;">${lang === "en" ? "Request access to manage this profile." : "Be om tilgang til \u00e5 administrere denne profilen."}</p>
          </div>
          <a href="/selger?agent=${encodeURIComponent(agent.id)}" class="claim-btn" style="font-size:0.8rem;padding:8px 16px;">${lang === "en" ? "Request access here" : "Be om tilgang her"}</a>
        </div>` : "";
    const dataSourceText = `${lang === "en"
            ? ((!meta.dataSource || meta.dataSource === "auto") ? "Auto-collected data" : meta.dataSource === "hybrid" ? "Verified by owner" : "Owner-managed")
            : ((!meta.dataSource || meta.dataSource === "auto") ? "Automatisk innhentet data" : meta.dataSource === "hybrid" ? "Verifisert av eier" : "Eierstyrt")
          }${footerDate ? ` \u2014 ${footerDate.byOwner ? t(lang, "producer.updated_by_owner") : lang === "en" ? "Last updated" : "Sist oppdatert"} ${new Date(footerDate.iso).toLocaleDateString(lang === "en" ? "en-US" : "nb-NO")}` : ""}`;
    const disclaimerText = meta.disclaimer ? t(lang, meta.dataSource === "owner" ? "producer.disclaimer_owner" : "producer.disclaimer_public") : null;
    const profileScriptHtml = `<script>
      // Per-agent stats hydration. Server keeps the page cacheable; this
      // small fetch personalises the visibility tiles client-side.
      // Fail-quiet: if the API errors or returns 0, the placeholders stay
      // hidden (display:none in PROFILE_CSS).
      //
      // dev-request 2026-07-03-agent-profile-conversations-stats slice 2
      // (work item 3): also attaches a single delegated click listener that
      // fires the contact-click beacon (POST /api/track/contact-click,
      // src/routes/contact-tracking.ts, already merged in PR-128) for
      // mailto:/tel: links. Delegated + addEventListener only — this
      // platform's CSP/SES setup forbids inline onclick= handlers. Never
      // calls preventDefault(), so the mailto:/tel: navigation always
      // proceeds identically whether the beacon succeeds, fails, or
      // (JS-disabled) never runs at all.
      (function () {
        var agentId = ${serializeJsonForScript(agent.id)};
        var url = "/api/agents/" + encodeURIComponent(agentId) + "/stats";
        fetch(url, { credentials: "same-origin" })
          .then(function (r) { return r.ok ? r.json() : null; })
          .then(function (s) {
            if (!s) return;
            var fmt = function (n) { return (n || 0).toLocaleString(${serializeJsonForScript(lang === "en" ? "en-GB" : "nb-NO")}); };
            // The tiles show the last 12 months, or «siden <dato>» while a number
            // has data for less than that (dev-request 2026-10-22-statistikk-samme-
            // tall-12-mnd, S2c): s.year, read from the stored daily sums plus the raw
            // days (profile-year-compute.ts). The period labels are the site strip's
            // own (trafficYearPeriodLabel), formatted on the server.
            var y = s.year;
            if (!y || !y.labels) return;
            var lb = y.labels[${serializeJsonForScript(lang === "en" ? "en" : "nb")}] || {};
            // The approved tooltip text stays word for word; the period follows it
            // («…, siste 12 måneder.»), as the window did before.
            var setMeta = function (el, prefix, key, end) {
              var meta = el.querySelector(".pf-stat-meta");
              if (meta && lb[key]) meta.textContent = prefix + " · " + lb[key];
              if (lb[key]) el.setAttribute("title", (el.getAttribute("title") || "") + ", " + lb[key] + end);
            };
            // A count at 0 stays hidden, never a 0 that reads as a measured year.
            if (y.humanViews && y.humanViews.value > 0) {
              var h = document.querySelector('[data-stat="human"]');
              if (h) {
                h.querySelector('[data-fill="human"]').textContent = fmt(y.humanViews.value);
                setMeta(h, ${serializeJsonForScript(lang === "en" ? "humans" : "mennesker")}, "humanViews", "");
                h.style.display = "flex";
              }
            }
            if (y.aiViews && y.aiViews.value > 0) {
              var a = document.querySelector('[data-stat="ai"]');
              if (a) {
                a.querySelector('[data-fill="ai"]').textContent = fmt(y.aiViews.value);
                setMeta(a, ${serializeJsonForScript(lang === "en" ? "AI agents" : "AI-agenter")}, "aiViews", ".");
                a.style.display = "flex";
                // The split per AI exists for the raw days only; it says so.
                var b = s.aiBreakdown || {};
                var parts = [];
                if (b.chatgpt) parts.push("ChatGPT " + b.chatgpt);
                if (b.claude) parts.push("Claude " + b.claude);
                if (b.other) parts.push(${serializeJsonForScript(lang === "en" ? "Other" : "Annet")} + " " + b.other);
                // The approved tooltip text stays; the split is added under it (Daniel 2026-10-13: «behold teksten»).
                if (parts.length && s.windowDays) a.setAttribute("title", (a.getAttribute("title") || "") + "\\n" + ${serializeJsonForScript(lang === "en" ? "Of which in the last " : "Av dem de siste ")} + s.windowDays + ${serializeJsonForScript(lang === "en" ? " days: " : " dagene: ")} + parts.join(" · "));
              }
            }
            // «Med i AI-søk» (dev-request 2026-10-14-med-i-ai-svar-per-profil, renamed in S1 2026-10-25): times the
            // profile was sent to an AI, split per AI in the tooltip. While the counting is
            // younger than the window the subtitle says «siden <dato>», and at 0 the tile
            // shows «Fra <dato>» instead of 0 (Daniel 2026-10-15; «Fra», as «Klikk fra
            // AI-svar» at 0). lb.aiDeliveriesFrom comes from the server (profile-year-compute.ts).
            var d = y.aiDeliveries;
            var partial = !!(d && d.since && lb.aiDeliveries && lb.aiDeliveriesFrom);${rfbClaimBannerCountJs(lang)}
            // Shown with deliveries, or at 0 while the counting is younger than the window;
            // a 0 over a full window stays hidden, as before.
            if (d && (d.value > 0 || partial)) {
              var tile = document.querySelector('[data-stat="aiDeliveries"]');
              if (tile) {
                var meta = tile.querySelector(".pf-stat-meta");
                if (d.value > 0) {
                  tile.querySelector('[data-fill="aiDeliveries"]').textContent = fmt(d.value);
                  if (meta && lb.aiDeliveries) meta.textContent = ${serializeJsonForScript(lang === "en" ? AI_DELIVERIES_SUBTITLE.en + " · " : AI_DELIVERIES_SUBTITLE.nb + " · ")} + lb.aiDeliveries;
                } else {
                  tile.querySelector('[data-fill="aiDeliveries"]').textContent = lb.aiDeliveriesFrom;
                  if (meta) meta.textContent = ${serializeJsonForScript(lang === "en" ? AI_DELIVERIES_SUBTITLE.en : AI_DELIVERIES_SUBTITLE.nb)};
                }
                tile.style.display = "flex";
                var v = d.byVendor || {};
                var vp = [];
                if (v.chatgpt) vp.push("ChatGPT " + v.chatgpt);
                if (v.claude) vp.push("Claude " + v.claude);
                if (v.perplexity) vp.push("Perplexity " + v.perplexity);
                if (v.other) vp.push(${serializeJsonForScript(lang === "en" ? "Other" : "Annet")} + " " + v.other);
                if (v.unknown) vp.push(${serializeJsonForScript(lang === "en" ? "Unknown" : "Ukjent")} + " " + v.unknown);
                if (vp.length) tile.setAttribute("title", (tile.getAttribute("title") || "") + "\\n" + vp.join(" · "));
              }
            }
          })
          .catch(function () { /* fail-quiet — no UI on error */ });

        // «Klikk fra AI-svar» slice 4: remember this tab's landing (utm_* and
        // the AI referrer host) and send it with the beacon and the /ut/ links,
        // since Referrer-Policy: no-referrer hides it from both.
        ${aiAttributionClientJs()}

        document.addEventListener("click", function (e) {
          var link = e.target && e.target.closest ? e.target.closest("a[data-track-kind]") : null;
          if (!link) return;
          var kind = link.getAttribute("data-track-kind");
          if (!kind) return;
          try {
            var payload = JSON.stringify(aiAttrInto({ agentId: agentId, kind: kind }));
            if (navigator.sendBeacon) {
              navigator.sendBeacon("/api/track/contact-click", new Blob([payload], { type: "application/json" }));
            } else {
              fetch("/api/track/contact-click", { method: "POST", headers: { "Content-Type": "application/json" }, body: payload, keepalive: true }).catch(function () {});
            }
          } catch (_) { /* never block mailto:/tel: navigation on a tracking failure */ }
        });
      })();
    </script>`;

    const newLook = inNewLook(lang, isRfbProfilV2Enabled());
    const newLang = sideLang(lang);
    const { P: PROFIL } = tekster(newLang);
    // «Veien dit» (rfb-veien-felt.ts). An owner who shows the place only gets the link as before: the server would
    // answer nothing (veien-dit-service.ts), so nobody is asked where they are for it.
    const veien = newLook && lang === "no" && isVeienDitEnabled("rfb") && !hidesAddress(ownerChoices);
    const veienScript = veien ? kart3dEntryUrl("veien") : null;
    const veienRoute = veien && hasStreetAddress(k.address);
    const veienUrl = veienRoute ? googleRouteUrl(mapsSearchParts.join(", ")) : mapsUrl;
    let profileOnMap: ReturnType<typeof mapNeighbours> = null;
    try {
      if (newLook) profileOnMap = mapNeighbours(agent.id, 9, newLang);
    } catch (e) {
      console.error(`[seo] /produsent/${slug} map neighbours failed:`, e);
    }
    const goodsLinks = producerGoodsLinks(agent, lang);
    const content = newLook ? renderRfbProfilV2({
      lang: newLang,
      id: agent.id,
      name: String(agent.name || ""),
      city: cityName,
      crumbs: [{ name: t(lang, "nav.home"), href: localizedPath("/", lang) }, ...(cityName ? [{ name: cityName, href: localizedPath("/" + slugify(cityName), lang) }] : [])],
      addressLine: cityName ? formatAddressLine(k.address || cityName, k.postalCode, k.address ? cityName : undefined) : "",
      answer: answerFirstOpening,
      description,
      originalNote: lang !== "no" && (descriptionIsNb || aboutIsNb) ? { text: t(lang, "common.from_norwegian"), more: t(lang, "common.translate_note") } : null,
      badges: badges.filter((b) => !b.includes("badge-c")),
      kinds: ((agent.categories || []) as unknown[]).filter((c): c is string => typeof c === "string" && !!c).map((c) => ({ label: catLabel(c, lang), href: `${localizedPath("/sok", lang)}?q=${encodeURIComponent([catLabel(c, lang).toLowerCase(), cityName].filter(Boolean).join(" "))}` })),
      debioApprovalHtml,
      updated: updatedAtDate ? { iso: updatedAtDate.toISOString(), text: `${t(lang, "producer.updated_prefix")} ${formatUpdatedPretty(updatedAtDate, lang)}` } : null,
      actions: [
        ...(isDisplayablePhone(k.phone) ? [{ href: `tel:${k.phone.replace(/\s+/g, "")}`, text: PROFIL.ring, detail: String(k.phone), track: "phone" as const }] : []),
        ...(shownEmail ? [{ href: `mailto:${shownEmail}`, text: PROFIL.skriv, track: "email" as const }]
          : emailView === "reveal" ? [{ href: rfbEmailRevealPath(slug, lang), text: RFB_EMAIL_REVEAL_LABEL[lang], nofollow: true }]
          : contactFormShown ? [{ href: "#kontaktskjema", text: rfbContactFormCopy(lang).label }] : []),
        ...(k.website ? [{ href: `/ut/${encodeURIComponent(agent.id)}/website`, text: PROFIL.nettside, out: true }] : []),
        { href: veienUrl, text: PROFIL.veien, out: true, ...(veienScript ? { id: VEIEN_LINK_ID } : {}) },
      ],
      veienHtml: veienScript ? veienPanel({ id: agent.id, mapsUrl: veienUrl, mapsText: veienRoute ? VEIEN_TEKST.aapne : t(lang, "producer.show_on_google_maps"), script: veienScript }) : "",
      orderButtonHtml,
      contactHeading: lang === "en" ? "Contact information" : "Kontaktinformasjon",
      contactItems: contactItems.slice(0, -1), // the last is the link to the map, which is a button here
      noContact: lang === "en" ? "No contact info available yet." : "Ingen kontaktinfo tilgjengelig enn\u00e5.",
      vcardHref: `${BASE_URL}/api/marketplace/agents/${agent.id}/vcard`,
      source: dataSourceText,
      disclaimer: disclaimerText,
      products: productsHtml ? { count: productsList.length, dateLineHtml: productDateLineHtml(productsList, lang), html: productsHtml } : null,
      hours: hoursHtml ? { heading: t(lang, "producer.hours"), list: hoursList, html: hoursHtml, today: weekdayOfTodaysHours(new Date()), todayText: t(lang, "producer.today") } : null,
      activity: activityBodyHtml || publicCountsOn || profileRating
        ? { heading: lang === "en" ? "Activity" : "Aktivitet", html: activityBodyHtml, tilesHtml: statTilesHtml.trim(), alone: !activityBodyHtml } : null,
      parts: [
        { heading: lang === "en" ? DELER_EN.bilder : "Bilder", html: imagesHtml && `<div class="img-grid">${imagesHtml.replace(/ onerror="[^"]*"/g, "")}</div>` },
        { heading: t(lang, "producer.season"), html: seasonHtml && `<div class="season-grid">${seasonHtml}</div>` },
        { heading: t(lang, "producer.delivery_payment"), html: deliveryHtml && `<div class="del-grid">${deliveryHtml}</div>` },
        { heading: lang === "en" ? "Certifications" : "Sertifiseringer", html: certsHtml && `<div class="certs-row">${certsHtml}</div>` },
        { heading: t(lang, "producer.affiliations"), html: affiliationsHtml && `<div class="aff-grid">${affiliationsHtml}</div>` },
        { heading: lang === "en" ? DELER_EN.finnOss : "Finn oss", html: linksHtml && `<div class="ext-links">${linksHtml}</div>` },
        { heading: lang === "en" ? DELER_EN.sprak : "Spr\u00e5k", html: langsHtml },
        { heading: lang === "en" ? "Customer reviews" : "Kundeanmeldelser", html: reviewsHtml && `<div class="reviews-grid">${reviewsHtml}</div>` },
      ].filter((p) => p.html),
      ownerHtml: heroClaimHtml || claimBarHtml,
      faqHtml: faqSectionHtml,
      // «Naboene» are the others nearby; a producer that is not on the map gets the list by place instead.
      othersHtml: [profileOnMap ? "" : relCitySection, relCategorySection, goodsLinks].filter(Boolean),
      map: profileOnMap,
      allKinds: Object.keys(CATEGORY_MAP).map((key) => ({ key, label: catLabel(key, lang) })),
      searchButton: t(lang, "home.search_btn"),
      groundUrl: groundUrl(),
      scriptHtml: profileScriptHtml,
    }) : `
    <div class="bc"><a href="${localizedPath("/", lang)}">${escapeHtml(t(lang, "nav.home"))}</a>${cityName ? `<span>/</span><a href="${localizedPath("/" + slugify(cityName), lang)}">${escapeHtml(cityName)}</a>` : ""}<span>/</span>${escapeHtml(agent.name)}</div>

    ${heroClaimHtml}

    <div class="pf-header">
      <div class="pf-hero">
        <div class="pf-badges">${badges.join("")}</div>
        ${debioApprovalHtml}
        ${updatedAtDate ? `<p class="profile-meta"><time datetime="${updatedAtDate.toISOString()}" class="updated-at">${escapeHtml(t(lang, "producer.updated_prefix"))} ${escapeHtml(formatUpdatedPretty(updatedAtDate, lang))}</time></p>` : ""}
        <h1 class="pf-name" translate="no">${escapeHtml(agent.name)}</h1>
        ${cityName ? `<div class="pf-loc">&#128205; ${escapeHtml(formatAddressLine(k.address || cityName, k.postalCode, k.address ? cityName : undefined))}</div>` : ""}
        ${answerFirstOpening ? `<p class="pf-answer">${escapeHtml(answerFirstOpening)}</p>` : ""}
        ${descriptionHtml}
        ${lang !== "no" && (descriptionIsNb || aboutIsNb) ? `<div style="display:inline-block;margin-top:10px;padding:4px 10px;background:#f8f8f4;border:1px solid #e8e8e0;border-radius:6px;font-size:11px;color:#666;" title="${escapeHtml(t(lang, "common.translate_note"))}">\u{1F1F3}\u{1F1F4} ${escapeHtml(t(lang, "common.from_norwegian"))}</div>` : ""}
        <div class="pf-stats">
          ${statTilesHtml}
        </div>
      </div>

      <div class="ct-card">
        <h3>${lang === "en" ? "Contact information" : "Kontaktinformasjon"}</h3>
        ${contactItems.join("") || `<p style="color:var(--g500);font-size:0.88rem;">${lang === "en" ? "No contact info available yet." : "Ingen kontaktinfo tilgjengelig enn\u00e5."}</p>`}
        <div class="ct-actions">${orderButtonHtml}
          ${k.website ? `<a href="/ut/${encodeURIComponent(agent.id)}/website" class="btn-p" target="_blank" rel="noopener">&#127760; ${escapeHtml(t(lang, "producer.visit_website"))}</a>` : ""}
          <a href="${mapsUrl}" class="btn-s" target="_blank" rel="noopener">&#128506; ${escapeHtml(t(lang, "producer.show_on_map"))}</a>
          <a href="${BASE_URL}/api/marketplace/agents/${agent.id}/vcard" class="btn-s">&#128195; ${escapeHtml(t(lang, "producer.download_vcard"))}</a>
        </div>
      </div>
    </div>

    <div class="pf-content">
      <div class="pf-main">
        <!-- dev-request 2026-07-03-agent-profile-conversations-stats slice 2:
             server-rendered "Aktivitet" panel (aggregated, non-fabricated
             numbers) — replaces the old client-hydrated raw-conversation
             list. Sits between Trust score and Produkter per Daniels brief,
             same slot the old block occupied. -->
        ${activityHtml}

        ${imagesHtml ? `
        <div class="card">
          <div class="card-head"><span>&#128247;</span><h3>Bilder</h3></div>
          <div class="card-body"><div class="img-grid">${imagesHtml}</div></div>
        </div>` : ""}

        ${productsHtml ? `
        <div class="card">
          <div class="card-head"><span>&#127813;</span><h3>${escapeHtml(t(lang, "producer.products"))} (${productsList.length})</h3></div>
          <div class="card-body">${productDateLineHtml(productsList, lang)}<div class="prod-grid">${productsHtml}</div></div>
        </div>` : ""}

        ${affiliationsHtml ? `
        <div class="card">
          <div class="card-head"><span>&#129309;</span><h3>${escapeHtml(t(lang, "producer.affiliations"))}</h3></div>
          <div class="card-body"><div class="aff-grid">${affiliationsHtml}</div></div>
        </div>` : ""}

        ${seasonHtml ? `
        <div class="card">
          <div class="card-head"><span>&#127793;</span><h3>${escapeHtml(t(lang, "producer.season"))}</h3></div>
          <div class="card-body"><div class="season-grid">${seasonHtml}</div></div>
        </div>` : ""}

        ${hoursHtml ? `
        <div class="card">
          <div class="card-head"><span>&#128339;</span><h3>${escapeHtml(t(lang, "producer.hours"))}</h3></div>
          <div class="card-body"><div class="hrs-grid">${hoursHtml}</div></div>
        </div>` : ""}

        ${deliveryHtml ? `
        <div class="card">
          <div class="card-head"><span>&#128666;</span><h3>${escapeHtml(t(lang, "producer.delivery_payment"))}</h3></div>
          <div class="card-body"><div class="del-grid">${deliveryHtml}</div></div>
        </div>` : ""}

        ${certsHtml ? `
        <div class="card">
          <div class="card-head"><span>&#127942;</span><h3>${lang === "en" ? "Certifications" : "Sertifiseringer"}</h3></div>
          <div class="card-body"><div class="certs-row">${certsHtml}</div></div>
        </div>` : ""}

        ${linksHtml ? `
        <div class="card">
          <div class="card-head"><span>&#128279;</span><h3>Finn oss</h3></div>
          <div class="card-body"><div class="ext-links">${linksHtml}</div></div>
        </div>` : ""}

        ${langsHtml ? `
        <div class="card">
          <div class="card-head"><span>&#127760;</span><h3>Spr\u00e5k</h3></div>
          <div class="card-body">${langsHtml}</div>
        </div>` : ""}

        ${reviewsHtml ? `
        <div class="card">
          <div class="card-head"><span>&#128172;</span><h3>${lang === "en" ? "Customer reviews" : "Kundeanmeldelser"}</h3></div>
          <div class="card-body"><div class="reviews-grid">${reviewsHtml}</div></div>
        </div>` : ""}

        ${claimBarHtml}

        <div class="data-src">
          <span class="data-dot ${(!meta.dataSource || meta.dataSource === "auto") ? "auto" : "owner"}"></span>
          ${dataSourceText}
        </div>

        ${disclaimerText ? `<p style="margin-top:8px;font-size:0.75rem;color:var(--g500);">${escapeHtml(disclaimerText)}</p>` : ""}
      </div>

      <div>
        ${related.length > 0 ? `
        <div class="card">
          <div class="card-head"><span>&#127793;</span><h3>${lang === "en" ? `Others in <span translate="no">${escapeHtml(cityName)}</span>` : `Andre i <span translate="no">${escapeHtml(cityName)}</span>`}</h3></div>
          <div class="card-body"><div class="rel-grid">${relatedHtml}</div></div>
        </div>` : ""}
      </div>
    </div>

    <!-- PR-29 anchor: related-producers sections (above the closing
         scripts; PR-30 freshness work targets head/body areas elsewhere). -->
    ${relCitySection}
    ${relCategorySection}
    ${goodsLinks}
    ${faqSectionHtml}

    ${profileScriptHtml}`;

    // dev-request 2026-07-19-en-produsentsider-engelsk-innhold: same
    // primaryCategory expression as the related-producers block above
    // (~line 4418), recomputed here rather than hoisted out of that
    // try-block's scope — keeps this slice's diff isolated from the
    // unrelated related-producers try/catch.
    const primaryCategory = ((agent.categories as string[] | undefined) || [])[0] || "";
    const pageTitle = buildProducerPageTitle(agent.name, cityName, lang, updatedAtDate, new Date(), !inTitleTest(slugify(agent.name)) ? "" : titleFacts({
      hours: hoursList.length > 0 || hoursText !== "", address: hasStreetAddress(k.address), products: productsList.length >= 3, phone: isDisplayablePhone(k.phone),
    }));
    const pageMetaDescription = buildProducerMetaDescription(agent.name, cityName, lang, safeDescription || aboutAsMetaDescription(safeAbout), primaryCategory, productsList.length);

    recordAiPageDelivery(req, res, "ai_page_profile", [agent.id]);
    recordAiProfileClick(req, res, agent.id);
    res.send(shell(
      pageTitle,
      pageMetaDescription,
      // S-A4: the hidden trap link, only while the switch is on.
      content + (emailView === null ? "" : emailTrapLinkFor("rfb")),
      { canonical: `${BASE_URL}${localizedPath("/produsent/" + slug, lang)}`, jsonLd: faqJsonLd ? [jsonLd, faqJsonLd, breadcrumbJsonLd] : [jsonLd, breadcrumbJsonLd], extraCss: (newLook ? rfbProfilV2Css() : PROFILE_CSS + RELATED_PRODUCERS_CSS + (faqSectionHtml ? FAQ_SECTION_CSS : "")) + (goodsLinks ? pageLinksCss(newLook) : ""), lang, pathForAlternate: "/produsent/" + slug,
        ...(newLook ? { preloads: nyeForsiderPreloads() } : {}),
        // S2c-2: only set when the owner chose so (byte-identical otherwise).
        ...(ownerNoIndex ? { robots: "noindex" } : {}),
        ...(ownerHidden?.has("english") ? { noEnglish: true } : {}) }
    ));
  } catch (err) {
    console.error(`SEO /produsent/${slug} error:`, err);
    res.status(500).send(lang === "en" ? "Internal error" : "Intern feil");
  }
});

// «Vis e-post» (slice 3, S-A1): read-only, no DB write. Only with
// EMAIL_REVEAL_GUARD_RFB on; off → next(), so the path answers exactly as on
// main (the app's fall-through 404) and nothing new is exposed. On: the same
// guard and RFB counter as the profile page. Within the limit → 200 with the
// address; over it → 429 «prøv igjen senere» without it; CCBot → 403 without
// it; a slug with no public profile (unknown, role/vetting/listability gate,
// owner-paused or hidden) or no e-mail → 404. Always Cache-Control: private
// and noindex. Three path segments, so it cannot collide with
// /produsent/:slug; /produsent/ordre/* is mounted earlier in index.ts and
// keeps its own routes.
router.get("/produsent/:slug/epost", (req: Request, res: Response, next) => {
  if (!emailRevealGuardEnabled("rfb")) { next(); return; }
  res.set("Cache-Control", "private");
  res.set("X-Robots-Tag", "noindex, nofollow");
  const lang: Lang = req.lang || "no";
  const en = lang === "en";
  const sv = lang === "sv";
  const slug = String(req.params.slug).toLowerCase();
  try {
    let agent = marketplaceRegistry.getAgentBySlugIncludingUmbrellas(slug);
    if (agent && !passesRoleGate(agent, slug)) agent = undefined;
    if (agent && (ownerPauseEnabled() || ownerVisibilityEnforced()) && isProfileOwnerHidden(getDb(), agent.id)) agent = undefined;
    let email: string | null = null;
    // S-D1: a contact-form-only profile (CONTACT_FORM_RFB on) answers exactly
    // like a profile without e-mail (404, no address). Switch off → not read.
    if (agent && !(contactFormEnabled("rfb") && isContactFormOnly(getDb(), agent.id))) {
      const info = knowledgeService.getAgentInfo(agent.id);
      const k = withoutHiddenFields((info?.knowledge || {}) as any, publicFieldChoices(agent.id));
      email = typeof k.email === "string" && k.email.trim() !== "" ? k.email : null;
    }
    const profilePath = localizedPath("/produsent/" + encodeURIComponent(slug), lang);
    const page = (title: string, body: string) => shell(
      title,
      title,
      `<div class="sec" style="padding:48px 24px 48px;max-width:720px;margin:0 auto;"><h1 style="font-size:1.6rem;margin-bottom:16px;">${escapeHtml(title)}</h1>${body}</div>`,
      { lang, robots: "noindex, nofollow", canonical: BASE_URL + profilePath, pathForAlternate: `/produsent/${encodeURIComponent(slug)}/epost`, side: { kind: "skjema" } },
    );
    if (!agent || !email) {
      const title = en ? "Not found" : sv ? "Hittades inte" : "Ikke funnet";
      res.status(404).send(page(title, `<p><a href="${localizedPath("/sok", lang)}">${en ? "Find producers →" : sv ? "Hitta producenter →" : "Finn produsenter →"}</a></p>`));
      return;
    }
    const name = String(agent.name || "");
    const title = en ? `E-mail for ${name}` : sv ? `E-post till ${name}` : `E-post til ${name}`;
    const back = `<p style="margin-top:20px"><a href="${escapeHtml(profilePath)}">&larr; ${en ? "Back to" : sv ? "Tillbaka till" : "Tilbake til"} ${escapeHtml(name)}</a></p>`;
    const allowed = revealEmailFor(req, "rfb", [agent.id]);
    if (allowed !== null && allowed.has(agent.id)) {
      res.status(200).send(page(title, `<p style="font-size:1.05rem"><a href="mailto:${escapeHtml(email)}">${escapeHtml(email)}</a></p>${back}`));
      return;
    }
    if (isCcBotUserAgent(req.get("user-agent"))) {
      res.status(403).send(page(title, `<p>${en ? "The e-mail address is not shown to this client." : sv ? "E-postadressen visas inte för den här klienten." : "E-postadressen vises ikke for denne klienten."}</p>${back}`));
      return;
    }
    // S-A6b: trap-blocked → Retry-After = the block's remaining time and
    // neutral text (no hourly limit was reached).
    const trapRetry = emailRevealTrapRetryAfterSeconds(req, "rfb");
    if (trapRetry !== null) {
      res.set("Retry-After", String(trapRetry));
      res.status(429).send(page(title, `<p>${en
        ? "The e-mail address cannot be shown from here right now. Please try again later, or contact the producer by phone or through their website."
        : sv
          ? "E-postadressen kan inte visas härifrån just nu. Försök igen senare, eller kontakta producenten per telefon eller via webbplatsen."
          : "E-postadressen kan ikke vises herfra akkurat nå. Prøv igjen senere, eller kontakt produsenten på telefon eller via nettsiden."}</p>${back}`));
      return;
    }
    res.set("Retry-After", "3600");
    res.status(429).send(page(title, `<p>${en
      ? "The limit for how many e-mail addresses can be shown from here has been reached. Please try again later, or contact the producer by phone or through their website."
      : sv
        ? "Gränsen för hur många e-postadresser som kan visas härifrån är nådd. Försök igen senare, eller kontakta producenten per telefon eller via webbplatsen."
        : "Grensen for hvor mange e-postadresser som kan vises herfra, er nådd. Prøv igjen senere, eller kontakt produsenten på telefon eller via nettsiden."}</p>${back}`));
  } catch (err) {
    console.error(`SEO /produsent/${slug}/epost error:`, err);
    res.status(500).send(en ? "Internal error" : "Intern feil");
  }
});

// S-D1: POST /produsent/:slug/kontakt — forwards a contact-form message to a
// flagged producer's stored address (named like GET /produsent/:slug/epost;
// /en/… via langMiddleware). Only with CONTACT_FORM_RFB on; off → next(), so
// the path answers exactly as on main (the app's fall-through 404). On: the
// profile must have a public page (same gates as the page and «Vis e-post»),
// the contact_form_only flag and a stored e-mail, else 404. Honeypot filled →
// answered like a success, nothing sent. Per-IP limit (5 per hour) → 429 with
// Retry-After. Invalid input → 400. One mail via emailService, Reply-To = the
// sender's address. HTML thank-you page (plain form post), JSON when the
// client asks for JSON. The producer's address is never in the answer or a
// log line. Cache-Control: private, no-store; noindex.
const contactFormBodyParsers = [
  express.urlencoded({ extended: false, limit: "16kb" }),
  express.json({ limit: "16kb" }),
];
router.post("/produsent/:slug/kontakt", (_req: Request, _res: Response, next) => {
  // Switch off → skip this route (and its body parsers) entirely.
  if (!contactFormEnabled("rfb")) { next("route"); return; }
  next();
}, ...contactFormBodyParsers, async (req: Request, res: Response) => {
  res.set("Cache-Control", "private, no-store");
  res.set("X-Robots-Tag", "noindex, nofollow");
  const lang: Lang = req.lang || "no";
  const c = rfbContactFormCopy(lang);
  const slug = String(req.params.slug).toLowerCase();
  const wantsJson = req.accepts(["html", "json"]) === "json";
  const profilePath = localizedPath("/produsent/" + encodeURIComponent(slug), lang);
  const page = (title: string, body: string) => shell(
    title,
    title,
    `<div class="sec" style="padding:48px 24px 48px;max-width:720px;margin:0 auto;"><h1 style="font-size:1.6rem;margin-bottom:16px;">${escapeHtml(title)}</h1>${body}</div>`,
    { lang, robots: "noindex, nofollow", canonical: BASE_URL + profilePath, pathForAlternate: `/produsent/${encodeURIComponent(slug)}/kontakt`, side: { kind: "skjema" } },
  );
  try {
    let agent = marketplaceRegistry.getAgentBySlugIncludingUmbrellas(slug);
    if (agent && !passesRoleGate(agent, slug)) agent = undefined;
    if (agent && (ownerPauseEnabled() || ownerVisibilityEnforced()) && isProfileOwnerHidden(getDb(), agent.id)) agent = undefined;
    let email: string | null = null;
    if (agent && isContactFormOnly(getDb(), agent.id)) {
      const info = knowledgeService.getAgentInfo(agent.id);
      const k = withoutHiddenFields((info?.knowledge || {}) as any, publicFieldChoices(agent.id));
      email = typeof k.email === "string" && k.email.trim() !== "" ? k.email.trim() : null;
    }
    if (!agent || !email) {
      res.status(404);
      if (wantsJson) { res.json({ ok: false, error: "not_found" }); return; }
      res.send(page(c.notFound, `<p><a href="${localizedPath("/sok", lang)}">${escapeHtml(c.findProducers)}</a></p>`));
      return;
    }
    const name = String(agent.name || "");
    const back = `<p style="margin-top:20px"><a href="${escapeHtml(profilePath)}">&larr; ${escapeHtml(c.back)} ${escapeHtml(name)}</a></p>`;
    const thanks = () => {
      if (wantsJson) { res.status(200).json({ ok: true }); return; }
      res.status(200).send(page(c.thanksTitle, `<p>${escapeHtml(c.thanks)}</p>${back}`));
    };
    if (contactFormHoneypotFilled(req.body)) {
      logContactFormEvent({ outcome: "honeypot", profile_id: agent.id });
      thanks();
      return;
    }
    const rate = contactFormRateCheck(req);
    if (!rate.ok) {
      logContactFormEvent({ outcome: rate.reason === "limit" ? "rate_limited" : "no_ip", profile_id: agent.id, ...(rate.client ? { client: rate.client } : {}) });
      res.set("Retry-After", String(rate.retryAfter));
      res.status(429);
      if (wantsJson) { res.json({ ok: false, error: "rate_limited", retry_after: rate.retryAfter }); return; }
      res.send(page(c.limitedTitle, `<p>${escapeHtml(c.limited)}</p>${back}`));
      return;
    }
    const parsed = validateContactFormInput(req.body);
    if (!parsed.ok) {
      logContactFormEvent({ outcome: "invalid", profile_id: agent.id, client: rate.client, fields: parsed.errors });
      res.status(400);
      if (wantsJson) { res.json({ ok: false, error: "invalid", fields: parsed.errors }); return; }
      const backToForm = `<p style="margin-top:20px"><a href="${escapeHtml(profilePath)}#kontaktskjema">&larr; ${escapeHtml(c.back)} ${escapeHtml(name)}</a></p>`;
      res.send(page(c.invalidTitle, `<ul>${parsed.errors.map((f) => `<li>${escapeHtml(c.invalid[f])}</li>`).join("")}</ul>${backToForm}`));
      return;
    }
    contactFormRecordSend(rate.key);
    const mail = buildContactFormMail({ producerName: name, profileUrl: BASE_URL + "/produsent/" + encodeURIComponent(slug), input: parsed.value, to: email });
    let sent = false;
    try {
      sent = (await sendContactFormMail(mail)).success === true;
    } catch {
      sent = false;
    }
    logContactFormEvent({ outcome: sent ? "forwarded" : "send_failed", profile_id: agent.id, client: rate.client });
    if (!sent) {
      res.status(502);
      if (wantsJson) { res.json({ ok: false, error: "send_failed" }); return; }
      res.send(page(c.failedTitle, `<p>${escapeHtml(c.failed)}</p>${back}`));
      return;
    }
    thanks();
  } catch (err) {
    // The error text could carry an address (mail layer) — log the kind only.
    console.error(`SEO /produsent/${slug.replace(/[^a-z0-9-]/g, "?").slice(0, 100)}/kontakt error:`, err instanceof Error ? err.name : "unknown");
    if (!res.headersSent) res.status(500).send(lang === "en" ? "Internal error" : "Intern feil");
  }
});

// ═══════════════════════════════════════════════════════════════
// GET /sitemap.xml
// ═══════════════════════════════════════════════════════════════

// dev-request 2026-10-01-prod-sitemap-cache: the ~2.4 MB sitemap used to be
// rebuilt synchronously on every request (blocking the event loop for every
// crawler hit). Now built once per TTL and served from memory. TTL is
// SITEMAP_CACHE_TTL_MS, default 30 min, clamped to 10–60 min. The agent list is
// itself cached ~60 s and has no public invalidation hook, so TTL alone bounds
// staleness (sitemap freshness is not time-critical).
export { resolveSitemapCacheTtlMs };

let sitemapCache: { xml: string; builtAt: number } | null = null;

/** Test hook: drop the cached sitemap. */
export function __resetSitemapCacheForTesting(): void {
  sitemapCache = null;
}

/**
 * Drop the cached sitemap so the next request rebuilds it — for an admin write
 * that removes a producer from public listing (POST /admin/test-producer) and
 * must not leave its /produsent/ URL in /sitemap.xml for up to one TTL.
 */
export function invalidateSitemapCache(): void {
  sitemapCache = null;
}

/**
 * Cached sitemap XML. `now`/`build` are injectable for tests. A failing rebuild
 * serves the previous valid version (and logs); with none, the error propagates
 * so the handler answers 500 exactly as before.
 */
export function getSitemapXml(now: number = Date.now(), build: () => string = buildSitemapXml): string {
  // S2d-2 «Vis som offentlig»: an as-public view lists the test fixture, so it
  // is built fresh and never served from or written to the shared cache.
  if (isAsPublicView()) return build();
  if (sitemapCache && now - sitemapCache.builtAt < resolveSitemapCacheTtlMs()) return sitemapCache.xml;
  try {
    sitemapCache = { xml: build(), builtAt: now };
  } catch (err) {
    if (!sitemapCache) throw err;
    console.error("Sitemap rebuild failed, serving previous version:", err);
  }
  return sitemapCache.xml;
}

// Umbrella-style slugs that answer 404 on /produsent/:slug but come out of the agents
// table (no hardcoded list exists); kept out of the sitemap (NO + EN) until their pages exist.
const SITEMAP_EXCLUDED_PRODUCER_SLUGS = new Set(["hanen-bygdeturisme-gardsmat", "debio-sertifisering"]);

export function buildSitemapXml(): string {
  {
    const agents = marketplaceRegistry.getActiveAgents();
    const today = new Date().toISOString().split("T")[0];
    // Place pages: the same placeSlugsForCity() the /:city route lists by, so a
    // fylke page is here exactly when it has producers (SD-02).
    const cities = new Set<string>();
    agents.forEach((a: any) => {
      const city = a.city || a.location?.city;
      if (city) for (const placeSlug of placeSlugsForCity(city, a.location)) cities.add(placeSlug);
    });

    // ── PR-30: per-agent freshness + enrichment-status hints ──────────
    // One-shot batch query so we don't N+1 the DB. We map agent_id ->
    // { updated_at, enrichment_status }; missing rows fall back to today's
    // date + thin status defaults.
    const knowledgeByAgent = new Map<string, { updatedAt: string | null; status: string | null }>();
    try {
      const rows = getDb()
        .prepare("SELECT agent_id, updated_at, created_at, enrichment_status FROM agent_knowledge")
        .all() as Array<{ agent_id: string; updated_at?: string; created_at?: string; enrichment_status?: string }>;
      for (const r of rows) {
        knowledgeByAgent.set(r.agent_id, {
          updatedAt: r.updated_at || r.created_at || null,
          status: r.enrichment_status || null,
        });
      }
    } catch (e) {
      console.error("[sitemap] knowledge query failed:", e);
    }

    // Build sitemap with NO + EN URLs and xhtml:link hreflang per Google guidelines.
    // https://developers.google.com/search/docs/specialized/international/localized-versions
    let xml = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:xhtml="http://www.w3.org/1999/xhtml">`;

    const corePaths = ["/", "/om", "/teknologi", "/guide-mat-ai", "/personvern", "/kjopsvilkar", "/proveniens"];
    const corePriorities: Record<string, string> = { "/": "1.0", "/om": "0.7", "/teknologi": "0.7", "/guide-mat-ai": "0.6", "/personvern": "0.5", "/kjopsvilkar": "0.5", "/proveniens": "0.6" };
    const coreFreq: Record<string, string> = { "/": "daily" };

    function addEntry(path: string, freq: string, priority: string, lastmod: string, noEnglish = false) {
      const noLoc = `${BASE_URL}${path === "/" ? "" : path}`;
      const enLoc = `${BASE_URL}/en${path === "/" ? "" : path}`;
      if (noEnglish) {
        // S2c-2 (visibility.english off): the Norwegian URL only, no EN alternate.
        xml += `\n  <url>\n    <loc>${noLoc}</loc>\n    <changefreq>${freq}</changefreq>\n    <priority>${priority}</priority>\n    <lastmod>${lastmod}</lastmod>\n  </url>`;
        return;
      }
      xml += `\n  <url>\n    <loc>${noLoc}</loc>\n    <changefreq>${freq}</changefreq>\n    <priority>${priority}</priority>\n    <lastmod>${lastmod}</lastmod>\n    <xhtml:link rel="alternate" hreflang="nb" href="${noLoc}"/>\n    <xhtml:link rel="alternate" hreflang="en" href="${enLoc}"/>\n    <xhtml:link rel="alternate" hreflang="x-default" href="${noLoc}"/>\n  </url>`;
      xml += `\n  <url>\n    <loc>${enLoc}</loc>\n    <changefreq>${freq}</changefreq>\n    <priority>${priority}</priority>\n    <lastmod>${lastmod}</lastmod>\n    <xhtml:link rel="alternate" hreflang="nb" href="${noLoc}"/>\n    <xhtml:link rel="alternate" hreflang="en" href="${enLoc}"/>\n    <xhtml:link rel="alternate" hreflang="x-default" href="${noLoc}"/>\n  </url>`;
    }

    for (const p of corePaths) addEntry(p, coreFreq[p] || "monthly", corePriorities[p]!, today);
    // /for-produsenter (NO + EN), only while FOR_PRODUSENTER_PAGE_ENABLED is on.
    for (const p of forProdusenterSitemapPaths()) addEntry(p, "monthly", "0.7", today);
    // /slik-rangerer-vi (NO + EN), only while PRODUSENTLOFTET_ENABLED is on.
    if (isProdusentloftetEnabled()) addEntry(SLIK_RANGERER_VI_PATH, "monthly", "0.5", today);
    // The guides for producers (Norwegian only), while PRODUSENTGUIDER_ENABLED is on.
    for (const p of guideSitemapPaths("rfb")) addEntry(p, "monthly", "0.6", today, true);

    // dev-request 2026-07-06-rfb-salgskanal-kategorier (public slice): the
    // sales-channel index + one page per category that currently has live
    // members (empty categories are omitted so the sitemap doesn't list a
    // thin/near-empty page).
    try {
      addEntry("/kategori", "weekly", "0.7", today);
      const { counts: skCounts } = loadSalgskanalMembers();
      for (const slug of SALGSKANAL_CATEGORY_SLUGS) {
        if ((skCounts[slug] || 0) > 0) addEntry(`/kategori/${slug}`, "weekly", "0.6", today);
      }
    } catch (e) {
      console.error("[sitemap] salgskanal entries failed:", e);
    }

    // City lastmod = newest producer update in that city. Stamping ~370 city
    // pages with "today" on every request made lastmod meaningless — and a
    // sitemap that cries wolf gets its honest producer lastmods ignored too.
    const cityLastmod = new Map<string, string>();
    for (const a of agents) {
      const city = (a as any).city || (a as any).location?.city;
      if (!city) continue;
      const updatedAt = parseIsoOrSqlite(knowledgeByAgent.get(a.id)?.updatedAt);
      if (!updatedAt) continue;
      const lm = lastmodForDate(updatedAt);
      for (const citySlug of placeSlugsForCity(city, (a as any).location)) {
        const prev = cityLastmod.get(citySlug);
        if (!prev || lm > prev) cityLastmod.set(citySlug, lm);
      }
    }
    for (const city of cities) addEntry(`/${city}`, "weekly", "0.8", cityLastmod.get(city) || today);

    // dev-request 2026-09-24-ai-sok-bli-svaret-rfb, B6: the /mat/<kategori>/<sted>
    // pages the route serves — the same matLandingGatedCombos() gate, with the
    // knowledge rows read above. Norwegian URL only (the page has no EN
    // version). lastmod = newest update among the listed producers. Nothing
    // here with RFB_MAT_LANDING_ENABLED off.
    if (isRfbMatLandingEnabled()) {
      try {
        const knowledgeIds = (ids: readonly string[]) => new Set(ids.filter((id) => knowledgeByAgent.has(id)));
        const newest = (producers: readonly any[]): string => {
          let lm = "";
          for (const a of producers) {
            const updatedAt = parseIsoOrSqlite(knowledgeByAgent.get(a.id)?.updatedAt);
            if (!updatedAt) continue;
            const l = lastmodForDate(updatedAt);
            if (l > lm) lm = l;
          }
          return lm || today;
        };
        for (const c of matNationalGated({ knowledgeIds })) addEntry(matNationalPath(c.category.slug), "weekly", "0.7", newest(c.producers), true);
        for (const c of matLandingGatedCombos({ knowledgeIds })) addEntry(matLandingPath(c.category.slug, c.placeSlug), "weekly", "0.6", newest(c.producers), true);
      } catch (e) {
        console.error("[sitemap] /mat entries failed:", e);
      }
    }

    // PR-30: producer URLs get per-agent <lastmod> + status-driven priority/changefreq
    // WO-17: pre-flight gate filters agents that would 404 in the route handler
    // (short/empty slugs, skeleton imports with no knowledge row and no claim).
    // Symptom of the 2026-05-14 Search Console "sitemap-listed URLs returning
    // 404" report.
    // Role gate as ONE batch query (not passesRoleGate per agent = N SELECTs): mirrors
    // passesRoleGate's `failsRoleGate` — an agent is refused unless it carries an
    // umbrella_type, or has no role, or role='producer'. (is_vetted / listability are
    // already enforced by getActiveAgents().) Fail-open on a failed read, like the route.
    let roleGateOk: Set<string> | null = null;
    try {
      const rows = getDb()
        .prepare("SELECT id FROM agents WHERE is_active = ? AND (COALESCE(umbrella_type, '') <> '' OR COALESCE(role, '') = '' OR role = ?)")
        .all(1, "producer") as Array<{ id: string }>;
      roleGateOk = new Set(rows.map(r => r.id));
    } catch (e) {
      console.error("[sitemap] role-gate query failed:", e);
    }
    // S2c-2 (dev-request 2026-10-22-rfb-mine-valg-eierbrytere): the owner's
    // visibility.search_engines (left out) and visibility.english (no EN URL).
    // One id list each per build; empty, without a query, unless enforced.
    const ownerNoSearch = ownerHiddenAgentIds("search_engines");
    const ownerNoEnglish = ownerHiddenAgentIds("english");
    let skippedCount = 0;
    const emittedProducerSlugs = new Set<string>();
    for (const a of agents) {
      const slug = slugify(a.name);
      if (!slug || slug.length < 2) { skippedCount++; continue; }
      if (ownerNoSearch.has(a.id)) { skippedCount++; continue; }
      if (roleGateOk && !roleGateOk.has(a.id)) { skippedCount++; continue; }
      if (SITEMAP_EXCLUDED_PRODUCER_SLUGS.has(slug)) { skippedCount++; continue; }
      const k = knowledgeByAgent.get(a.id);
      // RegisteredAgent type doesn't surface claimed_by_user_id, but the
      // underlying agents row does — narrow-cast to read it without polluting
      // the public type.
      const claimedBy = (a as any).claimed_by_user_id ?? (a as any).claimed_by;
      if (!k && !claimedBy) { skippedCount++; continue; }
      const updatedAt = parseIsoOrSqlite(k?.updatedAt);
      const lastmod = updatedAt ? lastmodForDate(updatedAt) : today;
      const hints = sitemapHintsForStatus(k?.status);
      addEntry(`/produsent/${slug}`, hints.changefreq, hints.priority, lastmod, ownerNoEnglish.has(a.id));
      emittedProducerSlugs.add(slug);
    }
    console.log(`[sitemap] producer-entry filtering: ${skippedCount}/${agents.length} excluded by WO-17 gate`);

    // dev-request 2026-10-06-rfb-sitemap-rollesperre-bm-event-og-paraply-canonical
    // (Skive B): umbrella pages (market networks, lokallag, venues, orgs) are
    // self-canonical now, so the indexable ones are listed too. ONE batch
    // query (never one SELECT per umbrella) with the route's gates (active,
    // vetted, publicly listable) and the same "not empty" predicate the page
    // uses for its noindex. lastmod/priority/changefreq as for producers; a slug already emitted
    // (a producer with the same slug wins the route's lookup scan) is skipped.
    // A failed query lists no umbrellas (sitemap stays a subset of 200 pages).
    const umbrellas = indexableUmbrellas(getDb()) || [];
    let umbrellaCount = 0;
    for (const u of umbrellas) {
      const slug = slugify(u.name);
      if (!slug || slug.length < 2) continue;
      if (SITEMAP_EXCLUDED_PRODUCER_SLUGS.has(slug) || emittedProducerSlugs.has(slug)) continue;
      // S2c-2 (main): the owner's visibility choices apply to umbrella entries too.
      if (ownerNoSearch.has(u.id)) continue;
      emittedProducerSlugs.add(slug);
      const uk = knowledgeByAgent.get(u.id);
      const updatedAt = parseIsoOrSqlite(uk?.updatedAt);
      const hints = sitemapHintsForStatus(uk?.status);
      addEntry(`/produsent/${slug}`, hints.changefreq, hints.priority, updatedAt ? lastmodForDate(updatedAt) : today, ownerNoEnglish.has(u.id));
      umbrellaCount++;
    }
    console.log(`[sitemap] umbrella entries: ${umbrellaCount}/${umbrellas.length} indexable umbrellas listed`);

    xml += "\n</urlset>";
    return xml;
  }
}

router.get("/sitemap.xml", (_req: Request, res: Response) => {
  const startedAt = Date.now();
  try {
    const xml = getSitemapXml();
    res.header("Content-Type", "application/xml");
    res.header("Cache-Control", `public, max-age=${Math.floor(resolveSitemapCacheTtlMs() / 1000)}`);
    res.send(xml);
    logSlowSitemap("rfb", startedAt);
  } catch (err) {
    console.error("Sitemap error:", err);
    res.status(500).send("Error generating sitemap");
    logSlowSitemap("rfb", startedAt);
  }
});

// ─── GET /<INDEXNOW_KEY>.txt — IndexNow key file ─────────────
// dev-request 2026-07-04-sokemotor-indeksering-og-lenker slice 1.
// Literal path (not a :param wildcard) so any other *.txt request
// (llms.txt, llms-full.txt, a future unrelated .txt route) simply
// doesn't match this route and falls through unaffected — no explicit
// next()-passthrough logic needed. Still added to the /:city catch-all's
// reserved-slug list below out of caution.
router.get(`/${INDEXNOW_KEY}.txt`, (_req: Request, res: Response) => {
  res.header("Content-Type", "text/plain; charset=utf-8");
  res.send(INDEXNOW_KEY);
});

// ─── GET /robots.txt ────────────────────────────────────────

// Shared per-group disallows. GSC 2026-07: Googlebot burned crawl budget on
// /samtale/<uuid> (noindex chat logs, unbounded), /eier/ (private owner
// portal), /ut/ (outbound redirect tracker — showed up as "page with
// redirect") and auth-gated /admin/. These must be repeated inside EVERY
// user-agent group: a crawler that matches a specific group (e.g. Googlebot)
// ignores the rules under "User-agent: *" entirely.
// /sok is deliberately NOT listed — its pages carry a noindex meta tag,
// which the crawler can only see if it is allowed to fetch the page.
// S-A4 (dev-request 2026-09-09-epost-eksponering-skjerming-mot-masseinnhosting):
// the e-mail trap path (services/email-reveal-trap.ts) is disallowed in every
// group, also the two blocked outright, so a rule-following robot never
// fetches it.
const ROBOTS_DISALLOWS = `Disallow: /samtale/
Disallow: /eier/
Disallow: /magic-link-verify
Disallow: /admin/
Disallow: /ut/
${EMAIL_TRAP_ROBOTS_DISALLOW}`;

router.get("/robots.txt", (_req: Request, res: Response) => {
  res.header("Content-Type", "text/plain; charset=utf-8");
  // Explicit AI bot allow-list + Content Signals (Cloudflare spec).
  // We WANT AI agents to discover, search, and cite our data — that is the
  // entire point of an A2A marketplace. We do NOT want our content used
  // for training large language models without compensation, so ai-train=no.
  res.send(`# Lokal / rettfrabonden.com — robots.txt
# A2A marketplace for local food in Norway.
# AI agents are explicitly welcome to discover, read, and cite our data.

User-agent: *
Allow: /
${ROBOTS_DISALLOWS}
Content-Signal: search=yes, ai-input=yes, ai-train=no

# ─── AI / agent crawlers (explicit allow) ───────────────────
User-agent: GPTBot
Allow: /
${ROBOTS_DISALLOWS}
Content-Signal: search=yes, ai-input=yes, ai-train=no

User-agent: OAI-SearchBot
Allow: /
${ROBOTS_DISALLOWS}
Content-Signal: search=yes, ai-input=yes, ai-train=no

User-agent: ChatGPT-User
Allow: /
${ROBOTS_DISALLOWS}
Content-Signal: search=yes, ai-input=yes, ai-train=no

User-agent: ClaudeBot
Allow: /
${ROBOTS_DISALLOWS}
Content-Signal: search=yes, ai-input=yes, ai-train=no

User-agent: Claude-Web
Allow: /
${ROBOTS_DISALLOWS}
Content-Signal: search=yes, ai-input=yes, ai-train=no

User-agent: Claude-SearchBot
Allow: /
${ROBOTS_DISALLOWS}
Content-Signal: search=yes, ai-input=yes, ai-train=no

User-agent: anthropic-ai
Allow: /
${ROBOTS_DISALLOWS}
Content-Signal: search=yes, ai-input=yes, ai-train=no

User-agent: PerplexityBot
Allow: /
${ROBOTS_DISALLOWS}
Content-Signal: search=yes, ai-input=yes, ai-train=no

User-agent: Perplexity-User
Allow: /
${ROBOTS_DISALLOWS}
Content-Signal: search=yes, ai-input=yes, ai-train=no

User-agent: Google-Extended
Allow: /
${ROBOTS_DISALLOWS}
Content-Signal: search=yes, ai-input=yes, ai-train=no

User-agent: Googlebot
Allow: /
${ROBOTS_DISALLOWS}

User-agent: Bingbot
Allow: /
${ROBOTS_DISALLOWS}

User-agent: Applebot
Allow: /
${ROBOTS_DISALLOWS}

User-agent: Applebot-Extended
Allow: /
${ROBOTS_DISALLOWS}
Content-Signal: search=yes, ai-input=yes, ai-train=no

User-agent: Amazonbot
Allow: /
${ROBOTS_DISALLOWS}

User-agent: Bytespider
Allow: /
${ROBOTS_DISALLOWS}
Content-Signal: search=yes, ai-input=yes, ai-train=no

User-agent: CCBot
Disallow: /
${EMAIL_TRAP_ROBOTS_DISALLOW}

User-agent: FacebookBot
Allow: /
${ROBOTS_DISALLOWS}

User-agent: meta-externalagent
Allow: /
${ROBOTS_DISALLOWS}
Content-Signal: search=yes, ai-input=yes, ai-train=no

User-agent: Diffbot
Allow: /
${ROBOTS_DISALLOWS}

User-agent: cohere-ai
Allow: /
${ROBOTS_DISALLOWS}
Content-Signal: search=yes, ai-input=yes, ai-train=no

User-agent: NotHumanSearch
Allow: /
${ROBOTS_DISALLOWS}
Content-Signal: search=yes, ai-input=yes, ai-train=no

User-agent: DuckDuckBot
Allow: /
${ROBOTS_DISALLOWS}

User-agent: Omgilibot
Disallow: /
${EMAIL_TRAP_ROBOTS_DISALLOW}

Sitemap: ${BASE_URL}/sitemap.xml

# ─── AI discovery endpoints ──────────────────────────────────
# LLM-friendly overview:    ${BASE_URL}/llms.txt
# Full producer data:       ${BASE_URL}/llms-full.txt
# A2A Agent Card:           ${BASE_URL}/.well-known/agent-card.json
# MCP Server Card:          ${BASE_URL}/.well-known/mcp/server-card.json
# MCP Manifest:             ${BASE_URL}/.well-known/mcp
# Agent Discovery:          ${BASE_URL}/.well-known/agents.txt
# OpenAPI Spec:             ${BASE_URL}/openapi.json
`);
});

// ─── /kontakt — public contact form (RFB / rettfrabonden.com) ───
// Also the page with every fact ehandelsloven § 8 / foretaksregisterloven
// § 7-2 ask for (company name, form, head office, address, register + org.nr.,
// VAT status, e-mail) — rendered from COMPANY_INFO via company-legal.ts.
const CONTACT_COMPANY_CSS = `
  .co-sec h2 { font-size: 1.15rem; margin-bottom: 12px; }
  .co-facts { display: grid; grid-template-columns: max-content 1fr; gap: 6px 18px; font-size: 0.92rem; margin: 0; }
  .co-facts dt { font-weight: 600; color: var(--g700, #374151); }
  .co-facts dd { margin: 0; }
  @media (max-width: 480px) { .co-facts { grid-template-columns: 1fr; gap: 2px; } .co-facts dd { margin-bottom: 8px; } }
`;

router.get("/kontakt", (req: Request, res: Response) => {
  const lang = req.lang;
  const en = lang === "en";
  const brand = getConfig().display_name;
  const title = en ? `Contact us — ${brand}` : `Kontakt oss — ${brand}`;
  const desc = en
    ? `Get in touch with the ${brand} team. We typically reply within a business day.`
    : "Ta kontakt med oss. Vi svarer normalt innen én virkedag.";

  const content = `
<section class="om-hero">
  <h1>${en ? "Contact us" : "Kontakt oss"}</h1>
  <p>${en ? `Questions, feedback or partnership inquiries — we&apos;d love to hear from you.` : "Spørsmål, tilbakemeldinger eller henvendelser om samarbeid — vi hører gjerne fra deg."}</p>
</section>

<section class="om-sec" style="max-width:640px;margin:0 auto;padding:32px 24px 64px">
  <form id="contact-form" novalidate>
    <input type="text" name="_honey" value="" style="display:none;position:absolute;left:-9999px" tabindex="-1" autocomplete="off" aria-hidden="true">
    <input type="hidden" name="platform" value="rfb">

    <div style="margin-bottom:20px">
      <label for="cf-name" style="display:block;font-weight:600;margin-bottom:6px">${en ? "Name" : "Navn"} *</label>
      <input type="text" id="cf-name" name="name" required maxlength="100" autocomplete="name" style="width:100%;padding:10px 12px;border:1px solid #d1d5db;border-radius:8px;font-size:1rem;box-sizing:border-box">
    </div>

    <div style="margin-bottom:20px">
      <label for="cf-email" style="display:block;font-weight:600;margin-bottom:6px">${en ? "Email" : "E-post"} *</label>
      <input type="email" id="cf-email" name="email" required maxlength="254" autocomplete="email" style="width:100%;padding:10px 12px;border:1px solid #d1d5db;border-radius:8px;font-size:1rem;box-sizing:border-box">
    </div>

    <div style="margin-bottom:20px">
      <label for="cf-subject" style="display:block;font-weight:600;margin-bottom:6px">${en ? "Subject" : "Emne"}</label>
      <input type="text" id="cf-subject" name="subject" maxlength="200" style="width:100%;padding:10px 12px;border:1px solid #d1d5db;border-radius:8px;font-size:1rem;box-sizing:border-box">
    </div>

    <div style="margin-bottom:20px">
      <label for="cf-message" style="display:block;font-weight:600;margin-bottom:6px">${en ? "Message" : "Melding"} *</label>
      <textarea id="cf-message" name="message" required maxlength="2000" rows="5" style="width:100%;padding:10px 12px;border:1px solid #d1d5db;border-radius:8px;font-size:1rem;box-sizing:border-box;resize:vertical"></textarea>
    </div>

    <p style="font-size:.82rem;color:#6b7280;margin-bottom:20px">${en ? "Your message is stored for handling your enquiry and is read only by us." : "Meldingen lagres for behandling av forespørselen din. Leses kun av oss."}</p>

    <div class="cf-turnstile" data-sitekey="0x4AAAAAADr56qDaUM0XWoTF" data-theme="light" style="margin-bottom:20px"></div>
    <script src="https://challenges.cloudflare.com/turnstile/v0/api.js" async defer></script>

    <button type="submit" style="background:var(--green-700,#15803d);color:#fff;padding:12px 28px;border:none;border-radius:8px;font-size:1rem;font-weight:600;cursor:pointer;display:inline-flex;align-items:center;gap:8px">${en ? "Send message" : "Send melding"}</button>
  </form>
</section>

<section class="om-sec co-sec" id="selskap" style="max-width:640px;margin:0 auto;padding:0 24px 64px">
  <h2>${en ? "Company information" : "Selskapsinformasjon"}</h2>
  ${companyContactBlockHtml(toSiteLang(lang), { siteEmail: `kontakt@${getConfig().domain}`, className: "co-facts" })}
</section>

<script>
(function(){
  var form = document.getElementById('contact-form');
  if(!form) return;
  form.addEventListener('submit', async function(e){
    e.preventDefault();
    var gap = form.querySelector(':invalid');
    if(gap){ // the browser says what is missing, in the reader's own language, and the top bar does not cover it
      gap.scrollIntoView({ block: 'center', behavior: 'instant' });
      form.reportValidity();
      return;
    }
    var btn = form.querySelector('button[type=submit]');
    btn.disabled = true;
    btn.textContent = '${en ? "Sending…" : "Sender…"}';
    var data = Object.fromEntries(new FormData(form));
    var token = (document.querySelector('[name=cf-turnstile-response]') || {}).value || '';
    try {
      var res = await fetch('/api/contact', {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify(Object.assign({}, data, {cfTurnstileResponse: token}))
      });
      var json = await res.json();
      if(json.success){
        form.innerHTML = '<p style="color:var(--green-700,#15803d);font-size:1.1rem;font-weight:600;padding:24px 0">&#10003; ${en ? "Thank you! We&apos;ll reply as soon as possible." : "Takk! Vi svarer så snart vi kan."}</p>';
        // The form is taller than its answer: on a phone the answer would be above what one sees.
        var said = form.firstElementChild;
        said.tabIndex = -1;
        said.style.outline = 'none';
        said.focus({ preventScroll: true });
        form.scrollIntoView({ block: 'center' });
      } else {
        btn.disabled = false;
        btn.textContent = '${en ? "Send message" : "Send melding"}';
        if(window.turnstile) try { window.turnstile.reset(); } catch(x) { /* its answer counts once only */ }
        alert('${en ? "Something went wrong. Please try again." : "Noe gikk galt. Prøv igjen."}');
      }
    } catch(err) {
      btn.disabled = false;
      btn.textContent = '${en ? "Send message" : "Send melding"}';
      alert('${en ? "Something went wrong. Please try again." : "Noe gikk galt. Prøv igjen."}');
    }
  });
})();
</script>`;

  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.send(
    shell(title, desc, content, {
      canonical: `${BASE_URL}/kontakt`,
      pathForAlternate: "/kontakt",
      lang,
      extraCss: CONTACT_COMPANY_CSS,
    }),
  );
});

export default router;
