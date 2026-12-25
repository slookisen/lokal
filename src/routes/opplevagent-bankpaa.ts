/**
 * Addresses of Opplevagent's «Bank på» pages (A2A dev-request 2026-12-25-
 * opplevagent-bank-paa-forside-produsentside-og-besoksside):
 *
 *   GET /bankpaa/<version>/<file>       pictures, clips, films, styles, scripts
 *   GET /for-produsenter                the page for those who make drinks
 *   GET /for-produsenter/eksempel       the invented place; ?sted=<slug> with that producer's name over the door
 *   GET /for-produsenter/navn.json      the producers' names and places, for the search on the page
 *
 * Mounted first in routes/experiences-seo.ts, so only opplevagent.no has them,
 * and handed what they need from there (that file imports this one). Every one
 * passes the request on, to the site's ordinary 404, while its switch is off.
 */
import path from "node:path";
import { Router, type NextFunction, type Request, type Response } from "express";
import {
  bankpaaDir, bankpaaManifest,
} from "../services/opplevagent-bankpaa-filer";
import {
  isAnyBankpaaPageEnabled, isOpplevagentForProdusenterEnabled, isOpplevagentHandverksfilmEnabled,
} from "../services/opplevagent-bankpaa-flags";
import type { Dor } from "../services/opplevagent-dorer";
import { EKSEMPEL_PATH, FOR_PRODUSENTER_PATH, esc } from "./opplevagent-bankpaa-grunn";
import { EKSEMPEL, PRODUSENT } from "./opplevagent-bankpaa-tekster";
import {
  type EksempelValg, eksempelHode, eksempelKropp, eksempelTittel, erDrikk, produsenterHode, produsenterKropp, type ProdusenterData,
} from "./opplevagent-for-produsenter";

export interface BankpaaDeps {
  baseUrl: () => string;
  /** Icons, manifest and service worker, as on every page of the site. */
  headTags: () => string;
  ogImage: () => string;
  dorer: () => Dor[];
  ai: () => ProdusenterData["ai"];
}

/** /bankpaa/<version>/… Under this version's address a file never changes; under any other it is given, but not to keep. */
export function bankpaaFil(req: Request, res: Response, next: NextFunction): void {
  const m = bankpaaManifest();
  if (!m || !isAnyBankpaaPageEnabled()) return next();
  const at = req.path.indexOf("/", "/bankpaa/".length);
  const version = req.path.slice("/bankpaa/".length, at);
  const name = req.path.slice(at + 1);
  if (at < 0 || !Object.hasOwn(m.files, name)) return next();
  const file = m.files[name];
  if (name.startsWith("film/") && !isOpplevagentHandverksfilmEnabled()) return next();
  const video = file.type.startsWith("video/");
  // Asked one at a time: with both offered, Express picks the first the browser lists, which is gzip.
  const encoding = file.br && req.acceptsEncodings("br") ? "br" : file.gz && req.acceptsEncodings("gzip") ? "gzip" : null;
  res.setHeader("Content-Type", file.type);
  if (file.br || file.gz) res.vary("Accept-Encoding");
  if (encoding) res.setHeader("Content-Encoding", encoding);
  const keep = version === m.version;
  res.sendFile(path.join(bankpaaDir(), encoding === "br" ? `${name}.br` : encoding === "gzip" ? `${name}.gz` : name), {
    acceptRanges: video, etag: false, lastModified: false, dotfiles: "allow",
    cacheControl: true, maxAge: keep ? "365d" : 0, immutable: keep,
  }, (err) => {
    if (!err || res.headersSent) return;
    for (const h of ["Content-Type", "Content-Encoding", "Cache-Control"]) res.removeHeader(h);
    // A part outside the clip: the player asks again from the start. A 404 would tell it the clip is gone.
    if (video && (err as { status?: number }).status === 416) { res.status(416).setHeader("Content-Range", `bytes */${file.bytes}`); res.end(); return; }
    next();
  });
}

interface Hode { tittel: string; beskrivelse: string; sti: string; robots: string }

function side(deps: BankpaaDeps, h: Hode, files: string, body: string): string {
  const url = `${deps.baseUrl()}${h.sti}`;
  return `<!doctype html>
<html lang="nb">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(h.tittel)}</title>
<meta name="description" content="${esc(h.beskrivelse)}">
<meta name="robots" content="${h.robots}">
<meta name="theme-color" content="#0a1312">
<link rel="canonical" href="${esc(url)}">
${deps.headTags()}
<meta property="og:title" content="${esc(h.tittel)}">
<meta property="og:description" content="${esc(h.beskrivelse)}">
<meta property="og:type" content="website">
<meta property="og:url" content="${esc(url)}">
<meta property="og:locale" content="nb_NO">
<meta property="og:site_name" content="Opplevagent">
<meta property="og:image" content="${esc(deps.ogImage())}">
<meta name="twitter:card" content="summary_large_image">
${files}
</head>
<body>
${body}
</body>
</html>`;
}

const SCRIPT_TYPE: Record<string, string> = { b: "ol", d: "destillat", s: "sider" };

export function bankpaaRouter(deps: BankpaaDeps): Router {
  const router = Router();
  const open = () => isOpplevagentForProdusenterEnabled() && bankpaaManifest() !== null;
  const dorer = (): Dor[] => { try { return deps.dorer(); } catch { return []; } }; // database not open

  router.get(/^\/bankpaa\/[^/]+\/.+$/, bankpaaFil);

  router.get(FOR_PRODUSENTER_PATH, (_req, res, next) => {
    if (!open()) return next();
    const doors = dorer();
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.setHeader("Cache-Control", "public, max-age=300");
    res.send(side(deps, {
      tittel: PRODUSENT.tittel, beskrivelse: PRODUSENT.beskrivelse, sti: FOR_PRODUSENTER_PATH, robots: "index, follow, max-snippet:-1, max-image-preview:large",
    }, produsenterHode(), produsenterKropp({ antall: doors.length, noenTarImot: doors.some((d) => d.tar), ai: deps.ai() })));
  });

  router.get(EKSEMPEL_PATH, (req, res, next) => {
    if (!open()) return next();
    const slug = typeof req.query.sted === "string" ? req.query.sted : "";
    const own = slug ? dorer().find((d) => d.slug === slug) : undefined;
    const valg: EksempelValg = {
      type: erDrikk(req.query.type) ? req.query.type : erDrikk(SCRIPT_TYPE[own?.type ?? ""]) ? SCRIPT_TYPE[own?.type ?? ""] as EksempelValg["type"] : "destillat",
      eget: own ? { navn: own.navn, slug: own.slug } : null,
    };
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.setHeader("Cache-Control", "public, max-age=300");
    res.setHeader("X-Robots-Tag", "noindex, follow");
    // Never indexed: an invented place, or a real name over an invented one.
    res.send(side(deps, { tittel: eksempelTittel(valg), beskrivelse: EKSEMPEL.beskrivelse, sti: EKSEMPEL_PATH, robots: "noindex, follow" },
      eksempelHode(valg), eksempelKropp(valg)));
  });

  router.get(`${FOR_PRODUSENTER_PATH}/navn.json`, (_req, res, next) => {
    if (!open()) return next();
    res.setHeader("Cache-Control", "public, max-age=300");
    res.setHeader("X-Robots-Tag", "noindex");
    res.json(dorer().map((d) => [d.navn, d.slug, d.sted, d.ord]));
  });
  return router;
}
