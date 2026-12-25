/**
 * The packed browser files of Finn-tannlege's new pages (src/porselen/build.js
 * writes them to src/porselen/ut/ in a checkout and dist/porselen/ut/ in the
 * image): scripts, the porcelain map's heights and light, pictures and the
 * typeface. As services/rfb-kart-filer.ts: every name carries a hash of its
 * content, so the browser may keep a file for a year, and they lie outside
 * src/public/, which express.static serves on every site.
 *
 * No manifest (a checkout where the files are not built): porselenUrl() is
 * null, and the pages work without pictures and scripts.
 */
import fs from "node:fs";
import path from "node:path";

export const PORSELEN_URL_PREFIX = "/porselen/";

export interface PorselenFile { type: string; bytes: number; br?: number; gz?: number }
export interface PorselenManifest { entries: Record<string, string>; files: Record<string, PorselenFile> }

const DEFAULT_DIR = path.join(__dirname, "..", "porselen", "ut");
let dir = DEFAULT_DIR;
let manifest: PorselenManifest | null = null;

export function porselenDir(): string {
  return dir;
}

export function porselenManifest(): PorselenManifest | null {
  if (manifest) return manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(path.join(dir, "manifest.json"), "utf8")) as PorselenManifest;
  } catch {
    return null;
  }
  return manifest;
}

/** The address of a script («forside»), a picture («norge-bred.webp») or the typeface, or null when it is not built. */
export function porselenUrl(entry: string): string | null {
  const m = porselenManifest();
  return m && Object.hasOwn(m.entries, entry) ? PORSELEN_URL_PREFIX + m.entries[entry] : null;
}

/** Tests build into a folder of their own; null puts the default back. */
export function __setPorselenDirForTesting(testDir: string | null): void {
  dir = testDir ?? DEFAULT_DIR;
  manifest = null;
}
