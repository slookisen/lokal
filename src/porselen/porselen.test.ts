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
 *   p5  the street map (A2A dev-request 2026-12-26-finn-tannlege-gatekart):
 *       nobody fetches it, or names Kartverket, before opening it; at every
 *       step inwards each clinic is in one bubble and no two gold bubbles
 *       touch; close up an exact address and one only about there are never
 *       one bubble; names lie clear of everything, and what can be pressed
 *       does not lie over its neighbour; and a press on the
 *       porcelain map finds the place it was on.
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

    // ── p5 ──
    const scripts = Object.keys(files).filter((n) => n.endsWith(".js"));
    const text = (n: string): string => fs.readFileSync(path.join(out, n), "utf8");
    const streets = scripts.filter((n) => text(n).includes("cache.kartverket.no"));
    ok(streets.length === 1 && /^gatekart-/.test(streets[0]!), "p5a: one file holds the street map and the way to Kartverket", streets);
    ok(sent(streets[0]!) < 52 * 1024, "p5b: it is under 52 KB", Math.round(sent(streets[0]!) / 1024));
    ok(text(streets[0]!).includes("BSD") && /Leaflet/.test(text(streets[0]!)), "p5b: with Leaflet's licence line");
    /** What a page's script fetches by itself: the files it names with a plain import, and theirs. */
    const atOnce = (n: string, had = new Set<string>()): Set<string> => { if (!had.has(n)) { had.add(n); for (const m of text(n).matchAll(/(?:from|import)\s*"\.\/([^"]+)"/g)) atOnce(m[1]!, had); } return had; };
    for (const e of ["forside", "side", "klinikker"]) ok(!atOnce(entries[e]!).has(streets[0]!), `p5c: ${e} does not fetch it before somebody is about to open it`, [...atOnce(entries[e]!)]);

    const { CLOSE, DEEPEST, bubblesOf, fromEarth, namesOf, reachOf, sizeOf, spotsOf, toEarth, viewOf } = require("./gatekart-bobler.js") as any;
    let seed = 7;
    const chance = (): number => (seed = (seed * 16807) % 2147483647) / 2147483647;
    const four = (x: number): number => Number(x.toFixed(4));
    const rows: number[][] = [];
    for (const [lat, lng, n, spread] of [[59.914, 10.74, 900, 0.03], [60.39, 5.32, 200, 0.03], [69.65, 18.95, 60, 0.05], [61.5, 9, 300, 2.5]] as const) for (let i = 0; i < n; i++) {
      const approx = chance() < 0.35;
      const [y, x] = [lat + (chance() + chance() - 1) * spread, lng + (chance() + chance() - 1) * spread * 2];
      rows.push(approx ? [Number(y.toFixed(2)), Number(x.toFixed(2)), 1] : [four(y), four(x), 0]);
      if (!approx && chance() < 0.3) rows.push([four(y), four(x), 0]); // two in one doorway
    }
    const all = spotsOf(rows);
    ok(all.length < rows.length && all.reduce((s: number, x: any) => s + x.rows.length, 0) === rows.length, "p5d: clinics in one place are one spot, and none is lost", [rows.length, all.length]);
    const back = fromEarth(toEarth(69.6492, 18.9553));
    ok(Math.abs(back[0] - 69.6492) < 1e-9 && Math.abs(back[1] - 18.9553) < 1e-9, "p5d: a place on the earth is the same there and back", back);
    let last = 0;
    for (let zoom = 4; zoom <= 18; zoom += 0.5) {
      const bubbles = bubblesOf(all, 256 * 2 ** zoom);
      const inside = bubbles.flatMap((b: any) => b.spots.flatMap((x: any) => x.rows)).sort((a: number, b: number) => a - b);
      const gold = bubbles.filter((b: any) => !b.approx);
      const touching = gold.filter((a: any, i: number) => gold.some((b: any, k: number) => k > i && Math.hypot(a.x - b.x, a.y - b.y) < (a.size + b.size) / 2));
      const mixed = bubbles.filter((b: any) => new Set(b.spots.map((x: any) => x.approx)).size > 1);
      const close = 256 * 2 ** zoom >= CLOSE;
      ok(inside.length === rows.length && inside.every((v: number, i: number) => v === i) && bubbles.every((b: any) => b.n === b.spots.reduce((t: number, x: any) => t + x.rows.length, 0) && b.size === sizeOf(b.n, b.approx)), `p5e: step ${zoom}: every clinic is in one bubble, and the number says how many`);
      ok(touching.length === 0 && (!close || mixed.length === 0), `p5e: step ${zoom}: no gold on gold${close ? ", and nothing exact together with what is only about there" : ""}`, [touching.length, mixed.length]);
      ok(bubbles.length >= last * 0.98, `p5e: step ${zoom}: inwards there are more of them`, [last, bubbles.length]);
      last = bubbles.length;
    }
    const near = bubblesOf(all, DEEPEST).map((b: any) => ({ ...b }));
    const doors = near.filter((b: any) => !b.approx && b.spots.length === 1).length;
    ok(doors > near.filter((b: any) => !b.approx).length * 0.97, "p5f: at the last step nearly every address has its own", [doors, near.length]);
    const some = bubblesOf(all, 256 * 2 ** 15).slice(0, 500);
    const reach = reachOf(some) as Map<any, number>;
    ok(some.every((b: any) => reach.get(b)! >= b.size && reach.get(b)! <= Math.max(b.size, 36)) && [...reach.values()].filter((w) => w === 36).length > 100 && [...reach.values()].some((w) => w < 36), "p5i: a bubble can be pressed a little outside itself", reach.size);
    ok(some.every((x: any, i: number) => some.every((b: any, k: number) => { const d = Math.hypot(x.x - b.x, x.y - b.y); return k <= i || d < (x.size + b.size) / 2 || d >= (reach.get(x)! + reach.get(b)!) / 2; })), "p5i: but not inside its neighbour");
    const wideName = 150;
    const names = namesOf(near, () => wideName) as Map<any, string>;
    const boxes = [...names].map(([b, side]) => { const x = side === "h" ? b.x + b.size / 2 + 3 : b.x - b.size / 2 - 3 - wideName; return [x, b.y - 13, x + wideName, b.y + 13]; });
    const crosses = (a: number[], b: number[]): boolean => a[0]! < b[2]! && a[2]! > b[0]! && a[1]! < b[3]! && a[3]! > b[1]!;
    ok(names.size > 100 && boxes.every((a, i) => boxes.every((b, k) => k <= i || !crosses(a, b)) && near.every((b: any) => !crosses(a, [b.x - b.size / 2, b.y - b.size / 2, b.x + b.size / 2, b.y + b.size / 2]))), "p5g: a name lies clear of the bubbles and the other names", names.size);
    ok([...names.keys()].every((b: any) => b.n === 1 && !b.approx), "p5g: only a clinic alone at an exact address has its name there");
    ok(JSON.stringify(viewOf(rows.slice(0, 900).map((r) => toEarth(r[0], r[1])))) !== "null", "p5h: a view of bare points, as a press on the porcelain map gives");
    const [[south, west], [north, east]] = viewOf(spotsOf([...rows.slice(0, 900), [69.65, 18.95, 0]]));
    ok(north < 60.1 && south > 59.8 && west > 10.5 && east < 11, "p5h: the first view is of the place, not of one clinic far off", [south, west, north, east]);

    const { groundAt } = require("./kamera.js") as any;
    const cam = matrix(shotFor(land, room), { ...room, cx: 0, cy: 0 });
    for (const [x, y] of [[0, 0], [1.2, -3.4], [-0.9, 5.1]] as const) {
      const [px, py] = project(cam, [x, y, 0], room.width, room.height);
      const at = groundAt(cam, px, py, room.width, room.height) as [number, number];
      const [lat, lng] = at;
      const again = place(lat, lng) as { x: number; y: number } | number[] | null;
      const [ax, ay] = Array.isArray(again) ? again : [again?.x ?? 99, again?.y ?? 99];
      ok(Math.hypot(ax! - x, ay! - y) < 0.02, `p5i: a press at (${x}, ${y}) finds that place`, { at, again });
    }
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
