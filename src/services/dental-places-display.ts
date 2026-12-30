// ─── dental-places-display — the Places display rule on a Finn-tannlege clinic ─
// dev-request 2026-10-16-rfb-strukturerte-data-tredjepartsrating-og-places-
// treffvakt, slice A4-D.
//
// Maps the four clinic columns Google Places can fill (POST
// /api/tannlege/admin/google-places-batch, routes/dental.ts) onto the shared
// rule in places-display-policy.ts. The batch writes only empty columns, and
// records Places' value verbatim as a google_places record whether it wrote
// it or not, so an exact match is its fingerprint. A value another writer
// stored that is exactly Places' own (most likely a website) therefore counts
// as Places evidence too, unless another source has it. Every public surface
// shows the clinic through shownDentalAgent(): the profile page and its
// JSON-LD, the web cards, the MCP and A2A cards (dental-clinic-card.ts), the
// public REST answers and the sitemap's thin-profile check; the provenance
// summary on GET /agents/:id reads shownDentalFieldProvenance(). The stored
// row is never changed; admin, enrichment and verifier code keep reading it
// as stored.
//
// Provenance keys: the batch writes address, phone, website and
// opening_hours; other writers (and older rows) use the column names adresse,
// telefon and hjemmeside, so both are read.
//
// Marked wrong: Stage V's pending correction of the opening hours (one
// observation of the clinic's own site that contradicts the stored hours, see
// dental-store.ts recordStageVFieldObservation) hides the hours until Stage V
// clears or corrects them. Dental has no owner flow, so no owner signal.
//
// Private address (dev-request 2026-10-18-dental-privat-adresse-skjules,
// Daniel's question 13): a sole proprietorship (organisasjonsform ENK) whose
// stored address has «Bruksenhetsnummer», or «c/o» as a word of its own, is
// registered at its owner's home (since 2026-12-26 also «Leilighet 16» and the
// like: Daniel, A2A dev-request 2026-12-26-finn-tannlege-gatekart), so the address is hidden as well
// (isPrivateEnkAddress); postnummer and place stay, as for a Places address.
// One exception: when every «c/o» names a business (a clinic, a centre or a
// company, BUSINESS_WORD and COMPANY_FORM_LAST) and there is no
// «Bruksenhetsnummer», the address is that business's (the owner rents a
// chair there) and is shown. «c/o» with a name only, «Tannlege <name>»
// included, stays hidden: it cannot be told from a home. This rule does not
// depend on the Places switch, and an address the Places rule hides stays
// hidden.
//
// Position (A2A dev-request 2026-12-25-finn-tannlege-porselen-ny-nettside,
// Daniel 2026-12-25): a sole proprietorship's coordinates are hidden from
// every public surface, whatever its address says. They were looked up from
// the stored address, so they also gave it away where a rule here hides it. A
// clinic with no organisasjonsform is treated the same: it can be one. A
// clinic with an address that is shown keeps its map link, made from that
// address (dentalMapsHref).
// Not covered: the lights on agentplatform.no (paraply-kart.ts), which have no
// name or link and are rounded to about a kilometre.
//
// Import values (A2A dev-request 2026-10-16-finn-tannlege-tillit-kilder-
// metode-ikon, F2-S10, Daniel's choice B on question 32): an address or
// website on a clinic with an org.nr. that only the directory import of May
// 2026 gave, and nothing has confirmed since, is hidden as well
// (importOnlyColumns, dental-import-display.ts). This rule has its own switch
// (IMPORT_VALUES_HIDDEN), does not depend on the Places switch, and a column
// another rule hides stays hidden.
//
// Sub-units (A2A dev-request 2026-12-30-dental-orgnr-fra-brreg-
// underenheter): a clinic that got its org.nr. from a Brreg sub-unit shows
// only what an official source has given (rule (c) of dental-import-display.ts,
// the same switch): every other column, and its record, is taken out before
// the rules above run. Brreg gives a sub-unit the form BEDR or AAFY, which
// does not say whether the owner is a sole proprietor, so the private-address
// and position rules treat it as one.
//
// PURE: no DB access (the caller passes the hydrated row; the import map is a
// file read once).

import type { DentalAgent } from "./dental-store";
import { importOnlyColumns, importValuesHidden, isSubUnitRow, shownSubUnitProvenance, shownSubUnitRow } from "./dental-import-display";
import {
  fieldProvenanceRecords,
  placesFieldVerdict,
  placesDisplayPolicyEnabled,
  type PlacesDisplayField,
  type PlacesFieldVerdict,
} from "./places-display-policy";

export type DentalPlacesColumn = "adresse" | "telefon" | "opening_hours" | "hjemmeside";

const DENTAL_PLACES_COLUMNS: ReadonlyArray<{
  column: DentalPlacesColumn;
  field: PlacesDisplayField;
  provenanceKeys: readonly string[];
}> = [
  { column: "adresse", field: "address", provenanceKeys: ["address", "adresse"] },
  { column: "telefon", field: "phone", provenanceKeys: ["phone", "telefon"] },
  { column: "opening_hours", field: "opening_hours", provenanceKeys: ["opening_hours"] },
  { column: "hjemmeside", field: "website", provenanceKeys: ["website", "hjemmeside"] },
];

/**
 * What the private-address rule reads off a clinic row. organisasjonsform is
 * a required key (optional on DentalAgent), so a caller that builds a row by
 * hand cannot leave it out and skip the rule unnoticed.
 */
export type PrivateAddressRow = Pick<DentalAgent, "adresse"> & { organisasjonsform: string | null };

/** What the rules read off a clinic row. */
export type DentalPlacesRow = Pick<DentalAgent, DentalPlacesColumn | "field_provenance"> &
  PrivateAddressRow & {
    stage_v_pending_correction?: unknown;
    /** The import rule (F2-S10) looks the org.nr. up in the import map. */
    org_nr?: string | null;
    /** 'verified' shows a website the import gave (F2-S10). */
    website_ownership?: string | null;
    /** Never shown for a clinic that is, or can be, a sole proprietorship. */
    lat?: number | null;
    lng?: number | null;
  };

/** Whether the clinic is a sole proprietorship (organisasjonsform ENK, the Brreg code). */
export function isSoleProprietorship(agent: { organisasjonsform?: string | null }): boolean {
  return (agent.organisasjonsform ?? "").trim().toUpperCase() === "ENK";
}

/** Brreg's forms for a sub-unit: they say nothing of the owner's form. */
export const SUB_UNIT_FORMS: readonly string[] = ["BEDR", "AAFY"];

function isSubUnitForm(agent: { organisasjonsform?: string | null }): boolean {
  return SUB_UNIT_FORMS.includes((agent.organisasjonsform ?? "").trim().toUpperCase());
}

/** As isSoleProprietorship, or the stored organisasjonsform (none, or a sub-unit's) does not say that it is not one. */
export function mayBeSoleProprietorship(agent: { organisasjonsform?: string | null }): boolean {
  return isSoleProprietorship(agent) || isSubUnitForm(agent) || (agent.organisasjonsform ?? "").trim() === "";
}

/** Whether the clinic has coordinates that no public surface may show. */
export function hidesDentalPosition(agent: { organisasjonsform?: string | null; lat?: number | null; lng?: number | null }): boolean {
  return mayBeSoleProprietorship(agent) && (agent.lat != null || agent.lng != null);
}

/** «Bruksenhetsnummer», a dwelling's unit number; any case. */
const UNIT_NUMBER = /bruksenhetsnummer/i;

/**
 * The same number by its other names, with no letter next to it, any case:
 * «Leilighet 16», «Leil. 355», «Leilighetsnr 4», «Hybel 509», «Bolignummer
 * 049», «Bolignr H102». «Leilighetsveien 3» and «Boligveien 5» are streets.
 */
export const FLAT_NUMBER = /(?<!\p{L})(?:leil(?:ighet)?(?:s?(?:nummer|nr))?|hybel(?:leilighet|nummer|nr)?|bolig ?(?:nummer|nr))(?!\p{L})/iu;

/**
 * «c/o» or «v/» (by, on behalf of) with no letter or digit next to it; any
 * case. «v/ <person>» names the addressee as «c/o» does; «v/» may be followed
 * by a letter («V/Ola») but not a digit («1 v/2»). Exported so a probe
 * script reads the same pattern as the rule.
 */
export const CARE_OF = /(?<![\p{L}\p{N}])(?:c\/o(?![\p{L}\p{N}])|v\/(?!\p{N}))/iu;

/**
 * A bare unit code (bruksenhetskode): H, K, L or U and four digits, as a word
 * of its own with no letter or digit next to it; any case. «H0101» in «Storgata
 * 5 H0101» counts; «Storgata 1101», «0101 Oslo», «H01012» and «AH0101» do not.
 * Exported so a probe script reads the same pattern as the rule.
 */
export const UNIT_CODE = /(?<![\p{L}\p{N}])[HKLU]\d{4}(?![\p{L}\p{N}])/iu;

/**
 * The addressee of each «c/o» or «v/»: the text after it up to the next comma
 * or the next «c/o» or «v/», so «c/o <clinic> c/o <person>, <street>» has two
 * (round 3).
 */
function careOfAddressees(adresse: string): string[] {
  return adresse.split(CARE_OF).slice(1).map((after) => after.split(",")[0]!);
}

/**
 * A word, with no letter or digit next to it and in any case, that names a
 * business: a clinic, a dental or health centre, a practice, an office, the
 * dentists of a group (tannlegene, tannleger; «tannlege» alone is a title
 * before a name), dental health, orthodontics, «dental», or a shopping
 * centre. Each is on the list review round 2 asked for, or occurs after
 * «c/o» in the ENK addresses of the 2026-10-18 public dump; none is a name.
 */
const BUSINESS_WORD =
  /(?<![\p{L}\p{N}])(?:(?:tann)?klinikk(?:en|ene)?|(?:tannlege|tannhelse|lege|helse|stor)?senter(?:et)?|tannlegekontor(?:et)?|tannlegepraksis|tannlege(?:ne|r|gruppen)|tannhelse|tannregulering|tannmedisin|dental)(?![\p{L}\p{N}])/iu;

/**
 * A company form, AS or ASA, as the addressee's last word («X Tannlegesenter
 * AS») and in capitals, as Brreg writes a company name. In other cases it can
 * be a surname («Kari As»), and anywhere else ASA can be a given name: the
 * dump has a clinic named «ASA <name>». An addressee all in capitals («C/O
 * KARI AS») still counts as a company: it cannot be told apart, and the dump
 * writes every AS after «c/o» in capitals.
 */
const COMPANY_FORM_LAST = /(?<![\p{L}\p{N}])ASA?[^\p{L}\p{N}]*$/u;

/** Whether a «c/o» or «v/» addressee is a business rather than a person. */
export function isBusinessAddressee(addressee: string): boolean {
  return BUSINESS_WORD.test(addressee) || COMPANY_FORM_LAST.test(addressee);
}

/**
 * Whether the clinic's stored address is its owner's home: the clinic is a
 * sole proprietorship (organisasjonsform ENK, the Brreg code) or a sub-unit
 * that may belong to one, and the address
 * has «Bruksenhetsnummer» or another name for a flat's number (FLAT_NUMBER) or
 * a bare unit code (H0101), or a «c/o» or «v/» (as
 * a word of its own, any case) whose addressee is not a business. An address
 * whose every «c/o» and «v/» names a business is that business's, and is not
 * private.
 */
export function isPrivateEnkAddress(agent: PrivateAddressRow): boolean {
  if (!isSoleProprietorship(agent) && !isSubUnitForm(agent)) return false;
  const adresse = agent.adresse ?? "";
  if (UNIT_NUMBER.test(adresse) || FLAT_NUMBER.test(adresse) || UNIT_CODE.test(adresse)) return true;
  return careOfAddressees(adresse).some((addressee) => !isBusinessAddressee(addressee));
}

/** The fields Stage V has a pending correction for (its JSON map, parsed or as stored). */
function pendingStageVFields(pending: unknown): Set<string> {
  let map = pending;
  if (typeof map === "string") {
    try {
      map = JSON.parse(map);
    } catch {
      return new Set();
    }
  }
  if (!map || typeof map !== "object" || Array.isArray(map)) return new Set();
  return new Set(Object.entries(map).filter(([, entry]) => entry && typeof entry === "object").map(([field]) => field));
}

/** The rule's verdict for each of the four columns. */
export function dentalPlacesVerdicts(
  agent: DentalPlacesRow,
  enabled: boolean = placesDisplayPolicyEnabled()
): Record<DentalPlacesColumn, PlacesFieldVerdict> {
  const pending = pendingStageVFields(agent.stage_v_pending_correction);
  const verdicts = {} as Record<DentalPlacesColumn, PlacesFieldVerdict>;
  for (const { column, field, provenanceKeys } of DENTAL_PLACES_COLUMNS) {
    verdicts[column] = placesFieldVerdict(
      {
        field,
        value: agent[column],
        records: fieldProvenanceRecords(agent.field_provenance, provenanceKeys),
        markedWrong: column === "opening_hours" && pending.has("opening_hours"),
      },
      enabled
    );
  }
  return verdicts;
}

/**
 * The columns (with their provenance keys) hidden on this clinic: those the
 * Places rule hides while `enabled`, the address when it is a private one,
 * and the address and website only the import gave (F2-S10, its own switch).
 */
function hiddenColumns(agent: DentalPlacesRow, enabled: boolean): typeof DENTAL_PLACES_COLUMNS {
  const verdicts = dentalPlacesVerdicts(agent, enabled);
  const privateAddress = isPrivateEnkAddress(agent);
  const importOnly: ReadonlySet<DentalPlacesColumn> = new Set(importOnlyColumns(agent));
  return DENTAL_PLACES_COLUMNS.filter(
    ({ column }) => verdicts[column] !== "shown" || (column === "adresse" && privateAddress) || importOnly.has(column)
  );
}

/**
 * The clinic as the public surfaces show it: each column the rules hide, and
 * the coordinates of a possible sole proprietorship, is null, everything else (field_provenance included, for the callers' own
 * checks) as stored. The same object when nothing is hidden. `enabled` is the
 * Places rule's switch; a private address is hidden either way. A clinic with
 * its org.nr. from a sub-unit first loses every column without an official
 * source, and the records of those.
 */
export function shownDentalAgent<T extends DentalPlacesRow>(stored: T, enabled: boolean = placesDisplayPolicyEnabled()): T {
  const agent: T = importValuesHidden() && isSubUnitRow(stored)
    ? { ...shownSubUnitRow(stored), field_provenance: shownSubUnitProvenance(stored) }
    : stored;
  const hidden = hiddenColumns(agent, enabled);
  const noPosition = hidesDentalPosition(agent);
  if (hidden.length === 0 && !noPosition) return agent;
  const shown: T = { ...agent };
  if (noPosition) { shown.lat = null; shown.lng = null; }
  for (const { column } of hidden) (shown as DentalPlacesRow)[column] = null;
  return shown;
}

/**
 * field_provenance less the entries (under either key) of each column the
 * rules hide, for the public provenance summary on GET /api/tannlege/agents/:id
 * (routes/dental.ts): built from this, the summary names only the sources
 * behind values the answer shows, so never google_places for a hidden one. As
 * stored when nothing is hidden, or when it is not an object (the summary
 * reads nothing else). `enabled` as for shownDentalAgent.
 */
export function shownDentalFieldProvenance(
  stored: DentalPlacesRow,
  enabled: boolean = placesDisplayPolicyEnabled()
): DentalPlacesRow["field_provenance"] {
  const agent = importValuesHidden() && isSubUnitRow(stored) ? { ...stored, field_provenance: shownSubUnitProvenance(stored) } : stored;
  const prov = agent.field_provenance;
  if (!prov || typeof prov !== "object" || Array.isArray(prov)) return prov;
  const hiddenKeys = new Set(hiddenColumns(agent, enabled).flatMap(({ provenanceKeys }) => provenanceKeys));
  if (hiddenKeys.size === 0) return prov;
  return Object.fromEntries(Object.entries(prov).filter(([key]) => !hiddenKeys.has(key)));
}

/**
 * The clinic's Google Maps link, or null. A company's is its stored point. A
 * (possible) sole proprietorship's is a search for the address its page shows, so the
 * link says no more than the page does, and there is none when the address is
 * hidden. `stored` as stored, `shown` from shownDentalAgent().
 */
export function dentalMapsHref(
  stored: DentalPlacesRow,
  shown: Pick<DentalAgent, "adresse" | "lat" | "lng" | "postnummer" | "poststed">
): string | null {
  const search = (query: string): string => `https://www.google.com/maps/search/?api=1&query=${query}`;
  if (shown.lat && shown.lng) return search(`${shown.lat},${shown.lng}`);
  const positionHidden = hidesDentalPosition(stored) || (stored.lat != null && shown.lat == null);
  if (!positionHidden || !shown.adresse) return null;
  const place = [shown.postnummer, shown.poststed].filter(Boolean).join(" ");
  const said = place !== "" && shown.adresse.toLowerCase().includes(place.toLowerCase());
  return search(encodeURIComponent(said || !place ? shown.adresse : `${shown.adresse}, ${place}`));
}
