/**
 * dental-sub-unit-match.ts — which Brreg sub-unit (underenhet) a clinic
 * without an org.nr. is (A2A dev-request
 * 2026-12-30-dental-orgnr-fra-brreg-underenheter). Pure: the route
 * (admin-dental-brreg-underenhet-match.ts) reads the lists and writes.
 *
 * A match is exactly one open sub-unit with the clinic's name, postnummer and
 * street address. Everything weaker is only grouped, for the report.
 */
import { normaliseName, type BrregListedUnit, type BrregStructuredAddress } from "./brreg-client";
import { dentalStreetKey } from "./dental-street";

/** Words that say what a clinic is, not which one, and company forms. */
const GENERIC_NAME_WORDS: ReadonlySet<string> = new Set([
  "tannklinikk", "tannklinikken", "tannklinikker", "tannlege", "tannlegen", "tannlegene", "tannleger",
  "tannlegekontor", "tannlegekontoret", "tannlegesenter", "tannlegesenteret", "tannlegepraksis",
  "tannhelse", "tannhelsesenter", "tannhelsesenteret", "klinikk", "klinikken",
  "as", "asa", "da", "ans", "enk", "sa", "ba", "ks", "nuf",
]);
/** «ORIS DENTAL AS AVD 187 ARENDAL»: the department's number is the owner's own. */
const DEPARTMENT = /(?<![\p{L}\p{N}])(?:avd|avdeling)(?:[. ]+\d+)?(?![\p{L}\p{N}])/gu;

/**
 * The name's words without the generic ones, in alphabetical order (the
 * import has people as «Nordmann Kari», Brreg as «KARI NORDMANN»); "" when
 * nothing is left, and then it matches no name. The generic words are taken
 * out before the letters are folded: «Ås» is a place, «AS» is not.
 */
export function clinicNameCore(navn: string | null | undefined): string {
  const words = (navn ?? "").normalize("NFC").toLowerCase().replace(DEPARTMENT, " ").split(/[^\p{L}\p{N}]+/u);
  return words.filter((word) => word !== "" && !GENERIC_NAME_WORDS.has(word)).map(normaliseName).sort().join(" ");
}

const POSTBOX = /^(?:postboks|postb|pb|boks) \d/;

/**
 * The street addresses a stored or registered address names, each in a form
 * that can be compared: the doorway (dentalStreetKey) of the whole and of
 * each part («c/o X, Storgata 5»), and the whole as text. Empty when it names
 * no street with a number, and then it matches no address.
 */
export function streetKeys(adresse: string | null | undefined, postnummer: string | null | undefined): string[] {
  const whole = (adresse ?? "").trim();
  if (!whole) return [];
  const keys = new Set<string>();
  for (const part of [whole, ...whole.split(",")]) {
    const key = dentalStreetKey(part.trim(), postnummer);
    if (key) keys.add(key);
  }
  const text = normaliseName(whole);
  if (/\p{L}/u.test(text) && /\d/.test(text) && !POSTBOX.test(text)) keys.add(`text:${text}`);
  return [...keys];
}

export type SubUnitMatchGroup =
  | "unique_sub_unit"       // name, postnummer and street address, exactly one sub-unit
  | "multiple_sub_units"    // several with the same name, postnummer and street, or several with the same name and postnummer
  | "name_and_postnummer"   // one with the name and postnummer, at another or an unknown street address
  | "main_unit_only"        // only a main unit has the name and postnummer
  | "same_street_only"      // a unit at the same street address has another name
  | "not_found";

export const SUB_UNIT_MATCH_GROUPS: readonly SubUnitMatchGroup[] = [
  "unique_sub_unit", "name_and_postnummer", "multiple_sub_units", "main_unit_only", "same_street_only", "not_found",
];

export interface SubUnitMatch {
  group: SubUnitMatchGroup;
  /** The units behind the group; the matched sub-unit alone for unique_sub_unit. */
  units: BrregListedUnit[];
}

export interface SubUnitIndex {
  match(clinic: { navn: string | null; adresse: string | null; postnummer: string | null }): SubUnitMatch;
}

/** The open units by name and by street address within a postnummer. */
export function indexUnits(subUnits: readonly BrregListedUnit[], mainUnits: readonly BrregListedUnit[]): SubUnitIndex {
  const postnummerOf = (address: BrregStructuredAddress | null): string => (address?.postnummer ?? "").trim();
  const add = (map: Map<string, BrregListedUnit[]>, key: string, unit: BrregListedUnit): void => {
    const list = map.get(key);
    if (list) list.push(unit);
    else map.set(key, [unit]);
  };
  const subByName = new Map<string, BrregListedUnit[]>();
  const mainByName = new Map<string, BrregListedUnit[]>();
  const byStreet = new Map<string, BrregListedUnit[]>();
  for (const [units, byName] of [[subUnits, subByName], [mainUnits, mainByName]] as const) {
    for (const unit of units) {
      const postnummer = postnummerOf(unit.address);
      if (unit.inactive || !postnummer) continue;
      const name = clinicNameCore(unit.navn);
      if (name) add(byName, `${postnummer}|${name}`, unit);
      for (const key of streetKeys(unit.address?.adresse, postnummer)) add(byStreet, `${postnummer}|${key}`, unit);
    }
  }
  return {
    match({ navn, adresse, postnummer }) {
      const at = (postnummer ?? "").trim();
      if (!/^\d{4}$/.test(at)) return { group: "not_found", units: [] };
      const name = clinicNameCore(navn);
      const streets = streetKeys(adresse, at);
      const named = name ? subByName.get(`${at}|${name}`) ?? [] : [];
      const sameStreet = named.filter((unit) => streetKeys(unit.address?.adresse, at).some((key) => streets.includes(key)));
      if (sameStreet.length === 1) return { group: "unique_sub_unit", units: sameStreet };
      if (named.length > 1) return { group: "multiple_sub_units", units: sameStreet.length > 1 ? sameStreet : named };
      if (named.length === 1) return { group: "name_and_postnummer", units: named };
      const main = name ? mainByName.get(`${at}|${name}`) ?? [] : [];
      if (main.length > 0) return { group: "main_unit_only", units: main };
      const neighbours = [...new Set(streets.flatMap((key) => byStreet.get(`${at}|${key}`) ?? []))];
      return neighbours.length > 0 ? { group: "same_street_only", units: neighbours } : { group: "not_found", units: [] };
    },
  };
}
