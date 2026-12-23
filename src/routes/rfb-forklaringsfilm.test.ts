/**
 * rfb-forklaringsfilm.test.ts — A2A dev-request
 * 2026-12-22-rfb-nye-forsider-kjopere-og-produsenter, S4: the short film on
 * each of the two new pages.
 *
 *   s1  the switch: off, or the files not packed: nothing on either page.
 *   s2  on: where it stands on the page, both shapes, nothing fetched before
 *       somebody starts it, and everything it says beside it, approved.
 *   s3  the film's file: a 404 while the switch is off; in parts, as iPhone
 *       asks for it; a year in the browser.
 *   s4  the four films as they are: at most 8 MB, 40 seconds, the right shape,
 *       H.264, and ready to start before the whole file is there.
 *   s5  the play button (src/kart3d/film.js): starts nothing by itself, gives
 *       way to the player's own buttons, and comes back when the film is over.
 *
 * Loopback server and temp folder; no database. Sets and restores the switches.
 *
 * Exported runRfbForklaringsfilmTests({log}) -> TestSummary; wired into tests/test.ts.
 * Standalone: npx tsx src/routes/rfb-forklaringsfilm.test.ts
 */

import express from "express";
import * as fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import * as os from "node:os";
import * as path from "node:path";

export interface TestSummary {
  passed: number;
  failed: number;
  failures: string[];
}

const ENV_KEYS = ["RFB_FORSIDE_V3_ENABLED", "RFB_FOR_PRODUSENTER_V2_ENABLED", "RFB_FORKLARINGSFILM_ENABLED", "PRODUSENTLOFTET_ENABLED"];
const FILM_DIR = path.join(__dirname, "..", "kart3d", "film");
const MAX_BYTES = 8_000_000;

const decode = (s: string) => s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, "&");
const textsOf = (html: string): string[] => html.split(/<[^>]+>/).map((s) => decode(s).replace(/\s+/g, " ").trim()).filter(Boolean);

/** The boxes of an MP4 file, in order: name, where the content starts, and where it ends. */
function boxes(b: Buffer, from = 0, to = b.length): Array<{ name: string; from: number; to: number }> {
  const found: Array<{ name: string; from: number; to: number }> = [];
  for (let at = from; at + 8 <= to;) {
    let size = b.readUInt32BE(at);
    let head = 8;
    if (size === 1) { size = Number(b.readBigUInt64BE(at + 8)); head = 16; }
    if (size === 0) size = to - at;
    if (size < head) break;
    found.push({ name: b.toString("latin1", at + 4, at + 8), from: at + head, to: Math.min(at + size, to) });
    at += size;
  }
  return found;
}

/** What the browser reads before it starts: length, picture size, codecs, and whether the index comes first. */
function readFilm(b: Buffer): { indexFirst: boolean; seconds: number; width: number; height: number; codecs: string[] } {
  const top = boxes(b);
  const order = top.map((x) => x.name);
  const inside = (box: { from: number; to: number }, ...names: string[]): Array<{ from: number; to: number }> =>
    names.reduce<Array<{ from: number; to: number }>>((parents, name) => parents.flatMap((p) => boxes(b, p.from, p.to).filter((x) => x.name === name)), [box]);
  const moov = top.find((x) => x.name === "moov")!;
  const [mvhd] = inside(moov, "mvhd");
  const long = b[mvhd.from] === 1;
  const seconds = long ? Number(b.readBigUInt64BE(mvhd.from + 24)) / b.readUInt32BE(mvhd.from + 20) : b.readUInt32BE(mvhd.from + 16) / b.readUInt32BE(mvhd.from + 12);
  const sizes = inside(moov, "trak", "tkhd").map((t) => [b.readUInt32BE(t.to - 8) / 65536, b.readUInt32BE(t.to - 4) / 65536]);
  const [width, height] = sizes.find(([w]) => w > 0) ?? [0, 0];
  const codecs = inside(moov, "trak", "mdia", "minf", "stbl", "stsd").map((s) => b.toString("latin1", s.from + 12, s.from + 16));
  return { indexFirst: order.indexOf("moov") < order.indexOf("mdat"), seconds, width, height, codecs };
}

export async function runRfbForklaringsfilmTests(opts: { log?: boolean } = {}): Promise<TestSummary> {
  const log = opts.log ?? true;
  let passed = 0;
  let failed = 0;
  const failures: string[] = [];
  const ok = (cond: boolean, label: string, detail?: unknown): void => {
    if (cond) { passed++; if (log) console.info(`  ✓ ${label}`); }
    else {
      failed++;
      const msg = `✗ ${label}${detail === undefined ? "" : ` — ${JSON.stringify(detail)?.slice(0, 700)}`}`;
      failures.push(msg);
      if (log) console.info(`  ${msg}`);
    }
  };
  const same = (got: unknown, want: unknown, label: string): void => ok(JSON.stringify(got) === JSON.stringify(want), label, { got, want });

  const env = process.env;
  const prevEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, env[k]]));
  const setEnv = (key: string, value: string | null | undefined) => { if (value == null) delete env[key]; else env[key] = value; };
  const files = require("../services/rfb-kart-filer") as typeof import("../services/rfb-kart-filer");
  const flags = require("../services/rfb-nye-forsider-flags") as typeof import("../services/rfb-nye-forsider-flags");
  const { filmSection, filmCss } = require("./rfb-forklaringsfilm") as typeof import("./rfb-forklaringsfilm");
  const { FILM_SVAR, FILM_TEKST, I_DRIFT, KJOPER_TEKST, PRODUSENT_TEKST } = require("./rfb-nye-forsider-tekster") as typeof import("./rfb-nye-forsider-tekster");
  const v3 = require("./rfb-forside-v3") as typeof import("./rfb-forside-v3");
  const p2 = require("./rfb-for-produsenter-v2") as typeof import("./rfb-for-produsenter-v2");
  const built = fs.mkdtempSync(path.join(os.tmpdir(), "rfb-forklaringsfilm-"));
  const globals = globalThis as Record<string, any>;
  const hadDocument = Object.getOwnPropertyDescriptor(globalThis, "document");
  let server: http.Server | null = null;
  try {
    for (const k of ENV_KEYS) setEnv(k, null);
    const film = Buffer.from(Array.from({ length: 4000 }, (_, i) => i % 251));
    const entries: Record<string, string> = { forside: "forside-AAAA0001.js" };
    for (const which of ["kjopere", "produsenter"]) for (const shape of ["bred", "hoy"]) for (const ext of ["mp4", "webp"]) entries[`film-${which}-${shape}.${ext}`] = `film-${which}-${shape}-aaaa1111.${ext}`;
    for (const f of Object.values(entries)) fs.writeFileSync(path.join(built, f), film);
    const typeOf = (f: string) => (f.endsWith(".mp4") ? "video/mp4" : f.endsWith(".webp") ? "image/webp" : "text/javascript; charset=utf-8");
    fs.writeFileSync(path.join(built, "manifest.json"), JSON.stringify({ entries, files: Object.fromEntries(Object.values(entries).map((f) => [f, { type: typeOf(f), bytes: film.length }])) }));
    files.__setKart3dDirForTesting(built);

    const front = () => v3.renderRfbForsideV3({
      heroTitleHtml: "x", heroSub: "x", searchAction: "/sok", searchAria: "x", searchButton: "x", producers: 1, places: 1, ai: null, slikTellerViHref: "/a", slikRangererViHref: "/b",
      conversation: null, samtalerHref: "/c", chatgptUrl: "https://a.example/", claudeUrl: "https://b.example/", goods: [],
      featured: [{ name: "x", href: "/produsent/x", city: "x", categoryLabel: "x" } as any], verifiedHref: "/d", selgerHref: "/e", faqHtml: "",
    });
    const producers = () => p2.renderForProdusenterV2Top({ aiSjekk: true, profileRequests: true, conversation: null, contactHref: "/kontakt" });

    // ── s1: the switch ──
    for (const v of ["", "0", "false", "yes", "2"]) ok(!flags.isRfbForklaringsfilmEnabled({ RFB_FORKLARINGSFILM_ENABLED: v } as any), `s1a: «${v}» = off`);
    ok(["1", "true", " TRUE "].every((v) => flags.isRfbForklaringsfilmEnabled({ RFB_FORKLARINGSFILM_ENABLED: v } as any)) && !flags.isRfbForklaringsfilmEnabled({} as any), "s1b: «1» and «true» = on; unset = off");
    ok(!/v3-kino|v3-lerret|\.mp4|<video/.test(front() + producers() + v3.rfbForsideV3Css() + p2.forProdusenterV2Css()), "s1c: off: nothing of the film on either page, nor in the styles");
    ok(!flags.isRfbKartEnabled({ RFB_FORKLARINGSFILM_ENABLED: "1" } as any), "s1d: the film's switch turns on no page and no map by itself");
    ok(flags.runNyeForsiderPreview(() => filmSection("kjopere")).includes("<video"), "s1e: the secret preview has the film too");
    setEnv("RFB_FORKLARINGSFILM_ENABLED", "1");
    for (const gone of ["film-kjopere-hoy.mp4", "film-kjopere-bred.webp"]) {
      const without = path.join(built, `uten-${gone}`);
      fs.mkdirSync(without);
      const { [gone]: _gone, ...rest } = entries;
      fs.writeFileSync(path.join(without, "manifest.json"), JSON.stringify({ entries: rest, files: {} }));
      files.__setKart3dDirForTesting(without);
      ok(filmSection("kjopere") === "" && filmSection("produsenter").includes("<video"), `s1f: without ${gone} that film's section is left out, not broken`);
    }
    files.__setKart3dDirForTesting(built);

    // ── s2: on the page ──
    const [f, p, styles] = [front(), producers(), filmCss()];
    const order = (html: string) => [...html.matchAll(/data-(?:v3|p2)="([a-z-]+)"/g)].map((m) => m[1]).join(" ");
    ok(order(f).includes("kategorier filmen produsenter"), "s2a: buyers: after the table, before the producers", order(f));
    ok(order(p).includes("synlig-riktig-solgt filmen pris"), "s2b: producers: after the three cards, before the price", order(p));
    for (const [which, html] of [["kjopere", f], ["produsenter", p]] as const) {
      const part = /<section class="v3-kino"[\s\S]*?<\/section>/.exec(html)?.[0] ?? "";
      const video = /<video[^>]*>[\s\S]*?<\/video>/.exec(part)?.[0] ?? "";
      same([...video.matchAll(/<source src="([^"]+)" type="([^"]+)"(?: media="([^"]+)")?>/g)].map((m) => [m[1], m[2], m[3] ?? null]),
        [[`/kart3d/film-${which}-hoy-aaaa1111.mp4`, "video/mp4", "(max-aspect-ratio: 4/5)"], [`/kart3d/film-${which}-bred-aaaa1111.mp4`, "video/mp4", null]], `s2c: ${which}: upright on an upright screen, wide otherwise`);
      ok(/<video controls playsinline preload="none"/.test(video) && !/autoplay|poster|loop|<video[^>]* src=/.test(video), `s2d: ${which}: nothing is fetched before it is started, and it works without script`, video);
      ok(part.includes(`media="(max-aspect-ratio: 4/5)" srcset="/kart3d/film-${which}-hoy-aaaa1111.webp"`) && part.includes(`<img src="/kart3d/film-${which}-bred-aaaa1111.webp" alt="" loading="lazy"`), `s2e: ${which}: the still picture has the same two shapes, and waits until it is near`);
      ok([...part.matchAll(/aria-(?:labelledby|describedby)="([^"]+)"/g)].every((m) => part.includes(` id="${m[1]}"`)), `s2f: ${which}: the names for screen readers exist`);
      const heading = which === "kjopere" ? [KJOPER_TEKST.K12, KJOPER_TEKST.K13] : [PRODUSENT_TEKST.B5];
      const { F1, F2, F3, F4, F5, F6, F7, F8, F9, F10, F11 } = FILM_TEKST;
      const says: string[] = which === "kjopere" ? [F1, F2, F3, FILM_SVAR.kjopere, F4, F5, I_DRIFT.tilBordet, F6]
        : [F7, F8, FILM_SVAR.produsenter, F10, F9, I_DRIFT.verifisertAvEier, I_DRIFT.nullKroner, F4, F11];
      const approved = [...heading, ...Object.values(FILM_TEKST), ...Object.values(FILM_SVAR), I_DRIFT.tilBordet, I_DRIFT.verifisertAvEier, I_DRIFT.nullKroner] as string[];
      same(textsOf(part).filter((t) => !approved.includes(t)), [], `s2g: ${which}: every text is approved or on the site today`);
      same([...part.matchAll(/<li>(?:<q>)?([^<]*)/g)].map((m) => textsOf(`<p>${m[1]}</p>`)[0]), says, `s2h: ${which}: everything the film says stands beside it, in the film's order`);
    }

    // ── s3: the file ──
    const app = express();
    app.use((require("./rfb-kart") as typeof import("./rfb-kart")).default as any);
    app.use((_req, res) => { res.status(404).send("not found"); });
    server = await new Promise<http.Server>((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
    const port = (server.address() as AddressInfo).port;
    const get = (p_: string, headers: Record<string, string> = {}, method = "GET", host = "rettfrabonden.com") => new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer }>((resolve, reject) => {
      http.request({ host: "127.0.0.1", port, path: p_, method, agent: false, headers: { Host: host, ...headers } }, (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => resolve({ status: res.statusCode || 0, headers: res.headers, body: Buffer.concat(chunks) }));
      }).on("error", reject).end();
    });
    const MP4 = "/kart3d/film-kjopere-bred-aaaa1111.mp4";
    ok((await get(MP4)).status === 404, "s3a: both pages off: a 404");
    setEnv("RFB_FORSIDE_V3_ENABLED", "1");
    const whole = await get(MP4, { "Accept-Encoding": "gzip, br" });
    ok(whole.status === 200 && whole.body.equals(film) && whole.headers["content-type"] === "video/mp4" && whole.headers["accept-ranges"] === "bytes" && whole.headers["content-length"] === "4000" &&
      whole.headers["content-encoding"] === undefined && whole.headers["cache-control"] === "public, max-age=31536000, immutable", "s3b: the whole film, for a year, and the browser may ask for parts", whole.headers);
    for (const [range, from, to] of [["bytes=0-1", 0, 2], ["bytes=100-199", 100, 200], ["bytes=3900-", 3900, 4000], ["bytes=-50", 3950, 4000]] as const) {
      const part = await get(MP4, { Range: range });
      ok(part.status === 206 && part.body.equals(film.subarray(from, to)) && part.headers["content-range"] === `bytes ${from}-${to - 1}/4000`, `s3c: «${range}» gives that part`, [part.status, part.headers["content-range"]]);
    }
    const outside = await get(MP4, { Range: "bytes=9000-9100" });
    ok(outside.status === 416 && outside.headers["content-range"] === "bytes */4000" && outside.headers["cache-control"] === undefined, "s3d: a part outside the film is a 416 that tells the size, and no browser keeps it", [outside.status, outside.headers]);
    const head = await get(MP4, {}, "HEAD");
    ok(head.status === 200 && head.headers["content-length"] === "4000" && head.body.length === 0, "s3e: HEAD tells the size");
    const js = await get("/kart3d/forside-AAAA0001.js", { Range: "bytes=0-1" });
    ok(js.status === 200 && js.body.length === film.length && js.headers["accept-ranges"] === undefined, "s3f: the other files are sent whole, as before", [js.status, js.headers["accept-ranges"]]);
    ok((await get(MP4, {}, "GET", "opplevagent.no")).status === 404, "s3g: not on the other sites");
    setEnv("RFB_FORKLARINGSFILM_ENABLED", "0");
    const off = await get(MP4);
    ok(off.status === 404 && off.headers["cache-control"] === undefined && (await get("/kart3d/forside-AAAA0001.js")).status === 200, "s3h: the film off: a 404 for the film only");

    // ── s4: the films ──
    const seen: Record<string, unknown> = {};
    for (const which of ["kjopere", "produsenter"]) {
      for (const [shape, ratio] of [["bred", 16 / 9], ["hoy", 9 / 16]] as const) {
        const file = path.join(FILM_DIR, `film-${which}-${shape}.mp4`);
        const bytes = fs.readFileSync(file);
        const is = readFilm(bytes);
        seen[`${which}-${shape}`] = { bytes: bytes.length, ...is };
        ok(bytes.length <= MAX_BYTES, `s4a: ${which}, ${shape}: ${(bytes.length / 1e6).toFixed(1)} MB, at most 8`);
        ok(Math.abs(is.seconds - 40) < 0.2, `s4b: ${which}, ${shape}: 40 seconds, as K12 says`, is.seconds);
        ok(Math.abs(is.width / is.height - ratio) < 0.01 && Math.min(is.width, is.height) >= 720, `s4c: ${which}, ${shape}: ${is.width} × ${is.height}`, is);
        ok(is.indexFirst && is.codecs.includes("avc1") && is.codecs.includes("mp4a"), `s4d: ${which}, ${shape}: H.264 and AAC, and the index first, so it starts at once`, is);
      }
    }

    // ── s5: the play button ──
    class El {
      attributes: Record<string, string> = {}; children: El[] = []; listeners: Record<string, Array<(event?: unknown) => unknown>> = {}; hidden = false; controls = true; calls: string[] = []; className = ""; type = "";
      constructor(readonly tag: string) {}
      classes = new Set<string>(); classList = { add: (c: string) => { this.classes.add(c); } };
      scrollIntoView(how: unknown) { this.calls.push(`into view ${JSON.stringify(how)}`); }
      setAttribute(k: string, v: unknown) { this.attributes[k] = String(v); }
      getAttribute(k: string) { return this.attributes[k] ?? null; }
      append(...c: El[]) { this.children.push(...c); }
      addEventListener(k: string, fn: (event?: unknown) => unknown) { (this.listeners[k] ??= []).push(fn); }
      querySelector(sel: string): El | null { return this.children.find((c) => c.tag === sel) ?? null; }
      contains(x: El | null): boolean { return x === this || this.children.some((c) => c.contains(x)); }
      ring: unknown;
      focus(how?: { focusVisible?: boolean }) { globals.document.activeElement = this; this.ring = how?.focusVisible; }
      play() { this.calls.push("play"); return Promise.reject(new Error("no such file")); }
      load() { this.calls.push("load"); }
      async fire(k: string, detail = 0) { for (const fn of this.listeners[k] ?? []) await fn({ detail }); }
    }
    const box = new El("div");
    const video = new El("video");
    video.setAttribute("aria-labelledby", "v3-kino-tittel");
    box.append(video);
    globals.document = { activeElement: null, fullscreenElement: null, createElement: (t: string) => new El(t), createElementNS: (_: string, t: string) => new El(t), querySelector: () => null };
    const { setUpFilm } = require("../kart3d/film.js") as { setUpFilm: (box?: unknown) => void };
    setUpFilm();
    ok(true, "s5a: a page without a film is left alone");
    setUpFilm(box);
    const button = box.querySelector("button")!;
    ok(!!button && button.type === "button" && !button.hidden && !video.controls && video.className === "v3-venter" && video.calls.length === 0, "s5b: one button on the picture, the player out of sight, and nothing is started");
    ok(!box.classes.has("v3-apnet") && box.calls.length === 0, "s5b: the box waits in its small shape");
    same(button.getAttribute("aria-labelledby"), "v3-kino-tittel", "s5c: the button's name is the section's heading");
    await button.fire("click");
    ok(button.hidden && video.controls && video.className === "v3-gar" && video.calls.join() === "play" && globals.document.activeElement === video && video.ring === true, "s5d: a press starts the film and gives the player's own buttons, also when it cannot be played");
    ok(box.classes.has("v3-apnet") && box.calls.join() === 'into view {"block":"nearest"}', "s5d: the box opens to the film's own shape, and all of it is on the screen", [[...box.classes], box.calls]);
    await video.fire("ended");
    ok(!button.hidden && !video.controls && video.className === "v3-venter" && video.calls.join() === "play,load" && globals.document.activeElement === button && (button as any).ring === true, "s5e: over: the picture and the button are back");
    globals.document.activeElement = null;
    await button.fire("click", 1);
    ok(globals.document.activeElement === video && video.ring === false && button.hidden, "s5f: a tap or a mouse press gives the film the keys too, without a ring round it");
    await video.fire("ended");
    ok(globals.document.activeElement === button && (button as any).ring === false, "s5f: nor round the picture when it is over");
    await button.fire("click", 1);
    globals.document.activeElement = null;
    await video.fire("ended");
    ok(globals.document.activeElement === null, "s5f: somebody who has moved on is not pulled back");
    let left = "";
    globals.document.exitFullscreen = async () => { left += "whole page,"; };
    globals.document.fullscreenElement = video;
    await video.fire("ended");
    globals.document.fullscreenElement = null;
    Object.assign(video, { webkitDisplayingFullscreen: true, webkitExitFullscreen: () => { left += "iPhone,"; } });
    await video.fire("ended");
    same(left, "whole page,iPhone,", "s5g: over: the full screen is left, on an iPhone too");
    ok(/\.v3-lerret \.v3-venter \{ visibility: hidden; \}/.test(styles), "s5h: out of sight means the still picture shows");
    ok(/\.v3-lerret \{[^}]* width: min\(100%, calc\(\(100svh - 80px\) \* 16 \/ 9\)\);/.test(styles), "s5i: the film is never taller than a phone held sideways");
    // AK10: the front page is at most seven phone screens. The picture waits in the wide shape, only where film.js can open it.
    ok(/@media \(max-aspect-ratio: 4\/5\) and \(scripting: enabled\) \{\s*\.v3-lerret:not\(\.v3-apnet\) \{ aspect-ratio: 16 \/ 9; width: 100%; \}\s*\}/.test(styles), "s5j: on an upright screen the picture is low until it is pressed, but never without script");
    ok(/\.v3-kino-tekst li \{ display: inline;/.test(styles) && [front(), producers()].every((html) => !html.includes("v3-apnet")), "s5k: what the film says stands as running text there, and no page starts with the film open");
  } catch (e) {
    ok(false, "the film tests threw", (e as Error).stack);
  } finally {
    if (server) await new Promise((resolve) => server!.close(resolve));
    files.__setKart3dDirForTesting(null);
    for (const k of ENV_KEYS) setEnv(k, prevEnv[k]);
    if (hadDocument) Object.defineProperty(globalThis, "document", hadDocument); else delete globals.document;
    fs.rmSync(built, { recursive: true, force: true });
  }
  return { passed, failed, failures };
}

if (require.main === module) {
  runRfbForklaringsfilmTests({ log: true }).then((r) => {
    console.log(`\nrfb-forklaringsfilm: ${r.passed} passed, ${r.failed} failed`);
    process.exit(r.failed ? 1 : 0);
  });
}
