// ─── What is visibly wrong with a producer profile (read-only) ──────────────
//
// A2A dev-request 2026-12-25-rfb-berikelse-etter-sok-og-feil. The enrichment job
// picks its work by what a profile LACKS; a profile with a menu as its text or a
// place in another part of the country counted as complete. These rules name such
// values, so the job can take them first. They only point: nothing is changed
// here, and the job still writes only what the producer's own site says.
//
// Every rule reuses the check that already guards the write or the page:
//   text      the text is a menu, a shop's buttons, code or an internal note
//   place     the address text has another postcode than the profile, or the
//             place is a town in another fylke than the postcode
//   no_place  no place, or a country instead of one
//   website   the address is a directory, a search or a social page, not the
//             producer's own site
//   products  the product list is only our own category names

import { isJunkDescription } from "./description-quality";
import { officialPoststedFylker, resolveKommuneFromPostnummer } from "./norway-postnummer";
import { isJunkSource } from "./profile-translations";
import { looksLikeNavBoilerplate } from "./search-enrich";
import { hostOf, isDirectoryHost } from "../routes/admin-agents-url-write";
import { classifyLocationCoherence } from "../routes/admin-agents-location-coherence";
import { isCategoryLabel } from "../utils/category-label";
import { isKnownDirectoryHost } from "./cross-source-validator";

export type ProfileFault = "text" | "place" | "no_place" | "website" | "products";

export interface ProfileFaultFields {
  city: string | null;
  about: string | null;
  address: string | null;
  postal_code: string | null;
  website: string | null;
  products: string | null;
}

const COUNTRY = /^(?:norge|noreg|norway)$/i;

/** Names and prices of a stored product list; [] when it is empty or not a list of products. */
function productRows(raw: string | null): Array<{ name: string; hasPrice: boolean }> {
  try {
    const list: unknown = JSON.parse(raw ?? "");
    if (!Array.isArray(list)) return [];
    return list.map((p) => (typeof p === "string" ? { name: p } : (p ?? {})) as { name?: unknown; price?: unknown })
      .filter((p) => typeof p.name === "string" && p.name.trim() !== "")
      .map((p) => ({ name: String(p.name), hasPrice: p.price !== undefined && p.price !== null && String(p.price).trim() !== "" }));
  } catch {
    return [];
  }
}

/** PURE (reads only the bundled postcode register). */
export function profileFaults(p: ProfileFaultFields): ProfileFault[] {
  const faults: ProfileFault[] = [];
  const about = (p.about ?? "").trim();
  if (about && (isJunkDescription(about) || looksLikeNavBoilerplate(about) || isJunkSource(about))) faults.push("text");

  const city = (p.city ?? "").trim();
  if (!city || COUNTRY.test(city)) faults.push("no_place");
  else {
    const v = classifyLocationCoherence({ address: p.address, postal_code: p.postal_code, city });
    // A hamlet is in no register, and a neighbouring town is no error: only a town the register knows, in another fylke.
    const cityFylker = officialPoststedFylker().get(city.toUpperCase()) ?? [];
    const elsewhere = cityFylker.length > 0 && v.classes.includes("city_mismatch") && v.expected_city.some((e) => {
      const k = resolveKommuneFromPostnummer(e.postnummer);
      return "fylke" in k && !cityFylker.includes(k.fylke);
    });
    if (v.classes.includes("postnummer_mismatch") || elsewhere) faults.push("place");
  }

  const website = (p.website ?? "").trim();
  if (website && (isDirectoryHost(website) || isKnownDirectoryHost(hostOf(website)))) faults.push("website");

  const products = productRows(p.products);
  if (products.length > 0 && products.every(isCategoryLabel)) faults.push("products");
  return faults;
}
