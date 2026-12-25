/**
 * Where a clinic is on Finn-tannlege's porcelain map (A2A dev-request
 * 2026-12-25-finn-tannlege-porselen-ny-nettside). Read-only.
 *
 * A company's clinic is shown where its stored coordinates are. A sole
 * proprietorship (organisasjonsform ENK) may have its owner's home as address
 * (dental-places-display.ts), so it never is, and neither is a clinic with no
 * organisasjonsform (mayBeSoleProprietorship): it stands,
 * like a clinic without coordinates, in the middle of the companies' clinics of
 * its postnummer, else of its place's neighbouring postnumre (the same first
 * three digits), else of its place. `approx` says so. A place with no
 * company's clinic gives no point at all.
 */
import { getDb } from "../database/db-factory";
import { mayBeSoleProprietorship } from "./dental-places-display";
import { buildDentalWhere, ListFilterSchema, type ListFilter } from "./dental-store";

export interface DentalMapPoint { lat: number; lng: number; approx: boolean }

/** The columns a point is read from. */
export interface DentalMapRow {
  lat?: number | null;
  lng?: number | null;
  organisasjonsform?: string | null;
  postnummer?: string | null;
  poststed?: string | null;
}

export interface DentalMapEntry extends DentalMapPoint { id: string; org_nr: string | null; navn: string; poststed: string | null; fylke: string | null }

/** The middles move only when clinics are added: once per ten minutes is plenty. */
const MIDDLES_TTL_MS = 10 * 60_000;
/** All the points, for «Nær meg»: built once per this long. */
export const DENTAL_MAP_POINTS_TTL_MS = 10 * 60_000;

type Middle = [number, number];
let middles: { db: unknown; until: number; byPostnummer: Map<string, Middle>; byDistrict: Map<string, Middle>; byPlace: Map<string, Middle> } | null = null;

const median = (xs: number[]): number => { const s = [...xs].sort((a, b) => a - b); const m = s.length >> 1; return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2; };
const placeKey = (s: string | null | undefined): string => (s ?? "").trim().toLowerCase();
const inNorway = (lat: unknown, lng: unknown): boolean => typeof lat === "number" && typeof lng === "number" && lat > 57 && lat < 81.5 && lng > 3 && lng < 33;
const districtKey = (r: DentalMapRow): string => { const p = (r.postnummer ?? "").trim(); return /^\d{4}$/.test(p) && placeKey(r.poststed) ? `${p.slice(0, 3)} ${placeKey(r.poststed)}` : ""; };
const round = (x: number, digits: number): number => Number(x.toFixed(digits));

function middlesNow(): NonNullable<typeof middles> {
  const db = getDb("dental");
  if (middles && middles.db === db && Date.now() < middles.until) return middles;
  const rows = db.prepare(
    `SELECT postnummer, poststed, lat, lng FROM dental_agents
      WHERE lat IS NOT NULL AND lng IS NOT NULL
        AND upper(trim(coalesce(organisasjonsform, ''))) NOT IN ('ENK', '') AND verification_status != 'rejected'`,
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
  middles = { db, until: Date.now() + MIDDLES_TTL_MS, byPostnummer: collect((r) => (r.postnummer ?? "").trim()), byDistrict: collect(districtKey), byPlace: collect((r) => placeKey(r.poststed)) };
  return middles;
}

/** The clinic's point, or null when the map cannot say where it is. */
export function dentalMapPoint(row: DentalMapRow): DentalMapPoint | null {
  if (!mayBeSoleProprietorship(row) && inNorway(row.lat, row.lng)) return { lat: round(row.lat!, 4), lng: round(row.lng!, 4), approx: false };
  const { byPostnummer, byDistrict, byPlace } = middlesNow();
  const middle = byPostnummer.get((row.postnummer ?? "").trim()) ?? byDistrict.get(districtKey(row)) ?? byPlace.get(placeKey(row.poststed));
  return middle ? { lat: middle[0], lng: middle[1], approx: true } : null;
}

/** Every public clinic a filter finds, with its point: the same rows as countPublicDentalAgents counts. At most `limit`. */
export function dentalMapEntries(filter: ListFilter, limit: number): DentalMapEntry[] {
  const { where, params } = buildDentalWhere(ListFilterSchema.parse(filter), { publicOnly: true });
  const rows = getDb("dental").prepare(
    `SELECT id, org_nr, navn, poststed, fylke, postnummer, organisasjonsform, lat, lng FROM dental_agents WHERE ${where.join(" AND ")} LIMIT @kart_limit`,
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
