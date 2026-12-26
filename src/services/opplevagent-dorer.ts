/**
 * The doors on Opplevagent's «Bank på» pages: every producer of drinks in the
 * open catalogue, with what the page needs to show and search it, in the
 * catalogue's order (by name; nobody can pay for a better place).
 *
 * The same rows as /kategori/gardssalg (listGardssalgProviders): hidden and
 * test producers are not among them. `tar` is what the visit page and the
 * assistants go by: the producer has turned visits on, sending is on for the
 * site, and the owner has not paused.
 *
 * `ord` holds words people search with that are not on the door: the county,
 * the part of the country, the district and other names for the kind of place.
 */
import { NORWEGIAN_SEARCH_AREAS } from "../config/norway-search-areas";
import { RFB_SEARCH_DISTRICTS } from "../config/rfb-search-districts";
import { isBookingPaused } from "./booking-store";
import { listGardssalgProviders, type GardssalgProviderRow } from "./experience-store";
import { gardssalgBookingPausedByOwner } from "./gardssalg-booking-gate";
import { haversineDistanceKm, isPlausibleNorwayCoord } from "./geo-distance";
import { REGION_TO_KOMMUNER } from "./norway-fylke";

/** b brewery, d distillery, s cidery, f winery, m meadery, k kombucha; null: not known. */
export type DorType = "b" | "d" | "s" | "f" | "m" | "k";

export interface Dor {
  slug: string;
  navn: string;
  sted: string;
  type: DorType | null;
  /** More words to be found by. */
  ord: string;
  /** Only where the place itself is known, not the middle of the municipality. */
  pos: [number, number] | null;
  tar: boolean;
  /** 0–9: which of the ten doors. */
  dor: number;
}

const TYPE: Record<string, DorType> = {
  bryggeri: "b", destilleri: "d", cideri: "s", sideri: "s", "vingård": "f", vingard: "f", vingaard: "f",
  "mjøderi": "m", mjoderi: "m", mjoederi: "m", seltzeri: "k",
};
const TYPE_ORD: Record<DorType, string> = {
  b: "bryggeri øl", d: "destilleri brenneri destillat", s: "sideri sider eple", f: "vingård vin fruktvin", m: "mjød honning", k: "kombucha",
};
const EXACT = new Set(["high", "medium", "low", "sted"]);

export function dorTypeOf(producerType: string | null | undefined): DorType | null {
  return TYPE[(producerType ?? "").trim().toLowerCase()] ?? null;
}

/** Can a guest send this producer a request for a visit now? */
export function tarImotBesok(p: Pick<GardssalgProviderRow, "id" | "booking_live" | "catalog_hidden" | "is_test_provider">): boolean {
  return !isBookingPaused(p.booking_live, p.catalog_hidden, p.is_test_provider) && !gardssalgBookingPausedByOwner(p.id);
}

function searchWords(p: GardssalgProviderRow, type: DorType | null, pos: [number, number] | null): string {
  const words = new Set<string>();
  for (const w of [p.poststed, p.kommune, p.fylke]) if (w) words.add(w);
  for (const a of NORWEGIAN_SEARCH_AREAS.landsdeler) if (p.fylke && a.places.includes(p.fylke)) words.add(a.name);
  for (const [region, kommuner] of Object.entries(REGION_TO_KOMMUNER)) if (p.kommune && kommuner.includes(p.kommune)) words.add(region);
  if (pos) for (const d of RFB_SEARCH_DISTRICTS) if (haversineDistanceKm(pos[0], pos[1], d.lat, d.lng) <= d.radiusKm) words.add(d.name);
  if (type) words.add(TYPE_ORD[type]);
  return [...words].join(" ");
}

/**
 * Which door each place gets: the same for as long as the list is the same.
 * Neighbours in the list, also among those of one kind, and those over and
 * under each other on a wide screen, do not get the same one.
 */
export function velgDorer(types: readonly (string | null)[]): number[] {
  const all: number[] = [];
  const byType = new Map<string, number[]>();
  const last = (list: number[], back: number) => list[list.length - back];
  types.forEach((type, i) => {
    const same = byType.get(type ?? "") ?? [];
    byType.set(type ?? "", same);
    let best = 0;
    let least = Infinity;
    for (let d = 0; d < 10; d++) {
      const cost =
        [1, 2, 5, 6, 7, 8].filter((k) => last(all, k) === d).length * 3 +
        [1, 2].filter((k) => last(same, k) === d).length * 4 +
        [5, 6, 7, 8].filter((k) => last(same, k) === d).length * 2 +
        (Math.imul(i * 10 + d + 7, 2654435761) >>> 24) / 256;
      if (cost < least) { least = cost; best = d; }
    }
    all.push(best);
    same.push(best);
  });
  return all;
}

/** `label`: the name and place as the catalogue's cards write them (gardssalgCardTitleAndSted in routes/experiences-seo.ts). */
export function listDorer(label: (p: GardssalgProviderRow) => { title: string; sted: string }): Dor[] {
  const rows = listGardssalgProviders(1000, 0).filter((p) => p.slug && p.navn);
  const group = (t: DorType | null) => (t === "m" ? "f" : t);
  const doors = velgDorer(rows.map((p) => group(dorTypeOf(p.producer_type))));
  return rows.map((p, i) => {
    const type = dorTypeOf(p.producer_type);
    const lat = Number(p.lat);
    const lon = Number(p.lon);
    const pos: [number, number] | null =
      p.lat != null && p.lon != null && EXACT.has(p.geocode_confidence ?? "") && isPlausibleNorwayCoord(lat, lon)
        ? [Math.round(lat * 1000) / 1000, Math.round(lon * 1000) / 1000] : null;
    const { title, sted } = label(p);
    return { slug: p.slug as string, navn: title, sted, type, ord: searchWords(p, type, pos), pos, tar: tarImotBesok(p), dor: doors[i] };
  });
}
