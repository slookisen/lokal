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

/** «Norge» as a place says nothing. */
const NO_PLACE: ReadonlySet<string> = new Set(["", "norge", "norway", "ukjent"]);

export interface NameWithPlace {
  /** The name without place, legal form, spaces and punctuation; «gård», «gard» and «gaard» are one word. "" when nothing is left. */
  core: string;
  /** Folded places: each part of the city, and of what stands behind the name. */
  places: string[];
}

export function nameWithPlace(name: unknown, city?: unknown): NameWithPlace {
  const { core_name, location_hint } = parseNameLocationSuffix(typeof name === "string" ? name : "");
  const places = [city, location_hint]
    .flatMap((v) => (typeof v === "string" ? v.split(/[,/]/) : []))
    .map(normaliseName)
    .filter((p) => !NO_PLACE.has(p));
  return { core: normaliseNamePruned(core_name).replace(/\s+/g, "").replace(/aa/g, "a"), places: [...new Set(places)] };
}

/** Equal, or one is the other followed by more words («Bø» and «Bø i Telemark»). */
const samePlace = (x: string, y: string): boolean => x === y || x.startsWith(`${y} `) || y.startsWith(`${x} `);

/** The same name, place aside, and a place in common. */
export function sameNameAndPlace(a: NameWithPlace, b: NameWithPlace): boolean {
  return a.core !== "" && a.core === b.core && a.places.some((x) => b.places.some((y) => samePlace(x, y)));
}

/**
 * The active RFB profile that is the candidate under a name with or without
 * its place, or null. The same postal code counts as the same place. Lowest id
 * first.
 */
export function findProfileByNameAndPlace(
  db: Db,
  candidate: { name: unknown; city?: unknown; postal_code?: unknown },
): string | null {
  const wanted = nameWithPlace(candidate.name, candidate.city);
  if (!wanted.core) return null;
  const postal = String(candidate.postal_code ?? "").trim();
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
    if (sameNameAndPlace(wanted, profile)) return r.id;
    if (/^\d{4}$/.test(postal) && postal === (r.postal_code ?? "").trim()) return r.id;
  }
  return null;
}
