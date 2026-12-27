/**
 * kart3d.test.ts — A2A dev-request
 * 2026-12-22-rfb-nye-forsider-kjopere-og-produsenter, S1: the parts of the 3D
 * map that can be checked without a graphics card, and the build step.
 *
 *   m1  places land where they should, in both sizes of the height map.
 *   m2  the height file is read as it was written, and the 16-bit floats for
 *       the graphics card hold the height.
 *   m3  producers known only by their town are spread, in the same way every
 *       visit; one off the map is left out.
 *   m4  the picture keeps pace: fewer pixels while that helps, never under the
 *       floor, back to the still picture when even that is too slow, and no
 *       change for a browser that holds 30 frames a second or a hidden tab.
 *   m5  (AK4) the build: hashed names, every address in the files is a file in
 *       the manifest, the compressed copies are the same file, the same names
 *       from the same sources, and the small set stays under its weight limit.
 *
 *   m6  the cornfield is the same every visit, and its straws are whole.
 *   m7  when it draws: every frame while it moves, and not at all while it is
 *       stopped, off the screen or in a hidden tab.
 *   m8  one search at a time, and a cleared one never comes back; what waits
 *       for a part of the page to be seen asks for no share of its height.
 *   m10 the card's camera: between two shots it goes the short way round and
 *       ends where it is to; the view of a group holds everyone in it.
 *   m11 the front page asks for the cards' code only when the page has cards.
 *   m12 the ground close to a farm: which square, how it is unpacked, and that the image's own fetch takes the right
 *       file or none.
 *
 * Exported runKart3dTests({log}) -> TestSummary; wired into tests/test.ts.
 * Standalone: npx tsx src/kart3d/kart3d.test.ts
 */

import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as zlib from "node:zlib";

export interface TestSummary {
  passed: number;
  failed: number;
  failures: string[];
}

/**
 * What the map may add to a page on a phone, as sent (brotli): the page's own
 * budget is 600 kB before it can be used and 1.5 MB in all (AK4), and the map
 * comes after the first and within the second. The cards and the way down to
 * the farms (2026-12-24) took 3 kB of code; the drawings weigh what they did.
 */
const SMALL_LIMIT = 610_000;
const LARGE_LIMIT = 1_200_000;

export async function runKart3dTests(opts: { log?: boolean } = {}): Promise<TestSummary> {
  const log = opts.log ?? false;
  let passed = 0;
  let failed = 0;
  const failures: string[] = [];
  const ok = (cond: boolean, label: string, detail?: unknown): void => {
    if (cond) { passed++; if (log) console.log(`  ✓ ${label}`); }
    else {
      failed++;
      const msg = `✗ ${label}${detail === undefined ? "" : ` — ${JSON.stringify(detail).slice(0, 600)}`}`;
      failures.push(msg);
      if (log) console.log(`  ${msg}`);
    }
  };
  const same = (got: unknown, want: unknown, label: string): void => ok(JSON.stringify(got) === JSON.stringify(want), label, { got, want });
  const out = fs.mkdtempSync(path.join(os.tmpdir(), "kart3d-"));
  try {
    const { toPlane, toMap, toScene, HEIGHT_SCALE } = require("./projeksjon.js");
    const { decodeHeights, metresOf, halfFloatBits, toHalfFloats, MAX_METRES } = require("./hoyde.js");
    const { placePoints } = require("./plassering.js");
    const { Pace } = require("./takt.js");

    // ── m1 ──
    // [name, latitude, longitude, km along the land, km across it]
    const places: Array<[string, number, number, number, number]> = [
      ["Oslo", 59.9139, 10.7522, -583.5, -120.5], ["Hamar", 60.7945, 11.068, -490.9, -84.2], ["Tromsø", 69.6492, 18.9553, 524, 181.2], ["Voss", 60.6278, 6.4183, -631.6, 127.2],
    ];
    for (const [name, lat, lng, u, v] of places) {
      const p = toPlane(lat, lng);
      ok(Math.hypot(p.u - u, p.v - v) < 1, `m1a: ${name} is within a kilometre of its place on the map`, p);
    }
    ok(JSON.stringify(toScene(-100, 50, 1000)) === JSON.stringify([-0.5, 1000 * HEIGHT_SCALE, 1]), "m1b: 1 in the scene is 100 km, north is away from the viewer", toScene(-100, 50, 1000));

    // ── m2 ──
    const maps = [[1024, 355], [2048, 710]].map(([w, h]) => {
      const values = decodeHeights(new Uint8Array(fs.readFileSync(path.join(__dirname, "data", `hoyde-${w}.bin`))), w, h) as Uint16Array;
      const at = (lat: number, lng: number, reach = 0): number => {
        const p = toPlane(lat, lng);
        const m = toMap(p.u, p.v);
        const x = Math.round(m.x * w), y = Math.round(m.y * h);
        let top = 0;
        for (let j = -reach; j <= reach; j++) for (let i = -reach; i <= reach; i++) top = Math.max(top, metresOf(values[(y + j) * w + x + i]));
        return top;
      };
      return { w, values, at };
    });
    for (const { w, values, at } of maps) {
      ok(values.every((v) => v <= 1023), `m2a: hoyde-${w}: every value is a 10-bit number`);
      const heights = { galdhopiggen: at(61.6365, 8.3125, 2), oslo: at(59.9139, 10.7522), nordsjoen: at(59.5, 3.8), vestfjorden: at(67.9, 14.0), finse: at(60.602, 7.504) };
      ok(heights.galdhopiggen > 1700 && heights.oslo < 200 && heights.nordsjoen === 0 && heights.vestfjorden < 5 && heights.finse > 900 && heights.finse < 1600,
        `m2b: hoyde-${w}: the highest mountain is high, the sea is flat, Oslo is low`, heights);
    }
    const bits = (b: number): number => { const e = b >>> 10, f = b & 1023; return e === 0 ? (f / 1024) * 2 ** -14 : (1 + f / 1024) * 2 ** (e - 15); };
    let worst = 0;
    for (let v = 0; v <= 1023; v++) worst = Math.max(worst, Math.abs(bits(halfFloatBits(metresOf(v))) - metresOf(v)));
    ok(worst <= 1.01 && bits(toHalfFloats(Uint16Array.from([1023]))[0]) === MAX_METRES && halfFloatBits(0) === 0, "m2c: the numbers for the graphics card are within a metre of the height", worst);
    let refused = "";
    try { decodeHeights(new Uint8Array(10), 4, 4); } catch (e) { refused = String(e); }
    ok(/expected 32/.test(refused), "m2d: a cut-off file is refused, not drawn as noise", refused);

    // ── m3 ──
    const town = (id: string, exact = false) => ({ id, lat: 60.79, lng: 11.07, exact });
    const points = [town("c"), town("a"), town("b"), town("d", true), { id: "svalbard", lat: 78.22, lng: 15.65, exact: false }];
    const placed = placePoints(points) as Array<{ point: any; u: number; v: number }>;
    const spot = (id: string) => { const p = placed.find((x) => x.point.id === id)!; return [p.u, p.v]; };
    const km = (a: number[], b: number[]) => Math.hypot(a[0] - b[0], a[1] - b[1]);
    const centre = toPlane(60.79, 11.07);
    ok(placed.length === 4 && !placed.some((p) => p.point.id === "svalbard"), "m3a: a place off the map is left out, the others are there", placed.map((p) => p.point.id));
    ok(km(spot("d"), [centre.u, centre.v]) === 0 && km(spot("a"), [centre.u, centre.v]) === 0 && km(spot("a"), spot("b")) > 1 && km(spot("b"), spot("c")) > 1 && km(spot("c"), [centre.u, centre.v]) < 3,
      "m3b: producers known only by the town stand a kilometre or more apart, within three of the centre; an address is not moved", ["a", "b", "c", "d"].map(spot));
    const again = placePoints([...points].reverse()) as typeof placed;
    ok(placed.every((p) => { const q = again.find((x) => x.point.id === p.point.id)!; return q.u === p.u && q.v === p.v; }), "m3c: the same places whatever order the list comes in");
    const crowd = placePoints(Array.from({ length: 60 }, (_, i) => town(`p${String(i).padStart(2, "0")}`))) as typeof placed;
    let closest = Infinity, widest = 0;
    for (const p of crowd) {
      widest = Math.max(widest, km([p.u, p.v], [centre.u, centre.v]));
      for (const q of crowd) if (p !== q) closest = Math.min(closest, km([p.u, p.v], [q.u, q.v]));
    }
    ok(closest > 1 && widest < 12, "m3d: sixty in one town: none closer than a kilometre, all within twelve", { closest, widest });

    // ── m4 ──
    /** Runs the map for `seconds`, each frame taking what `cost(ratio, t, drawn)` says; returns the ratios it was given. */
    const drive = (max: number, floor: number, seconds: number, cost: (ratio: number, t: number, drawn: boolean) => number) => {
      const ratios: number[] = [];
      let slow = 0;
      const pace = new Pace({ max, floor, apply: (r: number) => ratios.push(r), onSlow: () => { slow++; } });
      let drawn = true;
      for (let t = 0; t < seconds && !slow;) { const s = cost(pace.ratio, t, drawn); drawn = pace.frame(s); t += s; }
      return { ratios, slow, end: pace.ratio as number };
    };
    const fast = drive(2, 1, 30, () => 1 / 60);
    ok(fast.ratios.length === 1 && fast.end === 2 && fast.slow === 0, "m4a: a fast machine keeps the sharpest picture", fast);
    const phone = drive(2, 1, 40, (r) => Math.max(1 / 60, 0.010 * r * r));
    ok(phone.slow === 0 && phone.end < 2 && phone.end >= 1 && 0.010 * phone.end * phone.end < 0.025, "m4b: a phone that cannot fill the screen gets fewer pixels until it can", phone);
    const weak = drive(2, 1, 60, (r, _t, drawn) => (drawn ? 0.09 * r * r : 1 / 60));
    ok(weak.slow === 1 && Math.min(...weak.ratios) >= 1, "m4c: too slow with the fewest pixels too: the page is told once and goes back to the still picture", weak);
    const saver = drive(2, 1, 60, () => 1 / 30);
    ok(saver.slow === 0 && saver.end === 2, "m4d: a browser that holds 30 frames a second (power saving) keeps its sharp picture", saver);
    const processor = drive(2, 1, 60, () => 0.08);
    ok(processor.slow === 1, "m4e: slow whatever the resolution: back to the still picture", processor);
    const hidden = drive(2, 1, 30, (_r, t) => (Math.abs(t - 10) < 0.02 ? 9 : 1 / 60));
    ok(hidden.slow === 0 && hidden.end === 2, "m4f: a tab that was hidden for a while changes nothing", hidden);
    const stuck = drive(2, 1, 60, (_r, _t, drawn) => (drawn ? 0.6 : 1 / 60));
    ok(stuck.slow === 1, "m4g: a machine that draws two frames a second is not kept waiting", stuck);
    let undrawn = 0; // how many frames in a row had nothing to draw
    const queue = drive(2, 1, 60, (_r, _t, drawn) => { undrawn = drawn ? 0 : undrawn + 1; return undrawn === 0 || undrawn === 2 ? 0.42 : 0.01; });
    ok(queue.slow === 1, "m4i: a slow graphics card that still finishes older drawings while nothing is drawn is not taken for a browser", queue);
    const longQueue = drive(2, 1, 60, (_r, _t, drawn) => { undrawn = drawn ? 0 : undrawn + 1; return undrawn === 0 || undrawn === 1 || undrawn === 3 ? 0.42 : 0.01; });
    ok(longQueue.slow === 1, "m4l: nor when the queue is so long that the third gap is still long", longQueue);
    // However many frames it holds back, also when it lets go in the middle of the test for it.
    const held = Array.from({ length: 60 }, (_, n) => { let left = n + 1; return drive(2, 1, n + 40, (_r, t) => (t > 5 && left-- > 0 ? 1 : 1 / 60)); });
    ok(held.every((d) => d.slow === 0 && d.end === 2), "m4h: a browser that holds the page to one frame a second (behind another window) is waited for", held.map((d, n) => [n + 1, d.slow, d.end]).filter(([, slow, end]) => slow || end !== 2));
    const twice = Array.from({ length: 900 }, (_, n) => {
      let [first, second] = [(n % 30) + 1, Math.floor(n / 30) + 1];
      return drive(2, 1, 130, (_r, t) => (t > 5 && first-- > 0 ? 1 : t > 60 && second-- > 0 ? 1 : 1 / 60)).slow;
    });
    ok(twice.every((n) => n === 0), "m4j: also when it holds the page back twice, with good time in between", twice.filter(Boolean).length);
    // Four long gaps start a test of four undrawn frames; only the last of those is judged: short, long, short.
    let gaveUp = 0;
    const blinking = new Pace({ max: 2, floor: 1, apply: () => {}, onSlow: () => { gaveUp++; } });
    for (const judged of [0.01, 1, 0.01]) for (const gap of [1, 1, 1, 1, 1, 1, 1, judged]) blinking.frame(gap);
    ok(gaveUp === 0, "m4k: a sign that the browser holds back wipes out an earlier sign of a slow machine", gaveUp);

    // ── m5b: what the farm check says without a card ──
    {
      const { noCardText } = require("./kortet.js") as { noCardText: (texts: Record<string, string>, status: number | undefined, name?: string) => string };
      const texts = { noCard: "Ikke {navn}.", cardFailed: "Prøv igjen." };
      ok(noCardText(texts, 404, "$& Gård") === "Ikke $& Gård.", "m5b: 404: the profile's own name, as it is written");
      ok([429, 500, undefined].every((status) => noCardText(texts, status, "Gård") === "Prøv igjen.") && noCardText(texts, 404) === "Prøv igjen.", "m5b: anything else may pass, and a 404 without a name says no more than before");
      const page = fs.readFileSync(path.join(__dirname, "produsenter.js"), "utf8");
      ok(page.includes("if (!ok) { message.textContent = noCardText(T, status, name); return; }"), "m5b: the page asks it");
    }

    // ── m6 ──
    const { randomFrom, straw } = require("./aker.js");
    const row = (seed: number) => { const r = randomFrom(seed); return Array.from({ length: 500 }, r); };
    ok(JSON.stringify(row(11)) === JSON.stringify(row(11)) && JSON.stringify(row(11)) !== JSON.stringify(row(12)) && row(11).every((x) => x > 0 && x < 1) && new Set(row(11)).size === 500,
      "m6a: the same field on every visit");
    const [near, far] = [straw(randomFrom(11), true), straw(randomFrom(11), false)];
    for (const [name, s] of [["near", near], ["far", far]] as const) {
      const points = s.position.length / 3;
      const highest = Math.max(...Array.from({ length: points }, (_, i) => s.position[i * 3 + 1]));
      ok(s.part.length === s.position.length && s.index.length % 3 === 0 && s.index.every((i: number) => i >= 0 && i < points) && new Set(s.index).size === points && s.position.every(Number.isFinite) && highest > 0.9 && highest < 1.2,
        `m6b: a straw ${name} the camera: whole triangles, every point used, about a metre high`, { points, triangles: s.index.length / 3, highest });
    }
    ok(far.index.length * 4 < near.index.length, "m6c: a straw far away has less than a quarter of the triangles", [near.index.length / 3, far.index.length / 3]);

    // ── m7 ──
    const { openLoop, toward } = require("./sloyfe.js");
    ok(toward(0, 1, 0.35, 0.35) === 0.5 && Math.abs(toward(toward(0, 1, 0.1, 0.35), 1, 0.1, 0.35) - toward(0, 1, 0.2, 0.35)) < 1e-12, "m7a: halfway in the time given, whatever the frame rate");
    const g = globalThis as any;
    const HOST = ["requestAnimationFrame", "cancelAnimationFrame", "IntersectionObserver", "ResizeObserver", "addEventListener", "removeEventListener", "document", "innerWidth", "innerHeight"];
    const real = HOST.map((k) => Object.getOwnPropertyDescriptor(g, k));
    try {
      let next: ((now: number) => void) | null = null;
      let seen: (v: unknown) => void = () => undefined;
      const heard = new Map<string, () => void>();
      const put = (k: string, value: unknown) => Object.defineProperty(g, k, { value, configurable: true, writable: true });
      const hear = (what: string, f: () => void) => { heard.set(what, f); };
      put("requestAnimationFrame", (f: (now: number) => void) => { next = f; return 1; });
      put("cancelAnimationFrame", () => { next = null; });
      put("IntersectionObserver", class { constructor(f: (v: unknown) => void) { seen = f; } observe() { /* fake */ } disconnect() { /* fake */ } });
      put("ResizeObserver", class { observe() { /* fake */ } disconnect() { /* fake */ } });
      put("addEventListener", hear);
      put("removeEventListener", (what: string) => { heard.delete(what); });
      put("document", { hidden: false, addEventListener: hear, removeEventListener: (what: string) => { heard.delete(what); } });
      put("innerWidth", 1000);
      put("innerHeight", 800);
      let drawn = 0;
      let now = performance.now();
      const run = (seconds: number) => { const before = drawn; for (let i = 0; i < seconds * 60 && next; i++) { const f = next as (now: number) => void; next = null; f(now += 1000 / 60); } return drawn - before; };
      const loop = openLoop({}, { draw: () => { drawn++; }, resize: () => undefined });
      loop.start();
      ok(drawn === 1 && run(5) >= 299, "m7b: the first picture at once, and then one for every frame");
      loop.paused = true;
      const coming = run(10);
      ok(coming > 100 && coming < 200 && run(10) === 0, "m7c: stopped by the visitor, it comes to rest and draws nothing more", coming);
      heard.get("scroll")!();
      const scrolled = run(10);
      ok(scrolled > 100 && scrolled < 200 && run(10) === 0, "m7d: a scroll draws it for a while, and it rests again", scrolled);
      loop.paused = false;
      run(1);
      seen([{ isIntersecting: false }]);
      run(1);
      ok(run(5) === 0, "m7e: nothing is drawn while the picture is off the screen");
      seen([{ isIntersecting: true }]);
      ok(run(1) >= 59, "m7f: and it goes on when it is back");
      g.document.hidden = true;
      run(1);
      ok(run(5) === 0, "m7g: nor in a tab that is hidden");
      g.document.hidden = false;
      heard.get("visibilitychange")!();
      loop.asleep = true;
      run(1);
      heard.get("scroll")!();
      ok(run(5) === 0, "m7i: nor when another picture is on top of it, though the page is scrolled");
      loop.asleep = false;
      ok(run(1) >= 59, "m7j: and it goes on when it is on top again");
      loop.stop();
      ok(heard.size === 0 && next === null, "m7h: stop() lets go of the page", [...heard.keys()]);
    } finally {
      HOST.forEach((k, i) => { if (real[i]) Object.defineProperty(g, k, real[i]!); else delete g[k]; });
    }

    // ── m8: the waits ──
    {
      const { isDrag, oneAtATime, whenInView } = require("./vente.js");
      const drift = (type: string, ...steps: number[][]) => { let at = [100, 100]; return steps.some(([dx, dy]) => { at = [at[0] + dx, at[1] + dy]; return isDrag([100, 100], at, type); }); };
      ok(!drift("touch", ...Array.from({ length: 12 }, (_, i) => [i % 2 ? -2 : 2, 0]), [4, 4]) && !drift("mouse", [2, 1], [1, 2]), "m8h: a hand that trembles still taps");
      ok(drift("touch", [6, 0], [6, 0]) && drift("mouse", [4, 4]) && isDrag([0, 0], [0, 10], "pen"), "m8i: one that moves drags the map");
      const said: boolean[] = [];
      const asking = oneAtATime((busy: boolean) => said.push(busy));
      const first = asking.start();
      const second = asking.start();
      ok(first.signal.aborted && !second.signal.aborted && !asking.is(first) && asking.is(second), "m8a: a new search drops the one under way");
      asking.done(first);
      ok(said.at(-1) === true && asking.is(second), "m8b: the dropped one's end changes nothing");
      asking.stop();
      ok(second.signal.aborted && !asking.is(second) && said.at(-1) === false, "m8c: cleared: the answer under way is dropped, and nothing is waited for");
      const third = asking.start();
      asking.done(third);
      ok(!third.signal.aborted && !asking.is(third) && said.at(-1) === false, "m8d: an answered search is done");
      ok(/function reset\(\) \{\s*asking\.stop\(\);/.test(fs.readFileSync(path.join(__dirname, "forside.js"), "utf8")), "m8g: the front page drops the search under way when it is cleared");
      const real = (globalThis as any).IntersectionObserver;
      let made: any = null;
      (globalThis as any).IntersectionObserver = class {
        gone = false; element: unknown;
        constructor(public seen: (entries: any[], watcher: any) => void, public options: any = {}) { made = this; }
        observe(element: unknown) { this.element = element; }
        disconnect() { this.gone = true; }
      };
      try {
        let ran = 0;
        const element = {};
        whenInView(element, () => ran++);
        const margins = String(made.options.rootMargin ?? "0px").match(/-?\d+(?=%|px)/g)!.map(Number);
        ok(made.element === element && !made.options.threshold && margins.every((m: number) => m <= 0 && m > -50), "m8e: any part of it, in the inner half of the window or more", made.options);
        made.seen([{ isIntersecting: false }], made);
        const early = ran;
        made.seen([{ isIntersecting: true }], made);
        ok(early === 0 && ran === 1 && made.gone, "m8f: runs once, when it is seen", { early, ran });
      } finally { (globalThis as any).IntersectionObserver = real; }
    }

    {
      const { atFirstSight } = require("./vente.js");
      const real = Object.getOwnPropertyDescriptor(globalThis, "addEventListener");
      const page = new EventTarget();
      (globalThis as any).addEventListener = page.addEventListener.bind(page);
      try {
        const counts = ["scroll", "resize"].map((what) => {
          let [there, ran, asked] = [false, 0, 0];
          atFirstSight(() => { asked++; return there; }, () => ran++);
          page.dispatchEvent(new Event(what));
          const early = ran;
          there = true;
          page.dispatchEvent(new Event(what));
          const before = asked;
          page.dispatchEvent(new Event(what));
          return [early, ran, asked - before].join();
        });
        let at_once = 0;
        atFirstSight(() => true, () => at_once++);
        page.dispatchEvent(new Event("scroll"));
        same([counts, at_once], [["0,1,0", "0,1,0"], 1], "m8j: a map out of sight is not fetched before a scroll or a change of the window brings it into sight, and then once");
      } finally { if (real) Object.defineProperty(globalThis, "addEventListener", real); else delete (globalThis as any).addEventListener; }
      const [shared, side] = ["underside.js", "side.js"].map((f) => fs.readFileSync(path.join(__dirname, f), "utf8"));
      ok(/\n  later\(\(\) => atFirstSight\(seen, start\)\);/.test(shared) && (shared.match(/\bstart\b\(?/g) ?? []).filter((s) => s === "start(").length === 1, "m8k: the subpages start their map that way only");
      ok(/farm: found\.length > 1 \? null : found\[0\] \?\? data\.gard/.test(side), "m8l: several hits on /selger are shown together, also when the address names a farm");
      ok(/claim \? !claim\.classList\.contains\("hidden"\) && \$\("#v3"\)\.getClientRects\(\)\.length > 0 :/.test(side), "m8m: /selger's map is not fetched where its place is not shown (a browser without :has())");
    }

    // ── m9: the rules at the top of the shader files ──
    for (const file of ["glsl.js", "aker-glsl.js", "naer.js"]) {
      const code = fs.readFileSync(path.join(__dirname, file), "utf8").replace(/\/\/[^\n]*/g, "");
      const wrong = [...code.matchAll(/smoothstep\(\s*(-?[\d.]+)\s*,\s*(-?[\d.]+)\s*,/g)].filter((e) => Number(e[1]) >= Number(e[2])).map((e) => e[0]);
      const open = [...code.matchAll(/pow\(\s*(?:-|dot\(|sin\(|cos\(|normalize\()[^;]{0,40}/g)].map((e) => e[0]);
      ok(wrong.length === 0 && open.length === 0 && /smoothstep\(/.test(code) && /pow\(/.test(code), `m9: ${file}: no edges the wrong way round, and no power of what can be negative`, { wrong, open });
    }

    {
      // The map is lost while it opens: the page hears why, and no map comes back (openMap gives null then).
      const kart = require.resolve("./kart.js");
      const before = require.cache[kart];
      const told: string[] = [];
      try {
        for (const view of [null, { close: () => told.push("closed") }]) {
          const exports = { mixMoods: () => ({}), toPlane: () => ({ u: 0, v: 0 }), openMap: async (_: unknown, { onFail }: { onFail: (why: string) => void }) => { onFail("lost"); return view; } };
          require.cache[kart] = { id: kart, filename: kart, loaded: true, exports } as unknown as NodeModule;
          delete require.cache[require.resolve("./scene.js")];
          const { openScene } = require("./scene.js");
          told.push(String(await openScene({}, { points: [], small: false, shots: () => [], step: () => 0, onFrame: () => {}, onFail: (why: string) => told.push(why) })));
        }
      } finally {
        if (before) require.cache[kart] = before; else delete require.cache[kart];
        delete require.cache[require.resolve("./scene.js")];
      }
      ok(told.join() === "lost,null,closed,lost,null", "m4l: a map that is lost while it opens says so", told);
    }

    // ── m14: a part of the page gets another height when the map comes on ──
    {
      const { keepingPlace } = require("./plass.js");
      const g = globalThis as any;
      const names = ["document", "innerWidth", "innerHeight", "scrollBy"];
      const real = names.map((n) => Object.getOwnPropertyDescriptor(globalThis, n));
      const set = (n: string, value: unknown) => Object.defineProperty(globalThis, n, { value, configurable: true, writable: true });
      try {
        let top = 300;
        const moves: number[] = [];
        const read: { isConnected: boolean; getBoundingClientRect: () => { top: number } } = { isConnected: true, getBoundingClientRect: () => ({ top }) };
        set("innerWidth", 390); set("innerHeight", 664);
        set("scrollBy", ({ top: by, behavior }: { top: number; behavior: string }) => { if (behavior === "instant") moves.push(by); });
        set("document", { elementFromPoint: (x: number, y: number) => (x === 195 && y === 332 ? read : null) });
        keepingPlace(() => { top += 265; });
        keepingPlace(() => { top += 0.4; });
        keepingPlace(() => { read.isConnected = false; top += 90; });
        g.document = { elementFromPoint: () => null };
        let ran = false;
        keepingPlace(() => { ran = true; });
        same([moves, ran], [[265], true], "m14: what is being read stays where it is, when something above it grows");
      } finally { names.forEach((n, i) => { const d = real[i]; if (d) Object.defineProperty(globalThis, n, d); else delete g[n]; }); }
    }

    // ── m15: the road to a farm («Veien dit») ──
    {
      const { evenRoad, freeArea, roadOnMap } = require("./ruta.js");
      const { toPlane } = require("./projeksjon.js");
      const [oslo, eidsvoll, hamar, copenhagen, malmo] = [[59.911, 10.753], [60.33, 11.26], [60.7949, 11.0677], [55.676, 12.568], [55.605, 13.003]];
      const plane = ([lat, lng]: number[]) => { const { u, v } = toPlane(lat, lng); return [u, v]; };
      const apart = (p: number[], q: number[]) => Math.hypot(p[0] - q[0], p[1] - q[1]);
      const home = roadOnMap([oslo, eidsvoll, hamar]);
      same([home.whole, home.road], [true, [oslo, eidsvoll, hamar].map(plane)], "m15a: the whole road, from the visitor to the farm");
      const abroad = roadOnMap([copenhagen, malmo, oslo, hamar]);
      same([abroad.whole, abroad.road], [false, [oslo, hamar].map(plane)], "m15b: from abroad: from where it comes in on the map, and nobody is marked as standing there");
      same([roadOnMap([copenhagen, malmo]), roadOnMap([copenhagen, hamar])], [null, null], "m15c: no part of it on the map: no line");
      const long = Array.from({ length: 3000 }, (_, i) => [i * 0.5, Math.sin(i / 9) * 6]);
      for (const [name, road, step] of [["one bend", home.road, 0.7], ["a long one", long, 0.9]] as Array<[string, number[][], number]>) {
        const even = evenRoad(road, step);
        const steps = even.slice(1).map((p: number[], i: number) => apart(p, even[i]));
        ok(apart(even[0], road[0]) < 1e-9 && apart(even.at(-1), road.at(-1)!) < 1e-6 && even.length <= 901, `m15d: ${name}: it starts and ends where the road does`, [even[0], even.at(-1), even.length]);
        const usual = [...steps].sort((a, b) => a - b)[steps.length >> 1];
        ok(steps.every((s: number) => s > usual * 0.5 && s < usual * 1.6), `m15e: ${name}: in even steps`, [Math.min(...steps), usual, Math.max(...steps)]);
        const off = (p: number[]) => Math.min(...road.slice(1).map((b, i) => {
          const a = road[i], [x, y] = [b[0] - a[0], b[1] - a[1]];
          const t = Math.min(1, Math.max(0, ((p[0] - a[0]) * x + (p[1] - a[1]) * y) / (x * x + y * y)));
          return apart(p, [a[0] + x * t, a[1] + y * t]);
        }));
        ok(even.every((p: number[]) => off(p) < usual * 1.2), `m15f: ${name}: never farther from the road than about a step`, Math.max(...even.map(off)));
      }
      ok(evenRoad([[5, 5], [5, 5]], 0.1).every((p: number[]) => p[0] === 5 && p[1] === 5), "m15g: a visitor who is there already gives no broken numbers");
      const phone = { width: 390, height: 844 }, wide = { width: 1440, height: 900 }, low = { width: 844, height: 390 };
      const [over, beside, sideways] = [
        freeArea(phone, { top: 423, right: 370 }, phone, 56), freeArea(wide, { top: 553, right: 560 }, wide, 56), freeArea(low, { top: 152, right: 500 }, low, 0),
      ];
      ok(over[3] * 844 < 423 && over[1] * 844 > 90 && over[0] > 0.05 && over[2] < 0.95, "m15h: on a phone the road stands between the menu and the panel", over);
      ok(freeArea(wide, { top: 553, right: 560 }, { ...wide, floor: 822 }, 56)[3] * 900 < 800, "m15k: and over the map's own buttons");
      ok(beside[0] * 1440 > 560 && beside[3] > 0.8 && sideways[0] * 844 > 500, "m15i: on a wide window, and a phone held sideways, beside the panel", { beside, sideways });
      const tiny = { width: 320, height: 420 };
      for (const top of [-60, 40, 200]) { const a = freeArea(tiny, { top, right: 300 }, tiny, 56); ok(a[2] - a[0] > 0.2 && (a[3] - a[1]) * 420 > 60, `m15j: a panel at ${top} px leaves a place for it`, a); }

      // openRoad() on a page of numbers: what is scrolled, and what the road is fitted to.
      const g = globalThis as any;
      const stands = [require.resolve("./kartlag.js"), require.resolve("./verden.js")]; // these need a page and the built files
      const names = ["innerWidth", "innerHeight", "scrollY", "scrollBy"];
      const real = names.map((n) => Object.getOwnPropertyDescriptor(globalThis, n));
      const set = (n: string, value: unknown) => Object.defineProperty(globalThis, n, { value, configurable: true, writable: true });
      try {
        for (const id of stands) require.cache[id] = { id, filename: id, loaded: true, exports: { upright: { matches: true }, MapLayer: class {}, openWorld: null } } as unknown as NodeModule;
        const { openRoad } = require("./profil-verden.js");
        const page = { panelTop: 500, height: 330, moved: [] as number[] };
        set("scrollBy", ({ top, behavior }: { top: number; behavior: string }) => { page.moved.push(top); g.scrollY += top; page.panelTop -= top; if (behavior !== "instant") page.moved.push(NaN); });
        const box = (top: number, height: number, right: number) => ({ top, height, bottom: top + height, right });
        const panel = { getBoundingClientRect: () => box(page.panelTop, page.height, g.innerWidth - 20) };
        const parts = { panel, menu: { getBoundingClientRect: () => box(0, 56, g.innerWidth) }, buttons: { getBoundingClientRect: () => box(0, 0, 0) } };
        const farm = { id: "g", name: "Gard", place: "Hamar", lat: hamar[0], lng: hamar[1] };
        const frames = new Set<() => void>();
        const roads: Array<[number[][] | null, number | undefined, { again?: boolean } | undefined]> = [];
        const at3 = (u: number, v: number) => [u / 100, 0, v / 100];
        const world = {
          map: { near: null, wide: null, metresIn: () => null, at: at3 }, byId: new Map([["g", farm]]), time: 0,
          get width() { return g.innerWidth; }, get height() { return g.innerHeight; },
          positionOf: () => at3(...(plane(hamar) as [number, number])), toScreen: () => ({ x: 100, y: 100, inFront: true }),
          onFrame: (f: () => void) => { frames.add(f); return () => frames.delete(f); },
          road: (places: number[][] | null, seconds?: number, options?: { again?: boolean }) => { roads.push([places, seconds, options]); },
        };
        const openAt = (width: number, height: number, panelTop: number, scrolled: number, pressed = true) => {
          set("innerWidth", width); set("innerHeight", height); set("scrollY", scrolled);
          Object.assign(page, { panelTop, moved: [] });
          return openRoad(world, "g", [oslo, eidsvoll, hamar], { ...parts, pressed });
        };
        const reachOf = (road: { view: () => { shot: () => { r: number } } }) => road.view().shot().r;
        const upright = openAt(390, 844, 514, 0);
        const r = reachOf(upright);
        same(page.moved, [], "m15l: a phone with room for both: nothing is scrolled");
        ok(roads.at(-1)![0]!.flat().every(Number.isFinite) && roads.at(-1)![2]!.again === false && r > 0.2, "m15m: and the road is drawn", r);
        set("innerHeight", 790); reachOf(upright); frames.forEach((f) => f());
        same([page.moved, roads.at(-1)![2]!.again], [[], true], "m15n: the address bar comes: drawn for the new size, and nothing is scrolled");
        upright.close();
        same([frames.size, roads.at(-1)![0]], [0, null], "m15o: closed: no road, and nothing listens");
        const turned = openAt(844, 390, 136, 160);
        page.moved = []; set("innerWidth", 390); set("innerHeight", 844); page.panelTop = 136;
        const now = reachOf(turned);
        ok(page.moved.length === 1 && page.panelTop > 380 && now < r * 1.15, "m15p: the phone is turned upright: the map gets its place again, and the road is as large as when it was opened that way", { page, now, r });
        turned.close();
        const away = openAt(390, 844, -700, 1214, false);
        ok(page.moved.length === 0 && Math.abs(reachOf(away) - r) < r * 0.05, "m15q: the map comes while somebody reads farther down: they stay there, and the road fits the page as it is at the top", { page, r: reachOf(away), was: r });
        away.close();
        const past = openAt(390, 844, -86, 600, false); // 244 px of the panel is still in sight
        ok(page.moved.length === 0 && Math.abs(reachOf(past) - r) < r * 0.05, "m15r: nor is somebody who has read a little past the panel moved", { page, r: reachOf(past), was: r });
        past.close();
        const reading = openAt(844, 390, 136, 160);
        page.moved = []; page.panelTop = -209; // read on: the panel's lower edge at 121
        set("innerWidth", 390); set("innerHeight", 844); reachOf(reading);
        same(page.moved, [], "m15s: nor when they turn the phone");
        reading.close();
        const low = openAt(568, 320, 40, 100); // under the menu's edge, and taller than there is room for
        ok(page.moved.length === 1 && page.panelTop > 140, "m15t: but who has just asked for the road in a low window sees it", page);
        low.close();
      } finally { names.forEach((n, i) => { const d = real[i]; if (d) Object.defineProperty(globalThis, n, d); else delete g[n]; }); for (const id of [...stands, require.resolve("./profil-verden.js")]) delete require.cache[id]; }
    }

    // ── m10: the card's camera ──
    {
      const { around, between, cameraOf } = require("./kamera.js");
      const { boxAt, fitTo, kmBetween, nearestOf, stepFrom, withoutPlace } = require("./utsnitt.js");
      const near = (a: number[], b: number[], by = 1e-9) => a.every((x, i) => Math.abs(x - b[i]) < by);
      const shot = { p: [-3.7, 3.9, 10.6], l: [0.4, 0, 2.6], f: 34, o: [-0.17, 0], s: "dawn" };
      const seen = around(shot);
      ok(near(cameraOf(seen), shot.p), "m10a: a shot told as a place, a distance and two angles has the camera where it was", cameraOf(seen));
      const [a, b] = [{ ...seen, a: 3.0, l: [0, 0, 0], r: 9 }, { ...seen, a: -3.0, l: [2, 0, 4], r: 0.2 }];
      const half = between(a, b, 0.5, 0.6);
      ok(between(a, b, 0) === a && between(a, b, 1) === b && Math.abs(Math.abs(half.a) - Math.PI) < 1e-9 && half.r > Math.sqrt(9 * 0.2) && near(half.l, [1, 0, 2]),
        "m10b: a flight starts and ends at its shots, turns the short way, and goes higher on the way", half);
      const TAN = (f: number) => Math.tan((f * Math.PI) / 360);
      const window1 = { width: 1440, height: 900 }, window2 = { width: 390, height: 844 };
      const spots = [[-1.2, 0.01, 5.4], [0.8, 0.06, 6.9], [0.1, 0.02, 4.1], [1.6, 0, 7.4]];
      for (const [w, area] of [[window1, [0.12, 0.2, 0.88, 0.92]], [window2, [0.08, 0.22, 0.92, 0.9]]] as const) {
        const v = fitTo(w, spots, area);
        const c = cameraOf(v);
        // Where each place lands in the window, 0-1 from the left and from the top.
        const back = c.map((x: number, i: number) => (x - v.l[i]) / v.r), right = [Math.cos(v.a), 0, -Math.sin(v.a)];
        const up = [back[1] * right[2] - back[2] * right[1], back[2] * right[0] - back[0] * right[2], back[0] * right[1] - back[1] * right[0]];
        const dot = (p: number[], q: number[]) => p[0] * q[0] + p[1] * q[1] + p[2] * q[2];
        const at = spots.map((p) => {
          // The land falls away with the distance (glsl.js bend()), and is drawn lower close by.
          const fall = ((p[0] - c[0]) ** 2 + (p[2] - c[2]) ** 2) * 0.011;
          const d = [p[0] - c[0], p[1] * 0.7 - fall - c[1], p[2] - c[2]], depth = -dot(d, back);
          return [0.5 - v.o[0] + dot(d, right) / (depth * TAN(v.f) * (w.width / w.height)) / 2, 0.5 - v.o[1] - dot(d, up) / (depth * TAN(v.f)) / 2];
        });
        ok(at.every(([x, y]) => x > area[0] - 0.03 && x < area[2] + 0.03 && y > area[1] - 0.04 && y < area[3] + 0.04), `m10c: ${w.width}x${w.height}: everyone in the group stands in the free part of the window`, { at, v });
      }
      ok(Number.isFinite(fitTo(window2, [spots[0]], [0.1, 0.1, 0.9, 0.9]).r) && fitTo(window2, [spots[0]], [0.1, 0.1, 0.9, 0.9], { nearest: 0.7 }).r === 0.7, "m10d: one producer: as near as it is allowed, not on top of it");
      ok(Math.abs(kmBetween({ lat: 59.9139, lng: 10.7522 }, { lat: 60.3913, lng: 5.3221 }) - 305) < 3, "m10e: Oslo to Bergen is 305 km");
      same([withoutPlace("Aarvik Gard — Bjørnafjorden", "Bjørnafjorden"), withoutPlace("Hjertebua — Syltern Gård", "Brønnøysund"), withoutPlace("Ost - Voss", null), withoutPlace("Nord-Østerdal", "Tynset")],
        ["Aarvik Gard", "Hjertebua — Syltern Gård", "Ost - Voss", "Nord-Østerdal"], "m10f: the place is taken off a name only when it stands beside it anyway");

      // «Forrige» and «Neste»: farms along a road, one kilometre a letter apart.
      const farms = Object.fromEntries([..."abcdefgh"].map((id, i) => [id, { id, lat: 60 + i * 0.009, lng: 10 }]));
      const all = Object.values(farms);
      const names = (list: Array<{ id: string }>) => list.map((p) => p.id).join("");
      const way = [farms.c];
      const walk = (steps: number[]) => { let at = way[0]; return steps.map((s) => (at = stepFrom(way, at, s, all))); };
      const gone = walk([1, 1, -1, -1]);
      ok(gone[0].id !== "c" && kmBetween(farms.c, gone[0]) < 1.1 && gone[1] !== farms.c && gone[2] === gone[0] && gone[3] === farms.c, "m10g: «Neste» goes to the nearest that has not been shown, «Forrige» back the same way", names(gone));
      const before = stepFrom(way, way[0], -1, all);
      ok(way[0] === before && new Set(way).size === way.length, "m10h: «Forrige» from the first one goes to somebody new too", names(way));
      const round = [farms.a, farms.e, farms.h];
      ok(stepFrom(round, farms.h, 1) === farms.a && stepFrom(round, farms.a, -1) === farms.h && round.length === 3, "m10i: the hits of a search go round and round, and nobody else comes among them");
      const every = [farms.a];
      let last = farms.a;
      for (let i = 0; i < 7; i++) last = stepFrom(every, last, 1, all);
      ok(names(every) === "abcdefgh" && stepFrom(every, last, 1, all) === farms.a && stepFrom([farms.a], farms.a, 1, [farms.a]) === farms.a, "m10j: when everybody has been shown it starts again; one alone stays", names(every));
      ok(nearestOf(farms.d, all, 3).length === 3 && nearestOf(farms.d, all, 3).every((n: { km: number }) => n.km < 2.1) && nearestOf(farms.a, [farms.a], 3).length === 0, "m10k: the nearest ones, and never the place itself");

      // A finger on a name is a finger on the farm.
      const box = (left: number, top: number) => ({ left, top, right: left + 100, bottom: top + 20 });
      const boxes = [["one", box(0, 0)], ["two", box(0, 30)]];
      same([boxAt(boxes, 50, 10, 0), boxAt(boxes, 50, 24, 0), boxAt(boxes, 50, 24, 9), boxAt(boxes, 50, 27, 9), boxAt(boxes, 108, 40, 9), boxAt(boxes, 110, 40, 9), boxAt([], 1, 1, 9)],
        ["one", null, "one", "two", "two", null, null], "m10l: the name under the finger, or the nearest one within reach of it");

      // The names of the neighbours are what one goes on by: they are not to blink out on the way to the next.
      const [layer, world] = ["kartlag.js", "verden.js"].map((f) => fs.readFileSync(path.join(__dirname, f), "utf8"));
      ok(/world\.flying > 0\.8 \|\| \(this\.busy && world\.close\)/.test(layer) && /get close\(\) \{ return flight\?\.lasts < 1\.6; \}/.test(world), "m10m: on a short way the names stay, and follow the picture; not over a list page's own numbers");
      ok(/pressed = this\.#under\(e\);/.test(layer) && /const aimed = finger \? pressed : this\.pointed;[^\n]*\n\s*pressed = null;/.test(layer) && /const thing = aimed \?\? under;/.test(layer), "m10o: a finger gets the name it came down on, also when the map is moving");
      ok(/if \(there\.className !== n\.className\) \{[^\n]*\n\s*there\.element\.classList\.toggle\("kl-valgt", !!n\.className\);/.test(layer), "m10n: a name that stays is marked anew: it is another farm's card now");
    }

    // ── m12 ──
    {
      const { squareFor, unpack } = require("./naer.js");
      // The names scripts/kart3d/lag-terreng.py gives the same places: Hamar, Oslo, Tromsø, Kristiansand, Sogndal, Honningsvåg.
      const places: Array<[number, number, string, string]> = [
        [60.795, 11.068, "n-41_-7", "b60.67_11.33"], [59.913, 10.752, "n-49_-10", "b60.00_10.67"], [69.65, 18.96, "n44_15", "b69.67_18.67"],
        [58.14, 7.99, "n-69_-7", "b58.00_8.00"], [61.23, 7.1, "n-46_10", "b61.33_7.33"], [70.98, 25.97, "n67_7", "b71.00_26.00"],
      ];
      same(places.map(([lat, lng]) => [squareFor(lat, lng, false).name, squareFor(lat, lng, true).name]), places.map((p) => [p[2], p[3]]), "m12a: the squares have the names they are filed under");
      const { u, v } = toPlane(60.795, 11.068);
      const close = squareFor(60.795, 11.068, false);
      ok(Math.abs(close.u - u) <= 6 && Math.abs(close.v - v) <= 6, "m12b: a farm stands at most 6 km from the middle of its square, so it has 12 km of ground on every side");

      // A square with every third row, packed as the maker packs it: a slope of 8 metres a step along x, 16 along y.
      const [every, side] = [3, 120];
      const z = Array.from({ length: side * side }, (_, i) => {
        const h = (x: number, y: number) => (x < 0 || y < 0 ? 0 : 100 + 8 * x + 16 * y);
        const [x, y] = [i % side, Math.floor(i / side)];
        const d = h(x, y) - (x && y ? h(x - 1, y) + h(x, y - 1) - h(x - 1, y - 1) : x ? h(x - 1, y) : y ? h(x, y - 1) : 0);
        return d >= 0 ? d * 2 : -d * 2 - 1;
      });
      const heights = zlib.deflateRawSync(Buffer.from([...z.map((n) => n & 255), ...z.map((n) => n >> 8)]));
      const [slopes, cover] = [Buffer.from("helning"), Buffer.from("markslag")];
      const head = Buffer.alloc(20);
      [heights.length, slopes.length, cover.length, 8, every].forEach((n, i) => head.writeUInt32LE(n, i * 4));
      const packed = Buffer.concat([head, heights, slopes, cover]);
      const got = await unpack(packed.buffer.slice(packed.byteOffset, packed.byteOffset + packed.length));
      const at = (x: number, y: number) => got.heights[y * 360 + x];
      ok(got.heights.length === 360 * 360 && Math.abs(at(1, 1) - 100) < 0.01 && Math.abs(at(181, 1) - at(121, 1) - 160) < 0.01 && Math.abs(at(1, 181) - at(1, 121) - 320) < 0.01, "m12c: the heights come back in metres, evenly between the rows that were left out", [at(1, 1), at(181, 1), at(121, 1)]);
      same([await got.normals.text(), await got.cover.text(), got.cover.type], ["helning", "markslag", "image/webp"], "m12d: and the two pictures");

      const { fetchGround } = require("../../scripts/kart3d/hent-terreng.js");
      const wanted = JSON.parse(fs.readFileSync(path.join(__dirname, "terreng.json"), "utf8"));
      ok(/^https:\/\/github\.com\/slookisen\/lokal\/releases\/download\/kart-terreng-\d+\/rfb-terreng-\d+\.pak$/.test(wanted.url) && /^[0-9a-f]{64}$/.test(wanted.sha256) && wanted.bytes > 1e6, "m12e: the ground's address is a release of this repo, with a checksum", wanted);
      const file = Buffer.from("bakken nær gårdene");
      const sha256 = crypto.createHash("sha256").update(file).digest("hex");
      const prevFetch = globalThis.fetch;
      let asked = 0;
      const run = async (body: Buffer | null, sum: string): Promise<{ why: unknown; there: string[] }> => {
        const folder = fs.mkdtempSync(path.join(out, "bakke-"));
        asked = 0;
        globalThis.fetch = (async () => { asked++; return body ? new Response(new Uint8Array(body)) : new Response("", { status: 503 }); }) as typeof fetch;
        const why = await fetchGround(folder, { url: "https://example.invalid/x.pak", bytes: file.length, sha256: sum }, 1);
        return { why, there: fs.readdirSync(folder) };
      };
      try {
        const good = await run(file, sha256);
        ok(good.why === null && asked === 1 && good.there.join() === "terreng.pak", "m12f: the right file is kept", good);
        const other = await run(Buffer.from("noe annet enn bakken"), sha256);
        ok(other.why instanceof Error && asked === 3 && other.there.length === 0, "m12g: another file is not, after three tries", { asked, there: other.there });
        const down = await run(null, sha256);
        ok(down.why instanceof Error && asked === 3 && down.there.length === 0, "m12h: nor when nobody answers; the build is told why and goes on", { asked, there: down.there });
      } finally {
        globalThis.fetch = prevFetch;
      }
    }

    // ── m5 ──
    const { buildKart3d } = require("./build.js") as { buildKart3d: (dir: string) => any };
    const { KART3D_URL_PREFIX } = require("../services/rfb-kart-filer") as typeof import("../services/rfb-kart-filer");
    const dir = path.join(out, "ut");
    const manifest = buildKart3d(dir);
    const names = Object.keys(manifest.files);
    // One picture for each kind of goods that has one; a list shows at most one of them (rfb-lister-v2.ts).
    const FOODS = fs.readdirSync(path.join(__dirname, "bilder")).map((f) => /^vare-(.+)\.webp$/.exec(f)?.[1]).filter((slug): slug is string => !!slug);
    const { MAT_CATEGORIES } = require("../services/rfb-mat-landing") as typeof import("../services/rfb-mat-landing");
    ok(FOODS.length > 0 && FOODS.every((slug) => MAT_CATEGORIES.some((c) => c.slug === slug)) && FOODS.every((slug) => fs.statSync(path.join(__dirname, "bilder", `vare-${slug}.webp`)).size < 90_000), "m5k: every picture of goods belongs to a kind of goods the site knows, and is light", FOODS);
    const PAGE_FILES = ["norge-bred.webp", "norge-hoy.webp", "bord-bred.webp", "bord-hoy.webp", "aker-bred.webp", "aker-hoy.webp", "familjen.woff2",
      ...FOODS.map((slug) => `vare-${slug}.webp`),
      ...["kjopere", "produsenter"].flatMap((film) => ["bred", "hoy"].flatMap((shape) => [`film-${film}-${shape}.webp`, `film-${film}-${shape}.mp4`]))];
    ok(names.every((n) => /^[a-z0-9-]+-[A-Za-z0-9]{8}\.(js|bin|webp|woff2|mp4)$/.test(n)) && ["forside", "produsenter", "tre", ...PAGE_FILES].every((e) => !!manifest.files[manifest.entries[e]]),
      "m5a: every file has a hash in its name, and the entries (the pages' scripts, the pictures, the typeface) are among them", { names, entries: manifest.entries });
    const onDisk = fs.readdirSync(dir).filter((f) => f !== "manifest.json").sort();
    const expected = names.flatMap((n) => [n, ...(manifest.files[n].br ? [`${n}.br`, `${n}.gz`] : [])]).sort();
    ok(JSON.stringify(onDisk) === JSON.stringify(expected), "m5b: the folder holds the files of the manifest and nothing else", onDisk);
    const bytes = (n: string) => fs.readFileSync(path.join(dir, n));
    ok(names.filter((n) => manifest.files[n].br).every((n) => zlib.brotliDecompressSync(bytes(`${n}.br`)).equals(bytes(n)) && zlib.gunzipSync(bytes(`${n}.gz`)).equals(bytes(n))),
      "m5c: the compressed copies unpack to the same file");
    const scripts = names.filter((n) => n.endsWith(".js"));
    const addressesIn = (n: string) => [...bytes(n).toString("utf8").matchAll(new RegExp(`["']${KART3D_URL_PREFIX}([^"']+)["']`, "g"))].map((m) => m[1]);
    const addresses = new Set(scripts.flatMap(addressesIn));
    ok([...addresses].every((a) => names.includes(a)) && names.every((n) => addresses.has(n) || Object.values(manifest.entries).includes(n)),
      "m5d: every address in the scripts is a file that is served, and every file is used", [...addresses]);
    ok(!scripts.some((n) => /https?:\/\/(?!threejs\.org|github\.com|www\.w3\.org|www\.khronos\.org|registry\.khronos\.org)[a-z0-9.-]+\.[a-z]{2,}\//i.test(bytes(n).toString("utf8").replace(/\/\*[\s\S]*?\*\//g, ""))),
      "m5e: the scripts load nothing from another site");
    ok(scripts.some((n) => bytes(n).includes("SPDX-License-Identifier: MIT")), "m5f: three.js keeps its licence notice");
    const sent = (n: string) => manifest.files[n].br ?? manifest.files[n].bytes;
    // The films are fetched only when somebody starts them (rfb-forklaringsfilm.test.ts holds their size), and the ground
    // close to a farm (naer.js) and the picture of a kind of goods (m5k) only on a page that has it. What several scripts
    // share (chunk-) counts on the pages whose own scripts lead to it. agentplatform.no's own files (paraply-) are only
    // on that page (m5l).
    const weigh = (skip: RegExp, own = /^paraply/) => {
      const files = new Set(names.filter((n) => !skip.test(n) && !own.test(n) && !/^naer-|^vare-|^chunk-|\.mp4$/.test(n)));
      for (const n of files) if (n.endsWith(".js")) for (const a of addressesIn(n)) if (a.startsWith("chunk-")) files.add(a);
      return [...files].reduce((sum, n) => sum + sent(n), 0);
    };
    const onPhone = "hoyde-2048|normal-4096|maske-2048|tre-|[a-z]+-bred|film-[a-z]+-bred";
    const onComputer = "hoyde-1024|normal-2048|maske-1024|tre-|[a-z]+-hoy|film-[a-z]+-hoy";
    for (const [page, others] of [["front page", "profil|liste|side|produsenter|aker|film-produsenter|veien"], ["producers' page", "forside|profil|liste|side|norge|bord|film-kjopere|veien"], ["profile", "forside|liste|side|produsenter|aker|bord|film"], ["lists", "forside|profil|side|produsenter|aker|bord|film|veien"], ["other pages", "forside|profil|liste|produsenter|aker|bord|film|veien"]]) {
      const small = weigh(new RegExp(`^(${onPhone}|${others})`));
      const large = weigh(new RegExp(`^(${onComputer}|${others})`));
      ok(small < SMALL_LIMIT && large < LARGE_LIMIT, `m5g: the ${page}'s 3D drawings and pictures weigh ${Math.round(small / 1000)} kB on a phone and ${Math.round(large / 1000)} kB on a computer, within the limits`, { small, large });
    }
    // agentplatform.no flies to where rettfrabonden.com begins: the same shot as in shots() there.
    const { pictureOf } = require("./paraply-bilder.js") as { pictureOf: (service: string) => Record<string, { p: number[]; l: number[]; f: number; o: number[]; s: string }> };
    const begins = [...fs.readFileSync(path.join(__dirname, "forside.js"), "utf8").matchAll(/^ {6}\{ p: (\[.*?\]), l: (\[.*?\]), f: ([\d.]+), o: (\[.*?\]), s: "dawn" \}/gm)].map((m) => [JSON.parse(m[1]), JSON.parse(m[2]), Number(m[3]), JSON.parse(m[4])]);
    same([pictureOf("rfb").arriveTall, pictureOf("rfb").wide].map((x) => [x.p, x.l, x.f, x.o]), begins, "m5n: the way in to Rett fra Bonden ends on that page's own first shot, upright and wide");
    const rfbScripts = scripts.filter((n) => !n.startsWith("paraply") && !n.startsWith("chunk-"));
    ok(rfbScripts.length > 5 && rfbScripts.every((n) => !/paraply/.test(bytes(n).toString("utf8"))), "m5l: no page of Rett fra Bonden asks for agentplatform.no's files", rfbScripts);
    const umbrella = ["bred", "hoy"].map((other) => weigh(new RegExp(`^(${other === "bred" ? onPhone : onComputer}|paraply-[a-z]+-${other}|forside|profil|veien|liste|side|produsenter|aker|bord|film${other === "bred" ? "|norge-hoy" : ""})`), /^$/));
    ok(umbrella[0] < SMALL_LIMIT + 200_000 && umbrella[1] < LARGE_LIMIT + 150_000, `m5m: agentplatform.no's front page, with all four pictures, weighs ${Math.round(umbrella[0] / 1000)} kB on a phone and ${Math.round(umbrella[1] / 1000)} kB on a computer, within its limits`, umbrella);
    // The producers' page fetches the map only when somebody is about to use the field.
    const asks = (n: string, how: string) => [...bytes(n).toString("utf8").matchAll(new RegExp(`${how}"(?:\\./|${KART3D_URL_PREFIX})([^"]+)"`, "g"))].map((m) => m[1]);
    const atOnce = (n: string): string[] => [n, ...asks(n, "(?:from|import)\\s*").flatMap(atOnce)];
    const first = new Set(atOnce(manifest.entries.produsenter));
    const later = asks(manifest.entries.produsenter, "import\\(").map((n) => n.split("-")[0]);
    ok(first.size > 1 && [...first].reduce((sum, n) => sum + sent(n), 0) < 10_000 && ["aker", "scene"].every((n) => later.includes(n)),
      "m5i: the producers' script comes without the drawing code, which it asks for later", { first: [...first], later });
    const asked = /for \(const page of (\[[^\]]+\])\) if \(!map\.entries/.exec(fs.readFileSync(path.join(__dirname, "../../scripts/build-dist.js"), "utf8"))?.[1] ?? "[]";
    ok(JSON.parse(asked).length > 0 && JSON.parse(asked).every((page: string) => /\.js$/.test(manifest.entries[page] ?? "")), "m5j: the pages the production build asks for are packed", asked);
    // m11: the front page's script holds the way to both maps, and neither one's code.
    const front = new Set(atOnce(manifest.entries.forside));
    const frontLater = asks(manifest.entries.forside, "import\\(").map((n) => n.split("-").slice(0, -1).join("-")).sort();
    same(frontLater, ["forside-verden", "scene"], "m11a: the front page's script asks for the map later, with the cards or without");
    const withCards = scripts.filter((n) => /kl-kort/.test(bytes(n).toString("utf8")));
    const reach = (page: string) => new Set(scripts.filter((n) => n.startsWith(`${page}-`)).flatMap(atOnce));
    ok(withCards.length > 0 && withCards.every((n) => !front.has(n)) && ["forside-verden", "profil-verden", "liste-verden", "side-verden"].every((page) => withCards.some((n) => reach(page).has(n))),
      "m11b: the cards' code comes only with the cards, on the front page, on a profile, beside a list and on the other pages", { front: [...front], withCards });
    for (const [page, what] of [["profil", "a profile"], ["liste", "a list"], ["side", "another page"]]) {
      const script = [...new Set(atOnce(manifest.entries[page]))];
      same(asks(manifest.entries[page], "import\\(").map((n) => n.split("-").slice(0, -1).join("-")), [`${page}-verden`], `m11c: ${what}'s script asks for its map later`);
      ok(script.reduce((sum, n) => sum + sent(n), 0) < 10_000, "m11d: and is itself small", script);
    }
    const second = buildKart3d(path.join(out, "igjen"));
    ok(JSON.stringify(second) === JSON.stringify(manifest), "m5h: the same sources give the same names, so an unchanged file is never fetched again");
  } catch (e) {
    ok(false, "the 3D map tests threw", (e as Error).stack);
  } finally {
    fs.rmSync(out, { recursive: true, force: true });
  }
  return { passed, failed, failures };
}

if (require.main === module) {
  runKart3dTests({ log: process.argv.includes("--log") }).then((r) => {
    for (const f of r.failures) console.log(f);
    console.log(`kart3d: ${r.passed} passed, ${r.failed} failed`);
    process.exit(r.failed > 0 ? 1 : 0);
  });
}
