// ─── The position a search may use for a producer that hides its address ────
// A2A dev-request 2026-12-22-rfb-sok-avstand-for-skjult-adresse.
//
// contact.address = "place" («Bare sted») promises that the exact position is
// not public. A distance gives it away: three searches from known points are
// enough. So does everything computed from one: the relevance score, whether a
// radius includes the producer, and the order of the results.
//
// Instead of guarding each number, the search paths replace the position when
// they read the rows: a hidden producer gets the centre of a fixed grid cell
// and a precision that is never 'address'. Every later step (radius, score,
// order, label, the honesty rule in services/geo-precision.ts) then works on
// that position, and no number of questions can tell more than the cell.
//
// A fixed grid, not noise: noise that differs per answer averages out. A cell
// is 0.05° x 0.1°, about 5.5 x 5.5 km at 60°N, so the point is moved up to
// about 4 km: too coarse to find a farm, fine enough to rank by.
//
// Enforcement off, or nobody hidden: the rows are returned as they are.

/** The fields of an `agents` row this module reads and replaces. */
export interface PositionedRow {
  lat: number | null;
  lng: number | null;
  geo_precision?: string | null;
}

export interface GeoBox { minLat: number; maxLat: number; minLng: number; maxLng: number }

interface PositionOptions { db?: any; env?: NodeJS.ProcessEnv }

export const HIDDEN_CELL_LAT_DEG = 0.05;
export const HIDDEN_CELL_LNG_DEG = 0.1;

// Loaded at call time: ./enforce reaches marketplace-registry.ts and
// geocoding-service.ts (via knowledge-service.ts), and both import this module.
function enforce(): typeof import("./enforce") {
  return require("./enforce") as typeof import("./enforce");
}

/** True when owner choices apply to public surfaces at all (OWNER_FEATURES_ENFORCE). */
export function publicPositionsOn(env?: NodeJS.ProcessEnv): boolean {
  return enforce().ownerFeaturesEnforceOn(env);
}

function snap(value: number, cell: number): number {
  return Number((Math.round(value / cell) * cell).toFixed(6));
}

/** The centre of the grid cell a position lies in. */
export function coarsePosition(lat: number, lng: number): { lat: number; lng: number } {
  return { lat: snap(lat, HIDDEN_CELL_LAT_DEG), lng: snap(lng, HIDDEN_CELL_LNG_DEG) };
}

function byPosition(a: PositionedRow, b: PositionedRow): number {
  const cmp = (x: number | null, y: number | null): number =>
    x === y ? 0 : x === null ? -1 : y === null ? 1 : x - y;
  return cmp(a.lat, b.lat) || cmp(a.lng, b.lng);
}

/**
 * The rows with the coarse position for every producer that hides its address.
 * Resolves the owner choices once for all rows. The same array when nobody is
 * hidden.
 *
 * SQLite often reads `agents` through idx_agents_geo, and the search keeps the
 * row order for equal scores, so a hidden row's place in the list would show
 * which known producers it lies between. When the other rows are in that order,
 * the list is sorted again on the coarse positions (stable: the others keep
 * their order).
 */
export function withPublicPositions<T extends PositionedRow>(
  rows: T[], idOf: (row: T) => string, opts: PositionOptions = {},
): T[] {
  if (rows.length === 0) return rows;
  if (!publicPositionsOn(opts.env)) return rows;
  const { hidesAddress, publicFieldChoicesForMany } = enforce();
  const choices = publicFieldChoicesForMany(rows.map(idOf), opts);
  const hidden = (row: T): boolean =>
    typeof row.lat === "number" && typeof row.lng === "number" && hidesAddress(choices.get(idOf(row)));
  if (choices.size === 0 || !rows.some(hidden)) return rows;

  const others: T[] = [];
  const out = rows.map((row) => {
    if (!hidden(row)) { others.push(row); return row; }
    const precision = !row.geo_precision || row.geo_precision === "address" ? "city" : row.geo_precision;
    return { ...row, ...coarsePosition(row.lat as number, row.lng as number), geo_precision: precision };
  });
  const positionOrder = others.every((row, i) => i === 0 || byPosition(others[i - 1], row) <= 0);
  return positionOrder ? out.sort(byPosition) : out;
}

/**
 * A bounding-box query judged on the positions of withPublicPositions(): the
 * edge of the box must not test the true position of a hidden producer either.
 * `load` runs the query for the box it is given: one cell wider on each side;
 * what lies outside `box` is then removed.
 */
export function publicRowsInBox<T extends PositionedRow>(
  box: GeoBox, load: (box: GeoBox) => T[], idOf: (row: T) => string, opts: PositionOptions = {},
): T[] {
  if (!publicPositionsOn(opts.env)) return load(box);
  const wide = {
    minLat: box.minLat - HIDDEN_CELL_LAT_DEG, maxLat: box.maxLat + HIDDEN_CELL_LAT_DEG,
    minLng: box.minLng - HIDDEN_CELL_LNG_DEG, maxLng: box.maxLng + HIDDEN_CELL_LNG_DEG,
  };
  return withPublicPositions(load(wide), idOf, opts).filter((r) =>
    r.lat !== null && r.lng !== null &&
    r.lat >= box.minLat && r.lat <= box.maxLat && r.lng >= box.minLng && r.lng <= box.maxLng);
}
