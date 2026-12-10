/**
 * rfb-sok-stedsfeil-tilbud.test.ts — A2A dev-request
 * 2026-11-06-rfb-sok-mengde-flerord-og-treffvisning, slice D part 2 (additive):
 * `location_not_found` in findOffers.
 *
 *   L   findOffers: a `near` that cannot be resolved (the geocoder answers
 *       null, or throws) answers location_not_found: true and a short NO / EN
 *       note (AC8). Zero hits near a known place, no `near` (lat/lng), lat/lng
 *       beside an unknown `near`, and hits near a known place have neither
 *       field.
 *   R   GET /api/marketplace/catalog/offers passes the field through (AC11).
 *   M   MCP lokal_find_offers: each item's result carries it (AC11).
 *       (A2A does not call findOffers, so it has nothing to pass through.)
 *
 * Own in-memory DB (restored in finally); the Kartverket fetch is stubbed
 * (404 for every request) and «Oslo» is one of the geocoder's hardcoded
 * cities, so nothing leaves the process.
 */
import Database from "better-sqlite3";

export interface TestSummary {
  passed: number;
  failed: number;
  failures: string[];
}

type HandlerResult = { status: number; body: any };

export async function runRfbSokStedsfeilTilbudTests(opts: { log?: boolean } = {}): Promise<TestSummary> {
  const log = opts.log ?? false;
  let passed = 0;
  let failed = 0;
  const failures: string[] = [];
  function assertEq(actual: unknown, expected: unknown, label: string): void {
    const a = JSON.stringify(actual);
    const e = JSON.stringify(expected);
    if (a === e) { passed++; if (log) console.info(`  ok ${label}`); }
    else {
      failed++;
      const msg = `✗ ${label}\n    expected: ${e}\n    actual:   ${a}`;
      failures.push(msg);
      if (log) console.info("  " + msg);
    }
  }
  function assertTrue(cond: boolean, label: string): void {
    if (cond) { passed++; if (log) console.info(`  ok ${label}`); }
    else { failed++; failures.push(`✗ ${label}`); if (log) console.info(`  ✗ ${label}`); }
  }

  const initMod = require("../database/init") as typeof import("../database/init");
  const offersMod = require("../services/catalog-offers") as typeof import("../services/catalog-offers");
  const geoMod = require("../services/geocoding-service") as typeof import("../services/geocoding-service");
  const { findOffers, LOCATION_NOT_FOUND_NOTE } = offersMod;

  const prevDb = (() => { try { return initMod.getDb(); } catch { return undefined; } })();
  const db = new Database(":memory:");
  const LAT = 59.9139, LNG = 10.7522; // Oslo, as the geocoder's hardcoded entry
  const knownOrNull = async (place: string) => (place.toLowerCase() === "oslo" ? { lat: LAT, lng: LNG } : null);
  const prevLog = console.log;
  const prevErr = console.error;
  if (!log) { console.log = () => { /* silence */ }; console.error = () => { /* silence */ }; }
  const fetched: string[] = [];

  function findRouteHandler(router: any, path: string, method: "get" | "post"): Function {
    const layer = (router.stack as any[]).find((l: any) => l.route && l.route.path === path && l.route.methods?.[method]);
    if (!layer) throw new Error(`route not found: ${method.toUpperCase()} ${path}`);
    return layer.route.stack[layer.route.stack.length - 1].handle;
  }
  function invoke(handler: Function, query: Record<string, string>): Promise<HandlerResult> {
    const headers: Record<string, string> = {};
    const req: any = {
      method: "GET", url: "/", path: "/", originalUrl: "/", params: {}, query, headers, cookies: {},
      ip: "127.0.0.1", lang: "no", protocol: "https", hostname: "rettfrabonden.com",
      get(name: string) { return name.toLowerCase() === "host" ? "rettfrabonden.com" : headers[name.toLowerCase()]; },
    };
    return new Promise((resolve) => {
      let status = 200;
      let settled = false;
      const settle = (body: any) => { if (!settled) { settled = true; resolve({ status, body }); } };
      const res: any = {
        locals: {},
        status(c: number) { status = c; return res; },
        json(p: any) { settle(p); return res; },
        send(p: any) { settle(p); return res; },
        end() { settle(undefined); return res; },
        header() { return res; }, set() { return res; }, type() { return res; }, setHeader() { return res; },
      };
      try {
        const p = handler(req, res, (err?: any) => settle({ __next: true, err: err ? String(err) : undefined }));
        if (p && typeof p.catch === "function") p.catch((err: any) => settle({ __error: String(err) }));
      } catch (err) {
        settle({ __error: String(err) });
      }
    });
  }

  try {
    initMod.__setDbForTesting(db as any);
    initMod.__initSchemaForTesting(db as any);
    geoMod.__setGeocodingFetchForTesting((async (url: any) => {
      fetched.push(String(url));
      return new Response("not found", { status: 404 });
    }) as typeof fetch);
    geoMod.__clearGeocodeCacheForTesting();

    const fresh = new Date(Date.now() - 3600_000).toISOString().replace("T", " ").slice(0, 19);
    db.prepare(`INSERT INTO agents (id, name, description, provider, contact_email, url, role, api_key, categories, lat, lng, city, is_active, is_verified)
                VALUES ('ag-l-oslo', 'L Stedsfeil Gård', 'Testprodusent', 'self', 'ag-l-oslo@example.no', 'https://example.no', 'producer', 'k-ag-l-oslo', '["vegetables"]', ?, ?, 'Oslo', 1, 1)`)
      .run(LAT + 0.01, LNG);
    db.prepare("INSERT INTO agent_knowledge (agent_id, verification_status, email, phone) VALUES ('ag-l-oslo', 'verified', 'ag-l-oslo@example.no', '+47 400 11 111')").run();
    db.prepare(`INSERT INTO products (id, agent_id, name, name_norm, price_nok, unit, availability, category, availability_source, availability_updated_at)
                VALUES ('p-l-gulrot', 'ag-l-oslo', 'Gulrøtter', 'gulrøtter', 40, 'stk', 'in_stock', 'vegetables', 'producer_dashboard', ?)`).run(fresh);

    // ══ L — findOffers ═══════════════════════════════════════════════════
    {
      const res = await findOffers({ q: "honning", near: "Xyzzyville" }, { db, geocode: knownOrNull });
      assertEq(res, { term: "honning", offers: [], location_not_found: true, note: LOCATION_NOT_FOUND_NOTE },
        "L-01: near «Xyzzyville» (not found) -> location_not_found: true and the note (AC8)");
      assertTrue(/Fant ikke stedet/.test(res.note ?? "") && /Place not found/.test(res.note ?? "") && (res.note ?? "").length <= 160,
        "L-02: the note is short and says it in Norwegian and English");

      const thrown = await findOffers({ q: "honning", near: "Xyzzyville" }, { db, geocode: async () => { throw new Error("down"); } });
      assertEq([thrown.offers, thrown.location_not_found], [[], true], "L-03: a geocoder that throws -> location_not_found too, never an error");

      const zero = await findOffers({ q: "nyretapp", near: "Oslo" }, { db, geocode: knownOrNull });
      assertEq(zero, { term: "nyretapp", offers: [] }, "L-04: «nyretapp» near Oslo (known place, zero hits) -> empty, no location_not_found or note (AC8)");

      const coords = await findOffers({ q: "nyretapp", lat: LAT, lng: LNG }, { db, geocode: knownOrNull });
      assertEq(coords, { term: "nyretapp", offers: [] }, "L-05: no `near` (lat/lng), zero hits -> no location_not_found");

      const both = await findOffers({ q: "gulrøtter", near: "Xyzzyville", lat: LAT, lng: LNG }, { db, geocode: knownOrNull });
      assertEq([both.offers.length, "location_not_found" in both, "note" in both], [1, false, false],
        "L-06: valid lat/lng beside an unknown `near` -> lat/lng wins, no location_not_found");

      const hit = await findOffers({ q: "gulrøtter", near: "Oslo" }, { db, geocode: knownOrNull });
      assertEq([hit.offers.map((o) => o.producer.agent_id), "location_not_found" in hit, "note" in hit], [["ag-l-oslo"], false, false],
        "L-07: hits near a known place -> offers as before, no location_not_found");

      const noNear = await findOffers({ q: "honning" }, { db, geocode: knownOrNull });
      assertEq(noNear, { term: "honning", offers: [] }, "L-08: neither `near` nor lat/lng -> empty, no location_not_found");
    }

    for (const m of ["./marketplace-catalog", "./mcp"]) {
      try { delete require.cache[require.resolve(m)]; } catch { /* not loaded yet */ }
    }

    // ══ R — GET /api/marketplace/catalog/offers ═══════════════════════════
    {
      const { catalogRouter } = require("./marketplace-catalog") as typeof import("./marketplace-catalog");
      const offers = findRouteHandler(catalogRouter, "/offers", "get");
      geoMod.__clearGeocodeCacheForTesting();
      const unknown = await invoke(offers, { q: "honning", near: "Xyzzyville" });
      assertEq([unknown.status, unknown.body?.offers, unknown.body?.location_not_found, unknown.body?.note], [200, [], true, LOCATION_NOT_FOUND_NOTE],
        "R-01: REST near=Xyzzyville -> 200 with location_not_found: true and the note (AC11)");
      assertTrue(fetched.length > 0, "R-02: setup: the unknown place went to the (stubbed) geocoder");
      const zero = await invoke(offers, { q: "nyretapp", near: "Oslo" });
      assertEq([zero.status, zero.body], [200, { term: "nyretapp", offers: [] }], "R-03: REST «nyretapp» near Oslo -> empty, no location_not_found");
      const hit = await invoke(offers, { q: "gulrøtter", near: "Oslo" });
      assertEq([hit.body?.offers?.length, "location_not_found" in (hit.body ?? {})], [1, false], "R-04: REST hits near Oslo -> no location_not_found");
    }

    // ══ M — MCP lokal_find_offers ═════════════════════════════════════════
    {
      const tools = new Map<string, (args: any, extra?: any) => Promise<any>>();
      const { registerTools } = require("./mcp") as typeof import("./mcp");
      registerTools({
        registerTool(name: string, _config: any, handler: any) { tools.set(name, handler); },
        resource() { /* no-op */ },
        prompt() { /* no-op */ },
        registerResource() { /* no-op */ },
        registerPrompt() { /* no-op */ },
      } as any, () => "test-client", () => undefined);
      const call = async (args: any) => JSON.parse(String((await tools.get("lokal_find_offers")!(args, {}))?.content?.[0]?.text ?? "null"));
      geoMod.__clearGeocodeCacheForTesting();
      const unknown = await call({ items: ["honning", "egg"], near: "Xyzzyville" });
      assertEq(unknown, [
        { term: "honning", offers: [], location_not_found: true, note: LOCATION_NOT_FOUND_NOTE },
        { term: "egg", offers: [], location_not_found: true, note: LOCATION_NOT_FOUND_NOTE },
      ], "M-01: lokal_find_offers near Xyzzyville -> every item's result has location_not_found and the note (AC11)");
      const zero = await call({ items: ["nyretapp"], near: "Oslo" });
      assertEq(zero, [{ term: "nyretapp", offers: [] }], "M-02: lokal_find_offers «nyretapp» near Oslo -> empty, no location_not_found");
      const hit = await call({ items: ["gulrøtter"], near: "Oslo" });
      assertEq([hit?.[0]?.offers?.length, "location_not_found" in (hit?.[0] ?? {})], [1, false], "M-03: lokal_find_offers hits near Oslo -> no location_not_found");
    }
  } catch (err: any) {
    failed++;
    failures.push(`✗ unexpected error: ${String(err?.stack || err)}`);
  } finally {
    console.log = prevLog;
    console.error = prevErr;
    geoMod.__setGeocodingFetchForTesting();
    geoMod.__clearGeocodeCacheForTesting();
    if (prevDb) initMod.__setDbForTesting(prevDb);
    try { db.close(); } catch { /* best-effort */ }
  }
  return { passed, failed, failures };
}

if (require.main === module) {
  console.info("── rfb-sok-stedsfeil-tilbud tests ──");
  runRfbSokStedsfeilTilbudTests({ log: true }).then((r) => {
    console.info(`\nrfb-sok-stedsfeil-tilbud: ${r.passed} passed, ${r.failed} failed`);
    if (r.failed > 0) { console.info(r.failures.join("\n")); process.exit(1); }
    process.exit(0);
  });
}
