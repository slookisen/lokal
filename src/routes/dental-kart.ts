/**
 * What the porcelain map asks for (A2A dev-request
 * 2026-12-25-finn-tannlege-porselen-ny-nettside), on finn-tannlege.com only
 * and only while a page with the map is on (isDentalKartEnabled):
 *
 *  GET /api/kart/tannlege/sok?q=   the search field of the front page: the first clinics as /sok lists them, and a
 *                                  point for each clinic found. Read as /sok reads it (planDentalSearch), and logged
 *                                  as a map search. `sted=<slug>` instead of `q`: the clinics of that /sted page.
 *  GET /api/kart/tannlege          every public clinic with its point, for «Nær meg»: the browser sorts them itself,
 *                                  so no address of ours is ever given a position.
 *
 * Both say of a clinic only what its card on /sok says (clinicCardParts).
 *
 *  GET /api/kart/tannlege/utvalg?  for the street map (2026-12-26-finn-tannlege-gatekart), while its switch is on: which
 *                                  of them a list page lists, on all its pages together (dentalMapSelection), by org.nr
 *                                  or id. `nokler` is null when that is everyone.
 */
import { Router, type NextFunction, type Request, type Response } from "express";
import { promisify } from "node:util";
import zlib from "node:zlib";
import { analyticsService, getVerticalFromHost } from "../services/analytics-service";
import { isDentalGatekartEnabled, isDentalKartEnabled } from "../services/dental-design-flags";
import { DENTAL_MAP_POINTS_TTL_MS, dentalMapEntries, dentalMapPoint } from "../services/dental-kart";
import { planDentalSearch } from "../services/dental-query-parser";
import { getDentalSearchGazetteer } from "../services/dental-search-gazetteer";
import { countPublicDentalAgents, listPoststeder, listPublicDentalAgents, type DentalAgentRow } from "../services/dental-store";
import { capFreeText } from "../utils/free-text";
import { klinikknavn } from "../utils/klinikknavn";
import { clinicCardParts, dentalMapSelection, findStedGroup, stedFilter, titleCasePoststed } from "./dental-seo";

export const DENTAL_KART_POINTS_PATH = "/api/kart/tannlege";
export const DENTAL_KART_SEARCH_PATH = "/api/kart/tannlege/sok";
export const DENTAL_KART_SELECTION_PATH = "/api/kart/tannlege/utvalg";

/** Clinics in the list on the front page; the rest are gold on the map and rows on /sok. */
export const DENTAL_KART_ROWS = 7;
/** As many drops as src/porselen/kart.js draws. */
export const DENTAL_KART_MOST_POINTS = 1200;

/** [lat, lng, 1 when only the postnummer or place is known, name, org.nr or id] */
export type DentalKartPoint = [lat: number, lng: number, approx: 0 | 1, name: string, key: string];

export interface DentalKartRow {
  navn: string;
  sti: string;
  sted: string;
  merker: Array<[cls: string, label: string]>;
  ring: { href: string; label: string } | null;
  /** Its place in `punkter`, or -1 when the map cannot say where it is. */
  punkt: number;
}

export interface DentalKartAnswer {
  sporring: string;
  antall: number;
  /** The page with all of them. */
  side: string;
  /** How the words were read, as on /sok («Tolket som: …»), and whether that reading found nothing. */
  tolket_som: string[];
  fallback: boolean;
  klinikker: DentalKartRow[];
  punkter: DentalKartPoint[];
}

const onThisSite = (req: Request): boolean => isDentalKartEnabled() && getVerticalFromHost(req.hostname) === "dental";
const keyOf = (r: { id: string; org_nr?: string | null }): string => { const org = (r.org_nr ?? "").replace(/\s/g, ""); return /^\d{9}$/.test(org) ? org : r.id; };

function rowOf(stored: DentalAgentRow, punkt: number): DentalKartRow {
  const c = clinicCardParts(stored);
  return { navn: c.name, sti: c.href, sted: c.place, merker: c.badges, ring: c.phone, punkt };
}

export function dentalKartSearch(req: Request, res: Response, next: NextFunction): void {
  if (!onThisSite(req)) return next();
  const started = Date.now();
  const q = capFreeText((typeof req.query.q === "string" ? req.query.q : "").trim());
  const sted = typeof req.query.sted === "string" ? findStedGroup(req.query.sted.toLowerCase()) : undefined;
  if (!q && !sted) { res.status(400).json({ error: "query_missing" }); return; }
  try {
    const plan = sted ? { filter: stedFilter(sted), count: countPublicDentalAgents(stedFilter(sted)), tolkning: null } : planDentalSearch({
      query: q, explicit: {},
      gazetteer: () => getDentalSearchGazetteer(listPoststeder),
      count: (f) => countPublicDentalAgents(f as any),
    });
    const first = plan.count ? listPublicDentalAgents(plan.filter as any, DENTAL_KART_ROWS, 0) : [];
    const at = new Map<string, number>();
    const punkter: DentalKartPoint[] = [];
    if (plan.count) {
      for (const e of dentalMapEntries(plan.filter as any, DENTAL_KART_MOST_POINTS)) {
        at.set(e.id, punkter.length);
        punkter.push([e.lat, e.lng, e.approx ? 1 : 0, klinikknavn(e.navn), keyOf(e)]);
      }
      // A search with more hits than the map draws: the ones in the list are there all the same.
      for (const a of first) {
        const p = at.has(a.id) ? null : dentalMapPoint(a);
        if (p) { at.set(a.id, punkter.length); punkter.push([p.lat, p.lng, p.approx ? 1 : 0, klinikknavn(a.navn), keyOf(a)]); }
      }
    }
    analyticsService.logMapSearch(req, Date.now() - started, { query: sted ? titleCasePoststed(sted.row.poststed) : q, resultCount: plan.count });
    res.setHeader("Cache-Control", "private, max-age=60");
    res.json({
      sporring: sted ? titleCasePoststed(sted.row.poststed) : q, antall: plan.count,
      side: sted ? `/sted/${String(req.query.sted).toLowerCase()}` : `/sok?q=${encodeURIComponent(q)}`,
      tolket_som: sted ? [titleCasePoststed(sted.row.poststed)] : [...(plan.tolkning?.tolket_som ?? [])], fallback: plan.tolkning?.fallback ?? false,
      klinikker: first.map((a) => rowOf(a, at.get(a.id) ?? -1)), punkter,
    } satisfies DentalKartAnswer);
  } catch (err) {
    console.error("[dental-kart] search failed:", err);
    res.setHeader("Cache-Control", "no-store");
    res.status(500).json({ error: "search_failed" });
  }
}

export interface DentalKartSelection {
  /** As many as the page says. */
  antall: number;
  /** Those the map can place, or null when the page has every clinic. */
  nokler: string[] | null;
}

export function dentalKartSelection(req: Request, res: Response, next: NextFunction): void {
  if (!onThisSite(req) || !isDentalGatekartEnabled()) return next();
  try {
    const filter = dentalMapSelection(req.query);
    if (!filter) { res.status(404).json({ error: "no_such_page" }); return; }
    const antall = countPublicDentalAgents(filter);
    const everyone = antall === countPublicDentalAgents({});
    res.setHeader("Cache-Control", "private, max-age=60");
    res.json({ antall, nokler: everyone ? null : dentalMapEntries(filter, antall).map(keyOf) } satisfies DentalKartSelection);
  } catch (err) {
    console.error("[dental-kart] selection failed:", err);
    res.setHeader("Cache-Control", "no-store");
    res.status(500).json({ error: "selection_failed" });
  }
}

/** [lat, lng, approx, name, key, place, phone, badges as «class|label»]. */
export type DentalKartNearRow = [...DentalKartPoint, string, string, string[]];

type AllPoints = { until: number; json: Buffer; gzip: Buffer };
let all: AllPoints | null = null;
let building: Promise<AllPoints> | null = null;

/** Built a page of rows at a time, so other visitors are answered in between, and once for everybody who waits. */
function allPoints(): Promise<AllPoints> {
  if (all && Date.now() < all.until) return Promise.resolve(all);
  building ??= buildAllPoints().then((built) => (all = built)).finally(() => { building = null; });
  return building;
}

async function buildAllPoints(): Promise<AllPoints> {
  const rows: DentalKartNearRow[] = [];
  const step = 200;
  for (let offset = 0; ; offset += step) {
    const page = listPublicDentalAgents({} as any, step, offset);
    for (const a of page) {
      const p = dentalMapPoint(a);
      if (!p) continue;
      const c = clinicCardParts(a);
      // Whether it is open changes with the clock; the list that follows a search says it.
      const badges = c.badges.filter(([cls]) => cls !== "badge-open" && cls !== "badge-closed").map(([cls, label]) => `${cls}|${label}`);
      rows.push([p.lat, p.lng, p.approx ? 1 : 0, c.name, keyOf(a), c.place, c.phone?.label ?? "", badges]);
    }
    if (page.length < step) break;
    await new Promise((go) => setImmediate(go));
  }
  const json = Buffer.from(JSON.stringify(rows));
  return { until: Date.now() + DENTAL_MAP_POINTS_TTL_MS, json, gzip: await promisify(zlib.gzip)(json, { level: 6 }) };
}

export async function dentalKartPoints(req: Request, res: Response, next: NextFunction): Promise<void> {
  if (!onThisSite(req)) return next();
  try {
    const answer = await allPoints();
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    res.setHeader("Cache-Control", "public, max-age=600");
    res.vary("Accept-Encoding");
    if (req.acceptsEncodings("gzip")) { res.setHeader("Content-Encoding", "gzip"); res.send(answer.gzip); } else res.send(answer.json);
  } catch (err) {
    console.error("[dental-kart] could not build the points:", err);
    res.setHeader("Cache-Control", "no-store");
    res.status(500).json({ error: "points_failed" });
  }
}

/** Test-only: forget the built points. */
export function __resetDentalKartPointsForTesting(): void {
  all = null;
  building = null;
}

const router = Router();
router.get(DENTAL_KART_SEARCH_PATH, dentalKartSearch);
router.get(DENTAL_KART_SELECTION_PATH, dentalKartSelection);
router.get(DENTAL_KART_POINTS_PATH, dentalKartPoints);
export default router;
