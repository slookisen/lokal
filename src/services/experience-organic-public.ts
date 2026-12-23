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

import { getDb as getMainDb } from "../database/init";
import { debioStatusShown } from "./debio-approval";
import {
  containsOrganicClaimOutsideNames, dropOrganicSentences, isOrganicWord, publicOrganicProducts, publicProductName,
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
 * Phrases with an organic word that say nothing about how the goods are made
 * (whale tours that teach «lokal økologi», a brewery that has «grown
 * organically»). Blanked like a name, for detection only.
 */
const OTHER_MEANING_PHRASES = ["lokal økologi", "rik økologi", "grown organically"];

/** The names and phrases that are no claim for this provider, null when it has a valid Debio status. */
function unverifiedNames(providerId: unknown, conn: Conn): string[] | null {
  if (!providerId) return OTHER_MEANING_PHRASES;
  try {
    const p = conn.prepare("SELECT navn, org_nr FROM experience_providers WHERE id = ?").get(providerId) as
      { navn?: string; org_nr?: string } | undefined;
    if (p && orgNumberVerified(p.org_nr)) return null;
    return p?.navn ? [p.navn, ...OTHER_MEANING_PHRASES] : OTHER_MEANING_PHRASES;
  } catch {
    return OTHER_MEANING_PHRASES;
  }
}

const slugWords = (s: string) => s.toLowerCase().replace(/æ/g, "ae").replace(/ø/g, "o").replace(/å/g, "a")
  .replace(/[^a-z0-9]+/g, "-").replace(/(^-|-$)/g, "");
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
  const kept = words.filter((w, i) => own.has(i) || !isOrganicWord(w));
  if (kept.length === words.length) return slug;
  while (kept.length && SLUG_CONNECTORS.has(kept[0]!)) kept.shift();
  while (kept.length && SLUG_CONNECTORS.has(kept[kept.length - 1]!)) kept.pop();
  return (kept.join("-") || "opplevelse") + tail;
}

/** The slug an experience of an unverified provider is shown under: the stored one when the shorter one is taken. */
function publicSlug(slug: string, names: readonly string[], conn: Conn): string {
  const shorter = organicFreeSlug(slug, names);
  if (shorter === slug) return slug;
  try {
    return conn.prepare("SELECT 1 FROM experiences WHERE slug = ?").get(shorter) ? slug : shorter;
  } catch {
    return slug;
  }
}

const TITLE_FIELDS = ["title", "title_no", "meeting_point"] as const;

function publicTitle(text: string, names: readonly string[]): string {
  if (!containsOrganicClaimOutsideNames(text, names)) return text;
  const cleaned = publicProductName(text, names);
  // «Produkt» is what is left of a title that was nothing but the claim.
  return cleaned === "Produkt" ? "Opplevelse" : cleaned;
}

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
  const listHit = [row.subcategory, row.activity_tags].some((t) => containsOrganicClaimOutsideNames(t));
  if (!slugHit && !listHit && !texts.some((t) => containsOrganicClaimOutsideNames(t))) return input;
  const names = unverifiedNames(row.provider_id, conn);
  if (!names) return input;
  const out: Row = { ...row };
  for (const f of TITLE_FIELDS) if (typeof row[f] === "string") out[f] = publicTitle(row[f] as string, names);
  if (typeof row.description === "string") out.description = dropOrganicSentences(row.description, names) || null;
  if (containsOrganicClaimOutsideNames(row.subcategory)) out.subcategory = null;
  if (containsOrganicClaimOutsideNames(row.activity_tags)) out.activity_tags = publicListJson(row.activity_tags as string, names);
  if (slugHit) out.slug = publicSlug(slug, names, conn);
  return out as T;
}

/**
 * The stored slugs that `slug` may be the organic-free form of. Also while the
 * provider is verified (the row is then shown under its stored slug), so a
 * link made before the status changed still leads to the page.
 */
export function storedSlugsForPublicSlug(slug: string, conn: Conn): string[] {
  const at = slug.lastIndexOf("--");
  if (at <= 0) return [];
  const rows = conn.prepare(
    `SELECT e.slug AS slug, p.navn AS navn FROM experiences e LEFT JOIN experience_providers p ON p.id = e.provider_id
      WHERE substr(e.slug, -length(@tail)) = @tail`,
  ).all({ tail: slug.slice(at) }) as Array<{ slug: string; navn: string | null }>;
  return rows.filter((r) => r.slug !== slug && organicFreeSlug(r.slug, r.navn ? [r.navn] : []) === slug).map((r) => r.slug);
}

const PROVIDER_TEXTS = ["about_text", "visit_text", "opening_hours_text"] as const;

/** An `experience_providers` row (whole, or the selected columns plus id) as public surfaces may show it. */
export function publicProviderRow<T extends object>(input: T, conn: Conn): T {
  const row = input as Row;
  const productsHit = typeof row.products === "string" && containsOrganicClaimOutsideNames(row.products);
  if (!productsHit && !PROVIDER_TEXTS.some((f) => containsOrganicClaimOutsideNames(row[f]))) return input;
  const names = unverifiedNames(row.id, conn);
  if (!names) return input;
  const out: Row = { ...row };
  for (const f of PROVIDER_TEXTS) if (typeof row[f] === "string") out[f] = dropOrganicSentences(row[f], names) || null;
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
  if (!containsOrganicClaimOutsideNames(text)) return text;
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
  return field === "title" || field === "meeting_point" ? publicTitle(text, names) : dropOrganicSentences(text, names);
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

/** The same for gårdssalg providers, whose `products` the search page reads. */
export function withheldProviderIds(terms: readonly string[], conn: Conn): string[] {
  if (!terms.some((t) => isOrganicWord(t))) return [];
  const rows = conn.prepare(`SELECT id, products FROM experience_providers WHERE ${maybeOrganicSql("products")}`).all() as Row[];
  return rows.filter((r) => publicProviderRow(r, conn).products !== r.products).map((r) => String(r.id));
}
