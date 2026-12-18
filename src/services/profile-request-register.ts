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
 * What the server cannot check stays with the routine: that the request's name
 * and place point at exactly this unit, and that the business's own website,
 * when it has one, shows food sold directly.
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
  | { ok: true; orgNr: string; foodCode: string; nace: string[]; navn: string | null; poststed: string | null; kommune: string | null }
  | { ok: false; status: 422; reason: "not_found" | "not_active" | "not_a_food_code"; nace: string[] }
  | { ok: false; status: 502; reason: "registry_unavailable"; nace: string[] };

type RegistryLookup = (orgNr: string) => Promise<BrregEnhetLookup>;
const liveLookup: RegistryLookup = (orgNr) => lookupBrregEnhet(orgNr);
let registryLookup: RegistryLookup = liveLookup;

/** Tests replace the Enhetsregisteret lookup (no network); null restores it. */
export function __setProfileRequestRegistryLookupForTesting(fn: RegistryLookup | null): void {
  registryLookup = fn ?? liveLookup;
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
  const foodCode = unit.nace.find((c) => BRREG_DISCOVERY_NACE_CODES.includes(c));
  if (!foodCode) return { ok: false, status: 422, reason: "not_a_food_code", nace: unit.nace };
  return { ok: true, orgNr: unit.orgNr, foodCode, nace: unit.nace, navn: unit.navn, poststed: unit.poststed, kommune: unit.kommune };
}

/**
 * The profile's text when the caller sends none. Every other source gets
 * «Oppdaget via <source>» there; a producer who asked for the profile gets a
 * link to it, so this one is a plain sentence.
 */
export function profileRequestDefaultDescription(name: string, city: string): string {
  return `${String(name).trim()} holder til i ${String(city).trim()}.`;
}
