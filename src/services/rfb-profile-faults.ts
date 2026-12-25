// ─── What is visibly wrong with a producer profile (read-only) ──────────────
//
// A2A dev-request 2026-12-25-rfb-berikelse-etter-sok-og-feil. The enrichment job
// picks its work by what a profile LACKS; a profile with a menu as its text or a
// place in another part of the country counted as complete. These rules name such
// values, so the job can take them first. They only point: nothing is changed
// here, and the job still writes only what the producer's own site says.
//
//   text      the longer text is a menu, a shop's buttons, code or an internal note
//   summary   the same for the short text: the page's first line, its description
//             in Google, and what search and the AI answers quote
//   place     the address text has another postcode than the profile, or the
//             place is a town in another fylke than the postcode
//   no_place  no place, or a country instead of one
//   website   the address is a directory, a search or a social page, not the
//             producer's own site
//   products  the product list is only our own category names. «Honning» and «Egg»
//             are also what a small producer calls the goods, so they are no sign

import { isJunkDescription } from "./description-quality";
import { officialPoststedFylker, resolveKommuneFromPostnummer } from "./norway-postnummer";
import { isJunkSource } from "./profile-translations";
import { hostOf, isDirectoryHost } from "../routes/admin-agents-url-write";
import { classifyLocationCoherence } from "../routes/admin-agents-location-coherence";
import { isCategoryLabel } from "../utils/category-label";
import { isKnownDirectoryHost } from "./cross-source-validator";

export type ProfileFault = "text" | "summary" | "place" | "no_place" | "website" | "products";

export interface ProfileFaultFields {
  city: string | null;
  about: string | null;
  description: string | null;
  address: string | null;
  postal_code: string | null;
  website: string | null;
  products: string | null;
}

/** Search engines and social pages that the directory lists do not hold. */
const NOT_OWN_SITE = /(?:^|\.)(?:google|bing|linkedin|gulesider|1881|proff)\.(?:com|no)$/;
const ALSO_GOODS = /^(?:honning|egg)$/i;

/** Menu words as a site writes them: a capital first letter or all in capitals, and no comma after. */
const MENU_WORD = new RegExp(
  "(?<![\\p{L}\\d])(?:" +
    [
      "Hjem", "Heim", "Home", "Forsiden?", "Framside", "Hovedside", "Hovedmeny", "Meny", "Menu", "Om [Oo]ss", "Om [Mm]eg", "Om gården", "About", "Kontakt", "Contact",
      "Produkter", "Produkt", "Produsenter", "Butikk", "Butikken", "Nettbutikk", "Netthandel", "Shop", "Gårdsbutikken", "Gardsutsal", "Handlekurv", "Bestilling", "Login", "Logg inn",
      "Nyheter", "Nyhende", "Nyhetsbrev", "Siste nytt", "Hva skjer", "Galleri", "Bildegalleri", "Bilder", "Video", "Søk", "Priser", "Kurs", "Kokebok", "Oppskrifter", "Catering",
      "Overnatting", "Utleie", "Historie", "Utsalgssteder", "Levering", "Welcome", "English", "Facebook", "Instagram", "Linkedin", "Select Page", "Velg en side", "Les mer",
    ].flatMap((w) => [w, w.toUpperCase().replace("[OO]", "O").replace("[MM]", "M")]).join("|") +
    ")(?![\\p{L}\\d,])", "gu",
);
const MENU_WORDS_NEEDED = 4;
const SKIP_LINK = /(?<!\p{L})gå (?:direkte |rett )?til (?:hoved)?innhold/iu;

/**
 * A scraped menu stands first and has no sentence in it: before the first sentence ends, enough different
 * menu words, or the same three capitalised words twice (the menu for wide and for narrow screens).
 * looksLikeNavBoilerplate() is not used: it also flags short plain sentences and a name used twice.
 */
function opensWithMenu(text: string): boolean {
  const end = text.search(/[.!?](?=\s|$)/);
  const opening = (end < 0 ? text : text.slice(0, end)).slice(0, 400);
  if (new Set((opening.match(MENU_WORD) ?? []).map((w) => w.toLowerCase())).size >= MENU_WORDS_NEEDED) return true;
  const words = opening.split(/\s+/);
  const seen = new Map<string, number>();
  for (let i = 0; i + 3 <= words.length; i++) {
    const three = words.slice(i, i + 3);
    if (!three.every((w) => /^\p{Lu}/u.test(w))) continue;
    const key = three.join(" ");
    const before = seen.get(key);
    seen.set(key, i);
    if (before === undefined) continue;
    // Mostly small words in between: a sentence that says a long name twice.
    const between = words.slice(before + 3, i).filter((w) => /^\p{L}/u.test(w));
    if (between.filter((w) => /^\p{Ll}/u.test(w)).length <= between.length / 2) return true;
  }
  return false;
}

function unusable(text: string | null): boolean {
  const t = (text ?? "").replace(/\s+/g, " ").trim();
  return t !== "" && (SKIP_LINK.test(t) || isJunkDescription(t) || isJunkSource(t) || opensWithMenu(t));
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
  if (unusable(p.about)) faults.push("text");
  if (unusable(p.description)) faults.push("summary");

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

  const site = (p.website ?? "").trim();
  const website = site && !/^https?:\/\//i.test(site) ? `https://${site}` : site;
  const host = hostOf(website);
  if (host && (isDirectoryHost(website) || isKnownDirectoryHost(host) || NOT_OWN_SITE.test(host))) faults.push("website");

  const products = productRows(p.products);
  if (products.length > 0 && products.every(isCategoryLabel) && !products.every((g) => ALSO_GOODS.test(g.name.trim()))) faults.push("products");
  return faults;
}
