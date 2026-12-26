// ─── Organic claims on Opplevagent's public reads ───────────────────────────
// Daniel 2026-12-22: no producer is shown with «økologisk» that is not
// verified. Opplevagent's twin of organic-public.ts (A2A dev-request
// 2026-10-28-rfb-okologisk-merking-debio-register-og-tekstrevisjon, S6): the
// text rules are organic-claims.ts, applied to `experiences` and
// `experience_providers` rows. Read-side only: nothing here writes.
//
// This database has no Debio status of its own. A provider counts as verified
// when Rett fra Bonden has a producer with the same org number whose status
// is shown (debioStatusShown, the signal behind the badge there). No org
// number, no such producer or a failed read counts as not verified. A text
// without an organic word costs no database read.

import { createHash } from "crypto";
import { getDb as getMainDb } from "../database/init";
import { debioStatusShown } from "./debio-approval";
import {
  containsOrganicClaim, containsOrganicClaimOutsideNames, dropOrganicSentences, isOrganicWord, publicOrganicProducts, publicProductName,
} from "./organic-claims";

type Row = Record<string, unknown>;
/** The experiences database handle, always the caller's. */
type Conn = any;

function orgNumberVerified(orgNr: unknown): boolean {
  const digits = String(orgNr ?? "").replace(/\D/g, "");
  if (digits.length !== 9) return false;
  try {
    const main = getMainDb();
    const agents = main.prepare("SELECT id, debio_verified FROM agents WHERE org_nr = ? AND debio_verified = 1").all(digits) as
      Array<{ id: string; debio_verified: unknown }>;
    return agents.some((a) => debioStatusShown(a, main));
  } catch {
    return false;
  }
}

/**
 * Phrases with an organic word that say nothing about how the goods are made:
 * the ecology of a place (whale tours that teach «lokal økologi»), a brewery
 * that has «grown organically». «Økologi» alone stays a claim.
 */
const OTHER_MEANING = new RegExp(
  "(?<![\\p{L}])(?:(?:(?:lokal|rik|marin|maritim|arktisk|alpin)e?|fjordens|havets|sjøens|skogens|fjellets|elvas|elvens|naturens|øyas|øyenes|områdets|stedets)[^\\S\\n]+økologi(?:en)?" +
  "|gr(?:ow|own|ew|owing)[^\\S\\n]+organically)(?![\\p{L}])", "giu");

/** `names` plus the other-meaning phrases as `text` writes them: what is blanked before looking for a claim. */
const notClaims = (text: string, names: readonly string[]): string[] => [...names, ...(text.match(OTHER_MEANING) ?? [])];

const hasClaim = (text: unknown, names: readonly string[] = []): boolean =>
  typeof text === "string" && containsOrganicClaim(text) && containsOrganicClaimOutsideNames(text, notClaims(text, names));
const withoutClaims = (text: string, names: readonly string[]): string => dropOrganicSentences(text, notClaims(text, names));

/** The provider's own names when it has no valid Debio status, null when it has one. */
function unverifiedNames(providerId: unknown, conn: Conn): string[] | null {
  if (!providerId) return [];
  try {
    const p = conn.prepare("SELECT navn, org_nr FROM experience_providers WHERE id = ?").get(providerId) as
      { navn?: string; org_nr?: string } | undefined;
    if (p && orgNumberVerified(p.org_nr)) return null;
    return p?.navn ? [p.navn] : [];
  } catch {
    return [];
  }
}

const slugWords = (s: string) => s.toLowerCase().replace(/æ/g, "ae").replace(/ø/g, "o").replace(/å/g, "a")
  .replace(/[^a-z0-9]+/g, "-").replace(/(^-|-$)/g, "");
/** What follows the word in a certificate label: «Debio-godkjent», «økologisk sertifiserte». */
const LABEL_WORD = /^(?:sertifiser|godkjen|certified|approved)/i;
const SLUG_CONNECTORS = new Set(["og", "fra", "med", "av", "pa", "i", "hos", "til", "and", "from", "with", "of"]);

/**
 * An experience slug (`<words>--<id part>`) without its organic words. The
 * provider's own name, of two words or more, keeps its words.
 */
export function organicFreeSlug(slug: string, names: readonly string[] = []): string {
  const at = slug.lastIndexOf("--");
  const stem = at > 0 ? slug.slice(0, at) : slug;
  const tail = at > 0 ? slug.slice(at) : "";
  const words = stem.split("-");
  const own = new Set<number>();
  for (const name of names) {
    const part = slugWords(name).split("-");
    if (part.length < 2) continue;
    for (let i = 0; i + part.length <= words.length; i++) {
      if (part.every((w, k) => words[i + k] === w)) part.forEach((_, k) => own.add(i + k));
    }
  }
  const claim = words.map((w, i) => !own.has(i) && isOrganicWord(w));
  if (!claim.includes(true)) return slug;
  // «debio-godkjent» goes as one, and «ost-og-okologisk-og-brod» keeps one «og».
  const kept = words.filter((w, i) => !claim[i] && !(claim[i - 1] && !own.has(i) && LABEL_WORD.test(w)))
    .filter((w, i, all) => !(SLUG_CONNECTORS.has(w) && w === all[i - 1]));
  while (kept.length && SLUG_CONNECTORS.has(kept[0]!)) kept.shift();
  while (kept.length && SLUG_CONNECTORS.has(kept[kept.length - 1]!)) kept.pop();
  return (kept.join("-") || "opplevelse") + tail;
}

/** Every stored slug with the id part of `slug` (none: every slug without one), with its provider's name. */
function sameTail(slug: string, conn: Conn): Array<{ slug: string; names: string[] }> {
  const at = slug.lastIndexOf("--");
  const rows = conn.prepare(
    `SELECT e.slug AS slug, p.navn AS navn FROM experiences e LEFT JOIN experience_providers p ON p.id = e.provider_id
      WHERE ${at > 0 ? "substr(e.slug, -length(@tail)) = @tail" : "e.slug IS NOT NULL AND instr(e.slug, '--') = 0 AND @tail = ''"}`,
  ).all({ tail: at > 0 ? slug.slice(at) : "" }) as Array<{ slug: string; navn: string | null }>;
  return rows.map((r) => ({ slug: r.slug, names: r.navn ? [r.navn] : [] }));
}

/** The shorter slug with a mark of its own, for a row that cannot have the shorter one alone. */
function markedSlug(slug: string, shorter: string): string {
  const mark = createHash("sha256").update(slug).digest("hex").slice(0, 6);
  const at = shorter.lastIndexOf("--");
  return at > 0 ? `${shorter.slice(0, at)}-${mark}${shorter.slice(at)}` : `${shorter}-${mark}`;
}

/**
 * The slug an experience of an unverified provider is shown under. When the
 * shorter one is stored on another row, or another row shortens to it too,
 * the row gets a mark made from its own stored slug, so two experiences never
 * share an address.
 */
function publicSlug(slug: string, names: readonly string[], conn: Conn): string {
  const shorter = organicFreeSlug(slug, names);
  if (shorter === slug) return slug;
  try {
    const taken = sameTail(slug, conn).some((r) => r.slug !== slug && (r.slug === shorter || organicFreeSlug(r.slug, r.names) === shorter));
    return taken ? markedSlug(slug, shorter) : shorter;
  } catch {
    return slug;
  }
}

/**
 * The stored slugs that `slug` may be the organic-free form of. Also while the
 * provider is verified (the row is then shown under its stored slug), so a
 * link made before the status changed still leads to the page.
 */
export function storedSlugsForPublicSlug(slug: string, conn: Conn): string[] {
  return sameTail(slug, conn).filter((r) => {
    const shorter = organicFreeSlug(r.slug, r.names);
    return shorter !== r.slug && (shorter === slug || markedSlug(r.slug, shorter) === slug);
  }).map((r) => r.slug);
}

const TITLE_FIELDS = ["title", "title_no", "meeting_point"] as const;

/**
 * A title without its organic words. A title is a sentence about a visit and
 * often names a place, so only the words themselves go, with what belongs to
 * them («Debio-sertifiserte», «(økologiske)»): publicProductName would also
 * trim «Gård» off the end of a name.
 */
function publicTitle(text: string, names: readonly string[]): string {
  if (!hasClaim(text, names)) return text;
  // The rules for «ikke økologisk» are publicProductName's.
  if (/(?<![\p{L}])(?:ikke|ikkje|not|non)(?![\p{L}])/iu.test(text)) return titleOr(publicProductName(text, notClaims(text, names)));
  const protectedNames = notClaims(text, names).flatMap((n) => [n.trim(), n.split(/\s[—–]\s/u)[0]!.trim()]).filter((n) => /\S\s+\S/u.test(n))
    .sort((a, b) => b.length - a.length);
  // Own names are cut out first; the pieces between them are cleaned.
  let pieces = [{ text, own: false }];
  for (const n of protectedNames) {
    pieces = pieces.flatMap((p) => p.own ? [p] : p.text.split(n).flatMap((t, i) => i ? [{ text: n, own: true }, { text: t, own: false }] : [{ text: t, own: false }]));
  }
  const out = pieces.map((p) => p.own ? p.text : p.text
    .replace(/[\p{L}\p{N}]+(?:-[\p{L}\p{N}]+)*(?:\s+(?:sertifiser|godkjen|certified|approved)\p{L}*)?/giu, (w, at: number, all: string) => {
      const next = /^\s+[\p{L}\p{N}]+/u.exec(all.slice(at + w.length))?.[0] ?? "";
      if (!containsOrganicClaim(w + next) || !isOrganicWord(w)) return w;
      return w.split(/-|\s+/).filter((part) => !isOrganicWord(part) && !/^(?:ø|bio)$/i.test(part) && !LABEL_WORD.test(part) && !/^(?:merk|dynami)/i.test(part)).join("-");
    })).join("")
    .replace(/\(\s*[,/]?\s*\)/g, "").replace(/\(\s+/g, "(").replace(/\s+\)/g, ")").replace(/\s+([,.;:!?])/g, "$1").replace(/([,;:])(?:\s*[,;:])+/g, "$1")
    .replace(/(?<![\p{L}])(og|and|eller|or|med|with|fra|from)(\s+(?:og|and|eller|or))+(?![\p{L}])/giu, "$1").replace(/\s{2,}/g, " ")
    .replace(/^(?:[\s,;:/&+|–—-]|(?:og|and|eller|or)(?![\p{L}]))+/iu, "").replace(/(?:[\s,;:/&+|–—-]|(?<![\p{L}])(?:og|and|eller|or|med|with|fra|from|av|of))+$/iu, "");
  return titleOr(/^\p{Lu}/u.test(text.trim()) ? out.charAt(0).toUpperCase() + out.slice(1) : out);
}

/** «Produkt» or nothing is what is left of a title that was nothing but the claim. */
const titleOr = (title: string): string => (/\p{L}/u.test(title) && title !== "Produkt" ? title : "Opplevelse");

/**
 * An `experiences` row (whole, or the selected columns plus provider_id) as
 * public surfaces may show it. A copy when something is withheld, otherwise
 * the same object.
 */
export function publicExperienceRow<T extends object>(input: T, conn: Conn): T {
  const row = input as Row;
  const texts = [row.title, row.title_no, row.meeting_point, row.description];
  const slug = typeof row.slug === "string" ? row.slug : "";
  const slugHit = slug !== "" && organicFreeSlug(slug) !== slug;
  const listHit = [row.subcategory, row.activity_tags].some((t) => hasClaim(t));
  if (!slugHit && !listHit && !texts.some((t) => hasClaim(t))) return input;
  const names = unverifiedNames(row.provider_id, conn);
  if (!names) return input;
  const out: Row = { ...row };
  for (const f of TITLE_FIELDS) if (typeof row[f] === "string") out[f] = publicTitle(row[f] as string, names);
  if (typeof row.description === "string") out.description = withoutClaims(row.description, names) || null;
  if (hasClaim(row.subcategory)) out.subcategory = null;
  if (hasClaim(row.activity_tags)) out.activity_tags = publicListJson(row.activity_tags as string, names);
  if (slugHit) out.slug = publicSlug(slug, names, conn);
  return out as T;
}

const PROVIDER_TEXTS = ["about_text", "visit_text", "opening_hours_text"] as const;

/** An `experience_providers` row (whole, or the selected columns plus id) as public surfaces may show it. */
export function publicProviderRow<T extends object>(input: T, conn: Conn): T {
  const row = input as Row;
  const productsHit = typeof row.products === "string" && hasClaim(row.products);
  if (!productsHit && !PROVIDER_TEXTS.some((f) => hasClaim(row[f]))) return input;
  const names = unverifiedNames(row.id, conn);
  if (!names) return input;
  const out: Row = { ...row };
  for (const f of PROVIDER_TEXTS) if (typeof row[f] === "string") out[f] = withoutClaims(row[f] as string, names) || null;
  if (productsHit) out.products = publicListJson(row.products as string, names);
  return out as T;
}

/** A stored JSON list (products, activity tags) without organic words; null when it is not a list. */
function publicListJson(json: string, names: readonly string[]): string | null {
  try {
    const list = JSON.parse(json);
    return Array.isArray(list) ? JSON.stringify(publicOrganicProducts(list, names)) : null;
  } catch {
    return null;
  }
}

/** A published translation of an experience or provider field («» when nothing is left). */
export function publicExperienceTranslation(entityType: string, entityId: string, field: string, text: string, conn: Conn): string {
  if (!hasClaim(text)) return text;
  let providerId: unknown = entityId;
  if (entityType === "experience") {
    try {
      providerId = (conn.prepare("SELECT provider_id FROM experiences WHERE id = ?").get(entityId) as { provider_id?: unknown } | undefined)?.provider_id;
    } catch {
      providerId = null;
    }
  }
  const names = unverifiedNames(providerId, conn);
  if (!names) return text;
  return field === "title" || field === "meeting_point" ? publicTitle(text, names) : withoutClaims(text, names);
}

// The letters every organic word has one of (MAYBE_ORGANIC in organic-claims.ts); LIKE folds ASCII only.
const maybeOrganicSql = (col: string) =>
  `(${["kolog", "øko", "Øko", "ØKO", "ø-merk", "Ø-merk", "ømerk", "Ømerk", "ØMERK", "organi", "dynam", "demeter", "debio"]
    .map((w) => `${col} LIKE '%${w}%'`).join(" OR ")})`;

/**
 * Ids a search for an organic word must not return: the word stands in stored
 * text the public row withholds. Empty for a search without an organic word.
 */
export function withheldExperienceIds(terms: readonly string[], conn: Conn): string[] {
  if (!terms.some((t) => isOrganicWord(t))) return [];
  const text = "COALESCE(title,'') || ' ' || COALESCE(title_no,'') || ' ' || COALESCE(description,'') || ' ' || COALESCE(subcategory,'')";
  const rows = conn.prepare(
    `SELECT id, provider_id, title, title_no, description, subcategory FROM experiences WHERE ${maybeOrganicSql(`(${text})`)}`,
  ).all() as Row[];
  return rows.filter((r) => {
    const shown = publicExperienceRow(r, conn);
    return (["title", "title_no", "description", "subcategory"] as const).some((f) => shown[f] !== r[f]);
  }).map((r) => String(r.id));
}

/**
 * The same for gårdssalg providers, whose `products` the search page reads. A
 * search for the provider's own name (two words or more, all of them in it)
 * still finds it: the name is shown as it is.
 */
export function withheldProviderIds(terms: readonly string[], conn: Conn): string[] {
  if (!terms.some((t) => isOrganicWord(t))) return [];
  const rows = conn.prepare(`SELECT id, navn, products FROM experience_providers WHERE ${maybeOrganicSql("products")}`).all() as Row[];
  const inName = (navn: unknown) => terms.length > 1 && terms.every((t) => String(navn ?? "").toLowerCase().includes(t.toLowerCase()));
  return rows.filter((r) => !inName(r.navn) && publicProviderRow(r, conn).products !== r.products).map((r) => String(r.id));
}
