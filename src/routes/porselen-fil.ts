/**
 * GET /porselen/<file> (A2A dev-request
 * 2026-12-25-finn-tannlege-porselen-ny-nettside): the packed files of
 * Finn-tannlege's new pages, only names in the manifest, the brotli or gzip
 * copy when the browser takes it. As rfbKartFile in rfb-kart.ts. next() while
 * the pages are off.
 */
import type { NextFunction, Request, Response } from "express";
import path from "node:path";
import { isDentalKartEnabled } from "../services/dental-design-flags";
import { porselenDir, porselenManifest } from "../services/dental-porselen-filer";

export function porselenFile(req: Request, res: Response, next: NextFunction): void {
  if (!isDentalKartEnabled()) return next();
  const name = String(req.params.file ?? "");
  const files = porselenManifest()?.files;
  if (!files || !Object.hasOwn(files, name)) return next();
  const file = files[name]!;
  // Asked one at a time: with both offered, Express picks the first the browser lists, which is gzip.
  const encoding = file.br && req.acceptsEncodings("br") ? "br" : file.gz && req.acceptsEncodings("gzip") ? "gzip" : null;
  res.setHeader("Content-Type", file.type);
  if (file.br || file.gz) res.vary("Accept-Encoding");
  if (encoding) res.setHeader("Content-Encoding", encoding);
  const onDisk = encoding === "br" ? `${name}.br` : encoding === "gzip" ? `${name}.gz` : name;
  res.sendFile(path.join(porselenDir(), onDisk), {
    acceptRanges: false, etag: false, lastModified: false, dotfiles: "allow", cacheControl: true, maxAge: "365d", immutable: true,
  }, (err) => {
    if (err && !res.headersSent) {
      for (const h of ["Content-Type", "Content-Encoding", "Cache-Control"]) res.removeHeader(h);
      next();
    }
  });
}
