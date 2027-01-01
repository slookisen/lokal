// ─── «Mine valg» — the owner feature registry ────────────────────────────────
// dev-request 2026-10-22-rfb-mine-valg-eierbrytere, slice S2a. One typed entry
// per owner choice in «Vedlegg A — katalog v1» (49 entries, same groups and
// order). Everything an owner can notice (visibility, outbound mail, automatic
// writes, duties) gets an entry here; the lookup (./resolve.ts) and the owner
// API (routes/owner-features.ts) read only this list.
//
// Binding default rules (spec «Prinsipper for standardvalg»):
//   1. a duty for the owner is OFF until the owner turns it on;
//   2. what keeps today's visibility is ON;
//   3. sharing / marketing mention is OFF until the owner says yes (consent);
//   5. notices that belong to a duty are LOCKED ON while the duty applies;
//   6. new functions arrive OFF, and a changed default never changes an
//      explicit owner choice (only explicit choices are stored);
//   7. unclaimed profiles follow the `unclaimed` default (null = «Gjelder ikke»).
//
// Status in S2a: `live` only for orders.enabled (adapter ↔
// agents.order_notifications_opt_in), orders.reminder + notify.order_email
// (locked on while orders.enabled is on) and the two guarantees. Every other
// entry is `coming_soon`; the slice that builds its enforcement flips it.
// S2e (side v2, «Én bryter, ett sted»): the /eier «Bestillinger» and pause
// cards move into «Mine valg», so visibility.profile (the owner pause),
// orders.email (the confirmed order address) and comms.news (the first-login
// consent, shown in its row) are `live` too. A `coming_soon` entry is shown
// only in the page's «Planlagt» box, with no value. An entry with a liveFlag
// (auto.updates) is `coming_soon` at run time while its flag is off
// (ownerFeatureStatus).

import { readOrderNotificationsOptIn, writeOrderNotificationsOptIn, readOrderNotificationEmailOverride } from "../services/order-opt-in";
import { readOwnerProfileVisible, writeOwnerProfileVisible } from "../services/owner-pause-store";
import { GARDSSALG_BOOKING_ENABLED_ADAPTER, GARDSSALG_NOTIFY_ADDRESS_ADAPTER, GARDSSALG_PROFILE_VISIBLE_ADAPTER } from "./gardssalg-adapters";
import { PRODUCT_WEEKLY_SYNC_ADAPTER, PRODUCT_WEEKLY_SYNC_FLAG } from "./product-weekly-sync";
import { WEBSHOP_LINK_ADAPTER, WEBSHOP_LINK_FLAG } from "../services/webshop-link";
import { OWNER_DAILY_CAP_DRAFT_TEXTS } from "./order-texts";
import type { ForProdusenterAnchor } from "../routes/rfb-for-produsenter-anchors";
import type { ForProdusenterFacts } from "./today-facts";
import { OWNER_MONTHLY_REPORT_SEND_FLAG, isOwnerMonthlyReportSendEnabled, reportTodayOn } from "../services/owner-report-flag";

export const OWNER_FEATURE_KEYS = [
  // Hvem kan finne deg
  "visibility.profile",
  "visibility.ai_assistants",
  "visibility.search_engines",
  "visibility.shopping_feeds",
  "visibility.english",
  "visibility.leaderboard",
  // Kontaktinformasjon
  "contact.phone",
  "contact.email_mode",
  "contact.address",
  // Produkter og priser
  "products.import",
  "products.weekly_sync",
  "products.show_prices",
  "products.stock_check",
  // Bestillinger
  "orders.enabled",
  "orders.webshop",
  "orders.email",
  "orders.pause",
  "orders.pickup_times",
  "orders.buyer_ai",
  "orders.messages",
  "orders.auto_close",
  "orders.reminder",
  "orders.gardssalg",
  "orders.daily_cap",
  "orders.min_value",
  "orders.lead_time",
  "orders.delivery",
  "orders.auto_confirm",
  // Betaling
  "payments.prepay",
  "payments.pay_at_pickup",
  // Varsler til deg
  "notify.order_email",
  "notify.order_sms",
  "notify.report",
  "notify.milestones",
  "notify.changes",
  // Hjelp med å holde profilen oppdatert
  "auto.guarantee",
  "auto.updates",
  "auto.debio",
  "auto.categories",
  "auto.affiliations",
  "auto.photos",
  // Statistikk og offentlige tall
  "stats.public_counts",
  "stats.public_search_terms",
  "stats.public_trust",
  "stats.share_partner",
  // Kontakt fra Rett fra Bonden
  "comms.unsubscribe",
  "comms.news",
  "comms.beta",
  "comms.featured",
  // Koblinger
  "connect.own_ai",
] as const;

/**
 * Opplevagent gårdssalg (drink producers), dev-request 2026-10-22-opplevagent-
 * mine-valg-gardssalg «Vedlegg A — katalog for gårdssalg» (34 entries, same
 * groups and order). Keys shared with RFB keep the RFB name; the entry itself
 * is the gårdssalg one (own texts, defaults, adapters and surfaces).
 */
export const GARDSSALG_OWNER_FEATURE_KEYS = [
  // Hvem kan finne deg
  "visibility.profile",
  "visibility.ai_assistants",
  "visibility.search_engines",
  "visibility.english",
  "visibility.exact_location",
  // Kontaktinformasjon
  "contact.phone",
  "contact.email_mode",
  "contact.address",
  "contact.address_edit",
  "contact.booking_email",
  // Besøk og booking
  "booking.enabled",
  "booking.pause",
  "booking.ai_booking",
  "booking.within_hours",
  "booking.reminder",
  "booking.attendance",
  "visit.tasting",
  "booking.expiry",
  "booking.lead_time",
  "booking.party_size",
  // Innhold og oppdatering
  "content.guarantee",
  "content.auto_updates",
  "content.photos",
  // Varsler til deg
  "notify.booking_email",
  "notify.booking_sms",
  "notify.report",
  "notify.milestones",
  "notify.changes",
  // Statistikk og offentlige tall
  "stats.public_counts",
  "stats.share_partner",
  // Kontakt fra Opplevagent
  "comms.unsubscribe",
  "comms.news",
  "comms.beta",
  "comms.featured",
  "tools.badge",
] as const;

export type RfbOwnerFeatureKey = (typeof OWNER_FEATURE_KEYS)[number];
export type GardssalgOwnerFeatureKey = (typeof GARDSSALG_OWNER_FEATURE_KEYS)[number];
export type OwnerFeatureKey = RfbOwnerFeatureKey | GardssalgOwnerFeatureKey;

export type OwnerFeatureGroup =
  | "visibility" | "contact" | "products" | "orders" | "payments"
  | "notify" | "auto" | "stats" | "comms" | "connect"
  | "booking" | "content";

export type OwnerFeatureType = "switch" | "choice" | "number" | "date" | "email" | "action" | "guarantee" | "locked";
export type OwnerFeatureStatus = "live" | "beta" | "coming_soon";
export type OwnerFeatureVertical = "rfb" | "gardssalg";
export type OwnerFeatureValue = boolean | string | number | null;

export interface LocalizedText {
  no: string;
  en: string;
}

/**
 * Non-key requirements. verifiedOwner = customerRuleSql (claimed_at OR a
 * verified agent_claims row); isVerifiedBadge = agents.is_verified = 1 (the
 * strict real-order gate). stripeActive / drinkProducer are not wired in S2a
 * and evaluate as unmet — only coming_soon entries use them.
 * Gårdssalg (O1a): the subject loader (gardssalg-adapters.ts) fills these per
 * row — bookingRequestEmail = the row has an address booking requests can be
 * sent to (hasBookingRequestEmail, the admin lever's rule);
 * noBookingAdminBrake = Opplevagent has not stopped booking for the row;
 * visibilityOwnerControlled = the row is visible or on the owner's own pause
 * (not «fjern», not an admin quality hide).
 * T10 (RFB): orderGateReady = isEligibleForRealOrder() would be true with
 * orders on (cart-service orderReadiness) — an `enableRequires` of
 * orders.enabled, so it only stops switching orders ON.
 * «Kjøp i nettbutikken» skive 2 (dev-request 2026-11-21-rfb-kjop-i-
 * nettbutikken-for-produsenter-med-egen-butikk, S1 = A: two switches, only
 * one on): ordersOff = orders.enabled resolves off and webshopOff =
 * orders.webshop resolves off — each an `enableRequires` of the other, so
 * they only stop switching ON; hasWebshopLinks = at least one confirmed
 * product passes the link rule (services/webshop-link.ts);
 * autoConfirmReady = the buyer can be sent the confirmation
 * (ORDER_BUYER_RECEIPTS_ENABLED); an `enableRequires` of orders.auto_confirm.
 * webshopPilot = the owner-feature tier `webshop_link` lets the subject in
 * (default `pilot`: OWNER_FEATURES_ALLOWED_SUBJECTS; a `requires` of
 * orders.webshop, so off the list a stored choice has no effect).
 */
export type OwnerFeatureCondition =
  | "verifiedOwner" | "isVerifiedBadge" | "stripeActive" | "drinkProducer"
  | "bookingRequestEmail" | "noBookingAdminBrake" | "visibilityOwnerControlled"
  | "orderGateReady"
  | "autoConfirmReady"
  | "ordersOff" | "webshopOff" | "hasWebshopLinks" | "webshopPilot";
export type OwnerFeatureRequirement = OwnerFeatureKey | OwnerFeatureCondition;

/**
 * Surfaces an entry affects («Testkrav og utrulling»): the CI matrix and the
 * prod switch probe are generated from this list. listing_html = list pages
 * that carry a profile's fields (front-page cards, city/fylke JSON-LD).
 * owner_portal = something shown to the owner in the /eier portal (B2: the
 * stock-check banner).
 * webshop_link = the shared «Kjøp i nettbutikken» decision every later
 * buyer-facing surface reads (services/webshop-link.ts webshopLinkActiveFor);
 * slices 3–5 add their own surfaces with their matrix cases.
 */
export type OwnerFeatureSurface =
  | "profile_html" | "json_ld" | "listing_html" | "mcp_search" | "mcp_info" | "rest_card" | "vcard"
  | "acp_feed" | "sitemap" | "llms" | "a2a" | "leaderboard" | "order_gate"
  | "booking_gate"
  | "owner_portal"
  | "webshop_link"
  | `email:${string}` | `job:${string}`;

/** Who an owner write is for (resolve.ts setOwnerFeatureValue's actor), passed on to an adapter's write. */
export interface OwnerFeatureWriteActor {
  actor: "owner" | "admin" | "cs" | "system";
  detail?: string | null;
}

/**
 * Storage adapter: the entry lives in an existing column instead of
 * owner_feature_settings. The column stays the source of truth.
 */
export interface OwnerFeatureStorageAdapter {
  /** Human-readable target, e.g. "agents.order_notifications_opt_in". */
  column: string;
  /** Current value; null = the subject row does not exist. */
  read(db: any, subjectId: string): OwnerFeatureValue;
  /**
   * Returns true when written, false when no row was written, or
   * { blocked } when the column's own gate refused the value (gårdssalg
   * booking_live: an admin brake set after the resolver checked — answered
   * as a 409 like any other block).
   */
  write(db: any, subjectId: string, value: OwnerFeatureValue, actor?: OwnerFeatureWriteActor): boolean | { blocked: LocalizedText };
}

export interface OwnerFeatureEntry {
  key: string;
  group: OwnerFeatureGroup;
  label: LocalizedText;
  description: LocalizedText;
  type: OwnerFeatureType;
  /**
   * `choice` only. A `hidden` option stays in the catalog but is never
   * offered (page, portal, owner API) and cannot be stored
   * (validateOwnerFeatureValue) — auto.updates «Foreslå til meg» until a
   * suggestion page exists.
   */
  options?: Array<{ value: string; label: LocalizedText; hidden?: boolean }>;
  /** `number` only. */
  min?: number;
  max?: number;
  /** `number`/`date`/`email`: null is an allowed value («Ingen» / profile default). */
  nullable?: boolean;
  /** Per segment. null = «Gjelder ikke» for that segment. */
  default: { owner: OwnerFeatureValue; unclaimed: OwnerFeatureValue };
  /** All must hold before the entry can take a non-off value. */
  requires: OwnerFeatureRequirement[];
  /**
   * Conditions checked only when the owner switches the entry ON (a stored
   * on value is still shown as on). Gårdssalg booking.enabled: the admin
   * brake and the booking-request address — the same gate the portal and
   * the admin lever use, so an attempt is refused (409) with its reason.
   */
  enableRequires?: OwnerFeatureCondition[];
  /** `locked` type: locked ON while this key is on, otherwise off. */
  lockedWhen?: OwnerFeatureKey;
  /** Locked ON unless this key is on; when it is on, the owner chooses. */
  lockOnUnless?: OwnerFeatureKey;
  /** Global emergency brake: env name; "1"/"true" forces the entry off for everyone. */
  killSwitch?: string;
  status: OwnerFeatureStatus;
  /**
   * What the platform does TODAY for a planned choice, shown as «I dag:» under
   * its row in «Planlagt» (page + owner API `today`). Computed from the facts
   * the platform has now; NEVER the choice's default value. Only allowed on
   * `coming_soon` entries (registry-governance rule).
   */
  today?: (facts: ForProdusenterFacts) => LocalizedText;
  /**
   * Env flag a `live` entry needs: while it is not "1"/"true" the entry
   * behaves exactly as `coming_soon` at run time (resolver, «Mine valg»,
   * owner API, «Gi meg beskjed», /for-produsenter) — ownerFeatureStatus().
   * The CI matrix, the governance rules and the switch probe read `status`
   * (the probe FAILs the row with the flag off, SWITCH_PROBE_FLAG_DEPENDENCIES).
   */
  liveFlag?: string;
  /**
   * With a liveFlag: what the entry was before it went live (default,
   * options, since), used while the flag is off so the resolver and the
   * owner API answer exactly as before (ownerFeatureEntryForEnv).
   */
  whileFlagOff?: Partial<Pick<OwnerFeatureEntry,
    "default" | "options" | "since" | "description" | "requires" | "min" | "max" | "nullable" | "today" | "nullLabel" | "suggestions" | "confirmOn" | "enableRequires">>;
  /**
   * T17: a second env flag a `live` entry needs. liveFlag alone is not
   * enough: with either flag off the entry is coming_soon (whileFlagOff).
   */
  liveFlagAlso?: string | readonly string[];
  /**
   * T17: a stored row counts only when it was written on this date (UTC,
   * YYYY-MM-DD) or later AND its value is valid for the entry; otherwise the
   * default applies, also under an admin lock. For an entry that had another
   * range or default before it went live: an old value can never take effect
   * without the owner seeing it.
   */
  storedFrom?: string;
  /** `number` only: the text for null («Ingen egen grense»); unset = «Ingen». */
  nullLabel?: LocalizedText;
  /** `number` only: values offered with the field (any value in min–max is allowed). */
  suggestions?: readonly number[];
  /**
   * The flag whileFlagOff follows, for an entry that is live either way but
   * whose text depends on another entry's flag (auto.guarantee follows
   * OWNER_AUTO_UPDATES_ENABLED). Unset = liveFlag.
   */
  whileFlagOffFlag?: string;
  /** Sharing / marketing mention — off until the owner says yes. */
  consent: boolean;
  /** Triggers e-mail or other outbound contact (L4 / outreach rules apply). */
  outward: boolean;
  confirmOn?: LocalizedText;
  confirmOff?: LocalizedText;
  /** Shown under «Flere valg». */
  advanced: boolean;
  verticals: OwnerFeatureVertical[];
  /** Date the entry was registered / went live (drives the «Nytt» badge). */
  since: string;
  /** The dev-request that owns the function. */
  devRequest: string;
  surfaces: OwnerFeatureSurface[];
  storage?: OwnerFeatureStorageAdapter;
  /**
   * S2e: the value is changed only through a confirmation link mailed to the
   * new value (orders.email, S1b punkt 7) — never by a direct owner write.
   * The resolver reports it as not directly changeable (block
   * `confirm_by_email`); the page offers the confirmation form instead.
   */
  confirmByEmail?: boolean;
  /**
   * F2c-1 (A2A dev-request 2026-10-22-rfb-for-produsenter-faq-side, AC6):
   * the /for-produsenter section that explains this choice. The RFB «Mine
   * valg» row links «Les mer» there while FOR_PRODUSENTER_PAGE_ENABLED is on.
   * Required on every RFB entry with consent or confirmOn/confirmOff
   * (owner-features/faq-anchor.test.ts).
   */
  faqAnchor?: ForProdusenterAnchor;
  /**
   * F2c-2 (same dev-request, AC5): a short explanation for sellers, shown in
   * the «Mine valg» demo on /for-produsenter (FOR_PRODUSENTER_DEMO_ENABLED)
   * instead of `description`. Visible text on that page needs Daniel's
   * approval, so it is set only with approved wording; unset = the demo
   * shows `description` (the text the owner page already shows).
   */
  sellerFaq?: LocalizedText;
  /**
   * S5-4: the value a recipient's one-click unsubscribe link sets
   * (notify.report → "off", /rapport-avmeld/:token; S5-5: notify.milestones
   * → false, /milepael-avmeld/:token; S5-6: notify.changes → false,
   * /endring-avmeld/:token). RFB only. Written only through
   * setOwnerFeatureValue with `{ recipientOptOut: true }`, which accepts
   * exactly this value and nothing else, and is allowed even while the entry
   * is coming_soon. A stored value equal to it is honoured while coming_soon
   * (the resolver otherwise answers the default), so an unsubscribe is never
   * ignored. Must be a visible option (`choice`) or false (`switch`).
   */
  recipientOptOut?: OwnerFeatureValue;
}

export const OWNER_FEATURE_GROUPS: Array<{ key: OwnerFeatureGroup; label: LocalizedText }> = [
  { key: "visibility", label: { no: "Hvem kan finne deg", en: "Who can find you" } },
  { key: "contact", label: { no: "Kontaktinformasjon", en: "Contact information" } },
  { key: "products", label: { no: "Produkter og priser", en: "Products and prices" } },
  { key: "orders", label: { no: "Bestillinger", en: "Orders" } },
  { key: "payments", label: { no: "Betaling", en: "Payment" } },
  { key: "auto", label: { no: "Hjelp med å holde profilen oppdatert", en: "Help keeping your profile up to date" } },
  { key: "stats", label: { no: "Statistikk og offentlige tall", en: "Statistics and public numbers" } },
  { key: "connect", label: { no: "Koblinger", en: "Connections" } },
  // T7 (punkt 1): notifications, then «Kontakt fra Rett fra Bonden» as the
  // last group — the «Nyheter og tips» question stands at its top.
  { key: "notify", label: { no: "Varsler til deg", en: "Notifications to you" } },
  { key: "comms", label: { no: "Kontakt fra Rett fra Bonden", en: "Contact from Rett fra Bonden" } },
];

const DR = "2026-10-22-rfb-mine-valg-eierbrytere";
const SINCE = "2026-10-27";
const RFB: OwnerFeatureVertical[] = ["rfb"];

/** Every liveFlagAlso flag is on (true when the entry has none). */
function alsoFlagsOn(e: OwnerFeatureEntry, env: NodeJS.ProcessEnv): boolean {
  return ([] as string[]).concat(e.liveFlagAlso ?? []).every((name) => envFlagOn(env, name));
}

/** getSupplyGraphStaleDays(), loaded lazily (no import cycle). */
function supplyGraphStaleDays(): number {
  return (require("../services/supply-graph") as typeof import("../services/supply-graph")).getSupplyGraphStaleDays();
}

/**
 * auto.updates' liveFlag (dev-request 2026-11-01-rfb-hold-profilen-oppdatert):
 * the owner refresh, the owner-portal card and the choice itself. Default off.
 */
export const OWNER_AUTO_UPDATES_FLAG = "OWNER_AUTO_UPDATES_ENABLED";

/** OWNER_AUTO_UPDATES_ENABLED is on ("1" or "true"). */
export function ownerAutoUpdatesEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return envFlagOn(env, OWNER_AUTO_UPDATES_FLAG);
}

function envFlagOn(env: NodeJS.ProcessEnv, name: string): boolean {
  const v = env[name];
  return v === "1" || v === "true";
}

/** Shared fields every entry gets unless it says otherwise. */
function entry(
  e: Omit<OwnerFeatureEntry, "requires" | "status" | "consent" | "outward" | "advanced" | "verticals" | "since" | "devRequest"> &
    Partial<Pick<OwnerFeatureEntry, "requires" | "status" | "consent" | "outward" | "advanced" | "verticals" | "since" | "devRequest">>,
): OwnerFeatureEntry {
  return {
    requires: [],
    status: "coming_soon",
    consent: false,
    outward: false,
    advanced: false,
    verticals: RFB,
    since: SINCE,
    devRequest: DR,
    ...e,
  };
}

const t = (no: string, en: string): LocalizedText => ({ no, en });

const ORDERS_ENABLED_ADAPTER: OwnerFeatureStorageAdapter = {
  column: "agents.order_notifications_opt_in",
  read: (db, subjectId) => readOrderNotificationsOptIn(db, subjectId),
  write: (db, subjectId, value) => writeOrderNotificationsOptIn(db, subjectId, value === true),
};

/**
 * S2c-2: «Profilen er synlig» is the owner pause (S1b punkt 6) — one truth,
 * the owner_profile_pause row (services/owner-pause-store.ts).
 */
const PROFILE_VISIBLE_ADAPTER: OwnerFeatureStorageAdapter = {
  column: "owner_profile_pause",
  read: (db, subjectId) => readOwnerProfileVisible(db, subjectId),
  write: (db, subjectId, value) => writeOwnerProfileVisible(db, subjectId, value === true),
};

/**
 * S2e: orders.email reads the confirmed order address
 * (agents.order_notification_email; null = the profile e-mail). It is only
 * ever written by the confirmation flow in routes/owner-portal.ts
 * (confirmOwnerOrderEmailChange), so the adapter's write refuses.
 */
const ORDER_EMAIL_ADAPTER: OwnerFeatureStorageAdapter = {
  column: "agents.order_notification_email",
  read: (db, subjectId) => readOrderNotificationEmailOverride(db, subjectId),
  write: () => false,
};

/** Public profile, structured data and AI read surfaces of a profile field. */
const PROFILE_FIELD_SURFACES: OwnerFeatureSurface[] = ["profile_html", "json_ld", "listing_html", "mcp_search", "mcp_info", "rest_card", "vcard", "a2a"];

export const OWNER_FEATURE_REGISTRY: OwnerFeatureEntry[] = [
  // ── Hvem kan finne deg ──────────────────────────────────────────────────
  entry({
    key: "visibility.profile", group: "visibility", type: "switch",
    faqAnchor: "personvern",
    label: t("Profilen er synlig", "Profile is visible"),
    description: t(
      "Når denne er av, er profilen borte fra søk, lister, AI-assistenter, feeder og kart. Profilsiden viser «Midlertidig pause».",
      "When off, the profile is removed from search, lists, AI assistants, feeds and maps. The profile page shows “Temporarily paused”.",
    ),
    default: { owner: true, unclaimed: true },
    confirmOff: t("Profilen blir borte fra søk og AI-assistenter til du slår den på igjen.", "Your profile disappears from search and AI assistants until you switch it back on."),
    // S2c-2: + listing_html (front page / city pages), a2a (agent/info, A2A
    // search) and leaderboard — the shared predicate removes it there too.
    surfaces: ["profile_html", "json_ld", "listing_html", "mcp_search", "mcp_info", "rest_card", "vcard", "acp_feed", "sitemap", "llms", "a2a", "leaderboard"],
    storage: PROFILE_VISIBLE_ADAPTER,
    // S2e: the /eier pause card moved here («Én bryter, ett sted»).
    status: "live",
    since: "2026-10-28",
  }),
  entry({
    key: "visibility.ai_assistants", group: "visibility", type: "switch",
    faqAnchor: "synlighet",
    label: t("Synlig for AI-assistenter", "Visible to AI assistants"),
    description: t("AI-assistenter som ChatGPT og Claude kan finne og anbefale deg.", "AI assistants such as ChatGPT and Claude can find and recommend you."),
    default: { owner: true, unclaimed: true },
    requires: ["visibility.profile"],
    confirmOff: t("AI-assistenter vil ikke lenger kunne anbefale deg.", "AI assistants will no longer be able to recommend you."),
    // T14a (dev-request 2026-10-30-rfb-eierportal-testrunde-1, punkt 8 (1)): live;
    // enforced through owner-features/visibility.ts OWNER_VISIBILITY_KEYS (services/agent-visibility.ts).
    status: "live",
    since: "2026-11-22",
    // dev-request 2026-12-05-rfb-produsentkort-foelger-ki-bryteren: + rest_card
    // (GET /agents/:id/card, the per-producer data card for AI agents).
    surfaces: ["mcp_search", "mcp_info", "llms", "a2a", "rest_card"],
  }),
  entry({
    key: "visibility.search_engines", group: "visibility", type: "switch",
    label: t("Synlig i Google og Bing", "Visible in Google and Bing"),
    description: t("Søkemotorer kan vise profilsiden din i søkeresultater.", "Search engines can show your profile page in search results."),
    default: { owner: true, unclaimed: true },
    requires: ["visibility.profile"],
    // T14a (dev-request 2026-10-30-rfb-eierportal-testrunde-1, punkt 8 (1)): live;
    // enforced through owner-features/visibility.ts OWNER_VISIBILITY_KEYS (services/agent-visibility.ts).
    status: "live",
    since: "2026-11-22",
    surfaces: ["profile_html", "sitemap"],
  }),
  entry({
    key: "visibility.shopping_feeds", group: "visibility", type: "switch",
    label: t("Produktene mine i AI-handel", "My products in AI shopping"),
    description: t("Produktene dine tas med i produktfeeder for AI-handel.", "Your products are included in product feeds for AI shopping."),
    default: { owner: true, unclaimed: true },
    requires: ["visibility.profile"],
    devRequest: "2026-09-08-produktfeed-gmc-acp-og-vipps-ucp",
    // T14a (dev-request 2026-10-30-rfb-eierportal-testrunde-1, punkt 8 (1)): live;
    // enforced through owner-features/visibility.ts OWNER_VISIBILITY_KEYS (services/agent-visibility.ts).
    status: "live",
    since: "2026-11-22",
    surfaces: ["acp_feed"],
  }),
  entry({
    key: "visibility.english", group: "visibility", type: "switch",
    label: t("Profil på engelsk", "Profile in English"),
    description: t("Profilen vises også på engelsk (maskinoversatt). Du kan rette teksten selv.", "Your profile is also shown in English (machine-translated). You can correct the text yourself."),
    default: { owner: true, unclaimed: true },
    requires: ["visibility.profile"],
    // T14a (dev-request 2026-10-30-rfb-eierportal-testrunde-1, punkt 8 (1)): live;
    // enforced through owner-features/visibility.ts OWNER_VISIBILITY_KEYS (services/agent-visibility.ts).
    status: "live",
    since: "2026-11-22",
    surfaces: ["profile_html", "json_ld", "sitemap"],
  }),
  entry({
    key: "visibility.leaderboard", group: "visibility", type: "switch",
    label: t("Vis meg på topplister", "Show me on leaderboards"),
    description: t("Profilen kan vises på topplister over produsenter.", "Your profile can appear on producer leaderboards."),
    default: { owner: true, unclaimed: true },
    requires: ["visibility.profile"],
    advanced: true,
    // T14a (dev-request 2026-10-30-rfb-eierportal-testrunde-1, punkt 8 (1)): live;
    // enforced through owner-features/visibility.ts OWNER_VISIBILITY_KEYS (services/agent-visibility.ts).
    status: "live",
    since: "2026-11-22",
    surfaces: ["leaderboard"],
  }),

  // ── Kontaktinformasjon ──────────────────────────────────────────────────
  entry({
    key: "contact.phone", group: "contact", type: "switch",
    faqAnchor: "personvern",
    label: t("Vis telefonnummer", "Show phone number"),
    description: t("Telefonnummeret ditt vises på profilen og for AI-assistenter.", "Your phone number is shown on your profile and to AI assistants."),
    default: { owner: true, unclaimed: true },
    // T14a (dev-request 2026-10-30-rfb-eierportal-testrunde-1, punkt 8 (1)): live;
    // enforced through owner-features/enforce.ts ENFORCED_OWNER_FEATURE_KEYS.
    status: "live",
    since: "2026-11-22",
    surfaces: PROFILE_FIELD_SURFACES,
  }),
  entry({
    key: "contact.email_mode", group: "contact", type: "choice",
    faqAnchor: "personvern",
    label: t("E-postadressen din", "Your e-mail address"),
    description: t("Hvordan e-postadressen din vises for besøkende og AI-assistenter.", "How your e-mail address is shown to visitors and AI assistants."),
    options: [
      { value: "show", label: t("Vis e-post", "Show e-mail") },
      { value: "protected", label: t("Skjermet mot innhøsting", "Protected against harvesting") },
      { value: "hidden", label: t("Ikke vis e-post", "Do not show e-mail") },
    ],
    default: { owner: "show", unclaimed: "show" },
    devRequest: "2026-09-09-epost-eksponering-skjerming-mot-masseinnhosting",
    surfaces: PROFILE_FIELD_SURFACES,
  }),
  entry({
    key: "contact.address", group: "contact", type: "choice",
    faqAnchor: "personvern",
    label: t("Adresse", "Address"),
    description: t("Hvor mye av adressen din som vises.", "How much of your address is shown."),
    options: [
      { value: "full", label: t("Full adresse og kartnål", "Full address and map pin") },
      { value: "place", label: t("Bare sted", "Place only") },
    ],
    default: { owner: "full", unclaimed: "full" },
    // T14a (dev-request 2026-10-30-rfb-eierportal-testrunde-1, punkt 8 (1)): live;
    // enforced through owner-features/enforce.ts ENFORCED_OWNER_FEATURE_KEYS.
    status: "live",
    since: "2026-11-22",
    surfaces: PROFILE_FIELD_SURFACES,
  }),

  // ── Produkter og priser ─────────────────────────────────────────────────
  // Varer klare ved første innlogging (dev-request 2026-11-29): the takeover fetch and the one-time admin batch only stage
  // pending suggestions through this same import job (flag PRODUCT_PREFETCH_OWNER_ENABLED, default off); slice 2 adds the card
  // «Varene dine er hentet» (shown while suggestions are pending, «Ikke nå» hides it) and a line in the takeover e-mail. Same key, no new choice.
  entry({
    key: "products.import", group: "products", type: "action",
    faqAnchor: "oppdatering",
    label: t("Hent produkter fra nettsiden min", "Import products from my website"),
    description: t("Henter produktene fra nettsiden din som forslag du godkjenner. Varianter, som størrelser, listes på varen.", "Fetches the products from your website as suggestions you approve. Variants, such as sizes, are listed on the product."),
    default: { owner: null, unclaimed: null },
    devRequest: "2026-10-21-rfb-produktimport-fra-egen-nettside",
    surfaces: ["job:product_import"],
  }),
  // Produktimport skive 4-2b (dev-request 2026-10-21-rfb-produktimport-fra-
  // egen-nettside): live behind PRODUCT_AUTO_SYNC_ENABLED (liveFlag; off =
  // coming_soon, the catalog row exactly as before — whileFlagOff). One truth
  // with the import page's box (Skive 4a): product_auto_sync_state.
  // product_sync_mode via the adapter (product-weekly-sync.ts), read by the
  // weekly job (services/product-import/auto-sync.ts dueAutoSyncProfiles).
  // Only for a verified owner of a profile with agents.is_verified = 1 — the
  // job's own rule. Switching on runs nothing at once; the job picks it up.
  entry({
    key: "products.weekly_sync", group: "products", type: "switch",
    faqAnchor: "oppdatering",
    label: t("Hold produktene oppdatert fra nettsiden", "Keep products updated from my website"),
    description: t(
      "Vi sjekker nettsiden din hver uke. Varer du har bekreftet, får ny pris automatisk, og vi kan merke dem som utsolgt når nettsiden sier at de er utsolgt. Listen over varianter på varen oppdateres også. Nye varer venter til du godkjenner dem, og store avvik stopper oppdateringen.",
      "We check your website every week. Items you have confirmed get the new price automatically, and we may mark them as sold out when your website says they are sold out. The list of variants on the product is updated too. New items wait for your approval, and large deviations stop the update.",
    ),
    default: { owner: false, unclaimed: false },
    requires: ["verifiedOwner", "isVerifiedBadge"],
    status: "live",
    liveFlag: PRODUCT_WEEKLY_SYNC_FLAG,
    // Flag off: the pre-live catalog row (its text, no requirements, the S2a date).
    whileFlagOff: {
      description: t("Produktene sjekkes mot nettsiden din hver uke.", "Your products are checked against your website every week."),
      requires: [],
      since: SINCE,
    },
    since: "2026-11-06",
    devRequest: "2026-10-21-rfb-produktimport-fra-egen-nettside",
    surfaces: ["job:product_weekly_sync"],
    storage: PRODUCT_WEEKLY_SYNC_ADAPTER,
  }),
  entry({
    key: "products.show_prices", group: "products", type: "switch",
    label: t("Vis priser", "Show prices"),
    description: t("Prisene dine vises på profilen, for AI-assistenter og i produktfeeder.", "Your prices are shown on your profile, to AI assistants and in product feeds."),
    default: { owner: true, unclaimed: true },
    // T14a (dev-request 2026-10-30-rfb-eierportal-testrunde-1, punkt 8 (1)): live;
    // enforced through owner-features/enforce.ts ENFORCED_OWNER_FEATURE_KEYS.
    status: "live",
    since: "2026-11-22",
    surfaces: ["profile_html", "json_ld", "listing_html", "mcp_search", "mcp_info", "rest_card", "vcard", "acp_feed", "a2a"],
  }),
  // B2 (dev-request 2026-10-28-rfb-bestillinger-fra-start-til-slutt-for-eier):
  // live. Default «på» for owners; `requires` orders.enabled, so it has no
  // effect (and reads off) while orders are off. Read by
  // services/stock-check-reminder.ts stockCheckOn() — the e-mail job
  // (behind STOCK_CHECK_EMAIL_ENABLED) and the /eier portal banner (behind
  // OWNER_ORDERABILITY_PORTAL_ENABLED). B1a: all three surfaces are also only
  // for a subject in OWNER_FEATURES_ALLOWED_SUBJECTS until Daniel's rollout GO.
  // B2b-3: «Mine valg» (page.ts) shows STOCK_CHECK_SOFT_EXPIRY_DESCRIPTION
  // instead of this description for a producer with the soft-expiry rule
  // active (services/stock-soft-expiry.ts stockSoftExpiryActiveFor).
  entry({
    key: "products.stock_check", group: "products", type: "switch",
    faqAnchor: "bestillinger",
    label: t("Minn meg på å bekrefte lagerstatus", "Remind me to confirm stock"),
    description: t(
      "Vi sier fra før lagerstatusen på en vare går ut, slik at kundene fortsatt kan bestille den. Du får høyst én e-post hver 14. dag.",
      "We let you know before the stock status of an item expires, so customers can still order it. You get at most one e-mail every 14 days.",
    ),
    default: { owner: true, unclaimed: null },
    requires: ["orders.enabled"],
    outward: true,
    status: "live",
    since: "2026-10-29",
    devRequest: "2026-10-28-rfb-bestillinger-fra-start-til-slutt-for-eier",
    surfaces: ["email:stock_check", "job:stock_check", "owner_portal"],
  }),

  // ── Bestillinger ────────────────────────────────────────────────────────
  entry({
    key: "orders.enabled", group: "orders", type: "switch",
    faqAnchor: "bestillinger",
    label: t("Ta imot bestillinger", "Accept orders"),
    description: t(
      "Kunder og AI-assistenter kan sende deg bestillinger på henting. Uten denne får kunden kontaktinformasjonen din i stedet.",
      "Customers and AI assistants can send you pickup orders. Without it, the customer gets your contact details instead.",
    ),
    default: { owner: false, unclaimed: false },
    requires: ["verifiedOwner", "isVerifiedBadge"],
    // T10: switching ON needs the real-order gate to be ready (verified,
    // an order address that is not blocked, the profile checked). Only
    // checked when switching on: an owner who already has orders on is
    // never switched off or changed by it.
    // «Kjøp i nettbutikken» skive 2 (S1 = A): not while «Send kunden til
    // nettbutikken min» is on (409 with T6). orders.webshop is coming_soon
    // with RFB_WEBSHOP_LINK_ENABLED off and resolves off, so webshopOff is
    // always met then: nothing changes for anyone with the flag off (AK4).
    enableRequires: ["webshopOff", "orderGateReady"],
    confirmOn: t(
      "Du får bestillinger på e-post og må svare kunden. Du kan slå det av når som helst.",
      "You will receive orders by e-mail and must reply to the customer. You can switch it off at any time.",
    ),
    status: "live",
    devRequest: "2026-09-16-handleliste-med-produsentvalg-og-bestillingsflyt",
    surfaces: ["order_gate", "email:order_notification"],
    storage: ORDERS_ENABLED_ADAPTER,
  }),
  // «Kjøp i nettbutikken» skive 2 (dev-request 2026-11-21-rfb-kjop-i-
  // nettbutikken-for-produsenter-med-egen-butikk; spec, T1–T6 and S1 = A
  // approved by Daniel 2026-12-06). The second «Bestillinger» switch: the
  // customer is sent to the product page in the producer's own web shop
  // instead of ordering here. Only one of orders.enabled / orders.webshop
  // can be on (ordersOff / webshopOff, 409 with T4 / T6); switching on needs
  // at least one confirmed product with a link (hasWebshopLinks, 409 with
  // T5). Live behind RFB_WEBSHOP_LINK_ENABLED (liveFlag; off = coming_soon,
  // no effect, the column agents.webshop_link_opt_in kept as it is). While
  // the pilot runs it applies only to subjects on
  // OWNER_FEATURES_ALLOWED_SUBJECTS (webshopPilot, owner-feature tier
  // webshop_link). Slice 2 builds only the
  // choice; the buyer-facing surfaces (tools, cart, pages, statistics) come
  // in slices 3–5 and read webshopLinkActiveFor().
  entry({
    key: "orders.webshop", group: "orders", type: "switch",
    faqAnchor: "bestillinger",
    label: t("Send kunden til nettbutikken min", "Send customers to my online shop"),
    description: t(
      "Varene dine vises med pris og en lenke til varen i nettbutikken din. Kunden kjøper der, og pris og lager gjelder der. Kunden kan ikke bestille hos Rett fra Bonden.",
      "Your products are shown with price and a link to the product in your online shop. The customer buys there, and price and stock apply there. The customer cannot order through Rett fra Bonden.",
    ),
    default: { owner: false, unclaimed: false },
    requires: ["verifiedOwner", "isVerifiedBadge", "webshopPilot"],
    enableRequires: ["ordersOff", "hasWebshopLinks"],
    confirmOn: t(
      "Bare varer du har godkjent fra nettsiden din, får lenke. Du kan slå det av når som helst.",
      "Only products you have approved from your website get a link. You can switch it off at any time.",
    ),
    status: "live",
    liveFlag: WEBSHOP_LINK_FLAG,
    // Flag off: coming_soon (ownerFeatureStatus), the same pattern as
    // products.weekly_sync. A new entry has no pre-live row to restore, so
    // only the pilot requirement is dropped from what is shown then.
    whileFlagOff: { requires: ["verifiedOwner", "isVerifiedBadge"] },
    since: "2026-12-08",
    devRequest: "2026-11-21-rfb-kjop-i-nettbutikken-for-produsenter-med-egen-butikk",
    surfaces: ["webshop_link"],
    storage: WEBSHOP_LINK_ADAPTER,
  }),
  entry({
    key: "orders.email", group: "orders", type: "email",
    faqAnchor: "bestillinger",
    label: t("Bestillinger sendes til", "Orders are sent to"),
    description: t(
      "E-postadressen bestillingene går til. Standard er profilens e-post. En ny adresse gjelder når du har klikket lenken vi sender dit.",
      "The e-mail address orders go to. Default is the profile e-mail. A new address applies once you have clicked the link we send there.",
    ),
    nullable: true,
    default: { owner: null, unclaimed: null },
    requires: ["orders.enabled"],
    // S2e: the order-address form from the /eier «Bestillinger» card (S1b punkt 7).
    status: "live",
    since: "2026-10-28",
    outward: true,
    surfaces: ["email:order_notification"],
    storage: ORDER_EMAIL_ADAPTER,
    confirmByEmail: true,
  }),
  entry({
    key: "orders.pause", group: "orders", type: "switch",
    faqAnchor: "bestillinger",
    label: t("Ferie: ta ikke imot nye bestillinger", "Holiday: do not accept new orders"),
    description: t("Nye bestillinger stoppes mens du er borte. Profilen er fortsatt synlig.", "New orders are stopped while you are away. Your profile stays visible."),
    default: { owner: false, unclaimed: null },
    requires: ["orders.enabled"],
    surfaces: ["order_gate"],
    // T14c: approved «I dag» text (marketing-drafts/2026-11-25-rfb-eierportal-tekstpakke-t14c-i-dag.md).
    today: () => t("Det finnes ingen egen ferieknapp. Slår du av «Ta imot bestillinger», får kunden kontaktinformasjonen din i stedet, og profilen er fortsatt synlig. Slå den på igjen når du er tilbake.", "There is no separate holiday switch. If you switch off “Accept orders”, the customer gets your contact details instead, and your profile stays visible. Switch it back on when you are back."),
  }),
  entry({
    key: "orders.pickup_times", group: "orders", type: "choice",
    label: t("Hentetid", "Pickup time"),
    description: t("Hvordan hentetid avtales med kunden.", "How the pickup time is agreed with the customer."),
    options: [
      { value: "per_order", label: t("Avtales per bestilling", "Agreed per order") },
      { value: "fixed", label: t("Faste hentetider", "Fixed pickup times") },
    ],
    default: { owner: "per_order", unclaimed: null },
    requires: ["orders.enabled"],
    devRequest: "2026-10-21-rfb-mine-ordrer-ett-klikk-og-kjoperagent",
    surfaces: ["order_gate", "email:order_notification"],
    // T14c: approved «I dag» text (marketing-drafts/2026-11-25-rfb-eierportal-tekstpakke-t14c-i-dag.md).
    today: () => t("Du og kunden avtaler hentetiden for hver bestilling. Når du bekrefter, kan du legge inn et tidspunkt som kunden kan se. Faste hentetider finnes ikke.", "You and the customer agree the pickup time for each order. When you confirm, you can enter a time the customer can see. There are no fixed pickup times."),
  }),
  entry({
    key: "orders.buyer_ai", group: "orders", type: "switch",
    label: t("Kjøperens AI-assistent kan endre ordren", "The buyer's AI assistant can change the order"),
    description: t("Kjøperens AI-assistent kan endre eller avbestille en bestilling du ikke har bekreftet.", "The buyer's AI assistant can change or cancel an order you have not confirmed."),
    default: { owner: true, unclaimed: null },
    requires: ["orders.enabled"],
    devRequest: "2026-10-21-rfb-mine-ordrer-ett-klikk-og-kjoperagent",
    surfaces: ["order_gate"],
    // T14c: approved «I dag» text (marketing-drafts/2026-11-25-rfb-eierportal-tekstpakke-t14c-i-dag.md).
    today: (f) =>
      f.buyerReceiptsOn && f.agentActionsOn ? t("Kunden kan avbestille bestillingen selv, fra lenken i e-postkvitteringen eller med en AI-assistent. Du får e-post når det skjer. Kunden kan ikke endre varene i bestillingen.", "The customer can cancel the order themselves, from the link in the e-mail receipt or with an AI assistant. You get an e-mail when it happens. The customer cannot change the items in the order.")
      : f.buyerReceiptsOn ? t("Kunden kan avbestille fra bestillingssiden, som kunden får lenke til på e-post, og du får e-post når det skjer. En AI-assistent kan ikke avbestille for kunden. Varene kan ikke endres i bestillingen.", "The customer can cancel from the order page, which the customer gets a link to by e-mail, and you get an e-mail when it happens. An AI assistant cannot cancel for the customer. The items cannot be changed in the order.")
      : f.agentActionsOn ? t("Kunden kan avbestille bestillingen med en AI-assistent, og du får e-post når det skjer. Kunden kan ikke endre varene i bestillingen.", "The customer can cancel the order with an AI assistant, and you get an e-mail when it happens. The customer cannot change the items in the order.")
      : !f.messagesOn ? t("Kunden kan ikke avbestille eller endre bestillingen gjennom Rett fra Bonden, heller ikke med en AI-assistent.", "The customer cannot cancel or change the order through Rett fra Bonden, not even with an AI assistant.")
      : t("Kunden kan ikke avbestille eller endre bestillingen selv, heller ikke med en AI-assistent. Unntak: skriver du til kunden i «Mine ordrer», får kunden e-post med lenke til bestillingssiden og kan avbestille der.", "The customer cannot cancel or change the order themselves, not even with an AI assistant. Exception: if you write to the customer in “Mine ordrer”, the customer gets an e-mail with a link to the order page and can cancel there."),
  }),
  entry({
    key: "orders.messages", group: "orders", type: "switch",
    label: t("Meldinger fra kjøper", "Messages from the buyer"),
    description: t("Kjøperen kan sende deg meldinger om en bestilling.", "The buyer can send you messages about an order."),
    default: { owner: true, unclaimed: null },
    requires: ["orders.enabled"],
    outward: true,
    devRequest: "2026-10-21-rfb-mine-ordrer-ett-klikk-og-kjoperagent",
    surfaces: ["email:order_message"],
    // T14c: approved «I dag» text (marketing-drafts/2026-11-25-rfb-eierportal-tekstpakke-t14c-i-dag.md).
    today: (f) =>
      !f.messagesOn ? t("Kunden kan ikke sende deg meldinger etter at bestillingen er sendt. Kundens kontaktinformasjon står i e-posten om bestillingen. Har kunden oppgitt e-post, går svaret ditt til kunden når du svarer på e-posten.", "The customer cannot send you messages after the order is sent. The customer's contact details are in the order e-mail. If the customer gave an e-mail address, your reply goes to the customer when you reply to that e-mail.")
      : f.buyerReceiptsOn && f.agentActionsOn ? t("Kunden kan sende deg meldinger om en bestilling, via lenken i e-postkvitteringen eller med en AI-assistent. Du får dem på e-post og svarer i «Mine ordrer».", "The customer can send you messages about an order, via the link in the e-mail receipt or with an AI assistant. You get them by e-mail and reply in “Mine ordrer”.")
      : f.buyerReceiptsOn ? t("Kunden kan sende deg meldinger om en bestilling fra bestillingssiden, som kunden får lenke til på e-post. Du får dem på e-post og svarer i «Mine ordrer».", "The customer can send you messages about an order from the order page, which the customer gets a link to by e-mail. You get them by e-mail and reply in “Mine ordrer”.")
      : f.agentActionsOn ? t("Kunden kan sende deg meldinger om en bestilling med en AI-assistent. Du får dem på e-post og svarer i «Mine ordrer».", "The customer can send you messages about an order with an AI assistant. You get them by e-mail and reply in “Mine ordrer”.")
      : t("Kunden kan ikke skrive til deg først. Skriver du til kunden i «Mine ordrer», får kunden e-post med lenke til bestillingssiden og kan svare der, hvis kunden har oppgitt e-post. Svaret får du på e-post.", "The customer cannot write to you first. If you write to the customer in “Mine ordrer”, the customer gets an e-mail with a link to the order page and can reply there, if they gave an e-mail address. You get the reply by e-mail."),
  }),
  entry({
    key: "orders.auto_close", group: "orders", type: "switch",
    label: t("Lukk ordren automatisk etter henting", "Close the order automatically after pickup"),
    description: t("Ordren lukkes av seg selv etter hentedagen.", "The order closes by itself after the pickup day."),
    default: { owner: true, unclaimed: null },
    requires: ["orders.enabled"],
    devRequest: "2026-10-21-rfb-mine-ordrer-ett-klikk-og-kjoperagent",
    surfaces: ["job:order_auto_close"],
    // T14c: approved «I dag» text (marketing-drafts/2026-11-25-rfb-eierportal-tekstpakke-t14c-i-dag.md).
    today: (f) =>
      f.autocompleteOn ? t(`En bekreftet bestilling lukkes av seg selv ${f.autocompleteGraceHours} timer etter hentetiden du la inn. Uten hentetid lukkes den ${f.autocompleteDefaultDays} dager etter bekreftelsen. Du kan lukke den før med «Hentet».`, `A confirmed order closes by itself ${f.autocompleteGraceHours} hours after the pickup time you entered. Without a pickup time it closes ${f.autocompleteDefaultDays} days after confirmation. You can close it earlier with “Hentet”.`)
      : t("Bekreftede bestillinger lukkes ikke av seg selv. Når kunden har hentet, trykker du «Hentet».", "Confirmed orders do not close by themselves. When the customer has picked up, you press “Hentet”."),
  }),
  entry({
    key: "orders.reminder", group: "orders", type: "locked",
    faqAnchor: "bestillinger",
    label: t("Påminnelse om ubesvarte bestillinger", "Reminder about unanswered orders"),
    description: t("Du får en påminnelse når en bestilling ikke er besvart.", "You get a reminder when an order has not been answered."),
    default: { owner: false, unclaimed: null },
    lockedWhen: "orders.enabled",
    status: "live",
    outward: true,
    surfaces: ["email:order_reminder", "job:order_followups"],
  }),
  entry({
    key: "orders.gardssalg", group: "orders", type: "switch",
    label: t("Ta imot besøk (gårdssalg)", "Accept visits (farm sales)"),
    description: t("Besøkende kan be om å komme på gårdssalg. Gjelder drikkeprodusenter.", "Visitors can ask to come for a farm sale. Applies to drink producers."),
    default: { owner: false, unclaimed: false },
    requires: ["verifiedOwner", "drinkProducer"],
    devRequest: "2026-10-22-opplevagent-mine-valg-gardssalg",
    surfaces: ["order_gate"],
  }),
  entry({
    key: "orders.daily_cap", group: "orders", type: "number",
    label: t("Maks nye bestillinger per dag", "Max new orders per day"),
    description: OWNER_DAILY_CAP_DRAFT_TEXTS.description,
    // T17 (dev-request 2026-10-30-rfb-eierportal-testrunde-1, punkt 5): the
    // owner's own cap, enforced in cart-service decideOrderCapV2 through
    // owner-features/daily-cap.ts. Live only with ORDER_OWNER_DAILY_CAP_ENABLED
    // AND ORDER_CAP_V2_ENABLED on; otherwise the planned entry from before.
    min: 1, max: 100, nullable: true,
    default: { owner: null, unclaimed: null },
    nullLabel: OWNER_DAILY_CAP_DRAFT_TEXTS.noLimit,
    suggestions: [5, 10, 20, 30],
    requires: ["orders.enabled"],
    advanced: true,
    surfaces: ["order_gate"],
    status: "live",
    since: "2026-12-22",
    storedFrom: "2026-12-22",
    liveFlag: "ORDER_OWNER_DAILY_CAP_ENABLED",
    liveFlagAlso: "ORDER_CAP_V2_ENABLED",
    whileFlagOff: {
      since: SINCE,
      description: t("Flere bestillinger enn dette samme dag blir ikke tatt imot.", "More orders than this on the same day are not accepted."),
      max: 1000, nullable: undefined, nullLabel: undefined, suggestions: undefined,
      default: { owner: 10, unclaimed: null },
      // T14c: approved «I dag» text (marketing-drafts/2026-11-25-rfb-eierportal-tekstpakke-t14c-i-dag.md).
      today: (f) =>
        f.orderCapV2On ? t(`Får du flere enn ${f.orderLimits.producerCeilingPerDay} bestillinger på én dag, tar vi ikke imot flere til deg resten av dagen. Kundene får da kontaktinformasjonen din i stedet. Grensen kan du ikke endre.`, `If you get more than ${f.orderLimits.producerCeilingPerDay} orders in one day, we do not accept more for you for the rest of the day. The customers then get your contact details instead. You cannot change the limit.`)
        : t(`Du kan få inntil ${f.dailyCap} bestillinger de siste 24 timene. Kommer det flere, får kunden kontaktinformasjonen din i stedet. Grensen kan du ikke endre.`, `You can get up to ${f.dailyCap} orders in the last 24 hours. If more come, the customer gets your contact details instead. You cannot change the limit.`),
    },
  }),
  entry({
    key: "orders.min_value", group: "orders", type: "number",
    label: t("Minstebeløp per bestilling", "Minimum amount per order"),
    description: t("Bestillinger under dette beløpet (kr) blir ikke tatt imot.", "Orders below this amount (NOK) are not accepted."),
    min: 0, max: 100000, nullable: true,
    default: { owner: null, unclaimed: null },
    requires: ["orders.enabled"],
    advanced: true,
    surfaces: ["order_gate"],
    // T14c: approved «I dag» text (marketing-drafts/2026-11-25-rfb-eierportal-tekstpakke-t14c-i-dag.md).
    today: () => t("Det er ikke noe minstebeløp for bestillinger.", "There is no minimum amount for orders."),
  }),
  entry({
    key: "orders.lead_time", group: "orders", type: "choice",
    label: t("Varsel før henting", "Notice before pickup"),
    description: t("Hvor tidlig kunden må bestille før henting.", "How early the customer must order before pickup."),
    options: [
      { value: "same_day", label: t("Samme dag", "Same day") },
      { value: "one_day", label: t("Dagen før", "The day before") },
      { value: "two_days", label: t("To dager før", "Two days before") },
    ],
    default: { owner: "same_day", unclaimed: null },
    requires: ["orders.enabled"],
    advanced: true,
    surfaces: ["order_gate"],
    // T14c: approved «I dag» text (marketing-drafts/2026-11-25-rfb-eierportal-tekstpakke-t14c-i-dag.md).
    today: () => t("Kunden kan bestille når som helst. Dere avtaler hentetiden for hver bestilling.", "The customer can order at any time. You agree the pickup time for each order."),
  }),
  entry({
    key: "orders.delivery", group: "orders", type: "switch",
    label: t("Tilby levering", "Offer delivery"),
    description: t("Kunden kan be om levering i stedet for henting.", "The customer can ask for delivery instead of pickup."),
    default: { owner: false, unclaimed: null },
    requires: ["orders.enabled"],
    advanced: true,
    surfaces: ["order_gate"],
    // T14c: approved «I dag» text (marketing-drafts/2026-11-25-rfb-eierportal-tekstpakke-t14c-i-dag.md).
    today: () => t("Kunden henter alltid varene hos deg. Levering er ikke mulig.", "The customer always picks up the goods from you. Delivery is not possible."),
  }),
  entry({
    key: "orders.auto_confirm", group: "orders", type: "switch",
    faqAnchor: "bestillinger",
    label: t("Bekreft bestillinger automatisk", "Confirm orders automatically"),
    description: t("Bestillinger bekreftes til kunden uten at du trykker.", "Orders are confirmed to the customer without you pressing anything."),
    default: { owner: false, unclaimed: null },
    requires: ["orders.enabled"],
    // Only stops switching ON: a choice already on stays, and the engine then
    // tells the producer why an order was not confirmed (receipts_off).
    enableRequires: ["autoConfirmReady"],
    advanced: true,
    outward: true,
    // T18b-3b: tekstpakke C (testrunde 1), with the number of days in force.
    confirmOn: {
      get no() { return `Kunden får bekreftelse med en gang, og kjøpet er bindende. Du får bestillingen på e-post, men trenger ikke svare. Har du ikke varen likevel, trykker du «Kan ikke levere», så får kunden beskjed med en gang. Bestillinger på varer du ikke har bekreftet de siste ${supplyGraphStaleDays()} dagene, bekrefter du fortsatt selv.`; },
      get en() { return `The customer gets a confirmation right away, and the purchase is binding. You get the order by e-mail but do not need to reply. If you do not have the item after all, press «Cannot deliver» and the customer is told right away. You still confirm orders for items you have not confirmed in the last ${supplyGraphStaleDays()} days yourself.`; },
    },
    surfaces: ["order_gate", "email:order_confirmation"],
    // T18b-3b: live only with the engine's flag and the owner's daily cap on;
    // otherwise the planned entry from before.
    status: "live",
    since: "2026-12-30",
    storedFrom: "2026-12-30",
    liveFlag: "ORDER_AUTO_CONFIRM_ENABLED",
    liveFlagAlso: ["ORDER_OWNER_DAILY_CAP_ENABLED", "ORDER_CAP_V2_ENABLED"],
    whileFlagOff: {
      since: SINCE,
      enableRequires: undefined,
      confirmOn: t("Kunden får bekreftelse med en gang. Du må kunne levere det som bestilles.", "The customer gets a confirmation right away. You must be able to supply what is ordered."),
      // T14c: approved «I dag» text (marketing-drafts/2026-11-25-rfb-eierportal-tekstpakke-t14c-i-dag.md).
      today: (f) => t(`Du bekrefter eller avslår hver bestilling selv. Svarer du ikke, får du en påminnelse etter ${f.reminderHours} timer, og etter ${f.autocancelHours} timer blir bestillingen kansellert.`, `You confirm or decline each order yourself. If you do not answer, you get a reminder after ${f.reminderHours} hours, and after ${f.autocancelHours} hours the order is cancelled.`),
    },
  }),

  // ── Betaling ────────────────────────────────────────────────────────────
  entry({
    key: "payments.prepay", group: "payments", type: "switch",
    faqAnchor: "betaling",
    label: t("Ta imot forhåndsbetaling", "Accept prepayment"),
    description: t("Kunden kan betale på forhånd med kort.", "The customer can pay in advance by card."),
    default: { owner: false, unclaimed: null },
    requires: ["orders.enabled", "stripeActive"],
    confirmOn: t("Kunden betaler på forhånd. Du må levere eller refundere.", "The customer pays in advance. You must deliver or refund."),
    devRequest: "2026-10-09-rfb-forhandsbetaling-stripe-connect",
    surfaces: ["order_gate"],
  }),
  entry({
    key: "payments.pay_at_pickup", group: "payments", type: "switch",
    faqAnchor: "betaling",
    label: t("Tillat betaling ved henting", "Allow payment at pickup"),
    description: t("Kunden kan betale når varene hentes.", "The customer can pay when the goods are picked up."),
    default: { owner: true, unclaimed: null },
    requires: ["orders.enabled"],
    lockOnUnless: "payments.prepay",
    surfaces: ["order_gate"],
    // T14c: approved «I dag» text (marketing-drafts/2026-11-25-rfb-eierportal-tekstpakke-t14c-i-dag.md).
    today: () => t("Kunden kan alltid velge å betale deg når varene hentes. Betalingen skjer mellom deg og kunden.", "The customer can always choose to pay you when the goods are picked up. The payment is between you and the customer."),
  }),

  // ── Varsler til deg ─────────────────────────────────────────────────────
  entry({
    key: "notify.order_email", group: "notify", type: "locked",
    faqAnchor: "bestillinger",
    label: t("Ordrevarsel på e-post", "Order notification by e-mail"),
    description: t("Hver ny bestilling sendes til deg på e-post.", "Every new order is sent to you by e-mail."),
    default: { owner: false, unclaimed: null },
    lockedWhen: "orders.enabled",
    status: "live",
    outward: true,
    surfaces: ["email:order_notification"],
  }),
  entry({
    key: "notify.order_sms", group: "notify", type: "switch",
    label: t("SMS ved ny bestilling", "Text message on new order"),
    description: t("Du får en SMS når en ny bestilling kommer.", "You get a text message when a new order arrives."),
    default: { owner: false, unclaimed: null },
    requires: ["orders.enabled"],
    outward: true,
    devRequest: "2026-07-13-pilot-ordre-loop",
    surfaces: ["job:order_sms"],
    // T14c: approved «I dag» text (marketing-drafts/2026-11-25-rfb-eierportal-tekstpakke-t14c-i-dag.md).
    today: () => t("Du får beskjed om nye bestillinger på e-post, ikke på SMS. Vi sender ikke SMS til produsenter.", "You are told about new orders by e-mail, not by text message. We do not send text messages to producers."),
  }),
  entry({
    key: "notify.report", group: "notify", type: "choice",
    faqAnchor: "statistikk",
    label: t("Rapport om profilen din", "Report about your profile"),
    // F2.5: what the report holds now; until it is sent, the text from before.
    description: t("Hvor ofte profilen er vist i Google og åpnet av ChatGPT eller Claude, sendt på e-post.", "How often the profile was shown in Google and opened by ChatGPT or Claude, sent by e-mail."),
    whileFlagOffFlag: OWNER_MONTHLY_REPORT_SEND_FLAG,
    whileFlagOff: {
      description: t("Visninger, med i AI-svar og klikk, sendt på e-post.", "Views, AI-answer mentions and clicks, sent by e-mail."),
    },
    options: [
      { value: "monthly", label: t("Månedlig", "Monthly") },
      { value: "quarterly", label: t("Hvert kvartal", "Quarterly") },
      { value: "off", label: t("Aldri", "Never") },
    ],
    default: { owner: "monthly", unclaimed: "monthly" },
    outward: true,
    surfaces: ["email:owner_monthly_report"],
    // S5-4: the report's one-click unsubscribe (/rapport-avmeld/:token).
    recipientOptOut: "off",
    // T14c: approved «I dag» text (marketing-drafts/2026-11-25-rfb-eierportal-tekstpakke-t14c-i-dag.md).
    // Produsentløftet P3: while the send job is on (OWNER_MONTHLY_REPORT_SEND_ENABLED),
    // the text says what happens; flag off = the approved T14c text, unchanged.
    // An owner who has unsubscribed reads REPORT_TODAY_UNSUBSCRIBED instead (page.ts plannedHtml).
    today: () => isOwnerMonthlyReportSendEnabled()
      ? reportTodayOn()
      : t("Vi sender ingen rapport på e-post. Tallene ser du i eierportalen.", "We do not send a report by e-mail. You can see the numbers in the owner portal."),
  }),
  entry({
    key: "notify.milestones", group: "notify", type: "switch",
    label: t("Milepæler", "Milestones"),
    description: t("En e-post når profilen når 100, 500 og 1000 visninger.", "An e-mail when your profile reaches 100, 500 and 1000 views."),
    default: { owner: true, unclaimed: true },
    outward: true,
    surfaces: ["email:owner_milestone"],
    // S5-5: the milestone e-mail's one-click unsubscribe (/milepael-avmeld/:token).
    recipientOptOut: false,
    // T14c: approved «I dag» text (marketing-drafts/2026-11-25-rfb-eierportal-tekstpakke-t14c-i-dag.md).
    today: () => t("Vi sender ingen e-post når profilen når 100, 500 eller 1000 visninger. Tallene ser du i eierportalen.", "We do not send an e-mail when your profile reaches 100, 500 or 1000 views. You can see the numbers in the owner portal."),
  }),
  entry({
    key: "notify.changes", group: "notify", type: "switch",
    label: t("Si fra når noe endres på profilen min", "Tell me when something changes on my profile"),
    description: t("En samlet e-post per dag når noe på profilen er endret av andre enn deg.", "One daily e-mail when something on your profile was changed by someone other than you."),
    default: { owner: true, unclaimed: true },
    outward: true,
    surfaces: ["email:owner_changes"],
    // S5-6: the daily change digest's one-click unsubscribe (/endring-avmeld/:token).
    recipientOptOut: false,
    // T14c: approved «I dag» text (marketing-drafts/2026-11-25-rfb-eierportal-tekstpakke-t14c-i-dag.md).
    today: () => t("Vi sender ingen e-post når noe endres på profilen din. Endringene ser du i endringsloggen i eierportalen.", "We do not send an e-mail when something changes on your profile. You can see the changes in the change log in the owner portal."),
  }),

  // ── Hjelp med å holde profilen oppdatert ────────────────────────────────
  entry({
    key: "auto.guarantee", group: "auto", type: "guarantee",
    faqAnchor: "oppdatering",
    label: t("Det du skriver selv, overskrives aldri", "What you write yourself is never overwritten"),
    // dev-request 2026-11-01-rfb-hold-profilen-oppdatert (Daniel approved
    // 2026-11-01): with OWNER_AUTO_UPDATES_ENABLED on, new information may be
    // written into empty fields (or our own text), so «Ny informasjon blir
    // forslag» goes; flag off = the text as before (whileFlagOff).
    description: t("Plattformen skriver aldri over det du har skrevet.", "The platform never overwrites what you have written."),
    whileFlagOffFlag: OWNER_AUTO_UPDATES_FLAG,
    whileFlagOff: {
      description: t("Plattformen skriver aldri over det du har skrevet. Ny informasjon blir forslag.", "The platform never overwrites what you have written. New information becomes a suggestion."),
    },
    default: { owner: true, unclaimed: null },
    status: "live",
    surfaces: ["job:rfb_enrichment_nightly", "job:knowledge_write"],
  }),
  // dev-request 2026-11-01-rfb-hold-profilen-oppdatert (Daniel live
  // 2026-11-01): live behind OWNER_AUTO_UPDATES_ENABLED (liveFlag; off =
  // coming_soon, today's behaviour). Default for owners «Fyll tomme felt
  // selv» (was «Foreslå til meg», decided 2026-10-22). Read by the owner
  // refresh at the end of the nightly run (services/rfb-owner-refresh.ts)
  // and chosen in the regular owner portal card for every verified owner
  // (routes/owner-portal.ts) as well as in «Mine valg» — one stored value.
  // «Foreslå til meg» is hidden until a suggestion page exists.
  entry({
    key: "auto.updates", group: "auto", type: "choice",
    faqAnchor: "oppdatering",
    label: t("Oppdatering fra nettsiden din og offentlige kilder", "Updates from your website and public sources"),
    description: t("Hva som skjer når vi finner ny informasjon om deg.", "What happens when we find new information about you."),
    options: [
      { value: "suggest", label: t("Foreslå til meg", "Suggest to me"), hidden: true },
      { value: "fill_empty", label: t("Fyll tomme felt selv", "Fill empty fields yourself") },
      { value: "automatic", label: t("Oppdateres automatisk hver natt", "Updated automatically every night") },
      { value: "never", label: t("Aldri", "Never") },
    ],
    default: { owner: "fill_empty", unclaimed: "automatic" },
    status: "live",
    liveFlag: OWNER_AUTO_UPDATES_FLAG,
    // Flag off: the pre-live catalog row (default «Foreslå til meg», all four options).
    whileFlagOff: {
      default: { owner: "suggest", unclaimed: "automatic" },
      options: [
        { value: "suggest", label: t("Foreslå til meg", "Suggest to me") },
        { value: "fill_empty", label: t("Fyll tomme felt selv", "Fill empty fields yourself") },
        { value: "never", label: t("Aldri", "Never") },
        { value: "automatic", label: t("Oppdateres automatisk hver natt", "Updated automatically every night") },
      ],
      since: SINCE,
    },
    since: "2026-11-01",
    devRequest: "2026-11-01-rfb-hold-profilen-oppdatert",
    surfaces: ["job:rfb_enrichment_nightly"],
  }),
  entry({
    key: "auto.debio", group: "auto", type: "switch",
    label: t("Hent økologisk godkjenning fra Debio", "Fetch organic certification from Debio"),
    description: t("Økologisk godkjenning hentes og vises automatisk.", "Organic certification is fetched and shown automatically."),
    default: { owner: true, unclaimed: true },
    surfaces: ["job:debio_verification", "profile_html"],
  }),
  entry({
    key: "auto.categories", group: "auto", type: "switch",
    label: t("Plasser meg i salgskanaler automatisk", "Place me in sales channels automatically"),
    description: t("Vi plasserer profilen i relevante salgskanaler.", "We place your profile in relevant sales channels."),
    default: { owner: true, unclaimed: true },
    surfaces: ["job:salgskanal_matcher", "profile_html"],
    // T14c: approved «I dag» text (marketing-drafts/2026-11-25-rfb-eierportal-tekstpakke-t14c-i-dag.md).
    today: () => t("Vi plasserer profilen din i salgskanaler som Gårdsbutikk og Selvplukk, ut fra teksten på profilen. Det skjer hver dag. Valget her endrer ikke det.", "We place your profile in sales channels such as Farm shop and Pick-your-own, based on your profile text. This happens every day. This choice does not change that."),
  }),
  entry({
    key: "auto.affiliations", group: "auto", type: "switch",
    label: t("Vis tilknytninger", "Show affiliations"),
    description: t("Profilen viser markeder, andelslag og nettverk du er med i.", "Your profile shows markets, cooperatives and networks you belong to."),
    default: { owner: true, unclaimed: true },
    surfaces: ["profile_html", "json_ld"],
    // T14c: approved «I dag» text (marketing-drafts/2026-11-25-rfb-eierportal-tekstpakke-t14c-i-dag.md).
    today: () => t("Profilen din viser markeder, andelslag og nettverk du er koblet til. Du kan ikke skjule dem her.", "Your profile shows markets, cooperatives and networks you are linked to. You cannot hide them here."),
  }),
  entry({
    key: "auto.photos", group: "auto", type: "switch",
    faqAnchor: "oppdatering",
    label: t("Hent bilder fra nettsiden min", "Fetch photos from my website"),
    description: t("Bilder fra nettsiden din kan brukes på profilen.", "Photos from your website can be used on your profile."),
    default: { owner: false, unclaimed: false },
    consent: true,
    devRequest: "2026-07-04-bilder-strategi",
    surfaces: ["job:photo_import", "profile_html"],
    // T14c: approved «I dag» text (marketing-drafts/2026-11-25-rfb-eierportal-tekstpakke-t14c-i-dag.md).
    today: () => t("Vi henter ikke bilder fra nettsiden din. Valget her endrer ikke det.", "We do not fetch photos from your website. This choice does not change that."),
  }),

  // ── Statistikk og offentlige tall ───────────────────────────────────────
  entry({
    key: "stats.public_counts", group: "stats", type: "switch",
    faqAnchor: "statistikk",
    label: t("Vis besøkstall og «Med i AI-søk» på profilen", "Show visit counts and “In AI search” on the profile"),
    // S2f: the public threshold (PUBLIC_STATS_MIN_VIEWS, default 20; services/public-stats-threshold.ts).
    description: t(
      "Profilen viser hvor mange som har sett den, fra 20 sidevisninger fra mennesker siste 12 måneder. Du ser alltid dine egne tall.",
      "Your profile shows how many have seen it, from 20 page views by people in the last 12 months. You always see your own numbers.",
    ),
    default: { owner: true, unclaimed: true },
    // T14a (dev-request 2026-10-30-rfb-eierportal-testrunde-1, punkt 8 (1)): live;
    // enforced through owner-features/enforce.ts ENFORCED_OWNER_FEATURE_KEYS.
    status: "live",
    since: "2026-11-22",
    surfaces: ["profile_html"],
  }),
  entry({
    key: "stats.public_search_terms", group: "stats", type: "switch",
    label: t("Vis hva folk søker etter", "Show what people search for"),
    description: t("Profilen viser søkeord som førte folk hit.", "Your profile shows search terms that led people here."),
    default: { owner: true, unclaimed: true },
    // T14a (dev-request 2026-10-30-rfb-eierportal-testrunde-1, punkt 8 (1)): live;
    // enforced through owner-features/enforce.ts ENFORCED_OWNER_FEATURE_KEYS.
    status: "live",
    since: "2026-11-22",
    surfaces: ["profile_html"],
  }),
  entry({
    key: "stats.public_trust", group: "stats", type: "switch",
    label: t("Vis tillitsscore offentlig", "Show trust score publicly"),
    description: t("Tillitsscoren din vises på profilen og for AI-assistenter.", "Your trust score is shown on your profile and to AI assistants."),
    default: { owner: true, unclaimed: true },
    advanced: true,
    devRequest: "2026-09-03-rfb-trust-score-offentlig-visning",
    // T14a (dev-request 2026-10-30-rfb-eierportal-testrunde-1, punkt 8 (1)): live;
    // enforced through owner-features/enforce.ts ENFORCED_OWNER_FEATURE_KEYS.
    status: "live",
    since: "2026-11-22",
    // T14a: no profile_html — the profile page never renders a trust score
    // (only the card, vCard, MCP resource and A2A info carry it).
    surfaces: ["rest_card", "vcard", "mcp_info", "a2a"],
  }),
  entry({
    key: "stats.share_partner", group: "stats", type: "switch",
    faqAnchor: "statistikk",
    label: t("Del statistikken min med samarbeidspartnere", "Share my statistics with partners"),
    description: t("Partnere du er tilknyttet kan se statistikken din i sine rapporter.", "Partners you are affiliated with can see your statistics in their reports."),
    default: { owner: false, unclaimed: false },
    consent: true,
    outward: true,
    devRequest: "2026-10-03-partner-effektrapport-per-gaard",
    surfaces: ["email:partner_report"],
  }),

  // ── Kontakt fra Rett fra Bonden ─────────────────────────────────────────
  entry({
    key: "comms.unsubscribe", group: "comms", type: "guarantee",
    faqAnchor: "personvern",
    label: t("Avmelding uten å slette profilen", "Unsubscribe without deleting the profile"),
    description: t("Du kan alltid melde deg av e-post fra oss uten at profilen slettes.", "You can always unsubscribe from our e-mails without your profile being deleted."),
    default: { owner: true, unclaimed: true },
    status: "live",
    surfaces: ["email:outreach"],
  }),
  entry({
    key: "comms.news", group: "comms", type: "switch",
    faqAnchor: "personvern",
    label: t("Nyheter og tips", "News and tips"),
    // T7: the allowlisted «Mine valg» page shows the versioned consent text
    // (news-consent.ts) in this row instead; this description stays as it is
    // because the public «For produsenter» page reads it (not allowlisted).
    description: t(
      "Om du vil ha nyheter og tips fra Rett fra Bonden på e-post. Vi lagrer svaret ditt med tidspunkt. Vi sender ingen nyhetsbrev automatisk.",
      "Whether you want news and tips from Rett fra Bonden by e-mail. We store your answer with the time. We send no newsletter automatically.",
    ),
    default: { owner: false, unclaimed: false },
    consent: true,
    outward: true,
    // S2e (principle 8): the first-login answer is this row's value. It is a
    // stored consent only: no code path sends a newsletter, so the entry
    // declares no surface (nothing for the matrix or the switch probe to
    // observe). The slice that builds a news mailing must declare
    // `email:newsletter` here and read featureOn(…, "comms.news") before sending.
    status: "live",
    since: "2026-10-28",
    surfaces: [],
  }),
  entry({
    key: "comms.beta", group: "comms", type: "switch",
    label: t("Prøv nye funksjoner først", "Try new features first"),
    description: t("Du får tilbud om å prøve nye funksjoner før andre.", "You are offered new features before others."),
    default: { owner: false, unclaimed: false },
    outward: true,
    surfaces: ["email:beta_invite"],
  }),
  entry({
    key: "comms.featured", group: "comms", type: "switch",
    faqAnchor: "mine-valg",
    label: t("Rett fra Bonden kan vise fram gården min", "Rett fra Bonden may feature my farm"),
    description: t("Vi kan omtale gården din i sosiale medier og nyhetsbrev.", "We may feature your farm on social media and in newsletters."),
    default: { owner: false, unclaimed: false },
    consent: true,
    outward: true,
    surfaces: ["job:social_media"],
  }),

  // ── Koblinger ───────────────────────────────────────────────────────────
  entry({
    key: "connect.own_ai", group: "connect", type: "switch",
    label: t("Koble til din egen AI-assistent", "Connect your own AI assistant"),
    description: t("Din egen AI-assistent kan lese og svare på bestillinger for deg.", "Your own AI assistant can read and answer orders for you."),
    default: { owner: false, unclaimed: null },
    requires: ["orders.enabled"],
    devRequest: "2026-10-21-rfb-mine-ordrer-ett-klikk-og-kjoperagent",
    surfaces: ["order_gate"],
    // T14c: approved «I dag» text (marketing-drafts/2026-11-25-rfb-eierportal-tekstpakke-t14c-i-dag.md).
    today: () => t("Din egen AI-assistent kan ikke kobles til eierportalen. Du svarer på bestillinger i e-posten eller i «Mine ordrer».", "Your own AI assistant cannot be connected to the owner portal. You answer orders in the e-mail or in “Mine ordrer”."),
  }),
];

// ═══════════════════════════════════════════════════════════════════════════
// Opplevagent gårdssalg — dev-request 2026-10-22-opplevagent-mine-valg-
// gardssalg, «v2 for Opplevagent», slice O1a («Vedlegg A — katalog for
// gårdssalg», 34 entries). Same shape, same resolver, same page component as
// RFB; `verticals: ["gardssalg"]`. No text names Rett fra Bonden (principle 9).
//
// Status in O1a — `live` only where this slice enforces the value:
//   visibility.profile  adapter ↔ the owner pause (G1 pkt 4) — every public
//                       surface already hides a paused row (gardssalg-
//                       visibility.ts), the claim lookup keeps it reachable;
//   booking.enabled     adapter ↔ experience_providers.booking_live (existing
//                       audit log + admin brake);
//   booking.pause       read by the booking gate (owner-features/gardssalg.ts
//                       gardssalgOwnerBookingPaused, featureOn): a new request
//                       via web, REST and book_gardssalg is refused, the AI
//                       discover note says «tar ikke imot forespørsler nå»,
//                       the profile stays visible;
//   booking.reminder, booking.attendance, notify.booking_email — locked on
//                       while booking.enabled is on (the reminder after N h,
//                       the attendance link and the request e-mail all exist
//                       in booking-store.ts);
//   content.guarantee, comms.unsubscribe — promises (G1 pkt 1 and 6).
// Every other entry is `coming_soon` (the «Planlagt» box, no value) until a
// slice enforces it: visibility.ai_assistants / search_engines / english /
// exact_location and contact.* need per-surface readers; booking.ai_booking
// and booking.within_hours need the booking channels to read them;
// visit.tasting has no public reader (tasting_available is not shown
// anywhere) and no bevilling check; stats.public_counts waits for the public
// threshold on the gårdssalg profile; comms.news/beta/featured have no
// first-login card and nothing that reads the consent; notify.changes /
// report / milestones until the e-mails exist.
// ═══════════════════════════════════════════════════════════════════════════

const GS_DR = "2026-10-22-opplevagent-mine-valg-gardssalg";
const GS_SINCE = "2026-10-29";
const GARDSSALG: OwnerFeatureVertical[] = ["gardssalg"];

export const GARDSSALG_OWNER_FEATURE_GROUPS: Array<{ key: OwnerFeatureGroup; label: LocalizedText }> = [
  { key: "visibility", label: { no: "Hvem kan finne deg", en: "Who can find you" } },
  { key: "contact", label: { no: "Kontaktinformasjon", en: "Contact information" } },
  { key: "booking", label: { no: "Besøk og booking", en: "Visits and booking" } },
  { key: "content", label: { no: "Innhold og oppdatering", en: "Content and updates" } },
  { key: "notify", label: { no: "Varsler til deg", en: "Notifications to you" } },
  { key: "stats", label: { no: "Statistikk og offentlige tall", en: "Statistics and public numbers" } },
  { key: "comms", label: { no: "Kontakt fra Opplevagent", en: "Contact from Opplevagent" } },
];

/** A gårdssalg entry: same defaults as `entry`, gårdssalg vertical and dev-request. */
function gsEntry(
  e: Parameters<typeof entry>[0],
): OwnerFeatureEntry {
  return entry({ verticals: GARDSSALG, since: GS_SINCE, devRequest: GS_DR, ...e });
}

/** Public gårdssalg read surfaces of a profile field (G1 pkt 5 flates). */
const GS_PROFILE_FIELD_SURFACES: OwnerFeatureSurface[] = ["profile_html", "json_ld", "mcp_search", "mcp_info", "rest_card", "a2a"];

export const GARDSSALG_OWNER_FEATURE_REGISTRY: OwnerFeatureEntry[] = [
  // ── Hvem kan finne deg ──────────────────────────────────────────────────
  gsEntry({
    key: "visibility.profile", group: "visibility", type: "switch",
    label: t("Profilen er synlig", "Profile is visible"),
    description: t(
      "Når denne er av, er profilen på pause: borte fra søk, lister, kart og AI-assistenter. Du kan slå den på igjen når som helst.",
      "When off, the profile is paused: removed from search, lists, maps and AI assistants. You can switch it back on at any time.",
    ),
    default: { owner: true, unclaimed: true },
    requires: ["visibilityOwnerControlled"],
    confirmOff: t(
      "Profilen blir borte fra søk, kart og AI-assistenter til du slår den på igjen.",
      "Your profile disappears from search, maps and AI assistants until you switch it back on.",
    ),
    surfaces: ["profile_html", "listing_html", "mcp_search", "mcp_info", "rest_card", "sitemap", "a2a"],
    storage: GARDSSALG_PROFILE_VISIBLE_ADAPTER,
    status: "live",
  }),
  gsEntry({
    key: "visibility.ai_assistants", group: "visibility", type: "switch",
    label: t("Synlig for AI-assistenter", "Visible to AI assistants"),
    description: t("AI-assistenter som ChatGPT og Claude kan finne og anbefale stedet ditt.", "AI assistants such as ChatGPT and Claude can find and recommend your place."),
    default: { owner: true, unclaimed: true },
    requires: ["visibility.profile"],
    confirmOff: t("AI-assistenter vil ikke lenger kunne anbefale deg.", "AI assistants will no longer be able to recommend you."),
    surfaces: ["mcp_search", "mcp_info", "a2a"],
  }),
  gsEntry({
    key: "visibility.search_engines", group: "visibility", type: "switch",
    label: t("Synlig i Google og Bing", "Visible in Google and Bing"),
    description: t("Søkemotorer kan vise profilsiden din i søkeresultater.", "Search engines can show your profile page in search results."),
    default: { owner: true, unclaimed: true },
    requires: ["visibility.profile"],
    surfaces: ["profile_html", "sitemap"],
  }),
  gsEntry({
    key: "visibility.english", group: "visibility", type: "switch",
    label: t("Profil på engelsk", "Profile in English"),
    description: t("Profilen vises også på engelsk (maskinoversatt). Du kan rette teksten selv.", "Your profile is also shown in English (machine-translated). You can correct the text yourself."),
    default: { owner: true, unclaimed: true },
    requires: ["visibility.profile"],
    surfaces: ["profile_html", "sitemap"],
  }),
  gsEntry({
    key: "visibility.exact_location", group: "visibility", type: "switch",
    label: t("Vis eksakt kartpunkt", "Show the exact map point"),
    description: t("Kartet viser nøyaktig hvor du er. Når den er av, vises bare kommunen.", "The map shows exactly where you are. When off, only the municipality is shown."),
    default: { owner: true, unclaimed: true },
    advanced: true,
    surfaces: ["profile_html", "listing_html", "mcp_search"],
  }),

  // ── Kontaktinformasjon ──────────────────────────────────────────────────
  gsEntry({
    key: "contact.phone", group: "contact", type: "switch",
    label: t("Vis telefonnummer", "Show phone number"),
    description: t("Telefonnummeret ditt vises på profilen og for AI-assistenter.", "Your phone number is shown on your profile and to AI assistants."),
    default: { owner: true, unclaimed: true },
    surfaces: GS_PROFILE_FIELD_SURFACES,
  }),
  gsEntry({
    key: "contact.email_mode", group: "contact", type: "choice",
    label: t("E-postadressen din", "Your e-mail address"),
    description: t("Hvordan e-postadressen din vises for besøkende og AI-assistenter.", "How your e-mail address is shown to visitors and AI assistants."),
    options: [
      { value: "show", label: t("Vis e-post", "Show e-mail") },
      { value: "protected", label: t("Skjermet mot innhøsting", "Protected against harvesting") },
      { value: "hidden", label: t("Ikke vis e-post", "Do not show e-mail") },
    ],
    default: { owner: "show", unclaimed: "show" },
    devRequest: "2026-09-09-epost-eksponering-skjerming-mot-masseinnhosting",
    surfaces: GS_PROFILE_FIELD_SURFACES,
  }),
  gsEntry({
    key: "contact.address", group: "contact", type: "choice",
    label: t("Adresse", "Address"),
    description: t("Hvor mye av adressen din som vises.", "How much of your address is shown."),
    options: [
      { value: "full", label: t("Full adresse og kartnål", "Full address and map pin") },
      { value: "place", label: t("Bare sted", "Place only") },
    ],
    default: { owner: "full", unclaimed: "full" },
    surfaces: GS_PROFILE_FIELD_SURFACES,
  }),
  // dev-request 2026-11-26-opplevagent-eier-endrer-adresse-selv, slice 1: the
  // owner writes street, postnummer and poststed on the owner portal (the map
  // point follows; services/gardssalg-owner-address.ts). A key of its own:
  // contact.address is how MUCH of the address is shown (full / place), this
  // is who may CHANGE it. Built behind GARDSSALG_OWNER_ADDRESS_EDIT_ENABLED
  // (default off; the flag in prod is Daniel's). Slice 2 (review N5 of
  // lokal#1675): the card and both POST routes already read the owner's
  // switch (owner-features/gardssalg.ts gardssalgOwnerAddressEditSwitchOn,
  // featureOn; off → no card, both POSTs 404 like the flag-off path,
  // nothing written) and the gårdssalg switch probe has its reader. Still
  // coming_soon: it flips to live only after the probe is 100 % PASS in
  // prod (protocols/owner-feature-registry.md rule 5). While coming_soon the
  // resolver gives the owner default (on) and an owner write is refused.
  // No outward send. Unclaimed: «Gjelder ikke». Skive 5 of the self-
  // registration dev-request: a self-registered sole proprietorship (ENK)
  // shows its address only after the owner confirmed it is the visiting
  // address (services/gardssalg-enk-address.ts); a save here confirms it too.
  gsEntry({
    key: "contact.address_edit", group: "contact", type: "switch",
    label: t("Endre adressen selv", "Change the address yourself"),
    description: t(
      "Du kan rette gateadresse, postnummer og poststed på eiersiden. Kartpunktet flyttes samtidig. Har du registrert et enkeltpersonforetak selv, vises adressen først når du har bekreftet at den er besøksadressen.",
      "You can correct the street address, postcode and town on the owner page. The map point moves with it. If you registered a sole proprietorship yourself, the address is shown only after you have confirmed it is the visiting address.",
    ),
    default: { owner: true, unclaimed: null },
    since: "2026-11-26",
    devRequest: "2026-11-26-opplevagent-eier-endrer-adresse-selv",
    surfaces: ["owner_portal"],
  }),
  gsEntry({
    key: "contact.booking_email", group: "contact", type: "email",
    label: t("Besøksforespørsler sendes til", "Visit requests are sent to"),
    description: t(
      "E-postadressen besøksforespørslene går til. En ny adresse gjelder når du har bekreftet den.",
      "The e-mail address visit requests go to. A new address applies once you have confirmed it.",
    ),
    nullable: true,
    default: { owner: null, unclaimed: null },
    outward: true,
    // O4-3 (dev-request 2026-11-12-opplevagent-o4-epost-og-tekster): live
    // behind GARDSSALG_NOTIFY_ADDRESS_CONFIRM_ENABLED (liveFlag; off =
    // coming_soon, the «Planlagt» row exactly as before — whileFlagOff).
    // The value is where requests go now (adapter, read only); it changes
    // only through the e-mailed link (confirmByEmail). Surfaces: the request
    // e-mail's recipient, the confirmation e-mail (OA-3 3.2), the notice to
    // the old address (3.4) and «Send bekreftelse» in «Mine valg».
    status: "live",
    liveFlag: "GARDSSALG_NOTIFY_ADDRESS_CONFIRM_ENABLED",
    whileFlagOff: { since: GS_SINCE },
    since: "2026-11-16",
    devRequest: "2026-11-12-opplevagent-o4-epost-og-tekster",
    surfaces: ["email:booking_request", "email:address_confirm", "email:address_change_notice", "owner_portal"],
    storage: GARDSSALG_NOTIFY_ADDRESS_ADAPTER,
    confirmByEmail: true,
  }),

  // ── Besøk og booking ────────────────────────────────────────────────────
  gsEntry({
    key: "booking.enabled", group: "booking", type: "switch",
    label: t("Ta imot besøk", "Accept visits"),
    description: t(
      "Gjester og AI-assistenter kan be om å komme på besøk. Uten denne får gjesten kontaktinformasjonen din i stedet.",
      "Guests and AI assistants can ask to visit you. Without it, the guest gets your contact details instead.",
    ),
    default: { owner: false, unclaimed: false },
    requires: ["verifiedOwner"],
    enableRequires: ["noBookingAdminBrake", "bookingRequestEmail"],
    confirmOn: t(
      "Du får besøksforespørsler på e-post og må svare gjesten. Du kan slå det av når som helst.",
      "You will receive visit requests by e-mail and must answer the guest. You can switch it off at any time.",
    ),
    status: "live",
    devRequest: "2026-08-08-booking-aktivering-per-produsent",
    surfaces: ["booking_gate", "profile_html", "mcp_search", "a2a", "rest_card", "email:booking_request"],
    storage: GARDSSALG_BOOKING_ENABLED_ADAPTER,
  }),
  gsEntry({
    key: "booking.pause", group: "booking", type: "switch",
    label: t("Sesongpause: ta ikke imot nye forespørsler", "Seasonal pause: do not accept new requests"),
    description: t(
      "Nye besøksforespørsler stoppes, og gjester og AI-assistenter får beskjed om at du ikke tar imot forespørsler nå. Profilen er fortsatt synlig.",
      "New visit requests are stopped, and guests and AI assistants are told you are not taking requests right now. Your profile stays visible.",
    ),
    default: { owner: false, unclaimed: null },
    requires: ["booking.enabled"],
    confirmOn: t(
      "Nye forespørsler stoppes til du slår pausen av. Forespørsler du allerede har fått, må du fortsatt svare på.",
      "New requests are stopped until you switch the pause off. Requests you already have must still be answered.",
    ),
    status: "live",
    surfaces: ["booking_gate", "mcp_search", "a2a", "rest_card"],
  }),
  gsEntry({
    key: "booking.ai_booking", group: "booking", type: "switch",
    label: t("AI-assistenter kan sende forespørsler", "AI assistants can send requests"),
    description: t("En AI-assistent kan sende en besøksforespørsel for en gjest.", "An AI assistant can send a visit request on behalf of a guest."),
    default: { owner: true, unclaimed: null },
    requires: ["booking.enabled"],
    surfaces: ["booking_gate", "mcp_search"],
  }),
  gsEntry({
    key: "booking.within_hours", group: "booking", type: "switch",
    label: t("Bare forespørsler innenfor åpningstidene", "Only requests within opening hours"),
    description: t("Forespørsler utenfor åpningstidene dine blir ikke tatt imot.", "Requests outside your opening hours are not accepted."),
    default: { owner: false, unclaimed: null },
    requires: ["booking.enabled"],
    surfaces: ["booking_gate"],
  }),
  gsEntry({
    key: "booking.reminder", group: "booking", type: "locked",
    label: t("Påminnelse om ubesvarte forespørsler", "Reminder about unanswered requests"),
    description: t("Du får en påminnelse når en forespørsel ikke er besvart.", "You get a reminder when a request has not been answered."),
    default: { owner: false, unclaimed: null },
    lockedWhen: "booking.enabled",
    status: "live",
    outward: true,
    devRequest: "2026-07-14-booking-flyt-v1",
    surfaces: ["email:booking_reminder", "job:booking_previsit"],
  }),
  gsEntry({
    key: "booking.attendance", group: "booking", type: "locked",
    label: t("Bekreft oppmøte etter besøket", "Confirm attendance after the visit"),
    description: t("Etter besøket bekrefter du med lenken i e-posten om gjesten kom.", "After the visit you confirm with the link in the e-mail whether the guest came."),
    default: { owner: false, unclaimed: null },
    lockedWhen: "booking.enabled",
    status: "live",
    devRequest: "2026-07-14-booking-flyt-v1",
    surfaces: ["email:booking_request"],
  }),
  gsEntry({
    key: "visit.tasting", group: "booking", type: "choice",
    label: t("Smaking ved besøk", "Tasting during the visit"),
    description: t(
      "Om gjestene kan smake ved besøket. Smaking krever gyldig bevilling. Opplevagent selger ikke drikke, og reglene for salg på gården er foreløpig bare et forslag.",
      "Whether guests can taste during the visit. Tasting requires a valid licence. Opplevagent does not sell drinks, and the rules for selling at the farm are only a proposal so far.",
    ),
    options: [
      { value: "none", label: t("Ingen smaking", "No tasting") },
      { value: "licensed", label: t("Smaking (med bevilling)", "Tasting (with licence)") },
    ],
    default: { owner: "none", unclaimed: "none" },
    surfaces: ["profile_html", "mcp_info"],
  }),
  gsEntry({
    key: "booking.expiry", group: "booking", type: "choice",
    label: t("Svarfrist før forespørselen utløper", "Answer deadline before the request expires"),
    description: t("Hvor lenge en forespørsel venter på svar før den utløper.", "How long a request waits for an answer before it expires."),
    options: [
      { value: "48", label: t("48 timer", "48 hours") },
      { value: "60", label: t("60 timer", "60 hours") },
      { value: "72", label: t("72 timer", "72 hours") },
    ],
    default: { owner: "60", unclaimed: null },
    requires: ["booking.enabled"],
    advanced: true,
    surfaces: ["booking_gate", "job:booking_previsit"],
  }),
  gsEntry({
    key: "booking.lead_time", group: "booking", type: "choice",
    label: t("Varsel før besøk", "Notice before a visit"),
    description: t("Hvor tidlig gjesten må be om besøket.", "How early the guest must ask for the visit."),
    options: [
      { value: "same_day", label: t("Samme dag", "Same day") },
      { value: "one_day", label: t("Dagen før", "The day before") },
      { value: "two_days", label: t("To dager før", "Two days before") },
    ],
    default: { owner: "same_day", unclaimed: null },
    requires: ["booking.enabled"],
    advanced: true,
    surfaces: ["booking_gate"],
  }),
  gsEntry({
    key: "booking.party_size", group: "booking", type: "number",
    label: t("Største gruppe", "Largest group"),
    description: t("Det største antallet personer en forespørsel kan gjelde.", "The largest number of people a request can be for."),
    min: 1, max: 50,
    default: { owner: 50, unclaimed: null },
    requires: ["booking.enabled"],
    advanced: true,
    surfaces: ["booking_gate"],
  }),

  // ── Innhold og oppdatering ──────────────────────────────────────────────
  gsEntry({
    key: "content.guarantee", group: "content", type: "guarantee",
    label: t("Det du skriver selv, overskrives aldri", "What you write yourself is never overwritten"),
    description: t(
      "Opplevagent skriver aldri over tekst du har skrevet selv. Du kan gi et felt tilbake i eierportalen.",
      "Opplevagent never overwrites text you have written yourself. You can give a field back in the owner portal.",
    ),
    default: { owner: true, unclaimed: null },
    status: "live",
    surfaces: ["job:gardssalg_content_refresh", "job:rfb_knowledge_enrich"],
  }),
  gsEntry({
    key: "content.auto_updates", group: "content", type: "choice",
    label: t("Oppdatering fra nettsiden din", "Updates from your website"),
    description: t("Hva som skjer når vi finner ny informasjon om deg på nettsiden din.", "What happens when we find new information about you on your website."),
    options: [
      { value: "suggest", label: t("Foreslå til meg", "Suggest to me") },
      { value: "never", label: t("Aldri", "Never") },
    ],
    default: { owner: "suggest", unclaimed: null },
    surfaces: ["job:gardssalg_content_refresh"],
  }),
  gsEntry({
    key: "content.photos", group: "content", type: "switch",
    label: t("Hent bilder fra nettsiden min", "Fetch photos from my website"),
    description: t("Bilder fra nettsiden din kan brukes på profilen.", "Photos from your website can be used on your profile."),
    default: { owner: false, unclaimed: false },
    consent: true,
    devRequest: "2026-07-03-gardssalg-rike-profiler-bilder-agentbooking",
    surfaces: ["job:photo_import", "profile_html"],
  }),

  // ── Varsler til deg ─────────────────────────────────────────────────────
  gsEntry({
    key: "notify.booking_email", group: "notify", type: "locked",
    label: t("Forespørsler på e-post", "Requests by e-mail"),
    description: t("Hver ny besøksforespørsel sendes til deg på e-post.", "Every new visit request is sent to you by e-mail."),
    default: { owner: false, unclaimed: null },
    lockedWhen: "booking.enabled",
    status: "live",
    outward: true,
    surfaces: ["email:booking_request"],
  }),
  gsEntry({
    key: "notify.booking_sms", group: "notify", type: "switch",
    label: t("SMS ved ny forespørsel", "Text message on a new request"),
    description: t("Du får en SMS når en ny besøksforespørsel kommer.", "You get a text message when a new visit request arrives."),
    default: { owner: false, unclaimed: null },
    requires: ["booking.enabled"],
    outward: true,
    surfaces: ["job:booking_sms"],
  }),
  gsEntry({
    key: "notify.report", group: "notify", type: "choice",
    label: t("Rapport om profilen din", "Report about your profile"),
    description: t("Visninger og «Med i AI-søk», sendt på e-post.", "Views and “In AI search”, sent by e-mail."),
    options: [
      { value: "monthly", label: t("Månedlig", "Monthly") },
      { value: "quarterly", label: t("Hvert kvartal", "Quarterly") },
      { value: "off", label: t("Aldri", "Never") },
    ],
    default: { owner: "monthly", unclaimed: "monthly" },
    outward: true,
    surfaces: ["email:owner_monthly_report"],
  }),
  gsEntry({
    key: "notify.milestones", group: "notify", type: "switch",
    label: t("Milepæler", "Milestones"),
    description: t("En e-post når profilen når 100, 500 og 1000 visninger.", "An e-mail when your profile reaches 100, 500 and 1000 views."),
    default: { owner: true, unclaimed: true },
    outward: true,
    surfaces: ["email:owner_milestone"],
  }),
  gsEntry({
    key: "notify.changes", group: "notify", type: "switch",
    label: t("Si fra når noe endres på profilen min", "Tell me when something changes on my profile"),
    description: t("En samlet e-post per dag når noe på profilen er endret av andre enn deg.", "One daily e-mail when something on your profile was changed by someone other than you."),
    default: { owner: true, unclaimed: true },
    outward: true,
    surfaces: ["email:owner_changes"],
  }),

  // ── Statistikk og offentlige tall ───────────────────────────────────────
  gsEntry({
    key: "stats.public_counts", group: "stats", type: "switch",
    label: t("Vis «Med i AI-søk» på profilen", "Show “In AI search” on the profile"),
    description: t(
      "Profilen viser hvor ofte den var med i AI-søk. Du ser alltid dine egne tall.",
      "Your profile shows how often it was in AI search. You always see your own numbers.",
    ),
    default: { owner: true, unclaimed: true },
    surfaces: ["profile_html"],
  }),
  gsEntry({
    key: "stats.share_partner", group: "stats", type: "switch",
    label: t("Del statistikken min med samarbeidspartnere", "Share my statistics with partners"),
    description: t("Partnere du er tilknyttet kan se statistikken din i sine rapporter.", "Partners you are affiliated with can see your statistics in their reports."),
    default: { owner: false, unclaimed: false },
    consent: true,
    outward: true,
    surfaces: ["email:partner_report"],
  }),

  // ── Kontakt fra Opplevagent ─────────────────────────────────────────────
  gsEntry({
    key: "comms.unsubscribe", group: "comms", type: "guarantee",
    label: t("Avmelding uten å slette profilen", "Unsubscribe without deleting the profile"),
    description: t(
      "Du kan alltid melde deg av e-post fra Opplevagent uten at profilen slettes.",
      "You can always unsubscribe from Opplevagent e-mails without your profile being deleted.",
    ),
    default: { owner: true, unclaimed: true },
    status: "live",
    surfaces: ["email:outreach"],
  }),
  gsEntry({
    key: "comms.news", group: "comms", type: "switch",
    label: t("Nyheter og tips", "News and tips"),
    description: t("Om du vil ha nyheter og tips fra Opplevagent på e-post.", "Whether you want news and tips from Opplevagent by e-mail."),
    default: { owner: false, unclaimed: false },
    consent: true,
    outward: true,
    surfaces: [],
  }),
  gsEntry({
    key: "comms.beta", group: "comms", type: "switch",
    label: t("Prøv nye funksjoner først", "Try new features first"),
    description: t("Du får tilbud om å prøve nye funksjoner før andre.", "You are offered new features before others."),
    default: { owner: false, unclaimed: false },
    outward: true,
    surfaces: ["email:beta_invite"],
  }),
  gsEntry({
    key: "comms.featured", group: "comms", type: "switch",
    label: t("Opplevagent kan vise fram stedet mitt", "Opplevagent may feature my place"),
    description: t("Vi kan omtale stedet ditt i sosiale medier og nyhetsbrev.", "We may feature your place on social media and in newsletters."),
    default: { owner: false, unclaimed: false },
    consent: true,
    outward: true,
    surfaces: ["job:social_media"],
  }),
  gsEntry({
    key: "tools.badge", group: "comms", type: "action",
    label: t("Hent «Finn oss på Opplevagent»-merke", "Get a “Find us on Opplevagent” badge"),
    description: t("Et merke du kan legge på nettsiden din, med lenke til profilen.", "A badge you can put on your website, linking to your profile."),
    default: { owner: null, unclaimed: null },
    devRequest: "2026-07-12-opplevagent-lenkeplan",
    surfaces: ["profile_html"],
  }),
];

/** The registry for a vertical (the resolver, page and API default to it). */
export function ownerFeatureRegistryFor(vertical: OwnerFeatureVertical): OwnerFeatureEntry[] {
  return vertical === "gardssalg" ? GARDSSALG_OWNER_FEATURE_REGISTRY : OWNER_FEATURE_REGISTRY;
}

/** The groups (order and labels) for a vertical. */
export function ownerFeatureGroupsFor(vertical: OwnerFeatureVertical): Array<{ key: OwnerFeatureGroup; label: LocalizedText }> {
  return vertical === "gardssalg" ? GARDSSALG_OWNER_FEATURE_GROUPS : OWNER_FEATURE_GROUPS;
}

/** The registry keys for a vertical (governance: registry keys == this list). */
export function ownerFeatureKeysFor(vertical: OwnerFeatureVertical): readonly string[] {
  return vertical === "gardssalg" ? GARDSSALG_OWNER_FEATURE_KEYS : OWNER_FEATURE_KEYS;
}

/** Thrown for a key that is not in the registry — never a silent false. */
export class UnknownOwnerFeatureError extends Error {
  constructor(public readonly key: string) {
    super(`unknown owner feature key: ${key}`);
    this.name = "UnknownOwnerFeatureError";
  }
}

export function isOwnerFeatureKey(key: unknown): key is OwnerFeatureKey {
  return typeof key === "string" && (OWNER_FEATURE_KEYS as readonly string[]).includes(key);
}

export function findOwnerFeature(key: string, registry: OwnerFeatureEntry[] = OWNER_FEATURE_REGISTRY): OwnerFeatureEntry | undefined {
  return registry.find((e) => e.key === key);
}

export function getOwnerFeature(key: string, registry: OwnerFeatureEntry[] = OWNER_FEATURE_REGISTRY): OwnerFeatureEntry {
  const e = findOwnerFeature(key, registry);
  if (!e) throw new UnknownOwnerFeatureError(key);
  return e;
}

/**
 * The status an entry has at run time: `coming_soon` while its liveFlag is
 * not on ("1"/"true"), otherwise `status`. Every run-time reader (resolver,
 * page, owner API, interest, /for-produsenter) asks this, never `status`.
 */
export function ownerFeatureStatus(e: OwnerFeatureEntry, env: NodeJS.ProcessEnv = process.env): OwnerFeatureStatus {
  if (e.liveFlag && !envFlagOn(env, e.liveFlag)) return "coming_soon";
  if (!alsoFlagsOn(e, env)) return "coming_soon";
  return e.status;
}

/**
 * The entry as it applies now: while its flag (whileFlagOffFlag, else
 * liveFlag) is off, with the pre-live default / options / since /
 * description (whileFlagOff), so a flag-off answer is the one from before.
 * Otherwise the entry itself.
 */
/**
 * B2b-3 (dev-request 2026-10-28-rfb-bestillinger-fra-start-til-slutt-for-eier):
 * the `products.stock_check` description for a producer with the soft-expiry
 * rule active (flag AND allowlist). Chosen per producer at render time in
 * «Mine valg» (page.ts); the registry entry keeps the description for the
 * rule off.
 */
export const STOCK_CHECK_SOFT_EXPIRY_DESCRIPTION: LocalizedText = t(
  "Vi sier fra før lagerstatusen på en vare ikke lenger er bekreftet nylig. Da ser kundene datoen for siste bekreftelse. Du får høyst én e-post hver 14. dag.",
  "We let you know before the stock status of an item is no longer recently confirmed; customers then see the date it was last confirmed. You get at most one e-mail every 14 days.",
);

export function ownerFeatureEntryForEnv(e: OwnerFeatureEntry, env: NodeJS.ProcessEnv = process.env): OwnerFeatureEntry {
  const flag = e.whileFlagOffFlag ?? e.liveFlag;
  const off = (!!flag && !envFlagOn(env, flag)) || (!e.whileFlagOffFlag && !alsoFlagsOn(e, env));
  return e.whileFlagOff && off ? { ...e, ...e.whileFlagOff } : e;
}

/** A `choice` entry's options an owner may pick (hidden ones left out), in registry order. */
export function visibleOwnerFeatureOptions(e: OwnerFeatureEntry): Array<{ value: string; label: LocalizedText }> {
  return (e.options || []).filter((o) => !o.hidden).map((o) => ({ value: o.value, label: o.label }));
}
