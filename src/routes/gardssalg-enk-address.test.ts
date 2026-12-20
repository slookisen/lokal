/**
 * gardssalg-enk-address.test.ts — dev-request 2026-11-01-opplevagent-
 * drikkeprodusent-selvregistrering, skive 5: a self-registered sole
 * proprietorship (organisasjonsform ENK) shows no street address, postnummer
 * or map point publicly until the owner has confirmed «Dette er
 * besøksadressen vår» (services/gardssalg-enk-address.ts).
 *
 *   rule-*  the helper (TS and SQL agree), the migration column.
 *   a-*     (a) published, unconfirmed: no street address, postnummer or
 *           coordinates on the profile page (HTML + JSON-LD), the category
 *           cards and map points, REST /discover, MCP discover_gardssalg,
 *           A2A gardssalg_discover, a near-me search, the route corridor and
 *           the guest receipt; poststed shown.
 *   e-*     (e) flag off: both confirm routes 404, no card on the portal,
 *           nothing written — the rule itself still applies.
 *   b-*     (b) the owner portal: the card with the Brreg address, GET on the
 *           route changes nothing, no session / another producer / cross-site
 *           refused, POST confirms → the address is back on every surface.
 *   dr-*    the draft page: the card, GET changes nothing, cross-site and no
 *           session refused, POST confirms.
 *   q-*     (S5.4) the admin queue's address_hidden; approval does not touch
 *           the timestamp.
 *   c-*     (c) the owner saves a new address (owner address writer) → the
 *           timestamp is set and the new address is shown.
 *   d-*     (d) a self-registered AS and a non-self-registered ENK are shown
 *           as before.
 *   reg-*   (S5.5) the contact.address_edit registry text.
 *   x-*     review r1 B1: the provider's experiences — the geocode worker
 *           copies no hidden position onto them (Steps B and E), the
 *           /opplevelse page and its JSON-LD fall back to no provider point,
 *           the /tilbyder page has no street; after confirming, all of it is
 *           back. Also a near-me search without a radius, a CS owner request
 *           confirming the address, and TS/SQL agreement on whitespace.
 *
 * Own in-memory experiences and RFB databases; the map lookup is stubbed.
 * Exported runGardssalgEnkAddressTests({log}) -> TestSummary; wired into
 * tests/test.ts. Standalone: npx tsx src/routes/gardssalg-enk-address.test.ts
 */

export interface TestSummary {
  passed: number;
  failed: number;
  failures: string[];
}

const TEST_CLIENT_IP = "192.0.2.95";

export function runGardssalgEnkAddressTests(opts: { log?: boolean } = {}): Promise<TestSummary> {
  const log = opts.log ?? false;
  let passed = 0;
  let failed = 0;
  const failures: string[] = [];

  function assertTrue(cond: boolean, label: string): void {
    if (cond) {
      passed++;
      if (log) console.log(`  ok ${label}`);
    } else {
      failed++;
      failures.push(`✗ ${label}`);
      if (log) console.log(`  ✗ ${label}`);
    }
  }
  function assertEq(actual: unknown, expected: unknown, label: string): void {
    assertTrue(JSON.stringify(actual) === JSON.stringify(expected),
      `${label} (expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)})`);
  }

  return (async () => {
    const ENV_KEYS = [
      "EXPERIENCES_DB_PATH", "GARDSSALG_SELF_REGISTER_ENABLED", "GARDSSALG_OWNER_ADDRESS_EDIT_ENABLED",
      "OWNER_FEATURES_ALLOWED_SUBJECTS", "OA_OWNER_FEATURES_ENABLED", "GARDSSALG_OWNER_DASHBOARD_ENABLED", "BOOKING_DISPATCH_ENABLED", "ADMIN_KEY",
    ];
    const prevEnv: Record<string, string | undefined> = {};
    for (const k of ENV_KEYS) prevEnv[k] = process.env[k];
    process.env.EXPERIENCES_DB_PATH = ":memory:";
    for (const k of ENV_KEYS.slice(1)) delete process.env[k];

    const ids = [
      "../database/db-factory",
      "../services/experience-store",
      "../services/gardssalg-self-register",
      "../services/gardssalg-claim",
      "../services/gardssalg-owner-portal-write",
      "../services/gardssalg-owner-address",
      "../services/gardssalg-honest-receipt",
      "../services/route-corridor-service",
      "../services/experiences-geocode-worker",
      "./experiences-seo",
      "./gardssalg-self-register",
      "./gardssalg-claim",
      "./gardssalg-owner-features",
      "./opplevelser",
      "./experiences-mcp",
      "./experiences-a2a",
    ].map((p) => require.resolve(p));
    const restoreModuleCache = (require("../../tests/module-cache") as typeof import("../../tests/module-cache")).swapOutModules(ids);

    let server: any = null;
    let initMod: typeof import("../database/init") | null = null;
    let prevRfbDb: any = null;
    let addrMod: typeof import("../services/gardssalg-owner-address") | null = null;
    try {
      initMod = require("../database/init") as typeof import("../database/init");
      const Database = require("better-sqlite3") as typeof import("better-sqlite3");
      prevRfbDb = initMod.__peekDbForTesting();
      const rfbDb = new Database(":memory:");
      initMod.__setDbForTesting(rfbDb as any);
      initMod.__initSchemaForTesting(rfbDb as any);
      try {
        (require("../config/vertical-config") as typeof import("../config/vertical-config")).loadConfigsAtBoot();
      } catch { /* already loaded */ }
      const dbFactory = require("../database/db-factory") as typeof import("../database/db-factory");
      dbFactory.__resetDbFactoryForTesting();
      const db = dbFactory.getDb("experiences");
      const store = require("../services/experience-store") as typeof import("../services/experience-store");
      const svc = require("../services/gardssalg-self-register") as typeof import("../services/gardssalg-self-register");
      const rule = require("../services/gardssalg-enk-address") as typeof import("../services/gardssalg-enk-address");
      const receipt = require("../services/gardssalg-honest-receipt") as typeof import("../services/gardssalg-honest-receipt");
      const corridor = require("../services/route-corridor-service") as typeof import("../services/route-corridor-service");
      const geoWorker = require("../services/experiences-geocode-worker") as typeof import("../services/experiences-geocode-worker");
      addrMod = require("../services/gardssalg-owner-address") as typeof import("../services/gardssalg-owner-address");
      addrMod.__setOwnerAddressGeocoderForTesting(async () => ({ lat: 60.6522, lon: 6.4399, confidence: "exact" }));

      // ── Fixtures ───────────────────────────────────────────────────────
      const ins = db.prepare(`
        INSERT INTO experience_providers
          (id, navn, slug, vertical, org_nr, organisasjonsform, origin, fylke, kommune, adresse, postnummer, poststed,
           lat, lon, geocode_source, geocode_confidence, producer_type, catalog_hidden, catalog_hidden_reason,
           brreg_verified, brreg_active, source, confidence, enrichment_state, verification_status, booking_live,
           content_source, claimed_at)
        VALUES
          (@id, @navn, @slug, 'experiences', @org, @form, @origin, 'Vestland', 'Voss', @adresse, @pn, 'Voss',
           @lat, @lon, 'test', 'high', 'cideri', @hidden, @reason,
           1, 1, 'test-fixture', 'medium', 'raw', 'pending_verify', 0,
           @cs, @claimed)
      `);
      const mk = (o: { id: string; navn: string; org: string; form: string; origin: string | null; adresse: string; pn: string; lat: number; lon: number; hidden?: number; reason?: string | null; claimed?: boolean }) =>
        ins.run({
          id: o.id, navn: o.navn, slug: o.id, org: o.org, form: o.form, origin: o.origin, adresse: o.adresse, pn: o.pn,
          lat: o.lat, lon: o.lon, hidden: o.hidden ?? 0, reason: o.reason ?? null,
          cs: o.claimed ? "claim" : null, claimed: o.claimed ? new Date().toISOString() : null,
        });
      // The three subjects of (a)–(d), each with its own street, postnummer and coordinates.
      mk({ id: "enk-sideri", navn: "Heimen Sideri", org: "930000001", form: " enk ", origin: "self_registered", adresse: "Heimvegen 3", pn: "5701", lat: 60.6311, lon: 6.4211, claimed: true });
      mk({ id: "enk-flytt", navn: "Flytte Sideri", org: "930000002", form: "ENK", origin: "self_registered", adresse: "Gamlestova 7", pn: "5702", lat: 60.6322, lon: 6.4222, claimed: true });
      mk({ id: "as-sideri", navn: "Aksje Sideri", org: "930000003", form: "AS", origin: "self_registered", adresse: "Fabrikkvegen 5", pn: "5703", lat: 60.6333, lon: 6.4233 });
      mk({ id: "plain-enk", navn: "Vanleg Enk Sideri", org: "930000004", form: "ENK", origin: null, adresse: "Tunvegen 9", pn: "5704", lat: 60.6344, lon: 6.4244 });
      // Review r1: a hidden ENK with experiences (x-*), and one for the CS owner-request path.
      mk({ id: "enk-opplev", navn: "Opplev Sideri", org: "930000007", form: "ENK", origin: "self_registered", adresse: "Opplevvegen 8", pn: "5707", lat: 60.6388, lon: 6.4288 });
      mk({ id: "enk-cs", navn: "Kunde Sideri", org: "930000008", form: "ENK", origin: "self_registered", adresse: "Kravvegen 4", pn: "5708", lat: 60.6399, lon: 6.4299 });
      mk({ id: "filler-1", navn: "Fyll Sideri", org: "930000005", form: "AS", origin: null, adresse: "Fyllvegen 1", pn: "5705", lat: 60.6355, lon: 6.4255 });
      // A pending self-registration (hidden) for the draft page and the queue.
      mk({ id: "enk-draft", navn: "Utkast Sideri", org: "930000006", form: "ENK", origin: "self_registered", adresse: "Utkastvegen 2", pn: "5706", lat: 60.6366, lon: 6.4266,
        hidden: 1, reason: svc.SELF_REGISTERED_PENDING_REVIEW_REASON });
      const insReg = db.prepare(`
        INSERT INTO gardssalg_self_registrations
          (id, status, provider_id, org_nr, submitted_name, submitted_place, submitted_producer_type, submitter_name,
           submitter_email, brreg_status, created_at)
        VALUES (@id, @status, @pid, @org, @name, 'Voss', 'sider', 'Kari Nordmann', @email, 'verified', @created)
      `);
      insReg.run({ id: "r-draft", status: "pending_review", pid: "enk-draft", org: "930000006", name: "Utkast Sideri", email: "kari@utkast.no", created: "2026-12-01 10:00:00" });
      insReg.run({ id: "r-brreg", status: "brreg_unavailable", pid: null, org: "930000009", name: "Ukjent", email: "ola@ukjent.no", created: "2026-12-01 09:00:00" });
      const claimRow = db.prepare(
        `INSERT INTO gardssalg_claims (id, provider_id, email, email_source, token, used, created_at, expires_at)
         VALUES (?, ?, ?, 'verified_domain_address', ?, 1, datetime('now'), datetime('now','+7 days'))`,
      );
      claimRow.run("gsc-enk", "enk-sideri", "eier@heimen.no", "tok-enk");
      claimRow.run("gsc-flytt", "enk-flytt", "eier@flytte.no", "tok-flytt");

      const confirmedAt = (id: string) => (db.prepare("SELECT visit_address_confirmed_at AS v FROM experience_providers WHERE id = ?").get(id) as { v: string | null }).v;
      const auditRows = (id: string) => db.prepare("SELECT field_name, changed_by, batch_id FROM gardssalg_content_audit WHERE provider_id = ? AND field_name = 'visit_address_confirmed_at'").all(id) as any[];

      // ── HTTP harness ───────────────────────────────────────────────────
      const expressMod = require("express") as typeof import("express");
      const app = expressMod();
      app.set("trust proxy", true);
      app.use("/api", expressMod.json());
      app.use("/", (require("./gardssalg-claim") as any).default);
      app.use("/api/opplevelser", (require("./opplevelser") as any).default);
      const mcpRouter = (require("./experiences-mcp") as any).default;
      app.use("/mcp", expressMod.json());
      app.use((rq: any, rs: any, nx: any) => (rq.path === "/mcp" ? mcpRouter(rq, rs, nx) : nx()));
      app.use("/", (require("./experiences-seo") as any).default);
      const httpMod = require("http") as typeof import("http");
      server = httpMod.createServer(app);
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
      const addr = server.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      function req(method: string, urlPath: string, o: { headers?: Record<string, string>; body?: string } = {}): Promise<{ status: number; headers: any; body: string; json: any }> {
        return new Promise((resolve, reject) => {
          const headers = { "X-Forwarded-For": TEST_CLIENT_IP, ...(o.headers || {}) };
          const r = httpMod.request({ method, host: "127.0.0.1", port, path: urlPath, headers }, (resp) => {
            const chunks: Buffer[] = [];
            resp.on("data", (c) => chunks.push(c as Buffer));
            resp.on("end", () => {
              const body = Buffer.concat(chunks).toString("utf8");
              let json: any = null;
              try { json = JSON.parse(body); } catch { /* html */ }
              resolve({ status: resp.statusCode || 0, headers: resp.headers, body, json });
            });
          });
          r.on("error", reject);
          if (o.body) r.write(o.body);
          r.end();
        });
      }
      const FORM = { "Content-Type": "application/x-www-form-urlencoded" };
      const owner = (tok: string) => ({ Cookie: `oa_owner_session=${tok}` });
      const portalConfirm = (slug: string) => `/kategori/gardssalg/eier/${slug}/besoksadresse`;
      const portal = (slug: string) => `/kategori/gardssalg/eier/${slug}/portal`;
      const DRAFT_CONFIRM = "/for-tilbydere/registrer/utkast/besoksadresse";

      // MCP session.
      const mcpBase = `http://127.0.0.1:${port}/mcp`;
      const initRes = await fetch(mcpBase, {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", "X-Forwarded-For": TEST_CLIENT_IP },
        body: JSON.stringify({ jsonrpc: "2.0", method: "initialize", params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "enk-test", version: "1.0.0" } }, id: "1" }),
      });
      const mcpSession = initRes.headers.get("mcp-session-id");
      await initRes.text();
      async function discoverGardssalgMcp(args: Record<string, unknown>): Promise<any> {
        const res = await fetch(mcpBase, {
          method: "POST",
          headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", "X-Forwarded-For": TEST_CLIENT_IP, ...(mcpSession ? { "mcp-session-id": mcpSession } : {}) },
          body: JSON.stringify({ jsonrpc: "2.0", method: "tools/call", params: { name: "discover_gardssalg", arguments: args }, id: String(Math.random()) }),
        });
        const raw = await res.text();
        const ct = res.headers.get("content-type") || "";
        let body: any;
        if (ct.includes("text/event-stream")) {
          const line = raw.split("\n").filter((l) => l.startsWith("data:")).pop() || "data: {}";
          body = JSON.parse(line.slice(5).trim());
        } else body = JSON.parse(raw);
        const text = body?.result?.content?.[0]?.text;
        return typeof text === "string" ? JSON.parse(text) : null;
      }
      const a2a = require("./experiences-a2a") as typeof import("./experiences-a2a");

      /** Every public surface for one provider, as text and as fields. */
      async function surfaces(id: string) {
        const profile = await req("GET", `/kategori/gardssalg/produsent/${id}`);
        const ldBlocks = [...profile.body.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)].map((m) => { try { return JSON.parse(m[1]); } catch { return null; } });
        const ld = ldBlocks.find((b) => b && b["@type"] === "LocalBusiness") as any;
        const catalog = await req("GET", "/kategori/gardssalg");
        const card = (store.listGardssalgProviders(100).find((p) => p.id === id) ?? null) as any;
        const mapPoint = store.listGardssalgProviderMapPoints().find((p) => p.slug === id) ?? null;
        const rest = await req("GET", "/api/opplevelser/discover?category=gardssalg_smaking&kommune=Voss");
        const restRow = (rest.json?.results || []).find((r: any) => r.id === id) ?? null;
        const restNear = await req("GET", "/api/opplevelser/discover?category=gardssalg_smaking&lat=60.63&lng=6.42&radius_km=20");
        const restNearRow = (restNear.json?.results || []).find((r: any) => r.id === id) ?? null;
        const mcp = await discoverGardssalgMcp({ kommune: "Voss" });
        const mcpRow = (mcp?.gardssalg_producers || []).find((r: any) => r.id === id) ?? null;
        const a2aRes: any = a2a.handleExperiencesMessageSend({ message: "hvor kan jeg smake sider i Voss?" }, "t-enk");
        const a2aRow = ((a2aRes?.result?.artifacts?.[1]?.parts?.[0]?.data?.producers) || []).find((r: any) => r.id === id || r.navn === card?.navn) ?? null;
        const corridorRow = corridor.loadGardssalgCandidates({ minLat: 60, maxLat: 61, minLng: 6, maxLng: 7 }, db).find((c) => c.id === id) ?? null;
        const sted = receipt.loadReceiptProvider(id).sted;
        return { profile, ld, catalog, card, mapPoint, restRow, restNearRow, mcpRow, a2aRes, a2aRow, corridorRow, sted };
      }

      // ══ rule ════════════════════════════════════════════════════════════
      {
        const cols = (db.prepare("PRAGMA table_info(experience_providers)").all() as Array<{ name: string; type: string }>).filter((c) => c.name === "visit_address_confirmed_at");
        assertEq(cols.map((c) => c.type), ["TEXT"], "rule-1: experience_providers.visit_address_confirmed_at TEXT exists (migration)");
        const initExp = require("../database/init-experiences") as typeof import("../database/init-experiences");
        initExp.initExperiencesSchema(db as any);
        assertTrue(true, "rule-2: the migration runs twice without throwing (idempotent)");
        const cases: Array<[Record<string, unknown>, boolean]> = [
          [{ origin: "self_registered", organisasjonsform: "ENK", visit_address_confirmed_at: null }, true],
          [{ origin: "self_registered", organisasjonsform: " enk ", visit_address_confirmed_at: "  " }, true],
          [{ origin: "self_registered", organisasjonsform: "ENK", visit_address_confirmed_at: "2026-12-20T10:00:00.000Z" }, false],
          [{ origin: "self_registered", organisasjonsform: "AS", visit_address_confirmed_at: null }, false],
          [{ origin: null, organisasjonsform: "ENK", visit_address_confirmed_at: null }, false],
          [{ origin: "self_registered", organisasjonsform: null, visit_address_confirmed_at: null }, false],
          // N2: tab / newline / CR / no-break space count as blank on both sides.
          [{ origin: "self_registered", organisasjonsform: "\tENK\r\n", visit_address_confirmed_at: "\t\n" }, true],
          [{ origin: "self_registered", organisasjonsform: "\u00a0enk\u00a0", visit_address_confirmed_at: "\r\n\u00a0" }, true],
          [{ origin: "self_registered", organisasjonsform: "\tENK", visit_address_confirmed_at: "\t2026-12-20T10:00:00.000Z\n" }, false],
          [{ origin: "self_registered", organisasjonsform: "E NK", visit_address_confirmed_at: null }, false],
        ];
        for (const [i, [row, want]] of cases.entries()) {
          const sql = (db.prepare(`SELECT ${rule.gardssalgEnkAddressHiddenSql()} AS h FROM (SELECT ? AS origin, ? AS organisasjonsform, ? AS visit_address_confirmed_at)`)
            .get(row.origin ?? null, row.organisasjonsform ?? null, row.visit_address_confirmed_at ?? null) as { h: number }).h === 1;
          assertEq([rule.gardssalgEnkAddressHidden(row), sql], [want, want], `rule-3.${i}: TS and SQL agree (${JSON.stringify(row)} → ${want})`);
        }
        const masked = rule.maskGardssalgEnkAddress({ origin: "self_registered", organisasjonsform: "ENK", adresse: "X 1", postnummer: "0001", poststed: "Y", lat: 60, lon: 10 });
        assertEq([masked.adresse, masked.postnummer, masked.lat, masked.lon, masked.poststed], [null, null, null, null, "Y"], "rule-4: the row mapper nulls street, postnummer and coordinates, keeps poststed");
      }

      // ══ (a) published, unconfirmed ════════════════════════════════════════
      {
        const s = await surfaces("enk-sideri");
        assertEq(s.profile.status, 200, "a-1: the profile page of the published ENK is public");
        assertTrue(!s.profile.body.includes("Heimvegen") && !s.profile.body.includes("5701") && !s.profile.body.includes("60.6311") && !s.profile.body.includes("6.4211"),
          "a-2: the profile page has no street address, postnummer or coordinates");
        assertTrue(!!s.ld && s.ld.address?.addressLocality === "Voss" && s.ld.address?.streetAddress === undefined && s.ld.geo === undefined && s.ld.address?.postalCode === undefined,
          "a-3: JSON-LD: addressLocality Voss, no streetAddress, no postalCode, no geo");
        assertTrue(s.profile.body.includes("Voss"), "a-4: the poststed is shown on the profile page");
        assertEq(s.catalog.status, 200, "a-5: the category page renders");
        assertTrue(s.catalog.body.includes("Heimen Sideri") && !s.catalog.body.includes("Heimvegen") && !s.catalog.body.includes("60.6311"),
          "a-6: the category card is there, without street address or coordinates (cards + map island)");
        assertEq([s.card?.adresse, s.card?.lat, s.card?.lon, s.card?.geocode_confidence, s.card?.poststed], [null, null, null, null, "Voss"], "a-7: the public card row: address and point NULL, poststed kept");
        assertEq(s.mapPoint, null, "a-8: no map pin");
        assertTrue(!!s.restRow && s.restRow.lat === null && s.restRow.lon === null && s.restRow.geocode_confidence === null && s.restRow.kommune === "Voss",
          "a-9: REST /discover: listed, lat/lon/geocode_confidence null, kommune kept");
        assertEq(s.restNearRow, null, "a-10: REST near-me search leaves the row out (a distance would give the position away)");
        assertTrue(!!s.mcpRow && s.mcpRow.lat === null && s.mcpRow.lon === null && s.mcpRow.geocode_confidence === null, "a-11: MCP discover_gardssalg: listed, no coordinates");
        assertTrue(!!s.a2aRow && s.a2aRow.lat === null && s.a2aRow.lon === null, "a-12: A2A gardssalg_discover: listed, no coordinates");
        const a2aText = JSON.stringify(s.a2aRes);
        assertTrue(!a2aText.includes("Heimvegen") && !a2aText.includes("60.6311") && !a2aText.includes("5701"), "a-13: nothing in the A2A response gives the address away");
        assertEq(s.corridorRow, null, "a-14: the route corridor (/reise) leaves the row out");
        assertEq(s.sted, "Voss", "a-15: the guest receipt / MCP booking text gives the poststed only");
        const nearMcp = await discoverGardssalgMcp({ lat: 60.63, lng: 6.42, radius_km: 20 });
        assertTrue(!(nearMcp?.gardssalg_producers || []).some((r: any) => r.id === "enk-sideri") && (nearMcp?.gardssalg_producers || []).some((r: any) => r.id === "as-sideri"),
          "a-16: MCP near-me search leaves the row out (others found)");
      }

      // ══ review r1: experiences, /tilbyder, near-me without radius, CS path ══
      {
        const HID_LAT = "60.6388";
        const HID_LON = "6.4288";
        const expRow = (id: string) => db.prepare("SELECT loc_lat, loc_lon, geo_precision, slug FROM experiences WHERE id = ?").get(id) as
          { loc_lat: number | null; loc_lon: number | null; geo_precision: string | null; slug: string };
        const mkExp = (title: string) => store.createExperience({
          title, provider_id: "enk-opplev", provider_match_status: "matched", kommune: "Voss", fylke: "Vestland",
          verification_status: "verified", confidence: "high",
        } as any);
        // Step B's subject: no location yet. Step E's subject: at kommune precision.
        const expB = mkExp("Omvisning i sideriet");
        const expE = mkExp("Smaking i kjellaren");
        db.prepare("UPDATE experiences SET loc_lat = 60.6280, loc_lon = 6.4100, geo_precision = 'kommune' WHERE id = ?").run(expE);
        const noGeo = (body: string) => !body.includes(HID_LAT) && !body.includes(HID_LON) && !body.includes("Opplevvegen") && !body.includes("5707");

        const pageB = await req("GET", `/opplevelse/${expRow(expB).slug}`);
        assertEq(pageB.status, 200, "x-1: the experience page of the hidden ENK's experience renders");
        assertTrue(noGeo(pageB.body), "x-2: no provider point or street on the /opplevelse page (map + JSON-LD fallback)");
        const ldB = [...pageB.body.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)].map((m) => m[1]).join("\n");
        assertTrue(!ldB.includes(HID_LAT) && !/"geo"/.test(ldB), "x-3: the /opplevelse JSON-LD has no geo from the provider");

        const tilbyder = await req("GET", "/tilbyder/enk-opplev");
        assertTrue(tilbyder.status === 200 && tilbyder.body.includes("Opplev Sideri") && noGeo(tilbyder.body), "x-4: /tilbyder/<slug>: listed, no street, postnummer or coordinates");
        const bySlug = store.getPublishedProviderBySlug("enk-opplev");
        const byId = store.getPublishedProviderById("enk-opplev");
        assertEq([bySlug?.adresse, bySlug?.postnummer, bySlug?.lat, bySlug?.lon, bySlug?.poststed], [null, null, null, null, "Voss"], "x-5: getPublishedProviderBySlug masks the row");
        assertEq([byId?.adresse, byId?.postnummer, byId?.lat, byId?.lon, byId?.poststed], [null, null, null, null, "Voss"], "x-6: getPublishedProviderById masks the row");

        const nearNoRadius = store.searchGardssalgProviders({ lat: 60.63, lng: 6.42 }, 50);
        assertTrue(!nearNoRadius.some((r) => r.id === "enk-opplev" || r.id === "enk-sideri") && nearNoRadius.some((r) => r.id === "as-sideri"),
          "x-7: a near-me search without a radius leaves hidden rows out (others found)");

        const fetchNothing = (async () => ({ ok: true, status: 200, json: async () => ({ adresser: [] }) })) as unknown as typeof fetch;
        const deps = { sleep: async () => {}, fetchImpl: fetchNothing };
        await geoWorker.experiencesGeocodeTick(50, deps);
        const b1 = expRow(expB);
        const e1 = expRow(expE);
        assertTrue(b1.geo_precision !== "address" && b1.loc_lat !== 60.6388, "x-8: Step B copies no hidden provider point onto the experience");
        assertEq([e1.geo_precision, e1.loc_lat], ["kommune", 60.628], "x-9: Step E does not upgrade to the hidden provider point");
        const discover = await req("GET", "/api/opplevelser/discover?kommune=Voss&limit=50");
        assertTrue(discover.status === 200 && noGeo(discover.body), "x-10: REST experience discover carries no hidden provider point");

        const conf = svc.confirmGardssalgVisitAddress("enk-opplev", "owner");
        assertTrue(conf.ok, "x-11: the owner confirms the visiting address");
        const expC = mkExp("Gardsbesøk med smaking");
        const pageC = await req("GET", `/opplevelse/${expRow(expC).slug}`);
        assertTrue(pageC.body.includes(HID_LAT) && pageC.body.includes(HID_LON), "x-12: after confirming, the /opplevelse page falls back to the provider point");
        const tilbyder2 = await req("GET", "/tilbyder/enk-opplev");
        assertTrue(tilbyder2.body.includes("Opplevvegen 8"), "x-13: after confirming, /tilbyder shows the street");
        await geoWorker.experiencesGeocodeTick(50, deps);
        const b2 = expRow(expB);
        const e2 = expRow(expE);
        assertEq([b2.geo_precision, b2.loc_lat, e2.geo_precision, e2.loc_lat], ["address", 60.6388, "address", 60.6388],
          "x-14: after confirming, the worker propagates the provider point (Steps B/E)");
        assertTrue(store.searchGardssalgProviders({ lat: 60.63, lng: 6.42 }, 50).some((r) => r.id === "enk-opplev"), "x-15: after confirming, the near-me search finds it");

        // M15: the owner's CS change request (cs-owner-request) confirms the address too.
        const rfb = initMod.getDb();
        const nowIso = new Date().toISOString();
        rfb.prepare(
          `INSERT INTO cs_change_requests (id, vertical, target_id, requester_email, kind, changes, authority, status, created_by, created_at, updated_at)
           VALUES ('cr-enk-cs', 'experiences', 'enk-cs', 'eier@kunde.no', 'profile_update', ?, 'registered_email', 'executing', 'test', ?, ?)`,
        ).run(JSON.stringify({ address: "Nyvegen 1, 5700 Voss" }), nowIso, nowIso);
        assertEq(confirmedAt("enk-cs"), null, "x-16: enk-cs starts unconfirmed");
        const w = store.applyGardssalgSetAddressUnit("enk-cs", { street: "Nyvegen 1", postnummer: "5700", poststed: "Voss", lat: 60.6295, lon: 6.4195 }, "cs-test",
          { ownerRequest: { changeRequestId: "cr-enk-cs" } });
        assertTrue(w.ok, `x-17: the CS owner-request address write succeeds (${JSON.stringify(w)})`);
        assertTrue(!!confirmedAt("enk-cs"), "x-18: the CS owner-request write sets visit_address_confirmed_at");
        assertEq(store.listGardssalgProviders(100).find((p) => p.id === "enk-cs")?.adresse, "Nyvegen 1", "x-19: … and the new address is public");
      }

      // ══ (e) flag off ══════════════════════════════════════════════════════
      {
        const before = [confirmedAt("enk-sideri"), confirmedAt("enk-draft")];
        const p = await req("POST", portalConfirm("enk-sideri"), { headers: { ...FORM, ...owner("tok-enk"), Origin: "null" }, body: "" });
        const d = await req("POST", DRAFT_CONFIRM, { headers: { ...FORM, Origin: "null" }, body: "" });
        assertEq([p.status, d.status], [404, 404], "e-1: flag off → the portal and draft confirm POSTs answer 404");
        const pg = await req("GET", portal("enk-sideri"), { headers: owner("tok-enk") });
        assertTrue(pg.status === 200 && !pg.body.includes('data-visit-address'), "e-2: flag off → no «Besøksadresse» card on the portal");
        assertEq([confirmedAt("enk-sideri"), confirmedAt("enk-draft")], before, "e-3: flag off → nothing written");
        assertEq(store.listGardssalgProviderMapPoints().some((m) => m.slug === "enk-sideri"), false, "e-4: the rule applies with the flag off too");
      }

      process.env.GARDSSALG_SELF_REGISTER_ENABLED = "true";

      // ══ (b) the owner portal ═════════════════════════════════════════════
      {
        const pg = await req("GET", portal("enk-sideri"), { headers: owner("tok-enk") });
        assertTrue(pg.body.includes('data-visit-address="hidden"') && pg.body.includes("Heimvegen 3, 5701 Voss")
          && pg.body.includes("Dette er besøksadressen vår") && pg.body.includes("hjemmeadresse"),
          "b-1: the portal card: Norwegian text, the Brreg address and the «Dette er besøksadressen vår» form");
        assertTrue(/<form method="post" action="\/kategori\/gardssalg\/eier\/enk-sideri\/besoksadresse">/.test(pg.body), "b-2: the form is POST");
        const asPg = await req("GET", portal("enk-flytt"), { headers: owner("tok-flytt") });
        assertTrue(asPg.body.includes('data-visit-address="hidden"'), "b-3: (the other hidden ENK has its card too)");
        const g = await req("GET", portalConfirm("enk-sideri"), { headers: owner("tok-enk") });
        assertTrue(g.status === 404 && confirmedAt("enk-sideri") === null, "b-4: GET on the confirm route changes nothing (404)");
        const noSess = await req("POST", portalConfirm("enk-sideri"), { headers: { ...FORM, Origin: "null" }, body: "" });
        assertTrue(noSess.status === 303 && String(noSess.headers.location) === "/kategori/gardssalg/eier/enk-sideri", "b-5: no session → 303 to the login page");
        const other = await req("POST", portalConfirm("enk-sideri"), { headers: { ...FORM, ...owner("tok-flytt"), Origin: "null" }, body: "" });
        assertEq(other.status, 403, "b-6: another producer's session → 403");
        const cross = await req("POST", portalConfirm("enk-sideri"), { headers: { ...FORM, ...owner("tok-enk"), "Sec-Fetch-Site": "cross-site" }, body: "" });
        const foreign = await req("POST", portalConfirm("enk-sideri"), { headers: { ...FORM, ...owner("tok-enk"), Origin: "https://evil.example" }, body: "" });
        assertEq([cross.status, foreign.status], [403, 403], "b-7: cross-site POST (Sec-Fetch-Site / foreign Origin) → 403");
        assertEq(confirmedAt("enk-sideri"), null, "b-8: refused requests wrote nothing");
        const ok = await req("POST", portalConfirm("enk-sideri"), { headers: { ...FORM, ...owner("tok-enk"), Origin: "null" }, body: "" });
        assertTrue(ok.status === 303 && String(ok.headers.location) === "/kategori/gardssalg/eier/enk-sideri/portal?besoksadresse=bekreftet#besoksadresse",
          "b-9: the owner's POST → 303 back to the card");
        assertTrue(!!confirmedAt("enk-sideri") && !Number.isNaN(Date.parse(String(confirmedAt("enk-sideri")))), "b-10: visit_address_confirmed_at is set");
        assertEq(auditRows("enk-sideri").map((r) => [r.changed_by, r.batch_id]), [["owner", "owner-portal"]], "b-11: one audit row, the owner on the portal");
        const stamp = confirmedAt("enk-sideri");
        const again = await req("POST", portalConfirm("enk-sideri"), { headers: { ...FORM, ...owner("tok-enk"), Origin: "null" }, body: "" });
        assertTrue(again.status === 303 && confirmedAt("enk-sideri") === stamp && auditRows("enk-sideri").length === 1, "b-12: a second confirm keeps the first time, no new audit row");
        const after = await req("GET", `${portal("enk-sideri")}?besoksadresse=bekreftet`, { headers: owner("tok-enk") });
        assertTrue(after.body.includes('data-visit-address="confirmed"') && after.body.includes("Adressen er bekreftet"), "b-13: the card says it is confirmed");
        const plainPg = await req("GET", portal("enk-sideri"), { headers: owner("tok-enk") });
        assertTrue(!plainPg.body.includes("data-visit-address"), "b-14: once confirmed, the card is gone from the portal");

        const s = await surfaces("enk-sideri");
        assertTrue(s.profile.body.includes("Heimvegen 3"), "b-15: the profile page shows the street address");
        assertTrue(s.ld?.address?.streetAddress === "Heimvegen 3" && s.ld?.geo?.latitude === 60.6311 && s.ld?.geo?.longitude === 6.4211, "b-16: JSON-LD has streetAddress and geo");
        assertTrue(s.catalog.body.includes("60.6311"), "b-17: the category map has the pin");
        assertEq([s.card?.adresse, s.card?.lat, s.card?.lon], ["Heimvegen 3", 60.6311, 6.4211], "b-18: the card row has address and point");
        assertTrue(!!s.mapPoint && !!s.restNearRow, "b-19: map pin and REST near-me are back");
        assertEq([s.restRow?.lat, s.mcpRow?.lat, s.a2aRow?.lat], [60.6311, 60.6311, 60.6311], "b-20: REST, MCP and A2A give the coordinates");
        assertTrue(!!s.corridorRow, "b-21: the route corridor has the row");
        assertEq(s.sted, "Heimvegen 3, 5701 Voss", "b-22: the receipt has the full address");
      }

      // ══ The draft page ════════════════════════════════════════════════════
      let draftCookie = "";
      {
        const noSess = await req("POST", DRAFT_CONFIRM, { headers: { ...FORM, Origin: "null" }, body: "" });
        assertEq(noSess.status, 401, "dr-1: no draft session → 401");
        db.prepare("UPDATE gardssalg_self_registrations SET email_code_hash = NULL WHERE id = 'r-draft'").run();
        const issued = svc.issueSelfRegisterConfirmToken("r-draft");
        const c = svc.confirmSelfRegisterEmail(issued!.token);
        assertTrue(c.ok, "dr-2: the draft session is issued");
        draftCookie = `oa_selfreg_draft=${c.ok ? c.sessionToken : ""}`;
        const pg = await req("GET", "/for-tilbydere/registrer/utkast", { headers: { Cookie: draftCookie } });
        assertTrue(pg.status === 200 && pg.body.includes('data-visit-address="hidden"') && pg.body.includes("Utkastvegen 2, 5706 Voss")
          && pg.body.includes(`<form method="post" action="${DRAFT_CONFIRM}">`) && pg.body.includes("Dette er besøksadressen vår")
          && pg.body.includes("enkeltpersonforetak"),
          "dr-3: the draft page shows the text, the Brreg address and the POST form");
        const g = await req("GET", DRAFT_CONFIRM, { headers: { Cookie: draftCookie } });
        assertTrue(g.status === 404 && confirmedAt("enk-draft") === null, "dr-4: GET on the draft confirm path changes nothing");
        const cross = await req("POST", DRAFT_CONFIRM, { headers: { ...FORM, Cookie: draftCookie, Origin: "https://evil.example" }, body: "" });
        assertTrue(cross.status === 403 && confirmedAt("enk-draft") === null, "dr-5: a foreign Origin → 403, nothing written");
        const ownerTok = await req("POST", DRAFT_CONFIRM, { headers: { ...FORM, Cookie: "oa_selfreg_draft=tok-enk", Origin: "null" }, body: "" });
        assertEq(ownerTok.status, 401, "dr-6: an ordinary owner token is no draft session");
      }

      // ══ S5.4 the admin queue (before the draft is confirmed) ══════════════
      {
        const q = svc.listSelfRegisterReviewQueue();
        const byId = Object.fromEntries(q.entries.map((e) => [e.registration_id, e.address_hidden]));
        assertEq(byId, { "r-brreg": false, "r-draft": true }, "q-1: address_hidden true for the unconfirmed ENK, false without a provider row");
        process.env.ADMIN_KEY = "enk-test-admin-key";
        const http = await req("GET", "/api/opplevelser/admin/gardssalg-self-registered-review-queue", { headers: { "X-Admin-Key": String(process.env.ADMIN_KEY) } });
        const e = (http.json?.entries || []).find((x: any) => x.registration_id === "r-draft");
        assertEq(e?.address_hidden, true, "q-2: the HTTP queue entry carries address_hidden");
      }
      {
        const ok = await req("POST", DRAFT_CONFIRM, { headers: { ...FORM, Cookie: draftCookie, Origin: "null" }, body: "" });
        assertTrue(ok.status === 303 && String(ok.headers.location) === "/for-tilbydere/registrer/utkast?status=address_confirmed#besoksadresse", "dr-7: the draft POST → 303 back");
        assertTrue(!!confirmedAt("enk-draft"), "dr-8: visit_address_confirmed_at is set from the draft page");
        assertEq(auditRows("enk-draft").map((r) => [r.changed_by, r.batch_id]), [["owner", "self-register-draft"]], "dr-9: one audit row from the draft");
        const pg = await req("GET", "/for-tilbydere/registrer/utkast?status=address_confirmed", { headers: { Cookie: draftCookie } });
        assertTrue(pg.body.includes('data-visit-address="confirmed"') && pg.body.includes("Adressen er bekreftet"), "dr-10: the draft page says it is confirmed");
        assertEq(svc.listSelfRegisterReviewQueue().entries.find((x) => x.registration_id === "r-draft")?.address_hidden, false, "q-3: confirmed → address_hidden false");
        // Approval leaves the timestamp alone (here: an unconfirmed row stays unconfirmed).
        db.prepare("UPDATE experience_providers SET visit_address_confirmed_at = NULL WHERE id = 'enk-draft'").run();
        const ap = svc.approveSelfRegistration("enk-draft");
        assertTrue(ap.ok, "q-4: the registration is approved");
        assertEq(confirmedAt("enk-draft"), null, "q-5: approval does not set visit_address_confirmed_at");
        assertEq(store.listGardssalgProviders(100).find((p) => p.id === "enk-draft")?.adresse, null, "q-6: … so the approved profile's address stays hidden");
      }

      // ══ (c) the owner saves a new address ══════════════════════════════════
      {
        process.env.GARDSSALG_OWNER_ADDRESS_EDIT_ENABLED = "1";
        assertEq(confirmedAt("enk-flytt"), null, "c-0: enk-flytt starts unconfirmed");
        const save = await req("POST", "/kategori/gardssalg/eier/enk-flytt/adresse", {
          headers: { ...FORM, ...owner("tok-flytt"), Origin: "null" },
          body: new URLSearchParams({ gate: "Besøksvegen 12", postnummer: "5700", poststed: "Voss" }).toString(),
        });
        assertTrue(save.status === 303 && String(save.headers.location).includes("adresse=lagret"), "c-1: the owner's address save succeeds");
        assertTrue(!!confirmedAt("enk-flytt"), "c-2: visit_address_confirmed_at is set by the owner address writer");
        const s = await surfaces("enk-flytt");
        assertTrue(s.profile.body.includes("Besøksvegen 12") && !s.profile.body.includes("Gamlestova"), "c-3: the profile shows the new address");
        assertEq([s.card?.adresse, s.card?.lat, s.card?.lon], ["Besøksvegen 12", 60.6522, 6.4399], "c-4: the card row has the new address and point");
        assertTrue(!!s.mapPoint && s.restRow?.lat === 60.6522, "c-5: map pin and REST coordinates are the new ones");
        delete process.env.GARDSSALG_OWNER_ADDRESS_EDIT_ENABLED;
      }

      // ══ (d) other profiles unchanged ═══════════════════════════════════════
      for (const [id, street, lat] of [["as-sideri", "Fabrikkvegen 5", 60.6333], ["plain-enk", "Tunvegen 9", 60.6344]] as const) {
        const s = await surfaces(id);
        assertTrue(s.profile.body.includes(street) && s.ld?.address?.streetAddress === street && s.ld?.geo?.latitude === lat, `d-1 ${id}: profile page + JSON-LD as before`);
        assertTrue(s.card?.adresse === street && s.card?.lat === lat && !!s.mapPoint, `d-2 ${id}: card row and map pin as before`);
        assertTrue(s.restRow?.lat === lat && !!s.restNearRow && s.mcpRow?.lat === lat && s.a2aRow?.lat === lat && !!s.corridorRow, `d-3 ${id}: REST, near-me, MCP, A2A, corridor as before`);
        assertTrue(s.sted.startsWith(street), `d-4 ${id}: the receipt as before`);
        const pg = await req("POST", portalConfirm(id), { headers: { ...FORM, Origin: "null" }, body: "" });
        assertTrue(pg.status !== 200 && confirmedAt(id) === null, `d-5 ${id}: nothing to confirm, nothing written`);
        assertEq(svc.confirmGardssalgVisitAddress(id, "owner"), { ok: false, error: "not_applicable" }, `d-6 ${id}: the service refuses a non-self-registered-ENK row`);
      }

      // ══ S5.5 the registry text ═════════════════════════════════════════════
      {
        const reg = require("../owner-features/registry") as typeof import("../owner-features/registry");
        const e = reg.GARDSSALG_OWNER_FEATURE_REGISTRY.find((x) => x.key === "contact.address_edit") as any;
        const no = JSON.stringify(e?.description);
        assertTrue(no.includes("enkeltpersonforetak") && no.includes("besøksadressen") && no.includes("sole proprietorship") && no.includes("visiting address"),
          "reg-1: contact.address_edit says (NO and EN) a self-registered sole proprietorship's address shows only once confirmed");
      }
    } catch (err: any) {
      failed++;
      failures.push("unexpected error: " + String(err?.stack || err));
    } finally {
      try { addrMod?.__setOwnerAddressGeocoderForTesting(null); } catch { /* ignore */ }
      if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
      try {
        const { generalLimiter } = require("../middleware/security") as typeof import("../middleware/security");
        (generalLimiter as any).resetKey(TEST_CLIENT_IP);
      } catch { /* ignore */ }
      if (initMod) initMod.__setDbForTesting(prevRfbDb);
      try {
        const dbFactory = require("../database/db-factory") as typeof import("../database/db-factory");
        dbFactory.__resetDbFactoryForTesting();
      } catch { /* ignore */ }
      restoreModuleCache();
      for (const k of ENV_KEYS) {
        if (prevEnv[k] === undefined) delete process.env[k];
        else process.env[k] = prevEnv[k];
      }
    }
    return { passed, failed, failures };
  })();
}

if (require.main === module) {
  runGardssalgEnkAddressTests({ log: true }).then((r) => {
    console.log(`\ngardssalg-enk-address: ${r.passed} passed, ${r.failed} failed`);
    for (const f of r.failures) console.log(f);
    process.exit(r.failed ? 1 : 0);
  });
}
