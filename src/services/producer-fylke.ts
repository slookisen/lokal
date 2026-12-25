// The fylke a producer lies in, from its `city` value and its own coordinate.
// Moved from routes/seo.ts (its fylke pages, «Fylke-named place pages» there),
// so every surface places a producer alike.
//
// Pure: static tables, no DB, no I/O.

import { FYLKE_BOUNDS, inBounds, sharedKommuneNameBounds, type Bounds } from "./fylke-bounds";
import { isSharedKommuneName, resolveFylke2024 } from "./fylke-2024-migration";
import { isPlausibleNorwayCoord } from "./geo-distance";
import { cityToFylke } from "./norway-fylke";
import { fylkerForPoststed } from "./search-intent/norwegian-query";

export interface PlaceByName {
  fylke: string | null;
  kommuneBounds: Bounds | undefined;
}

/** A producer's coordinate as the registry carries it (`agent.location`). */
export type PlaceCoord = { lat?: number | null; lng?: number | null } | null | undefined;

// The caches are keyed by `agents.city` values or fylke names, bounded sets,
// and the lookup tables behind them are static. The coordinate check is not
// cached; it is a few comparisons.
const placeByNameCache = new Map<string, PlaceByName>();

/**
 * What a `city` value says by itself: the fylke the two lookup tables give
 * it (null when they disagree), and the kommune's box when the name is also a
 * place in another fylke (fylke-bounds.ts). A trailing " kommune" is not part
 * of the name ("Lier kommune" -> "Lier").
 *
 * A name neither table knows is looked up in Posten's register ("Lofthus" ->
 * Vestland), with " kommune" on when it is there, so an unknown kommune is no
 * poststed. Not the name of two kommuner ("Herøy"), and not "Oppland", which
 * as a place is the old fylke and in the register a poststed in Trøndelag. The
 * curated table holds the larger towns only: measured 2026-12-25, 514 of 1 737
 * producers had a poststed as their place and were on no fylke page.
 */
export function placeByName(city: string): PlaceByName {
  const cached = placeByNameCache.get(city);
  if (cached) return cached;
  const name = city.trim().replace(/\s+kommune$/i, "");
  let fylke: string | null = null;
  if (name) {
    const kommune = resolveFylke2024({ kommune: name });
    const fromKommune = "fylke" in kommune ? kommune.fylke : null;
    const fromTown = cityToFylke(name);
    if (fromKommune || fromTown) fylke = fromKommune && fromTown && fromKommune !== fromTown ? null : (fromKommune ?? fromTown);
    else if (!isSharedKommuneName(name) && name.toLowerCase() !== "oppland") {
      const fromPost = fylkerForPoststed(city);
      fylke = fromPost.length === 1 ? fromPost[0] : null;
    }
  }
  const place = { fylke, kommuneBounds: name ? sharedKommuneNameBounds(name) : undefined };
  placeByNameCache.set(city, place);
  return place;
}

/**
 * The fylke a producer lies in, from its `city` value and its own coordinate,
 * or null when it cannot be placed without guessing: an unknown name, a name
 * in more than one fylke, a fylke name rather than a place, a
 * coordinate outside the fylke's box, or a name that is also a place in
 * another fylke (fylke-bounds.ts) without a coordinate in that kommune's box.
 * Without a plausible coordinate the name decides.
 */
export function producerPlaceFylke(city: string | null | undefined, coord?: PlaceCoord): string | null {
  const { fylke, kommuneBounds } = placeByName(typeof city === "string" ? city : "");
  if (!fylke) return null;
  const lat = coord?.lat;
  const lng = coord?.lng;
  const located = isPlausibleNorwayCoord(lat, lng);
  if (kommuneBounds) return located && inBounds(kommuneBounds, lat as number, lng as number) ? fylke : null;
  return !located || inBounds(FYLKE_BOUNDS[fylke], lat as number, lng as number) ? fylke : null;
}
