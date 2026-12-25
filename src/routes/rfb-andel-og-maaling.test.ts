/**
 * rfb-andel-og-maaling.test.ts — A2A dev-request
 * 2026-12-22-rfb-nye-forsider-kjopere-og-produsenter, S5 parts 2 and 3: the two
 * new pages open to a share of the visitors, and the pages' anonymous report.
 *
 *   a1  the switch: 10, 50, 100, «1», and everything else is nobody.
 *   a2  the group: always the same for the same visitor, about the right size,
 *       and those who are in at 10 % are in at 50 %.
 *   a3  the pages: some get the new one and some today's, byte for byte;
 *       robots, AI assistants and our own scripts get today's until 100 %; no
 *       cookie; no shared cache; the map answers for everybody meanwhile.
 *   a4  the comparison finds, from the stored visits, exactly those who got
 *       the new page, and counts their searches.
 *   a5  the report: what is counted, what is not, and what is stored.
 *   a6  the browser's half: once, only with an address, not for those who ask
 *       not to be followed.
 *   a7  the reading for us (GET /admin/analytics/rfb-nye-forsider).
 *
 * Own :memory: database, loopback server, no outbound calls. Sets and restores
 * the switches.
 *
 * Exported runRfbAndelOgMaalingTests({log}) -> TestSummary; wired into tests/test.ts.
 * Standalone: npx tsx src/routes/rfb-andel-og-maaling.test.ts
 */

import Database from "better-sqlite3";
import express from "express";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { __initSchemaForTesting, __peekDbForTesting, __setDbForTesting } from "../database/init";

export interface TestSummary {
  passed: number;
  failed: number;
  failures: string[];
}

const CHROME = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const IPHONE = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1";
const FRONT = "RFB_FORSIDE_V3_ENABLED";
const PRODUCERS = "RFB_FOR_PRODUSENTER_V2_ENABLED";
const REPORTS = "RFB_SIDEMAALING_ENABLED";
const ENV_KEYS = [FRONT, PRODUCERS, REPORTS, "RFB_FORSIDE_V2_ENABLED", "PRODUSENTLOFTET_ENABLED", "FOR_PRODUSENTER_PAGE_ENABLED", "OWNER_FEATURES_ENFORCE", "RFB_FORHANDSVISNING_KEY", "ADMIN_KEY", "DENTAL_DB_PATH", "EXPERIENCES_DB_PATH"];

export async function runRfbAndelOgMaalingTests(opts: { log?: boolean } = {}): Promise<TestSummary> {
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
  const prevDb = __peekDbForTesting();
  const db = new Database(":memory:");
  const prevLog = console.log;
  const flags = require("../services/rfb-nye-forsider-flags") as typeof import("../services/rfb-nye-forsider-flags");
  const andel = require("../services/rfb-andel") as typeof import("../services/rfb-andel");
  const maaling = require("../services/rfb-sidemaaling") as typeof import("../services/rfb-sidemaaling");
  const analytics = require("../services/analytics-service") as typeof import("../services/analytics-service");
  const globals = ["document", "navigator", "setTimeout", "performance", "addEventListener"].map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)] as const);
  const restoreGlobals = () => { for (const [k, d] of globals) if (d) Object.defineProperty(globalThis, k, d); else delete (globalThis as any)[k]; };
  let server: http.Server | null = null;
  try {
    if (!env.DENTAL_DB_PATH) env.DENTAL_DB_PATH = ":memory:";
    if (!env.EXPERIENCES_DB_PATH) env.EXPERIENCES_DB_PATH = ":memory:";
    for (const k of [FRONT, PRODUCERS, REPORTS, "OWNER_FEATURES_ENFORCE", "RFB_FORHANDSVISNING_KEY"]) setEnv(k, null);
    for (const k of ["RFB_FORSIDE_V2_ENABLED", "PRODUSENTLOFTET_ENABLED", "FOR_PRODUSENTER_PAGE_ENABLED"]) setEnv(k, "1");
    __setDbForTesting(db as any);
    if (!log) console.log = () => { /* silence registry chatter */ };
    __initSchemaForTesting(db as any);
    const cfgMod = require("../config/vertical-config") as typeof import("../config/vertical-config");
    try { cfgMod.loadConfigsAtBoot({ dir: "./verticals" }); } catch { /* loaded already */ }

    // ── a1: the switch ──
    const shareOf = (v: string | undefined) => flags.newPageShare(FRONT, { [FRONT]: v } as any);
    same(["1", "true", " TRUE ", "100", "50", " 50 ", "10"].map(shareOf), [100, 100, 100, 100, 50, 50, 10], "a1a: «1», «true» and «100» are everybody; 50 and 10 are a share");
    same([undefined, "", "0", "false", "2", "9", "11", "99", "101", "-10", "10%", "10.0", "0x32", "1e2"].map(shareOf), Array(14).fill(0), "a1b: a value nobody has agreed on opens the page to nobody");
    ok(flags.isRfbKartEnabled({ [FRONT]: "10" } as any) && flags.isRfbKartEnabled({ [PRODUCERS]: "50" } as any) && !flags.isRfbKartEnabled({ [FRONT]: "11", [REPORTS]: "1" } as any), "a1c: the map answers while a page is open to anybody, and the report alone opens nothing");

    // ── a2: the group ──
    const hashes = Array.from({ length: 20_000 }, (_, i) => analytics.hashIP(`10.${i >> 16}.${(i >> 8) & 255}.${i & 255}`));
    const numbers = hashes.map(andel.groupNumber);
    const part = (n: number) => numbers.filter((x) => x < n).length / numbers.length;
    ok(Math.abs(part(10) - 0.1) < 0.01 && Math.abs(part(50) - 0.5) < 0.015, "a2a: of 20,000 visitors about 10 and 50 per cent are in", [part(10), part(50)]);
    ok(numbers.every((n) => Number.isInteger(n) && n >= 0 && n < 100) && hashes.slice(0, 500).every((h, i) => andel.groupNumber(h) === numbers[i]), "a2b: the same visitor has the same number every time");
    ok(numbers.filter((n) => n < 10).every((n) => n < 50), "a2c: those who are in at 10 % are in at 50 %");

    // ── The server: visits are stored as in production ──
    const app = express();
    app.set("trust proxy", true);
    app.use(new analytics.AnalyticsService({ trackPageViews: true } as any).middleware());
    app.use(express.json());
    app.use((req: any, _res, next) => {
      req.lang = req.path === "/en" || req.path.startsWith("/en/") ? "en" : "no";
      if (req.lang === "en") req.url = req.url.replace(/^\/en\/?/, "/");
      next();
    });
    app.use((require("../middleware/rfb-forhandsvisning") as typeof import("../middleware/rfb-forhandsvisning")).rfbForhandsvisning);
    app.use((require("./rfb-kart") as typeof import("./rfb-kart")).default as any);
    app.use((require("./rfb-sidemaaling") as typeof import("./rfb-sidemaaling")).default as any);
    app.use("/admin/analytics", (require("./analytics") as typeof import("./analytics")).default as any);
    app.use((require("./seo") as typeof import("./seo")).default as any);
    app.use((_req, res) => { res.status(404).send("not found"); });
    server = await new Promise<http.Server>((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
    const port = (server.address() as AddressInfo).port;
    type Answer = { status: number; headers: http.IncomingHttpHeaders; body: string };
    const ask = (method: string, p: string, ip: string, headers: Record<string, string> = {}, body?: string) => new Promise<Answer>((resolve, reject) => {
      const r = http.request({ host: "127.0.0.1", port, path: p, method, agent: false, headers: { "User-Agent": CHROME, Host: "rettfrabonden.com", Accept: "text/html", "X-Forwarded-For": ip, ...headers } }, (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => resolve({ status: res.statusCode || 0, headers: res.headers, body: Buffer.concat(chunks).toString("utf8") }));
      });
      r.on("error", reject);
      r.end(body);
    });
    const get = (p: string, ip = "203.0.113.1", headers: Record<string, string> = {}) => ask("GET", p, ip, headers);
    const isNew = (a: Answer) => a.body.includes('<main class="v3"');
    const isNewProducers = (a: Answer) => a.body.includes('class="p2-side"');

    // ── a3: the pages ──
    const today = await get("/");
    const todayProducers = await get("/for-produsenter");
    ok(today.status === 200 && !isNew(today) && today.headers["cache-control"] === undefined && todayProducers.headers["cache-control"] === undefined, "a3a: off: today's pages, with today's headers", today.headers);
    const people = Array.from({ length: 60 }, (_, i) => `198.51.100.${i + 1}`);
    const inAt = (share: number) => people.filter((ip) => andel.groupNumber(analytics.hashIP(ip)) < share);
    ok(inAt(10).length > 0 && inAt(50).length > 10 && inAt(50).length < 50, "a3b: the sixty visitors fall on both sides", [inAt(10).length, inAt(50).length]);
    for (const share of [10, 50]) {
      setEnv(FRONT, String(share));
      setEnv(PRODUCERS, String(share));
      const [front, producers] = [await Promise.all(people.map((ip) => get("/", ip))), await Promise.all(people.map((ip) => get("/for-produsenter", ip)))];
      same(people.filter((_, i) => isNew(front[i])), inAt(share), `a3c: at ${share} % exactly those get the new front page`);
      same(people.filter((_, i) => isNewProducers(producers[i])), inAt(share), `a3d: and the same people get the new page for producers`);
      ok(front.every((a) => isNew(a) || a.body === today.body) && producers.every((a) => isNewProducers(a) || a.body === todayProducers.body), `a3e: at ${share} % the others get today's pages, byte for byte`);
      ok([...front, ...producers].every((a) => a.headers["cache-control"] === "private" && a.headers["set-cookie"] === undefined), "a3f: no shared cache keeps either version, and no cookie is set");
    }
    const lucky = inAt(10)[0];
    ok(isNew(await get("/", lucky)) && isNew(await get("/", lucky, { "User-Agent": IPHONE })), "a3g: the same visitor gets the same page again, on the phone too");
    for (const ua of ["Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)", "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; ChatGPT-User/1.0; +https://openai.com/bot)", "Claude-User/1.0", "curl/8.5.0", "RFB-ContactVerifier/1.0", "session-lane-verify/1.0 (read-only)", "loop-dispatcher", "lokal-agent-verifier", ""]) {
      const a = await get("/", lucky, { "User-Agent": ua });
      ok(!isNew(a) && a.body === today.body, `a3h: «${ua.slice(0, 40)}» gets today's page while it is a share`);
    }
    ok(!isNew(await get("/en", lucky)) && (await get("/en", lucky)).headers["cache-control"] === undefined, "a3i: the English page is as before");
    const unlucky = people.find((ip) => !inAt(50).includes(ip))!;
    ok((await get("/api/kart/rfb", unlucky)).status === 200, "a3j: the map answers for everybody while a page is open to a share");
    setEnv(FRONT, "100");
    ok(isNew(await get("/", unlucky)) && isNew(await get("/", unlucky, { "User-Agent": "Claude-User/1.0" })) && (await get("/", unlucky)).headers["cache-control"] === undefined, "a3k: at 100 % everybody, robots too, with today's headers");
    setEnv(FRONT, "0");
    setEnv(PRODUCERS, null);
    ok((await get("/", lucky)).body === today.body && (await get("/api/kart/rfb", lucky)).status === 404, "a3l: back to 0: everything is as before");

    // ── a4: the comparison ──
    db.prepare("DELETE FROM analytics_page_views").run();
    setEnv(FRONT, "50");
    await Promise.all(people.map((ip) => get("/", ip)));
    await Promise.all(people.slice(0, 5).map((ip) => get("/", ip)));
    // Not among the visitors: a robot, ourselves, another page, another site, and somebody who got no page.
    await get("/", "192.0.2.1", { "User-Agent": "Googlebot/2.1" });
    await get("/", "192.0.2.2", { Cookie: "_rfb_owner=1" });
    await get("/om", "192.0.2.3");
    await get("/", "192.0.2.4", { Host: "opplevagent.no" });
    const visit = (ip: string, status: number | null) => db.prepare("INSERT INTO analytics_page_views (path, session_id, status_code, vertical_id, client_class) VALUES ('/', ?, ?, 'rfb', 'human')").run(`${analytics.hashIP(ip)}:x`, status);
    visit("192.0.2.5", 500);
    const [first, second] = [inAt(50)[0], unlucky];
    const search = (ip: string, query: string, protocol: string) => analytics.analyticsService.trackSearchQuery({ get: (h: string) => (h.toLowerCase() === "user-agent" ? CHROME : undefined), ip, hostname: "rettfrabonden.com", query: {}, path: "/sok", headers: {} } as any, 5, { query, resultCount: 1 }, false, { protocol: protocol as any });
    search(first, "ost i Voss", "kart"); // on the map,
    search(first, "Ost i Voss ", "web"); // then «Se alle treffene»: one search
    search(first, "Østers", "kart");
    search(first, "østers", "kart");
    search(second, "egg", "web");
    search("192.0.2.77", "egg", "web"); // never on the front page
    const [from, to] = [new Date(Date.now() - 86_400_000).toISOString().slice(0, 10), new Date(Date.now() + 86_400_000).toISOString().slice(0, 10)];
    same(andel.compareGroups(db, 50, from, to), { ny: { visitors: inAt(50).length, searched: 1, searches: 2 }, dagens: { visitors: 60 - inAt(50).length, searched: 1, searches: 1 } },
      "a4a: the stored visits give the same groups as the pages did; a person counts once a day, and so do the same words");
    const back = ["192.0.2.6", "192.0.2.7", "192.0.2.8"]; // the browser had the page already (304): a visit too
    back.forEach((ip) => visit(ip, 304));
    const withThem = andel.compareGroups(db, 50, from, to);
    same(withThem.ny.visitors + withThem.dagens.visitors, 63, "a4a: a page the browser had from before is a visit too");
    db.prepare("DELETE FROM analytics_page_views WHERE status_code = 304").run();
    same(andel.compareGroups(db, 10, from, to).ny.visitors, inAt(10).length, "a4b: the same days can be read for another share");
    same(andel.compareGroups(db, 50, "2020-01-01", "2020-01-08"), { ny: { visitors: 0, searched: 0, searches: 0 }, dagens: { visitors: 0, searched: 0, searches: 0 } }, "a4c: days without visits are zero");

    const logged = () => (db.prepare("SELECT query FROM analytics_queries WHERE protocol = 'kart' ORDER BY id").all() as any[]).map((r) => r.query);
    const before = logged().length;
    await get("/api/kart/rfb/sok?q=romfart+i+Voss", first, { Accept: "application/json" });
    await get("/api/kart/rfb/sok?q=Voss&videre=1", first, { Accept: "application/json" });
    same(logged().slice(before), ["romfart i Voss"], "a4d: the page's second question for the same search is not a search of its own");
    const front = fs.readFileSync(path.join(process.cwd(), "src/kart3d/forside.js"), "utf8");
    ok([...front.matchAll(/await ask\(([^;]*), mine\);/g)].map((m) => m[1]).join(" | ") === 'search | { ...(own ? { ...search, q: "" } : { q: answer.place.name }), videre: 1 }', "a4e: and the page says so when it asks");
    db.prepare("DELETE FROM analytics_queries WHERE query = 'romfart i Voss'").run();

    // ── a5: the report ──
    const POST = "/api/kart/rfb/maaling";
    const good = { page: "kjopere", picture: "3d", ready: "2" };
    const send = (body: unknown, headers: Record<string, string> = {}, ip = "203.0.113.9") => ask("POST", POST, ip, { "Content-Type": "application/json", ...headers }, typeof body === "string" ? body : JSON.stringify(body));
    const rows = () => db.prepare("SELECT * FROM rfb_sidemaaling_daily ORDER BY page, picture, browser").all() as any[];
    ok((await send(good)).status === 404 && rows().length === 0, "a5a: off: a 404, and nothing is stored");
    ok(!flags.isRfbSidemaalingEnabled({} as any) && flags.isRfbSidemaalingEnabled({ [REPORTS]: "1" } as any) && !flags.runNyeForsiderPreview(() => flags.isRfbSidemaalingEnabled({ [REPORTS]: "1" } as any)), "a5b: off by default, and always off in the secret preview");
    ok(!(await get("/", first)).body.includes(POST), "a5b: off: the page gives its script no address to report to");
    setEnv(REPORTS, "1");
    ok((await get("/", first)).body.includes(`"maaling":"${POST}"`), "a5c: on: it does");
    const counted = await send(good);
    ok(counted.status === 204 && counted.body === "" && counted.headers["cache-control"] === "no-store" && counted.headers["set-cookie"] === undefined, "a5d: on: an empty answer", [counted.status, counted.headers]);
    await send(good);
    await send({ page: "produsenter", picture: "slow", ready: "over" }, { "User-Agent": IPHONE });
    const day = new Date().toISOString().slice(0, 10);
    same(rows(), [
      { day, page: "kjopere", picture: "3d", ready: "2", browser: "chrome", reports: 2 },
      { day, page: "produsenter", picture: "slow", ready: "over", browser: "ios", reports: 1 },
    ], "a5e: what is stored is a number, and nothing about who");
    same((db.prepare("PRAGMA table_info(rfb_sidemaaling_daily)").all() as any[]).map((c) => c.name), ["day", "page", "picture", "ready", "browser", "reports"], "a5f: there is no column for an address, an id or a time of day");
    const bad = [{}, [], "", "null", { ...good, page: "/produsent/x" }, { ...good, picture: "3D" }, { ...good, ready: 2 }, { ...good, ready: "4" }, { page: "kjopere", picture: "3d" }, { ...good, picture: ["3d"] }];
    for (const b of bad) ok((await send(b)).status === 400, `a5g: ${JSON.stringify(b).slice(0, 60)} is refused`);
    for (const ua of ["Googlebot/2.1", "Claude-User/1.0", "curl/8.5.0", "session-lane-verify/1.0", ""]) ok((await send(good, { "User-Agent": ua })).status === 204, `a5h: «${ua}» gets the same answer`);
    ok((await send(good, { Cookie: "_rfb_owner=1" })).status === 204, "a5h: so do we ourselves");
    ok((await send(good, { "Sec-Fetch-Site": "cross-site", Origin: "https://evil.example" })).status === 403, "a5i: another site's page is refused");
    ok((await send(good, { Host: "opplevagent.no" })).status === 404 && (await ask("GET", POST, "203.0.113.9")).status === 404, "a5j: not on the other sites, and nothing to read there");
    same(rows().map((r) => r.reports), [2, 1], "a5k: none of them was counted");
    ok((await send({ ...good, name: "Kari", ip: "1.2.3.4" })).status === 204 && !JSON.stringify(rows()).includes("Kari") && rows()[0].reports === 3, "a5l: anything else in the report is thrown away");
    setEnv(FRONT, null);
    ok((await send(good)).status === 404, "a5m: both pages closed: a 404");
    setEnv(FRONT, "50");

    const DAYS = 86_400_000;
    const other = new Database(":memory:");
    maaling.ensureSidemaalingTable(other);
    const noon = Date.UTC(2027, 0, 10, 12);
    maaling.recordReport(other, good as any, CHROME, new Date(noon));
    const left = () => (other.prepare("SELECT COUNT(*) AS n FROM rfb_sidemaaling_daily").get() as any).n;
    maaling.deleteOldReports(other, new Date(noon + maaling.KEEP_DAYS * DAYS));
    ok(left() === 1, `a5n: kept for ${maaling.KEEP_DAYS} days`);
    maaling.deleteOldReports(other, new Date(noon + (maaling.KEEP_DAYS + 1) * DAYS));
    ok(left() === 0, "a5n: and then deleted");
    other.close();
    const old = () => db.prepare("INSERT OR REPLACE INTO rfb_sidemaaling_daily VALUES ('2020-01-01', 'kjopere', '3d', '1', 'chrome', 1)").run();
    const gone = () => (db.prepare("SELECT COUNT(*) AS n FROM rfb_sidemaaling_daily WHERE day = '2020-01-01'").get() as any).n === 0;
    const counts = rows().length;
    old();
    await analytics.analyticsService.runAutoPruneAsync({ daysToKeep: 60 });
    const nightly = gone();
    old();
    analytics.analyticsService.runAutoPrune({ daysToKeep: 60 });
    ok(nightly && gone() && rows().length === counts, "a5o: by the nightly job, and by the same job started by hand; newer numbers stay");
    const kinds: Array<[string, string]> = [
      [IPHONE, "ios"], [IPHONE.replace("Version/18.1", "CriOS/131.0"), "ios"], ["Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Safari/605.1.15", "safari"],
      ["Mozilla/5.0 (Linux; Android 14; SM-A546B) AppleWebKit/537.36 (KHTML, like Gecko) SamsungBrowser/27.0 Chrome/125.0.0.0 Mobile Safari/537.36", "samsung"],
      ["Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36", "android"], [`${CHROME} Edg/131.0.0.0`, "edge"], [CHROME, "chrome"],
      ["Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:133.0) Gecko/20100101 Firefox/133.0", "firefox"], ["Mozilla/5.0 (X11)", "other"],
    ];
    same(kinds.map(([ua]) => maaling.browserKind(ua)), kinds.map(([, kind]) => kind), "a5p: the kinds of browser");
    // What the 3D code says became of the picture: every word is one the server takes.
    const words = new Set<string>();
    for (const f of fs.readdirSync(path.join(process.cwd(), "src/kart3d")).filter((f) => f.endsWith(".js"))) {
      const code = fs.readFileSync(path.join(process.cwd(), "src/kart3d", f), "utf8");
      for (const m of code.matchAll(/(?:\bfail|\btoStill|\bonFail)\("([^"]+)"\)|dataset\.bilde (?:\|\|)?= "([^"]+)"/g)) words.add(m[1] ?? m[2]);
    }
    same([...words].sort(), ["3d", "feil", "lost", "slow", "still"], "a5q: the words the pages use for the picture");
    ok([...words].every((w) => w === "feil" || (maaling.PICTURES as readonly string[]).includes(w)), "a5q: the server takes them all («feil» is sent as «error»)");
    for (const [file, page] of [["forside.js", "kjopere"], ["produsenter.js", "produsenter"]]) {
      ok(fs.readFileSync(path.join(process.cwd(), "src/kart3d", file), "utf8").includes(`\nreport(adresser.maaling, "${page}", () => stage.dataset.bilde);\n`), `a5r: ${file} reports as «${page}»`);
    }

    // ── a6: the browser's half ──
    const { report } = require("../kart3d/maaling.js") as { report: (address: string | null, page: string, picture: () => string | undefined) => void };
    type Run = { sent: Array<{ address: string; body: any }>; timers: Array<{ fn: () => void; ms: number }>; fire: (event: string, state?: string) => void };
    const run = async (address: string | null, picture: () => string | undefined, { nav = {}, doc: more = {}, now = 1700, activated = 0 }: { nav?: object; doc?: Record<string, unknown>; now?: number; activated?: number } = {}): Promise<Run> => {
      const r: Run = { sent: [], timers: [], fire: () => {} };
      const listeners: Array<[string, () => void]> = [];
      const listen = (event: string, fn: () => void) => { listeners.push([event, fn]); };
      const doc: Record<string, unknown> = { visibilityState: "visible", ...more, addEventListener: listen };
      const put = (k: string, value: unknown) => Object.defineProperty(globalThis, k, { value, configurable: true, writable: true });
      const within = (fn: () => void) => {
        put("document", doc);
        put("addEventListener", listen);
        put("navigator", { ...nav, sendBeacon: (a: string, body: Blob) => { r.sent.push({ address: a, body }); return true; } });
        put("performance", { now: () => now, getEntriesByType: () => [{ activationStart: activated }] });
        put("setTimeout", (f: () => void, ms: number) => { r.timers.push({ fn: () => within(f), ms }); return 0; });
        try { fn(); } finally { restoreGlobals(); }
      };
      r.fire = (event, state) => within(() => {
        if (state) doc.visibilityState = state;
        doc.prerendering = false;
        for (const [name, fn] of [...listeners]) if (name === event) fn();
      });
      within(() => report(address, "kjopere", picture));
      return r;
    };
    const texts = async (r: Run) => Promise.all(r.sent.map(async (s) => ({ address: s.address, body: JSON.parse(await (s.body as Blob).text()), type: (s.body as Blob).type })));
    let shown: string | undefined;
    const one = await run(POST, () => shown);
    one.fire("visibilitychange", "visible");
    ok(one.sent.length === 0 && one.timers.length === 1 && one.timers[0].ms === 20_000, "a6a: nothing is sent at once, nor when the page comes into view: a slow phone may still give up the 3D picture");
    shown = "3d";
    one.timers[0].fn();
    one.fire("visibilitychange", "hidden");
    one.fire("pagehide");
    const [sent, ...more] = await texts(one);
    ok(more.length === 0 && sent.address === POST && sent.type === "application/json" && maaling.readReport(sent.body) !== null, "a6b: one report, which the server takes", sent);
    same(sent.body, { page: "kjopere", picture: "3d", ready: "2" }, "a6b: with three words in it: ready 1.7 seconds after the visit began is «2»");
    const early = await run(POST, () => undefined);
    early.fire("pagehide");
    same((await texts(early)).map((x) => x.body.picture), ["waiting"], "a6c: gone before the picture was decided: the report says so");
    const broken = await run(POST, () => "feil");
    broken.fire("visibilitychange", "hidden");
    same((await texts(broken)).map((x) => maaling.readReport(x.body)?.picture), ["error"], "a6d: a picture that failed is told");
    const ready: string[] = [];
    for (const now of [0, 1000, 1001, 3000, 4999, 10_000, 10_001]) { const r = await run(POST, () => "3d", { now }); r.fire("pagehide"); ready.push((await texts(r))[0].body.ready); }
    same(ready, ["1", "1", "2", "3", "5", "10", "over"], "a6e: seconds are rounded up to the next step");
    for (const [why, r] of [["no address", await run(null, () => "3d")], ["Global Privacy Control", await run(POST, () => "3d", { nav: { globalPrivacyControl: true } })], ["Do Not Track", await run(POST, () => "3d", { nav: { doNotTrack: "1" } })], ["opened behind another tab", await run(POST, () => "3d", { doc: { visibilityState: "hidden" } })]] as const) {
      r.fire("visibilitychange", "hidden");
      ok(r.sent.length === 0 && r.timers.length === 0, `a6f: ${why}: nothing is sent`);
    }
    const ahead = await run(POST, () => "3d", { doc: { prerendering: true, visibilityState: "hidden" }, now: 9000, activated: 8900 });
    const waited = ahead.timers.length === 0;
    ahead.fire("prerenderingchange", "visible");
    ahead.fire("pagehide");
    same([waited, (await texts(ahead)).map((x) => x.body.ready)], [true, ["1"]], "a6g: drawn ahead of the visit: it waits for the visit, and counts from there");

    // ── a7: the reading ──
    db.prepare("UPDATE rfb_sidemaaling_daily SET day = date('now', '-1 day')").run();
    db.prepare("UPDATE analytics_page_views SET created_at = datetime('now', '-1 day')").run();
    db.prepare("UPDATE analytics_queries SET created_at = datetime('now', '-1 day')").run();
    const KEY = "prove-noekkel-bare-i-testen";
    setEnv("ADMIN_KEY", KEY);
    const closed = await get("/admin/analytics/rfb-nye-forsider");
    ok([401, 403].includes(closed.status) && !/visitors|reports/.test(closed.body), "a7: without the admin key there is nothing to read", closed.status);
    await send(good);
    await get("/", "192.0.2.9"); // today: not in the reading
    const read = async (q = "") => JSON.parse((await get(`/admin/analytics/rfb-nye-forsider${q}`, "203.0.113.1", { "X-Admin-Key": KEY })).body);
    const full = await read();
    same(full.brytere_naa, { forside: 50, for_produsenter: 0, maaling: true }, "a7a: where the switches stand");
    same(full.meldinger, { kjopere: { chrome: { reports: 3, picture: { "3d": 3 }, ready: { "2": 3 } } }, produsenter: { ios: { reports: 1, picture: { slow: 1 }, ready: { over: 1 } } } }, "a7b: the reports, by page and browser");
    ok(full.grupper.andel === 50 && full.grupper.ny.visitors === inAt(50).length && full.grupper.dagens.visitors === 60 - inAt(50).length && full.grupper.ny.searches === 2, "a7c: the two groups, without today", full.grupper);
    ok((await read("?andel=10")).grupper.ny.visitors === inAt(10).length && (await read("?andel=7")).grupper === null, "a7d: for another share, and none for a share that cannot be");
    ok((await read("?dager=1")).fra === full.til_og_med && (await read("?dager=9999")).fra >= new Date(Date.now() - 61 * DAYS).toISOString().slice(0, 10), "a7e: one day, and never more days than raw visits are kept");
  } catch (e) {
    ok(false, "the share and report tests threw", (e as Error).stack);
  } finally {
    restoreGlobals();
    console.log = prevLog;
    if (server) await new Promise((resolve) => server!.close(resolve));
    for (const k of ENV_KEYS) setEnv(k, prevEnv[k]);
    __setDbForTesting(prevDb as any);
    db.close();
  }
  return { passed, failed, failures };
}

if (require.main === module) {
  runRfbAndelOgMaalingTests({ log: true }).then((r) => {
    console.log(`\nrfb-andel-og-maaling: ${r.passed} passed, ${r.failed} failed`);
    process.exit(r.failed ? 1 : 0);
  });
}
