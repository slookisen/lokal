/**
 * The packed browser files of the 3D map (src/kart3d/build.js writes them
 * to src/kart3d/ut/ in a checkout and dist/kart3d/ut/ in the image): the
 * JavaScript, and the height, normal and mask maps in two sizes. Every name
 * carries a hash of its content, so a changed file has a new name and the
 * browser may keep a file for a year. The manifest lists the files, their
 * type and which compressed copies lie beside them.
 *
 * Like the WebMCP scripts (webmcp-flags.ts) they are kept outside src/public/:
 * express.static would serve them on all three sites with the pages off.
 * routes/rfb-kart.ts serves them, and routes/agentplatform-site.ts on its own host.
 *
 * No manifest (a checkout where the files are not built): kart3dManifest() is
 * null, the pages keep their still picture and load no 3D.
 */
import fs from "node:fs";
import path from "node:path";
import type { NextFunction, Request, Response } from "express";

export const KART3D_URL_PREFIX = "/kart3d/";

export interface Kart3dFile {
  type: string;
  bytes: number;
  /** Size of the brotli copy (<name>.br), when there is one. */
  br?: number;
  /** Size of the gzip copy (<name>.gz), when there is one. */
  gz?: number;
}

export interface Kart3dManifest {
  /** Entry name («kart») to file name. */
  entries: Record<string, string>;
  files: Record<string, Kart3dFile>;
}

const DEFAULT_DIR = path.join(__dirname, "..", "kart3d", "ut");
let dir = DEFAULT_DIR;
let manifest: Kart3dManifest | null = null;

export function kart3dDir(): string {
  return dir;
}

/** The manifest, read once; null while the files are not built (looked for again on the next call). */
export function kart3dManifest(): Kart3dManifest | null {
  if (manifest) return manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(path.join(dir, "manifest.json"), "utf8")) as Kart3dManifest;
  } catch {
    return null;
  }
  return manifest;
}

/** The address of an entry («/kart3d/kart-ABCD1234.js»), or null when it is not built. */
export function kart3dEntryUrl(entry: string): string | null {
  const m = kart3dManifest();
  return m && Object.hasOwn(m.entries, entry) ? KART3D_URL_PREFIX + m.entries[entry] : null;
}

/** Answers GET /kart3d/<file>: only names in the manifest, the brotli or gzip copy when the browser takes it. */
export function sendKart3dFile(req: Request, res: Response, next: NextFunction, { films }: { films: boolean }): void {
  const name = String(req.params.file ?? "");
  const files = kart3dManifest()?.files;
  if (!files || !Object.hasOwn(files, name)) return next();
  const file = files[name];
  const film = file.type.startsWith("video/");
  if (film && !films) return next();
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

/** Tests build into a folder of their own; null puts the default back. */
export function __setKart3dDirForTesting(testDir: string | null): void {
  dir = testDir ?? DEFAULT_DIR;
  manifest = null;
}
