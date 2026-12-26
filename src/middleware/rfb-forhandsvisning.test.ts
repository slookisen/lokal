/**
 * rfb-forhandsvisning.test.ts — A2A dev-request
 * 2026-12-22-rfb-nye-forsider-kjopere-og-produsenter, S5 part 1: the secret
 * preview of the two new pages.
 *
 *   h1  no key, a short one, or one with other characters: no link answers, and
 *       a cookie changes nothing.
 *   h2  the link sets a cookie without the key in it and goes on to «/»; a
 *       wrong or shortened key is a 404 and sets nothing. Reading only.
 *   h3  with the cookie: both pages and the map's routes answer, marked noindex
 *       and not stored, while every other visitor gets today's pages at the
 *       same time. The English pages and other sites are never previewed.
 *   h4  a made-up cookie and a cookie made with an earlier key change nothing.
 *   h5  «Avslutt» takes the cookie away.
 *   h6  the key is never stored as a page view or written to the log, also when
 *       the link is written wrong, opened too early or on another site; visits
 *       with the cookie are our own.
 *
 * Own :memory: database and loopback server. Sets and restores the switches.
 *
 * Exported runRfbForhandsvisningTests({log}) -> TestSummary; wired into tests/test.ts.
 * Standalone: npx tsx src/middleware/rfb-forhandsvisning.test.ts
 */

import Database from "better-sqlite3";
import express from "express";
import * as fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { writeGround } from "../routes/rfb-profil-v2.test";
import { __setDbForTesting, __initSchemaForTesting, __peekDbForTesting } from "../database/init";

export interface TestSummary {
  passed: number;
  failed: number;
  failures: string[];
}

const KEY = "test-".repeat(8);
const ON = ["FOR_PRODUSENTER_PAGE_ENABLED", "PRODUSENTLOFTET_ENABLED"];
const OFF = ["RFB_FORSIDE_V3_ENABLED", "RFB_FOR_PRODUSENTER_V2_ENABLED", "RFB_FORHANDSVISNING_KEY"];
const ENV_KEYS = [...ON, ...OFF, "DENTAL_DB_PATH", "EXPERIENCES_DB_PATH"];
const NEW_FRONT = 'class="v3"';
const NEW_PRODUCERS = 'id="p2"';
const BADGE = "Forhåndsvisning.";

export async function runRfbForhandsvisningTests(opts: { log?: boolean } = {}): Promise<TestSummary> {
  const log = opts.log ?? false;
  let passed = 0;
  let failed = 0;
  const failures: string[] = [];
  const ok = (cond: boolean, label: string, detail?: unknown): void => {
    if (cond) { passed++; if (log) console.info(`  ✓ ${label}`); }
    else {
      failed++;
      const msg = `✗ ${label}${detail === undefined ? "" : ` — ${JSON.stringify(detail)?.slice(0, 900)}`}`;
      failures.push(msg);
      if (log) console.info(`  ${msg}`);
    }
  };

  const env = process.env;
  const prevEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, env[k]]));
  const setEnv = (key: string, value: string | null) => { if (value === null) delete env[key]; else env[key] = value; };
  const prevDb = __peekDbForTesting();
  const db = new Database(":memory:");
  const prevLog = console.log;
  let server: http.Server | null = null;
  try {
    if (!env.DENTAL_DB_PATH) env.DENTAL_DB_PATH = ":memory:";
    if (!env.EXPERIENCES_DB_PATH) env.EXPERIENCES_DB_PATH = ":memory:";
    for (const k of OFF) setEnv(k, null);
    for (const k of ON) setEnv(k, "1");
    __setDbForTesting(db as any);
    if (!log) console.log = () => { /* silence registry chatter */ };
    __initSchemaForTesting(db as any);
    try { (require("../config/vertical-config") as typeof import("../config/vertical-config")).loadConfigsAtBoot({ dir: "./verticals" }); } catch { /* loaded already */ }
    const { marketplaceRegistry } = require("../services/marketplace-registry") as typeof import("../services/marketplace-registry");
    (marketplaceRegistry as any).register({
      name: "Kandal Ysteri", description: "Ost fra egen gård.", provider: "Kandal Ysteri", contactEmail: "k@example.invalid", url: "https://k.example.invalid",
      role: "producer", location: { lat: 61.7, lng: 6.5, city: "Kandal" }, categories: ["dairy"], tags: [], skills: [{ id: "sell", name: "Selger", description: "x", tags: [] }],
    });
    (marketplaceRegistry as any).invalidateCache?.();

    const { rfbForhandsvisning, RFB_PREVIEW_END_PATH } = require("./rfb-forhandsvisning") as typeof import("./rfb-forhandsvisning");
    const { RFB_PREVIEW_COOKIE } = require("../services/rfb-nye-forsider-flags") as typeof import("../services/rfb-nye-forsider-flags");
    const { AnalyticsService } = require("../services/analytics-service") as typeof import("../services/analytics-service");
    const { redactPath } = require("../services/event-loop-monitor") as typeof import("../services/event-loop-monitor");
    const { buildRequestMeta, isInternalTraffic } = require("../services/internal-traffic") as typeof import("../services/internal-traffic");
    const app = express();
    app.set("trust proxy", 1);
    app.use(rfbForhandsvisning);
    app.use(new AnalyticsService().middleware());
    app.get("/kart3d/prove.js", (_req, res) => { res.setHeader("Cache-Control", "public, max-age=31536000, immutable"); res.type("js").send("1"); });
    app.use((req: any, _res, next) => {
      req.lang = /^\/en(\/|$)/.test(req.path) ? "en" : "no";
      if (req.lang === "en") req.url = req.url.replace(/^\/en\/?/, "/");
      next();
    });
    app.use((require("../routes/rfb-kart") as typeof import("../routes/rfb-kart")).default as any);
    app.use((require("../routes/conversation-ui") as typeof import("../routes/conversation-ui")).default as any);
    app.use((require("../routes/seo") as typeof import("../routes/seo")).default as any);
    app.use((_req, res) => { res.status(404).send("not found"); });
    server = await new Promise<http.Server>((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
    const port = (server.address() as AddressInfo).port;
    const oneSocket = new http.Agent({ keepAlive: true, maxSockets: 1 });
    const get = (p: string, cookie = "", host = "rettfrabonden.com", more: http.RequestOptions = {}) => new Promise<{ status: number; body: string; headers: http.IncomingHttpHeaders }>((resolve, reject) => {
      http.request({ host: "127.0.0.1", port, path: p, agent: false, ...more, headers: { ...more.headers, "User-Agent": "Mozilla/5.0 Chrome/131.0.0.0", Host: host, Accept: "*/*", ...(cookie ? { Cookie: cookie } : {}) } }, (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => resolve({ status: res.statusCode || 0, body: Buffer.concat(chunks).toString("utf8"), headers: res.headers }));
      }).on("error", reject).end();
    });
    const views = () => db.prepare("SELECT path, is_owner FROM analytics_page_views ORDER BY rowid").all() as { path: string; is_owner: number }[];
    const cookieOf = (h: http.IncomingHttpHeaders, name = RFB_PREVIEW_COOKIE) => (h["set-cookie"] ?? []).find((c) => c.startsWith(`${name}=`));
    const jar = (set: string | undefined) => (set ?? "").split(";")[0];

    // ── h1: not set up ──
    const front = (await get("/")).body;
    const producers = (await get("/for-produsenter")).body;
    ok(front.length > 5000 && producers.length > 5000 && !front.includes(NEW_FRONT) && !producers.includes(NEW_PRODUCERS), "h1a: today's pages, to compare with");
    for (const [label, key] of [["no key", null], ["a short key", "kort-nokkel"], ["a key with other characters", "q7Fh+3kL=".repeat(4)]] as const) {
      setEnv("RFB_FORHANDSVISNING_KEY", key);
      const tried = await get(`/forhandsvisning/${key ?? ""}`);
      ok(tried.status === 404 && !tried.headers["set-cookie"], `h1b: ${label}: the link is a 404`, tried.status);
      ok((await get("/", `${RFB_PREVIEW_COOKIE}=x`)).body === front, `h1c: ${label}: a cookie changes nothing`);
    }

    // ── h2: the link ──
    setEnv("RFB_FORHANDSVISNING_KEY", KEY);
    const wrong = await get(`/forhandsvisning/${KEY.replace("t", "T")}`);
    ok(wrong.status === 404 && !wrong.headers["set-cookie"], "h2a: a wrong key is a 404 and sets nothing");
    for (const p of [KEY.slice(0, -1), KEY.slice(0, 1), `${KEY}x`, ""]) {
      const r = await get(`/forhandsvisning/${p}`);
      ok(r.status === 404 && !r.headers["set-cookie"], `h2a: so is one of ${p.length} characters`, r.status);
    }
    const posted = await get(`/forhandsvisning/${KEY}`, "", undefined, { method: "POST" });
    ok(posted.status === 404 && !posted.headers["set-cookie"], "h2a: the link is for reading only", posted.status);
    const link = await get(`/forhandsvisning/${KEY}`);
    const set = cookieOf(link.headers);
    ok(link.status === 303 && link.headers.location === "/" && !!set, "h2b: the link sets the cookie and goes on to the front page", link.headers);
    ok(/HttpOnly/i.test(set ?? "") && /SameSite=Lax/i.test(set ?? "") && /Max-Age=1209600/i.test(set ?? "") && !(set ?? "").includes(KEY), "h2c: kept from scripts, for fourteen days, without the key", set);
    ok(link.headers["cache-control"] === "private, no-store" && link.headers["x-robots-tag"] === "noindex", "h2d: the link's own answer is not stored");
    ok(!/Secure/i.test(set ?? "") && /; Secure/i.test(cookieOf((await get(`/forhandsvisning/${KEY}`, "", undefined, { headers: { "X-Forwarded-Proto": "https" } })).headers) ?? ""), "h2e: over https the cookie is for https only");
    ok((link.headers["set-cookie"] ?? []).length === 1, "h2f: no other cookie is set", link.headers["set-cookie"]);

    // ── h3: with the cookie ──
    const mine = jar(set);
    const [a, b, c, d] = await Promise.all([get("/", mine), get("/"), get("/for-produsenter", mine), get("/for-produsenter")]);
    ok(a.body.includes(NEW_FRONT) && a.body.includes(BADGE) && c.body.includes(NEW_PRODUCERS) && c.body.includes(BADGE), "h3a: both new pages, marked as a preview");
    ok(b.body === front && d.body === producers && !front.includes(BADGE), "h3b: others get today's pages at the same time, byte for byte");
    const points = await get("/api/kart/rfb", mine);
    ok(points.status === 200 && (await get("/api/kart/rfb")).status === 404, "h3c: the map's points answer in the preview only", points.status);
    ok((await get("/api/kart/rfb/sok?q=ost", mine)).status === 200 && (await get("/api/kart/rfb/sok?q=ost")).status === 404, "h3d: and the map's search");
    // Nobody has the id «ukjent»: the card's own answer says so, and outside the preview there is no such address.
    ok((await get("/api/kart/rfb/kort/ukjent", mine)).body.includes("no_card") && (await get("/api/kart/rfb/kort/ukjent")).body === "not found", "h3l: and what the card of a light says");
    const [profile, open] = [await get("/produsent/kandal-ysteri", mine), await get("/produsent/kandal-ysteri")];
    ok(profile.body.includes('class="v3 pf2"') && profile.body.includes(BADGE) && open.status === 200 && !open.body.includes("pf2") && !open.body.includes(BADGE), "h3n: the new look of a profile", [profile.status, open.status]);
    const ground = require("../services/rfb-terreng") as typeof import("../services/rfb-terreng");
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), "rfb-bakke-"));
    try {
      writeGround(folder, { n1_1: "bakke" });
      ground.__setGroundDirForTesting(folder);
      const square = "/kart3d/bakke/ab12cd34/n1_1";
      ok((await get(square, mine)).body === "bakke" && (await get(square)).body === "not found", "h3o: and the ground around the farms");
    } finally {
      ground.__setGroundDirForTesting(null);
      fs.rmSync(folder, { recursive: true, force: true });
    }
    ok([a, c, points].every((r) => r.headers["cache-control"] === "private, no-store" && r.headers["x-robots-tag"] === "noindex"), "h3e: not stored and not indexed", [a, c, points].map((r) => r.headers["cache-control"]));
    ok(!b.headers["x-robots-tag"] && b.headers["cache-control"] !== "private, no-store", "h3f: the open pages' headers are untouched");
    const lists = await Promise.all(["/verifisert-av-eier", "/kategori", "/kategori/gardsbutikk"].flatMap((p) => [get(p, mine), get(p)]));
    ok(lists.every((r, i) => r.status === 200 && r.body.includes('class="v3 li2"') === (i % 2 === 0) && r.body.includes(BADGE) === (i % 2 === 0)), "h3m: and the pages with a list of producers", lists.map((r) => [r.status, r.body.includes('class="v3 li2"')]));
    const rest = await Promise.all(["/om", "/kontakt", "/reise", "/samtaler", "/samtale/finnes-ikke", "/produsent/finnes-ikke"].flatMap((p) => [get(p, mine), get(p)]));
    ok(rest.every((r, i) => r.body.includes('id="v3"') === (i % 2 === 0) && r.body.includes(BADGE) === (i % 2 === 0) && /noindex/.test(String(r.headers["x-robots-tag"])) === (i % 2 === 0)), "h3n: and the other pages, a conversation and what is not there among them", rest.map((r) => [r.status, r.body.includes('id="v3"'), r.body.includes(BADGE), r.headers["x-robots-tag"]]));
    const { NYE_FORSIDER_DEKKET } = require("./rfb-forhandsvisning") as typeof import("./rfb-forhandsvisning");
    ok(["/produsent/kandal-ysteri/epost", "/produsent/kandal-ysteri/kontakt", "/samtale/ab-12", "/mat/meieri/hamar", "/", "/en", "/en/", "/en/om", "/en/produsent/kandal-ysteri", "/en/api/kart/rfb/sok"].every((p) => NYE_FORSIDER_DEKKET.test(p)) && ["/sv", "/sv/om", "/en/en", "/en/sv", "//", "/en//om", "/produsent/kandal-ysteri/betaling/x", "/api/marketplace/agents", "/en/api/marketplace/agents"].every((p) => !NYE_FORSIDER_DEKKET.test(p)), "h3p: the forms of a profile and the English pages belong to the preview, Swedish and the rest of the API do not");
    const [english, openEnglish] = [await get("/en", mine), await get("/en")];
    ok(english.body.includes(NEW_FRONT) && english.body.includes(BADGE) && english.headers["x-robots-tag"] === "noindex" && !openEnglish.body.includes(NEW_FRONT) && !openEnglish.body.includes(BADGE), "h3g: the English front page too, and nobody else sees it");
    ok(!(await get("/", mine, "opplevagent.no")).body.includes(BADGE), "h3h: other sites are never previewed");
    const shared = await Promise.all([0, 1, 2, 3, 4, 5].map((i) => get("/", i % 2 ? "" : mine, undefined, { agent: oneSocket })));
    ok(shared.every((r, i) => (i % 2 ? r.body === front : r.body.includes(NEW_FRONT))), "h3j: also when they come over the same connection", shared.map((r) => r.body.includes(NEW_FRONT)));
    const [file, openFile] = [await get("/kart3d/prove.js", mine), await get("/kart3d/prove.js")];
    ok(file.headers["cache-control"] === "private, max-age=31536000, immutable" && openFile.headers["cache-control"] === "public, max-age=31536000, immutable", "h3k: the map's hashed files are kept by this browser, as on the open site", file.headers["cache-control"]);
    ok(env.RFB_FORSIDE_V3_ENABLED === undefined && env.RFB_FOR_PRODUSENTER_V2_ENABLED === undefined, "h3i: no switch is touched");

    // ── h4: other cookies ──
    for (const [label, value] of [["made up", "1"], ["the key itself", KEY], ["empty", ""]]) {
      ok((await get("/", `${RFB_PREVIEW_COOKIE}=${value}`)).body === front, `h4a: ${label}: today's page`);
    }
    setEnv("RFB_FORHANDSVISNING_KEY", "ny-nokkel-".repeat(4));
    ok((await get("/", mine)).body === front, "h4b: a new key ends every preview");
    setEnv("RFB_FORHANDSVISNING_KEY", KEY);

    // ── h5: the end ──
    const end = await get(RFB_PREVIEW_END_PATH, mine);
    ok(end.status === 303 && end.headers.location === "/" && /Expires=Thu, 01 Jan 1970/.test(cookieOf(end.headers) ?? ""), "h5: «Avslutt» takes the cookie away", end.headers);

    // ── h6: the key is not stored ──
    db.prepare("DELETE FROM analytics_page_views").run();
    const slips = [`/forhandsvisning/${KEY}`, `/forhandsvisning/${KEY},`, `/forhandsvisning/${KEY}%20`, `/Forhandsvisning/${KEY}`, `/en/forhandsvisning/${KEY}`, `//forhandsvisning/${KEY}`, `/forhandsvisning/${KEY}/x`, `/forh%C3%A5ndsvisning/${KEY}`, `/forhandsvisning%20${KEY}`, `/forhandsvisning%2F${KEY}`];
    for (const p of slips) await get(p);
    for (const host of ["opplevagent.no", "finn-tannlege.com"]) await get(slips[0]!, "", host);
    setEnv("RFB_FORHANDSVISNING_KEY", null);
    await get(slips[0]!);
    setEnv("RFB_FORHANDSVISNING_KEY", KEY);
    ok(views().length === 0, "h6a: no such address is stored as a page view", views());
    await get("/");
    await get("/", mine);
    ok(JSON.stringify(views().map((v) => [v.path, v.is_owner])) === '[["/",0],["/",1]]', "h6b: other views are, and those with the cookie as our own", views());
    const meta = buildRequestMeta({ headers: { cookie: `a=b; ${mine}` } });
    ok(isInternalTraffic(meta) && !meta.ownerCookie && !isInternalTraffic(buildRequestMeta({ headers: { cookie: "a=b" } })), "h6b: a tester's searches are our own too, and the cookie opens no admin view", meta);
    const logged = [...slips, `/forhandsvisning/q7Fh+3kL/${KEY}=`].map((p) => redactPath(p));
    ok(logged.every((p) => p.endsWith("/:tok") && !p.includes("test-")), "h6c: nor written to the log of slow requests", logged);
    ok(redactPath("/produsent/kandal-ysteri") === "/produsent/kandal-ysteri", "h6d: other addresses stay as they are");
    oneSocket.destroy();
    const index = fs.readFileSync(path.join(__dirname, "../index.ts"), "utf8");
    const at = index.indexOf("app.use(rfbForhandsvisning)");
    ok(at > 0 && at < index.indexOf("app.use(analyticsService.middleware())"), "h6e: it stands before analytics");
  } catch (e) {
    ok(false, "the preview tests threw", (e as Error).stack);
  } finally {
    console.log = prevLog;
    if (server) await new Promise<void>((r) => server!.close(() => r()));
    __setDbForTesting(prevDb as any);
    db.close();
    for (const k of ENV_KEYS) setEnv(k, prevEnv[k] ?? null);
  }
  return { passed, failed, failures };
}

if (require.main === module) {
  runRfbForhandsvisningTests({ log: true }).then((r) => {
    console.log(`\nrfb-forhandsvisning: ${r.passed} passed, ${r.failed} failed`);
    process.exit(r.failed ? 1 : 0);
  });
}
