// ─── A self-registered sole proprietorship's address stays private until the
//     owner confirms it is the visiting address ──────────────────────────
// dev-request 2026-11-01-opplevagent-drikkeprodusent-selvregistrering, skive 5.
//
// The owner's decision: the Brreg address of a sole proprietorship
// (organisasjonsform ENK) is often the owner's home, so a profile created by
// the self-registration form (origin = 'self_registered') does not show its
// street address, postnummer, map pin or coordinates on any public surface
// until the owner has confirmed «Dette er besøksadressen vår»
// (experience_providers.visit_address_confirmed_at). Poststed and kommune
// are still shown. The same precedent for dentists: isPrivateEnkAddress
// (dental-places-display.ts).
//
// The rule does not read GARDSSALG_SELF_REGISTER_ENABLED: a row created while
// the flag was on stays private after it is turned off. Every other profile
// (not self-registered, or not ENK) is unchanged.
//
// Enforcement is central, in the public reads of experience-store.ts:
//   - GARDSSALG_PROVIDER_COLUMNS (the profile page, its JSON-LD and booking
//     panel, the category cards, the sitemap and searchGardssalgProviders,
//     which serves discover_gardssalg (MCP), gardssalg_discover (A2A) and
//     GET /api/opplevelser/discover) selects adresse, lat, lon and
//     geocode_confidence through gardssalgPublicAddressColumnsSql, so those
//     values are NULL for a hidden row before any route sees it;
//   - the map points, the route corridor and a near-me search drop the row
//     (gardssalgEnkAddressHiddenSql) — a distance from a known origin would
//     give the position away;
//   - getPublishedProviderById/BySlug (the /tilbyder/ page) pass their
//     SELECT p.* row through maskGardssalgEnkAddress.
// Owner pages, the self-registration draft page and the admin queue read
// the row directly and still see the address.

export const GARDSSALG_SELF_REGISTERED_ORIGIN = "self_registered";

/** The columns the rule reads. */
export interface GardssalgEnkAddressRow {
  origin?: string | null;
  organisasjonsform?: string | null;
  visit_address_confirmed_at?: string | null;
}

// The whitespace both sides strip, so the TS rule and the SQL predicate
// agree on every value (String.prototype.trim strips more than SQLite's
// one-argument TRIM, which strips spaces only): space, tab, LF, VT, FF, CR,
// no-break space and the byte-order mark.
const RULE_WS_CODES = [32, 9, 10, 11, 12, 13, 160, 65279] as const;
const RULE_WS = new Set<string>(RULE_WS_CODES.map((c) => String.fromCharCode(c)));
const RULE_WS_SQL = `char(${RULE_WS_CODES.join(", ")})`;

function ruleTrim(v: unknown): string {
  const s = String(v ?? "");
  let a = 0;
  let b = s.length;
  while (a < b && RULE_WS.has(s[a])) a++;
  while (b > a && RULE_WS.has(s[b - 1])) b--;
  return s.slice(a, b);
}

/** ASCII-only upper case, like SQLite's UPPER without ICU. */
function asciiUpper(s: string): string {
  return s.replace(/[a-z]/g, (c) => c.toUpperCase());
}

function isEnk(form: unknown): boolean {
  return asciiUpper(ruleTrim(form)) === "ENK";
}

/** True when the row's street address, postnummer and map point must not be shown publicly. */
export function gardssalgEnkAddressHidden(row: GardssalgEnkAddressRow | null | undefined): boolean {
  if (!row) return false;
  if ((row.origin ?? "") !== GARDSSALG_SELF_REGISTERED_ORIGIN) return false;
  if (!isEnk(row.organisasjonsform)) return false;
  return ruleTrim(row.visit_address_confirmed_at) === "";
}

/** A self-registered ENK row: the confirm form applies to it (confirmed or not). */
export function gardssalgEnkSelfRegistered(row: GardssalgEnkAddressRow | null | undefined): boolean {
  if (!row) return false;
  return (row.origin ?? "") === GARDSSALG_SELF_REGISTERED_ORIGIN && isEnk(row.organisasjonsform);
}

function col(alias: string, name: string): string {
  return alias ? `${alias}.${name}` : name;
}

/**
 * The same rule as gardssalgEnkAddressHidden, as an SQL predicate on
 * experience_providers (no parameters; `alias` = the table alias, if any).
 * TRIM strips the same characters as ruleTrim (RULE_WS_SQL).
 */
export function gardssalgEnkAddressHiddenSql(alias = ""): string {
  return `(COALESCE(${col(alias, "origin")}, '') = '${GARDSSALG_SELF_REGISTERED_ORIGIN}'`
    + ` AND UPPER(TRIM(COALESCE(${col(alias, "organisasjonsform")}, ''), ${RULE_WS_SQL})) = 'ENK'`
    + ` AND TRIM(COALESCE(${col(alias, "visit_address_confirmed_at")}, ''), ${RULE_WS_SQL}) = '')`;
}

/** The address columns a public read must never give out for a hidden row. */
export const GARDSSALG_ENK_HIDDEN_COLUMNS = ["adresse", "postnummer", "lat", "lon", "geocode_confidence"] as const;

/**
 * `<column>` for a SELECT list: NULL when the row is hidden, else the stored
 * value, under the column's own name.
 */
export function gardssalgPublicAddressColumnSql(column: (typeof GARDSSALG_ENK_HIDDEN_COLUMNS)[number], alias = ""): string {
  return `CASE WHEN ${gardssalgEnkAddressHiddenSql(alias)} THEN NULL ELSE ${col(alias, column)} END AS ${column}`;
}

/**
 * The public copy of a row: the hidden columns set to null when the rule
 * applies, the row itself (same object) otherwise. Only keys the row has are
 * touched. For reads that select every column (SELECT p.*).
 */
export function maskGardssalgEnkAddress<T extends Record<string, unknown>>(row: T): T;
export function maskGardssalgEnkAddress<T extends Record<string, unknown>>(row: T | null): T | null;
export function maskGardssalgEnkAddress<T extends Record<string, unknown>>(row: T | null): T | null {
  if (!row || !gardssalgEnkAddressHidden(row as GardssalgEnkAddressRow)) return row;
  const out: Record<string, unknown> = { ...row };
  for (const k of GARDSSALG_ENK_HIDDEN_COLUMNS) if (k in out) out[k] = null;
  return out as T;
}
