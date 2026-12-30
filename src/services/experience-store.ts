// ─── Experience Store — Phase 7 (Skjer) ─────────────────────────────
//
// CRUD + discovery for the experiences marketplace. ALL queries hit
// /data/experiences.db via getDb('experiences') — NEVER references the
// rfb `agents` table or the dental DB.
//
// Mirrors the conventions of src/services/dental-store.ts:
//   - better-sqlite3 prepared statements
//   - uuid for primary keys
//   - Zod for input validation
//   - JSON-array fields stored as TEXT
//
// HARVEST-FIRST: experiences are created first (from curated sources),
// provider_id is attached later by the Brreg-matcher. discoverExperiences()
// only surfaces rows that are verified + provider brreg_active + confidence>=medium.

import { v4 as uuid } from "uuid";
import { z } from "zod";
import { getDb } from "../database/db-factory";
import { fylkeEquivalents, normaliseFylke } from "./norway-fylke";
import { drinkWordProducerTypes } from "./drink-taxonomy";
import { fillFylkeFromKommune } from "./gardssalg-fylke-from-kommune";
import { gardssalgVisibleSql, type GardssalgSurface } from "./gardssalg-visibility";
import { utenDobleSql } from "./opplevagent-gamle-sider";
import {
  publicExperienceRow, publicProviderRow, storedSlugsForPublicSlug, withheldExperienceIds, withheldProviderIds,
} from "./experience-organic-public";
import { gardssalgEnkAddressHiddenSql, gardssalgPublicAddressColumnSql, maskGardssalgEnkAddress } from "./gardssalg-enk-address";
// dev-request 2026-08-18-gardssalg-set-contact-phone: reuse the SAME write-time
// phone guard the rfb `agent_knowledge` write path already uses (dev-request
// 2026-07-28-rfb-kontaktekstraksjon-orgnr-som-telefon) instead of inventing a
// second phone-shape check for this vertical — see applyGardssalgSetContactPhone
// below for why.
import { validatePhoneForWrite } from "./contact-normalizer";
import { verifyOwnerRequest, type OwnerRequestContext } from "./cs-owner-request";
import { verifyOwnerPortalWrite, type OwnerPortalWriteContext } from "./gardssalg-owner-portal-write";
import { isPlausibleNorwayCoord } from "./geo-distance";
// dev-request 2026-08-19-kursjustering-drikkefunnel-llm-og-supply, Grep 5b:
// the shared LLM-judge + deterministic-backstop gate (mirrors lokal#655's
// marketplace.ts pattern) that now stands in front of every contact-field
// write this file makes — see gateContactCandidates' own doc comment.
import { gateContactCandidates } from "./contact-candidate-judge";
// dev-request 2026-08-19-kursjustering-drikkefunnel-llm-og-supply, Grep 2b:
// applyGardssalgSetContentField (below) reuses the SAME objective-defect
// classifier the quality-update lever already gates candidates with, rather
// than inventing a second, parallel quality bar for the admin write path.
//
// NB — this is a deliberate module CYCLE: gardssalg-quality-update.ts imports
// isGardssalgFieldOwnerLocked from this file (owner-lock policy A lives here,
// defect/margin policy B+C lives there). It is safe under CommonJS because
// neither side touches the other at MODULE-INIT time — both only call across
// the boundary from inside function bodies, by which point both modules are
// fully evaluated. The alternative (duplicating the classifier here, or
// moving the owner-lock helper) would either fork the policy or churn every
// existing caller, so the cycle is the smaller cost.
import {
  classifyGardssalgFieldDefect,
  type GardssalgDefectType,
  type GardssalgQualityFieldName,
  // dev-request 2026-08-29-gardssalg-set-address: the `adresse` counterpart
  // to classifyGardssalgFieldDefect above — see its own doc comment
  // (gardssalg-quality-update.ts) for why `adresse` is deliberately kept out
  // of the GardssalgQualityFieldName closed union rather than widened into
  // it.
  classifyGardssalgAddressDefect,
} from "./gardssalg-quality-update";
// dev-request 2026-07-18-gardssalg-profilkvalitet-foer-outreach, slice 2 —
// reuse the same quality-bar predicate the homepage-content extractor already
// gates candidates with, so applyGardssalgProviderContent() can tell "thin"
// existing content from decent existing content before deciding to replace it.
//
// dev-request 2026-07-20-gardssalg-kvalitetsgate-redesign, slice 2/3/4: this
// gårdssalg-specific gate now uses meetsAboutCheapBar (the cheap, universal
// prefilter — length/mangled-Unicode/boilerplate/Norwegian-check) instead of
// the full meetsAboutQualityBar. By the time a candidate value reaches this
// module, the route's meetsGardssalgAboutQualityBar() cascade
// (routes/opplevelser.ts) has ALREADY run the cheap prefilter + the new LLM
// judge on it — so re-applying the OLD nav-menu-leakage/umbrella-membership
// regex heuristic here would silently re-impose the very heuristic layer
// this dev-request retires for gårdssalg, potentially re-rejecting a
// candidate the LLM judge already approved. Using the cheap-only bar here
// keeps this module's own defense-in-depth check (currentValue "already
// decent" / candidate "itself thin") without depending on the retired
// heuristic. meetsAboutQualityBar itself is UNCHANGED and still used as-is
// by admin-knowledge.ts's unrelated homepage-refresh vertical.
import { meetsAboutCheapBar } from "./search-enrich";
import { buildGardssalgProvenanceSummary, type ProvenanceSummary } from "./cross-source-validator";
// dev-request 2026-07-21-opplevagent-norske-tegn-encoding, criterion 3 —
// mojibake DETECTION (never used to mutate text directly — see
// scanGardssalgProviderRowForMojibake/selectGardssalgMojibakeCandidates
// below and the admin backfill route in routes/opplevelser.ts).
import { containsMojibake, mojibakeSnippet } from "./search-enrich";
import { deriveExperienceTags, type ExperienceTag, type TaggableExperience } from "./experience-tags";
import { haversineDistanceKm } from "./geocoding-service";
import { NORWAY_BBOX } from "./geo-distance";
// dev-request 2026-07-18-gardssalg-profilkvalitet-foer-outreach, slice 5b —
// reuse the SAME diacritic-fold/lowercase normaliser findOrgnumberByName's
// own name-matching already uses, for the poststed EXACT-match comparison in
// gardssalgOrgnrPostalCorroborated below (never a raw substring test — see
// that function's doc comment for why).
import { normaliseName } from "./brreg-client";
// slice 5d — reuse the curated directory/aggregator host classifier + URL→host
// parser (single source of truth, dev-request 2026-07-19-agg-website-leak).
// registrableDomain: dev-request 2026-07-29-blacklist-backfill-og-
// berikelsestriage, slice 2 — the per-field homepage-provenance screen
// (isContentFieldHomepageSourced below) needs the SAME eTLD+1 comparison
// GET /admin/providers/recently-enriched already uses, not a second
// reimplementation.
// collapseDomain: dev-request 2026-09-14-svarteliste-navnematch-bommer-pa-
// listenavn-varianter — getProviderByDomain() (below) needs the SAME
// hyphen-insensitive eTLD+1 comparison PR-126 already established for
// cross-source domain equivalence, not a second reimplementation.
import { isDirectoryOrAggregatorHost, hostFromUrlLike, registrableDomain, collapseDomain, domainsEquivalent, FREE_MAIL_DOMAINS } from "./cross-source-validator";

// dev-request 2026-10-10-opplevagent-adressekontroll-leser-epost-kilde:
// true when `sourceUrl` is on the same (or an equivalent) registrable domain
// as the provider's own website. Fail closed on missing/unparseable input.
export function isSourceOnWebsiteDomain(sourceUrl: string | null | undefined, hjemmeside: string | null | undefined): boolean {
  if (!sourceUrl || !sourceUrl.trim() || !hjemmeside || !hjemmeside.trim()) return false;
  const srcHost = hostFromUrlLike(sourceUrl);
  const siteHost = hostFromUrlLike(hjemmeside);
  if (!srcHost || !siteHost) return false;
  return domainsEquivalent(registrableDomain(srcHost), registrableDomain(siteHost));
}
// dev-request 2026-08-17-forsyningskjede-samarbeid-og-kvalitetsoppdatering,
// Skive 1: the shared provider_work_queue hand-off table between the
// sweep/berikelse/discovery gårdssalg pipelines — used here only to
// prioritize discovery's own provider selection (see
// selectGardssalgProvidersForWebsiteDiscovery below).
import { listPendingProviderWorkQueue } from "./provider-work-queue";
// dev-request 2026-07-21-gardssalg-soekebasert-nettsidefunn — search-based
// website-discovery candidate source. BraveResult is the shape braveSearch()
// already returns; only the TYPE is needed here (the pure host-extraction
// helper below never calls braveSearch itself — the route wires the real
// network call, see routes/opplevelser.ts).
import type { BraveResult } from "./search-enrich";
import {
  findExistingCandidateMatch,
  scoreExperienceRichness,
  titleSimilarity,
  CONTENT_TRANSFER_SIMILARITY_MIN,
  type DedupCandidateRow,
  type ExperienceRichnessInput,
} from "./experience-dedup";
export {
  runDedupPass,
  scoreExperienceRichness,
  pickCanonical,
  titlesMatch,
  normalizeExperienceTitle,
  groupDuplicateCandidates,
  type DedupCandidateRow,
  type DedupPassResult,
} from "./experience-dedup";
import { shouldNoindexExperience, type ProduktByCellStats } from "./experience-indexability";
import { matDrikkeCategorySql } from "./experience-scope";
import { NOT_AN_EXPERIENCE } from "./opplevagent-ikke-opplevelse";
import { drinkWordIn, isKnownActivityWord, isWholeWordStart, searchWordVariants } from "./opplevagent-search-words";
import { kommunePoint, placeAreaIn, placePoint } from "./norway-place-points";
import { foreignPlaceIn } from "./outside-norway";

const VERTICAL = "experiences";

// ─── Enums / shared ─────────────────────────────────────────────────
const VerificationStatusSchema = z.enum([
  "pending_verify",
  "verified",
  "needs_review",
  "rejected",
]);
const IndoorOutdoorSchema = z.enum(["indoor", "outdoor", "both"]);
const ConfidenceSchema = z.enum(["high", "medium", "low"]);

// ─── Provider schema ────────────────────────────────────────────────
export const ProviderSchema = z.object({
  id: z.string().optional(),
  org_nr: z.string().optional().nullable(),
  navn: z.string().min(1),
  postnummer: z.string().optional().nullable(),
  poststed: z.string().optional().nullable(),
  fylke: z.string().optional().nullable(),
  kommune: z.string().optional().nullable(),
  kommunenummer: z.string().optional().nullable(),
  adresse: z.string().optional().nullable(),
  lat: z.number().optional().nullable(),
  lon: z.number().optional().nullable(),
  telefon: z.string().optional().nullable(),
  mobil: z.string().optional().nullable(),
  epost: z.string().email().optional().nullable(),
  hjemmeside: z.string().optional().nullable(),
  antall_ansatte: z.number().int().nonnegative().optional().nullable(),
  organisasjonsform: z.string().optional().nullable(),
  registreringsdato: z.string().optional().nullable(),
  naeringskode: z.string().optional().nullable(),
  provider_type: z.string().optional().nullable(),
  brreg_verified: z.union([z.literal(0), z.literal(1)]).optional(),
  brreg_active: z.union([z.literal(0), z.literal(1)]).optional().nullable(),
  is_umbrella_member: z.union([z.literal(0), z.literal(1)]).optional(),
  source: z.string().optional().nullable(),
  confidence: ConfidenceSchema.optional().nullable(),
  enrichment_state: z.string().optional(),
  verification_status: VerificationStatusSchema.optional(),
});
export type Provider = z.infer<typeof ProviderSchema>;

// ─── Experience schema ──────────────────────────────────────────────
export const ExperienceSchema = z.object({
  id: z.string().optional(),
  provider_id: z.string().optional().nullable(),
  provider_match_status: z.enum(["unmatched", "matched", "ambiguous"]).optional(),
  title: z.string().min(1),
  // Norwegian display title (dev-request 2026-07-04-opplevagent-dedup-og-
  // norske-titler, item 2): LLM-generated natural Norwegian title, backfilled
  // via POST /admin/experiences-title-no-backfill (routes/opplevelser.ts) —
  // never set by createExperience(). NULL means "not backfilled yet"; every
  // render path falls back to `title` when NULL.
  title_no: z.string().optional().nullable(),
  slug: z.string().optional().nullable(),
  description: z.string().optional().nullable(),
  // dev-request 2026-09-02-experiences-beskrivelsesnivaa-kort-og-kildetro:
  // "faktalinje" when `description` was written by the short structured-facts
  // tier (routes/opplevelser.ts's experiences-description-enrichment writer)
  // rather than sourced from the provider's own homepage; NULL for every
  // other row (blank, hand-authored, harvested, or the higher-trust
  // `kildetro` tier). Computed at READ time from content_field_evidence's
  // existing sentinel — no dedicated DB column, no write path ever sets this
  // field directly (see hydrateExperience below). Never set by
  // createExperience()/applyExperienceContent(), exactly like title_no isn't.
  description_kind: z.enum(["faktalinje"]).optional().nullable(),
  category: z.string().optional().nullable(),
  subcategory: z.string().optional().nullable(),
  activity_tags: z.array(z.string()).optional(),
  season: z.array(z.string()).optional(),
  indoor_outdoor: IndoorOutdoorSchema.optional().nullable(),
  weather_dependent: z.union([z.literal(0), z.literal(1)]).optional().nullable(),
  physical_intensity: z.enum(["low", "medium", "high"]).optional().nullable(),
  duration_min: z.number().int().optional().nullable(),
  duration_max: z.number().int().optional().nullable(),
  group_min: z.number().int().optional().nullable(),
  group_max: z.number().int().optional().nullable(),
  age_suitability: z.enum(["all", "family", "adults", "kids"]).optional().nullable(),
  min_age: z.number().int().optional().nullable(),
  price_band: z.string().optional().nullable(),
  price_from: z.number().int().optional().nullable(),
  price_unit: z.string().optional().nullable(),
  languages: z.array(z.string()).optional(),
  accessibility: z.array(z.string()).optional(),
  booking_url: z.string().optional().nullable(),
  booking_type: z.enum(["instant", "request", "external", "none"]).optional().nullable(),
  loc_lat: z.number().optional().nullable(),
  loc_lon: z.number().optional().nullable(),
  // How loc_lat/loc_lon was derived — 'address' (precise, geocoded from the
  // provider's street address) vs 'kommune' (approximate, a municipality
  // centroid). Added in PR #207 (item-1, near-me search backfill worker).
  // NULL means the row has no location at all yet.
  geo_precision: z.enum(["address", "kommune"]).optional().nullable(),
  meeting_point: z.string().optional().nullable(),
  kommune: z.string().optional().nullable(),
  fylke: z.string().optional().nullable(),
  discovery_source: z.string().optional().nullable(),
  content_source: z.string().optional().nullable(),
  evidence_url: z.string().optional().nullable(),
  confidence: ConfidenceSchema.optional().nullable(),
  enrichment_state: z.string().optional(),
  verification_status: VerificationStatusSchema.optional(),
  seasonal_valid_from: z.string().optional().nullable(),
  seasonal_valid_to: z.string().optional().nullable(),
});
export type Experience = z.infer<typeof ExperienceSchema>;

// ─── Discovery filter ───────────────────────────────────────────────
// lat/lng/radius_km/sort — dev-request 2026-07-04-opplevagent-naer-meg-geosok,
// item 2 (near-me search). All four are optional and additive: omitting them
// produces byte-identical behavior to before this filter existed. `lat`/`lng`
// are the caller's origin point; when both are given, discoverExperiences()
// only returns rows with a real geocoded location (geo_precision NOT NULL —
// never fabricates a distance for an ungeocoded row), attaches a rounded
// `distance_km` to each result, and sorts ascending by distance (the only
// sort `sort:"distance"` can mean — it is accepted as an explicit, documented
// request for that same behavior, which is otherwise already the default the
// moment an origin is given).
/** At most this many DiscoverFilter.text_terms (interpretDiscoverQuery keeps the first ones). */
export const MAX_TEXT_TERMS = 6;
/** Longest DiscoverFilter.text_terms word, in characters; a longer token is no search word. */
export const MAX_TEXT_TERM_LENGTH = 40;

const DiscoverFilterBaseSchema = z.object({
  fylke: z.string().optional(),
  kommune: z.string().optional(),
  // Multi-kommune expansion of a curated tourist-region name (dev-request
  // 2026-09-21-opplevagent-discovery-regionnavn-utenfor-kommune-fylke) — set
  // internally by experiences-a2a.ts's parseExperiencesIntent() when a query
  // names a region like "Lofoten" instead of an exact kommune/fylke. Purely
  // additive alongside `kommune` above (never replaces it): an ordinary
  // single-kommune filter is entirely unaffected. See buildKommuneInClause()
  // below for how this drives the SQL WHERE-builder.
  kommuner: z.array(z.string()).optional(),
  // Several fylker at once: a landsdel ("Nord-Norge") read from
  // discover_experiences' free-text `query` (LANDSDEL_TO_FYLKER in
  // experiences-query-intent.ts, dev-request 2026-10-16-opplevagent-mcp-
  // fritekst-query). Each fylke matches with its reform-era spellings, as
  // `fylke` does. Additive: no transport takes it as an argument.
  fylker: z.array(z.string()).optional(),
  category: z.string().optional(),
  // The categories a free text says no to («uten museum»), read by
  // interpretDiscoverQuery(). Never relaxed (not in RELAX_ORDER), and no
  // transport takes it as an argument. Omitted → byte-identical query.
  not_categories: z.array(z.string()).optional(),
  indoor_outdoor: IndoorOutdoorSchema.optional(),
  weather: z.enum(["rain", "snow", "clear", "any"]).optional(),
  season: z.string().optional(),               // 'summer' | 'winter' | ...
  group_size: z.number().int().positive().optional(),
  age: z.number().int().nonnegative().optional(),
  max_price: z.number().int().positive().optional(),
  duration_max: z.number().int().positive().optional(),
  language: z.string().optional(),
  lat: z.number().min(-90).max(90).optional(),
  lng: z.number().min(-180).max(180).optional(),
  radius_km: z.number().positive().max(5000).optional(),
  sort: z.enum(["distance"]).optional(),
  // Free-text search words (dev-request 2026-10-16-opplevagent-mcp-fritekst-
  // query, S2): the words of discover_experiences' `query` that are no place,
  // category, season, weather or stopword — set by interpretDiscoverQuery()
  // (experiences-query-intent.ts). Every term must hit title, title_no,
  // description or subcategory (SEARCH_SYNONYMS-expanded); rows with the
  // terms in the title rank first. Relaxed first, and gradually: rows with
  // fewer of the terms before none (discoverExperiencesRelaxed). Additive:
  // omitted, the query is byte-identical to before.
  text_terms: z.array(z.string().min(1).max(MAX_TEXT_TERM_LENGTH)).max(MAX_TEXT_TERMS).optional(),
  // dev-request 2026-12-05-chatgpt-verktoy-gjentatte-kall-og-nytt-siden-
  // filter, S2 (Opplevagent): discover_experiences' `added_since`, already
  // validated by parseMcpAddedSince() and passed as an ISO instant
  // (toISOString()). Set → only rows whose experiences.created_at is at or
  // after it, newest first (the usual ranking breaks ties). created_at is when
  // the row became public for the main insert path: POST /admin/bulk-load
  // decides verification_status at INSERT (verified, or needs_review). A row
  // promoted out of quarantine later has no visible-since column, so it can
  // only be left out, never wrongly shown — the publish gate is unchanged.
  // Never relaxed (not in RELAX_ORDER). Omitted → byte-identical query.
  added_since: z.string().optional(),
});
export const DiscoverFilterSchema = DiscoverFilterBaseSchema.refine(
  (f) => (f.lat === undefined) === (f.lng === undefined),
  { message: "lat and lng must both be provided together", path: ["lat"] }
);
export type DiscoverFilter = z.infer<typeof DiscoverFilterBaseSchema>;

// ─── Helpers ────────────────────────────────────────────────────────
function jsonOrNull(arr: string[] | undefined): string | null {
  if (!arr || arr.length === 0) return null;
  return JSON.stringify(arr);
}
function parseJsonArray(value: unknown): string[] {
  if (!value || typeof value !== "string") return [];
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed.map(String) : [];
  } catch {
    return [];
  }
}
function slugify(s: string): string {
  return s
    .toLowerCase()
    .replace(/æ/g, "ae").replace(/ø/g, "o").replace(/å/g, "a")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/(^-|-$)/g, "")
    .slice(0, 80);
}

// Additive-only cross-cutting filter tags (Daniel dev-request, 2026-07):
// derived from fields that already exist on the row — see experience-tags.ts.
// No schema change; computed at read time and attached to every hydrated
// experience so discoverExperiences()/getExperienceById()/
// getPublishedExperienceBySlug() callers get it for free.
// Only public reads hydrate, so an unverified organic claim is withheld here.
function hydrateExperience(stored: Record<string, unknown>): Experience & { id: string; tags: ExperienceTag[] } {
  const row = publicExperienceRow(stored, getDb(VERTICAL));
  const base = {
    id: row.id as string,
    provider_id: (row.provider_id as string | null) ?? null,
    provider_match_status: (row.provider_match_status as Experience["provider_match_status"]) ?? "unmatched",
    title: row.title as string,
    title_no: (row.title_no as string | null) ?? null,
    slug: (row.slug as string | null) ?? null,
    description: (row.description as string | null) ?? null,
    description_kind: descriptionKindOf(row.content_field_evidence as string | null | undefined),
    category: (row.category as string | null) ?? null,
    subcategory: (row.subcategory as string | null) ?? null,
    activity_tags: parseJsonArray(row.activity_tags),
    season: parseJsonArray(row.season),
    indoor_outdoor: (row.indoor_outdoor as Experience["indoor_outdoor"]) ?? null,
    weather_dependent: (row.weather_dependent as 0 | 1 | null) ?? null,
    physical_intensity: (row.physical_intensity as Experience["physical_intensity"]) ?? null,
    duration_min: (row.duration_min as number | null) ?? null,
    duration_max: (row.duration_max as number | null) ?? null,
    group_min: (row.group_min as number | null) ?? null,
    group_max: (row.group_max as number | null) ?? null,
    age_suitability: (row.age_suitability as Experience["age_suitability"]) ?? null,
    min_age: (row.min_age as number | null) ?? null,
    price_band: (row.price_band as string | null) ?? null,
    price_from: (row.price_from as number | null) ?? null,
    price_unit: (row.price_unit as string | null) ?? null,
    languages: parseJsonArray(row.languages),
    accessibility: parseJsonArray(row.accessibility),
    booking_url: (row.booking_url as string | null) ?? null,
    booking_type: (row.booking_type as Experience["booking_type"]) ?? null,
    loc_lat: (row.loc_lat as number | null) ?? null,
    loc_lon: (row.loc_lon as number | null) ?? null,
    geo_precision: (row.geo_precision as Experience["geo_precision"]) ?? null,
    meeting_point: (row.meeting_point as string | null) ?? null,
    kommune: (row.kommune as string | null) ?? null,
    fylke: (row.fylke as string | null) ?? null,
    discovery_source: (row.discovery_source as string | null) ?? null,
    content_source: (row.content_source as string | null) ?? null,
    evidence_url: (row.evidence_url as string | null) ?? null,
    confidence: (row.confidence as Experience["confidence"]) ?? null,
    enrichment_state: (row.enrichment_state as string) ?? "raw",
    verification_status: (row.verification_status as Experience["verification_status"]) ?? "pending_verify",
    seasonal_valid_from: (row.seasonal_valid_from as string | null) ?? null,
    seasonal_valid_to: (row.seasonal_valid_to as string | null) ?? null,
  };
  return { ...base, tags: deriveExperienceTags(base) };
}

// ─── Providers ──────────────────────────────────────────────────────
export function createProvider(input: Provider): string {
  const p = ProviderSchema.parse(input);
  const id = p.id ?? uuid();
  const db = getDb(VERTICAL);
  db.prepare(`
    INSERT INTO experience_providers (
      id, org_nr, navn, postnummer, poststed, fylke, kommune, kommunenummer,
      adresse, lat, lon, telefon, mobil, epost, hjemmeside,
      antall_ansatte, organisasjonsform, registreringsdato, naeringskode, provider_type,
      brreg_verified, brreg_active, is_umbrella_member, source, confidence,
      enrichment_state, verification_status
    ) VALUES (
      @id, @org_nr, @navn, @postnummer, @poststed, @fylke, @kommune, @kommunenummer,
      @adresse, @lat, @lon, @telefon, @mobil, @epost, @hjemmeside,
      @antall_ansatte, @organisasjonsform, @registreringsdato, @naeringskode, @provider_type,
      @brreg_verified, @brreg_active, @is_umbrella_member, @source, @confidence,
      @enrichment_state, @verification_status
    )
  `).run({
    id, org_nr: p.org_nr ?? null, navn: p.navn,
    postnummer: p.postnummer ?? null, poststed: p.poststed ?? null,
    // dev-request 2026-10-01-opplevagent-fylke-fra-kommune: fill-only — a set
    // fylke is kept as-is; a blank one is filled from kommune/kommunenummer
    // via resolveFylke2024 (needs_review => stays null, never guessed).
    fylke: fillFylkeFromKommune({ fylke: p.fylke, kommune: p.kommune, kommunenummer: p.kommunenummer }),
    kommune: p.kommune ?? null, kommunenummer: p.kommunenummer ?? null, adresse: p.adresse ?? null,
    lat: p.lat ?? null, lon: p.lon ?? null, telefon: p.telefon ?? null, mobil: p.mobil ?? null,
    epost: p.epost ?? null, hjemmeside: p.hjemmeside ?? null,
    antall_ansatte: p.antall_ansatte ?? null, organisasjonsform: p.organisasjonsform ?? null,
    registreringsdato: p.registreringsdato ?? null, naeringskode: p.naeringskode ?? null,
    provider_type: p.provider_type ?? null,
    brreg_verified: p.brreg_verified ?? 0, brreg_active: p.brreg_active ?? null,
    is_umbrella_member: p.is_umbrella_member ?? 0, source: p.source ?? null,
    confidence: p.confidence ?? null, enrichment_state: p.enrichment_state ?? "raw",
    verification_status: p.verification_status ?? "pending_verify",
  });
  return id;
}

export function getProviderByOrgnr(orgnr: string): Record<string, unknown> | null {
  const db = getDb(VERTICAL);
  return (db.prepare("SELECT * FROM experience_providers WHERE org_nr = ?").get(orgnr) as Record<string, unknown>) ?? null;
}

/** Stamp Brreg verification result onto a provider (verifier role). */
export function setBrregVerification(providerId: string, active: 0 | 1, orgnr?: string): boolean {
  const db = getDb(VERTICAL);
  const res = db.prepare(`
    UPDATE experience_providers
    SET brreg_verified = 1, brreg_active = @active, org_nr = COALESCE(@orgnr, org_nr),
        brreg_checked_at = datetime('now'), updated_at = datetime('now')
    WHERE id = @id
  `).run({ id: providerId, active, orgnr: orgnr ?? null });
  return res.changes > 0;
}

/** Stamp a provider as having an unresolved Brreg name collision (verifier role). */
export function flagNameCollision(providerId: string): boolean {
  const db = getDb(VERTICAL);
  const res = db.prepare(`
    UPDATE experience_providers
    SET name_collision = 1, updated_at = datetime('now')
    WHERE id = ?
  `).run(providerId);
  return res.changes > 0;
}

// ─── Experiences ────────────────────────────────────────────────────
export function createExperience(input: Experience): string {
  const e = ExperienceSchema.parse(input);
  const id = e.id ?? uuid();
  const slug = e.slug ?? `${slugify(e.title)}--${(e.provider_id ?? id).slice(0, 8)}`;
  const db = getDb(VERTICAL);

  // dev-request 2026-07-29-blacklist-backfill-og-berikelsestriage, slice 2
  // FIX-UP (post-approval defect, independent review): mirror
  // applyExperienceContent's per-field provenance discipline at INSERT time
  // too, not just on UPDATE. Every createExperience() call site today is
  // either a harvest/bulk-load ingest (POST /admin/bulk-load's new-experience
  // branch, bulkInsertExperiences()'s new-row branch above) or a hand-curated
  // admin entry (POST /api/opplevelser) — NONE of them is "we just fetched
  // and verified the provider's own homepage" the way the twice-daily
  // content-refresh writer is; that writer only ever UPDATEs an existing row
  // via applyExperienceContent. So a brand-new row's content fields deserve
  // exactly the same provenance discipline applyExperienceContent already
  // applies on every write it makes — including its own bulk-load/re-harvest
  // MATCH branches two call sites away, which already stamp
  // harvestProvenanceOf(evidence_url) unconditionally for whatever they
  // write. Before this fix, content_field_evidence stayed NULL forever on a
  // freshly-inserted row, and isContentFieldHomepageSourced's "no evidence
  // entry -> unknown, keep as homepage-sourced" default silently classified
  // every such provider as `done` for enrichment-selection purposes —
  // reopening the exact bug this slice exists to fix, just relocated from
  // the UPDATE path to the INSERT path. Only fields that actually carry a
  // non-blank value in THIS insert get a provenance entry; a genuinely blank
  // field needs none — isContentFieldHomepageSourced already treats blank as
  // "not homepage content" on its own, independent of evidence.
  const CONTENT_PROVENANCE_FIELDS: Array<[string, unknown]> = [
    ["description", e.description],
    ["category", e.category],
    ["subcategory", e.subcategory],
    ["activity_tags", e.activity_tags && e.activity_tags.length ? e.activity_tags : null],
    ["season", e.season && e.season.length ? e.season : null],
    ["indoor_outdoor", e.indoor_outdoor],
    ["duration_min", e.duration_min],
    ["price_from", e.price_from],
    ["booking_url", e.booking_url],
  ];
  const nonBlankContentFields = CONTENT_PROVENANCE_FIELDS.filter(
    ([, v]) => v !== null && v !== undefined && String(v).trim() !== ""
  );
  let contentFieldEvidence: string | null = null;
  if (nonBlankContentFields.length > 0) {
    const stampUrl = harvestProvenanceOf(e.evidence_url);
    const evidence: Record<string, string> = {};
    for (const [field] of nonBlankContentFields) evidence[field] = stampUrl;
    contentFieldEvidence = JSON.stringify(evidence);
  }

  db.prepare(`
    INSERT INTO experiences (
      id, provider_id, provider_match_status, title, slug, description,
      category, subcategory, activity_tags, season, indoor_outdoor, weather_dependent,
      physical_intensity, duration_min, duration_max, group_min, group_max,
      age_suitability, min_age, price_band, price_from, price_unit,
      languages, accessibility, booking_url, booking_type,
      loc_lat, loc_lon, geo_precision, meeting_point, kommune, fylke,
      discovery_source, content_source, evidence_url, confidence,
      enrichment_state, verification_status, seasonal_valid_from, seasonal_valid_to,
      content_field_evidence
    ) VALUES (
      @id, @provider_id, @provider_match_status, @title, @slug, @description,
      @category, @subcategory, @activity_tags, @season, @indoor_outdoor, @weather_dependent,
      @physical_intensity, @duration_min, @duration_max, @group_min, @group_max,
      @age_suitability, @min_age, @price_band, @price_from, @price_unit,
      @languages, @accessibility, @booking_url, @booking_type,
      @loc_lat, @loc_lon, @geo_precision, @meeting_point, @kommune, @fylke,
      @discovery_source, @content_source, @evidence_url, @confidence,
      @enrichment_state, @verification_status, @seasonal_valid_from, @seasonal_valid_to,
      @content_field_evidence
    )
  `).run({
    id, provider_id: e.provider_id ?? null,
    provider_match_status: e.provider_match_status ?? "unmatched",
    title: e.title, slug, description: e.description ?? null,
    category: e.category ?? null, subcategory: e.subcategory ?? null,
    activity_tags: jsonOrNull(e.activity_tags), season: jsonOrNull(e.season),
    indoor_outdoor: e.indoor_outdoor ?? null, weather_dependent: e.weather_dependent ?? null,
    physical_intensity: e.physical_intensity ?? null,
    duration_min: e.duration_min ?? null, duration_max: e.duration_max ?? null,
    group_min: e.group_min ?? null, group_max: e.group_max ?? null,
    age_suitability: e.age_suitability ?? null, min_age: e.min_age ?? null,
    price_band: e.price_band ?? null, price_from: e.price_from ?? null, price_unit: e.price_unit ?? null,
    languages: jsonOrNull(e.languages), accessibility: jsonOrNull(e.accessibility),
    booking_url: e.booking_url ?? null, booking_type: e.booking_type ?? null,
    loc_lat: e.loc_lat ?? null, loc_lon: e.loc_lon ?? null, geo_precision: e.geo_precision ?? null,
    meeting_point: e.meeting_point ?? null,
    kommune: e.kommune ?? null, fylke: e.fylke ?? null,
    discovery_source: e.discovery_source ?? null, content_source: e.content_source ?? null,
    evidence_url: e.evidence_url ?? null, confidence: e.confidence ?? null,
    enrichment_state: e.enrichment_state ?? "raw",
    verification_status: e.verification_status ?? "pending_verify",
    seasonal_valid_from: e.seasonal_valid_from ?? null, seasonal_valid_to: e.seasonal_valid_to ?? null,
    content_field_evidence: contentFieldEvidence,
  });
  return id;
}

/**
 * Stamp the harvest admission-gate outcome onto a just-created experience
 * (dev-request 2026-06-23-experiences-richer-profiles, faithfulness-inflow
 * slice, 2026-08-25). `verdict` is the inspectable outcome text the
 * bulk-load gate composes ("<match|mismatch|unresolved>: <judge reasoning>")
 * — see init-experiences.ts's admission-gate column block for the column
 * semantics. Called on every judge run for a row (content-judge-sweep,
 * requarantine-rejudge, bulk-load), not just once — idempotent-safe:
 * re-stamping simply records the newest gate run. Never touches any other
 * column — updated_at deliberately NOT bumped, since the gate verdict is
 * metadata about the insert, not a content change.
 *
 * dev-request 2026-09-17-opplevagent-needs-review-terminal-triage: before
 * overwriting, this SAME UPDATE now shifts the CURRENT
 * admission_verdict/admission_checked_at into the additive
 * admission_verdict_prev/admission_checked_at_prev columns (init-
 * experiences.ts) — one step of verdict history, read by rule (d) of POST
 * /admin/experiences-needs-review-triage (routes/opplevelser.ts) to tell "two
 * separate mismatch verdicts, N days apart" from a single stamp. Read via SQL
 * (`admission_verdict_prev = admission_verdict`, not a JS-held value from a
 * prior SELECT) in the SAME atomic UPDATE as the overwrite, deliberately
 * never a separate SELECT-then-UPDATE — that would leave a race window where
 * a concurrent stamp for the same row could be silently dropped from the
 * history. This is the ONLY function anywhere in this codebase that writes
 * admission_verdict/admission_checked_at (verified via grep for
 * `admission_verdict = ` / `admission_checked_at = `), so this one change is
 * enough to make the _prev columns correct for every future call site.
 */
export function stampExperienceAdmissionVerdict(
  experienceId: string,
  verdict: string,
  // Optional explicit handle (the content-judgement job's per-row
  // transaction, dev-request 2026-10-06 step 3k) — defaults to the same
  // singleton every existing caller already used, so they are unchanged.
  db: ReturnType<typeof getDb> = getDb(VERTICAL),
  // `checked: false` (technical judge failure, e.g. empty API credit) writes
  // the verdict text but leaves admission_checked_at (and its _prev shadow)
  // untouched, so the row keeps its place in the judge queue (NULL stays NULL).
  opts: { checked?: boolean } = {},
): void {
  if (opts.checked === false) {
    db.prepare(`UPDATE experiences SET admission_verdict = @verdict WHERE id = @id`).run({ id: experienceId, verdict });
    return;
  }
  db.prepare(
    `UPDATE experiences
        SET admission_verdict_prev = admission_verdict,
            admission_checked_at_prev = admission_checked_at,
            admission_verdict = @verdict,
            admission_checked_at = datetime('now')
      WHERE id = @id`
  ).run({ id: experienceId, verdict });
}

// dev-request 2026-07-04-opplevagent-dedup-og-norske-titler, item 3 (detail
// completeness weave): surface provider phone in the single-experience API
// row the same way booking_url already is — no fabrication, null when the
// provider has none on file. Follow-up lookup via getProviderById() (defined
// below; function declarations hoist) rather than widening the experiences
// SELECT, so callers that don't need it pay no extra cost.
function providerPhoneOf(providerId: string | null | undefined): string | null {
  if (!providerId) return null;
  const provider = getProviderById(providerId);
  const raw = provider ? String(provider.telefon ?? "").trim() : "";
  return raw || null;
}

// dev-request 2026-07-13-proveniens-transparens-side, slice 2 (additive
// public provenance summary): mirrors providerPhoneOf() immediately above —
// same "no fabrication, undefined when the provider has nothing to show"
// discipline, sourced from the provider row's field_provenance +
// brreg_checked_at (the provider's own "most recent verification timestamp"
// — experience_providers has no separate verified_at/last_verified_at
// column; brreg_checked_at is the closest existing verification-style
// timestamp, stamped by setBrregVerification()). Uses
// buildGardssalgProvenanceSummary() because experience_providers.field_provenance
// is a DIFFERENT on-disk shape than agent_knowledge/dental_agents' (see that
// function's doc comment in cross-source-validator.ts).
function providerProvenanceOf(providerId: string | null | undefined): ProvenanceSummary | undefined {
  if (!providerId) return undefined;
  const provider = getProviderById(providerId);
  if (!provider) return undefined;
  let fieldProvenance: Record<string, unknown> | null = null;
  const raw = provider.field_provenance;
  if (typeof raw === "string" && raw.trim()) {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        fieldProvenance = parsed as Record<string, unknown>;
      }
    } catch {
      /* tolerate junk JSON, same convention as the writers of this column */
    }
  }
  return buildGardssalgProvenanceSummary(
    fieldProvenance,
    (provider.brreg_checked_at as string | null) ?? null,
    provider.brreg_verified === 1
  );
}

/**
 * RAW by-id read — NO publish gate. Returns the row whatever its
 * verification_status/confidence/canonical_id state, including quarantined
 * (`needs_review`/`rejected`) and dedup-merged-away rows.
 *
 * INTERNAL/ADMIN + TEST USE ONLY (dev-request 2026-06-23-experiences-richer-
 * profiles, faithfulness-inflow slice, 2026-08-25): every PUBLIC by-id
 * surface — GET /api/opplevelser/:id, the MCP `get_experience` tool
 * (experiences-mcp.ts), and the A2A single-experience-by-UUID intent
 * (experiences-a2a.ts) — must read through getPublishedExperienceById()
 * below instead. Before that split, all three served quarantined and
 * merged-away rows in full to any caller holding a UUID, while /discover
 * and the HTML pages were PUBLISH_GATE_SQL-gated — i.e. the by-id door
 * bypassed the exact quarantine the gate exists to enforce.
 */
export function getExperienceById(
  id: string
): (Experience & { id: string; tags: ExperienceTag[]; phone: string | null; provenance?: ProvenanceSummary }) | null {
  const db = getDb(VERTICAL);
  const row = db.prepare("SELECT * FROM experiences WHERE id = ?").get(id) as Record<string, unknown> | undefined;
  if (!row) return null;
  const hydrated = hydrateExperience(row);
  const provenance = providerProvenanceOf(hydrated.provider_id);
  return {
    ...hydrated,
    phone: providerPhoneOf(hydrated.provider_id),
    ...(provenance ? { provenance } : {}),
  };
}

/**
 * PUBLISH-GATED by-id read — the by-id twin of getPublishedExperienceBySlug()
 * below, sharing the exact same PUBLISH_GATE_SQL predicate (verified +
 * confidence NULL/high/medium + provider brreg_active + canonical_id IS
 * NULL), so the set of rows reachable by UUID == the set /discover, the
 * detail pages and the sitemap surface. Returns null for a missing id AND
 * for a row failing the gate — a quarantined or merged-away row is
 * indistinguishable from a nonexistent one on public surfaces (deliberate:
 * a `needs_review` row's content is exactly what the quarantine is keeping
 * out of circulation, and even confirming its existence to an arbitrary
 * UUID-holder serves nothing). A dedup-merged row (canonical_id set) also
 * returns null rather than redirecting: the slug surface 301s via
 * resolveCanonicalSlugForDuplicate() because browsers follow redirects, but
 * the JSON/MCP callers obtain UUIDs from /discover — which never serves
 * merged rows — so a stale merged UUID is a not-found, kept simple.
 *
 * Response shape matches getExperienceById() exactly (tags + phone +
 * optional provenance) so the three public routes' payloads are unchanged
 * for every row that passes the gate.
 */
export function getPublishedExperienceById(
  id: string
): (Experience & { id: string; tags: ExperienceTag[]; phone: string | null; provenance?: ProvenanceSummary }) | null {
  if (!id) return null;
  const db = getDb(VERTICAL);
  const row = db
    .prepare(
      `SELECT e.* FROM experiences e
       LEFT JOIN experience_providers p ON p.id = e.provider_id
       WHERE e.id = @id AND ${shownSql()}`
    )
    .get({ id }) as Record<string, unknown> | undefined;
  if (!row) return null;
  const hydrated = hydrateExperience(row);
  const provenance = providerProvenanceOf(hydrated.provider_id);
  return {
    ...hydrated,
    phone: providerPhoneOf(hydrated.provider_id),
    ...(provenance ? { provenance } : {}),
  };
}
// ─── Site-quality: server-rendered detail-page reads (opplevagent.no) ──────
// Added by the opplevagent-site-quality loop (work-order 2026-06-20,
// increment #2: /opplevelse/<slug>). These mirror the discoverExperiences()
// publish-gate (verified + confidence>=medium + provider brreg_active) so the
// set of live HTML detail pages == the set surfaced by /discover (100% weave,
// zero orphan/dead pages). Read-only; no schema change.
// dev-request 2026-07-04-opplevagent-dedup-og-norske-titler, item 1: a row
// that the dedup pass folded into another (canonical) row must never surface
// again in any browse/discover/sitemap result — canonical_id IS NULL means
// "this row IS canonical" (see init-experiences.ts + experience-dedup.ts).
//
// Exported (item 3, detail-completeness weave) so the catalog-wide
// detail-completeness-coverage admin report (opplevelser.ts) reports over
// the SAME "published" set the detail page/`/discover` actually surface,
// rather than redefining the gate a second time.
//
// dev-request 2026-09-02-experiences-skrivepause-catalog-hidden-og-
// rapportspraak, del 2: a provider flagged `catalog_hidden = 1` (the
// gårdssalg-side visibility lever, POST /admin/gardssalg-provider-visibility)
// must hide its EXPERIENCES too — before this, only the gårdssalg surfaces
// honoured the flag, so a hidden provider's verified experiences still
// surfaced on /discover, the detail page, the sitemap and the FAQ counts.
// LEFT-JOIN-safe: no provider row → p.catalog_hidden IS NULL → passes, same
// shape as the brreg_active clause above it and the same
// `(catalog_hidden IS NULL OR catalog_hidden != 1)` form every gårdssalg
// query in this file already uses. discoverExperiences() reuses this exact
// constant (single source of truth) rather than carrying its own copy.
// Split into named clauses (2026-09-14, dev-request 2026-09-14-opplevagent-
// falske-karantener-doede-sider-gjenopprett) so PUBLISH_GATE_SQL_EXCEPT_
// STATUS below can reuse every clause EXCEPT the verification_status one
// without restating them — PUBLISH_GATE_SQL's own exported STRING VALUE is
// unchanged (same clauses, same " AND " join), so every existing caller
// keeps behaving byte-for-byte identically.
//
// The last clause is the PER-EXPERIENCE visibility flag (experiences.
// catalog_hidden, set/cleared only by POST /admin/experiences-data-
// corrections, field `visibility`): one discontinued or broken listing can
// be taken off every public surface without touching its provider. It sits
// in the OTHER clauses on purpose, so PUBLISH_GATE_SQL_EXCEPT_STATUS carries
// it too — a reconstruction of "was this row published" (requarantine
// rejudge) must never count a hidden row as published and restore it.
const PUBLISH_GATE_STATUS_CLAUSE = "e.verification_status = 'verified'";
const PUBLISH_GATE_OTHER_CLAUSES = [
  "(e.confidence IS NULL OR e.confidence IN ('high','medium'))",
  "(p.id IS NULL OR p.brreg_active = 1)",
  "e.canonical_id IS NULL",
  "(p.catalog_hidden IS NULL OR p.catalog_hidden != 1)",
  "(e.catalog_hidden IS NULL OR e.catalog_hidden != 1)",
];
export const PUBLISH_GATE_SQL = [PUBLISH_GATE_STATUS_CLAUSE, ...PUBLISH_GATE_OTHER_CLAUSES].join(" AND ");

/**
 * What this store shows on a page, in a list, in a count or to an assistant:
 * the published rows, less those whose provider has a profile of its own
 * (services/opplevagent-gamle-sider.ts). The same string as PUBLISH_GATE_SQL
 * while that switch is off. The jobs that check and fill in rows, the click
 * links and «Veien dit» go by PUBLISH_GATE_SQL.
 */
const shownSql = (): string => PUBLISH_GATE_SQL + utenDobleSql();

// Every PUBLISH_GATE_SQL clause EXCEPT verification_status — "would this row
// be published right now if its verification_status alone were 'verified'".
// Used by POST /admin/experiences-requarantine-rejudge (routes/opplevelser.ts,
// dev-request 2026-09-14-opplevagent-falske-karantener-doede-sider-
// gjenopprett) as the reconstruction of "was this row verified/published
// before the 2026-09-13 mass-apply sweep wrongly demoted it": the sweep
// touches ONLY verification_status (+ admission_verdict/admission_checked_at
// + occasionally description) on a row it judges MISMATCH, never confidence/
// brreg_active/canonical_id/catalog_hidden — so a needs_review row that still
// satisfies every OTHER publish-gate clause today is, with very high
// confidence, a row that passed the FULL gate (hence was published) right up
// until the sweep flipped verification_status out from under it. There is no
// per-row history of verification_status in this schema (the sweep's own
// demotion path writes no audit trail — only its rarer promotion path does,
// via experience_admission_promotion_audit), so this is a reconstruction, not
// a stored fact; see that route's own doc comment for the full reasoning and
// the acknowledged edge case (a row that was needs_review for an unrelated
// reason AND happens to satisfy every other clause today would also pass
// this check — believed rare, since PUBLISH_GATE_SQL's own other
// clauses are exactly the "would already be showing" bar).
export const PUBLISH_GATE_SQL_EXCEPT_STATUS = PUBLISH_GATE_OTHER_CLAUSES.join(" AND ");

export function getPublishedExperienceBySlug(
  slug: string
): (Experience & { id: string; tags: ExperienceTag[]; phone: string | null; updated_at: string | null }) | null {
  if (!slug) return null;
  const db = getDb(VERTICAL);
  const bySlug = db.prepare(
    `SELECT e.* FROM experiences e
       LEFT JOIN experience_providers p ON p.id = e.provider_id
       WHERE e.slug = @slug AND ${shownSql()}`
  );
  let row = bySlug.get({ slug }) as Record<string, unknown> | undefined;
  // A slug without its organic word is not stored (experience-organic-public.ts).
  // `slug` on the returned row is the one the page lives under.
  if (!row) for (const stored of storedSlugsForPublicSlug(slug, db)) row ??= bySlug.get({ slug: stored }) as Record<string, unknown> | undefined;
  if (!row) return null;
  const hydrated = hydrateExperience(row);
  // updated_at: the detail page's «Sist oppdatert» (dev-request 2026-10-16-
  // opplevagent-indekserbarhet-og-strukturdata, E2-S1), the same value as its
  // sitemap lastmod. Only here, not in hydrateExperience(): MCP outputs that
  // hydrate rows stay byte-identical.
  return { ...hydrated, phone: providerPhoneOf(hydrated.provider_id), updated_at: (row.updated_at as string | null) ?? null };
}

export function getProviderById(id: string): Record<string, unknown> | null {
  if (!id) return null;
  const db = getDb(VERTICAL);
  return (
    (db
      .prepare("SELECT * FROM experience_providers WHERE id = ?")
      .get(id) as Record<string, unknown>) ?? null
  );
}

/**
 * A provider's opening hours for checkBookingSlotAllowed(): the stored text for
 * the check itself, and the public one (no unverified organic claim) for the
 * answer to the guest. Checking the public text would lose the warning when a
 * sentence with the hours in it is withheld.
 */
export function bookingHoursOf(providerId: string): { opening_hours_text: string | null; public_opening_hours_text: string | null } {
  const stored = getProviderById(providerId);
  if (!stored) return { opening_hours_text: null, public_opening_hours_text: null };
  return {
    opening_hours_text: (stored.opening_hours_text as string | null) ?? null,
    public_opening_hours_text: (publicProviderRow(stored, getDb(VERTICAL)).opening_hours_text as string | null) ?? null,
  };
}

// `description` (dev-request 2026-10-16-opplevagent-indekserbarhet-og-
// strukturdata, lokal#1092 review S3): the sitemap needs it for
// shouldNoindexExperience() and reads it here, behind the publish gate, instead
// of in a second unfiltered query.
export type PublishedSlugRow = { id: string; slug: string; updated_at: string | null; description: string | null };
export function listPublishedExperienceSlugs(): PublishedSlugRow[] {
  const db = getDb(VERTICAL);
  const rows = db
    .prepare(
      `SELECT e.id AS id, e.provider_id AS provider_id, e.slug AS slug, e.updated_at AS updated_at, e.description AS description
       FROM experiences e
       LEFT JOIN experience_providers p ON p.id = e.provider_id
       WHERE e.slug IS NOT NULL AND ${shownSql()}
       ORDER BY e.updated_at DESC, e.title ASC`
    )
    .all() as Array<PublishedSlugRow & { provider_id: string | null }>;
  return rows.map((r) => {
    const { id, slug, updated_at, description } = publicExperienceRow(r, db);
    return { id, slug, updated_at, description };
  });
}

export type RelatedExperienceRow = {
  slug: string;
  title: string;
  category: string | null;
  fylke: string | null;
  kommune: string | null;
};
export function getRelatedPublishedExperiences(
  category: string | null,
  excludeId: string,
  limit = 6
): RelatedExperienceRow[] {
  if (!category) return [];
  const db = getDb(VERTICAL);
  const rows = db
    .prepare(
      `SELECT e.provider_id AS provider_id, e.slug AS slug, e.title AS title, e.category AS category,
              e.fylke AS fylke, e.kommune AS kommune
       FROM experiences e
       LEFT JOIN experience_providers p ON p.id = e.provider_id
       WHERE e.category = @category AND e.id != @excludeId
         AND e.slug IS NOT NULL AND ${shownSql()}
       ORDER BY CASE e.confidence WHEN 'high' THEN 0 WHEN 'medium' THEN 1 ELSE 2 END, e.title ASC
       LIMIT @limit`
    )
    .all({
      category,
      excludeId,
      limit: Math.max(1, Math.min(24, limit)),
    }) as Array<RelatedExperienceRow & { provider_id: string | null }>;
  return rows.map((r) => {
    const { slug, title, fylke, kommune, category: cat } = publicExperienceRow(r, db);
    return { slug, title, category: cat, fylke, kommune };
  });
}

// ─── Phase 2: human-browse listing reads (opplevagent.no) ───────────────────
// The browse subpages (/opplevelser, /kategori/:c, /fylke/:f, /tilbyder/:id,
// /sok) plus the DB-driven sitemap all read through these. EVERY query reuses
// the SAME PUBLISH_GATE_SQL the detail page + /discover use, so the set of rows
// reachable from any index page == the set with a live detail page == the set
// in the sitemap (100% weave, zero orphan/dead links — the work-order's core
// requirement). Read-only; no schema change.

// One card's worth of columns — the shared listing-row shape used by every
// browse page (index/category/fylke/provider/search).
export type ExperienceCardRow = {
  /** Experience id; read by the «Med i AI-svar» counting on list pages (S2). Absent on rows built elsewhere. */
  id?: string;
  slug: string;
  title: string;
  // Norwegian display title (dev-request 2026-07-04-opplevagent-dedup-og-
  // norske-titler, item 2) — NULL until backfilled; render paths fall back
  // to `title` when NULL. See ExperienceSchema's title_no field for detail.
  title_no: string | null;
  description: string | null;
  // dev-request 2026-09-02-experiences-beskrivelsesnivaa-kort-og-kildetro:
  // "faktalinje" when `description` came from the short structured-facts
  // tier, else null — see ExperienceSchema's description_kind field for
  // detail. Threaded through exactly like title_no above.
  description_kind: "faktalinje" | null;
  category: string | null;
  fylke: string | null;
  kommune: string | null;
  indoor_outdoor: string | null;
  duration_min: number | null;
  price_from: number | null;
  price_unit?: string | null;
  price_band: string | null;
  confidence: string | null;
  // dev-request 2026-07-04-opplevagent-taksonomi-filtre: derived cross-cutting
  // filter tags (see experience-tags.ts), computed at read time — same as
  // hydrateExperience()'s `tags`, wired into the card-listing path too so
  // /sok filter-chips and card badges can rely on it everywhere.
  tags: ExperienceTag[];
};

const CARD_COLS =
  "e.id AS id, e.provider_id AS provider_id, e.slug AS slug, e.title AS title, e.title_no AS title_no, e.description AS description, " +
  "e.content_field_evidence AS content_field_evidence, " +
  "e.category AS category, e.fylke AS fylke, e.kommune AS kommune, " +
  "e.indoor_outdoor AS indoor_outdoor, e.duration_min AS duration_min, " +
  "e.price_from AS price_from, e.price_unit AS price_unit, e.price_band AS price_band, e.confidence AS confidence, " +
  // Extra raw columns needed ONLY to derive `tags` (deriveExperienceTags's
  // TaggableExperience shape) — not part of the public ExperienceCardRow
  // surface; stripped by hydrateCardRow() below.
  "e.age_suitability AS age_suitability, e.min_age AS min_age, " +
  "e.weather_dependent AS weather_dependent, e.accessibility AS accessibility, " +
  "e.season AS season, e.seasonal_valid_from AS seasonal_valid_from, " +
  "e.seasonal_valid_to AS seasonal_valid_to";

/** Maps one raw CARD_COLS row (incl. the tag-derivation-only columns) to the
 *  public ExperienceCardRow shape, attaching the derived `tags`. */
function hydrateCardRow(stored: Record<string, unknown>): ExperienceCardRow {
  const row = publicExperienceRow(stored, getDb(VERTICAL));
  return {
    id: row.id as string,
    slug: row.slug as string,
    title: row.title as string,
    title_no: (row.title_no as string | null) ?? null,
    description: (row.description as string | null) ?? null,
    description_kind: descriptionKindOf(row.content_field_evidence as string | null | undefined),
    category: (row.category as string | null) ?? null,
    fylke: (row.fylke as string | null) ?? null,
    kommune: (row.kommune as string | null) ?? null,
    indoor_outdoor: (row.indoor_outdoor as string | null) ?? null,
    duration_min: (row.duration_min as number | null) ?? null,
    price_from: (row.price_from as number | null) ?? null,
    price_unit: (row.price_unit as string | null) ?? null,
    price_band: (row.price_band as string | null) ?? null,
    confidence: (row.confidence as string | null) ?? null,
    tags: deriveExperienceTags({
      age_suitability: (row.age_suitability as TaggableExperience["age_suitability"]) ?? null,
      min_age: (row.min_age as number | null) ?? null,
      price_band: (row.price_band as string | null) ?? null,
      price_from: (row.price_from as number | null) ?? null,
      indoor_outdoor: (row.indoor_outdoor as TaggableExperience["indoor_outdoor"]) ?? null,
      weather_dependent: (row.weather_dependent as 0 | 1 | null) ?? null,
      accessibility: parseJsonArray(row.accessibility),
      season: parseJsonArray(row.season),
      seasonal_valid_from: (row.seasonal_valid_from as string | null) ?? null,
      seasonal_valid_to: (row.seasonal_valid_to as string | null) ?? null,
    }),
  };
}

// Confidence-then-title ordering, as /discover, so listings rank the way the
// agent surface does — except /discover's data-completeness tie-break between
// the two (DISCOVER_DATA_COMPLETE_ORDER), which the listings do not use.
const CARD_ORDER =
  "ORDER BY CASE e.confidence WHEN 'high' THEN 0 WHEN 'medium' THEN 1 ELSE 2 END, e.title ASC";

export type BrowseFilter = {
  category?: string | null;
  fylke?: string | null;
  kommune?: string | null;
  providerId?: string | null;
};

function browseWhere(filter: BrowseFilter): { sql: string; params: Record<string, unknown> } {
  const where: string[] = [`e.slug IS NOT NULL`, shownSql()];
  const params: Record<string, unknown> = {};
  if (filter.category) { where.push("e.category = @category"); params.category = filter.category; }
  if (filter.fylke) { where.push("e.fylke = @fylke"); params.fylke = filter.fylke; }
  if (filter.kommune) { where.push("e.kommune = @kommune"); params.kommune = filter.kommune; }
  if (filter.providerId) { where.push("e.provider_id = @providerId"); params.providerId = filter.providerId; }
  return { sql: where.join(" AND "), params };
}

/** Count published experiences matching an optional category/fylke/provider filter. */
export function countPublishedExperiences(filter: BrowseFilter = {}): number {
  const db = getDb(VERTICAL);
  const { sql, params } = browseWhere(filter);
  const row = db
    .prepare(
      `SELECT COUNT(*) AS c FROM experiences e
       LEFT JOIN experience_providers p ON p.id = e.provider_id
       WHERE ${sql}`
    )
    .get(params) as { c: number };
  return row.c;
}

/** How many published experiences can be contacted, and how (KPI «Profiler med kontaktvei», kpi-catalog.ts). */
export function countPublishedExperienceContact(): import("./kpi-catalog").ContactCounts {
  const { contactCountsSelect } = require("./kpi-catalog") as typeof import("./kpi-catalog");
  const { sql, params } = browseWhere({});
  const select = contactCountsSelect({ website: "p.hjemmeside", phone: "p.telefon", email: "p.epost", booking: "e.booking_url" });
  return getDb(VERTICAL).prepare(
    `${select} FROM experiences e LEFT JOIN experience_providers p ON p.id = e.provider_id WHERE ${sql}`
  ).get(params) as import("./kpi-catalog").ContactCounts;
}

const readOnce = new Map<string, { db: unknown; version: string; value: unknown }>();
/** `read()`, remembered until anything in the database has changed. The value is shared: do not change it. */
function untilChanged<T>(name: string, read: (db: ReturnType<typeof getDb>) => T): T {
  const db = getDb(VERTICAL);
  const { c } = db.prepare("SELECT total_changes() AS c").get() as { c: number };
  const version = `${c}:${db.pragma("data_version", { simple: true })}`;
  const kept = readOnce.get(name);
  if (kept && kept.db === db && kept.version === version) return kept.value as T;
  const value = read(db);
  readOnce.set(name, { db, version, value });
  return value;
}

/** Every published experience as a card, in the lists' order: for the tag filters of /sok, which are computed per row and cannot be read in SQL. */
export function allPublishedExperienceCards(): readonly ExperienceCardRow[] {
  return untilChanged("cards", (db) => {
    const { sql, params } = browseWhere({});
    const rows = db
      .prepare(`SELECT ${CARD_COLS} FROM experiences e LEFT JOIN experience_providers p ON p.id = e.provider_id WHERE ${sql} ${CARD_ORDER}`)
      .all(params) as Record<string, unknown>[];
    return rows.map(hydrateCardRow);
  });
}

/** What the published experiences say, in lower case: the four columns text_terms are looked for in, and the names (titles and providers). */
function publishedTexts(): { all: string; names: string } {
  return untilChanged("texts", (db) => {
    const { sql, params } = browseWhere({});
    const rows = db.prepare(`SELECT e.title AS title, e.title_no AS title_no, e.description AS description, e.subcategory AS subcategory, p.navn AS navn
      FROM experiences e LEFT JOIN experience_providers p ON p.id = e.provider_id WHERE ${sql}`).all(params) as Array<Record<string, string | null>>;
    const joined = (cols: string[]) => rows.flatMap((r) => cols.map((c) => r[c])).filter(Boolean).map((t) => ` ${t} `).join("\n").toLowerCase();
    return { all: joined(["title", "title_no", "description", "subcategory"]), names: joined(["title", "title_no", "navn"]) };
  });
}

/** Does any published experience have this word, or another word for it (as text_terms finds them)? */
export function isInPublishedTexts(word: string): boolean {
  const { all } = publishedTexts();
  return [...textTermVariants(word), ...searchWordVariants(word)].some((v) => all.includes(v.toLowerCase()));
}

const isLetterOrDigit = (c: string | undefined) => c !== undefined && /[\p{L}\p{N}]/u.test(c);
/**
 * How the published experiences have a place name: `word`, as a word of its own
 * («i Nes», «Saltdals»), and `inside`, where a search for it also finds other
 * words («Råde» in «området», «Vang» in «Stavanger»).
 */
export function placeNameInPublishedTexts(name: string): { word: boolean; inside: boolean } {
  const { all } = publishedTexts(), lower = name.toLowerCase();
  let word = false, inside = false;
  for (const v of textTermVariants(name)) {
    for (let at = all.indexOf(v); at !== -1 && !(word && inside); at = all.indexOf(v, at + 1)) {
      const end = at + v.length + (all[at + v.length] === "s" ? 1 : 0);
      if (v === lower && !isLetterOrDigit(all[at - 1]) && (!isLetterOrDigit(all[at + v.length]) || !isLetterOrDigit(all[end]))) word = true;
      else if (v === lower || !all.startsWith(lower, at)) inside = true; // not the name's own stem in the name
    }
  }
  return { word, inside };
}

/** Other words for `word`. The first part of a longer word («krabbe» for «krabbetur») only when no experience has the word itself: «natursafari» is not all of nature. */
function otherWordsFor(word: string): string[] {
  const others = searchWordVariants(word);
  return others.length === 0 || isKnownActivityWord(word) || !publishedTexts().all.includes(word.toLowerCase()) ? others : [];
}

/** So far from its own kommune, a point that is said to be the kommune's is another place's. */
const MISPLACED_KM = 50;
/**
 * Where the experiences are whose stored point is another place with the same
 * name: geo_precision 'kommune' says that the point is the kommune's, so when it
 * is more than MISPLACED_KM from the kommune, the register's point is used
 * (53 of 537 on 2026-12-28: Nusfjord in Lofoten was «54 km from Flisa»). Not
 * when another experience of the same provider is at the point: then the kommune
 * is what is wrong (Bø Sommarland, «Bø, Nordland», stands in Midt-Telemark).
 * The geocode job (experiences-geocode-worker.ts, Step C2) stores the same point.
 */
export function misplacedExperiences(): ReadonlyMap<string, { lat: number; lng: number }> {
  return untilChanged("misplaced", (db) => {
    const at = new Map<string, ReturnType<typeof placePoint>>();
    const pointOf = (kommune: string, fylke: string) => {
      const key = `${kommune}|${fylke}`;
      if (!at.has(key)) at.set(key, placePoint(kommune, placeAreaIn(fylke) ?? { kommunenumre: new Set(), fylker: new Set() }));
      return at.get(key);
    };
    type Placed = { id: string; provider_id: string | null; kommune: string; fylke: string; loc_lat: number; loc_lon: number };
    const rows = db.prepare(`SELECT id, provider_id, kommune, fylke, loc_lat, loc_lon FROM experiences
      WHERE geo_precision = 'kommune' AND loc_lat IS NOT NULL AND loc_lon IS NOT NULL AND kommune IS NOT NULL AND fylke IS NOT NULL`).all() as Placed[];
    const isAt = (r: Placed, lat: number, lng: number) => haversineDistanceKm(lat, lng, r.loc_lat, r.loc_lon) <= MISPLACED_KM;
    const atHome = (r: Placed) => { const p = pointOf(r.kommune, r.fylke); return !!p && isAt(r, p.lat, p.lng); };
    return new Map(rows.flatMap((r) => {
      const p = pointOf(r.kommune, r.fylke);
      if (!p || isAt(r, p.lat, p.lng)) return [];
      const siblingIsThere = !!r.provider_id && rows.some((o) => o.id !== r.id && o.provider_id === r.provider_id && isAt(o, r.loc_lat, r.loc_lon) && atHome(o));
      return siblingIsThere ? [] : [[r.id, { lat: p.lat, lng: p.lng }] as const];
    }));
  });
}

/** Are these words, two or more, together in the name of an experience or its provider? */
function isInPublishedName(words: string): boolean {
  const name = words.trim().replace(/\s+/g, " ").toLowerCase();
  return name.includes(" ") && publishedTexts().names.includes(name);
}

/** A page of published experience cards (paginated), optionally filtered. */
export function listPublishedExperiences(
  filter: BrowseFilter = {},
  limit = 24,
  offset = 0
): ExperienceCardRow[] {
  const db = getDb(VERTICAL);
  const { sql, params } = browseWhere(filter);
  params.limit = Math.max(1, Math.min(100, limit));
  params.offset = Math.max(0, offset);
  const rows = db
    .prepare(
      `SELECT ${CARD_COLS} FROM experiences e
       LEFT JOIN experience_providers p ON p.id = e.provider_id
       WHERE ${sql}
       ${CARD_ORDER}
       LIMIT @limit OFFSET @offset`
    )
    .all(params) as Record<string, unknown>[];
  return rows.map(hydrateCardRow);
}

/** One experience in the lists of «Gå ut» (routes/opplevagent-gaa-ut.ts). A list for people: no answer to an assistant is built from it. */
export type GaaUtRow = Pick<ExperienceCardRow, "slug" | "title" | "title_no" | "category" | "fylke" | "kommune" | "duration_min" | "price_from" | "price_band">
  & { duration_max: number | null; price_unit: string | null; season: string[] };

/** Every published experience that matches, or those with these public slugs: the same gate as listPublishedExperiences(), without its limit of 100. */
export function listGaaUtRows(which: BrowseFilter | { slugs: readonly string[] }): GaaUtRow[] {
  const db = getDb(VERTICAL);
  const { sql, params } = browseWhere("slugs" in which ? {} : which);
  if ("slugs" in which) {
    // The pages know the public slug; the stored one can have an organic word more (experience-organic-public.ts).
    const stored = db.prepare("SELECT 1 FROM experiences WHERE slug = ?");
    params.slugs = JSON.stringify(which.slugs.flatMap((s) => (stored.get(s) ? [s] : storedSlugsForPublicSlug(s, db))));
  }
  const rows = db
    .prepare(
      `SELECT e.provider_id AS provider_id, e.slug AS slug, e.title AS title, e.title_no AS title_no, e.category AS category, e.fylke AS fylke, e.kommune AS kommune,
              e.duration_min AS duration_min, e.duration_max AS duration_max, e.price_from AS price_from, e.price_unit AS price_unit, e.price_band AS price_band, e.season AS season
       FROM experiences e LEFT JOIN experience_providers p ON p.id = e.provider_id
       WHERE ${sql}${"slugs" in which ? " AND e.slug IN (SELECT value FROM json_each(@slugs))" : ""}
       ${CARD_ORDER}`
    )
    .all(params) as Record<string, unknown>[];
  return rows.map((stored) => {
    const row = publicExperienceRow(stored, db);
    const text = (k: string): string | null => (row[k] as string | null) ?? null;
    const tall = (k: string): number | null => (row[k] as number | null) ?? null;
    return {
      slug: row.slug as string, title: row.title as string, title_no: text("title_no"), category: text("category"), fylke: text("fylke"), kommune: text("kommune"),
      duration_min: tall("duration_min"), duration_max: tall("duration_max"), price_from: tall("price_from"), price_unit: text("price_unit"), price_band: text("price_band"),
      season: parseJsonArray(row.season),
    };
  });
}

// dev-request 2026-07-19-opplevagent-kart-fylke-gardssalg, slice 1
// (arbeidspunkt 1-3): one map marker's worth of data for /fylke/:fylke.
// Minimal columns only (not the full ExperienceCardRow) — this feeds a
// server-injected JSON island for a Leaflet map, not a card render.
export type ExperienceMapPoint = {
  slug: string;
  title: string;
  title_no: string | null;
  category: string | null;
  kommune: string | null;
  loc_lat: number;
  loc_lon: number;
  geo_precision: "address" | "kommune";
};

// ─── Map-marker coordinate sanity gate (Daniel, live sesjon 2026-08-24) ────
// Both map-point queries below append this. It is a DISPLAY gate only: a row
// whose stored coordinate cannot be a Norwegian position (0/0 from a failed
// geocode, a swapped lat/lon pair) keeps its card, its profile page and its
// search hits — it just gets no marker until the geocode is fixed, because
// Leaflet's fitBounds() covers the full extent of the marker set and a single
// null-island point drags the whole map out over the Atlantic (confirmed on
// prod 2026-08-24: 2 of 165 gårdssalg markers sat at 0/0 off West Africa).
// Box + rationale: NORWAY_BBOX in services/geo-distance.ts. Inlined as
// literals rather than bound params because both call sites build their WHERE
// clause by string concatenation with their own separately-ordered param
// lists — the numbers come from a frozen const, never from user input.
const NORWAY_BBOX_SQL = (latCol: string, lonCol: string): string =>
  ` AND ${latCol} BETWEEN ${NORWAY_BBOX.minLat} AND ${NORWAY_BBOX.maxLat}` +
  ` AND ${lonCol} BETWEEN ${NORWAY_BBOX.minLon} AND ${NORWAY_BBOX.maxLon}`;

/**
 * Published experiences matching an optional category/fylke/provider filter
 * that ALSO have a real geocode. Reuses browseWhere()/PUBLISH_GATE_SQL
 * UNCHANGED (same exact "published" definition as
 * listPublishedExperiences()/countPublishedExperiences()) and appends the
 * same `loc_lat IS NOT NULL AND loc_lon IS NOT NULL` predicate used at the
 * near-me geo filter above (line ~1158) — so the marker count for a given
 * filter is always <= the card-list count for that SAME filter, never a
 * divergent definition of "published" or "has coordinates". geo_precision is
 * additionally constrained NOT NULL so the returned type can be the narrowed
 * "address" | "kommune" union (never a fabricated precision) — in practice a
 * non-null loc_lat/loc_lon pair always carries a non-null geo_precision (the
 * geocode worker sets them together), so this rarely excludes rows in
 * practice; it exists purely so the caller never has to null-check precision.
 */
export function listPublishedExperienceMapPoints(
  filter: BrowseFilter = {}
): ExperienceMapPoint[] {
  const db = getDb(VERTICAL);
  const { sql, params } = browseWhere(filter);
  const rows = db
    .prepare(
      `SELECT e.provider_id AS provider_id, e.slug AS slug, e.title AS title, e.title_no AS title_no,
              e.category AS category, e.kommune AS kommune,
              e.loc_lat AS loc_lat, e.loc_lon AS loc_lon,
              e.geo_precision AS geo_precision
       FROM experiences e
       LEFT JOIN experience_providers p ON p.id = e.provider_id
       WHERE ${sql}
         AND e.loc_lat IS NOT NULL AND e.loc_lon IS NOT NULL AND e.geo_precision IS NOT NULL
         ${NORWAY_BBOX_SQL("e.loc_lat", "e.loc_lon")}
       ${CARD_ORDER}`
    )
    .all(params) as Array<{
      slug: string;
      title: string;
      title_no: string | null;
      category: string | null;
      kommune: string | null;
      loc_lat: number;
      loc_lon: number;
      geo_precision: "address" | "kommune";
      provider_id: string | null;
    }>;
  return rows.map((r) => {
    const { provider_id: _provider, ...point } = publicExperienceRow(r, db);
    return point;
  });
}

/** Distinct categories that have ≥1 PUBLISHED experience (with counts). Drives
 *  the homepage cards, the /opplevelser facet list, and the sitemap category
 *  URLs — so every linked category page is guaranteed non-empty.
 *  `lastmod` = MAX(updated_at) of the published rows composing this category —
 *  real per-aggregate freshness for the sitemap (GSC 2026-07 opplevagent
 *  indekseringsfiks, "sitemap lastmod honesty" — no blanket "today"), same
 *  MAX(updated_at)-over-the-underlying-rows pattern rfb's city lastmod uses
 *  (PR #302). Additive column; other callers (facetChips()) ignore it. */
export function listPublishedCategories(): Array<{ category: string; count: number; lastmod: string | null }> {
  const db = getDb(VERTICAL);
  return db
    .prepare(
      `SELECT e.category AS category, COUNT(*) AS count, MAX(e.updated_at) AS lastmod FROM experiences e
       LEFT JOIN experience_providers p ON p.id = e.provider_id
       WHERE e.category IS NOT NULL AND e.category != '' AND ${shownSql()}
       GROUP BY e.category ORDER BY count DESC, e.category ASC`
    )
    .all() as Array<{ category: string; count: number; lastmod: string | null }>;
}

/** Distinct fylker that have ≥1 PUBLISHED experience (with counts). `lastmod` =
 *  MAX(updated_at) of the underlying rows — see listPublishedCategories() doc. */
export function listPublishedFylker(): Array<{ fylke: string; count: number; lastmod: string | null }> {
  const db = getDb(VERTICAL);
  return db
    .prepare(
      `SELECT e.fylke AS fylke, COUNT(*) AS count, MAX(e.updated_at) AS lastmod FROM experiences e
       LEFT JOIN experience_providers p ON p.id = e.provider_id
       WHERE e.fylke IS NOT NULL AND e.fylke != '' AND ${shownSql()}
       GROUP BY e.fylke ORDER BY count DESC, e.fylke ASC`
    )
    .all() as Array<{ fylke: string; count: number; lastmod: string | null }>;
}

/** Distinct kommuner that have ≥1 PUBLISHED experience — with the fylke they sit
 *  in + counts. Drives the /kommune/<x> place pages, the kommune cross-links on
 *  /fylke/<x>, and the sitemap kommune URLs, so every linked kommune page is
 *  guaranteed non-empty (zero orphan/dead entries). One row per distinct kommune
 *  name (MAX(fylke) picks a representative fylke for the breadcrumb/up-link).
 *  `lastmod` = MAX(updated_at) of the underlying rows — see
 *  listPublishedCategories() doc. */
export function listPublishedKommuner(): Array<{ kommune: string; fylke: string | null; count: number; lastmod: string | null }> {
  const db = getDb(VERTICAL);
  return db
    .prepare(
      `SELECT e.kommune AS kommune, MAX(e.fylke) AS fylke, COUNT(*) AS count, MAX(e.updated_at) AS lastmod FROM experiences e
       LEFT JOIN experience_providers p ON p.id = e.provider_id
       WHERE e.kommune IS NOT NULL AND e.kommune != '' AND ${shownSql()}
       GROUP BY e.kommune ORDER BY count DESC, e.kommune ASC`
    )
    .all() as Array<{ kommune: string; fylke: string | null; count: number; lastmod: string | null }>;
}

// dev-request 2026-07-04-opplevagent-nl-parser-og-fylkesnormalisering, item 5:
// case/diacritic-insensitive fylke/kommune URL matching (routes/experiences-seo.ts
// /fylke/:fylke and /kommune/:kommune 301-redirect a differently-cased or
// ascii-folded param — e.g. "/kommune/tromso" — to the canonical, live-DB-cased
// path — e.g. "/kommune/Tromsø" — instead of 404ing).
//
// NOTE: this is a SLUG-COMPARISON helper only — never used for display, and
// deliberately independent of norway-fylke.ts's `key()` (which additionally
// strips spaces/punctuation and applies 2020/2024 fylke-reform alias
// resolution; neither is wanted here — this only needs to recognise the SAME
// place spelled with different case/diacritics, e.g. "Kristiansand S" must
// stay "kristiansand s", not collapse into "kristiansands").
/**
 * Lowercase + ascii-fold a Norwegian place name for case/diacritic-insensitive
 * comparison. Strips combining diacritical marks left behind by Unicode NFD
 * decomposition (handles é/è/ü/etc., and also å — which canonically
 * decomposes to `a` + U+030A under NFD, so it is already folded by the strip
 * step); ø and æ have no NFD decomposition (they are their own code points),
 * so the explicit replacements below handle those two. All three explicit
 * replacements are kept regardless of which step actually does the work, so
 * the function's behavior doesn't depend on normalize()'s decomposition
 * table. Whitespace is preserved (only trimmed at the ends) so multi-word
 * names remain distinguishable ("Kristiansand S" → "kristiansand s", never
 * merged with an unrelated "Kristiansands").
 *
 *   foldPlaceSlug("Tromsø")          → "tromso"
 *   foldPlaceSlug("TROMSØ")          → "tromso"
 *   foldPlaceSlug("Ålesund")         → "alesund"
 *   foldPlaceSlug("Kristiansand S")  → "kristiansand s"
 */
export function foldPlaceSlug(raw: string): string {
  if (typeof raw !== "string") return "";
  return raw
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "") // strip NFD combining diacritical marks
    .replace(/ø/g, "o")
    .replace(/æ/g, "ae")
    .replace(/å/g, "a")
    .trim();
}

// GEO: aggregate FAQ-relevant stats for the category/kommune browse pages
// (dev-request 2026-06-30-geo-content-structured-data, category/city slice —
// the producer-vertical city page already has this in routes/seo.ts; these
// two feed the experiences-vertical `/kategori/:category` and
// `/kommune/:kommune` pages' FAQPage JSON-LD, built by
// buildCategoryFaqJsonLd()/buildKommuneFaqJsonLd() in routes/experiences-seo.ts).
// Both reuse the SAME browseWhere() filter + PUBLISH_GATE_SQL the listing
// itself queries with, so the FAQ facts can never diverge from what the page
// actually lists — regardless of which page of paginated results is open.

/** Aggregate stats for one category's FAQPage JSON-LD: how many distinct
 *  fylker/kommuner have a published experience in this category, and the
 *  lowest listed starting price (null if no row states one — never guessed). */
export function getCategoryFaqStats(category: string): {
  fylkeCount: number;
  kommuneCount: number;
  minPriceFrom: number | null;
} {
  const db = getDb(VERTICAL);
  const { sql, params } = browseWhere({ category });
  const row = db
    .prepare(
      `SELECT COUNT(DISTINCT e.fylke) AS fylkeCount,
              COUNT(DISTINCT e.kommune) AS kommuneCount,
              MIN(e.price_from) AS minPriceFrom
       FROM experiences e
       LEFT JOIN experience_providers p ON p.id = e.provider_id
       WHERE ${sql}`
    )
    .get(params) as { fylkeCount: number; kommuneCount: number; minPriceFrom: number | null } | undefined;
  return {
    fylkeCount: row?.fylkeCount || 0,
    kommuneCount: row?.kommuneCount || 0,
    minPriceFrom: row?.minPriceFrom ?? null,
  };
}

/** Aggregate stats for one kommune's FAQPage JSON-LD: how many distinct
 *  categories have a published experience there, and the lowest listed
 *  starting price (null if no row states one — never guessed). Thin wrapper
 *  over getPlaceFaqStats({ kommune }) since E4-S2. */
export function getKommuneFaqStats(kommune: string): {
  categoryCount: number;
  minPriceFrom: number | null;
} {
  const { categoryCount, minPriceFrom } = getPlaceFaqStats({ kommune });
  return { categoryCount, minPriceFrom };
}

/** The place a /fylke/<x> or /kommune/<x> page lists: exactly one of the two. */
export type PlaceFilter = { fylke: string; kommune?: never } | { kommune: string; fylke?: never };

/** The facts a place page's answer-first opening and FAQPage are built from. */
export type PlaceFaqStats = {
  total: number;
  categoryCount: number;
  kommuneCount: number;
  providerCount: number;
  minPriceFrom: number | null;
};

/** Aggregate stats for one fylke's or kommune's answer-first opening and
 *  FAQPage JSON-LD (dev-request 2026-10-16-opplevagent-stedssider-kvalitet,
 *  E4-S2): how many published experiences the place has, across how many
 *  distinct categories, kommuner and providers, and the lowest listed
 *  starting price (null if no row states one — never guessed). Same
 *  browseWhere() filter as the listing, so the facts match what the page
 *  lists. A blank place name returns zeros: browseWhere() would drop the
 *  filter and count the whole catalog instead. */
export function getPlaceFaqStats(place: PlaceFilter): PlaceFaqStats {
  const filter: BrowseFilter = place.fylke !== undefined ? { fylke: place.fylke } : { kommune: place.kommune };
  if (!filter.fylke && !filter.kommune) {
    return { total: 0, categoryCount: 0, kommuneCount: 0, providerCount: 0, minPriceFrom: null };
  }
  const db = getDb(VERTICAL);
  const { sql, params } = browseWhere(filter);
  const row = db
    .prepare(
      `SELECT COUNT(*) AS total,
              COUNT(DISTINCT e.category) AS categoryCount,
              COUNT(DISTINCT e.kommune) AS kommuneCount,
              COUNT(DISTINCT e.provider_id) AS providerCount,
              MIN(e.price_from) AS minPriceFrom
       FROM experiences e
       LEFT JOIN experience_providers p ON p.id = e.provider_id
       WHERE ${sql}`
    )
    .get(params) as PlaceFaqStats | undefined;
  return {
    total: row?.total || 0,
    categoryCount: row?.categoryCount || 0,
    kommuneCount: row?.kommuneCount || 0,
    providerCount: row?.providerCount || 0,
    minPriceFrom: row?.minPriceFrom ?? null,
  };
}

// Indexable counts for the aggregate pages (dev-request 2026-10-17-
// integrasjonstest-oppfolging, IDX-1/IDX-2): a combo, kommune or provider
// page counts the experiences it lists that are indexable, i.e. that
// shouldNoindexExperience() (experience-indexability.ts) lets through — the
// same verdict the detail page and its sitemap entry use. The rule runs in
// memory over the rows' descriptions: isJunkDescription() has no SQL form,
// and a second copy of it in SQL could drift. Same browseWhere() filter as
// the listing, so the count covers exactly the rows the page lists. The kill
// switch is read per call, like the detail page's.

/** How many published experiences matching `filter` are indexable. An empty
 *  filter, or one with a blank value, counts 0, as in getPlaceFaqStats():
 *  browseWhere() would drop the blank value and count more than the page
 *  lists. */
export function countIndexablePublishedExperiences(filter: BrowseFilter): number {
  const values = Object.values(filter);
  if (values.length === 0 || values.some((v) => !v)) return 0;
  const db = getDb(VERTICAL);
  const { sql, params } = browseWhere(filter);
  const rows = db
    .prepare(
      `SELECT e.description AS description FROM experiences e
       LEFT JOIN experience_providers p ON p.id = e.provider_id
       WHERE ${sql}`
    )
    .all(params) as Array<{ description: string | null }>;
  return rows.filter((r) => !shouldNoindexExperience(r)).length;
}

/** Indexable published experiences per kommune and per provider id, in one
 *  query — what the sitemap reads to leave out a /kommune or /tilbyder page
 *  with none (IDX-2). A key with no indexable row is absent (count 0). */
export function listIndexableCountsByPlace(): { byKommune: Map<string, number>; byProvider: Map<string, number> } {
  const db = getDb(VERTICAL);
  const { sql, params } = browseWhere({});
  const rows = db
    .prepare(
      `SELECT e.kommune AS kommune, e.provider_id AS provider_id, e.description AS description
       FROM experiences e
       LEFT JOIN experience_providers p ON p.id = e.provider_id
       WHERE ${sql}`
    )
    .all(params) as Array<{ kommune: string | null; provider_id: string | null; description: string | null }>;
  const byKommune = new Map<string, number>();
  const byProvider = new Map<string, number>();
  for (const r of rows) {
    if (shouldNoindexExperience(r)) continue;
    if (r.kommune) byKommune.set(r.kommune, (byKommune.get(r.kommune) ?? 0) + 1);
    if (r.provider_id) byProvider.set(r.provider_id, (byProvider.get(r.provider_id) ?? 0) + 1);
  }
  return { byKommune, byProvider };
}

// GEO: category×kommune cross-tab aggregate + candidate list for the
// "query landing pages" slice (dev-request 2026-06-30-geo-content-structured-data,
// final remaining slice — programmatic `/kategori/:category/:kommune` pages
// targeting "Hvor får jeg [produkt] i [by]"-style queries). Both reuse the
// SAME browseWhere()/PUBLISH_GATE_SQL filter as getCategoryFaqStats()/
// getKommuneFaqStats() and the listing itself, so the facts driving the
// quality gate can never diverge from what the page actually lists.

/** Aggregate stats for one category×kommune combo's FAQPage JSON-LD +
 *  quality gate: how many published experiences of this category exist in
 *  this kommune, how many of them are indexable (IDX-1, see
 *  countIndexablePublishedExperiences()), how many distinct providers offer
 *  them, and the lowest listed starting price (null if none stated — never
 *  guessed). Mirrors getCategoryFaqStats()/getKommuneFaqStats() but for the
 *  intersection of both dimensions. */
export function getProduktByStats(category: string, kommune: string): ProduktByCellStats {
  const db = getDb(VERTICAL);
  const { sql, params } = browseWhere({ category, kommune });
  const row = db
    .prepare(
      `SELECT COUNT(*) AS total,
              COUNT(DISTINCT e.provider_id) AS providerCount,
              MIN(e.price_from) AS minPriceFrom
       FROM experiences e
       LEFT JOIN experience_providers p ON p.id = e.provider_id
       WHERE ${sql}`
    )
    .get(params) as { total: number; providerCount: number; minPriceFrom: number | null } | undefined;
  return {
    total: row?.total || 0,
    indexableTotal: countIndexablePublishedExperiences({ category, kommune }),
    providerCount: row?.providerCount || 0,
    minPriceFrom: row?.minPriceFrom ?? null,
  };
}

/** Every (category, kommune) combo that has ≥1 PUBLISHED experience, with
 *  the same stats getProduktByStats() returns — the DB-driven
 *  candidate list for the query-landing-pages sitemap loop. Deliberately NOT
 *  a full category × kommune cross-product (most cells of that grid are
 *  empty): one GROUP BY query returns exactly the combos that exist in the
 *  catalog, with the quality-gate facts already attached (indexableTotal
 *  from one more query over the same rows), so the sitemap builder can apply
 *  the gate in-memory over this one result set instead of issuing a query
 *  per candidate combo. Rows without a slug
 *  are left out, as browseWhere() leaves them out of getProduktByStats() and
 *  the listing (E4-S2), so a listed or linked cell has the facts the route
 *  sees. */
export type ProduktByComboRow = ProduktByCellStats & {
  category: string;
  kommune: string;
  // MAX(updated_at) of the underlying published rows in this combo — real
  // per-aggregate freshness for the sitemap (see listPublishedCategories() doc).
  lastmod: string | null;
};
export function listProduktByCombos(): ProduktByComboRow[] {
  const db = getDb(VERTICAL);
  const cellWhere = `e.slug IS NOT NULL
         AND e.category IS NOT NULL AND e.category != ''
         AND e.kommune IS NOT NULL AND e.kommune != ''
         AND ${shownSql()}`;
  const rows = db
    .prepare(
      `SELECT e.category AS category, e.kommune AS kommune,
              COUNT(*) AS total,
              COUNT(DISTINCT e.provider_id) AS providerCount,
              MIN(e.price_from) AS minPriceFrom,
              MAX(e.updated_at) AS lastmod
       FROM experiences e
       LEFT JOIN experience_providers p ON p.id = e.provider_id
       WHERE ${cellWhere}
       GROUP BY e.category, e.kommune
       ORDER BY total DESC, e.category ASC, e.kommune ASC`
    )
    .all() as Array<Omit<ProduktByComboRow, "indexableTotal">>;
  // indexableTotal per cell (IDX-1): the same rows, judged in memory like
  // countIndexablePublishedExperiences() does for one cell.
  const descriptions = db
    .prepare(
      `SELECT e.category AS category, e.kommune AS kommune, e.description AS description
       FROM experiences e
       LEFT JOIN experience_providers p ON p.id = e.provider_id
       WHERE ${cellWhere}`
    )
    .all() as Array<{ category: string; kommune: string; description: string | null }>;
  const indexable = new Map<string, number>();
  for (const d of descriptions) {
    if (shouldNoindexExperience(d)) continue;
    const key = `${d.category}\u0000${d.kommune}`;
    indexable.set(key, (indexable.get(key) ?? 0) + 1);
  }
  return rows.map((r) => ({ ...r, indexableTotal: indexable.get(`${r.category}\u0000${r.kommune}`) ?? 0 }));
}

/** Distinct providers that have ≥1 PUBLISHED experience (id, name, counts).
 *  `lastmod` = MAX(updated_at) of that provider's own published experiences —
 *  real per-aggregate freshness for the sitemap (see listPublishedCategories()
 *  doc). */
export type PublishedProviderRow = {
  id: string;
  slug: string | null;
  navn: string;
  fylke: string | null;
  kommune: string | null;
  count: number;
  lastmod: string | null;
};
export function listPublishedProviders(): PublishedProviderRow[] {
  const db = getDb(VERTICAL);
  return db
    .prepare(
      `SELECT p.id AS id, p.slug AS slug, p.navn AS navn, p.fylke AS fylke, p.kommune AS kommune,
              COUNT(*) AS count, MAX(e.updated_at) AS lastmod
       FROM experiences e
       JOIN experience_providers p ON p.id = e.provider_id
       WHERE e.slug IS NOT NULL AND ${shownSql()}
       GROUP BY p.id ORDER BY count DESC, p.navn ASC`
    )
    .all() as PublishedProviderRow[];
}

/** Count of distinct providers with ≥1 PUBLISHED experience — the "Tilbydere"
 *  counter powering the homepage counter strip (dev-request
 *  2026-07-04-opplevagent-besokstall-og-forside-friskhet). Mirrors
 *  listPublishedProviders()'s WHERE/JOIN shape but returns just the count
 *  (no full row hydration) so the homepage can call it on every render
 *  without materializing the whole provider list. */
export function countPublishedProviders(): number {
  const db = getDb(VERTICAL);
  const row = db
    .prepare(
      `SELECT COUNT(DISTINCT p.id) AS c
       FROM experiences e
       JOIN experience_providers p ON p.id = e.provider_id
       WHERE e.slug IS NOT NULL AND ${shownSql()}`
    )
    .get() as { c: number };
  return row.c;
}

/** Count of distinct kommuner with ≥1 PUBLISHED experience — the "Kommuner"
 *  counter powering the homepage counter strip (same dev-request as
 *  countPublishedProviders() above). Mirrors listPublishedKommuner()'s
 *  WHERE shape but returns just the count. */
export function countPublishedKommuner(): number {
  const db = getDb(VERTICAL);
  const row = db
    .prepare(
      `SELECT COUNT(DISTINCT e.kommune) AS c FROM experiences e
       LEFT JOIN experience_providers p ON p.id = e.provider_id
       WHERE e.kommune IS NOT NULL AND e.kommune != '' AND ${shownSql()}`
    )
    .get() as { c: number };
  return row.c;
}

/** A provider row, but only if it currently has ≥1 PUBLISHED experience. Used by
 *  the /tilbyder/:id page so providers with no live experience 404 (no orphan). */
export function getPublishedProviderById(id: string): Record<string, unknown> | null {
  if (!id) return null;
  const db = getDb(VERTICAL);
  const row = db
    .prepare(
      `SELECT p.* FROM experience_providers p
       WHERE p.id = @id AND EXISTS (
         SELECT 1 FROM experiences e
         WHERE e.provider_id = p.id AND e.slug IS NOT NULL AND ${shownSql()}
       )`
    )
    .get({ id }) as Record<string, unknown> | undefined;
  // Skive 5: the /tilbyder/ page reads this row; see gardssalg-enk-address.ts.
  return maskGardssalgEnkAddress(row ? publicProviderRow(row, db) : null);
}

/** Look up a provider by its generated slug — for the /tilbyder/<slug> URL. */
export function getPublishedProviderBySlug(slug: string): Record<string, unknown> | null {
  if (!slug) return null;
  const db = getDb(VERTICAL);
  const row = db
    .prepare(
      `SELECT p.* FROM experience_providers p
       WHERE p.slug = @slug AND EXISTS (
         SELECT 1 FROM experiences e
         WHERE e.provider_id = p.id AND e.slug IS NOT NULL AND ${shownSql()}
       )`
    )
    .get({ slug }) as Record<string, unknown> | undefined;
  // Skive 5: the /tilbyder/ page reads this row; see gardssalg-enk-address.ts.
  return maskGardssalgEnkAddress(row ? publicProviderRow(row, db) : null);
}

/**
 * The slug backfillProviderSlugs() below gives a provider row:
 * <slugified-navn>--<first-8-chars-of-id>. Exported for callers that create a
 * row and must set its slug in the same transaction (gårdssalg self-
 * registration, services/gardssalg-self-register.ts).
 */
export function providerSlugFor(navn: string, id: string): string {
  return `${slugify(navn)}--${id.slice(0, 8)}`;
}

/**
 * Backfill the slug column for experience_providers rows that have none.
 * Slug format: <slugified-navn>--<first-8-chars-of-id>.
 * Idempotent and boot-safe: skips rows already having a slug.
 * Returns the count of rows updated.
 */
export function backfillProviderSlugs(): number {
  const db = getDb(VERTICAL);
  const rows = db
    .prepare("SELECT id, navn FROM experience_providers WHERE slug IS NULL OR slug = ''")
    .all() as { id: string; navn: string }[];
  let updated = 0;
  for (const row of rows) {
    const base = `${slugify(row.navn)}--${row.id.slice(0, 8)}`;
    try {
      const changed = db
        .prepare("UPDATE experience_providers SET slug = ? WHERE id = ? AND (slug IS NULL OR slug = '')")
        .run(base, row.id).changes;
      updated += changed;
    } catch {
      // Rare: duplicate slug (two providers with identical name+id-prefix).
      // Append more of the id to break the tie.
      const fallback = `${slugify(row.navn)}--${row.id.replace(/-/g, "").slice(0, 12)}`;
      try {
        const changed = db
          .prepare("UPDATE experience_providers SET slug = ? WHERE id = ? AND (slug IS NULL OR slug = '')")
          .run(fallback, row.id).changes;
        updated += changed;
      } catch { /* give up on this row */ }
    }
  }
  return updated;
}

/**
 * Norwegian→English synonym map for the /sok search route.
 * Allows Norwegian-speaking users to find experiences with English-language
 * titles. Keys: lowercase Norwegian terms. Values: English equivalents to OR
 * into the LIKE clauses. Kept small and curated — only terms with confirmed
 * gaps in the production DB (all experience titles are in English).
 */
const SEARCH_SYNONYMS: Record<string, string[]> = {
  hval:        ["whale"],
  hvalsafari:  ["whale"],
  nordlys:     ["aurora", "northern lights"],
  nordlyset:   ["aurora", "northern lights"],
  brevandring: ["glacier"],
  isbre:       ["glacier"],
  hundespann:  ["dog"],
  reinsdyr:    ["reindeer"],
  sjøørn:      ["eagle"],
  klatring:    ["climb"],
  klatre:      ["climb"],
  kajak:       ["kayak"],
  kajakk:      ["kayak"],
  badstue:     ["sauna"],
  vandring:    ["hike", "hiking"],
  fjelltur:    ["mountain", "hike"],
  midnattssol: ["midnight"],
  rorbu:       ["cabin", "fisherman"],
  fiske:       ["fishing"],
  dykking:     ["dive", "diving"],
};

/** Expand one query token with Norwegian→English synonyms (returns ≥1 term). */
export function expandSearchTerm(term: string): string[] {
  const lower = term.toLowerCase();
  // Own entries only: "constructor" is a word, not Object.prototype's.
  const synonyms = Object.prototype.hasOwnProperty.call(SEARCH_SYNONYMS, lower) ? SEARCH_SYNONYMS[lower] : [];
  return synonyms.length > 0 ? [lower, ...synonyms] : [lower];
}

/**
 * Word endings stripped from a DiscoverFilter.text_terms word for one more,
 * shorter variant, so a plural or definite form also finds the base form in
 * the text: "fjords" → fjord, "whales" → whale, "nordlyset" → nordlys,
 * "hvalsafarier" → hvalsafari, "fjordene" → fjord. The longest ending that
 * leaves at least MIN_TEXT_TERM_STEM_LENGTH letters goes ("market" keeps its
 * "et": "mark" would also hit Finnmark and Telemark). A stem only adds
 * matches: it is a prefix of the word, and the text is LIKE-searched for
 * substrings. Used by buildDiscoverWhere() (textTermVariants) only; web /sok
 * (searchPublishedExperiences → expandSearchTerm) is unchanged.
 */
export const TEXT_TERM_STEM_SUFFIXES: readonly string[] = ["ene", "ane", "ies", "er", "ar", "en", "et", "es", "s"];
export const MIN_TEXT_TERM_STEM_LENGTH = 5;

/** The LIKE variants of one text_terms word: itself, its stem, and the SEARCH_SYNONYMS of both. */
export function textTermVariants(term: string): string[] {
  const lower = term.toLowerCase();
  const suffix = TEXT_TERM_STEM_SUFFIXES
    .filter((s) => lower.endsWith(s) && lower.length - s.length >= MIN_TEXT_TERM_STEM_LENGTH)
    .sort((a, b) => b.length - a.length)[0];
  const variants = expandSearchTerm(lower);
  if (suffix) variants.push(...expandSearchTerm(lower.slice(0, -suffix.length)));
  return [...new Set(variants)];
}

/** Free-text search over PUBLISHED experiences (title/description/category/place).
 *  Reuses the publish gate so search only ever returns rows that have a live
 *  detail page. Tokenised AND match — every whitespace-separated term must hit
 *  at least one searchable column. Norwegian query terms are expanded via
 *  SEARCH_SYNONYMS so e.g. "hval" also matches English-titled whale experiences. */
export function searchPublishedExperiences(query: string, limit = 30): ExperienceCardRow[] {
  const q = String(query || "").trim();
  if (!q) return [];
  const terms = q.split(/\s+/).filter((t) => t.length > 0).slice(0, 8);
  if (terms.length === 0) return [];
  const db = getDb(VERTICAL);
  const params: Record<string, unknown> = { limit: Math.max(1, Math.min(1000, limit)), withheld: JSON.stringify(withheldExperienceIds(terms, db)) };
  const termClauses = terms.map((t, i) => {
    // Expand Norwegian term into [original, ...english_synonyms]
    const expanded = expandSearchTerm(t);
    const fieldClauses = expanded.flatMap((et, ei) => {
      const key = `t${i}_${ei}`;
      params[key] = `%${et.toLowerCase()}%`;
      return [
        `lower(e.title) LIKE @${key}`,
        `lower(COALESCE(e.description,'')) LIKE @${key}`,
        `lower(COALESCE(e.category,'')) LIKE @${key}`,
        `lower(COALESCE(e.fylke,'')) LIKE @${key}`,
        `lower(COALESCE(e.kommune,'')) LIKE @${key}`,
      ];
    });
    return `(${fieldClauses.join(" OR ")})`;
  });
  const rows = db
    .prepare(
      `SELECT ${CARD_COLS} FROM experiences e
       LEFT JOIN experience_providers p ON p.id = e.provider_id
       WHERE e.slug IS NOT NULL AND ${shownSql()}
         AND ${termClauses.join(" AND ")}
         AND e.id NOT IN (SELECT value FROM json_each(@withheld))
       ${CARD_ORDER}
       LIMIT @limit`
    )
    .all(params) as Record<string, unknown>[];
  return rows.map(hydrateCardRow);
}

export interface OpplevagentSokResult {
  rows: ExperienceCardRow[];
  /** The place the rows are near, when the text names one no experience mentions. */
  near?: { name: string; lat: number; lng: number };
  /** The text is that place alone: the rows are nearest first. */
  nearestFirst?: boolean;
}

/**
 * The «Produsenter» part of Opplevagent's GET /sok: the producers with every
 * word as it is written (searchGardssalgProvidersByQuery), and with a drink
 * word in the text also the producers of that kind where it says
 * («ølsmaking i Bergen», «sideri Hardanger»); «gårdssalg» is every kind. By
 * name, as before.
 */
export function runOpplevagentSokProducerSearch(q: string, limit = 30): GardssalgSearchByQueryRow[] {
  const written = searchGardssalgProvidersByQuery(q, limit);
  const intent = require("./experiences-query-intent") as typeof import("./experiences-query-intent");
  if (foreignPlaceIn(q)) return written;
  const read = intent.interpretDiscoverQuery(q);
  const types = new Set<string>(), others: string[] = [];
  for (const word of read.terms ?? []) {
    const kind = drinkWordProducerTypes(drinkWordIn(word));
    if (kind) kind.forEach((t) => types.add(t));
    else others.push(word);
  }
  if (types.size === 0 && read.category !== intent.GARDSSALG_CATEGORY) return written;
  const places: GardssalgSearchFilter[] =
    read.near ? [{ lat: read.near.lat, lng: read.near.lng, radius_km: intent.NEAR_PLACE_RADIUS_KM }]
    : read.kommune ? [{ kommune: read.kommune }]
    : read.kommuner ? read.kommuner.map((kommune) => ({ kommune }))
    : read.fylke ? [{ fylke: read.fylke }]
    : read.fylker ? read.fylker.map((fylke) => ({ fylke })) : [{}];
  const found = new Map<string, GardssalgSearchByQueryRow>(written.map((r) => [r.id, r]));
  for (const place of places) {
    for (const r of searchGardssalgProviders({ ...place, producer_type: types.size > 0 ? [...types] : undefined, q: others.join(" ") || undefined }, 50, { surface: "search" })) {
      if (r.slug && !found.has(r.id)) found.set(r.id, { id: r.id, navn: r.navn, slug: r.slug, fylke: r.fylke, kommune: r.kommune, poststed: r.poststed, producer_type: r.producer_type });
    }
  }
  return [...found.values()].sort((a, b) => (a.navn < b.navn ? -1 : a.navn > b.navn ? 1 : 0)).slice(0, limit);
}

/** How many experiences Opplevagent's GET /sok reads for a free-text query (the page shows them all). */
export const OPPLEVAGENT_SOK_TEXT_LIMIT = 60;
/** With fewer hits than this for the visitor's own words, /sok also looks for other words for the same. */
const OPPLEVAGENT_SOK_FEW = 5;
/** With this many hits for a text that is part of a name, the name is what was asked for. */
const OPPLEVAGENT_SOK_NAME_HITS = 3;

/**
 * The experience search of Opplevagent's GET /sok for a free-text query
 * (routes/experiences-seo.ts), in one place so the WebMCP search tool's
 * endpoint (routes/opplevagent-webmcp.ts, A2A dev-request
 * 2026-12-21-webmcp-forsok-leseverktoy-for-sok-paa-nettsidene, S3) gives the
 * same experiences in the same order as the page for the same words: one door
 * to the same search, not a ranking of its own («Slik rangerer vi» applies).
 *
 * The rows with every word as it is written (searchPublishedExperiences), and
 * the rows that answer the question as the AI surfaces read it
 * (interpretDiscoverQuery: «things to do in Oslo» is Oslo, «Tromso» is
 * Tromsø), in the same order as every list (CARD_ORDER). That order says
 * nothing about how well a row fits, so nothing wide is let in beside the
 * right hits: other words for the same («hundesledetur» is dog sledding) only
 * when the visitor's own give few, a category read from the text («museum»)
 * only when no row has the words, and a name («Norsk Folkemuseum») is searched
 * as it is written. The limit cuts the read rows first. Nothing is relaxed: a
 * row that lacks a word of the question is never shown as a hit. A place no
 * experience mentions («Sandvika») gives what is near it, unless the page has
 * a place already (`opts.near` false).
 *
 * The page's other steps (tag filters,
 * «Nær meg», the category/county grouping, the distance sort and the separate
 * «Produsenter» part of gårdssalg producers) only run with parameters the
 * tool never sends, or are not part of the experience list, and stay in the
 * route. Called through this module, not a direct import, so a test that
 * swaps the store out of require.cache gets the page and the endpoint bound
 * to the same database.
 */
export function runOpplevagentSokTextSearch(q: string, opts: { limit?: number; near?: boolean; radiusKm?: number } = {}): OpplevagentSokResult {
  const limit = opts.limit ?? OPPLEVAGENT_SOK_TEXT_LIMIT;
  const written = searchPublishedExperiences(q, limit);
  // Required here: experiences-query-intent.ts imports this module.
  const intent = require("./experiences-query-intent") as typeof import("./experiences-query-intent");
  if (foreignPlaceIn(q) || intent.isStockfishPurchase(q)) return { rows: written };
  if (written.length >= OPPLEVAGENT_SOK_NAME_HITS && isInPublishedName(q)) return { rows: written };
  const { hasContent, near, terms, category, ...rest } = intent.interpretDiscoverQuery(q, {}, { near: opts.near });
  // «uten museum»: nor the museums that have those words in their text.
  if (rest.not_categories) written.splice(0, written.length, ...written.filter((r) => !rest.not_categories!.includes(r.category ?? "")));
  const nearRows = (place: { name: string; lat: number; lng: number }, filter: DiscoverFilter): OpplevagentSokResult => {
    const nearest = discoverExperiences({ ...filter, lat: place.lat, lng: place.lng, radius_km: opts.radiusKm ?? intent.NEAR_PLACE_RADIUS_KM }, limit);
    if (nearest.length === 0) return { rows: written };
    const rows = (getDb(VERTICAL).prepare(`SELECT ${CARD_COLS} FROM experiences e WHERE e.slug IS NOT NULL AND e.id IN (SELECT value FROM json_each(?)) ${CARD_ORDER}`)
      .all(JSON.stringify(nearest.map((e) => e.id))) as Record<string, unknown>[]).map(hydrateCardRow);
    // The place alone: the nearest first. With words: in the lists' order, and the page offers the order by distance.
    if (Object.values(filter).some((v) => v !== undefined)) return { rows, near: place };
    const at = new Map(nearest.map((e, i) => [e.id, i]));
    return { rows: rows.sort((a, b) => (at.get(a.id ?? "") ?? 0) - (at.get(b.id ?? "") ?? 0)), near: place, nearestFirst: true };
  };
  if (!hasContent || category === intent.GARDSSALG_CATEGORY || (category && written.length > 0)) return { rows: written };

  const filter: DiscoverFilter = { ...rest, category, text_terms: terms };
  if (near) return nearRows(near, filter);
  const asWritten = JSON.stringify(written.map((r) => r.id));
  const asRead = (otherWords: boolean): Record<string, unknown>[] => {
    const { where, params } = buildDiscoverWhere(DiscoverFilterSchema.parse(filter), "all", otherWords);
    return getDb(VERTICAL)
      .prepare(
        `SELECT ${CARD_COLS} FROM experiences e
         LEFT JOIN experience_providers p ON p.id = e.provider_id
         WHERE e.slug IS NOT NULL AND ((${where.join(" AND ")}) OR e.id IN (SELECT value FROM json_each(@written)))
         ${CARD_ORDER}`
      )
      .all({ ...params, written: asWritten }) as Record<string, unknown>[];
  };
  let rows = asRead(false);
  if (rows.length < OPPLEVAGENT_SOK_FEW && terms?.some((t) => searchWordVariants(t).length > 0)) rows = asRead(true);
  const town = rows.length === 0 && opts.near !== false ? intent.readAsNearTown({ hasContent, ...rest, terms }) : null;
  if (town) return nearRows(town.near, { ...filter, fylke: undefined, text_terms: town.terms });
  if (rows.length > limit) {
    const own = new Set<unknown>(written.map((r) => r.id));
    let room = limit - own.size;
    rows = rows.filter((r) => own.has(r.id) || room-- > 0);
  }
  return { rows: rows.map(hydrateCardRow) };
}

/**
 * Builds a `<column> IN (@p0, @p1, ...)` fragment + bound params for a fylke
 * filter, bridging pre-2024/2020 fylke-reform-era spellings via
 * fylkeEquivalents() (see norway-fylke.ts) — a caller-supplied "Troms" must
 * still match a DB row stored as the pre-2024 "Troms og Finnmark", and vice
 * versa. This is the SAME bridging buildDiscoverWhere() applies to
 * /discover's fylke filter, factored out so any other fylke-filtered query
 * (e.g. the admin verification-status-breakdown diagnostic in
 * routes/opplevelser.ts) reuses it directly instead of risking a bare
 * `fylke = @fylke` copy that silently drifts from /discover's real matching
 * semantics (dev-request 2026-09-11-experiences-discover-filter-viser-ikke-
 * nye-rader, round-3 fix-up).
 *
 * `paramPrefix` lets two calls in the same query (there are none today, but
 * future-proofing costs nothing) bind non-colliding placeholder names.
 */
export function buildFylkeInClause(
  fylke: string | readonly string[],
  column = "fylke",
  paramPrefix = "fylke"
): { sql: string; params: Record<string, string> } {
  // Several fylker (DiscoverFilter.fylker): any of them, each with its equivalents.
  const equivalents = typeof fylke === "string"
    ? fylkeEquivalents(fylke)
    : [...new Set(fylke.flatMap((f) => fylkeEquivalents(f)))];
  const params: Record<string, string> = {};
  const placeholders = equivalents.map((v, i) => {
    const key = `${paramPrefix}${i}`;
    params[key] = v;
    return `@${key}`;
  });
  return { sql: `${column} IN (${placeholders.join(", ")})`, params };
}

/**
 * Case-insensitive `<column> = kommune` fragment. An AI caller writes
 * "tromsø" or "TROMSØ" as often as "Tromsø"; an exact match missed those,
 * the filter was relaxed away and the caller got a nationwide list (ChatGPT
 * app re-review 2026-10-03). SQLite's lower() folds ASCII only, so the
 * caller's value is also bound in the stored title-case form ("ålesund" →
 * "Ålesund", "nord-fron" → "Nord-Fron").
 */
export function buildKommuneEqClause(
  kommune: string,
  column = "kommune",
  paramPrefix = "kommune"
): { sql: string; params: Record<string, string> } {
  const raw = kommune.trim();
  const titled = raw
    .toLocaleLowerCase("nb-NO")
    .replace(/(^|[\s-])(\p{L})/gu, (_m, sep: string, ch: string) => sep + ch.toLocaleUpperCase("nb-NO"));
  return {
    sql: `(${column} = @${paramPrefix} OR lower(${column}) = lower(@${paramPrefix}) OR ${column} = @${paramPrefix}Titled)`,
    params: { [paramPrefix]: raw, [`${paramPrefix}Titled`]: titled },
  };
}

/**
 * Builds a `<column> IN (...)` fragment + bound params for a kommune LIST
 * filter — the multi-kommune counterpart to a plain `kommune = @kommune`
 * equality, driven by DiscoverFilter.kommuner (dev-request 2026-09-21-
 * opplevagent-discovery-regionnavn-utenfor-kommune-fylke: a curated tourist-
 * region name, e.g. "Lofoten", is expanded to its constituent kommune
 * display names in experiences-a2a.ts's parseExperiencesIntent() BEFORE
 * reaching here — see REGION_TO_KOMMUNER in norway-fylke.ts). Unlike
 * buildFylkeInClause() above, this takes the list AS GIVEN — no alias/
 * equivalence expansion — because the values it receives are already a
 * literal, curated set, not a free-form caller string needing
 * normalisation. Values are always bound as params, never string-
 * concatenated. Caller must ensure `kommuner` is non-empty (an empty list
 * would build a syntactically invalid `IN ()`).
 */
export function buildKommuneInClause(
  kommuner: readonly string[],
  column = "kommune",
  paramPrefix = "kommune"
): { sql: string; params: Record<string, string> } {
  const params: Record<string, string> = {};
  const placeholders = kommuner.map((v, i) => {
    const key = `${paramPrefix}${i}`;
    params[key] = v;
    return `@${key}`;
  });
  return { sql: `${column} IN (${placeholders.join(", ")})`, params };
}

// ─── Season-filter vocabulary (ChatGPT app review 2026-09-24) ─────────────
// `experiences.season` is a JSON array written by several enrichment paths
// that never agreed on one spelling: the same row set carries "winter" AND
// "vinter", "autumn" AND "host"/"høst", "spring" AND "vaar"/"vår", and
// "year_round" AND "all_year". The filter used to LIKE-match only the
// caller's literal string, so `season:"winter"` silently dropped every
// "vinter" row (e.g. Aurora Safari Camp, Tromsø dog sledding) — the direct
// cause of the failed «Hva kan vi finne på i Troms om vinteren?» review case.
// A caller may also pass the Norwegian word itself («vinter»), so the
// expansion runs from ANY known spelling to ALL spellings of that season.
const SEASON_SPELLINGS: ReadonlyArray<readonly string[]> = [
  ["winter", "vinter"],
  ["summer", "sommer"],
  ["spring", "vår", "vaar", "var"],
  ["autumn", "fall", "høst", "host", "haust"],
];
const YEAR_ROUND_SPELLINGS: readonly string[] = ["year_round", "all_year", "helår", "hele_året"];

/**
 * Every stored spelling that means the same season as `season`
 * (case-insensitive). Unknown values pass through unchanged, so a filter
 * value this table does not know still matches exactly as it did before.
 * Exported for testing.
 */
export function seasonFilterSpellings(season: string): string[] {
  const s = season.trim().toLowerCase();
  const group = SEASON_SPELLINGS.find((g) => g.includes(s));
  return group ? [...group] : [s];
}

const hasNbLower = new WeakSet<object>();
/** nb_lower(text) in SQL: lower case also for Æ, Ø and Å (as in database/init-dental.ts). */
function withNbLower(db: ReturnType<typeof getDb>): void {
  if (hasNbLower.has(db)) return;
  db.function("nb_lower", { deterministic: true }, (value: unknown) => (typeof value === "string" ? value.toLowerCase() : value));
  hasNbLower.add(db);
}

/**
 * Builds the WHERE-clause fragments + bound params shared by
 * discoverExperiences() and countDiscoverExperiences() — factored out so the
 * two can NEVER drift apart (see countDiscoverExperiences()'s doc comment for
 * why that guarantee matters). `f` must already be DiscoverFilterSchema-parsed.
 * No LIMIT/params.limit (that's caller-specific: a page query needs it, a
 * COUNT(*) doesn't). Reads the DB only for a text term that is an organic word
 * (withheldExperienceIds), for a radius (misplacedExperiences) and for a text
 * term that has other words (otherWordsFor).
 *
 * `textTerms` (discoverExperiencesRelaxed only): with "any" or "activity" a row
 * needs only some of several f.text_terms (TextTermsMode); textMatchedSql then
 * counts how many it has. `otherWords` false: only the words themselves, not
 * searchWordVariants().
 */
function buildDiscoverWhere(f: DiscoverFilter, textTerms: TextTermsMode = "all", otherWords = true): {
  where: string[];
  params: Record<string, unknown>;
  hasGeo: boolean;
  originLat: number | undefined;
  originLng: number | undefined;
  /** ORDER BY prefix for text_terms (rows with more of the terms, then more in the title, first), and for added_since (newest first); "" without either. */
  textOrderSql: string;
  /** True with added_since: the ORDER BY puts the newest created_at first (after the matched-term count, when there is one). */
  newestFirst: boolean;
  /** Unless `textTerms` is "all": the SQL expression for how many of f.text_terms a row has. */
  textMatchedSql?: string;
} {
  // The publish gate is PUBLISH_GATE_SQL itself — verified + confidence
  // high/medium + provider brreg_active + canonical (never a dedup-merged
  // duplicate, dev-request 2026-07-04-opplevagent-dedup-og-norske-titler
  // item 1) + provider not catalog_hidden (dev-request 2026-09-02-
  // experiences-skrivepause-catalog-hidden-og-rapportspraak, del 2). This
  // used to be an inline copy of the same clauses; one constant now, so the
  // set /discover surfaces can never drift from the detail page / sitemap.
  const where: string[] = [shownSql()];
  const params: Record<string, unknown> = {};

  // near-me geo filter (dev-request 2026-07-04-opplevagent-naer-meg-geosok,
  // item 2). Both lat+lng present is enforced by DiscoverFilterSchema's
  // refine, so narrowing on both together here is exact (not just a hint).
  const hasGeo = typeof f.lat === "number" && typeof f.lng === "number";
  const originLat = f.lat;
  const originLng = f.lng;
  if (hasGeo && typeof originLat === "number" && typeof originLng === "number") {
    // Never fabricate a distance: a row with no geocoded location at all
    // (geo_precision IS NULL, e.g. never backfilled, or backfill failed) is
    // excluded outright rather than surfaced without a distance_km.
    where.push("e.loc_lat IS NOT NULL AND e.loc_lon IS NOT NULL AND e.geo_precision IS NOT NULL");
    if (typeof f.radius_km === "number") {
      // Bounding-box pre-filter (cheap, SQL-level) — mirrors the pattern in
      // src/services/marketplace-registry.ts's discover(): a coarse degrees-
      // based box first, then the exact haversine cut (+ real distance_km)
      // is computed in JS on the (small) surviving set below.
      const latDelta = f.radius_km / 111.0; // ~111km per degree latitude
      const lngDelta = f.radius_km / (111.0 * Math.cos((originLat * Math.PI) / 180));
      const box = "e.loc_lat BETWEEN @geoLatMin AND @geoLatMax AND e.loc_lon BETWEEN @geoLngMin AND @geoLngMax";
      params.geoLatMin = originLat - latDelta;
      params.geoLatMax = originLat + latDelta;
      params.geoLngMin = originLng - lngDelta;
      params.geoLngMax = originLng + lngDelta;
      const misplaced = misplacedExperiences();
      if (misplaced.size === 0) where.push(box);
      else {
        // These are in the box when their kommune is, not when the stored point is.
        where.push("((" + box + " AND e.id NOT IN (SELECT value FROM json_each(@geoMisplaced))) OR e.id IN (SELECT value FROM json_each(@geoMovedIn)))");
        params.geoMisplaced = JSON.stringify([...misplaced.keys()]);
        params.geoMovedIn = JSON.stringify([...misplaced].filter(([, p]) => Math.abs(p.lat - originLat) <= latDelta && Math.abs(p.lng - originLng) <= lngDelta).map(([id]) => id));
      }
    }
  }

  if (f.fylke) {
    // Bridge pre-2024/2020 fylke-reform era spellings against whatever era
    // the DB row's fylke column happens to be in (see norway-fylke.ts) —
    // a caller-supplied "Troms" must still match a DB row stored as the
    // pre-2024 "Troms og Finnmark", and vice versa.
    const { sql, params: fylkeParams } = buildFylkeInClause(f.fylke, "e.fylke");
    where.push(sql);
    Object.assign(params, fylkeParams);
  }
  if (f.kommune) {
    const { sql, params: kommuneParams } = buildKommuneEqClause(f.kommune, "e.kommune");
    where.push(sql);
    Object.assign(params, kommuneParams);
  }
  if (f.kommuner && f.kommuner.length > 0) {
    const { sql, params: kommunerParams } = buildKommuneInClause(f.kommuner, "e.kommune", "kommuner");
    where.push(sql);
    Object.assign(params, kommunerParams);
  }
  if (f.fylker && f.fylker.length > 0) {
    const { sql, params: fylkerParams } = buildFylkeInClause(f.fylker, "e.fylke", "fylker");
    where.push(sql);
    Object.assign(params, fylkerParams);
  }
  if (f.category) { where.push("e.category = @category"); params.category = f.category; }
  if (f.not_categories && f.not_categories.length > 0) {
    where.push("(e.category IS NULL OR e.category NOT IN (SELECT value FROM json_each(@notCategories)))");
    params.notCategories = JSON.stringify(f.not_categories);
  }
  if (f.indoor_outdoor) { where.push("e.indoor_outdoor IN (@io, 'both')"); params.io = f.indoor_outdoor; }
  // Rain/snow → prefer indoor + weather-independent.
  if (f.weather === "rain" || f.weather === "snow") {
    where.push("(e.indoor_outdoor IN ('indoor','both') OR e.weather_dependent = 0)");
  }
  if (f.season) {
    // Any spelling of the requested season, or any year-round marker; a row
    // with no season data stays included, as before. See seasonFilterSpellings().
    const likes: string[] = ["e.season IS NULL"];
    [...seasonFilterSpellings(f.season), ...YEAR_ROUND_SPELLINGS].forEach((spelling, i) => {
      likes.push(`lower(e.season) LIKE @season${i}`);
      params[`season${i}`] = `%"${spelling}"%`;
    });
    where.push(`(${likes.join(" OR ")})`);
  }
  if (typeof f.group_size === "number") {
    where.push("(e.group_min IS NULL OR e.group_min <= @gs) AND (e.group_max IS NULL OR e.group_max >= @gs)");
    params.gs = f.group_size;
  }
  if (typeof f.age === "number") { where.push("(e.min_age IS NULL OR e.min_age <= @age)"); params.age = f.age; }
  if (typeof f.max_price === "number") { where.push("(e.price_from IS NULL OR e.price_from <= @maxp)"); params.maxp = f.max_price; }
  if (typeof f.duration_max === "number") { where.push("(e.duration_min IS NULL OR e.duration_min <= @dmax)"); params.dmax = f.duration_max; }
  if (f.language) { where.push("(e.languages IS NULL OR e.languages LIKE @lang)"); params.lang = `%"${f.language}"%`; }

  // text_terms: AND over the terms, each an OR over its variants
  // (textTermVariants: stem and SEARCH_SYNONYMS; searchWordVariants: other
  // words for the same activity, a leading space being the start of a word)
  // and the four text columns. In the title, the word itself counts before
  // another word for it.
  // gardssalgLikePattern() escapes LIKE metacharacters and turns æ/ø/å into
  // `_`, because SQLite's lower() folds ASCII only ("Ørnesafari" must still
  // match "ørnesafari"). A row that passes is then read with the letters
  // themselves (nb_lower), or «bær» would be «Bergen» and «gås» «gass».
  // Unless `textTerms` is "all", some of the terms are enough and the
  // per-term matches are counted.
  let textOrderSql = "";
  let textMatchedSql: string | undefined;
  if (f.text_terms && f.text_terms.length > 0) {
    const termHits: string[] = [];
    const titleHits: string[] = [];
    f.text_terms.forEach((term, i) => {
      // «rib» stands at the start of a word, or it is «tribunen» and «galleributikken».
      const own = isWholeWordStart(term) ? [` ${term}`] : textTermVariants(term);
      const variants = [...new Set([...own, ...(otherWords ? otherWordsFor(term) : [])])];
      const keys = variants.map((variant, vi) => {
        const k = `tt${i}_${vi}`, pattern = gardssalgLikePattern(variant);
        params[k] = `%${pattern}%`;
        const letters = variant.toLowerCase().replace(/[\\%_]/g, "\\$&");
        if (letters === pattern) return { k };
        params[`${k}l`] = `%${letters}%`;
        return { k, letters: `${k}l` };
      });
      if (keys.some((key) => key.letters)) withNbLower(getDb(VERTICAL));
      const has = (fn: string, c: string, k: string) => `' ' || ${fn}(COALESCE(${c},'')) || ' ' LIKE @${k} ESCAPE '\\'`;
      const like = (cols: string[], of = keys) =>
        of.flatMap(({ k, letters }) => cols.map((c) => (letters ? `(${has("lower", c, k)} AND ${has("nb_lower", c, letters)})` : has("lower", c, k)))).join(" OR ");
      termHits.push(`(${like(["e.title", "e.title_no", "e.description", "e.subcategory"])})`);
      const inTitle = `CASE WHEN ${like(["e.title", "e.title_no"], keys.slice(0, own.length))} THEN 2`;
      titleHits.push(variants.length > own.length ? `(${inTitle} WHEN ${like(["e.title", "e.title_no"], keys.slice(own.length))} THEN 1 ELSE 0 END)` : `(${inTitle} ELSE 0 END)`);
    });
    const withheld = withheldExperienceIds(f.text_terms, getDb(VERTICAL));
    if (withheld.length > 0) {
      where.push("e.id NOT IN (SELECT value FROM json_each(@withheld))");
      params.withheld = JSON.stringify(withheld);
    }
    const titleRank = `(${titleHits.join(" + ")}) DESC, `;
    if (textTerms !== "all" && termHits.length > 1) {
      textMatchedSql = `(${termHits.map((h) => `(CASE WHEN ${h} THEN 1 ELSE 0 END)`).join(" + ")})`;
      if (textTerms === "activity") where.push(...termHits.filter((_, i) => isKnownActivityWord(f.text_terms![i])));
      else where.push(`(${termHits.join(" OR ")})`);
      textOrderSql = `${textMatchedSql} DESC, ${titleRank}`;
    } else {
      where.push(...termHits);
      textOrderSql = titleRank;
    }
  }

  // added_since (S2, see DiscoverFilterBaseSchema): an inclusive lower bound
  // on created_at. julianday() reads both stored forms (SQLite datetime('now')
  // "YYYY-MM-DD HH:MM:SS" UTC, and ISO with `Z`); a NULL or unreadable
  // created_at gives NULL and the row is left out. Only narrows: the publish
  // gate above is untouched.
  // Newest first; the matched-term count, when there is one, still comes first,
  // so the SQL LIMIT keeps the rows with the most terms (the top count is the
  // only one kept, so the answer is newest first all the same).
  const newestFirst = !!f.added_since;
  if (newestFirst) {
    where.push("julianday(e.created_at) >= julianday(@addedSince)");
    params.addedSince = f.added_since;
    const recency = "julianday(e.created_at) DESC, ";
    textOrderSql = textMatchedSql ? `${textMatchedSql} DESC, ${recency}${textOrderSql.slice(`${textMatchedSql} DESC, `.length)}` : `${recency}${textOrderSql}`;
  }

  return { where, params, hasGeo, originLat, originLng, textOrderSql, newestFirst, textMatchedSql };
}

/**
 * True count of PUBLISHED experiences matching `filter` — independent of any
 * page size. Companion to discoverExperiences()/discoverExperiencesRelaxed().
 *
 * Root cause this closes (dev-request 2026-09-11-discover-apply-sync): GET
 * /discover's JSON `count` field was always `results.length`, and
 * discoverExperiences()'s SQL always ends `LIMIT @limit` (default 20, hard-
 * capped at 100) — so once a fylke/category slice already had ≥ limit
 * published rows, `count` could never increase again no matter how many more
 * matching rows a bulk-load/content-refresh apply call went on to insert and
 * publish. Confirmed live: apply:true bulk-loads kept reporting real
 * inserted-row counts while GET /discover?fylke=<X> (or ?category=<Y>)
 * stayed flat for days. This was never a caching/stale-index problem —
 * discoverExperiences() already reads the live `experiences` table fresh on
 * every call, through the SAME sqlite connection every write goes through
 * (see db-factory.ts) — the endpoint simply never exposed an UNbounded
 * count. countDiscoverExperiences() reuses buildDiscoverWhere() — the EXACT
 * same WHERE/PUBLISH_GATE_SQL predicate discoverExperiences() itself builds
 * — so this total can never drift from what a page of results would agree
 * with.
 *
 * Caveat: when both a geo origin AND radius_km are given, this counts the
 * cheap SQL bounding-box candidates (the same pre-filter discoverExperiences()
 * uses before its exact in-JS haversine cut), so it can slightly overcount at
 * the box's corners for that one filter combination. Every other filter
 * combination — including the fylke/category case this fix targets — is exact.
 *
 * `opts.textTermsMatched`: a discoverExperiencesRelaxed() result's
 * textTermsMatched. Its rows have that many of filter.text_terms, not all of
 * them, so this counts the rows with at least that many instead (REST
 * /discover?q=, dev-request 2026-10-16-opplevagent-mcp-fritekst-query S4);
 * without it the total of such a page would be 0.
 */
export function countDiscoverExperiences(filter: DiscoverFilter = {}, opts: { textTermsMatched?: number; textTermsMode?: "activity" } = {}): number {
  const f = DiscoverFilterSchema.parse(filter);
  const db = getDb(VERTICAL);
  const atLeast = opts.textTermsMatched;
  const { where, params, textMatchedSql } = buildDiscoverWhere(f, atLeast === undefined ? "all" : opts.textTermsMode ?? "any");
  if (textMatchedSql && atLeast !== undefined) {
    where.push(`${textMatchedSql} >= @textTermsAtLeast`);
    params.textTermsAtLeast = atLeast;
  }
  const row = db
    .prepare(
      `SELECT COUNT(*) AS total FROM experiences e
       LEFT JOIN experience_providers p ON p.id = e.provider_id
       WHERE ${where.join(" AND ")}`
    )
    .get(params) as { total: number } | undefined;
  return row?.total ?? 0;
}

// How long publishedKommuneSet() reuses its answer. New kommuner appear only
// when a bulk load publishes rows; five minutes late is harmless there.
const PUBLISHED_KOMMUNE_SET_TTL_MS = 5 * 60_000;
let publishedKommuneCache: { db: unknown; at: number; set: ReadonlySet<string> } | null = null;

/**
 * The kommune values that have at least one experience /discover can return
 * (PUBLISH_GATE_SQL). interpretDiscoverQuery() (experiences-query-intent.ts)
 * checks a kommune read from free text against it: a gazetteer name with
 * nothing published under it (a bygd such as Geiranger, or a town the
 * catalogue files under its kommune) is searched as its fylke instead of
 * returning nothing. It also reads the kommuner listed here that the gazetteer
 * lacks (Lyngen, Sirdal) as places (dev-request 2026-10-16-opplevagent-mcp-
 * fritekst-query, S2). Cached for PUBLISHED_KOMMUNE_SET_TTL_MS per DB handle;
 * the same Set object while cached. Read-only.
 */
export function publishedKommuneSet(): ReadonlySet<string> {
  const db = getDb(VERTICAL);
  const now = Date.now();
  if (publishedKommuneCache && publishedKommuneCache.db === db && now - publishedKommuneCache.at < PUBLISHED_KOMMUNE_SET_TTL_MS) {
    return publishedKommuneCache.set;
  }
  const rows = db
    .prepare(
      `SELECT DISTINCT e.kommune AS kommune FROM experiences e
       LEFT JOIN experience_providers p ON p.id = e.provider_id
       WHERE ${shownSql()} AND e.kommune IS NOT NULL AND TRIM(e.kommune) != ''`
    )
    .all() as Array<{ kommune: string }>;
  const set: ReadonlySet<string> = new Set(rows.map((r) => r.kommune));
  publishedKommuneCache = { db, at: now, set };
  return set;
}

/**
 * dev-request 2026-10-06-opplevagent-visning-mcp-og-tilbydersider: which of the
 * group_size / age / language filters the caller used cannot narrow anything
 * because NO published experience carries the underlying field (the filter SQL
 * lets NULL rows through, so such a filter silently matches everything).
 * Returned as the filter's own names so an agent can say so honestly. Read-only.
 */
export function unfilterableDiscoverFields(
  filter: { group_size?: number; age?: number; language?: string }
): Array<"group_size" | "age" | "language"> {
  const wants = {
    group_size: typeof filter.group_size === "number",
    age: typeof filter.age === "number",
    language: !!filter.language,
  };
  if (!wants.group_size && !wants.age && !wants.language) return [];
  const db = getDb(VERTICAL);
  const row = db
    .prepare(
      `SELECT
         SUM(CASE WHEN e.group_min IS NOT NULL OR e.group_max IS NOT NULL THEN 1 ELSE 0 END) AS g,
         SUM(CASE WHEN e.min_age IS NOT NULL THEN 1 ELSE 0 END) AS a,
         SUM(CASE WHEN e.languages IS NOT NULL AND TRIM(e.languages) NOT IN ('', '[]', 'null') THEN 1 ELSE 0 END) AS l
       FROM experiences e
       LEFT JOIN experience_providers p ON p.id = e.provider_id
       WHERE ${shownSql()}`
    )
    .get() as { g: number | null; a: number | null; l: number | null } | undefined;
  const out: Array<"group_size" | "age" | "language"> = [];
  if (wants.group_size && !(row?.g)) out.push("group_size");
  if (wants.age && !(row?.a)) out.push("age");
  if (wants.language && !(row?.l)) out.push("language");
  return out;
}

/**
 * Intent-discovery query — the heart of "Hva kan vi finne på i [sted]".
 *
 * Only surfaces rows that are publishable: verified experience whose provider
 * is brreg_active, confidence >= medium. Weather/season/group/age narrow the
 * set; final fine-ranking is left to the MCP/agent layer.
 */
export function discoverExperiences(
  filter: DiscoverFilter = {},
  limit = 20
): Array<Experience & { id: string; tags: ExperienceTag[]; distance_km?: number }> {
  return queryDiscoverExperiences(filter, limit).results;
}

// Discover's tie-break within the same text rank and confidence (dev-request
// 2026-10-17-integrasjonstest-oppfolging, AI-7): rows a guest can act on come
// first — a price and a booking link, then one of the two, then neither — and
// the title only after that. «hvalsafari i Tromsø» used to open with a row
// that has neither, only because its title sorts first. A price of 0 (free)
// is a price.
const DISCOVER_DATA_COMPLETE_ORDER =
  "((e.price_from IS NOT NULL) + (NULLIF(TRIM(e.booking_url), '') IS NOT NULL)) DESC";

/**
 * experiences.created_at as epoch ms, read the way julianday() reads it in
 * buildDiscoverWhere (SQLite "YYYY-MM-DD HH:MM:SS" is UTC; ISO with `Z` or an
 * offset as given). NaN when missing or unreadable. Used only to order the
 * geo branch of an added_since search.
 */
function createdAtJulianMs(createdAt: unknown): number {
  if (typeof createdAt !== "string" || !createdAt.trim()) return NaN;
  const s = createdAt.trim();
  const hasZone = s.length > 10 && /(?:Z|[+-]\d{2}:?\d{2})$/i.test(s);
  return Date.parse(hasZone ? s : (s.length === 10 ? `${s}T00:00:00Z` : `${s.replace(" ", "T")}Z`));
}

/**
 * How a row meets several text_terms: it has all of them, at least one of them
 * ("any"), or at least the ones that are an activity ("activity",
 * isKnownActivityWord: «badstue» in «billig badstue»).
 */
type TextTermsMode = "all" | "any" | "activity";

/** Do these words name an activity, and say something else too? */
function namesAnActivity(terms: readonly string[] | undefined): boolean {
  return !!terms?.some(isKnownActivityWord) && !terms.every(isKnownActivityWord);
}

/**
 * discoverExperiences(), plus the text_terms step of
 * discoverExperiencesRelaxed() with `textTerms` "any" or "activity": the rows with the most
 * of several f.text_terms (at least one), and how many that is. One query,
 * where trying "all but one, all but two, …" took up to n-1 scans.
 */
function queryDiscoverExperiences(
  filter: DiscoverFilter,
  limit: number,
  textTerms: TextTermsMode = "all"
): { results: Array<Experience & { id: string; tags: ExperienceTag[]; distance_km?: number }>; textTermsMatched?: number } {
  const f = DiscoverFilterSchema.parse(filter);
  const db = getDb(VERTICAL);

  const { where, params, hasGeo, originLat, originLng, textOrderSql, newestFirst, textMatchedSql } = buildDiscoverWhere(f, textTerms);

  // When a geo origin is given, the true top-N-by-distance can't be decided
  // in SQL (no haversine there), so the SQL LIMIT is widened to a generous
  // candidate cap and the real cut to `limit` happens after the exact
  // distance is computed + sorted in JS below — otherwise SQL's default
  // ORDER BY could discard closer rows before the distance sort ever sees them.
  const GEO_CANDIDATE_CAP = 2000;
  params.limit = hasGeo ? GEO_CANDIDATE_CAP : Math.max(1, Math.min(100, limit));

  const sql = `
    SELECT e.*${textMatchedSql ? `, ${textMatchedSql} AS text_terms_matched` : ""} FROM experiences e
    LEFT JOIN experience_providers p ON p.id = e.provider_id
    WHERE ${where.join(" AND ")}
    ORDER BY ${textOrderSql}CASE e.confidence WHEN 'high' THEN 0 WHEN 'medium' THEN 1 ELSE 2 END, ${DISCOVER_DATA_COMPLETE_ORDER}, e.title ASC
    LIMIT @limit
  `;
  const rows = db.prepare(sql).all(params) as Array<Record<string, unknown>>;
  const hydrated = rows.map(hydrateExperience);

  // Not "all": keep the rows with the most terms. SQL orders by that
  // count, but the radius cut below can remove the first rows, so the top
  // is taken from what is left.
  const matchedById = textMatchedSql ? new Map(rows.map((r) => [r.id as string, Number(r.text_terms_matched)])) : null;
  const withMostTerms = <T extends { id: string }>(list: T[]): { results: T[]; textTermsMatched?: number } => {
    if (!matchedById || list.length === 0) return { results: list };
    const top = Math.max(...list.map((e) => matchedById.get(e.id) ?? 0));
    return { results: list.filter((e) => matchedById.get(e.id) === top), textTermsMatched: top };
  };

  if (!hasGeo || typeof originLat !== "number" || typeof originLng !== "number") return withMostTerms(hydrated);

  // Exact haversine distance + radius cut + ascending-distance sort. The
  // WHERE clause above already guarantees loc_lat/loc_lon/geo_precision are
  // non-null for every row reaching here, so distance_km is always a real
  // number (never fabricated for an ungeocoded row).
  const misplaced = misplacedExperiences();
  let withDistance = hydrated.map((e) => {
    const at = misplaced.get(e.id) ?? { lat: e.loc_lat as number, lng: e.loc_lon as number };
    return { ...e, loc_lat: at.lat, loc_lon: at.lng, distance_km: Math.round(haversineDistanceKm(originLat, originLng, at.lat, at.lng) * 10) / 10 };
  });
  if (typeof f.radius_km === "number") {
    const radiusKm = f.radius_km;
    withDistance = withDistance.filter((e) => e.distance_km <= radiusKm);
  }
  const { results, textTermsMatched } = withMostTerms(withDistance);
  results.sort((a, b) => a.distance_km - b.distance_km);
  // added_since: newest first here too (stable: nearer first on equal created_at).
  if (newestFirst) {
    const createdDay = new Map(rows.map((r) => {
      const ms = createdAtJulianMs(r.created_at);
      return [r.id as string, Number.isFinite(ms) ? ms : 0];
    }));
    results.sort((a, b) => (createdDay.get(b.id) ?? 0) - (createdDay.get(a.id) ?? 0));
  }
  return { results: results.slice(0, Math.max(1, Math.min(100, limit))), textTermsMatched };
}

// ─── Distance/precision label (dev-request 2026-07-04-opplevagent-naer-meg-
// geosok, item 3: «Nær meg» on /sok) ──────────────────────────────────────
// PURE — no DB access. Mirrors the geo_precision honesty rule enforced
// server-side by discoverExperiences() above: an 'address'-precision row
// (geocoded from the provider's real street address) gets an exact
// "2,4 km unna" distance; a 'kommune'-precision row (municipality-centroid
// fallback — see experiences-geocode-worker.ts Step C) NEVER claims a
// street-level distance, since none exists — it says "i <kommune> kommune"
// instead. Returns null when there's nothing honest to say (no geo_precision
// at all, i.e. the row was never geocoded / excluded from a geo search).
export function formatDistanceLabel(
  distance_km: number | null | undefined,
  geo_precision: "address" | "kommune" | null | undefined,
  kommune?: string | null
): string | null {
  if (geo_precision === "address" && typeof distance_km === "number" && Number.isFinite(distance_km)) {
    const km = distance_km.toLocaleString("nb-NO", { minimumFractionDigits: 1, maximumFractionDigits: 1 });
    return `${km} km unna`;
  }
  if (geo_precision === "kommune") {
    return kommune ? `i ${kommune} kommune` : "omtrentlig posisjon (kommune)";
  }
  return null;
}

// ─── Zero-hit graceful degradation (dev-request 2026-07-04-opplevagent-nl-
// parser-og-fylkesnormalisering, item 3) ─────────────────────────────────
// An agent asking a place/season/weather question should never get a bare
// "no results" when the DB has hundreds of publishable rows — the query was
// almost certainly over-constrained. On zero hits we relax filters one at a
// time, weakest/most-peripheral constraint first, until results appear.
// Location is the user's core intent, so fylke/kommune are relaxed last.
// text_terms (free-text search words, the least certain signal) go first.
const RELAX_ORDER: Array<keyof DiscoverFilter> = [
  "text_terms",
  "duration_max",
  "max_price",
  "language",
  "group_size",
  "age",
  "weather",
  "season",
  "indoor_outdoor",
  "category",
  "kommune",
  "kommuner",
  "fylke",
  "fylker",
];

const FILTER_LABELS: Record<keyof DiscoverFilter, string> = {
  fylke: "fylke",
  kommune: "kommune",
  kommuner: "kommuner",
  fylker: "fylker",
  category: "kategori",
  not_categories: "utelatt kategori",
  indoor_outdoor: "innendørs/utendørs",
  weather: "vær",
  season: "sesong",
  group_size: "gruppestørrelse",
  age: "aldersgrense",
  max_price: "maks pris",
  duration_max: "maks varighet",
  language: "språk",
  lat: "breddegrad",
  lng: "lengdegrad",
  radius_km: "søkeradius",
  sort: "sortering",
  text_terms: "fritekst",
  added_since: "nye siden",
};

/**
 * The one-time widening of a kommune without hits to its fylke
 * (discoverExperiencesRelaxed's widenKommuneToFylke, dev-request
 * 2026-10-16-opplevagent-mcp-fritekst-query S3). Reported in relaxed_filters
 * next to the dropped filter keys.
 */
export const KOMMUNE_TO_FYLKE_STEP = "kommune→fylke" as const;

/** One relaxation step: a dropped filter key, or the kommune→fylke widening. */
export type RelaxStep = keyof DiscoverFilter | typeof KOMMUNE_TO_FYLKE_STEP;

export interface RelaxedDiscoverResult {
  results: Array<Experience & { id: string; tags: ExperienceTag[]; distance_km?: number }>;
  originalFilter: DiscoverFilter;
  appliedFilter: DiscoverFilter;
  relaxedKeys: RelaxStep[];
  /**
   * Set when no row has every one of appliedFilter.text_terms: how many of
   * them each result has (relaxedKeys then holds "text_terms" although the
   * terms are still in appliedFilter).
   */
  textTermsMatched?: number;
  /** "activity" when every result has the words that are an activity (nearestOfKind). For countDiscoverExperiences(). */
  textTermsMode?: "activity";
}

/**
 * Opt-in limits on the relaxation (dev-request 2026-10-16-opplevagent-mcp-
 * fritekst-query, S2/S3 — used by discover_experiences, by REST /discover with
 * a free-text `q` (S4) and by an A2A text message (messageAsSearch); REST
 * without `q` and A2A's older reading pass none, see
 * discoverExperiencesFylkeFirst).
 */
export interface DiscoverRelaxOptions {
  /** Keys never dropped: the place, so a place search never turns into a nationwide list. */
  protectKeys?: ReadonlyArray<keyof DiscoverFilter>;
  /**
   * When a kommune finds nothing even with every other relaxable filter
   * dropped, search once more with its fylke instead (from the caller's fylke,
   * or the kommune's fylke: normaliseFylke / CITY_TO_FYLKE_RAW, which knows some
   * towns too, then the register, which knows every kommune), keeping
   * the fylke too. relaxedKeys then starts with KOMMUNE_TO_FYLKE_STEP.
   */
  widenKommuneToFylke?: boolean;
  /**
   * The place is one no experience mentions (interpretDiscoverQuery's `near`).
   * With search words or a category and none of it inside radius_km: the
   * nearest that has them, however far, before they are dropped («hvalsafari
   * Stokmarknes» is a whale safari, not the museum next door). relaxedKeys is then
   * ["radius_km"], and each row has its distance_km. With an activity and other
   * words («guidet rafting Sandvika»), it is the activity: near the place, and
   * then the nearest, not the one far away that has the other word too.
   */
  nearestOfKind?: boolean;
}

/** As far as DiscoverFilter.radius_km goes: the whole country. */
const ANY_DISTANCE_KM = 5000;

/** What discoverExperiencesRelaxed's nearestOfKind step means for a reader. */
export function buildNearestNote(place: string, radiusKm: number, nearestKm: number | undefined): string {
  const km = nearestKm === undefined ? null : Math.round(nearestKm);
  return `Ingen treff innen ${radiusKm} km fra ${place}. Her er de nærmeste${km === null ? "" : `, den første ${km} km unna`}. / ` +
    `No matches within ${radiusKm} km of ${place}. These are the nearest${km === null ? "" : `, the first ${km} km away`}.`;
}

/** What the kommune→fylke widening means for a reader who named the kommune in the text. */
export function buildKommuneEmptyNote(kommune: string, fylke: string): string {
  return `Ingen treff i ${kommune}. Her er det som finnes ellers i ${fylke}. / No matches in ${kommune}. These are from the rest of ${fylke}.`;
}

/** At most this many words are named in buildUnusedWordsNote(). */
const MAX_UNUSED_WORDS = 5;
/**
 * For an answer whose place or category came as a parameter: the search words
 * of the text beside it (unusedSearchWords()), which narrow nothing. Says of
 * each that no experience in the whole answer has it, or that it was not used.
 * Null without such words.
 */
export function buildUnusedWordsNote(words: readonly string[], appliedFilter: DiscoverFilter): string | null {
  const none: string[] = [], some: string[] = [];
  for (const w of words.slice(0, MAX_UNUSED_WORDS)) (discoverExperiences({ ...appliedFilter, text_terms: [w] }, 1).length === 0 ? none : some).push(`«${w}»`);
  const notes = [
    none.length > 0 ? `Ingen av treffene har ${none.join(", ")}. / None of the matches has ${none.join(", ")}.` : "",
    some.length > 0 ? `Søket er ikke begrenset til ${some.join(", ")}. / The search is not limited to ${some.join(", ")}.` : "",
  ].filter(Boolean);
  return notes.length > 0 ? notes.join(" ") : null;
}

/**
 * Says which categories were left out («uten museum»), and that the place has
 * nothing else when all it has is in them. `near` names the place when it is
 * the filter's position. Null when nothing was left out.
 */
export function buildLeftOutNote(filter: DiscoverFilter, near?: string): string | null {
  const { not_categories, kommune, kommuner, fylke, fylker, lat, lng, radius_km } = filter;
  if (!not_categories || not_categories.length === 0) return null;
  const names = not_categories.join(", "), one = not_categories.length === 1;
  const at: DiscoverFilter = near ? { lat, lng, radius_km } : { kommune, kommuner, fylke, fylker };
  const place = kommune ?? kommuner?.join(", ") ?? fylke ?? fylker?.join(", ");
  const [no, en] = near ? [`innen ${radius_km} km fra ${near}`, `within ${radius_km} km of ${near}`] : [`i ${place}`, `in ${place}`];
  const nothingElse = Boolean(near ?? place) && discoverExperiences({ ...at, not_categories }, 1).length === 0 && discoverExperiences(at, 1).length > 0;
  return `${one ? "Kategorien" : "Kategoriene"} ${names} er utelatt.${nothingElse ? ` Det finnes ikke noe annet ${no}.` : ""} / ` +
    `${one ? "The category" : "The categories"} ${names} ${one ? "is" : "are"} left out.${nothingElse ? ` There is nothing else ${en}.` : ""}`;
}

/** What textTermsMatched means for a reader. */
export function buildTermsMatchedNote(termCount: number, matched: number): string {
  return `Ingen opplevelse inneholder alle ${termCount} søkeordene; disse inneholder ${matched} av dem. / ` +
    `No experience contains all ${termCount} search words; these contain ${matched} of them.`;
}

/**
 * discoverExperiences(), but on zero hits progressively drops filters
 * (weakest first, per RELAX_ORDER) and retries until results appear or every
 * filter is exhausted. Always returns whichever result set it landed on,
 * plus which keys were dropped so the caller can surface a relaxation note.
 * Several text_terms are relaxed gradually before they are dropped: when no
 * row has all of them, the rows with the most of them (at least one;
 * textTermsMatched), so one word that no row has ("tonight", "credit") does
 * not throw away the others. See DiscoverRelaxOptions for the
 * protected-place variant.
 */
export function discoverExperiencesRelaxed(
  filter: DiscoverFilter = {},
  limit = 20,
  opts: DiscoverRelaxOptions = {}
): RelaxedDiscoverResult {
  const original = DiscoverFilterSchema.parse(filter);
  const protect = new Set<keyof DiscoverFilter>(opts.protectKeys ?? []);
  if (opts.nearestOfKind && (original.text_terms || original.category) && original.radius_km !== undefined && discoverExperiences(original, 1).length === 0) {
    const anywhere = { ...original, radius_km: ANY_DISTANCE_KM };
    if (!namesAnActivity(original.text_terms)) {
      const results = discoverExperiences(anywhere, limit);
      if (results.length > 0) return { results, originalFilter: original, appliedFilter: anywhere, relaxedKeys: ["radius_km"] };
    } else {
      const near = queryDiscoverExperiences(original, limit, "activity");
      if (near.results.length > 0) return { results: near.results, originalFilter: original, appliedFilter: original, relaxedKeys: ["text_terms"], textTermsMatched: near.textTermsMatched, textTermsMode: "activity" };
      const activity = original.text_terms!.filter(isKnownActivityWord);
      const appliedFilter = { ...anywhere, text_terms: activity };
      const results = discoverExperiences(appliedFilter, limit);
      // Only when no experience has every word is that said; one far away may.
      const textTermsMatched = discoverExperiences(anywhere, 1).length === 0 ? activity.length : undefined;
      if (results.length > 0) return { results, originalFilter: original, appliedFilter, relaxedKeys: ["radius_km", "text_terms"], textTermsMatched };
    }
  }
  const first = relaxUntilHits(original, limit, protect);
  const fylke = opts.widenKommuneToFylke && original.kommune && first.results.length === 0
    ? original.fylke ?? normaliseFylke(original.kommune) ?? kommunePoint(null, original.kommune)?.fylker[0]
    : null;
  if (!fylke) {
    return { results: first.results, originalFilter: original, appliedFilter: first.applied, relaxedKeys: first.relaxedKeys, textTermsMatched: first.textTermsMatched };
  }
  const { kommune: _kommune, ...withoutKommune } = original;
  const second = relaxUntilHits({ ...withoutKommune, fylke }, limit, new Set([...protect, "fylke"]));
  return {
    results: second.results,
    originalFilter: original,
    appliedFilter: second.applied,
    relaxedKeys: [KOMMUNE_TO_FYLKE_STEP, ...second.relaxedKeys],
    textTermsMatched: second.textTermsMatched,
  };
}

/**
 * For A2A and REST without `q`, which do not protect the place: a kommune with
 * no experiences («Hammerfest») is answered with the rest of its fylke, and
 * with the whole country only when the fylke has none either. Not with a
 * position: then what is nearest is the answer, also across the fylke border.
 */
export function discoverExperiencesFylkeFirst(filter: DiscoverFilter, limit = 20): RelaxedDiscoverResult {
  const relaxed = discoverExperiencesRelaxed(filter, limit);
  if (!filter.kommune || filter.lat !== undefined || !relaxed.relaxedKeys.includes("kommune")) return relaxed;
  const inFylke = discoverExperiencesRelaxed(filter, limit, { protectKeys: ["kommune", "fylke"], widenKommuneToFylke: true });
  return inFylke.results.length > 0 ? inFylke : relaxed;
}

function relaxUntilHits(
  start: DiscoverFilter,
  limit: number,
  protect: ReadonlySet<keyof DiscoverFilter>
): { results: RelaxedDiscoverResult["results"]; applied: DiscoverFilter; relaxedKeys: RelaxStep[]; textTermsMatched?: number } {
  let results = discoverExperiences(start, limit);
  if (results.length > 0) return { results, applied: start, relaxedKeys: [] };

  const working: DiscoverFilter = { ...start };
  const relaxedKeys: RelaxStep[] = [];
  for (const key of RELAX_ORDER) {
    if (working[key] === undefined || protect.has(key)) continue;
    if (key === "text_terms" && working.text_terms && working.text_terms.length > 1) {
      // Not "activity" here: «king crab fishing» with no such row is the king crab, not every fishing trip.
      const most = queryDiscoverExperiences(working, limit, "any");
      if (most.results.length > 0) return { results: most.results, applied: working, relaxedKeys: [...relaxedKeys, key], textTermsMatched: most.textTermsMatched };
    }
    delete working[key];
    relaxedKeys.push(key);
    results = discoverExperiences(working, limit);
    if (results.length > 0) break;
  }
  return { results, applied: working, relaxedKeys };
}

/**
 * Human-readable (Norwegian) label list for a set of relaxed filter keys,
 * e.g. ["season","fylke"] -> "sesong, fylke". Single source of truth for
 * FILTER_LABELS so callers (buildRelaxationNote below, and the A2A
 * relaxation-exhausted zero-hit message in experiences-a2a.ts) never
 * hand-duplicate the label table.
 */
export function formatFilterLabels(keys: ReadonlyArray<RelaxStep>): string {
  return keys.map((k) => (k === KOMMUNE_TO_FYLKE_STEP ? k : FILTER_LABELS[k])).join(", ");
}

/** Bilingual note describing which filters were relaxed to produce results. Null if none were. */
export function buildRelaxationNote(relaxedKeys: ReadonlyArray<RelaxStep>): string | null {
  if (relaxedKeys.length === 0) return null;
  const labels = formatFilterLabels(relaxedKeys);
  return (
    `Ingen treff med de opprinnelige filtrene — løsnet: ${labels}. / ` +
    `No matches with the original filters — relaxed: ${labels}.`
  );
}

/**
 * 2-3 bilingual suggestions for narrowing back down from a relaxed result
 * set, derived from what the relaxed results actually contain (so every
 * suggestion is guaranteed to return >0 hits if reapplied).
 */
export function buildNarrowingSuggestions(
  results: Array<Pick<Experience, "category" | "kommune" | "fylke">>,
  relaxedKeys: ReadonlyArray<RelaxStep>,
  limit = 3
): string[] {
  if (relaxedKeys.length === 0) return [];
  const suggestions: string[] = [];
  const distinct = (vals: Array<string | null | undefined>) =>
    Array.from(new Set(vals.filter((v): v is string => !!v)));

  // Dropped search words are answered like a dropped category: name the
  // categories the remaining results do have.
  if (relaxedKeys.includes("category") || relaxedKeys.includes("text_terms")) {
    for (const c of distinct(results.map((r) => r.category))) {
      if (suggestions.length >= limit) break;
      suggestions.push(`Prøv kategori=${c} / Try category=${c}`);
    }
  }
  if (suggestions.length < limit && (relaxedKeys.includes("kommune") || relaxedKeys.includes(KOMMUNE_TO_FYLKE_STEP))) {
    for (const k of distinct(results.map((r) => r.kommune))) {
      if (suggestions.length >= limit) break;
      suggestions.push(`Prøv kommune=${k} / Try kommune=${k}`);
    }
  }
  if (suggestions.length < limit && relaxedKeys.includes("fylke")) {
    for (const f of distinct(results.map((r) => r.fylke))) {
      if (suggestions.length >= limit) break;
      suggestions.push(`Prøv fylke=${f} / Try fylke=${f}`);
    }
  }
  if (suggestions.length === 0 && results.length > 0) {
    suggestions.push(
      "Prøv et bredere søk uten pris-, varighets- eller gruppestørrelsesbegrensning. / " +
        "Try a broader search without price, duration, or group-size limits."
    );
  }
  return suggestions.slice(0, limit);
}

// Public (GET /api/opplevelser/categories, MCP list_experience_categories,
// the A2A categories answer, the homepage category cards). Provider-join-
// less, so it does not carry the provider clauses of PUBLISH_GATE_SQL, but
// it does drop a row hidden on its own (experiences.catalog_hidden = 1) —
// a hidden listing must not be counted anywhere it is not shown.
export function listCategories(): Array<{ category: string; count: number }> {
  const db = getDb(VERTICAL);
  return db.prepare(`
    SELECT category, COUNT(*) as count FROM experiences
    WHERE category IS NOT NULL AND verification_status = 'verified' AND canonical_id IS NULL
      AND (catalog_hidden IS NULL OR catalog_hidden != 1)${utenDobleSql("experiences.provider_id")}
    GROUP BY category ORDER BY count DESC
  `).all() as Array<{ category: string; count: number }>;
}

// ─── Dedup: slug-redirect helper + re-harvest guard (dev-request 2026-07-04-
// opplevagent-dedup-og-norske-titler, item 1) ───────────────────────────────

/**
 * If `slug` belongs to a row that has since been merged away as a duplicate
 * (canonical_id set), resolve the LIVE slug of its canonical row — so the
 * /opplevelse/:slug route can 301 to it instead of 404ing on a stale
 * bookmarked/indexed URL for a row the dedup pass folded into another row.
 * Returns null when the slug doesn't exist, isn't a duplicate, or its
 * canonical row is missing/has no slug of its own.
 *
 * dev-request 2026-07-11-dedup-false-positive-remediation: canonical_id can
 * CHAIN — a row's canonical target may itself have been merged away by a
 * later pass (A→B→C) — so walk hops until the TERMINAL row (canonical_id IS
 * NULL) instead of stopping after one. A visited set guards against a cyclic
 * chain (bad data must 404, not hang the request); on a cycle this returns
 * null. The 0-hop and 1-hop cases behave exactly as before.
 */
export function resolveCanonicalSlugForDuplicate(slug: string): string | null {
  if (!slug) return null;
  const db = getDb(VERTICAL);
  const row = db
    .prepare("SELECT id, canonical_id FROM experiences WHERE slug = ?")
    .get(slug) as { id: string; canonical_id: string | null } | undefined;
  if (!row || !row.canonical_id) return null;
  const getById = db.prepare("SELECT slug, canonical_id, catalog_hidden FROM experiences WHERE id = ?");
  const visited = new Set<string>([row.id]);
  let currentId: string = row.canonical_id;
  for (;;) {
    if (visited.has(currentId)) return null; // cycle — no terminal row exists
    visited.add(currentId);
    const current = getById.get(currentId) as
      | { slug: string | null; canonical_id: string | null; catalog_hidden: number | null }
      | undefined;
    if (!current) return null; // dangling canonical_id
    // A hidden terminal row (experiences.catalog_hidden = 1) has no live
    // page — 404 directly instead of a 301 to a 404.
    if (!current.canonical_id) return Number(current.catalog_hidden) === 1 ? null : current.slug ?? null; // terminal row
    currentId = current.canonical_id;
  }
}

/**
 * Re-harvest guard, store-level wrapper: find an existing (unmerged)
 * experience that a not-yet-inserted harvest candidate would form a duplicate
 * group with (same provider identity + kommune + fuzzy title). Used by
 * bulkInsertExperiences() and the /admin/bulk-load route so a re-harvest of
 * an already-known experience never resurrects a duplicate that was already
 * merged away.
 */
export function findExistingExperienceMatch(candidate: {
  provider_id?: string | null;
  title: string;
  title_no?: string | null;
  kommune?: string | null;
}): DedupCandidateRow | null {
  const db = getDb(VERTICAL);
  return findExistingCandidateMatch(db, candidate);
}

/**
 * Whether what this provider has under «Mat og drikke» was taken down as a shop, with none of it published. A harvest that
 * finds the shop again under another title must not bring it back (POST /admin/bulk-load). A provider that still has a
 * published experience there is let through, and so is one whose row is shown again. A provider that was merged into
 * another (merged_into) goes by the one it became part of: a harvest under the old name still finds the old one.
 */
export function isTakenDownAsShop(providerId: string | null | undefined): boolean {
  if (!providerId) return false;
  const food = matDrikkeCategorySql("e.category");
  return !!getDb(VERTICAL).prepare(
    `WITH RECURSIVE same(id) AS (SELECT @id UNION SELECT m.merged_into FROM experience_providers m JOIN same ON m.id = same.id WHERE m.merged_into IS NOT NULL)
     SELECT 1 WHERE EXISTS (SELECT 1 FROM experiences e WHERE e.provider_id IN (SELECT id FROM same) AND ${food} AND e.catalog_hidden = 1 AND e.hidden_reason = '${NOT_AN_EXPERIENCE}')
       AND NOT EXISTS (SELECT 1 FROM experiences e LEFT JOIN experience_providers p ON p.id = e.provider_id WHERE e.provider_id IN (SELECT id FROM same) AND ${food} AND ${PUBLISH_GATE_SQL})`,
  ).get({ id: providerId });
}

// ─── Bulk insert (Phase A harvest ingest) ───────────────────────────
export type HarvestRow = Partial<Experience> & { title: string };

export function bulkInsertExperiences(
  rows: HarvestRow[]
): { inserted: number; skipped: number; updated: number } {
  const db = getDb(VERTICAL);
  let inserted = 0, skipped = 0, updated = 0;
  const tx = db.transaction((batch: HarvestRow[]) => {
    for (const row of batch) {
      if (!row.title) { skipped++; continue; }
      try {
        // Re-harvest guard: never insert a brand-new row that duplicates an
        // existing (unmerged) experience — same provider + kommune + fuzzy
        // title. If the existing row already has equal-or-better data, skip;
        // otherwise fill its blanks from this candidate (never overwrite,
        // never resurrect a row already merged away).
        const match = findExistingCandidateMatch(db, {
          provider_id: row.provider_id ?? null,
          title: row.title,
          title_no: row.title_no ?? null,
          kommune: row.kommune ?? null,
        });
        if (match) {
          const candidateScore = scoreExperienceRichness(row as ExperienceRichnessInput);
          const existingScore = scoreExperienceRichness(match);
          // Part 1 (dev-request 2026-08-25-titlesmatch-ubiquity-herding):
          // content only transfers onto the matched row when the titles
          // themselves corroborate the match at CONTENT_TRANSFER_SIMILARITY_MIN
          // full-string similarity — titlesMatch() alone (a shared-token
          // candidate-key decision) is not sufficient license to WRITE one
          // row's data onto another matched row's blank fields; a same-
          // provider match that only cleared titlesMatch() via a shared
          // token (rare corpus-wide, but see Part 2 above for the
          // provider-ubiquitous-token case that motivated this) must not
          // silently overwrite a DIFFERENT real-world experience's data.
          const titlesCorroborated =
            titleSimilarity(row.title, match.title) >= CONTENT_TRANSFER_SIMILARITY_MIN;
          if (candidateScore > existingScore && titlesCorroborated) {
            applyExperienceContent(match.id, {
              description: row.description ?? null,
              category: row.category ?? null,
              subcategory: row.subcategory ?? null,
              activity_tags: row.activity_tags ?? null,
              season: row.season ?? null,
              indoor_outdoor: row.indoor_outdoor ?? null,
              duration_min: row.duration_min ?? null,
              price_from: row.price_from ?? null,
              booking_url: row.booking_url ?? null,
            // Harvest-row content: its provenance is the third-party listing at
            // row.evidence_url, never the provider's homepage (round-5 review).
            // When the row carries no evidence_url, `null` would have meant
            // "unknown", which the endpoint keeps and serves as judgeable —
            // re-opening the round-4 leak for exactly those rows. We DO know
            // this is harvest-sourced, so say so (round-7 review, M4).
            }, harvestProvenanceOf(row.evidence_url));
            updated++;
          } else {
            // Either the existing row already has equal-or-better data, or
            // (Part 1) the titles don't corroborate closely enough to trust
            // writing this row's content onto the matched row — both are
            // legitimate "no write" outcomes, so this counts as skipped, not
            // an error (see 11c/13c in experience-dedup.test.ts, which accept
            // skipped+updated === 1 as valid for exactly this reason).
            skipped++;
          }
          continue;
        }
        createExperience(row as Experience);
        inserted++;
      } catch {
        skipped++;
      }
    }
  });
  tx(rows);
  return { inserted, skipped, updated };
}

// ─── Idempotency helper (orchestrator-pr-18 bulk-load) ──────────────
/**
 * True if an experience with this (provider_id, title) already exists.
 * Used by the admin bulk-load to skip re-inserting a row on a re-run.
 * Title match is case-insensitive/trim-insensitive to absorb harvest noise.
 */
export function experienceExistsForProvider(providerId: string, title: string): boolean {
  const db = getDb(VERTICAL);
  const row = db
    .prepare(
      "SELECT 1 FROM experiences WHERE provider_id = ? AND lower(trim(title)) = lower(trim(?)) LIMIT 1"
    )
    .get(providerId, title);
  return !!row;
}

/**
 * Find a provider by exact (case-insensitive/trim) name. Used by bulk-load
 * to dedup `unverified` providers that have no org_nr (so getProviderByOrgnr
 * can't catch them) on a re-run.
 */
export function getProviderByName(navn: string): Record<string, unknown> | null {
  const db = getDb(VERTICAL);
  return (
    (db
      .prepare("SELECT * FROM experience_providers WHERE lower(trim(navn)) = lower(trim(?)) LIMIT 1")
      .get(navn) as Record<string, unknown>) ?? null
  );
}

// ── Word-token provider-name matching (dev-request 2026-10-11-opplevagent-
// harvest-leverandor-dedup-apply-navnevariant) ──────────────────────────
// Apply-time dedup used to miss «Røkenes Gård Restaurant og Gjestehus» vs the
// existing «Røkenes Gård og Gjestehus» (an inserted word) and created a
// duplicate row. Conservative, insertion/order-independent rule:
//   1. normaliseName() + split, drop tokens < 3 chars and stop words.
//   2. The SMALLER token set must be fully contained in the larger one
//      (equal sets = pure reordering also match).
//   3. The smaller set needs >= 2 tokens, at least one of them DISTINCTIVE
//      (not a generic farm/venue word like «gård»), so two unrelated farms
//      sharing only «Gård» never match.
//   4. The larger side may add at most 2 extra tokens.
// Guards in pickProviderByNameTokens: known-different org_nr or known-different
// kommune => distinct entities, never matched; more than one matching row =>
// ambiguous, return null (never guess).
const PROVIDER_NAME_STOPWORDS = new Set(["og", "the", "and", "pa", "paa", "ved", "med", "for", "som", "den", "det", "ans", "asa", "enk"]);
const PROVIDER_NAME_GENERIC_TOKENS = new Set([
  "gard", "gaard", "gards", "gaarden", "garden", "farm", "gjestehus", "restaurant", "kafe", "cafe",
  "camping", "hotell", "hotel", "overnatting", "turistsenter", "senter", "stue", "stuer",
  "hytter", "hytte", "hyttene", "losji", "pensjonat", "bondegard", "bondegarden", "opplevelser",
  "mat", "drikke", "lokalmat", "gardsmat", "gardsbutikk", "butikk", "bryggeri", "sider", "siderprodusent",
]);
const PROVIDER_NAME_MAX_EXTRA_TOKENS = 2;

export function providerNameTokens(navn: string | null | undefined): Set<string> {
  return new Set(
    normaliseName(navn || "")
      .split(/\s+/)
      .filter((t) => t.length >= 3 && !PROVIDER_NAME_STOPWORDS.has(t))
  );
}

/** PURE. True when two provider names are the same entity under the word-token rule above. */
export function providerNamesTokenMatch(a: string | null | undefined, b: string | null | undefined): boolean {
  const ta = providerNameTokens(a);
  const tb = providerNameTokens(b);
  const [small, large] = ta.size <= tb.size ? [ta, tb] : [tb, ta];
  if (small.size < 2) return false;
  let distinctive = false;
  for (const t of small) {
    if (!large.has(t)) return false;
    if (!PROVIDER_NAME_GENERIC_TOKENS.has(t)) distinctive = true;
  }
  if (!distinctive) return false;
  return large.size - small.size <= PROVIDER_NAME_MAX_EXTRA_TOKENS;
}

/** PURE. Pick the single provider row whose name token-matches the candidate; null if none or ambiguous. */
export function pickProviderByNameTokens(
  candidate: { navn: string; org_nr?: string | null; kommune?: string | null },
  rows: Array<Record<string, unknown>>,
): Record<string, unknown> | null {
  const candKommune = normaliseName(candidate.kommune || "");
  const hits: Array<Record<string, unknown>> = [];
  for (const row of rows) {
    const rowOrgNr = row.org_nr as string | null | undefined;
    if (candidate.org_nr && rowOrgNr && rowOrgNr !== candidate.org_nr) continue;
    const rowKommune = normaliseName((row.kommune as string | null | undefined) || "");
    if (candKommune && rowKommune && candKommune !== rowKommune) continue;
    if (providerNamesTokenMatch(candidate.navn, row.navn as string)) hits.push(row);
  }
  return hits.length === 1 ? hits[0] : null;
}

/** DB wrapper: ADDITIVE fallback after org_nr / exact name / domain miss. */
export function getProviderByNameTokens(
  navn: string,
  orgNr?: string | null,
  kommune?: string | null,
): Record<string, unknown> | null {
  if (providerNameTokens(navn).size < 2) return null;
  const db = getDb(VERTICAL);
  const rows = db.prepare("SELECT id, org_nr, navn, kommune FROM experience_providers").all() as Array<Record<string, unknown>>;
  const hit = pickProviderByNameTokens({ navn, org_nr: orgNr, kommune }, rows);
  if (!hit) return null;
  return (db.prepare("SELECT * FROM experience_providers WHERE id = ?").get(hit.id) as Record<string, unknown>) ?? null;
}

/**
 * Find a provider by domain (registrable eTLD+1, hyphen-insensitive). Used
 * by bulk-load (dev-request 2026-09-14-svarteliste-navnematch-bommer-pa-
 * listenavn-varianter) as a THIRD dedup fallback after org_nr/name both
 * miss: the production incident this closes is two rows for the same
 * producer — "Smakfulle Rom" (existing) vs "Smakfulle Rom – Konferanse,
 * Event & Catering" (a harvested variant of the same listing name) — sharing
 * one website but never matching by exact name or org_nr.
 *
 * Uses the SAME eTLD+1 comparison pipeline as the rest of this file
 * (hostFromUrlLike + registrableDomain), plus collapseDomain() for
 * hyphen-insensitivity (PR-126: `lia-gard.no` vs `liagard.no` is one
 * company, not two) — never a third domain-normalization helper. Iterates
 * rows with a non-blank hjemmeside and compares in JS (same pattern as
 * gardssalgContentExclusionReason's host-count scan above), since the
 * registrable domain isn't a column SQL can compute directly.
 *
 * Null/empty/unparseable input (and a candidate site with no domain-bearing
 * providers on file) returns null rather than throwing — this is a
 * best-effort dedup lookup, not a validator.
 *
 * `candidateOrgNr` (dev-request 2026-09-16 CHANGES-REQUESTED fix-up, PR #872
 * review): a shared domain is NOT proof of shared identity when both sides
 * carry a KNOWN, DIFFERENT org_nr — e.g. two franchise/underenhet legal
 * entities sharing one corporate/parking domain. That combination
 * (candidate has its own resolved org_nr AND the domain-matched row already
 * has a non-null org_nr that differs from it) is affirmative proof of two
 * DISTINCT legal entities, so the domain signal must never override two
 * known-different org_nrs — the row is skipped and the scan continues as if
 * it were never a match, same "don't guess when two real entities are both
 * visible" precedent as flagNameCollision/name_collision in
 * experience-brreg.ts. A row with a NULL org_nr (never Brreg-verified) is
 * unaffected and still matches, exactly as before this fix.
 */
export function getProviderByDomain(
  website: string | null | undefined,
  candidateOrgNr?: string | null,
): Record<string, unknown> | null {
  if (!website) return null;
  const candidateHost = hostFromUrlLike(website);
  if (!candidateHost) return null;
  const candidateDomain = collapseDomain(registrableDomain(candidateHost));

  const db = getDb(VERTICAL);
  const rows = db
    .prepare(
      `SELECT * FROM experience_providers
        WHERE hjemmeside IS NOT NULL AND TRIM(hjemmeside) != ''`
    )
    .all() as Array<Record<string, unknown>>;
  for (const row of rows) {
    const rowHost = hostFromUrlLike(row.hjemmeside as string);
    if (!rowHost) continue;
    const rowDomain = collapseDomain(registrableDomain(rowHost));
    if (rowDomain !== candidateDomain) continue;
    const rowOrgNr = row.org_nr as string | null | undefined;
    if (candidateOrgNr && rowOrgNr && rowOrgNr !== candidateOrgNr) continue;
    return row;
  }
  return null;
}

// ─── Homepage-content enrichment (orch-experiences-content-refresh) ──
//
// Mirrors the rfb `POST /admin/homepage-content-refresh` writer, adapted to the
// experiences data model. In experiences, the human-readable "about" content
// lives on the `experiences.description` column (providers carry no about field)
// and the activity classification lives on `experiences.category`. So the
// content-refresh writer enriches a provider's EXPERIENCES (description +
// category) from that provider's own homepage, and stamps provider enrichment
// metadata — it NEVER touches contact/orgnr/Brreg-verification fields.
//
// LOCK MODEL (experiences-native; there is no rfb-style field_provenance here):
//   - an experience is LOCKED for content writes when it is owner/curator/claim
//     sourced or already verified — i.e. verification_status='verified' OR
//     content_source IN ('manual','claim'). Those are human/owner-authored and
//     must never be overwritten by a homepage scrape.
//   - within an UNLOCKED experience, a field is only written when it is THIN:
//     description is written only if currently empty/blank; category is written
//     only if currently empty. We never overwrite an existing non-empty value
//     (blank beats wrong), matching the rfb "only fill google-sourced/empty" gate.

export type ContentRefreshTarget = {
  id: string;
  navn: string;
  hjemmeside: string;
  // dev-request 2026-08-02-opplevagent-hjemmesideverifisering-og-enrichment-
  // gate, Steg 3 — raw field_provenance JSON (same defensive-parse pattern
  // as GardssalgContentRefreshTarget.field_provenance below), read here so
  // the general content-refresh route can gate its fetch on
  // isHjemmesideVerified(t.field_provenance) (routes/opplevelser.ts) without
  // a second query. NOTE: `hjemmeside` above can be a COALESCE fallback to
  // an experience's evidence_url when the provider's own `hjemmeside` column
  // is blank (see selectProvidersForContentRefresh's SQL) — the
  // website-verification classifier only ever classifies the PROVIDER's own
  // hjemmeside column, so a fallback-sourced target reads as
  // "missing_source" (verified=false) here and is gated closed too. That is
  // the deliberate, fail-closed choice: the fallback URL was never itself
  // ownership-verified, so it must not be trusted as an enrichment source
  // either.
  field_provenance: string | null;
};

/**
 * Why selectProvidersForContentRefresh() below is a select-loop instead of a
 * one-shot SELECT ... LIMIT (2026-08-01, dev-request selector-window fix):
 *
 * `last_content_attempt_at` is stamped ONLY on providers that actually get
 * processed by POST /admin/content-refresh (markProviderContentAttempted,
 * called unconditionally in apply mode before the fetch). A candidate the SQL
 * pre-filter below fetches but the JS classifyProviderContentBucket() step
 * then discards as not-"enrichable" is NEVER stamped — it keeps
 * last_content_attempt_at IS NULL and therefore sorts first FOREVER under the
 * NULLs-first `ORDER BY (last_content_attempt_at IS NOT NULL), ...` (see the
 * content-refresh-attempt-tracking regression guard above this function for
 * why NULLs-first ordering exists at all). Once that permanently-NULL clump
 * grows past a single window, it silently buries every genuinely-enrichable
 * row behind it — the selector then returns 0 candidates and the route
 * honestly has nothing to say except "nothing found", which downstream cron
 * reporting mistook for real cohort exhaustion (measured live 2026-07-31:
 * limit=3 -> window 200 -> scanned=0; limit=25 -> window 300 -> scanned=0;
 * limit=100 -> window 1000 -> scanned=88 candidates behind the NULL clump).
 *
 * Fix: page through the SAME SQL pre-filter/ORDER BY with an advancing
 * OFFSET, filtering each page in JS, until EITHER (a) `cap` enrichable
 * providers have been found, (b) the SQL side is genuinely exhausted (a page
 * returns fewer rows than requested — end of table), or (c) the hard
 * CONTENT_REFRESH_HARD_SCAN_CAP total-rows-scanned budget is spent (so one
 * call can never scan the whole catalog). The three outcomes are reported
 * back as `stopReason` so the route can tell an honest "nothing left"
 * (real-exhaustion) apart from "stopped early, there may be more"
 * (scan_cap_reached) instead of conflating both into one silent zero.
 */
export type ContentRefreshStopReason = "cap_reached" | "real-exhaustion" | "scan_cap_reached";

export type ContentRefreshSelection = {
  targets: ContentRefreshTarget[];
  /** Total SQL candidate rows examined (summed across all pages this call). */
  scanned: number;
  stopReason: ContentRefreshStopReason;
};

/**
 * Auto-select providers eligible for a homepage content-refresh: providers that
 * HAVE a website (hjemmeside) AND own ≥1 experience whose content is THIN
 * (description empty OR category empty) and NOT locked (not verified, not
 * manual/claim-sourced). Ordered oldest-attempted first (last_content_attempt_at
 * NULLs first) so a sweep makes progress. Deliberately keys off
 * last_content_attempt_at (stamped on every attempt, success or failure) rather
 * than last_enriched_at (stamped only on a successful write) — a provider whose
 * homepage is permanently unreachable never succeeds, so ordering by
 * last_enriched_at alone would leave it NULL/first forever, crowding out every
 * other candidate once the eligible pool exceeds `limit` (2026-07-05,
 * controller-handoff/2026-07-05-experiences-enrichment-content-refresh-
 * aggregator-1.md). Capped by `limit`.
 */
// ── Dead-homepage parking (enrichment-metode slice 1, 2026-07-16) ────────────
// Mirrors the RFB PR #248 semantics exactly: 3 consecutive fetch failures park
// the provider (homepage_unreachable_since stamped) for 30 days; a successful
// fetch fully resets. RE-STAMP on failure after an expired backoff — without it
// a stale timestamp keeps satisfying the `<= now-30d` exclusion forever and a
// still-dead provider reverts to being selected every run (PR #248 review
// blocker, inherited here). Env EXPERIENCES_HOMEPAGE_PARKING_DISABLED=true
// bypasses the selector exclusion (rollback flag, read per query).
export const PROVIDER_PARK_AFTER_ATTEMPTS = 3;
export const PROVIDER_PARK_BACKOFF_MS = 30 * 86_400_000;

export function providerParkingExclusionSql(alias = ""): string {
  if (process.env.EXPERIENCES_HOMEPAGE_PARKING_DISABLED === "true") return "";
  const col = alias ? `${alias}.homepage_unreachable_since` : "homepage_unreachable_since";
  return `AND (${col} IS NULL OR ${col} <= datetime('now','-30 days'))`;
}

// ── Content-refresh no-yield backoff (dev-request 2026-07-20-experiences-
// no-yield-backoff) ───────────────────────────────────────────────────────
// Ports marketplace.ts's no_yield_streak idea to this vertical: a provider
// whose homepage fetch succeeds but yields zero extractable fields 3 times
// running rests NO_YIELD_BACKOFF_DAYS days (default 14, env-configurable,
// parsed defensively the same way marketplace.ts parses it) before being
// reselected; a single subsequent successful field-write resets
// content_no_yield_streak to 0, which alone clears the exclusion. Distinct
// from providerParkingExclusionSql above, which guards fetch FAILURES
// (homepage_unreachable_since) — this guards fetches that SUCCEED but
// extract nothing. Reuses last_content_attempt_at as the backoff clock (no
// new timestamp column).
export function noYieldBackoffExclusionSql(alias = ""): string {
  const col = alias ? `${alias}.content_no_yield_streak` : "content_no_yield_streak";
  const attemptCol = alias ? `${alias}.last_content_attempt_at` : "last_content_attempt_at";
  const noYieldBackoffDays = Math.max(
    1,
    parseInt(String(process.env.NO_YIELD_BACKOFF_DAYS ?? "14"), 10) || 14,
  );
  return (
    `AND (${col} < 3 ` +
    `OR ${attemptCol} IS NULL ` +
    `OR ${attemptCol} <= datetime('now','-${noYieldBackoffDays} days'))`
  );
}

// dev-request 2026-09-08-drikke-no-yield-backoff, Del B: ports
// noYieldBackoffExclusionSql above onto the gårdssalg/drink content-refresh
// selectors (selectGardssalgProvidersForContentRefresh,
// selectDrinkProducersForContentRefresh) — same 3-strikes/NO_YIELD_BACKOFF_DAYS
// mechanism, same content_no_yield_streak/last_content_attempt_at columns,
// reset by the SAME recordProviderContentYield(id, true) call (no separate
// reset path — that function already resets the shared column regardless of
// which route called it). Wrapped in its own function (rather than editing
// noYieldBackoffExclusionSql in place) so GARDSSALG_NO_YIELD_BACKOFF_DISABLED
// scopes the rollback to these two gårdssalg/drink selections only, mirroring
// providerParkingExclusionSql's own env-flag-first-line style
// (EXPERIENCES_HOMEPAGE_PARKING_DISABLED) — the generic experiences route's
// selectProvidersForContentRefresh() call to noYieldBackoffExclusionSql above
// is untouched by this flag.
export function gardssalgNoYieldBackoffExclusionSql(alias = ""): string {
  if (process.env.GARDSSALG_NO_YIELD_BACKOFF_DISABLED === "true") return "";
  return noYieldBackoffExclusionSql(alias);
}

/**
 * Record whether a content-refresh attempt yielded any extractable/writable
 * field for this provider. `yielded=false` increments content_no_yield_streak
 * (3 consecutive no-yield outcomes trigger the NO_YIELD_BACKOFF_DAYS rest
 * period enforced by noYieldBackoffExclusionSql, above); `yielded=true`
 * resets the streak to 0. Mirrors the shape of recordProviderHomepageFetchResult/
 * markProviderContentAttempted (providerId in, best-effort UPDATE). Best-effort;
 * returns true if a row changed.
 */
export function recordProviderContentYield(providerId: string, yielded: boolean): boolean {
  const db = getDb(VERTICAL);
  const res = db
    .prepare(
      yielded
        ? `UPDATE experience_providers SET content_no_yield_streak = 0 WHERE id = ?`
        : `UPDATE experience_providers SET content_no_yield_streak = content_no_yield_streak + 1 WHERE id = ?`
    )
    .run(providerId);
  return res.changes > 0;
}

export function recordProviderHomepageFetchResult(
  providerId: string,
  ok: boolean,
): { found: boolean; attempts: number; parked: boolean; parked_now: boolean } {
  const db = getDb(VERTICAL);
  const exists = db.prepare("SELECT id FROM experience_providers WHERE id = ?").get(providerId);
  if (!exists) return { found: false, attempts: 0, parked: false, parked_now: false };

  if (ok) {
    db.prepare(
      "UPDATE experience_providers SET homepage_fetch_attempts = 0, homepage_unreachable_since = NULL WHERE id = ?"
    ).run(providerId);
    return { found: true, attempts: 0, parked: false, parked_now: false };
  }

  db.prepare(
    "UPDATE experience_providers SET homepage_fetch_attempts = homepage_fetch_attempts + 1 WHERE id = ?"
  ).run(providerId);
  const row = db
    .prepare("SELECT homepage_fetch_attempts, homepage_unreachable_since FROM experience_providers WHERE id = ?")
    .get(providerId) as { homepage_fetch_attempts: number; homepage_unreachable_since: string | null };

  let parkedNow = false;
  if (row.homepage_fetch_attempts >= PROVIDER_PARK_AFTER_ATTEMPTS) {
    const since = row.homepage_unreachable_since;
    const expired = since !== null && Date.parse(since) <= Date.now() - PROVIDER_PARK_BACKOFF_MS;
    if (!since || expired) {
      db.prepare("UPDATE experience_providers SET homepage_unreachable_since = ? WHERE id = ?")
        .run(new Date().toISOString(), providerId);
      parkedNow = true;
    }
  }
  const parked = row.homepage_fetch_attempts >= PROVIDER_PARK_AFTER_ATTEMPTS;
  return { found: true, attempts: row.homepage_fetch_attempts, parked, parked_now: parkedNow };
}

// Over-fetch window for the candidate pre-filter below (per SQL page), same
// pattern as GET /admin/providers/recently-enriched's EXP_ROW_WINDOW
// (round-5 review of dev-request 2026-07-27-kvalitetsporter-uten-signal
// established WHY: the per-field provenance check cannot be expressed in
// SQL — it parses JSON and compares registrable domains — so it has to run
// in JS AFTER a broad SQL pre-filter and BEFORE the final LIMIT. Filtering
// post-LIMIT would mean a page full of aggregator-only candidates returns
// fewer than `cap` results even when genuinely-thin providers exist further
// down the ordering.
const CONTENT_REFRESH_CANDIDATE_WINDOW_MULTIPLIER = 12;
const CONTENT_REFRESH_CANDIDATE_WINDOW_MAX = 1000;

// Hard ceiling on total SQL candidate rows examined across ALL pages of a
// single selectProvidersForContentRefresh() call (2026-08-01 selector-window
// fix — see the doc comment above ContentRefreshSelection for the bug this
// paginated loop fixes). Without a bound, a cohort with a very long run of
// non-enrichable rows ahead of any enrichable one could make one call page
// through the entire experience_providers table. 5000 is deliberately well
// above any single-page window (max 1000) so normal cohorts never come
// close to it, while still being a bounded, sane per-call ceiling.
export const CONTENT_REFRESH_HARD_SCAN_CAP = 5000;

export function selectProvidersForContentRefresh(limit = 25): ContentRefreshSelection {
  const db = getDb(VERTICAL);
  const cap = Math.max(1, Math.min(100, limit));
  const pageSize = Math.min(
    CONTENT_REFRESH_CANDIDATE_WINDOW_MAX,
    Math.max(200, cap * CONTENT_REFRESH_CANDIDATE_WINDOW_MULTIPLIER)
  );

  const pageStmt = db.prepare(
    `SELECT p.id AS id, p.navn AS navn,
            COALESCE(
              CASE WHEN p.hjemmeside IS NOT NULL AND TRIM(p.hjemmeside) != ''
                   THEN TRIM(p.hjemmeside) END,
              (SELECT TRIM(e2.evidence_url)
                 FROM experiences e2
                WHERE e2.provider_id = p.id
                  AND e2.evidence_url IS NOT NULL AND TRIM(e2.evidence_url) != ''
                LIMIT 1)
            ) AS hjemmeside,
            p.field_provenance AS field_provenance
       FROM experience_providers p
      WHERE (
          (p.hjemmeside IS NOT NULL AND TRIM(p.hjemmeside) != '')
          OR EXISTS (
              SELECT 1 FROM experiences e2
               WHERE e2.provider_id = p.id
                 AND e2.evidence_url IS NOT NULL AND TRIM(e2.evidence_url) != ''
                 AND p.hjemmeside IS NULL
             )
        )
        AND EXISTS (
          -- BROAD pre-filter only: "an unlocked, live experience exists at
          -- all". Deliberately no longer requires a BLANK field here — that
          -- was exactly the bug (dev-request 2026-07-29-blacklist-backfill-
          -- og-berikelsestriage, slice 2): a non-blank but
          -- aggregator-sourced field must still reach the per-field
          -- provenance check below (isExperienceContentGenuinelyThin /
          -- classifyProviderContentBucket — the SAME shared classifier the
          -- berikelsestriage triage endpoint uses), which SQL alone cannot
          -- express.
          --
          -- No verification_status clause here (removed, dev-request
          -- 2026-09-02-experiences-laas-todeling-fyll-tomme-felt-publiserte-
          -- rader): only OWNER-locked (content_source manual/claim) rows are
          -- excluded from this broad pre-filter now. A PUBLISHED (verified)
          -- row is deliberately let through — isExperienceContentGenuinelyThin
          -- (called below, per candidate) now checks isExperienceOwnerLocked
          -- rather than the full lock, so a published row with a genuinely
          -- blank description/category IS thin and must reach that check
          -- rather than being excluded here. This is the SQL half of the
          -- fix; applyExperienceContent's own gate (also owner-lock-only as
          -- of this dev-request) is what keeps the actual write fill-blank-
          -- only for such rows.
          SELECT 1 FROM experiences e
           WHERE e.provider_id = p.id
             AND (e.content_source IS NULL OR e.content_source NOT IN ('manual','claim'))
             AND e.canonical_id IS NULL
        )
        ${providerParkingExclusionSql("p")}
        ${noYieldBackoffExclusionSql("p")}
      ORDER BY (p.last_content_attempt_at IS NOT NULL), p.last_content_attempt_at ASC, p.created_at ASC
      LIMIT ? OFFSET ?`
  );

  const experiencesStmt = db.prepare(
    `SELECT description, category, content_source, verification_status,
            content_field_evidence, evidence_url, canonical_id
       FROM experiences WHERE provider_id = ?`
  );

  const out: ContentRefreshTarget[] = [];
  let offset = 0;
  let totalScanned = 0;
  let stopReason: ContentRefreshStopReason = "real-exhaustion";

  // Paginate the SQL pre-filter (same ORDER BY, advancing OFFSET) until cap
  // enrichable providers are found, the SQL side runs out of rows (a page
  // comes back shorter than requested), or the hard scan-cap budget is
  // spent — see the doc comment above ContentRefreshSelection for why this
  // replaced a single fetch-then-filter pass.
  while (true) {
    if (totalScanned >= CONTENT_REFRESH_HARD_SCAN_CAP) {
      stopReason = "scan_cap_reached";
      break;
    }

    const fetchSize = Math.min(pageSize, CONTENT_REFRESH_HARD_SCAN_CAP - totalScanned);
    const page = pageStmt.all(fetchSize, offset) as Array<{
      id: string; navn: string; hjemmeside: string | null; field_provenance: string | null;
    }>;

    totalScanned += page.length;
    offset += page.length;

    for (const row of page) {
      if (!row.hjemmeside || !row.hjemmeside.trim()) continue;
      const experiences = experiencesStmt.all(row.id) as BucketableExperienceRow[];
      if (classifyProviderContentBucket(row.hjemmeside, experiences) !== "enrichable") continue;
      out.push({ id: row.id, navn: row.navn, hjemmeside: row.hjemmeside.trim(), field_provenance: row.field_provenance });
      if (out.length >= cap) break;
    }

    if (out.length >= cap) {
      stopReason = "cap_reached";
      break;
    }
    if (page.length < fetchSize) {
      // SQL side returned fewer rows than requested at this offset: there is
      // genuinely nothing left to page through. Honest exhaustion.
      stopReason = "real-exhaustion";
      break;
    }
    if (totalScanned >= CONTENT_REFRESH_HARD_SCAN_CAP) {
      // Full page delivered exactly at the budget boundary — we cannot tell
      // whether more rows exist beyond it without another fetch, and the
      // budget forbids that. Report the cap, not an unproven exhaustion.
      stopReason = "scan_cap_reached";
      break;
    }
    // else: SQL side had more to give and we haven't hit cap/budget — page again.
  }

  return { targets: out, scanned: totalScanned, stopReason };
}

/**
 * Resolve an explicit providerId for content-refresh. Returns the target shape
 * only when the provider exists AND has a usable website; otherwise null (the
 * caller records it as skipped/no-website).
 */
export function getProviderContentTarget(providerId: string): ContentRefreshTarget | null {
  const db = getDb(VERTICAL);
  const row = db
    .prepare(
      `SELECT id, navn, TRIM(hjemmeside) AS hjemmeside, field_provenance
         FROM experience_providers WHERE id = ?`
    )
    .get(providerId) as
    | { id: string; navn: string; hjemmeside: string | null; field_provenance: string | null }
    | undefined;
  if (!row || !row.hjemmeside || row.hjemmeside.trim().length === 0) return null;
  return { id: row.id, navn: row.navn, hjemmeside: row.hjemmeside.trim(), field_provenance: row.field_provenance };
}

/** A provider's experiences, with only the columns the content gate needs. */
export type ExperienceContentRow = {
  id: string;
  title: string;
  description: string | null;
  category: string | null;
  subcategory: string | null;
  activity_tags: string | null;   // JSON-encoded string[] stored in DB
  season: string | null;          // JSON-encoded string[] stored in DB
  indoor_outdoor: string | null;
  duration_min: number | null;
  price_from: number | null;
  booking_url: string | null;
  content_source: string | null;
  verification_status: string | null;
};

export function getExperiencesForProvider(providerId: string): ExperienceContentRow[] {
  const db = getDb(VERTICAL);
  return db
    .prepare(
      `SELECT id, title, description, category, subcategory, activity_tags, season,
              indoor_outdoor, duration_min, price_from, booking_url,
              content_source, verification_status
         FROM experiences WHERE provider_id = ? ORDER BY created_at ASC`
    )
    .all(providerId) as ExperienceContentRow[];
}

/**
 * True when an experience is OWNER-locked: a human/owner/curator authored it
 * directly (`content_source` 'manual' or 'claim'). Full lock — no automated
 * writer may EVER touch such a row, blank field or not. Independent of
 * `verification_status` — see isExperiencePublished below for that half.
 *
 * Split out of the former single-level isExperienceContentLocked (dev-request
 * 2026-09-02-experiences-laas-todeling-fyll-tomme-felt-publiserte-rader):
 * before this split, a PUBLISHED-but-not-owner-authored row (verified,
 * content_source e.g. 'harvest'/'aggregator'/NULL) was locked exactly as hard
 * as a manual one, so a sampled published row could never receive homepage
 * content even when every field was empty. Owner-authored rows keep the
 * original full-lock behavior unchanged.
 */
export function isExperienceOwnerLocked(row: {
  content_source?: string | null;
}): boolean {
  return row.content_source === "manual" || row.content_source === "claim";
}

/**
 * True when an experience row is PUBLISHED (`verification_status ===
 * 'verified'`). NOT itself a lock — see applyExperienceContent's dev-request
 * 2026-09-02 comment: a published-but-not-owner-locked row is now
 * "fill-blank-only" for the automated homepage writer (an EMPTY field may
 * still be filled; a NON-empty field is never overwritten, whether that
 * non-emptiness came from the owner, a prior enrichment pass, or harvest).
 */
export function isExperiencePublished(row: {
  verification_status?: string | null;
}): boolean {
  return row.verification_status === "verified";
}

/**
 * True when an experience is LOCKED against homepage content writes: it is
 * owner/curator/claim authored OR already published (verified). Kept as
 * `isExperienceOwnerLocked(row) || isExperiencePublished(row)` — UNCHANGED
 * semantics from before the 2026-09-02 lock split — for callers that
 * OVERWRITE an existing value rather than only fill a blank one (the
 * price-freshness sweep below is the one such caller in this file): "published
 * = fill-blank-only" means by definition a published row's non-blank fields
 * must never be overwritten, so an overwriting writer still needs the FULL
 * lock, not the split. Do NOT reuse this for a new fill-blank writer — call
 * isExperienceOwnerLocked directly instead, exactly as applyExperienceContent
 * and isExperienceContentGenuinelyThin now do.
 */
export function isExperienceContentLocked(row: {
  content_source?: string | null;
  verification_status?: string | null;
}): boolean {
  return isExperienceOwnerLocked(row) || isExperiencePublished(row);
}

// ── Berikelsestriage classification (dev-request 2026-07-29-blacklist-
// backfill-og-berikelsestriage, slice 2) ────────────────────────────────
//
// `applyExperienceContent` (below) stamps `content_source = 'provider_site'`
// UNCONDITIONALLY on every write — both a real homepage fetch AND a
// harvest/aggregator-sourced re-write (the two bulk-load call sites
// documented on that function) end up with the identical stamp. So
// `content_source` alone can never tell "this field really came from the
// provider's own site" from "this field came from a third-party aggregator
// row that happened to score richer on a re-harvest". `content_field_evidence`
// (per FIELD, JSON: field name -> source URL/sentinel) is what CAN answer
// that — compare its registrable domain against the provider's own
// hjemmeside. This is the exact per-field provenance screen GET
// /admin/providers/recently-enriched already runs for the platform-verifier
// spot-check (dev-request 2026-07-27-kvalitetsporter-uten-signal, slice C,
// rounds 6-7 review) — pulled out here into standalone functions so BOTH
// selectProvidersForContentRefresh (the live selector) and the
// berikelsestriage triage endpoint share exactly one implementation. Two
// independent re-implementations of "is this genuinely homepage content?"
// WILL drift; a shared function cannot.

/** Parse `experiences.content_field_evidence` defensively — malformed/absent
 *  -> {} (never throws). A missing/malformed entry for a field means "unknown
 *  provenance", not "definitely not the homepage" — see
 *  isContentFieldHomepageSourced. */
export function parseContentFieldEvidence(raw: string | null | undefined): Record<string, string> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, string>;
    }
  } catch {
    /* malformed -> treat as unknown, i.e. keep (same convention as the
       recently-enriched endpoint's identical parse) */
  }
  return {};
}

// Deliberately a LOCAL copy of routes/opplevelser.ts's
// EXP_DESC_GENERATED_PROVENANCE_SENTINEL, not an import of it: this service
// module is imported BY routes/opplevelser.ts (parseContentFieldEvidence,
// gardssalgSharedDomainReason above) — importing the other way would create a
// route<->service import cycle. Ten characters of duplication is cheaper than
// that coupling, same call this file already made for HARVEST_PROVENANCE_
// SENTINEL's sibling constants. MUST stay byte-identical to the route's own
// constant — both are covered by the description-enrichment test suite.
const DESCRIPTION_KIND_FAKTALINJE_SENTINEL = "generated:katalogfelt-llm";
// dev-request 2026-10-07-experiences-beskrivelser-via-claude-code-uten-api:
// local copy of routes/opplevelser.ts's EXP_DESC_CLAUDE_CODE_PROVENANCE_
// SENTINEL (same import-cycle reasoning as above) — a faktalinje written by
// a Claude Code client through POST /admin/experiences-description-write is
// the same short generated-facts tier and gets the same badge. MUST stay
// byte-identical to the route's constant (covered by the write-route tests).
const DESCRIPTION_KIND_FAKTALINJE_CLAUDE_CODE_SENTINEL = "generated:claude-code";

/**
 * `description_kind` for a hydrated row (dev-request 2026-09-02-experiences-
 * beskrivelsesnivaa-kort-og-kildetro): "faktalinje" iff `description`'s
 * provenance entry is exactly one of the generated-facts sentinels (the 4c
 * in-server writer's, or — dev-request 2026-10-07-experiences-beskrivelser-
 * via-claude-code-uten-api — the Claude Code write route's), else null. A
 * `kildetro` row (a real homepage URL in evidence) intentionally also
 * resolves to null here — the badge only needs to flag the lower-trust
 * faktalinje case; a `kildetro` row renders with no badge, same as any other
 * genuine description (hand-authored, harvested, or otherwise).
 */
function descriptionKindOf(contentFieldEvidenceRaw: string | null | undefined): "faktalinje" | null {
  const evidence = parseContentFieldEvidence(contentFieldEvidenceRaw);
  return evidence.description === DESCRIPTION_KIND_FAKTALINJE_SENTINEL ||
    evidence.description === DESCRIPTION_KIND_FAKTALINJE_CLAUDE_CODE_SENTINEL
    ? "faktalinje"
    : null;
}

/** The provider-level homepage domain a field's evidence is compared
 *  against — `hostFromUrlLike` + `registrableDomain`, or null when there is
 *  no usable homepage string at all. */
export function homepageRegistrableDomain(hjemmeside: string | null | undefined): string | null {
  if (!hjemmeside) return null;
  const host = hostFromUrlLike(hjemmeside);
  return host ? registrableDomain(host) : null;
}

/**
 * True when a judged content field's CURRENT value counts as genuinely
 * homepage-sourced: non-blank, AND (no evidence-map entry for this field —
 * unknown provenance is KEPT, never invented as a gap, matching
 * GET .../recently-enriched's identical convention — OR the recorded
 * evidence URL's registrable domain matches the provider's own homepage
 * domain). A present evidence entry on a DIFFERENT domain is a mismatch, not
 * unknown (round-7 review of dev-request 2026-07-27-kvalitetsporter-uten-
 * signal, M4) — that is precisely the aggregator-leak case this function
 * exists to catch.
 */
export function isContentFieldHomepageSourced(
  value: string | null | undefined,
  field: string,
  evidence: Record<string, string>,
  homepageDomain: string | null,
): boolean {
  if (value === null || value === undefined || String(value).trim() === "") return false;
  const src = evidence[field];
  if (!src || !homepageDomain) return true; // unknown provenance -> keep
  const srcHost = hostFromUrlLike(src);
  if (srcHost && registrableDomain(srcHost) === homepageDomain) return true;
  return false; // recorded source is a different domain -> not the homepage
}

/** The fields `selectProvidersForContentRefresh`'s "thin" gate has always
 *  judged — description and category. Deliberately NOT widened to
 *  booking_url/subcategory/etc: those are outside this fix's scope (the
 *  recently-enriched endpoint's own JUDGED_FIELDS list is a SEPARATE,
 *  wider set for a different consumer — the weekly spot-check — and this
 *  constant intentionally does not chase it). */
export const THIN_CONTENT_JUDGED_FIELDS = ["description", "category"] as const;

/**
 * True when an experience row is a genuine content-refresh candidate: it is
 * UNLOCKED (isExperienceContentLocked) AND at least one of
 * description/category is NOT genuinely homepage-sourced — either truly
 * blank, or non-blank but recorded (content_field_evidence) as coming from a
 * different domain than the provider's own homepage (the aggregator-leak
 * case).
 *
 * This is the CORRECTED "thin" predicate (dev-request 2026-07-29-blacklist-
 * backfill-og-berikelsestriage, slice 2). Before this change,
 * selectProvidersForContentRefresh's SQL tested only
 * "description IS NULL OR TRIM='' OR category IS NULL OR TRIM='' " — ANY
 * non-blank value, regardless of provenance, counted as "not thin". A
 * description filled by a re-harvest from a third-party aggregator row (see
 * applyExperienceContent's own doc comment on its two bulk-load call sites)
 * therefore permanently blocked that row from ever being refreshed from the
 * provider's REAL homepage — exactly the bug this function fixes.
 *
 * UNLOCKED here means isExperienceOwnerLocked, not isExperienceContentLocked
 * (dev-request 2026-09-02-experiences-laas-todeling-fyll-tomme-felt-
 * publiserte-rader): a PUBLISHED row with a genuinely blank description is now
 * thin too — it becomes "enrichable" so classifyProviderContentBucket / GET
 * /admin/providers/content-triage stop parking it in `done` forever, matching
 * applyExperienceContent's now-identical fill-blank-only gate below.
 */
export function isExperienceContentGenuinelyThin(
  row: {
    content_source?: string | null;
    verification_status?: string | null;
    description?: string | null;
    category?: string | null;
    content_field_evidence?: string | null;
  },
  homepageDomain: string | null,
): boolean {
  if (isExperienceOwnerLocked(row)) return false;
  const evidence = parseContentFieldEvidence(row.content_field_evidence);
  for (const field of THIN_CONTENT_JUDGED_FIELDS) {
    const value = field === "description" ? row.description : row.category;
    if (!isContentFieldHomepageSourced(value, field, evidence, homepageDomain)) return true;
  }
  return false;
}

export type ProviderContentBucket = "enrichable" | "done" | "waiting";

export type BucketableExperienceRow = {
  content_source?: string | null;
  verification_status?: string | null;
  description?: string | null;
  category?: string | null;
  content_field_evidence?: string | null;
  evidence_url?: string | null;
  canonical_id?: string | null;
};

/**
 * The berikelsestriage bucket classifier — the SINGLE function BOTH
 * `selectProvidersForContentRefresh` (the live enrichment selector) and the
 * triage endpoint (GET /admin/providers/content-triage) call, so the two can
 * never independently drift on what counts as "genuinely done" (dev-request
 * 2026-07-29-blacklist-backfill-og-berikelsestriage, slice 2: "prefer
 * classifying bucket membership SERVER-SIDE ... computed by a SHARED
 * function also used by the live selector").
 *
 * Buckets (mirrors the dev-request's table verbatim):
 *   waiting    — no usable hjemmeside: `hjemmeside` blank AND no live
 *                experience carries a usable `evidence_url` fallback (the
 *                SAME fallback selectProvidersForContentRefresh's own SQL
 *                COALESCE already uses today). Never guessed at.
 *   enrichable — has a usable hjemmeside AND at least one live, UNLOCKED
 *                experience is genuinely thin (isExperienceContentGenuinelyThin).
 *   done       — has a usable hjemmeside AND no live experience is
 *                genuinely thin. This deliberately covers two edge cases:
 *                  (a) a provider with a homepage but ZERO live
 *                      experiences — there is nothing to enrich, so it can
 *                      never be selected by selectProvidersForContentRefresh
 *                      either; "done" here means "nothing left to do", not
 *                      literally "content was filled".
 *                  (b) a provider whose only live experiences are OWNER-
 *                      LOCKED (manual/claim) — those rows are never touched
 *                      by the automated writer regardless of whether their
 *                      content is blank, so they are permanently out of
 *                      scope the same way (a) is. A PUBLISHED (verified,
 *                      not owner-locked) row is NOT in this case since
 *                      dev-request 2026-09-02-experiences-laas-todeling-
 *                      fyll-tomme-felt-publiserte-rader: a genuinely blank
 *                      description/category on a published row now counts
 *                      as thin (isExperienceContentGenuinelyThin checks
 *                      isExperienceOwnerLocked, not the full lock), so such
 *                      a provider correctly lands in `enrichable`, not here.
 *                Documented rule, not an accident: both are "the automated
 *                content-refresh writer will never touch this provider
 *                again", which is exactly what the `done` bucket's
 *                consequence ("skipped") means.
 * "Live" experiences exclude dedup-merged rows (`canonical_id IS NOT NULL`)
 * — the same convention enforced everywhere else `experiences` is read
 * (PUBLISH_GATE_SQL, listCategories, GET .../recently-enriched, the corridor
 * pages, the dedup candidate loader).
 *
 * Mixed multi-experience providers: "ANY genuinely-thin live experience ->
 * enrichable" — matching selectProvidersForContentRefresh's own EXISTS
 * semantics exactly (a provider is selected the moment content-refresh has
 * ANY work left to do for it, not only once ALL its experiences are thin).
 */
export function classifyProviderContentBucket(
  hjemmeside: string | null | undefined,
  experiences: BucketableExperienceRow[],
): ProviderContentBucket {
  const live = experiences.filter((e) => !e.canonical_id);

  let homepageRaw = hjemmeside && hjemmeside.trim() ? hjemmeside.trim() : null;
  if (!homepageRaw) {
    const withEvidence = live.find((e) => e.evidence_url && e.evidence_url.trim());
    homepageRaw = withEvidence ? withEvidence.evidence_url!.trim() : null;
  }
  if (!homepageRaw) return "waiting";

  const homepageDomain = homepageRegistrableDomain(homepageRaw);

  for (const exp of live) {
    if (isExperienceContentGenuinelyThin(exp, homepageDomain)) return "enrichable";
  }
  return "done";
}

/**
 * Apply homepage-sourced content to ONE experience, respecting locks + thin-only
 * gate. Writes each candidate field only if the experience's current value is
 * blank; stamps content_source='provider_site', enrichment_state, and updated_at
 * when anything changed. Returns the field names actually written.
 * NEVER touches contact/orgnr/Brreg/owner fields. Idempotent: a second run finds
 * the fields populated and writes nothing.
 *
 * Extended by experiences-richer-profiles (2026-06-25) to also write structured
 * attributes: subcategory, activity_tags, season, indoor_outdoor, duration_min,
 * price_from, booking_url — all written only to EMPTY + UNLOCKED experiences.
 */
/** Recorded as a field's source when content comes from a harvest row that
 *  carries no `evidence_url`. Deliberately not a URL: it must not resolve to
 *  the provider's homepage, so the projection blanks the field rather than
 *  serving harvest text as homepage-sourced. */
export const HARVEST_PROVENANCE_SENTINEL = "harvest:no-evidence-url";

/** Recorded when a caller passes a source URL that is present but BLANK. A
 *  caller handing us a string is claiming to know where the content came from;
 *  if the string is empty the claim is empty too, and treating that as "no
 *  provenance at all" silently skipped the stamp — after which the projection
 *  reads the field as unknown-therefore-keep and serves it as homepage-sourced.
 *  Failing closed to a non-URL sentinel blanks it instead. An explicit `null`
 *  stays different: it says the caller has no provenance concept, not that it
 *  had one and lost it. (Independent review round 8, BLOCKING — reached via
 *  `evidence_url: z.string().optional().nullable()`, where "" validates, so
 *  `?? SENTINEL` fell through and "" arrived here.) */
export const BLANK_PROVENANCE_SENTINEL = "unknown:blank-source-url";

/** The provenance value for content lifted from a harvest ROW. Both harvest
 *  call sites go through this rather than repeating the expression, so the
 *  `?.trim() ||` cannot be right in one place and `??` in the other — which is
 *  how it stood when review found it. Only one of the two call sites is
 *  reachable from a test without a Brreg-mocking route harness, so making them
 *  share one function is what lets the tested one stand for both; a reviewer
 *  checks the untested site by confirming it calls this, one readable line. */
export function harvestProvenanceOf(evidenceUrl: string | null | undefined): string {
  return evidenceUrl?.trim() || HARVEST_PROVENANCE_SENTINEL;
}

export function applyExperienceContent(
  experienceId: string,
  candidate: {
    description?: string | null;
    category?: string | null;
    subcategory?: string | null;
    activity_tags?: string[] | null;
    season?: string[] | null;
    indoor_outdoor?: string | null;
    duration_min?: number | null;
    price_from?: number | null;
    booking_url?: string | null;
  },
  // Where this CONTENT came from — the URL actually fetched and extracted from.
  // Round-5 review of dev-request 2026-07-27-kvalitetsporter-uten-signal: this
  // writer stamps `content_source = 'provider_site'` unconditionally, but its
  // three callers are not equivalent. The twice-daily content-refresh really did
  // fetch the provider's homepage; the two bulk-load paths hand it a THIRD-PARTY
  // HARVEST ROW on a re-harvest that scored richer. Both used to end up labelled
  // 'provider_site' with nothing in the row to tell them apart, so a spot-check
  // that judges the text against the provider's homepage scores a false
  // `mismatch` on the harvest-written ones — and §8.4 pauses enrichment writes
  // for the whole vertical above a 10% error rate.
  //
  // `experiences.evidence_url` cannot answer this: it is DISCOVERY provenance,
  // written once at createExperience() and never updated. Mirrors
  // experience_providers.content_evidence_url, stamped by applyProviderContent.
  // Optional: omitting it leaves the column untouched (NULL = unknown, never
  // treated as a mismatch), so no caller is forced to lie.
  // REQUIRED, not optional (round-6 review). As an optional parameter every
  // one of the three call sites could drop its argument with the whole suite
  // green: NULL means "unknown", unknown means "served", and the aggregator
  // leak reopens silently. Making it required turns three untested guards into
  // compile errors. Pass null explicitly when there genuinely is no source.
  sourceUrl: string | null
): string[] {
  const db = getDb(VERTICAL);
  const row = db
    .prepare(
      `SELECT id, description, category, subcategory, activity_tags, season,
              indoor_outdoor, duration_min, price_from, booking_url,
              content_source, content_field_evidence, verification_status
         FROM experiences WHERE id = ?`
    )
    .get(experienceId) as ExperienceContentRow | undefined;
  if (!row) return [];
  // OWNER-lock only (dev-request 2026-09-02-experiences-laas-todeling-fyll-
  // tomme-felt-publiserte-rader) — NOT isExperienceContentLocked. A PUBLISHED
  // (verified) row that is not owner-locked now proceeds to the blank-only
  // write below exactly like any other unlocked row: every `isBlank(row.X)`
  // check further down is what makes this "fill-blank-only" rather than a
  // general overwrite, so a published row's non-empty fields are still never
  // touched. `content_source` is set to 'provider_site' below (after this
  // gate) only for rows that reach this point, i.e. only when the row is not
  // owner-locked — already true structurally, called out here because a
  // published row can now reach that stamp for the first time.
  if (isExperienceOwnerLocked(row)) return [];

  const sets: string[] = [];
  const params: Record<string, unknown> = { id: experienceId };
  const written: string[] = [];

  function isBlank(v: unknown): boolean {
    if (v === null || v === undefined) return true;
    const s = String(v).trim();
    return s === "" || s === "null" || s === "[]";
  }

  if (isBlank(row.description) && candidate.description?.trim()) {
    sets.push("description = @description");
    params.description = candidate.description.trim();
    written.push("description");
  }
  if (isBlank(row.category) && candidate.category?.trim()) {
    sets.push("category = @category");
    params.category = candidate.category.trim();
    written.push("category");
  }
  if (isBlank(row.subcategory) && candidate.subcategory?.trim()) {
    sets.push("subcategory = @subcategory");
    params.subcategory = candidate.subcategory.trim();
    written.push("subcategory");
  }
  if (isBlank(row.activity_tags) && candidate.activity_tags?.length) {
    sets.push("activity_tags = @activity_tags");
    params.activity_tags = JSON.stringify(candidate.activity_tags);
    written.push("activity_tags");
  }
  if (isBlank(row.season) && candidate.season?.length) {
    sets.push("season = @season");
    params.season = JSON.stringify(candidate.season);
    written.push("season");
  }
  if (isBlank(row.indoor_outdoor) && candidate.indoor_outdoor) {
    sets.push("indoor_outdoor = @indoor_outdoor");
    params.indoor_outdoor = candidate.indoor_outdoor;
    written.push("indoor_outdoor");
  }
  if (isBlank(row.duration_min) && typeof candidate.duration_min === "number") {
    sets.push("duration_min = @duration_min");
    params.duration_min = candidate.duration_min;
    written.push("duration_min");
  }
  if (isBlank(row.price_from) && typeof candidate.price_from === "number") {
    sets.push("price_from = @price_from");
    params.price_from = candidate.price_from;
    written.push("price_from");
  }
  if (isBlank(row.booking_url) && candidate.booking_url?.trim()) {
    sets.push("booking_url = @booking_url");
    params.booking_url = candidate.booking_url.trim();
    written.push("booking_url");
  }

  if (sets.length === 0) return [];

  sets.push("content_source = 'provider_site'");
  sets.push("enrichment_state = 'enriched'");

  // PER-FIELD provenance, not one URL for the row (round-6 review, BLOCKING).
  //
  // The round-5 version stamped a single `content_evidence_url` for the whole
  // row on every write. But this function writes only fields that are currently
  // BLANK, so one row's fields are routinely filled by different sources at
  // different times — and a row-level column records only the most recent one.
  // That mislabels in both directions, reopening the exact harms rounds 4 and 5
  // were about:
  //
  //   harvest writes description (aggregator), then a homepage refresh writes
  //   `season` -> the whole row now reads as homepage-sourced, so the
  //   aggregator description is judged against the homepage and scores a false
  //   `mismatch`, which trips the §8.4 write-pause;
  //
  //   homepage writes description, then a re-harvest writes `booking_url`
  //   -> the row now reads as aggregator-sourced and is dropped, though its
  //   description really is homepage content: a fresh route to `checked=0`.
  //
  // Both orderings are ordinary production sequences. And the consumer judges
  // PER FIELD (description / category / booking_url, platform-verifier §8.3),
  // so a single row-level value cannot answer the question being asked.
  //
  // The `isBlank` gate above is what makes a per-field map cheap AND stable: a
  // field only appears in `written` when it was blank and is being filled now,
  // so recording this call's source for exactly those keys is always correct.
  // MERGE into any existing map rather than replacing it — that is the whole
  // point; replacing is what the row-level column did.
  //
  // Deliberately no "never overwrite an existing key" guard. I wrote one, and
  // mutation testing showed it both unreachable (a field in `written` was blank,
  // so a stale key for it means the value was cleared out-of-band) and wrong in
  // the one case that can reach it: a re-filled field genuinely came from the
  // new source. A guard that cannot be falsified and would be incorrect if it
  // could is worse than no guard.
  // Normalize at the boundary rather than trusting each call site to do it.
  // Two of them used `?? SENTINEL`, which only falls through on null/undefined,
  // so a blank `evidence_url` reached this line and skipped the stamp entirely.
  // Fixing the call sites fixes those two; normalizing here closes the class.
  const stampUrl =
    typeof sourceUrl === "string" ? sourceUrl.trim() || BLANK_PROVENANCE_SENTINEL : null;
  if (stampUrl && written.length > 0) {
    let evidence: Record<string, string> = {};
    const priorRaw = (row as { content_field_evidence?: string | null }).content_field_evidence;
    if (priorRaw) {
      try {
        const parsed = JSON.parse(priorRaw);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          evidence = parsed as Record<string, string>;
        }
      } catch { /* malformed -> start fresh rather than throw on a content write */ }
    }
    for (const field of written) {
      evidence[field] = stampUrl;
    }
    sets.push("content_field_evidence = @content_field_evidence");
    params.content_field_evidence = JSON.stringify(evidence);
  }

  sets.push("updated_at = datetime('now')");

  db.prepare(`UPDATE experiences SET ${sets.join(", ")} WHERE id = @id`).run(params);
  return written;
}

/** Stamp a provider's enrichment metadata after a content-refresh pass (no
 * contact/Brreg fields touched). Best-effort; returns true if a row changed. */
export function markProviderEnriched(providerId: string): boolean {
  const db = getDb(VERTICAL);
  const res = db
    .prepare(
      `UPDATE experience_providers
          SET enrichment_state = 'enriched', last_enriched_at = datetime('now'),
              updated_at = datetime('now')
        WHERE id = ?`
    )
    .run(providerId);
  return res.changes > 0;
}

/** Stamp that a content-refresh ATTEMPT happened for this provider, regardless
 * of outcome (success or failure). Deliberately does NOT touch
 * enrichment_state/last_enriched_at — those mean "successfully enriched"; this
 * means "we tried", so a provider whose homepage is permanently unreachable
 * still cycles to the back of selectProvidersForContentRefresh()'s queue
 * instead of sorting first on every run forever. Best-effort. */
export function markProviderContentAttempted(providerId: string): boolean {
  const db = getDb(VERTICAL);
  const res = db
    .prepare(
      `UPDATE experience_providers
          SET last_content_attempt_at = datetime('now')
        WHERE id = ?`
    )
    .run(providerId);
  return res.changes > 0;
}

// ─── Price-freshness sweep (dev-request 2026-08-25-experiences-pris-
// ferskhet) ───────────────────────────────────────────────────────────────
//
// `applyExperienceContent` above only ever FILLS a blank `price_from` — once
// written (harvest-time or content-refresh), nothing ever re-checks it
// against the source page again, so a wrong/stale harvested price is
// permanent. This section is the SELECTOR half of the fix (the write side
// lives in the sweep route, POST /admin/price-freshness-check,
// routes/opplevelser.ts) — an experience-level analog of
// selectProvidersForContentRefresh's NULLs-first-then-oldest ordering +
// 3-strikes parking above, adapted to a row-level (not provider-level)
// mechanism: price_from lives on `experiences`, not on the provider, so
// there is nothing to park on `experience_providers` here. Does NOT touch
// homepage_unreachable_since/content_no_yield_streak/last_content_attempt_at
// or any provider-level parking column/logic at all.

/** 30 days — same freshness-window convention as PROVIDER_PARK_BACKOFF_MS
 *  above, reused here as the "how long a settled price-check outcome is
 *  trusted before re-checking" window. */
export const PRICE_FRESHNESS_WINDOW_MS = 30 * 86_400_000;

/** Same "3 consecutive failures" convention as PROVIDER_PARK_AFTER_ATTEMPTS
 *  above, applied to price_check_attempts (which only ever increments on a
 *  genuine fetch failure — see init-experiences.ts's doc comment on that
 *  column). */
export const PRICE_CHECK_PARK_AFTER_ATTEMPTS = 3;

/**
 * The (NOT excluded) predicate for the price-freshness selector, mirroring
 * providerParkingExclusionSql/noYieldBackoffExclusionSql's SQL-fragment
 * shape above — AND this into a WHERE clause, alias optional.
 *
 * Unlike the provider-level mechanism, there is only ONE timestamp column
 * here (`price_checked_at`) doing double duty as both "last attempt" and
 * "freshness clock" — stamped on every check outcome, success or failure
 * alike (see that column's own doc comment, init-experiences.ts). A row is
 * eligible for (re-)selection when ANY of:
 *
 *   (a) price_checked_at IS NULL           — never checked at all;
 *   (b) price_checked_at is past the freshness window — a SETTLED outcome
 *       (unchanged/corrected/nulled; these always reset price_check_attempts
 *       to 0) has aged out and is due for a re-check — this is what makes a
 *       re-run within the window a no-op (acceptance criterion 3) and, once
 *       the window passes, eligible again;
 *   (c) price_check_attempts is 1 or 2 — a row that failed to fetch but
 *       hasn't yet hit the 3-strike threshold must NOT wait out the full
 *       freshness window before being retried (a transient DNS blip must not
 *       cost 30 days) — it stays eligible on the very next sweep regardless
 *       of how recently the last (failed) attempt was stamped. Ordering
 *       (below) still pushes it behind older candidates, which is the
 *       "not retried immediately within the SAME run" protection the write
 *       side's own doc comment describes — this clause is what stops that
 *       from becoming a hard 30-day exclusion.
 *
 * Once price_check_attempts reaches PRICE_CHECK_PARK_AFTER_ATTEMPTS (3),
 * clause (c) no longer applies and the row is excluded exactly like a
 * settled outcome — i.e. the 3-strike park IS the freshness window, exactly
 * as the dev-request's spec asks ("the strikes-based park should itself
 * expire/reset after the freshness window, same as the provider-level
 * pattern's 30-day backoff") — until clause (b) lets it back in.
 */
export function priceFreshnessExclusionSql(alias = ""): string {
  const checkedCol = alias ? `${alias}.price_checked_at` : "price_checked_at";
  const attemptsCol = alias ? `${alias}.price_check_attempts` : "price_check_attempts";
  const windowDays = PRICE_FRESHNESS_WINDOW_MS / 86_400_000;
  return (
    `AND (${checkedCol} IS NULL ` +
    `OR ${checkedCol} <= datetime('now','-${windowDays} days') ` +
    `OR (${attemptsCol} > 0 AND ${attemptsCol} < ${PRICE_CHECK_PARK_AFTER_ATTEMPTS}))`
  );
}

/**
 * Resolve the page a row's `price_from` should be re-checked against:
 * prefers the PER-FIELD provenance in `content_field_evidence.price_from`
 * (stamped by applyExperienceContent at write time — the true "what page
 * this field's value actually came from"), falling back to the row's own
 * `evidence_url` (discovery-time provenance) only when no genuine per-field
 * entry exists. Exact same precedence/shape as
 * experience-content-judge.ts's resolveHoldoutEvidenceUrl (narrowed to a
 * single field) — a per-field value is accepted only when it SHAPE-looks
 * like an http(s) URL (rejects the BLANK_PROVENANCE_SENTINEL and any other
 * non-URL provenance marker without having to enumerate them). Returns null
 * when there is truly nothing fetchable to re-check against — the caller
 * must treat that as unresolved, never fabricate a comparison. PURE.
 */
export function resolvePriceProvenanceUrl(row: {
  content_field_evidence?: string | null;
  evidence_url?: string | null;
}): string | null {
  const evidence = parseContentFieldEvidence(row.content_field_evidence);
  const src = evidence["price_from"];
  if (typeof src === "string") {
    const trimmed = src.trim();
    if (/^https?:\/\//i.test(trimmed)) return trimmed;
  }
  const legacy = row.evidence_url?.trim();
  return legacy || null;
}

export type PriceFreshnessTarget = {
  id: string;
  title: string;
  price_from: number;
  provenance_url: string;
};

// Over-fetch window for the SQL pre-filter below, same rationale as
// CONTENT_REFRESH_CANDIDATE_WINDOW_MULTIPLIER/_MAX above: the per-field
// provenance resolution (resolvePriceProvenanceUrl) parses JSON and can't be
// expressed in SQL, so the SQL side over-fetches a window and the exact
// per-row URL resolution + final LIMIT happen in JS. The SQL pre-filter
// below already requires EITHER a non-blank evidence_url OR a
// content_field_evidence blob that LOOKS LIKE it carries a price_from URL
// (a cheap LIKE '%"price_from":"http%' check, matching the exact
// JSON.stringify shape applyExperienceContent writes — see that function's
// doc comment), so in practice almost every SQL-admitted row resolves in JS
// too; this window only guards the rare edge case where it doesn't, so a
// short run of non-resolving rows can never starve the selector.
const PRICE_FRESHNESS_CANDIDATE_WINDOW_MULTIPLIER = 10;
const PRICE_FRESHNESS_CANDIDATE_WINDOW_MAX = 500;

/**
 * Auto-select experiences eligible for a price-freshness check: has a price
 * to check (price_from IS NOT NULL), NOT locked (isExperienceContentLocked —
 * same LOCK MODEL every other content writer in this file respects), has a
 * determinable provenance URL to re-fetch (content_field_evidence.price_from
 * or evidence_url), and is not excluded by priceFreshnessExclusionSql above.
 * Ordered NULLs-first then oldest price_checked_at, same convention as
 * selectProvidersForContentRefresh. Capped by `limit` (caller is expected to
 * have already clamped it against its own hard cap — PF_HARD_CAP,
 * routes/opplevelser.ts — this function only guards against a nonsensical
 * value).
 *
 * DELIBERATELY still the FULL lock (owner-or-published), not just
 * isExperienceOwnerLocked, even after the 2026-09-02-experiences-laas-
 * todeling-fyll-tomme-felt-publiserte-rader lock split that made
 * applyExperienceContent/isExperienceContentGenuinelyThin owner-lock-only.
 * This sweep OVERWRITES an existing, non-blank `price_from` in place (see
 * the route recheck below) rather than filling a blank field — and
 * "published = fill-blank-only" is exactly the rule that a published row's
 * already-set price must never be overwritten by an automated re-check.
 * Anyone tempted to narrow this to isExperienceOwnerLocked to match the
 * other writers should re-read this paragraph first: it would silently
 * reopen overwrites of verified experiences' prices.
 */
export function selectExperiencesForPriceFreshnessCheck(limit = 25): PriceFreshnessTarget[] {
  const db = getDb(VERTICAL);
  const cap = Math.max(1, Math.min(200, Math.floor(limit) || 25));
  const windowSize = Math.min(
    PRICE_FRESHNESS_CANDIDATE_WINDOW_MAX,
    Math.max(100, cap * PRICE_FRESHNESS_CANDIDATE_WINDOW_MULTIPLIER)
  );

  const rows = db
    .prepare(
      `SELECT id, title, price_from, content_field_evidence, evidence_url
         FROM experiences
        WHERE price_from IS NOT NULL
          AND (verification_status IS NULL OR verification_status != 'verified')
          AND (content_source IS NULL OR content_source NOT IN ('manual','claim'))
          AND (
            (evidence_url IS NOT NULL AND TRIM(evidence_url) != '')
            OR content_field_evidence LIKE '%"price_from":"http%'
          )
          ${priceFreshnessExclusionSql()}
        ORDER BY (price_checked_at IS NOT NULL), price_checked_at ASC, id ASC
        LIMIT ?`
    )
    .all(windowSize) as Array<{
      id: string; title: string; price_from: number;
      content_field_evidence: string | null; evidence_url: string | null;
    }>;

  const out: PriceFreshnessTarget[] = [];
  for (const row of rows) {
    const provenanceUrl = resolvePriceProvenanceUrl(row);
    if (!provenanceUrl) continue; // SQL LIKE pre-filter missed — belt-and-braces
    out.push({ id: row.id, title: row.title, price_from: row.price_from, provenance_url: provenanceUrl });
    if (out.length >= cap) break;
  }
  return out;
}

// ─── Gårdssalg feature flag ──────────────────────────────────────────────────
// Count providers eligible for the Gårdssalg & smaking category: those with
// producer_type set (seeded or enriched drikkeprodusenter) OR rfb_seed_source =
// 'rfb-seed'. Used by the SSR feature flag (gardssalgVisible()) to decide
// whether to surface /kategori/gardssalg in nav, homepage cards, and sitemap.
// Threshold: ≥5 providers → category becomes visible. Phase 1 (2026-06-28).
// Query hits experience_providers only — no join, very fast.
//
// dev-request 2026-08-06-opplevagent-ux-loft-drikkested-lansering, S3: the
// optional trailing `filter` parameter (here and on listGardssalgProviders()/
// listGardssalgProviderMapPoints()) narrows the SAME provider set to rows
// whose LOWER(producer_type) matches one of filter.producerTypes — feeds the
// /kategori/gardssalg/<typeSlug> subpages. STRICTLY additive: when the filter
// is omitted/empty the built SQL string is byte-identical to before this
// parameter existed, so every pre-S3 caller behaves exactly as it always has.
// The IN-list is bound parameters (never string-interpolated values), and the
// predicate is appended AFTER the existing base gate so catalog_hidden=1 rows
// can never leak through any filter combination. NULL producer_type rows
// never match any type filter (LOWER(NULL) IS NULL → not IN) — deliberate:
// NULL-type rfb-seed rows belong to the unfiltered base catalog only, and
// isGardssalgDrinkType() (which counts NULL as drink) must NOT be used here.
export type GardssalgProviderTypeFilter = { producerTypes?: string[] };

function gardssalgTypeFilterSql(filter?: GardssalgProviderTypeFilter): { sql: string; params: string[] } {
  const types = (filter?.producerTypes ?? [])
    .map((t) => String(t).toLowerCase())
    .filter((t) => t.length > 0);
  if (types.length === 0) return { sql: "", params: [] };
  return {
    sql: ` AND LOWER(producer_type) IN (${types.map(() => "?").join(",")})`,
    params: types,
  };
}

export function countGardssalgProviders(filter?: GardssalgProviderTypeFilter, surface: GardssalgSurface = "web"): number {
  const db = getDb(VERTICAL);
  const typeFilter = gardssalgTypeFilterSql(filter);
  const row = db
    .prepare(
      "SELECT COUNT(*) AS c FROM experience_providers " +
      // Parens are load-bearing: without them the trailing AND would bind
      // tighter than the OR and change the set. catalog_hidden=1 rows (the
      // hidden booking-flyt-v1 test provider) never bump the count that gates
      // gardssalgVisible() (dev-request 2026-07-14-booking-flyt-v1, slice 0).
      "WHERE " + gardssalgVisibleSql(surface) +
      typeFilter.sql
    )
    .get(...typeFilter.params) as { c: number };
  return row.c;
}

// Per-type breakdown of the SAME provider set countGardssalgProviders()
// counts (dev-request 2026-08-06-opplevagent-ux-loft-drikkested-lansering,
// S2 — feeds the homepage drikkested feature section's type chips; S3 will
// reuse it). The WHERE clause is deliberately byte-for-byte the one above:
// parens around the OR are load-bearing (without them the trailing AND binds
// tighter than the OR and changes the set), and catalog_hidden=1 rows (the
// hidden booking-flyt-v1 test provider) must never appear in any per-type
// count either. producer_type comes back VERBATIM (NULL included, as its own
// row — rfb-seed rows without a type are part of the gate's set and the
// caller decides how to present them). Read-only; no join, very fast.
export function countGardssalgProvidersByType(): Array<{ producer_type: string | null; count: number }> {
  const db = getDb(VERTICAL);
  return db
    .prepare(
      "SELECT producer_type, COUNT(*) AS count FROM experience_providers " +
      "WHERE " + gardssalgVisibleSql("web") + " " +
      "GROUP BY producer_type"
    )
    .all() as Array<{ producer_type: string | null; count: number }>;
}

// Bookable subset of countGardssalgProviders()'s SAME provider set — same
// WHERE clause (parens around the OR load-bearing, see that function's own
// comment) plus a booking_live = 1 filter. dev-request 2026-07-19-
// opplevagent-forside-seksjoner-design, arbeidspunkt 1 (slice 6): feeds the
// homepage #drikkested feature section's dark-launch-vs-live CTA copy — the
// section is "live" only when this count is > 0 AND bookingDispatchEnabled()
// (src/services/booking-store.ts) is also true; the caller decides that
// combination, this function only reports the real-provider booking_live=1
// count. catalog_hidden=1 rows (the hidden booking-flyt-v1 test provider)
// are excluded, same as every other gårdssalg count in this file — a hidden
// test provider must never flip the section into "live" copy. Read-only; no
// join, very fast.
export function countGardssalgProvidersBookable(): number {
  const db = getDb(VERTICAL);
  const row = db
    .prepare(
      "SELECT COUNT(*) AS c FROM experience_providers " +
      "WHERE " + gardssalgVisibleSql("web") + " " +
      "AND booking_live = 1"
    )
    .get() as { c: number };
  return row.c;
}

// ─── orchestrator-pr-1: /api/stats host-scoped registry stats ──────────────
// GET /api/stats (src/routes/a2a.ts) used to answer EVERY host — including
// opplevagent.no — with marketplaceRegistry.getStats()'s RFB `agents`
// numbers. This is the experiences vertical's own stats source, shaped
// identically to marketplaceRegistry.getStats() (`{ totalAgents,
// activeProducers, cities, totalListings }`) so the route handler can treat
// every vertical uniformly. See dev-requests/2026-08-2x-... and the RFB
// visibility-growth routine's repeated "known, out of scope" flag
// (2026-08-19..22).
export interface ExperiencesMarketplaceStats {
  totalAgents: number;
  activeProducers: number;
  cities: string[];
  totalListings: number;
}

export function getExperiencesMarketplaceStats(): ExperiencesMarketplaceStats {
  const db = getDb(VERTICAL);

  // totalAgents: unfiltered COUNT(*) over ALL experience_providers rows —
  // mirrors marketplaceRegistry.getStats()'s `total` (raw row count,
  // includes rows that aren't publicly visible).
  const totalAgents = (db.prepare("SELECT COUNT(*) AS c FROM experience_providers").get() as { c: number }).c;

  // activeProducers: reuses countGardssalgProviders()'s EXACT gate — the
  // established, tested "is this a real, publicly-visible gårdssalg
  // provider" filter also used by listGardssalgProviders()/the /kategori/
  // gardssalg catalog. Deliberately NOT re-deriving the SQL here.
  const activeProducers = countGardssalgProviders();

  // cities: kommune is the closest analog to RFB's `city` (this table also
  // has poststed/fylke, but kommune is the municipality-level granularity
  // RFB's city stat uses). Scoped to the same visibility gate as
  // activeProducers, same relationship as RFB's own cities-exclude-umbrella
  // filtering.
  const cityRows = db.prepare(
    `SELECT DISTINCT kommune FROM experience_providers
      WHERE kommune IS NOT NULL
        AND ${gardssalgVisibleSql("web")}`
  ).all() as Array<{ kommune: string }>;
  const cities = cityRows.map((r) => r.kommune);

  // totalListings: reuses countPublishedExperiences() (no filter = every
  // PUBLISHED experience across all providers) — a real "bookable listing"
  // count, unlike dental which has no listings concept at all.
  const totalListings = countPublishedExperiences();

  return { totalAgents, activeProducers, cities, totalListings };
}

export type GardssalgProviderRow = {
  id: string;
  navn: string;
  hjemmeside: string | null;
  fylke: string | null;
  kommune: string | null;
  poststed: string | null;
  producer_type: string | null;
  enrichment_state: string | null;
  slug: string | null;
  // Additive (2026-07-03, gårdssalg profile-page slice): geo + address + contact,
  // already columns on experience_providers (see init-experiences.ts) but not
  // previously selected here. Read by the /kategori/gardssalg/produsent/<slug>
  // profile page for its map block + JSON-LD `geo`/`address` + practical info.
  // Most rows have these NULL until enrichment runs — every consumer must be
  // null-safe (same discipline as lat/lon on the `experiences` table).
  adresse: string | null;
  lat: number | null;
  lon: number | null;
  // Additive (2026-07-12, gardssalg-go-live-gate slice 3): tags lat/lon's
  // precision. 'approximate' = experiences-geocode-worker.ts Step D's
  // kommune/fylke-centroid fallback (no street-level address resolved);
  // 'high'/'medium'/'low' = Step A's real address-level Kartverket geocode;
  // null = not geocoded yet. Read by the produsent-profil map block so it
  // never claims exact-address precision it doesn't have.
  geocode_confidence: string | null;
  epost: string | null;
  telefon: string | null;
  // Additive (2026-07-10, gårdssalg multi-page-crawl content-enrichment
  // slice, Fase 1 item 3 of the rike-profiler dev-request): real per-producer
  // "Om produsenten"/"Besøket"/opening-hours copy, filled by
  // POST /admin/gardssalg-content-refresh. NULL until enrichment runs — every
  // consumer (the produsent profile route) must be null-safe and keep
  // rendering its existing honest-omission fallback until then.
  about_text: string | null;
  visit_text: string | null;
  opening_hours_text: string | null;
  // Additive (2026-07-12, gårdssalg RFB-enrichment slice): JSON array of the
  // producer's drink products (["Eplesider",…]). NULL until enrichment fills it.
  products: string | null;
  // Additive (2026-07-12, dev-request 2026-07-12-gardssalg-dark-launch-stop,
  // slice 0): per-provider booking gate — 0/NULL until a future onboarding
  // slice flips a given producer to 1. Read together with the
  // BOOKING_DISPATCH_ENABLED env flag (see isBookingPaused() in
  // services/booking-store.ts) by the booking panel, produsent profile, and
  // category-card "coming soon" notices, and by the booking submission gate
  // in routes/opplevelser.ts + routes/experiences-seo.ts.
  booking_live: number | null;
  // Additive (2026-07-14, dev-request 2026-07-14-booking-flyt-v1, slice 0):
  // hidden-from-catalog flag. 1 = kept out of the public gårdssalg grid + count
  // (listGardssalgProviders()/countGardssalgProviders() filter it) AND, as of
  // the 2026-08-17 P0 consent-bug fix, also out of slug lookup
  // (getGardssalgProviderBySlug() now filters it too — see that function's own
  // doc comment for why: a hidden row must be unreachable via its public
  // produsent-profil page, JSON-LD, and booking flow, not just the grid). 0/NULL
  // = today's behavior (visible). Set by the admin test-provider endpoint (its
  // own row) AND by POST /admin/gardssalg-provider-visibility (the CS
  // "fjern oss" delist lever for real producers) — both flows share this one
  // column/semantics.
  catalog_hidden: number | null;
  // Additive (2026-10-03): 1 only for the admin test provider; lets
  // isBookingPaused() tell it apart from a delisted real producer.
  is_test_provider?: number | null;
  // Additive (2026-07-25, GSC opplevagent indekseringsfiks, sitemap lastmod
  // honesty item): the provider row's own updated_at — a real per-row
  // freshness signal for the /kategori/gardssalg/produsent/<slug> sitemap
  // entry (same "row.updated_at || today" pattern the /opplevelse/<slug>
  // sitemap loop already uses), instead of a blanket "today" on every request.
  updated_at: string | null;
  // Additive (2026-08-03, dev-request 2026-08-03-claim-bekreftet-merke-og-
  // innlogging): the historical "has this provider ever been claimed"
  // timestamp, stamped once (idempotently) by verifyClaimToken()
  // (services/gardssalg-claim.ts) the first time the owner's magic link is
  // used — never cleared by a later revoke/logout. Distinct from the live,
  // revocable isGardssalgProviderClaimed() query: this is what the
  // /kategori/gardssalg/produsent/<slug> route reads to decide the
  // "Bekreftet av eier" badge vs. the "Er dette din bedrift?" claim CTA.
  // NULL = never claimed.
  claimed_at: string | null;
  // Additive (2026-10-24, dev-request 2026-10-22-opplevagent-takksvar-eierlenke-
  // og-bekreftet-av-eier): second, separate basis for the "Bekreftet av eier"
  // badge — the producer confirmed the profile by e-mail from an address the
  // claim flow accepts for them. Never set by verifyClaimToken(); NULL = not
  // confirmed by e-mail. See gardssalgHasOwnerBadge().
  owner_email_confirmed_at: string | null;
  // Additive (2026-08-18, dev-request 2026-08-17-kontaktadresse-feilkilde-og-
  // override, Skive C): the row's raw field_provenance JSON blob. Selected
  // here so the RENDER surfaces (routes/experiences-seo.ts's produsent-profil
  // page + its JSON-LD) can read the contact_email_flagged_review stamp and
  // suppress an email whose domain deviates from the homepage domain until a
  // human resolves it (AC4 — "Hull 1"). Kept as the raw string and never
  // parsed here: every consumer parses defensively through its own
  // fail-closed reader (isGardssalgContactEmailFlaggedForReview /
  // isGardssalgContactEmailOverrideActive, routes/opplevelser.ts). NULL on
  // most rows.
  field_provenance: string | null;
};

// Skive 5 of the self-registration dev-request: adresse, lat, lon and
// geocode_confidence are read through gardssalgPublicAddressColumnSql, so a
// self-registered sole proprietorship whose owner has not confirmed the
// visiting address comes back with them NULL on every public read that uses
// this list (services/gardssalg-enk-address.ts).
const GARDSSALG_PROVIDER_COLUMNS =
  "id, navn, hjemmeside, fylke, kommune, poststed, producer_type, enrichment_state, slug, " +
  `${gardssalgPublicAddressColumnSql("adresse")}, ${gardssalgPublicAddressColumnSql("lat")}, ` +
  `${gardssalgPublicAddressColumnSql("lon")}, ${gardssalgPublicAddressColumnSql("geocode_confidence")}, ` +
  "epost, telefon, about_text, visit_text, opening_hours_text, products, booking_live, catalog_hidden, is_test_provider, updated_at, claimed_at, owner_email_confirmed_at, field_provenance";

/** The public "Bekreftet av eier" badge shows when the profile has been taken
 *  over (claimed_at) OR the owner confirmed it by e-mail
 *  (owner_email_confirmed_at). Only the former is an owner who can log in, so
 *  callers decide the "Ta over profilen" link on claimed_at alone. */
export function gardssalgHasOwnerBadge(
  row: { claimed_at?: string | null; owner_email_confirmed_at?: string | null },
): boolean {
  return row.claimed_at != null || row.owner_email_confirmed_at != null;
}

// `surface`: "web" (category grid, default) or "sitemap" (sitemap.xml producer
// URLs) — both carry the same rule today, see gardssalg-visibility.ts.
export function listGardssalgProviders(
  limit = 100,
  offset = 0,
  filter?: GardssalgProviderTypeFilter,
  surface: GardssalgSurface = "web",
): GardssalgProviderRow[] {
  const db = getDb(VERTICAL);
  // Optional S3 type filter — see countGardssalgProviders()'s doc comment;
  // omitted/empty filter builds the exact pre-S3 SQL string.
  const typeFilter = gardssalgTypeFilterSql(filter);
  const rows = db
    .prepare(
      // catalog_hidden=1 rows (the hidden booking-flyt-v1 test provider) are
      // filtered out of the public grid; they stay bookable only via
      // getGardssalgProviderBySlug() below. Parens around the OR are
      // load-bearing (dev-request 2026-07-14-booking-flyt-v1, slice 0).
      `SELECT ${GARDSSALG_PROVIDER_COLUMNS}
         FROM experience_providers
        WHERE ${gardssalgVisibleSql(surface)}${typeFilter.sql}
        ORDER BY navn
        LIMIT ? OFFSET ?`
    )
    .all(...typeFilter.params, limit, offset) as GardssalgProviderRow[];
  return rows.map((r) => publicProviderRow(r, db));
}

export type GardssalgProviderMapPoint = {
  slug: string;
  navn: string;
  producer_type: string | null;
  fylke: string | null;
  kommune: string | null;
  poststed: string | null;
  lat: number;
  lon: number;
  // 'high' | 'medium' | 'low' = Step A's real address-level Kartverket geocode;
  // 'approximate' = Step D's kommune/fylke-centroid fallback (see
  // GardssalgProviderRow.geocode_confidence's doc comment above and
  // experiences-geocode-worker.ts Steps A/D); 'no_match' rows never reach
  // here (they never get a lat/lon at all, so the coordinate predicate below
  // excludes them). Returned VERBATIM — the caller decides address-vs-
  // approximate marker styling from it, never a fabricated precision.
  geocode_confidence: string | null;
};

/**
 * Gårdssalg producers (drink producers; see listGardssalgProviders()'s doc
 * comment for why this queries experience_providers, not experiences) that
 * have a real geocode — feeds the /kategori/gardssalg map (dev-request
 * 2026-07-19-opplevagent-kart-fylke-gardssalg, arbeidspunkt 4). Reuses the
 * EXACT SAME "which providers count" gate as listGardssalgProviders()/
 * countGardssalgProviders() (producer_type set OR rfb-seed; catalog_hidden=1
 * rows — the hidden booking-flyt-v1 test provider — excluded; parens around
 * the OR are load-bearing, see those functions' comments) and appends two
 * predicates on top, same discipline as listPublishedExperienceMapPoints()
 * appending its coords predicate on top of browseWhere():
 *   - lat IS NOT NULL AND lon IS NOT NULL — so the marker count for
 *     /kategori/gardssalg is always <= listGardssalgProviders()'s card count
 *     for the SAME gate, never a divergent definition of "visible provider".
 *   - slug IS NOT NULL AND slug != '' — a marker with no produsent-profil
 *     page to link to isn't useful on a click-through map; every visible
 *     provider normally gets one via backfillProviderSlugs(), so this rarely
 *     excludes rows in practice.
 * geocode_confidence is NOT constrained here (unlike geo_precision on the
 * experiences map point, which IS NOT NULL there) — this table's Step A/Step
 * D writes always pair a non-null lat/lon with a non-null geocode_confidence
 * in practice, but nothing here depends on that; the type keeps it nullable
 * so a caller must handle "no confidence tag" defensively rather than assume
 * exact precision.
 */
export function listGardssalgProviderMapPoints(filter?: GardssalgProviderTypeFilter): GardssalgProviderMapPoint[] {
  const db = getDb(VERTICAL);
  // Optional S3 type filter — see countGardssalgProviders()'s doc comment;
  // omitted/empty filter builds the exact pre-S3 SQL string. Appended AFTER
  // the coordinate/slug predicates so the filtered marker set stays a strict
  // subset of the unfiltered one, in lockstep with the filtered card grid.
  const typeFilter = gardssalgTypeFilterSql(filter);
  return db
    .prepare(
      `SELECT slug, navn, producer_type, fylke, kommune, poststed, lat, lon, geocode_confidence
         FROM experience_providers
        WHERE ${gardssalgVisibleSql("map")}
          AND lat IS NOT NULL AND lon IS NOT NULL
          AND NOT ${gardssalgEnkAddressHiddenSql()}
          ${NORWAY_BBOX_SQL("lat", "lon")}
          AND slug IS NOT NULL AND slug != ''${typeFilter.sql}
        ORDER BY navn`
    )
    .all(...typeFilter.params) as GardssalgProviderMapPoint[];
}

/** Look up a single gårdssalg provider (drink producer) by slug — for the
 *  /kategori/gardssalg/book/<slug> reservation flow and the
 *  /kategori/gardssalg/produsent/<slug> profile page. Mirrors the WHERE clause
 *  from listGardssalgProviders()/countGardssalgProviders() (producer_type set
 *  OR rfb-seed), NOT the experiences-join publish gate used by
 *  getPublishedProviderBySlug() — gårdssalg producers have zero rows in the
 *  experiences table (their product is a gårdsbesøk booking, not a listed
 *  "experience"), so the join-based gate always 404'd them. That mismatch was
 *  the root cause of the live "Book besøk" 404 bug (2026-07-02).
 *
 *  catalog_hidden=1 rows are excluded here too (fixed 2026-08-17, P0 consent
 *  bug: a real producer asked to be delisted via
 *  POST /admin/gardssalg-provider-visibility, was flagged catalog_hidden=1,
 *  and was told "done" — but this function used to deliberately NOT filter
 *  on catalog_hidden, so their public produsent-profil page, its JSON-LD
 *  LocalBusiness structured data, and the booking flow all stayed fully live
 *  at their old URL. "Hidden" must mean actually hidden on EVERY public
 *  surface, no exceptions — this is now that surface's single enforcement
 *  point, shared by all 4 call sites in routes/experiences-seo.ts (profile
 *  page, its JSON-LD, the booking panel, and the booking POST/confirm
 *  redirects), so they 404 in lockstep, same discipline as
 *  listGardssalgProviders()/countGardssalgProviders()/
 *  searchGardssalgProviders(). Same load-bearing parens as those functions'
 *  WHERE clauses (see their comments): without them the trailing AND binds
 *  tighter than the OR and changes the set.
 *
 *  Known, accepted side effect: this also removes the admin-key-gated
 *  POST /admin/gardssalg/test-provider mechanism's ability to exercise the
 *  real public booking flow end-to-end via its public slug URL (that test
 *  row is itself catalog_hidden=1 — see that route's own comment for where
 *  this is called out). No bypass/flag was added to preserve that — a
 *  reachable-while-hidden exception is exactly the hole this fix closes. */
export function getGardssalgProviderBySlug(slug: string): GardssalgProviderRow | null {
  if (!slug) return null;
  const db = getDb(VERTICAL);
  const row = db
    .prepare(
      `SELECT ${GARDSSALG_PROVIDER_COLUMNS}
         FROM experience_providers
        WHERE slug = @slug
          AND ${gardssalgVisibleSql("web")}`
    )
    .get({ slug }) as GardssalgProviderRow | undefined;
  return row ? publicProviderRow(row, db) : null;
}

// ─── Gårdssalg search (MCP discoverability, dev-request 2026-07-20-
// gardssalg-mcp-discoverability) ───────────────────────────────────────────
// Gårdssalg producers had ZERO presence in the agent-facing MCP surface —
// discover_experiences/get_experience only ever cover the `experiences`
// table, and gårdssalg producers have zero rows there (see
// getGardssalgProviderBySlug's doc comment above). searchGardssalgProviders()
// backs the new discover_gardssalg MCP tool (src/routes/experiences-mcp.ts).
//
// Reuses the EXACT SAME base WHERE clause as listGardssalgProviders()/
// countGardssalgProviders() — load-bearing: a catalog_hidden=1 row (the
// hidden booking-flyt-v1 test provider) must NEVER be returned here under
// any filter combination, same as the public grid/count.
//
// producer_type is an exact-match filter. fylke/kommune match the same way
// discoverExperiences() does: fylke through fylkeEquivalents() (see that
// function's doc comment in norway-fylke.ts) and kommune case-insensitively.
// gårdssalg providers were all seeded/enriched post-reform, so the column has
// no spelling variance; the bridge is for the caller's spelling ("vestland",
// "Hordaland").
//
// near-me (lat/lng[+radius_km]) mirrors discoverExperiences()'s own pattern:
// a coarse bounding-box pre-filter in SQL, then the exact haversine cut +
// ascending-distance sort in JS. This table's geo columns are lat/lon (NOT
// loc_lat/loc_lon like the `experiences` table) — only rows with BOTH
// non-null are ever considered when an origin is given; a row with no
// geocode at all is excluded outright, never assigned a fabricated distance.
export type GardssalgSearchFilter = {
  fylke?: string;
  kommune?: string;
  // Fase 5a/5b (dev-request 2026-07-25-reisesok…): a string[] lets a caller
  // (discover_gardssalg, resolving a canonical drink-taxonomy.ts subcategory
  // like "mjød") match every known DB spelling of one drink type at once —
  // e.g. producer_type is stored as EITHER 'mjøderi' or 'mjoderi' in
  // experience_providers, and an exact-string filter on just "mjød" (the
  // spec's own canonical spelling) would otherwise match zero rows.
  producer_type?: string | string[];
  booking_live?: boolean;
  lat?: number;
  lng?: number;
  radius_km?: number;
  // dev-request 2026-09-16-opplevagent-en-setning-booking-via-ai: free-text
  // name/place query («Fjordgard», «Egge gård», «bryggeri Bergen»). Every
  // whitespace-separated term (max 8) must match navn, slug, poststed or
  // kommune (case-insensitive LIKE) — or, with searchGardssalgProviders'
  // expandDrinkWords, a drink word may match the producer's own kind.
  // Results are ranked exact-name match → name-prefix match → everything
  // else (then navn), so a one-shot booking
  // request that names a producer resolves to the obvious row first. This is
  // what lets an AI assistant go from «book et møte hos X» straight to X
  // without paging through a fylke — before this, discover_gardssalg had no
  // way to look a producer up by name at all.
  q?: string;
  // ADMIN-ONLY (2026-09-17, follow-up to the dev-request above): when true,
  // catalog_hidden=1 rows are NOT excluded. The single caller is the
  // admin-key-gated POST /api/opplevelser/admin/booking-test-send, whose
  // whole purpose is to hit the hidden, email-pinned test producer by name.
  // Every public surface (discover_gardssalg, REST /discover, A2A,
  // book_gardssalg, POST /book) leaves this unset and keeps the exclusion —
  // opplevelser-gardssalg-one-shot-booking.test.ts pins that.
  include_hidden?: boolean;
};

// Tokenise a free-text gårdssalg query the same way
// searchGardssalgProvidersByQuery() below does (whitespace split, ≤8 terms,
// lower-cased). Exported for the booking-resolution service + tests.
export function gardssalgQueryTerms(q: string | null | undefined): string[] {
  return String(q ?? "")
    .trim()
    .split(/\s+/)
    .map((t) => t.toLowerCase())
    .filter((t) => t.length > 0)
    .slice(0, 8);
}

// One already-lower-cased query term -> a SQLite LIKE pattern body (no
// surrounding %): LIKE metacharacters escaped with `\`, every non-ASCII
// character replaced by `_` (see searchGardssalgProviders()'s q comment).
export function gardssalgLikePattern(term: string): string {
  let out = "";
  for (const ch of term) {
    if (ch === "%" || ch === "_" || ch === "\\") out += "\\" + ch;
    else if (ch.charCodeAt(0) > 0x7f) out += "_";
    else out += ch;
  }
  return out;
}

// Precision match + rank for the q filter (JS side, Unicode-aware). Returns
// null when the row does not actually contain every term; otherwise a rank
// (0 = exact whole-name match, 1 = name starts with the query, 2 = other).
// `termProducerTypes[i]`, when set, are producer_type values that also meet
// qTerms[i] (searchGardssalgProviders' expandDrinkWords); the rank stays the
// name rank either way.
export function gardssalgQueryRank(
  row: { navn: string; slug: string | null; poststed: string | null; kommune: string | null; producer_type?: string | null },
  qTerms: string[],
  termProducerTypes: ReadonlyArray<readonly string[] | null> = [],
): number | null {
  if (qTerms.length === 0) return 2;
  const navn = (row.navn ?? "").toLocaleLowerCase("nb-NO");
  const hay = [navn, row.slug ?? "", row.poststed ?? "", row.kommune ?? ""]
    .map((v) => String(v).toLocaleLowerCase("nb-NO"));
  for (const [i, t] of qTerms.entries()) {
    if (hay.some((h) => h.includes(t))) continue;
    if (row.producer_type && termProducerTypes[i]?.includes(row.producer_type)) continue;
    return null;
  }
  const whole = qTerms.join(" ");
  if (navn === whole) return 0;
  if (navn.startsWith(whole)) return 1;
  return 2;
}

/**
 * `opts.expandDrinkWords` (discover_gardssalg only — dev-request
 * 2026-10-17-integrasjonstest-oppfolging, AI-5): a q word that names a drink
 * kind ("cider", "sider", "øl") is also met by a producer of that kind, i.e.
 * producer_type in drinkWordProducerTypes(word) — the same spellings
 * `producer_type: "cideri"` expands to — not only by the word in the name or
 * place. That only adds rows, and the rank is still the name rank, so a
 * producer named in the query still comes first. The booking resolver
 * (gardssalg-booking-resolve.ts) leaves it off: it resolves one NAME and
 * must never be widened into a guess.
 */
export function searchGardssalgProviders(
  filter: GardssalgSearchFilter = {},
  limit = 20,
  // `surface`: which AI/API door is asking ("mcp" | "a2a" | "rest", default
  // "rest") — all three carry the same rule today, see gardssalg-visibility.ts.
  opts: { expandDrinkWords?: boolean; surface?: GardssalgSurface } = {},
): Array<GardssalgProviderRow & { distance_km?: number }> {
  const db = getDb(VERTICAL);

  // Same base gate as listGardssalgProviders()/countGardssalgProviders() —
  // parens are load-bearing (see those functions' comments). catalog_hidden=1
  // rows must never surface here, regardless of what else is filtered.
  // See GardssalgSearchFilter.include_hidden — only the admin test-send route
  // ever sets it; the public default keeps hidden rows out unconditionally.
  // A merged-away duplicate (merged_into set) is never public, include_hidden
  // or not (dev-request 2026-10-22-opplevagent-mine-valg-gardssalg, G1 pt 8).
  const where: string[] = [
    gardssalgVisibleSql(opts.surface ?? "rest", { includeHidden: filter.include_hidden === true }),
  ];
  const params: Record<string, unknown> = {};

  // Re-review 2026-10-03: fylke now goes through the same fylkeEquivalents()
  // bridge as discoverExperiences() and kommune through the same
  // case-insensitive match. The column itself has no spelling variance (see
  // the note above), but callers do: "vestland", "Hordaland" and "tromsø"
  // all matched zero rows with a plain equality.
  if (filter.fylke) {
    const { sql, params: fylkeParams } = buildFylkeInClause(filter.fylke, "fylke");
    where.push(sql);
    Object.assign(params, fylkeParams);
  }
  if (filter.kommune) {
    const { sql, params: kommuneParams } = buildKommuneEqClause(filter.kommune, "kommune");
    where.push(sql);
    Object.assign(params, kommuneParams);
  }
  if (filter.producer_type) {
    if (Array.isArray(filter.producer_type)) {
      if (filter.producer_type.length > 0) {
        const placeholders = filter.producer_type.map((_, i) => `@producer_type_${i}`);
        where.push(`producer_type IN (${placeholders.join(",")})`);
        filter.producer_type.forEach((v, i) => { params[`producer_type_${i}`] = v; });
      }
    } else {
      where.push("producer_type = @producer_type");
      params.producer_type = filter.producer_type;
    }
  }
  // Only the "show me the live ones" case is a real filter; omitted/false
  // means no filter on this column (not "show me the paused ones").
  if (filter.booking_live === true) { where.push("booking_live = 1"); }

  // Free-text name/place query (see GardssalgSearchFilter.q). Two stages:
  //   1. SQL prefilter — every term must LIKE-match navn/slug/poststed/
  //      kommune. SQLite's lower()/LIKE only case-fold ASCII, so a term
  //      containing æ/ø/å (or any non-ASCII letter) has that character
  //      replaced by the single-character wildcard `_` — «Ægir» and «ægir»
  //      then both match the stored "Ægir Bryggeri". The `%`/`_`/`\`
  //      wildcards in the user's own text are escaped first so a query can
  //      never widen itself into a match-everything pattern.
  //   2. JS precision pass (below, after the query) — toLocaleLowerCase()
  //      includes() on the same four fields removes the rare wildcard over-
  //      match, then ranks exact whole-name match → name-prefix → rest.
  // A whitespace-only q is a no-op (no filter), exactly like an omitted one.
  // With opts.expandDrinkWords, a drink word's term also accepts the
  // producer_type spellings of its kind (see this function's doc comment).
  const qTerms = gardssalgQueryTerms(filter.q);
  const termProducerTypes = opts.expandDrinkWords ? qTerms.map((t) => drinkWordProducerTypes(t)) : [];
  if (qTerms.length > 0) {
    qTerms.forEach((t, i) => {
      const key = `q${i}`;
      params[key] = `%${gardssalgLikePattern(t)}%`;
      const typeKeys = (termProducerTypes[i] ?? []).map((v, j) => {
        params[`${key}_type${j}`] = v;
        return `@${key}_type${j}`;
      });
      where.push(
        `(lower(navn) LIKE @${key} ESCAPE '\\' OR lower(COALESCE(slug,'')) LIKE @${key} ESCAPE '\\'` +
        ` OR lower(COALESCE(poststed,'')) LIKE @${key} ESCAPE '\\' OR lower(COALESCE(kommune,'')) LIKE @${key} ESCAPE '\\'` +
        (typeKeys.length > 0 ? ` OR producer_type IN (${typeKeys.join(", ")})` : "") + ")",
      );
    });
  }

  const hasGeo = typeof filter.lat === "number" && typeof filter.lng === "number";
  const originLat = filter.lat;
  const originLng = filter.lng;
  if (hasGeo && typeof originLat === "number" && typeof originLng === "number") {
    // Never fabricate a distance: a row with no lat/lon at all is excluded
    // outright rather than surfaced without a distance_km.
    where.push("lat IS NOT NULL AND lon IS NOT NULL");
    // Skive 5: a self-registered ENK row whose visiting address is not
    // confirmed has no public position, so it is never in a near-me result
    // (a distance from a known origin would give the position away).
    where.push(`NOT ${gardssalgEnkAddressHiddenSql()}`);
    if (typeof filter.radius_km === "number") {
      // Bounding-box pre-filter (cheap, SQL-level) — mirrors
      // discoverExperiences()'s own pattern: a coarse degrees-based box
      // first, then the exact haversine cut (+ real distance_km) is
      // computed in JS on the (small) surviving set below.
      const latDelta = filter.radius_km / 111.0; // ~111km per degree latitude
      const lngDelta = filter.radius_km / (111.0 * Math.cos((originLat * Math.PI) / 180));
      where.push("lat BETWEEN @geoLatMin AND @geoLatMax AND lon BETWEEN @geoLngMin AND @geoLngMax");
      params.geoLatMin = originLat - latDelta;
      params.geoLatMax = originLat + latDelta;
      params.geoLngMin = originLng - lngDelta;
      params.geoLngMax = originLng + lngDelta;
    }
  }

  // Mirrors DiscoverExperiencesInputSchema's limit convention (experiences-
  // mcp.ts): default 20, clamped to [1,50].
  const clampedLimit = Math.max(1, Math.min(50, limit ?? 20));

  // When a geo origin is given, the true top-N-by-distance can't be decided
  // in SQL (no haversine there), so the SQL LIMIT is widened to a generous
  // candidate cap and the real cut to `clampedLimit` happens after the exact
  // distance is computed + sorted in JS below — mirrors discoverExperiences().
  // The same widening applies to a q query (its precision pass + ranking is
  // JS-side too — see the q comment above).
  const GEO_CANDIDATE_CAP = 2000;
  params.limit = hasGeo || qTerms.length > 0 ? GEO_CANDIDATE_CAP : clampedLimit;

  let rows = db
    .prepare(
      `SELECT ${GARDSSALG_PROVIDER_COLUMNS}
         FROM experience_providers
        WHERE ${where.join(" AND ")}
        ORDER BY navn
        LIMIT @limit`
    )
    .all(params) as GardssalgProviderRow[];
  rows = rows.map((r) => publicProviderRow(r, db));

  if (qTerms.length > 0) {
    // Precision pass + rank (stable: ties keep the SQL navn order).
    const ranked = rows
      .map((r, i) => ({ r, i, rank: gardssalgQueryRank(r, qTerms, termProducerTypes) }))
      .filter((x): x is { r: GardssalgProviderRow; i: number; rank: number } => x.rank !== null)
      .sort((a, b) => a.rank - b.rank || a.i - b.i);
    rows = ranked.map((x) => x.r);
    if (!hasGeo) rows = rows.slice(0, clampedLimit);
  }

  if (!hasGeo || typeof originLat !== "number" || typeof originLng !== "number") {
    return rows;
  }

  // Exact haversine distance + radius cut + ascending-distance sort. The
  // WHERE clause above already guarantees lat/lon are non-null for every row
  // reaching here, so distance_km is always a real number (never fabricated
  // for a non-geocoded row).
  let withDistance: Array<GardssalgProviderRow & { distance_km: number }> = rows.map((r) => ({
    ...r,
    distance_km: Math.round(haversineDistanceKm(originLat, originLng, r.lat as number, r.lon as number) * 10) / 10,
  }));
  if (typeof filter.radius_km === "number") {
    const radiusKm = filter.radius_km;
    withDistance = withDistance.filter((r) => r.distance_km <= radiusKm);
  }
  withDistance.sort((a, b) => a.distance_km - b.distance_km);
  return withDistance.slice(0, clampedLimit);
}

// ─── Gårdssalg free-text search for /sok (dev-request 2026-08-01-gardssalg-
//     profilkomplett-og-soekbar-foer-outreach, Steg 1) ─────────────────────
//
// Measured production bug: /sok's free-text search only ever queried
// `experiences` (via searchPublishedExperiences() above) — gårdssalg
// producers live in `experience_providers` (see listGardssalgProviders()'s
// doc comment for why), so they had ZERO presence in search. 12 of 13
// outreach-candidate producers returned "Ingen treff" on their own name.
//
// Distinct from searchGardssalgProviders(filter, limit) above: that one is
// the STRUCTURED filter (fylke/kommune/producer_type/geo) backing the REST
// /api/opplevelser/discover?category=gardssalg_smaking endpoint (via
// routes/opplevelser.ts) and the discover_gardssalg MCP tool — no free-text
// query param. This one is free-text-only, for the /sok HTML page's search
// box, and deliberately does not touch that REST endpoint (out of scope for
// this slice — see the dev-request).
//
// Reuses the EXACT SAME "is this a gårdssalg producer" gate as
// listGardssalgProviders()/searchGardssalgProviders() (producer_type set OR
// rfb-seed; catalog_hidden=1 rows excluded — parens around the OR are
// load-bearing, see those functions' comments) so a hidden producer can
// never leak into public search, same discipline as everywhere else this
// gate is used.
//
// Matching reuses the SAME tokenised-AND / lower()/LIKE / expandSearchTerm()
// Norwegian-synonym pattern as searchPublishedExperiences() above (rather
// than inventing a second matching approach), so æøå and multi-word queries
// behave consistently across both search surfaces — matched against
// navn/poststed/kommune/fylke/products (products is a JSON-array-of-strings
// text column; a plain substring LIKE still finds a product name inside it).
//
// Also requires a real slug (same discipline as listGardssalgProviderMapPoints():
// a result with no /kategori/gardssalg/produsent/<slug> page to link to isn't
// useful on a search results page) — every visible producer normally has one
// via backfillProviderSlugs(), so this rarely excludes rows in practice.
export type GardssalgSearchByQueryRow = {
  id: string;
  navn: string;
  // Never null on a returned row — see the query's slug predicate below.
  slug: string;
  fylke: string | null;
  kommune: string | null;
  poststed: string | null;
  producer_type: string | null;
};

export function searchGardssalgProvidersByQuery(query: string, limit = 30): GardssalgSearchByQueryRow[] {
  const q = String(query || "").trim();
  if (!q) return [];
  // Same tokenisation cap (8 terms) as searchPublishedExperiences() — an
  // absurdly long query degrades gracefully rather than building an
  // unbounded WHERE clause.
  const terms = q.split(/\s+/).filter((t) => t.length > 0).slice(0, 8);
  if (terms.length === 0) return [];
  const db = getDb(VERTICAL);
  const params: Record<string, unknown> = { limit: Math.max(1, Math.min(100, limit)), withheld: JSON.stringify(withheldProviderIds(terms, db)) };
  const termClauses = terms.map((t, i) => {
    // Expand Norwegian term into [original, ...english_synonyms] — same
    // helper searchPublishedExperiences() uses, kept consistent rather than
    // reimplemented (SEARCH_SYNONYMS is activity-word-shaped, not producer-
    // name-shaped, so it mostly no-ops here, but a shared helper means the
    // two search surfaces never silently diverge in behavior).
    const expanded = expandSearchTerm(t);
    const fieldClauses = expanded.flatMap((et, ei) => {
      const key = `t${i}_${ei}`;
      params[key] = `%${et.toLowerCase()}%`;
      return [
        `lower(navn) LIKE @${key}`,
        `lower(COALESCE(poststed,'')) LIKE @${key}`,
        `lower(COALESCE(kommune,'')) LIKE @${key}`,
        `lower(COALESCE(fylke,'')) LIKE @${key}`,
        `lower(COALESCE(products,'')) LIKE @${key}`,
      ];
    });
    return `(${fieldClauses.join(" OR ")})`;
  });
  const rows = db
    .prepare(
      `SELECT id, navn, slug, fylke, kommune, poststed, producer_type
         FROM experience_providers
        WHERE ${gardssalgVisibleSql("search")}
          AND slug IS NOT NULL AND slug != ''
          AND ${termClauses.join(" AND ")}
          AND id NOT IN (SELECT value FROM json_each(@withheld))
        ORDER BY navn
        LIMIT @limit`
    )
    .all(params) as GardssalgSearchByQueryRow[];
  return rows;
}

// ─── Gårdssalg content-refresh (dev-request 2026-07-03-gardssalg-rike-
//     profiler-bilder-agentbooking, Fase 1 item 3, 2026-07-10) ──────────────
//
// The multi-page-crawl twin of selectProvidersForContentRefresh() /
// getProviderContentTarget() / applyExperienceContent() above, but writing
// directly onto experience_providers (about_text/visit_text/
// opening_hours_text) instead of the experiences table — gårdssalg producers
// have zero rows in `experiences` (their product is a gårdsbesøk booking, not
// a listed "experience"; see getGardssalgProviderBySlug's doc comment above).
// Reuses markProviderContentAttempted() as-is for attempt tracking (same
// last_content_attempt_at column, same "cycle to the back of the queue on any
// outcome" discipline). LOCK convention mirrors the experiences table exactly
// (see isExperienceContentLocked above): content_source 'manual'/'claim' is
// human/owner-authored and NEVER auto-overwritten by this crawl.

export type GardssalgContentRefreshTarget = {
  id: string;
  navn: string;
  hjemmeside: string;
  content_source: string | null;
  about_text: string | null;
  visit_text: string | null;
  opening_hours_text: string | null;
  // dev-request 2026-07-18-gardssalg-profilkvalitet-foer-outreach, slice 5c —
  // raw JSON-array-of-strings column (see init-experiences.ts), read here so
  // the content-refresh route can gate the products-extraction path on
  // gardssalgProductsEligible() without a second query.
  products: string | null;
  // dev-request 2026-08-01-gardssalg-profilkomplett-og-soekbar-foer-outreach,
  // Steg 3 follow-up — raw field_provenance JSON (same defensive-parse
  // pattern as every other field_provenance read in this file, e.g.
  // applyGardssalgWebsiteVerification in gardssalg-website-verification.ts),
  // read here so the content-refresh route can gate its fetch on
  // field_provenance.hjemmeside_verification.verified === true (PR #448's
  // website-verification sweep) without a second query.
  field_provenance: string | null;
};

/**
 * Auto-select gårdssalg providers eligible for a content-refresh: gårdssalg
 * providers (producer_type set OR rfb-seed) WITH a website, not fully locked
 * (content_source != 'manual' — sub-slice 3i: 'claim' rows ARE now included
 * here, since locking is gated per-field downstream in
 * applyGardssalgProviderContent via isGardssalgFieldOwnerLocked, not by
 * excluding the whole row at select time), and THIN on at least one of
 * about_text/visit_text/opening_hours_text. Ordered oldest-attempted first
 * (last_content_attempt_at NULLs first, same discipline as
 * selectProvidersForContentRefresh — see that function's doc comment for why
 * last_content_attempt_at rather than a success-only timestamp drives
 * ordering). Hard-capped at 48 — there are only 48 gårdssalg providers total.
 * Also excludes rows resting under the no-yield backoff (dev-request
 * 2026-09-08-drikke-no-yield-backoff, Del B — see
 * gardssalgNoYieldBackoffExclusionSql's doc comment).
 */
export function selectGardssalgProvidersForContentRefresh(limit = 25): GardssalgContentRefreshTarget[] {
  const db = getDb(VERTICAL);
  const cap = Math.max(1, Math.min(48, limit));
  return db
    .prepare(
      `SELECT id, navn, TRIM(hjemmeside) AS hjemmeside, content_source,
              about_text, visit_text, opening_hours_text, products, field_provenance
         FROM experience_providers
        WHERE (producer_type IS NOT NULL OR rfb_seed_source = 'rfb-seed')
          AND (producer_type IS NULL OR producer_type != 'test-gardssalg')
          AND hjemmeside IS NOT NULL AND TRIM(hjemmeside) != ''
          AND (content_source IS NULL OR content_source != 'manual')
          AND (
                about_text IS NULL OR TRIM(about_text) = ''
             OR visit_text IS NULL OR TRIM(visit_text) = ''
             OR opening_hours_text IS NULL OR TRIM(opening_hours_text) = ''
             OR products IS NULL OR TRIM(products) = '' OR TRIM(products) = '[]'
              )
          ${providerParkingExclusionSql()}
          ${gardssalgNoYieldBackoffExclusionSql()}
        ORDER BY (last_content_attempt_at IS NOT NULL), last_content_attempt_at ASC, created_at ASC
        LIMIT ?`
    )
    .all(cap) as GardssalgContentRefreshTarget[];
}

/**
 * Drink-cohort auto-select for POST /admin/gardssalg-content-refresh's
 * `cohort: "drink"` mode (A2A experiences-enrichment Step 4b-i, dev-request
 * 2026-08-19-kursjustering-drikkefunnel-llm-og-supply Grep 1).
 *
 * WHY THIS EXISTS: the routine used to build the drink queue client-side —
 * GET /admin/gardssalg-verified-drinkproducer-cohort (the FULL verified
 * cohort, ~138 rows, insertion order, no thin-filter, no attempt-ordering)
 * and then `head -8` of that list per call. Because that list is stable
 * across runs and the first rows were long since fully enriched, every run
 * re-tried the same already-complete handful, saw `agents_enriched: 0`
 * twice, and stopped — while thin drink rows further down the list were
 * never reached (measured 2026-08-19 → 2026-09-06: 10+ consecutive runs of
 * "0 beriket etter 2 kall" against a 126–138-row cohort).
 *
 * This selection is the SAME eligibility clause as
 * selectGardssalgProvidersForContentRefresh above (gårdssalg row with a
 * website, not row-locked 'manual', THIN on at least one content field, not
 * parked), narrowed to `producer_type IN drinkTypes` and ordered by the SAME
 * oldest-attempted-first cadence — so the caller gets the next thin drink
 * rows the attempt-stamp discipline says are due, not the head of a static
 * list. The hjemmeside-verification gate (isHjemmesideVerified, a JS-side
 * fail-closed parse in routes/opplevelser.ts) is applied by the ROUTE on
 * these rows, exactly as the cohort endpoint does, so the two never
 * disagree on what "verified" means; `cap` is therefore the pre-filter
 * fetch size, not the caller's batch limit (the route slices to `limit`
 * after filtering).
 *
 * drinkTypes is parameter-bound (never interpolated); an empty list returns
 * [] rather than a degenerate `IN ()` clause. Excludes 'test-gardssalg' by
 * construction (not a drink type).
 *
 * Also excludes rows resting under the no-yield backoff (dev-request
 * 2026-09-08-drikke-no-yield-backoff, Del B), same as
 * selectGardssalgProvidersForContentRefresh — UNLESS `opts.applyNoYieldBackoff`
 * is explicitly `false`, which the route uses to compute the FULL
 * thin+verified drink count (backoff-resting rows included) for
 * `cohort_resting_total` alongside this function's normal (backoff-applied)
 * call for `cohort_eligible_total`. GARDSSALG_NO_YIELD_BACKOFF_DISABLED=true
 * still wins over `opts.applyNoYieldBackoff` either way — see
 * gardssalgNoYieldBackoffExclusionSql's own doc comment.
 */
export function selectDrinkProducersForContentRefresh(
  drinkTypes: readonly string[],
  cap = 500,
  opts?: { applyNoYieldBackoff?: boolean }
): GardssalgContentRefreshTarget[] {
  if (drinkTypes.length === 0) return [];
  const db = getDb(VERTICAL);
  const safeCap = Math.max(1, Math.min(2000, Math.floor(cap)));
  const placeholders = drinkTypes.map(() => "?").join(", ");
  const applyBackoff = opts?.applyNoYieldBackoff !== false;
  return db
    .prepare(
      `SELECT id, navn, TRIM(hjemmeside) AS hjemmeside, content_source,
              about_text, visit_text, opening_hours_text, products, field_provenance
         FROM experience_providers
        WHERE producer_type IN (${placeholders})
          AND hjemmeside IS NOT NULL AND TRIM(hjemmeside) != ''
          AND (content_source IS NULL OR content_source != 'manual')
          AND (
                about_text IS NULL OR TRIM(about_text) = ''
             OR visit_text IS NULL OR TRIM(visit_text) = ''
             OR opening_hours_text IS NULL OR TRIM(opening_hours_text) = ''
             OR products IS NULL OR TRIM(products) = '' OR TRIM(products) = '[]'
              )
          ${providerParkingExclusionSql()}
          ${applyBackoff ? gardssalgNoYieldBackoffExclusionSql() : ""}
        ORDER BY (last_content_attempt_at IS NOT NULL), last_content_attempt_at ASC, created_at ASC
        LIMIT ?`
    )
    .all(...drinkTypes, safeCap) as GardssalgContentRefreshTarget[];
}

/**
 * Resolve an explicit providerId for the gårdssalg content-refresh's
 * `providerIds` override. Scoped to the gårdssalg WHERE clause (producer_type
 * set OR rfb-seed) — NOT the thin/lock filters above, so an admin can force a
 * refresh of a provider that isn't currently "eligible" by the auto-select
 * query (mirrors getProviderContentTarget's override semantics). Returns null
 * when the provider doesn't exist, isn't a gårdssalg provider, or has no
 * usable website.
 */
export function getGardssalgProviderContentTarget(providerId: string): GardssalgContentRefreshTarget | null {
  const db = getDb(VERTICAL);
  const row = db
    .prepare(
      `SELECT id, navn, TRIM(hjemmeside) AS hjemmeside, content_source,
              about_text, visit_text, opening_hours_text, products, field_provenance
         FROM experience_providers
        WHERE id = ?
          AND (producer_type IS NOT NULL OR rfb_seed_source = 'rfb-seed')`
    )
    .get(providerId) as GardssalgContentRefreshTarget | undefined;
  if (!row || !row.hjemmeside || row.hjemmeside.trim().length === 0) return null;
  return row;
}

// ─── Gårdssalg content QUALITY-UPDATE selection (dev-request 2026-08-17-
// forsyningskjede-samarbeid-og-kvalitetsoppdatering, Skive 3 — "erstatter
// fill-only") ────────────────────────────────────────────────────────────
//
// selectGardssalgProvidersForContentRefresh above only ever selects rows
// THIN on a field (fill-only's own scope). Skive 3 policy-changes the
// pipeline to also be able to REPLACE a measurably-defective or measurably-
// thinner NON-BLANK value — see services/gardssalg-quality-update.ts for the
// classifier/margin/anti-churn policy this selection feeds. This is the
// counterpart selection: candidates with a website, not row-locked, and with
// AT LEAST ONE of about_text/visit_text/opening_hours_text already NON-blank
// (a row where all three are blank has nothing for this lever to do — that's
// entirely fill-only's job, unchanged).
export type GardssalgQualityUpdateTarget = {
  id: string;
  navn: string;
  hjemmeside: string;
  content_source: string | null;
  producer_type: string | null;
  about_text: string | null;
  visit_text: string | null;
  opening_hours_text: string | null;
  field_provenance: string | null;
};

/**
 * Auto-select candidates for POST /admin/gardssalg-content-quality-update.
 * Same exclusions as selectGardssalgProvidersForContentRefresh (gårdssalg
 * WITH a website, real producers only — 'test-gardssalg' excluded, same as
 * every other admin sweep in this file — not catalog_hidden, not row-locked
 * 'manual'; 'claim' rows ARE included here, since the per-field owner-lock
 * decision happens downstream via isGardssalgFieldOwnerLocked, never by
 * excluding the whole row at select time) and the SAME
 * providerParkingExclusionSql() 3-strikes exclusion. Ordered oldest-attempted
 * first via the SAME last_content_attempt_at/homepage_fetch_attempts cadence
 * counters selectGardssalgProvidersForContentRefresh uses — this lever is a
 * different admin route, but it fetches the SAME homepages and should not
 * re-hammer a site another gårdssalg fetcher already tried recently.
 */
export function selectGardssalgProvidersForQualityUpdate(limit = 25): GardssalgQualityUpdateTarget[] {
  const db = getDb(VERTICAL);
  const cap = Math.max(1, Math.min(200, limit));
  return db
    .prepare(
      `SELECT id, navn, TRIM(hjemmeside) AS hjemmeside, content_source, producer_type,
              about_text, visit_text, opening_hours_text, field_provenance
         FROM experience_providers
        WHERE (producer_type IS NOT NULL OR rfb_seed_source = 'rfb-seed')
          AND (producer_type IS NULL OR producer_type != 'test-gardssalg')
          AND hjemmeside IS NOT NULL AND TRIM(hjemmeside) != ''
          AND (catalog_hidden IS NULL OR catalog_hidden != 1)
          AND (content_source IS NULL OR content_source != 'manual')
          AND (
                (about_text IS NOT NULL AND TRIM(about_text) != '')
             OR (visit_text IS NOT NULL AND TRIM(visit_text) != '')
             OR (opening_hours_text IS NOT NULL AND TRIM(opening_hours_text) != '')
              )
          ${providerParkingExclusionSql()}
        ORDER BY (last_content_attempt_at IS NOT NULL), last_content_attempt_at ASC, created_at ASC
        LIMIT ?`
    )
    .all(cap) as GardssalgQualityUpdateTarget[];
}

/**
 * Resolve an explicit providerId for the quality-update route's
 * `providerIds` override — mirrors getGardssalgProviderContentTarget's own
 * override semantics exactly (bypasses the thin/blank + lock filters above,
 * so an admin can force-run a SPECIFIC provider — e.g. the Bringebærlandet
 * (ce85458a) acceptance-criterion fixture — regardless of auto-select
 * eligibility/cadence ordering). Returns null when the provider doesn't
 * exist, isn't a gårdssalg provider, or has no usable website.
 */
export function getGardssalgProviderQualityUpdateTarget(providerId: string): GardssalgQualityUpdateTarget | null {
  const db = getDb(VERTICAL);
  const row = db
    .prepare(
      `SELECT id, navn, TRIM(hjemmeside) AS hjemmeside, content_source, producer_type,
              about_text, visit_text, opening_hours_text, field_provenance
         FROM experience_providers
        WHERE id = ?
          AND (producer_type IS NOT NULL OR rfb_seed_source = 'rfb-seed')`
    )
    .get(providerId) as GardssalgQualityUpdateTarget | undefined;
  if (!row || !row.hjemmeside || row.hjemmeside.trim().length === 0) return null;
  return row;
}

/**
 * Every gårdssalg provider's CURRENT stored value for the three quality-
 * update fields, keyed by id — feeds the "identical to another provider's
 * stored value" (template-leakage) defect check in
 * services/gardssalg-quality-update.ts. One query per run (not per
 * candidate row): cheap (dozens of gårdssalg rows total), and every
 * candidate row's duplicate-check needs the SAME full set to compare
 * against. Scoped the same as listGardssalgProviders (visible gårdssalg rows
 * only — a value only stored on a catalog_hidden test row is not a
 * meaningful template-leakage signal for a real producer).
 */
export function listGardssalgFieldValuesForQualityUpdate(): Array<{
  id: string;
  about_text: string | null;
  visit_text: string | null;
  opening_hours_text: string | null;
}> {
  const db = getDb(VERTICAL);
  return db
    .prepare(
      `SELECT id, about_text, visit_text, opening_hours_text
         FROM experience_providers
        WHERE (producer_type IS NOT NULL OR rfb_seed_source = 'rfb-seed')
          AND (catalog_hidden IS NULL OR catalog_hidden != 1)`
    )
    .all() as Array<{ id: string; about_text: string | null; visit_text: string | null; opening_hours_text: string | null }>;
}

// ─── Gårdssalg mojibake detection + candidate scan (dev-request 2026-07-21-
// opplevagent-norske-tegn-encoding, criterion 3) ────────────────────────────
//
// PR lokal#360 fixed fetchHtml()'s decode path (search-enrich.ts) so NEW
// crawls never mis-decode a source page's æ/ø/å again. It did nothing for
// producer text ALREADY written to the DB before that fix — this section is
// the DETECTION half of the repair: scanning STORED about_text/visit_text/
// opening_hours_text/products for known mojibake signatures
// (containsMojibake, search-enrich.ts) to build a CANDIDATE list of provider
// ids to re-crawl. This never mutates text directly. See the admin backfill
// route (POST /admin/gardssalg-mojibake-backfill, routes/opplevelser.ts) for
// the actual re-fetch + re-extract + re-write step, which goes through
// applyGardssalgProviderContent()'s `forceFields` bypass (added alongside
// this) so the repair is audited/provenance-stamped exactly like any other
// gårdssalg content write.

export type GardssalgMojibakeFieldName = "about_text" | "visit_text" | "opening_hours_text" | "products";

export interface GardssalgMojibakeFieldMatch {
  field: GardssalgMojibakeFieldName;
  snippet: string;
}

export interface GardssalgMojibakeCandidate {
  id: string;
  navn: string;
  hjemmeside: string;
  fields: GardssalgMojibakeFieldMatch[];
}

/**
 * Scan ONE provider row's free-text content fields for known mojibake
 * signatures (containsMojibake). `products` is the JSON-array-of-strings
 * column (see GardssalgContentRefreshTarget's doc comment above); a
 * malformed/non-JSON value is scanned as a raw string instead of erroring —
 * a signature match there is exactly as actionable a scan hit as in any
 * other field. Returns one match per field (products is checked element-by-
 * element internally but reported as a single field-level hit, since the
 * whole column would need re-extraction regardless of which element(s) are
 * corrupted). PURE — no DB, no network.
 */
export function scanGardssalgProviderRowForMojibake(row: {
  about_text?: string | null;
  visit_text?: string | null;
  opening_hours_text?: string | null;
  products?: string | null;
}): GardssalgMojibakeFieldMatch[] {
  const out: GardssalgMojibakeFieldMatch[] = [];
  const scalarFields: Array<[GardssalgMojibakeFieldName, string | null | undefined]> = [
    ["about_text", row.about_text],
    ["visit_text", row.visit_text],
    ["opening_hours_text", row.opening_hours_text],
  ];
  for (const [field, value] of scalarFields) {
    if (containsMojibake(value)) {
      out.push({ field, snippet: mojibakeSnippet(value) });
    }
  }
  if (row.products) {
    let productStrings: string[] = [];
    try {
      const parsed = JSON.parse(row.products);
      if (Array.isArray(parsed)) {
        productStrings = parsed.filter((p): p is string => typeof p === "string");
      }
    } catch {
      // Non-JSON value in a column that should always be JSON — still worth
      // scanning as a raw string rather than silently skipping it.
      productStrings = [row.products];
    }
    for (const p of productStrings) {
      if (containsMojibake(p)) {
        out.push({ field: "products", snippet: mojibakeSnippet(p) });
        break; // one hit is enough to flag the whole column for re-extraction
      }
    }
  }
  return out;
}

/**
 * Auto-select gårdssalg providers (producer_type set OR rfb-seed), NOT
 * locked (content_source not in manual/claim), WITH a website, whose stored
 * content fields contain a mojibake signature — the candidate list for
 * POST /admin/gardssalg-mojibake-backfill. Scans every eligible row (the
 * catalog is small — hard-capped at 48 providers total, same ceiling as
 * selectGardssalgProvidersForContentRefresh) rather than paging, since the
 * scan itself is a cheap in-process string search with no I/O; `limit` only
 * caps how many MATCHING candidates are returned.
 */
export function selectGardssalgMojibakeCandidates(limit = 25): GardssalgMojibakeCandidate[] {
  const db = getDb(VERTICAL);
  const cap = Math.max(1, Math.min(48, limit));
  const rows = db
    .prepare(
      `SELECT id, navn, TRIM(hjemmeside) AS hjemmeside,
              about_text, visit_text, opening_hours_text, products
         FROM experience_providers
        WHERE (producer_type IS NOT NULL OR rfb_seed_source = 'rfb-seed')
          AND hjemmeside IS NOT NULL AND TRIM(hjemmeside) != ''
          AND (content_source IS NULL OR content_source NOT IN ('manual','claim'))
        ORDER BY (last_content_attempt_at IS NOT NULL), last_content_attempt_at ASC, created_at ASC`
    )
    .all() as Array<{
      id: string;
      navn: string;
      hjemmeside: string;
      about_text: string | null;
      visit_text: string | null;
      opening_hours_text: string | null;
      products: string | null;
    }>;

  const candidates: GardssalgMojibakeCandidate[] = [];
  for (const row of rows) {
    const fields = scanGardssalgProviderRowForMojibake(row);
    if (fields.length > 0) {
      candidates.push({ id: row.id, navn: row.navn, hjemmeside: row.hjemmeside, fields });
      if (candidates.length >= cap) break;
    }
  }
  return candidates;
}

/**
 * Decide what applyGardssalgProviderContent() would do for ONE about_text/
 * visit_text field, given the row's current (pre-write) value and a raw
 * candidate value. Shared between the writer itself and the gårdssalg
 * content-refresh route's dry-run projection so the preview can never drift
 * from the real write path. NOT used for opening_hours_text, which keeps the
 * old fill-only-blank rule (structured/short by nature, not prose-quality-
 * gated). Returns:
 *   "filled"   — current value is blank and the candidate has content
 *                (the original, unchanged behavior).
 *   "replaced" — current value is non-blank but THIN (fails
 *                meetsAboutCheapBar) OR judged-contaminated (see
 *                currentValueJudgedContaminated below), the candidate itself
 *                passes the cheap bar, AND the candidate is strictly longer
 *                than the current value — so a replace never swaps
 *                thin-but-real content for something equally or less
 *                substantial.
 *   null       — no write: current value already meets the cheap bar AND is
 *                not judged-contaminated (never churned), or the candidate
 *                doesn't qualify.
 *
 * dev-request 2026-07-20-gardssalg-kvalitetsgate-redesign, slice 2/3/4: uses
 * meetsAboutCheapBar (cheap/universal parts only), NOT the full
 * meetsAboutQualityBar — see the import's doc comment for why. The semantic
 * "is this candidate actually good" judgment for gårdssalg now happens
 * upstream, in the route's meetsGardssalgAboutQualityBar() cascade, before a
 * candidate value ever reaches this function.
 *
 * `currentValueJudgedContaminated` (fix-up round, independent review's
 * blocking finding): "current value passes the cheap bar" is NOT the same
 * as "current value is decent" — nav-menu chrome glued to one real sentence
 * (the Draopar incident shape) is long enough and real-Norwegian-enough to
 * clear meetsAboutCheapBar every time, so the original slice-2/3/4 code
 * ("current passes cheap bar -> never touch it, full stop") permanently
 * locked ALREADY-contaminated rows out of ever being fixed by this endpoint
 * again — precisely the incident class this redesign exists to close. The
 * caller (routes/opplevelser.ts) is expected to have already run the SAME
 * LLM judge used on candidates (meetsGardssalgAboutQualityBar) against the
 * CURRENT value too, but ONLY when it was cost-effective to do so (current
 * passes the cheap bar AND a judge-approved fresh candidate exists — see the
 * caller's own doc comment for the exact cost-bounded ordering), and passes
 * the negated verdict in here. When true, a cheap-bar-passing current value
 * is treated as if it had failed the cheap bar for the "never churn" check
 * below — everything else (candidate must itself pass the cheap bar, and be
 * strictly longer) is unchanged. Defaults to false so every pre-existing
 * caller/test that doesn't pass it keeps the exact old behavior.
 */
export function gardssalgReplaceableFieldAction(
  currentValue: string | null | undefined,
  candidateValue: string | null | undefined,
  currentValueJudgedContaminated: boolean = false
): "filled" | "replaced" | null {
  const candidate = candidateValue?.trim();
  if (!candidate) return null;
  const isCurrentBlank = currentValue === null || currentValue === undefined || String(currentValue).trim() === "";
  if (isCurrentBlank) return "filled";
  if (meetsAboutCheapBar(currentValue) && !currentValueJudgedContaminated) return null; // decent existing content — never churned
  if (!meetsAboutCheapBar(candidate)) return null; // candidate itself thin — can't replace thin with thin
  const currentTrimmed = String(currentValue).trim();
  if (!(candidate.length > currentTrimmed.length)) return null; // must be a genuine improvement in length
  return "replaced";
}

/**
 * Decide whether a gårdssalg about_text/visit_text field is eligible for the
 * source-grounded LLM REWRITE path (dev-request 2026-07-18-gardssalg-
 * profilkvalitet-foer-outreach, slice 5a) — the "passing-bar-but-short"
 * cohort that gardssalgReplaceableFieldAction() deliberately never touches
 * ("decent existing content — never churned", see its doc comment above).
 * This is a SEPARATE, ADDITIVE function — gardssalgReplaceableFieldAction()
 * itself is byte-unchanged by this slice, and neither function calls the
 * other.
 *
 * Returns true only when ALL of:
 *   - currentValue is non-blank,
 *   - currentValue passes meetsAboutCheapBar (>=80 chars, not boilerplate/
 *     mangled/foreign — i.e. the value gardssalgReplaceableFieldAction
 *     itself would refuse to ever churn; see that gate's doc comment for why
 *     this uses the cheap bar rather than the full meetsAboutQualityBar),
 *   - currentValue.trim().length < 200 (still genuinely thin by this
 *     rewrite slice's own, stricter 200-char bar).
 *
 * A field already >=200 chars is never eligible — this is what makes a
 * second run idempotent with no extra state/flag: once a field is rewritten
 * (the LLM helper's code-enforced 200-500 char output range guarantees
 * >=200), it drops out of the eligible set on its own.
 *
 * `currentValueJudgedContaminated` (fix-up round 2, independent review's
 * blocking finding — "gardssalgRewriteEligible also lost its nav-check, and
 * unlike the main replace path, has no compensating LLM-judge check at
 * all"): mirrors gardssalgReplaceableFieldAction's own
 * currentValueJudgedContaminated param above (same fix-up round-1 pattern).
 * A cheap-bar-passing-but-<200-char current value that "looks" eligible by
 * this function's own structural rule is EXACTLY the Draopar-shaped nav-junk
 * cohort: long+Norwegian-looking enough to pass meetsAboutCheapBar, still
 * short enough (<200) to look like a genuine "thin, expand it" candidate —
 * except it is nav chrome, not real prose, and generateGardssalgAboutRewrite
 * (routes/opplevelser.ts) takes this exact value as TRUSTED grounding text
 * for its expansion. The caller is expected to run the SAME LLM judge used
 * elsewhere in this redesign (meetsGardssalgAboutQualityBar) against the
 * current value ONLY when it already passes the structural rule below (cost-
 * bounded — no upfront judging of every current value regardless of rewrite
 * candidacy, same discipline as gardssalgReplaceableFieldAction's caller),
 * and pass the negated verdict in here. Defaults to false so every pre-
 * existing caller/test that doesn't pass it keeps the exact old behavior.
 */
export function gardssalgRewriteEligible(
  currentValue: string | null | undefined,
  currentValueJudgedContaminated: boolean = false
): boolean {
  if (currentValue === null || currentValue === undefined) return false;
  const trimmed = String(currentValue).trim();
  if (!trimmed) return false;
  if (currentValueJudgedContaminated) return false;
  if (!meetsAboutCheapBar(trimmed)) return false;
  return trimmed.length < 200;
}

/**
 * Eligibility gate for the gårdssalg "products" (JSON array of drink/product
 * names) FILL-ONLY extraction (dev-request 2026-07-18-gardssalg-
 * profilkvalitet-foer-outreach, slice 5c). Unlike about_text/visit_text,
 * `products` has no replace-thin-content concept — any existing non-empty
 * list (however short) was either written by the RFB-knowledge copy path
 * (2026-07-12) or a prior run of this same extraction, and is left
 * untouched; this only ever fills a currently-blank/empty column.
 *
 * Returns true when currentProducts is null/undefined, blank/whitespace, the
 * literal "[]", or parses as a JSON array with zero elements. A value that
 * fails to parse as JSON is treated as NOT eligible (conservative: an
 * unexpected non-JSON value in this column should never be silently
 * overwritten by an automated pass).
 */
export function gardssalgProductsEligible(currentProducts: string | null | undefined): boolean {
  if (currentProducts === null || currentProducts === undefined) return true;
  const trimmed = String(currentProducts).trim();
  if (trimmed === "" || trimmed === "[]") return true;
  try {
    const parsed = JSON.parse(trimmed);
    return Array.isArray(parsed) && parsed.length === 0;
  } catch {
    return false;
  }
}

/**
 * Apply crawled content to ONE gårdssalg provider, respecting the lock gate:
 * NEVER writes anything if the provider is locked (content_source
 * 'manual'/'claim'). For about_text/visit_text, writes a candidate field
 * when it is blank (fill) OR when the current value is thin/low-quality and
 * the candidate is a genuine, quality-bar-passing improvement (replace —
 * see gardssalgReplaceableFieldAction). opening_hours_text keeps the
 * original fill-only-blank rule unchanged. Stamps content_source=
 * 'provider_site', content_evidence_url, and content_updated_at in the SAME
 * UPDATE, but only when at least one field was actually written (a no-op
 * write stamps nothing). Returns the field names actually written.
 * Idempotent: a second run against an already-filled, non-thin provider
 * writes nothing.
 *
 * Rollback/provenance bookkeeping (dev-request 2026-07-18-gardssalg-
 * profilkvalitet-foer-outreach, slice 1) — additive, does NOT change which
 * fields get written or the guard behavior above: for every field actually
 * written, this also (in the same transaction) inserts one
 * gardssalg_content_audit row (old_value = the value immediately before this
 * write, new_value = the value just written, source_url = evidenceUrl,
 * batch_id = the optional `batchId` param) and merges a
 * {source_url, fetched_at} entry into experience_providers.field_provenance
 * for that field, preserving any existing entries for OTHER fields
 * (read-modify-write, never clobbers). old_value is read generically from
 * the row snapshot taken before any write below — since slice 2, about_text/
 * visit_text writes can be a REPLACE of real prior content, so old_value is
 * no longer always null/blank; the audit code makes no assumption either
 * way and needed no change to stay correct for that case.
 *
 * `forceFields` (dev-request 2026-07-21-opplevagent-norske-tegn-encoding,
 * criterion 3 — mojibake databackfill) — OPTIONAL, additive, empty/omitted
 * by every pre-existing call site (byte-identical behavior when not
 * passed): names the about_text/visit_text/opening_hours_text fields whose
 * `candidate` value the caller has ALREADY independently verified is a
 * genuine correctness fix (re-fetched via the already-fixed decode path,
 * re-extracted, and confirmed both to DIFFER from the stored value and to
 * NOT itself match a mojibake signature — see the admin backfill route,
 * routes/opplevelser.ts). This is the same "bypass gardssalgReplaceable
 * FieldAction()'s decision, still go through the same audit-row +
 * field_provenance + lock-guard machinery" pattern `rewriteFields` below
 * already established — it exists here because
 * gardssalgReplaceableFieldAction()'s own "candidate must be strictly
 * LONGER than the current value" replace rule is actively WRONG for this
 * use case: mojibake corruption (e.g. "Ã¦" replacing "æ") typically makes
 * the corrupted stored text LONGER than its correctly-decoded repair, so
 * relying on that heuristic here would silently block most real fixes. The
 * force branch still requires a non-blank trimmed candidate value and is
 * gated by the SAME row-lock check above (content_source manual/claim never
 * reaches any per-field branch, forced or not) — only the length-based
 * "is this an improvement" heuristic is skipped, never the audit/lock
 * discipline.
 *
 * `rewriteFields` (dev-request 2026-07-18-gardssalg-profilkvalitet-foer-
 * outreach, slice 5a) — OPTIONAL, additive, empty/omitted by every pre-
 * existing call site (byte-identical behavior when not passed): names the
 * about_text/visit_text fields whose `candidate` value is an ACCEPTED LLM
 * rewrite (see generateGardssalgAboutRewrite in routes/opplevelser.ts) of a
 * field whose current value already passes meetsAboutQualityBar — i.e. a
 * field gardssalgReplaceableFieldAction() would otherwise refuse to ever
 * touch ("decent existing content — never churned"). The caller is expected
 * to have already gated this via gardssalgRewriteEligible() AND the rewrite
 * helper's own 200-500-char acceptance gate — and, since fix-up round 2
 * (independent review's blocking finding), also via the SAME gårdssalg LLM
 * judge (meetsGardssalgAboutQualityBar) against BOTH the current value
 * (before it's trusted as rewrite grounding — fed into
 * gardssalgRewriteEligible's currentValueJudgedContaminated param) AND the
 * rewrite's own output (before it's accepted at all) — see the caller's own
 * doc comment above its rewrite block for the full two-gate rationale; this
 * function does one more defense-in-depth re-check (gardssalgRewriteEligible
 * against the FRESH row snapshot read below, not the caller's possibly-stale
 * one, though WITHOUT re-running the contamination judge — the value being
 * written here already cleared the output judge, so this recheck only
 * guards the structural cheap-bar/length race, same as before fix-up round
 * 2) before writing, so a field that changed between selection and write
 * never gets silently churned. For a field named here, the write bypasses
 * gardssalgReplaceableFieldAction()'s decision (which is a no-op for it
 * anyway, since eligibility requires the current value to already pass the
 * quality bar) but goes through the exact same audit-row + field_provenance
 * + lock-guard machinery as every other field.
 *
 * `contaminatedFields` (fix-up round, independent review's blocking
 * finding) — OPTIONAL, additive, empty/omitted by every pre-existing call
 * site (byte-identical behavior when not passed): names the about_text/
 * visit_text fields whose CURRENT value the caller already ran through the
 * LLM judge (meetsGardssalgAboutQualityBar in routes/opplevelser.ts) and
 * found NOT approved, despite passing the cheap bar — i.e. the Draopar-
 * shaped "long enough, real-Norwegian-enough, but actually leaked nav
 * chrome" case. Forwarded straight into gardssalgReplaceableFieldAction()'s
 * `currentValueJudgedContaminated` param for that field, against THIS
 * function's own FRESH row snapshot (not the caller's possibly-stale one) —
 * same defense-in-depth discipline as `rewriteFields` above. If the row's
 * current value changed between the caller's selection-time judge call and
 * this write (a narrow race), the contamination verdict could be stale for
 * the new value; this is accepted as the same tolerance already baked into
 * the candidate side (a candidate's judge-approval is likewise not
 * re-verified against a materially different row here, only re-checked
 * structurally via the cheap bar).
 */
export function applyGardssalgProviderContent(
  providerId: string,
  candidate: {
    about_text?: string | null;
    visit_text?: string | null;
    opening_hours_text?: string | null;
    // dev-request 2026-07-18-gardssalg-profilkvalitet-foer-outreach, slice 5c
    // — OPTIONAL, additive, omitted by every pre-existing call site (byte-
    // identical behavior when not passed). A non-empty array of already-
    // validated (never-fabricated, length/count-capped — see
    // generateGardssalgProductList in routes/opplevelser.ts) product name
    // strings, FILL-ONLY (see gardssalgProductsEligible's doc comment: no
    // replace-thin-content path for this field, unlike about_text/visit_text).
    products?: string[] | null;
  },
  evidenceUrl: string,
  batchId?: string,
  rewriteFields?: Array<"about_text" | "visit_text">,
  contaminatedFields?: Array<"about_text" | "visit_text">,
  // dev-request 2026-07-21-opplevagent-norske-tegn-encoding, criterion 3 —
  // see this function's own doc comment above for the full rationale.
  forceFields?: Array<"about_text" | "visit_text" | "opening_hours_text">,
  // dev-request 2026-10-27-rfb-berikelse-om-oss-sider-til-beskrivelse —
  // OPTIONAL, omitted by every pre-existing call site (byte-identical when
  // not passed): a per-field source URL for a written field whose text came
  // from a different page than `evidenceUrl` (the about page). Used for that
  // field's field_provenance.source_url and its audit row's source_url;
  // content_evidence_url stays `evidenceUrl`.
  fieldSourceUrls?: Partial<Record<"about_text" | "visit_text" | "opening_hours_text" | "products", string>>
): string[] {
  const db = getDb(VERTICAL);
  const row = db
    .prepare(
      `SELECT id, content_source, about_text, visit_text, opening_hours_text, products, field_provenance
         FROM experience_providers WHERE id = ?`
    )
    .get(providerId) as
    | {
        id: string;
        content_source: string | null;
        about_text: string | null;
        visit_text: string | null;
        opening_hours_text: string | null;
        products: string | null;
        field_provenance: string | null;
      }
    | undefined;
  if (!row) return [];
  // dev-request 2026-07-30-opplevagent-claim-epost-og-perfelt-laas, sub-slice
  // 3i: 'manual' rows keep the unconditional, full-row freeze (unchanged).
  // 'claim' rows no longer bail here -- the freeze narrows to per-field below,
  // via isGardssalgFieldOwnerLocked(row, fieldName) guarding each of the 4
  // write branches individually (same helper PR #472/#478 already ship and
  // review; no new policy logic added here).
  if (row.content_source === "manual") return [];

  function isBlank(v: unknown): boolean {
    return v === null || v === undefined || String(v).trim() === "";
  }

  const sets: string[] = [];
  const params: Record<string, unknown> = { id: providerId };
  const written: string[] = [];
  // Pre-write snapshot of every rollback-eligible field, keyed by field name —
  // captured BEFORE any write below, so the audit trail's old_value is always
  // the true pre-write value regardless of which fields end up written.
  const oldValues: Record<string, string | null> = {
    about_text: row.about_text,
    visit_text: row.visit_text,
    opening_hours_text: row.opening_hours_text,
    products: row.products,
  };

  // Slice 5a: accepted-rewrite fields, re-validated against the FRESH row
  // snapshot (not the caller's possibly-stale target snapshot) — see this
  // function's doc comment. Naturally mutually exclusive with the
  // gardssalgReplaceableFieldAction branch below: eligibility requires the
  // current value to already pass meetsAboutQualityBar, for which
  // gardssalgReplaceableFieldAction always returns null ("never churned")
  // UNLESS the field is also named in contaminatedSet below.
  const rewriteSet = new Set(rewriteFields ?? []);
  // Fix-up round: fields whose CURRENT value the caller's LLM judge already
  // found contaminated (see this function's doc comment above) — forwarded
  // into gardssalgReplaceableFieldAction()'s currentValueJudgedContaminated
  // param so a cheap-bar-passing-but-contaminated current value can still
  // be replaced by a genuinely good fresh candidate.
  const contaminatedSet = new Set(contaminatedFields ?? []);
  // Mojibake-backfill force set (criterion 3, see this function's doc
  // comment above) — checked FIRST, ahead of both the rewrite and the
  // replaceable-field-action branches, since the caller has already done
  // its own correctness verification (differs from stored + not itself
  // still corrupted) and only needs the audit/lock machinery below, not a
  // second opinion from a length-based heuristic that doesn't apply here.
  const forceSet = new Set(forceFields ?? []);
  // Sub-slice 3i per-field owner-lock guard — reuses the SAME already-
  // shipped helper the hjemmeside pilot (3c) and the rollback writers (3b)
  // already gate on. No `row.content_source === "claim" &&` prefix here
  // (removed dev-request 2026-08-29-gardssalg-products-write-and-field-
  // lock, Part B): isGardssalgFieldOwnerLocked now decides field-vs-
  // content_source dispatch INTERNALLY (see its own doc comment, layer A vs
  // layer B) — an outer content_source==='claim' guard here would silently
  // re-introduce the exact bug that restructure fixed, by never even
  // calling the function for a non-claim row, so an admin-set lock
  // (gardssalg-set-field-lock) on the enrichment-derived/null-content_source
  // rows most gårdssalg providers actually have would be written and then
  // ignored right here. Behaviorally identical to the old guard for every
  // pre-existing case: 'manual' rows already bailed the whole function
  // above (line ~4043) before reaching this closure, and prior to the admin
  // lock endpoint existing, owner_locks was only ever populated on
  // content_source='claim' rows anyway — so this is a strict widening, not
  // a behavior change, for any row that predates Part B.
  const isFieldOwnerLocked = (fieldName: string): boolean => isGardssalgFieldOwnerLocked(row, fieldName);

  if (!isFieldOwnerLocked("about_text")) {
    if (forceSet.has("about_text") && candidate.about_text?.trim()) {
      sets.push("about_text = @about_text");
      params.about_text = candidate.about_text.trim();
      written.push("about_text");
    } else if (rewriteSet.has("about_text") && candidate.about_text?.trim() && gardssalgRewriteEligible(row.about_text)) {
      sets.push("about_text = @about_text");
      params.about_text = candidate.about_text.trim();
      written.push("about_text");
    } else if (gardssalgReplaceableFieldAction(row.about_text, candidate.about_text, contaminatedSet.has("about_text"))) {
      sets.push("about_text = @about_text");
      params.about_text = candidate.about_text!.trim();
      written.push("about_text");
    }
  }
  if (!isFieldOwnerLocked("visit_text")) {
    if (forceSet.has("visit_text") && candidate.visit_text?.trim()) {
      sets.push("visit_text = @visit_text");
      params.visit_text = candidate.visit_text.trim();
      written.push("visit_text");
    } else if (rewriteSet.has("visit_text") && candidate.visit_text?.trim() && gardssalgRewriteEligible(row.visit_text)) {
      sets.push("visit_text = @visit_text");
      params.visit_text = candidate.visit_text.trim();
      written.push("visit_text");
    } else if (gardssalgReplaceableFieldAction(row.visit_text, candidate.visit_text, contaminatedSet.has("visit_text"))) {
      sets.push("visit_text = @visit_text");
      params.visit_text = candidate.visit_text!.trim();
      written.push("visit_text");
    }
  }
  if (!isFieldOwnerLocked("opening_hours_text")) {
    if (forceSet.has("opening_hours_text") && candidate.opening_hours_text?.trim()) {
      sets.push("opening_hours_text = @opening_hours_text");
      params.opening_hours_text = candidate.opening_hours_text.trim();
      written.push("opening_hours_text");
    } else if (isBlank(row.opening_hours_text) && candidate.opening_hours_text?.trim()) {
      sets.push("opening_hours_text = @opening_hours_text");
      params.opening_hours_text = candidate.opening_hours_text.trim();
      written.push("opening_hours_text");
    }
  }
  // Slice 5c — fill-only, re-checked against the FRESH row snapshot (not the
  // caller's possibly-stale target snapshot), same defense-in-depth
  // discipline as the rewriteFields re-check above.
  if (!isFieldOwnerLocked("products")) {
    if (candidate.products && candidate.products.length > 0 && gardssalgProductsEligible(row.products)) {
      sets.push("products = @products");
      params.products = JSON.stringify(candidate.products);
      written.push("products");
    }
  }

  if (sets.length === 0) return [];

  // Sub-slice 3i fix (fresh-context review, CHANGES-REQUESTED): a still-
  // 'claim' row must keep its content_source identity across a per-field
  // write. Before this guard, the very first partial-field write to a claim
  // row re-stamped content_source='provider_site' unconditionally, which
  // would make the NEXT content-refresh run treat the row as fully
  // unprotected (isFieldOwnerLocked/isGardssalgFieldOwnerLocked only gate
  // when content_source === "claim") — silently unlocking every remaining
  // field the owner explicitly locked via the claim portal. 'manual' rows
  // never reach this function's write path (row-level bail above), and
  // every other content_source is unaffected — this only excludes 'claim'.
  if (row.content_source !== "claim") {
    sets.push("content_source = 'provider_site'");
  }
  sets.push("content_evidence_url = @evidence_url");
  sets.push("content_updated_at = datetime('now')");
  params.evidence_url = evidenceUrl;

  // ── field_provenance merge (read-modify-write, preserves other fields) ──
  let provenance: Record<string, { source_url: string; fetched_at: string }> = {};
  if (row.field_provenance) {
    try {
      const parsed = JSON.parse(row.field_provenance);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        provenance = parsed as Record<string, { source_url: string; fetched_at: string }>;
      }
    } catch {
      /* malformed existing JSON -> treat as empty rather than clobber the write */
    }
  }
  const fetchedAt = new Date().toISOString();
  const sourceUrlFor = (f: string): string =>
    (fieldSourceUrls as Record<string, string | undefined> | undefined)?.[f] ?? evidenceUrl;
  for (const f of written) {
    provenance[f] = { source_url: sourceUrlFor(f), fetched_at: fetchedAt };
  }
  sets.push("field_provenance = @field_provenance");
  params.field_provenance = JSON.stringify(provenance);

  const applyWithAudit = db.transaction(() => {
    db.prepare(`UPDATE experience_providers SET ${sets.join(", ")} WHERE id = @id`).run(params);
    const insertAudit = db.prepare(
      `INSERT INTO gardssalg_content_audit
         (id, provider_id, field_name, old_value, new_value, source_url, batch_id, changed_by, changed_at)
       VALUES (@id, @provider_id, @field_name, @old_value, @new_value, @source_url, @batch_id, 'system', datetime('now'))`
    );
    for (const f of written) {
      insertAudit.run({
        id: uuid(),
        provider_id: providerId,
        field_name: f,
        old_value: oldValues[f] ?? null,
        new_value: (params[f] as string | undefined) ?? null,
        source_url: sourceUrlFor(f),
        batch_id: batchId ?? null,
      });
    }
  });
  applyWithAudit();

  return written;
}

// ─── Gårdssalg retroactive quality-gate scan (dev-request 2026-07-20-
//     gardssalg-kvalitetsgate-redesign, criterion 6) ────────────────────────
//
// Criteria 1-5 of this dev-request only apply the new extraction+judge gate
// (extractProseText's structure-aware extraction + meetsGardssalgAboutQuality
// Bar's cheap-bar+LLM-judge cascade) going FORWARD, to fresh candidates a
// content-refresh run derives. Rows whose about_text/visit_text was written
// BEFORE this gate existed (or by a run that only had the fresh-candidate-
// gated version of the current-value check — see applyGardssalgProviderContent's
// currentValueContaminated doc comment) are never revisited by that forward-
// only path. This is the retroactive sweep: judge the CURRENTLY STORED value
// of every non-locked gårdssalg row against the SAME gate, and null out
// whatever no longer clears it — backed by the exact same
// gardssalg_content_audit + field_provenance write discipline as every other
// gårdssalg writer in this file, so POST /admin/gardssalg-content-rollback
// (which restores from gardssalg_content_audit's old_value; see that
// endpoint's doc comment in routes/opplevelser.ts) undoes it with zero
// changes needed on the rollback side — about_text/visit_text are already in
// GARDSSALG_ROLLBACKABLE_FIELDS.

export type GardssalgRetroScanTarget = {
  id: string;
  navn: string;
  hjemmeside: string;
  content_source: string | null;
  about_text: string | null;
  visit_text: string | null;
  field_provenance: string | null;
};

/**
 * Auto-select gårdssalg providers in scope for the retroactive scan:
 * gårdssalg providers (producer_type set OR rfb-seed) WITH a website, NOT
 * row-level locked (content_source != 'manual'). Sub-slice 3j (dev-request
 * 2026-07-30-opplevagent-claim-epost-og-perfelt-laas): 'claim' rows are now
 * IN scope here too — the whole-row freeze narrows to a per-field freeze,
 * enforced downstream in applyGardssalgRetroScanNull via the same already-
 * shipped isGardssalgFieldOwnerLocked(row, fieldName) helper sub-slice 3i
 * wired through the content-refresh writer. `field_provenance` is selected
 * so that per-field check has the `owner_locks` data it needs, without a
 * second DB round-trip. Deliberately does NOT filter on catalog_hidden — the
 * dev-request explicitly requires "both visible AND hidden" rows in scope,
 * unlike selectGardssalgProvidersForAddressEnrichment's catalog_hidden
 * exclusion above. Deliberately does NOT filter on whether about_text/
 * visit_text is blank/thin either — unlike
 * selectGardssalgProvidersForContentRefresh, this is a full retroactive
 * sweep, not a "only rows with an obvious gap" queue; a row whose about_text/
 * visit_text is already blank is simply a no-op once selected (nothing to
 * judge/null). Ordered oldest-created first — there is no dedicated
 * retro-scan attempt timestamp (out of scope for this one-shot sweep,
 * mirrors selectGardssalgProvidersForAddressEnrichment's own choice of
 * created_at ASC over adding a new column). Hard-capped at 48 — there are
 * only 48 gårdssalg providers total.
 */
export function selectGardssalgProvidersForRetroScan(limit = 48): GardssalgRetroScanTarget[] {
  const db = getDb(VERTICAL);
  const cap = Math.max(1, Math.min(48, limit));
  return db
    .prepare(
      `SELECT id, navn, TRIM(hjemmeside) AS hjemmeside, content_source, about_text, visit_text, field_provenance
         FROM experience_providers
        WHERE (producer_type IS NOT NULL OR rfb_seed_source = 'rfb-seed')
          AND (producer_type IS NULL OR producer_type != 'test-gardssalg')
          AND hjemmeside IS NOT NULL AND TRIM(hjemmeside) != ''
          AND (content_source IS NULL OR content_source != 'manual')
        ORDER BY created_at ASC
        LIMIT ?`
    )
    .all(cap) as GardssalgRetroScanTarget[];
}

/**
 * Resolve an explicit providerId for the retro-scan's `providerIds`
 * override. Scoped to the gårdssalg WHERE clause (producer_type set OR
 * rfb-seed) — NOT the lock filter above, so an explicitly-requested locked
 * provider still resolves to a target (and is then reported in
 * skipped_locked by the route's own in-code check, same convention as
 * getGardssalgProviderContentTarget/getGardssalgProviderAddressTarget).
 * Returns null when the provider doesn't exist, isn't a gårdssalg provider,
 * or has no usable website.
 */
export function getGardssalgProviderRetroScanTarget(providerId: string): GardssalgRetroScanTarget | null {
  const db = getDb(VERTICAL);
  const row = db
    .prepare(
      `SELECT id, navn, TRIM(hjemmeside) AS hjemmeside, content_source, about_text, visit_text, field_provenance
         FROM experience_providers
        WHERE id = ?
          AND (producer_type IS NOT NULL OR rfb_seed_source = 'rfb-seed')`
    )
    .get(providerId) as GardssalgRetroScanTarget | undefined;
  if (!row || !row.hjemmeside || row.hjemmeside.trim().length === 0) return null;
  return row;
}

/**
 * Null a set of about_text/visit_text/opening_hours_text fields on ONE
 * gårdssalg provider — either because the retro-scan (POST /admin/gardssalg-
 * retro-scan, routes/opplevelser.ts, about_text/visit_text only — see that
 * route's own "Non-goals: no changes to opening_hours_text" note) judged the
 * CURRENTLY STORED value as no longer clearing the gårdssalg quality gate, or
 * because an admin explicitly asked POST /admin/gardssalg-content-clear
 * (dev-request 2026-08-18-apningstider-llm-dommer, spec D — about_text/
 * visit_text only until then) to blank a contaminated field so the fill
 * machinery can re-populate it. `fields` accepts opening_hours_text purely so
 * that second caller can reuse this exact same audited, reversible write
 * path rather than duplicating it — the retro-scan route itself never passes
 * it. Mirrors applyGardssalgProviderContent's
 * exact write discipline so the row stays reversible via the existing
 * /admin/gardssalg-content-rollback lever (no new rollback mechanism):
 *   - lock re-checked against a FRESH row snapshot (defense in depth — the
 *     caller already checked the target's pre-fetch snapshot, but a row
 *     could in principle have been claimed between selection and this
 *     write); a locked row writes nothing.
 *   - content_source/content_evidence_url/content_updated_at stamped in the
 *     SAME UPDATE as the field nulls, only when >=1 field is actually
 *     nulled (a no-op write stamps nothing) — identical convention to
 *     applyGardssalgProviderContent.
 *   - one gardssalg_content_audit row per field actually nulled (old_value =
 *     the contaminated value just cleared, new_value = NULL), so
 *     planGardssalgContentRollback/applyGardssalgContentRollback (unchanged)
 *     can restore it.
 *   - field_provenance entries for nulled fields are REMOVED (read-modify-
 *     write, preserves other fields' entries) — a blank field has no source
 *     backing it any more.
 * A field already blank is left alone (nothing to null); a provider with
 * nothing to null across the requested fields writes nothing and returns [].
 *
 * Sub-slice 3j (dev-request 2026-07-30-opplevagent-claim-epost-og-perfelt-
 * laas): 'manual' rows keep the unconditional, full-row freeze (unchanged —
 * still bails before the loop below). 'claim' rows no longer bail here — the
 * freeze narrows to per-field, via the SAME already-shipped, already-
 * reviewed isGardssalgFieldOwnerLocked(row, fieldName) helper sub-slice 3i
 * wired through applyGardssalgProviderContent (no new policy logic, only
 * wiring): each requested field is checked individually inside the loop
 * below, and an owner-locked field is skipped (never nulled, never added to
 * `written`) exactly like an already-blank field is. This is the real
 * enforcement point — the route's own prediction (see processOne in
 * routes/opplevelser.ts) is only a preview; this function's fresh DB read of
 * `row` is what actually decides.
 */
export function applyGardssalgRetroScanNull(
  providerId: string,
  fields: Array<"about_text" | "visit_text" | "opening_hours_text">,
  evidenceUrl: string,
  batchId?: string
): string[] {
  const db = getDb(VERTICAL);
  const row = db
    .prepare(
      `SELECT id, content_source, about_text, visit_text, opening_hours_text, field_provenance FROM experience_providers WHERE id = ?`
    )
    .get(providerId) as
    | {
        id: string;
        content_source: string | null;
        about_text: string | null;
        visit_text: string | null;
        opening_hours_text: string | null;
        field_provenance: string | null;
      }
    | undefined;
  if (!row) return [];
  if (row.content_source === "manual") return [];

  const oldValues: Record<string, string | null> = {
    about_text: row.about_text,
    visit_text: row.visit_text,
    opening_hours_text: row.opening_hours_text,
  };
  const sets: string[] = [];
  const params: Record<string, unknown> = { id: providerId };
  const written: string[] = [];

  for (const f of fields) {
    const current = oldValues[f];
    if (current === null || current === undefined || String(current).trim() === "") continue; // already blank — nothing to null
    // No `row.content_source === "claim" &&` prefix here (removed dev-request
    // 2026-08-29-gardssalg-products-write-and-field-lock, Part B) — same
    // reasoning as applyGardssalgProviderContent's isFieldOwnerLocked
    // closure above: isGardssalgFieldOwnerLocked now dispatches on
    // content_source internally, and 'manual' rows already bailed the whole
    // function at the top (no behavior change there); this is a strict
    // widening that lets an admin-set lock protect a non-claim row too.
    if (isGardssalgFieldOwnerLocked(row, f)) continue; // owner-locked — never null a field the owner (or an admin) explicitly locked
    sets.push(`${f} = NULL`);
    written.push(f);
  }
  if (written.length === 0) return [];

  // A claimed row keeps content_source='claim' (G1 skive 5), same as
  // applyGardssalgProviderContent: re-stamping would unlock its other fields.
  if (row.content_source !== "claim") sets.push("content_source = 'provider_site'");
  sets.push("content_evidence_url = @evidence_url");
  sets.push("content_updated_at = datetime('now')");
  params.evidence_url = evidenceUrl;

  // field_provenance merge — remove the entry for each nulled field (no
  // source backs a blank value any more), preserving every OTHER field's
  // entry (read-modify-write, never clobbers).
  let provenance: Record<string, { source_url: string; fetched_at: string }> = {};
  if (row.field_provenance) {
    try {
      const parsed = JSON.parse(row.field_provenance);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        provenance = parsed as Record<string, { source_url: string; fetched_at: string }>;
      }
    } catch {
      /* malformed existing JSON -> treat as empty rather than clobber the write */
    }
  }
  for (const f of written) delete provenance[f];
  sets.push("field_provenance = @field_provenance");
  params.field_provenance = JSON.stringify(provenance);

  const applyWithAudit = db.transaction(() => {
    db.prepare(`UPDATE experience_providers SET ${sets.join(", ")} WHERE id = @id`).run(params);
    const insertAudit = db.prepare(
      `INSERT INTO gardssalg_content_audit
         (id, provider_id, field_name, old_value, new_value, source_url, batch_id, changed_by, changed_at)
       VALUES (@id, @provider_id, @field_name, @old_value, @new_value, @source_url, @batch_id, 'system', datetime('now'))`
    );
    for (const f of written) {
      insertAudit.run({
        id: uuid(),
        provider_id: providerId,
        field_name: f,
        old_value: oldValues[f] ?? null,
        new_value: null,
        source_url: evidenceUrl,
        batch_id: batchId ?? null,
      });
    }
  });
  applyWithAudit();

  return written;
}

// ─── Gårdssalg address enrichment (dev-request 2026-07-18-gardssalg-
//     profilkvalitet-foer-outreach, slice 3) ─────────────────────────────────
//
// Of the 74 gårdssalg provider profiles, only 42 have a street `adresse`
// filled in — this blocks the "Sted" (location) section of their public
// profile and blocks experiences-geocode-worker.ts (which already geocodes
// any provider that HAS an adresse+postnummer via Kartverket, but does
// nothing for providers where those fields are simply blank). This backfills
// ONLY the missing address text from Brreg (brreg-client.ts's
// fetchBrregBusinessAddress) — it does NOT geocode anything; the existing
// geocode worker picks up newly-filled addresses automatically on its next
// scheduled tick.
//
// Mirrors selectGardssalgProvidersForContentRefresh/
// getGardssalgProviderContentTarget/applyGardssalgProviderContent above:
// same gårdssalg scoping WHERE clause (producer_type set OR rfb-seed), same
// lock guard (content_source in manual/claim never auto-overwritten), same
// gardssalg_content_audit + field_provenance write discipline. UNLIKE the
// content-refresh writer, this is FILL-ONLY for all three fields — there is
// no "thin address" concept (an existing address, however short, e.g. just
// a road name with no number, is left untouched; only about_text/visit_text
// have a replace-thin-content path, per slice 2). Also deliberately does
// NOT stamp content_source/content_evidence_url: those are the about/visit/
// hours website-crawl provenance fields, and stamping them here would
// incorrectly imply the whole profile came from a website crawl when only
// the address came from Brreg. Address provenance lives solely in
// field_provenance.

export type GardssalgAddressEnrichmentTarget = {
  id: string;
  navn: string;
  org_nr: string;
  content_source: string | null;
  adresse: string | null;
  postnummer: string | null;
  poststed: string | null;
};

/**
 * Auto-select gårdssalg providers eligible for a Brreg address backfill:
 * gårdssalg providers (producer_type set OR rfb-seed) WITH an org_nr, NOT
 * locked (content_source not in manual/claim), and with a blank adresse.
 * Excludes catalog_hidden=1 rows (the hidden booking-flyt-v1 test provider),
 * matching the same exclusion listGardssalgProviders()/
 * countGardssalgProviders() already apply — providerParkingExclusionSql()
 * itself only gates on homepage_unreachable_since (irrelevant here, this
 * function never fetches a homepage), so the catalog_hidden exclusion is
 * applied directly, the same raw `(catalog_hidden IS NULL OR
 * catalog_hidden != 1)` clause those two functions use.
 * Ordered oldest-created first (ORDER BY created_at ASC) — there's no
 * per-address-attempt timestamp column to reuse here (out of scope for this
 * one-shot backfill), so plain creation order is used instead of the
 * last_content_attempt_at ordering the content-refresh selector uses.
 * Hard-capped at 48 (mirrors selectGardssalgProvidersForContentRefresh's cap).
 */
export function selectGardssalgProvidersForAddressEnrichment(limit = 48): GardssalgAddressEnrichmentTarget[] {
  const db = getDb(VERTICAL);
  const cap = Math.max(1, Math.min(48, limit));
  return db
    .prepare(
      `SELECT id, navn, org_nr, content_source, adresse, postnummer, poststed
         FROM experience_providers
        WHERE (producer_type IS NOT NULL OR rfb_seed_source = 'rfb-seed')
          AND org_nr IS NOT NULL AND TRIM(org_nr) != ''
          AND (content_source IS NULL OR content_source NOT IN ('manual','claim'))
          AND (adresse IS NULL OR TRIM(adresse) = '')
          AND (catalog_hidden IS NULL OR catalog_hidden != 1)
        ORDER BY created_at ASC
        LIMIT ?`
    )
    .all(cap) as GardssalgAddressEnrichmentTarget[];
}

/**
 * Resolve an explicit providerId for the address-enrichment route's
 * `providerIds` override. Scoped to the gårdssalg WHERE clause (producer_type
 * set OR rfb-seed) — NOT the blank-adresse/lock filters above, so an admin
 * can force a lookup for a provider that isn't currently "eligible" by the
 * auto-select query (mirrors getGardssalgProviderContentTarget's override
 * semantics). Returns null when the provider doesn't exist, isn't a
 * gårdssalg provider, or has no org_nr.
 */
export function getGardssalgProviderAddressTarget(providerId: string): GardssalgAddressEnrichmentTarget | null {
  const db = getDb(VERTICAL);
  const row = db
    .prepare(
      `SELECT id, navn, org_nr, content_source, adresse, postnummer, poststed
         FROM experience_providers
        WHERE id = ?
          AND (producer_type IS NOT NULL OR rfb_seed_source = 'rfb-seed')`
    )
    .get(providerId) as GardssalgAddressEnrichmentTarget | undefined;
  if (!row || !row.org_nr || row.org_nr.trim().length === 0) return null;
  return row;
}

/**
 * Apply a Brreg address candidate to ONE gårdssalg provider, respecting the
 * lock gate: NEVER writes anything if the provider is locked (content_source
 * 'manual'/'claim'). FILL-ONLY for all three fields — adresse/postnummer/
 * poststed are each written only if the row's current value is blank AND
 * the candidate has content; an existing non-blank value (however short) is
 * never replaced (unlike about_text/visit_text, there is no "thin address"
 * quality bar). In the same transaction: UPDATEs the written fields +
 * updated_at, INSERTs one gardssalg_content_audit row per field actually
 * written (old_value = pre-write snapshot, new_value = what was written,
 * source_url = evidenceUrl, batch_id = optional batchId — same shape as
 * applyGardssalgProviderContent's audit inserts), and merges a
 * {source_url, fetched_at} entry into field_provenance for each written
 * field (read-modify-write, preserving existing entries for other fields).
 * Deliberately does NOT touch content_source/content_evidence_url (see the
 * section doc comment above). Returns the field names actually written
 * (empty array if nothing to write — e.g. the row already has all three
 * fields, or the provider is locked). Idempotent: a second call against an
 * already-fully-filled row writes nothing.
 */
export function applyGardssalgProviderAddress(
  providerId: string,
  candidate: { adresse?: string | null; postnummer?: string | null; poststed?: string | null },
  evidenceUrl: string,
  batchId?: string
): string[] {
  const db = getDb(VERTICAL);
  const row = db
    .prepare(
      `SELECT id, content_source, adresse, postnummer, poststed, field_provenance
         FROM experience_providers WHERE id = ?`
    )
    .get(providerId) as
    | {
        id: string;
        content_source: string | null;
        adresse: string | null;
        postnummer: string | null;
        poststed: string | null;
        field_provenance: string | null;
      }
    | undefined;
  if (!row) return [];
  if (row.content_source === "manual" || row.content_source === "claim") return [];

  function isBlank(v: unknown): boolean {
    return v === null || v === undefined || String(v).trim() === "";
  }

  const sets: string[] = [];
  const params: Record<string, unknown> = { id: providerId };
  const written: string[] = [];
  // Pre-write snapshot — captured BEFORE any write below, so the audit
  // trail's old_value is always the true pre-write value.
  const oldValues: Record<string, string | null> = {
    adresse: row.adresse,
    postnummer: row.postnummer,
    poststed: row.poststed,
  };

  if (isBlank(row.adresse) && candidate.adresse?.trim()) {
    sets.push("adresse = @adresse");
    params.adresse = candidate.adresse.trim();
    written.push("adresse");
  }
  if (isBlank(row.postnummer) && candidate.postnummer?.trim()) {
    sets.push("postnummer = @postnummer");
    params.postnummer = candidate.postnummer.trim();
    written.push("postnummer");
  }
  if (isBlank(row.poststed) && candidate.poststed?.trim()) {
    sets.push("poststed = @poststed");
    params.poststed = candidate.poststed.trim();
    written.push("poststed");
  }

  if (sets.length === 0) return [];

  sets.push("updated_at = datetime('now')");

  // ── field_provenance merge (read-modify-write, preserves other fields) ──
  let provenance: Record<string, { source_url: string; fetched_at: string }> = {};
  if (row.field_provenance) {
    try {
      const parsed = JSON.parse(row.field_provenance);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        provenance = parsed as Record<string, { source_url: string; fetched_at: string }>;
      }
    } catch {
      /* malformed existing JSON -> treat as empty rather than clobber the write */
    }
  }
  const fetchedAt = new Date().toISOString();
  for (const f of written) {
    provenance[f] = { source_url: evidenceUrl, fetched_at: fetchedAt };
  }
  sets.push("field_provenance = @field_provenance");
  params.field_provenance = JSON.stringify(provenance);

  const applyWithAudit = db.transaction(() => {
    db.prepare(`UPDATE experience_providers SET ${sets.join(", ")} WHERE id = @id`).run(params);
    const insertAudit = db.prepare(
      `INSERT INTO gardssalg_content_audit
         (id, provider_id, field_name, old_value, new_value, source_url, batch_id, changed_by, changed_at)
       VALUES (@id, @provider_id, @field_name, @old_value, @new_value, @source_url, @batch_id, 'system', datetime('now'))`
    );
    for (const f of written) {
      insertAudit.run({
        id: uuid(),
        provider_id: providerId,
        field_name: f,
        old_value: oldValues[f] ?? null,
        new_value: (params[f] as string | undefined) ?? null,
        source_url: evidenceUrl,
        batch_id: batchId ?? null,
      });
    }
  });
  applyWithAudit();

  return written;
}

// ─── Gårdssalg Brreg contact backfill (dev-request 2026-07-26-brreg-kontakt-
// backfill) ──────────────────────────────────────────────────────────────────
//
// Measured 2026-07-27 over the full live cohort: 344 of 389 gårdssalg
// providers have NEITHER epost NOR telefon on file, which makes them
// simultaneously un-contactable (no outreach) and un-claimable (the claim
// flow derives its magic-link target from an org-linked email). 333 of those
// have an org_nr; 101 of them (30.3 %) have a contact channel registered in
// Brreg's own /enheter/{orgNr} response — a field the codebase never read.
//
// Unlike selectGardssalgProvidersForAddressEnrichment above, this selector
// deliberately does NOT exclude catalog_hidden=1 rows. Hidden IS the cohort:
// 246 of the 257 website-less providers are hidden precisely because we have
// no content for them, and giving them a contact channel is the only path by
// which they ever get claimed and published. Writing a fill-only contact
// field onto a hidden row publishes nothing and sends nothing (sends stay
// behind their own separate gate).

export type GardssalgContactBackfillTarget = {
  id: string;
  navn: string;
  org_nr: string;
  content_source: string | null;
  epost: string | null;
  telefon: string | null;
  hjemmeside: string | null;
};

// Higher than the 48 the sibling gårdssalg admin routes use: this cohort is
// ~333 rows and criterion 6 calls for a dry-run over ALL of them, so a 48-cap
// would need 7 round-trips. 100 sequential Brreg lookups is ~25s — comfortably
// inside the request timeout — and keeps the walk to 4 calls.
export const GS_CB_HARD_CAP = 100;

const GS_CONTACT_TARGET_COLUMNS = `id, navn, org_nr, content_source, epost, telefon, hjemmeside`;

/**
 * Auto-select gårdssalg providers eligible for a Brreg contact backfill:
 * gårdssalg providers (producer_type set OR rfb-seed) WITH an org_nr, NOT
 * locked (content_source not in manual/claim), and missing AT LEAST ONE of
 * epost/telefon. Fill-only downstream, so a row missing just one of the two
 * is still worth a lookup.
 *
 * Ordered by created_at ASC then id ASC — a total order, so paging with
 * `offset` is stable across calls (the dry-run has to walk a ~333-row cohort
 * in batches, and a non-deterministic tie-break would silently skip rows).
 * Hard-capped at GS_CB_HARD_CAP per call.
 */
export function selectGardssalgProvidersForContactBackfill(
  limit = 48,
  offset = 0
): GardssalgContactBackfillTarget[] {
  const db = getDb(VERTICAL);
  const cap = Math.max(1, Math.min(GS_CB_HARD_CAP, limit));
  const off = Math.max(0, Math.floor(offset));
  return db
    .prepare(
      `SELECT ${GS_CONTACT_TARGET_COLUMNS}
         FROM experience_providers
        WHERE (producer_type IS NOT NULL OR rfb_seed_source = 'rfb-seed')
          AND org_nr IS NOT NULL AND TRIM(org_nr) != ''
          AND (content_source IS NULL OR content_source NOT IN ('manual','claim'))
          AND ((epost IS NULL OR TRIM(epost) = '') OR (telefon IS NULL OR TRIM(telefon) = ''))
        ORDER BY created_at ASC, id ASC
        LIMIT ? OFFSET ?`
    )
    .all(cap, off) as GardssalgContactBackfillTarget[];
}

/** Total size of the contact-backfill cohort — lets the route report how far
 * a paged dry-run has to walk, instead of the caller guessing. */
export function countGardssalgProvidersForContactBackfill(): number {
  const db = getDb(VERTICAL);
  const row = db
    .prepare(
      `SELECT COUNT(*) AS n
         FROM experience_providers
        WHERE (producer_type IS NOT NULL OR rfb_seed_source = 'rfb-seed')
          AND org_nr IS NOT NULL AND TRIM(org_nr) != ''
          AND (content_source IS NULL OR content_source NOT IN ('manual','claim'))
          AND ((epost IS NULL OR TRIM(epost) = '') OR (telefon IS NULL OR TRIM(telefon) = ''))`
    )
    .get() as { n: number } | undefined;
  return row?.n ?? 0;
}

/**
 * Resolve an explicit providerId for the contact-backfill route's
 * `providerIds` override. Scoped to the gårdssalg WHERE clause only — NOT the
 * blank-contact/lock filters — so an admin can force a lookup for a provider
 * the auto-selector wouldn't pick (mirrors getGardssalgProviderAddressTarget's
 * override semantics). Returns null when the provider doesn't exist, isn't a
 * gårdssalg provider, or has no org_nr.
 */
export function getGardssalgProviderContactTarget(providerId: string): GardssalgContactBackfillTarget | null {
  const db = getDb(VERTICAL);
  const row = db
    .prepare(
      `SELECT ${GS_CONTACT_TARGET_COLUMNS}
         FROM experience_providers
        WHERE id = ?
          AND (producer_type IS NOT NULL OR rfb_seed_source = 'rfb-seed')`
    )
    .get(providerId) as GardssalgContactBackfillTarget | undefined;
  if (!row || !row.org_nr || row.org_nr.trim().length === 0) return null;
  return row;
}

// ── Contact-email review queue (dev-request 2026-08-17-kontaktadresse-
// feilkilde-og-override, Skive C) ──────────────────────────────────────────
//
// field_provenance stamp key for an email candidate/value whose registrable
// domain deviates from the provider's established hjemmeside domain. Same
// "verification STAMP living inside field_provenance" idiom as
// GardssalgContactEmailOverrideStamp below (and hjemmeside_verification
// before it) — no shared typed FieldProvenance interface exists in this
// codebase, so this is a local minimal shape scoped to just this one stamp.
//
// Two producers write it:
//   1. applyGardssalgProviderContact's write-time gate — a NEW candidate
//      held back instead of written (the row's epost stays blank);
//   2. POST /admin/gardssalg-contact-email-audit (apply=true) — an
//      ALREADY-PUBLISHED legacy mismatch, retroactively flagged so the
//      render surfaces hide it (AC4/AC5).
//
// One consumer today: isGardssalgContactEmailFlaggedForReview
// (routes/opplevelser.ts), read by the produsent-profil page + its JSON-LD.
// Scoped to `flagged_email` on purpose, exactly like the override stamp's
// approved_email: if epost later changes by ANY path, the stamp no longer
// matches the row's current value and the flag lapses on its own — no
// explicit cleanup step, and a stale flag can never suppress a NEW,
// never-flagged address.
export interface GardssalgContactEmailFlaggedReviewStamp {
  flagged_email: string;
  website_domain: string | null;
  email_domain: string;
  reason: "domain_mismatch";
  source: string;
  flagged_at: string;
}

/** What applyGardssalgProviderContact reports back about a held-back epost. */
export type GardssalgContactEmailFlaggedForReview = {
  candidate: string;
  website_domain: string;
  email_domain: string;
};

export type GardssalgProviderContactWriteResult = {
  /** Field names actually written (empty when nothing was written). */
  written: string[];
  /**
   * Present only when the epost candidate was withheld by the write-time
   * domain gate — lets a caller distinguish "wrote nothing because the field
   * was already filled / the row is locked" from "wrote nothing because the
   * address is under review".
   */
  epostFlaggedForReview?: GardssalgContactEmailFlaggedForReview;
  /**
   * Present when the shared LLM-judge contact gate (gateContactCandidates)
   * rejected the epost and/or telefon candidate passed in — keyed by field,
   * valued by the gate's rejection reason. Without this, a judge-rejected
   * candidate wrote nothing and looked identical to "the field was already
   * filled / the row is locked" from the caller's side (both report
   * written: [] with no other signal). Mirrors the observability the other
   * 3 gated sites already have (RFB contact-extraction, RFB brreg-backfill,
   * gårdssalg autosvar).
   */
  contactGateRejected?: { epost?: string; telefon?: string };
};

/**
 * Stamp field_provenance.contact_email_flagged_review for ONE provider.
 * Read-modify-write merge that preserves every other key (malformed existing
 * JSON is treated as {} rather than clobbering the write — same defensive
 * parse as applyGardssalgProviderContact/applyGardssalgSetContactEmail).
 *
 * Deliberately does NOT touch the `epost` column, does NOT insert a
 * gardssalg_content_audit row and does NOT bump updated_at: this is a
 * provenance/queue stamp about a candidate, not a change to a published
 * field. (gardssalg_content_audit is the visible-content change log; a
 * write-time-blocked candidate never became visible content, and bumping
 * updated_at would make the sitemap claim a freshness that no reader can
 * observe.) Idempotent in effect — re-stamping the same address just
 * refreshes flagged_at.
 */
export function flagGardssalgContactEmailForReview(
  providerId: string,
  stamp: Omit<GardssalgContactEmailFlaggedReviewStamp, "flagged_at">,
): void {
  const db = getDb(VERTICAL);
  const row = db
    .prepare(`SELECT field_provenance FROM experience_providers WHERE id = ?`)
    .get(providerId) as { field_provenance: string | null } | undefined;
  if (!row) return;
  let provenance: Record<string, unknown> = {};
  if (row.field_provenance) {
    try {
      const parsed = JSON.parse(row.field_provenance);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        provenance = parsed as Record<string, unknown>;
      }
    } catch {
      /* malformed existing JSON -> treat as empty rather than clobber the write */
    }
  }
  const full: GardssalgContactEmailFlaggedReviewStamp = { ...stamp, flagged_at: new Date().toISOString() };
  provenance.contact_email_flagged_review = full;
  db.prepare(`UPDATE experience_providers SET field_provenance = @fp WHERE id = @id`).run({
    id: providerId,
    fp: JSON.stringify(provenance),
  });
}

/**
 * Apply a Brreg contact candidate to ONE gårdssalg provider. Same discipline
 * as applyGardssalgProviderAddress: NEVER writes if the provider is locked
 * ('manual'/'claim'); FILL-ONLY (a field is written only when the row's
 * current value is blank AND the candidate has content — an existing value is
 * never replaced); one gardssalg_content_audit row per field actually written
 * with the true pre-write old_value; a {source_url, fetched_at} entry merged
 * into field_provenance per written field; all in one transaction.
 *
 * Scope is epost/telefon ONLY. `hjemmeside` is deliberately NOT written here
 * even though Brreg returns it in the same response — website adoption has an
 * established evidence-checked review-queue path
 * (gardssalg_website_review_queue) and this backfill routes candidates there
 * instead of bypassing it. Returns the field names actually written (empty
 * array when there was nothing to write) plus, when the epost candidate was
 * held back by the write-time domain gate below, a description of what was
 * flagged instead. Idempotent.
 *
 * WRITE-TIME DOMAIN GATE (2026-08-18, dev-request 2026-08-17-kontaktadresse-
 * feilkilde-og-override, Skive C(a)): a candidate epost whose registrable
 * domain disagrees with the provider's established hjemmeside domain is NOT
 * written as a publishable address — it is stamped into
 * field_provenance.contact_email_flagged_review (a review queue a human
 * resolves later via POST /admin/gardssalg-set-contact-email with
 * force:true, the Skive A override path) and reported back to the caller.
 * The check lives HERE rather than in each route because both writers
 * (POST /admin/gardssalg-contact-extraction, HTML-scrape source, and
 * POST /admin/gardssalg-contact-backfill, Brreg-registry source) funnel
 * their real write through this one function — one choke point, no
 * duplicated logic, no way for a new caller to skip it.
 *
 * Exemptions, all deliberate and mirroring applyGardssalgSetContactEmail's
 * own domain check:
 *   - no established hjemmeside on file -> nothing to contradict, write
 *     proceeds (same precedent as Skive A);
 *   - freemail candidate (FREE_MAIL_DOMAINS) -> a farm on gmail.com is the
 *     norm, not a wrong-company signal, and extractGardssalgContactEmail
 *     already treats freemail as its own trusted tier;
 *   - telefon is completely unaffected — this gate is epost-only.
 *
 * LLM-JUDGE CONTACT GATE (2026-08-19, dev-request 2026-08-19-kursjustering-
 * drikkefunnel-llm-og-supply, Grep 5b): every incoming epost/telefon
 * candidate is now ALSO run through gateContactCandidates (backstop
 * classifier + LLM judge, src/services/contact-candidate-judge.ts) before
 * anything below decides what to write — the exact same "one choke point,
 * no duplicated logic, no way for a new caller to skip it" rationale as the
 * domain gate above, and living in the same place for the same reason: both
 * writer routes (contact-extraction, contact-backfill) funnel through this
 * one function. A judge-rejected candidate is treated EXACTLY like the
 * extractor having found nothing for that field — fail-closed, no write, no
 * throw — and the existing fill-only/lock/domain-mismatch guards below run
 * UNCHANGED on whatever survives the gate. `gateContext` carries the
 * business name + page/source text the judge needs; callers that omit it
 * (there should be none in production — both writer routes pass it) still
 * get a safe fail-closed gate call with an empty context, which can only
 * ever make the judge MORE likely to reject, never less.
 *
 * A rejection is logged (`[gardssalg-contact-write] ... REJECTED by contact
 * gate ...`, matching the format the other 3 gated sites already use) and
 * reported back via the result's `contactGateRejected` field — without this,
 * a judge-rejected candidate wrote nothing and was indistinguishable from
 * "field already filled" / "row locked" to both callers of this function.
 *
 * `sourceType` (dev-request 2026-08-28-gardssalg-kildebredde-wiring, Grep 3 —
 * 1881/bransjeliste as an approved contact-candidate kildeklasse): OPTIONAL,
 * additive 6th parameter. When a caller passes it, every field_provenance
 * record this call writes carries it as an extra `source_type` key
 * (`{source_url, fetched_at, source_type}`) instead of the plain
 * `{source_url, fetched_at}` shape — so a 1881/siderklynga/hanen-sourced
 * write is distinguishable from a homepage-scrape or Brreg-backfill write at
 * read time, the same way computeSecondLineIdentitySources (lokal-agent-
 * verifier.ts) already reads `source_type === "facebook_official_page"`
 * elsewhere. The two EXISTING call sites (gardssalg-contact-extraction,
 * gardssalg-contact-backfill) do not pass it, so their provenance shape is
 * completely unchanged — this is purely additive, never a behaviour change
 * for a caller that omits it. Every other guard (fill-only, lock, domain
 * gate, LLM-judge gate) is completely untouched by this parameter — it only
 * affects what gets written INTO the provenance record for a field that was
 * already going to be written.
 */
export async function applyGardssalgProviderContact(
  providerId: string,
  candidate: { epost?: string | null; telefon?: string | null; epostSource?: string | null },
  evidenceUrl: string,
  batchId?: string,
  gateContext?: { businessName: string; sourceContext: string },
  sourceType?: string
): Promise<GardssalgProviderContactWriteResult> {
  const db = getDb(VERTICAL);
  const row = db
    .prepare(
      `SELECT id, content_source, epost, telefon, hjemmeside, field_provenance
         FROM experience_providers WHERE id = ?`
    )
    .get(providerId) as
    | {
        id: string;
        content_source: string | null;
        epost: string | null;
        telefon: string | null;
        hjemmeside: string | null;
        field_provenance: string | null;
      }
    | undefined;
  if (!row) return { written: [] };
  if (row.content_source === "manual" || row.content_source === "claim") return { written: [] };

  function isBlank(v: unknown): boolean {
    return v === null || v === undefined || String(v).trim() === "";
  }

  // ── LLM-judge contact gate (Grep 5b) — see doc comment above ────────────
  // Eligibility computed BEFORE the gate call, against the untouched
  // candidate, using the exact same fill-only + not-rolled-back conditions
  // the write decision below re-checks — so a rejection is only logged/
  // reported for a field that would actually have been written had the
  // gate approved it. Without this scoping, a redundant candidate for an
  // already-filled or rolled-back field (routes pass the full candidate
  // regardless of per-field eligibility) would misreport as "gate
  // rejected" a value that was never going to be written anyway.
  const epostGateEligible =
    isBlank(row.epost) && !!candidate.epost?.trim() && !gardssalgContactFieldWasRolledBack(providerId, "epost");
  const telefonGateEligible =
    isBlank(row.telefon) && !!candidate.telefon?.trim() && !gardssalgContactFieldWasRolledBack(providerId, "telefon");
  const gated = await gateContactCandidates({
    businessName: gateContext?.businessName ?? "",
    sourceContext: gateContext?.sourceContext ?? "",
    candidateEmail: candidate.epost ?? null,
    candidatePhone: candidate.telefon ?? null,
  });
  let contactGateRejected: { epost?: string; telefon?: string } | undefined;
  const gateLogName = gateContext?.businessName?.trim() || providerId;
  if (epostGateEligible && !gated.email) {
    const reason = gated.emailRejectedReason ?? "unknown reason";
    contactGateRejected = { ...contactGateRejected, epost: reason };
    console.log(
      `[gardssalg-contact-write] ${providerId} (${gateLogName}) epost candidate "${(candidate.epost as string).trim()}" REJECTED by contact gate — ${reason}; not written`
    );
  }
  if (telefonGateEligible && !gated.phone) {
    const reason = gated.phoneRejectedReason ?? "unknown reason";
    contactGateRejected = { ...contactGateRejected, telefon: reason };
    console.log(
      `[gardssalg-contact-write] ${providerId} (${gateLogName}) telefon candidate "${(candidate.telefon as string).trim()}" REJECTED by contact gate — ${reason}; not written`
    );
  }
  candidate = { epost: gated.email, telefon: gated.phone, epostSource: candidate.epostSource };

  const sets: string[] = [];
  const params: Record<string, unknown> = { id: providerId };
  const written: string[] = [];
  // Pre-write snapshot — captured BEFORE any write, so the audit trail's
  // old_value is always the true pre-write value.
  const oldValues: Record<string, string | null> = {
    epost: row.epost,
    telefon: row.telefon,
  };

  // Write-time domain gate (Skive C(a)) — see this function's doc comment.
  // Computed BEFORE the epost branch decides anything, so a flagged
  // candidate never reaches `sets`/`written`.
  let epostFlaggedForReview: GardssalgContactEmailFlaggedForReview | null = null;
  if (isBlank(row.epost) && candidate.epost?.trim() && !gardssalgContactFieldWasRolledBack(providerId, "epost")) {
    const candidateEmail = candidate.epost.trim();
    if (row.hjemmeside && row.hjemmeside.trim() !== "") {
      const websiteHost = hostFromUrlLike(row.hjemmeside);
      const websiteDomain = websiteHost ? registrableDomain(websiteHost) : null;
      if (websiteDomain) {
        const emailHostRaw = candidateEmail.split("@").pop() || "";
        const emailHost = hostFromUrlLike(emailHostRaw);
        const emailDomain = emailHost ? registrableDomain(emailHost) : "";
        const isFreeMail =
          FREE_MAIL_DOMAINS.includes(emailHostRaw.toLowerCase()) || FREE_MAIL_DOMAINS.includes(emailDomain);
        if (emailDomain !== websiteDomain && !isFreeMail) {
          epostFlaggedForReview = {
            candidate: candidateEmail,
            website_domain: websiteDomain,
            email_domain: emailDomain,
          };
        }
      }
    }
  }

  if (
    isBlank(row.epost)
    && candidate.epost?.trim()
    && !gardssalgContactFieldWasRolledBack(providerId, "epost")
    && !epostFlaggedForReview
  ) {
    sets.push("epost = @epost");
    params.epost = candidate.epost.trim();
    written.push("epost");
  }
  if (isBlank(row.telefon) && candidate.telefon?.trim() && !gardssalgContactFieldWasRolledBack(providerId, "telefon")) {
    sets.push("telefon = @telefon");
    params.telefon = candidate.telefon.trim();
    written.push("telefon");
  }

  // The flag stamp is written even when there is nothing else to write —
  // that is the whole point: a held-back candidate must leave a visible,
  // resolvable trace rather than vanishing. Always stamped AFTER this
  // function's own field_provenance write below (when there is one), because
  // both are read-modify-write merges over the same column: stamping first
  // would be clobbered by the `provenance` object this function already read
  // from the pre-write row.
  const stampFlag = (): void => {
    if (!epostFlaggedForReview) return;
    flagGardssalgContactEmailForReview(providerId, {
      flagged_email: epostFlaggedForReview.candidate,
      website_domain: epostFlaggedForReview.website_domain,
      email_domain: epostFlaggedForReview.email_domain,
      reason: "domain_mismatch",
      source: candidate.epostSource?.trim() || "unknown",
    });
  };

  if (sets.length === 0) {
    stampFlag();
    return {
      written: [],
      ...(epostFlaggedForReview ? { epostFlaggedForReview } : {}),
      ...(contactGateRejected ? { contactGateRejected } : {}),
    };
  }

  sets.push("updated_at = datetime('now')");

  // ── field_provenance merge (read-modify-write, preserves other fields) ──
  let provenance: Record<string, { source_url: string; fetched_at: string; source_type?: string; value?: string }> = {};
  if (row.field_provenance) {
    try {
      const parsed = JSON.parse(row.field_provenance);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        provenance = parsed as Record<string, { source_url: string; fetched_at: string; source_type?: string; value?: string }>;
      }
    } catch {
      /* malformed existing JSON -> treat as empty rather than clobber the write */
    }
  }
  const fetchedAt = new Date().toISOString();
  for (const f of written) {
    const rec: { source_url: string; fetched_at: string; source_type?: string; value?: string } = sourceType
      ? { source_url: evidenceUrl, fetched_at: fetchedAt, source_type: sourceType }
      : { source_url: evidenceUrl, fetched_at: fetchedAt };
    if (f === "epost" && typeof params.epost === "string") {
      // Bind the source to the address written (read by computeGardssalgAddressBasis).
      rec.value = params.epost;
      if (isSourceOnWebsiteDomain(evidenceUrl, row.hjemmeside)) rec.source_type = "homepage";
    }
    provenance[f] = rec;
  }
  sets.push("field_provenance = @field_provenance");
  params.field_provenance = JSON.stringify(provenance);

  const applyWithAudit = db.transaction(() => {
    db.prepare(`UPDATE experience_providers SET ${sets.join(", ")} WHERE id = @id`).run(params);
    const insertAudit = db.prepare(
      `INSERT INTO gardssalg_content_audit
         (id, provider_id, field_name, old_value, new_value, source_url, batch_id, changed_by, changed_at)
       VALUES (@id, @provider_id, @field_name, @old_value, @new_value, @source_url, @batch_id, 'system', datetime('now'))`
    );
    for (const f of written) {
      insertAudit.run({
        id: uuid(),
        provider_id: providerId,
        field_name: f,
        old_value: oldValues[f] ?? null,
        new_value: (params[f] as string | undefined) ?? null,
        source_url: evidenceUrl,
        batch_id: batchId ?? null,
      });
    }
  });
  applyWithAudit();
  stampFlag();

  return {
    written,
    ...(epostFlaggedForReview ? { epostFlaggedForReview } : {}),
    ...(contactGateRejected ? { contactGateRejected } : {}),
  };
}

export type GardssalgSetContactEmailResult =
  | { ok: true; old_value: string | null; new_value: string }
  | { ok: false; reason: "provider_not_found" }
  | { ok: false; reason: "domain_mismatch"; website_domain: string; email_domain: string };

// field_provenance stamp key for a force-approved domain-mismatch override
// (dev-request 2026-08-17-kontaktadresse-feilkilde-og-override, Skive A).
// Same "verification STAMP living inside field_provenance" idiom this file
// already uses for hjemmeside_verification (see isHjemmesideVerified in
// routes/opplevelser.ts) — a human/session confirmed this EXACT address is
// correct despite the domain mismatch, so the daily-prep
// address_domain_mismatch gate (routes/opplevelser.ts,
// GET /admin/gardssalg-outreach-daily-prep) can stop re-flagging it. Scoped
// to the exact approved_email value on purpose (AC2): if epost is later
// changed by ANY path (this endpoint again, contact-backfill, field-
// concordance, ...) without a fresh force-approval, the stamp's
// approved_email no longer equals the row's current epost, so the reader
// (getGardssalgContactEmailOverride, routes/opplevelser.ts) reports it as
// lapsed rather than silently carrying the old approval over to a new,
// never-reviewed address. No shared typed FieldProvenance interface exists
// in this codebase (every field_provenance read/write inlines its own shape
// — see isHjemmesideVerified's own doc comment), so this is a local, minimal
// shape scoped to just this one stamp, matching that convention.
export interface GardssalgContactEmailOverrideStamp {
  approved_email: string;
  approved_by: string;
  approved_at: string;
  source: string;
  website_domain: string;
  email_domain: string;
}

/**
 * Correct an already-filled (or blank) gårdssalg provider `epost`, unlike
 * applyGardssalgProviderContact above which is strictly fill-only. Backs
 * POST /admin/gardssalg-set-contact-email — the missing "correct a
 * wrong-but-filled value" path (e.g. an autoresponder reports the old
 * contact person left and gives a new address).
 *
 * Domain check: when the provider has an established hjemmeside on file, the
 * new email's registrable domain must match the hjemmeside's registrable
 * domain unless `force` is true — same eTLD+1 comparison
 * (hostFromUrlLike + registrableDomain) used elsewhere in this file. A
 * provider with no hjemmeside has no evidence to contradict, so the write
 * proceeds regardless of `force`.
 *
 * force-approval persistence (Skive A, dev-request 2026-08-17-kontaktadresse-
 * feilkilde-og-override): when `force: true` is the reason a genuine domain
 * mismatch was bypassed (website has an established domain AND it disagrees
 * with the new email's domain), a GardssalgContactEmailOverrideStamp is
 * written to field_provenance.contact_email_domain_override so the daily-
 * prep address_domain_mismatch gate can respect it later — see that type's
 * own doc comment. `force: true` on a write that never actually hit a
 * mismatch (no hjemmeside on file, or the domains already agreed) writes NO
 * stamp — there was nothing to override.
 *
 * NOTE: deliberately does NOT check content_source ('manual'/'claim') the
 * way applyGardssalgProviderContact does — that lock-guard was considered
 * for this slice and left out of scope on purpose (see PR description).
 *
 * Write discipline mirrors applyGardssalgProviderContact: pre-write
 * old_value snapshot, read-merge-write field_provenance (malformed/missing
 * JSON treated as {} rather than clobbered), one gardssalg_content_audit row,
 * all inside a single transaction.
 */
export function applyGardssalgSetContactEmail(
  providerId: string,
  email: string,
  source: string,
  force: boolean
): GardssalgSetContactEmailResult {
  const db = getDb(VERTICAL);
  const row = db
    .prepare(
      `SELECT id, epost, hjemmeside, content_source, field_provenance
         FROM experience_providers WHERE id = ?`
    )
    .get(providerId) as
    | {
        id: string;
        epost: string | null;
        hjemmeside: string | null;
        content_source: string | null;
        field_provenance: string | null;
      }
    | undefined;
  if (!row) return { ok: false, reason: "provider_not_found" };

  // ── domain check (only when the provider has an established hjemmeside) ──
  // domainOverride is set only when `force` actually bypassed a REAL
  // mismatch — never on a force:true call that never hit one.
  let domainOverride: { website_domain: string; email_domain: string } | null = null;
  if (row.hjemmeside && row.hjemmeside.trim() !== "") {
    const websiteHost = hostFromUrlLike(row.hjemmeside);
    const websiteDomain = websiteHost ? registrableDomain(websiteHost) : null;
    if (websiteDomain) {
      const emailHost = hostFromUrlLike(email.split("@").pop() || "");
      const emailDomain = emailHost ? registrableDomain(emailHost) : "";
      if (emailDomain !== websiteDomain) {
        if (force !== true) {
          return {
            ok: false,
            reason: "domain_mismatch",
            website_domain: websiteDomain,
            email_domain: emailDomain,
          };
        }
        domainOverride = { website_domain: websiteDomain, email_domain: emailDomain };
      }
    }
  }

  const oldValue = row.epost;

  // ── field_provenance merge (read-modify-write, preserves other fields) ──
  let provenance: Record<string, unknown> = {};
  if (row.field_provenance) {
    try {
      const parsed = JSON.parse(row.field_provenance);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        provenance = parsed as Record<string, unknown>;
      }
    } catch {
      /* malformed existing JSON -> treat as empty rather than clobber the write */
    }
  }
  provenance.epost = {
    source_url: source,
    fetched_at: new Date().toISOString(),
    value: email,
    ...(isSourceOnWebsiteDomain(source, row.hjemmeside) ? { source_type: "homepage" } : {}),
  };
  // Skive C fix-up (independent review, finding B1): a confirmed epost write
  // through THIS endpoint is a human resolving the address, so it always ends
  // any pending review on this row. Without it, an address flagged by the
  // write-time gate or the catalog audit (field_provenance.contact_email_
  // flagged_review) stayed flagged even after a human force-approved that
  // EXACT address here — the documented resolution path silently did nothing
  // and the produsent-profil page + its JSON-LD kept hiding the approved
  // address forever. Done inside the same read-modify-write merge (no extra
  // write, every other provenance key preserved); a no-op when no flag exists.
  delete provenance.contact_email_flagged_review;
  if (domainOverride) {
    const stamp: GardssalgContactEmailOverrideStamp = {
      approved_email: email,
      approved_by: "admin",
      approved_at: new Date().toISOString(),
      source,
      website_domain: domainOverride.website_domain,
      email_domain: domainOverride.email_domain,
    };
    provenance.contact_email_domain_override = stamp;
  }

  const applyWithAudit = db.transaction(() => {
    db.prepare(
      `UPDATE experience_providers SET epost = @email, field_provenance = @field_provenance WHERE id = @id`
    ).run({ id: providerId, email, field_provenance: JSON.stringify(provenance) });
    db.prepare(
      `INSERT INTO gardssalg_content_audit
         (id, provider_id, field_name, old_value, new_value, source_url, batch_id, changed_by, changed_at)
       VALUES (@id, @provider_id, 'epost', @old_value, @new_value, @source_url, NULL, 'admin', datetime('now'))`
    ).run({
      id: uuid(),
      provider_id: providerId,
      old_value: oldValue,
      new_value: email,
      source_url: source,
    });
  });
  applyWithAudit();

  return { ok: true, old_value: oldValue, new_value: email };
}

/**
 * dev-request 2026-10-10-opplevagent-adressekontroll-leser-epost-kilde, §3:
 * does the EXACT address `email` appear on the page `html`? Pure. Case-
 * insensitive; tolerates the common entity/percent encodings of "@" inside
 * mailto links. The address must stand alone (not as a substring of a longer
 * local part or domain), so "info@x.no" never matches "xinfo@x.no" or
 * "info@x.nor".
 */
export function pageContainsExactEmail(html: string, email: string): boolean {
  const target = (email || "").trim().toLowerCase();
  if (!target || !target.includes("@")) return false;
  const decoded = (html || "")
    .toLowerCase()
    .replace(/&#0*64;|&#x0*40;|&commat;|%40|\\u0040/g, "@");
  const esc = target.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?<![a-z0-9._%+-])${esc}(?![a-z0-9_-]|\\.[a-z0-9])`).test(decoded);
}

export type GardssalgEpostProofResult =
  | { ok: true; provider_id: string; epost: string; source_url: string }
  | { ok: false; reason: "provider_not_found" | "no_epost" | "epost_changed" | "source_not_on_website_domain" };

/**
 * Writes field_provenance.epost = {source_url, fetched_at, source_type:
 * "homepage", value} for a row whose CURRENT address was found on the
 * producer's own pages. NEVER changes the address (only field_provenance is
 * updated) and re-validates under the write: the stored epost must still equal
 * `expectedEpost` and `sourceUrl` must be on the website's domain. One audit
 * row (field epost_provenance, old = new = the address).
 */
export function applyGardssalgEpostHomepageProof(
  providerId: string,
  expectedEpost: string,
  sourceUrl: string,
  batchId: string | null,
): GardssalgEpostProofResult {
  const db = getDb(VERTICAL);
  const row = db
    .prepare(`SELECT id, epost, hjemmeside, field_provenance FROM experience_providers WHERE id = ?`)
    .get(providerId) as { id: string; epost: string | null; hjemmeside: string | null; field_provenance: string | null } | undefined;
  if (!row) return { ok: false, reason: "provider_not_found" };
  const current = (row.epost || "").trim();
  if (!current) return { ok: false, reason: "no_epost" };
  if (current.toLowerCase() !== expectedEpost.trim().toLowerCase()) return { ok: false, reason: "epost_changed" };
  if (!isSourceOnWebsiteDomain(sourceUrl, row.hjemmeside)) return { ok: false, reason: "source_not_on_website_domain" };

  let provenance: Record<string, unknown> = {};
  if (row.field_provenance) {
    try {
      const parsed = JSON.parse(row.field_provenance);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) provenance = parsed as Record<string, unknown>;
    } catch {
      /* malformed existing JSON -> treat as empty rather than clobber the write */
    }
  }
  provenance.epost = {
    source_url: sourceUrl,
    fetched_at: new Date().toISOString(),
    source_type: "homepage",
    value: current,
  };
  db.transaction(() => {
    db.prepare(`UPDATE experience_providers SET field_provenance = @fp WHERE id = @id`).run({
      id: providerId,
      fp: JSON.stringify(provenance),
    });
    db.prepare(
      `INSERT INTO gardssalg_content_audit
         (id, provider_id, field_name, old_value, new_value, source_url, batch_id, changed_by, changed_at)
       VALUES (@id, @provider_id, 'epost_provenance', @v, @v, @source_url, @batch_id, 'admin', datetime('now'))`
    ).run({ id: uuid(), provider_id: providerId, v: current, source_url: sourceUrl, batch_id: batchId });
  })();
  return { ok: true, provider_id: providerId, epost: current, source_url: sourceUrl };
}

export type GardssalgSetContactPhoneResult =
  | { ok: true; old_value: string | null; new_value: string }
  | { ok: false; reason: "provider_not_found" }
  | { ok: false; reason: "invalid_phone" };

/**
 * Correct an already-filled (or blank) gårdssalg provider `telefon`, the
 * phone-field counterpart to applyGardssalgSetContactEmail above (same
 * "correct a wrong-but-filled value" gap, this time surfaced by the Monkey
 * Brew case: a producer replied with a corrected phone number and no write
 * path existed to apply it — dev-request 2026-08-18-gardssalg-set-contact-phone).
 * Backs POST /admin/gardssalg-set-contact-phone.
 *
 * Unlike the email sibling, there is no domain-mismatch concept for a phone
 * number, so this has no `force` parameter — the only gate is the SAME
 * write-time phone guard `agent_knowledge` writes already use
 * (validatePhoneForWrite/classifyPhoneForWrite, contact-normalizer.ts):
 * reject values that don't reduce to a valid 8-digit Norwegian national
 * number, that collide with the provider's own org_nr, or that look like a
 * YYYYMMDD date. That guard was built specifically because unvalidated
 * "phone" writes have previously persisted org-numbers and dates verbatim
 * (2026-07-27 regressions, see contact-normalizer.ts's own doc comment) — an
 * admin-typed correction is not exempt from that failure mode just because a
 * human typed it, so this endpoint reuses the existing check rather than
 * skipping it.
 *
 * `validatePhoneForWrite` returns the ORIGINAL string unchanged when it
 * passes (see that function's own doc comment) — it validates SHAPE, it does
 * not normalize for storage. So a formatted input ("+47 476 36 504") is
 * accepted and persisted verbatim, not collapsed to bare digits. This
 * matches applyGardssalgSetContactEmail's precedent of storing the
 * admin-supplied value as typed, with no separate normalization step.
 *
 * Write discipline mirrors applyGardssalgSetContactEmail: pre-write
 * old_value snapshot, read-merge-write field_provenance (malformed/missing
 * JSON treated as {} rather than clobbered), one gardssalg_content_audit row,
 * all inside a single transaction.
 */
export function applyGardssalgSetContactPhone(
  providerId: string,
  phone: string,
  source: string
): GardssalgSetContactPhoneResult {
  const db = getDb(VERTICAL);
  const row = db
    .prepare(
      `SELECT id, telefon, org_nr, field_provenance
         FROM experience_providers WHERE id = ?`
    )
    .get(providerId) as
    | { id: string; telefon: string | null; org_nr: string | null; field_provenance: string | null }
    | undefined;
  if (!row) return { ok: false, reason: "provider_not_found" };

  const validated = validatePhoneForWrite(phone, row.org_nr);
  if (validated === null) return { ok: false, reason: "invalid_phone" };

  const oldValue = row.telefon;

  // ── field_provenance merge (read-modify-write, preserves other fields) ──
  let provenance: Record<string, unknown> = {};
  if (row.field_provenance) {
    try {
      const parsed = JSON.parse(row.field_provenance);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        provenance = parsed as Record<string, unknown>;
      }
    } catch {
      /* malformed existing JSON -> treat as empty rather than clobber the write */
    }
  }
  provenance.telefon = { source_url: source, fetched_at: new Date().toISOString() };

  const applyWithAudit = db.transaction(() => {
    db.prepare(
      `UPDATE experience_providers SET telefon = @phone, field_provenance = @field_provenance WHERE id = @id`
    ).run({ id: providerId, phone: validated, field_provenance: JSON.stringify(provenance) });
    db.prepare(
      `INSERT INTO gardssalg_content_audit
         (id, provider_id, field_name, old_value, new_value, source_url, batch_id, changed_by, changed_at)
       VALUES (@id, @provider_id, 'telefon', @old_value, @new_value, @source_url, NULL, 'admin', datetime('now'))`
    ).run({
      id: uuid(),
      provider_id: providerId,
      old_value: oldValue,
      new_value: validated,
      source_url: source,
    });
  });
  applyWithAudit();

  return { ok: true, old_value: oldValue, new_value: validated };
}

export type GardssalgSetContentFieldResult =
  | { ok: true; old_value: string | null; new_value: string }
  | { ok: false; reason: "provider_not_found" }
  | { ok: false; reason: "owner_locked" }
  | { ok: false; reason: "value_required" }
  | { ok: false; reason: "defective_value"; defect_type: GardssalgDefectType | null }
  | { ok: false; reason: "owner_request_invalid"; detail: string };

/**
 * Write ONE gårdssalg CONTENT field (about_text / visit_text /
 * opening_hours_text) with a CALLER-SUPPLIED value — Grep 2b (dev-request
 * 2026-08-19-kursjustering-drikkefunnel-llm-og-supply). Backs POST
 * /admin/gardssalg-set-content-field.
 *
 * Why this exists at all: every existing content writer either generates its
 * own candidate or is fill-only. applyGardssalgProviderContent is fill-only
 * once a field is non-blank (bar the narrow replace-thin carve-out), and the
 * gardssalg-content-refresh route cannot carry LLM-authored text at all —
 * measured 0/12 rows enriched on the drinks cohort. So a CORRECTED value
 * (LLM-authored, or typed by a human after a producer reply) had no write
 * path onto the row. This is that path: the value comes from the caller, not
 * from a fetch.
 *
 * Scope is deliberately the THREE quality-vocabulary fields only.
 * `products` is NOT accepted: classifyGardssalgFieldDefect has no vocabulary
 * for it (GardssalgQualityFieldName, gardssalg-quality-update.ts), and
 * gardssalgProductsEligible is an emptiness check, not a value-quality
 * judge — accepting products here would mean writing it through NO quality
 * gate at all, which is exactly what this endpoint exists to avoid.
 *
 * Three gates, all mandatory, in this order:
 *   1. Owner-lock (isGardssalgFieldOwnerLocked, below) — re-read fresh from
 *      the row, never from a caller snapshot. Unlike the phone/email
 *      siblings (which deliberately skip content_source, having no
 *      owner-lock-eligible field to protect), these three fields are exactly
 *      the claim-portal-editable ones an owner can lock, so the same guard
 *      applyGardssalgProviderContent and applyGardssalgQualityReplacement
 *      already enforce applies here too. An admin lever is not an exemption
 *      from an owner's own edit.
 *   2. Non-blank value, checked HERE and not only in the route. This gate is
 *      not redundant: classifyGardssalgFieldDefect deliberately reports a
 *      blank value as NOT defective ("blank -> fill-only's job, not this
 *      classifier's", gardssalg-quality-update.ts), so without this check a
 *      fully type-checking direct call — applyGardssalgSetContentField(id,
 *      "about_text", "   ", src) — would sail past gate 3, BLANK a good
 *      value, and write an audit row asserting the change. Blanking is the
 *      most destructive outcome this function can produce, so the guard sits
 *      on the function itself; the route keeps its own earlier blank check
 *      (which maps this reason back onto the same 400 `value_required`), and
 *      the two together are defense in depth for non-HTTP callers.
 *   3. Objective defect (classifyGardssalgFieldDefect) on the SUPPLIED
 *      value. Called WITHOUT `othersForField`, exactly like the candidate-
 *      side classification in planGardssalgFieldReplacement: the
 *      duplicate-of-other-provider check compares against the whole live
 *      cohort and is meaningful for a scraped candidate, not for a value a
 *      caller deliberately typed for THIS provider. A defective value is
 *      rejected with NO write and NO audit row — fail closed; "an admin
 *      typed it" is not evidence that the text is not truncated,
 *      placeholder, UI chrome or CSS leakage (the LLM-authored case has
 *      exactly the same failure modes as the scraped one).
 *
 * There is deliberately no `force`/override parameter: an escape hatch past
 * gate 3 would make the gate decorative, and a genuinely-good value that
 * trips the classifier is a classifier bug to fix, not a value to smuggle in.
 *
 * What is NOT touched, on purpose: content_source, content_evidence_url,
 * content_updated_at, updated_at. Re-stamping content_source would flip the
 * row's ownership semantics (a 'manual'/'claim' stamp is what the owner-lock
 * above reads); content_updated_at is read by the quality lever's anti-churn
 * logic (checkGardssalgAntiChurn) and content_evidence_url asserts a fetched
 * page backs the value — none of which is true of an admin-supplied string.
 * Same minimalism as applyGardssalgSetContactPhone above.
 *
 * Rollback needs no new wiring: all three fields are already in
 * GARDSSALG_ROLLBACKABLE_FIELDS and the single audit row written below is
 * exactly the shape planGardssalgContentRollback reads.
 */
export function applyGardssalgSetContentField(
  providerId: string,
  field: GardssalgQualityFieldName,
  value: string,
  source: string,
  opts: { ownerRequest?: OwnerRequestContext } = {}
): GardssalgSetContentFieldResult {
  const db = getDb(VERTICAL);
  // All three content columns listed EXPLICITLY — `field` never reaches SQL
  // as text, here or in the UPDATE below (see the switch), even though it is
  // already narrowed to the closed union by the route's own validation.
  const row = db
    .prepare(
      `SELECT id, about_text, visit_text, opening_hours_text, content_source, field_provenance
         FROM experience_providers WHERE id = ?`
    )
    .get(providerId) as
    | {
        id: string;
        about_text: string | null;
        visit_text: string | null;
        opening_hours_text: string | null;
        content_source: string | null;
        field_provenance: string | null;
      }
    | undefined;
  if (!row) return { ok: false, reason: "provider_not_found" };

  // Gate 1 — owner lock, on the FRESH row (see doc comment). The owner's own
  // CS change request (cs-owner-request.ts, never an HTTP parameter) passes
  // it only after the request row itself is verified; gates 2-3 still apply.
  if (opts.ownerRequest) {
    const check = verifyOwnerRequest(opts.ownerRequest, providerId, { field, value });
    if (!check.ok) return { ok: false, reason: "owner_request_invalid", detail: check.reason };
    source = check.source;
  } else if (isGardssalgFieldOwnerLocked(row, field)) return { ok: false, reason: "owner_locked" };

  const trimmed = value.trim();
  // Gate 2 — non-blank. MUST run before the classifier: classifyGardssalgFieldDefect
  // reports a blank value as NOT defective on purpose (blank is fill-only's
  // job, not the classifier's), so without this a direct caller passing "" or
  // "   " would blank an existing good value AND get an audit row asserting
  // the change. The route checks this too; this is the same check on the
  // function itself, for callers that never go through HTTP.
  if (!trimmed) return { ok: false, reason: "value_required" };
  // Gate 3 — objective defect on the supplied value. No othersForField: see
  // doc comment. Returns before any write, so a rejected value leaves neither
  // a column change nor an audit row behind.
  const defect = classifyGardssalgFieldDefect(field, trimmed);
  if (defect.defective) {
    return { ok: false, reason: "defective_value", defect_type: defect.type };
  }

  const oldValue = row[field];

  // ── field_provenance merge (read-modify-write, preserves other fields) ──
  // Same parse-guard as applyGardssalgSetContactPhone above: malformed
  // existing JSON is treated as {} rather than clobbering the write. NB this
  // preserves any existing `owner_locks` object untouched — gate 1 already
  // refused every row where the lock applies to THIS field, and a lock on a
  // DIFFERENT field must survive this write.
  let provenance: Record<string, unknown> = {};
  if (row.field_provenance) {
    try {
      const parsed = JSON.parse(row.field_provenance);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        provenance = parsed as Record<string, unknown>;
      }
    } catch {
      /* malformed existing JSON -> treat as empty rather than clobber the write */
    }
  }
  provenance[field] = { source_url: source, fetched_at: new Date().toISOString() };
  const provenanceJson = JSON.stringify(provenance);

  const applyWithAudit = db.transaction(() => {
    // Three LITERAL statements chosen by a switch — no column name is ever
    // built by interpolation, so this write path is structurally incapable of
    // taking a column name from request data.
    switch (field) {
      case "about_text":
        db.prepare(
          `UPDATE experience_providers SET about_text = @value, field_provenance = @field_provenance WHERE id = @id`
        ).run({ id: providerId, value: trimmed, field_provenance: provenanceJson });
        break;
      case "visit_text":
        db.prepare(
          `UPDATE experience_providers SET visit_text = @value, field_provenance = @field_provenance WHERE id = @id`
        ).run({ id: providerId, value: trimmed, field_provenance: provenanceJson });
        break;
      case "opening_hours_text":
        db.prepare(
          `UPDATE experience_providers SET opening_hours_text = @value, field_provenance = @field_provenance WHERE id = @id`
        ).run({ id: providerId, value: trimmed, field_provenance: provenanceJson });
        break;
      default: {
        // Do NOT "simplify" this away. Without it an unmatched field falls
        // through with NO UPDATE while the audit INSERT below still runs —
        // a PHANTOM audit row claiming a change that never happened, which
        // planGardssalgContentRollback then acts on and uses to DESTROY real
        // data (it restores old_value over a column this write never
        // touched). Throwing aborts the transaction before the INSERT, so
        // better-sqlite3 rolls the whole thing back and nothing is written.
        //
        // The `never` assignment makes the same case a COMPILE error the day
        // a fourth GardssalgQualityFieldName is added: TypeScript does not
        // flag a non-exhaustive switch on its own, so without this the switch
        // would silently stay at three cases. Same defense-in-depth
        // discipline applyGardssalgContentRollback applies to field_name.
        const _exhaustive: never = field;
        throw new Error(`unsupported field: ${String(_exhaustive)}`);
      }
    }
    // Exactly ONE audit row, same shape every other gårdssalg writer uses —
    // this is what makes the write reversible through the EXISTING POST
    // /admin/gardssalg-content-rollback with zero changes there.
    db.prepare(
      `INSERT INTO gardssalg_content_audit
         (id, provider_id, field_name, old_value, new_value, source_url, batch_id, changed_by, changed_at)
       VALUES (@id, @provider_id, @field_name, @old_value, @new_value, @source_url, NULL, 'admin', datetime('now'))`
    ).run({
      id: uuid(),
      provider_id: providerId,
      field_name: field,
      old_value: oldValue,
      new_value: trimmed,
      source_url: source,
    });
  });
  applyWithAudit();

  return { ok: true, old_value: oldValue, new_value: trimmed };
}

export type GardssalgProductsDefectType = "blank_item" | "invalid_item_type" | "item_too_long" | "too_many_items";

export type GardssalgSetProductsResult =
  | { ok: true; old_value: string | null; new_value: string }
  | { ok: false; reason: "provider_not_found" }
  | { ok: false; reason: "owner_locked" }
  | { ok: false; reason: "value_required" }
  | { ok: false; reason: "defective_value"; defect_type: GardssalgProductsDefectType | null };

// Sane bounds for an admin-supplied products list. MAX_ITEMS mirrors the
// ceiling the owner-claim path's own sanitizeProducts (gardssalg-claim.ts,
// MAX_PRODUCTS) already enforces — reused here as "sane item count" so the
// two live `products` writers agree on what "too many" means, rather than
// inventing a second number. MAX_ITEM_LEN is deliberately larger than the
// claim path's 100-char truncation ceiling: the claim path SILENTLY
// TRUNCATES an overlong item (a producer typing too much in one box is an
// ordinary mistake worth smoothing over); THIS endpoint instead REJECTS an
// overlong item outright (defective_value) — an admin-authored list this
// malformed is worth failing closed on, same discipline as
// applyGardssalgSetContentField's own Gate 3.
const GARDSSALG_PRODUCTS_MAX_ITEMS = 50;
const GARDSSALG_PRODUCTS_MAX_ITEM_LEN = 200;

/**
 * Write (OVERWRITE) a gårdssalg provider's `products` column — Part A,
 * dev-request 2026-08-29-gardssalg-products-write-and-field-lock. This is
 * the write path applyGardssalgSetContentField's own doc comment explicitly
 * calls out as deliberately NOT covered by that endpoint ("products is NOT
 * accepted: classifyGardssalgFieldDefect has no vocabulary for it" —
 * GardssalgQualityFieldName stays a closed 3-member union; `products` is not
 * added to it). Live case that surfaced the gap: Anikonic Cider's public
 * "Produkter" list read "Frukt, Urter" (raw ingredients bought in, not
 * grown) with no admin lever to correct it to what they actually sell.
 *
 * `products` is stored as a JSON-array-of-strings TEXT column (see
 * init-experiences.ts's own column comment). Every existing reader
 * (scanGardssalgProviderRowForMojibake above, the produsent page renderer)
 * JSON.parses it and falls back to treating a malformed value as a single-
 * item array. This endpoint's `items` parameter is therefore taken as an
 * ARRAY OF STRINGS — NOT a delimited string an implementer would then split
 * — because that is the SAME shape the owner-claim write path
 * (updateClaimedProviderProfile/sanitizeProducts, gardssalg-claim.ts)
 * already accepts for this exact column: both live `products` writers agree
 * on one wire shape instead of inventing a second convention that a reader
 * would need to reconcile with the first. Unlike that owner path (which
 * silently trims/dedupes/drops blanks — appropriate for a producer typing
 * into a form), THIS endpoint fails closed on a malformed item (blank,
 * wrong type, too long) or too many items — an admin-typed value gets the
 * same objective gate as a scraped one, same discipline as
 * applyGardssalgSetContentField's Gate 3 doc comment: no silent
 * normalization that could mask a caller's mistake.
 *
 * Gates, same order/discipline as applyGardssalgSetContentField:
 *   1. Owner-lock (isGardssalgFieldOwnerLocked) on the FRESH row. `products`
 *      is already in GARDSSALG_OWNER_LOCK_ELIGIBLE_FIELDS (claim-portal
 *      editable), so this needs no new eligibility wiring.
 *   2. Shape/non-empty: must be a non-empty array. An empty/missing array is
 *      "value_required", not "defective_value" — mirrors the blank-string
 *      gate on the scalar content fields (blanking is fill-only's job, not
 *      this endpoint's).
 *   3. Per-item objective defect (non-string, blank after trim, or over the
 *      sane length ceiling) and a sane total item count. A rejected value
 *      leaves neither a column change nor an audit row behind — fail
 *      closed, same as every other gate 3 in this file.
 *
 * field_provenance.products is merged (read-modify-write, preserving every
 * other field's entry — same recipe as applyGardssalgSetContentField),
 * INCLUDING any existing owner_locks object, which gate 1 already refused to
 * write past for THIS field.
 *
 * Rollback needs no new wiring: `products` is already in
 * GARDSSALG_ROLLBACKABLE_FIELDS (slice 5c, 2026-07-19) and the single audit
 * row written below is exactly the shape planGardssalgContentRollback reads.
 */
export function applyGardssalgSetProducts(
  providerId: string,
  items: unknown,
  source: string
): GardssalgSetProductsResult {
  const db = getDb(VERTICAL);
  const row = db
    .prepare(
      `SELECT id, products, content_source, field_provenance FROM experience_providers WHERE id = ?`
    )
    .get(providerId) as
    | { id: string; products: string | null; content_source: string | null; field_provenance: string | null }
    | undefined;
  if (!row) return { ok: false, reason: "provider_not_found" };

  // Gate 1 — owner lock, on the FRESH row (see doc comment above).
  if (isGardssalgFieldOwnerLocked(row, "products")) return { ok: false, reason: "owner_locked" };

  // Gate 2 — shape + non-empty. Mirrors applyGardssalgSetContentField's Gate
  // 2 (blank-string check) for the array shape: an empty/missing list is
  // "nothing to write", not an objective defect.
  if (!Array.isArray(items) || items.length === 0) return { ok: false, reason: "value_required" };

  // Gate 3 — per-item objective defect + sane total count. Returns before
  // any write, so a rejected value leaves neither a column change nor an
  // audit row behind.
  if (items.length > GARDSSALG_PRODUCTS_MAX_ITEMS) {
    return { ok: false, reason: "defective_value", defect_type: "too_many_items" };
  }
  const normalized: string[] = [];
  for (const raw of items) {
    if (typeof raw !== "string") {
      return { ok: false, reason: "defective_value", defect_type: "invalid_item_type" };
    }
    const t = raw.trim();
    if (!t) return { ok: false, reason: "defective_value", defect_type: "blank_item" };
    if (t.length > GARDSSALG_PRODUCTS_MAX_ITEM_LEN) {
      return { ok: false, reason: "defective_value", defect_type: "item_too_long" };
    }
    normalized.push(t);
  }
  // Belt-and-braces: every raw item was non-blank after trim (checked
  // above), so normalized can only end up empty if `items` itself was empty
  // — already refused by Gate 2. Kept anyway as the same fail-closed
  // discipline as every other gate in this file (never trust a derived
  // invariant silently).
  if (normalized.length === 0) return { ok: false, reason: "value_required" };

  return writeGardssalgProductsColumn(db, providerId, row, normalized, source);
}

// ── shared write+audit body for the products column ─────────────────────
//
// Extracted for dev-request 2026-09-06-produsent-datafjerning-uten-cs-
// skrivevei (Part 2 of the products write path — see
// applyGardssalgClearProducts below for the "why"). Both
// applyGardssalgSetProducts's overwrite path and applyGardssalgClearProducts's
// clear path reach the exact same UPDATE + field_provenance merge + single
// gardssalg_content_audit row once their own gates have already run (owner
// lock is checked by EACH caller before this is reached — this helper does
// not re-check it) — this is the one place that write happens, so the two
// callers cannot drift apart on the audit-row shape
// planGardssalgContentRollback depends on.
function writeGardssalgProductsColumn(
  db: ReturnType<typeof getDb>,
  providerId: string,
  row: { products: string | null; field_provenance: string | null },
  normalizedItems: string[],
  source: string
): { ok: true; old_value: string | null; new_value: string } {
  const oldValue = row.products;
  const newValue = JSON.stringify(normalizedItems);

  // ── field_provenance merge (read-modify-write, preserves other fields) ──
  // Same parse-guard as applyGardssalgSetContentField above: malformed
  // existing JSON is treated as {} rather than clobbering the write. This
  // preserves any existing `owner_locks` object untouched — gate 1 already
  // refused every row where the lock applies to THIS field.
  let provenance: Record<string, unknown> = {};
  if (row.field_provenance) {
    try {
      const parsed = JSON.parse(row.field_provenance);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        provenance = parsed as Record<string, unknown>;
      }
    } catch {
      /* malformed existing JSON -> treat as empty rather than clobber the write */
    }
  }
  provenance.products = { source_url: source, fetched_at: new Date().toISOString() };
  const provenanceJson = JSON.stringify(provenance);

  const applyWithAudit = db.transaction(() => {
    db.prepare(
      `UPDATE experience_providers SET products = @value, field_provenance = @field_provenance WHERE id = @id`
    ).run({ id: providerId, value: newValue, field_provenance: provenanceJson });
    // Exactly ONE audit row, same shape every other gårdssalg writer uses —
    // this is what makes the write reversible through the EXISTING POST
    // /admin/gardssalg-content-rollback with zero changes there (`products`
    // is already in GARDSSALG_ROLLBACKABLE_FIELDS).
    db.prepare(
      `INSERT INTO gardssalg_content_audit
         (id, provider_id, field_name, old_value, new_value, source_url, batch_id, changed_by, changed_at)
       VALUES (@id, @provider_id, 'products', @old_value, @new_value, @source_url, NULL, 'admin', datetime('now'))`
    ).run({
      id: uuid(),
      provider_id: providerId,
      old_value: oldValue,
      new_value: newValue,
      source_url: source,
    });
  });
  applyWithAudit();

  return { ok: true, old_value: oldValue, new_value: newValue };
}

export type GardssalgClearProductsResult =
  | { ok: true; old_value: string | null; new_value: string; cleared: true }
  | { ok: false; reason: "provider_not_found" }
  | { ok: false; reason: "owner_locked" };

/**
 * CLEAR a gårdssalg provider's `products` column — dev-request
 * 2026-09-06-produsent-datafjerning-uten-cs-skrivevei. applyGardssalgSetProducts
 * above deliberately fails closed on an empty/missing list ("value_required"
 * — correct for "you sent nothing usable"), which is right for THAT
 * endpoint's own purpose but leaves no lever for a verified owner's explicit
 * "remove my whole product list" request: CS had no write path to honor it.
 * Public rendering (experiences-seo.ts) already treats
 * `JSON.parse(products || "[]")` with a zero-length list as "hide the
 * 'Produkter' block" — so `products = "[]"` (a JSON empty array, NOT NULL)
 * is the correct cleared state, matching the wire shape every other
 * `products` writer already uses (init-experiences.ts, sanitizeProducts).
 *
 * SAME gates and side effects as applyGardssalgSetProducts's overwrite path,
 * minus the per-item Gate 3 (there is nothing to validate about an empty
 * list):
 *   1. Owner-lock (isGardssalgFieldOwnerLocked) on the FRESH row — identical
 *      check, same field key ("products"), so a locked row refuses a clear
 *      exactly as it refuses an overwrite.
 *   2. provider_not_found if the row does not exist.
 *
 * field_provenance.products is merged (read-modify-write, preserving every
 * other field's entry, `owner_locks` included) exactly like the overwrite
 * path, and exactly ONE gardssalg_content_audit row is written (old_value =
 * the prior JSON or null, new_value = "[]") via the SAME
 * writeGardssalgProductsColumn helper the overwrite path uses — so
 * POST /admin/gardssalg-content-rollback (which already reads `products`
 * via GARDSSALG_ROLLBACKABLE_FIELDS) can revert a clear exactly as it
 * reverts any other products write, with zero rollback-side changes.
 */
export function applyGardssalgClearProducts(providerId: string, source: string): GardssalgClearProductsResult {
  const db = getDb(VERTICAL);
  const row = db
    .prepare(
      `SELECT id, products, content_source, field_provenance FROM experience_providers WHERE id = ?`
    )
    .get(providerId) as
    | { id: string; products: string | null; content_source: string | null; field_provenance: string | null }
    | undefined;
  if (!row) return { ok: false, reason: "provider_not_found" };

  // Gate 1 — owner lock, on the FRESH row (see doc comment above).
  if (isGardssalgFieldOwnerLocked(row, "products")) return { ok: false, reason: "owner_locked" };

  const written = writeGardssalgProductsColumn(db, providerId, row, [], source);
  return { ok: true, old_value: written.old_value, new_value: written.new_value, cleared: true };
}

export type GardssalgSetAddressResult =
  | { ok: true; old_value: string | null; new_value: string | null }
  | { ok: false; reason: "provider_not_found" }
  | { ok: false; reason: "owner_locked" }
  | { ok: false; reason: "value_required" }
  | { ok: false; reason: "defective_value"; defect_type: GardssalgDefectType | null };

/**
 * Write (or, with `value: null`, CLEAR) a gårdssalg provider's `adresse` —
 * dev-request 2026-08-29-gardssalg-set-address, the missing third sibling of
 * applyGardssalgSetContentField/applyGardssalgSetProducerType above. Backs
 * POST /admin/gardssalg-set-address.
 *
 * The gap this closes: the only other write path onto `adresse` is
 * applyGardssalgProviderAddress (Brreg address-enrichment), which is
 * FILL-ONLY (never touches a row whose adresse is already non-blank) — so an
 * operator who spots a WRONG street address (a stale Brreg registration
 * address, a typo, a producer's own correction) had no lever to fix it.
 * `adresse` is deliberately the ONLY column this function writes —
 * postnummer/poststed/fylke/kommune/lat/lon are left untouched, same as
 * applyGardssalgProviderAddress's own per-field write discipline (each of
 * its three fields is set independently, never bundled), and the public
 * JSON-LD PostalAddress only ever reads `adresse` as streetAddress
 * (routes/experiences-seo.ts) — locality/region come from poststed/kommune/
 * fylke, none of which this endpoint's contract touches.
 *
 * Structurally mirrors applyGardssalgSetContentField's gate order EXACTLY
 * (same three gates, same order, same fail-closed discipline: a rejected
 * value leaves neither a column change nor an audit row behind), with one
 * addition for the null-clear case:
 *   1. Owner-lock (isGardssalgFieldOwnerLocked, re-read fresh from the row).
 *      `adresse` is NOT one of the five claim-portal-editable fields in
 *      GARDSSALG_OWNER_LOCK_ELIGIBLE_FIELDS (the claim portal never lets an
 *      owner edit their own street address), so for content_source='claim'
 *      rows the helper's own fallback applies: always locked, unconditionally
 *      — same as org_nr/epost/telefon/postnummer/poststed, per that helper's
 *      own doc comment. No new lock key invented here.
 *   2. `value === null` skips gates 2-3 entirely and clears the column — this
 *      IS the rollback path for this endpoint, same "null clears" discipline
 *      as gardssalg-set-producer-type/-terminal-status/-org-nr/-hjemmeside.
 *      Otherwise:
 *   2. Non-blank value, checked HERE and not only in the route — same
 *      defense-in-depth reasoning as applyGardssalgSetContentField's own
 *      gate 2 (classifyGardssalgAddressDefect reports blank as NOT defective
 *      on purpose, so a direct caller passing "   " must not blank a good
 *      address while still writing an audit row asserting the change).
 *   3. Objective defect (classifyGardssalgAddressDefect, gardssalg-quality-
 *      update.ts) on the SUPPLIED value.
 *
 * field_provenance.adresse is merged (read-modify-write, preserving every
 * other field's entry — same recipe applyGardssalgSetContentField and
 * applyGardssalgProviderAddress both use) on EVERY successful write,
 * INCLUDING a null-clear: `adresse` already has an established provenance
 * convention (applyGardssalgProviderAddress stamps field_provenance.adresse
 * when it fills a blank address from Brreg), so an admin correction — set or
 * clear — records the same {source_url, fetched_at} shape rather than
 * leaving the column's provenance silently stale.
 *
 * Rollback needs no new wiring: `adresse` is already in
 * GARDSSALG_ROLLBACKABLE_FIELDS (added when applyGardssalgProviderAddress
 * shipped) and the single audit row written below is exactly the shape
 * planGardssalgContentRollback already reads.
 */
export function applyGardssalgSetAddress(
  providerId: string,
  value: string | null,
  source: string
): GardssalgSetAddressResult {
  const db = getDb(VERTICAL);
  const row = db
    .prepare(`SELECT id, adresse, content_source, field_provenance FROM experience_providers WHERE id = ?`)
    .get(providerId) as
    | { id: string; adresse: string | null; content_source: string | null; field_provenance: string | null }
    | undefined;
  if (!row) return { ok: false, reason: "provider_not_found" };

  // Gate 1 — owner lock, on the FRESH row (see doc comment above).
  if (isGardssalgFieldOwnerLocked(row, "adresse")) return { ok: false, reason: "owner_locked" };

  let trimmed: string | null;
  if (value === null) {
    // null clears the column — no defect classification on a clear (there is
    // nothing to classify).
    trimmed = null;
  } else {
    const t = value.trim();
    // Gate 2 — non-blank.
    if (!t) return { ok: false, reason: "value_required" };
    // Gate 3 — objective defect on the supplied value. Returns before any
    // write, so a rejected value leaves neither a column change nor an audit
    // row behind.
    const defect = classifyGardssalgAddressDefect(t);
    if (defect.defective) {
      return { ok: false, reason: "defective_value", defect_type: defect.type };
    }
    trimmed = t;
  }

  const oldValue = row.adresse;

  // ── field_provenance merge (read-modify-write, preserves other fields) ──
  // Same parse-guard as applyGardssalgSetContentField above: malformed
  // existing JSON is treated as {} rather than clobbering the write. This
  // preserves any existing `owner_locks` object untouched.
  let provenance: Record<string, unknown> = {};
  if (row.field_provenance) {
    try {
      const parsed = JSON.parse(row.field_provenance);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        provenance = parsed as Record<string, unknown>;
      }
    } catch {
      /* malformed existing JSON -> treat as empty rather than clobber the write */
    }
  }
  provenance.adresse = { source_url: source, fetched_at: new Date().toISOString() };
  const provenanceJson = JSON.stringify(provenance);

  const applyWithAudit = db.transaction(() => {
    db.prepare(
      `UPDATE experience_providers SET adresse = @value, field_provenance = @field_provenance, geocode_attempts = 0, geocode_attempted_at = NULL WHERE id = @id`
    ).run({ id: providerId, value: trimmed, field_provenance: provenanceJson });
    // Exactly ONE audit row, same shape every other gårdssalg writer uses —
    // this is what makes the write reversible through the EXISTING POST
    // /admin/gardssalg-content-rollback with zero changes there (`adresse` is
    // already in GARDSSALG_ROLLBACKABLE_FIELDS).
    db.prepare(
      `INSERT INTO gardssalg_content_audit
         (id, provider_id, field_name, old_value, new_value, source_url, batch_id, changed_by, changed_at)
       VALUES (@id, @provider_id, 'adresse', @old_value, @new_value, @source_url, NULL, 'admin', datetime('now'))`
    ).run({
      id: uuid(),
      provider_id: providerId,
      old_value: oldValue,
      new_value: trimmed,
      source_url: source,
    });
  });
  applyWithAudit();

  return { ok: true, old_value: oldValue, new_value: trimmed };
}

export type GardssalgSetAddressUnitResult =
  | {
      ok: true;
      old: { adresse: string | null; postnummer: string | null; poststed: string | null; lat: number | null; lon: number | null };
      new: { adresse: string; postnummer: string; poststed: string; lat: number; lon: number };
      source: string;
    }
  | { ok: false; reason: "provider_not_found" }
  | { ok: false; reason: "owner_locked"; field: string }
  | { ok: false; reason: "value_required" }
  | { ok: false; reason: "invalid_postnummer" }
  | { ok: false; reason: "implausible_coordinate" }
  | { ok: false; reason: "defective_value"; defect_type: GardssalgDefectType | null }
  | { ok: false; reason: "owner_request_invalid"; detail: string }
  | { ok: false; reason: "owner_portal_invalid"; detail: string };

/**
 * dev-request 2026-11-26-cs-endring-som-eier-opplevagent, §2: write a
 * gårdssalg provider's address as ONE unit — `adresse` (street line),
 * `postnummer`, `poststed` and the map point `lat`/`lon` — in one
 * transaction, or nothing at all. Used by the CS change-request executor
 * (cs-change-requests.ts), which parses the owner's «Gate 1, 0164 Sted»
 * (opplevagent-address-unit.ts) and geocodes it with the same Kartverket
 * lookup the geocode worker uses BEFORE calling this. Not an HTTP route:
 * POST /admin/gardssalg-set-address (applyGardssalgSetAddress above) is
 * unchanged.
 *
 * Gates, all before any write (a refusal leaves no column change and no
 * audit row):
 *   1. Owner lock on each of adresse/postnummer/poststed
 *      (isGardssalgFieldOwnerLocked, fresh row) — unless `opts.ownerRequest`
 *      is given AND verifyOwnerRequest() confirms it against the
 *      cs_change_requests row (cs-owner-request.ts). An unverifiable owner
 *      context is refused outright, never downgraded to a normal write.
 *      Or (dev-request 2026-11-26-opplevagent-eier-endrer-adresse-selv)
 *      `opts.ownerPortal` — the owner's own save on the owner portal — AND
 *      verifyOwnerPortalWrite() confirms the session token belongs to this
 *      provider and the row is not content_source='manual' (gardssalg-
 *      owner-portal-write.ts). Same rule: unverifiable = refused. The two
 *      contexts together are refused. Every other writer meets the lock.
 *   2. Non-blank street, postnummer and poststed; postnummer is 4 digits.
 *   3. classifyGardssalgAddressDefect on the street line (same as
 *      applyGardssalgSetAddress).
 *   4. A plausible Norwegian coordinate (isPlausibleNorwayCoord) — a failed
 *      or nonsensical geocode never lands half an address.
 *
 * Writes: the five columns + geocode_source='kartverket' and
 * geocode_confidence; field_provenance.{adresse,postnummer,poststed} (read-
 * modify-write, other keys kept); one gardssalg_content_audit row per
 * address column (adresse/postnummer/poststed are all in
 * GARDSSALG_ROLLBACKABLE_FIELDS). The old values of all five columns are
 * returned so the caller keeps them in its own snapshot for rollback.
 */
export function applyGardssalgSetAddressUnit(
  providerId: string,
  unit: { street: string; postnummer: string; poststed: string; lat: number; lon: number; confidence?: string | null },
  source: string,
  opts: { ownerRequest?: OwnerRequestContext; ownerPortal?: OwnerPortalWriteContext } = {}
): GardssalgSetAddressUnitResult {
  const db = getDb(VERTICAL);
  const row = db
    .prepare(`SELECT id, adresse, postnummer, poststed, lat, lon, content_source, field_provenance FROM experience_providers WHERE id = ?`)
    .get(providerId) as
    | {
        id: string;
        adresse: string | null;
        postnummer: string | null;
        poststed: string | null;
        lat: number | null;
        lon: number | null;
        content_source: string | null;
        field_provenance: string | null;
      }
    | undefined;
  if (!row) return { ok: false, reason: "provider_not_found" };

  const street = (unit.street ?? "").trim();
  const postnummer = (unit.postnummer ?? "").trim();
  const poststed = (unit.poststed ?? "").trim();

  // Gate 1 — owner lock (or the verified owner's own request / own save).
  let changedBy: "admin" | "owner" = "admin";
  let batchId: string | null = null;
  // Skive 5 (self-registration): a verified owner's own address write also
  // confirms it is the visiting address (visit_address_confirmed_at).
  let ownerConfirmsVisitAddress = false;
  if (opts.ownerRequest && opts.ownerPortal) {
    return { ok: false, reason: "owner_portal_invalid", detail: "two_owner_contexts" };
  } else if (opts.ownerRequest) {
    const check = verifyOwnerRequest(opts.ownerRequest, providerId, { field: "address", unit: { street, postnummer, poststed } });
    if (!check.ok) return { ok: false, reason: "owner_request_invalid", detail: check.reason };
    source = check.source;
    ownerConfirmsVisitAddress = true;
  } else if (opts.ownerPortal) {
    const check = verifyOwnerPortalWrite(opts.ownerPortal, providerId);
    if (!check.ok) return { ok: false, reason: "owner_portal_invalid", detail: check.reason };
    source = check.source;
    changedBy = "owner";
    batchId = "owner-portal";
    ownerConfirmsVisitAddress = true;
  } else {
    for (const col of ["adresse", "postnummer", "poststed"]) {
      if (isGardssalgFieldOwnerLocked(row, col)) return { ok: false, reason: "owner_locked", field: col };
    }
  }
  // Gate 2 — all three parts present.
  if (!street || !postnummer || !poststed) return { ok: false, reason: "value_required" };
  if (!/^\d{4}$/.test(postnummer)) return { ok: false, reason: "invalid_postnummer" };
  // Gate 3 — objective defect on the street line.
  const defect = classifyGardssalgAddressDefect(street);
  if (defect.defective) return { ok: false, reason: "defective_value", defect_type: defect.type };
  // Gate 4 — a real Norwegian map point, or nothing.
  if (!isPlausibleNorwayCoord(unit.lat, unit.lon)) return { ok: false, reason: "implausible_coordinate" };

  let provenance: Record<string, unknown> = {};
  if (row.field_provenance) {
    try {
      const parsed = JSON.parse(row.field_provenance);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) provenance = parsed as Record<string, unknown>;
    } catch {
      /* malformed existing JSON -> treat as empty rather than clobber the write */
    }
  }
  const at = new Date().toISOString();
  for (const col of ["adresse", "postnummer", "poststed"]) provenance[col] = { source_url: source, fetched_at: at };

  const audit = db.prepare(
    `INSERT INTO gardssalg_content_audit
       (id, provider_id, field_name, old_value, new_value, source_url, batch_id, changed_by, changed_at)
     VALUES (@id, @provider_id, @field_name, @old_value, @new_value, @source_url, @batch_id, @changed_by, datetime('now'))`
  );
  db.transaction(() => {
    db.prepare(
      `UPDATE experience_providers
          SET adresse = @adresse, postnummer = @postnummer, poststed = @poststed,
              lat = @lat, lon = @lon, geocode_source = 'kartverket', geocode_confidence = @confidence,
              field_provenance = @field_provenance, geocode_attempts = 0, geocode_attempted_at = NULL
        WHERE id = @id`
    ).run({
      id: providerId,
      adresse: street,
      postnummer,
      poststed,
      lat: unit.lat,
      lon: unit.lon,
      confidence: unit.confidence ?? "high",
      field_provenance: JSON.stringify(provenance),
    });
    if (ownerConfirmsVisitAddress) {
      db.prepare(`UPDATE experience_providers SET visit_address_confirmed_at = ? WHERE id = ?`).run(at, providerId);
    }
    for (const [col, oldV, newV] of [
      ["adresse", row.adresse, street],
      ["postnummer", row.postnummer, postnummer],
      ["poststed", row.poststed, poststed],
    ] as const) {
      audit.run({ id: uuid(), provider_id: providerId, field_name: col, old_value: oldV, new_value: newV, source_url: source, batch_id: batchId, changed_by: changedBy });
    }
  })();

  return {
    ok: true,
    old: { adresse: row.adresse, postnummer: row.postnummer, poststed: row.poststed, lat: row.lat, lon: row.lon },
    new: { adresse: street, postnummer, poststed, lat: unit.lat, lon: unit.lon },
    source,
  };
}

export type GardssalgSetProviderNameResult =
  | { ok: true; old_value: string | null; new_value: string }
  | { ok: false; reason: "provider_not_found" }
  | { ok: false; reason: "owner_locked" }
  | { ok: false; reason: "value_required" }
  | { ok: false; reason: "owner_request_invalid"; detail: string };

/**
 * Write a gårdssalg provider's display name (`navn` — drives h1/page-title/
 * og:description and the public card, NOT `slug`/the URL) — dev-request
 * 2026-08-30-gardssalg-set-provider-navn-endepunkt. Motivating case: a
 * producer corrects a wrong product-type baked into their own name (e.g.
 * "Anikonic Cider" for a fruit-wine producer, not a cidery) — every other
 * gårdssalg admin write path (content-field, producer-type, address,
 * products) already lets CS/admin write a caller-supplied correction; `navn`
 * was the one column with NO update path anywhere in this file — only ever
 * set once, at row INSERT (seeding).
 *
 * Structurally mirrors applyGardssalgSetAddress above: owner-lock gate on a
 * FRESH row read, one gardssalg_content_audit row, single transaction. Two
 * differences from that sibling, both deliberate:
 *   - No `value: null` clear path — a provider without a name isn't a valid
 *     state to write into, unlike an address (which can legitimately be
 *     unknown). `navn` is NOT NULL by convention even though the column
 *     itself has no DB-level constraint (see the CREATE TABLE fixtures in
 *     the test suite) — every row is seeded with one.
 *   - No objective-defect classifier — `classifyGardssalgAddressDefect` has
 *     no name-shaped analogue, and unlike `products` (excluded from
 *     gardssalg-set-content-field for exactly this "no defect vocabulary"
 *     reason), a name correction is itself the human/LLM-verified judgment;
 *     there is nothing further to classify automatically.
 *
 * `navn` is deliberately NOT added to GARDSSALG_OWNER_LOCK_ELIGIBLE_FIELDS —
 * same reasoning as `adresse` (also absent from that set): it falls under
 * layer B's "any other fieldName" rule inside isGardssalgFieldOwnerLocked,
 * i.e. still fully protected on content_source='manual'/'claim' rows, just
 * without the extra per-field owner_locks lookup those five specific fields
 * get. `navn` IS added to GARDSSALG_ROLLBACKABLE_FIELDS (see that set), so
 * the existing POST /admin/gardssalg-content-rollback needs no changes to
 * cover this write.
 *
 * `slug` is intentionally left untouched by this function — see the dev-
 * request's confirm-understanding gate (Daniel, live session, 2026-08-30):
 * regenerating the slug on a name change would break already-shared/
 * indexed profile URLs, so the URL stays stable and only the display name
 * changes. A slug-refresh lever, if ever wanted, is a separate dev-request.
 */
export function applyGardssalgSetProviderName(
  providerId: string,
  value: string,
  source: string,
  opts: { ownerRequest?: OwnerRequestContext } = {}
): GardssalgSetProviderNameResult {
  const db = getDb(VERTICAL);
  const row = db
    .prepare(`SELECT id, navn, content_source, field_provenance FROM experience_providers WHERE id = ?`)
    .get(providerId) as
    | { id: string; navn: string | null; content_source: string | null; field_provenance: string | null }
    | undefined;
  if (!row) return { ok: false, reason: "provider_not_found" };

  // Gate 1 — owner lock, on the FRESH row (see doc comment above). The
  // owner's own CS change request (cs-owner-request.ts, never an HTTP
  // parameter) passes it only after the request row itself is verified.
  if (opts.ownerRequest) {
    const check = verifyOwnerRequest(opts.ownerRequest, providerId, { field: "name", value });
    if (!check.ok) return { ok: false, reason: "owner_request_invalid", detail: check.reason };
    source = check.source;
  } else if (isGardssalgFieldOwnerLocked(row, "navn")) return { ok: false, reason: "owner_locked" };

  const trimmed = value.trim();
  // Gate 2 — non-blank.
  if (!trimmed) return { ok: false, reason: "value_required" };

  const oldValue = row.navn;

  // ── field_provenance merge (read-modify-write, preserves other fields) ──
  // Same parse-guard as applyGardssalgSetAddress above: malformed existing
  // JSON is treated as {} rather than clobbering the write. This preserves
  // any existing `owner_locks` object untouched.
  let provenance: Record<string, unknown> = {};
  if (row.field_provenance) {
    try {
      const parsed = JSON.parse(row.field_provenance);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        provenance = parsed as Record<string, unknown>;
      }
    } catch {
      /* malformed existing JSON -> treat as empty rather than clobber the write */
    }
  }
  provenance.navn = { source_url: source, fetched_at: new Date().toISOString() };
  const provenanceJson = JSON.stringify(provenance);

  const applyWithAudit = db.transaction(() => {
    db.prepare(
      `UPDATE experience_providers SET navn = @value, field_provenance = @field_provenance WHERE id = @id`
    ).run({ id: providerId, value: trimmed, field_provenance: provenanceJson });
    db.prepare(
      `INSERT INTO gardssalg_content_audit
         (id, provider_id, field_name, old_value, new_value, source_url, batch_id, changed_by, changed_at)
       VALUES (@id, @provider_id, 'navn', @old_value, @new_value, @source_url, NULL, 'admin', datetime('now'))`
    ).run({
      id: uuid(),
      provider_id: providerId,
      old_value: oldValue,
      new_value: trimmed,
      source_url: source,
    });
  });
  applyWithAudit();

  return { ok: true, old_value: oldValue, new_value: trimmed };
}

export type GardssalgSetTerminalStatusResult =
  | { ok: true; old_value: string | null; new_value: string | null }
  | { ok: false; reason: "provider_not_found" };

export type GardssalgSetProducerTypeResult =
  | { ok: true; old_value: string | null; new_value: string | null }
  | { ok: false; reason: "provider_not_found" }
  | { ok: false; reason: "owner_locked" };

/**
 * Manually OVERRIDE a gårdssalg provider's `producer_type` — Grep 3c
 * (dev-request 2026-08-19-kursjustering-drikkefunnel-llm-og-supply follow-on).
 * Backs POST /admin/gardssalg-set-producer-type.
 *
 * Structurally mirrors applyGardssalgSetTerminalStatus above EXACTLY:
 * pre-write old_value snapshot, one gardssalg_content_audit row, all inside a
 * single transaction. Deliberately UNCONDITIONAL — no
 * `AND producer_type IS NULL` guard — unlike the existing
 * applyGardssalgProducerType() (routes/opplevelser.ts), which is fill-only
 * and therefore cannot correct an already-set, wrong classification (e.g. a
 * "bryggeri" that turns out to actually be an event venue, not a real drink
 * producer). This function is the missing override lever for that gap. No
 * field_provenance merge here either, same as the terminal_status precedent.
 *
 * `producerType: null` clears the column — this IS the rollback path for
 * this endpoint, same "null clears" discipline as terminal_status.
 *
 * Validation of `producerType` against the closed
 * DRINK_PRODUCER_TYPES/NON_DRINK_PRODUCER_TYPES vocabulary is the HTTP
 * handler's job (same division of labor as applyGardssalgSetTerminalStatus's
 * caller) — this function trusts its typed parameter.
 *
 * Owner-lock gate (added dev-request 2026-08-29-gardssalg-products-write-
 * and-field-lock, Part B): this function previously had NO lock gate at
 * all — it unconditionally overwrote producer_type, with no way for an
 * admin-set (or, in principle, owner-set) lock to protect a prior manual
 * classification from a later override call. Re-read fresh from the row,
 * same discipline as applyGardssalgSetContentField's own Gate 1.
 * `producer_type` was added to GARDSSALG_OWNER_LOCK_ELIGIBLE_FIELDS as part
 * of this same change — see that set's own doc comment for the one real
 * (but untested, so safely made) behavior change this causes for
 * content_source='claim' rows.
 */
export function applyGardssalgSetProducerType(
  providerId: string,
  producerType: string | null,
  reason: string,
  sourceUrl?: string
): GardssalgSetProducerTypeResult {
  const db = getDb(VERTICAL);
  const row = db
    .prepare(`SELECT id, producer_type, content_source, field_provenance FROM experience_providers WHERE id = ?`)
    .get(providerId) as
    | { id: string; producer_type: string | null; content_source: string | null; field_provenance: string | null }
    | undefined;
  if (!row) return { ok: false, reason: "provider_not_found" };

  // Gate — owner lock, on the FRESH row (see doc comment above).
  if (isGardssalgFieldOwnerLocked(row, "producer_type")) return { ok: false, reason: "owner_locked" };

  const oldValue = row.producer_type;
  const provenance = sourceUrl && sourceUrl.trim() ? sourceUrl.trim() : reason;

  const applyWithAudit = db.transaction(() => {
    db.prepare(
      `UPDATE experience_providers SET producer_type = @producer_type WHERE id = @id`
    ).run({ id: providerId, producer_type: producerType });
    db.prepare(
      `INSERT INTO gardssalg_content_audit
         (id, provider_id, field_name, old_value, new_value, source_url, batch_id, changed_by, changed_at)
       VALUES (@id, @provider_id, 'producer_type', @old_value, @new_value, @source_url, NULL, 'admin', datetime('now'))`
    ).run({
      id: uuid(),
      provider_id: providerId,
      old_value: oldValue,
      new_value: producerType,
      source_url: provenance,
    });
  });
  applyWithAudit();

  return { ok: true, old_value: oldValue, new_value: producerType };
}

/**
 * Set (or, with `terminalStatus: null`, CLEAR) a gårdssalg provider's
 * `terminal_status` — dev-request 2026-08-19-kursjustering-drikkefunnel-llm-
 * og-supply, Grep 3a ("Ærlig kulling av de 296"). Backs POST
 * /admin/gardssalg-set-terminal-status.
 *
 * Structurally mirrors applyGardssalgSetContactPhone above: pre-write
 * old_value snapshot, one gardssalg_content_audit row, all inside a single
 * transaction. No field_provenance merge here — that column is a
 * telefon/epost/hjemmeside-only concept (per-contact-field source/fetched_at
 * shape), not something terminal_status participates in.
 *
 * `terminalStatus: null` is the ROLLBACK path for this write (dev-request's
 * own Rollback section) — clearing the column returns the row to its
 * ordinary derived readiness_tier (computeGardssalgReadinessTier,
 * routes/opplevelser.ts) on the very next read. No separate rollback route
 * exists or is needed.
 *
 * Validation of `terminalStatus` against the allowed values
 * ("krever_eier" | "dod_kilde" | "eier_fjernet" | null) is the HTTP handler's job (same
 * division of labor as validatePhoneForWrite's caller above) — this function
 * trusts its typed parameter.
 */
export type GardssalgTerminalStatus = "krever_eier" | "dod_kilde" | "eier_fjernet";

export function applyGardssalgSetTerminalStatus(
  providerId: string,
  terminalStatus: GardssalgTerminalStatus | null,
  reason: string,
  sourceUrl?: string
): GardssalgSetTerminalStatusResult {
  const db = getDb(VERTICAL);
  const row = db
    .prepare(`SELECT id, terminal_status FROM experience_providers WHERE id = ?`)
    .get(providerId) as { id: string; terminal_status: string | null } | undefined;
  if (!row) return { ok: false, reason: "provider_not_found" };

  const oldValue = row.terminal_status;
  const provenance = sourceUrl && sourceUrl.trim() ? sourceUrl.trim() : reason;

  const applyWithAudit = db.transaction(() => {
    db.prepare(
      `UPDATE experience_providers SET terminal_status = @terminal_status WHERE id = @id`
    ).run({ id: providerId, terminal_status: terminalStatus });
    db.prepare(
      `INSERT INTO gardssalg_content_audit
         (id, provider_id, field_name, old_value, new_value, source_url, batch_id, changed_by, changed_at)
       VALUES (@id, @provider_id, 'terminal_status', @old_value, @new_value, @source_url, NULL, 'admin', datetime('now'))`
    ).run({
      id: uuid(),
      provider_id: providerId,
      old_value: oldValue,
      new_value: terminalStatus,
      source_url: provenance,
    });
  });
  applyWithAudit();

  return { ok: true, old_value: oldValue, new_value: terminalStatus };
}

export type GardssalgSetOrgNrResult =
  | { ok: true; old_value: string | null; new_value: string | null }
  | { ok: false; reason: "provider_not_found" }
  | { ok: false; reason: "invalid_format" }
  | { ok: false; reason: "org_nr_conflict"; conflicting_provider_id: string };

/**
 * Directly CORRECT (overwrite) a gårdssalg provider's `org_nr` — dev-request
 * 2026-08-29-drikkeliste-remapping-og-dodkilde, §4a piece A. Structurally
 * mirrors applyGardssalgSetTerminalStatus above byte-for-byte (pre-write
 * old_value snapshot, one gardssalg_content_audit row, all inside a single
 * transaction) — the ONE genuine difference from that function is the
 * UNIQUE-column conflict check below, since org_nr (unlike terminal_status)
 * carries a UNIQUE index on experience_providers.
 *
 * Deliberately NOT the same lever as applyGardssalgProviderOrgnr
 * (org_nr-backfill's fill-only writer, above) — that one refuses to touch a
 * row whose org_nr is already non-blank ("fill-only"). This one is the
 * missing "the existing value is WRONG, replace it" path the §4a batch
 * needs for the rows where the target operating org.nr does not already
 * exist as its own separate catalog row (the "in-place correction" branch —
 * when a separate row DOES already exist at the target org.nr, the caller
 * should use the merge lever, gardssalg-provider-merge.ts, instead; this
 * function's own conflict guard below is the safety net for that boundary,
 * not the primary way it's meant to be enforced).
 *
 * `orgNr: null` CLEARS the column — same "null clears" rollback convention
 * as applyGardssalgSetTerminalStatus's own terminalStatus:null path. A
 * non-null value must be exactly 9 digits (`/^\d{9}$/`, the same format gate
 * used throughout this file, e.g. getGardssalgOrgnrWriteBlocker above) —
 * anything else is rejected before it ever reaches the UNIQUE-indexed
 * column.
 */
export function applyGardssalgSetOrgNr(
  providerId: string,
  orgNr: string | null,
  reason: string,
  sourceUrl?: string
): GardssalgSetOrgNrResult {
  const db = getDb(VERTICAL);
  const row = db
    .prepare(`SELECT id, org_nr FROM experience_providers WHERE id = ?`)
    .get(providerId) as { id: string; org_nr: string | null } | undefined;
  if (!row) return { ok: false, reason: "provider_not_found" };

  const cleanOrgNr = orgNr === null ? null : orgNr.trim();
  if (cleanOrgNr !== null && !/^\d{9}$/.test(cleanOrgNr)) {
    return { ok: false, reason: "invalid_format" };
  }
  if (cleanOrgNr !== null) {
    const conflict = db
      .prepare(`SELECT id FROM experience_providers WHERE org_nr = ? AND id != ?`)
      .get(cleanOrgNr, providerId) as { id: string } | undefined;
    if (conflict) return { ok: false, reason: "org_nr_conflict", conflicting_provider_id: conflict.id };
  }

  const oldValue = row.org_nr;
  const provenance = sourceUrl && sourceUrl.trim() ? sourceUrl.trim() : reason;

  const applyWithAudit = db.transaction(() => {
    db.prepare(
      `UPDATE experience_providers SET org_nr = @org_nr WHERE id = @id`
    ).run({ id: providerId, org_nr: cleanOrgNr });
    db.prepare(
      `INSERT INTO gardssalg_content_audit
         (id, provider_id, field_name, old_value, new_value, source_url, batch_id, changed_by, changed_at)
       VALUES (@id, @provider_id, 'org_nr', @old_value, @new_value, @source_url, NULL, 'admin', datetime('now'))`
    ).run({
      id: uuid(),
      provider_id: providerId,
      old_value: oldValue,
      new_value: cleanOrgNr,
      source_url: provenance,
    });
  });
  applyWithAudit();

  return { ok: true, old_value: oldValue, new_value: cleanOrgNr };
}

export type GardssalgSetHjemmesideResult =
  | { ok: true; old_value: string | null; new_value: string | null }
  | { ok: false; reason: "provider_not_found" };

/**
 * Directly CORRECT (or, with `hjemmeside: null`, CLEAR) a gårdssalg
 * provider's `hjemmeside` — dev-request
 * 2026-08-29-drikkeliste-remapping-og-dodkilde, §4a piece B. Structurally
 * mirrors applyGardssalgSetTerminalStatus/applyGardssalgSetOrgNr above.
 *
 * Deliberately NOT applyGardssalgProviderWebsite (fill-only, only ever
 * writes when the column is CURRENTLY BLANK) and NOT
 * applyGardssalgSetContentField (GARDSSALG_QUALITY_FIELDS covers
 * about_text/visit_text/opening_hours_text only, never hjemmeside) — both
 * checked exhaustively against this checkout before adding this function;
 * neither can overwrite an already-set wrong URL or null one out on a
 * caller-supplied value. `hjemmeside: null` is the rollback/"dead site"
 * path (§4d's "null it" rows) — same "null clears" convention as
 * applyGardssalgSetTerminalStatus/applyGardssalgSetOrgNr above.
 */
export function applyGardssalgSetHjemmeside(
  providerId: string,
  hjemmeside: string | null,
  reason: string,
  sourceUrl?: string
): GardssalgSetHjemmesideResult {
  const db = getDb(VERTICAL);
  const row = db
    .prepare(`SELECT id, hjemmeside FROM experience_providers WHERE id = ?`)
    .get(providerId) as { id: string; hjemmeside: string | null } | undefined;
  if (!row) return { ok: false, reason: "provider_not_found" };

  const oldValue = row.hjemmeside;
  const newValue = hjemmeside === null ? null : hjemmeside.trim();
  const provenance = sourceUrl && sourceUrl.trim() ? sourceUrl.trim() : reason;

  const applyWithAudit = db.transaction(() => {
    db.prepare(
      `UPDATE experience_providers SET hjemmeside = @hjemmeside WHERE id = @id`
    ).run({ id: providerId, hjemmeside: newValue });
    db.prepare(
      `INSERT INTO gardssalg_content_audit
         (id, provider_id, field_name, old_value, new_value, source_url, batch_id, changed_by, changed_at)
       VALUES (@id, @provider_id, 'hjemmeside', @old_value, @new_value, @source_url, NULL, 'admin', datetime('now'))`
    ).run({
      id: uuid(),
      provider_id: providerId,
      old_value: oldValue,
      new_value: newValue,
      source_url: provenance,
    });
  });
  applyWithAudit();

  return { ok: true, old_value: oldValue, new_value: newValue };
}

export type GardssalgAutosvarReviewQueueEntry = {
  provider_id: string;
  provider_name?: string | null;
  candidate_email: string;
  contact_email?: string | null;
  matched_phrase?: string | null;
  classification: "domain_mismatch" | "no_website_on_file";
  thread_id?: string | null;
  message_id?: string | null;
  reason?: string;
  batch_id?: string | null;
};

/**
 * Upsert one autosvar-review-queue row — same UNIQUE(provider_id)
 * refresh-on-rerun idiom as the org_nr/website queues. Backs
 * POST /admin/gardssalg-autosvar-apply's domain_mismatch/no_website_on_file
 * branch (never a direct epost write — see that route's doc comment).
 */
export function upsertGardssalgAutosvarReviewQueue(entry: GardssalgAutosvarReviewQueueEntry): void {
  const db = getDb(VERTICAL);
  db.prepare(
    `INSERT INTO gardssalg_autosvar_review_queue
       (id, provider_id, provider_name, candidate_email, contact_email, matched_phrase, classification, thread_id, message_id, reason, batch_id, created_at, updated_at)
     VALUES (@id, @provider_id, @provider_name, @candidate_email, @contact_email, @matched_phrase, @classification, @thread_id, @message_id, @reason, @batch_id, datetime('now'), datetime('now'))
     ON CONFLICT(provider_id) DO UPDATE SET
       provider_name = excluded.provider_name,
       candidate_email = excluded.candidate_email,
       contact_email = excluded.contact_email,
       matched_phrase = excluded.matched_phrase,
       classification = excluded.classification,
       thread_id = excluded.thread_id,
       message_id = excluded.message_id,
       reason = excluded.reason,
       batch_id = excluded.batch_id,
       updated_at = datetime('now')`
  ).run({
    id: uuid(),
    provider_id: entry.provider_id,
    provider_name: entry.provider_name ?? null,
    candidate_email: entry.candidate_email,
    contact_email: entry.contact_email ?? null,
    matched_phrase: entry.matched_phrase ?? null,
    classification: entry.classification,
    thread_id: entry.thread_id ?? null,
    message_id: entry.message_id ?? null,
    reason: entry.reason ?? "autosvar_redirect_candidate",
    batch_id: entry.batch_id ?? null,
  });
}

/** Removes a provider's autosvar-queue entry once the correction is resolved. */
export function clearGardssalgAutosvarReviewQueueEntry(providerId: string): void {
  const db = getDb(VERTICAL);
  db.prepare(`DELETE FROM gardssalg_autosvar_review_queue WHERE provider_id = ?`).run(providerId);
}

/** Lists all current autosvar-queue entries, newest-updated first. */
export function listGardssalgAutosvarReviewQueue(): (GardssalgAutosvarReviewQueueEntry & {
  id: string;
  created_at: string;
  updated_at: string;
})[] {
  const db = getDb(VERTICAL);
  return db
    .prepare(`SELECT * FROM gardssalg_autosvar_review_queue ORDER BY updated_at DESC`)
    .all() as (GardssalgAutosvarReviewQueueEntry & { id: string; created_at: string; updated_at: string })[];
}

// ─── Gårdssalg org_nr backfill (dev-request 2026-07-18-gardssalg-
// profilkvalitet-foer-outreach, slice 5b) ────────────────────────────────────
// Slice 4's batch report found 0/74 gårdssalg providers have org_nr set —
// this is the key slice 3's Brreg address-enrichment needs (direct-by-orgnr
// lookup), so slice 3's write path has sat idle with nothing to key off of.
// This slice backfills org_nr using Brreg's NAME-search (findOrgnumberByName,
// brreg-client.ts) purely as a CANDIDATE generator — per Daniel's binding
// identitetskrav (slice 4-GO, ordrett): "vær sikker på at man ikke krysser
// ulike agenter med data" / "ved tvil: ikke skriv". A candidate is
// auto-written ONLY when BOTH (a) Brreg's own confidence score is the
// rubric's exact-match tier (1.0 — normalised query name == normalised hit
// name, see brreg-client.ts's doc comment) AND (b) this function's own
// independent postal corroboration (isBlank-safe compare of the provider's
// existing postnummer/poststed, if any, against the hit's own postal) also
// agrees. Anything short of that — no candidate, sub-1.0 confidence, no
// existing postnummer/poststed to corroborate against, or a corroboration
// mismatch — is NEVER auto-written; the caller (the admin route) routes it
// to gardssalg_orgnr_review_queue instead. This mirrors, not duplicates,
// applyGardssalgProviderAddress's fill-only/lock-guard/audit discipline.

export type GardssalgOrgnrBackfillTarget = {
  id: string;
  navn: string;
  org_nr: string | null;
  content_source: string | null;
  postnummer: string | null;
  poststed: string | null;
  // dev-request 2026-08-23-opplevagent-drikke-selvforsyning-speiling, item 2
  // — the provider's own hjemmeside, additive so the route's domain-token
  // heuristic (pickDomainSourceForTarget, admin-rfb-brreg-selfsufficiency.ts)
  // has something to work with. experience_providers.hjemmeside already
  // exists (no migration needed) — this only widens the two SELECTs below.
  hjemmeside: string | null;
  // dev-request 2026-09-18-gardssalg-orgnr-backfill-statisk-batch — additive:
  // selectGardssalgProvidersForOrgnrBackfillRotating's keyset cursor is keyed
  // on (created_at, id), so both SELECTs below now carry it too, keeping this
  // one shared type honest for either selector's return value.
  created_at: string;
};

// Shared eligibility predicate for BOTH the legacy static selector
// (selectGardssalgProvidersForOrgnrBackfill, unchanged below) and the
// rotating selector (selectGardssalgProvidersForOrgnrBackfillRotating,
// dev-request 2026-09-18-gardssalg-orgnr-backfill-statisk-batch) — a single
// place for this WHERE clause so the two selectors' eligible-row SET can
// never silently drift apart from each other.
const GARDSSALG_ORGNR_BACKFILL_ELIGIBLE_WHERE = `
    (producer_type IS NOT NULL OR rfb_seed_source = 'rfb-seed')
    AND (org_nr IS NULL OR TRIM(org_nr) = '')
    AND (content_source IS NULL OR content_source NOT IN ('manual','claim'))
    AND (catalog_hidden IS NULL OR catalog_hidden != 1)
`;

/**
 * Auto-select gårdssalg providers eligible for an org_nr backfill attempt:
 * gårdssalg providers (producer_type set OR rfb-seed), NOT locked
 * (content_source not in manual/claim), with a blank org_nr, excluding
 * catalog_hidden=1 — same scoping convention as
 * selectGardssalgProvidersForAddressEnrichment above, just keyed on org_nr
 * instead of adresse. Ordered oldest-created first. Hard-capped at 48.
 */
export function selectGardssalgProvidersForOrgnrBackfill(limit = 48): GardssalgOrgnrBackfillTarget[] {
  const db = getDb(VERTICAL);
  const cap = Math.max(1, Math.min(48, limit));
  return db
    .prepare(
      `SELECT id, navn, org_nr, content_source, postnummer, poststed, hjemmeside, created_at
         FROM experience_providers
        WHERE ${GARDSSALG_ORGNR_BACKFILL_ELIGIBLE_WHERE}
        ORDER BY created_at ASC
        LIMIT ?`
    )
    .all(cap) as GardssalgOrgnrBackfillTarget[];
}

// ─── Rotating cursor (dev-request 2026-09-18-gardssalg-orgnr-backfill-
// statisk-batch) ─────────────────────────────────────────────────────────────
// The selector above is a static `ORDER BY created_at ASC LIMIT ?` with no
// cursor — every scheduled call with no override re-scans the SAME oldest-N
// rows forever once those rows land on one of the four structurally-
// permanent unresolved outcomes (no_brreg_candidate,
// heuristic_name_requires_postal_match, stripped_name_requires_postal_match,
// needs_human_review), since none of them self-resolve on a bare retry and
// there is nothing here to make the next call start anywhere else. See
// gardssalg_orgnr_backfill_sweep_state's own doc comment
// (database/init-experiences.ts) for the full incident context and why this
// is a KEYSET cursor (last-seen created_at+id tuple), not a plain integer
// offset (PR #863's own website-verification-sweep fix used a plain offset,
// but that sweep's cohort doesn't shrink mid-rotation the way this one does
// — a row leaving the eligible set here, because its org_nr just resolved,
// must never shift a keyset cursor the way it would silently shift an
// offset).
//
// Kept as a SEPARATE function from selectGardssalgProvidersForOrgnrBackfill
// above (which stays byte-for-byte unchanged, including its own pre-existing
// test coverage) rather than folding cursor logic into it — this endpoint
// has no existing caller anywhere (grepped this repo, including test files)
// that passes anything resembling an offset/cursor to
// POST /admin/gardssalg-orgnr-backfill, so there is no explicit-override
// contract to preserve dual-path complexity for, unlike PR #863's
// offset-accepting endpoint. The persisted cursor is used UNCONDITIONALLY
// for the route's auto-selected path; the route's separate `providerIds`
// override bypasses this function entirely (calls
// getGardssalgProviderOrgnrTarget per id instead) and so can never read or
// advance this cursor either way — see the route body,
// routes/opplevelser.ts, POST /admin/gardssalg-orgnr-backfill.
function getGardssalgOrgnrBackfillSweepCursorRow(db: ReturnType<typeof getDb>): { cursor_created_at: string | null; cursor_id: string | null } | undefined {
  return db
    .prepare(`SELECT cursor_created_at, cursor_id FROM gardssalg_orgnr_backfill_sweep_state WHERE id = 'singleton'`)
    .get() as { cursor_created_at: string | null; cursor_id: string | null } | undefined;
}

/** Absence of a row, or a NULL cursor (fresh DB, or a rotation that just
 *  wrapped after exhausting the eligible set), means "start from the
 *  beginning" — never throws. */
export function getGardssalgOrgnrBackfillSweepCursor(): { created_at: string; id: string } | null {
  const db = getDb(VERTICAL);
  const row = getGardssalgOrgnrBackfillSweepCursorRow(db);
  if (!row || row.cursor_created_at === null || row.cursor_id === null) return null;
  return { created_at: row.cursor_created_at, id: row.cursor_id };
}

/** Persist where the NEXT auto-selector call should resume. Pass `null` to
 *  wrap the rotation back to the beginning (the eligible set was exhausted
 *  this call, or as a defensive reset — see
 *  selectGardssalgProvidersForOrgnrBackfillRotating below). */
export function setGardssalgOrgnrBackfillSweepCursor(cursor: { created_at: string; id: string } | null): void {
  const db = getDb(VERTICAL);
  db.prepare(
    `INSERT INTO gardssalg_orgnr_backfill_sweep_state (id, cursor_created_at, cursor_id, updated_at)
     VALUES ('singleton', @cursor_created_at, @cursor_id, datetime('now'))
     ON CONFLICT(id) DO UPDATE SET
       cursor_created_at = excluded.cursor_created_at,
       cursor_id = excluded.cursor_id,
       updated_at = excluded.updated_at`
  ).run({
    cursor_created_at: cursor?.created_at ?? null,
    cursor_id: cursor?.id ?? null,
  });
}

/**
 * Rotating counterpart to selectGardssalgProvidersForOrgnrBackfill: same
 * eligibility predicate (GARDSSALG_ORGNR_BACKFILL_ELIGIBLE_WHERE, shared —
 * can never drift from the static selector's own eligible-row set), same
 * oldest-first tiebreak-stable ordering (created_at ASC, id ASC — the id
 * tiebreak matters here specifically because the keyset cursor below keys
 * off this exact tuple), but reads a persisted (created_at, id) cursor
 * first and only returns rows strictly AFTER it — so repeated, memoryless
 * callers (each scheduled enrichment run) advance through the whole
 * eligible set over time instead of re-scanning the same leading window
 * every run.
 *
 * Fetches `limit + 1` rows (a one-row lookahead) so it can tell "there ARE
 * more eligible rows after this page" (persist the page's last row as the
 * next cursor) apart from "this page reached the end of the eligible set"
 * (persist `null` — wrap to the beginning) WITHOUT an extra COUNT(*) query
 * and without ever leaving the persisted cursor sitting exactly on the last
 * row with nothing after it (which would otherwise cost the FOLLOWING call
 * a wasted empty page before it could detect end-of-set and wrap itself).
 *
 * Defensive self-heal: if a persisted cursor is present but yields ZERO
 * rows (the row it pointed to left the eligible set — e.g. it just got its
 * org_nr resolved — and nothing else exists after it either, a legitimate
 * mid-rotation race, not a bug), this wraps to the beginning and retries
 * ONCE rather than returning an empty batch and silently going quiet for a
 * whole scheduled run.
 */
export function selectGardssalgProvidersForOrgnrBackfillRotating(limit = 48): GardssalgOrgnrBackfillTarget[] {
  const db = getDb(VERTICAL);
  const cap = Math.max(1, Math.min(48, limit));
  const cursor = getGardssalgOrgnrBackfillSweepCursor();

  const rows = db
    .prepare(
      `SELECT id, navn, org_nr, content_source, postnummer, poststed, hjemmeside, created_at
         FROM experience_providers
        WHERE ${GARDSSALG_ORGNR_BACKFILL_ELIGIBLE_WHERE}
          AND (
            @cursor_created_at IS NULL
            OR created_at > @cursor_created_at
            OR (created_at = @cursor_created_at AND id > @cursor_id)
          )
        ORDER BY created_at ASC, id ASC
        LIMIT @fetch_limit`
    )
    .all({
      cursor_created_at: cursor?.created_at ?? null,
      cursor_id: cursor?.id ?? null,
      fetch_limit: cap + 1,
    }) as GardssalgOrgnrBackfillTarget[];

  if (rows.length === 0 && cursor) {
    setGardssalgOrgnrBackfillSweepCursor(null);
    return selectGardssalgProvidersForOrgnrBackfillRotating(limit);
  }

  const page = rows.slice(0, cap);
  const hasMore = rows.length > cap;
  const last = page[page.length - 1];
  const nextCursor = hasMore && last ? { created_at: last.created_at, id: last.id } : null;
  setGardssalgOrgnrBackfillSweepCursor(nextCursor);

  return page;
}

/**
 * Resolve an explicit providerId for the org_nr-backfill route's
 * `providerIds` override. Scoped to the gårdssalg WHERE clause only (NOT the
 * blank-org_nr/lock filters) — mirrors getGardssalgProviderAddressTarget's
 * override semantics, so an admin can force a lookup on any gårdssalg
 * provider. Unlike the address target getter, this does NOT require org_nr
 * to already be present (the whole point here is finding it).
 */
export function getGardssalgProviderOrgnrTarget(providerId: string): GardssalgOrgnrBackfillTarget | null {
  const db = getDb(VERTICAL);
  const row = db
    .prepare(
      `SELECT id, navn, org_nr, content_source, postnummer, poststed, hjemmeside, created_at
         FROM experience_providers
        WHERE id = ?
          AND (producer_type IS NOT NULL OR rfb_seed_source = 'rfb-seed')`
    )
    .get(providerId) as GardssalgOrgnrBackfillTarget | undefined;
  return row ?? null;
}

/**
 * True only when an existing, non-blank postnummer OR poststed on the
 * provider's own row agrees with the Brreg hit's own postal fields
 * (brreg_postal is a postnummer, compared exactly; poststed is compared as
 * an EXACT normalised match against the hit's own brreg_poststed field —
 * NOT a substring test against the formatted `address` display string,
 * which is unsafe: a short poststed like "Nes" or "Os" is a substring of
 * unrelated towns like "Sandnes"/"Oslo", which would have silently
 * "corroborated" an org_nr for the wrong provider — see brreg-client.ts's
 * BrregHit.brreg_poststed doc comment, added specifically to close this).
 * Returns false (never true) when the provider has NEITHER field set, or
 * when the hit has no comparable field for the one the provider does have —
 * there is nothing to corroborate against, so per Daniel's "ved tvil: ikke
 * skriv" this can never pass by absence of a signal. Exported for unit
 * tests.
 */
export function gardssalgOrgnrPostalCorroborated(
  target: { postnummer: string | null; poststed: string | null },
  hit: { brreg_postal?: string | null; brreg_poststed?: string | null }
): boolean {
  const targetPostnr = (target.postnummer || "").trim();
  const hitPostnr = (hit.brreg_postal || "").trim();
  if (targetPostnr && hitPostnr && targetPostnr === hitPostnr) return true;

  // Postnummer CONFLICT veto (integration review M2, 2026-07-19): when both
  // sides carry a postnummer and they point at different postal REGIONS
  // (different first digit), a same-named poststed elsewhere in the country
  // (Vik, Nes, Sand … recur across regions) must NOT corroborate — falling
  // through to the name check here would be exactly the wrong-entity write
  // this gate exists to prevent. Same-region mismatches (e.g. neighbouring
  // postnummer within one kommune) still fall through to the poststed check.
  if (targetPostnr && hitPostnr && targetPostnr[0] !== hitPostnr[0]) return false;

  const targetPoststed = normaliseName(target.poststed || "");
  const hitPoststed = normaliseName(hit.brreg_poststed || "");
  if (targetPoststed && hitPoststed && targetPoststed === hitPoststed) return true;

  return false;
}

/**
 * True only when Brreg's own name-match confidence is the rubric's exact-
 * match tier (1.0 — see brreg-client.ts's scoreNameMatch doc comment) AND
 * gardssalgOrgnrPostalCorroborated agrees. This is the ONLY gate that may
 * ever auto-write an org_nr — anything else must go to the review queue.
 * Exported for unit tests.
 */
export function gardssalgOrgnrAutoWriteEligible(
  target: { postnummer: string | null; poststed: string | null },
  hit: { confidence: number; brreg_postal?: string | null; brreg_poststed?: string | null }
): boolean {
  return hit.confidence === 1.0 && gardssalgOrgnrPostalCorroborated(target, hit);
}

/**
 * Apply a confirmed org_nr candidate to ONE gårdssalg provider. Same lock
 * guard + fill-only + audit/provenance discipline as
 * applyGardssalgProviderAddress: NEVER writes if the provider is locked
 * (content_source manual/claim); only writes if the row's own org_nr is
 * currently blank (a second call against an already-filled row is a no-op,
 * idempotent). Because experience_providers.org_nr is UNIQUE, this also
 * re-checks (at write time, inside the same transaction) that no OTHER
 * provider already holds this org_nr — a genuine possibility given known
 * catalog duplicates (see slice 4b's "Ciderhuset-paret" finding) — and skips
 * the write (returns []) rather than letting the UNIQUE constraint throw,
 * so a caller-side race or a stale candidate never crashes the batch loop.
 * Does NOT stamp content_source/content_evidence_url (org_nr is registry
 * metadata, not website-crawled content — same rationale as
 * applyGardssalgProviderAddress). Returns the field names actually written
 * (empty array if nothing to write).
 */
/**
 * Pure, read-only pre-check for applyGardssalgProviderOrgnr's write guards —
 * runs the exact same checks, in the exact same order, but returns a
 * distinct reason string instead of silently returning [] so a dry-run
 * caller can report the real outcome instead of assuming success. Returns
 * null when the write would be allowed to proceed.
 */
export function getGardssalgOrgnrWriteBlocker(providerId: string, orgNr: string): string | null {
  const db = getDb(VERTICAL);
  const row = db
    .prepare(`SELECT id, content_source, org_nr, field_provenance FROM experience_providers WHERE id = ?`)
    .get(providerId) as
    | { id: string; content_source: string | null; org_nr: string | null; field_provenance: string | null }
    | undefined;
  if (!row) return "provider_not_found";
  if (row.content_source === "manual" || row.content_source === "claim") return "owner_locked";

  const cleanOrgNr = (orgNr || "").trim();
  // Norwegian org numbers are exactly 9 digits — nothing else may reach the
  // UNIQUE-indexed column (also subsumes the empty-string check).
  if (!/^\d{9}$/.test(cleanOrgNr)) return "invalid_format";
  if (row.org_nr && row.org_nr.trim() !== "") return "already_filled"; // fill-only

  const conflict = db
    .prepare(`SELECT id FROM experience_providers WHERE org_nr = ? AND id != ?`)
    .get(cleanOrgNr, providerId) as { id: string } | undefined;
  if (conflict) return "org_nr_conflict";

  return null;
}

// dev-request 2026-09-16-opplevagent-orgnr-review-godkjent-men-skriving-
// avvist: getGardssalgOrgnrWriteBlocker's `already_filled`/`owner_locked`
// outcomes used to collapse into ONE generic
// `write_refused_filled_locked_or_conflict` reason at the write callsite
// (routes/opplevelser.ts's gardssalg-orgnr-review-approve), with no record
// of WHICH of the two applied, and — for `already_filled` specifically — no
// distinction between "already holds this EXACT candidate value" (nothing to
// do, safe to close out) and "holds a genuinely DIFFERENT value" (a real
// conflict that must never be silently overwritten). Measured live
// 2026-09-16: 2 of 15 stale gardssalg_orgnr_review_queue rows (Små Vesen
// Bryggeri, Atlungstad Brenneri) sat forever behind exactly this collapsed
// reason after the LLM judge had already said GODKJENN.
//
// This is a PURE, read-only differentiator — it changes NOTHING about
// whether a write happens (that is still getGardssalgOrgnrWriteBlocker's
// job, unchanged, still consulted first by every caller). It answers, for a
// row getGardssalgOrgnrWriteBlocker has already blocked, WHICH of the three
// distinct reasons the spec names actually applies:
//   "locked"   — owner-lock (content_source manual/claim) — the write must
//                NEVER be bypassed, full stop, regardless of any value.
//   "filled"   — the field already holds a value. `identical: true` when
//                that stored value is the EXACT same candidate being
//                approved (nothing to write, safe to treat as already
//                resolved); `identical: false` downgrades this, per the
//                dev-request's own taxonomy, to...
//   "conflict" — the field holds a value that genuinely DIFFERS from the
//                candidate — a real disagreement, never auto-resolved.
//
// Returns null when the row has neither an owner-lock nor an existing org_nr
// (i.e. getGardssalgOrgnrWriteBlocker's block, if any, is something OTHER
// than these two — invalid format, provider not found, or the cross-provider
// UNIQUE `org_nr_conflict` a DIFFERENT provider already holding this exact
// number — deliberately out of scope for this taxonomy, which is only about
// THIS row's own target-field fill/lock state; callers keep using
// getGardssalgOrgnrWriteBlocker's raw reason string for those).
export interface GardssalgOrgnrWriteBlockDetail {
  reason: "filled" | "locked" | "conflict";
  stored_org_nr: string | null;
  candidate_org_nr: string;
  /** Only meaningful when reason === "filled": true iff stored_org_nr === candidate_org_nr. */
  identical: boolean;
}

export function classifyGardssalgOrgnrWriteBlock(
  providerId: string,
  orgNr: string
): GardssalgOrgnrWriteBlockDetail | null {
  const db = getDb(VERTICAL);
  const row = db
    .prepare(`SELECT content_source, org_nr FROM experience_providers WHERE id = ?`)
    .get(providerId) as { content_source: string | null; org_nr: string | null } | undefined;
  if (!row) return null;
  const cleanOrgNr = (orgNr || "").trim();

  // Owner-lock checked FIRST, exactly like getGardssalgOrgnrWriteBlocker —
  // an owner-locked row is reported as locked regardless of its current
  // org_nr value (blank or filled), because the lock is what vetoes the
  // write, not the field's content.
  if (row.content_source === "manual" || row.content_source === "claim") {
    return { reason: "locked", stored_org_nr: row.org_nr ?? null, candidate_org_nr: cleanOrgNr, identical: false };
  }

  const stored = row.org_nr && row.org_nr.trim() !== "" ? row.org_nr.trim() : null;
  if (stored === null) return null; // not filled, not locked -> not this taxonomy's concern
  const identical = stored === cleanOrgNr;
  return {
    reason: identical ? "filled" : "conflict",
    stored_org_nr: stored,
    candidate_org_nr: cleanOrgNr,
    identical,
  };
}

export function applyGardssalgProviderOrgnr(
  providerId: string,
  orgNr: string,
  evidenceUrl: string,
  batchId?: string
): string[] {
  if (getGardssalgOrgnrWriteBlocker(providerId, orgNr) !== null) return [];

  const db = getDb(VERTICAL);
  const row = db
    .prepare(`SELECT id, content_source, org_nr, field_provenance FROM experience_providers WHERE id = ?`)
    .get(providerId) as
    | { id: string; content_source: string | null; org_nr: string | null; field_provenance: string | null }
    | undefined;
  if (!row) return [];

  const cleanOrgNr = (orgNr || "").trim();

  let provenance: Record<string, { source_url: string; fetched_at: string }> = {};
  if (row.field_provenance) {
    try {
      const parsed = JSON.parse(row.field_provenance);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        provenance = parsed as Record<string, { source_url: string; fetched_at: string }>;
      }
    } catch {
      /* malformed existing JSON -> treat as empty rather than clobber the write */
    }
  }
  provenance.org_nr = { source_url: evidenceUrl, fetched_at: new Date().toISOString() };

  const applyWithAudit = db.transaction(() => {
    // Fill-only guard repeated INSIDE the UPDATE's WHERE (integration review
    // N2): harmless today (synchronous read→tx, mirrors the address writer),
    // but makes the statement itself unable to clobber a concurrently-set
    // org_nr under any future multi-process deployment.
    const upd = db.prepare(
      `UPDATE experience_providers SET org_nr = @org_nr, field_provenance = @field_provenance, updated_at = datetime('now')
        WHERE id = @id AND (org_nr IS NULL OR TRIM(org_nr) = '')`
    ).run({ id: providerId, org_nr: cleanOrgNr, field_provenance: JSON.stringify(provenance) });
    if (upd.changes === 0) throw new Error("orgnr_filled_concurrently");
    db.prepare(
      `INSERT INTO gardssalg_content_audit
         (id, provider_id, field_name, old_value, new_value, source_url, batch_id, changed_by, changed_at)
       VALUES (@id, @provider_id, 'org_nr', @old_value, @new_value, @source_url, @batch_id, 'system', datetime('now'))`
    ).run({
      id: uuid(),
      provider_id: providerId,
      old_value: row.org_nr ?? null,
      new_value: cleanOrgNr,
      source_url: evidenceUrl,
      batch_id: batchId ?? null,
    });
  });
  try {
    applyWithAudit();
  } catch (e: any) {
    if (String(e?.message) === "orgnr_filled_concurrently") return [];
    throw e;
  }

  return ["org_nr"];
}

// ─── Gårdssalg Norske Destillerier medlemsliste-bekreftelse (dev-request
// 2026-08-10-veien-til-pool-berikelseskjede-og-koedrenering, Skive 3) ────────
//
// Norske Destillerier's own member list (norskedestillerier.no/medlemmer/)
// publishes each member's OWN address/postal/phone/email/website — a
// producer-owned source, but a paraply/umbrella one: the association's copy
// can be stale (67 North: the list's `www.67-north.no` doesn't answer, while
// the producer's live site publishes a different, working address). The
// route (POST /admin/gardssalg-medlemsliste-bekreft) matches members to
// EXISTING experience_providers rows by DOMAIN, never creates a row, and
// this function is the fill-only writer behind that route's `apply` gate.

export interface GardssalgMedlemslisteEnrichmentCandidate {
  adresse?: string | null;
  postnummer?: string | null;
  poststed?: string | null;
  telefon?: string | null;
  epost?: string | null;
}

/**
 * Apply a Norske Destillerier medlemsliste candidate to ONE gårdssalg
 * provider. Same lock guard as every sibling gårdssalg writer (NEVER writes
 * if content_source is 'manual'/'claim'). FILL-ONLY per field — adresse/
 * postnummer/poststed/telefon/epost are each written only if the row's
 * CURRENT value is blank; a field already populated — whether confirmed on
 * the producer's own live website or filled from any other source — is never
 * touched (AK10). This is the sole enforcement point: since a field that
 * already carries a producer-own-website value is, BY CONSTRUCTION, no
 * longer blank, the isBlank() guard below is what makes the umbrella source
 * unable to ever overwrite a fresher first-hand finding — no separate
 * "is this fresher" comparison is needed or attempted.
 *
 * telefon/epost additionally honour gardssalgContactFieldWasRolledBack (the
 * same veto applyGardssalgProviderContact already applies to those two
 * fields — an admin's earlier rollback of a bad contact value must not be
 * silently re-written by this, a different source feeding the same fields).
 * adresse/postnummer/poststed do NOT carry that veto, mirroring
 * applyGardssalgProviderAddress's own established convention for those three
 * fields (no rollback-veto check there either).
 *
 * field_provenance gets a read-modify-write merge (preserves every other
 * field's existing entry) — each written field's entry carries BOTH the
 * generic {source_url, fetched_at} shape every other gårdssalg writer here
 * uses AND the explicit {source: "norskedestillerier_medlemsliste",
 * confirmed_at} tag the dev-request asks for by name, so the write is
 * auditable/rollback-capable by the existing generic tooling (gardssalg_
 * content_audit + content-rollback) while also being self-describing about
 * which lever wrote it. Same transaction/audit shape as
 * applyGardssalgProviderAddress/applyGardssalgProviderContact — one
 * gardssalg_content_audit row per field actually written. Returns the field
 * names actually written (empty array if nothing to write).
 */
export function applyGardssalgMedlemslisteEnrichment(
  providerId: string,
  candidate: GardssalgMedlemslisteEnrichmentCandidate,
  sourceUrl: string,
  batchId?: string
): string[] {
  const db = getDb(VERTICAL);
  const row = db
    .prepare(
      `SELECT id, content_source, adresse, postnummer, poststed, telefon, epost, field_provenance
         FROM experience_providers WHERE id = ?`
    )
    .get(providerId) as
    | {
        id: string;
        content_source: string | null;
        adresse: string | null;
        postnummer: string | null;
        poststed: string | null;
        telefon: string | null;
        epost: string | null;
        field_provenance: string | null;
      }
    | undefined;
  if (!row) return [];
  if (row.content_source === "manual" || row.content_source === "claim") return [];

  function isBlank(v: unknown): boolean {
    return v === null || v === undefined || String(v).trim() === "";
  }

  const sets: string[] = [];
  const params: Record<string, unknown> = { id: providerId };
  const written: string[] = [];
  // Pre-write snapshot — captured BEFORE any write below, so the audit
  // trail's old_value is always the true pre-write value.
  const oldValues: Record<string, string | null> = {
    adresse: row.adresse,
    postnummer: row.postnummer,
    poststed: row.poststed,
    telefon: row.telefon,
    epost: row.epost,
  };

  if (isBlank(row.adresse) && candidate.adresse?.trim()) {
    sets.push("adresse = @adresse");
    params.adresse = candidate.adresse.trim();
    written.push("adresse");
  }
  if (isBlank(row.postnummer) && candidate.postnummer?.trim()) {
    sets.push("postnummer = @postnummer");
    params.postnummer = candidate.postnummer.trim();
    written.push("postnummer");
  }
  if (isBlank(row.poststed) && candidate.poststed?.trim()) {
    sets.push("poststed = @poststed");
    params.poststed = candidate.poststed.trim();
    written.push("poststed");
  }
  if (
    isBlank(row.telefon) &&
    candidate.telefon?.trim() &&
    !gardssalgContactFieldWasRolledBack(providerId, "telefon")
  ) {
    sets.push("telefon = @telefon");
    params.telefon = candidate.telefon.trim();
    written.push("telefon");
  }
  if (
    isBlank(row.epost) &&
    candidate.epost?.trim() &&
    !gardssalgContactFieldWasRolledBack(providerId, "epost")
  ) {
    sets.push("epost = @epost");
    params.epost = candidate.epost.trim();
    written.push("epost");
  }

  if (sets.length === 0) return [];

  sets.push("updated_at = datetime('now')");

  // ── field_provenance merge (read-modify-write, preserves other fields) ──
  let provenance: Record<string, Record<string, unknown>> = {};
  if (row.field_provenance) {
    try {
      const parsed = JSON.parse(row.field_provenance);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        provenance = parsed as Record<string, Record<string, unknown>>;
      }
    } catch {
      /* malformed existing JSON -> treat as empty rather than clobber the write */
    }
  }
  const confirmedAt = new Date().toISOString();
  for (const f of written) {
    provenance[f] = {
      source_url: sourceUrl,
      fetched_at: confirmedAt,
      source: "norskedestillerier_medlemsliste",
      confirmed_at: confirmedAt,
    };
  }
  sets.push("field_provenance = @field_provenance");
  params.field_provenance = JSON.stringify(provenance);

  const applyWithAudit = db.transaction(() => {
    db.prepare(`UPDATE experience_providers SET ${sets.join(", ")} WHERE id = @id`).run(params);
    const insertAudit = db.prepare(
      `INSERT INTO gardssalg_content_audit
         (id, provider_id, field_name, old_value, new_value, source_url, batch_id, changed_by, changed_at)
       VALUES (@id, @provider_id, @field_name, @old_value, @new_value, @source_url, @batch_id, 'system', datetime('now'))`
    );
    for (const f of written) {
      insertAudit.run({
        id: uuid(),
        provider_id: providerId,
        field_name: f,
        old_value: oldValues[f] ?? null,
        new_value: (params[f] as string | undefined) ?? null,
        source_url: sourceUrl,
        batch_id: batchId ?? null,
      });
    }
  });
  applyWithAudit();

  return written;
}

export interface GardssalgMedlemslisteMatchCandidate {
  id: string;
  navn: string;
  hjemmeside: string | null;
  content_source: string | null;
}

const GS_MEDLEM_MATCH_COLUMNS = `id, navn, hjemmeside, content_source`;

/**
 * Auto-select the gårdssalg provider universe for the medlemsliste-bekreft
 * route's cohort (no `providerIds`) mode. Same "gårdssalg providers"
 * predicate every sibling selector in this file uses (producer_type set OR
 * rfb-seed), and — mirroring the gardssalg-veien-til-pool review fix-up
 * (finding 1) — excludes the synthetic producer_type='test-gardssalg'
 * canary row and catalog_hidden=1 rows from the AUTOMATIC cohort, so a sweep
 * can never touch either; an explicit providerIds call still can (see
 * getGardssalgProviderMedlemslisteTarget below), the same deliberate-act
 * distinction gardssalg-veien-til-pool draws. Unlike the address/orgnr
 * backfill selectors, this does NOT filter on any field already being
 * blank — matching is by DOMAIN (against whatever `hjemmeside` the row
 * already holds, or lack of one for the name-only tier), and per-field
 * fill-only is enforced downstream by applyGardssalgMedlemslisteEnrichment
 * itself. No limit/cap: the gårdssalg population is ~48 rows total (see
 * GS_CR_HARD_CAP's own comment), a single indexed scan.
 */
export function selectGardssalgProvidersForMedlemslisteMatch(): GardssalgMedlemslisteMatchCandidate[] {
  const db = getDb(VERTICAL);
  return db
    .prepare(
      `SELECT ${GS_MEDLEM_MATCH_COLUMNS}
         FROM experience_providers
        WHERE (producer_type IS NOT NULL OR rfb_seed_source = 'rfb-seed')
          AND (producer_type IS NULL OR producer_type != 'test-gardssalg')
          AND (catalog_hidden IS NULL OR catalog_hidden != 1)
        ORDER BY created_at ASC`
    )
    .all() as GardssalgMedlemslisteMatchCandidate[];
}

/**
 * Resolve an explicit providerId for the medlemsliste-bekreft route's
 * `providerIds` override — scoped to the gårdssalg predicate only (NOT the
 * test-canary/catalog_hidden exclusions above), mirroring
 * getGardssalgProviderAddressTarget's own override semantics: an admin
 * naming a specific row is a deliberate act, categorically different from an
 * automated sweep picking it up incidentally.
 */
export function getGardssalgProviderMedlemslisteTarget(providerId: string): GardssalgMedlemslisteMatchCandidate | null {
  const db = getDb(VERTICAL);
  const row = db
    .prepare(
      `SELECT ${GS_MEDLEM_MATCH_COLUMNS}
         FROM experience_providers
        WHERE id = ? AND (producer_type IS NOT NULL OR rfb_seed_source = 'rfb-seed')`
    )
    .get(providerId) as GardssalgMedlemslisteMatchCandidate | undefined;
  return row ?? null;
}

/**
 * True when this provider's LATEST org_nr audit row is a rollback (an admin
 * deliberately undid an earlier backfill). The backfill route treats such
 * rows as review-only (integration review M3): without this, the same
 * deterministic Brreg answer would silently re-write the very org_nr a human
 * just rolled back on the next scheduled run — an undo that un-undoes
 * itself. Exported for tests.
 */
export function gardssalgOrgnrWasRolledBack(providerId: string): boolean {
  return gardssalgContactFieldWasRolledBack(providerId, "org_nr");
}

/**
 * Generalisering av gardssalgOrgnrWasRolledBack til vilkårlig felt (2026-07-31,
 * lokal#438-review B1): en rollback nuller feltet, som gjør raden kvalifisert
 * for fill-only-selektorene igjen — uten denne sjekken ville neste kjøring
 * stille re-skrevet nøyaktig verdien et menneske nettopp rullet tilbake («an
 * undo that un-undoes itself», org_nr-presedensens egne ord). Konsumeres av
 * applyGardssalgProviderContact per felt (dekker både contact-extraction og
 * Brreg-backfill i ett choke point) i tillegg til org_nr-wrapperen over.
 * NB: kun EKSAKT feltnavn fra kallere — aldri brukerinput rett inn her.
 */
export function gardssalgContactFieldWasRolledBack(providerId: string, fieldName: string): boolean {
  const db = getDb(VERTICAL);
  const latest = db
    .prepare(
      `SELECT source_url FROM gardssalg_content_audit
        WHERE provider_id = ? AND field_name = ?
        ORDER BY rowid DESC LIMIT 1`
    )
    .get(providerId, fieldName) as { source_url: string | null } | undefined;
  return !!latest && latest.source_url === GARDSSALG_ROLLBACK_MARKER;
}

export type GardssalgOrgnrReviewQueueEntry = {
  provider_id: string;
  provider_name?: string | null;
  candidate_orgnr?: string | null;
  candidate_name?: string | null;
  candidate_confidence?: number | null;
  candidate_address?: string | null;
  // dev-request 2026-08-23-opplevagent-drikke-selvforsyning-speiling, item 2
  // — which candidate-generation strategy produced this row's candidate
  // (mirrors admin-agents.ts's own agents_org_nr_review_queue.candidate_source
  // convention). Additive/optional, defaults null so every existing caller
  // (which never passes it) is unaffected. NOT YET persisted to a DB column
  // — gardssalg_orgnr_review_queue predates this tag and adding the column
  // is a schema/migration change out of scope for this slice (both columns
  // this slice touches, experience_providers.hjemmeside and the written
  // org_nr itself, already exist) — the value still flows all the way to
  // this call so a future migration only needs to add the column, and it is
  // already surfaced for observability via the route's own live response
  // (`changed[]`'s candidate_source field).
  candidate_source?: string | null;
  reason: string;
  batch_id?: string | null;
};

/**
 * Upsert (INSERT OR REPLACE, keyed on provider_id's UNIQUE constraint) one
 * gardssalg_orgnr_review_queue row — a re-run of the backfill route
 * overwrites a provider's prior review-queue entry rather than accumulating
 * duplicates, same "refresh, don't pile up" idiom as hanen_unmatched_members
 * (init.ts). `id` is preserved across an upsert only when the row doesn't
 * already exist (fresh uuid); an existing row keeps its own id via ON
 * CONFLICT, so foreign references (none exist yet) would remain stable.
 */
export function upsertGardssalgOrgnrReviewQueue(entry: GardssalgOrgnrReviewQueueEntry): void {
  const db = getDb(VERTICAL);
  db.prepare(
    `INSERT INTO gardssalg_orgnr_review_queue
       (id, provider_id, provider_name, candidate_orgnr, candidate_name, candidate_confidence,
        candidate_address, reason, batch_id, created_at, updated_at)
     VALUES (@id, @provider_id, @provider_name, @candidate_orgnr, @candidate_name, @candidate_confidence,
             @candidate_address, @reason, @batch_id, datetime('now'), datetime('now'))
     ON CONFLICT(provider_id) DO UPDATE SET
       provider_name = excluded.provider_name,
       candidate_orgnr = excluded.candidate_orgnr,
       candidate_name = excluded.candidate_name,
       candidate_confidence = excluded.candidate_confidence,
       candidate_address = excluded.candidate_address,
       reason = excluded.reason,
       batch_id = excluded.batch_id,
       updated_at = datetime('now')`
  ).run({
    id: uuid(),
    provider_id: entry.provider_id,
    provider_name: entry.provider_name ?? null,
    candidate_orgnr: entry.candidate_orgnr ?? null,
    candidate_name: entry.candidate_name ?? null,
    candidate_confidence: entry.candidate_confidence ?? null,
    candidate_address: entry.candidate_address ?? null,
    reason: entry.reason,
    batch_id: entry.batch_id ?? null,
    // candidate_source: not bound into the SQL above (no column yet — see
    // GardssalgOrgnrReviewQueueEntry's own doc comment) — better-sqlite3
    // silently ignores extra bind-object properties that aren't referenced
    // by name in the prepared statement, so passing it here is a harmless
    // no-op today and costs nothing to keep once a migration adds the
    // column.
    candidate_source: entry.candidate_source ?? null,
  });
}

/** Removes a provider's review-queue entry — called once org_nr is actually
 * resolved for it (by a later auto-write, or a human filling it in some
 * other way), so the queue only ever reflects CURRENTLY-unresolved
 * providers. Never throws if no row exists. */
export function clearGardssalgOrgnrReviewQueueEntry(providerId: string): void {
  const db = getDb(VERTICAL);
  db.prepare(`DELETE FROM gardssalg_orgnr_review_queue WHERE provider_id = ?`).run(providerId);
}

/** Lists all current review-queue entries, newest-updated first. Read-only,
 * backs GET /admin/gardssalg-orgnr-review-queue.
 *
 * dev-request 2026-09-16-opplevagent-orgnr-review-godkjent-men-skriving-
 * avvist, AC1: a `conflict`/`locked` row must surface BOTH values it needs
 * a human to weigh — the candidate (already a column on this table,
 * `candidate_orgnr`) and the CURRENTLY STORED value on the provider's own
 * row, which this table itself never carries. `stored_org_nr` is therefore
 * a fresh LEFT JOIN against experience_providers on every call — never
 * cached on the queue row itself, so it always reflects the provider's
 * live org_nr rather than a snapshot that could go stale the moment
 * anything else writes that field. Additive: every pre-existing caller of
 * this function ignores the extra key and is unaffected. */
export function listGardssalgOrgnrReviewQueue(): (GardssalgOrgnrReviewQueueEntry & {
  id: string;
  created_at: string;
  updated_at: string;
  stored_org_nr: string | null;
})[] {
  const db = getDb(VERTICAL);
  return db
    .prepare(
      `SELECT q.*, ep.org_nr AS stored_org_nr
         FROM gardssalg_orgnr_review_queue q
         LEFT JOIN experience_providers ep ON ep.id = q.provider_id
        ORDER BY q.updated_at DESC`
    )
    .all() as (GardssalgOrgnrReviewQueueEntry & {
    id: string;
    created_at: string;
    updated_at: string;
    stored_org_nr: string | null;
  })[];
}

// The catalog's display names often carry a "— Sted" suffix ("Ægir Bryggeri —
// Flåm") that Brreg registry names never have; searching/scoring with the
// suffix attached demotes a genuinely exact company-name match to the
// first-token 0.8x tier — which under the auto-write gate above means the row
// needlessly lands in the review queue instead of auto-filling. Strips a
// SPACED dash segment only (em/en/hyphen with whitespace on both sides), so
// inner compound hyphens ("Saft- og Siderfabrikk") are untouched. Pure +
// exported for tests; wired into the backfill route's findOrgnumberByName
// call (slice 5d integration round).
export function gardssalgSearchName(navn: string): string {
  return (navn || "")
    .split(/\s+[—–-]\s+/)[0]
    .replace(/\s+/g, " ")
    .trim();
}

// ─── Gårdssalg shared-domain guard (dev-request 2026-07-18-gardssalg-
//     profilkvalitet-foer-outreach, slice 5d) ────────────────────────────────
//
// Slice 4b's post-apply audit caught Daniel's exact feared incident live: a
// provider whose `hjemmeside` points at its hanen.no DIRECTORY page got
// about/visit text describing a DIFFERENT member farm, because
// crFetchGardssalgContent crawls sub-pages from the HOST ROOT — on a shared
// directory domain that root serves other entities' content. Guard, applied
// by the content-refresh route before any fetch:
//   (a) the CURATED directory/aggregator host classifier from
//       cross-source-validator.ts (dev-request 2026-07-19-agg-website-leak —
//       hanen.no, siderruta.no, visitnorway, gulesider/proff/1881, the
//       *.hanen.no-style family suffixes, …) — one source of truth, not a
//       second hand-rolled list;
//   (b) a visit*-DMO prefix rule ON TOP: cross-source-validator deliberately
//       refuses to pattern-match tourism boards because ITS action
//       (NULLing a hjemmeside) is irreversible — here the action is
//       "skip content-writes this run" (fully reversible), so the
//       fail-closed pattern is the right trade for gårdssalg text safety;
//   (c) an automatic red flag when the SAME host serves more than one
//       provider's hjemmeside in this catalog — no fixed list can know every
//       shared domain, but a host with 2+ providers is by definition not one
//       producer's own site. (The Ciderhuset/Balholm duplicate-provider pair
//       is the known benign hit of (c) — correct outcome: excluded from
//       automated TEXT writes until the dedup resolves, since the crawl
//       cannot know which row the content belongs to.)
// Excluded providers are reported (never silently dropped) and land on the
// outreach-hook list — a producer fixing their hjemmeside via claim is the
// durable fix.

/** Pure host-level rule — exported for tests. */
export function gardssalgSharedDomainReason(host: string | null): string | null {
  if (!host) return null;
  const h = host.toLowerCase().replace(/^www\./, "");
  if (isDirectoryOrAggregatorHost(h)) return "blocklisted_directory_domain";
  if (/^visit[a-z0-9-]*\.(no|com)$/.test(h)) return "dmo_visit_domain";
  // Måling 2026-07-30 (wdv2-kjøringen): to feiltreff-klasser som passerte
  // navn+sted-beviset — regionale smaks-DMO-er utenfor visit*-mønsteret
  // (tastehardanger.com foreslått som Måge Siders hjemmeside) og
  // hobbyblogger (*.blog foreslått for Borøy Ciderhus). En blogg-TLD er
  // aldri en produsents hjemmeside.
  if (/^taste[a-z0-9-]*\.(no|com)$/.test(h)) return "dmo_taste_domain";
  if (h.endsWith(".blog")) return "blog_tld_host";
  return null;
}

// ─── Social-media exclusion (dev-request 2026-07-21-gardssalg-soekebasert-
//     nettsidefunn) ─────────────────────────────────────────────────────────
//
// Search-based candidate generation (below) commonly turns up a producer's
// Facebook/Instagram page rather than a real homepage — very common for
// small Norwegian gårdssalg producers who have no website at all. facebook.com
// and instagram.com already trip isDirectoryOrAggregatorHost (they're in
// KNOWN_DIRECTORY_HOSTS), so they were already blocked from ever being
// proposed as a homepage — but that generic "blocklisted_directory_domain"
// reason doesn't tell the reviewer/operator that this specific host is a
// social profile (a genuinely useful "found the producer, but not a
// homepage" signal) rather than an unrelated tourism/aggregator directory.
// This gives that a dedicated, more specific reason, checked BEFORE the
// generic directory check. A small curated list — kept separate from
// KNOWN_DIRECTORY_HOSTS on purpose (that set is the single source of truth
// for "never a producer's own site"; this one is only about NAMING the
// social-media subset of it for reporting).
const SOCIAL_MEDIA_HOSTS: ReadonlySet<string> = new Set([
  "facebook.com",
  "instagram.com",
  "tiktok.com",
  "twitter.com",
  "x.com",
  "youtube.com",
  "linkedin.com",
  "pinterest.com",
  "snapchat.com",
]);

/** Pure host-level rule — exported for tests. Suffix-walks like
 * isDirectoryOrAggregatorHost so e.g. "m.facebook.com" / "business.facebook.com"
 * also match, not just the bare eTLD+1. */
export function gardssalgSocialMediaHostReason(host: string | null): string | null {
  if (!host) return null;
  const h = host.toLowerCase().replace(/^www\./, "").replace(/\.$/, "");
  const labels = h.split(".").filter(Boolean);
  for (let i = 0; i + 2 <= labels.length; i++) {
    if (SOCIAL_MEDIA_HOSTS.has(labels.slice(i).join("."))) return "social_media_host";
  }
  return null;
}

/** Combined pre-fetch exclusion reason for a website-discovery candidate host
 * (social-media checked first — a more specific/useful reason than the
 * generic directory one for hosts that happen to be in both). Exported for
 * tests; the route uses this single entry point for BOTH the initial
 * candidate host and the post-redirect final-host re-check, so social and
 * directory/DMO exclusion apply identically at both points. */
export function gardssalgWebsiteHostExclusionReason(host: string | null): string | null {
  return gardssalgSocialMediaHostReason(host) ?? gardssalgSharedDomainReason(host);
}

/**
 * Catalog-wide shared-domain map: host → number of gårdssalg providers whose
 * hjemmeside lives on it. One cheap full scan (the catalog is two-digit
 * sized) per refresh request — no caching, so a just-corrected hjemmeside
 * takes effect immediately.
 */
export function gardssalgSharedHostCounts(): Map<string, number> {
  const db = getDb(VERTICAL);
  // Hidden rows ARE counted (komplett-foer-synlig, 2026-07-19): the NACE
  // landing plan parks whole discovery batches as catalog_hidden while they
  // are enriched, and a contamination guard that cannot see the very rows
  // being enriched is blind exactly when it matters. The one row that must
  // NOT count is the booking-flyt test provider — excluded by its stable
  // producer_type marker instead of the old catalog_hidden!=1 clause (which
  // silently excluded every hidden real row along with it).
  const rows = db
    .prepare(
      `SELECT hjemmeside FROM experience_providers
        WHERE (producer_type IS NOT NULL OR rfb_seed_source = 'rfb-seed')
          AND hjemmeside IS NOT NULL AND TRIM(hjemmeside) != ''
          AND (producer_type IS NULL OR producer_type != 'test-gardssalg')`
    )
    .all() as Array<{ hjemmeside: string }>;
  const counts = new Map<string, number>();
  for (const r of rows) {
    const h = hostFromUrlLike(r.hjemmeside);
    if (h) counts.set(h, (counts.get(h) || 0) + 1);
  }
  return counts;
}

/**
 * Full exclusion decision for one provider's hjemmeside, given the catalog
 * host counts. Returns null when the host is fine, or a machine-readable
 * reason ("blocklisted_directory_domain" | "dmo_visit_domain" |
 * "shared_host_multiple_providers").
 */
export function gardssalgContentExclusionReason(
  hjemmeside: string | null | undefined,
  hostCounts: Map<string, number>
): string | null {
  const host = hostFromUrlLike(hjemmeside || "");
  if (!host) return null;
  const listed = gardssalgSharedDomainReason(host);
  if (listed) return listed;
  if ((hostCounts.get(host) || 0) > 1) return "shared_host_multiple_providers";
  return null;
}

// ─── Gårdssalg NACE discovery support (dev-request 2026-07-19-brreg-nace-
//     drikkeprodusenter) ─────────────────────────────────────────────────────

// Brreg registry names are UPPERCASE with a trailing org-form suffix
// ("67 NORTH DISTILLERY AS"); the catalog shows human display names
// ("67 North Distillery"). Deterministic transform: strip trailing org-form
// tokens, then title-case — digits kept verbatim, Norwegian small words
// lowercased unless first. Pure + exported for tests.
const BRREG_ORG_SUFFIX_TOKENS = new Set(["as", "asa", "ans", "da", "enk", "sa", "ba", "nuf", "iks", "kf"]);
const NORWEGIAN_SMALL_WORDS = new Set(["og", "i", "på", "av", "med", "for", "til", "fra"]);
export function brregDisplayName(brregNavn: string): string {
  const tokens = (brregNavn || "").trim().split(/\s+/).filter(Boolean);
  while (tokens.length > 1 && BRREG_ORG_SUFFIX_TOKENS.has(tokens[tokens.length - 1].toLowerCase())) {
    tokens.pop();
  }
  return tokens
    .map((t, i) => {
      const lower = t.toLowerCase();
      if (/^\d+$/.test(t)) return t;
      if (i > 0 && NORWEGIAN_SMALL_WORDS.has(lower)) return lower;
      return lower
        .split("-")
        .map((part) => (part ? part.charAt(0).toUpperCase() + part.slice(1) : part))
        .join("-");
    })
    .join(" ");
}

/**
 * Name-dedup basis for NACE discovery: every existing gårdssalg row's
 * id/navn/org_nr (INCLUDING catalog_hidden — a discovery candidate matching
 * the hidden test provider must still be treated as a duplicate, never
 * re-created as a visible row).
 */
export function listGardssalgNameDedupRows(): Array<{ id: string; navn: string; org_nr: string | null; kommune: string | null }> {
  const db = getDb(VERTICAL);
  return db
    .prepare(
      `SELECT id, navn, org_nr, kommune FROM experience_providers
        WHERE (producer_type IS NOT NULL OR rfb_seed_source = 'rfb-seed')`
    )
    .all() as Array<{ id: string; navn: string; org_nr: string | null; kommune: string | null }>;
}

// ─── Gårdssalg website discovery (dev-request 2026-07-19-gardssalg-nye-
//     agenter-komplett-foer-synlig, skive B) ─────────────────────────────────
//
// Most NACE-discovered rows carry no hjemmeside in Brreg, and the whole
// enrichment chain (content-refresh → 5a rewrite → 5c products) is source-
// based: no website, nothing to enrich from. This block generates candidate
// websites deterministically (domain patterns derived from the provider's own
// name), verifies OWNERSHIP evidence on the fetched page (the provider's
// org_nr, or its exact name together with its kommune/poststed), and parks
// verified candidates in gardssalg_website_review_queue — hjemmeside is NEVER
// written directly by discovery. Daniel's binding identity rule (2026-07-19)
// applies doubly to source selection: a wrong homepage would poison every
// downstream field write, so adoption always goes through the human-approved
// lever (POST /admin/gardssalg-website-review-approve).

export type GardssalgWebsiteDiscoveryTarget = {
  id: string;
  navn: string;
  org_nr: string | null;
  kommune: string | null;
  poststed: string | null;
  content_source: string | null;
  // dev-request 2026-07-21-gardssalg-soekebasert-nettsidefunn — optional
  // keyword appended to the search-based candidate query (e.g. "bryggeri").
  producer_type: string | null;
  // v2 (Daniels retning 2026-07-30): «finne informasjon vi har som passer
  // overens (ikke bare navn)» — the provider's OWN registered contact data
  // become ownership-evidence signals a candidate page can be checked
  // against. All nullable; a missing value is simply a signal that cannot
  // fire, never a verification failure.
  telefon: string | null;
  mobil: string | null;
  adresse: string | null;
  postnummer: string | null;
};

/**
 * Auto-select gårdssalg providers eligible for website discovery: blank
 * hjemmeside, not manual/claim-locked, not the test provider. Deliberately
 * does NOT filter catalog_hidden — the komplett-foer-synlig plan parks whole
 * discovery batches hidden precisely while this machinery runs on them.
 * Never-attempted rows first, then oldest attempt (website_discovery_
 * attempted_at — its own stamp, see init-experiences.ts), then oldest row.
 */
export function selectGardssalgProvidersForWebsiteDiscovery(limit = 16): GardssalgWebsiteDiscoveryTarget[] {
  const db = getDb(VERTICAL);
  const cap = Math.max(1, Math.min(48, limit));

  // Skive 1 (dev-request 2026-08-17-forsyningskjede-samarbeid-og-
  // kvalitetsoppdatering): providers explicitly handed to discovery by the
  // sweep/berikelse pipelines (provider_work_queue, to_system='discovery')
  // go FIRST, in the queue's own requested_at order — before falling back to
  // the normal oldest-first rotation below. A queue-pending provider that no
  // longer meets the eligibility filters (already has a hjemmeside, got
  // locked, etc.) is simply not returned here; its queue row is left alone
  // for a later cycle to re-evaluate, not resolved/touched by this selector.
  const pending = listPendingProviderWorkQueue("discovery", cap);
  const queueTargets: GardssalgWebsiteDiscoveryTarget[] = [];
  if (pending.length > 0) {
    // A provider can legitimately have more than one unresolved queue row
    // targeting discovery (idempotency key is provider_id+to_system+reason,
    // e.g. missing_source then evidence_url_rejected before either
    // resolves) — dedupe here so the same provider isn't pushed into
    // queueTargets twice, which would waste a discovery slot/tier-2 lookup
    // on a repeat instead of a distinct provider. Set preserves first-seen
    // (i.e. queue requested_at) order.
    const pendingIds = [...new Set(pending.map((p) => p.provider_id))];
    const placeholders = pendingIds.map(() => "?").join(", ");
    const eligibleRows = db
      .prepare(
        `SELECT id, navn, org_nr, kommune, poststed, content_source, producer_type,
                telefon, mobil, adresse, postnummer
           FROM experience_providers
          WHERE (producer_type IS NOT NULL OR rfb_seed_source = 'rfb-seed')
            AND (hjemmeside IS NULL OR TRIM(hjemmeside) = '')
            AND (content_source IS NULL OR content_source NOT IN ('manual', 'claim'))
            AND (producer_type IS NULL OR producer_type != 'test-gardssalg')
            AND id IN (${placeholders})`
      )
      .all(...pendingIds) as GardssalgWebsiteDiscoveryTarget[];
    const eligibleById = new Map(eligibleRows.map((r) => [r.id, r]));
    // Preserve the queue's own requested_at order (SQL's IN(...) does not
    // guarantee row order matches the placeholder list).
    for (const providerId of pendingIds) {
      const row = eligibleById.get(providerId);
      if (row) queueTargets.push(row);
    }
  }

  const remaining = cap - queueTargets.length;
  let rotationTargets: GardssalgWebsiteDiscoveryTarget[] = [];
  if (remaining > 0) {
    const excludeIds = queueTargets.map((t) => t.id);
    const excludeClause = excludeIds.length > 0 ? `AND id NOT IN (${excludeIds.map(() => "?").join(", ")})` : "";
    rotationTargets = db
      .prepare(
        `SELECT id, navn, org_nr, kommune, poststed, content_source, producer_type,
                telefon, mobil, adresse, postnummer
           FROM experience_providers
          WHERE (producer_type IS NOT NULL OR rfb_seed_source = 'rfb-seed')
            AND (hjemmeside IS NULL OR TRIM(hjemmeside) = '')
            AND (content_source IS NULL OR content_source NOT IN ('manual', 'claim'))
            AND (producer_type IS NULL OR producer_type != 'test-gardssalg')
            ${excludeClause}
          ORDER BY (website_discovery_attempted_at IS NOT NULL), website_discovery_attempted_at ASC, created_at ASC
          LIMIT ?`
      )
      .all(...excludeIds, remaining) as GardssalgWebsiteDiscoveryTarget[];
  }

  return [...queueTargets, ...rotationTargets].slice(0, cap);
}

/** Explicit-target resolver for the route's providerIds override — gårdssalg-
 * scoped and test-provider-excluded like the selector, but NOT filtered on
 * blank hjemmeside/locks (those are decided and reported by the route). */
export function getGardssalgWebsiteDiscoveryTarget(providerId: string): (GardssalgWebsiteDiscoveryTarget & { hjemmeside: string | null }) | null {
  const db = getDb(VERTICAL);
  const row = db
    .prepare(
      `SELECT id, navn, org_nr, kommune, poststed, content_source, producer_type, hjemmeside,
              telefon, mobil, adresse, postnummer
         FROM experience_providers
        WHERE id = ?
          AND (producer_type IS NOT NULL OR rfb_seed_source = 'rfb-seed')
          AND (producer_type IS NULL OR producer_type != 'test-gardssalg')`
    )
    .get(providerId) as (GardssalgWebsiteDiscoveryTarget & { hjemmeside: string | null }) | undefined;
  return row ?? null;
}

/**
 * Deterministic candidate hosts from the provider's own display name: the
 * «— Sted»-pruned name, org-form suffix dropped, in the two common Norwegian
 * domain transliterations (ø→o/å→a and ø→oe/å→aa; æ→ae in both), each as
 * joined and hyphenated labels under .no. Max 10, degenerate labels (<4 or
 * >63 chars) dropped. Pure — exported for tests.
 */
export function gardssalgWebsiteCandidateHosts(navn: string): string[] {
  const tokens = gardssalgSearchName(navn).toLowerCase().split(/\s+/).filter(Boolean);
  while (tokens.length > 1 && BRREG_ORG_SUFFIX_TOKENS.has(tokens[tokens.length - 1])) tokens.pop();

  const translit1 = (t: string) => t.replace(/æ/g, "ae").replace(/ø/g, "o").replace(/å/g, "a");
  const translit2 = (t: string) => t.replace(/æ/g, "ae").replace(/ø/g, "oe").replace(/å/g, "aa");
  const asciiClean = (t: string) => t.replace(/[^a-z0-9]/g, "");
  const variants = [tokens.map(translit1), tokens.map(translit2)];

  const hosts: string[] = [];
  const addHost = (label: string, tld: string) => {
    if (label.length < 4 || label.length > 63) return;
    const host = `${label}.${tld}`;
    if (!hosts.includes(host)) hosts.push(host);
  };

  for (const v of variants) {
    const clean = v.map(asciiClean).filter(Boolean);
    if (clean.length === 0) continue;
    addHost(clean.join(""), "no");
    addHost(clean.join("-"), "no");
  }
  // v2: breweries in particular brand on .com (measured 2026-07-30: 7 Fjell
  // Bryggeri's real site is 7fjellbryggeri.com — tier 1 guessed only .no and
  // missed it). One .com per transliteration, joined label only, appended
  // AFTER the .no guesses so the cheaper national TLD is still tried first.
  for (const v of variants) {
    const clean = v.map(asciiClean).filter(Boolean);
    if (clean.length === 0) continue;
    addHost(clean.join(""), "com");
  }
  // v3: three more free guesses, added AFTER v1/v2 so the cheaper/likelier
  // ones are still tried first — (a) one punycode/IDN guess for the small
  // number of producers who registered the actual diacritic domain (placed
  // immediately after the base v1/v2 sources — NOT last — so it isn't
  // starved out by slice(0, 10) once the first-word and ø→oe-alone sources
  // below add their own entries for realistic 3+ token names; see the
  // CHANGES-REQUESTED fix-up for the "Blåbær Gård Bryggeri" repro that
  // dropped it when it was appended last); (b) first-word-only (e.g.
  // "Torgersen Gård" often really lives at torgersen.no, not
  // torgersengard.no); (c) an ø→oe-alone label with å/æ left as raw
  // diacritics that the ascii-strip below silently drops, a genuinely
  // different shape from v1/v2.
  {
    // The punycode candidate is built from the RAW joined tokens (so
    // diacritics survive into the IDNA encoding step below), not through
    // asciiClean — asciiClean strips non a-z0-9 characters, which would
    // strip out æ/ø/å themselves and defeat the point of this source.
    // Because the input isn't punctuation-stripped, domainToASCII (WHATWG
    // non-strict) can pass stray ASCII punctuation (e.g. "&", "'") through
    // into the encoded label verbatim instead of rejecting it — so the
    // encoded label is validated as a legal DNS label (ASCII
    // letters/digits/hyphens only) AFTER encoding. The >=4 floor is still
    // applied to the RAW label first (same "is this a meaningful name at
    // all" floor every other source in this function applies, e.g. addHost),
    // but the <=63 DNS-octet ceiling is checked on the ENCODED label, since
    // punycode encoding is always longer than its diacritic input and can
    // cross the 63-octet wire limit even when the raw label was well within
    // it — the raw label alone can't tell you whether the encoded form is a
    // legal DNS label.
    const rawLabel = tokens.join("");
    if (rawLabel.length >= 4) {
      const rawHost = `${rawLabel}.no`;
      const punycodeHost = (require("node:url") as typeof import("node:url")).domainToASCII(rawHost);
      // domainToASCII (WHATWG non-strict) does not fail-closed on a forbidden
      // host code point (/, \, ?, #, etc.) — it silently TRUNCATES the string
      // at that character instead of rejecting it. A dot-like separator
      // (ASCII "." or a Unicode dot-equivalent such as U+3002/U+FF0E/U+FF61,
      // which IDNA/UTS-46 also treats as a label boundary) preceding the
      // truncating character can leave a truncated remainder that still
      // splits into exactly two labels by coincidence, with the second label
      // fully producer-name-controlled and never validated (round 3 finding,
      // see the Grep 4c failure report). A split().length === 2 check can be
      // fooled this way regardless of which forbidden character truncated
      // the string, so instead require the WHOLE encoded host to match
      // "<xn-- label>.no" anchored start-to-end — no truncation can produce a
      // string that still ends in a literal ".no" with nothing following it.
      const encodedLabel = punycodeHost.split(".")[0] || "";
      if (
        punycodeHost &&
        punycodeHost !== rawHost &&
        /^xn--[a-z0-9-]+\.no$/i.test(punycodeHost) &&
        encodedLabel.length <= 63 &&
        !hosts.includes(punycodeHost)
      ) {
        hosts.push(punycodeHost);
      }
    }
  }
  if (tokens.length > 1) {
    for (const translit of [translit1, translit2]) {
      addHost(asciiClean(translit(tokens[0])), "no");
    }
  }
  {
    const clean = tokens.map((t) => asciiClean(t.replace(/ø/g, "oe"))).filter(Boolean);
    if (clean.length > 0) {
      addHost(clean.join(""), "no");
      addHost(clean.join("-"), "no");
    }
  }

  return hosts.slice(0, 10);
}

// ─── Gårdssalg search-based website-discovery candidates (dev-request
//     2026-07-21-gardssalg-soekebasert-nettsidefunn) ───────────────────────
//
// The name-based domain guess above almost never matches a Norwegian
// producer's real brand domain (a live 20-row test scored 0/20 verified). It
// is kept as a free, zero-cost first tier (no API call, tried before we ever
// spend a paid search) — see the route's doc comment for the full tier-1/
// tier-2 rationale. This block adds the tier-2 SEARCH-based source: a single
// Brave query per row, whose top organic hits' hosts become candidates that
// flow through the SAME pre-fetch exclusion + fetch + ownership-evidence
// pipeline as the name-guess tier (nothing downstream changes).

/**
 * Build the Brave query for one target: `"<pruned name>" <kommune/poststed>
 * [<producer_type>]`, e.g. `"Fjelldal Brenneri" Saltdal bryggeri`. Mirrors
 * search-enrich-sweep's `"<name>" <geo>`.trim() query shape, extended with an
 * optional trailing producer_type keyword ("bryggeri", "sideri", …) when one
 * is known — narrows the search without a second API call. Pure — exported
 * for tests.
 */
export function gardssalgWebsiteSearchQuery(target: {
  navn: string;
  kommune?: string | null;
  poststed?: string | null;
  producer_type?: string | null;
}): string {
  const name = gardssalgSearchName(target.navn);
  const place = (target.kommune || target.poststed || "").trim();
  const keyword = (target.producer_type || "").trim();
  return [`"${name}"`, place, keyword].filter(Boolean).join(" ").trim();
}

/**
 * Turn Brave organic search results into candidate homepage hosts: the
 * host of each result's URL, in Brave's own relevance order, deduplicated,
 * capped at `maxCandidates`. Pure — no ranking/scoring of its own (Brave's
 * ranking is trusted as-is, unlike search-enrich's rankCandidates which
 * re-ranks by name-stem overlap — that module crawls MULTIPLE candidate
 * pages per producer; this one takes the first VERIFIED hit, so passing
 * through Brave's own order and letting the existing exclusion+evidence
 * pipeline reject bad hosts is sufficient). Exported for tests.
 */
export function gardssalgWebsiteSearchCandidateHosts(
  results: BraveResult[],
  maxCandidates = 5
): string[] {
  const hosts: string[] = [];
  for (const r of results) {
    const host = hostFromUrlLike(r?.url || "");
    if (!host) continue;
    if (!hosts.includes(host)) hosts.push(host);
    if (hosts.length >= maxCandidates) break;
  }
  return hosts;
}

// Injectable Brave-search function — test seam mirroring
// experience-brreg.ts's __setBrregFetchForTesting / order-notify-service.ts's
// __setOrderNotifySendForTesting: a module-level override, null by default
// (production uses the real braveSearch, wired by the route with the env
// key), settable by tests so route-level tests never hit the network and
// never need to fabricate Brave's raw JSON response shape — they hand back
// BraveResult[] directly, exactly like search-enrich-sweep's injected
// EnrichDeps.search.
export type GardssalgWebsiteSearchFn = (query: string) => Promise<BraveResult[]>;
let _gardssalgWebsiteSearchOverride: GardssalgWebsiteSearchFn | null = null;
export function __setGardssalgWebsiteSearchForTesting(fn: GardssalgWebsiteSearchFn | null): void {
  _gardssalgWebsiteSearchOverride = fn;
}
export function getGardssalgWebsiteSearchOverride(): GardssalgWebsiteSearchFn | null {
  return _gardssalgWebsiteSearchOverride;
}

/** Visible-text extraction for evidence matching — scripts/styles/tags out,
 * entities-as-space, whitespace collapsed. Pure — exported for tests. */
export function gardssalgPageText(html: string): string {
  return (html || "")
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&[a-z]+;|&#\d+;/gi, " ")
    .replace(/\s+/g, " ");
}

/**
 * Extract a page's <title> text for evidence matching — dev-request
 * 2026-08-02-enrichment-kadens-og-kildekvalitet, AC4: a real incident found
 * 7 of 9 sibling-TLD candidate homepages were WRONG (squatted domains,
 * unrelated organisations) yet all 7 passed the existing body-text
 * name/place checks; none of the 7 ever carried the producer's brand in
 * their <title>, so the title is a cheap, independent corroborating signal.
 *
 * Regex-only extraction (this codebase has no HTML parser anywhere — see
 * organic-keyword-detector.ts:19 for why), same entity/whitespace handling
 * gardssalgPageText already applies to body text so title and body text
 * compare on equal footing once both are run through normaliseName. Only
 * the literal <title> tag is read — deliberately NOT the og:title fallback
 * extractTitle (search-enrich.ts) also checks, since that can carry
 * page-specific marketing copy rather than the whole site's own title.
 * Pure — exported for tests.
 */
export function gardssalgPageTitle(html: string): string {
  const m = (html || "").match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  if (!m || !m[1]) return "";
  return m[1]
    .replace(/&[a-z]+;|&#\d+;/gi, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Embedded-content text extraction — dev-request
 * 2026-08-08-gardssalg-brreg-verify-og-embedded-evidens.
 *
 * gardssalgPageText() deliberately strips <script> blocks, which is correct
 * for classic server-rendered pages but blinds every evidence/extraction
 * step on sitebuilder SPAs (Wix/Squarespace/Next.js): their raw HTML renders
 * an empty shell whose actual page content — the address line, the contact
 * email, the place name — lives INSIDE script-embedded JSON as string
 * literals. Measured live on 67 North Distillery (67northdistillery.no,
 * org 925174971): visible text after stripping is 19 chars (the <title>
 * only), while the script JSON carries "Skomakergata 13\n8250 Rognan" and
 * "post@67northdistillery.no" — every signal the evidence matcher needs,
 * all invisible to it.
 *
 * This helper extracts DECODED string literals from <script> blocks (JSON
 * escape sequences resolved) plus the description/og:* meta-tag contents,
 * and returns them as one whitespace-collapsed text. It extracts only what
 * the page itself ships — nothing is inferred or fabricated — so matching
 * registry-held signals (org_nr, registered address/phone, postnr, place)
 * against it is the SAME evidence discipline as the visible-text layer,
 * one layer deeper. Callers must treat matches from this layer as a
 * SECOND-CHANCE source and report which layer verified (review-gated
 * adoption is unchanged).
 *
 * Guards: per-string 2..2000 chars (skips empties and bundled blobs),
 * base64ish runs ≥80 chars skipped, must contain a letter/digit, total
 * output capped. Pure — exported for tests.
 */
const GS_EMBEDDED_TEXT_MAX_TOTAL = 300_000;
export function gardssalgEmbeddedPageText(html: string): string {
  const source = html || "";
  const parts: string[] = [];
  let total = 0;
  const decode = (raw: string): string =>
    raw.replace(/\\(u([0-9a-fA-F]{4})|n|t|r|"|\/|\\)/g, (_s, esc: string, hex?: string) => {
      if (hex) return String.fromCharCode(parseInt(hex, 16));
      if (esc === "n" || esc === "t" || esc === "r") return " ";
      return esc;
    });
  const scriptRe = /<script\b[^>]*>([\s\S]*?)<\/script>/gi;
  let sm: RegExpExecArray | null;
  while ((sm = scriptRe.exec(source)) !== null && total < GS_EMBEDDED_TEXT_MAX_TOTAL) {
    const script = sm[1] || "";
    const strRe = /"((?:[^"\\]|\\.)*)"/g;
    let m: RegExpExecArray | null;
    while ((m = strRe.exec(script)) !== null && total < GS_EMBEDDED_TEXT_MAX_TOTAL) {
      const raw = m[1] || "";
      if (raw.length < 2 || raw.length > 2000) continue;
      if (!/[\p{L}\p{N}]/u.test(raw)) continue;
      if (/^[A-Za-z0-9+/=_-]{80,}$/.test(raw)) continue;
      const decoded = decode(raw);
      parts.push(decoded);
      total += decoded.length + 1;
    }
  }
  // Meta description / og:* content attributes — page-authored text that
  // tag-stripping also discards (a "Destilleri i Saltdal" description is
  // real place evidence). Attribute order varies by generator, so match the
  // whole tag first, then read name/property and content independently.
  const metaTagRe = /<meta\b[^>]*>/gi;
  const metaNameRe = /(?:name|property)\s*=\s*["'](description|keywords|og:title|og:site_name|og:description)["']/i;
  const metaContentRe = /content\s*=\s*["']([^"']*)["']/i;
  let mm: RegExpExecArray | null;
  while ((mm = metaTagRe.exec(source)) !== null && total < GS_EMBEDDED_TEXT_MAX_TOTAL) {
    const tag = mm[0] || "";
    if (!metaNameRe.test(tag)) continue;
    const cm = tag.match(metaContentRe);
    const content = (cm?.[1] || "").trim();
    if (!content) continue;
    parts.push(content);
    total += content.length + 1;
  }
  return parts.join(" ").replace(/&[a-z]+;|&#\d+;/gi, " ").replace(/\s+/g, " ").trim();
}

/**
 * Normalise a Norwegian phone number to its 8 significant digits: strips
 * +47/0047 country prefixes and every non-digit. Returns null when what
 * remains is not exactly 8 digits — a partial number must never match.
 * Pure — exported for tests.
 */
export function normaliseNorwegianPhone(raw: string | null | undefined): string | null {
  if (!raw) return null;
  let digits = String(raw).replace(/\D/g, "");
  if (digits.startsWith("0047")) digits = digits.slice(4);
  else if (digits.startsWith("47") && digits.length === 10) digits = digits.slice(2);
  return /^\d{8}$/.test(digits) ? digits : null;
}

/**
 * Does `host` contain `token` as a plain substring, once both are lowered,
 * `host` has any leading `www.` stripped (nothing else — the rest of the
 * domain is left alone), and both are run through the same `normaliseName`
 * normalisation the file already uses for names? Hostnames carry no spaces,
 * so the word-boundary logic `boundaryIncludes` uses elsewhere does not
 * apply here — plain substring is the correct check (`austmann.no` contains
 * `austmann` → true; `vinaroma.no` does NOT contain `rosenlund` → false).
 * Empty host or empty token → false. Pure, local — not exported.
 */
function gardssalgHostContainsToken(host: string, token: string): boolean {
  const hostStripped = (host || "").toLowerCase().replace(/^www\./, "");
  const normHost = normaliseName(hostStripped);
  const normToken = normaliseName((token || "").toLowerCase());
  if (!normHost || !normToken) return false;
  return normHost.includes(normToken);
}

/**
 * Ownership evidence for a candidate page — v2 (Daniels retning 2026-07-30:
 * «finne informasjon vi har som passer overens (ikke bare navn)»).
 *
 * Independent signals, each measured against data WE already hold for the
 * provider (never inferred from the page):
 *   org_nr    — 9-digit run, separator-collapsed, not embedded in longer run
 *   name      — exact pruned name at token boundaries; short/generic single
 *               tokens («Sider», «Engel») never fire
 *   place     — kommune/poststed at token boundaries
 *   phone     — the provider's registered telefon/mobil found among the
 *               page's digit runs (+47/0047/separators normalised away)
 *   address   — registered street address at token boundaries (≥6 chars
 *               normalised, so a bare street name like «Berg» can't fire)
 *   postnr    — the 4-digit postnummer as its own digit run. Deliberately
 *               NEVER sufficient (thousands of businesses share one) — it
 *               only strengthens name.
 *   title     — (AC4, dev-request 2026-08-02-enrichment-kadens-og-
 *               kildekvalitet) the page's own <title> text (gardssalgPageTitle,
 *               caller-supplied — this function does no fetching/parsing of
 *               its own beyond the regex helper) containing the pruned name
 *               at the same token boundaries as the body-text `name` check.
 *               Caller-optional: when the caller has no title source to
 *               offer (`pageTitle` omitted), title_found is simply false and
 *               plays no part beyond what's documented below.
 *
 * verified =
 *   org_nr
 *   OR (phone AND (name OR place))   — the provider's own registered number
 *                                      plus any second signal; phone ALONE
 *                                      stays insufficient (call-list pages)
 *   OR (name AND (place OR address OR postnr) AND title)
 *       — title is required on this branch ONLY (2026-08-06 incident: 7 of
 *         9 sibling-TLD candidates had name+place-only body-text hits and
 *         were all wrong; org_nr and phone are already independently
 *         registry-sourced signals and do NOT gain a title requirement).
 *         Every caller so far updated to supply `pageTitle` opts into this;
 *         a caller that never passes `pageTitle` keeps evaluating this
 *         branch as it did before AC4 (title_found is vacuously false only
 *         when title data was actually offered and didn't match — a caller
 *         offering no title source at all is a caller not yet wired for
 *         this signal, not a caller whose pages provably lack a title).
 *
 * The v1 rule (org_nr OR name+place) is a strict subset of the org_nr and
 * phone branches — nothing that verified via those stops verifying; only
 * the weakest (name-only-corroborated) branch tightens, and only for
 * callers that opt in by supplying `pageTitle`.
 *
 * OR (prefix-token AND title AND domain)  — (Steg 6 smal variant, Daniel-
 *   authorized narrow extension) accepts a prefix-token match of the
 *   producer's name (e.g. «Austmann» as a prefix of «Austmann Bryggeri») as
 *   sufficient evidence WHEN corroborated by BOTH (a) that prefix token
 *   appearing in the page's own <title>, AND (b) the page's own fetched
 *   host containing that same token — never place-carrying, never a bare
 *   prefix without domain corroboration. Independent of the weakest branch
 *   above (does not require name/place/address/postnr found) and, like the
 *   weakest branch, entirely caller-optional: `candidateHost` omitted/null
 *   means this branch can never fire (fail-closed, same pattern as
 *   `pageTitle`) — every pre-existing caller that doesn't pass the new 4th
 *   argument sees byte-for-byte unchanged behavior.
 * Pure — exported for tests.
 */
export function gardssalgWebsiteEvidenceMatch(
  pageText: string,
  target: {
    orgNr?: string | null;
    navn: string;
    kommune?: string | null;
    poststed?: string | null;
    telefon?: string | null;
    mobil?: string | null;
    adresse?: string | null;
    postnummer?: string | null;
  },
  pageTitle?: string,
  candidateHost?: string | null
): {
  org_nr_found: boolean;
  name_found: boolean;
  place_found: boolean;
  phone_found: boolean;
  address_found: boolean;
  postnr_found: boolean;
  title_found: boolean;
  prefix_token_found: boolean;
  verified: boolean;
} {
  const text = pageText || "";
  let orgFound = false;
  const orgNr = (target.orgNr || "").trim();
  const digitCollapsed = text.replace(/(\d)[\s. ]+(?=\d)/g, "$1");
  if (/^\d{9}$/.test(orgNr)) {
    orgFound = new RegExp(`(?<!\\d)${orgNr}(?!\\d)`).test(digitCollapsed);
  }
  const normName = normaliseName(gardssalgSearchName(target.navn));
  const normText = normaliseName(text);
  // Word-boundary containment in the normalized space (review M2,
  // 2026-07-19): normaliseName collapses all whitespace to single spaces, so
  // space-padding both sides gives exact token-boundary semantics — «berg
  // gard» must NOT verify against a «Berg Gardsdrift» page, and kommune
  // «Nes» must NOT match «Sandnes»/«Nesbyen» mid-word.
  const boundaryIncludes = (haystack: string, needle: string): boolean =>
    needle.length > 0 && ` ${haystack} `.includes(` ${needle} `);
  const nameSpecific = normName.length >= 8 || normName.split(" ").filter(Boolean).length >= 2;
  const nameFound = nameSpecific && boundaryIncludes(normText, normName);
  const normKommune = normaliseName(target.kommune || "");
  const normPoststed = normaliseName(target.poststed || "");
  const placeFound =
    (normKommune.length >= 3 && boundaryIncludes(normText, normKommune)) ||
    (normPoststed.length >= 3 && boundaryIncludes(normText, normPoststed));

  // phone: the provider's registered number(s) against the page's collapsed
  // digit runs — «+47 912 34 567» collapses to one run; the optional 47/0047
  // prefix inside the pattern lets a prefixed page form match a bare stored
  // form and vice versa, with the same not-embedded guard as org_nr.
  let phoneFound = false;
  for (const cand of [normaliseNorwegianPhone(target.telefon), normaliseNorwegianPhone(target.mobil)]) {
    if (!cand) continue;
    if (new RegExp(`(?<!\\d)(?:0047|47)?${cand}(?!\\d)`).test(digitCollapsed)) {
      phoneFound = true;
      break;
    }
  }

  const normAdresse = normaliseName(target.adresse || "");
  const addressFound = normAdresse.length >= 6 && boundaryIncludes(normText, normAdresse);

  const postnr = (target.postnummer || "").trim();
  const postnrFound = /^\d{4}$/.test(postnr) && new RegExp(`(?<!\\d)${postnr}(?!\\d)`).test(digitCollapsed);

  // title: same token-boundary-safe containment as `name` above, against the
  // caller-supplied page <title> text instead of the body. `pageTitle`
  // undefined means "no title source offered" (pre-AC4 caller) — titleFound
  // stays false either way, but see the weakest-branch gate below, which
  // only imposes the new requirement on callers that DID offer a title.
  const titleOffered = pageTitle !== undefined;
  const normTitle = normaliseName(pageTitle || "");
  const titleFound = titleOffered && nameSpecific && boundaryIncludes(normTitle, normName);

  const weakestBranchBase = nameFound && (placeFound || addressFound || postnrFound);
  // Incident fix (2026-08-06): once a caller has wired a title source, the
  // weakest branch — the ONLY branch with neither org_nr nor phone behind it
  // — must also see the producer's name in the page <title>. org_nr and
  // phone are registry-sourced and stay completely untouched by this gate.
  const weakestBranchVerified = titleOffered ? weakestBranchBase && titleFound : weakestBranchBase;

  // Prefix-token + title + domain corroboration (Steg 6 smal variant) —
  // independent of weakestBranch*, never requires name/place/address/postnr
  // found. `prefixToken` reuses `normName` (already computed above for the
  // exact-name check), taking just its first whitespace-separated token; the
  // >=4 length guard mirrors `nameSpecific`'s spirit against generic short
  // words. Both the title AND the domain must independently corroborate the
  // SAME token, and `candidateHost` must actually be offered by the caller —
  // fail-closed exactly like `pageTitle` above.
  const prefixToken = normName.split(" ")[0] || "";
  const prefixTitleFound = titleOffered && prefixToken.length >= 4 && boundaryIncludes(normTitle, prefixToken);
  const domainCorroborated = candidateHost != null && gardssalgHostContainsToken(candidateHost, prefixToken);
  const prefixTokenVerified = prefixToken.length >= 4 && prefixTitleFound && domainCorroborated;

  return {
    org_nr_found: orgFound,
    name_found: nameFound,
    place_found: placeFound,
    phone_found: phoneFound,
    address_found: addressFound,
    postnr_found: postnrFound,
    title_found: titleFound,
    prefix_token_found: prefixTitleFound && domainCorroborated,
    verified:
      orgFound ||
      (phoneFound && (nameFound || placeFound)) ||
      weakestBranchVerified ||
      prefixTokenVerified,
  };
}

/**
 * Contact-ish same-host subpage links from a front page — v2. The evidence
 * (org.nr, address, phone) usually lives on /kontakt or /om-oss, not the
 * front page; this picks up to `max` internal links whose href or anchor
 * text look like contact/about pages. Same-host only — a cross-host link is
 * a different site, and only the exclusion pipeline may judge those.
 * Pure — exported for tests.
 */
export function gardssalgContactPageLinks(html: string, baseHost: string, max = 3): string[] {
  const seen = new Set<string>();
  const found: Array<{ url: string; tier: number; order: number }> = [];
  const re = /<a\b[^>]*href\s*=\s*["']([^"'#]+)["'][^>]*>([\s\S]*?)<\/a>/gi;

  // Tier 0 — an explicit contact page. A general inbox (post@, kontakt@) lives
  // here, and that is the address outreach should use.
  const isContact = (h: string, t: string): boolean =>
    /kontakt|contact/.test(h) || /\bkontakt\b|\bcontact\b/.test(t);
  // Tier 1 — about/visit pages. Often carry the same general address.
  const isAbout = (h: string, t: string): boolean =>
    /om-oss|om_oss|omoss|about|besok|bes%c3%b8k/.test(h) ||
    /\bom oss\b|\babout\b|\bbesøk\b/.test(t);
  // Tier 2 — team/staff pages. Added 2026-08-17 after Eik & Tid: eiktid.no has
  // NO contact page at all, and its four links are /, /the-brewery/, /the-beer/
  // and /the-team/. All three addresses (bjorn@, amund@, linda@eiktid.no) and
  // the phone number sit on /the-team/, which this rule did not recognise — so
  // the route fetched /the-brewery/, found nothing, and reported the producer
  // as having no contact information at all. Fetching /the-team/ by hand and
  // running this file's own extractor on it returns
  // {"email":"bjorn@eiktid.no","source":"text_same_domain"} plus a cued phone.
  // The page was always readable; it was never requested.
  //
  // Ranked LAST deliberately: a team page yields a named person's address, and
  // a general inbox on a contact page is the better outreach target when both
  // exist. This makes team pages a fallback, not a competitor.
  const isTeam = (h: string, t: string): boolean =>
    /team|ansatte|staff|people|folka?\b|om-?bryggeriet|crew/.test(h) ||
    /\bteam\b|\bansatte\b|\bstaff\b|\bvårt team\b|\bfolka\b/.test(t);

  let order = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html || "")) !== null) {
    const href = (m[1] || "").trim();
    const anchorText = gardssalgPageText(m[2] || "").toLowerCase();
    if (!href || /^(mailto:|tel:|javascript:)/i.test(href)) continue;
    let url: URL;
    try {
      url = new URL(href, `https://${baseHost}`);
    } catch {
      continue;
    }
    if (url.protocol !== "https:" && url.protocol !== "http:") continue;
    const host = url.hostname.toLowerCase().replace(/^www\./, "");
    if (host !== baseHost.toLowerCase().replace(/^www\./, "")) continue;
    const path = url.pathname.toLowerCase();
    const tier = isContact(path, anchorText) ? 0 : isAbout(path, anchorText) ? 1 : isTeam(path, anchorText) ? 2 : -1;
    if (tier < 0) continue;
    const key = url.origin + url.pathname;
    if (seen.has(key)) continue;
    seen.add(key);
    found.push({ url: url.toString(), tier, order: order++ });
  }
  // Stable within a tier — document order is still the tie-break, so the same
  // page produces the same list on every run.
  return found
    .sort((a, b) => a.tier - b.tier || a.order - b.order)
    .slice(0, max)
    .map((f) => f.url);
}

// ─── Gårdssalg kontakt-utvinning fra hjemmeside (Daniels GO 2026-07-30:
//     «Kjør kontakt-utvinning fra de nye hjemmesidene») ────────────────────
//
// 243 av 389 gårdssalg-produsenter er «unreachable» (verken epost eller
// telefon), og Brreg-kilden er uttømt. Det som FINNES er nå hjemmesider
// (website-discovery v2) — og kontaktinfoen står på dem. Disse to PURE
// ekstraktorene leser en side og finner verdier, med proveniens-regler som
// gjør en feilskriving usannsynlig; skrivingen selv gjenbruker
// applyGardssalgProviderContact (fill-only, lås-guard, audit, provenance).

/** Junk mailbox prefixes that are never a producer's contact address. */
const CX_SKIP_LOCALPARTS = /^(noreply|no-reply|postmaster|webmaster|abuse|mailer-daemon|test|example)$/i;

/**
 * Sitebuilder-template placeholder domains. A mailto pointing at one of
 * these is boilerplate the site owner never customised — NOT a contact
 * address. Found the hard way in the 2026-07-31 cohort run: an
 * un-customised Wix template served `mailto:info@mysite.com` on a real
 * producer's site and the extractor trusted it (mailto = highest tier).
 */
const CX_PLACEHOLDER_DOMAINS = new Set([
  "mysite.com",
  "example.com",
  "example.no",
  "yourdomain.com",
  "yoursite.com",
  "yourwebsite.com",
  "domain.com",
  "email.com",
  "example.org",
  "example.net",
  "test.com",
  "company.com",
  "website.com",
  "yourcompany.com",
  "wixpress.com",
  "sentry.io",
  "wix.com",
  "squarespace.com",
  "wordpress.com",
]);

/**
 * Extract the producer's contact EMAIL from a page.
 *
 * Trust order (rewritten by dev-request kontaktadresse-domeneblind-mailto-
 * og-tekst: tier 1 and (old) tier 3 used to accept the FIRST mailto/visible
 * candidate regardless of whose domain it was on, so a distributor's or web
 * agency's address up top could beat the producer's own same-domain address
 * lower on the page — confirmed live on lofotpils.no, tg@dng-norge.no):
 *
 *   1. SAME-DOMAIN (registrable domain matches homepageDomain), in this
 *      sub-order — mailto -> visible text -> embedded:
 *        a. mailto: links (explicit, author-intended contact affordance)
 *        b. addresses in visible text
 *        c. addresses in EMBEDDED content (script-JSON string literals /
 *           meta tags — gardssalgEmbeddedPageText). Dev-request 2026-08-08-
 *           gardssalg-brreg-verify-og-embedded-evidens: sitebuilder SPAs
 *           (Wix et al.) render their contact paragraph client-side, so the
 *           address the visitor SEES exists in the raw HTML only as an
 *           escaped JSON string ("post@67northdistillery.no" on
 *           67northdistillery.no). Same-domain-only contract UNCHANGED —
 *           just moved earlier in the flow (it always ranked below every
 *           visible-text tier; now it ranks below every SAME-DOMAIN tier).
 *   2. FREEMAIL (gmail.com, outlook.com, … — FREE_MAIL_DOMAINS, common for
 *      small Norwegian farms with no company mailbox), same eligibility as
 *      before:
 *        a. via mailto — unconditional on page type — source stays "mailto"
 *        b. via visible text — ONLY when `pageIsContactish` (a kontakt/
 *           om-oss page, where a listed address is overwhelmingly the
 *           site's own) — source stays "text_contact_page"
 *        c. NEVER from embedded content (script blobs carry third-party
 *           config; only a same-domain embedded address is trustworthy —
 *           see tier 1c)
 *   3. FOREIGN/OTHER domain — flagged, not silently dropped. Reached only
 *      when nothing above matched. The address is still returned (an
 *      outreach candidate is never worth losing) but marked `needsReview`
 *      instead of trusted outright:
 *        a. via mailto — unconditional on page type, mirroring 1a/2a —
 *           source "mailto_other_domain"
 *        b. via visible text — ONLY when `pageIsContactish`, mirroring 2b —
 *           source "text_other_domain"
 *        c. embedded foreign-domain addresses stay unmatched -> null
 *           (no embedded-foreign tier; embedded is same-domain-only, full
 *           stop)
 *
 * Junk localparts (noreply/postmaster/…) never match. Pure — exported for
 * tests.
 */
export function extractGardssalgContactEmail(
  html: string,
  homepageDomain: string | null,
  pageIsContactish: boolean,
): {
  email: string;
  source:
    | "mailto"
    | "text_same_domain"
    | "text_contact_page"
    | "embedded_same_domain"
    | "mailto_other_domain"
    | "text_other_domain";
  needsReview?: true;
} | null {
  const candidates: Array<{ email: string; viaMailto: boolean; embedded: boolean }> = [];
  const seen = new Set<string>();
  const push = (raw: string, viaMailto: boolean, embedded = false): void => {
    const email = raw.trim().toLowerCase().replace(/^mailto:/i, "").split("?")[0]!;
    if (!/^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$/.test(email)) return;
    const local = email.split("@")[0]!;
    if (CX_SKIP_LOCALPARTS.test(local)) return;
    if (email.endsWith(".invalid")) return;
    const dom = email.split("@")[1]!;
    if (CX_PLACEHOLDER_DOMAINS.has(dom) || CX_PLACEHOLDER_DOMAINS.has(registrableDomain(dom) ?? dom)) return;
    if (seen.has(email)) return;
    seen.add(email);
    candidates.push({ email, viaMailto, embedded });
  };
  const mailtoRe = /href\s*=\s*["']mailto:([^"'?]+)/gi;
  let m: RegExpExecArray | null;
  while ((m = mailtoRe.exec(html || "")) !== null) push(m[1]!, true);
  const text = gardssalgPageText(html || "");
  const textRe = /[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/gi;
  while ((m = textRe.exec(text)) !== null) push(m[0]!, false);
  // Tier-4 source: embedded string content. Pushed LAST so a same address
  // already found in visible text keeps its (higher-trust) classification.
  const embeddedText = gardssalgEmbeddedPageText(html || "");
  while ((m = textRe.exec(embeddedText)) !== null) push(m[0]!, false, true);

  const domainOf = (c: { email: string }): string | null => registrableDomain(c.email.split("@")[1]!);
  const isSameDomain = (c: { email: string }): boolean => homepageDomain != null && domainOf(c) === homepageDomain;
  const isFreeMail = (c: { email: string }): boolean => {
    const dom = c.email.split("@")[1]!;
    return FREE_MAIL_DOMAINS.includes(dom) || FREE_MAIL_DOMAINS.includes(domainOf(c) ?? dom);
  };

  // ── Tier 1: same-domain — mailto -> visible text -> embedded ──────────
  const mailtoSame = candidates.find((c) => c.viaMailto && !c.embedded && isSameDomain(c));
  if (mailtoSame) return { email: mailtoSame.email, source: "mailto" };
  const textSame = candidates.find((c) => !c.viaMailto && !c.embedded && isSameDomain(c));
  if (textSame) return { email: textSame.email, source: "text_same_domain" };
  const embeddedSame = candidates.find((c) => c.embedded && isSameDomain(c));
  if (embeddedSame) return { email: embeddedSame.email, source: "embedded_same_domain" };

  // ── Tier 2: freemail — mailto unconditional, visible text only on a
  // contact-ish page, never from embedded content ────────────────────────
  const mailtoFree = candidates.find((c) => c.viaMailto && !c.embedded && isFreeMail(c));
  if (mailtoFree) return { email: mailtoFree.email, source: "mailto" };
  if (pageIsContactish) {
    const textFree = candidates.find((c) => !c.viaMailto && !c.embedded && isFreeMail(c));
    if (textFree) return { email: textFree.email, source: "text_contact_page" };
  }

  // ── Tier 3: foreign/other domain — flagged for review, never silently
  // dropped. mailto unconditional, visible text only on a contact-ish
  // page; embedded foreign addresses are never reached (same-domain-only
  // contract on tier 1c). ────────────────────────────────────────────────
  const mailtoOther = candidates.find((c) => c.viaMailto && !c.embedded);
  if (mailtoOther) return { email: mailtoOther.email, source: "mailto_other_domain", needsReview: true };
  if (pageIsContactish) {
    const textOther = candidates.find((c) => !c.viaMailto && !c.embedded);
    if (textOther) return { email: textOther.email, source: "text_other_domain", needsReview: true };
  }

  return null;
}

/**
 * Extract the producer's contact PHONE from a page: Norwegian 8-digit
 * numbers (first digit 2-7 or 9 — 8xx are toll/special, 0/1 invalid),
 * +47/0047 prefixes and separators normalised away. A number appearing near
 * a tlf/telefon/mobil/ring cue wins over a bare digit run; without any cued
 * match, a bare run is accepted only on a contact-ish page (digit runs on
 * arbitrary pages are too often order numbers/postal codes glued together).
 * Pure — exported for tests.
 */
export function extractGardssalgContactPhone(
  html: string,
  pageIsContactish: boolean,
): { phone: string; cued: boolean } | null {
  const text = gardssalgPageText(html || "");
  const numRe = /(?:\+47|0047)?[\s.]?(?:\d[\s.]?){8}/g;
  const found: Array<{ phone: string; cued: boolean }> = [];
  // Not-embedded guard (cx-10, samme disiplin som org.nr-matchingen): en
  // 8-sifret kandidat som er del av en LENGRE sifferrekke — de første åtte
  // av et 9-sifret org.nr, et 12-sifret kontonummer — er aldri et telefonnr.
  const digitAdjacent = (idx: number, dir: -1 | 1): boolean => {
    let i = idx;
    while (i >= 0 && i < text.length && /[\s.]/.test(text[i]!)) i += dir;
    return i >= 0 && i < text.length && /\d/.test(text[i]!);
  };
  let m: RegExpExecArray | null;
  while ((m = numRe.exec(text)) !== null) {
    const phone = normaliseNorwegianPhone(m[0]!);
    if (!phone) continue;
    if (!/^[2-79]/.test(phone)) continue;
    if (digitAdjacent(m.index - 1, -1) || digitAdjacent(m.index + m[0]!.length, 1)) continue;
    const before = text.slice(Math.max(0, m.index - 30), m.index).toLowerCase();
    const cued = /tlf|telefon|mobil|ring|phone|tel[.:\s]/.test(before);
    found.push({ phone, cued });
  }
  const cued = found.find((f) => f.cued);
  if (cued) return cued;
  if (pageIsContactish && found.length > 0) return found[0]!;
  return null;
}

export type GardssalgContactExtractionTarget = {
  id: string;
  navn: string;
  hjemmeside: string;
  epost: string | null;
  telefon: string | null;
  content_source: string | null;
};

/**
 * Cohort for homepage contact extraction: gårdssalg rows WITH a homepage but
 * MISSING epost and/or telefon, unlocked, not the test provider. Stable total
 * order (created_at, id) so offset paging walks the whole cohort exactly once
 * — same idiom as the Brreg contact backfill.
 */
/**
 * Cohort selector for contact extraction.
 *
 * `providerIds` (dev-request 2026-08-10-veien-til-pool-berikelseskjede-og-
 * koedrenering, AK1) NARROWS the cohort to exactly those rows — it never
 * widens it. Every existing guard still applies, so a targeted call can no
 * more overwrite a stored address, touch a claimed row or hit the test
 * provider than a cohort call can. Before this parameter existed the route
 * could only run over the whole cohort, so a batch containing ONE bad
 * candidate had to be abandoned wholesale — which is exactly how 67 North
 * Distillery's own correct address stayed unwritten while two umbrella
 * addresses blocked the run.
 */
export function selectGardssalgProvidersForContactExtraction(
  limit: number,
  offset: number,
  providerIds?: string[],
): { targets: GardssalgContactExtractionTarget[]; cohortTotal: number } {
  const db = getDb(VERTICAL);
  const ids = (providerIds ?? []).filter((v) => typeof v === "string" && v.trim() !== "");
  const idFilter = ids.length > 0 ? ` AND id IN (${ids.map(() => "?").join(", ")})` : "";
  const where = `
    (producer_type IS NOT NULL OR rfb_seed_source = 'rfb-seed')
    AND hjemmeside IS NOT NULL AND TRIM(hjemmeside) != ''
    AND ((epost IS NULL OR TRIM(epost) = '') OR (telefon IS NULL OR TRIM(telefon) = ''))
    AND (content_source IS NULL OR content_source NOT IN ('manual','claim'))
    AND (producer_type IS NULL OR producer_type != 'test-gardssalg')${idFilter}`;
  const cohortTotal = (
    db.prepare(`SELECT COUNT(*) AS n FROM experience_providers WHERE ${where}`).get(...ids) as { n: number }
  ).n;
  const targets = db
    .prepare(
      `SELECT id, navn, hjemmeside, epost, telefon, content_source
         FROM experience_providers WHERE ${where}
        ORDER BY created_at ASC, id ASC LIMIT ? OFFSET ?`
    )
    .all(...ids, limit, offset) as GardssalgContactExtractionTarget[];
  return { targets, cohortTotal };
}

export type GardssalgContactEmailAuditRow = {
  id: string;
  navn: string;
  hjemmeside: string;
  epost: string;
  content_source: string | null;
  field_provenance: string | null;
};

/**
 * Cohort for the one-time catalog-wide contact-email domain audit
 * (dev-request 2026-08-17-kontaktadresse-feilkilde-og-override, Skive C(c),
 * AC5): every gårdssalg row that has BOTH an established hjemmeside AND a
 * stored epost — i.e. every row where a domain comparison is even possible.
 *
 * Same base population predicate as
 * selectGardssalgProvidersForContactExtraction above (gårdssalg scope, test
 * provider excluded); deliberately does NOT exclude locked or catalog_hidden
 * rows — the audit must COUNT the whole catalog honestly. The caller decides
 * what to do per row (POST /admin/gardssalg-contact-email-audit never
 * auto-flags a manual/claim-locked row, but does report it).
 *
 * Unpaged on purpose: this is a one-time full-catalog pass over a few
 * hundred rows, looped in JS exactly like
 * countActiveGardssalgContactEmailOverrides (routes/opplevelser.ts).
 */
export function selectGardssalgProvidersForContactEmailAudit(): GardssalgContactEmailAuditRow[] {
  const db = getDb(VERTICAL);
  return db
    .prepare(
      `SELECT id, navn, hjemmeside, epost, content_source, field_provenance
         FROM experience_providers
        WHERE (producer_type IS NOT NULL OR rfb_seed_source = 'rfb-seed')
          AND hjemmeside IS NOT NULL AND TRIM(hjemmeside) != ''
          AND epost IS NOT NULL AND TRIM(epost) != ''
          AND (producer_type IS NULL OR producer_type != 'test-gardssalg')
        ORDER BY navn ASC, id ASC`
    )
    .all() as GardssalgContactEmailAuditRow[];
}

// ─── Paraply-/foreningsvern (dev-request 2026-08-10-veien-til-pool-…, AK2) ──
//
// Daniel's standing email rule: an address may come from the producer's own
// site, or from their umbrella organisation's listing — but it must be the
// PRODUCER's address, "ikke e-post til paraply men til dem". A trade body's
// own inbox reaches the association, not the producer, so outreach sent
// there is both wrong and embarrassing.
//
// Measured 2026-08-10: a cohort run would have written
// post@norskedestillerier.no to Norstill (Norske Destillerier is an interest
// organisation founded 2024 for ~40 craft distilleries) and
// post@mosseolets-venner.no to Moss Bryggeri (a members' association, not
// the brewery).
//
// Deliberately a CURATED DENY-LIST, not a heuristic. A "does the domain look
// like the producer?" rule would reject plenty of legitimate addresses —
// By Brenneri publishes hermod.fledsberg@by-gaard.no, Inderøy Brenneri uses
// info@berg-gaard.no — and Daniel's instruction for this pipeline is
// explicitly "ikke blokker unødvendig". Off-domain addresses are therefore
// REPORTED (see offDomain on the route) but not blocked; only these known
// association domains are refused outright.
export const UMBRELLA_EMAIL_DOMAINS = new Set<string>([
  "norskedestillerier.no",
  "mosseolets-venner.no",
  "bryggeriforeningen.no",
  "nortura.no",
  "hanen.no",
]);

/**
 * True when `email`'s registrable domain belongs to a known umbrella /
 * trade-association inbox. Case- and whitespace-insensitive; a blank or
 * malformed address is never "umbrella" (it simply is not an address).
 */
export function isUmbrellaContactEmail(email: string | null | undefined): boolean {
  const at = (email ?? "").trim().toLowerCase().lastIndexOf("@");
  if (at < 0) return false;
  const domain = (email ?? "").trim().toLowerCase().slice(at + 1);
  if (!domain) return false;
  if (UMBRELLA_EMAIL_DOMAINS.has(domain)) return true;
  // www./mail. style hosts and any sub-domain of a listed umbrella host
  return Array.from(UMBRELLA_EMAIL_DOMAINS).some((u) => domain.endsWith(`.${u}`));
}

// ─── Gårdssalg Brreg-verifisering (dev-request 2026-08-08-gardssalg-brreg-
//     verify-og-embedded-evidens) ──────────────────────────────────────────
//
// The krav-2 outreach gate (computeGardssalgReadinessTier) requires
// brreg_verified = 1, but no lever has ever SET that flag for the seed-era
// rows: NACE-discovered rows are born brreg_verified=1 (created straight
// from a Brreg record) and the claim flow stamps it, while rows imported
// from curated seed lists pre-date both paths. Measured live 2026-08-08:
// 57 rows carry website + contact + about_text + products and are blocked
// from the pool by this flag alone. This block is the missing lever:
// verify a stored org_nr directly against Brreg (existence + active state +
// exact normalised name match) and stamp brreg_verified/brreg_active with
// audit + provenance. Evidence-only: an inexact name, a dead org, or a
// missing org_nr NEVER writes — those rows are reported for the existing
// org_nr review-queue path instead.

export type GardssalgBrregVerifyTarget = {
  id: string;
  navn: string;
  org_nr: string;
  content_source: string | null;
  brreg_verified: number | null;
  // Skive 4 (dev-request 2026-08-09-daglig-outreach-klargjoering-og-
  // stoerrelsesgate): carried so the route can decide whether an
  // already-verified row is eligible for the antall_ansatte-only refresh
  // path (refreshEmployees) without a second query.
  antall_ansatte: number | null;
};

/**
 * Cohort: gårdssalg rows NOT yet brreg_verified that DO carry a 9-digit
 * org_nr, unlocked, not the test provider. Stable total order for offset
 * paging (same idiom as the contact-extraction selector). Also reports how
 * many unverified rows sit OUTSIDE the cohort for lack of an org_nr — those
 * need the org_nr review-queue path first, and the number keeps the report
 * honest about what this lever cannot reach.
 */
export function selectGardssalgProvidersForBrregVerify(
  limit: number,
  offset: number,
): { targets: GardssalgBrregVerifyTarget[]; cohortTotal: number; noOrgnrTotal: number } {
  const db = getDb(VERTICAL);
  const base = `
    (producer_type IS NOT NULL OR rfb_seed_source = 'rfb-seed')
    AND (brreg_verified IS NULL OR brreg_verified != 1)
    AND (content_source IS NULL OR content_source NOT IN ('manual','claim'))
    AND (producer_type IS NULL OR producer_type != 'test-gardssalg')`;
  const where = `${base}
    AND org_nr IS NOT NULL AND TRIM(org_nr) != '' AND LENGTH(TRIM(org_nr)) = 9`;
  const cohortTotal = (db.prepare(`SELECT COUNT(*) AS n FROM experience_providers WHERE ${where}`).get() as { n: number }).n;
  const noOrgnrTotal = (
    db
      .prepare(
        `SELECT COUNT(*) AS n FROM experience_providers WHERE ${base}
           AND (org_nr IS NULL OR TRIM(org_nr) = '' OR LENGTH(TRIM(org_nr)) != 9)`
      )
      .get() as { n: number }
  ).n;
  const targets = db
    .prepare(
      `SELECT id, navn, org_nr, content_source, brreg_verified, antall_ansatte
         FROM experience_providers WHERE ${where}
        ORDER BY created_at ASC, id ASC LIMIT ? OFFSET ?`
    )
    .all(limit, offset) as GardssalgBrregVerifyTarget[];
  return { targets, cohortTotal, noOrgnrTotal };
}

/** Explicit-target resolver for the route's providerIds override — gårdssalg-
 * scoped and test-provider-excluded like the selector, but NOT filtered on
 * brreg_verified/org_nr/locks (those are decided and reported by the route). */
export function getGardssalgBrregVerifyTarget(
  providerId: string,
): (Omit<GardssalgBrregVerifyTarget, "org_nr"> & { org_nr: string | null }) | null {
  const db = getDb(VERTICAL);
  const row = db
    .prepare(
      `SELECT id, navn, org_nr, content_source, brreg_verified, antall_ansatte
         FROM experience_providers
        WHERE id = ?
          AND (producer_type IS NOT NULL OR rfb_seed_source = 'rfb-seed')
          AND (producer_type IS NULL OR producer_type != 'test-gardssalg')`
    )
    .get(providerId) as (Omit<GardssalgBrregVerifyTarget, "org_nr"> & { org_nr: string | null }) | undefined;
  return row ?? null;
}

// Injectable Brreg-verify function — same test seam pattern as
// __setGardssalgWebsiteSearchForTesting: module-level override, null by
// default (production uses the real verifyOrgNumber), settable by tests so
// route-level tests never hit the network.
export type GardssalgBrregVerifyFn = (orgNr: string) => Promise<import("./brreg-client").BrregVerifyResult>;
let _gardssalgBrregVerifyOverride: GardssalgBrregVerifyFn | null = null;
export function __setGardssalgBrregVerifyForTesting(fn: GardssalgBrregVerifyFn | null): void {
  _gardssalgBrregVerifyOverride = fn;
}
export function getGardssalgBrregVerifyOverride(): GardssalgBrregVerifyFn | null {
  return _gardssalgBrregVerifyOverride;
}

/**
 * Stamp brreg_verified=1 (+ brreg_active=1) on one provider after a
 * successful Brreg verification. One-directional by design: only ever flips
 * 0/NULL → 1, never the reverse, and touches NO other data field. Same
 * write discipline as applyGardssalgProviderContact: manual/claim lock
 * respected, one gardssalg_content_audit row per changed field,
 * field_provenance entry (source_url = the Brreg API URL the evidence came
 * from), all inside one transaction. Returns the field names written
 * ([] when locked / already verified / row missing).
 *
 * `antallAnsatte` (dev-request 2026-08-09-daglig-outreach-klargjoering-og-
 * stoerrelsesgate, Skive 1) piggybacks the antall_ansatte column onto this
 * SAME one-time write — no new Brreg HTTP call, no new endpoint. Optional:
 * `undefined` (a caller/stub that doesn't know about this field, e.g. every
 * pre-existing test double of GardssalgBrregVerifyFn) is a strict no-op for
 * this column, same as omitting any other optional param. Only written to
 * `gardssalg_content_audit`/reported in the return value when it actually
 * CHANGES the stored value — a `null` (or absent) fetched figure over an
 * already-null column is not a change worth an audit row.
 */
export function applyGardssalgBrregVerified(
  providerId: string,
  evidenceUrl: string,
  batchId?: string,
  antallAnsatte?: number | null,
): string[] {
  const db = getDb(VERTICAL);
  const row = db
    .prepare(
      `SELECT id, content_source, brreg_verified, brreg_active, field_provenance, antall_ansatte
         FROM experience_providers WHERE id = ?`
    )
    .get(providerId) as
    | {
        id: string;
        content_source: string | null;
        brreg_verified: number | null;
        brreg_active: number | null;
        field_provenance: string | null;
        antall_ansatte: number | null;
      }
    | undefined;
  if (!row) return [];
  if (row.content_source === "manual" || row.content_source === "claim") return [];
  if (row.brreg_verified === 1) return [];

  const written: Array<{ field: string; oldValue: string | null }> = [
    { field: "brreg_verified", oldValue: row.brreg_verified === null ? null : String(row.brreg_verified) },
  ];
  if (row.brreg_active !== 1) {
    written.push({ field: "brreg_active", oldValue: row.brreg_active === null ? null : String(row.brreg_active) });
  }
  const hasAntallAnsatte = antallAnsatte !== undefined;
  const nextAntallAnsatte = hasAntallAnsatte ? antallAnsatte : row.antall_ansatte;
  if (hasAntallAnsatte && nextAntallAnsatte !== row.antall_ansatte) {
    written.push({
      field: "antall_ansatte",
      oldValue: row.antall_ansatte === null ? null : String(row.antall_ansatte),
    });
  }

  let provenance: Record<string, { source_url: string; fetched_at: string }> = {};
  if (row.field_provenance) {
    try {
      const parsed = JSON.parse(row.field_provenance);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        provenance = parsed as Record<string, { source_url: string; fetched_at: string }>;
      }
    } catch {
      /* malformed existing JSON -> treat as empty rather than clobber the write */
    }
  }
  provenance["brreg_verified"] = { source_url: evidenceUrl, fetched_at: new Date().toISOString() };
  if (hasAntallAnsatte) {
    provenance["antall_ansatte"] = { source_url: evidenceUrl, fetched_at: new Date().toISOString() };
  }

  const applyWithAudit = db.transaction(() => {
    db.prepare(
      `UPDATE experience_providers
          SET brreg_verified = 1, brreg_active = 1,
              antall_ansatte = @antall_ansatte,
              field_provenance = @field_provenance, updated_at = datetime('now')
        WHERE id = @id`
    ).run({
      id: providerId,
      antall_ansatte: nextAntallAnsatte,
      field_provenance: JSON.stringify(provenance),
    });
    const insertAudit = db.prepare(
      `INSERT INTO gardssalg_content_audit
         (id, provider_id, field_name, old_value, new_value, source_url, batch_id, changed_by, changed_at)
       VALUES (@id, @provider_id, @field_name, @old_value, @new_value, @source_url, @batch_id, 'system', datetime('now'))`
    );
    for (const w of written) {
      insertAudit.run({
        id: uuid(),
        provider_id: providerId,
        field_name: w.field,
        old_value: w.oldValue,
        new_value: w.field === "antall_ansatte" ? String(nextAntallAnsatte ?? "") : "1",
        source_url: evidenceUrl,
        batch_id: batchId ?? null,
      });
    }
  });
  applyWithAudit();

  return written.map((w) => w.field);
}

/**
 * Etterfyllingsvei for `antall_ansatte` på rader som er brreg_verified FRA
 * FØR (dev-request 2026-08-09-daglig-outreach-klargjoering-og-
 * stoerrelsesgate, Skive 4 — supervisor-inbox/2026-08-10-priority-headsup-
 * stoerrelsesgaten-er-inert-antall-ansatte-mangler.md). Uten denne var
 * antall_ansatte umulig å etterfylle på nesten hele poolen, fordi
 * applyGardssalgBrregVerified over har `if (row.brreg_verified === 1) return
 * [];` — riktig for førstegangs-verifisering (idempotent), men det stenger
 * samtidig den eneste veien inn for et felt som ble lagt til ETTER at raden
 * allerede var verifisert. Denne funksjonen eier KUN antall_ansatte-kolonnen:
 * krever brreg_verified === 1 inn (den etablerer aldri verifisering — det er
 * fortsatt eneansvaret til applyGardssalgBrregVerified), er en no-op
 * (returnerer `[]`, ingen audit-rad) hvis antall_ansatte allerede har en
 * verdi (NULL→verdi only; periodisk ferskvare-refresh av et allerede fylt
 * tall er bevisst utenfor scope for denne skiven) eller hvis det innhentede
 * Brreg-tallet selv er null/undefined (ingenting å skrive), og respekterer
 * manual/claim-lås som alle andre skriveveier i denne fila. Samme
 * transaksjon+audit+field_provenance-mønster som naboen over — bare
 * begrenset til én kolonne.
 *
 * dev-request 2026-08-30-stoerrelsesgate-ukjent-uten-registrert-tall: FØR
 * denne endringen var et Brreg-svar med `antallAnsatte === null` et RENT
 * no-op her — ingen kolonne, ingen audit-rad, ingen field_provenance-stempel
 * — så et ekte Brreg-oppslag som kom tomt hjem etterlot seg null spor i
 * databasen (målt: Ægir Bryggeri AS' refresh 29.8, batch
 * brreg-verify-20260829-…, se dev-requestens §-referanse). Størrelsesgatens
 * nye null-splitt trenger nettopp et «Brreg ble faktisk spurt»-signal for å
 * skille dette fra «aldri konsultert» — så denne grenen stempler NÅ
 * field_provenance.antall_ansatte (samme nøkkel, samme {source_url,
 * fetched_at}-form som applyGardssalgBrregVerified over ALLEREDE stempler
 * ubetinget på førstegangsverifisering) selv når figuren er null, UTEN å
 * skrive til antall_ansatte-kolonnen (den er og blir null — ingen endring i
 * "hva vi vet") og UTEN en audit-rad (ingen kolonneverdi endret seg — samme
 * asymmetri som naboen over allerede har mellom field_provenance-stempling
 * og audit/`written`, som kun sporer faktiske kolonneendringer). Returnerer
 * fortsatt `[]` — kontrakten "tomt array = ingen kolonne skrevet" er
 * uendret; kun DB-raden er beriket.
 */
export function applyGardssalgBrregEmployeesRefresh(
  providerId: string,
  evidenceUrl: string,
  batchId: string | undefined,
  antallAnsatte: number | null | undefined,
): string[] {
  const db = getDb(VERTICAL);
  const row = db
    .prepare(
      `SELECT id, content_source, brreg_verified, field_provenance, antall_ansatte
         FROM experience_providers WHERE id = ?`
    )
    .get(providerId) as
    | {
        id: string;
        content_source: string | null;
        brreg_verified: number | null;
        field_provenance: string | null;
        antall_ansatte: number | null;
      }
    | undefined;
  if (!row) return [];
  if (row.content_source === "manual" || row.content_source === "claim") return [];
  if (row.brreg_verified !== 1) return [];
  if (row.antall_ansatte !== null && row.antall_ansatte !== undefined) return [];

  if (antallAnsatte === null || antallAnsatte === undefined) {
    // Brreg WAS consulted (this function only ever runs a real verifyFn
    // call before reaching here — see the route caller) and genuinely has
    // no figure for this org. Stamp the consulted signal so the size-gate's
    // null-split can tell this apart from "never consulted" — see this
    // function's own doc comment above. antall_ansatte itself stays NULL;
    // no audit row (no column value changed).
    let noFigureProvenance: Record<string, { source_url: string; fetched_at: string }> = {};
    if (row.field_provenance) {
      try {
        const parsed = JSON.parse(row.field_provenance);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          noFigureProvenance = parsed as Record<string, { source_url: string; fetched_at: string }>;
        }
      } catch {
        /* malformed existing JSON -> treat as empty rather than clobber the write */
      }
    }
    noFigureProvenance["antall_ansatte"] = { source_url: evidenceUrl, fetched_at: new Date().toISOString() };
    db.prepare(
      `UPDATE experience_providers SET field_provenance = @field_provenance, updated_at = datetime('now') WHERE id = @id`,
    ).run({ id: providerId, field_provenance: JSON.stringify(noFigureProvenance) });
    return [];
  }

  let provenance: Record<string, { source_url: string; fetched_at: string }> = {};
  if (row.field_provenance) {
    try {
      const parsed = JSON.parse(row.field_provenance);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        provenance = parsed as Record<string, { source_url: string; fetched_at: string }>;
      }
    } catch {
      /* malformed existing JSON -> treat as empty rather than clobber the write */
    }
  }
  provenance["antall_ansatte"] = { source_url: evidenceUrl, fetched_at: new Date().toISOString() };

  const applyWithAudit = db.transaction(() => {
    db.prepare(
      `UPDATE experience_providers
          SET antall_ansatte = @antall_ansatte,
              field_provenance = @field_provenance, updated_at = datetime('now')
        WHERE id = @id`
    ).run({
      id: providerId,
      antall_ansatte: antallAnsatte,
      field_provenance: JSON.stringify(provenance),
    });
    db.prepare(
      `INSERT INTO gardssalg_content_audit
         (id, provider_id, field_name, old_value, new_value, source_url, batch_id, changed_by, changed_at)
       VALUES (@id, @provider_id, 'antall_ansatte', @old_value, @new_value, @source_url, @batch_id, 'system', datetime('now'))`
    ).run({
      id: uuid(),
      provider_id: providerId,
      old_value: row.antall_ansatte === null ? null : String(row.antall_ansatte),
      new_value: String(antallAnsatte),
      source_url: evidenceUrl,
      batch_id: batchId ?? null,
    });
  });
  applyWithAudit();

  return ["antall_ansatte"];
}

export type GardssalgWebsiteReviewQueueEntry = {
  provider_id: string;
  provider_name?: string | null;
  candidate_url: string;
  final_url?: string | null;
  evidence?: string | null;
  confidence?: number | null;
  reason?: string;
  batch_id?: string | null;
};

// 2026-10-11 website-review-queue unblock (prod read the same day: 230 rows
// reported as stale, ~157 for non-gårdssalg providers swept in by the broad
// website-verification batches, ~46 for providers whose hjemmeside was
// ALREADY verified, only ~25 genuinely blocked drink producers). This table
// mixes two very different kinds of row under one UNIQUE(provider_id):
//
//   - OPEN candidates: a concrete URL still awaiting a decision —
//     `website_discovery_candidate` (domain-pattern / search discovery, the
//     judge/approve drain routes' own reason) and `brreg_registered_hjemmeside`
//     (the URL Brreg itself has on file, queued by POST /admin/gardssalg-
//     contact-backfill). Only these are something a reviewer, the judge or
//     veien-til-pool's approve step can act on.
//   - TERMINAL notes: every other reason (`verification_failed`,
//     `candidate_evidence_failed`, `LLM judge AVVIS: …`, `judge backstop
//     AVVIS: …`, `judge GODKJENN but write blocked: …`, …) — a record that an
//     attempt already failed, NOT a pending decision.
//
// A parked row (`parked_since` stamped by POST /admin/gardssalg-website-
// review-queue-park or …-cleanup) is out of attention by definition, so it
// is never an open candidate either, whatever its reason. Callers that used
// to treat "any row for this provider" as "queued" (veien-til-pool step 1,
// the verification sweep's upsert, the staleness alarm) read THIS predicate
// instead, so a single failed attempt no longer blocks a provider forever.
export const GARDSSALG_WEBSITE_QUEUE_OPEN_REASONS = ["website_discovery_candidate", "brreg_registered_hjemmeside"] as const;

/** True iff `row` is an OPEN website candidate: its reason is one of
 *  GARDSSALG_WEBSITE_QUEUE_OPEN_REASONS and it is not parked
 *  (`parked_since` null/undefined). A missing row is never open. */
export function isOpenGardssalgWebsiteCandidate(
  row: { reason?: string | null; parked_since?: string | null } | null | undefined
): boolean {
  if (!row) return false;
  if (row.parked_since !== null && row.parked_since !== undefined) return false;
  return typeof row.reason === "string" && (GARDSSALG_WEBSITE_QUEUE_OPEN_REASONS as readonly string[]).includes(row.reason);
}

/**
 * SQL predicate for "this experience_providers row is a LIVE gårdssalg
 * provider" as far as the website-review queue is concerned: the gårdssalg-
 * row predicate used throughout routes/opplevelser.ts (`producer_type IS NOT
 * NULL OR rfb_seed_source = 'rfb-seed'`, see GFC_GARDSSALG_PRODUCER_TYPE_SQL
 * there) plus `merged_into IS NULL` (a merged-away duplicate's work belongs
 * to its survivor — the merged_into migration in init-experiences.ts leaves
 * exactly this filter to each consumer). `alias` is a code-supplied table
 * alias (e.g. "p" for a JOIN), never user input. One definition shared by
 * applyGardssalgWebsiteVerification's enqueue gate and the queue triage read
 * behind the staleness/cleanup routes (2026-10-11 website-review-queue
 * unblock), so the two can never disagree on who counts.
 */
export function gardssalgWebsiteQueueProviderSql(alias?: string): string {
  const a = alias ? `${alias}.` : "";
  return `((${a}producer_type IS NOT NULL OR ${a}rfb_seed_source = 'rfb-seed') AND ${a}merged_into IS NULL)`;
}

// Named parameters for the open-reason IN-list below, derived from
// GARDSSALG_WEBSITE_QUEUE_OPEN_REASONS (never hand-copied literals), so the
// SQL and isOpenGardssalgWebsiteCandidate() can never drift apart.
const GS_WQ_OPEN_REASON_PARAMS: Record<string, string> = Object.fromEntries(
  GARDSSALG_WEBSITE_QUEUE_OPEN_REASONS.map((r, i) => [`open_reason_${i}`, r])
);
const GS_WQ_OPEN_REASON_PLACEHOLDERS = Object.keys(GS_WQ_OPEN_REASON_PARAMS)
  .map((k) => `@${k}`)
  .join(", ");

/** Upsert one website-review-queue row — same UNIQUE(provider_id)
 * refresh-on-rerun idiom as the org_nr queue.
 *
 * `parked_since` (2026-10-11 website-review-queue unblock, review fix B1): a
 * conflicting upsert that brings a NEW OPEN candidate (reason in
 * GARDSSALG_WEBSITE_QUEUE_OPEN_REASONS — e.g. contact-backfill's
 * brreg_registered_hjemmeside or discovery's website_discovery_candidate
 * landing on a parked candidate_evidence_failed row) clears `parked_since`:
 * the parking was about the OLD failed attempt, and leaving it set would
 * hide the fresh actionable candidate from veien-til-pool, the judge/
 * approve levers and the staleness alarm — the same "one stale row blocks
 * the provider" bug this whole slice removes. Any other reason (a terminal
 * note such as verification_failed) keeps whatever `parked_since` the row
 * already had, exactly as before. */
export function upsertGardssalgWebsiteReviewQueue(entry: GardssalgWebsiteReviewQueueEntry): void {
  const db = getDb(VERTICAL);
  db.prepare(
    `INSERT INTO gardssalg_website_review_queue
       (id, provider_id, provider_name, candidate_url, final_url, evidence, confidence, reason, batch_id, created_at, updated_at)
     VALUES (@id, @provider_id, @provider_name, @candidate_url, @final_url, @evidence, @confidence, @reason, @batch_id, datetime('now'), datetime('now'))
     ON CONFLICT(provider_id) DO UPDATE SET
       provider_name = excluded.provider_name,
       candidate_url = excluded.candidate_url,
       final_url = excluded.final_url,
       evidence = excluded.evidence,
       confidence = excluded.confidence,
       reason = excluded.reason,
       batch_id = excluded.batch_id,
       parked_since = CASE WHEN excluded.reason IN (${GS_WQ_OPEN_REASON_PLACEHOLDERS})
                           THEN NULL ELSE gardssalg_website_review_queue.parked_since END,
       updated_at = datetime('now')`
  ).run({
    id: uuid(),
    provider_id: entry.provider_id,
    provider_name: entry.provider_name ?? null,
    candidate_url: entry.candidate_url,
    final_url: entry.final_url ?? null,
    evidence: entry.evidence ?? null,
    confidence: entry.confidence ?? null,
    reason: entry.reason ?? "website_discovery_candidate",
    batch_id: entry.batch_id ?? null,
    ...GS_WQ_OPEN_REASON_PARAMS,
  });
}

/** Removes a provider's website-queue entry once hjemmeside is resolved. */
export function clearGardssalgWebsiteReviewQueueEntry(providerId: string): void {
  const db = getDb(VERTICAL);
  db.prepare(`DELETE FROM gardssalg_website_review_queue WHERE provider_id = ?`).run(providerId);
}

/** Lists all current website-queue entries, newest-updated first — parked
 *  rows included (`parked_since` is carried on each row; filter with
 *  isOpenGardssalgWebsiteCandidate above where only open candidates count). */
export function listGardssalgWebsiteReviewQueue(): (GardssalgWebsiteReviewQueueEntry & {
  id: string;
  created_at: string;
  updated_at: string;
  parked_since?: string | null;
})[] {
  const db = getDb(VERTICAL);
  return db
    .prepare(`SELECT * FROM gardssalg_website_review_queue ORDER BY updated_at DESC`)
    .all() as (GardssalgWebsiteReviewQueueEntry & {
    id: string;
    created_at: string;
    updated_at: string;
    parked_since?: string | null;
  })[];
}

/**
 * Lists the CURRENTLY-PENDING rows of experience_homepage_review_queue (the
 * M0c / generic listing-homepage queue), oldest first — read-only, backs the
 * third queue reported by GET /admin/gardssalg-review-queues-staleness.
 *
 * The `status = 'pending'` filter is load-bearing and is the reason this
 * lister exists at all instead of a plain `SELECT *` like its two gårdssalg
 * neighbours above. Those two queues DELETE the row when a human resolves it
 * (clearGardssalgOrgnrReviewQueueEntry / clearGardssalgWebsiteReviewQueueEntry),
 * so their whole table IS the open queue. This one instead MARKS the row
 * (`status='approved'` + `resolved_at`, see POST
 * /admin/listing-homepage-review-approve) and RETAINS it — so an unfiltered
 * read would count every historically-resolved candidate as still queued and,
 * because `created_at` never moves, would report long-closed rows as
 * permanently "stale". Only `pending` is an open review item.
 *
 * Selects exactly the four columns the age report reads — the table has no
 * `updated_at` (deliberately; see its DDL in init-experiences.ts), hence the
 * `created_at ASC` ordering rather than the neighbours' updated-desc.
 */
export function listExperienceHomepageReviewQueuePending(): Array<{
  provider_id: string;
  provider_name: string | null;
  reason: string | null;
  created_at: string;
}> {
  const db = getDb(VERTICAL);
  return db
    .prepare(
      `SELECT provider_id, provider_name, reason, created_at
         FROM experience_homepage_review_queue
        WHERE status = 'pending'
        ORDER BY created_at ASC`
    )
    .all() as Array<{
    provider_id: string;
    provider_name: string | null;
    reason: string | null;
    created_at: string;
  }>;
}

/** Anti-starvation stamp for website discovery (mirrors the content-refresh
 * attempt stamp's role, on its own column). */
export function stampGardssalgWebsiteDiscoveryAttempt(providerIds: string[]): void {
  const db = getDb(VERTICAL);
  const upd = db.prepare(
    `UPDATE experience_providers SET website_discovery_attempted_at = datetime('now') WHERE id = ?`
  );
  for (const id of providerIds) upd.run(id);
}

/**
 * Normalizes a URL string for AT-PLACE COMPARISON PURPOSES ONLY (AC9
 * follow-up, dev-request 2026-08-07-kontaktjakt-drikkeprodusenter): strips a
 * single leading http(s):// scheme and exactly one trailing slash. Nothing
 * else — no lowercasing, no www. stripping, no path/query normalization.
 * Deliberately narrow so it can never paper over an actual host difference;
 * see applyGardssalgProviderWebsite's isAtPlace check below.
 */
function normalizeUrlForAtPlaceComparison(value: string): string {
  const withoutScheme = value.trim().replace(/^https?:\/\//i, "");
  return withoutScheme.endsWith("/") ? withoutScheme.slice(0, -1) : withoutScheme;
}

/**
 * Apply an approved website candidate to ONE gårdssalg provider. Same
 * discipline as applyGardssalgProviderOrgnr: lock guard, FILL-ONLY (an
 * existing hjemmeside is never replaced), URL sanity, and an identity
 * re-check at write time — if the candidate's host is already carried by any
 * other provider in the catalog (gardssalgSharedHostCounts), the write is
 * skipped: adopting it would create exactly the shared-host situation the 5d
 * guard exists to quarantine. Godkjenn-på-plass: when the candidate is
 * byte-identical to the row's OWN current hjemmeside — OR merely differs by
 * scheme (http/https) and/or a single trailing slash (AC9 follow-up; see
 * normalizeUrlForAtPlaceComparison) — the fill-only and shared-host guards
 * are skipped (neither protects against colliding with yourself) and only
 * field_provenance is (re)stamped — this clears review-queue duplicates and
 * unblocks the claim-time email harvester's verified-homepage gate without
 * ever changing the stored value. Stamps field_provenance.hjemmeside and a
 * gardssalg_content_audit row (field hjemmeside — in
 * GARDSSALG_ROLLBACKABLE_FIELDS, so the standard rollback lever covers it;
 * old_value/new_value are both the row's actual unchanged stored value on
 * the at-place path, never the candidate, so the audit trail never claims a
 * URL changed when it didn't). Returns the field names actually written ([]
 * if nothing written).
 */
export function applyGardssalgProviderWebsite(
  providerId: string,
  url: string,
  evidenceUrl: string,
  batchId?: string
): string[] {
  const db = getDb(VERTICAL);
  const row = db
    .prepare(`SELECT id, content_source, hjemmeside, field_provenance FROM experience_providers WHERE id = ?`)
    .get(providerId) as
    | { id: string; content_source: string | null; hjemmeside: string | null; field_provenance: string | null }
    | undefined;
  if (!row) return [];
  if (row.content_source === "manual") return [];
  // No `row.content_source === "claim" &&` prefix here (removed dev-request
  // 2026-08-29-gardssalg-products-write-and-field-lock, Part B) — same
  // reasoning as the two call sites above. `hjemmeside` is not in the new
  // admin gardssalg-set-field-lock endpoint's lockable vocabulary, so this
  // is a no-op today (owner_locks.hjemmeside can currently only be set by
  // the claim portal, which only ever runs on content_source='claim' rows)
  // — kept consistent with the other two call sites anyway, so a future
  // write path never has to remember to also fix this one.
  if (isGardssalgFieldOwnerLocked(row, "hjemmeside")) return [];

  const cleanUrl = (url || "").trim();
  if (cleanUrl.length === 0 || cleanUrl.length > 2048) return [];

  const existingUrl = (row.hjemmeside || "").trim();
  const isAtPlace =
    existingUrl !== "" &&
    (existingUrl === cleanUrl ||
      normalizeUrlForAtPlaceComparison(existingUrl) === normalizeUrlForAtPlaceComparison(cleanUrl));

  // Sanity gate: reject garbage (no dot, whitespace-only, etc.) on the fill
  // path — the at-place branch below never writes cleanUrl at all (it only
  // stamps provenance and leaves the column as existingUrl, which was
  // already schema-validated when first stored), so it's exempt.
  //
  // 2026-08-13 (dev-request 2026-08-07-kontaktjakt-drikkeprodusenter,
  // Daniel-ordered live fix): the scheme (http(s)://) used to be REQUIRED
  // here even on the fill path. That silently blocked exactly the
  // Brreg-sourced and website-discovery candidates this table already
  // stores scheme-less elsewhere (e.g. existing hjemmeside values like
  // "cervisiam.no", "northbrew.no" with no protocol) — a genuinely NEW,
  // well-evidenced candidate (brreg_registered_hjemmeside reason, real
  // org.nr match) could reach this function and still be silently refused
  // as write_skipped_by_guards for no reason other than missing "https://".
  // The scheme is now optional; cleanUrl is still stored verbatim below
  // either way, so a scheme-less accepted candidate is persisted scheme-less
  // — consistent with what's already in this column today.
  if (!isAtPlace && !/^(https?:\/\/)?\S+\.\S+/i.test(cleanUrl)) return [];

  if (!isAtPlace) {
    if (row.hjemmeside && row.hjemmeside.trim() !== "") return []; // fill-only
  }

  const host = hostFromUrlLike(cleanUrl);
  if (!host) return [];
  if (!isAtPlace) {
    if ((gardssalgSharedHostCounts().get(host) || 0) >= 1) return [];
  }

  let provenance: Record<string, { source_url: string; fetched_at: string }> = {};
  if (row.field_provenance) {
    try {
      const parsed = JSON.parse(row.field_provenance);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        provenance = parsed as Record<string, { source_url: string; fetched_at: string }>;
      }
    } catch {
      /* malformed existing JSON -> treat as empty rather than clobber the write */
    }
  }
  provenance.hjemmeside = { source_url: evidenceUrl, fetched_at: new Date().toISOString() };

  const applyWithAudit = db.transaction(() => {
    if (isAtPlace) {
      // Optimistic-concurrency compare against existingUrl (the value
      // actually read from the row), NOT cleanUrl (the candidate) — under a
      // normalized-only match the two are textually different, and this
      // clause must still match the row it read.
      const upd = db.prepare(
        `UPDATE experience_providers SET field_provenance = @field_provenance, updated_at = datetime('now')
          WHERE id = @id AND TRIM(hjemmeside) = @hjemmeside`
      ).run({ id: providerId, hjemmeside: existingUrl, field_provenance: JSON.stringify(provenance) });
      if (upd.changes === 0) throw new Error("hjemmeside_changed_concurrently");
    } else {
      const upd = db.prepare(
        `UPDATE experience_providers SET hjemmeside = @hjemmeside, field_provenance = @field_provenance, updated_at = datetime('now')
          WHERE id = @id AND (hjemmeside IS NULL OR TRIM(hjemmeside) = '')`
      ).run({ id: providerId, hjemmeside: cleanUrl, field_provenance: JSON.stringify(provenance) });
      if (upd.changes === 0) throw new Error("hjemmeside_filled_concurrently");
    }
    db.prepare(
      `INSERT INTO gardssalg_content_audit
         (id, provider_id, field_name, old_value, new_value, source_url, batch_id, changed_by, changed_at)
       VALUES (@id, @provider_id, 'hjemmeside', @old_value, @new_value, @source_url, @batch_id, 'system', datetime('now'))`
    ).run({
      id: uuid(),
      provider_id: providerId,
      old_value: row.hjemmeside ?? null,
      // At-place path never actually changes the stored value, so new_value
      // must be existingUrl (the actual unchanged stored value), not
      // cleanUrl (the candidate) — under exact match these already coincide;
      // this only matters for the normalized-match case. Non-at-place path
      // (fill) is unaffected: cleanUrl there IS the real new value.
      new_value: isAtPlace ? existingUrl : cleanUrl,
      source_url: evidenceUrl,
      batch_id: batchId ?? null,
    });
  });
  try {
    applyWithAudit();
  } catch (e: any) {
    const msg = String(e?.message);
    if (msg === "hjemmeside_filled_concurrently" || msg === "hjemmeside_changed_concurrently") return [];
    throw e;
  }

  return ["hjemmeside"];
}

// ─── Gårdssalg content rollback (dev-request 2026-07-18-gardssalg-
// profilkvalitet-foer-outreach, slice 1; widened in slice 3 to also cover
// applyGardssalgProviderAddress's adresse/postnummer/poststed writes) ────────
// Reads/writes gardssalg_content_audit + experience_providers.<field> to
// undo a gårdssalg content-refresh write. Backs POST /admin/gardssalg-
// content-rollback (routes/opplevelser.ts). Only the fields
// applyGardssalgProviderContent()/applyGardssalgProviderAddress() can ever
// write are rollback-eligible — field_name is validated against this fixed
// allow-list BEFORE it is ever interpolated into SQL, since field_name can
// arrive directly from an admin request body.
const GARDSSALG_ROLLBACKABLE_FIELDS = new Set([
  "about_text",
  "visit_text",
  "opening_hours_text",
  "adresse",
  "postnummer",
  "poststed",
  // slice 5c (2026-07-19) — fill-only products (JSON array of strings)
  "products",
  // slice 5b (2026-07-19) — fill-only org_nr backfill (Brreg name-search +
  // exact-name/postal corroboration; see applyGardssalgProviderOrgnr below)
  "org_nr",
  // skive B (2026-07-19, komplett-foer-synlig) — fill-only hjemmeside adopted
  // from the website-discovery review queue; see applyGardssalgProviderWebsite
  "hjemmeside",
  // 2026-07-31 (kontakt-utvinning follow-up) — applyGardssalgProviderContact
  // has written audit rows for these since lokal#432, but this allowlist
  // never included them, so a bad extracted address (e.g. a sitebuilder
  // placeholder mailto like info@mysite.com) had no undo lever. The audit
  // trail already exists; this only lets the planner act on it. Kjent og
  // akseptert (samme som hjemmeside/adresse): field_provenance-oppføringen
  // blir stående stale etter rollback (peker på kilde-URL-en mens verdien er
  // null) — den er visning/audit i experiences, aldri en gate. Re-fill etter
  // rollback vetoes av gardssalgContactFieldWasRolledBack i skriveren.
  "epost",
  "telefon",
  // 2026-08-03 (gardssalg-field-concordance-review-approve) —
  // applyGardssalgFieldConcordanceApproval writes mobil via the same
  // audit-trail discipline as epost/telefon above (a confirmed avvik
  // approval, not a fill-only extraction, but the audit row shape is
  // identical), so the standard rollback lever must cover it too.
  "mobil",
  // dev-request 2026-07-31-gardssalg-provider-dubletter-på-tvers-av-seeds,
  // merge lever (POST /admin/gardssalg-provider-dedup-merge,
  // routes/opplevelser.ts, backed by services/gardssalg-provider-merge.ts):
  // every write that route makes — the fill-only field copies onto the
  // survivor (all fields already listed above, plus org_nr, already in this
  // set), the org_nr NULL-out on the removed row, and the removed row's own
  // merged_into stamp — goes through gardssalg_content_audit the SAME way as
  // every other write in this file (both remove_id and keep_id are ordinary
  // experience_providers ids, so this table's existing provider_id FK fits
  // directly; no second audit table was needed — see that route's own doc
  // comment on why this differs from the experiences-table conflict-
  // remediation case, which DID need a second table). Adding "merged_into"
  // here is therefore the ENTIRE rollback-wiring this merge lever needs: the
  // existing POST /admin/gardssalg-content-rollback (default/"provider"
  // entity_type, unchanged) already restores any (provider_id, field_name)
  // pair with gardssalg_content_audit history, and a merge's batch_id spans
  // BOTH the keep_id and remove_id rows it touched, so a single batch_id
  // rollback call undoes an entire merge.
  "merged_into",
  // dev-request 2026-08-30-gardssalg-set-provider-navn-endepunkt —
  // applyGardssalgSetProviderName writes the same gardssalg_content_audit
  // shape as every other field here, so the existing rollback lever covers
  // it with zero other changes.
  "navn",
  // dev-request 2026-10-01-opplevagent-fylke-fra-kommune — fill-only fylke
  // from kommune (POST /admin/gardssalg-provider-fylke-from-kommune) writes
  // one audit row per fill; this lets the standard rollback restore it.
  "fylke",
]);
// source_url marker stamped on audit rows inserted BY a rollback itself
// (as opposed to rows inserted by a content-refresh write) — lets
// planGardssalgContentRollback tell the two apart for idempotency (see its
// doc comment) without a dedicated boolean column.
const GARDSSALG_ROLLBACK_MARKER = "internal://rollback";
// source_url marker stamped on the ONE audit row applyGardssalgRollbackVetoOverride
// inserts (2026-08-09 rollback-veto-override lever, ~line 6355 below) — records
// that an admin deliberately overrode a gardssalgContactFieldWasRolledBack veto
// for a (provider, field) pair, WITHOUT itself changing the field's stored
// value (old_value/new_value are both the untouched current value; only the
// audit trail — and thus future eligibility — changes). Deliberately distinct
// from GARDSSALG_ROLLBACK_MARKER: gardssalgContactFieldWasRolledBack only ever
// treats a LATEST row whose source_url === GARDSSALG_ROLLBACK_MARKER as a live
// veto, so inserting a row stamped with THIS marker instead is exactly what
// lifts the veto (the override row becomes the new "latest", and it is not
// the rollback marker) — see applyGardssalgRollbackVetoOverride's own doc
// comment.
const GARDSSALG_ROLLBACK_VETO_OVERRIDE_MARKER = "internal://rollback-veto-override";

export type GardssalgRollbackTarget = {
  provider_id?: string;
  field_name?: string;
  batch_id?: string;
};

export type GardssalgRollbackPlanItem = {
  provider_id: string;
  field_name: string;
  current_value: string | null;
  restore_to: string | null;
};

export type GardssalgRollbackSkip = {
  provider_id: string;
  field_name: string;
  reason: "no_audit_row" | "already_current" | "unknown_field" | "manual_or_claim_source";
};

// Fields the claim portal actually lets an owner edit AND that the rollback
// allow-list also covers (booking_live is claim-editable but is a consent
// toggle with no rollback candidate, so it's excluded here on purpose — see
// CLAIM_EDITABLE_FIELDS in gardssalg-claim.ts, which is the source of truth
// this list is drawn from), PLUS `producer_type` — added dev-request
// 2026-08-29-gardssalg-products-write-and-field-lock, Part B.
// `producer_type` is NOT claim-portal-editable (an owner never sets it via
// the claim flow), but it IS one of the five fields the new admin
// gardssalg-set-field-lock lever can lock (see GARDSSALG_LOCKABLE_FIELDS
// below), and THIS is the set isGardssalgFieldOwnerLocked consults to decide
// whether a field gets a per-field owner_locks lookup at all — so it has to
// be here too, or an admin-set producer_type lock would never be honored.
// Real (but harmless, and unpinned by any existing test) behavior change
// this causes: on a content_source='claim' row, producer_type used to be
// unconditionally locked (the "any other fieldName" branch in rule 2 below);
// it is now locked IFF field_provenance.owner_locks.producer_type is
// present, same as the other five fields. Checked before shipping — no
// existing test asserts the old always-locked behavior for this specific
// (field, content_source) combination.
const GARDSSALG_OWNER_LOCK_ELIGIBLE_FIELDS = new Set([
  "about_text",
  "visit_text",
  "opening_hours_text",
  "products",
  "hjemmeside",
  "producer_type",
]);

// The exact 5-field "lockable vocabulary" the new admin gardssalg-set-
// field-lock endpoint (dev-request 2026-08-29-gardssalg-products-write-and-
// field-lock, Part B) accepts in its `field` body param — precisely the
// fields that have a CALLER-SUPPLIED write path today: the three
// applyGardssalgSetContentField fields, plus applyGardssalgSetProducerType
// and applyGardssalgSetProducts. Deliberately a DIFFERENT set from
// GARDSSALG_OWNER_LOCK_ELIGIBLE_FIELDS above, even though membership
// happens to differ by only one field today (hjemmeside is owner-lock-
// eligible — a claim-portal field — but is NOT in this admin lock
// vocabulary, since it is not one of the five fields the dev-request itself
// names, despite also having an admin write path via gardssalg-set-
// hjemmeside): that set answers "which fields does isGardssalgFieldOwnerLocked
// ever check a per-field lock for" (a READ-side concern, keyed to the
// claim-portal's own field list); this one answers "which fields is an
// admin allowed to WRITE a lock onto" (a request-validation concern, keyed
// to the dev-request's explicit scope). Every field in THIS set is also in
// that one — a lock this endpoint can write is always a lock
// isGardssalgFieldOwnerLocked will actually honor.
export type GardssalgLockableField =
  | "about_text"
  | "visit_text"
  | "opening_hours_text"
  | "producer_type"
  | "products";
export const GARDSSALG_LOCKABLE_FIELDS: readonly GardssalgLockableField[] = [
  "about_text",
  "visit_text",
  "opening_hours_text",
  "producer_type",
  "products",
];

/**
 * Per-field owner-lock policy for every gårdssalg write path that reads it
 * (rollback, applyGardssalgSetContentField/-SetProducerType/-SetProducts,
 * the content-refresh per-field skip, the hjemmeside-refresh skip). Two
 * layers, checked in this order:
 *
 *   A. FIELD-LEVEL, content_source-INDEPENDENT (added dev-request
 *      2026-08-29-gardssalg-products-write-and-field-lock, Part B): if
 *      fieldName is in GARDSSALG_OWNER_LOCK_ELIGIBLE_FIELDS and
 *      field_provenance.owner_locks.<fieldName> is present, the field is
 *      locked — REGARDLESS of the row's content_source. This is what makes
 *      the new admin gardssalg-set-field-lock endpoint's write actually
 *      protect anything: before this layer existed, owner_locks was only
 *      ever CONSULTED for content_source='claim' rows (layer B below), so an
 *      admin-set lock on any other content_source (null, enrichment-derived,
 *      'provider_site', etc — most rows, including live production ones)
 *      had ZERO effect anywhere this function gates — the lock would be
 *      written and then silently ignored by every caller. If no lock is
 *      present here, control falls through unchanged to layer B.
 *   B. ROW-LEVEL / content_source-based (dev-request 2026-08-03-gardssalg-
 *      owner-lock-rollback, PR #472 — pre-existing, UNCHANGED by this
 *      restructure):
 *      1. content_source === 'manual' -> always locked, unconditionally.
 *         Manual rows never consult owner_locks for this — the full-row
 *         freeze for manual rows is unchanged (and, since layer A already
 *         returned true if a lock were present, this branch is only ever
 *         reached with no lock present anyway — same outcome either way).
 *      2. content_source === 'claim':
 *         - fieldName in GARDSSALG_OWNER_LOCK_ELIGIBLE_FIELDS -> locked IFF
 *           field_provenance.owner_locks.<fieldName> is present. Layer A
 *           already performed exactly this lookup and would have returned
 *           true if it found one — reaching this branch means it did NOT,
 *           so the owner (or admin) never touched this field -> not locked.
 *         - any other fieldName (org_nr, epost, telefon, adresse,
 *           postnummer, poststed — fields owner_locks can never contain,
 *           since neither the claim portal nor the lock endpoint exposes
 *           them) -> always locked, unconditionally, same as before.
 *      3. any other content_source (null, enrichment-derived, etc.) -> not
 *         locked by row-level rules — an owner_locks entry for THIS field,
 *         if any, was already handled by layer A above.
 *
 * Net effect vs. the pre-restructure function: IDENTICAL behavior for every
 * (row, field) combination this function was ever called with before this
 * change (content_source='manual' rows: always true, unaffected by
 * owner_locks either way; content_source='claim' rows: same lookup, just
 * performed once instead of duplicated across two branches; any other
 * content_source with NO owner_locks entry: false, as before) — the ONLY
 * new case is a non-manual, non-claim row WITH an owner_locks entry for an
 * eligible field, which used to fall through to `return false` and now
 * correctly returns `true`. See src/services/gardssalg-claim.test.ts
 * (~line 1163+) and src/routes/opplevelser-brreg-website-discovery.test.ts
 * (~line 348+) for the existing coverage this preserves, and
 * opplevelser-gardssalg-owner-lock-content-refresh.test.ts /
 * opplevelser-gardssalg-owner-lock-retro-scan.test.ts for the new coverage.
 *
 * field_provenance is read defensively (same JSON-parse-with-try-catch
 * recipe used throughout this file, e.g. applyGardssalgProviderWebsite
 * above) — malformed JSON is treated as "no owner_locks" rather than
 * thrown.
 */
function gardssalgFieldHasOwnerLock(
  providerRow: { field_provenance?: string | null },
  fieldName: string
): boolean {
  if (!providerRow.field_provenance) return false;
  try {
    const parsed = JSON.parse(providerRow.field_provenance);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const ol = (parsed as Record<string, unknown>).owner_locks;
      if (ol && typeof ol === "object" && !Array.isArray(ol)) {
        return Object.prototype.hasOwnProperty.call(ol, fieldName);
      }
    }
  } catch {
    /* malformed existing JSON -> treat as no owner_locks rather than throw */
  }
  return false;
}

export function isGardssalgFieldOwnerLocked(
  providerRow: { content_source: string | null; field_provenance?: string | null },
  fieldName: string
): boolean {
  // Layer A — field-level, content_source-independent. See doc comment.
  if (
    GARDSSALG_OWNER_LOCK_ELIGIBLE_FIELDS.has(fieldName) &&
    gardssalgFieldHasOwnerLock(providerRow, fieldName)
  ) {
    return true;
  }

  // Layer B — row-level / content_source-based, unchanged from before this
  // restructure.
  if (providerRow.content_source === "manual") return true;
  if (providerRow.content_source === "claim") {
    if (!GARDSSALG_OWNER_LOCK_ELIGIBLE_FIELDS.has(fieldName)) return true;
    // Layer A already checked owner_locks.<fieldName> and found nothing
    // (otherwise this line would be unreachable) -> not locked.
    return false;
  }
  return false;
}

/**
 * Why isGardssalgFieldOwnerLocked() says this field is locked, in words the
 * CS dry run can show (dev-request 2026-11-26-cs-endring-som-eier-
 * opplevagent, §3), or null when it is not locked. The boolean always comes
 * from isGardssalgFieldOwnerLocked itself, so the two can never disagree.
 */
export function gardssalgOwnerLockReason(
  providerRow: { content_source: string | null; field_provenance?: string | null },
  fieldName: string
): string | null {
  if (!isGardssalgFieldOwnerLocked(providerRow, fieldName)) return null;
  if (GARDSSALG_OWNER_LOCK_ELIGIBLE_FIELDS.has(fieldName) && gardssalgFieldHasOwnerLock(providerRow, fieldName)) {
    return `owner_locks.${fieldName}`;
  }
  if (providerRow.content_source === "manual") return "content_source=manual";
  if (providerRow.content_source === "claim") return "eier-overtatt profil (content_source=claim)";
  return "owner_locked";
}

const GARDSSALG_LOCK_CHANGED_BY = "admin";

export type GardssalgFieldLockResult =
  | { ok: true; field: GardssalgLockableField; locked: boolean }
  | { ok: false; reason: "provider_not_found" };

/**
 * Admin-originated field lock/unlock — Part B, dev-request 2026-08-29-
 * gardssalg-products-write-and-field-lock. Backs POST /admin/gardssalg-set-
 * field-lock (routes/opplevelser.ts). `lock: true` writes, `lock: false`
 * clears, field_provenance.owner_locks.<field> — the EXACT SAME structure
 * the owner-claim flow already writes (updateClaimedProviderProfile,
 * gardssalg-claim.ts) and the SAME structure isGardssalgFieldOwnerLocked
 * (above) now honors REGARDLESS of content_source (see that function's own
 * doc comment, layer A, for why that fix was necessary). Consequence: this
 * lever needs NO new gate wiring anywhere — every existing write path
 * (applyGardssalgSetContentField, applyGardssalgSetProducerType,
 * applyGardssalgSetProducts) and the automated content-refresh/hjemmeside-
 * refresh per-field skip checks pick up an admin-set lock for free, because
 * they already call isGardssalgFieldOwnerLocked.
 *
 * Distinguishable from an owner-claim-set lock (which stamps ONLY
 * `{locked_at}` — no `locked_by` — see updateClaimedProviderProfile) via a
 * `locked_by: "admin"` marker added to the SAME lock object, per the
 * dev-request's own recommendation: reuse the existing structure and add a
 * distinguishing attribute, rather than invent a second parallel gate that
 * content-refresh would then need to learn about separately.
 *
 * Audit: ONE gardssalg_content_audit row per call. field_name is
 * `<field>_lock` — a SYNTHETIC marker, deliberately NOT the bare field
 * name. This is load-bearing, not cosmetic: GARDSSALG_ROLLBACKABLE_FIELDS /
 * planGardssalgContentRollback (below) key their "most recent audit row for
 * this (provider_id, field_name)" lookup off field_name alone, and
 * old_value/new_value on a lock/unlock audit row encode LOCK STATE, not the
 * field's actual content. Writing field_name='about_text' here would poison
 * the NEXT about_text rollback lookup — its `ORDER BY rowid DESC LIMIT 1`
 * would pick up THIS row and try to restore the about_text COLUMN to a
 * lock-state JSON blob. The `_lock`-suffixed name is never a member of
 * GARDSSALG_ROLLBACKABLE_FIELDS, so a rollback request naming it directly is
 * refused as "unknown_field", and a plain provider-wide rollback preview's
 * per-field scan (resolveGardssalgRollbackTargets's `SELECT DISTINCT
 * field_name` branch) picks it up as its own inert, never-rollbackable
 * pseudo-field — it can never collide with the real field's own audit
 * trail. old_value/new_value on this synthetic row still carry real
 * information (the actual prior/new lock object, JSON-stringified, or null
 * when there was/is none) — it's a genuine audit row, just one the rollback
 * planner is structurally unable to misinterpret as a content change.
 */
export function applyGardssalgFieldLock(
  providerId: string,
  field: GardssalgLockableField,
  lock: boolean,
  source: string
): GardssalgFieldLockResult {
  const db = getDb(VERTICAL);
  const row = db
    .prepare(`SELECT id, field_provenance FROM experience_providers WHERE id = ?`)
    .get(providerId) as { id: string; field_provenance: string | null } | undefined;
  if (!row) return { ok: false, reason: "provider_not_found" };

  // ── field_provenance.owner_locks merge (read-modify-write, preserves
  // every other field's entry AND every other key field_provenance already
  // holds) — same recipe as applyGardssalgSetContentField above, reused here
  // rather than re-derived.
  let provenance: Record<string, unknown> = {};
  if (row.field_provenance) {
    try {
      const parsed = JSON.parse(row.field_provenance);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        provenance = parsed as Record<string, unknown>;
      }
    } catch {
      /* malformed existing JSON -> treat as empty rather than clobber the write */
    }
  }
  const existingOwnerLocks = provenance.owner_locks;
  const ownerLocks: Record<string, unknown> =
    existingOwnerLocks && typeof existingOwnerLocks === "object" && !Array.isArray(existingOwnerLocks)
      ? { ...(existingOwnerLocks as Record<string, unknown>) }
      : {};
  const priorEntry = Object.prototype.hasOwnProperty.call(ownerLocks, field) ? ownerLocks[field] : null;

  const applyWithAudit = db.transaction(() => {
    let newEntry: Record<string, unknown> | null = null;
    if (lock) {
      newEntry = {
        locked_at: new Date().toISOString(),
        locked_by: GARDSSALG_LOCK_CHANGED_BY,
        source_url: source && source.trim() ? source.trim() : null,
      };
      ownerLocks[field] = newEntry;
    } else {
      delete ownerLocks[field];
    }
    provenance.owner_locks = ownerLocks;
    db.prepare(`UPDATE experience_providers SET field_provenance = @field_provenance WHERE id = @id`).run({
      id: providerId,
      field_provenance: JSON.stringify(provenance),
    });
    db.prepare(
      `INSERT INTO gardssalg_content_audit
         (id, provider_id, field_name, old_value, new_value, source_url, batch_id, changed_by, changed_at)
       VALUES (@id, @provider_id, @field_name, @old_value, @new_value, @source_url, NULL, @changed_by, datetime('now'))`
    ).run({
      id: uuid(),
      provider_id: providerId,
      field_name: `${field}_lock`,
      old_value: priorEntry === null ? null : JSON.stringify(priorEntry),
      new_value: newEntry === null ? null : JSON.stringify(newEntry),
      source_url: source && source.trim() ? source.trim() : null,
      changed_by: GARDSSALG_LOCK_CHANGED_BY,
    });
  });
  applyWithAudit();

  return { ok: true, field, locked: lock };
}

// Resolve the (provider_id, field_name) pairs a rollback request targets:
// batch_id -> every field any provider had touched under that batch;
// provider_id (+ optional field_name) -> that provider's field(s) with any
// audit history. Pure lookup — no writes, no idempotency checks (those
// happen in planGardssalgContentRollback).
//
// batch_id ordering (dev-request 2026-07-31-gardssalg-provider-dubletter-på-
// tvers-av-seeds, merge lever): `ORDER BY MAX(rowid) DESC` — the
// MOST-recently-written (provider_id, field_name) pair in the batch is
// restored FIRST — rather than the previous plain `SELECT DISTINCT` (whose
// row order was unspecified/implementation-defined). This matters for
// exactly one existing rollbackable field: org_nr carries a UNIQUE
// constraint, and the provider-merge lever's org_nr MOVE writes two audit
// rows in the SAME batch — clear the removed row's org_nr (earlier rowid),
// then set the survivor's org_nr to that value (later rowid). Restoring in
// insertion order would try to write the survivor's PRE-restore org_nr back
// onto the removed row WHILE the survivor still holds it — a live UNIQUE
// collision (reproduced by opplevelser-gardssalg-provider-dedup-merge.test.ts's
// own rollback coverage). Restoring in REVERSE-chronological (LIFO) order
// undoes the LATER write (survivor -> NULL) before the EARLIER one (removed
// row -> the value), which never collides. Every other rollbackable field on
// experience_providers has no UNIQUE constraint, so this ordering change is
// a no-op for every batch that doesn't contain this exact shape (each
// UPDATE's own correctness never depended on sibling-item order before).
//
// batch_id per target, and the chain-merge history-loss fix (2026-08-15,
// fix-up to the provider-merge lever above): the GROUP BY above collapses
// EVERY audit row a (provider_id, field_name) pair accumulated within the
// batch down to a single target — that's correct for the "which pairs does
// this batch touch" question, but a CHAIN merge within one batch (pair 1:
// remove=A,keep=B; pair 2, same batch_id: remove=B,keep=C — see this
// module's own doc comment on why chains across pairs in one batch are
// intentionally allowed) writes org_nr on B TWICE: once as a fill target
// (NULL -> X, when A->B happens) and once cleared back out (X -> NULL, when
// B->C happens). Both survive as separate gardssalg_content_audit rows —
// the GROUP BY here only ever discarded which ROW to key the target on, it
// never discarded the rows themselves. planGardssalgContentRollback (below)
// now uses that: for a batch-resolved target it looks up the EARLIEST row
// for that (provider_id, field_name) WITHIN THIS batch_id (not the global
// latest) to compute restore_to, which is the row whose old_value is the
// TRUE pre-batch value — for B above, that's the first (fill) row's
// old_value = NULL, correctly ignoring the intermediate X it only held
// transiently mid-batch. For every (provider_id, field_name) touched only
// ONCE in the batch (every existing case before this fix), the earliest
// row and the latest row are the SAME row, so this is a no-op — old
// single-write batches restore identically to before. Returning `batch_id`
// on each target here (rather than only accepting it as a resolveGardssalg-
// RollbackTargets input) is what lets planGardssalgContentRollback tell a
// batch-resolved target apart from a provider_id-resolved one and scope its
// lookup query accordingly — provider_id-resolved targets are UNCHANGED
// (still the global-latest-row lookup, since there's no batch to scope to).
//
// This was evaluated against the "reject chain-merges in one batch instead"
// fallback and rejected in favor of this resolver-side fix: chain merges are
// a real, intentional feature here (this module's own doc comment, and 4 of
// 6 pairs in the dev-request's own verified-pairs table move org_nr across a
// chain), so refusing them would be a feature regression, not just a bug
// fix — and the fix above is narrow (two functions, additive `batch_id` on
// the resolver's return shape, a single extra WHERE clause + ASC-vs-DESC
// flip in the lookup query) and provably reconstructs the true pre-batch
// state for arbitrarily long chains within a batch, not just the two-hop
// case: see opplevelser-gardssalg-provider-dedup-merge.test.ts's chain-merge
// rollback coverage.
function resolveGardssalgRollbackTargets(
  opts: GardssalgRollbackTarget
): Array<{ provider_id: string; field_name: string; batch_id?: string }> {
  const db = getDb(VERTICAL);
  if (opts.batch_id) {
    const rows = db
      .prepare(
        `SELECT provider_id, field_name FROM gardssalg_content_audit
          WHERE batch_id = ?
          GROUP BY provider_id, field_name
          ORDER BY MAX(rowid) DESC`
      )
      .all(opts.batch_id) as Array<{ provider_id: string; field_name: string }>;
    return rows.map((r) => ({ ...r, batch_id: opts.batch_id }));
  }
  if (opts.provider_id) {
    if (opts.field_name) {
      return [{ provider_id: opts.provider_id, field_name: opts.field_name }];
    }
    const rows = db
      .prepare(`SELECT DISTINCT field_name FROM gardssalg_content_audit WHERE provider_id = ?`)
      .all(opts.provider_id) as Array<{ field_name: string }>;
    return rows.map((r) => ({ provider_id: opts.provider_id as string, field_name: r.field_name }));
  }
  return [];
}

/**
 * Read-only: compute what a gårdssalg content rollback WOULD do, without
 * writing anything. For each targeted (provider_id, field_name) pair, finds
 * the MOST RECENT audit row and compares its old_value against the field's
 * CURRENT live value: if they already match, the field is already rolled
 * back (or was never actually changed) — skipped as "already_current"
 * rather than restorable, so a rollback is never blindly re-applied.
 * A field/provider with no audit row at all is skipped as "no_audit_row".
 * An unknown field_name (not one of the gårdssalg content-refresh/address-
 * enrichment writes in GARDSSALG_ROLLBACKABLE_FIELDS) is skipped as
 * "unknown_field" and never reaches SQL interpolation.
 */
export function planGardssalgContentRollback(
  opts: GardssalgRollbackTarget
): { restorable: GardssalgRollbackPlanItem[]; skipped: GardssalgRollbackSkip[] } {
  const db = getDb(VERTICAL);
  const targets = resolveGardssalgRollbackTargets(opts);
  const restorable: GardssalgRollbackPlanItem[] = [];
  const skipped: GardssalgRollbackSkip[] = [];

  for (const t of targets) {
    if (!GARDSSALG_ROLLBACKABLE_FIELDS.has(t.field_name)) {
      skipped.push({ provider_id: t.provider_id, field_name: t.field_name, reason: "unknown_field" });
      continue;
    }
    // ORDER BY rowid (SQLite's implicit insertion-order column), not
    // changed_at/id: changed_at has only second resolution (a write followed
    // by a rollback within the same second would tie), and id is a random
    // UUID with no relationship to insertion order — rowid is the only
    // column that reliably reflects "most recently inserted".
    //
    // Batch-scoped targets (t.batch_id set — see resolveGardssalgRollback-
    // Targets's doc comment on the 2026-08-15 chain-merge fix) look up the
    // EARLIEST row for this (provider_id, field_name) WITHIN THAT batch
    // (ORDER BY rowid ASC, WHERE batch_id = ...) instead of the global
    // latest: that row's old_value is the true pre-batch value, correctly
    // skipping past any intermediate value this same field held only
    // transiently mid-batch (e.g. org_nr passing through a middle row on its
    // way A->B->C in a chain merge). A provider_id-resolved target (no
    // batch_id — the plain, non-batch rollback path) is UNCHANGED: it keeps
    // the original global-latest lookup, since there is no batch to scope
    // to and this is the path the "already rolled back" idempotency check
    // (case (2) below) actually depends on.
    const latest = t.batch_id
      ? (db
          .prepare(
            `SELECT old_value, new_value, source_url, changed_at FROM gardssalg_content_audit
              WHERE provider_id = ? AND field_name = ? AND batch_id = ?
              ORDER BY rowid ASC LIMIT 1`
          )
          .get(t.provider_id, t.field_name, t.batch_id) as
          | { old_value: string | null; new_value: string | null; source_url: string | null; changed_at: string }
          | undefined)
      : (db
          .prepare(
            `SELECT old_value, new_value, source_url, changed_at FROM gardssalg_content_audit
              WHERE provider_id = ? AND field_name = ?
              ORDER BY rowid DESC LIMIT 1`
          )
          .get(t.provider_id, t.field_name) as
          | { old_value: string | null; new_value: string | null; source_url: string | null; changed_at: string }
          | undefined);
    if (!latest) {
      skipped.push({ provider_id: t.provider_id, field_name: t.field_name, reason: "no_audit_row" });
      continue;
    }
    const providerRow = db
      .prepare(
        `SELECT ${t.field_name} AS current_value, content_source, field_provenance FROM experience_providers WHERE id = ?`
      )
      .get(t.provider_id) as
      | { current_value: string | null; content_source: string | null; field_provenance: string | null }
      | undefined;
    if (!providerRow) {
      skipped.push({ provider_id: t.provider_id, field_name: t.field_name, reason: "no_audit_row" });
      continue;
    }
    // Same write guard as applyGardssalgProviderContent() (~line 2031): once a
    // provider's content_source is 'manual' or 'claim', the automated
    // pipeline never touches that row again — a rollback is part of the same
    // automated pipeline, so it must never overwrite manually-provided
    // content either, even if a stale audit row from before the claim/manual
    // edit makes the field look "restorable". Narrowed to per-field for
    // content_source='claim' rows via isGardssalgFieldOwnerLocked (dev-request
    // 2026-08-03-gardssalg-owner-lock-rollback) — see its doc comment.
    if (isGardssalgFieldOwnerLocked(providerRow, t.field_name)) {
      skipped.push({ provider_id: t.provider_id, field_name: t.field_name, reason: "manual_or_claim_source" });
      continue;
    }
    const currentValue = providerRow.current_value ?? null;
    // Idempotency — two cases where there's genuinely nothing to restore:
    //   (1) currentValue already equals the value we'd be restoring TO
    //       (latest.old_value) — someone already put it back, via this
    //       endpoint or otherwise.
    //   (2) the LATEST audit row is itself a previous rollback
    //       (source_url === GARDSSALG_ROLLBACK_MARKER) whose new_value
    //       already matches currentValue — i.e. this exact field was
    //       already rolled back and nothing has touched it since. This
    //       case matters because after a rollback, the "latest" audit row
    //       becomes the ROLLBACK's own row (old_value = the pre-rollback
    //       value, new_value = the restored value); naively using ITS
    //       old_value as the next restore target would restore the
    //       pre-rollback (undesired) value right back — i.e. undo the undo.
    //       Case (1) alone does not catch this, since currentValue (the
    //       restored value) generally does NOT equal that row's old_value
    //       (the pre-rollback value).
    const alreadyAtRestoreTarget = currentValue === (latest.old_value ?? null);
    const alreadyRolledBack =
      latest.source_url === GARDSSALG_ROLLBACK_MARKER && currentValue === (latest.new_value ?? null);
    if (alreadyAtRestoreTarget || alreadyRolledBack) {
      skipped.push({ provider_id: t.provider_id, field_name: t.field_name, reason: "already_current" });
      continue;
    }
    restorable.push({
      provider_id: t.provider_id,
      field_name: t.field_name,
      current_value: currentValue,
      restore_to: latest.old_value ?? null,
    });
  }

  return { restorable, skipped };
}

/**
 * Thrown by applyGardssalgContentRollback when ANY item in the batch fails
 * to apply (2026-08-15 chain-merge-rollback fix-up — the whole-batch
 * transaction safety net described on that function's own doc comment).
 * Distinguishing this from a generic thrown error lets the route layer
 * (POST /admin/gardssalg-content-rollback, opplevelser.ts) tell the caller
 * plainly that the rollback did NOT happen at all — better-sqlite3 has
 * already rolled back every write this call attempted — rather than
 * returning a bare, uninformative 500 that leaves an operator unsure
 * whether the batch is half-applied. `cause` carries the original thrown
 * error (e.g. the SqliteError for a UNIQUE constraint violation) for
 * logging/diagnosis.
 */
export class GardssalgRollbackApplyError extends Error {
  constructor(message: string, cause?: unknown) {
    super(message, cause !== undefined ? { cause } : undefined);
    this.name = "GardssalgRollbackApplyError";
  }
}

/**
 * Apply a previously-planned gårdssalg content rollback (see
 * planGardssalgContentRollback): restores experience_providers.<field_name>
 * to `restore_to` for every item, and — critically — inserts a NEW
 * gardssalg_content_audit row per restore (old_value = the value
 * immediately before the rollback, new_value = the restored value,
 * changed_by='system', source_url carries an `internal://rollback` marker)
 * so the rollback itself is auditable and the audit trail is never
 * silently mutated or deleted. field_name is re-validated against the same
 * allow-list as planGardssalgContentRollback (defense in depth — items
 * should already be plan() output, but this function never trusts
 * field_name blindly). content_source is likewise re-verified right before
 * each write (same defense in depth — items should already have been
 * filtered by plan()'s manual/claim check, but this function never trusts
 * that blindly either): if a provider's content_source is 'manual' or
 * 'claim', the item is skipped entirely (no write, no audit row, omitted
 * from the returned `restored` array) rather than restored.
 *
 * Whole-batch atomicity (2026-08-15, chain-merge-rollback fix-up): the ENTIRE
 * loop below runs inside ONE outer db.transaction — previously each item ran
 * in its OWN separate transaction, with nothing wrapping the loop itself, so
 * a failure partway through a multi-item batch (e.g. a UNIQUE constraint
 * violation restoring a chain-merged field — see resolveGardssalgRollback-
 * Targets's doc comment) left every item BEFORE the failure already
 * committed and every item AFTER it never attempted: a silently
 * half-applied, corrupted rollback. Wrapping the whole loop makes it
 * all-or-nothing — if ANY item throws (this bug or any future one),
 * better-sqlite3 rolls back every write this call made, and the DB is left
 * byte-for-byte as it was before the call. The exception is re-thrown as
 * GardssalgRollbackApplyError so the caller can tell "atomically failed,
 * nothing applied" apart from other failure modes. This is a general
 * robustness fix to shared rollback machinery, independent of the
 * chain-merge case that surfaced it — it protects every caller of this
 * function, not just the provider-merge lever's batches.
 */
export function applyGardssalgContentRollback(
  items: GardssalgRollbackPlanItem[]
): Array<{ provider_id: string; field_name: string; restored_to: string | null }> {
  const db = getDb(VERTICAL);
  const restored: Array<{ provider_id: string; field_name: string; restored_to: string | null }> = [];

  const runAll = db.transaction((batchItems: GardssalgRollbackPlanItem[]) => {
    for (const item of batchItems) {
      if (!GARDSSALG_ROLLBACKABLE_FIELDS.has(item.field_name)) continue;
      // Same write guard as applyGardssalgProviderContent() (~line 2031) and
      // planGardssalgContentRollback's manual/claim check above — re-verified
      // here, right before the UPDATE, rather than trusting that this item
      // already passed that check in plan()'s `restorable` list. If a manual
      // or claim edit reaches this function anyway, skip it silently: no
      // write, no audit row, and it's simply omitted from `restored`. Narrowed
      // to per-field for content_source='claim' rows via
      // isGardssalgFieldOwnerLocked (dev-request 2026-08-03-gardssalg-owner-
      // lock-rollback) — see its doc comment.
      const providerRow = db
        .prepare(`SELECT content_source, field_provenance FROM experience_providers WHERE id = ?`)
        .get(item.provider_id) as
        | { content_source: string | null; field_provenance: string | null }
        | undefined;
      if (providerRow && isGardssalgFieldOwnerLocked(providerRow, item.field_name)) {
        continue;
      }
      db.prepare(`UPDATE experience_providers SET ${item.field_name} = @val WHERE id = @id`).run({
        val: item.restore_to,
        id: item.provider_id,
      });
      db.prepare(
        `INSERT INTO gardssalg_content_audit
           (id, provider_id, field_name, old_value, new_value, source_url, batch_id, changed_by, changed_at)
         VALUES (@id, @provider_id, @field_name, @old_value, @new_value, @source_url, NULL, 'system', datetime('now'))`
      ).run({
        id: uuid(),
        provider_id: item.provider_id,
        field_name: item.field_name,
        old_value: item.current_value,
        new_value: item.restore_to,
        source_url: GARDSSALG_ROLLBACK_MARKER,
      });
      restored.push({ provider_id: item.provider_id, field_name: item.field_name, restored_to: item.restore_to });
    }
  });

  try {
    runAll(items);
  } catch (e: any) {
    // better-sqlite3 has already rolled the whole transaction back by the
    // time this catch runs — `restored` (built up inside the transaction
    // closure above) is discarded rather than returned, since none of it
    // actually persisted.
    throw new GardssalgRollbackApplyError(
      `gardssalg content rollback failed atomically — no changes were applied: ${e?.message ?? String(e)}`,
      e
    );
  }

  return restored;
}

// ─── Gårdssalg field-concordance review-queue approval (orchestrator
// dev-request 2026-08-03-gardssalg-field-concordance-review-approve) ────────
// The missing consumer for gardssalg_field_concordance_review_queue (see its
// schema doc comment, init-experiences.ts, and applyGardssalgFieldConcordance
// above — the scanner that populates the queue but never resolves it). Same
// strict "confirmation surface, never an arbitrary-write surface" contract as
// applyGardssalgProviderOrgnr/applyGardssalgProviderWebsite's own approve
// levers: the route (routes/opplevelser.ts) only ever calls this with the
// EXACT (provider_id, field_name, found_value) triple the queue itself
// carries, having already rejected anything else.

/** Field names this approval function may ever write. adresse/postnummer/
 *  poststed/opening_hours_text (the four presence-only GFC fields) are
 *  deliberately NEVER in this set — they can never land an avvik in the
 *  queue in the first place (see GFC_AVVIK_CAPABLE_FIELDS), and this
 *  function must reject them even if a caller tried anyway. Validated BEFORE
 *  fieldName is ever used in a SQL string. */
const GFC_APPROVAL_FIELDS = new Set(["epost", "telefon", "mobil"]);

export type GfcApprovalResult = {
  provider_id: string;
  field_name: string;
  written: boolean;
  reason?:
    | "invalid_field"
    | "not_found"
    | "owner_locked"
    | "stale_current_value"
    | "rollback_vetoed"
    | "already_blank";
};

/**
 * Apply ONE confirmed gardssalg_field_concordance_review_queue finding to
 * experience_providers.<fieldName>. Unlike every other gårdssalg write
 * helper in this file (applyGardssalgProviderContact et al., which are
 * fill-only — they only ever write when the existing value is blank), this
 * one OVERWRITES a non-blank value: the entire point of an `avvik` finding
 * is "the stored value contradicts the producer's own verified homepage",
 * so a confirmed approval must be able to correct it, not just fill a gap.
 *
 * Guard order (first failing gate wins, no DB write on any of them):
 *   1. fieldName not in GFC_APPROVAL_FIELDS -> "invalid_field", no DB call
 *      at all (defense in depth — field_name can arrive from an admin
 *      request body one hop up).
 *   2. provider not found -> "not_found".
 *   3. isGardssalgFieldOwnerLocked(row, fieldName) -> "owner_locked" (the
 *      SAME per-field lock policy every other gårdssalg write helper in this
 *      file consults — see its own doc comment. mobil is not in
 *      GARDSSALG_OWNER_LOCK_ELIGIBLE_FIELDS, so for content_source='claim'
 *      rows it always falls into that helper's "any other fieldName ->
 *      always locked" branch, same as epost/telefon today).
 *   4. gardssalgContactFieldWasRolledBack(providerId, fieldName) -> true ->
 *      "rollback_vetoed" (2026-08-09 gap fix). Without this gate a human who
 *      deliberately rolled back a bad epost/telefon/mobil value (POST
 *      /admin/gardssalg-content-rollback) could have that exact value
 *      silently re-written the next time the field-concordance scanner
 *      re-flags it as an avvik and someone approves the (now stale, but
 *      byte-identical-looking) finding — the same "an undo that un-undoes
 *      itself" failure applyGardssalgProviderContact already guards against
 *      for its own fill-only writes (see gardssalgContactFieldWasRolledBack's
 *      own doc comment). Fail-closed: checked BEFORE staleness, so a vetoed
 *      field is rejected as vetoed even if expectedCurrentValue happens to
 *      still match. The lever to deliberately override this veto is
 *      applyGardssalgRollbackVetoOverride below — this function itself never
 *      bypasses it.
 *   5. the row's CURRENT value for fieldName (trimmed, blank -> null)
 *      doesn't match `expectedCurrentValue` (same normalisation) ->
 *      "stale_current_value" — something else already changed the field
 *      since this finding was queued; approving the stale finding would
 *      silently clobber that other change.
 *
 * On success: read-modify-write field_provenance[fieldName] (defensive JSON
 * parse, malformed/missing -> {}, never clobbers other keys — same recipe as
 * applyGardssalgProviderContact above), UPDATE the column, and insert one
 * gardssalg_content_audit row (old_value = the true pre-write trimmed
 * current value, new_value = newValue, source_url = the same value stamped
 * into field_provenance) — all inside one db.transaction. Returns
 * `{written: true}` (no `reason`).
 */
export function applyGardssalgFieldConcordanceApproval(
  providerId: string,
  fieldName: string,
  expectedCurrentValue: string | null,
  newValue: string,
  batchId?: string
): GfcApprovalResult {
  if (!GFC_APPROVAL_FIELDS.has(fieldName)) {
    return { provider_id: providerId, field_name: fieldName, written: false, reason: "invalid_field" };
  }

  const db = getDb(VERTICAL);
  const row = db
    .prepare(
      `SELECT id, content_source, epost, telefon, mobil, hjemmeside, field_provenance
         FROM experience_providers WHERE id = ?`
    )
    .get(providerId) as
    | {
        id: string;
        content_source: string | null;
        epost: string | null;
        telefon: string | null;
        mobil: string | null;
        hjemmeside: string | null;
        field_provenance: string | null;
      }
    | undefined;
  if (!row) {
    return { provider_id: providerId, field_name: fieldName, written: false, reason: "not_found" };
  }

  if (isGardssalgFieldOwnerLocked(row, fieldName)) {
    return { provider_id: providerId, field_name: fieldName, written: false, reason: "owner_locked" };
  }

  if (gardssalgContactFieldWasRolledBack(providerId, fieldName)) {
    return { provider_id: providerId, field_name: fieldName, written: false, reason: "rollback_vetoed" };
  }

  const normalise = (v: string | null | undefined): string | null => {
    if (v === null || v === undefined) return null;
    const trimmed = String(v).trim();
    return trimmed === "" ? null : trimmed;
  };
  const currentValueRaw = (row as unknown as Record<string, string | null>)[fieldName] ?? null;
  const currentValue = normalise(currentValueRaw);
  if (currentValue !== normalise(expectedCurrentValue)) {
    return { provider_id: providerId, field_name: fieldName, written: false, reason: "stale_current_value" };
  }

  const evidenceUrl = row.hjemmeside || "internal://field-concordance-review-approve";

  let provenance: Record<string, { source_url: string; fetched_at: string }> = {};
  if (row.field_provenance) {
    try {
      const parsed = JSON.parse(row.field_provenance);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        provenance = parsed as Record<string, { source_url: string; fetched_at: string }>;
      }
    } catch {
      /* malformed existing JSON -> treat as empty rather than clobber the write */
    }
  }
  provenance[fieldName] = { source_url: evidenceUrl, fetched_at: new Date().toISOString() };

  const applyWithAudit = db.transaction(() => {
    db.prepare(
      `UPDATE experience_providers SET ${fieldName} = @newValue, field_provenance = @field_provenance, updated_at = datetime('now') WHERE id = @id`
    ).run({ id: providerId, newValue, field_provenance: JSON.stringify(provenance) });
    db.prepare(
      `INSERT INTO gardssalg_content_audit
         (id, provider_id, field_name, old_value, new_value, source_url, batch_id, changed_by, changed_at)
       VALUES (@id, @provider_id, @field_name, @old_value, @new_value, @source_url, @batch_id, 'system', datetime('now'))`
    ).run({
      id: uuid(),
      provider_id: providerId,
      field_name: fieldName,
      old_value: currentValue,
      new_value: newValue,
      source_url: evidenceUrl,
      batch_id: batchId ?? null,
    });
  });
  applyWithAudit();

  return { provider_id: providerId, field_name: fieldName, written: true };
}

// ─── Gårdssalg field-concordance CLEAR (2026-08-09, dev-request 2026-08-09-
// epost-korrigering-paa-plass) ──────────────────────────────────────────────
//
// applyGardssalgFieldConcordanceApproval above CORRECTS epost/telefon/mobil —
// it always writes a caller-supplied non-blank newValue. It has no way to
// express "this field should become blank": a `field_concordance` scan that
// finds NOTHING on the page verdicts ikke_funnet_på_siden, which (per that
// module's own doc comment) deliberately conflates "genuinely absent from a
// successfully-fetched page" with "the page couldn't even be fetched" —
// there is no approval lever that can act on the former without also being
// exposed to the latter's fail-open risk.
//
// This function is that lever, but DELIBERATELY NOT a generalization of
// applyGardssalgFieldConcordanceApproval — it is narrower on purpose:
//   - fieldName is NOT a parameter. It is hardcoded to "epost" inside this
//     function's own body, never selected by a caller. This is the ONE path
//     in this codebase that can null out a previously-non-blank contact
//     field, so its blast radius must stay structurally scoped to epost
//     only — a generalized "clear any field" lever would let one careless
//     caller null telefon/mobil/hjemmeside/etc. through the same door, and
//     each of those has different downstream consumers and different risk.
//     If a future dev-request needs the same lever for another field, that
//     is a new, equally narrow function, not a widened version of this one.
//   - This function does NOT fetch anything and does NOT decide "genuinely
//     absent" — that judgment is the CALLER's (the route below) to make,
//     via a FRESH, same-request, successful crFetchGardssalgContent +
//     checkEmailField(...) === "ikke_funnet_på_siden" check. This function
//     only performs the guarded write once that judgment has already been
//     made; it trusts its caller completely on that point, so every caller
//     MUST have just proven genuine absence on a live page, never on a
//     cached/batched verdict (the exact ambiguity the module doc comment
//     above warns about).
//
// Guard order (first failing gate wins, no DB write on any of them) — SAME
// three guards applyGardssalgFieldConcordanceApproval runs, in the same
// order, plus one this function alone needs:
//   1. provider not found -> "not_found".
//   2. isGardssalgFieldOwnerLocked(row, "epost") -> "owner_locked" (mobil/
//      epost/telefon are never in GARDSSALG_OWNER_LOCK_ELIGIBLE_FIELDS, so
//      for content_source='claim' rows this always falls into that helper's
//      "any other fieldName -> always locked" branch, same as the approval
//      lever above).
//   3. gardssalgContactFieldWasRolledBack(providerId, "epost") ->
//      "rollback_vetoed" — same "an undo that un-undoes itself" gap the
//      approval lever's own guard closes (see its doc comment), equally
//      real here: a human who deliberately rolled epost back to a specific
//      (possibly non-blank) value must not have that decision silently
//      overwritten by an unrelated "the page doesn't show anything anymore"
//      clear.
//   4. the row's CURRENT epost (trimmed) is already blank/null ->
//      "already_blank" — nothing to clear, and nulling an already-NULL
//      column would still be a no-op write with a misleading audit row, so
//      this is refused before touching the DB rather than silently
//      succeeding at nothing.
//
// On success: read-modify-write field_provenance.epost (defensive JSON
// parse, malformed/missing -> {}, never clobbers other keys — same recipe as
// applyGardssalgFieldConcordanceApproval), UPDATE epost to NULL, and insert
// one gardssalg_content_audit row (old_value = the true pre-write trimmed
// epost value, new_value = NULL, source_url = evidenceUrl) — all inside one
// db.transaction. Returns `{written: true}` (no `reason`).
export function applyGardssalgFieldConcordanceClear(
  providerId: string,
  evidenceUrl: string,
  batchId?: string
): GfcApprovalResult {
  const db = getDb(VERTICAL);
  const row = db
    .prepare(
      `SELECT id, content_source, epost, field_provenance
         FROM experience_providers WHERE id = ?`
    )
    .get(providerId) as
    | {
        id: string;
        content_source: string | null;
        epost: string | null;
        field_provenance: string | null;
      }
    | undefined;
  if (!row) {
    return { provider_id: providerId, field_name: "epost", written: false, reason: "not_found" };
  }

  if (isGardssalgFieldOwnerLocked(row, "epost")) {
    return { provider_id: providerId, field_name: "epost", written: false, reason: "owner_locked" };
  }

  if (gardssalgContactFieldWasRolledBack(providerId, "epost")) {
    return { provider_id: providerId, field_name: "epost", written: false, reason: "rollback_vetoed" };
  }

  const currentValue = (row.epost || "").trim() || null;
  if (!currentValue) {
    return { provider_id: providerId, field_name: "epost", written: false, reason: "already_blank" };
  }

  let provenance: Record<string, { source_url: string; fetched_at: string }> = {};
  if (row.field_provenance) {
    try {
      const parsed = JSON.parse(row.field_provenance);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        provenance = parsed as Record<string, { source_url: string; fetched_at: string }>;
      }
    } catch {
      /* malformed existing JSON -> treat as empty rather than clobber the write */
    }
  }
  provenance.epost = { source_url: evidenceUrl, fetched_at: new Date().toISOString() };

  const applyWithAudit = db.transaction(() => {
    db.prepare(
      `UPDATE experience_providers SET epost = NULL, field_provenance = @field_provenance, updated_at = datetime('now') WHERE id = @id`
    ).run({ id: providerId, field_provenance: JSON.stringify(provenance) });
    db.prepare(
      `INSERT INTO gardssalg_content_audit
         (id, provider_id, field_name, old_value, new_value, source_url, batch_id, changed_by, changed_at)
       VALUES (@id, @provider_id, @field_name, @old_value, @new_value, @source_url, @batch_id, 'system', datetime('now'))`
    ).run({
      id: uuid(),
      provider_id: providerId,
      field_name: "epost",
      old_value: currentValue,
      new_value: null,
      source_url: evidenceUrl,
      batch_id: batchId ?? null,
    });
  });
  applyWithAudit();

  return { provider_id: providerId, field_name: "epost", written: true };
}

// ─── Gårdssalg rollback-veto override (2026-08-09, criterion 4 — closes the
// gap opened by applyGardssalgFieldConcordanceApproval's new rollback_vetoed
// guard above) ───────────────────────────────────────────────────────────────
// A rollback veto (gardssalgContactFieldWasRolledBack) is a deliberate,
// permanent-until-overridden human decision — correct as a default, but a
// human/orchestrator sometimes DOES want to let a field become writable again
// (e.g. the original rollback turns out to have been a mistake, or new
// evidence supersedes it). This is that lever: a single-item, explicitly
// justified override that changes ONLY eligibility, never the field's stored
// content — it must never be confused with (or substitute for) actually
// approving a new value, which still goes through
// applyGardssalgFieldConcordanceApproval's own guard chain afterwards.

export type GardssalgRollbackVetoOverrideResult = {
  provider_id: string;
  field_name: string;
  overridden: boolean;
  reason?: "invalid_field" | "justification_required" | "not_found" | "not_vetoed";
};

/**
 * Read-only precheck for applyGardssalgRollbackVetoOverride: computes and
 * returns the SAME result the apply path would, without ever writing to the
 * DB (backs the dry-run branch of POST /admin/gardssalg-rollback-veto-
 * override). Guard order mirrors the apply function exactly — see its doc
 * comment.
 */
export function planGardssalgRollbackVetoOverride(
  providerId: string,
  fieldName: string,
  justification: string
): GardssalgRollbackVetoOverrideResult {
  if (!GFC_APPROVAL_FIELDS.has(fieldName)) {
    return { provider_id: providerId, field_name: fieldName, overridden: false, reason: "invalid_field" };
  }

  const trimmedJustification = typeof justification === "string" ? justification.trim() : "";
  if (trimmedJustification === "") {
    return { provider_id: providerId, field_name: fieldName, overridden: false, reason: "justification_required" };
  }

  const db = getDb(VERTICAL);
  const row = db.prepare(`SELECT id FROM experience_providers WHERE id = ?`).get(providerId) as
    | { id: string }
    | undefined;
  if (!row) {
    return { provider_id: providerId, field_name: fieldName, overridden: false, reason: "not_found" };
  }

  if (!gardssalgContactFieldWasRolledBack(providerId, fieldName)) {
    return { provider_id: providerId, field_name: fieldName, overridden: false, reason: "not_vetoed" };
  }

  return { provider_id: providerId, field_name: fieldName, overridden: true };
}

/**
 * Deliberately override a live rollback veto (gardssalgContactFieldWasRolledBack)
 * for ONE (provider_id, fieldName) pair, so the field becomes writable again
 * by the normal fill-only / concordance-approval paths. `fieldName` is
 * validated against the SAME GFC_APPROVAL_FIELDS allow-list
 * applyGardssalgFieldConcordanceApproval uses (epost/telefon/mobil only) —
 * BEFORE any SQL, defense in depth, since fieldName can arrive from an admin
 * request body one hop up.
 *
 * Guard order (first failing gate wins):
 *   1. fieldName not in GFC_APPROVAL_FIELDS -> "invalid_field", no SQL at all.
 *   2. justification missing/blank (after .trim()) -> "justification_required",
 *      no write, and — unlike every other guard here — checked BEFORE the DB
 *      is ever queried for the provider at all: an override with no stated
 *      reason should never even reveal whether the provider/veto exist.
 *   3. provider not found -> "not_found".
 *   4. gardssalgContactFieldWasRolledBack(providerId, fieldName) is false ->
 *      "not_vetoed" — nothing to override, avoided as a no-op rather than
 *      silently "succeeding" at doing nothing.
 *
 * On success: inserts exactly ONE new gardssalg_content_audit row —
 * old_value AND new_value both set to the field's CURRENT stored value (this
 * lever changes eligibility only; it NEVER touches experience_providers, so
 * the field's content is byte-identical before and after), source_url the
 * new GARDSSALG_ROLLBACK_VETO_OVERRIDE_MARKER sentinel (distinct from
 * GARDSSALG_ROLLBACK_MARKER — see its own doc comment for why that
 * distinction is what actually lifts the veto), notes the trimmed
 * justification silently truncated to 1000 chars (mirrors the
 * gardssalg-booking-activation `note` truncation convention, except this
 * field is REQUIRED rather than optional), changed_by 'admin', batch_id
 * carried through if given. The table is insert-only — this NEVER
 * UPDATEs/DELETEs the pre-existing rollback-marker row or any other audit
 * row.
 */
export function applyGardssalgRollbackVetoOverride(
  providerId: string,
  fieldName: string,
  justification: string,
  batchId?: string
): GardssalgRollbackVetoOverrideResult {
  if (!GFC_APPROVAL_FIELDS.has(fieldName)) {
    return { provider_id: providerId, field_name: fieldName, overridden: false, reason: "invalid_field" };
  }

  const trimmedJustification = typeof justification === "string" ? justification.trim() : "";
  if (trimmedJustification === "") {
    return { provider_id: providerId, field_name: fieldName, overridden: false, reason: "justification_required" };
  }
  const notes = trimmedJustification.slice(0, 1000);

  const db = getDb(VERTICAL);
  const row = db.prepare(`SELECT id, ${fieldName} AS current_value FROM experience_providers WHERE id = ?`).get(
    providerId
  ) as { id: string; current_value: string | null } | undefined;
  if (!row) {
    return { provider_id: providerId, field_name: fieldName, overridden: false, reason: "not_found" };
  }

  if (!gardssalgContactFieldWasRolledBack(providerId, fieldName)) {
    return { provider_id: providerId, field_name: fieldName, overridden: false, reason: "not_vetoed" };
  }

  const currentValue = row.current_value ?? null;
  db.prepare(
    `INSERT INTO gardssalg_content_audit
       (id, provider_id, field_name, old_value, new_value, source_url, batch_id, changed_by, notes, changed_at)
     VALUES (@id, @provider_id, @field_name, @old_value, @new_value, @source_url, @batch_id, 'admin', @notes, datetime('now'))`
  ).run({
    id: uuid(),
    provider_id: providerId,
    field_name: fieldName,
    old_value: currentValue,
    new_value: currentValue,
    source_url: GARDSSALG_ROLLBACK_VETO_OVERRIDE_MARKER,
    batch_id: batchId ?? null,
    notes,
  });

  return { provider_id: providerId, field_name: fieldName, overridden: true };
}

export type GardssalgFieldConcordanceReviewQueueEntry = {
  id: string;
  provider_id: string;
  provider_name: string | null;
  field_name: string;
  current_value: string | null;
  found_value: string | null;
  reason: string;
  batch_id: string | null;
  created_at: string;
  updated_at: string;
};

/** Lists all current gardssalg_field_concordance_review_queue entries,
 *  newest-updated first. Read-only, backs GET /admin/gardssalg-field-
 *  concordance-review-queue. Mirrors listGardssalgOrgnrReviewQueue's
 *  shape/typing style. */
export function listGardssalgFieldConcordanceReviewQueue(): GardssalgFieldConcordanceReviewQueueEntry[] {
  const db = getDb(VERTICAL);
  return db
    .prepare(`SELECT * FROM gardssalg_field_concordance_review_queue ORDER BY updated_at DESC`)
    .all() as GardssalgFieldConcordanceReviewQueueEntry[];
}

/** Removes ONE (provider_id, field_name) entry from
 *  gardssalg_field_concordance_review_queue. IMPORTANT: unlike
 *  clearGardssalgOrgnrReviewQueueEntry/clearGardssalgWebsiteReviewQueueEntry
 *  (both UNIQUE(provider_id) only), this table is UNIQUE(provider_id,
 *  field_name) — a single producer can have up to 3 independently-pending
 *  avvik rows (epost/telefon/mobil). The DELETE is scoped to BOTH columns so
 *  approving one field never wrongly deletes a different still-pending field
 *  for the same provider. Never throws if no row exists. */
export function clearGardssalgFieldConcordanceReviewQueueEntry(providerId: string, fieldName: string): void {
  const db = getDb(VERTICAL);
  db.prepare(`DELETE FROM gardssalg_field_concordance_review_queue WHERE provider_id = ? AND field_name = ?`).run(
    providerId,
    fieldName
  );
}
