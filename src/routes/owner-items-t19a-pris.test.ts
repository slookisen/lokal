/**
 * owner-items-t19a-pris.test.ts — dev-request 2026-10-30-rfb-eierportal-
 * testrunde-1, slice T19a: the owner changes one product's price and unit in
 * «Varer», or adds a missing price (OWNER_ITEMS_EDIT_ENABLED).
 *
 *   T19a-1  flag off: card byte-identical, route 404, nothing written.
 *   T19a-2  the price is in both stores and stays after the catalog sync
 *           (scraped and owner list) and the weekly website update.
 *   T19a-3  the stock columns never change; an unpriced row can be confirmed
 *           once it has a price.
 *   T19a-4  invalid price, another producer's product, another login than the
 *           claimant's and a cross-site request change nothing.
 *   T19a-5  a catalog-only product: agent_knowledge is not touched.
 *   T19a-6  sent orders keep their price.
 *   ui-*    the form: closed, labels, unique ids, escaping, tilbake=varer.
 *
 * Real routers + services on the production schema in an in-memory DB.
 * Standalone: npx tsx src/routes/owner-items-t19a-pris.test.ts
 * Wired into `npm test` by tests/test.ts.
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

const SAVED_ENV = [
  "OWNER_ITEMS_EDIT_ENABLED", "OWNER_ORDERABILITY_PORTAL_ENABLED", "OWNER_FEATURES_ALLOWED_SUBJECTS", "OWNER_DASHBOARD_ENABLED",
  "STOCK_SOFT_EXPIRY_ENABLED", "OWNER_VERIFIED_OWNER_GATE_ENABLED", "OWNER_UNIFIED_SESSION_ENABLED", "OWNER_FEATURES_ENFORCE",
  "SUPPLY_GRAPH_STALE_DAYS", "SUPPLY_GRAPH_HARD_STALE_DAYS", "PRODUCT_IMPORT_ENABLED", "PRODUCT_AUTO_SYNC_ENABLED", "OWNER_LOCK_ENFORCE_WRITES",
];

const TP = "t19a-test-producer"; // allowlisted, eligible, orders on
const OTHER = "t19a-other";      // another producer
const DAY = 86_400_000;

function sqlTs(d: Date): string {
  return d.toISOString().slice(0, 19).replace("T", " ");
}

export async function runOwnerItemsT19aTests(opts: { log?: boolean } = {}): Promise<TestSummary> {
  const log = opts.log ?? false;
  let passed = 0;
  let failed = 0;
  const failures: string[] = [];
  function assertEq(actual: unknown, expected: unknown, label: string): void {
    if (JSON.stringify(actual) === JSON.stringify(expected)) { passed++; if (log) console.info(`  ok ${label}`); }
    else {
      failed++;
      const msg = `✗ ${label}\n    expected: ${JSON.stringify(expected)}\n    actual:   ${JSON.stringify(actual)}`;
      failures.push(msg);
      if (log) console.info("  " + msg);
    }
  }
  function assertTrue(cond: boolean, label: string): void {
    if (cond) { passed++; if (log) console.info(`  ok ${label}`); }
    else { failed++; failures.push(`✗ ${label}`); if (log) console.info(`  ✗ ${label}`); }
  }

  const initMod = require("../database/init") as typeof import("../database/init");
  const prevDb = initMod.__peekDbForTesting();
  const prevEnv: Record<string, string | undefined> = {};
  for (const k of SAVED_ENV) prevEnv[k] = process.env[k];
  const setEnv = (name: string, v: string | null) => { if (v === null) delete process.env[name]; else process.env[name] = v; };

  function findRouteHandler(router: any, path: string, method: "get" | "post"): Function {
    const layer = (router.stack as any[]).find((l: any) => l.route && l.route.path === path && l.route.methods?.[method]);
    if (!layer) throw new Error(`route not found: ${method.toUpperCase()} ${path}`);
    return layer.route.stack[layer.route.stack.length - 1].handle;
  }
  function makeReq(o: { params?: Record<string, string>; body?: any; query?: Record<string, string>; token?: string; headers?: Record<string, string> }): any {
    const headers: Record<string, string> = { host: "rettfrabonden.com", ...(o.headers || {}) };
    if (o.token) headers.authorization = `Bearer ${o.token}`;
    return {
      method: "POST", url: "/", path: "/", originalUrl: "/",
      params: o.params || {}, body: o.body, query: o.query || {}, headers, cookies: {},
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
        redirect(c: number, loc: string) { status = c; settle({ __redirect: loc }); return res; },
        end() { settle(undefined); return res; },
        header() { return res; }, set() { return res; }, type() { return res; }, cookie() { return res; }, clearCookie() { return res; },
        setHeader() { return res; },
      };
      try {
        const p = handler(req, res, (err?: any) => settle({ __next: true, err: err ? String(err) : undefined }));
        if (p && typeof p.catch === "function") p.catch((err: any) => settle({ __error: String(err) }));
      } catch (err) {
        settle({ __error: String(err) });
      }
    });
  }

  const db = new Database(":memory:");
  db.pragma("journal_mode = DELETE");
  db.pragma("foreign_keys = ON");
  const prevLog = console.log;
  if (!log) console.log = () => { /* silence route chatter */ };

  try {
    initMod.__setDbForTesting(db as any);
    initMod.__initSchemaForTesting(db as any);
    for (const k of SAVED_ENV) delete process.env[k];
    for (const m of ["./owner-portal", "./owner-items-card", "../services/owner-items-view", "../services/owner-orderability", "../services/owner-item-price"]) {
      try { delete require.cache[require.resolve(m)]; } catch { /* not loaded yet */ }
    }
    const cart = require("../services/cart-service") as typeof import("../services/cart-service");
    const price = require("../services/owner-item-price") as typeof import("../services/owner-item-price");
    const view = require("../services/owner-items-view") as typeof import("../services/owner-items-view");
    const card = require("./owner-items-card") as typeof import("./owner-items-card");
    const portalMod = require("./owner-portal") as typeof import("./owner-portal");
    const sync = require("../services/product-catalog-sync") as typeof import("../services/product-catalog-sync");
    const auto = require("../services/product-import/auto-sync") as typeof import("../services/product-import/auto-sync");
    const robots = require("../services/product-import/robots") as typeof import("../services/product-import/robots");
    const { knowledgeService } = require("../services/knowledge-service") as typeof import("../services/knowledge-service");
    const X = view.OWNER_ITEMS_INVENTED_TEXT_NB;

    // ─── Fixture ──────────────────────────────────────────────────────────
    const now = new Date();
    const ago = (d: number) => sqlTs(new Date(now.getTime() - d * DAY));
    const LIST = [
      { name: "Gulrøtter", category: "vegetables", seasonal: false, price: "kr 30/stk", priceUnit: "kr", source: "owner_import", sourceUrl: "https://x.example.no/g", fetchedAt: "2026-10-01T10:00:00.000Z", confirmedAt: "2026-10-01T10:00:00.000Z", variants: ["Små", "Store"] },
      { name: "Lammelår – kr 275/kg", category: "meat", seasonal: false },
      { name: "Svinekam – kr 150/kg", category: "meat", seasonal: false },
      { name: "Rødbeter", category: "vegetables", seasonal: true, months: [9], price: 25 },
      { name: "Honning", category: "honey", seasonal: false, price: "kr 120", priceUnit: "kr", source: "owner_manual", confirmedAt: "2026-10-01T10:00:00.000Z" },
    ];
    for (const id of [TP, OTHER]) {
      db.prepare(
        `INSERT INTO agents
           (id, name, description, provider, contact_email, url, role, api_key, lat, lng, city,
            categories, tags, trust_score, is_active, is_verified, origin, vertical_id, catalog_hidden, claimed_at,
            order_notifications_opt_in)
         VALUES (?, ?, 'Testprodusent T19a.', 'test', ?, ?, 'producer', ?, 59.91, 10.75, 'Oslo', '["vegetables"]', '[]', 0.7, 1, 1, 'discovery', 'rfb', 0, '2026-10-01T00:00:00.000Z', 1)`,
      ).run(id, `T19a Gard ${id}`, `post@${id}.example.no`, `https://${id}.example.no`, `key-${id}`);
      db.prepare(
        `INSERT INTO agent_knowledge (agent_id, email, website, about, products, verification_status, verified_second_line)
         VALUES (?, ?, ?, 'Liten gård.', ?, 'verified', 0)`,
      ).run(id, `post@${id}.example.no`, `https://${id}.example.no`, id === TP ? JSON.stringify(LIST) : "[]");
      db.prepare(
        `INSERT INTO agent_claims (id, agent_id, claimant_name, claimant_email, status, verified_at)
         VALUES (?, ?, 'Eier', ?, 'verified', '2026-10-01T00:00:00.000Z')`,
      ).run(`claim-${id}`, id, `post@${id}.example.no`);
    }
    const seedProduct = (agentId: string, pid: string, name: string, p: { price?: number | null; unit?: string; avail?: string; as?: string; updated?: string | null; source?: string; url?: string } = {}) =>
      db.prepare(
        `INSERT INTO products (id, agent_id, name, name_norm, price_nok, unit, availability, availability_source, availability_updated_at, source, source_url, fetched_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(pid, agentId, name, name.toLowerCase(), p.price === undefined ? 30 : p.price, p.unit ?? "stk", p.avail ?? "in_stock",
        p.as ?? "producer_dashboard", p.updated === undefined ? ago(1) : p.updated, p.source ?? "enrichment", p.url ?? null, p.url ? "2026-10-01" : null);
    seedProduct(TP, "p-carrot", "Gulrøtter", { source: "owner_import", url: "https://x.example.no/g" });
    seedProduct(TP, "p-lamb", "Lammelår", { price: 275, unit: "kg", as: "enrichment", updated: null });
    seedProduct(TP, "p-pork", "Svinekam", { price: 150, unit: "kg", as: "enrichment", updated: null });
    seedProduct(TP, "p-beet", "Rødbeter", { price: 25, as: "enrichment", updated: null });
    seedProduct(TP, "p-honey", "Honning", { price: 120 });
    seedProduct(TP, "p-noprice", "Sommerkål", { price: null, updated: ago(3) });
    seedProduct(TP, "p-admin", "Poteter", { as: "admin_producer_confirmed", updated: ago(40), source: "admin" });
    seedProduct(TP, "p-sold", "Purre", { avail: "out_of_stock", updated: ago(5) });
    seedProduct(TP, "p-alcohol", "Eplesider");
    seedProduct(TP, "p-label", "Grønnsaker", { price: null, as: "enrichment", updated: null });
    seedProduct(TP, `p-"<x>`, `Kål <b>"&`, { unit: `"><i>` });
    seedProduct(OTHER, "p-other", "Egg");

    const row = (pid: string) => db.prepare("SELECT * FROM products WHERE id = ?").get(pid) as any;
    const stock = (pid: string) => { const r = row(pid); return [r.availability, r.availability_source, r.availability_updated_at]; };
    const know = (id = TP) => JSON.stringify(db.prepare("SELECT * FROM agent_knowledge WHERE agent_id = ?").get(id));
    const list = (): any[] => JSON.parse((db.prepare("SELECT products FROM agent_knowledge WHERE agent_id = ?").get(TP) as any).products);
    const entry = (name: string) => list().find((p) => p.name === name);
    const snap = () => JSON.stringify([db.prepare("SELECT * FROM products ORDER BY id").all(), know(), know(OTHER),
      db.prepare("SELECT * FROM agent_knowledge_audit ORDER BY id").all()]);

    // ─── Sessions and the routes ──────────────────────────────────────────
    setEnv("OWNER_FEATURES_ALLOWED_SUBJECTS", `rfb:${TP},rfb:${OTHER}`);
    setEnv("OWNER_ORDERABILITY_PORTAL_ENABLED", "1");
    const addToken = (tok: string, agentId: string, email: string) =>
      db.prepare("INSERT INTO magic_links (id, email, token, agent_id, used, created_at, expires_at) VALUES (?, ?, ?, ?, 1, ?, ?)")
        .run(`mlsess_${tok}`, email, tok, agentId, new Date().toISOString(), new Date(Date.now() + DAY).toISOString());
    addToken("tok-tp", TP, `post@${TP}.example.no`);
    addToken("tok-helper", TP, "medhjelper@t19a.example.no");
    addToken("tok-other", OTHER, `post@${OTHER}.example.no`);
    const H = {
      portal: findRouteHandler(portalMod.default, "/eier/:agentId/portal", "get"),
      varer: findRouteHandler(portalMod.default, "/eier/:agentId/varer", "get"),
      pris: findRouteHandler(portalMod.default, "/eier/:agentId/varer/:productId/pris", "post"),
      one: findRouteHandler(portalMod.default, "/eier/:agentId/varer/:productId/bekreft", "post"),
    };
    const ORIGIN = { origin: "https://rettfrabonden.com" };
    const post = (pid: string, body: any, o: { token?: string; headers?: Record<string, string> } = {}) =>
      invoke(H.pris, makeReq({ params: { agentId: TP, productId: pid }, token: "token" in o ? o.token : "tok-tp", headers: o.headers ?? ORIGIN, body }));
    const page = async (h: Function, query: Record<string, string> = {}, token = "tok-tp") =>
      String((await invoke(h, makeReq({ params: { agentId: TP }, query, token }))).body ?? "");
    const loc = (x: HandlerResult) => String(x.body?.__redirect ?? "");
    const liOf = (html: string, pid: string) => (html.match(new RegExp(`<li [^>]*id="vare-${pid}"[\\s\\S]*?</li>`)) || [""])[0];
    const back = (status: string, pid: string, extra = "") => `/eier/${TP}/portal?status=${status}${extra}&ved=vare-${pid}#vare-${pid}`;
    const model = () => view.readOwnerItems(TP, db, now);

    // ═══ T19a-1 — flag off ════════════════════════════════════════════════
    {
      const plain = card.renderOwnerItemsSection({ agentId: TP, model: model(), now, canEdit: true });
      const base = await page(H.portal);
      assertTrue(base.includes(plain), "1-1: flag unset → the portal has exactly the card without the new input");
      assertTrue(!base.includes("/pris") && !base.includes(X.editPrice) && !base.includes(X.enterPrice), "1-2: … no price form");
      for (const v of ["0", "yes", "pilot"]) {
        setEnv("OWNER_ITEMS_EDIT_ENABLED", v);
        assertTrue((await page(H.portal)) === base, `1-3: flag «${v}» = off, byte-identical`);
      }
      for (const status of ["vare_pris_lagret", "vare_pris_ugyldig", "vare_kan_ikke_prises"]) {
        assertTrue((await page(H.portal, { status, ved: "vare-p-carrot", felt: "price" })) === (await page(H.portal, { status: "ukjent", ved: "vare-p-carrot", felt: "price" })),
          `1-4: status=${status} is an unknown status with the flag off`);
      }
      const before = snap();
      assertEq((await post("p-carrot", { price: "50", unit: "kg" })).status, 404, "1-5: the route answers 404");
      setEnv("OWNER_ITEMS_EDIT_ENABLED", "1");
      setEnv("OWNER_ORDERABILITY_PORTAL_ENABLED", null);
      assertEq((await post("p-carrot", { price: "50", unit: "kg" })).status, 404, "1-6: 404 without OWNER_ORDERABILITY_PORTAL_ENABLED too");
      setEnv("OWNER_ORDERABILITY_PORTAL_ENABLED", "1");
      setEnv("OWNER_FEATURES_ALLOWED_SUBJECTS", `rfb:${OTHER}`);
      assertEq((await post("p-carrot", { price: "50", unit: "kg" })).status, 404, "1-7: … and off the allowlist");
      setEnv("OWNER_FEATURES_ALLOWED_SUBJECTS", `rfb:${TP},rfb:${OTHER}`);
      assertEq(snap(), before, "1-8: nothing written");
    }

    // ═══ ui — the form ════════════════════════════════════════════════════
    {
      const html = await page(H.portal);
      const li = liOf(html, "p-carrot");
      assertTrue(/<details class="ep-item-more"[^>]*><summary>Mer<\/summary>[\s\S]*<details class="ep-item-price"[^>]*><summary[^>]*>Endre pris<\/summary>/.test(li), "ui-1: a priced row: «Endre pris» under «Mer», closed");
      assertTrue(li.includes(`action="/eier/${TP}/varer/p-carrot/pris"`) && li.includes('name="price" type="text" value="30"') && li.includes('name="unit" type="text" value="stk"')
        && li.includes(">Lagre pris</button>"), "ui-2: posts to …/pris, both fields prefilled");
      assertTrue(li.includes('<label for="pris-p-carrot">Pris (kr)</label><input id="pris-p-carrot"') && li.includes('<label for="enhet-p-carrot">Enhet</label><input id="enhet-p-carrot"'), "ui-3: labels tied to the inputs");
      const no = liOf(html, "p-noprice");
      assertTrue(/ep-item-price"[^>]*><summary[^>]*>Legg inn pris<\/summary>/.test(no) && no.indexOf("ep-item-price") < no.indexOf("ep-item-more") && no.includes('name="price" type="text" value=""'),
        "ui-4: a row without a price: «Legg inn pris» directly on the row, before «Mer»");
      assertTrue(!/ep-item-price"[^>]* open/.test(html), "ui-5: closed by default");
      assertTrue(liOf(html, "p-sold").includes("Endre pris") && liOf(html, "p-lamb").includes("Endre pris"), "ui-6: also on a sold-out and a scraped row (which had no «Mer»)");
      assertTrue(!liOf(html, "p-alcohol").includes("ep-item-price") && !liOf(html, "p-label").includes("ep-item-price"), "ui-7: not on alcohol or a category name");
      const ids = [...html.matchAll(/ id="([^"]*)"/g)].map((m) => m[1]).filter((i) => /^(pris|enhet)-/.test(i));
      assertTrue(ids.length > 10 && new Set(ids).size === ids.length, "ui-8: the ids are unique");
      assertTrue(html.includes('value="&quot;&gt;&lt;i&gt;"') && html.includes('id="pris-p-&quot;&lt;x&gt;"') && !html.includes('"><i>'), "ui-9: unit and id are escaped");
      assertTrue(!(await page(H.portal, {}, "tok-helper")).includes("ep-item-price"), "ui-10: canEdit = false → no form");
      const onVarer = card.renderOwnerItemsSection({ agentId: TP, model: model(), now, canEdit: true, returnTo: "varer", priceEdit: true });
      assertTrue(liOf(onVarer, "p-carrot").includes('/pris"><input type="hidden" name="tilbake" value="varer">'), "ui-11: tilbake=varer on the Varer page");
      setEnv("OWNER_DASHBOARD_ENABLED", "1");
      assertTrue(liOf(await page(H.varer), "p-carrot").includes("Endre pris"), "ui-12: the Varer page has the form");
      const bad = await post("p-carrot", { price: "0", tilbake: "varer" });
      assertEq(loc(bad), `/eier/${TP}/varer?status=vare_pris_ugyldig&felt=price&ved=vare-p-carrot#vare-p-carrot`, "ui-13: … and the answer goes back there");
      setEnv("OWNER_DASHBOARD_ENABLED", null);
    }

    // ═══ T19a-4 — refusals change nothing ═════════════════════════════════
    {
      const before = snap();
      for (const p of ["", "0", "-5", "abc", "12,345", "1e3", "100001", undefined, ["5", "6"]]) {
        const r = await post("p-carrot", { price: p, unit: "kg" });
        assertEq([r.status, loc(r)], [303, back("vare_pris_ugyldig", "p-carrot", "&felt=price")], `4-1: price ${JSON.stringify(p)} refused`);
      }
      assertEq(loc(await post("p-carrot", { price: "50", unit: "x".repeat(31) })), back("vare_pris_ugyldig", "p-carrot", "&felt=unit"), "4-2: unit over 30 characters refused");
      const li = liOf(await page(H.portal, { status: "vare_pris_ugyldig", felt: "price", ved: "vare-p-carrot" }), "p-carrot");
      assertTrue(li.includes('role="alert"') && li.includes("Prisen ble ikke lagret. Pris må være et tall over 0, f.eks. 89 eller 89,50."), "4-3: the message stands by the row");
      assertEq((await post("p-other", { price: "50" })).status, 404, "4-4: another producer's product → 404");
      assertEq((await post("finnes-ikke", { price: "50" })).status, 404, "4-5: unknown product → 404");
      assertEq((await post("p-carrot", { price: "50" }, { token: "tok-helper" })).status, 403, "4-6: another login than the claimant's → 403");
      assertEq((await post("p-carrot", { price: "50" }, { headers: { origin: "https://evil.example" } })).status, 403, "4-7: cross-site → 403");
      assertEq(loc(await post("p-carrot", { price: "50" }, { token: undefined })), `/eier/${TP}`, "4-8: no session → login");
      assertEq(loc(await post("p-carrot", { price: "50" }, { token: "tok-other" })), `/eier/${TP}`, "4-9: another producer's session → login");
      for (const pid of ["p-alcohol", "p-label"]) {
        assertEq(loc(await post(pid, { price: "50" })), back("vare_kan_ikke_prises", pid), `4-10: ${pid} cannot be priced`);
      }
      assertEq(snap(), before, "4-11: none of these wrote anything");
    }

    // ═══ T19a-6 (setup) — an order sent with the old price ════════════════
    const c = cart.createCart();
    const added = cart.addCartItem(c.cart_id, "p-honey", 2);
    const sub = cart.submitCart(c.cart_id, { buyer_name: "Kari", buyer_email: "kari@example.com", contact_consent: true });
    const orderSnap = () => JSON.stringify([db.prepare("SELECT total_nok FROM orders").all(), db.prepare("SELECT unit_price_snapshot, line_total FROM order_items").all()]);
    assertEq([added.success, sub.success, orderSnap()], [true, true, '[[{"total_nok":240}],[{"unit_price_snapshot":120,"line_total":240}]]'], "6-0: an order at 120 is sent");

    // ═══ T19a-2 — both stores ═════════════════════════════════════════════
    {
      const others = JSON.stringify(list().slice(1));
      const s0 = stock("p-carrot");
      const r = await post("p-carrot", { price: "1 200,50", unit: " kasse " });
      assertEq([r.status, loc(r)], [303, back("vare_pris_lagret", "p-carrot")], "2-1: saved → back to the row");
      const p = row("p-carrot");
      assertEq([p.price_nok, p.unit, p.source, p.source_url, p.fetched_at, !!p.owner_confirmed_at], [1200.5, "kasse", "owner", null, null, true], "2-2: the catalog row");
      assertEq(stock("p-carrot"), s0, "3-1: the stock columns are unchanged");
      const e = entry("Gulrøtter");
      assertEq([e.price, e.priceUnit, e.source, e.sourceUrl, e.fetchedAt, e.variants, e.category], ["kr 1200,50/kasse", "kr", "owner_manual", undefined, undefined, ["Små", "Store"], "vegetables"], "2-3: the profile entry");
      assertTrue(e.confirmedAt > "2026-10-02" && e.confirmedAt === e.ownerPriceAt, "2-4: confirmed now");
      assertEq(JSON.stringify(list().slice(1)), others, "2-5: every other entry is unchanged");
      assertEq(knowledgeService.getCuratedFields(TP).products?.by, "owner", "2-6: the owner lock is set");
      const a = db.prepare("SELECT field_name, old_value, new_value, changed_by, changed_by_email FROM agent_knowledge_audit WHERE field_name = 'products.price'").all();
      assertEq(a, [{ field_name: "products.price", old_value: "kr 30/stk", new_value: "kr 1200,50/kasse", changed_by: "owner", changed_by_email: `post@${TP}.example.no` }], "2-7: one audit row, old and new value");
      const li = liOf(await page(H.portal, { status: "vare_pris_lagret", ved: "vare-p-carrot" }), "p-carrot");
      assertTrue(li.includes("Prisen er lagret. Lagerstatusen er ikke endret.") && li.includes("kr 1200,50 / kasse"), "2-8: the message and the new price by the row");

      // A price in the stored name goes away with the old price.
      await post("p-lamb", { price: "300", unit: "kg" });
      assertEq([entry("Lammelår")?.price, entry("Lammelår – kr 275/kg"), row("p-lamb").price_nok], ["kr 300/kg", undefined, 300], "2-9: «Lammelår – kr 275/kg» → «Lammelår», kr 300/kg");
      assertEq(entry("Svinekam – kr 150/kg"), LIST[2], "2-10: … another product with its price in the name is stored as it was");
      await post("p-honey", { price: "150", unit: "" });
      assertEq([row("p-honey").unit, entry("Honning").price], [null, "kr 150"], "2-11: an empty unit clears it");
      assertEq(orderSnap(), '[[{"total_nok":240}],[{"unit_price_snapshot":120,"line_total":240}]]', "6-1: the sent order keeps its price");

      const prices = () => ["p-carrot", "p-lamb", "p-honey"].map((id) => [row(id).price_nok, row(id).unit, row(id).source]);
      const want = [[1200.5, "kasse", "owner"], [300, "kg", "owner"], [150, null, "owner"]];
      const n = () => (db.prepare("SELECT COUNT(*) AS n FROM products WHERE agent_id = ?").get(TP) as any).n;
      const n0 = n();
      assertTrue(sync.runProductCatalogSync(db).success, "2-12: catalog sync runs");
      assertEq([prices(), n()], [want, n0], "2-13: … the owner's list gives the same prices, and no duplicate rows");
      const saved = list();
      for (const source of [undefined, "enrichment"]) {
        db.prepare("UPDATE agent_knowledge SET products = ? WHERE agent_id = ?").run(JSON.stringify(
          ["Gulrøtter", "Lammelår", "Honning"].map((name) => ({ name, category: "other", seasonal: false, price: "kr 9", ...(source ? { source } : {}) }))), TP);
        sync.runProductCatalogSync(db);
        assertEq(prices(), want, `2-14: a scraped list (source ${source}) does not take the price back`);
      }
      db.prepare("UPDATE agent_knowledge SET products = ? WHERE agent_id = ?").run(JSON.stringify(saved), TP);
      setEnv("OWNER_LOCK_ENFORCE_WRITES", "1");
      knowledgeService.upsertKnowledge(TP, { products: [{ name: "Gulrøtter", category: "other", seasonal: false, price: "kr 9" }], dataSource: "auto" });
      setEnv("OWNER_LOCK_ENFORCE_WRITES", null);
      assertEq(list(), saved, "2-15: enrichment does not write over the locked list");
    }

    // ═══ T19a-2 — the weekly website update ═══════════════════════════════
    {
      // Rødbeter is owner-confirmed but not priced in «Varer»: it still follows the website.
      const l = list();
      l.find((p) => p.name === "Rødbeter").source = "owner_manual";
      db.prepare("UPDATE agent_knowledge SET products = ? WHERE agent_id = ?").run(JSON.stringify(l), TP);
      db.prepare("INSERT INTO product_auto_sync_state (agent_id, product_sync_mode, consecutive_blocks) VALUES (?, 'weekly', 0)").run(TP);
      robots.__clearRobotsCacheForTesting();
      const site = [["Gulrøtter", "30.00"], ["Lammelår", "275.00"], ["Honning", "149.00"], ["Rødbeter", "27.00"]];
      const fetchImpl = (async (input: any) => {
        const url = String(typeof input === "string" ? input : input?.url ?? input);
        if (url.endsWith("/robots.txt")) return new Response("User-agent: *\nDisallow:\n", { status: 200, headers: { "content-type": "text/plain" } });
        if (url.includes("/products.json")) {
          return new Response(JSON.stringify({ products: site.map(([title, p]) => ({ title, handle: title.toLowerCase(), variants: [{ title: "Default Title", price: p }] })) }),
            { status: 200, headers: { "content-type": "application/json" } });
        }
        return new Response("404", { status: 404, headers: { "content-type": "text/html" } });
      }) as unknown as typeof fetch;
      const r = await auto.runAutoSyncForProfile(TP, { fetchImpl, llm: async () => ({ text: "[]" }) as any, sleep: async () => undefined, hostIntervalMs: 0 } as any);
      assertEq([r.status, (r as any).changed], ["applied", 1], "2-16: applied (a −97 % website price for an owner-priced product does not lock the run), one change");
      assertEq([entry("Gulrøtter").price, entry("Lammelår").price, entry("Honning").price, entry("Rødbeter").price], ["kr 1200,50/kasse", "kr 300/kg", "kr 150", "kr 27"], "2-17: the owner's prices stay; the other product follows the website");
      assertEq([row("p-carrot").price_nok, row("p-carrot").unit, row("p-lamb").price_nok, row("p-honey").price_nok], [1200.5, "kasse", 300, 150], "2-18: … in the catalog too");
    }

    // «Publiser valgte» with a website price is the owner's own new choice: the product follows the website again.
    {
      db.prepare("INSERT INTO product_import_runs (id, mode, status, params_json, profiles_total, llm_call_cap, agent_id, created_at) VALUES ('run-1', 'owner_fetch', 'completed', '{}', 1, 0, ?, datetime('now'))").run(TP);
      db.prepare(
        `INSERT INTO product_import_candidates (id, run_id, agent_id, position, name, name_norm, price_nok, price_text, unit, price_is_from, price_excl_vat, tier, source_url, rules_json, fetched_at, status, diff_kind, created_at)
         VALUES ('c-1', 'run-1', ?, 0, 'Honning', 'honning', 149, '149', NULL, 0, 0, 'shopify', 'https://x.example.no/h', '[]', '2026-12-01T10:00:00.000Z', 'pending', 'changed', datetime('now'))`,
      ).run(TP);
      const { publishOwnerImport } = require("../services/product-import/owner-import") as typeof import("../services/product-import/owner-import");
      assertEq(publishOwnerImport(TP, "run-1", [{ id: "c-1" }], [], { actorEmail: null }).ok, true, "2-19: the owner publishes the website's price");
      assertEq([entry("Honning").price, entry("Honning").source, entry("Honning").ownerPriceAt, row("p-honey").price_nok], ["kr 149", "owner_import", undefined, 149], "2-20: … it applies in both stores, and the mark is gone");
      assertTrue(!!entry("Gulrøtter").ownerPriceAt, "2-21: … the other product keeps its mark");
    }

    // ═══ T19a-3 / T19a-5 — stock and catalog-only rows ════════════════════
    {
      const k0 = know();
      const v0 = (db.prepare("SELECT agent_version AS v FROM agents WHERE id = ?").get(TP) as any).v;
      const s0 = stock("p-noprice");
      const refused = await invoke(H.one, makeReq({ params: { agentId: TP, productId: "p-noprice" }, token: "tok-tp", headers: ORIGIN }));
      assertEq(loc(refused), back("vare_mangler_pris", "p-noprice"), "3-2: without a price it cannot be confirmed");
      await post("p-noprice", { price: "89,5", unit: "500 g" });
      assertEq([row("p-noprice").price_nok, row("p-noprice").unit, stock("p-noprice")], [89.5, "500 g", s0], "3-3: the price is added; the stock columns are unchanged");
      const ok = await invoke(H.one, makeReq({ params: { agentId: TP, productId: "p-noprice" }, token: "tok-tp", headers: ORIGIN }));
      assertEq(loc(ok), back("vare_bekreftet", "p-noprice"), "3-4: … and now it can be confirmed");
      for (const pid of ["p-admin", "p-sold"]) {
        const s = stock(pid);
        assertEq(loc(await post(pid, { price: "42", unit: "kg" })), back("vare_pris_lagret", pid), `3-5: ${pid} can be priced`);
        assertEq([row(pid).price_nok, stock(pid)], [42, s], `3-6: ${pid}: stock value, source and date unchanged`);
      }
      assertEq(know(), k0, "5-1: products only in the catalog → agent_knowledge is not touched (no lock, no date)");
      assertEq((db.prepare("SELECT agent_version AS v FROM agents WHERE id = ?").get(TP) as any).v, v0, "5-2: … nor the profile version");
      sync.runProductCatalogSync(db);
      assertEq([row("p-noprice").price_nok, row("p-admin").price_nok], [89.5, 42], "5-3: the prices stay after the catalog sync");
    }

    // ═══ the stored text reads back as the same number ════════════════════
    for (const p of [0.5, 1, 1.25, 89.5, 120, 1200, 1200.5, 12500, 100000]) {
      for (const u of [null, "kg", "stk", "500 g", "1 200 g", "2-3", "2–3 kg", "til 4", "kr 5", "- 20", "1,5 kg", "glass"]) {
        const t = price.ownerPriceText(p, u);
        if (sync.parsePriceNok(t) !== p) assertEq([t, sync.parsePriceNok(t)], [t, p], "txt: parses back");
      }
    }
    assertEq([price.ownerPriceText(89.5, "500 g"), price.ownerPriceText(1200, "kg"), price.ownerPriceText(300, "2-3")], ["kr 89,50/500 g", "kr 1200/kg", "kr 300"],
      "txt: all combinations parse back; a unit that would change the number is left out of the text");
  } catch (err: any) {
    failed++;
    failures.push("unexpected error: " + String(err?.stack || err));
  } finally {
    console.log = prevLog;
    for (const k of SAVED_ENV) { if (prevEnv[k] === undefined) delete process.env[k]; else process.env[k] = prevEnv[k]; }
    initMod.__setDbForTesting(prevDb as any);
    try { db.close(); } catch { /* */ }
  }
  return { passed, failed, failures };
}

if (require.main === module) {
  runOwnerItemsT19aTests({ log: true }).then((r) => {
    console.info(`\n${r.passed} passed, ${r.failed} failed`);
    for (const f of r.failures) console.info(f);
    process.exit(r.failed ? 1 : 0);
  });
}
