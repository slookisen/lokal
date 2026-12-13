// ─── Product variant names: stored form and the «Finnes i: …» line (PURE) ───
//
// dev-request 2026-11-21-rfb-produktimport-lagerstatus-og-fullstendighet,
// point 2. A shop's variants (sizes, models: «Bivoksark XL» B1–B9) are never
// separate products; they are listed on the product as
// «Finnes i: B1, B2, B3» / «Available in: B1, B2, B3», at most ten names,
// then «og N til» / «and N more». The list is recomputed on every fetch
// (owner import and the weekly auto-sync). The caller escapes for HTML.

/** At most this many names are shown; the rest are counted («og N til»). */
export const VARIANT_LIST_MAX_SHOWN = 10;

/** Hard cap on how many names are stored (a shop with hundreds of variants). */
export const VARIANT_NAMES_MAX_STORED = 100;

/** A clean list of variant names from any stored value; [] when it is not a list of text. */
export function variantNamesOf(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const v of value) {
    if (typeof v !== "string") continue;
    const n = v.replace(/\s+/g, " ").trim();
    if (!n || seen.has(n.toLowerCase())) continue;
    seen.add(n.toLowerCase());
    out.push(n);
    if (out.length >= VARIANT_NAMES_MAX_STORED) break;
  }
  return out;
}

/** The DB form (product_import_candidates.variant_names_json): a JSON array of ≥ 2 names, else null. */
export function variantNamesToJson(names: readonly string[] | undefined | null): string | null {
  const clean = variantNamesOf(names);
  return clean.length >= 2 ? JSON.stringify(clean) : null;
}

/** Read the DB form back; undefined for NULL, bad JSON or fewer than 2 names. */
export function variantNamesFromJson(json: string | null | undefined): string[] | undefined {
  if (!json) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    return undefined;
  }
  const clean = variantNamesOf(parsed);
  return clean.length >= 2 ? clean : undefined;
}

/**
 * «Finnes i: a, b, c» (nb) / «Available in: a, b, c» (en). More than ten
 * names: the first ten, then « og N til» / « and N more». null for fewer
 * than 2 names (a single variant is not a list). Plain text: escape it.
 */
export function formatVariantList(names: readonly string[] | undefined | null, lang: "nb" | "en"): string | null {
  const clean = variantNamesOf(names);
  if (clean.length < 2) return null;
  const shown = clean.slice(0, VARIANT_LIST_MAX_SHOWN).join(", ");
  const rest = clean.length - VARIANT_LIST_MAX_SHOWN;
  if (lang === "en") return `Available in: ${shown}${rest > 0 ? ` and ${rest} more` : ""}`;
  return `Finnes i: ${shown}${rest > 0 ? ` og ${rest} til` : ""}`;
}
