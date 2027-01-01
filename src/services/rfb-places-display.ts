// ─── rfb-places-display — the Places display rule on a Rett fra Bonden profile ─
// dev-request 2026-10-16-rfb-strukturerte-data-tredjepartsrating-og-places-
// treffvakt, slice A4-R.
//
// Maps the four agent_knowledge columns Google Places can fill (address,
// phone, website, opening_hours) onto the shared rule in
// places-display-policy.ts: a value only Places gives, or one that is marked
// wrong, is not shown on a public surface. knowledge-service.ts asks this
// module in getAgentInfo() and getPublicKnowledge(), which the public
// surfaces read. The stored row is never changed; the owner's own editor,
// admin, enrichment and verifier code keep reading it as stored. Postal code,
// place, map and coordinates stay.
//
// Synthetic records: two migrations of 2026-05-11 (pr23_backfill_field_
// provenance_v1 and pr25_backfill_homepage_source_v1, database/init.ts) copied
// the stored value under google_places, homepage and facebook_official_page
// without having read any of them. Such a record is neither Places evidence
// nor corroboration. It is known by its source type, no source_url, and a
// fetched_at before the migrations ran (SYNTHETIC_BEFORE). One without a
// readable fetched_at counts as real. The records of phase51 have no value, so
// the shared rule does not read them.
//
// Marked wrong: the verifier's inference_only_fields (in agent_knowledge.
// verification_review_reason): the field has only guesses behind it. It names
// products, address and phone (FACTUAL_FIELDS, cross-source-validator.ts),
// the same names as the provenance keys.
//
// The owner's own value is always shown, also when it is marked wrong. How an
// owner's value is known (ownerConfirmed):
//   - curated_fields.<column>.by is "owner" (the owner portal) or customer
//     service (what the owner asked for by e-mail, owner-cs-lock.ts);
//   - a provenance record from an owner source has the same value;
//   - the /selger editor (PUT /agents/:id/knowledge) sets no lock, only
//     owner_updated_at, and sends the whole form. The value counts as the
//     owner's when it was there at the owner's last save: no Places or
//     inference record of it is newer. This is per profile, not per field, so
//     a save of the products alone counts too.
//
// PURE: no DB, no network (the caller passes the row).
//
// Switch: env RFB_PLACES_DISPLAY_ENABLED, read per call, on only when it is
// exactly "true"; default off = every value is shown as stored. The shared
// kill switch PLACES_DISPLAY_POLICY_ENABLED turns this off too.

import { isInferenceSource } from "./cross-source-validator";
import { CS_LOCK_BY } from "./owner-cs-lock";
import {
  PLACES_SOURCE_TYPE,
  fieldProvenanceRecords,
  isCorroboratingRecord,
  placesDisplayPolicyEnabled,
  placesFieldVerdict,
  type PlacesDisplayField,
  type PlacesFieldVerdict,
} from "./places-display-policy";

/** Env flag (read at call time, only "true" = on). Default OFF. */
export const RFB_PLACES_DISPLAY_FLAG = "RFB_PLACES_DISPLAY_ENABLED";

export function rfbPlacesDisplayEnabled(): boolean {
  return process.env[RFB_PLACES_DISPLAY_FLAG] === "true" && placesDisplayPolicyEnabled();
}

/** What the rule reads off an agent_knowledge row, as stored. */
export interface RfbPlacesRow {
  address?: unknown;
  phone?: unknown;
  website?: unknown;
  opening_hours?: unknown;
  field_provenance?: unknown;
  verification_review_reason?: unknown;
  curated_fields?: unknown;
  owner_updated_at?: unknown;
}

/** RfbPlacesRow's columns, for a SELECT. */
export const RFB_PLACES_COLUMNS =
  "address, phone, website, opening_hours, field_provenance, verification_review_reason, curated_fields, owner_updated_at";

/** Column (also the curated_fields key) and provenance keys of each field. */
const RFB_PLACES_FIELDS: ReadonlyArray<{ field: PlacesDisplayField; keys: readonly string[] }> = [
  { field: "address", keys: ["address"] },
  { field: "phone", keys: ["phone"] },
  { field: "opening_hours", keys: ["opening_hours", "openingHours"] },
  { field: "website", keys: ["website"] },
];

const SYNTHETIC_SOURCE_TYPES: ReadonlySet<string> = new Set([PLACES_SOURCE_TYPE, "homepage", "facebook_official_page"]);
const SYNTHETIC_BEFORE = Date.parse("2026-05-11T14:00:00Z");

/**
 * A stored time as milliseconds, or null: ISO with Z or an offset, or SQLite's
 * "YYYY-MM-DD HH:MM:SS". Without a zone it is UTC.
 */
export function parseStoredTime(value: unknown): number | null {
  if (typeof value !== "string") return null;
  const m = /^(\d{4}-\d{2}-\d{2})(?:[T ](\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?)\s*(?:(Z)|([+-]\d{2}):?(\d{2})?)?)?$/i.exec(value.trim());
  if (!m) return null;
  const ms = Date.parse(`${m[1]}T${m[2] ?? "00:00"}${m[4] ? `${m[4]}:${m[5] ?? "00"}` : "Z"}`);
  return Number.isNaN(ms) ? null : ms;
}

/** A JSON object column, parsed or as stored; {} when it is anything else. */
function objectOf(value: unknown): Record<string, unknown> {
  let v = value;
  if (typeof v === "string") {
    try {
      v = JSON.parse(v);
    } catch {
      return {};
    }
  }
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

/** opening_hours is JSON, or the text a row held before it was. */
function storedHours(value: unknown): unknown {
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

/** A provenance record with the two fields fieldProvenanceRecords() leaves out. */
type StoredRecord = { source_type?: unknown; value?: unknown; source_url?: unknown; fetched_at?: unknown };

/** Every stored record under `keys`, in the three shapes fieldProvenanceRecords() reads. */
function storedRecords(provenance: Record<string, unknown>, keys: readonly string[]): StoredRecord[] {
  return keys.flatMap((key) => {
    const entry = provenance[key];
    const sources = entry && typeof entry === "object" ? (entry as { sources?: unknown }).sources : undefined;
    const list = Array.isArray(entry) ? entry : Array.isArray(sources) ? sources : [entry];
    return list.filter((r): r is StoredRecord => !!r && typeof r === "object");
  });
}

/** Written by one of the two migrations, not read from the source it names (above). */
export function isSyntheticRecord(record: StoredRecord): boolean {
  const type = typeof record.source_type === "string" ? record.source_type.trim().toLowerCase() : "";
  if (!SYNTHETIC_SOURCE_TYPES.has(type)) return false;
  if (typeof record.source_url === "string" && record.source_url.trim()) return false;
  const fetchedAt = parseStoredTime(record.fetched_at);
  return fetchedAt !== null && fetchedAt < SYNTHETIC_BEFORE;
}

/** Whether the stored value is the owner's own (above). */
function isOwnerConfirmed(field: PlacesDisplayField, value: unknown, row: RfbPlacesRow, records: readonly StoredRecord[]): boolean {
  const lock = objectOf(row.curated_fields)[field] as { by?: unknown } | null | undefined;
  if (lock && typeof lock === "object" && (lock.by === "owner" || lock.by === CS_LOCK_BY)) return true;

  const ownerSavedAt = parseStoredTime(row.owner_updated_at);
  let newerGuess = false;
  for (const stored of records) {
    const [record] = fieldProvenanceRecords({ r: stored }, ["r"]);
    if (!record) continue;
    if (/^owner/i.test(record.source_type.trim()) && isCorroboratingRecord(field, value, record)) return true;
    if (ownerSavedAt === null || newerGuess) continue;
    const isPlaces = record.source_type.trim().toLowerCase().split(":")[0] === PLACES_SOURCE_TYPE;
    if (!isPlaces && !isInferenceSource(record.source_type)) continue;
    const fetchedAt = parseStoredTime(stored.fetched_at);
    // Compared as a neutral source: does this record hold the stored value?
    newerGuess = fetchedAt !== null && fetchedAt > ownerSavedAt &&
      isCorroboratingRecord(field, value, { source_type: "stored", value: record.value });
  }
  return ownerSavedAt !== null && !newerGuess;
}

/** The rule's verdict for each of the four fields. */
export function rfbPlacesVerdicts(
  row: RfbPlacesRow,
  enabled: boolean = rfbPlacesDisplayEnabled()
): Record<PlacesDisplayField, PlacesFieldVerdict> {
  const verdicts: Record<PlacesDisplayField, PlacesFieldVerdict> = { address: "shown", phone: "shown", opening_hours: "shown", website: "shown" };
  if (!enabled) return verdicts;
  const provenance = objectOf(row.field_provenance);
  const inferenceOnly = objectOf(row.verification_review_reason).inference_only_fields;
  for (const { field, keys } of RFB_PLACES_FIELDS) {
    const value = field === "opening_hours" ? storedHours(row.opening_hours) : row[field];
    const records = storedRecords(provenance, keys).filter((r) => !isSyntheticRecord(r));
    const ownerConfirmed = isOwnerConfirmed(field, value, row, records);
    verdicts[field] = placesFieldVerdict(
      {
        field,
        value,
        records: fieldProvenanceRecords({ records }, ["records"]),
        ownerConfirmed,
        markedWrong: !ownerConfirmed && Array.isArray(inferenceOnly) && keys.some((key) => inferenceOnly.includes(key)),
      },
      enabled
    );
  }
  return verdicts;
}

/** The fields the rule hides on this row (empty while the switch is off). */
export function rfbPlacesHiddenFields(row: RfbPlacesRow, enabled: boolean = rfbPlacesDisplayEnabled()): ReadonlySet<PlacesDisplayField> {
  if (!enabled) return new Set();
  const verdicts = rfbPlacesVerdicts(row, enabled);
  return new Set(RFB_PLACES_FIELDS.map(({ field }) => field).filter((field) => verdicts[field] !== "shown"));
}

/**
 * Knowledge (AgentKnowledge) as the public surfaces show it: a hidden address,
 * phone or website is null and hidden opening hours are an empty list, as for
 * a producer without them; everything else as stored. `row` is the row it was
 * read from. The same object when nothing is hidden.
 */
export function shownRfbKnowledge<T extends { address?: string; phone?: string; website?: string; openingHours?: unknown[] }>(
  knowledge: T,
  row: RfbPlacesRow,
  enabled: boolean = rfbPlacesDisplayEnabled()
): T {
  const hidden = rfbPlacesHiddenFields(row, enabled);
  if (hidden.size === 0) return knowledge;
  return {
    ...knowledge,
    ...(hidden.has("address") ? { address: null } : {}),
    ...(hidden.has("phone") ? { phone: null } : {}),
    ...(hidden.has("website") ? { website: null } : {}),
    ...(hidden.has("opening_hours") ? { openingHours: [] } : {}),
  } as T;
}

/**
 * A parsed field_provenance less the entries of each hidden field, for the
 * public provenance summary (routes/marketplace.ts), so it names only the
 * sources behind the values the answer shows. The same object when nothing is
 * hidden.
 */
export function shownRfbFieldProvenance<T extends Record<string, unknown> | null>(
  provenance: T,
  row: RfbPlacesRow,
  enabled: boolean = rfbPlacesDisplayEnabled()
): T {
  const hidden = rfbPlacesHiddenFields(row, enabled);
  if (!provenance || hidden.size === 0) return provenance;
  const hiddenKeys = new Set(RFB_PLACES_FIELDS.filter(({ field }) => hidden.has(field)).flatMap(({ keys }) => keys));
  return Object.fromEntries(Object.entries(provenance).filter(([key]) => !hiddenKeys.has(key))) as T;
}
