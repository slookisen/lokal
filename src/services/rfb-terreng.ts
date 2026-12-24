/**
 * The ground close to the farms for the 3D map (src/kart3d/naer.js): one file
 * of squares, made by scripts/kart3d/lag-terreng.py and too large for git. The
 * image fetches it while it is built (scripts/kart3d/hent-terreng.js, with the
 * address, size and sha256 in src/kart3d/terreng.json) and it lies beside the
 * map's other files, as kart3d/terreng.pak.
 *
 * No file, or one of another size: groundUrl() is null, and the map stops where
 * the country's own ground is still sharp.
 */
import fs from "node:fs";
import path from "node:path";

export const GROUND_URL_PREFIX = "/kart3d/bakke/";
const SQUARE = /^[nb]-?\d{1,3}(?:\.\d\d)?_-?\d{1,3}(?:\.\d\d)?$/;

interface Ground { fd: number; version: string; from: number; tiles: Map<string, [number, number]> }

const HOME = path.join(__dirname, "..", "kart3d");
let home = HOME;
let ground: Ground | null | undefined;

function open(): Ground | null {
  const file = path.join(home, "terreng.pak");
  if (!fs.existsSync(file)) return null;
  let fd: number | undefined;
  try {
    const { bytes, sha256 } = JSON.parse(fs.readFileSync(path.join(home, "terreng.json"), "utf8")) as { bytes: number; sha256: string };
    fd = fs.openSync(file, "r");
    if (fs.fstatSync(fd).size !== bytes) throw new Error("not the size that terreng.json says");
    const length = Buffer.alloc(4);
    fs.readSync(fd, length, 0, 4, 0);
    const head = Buffer.alloc(length.readUInt32LE(0));
    fs.readSync(fd, head, 0, head.length, 4);
    const { v, tiles } = JSON.parse(head.toString("utf8")) as { v: number; tiles: Record<string, [number, number]> };
    if (v !== 1) throw new Error(`version ${v}`);
    return { fd, version: sha256.slice(0, 8), from: 4 + head.length, tiles: new Map(Object.entries(tiles)) };
  } catch (err) {
    if (fd !== undefined) fs.closeSync(fd);
    console.error("[kart] the ground close to the farms cannot be used:", err);
    return null;
  }
}

/** Opened once; whether the file is there does not change while the server runs. */
const opened = (): Ground | null => (ground === undefined ? (ground = open()) : ground);

/** Where the squares are served, «/kart3d/bakke/<version>/», or null when this server has none. */
export function groundUrl(): string | null {
  const g = opened();
  return g && `${GROUND_URL_PREFIX}${g.version}/`;
}

/** One square; "none" for a place the file has no ground for, null for what is not an address of a square here. */
export async function groundSquare(version: string, name: string): Promise<Buffer | "none" | null> {
  const g = opened();
  if (!g || version !== g.version || !SQUARE.test(name)) return null;
  const where = g.tiles.get(name);
  if (!where) return "none";
  const [offset, size] = where;
  const square = Buffer.allocUnsafe(size);
  const read = await new Promise<number>((resolve, reject) => fs.read(g.fd, square, 0, size, g.from + offset, (err, n) => (err ? reject(err) : resolve(n))));
  if (read !== size) throw new Error(`${name}: ${read} of ${size} bytes`);
  return square;
}

/** Tests bring a folder of their own; null puts the default back. */
export function __setGroundDirForTesting(dir: string | null): void {
  if (ground) fs.closeSync(ground.fd);
  ground = undefined;
  home = dir ?? HOME;
}
