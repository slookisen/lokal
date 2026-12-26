/**
 * Where an old address on Opplevagent leads when its page was taken down for not
 * being about an experience: a shop, a bakery, a place to eat (A2A dev-request
 * 2026-12-26-opplevagent-gaa-ut-andre-opplevelser, U0).
 *
 * Such a row is hidden through POST /admin/experiences-data-corrections with the
 * reason `not_an_experience`. The source of that correction decides the rest:
 *
 *   - the shop's own page on Rett fra Bonden: the old address leads there.
 *   - anything else: it leads to the list of experiences.
 *
 * Nothing leads anywhere before a row is hidden with that reason, and the page is
 * back at its address when the row is shown again. Rows hidden for another reason
 * answer 404 as before, and so does everything from a provider that is itself
 * taken down (one that asked to be removed, or is no longer in business).
 */
import { getDb } from "../database/db-factory";
import { storedSlugsForPublicSlug } from "./experience-organic-public";

export const NOT_AN_EXPERIENCE = "not_an_experience";
export const ALLE_OPPLEVELSER = "/opplevelser";

/** The only pages on another site an old address may lead to. */
const RFB_PROFILE = /^https:\/\/(?:www\.)?rettfrabonden\.com\/produsent\/[a-z0-9]+(?:-[a-z0-9]+)*$/;

const HIDDEN = `e.catalog_hidden = 1 AND e.hidden_reason = '${NOT_AN_EXPERIENCE}'
   AND NOT EXISTS (SELECT 1 FROM experience_providers o WHERE o.id = e.provider_id AND (COALESCE(o.catalog_hidden, 0) = 1 OR COALESCE(o.brreg_active, 0) <> 1))`;

/** The source given when the row was hidden the last time; not one that was taken back. */
const SOURCE = `(SELECT c.source_url FROM experience_data_corrections c
   WHERE c.experience_id = e.id AND c.field = 'visibility' AND c.action = 'hide' AND c.reverted_at IS NULL
   ORDER BY c.applied_at DESC, c.rowid DESC LIMIT 1)`;

/** Null when there is no such row; the shop's page when all that have one agree on it; else the list. */
function target(rows: Array<{ source: string | null }>): string | null {
  if (rows.length === 0) return null;
  const pages = new Set(rows.map((r) => (r.source ?? "").trim()).filter((s) => RFB_PROFILE.test(s)));
  return pages.size === 1 ? [...pages][0]! : ALLE_OPPLEVELSER;
}

/** For /opplevelse/<slug>. Ask only when no published experience has the address. A row merged into another goes by the one it was merged into. */
export function addressForExperience(slug: string): string | null {
  if (!slug) return null;
  const db = getDb("experiences");
  const find = db.prepare(
    `WITH RECURSIVE same(id) AS (
       SELECT id FROM experiences WHERE slug = ?
       UNION SELECT m.canonical_id FROM experiences m JOIN same ON same.id = m.id WHERE m.canonical_id IS NOT NULL)
     SELECT ${SOURCE} AS source FROM experiences e WHERE e.id IN (SELECT id FROM same) AND ${HIDDEN}`);
  let rows = find.all(slug) as Array<{ source: string | null }>;
  // The page's address may lack an organic word the stored one has.
  if (rows.length === 0) rows = storedSlugsForPublicSlug(slug, db).flatMap((s) => find.all(s) as Array<{ source: string | null }>);
  return target(rows);
}

/** For /tilbyder/<slug or id>. Ask only when the provider has no published experience. */
export function addressForProvider(slugOrId: string): string | null {
  if (!slugOrId) return null;
  return target(getDb("experiences").prepare(
    `SELECT ${SOURCE} AS source FROM experiences e JOIN experience_providers p ON p.id = e.provider_id
      WHERE (p.slug = @v OR p.id = @v) AND ${HIDDEN}`).all({ v: slugOrId }) as Array<{ source: string | null }>);
}

/** Whether a municipality with no published experience, in `category` or at all, had one of these. `same`: how two names are compared. */
export function hadOnlyShops(kommune: string, same: (name: string) => string, category?: string): boolean {
  if (!kommune) return false;
  const rows = getDb("experiences").prepare(
    `SELECT DISTINCT e.kommune AS kommune FROM experiences e
      WHERE e.kommune IS NOT NULL AND (@category IS NULL OR e.category = @category) AND ${HIDDEN}`,
  ).all({ category: category ?? null }) as Array<{ kommune: string }>;
  return rows.some((r) => same(r.kommune) === same(kommune));
}
