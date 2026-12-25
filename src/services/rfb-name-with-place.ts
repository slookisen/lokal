// ─── The same producer with and without the place behind the name ──
// (dev-request 2026-12-25-rfb-dubletter-aarsak-og-gamle-adresser)
//
// Many profiles carry the place in the name («Lefsebua — Verdal»), and the
// listings do not («Lefsebua» in Verdal). Every rule that compared whole names
// took them for two producers: 26 of 246 candidates on the discovery list of
// 25 December 2026 were profiles we already had. This is the one rule for that
// case: the same name without the place and the legal form, AND a place in
// common. A name alone never counts, as many farms share one.
//
// Read only, no network.

import { getDb } from "../database/init";
import { normaliseName, normaliseNamePruned } from "./brreg-client";
import { parseNameLocationSuffix } from "./location-suffix-parser";
import { activeRfbProfileWhereSql } from "./rfb-domain-siblings";

type Db = ReturnType<typeof getDb>;

/**
 * Too wide to say that two farms are one: the country, and the counties old
 * and new (folded as normaliseName does). Oslo is a town too, so it counts.
 */
const NO_PLACE: ReadonlySet<string> = new Set([
  "", "norge", "norway", "ukjent",
  "agder", "akershus", "buskerud", "finnmark", "innlandet", "more og romsdal", "nordland", "rogaland", "telemark", "troms", "trondelag",
  "vestfold", "vestland", "ostfold", "viken", "troms og finnmark", "vestfold og telemark", "hedmark", "oppland", "hordaland",
  "sogn og fjordane", "aust agder", "vest agder", "nord trondelag", "sor trondelag",
]);

export interface NameWithPlace {
  /** The name without place, legal form, spaces and punctuation; «gård», «gard» and «gaard» are one word. "" when nothing is left. */
  core: string;
  /** Folded, each part of the city. */
  cities: string[];
  /** The cities, and each part of what stands behind the name. */
  places: string[];
}

export function nameWithPlace(name: unknown, city?: unknown): NameWithPlace {
  const { core_name, location_hint } = parseNameLocationSuffix(typeof name === "string" ? name : "");
  const parts = (v: unknown): string[] =>
    (typeof v === "string" ? v.split(/[,/]/) : []).map(normaliseName).filter((p) => !NO_PLACE.has(p));
  const cities = parts(city);
  return {
    core: normaliseNamePruned(core_name).replace(/\s+/g, "").replace(/aa/g, "a"),
    cities,
    places: [...new Set([...cities, ...parts(location_hint)])],
  };
}

/** Equal, or one is the other followed by more words («Bø» and «Bø i Telemark»). */
const samePlace = (x: string, y: string): boolean => x === y || x.startsWith(`${y} `) || y.startsWith(`${x} `);

/**
 * The same name, place aside, and a place in common. When both have a town,
 * the place in common must be the town of one of them: «Strand Gård — Tau,
 * Ryfylke» and «Strand Gård — Suldal, Ryfylke» are two farms.
 */
export function sameNameAndPlace(a: NameWithPlace, b: NameWithPlace): boolean {
  if (a.core === "" || a.core !== b.core) return false;
  const inCommon = (xs: string[], ys: string[]): boolean => xs.some((x) => ys.some((y) => samePlace(x, y)));
  if (a.cities.length && b.cities.length) return inCommon(a.cities, b.places) || inCommon(b.cities, a.places);
  return inCommon(a.places, b.places);
}

/** Four digits, or null. */
const postalKey = (v: unknown): string | null => /^\d{4}$/.exec(String(v ?? "").trim())?.[0] ?? null;
/** Codes from two ends of the country: «Sande» 3070 and «Sande» 6973 are two places. */
const farApart = (x: string | null, y: string | null): boolean => x !== null && y !== null && Math.abs(Number(x[0]) - Number(y[0])) > 1;

/**
 * The active RFB profile that is the candidate under a name with or without
 * its place, or null. The same postal code counts as the same place, and codes
 * from two ends of the country never do. Lowest id first.
 */
export function findProfileByNameAndPlace(
  db: Db,
  candidate: { name: unknown; city?: unknown; postal_code?: unknown },
): string | null {
  const wanted = nameWithPlace(candidate.name, candidate.city);
  if (!wanted.core) return null;
  const postal = postalKey(candidate.postal_code);
  const rows = db
    .prepare(
      `SELECT a.id AS id, a.name AS name, a.city AS city, k.postal_code AS postal_code
         FROM agents a LEFT JOIN agent_knowledge k ON k.agent_id = a.id
        WHERE ${activeRfbProfileWhereSql("a")} AND a.name IS NOT NULL
        ORDER BY a.id`,
    )
    .all() as Array<{ id: string; name: string; city: string | null; postal_code: string | null }>;
  for (const r of rows) {
    const profile = nameWithPlace(r.name, r.city);
    if (profile.core !== wanted.core) continue;
    const profilePostal = postalKey(r.postal_code);
    if (postal !== null && postal === profilePostal) return r.id;
    if (!farApart(postal, profilePostal) && sameNameAndPlace(wanted, profile)) return r.id;
  }
  return null;
}
