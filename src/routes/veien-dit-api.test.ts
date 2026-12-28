/**
 * veien-dit-api.test.ts — A2A dev-request 2026-12-25-veien-dit-kart-paa-
 * profilene, slice S2: POST /api/marketplace/veien-dit and
 * POST /api/opplevelser/veien-dit (routes/veien-dit-api.ts,
 * services/veien-dit-service.ts).
 *
 *   f*   (AK4) flags off: the answer of an unknown address, headers included;
 *        each flag opens its own platform only, read on every request.
 *   p*   (AK5) a line only for an exact position: every value of
 *        geo_precision and geocode_confidence, NULL, empty and unknown too.
 *   s*   the stated place: its centre and never the stored point; a name that
 *        is more than one place, a region or a fylke gives nothing.
 *   h*   (AK6) an owner who shows the place only and a hidden ENK: «ingen»,
 *        no numbers, no call. Rows that are not public answer as unknown ids.
 *   k*   (AK7) the position in no log line and no row of either database,
 *        with a router that fails with the asked address in its message.
 *   m*   (AK10) Molde–Vestnes has a ferry, Oslo–Hamar has none.
 *   b*   the quota: one call per answer, none for robots, distance, bad
 *        bodies; a spent quota and a silent router give «ingen».
 *   t*   the real fetch: the time limit, and no redirect followed.
 *   v*   the body; l* the limit per address; o* another site's page.
 *
 * AK7 in the running app (all middleware, both databases on disk) and AK4's
 * comparison there: tests/veien-dit-app.test.ts.
 *
 * Own in-memory databases and loopback server; the router's and the geocoder's
 * fetch are stubs. Exported runVeienDitApiTests({log}) -> TestSummary; wired
 * into tests/test.ts. Standalone: npx tsx src/routes/veien-dit-api.test.ts
 */

import http from "node:http";
import type { AddressInfo } from "node:net";

export interface TestSummary { passed: number; failed: number; failures: string[] }

const CHROME = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const RFB = "/api/marketplace/veien-dit";
const OA = "/api/opplevelser/veien-dit";
/** Digits that occur nowhere else, so they can be searched for. */
const POS = { lat: 60.123456, lng: 10.987654 };
const FAKE_TOKEN = "pk.oppdiktet-prove";
/** Where every inexact profile below is stored: far from the place it states. */
const STORED = { lat: 69.654321, lng: 18.954321 };

const ENV_KEYS = [
  "EXPERIENCES_DB_PATH", "VEIEN_DIT_RFB_ENABLED", "VEIEN_DIT_OPPLEVAGENT_ENABLED", "MAPBOX_ACCESS_TOKEN", "ROUTING_PROVIDER",
  "OSRM_BASE_URL", "ROUTING_FALLBACK", "MAPBOX_MONTHLY_CALL_CAP", "OWNER_FEATURES_ENFORCE", "OWNER_FEATURES_ALLOWED_SUBJECTS",
];

const step = (mode: string) => ({ mode, distance: 1, duration: 1 });
function routeAnswer(o: { km?: number; min?: number; modes?: string[]; coordinates?: number[][] } = {}): unknown {
  return {
    code: "Ok",
    routes: [{
      distance: (o.km ?? 42.34) * 1000, duration: (o.min ?? 38.4) * 60,
      geometry: { type: "LineString", coordinates: o.coordinates ?? [[10.98812345, 60.12312345], [11.0, 60.2], [11.06792345, 60.79452345]] },
      legs: [{ steps: (o.modes ?? ["driving", "driving"]).map(step) }],
    }],
  };
}

export async function runVeienDitApiTests(opts: { log?: boolean } = {}): Promise<TestSummary> {
  let passed = 0;
  let failed = 0;
  const failures: string[] = [];
  const say = process.stdout.write.bind(process.stdout);
  const ok = (cond: boolean, label: string, detail?: unknown): void => {
    if (cond) { passed++; if (opts.log) say(`  ok ${label}\n`); return; }
    failed++;
    const msg = `✗ ${label}${detail === undefined ? "" : ` — ${JSON.stringify(detail)?.slice(0, 600)}`}`;
    failures.push(msg);
    if (opts.log) say(`  ${msg}\n`);
  };
  const eq = (actual: unknown, expected: unknown, label: string): void =>
    ok(JSON.stringify(actual) === JSON.stringify(expected), label, { actual, expected });

  const env = process.env;
  const prevEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, env[k]]));
  for (const k of ENV_KEYS) delete env[k];
  env.EXPERIENCES_DB_PATH = ":memory:";

  const restoreModuleCache = (require("../../tests/module-cache") as typeof import("../../tests/module-cache")).swapOutModules([
    "../database/db-factory", "../services/experience-store", "../services/route-corridor-service", "../services/veien-dit-service", "./veien-dit-api",
  ].map((p) => require.resolve(p)));
  const init = require("../database/init") as typeof import("../database/init");
  const prevDb = init.__peekDbForTesting();
  const geocoding = require("../services/geocoding-service") as typeof import("../services/geocoding-service");
  const placePoints = require("../services/norway-place-points") as typeof import("../services/norway-place-points");
  const enforce = require("../owner-features/enforce") as typeof import("../owner-features/enforce");
  const dbFactory = require("../database/db-factory") as typeof import("../database/db-factory");
  const service = require("../services/veien-dit-service") as typeof import("../services/veien-dit-service");
  const api = require("./veien-dit-api") as typeof import("./veien-dit-api");
  const consoleMethods = ["log", "info", "warn", "error", "debug"] as const;
  const prevConsole = consoleMethods.map((m) => console[m]);
  const logged: string[] = [];
  let server: http.Server | null = null;

  try {
    const util = require("node:util") as typeof import("node:util");
    for (const m of consoleMethods) console[m] = (...args: unknown[]) => { logged.push(util.format(...args)); };

    const Database = require("better-sqlite3") as typeof import("better-sqlite3");
    const rfb = new Database(":memory:");
    init.__setDbForTesting(rfb as any);
    init.__initSchemaForTesting(rfb as any);
    try { (require("../config/vertical-config") as typeof import("../config/vertical-config")).loadConfigsAtBoot({ dir: "./verticals" }); } catch { /* loaded already */ }
    dbFactory.__resetDbFactoryForTesting();
    const oa = dbFactory.getDb("experiences");

    const insert = (db: any, table: string, row: Record<string, unknown>): void => {
      const keys = Object.keys(row);
      db.prepare(`INSERT INTO ${table} (${keys.join(", ")}) VALUES (${keys.map(() => "?").join(", ")})`).run(...Object.values(row));
    };
    const agent = (id: string, o: Record<string, unknown> = {}): string => {
      insert(rfb, "agents", {
        id, name: `Testgard ${id}`, description: "x", provider: "x", contact_email: "-", url: "https://example.invalid", role: "producer", api_key: `k-${id}`,
        is_active: 1, is_vetted: 1, city: "Hamar", lat: 60.794523, lng: 11.067923, geo_precision: "address", ...o,
      });
      return id;
    };
    const drink = (id: string, o: Record<string, unknown> = {}): string => {
      insert(oa, "experience_providers", {
        id, navn: `Testsideri ${id}`, slug: id, producer_type: "cideri", kommune: "Hamar", poststed: "Vang", fylke: "Innlandet",
        lat: 60.794523, lon: 11.067923, geocode_confidence: "high", brreg_active: 1, ...o,
      });
      return id;
    };
    const experience = (id: string, o: Record<string, unknown> = {}): string => {
      insert(oa, "experiences", {
        id, title: `Testopplevelse ${id}`, slug: id, verification_status: "verified", confidence: "high", kommune: "Hamar", fylke: "Innlandet",
        loc_lat: 60.794523, loc_lon: 11.067923, geo_precision: "address", ...o,
      });
      return id;
    };

    // ── The two stubs ──
    let routerCalls: string[] = [];
    let routerImpl: (url: string, init?: any) => Promise<Response> = async () => Response.json(routeAnswer());
    const stubRouter = (ms?: number) => service.__setVeienDitRouterForTesting(((url: any, i: any) => { routerCalls.push(String(url)); return routerImpl(String(url), i); }) as any, ms);
    stubRouter();
    /** What the place registers answer; anything else is «nothing found». */
    let geoCalls: string[] = [];
    let kommuneRegister: Record<string, { navn: string; lat: number; lng: number }> = {};
    let stedsnavn: any[] = [];
    geocoding.__clearGeocodeCacheForTesting();
    geocoding.__setGeocodingFetchForTesting((async (u: any) => {
      const url = String(u);
      geoCalls.push(url);
      const nr = /kommuner\/(\d{4})/.exec(url)?.[1];
      if (nr) {
        const k = kommuneRegister[nr];
        return k ? Response.json({ kommunenavn: k.navn, kommunenummer: nr, punktIOmrade: { coordinates: [k.lng, k.lat] } }) : new Response("{}", { status: 404 });
      }
      return Response.json({ navn: /\/sted\?/.test(url) ? stedsnavn : [], kommuner: [] });
    }) as any);

    // ── The app, with the middleware that sees every request in src/index.ts ──
    const express = require("express") as typeof import("express");
    const { sanitizeInput, securityHeaders } = require("../middleware/security") as typeof import("../middleware/security");
    const { langMiddleware } = require("../i18n/middleware") as typeof import("../i18n/middleware");
    const { analyticsService } = require("../services/analytics-service") as typeof import("../services/analytics-service");
    const app = express();
    app.set("trust proxy", true);
    app.use(securityHeaders as any);
    app.use(express.json({ limit: "20kb", verify: (req: any, _res, buf) => { req.rawBody = buf; } }));
    app.use(sanitizeInput);
    app.use(analyticsService.middleware());
    app.use(langMiddleware);
    api.mountVeienDit(app);
    server = await new Promise<http.Server>((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
    const port = (server.address() as AddressInfo).port;

    interface Answer { status: number; headers: http.IncomingHttpHeaders; text: string; json: any }
    let ipCounter = 0;
    const post = (path: string, body: unknown, o: { ua?: string; ip?: string; raw?: string; method?: string; headers?: Record<string, string> } = {}) =>
      new Promise<Answer>((resolve, reject) => {
        const payload = o.raw ?? JSON.stringify(body);
        // Each request from its own address, unless the test is about the limit.
        ipCounter++;
        const req = http.request({
          host: "127.0.0.1", port, path, method: o.method ?? "POST", agent: false,
          headers: {
            "User-Agent": o.ua ?? CHROME, "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload),
            "X-Forwarded-For": o.ip ?? `198.18.${ipCounter >> 8}.${ipCounter & 255}`, ...o.headers,
          },
        }, (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (c) => chunks.push(c));
          res.on("end", () => {
            const text = Buffer.concat(chunks).toString("utf8");
            let json: any = null;
            try { json = JSON.parse(text); } catch { /* not JSON */ }
            resolve({ status: res.statusCode ?? 0, headers: res.headers, text, json });
          });
        });
        req.on("error", reject);
        req.end(payload);
      });
    const ask = (path: string, id: string, o: Parameters<typeof post>[2] = {}, pos = POS) => post(path, { id, ...pos }, o);
    const used = (): number => (rfb.prepare("SELECT COALESCE(SUM(calls), 0) AS n FROM mapbox_monthly_usage").get() as { n: number }).n;
    /** Runs `fn` and gives its answer with the calls made and the quota used. */
    const counted = async (fn: () => Promise<Answer>) => {
      const before = used();
      routerCalls = [];
      const answer = await fn();
      return { answer, calls: routerCalls.length, charged: used() - before };
    };
    const isIngen = (a: Answer) => a.status === 200 && a.text === '{"resultat":"ingen"}';

    agent("a1");
    drink("d1");
    experience("e1");
    env.MAPBOX_ACCESS_TOKEN = FAKE_TOKEN;

    // ── f: the flags ──
    {
      const comparable = (a: Answer, path: string) => {
        const { date: _d, "content-length": _l, ...headers } = a.headers;
        return JSON.stringify({ status: a.status, headers, text: a.text.split(path).join("<path>") });
      };
      for (const [path, id] of [[RFB, "a1"], [OA, "d1"]] as const) {
        const unknown = path.replace("veien-dit", "finnes-ikke");
        const { answer, calls, charged } = await counted(() => ask(path, id));
        eq(comparable(answer, path), comparable(await ask(unknown, id), unknown), `f1 ${path}: flag off answers as an unknown address, headers included`);
        ok(answer.status === 404 && calls === 0 && charged === 0, `f2 ${path}: 404 and no call`, answer.status);
      }
      env.VEIEN_DIT_RFB_ENABLED = "1";
      eq([(await ask(RFB, "a1")).status, (await ask(OA, "d1")).status], [200, 404], "f3 the RFB flag opens Rett fra Bonden only");
      delete env.VEIEN_DIT_RFB_ENABLED;
      env.VEIEN_DIT_OPPLEVAGENT_ENABLED = "true";
      eq([(await ask(RFB, "a1")).status, (await ask(OA, "d1")).status], [404, 200], "f4 the Opplevagent flag opens Opplevagent only, without a restart");
      env.VEIEN_DIT_OPPLEVAGENT_ENABLED = "0";
      eq((await ask(OA, "d1")).status, 404, "f5 «0» is off");
      env.VEIEN_DIT_RFB_ENABLED = "1";
      env.VEIEN_DIT_OPPLEVAGENT_ENABLED = "1";
      eq((await post(RFB, {}, { method: "PUT" })).status, 404, "f6 POST only");
    }

    // ── The answer with a line, and what is sent for it ──
    {
      const { answer, calls, charged } = await counted(() => ask(RFB, "a1"));
      eq(answer.json, { resultat: "rute", linje: [[60.1231, 10.9881], [60.2, 11], [60.7945, 11.0679]], km: 42.3, minutter: 38, ferge: false },
        "r1 the line in four decimals as [lat, lng], km, minutes, ferry");
      ok(answer.headers["cache-control"] === "no-store", "r2 no-store", answer.headers["cache-control"]);
      eq([calls, charged], [1, 1], "r3 one call, counted once");
      const url = new URL(routerCalls[0]);
      eq(url.pathname, "/directions/v5/mapbox/driving/10.988,60.123;11.067923,60.794523", "r4 the position is sent with three decimals, the profile's own point as it is");
      ok(url.searchParams.get("steps") === "true", "r5 the steps are asked for");
      eq(service.roundPosition({ lat: 59.99951, lng: -0.00049 }).lat, 60, "r6 rounding is to the nearest");
      eq((await ask(RFB, "a1")).json, answer.json, "r7 the same question again …");
      ok(routerCalls.length === 2, "r8 … is a new call: nothing is kept", routerCalls.length);
      const many = Array.from({ length: 5000 }, (_, i) => [10 + i / 5000, 60 + Math.sin(i / 400) / 10 + (i % 2) / 100000]);
      const line = service.displayLine(many, 60)!;
      ok(line.length > 10 && line.length < 200, "r9 5000 points become a line of a few", line.length);
    }

    // ── p: only an exact position gives a line ──
    {
      const outcome = async (path: string, id: string) => {
        const { answer } = await counted(() => ask(path, id));
        const c = routerCalls[0] ?? "";
        ok(!/69\.6543|18\.9543/.test(c + answer.text), `p0 ${id}: the stored point is neither asked for nor told`, c);
        return answer.json?.resultat;
      };
      const values: Array<[string, unknown]> = [
        ["null", null], ["empty", ""], ["city", "city"], ["sted", "sted"], ["kommune", "kommune"], ["postal", "postal"], ["fylke", "fylke"],
        ["upper", "ADDRESS"], ["space", " address"], ["unknown", "noe-nytt"], ["high", "high"],
      ];
      for (const [name, geo_precision] of values) {
        agent(`ap-${name}`, { geo_precision, ...STORED });
        experience(`ep-${name}`, { geo_precision, loc_lat: STORED.lat, loc_lon: STORED.lng });
        eq([await outcome(RFB, `ap-${name}`), await outcome(OA, `ep-${name}`)], ["omraade", "omraade"], `p1 geo_precision ${name}: the area, no line (both platforms)`);
      }
      eq([await outcome(RFB, "a1"), await outcome(OA, "e1")], ["rute", "rute"], "p2 geo_precision address: the line");
      for (const c of ["high", "medium"]) eq(await outcome(OA, drink(`dp-${c}`, { geocode_confidence: c })), "rute", `p3 geocode_confidence ${c}: the line`);
      for (const [name, geocode_confidence] of [["null", null], ["empty", ""], ["low", "low"], ["approximate", "approximate"], ["exact", "exact"], ["address", "address"], ["upper", "HIGH"], ["unknown", "noe-nytt"]] as const) {
        eq(await outcome(OA, drink(`dp-${name}`, { geocode_confidence, lat: STORED.lat, lon: STORED.lng })), "omraade", `p4 geocode_confidence ${name}: the area, no line`);
      }
      eq(await outcome(RFB, agent("ap-nopoint", { lat: null, lng: null })), "omraade", "p5 «address» without a point: the area");
      eq(await outcome(RFB, agent("ap-zero", { lat: 0, lng: 0 })), "omraade", "p6 «address» at 0,0: the area");
    }

    // ── s: the area ──
    {
      routerImpl = async () => Response.json({ routes: [{ distance: 77_400, duration: 4000 }] });
      const { answer, calls, charged } = await counted(() => ask(RFB, "ap-city"));
      eq(answer.json, { resultat: "omraade", sted: "Hamar", km: 75 }, "s1 the stated place and km to the nearest 5; no minutes, no line");
      eq([calls, charged], [1, 1], "s2 one call, counted once");
      const hamar = geocoding.townPosition("Hamar")!;
      ok(new URL(routerCalls[0]).pathname.endsWith(`;${hamar.lng.toFixed(6)},${hamar.lat.toFixed(6)}`), "s3 the drive is to the centre of the place", routerCalls[0]);
      eq((await ask(OA, drink("s-kommune", { geocode_confidence: null }))).json?.sted, "Hamar", "s4 a drink producer states its kommune, as on its profile");

      const place = async (path: string, id: string) => { const r = await counted(() => ask(path, id)); return [r.answer.json, r.calls, r.charged]; };
      const none = [{ resultat: "ingen" }, 0, 0];
      for (const [name, city] of [["null", null], ["blank", " "], ["fylke", "Innlandet"], ["region", "Hallingdal"], ["country", "Norge"], ["two", "Herøy"], ["shared", "Sande"], ["nonsense", "Ukjentvika"]] as const) {
        eq(await place(RFB, agent(`sc-${name}`, { city, geo_precision: "city", ...STORED })), none, `s5 place ${name}: «ingen», no call`);
      }
      // Another producer stored in «Ukjentvika» does not make it a known place.
      agent("sc-sibling", { city: "Ukjentvika", lat: 60.5, lng: 11.1, geo_precision: null });
      eq(await place(RFB, "sc-nonsense"), none, "s6 another producer's stored point is no place centre");

      // Herøy is two kommuner; the row's fylke or number says which.
      kommuneRegister = { "1818": { navn: "Herøy", lat: 65.97, lng: 12.29 }, "1515": { navn: "Herøy", lat: 62.33, lng: 5.7 } };
      const heroy = (id: string, o: Record<string, unknown>) => place(OA, drink(id, { kommune: "Herøy", poststed: null, geocode_confidence: null, lat: STORED.lat, lon: STORED.lng, ...o }));
      eq(await heroy("sh-1", { fylke: null }), none, "s7 Herøy alone is two places: «ingen»");
      eq((await heroy("sh-2", { fylke: "Nordland" }))[0], { resultat: "omraade", sted: "Herøy", km: 75 }, "s8 Herøy in Nordland is one");
      ok(routerCalls[0].includes(";12.290000,65.970000"), "s9 … and the right one", routerCalls[0]);
      await heroy("sh-3", { fylke: null, kommunenummer: "1515" });
      ok(!!routerCalls[0]?.includes(";5.700000,62.330000"), "s10 the row's own kommunenummer decides too", routerCalls[0]);
      // An answer outside the fylke the name belongs to is not believed.
      geocoding.__clearGeocodeCacheForTesting();
      stedsnavn = [{ navneobjekttype: "Tettsted", stedsnavn: [{ skrivemåte: "Lofthus", navnestatus: "hovednavn" }], representasjonspunkt: { nord: 69.1, øst: 18.1 } }];
      eq(await place(RFB, agent("sc-wrong", { city: "Lofthus", geo_precision: null, ...STORED })), none, "s11 a hit outside the place's fylke: «ingen»");
      geocoding.__clearGeocodeCacheForTesting();
      stedsnavn[0].representasjonspunkt = { nord: 60.33, øst: 6.66 };
      eq((await place(RFB, "sc-wrong"))[0], { resultat: "omraade", sted: "Lofthus", km: 75 }, "s12 the same place with a hit in its fylke");
      // «Sande» in Vestfold has the name of a kommune in Møre og Romsdal: a hit there is not known to be the right one.
      stedsnavn = [{ navneobjekttype: "Tettsted", stedsnavn: [{ skrivemåte: "Sande", navnestatus: "hovednavn" }], representasjonspunkt: { nord: 62.25, øst: 5.4 } }];
      eq(await place(RFB, "sc-shared"), none, "s13 a name shared by two places: «ingen», also with a hit in the kommune");
      stedsnavn = [];
      // The register does not answer, and geocodeKommune() falls back on a producer stored in the kommune.
      agent("sc-tydal", { city: "Tydal", lat: 63.05, lng: 11.6, geo_precision: null });
      geocoding.__clearGeocodeCacheForTesting();
      placePoints.__setPlacePointsEmptyForTesting(true);
      eq((await geocoding.geocodingService.geocodeKommune("Tydal", "5033"))?.source, "database", "s14 the geocoder's own fallback is a producer's point …");
      eq(await place(OA, drink("sh-tydal", { kommune: "Tydal", fylke: "Trøndelag", geocode_confidence: null })), none, "s15 … which is not used as the centre");
      placePoints.__setPlacePointsEmptyForTesting(false);
      routerImpl = async () => Response.json(routeAnswer());
    }

    // ── h: what is hidden ──
    {
      const { OWNER_FEATURE_REGISTRY } = require("../owner-features/registry") as typeof import("../owner-features/registry");
      const { setOwnerFeatureValue } = require("../owner-features/resolve") as typeof import("../owner-features/resolve");
      const live = OWNER_FEATURE_REGISTRY.map((e) => (e.key === "contact.address" || e.key === "visibility.profile" ? { ...e, status: "live" as const } : e));
      agent("h-exact"); agent("h-city", { geo_precision: "city" }); agent("h-off");
      env.OWNER_FEATURES_ENFORCE = "1";
      env.OWNER_FEATURES_ALLOWED_SUBJECTS = "rfb:h-exact,rfb:h-city,rfb:h-off";
      enforce.__setEnforceRegistryForTesting(live);
      for (const id of ["h-exact", "h-city"]) {
        eq((await ask(RFB, id)).json?.resultat, id === "h-exact" ? "rute" : "omraade", `h0 ${id}: answered before the owner chooses`);
        setOwnerFeatureValue("rfb", id, "contact.address", "place", { actor: "owner" }, { db: rfb as any, registry: live });
        geoCalls = [];
        const { answer, calls, charged } = await counted(() => ask(RFB, id));
        ok(isIngen(answer) && calls === 0 && charged === 0 && geoCalls.length === 0, `h1 ${id}: the owner shows the place only: «ingen», no number, no call`, answer.text);
      }
      eq((await ask(RFB, "h-off")).json?.resultat, "rute", "h2 an owner who has chosen nothing is answered");

      const enk = { origin: "self_registered", organisasjonsform: "ENK" };
      for (const geocode_confidence of ["high", null]) {
        const { answer, calls } = await counted(() => ask(OA, drink(`h-enk-${geocode_confidence}`, { ...enk, geocode_confidence })));
        ok(isIngen(answer) && calls === 0, `h3 a hidden sole proprietorship (${geocode_confidence}): «ingen», no number, no call`, answer.text);
      }
      ok(isIngen(await ask(OA, experience("h-enk-exp", { provider_id: "h-enk-high" }))), "h4 its experience: «ingen»");
      eq((await ask(OA, drink("h-enk-ok", { ...enk, visit_address_confirmed_at: "2026-12-01" }))).json?.resultat, "rute", "h5 with the visiting address confirmed it is answered");
      const spent = await (async () => { env.MAPBOX_MONTHLY_CALL_CAP = "0"; const a = await ask(RFB, "a1"); delete env.MAPBOX_MONTHLY_CALL_CAP; return a; })();
      const { date: _a, "ratelimit-reset": _r1, ...hiddenHeaders } = (await ask(RFB, "h-exact")).headers;
      const { date: _b, "ratelimit-reset": _r2, ...spentHeaders } = spent.headers;
      eq([spent.status, spent.text, spentHeaders], [200, '{"resultat":"ingen"}', hiddenHeaders], "h6 a hidden address answers as a spent quota does, headers included");

      // Not public here: exactly as an id that does not exist.
      const unknown = await ask(RFB, "finnes-ikke");
      eq([unknown.status, unknown.text], [404, '{"feil":"ukjent"}'], "h7 an unknown id");
      agent("n-inactive", { is_active: 0 }); agent("n-unvetted", { is_vetted: 0 }); agent("n-hidden", { catalog_hidden: 1 }); agent("n-dental", { vertical_id: "dental" });
      agent("n-umbrella", { umbrella_type: "hanen" }); agent("n-role", { role: "logistics" }); agent("n-merged", { is_active: 0, merged_into: "a1" });
      setOwnerFeatureValue("rfb", "h-off", "visibility.profile", false, { actor: "owner" }, { db: rfb as any, registry: live });
      const visibility = require("../services/agent-visibility") as typeof import("../services/agent-visibility");
      ok(visibility.ownerHidesAgent("h-off", "profile"), "h8 the fixture's profile is switched off by its owner");
      drink("n-dhidden", { catalog_hidden: 1 }); drink("n-dmerged", { merged_into: "d1" }); drink("n-dgroup", { producer_type: null });
      experience("n-ereview", { verification_status: "needs_review" }); experience("n-elow", { confidence: "low" }); experience("n-edup", { canonical_id: "e1" });
      experience("n-ehidden", { catalog_hidden: 1 }); experience("n-eprov", { provider_id: "n-dhidden" });
      for (const [path, ids] of [
        [RFB, ["n-inactive", "n-unvetted", "n-hidden", "n-dental", "n-umbrella", "n-role", "n-merged", "h-off", "d1", "e1"]],
        [OA, ["n-dhidden", "n-dmerged", "n-dgroup", "n-ereview", "n-elow", "n-edup", "n-ehidden", "n-eprov", "a1"]],
      ] as const) {
        for (const id of ids) {
          const { answer, calls } = await counted(() => ask(path, id));
          eq([answer.status, answer.text, calls], [404, unknown.text, 0], `h9 ${path} ${id}: as an unknown id`);
        }
      }
      delete env.OWNER_FEATURES_ENFORCE;
      delete env.OWNER_FEATURES_ALLOWED_SUBJECTS;
      enforce.__setEnforceRegistryForTesting(null);
    }

    // ── m: the ferry ──
    {
      agent("vestnes", { city: "Vestnes", lat: 62.6246, lng: 7.0905 });
      routerImpl = async (url) => Response.json(url.includes(";7.090500,") ? routeAnswer({ km: 17.6, min: 53, modes: ["driving", "ferry", "driving"] }) : routeAnswer({ km: 126, min: 88 }));
      eq((await ask(RFB, "vestnes", {}, { lat: 62.7375, lng: 7.1591 })).json?.ferge, true, "m1 Molde–Vestnes: a ferry");
      eq((await ask(RFB, "a1", {}, { lat: 59.9139, lng: 10.7522 })).json?.ferge, false, "m2 Oslo–Hamar: none");
      const later = routeAnswer() as any;
      later.routes[0].legs = [{ steps: [step("driving")] }, { steps: [step("ferry")] }];
      eq(service.hasFerry(later.routes[0]), true, "m3 a ferry in a later leg counts");
      const noSteps = routeAnswer() as any;
      noSteps.routes[0].legs = [{ steps: [] }];
      routerImpl = async () => Response.json(noSteps);
      ok(isIngen(await ask(RFB, "a1")), "m4 no steps: «ingen», not «no ferry»");
      env.ROUTING_PROVIDER = "osrm";
      env.OSRM_BASE_URL = "http://osrm.example.invalid:5000/";
      routerImpl = async () => Response.json(routeAnswer({ modes: ["driving", "ferry"] }));
      const { answer, calls, charged } = await counted(() => ask(RFB, "a1"));
      eq([answer.json?.ferge, calls, charged], [true, 1, 0], "m5 a self-hosted OSRM: the same marking, not counted against Mapbox");
      ok(routerCalls[0].startsWith("http://osrm.example.invalid:5000/route/v1/driving/10.988,60.123;") && !routerCalls[0].includes(FAKE_TOKEN), "m6 its address, three decimals, no token", routerCalls[0]);
      env.OSRM_BASE_URL = "https://router.project-osrm.org";
      const demo = await counted(() => ask(RFB, "a1"));
      ok(isIngen(demo.answer) && demo.calls === 0, "m7 never the public demo server");
      delete env.ROUTING_PROVIDER;
      delete env.OSRM_BASE_URL;
      routerImpl = async () => Response.json(routeAnswer());
    }

    // ── b: the quota, robots, the distance ──
    {
      const free = async (label: string, fn: () => Promise<Answer>) => {
        geoCalls = [];
        const { answer, calls, charged } = await counted(fn);
        ok(isIngen(answer) && calls === 0 && charged === 0 && geoCalls.length === 0, label, { text: answer.text, calls, charged, geoCalls });
      };
      for (const [name, ua] of [["Googlebot", "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)"], ["GPTBot", "Mozilla/5.0 (compatible; GPTBot/1.2)"], ["ChatGPT-User", "Mozilla/5.0 (compatible; ChatGPT-User/1.0)"], ["curl", "curl/8.5.0"], ["none", ""]]) {
        await free(`b1 ${name}: «ingen» without a call`, () => ask(RFB, "a1", { ua }));
        await free(`b2 ${name}, area: no place lookup either`, () => ask(RFB, "ap-kommune", { ua }));
      }
      await free("b3 more than 1 500 km away: «ingen» without a call", () => ask(RFB, "a1", {}, { lat: 41.9, lng: 12.5 }));
      await free("b4 the same for an area", () => ask(RFB, "ap-kommune", {}, { lat: 41.9, lng: 12.5 }));
      eq((await ask(RFB, "a1", {}, { lat: 48.85, lng: 2.35 })).json?.resultat, "rute", "b5 Paris is near enough");
      ok(service.MAX_AVSTAND_KM === 1500, "b6 the limit is 1 500 km");
      env.MAPBOX_MONTHLY_CALL_CAP = String(used());
      await free("b7 the quota is spent: «ingen», no straight line", () => ask(RFB, "a1"));
      await free("b8 the same for an area", () => ask(RFB, "ap-kommune"));
      env.MAPBOX_MONTHLY_CALL_CAP = String(used() + 1);
      eq((await ask(RFB, "a1")).json?.resultat, "rute", "b9 the last call of the month is used");
      ok(isIngen(await ask(RFB, "a1")), "b10 and then no more");
      delete env.MAPBOX_MONTHLY_CALL_CAP;
      delete env.MAPBOX_ACCESS_TOKEN;
      await free("b11 no token: «ingen», nothing counted", () => ask(RFB, "a1"));
      env.MAPBOX_ACCESS_TOKEN = FAKE_TOKEN;
    }

    // ── v, o, l ──
    {
      const bad: Array<[string, unknown]> = [
        ["no body", undefined], ["a list", [1]], ["null", null], ["no id", POS], ["no position", { id: "a1" }], ["text numbers", { id: "a1", lat: "60.1", lng: "10.9" }],
        ["lat 91", { id: "a1", lat: 91, lng: 10 }], ["lng 181", { id: "a1", lat: 60, lng: 181 }], ["a null number", { id: "a1", lat: null, lng: 10 }],
        ["a number as id", { id: 1, ...POS }], ["a long id", { id: "a".repeat(81), ...POS }], ["a list as id", { id: ["a1"], ...POS }], ["an empty id", { id: "", ...POS }],
        ["a destination of its own", { id: "a1", ...POS, til: { lat: 60, lng: 11 } }],
      ];
      for (const [name, body] of bad) {
        const { answer, calls, charged } = await counted(() => post(RFB, body, body === undefined ? { raw: "" } : {}));
        eq([answer.status, answer.text, answer.headers["cache-control"], calls, charged], [400, '{"feil":"ugyldig"}', "no-store", 0, 0], `v1 ${name}: 400`);
      }
      eq((await post(RFB, {}, { raw: '{"id":"a1","lat":1e999,"lng":10}' })).status, 400, "v2 an infinite number: 400");
      eq((await post(RFB, { id: "a1", ...POS }, { headers: { "Content-Type": "text/plain" } })).status, 400, "v3 JSON only");
      eq((await post(`${RFB}?id=a1&lat=60.1&lng=10.9`, {})).status, 400, "v4 nothing is read from the address");
      const big = await post(RFB, { id: "a1", ...POS, x: "y".repeat(30_000) });
      eq([big.status, big.text], [413, '{"feil":"ugyldig"}'], "v5 too large a body: 413");

      const foreign = await counted(() => ask(RFB, "a1", { headers: { Origin: "https://example.invalid", "Sec-Fetch-Site": "cross-site" } }));
      eq([foreign.answer.status, foreign.answer.text, foreign.calls], [403, '{"feil":"avvist"}', 0], "o1 another site's page: 403, no call");
      eq((await ask(RFB, "a1", { headers: { Origin: `http://127.0.0.1:${port}`, "Sec-Fetch-Site": "same-origin" } })).status, 200, "o2 our own page: answered");

      const ip = "198.19.0.1";
      const statuses: number[] = [];
      const run = await counted(async () => { let a!: Answer; for (let i = 0; i < 32; i++) { a = await ask(i % 2 ? RFB : OA, i % 2 ? "a1" : "d1", { ip }); statuses.push(a.status); } return a; });
      eq([statuses.filter((s) => s === 200).length, statuses.slice(-2), run.calls, run.charged], [30, [429, 429], 30, 30], "l1 30 an hour from one address, both platforms together");
      eq([run.answer.text, run.answer.headers["cache-control"]], ['{"feil":"for_mange"}', "no-store"], "l2 a code, not stored");
      eq((await ask(RFB, "a1", { ip: "198.19.0.2" })).status, 200, "l3 another address is not affected");
    }

    // ── k: the position is kept nowhere ──
    {
      // The full position, the rounded one and the token.
      const traces = /60\.123|10\.98[78]|oppdiktet-prove/;
      const failing: Array<[string, () => void]> = [
        ["fetch fails with the address in its message", () => { routerImpl = async (url) => { throw new TypeError(`fetch failed ${url}`, { cause: new Error(url) }); }; }],
        ["the router answers 500 with the address in its body", () => { routerImpl = async (url) => new Response(url, { status: 500 }); }],
        ["the answer is not JSON and quotes the address", () => { routerImpl = async (url) => new Response(`{"x": ${url}`); }],
        ["the answer has no route", () => { routerImpl = async () => Response.json({ code: "NoRoute", routes: [] }); }],
        ["the router does not answer in time", () => { stubRouter(30); routerImpl = (url, i) => new Promise((_, reject) => i.signal.addEventListener("abort", () => reject(i.signal.reason ?? new Error(url)))); }],
      ];
      for (const [name, arrange] of failing) {
        arrange();
        logged.length = 0;
        const { answer, calls, charged } = await counted(() => ask(RFB, "a1"));
        ok(isIngen(answer) && calls === 1 && charged === 1, `k1 ${name}: «ingen» after one call`, answer.text);
        ok(name.includes("no route") || logged.some((l) => l.startsWith("[veien-dit]")), `k2 ${name}: the failure is logged`, logged);
        ok(!traces.test(logged.join("\n")), `k3 ${name}: without the position or the token`, logged);
      }
      stubRouter();
      routerImpl = async () => Response.json(routeAnswer());

      // The real fetch against a router of our own: the time limit holds for the body too, and nobody is followed elsewhere.
      ok(service.ROUTER_TIMEOUT_MS === 6000, "t1 the router has six seconds");
      const hits: string[] = [];
      const real = http.createServer((req, res) => {
        hits.push(String(req.url));
        if (req.url?.startsWith("/omvei")) { res.writeHead(302, { Location: String(req.url).replace("/omvei", "/annet-sted") }); res.end(); return; }
        res.writeHead(200, { "Content-Type": "application/json" });
        if (req.url?.startsWith("/henger")) res.write('{"routes":['); else res.end(JSON.stringify(routeAnswer()));
      });
      await new Promise<void>((resolve) => real.listen(0, "127.0.0.1", () => resolve()));
      const base = `http://127.0.0.1:${(real.address() as AddressInfo).port}`;
      env.ROUTING_PROVIDER = "osrm";
      try {
        for (const [where, limit, result] of [["direkte", 5000, "rute"], ["henger", 200, "ingen"], ["omvei", 5000, "ingen"]] as const) {
          service.__setVeienDitRouterForTesting(undefined, limit);
          env.OSRM_BASE_URL = `${base}/${where}`;
          hits.length = logged.length = 0;
          const began = Date.now();
          const a = await ask(RFB, "a1");
          ok(a.json?.resultat === result && hits.length === 1 && hits[0].startsWith(`/${where}/`), `t2 ${where}: «${result}» after one request, no redirect followed`, { text: a.text, hits: hits.length });
          ok(!traces.test(logged.join("\n")) && (result === "rute" || logged.some((l) => l.includes(where === "henger" ? "(timeout)" : "(error)"))), `t3 ${where}: logged as what it was, without the position`, logged);
          if (where === "henger") ok(Date.now() - began < 3000, "t4 a body that never ends is given up at the limit", Date.now() - began);
        }
      } finally {
        delete env.ROUTING_PROVIDER;
        delete env.OSRM_BASE_URL;
        real.closeAllConnections();
        await new Promise<void>((resolve) => real.close(() => resolve()));
        stubRouter();
      }

      logged.length = 0;
      for (const path of [RFB, `/en${RFB}`, `${RFB}/`, OA, `${RFB}/tall`, `/en${RFB}/tall`]) {
        const a = await post(path, null, { raw: `{"id":"a1","lat":${POS.lat},"lng":${POS.lng},}` });
        eq([a.status, a.text, a.headers["cache-control"]], [400, '{"feil":"ugyldig"}', "no-store"], `k4 ${path}: a body that is not JSON is refused without quoting it`);
      }
      eq(logged.filter((l) => traces.test(l)), [], "k5 and without logging it");
      eq((await post("/api/annet", null, { raw: `{"a":}` })).status, 400, "k6 other addresses keep Express' own answer to a broken body");

      // A handler that fails on something unforeseen.
      rfb.exec("ALTER TABLE agents RENAME TO agents_borte");
      logged.length = 0;
      ok(isIngen(await ask(RFB, "a1")) && !traces.test(logged.join("\n")) && logged.length > 0, "k7 a failing database: «ingen», logged without the position", logged);
      rfb.exec("ALTER TABLE agents_borte RENAME TO agents");

      for (const [name, db] of [["Rett fra Bonden", rfb], ["Opplevagent", oa]] as const) {
        const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>).map((t) => t.name);
        const hits = tables.filter((t) => { try { return traces.test(JSON.stringify(db.prepare(`SELECT * FROM "${t}"`).all())); } catch { return false; } });
        ok(tables.length > 5 && hits.length === 0, `k8 no table in ${name}'s database has the position`, hits);
      }
    }
  } catch (err: any) {
    failed++;
    failures.push("✗ unexpected error: " + String(err?.stack || err));
  } finally {
    consoleMethods.forEach((m, i) => { console[m] = prevConsole[i]; });
    if (server) await new Promise<void>((resolve) => server!.close(() => resolve()));
    service.__setVeienDitRouterForTesting();
    geocoding.__setGeocodingFetchForTesting();
    geocoding.__clearGeocodeCacheForTesting();
    enforce.__setEnforceRegistryForTesting(null);
    dbFactory.__resetDbFactoryForTesting();
    if (prevDb) init.__setDbForTesting(prevDb as any);
    restoreModuleCache();
    for (const k of ENV_KEYS) { if (prevEnv[k] === undefined) delete env[k]; else env[k] = prevEnv[k]; }
  }
  return { passed, failed, failures };
}

if (require.main === module) {
  runVeienDitApiTests({ log: true }).then((r) => {
    console.log(`\nveien-dit-api: ${r.passed} passed, ${r.failed} failed`);
    for (const f of r.failures) console.log(f);
    process.exit(r.failed > 0 ? 1 : 0);
  });
}
