/**
 * Old pages of Opplevagent that have a new one (A2A dev-request 2026-12-26-
 * opplevagent-gamle-sider-nytt-design-og-videresending, G1), behind
 * OPPLEVAGENT_GAMLE_SIDER_VIDERE_ENABLED, off by default and read on every call.
 *
 * A producer of drinks can have two pages: the profile under
 * /kategori/gardssalg/produsent/, and what the harvest made of the same place,
 * a row in `experiences` («Omvisning og ølsmaking») with a page of its own and
 * one for its provider under /tilbyder/. While the switch is on:
 *
 *   - an experience whose provider has a profile is not listed anywhere: not on
 *     a page, in the sitemap, in the counts, in the API, MCP or A2A. The profile
 *     is there instead. The two are tied by the provider's id, never by name.
 *   - the old addresses lead to the profile, those of a municipality with no
 *     other experiences too.
 *
 * Nothing is written to the database. The click links (/ut/…) and «Veien dit»
 * keep working for these rows, for a page somebody has open.
 */
import { getDb } from "../database/db-factory";
import { storedSlugsForPublicSlug } from "./experience-organic-public";
import { gardssalgVisibleSql } from "./gardssalg-visibility";

export const OPPLEVAGENT_GAMLE_SIDER_FLAG = "OPPLEVAGENT_GAMLE_SIDER_VIDERE_ENABLED";

/** Not opened by the secret preview: lists and counts are kept between requests, and one browser would change everybody's. */
export function isGamleSiderVidereEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const v = (env[OPPLEVAGENT_GAMLE_SIDER_FLAG] || "").trim().toLowerCase();
  return v === "1" || v === "true";
}

/** The providers with a profile, as getGardssalgProviderBySlug() finds them. The column names are this table's own. */
const medProfil = (): string => `${gardssalgVisibleSql("web")} AND slug IS NOT NULL AND slug != ''`;

/**
 * « AND …», to put after the rule for what is published; "" while the switch is
 * off. `providerId`: the column with the experience's provider.
 */
export function utenDobleSql(providerId = "e.provider_id"): string {
  if (!isGamleSiderVidereEnabled()) return "";
  return ` AND NOT EXISTS (SELECT 1 FROM experience_providers WHERE id = ${providerId} AND ${medProfil()})`;
}

const profilePath = (slug: string): string => `/kategori/gardssalg/produsent/${encodeURIComponent(slug)}`;

/** The profile an experience's page leads to, or null. Also for one that is no longer published: its address has been. */
export function profilForOpplevelse(slug: string): string | null {
  if (!slug || !isGamleSiderVidereEnabled()) return null;
  const db = getDb("experiences");
  const find = db.prepare(
    `SELECT slug FROM experience_providers WHERE id = (SELECT e.provider_id FROM experiences e WHERE e.slug = ?) AND ${medProfil()}`);
  let row = find.get(slug) as { slug: string } | undefined;
  // The page's address may lack an organic word the stored one has.
  if (!row) for (const stored of storedSlugsForPublicSlug(slug, db)) row ??= find.get(stored) as { slug: string } | undefined;
  return row ? profilePath(row.slug) : null;
}

/** The profile a provider's page leads to, by the provider's address or id, or null. */
export function profilForTilbyder(slugOrId: string): string | null {
  if (!slugOrId || !isGamleSiderVidereEnabled()) return null;
  const row = getDb("experiences").prepare(
    `SELECT slug FROM experience_providers WHERE (slug = @v OR id = @v) AND ${medProfil()}`).get({ v: slugOrId }) as { slug: string } | undefined;
  return row ? profilePath(row.slug) : null;
}

/**
 * Where the page of a municipality leads when all it listed has a profile: to
 * the profile, or to `alle` when there are several. Null when it listed nothing
 * of the kind. `same`: how two names of a place are compared. `published`: the
 * rule for what is published (PUBLISH_GATE_SQL), on `e` and `p`.
 */
export function profilForKommune(kommune: string, alle: string, same: (name: string) => string, published: string, category?: string): string | null {
  if (!kommune || !isGamleSiderVidereEnabled()) return null;
  const rows = getDb("experiences").prepare(
    `SELECT DISTINCT e.kommune AS kommune, p.slug AS slug
       FROM experiences e JOIN experience_providers p ON p.id = e.provider_id
      WHERE e.kommune IS NOT NULL AND (@category IS NULL OR e.category = @category) AND ${published}
        AND p.id IN (SELECT id FROM experience_providers WHERE ${medProfil()})`,
  ).all({ category: category ?? null }) as Array<{ kommune: string; slug: string }>;
  const slugs = new Set(rows.filter((r) => same(r.kommune) === same(kommune)).map((r) => r.slug));
  return slugs.size === 0 ? null : slugs.size === 1 ? profilePath([...slugs][0]) : alle;
}
