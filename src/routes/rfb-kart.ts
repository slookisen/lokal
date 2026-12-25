/**
 * What the map of Norway on Rett fra Bonden's new pages reads (A2A dev-request
 * 2026-12-22-rfb-nye-forsider-kjopere-og-produsenter, S1). Read-only.
 *
 *  GET /api/kart/rfb
 *      One point per producer on the open lists (services/rfb-kart.ts).
 *  GET /api/kart/rfb/sok?q=<words>[&lat=&lng=][&radius=<km>][&heleNorge=true]
 *      The search of the map: the same words, position and radius as GET /sok,
 *      through the same runSokSearch(), so the same producers in the same order.
 *  GET /api/kart/rfb/kort/<id>
 *      What the card of one light says: the goods, or the start of the profile's text (services/rfb-kart.ts, mapCard).
 *      Only while the cards are on (RFB_KARTKORT_ENABLED). Reading it is no visit to the profile: nothing is counted
 *      or stored, so the owner's «Sett» is as before.
 *  GET /kart3d/<file>
 *      The packed 3D files (services/rfb-kart-filer.ts).
 *
 * All answer only on Rett fra Bonden's host and only while one of the
 * two new pages is on (services/rfb-nye-forsider-flags.ts); otherwise the
 * request falls through and is answered 404, as if the routes did not exist.
 *
 * The map search never calls GET /sok: that page stores each visitor's search
 * as a public conversation with the top hit. Here nothing is stored but one
 * analytics_queries row with its own channel, `kart`. The answer holds no
 * e-mail address, phone number or street address, and it says what happened
 * (unknown words, a place outside Norway, a widened search) as data; the words
 * the visitor reads belong to the page.
 *
 * Rate limit: the /api routes are under index.ts's app.use("/api", generalLimiter),
 * like the other open read routes.
 */
import path from "node:path";
import { Router, Request, Response, NextFunction } from "express";
import { analyticsService, getVerticalFromHost } from "../services/analytics-service";
import { buildRequestMeta } from "../services/conversation-service";
import { geocodingService } from "../services/geocoding-service";
import { marketplaceRegistry } from "../services/marketplace-registry";
import { mapCard, mapPointsAnswer, mapPositionsFor, producerPath, MAP_POINTS_MAX_AGE_S, type MapPosition } from "../services/rfb-kart";
import { kart3dDir, kart3dManifest, KART3D_URL_PREFIX } from "../services/rfb-kart-filer";
import { isRfbForklaringsfilmEnabled, isRfbKartEnabled, isRfbKartkortEnabled } from "../services/rfb-nye-forsider-flags";
import { discoveryQueryOf } from "../services/rfb-search-reading";
import { runSokSearch } from "../services/rfb-sok-search";
import { GROUND_URL_PREFIX, groundSquare } from "../services/rfb-terreng";
import { resolveRouteIntent } from "../services/route-intent";
import { searchTrafficClass } from "../services/search-tracking";
import { isAsPublicView } from "../services/agent-visibility";
import { hidesAddress, publicFieldChoicesForMany } from "../owner-features/enforce";
import { capFreeText } from "../utils/free-text";
import { formatPlaceLabel, isValidLatLng, resolveSearchRadiusKm } from "../utils/geo-query";

export const RFB_KART_POINTS_PATH = "/api/kart/rfb";
export const RFB_KART_SEARCH_PATH = "/api/kart/rfb/sok";
export const RFB_KART_CARD_PATH = "/api/kart/rfb/kort/";

export interface MapSearchHit {
  id: string;
  name: string;
  path: string;
  place: string | null;
  /** Where the light is; null for a producer without one (in the list, not on the map; services/rfb-kart.ts). */
  position: MapPosition | null;
  /** Whole kilometres from the place searched from (0: less than half); null when the owner shows only the place. */
  distance_km: number | null;
}

export interface MapSearchAnswer {
  query: string;
  /** A search for a journey («Oslo til Bodø»): the page that answers it. The other fields are then empty. */
  go_to?: string;
  /** The place read from the words, for the camera; null for none, or when the visitor's own position was used. */
  place: { name: string; lat: number; lng: number } | null;
  /** The radius used; null when the search is not limited to an area, or is for a fylke or a part of the country (`place` says which). */
  radius_km: number | null;
  /** No, or too few, near the place: the answer is from a wider area than asked for, or from the whole country. */
  widened: boolean;
  /** The words ask for something nearby, but give neither a place nor a position. */
  needs_position: boolean;
  /** A place outside Norway named in the words; the list is then empty. */
  outside_norway: string | null;
  /** Words that match no product; the list is then empty. */
  unmatched_terms: string[];
  /** Producers in this answer (at most 30, as the first page of /sok). */
  count: number;
  /** Producers found in all, as the heading of /sok counts them; `total_is_minimum` when there may be more. */
  total: number;
  total_is_minimum: boolean;
  producers: MapSearchHit[];
}

function onThisSite(req: Request): boolean {
  return isRfbKartEnabled() && getVerticalFromHost(req.hostname) === "rfb";
}

export function rfbKartPoints(req: Request, res: Response, next: NextFunction): void {
  if (!onThisSite(req)) return next();
  try {
    const answer = mapPointsAnswer();
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    res.setHeader("Cache-Control", isAsPublicView() ? "no-store" : `public, max-age=${MAP_POINTS_MAX_AGE_S}`);
    res.vary("Accept-Encoding");
    if (req.acceptsEncodings("gzip")) {
      res.setHeader("Content-Encoding", "gzip");
      res.send(answer.gzip);
    } else {
      res.send(answer.json);
    }
  } catch (err) {
    console.error("[kart] could not build the map points:", err);
    res.status(500).json({ error: "points_failed" });
  }
}

export function rfbKartCard(req: Request, res: Response, next: NextFunction): void {
  if (!onThisSite(req) || !isRfbKartkortEnabled()) return next();
  try {
    const card = mapCard(String(req.params.id ?? ""));
    res.setHeader("Cache-Control", card && !isAsPublicView() ? `public, max-age=${MAP_POINTS_MAX_AGE_S}` : "no-store");
    if (card) res.json(card); else res.status(404).json({ error: "no_card" });
  } catch (err) {
    console.error("[kart] could not make the card:", err);
    res.setHeader("Cache-Control", "no-store");
    res.status(500).json({ error: "card_failed" });
  }
}

/** «Oslo til Bodø» is a journey, answered by /reise: the same reading as GET /sok, which redirects there. */
async function journeyPath(q: string): Promise<string | null> {
  try {
    const intent = await resolveRouteIntent(q, {
      geocode: async (place: string) => {
        const g = await geocodingService.geocodePlaceForBackfill(place);
        return g ? { lat: g.lat, lng: g.lng } : null;
      },
    });
    if (!intent.ok) return null;
    return `/reise?from=${encodeURIComponent(intent.route.from.query)}&to=${encodeURIComponent(intent.route.to.query)}`;
  } catch (err) {
    // As on /sok: a geocoder outage must not take the search down with it.
    console.error("[kart] route intent failed, searching instead:", err);
    return null;
  }
}

export async function rfbKartSearch(req: Request, res: Response, next: NextFunction): Promise<void> {
  if (!onThisSite(req)) return next();
  const started = Date.now();
  const q = capFreeText(typeof req.query.q === "string" ? req.query.q : "");
  const lat = parseFloat(req.query.lat as string);
  const lng = parseFloat(req.query.lng as string);
  const coords = isValidLatLng(lat, lng) ? { lat, lng } : null;
  const heleNorge = req.query.heleNorge === "true";
  if (!q.trim() && !coords) {
    res.status(400).json({ error: "query_missing" });
    return;
  }
  // The visitor's own browser may reuse the answer for a minute; nobody else's (the address may hold a position).
  res.setHeader("Cache-Control", "private, max-age=60");
  const empty: MapSearchAnswer = {
    query: q.trim(), place: null, radius_km: null, widened: false, needs_position: false,
    outside_norway: null, unmatched_terms: [], count: 0, total: 0, total_is_minimum: false, producers: [],
  };

  try {
    if (q.trim() && !coords) {
      const goTo = await journeyPath(q);
      if (goTo) {
        res.json({ ...empty, go_to: goTo } satisfies MapSearchAnswer);
        return;
      }
    }

    // As on /sok: our own traffic, probes and spam raise no discovery counter.
    const trackDiscovery = searchTrafficClass({ meta: buildRequestMeta(req), text: q }) === "external";
    const sok = await runSokSearch({ q, coords, radiusKm: resolveSearchRadiusKm(req.query.radius), heleNorge, trackDiscovery });
    const { parsed, results } = sok;
    // «bondens marked oslo»: the markets are no lights on the map, so the page goes to /sok, which lists them (and logs the search).
    if (sok.markets.length > 0) {
      const to = new URLSearchParams({ q: q.trim(), ...(coords ? { lat: String(coords.lat), lng: String(coords.lng) } : {}), ...(heleNorge ? { heleNorge: "true" } : {}) });
      res.json({ ...empty, go_to: `/sok?${to}` } satisfies MapSearchAnswer);
      return;
    }

    // The heading of /sok: when the first page is full, count again with a higher limit.
    let total = results.length;
    if (results.length >= 30) {
      const area = heleNorge ? undefined : parsed.location;
      const counted = marketplaceRegistry.discover(
        discoveryQueryOf(parsed, { location: area, maxDistanceKm: area ? parsed.maxDistanceKm : undefined, limit: 100, offset: 0 }, ["_productTerms", "_unknownTerms", "_named"]),
        undefined, { trackDiscovery: false },
      ).length;
      total = Math.max(total, counted);
    }

    const ids = results.map((r: any) => String(r.agent.id));
    const choices = publicFieldChoicesForMany(ids);
    const positions = mapPositionsFor(ids, choices);
    const producers: MapSearchHit[] = results.map((r: any) => {
      const agent = r.agent;
      const km = hidesAddress(choices.get(agent.id)) ? undefined : agent.location?.distanceKm;
      return {
        id: agent.id,
        name: String(agent.name),
        path: producerPath(agent.name),
        place: agent.location?.city || agent.city || null,
        position: positions.get(agent.id) ?? null,
        distance_km: typeof km === "number" && Number.isFinite(km) ? Math.round(km) : null,
      };
    });

    // «videre»: the page asks once more for the same search, for who is near the place when nobody lists the goods.
    if (req.query.videre !== "1") analyticsService.logMapSearch(req, Date.now() - started, { query: q.trim() || "[nær meg]", resultCount: results.length });
    const askedRadius = parsed.location && !heleNorge ? parsed.maxDistanceKm : undefined;
    res.json({
      query: q.trim(),
      place: sok.place && !coords && !heleNorge ? { name: formatPlaceLabel(sok.place.name), lat: sok.place.lat, lng: sok.place.lng } : null,
      radius_km: parsed.location ? sok.appliedRadiusKm ?? null : null,
      widened: !!parsed.location && !heleNorge && (sok.geoDropped || (sok.appliedRadiusKm ?? 0) > (askedRadius ?? 0)),
      needs_position: sok.proximityIntent && !parsed.location && !heleNorge,
      outside_norway: sok.outsideNorway,
      unmatched_terms: [...(sok.unmatchedTerms ?? [])],
      count: producers.length,
      total,
      total_is_minimum: total >= 100,
      producers,
    } satisfies MapSearchAnswer);
  } catch (err) {
    console.error("[kart] search failed:", err);
    res.setHeader("Cache-Control", "no-store");
    res.status(500).json({ error: "search_failed" });
  }
}

/** GET /kart3d/<file>: only names in the manifest, the brotli or gzip copy when the browser takes it. */
export function rfbKartFile(req: Request, res: Response, next: NextFunction): void {
  if (!onThisSite(req)) return next();
  const name = String(req.params.file ?? "");
  const files = kart3dManifest()?.files;
  if (!files || !Object.hasOwn(files, name)) return next();
  const file = files[name];
  const film = file.type.startsWith("video/");
  if (film && !isRfbForklaringsfilmEnabled()) return next();
  // Asked one at a time: with both offered, Express picks the first the browser lists, which is gzip.
  const encoding = file.br && req.acceptsEncodings("br") ? "br" : file.gz && req.acceptsEncodings("gzip") ? "gzip" : null;
  res.setHeader("Content-Type", file.type);
  if (file.br || file.gz) res.vary("Accept-Encoding");
  if (encoding) res.setHeader("Content-Encoding", encoding);
  const onDisk = encoding === "br" ? `${name}.br` : encoding === "gzip" ? `${name}.gz` : name;
  res.sendFile(path.join(kart3dDir(), onDisk), {
    acceptRanges: film, etag: false, lastModified: false, dotfiles: "allow",
    cacheControl: true, maxAge: "365d", immutable: true,
  }, (err) => {
    if (err && !res.headersSent) {
      for (const h of ["Content-Type", "Content-Encoding", "Cache-Control"]) res.removeHeader(h);
      // A part outside the film. The player asks again from the start; a 404 would tell it the film is gone.
      if (film && (err as { status?: number }).status === 416) { res.status(416).setHeader("Content-Range", `bytes */${file.bytes}`); res.end(); return; }
      next();
    }
  });
}

/** GET /kart3d/bakke/<version>/<square>: the ground close to a farm (services/rfb-terreng.ts). 204 where there is none. */
export async function rfbKartGround(req: Request, res: Response, next: NextFunction): Promise<void> {
  if (!onThisSite(req)) return next();
  try {
    const square = await groundSquare(String(req.params.version ?? ""), String(req.params.square ?? ""));
    if (square === null) return next();
    res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
    if (square === "none") { res.status(204).end(); return; }
    res.setHeader("Content-Type", "application/octet-stream");
    res.send(square);
  } catch (err) {
    console.error("[kart] could not read the ground:", err);
    res.setHeader("Cache-Control", "no-store");
    res.status(500).end();
  }
}

const router = Router();
router.get(RFB_KART_POINTS_PATH, rfbKartPoints);
router.get(RFB_KART_SEARCH_PATH, rfbKartSearch);
router.get(`${RFB_KART_CARD_PATH}:id`, rfbKartCard);
router.get(`${KART3D_URL_PREFIX}:file`, rfbKartFile);
router.get(`${GROUND_URL_PREFIX}:version/:square`, rfbKartGround);
export default router;
