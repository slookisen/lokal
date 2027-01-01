// ─── dental-import-display — values only the May 2026 directory import gave ──
// A2A dev-request 2026-10-16-finn-tannlege-tillit-kilder-metode-ikon, F2-S10
// (Daniel's choice B on question 32, 2026-10-19): no public surface shows a
// value that only the directory import of May 2026 gave. Nothing in the
// database changes; one switch turns it all back.
//
// (a) Rows without an org.nr. The rows the import added on its own have no
//     org_nr, no organisasjonsform and no naeringskode (all NULL or blank).
//     That is the entry of rule 4 in classifyDentalCatalogEntry
//     (dental-catalog-class.ts, no_brreg_metadata). The rule reads the columns
//     themselves, not catalog_class: rules 1-3 run before rule 4, and a row
//     never classified has catalog_class NULL. Such a row is not public at
//     all: every public query ANDs dentalPublicRowSql() (the SQL twin of
//     isImportOnlyRow, KEEP IN SYNC; dental-import-display.test.ts checks
//     that both pick the same rows), the profile 404s like a rejected row,
//     MCP tannlege_info answers «Klinikk ikke funnet.», and the raw REST
//     answer leaves it out without the admin key. Admin answers are as stored.
//
// (b) Rows with an org.nr. The import also filled empty adresse and
//     hjemmeside on some clinics with an org.nr. Which ones is only known from
//     the merge artefacts in A2A (the bulk insert stored no source per
//     field); src/data/dental-import-2026-05.json carries the result as
//     fields_by_org_nr (org.nr. -> column names, no values), read once.
//     importOnlyColumns() names the columns of a row that are hidden: in the
//     map for its org.nr., unless a real source confirms the stored value (a
//     field_provenance record that is not google_places and not an
//     inference source, with the same value once normalised: the
//     Corroboration of places-display-policy.ts), or, for hjemmeside, the
//     verifier found the clinic on the site (website_ownership 'verified').
//     dental-places-display.ts hiddenColumns() applies it, so every surface
//     that reads shownDentalAgent()/shownDentalFieldProvenance() follows.
//     Postnummer, poststed, map and coordinates stay (a sole
//     proprietorship's coordinates are hidden there anyway). No public query
//     filters or counts on adresse or hjemmeside, so (b) has no SQL twin.
//
// (c) Rows of (a) that have got their org.nr. from a Brreg sub-unit (A2A
//     dev-request 2026-12-30-dental-orgnr-fra-brreg-underenheter, POST
//     /admin/dental/brreg-underenhet-match). With an org.nr. such a row is no
//     longer (a), but its other values still came from the import. It is known
//     by a brreg_underenhet record on org_nr in field_provenance, and shows
//     only the columns an official record confirms (isOfficialRecord: Brreg,
//     the county's dental service, the clinic's own website once its ownership
//     is verified, or the clinic itself through customer service); every other
//     column a public surface shows is empty (SUB_UNIT_HIDDEN_COLUMNS). The
//     row is public only while its name and one of address and phone are
//     confirmed, and its place is (subUnitRowPublic; F2-S11 «Tilbakekomst»).
//     dental-places-display.ts applies the columns, so every surface that
//     reads shownDentalAgent()/shownDentalFieldProvenance() follows. The SQL
//     that filters, counts or sorts on such a column asks the same functions
//     through dental_sub_unit_shows() (registered in init-dental.ts), so
//     there is no second copy of the rule (dentalSubUnitShowsSql).
//
// Switch: IMPORT_VALUES_HIDDEN. Off (false) gives today's answers for (a)
// and (b), byte for byte, and shows the rows of (c) as stored; rollback is a
// one-line change here.

import * as fs from "fs";
import * as path from "path";
import { resolveAcuteClaim, TRIM_CODE_POINTS } from "./dental-acute-claim";
import { normalizeHostname } from "./dental-hjemmeside-classifier";
import { normaliseFylke } from "./norway-fylke";
import { resolveKommuneFromPostnummer } from "./norway-postnummer";
import {
  fieldProvenanceRecords,
  isCorroboratingRecord,
  type PlacesDisplayField,
} from "./places-display-policy";

export const IMPORT_VALUES_HIDDEN = true;

let importValuesHiddenForTesting: boolean | null = null;

/** Test-only: act as if IMPORT_VALUES_HIDDEN were `on`; null restores it. Returns the override it replaced. */
export function __setImportValuesHiddenForTesting(on: boolean | null): boolean | null {
  const previous = importValuesHiddenForTesting;
  importValuesHiddenForTesting = on;
  return previous;
}

/** IMPORT_VALUES_HIDDEN, or the test override. Read per call. */
export function importValuesHidden(): boolean {
  return importValuesHiddenForTesting ?? IMPORT_VALUES_HIDDEN;
}

// ── (a) rows without an org.nr. ──────────────────────────────────────────

/** What rule (a) reads off a row. */
export interface ImportOnlyRowInput {
  org_nr?: unknown;
  organisasjonsform?: unknown;
  naeringskode?: unknown;
}

/** NULL, or a string with nothing but String.prototype.trim's blanks. */
function isBlankColumn(v: unknown): boolean {
  return v === null || v === undefined || (typeof v === "string" && v.trim() === "");
}

/**
 * The row is one the import added on its own: org_nr, organisasjonsform and
 * naeringskode are all NULL or blank. The definition alone, without the
 * switch. KEEP IN SYNC with DENTAL_IMPORT_ONLY_ROW_SQL.
 */
export function isImportOnlyRow(row: ImportOnlyRowInput): boolean {
  return isBlankColumn(row.org_nr) && isBlankColumn(row.organisasjonsform) && isBlankColumn(row.naeringskode);
}

/** Whether a public surface leaves the row out: the switch is on and the row is (a), or one of (c) that is not public. */
export function isHiddenImportRow(row: ImportOnlyRowInput & SubUnitRow, enabled: boolean = importValuesHidden()): boolean {
  return enabled && (isImportOnlyRow(row) || (isSubUnitRow(row) && !subUnitRowPublic(row)));
}

// A column that is NULL or blank once trimmed of the same blanks as JS trim
// (TRIM_CODE_POINTS, as the akutt and Helfo twins use).
const blankSql = (column: string): string =>
  `(${column} IS NULL OR trim(${column}, char(${TRIM_CODE_POINTS.join(", ")})) = '')`;

/** The SQL twin of isImportOnlyRow, over the bare dental_agents columns. */
export const DENTAL_IMPORT_ONLY_ROW_SQL = `(${blankSql("org_nr")} AND ${blankSql("organisasjonsform")} AND ${blankSql("naeringskode")})`;

/** The public-row clause with the switch on: not a row of (a). */
export const DENTAL_PUBLIC_ROW_SQL = `NOT ${DENTAL_IMPORT_ONLY_ROW_SQL}`;

/**
 * The clause every public query in dental-store.ts ANDs: DENTAL_PUBLIC_ROW_SQL
 * and the row rule of (c) while the switch is on, "1" (every row) while it is
 * off. Read per call, so the test override applies.
 */
export function dentalPublicRowSql(enabled: boolean = importValuesHidden()): string {
  return enabled ? `(${DENTAL_PUBLIC_ROW_SQL} AND ${dentalSubUnitShowsSql("row", SUB_UNIT_ROW_VALUE_SQL)})` : "1";
}

// ── (b) adresse and hjemmeside on rows with an org.nr. ───────────────────

export type ImportColumn = "adresse" | "hjemmeside";

const IMPORT_COLUMNS: ReadonlyArray<{ column: ImportColumn; field: PlacesDisplayField; provenanceKeys: readonly string[] }> = [
  { column: "adresse", field: "address", provenanceKeys: ["adresse", "address"] },
  { column: "hjemmeside", field: "website", provenanceKeys: ["hjemmeside", "website"] },
];

const DATA_FILE = path.join(__dirname, "..", "data", "dental-import-2026-05.json");

let importFieldsByOrgNr: Map<string, ReadonlySet<ImportColumn>> | null = null;

/** The 9 digits of an org.nr. as stored («912 345 678» too), or "". */
function orgNrDigits(orgNr: unknown): string {
  if (typeof orgNr !== "string" && typeof orgNr !== "number") return "";
  const digits = String(orgNr).replace(/\D/g, "");
  return digits.length === 9 ? digits : "";
}

/**
 * fields_by_org_nr of the data file, loaded once. A missing or broken file
 * gives an empty map (a warning, never a crash), as norway-postnummer.ts
 * does; dental-import-display.test.ts checks the file is read.
 */
export function importFieldsMap(): ReadonlyMap<string, ReadonlySet<ImportColumn>> {
  if (importFieldsByOrgNr) return importFieldsByOrgNr;
  const map = new Map<string, ReadonlySet<ImportColumn>>();
  try {
    const parsed = JSON.parse(fs.readFileSync(DATA_FILE, "utf-8"));
    const fields = parsed?.fields_by_org_nr;
    if (fields && typeof fields === "object" && !Array.isArray(fields)) {
      for (const [orgNr, columns] of Object.entries(fields)) {
        if (!/^\d{9}$/.test(orgNr) || !Array.isArray(columns)) continue;
        const set = new Set(columns.filter((c): c is ImportColumn => c === "adresse" || c === "hjemmeside"));
        if (set.size > 0) map.set(orgNr, set);
      }
    }
  } catch (err) {
    console.warn(
      "[dental-import-display] failed to load dental-import-2026-05.json, no import column is hidden:",
      err instanceof Error ? err.message : err,
    );
  }
  importFieldsByOrgNr = map;
  return map;
}

/** What rule (b) reads off a clinic row. */
export interface ImportColumnsRow {
  org_nr?: string | null;
  adresse?: string | null;
  hjemmeside?: string | null;
  field_provenance?: unknown;
  website_ownership?: string | null;
}

/** A blank stored value has nothing to hide. */
function hasValue(v: unknown): v is string {
  return typeof v === "string" && v.trim() !== "";
}

/**
 * The columns (adresse, hjemmeside) of a row with an org.nr. whose stored
 * value only the import gave and nothing has confirmed since; [] with the
 * switch off, for an org.nr. outside the map, and for a blank value.
 * Confirmed: a field_provenance record under the column's keys from a real
 * source with the same normalised value (isCorroboratingRecord), or for
 * hjemmeside website_ownership 'verified'.
 */
export function importOnlyColumns(row: ImportColumnsRow, enabled: boolean = importValuesHidden()): ImportColumn[] {
  if (!enabled) return [];
  const orgNr = orgNrDigits(row.org_nr);
  if (!orgNr) return [];
  const columns = importFieldsMap().get(orgNr);
  if (!columns) return [];
  const hidden: ImportColumn[] = [];
  for (const { column, field, provenanceKeys } of IMPORT_COLUMNS) {
    if (!columns.has(column)) continue;
    const value = row[column];
    if (!hasValue(value)) continue;
    if (column === "hjemmeside" && row.website_ownership === "verified") continue;
    const records = fieldProvenanceRecords(row.field_provenance, provenanceKeys);
    if (records.some((r) => isCorroboratingRecord(field, value, r))) continue;
    hidden.push(column);
  }
  return hidden;
}

// ── (c) rows that got their org.nr. from a Brreg sub-unit ────────────────

/** The source_type of every record the sub-unit match writes. */
export const BRREG_SUB_UNIT_SOURCE = "brreg_underenhet";

/** What rule (c) reads off a row, beside the column it is asked about. */
export interface SubUnitRow {
  field_provenance?: unknown;
  website_ownership?: string | null;
  hjemmeside?: string | null;
  postnummer?: string | null;
}

/**
 * The columns of a dental_agents row that rule (c) empties without an official
 * record: every column of DentalAgentSchema but org_nr and the row's own
 * metadata (id, catalog_class, updated_at, is_inactive, enrichment_state,
 * verification_status, field_provenance). A new column goes here too.
 * is_chain_member and price_band_source follow the column they describe.
 */
export const SUB_UNIT_HIDDEN_COLUMNS: readonly string[] = [
  "navn", "adresse", "postnummer", "poststed", "fylke", "telefon", "mobil", "epost", "hjemmeside", "directory_url",
  "organisasjonsform", "naeringskode", "registreringsdato", "antall_ansatte",
  "lat", "lng", "geocode_source", "geocode_confidence",
  "opening_hours", "treatments", "treatments_subtypes", "helfo_agreement", "languages_spoken", "acute_vakt",
  "price_band", "price_band_source", "chain_brand", "is_chain_member", "chain_parent_orgnr", "available_specialties",
  "rating", "rating_count", "rating_source", "om_oss", "specialists", "treatment_tech", "equipment_brands",
  "patient_focus", "accessibility", "payment_options", "online_booking_url", "social_media",
];

/** field_provenance also has these columns under another name. */
const SUB_UNIT_PROVENANCE_ALIAS: Readonly<Record<string, string>> = { adresse: "address", telefon: "phone", hjemmeside: "website", epost: "email" };
const FOLLOWS: Readonly<Record<string, string>> = { is_chain_member: "chain_brand", price_band_source: "price_band" };
/** What an emptied column holds where null is not the column's own «nothing». */
const EMPTY: Readonly<Record<string, unknown>> = { treatments: [], languages_spoken: [], available_specialties: [], helfo_agreement: "unknown", is_chain_member: 0 };
/** Columns whose values are compared normalised, as (b) and the Places rule compare them. */
const COMPARED_AS: Readonly<Record<string, PlacesDisplayField>> = {
  adresse: "address", telefon: "phone", mobil: "phone", hjemmeside: "website", opening_hours: "opening_hours",
};

type ProvRecord = Record<string, unknown> & { source_type: string; value: string };

function provenanceObject(raw: unknown): Record<string, unknown> {
  let prov = raw;
  if (typeof prov === "string") {
    try { prov = JSON.parse(prov); } catch { return {}; }
  }
  return prov && typeof prov === "object" && !Array.isArray(prov) ? (prov as Record<string, unknown>) : {};
}

/** The records of one entry with a source_type and a text value, whole (fieldProvenanceRecords keeps those two only). */
function wholeRecords(entry: unknown): ProvRecord[] {
  const sources = entry && typeof entry === "object" && !Array.isArray(entry) ? (entry as { sources?: unknown }).sources : undefined;
  const list = Array.isArray(entry) ? entry : Array.isArray(sources) ? sources : [entry];
  return list.filter((r): r is ProvRecord =>
    !!r && typeof r === "object" && typeof (r as ProvRecord).source_type === "string" && typeof (r as ProvRecord).value === "string");
}

function columnRecords(prov: Record<string, unknown>, column: string): ProvRecord[] {
  const alias = SUB_UNIT_PROVENANCE_ALIAS[column];
  return (alias ? [column, alias] : [column]).flatMap((key) => wholeRecords(prov[key]));
}

const sourceHead = (sourceType: string): string => sourceType.trim().toLowerCase().split(":")[0]!;

/** Whether the row's org.nr. came from a sub-unit (rule (c) applies to it). */
export function isSubUnitRow(row: Pick<SubUnitRow, "field_provenance">): boolean {
  // The text test first: most rows have no such record, and the whole column need not be read for them.
  if (typeof row.field_provenance === "string" && !row.field_provenance.includes(BRREG_SUB_UNIT_SOURCE)) return false;
  return columnRecords(provenanceObject(row.field_provenance), "org_nr").some((r) => sourceHead(r.source_type) === BRREG_SUB_UNIT_SOURCE);
}

/**
 * An official source, as F2-S11 «Tilbakekomst» lists them: Brreg, the county's
 * dental service, or the clinic's own website once the verifier has found the
 * clinic on it (and, when the record says which page, on that same site). A
 * value the clinic gave through customer service («owner») counts too.
 */
function isOfficialRecord(record: ProvRecord, row: SubUnitRow): boolean {
  const head = sourceHead(record.source_type);
  if (head === BRREG_SUB_UNIT_SOURCE || head === "brreg" || head === "county_dental_service" || head === "owner") return true;
  if (head !== "own_homepage" || row.website_ownership !== "verified") return false;
  const page = record.source_url ?? record.url;
  return typeof page !== "string" || page.trim() === "" || normalizeHostname(page) === normalizeHostname(row.hjemmeside ?? "");
}

/** A stored or recorded value as one text: JSON columns compare the same parsed or as stored. */
function valueText(value: unknown): string {
  if (typeof value !== "string") return value !== null && typeof value === "object" ? JSON.stringify(value) : String(value ?? "");
  const text = value.trim();
  if (/^[[{]/.test(text)) {
    try { return JSON.stringify(JSON.parse(text)); } catch { /* not JSON: as text */ }
  }
  return text;
}

function hasSubUnitValue(column: string, value: unknown): boolean {
  const text = valueText(value);
  return text !== "" && text !== "[]" && text !== "{}" && !(column === "helfo_agreement" && text === "unknown") && !(column === "is_chain_member" && text === "0");
}

function officialRecords(column: string, value: unknown, row: SubUnitRow): ProvRecord[] {
  const field = COMPARED_AS[column];
  return columnRecords(provenanceObject(row.field_provenance), column).filter((r) =>
    isOfficialRecord(r, row) && (field ? isCorroboratingRecord(field, value, r) : valueText(r.value) === valueText(value)));
}

/**
 * Whether the stored value of `column` has an official source. The website
 * also once the verifier has found the clinic on it, as in (b); the fylke also
 * when it is the one the postnummer lies in, and that is confirmed.
 */
export function hasOfficialSource(column: string, value: unknown, row: SubUnitRow): boolean {
  if (!hasSubUnitValue(column, value)) return false;
  if (column === "hjemmeside" && row.website_ownership === "verified") return true;
  if (officialRecords(column, value, row).length > 0) return true;
  return column === "fylke" && fylkeOfPostnummer(row.postnummer, value) && officialRecords("postnummer", row.postnummer, row).length > 0;
}

/** Whether `fylke` is the one the postnummer lies in. */
export function fylkeOfPostnummer(postnummer: string | null | undefined, fylke: unknown): boolean {
  const place = resolveKommuneFromPostnummer((postnummer ?? "").trim());
  return "fylke" in place && typeof fylke === "string" && normaliseFylke(fylke) === normaliseFylke(place.fylke);
}

/** The columns of a (c) row that are emptied on every public surface; [] for any other row and with the switch off. */
export function subUnitHiddenColumns(row: SubUnitRow & object, enabled: boolean = importValuesHidden()): string[] {
  if (!enabled || !isSubUnitRow(row)) return [];
  const values = row as Record<string, unknown>;
  return SUB_UNIT_HIDDEN_COLUMNS.filter((column) => {
    if (!(column in values) || !hasSubUnitValue(column, values[column])) return false;
    const of = FOLLOWS[column] ?? column;
    return !hasOfficialSource(of, values[of], row);
  });
}

/** The row with those columns emptied; the same object when there are none. */
export function shownSubUnitRow<T extends SubUnitRow & object>(row: T, enabled: boolean = importValuesHidden()): T {
  const hidden = subUnitHiddenColumns(row, enabled);
  return hidden.length === 0 ? row : { ...row, ...Object.fromEntries(hidden.map((column) => [column, EMPTY[column] ?? null])) };
}

/**
 * field_provenance of a (c) row as a public answer may use it: only official
 * records of values that are shown, without the value they replaced.
 */
export function shownSubUnitProvenance(row: SubUnitRow & object): Record<string, unknown> {
  const values = row as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  const prov = provenanceObject(row.field_provenance);
  for (const column of ["org_nr", ...SUB_UNIT_HIDDEN_COLUMNS]) {
    const official = new Set(officialRecords(column, values[column], row));
    if (official.size === 0) continue;
    for (const key of [column, SUB_UNIT_PROVENANCE_ALIAS[column]]) {
      if (!key) continue;
      const kept = wholeRecords(prov[key]).filter((r) => [...official].some((o) => JSON.stringify(o) === JSON.stringify(r)));
      if (kept.length > 0) out[key] = kept.map(({ previous_value: _previous, ...record }) => record);
    }
  }
  return out;
}

/** Whether a (c) row is public: name and one of address and phone confirmed, and no unconfirmed place it could be listed under. */
export function subUnitRowPublic(row: SubUnitRow & object): boolean {
  const values = row as Record<string, unknown>;
  const confirmed = (column: string): boolean => hasOfficialSource(column, values[column], row);
  return confirmed("navn") && (confirmed("adresse") || confirmed("telefon")) &&
    ["postnummer", "poststed", "fylke"].every((column) => !hasSubUnitValue(column, values[column]) || confirmed(column));
}

// ── (c) in SQL ───────────────────────────────────────────────────────────

/** The rows that may be (c). init-dental.ts has a partial index on this very text, so finding them reads no other row. */
export const DENTAL_SUB_UNIT_CANDIDATE_SQL = `instr(field_provenance, '"${BRREG_SUB_UNIT_SOURCE}"') > 0`;

const SUB_UNIT_ROW_VALUE_SQL = "json_array(navn, adresse, telefon, poststed, fylke)";
/** What "acute_claim" and "acute_vakt_claim" read. */
export const SUB_UNIT_ACUTE_VALUE_SQL = "json_array(acute_vakt, patient_focus)";

/**
 * SQL: true for every row that is not (c), and for a (c) row when rule (c)
 * shows `what`: a column (with its value), "row" (subUnitRowPublic), or
 * "acute_claim" / "acute_vakt_claim" (resolveAcuteClaim on the row as shown).
 * AND it to a clause that reads such a column. `what` and `valueSql` are
 * constants in the calling code. For a query over dental_agents alone.
 */
export function dentalSubUnitShowsSql(what: string, valueSql: string = what): string {
  return `(dental_agents.rowid NOT IN (SELECT rowid FROM dental_agents WHERE ${DENTAL_SUB_UNIT_CANDIDATE_SQL})` +
    ` OR dental_sub_unit_shows('${what}', ${valueSql}, field_provenance, website_ownership, hjemmeside, postnummer) = 1)`;
}

/** SQL: the column's value, or NULL where rule (c) hides it. */
export function dentalShownColumnSql(column: string): string {
  return `CASE WHEN ${column} IS NOT NULL AND ${dentalSubUnitShowsSql(FOLLOWS[column] ?? column)} THEN ${column} END`;
}

/** The SQL function dental_sub_unit_shows (init-dental.ts registers it). */
export function dentalSubUnitShows(
  what: unknown, value: unknown, fieldProvenance: unknown, websiteOwnership: unknown, hjemmeside: unknown, postnummer: unknown,
): 0 | 1 {
  const row = {
    field_provenance: fieldProvenance, website_ownership: websiteOwnership as string | null,
    hjemmeside: hjemmeside as string | null, postnummer: postnummer as string | null,
  };
  if (!importValuesHidden() || !isSubUnitRow(row)) return 1;
  if (what === "row") {
    const [navn, adresse, telefon, poststed, fylke] = JSON.parse(String(value)) as unknown[];
    const whole = { ...row, navn, adresse, telefon, poststed, fylke };
    return subUnitRowPublic(whole) ? 1 : 0;
  }
  if (what === "acute_claim" || what === "acute_vakt_claim") {
    const [acute_vakt, focus] = JSON.parse(String(value)) as [0 | 1 | null, string | null];
    let patient_focus: string[] | null = null;
    try { patient_focus = JSON.parse(focus ?? "null"); } catch { /* malformed: no focus, as hydrated */ }
    const whole = { ...row, acute_vakt, patient_focus };
    const claim = resolveAcuteClaim({ ...shownSubUnitRow(whole), field_provenance: shownSubUnitProvenance(whole) });
    return (what === "acute_claim" ? claim !== null : claim === "vakt") ? 1 : 0;
  }
  return !hasSubUnitValue(String(what), value) || hasOfficialSource(String(what), value, row) ? 1 : 0;
}
