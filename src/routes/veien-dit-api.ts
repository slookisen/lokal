/**
 * veien-dit-api.ts — the two addresses of «Veien dit» (A2A dev-request
 * 2026-12-25-veien-dit-kart-paa-profilene, slice S2).
 *
 *   POST /api/marketplace/veien-dit   Rett fra Bonden's producers  VEIEN_DIT_RFB_ENABLED
 *   POST /api/opplevelser/veien-dit   Opplevagent's profiles       VEIEN_DIT_OPPLEVAGENT_ENABLED
 *
 * Body (JSON): { "id": "<profile id>", "lat": 60.1, "lng": 11.2 } and nothing
 * else. The position is never read from the address. Like /reise, the platform
 * is given by the mount and cannot be chosen by the request.
 *
 *   200 { resultat: "rute", linje: [[lat, lng], …], km, minutter, ferge }
 *   200 { resultat: "omraade", sted, km }
 *   200 { resultat: "ingen" }          no reason given, see veien-dit-service.ts
 *   400 { feil: "ugyldig" }   403 { feil: "avvist" } (another site)
 *   404 { feil: "ukjent" }    every id without a public profile here
 *   429 { feil: "for_mange" } 413 { feil: "ugyldig" }
 *
 *   POST /api/marketplace/veien-dit/tall   { "id", "kind": "aapnet" | "google_maps" }   VEIEN_DIT_RFB_ENABLED (S3a)
 *
 * tells that the panel on a profile was opened, or left for Google Maps
 * (services/rfb-veien-tall.ts). 204 whether it was counted or not; our own
 * visits are not. No position is read or taken there.
 *
 * Codes only, no text for people. Every answer is no-store. Flag off (default):
 * the request passes through and is answered as an address that does not exist.
 */

import type { Express, NextFunction, Request, Response } from "express";
import { getDb } from "../database/init";
import { checkSameOriginWrite } from "../middleware/same-origin-write";
import { rfbForhandsvisning } from "../middleware/rfb-forhandsvisning";
import { veienDitLimiter } from "../middleware/security";
import { isOwnerRequest } from "../services/analytics-service";
import { recordVeien, VEIEN_KINDS, type VeienKind } from "../services/rfb-veien-tall";
import { clientClassForUA } from "../services/traffic-classifier";
import { isVeienDitEnabled, veienDit, type VeienDitPlatform } from "../services/veien-dit-service";
import type { LatLng } from "../services/route-geometry";

export const VEIEN_DIT_PATHS: Record<VeienDitPlatform, string> = {
  rfb: "/api/marketplace/veien-dit",
  opplevagent: "/api/opplevelser/veien-dit",
};

export const VEIEN_DIT_TALL_PATH = `${VEIEN_DIT_PATHS.rfb}/tall`;

/** Profile ids are uuids and short slugs like «exp-12»; never longer than this. */
const ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,79}$/;

const inRange = (v: unknown, max: number): v is number => typeof v === "number" && Number.isFinite(v) && Math.abs(v) <= max;

export function readVeienDitBody(body: unknown): { id: string; position: LatLng } | null {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  const { id, lat, lng, ...rest } = body as Record<string, unknown>;
  if (Object.keys(rest).length > 0) return null;
  if (typeof id !== "string" || !ID.test(id) || !inRange(lat, 90) || !inRange(lng, 180)) return null;
  return { id, position: { lat, lng } };
}

/** Flag off: `next("route")` leaves this route before the limiter, so not even its headers show. */
function gate(platform: VeienDitPlatform) {
  return (_req: Request, res: Response, next: NextFunction): void => {
    if (!isVeienDitEnabled(platform)) return next("route");
    res.setHeader("Cache-Control", "no-store");
    next();
  };
}

function handler(platform: VeienDitPlatform) {
  return async (req: Request, res: Response): Promise<void> => {
    if (checkSameOriginWrite(req, VEIEN_DIT_PATHS[platform]).refused) { res.status(403).json({ feil: "avvist" }); return; }
    const asked = readVeienDitBody(req.body);
    if (!asked) { res.status(400).json({ feil: "ugyldig" }); return; }
    try {
      const svar = await veienDit(platform, asked.id, asked.position, req.get("user-agent") || "");
      if (svar) res.json(svar); else res.status(404).json({ feil: "ukjent" });
    } catch (err) {
      // The name only: a message could repeat something from the request.
      console.error(`[veien-dit] failed (${err instanceof Error ? err.name : "error"})`);
      res.json({ resultat: "ingen" });
    }
  };
}

function countVisit(req: Request, res: Response): void {
  if (checkSameOriginWrite(req, VEIEN_DIT_TALL_PATH).refused) { res.status(403).json({ feil: "avvist" }); return; }
  const { id, kind, ...rest } = (req.body && typeof req.body === "object" ? req.body : {}) as Record<string, unknown>;
  if (Object.keys(rest).length > 0 || typeof id !== "string" || !ID.test(id) || !VEIEN_KINDS.includes(kind as VeienKind)) { res.status(400).json({ feil: "ugyldig" }); return; }
  if (!isOwnerRequest(req)) {
    try { recordVeien(getDb(), id, kind as VeienKind, clientClassForUA(req.get("user-agent") || "") !== "human"); }
    catch (err) { console.error(`[veien-dit] not counted (${err instanceof Error ? err.name : "error"})`); }
  }
  res.status(204).end();
}

/**
 * A body that is not valid JSON fails in the global express.json(), and
 * Express would then print (and outside production answer with) the parser's
 * message, which quotes the body: here, a position. The path is read from
 * originalUrl, since the parser runs before the /en prefix is taken off. It
 * runs before the secret preview too, so that is asked again here.
 */
export function veienDitBodyError(err: any, req: Request, res: Response, next: NextFunction): void {
  const path = (req.originalUrl || "").split("?")[0].replace(/^\/(?:en|sv)(?=\/)/, "").replace(/\/+$/, "").toLowerCase();
  const platform = path === VEIEN_DIT_TALL_PATH ? "rfb" : (Object.keys(VEIEN_DIT_PATHS) as VeienDitPlatform[]).find((p) => VEIEN_DIT_PATHS[p] === path);
  if (!platform || res.headersSent) return next(err);
  rfbForhandsvisning(req, res, () => {
    if (!isVeienDitEnabled(platform)) return next(err);
    res.setHeader("Cache-Control", "no-store");
    res.status(err?.status === 413 ? 413 : 400).json({ feil: "ugyldig" });
  });
}

export function mountVeienDit(app: Express): void {
  for (const platform of Object.keys(VEIEN_DIT_PATHS) as VeienDitPlatform[]) {
    app.post(VEIEN_DIT_PATHS[platform], gate(platform), veienDitLimiter, handler(platform));
  }
  app.post(VEIEN_DIT_TALL_PATH, gate("rfb"), countVisit);
  app.use(veienDitBodyError);
}
