/**
 * Where a clinic is on Finn-tannlege's two maps, the porcelain one (A2A
 * dev-request 2026-12-25-finn-tannlege-porselen-ny-nettside) and the street
 * map (2026-12-26-finn-tannlege-gatekart). Read-only.
 *
 * A company's clinic is shown where its stored coordinates are. A sole
 * proprietorship (organisasjonsform ENK) may have its owner's home as address
 * (dental-places-display.ts), so it never is, and neither is a clinic with no
 * organisasjonsform (mayBeSoleProprietorship): it stands,
 * like a clinic without coordinates, in the middle of the companies' clinics of
 * its postnummer, else of its place's neighbouring postnumre (the same first
 * three digits), else of its place. `approx` says so. A place with no
 * company's clinic gives no point at all.
 *
 * One exception (Daniel, 2026-12-26): a (possible) sole proprietorship whose
 * page shows a street address that is also a company's clinic's, in the same
 * postnummer, stands where the company's does. That point is the company's own,
 * already on the map; the sole proprietor's stored coordinates are never read.
 * An address that may be a home (dental-street.ts) counts neither for the one
 * nor for the other, and a company the site does not show counts for nobody.
 */
import { getDb } from "../database/db-factory";
import { dentalShownColumnSql, dentalSubUnitShowsSql, subUnitHiddenColumns } from "./dental-import-display";
import { mayBeSoleProprietorship, shownDentalAgent, SUB_UNIT_FORMS, type DentalPlacesRow } from "./dental-places-display";
import { buildDentalWhere, ListFilterSchema, type ListFilter } from "./dental-store";
import { dentalStreetKey } from "./dental-street";

export interface DentalMapPoint { lat: number; lng: number; approx: boolean }

/** The columns a point is read from. */
export interface DentalMapRow {
  id?: string;
  lat?: number | null;
  lng?: number | null;
  organisasjonsform?: string | null;
  postnummer?: string | null;
  poststed?: string | null;
  field_provenance?: unknown;
}

export interface DentalMapEntry extends DentalMapPoint { id: string; org_nr: string | null; navn: string; poststed: string | null; fylke: string | null }

/** The middles move only when clinics are added: once per ten minutes is plenty. */
const MIDDLES_TTL_MS = 10 * 60_000;
/** All the points, for «Nær meg»: built once per this long. */
export const DENTAL_MAP_POINTS_TTL_MS = 10 * 60_000;

type Middle = [number, number];
let middles: { db: unknown; until: number; byPostnummer: Map<string, Middle>; byDistrict: Map<string, Middle>; byPlace: Map<string, Middle>; sharing: Map<string, Middle> } | null = null;

const median = (xs: number[]): number => { const s = [...xs].sort((a, b) => a - b); const m = s.length >> 1; return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2; };
const placeKey = (s: string | null | undefined): string => (s ?? "").trim().toLowerCase();
const inNorway = (lat: unknown, lng: unknown): boolean => typeof lat === "number" && typeof lng === "number" && lat > 57 && lat < 81.5 && lng > 3 && lng < 33;
const districtKey = (r: DentalMapRow): string => { const p = (r.postnummer ?? "").trim(); return /^\d{4}$/.test(p) && placeKey(r.poststed) ? `${p.slice(0, 3)} ${placeKey(r.poststed)}` : ""; };
const round = (x: number, digits: number): number => Number(x.toFixed(digits));
const doorway = (r: AddressRow): string => dentalStreetKey(r.adresse, r.postnummer);
type AddressRow = DentalPlacesRow & { id: string; postnummer: string | null; lat: number | null; lng: number | null };

/** (Possible) sole proprietorships in the same doorway as a company's clinic: their id, and the company's point. */
function sharingNow(db: ReturnType<typeof getDb>): Map<string, Middle> {
  const { where, params } = buildDentalWhere(ListFilterSchema.parse({}), { publicOnly: true });
  const rows = db.prepare(
    `SELECT id, org_nr, organisasjonsform, adresse, postnummer, ${dentalShownColumnSql("lat")} AS lat, ${dentalShownColumnSql("lng")} AS lng, telefon, hjemmeside, opening_hours, field_provenance, website_ownership
       FROM dental_agents WHERE adresse <> '' AND postnummer <> '' AND ${where.join(" AND ")} ORDER BY id`,
  ).all(params) as AddressRow[];
  const companies = new Map<string, Middle>();
  for (const r of rows) {
    if (mayBeSoleProprietorship(r) || !inNorway(r.lat, r.lng)) continue;
    const at = doorway(r);
    if (at && !companies.has(at)) companies.set(at, [round(r.lat!, 4), round(r.lng!, 4)]);
  }
  const sharing = new Map<string, Middle>();
  for (const r of rows) {
    const point = mayBeSoleProprietorship(r) ? companies.get(doorway(r)) : undefined;
    // Its page must show the address: one that is hidden there is not given away here.
    if (point && shownDentalAgent({ ...r, field_provenance: parsed(r.field_provenance) }).adresse) sharing.set(r.id, point);
  }
  return sharing;
}
function parsed(json: unknown): DentalPlacesRow["field_provenance"] {
  if (typeof json !== "string") return json as DentalPlacesRow["field_provenance"];
  try { return JSON.parse(json); } catch { return null; }
}

function middlesNow(): NonNullable<typeof middles> {
  const db = getDb("dental");
  if (middles && middles.db === db && Date.now() < middles.until) return middles;
  const rows = db.prepare(
    `SELECT postnummer, poststed, lat, lng FROM dental_agents
      WHERE lat IS NOT NULL AND lng IS NOT NULL
        AND upper(trim(coalesce(organisasjonsform, ''))) NOT IN ('ENK', '', ${SUB_UNIT_FORMS.map((f) => `'${f}'`).join(", ")}) AND ${dentalSubUnitShowsSql("lat")} AND verification_status != 'rejected'`,
  ).all() as DentalMapRow[];
  const collect = (key: (r: DentalMapRow) => string): Map<string, Middle> => {
    const at = new Map<string, Array<[number, number]>>();
    for (const r of rows) {
      const k = key(r);
      if (!k || !inNorway(r.lat, r.lng)) continue;
      (at.get(k) ?? at.set(k, []).get(k)!).push([r.lat!, r.lng!]);
    }
    return new Map([...at].map(([k, list]) => [k, [round(median(list.map((p) => p[0])), 3), round(median(list.map((p) => p[1])), 3)]]));
  };
  middles = { db, until: Date.now() + MIDDLES_TTL_MS, byPostnummer: collect((r) => (r.postnummer ?? "").trim()), byDistrict: collect(districtKey), byPlace: collect((r) => placeKey(r.poststed)), sharing: sharingNow(db) };
  return middles;
}

/** The clinic's point, or null when the map cannot say where it is. */
export function dentalMapPoint(row: DentalMapRow): DentalMapPoint | null {
  const positionShown = !mayBeSoleProprietorship(row) && !subUnitHiddenColumns(row).includes("lat");
  if (positionShown && inNorway(row.lat, row.lng)) return { lat: round(row.lat!, 4), lng: round(row.lng!, 4), approx: false };
  const { byPostnummer, byDistrict, byPlace, sharing } = middlesNow();
  const shared = row.id && mayBeSoleProprietorship(row) ? sharing.get(row.id) : undefined;
  if (shared) return { lat: shared[0], lng: shared[1], approx: false };
  const middle = byPostnummer.get((row.postnummer ?? "").trim()) ?? byDistrict.get(districtKey(row)) ?? byPlace.get(placeKey(row.poststed));
  return middle ? { lat: middle[0], lng: middle[1], approx: true } : null;
}

/** Every public clinic a filter finds, with its point: the same rows as countPublicDentalAgents counts. At most `limit`. */
export function dentalMapEntries(filter: ListFilter, limit: number): DentalMapEntry[] {
  const { where, params } = buildDentalWhere(ListFilterSchema.parse(filter), { publicOnly: true });
  const rows = getDb("dental").prepare(
    `SELECT id, org_nr, navn, poststed, fylke, postnummer, organisasjonsform, ${dentalShownColumnSql("lat")} AS lat, ${dentalShownColumnSql("lng")} AS lng FROM dental_agents WHERE ${where.join(" AND ")} LIMIT @kart_limit`,
  ).all({ ...params, kart_limit: limit }) as Array<DentalMapRow & { id: string; org_nr: string | null; navn: string; fylke: string | null }>;
  const out: DentalMapEntry[] = [];
  for (const r of rows) {
    const p = dentalMapPoint(r);
    if (p) out.push({ id: r.id, org_nr: r.org_nr, navn: r.navn, poststed: r.poststed ?? null, fylke: r.fylke, ...p });
  }
  return out;
}

/** Test-only: forget the middles. */
export function __resetDentalKartForTesting(): void {
  middles = null;
}
