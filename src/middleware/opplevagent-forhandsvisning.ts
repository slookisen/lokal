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
 * the switches were on (services/opplevagent-bankpaa-flags.ts), and its
 * visits are counted as our own (services/internal-traffic.ts).
 */
import type { NextFunction, Request, Response } from "express";
import { getVerticalFromHost } from "../services/analytics-service";
import { runBankpaaPreview } from "../services/opplevagent-bankpaa-flags";
import { handlePreview } from "./rfb-forhandsvisning";

/**
 * The new pages, and what they fetch. The rest of the site is not marked as previewed.
 * From kategori/gardssalg/book on: the small pages around a visit (routes/opplevagent-enkle-sider.ts).
 * The last two lines are «Gå ut» (routes/opplevagent-gaa-ut.ts) and the pages people read (routes/opplevagent-lesesider.ts).
 * `eier/[^/]+` ends before «/portal» and the owner's other pages, which stay as they are.
 */
export const BANKPAA_DEKKET = new RegExp("^/(?:" + [
  "for-produsenter(?:/eksempel|/navn\\.json)?", "kategori/gardssalg/produsent/[^/]+", "bankpaa/.+",
  "kategori/gardssalg/(?:book/[^/]+(?:/confirm/[^/]+)?|status/[^/]+/[^/]+(?:/avlys)?|svar/[^/]+(?:/avlys)?|(?:gjestesvar|bekreft|eier)/[^/]+)",
  "for-tilbydere/finn", "kategori/gardssalg/[^/]+",
  "opplevelser", "(?:kategori|fylke|kommune)/[^/]+", "kategori/(?!gardssalg/)[^/]+/[^/]+", "sok", "reise", "(?:opplevelse|tilbyder)/[^/]+",
  "kontakt", "personvern", "vilkar", "slik-rangerer-vi", "proveniens", "for-tilbydere", "slik-fungerer-det", "guide-bli-funnet-av-ai", "guide-opplevelser-mcp", "avmeld/[^/]+",
].join("|") + ")?$");

export function opplevagentForhandsvisning(req: Request, res: Response, next: NextFunction): void {
  if (getVerticalFromHost(req.hostname) !== "experiences") return next();
  handlePreview(req, res, next, { message: "opplevagent-bank-paa-1", covered: BANKPAA_DEKKET, run: runBankpaaPreview });
}
