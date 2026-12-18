/**
 * A profile that is made because its producer asked for one through «Vi lager
 * profilen for deg» (A2A dev-request 2026-12-18-cs-profilforesporsler-rutinen-
 * lager-profilen). The customer-service routine makes it with
 * POST /admin/agents/register and this `source`; the queue itself
 * (services/profile-requests.ts) still makes nothing.
 *
 * Daniel's condition for the routine making a public profile on its own is
 * that the business stands in Brønnøysundregistrene and deals in food. The
 * register route enforces the part of it a server can check, for this source
 * only, before anything is written:
 *   - `org_nr` is a nine-digit number, and the profile is for Rett fra Bonden;
 *   - the unit exists in Enhetsregisteret and is active (not bankrupt, not
 *     being wound up, not deleted);
 *   - one of its NACE codes is among the food codes the nightly harvest reads
 *     (BRREG_DISCOVERY_NACE_CODES).
 * Enhetsregisteret not answering is not «no such unit»: nothing is registered
 * then either, and the answer says which of the two it was.
 *
 * Without a website the unit must also carry a production code, not only
 * shop trade (47.x) or 01.489 (livestock not named elsewhere): nothing else
 * shows that it makes food.
 *
 * A wrong org.nr that happens to be another active food business is caught by
 * a coarse guard: the profile's name must share a word with the unit's name,
 * and its place must be the unit's poststed or kommune.
 *
 * What the server cannot check stays with the routine: that the request's name
 * and place point at exactly this unit and no other, and that the business's
 * own website, when it has one, shows food sold directly.
 */
import { lookupBrregEnhet, type BrregEnhetLookup } from "./brreg-client";
import { BRREG_DISCOVERY_NACE_CODES } from "./brreg-discovery-candidates";

/**
 * Stored as the tag `source:<value>`, so these profiles can be counted and
 * taken down together. Also the one source the register route accepts without
 * a website.
 */
export const PROFILE_REQUEST_REGISTER_SOURCE = "cs-profilforesporsel";

export type ProfileRequestUnitVerdict =
  | { ok: true; orgNr: string; foodCode: string; producerCode: boolean; nace: string[]; navn: string | null; poststed: string | null; kommune: string | null }
  | { ok: false; status: 422; reason: "not_found" | "not_active" | "not_a_food_code"; nace: string[] }
  | { ok: false; status: 502; reason: "registry_unavailable"; nace: string[] };

type RegistryLookup = (orgNr: string) => Promise<BrregEnhetLookup>;
const liveLookup: RegistryLookup = (orgNr) => lookupBrregEnhet(orgNr);
let registryLookup: RegistryLookup = liveLookup;

/** Tests replace the Enhetsregisteret lookup (no network); null restores it. */
export function __setProfileRequestRegistryLookupForTesting(fn: RegistryLookup | null): void {
  registryLookup = fn ?? liveLookup;
}

/**
 * A `source` that is this source written slightly wrong (stray space, other
 * case). It would otherwise register as an ordinary source: no registry check,
 * and a tag nobody counts. The route refuses it.
 */
export function isProfileRequestSourceNearMiss(v: unknown): boolean {
  return typeof v === "string" && v !== PROFILE_REQUEST_REGISTER_SOURCE
    && v.trim().toLowerCase() === PROFILE_REQUEST_REGISTER_SOURCE;
}

/** Nine digits, nothing else. */
export function isProfileRequestOrgNr(v: unknown): v is string {
  return typeof v === "string" && /^\d{9}$/.test(v);
}

/** The registry part of the rule, for one org.nr. Never throws. */
export async function judgeProfileRequestUnit(orgNr: string): Promise<ProfileRequestUnitVerdict> {
  let unit: BrregEnhetLookup;
  try {
    unit = await registryLookup(orgNr);
  } catch {
    unit = { kind: "error" };
  }
  if (unit.kind === "error") return { ok: false, status: 502, reason: "registry_unavailable", nace: [] };
  if (unit.kind === "not_found") return { ok: false, status: 422, reason: "not_found", nace: [] };
  if (!unit.active) return { ok: false, status: 422, reason: "not_active", nace: unit.nace };
  const foodCodes = unit.nace.filter((c) => BRREG_DISCOVERY_NACE_CODES.includes(c));
  if (!foodCodes.length) return { ok: false, status: 422, reason: "not_a_food_code", nace: unit.nace };
  // A production code before a shop-trade or 01.489 one, when the unit has both.
  const producer = foodCodes.find((c) => !isCodeWithoutProductionEvidence(c));
  return {
    ok: true, orgNr: unit.orgNr, foodCode: producer ?? foodCodes[0], producerCode: producer !== undefined,
    nace: unit.nace, navn: unit.navn, poststed: unit.poststed, kommune: unit.kommune,
  };
}

/** «Husdyrhold ikke nevnt annet sted»: kennels and the like carry it too. */
export const UNSPECIFIED_LIVESTOCK_CODE = "01.489";

/**
 * The accepted food codes that do not by themselves show that the unit makes
 * food: 47.x is shop trade (47.220 meat shops, 47.270 other food shops; the
 * unit sells food), and 01.489 is livestock not named elsewhere (it need not
 * be food at all). With a website the routine's content check settles the
 * question; without one nothing does, so the route refuses a unit whose only
 * food codes are of this kind when there is no website.
 */
export function isCodeWithoutProductionEvidence(code: string): boolean {
  return code.startsWith("47.") || code === UNSPECIFIED_LIVESTOCK_CODE;
}

/** The refusal's `reason` for such a unit: 01.489 is named when the unit has it. */
export function noProducerCodeReason(nace: string[]): "livestock_code_without_website" | "shop_code_without_website" {
  return nace.includes(UNSPECIFIED_LIVESTOCK_CODE) ? "livestock_code_without_website" : "shop_code_without_website";
}

const NAME_NOISE = new Set(["as", "asa", "enk", "da", "ans", "sa", "ba", "nuf", "og", "ved", "gård", "gard", "gården", "garden"]);
const words = (v: unknown): string[] =>
  String(v ?? "").toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);
const nameWords = (v: unknown): string[] => words(v).filter((w) => w.length >= 2 && !NAME_NOISE.has(w));
const subset = (a: string[], b: string[]): boolean => a.length > 0 && a.every((w) => b.includes(w));

/**
 * Do the profile's name and place belong to the unit that was looked up?
 * Name: at least one word in common, company forms and «gård» aside. Place:
 * the same words as the unit's poststed or kommune, or all the words of the
 * shorter one («Bø» for «BØ I TELEMARK»). Both must hold.
 */
export function profileRequestUnitFitsProfile(
  unit: { navn: string | null; poststed: string | null; kommune: string | null },
  name: unknown,
  city: unknown,
): boolean {
  const unitName = nameWords(unit.navn);
  const nameFits = nameWords(name).some((w) => unitName.includes(w));
  const place = words(city);
  const placeFits = [unit.poststed, unit.kommune].some((p) => {
    const pw = words(p);
    return subset(place, pw) || subset(pw, place);
  });
  return nameFits && placeFits;
}

/**
 * The profile's text when the caller sends none. Every other source gets
 * «Oppdaget via <source>» there; a producer who asked for the profile gets a
 * link to it, so this one is a plain sentence.
 *
 * Wording approved by Daniel 2026-12-18. «fra» on purpose: «i» or «på»
 * depends on the place name (i Lom, på Lesja) and cannot be worked out here.
 * «matprodusent»: without a website of its own (a listing page is not one) the
 * unit has a production code (the route refuses a unit with only shop-trade
 * codes or 01.489 there);
 * with a website the routine's content check requires food the business makes
 * itself before it registers.
 */
export function profileRequestDefaultDescription(name: string, city: string): string {
  return `${String(name).trim()} er en matprodusent fra ${String(city).trim()}.`;
}
