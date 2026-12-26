/**
 * The packed browser files of «Bank på» (src/bankpaa/build.js writes them to
 * src/bankpaa/ut/ in a checkout and dist/bankpaa/ut/ in the image): pictures,
 * clips, films, typefaces, styles and scripts.
 *
 * The files keep their names and lie under one address that holds a hash of
 * all of them, /bankpaa/<version>/…, so the styles and scripts can point at
 * their neighbours, and a browser may keep a file for a year: change one file
 * and every address is new. routes/opplevagent-bankpaa.ts serves them, also
 * under an older version (a page that was open during a deploy), then without
 * the year.
 *
 * Kept outside src/public/ for the reason in rfb-kart-filer.ts: express.static
 * would serve them on all three sites with the pages off.
 *
 * Not built: bankpaaManifest() is null and the pages stay the old ones.
 */
import fs from "node:fs";
import path from "node:path";

export const BANKPAA_URL_PREFIX = "/bankpaa/";

export interface BankpaaFile {
  type: string;
  bytes: number;
  /** Size of the brotli and gzip copies (<name>.br, <name>.gz), when there are any. */
  br?: number;
  gz?: number;
}

export interface BankpaaManifest {
  version: string;
  /** «bilder/dor-b.avif» to what is known of it. */
  files: Record<string, BankpaaFile>;
}

const DEFAULT_DIR = path.join(__dirname, "..", "bankpaa", "ut");
let dir = DEFAULT_DIR;
let manifest: BankpaaManifest | null = null;

export function bankpaaDir(): string {
  return dir;
}

/** The manifest, read once; null while the files are not built (looked for again on the next call). */
export function bankpaaManifest(): BankpaaManifest | null {
  if (manifest) return manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(path.join(dir, "manifest.json"), "utf8")) as BankpaaManifest;
  } catch {
    return null;
  }
  return manifest;
}

/** The folder all the addresses start with, «/bankpaa/1a2b3c4d5e/», or null while nothing is built. */
export function bankpaaBase(): string | null {
  const m = bankpaaManifest();
  return m ? `${BANKPAA_URL_PREFIX}${m.version}/` : null;
}

export function hasBankpaaFile(name: string): boolean {
  const m = bankpaaManifest();
  return m !== null && Object.hasOwn(m.files, name);
}

/** Tests build into a folder of their own; null puts the default back. */
export function __setBankpaaDirForTesting(testDir: string | null): void {
  dir = testDir ?? DEFAULT_DIR;
  manifest = null;
}
