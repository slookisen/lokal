/**
 * porselen.test.ts — A2A dev-request
 * 2026-12-25-finn-tannlege-porselen-ny-nettside: the browser files of
 * Finn-tannlege's new pages.
 *
 *   p1  the build step: every page's script, the heights, the pictures and the
 *       typeface are in the manifest under a name with a hash, and lie on disk
 *       with their compressed copies.
 *   p2  weight: what a visitor to the front page fetches before touching
 *       anything, and with the live map.
 *   p3  the tooth: every specialty on the front page has all its frames.
 *   p4  the camera: Norway is on the map, Svalbard is not; a shot for a set of
 *       points has them all in view, and a point far off does not push the
 *       rest together.
 *
 * Exported runPorselenTests({log}) -> TestSummary; wired into tests/test.ts.
 * Standalone: npx tsx src/porselen/porselen.test.ts
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { TANN_RUTER } from "../routes/dental-v2-forside";
import { DENTAL_V2_TEKST } from "../routes/dental-v2-tekster";

export interface TestSummary {
  passed: number;
  failed: number;
  failures: string[];
}

export function runPorselenTests(opts: { log?: boolean } = {}): TestSummary {
  const log = opts.log ?? false;
  let passed = 0;
  let failed = 0;
  const failures: string[] = [];
  const ok = (cond: boolean, label: string, detail?: unknown): void => {
    if (cond) { passed++; if (log) console.info(`  ✓ ${label}`); return; }
    failed++;
    failures.push(`${label}${detail === undefined ? "" : ` — ${JSON.stringify(detail)?.slice(0, 400)}`}`);
    if (log) console.info(`  ✗ ${failures[failures.length - 1]}`);
  };

  const out = fs.mkdtempSync(path.join(os.tmpdir(), "porselen-"));
  try {
    const { buildPorselen } = require("./build.js") as { buildPorselen: (dir: string) => { entries: Record<string, string>; files: Record<string, { type: string; bytes: number; br?: number; gz?: number }> } };
    const { entries, files } = buildPorselen(out);

    // ── p1 ──
    for (const e of ["forside", "side", "klinikker", "porselen-sans.woff2", "norge-bred.webp", "norge-bred-liten.webp", "norge-hoy.webp", "norge-hoy-liten.webp", "speil.webp", "speil-stort.webp"]) {
      ok(!!entries[e] && /-[0-9A-Za-z]{8}\.\w+$/.test(entries[e]!) && !!files[entries[e]!], `p1a: ${e} is in the manifest under a name with a hash`, entries[e]);
    }
    const onDisk = new Set(fs.readdirSync(out));
    ok(Object.entries(files).every(([name, f]) => onDisk.has(name) && fs.statSync(path.join(out, name)).size === f.bytes && !!f.br === onDisk.has(`${name}.br`) && !!f.gz === onDisk.has(`${name}.gz`)), "p1b: every file is on disk, with the copies the manifest says");
    ok(Object.entries(files).filter(([n]) => /\.(js|bin)$/.test(n)).every(([, f]) => !!f.br && !!f.gz), "p1c: scripts and heights are compressed");
    ok(Object.keys(files).every((n) => /^[A-Za-z0-9_-]+\.[a-z0-9]+$/.test(n)), "p1d: only names that are safe in an address");

    // ── p2 ──
    const sent = (name: string): number => files[name]!.br ?? files[name]!.bytes;
    const script = fs.readFileSync(path.join(out, entries["forside"]!), "utf8");
    const at = (e: string): number => sent(entries[e]!);
    const first = at("forside") + at("porselen-sans.woff2") + Math.max(at("norge-bred.webp"), at("norge-hoy.webp"));
    ok(first < 260 * 1024, "p2a: the front page's script, typeface and picture: under 260 KB", Math.round(first / 1024));
    const live = Object.keys(files).filter((n) => /^(kart|chunk|hoyde|lys|form|skygge)-/.test(n)).reduce((s, n) => s + sent(n), 0);
    ok(live > 0 && live < 620 * 1024, "p2b: what the live map adds: under 620 KB", Math.round(live / 1024));
    ok(!/https?:\/\/(?!www\.w3\.org)/.test(script), "p2c: the script asks no other site for anything");

    // ── p3 ──
    for (const slug of Object.keys(DENTAL_V2_TEKST.spesialister.rader)) {
      const frames = Array.from({ length: TANN_RUTER }, (_, i) => `${slug}-${String(i).padStart(2, "0")}.webp`);
      ok(frames.every((f) => !!entries[f]), `p3: ${slug}: all ${TANN_RUTER} frames`, frames.filter((f) => !entries[f]).slice(0, 3));
      const weight = frames.reduce((s, f) => s + (entries[f] ? sent(entries[f]!) : 0), 0);
      ok(weight < 700 * 1024, `p3: ${slug}: the scene is under 700 KB`, Math.round(weight / 1024));
    }

    // ── p4 ──
    const { place, shotFor, matrix, project } = require("./kamera.js") as any;
    for (const [name, lat, lng] of [["Lindesnes", 57.98, 7.05], ["Vardø", 70.37, 31.1], ["Oslo", 59.91, 10.75], ["Halden", 59.12, 11.39]] as const) ok(place(lat, lng) !== null, `p4a: ${name} is on the map`);
    ok(place(78.22, 15.63) === null, "p4b: Longyearbyen is not");
    const { onMap } = require("./felles.js") as any;
    const spots = onMap([[59.91, 10.75], [78.22, 15.63], [59.33, 18.07], [59.91, 10.75]]);
    ok(spots.length === 2 && spots[0].i === 0 && spots[1].i === 3 && spots[0].x !== spots[1].x, "p4e: a clinic off the map is left out, the others keep their numbers, and two on one spot lie side by side", spots);
    const room = { width: 600, height: 700, f: 875 }; // kart.js: the longer side × 1.25
    const inView = (shot: unknown, points: number[][]): number => { const cam = matrix(shot, { ...room, cx: 0, cy: 0 }); return points.filter((p) => { const [x, y] = project(cam, [p[0], p[1], 0], room.width, room.height); return x >= 0 && x <= room.width && y >= 0 && y <= room.height; }).length; };
    const town = Array.from({ length: 60 }, (_, i) => [1 + (i % 10) / 40, -4 + Math.floor(i / 10) / 40]);
    const land = [[-1.4, -5.8], [0.6, -6], [2.6, 7.8], [0, 0]];
    for (const [what, points] of [["a town", town], ["the whole country", land], ["one clinic", [[1, 1]]]] as const) ok(inView(shotFor(points, room), points as number[][]) === points.length, `p4c: ${what}: every point is in view`);
    const wide = shotFor([...town, [2.6, 7.8]], room).r;
    ok(wide < shotFor([...town.slice(0, 10), [2.6, 7.8]], room).r / 2, "p4d: one clinic far off does not push sixty together", wide);
  } catch (err: any) {
    failed++;
    failures.push(`threw: ${err?.stack || err}`);
  } finally {
    fs.rmSync(out, { recursive: true, force: true });
  }
  return { passed, failed, failures };
}

if (require.main === module) {
  const r = runPorselenTests({ log: process.argv.includes("--log") });
  console.log(`porselen: ${r.passed} passed, ${r.failed} failed`);
  for (const f of r.failures) console.log(`✗ ${f}`);
  process.exit(r.failed ? 1 : 0);
}
