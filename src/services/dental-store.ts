// ─── Dental Store — Phase 6 (PR-89) ─────────────────────────────────
//
// CRUD for the dental marketplace. ALL queries hit /data/dental.db
// via getDb('dental') — NEVER references the rfb `agents` table.
//
// Mirrors the conventions of src/services/knowledge-service.ts:
//   - uses better-sqlite3 prepared statements
//   - uuid for primary keys
//   - Zod for input validation
//   - JSON-array fields are stored as TEXT (SQLite convention)
//
// AMBULANT MODEL: createAffiliation + recomputeAvailableSpecialties
// keep dental_agents.available_specialties in sync with the
// authoritative source (dental_clinic_affiliations).

import { v4 as uuid } from "uuid";
import { z } from "zod";
import { getDb } from "../database/db-factory";
// dev-request 2026-07-12-dental-enrichment-universe-growth-and-queue-hygiene,
// slice 4a: reuse the same read-existing → merge → write field_provenance
// idiom already used by the generic PUT route (dental.ts) and the Places-
// backfill block, for Stage V's own corrections. Precedent for a service
// importing this helper from routes/admin-knowledge.ts already exists
// (src/services/search-enrich-sweep.ts) — no circular dependency (that file
// imports only express/db/utils, never dental-store).
import { mergeFieldProvenance } from "../routes/admin-knowledge";
// dev-request 2026-09-03-dental-catalog-class-public-filter (slice 1b): the
// PUBLIC list/count/sitemap functions below gate an additive catalog_class
// exclusion behind this flag -- see the doc comment on the helper itself
// for why it's a separate knob from the claim-pool's filter.
import { DENTAL_CLINIC_CLASS_SQL } from "./dental-catalog-class";
// dev-request 2026-10-01-dental-testrad-ut-av-offentlig-visning: every
// list/count/sitemap/poststed read below skips the synthetic schema-probe row
// (see the constant's doc comment). Single-row lookups (getDentalAgentById/
// ByOrgnr) deliberately do NOT -- the probe's PUT write path and by-id
// read-back go through them; public callers check isDentalSyntheticProbeId().
import { DENTAL_NOT_SYNTHETIC_PROBE_SQL } from "./dental-contamination";
// dev-request 2026-10-16-tannlege-sok-naturlig-sprak (S2): fylke input is
// folded to the canonical 2024 name, name words are LIKE-escaped, and the
// specialty filter also matches the vocabulary's title stems.
import { normaliseFylke } from "./norway-fylke";
import { escapeLike } from "./search-intent/norwegian-query";
import { clinicSpecialties, findSearchSpecialty, specialtyTitleWords } from "../config/dental-search-vocabulary";
// dev-request 2026-10-16-tannlege-sok-naturlig-sprak (S2b): on public surfaces
// the akutt filter is the claim the card shows, not the raw acute_vakt flag.
import { DENTAL_ACUTE_CLAIM_SQL, DENTAL_ACUTE_VAKT_SQL } from "./dental-acute-claim";
import { DENTAL_HELFO_CLAIM_SQL, HELFO_CLAIM_REQUIRES_SOURCE, dentalHelfoClaimSql } from "./dental-helfo-claim";
// dev-request 2026-10-16-rfb-strukturerte-data-tredjepartsrating-og-places-
// treffvakt (A4-D): the sitemap's thin-profile check reads the values the
// clinic page shows. dental-places-display.ts imports only types from here.
import { isPrivateEnkAddress, shownDentalAgent } from "./dental-places-display";
// A2A dev-request 2026-10-16-finn-tannlege-tillit-kilder-metode-ikon (F2-S8):
// on public surfaces «verified» (filter, order) is the read-time claim, and
// hydrateAgent carries what the claim reads. The module imports no store.
import { countRichFields, dentalVerifiedClaimSql } from "./dental-verified-claim";
// A2A dev-request 2026-10-16-finn-tannlege-tillit-kilder-metode-ikon (F2-S10):
// the rows the May 2026 directory import added on its own are not public.
// Every public query below ANDs dentalPublicRowSql() next to its
// verification_status != 'rejected' (dental-import-display.test.ts checks
// each one). The module imports no store.
// A2A dev-request 2026-12-30-dental-orgnr-fra-brreg-underenheter: a public
// query that filters, counts or sorts on a column also asks whether the clinic
// shows it (dentalSubUnitShowsSql; always true but for a clinic that got its
// org.nr. from a Brreg sub-unit).
import {
  dentalPublicRowSql,
  dentalShownColumnSql,
  dentalSubUnitShowsSql,
  importValuesHidden,
  isSubUnitRow,
  SUB_UNIT_ACUTE_VALUE_SQL,
} from "./dental-import-display";
// A2A dev-request 2026-12-28-cs-endringsvei-mangler-for-dental: the columns a
// clinic itself has corrected, which updateDentalAgent and Stage V leave
// alone. The module imports nothing.
import {
  DENTAL_OWNER_LOCK_COLUMN,
  parseDentalOwnerLocks,
  provenanceKeepingOwnerLocked,
  withoutAkuttFocus,
  withoutOwnerLocked,
  type DentalOwnerLocks,
} from "./dental-owner-lock";

// ─── Schemas (input validation) ─────────────────────────────────────

const HelfoAgreementSchema = z.enum(["true", "false", "unknown"]);
const VerificationStatusSchema = z.enum([
  "pending_verify",
  "verified",
  "needs_review",
  "rejected",
]);

// 2026-08-25 production data audit (dental price_band off-spec values):
// canonical price_band enum per verticals/dental/dental-specific.yaml.
// Single source of truth — reused both by the write-path schema below
// (DentalAgentSchema.price_band) and by updateDentalPriceBand()'s own
// runtime guard further down in this file. Previously that guard lived
// next to updateDentalPriceBand() only, as a Set, with the schema left as
// a bare z.string() — so the generic PUT /agents/:id route (the actual
// production write path; updateDentalPriceBand() is never called by any
// route) accepted any string, which is how "medium"/"high" reached the DB.
// Hoisted here so both use sites share one literal list.
const PRICE_BAND_ENUM = ["rimelig", "standard", "premium", "ukjent"] as const;

export const DentalAgentSchema = z.object({
  id: z.string().optional(), // generated if absent
  org_nr: z.string().optional().nullable(),
  navn: z.string().min(1),
  postnummer: z.string().optional().nullable(),
  poststed: z.string().optional().nullable(),
  fylke: z.string().optional().nullable(),
  adresse: z.string().optional().nullable(),
  telefon: z.string().optional().nullable(),
  mobil: z.string().optional().nullable(),
  epost: z.string().email().optional().nullable(),
  hjemmeside: z.string().optional().nullable(),
  antall_ansatte: z.number().int().nonnegative().optional().nullable(),
  organisasjonsform: z.string().optional().nullable(),
  registreringsdato: z.string().optional().nullable(),
  naeringskode: z.string().optional().nullable(),
  // dev-request 2026-09-02-dental-catalog-class-triage: read-only on this
  // schema (hydrated for API consumers); written only by the backfill route.
  catalog_class: z.string().optional().nullable(),
  // dev-request 2026-09-02-dental-profilkvalitet-finn-tannlege (5d): read-only
  // on this schema (hydrated for API consumers/the profile page); written
  // only by POST /admin/dental/hjemmeside-cleanup-sweep (see the ALTER TABLE
  // comment in init-dental.ts for the full history of this column).
  directory_url: z.string().optional().nullable(),
  // dev-request 2026-09-03-dental-stage-v-sample-recency-broken:
  // read-only on this schema -- hydrated for API consumers; written only by
  // updateDentalAgent()'s own unconditional `updated_at = datetime('now')`
  // stamp (never via this schema/PUT body -- see DENTAL_AGENT_WRITABLE_FIELDS).
  updated_at: z.string().optional().nullable(),
  // dev-request 2026-10-06-dental-nedlagte-og-akuttpastander (skive A):
  // read-only on this schema -- hydrated so the profile page can show a
  // "Nedlagt" notice + noindex; written only by /admin/dental/mark-inactive
  // and the verifier, never via this schema/PUT body.
  is_inactive: z.union([z.literal(0), z.literal(1)]).optional().nullable(),
  treatments: z.array(z.string()).optional(),
  helfo_agreement: HelfoAgreementSchema.optional(),
  languages_spoken: z.array(z.string()).optional(),
  acute_vakt: z.union([z.literal(0), z.literal(1)]).optional().nullable(),
  price_band: z.enum(PRICE_BAND_ENUM).optional().nullable(),
  chain_brand: z.string().optional().nullable(),
  is_chain_member: z.union([z.literal(0), z.literal(1)]).optional(),
  chain_parent_orgnr: z.string().optional().nullable(),
  available_specialties: z.array(z.string()).optional(),
  enrichment_state: z.string().optional(),
  verification_status: VerificationStatusSchema.optional(),

  // ─── PR-130: Google Places rating + price-band provenance ──────────
  rating: z.number().min(0).max(5).optional().nullable(),
  rating_count: z.number().int().nonnegative().optional().nullable(),
  rating_source: z.string().optional().nullable(),
  price_band_source: z.string().optional().nullable(),

  // ─── PR-100: geocoding fields (6) ──────────────────────────────────
  lat: z.number().min(-90).max(90).optional().nullable(),
  lng: z.number().min(-180).max(180).optional().nullable(),
  geocode_source: z.enum(["kartverket", "google_places", "manual"]).optional().nullable(),
  geocode_confidence: z.enum(["high", "medium", "low", "no_match"]).optional().nullable(),
  opening_hours: z
    .array(
      z.object({
        day: z.enum(["mon", "tue", "wed", "thu", "fri", "sat", "sun"]),
        open: z.string().regex(/^\d{2}:\d{2}$/),
        close: z.string().regex(/^\d{2}:\d{2}$/),
      })
    )
    .optional()
    .nullable(),
  field_provenance: z.record(z.string(), z.unknown()).optional().nullable(),

  // ─── PR-100: deep-scrape fields (10) ───────────────────────────────
  om_oss: z.string().max(2000).optional().nullable(),
  specialists: z
    .array(
      z.object({
        name: z.string(),
        title: z.string().optional(),
        specialty: z.string().optional(),
      })
    )
    .optional()
    .nullable(),
  treatment_tech: z
    .array(
      z.enum([
        "intraoral_camera",
        "3d_scanner",
        "laser",
        "cad_cam",
        "panorama_xray",
        "cbct",
        "sedation",
        "microscope",
      ])
    )
    .optional()
    .nullable(),
  equipment_brands: z.record(z.string(), z.array(z.string())).optional().nullable(),
  patient_focus: z.array(z.string()).optional().nullable(),
  accessibility: z.array(z.string()).optional().nullable(),
  payment_options: z.array(z.string()).optional().nullable(),
  online_booking_url: z.string().url().optional().nullable(),
  social_media: z
    .object({
      facebook: z.string().url().optional().nullable(),
      instagram: z.string().url().optional().nullable(),
      linkedin: z.string().url().optional().nullable(),
    })
    .optional()
    .nullable(),
  treatments_subtypes: z.record(z.string(), z.array(z.string())).optional().nullable(),
});
export type DentalAgent = z.infer<typeof DentalAgentSchema>;

export const DentalPersonSchema = z.object({
  id: z.string().optional(),
  navn: z.string().min(1),
  hpr_nr: z.string().optional().nullable(),
  primary_specialty: z.string().optional().nullable(),
  all_specialties: z.array(z.string()).optional(),
  own_orgnr: z.string().optional().nullable(),
  fylke_residence: z.string().optional().nullable(),
  is_active: z.union([z.literal(0), z.literal(1)]).optional(),
  source: z.string().optional().nullable(),
});
export type DentalPerson = z.infer<typeof DentalPersonSchema>;

export const AffiliationSchema = z.object({
  person_id: z.string().min(1),
  clinic_agent_id: z.string().min(1),
  affiliation_type: z.string().optional().nullable(),
  role: z.string().optional().nullable(),
  specialty_used_here: z.string().optional().nullable(),
  schedule_pattern: z.string().optional().nullable(),
  is_active: z.union([z.literal(0), z.literal(1)]).optional(),
  source: z.string().optional().nullable(),
  evidence_url: z.string().optional().nullable(),
});
export type Affiliation = z.infer<typeof AffiliationSchema>;

const PoststedInSchema = z.array(z.string().min(1).max(100)).min(1).max(20);
const PostnummerInSchema = z.array(z.string().regex(/^\d{4}$/)).min(1).max(400);

// The field filters; ListFilterSchema below adds `natural`, whose two
// branches are field filters themselves.
const ListFilterFieldsSchema = z.object({
  fylke: z.string().optional(),
  chain_brand: z.string().optional(),
  specialty: z.string().optional(),
  verification_status: VerificationStatusSchema.optional(),
  // PR-109 additive fields (also implements pending PR-105 spec)
  q: z.string().optional(),                                       // free-text: name OR poststed LIKE
  helfo_agreement: z.enum(["true", "false", "unknown"]).optional(),
  acute_vakt: z.union([z.literal(0), z.literal(1)]).optional(),  // public lists/counts: 1 = the akutt claim (S2b)
  // PR-120: thin_site added as a valid enrichment_state filter value.
  enrichment_state: z.enum(["raw", "enriched", "thin_site"]).optional(),
  // PR-116: bysidesfilter
  poststed: z.string().optional(),
  // dev-request 2026-10-16-tannlege-sok-naturlig-sprak (S2), set by
  // dental-query-parser.ts. Not read from GET /agents query params.
  //   name_terms:    every word must occur in navn or poststed (AND).
  //   poststed_in:   every stored spelling of one place ("BERGEN", "Bergen").
  //   postnummer_in: a kommune's postnumre (kommune that is not a poststed).
  //   fylke_in:      a re-split 2020 fylke ("Viken") and today's fylker in it.
  //   poststed_or_postnummer (S3b): a poststed that is also a kommune
  //                  ("Bergen"): a row matches one of the poststed's stored
  //                  spellings OR one of the kommune's postnumre.
  //   D3f: a landsdel ("Vestlandet") sets fylke_in, and a byområde
  //                  ("Osloområdet") the fields above for all its kommuner.
  name_terms: z.array(z.string().min(1).max(100)).min(1).max(6).optional(),
  poststed_in: PoststedInSchema.optional(),
  postnummer_in: PostnummerInSchema.optional(),
  fylke_in: z.array(z.string().min(1).max(100)).min(1).max(8).optional(),
  poststed_or_postnummer: z.object({ poststed_in: PoststedInSchema, postnummer_in: PostnummerInSchema }).optional(),
  // A2A dev-request 2026-10-16-finn-tannlege-fasettsider (F1-S4): "vakt" =
  // only clinics whose card shows «Akuttvakt» with a source
  // (DENTAL_ACUTE_VAKT_SQL), for the tannlegevakt pages. Not read from GET
  // /agents query params; acute_vakt above keeps its meaning.
  acute_claim: z.literal("vakt").optional(),
});
type ListFilterFields = z.infer<typeof ListFilterFieldsSchema>;

export const ListFilterSchema = ListFilterFieldsSchema.extend({
  // dev-request 2026-10-16-tannlege-sok-naturlig-sprak (S3): a free-text
  // query as planDentalSearch() read it. A row matches when it matches the
  // `parsed` fields OR the old reading of the same text (`legacy`: the whole
  // text as q, or A2A's keyword reading), so a query never loses a clinic
  // the old search found; the list functions put `legacy` matches first.
  // An empty `parsed` matches every row. Not read from GET /agents params.
  natural: z
    .object({
      parsed: ListFilterFieldsSchema,
      legacy: ListFilterFieldsSchema.refine((f) => Object.values(f).some((v) => v !== undefined), "natural.legacy needs a field"),
    })
    .optional(),
});
export type ListFilter = z.infer<typeof ListFilterSchema>;

// Loose schema for bulk-merged rows (Phase A.5 step 2). The merge
// script produces a wider object than DentalAgentSchema; we accept
// any superset and only persist the columns we recognise.
export type MergedRow = Partial<DentalAgent> & {
  navn: string;
  org_nr?: string | null;
};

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

// PR-100: parse arbitrary JSON column (object or array). Returns null
// on missing / invalid input so the hydrated DentalAgent stays
// well-typed. Used by all new JSON columns (specialists, opening_hours,
// equipment_brands, social_media, field_provenance, treatments_subtypes,
// treatment_tech, patient_focus, accessibility, payment_options).
function parseJsonOrNull(value: unknown): unknown {
  if (value === null || value === undefined || value === "") return null;
  if (typeof value !== "string") return null;
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

// PR-100: stringify a JS value for the JSON-typed columns above. null /
// undefined → null (do NOT stringify "null" into the column).
function stringifyJsonOrNull(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  return JSON.stringify(value);
}

// A hydrated clinic row: the schema's fields, its id, and one read-only side
// column. dev-request 2026-10-16-rfb-strukturerte-data-tredjepartsrating-og-
// places-treffvakt (A4-D): stage_v_pending_correction (recordStageVFieldObservation
// below) is read by the public display rule (dental-places-display.ts), which
// does not show opening hours Stage V has a pending correction for. It is not
// on DentalAgentSchema, so no PUT body carries it, and the public answers
// that spread a row (REST in routes/dental.ts, A2A in dental-clinic-card.ts)
// leave it out. dev-request 2026-10-18-dental-privat-adresse-skjules:
// organisasjonsform is always hydrated (null when unknown) and required here,
// because the private-address rule reads it.
// A2A dev-request 2026-10-16-finn-tannlege-tillit-kilder-metode-ikon (F2-S8):
// three more read-only side values for the «Verifisert» claim
// (resolveVerifiedClaim, dental-verified-claim.ts), left out of the same
// answers (withoutDentalSideColumns): the verifier's stored brreg_status and
// website_ownership, and rich_field_count, countRichFields over the stored
// text of a row stored as 'verified' (null otherwise, where the claim does
// not read it). A hydrated row has parsed its JSON columns, and malformed
// JSON is null there, so the count of the stored text, which the verifier
// and the SQL twin use, cannot be taken from the parsed values.
export type DentalAgentRow = DentalAgent & {
  id: string;
  organisasjonsform: string | null;
  stage_v_pending_correction?: unknown;
  brreg_status?: string | null;
  website_ownership?: string | null;
  rich_field_count?: number | null;
};

/** The read-only side values above, which no answer that spreads a row passes on. */
export type DentalSideColumn = "stage_v_pending_correction" | "brreg_status" | "website_ownership" | "rich_field_count";

/**
 * A row without the read-only side values (DentalAgentRow), for an answer
 * that spreads it: REST GET /agents and /agents/:id (routes/dental.ts, the
 * admin view included) and A2A (dental-clinic-card.ts). The other keys keep
 * their order.
 */
export function withoutDentalSideColumns<T extends Partial<Record<DentalSideColumn, unknown>>>(row: T): Omit<T, DentalSideColumn> {
  const {
    stage_v_pending_correction: _pending,
    brreg_status: _brreg,
    website_ownership: _ownership,
    rich_field_count: _rich,
    ...rest
  } = row;
  return rest;
}

// Hydrate raw SQLite row into a typed DentalAgent (parses JSON cols).
function hydrateAgent(row: Record<string, unknown>): DentalAgentRow {
  return {
    id: row.id as string,
    org_nr: (row.org_nr as string | null) ?? null,
    navn: row.navn as string,
    postnummer: (row.postnummer as string | null) ?? null,
    poststed: (row.poststed as string | null) ?? null,
    fylke: (row.fylke as string | null) ?? null,
    adresse: (row.adresse as string | null) ?? null,
    telefon: (row.telefon as string | null) ?? null,
    mobil: (row.mobil as string | null) ?? null,
    epost: (row.epost as string | null) ?? null,
    hjemmeside: (row.hjemmeside as string | null) ?? null,
    antall_ansatte: (row.antall_ansatte as number | null) ?? null,
    organisasjonsform: (row.organisasjonsform as string | null) ?? null,
    registreringsdato: (row.registreringsdato as string | null) ?? null,
    naeringskode: (row.naeringskode as string | null) ?? null,
    catalog_class: (row.catalog_class as string | null) ?? null,
    // dev-request 2026-09-02-dental-profilkvalitet-finn-tannlege (5d):
    // hydrate directory_url so the profile page can display it (labeled,
    // never as the clinic's own homepage) instead of silently dropping it.
    directory_url: (row.directory_url as string | null) ?? null,
    // dev-request 2026-09-03-dental-stage-v-sample-recency-broken:
    // hydrateAgent() never included updated_at, so callers (including Stage
    // V's "10% sample of last-24h commits" selector) could never read the
    // real timestamp updateDentalAgent() already stamps on every write.
    updated_at: (row.updated_at as string | null) ?? null,
    is_inactive: row.is_inactive === 1 ? 1 : 0,
    treatments: parseJsonArray(row.treatments),
    helfo_agreement:
      (row.helfo_agreement as DentalAgent["helfo_agreement"]) ?? undefined,
    languages_spoken: parseJsonArray(row.languages_spoken),
    acute_vakt: (row.acute_vakt as 0 | 1 | null) ?? null,
    // Cast (not validated) like helfo_agreement/verification_status above —
    // hydration reads whatever is already in the DB, including pre-existing
    // off-spec rows the 2026-08-25 enum guard doesn't retroactively touch.
    price_band: (row.price_band as DentalAgent["price_band"]) ?? null,
    chain_brand: (row.chain_brand as string | null) ?? null,
    is_chain_member: (row.is_chain_member as 0 | 1) ?? 0,
    chain_parent_orgnr: (row.chain_parent_orgnr as string | null) ?? null,
    available_specialties: parseJsonArray(row.available_specialties),
    enrichment_state: (row.enrichment_state as string) ?? "raw",
    verification_status:
      (row.verification_status as DentalAgent["verification_status"]) ??
      "pending_verify",

    // ─── PR-130: rating + price-band provenance ─────────────────────
    rating: (row.rating as number | null) ?? null,
    rating_count: (row.rating_count as number | null) ?? null,
    rating_source: (row.rating_source as string | null) ?? null,
    price_band_source: (row.price_band_source as string | null) ?? null,

    // ─── PR-100: geocoding fields ────────────────────────────────────
    lat: (row.lat as number | null) ?? null,
    lng: (row.lng as number | null) ?? null,
    geocode_source:
      (row.geocode_source as DentalAgent["geocode_source"]) ?? null,
    geocode_confidence:
      (row.geocode_confidence as DentalAgent["geocode_confidence"]) ?? null,
    opening_hours: parseJsonOrNull(row.opening_hours) as DentalAgent["opening_hours"],
    field_provenance: parseJsonOrNull(row.field_provenance) as DentalAgent["field_provenance"],

    // ─── PR-100: deep-scrape fields ──────────────────────────────────
    om_oss: (row.om_oss as string | null) ?? null,
    specialists: parseJsonOrNull(row.specialists) as DentalAgent["specialists"],
    treatment_tech: parseJsonOrNull(row.treatment_tech) as DentalAgent["treatment_tech"],
    equipment_brands: parseJsonOrNull(row.equipment_brands) as DentalAgent["equipment_brands"],
    patient_focus: parseJsonOrNull(row.patient_focus) as DentalAgent["patient_focus"],
    accessibility: parseJsonOrNull(row.accessibility) as DentalAgent["accessibility"],
    payment_options: parseJsonOrNull(row.payment_options) as DentalAgent["payment_options"],
    online_booking_url: (row.online_booking_url as string | null) ?? null,
    social_media: parseJsonOrNull(row.social_media) as DentalAgent["social_media"],
    treatments_subtypes: parseJsonOrNull(row.treatments_subtypes) as DentalAgent["treatments_subtypes"],

    // ─── A4-D: read-only side column (see DentalAgentRow) ──────────────
    stage_v_pending_correction: parseJsonOrNull(row.stage_v_pending_correction),

    // ─── F2-S8: read-only side values for the «Verifisert» claim ───────
    brreg_status: (row.brreg_status as string | null) ?? null,
    website_ownership: (row.website_ownership as string | null) ?? null,
    rich_field_count: row.verification_status === "verified" ? countRichFields(row) : null,
  };
}

/**
 * The two columns clinicSpecialties() reads, parsed exactly as hydrateAgent
 * parses them. dev-request 2026-10-16-finn-tannlege-landingssider (F1-S3):
 * the /sted and /fylke specialist count (dental-area-facts.ts) runs the
 * cards' own predicate over raw rows without hydrating every column.
 */
export function hydrateSpecialtySource(row: {
  available_specialties?: unknown;
  specialists?: unknown;
}): Pick<DentalAgent, "available_specialties" | "specialists"> {
  return {
    available_specialties: parseJsonArray(row.available_specialties),
    specialists: parseJsonOrNull(row.specialists) as DentalAgent["specialists"],
  };
}

// ─── Public API ─────────────────────────────────────────────────────

export function createDentalAgent(input: DentalAgent): string {
  const parsed = DentalAgentSchema.parse(input);

  // EXCLUSION CHECK (PR-90): refuse insert if org_nr or hjemmeside
  // is on the anti-rediscovery list. Prevents Brreg/discovery from
  // re-inserting records we've already determined are not clinics.
  const excl = isExcluded(parsed.org_nr ?? null, parsed.hjemmeside ?? null);
  if (excl.excluded) {
    throw new Error(`Refused: agent is excluded (reason=${excl.reason})`);
  }

  const id = parsed.id ?? uuid();
  const db = getDb("dental");

  db.prepare(
    `
    INSERT INTO dental_agents (
      id, org_nr, navn,
      postnummer, poststed, fylke, adresse,
      telefon, mobil, epost, hjemmeside,
      antall_ansatte, organisasjonsform, registreringsdato, naeringskode,
      treatments, helfo_agreement, languages_spoken, acute_vakt, price_band,
      chain_brand, is_chain_member, chain_parent_orgnr,
      available_specialties,
      enrichment_state, verification_status
    ) VALUES (
      @id, @org_nr, @navn,
      @postnummer, @poststed, @fylke, @adresse,
      @telefon, @mobil, @epost, @hjemmeside,
      @antall_ansatte, @organisasjonsform, @registreringsdato, @naeringskode,
      @treatments, @helfo_agreement, @languages_spoken, @acute_vakt, @price_band,
      @chain_brand, @is_chain_member, @chain_parent_orgnr,
      @available_specialties,
      @enrichment_state, @verification_status
    )
  `
  ).run({
    id,
    org_nr: parsed.org_nr ?? null,
    navn: parsed.navn,
    postnummer: parsed.postnummer ?? null,
    poststed: parsed.poststed ?? null,
    fylke: parsed.fylke ?? null,
    adresse: parsed.adresse ?? null,
    telefon: parsed.telefon ?? null,
    mobil: parsed.mobil ?? null,
    epost: parsed.epost ?? null,
    hjemmeside: parsed.hjemmeside ?? null,
    antall_ansatte: parsed.antall_ansatte ?? null,
    organisasjonsform: parsed.organisasjonsform ?? null,
    registreringsdato: parsed.registreringsdato ?? null,
    naeringskode: parsed.naeringskode ?? null,
    treatments: jsonOrNull(parsed.treatments),
    helfo_agreement: parsed.helfo_agreement ?? "unknown",
    languages_spoken: jsonOrNull(parsed.languages_spoken),
    acute_vakt: parsed.acute_vakt ?? null,
    price_band: parsed.price_band ?? null,
    chain_brand: parsed.chain_brand ?? null,
    is_chain_member: parsed.is_chain_member ?? 0,
    chain_parent_orgnr: parsed.chain_parent_orgnr ?? null,
    available_specialties: jsonOrNull(parsed.available_specialties),
    enrichment_state: parsed.enrichment_state ?? "raw",
    verification_status: parsed.verification_status ?? "pending_verify",
  });

  return id;
}

export function getDentalAgentByOrgnr(
  orgnr: string
): DentalAgentRow | null {
  const db = getDb("dental");
  const row = db
    .prepare("SELECT * FROM dental_agents WHERE org_nr = ?")
    .get(orgnr) as Record<string, unknown> | undefined;
  return row ? hydrateAgent(row) : null;
}

export function getDentalAgentById(
  id: string
): DentalAgentRow | null {
  const db = getDb("dental");
  const row = db
    .prepare("SELECT * FROM dental_agents WHERE id = ?")
    .get(id) as Record<string, unknown> | undefined;
  return row ? hydrateAgent(row) : null;
}

/**
 * A2A dev-request 2026-10-16-finn-tannlege-tillit-kilder-metode-ikon (F2-S3):
 * the stored check dates and results the profile page shows, read with one
 * scoped single-row read (as routes/dental.ts reads last_verified_at for
 * GET /agents/:id) rather than widening hydrateAgent for every caller. Read
 * only; null when no row has the id.
 */
export interface DentalVerificationMeta {
  last_verified_at: string | null;
  brreg_status: string | null;
  brreg_checked_at: string | null;
  website_ownership: string | null;
  website_ownership_checked_at: string | null;
  last_enriched_at: string | null;
}

export function getDentalVerificationMeta(id: string): DentalVerificationMeta | null {
  const row = getDb("dental")
    .prepare(
      "SELECT last_verified_at, brreg_status, brreg_checked_at, website_ownership, website_ownership_checked_at, last_enriched_at FROM dental_agents WHERE id = ?"
    )
    .get(id) as DentalVerificationMeta | undefined;
  return row ?? null;
}

// ─── Specialty filter helper (PR: finn-tannlege search) ─────────────
// Specialty data is sparse on dental_agents.available_specialties (the
// clinic-level JSON array is populated for only ~2% of rows). The same
// information frequently lives in the `specialists` JSON array
// (objects with a "specialty" field) that PR-100 deep-scrape fills.
// To make the specialty filter useful instead of zeroing-out results,
// match the requested specialty against EITHER column. Both columns are
// JSON-array text, so a LIKE on the quoted specialty value is the
// pragmatic match (json_each() would be exact but heavier; revisit if
// false-positives appear). Returns a SQL fragment + binds the params.
function pushSpecialtyClause(
  where: string[],
  params: Record<string, unknown>,
  specialty: string,
  name = "specialty",
  shownOnly = false
): void {
  const m = specialtyMatch(specialty, name, shownOnly);
  where.push(m.sql);
  Object.assign(params, m.params);
}

// The specialty predicate shared by pushSpecialtyClause() (list/count) and
// getAvailableSpecialties() (the /sok dropdown), so a specialty the dropdown
// offers always returns the clinics it counted. Params are named
// `<prefix>`, `<prefix>Person`, `<prefix>Canon`, `<prefix>CanonPerson`,
// `<prefix>Title<i>`. `shownOnly` (every public caller): a column the clinic's
// page does not show matches nothing.
function specialtyMatch(specialty: string, prefix: string, shownOnly = false): { sql: string; params: Record<string, unknown> } {
  // dev-request 2026-10-16-tannlege-sok-naturlig-sprak (S2): a slug or a
  // synonym from the vocabulary ("kjeveortoped", "orthodontist", A2A's
  // "oral kirurgi") also matches the stored name it stands for. The clauses
  // for the value as given come first and are unchanged, so this only widens.
  const entry = findSearchSpecialty(specialty);
  const names = entry && entry.canonical !== specialty.toLowerCase() ? [specialty, entry.canonical] : [specialty];
  const parts: string[] = [];
  const params: Record<string, unknown> = {};
  const shown = (clause: string, column: string): string => (shownOnly ? `(${clause} AND ${dentalSubUnitShowsSql(column)})` : clause);
  names.forEach((name, i) => {
    const p = i === 0 ? prefix : `${prefix}Canon`;
    parts.push(shown(`available_specialties LIKE @${p}`, "available_specialties"), shown(`specialists LIKE @${p}Person`, "specialists"));
    // available_specialties: ["oral kirurgi og oral medisin"]  → match %"<value>"%
    params[p] = `%"${name}"%`;
    // specialists: [{"name":"...","specialty":"oral kirurgi og oral medisin"}]
    //   → match %"specialty":"<value>"%  (tolerant of whitespace via the
    //   colon-space variant; JSON.stringify emits no space, so this is exact).
    params[`${p}Person`] = `%"specialty":"${name}"%`;
  });
  // dev-request 2026-09-02-dental-profilkvalitet-finn-tannlege (5c): also
  // match on the deep-scrape specialists[].title free-text field (e.g.
  // "Spesialist i periodonti") -- NOT just the structured .specialty field
  // above. This is genuinely free text (arbitrary casing/phrasing), so this
  // clause substring-matches the lower-cased specialists blob for the
  // lower-cased specialty word inside a "title": key, via the same
  // Unicode-aware nb_lower() scalar function pushFreeTextClause uses (plain
  // LIKE doesn't case-fold æ/ø/å). Additive — the two clauses above are
  // untouched, this only widens what counts as a match.
  // dev-request 2026-10-16-tannlege-sok-naturlig-sprak (S2): the vocabulary's
  // title stems are matched the same way. A title reads "Kjeveortoped", not
  // "kjeveortopedi", so the name alone missed it (REST measured 94 for
  // specialty=kjeveortopedi against 157 for the stem). A word that contains
  // another one in the list is left out: "%kjeveortoped%" already matches
  // every title "%kjeveortopedi%" does, and each clause costs an
  // nb_lower(specialists) call per row. A specialty not in the vocabulary
  // keeps exactly the three clauses it had. The words come from the
  // vocabulary (specialtyTitleWords), which the clinic cards read titles
  // with too (dev-request 2026-10-17-dental-d3-rettelser, D3d).
  specialtyTitleWords(names, entry).forEach((w, i) => {
    parts.push(shown(`nb_lower(specialists) LIKE @${prefix}Title${i}`, "specialists"));
    params[`${prefix}Title${i}`] = `%"title":"%${w}%`;
  });
  return { sql: `(${parts.join(" OR ")})`, params };
}

// dev-request 2026-08-24-tannlege-sok-case-folding-oe: the free-text `q`
// filter used raw `navn LIKE @q OR poststed LIKE @q`, relying on SQLite's
// built-in LIKE case-fold -- which is ASCII-only (verified: SQLite's own
// LOWER('Ø') returns 'Ø' unchanged; same for Æ and non-initial Å). That
// silently zeroed out natural-cased queries against `poststed`, which is
// stored ALL-UPPERCASE (Posten/BRREG convention). Both sides of the
// comparison now go through the `nb_lower` scalar function registered in
// database/init-dental.ts (backed by JS's Unicode-aware toLowerCase(),
// which DOES fold Æ/Ø/Å), so the match no longer depends on SQLite's
// internal fold table at all. Query-side only -- no change to what's
// stored in `navn`/`poststed`.
function pushFreeTextClause(
  where: string[],
  params: Record<string, unknown>,
  q: string,
  name = "q"
): void {
  where.push(`(nb_lower(navn) LIKE @${name} OR nb_lower(poststed) LIKE @${name})`);
  params[name] = `%${q.toLowerCase()}%`;
}

// ─── One WHERE builder for every list/count (dev-request 2026-10-16-
// tannlege-sok-naturlig-sprak, S2) ─────────────────────────────────────────
// listDentalAgents, countDentalAgents, countPublicDentalAgents and
// listPublicDentalAgents each carried their own copy of these clauses, and
// they had drifted: countDentalAgents never applied `poststed`. All four now
// build their WHERE here.
//   publicOnly        visitor-facing surfaces: no rejected or closed clinics,
//                     no proven non-clinic (DENTAL_CLINIC_CLASS_SQL), a
//                     verification_status filter of 'rejected' is ignored,
//                     'verified' means the «Verifisert» claim (F2-S8, below),
//                     acute_vakt 1 means the akutt claim (S2b, below) and
//                     helfo_agreement 'true' the Helfo claim (F2-S6, below).
//   sourcedClaims     GET /agents without the admin key (F2-S7): the
//                     acute_vakt and helfo_agreement filters list only rows
//                     whose answer has the value asked for
//                     (dental-rest-claims.ts): acute_vakt 1 is «Akuttvakt»
//                     (DENTAL_ACUTE_VAKT_SQL, publicAcuteVakt), helfo as for
//                     publicOnly; verification_status 'verified' and
//                     'pending_verify' as for publicOnly (the «Verifisert»
//                     claim, shownVerificationStatus). Rows are otherwise as
//                     without it (no rejected/closed/non-clinic exclusion;
//                     a 'rejected' filter is not ignored).
//   excludeParked     GET /agents?exclude_parked=1 (enrichment candidates).
//   excludeNonClinic  GET /discover's opt-in catalog_class filter.
// The synthetic probe row is skipped for every caller.
export interface DentalWhereOptions {
  publicOnly?: boolean;
  excludeImportOnly?: boolean;
  sourcedClaims?: boolean;
  excludeParked?: boolean;
  excludeNonClinic?: boolean;
}

export function buildDentalWhere(
  parsed: ListFilter,
  opts: DentalWhereOptions = {}
): { where: string[]; params: Record<string, unknown>; orderFirst: string[] } {
  const where: string[] = [];
  const params: Record<string, unknown> = {};
  const orderFirst: string[] = [];

  if (opts.publicOnly) {
    // dev-request 2026-07-16-dental-hjemmeside-url-vask, item 2: permanently
    // closed clinics (is_inactive=1, set via /admin/dental/mark-inactive) are
    // hidden from every public-facing path, unconditionally -- same shape as
    // the verification_status='rejected' exclusion.
    where.push("verification_status != 'rejected'", "(is_inactive IS NULL OR is_inactive = 0)");
    // F2-S10: not a row the directory import added on its own (switch
    // IMPORT_VALUES_HIDDEN; off adds nothing).
    if (importValuesHidden()) where.push(dentalPublicRowSql());
    // dev-request 2026-09-02-dental-profilkvalitet-finn-tannlege (5a): the
    // catalog_class exclusion is UNCONDITIONAL for public surfaces. Uses the
    // lenient DENTAL_CLINIC_CLASS_SQL (NULL/"ukjent" stay eligible, only
    // positively-classified person_enk/lab_leverandor/holding rows are
    // excluded) -- see its doc comment in dental-catalog-class.ts.
    where.push(DENTAL_CLINIC_CLASS_SQL);
  }
  where.push(DENTAL_NOT_SYNTHETIC_PROBE_SQL);
  if (opts.excludeParked && process.env.DENTAL_HOMEPAGE_PARKING_DISABLED !== "true") {
    where.push("(homepage_unreachable_since IS NULL OR homepage_unreachable_since <= datetime('now','-30 days'))");
  }
  if (opts.excludeNonClinic && !opts.publicOnly) {
    where.push(DENTAL_CLINIC_CLASS_SQL);
  }
  // F2-S10: GET /api/tannlege/agents without the admin key leaves out the
  // rows publicOnly leaves out for the import, and nothing else.
  if (opts.excludeImportOnly && !opts.publicOnly && importValuesHidden()) {
    where.push(dentalPublicRowSql());
  }

  pushFieldClauses(where, params, parsed, opts, "");

  if (parsed.natural) {
    // explicit fields AND (parsed OR legacy); `legacy` matches sort first.
    // A branch without a clause matches every row. The two branches get
    // their own parameter names (prefixes np/nl).
    const parsedPart: string[] = [];
    const legacyPart: string[] = [];
    pushFieldClauses(parsedPart, params, parsed.natural.parsed, opts, "np_");
    pushFieldClauses(legacyPart, params, parsed.natural.legacy, opts, "nl_");
    if (legacyPart.length > 0) {
      const legacySql = `(${legacyPart.join(" AND ")})`;
      if (parsedPart.length > 0) where.push(`((${parsedPart.join(" AND ")}) OR ${legacySql})`);
      orderFirst.push(`CASE WHEN ${legacySql} THEN 0 ELSE 1 END ASC`);
    }
  }

  return { where, params, orderFirst };
}

/**
 * The clauses the field filters in `filter` add to a public WHERE (the
 * publicOnly base clauses not included), as one SQL condition, with every
 * parameter name prefixed by `prefix`. For an aggregate that counts a subset
 * in the same scan as the whole: the facet columns of the dental area facts
 * (A2A dev-request 2026-10-16-finn-tannlege-fasettsider, F1-S4) count a
 * facet with the very SQL its page lists the clinics with
 * (listPublicDentalAgents({ ...place, ...facet })). "1" when the filter sets
 * no field. `natural` is not read.
 */
export function dentalPublicFilterClauses(filter: ListFilter, prefix: string): { sql: string; params: Record<string, unknown> } {
  const where: string[] = [];
  const params: Record<string, unknown> = {};
  pushFieldClauses(where, params, ListFilterFieldsSchema.parse(filter), { publicOnly: true }, prefix);
  return { sql: where.length > 0 ? `(${where.join(" AND ")})` : "1", params };
}

// The akutt, Helfo and «Verifisert» claims as a public surface counts and
// filters on them: the claim's own SQL, and the clinic shows what it rests on.
const publicAcuteClaimSql = `(${DENTAL_ACUTE_CLAIM_SQL} AND ${dentalSubUnitShowsSql("acute_claim", SUB_UNIT_ACUTE_VALUE_SQL)})`;
const publicAcuteVaktSql = `(${DENTAL_ACUTE_VAKT_SQL} AND ${dentalSubUnitShowsSql("acute_vakt_claim", SUB_UNIT_ACUTE_VALUE_SQL)})`;
const publicHelfoClaimSql = `(${dentalHelfoClaimSql()} AND ${dentalSubUnitShowsSql("helfo_agreement")})`;
const publicVerifiedClaimSql = (): string =>
  `(${dentalVerifiedClaimSql()} AND (website_ownership IS 'verified' OR ${dentalSubUnitShowsSql("directory_url")}))`;
/** The same three for services/dental-area-facts.ts. */
export const dentalPublicClaimSql = { acute: publicAcuteClaimSql, helfo: publicHelfoClaimSql, verified: publicVerifiedClaimSql };
/** ORDER BY: clinics that show a website or a phone first. */
const contactFirstSql =
  `CASE WHEN (hjemmeside IS NOT NULL AND ${dentalSubUnitShowsSql("hjemmeside")}) OR (telefon IS NOT NULL AND ${dentalSubUnitShowsSql("telefon")}) THEN 0 ELSE 1 END ASC`;

// The clauses for the field filters, AND-ed into `where`. `p` prefixes every
// parameter name ("" for the top level), so the branches of `natural` can
// carry the same fields without a name clash.
function pushFieldClauses(
  where: string[],
  params: Record<string, unknown>,
  f: ListFilterFields,
  opts: DentalWhereOptions,
  p: string
): void {
  // A visitor's or a keyless caller's answer: a filter matches only a value
  // the answer shows. The admin and enrichment queries read the columns.
  const shownOnly = !!(opts.publicOnly || opts.excludeImportOnly || opts.sourcedClaims);
  const andShown = (column: string): string => (shownOnly ? ` AND ${dentalSubUnitShowsSql(column)}` : "");
  if (f.fylke) {
    // Input folded to the canonical 2024 name ("vestland", "Hordaland" ->
    // "Vestland"). The raw value stays in the IN list, so a value stored
    // verbatim (e.g. "Ukjent", which has no canonical form) still matches.
    // The column stays bare so idx_dental_fylke is used.
    const canonical = normaliseFylke(f.fylke) ?? f.fylke;
    pushEqualsAny(where, params, "fylke", `${p}fylke`, [canonical, f.fylke]);
  }
  if (f.chain_brand) {
    where.push(`chain_brand = @${p}chain_brand${andShown("chain_brand")}`);
    params[`${p}chain_brand`] = f.chain_brand;
  }
  if (f.verification_status && !(opts.publicOnly && f.verification_status === "rejected")) {
    // F2-S8: on a public surface the filter lists the clinics whose answer
    // has the status asked for (shownVerificationStatus): «verified» is the
    // claim, and a stored 'verified' the claim hides answers
    // 'pending_verify'. GET /agents without the admin key answers the same
    // status (F2-S7 addendum, sourcedClaims), so its filter follows it too.
    // GET /agents with the key (admin, enrichment) keeps the column, as does
    // every other status value.
    const claim = shownOnly ? publicVerifiedClaimSql() : dentalVerifiedClaimSql();
    const shownStatus = opts.publicOnly || opts.sourcedClaims;
    if (shownStatus && f.verification_status === "verified") {
      where.push(claim);
    } else if (shownStatus && f.verification_status === "pending_verify") {
      where.push(`(verification_status = @${p}verification_status OR (verification_status = 'verified' AND NOT ${claim}))`);
      params[`${p}verification_status`] = f.verification_status;
    } else {
      where.push(`verification_status = @${p}verification_status`);
      params[`${p}verification_status`] = f.verification_status;
    }
  }
  if (f.specialty) {
    pushSpecialtyClause(where, params, f.specialty, `${p}specialty`, shownOnly);
  }
  // PR-109 / PR-105 additive filters
  if (f.q) {
    pushFreeTextClause(where, params, f.q, `${p}q`);
  }
  if (f.helfo_agreement !== undefined) {
    // F2-S6: on a public surface the filter lists the clinics whose card
    // gives the value asked for (shownHelfoAgreement): «true» is the Helfo
    // claim (a stored 'true' with a source), and a 'true' without a source
    // answers 'unknown'. GET /agents without the admin key gives the card's
    // value too (F2-S7, sourcedClaims). GET /agents with the key (admin,
    // enrichment) keeps the column, as does every surface with the switch off.
    const sourced = (opts.publicOnly || opts.sourcedClaims) && HELFO_CLAIM_REQUIRES_SOURCE;
    if (sourced && f.helfo_agreement === "true") {
      where.push(publicHelfoClaimSql);
    } else if (sourced && f.helfo_agreement === "unknown") {
      where.push(`(helfo_agreement = @${p}helfo_agreement OR (helfo_agreement = 'true' AND NOT ${publicHelfoClaimSql}) OR NOT ${dentalSubUnitShowsSql("helfo_agreement")})`);
      params[`${p}helfo_agreement`] = f.helfo_agreement;
    } else {
      where.push(`helfo_agreement = @${p}helfo_agreement${andShown("helfo_agreement")}`);
      params[`${p}helfo_agreement`] = f.helfo_agreement;
    }
  }
  if (f.acute_vakt === 1 && opts.publicOnly) {
    // S2b: a visitor-facing akutt filter lists the clinics whose card shows
    // «Akuttvakt» (sourced) or «Tar imot akuttpasienter», never the bare
    // flag. Read here, so every way a public search asks for akutt (MCP
    // tannlege_akutt and `akutt`, /sok?akutt=1, the query parser, A2A's
    // keyword reading and message.data) gets it. GET /agents (admin,
    // enrichment) keeps the raw column, as does acute_vakt 0.
    where.push(publicAcuteClaimSql);
  } else if (f.acute_vakt === 1 && opts.sourcedClaims) {
    // F2-S7: GET /agents without the admin key answers acute_vakt 1 only
    // where the card says «Akuttvakt» (publicAcuteVakt), so its filter lists
    // just those rows: the vakt twin, not the whole claim (a clinic with akutt
    // only in patient_focus answers acute_vakt null). acute_vakt 0 is
    // answered as stored, so it keeps the column below.
    where.push(publicAcuteVaktSql);
  } else if (f.acute_vakt !== undefined) {
    where.push(`acute_vakt = @${p}acute_vakt${andShown("acute_vakt")}`);
    params[`${p}acute_vakt`] = f.acute_vakt;
  }
  if (f.acute_claim === "vakt") {
    where.push(publicAcuteVaktSql);
  }
  if (f.enrichment_state !== undefined) {
    where.push(`enrichment_state = @${p}enrichment_state`);
    params[`${p}enrichment_state`] = f.enrichment_state;
  }
  if (f.poststed) {
    // poststed is stored upper case by Posten/BRREG convention ("BERGEN"),
    // but not on every row. The given value plus its upper-case form, both
    // against the bare column so /sted/:slug keeps idx_dental_poststed.
    pushEqualsAny(where, params, "poststed", `${p}poststed`, [f.poststed.toLocaleUpperCase("nb-NO"), f.poststed]);
  }
  if (f.poststed_in) {
    pushEqualsAny(where, params, "poststed", `${p}poststedIn`, f.poststed_in);
  }
  if (f.postnummer_in) {
    pushEqualsAny(where, params, "postnummer", `${p}postnummerIn`, f.postnummer_in);
  }
  if (f.fylke_in) {
    pushEqualsAny(where, params, "fylke", `${p}fylkeIn`, f.fylke_in);
  }
  if (f.poststed_or_postnummer) {
    // One place read two ways, OR-ed: the poststed's stored spellings or its
    // kommune's postnumre. Bound parameters against the bare columns, as for
    // poststed_in / postnummer_in above.
    const either: string[] = [];
    pushEqualsAny(either, params, "poststed", `${p}placePoststed`, f.poststed_or_postnummer.poststed_in);
    pushEqualsAny(either, params, "postnummer", `${p}placePostnummer`, f.poststed_or_postnummer.postnummer_in);
    where.push(`(${either.join(" OR ")})`);
  }
  if (f.name_terms) {
    f.name_terms.forEach((term, i) => {
      const name = `${p}nameTerm${i}`;
      where.push(`(nb_lower(navn) LIKE @${name} ESCAPE '\\' OR nb_lower(poststed) LIKE @${name} ESCAPE '\\')`);
      params[name] = `%${escapeLike(term.toLowerCase())}%`;
    });
  }
}

// `column = @name` for one distinct value, `column IN (@name0, @name1, …)`
// for several -- bound parameters only, and an indexable bare column.
function pushEqualsAny(
  where: string[],
  params: Record<string, unknown>,
  column: string,
  name: string,
  values: readonly string[]
): void {
  const distinct = [...new Set(values)];
  if (distinct.length === 1) {
    where.push(`${column} = @${name}`);
    params[name] = distinct[0];
    return;
  }
  const names = distinct.map((v, i) => {
    params[`${name}${i}`] = v;
    return `@${name}${i}`;
  });
  where.push(`${column} IN (${names.join(", ")})`);
}

// ── Dead-homepage parking (enrichment-metode slice 1, 2026-07-16) ────────────
// Mirrors the RFB PR #248 semantics: 3 consecutive fetch failures park the
// clinic (homepage_unreachable_since stamped) for 30 days; a successful fetch
// fully resets. RE-STAMP on failure after an expired backoff — without it a
// stale timestamp keeps satisfying the `<= now-30d` exclusion forever (PR #248
// review blocker, inherited here). The dental enrichment ROUTINE fetches
// homepages itself (unlike the server-fetching experiences/RFB endpoints), so
// it REPORTS outcomes via POST /admin/homepage-fetch-result; the server owns
// the strike counting + parking. DENTAL_HOMEPAGE_PARKING_DISABLED=true bypasses
// the list exclusion (rollback flag, read per query).
export const DENTAL_PARK_AFTER_ATTEMPTS = 3;
export const DENTAL_PARK_BACKOFF_MS = 30 * 86_400_000;

// dev-request 2026-07-16-dental-hjemmeside-url-vask, item 4 (2026-07-21):
// proxy_blocked !== dead_site. The enrichment routine's own egress allowlist
// (a property of ITS execution sandbox, not the clinic's real site) rejects
// some homepage fetches outright; counting those as real failures parks
// clinics whose site is fine, just unreachable from this particular fetcher.
// `reason: "proxy_blocked"` is a no-strike outcome: the attempts counter and
// unreachable-since stamp are left untouched (neither incremented nor reset)
// so the clinic stays exactly as retry-eligible as it was before this call —
// re-queued on the next pass, never parked on egress-allowlist noise alone.
// ── Any-failure parking (dev-request 2026-09-11-dental-completion-mode-
// filter-mangler-parkerings-eksklusjon, 2026-09-13) ──────────────────────
// A FOURTH, independent streak layered on top of homepage_fetch_attempts /
// extraction_attempts / wrong_entity_streak above: those three each require
// 3 CONSECUTIVE failures of the SAME specific kind to trip, so a record
// whose failure classification varies cycle-to-cycle (dead homepage one day,
// insufficient yield the next, wrong entity the day after) never trips any
// single one of them and is never excluded from the claim pool -- confirmed
// against prod for the report this dev-request is based on (see
// init-dental.ts's column-comment for the full root-cause writeup). This
// helper mirrors the existing park-at-3/RE-STAMP-after-expired-backoff idiom
// exactly, but deliberately does NOT add a needs_review escalation path --
// that already happens via whichever reason-specific counter also trips.
// `bump=false` (proxy_blocked) is a genuine no-op here too, same as the
// reason-specific counters: an egress-allowlist rejection is not a fact
// about the clinic's own site.
function bumpAnyFailureStreak(
  db: ReturnType<typeof getDb>,
  id: string
): { any_failure_streak: number; any_failure_parked: boolean; any_failure_parked_now: boolean } {
  db.prepare("UPDATE dental_agents SET any_failure_streak = any_failure_streak + 1 WHERE id = ?").run(id);
  const row = db
    .prepare("SELECT any_failure_streak, any_failure_unreachable_since FROM dental_agents WHERE id = ?")
    .get(id) as { any_failure_streak: number; any_failure_unreachable_since: string | null };

  let parkedNow = false;
  if (row.any_failure_streak >= DENTAL_PARK_AFTER_ATTEMPTS) {
    const since = row.any_failure_unreachable_since;
    const expired = since !== null && Date.parse(since) <= Date.now() - DENTAL_PARK_BACKOFF_MS;
    if (!since || expired) {
      db.prepare("UPDATE dental_agents SET any_failure_unreachable_since = ? WHERE id = ?")
        .run(new Date().toISOString(), id);
      parkedNow = true;
    }
  }
  return {
    any_failure_streak: row.any_failure_streak,
    any_failure_parked: row.any_failure_streak >= DENTAL_PARK_AFTER_ATTEMPTS,
    any_failure_parked_now: parkedNow,
  };
}

export function recordDentalHomepageFetchResult(
  id: string,
  ok: boolean,
  reason?: string,
): {
  found: boolean;
  attempts: number;
  parked: boolean;
  parked_now: boolean;
  any_failure_streak: number;
  any_failure_parked: boolean;
  any_failure_parked_now: boolean;
} {
  const db = getDb("dental");
  const exists = db.prepare("SELECT id FROM dental_agents WHERE id = ?").get(id);
  if (!exists) {
    return {
      found: false,
      attempts: 0,
      parked: false,
      parked_now: false,
      any_failure_streak: 0,
      any_failure_parked: false,
      any_failure_parked_now: false,
    };
  }

  if (ok) {
    db.prepare(
      "UPDATE dental_agents SET homepage_fetch_attempts = 0, homepage_unreachable_since = NULL, " +
      "any_failure_streak = 0, any_failure_unreachable_since = NULL WHERE id = ?"
    ).run(id);
    return {
      found: true,
      attempts: 0,
      parked: false,
      parked_now: false,
      any_failure_streak: 0,
      any_failure_parked: false,
      any_failure_parked_now: false,
    };
  }

  if (reason === "proxy_blocked") {
    const row = db
      .prepare("SELECT homepage_fetch_attempts, homepage_unreachable_since, any_failure_streak FROM dental_agents WHERE id = ?")
      .get(id) as { homepage_fetch_attempts: number; homepage_unreachable_since: string | null; any_failure_streak: number };
    return {
      found: true,
      attempts: row.homepage_fetch_attempts,
      parked: row.homepage_fetch_attempts >= DENTAL_PARK_AFTER_ATTEMPTS,
      parked_now: false,
      any_failure_streak: row.any_failure_streak,
      any_failure_parked: row.any_failure_streak >= DENTAL_PARK_AFTER_ATTEMPTS,
      any_failure_parked_now: false,
    };
  }

  const anyFailure = bumpAnyFailureStreak(db, id);

  db.prepare(
    "UPDATE dental_agents SET homepage_fetch_attempts = homepage_fetch_attempts + 1 WHERE id = ?"
  ).run(id);
  const row = db
    .prepare(
      "SELECT homepage_fetch_attempts, homepage_unreachable_since, verification_status FROM dental_agents WHERE id = ?"
    )
    .get(id) as {
      homepage_fetch_attempts: number;
      homepage_unreachable_since: string | null;
      verification_status: string | null;
    };

  let parkedNow = false;
  if (row.homepage_fetch_attempts >= DENTAL_PARK_AFTER_ATTEMPTS) {
    const since = row.homepage_unreachable_since;
    const expired = since !== null && Date.parse(since) <= Date.now() - DENTAL_PARK_BACKOFF_MS;
    if (!since) {
      // First-ever park -- byte-identical to pre-Skive-3b behaviour, no
      // review_reason/needs_review columns touched regardless of the flag.
      db.prepare("UPDATE dental_agents SET homepage_unreachable_since = ? WHERE id = ?")
        .run(new Date().toISOString(), id);
      parkedNow = true;
    } else if (expired) {
      // Repeat park (backoff lapsed, 3-strike hit again). dev-request
      // 2026-09-02-dental-permanent-triage-needs-review-drain (Skive 3b):
      // behind DENTAL_REPEAT_PARK_TO_REVIEW=true, also route to
      // needs_review -- unless verification_status is already the terminal
      // 'rejected' state, which is never silently overwritten.
      const now = new Date().toISOString();
      if (
        process.env.DENTAL_REPEAT_PARK_TO_REVIEW === "true" &&
        row.verification_status !== "rejected"
      ) {
        db.prepare(
          "UPDATE dental_agents SET homepage_unreachable_since = ?, verification_status = 'needs_review', " +
          "review_reason = ?, review_since = ? WHERE id = ?"
        ).run(now, "dead_homepage_repeat", now, id);
      } else {
        db.prepare("UPDATE dental_agents SET homepage_unreachable_since = ? WHERE id = ?")
          .run(now, id);
      }
      parkedNow = true;
    }
  }
  const parked = row.homepage_fetch_attempts >= DENTAL_PARK_AFTER_ATTEMPTS;
  return {
    found: true,
    attempts: row.homepage_fetch_attempts,
    parked,
    parked_now: parkedNow,
    any_failure_streak: anyFailure.any_failure_streak,
    any_failure_parked: anyFailure.any_failure_parked,
    any_failure_parked_now: anyFailure.any_failure_parked_now,
  };
}

// ── Dead-extraction parking (dev-request 2026-07-12-dental-enrichment-
// universe-growth-and-queue-hygiene, item 2a, 2026-07-17) ────────────────────
// Mirrors recordDentalHomepageFetchResult() immediately above, applied to
// extraction/enrichment failures instead of homepage-fetch failures: the
// daily claim-batch worker was repeatedly re-claiming dead records (thin
// directory-listing sites, non-clinic entities) because there was no
// attempts-counter/parking mechanism for extraction failures — only for the
// homepage-backfill case above. Same semantics, reusing the same shared
// DENTAL_PARK_AFTER_ATTEMPTS / DENTAL_PARK_BACKOFF_MS tuning constants: 3
// consecutive failures park (extraction_unreachable_since stamped) for 30
// days, success fully resets both columns. RE-STAMP on failure after an
// expired backoff (same PR #248 review-blocker fix inherited by the
// homepage twin) — without it a stale timestamp would keep satisfying the
// `<= now-30d` exclusion forever. `reason` is accepted for observability
// (logged on failure) but is not persisted — there is no reason column on
// dental_agents for this slice. The claim-pool exclusion this feeds is
// dental-claim-service.ts's buildWhereClause() `excludeParkedExtraction`
// option (opt-in), not listDentalAgents/excludeParked — extraction parking
// only ever needs to keep dead rows out of the CLAIM pool, not the public
// read-side listing.
//
// ── Wrong-entity streak (dev-request 2026-08-23-dental-wrong-entity-streak-
// parking, 2026-08-24) ────────────────────────────────────────────────────
// `reason: "wrong_entity"` failures are a SEPARATE failure mode from the
// "fetched fine but insufficient yield" ordinary-failure path above: the
// enrichment sub-agent is reporting that the fetched page describes a
// DIFFERENT clinic entirely (directory listing, wrong chain branch, same-
// named-but-different clinic), not that this clinic's own page yielded too
// little. Mixing that into extraction_attempts would let a handful of
// wrong-entity noise blow through the SAME 3-strike budget an otherwise-
// healthy record needs for transient insufficient-yield hiccups, and vice
// versa — so it gets its OWN independent counter/stamp
// (wrong_entity_streak / wrong_entity_unreachable_since), mirroring the RFB
// `agent_knowledge.wrong_entity_streak` twin (PR #309: "independent
// wrong_entity_streak backoff for ownership-guard rejections") at the
// concept level, reusing THIS function's own stamp-based idiom (same
// DENTAL_PARK_AFTER_ATTEMPTS / DENTAL_PARK_BACKOFF_MS constants, same
// RE-STAMP-after-expired-backoff fix above) rather than PR #309's rotation-
// based one. Branching:
//   - ok:true (real yield) resets BOTH extraction_attempts/
//     extraction_unreachable_since AND wrong_entity_streak/
//     wrong_entity_unreachable_since in the same UPDATE — real progress
//     clears both backoffs (RFB precedent's exact behaviour).
//   - ok:false, reason:"wrong_entity" increments wrong_entity_streak ONLY
//     (extraction_attempts is left untouched) and stamps
//     wrong_entity_unreachable_since at 3 strikes (same RE-STAMP-after-
//     expired-backoff logic as extraction_attempts above).
//   - ok:false, any other/no reason: COMPLETELY UNCHANGED from before this
//     dev-request — still increments extraction_attempts only. The two
//     counters never interact in either direction.
// The claim-pool exclusion this feeds is dental-claim-service.ts's
// buildWhereClause() `excludeParkedExtraction` option — extended to also
// exclude rows parked by wrong_entity_unreachable_since (excludes if EITHER
// stamp is actively parking the row).
// ── Wrong-entity parking (shared write path) ──────────────────────────────
// dev-request 2026-09-09-dental-non-clinic-retro-sanitize: extracted out of
// recordDentalExtractionResult()'s own streak-3 stamping branch just below
// so the retroactive wrong-entity-parking batch endpoint
// (src/routes/admin-dental-wrong-entity-retro-sanitize.ts) and the normal
// per-record enrichment flow share exactly ONE write path for "park this row
// for wrong entity" — they can never drift out of sync.
//
// Stamps wrong_entity_unreachable_since = now and raises wrong_entity_streak
// to at least DENTAL_PARK_AFTER_ATTEMPTS. Uses Math.max rather than a flat
// assignment so this is a no-op on the streak column when it is already
// at/above the threshold: recordDentalExtractionResult's own streak keeps
// incrementing past 3 on repeated wrong_entity failures even while parked,
// and a RE-STAMP after an expired backoff must preserve that accumulated
// count (see dental-wrong-entity-streak.test.ts wes-34/35, streak=4 after a
// 2nd stamp) — the original inline UPDATE this replaces never touched the
// streak column at all, only the timestamp, so this preserves that exactly.
// For a never-yet-flagged row (the retro-sanitize batch's case — streak
// starts at 0) this simply sets it to exactly DENTAL_PARK_AFTER_ATTEMPTS.
//
// `isRepeat` (dev-request 2026-09-02-dental-permanent-triage-needs-review-
// drain, Skive 3b, 2026-09-09): defaults to `false`, which preserves this
// function's pre-Skive-3b behaviour byte-for-byte -- required for the retro-
// sanitize route's call site (admin-dental-wrong-entity-retro-sanitize.ts),
// whose one-time batch flagging of pre-existing non-clinic rows is explicitly
// NOT a "repeat" under this spec and must never trigger needs_review.
// recordDentalExtractionResult's own call site passes
// `isRepeat: since !== null && expired` -- the exact boolean it already
// computes to decide whether to park at all. When `isRepeat` is true AND
// DENTAL_REPEAT_PARK_TO_REVIEW=true AND verification_status isn't already
// the terminal 'rejected' state, the same UPDATE also routes the row to
// needs_review with review_reason='wrong_entity_repeat'.
export function parkDentalWrongEntity(
  id: string,
  isRepeat: boolean = false
): {
  wrong_entity_streak: number;
  wrong_entity_unreachable_since: string;
} {
  const db = getDb("dental");
  const since = new Date().toISOString();
  const row = db
    .prepare("SELECT wrong_entity_streak, verification_status FROM dental_agents WHERE id = ?")
    .get(id) as { wrong_entity_streak: number; verification_status: string | null } | undefined;
  const streak = Math.max(row?.wrong_entity_streak ?? 0, DENTAL_PARK_AFTER_ATTEMPTS);
  if (
    isRepeat &&
    process.env.DENTAL_REPEAT_PARK_TO_REVIEW === "true" &&
    row?.verification_status !== "rejected"
  ) {
    db.prepare(
      "UPDATE dental_agents SET wrong_entity_streak = ?, wrong_entity_unreachable_since = ?, " +
      "verification_status = 'needs_review', review_reason = ?, review_since = ? WHERE id = ?"
    ).run(streak, since, "wrong_entity_repeat", since, id);
  } else {
    db.prepare(
      "UPDATE dental_agents SET wrong_entity_streak = ?, wrong_entity_unreachable_since = ? WHERE id = ?"
    ).run(streak, since, id);
  }
  return { wrong_entity_streak: streak, wrong_entity_unreachable_since: since };
}

export function recordDentalExtractionResult(
  id: string,
  ok: boolean,
  reason?: string,
): {
  found: boolean;
  attempts: number;
  parked: boolean;
  parked_now: boolean;
  wrong_entity_streak: number;
  wrong_entity_parked: boolean;
  wrong_entity_parked_now: boolean;
  any_failure_streak: number;
  any_failure_parked: boolean;
  any_failure_parked_now: boolean;
} {
  const db = getDb("dental");
  const exists = db.prepare("SELECT id FROM dental_agents WHERE id = ?").get(id);
  if (!exists) {
    return {
      found: false,
      attempts: 0,
      parked: false,
      parked_now: false,
      wrong_entity_streak: 0,
      wrong_entity_parked: false,
      wrong_entity_parked_now: false,
      any_failure_streak: 0,
      any_failure_parked: false,
      any_failure_parked_now: false,
    };
  }

  if (ok) {
    db.prepare(
      "UPDATE dental_agents SET extraction_attempts = 0, extraction_unreachable_since = NULL, " +
      "wrong_entity_streak = 0, wrong_entity_unreachable_since = NULL, " +
      "any_failure_streak = 0, any_failure_unreachable_since = NULL WHERE id = ?"
    ).run(id);
    return {
      found: true,
      attempts: 0,
      parked: false,
      parked_now: false,
      wrong_entity_streak: 0,
      wrong_entity_parked: false,
      wrong_entity_parked_now: false,
      any_failure_streak: 0,
      any_failure_parked: false,
      any_failure_parked_now: false,
    };
  }

  if (reason === "wrong_entity") {
    const anyFailureWe = bumpAnyFailureStreak(db, id);
    db.prepare(
      "UPDATE dental_agents SET wrong_entity_streak = wrong_entity_streak + 1 WHERE id = ?"
    ).run(id);
    const weRow = db
      .prepare(
        "SELECT extraction_attempts, wrong_entity_streak, wrong_entity_unreachable_since FROM dental_agents WHERE id = ?"
      )
      .get(id) as {
        extraction_attempts: number;
        wrong_entity_streak: number;
        wrong_entity_unreachable_since: string | null;
      };

    let wrongEntityParkedNow = false;
    if (weRow.wrong_entity_streak >= DENTAL_PARK_AFTER_ATTEMPTS) {
      const since = weRow.wrong_entity_unreachable_since;
      const expired = since !== null && Date.parse(since) <= Date.now() - DENTAL_PARK_BACKOFF_MS;
      if (!since) {
        // First-ever park -- unchanged, isRepeat defaults to false.
        parkDentalWrongEntity(id);
        wrongEntityParkedNow = true;
      } else if (expired) {
        // Repeat park -- Skive 3b needs_review routing (see
        // parkDentalWrongEntity's own doc comment).
        parkDentalWrongEntity(id, since !== null && expired);
        wrongEntityParkedNow = true;
      }
    }
    const wrongEntityParked = weRow.wrong_entity_streak >= DENTAL_PARK_AFTER_ATTEMPTS;
    console.log(`[dental] wrong-entity failure for ${id}: streak=${weRow.wrong_entity_streak}`);
    return {
      found: true,
      attempts: weRow.extraction_attempts,
      parked: weRow.extraction_attempts >= DENTAL_PARK_AFTER_ATTEMPTS,
      parked_now: false,
      wrong_entity_streak: weRow.wrong_entity_streak,
      wrong_entity_parked: wrongEntityParked,
      wrong_entity_parked_now: wrongEntityParkedNow,
      any_failure_streak: anyFailureWe.any_failure_streak,
      any_failure_parked: anyFailureWe.any_failure_parked,
      any_failure_parked_now: anyFailureWe.any_failure_parked_now,
    };
  }

  const anyFailureOrdinary = bumpAnyFailureStreak(db, id);

  db.prepare(
    "UPDATE dental_agents SET extraction_attempts = extraction_attempts + 1 WHERE id = ?"
  ).run(id);
  const row = db
    .prepare(
      "SELECT extraction_attempts, extraction_unreachable_since, wrong_entity_streak, verification_status FROM dental_agents WHERE id = ?"
    )
    .get(id) as {
      extraction_attempts: number;
      extraction_unreachable_since: string | null;
      wrong_entity_streak: number;
      verification_status: string | null;
    };

  let parkedNow = false;
  if (row.extraction_attempts >= DENTAL_PARK_AFTER_ATTEMPTS) {
    const since = row.extraction_unreachable_since;
    const expired = since !== null && Date.parse(since) <= Date.now() - DENTAL_PARK_BACKOFF_MS;
    if (!since) {
      // First-ever park -- byte-identical to pre-Skive-3b behaviour, no
      // review_reason/needs_review columns touched regardless of the flag.
      db.prepare("UPDATE dental_agents SET extraction_unreachable_since = ? WHERE id = ?")
        .run(new Date().toISOString(), id);
      parkedNow = true;
    } else if (expired) {
      // Repeat park (backoff lapsed, 3-strike hit again). dev-request
      // 2026-09-02-dental-permanent-triage-needs-review-drain (Skive 3b):
      // behind DENTAL_REPEAT_PARK_TO_REVIEW=true, also route to
      // needs_review -- unless verification_status is already the terminal
      // 'rejected' state, which is never silently overwritten.
      const now = new Date().toISOString();
      if (
        process.env.DENTAL_REPEAT_PARK_TO_REVIEW === "true" &&
        row.verification_status !== "rejected"
      ) {
        db.prepare(
          "UPDATE dental_agents SET extraction_unreachable_since = ?, verification_status = 'needs_review', " +
          "review_reason = ?, review_since = ? WHERE id = ?"
        ).run(now, "insufficient_yield_repeat", now, id);
      } else {
        db.prepare("UPDATE dental_agents SET extraction_unreachable_since = ? WHERE id = ?")
          .run(now, id);
      }
      parkedNow = true;
    }
  }
  const parked = row.extraction_attempts >= DENTAL_PARK_AFTER_ATTEMPTS;
  if (reason) {
    console.log(`[dental] extraction failure for ${id}: ${reason}`);
  }
  return {
    found: true,
    attempts: row.extraction_attempts,
    parked,
    parked_now: parkedNow,
    wrong_entity_streak: row.wrong_entity_streak,
    wrong_entity_parked: row.wrong_entity_streak >= DENTAL_PARK_AFTER_ATTEMPTS,
    wrong_entity_parked_now: false,
    any_failure_streak: anyFailureOrdinary.any_failure_streak,
    any_failure_parked: anyFailureOrdinary.any_failure_parked,
    any_failure_parked_now: anyFailureOrdinary.any_failure_parked_now,
  };
}

// ── Stage V field auto-correction (dev-request 2026-07-12-dental-
// enrichment-universe-growth-and-queue-hygiene, item 4 / slice 4a
// (2026-07-20, helfo_agreement only) + slice 4b (2026-08-07, generalized to
// treatments/opening_hours)) ────────────────────────────────────────────
// Mirrors recordDentalHomepageFetchResult()/recordDentalExtractionResult()
// above: read row, branch, write, return an outcome object. Stage V (the
// enrichment routine's §5 sample-verify) re-fetches a small sample of
// clinics each cycle and checks the site's signal against the DB value;
// today it can only flag a mismatch ("drift" → needs_review), never correct
// it. This function is the correction path for non-Brreg fields: a SINGLE
// contradicting observation is parked (not yet trusted — could be a
// stale/transient site glitch); only when the SAME contradicting value is
// confirmed TWICE IN A ROW does it auto-correct the DB and record
// provenance. This NEVER touches verification_status — the existing §5.3
// drift→needs_review rule is completely unchanged, orthogonal side-channel.
//
// `field` is restricted to the three StageVField members; the caller (the
// route below) validates this before calling, so this function trusts its
// `field` argument the same way recordDentalExtractionResult trusts `reason`
// being pre-validated by its caller.
export type StageVField = "helfo_agreement" | "treatments" | "opening_hours";

type OpeningHoursObservation = { day: string; open: string; close: string };

// Allowlist, not string interpolation of the caller's `field` value — even
// though the route already restricts `field` to the StageVField enum, this
// is defense in depth matching this file's existing parameterized-SQL
// discipline everywhere else.
const STAGE_V_FIELD_COLUMN: Record<StageVField, string> = {
  helfo_agreement: "helfo_agreement",
  treatments: "treatments",
  opening_hours: "opening_hours",
};

// Normalize a Stage V field value (either freshly observed, or read back off
// the row) into a single canonical JSON string. This canonical string is
// used for BOTH comparison (order/duplicate-insensitive, so extraction-order
// jitter across fetches never produces a false non-match) AND as the exact
// value written to the DB column (so stored JSON is always the normalized
// form) AND as the pending-map entry value.
//   - helfo_agreement → `raw` unchanged (already the exact string the
//     column stores).
//   - treatments → dedupe + sort `raw` (expects string[]), JSON.stringify —
//     matches the column's existing JSON-array storage format exactly.
//   - opening_hours → sort `raw` (expects {day,open,close}[]) by day then
//     open, JSON.stringify — same column-format-matching + order-
//     insensitivity reasoning.
export function canonicalizeStageVValue(field: StageVField, raw: unknown): string {
  if (field === "helfo_agreement") {
    return raw as string;
  }
  if (field === "treatments") {
    const arr = Array.isArray(raw) ? (raw as unknown[]).map(String) : [];
    const deduped = Array.from(new Set(arr)).sort();
    return JSON.stringify(deduped);
  }
  // opening_hours
  const arr = Array.isArray(raw) ? (raw as OpeningHoursObservation[]) : [];
  const sorted = [...arr].sort((a, b) => {
    if (a.day !== b.day) return a.day < b.day ? -1 : 1;
    if (a.open !== b.open) return a.open < b.open ? -1 : 1;
    return 0;
  });
  return JSON.stringify(sorted);
}

// Read the row's current value for `field` off the raw column value,
// tolerant-parsing the JSON columns (treatments/opening_hours) with the same
// idiom already used elsewhere in this file (parseJsonArray/parseJsonOrNull)
// — never throw on a malformed column. helfo_agreement is a plain string
// column, passed through unchanged.
function readCurrentStageVValue(field: StageVField, columnValue: string | null): unknown {
  if (field === "helfo_agreement") return columnValue;
  if (field === "treatments") return parseJsonArray(columnValue);
  const parsed = parseJsonOrNull(columnValue);
  return Array.isArray(parsed) ? parsed : [];
}

export function recordStageVFieldObservation(
  id: string,
  field: StageVField,
  observedValue: string | string[] | OpeningHoursObservation[],
):
  | { found: false }
  | { found: true; corrected: false; cleared: true }
  | { found: true; corrected: false; pending: true }
  | { found: true; corrected: false; owner_locked: true }
  | { found: true; corrected: true; previous_value: string | null; new_value: string } {
  const db = getDb("dental");
  const column = STAGE_V_FIELD_COLUMN[field];
  const row = db
    .prepare(
      `SELECT ${column} AS current_value, field_provenance, stage_v_pending_correction FROM dental_agents WHERE id = ?`
    )
    .get(id) as
    | {
        current_value: string | null;
        field_provenance: string | null;
        stage_v_pending_correction: string | null;
      }
    | undefined;
  if (!row) return { found: false };
  // The clinic gave this value itself (dental-owner-lock.ts): what the site
  // says neither parks a correction (which would hide opening hours) nor makes one.
  if (column in readDentalOwnerLocks(id)) return { found: true, corrected: false, owner_locked: true };

  const currentCanonical = canonicalizeStageVValue(field, readCurrentStageVValue(field, row.current_value));
  const observedCanonical = canonicalizeStageVValue(field, observedValue);

  // Tolerant parse — junk/missing JSON is treated as an empty pending map,
  // mirroring the tolerant-parse idiom used for field_provenance elsewhere
  // in this file/dental.ts (never throw on a malformed side-channel column).
  let pendingMap: Record<string, { value: string; observed_at: string }> = {};
  if (row.stage_v_pending_correction) {
    try {
      const parsed = JSON.parse(row.stage_v_pending_correction);
      if (parsed && typeof parsed === "object") {
        pendingMap = parsed as Record<string, { value: string; observed_at: string }>;
      }
    } catch {
      /* tolerate junk — treat as empty */
    }
  }

  const writePendingMap = (map: Record<string, { value: string; observed_at: string }>) => {
    const hasAny = Object.keys(map).length > 0;
    db.prepare("UPDATE dental_agents SET stage_v_pending_correction = ? WHERE id = ?").run(
      hasAny ? JSON.stringify(map) : null,
      id
    );
  };

  // Site now agrees with the DB — any stale pending disagreement for this
  // field was transient. Clear it so a FUTURE contradiction needs 2 fresh
  // confirmations again, not 1.
  if (observedCanonical === currentCanonical) {
    if (field in pendingMap) {
      delete pendingMap[field];
      writePendingMap(pendingMap);
    }
    return { found: true, corrected: false, cleared: true };
  }

  const pendingEntry = pendingMap[field];
  if (pendingEntry && pendingEntry.value === observedCanonical) {
    // SAME contradicting value seen twice in a row → auto-correct.
    const previousValue = currentCanonical;

    let existingProv: Record<string, unknown> = {};
    if (row.field_provenance) {
      try {
        const parsed = JSON.parse(row.field_provenance);
        if (parsed && typeof parsed === "object") existingProv = parsed as Record<string, unknown>;
      } catch {
        /* tolerate junk */
      }
    }
    // A2A dev-request 2026-10-16-finn-tannlege-fasettsider, F1-S4f: the
    // audit entries other routes write into the column (`inactive`, the
    // hjemmeside cleanup's, the offentlig klinikk correction's
    // `directory_url`) are kept as stored, as in the dental PUT
    // (keepAuditEntries).
    const mergedProv = mergeFieldProvenance(existingProv, {
      [field]: {
        sources: [
          {
            source_type: "stage_v_correction",
            value: observedCanonical,
            fetched_at: new Date().toISOString(),
          },
        ],
      },
    }, { keepAuditEntries: true });

    delete pendingMap[field];
    db.prepare(
      `UPDATE dental_agents SET ${column} = ?, field_provenance = ?, stage_v_pending_correction = ? WHERE id = ?`
    ).run(
      observedCanonical,
      JSON.stringify(mergedProv),
      Object.keys(pendingMap).length ? JSON.stringify(pendingMap) : null,
      id
    );

    return { found: true, corrected: true, previous_value: previousValue, new_value: observedCanonical };
  }

  // First observation of this contradicting value, or a different value than
  // whatever was pending — (re)start the 2-confirmation window.
  pendingMap[field] = { value: observedCanonical, observed_at: new Date().toISOString() };
  writePendingMap(pendingMap);
  return { found: true, corrected: false, pending: true };
}

export function listDentalAgents(
  filter: ListFilter = {},
  limit = 50,
  offset = 0,
  // enrichment-metode slice 1: opt-in exclusion of parked clinics so the
  // enrichment routine's candidate listing skips dead homepages for 30d.
  // Opt-in (4th param → route's ?exclude_parked=1) so existing consumers are
  // byte-for-byte unchanged.
  // dev-request 2026-09-03-dental-catalog-class-public-filter (slice 1b):
  // caller-opt-in (GET /api/tannlege/discover passes this when
  // DENTAL_PUBLIC_CATALOG_CLASS_FILTER="1") non-clinic exclusion. Kept as a
  // 4th-param opt rather than an unconditional env check inside this
  // function so the OTHER caller of listDentalAgents (GET /api/tannlege/
  // agents, an admin/enrichment listing, not one of slice 1b's named public
  // surfaces) stays byte-identical.
  // F2-S7: sourcedClaims (GET /agents without the admin key) makes the
  // acute_vakt, helfo_agreement and verification_status filters follow the
  // answer's values.
  opts: { excludeParked?: boolean; excludeNonClinic?: boolean; sourcedClaims?: boolean } = {}
): DentalAgentRow[] {
  const parsed = ListFilterSchema.parse(filter);
  const db = getDb("dental");
  const { where, params, orderFirst } = buildDentalWhere(parsed, opts);

  const sql =
    "SELECT * FROM dental_agents" +
    (where.length ? ` WHERE ${where.join(" AND ")}` : "") +
    ` ORDER BY ${[...orderFirst, "navn ASC"].join(", ")} LIMIT @limit OFFSET @offset`;

  params.limit = Math.max(1, Math.min(500, limit));
  params.offset = Math.max(0, offset);

  const rows = db.prepare(sql).all(params) as Array<Record<string, unknown>>;
  return rows.map(hydrateAgent);
}

// ─── PR-109: new public query functions ─────────────────────────────

/** COUNT(*) with the same WHERE building as listDentalAgents. */
export function countDentalAgents(filter: ListFilter = {}): number {
  const parsed = ListFilterSchema.parse(filter);
  const db = getDb("dental");
  const { where, params } = buildDentalWhere(parsed);

  const sql = "SELECT COUNT(*) AS n FROM dental_agents" +
    (where.length ? ` WHERE ${where.join(" AND ")}` : "");
  const row = db.prepare(sql).get(params) as { n: number };
  return row.n;
}

/**
 * Like countDentalAgents but always excludes verification_status='rejected'.
 * Used by public-facing pages (/sok, /fylke) where rejected clinics
 * must not appear in the total count shown to visitors.
 */
export function countPublicDentalAgents(filter: ListFilter = {}): number {
  const parsed = ListFilterSchema.parse(filter);
  const db = getDb("dental");
  // Rejected, permanently closed and non-clinic rows are never counted here
  // (see buildDentalWhere's publicOnly).
  const { where, params } = buildDentalWhere(parsed, { publicOnly: true });

  const sql = "SELECT COUNT(*) AS n FROM dental_agents" +
    ` WHERE ${where.join(" AND ")}`;
  const row = db.prepare(sql).get(params) as { n: number };
  return row.n;
}

// ─── dev-request 2026-09-02-dental-profilkvalitet-finn-tannlege (5b) ──────
// "Thin profile": a row missing ALL FOUR of address, phone, website and
// opening-hours text -- i.e. a visitor lands on a page with nothing but a
// name and (maybe) an org number, which is worse than not showing the page
// at all. Used by the profile page (noindex + "is this your clinic?" CTA)
// and by the sitemap (excluded outright — we must not ask Google to index a
// page we ourselves mark noindex). Kept as BOTH a SQL fragment (sitemap,
// cheap filtering with no per-row hydration) and a JS predicate (profile
// page, already has a hydrated agent in hand) describing the exact same
// rule against the exact same four columns — keep them in sync.
export const DENTAL_THIN_PROFILE_SQL =
  "(" +
  "(adresse IS NULL OR adresse = '') AND " +
  "(telefon IS NULL OR telefon = '') AND " +
  "(mobil IS NULL OR mobil = '') AND " +
  "(hjemmeside IS NULL OR hjemmeside = '') AND " +
  "(opening_hours IS NULL OR opening_hours = '' OR opening_hours = '[]')" +
  ")";

export function isThinDentalProfile(
  agent: Pick<DentalAgent, "adresse" | "telefon" | "mobil" | "hjemmeside" | "opening_hours">
): boolean {
  const hasAddress = !!(agent.adresse && agent.adresse.trim());
  const hasPhone = !!((agent.telefon && agent.telefon.trim()) || (agent.mobil && agent.mobil.trim()));
  const hasWebsite = !!(agent.hjemmeside && agent.hjemmeside.trim());
  const hasHours = !!(agent.opening_hours && agent.opening_hours.length > 0);
  return !hasAddress && !hasPhone && !hasWebsite && !hasHours;
}

/**
 * Public-facing list: same WHERE building as listDentalAgents but
 * ALWAYS excludes verification_status='rejected', and applies a
 * quality-first sort: after a free-text query's `legacy` matches, the
 * clinics that show «Verifisert» first (the read-time claim, F2-S8), then
 * enriched, then those with website or phone, then alphabetically.
 */
export function listPublicDentalAgents(
  filter: ListFilter = {},
  limit = 50,
  offset = 0
): DentalAgentRow[] {
  const parsed = ListFilterSchema.parse(filter);
  const db = getDb("dental");
  // Same publicOnly WHERE as countPublicDentalAgents(), so the count and the
  // list it describes never diverge.
  const { where, params, orderFirst } = buildDentalWhere(parsed, { publicOnly: true });

  const sql =
    "SELECT * FROM dental_agents" +
    ` WHERE ${where.join(" AND ")}` +
    " ORDER BY" +
    orderFirst.map((o) => ` ${o},`).join("") +
    `  CASE WHEN ${publicVerifiedClaimSql()} THEN 0 ELSE 1 END ASC,` +
    "  CASE enrichment_state WHEN 'enriched' THEN 0 ELSE 1 END ASC," +
    `  ${contactFirstSql},` +
    "  navn ASC" +
    " LIMIT @limit OFFSET @offset";

  params.limit = Math.max(1, Math.min(500, limit));
  params.offset = Math.max(0, offset);

  const rows = db.prepare(sql).all(params) as Array<Record<string, unknown>>;
  return rows.map(hydrateAgent);
}

// getAvailableSpecialties()'s prepared statements, by SQL text, per handle.
const _specialtyStatements = new WeakMap<object, Map<string, ReturnType<ReturnType<typeof getDb>["prepare"]>>>();

/**
 * Returns the subset of `candidates` (canonical specialty names) for which
 * at least one non-rejected clinic exists — matching the SAME logic the
 * /sok specialty filter uses (available_specialties OR specialists JSON).
 *
 * The public search dropdown is populated from this so users can only pick
 * specialties that actually return clinics; a specialty with zero coverage
 * is hidden rather than silently zeroing-out the result list.
 */
export function getAvailableSpecialties(candidates: string[]): string[] {
  const db = getDb("dental");
  // dev-request 2026-07-16-dental-hjemmeside-url-vask, item 2: a specialty
  // offered ONLY by permanently-closed clinics (is_inactive=1) must not be
  // shown in the dropdown -- same unconditional exclusion as
  // verification_status='rejected' immediately below.
  // dev-request 2026-09-02-dental-profilkvalitet-finn-tannlege (5c): same
  // three-way match (available_specialties / specialists[].specialty /
  // specialists[].title) as pushSpecialtyClause() above — the dropdown must
  // not hide a specialty that /spesialitet/:slug would actually return
  // clinics for. dev-request 2026-10-16-tannlege-sok-naturlig-sprak (S2):
  // the very same predicate (specialtyMatch), title stems included. Most
  // specialties give the same SQL text, and /sok calls this on every
  // request, so each text is prepared once per database handle.
  const statements = _specialtyStatements.get(db) ?? new Map();
  _specialtyStatements.set(db, statements);
  return candidates.filter((name) => {
    const m = specialtyMatch(name, "s", true);
    const sql = `SELECT 1 FROM dental_agents
       WHERE verification_status != 'rejected'
         AND ${dentalPublicRowSql()}
         AND (is_inactive IS NULL OR is_inactive = 0)
         AND ${DENTAL_NOT_SYNTHETIC_PROBE_SQL}
         AND ${m.sql}
       LIMIT 1`;
    let stmt = statements.get(sql);
    if (!stmt) statements.set(sql, (stmt = db.prepare(sql)));
    return !!stmt.get(m.params);
  });
}

export interface DentalStats {
  total: number;
  per_fylke: Array<{ fylke: string; count: number }>;
  helfo_count: number;
  chain_count: number;
  acute_count: number;
  specialist_clinic_count: number;
}

/** Aggregate stats for the finn-tannlege.com frontpage. Excludes rejected and inactive rows. */
/**
 * Shared SQL tail ("FROM dental_agents WHERE ...") for the honest public
 * clinic set: not rejected, not permanently closed, a real clinic class, not
 * the synthetic probe row. Used by getDentalStats() and by
 * countHonestDentalClinics() so every surface counts the SAME rows.
 */
// F2-S10: a function, so the import switch is read per call.
const dentalHonestBaseSql = (): string =>
  `FROM dental_agents WHERE verification_status != 'rejected' AND ${dentalPublicRowSql()} AND (is_inactive IS NULL OR is_inactive = 0)` +
  ` AND ${DENTAL_CLINIC_CLASS_SQL} AND ${DENTAL_NOT_SYNTHETIC_PROBE_SQL}`;

/**
 * The ONE dental catalog number (dev-request 2026-09-08-discovery-paritet-og-
 * ett-katalogtall, item 6): honest, publishable clinics. Read by
 * services/honest-count.ts for llms.txt, agent card, /api/stats, /health,
 * mcp.json and server-card.
 */
export function countHonestDentalClinics(): number {
  const db = getDb("dental");
  return (db.prepare(`SELECT COUNT(*) AS n ${dentalHonestBaseSql()}`).get() as { n: number }).n;
}

/** How many of those clinics can be contacted, and how (KPI «Profiler med kontaktvei», kpi-catalog.ts). */
export function countHonestDentalContact(): import("./kpi-catalog").ContactCounts {
  const { contactCountsSelect } = require("./kpi-catalog") as typeof import("./kpi-catalog");
  const shown = (column: string): string => `(${dentalShownColumnSql(column)})`;
  const select = contactCountsSelect({
    website: shown("hjemmeside"), phone: `COALESCE(NULLIF(TRIM(${shown("telefon")}), ''), ${shown("mobil")})`, email: shown("epost"), booking: shown("online_booking_url"),
  });
  return getDb("dental").prepare(`${select} ${dentalHonestBaseSql()}`).get() as import("./kpi-catalog").ContactCounts;
}

/**
 * Where those clinics are, for the lights on agentplatform.no (services/paraply-kart.ts, which rounds them and drops
 * what is not in Norway). A clinic registered at its owner's home (isPrivateEnkAddress) is not among them.
 */
export function listHonestDentalPlaces(): Array<{ lat: number; lng: number }> {
  const rows = getDb("dental").prepare(`SELECT lat, lng, adresse, organisasjonsform ${dentalHonestBaseSql()} AND lat IS NOT NULL AND lng IS NOT NULL AND ${dentalSubUnitShowsSql("lat")}`)
    .all() as Array<{ lat: number; lng: number; adresse: string | null; organisasjonsform: string | null }>;
  return rows.filter((row) => !isPrivateEnkAddress(row)).map(({ lat, lng }) => ({ lat, lng }));
}

export function getDentalStats(): DentalStats {
  const db = getDb("dental");
  // dev-request 2026-07-16-dental-hjemmeside-url-vask, item 2: permanently
  // closed clinics (is_inactive=1) must not inflate the public frontpage
  // stats -- same unconditional exclusion shape as verification_status='rejected'.
  // dev-request 2026-09-02-dental-profilkvalitet-finn-tannlege (5a): same
  // unconditional honest-count catalog_class filter as listPublicDentalAgents()
  // above, so the frontpage/fylke counters never show a bigger number than
  // the filtered listing they sit next to.
  const base = dentalHonestBaseSql();

  const total = countHonestDentalClinics();

  const perFylkeRows = db.prepare(
    `SELECT fylke, COUNT(*) AS n ${base} AND fylke IS NOT NULL GROUP BY fylke ORDER BY n DESC`
  ).all() as Array<{ fylke: string; n: number }>;
  const per_fylke = perFylkeRows.map((r) => ({ fylke: r.fylke, count: r.n }));

  // A2A dev-request 2026-10-16-finn-tannlege-tillit-kilder-metode-ikon
  // (F2-S6): the Helfo claim (dentalHelfoClaimSql: 'true' with a source),
  // the same rows /sok?helfo=1 and MCP `helfo` list.
  const helfo_count = (db.prepare(
    `SELECT COUNT(*) AS n ${base} AND ${publicHelfoClaimSql}`
  ).get() as { n: number }).n;

  const chain_count = (db.prepare(
    `SELECT COUNT(*) AS n ${base} AND is_chain_member = 1 AND ${dentalSubUnitShowsSql("chain_brand")}`
  ).get() as { n: number }).n;

  // A2A dev-request 2026-10-17-dental-d3-rettelser (D3a): the akutt claim
  // (DENTAL_ACUTE_CLAIM_SQL), not the bare acute_vakt flag. `base` is the
  // publicOnly WHERE, so this is countPublicDentalAgents({ acute_vakt: 1 }):
  // the same number as MCP tannlege_akutt's `count` and /sok?akutt=1.
  const acute_count = (db.prepare(
    `SELECT COUNT(*) AS n ${base} AND ${publicAcuteClaimSql}`
  ).get() as { n: number }).n;

  // specialist_clinic_count: clinics whose card shows at least one specialty,
  // the cards' own rule clinicSpecialties(row).length > 0 (the same rule as
  // specialist_clinics in dental-area-facts.ts). A filled column alone is not
  // enough: the deep scrape lists every staff member in `specialists`
  // ("Tannlege", "Tannhelsesekretær"), and such a clinic shows no specialty.
  // SQL only pre-filters the rows that have either column filled.
  const specialist_clinic_count = (db.prepare(
    `SELECT ${dentalShownColumnSql("available_specialties")} AS available_specialties, ${dentalShownColumnSql("specialists")} AS specialists ${base} AND (
       (specialists IS NOT NULL AND specialists != '[]' AND specialists != '') OR
       (available_specialties IS NOT NULL AND available_specialties != '[]' AND available_specialties != '')
     )`
  ).raw(false).all() as Array<{ available_specialties: unknown; specialists: unknown }>)
    .filter((r) => clinicSpecialties(hydrateSpecialtySource(r)).length > 0).length;

  return { total, per_fylke, helfo_count, chain_count, acute_count, specialist_clinic_count };
}

// ─── orchestrator-pr-1: /api/stats host-scoped registry stats ──────────────
// GET /api/stats (src/routes/a2a.ts) used to answer EVERY host — including
// finn-tannlege.com — with marketplaceRegistry.getStats()'s RFB `agents`
// numbers. This is dental's own stats source, shaped identically to
// marketplaceRegistry.getStats() (`{ totalAgents, activeProducers, cities,
// totalListings }`) so the route handler can treat every vertical
// uniformly. See dev-requests/2026-08-2x-... and the RFB visibility-growth
// routine's repeated "known, out of scope" flag (2026-08-19..22).
//
// dental_agents has NO is_active/umbrella_type column (unlike RFB's
// `agents` table) — but it DOES have `is_inactive` (permanently-closed
// clinics) and `verification_status` ('rejected' rows), the SAME gate
// getDentalStats() above and getAvailableSpecialties() already use as
// "is this a real, currently-open clinic". Mirrored here rather than
// inventing a new filter.
export interface DentalMarketplaceStats {
  totalAgents: number;
  activeProducers: number;
  cities: string[];
  totalListings: number;
}

export function getDentalMarketplaceStats(): DentalMarketplaceStats {
  const db = getDb("dental");

  // totalAgents: COUNT(*) — mirrors marketplaceRegistry.getStats()'s
  // `total` (includes rejected/closed rows), same "raw row count" meaning.
  // The synthetic probe row is not a clinic at all, so it is excluded from
  // all three numbers here (its poststed "TEST" leaked into `cities`).
  const totalAgents = (db.prepare(
    `SELECT COUNT(*) AS c FROM dental_agents WHERE ${DENTAL_NOT_SYNTHETIC_PROBE_SQL}`
  ).get() as { c: number }).c;

  // activeProducers: the same "real, currently-open clinic" gate as
  // getDentalStats()/getAvailableSpecialties() above (verification_status
  // != 'rejected' AND not is_inactive). dental has no separate
  // producer/umbrella distinction, so this is the closest honest analog to
  // marketplaceRegistry's activeProducers.
  const activeProducers = (db.prepare(
    `SELECT COUNT(*) AS c FROM dental_agents WHERE verification_status != 'rejected' AND ${dentalPublicRowSql()} AND (is_inactive IS NULL OR is_inactive = 0)` +
      ` AND ${DENTAL_NOT_SYNTHETIC_PROBE_SQL}`
  ).get() as { c: number }).c;

  // cities: dental_agents has NO `kommune` column (only postnummer/poststed/
  // fylke) — poststed is the closest analog to RFB's `city`. Scoped to the
  // same active gate as activeProducers, same relationship as RFB's own
  // cities-exclude-umbrella filtering.
  const cityRows = db.prepare(
    `SELECT DISTINCT poststed FROM dental_agents WHERE poststed IS NOT NULL AND verification_status != 'rejected' AND ${dentalPublicRowSql()} AND (is_inactive IS NULL OR is_inactive = 0)` +
      ` AND ${DENTAL_NOT_SYNTHETIC_PROBE_SQL}`
  ).all() as Array<{ poststed: string }>;
  const cities = cityRows.map((r) => r.poststed);

  // totalListings: dental has no "listings" concept distinct from a clinic
  // profile (unlike RFB's `listings` table). Reporting the same
  // activeProducers count rather than fabricating a number — each visible
  // clinic profile IS the "listing" here.
  const totalListings = activeProducers;

  return { totalAgents, activeProducers, cities, totalListings };
}

export function upsertDentalPerson(input: DentalPerson): string {
  const parsed = DentalPersonSchema.parse(input);
  const db = getDb("dental");

  // Try to find by hpr_nr first (unique), then by id.
  let existing: { id: string } | undefined;
  if (parsed.hpr_nr) {
    existing = db
      .prepare("SELECT id FROM dental_persons WHERE hpr_nr = ?")
      .get(parsed.hpr_nr) as { id: string } | undefined;
  } else if (parsed.id) {
    existing = db
      .prepare("SELECT id FROM dental_persons WHERE id = ?")
      .get(parsed.id) as { id: string } | undefined;
  }

  const id = existing?.id ?? parsed.id ?? uuid();

  if (existing) {
    db.prepare(
      `
      UPDATE dental_persons SET
        navn = @navn,
        primary_specialty = @primary_specialty,
        all_specialties = @all_specialties,
        own_orgnr = @own_orgnr,
        fylke_residence = @fylke_residence,
        is_active = @is_active,
        source = @source,
        updated_at = datetime('now')
      WHERE id = @id
    `
    ).run({
      id,
      navn: parsed.navn,
      primary_specialty: parsed.primary_specialty ?? null,
      all_specialties: jsonOrNull(parsed.all_specialties),
      own_orgnr: parsed.own_orgnr ?? null,
      fylke_residence: parsed.fylke_residence ?? null,
      is_active: parsed.is_active ?? 1,
      source: parsed.source ?? null,
    });
  } else {
    db.prepare(
      `
      INSERT INTO dental_persons (
        id, navn, hpr_nr, primary_specialty, all_specialties,
        own_orgnr, fylke_residence, is_active, source
      ) VALUES (
        @id, @navn, @hpr_nr, @primary_specialty, @all_specialties,
        @own_orgnr, @fylke_residence, @is_active, @source
      )
    `
    ).run({
      id,
      navn: parsed.navn,
      hpr_nr: parsed.hpr_nr ?? null,
      primary_specialty: parsed.primary_specialty ?? null,
      all_specialties: jsonOrNull(parsed.all_specialties),
      own_orgnr: parsed.own_orgnr ?? null,
      fylke_residence: parsed.fylke_residence ?? null,
      is_active: parsed.is_active ?? 1,
      source: parsed.source ?? null,
    });
  }

  return id;
}

export function createAffiliation(input: Affiliation): string {
  const parsed = AffiliationSchema.parse(input);
  const id = uuid();
  const db = getDb("dental");

  db.prepare(
    `
    INSERT OR IGNORE INTO dental_clinic_affiliations (
      id, person_id, clinic_agent_id,
      affiliation_type, role, specialty_used_here,
      schedule_pattern, is_active, source, evidence_url
    ) VALUES (
      @id, @person_id, @clinic_agent_id,
      @affiliation_type, @role, @specialty_used_here,
      @schedule_pattern, @is_active, @source, @evidence_url
    )
  `
  ).run({
    id,
    person_id: parsed.person_id,
    clinic_agent_id: parsed.clinic_agent_id,
    affiliation_type: parsed.affiliation_type ?? null,
    role: parsed.role ?? null,
    specialty_used_here: parsed.specialty_used_here ?? null,
    schedule_pattern: parsed.schedule_pattern ?? null,
    is_active: parsed.is_active ?? 1,
    source: parsed.source ?? null,
    evidence_url: parsed.evidence_url ?? null,
  });

  // Keep denormalized read-side in sync.
  recomputeAvailableSpecialties(parsed.clinic_agent_id);

  return id;
}

export function recomputeAvailableSpecialties(clinic_id: string): void {
  const db = getDb("dental");
  const rows = db
    .prepare(
      `
      SELECT DISTINCT specialty_used_here
      FROM dental_clinic_affiliations
      WHERE clinic_agent_id = ?
        AND is_active = 1
        AND specialty_used_here IS NOT NULL
        AND specialty_used_here <> ''
    `
    )
    .all(clinic_id) as Array<{ specialty_used_here: string }>;

  const specialties = rows.map((r) => r.specialty_used_here).sort();
  const json = specialties.length ? JSON.stringify(specialties) : null;

  db.prepare(
    "UPDATE dental_agents SET available_specialties = ?, updated_at = datetime('now') WHERE id = ?"
  ).run(json, clinic_id);
}

export function listSpecialistsForClinic(
  clinic_id: string
): Array<DentalPerson & { id: string; specialty_used_here: string | null }> {
  const db = getDb("dental");
  const rows = db
    .prepare(
      `
      SELECT p.*, a.specialty_used_here
      FROM dental_persons p
      JOIN dental_clinic_affiliations a ON a.person_id = p.id
      WHERE a.clinic_agent_id = ? AND a.is_active = 1
      ORDER BY p.navn ASC
    `
    )
    .all(clinic_id) as Array<Record<string, unknown>>;

  return rows.map((row) => ({
    id: row.id as string,
    navn: row.navn as string,
    hpr_nr: (row.hpr_nr as string | null) ?? null,
    primary_specialty: (row.primary_specialty as string | null) ?? null,
    all_specialties: parseJsonArray(row.all_specialties),
    own_orgnr: (row.own_orgnr as string | null) ?? null,
    fylke_residence: (row.fylke_residence as string | null) ?? null,
    is_active: (row.is_active as 0 | 1) ?? 1,
    source: (row.source as string | null) ?? null,
    specialty_used_here: (row.specialty_used_here as string | null) ?? null,
  }));
}

/**
 * The specialists a public answer names for the clinic: none for a clinic that
 * got its org.nr. from a Brreg sub-unit, as no official source gave them
 * (dental-import-display.ts, rule (c)). `stored` as stored.
 */
export function listShownSpecialistsForClinic(stored: Pick<DentalAgentRow, "id" | "field_provenance">): ReturnType<typeof listSpecialistsForClinic> {
  return importValuesHidden() && isSubUnitRow(stored) ? [] : listSpecialistsForClinic(stored.id);
}

/** A chain read from the clinics' chain_brand is listed from this many public clinics. */
export const DENTAL_CHAIN_MIN_LOCATIONS = 2;

export interface DentalChain {
  /** The dental_chains row's id; null for a chain read from chain_brand alone. */
  id: string | null;
  chain_brand: string;
  parent_orgnr: string | null;
  website: string | null;
  num_locations_advertised: number | null;
  tier: string | null;
  confidence: string | null;
  /** Public clinics (dentalHonestBaseSql) whose chain_brand is this name, trimmed and case-folded. */
  antall_lokasjoner_i_db: number;
}

/**
 * The dental chains for MCP tannlege_kjeder and GET /api/tannlege/chains (A2A
 * dev-request 2026-10-16-tannlege-mcp-instrukser-og-klinikkort, S6). The
 * curated dental_chains table is empty in production while the clinics carry
 * their chain in dental_agents.chain_brand, so the list is the dental_chains
 * rows merged with one GROUP BY chain_brand over the honest public set (the
 * rows getDentalStats counts). Names are compared trimmed and case-folded, for
 * display only (no data is written); a merged name is shown in the spelling
 * most of its clinics use. A chain read from chain_brand is listed from
 * DENTAL_CHAIN_MIN_LOCATIONS clinics; a dental_chains row is listed with its
 * own fields and its count, whatever that is. Two statements whatever the
 * number of chains (the MCP handler counted each chain with its own query).
 * Largest first, then by name.
 */
export function listChains(): DentalChain[] {
  const db = getDb("dental");
  const curated = db
    .prepare("SELECT id, chain_brand, parent_orgnr, website, num_locations_advertised, tier, confidence FROM dental_chains")
    .all() as Array<Record<string, unknown>>;
  const spellings = db
    .prepare(`SELECT chain_brand, COUNT(*) AS n ${dentalHonestBaseSql()} AND chain_brand IS NOT NULL AND ${dentalSubUnitShowsSql("chain_brand")} GROUP BY chain_brand`)
    .all() as Array<{ chain_brand: string; n: number }>;

  // Folded name -> clinics per trimmed spelling.
  const byName = new Map<string, Map<string, number>>();
  for (const { chain_brand, n } of spellings) {
    const name = chain_brand.trim();
    if (!name) continue;
    const key = name.toLowerCase();
    const counts = byName.get(key) ?? new Map<string, number>();
    counts.set(name, (counts.get(name) ?? 0) + n);
    byName.set(key, counts);
  }
  const total = (counts: Map<string, number> | undefined) => [...(counts?.values() ?? [])].reduce((a, b) => a + b, 0);
  // The most used spelling; a tie goes to the first in code-point order, so the name is stable.
  const shown = (counts: Map<string, number>) =>
    [...counts].sort(([a, na], [b, nb]) => nb - na || (a < b ? -1 : a > b ? 1 : 0))[0][0];

  const chains: DentalChain[] = curated.map((r) => {
    const name = String(r.chain_brand).trim();
    const key = name.toLowerCase();
    const n = total(byName.get(key));
    byName.delete(key);
    return {
      id: r.id as string,
      chain_brand: name,
      parent_orgnr: (r.parent_orgnr as string | null) ?? null,
      website: (r.website as string | null) ?? null,
      num_locations_advertised: (r.num_locations_advertised as number | null) ?? null,
      tier: (r.tier as string | null) ?? null,
      confidence: (r.confidence as string | null) ?? null,
      antall_lokasjoner_i_db: n,
    };
  });
  for (const counts of byName.values()) {
    const n = total(counts);
    if (n < DENTAL_CHAIN_MIN_LOCATIONS) continue;
    chains.push({
      id: null, chain_brand: shown(counts), parent_orgnr: null, website: null,
      num_locations_advertised: null, tier: null, confidence: null, antall_lokasjoner_i_db: n,
    });
  }
  return chains.sort((a, b) => b.antall_lokasjoner_i_db - a.antall_lokasjoner_i_db || a.chain_brand.localeCompare(b.chain_brand, "nb"));
}

// Allow-list of PUT-writable dental_agents fields — never id or vertical.
// Exported (enrichment-metode slice 1 review fix) so the PUT route can compute
// fields_updated as the INTERSECTION of the validated body and this list:
// a schema-valid key outside the list (e.g. available_specialties, which is
// derived from affiliations) is silently skipped by updateDentalAgent below,
// and must therefore never be reported as written.
export const DENTAL_AGENT_WRITABLE_FIELDS: ReadonlyArray<string> = [
    "org_nr",
    "navn",
    "postnummer",
    "poststed",
    "fylke",
    "adresse",
    "telefon",
    "mobil",
    "epost",
    "hjemmeside",
    "antall_ansatte",
    "organisasjonsform",
    "registreringsdato",
    "naeringskode",
    "treatments",
    "helfo_agreement",
    "languages_spoken",
    "acute_vakt",
    "price_band",
    "chain_brand",
    "is_chain_member",
    "chain_parent_orgnr",
    "enrichment_state",
    "verification_status",
    // PR-130: rating + price-band provenance
    "rating",
    "rating_count",
    "rating_source",
    "price_band_source",
    // PR-100: geocoding (6)
    "lat",
    "lng",
    "geocode_source",
    "geocode_confidence",
    "opening_hours",
    "field_provenance",
    // PR-100: deep-scrape (10)
    "om_oss",
    "specialists",
    "treatment_tech",
    "equipment_brands",
    "patient_focus",
    "accessibility",
    "payment_options",
    "online_booking_url",
    "social_media",
    "treatments_subtypes",
  ];

/** The columns the clinic itself has corrected (dental-owner-lock.ts); {} when none. */
export function readDentalOwnerLocks(id: string): DentalOwnerLocks {
  const row = getDb("dental")
    .prepare(`SELECT ${DENTAL_OWNER_LOCK_COLUMN} AS locks FROM dental_agents WHERE id = ?`)
    .get(id) as { locks: string | null } | undefined;
  return parseDentalOwnerLocks(row?.locks);
}

export function updateDentalAgent(
  id: string,
  patch: Partial<DentalAgent>
): boolean {
  const db = getDb("dental");
  const existing = getDentalAgentById(id);
  if (!existing) return false;

  // A2A dev-request 2026-12-28-cs-endringsvei-mangler-for-dental: columns the
  // clinic itself has corrected through customer service stay as they are, and
  // so do their field_provenance entries. A clinic that said it takes no
  // emergency patients does not get the badge back through patient_focus.
  const locks = readDentalOwnerLocks(id);
  if (Object.keys(locks).length > 0) {
    patch = { ...withoutOwnerLocked(patch, locks).patch };
    if (patch.field_provenance !== undefined) {
      patch.field_provenance = provenanceKeepingOwnerLocked(
        patch.field_provenance as Record<string, unknown> | null,
        existing.field_provenance as Record<string, unknown> | null,
        locks,
      ) as DentalAgent["field_provenance"];
    }
    if ("acute_vakt" in locks && existing.acute_vakt === 0 && Array.isArray(patch.patient_focus)) {
      patch.patient_focus = withoutAkuttFocus(patch.patient_focus);
    }
  }

  // Allow-list — never let an UPDATE touch id or vertical.
  const allowed: Array<keyof DentalAgent> = DENTAL_AGENT_WRITABLE_FIELDS as Array<keyof DentalAgent>;

  // PR-100: columns that must be JSON.stringify'd before SQL bind.
  // Mirrors the existing pattern for treatments / languages_spoken.
  const jsonCols = new Set<keyof DentalAgent>([
    "treatments",
    "languages_spoken",
    // PR-100 JSON-typed columns
    "opening_hours",
    "field_provenance",
    "specialists",
    "treatment_tech",
    "equipment_brands",
    "patient_focus",
    "accessibility",
    "payment_options",
    "social_media",
    "treatments_subtypes",
  ]);

  const sets: string[] = [];
  const params: Record<string, unknown> = { id };

  for (const key of allowed) {
    if (!(key in patch)) continue;
    const raw = patch[key];
    if (key === "treatments" || key === "languages_spoken") {
      sets.push(`${key} = @${key}`);
      params[key] = jsonOrNull(raw as string[] | undefined);
    } else if (jsonCols.has(key)) {
      sets.push(`${key} = @${key}`);
      params[key] = stringifyJsonOrNull(raw);
    } else {
      sets.push(`${key} = @${key}`);
      params[key] = raw ?? null;
    }
  }

  // dev-request 2026-09-02-dental-profilkvalitet-finn-tannlege (5c): keep
  // is_chain_member in sync with chain_brand going forward. Whatever the
  // patch itself said about is_chain_member (via the allow-list loop above,
  // if it was also present in the body) is overridden here — chain_brand is
  // the source of truth, so a PUT can no longer set them out of sync (e.g.
  // clearing chain_brand while leaving is_chain_member=1 stale, or vice
  // versa). Only runs when this PUT actually touches chain_brand; a PUT
  // that doesn't mention chain_brand at all leaves is_chain_member alone.
  if ("chain_brand" in patch) {
    const nextChainBrand = patch.chain_brand;
    const derivedIsChainMember = nextChainBrand && String(nextChainBrand).trim() !== "" ? 1 : 0;
    const existingIsChainMemberSetIdx = sets.findIndex((s) => s.startsWith("is_chain_member "));
    if (existingIsChainMemberSetIdx !== -1) sets.splice(existingIsChainMemberSetIdx, 1);
    sets.push("is_chain_member = @is_chain_member_synced");
    params.is_chain_member_synced = derivedIsChainMember;
  }

  if (sets.length === 0) return true; // nothing to do
  sets.push("updated_at = datetime('now')");
  // 2026-08-21 dental-enrichment-spotcheck-vs-envelope-avstemming: dental was
  // the one vertical of three (vs. knowledge-service.ts:473 /
  // experience-store.ts:2506) that never stamped last_enriched_at when a
  // record was marked enriched — so the weekly QA spot-check (GET
  // /admin/agents/recently-enriched, which filters on last_enriched_at)
  // could never find real enrichment writes even though enrichment_state was
  // flipping correctly every day. Mirror experience-store.ts:2506 — stamp
  // last_enriched_at together with enrichment_state in the same UPDATE, only
  // when the patch marks the record "enriched". Leave last_enriched_at
  // untouched for any other transition (e.g. "raw"/"thin_site", or an
  // unrelated field-only PUT that never sets enrichment_state at all).
  if (patch.enrichment_state === "enriched") {
    sets.push("last_enriched_at = datetime('now')");
  }

  db.prepare(`UPDATE dental_agents SET ${sets.join(", ")} WHERE id = @id`).run(
    params
  );
  return true;
}

// ─── PR-130: targeted rating update ──────────────────────────────────────────
//
// Called by the Google Places enrichment step after Places API returns
// rating + user_ratings_total for a clinic that already has a Places match.
// Stores rating/rating_count plus the provenance string
// (e.g. "google_places|2026-06-27"). Idempotent: always overwrites.

export function updateDentalRating(
  id: string,
  rating: number,
  ratingCount: number,
  source: string
): boolean {
  const db = getDb("dental");
  const res = db
    .prepare(
      `UPDATE dental_agents
       SET rating = ?, rating_count = ?, rating_source = ?, updated_at = datetime('now')
       WHERE id = ?`
    )
    .run(rating, ratingCount, source, id);
  return res.changes > 0;
}

// ─── PR-130: targeted price_band update (with provenance) ────────────────────
//
// Updates price_band + price_band_source atomically. Validates enum value.
// Called from Stage X enrichment when confidence >= 0.80.
// Valid values: rimelig | standard | premium | ukjent (per dental-specific.yaml)
// PRICE_BAND_ENUM itself now lives above, next to DentalAgentSchema, so both
// the schema and this function's runtime guard share one literal list.

export function updateDentalPriceBand(
  id: string,
  priceBand: string,
  source: string
): boolean {
  if (!(PRICE_BAND_ENUM as readonly string[]).includes(priceBand)) {
    throw new Error(
      `Invalid price_band value: ${priceBand}. Must be one of: ${PRICE_BAND_ENUM.join(", ")}`
    );
  }
  const db = getDb("dental");
  const res = db
    .prepare(
      `UPDATE dental_agents
       SET price_band = ?, price_band_source = ?, updated_at = datetime('now')
       WHERE id = ?`
    )
    .run(priceBand, source, id);
  return res.changes > 0;
}

/**
 * Bulk-insert from the Phase A.5 merged dataset.
 *
 * `INSERT OR IGNORE` on org_nr — if a row with the same org_nr already
 * exists, we skip it (no clobber). Returns counts so the script can
 * report how much new data was ingested.
 *
 * Wrapped in a single transaction for ~50x speedup on 7k rows.
 */
export function bulkInsertFromMerged(rows: MergedRow[]): {
  inserted: number;
  skipped: number;
  excluded: number;
} {
  const db = getDb("dental");
  let inserted = 0;
  let skipped = 0;
  let excluded = 0;

  const insertOne = db.prepare(`
    INSERT OR IGNORE INTO dental_agents (
      id, org_nr, navn,
      postnummer, poststed, fylke, adresse,
      telefon, mobil, epost, hjemmeside,
      antall_ansatte, organisasjonsform, registreringsdato, naeringskode,
      treatments, helfo_agreement, languages_spoken, acute_vakt, price_band,
      chain_brand, is_chain_member, chain_parent_orgnr,
      enrichment_state, verification_status
    ) VALUES (
      @id, @org_nr, @navn,
      @postnummer, @poststed, @fylke, @adresse,
      @telefon, @mobil, @epost, @hjemmeside,
      @antall_ansatte, @organisasjonsform, @registreringsdato, @naeringskode,
      @treatments, @helfo_agreement, @languages_spoken, @acute_vakt, @price_band,
      @chain_brand, @is_chain_member, @chain_parent_orgnr,
      @enrichment_state, @verification_status
    )
  `);

  const tx = db.transaction((batch: MergedRow[]) => {
    for (const row of batch) {
      // Light-touch validation — bulk pipeline upstream owns shape.
      if (!row.navn) {
        skipped++;
        continue;
      }
      // EXCLUSION CHECK (PR-90): skip rows whose org_nr or URL is on
      // the anti-rediscovery list.
      const excl = isExcluded(row.org_nr ?? null, row.hjemmeside ?? null);
      if (excl.excluded) {
        excluded++;
        continue;
      }
      const id = row.id ?? uuid();
      const result = insertOne.run({
        id,
        org_nr: row.org_nr ?? null,
        navn: row.navn,
        postnummer: row.postnummer ?? null,
        poststed: row.poststed ?? null,
        fylke: row.fylke ?? null,
        adresse: row.adresse ?? null,
        telefon: row.telefon ?? null,
        mobil: row.mobil ?? null,
        epost: row.epost ?? null,
        hjemmeside: row.hjemmeside ?? null,
        antall_ansatte: row.antall_ansatte ?? null,
        organisasjonsform: row.organisasjonsform ?? null,
        registreringsdato: row.registreringsdato ?? null,
        naeringskode: row.naeringskode ?? null,
        treatments: jsonOrNull(row.treatments),
        helfo_agreement: row.helfo_agreement ?? "unknown",
        languages_spoken: jsonOrNull(row.languages_spoken),
        acute_vakt: row.acute_vakt ?? null,
        price_band: row.price_band ?? null,
        chain_brand: row.chain_brand ?? null,
        is_chain_member: row.is_chain_member ?? 0,
        chain_parent_orgnr: row.chain_parent_orgnr ?? null,
        enrichment_state: row.enrichment_state ?? "raw",
        verification_status: row.verification_status ?? "pending_verify",
      });
      if (result.changes > 0) inserted++;
      else skipped++;
    }
  });

  tx(rows);
  return { inserted, skipped, excluded };
}


// ─── Phase B exclusions (PR-90) ──────────────────────────────────────
//
// Anti-rediscovery: dental_exclusions records orgnrs / URLs we've
// determined are NOT valid dental clinics (suppliers, dead domains,
// booking portals misclassified under NACE 86.230, etc). createDentalAgent
// and bulkInsertFromMerged consult this table before inserting.

export type ExclusionReason =
  | "not_a_clinic"
  | "dead_domain"
  | "robots_blocked_permanent"
  | "supplier"
  | "booking_portal"
  | "duplicate_orgnr"
  | "fylkeskommunal_dot"
  | "manual_review";

export interface IsExcludedResult {
  excluded: boolean;
  reason?: ExclusionReason;
  notes?: string;
}

export function isExcluded(
  orgnr?: string | null,
  hjemmesideUrl?: string | null
): IsExcludedResult {
  const db = getDb("dental");
  if (orgnr) {
    const row = db
      .prepare(
        `SELECT reason, notes FROM dental_exclusions
         WHERE org_nr = ?
         AND (is_permanent = 1 OR reactivate_after IS NULL OR reactivate_after > datetime('now'))
         LIMIT 1`
      )
      .get(orgnr) as { reason: ExclusionReason; notes?: string } | undefined;
    if (row) return { excluded: true, reason: row.reason, notes: row.notes };
  }
  if (hjemmesideUrl) {
    const row = db
      .prepare(
        `SELECT reason, notes FROM dental_exclusions
         WHERE hjemmeside_url = ?
         AND (is_permanent = 1 OR reactivate_after IS NULL OR reactivate_after > datetime('now'))
         LIMIT 1`
      )
      .get(hjemmesideUrl) as { reason: ExclusionReason; notes?: string } | undefined;
    if (row) return { excluded: true, reason: row.reason, notes: row.notes };
  }
  return { excluded: false };
}

export interface RecordExclusionInput {
  orgnr?: string | null;
  hjemmesideUrl?: string | null;
  navnPattern?: string | null;
  reason: ExclusionReason;
  evidence?: string | null;
  notes?: string | null;
  excludedBy: string;
  reactivateAfter?: string | null;
  isPermanent?: boolean;
}

/** `db` (optional, additive): the dental handle to write through — lets a
 *  caller keep the exclusion inside its own transaction on that handle.
 *  Defaults to getDb("dental"), so existing callers are unchanged. */
export function recordExclusion(args: RecordExclusionInput, db: any = getDb("dental")): string {
  const id = "excl-" + uuid();
  db
    .prepare(
      `INSERT INTO dental_exclusions
       (id, org_nr, hjemmeside_url, navn_pattern, reason, evidence, notes, excluded_by, reactivate_after, is_permanent)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      id,
      args.orgnr ?? null,
      args.hjemmesideUrl ?? null,
      args.navnPattern ?? null,
      args.reason,
      args.evidence ?? null,
      args.notes ?? null,
      args.excludedBy,
      args.reactivateAfter ?? null,
      args.isPermanent ? 1 : 0
    );
  return id;
}

export interface ListExclusionsFilter {
  reason?: ExclusionReason;
  limit?: number;
}

export function listExclusions(
  filter: ListExclusionsFilter = {}
): Array<Record<string, unknown>> {
  let sql = `SELECT * FROM dental_exclusions WHERE 1=1`;
  const params: unknown[] = [];
  if (filter.reason) {
    sql += ` AND reason = ?`;
    params.push(filter.reason);
  }
  sql += ` ORDER BY excluded_at DESC LIMIT ?`;
  params.push(filter.limit ?? 100);
  return getDb("dental")
    .prepare(sql)
    .all(...params) as Array<Record<string, unknown>>;
}


// ─── PR-116: SEO helpers ─────────────────────────────────────────────────────

/**
 * Returns all distinct non-empty poststeder (cities) with a count of
 * non-rejected clinics, ordered by count descending.
 * poststed values are stored UPPERCASE in the DB (e.g. "OSLO").
 */
export interface PoststedRow {
  poststed: string;
  fylke: string | null;
  count: number;
}

export function listPoststeder(minCount = 1): PoststedRow[] {
  const db = getDb("dental");
  // dev-request 2026-09-26-dental-forside-og-sted-synkron-3s: the previous
  // version ran a CORRELATED subquery per poststed (a full GROUP BY scan of
  // dental_agents for every one of the ~1500 distinct poststed values, to
  // pick each one's majority fylke) -- effectively O(distinct poststeder x
  // rows). Measured on a synthetic 6900-row/1500-poststed DB: 266 ms with no
  // other load; on the prod file-backed DB this was the actual source of the
  // multi-second main-thread stalls on `/` and `/sted/:slug` (both call this
  // via getCachedPoststeder()), not getDentalStats() (flat, non-correlated
  // aggregate queries, not the bottleneck).
  //
  // Fix: two flat, non-correlated GROUP BY queries + one JS reduce pass
  // instead of one query-per-poststed. Same synthetic benchmark: 6 ms
  // (~40x). Output is identical (0 mismatches against the old query across
  // 1500 rows) because the two filters are preserved exactly as before:
  // `fylkeModeRows` mirrors the old subquery's own filter (verification_status
  // only, deliberately NOT catalog_class -- it merely picks a display label,
  // not a count shown to visitors) and `countRows` mirrors the old outer
  // query's filter (verification_status + DENTAL_CLINIC_CLASS_SQL, the actual
  // per-poststed count shown next to each city link).
  //
  // Both queries also skip the synthetic probe row
  // (DENTAL_NOT_SYNTHETIC_PROBE_SQL): a poststed backed ONLY by probe rows
  // ("TEST") must vanish from the city lists, the sitemap and /sted/:slug
  // (which 404s for a poststed this function doesn't return).
  const fylkeModeRows = db.prepare(`
    SELECT poststed, fylke, COUNT(*) AS n
    FROM dental_agents
    WHERE verification_status != 'rejected'
      AND ${dentalPublicRowSql()}
      AND poststed IS NOT NULL AND poststed != ''
      AND fylke IS NOT NULL AND fylke != ''
      AND (is_inactive IS NULL OR is_inactive = 0)
      AND ${DENTAL_NOT_SYNTHETIC_PROBE_SQL}
    GROUP BY poststed, fylke
  `).all() as Array<{ poststed: string; fylke: string; n: number }>;

  const bestFylkeByPoststed = new Map<string, { fylke: string; n: number }>();
  for (const r of fylkeModeRows) {
    const cur = bestFylkeByPoststed.get(r.poststed);
    if (!cur || r.n > cur.n) bestFylkeByPoststed.set(r.poststed, { fylke: r.fylke, n: r.n });
  }

  const countRows = db.prepare(`
    SELECT poststed, COUNT(*) AS n
    FROM dental_agents
    WHERE verification_status != 'rejected'
      AND ${dentalPublicRowSql()}
      AND poststed IS NOT NULL AND poststed != ''
      AND ${DENTAL_CLINIC_CLASS_SQL}
      AND (is_inactive IS NULL OR is_inactive = 0)
      AND ${DENTAL_NOT_SYNTHETIC_PROBE_SQL}
    GROUP BY poststed
    HAVING n >= ?
    ORDER BY n DESC
  `).all(minCount) as Array<{ poststed: string; n: number }>;

  return countRows.map((r) => ({
    poststed: r.poststed,
    fylke: bestFylkeByPoststed.get(r.poststed)?.fylke ?? null,
    count: r.n,
  }));
}

/**
 * Related clinics in the same poststed, excluding the given agent id,
 * not rejected, quality-sorted (same order as listPublicDentalAgents).
 */
export function listRelatedClinics(
  agent: DentalAgent & { id: string },
  limit = 6
): DentalAgentRow[] {
  if (!agent.poststed) return [];
  const db = getDb("dental");
  // dev-request 2026-09-02-dental-profilkvalitet-finn-tannlege (5a): same
  // unconditional honest-count filter as listPublicDentalAgents() -- the
  // "related clinics" widget on a public clinic page must not surface
  // non-clinic rows the main listing already hides.
  const catalogClassClause = `AND ${DENTAL_CLINIC_CLASS_SQL}`;
  const rows = db.prepare(`
    SELECT * FROM dental_agents
    WHERE poststed = ?
      AND id != ?
      AND verification_status != 'rejected'
      AND ${dentalPublicRowSql()}
      AND (is_inactive IS NULL OR is_inactive = 0)
      ${catalogClassClause}
      AND ${DENTAL_NOT_SYNTHETIC_PROBE_SQL}
    ORDER BY
      CASE WHEN ${publicVerifiedClaimSql()} THEN 0 ELSE 1 END ASC,
      CASE enrichment_state WHEN 'enriched' THEN 0 ELSE 1 END ASC,
      ${contactFirstSql},
      navn ASC
    LIMIT ?
  `).all(agent.poststed, agent.id, Math.max(1, Math.min(20, limit))) as Array<Record<string, unknown>>;
  return rows.map(hydrateAgent);
}

/** Another clinic with the same name in the same place (listDentalNamesakes). */
export interface DentalNamesake {
  id: string;
  org_nr: string | null;
  postnummer: string | null;
}

/**
 * Clinics with the same name as `agent` in its poststed: another id, the
 * name equal once trimmed and case-folded, not rejected and not the
 * synthetic probe row (dev-request 2026-10-17-dental-d3-rettelser, D3e).
 * Their pages would otherwise get the same <title> and meta description;
 * the profile page tells them apart with these rows (namesakeDisambiguator
 * in routes/dental-seo.ts).
 *
 * Unlike listRelatedClinics this deliberately keeps closed and non-clinic
 * rows: their pages render too, and a title must differ from every other
 * page's. `spellings` are the place's other stored spellings (its /sted
 * group: "BERGEN" and "Bergen" are both titled «Bergen»), looked up with
 * the clinic's own on idx_dental_poststed. The name goes through nb_lower(),
 * which folds Æ/Ø/Å; SQLite's own upper()/lower() fold ASCII only.
 */
export function listDentalNamesakes(
  agent: Pick<DentalAgent, "navn" | "poststed"> & { id: string },
  spellings: readonly string[] = []
): DentalNamesake[] {
  if (!agent.poststed) return [];
  const places = [...new Set([agent.poststed, ...spellings])];
  const rows = getDb("dental").prepare(`
    SELECT id, org_nr, postnummer FROM dental_agents
    WHERE poststed IN (${places.map(() => "?").join(", ")})
      AND id != ?
      AND verification_status != 'rejected'
      AND ${dentalPublicRowSql()}
      AND ${DENTAL_NOT_SYNTHETIC_PROBE_SQL}
      AND nb_lower(trim(navn)) = nb_lower(trim(?))
    LIMIT 20
  `).all(...places, agent.id, agent.navn) as Array<Record<string, unknown>>;
  return rows.map((r) => ({
    id: r.id as string,
    org_nr: (r.org_nr as string | null) ?? null,
    postnummer: (r.postnummer as string | null) ?? null,
  }));
}

/**
 * Minimal list for sitemap generation: org_nr, navn, updated_at.
 * Only non-rejected rows with an org_nr (required for stable slug).
 */
export function getDentalAgentsForSitemap(): Array<{ org_nr: string; navn: string; updated_at: string | null }> {
  const db = getDb("dental");
  // dev-request 2026-09-02-dental-profilkvalitet-finn-tannlege (5a): same
  // unconditional honest-count filter as listPublicDentalAgents() -- the
  // sitemap must not list per-clinic pages for rows the public listing
  // already hides.
  const catalogClassClause = `AND ${DENTAL_CLINIC_CLASS_SQL}`;
  // (5b — thin profiles): a profile with none of address/phone/website/
  // opening-hours (DENTAL_THIN_PROFILE_SQL, same rule the profile page uses
  // for its noindex+CTA) is placeholder-quality and must not be indexed —
  // exclude it from the sitemap entirely rather than submitting a page we
  // ourselves mark noindex.
  // dev-request 2026-10-16-rfb-strukturerte-data-tredjepartsrating-og-places-
  // treffvakt (A4-D): the page judges thinness on the values it shows
  // (shownDentalAgent), so a clinic whose address, phone, website and hours
  // are all hidden by the Places display rule is noindex there and left out
  // here. The SQL keeps the cheap filter on the stored columns (a row thin on
  // stored values is thin on shown ones); the rule runs on the rest.
  // dev-request 2026-10-18-dental-privat-adresse-skjules: the same holds for
  // a sole proprietorship whose private address is hidden, so the rule also
  // reads organisasjonsform.
  const rows = db.prepare(`
    SELECT org_nr, navn, updated_at,
           adresse, telefon, mobil, hjemmeside, opening_hours, field_provenance, stage_v_pending_correction,
           organisasjonsform, website_ownership, postnummer
    FROM dental_agents
    WHERE verification_status != 'rejected'
      AND ${dentalPublicRowSql()}
      AND org_nr IS NOT NULL AND org_nr != ''
      AND (is_inactive IS NULL OR is_inactive = 0)
      ${catalogClassClause}
      AND NOT ${DENTAL_THIN_PROFILE_SQL}
      AND ${DENTAL_NOT_SYNTHETIC_PROBE_SQL}
    ORDER BY navn ASC
  `).all() as Array<
    { org_nr: string; navn: string; updated_at: string | null } &
      Record<
        "adresse" | "telefon" | "mobil" | "hjemmeside" | "opening_hours" | "field_provenance" | "stage_v_pending_correction" | "organisasjonsform" | "website_ownership" | "postnummer",
        string | null
      >
  >;
  return rows
    .filter((r) =>
      !isThinDentalProfile(
        shownDentalAgent({
          adresse: r.adresse,
          telefon: r.telefon,
          mobil: r.mobil,
          hjemmeside: r.hjemmeside,
          opening_hours: parseJsonOrNull(r.opening_hours) as DentalAgent["opening_hours"],
          field_provenance: parseJsonOrNull(r.field_provenance) as DentalAgent["field_provenance"],
          stage_v_pending_correction: r.stage_v_pending_correction,
          organisasjonsform: r.organisasjonsform,
          org_nr: r.org_nr,
          website_ownership: r.website_ownership,
          postnummer: r.postnummer,
        })
      )
    )
    .map(({ org_nr, navn, updated_at }) => ({ org_nr, navn, updated_at }));
}

// ─── dev-request 2026-10-16-finn-tannlege-landingssider (F1-S2) ───────────
/**
 * The newest updated_at day (YYYY-MM-DD) behind each dental aggregate page,
 * for the sitemap's <lastmod>: a list page changed when a clinic it lists
 * did, not when the sitemap was built. null = no dated row (the sitemap then
 * leaves <lastmod> out).
 *
 * Read-only. Only buildDentalSitemapXml() calls it, and createSitemapCache
 * builds that once per TTL; never call it in a request path.
 *
 * Rows: the public set the pages list (buildDentalWhere's publicOnly: not
 * rejected, not closed, a clinic class, not the probe row). A row whose
 * updated_at does not start with a date is skipped, so it can neither become
 * a lastmod nor hide the newest real one (a string MAX ranks "ukjent" above
 * every date).
 *   all           every public row (the homepage).
 *   forPoststed   /sted/<slug> for the spellings of the place the page lists
 *                 ("BERGEN", "Bergen"; dev-request 2026-10-17-dental-d3-
 *                 rettelser, D3b): each one and its upper-case form, as the
 *                 poststed filter matches them (pushFieldClauses).
 *   forFylke      /fylke/<fylke>: the same values the fylke filter matches.
 *   forSpecialty  /spesialitet/<slug> for one of `specialties`: the very
 *                 predicate the page's list and count use (specialtyMatch).
 * Cost: one MAX over all rows, one flat GROUP BY per poststed and per fylke,
 * and one scan with one CASE per specialty over the rows that have specialty
 * data. A new aggregate page gets its lastmod by adding one key here.
 */
export interface DentalAggregateLastmods {
  all: string | null;
  forPoststed(spellings: readonly string[]): string | null;
  forFylke(fylke: string): string | null;
  forSpecialty(name: string): string | null;
}

export function getDentalAggregateLastmods(opts: { specialties: readonly string[] }): DentalAggregateLastmods {
  const db = getDb("dental");
  const { where } = buildDentalWhere({}, { publicOnly: true });
  const datedUpdatedAt = "updated_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]*'";
  const base = `FROM dental_agents WHERE ${[...where, datedUpdatedAt].join(" AND ")}`;
  const day = (v: string | null | undefined): string | null => (v ? v.slice(0, 10) : null);
  const newest = (values: Array<string | undefined>): string | null =>
    values.reduce<string | null>((max, v) => (v !== undefined && (max === null || v > max) ? v : max), null);

  const all = day((db.prepare(`SELECT MAX(updated_at) AS m ${base}`).get() as { m: string | null }).m);

  const newestBy = (column: "poststed" | "fylke"): Map<string, string> => {
    const rows = db.prepare(
      `SELECT ${column} AS k, MAX(updated_at) AS m ${base} AND ${column} IS NOT NULL AND ${column} != '' GROUP BY ${column}`
    ).all() as Array<{ k: string; m: string }>;
    return new Map(rows.map((r) => [r.k, r.m.slice(0, 10)]));
  };
  const byPoststed = newestBy("poststed");
  const byFylke = newestBy("fylke");

  // A row with neither specialty column filled can match no clause of
  // specialtyMatch (each one needs a quoted value inside one of them).
  const bySpecialty = new Map<string, string | null>();
  if (opts.specialties.length > 0) {
    const columns: string[] = [];
    const params: Record<string, unknown> = {};
    opts.specialties.forEach((name, i) => {
      const m = specialtyMatch(name, `sp${i}_`, true);
      columns.push(`MAX(CASE WHEN ${m.sql} THEN updated_at END) AS s${i}`);
      Object.assign(params, m.params);
    });
    const row = db.prepare(
      `SELECT ${columns.join(", ")} ${base}` +
      " AND ((available_specialties IS NOT NULL AND available_specialties NOT IN ('', '[]'))" +
      " OR (specialists IS NOT NULL AND specialists NOT IN ('', '[]')))"
    ).get(params) as Record<string, string | null>;
    opts.specialties.forEach((name, i) => bySpecialty.set(name, day(row[`s${i}`])));
  }

  return {
    all,
    forPoststed: (spellings) =>
      newest(spellings.flatMap((s) => [byPoststed.get(s.toLocaleUpperCase("nb-NO")), byPoststed.get(s)])),
    forFylke: (fylke) => newest([byFylke.get(normaliseFylke(fylke) ?? fylke), byFylke.get(fylke)]),
    forSpecialty: (name) => bySpecialty.get(name) ?? null,
  };
}

// ─── PR-127: opening_hours normalization (tolerant ingest) ───────────────────
//
// Real-world clinic hours are messy ("9–15.30", "Man-Tor 08-16", "mandag",
// "stengt", "etter avtale"). The opening_hours zod schema is strict
// (array of { day: mon..sun, open:"HH:MM", close:"HH:MM" }), and PUT /agents/:id
// hard-400s the WHOLE body on any invalid field — so one malformed hours entry
// dropped every other field in the same enrichment PUT (observed:
// opening_hours_shape_failures + stage_x_field_puts_failed in dental worker
// envelopes). This helper salvages what it can and drops the rest, so a best-
// effort hours array reaches the DB instead of nuking the record.

const _DAY_MAP: Record<string, "mon" | "tue" | "wed" | "thu" | "fri" | "sat" | "sun"> = {
  mon: "mon", monday: "mon", man: "mon", mandag: "mon", må: "mon",
  tue: "tue", tues: "tue", tuesday: "tue", tir: "tue", tirsdag: "tue", ti: "tue",
  wed: "wed", weds: "wed", wednesday: "wed", ons: "wed", onsdag: "wed", on: "wed",
  thu: "thu", thur: "thu", thurs: "thu", thursday: "thu", tor: "thu", torsdag: "thu", to: "thu",
  fri: "fri", friday: "fri", fre: "fri", fredag: "fri", fr: "fri",
  sat: "sat", saturday: "sat", lor: "sat", "lør": "sat", lordag: "sat", "lørdag": "sat", la: "sat",
  sun: "sun", sunday: "sun", son: "sun", "søn": "sun", sondag: "sun", "søndag": "sun", "sø": "sun",
};

/** Normalize a single day token to mon..sun, or null if unrecognized. */
export function normalizeDayToken(raw: unknown): "mon" | "tue" | "wed" | "thu" | "fri" | "sat" | "sun" | null {
  if (typeof raw !== "string") return null;
  const k = raw.trim().toLowerCase().replace(/\.$/, "");
  // Prototype-safe lookup: reserved keys ("constructor", "__proto__") must
  // resolve to null, not inherited Object.prototype members (PR-127 review).
  return Object.prototype.hasOwnProperty.call(_DAY_MAP, k) ? _DAY_MAP[k] : null;
}

/** Normalize a clock token to zero-padded "HH:MM", or null if unparseable. */
export function normalizeTimeToken(raw: unknown): string | null {
  if (typeof raw === "number" && Number.isFinite(raw)) raw = String(raw);
  if (typeof raw !== "string") return null;
  const s = raw.trim();
  if (!s) return null;
  // Accept "8", "8:30", "08.30", "0830", "8 30".
  let m = s.match(/^(\d{1,2})\s*[:.\s]\s*(\d{2})$/);
  if (!m) {
    const only = s.match(/^(\d{1,2})$/);
    if (only) m = [s, only[1], "00"] as unknown as RegExpMatchArray;
  }
  if (!m) {
    const four = s.match(/^(\d{2})(\d{2})$/);
    if (four) m = [s, four[1], four[2]] as unknown as RegExpMatchArray;
  }
  if (!m) return null;
  const h = parseInt(m[1], 10);
  const min = parseInt(m[2], 10);
  if (!Number.isFinite(h) || !Number.isFinite(min) || h < 0 || h > 23 || min < 0 || min > 59) return null;
  return `${String(h).padStart(2, "0")}:${String(min).padStart(2, "0")}`;
}

export interface OpeningHoursEntry { day: "mon" | "tue" | "wed" | "thu" | "fri" | "sat" | "sun"; open: string; close: string; }

/**
 * Best-effort normalize an opening_hours value into the strict schema shape.
 * Accepts the canonical array, an array with sloppy day/time tokens, a
 * range string per entry ("08:00-16:00"), or a day-keyed object map
 * ({ mon: "08-16" } / { monday: { open, close } }). Unsalvageable entries
 * (closed / "etter avtale" / bad times / unknown day) are dropped.
 * Returns { value, dropped } — value is null when nothing survived.
 */
export function normalizeOpeningHours(
  input: unknown
): { value: OpeningHoursEntry[] | null; dropped: number } {
  let dropped = 0;
  const out: OpeningHoursEntry[] = [];

  const pushFrom = (dayRaw: unknown, openRaw: unknown, closeRaw: unknown): void => {
    const day = normalizeDayToken(dayRaw);
    const open = normalizeTimeToken(openRaw);
    const close = normalizeTimeToken(closeRaw);
    if (typeof day === "string" && open && close) out.push({ day, open, close });
    else dropped++;
  };

  // Split a value that may be a range string ("08:00-16:00", "8–16") into [open, close].
  const splitRange = (v: unknown): [unknown, unknown] => {
    if (typeof v === "string") {
      const parts = v.split(/[-–—to]+/i).map((p) => p.trim()).filter(Boolean);
      if (parts.length >= 2) return [parts[0], parts[1]];
      return [v, undefined];
    }
    return [v, undefined];
  };

  if (Array.isArray(input)) {
    for (const e of input) {
      if (e && typeof e === "object" && !Array.isArray(e)) {
        const obj = e as Record<string, unknown>;
        if (obj.open !== undefined || obj.close !== undefined) {
          pushFrom(obj.day, obj.open, obj.close);
        } else if (typeof obj.hours === "string" || typeof obj.time === "string") {
          const [o, c] = splitRange(obj.hours ?? obj.time);
          pushFrom(obj.day, o, c);
        } else {
          dropped++;
        }
      } else {
        dropped++;
      }
    }
  } else if (input && typeof input === "object") {
    // Day-keyed object map.
    for (const [k, v] of Object.entries(input as Record<string, unknown>)) {
      if (v && typeof v === "object" && !Array.isArray(v)) {
        const o = (v as Record<string, unknown>).open;
        const c = (v as Record<string, unknown>).close;
        pushFrom(k, o, c);
      } else if (typeof v === "string") {
        const [o, c] = splitRange(v);
        pushFrom(k, o, c);
      } else {
        dropped++;
      }
    }
  } else if (input == null) {
    return { value: null, dropped: 0 };
  } else {
    return { value: null, dropped: 1 };
  }

  return { value: out.length ? out : null, dropped };
}
