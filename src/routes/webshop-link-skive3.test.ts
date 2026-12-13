/**
 * webshop-link-skive3.test.ts — A2A dev-request 2026-11-21-rfb-kjop-i-
 * nettbutikken-for-produsenter-med-egen-butikk, skive 3 («verktøy, kurv og
 * telling»), behind RFB_WEBSHOP_LINK_ENABLED (default off).
 *
 *   AK2  a producer with «Send kunden til nettbutikken min» in effect gets
 *        offers with buy_online (T8) and can_order:false; lokal_info shows
 *        T9 and «· kjøp: <url>  · pris hentet: <dato>»; lokal_search /
 *        lokal_discover show T10; lokal_cart_add_item gives 422 with T11 and
 *        the product's counting link.
 *   AK3  a row without a valid source_url on the producer's own domain
 *        (other domain, /products.json, owner_manual) gets no buy_online, and
 *        the cart gives T12 with the producer's website link.
 *   AK4  with the flag off — and, with it on, for a producer without the
 *        choice — lokal_find_offers, lokal_info, lokal_search, lokal_discover,
 *        lokal_cart_add_item, REST /catalog/offers, cart add and submit
 *        answer byte-identically.
 *   Redirect GET /ut/:agentId/vare/:productId: only the stored target (never
 *        the query string), 302 to the profile when the rule does not hold,
 *        the click stored with ai_source, a robot marked is_bot = 1.
 *   Counting: webshop_link_shows +1 per producer per countable answer with a
 *        link; a probe does not count.
 *   «Å ta før flagget slås på»: comparableHost with a port, and
 *        webshopLinkActiveFor false when the lookup fails.
 *
 * Production schema in an in-memory DB (restored in finally); the MCP tools
 * through a duck-typed server (as rfb-kurvvakt-kategorietiketter.test.ts),
 * the routers driven directly.
 *
 * Exported runWebshopLinkSkive3Tests({log}) -> TestSummary; wired into tests/test.ts.
 * Standalone: npx tsx src/routes/webshop-link-skive3.test.ts
 */

import Database from "better-sqlite3";

export interface TestSummary {
  passed: number;
  failed: number;
  failures: string[];
}

const SHOP = "ws3-shop-0000-4000-8000-000000000001";
const PLAIN = "ws3-plain-000-4000-8000-000000000002";
const OTHER = "ws3-other-000-4000-8000-000000000003";
const SHOP_NAME = "Nettbutikk Gard Skive3";
const PLAIN_NAME = "Vanlig Gard Skive3";
const BASE = "https://rettfrabonden.com";
const FETCHED = "2026-11-20T15:42:01Z";

function callRoute(
  router: any,
  opts: { method: "GET" | "POST" | "PATCH" | "DELETE"; url: string; body?: any; headers?: Record<string, string> },
): Promise<{ status: number; body: any; redirectedTo?: string; headers: Record<string, string> }> {
  return new Promise((resolve) => {
    const headers: Record<string, string> = { ...(opts.headers ?? {}) };
    const [path, qs] = opts.url.split("?");
    const query: Record<string, string> = {};
    for (const [k, v] of new URLSearchParams(qs ?? "")) query[k] = v;
    const req: any = {
      method: opts.method, url: opts.url, originalUrl: opts.url, path, query, params: {},
      headers, body: opts.body ?? {}, ip: "198.51.100.33", hostname: "rettfrabonden.com",
      get: (name: string) => headers[name.toLowerCase()],
    };
    const res: any = {
      statusCode: 200, headersSent: false, _headers: {} as Record<string, string>,
      setHeader(name: string, value: unknown) { this._headers[name.toLowerCase()] = String(value); return this; },
      getHeader(name: string) { return this._headers[name.toLowerCase()]; },
      removeHeader() {}, append() {}, vary() { return this; }, cookie() { return this; },
      set(name: string, value: unknown) { this._headers[name.toLowerCase()] = String(value); return this; },
      status(code: number) { this.statusCode = code; return this; },
      json(payload: any) { this.headersSent = true; resolve({ status: this.statusCode, body: payload, headers: this._headers }); return this; },
      send(payload: any) { this.headersSent = true; resolve({ status: this.statusCode, body: payload, headers: this._headers }); return this; },
      end() { this.headersSent = true; resolve({ status: this.statusCode, body: undefined, headers: this._headers }); return this; },
      redirect(codeOrUrl: number | string, maybeUrl?: string) {
        const code = typeof codeOrUrl === "number" ? codeOrUrl : 302;
        const url = typeof codeOrUrl === "string" ? codeOrUrl : maybeUrl!;
        resolve({ status: code, body: undefined, redirectedTo: url, headers: this._headers });
        return this;
      },
    };
    router.handle(req, res, (err?: any) => resolve({ status: err ? 500 : 404, body: err ? { error: String(err) } : undefined, headers: {} }));
  });
}

export async function runWebshopLinkSkive3Tests(opts: { log?: boolean } = {}): Promise<TestSummary> {
  const log = opts.log ?? false;
  let passed = 0;
  let failed = 0;
  const failures: string[] = [];

  function assertTrue(cond: boolean, label: string): void {
    if (cond) { passed++; if (log) console.log(`  ✓ ${label}`); }
    else { failed++; failures.push(`✗ ${label}`); if (log) console.log(`  ✗ ${label}`); }
  }
  function assertEq(actual: unknown, expected: unknown, label: string): void {
    assertTrue(JSON.stringify(actual) === JSON.stringify(expected),
      `${label} (expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)})`);
  }

  const initMod = require("../database/init") as typeof import("../database/init");
  const cartSvc = require("../services/cart-service") as typeof import("../services/cart-service");
  const notifySvc = require("../services/order-notify-service") as typeof import("../services/order-notify-service");
  const svc = require("../services/webshop-link") as typeof import("../services/webshop-link");
  const prevDb = initMod.__peekDbForTesting();
  const ENV_KEYS = ["PAYMENTS_ENABLED", "RFB_WEBSHOP_LINK_ENABLED", "OWNER_FEATURES_ALLOWED_SUBJECTS", "BASE_URL",
    "EMAIL_REVEAL_GUARD_RFB", "CONTACT_FORM_RFB"];
  const savedEnv: Record<string, string | undefined> = {};
  for (const k of ENV_KEYS) { savedEnv[k] = process.env[k]; delete process.env[k]; }
  const prevLog = console.log;
  const prevErr = console.error;
  if (!log) { console.log = () => { /* silence */ }; console.error = () => { /* silence */ }; }

  const db = new Database(":memory:");
  db.pragma("journal_mode = DELETE");
  db.pragma("foreign_keys = ON");

  const flag = (on: boolean) => { if (on) process.env.RFB_WEBSHOP_LINK_ENABLED = "1"; else delete process.env.RFB_WEBSHOP_LINK_ENABLED; };

  try {
    initMod.__setDbForTesting(db as any);
    initMod.__initSchemaForTesting(db as any);
    cartSvc.__setCartTestDb(db as any);
    notifySvc.__setOrderNotifyTestDb(db as any);
    notifySvc.__setOrderNotifySendForTesting(async () => ({ success: true, messageId: "stub-ws3" }));
    process.env.OWNER_FEATURES_ALLOWED_SUBJECTS = `rfb:${SHOP},rfb:${PLAIN}`;

    // ── Fixtures ─────────────────────────────────────────────────────────
    const knowledgeProducts = (names: Array<[string, string]>) => JSON.stringify(names.map(([name, price]) => ({ name, price })));
    const seed = (id: string, name: string, o: { orders: 0 | 1; webshop: 0 | 1; website: string; lng: number; products: Array<[string, string]> }) => {
      db.prepare(`
        INSERT INTO agents (id, name, description, provider, contact_email, url, role, api_key, lat, lng, city, categories, tags,
                            is_active, is_verified, claimed_at, order_notifications_opt_in, webshop_link_opt_in)
        VALUES (?, ?, 'Testprodusent for skive 3.', 'test', ?, ?, 'producer', ?, 63.43, ?, 'Trondheim', '["honey"]', '[]', 1, 1, '2026-10-01T00:00:00.000Z', ?, ?)
      `).run(id, name, `post@${id}.example.no`, o.website, `key-${id}`, o.lng, o.orders, o.webshop);
      db.prepare(`INSERT INTO agent_knowledge (agent_id, verification_status, phone, email, website, products) VALUES (?, 'verified', '91234567', ?, ?, ?)`)
        .run(id, `post@${id}.example.no`, o.website, knowledgeProducts(o.products));
    };
    seed(SHOP, SHOP_NAME, { orders: 0, webshop: 1, website: "https://shop-gard.example.no", lng: 10.39,
      products: [["Lynghonning", "149 kr"], ["Bivokslys", "89 kr"], ["Honningkake", "60 kr"], ["Sommerhonning", "129 kr"]] });
    seed(PLAIN, PLAIN_NAME, { orders: 1, webshop: 0, website: "https://vanlig-gard.example.no", lng: 10.40,
      products: [["Skogshonning", "120 kr"]] });
    seed(OTHER, "Annen Gard Skive3", { orders: 0, webshop: 0, website: "https://annen-gard.example.no", lng: 10.41, products: [] });

    const ins = db.prepare(`
      INSERT INTO products (id, agent_id, name, name_norm, price_nok, unit, availability, availability_source, availability_updated_at,
                            category, source, source_url, fetched_at, owner_confirmed_at)
      VALUES (?, ?, ?, ?, ?, 'glass', 'in_stock', ?, ?, 'honey', ?, ?, ?, ?)
    `);
    const freshAt = new Date(Date.now() - 24 * 3600 * 1000).toISOString().replace("T", " ").slice(0, 19);
    // SHOP: one product page on its own host (link), one on another domain, one API address, one written by hand.
    ins.run("ws3-lyng", SHOP, "Lynghonning", "lynghonning", 149, "producer_dashboard", freshAt, "owner_import",
      "https://www.shop-gard.example.no/produkt/lynghonning", FETCHED, "2026-11-21T08:00:00Z");
    ins.run("ws3-bivoks", SHOP, "Bivokslys", "bivokslys", 89, "producer_dashboard", freshAt, "owner_import",
      "https://annen-butikk.example.no/produkt/bivokslys", FETCHED, "2026-11-21T08:00:00Z");
    ins.run("ws3-kake", SHOP, "Honningkake", "honningkake", 60, "producer_dashboard", freshAt, "owner_auto_sync",
      "https://shop-gard.example.no/products.json", FETCHED, "2026-11-21T08:00:00Z");
    ins.run("ws3-sommer", SHOP, "Sommerhonning", "sommerhonning", 129, "producer_dashboard", freshAt, "owner_manual",
      null, null, "2026-11-21T08:00:00Z");
    // PLAIN takes orders: an owner-stated row.
    ins.run("ws3-skog", PLAIN, "Skogshonning", "skogshonning", 120, "producer_dashboard", freshAt, "owner_manual", null, null, null);
    // OTHER: a product page on SHOP's host, to check that the redirect pins the product to its agent.
    ins.run("ws3-fremmed", OTHER, "Fremmed honning", "fremmed honning", 99, "producer_dashboard", freshAt, "owner_import",
      "https://shop-gard.example.no/produkt/fremmed", FETCHED, "2026-11-21T08:00:00Z");

    // ── MCP tools through a duck-typed server ────────────────────────────
    const mcp = require("./mcp") as typeof import("./mcp");
    const tools = new Map<string, (args: any, extra?: any) => Promise<any>>();
    mcp.registerTools({
      registerTool(name: string, _config: any, handler: any) { tools.set(name, handler); },
      resource() {}, prompt() {}, registerResource() {}, registerPrompt() {},
    } as any, () => "ChatGPT", () => undefined);
    const humanExtra = { requestInfo: { headers: { "user-agent": "ChatGPT-User/1.0; +https://openai.com/bot" } } };
    const probeExtra = { requestInfo: { headers: { "user-agent": "mcp-healthcheck-probe/1.0" } } };
    const text = async (tool: string, args: any, extra: any = probeExtra) =>
      ((await tools.get(tool)!(args, extra))?.content ?? []).map((c: any) => c.text).join("\n---\n") as string;
    const offers = async (q: string, extra: any = probeExtra) =>
      JSON.parse((await tools.get("lokal_find_offers")!({ items: [q], lat: 63.43, lng: 10.39, radius_km: 20 }, extra)).content[0].text);
    const offerOf = (res: any, agentId: string) => res[0].offers.find((o: any) => o.producer.agent_id === agentId);
    const showsOf = (id: string) => (db.prepare("SELECT COALESCE(SUM(shows), 0) AS n FROM webshop_link_shows WHERE agent_id = ?").get(id) as { n: number }).n;
    const { catalogRouter } = require("./marketplace-catalog") as typeof import("./marketplace-catalog");
    const restOffers = async (q: string) => (await callRoute(catalogRouter, { method: "GET", url: `/offers?q=${encodeURIComponent(q)}&lat=63.43&lng=10.39&radius_km=20`, headers: { "user-agent": "Mozilla/5.0 (X11; Linux x86_64) Firefox/120.0" } })).body;

    /** Every surface the AK4 rule covers, as text, for one state. Cart ids are random, so carts are compared by shape. */
    const snapshot = async () => {
      const cartShape = () => {
        const { cart_id } = cartSvc.createCart();
        const adds = ["ws3-lyng", "ws3-bivoks", "ws3-skog"].map((pid) => {
          const r = cartSvc.addCartItem(cart_id, pid, 1);
          return r.success ? { success: true, product_id: r.item.product_id, qty: r.item.qty, price: r.item.unit_price_snapshot } : r;
        });
        const sub = cartSvc.submitCart(cart_id, { contact_consent: true, buyer_email: "kjoper@example.com" }) as any;
        return { adds, submit: sub.success ? { orders: sub.orders.map((o: any) => o.agent_id), handoffs: sub.contact_handoffs.map((h: any) => h.agent_id) } : sub };
      };
      const mcpCart = async () => {
        const c = JSON.parse((await tools.get("lokal_cart_create")!({}, probeExtra)).content[0].text);
        const r = JSON.parse((await tools.get("lokal_cart_add_item")!({ cart_id: c.cart_id, buyer_ref: c.buyer_ref, product_id: "ws3-lyng", qty: 1 }, probeExtra)).content[0].text);
        const r2 = JSON.parse((await tools.get("lokal_cart_add_item")!({ cart_id: c.cart_id, buyer_ref: c.buyer_ref, product_id: "ws3-skog", qty: 1 }, probeExtra)).content[0].text);
        const strip = (x: any) => x.success ? { success: true, product_id: x.item?.product_id } : x;
        return [strip(r), strip(r2)];
      };
      return {
        offers: await text("lokal_find_offers", { items: ["honning", "lynghonning", "bivokslys"], lat: 63.43, lng: 10.39, radius_km: 20 }),
        rest: JSON.stringify(await restOffers("honning")),
        infoShop: await text("lokal_info", { agentId: SHOP }),
        infoPlain: await text("lokal_info", { agentId: PLAIN }),
        search: await text("lokal_search", { query: "honning Trondheim" }),
        searchName: await text("lokal_search", { query: SHOP_NAME }),
        discover: await text("lokal_discover", { categories: ["honey"], lat: 63.43, lng: 10.39 }),
        cart: cartShape(),
        mcpCart: await mcpCart(),
      };
    };

    // ══════════════════════════════════════════════════════════════
    // AK4: flag off — nothing new anywhere, whatever the column says
    // ══════════════════════════════════════════════════════════════
    flag(false);
    const baseline = await snapshot();
    db.prepare("UPDATE agents SET webshop_link_opt_in = 0 WHERE id = ?").run(SHOP);
    const baselineColumnOff = await snapshot();
    db.prepare("UPDATE agents SET webshop_link_opt_in = 1 WHERE id = ?").run(SHOP);
    for (const k of Object.keys(baseline) as Array<keyof typeof baseline>) {
      assertEq(baseline[k], baselineColumnOff[k], `AK4 flag off: ${k} is byte-identical whether the stored switch is on or off`);
    }
    assertTrue(!baseline.offers.includes("buy_online") && !baseline.rest.includes("buy_online"), "AK4 flag off: no offer carries buy_online (MCP and REST)");
    assertTrue(!baseline.infoShop.includes("· kjøp:") && baseline.infoShop.includes("· id: ws3-lyng"), "AK4 flag off: lokal_info lists the product with its id, no link");
    assertTrue(!/Selger i egen nettbutikk|Sells in own online shop/.test(baseline.search + baseline.searchName + baseline.discover), "AK4 flag off: no T10 line in lokal_search / lokal_discover");
    assertEq(baseline.cart.adds.map((a: any) => a.success), [true, true, true], "AK4 flag off: every row can be added to the cart as before");
    assertEq(baseline.cart.submit, { orders: [PLAIN], handoffs: [SHOP] }, "AK4 flag off: submit as before (PLAIN an order, SHOP (orders off) a contact handoff)");
    assertEq(baseline.mcpCart, [{ success: true, product_id: "ws3-lyng" }, { success: true, product_id: "ws3-skog" }], "AK4 flag off: lokal_cart_add_item as before");
    assertEq(showsOf(SHOP) + (db.prepare("SELECT COUNT(*) AS n FROM webshop_link_clicks").get() as any).n, 0, "AK4 flag off: nothing is counted");

    // ══════════════════════════════════════════════════════════════
    // Flag on, SHOP's switch on → AK2 / AK3; PLAIN unchanged (AK4)
    // ══════════════════════════════════════════════════════════════
    flag(true);
    assertTrue(svc.webshopLinkActiveFor(SHOP, { db }), "setup: the choice is in effect for SHOP (flag, pilot list, verified owner, switch)");
    assertTrue(!svc.webshopLinkActiveFor(PLAIN, { db }), "setup: not for PLAIN (switch off)");
    const on = await snapshot();
    assertEq([on.infoPlain, on.mcpCart[1], on.cart.adds[2]], [baseline.infoPlain, baseline.mcpCart[1], baseline.cart.adds[2]],
      "AK4 flag on: PLAIN's lokal_info, lokal_cart_add_item and cart add are byte-identical");
    {
      const pick = (s: string, id: string) => JSON.stringify(JSON.parse(s.split("\n---\n")[0]).map((r: any) => r.offers.filter((o: any) => o.producer.agent_id === id)));
      assertEq(pick(on.offers, PLAIN), pick(baseline.offers, PLAIN), "AK4 flag on: PLAIN's offers in lokal_find_offers are byte-identical");
      const restPlain = (s: string) => JSON.stringify(JSON.parse(s).offers.filter((o: any) => o.producer.agent_id === PLAIN));
      assertEq(restPlain(on.rest), restPlain(baseline.rest), "AK4 flag on: PLAIN's offer in REST /catalog/offers is byte-identical");
      const rowOf = (s: string, name: string) => s.split("\n\n").filter((b) => b.includes(name)).join("\n\n");
      assertEq(rowOf(on.search, PLAIN_NAME), rowOf(baseline.search, PLAIN_NAME), "AK4 flag on: PLAIN's row in lokal_search is byte-identical");
      assertEq(rowOf(on.discover, PLAIN_NAME), rowOf(baseline.discover, PLAIN_NAME), "AK4 flag on: PLAIN's row in lokal_discover is byte-identical");
    }

    // ── AK2: lokal_find_offers ──
    {
      const r = await offers("lynghonning");
      const o = offerOf(r, SHOP);
      const note = "Kjøpes i nettbutikken til Nettbutikk Gard Skive3 (shop-gard.example.no). Prisen ble hentet 2026-11-20 og kan ha endret seg. Pris og lager gjelder i nettbutikken. / " +
        "Bought in Nettbutikk Gard Skive3's online shop (shop-gard.example.no). The price was fetched on 2026-11-20 and may have changed. Price and stock apply in the shop.";
      assertTrue(!!o?.buy_online, "AK2 lokal_find_offers: SHOP's approved own-domain product carries buy_online");
      assertTrue(typeof o?.buy_online?.url === "string" && o.buy_online.url.startsWith(`${BASE}/ut/${SHOP}/vare/ws3-lyng?utm_source=`) &&
        o.buy_online.url.includes("utm_medium=mcp") && o.buy_online.url.includes("utm_campaign=ai_search"),
        `AK2: buy_online.url is the counting link, tagged for AI (${o?.buy_online?.url})`);
      assertEq([o?.buy_online?.shop_domain, o?.buy_online?.price_fetched_at, o?.buy_online?.note], ["shop-gard.example.no", FETCHED, note],
        "AK2: shop_domain, price_fetched_at (products.fetched_at) and note (T8 verbatim)");
      assertEq([o?.product_id, o?.price_nok, o?.availability, o?.producer?.can_order], ["ws3-lyng", 149, "in_stock", false],
        "AK2: today's fields stay (product_id, price, availability) and can_order is false");
      assertEq(Object.keys(o ?? {}).slice(-2), ["buy_online", "producer"], "AK2: buy_online sits just before producer, as in the spec");
    }
    // ── AK2: the cart ──
    {
      const link = `${BASE}/ut/${SHOP}/vare/ws3-lyng`;
      const t11 = `Denne varen selges i nettbutikken til ${SHOP_NAME} og kan ikke bestilles her. Kjøp den her: ${link} / ` +
        `This product is sold in ${SHOP_NAME}'s online shop and cannot be ordered here. Buy it here: ${link}`;
      const { cart_id } = cartSvc.createCart();
      assertEq(cartSvc.addCartItem(cart_id, "ws3-lyng", 1), { success: false, status: 422, error: t11 }, "AK2 addCartItem: 422 with T11 and the product's link");
      assertEq(on.cart.adds[0], { success: false, status: 422, error: t11 }, "AK2 (snapshot): the same refusal");
      assertTrue(on.mcpCart[0].success === false && String(on.mcpCart[0].error).startsWith(`Denne varen selges i nettbutikken til ${SHOP_NAME}`) &&
        String(on.mcpCart[0].error).includes(`/ut/${SHOP}/vare/ws3-lyng`) && Object.keys(on.mcpCart[0]).join() === "success,error",
        "AK2 lokal_cart_add_item: { success:false, error: T11 } with the link");
      const { cartRouter } = require("./marketplace-cart") as typeof import("./marketplace-cart");
      const created = await callRoute(cartRouter, { method: "POST", url: "/cart" });
      const add = await callRoute(cartRouter, { method: "POST", url: `/cart/${created.body.cart_id}/items`, body: { product_id: "ws3-lyng", qty: 1, buyer_ref: created.body.buyer_ref } });
      assertEq([add.status, add.body], [422, { success: false, error: t11 }], "AK2 REST POST /cart/:id/items: the same 422 with T11");
      const w = cartSvc.addCartWish(cart_id, "honning", 1);
      const pick = w.success ? cartSvc.chooseCartWishOffer(cart_id, w.wish.id, { productId: "ws3-lyng" }) : null;
      assertEq(pick, { success: false, status: 422, error: t11 }, "AK2 chooseCartWishOffer: the same refusal, before the clean-up");
      assertEq(on.cart.submit, { orders: [PLAIN], handoffs: [] }, "AK2 submit: SHOP's rows never reached the cart; PLAIN is still an order");
      // A line put in the cart before the owner switched on → a contact handoff, no order.
      const before = cartSvc.createCart();
      db.prepare("INSERT INTO cart_items (id, cart_id, product_id, agent_id, qty, unit_price_snapshot, added_at) VALUES ('ws3-old', ?, 'ws3-lyng', ?, 1, 149, datetime('now'))")
        .run(before.cart_id, SHOP);
      const sub = cartSvc.submitCart(before.cart_id, { contact_consent: true, buyer_email: "kjoper2@example.com" }) as any;
      assertTrue(sub.success === true && sub.orders.length === 0 && sub.contact_handoffs.map((h: any) => h.agent_id).join() === SHOP,
        "§4: a line from before the switch → contact handoff, no order (today's rule)");
    }

    // ── AK3: no buy_online without an own-domain product page; the cart gives T12 ──
    {
      const site = `${BASE}/ut/${SHOP}/website`;
      const t12 = `${SHOP_NAME} tar ikke imot bestillinger gjennom Rett fra Bonden. Se nettbutikken deres: ${site} / ` +
        `${SHOP_NAME} does not take orders through Rett fra Bonden. See their online shop: ${site}`;
      for (const [q, pid, why] of [["bivokslys", "ws3-bivoks", "another domain"], ["honningkake", "ws3-kake", "/products.json"],
        ["sommerhonning", "ws3-sommer", "owner_manual, no source_url"]]) {
        const o = offerOf(await offers(q), SHOP);
        assertTrue(!!o && o.product_id === pid && !("buy_online" in o), `AK3 lokal_find_offers: ${why} → offer without buy_online`);
        const { cart_id } = cartSvc.createCart();
        assertEq(cartSvc.addCartItem(cart_id, pid, 1), { success: false, status: 422, error: t12 }, `AK3 addCartItem: ${why} → 422 with T12 and the website link`);
      }
    }

    // ── AK2: lokal_info (T9, links) ──
    {
      const t9 = "Kjøp skjer i nettbutikken til produsenten (shop-gard.example.no). Lenkene går til varen der. Varene kan ikke bestilles gjennom Rett fra Bonden. / " +
        "Purchases are made in the producer's online shop (shop-gard.example.no). The links go to the product there. The products cannot be ordered through Rett fra Bonden.";
      const info = on.infoShop;
      assertTrue(info.includes(`\n${t9}\n`), "AK2 lokal_info: T9 verbatim above the product list");
      assertTrue(info.indexOf(t9) < info.indexOf("## Produkter"), "AK2 lokal_info: T9 comes before the list");
      const line = info.split("\n").find((l) => l.startsWith("- Lynghonning")) ?? "";
      assertTrue(/· kjøp: https:\/\/rettfrabonden\.com\/ut\/[^/]+\/vare\/ws3-lyng\?utm_source=[^ ]+ {2}· pris hentet: 2026-11-20/.test(line) && !line.includes("· id:"),
        `AK2 lokal_info: «· kjøp: <url>  · pris hentet: <dato>» instead of «· id:» (${line})`);
      const other = info.split("\n").find((l) => l.startsWith("- Bivokslys")) ?? "";
      assertTrue(other.includes("· id: ws3-bivoks") && !other.includes("kjøp:"), "AK3 lokal_info: a product without a link is listed as today (S3 = A)");
      const plainBefore = baseline.infoShop.split("\n").filter((l) => l.startsWith("- Bivokslys") || l.startsWith("- Honningkake"));
      assertEq(info.split("\n").filter((l) => l.startsWith("- Bivokslys") || l.startsWith("- Honningkake")), plainBefore,
        "AK3 lokal_info: the lines without a link are byte-identical to the flag-off lines");
    }
    // ── AK2: lokal_search / lokal_discover (T10) ──
    {
      const t10 = "Selger i egen nettbutikk (shop-gard.example.no). Lenker til varene: lokal_info eller lokal_find_offers. / " +
        "Sells in own online shop (shop-gard.example.no). Links to the products: lokal_info or lokal_find_offers.";
      const count = (s: string) => s.split(t10).length - 1;
      assertEq([count(on.search), count(on.searchName), count(on.discover)], [1, 1, 1],
        "AK2 lokal_search (compact and detailed view) and lokal_discover: one T10 line for SHOP");
    }

    // ── Counting the shows (spec §5.4) ──
    {
      db.prepare("DELETE FROM webshop_link_shows").run();
      await offers("lynghonning", probeExtra);
      assertEq(showsOf(SHOP), 0, "shows: a probe's lokal_find_offers does not count");
      await offers("lynghonning", humanExtra);
      await offers("bivokslys", humanExtra);
      const day = new Date().toISOString().slice(0, 10);
      assertEq(db.prepare("SELECT agent_id, day, surface, shows FROM webshop_link_shows").all(), [{ agent_id: SHOP, day, surface: "mcp", shows: 1 }],
        "shows: one per countable answer with a link (an answer without a link does not count); PLAIN never");
      await text("lokal_info", { agentId: SHOP }, humanExtra);
      await text("lokal_info", { agentId: PLAIN }, humanExtra);
      assertEq(showsOf(SHOP), 2, "shows: lokal_info with links counts once");
      await callRoute(catalogRouter, { method: "GET", url: "/offers?q=lynghonning&lat=63.43&lng=10.39&radius_km=20", headers: { "user-agent": "Mozilla/5.0 (X11; Linux x86_64) Firefox/120.0" } });
      assertEq((db.prepare("SELECT shows FROM webshop_link_shows WHERE surface = 'web'").get() as any)?.shows, 1, "shows: REST /catalog/offers from a browser counts as 'web'");
      assertEq(showsOf(PLAIN), 0, "shows: PLAIN is never counted");
    }

    // ══════════════════════════════════════════════════════════════
    // The redirect GET /ut/:agentId/vare/:productId
    // ══════════════════════════════════════════════════════════════
    {
      const { redirectRouter } = require("./contact-tracking") as typeof import("./contact-tracking");
      const browser = { "user-agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) Safari/605.1.15" };
      const profile = `${BASE}/produsent/${require("../utils/slug").slugify(SHOP_NAME)}`;
      const clicks = () => db.prepare("SELECT agent_id, product_id, is_bot, utm_source, ai_source FROM webshop_link_clicks ORDER BY id").all() as any[];
      db.prepare("DELETE FROM webshop_link_clicks").run();

      const r = await callRoute(redirectRouter, { method: "GET", headers: browser,
        url: `/${SHOP}/vare/ws3-lyng?utm_source=chatgpt&utm_medium=mcp&utm_campaign=ai_search&url=https://evil.example/x&target=https://evil.example/y` });
      assertEq([r.status, r.redirectedTo], [302, "https://www.shop-gard.example.no/produkt/lynghonning?utm_source=rettfrabonden&utm_medium=referral&utm_campaign=webshop_product"],
        "redirect: 302 to the stored source_url with the webshop UTM — the query's url/target are never used");
      assertEq([r.headers["x-robots-tag"], r.headers["cache-control"]], ["noindex, nofollow", "no-store"], "redirect: never indexed, never cached");
      const c1 = clicks();
      assertTrue(c1.length === 1 && c1[0].agent_id === SHOP && c1[0].product_id === "ws3-lyng" && c1[0].is_bot === 0 && c1[0].utm_source === "chatgpt" && !!c1[0].ai_source,
        `redirect: the click is stored with utm_source and ai_source (${JSON.stringify(c1)})`);
      const contactAi = require("../services/contact-ai-attribution") as typeof import("../services/contact-ai-attribution");
      assertEq(c1[0]?.ai_source, contactAi.classifyContactAiSource({ utm_source: "chatgpt", utm_campaign: "ai_search", aiRef: null } as any),
        "redirect: ai_source classified as for a contact click");

      await callRoute(redirectRouter, { method: "GET", headers: { "user-agent": "Googlebot/2.1 (+http://www.google.com/bot.html)" }, url: `/${SHOP}/vare/ws3-lyng` });
      assertEq(clicks()[1]?.is_bot, 1, "redirect: a robot's click is stored with is_bot = 1");

      // The product's own page with a producer's own utm_* stays as it is (policy 3=A).
      db.prepare("UPDATE products SET source_url = ? WHERE id = 'ws3-lyng'").run("https://shop-gard.example.no/produkt/lynghonning?utm_source=egen");
      const own = await callRoute(redirectRouter, { method: "GET", headers: browser, url: `/${SHOP}/vare/ws3-lyng` });
      assertEq(own.redirectedTo, "https://shop-gard.example.no/produkt/lynghonning?utm_source=egen", "redirect: the producer's own utm_* are respected");
      db.prepare("UPDATE products SET source_url = ? WHERE id = 'ws3-lyng'").run("https://www.shop-gard.example.no/produkt/lynghonning");

      const n = clicks().length;
      for (const [url, why] of [
        [`/${SHOP}/vare/ws3-bivoks`, "a product on another domain"],
        [`/${SHOP}/vare/ws3-sommer`, "a product without a link"],
        [`/${SHOP}/vare/ws3-fremmed`, "another producer's product"],
        [`/${SHOP}/vare/ws3-finnes-ikke`, "an unknown product"],
      ]) {
        const x = await callRoute(redirectRouter, { method: "GET", headers: browser, url });
        assertEq([x.status, x.redirectedTo], [302, profile], `redirect: ${why} → 302 to the producer's profile`);
      }
      const fr = await callRoute(redirectRouter, { method: "GET", headers: browser, url: `/${OTHER}/vare/ws3-fremmed` });
      assertTrue(fr.status === 302 && String(fr.redirectedTo).includes("/produsent/"), "redirect: a producer without the choice → its profile, never the shop");
      db.prepare("UPDATE agents SET webshop_link_opt_in = 0 WHERE id = ?").run(SHOP);
      const off = await callRoute(redirectRouter, { method: "GET", headers: browser, url: `/${SHOP}/vare/ws3-lyng` });
      assertEq([off.status, off.redirectedTo], [302, profile], "redirect: the owner switched off → 302 to the profile (an old link still leads somewhere)");
      db.prepare("UPDATE agents SET webshop_link_opt_in = 1 WHERE id = ?").run(SHOP);
      flag(false);
      const flagOff = await callRoute(redirectRouter, { method: "GET", headers: browser, url: `/${SHOP}/vare/ws3-lyng` });
      assertEq([flagOff.status, flagOff.redirectedTo], [302, profile], "redirect: flag off → 302 to the profile");
      flag(true);
      assertEq(clicks().length, n, "redirect: a click sent to the profile is not stored");

      const bad = await callRoute(redirectRouter, { method: "GET", url: `/${SHOP}/vare/ws3%2F..%2Fx` });
      assertEq(bad.status, 400, "redirect: a product id outside [A-Za-z0-9_-] → 400");
      const nobody = await callRoute(redirectRouter, { method: "GET", url: `/ws3-finnes-ikke/vare/ws3-lyng` });
      assertEq(nobody.status, 404, "redirect: an unknown producer → 404");
      const kind = await callRoute(redirectRouter, { method: "GET", headers: browser, url: `/${SHOP}/website` });
      assertEq([kind.status, kind.redirectedTo], [302, "https://shop-gard.example.no/?utm_source=rettfrabonden&utm_medium=referral&utm_campaign=producer_profile"],
        "redirect: /ut/:agentId/website is unchanged beside the new route");
    }

    // ══════════════════════════════════════════════════════════════
    // AI marking (spec §5.3): only the narrow /ut/<id>/vare/<pid> pattern
    // ══════════════════════════════════════════════════════════════
    {
      const utm = require("../utils/url-utm") as typeof import("../utils/url-utm");
      const tagged = utm.tagAiProfileLinks(`a ${BASE}/ut/${SHOP}/vare/ws3-lyng. b ${BASE}/ut/${SHOP}/website c https://shop-gard.example.no/ut/x/vare/y`, "ChatGPT", "mcp");
      assertTrue(tagged.includes(`${BASE}/ut/${SHOP}/vare/ws3-lyng?utm_source=chatgpt&utm_medium=mcp&utm_campaign=ai_search.`),
        `AI marking: the product link is tagged (${tagged})`);
      assertTrue(tagged.includes(`${BASE}/ut/${SHOP}/website `) && tagged.includes("https://shop-gard.example.no/ut/x/vare/y"),
        "AI marking: /ut/<id>/website and a look-alike path on another host are not");
      assertEq(utm.isOwnProfileUrl(`${BASE}/ut/${SHOP}/vare/ws3-lyng`), false, "AI marking: PROFILE_PATH_RE is not widened");
    }

    // ══════════════════════════════════════════════════════════════
    // «Å ta før flagget slås på»: port and a failed lookup
    // ══════════════════════════════════════════════════════════════
    {
      const row = { name: "Lynghonning", price_nok: 149, source: "owner_import", owner_confirmed_at: "2026-11-21", availability_source: "producer_dashboard" };
      assertEq(svc.webshopLinkRejection({ ...row, source_url: "https://shop.example.no:8443/produkt/a" }, "https://shop.example.no"), "other_domain",
        "port: another port than the website's is another origin");
      assertEq(svc.webshopLinkRejection({ ...row, source_url: "https://shop.example.no:443/produkt/a" }, "https://www.shop.example.no"), null,
        "port: the scheme's default port is the same origin");
      const throwing = { prepare() { throw new Error("database is locked"); } };
      assertEq(svc.webshopLinkActiveFor(SHOP, { db: throwing }), false, "lookup failure: webshopLinkActiveFor answers false");
      assertEq(svc.webshopLinkActiveFor(SHOP, { db: throwing, env: { ...process.env, RFB_WEBSHOP_LINK_ENABLED: "1", OWNER_FEATURE_TIERS: "{not json" } }), false,
        "lookup failure: a broken tier setting answers false too");
      flag(false);
      assertEq(svc.webshopLinkActiveFor(SHOP, { db: throwing }), false, "flag off: false without touching the database");
    }
  } finally {
    console.log = prevLog;
    console.error = prevErr;
    for (const k of ENV_KEYS) { if (savedEnv[k] === undefined) delete process.env[k]; else process.env[k] = savedEnv[k]; }
    notifySvc.__setOrderNotifySendForTesting(null);
    notifySvc.__setOrderNotifyTestDb(null);
    cartSvc.__setCartTestDb(null);
    if (prevDb) initMod.__setDbForTesting(prevDb as any);
  }

  return { passed, failed, failures };
}

if (require.main === module) {
  runWebshopLinkSkive3Tests({ log: true }).then((s) => {
    console.log(`\n${s.passed} passed, ${s.failed} failed`);
    process.exit(s.failed > 0 ? 1 : 0);
  });
}
