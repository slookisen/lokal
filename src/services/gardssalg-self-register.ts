// ─── Gårdssalg self-registration — skive 1 ───────────────────────────────────
//
// dev-request 2026-11-01-opplevagent-drikkeprodusent-selvregistrering
// (L4, Daniel live 2026-11-01). A drink producer that has no profile on
// opplevagent.no can register one at /for-tilbydere/registrer
// (routes/gardssalg-self-register.ts). Everything is behind
// GARDSSALG_SELF_REGISTER_ENABLED (default OFF).
//
// Skive 1 = the form, the server-side duplicate check (Spec A), the live Brreg
// gate (Spec B), the RFB filters (Spec C) and creating the HIDDEN row (the
// creation half of Spec E). Skive 2 (bottom of this file) adds the e-mail
// code and the draft-mode session. Nothing is ever published from here: the
// admin queue with approve/reject (skive 3) comes later.
//
// Order of the checks in submitSelfRegistration(), each one before anything
// is written:
//   1. RFB blocklist (isBlocked) on the typed name, website, e-mail and org.nr.
//   2. RFB description filters (looksLikeCodeArtifact, hasInternalNote,
//      looksLikeThemeSpam) on the description.
//   3. The experiences enrichment write-pause gate.
//   4. Duplicate check 1: the same org.nr in experience_providers, hidden and
//      merged rows included, merged_into followed to its target. A hit never
//      creates a row: a claimable profile sends the visitor to the claim page,
//      a hidden one leaves a minimal trail row («finnes skjult») for review.
//   5. The Brreg gate: live lookup of the org.nr. The unit must exist, be
//      active (not konkurs, not under avvikling or tvangsavvikling, not
//      deleted), have a primary NACE code in the drink/fruit/food families,
//      and its registered name must match the typed name (nameSimilarity at
//      the enrichment threshold). Brreg down / timeout: NO provider row;
//      the submission is stored as 'brreg_unavailable' for manual review.
//   6. The blocklist again, on the Brreg name (that is the name the profile
//      gets).
//   7. Duplicate checks 2 (similar name in the same kommune) and 3 (an RFB
//      agent with the same org.nr, read through knowledge-service's
//      findRegisterSiblingMatch — no cross-database write). A hit shows
//      «Er dette deg?»; only an explicit confirm_not_duplicate continues, and
//      the new row then carries possible_duplicate_of. Never merged.
//   8. Create: one transaction writes the experience_providers row (fields
//      from Brreg, never from the submitter; catalog_hidden=1,
//      catalog_hidden_reason='self_registered_pending_review',
//      origin='self_registered', booking_live=0, no epost) and the
//      gardssalg_self_registrations row that holds the submitter's own
//      name / e-mail / phone. The submitter's e-mail is never the profile's
//      epost before approval (dev-request 2026-08-06-aldri-gjett-epostadresse).

import { getDb } from "../database/db-factory";
import { getDb as getRfbDb } from "../database/init";
import { lookupBrregEnhet, type BrregEnhetLookup } from "./brreg-client";
import { nameSimilarity, BRREG_NAME_SIMILARITY_MIN } from "./experience-brreg";
import { isBlocked } from "./blocklist-service";
import { looksLikeCodeArtifact, hasInternalNote, looksLikeThemeSpam } from "./description-quality";
import {
  enrichmentWritePauseBlock,
  type EnrichmentWritePausedBody,
} from "./enrichment-write-pause";
import { findRegisterSiblingMatch, isSingleEmailAddress, EMAIL_ADDRESS_MAX_LENGTH } from "./knowledge-service";
import { createProvider, brregDisplayName, providerSlugFor } from "./experience-store";
import { isGardssalgVisibleOnSurface } from "./gardssalg-visibility";
import { gardssalgEnkAddressHidden, gardssalgEnkAddressHiddenSql, gardssalgEnkSelfRegistered } from "./gardssalg-enk-address";
import { GARDSSALG_NACE_PRODUCER_TYPE } from "./gardssalg-nace-producer-type";
import { SELF_REGISTERED_PENDING_REVIEW_REASON, SELF_REGISTERED_REJECTED_REASON } from "./gardssalg-booking-gate";
import crypto, { randomUUID } from "crypto";

const VERTICAL = "experiences";

// ── Flag ─────────────────────────────────────────────────────────────────────

export const GARDSSALG_SELF_REGISTER_FLAG = "GARDSSALG_SELF_REGISTER_ENABLED";

/** GARDSSALG_SELF_REGISTER_ENABLED: "1" or "true" (any case, trimmed) = on;
 *  anything else, unset included, = off. Read on every request. */
export function isGardssalgSelfRegisterEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const v = (env[GARDSSALG_SELF_REGISTER_FLAG] || "").trim().toLowerCase();
  return v === "true" || v === "1";
}

// ── Constants ────────────────────────────────────────────────────────────────

export const SELF_REGISTERED_ORIGIN = "self_registered";
export { SELF_REGISTERED_PENDING_REVIEW_REASON };

/** Primary NACE code prefixes the Brreg gate accepts (Spec B): beverages
 *  (11.0), perennial crops incl. grapes and fruit/berries (01.2) and the whole
 *  food-manufacturing division (10.). Every key of GARDSSALG_NACE_PRODUCER_TYPE
 *  (11.010–11.050, 01.210) falls inside these; the map is checked too so the
 *  two can never disagree. */
export const SELF_REGISTER_NACE_PREFIXES: readonly string[] = ["11.0", "01.2", "10."];

export function selfRegisterNaceAllowed(code: string | null | undefined): boolean {
  const c = String(code || "").trim();
  if (!c) return false;
  if (c in GARDSSALG_NACE_PRODUCER_TYPE) return true;
  return SELF_REGISTER_NACE_PREFIXES.some((p) => c.startsWith(p));
}

/** The form's producer types (value → label, producer_type). */
export const SELF_REGISTER_PRODUCER_TYPES: ReadonlyArray<{ value: string; label: string; producerType: string }> = [
  { value: "vin", label: "Vin", producerType: "vingård" },
  { value: "sider", label: "Sider", producerType: "sideri" },
  { value: "ol", label: "Øl", producerType: "bryggeri" },
  { value: "brennevin", label: "Brennevin", producerType: "destilleri" },
  { value: "annet", label: "Annet", producerType: "annet" },
];

/** Brreg's own NACE code decides the producer_type when it names one; the
 *  submitter's choice is only the fallback. */
export function selfRegisterProducerType(naeringskode: string | null, formValue: string): string {
  const fromNace = naeringskode ? GARDSSALG_NACE_PRODUCER_TYPE[naeringskode] : undefined;
  if (fromNace) return fromNace;
  return SELF_REGISTER_PRODUCER_TYPES.find((t) => t.value === formValue)?.producerType ?? "annet";
}

export const SELF_REGISTER_FIELD_LIMITS = {
  companyName: 120,
  place: 80,
  submitterName: 100,
  phone: 30,
  description: 1000,
  website: 200,
} as const;

// ── Input ────────────────────────────────────────────────────────────────────

export interface SelfRegisterInput {
  orgNr: string;
  companyName: string;
  place: string;
  submitterName: string;
  email: string;
  phone: string | null;
  description: string;
  producerType: string;
  website: string | null;
  /** The submitter ticked «Nei, dette er ikke oss — registrer likevel». */
  confirmNotDuplicate: boolean;
}

export type SelfRegisterField = "org_nr" | "company_name" | "place" | "submitter_name" | "email" | "phone" | "description" | "producer_type" | "website";

export type ParseSelfRegisterResult =
  | { ok: true; input: SelfRegisterInput }
  | { ok: false; errors: Partial<Record<SelfRegisterField, string>>; values: Record<string, string> };

function str(v: unknown): string {
  return typeof v === "string" ? v.trim() : typeof v === "number" && Number.isFinite(v) ? String(v) : "";
}

/** The raw form values, trimmed, for re-rendering the form. */
export function selfRegisterFormValues(body: unknown): Record<string, string> {
  const b = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
  return {
    org_nr: str(b.org_nr).slice(0, 20),
    company_name: str(b.company_name).slice(0, SELF_REGISTER_FIELD_LIMITS.companyName),
    place: str(b.place).slice(0, SELF_REGISTER_FIELD_LIMITS.place),
    submitter_name: str(b.submitter_name).slice(0, SELF_REGISTER_FIELD_LIMITS.submitterName),
    email: str(b.email).slice(0, EMAIL_ADDRESS_MAX_LENGTH),
    phone: str(b.phone).slice(0, SELF_REGISTER_FIELD_LIMITS.phone),
    description: str(b.description).slice(0, SELF_REGISTER_FIELD_LIMITS.description),
    producer_type: str(b.producer_type),
    website: str(b.website).slice(0, SELF_REGISTER_FIELD_LIMITS.website),
  };
}

export function parseSelfRegisterForm(body: unknown): ParseSelfRegisterResult {
  const b = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
  const errors: Partial<Record<SelfRegisterField, string>> = {};
  const values = selfRegisterFormValues(body);

  const orgNr = str(b.org_nr).replace(/\s/g, "");
  if (!/^\d{9}$/.test(orgNr)) errors.org_nr = "Skriv organisasjonsnummeret med 9 siffer.";

  const companyName = str(b.company_name);
  if (companyName.length < 2 || companyName.length > SELF_REGISTER_FIELD_LIMITS.companyName) {
    errors.company_name = "Skriv bedriftsnavnet slik det står i Brønnøysundregistrene.";
  }
  const place = str(b.place);
  if (place.length < 2 || place.length > SELF_REGISTER_FIELD_LIMITS.place) errors.place = "Skriv kommune eller poststed.";

  const submitterName = str(b.submitter_name);
  if (submitterName.length < 2 || submitterName.length > SELF_REGISTER_FIELD_LIMITS.submitterName) {
    errors.submitter_name = "Skriv navnet ditt.";
  }
  const email = str(b.email).toLowerCase();
  if (!email || !isSingleEmailAddress(email)) errors.email = "Skriv en gyldig e-postadresse.";

  const phoneRaw = str(b.phone);
  if (phoneRaw && (phoneRaw.length > SELF_REGISTER_FIELD_LIMITS.phone || !/^[+0-9 ()-]{4,}$/.test(phoneRaw))) {
    errors.phone = "Skriv et gyldig telefonnummer, eller la feltet stå tomt.";
  }
  const description = str(b.description);
  if (description.length > SELF_REGISTER_FIELD_LIMITS.description) {
    errors.description = `Beskrivelsen kan være på høyst ${SELF_REGISTER_FIELD_LIMITS.description} tegn.`;
  }
  const producerType = str(b.producer_type);
  if (!SELF_REGISTER_PRODUCER_TYPES.some((t) => t.value === producerType)) errors.producer_type = "Velg hva dere lager.";

  const website = str(b.website);
  if (website && (website.length > SELF_REGISTER_FIELD_LIMITS.website || /\s/.test(website) || !/\./.test(website))) {
    errors.website = "Skriv en gyldig nettadresse, eller la feltet stå tomt.";
  }

  if (Object.keys(errors).length > 0) return { ok: false, errors, values };
  return {
    ok: true,
    input: {
      orgNr,
      companyName,
      place,
      submitterName,
      email,
      phone: phoneRaw || null,
      description,
      producerType,
      website: website || null,
      confirmNotDuplicate: str(b.confirm_not_duplicate) === "1",
    },
  };
}

// ── Dependencies (test seam) ─────────────────────────────────────────────────

export interface SelfRegisterDeps {
  /** Live Brreg lookup of one org.nr. */
  brregLookup(orgNr: string): Promise<BrregEnhetLookup>;
  /** The RFB blocklist check (blocklist-service.ts). */
  isBlocked: typeof isBlocked;
  /** The experiences enrichment write-pause gate: null = may write. */
  writePauseBlock(): EnrichmentWritePausedBody | null;
  /** An RFB agent with the same org.nr, read only. */
  findRfbAgentByOrgNr(orgNr: string): { agentId: string } | null;
}

/** The Brreg lookup's timeout. A form POST waits for it, so shorter than the
 *  client's 15 s batch default. */
export const SELF_REGISTER_BRREG_TIMEOUT_MS = 8000;

export const defaultSelfRegisterDeps: SelfRegisterDeps = {
  brregLookup: (orgNr) => lookupBrregEnhet(orgNr, globalThis.fetch, SELF_REGISTER_BRREG_TIMEOUT_MS),
  isBlocked,
  // The pause table lives on the main database; the thunk makes a getDb()
  // that throws fail CLOSED as a 423 (see EnrichmentWriteDb).
  writePauseBlock: () => enrichmentWritePauseBlock(getRfbDb, "experiences"),
  findRfbAgentByOrgNr: (orgNr) => {
    try {
      const m = findRegisterSiblingMatch(getRfbDb(), { org_nr: orgNr });
      return m && m.match === "org_nr" ? { agentId: m.existingId } : null;
    } catch (err) {
      console.error("[gardssalg-self-register] RFB org.nr lookup failed (no signal):", err);
      return null;
    }
  },
};

let depsOverride: Partial<SelfRegisterDeps> | null = null;

/** Test-only: replace some dependencies; null restores the defaults. */
export function __setSelfRegisterDepsForTesting(d: Partial<SelfRegisterDeps> | null): void {
  depsOverride = d;
}

function deps(): SelfRegisterDeps {
  return { ...defaultSelfRegisterDeps, ...(depsOverride ?? {}) };
}

// ── Duplicate checks ─────────────────────────────────────────────────────────

interface ProviderDupRow {
  id: string;
  navn: string;
  slug: string | null;
  kommune: string | null;
  poststed: string | null;
  org_nr: string | null;
  producer_type: string | null;
  rfb_seed_source: string | null;
  catalog_hidden: number | null;
  catalog_hidden_reason: string | null;
  is_test_provider: number | null;
  merged_into: string | null;
}

const DUP_COLUMNS =
  "id, navn, slug, kommune, poststed, org_nr, producer_type, rfb_seed_source, catalog_hidden, catalog_hidden_reason, is_test_provider, merged_into";

/** Follows merged_into to the terminal row (at most 10 hops; a cycle or a
 *  dangling pointer stops at the last row found). */
function followMergedInto(db: ReturnType<typeof getDb>, row: ProviderDupRow): ProviderDupRow {
  let cur = row;
  const seen = new Set<string>([cur.id]);
  for (let i = 0; i < 10 && cur.merged_into && cur.merged_into !== ""; i++) {
    const next = db.prepare(`SELECT ${DUP_COLUMNS} FROM experience_providers WHERE id = ?`).get(cur.merged_into) as
      | ProviderDupRow
      | undefined;
    if (!next || seen.has(next.id)) break;
    seen.add(next.id);
    cur = next;
  }
  return cur;
}

export type OrgNrDuplicate =
  | { kind: "claimable"; providerId: string; slug: string }
  | { kind: "hidden"; providerId: string };

/**
 * Duplicate check 1 (Spec A): the same org.nr anywhere in experience_providers
 * — catalog_hidden rows and merged rows included; merged_into is followed to
 * its target. "claimable" = the target is visible on the claim surface (the
 * same rule GET /kategori/gardssalg/eier/:slug applies), so the visitor can
 * take it over; anything else is "hidden".
 */
export function findOrgNrDuplicate(orgNr: string): OrgNrDuplicate | null {
  const db = getDb(VERTICAL);
  const row = db
    .prepare(
      `SELECT ${DUP_COLUMNS} FROM experience_providers
        WHERE org_nr = @o OR REPLACE(org_nr, ' ', '') = @o
        ORDER BY (merged_into IS NULL OR merged_into = '') DESC, created_at ASC
        LIMIT 1`,
    )
    .get({ o: orgNr }) as ProviderDupRow | undefined;
  if (!row) return null;
  const target = followMergedInto(db, row);
  const claimable =
    !!target.slug &&
    (target.merged_into == null || target.merged_into === "") &&
    isGardssalgVisibleOnSurface(target, "claim");
  return claimable ? { kind: "claimable", providerId: target.id, slug: target.slug! } : { kind: "hidden", providerId: target.id };
}

export interface NameKommuneDuplicate {
  providerId: string;
  navn: string;
  /** Set only when the profile can be claimed (a link is shown). */
  claimSlug: string | null;
}

function normPlace(s: string | null | undefined): string {
  return String(s || "")
    .toLowerCase()
    .replace(/\bkommune\b/g, "")
    .replace(/[^a-z0-9æøå]+/g, " ")
    .trim();
}

/**
 * Duplicate check 2 (Spec A): another provider whose name matches
 * (nameSimilarity at the enrichment threshold) in the same kommune/poststed.
 * Compared in JS, not SQL: SQLite's lower() is ASCII-only, so æøå would
 * never match. Merged-away rows are skipped (their target is the canonical
 * row and is itself a candidate).
 */
export function findNameKommuneDuplicates(names: string[], places: Array<string | null | undefined>, limit = 5): NameKommuneDuplicate[] {
  const wantedPlaces = new Set(places.map(normPlace).filter((p) => p.length > 0));
  const wantedNames = names.map((n) => String(n || "").trim()).filter((n) => n.length > 0);
  if (wantedPlaces.size === 0 || wantedNames.length === 0) return [];
  const db = getDb(VERTICAL);
  const rows = db
    .prepare(
      `SELECT ${DUP_COLUMNS} FROM experience_providers
        WHERE (merged_into IS NULL OR merged_into = '')
          AND (kommune IS NOT NULL OR poststed IS NOT NULL)`,
    )
    .all() as ProviderDupRow[];
  const out: NameKommuneDuplicate[] = [];
  for (const r of rows) {
    if (!wantedPlaces.has(normPlace(r.kommune)) && !wantedPlaces.has(normPlace(r.poststed))) continue;
    if (!wantedNames.some((n) => nameSimilarity(n, r.navn) >= BRREG_NAME_SIMILARITY_MIN)) continue;
    const claimable = !!r.slug && isGardssalgVisibleOnSurface(r, "claim");
    out.push({ providerId: r.id, navn: r.navn, claimSlug: claimable ? r.slug : null });
    if (out.length >= limit) break;
  }
  return out;
}

// ── Submission ───────────────────────────────────────────────────────────────

export type BrregRejectReason = "not_found" | "inactive" | "wrong_nace" | "name_mismatch";
export type ContentRejectReason = "code_artifact" | "internal_note" | "theme_spam";

export type SelfRegisterOutcome =
  | { kind: "blocked" }
  | { kind: "content_rejected"; reason: ContentRejectReason }
  | { kind: "paused"; body: EnrichmentWritePausedBody }
  | { kind: "existing_claimable"; providerId: string; slug: string }
  | { kind: "existing_hidden"; providerId: string }
  | { kind: "brreg_rejected"; reason: BrregRejectReason }
  | { kind: "brreg_unavailable"; registrationId: string }
  | { kind: "possible_duplicate"; nameKommune: NameKommuneDuplicate[]; rfbAgent: boolean }
  | { kind: "created"; providerId: string; registrationId: string };

interface RegistrationRow {
  status: "pending_review" | "exists_hidden" | "brreg_unavailable";
  providerId: string | null;
  brregStatus: "verified" | "unavailable" | "not_checked";
  duplicateSignals: unknown;
  possibleDuplicateOf: string | null;
}

function insertRegistration(input: SelfRegisterInput, r: RegistrationRow): string {
  const db = getDb(VERTICAL);
  // One open trail per org.nr + submitter e-mail + status: a resubmission of
  // the same form does not stack rows in the review queue.
  const existing = db
    .prepare(
      `SELECT id FROM gardssalg_self_registrations
        WHERE org_nr = ? AND submitter_email = ? AND status = ? AND status != 'pending_review'
        LIMIT 1`,
    )
    .get(input.orgNr, input.email, r.status) as { id: string } | undefined;
  if (existing) return existing.id;
  const id = randomUUID();
  db.prepare(
    `INSERT INTO gardssalg_self_registrations (
       id, status, provider_id, org_nr, submitted_name, submitted_place, submitted_producer_type,
       submitted_website, description, submitter_name, submitter_email, submitter_email_source,
       submitter_phone, brreg_status, brreg_checked_at, duplicate_signals, possible_duplicate_of
     ) VALUES (
       @id, @status, @provider_id, @org_nr, @submitted_name, @submitted_place, @submitted_producer_type,
       @submitted_website, @description, @submitter_name, @submitter_email, 'self_registered',
       @submitter_phone, @brreg_status, @brreg_checked_at, @duplicate_signals, @possible_duplicate_of
     )`,
  ).run({
    id,
    status: r.status,
    provider_id: r.providerId,
    org_nr: input.orgNr,
    submitted_name: input.companyName,
    submitted_place: input.place,
    submitted_producer_type: input.producerType,
    submitted_website: input.website,
    description: input.description || null,
    submitter_name: input.submitterName,
    submitter_email: input.email,
    submitter_phone: input.phone,
    brreg_status: r.brregStatus,
    brreg_checked_at: r.brregStatus === "not_checked" ? null : new Date().toISOString(),
    duplicate_signals: r.duplicateSignals == null ? null : JSON.stringify(r.duplicateSignals),
    possible_duplicate_of: r.possibleDuplicateOf,
  });
  return id;
}

function contentRejectReason(description: string): ContentRejectReason | null {
  if (!description) return null;
  if (looksLikeCodeArtifact(description)) return "code_artifact";
  if (hasInternalNote(description)) return "internal_note";
  if (looksLikeThemeSpam(description)) return "theme_spam";
  return null;
}

export async function submitSelfRegistration(input: SelfRegisterInput): Promise<SelfRegisterOutcome> {
  const d = deps();

  // 1. Blocklist on what the submitter typed — the same call RFB's
  //    POST /api/marketplace/register makes, plus the org.nr.
  const blocked = d.isBlocked({ name: input.companyName, website: input.website ?? undefined, email: input.email, orgNr: input.orgNr });
  if (blocked.blocked) {
    console.log(`[blocklist] refused gardssalg self-registration for ${input.orgNr} (matched ${blocked.matchedBy})`);
    return { kind: "blocked" };
  }

  // 2. RFB description filters.
  const contentReason = contentRejectReason(input.description);
  if (contentReason) return { kind: "content_rejected", reason: contentReason };

  // 3. Write pause for the experiences vertical.
  const pause = d.writePauseBlock();
  if (pause) return { kind: "paused", body: pause };

  // 4. Duplicate check 1 — same org.nr, before anything else is looked up.
  const sameOrg = findOrgNrDuplicate(input.orgNr);
  if (sameOrg?.kind === "claimable") {
    console.log(`[gardssalg-self-register] org.nr ${input.orgNr} already has a claimable profile ${sameOrg.providerId}; sent to the claim page`);
    return { kind: "existing_claimable", providerId: sameOrg.providerId, slug: sameOrg.slug };
  }
  if (sameOrg?.kind === "hidden") {
    insertRegistration(input, {
      status: "exists_hidden",
      providerId: sameOrg.providerId,
      brregStatus: "not_checked",
      duplicateSignals: { org_nr: sameOrg.providerId },
      possibleDuplicateOf: null,
    });
    console.log(`[gardssalg-self-register] org.nr ${input.orgNr} already has a hidden profile ${sameOrg.providerId}; trail stored for manual review`);
    return { kind: "existing_hidden", providerId: sameOrg.providerId };
  }

  // 5. Brreg gate.
  const brreg = await d.brregLookup(input.orgNr);
  if (brreg.kind === "error") {
    // Brreg did not answer. Never a profile: the submission is kept for
    // manual review with the signals we could compute without Brreg.
    const nameKommune = findNameKommuneDuplicates([input.companyName], [input.place]);
    const rfbAgent = d.findRfbAgentByOrgNr(input.orgNr);
    const registrationId = insertRegistration(input, {
      status: "brreg_unavailable",
      providerId: null,
      brregStatus: "unavailable",
      duplicateSignals: {
        name_kommune: nameKommune.map((c) => c.providerId),
        rfb_agent: rfbAgent ? rfbAgent.agentId : null,
      },
      possibleDuplicateOf: null,
    });
    console.warn(`[gardssalg-self-register] Brreg unavailable for ${input.orgNr}; stored ${registrationId} without a profile`);
    return { kind: "brreg_unavailable", registrationId };
  }
  if (brreg.kind === "not_found") return { kind: "brreg_rejected", reason: "not_found" };
  if (!brreg.active) return { kind: "brreg_rejected", reason: "inactive" };
  if (!selfRegisterNaceAllowed(brreg.naeringskode1)) return { kind: "brreg_rejected", reason: "wrong_nace" };
  if (!brreg.navn || nameSimilarity(input.companyName, brreg.navn) < BRREG_NAME_SIMILARITY_MIN) {
    return { kind: "brreg_rejected", reason: "name_mismatch" };
  }

  // 6. Blocklist on the registered name the profile will carry.
  const blockedBrreg = d.isBlocked({ name: brreg.navn, orgNr: input.orgNr });
  if (blockedBrreg.blocked) {
    console.log(`[blocklist] refused gardssalg self-registration for ${input.orgNr} on its Brreg name (matched ${blockedBrreg.matchedBy})`);
    return { kind: "blocked" };
  }

  // 7. Duplicate checks 2 and 3.
  const displayNavn = brregDisplayName(brreg.navn);
  const displayKommune = brreg.kommune ? brregDisplayName(brreg.kommune) : null;
  const displayPoststed = brreg.poststed ? brregDisplayName(brreg.poststed) : null;
  const nameKommune = findNameKommuneDuplicates(
    [input.companyName, displayNavn],
    [displayKommune, displayPoststed, input.place],
  );
  const rfbAgent = d.findRfbAgentByOrgNr(input.orgNr);
  if ((nameKommune.length > 0 || rfbAgent) && !input.confirmNotDuplicate) {
    return { kind: "possible_duplicate", nameKommune, rfbAgent: !!rfbAgent };
  }
  const possibleDuplicateOf = nameKommune.length > 0
    ? nameKommune[0]!.providerId
    : rfbAgent
    ? `rfb:${rfbAgent.agentId}`
    : null;

  // 8. Create the hidden row + the registration row, in one transaction.
  const db = getDb(VERTICAL);
  const producerType = selfRegisterProducerType(brreg.naeringskode1, input.producerType);
  try {
    const result = db.transaction(() => {
      const providerId = createProvider({
        org_nr: input.orgNr,
        navn: displayNavn,
        adresse: brreg.adresse ?? undefined,
        postnummer: brreg.postnummer ?? undefined,
        poststed: displayPoststed ?? undefined,
        kommune: displayKommune ?? undefined,
        kommunenummer: brreg.kommunenummer ?? undefined,
        organisasjonsform: brreg.orgForm ?? undefined,
        naeringskode: brreg.naeringskode1 ?? undefined,
        brreg_verified: 1,
        brreg_active: 1,
        source: SELF_REGISTERED_ORIGIN,
        confidence: "medium",
        verification_status: "needs_review",
      });
      db.prepare(
        `UPDATE experience_providers
            SET slug = @slug,
                catalog_hidden = 1,
                catalog_hidden_reason = @reason,
                origin = @origin,
                producer_type = @producer_type,
                possible_duplicate_of = @dup,
                booking_live = 0,
                brreg_checked_at = datetime('now'),
                updated_at = datetime('now')
          WHERE id = @id`,
      ).run({
        id: providerId,
        slug: providerSlugFor(displayNavn, providerId),
        reason: SELF_REGISTERED_PENDING_REVIEW_REASON,
        origin: SELF_REGISTERED_ORIGIN,
        producer_type: producerType,
        dup: possibleDuplicateOf,
      });
      const registrationId = insertRegistration(input, {
        status: "pending_review",
        providerId,
        brregStatus: "verified",
        duplicateSignals: {
          name_kommune: nameKommune.map((c) => c.providerId),
          rfb_agent: rfbAgent ? rfbAgent.agentId : null,
          confirmed_not_duplicate: input.confirmNotDuplicate,
        },
        possibleDuplicateOf,
      });
      return { providerId, registrationId };
    })();
    console.log(`[gardssalg-self-register] created hidden provider ${result.providerId} for ${input.orgNr} (registration ${result.registrationId})`);
    return { kind: "created", ...result };
  } catch (err: any) {
    // A concurrent submission for the same org.nr won the UNIQUE(org_nr) race.
    if (String(err?.code || "").startsWith("SQLITE_CONSTRAINT")) {
      const again = findOrgNrDuplicate(input.orgNr);
      if (again?.kind === "claimable") return { kind: "existing_claimable", providerId: again.providerId, slug: again.slug };
      if (again) return { kind: "existing_hidden", providerId: again.providerId };
    }
    throw err;
  }
}

// ═════════════════════════════════════════════════════════════════════════════
// Skive 2 — Spec D (e-mail code) + Spec E (draft mode)
// ═════════════════════════════════════════════════════════════════════════════
//
// D. After a "created" submission the route asks for a confirm link
//    (issueSelfRegisterConfirmToken) and e-mails it to the address the
//    submitter typed — the ONLY use of that address before approval
//    (dev-request 2026-08-06-aldri-gjett-epostadresse: never guessed, never
//    derived, never written to experience_providers.epost here). The token is
//    32 random bytes; only its SHA-256 is stored, with an expiry, and it can
//    be used once. The link opens a confirm page (GET changes nothing — mail
//    scanners open links); only the POST from that page confirms
//    (confirmSelfRegisterEmail). Confirming proves access to the mailbox, not
//    ownership, so the claim is assessed: until the 2026-10-30 assessment
//    module exists the result is ALWAYS 'yellow' and the registration stays
//    in Daniel's queue (claim_assessment, rule version below).
//
// E. The confirm also issues a draft-mode owner session: a gardssalg_claims
//    row (the same table, token shape and oa_owner_session cookie as
//    verifyClaimToken) with draft_mode=1 and used=0. used=0 keeps it out of
//    every "claimed / has an owner" query (all keyed on used=1), so no
//    «bekreftet av eier» badge, no claimed_at, no content_source='claim'.
//    verifyClaimToken and verifyGardssalgOwnerSessionToken refuse draft rows,
//    so the ordinary portal, its pause/resume (publish) and JSON routes stay
//    closed to it. Only verifySelfRegisterDraftSession below accepts it, and
//    only while the row is still hidden with reason
//    self_registered_pending_review. Edits go through the real
//    updateClaimedProviderProfile (CLAIM_EDITABLE_FIELDS), whose booking gate
//    (ownerBookingEnableBlock) refuses booking for the pending row.

/** How long the e-mailed confirm link is valid. */
export const SELF_REGISTER_CONFIRM_VALID_HOURS = 48;
/** How long the draft-mode session lasts (same as an ordinary claim session). */
export const SELF_REGISTER_DRAFT_SESSION_HOURS = 7 * 24;
/** The rule version recorded with every claim_assessment written here. */
export const SELF_REGISTER_ASSESSMENT_RULE_VERSION = "selvreg-s2-no-module-2026-11-12";
export const SELF_REGISTERED_CLAIM_EMAIL_SOURCE = "self_registered";

export function hashSelfRegisterToken(token: string): string {
  return crypto.createHash("sha256").update(token, "utf8").digest("hex");
}

export interface IssuedSelfRegisterConfirm {
  token: string;
  /** The submitter's own typed address — the code's only recipient. */
  to: string;
  providerName: string;
  expiresAt: string;
}

/**
 * Issue the e-mail code for one 'pending_review' registration whose provider
 * row is still hidden pending review. Replaces any earlier unused code of the
 * same registration. Returns null when the registration does not qualify.
 */
export function issueSelfRegisterConfirmToken(registrationId: string): IssuedSelfRegisterConfirm | null {
  const db = getDb(VERTICAL);
  const reg = db
    .prepare(
      `SELECT r.id, r.submitter_email, r.email_confirmed_at, p.navn
         FROM gardssalg_self_registrations r
         JOIN experience_providers p ON p.id = r.provider_id
        WHERE r.id = ? AND r.status = 'pending_review'
          AND p.catalog_hidden = 1 AND p.catalog_hidden_reason = ?`,
    )
    .get(registrationId, SELF_REGISTERED_PENDING_REVIEW_REASON) as
    | { id: string; submitter_email: string; email_confirmed_at: string | null; navn: string }
    | undefined;
  if (!reg || reg.email_confirmed_at) return null;
  const token = crypto.randomBytes(32).toString("hex");
  const now = new Date();
  const expiresAt = new Date(now.getTime() + SELF_REGISTER_CONFIRM_VALID_HOURS * 3600 * 1000).toISOString();
  db.prepare(
    `UPDATE gardssalg_self_registrations
        SET email_code_hash = @hash, email_code_expires_at = @expires, email_code_sent_at = @now, email_code_used_at = NULL
      WHERE id = @id`,
  ).run({ id: reg.id, hash: hashSelfRegisterToken(token), expires: expiresAt, now: now.toISOString() });
  return { token, to: reg.submitter_email, providerName: reg.navn, expiresAt };
}

export interface SelfRegisterClaimAssessment {
  result: "yellow";
  rule_version: string;
  assessed_at: string;
  reason: "assessment_module_missing";
  signals: Array<{ signal: string; value: unknown; source: string; at: string }>;
}

export type ConfirmSelfRegisterResult =
  | { ok: true; providerId: string; registrationId: string; sessionToken: string; assessment: SelfRegisterClaimAssessment }
  | { ok: false; error: "invalid" | "expired" | "used" };

/** Token shape: 64 lower-case hex characters (32 random bytes). */
function isTokenShape(token: unknown): token is string {
  return typeof token === "string" && /^[0-9a-f]{64}$/.test(token);
}

/**
 * The POST half of the confirm link. Single use: the code is marked used in
 * the same transaction that issues the draft session, guarded on
 * email_code_used_at IS NULL so two concurrent POSTs cannot both win.
 */
export function confirmSelfRegisterEmail(token: unknown, now: Date = new Date()): ConfirmSelfRegisterResult {
  if (!isTokenShape(token)) return { ok: false, error: "invalid" };
  const db = getDb(VERTICAL);
  const reg = db
    .prepare(
      `SELECT r.id, r.provider_id, r.submitter_email, r.email_code_expires_at, r.email_code_used_at, r.brreg_status,
              r.duplicate_signals, r.possible_duplicate_of, p.catalog_hidden, p.catalog_hidden_reason
         FROM gardssalg_self_registrations r
         LEFT JOIN experience_providers p ON p.id = r.provider_id
        WHERE r.email_code_hash = ?`,
    )
    .get(hashSelfRegisterToken(token)) as
    | {
        id: string;
        provider_id: string | null;
        submitter_email: string;
        email_code_expires_at: string | null;
        email_code_used_at: string | null;
        brreg_status: string;
        duplicate_signals: string | null;
        possible_duplicate_of: string | null;
        catalog_hidden: number | null;
        catalog_hidden_reason: string | null;
      }
    | undefined;
  if (!reg || !reg.provider_id) return { ok: false, error: "invalid" };
  if (reg.email_code_used_at) return { ok: false, error: "used" };
  const expiresMs = Date.parse(String(reg.email_code_expires_at || ""));
  if (!Number.isFinite(expiresMs) || expiresMs <= now.getTime()) return { ok: false, error: "expired" };
  // The row must still be the hidden, pending one (not approved, rejected or
  // re-hidden for another reason since the code was sent).
  if (Number(reg.catalog_hidden) !== 1 || reg.catalog_hidden_reason !== SELF_REGISTERED_PENDING_REVIEW_REASON) {
    return { ok: false, error: "invalid" };
  }

  const at = now.toISOString();
  const assessment: SelfRegisterClaimAssessment = {
    result: "yellow",
    rule_version: SELF_REGISTER_ASSESSMENT_RULE_VERSION,
    assessed_at: at,
    reason: "assessment_module_missing",
    signals: [
      { signal: "mailbox_access_proven", value: true, source: "self_register_email_code", at },
      { signal: "brreg_status", value: reg.brreg_status, source: "gardssalg_self_registrations", at },
      { signal: "possible_duplicate_of", value: reg.possible_duplicate_of, source: "gardssalg_self_registrations", at },
    ],
  };
  const sessionToken = crypto.randomBytes(32).toString("hex");
  const claimId = `gsc_${crypto.randomBytes(8).toString("hex")}`;
  const sessionExpires = new Date(now.getTime() + SELF_REGISTER_DRAFT_SESSION_HOURS * 3600 * 1000).toISOString();

  const won = db.transaction((): boolean => {
    const upd = db
      .prepare(
        `UPDATE gardssalg_self_registrations
            SET email_code_used_at = @at, email_confirmed_at = @at, claim_assessment = @assessment
          WHERE id = @id AND email_code_used_at IS NULL`,
      )
      .run({ id: reg.id, at, assessment: JSON.stringify(assessment) });
    if (upd.changes !== 1) return false;
    db.prepare(
      `INSERT INTO gardssalg_claims (id, provider_id, email, email_source, token, used, created_at, expires_at, is_test, draft_mode)
       VALUES (?, ?, ?, ?, ?, 0, ?, ?, 0, 1)`,
    ).run(claimId, reg.provider_id, reg.submitter_email, SELF_REGISTERED_CLAIM_EMAIL_SOURCE, sessionToken, at, sessionExpires);
    return true;
  })();
  if (!won) return { ok: false, error: "used" };
  console.log(`[gardssalg-self-register] e-mail confirmed for registration ${reg.id}; draft session issued for ${reg.provider_id} (assessment yellow → manual review)`);
  return { ok: true, providerId: reg.provider_id, registrationId: reg.id, sessionToken, assessment };
}

export interface SelfRegisterDraftSession {
  valid: boolean;
  providerId?: string;
}

/**
 * A draft-mode session: a gardssalg_claims row with draft_mode=1, used=0,
 * not revoked, not expired, whose provider row is still hidden pending
 * review. Anything else (an ordinary owner token included) is not a draft
 * session.
 */
export function verifySelfRegisterDraftSession(token: string | undefined | null, now: Date = new Date()): SelfRegisterDraftSession {
  if (!isTokenShape(token)) return { valid: false };
  const db = getDb(VERTICAL);
  const row = db
    .prepare(
      `SELECT c.provider_id, c.expires_at
         FROM gardssalg_claims c
         JOIN experience_providers p ON p.id = c.provider_id
        WHERE c.token = ? AND c.draft_mode = 1 AND c.used = 0 AND c.revoked_at IS NULL
          AND p.catalog_hidden = 1 AND p.catalog_hidden_reason = ?`,
    )
    .get(token, SELF_REGISTERED_PENDING_REVIEW_REASON) as { provider_id: string; expires_at: string } | undefined;
  if (!row) return { valid: false };
  const exp = Date.parse(row.expires_at);
  if (!Number.isFinite(exp) || exp <= now.getTime()) return { valid: false };
  return { valid: true, providerId: row.provider_id };
}

export interface SelfRegisterDraftProfile {
  id: string;
  navn: string;
  kommune: string | null;
  about_text: string | null;
  visit_text: string | null;
  opening_hours_text: string | null;
  products: string | null;
  hjemmeside: string | null;
  booking_live: number | null;
  epost: string | null;
  booking_admin_brake_at: string | null;
  booking_admin_brake_note: string | null;
  catalog_hidden_reason: string | null;
  /** Skive 5: the stored (Brreg) address and what the ENK rule reads. */
  adresse: string | null;
  postnummer: string | null;
  poststed: string | null;
  organisasjonsform: string | null;
  origin: string | null;
  visit_address_confirmed_at: string | null;
}

export function getSelfRegisterDraftProfile(providerId: string): SelfRegisterDraftProfile | null {
  const db = getDb(VERTICAL);
  const row = db
    .prepare(
      `SELECT id, navn, kommune, about_text, visit_text, opening_hours_text, products, hjemmeside, booking_live,
              epost, booking_admin_brake_at, booking_admin_brake_note, catalog_hidden_reason,
              adresse, postnummer, poststed, organisasjonsform, origin, visit_address_confirmed_at
         FROM experience_providers WHERE id = ?`,
    )
    .get(providerId) as SelfRegisterDraftProfile | undefined;
  return row ?? null;
}

// ═════════════════════════════════════════════════════════════════════════════
// Skive 3 — Spec F (admin review queue: list, approve, reject)
// ═════════════════════════════════════════════════════════════════════════════
//
// GET  /api/opplevelser/admin/gardssalg-self-registered-review-queue
// POST …/gardssalg-self-registered-review-queue-approve  { providerId }
// POST …/gardssalg-self-registered-review-queue-reject   { providerId, note? }
// (routes/opplevelser.ts, X-Admin-Key, behind GARDSSALG_SELF_REGISTER_ENABLED;
// shaped like RFB's /admin/agents/claim-review-queue + -approve/-reject).
//
// Approve (only a row still hidden with self_registered_pending_review):
//   - catalog_hidden=0, catalog_hidden_reason cleared (the row is public);
//   - the registration's e-mail must be confirmed (email_confirmed_at set),
//     else 409 email_not_confirmed and nothing changes (skive 4, S4.1);
//   - experience_providers.epost is never written: the form promises the
//     typed address is not shown on the profile (skive 4, S4.3). It is used
//     only for the owner claim row and the login-link mail; epostSet in the
//     result is always false;
//   - the owner locks the draft session set (field_provenance.owner_locks)
//     are kept: they are the owner's own edits;
//   - the draft claim (mailbox proven by the e-mail code) becomes
//     ownership through gardssalg-claim's own writes
//     (promoteSelfRegisteredDraftClaim: a NEW owner row used=1,
//     content_source='claim', claimed_at); every draft row for the provider
//     is revoked, so no token that lived in the oa_selfreg_draft cookie is a
//     session afterwards (skive 4, S4.2);
//   - a fresh ordinary login link (issueSelfRegisteredOwnerLoginLink) is
//     mailed to the owner, the mail is filed in the CRM, and IndexNow is
//     pinged for /kategori/gardssalg/produsent/<slug>.
// Reject (same precondition): the row stays hidden with
//   catalog_hidden_reason='self_registered_rejected', every draft session for
//   it is revoked, the draft's owner locks are cleared (an admin lock is
//   kept), and the submitter gets a short mail (CRM-filed). The draft text
//   stays on the hidden row.
// Both are one transaction guarded on the pending reason, so a second call
// (or two concurrent ones) answers 409 and changes nothing.

export { SELF_REGISTERED_REJECTED_REASON };

/** The draft session's own cookie (review N3 of lokal#1534): never the real
 *  owner's oa_owner_session, scoped to the self-registration path so the
 *  ordinary owner routes never see it. */
export const SELF_REGISTER_DRAFT_COOKIE = "oa_selfreg_draft";
export const SELF_REGISTER_DRAFT_COOKIE_PATH = "/for-tilbydere/registrer";

const OPPLEVAGENT_PUBLIC_BASE_URL = "https://opplevagent.no";
const OPPLEVAGENT_INDEXNOW_HOST = "opplevagent.no";

function opplevagentBaseUrl(): string {
  return (process.env.OPPLEVAGENT_BASE_URL || OPPLEVAGENT_PUBLIC_BASE_URL).replace(/\/$/, "");
}

export function selfRegisteredProducerPath(slug: string): string {
  return `/kategori/gardssalg/produsent/${encodeURIComponent(slug)}`;
}

/** Side-effect seam for skive 3 (tests replace it; production = the real
 *  IndexNow helper). */
export interface SelfRegisterReviewDeps {
  pingIndexNow(urls: string[], host: string): void;
  /** crmService.ingestThread (the CRM lives on the main database). */
  crmIngestThread(input: import("./crm-service").IngestThreadInput, primaryEmail: string, vertical: "experiences"): unknown;
  /** Removes the cold-outreach row the CRM trigger may write for a message id. */
  clearColdOutreachRow(messageId: string): void;
}

let reviewDepsOverride: Partial<SelfRegisterReviewDeps> | null = null;

/** Test-only: replace the review side effects; null restores the defaults. */
export function __setSelfRegisterReviewDepsForTesting(d: Partial<SelfRegisterReviewDeps> | null): void {
  reviewDepsOverride = d;
}

function reviewDeps(): SelfRegisterReviewDeps {
  const defaults: SelfRegisterReviewDeps = {
    pingIndexNow: (urls, host) =>
      (require("./indexnow-service") as typeof import("./indexnow-service")).pingIndexNow(urls, host),
    crmIngestThread: (input, primaryEmail, vertical) =>
      (require("./crm-service") as typeof import("./crm-service")).crmService.ingestThread(input, primaryEmail, vertical),
    clearColdOutreachRow: (messageId) => {
      getRfbDb()
        .prepare("DELETE FROM outreach_sent_log WHERE message_id = ? AND notes LIKE 'auto:cold_outreach%'")
        .run(messageId);
    },
  };
  return { ...defaults, ...(reviewDepsOverride ?? {}) };
}

// ── Queue ────────────────────────────────────────────────────────────────────

export const SELF_REGISTER_QUEUE_STATUSES = ["pending_review", "exists_hidden", "brreg_unavailable"] as const;
export const SELF_REGISTER_QUEUE_LIST_MAX = 200;

export type SelfRegisterEmailLinkState = "not_sent" | "pending" | "expired" | "confirmed";

export function selfRegisterEmailLinkState(
  r: { email_code_sent_at: string | null; email_code_expires_at: string | null; email_confirmed_at: string | null },
  now: Date = new Date(),
): SelfRegisterEmailLinkState {
  if (r.email_confirmed_at) return "confirmed";
  if (!r.email_code_sent_at) return "not_sent";
  const exp = Date.parse(String(r.email_code_expires_at || ""));
  if (!Number.isFinite(exp) || exp <= now.getTime()) return "expired";
  return "pending";
}

function parseJsonOrNull(raw: string | null | undefined): unknown {
  if (!raw) return null;
  try { return JSON.parse(raw); } catch { return null; }
}

function wholeDaysSince(ts: string | null | undefined, nowMs: number): number | null {
  if (typeof ts !== "string" || !ts.trim()) return null;
  let s = ts.trim();
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(s)) s = s.replace(" ", "T") + "Z";
  const t = Date.parse(s);
  if (!Number.isFinite(t)) return null;
  return Math.max(0, Math.floor((nowMs - t) / 86_400_000));
}

/** Hours since `ts`, floored, ≥0 (same parsing as wholeDaysSince: a bare
 *  `YYYY-MM-DD HH:MM:SS` is UTC). null when unreadable. dev-request
 *  2026-11-12-opplevagent-o6-tilfang-og-selvregistrering, O6-2. */
export function wholeHoursSince(ts: string | null | undefined, now: Date = new Date()): number | null {
  if (typeof ts !== "string" || !ts.trim()) return null;
  let s = ts.trim();
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(s)) s = s.replace(" ", "T") + "Z";
  const t = Date.parse(s);
  if (!Number.isFinite(t)) return null;
  return Math.max(0, Math.floor((now.getTime() - t) / 3_600_000));
}

/** A queue row older than this many business days is `stale` (O6-2: the
 *  daily customer-service report raises a finding for it). */
export const SELF_REGISTER_QUEUE_STALE_BUSINESS_DAYS = 2;

/** Weekdays (Mon–Fri) strictly after the UTC date of `createdAt` (its first
 *  10 chars, YYYY-MM-DD) up to and including the UTC date of `now`. Holidays
 *  are not subtracted. null when the date part is unreadable. Mirrors the
 *  customer-service routine's Python `virkedager` exactly (O6-2). */
export function businessDaysSince(createdAt: string | null | undefined, now: Date = new Date()): number | null {
  if (createdAt === null || createdAt === undefined) return null;
  const head = String(createdAt).trim().slice(0, 10);
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(head);
  if (!m) return null;
  const y = Number(m[1]), mo = Number(m[2]), d = Number(m[3]);
  const back = new Date(0);
  back.setUTCFullYear(y, mo - 1, d); // not Date.UTC: that maps years 0–99 to 19xx
  const d0 = back.getTime();
  if (back.getUTCFullYear() !== y || back.getUTCMonth() !== mo - 1 || back.getUTCDate() !== d) return null;
  const nowMs = now.getTime();
  if (!Number.isFinite(nowMs)) return null;
  const today = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  const days = Math.round((today - d0) / 86_400_000);
  if (days <= 0) return 0;
  const fullWeeks = Math.floor(days / 7);
  let count = fullWeeks * 5;
  const startDow = back.getUTCDay();
  for (let i = fullWeeks * 7 + 1; i <= days; i++) {
    const dow = (startDow + i) % 7;
    if (dow !== 0 && dow !== 6) count++;
  }
  return count;
}

/** true when the row has waited more than SELF_REGISTER_QUEUE_STALE_BUSINESS_DAYS business days. */
export function isSelfRegisterQueueRowStale(ageBusinessDays: number | null): boolean {
  return ageBusinessDays !== null && ageBusinessDays > SELF_REGISTER_QUEUE_STALE_BUSINESS_DAYS;
}

export interface SelfRegisterQueueEntry {
  registration_id: string;
  status: string;
  /** true = approve/reject act on provider_id (the row is hidden pending review). */
  actionable: boolean;
  provider_id: string | null;
  provider_name: string | null;
  provider_slug: string | null;
  catalog_hidden_reason: string | null;
  org_nr: string;
  submitted_name: string;
  submitted_place: string | null;
  submitted_producer_type: string | null;
  submitted_website: string | null;
  description: string | null;
  brreg: { status: string; checked_at: string | null };
  duplicate_signals: unknown;
  possible_duplicate_of: string | null;
  submitter: { name: string; email: string; phone: string | null };
  assessment: unknown;
  email_link: {
    state: SelfRegisterEmailLinkState;
    sent_at: string | null;
    expires_at: string | null;
    used_at: string | null;
    confirmed_at: string | null;
  };
  draft_session_active: boolean;
  /** Skive 5: true = a self-registered ENK whose owner has not confirmed the
   *  visiting address; street address, postnummer and map point are not
   *  shown publicly (gardssalg-enk-address.ts). false without a provider row. */
  address_hidden: boolean;
  created_at: string;
  age_days: number | null;
  /** O6-2: whole hours since created_at (null when unreadable). */
  age_hours: number | null;
  /** O6-2: weekdays after the created_at UTC date up to today (null when unreadable). */
  age_business_days: number | null;
  /** O6-2: age_business_days > SELF_REGISTER_QUEUE_STALE_BUSINESS_DAYS. */
  stale: boolean;
}

/** The O6-2 age fields of one queue row. */
export function selfRegisterQueueAge(createdAt: string | null | undefined, now: Date = new Date()): { age_hours: number | null; age_business_days: number | null; stale: boolean } {
  const age_business_days = businessDaysSince(createdAt, now);
  return { age_hours: wholeHoursSince(createdAt, now), age_business_days, stale: isSelfRegisterQueueRowStale(age_business_days) };
}

/** Oldest first (created_at, then id). `total` counts every open entry;
 *  at most SELF_REGISTER_QUEUE_LIST_MAX are returned. Read-only. */
export function listSelfRegisterReviewQueue(now: Date = new Date()): { total: number; entries: SelfRegisterQueueEntry[] } {
  const db = getDb(VERTICAL);
  const placeholders = SELF_REGISTER_QUEUE_STATUSES.map(() => "?").join(", ");
  const total = (db
    .prepare(`SELECT COUNT(*) AS n FROM gardssalg_self_registrations WHERE status IN (${placeholders})`)
    .get(...SELF_REGISTER_QUEUE_STATUSES) as { n: number }).n;
  const rows = db
    .prepare(
      `SELECT r.id, r.status, r.provider_id, r.org_nr, r.submitted_name, r.submitted_place, r.submitted_producer_type,
              r.submitted_website, r.description, r.submitter_name, r.submitter_email, r.submitter_phone,
              r.brreg_status, r.brreg_checked_at, r.duplicate_signals, r.possible_duplicate_of, r.claim_assessment,
              r.email_code_sent_at, r.email_code_expires_at, r.email_code_used_at, r.email_confirmed_at, r.created_at,
              p.navn AS provider_name, p.slug AS provider_slug, p.catalog_hidden, p.catalog_hidden_reason,
              p.id AS provider_row_id, p.origin AS provider_origin, p.organisasjonsform AS provider_organisasjonsform,
              p.visit_address_confirmed_at AS provider_visit_address_confirmed_at,
              (SELECT COUNT(*) FROM gardssalg_claims c
                WHERE c.provider_id = r.provider_id AND c.draft_mode = 1 AND c.used = 0 AND c.revoked_at IS NULL
                  AND c.expires_at > ?) AS draft_sessions
         FROM gardssalg_self_registrations r
         LEFT JOIN experience_providers p ON p.id = r.provider_id
        WHERE r.status IN (${placeholders})
        ORDER BY r.created_at ASC, r.id ASC
        LIMIT ?`,
    )
    .all(now.toISOString(), ...SELF_REGISTER_QUEUE_STATUSES, SELF_REGISTER_QUEUE_LIST_MAX) as Array<Record<string, any>>;
  const nowMs = now.getTime();
  const entries: SelfRegisterQueueEntry[] = rows.map((r) => ({
    registration_id: r.id,
    status: r.status,
    actionable:
      r.status === "pending_review" &&
      !!r.provider_id &&
      Number(r.catalog_hidden) === 1 &&
      r.catalog_hidden_reason === SELF_REGISTERED_PENDING_REVIEW_REASON,
    provider_id: r.provider_id ?? null,
    provider_name: r.provider_name ?? null,
    provider_slug: r.provider_slug ?? null,
    catalog_hidden_reason: r.catalog_hidden_reason ?? null,
    org_nr: r.org_nr,
    submitted_name: r.submitted_name,
    submitted_place: r.submitted_place ?? null,
    submitted_producer_type: r.submitted_producer_type ?? null,
    submitted_website: r.submitted_website ?? null,
    description: r.description ?? null,
    brreg: { status: r.brreg_status, checked_at: r.brreg_checked_at ?? null },
    duplicate_signals: parseJsonOrNull(r.duplicate_signals),
    possible_duplicate_of: r.possible_duplicate_of ?? null,
    submitter: { name: r.submitter_name, email: r.submitter_email, phone: r.submitter_phone ?? null },
    assessment: parseJsonOrNull(r.claim_assessment),
    email_link: {
      state: selfRegisterEmailLinkState(r as any, now),
      sent_at: r.email_code_sent_at ?? null,
      expires_at: r.email_code_expires_at ?? null,
      used_at: r.email_code_used_at ?? null,
      confirmed_at: r.email_confirmed_at ?? null,
    },
    draft_session_active: Number(r.draft_sessions) > 0,
    address_hidden: !!r.provider_row_id && gardssalgEnkAddressHidden({
      origin: r.provider_origin,
      organisasjonsform: r.provider_organisasjonsform,
      visit_address_confirmed_at: r.provider_visit_address_confirmed_at,
    }),
    created_at: r.created_at,
    age_days: wholeDaysSince(r.created_at, nowMs),
    ...selfRegisterQueueAge(r.created_at, now),
  }));
  return { total, entries };
}

// ── Approve / reject ─────────────────────────────────────────────────────────

export type SelfRegisterReviewError =
  | "provider_not_found"
  | "not_pending_review"
  | "already_approved"
  | "already_rejected"
  | "registration_not_found"
  | "email_not_confirmed";

interface ReviewProviderRow {
  id: string;
  navn: string;
  slug: string | null;
  epost: string | null;
  catalog_hidden: number | null;
  catalog_hidden_reason: string | null;
  field_provenance: string | null;
}

interface ReviewRegistrationRow {
  id: string;
  submitter_email: string;
  submitter_name: string;
  email_confirmed_at: string | null;
}

class ReviewConflict extends Error {
  constructor(readonly code: SelfRegisterReviewError) {
    super(code);
  }
}

function loadForReview(
  providerId: string,
): { ok: true; provider: ReviewProviderRow; registration: ReviewRegistrationRow } | { ok: false; error: SelfRegisterReviewError } {
  const db = getDb(VERTICAL);
  const provider = db
    .prepare(
      `SELECT id, navn, slug, epost, catalog_hidden, catalog_hidden_reason, field_provenance
         FROM experience_providers WHERE id = ?`,
    )
    .get(providerId) as ReviewProviderRow | undefined;
  if (!provider) return { ok: false, error: "provider_not_found" };
  if (Number(provider.catalog_hidden) !== 1 || provider.catalog_hidden_reason !== SELF_REGISTERED_PENDING_REVIEW_REASON) {
    const decided = db
      .prepare(
        `SELECT status FROM gardssalg_self_registrations
          WHERE provider_id = ? AND status IN ('approved', 'rejected')
          ORDER BY reviewed_at DESC LIMIT 1`,
      )
      .get(providerId) as { status: string } | undefined;
    if (decided?.status === "approved") return { ok: false, error: "already_approved" };
    if (decided?.status === "rejected") return { ok: false, error: "already_rejected" };
    return { ok: false, error: "not_pending_review" };
  }
  const registration = db
    .prepare(
      `SELECT id, submitter_email, submitter_name, email_confirmed_at FROM gardssalg_self_registrations
        WHERE provider_id = ? AND status = 'pending_review'
        ORDER BY created_at DESC LIMIT 1`,
    )
    .get(providerId) as ReviewRegistrationRow | undefined;
  if (!registration) return { ok: false, error: "registration_not_found" };
  return { ok: true, provider, registration };
}

function isEmailConfirmed(registration: ReviewRegistrationRow): boolean {
  return !!(registration.email_confirmed_at && String(registration.email_confirmed_at).trim());
}

function parseProvenance(raw: string | null | undefined): Record<string, unknown> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function insertReviewAudit(providerId: string, field: string, oldValue: string | null, newValue: string | null): void {
  getDb(VERTICAL)
    .prepare(
      `INSERT INTO gardssalg_content_audit (id, provider_id, field_name, old_value, new_value, source_url, batch_id, changed_by, changed_at)
       VALUES (?, ?, ?, ?, ?, NULL, 'self-register-review', 'admin', datetime('now'))`,
    )
    .run(randomUUID(), providerId, field, oldValue, newValue);
}

export interface ApprovedSelfRegistration {
  providerId: string;
  registrationId: string;
  providerName: string;
  slug: string | null;
  /** The submitter's typed address: the login link's recipient. */
  email: string;
  /** Kept for the response shape; always false since skive 4 (S4.3): the
   *  approval never writes experience_providers.epost. */
  epostSet: false;
  /** Whether a draft claim (mailbox proven) became an owner claim now. */
  ownerClaimPromoted: boolean;
  /** The fresh login link's token (mailed only; never in an HTTP response). */
  loginToken: string | null;
  loginClaimId: string | null;
}

export function approveSelfRegistration(
  providerId: string,
): { ok: true; approved: ApprovedSelfRegistration } | { ok: false; error: SelfRegisterReviewError } {
  const loaded = loadForReview(providerId);
  if (!loaded.ok) return loaded;
  const { provider, registration } = loaded;
  // S4.1: only a confirmed mailbox may be approved; nothing is written.
  if (!isEmailConfirmed(registration)) return { ok: false, error: "email_not_confirmed" };
  const db = getDb(VERTICAL);
  // gardssalg-claim is required here (not at module load) to keep this
  // module's import graph as it was for skive 1/2.
  const claimSvc = require("./gardssalg-claim") as typeof import("./gardssalg-claim");
  const email = String(registration.submitter_email || "").trim().toLowerCase();
  const at = new Date().toISOString();
  try {
    const approved = db.transaction((): ApprovedSelfRegistration => {
      // The guard below is what makes a second (or concurrent) approve a
      // 409 that changes nothing. epost and field_provenance are not touched
      // (S4.3); owner_locks stay exactly as the draft session stamped them.
      const upd = db
        .prepare(
          `UPDATE experience_providers
              SET catalog_hidden = 0,
                  catalog_hidden_reason = NULL,
                  updated_at = datetime('now')
            WHERE id = @id AND catalog_hidden = 1 AND catalog_hidden_reason = @pending`,
        )
        .run({ id: providerId, pending: SELF_REGISTERED_PENDING_REVIEW_REASON });
      if (upd.changes !== 1) throw new ReviewConflict("not_pending_review");
      insertReviewAudit(providerId, "catalog_hidden_reason", SELF_REGISTERED_PENDING_REVIEW_REASON, null);

      // The draft claim (newest live draft row) gives ownership on a new
      // owner row; then every draft row for the provider is revoked (S4.2).
      const drafts = db
        .prepare(
          `SELECT id FROM gardssalg_claims
            WHERE provider_id = ? AND draft_mode = 1 AND used = 0 AND revoked_at IS NULL
            ORDER BY created_at DESC, id DESC`,
        )
        .all(providerId) as Array<{ id: string }>;
      let ownerClaimPromoted = false;
      if (drafts.length > 0) {
        ownerClaimPromoted = claimSvc.promoteSelfRegisteredDraftClaim(drafts[0]!.id);
      }
      db.prepare(
        `UPDATE gardssalg_claims SET revoked_at = datetime('now')
          WHERE provider_id = ? AND draft_mode = 1 AND revoked_at IS NULL`,
      ).run(providerId);
      const login = isSingleEmailAddress(email) ? claimSvc.issueSelfRegisteredOwnerLoginLink(providerId, email) : null;

      db.prepare(
        `UPDATE gardssalg_self_registrations SET status = 'approved', reviewed_at = ? WHERE id = ?`,
      ).run(at, registration.id);
      return {
        providerId,
        registrationId: registration.id,
        providerName: provider.navn,
        slug: provider.slug,
        email,
        epostSet: false,
        ownerClaimPromoted,
        loginToken: login?.token ?? null,
        loginClaimId: login?.claimId ?? null,
      };
    })();
    console.log(`[gardssalg-self-register] registration ${approved.registrationId} approved; provider ${providerId} is public (owner claim promoted: ${approved.ownerClaimPromoted})`);
    return { ok: true, approved };
  } catch (err) {
    if (err instanceof ReviewConflict) return { ok: false, error: err.code };
    throw err;
  }
}

export interface RejectedSelfRegistration {
  providerId: string;
  registrationId: string;
  providerName: string;
  email: string;
  revokedSessions: number;
  clearedOwnerLocks: string[];
}

export const SELF_REGISTER_REVIEW_NOTE_MAX = 1000;

export function rejectSelfRegistration(
  providerId: string,
  note?: string,
): { ok: true; rejected: RejectedSelfRegistration } | { ok: false; error: SelfRegisterReviewError } {
  const loaded = loadForReview(providerId);
  if (!loaded.ok) return loaded;
  const { provider, registration } = loaded;
  const db = getDb(VERTICAL);
  const at = new Date().toISOString();
  try {
    const rejected = db.transaction((): RejectedSelfRegistration => {
      const current = db
        .prepare(`SELECT field_provenance FROM experience_providers WHERE id = ?`)
        .get(providerId) as { field_provenance: string | null } | undefined;
      const provenance = parseProvenance(current?.field_provenance);
      // The draft session's owner locks go; an Opplevagent support lock
      // (locked_by:"admin") stays.
      const clearedOwnerLocks: string[] = [];
      const locks = provenance.owner_locks;
      if (locks && typeof locks === "object" && !Array.isArray(locks)) {
        const kept: Record<string, unknown> = {};
        for (const [field, v] of Object.entries(locks as Record<string, unknown>)) {
          if (v && typeof v === "object" && (v as Record<string, unknown>).locked_by === "admin") kept[field] = v;
          else clearedOwnerLocks.push(field);
        }
        if (Object.keys(kept).length > 0) provenance.owner_locks = kept;
        else delete provenance.owner_locks;
      }
      const upd = db
        .prepare(
          `UPDATE experience_providers
              SET catalog_hidden = 1,
                  catalog_hidden_reason = @rejected,
                  booking_live = 0,
                  field_provenance = @fp,
                  updated_at = datetime('now')
            WHERE id = @id AND catalog_hidden = 1 AND catalog_hidden_reason = @pending`,
        )
        .run({
          id: providerId,
          rejected: SELF_REGISTERED_REJECTED_REASON,
          fp: Object.keys(provenance).length > 0 ? JSON.stringify(provenance) : current?.field_provenance ?? null,
          pending: SELF_REGISTERED_PENDING_REVIEW_REASON,
        });
      if (upd.changes !== 1) throw new ReviewConflict("not_pending_review");
      insertReviewAudit(providerId, "catalog_hidden_reason", SELF_REGISTERED_PENDING_REVIEW_REASON, SELF_REGISTERED_REJECTED_REASON);
      if (clearedOwnerLocks.length > 0) insertReviewAudit(providerId, "owner_locks", clearedOwnerLocks.join(","), null);
      const revoked = db
        .prepare(
          `UPDATE gardssalg_claims SET revoked_at = datetime('now')
            WHERE provider_id = ? AND draft_mode = 1 AND revoked_at IS NULL`,
        )
        .run(providerId);
      db.prepare(
        `UPDATE gardssalg_self_registrations SET status = 'rejected', reviewed_at = ?, review_note = ? WHERE id = ?`,
      ).run(at, note ? note.slice(0, SELF_REGISTER_REVIEW_NOTE_MAX) : null, registration.id);
      return {
        providerId,
        registrationId: registration.id,
        providerName: provider.navn,
        email: String(registration.submitter_email || "").trim().toLowerCase(),
        revokedSessions: revoked.changes,
        clearedOwnerLocks,
      };
    })();
    console.log(`[gardssalg-self-register] registration ${rejected.registrationId} rejected; provider ${providerId} stays hidden (${rejected.revokedSessions} draft session(s) revoked)`);
    return { ok: true, rejected };
  } catch (err) {
    if (err instanceof ReviewConflict) return { ok: false, error: err.code };
    throw err;
  }
}

// ── Mails after the decision (never undo it) ─────────────────────────────────

/** Placeholder the CRM copy carries instead of the login link. */
export const SELF_REGISTER_LOGIN_LINK_PLACEHOLDER = "[innloggingslenke]";

export function selfRegisterCrmThreadId(registrationId: string): string {
  return `gardssalg-selfreg-${registrationId}`;
}

/**
 * Files one sent self-registration decision mail in the CRM, the way the
 * other Opplevagent producer mails are filed (crmService.ingestThread on the
 * 'experiences' vertical, as the outreach send does). The copy never holds
 * the login link. Fail-open: returns false and logs on any error.
 */
export function recordSelfRegisterDecisionMail(input: {
  kind: "approved" | "rejected";
  registrationId: string;
  providerId: string;
  email: string;
  rendered: { subject: string; htmlContent: string; textContent: string };
  sendResult: { success: boolean; messageId?: string } | null | undefined;
}): boolean {
  if (input.sendResult?.success !== true) return false;
  try {
    const d = reviewDeps();
    const { CRM_SENDER_ADDRESS } = require("./crm-platform-identity") as typeof import("./crm-platform-identity");
    const smtpId = input.sendResult.messageId && input.sendResult.messageId !== "DRY_RUN" ? input.sendResult.messageId : null;
    const messageId = smtpId ?? `selfreg-${input.kind}-${input.registrationId}`;
    d.crmIngestThread(
      {
        threadId: selfRegisterCrmThreadId(input.registrationId),
        subject: input.rendered.subject,
        category: "system",
        messages: [
          {
            messageId,
            direction: "out",
            fromEmail: CRM_SENDER_ADDRESS,
            toEmails: [input.email],
            subject: input.rendered.subject,
            bodyText: input.rendered.textContent.trim(),
            bodyHtml: input.rendered.htmlContent.trim(),
            sentAt: new Date().toISOString(),
            rawMetadata: {
              source: "gardssalg-self-register",
              kind: input.kind,
              registration_id: input.registrationId,
              provider_id: input.providerId,
              smtp_message_id: smtpId,
            },
          },
        ],
      },
      input.email,
      "experiences",
    );
    // A transactional mail the producer asked for, not a cold-outreach touch
    // (same clean-up as claim-crm-tracking.ts).
    try { d.clearColdOutreachRow(messageId); } catch { /* no outreach log: nothing to clean */ }
    return true;
  } catch (err) {
    console.error(
      `[gardssalg-self-register] CRM copy of the ${input.kind} mail for registration ${input.registrationId} not recorded:`,
      err instanceof Error ? err.message : String(err),
    );
    return false;
  }
}

/** After an approval: IndexNow ping, the owner mail with the login link,
 *  its CRM copy. Never throws. */
export async function finishSelfRegisterApproval(
  a: ApprovedSelfRegistration,
): Promise<{ loginLinkSent: boolean; crmRecorded: boolean; indexNowPinged: boolean }> {
  const base = opplevagentBaseUrl();
  let indexNowPinged = false;
  if (a.slug) {
    try {
      reviewDeps().pingIndexNow([`${OPPLEVAGENT_PUBLIC_BASE_URL}${selfRegisteredProducerPath(a.slug)}`], OPPLEVAGENT_INDEXNOW_HOST);
      indexNowPinged = true;
    } catch (err) {
      console.warn("[gardssalg-self-register] IndexNow ping failed:", err instanceof Error ? err.message : err);
    }
  }
  if (!a.loginToken) return { loginLinkSent: false, crmRecorded: false, indexNowPinged };
  const { emailService, buildGardssalgSelfRegisterApprovedEmail } = require("./email-service") as typeof import("./email-service");
  const profileUrl = a.slug ? `${base}${selfRegisteredProducerPath(a.slug)}` : base;
  const loginUrl = `${base}/kategori/gardssalg/eier/magic-link-verify?token=${a.loginToken}`;
  let sendResult: { success: boolean; messageId?: string } | null = null;
  try {
    sendResult = await emailService.sendGardssalgSelfRegisterApproved({ to: a.email, providerName: a.providerName, loginUrl, profileUrl });
  } catch (err) {
    console.error("[gardssalg-self-register] approved mail error:", err instanceof Error ? err.message : err);
  }
  const loginLinkSent = sendResult?.success === true && sendResult.messageId !== "DRY_RUN";
  if (!loginLinkSent) console.error(`[gardssalg-self-register] approved mail for registration ${a.registrationId} was not sent`);
  const crmRecorded = recordSelfRegisterDecisionMail({
    kind: "approved",
    registrationId: a.registrationId,
    providerId: a.providerId,
    email: a.email,
    rendered: buildGardssalgSelfRegisterApprovedEmail(a.providerName, SELF_REGISTER_LOGIN_LINK_PLACEHOLDER, profileUrl),
    sendResult,
  });
  return { loginLinkSent, crmRecorded, indexNowPinged };
}

/** After a rejection: the short mail to the submitter and its CRM copy.
 *  Never throws. */
export async function finishSelfRegisterRejection(r: RejectedSelfRegistration): Promise<{ mailSent: boolean; crmRecorded: boolean }> {
  if (!isSingleEmailAddress(r.email)) return { mailSent: false, crmRecorded: false };
  const { emailService, buildGardssalgSelfRegisterRejectedEmail } = require("./email-service") as typeof import("./email-service");
  let sendResult: { success: boolean; messageId?: string } | null = null;
  try {
    sendResult = await emailService.sendGardssalgSelfRegisterRejected({ to: r.email, providerName: r.providerName });
  } catch (err) {
    console.error("[gardssalg-self-register] rejected mail error:", err instanceof Error ? err.message : err);
  }
  const mailSent = sendResult?.success === true && sendResult.messageId !== "DRY_RUN";
  const crmRecorded = recordSelfRegisterDecisionMail({
    kind: "rejected",
    registrationId: r.registrationId,
    providerId: r.providerId,
    email: r.email,
    rendered: buildGardssalgSelfRegisterRejectedEmail(r.providerName),
    sendResult,
  });
  return { mailSent, crmRecorded };
}

// ── Admin notice on a confirmed e-mail ───────────────────────────────────────

/**
 * Tells the admin, once, that a self-registration confirmed its e-mail and
 * waits in the queue — through the same channel the RFB owner-claim flow
 * uses (emailService → ADMIN_NOTIFICATION_EMAIL). Fired at the confirm step,
 * as RFB's sendAdminClaimNotification fires when the claimant proves the
 * code, not at the bare form submission (an unconfirmed submission can be
 * anyone typing anything). admin_notified_at is claimed first, so a repeat
 * call sends nothing. Never throws; returns whether a notice was started.
 */
export function notifyAdminSelfRegisterConfirmed(registrationId: string): boolean {
  try {
    const db = getDb(VERTICAL);
    const claimed = db
      .prepare(
        `UPDATE gardssalg_self_registrations SET admin_notified_at = ?
          WHERE id = ? AND admin_notified_at IS NULL AND email_confirmed_at IS NOT NULL`,
      )
      .run(new Date().toISOString(), registrationId);
    if (claimed.changes !== 1) return false;
    const r = db
      .prepare(
        `SELECT r.provider_id, r.org_nr, r.submitter_name, r.submitter_email, r.brreg_status, r.possible_duplicate_of,
                r.claim_assessment, p.navn
           FROM gardssalg_self_registrations r
           LEFT JOIN experience_providers p ON p.id = r.provider_id
          WHERE r.id = ?`,
      )
      .get(registrationId) as Record<string, any> | undefined;
    if (!r) return false;
    const assessment = parseJsonOrNull(r.claim_assessment) as { result?: unknown } | null;
    const { emailService } = require("./email-service") as typeof import("./email-service");
    Promise.resolve()
      .then(() => emailService.sendAdminGardssalgSelfRegisterNotification({
        providerName: String(r.navn || r.org_nr),
        providerId: String(r.provider_id || ""),
        orgNr: String(r.org_nr),
        submitterName: String(r.submitter_name),
        submitterEmail: String(r.submitter_email),
        brregStatus: String(r.brreg_status),
        possibleDuplicateOf: r.possible_duplicate_of ?? null,
        assessmentResult: assessment && typeof assessment.result === "string" ? assessment.result : null,
      }))
      .then((res) => {
        if (!res.success) console.error(`[gardssalg-self-register] admin notice for registration ${registrationId} failed`);
      })
      .catch((e) => console.error("[gardssalg-self-register] admin notice error:", e instanceof Error ? e.message : e));
    return true;
  } catch (err) {
    console.error("[gardssalg-self-register] admin notice error:", err instanceof Error ? err.message : err);
    return false;
  }
}

// ═════════════════════════════════════════════════════════════════════════════
// Skive 5 — the owner confirms the visiting address
// ═════════════════════════════════════════════════════════════════════════════
//
// A self-registered sole proprietorship (ENK) shows no street address,
// postnummer or map point publicly until the owner has confirmed «Dette er
// besøksadressen vår» (services/gardssalg-enk-address.ts). The two POST
// routes (the draft page, routes/gardssalg-self-register.ts, and the owner
// portal, routes/gardssalg-claim.ts) authenticate the session for this
// provider and call this. Approval never touches the timestamp; the owner
// address writer (applyGardssalgSetAddressUnit with an owner context) sets
// it too.

export type ConfirmVisitAddressResult =
  | { ok: true; changed: boolean; confirmedAt: string }
  | { ok: false; error: "provider_not_found" | "not_applicable" };

export function confirmGardssalgVisitAddress(
  providerId: string,
  actor: "draft" | "owner",
  now: Date = new Date(),
): ConfirmVisitAddressResult {
  const db = getDb(VERTICAL);
  const row = db
    .prepare(
      `SELECT id, origin, organisasjonsform, visit_address_confirmed_at FROM experience_providers WHERE id = ?`,
    )
    .get(providerId) as
    | { id: string; origin: string | null; organisasjonsform: string | null; visit_address_confirmed_at: string | null }
    | undefined;
  if (!row) return { ok: false, error: "provider_not_found" };
  if (!gardssalgEnkSelfRegistered(row)) return { ok: false, error: "not_applicable" };
  if (!gardssalgEnkAddressHidden(row)) {
    return { ok: true, changed: false, confirmedAt: String(row.visit_address_confirmed_at) };
  }
  const at = now.toISOString();
  db.transaction(() => {
    const upd = db
      .prepare(
        `UPDATE experience_providers
            SET visit_address_confirmed_at = ?, updated_at = datetime('now')
          WHERE id = ? AND ${gardssalgEnkAddressHiddenSql()}`,
      )
      .run(at, providerId);
    if (upd.changes !== 1) return;
    db.prepare(
      `INSERT INTO gardssalg_content_audit (id, provider_id, field_name, old_value, new_value, source_url, batch_id, changed_by, changed_at)
       VALUES (?, ?, 'visit_address_confirmed_at', NULL, ?, NULL, ?, 'owner', datetime('now'))`,
    ).run(randomUUID(), providerId, at, actor === "draft" ? "self-register-draft" : "owner-portal");
    console.log(`[gardssalg-self-register] owner confirmed the visiting address for provider ${providerId} (${actor})`);
  })();
  return { ok: true, changed: true, confirmedAt: at };
}
