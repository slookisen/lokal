/**
 * A look at Opplevagent's «Bank på» pages in production before they are open to
 * everybody (A2A dev-request 2026-12-25-opplevagent-bank-paa-forside-
 * produsentside-og-besoksside), as Rett fra Bonden's new pages had
 * (middleware/rfb-forhandsvisning.ts, where the parts used here are explained):
 *
 *  GET https://opplevagent.no/forhandsvisning/<key>      sets the preview's cookie, on to «/»
 *  GET https://opplevagent.no/forhandsvisning/avslutt    takes it away again
 *
 * The key is the same Fly secret, RFB_FORHANDSVISNING_KEY, so there is one to
 * keep. The cookie is a signature of this site's own, so one site's cookie
 * opens nothing on the other. With it, this browser alone gets the pages as if
 * the four switches were on (services/opplevagent-bankpaa-flags.ts), and its
 * visits are counted as our own (services/internal-traffic.ts).
 */
import type { NextFunction, Request, Response } from "express";
import { getVerticalFromHost } from "../services/analytics-service";
import { runBankpaaPreview } from "../services/opplevagent-bankpaa-flags";
import { handlePreview } from "./rfb-forhandsvisning";

/** The new pages, and what they fetch. The rest of the site is not marked as previewed. */
export const BANKPAA_DEKKET = /^\/(?:for-produsenter(?:\/eksempel|\/navn\.json)?|kategori\/gardssalg\/produsent\/[^/]+|bankpaa\/.+)?$/;

export function opplevagentForhandsvisning(req: Request, res: Response, next: NextFunction): void {
  if (getVerticalFromHost(req.hostname) !== "experiences") return next();
  handlePreview(req, res, next, { message: "opplevagent-bank-paa-1", covered: BANKPAA_DEKKET, run: runBankpaaPreview });
}
