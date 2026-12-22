// ─── Brreg name-hit address guard ───────────────────────────────────────────
// dev-request 2026-10-06-rfb-brreg-navnetreff-feil-adresse, Mål 3.
//
// Snill Bie (Bømlo) got the address of an unrelated Brreg company
// (SNILLE AATEIGEN, 920331076, Fåberg) through a plain NAME hit. A Brreg
// address found by name only is written when the company is demonstrably the
// producer's own:
//   1. the hit's org.nr equals the producer's stored org.nr (linked), or
//   the hit carries the producer's EXACT name (confidence 1.0, only the
//   company-form suffix may differ) and is the only hit that does, AND
//   2. the postal codes are identical, or
//   3. the company's fylke is exactly the producer's fylke (strict: one of
//      the 15 canonical 2024 fylker on both sides, fylkerStrictlyEqual() —
//      sibling fylker of the 2020-2023 merged fylker such as Buskerud vs
//      Østfold, Vestfold vs Telemark or Troms vs Finnmark do NOT count), or
// The name rule and the refusal below are from dev-request 2026-12-22-rfb-
// feil-adresser-fra-navnesok: 51 producers were found more than 60 km from
// where they are, most of them with the address of an unrelated company or
// person that a Brreg name search returned. "Same first word + same postal
// code" (confidence 0.95) is two different farms on the same road, and two
// companies with the same name in one county are a coin toss. A producer with
// no postal code and no place on record is refused as "no_producer_location"
// (it used to be accepted as "nothing to contradict"): with nothing to compare
// against, a name is all the evidence there is, and that is what went wrong.
// Fylke per side (rule 3): the place name via cityToFylke() first; when that
// table does not know the place, the fylke of that side's postal code
// (postnummer -> kommune -> fylke, resolveKommuneFromPostnummer()). Only a
// valid 4-digit code that resolves counts; needs_review gives no fylke.
// When the producer has BOTH a place and a postal code that resolve to
// different fylker, the producer's own location contradicts itself and
// nothing can be verified against it: rejected as "unverifiable" (the place
// does not silently win).
// Anything else — including "could not tell" — is rejected and the caller logs
// the reason. A rejected hit costs nothing: the caller falls back to the
// Google address exactly as if Brreg had no hit.
//
// PURE: no I/O. The caller passes already-loaded values.

import { cityToFylke, fylkerStrictlyEqual } from "./norway-fylke";
import { resolveKommuneFromPostnummer } from "./norway-postnummer";

export interface BrregAddressGuardInput {
  /** Org.nr stored on the producer (agents.org_nr), if any. */
  producerOrgNr?: string | null;
  producerPostal?: string | null;
  /** Producer's place name (agents.city / knowledge city), if any. */
  producerCity?: string | null;
  hitOrgNr?: string | null;
  hitPostal?: string | null;
  hitPoststed?: string | null;
  /** BrregHit.confidence — 1.0 is the producer's exact name. Absent = not exact. */
  hitNameConfidence?: number | null;
  /** BrregHit.exact_ties — hits in the same answer with the exact name. Absent = not known to be unique. */
  hitExactTies?: number | null;
}

export interface BrregAddressGuardVerdict {
  accept: boolean;
  reason:
    | "org_nr_linked"
    | "same_postal"
    | "same_fylke"
    | "name_not_exact"
    | "name_ambiguous"
    | "no_producer_location"
    | "fylke_mismatch"
    | "unverifiable";
}

const digits = (s: string | null | undefined): string => (s || "").replace(/\D/g, "");

/** Fylke of a 4-digit postal code, or null when invalid/unknown (needs_review). */
function postalFylke(postal: string): string | null {
  if (!/^\d{4}$/.test(postal)) return null;
  const r = resolveKommuneFromPostnummer(postal);
  return "fylke" in r ? r.fylke : null;
}

export function checkBrregNameHitAddress(i: BrregAddressGuardInput): BrregAddressGuardVerdict {
  const pOrg = digits(i.producerOrgNr);
  const hOrg = digits(i.hitOrgNr);
  if (pOrg.length === 9 && pOrg === hOrg) return { accept: true, reason: "org_nr_linked" };

  // Not linked by org.nr: the name itself must be the producer's, and only one
  // company may carry it.
  if (i.hitNameConfidence !== 1) return { accept: false, reason: "name_not_exact" };
  if (i.hitExactTies !== 1) return { accept: false, reason: "name_ambiguous" };

  const pPostal = (i.producerPostal || "").trim();
  const hPostal = (i.hitPostal || "").trim();
  if (/^\d{4}$/.test(pPostal) && pPostal === hPostal) return { accept: true, reason: "same_postal" };

  // Nothing on record to check the hit against: not written (see the header).
  if (!/^\d{4}$/.test(pPostal) && !(i.producerCity || "").trim()) {
    return { accept: false, reason: "no_producer_location" };
  }

  const pCityFylke = cityToFylke(i.producerCity);
  const pPostalFylke = postalFylke(pPostal);
  if (pCityFylke && pPostalFylke && !fylkerStrictlyEqual(pCityFylke, pPostalFylke)) {
    return { accept: false, reason: "unverifiable" };
  }
  const pFylke = pCityFylke ?? pPostalFylke;
  const hFylke = cityToFylke(i.hitPoststed) ?? postalFylke(hPostal);
  if (pFylke && hFylke) {
    return fylkerStrictlyEqual(pFylke, hFylke)
      ? { accept: true, reason: "same_fylke" }
      : { accept: false, reason: "fylke_mismatch" };
  }
  return { accept: false, reason: "unverifiable" };
}
