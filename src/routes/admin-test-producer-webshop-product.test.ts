/**
 * admin-test-producer-webshop-product.test.ts — A2A dev-request
 * 2026-11-21-rfb-kjop-i-nettbutikken-for-produsenter-med-egen-butikk (AK5):
 * POST /admin/test-producer mode "webshop_product" gives the hidden test
 * producer ONE owner-approved import product whose link is on the fixture's
 * own website, so «Send kunden til nettbutikken min» (orders.webshop) can be
 * switched on for it. The link rule itself is not touched.
 *
 *   guard       no fixture → 409 no_test_fixture; a real producer id → 409
 *               not_a_test_fixture; nothing written either way.
 *   validation  website with arm → 400; malformed website → 400; owner_email
 *               with webshop_product → 400; unknown mode → 400.
 *   dry-run     lists the product fields, writes nothing.
 *   apply       the row passes webshopProductLink / hasWebshopLinks; one audit
 *               row per change; a second apply changes nothing (idempotent,
 *               owner_confirmed_at kept).
 *   rollback    a row the link rule refuses (alcohol classifier stubbed) → 409
 *               fixture_guard_refused; no product, no audit row, the website
 *               as before.
 *   website     no stored website → 409 no_website; with { website } the
 *               fixture's website is set and the link is on that origin.
 *   switch      before: orders.webshop → blocked; after (orders.enabled off):
 *               orders.webshop on → ok and webshopLinkActiveFor() is true.
 *
 * Real router on the production schema in an in-memory DB (same harness as
 * admin-test-producer-owner-login.test.ts). Standalone:
 *   npx tsx src/routes/admin-test-producer-webshop-product.test.ts
 */

import Database from "better-sqlite3";

export interface TestSummary {
  passed: number;
  failed: number;
  failures: string[];
}

interface HandlerResult {
  status: number;
  body: any;
}

const ALLOW_ENV = "OWNER_FEATURES_ALLOWED_SUBJECTS";
const FLAG_ENV = "RFB_WEBSHOP_LINK_ENABLED";
const REAL_ID = "ak5-real-producer";
const FIX_ID = "ak5-fixture";
const FIX_SITE = "https://ak5-fixture.example.no";

function seedAgent(db: Database.Database, o: { id: string; origin: string; hidden: number; website: string | null }): void {
  db.prepare(
    `INSERT INTO agents
       (id, name, description, provider, contact_email, url, role, api_key, lat, lng, city,
        categories, tags, trust_score, is_active, is_verified, origin, vertical_id, catalog_hidden, claimed_at)
     VALUES (?, ?, 'Testprodusent for AK5.', 'test', ?, ?, 'producer', ?, 59.9139, 10.7522, 'Oslo', '["vegetables"]', '[]', 0.7, 1, 1, ?, 'rfb', ?, '2026-01-02T00:00:00.000Z')`,
  ).run(o.id, `Gard ${o.id}`, `eier@${o.id}.example.no`, `https://${o.id}.example.no`, `key-${o.id}`, o.origin, o.hidden);
  db.prepare(
    `INSERT INTO agent_knowledge (agent_id, email, about, website, verification_status, verified_second_line)
     VALUES (?, ?, 'Liten familiegård.', ?, 'verified', 0)`,
  ).run(o.id, `eier@${o.id}.example.no`, o.website);
}

export async function runAdminTestProducerWebshopProductTests(opts: { log?: boolean } = {}): Promise<TestSummary> {
  const log = opts.log ?? false;
  let passed = 0;
  let failed = 0;
  const failures: string[] = [];

  function assertEq(actual: unknown, expected: unknown, label: string): void {
    if (JSON.stringify(actual) === JSON.stringify(expected)) {
      passed++;
      if (log) console.info(`  ok ${label}`);
    } else {
      failed++;
      const msg = `✗ ${label}\n    expected: ${JSON.stringify(expected)}\n    actual:   ${JSON.stringify(actual)}`;
      failures.push(msg);
      if (log) console.info("  " + msg);
    }
  }
  function assertTrue(cond: boolean, label: string): void {
    assertEq(!!cond, true, label);
  }

  function findRouteHandler(router: any, path: string, method: "get" | "post"): Function {
    const layer = (router.stack as any[]).find((l: any) => l.route && l.route.path === path && l.route.methods?.[method]);
    if (!layer) throw new Error(`route not found: ${method.toUpperCase()} ${path}`);
    return layer.route.stack[layer.route.stack.length - 1].handle;
  }
  function makeReq(o: { body?: any; headers?: Record<string, string> }): any {
    const headers: Record<string, string> = { host: "rettfrabonden.com", ...(o.headers || {}) };
    return {
      method: "POST", url: "/", path: "/", originalUrl: "/",
      params: {}, body: o.body, query: {}, headers, cookies: {},
      ip: "127.0.0.1", lang: "no", protocol: "https", hostname: "rettfrabonden.com",
      get(name: string) { return headers[name.toLowerCase()]; },
    };
  }
  function invoke(handler: Function, req: any): Promise<HandlerResult> {
    return new Promise((resolve) => {
      let status = 200;
      let settled = false;
      const settle = (body: any) => { if (!settled) { settled = true; resolve({ status, body }); } };
      const res: any = {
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

  const initMod = require("../database/init") as typeof import("../database/init");
  const prevDb = initMod.__peekDbForTesting();
  const prevEnv: Record<string, string | undefined> = {};
  for (const k of [ALLOW_ENV, FLAG_ENV, "ADMIN_KEY"]) prevEnv[k] = process.env[k];
  const setEnv = (name: string, v: string | null) => { if (v === null) delete process.env[name]; else process.env[name] = v; };

  const ambientKey = process.env.ADMIN_KEY || process.env.ANALYTICS_ADMIN_KEY || "";
  if (!ambientKey) process.env.ADMIN_KEY = "ak5-webshop-product-standalone-key";
  const adminKey = () => process.env.ADMIN_KEY || process.env.ANALYTICS_ADMIN_KEY || "";

  const db = new Database(":memory:");
  db.pragma("journal_mode = DELETE");
  db.pragma("foreign_keys = ON");

  const prevLog = console.log;
  if (!log) console.log = () => { /* silence route chatter */ };

  let tpMod: typeof import("./admin-test-producer") | null = null;
  try {
    initMod.__setDbForTesting(db as any);
    initMod.__initSchemaForTesting(db as any);
    try { delete require.cache[require.resolve("./admin-test-producer")]; } catch { /* not loaded yet */ }
    tpMod = require("./admin-test-producer") as typeof import("./admin-test-producer");
    tpMod.__setTestProducerDbForTesting(db as any);
    const linkMod = require("../services/webshop-link") as typeof import("../services/webshop-link");
    const resolveMod = require("../owner-features/resolve") as typeof import("../owner-features/resolve");

    const tp = findRouteHandler(tpMod.default, "/", "post");
    const postTp = (body: any) => invoke(tp, makeReq({ body, headers: { "x-admin-key": adminKey() } }));
    const NAME = tpMod.TEST_FIXTURE_WEBSHOP_PRODUCT_NAME;
    const PATH = tpMod.TEST_FIXTURE_WEBSHOP_PRODUCT_PATH;
    const fields = (r: HandlerResult) => ((r.body?.changes ?? []) as Array<{ field: string }>).map((c) => c.field);
    const productCount = (id?: string) =>
      (id
        ? (db.prepare(`SELECT COUNT(*) AS n FROM products WHERE agent_id = ?`).get(id) as any)
        : (db.prepare(`SELECT COUNT(*) AS n FROM products`).get() as any)).n as number;
    const auditCount = () => (db.prepare(`SELECT COUNT(*) AS n FROM agent_knowledge_audit`).get() as any).n as number;
    const product = (id: string) =>
      db.prepare(`SELECT id, source, source_url, owner_confirmed_at, availability, price_nok FROM products WHERE agent_id = ? AND name = ?`).get(id, NAME) as any;
    const website = (id: string) => (db.prepare(`SELECT website FROM agent_knowledge WHERE agent_id = ?`).get(id) as any)?.website ?? null;

    // ── guard: no fixture at all ──
    seedAgent(db, { id: REAL_ID, origin: "organic", hidden: 0, website: "https://ak5-real.example.no" });
    const noFix = await postTp({ mode: "webshop_product", apply: true });
    assertEq(noFix.status, 409, "no fixture → 409");
    assertEq(noFix.body?.error, "no_test_fixture", "no fixture → no_test_fixture");
    assertEq(productCount(), 0, "no fixture → no product written");

    // ── guard: a real producer id ──
    const real = await postTp({ mode: "webshop_product", agent_id: REAL_ID, apply: true });
    assertEq(real.status, 409, "real producer → 409");
    assertEq(real.body?.error, "not_a_test_fixture", "real producer → not_a_test_fixture");
    assertEq(productCount(REAL_ID), 0, "real producer → no product written");
    assertEq(website(REAL_ID), "https://ak5-real.example.no", "real producer → website unchanged");

    seedAgent(db, { id: FIX_ID, origin: "test_fixture", hidden: 1, website: FIX_SITE });

    // ── validation ──
    assertEq((await postTp({ mode: "arm", email: "ordre@fixture-inbox.example.no", website: FIX_SITE })).status, 400, "website with arm → 400");
    assertEq((await postTp({ mode: "retire", website: FIX_SITE })).status, 400, "website with retire → 400");
    assertEq((await postTp({ mode: "webshop_product", website: "ftp://x.example.no", apply: true })).status, 400, "ftp website → 400");
    assertEq((await postTp({ mode: "webshop_product", website: "https://user:pw@x.example.no", apply: true })).status, 400, "website with credentials → 400");
    assertEq((await postTp({ mode: "webshop_product", website: 7, apply: true })).status, 400, "non-string website → 400");
    assertEq((await postTp({ mode: "webshop_product", website: "http://127.0.0.1", apply: true })).status, 400, "IP literal website → 400");
    assertEq((await postTp({ mode: "webshop_product", website: "https://intern", apply: true })).status, 400, "host without a dot → 400");
    const guardFirst = await postTp({ mode: "arm", agent_id: REAL_ID, email: "ordre@fixture-inbox.example.no", website: FIX_SITE });
    assertEq(guardFirst.status, 409, "arm on a real producer with website → the fixture guard answers first");
    assertEq((await postTp({ mode: "webshop_product", owner_email: "eier@x.example.no", apply: true })).status, 400, "owner_email with webshop_product → 400");
    assertEq((await postTp({ mode: "nope" })).status, 400, "unknown mode → 400");
    assertEq(productCount(), 0, "validation → nothing written");
    assertEq(auditCount(), 0, "validation → no audit row");

    // ── dry-run (the default) ──
    const dry = await postTp({ mode: "webshop_product" });
    assertEq(dry.status, 200, "dry-run → 200");
    assertEq(dry.body?.dry_run, true, "dry-run flagged");
    assertEq(dry.body?.agent_id, FIX_ID, "dry-run names the fixture");
    assertEq(
      fields(dry),
      [`product_source:${NAME}`, `product_source_url:${NAME}`, `product_owner_confirmed_at:${NAME}`, `product_availability:${NAME}`],
      "dry-run lists the product fields",
    );
    assertEq(productCount(), 0, "dry-run writes no product");
    assertEq(auditCount(), 0, "dry-run writes no audit row");

    // ── the switch before: no linked product → blocked ──
    setEnv(FLAG_ENV, "1");
    setEnv(ALLOW_ENV, `rfb:${FIX_ID}`);
    const actor = { actor: "admin" as const, detail: "ak5-test" };
    assertEq(linkMod.hasWebshopLinks(db, FIX_ID), false, "before: hasWebshopLinks is false");
    resolveMod.setOwnerFeatureValue("rfb", FIX_ID, "orders.enabled", false, actor, { db });
    const before = resolveMod.setOwnerFeatureValue("rfb", FIX_ID, "orders.webshop", true, actor, { db });
    assertEq(before.kind, "blocked", "before: orders.webshop on is blocked");

    // ── rollback: the link rule refuses the row → nothing is committed ──
    linkMod.__setWebshopAlcoholClassifierForTesting((() => ({ kind: "alcohol" })) as any);
    try {
      const refused = await postTp({ mode: "webshop_product", website: "https://annen-butikk.example.no", apply: true });
      assertEq(refused.status, 409, "link rule refuses → 409");
      assertEq(refused.body?.error, "fixture_guard_refused", "link rule refuses → fixture_guard_refused");
      assertEq(productCount(), 0, "link rule refuses → no product");
      assertEq(auditCount(), 0, "link rule refuses → no audit row");
      assertEq(website(FIX_ID), FIX_SITE, "link rule refuses → website as before");
    } finally {
      linkMod.__setWebshopAlcoholClassifierForTesting(null);
    }

    // ── apply ──
    const ap = await postTp({ mode: "webshop_product", apply: true });
    assertEq(ap.status, 200, "apply → 200");
    assertEq(ap.body?.dry_run, false, "apply flagged");
    const row = product(FIX_ID);
    assertTrue(!!row, "apply writes the product");
    assertEq(row?.source, "owner_import", "source owner_import");
    assertEq(row?.source_url, `${FIX_SITE}${PATH}`, "source_url on the fixture's own website");
    assertTrue(!!row?.owner_confirmed_at, "owner_confirmed_at set");
    assertEq(row?.availability, "in_stock", "in_stock");
    assertEq(row?.price_nok, 49, "price 49");
    assertEq(ap.body?.webshop?.product_id, row?.id, "response carries the product id");
    assertEq(ap.body?.webshop?.source_url, `${FIX_SITE}${PATH}`, "response carries the link");
    assertEq(ap.body?.webshop?.has_webshop_links, true, "response: has_webshop_links");
    assertEq(ap.body?.audit_rows, 4, "four audit rows");
    assertEq(auditCount(), 4, "four audit rows stored");
    assertEq(productCount(REAL_ID), 0, "real producer still has no product");
    assertTrue(!!linkMod.webshopProductLink(db, FIX_ID, row.id), "the row passes the link rule");
    assertEq(linkMod.hasWebshopLinks(db, FIX_ID), true, "after: hasWebshopLinks is true");

    // ── idempotent ──
    const again = await postTp({ mode: "webshop_product", apply: true });
    assertEq(again.status, 200, "second apply → 200");
    assertEq(again.body?.changes, [], "second apply changes nothing");
    assertEq(product(FIX_ID)?.owner_confirmed_at, row.owner_confirmed_at, "owner_confirmed_at kept");
    assertEq(productCount(FIX_ID), 1, "still one product");
    assertEq(auditCount(), 4, "no new audit row");

    // ── the switch after ──
    const after = resolveMod.setOwnerFeatureValue("rfb", FIX_ID, "orders.webshop", true, actor, { db });
    assertEq(after.kind, "ok", "after: orders.webshop on is accepted");
    assertEq(linkMod.webshopLinkActiveFor(FIX_ID, { db }), true, "after: webshopLinkActiveFor is true");
    assertEq(linkMod.webshopLinkActiveFor(REAL_ID, { db }), false, "real producer: not active");

    // ── website: none stored → 409; { website } sets it ──
    db.prepare(`UPDATE agent_knowledge SET website = NULL WHERE agent_id = ?`).run(FIX_ID);
    const noSite = await postTp({ mode: "webshop_product", apply: true });
    assertEq(noSite.status, 409, "no website → 409");
    assertEq(noSite.body?.error, "no_website", "no website → no_website");
    const withSite = await postTp({ mode: "webshop_product", website: "https://Ny-Butikk.example.no/butikk/", apply: true });
    assertEq(withSite.status, 200, "with website → 200");
    assertEq(website(FIX_ID), "https://ny-butikk.example.no", "website stored as origin");
    assertEq(product(FIX_ID)?.source_url, `https://ny-butikk.example.no${PATH}`, "link moved to the new origin");
    assertEq(fields(withSite), ["agent_knowledge.website", `product_source_url:${NAME}`], "website + link in the changes");
    assertEq(linkMod.hasWebshopLinks(db, FIX_ID), true, "still linked after the website change");
  } catch (err: any) {
    failed++;
    failures.push("unexpected error: " + String(err?.stack || err));
  } finally {
    console.log = prevLog;
    if (tpMod) tpMod.__setTestProducerDbForTesting(null);
    for (const [k, v] of Object.entries(prevEnv)) setEnv(k, v === undefined ? null : v);
    if (prevDb) initMod.__setDbForTesting(prevDb);
    try { db.close(); } catch { /* ignore */ }
  }

  return { passed, failed, failures };
}

if (require.main === module) {
  runAdminTestProducerWebshopProductTests({ log: true }).then((r) => {
    console.info(`\nadmin-test-producer-webshop-product: ${r.passed} passed, ${r.failed} failed`);
    for (const f of r.failures) console.info(f);
    process.exit(r.failed ? 1 : 0);
  });
}
