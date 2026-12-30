/**
 * order-auto-confirm-notice.test.ts — dev-request 2026-10-30-rfb-eierportal-
 * testrunde-1, T18b-2: the buyer is told before submitting that the producer
 * confirms right away, in every channel.
 *
 * No real e-mail, no production DB: an in-memory SQLite with the production
 * schema, the real cart and offers routers on a local port, the real MCP tool
 * handlers and the real client script of /handleliste on a small fake DOM. The
 * registry entry is «Kommer snart» in production; here it is `live` while the
 * test runs and restored afterwards.
 *
 *   off-*   T18b2-1: flag off = no field, no text, tools/list unchanged.
 *   chan-*  T18b2-2: the fields in each channel.
 *   cond-*  T18b2-2/3: each unmet condition, and prediction = outcome.
 *   page-*  T18b2-4: summary and result on /handleliste.
 *
 * Standalone: npx tsx src/services/order-auto-confirm-notice.test.ts
 * Wired into `npm test` by tests/test.ts.
 */

import Database from "better-sqlite3";
import express from "express";
import type { AddressInfo } from "net";
import type { Server } from "http";

export interface TestSummary { passed: number; failed: number; failures: string[] }

export async function runOrderAutoConfirmNoticeTests(opts: { log?: boolean } = {}): Promise<TestSummary> {
  const log = opts.log ?? false;
  let passed = 0;
  let failed = 0;
  const failures: string[] = [];
  function assertEq(actual: unknown, expected: unknown, label: string): void {
    const a = JSON.stringify(actual);
    const e = JSON.stringify(expected);
    if (a === e) { passed++; if (log) console.info(`  ok ${label}`); return; }
    failed++;
    const msg = `✗ ${label}\n    expected: ${e?.slice(0, 1200)}\n    actual:   ${a?.slice(0, 1200)}`;
    failures.push(msg);
    if (log) console.info("  " + msg);
  }

  const initMod = require("../database/init") as typeof import("../database/init");
  const cartSvc = require("./cart-service") as typeof import("./cart-service");
  const autoMod = require("./order-auto-confirm") as typeof import("./order-auto-confirm");
  const notifySvc = require("./order-notify-service") as typeof import("./order-notify-service");
  const receiptSvc = require("./order-receipt-service") as typeof import("./order-receipt-service");
  const capSvc = require("./order-cap-notice") as typeof import("./order-cap-notice");
  const trustSvc = require("./trust-event-service") as typeof import("./trust-event-service");
  const manifest = require("./mcp-tool-manifest") as typeof import("./mcp-tool-manifest");
  const reg = require("../owner-features/registry") as typeof import("../owner-features/registry");
  const rs = require("../owner-features/resolve") as typeof import("../owner-features/resolve");
  const mcp = require("../routes/mcp") as typeof import("../routes/mcp");
  const page = require("../routes/handleliste-page") as typeof import("../routes/handleliste-page");
  const { cartRouter } = require("../routes/marketplace-cart") as typeof import("../routes/marketplace-cart");
  const { catalogRouter } = require("../routes/marketplace-catalog") as typeof import("../routes/marketplace-catalog");
  const { runClient } = require("../routes/handleliste-bestillingsknapp.test") as typeof import("../routes/handleliste-bestillingsknapp.test");

  const FLAG = "ORDER_AUTO_CONFIRM_ENABLED";
  const KEY = "orders.auto_confirm" as const;
  const ENV_KEYS = [
    FLAG, "ORDER_BUYER_RECEIPTS_ENABLED", "ORDER_CAP_V2_ENABLED", "ORDER_OWNER_DAILY_CAP_ENABLED", "ORDER_CAP_NOTICE_ENABLED",
    "ORDER_CAP_PRODUCER_CEILING_PER_DAY", "ORDER_CAP_NEW_PER_BUYER_PER_DAY", "ORDER_CAP_OPEN_PENDING_PER_BUYER", "OWNER_FEATURES_ALLOWED_SUBJECTS",
    "OWNER_FEATURE_TIERS", "OWNER_BETA_MODE", "PAYMENTS_ENABLED", "PAYMENTS_ALLOWED_AGENT_IDS", "STOCK_SOFT_EXPIRY_ENABLED", "SUPPLY_GRAPH_STALE_DAYS",
    "SUPPLY_GRAPH_HARD_STALE_DAYS", "ADMIN_NOTIFICATION_EMAIL", "HANDLELISTE_ENABLED",
  ];
  const prevEnv: Record<string, string | undefined> = {};
  for (const k of ENV_KEYS) prevEnv[k] = process.env[k];
  const prevDb = initMod.__peekDbForTesting();
  const prevLog = console.log;
  const prevErr = console.error;
  const entry = reg.getOwnerFeature(KEY) as { status: string };
  const prevStatus = entry.status;
  const db = new Database(":memory:");
  let server: Server | null = null;

  try {
    if (!log) { console.log = () => { /* quiet */ }; console.error = () => { /* quiet */ }; }
    initMod.__setDbForTesting(db as any);
    initMod.__initSchemaForTesting(db as any);
    cartSvc.__setCartTestDb(db as any);
    trustSvc.__setTrustEventTestDb(db as any);
    capSvc.__setOrderCapNoticeTestDb(db as any);
    notifySvc.__setOrderNotifyTestDb(db as any);
    receiptSvc.__setBuyerReceiptTestDb(db as any);
    notifySvc.__setOrderNotifySendForTesting(async () => ({ success: true, messageId: "stub" }));
    receiptSvc.__setBuyerReceiptSendForTesting(async () => ({ success: true, messageId: "stub" }));

    for (const k of ENV_KEYS) delete process.env[k];
    process.env.ORDER_BUYER_RECEIPTS_ENABLED = "1";
    process.env.ORDER_CAP_V2_ENABLED = "1";
    process.env.ORDER_OWNER_DAILY_CAP_ENABLED = "1";
    process.env.ORDER_CAP_PRODUCER_CEILING_PER_DAY = "1000";
    process.env.ORDER_CAP_NEW_PER_BUYER_PER_DAY = "1000";
    process.env.ORDER_CAP_OPEN_PENDING_PER_BUYER = "1000";
    process.env.ADMIN_NOTIFICATION_EMAIL = "admin-alerts@example.org";
    process.env[FLAG] = "1";
    process.env.OWNER_FEATURES_ALLOWED_SUBJECTS = "rfb:nt-auto,rfb:nt-man";

    const NAME: Record<string, string> = { "nt-auto": "Straksgården <b>", "nt-man": "Svargården" };
    const ago = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString().slice(0, 19).replace("T", " ");
    const addProduct = (id: string, agent: string, name: string, price: number | null = 30, source = "producer_dashboard", days = 1) => db.prepare(`
      INSERT INTO products (id, agent_id, name, name_norm, price_nok, unit, availability, category, availability_source, availability_updated_at)
      VALUES (?, ?, ?, ?, ?, 'kg', 'in_stock', 'vegetables', ?, ?)
    `).run(id, agent, name, name.toLowerCase(), price, source, ago(days));
    for (const id of Object.keys(NAME)) {
      db.prepare(`
        INSERT INTO agents (id, name, description, provider, contact_email, url, role, api_key, lat, lng, city, categories, claimed_at, order_notifications_opt_in, is_verified, is_active)
        VALUES (?, ?, 'Testprodusent', 'self', ?, 'https://example.no', 'producer', ?, 59.9139, 10.7522, 'Oslo', '["vegetables"]', '2026-10-01T00:00:00.000Z', 1, 1, 1)
      `).run(id, NAME[id], `${id}@farm.example.no`, `k-${id}`);
      db.prepare("INSERT INTO agent_knowledge (agent_id, verification_status, email, phone) VALUES (?, 'verified', ?, '+47 400 00 000')").run(id, `${id}@farm.example.no`);
    }
    addProduct("p-pot", "nt-auto", "Mandelpoteter");
    addProduct("p-gul", "nt-auto", "Gulrøtter");
    addProduct("p-old", "nt-auto", "Rødbeter", 30, "admin_producer_confirmed", 60);
    addProduct("p-free", "nt-auto", "Kålrot", null);
    addProduct("p-man", "nt-man", "Pastinakk");
    entry.status = "live";
    const set = (id: string, key: any, v: unknown) => rs.setOwnerFeatureValue("rfb", id, key, v as any, { actor: "owner", detail: "eier@example.no" }, { db }).kind;
    assertEq([set("nt-auto", KEY, true), set("nt-auto", "orders.daily_cap", 100), set("nt-man", "orders.daily_cap", 100)], ["ok", "ok", "ok"], "setup: the owner's choices");

    const app = express();
    app.use(express.json());
    app.use("/api/marketplace/catalog", catalogRouter);
    app.use("/api/marketplace", cartRouter);
    server = await new Promise<Server>((r) => { const s = app.listen(0, "127.0.0.1", () => r(s)); });
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const tools = new Map<string, (args: any, extra?: any) => Promise<any>>();
    mcp.registerTools({
      registerTool(name: string, _c: any, h: any) { tools.set(name, h); },
      resource() {}, prompt() {}, registerResource() {}, registerPrompt() {},
    } as any, () => "test-client", () => undefined);
    const tool = async (name: string, args: any) => JSON.parse((await tools.get(name)!(args, {})).content[0].text);
    const HERE = { lat: 59.9139, lng: 10.7522 };
    const restOffer = async (q: string) => (await (await fetch(`${base}/api/marketplace/catalog/offers?q=${encodeURIComponent(q)}&lat=${HERE.lat}&lng=${HERE.lng}`)).json() as any).offers[0];
    const mcpOffer = async (q: string) => (await tool("lokal_find_offers", { items: [q], ...HERE }))[0].offers[0];
    const newCart = (...products: string[]) => {
      const c = cartSvc.createCart();
      for (const p of products) { const r = cartSvc.addCartItem(c.cart_id, p, 2); if (!r.success) throw new Error(`${p}: ${r.error}`); }
      return c;
    };
    const fields = (o: any) => [o?.auto_confirm, o?.auto_confirm_note];
    const NOTE = `${NAME["nt-auto"]} bekrefter bestillinger med en gang. Bestillingen er bindende når du sender den.`;

    // ════ chan-* ═════════════════════════════════════════════════════════════
    const channels = async () => {
      const c = newCart("p-pot", "p-man");
      const rest = await (await fetch(`${base}/api/marketplace/cart/${c.cart_id}`, { headers: { "X-Cart-Token": c.buyer_ref } })).json() as any;
      const viaMcp = await tool("lokal_cart_view", { cart_id: c.cart_id, buyer_ref: c.buyer_ref });
      return {
        restOffer: await restOffer("Mandelpoteter"), mcpOffer: await mcpOffer("Mandelpoteter"), manual: await restOffer("Pastinakk"),
        restCart: rest.groups, mcpCart: viaMcp.groups, c,
      };
    };
    const on = await channels();
    assertEq(fields(on.restOffer), [true, NOTE], "chan-01: GET /catalog/offers");
    assertEq(fields(on.mcpOffer), [true, NOTE], "chan-02: lokal_find_offers");
    assertEq(on.restCart.map(fields), [[true, NOTE], [undefined, undefined]], "chan-03: GET /cart/:id, per producer");
    assertEq(on.mcpCart, on.restCart, "chan-04: lokal_cart_view shows the same groups");
    assertEq(fields(on.manual), [undefined, undefined], "chan-05: a producer that answers itself has no field");
    cartSvc.submitCart(on.c.cart_id, { buyer_email: "ola@example.com", contact_consent: true });
    assertEq(cartSvc.viewCart(on.c.cart_id)!.groups.map(fields), [[undefined, undefined], [undefined, undefined]], "chan-06: a submitted cart says nothing about what will happen");

    // ════ off-* ══════════════════════════════════════════════════════════════
    const strip = (o: any) => { const { auto_confirm: _a, auto_confirm_note: _n, ...rest } = o; return rest; };
    const defs = () => manifest.registeredMcpToolDefinitions("rfb" as any);
    const defsOn = defs();
    const pageOn = page.buildHandelistePage("no").content;
    delete process.env[FLAG];
    const off = await channels();
    assertEq([off.restOffer, off.mcpOffer], [strip(on.restOffer), strip(on.mcpOffer)], "off-01: the offers are the same without the fields");
    assertEq(off.restCart.map((g: any) => Object.keys(g)), on.restCart.map((g: any) => Object.keys(strip(g))), "off-02: the cart groups have the same keys without the fields");
    const defsOff = defs();
    const NOTES: Record<string, string> = { lokal_find_offers: mcp.AUTO_CONFIRM_TOOL_NOTES.offers, lokal_cart_view: mcp.AUTO_CONFIRM_TOOL_NOTES.cart, lokal_cart_submit: mcp.AUTO_CONFIRM_TOOL_NOTES.submit };
    assertEq(defsOff.some((d) => d.description.includes("auto_confirm")), false, "off-03: no tool description mentions it");
    assertEq(defsOn, defsOff.map((d) => ({ ...d, description: d.description + (NOTES[d.name] ?? "") })), "off-04: on, exactly three descriptions get one addition; nothing else in tools/list changes");
    const pageOff = page.buildHandelistePage("no").content;
    assertEq([pageOff.includes('"__auto_notice"'), pageOff.includes("bekreftes med en gang")], [false, false], "off-05: the page carries none of the texts");
    assertEq([pageOn.includes("bekreftes med en gang"), page.buildHandelistePage("en").content.includes('"__auto_notice"')], [true, false], "off-06: on, the page has them; off, the English page has none either");
    {
      const sql: string[] = [];
      const spy = new Proxy(db, { get(t: any, p) { if (p === "prepare") return (q: string) => { sql.push(q); return t.prepare(q); }; const v = t[p]; return typeof v === "function" ? v.bind(t) : v; } });
      assertEq([autoMod.autoConfirmOffered("nt-auto", [{ product_id: "p-pot", price: 30 }], { db: spy }), sql.length], [false, 0], "off-07: nothing is read while the flag is off");
    }
    process.env[FLAG] = "1";
    assertEq(page.buildHandelistePage("en").content.includes("{produsent} confirms orders right away. The order is binding when you send it."), true, "chan-07: the English page has the English text");

    // ════ cond-*: prediction and outcome agree ═══════════════════════════════
    const agree = async (products: string[], expected: boolean, label: string, contact: any = { buyer_email: "ola@example.com", contact_consent: true }) => {
      const c = newCart(...products);
      const told = cartSvc.viewCart(c.cart_id)!.groups[0]!.auto_confirm === true;
      const r: any = cartSvc.submitCart(c.cart_id, contact);
      await new Promise((res) => setImmediate(res));
      assertEq([told, r.orders?.[0]?.status ?? "no order"], [expected, expected ? "confirmed" : r.orders?.length ? "pending" : "no order"], label);
    };
    await agree(["p-pot", "p-gul"], true, "cond-01: two fresh items → told and confirmed");
    await agree(["p-pot", "p-free"], false, "cond-02: one item without a price → neither");
    await agree(["p-pot", "p-old"], false, "cond-03: one item confirmed 60 days ago → neither");
    assertEq(fields(await restOffer("Kålrot")), [undefined, undefined], "cond-04: … nor on the offer");
    delete process.env.ORDER_BUYER_RECEIPTS_ENABLED;
    await agree(["p-pot"], false, "cond-05: receipts off");
    process.env.ORDER_BUYER_RECEIPTS_ENABLED = "1";
    set("nt-auto", KEY, false);
    await agree(["p-pot"], false, "cond-06: the owner has it off");
    set("nt-auto", KEY, true);
    entry.status = "coming_soon";
    await agree(["p-pot"], false, "cond-07: the entry is «Kommer snart»");
    entry.status = "live";
    set("nt-auto", "orders.daily_cap", null);
    await agree(["p-pot"], false, "cond-08: no daily cap");
    const today = (db.prepare("SELECT COUNT(*) AS n FROM orders WHERE agent_id = 'nt-auto' AND status NOT IN ('declined','cancelled')").get() as any).n as number;
    assertEq(set("nt-auto", "orders.daily_cap", today + 1), "ok", "setup: room for one more order today");
    await agree(["p-pot"], true, "cond-09: the last order under the cap");
    await agree(["p-pot"], false, "cond-10: the cap is reached");
    set("nt-auto", "orders.daily_cap", 100);
    db.prepare("UPDATE agents SET order_notifications_opt_in = 0 WHERE id = 'nt-auto'").run();
    await agree(["p-pot"], false, "cond-11: a producer that takes no orders here");
    db.prepare("UPDATE agents SET order_notifications_opt_in = 1 WHERE id = 'nt-auto'").run();
    assertEq(autoMod.autoConfirmOffered("nt-auto", []), false, "cond-12: no lines");
    assertEq(autoMod.autoConfirmOffered("nt-auto", [{ product_id: "p-man", price: 30 }]), false, "cond-13: another producer's product");
    assertEq(autoMod.autoConfirmOffered("nt-auto", [{ product_id: "p-pot", price: 30 }], { db: { prepare() { throw new Error("locked"); } } }), false, "cond-14: a read error is a «no»");
    {
      const pay = require("./payment-service") as typeof import("./payment-service");
      const offered = () => autoMod.autoConfirmOffered("nt-auto", [{ product_id: "p-pot", price: 30 }]);
      db.prepare("INSERT INTO payment_accounts (id, agent_id, livemode, stripe_account_id, charges_enabled, details_submitted) VALUES ('pa-nt', 'nt-auto', 0, 'acct_nt', 1, 1)").run();
      pay.recordProducerTermsAcceptance(db, "nt-auto", "trader");
      process.env.PAYMENTS_ALLOWED_AGENT_IDS = "nt-auto";
      assertEq(offered(), true, "cond-15: payments off: the Stripe account does not matter");
      process.env.PAYMENTS_ENABLED = "1";
      assertEq([pay.canProducerTakePrepayment(db, "nt-auto"), offered()], [true, false], "cond-16: a producer that takes prepayment is never told about");
      delete process.env.PAYMENTS_ENABLED;
    }

    // ════ page-*: the real client script against the real routers ════════════
    const order = async (lang: "no" | "en", items: string[], contact: { email?: string; phone?: string } = { email: "ola@example.com" }) => {
      const html = page.buildHandelistePage(lang).content;
      const copyJson = /<script type="application\/json" id="hl-copy">([\s\S]*?)<\/script>/.exec(html)![1]!;
      const ui = runClient(page.HANDELISTE_CLIENT_SCRIPT, copyJson, (url, o) => fetch(base + url, o));
      const until = async (cond: () => boolean) => { for (let i = 0; i < 300 && !cond(); i++) await new Promise((r) => setTimeout(r, 10)); if (!cond()) throw new Error(`page did not advance: ${ui.el("hl-msg1")!.textContent}|${ui.el("hl-msg3")!.textContent}`); };
      for (let i = 1; i < items.length; i++) ui.el("hl-add")!.fire("click");
      const inputs = ui.el("hl-rows")!.getElementsByTagName("input").filter((n) => n.attrs.type === "text");
      items.forEach((t, i) => { inputs[i]!.value = t; });
      ui.el("hl-place")!.value = "Oslo";
      ui.el("hl-find")!.fire("click");
      await until(() => ui.el("hl-offers")!.children.length === items.length);
      for (const sec of ui.el("hl-offers")!.children) sec.getElementsByTagName("input")[0]!.fire("change");
      ui.el("hl-next2")!.fire("click");
      const summary = ui.el("hl-summary")!;
      const out = { headings: summary.getElementsByTagName("h3").map((n) => n.textContent), notices: summary.querySelectorAll(".hl-auto").map((n) => n.textContent) };
      ui.el("hl-email")!.value = contact.email ?? "";
      ui.el("hl-phone")!.value = contact.phone ?? "";
      ui.el("hl-consent")!.checked = true;
      ui.el("hl-submit")!.fire("click");
      await until(() => ui.el("hl-result")!.children.length > 0);
      return { ...out, result: ui.el("hl-result")!.children.map((n) => n.textContent) };
    };
    const AUTO_H = "Bestilles direkte hos produsenten (bekreftes med en gang)";
    const WAIT_H = "Bestilles direkte hos produsenten (venter bekreftelse)";
    const AUTO_R = "Bestillingen er bekreftetBestillingen er bindende. Du får bekreftelsen på e-posten du oppga, og betaler ved henting.";
    const WAIT_R = "Bestilling sendt, venter bekreftelseProdusenten har fått bestillingen din på e-post og bekrefter direkte. Du får svar på e-posten du oppga.";
    assertEq(await order("no", ["Mandelpoteter", "Gulrøtter"]), { headings: [AUTO_H], notices: [NOTE], result: [AUTO_R, `${NAME["nt-auto"]} — 60 kr`] }, "page-01: told once per producer, then «bekreftet»");
    assertEq(await order("no", ["Mandelpoteter", "Pastinakk"]), {
      headings: [WAIT_H, AUTO_H], notices: [NOTE], result: [AUTO_R, `${NAME["nt-auto"]} — 30 kr`, WAIT_R, `${NAME["nt-man"]} — 30 kr`],
    }, "page-02: one confirmed and one waiting, each under its own heading");
    assertEq(await order("no", ["Mandelpoteter", "Kålrot"]), { headings: [WAIT_H], notices: [], result: [WAIT_R, `${NAME["nt-auto"]} — 30 kr`] }, "page-03: one item that does not qualify → the whole order waits");
    const en = await order("en", ["Mandelpoteter"]);
    assertEq([en.headings, en.notices, en.result[0]], [
      ["Ordered directly from the producer (confirmed right away)"], [`${NAME["nt-auto"]} confirms orders right away. The order is binding when you send it.`],
      "The order is confirmedThe order is binding. You will get the confirmation at the e-mail you gave, and you pay at pickup.",
    ], "page-04: English");
    assertEq((await order("no", ["Mandelpoteter"], { phone: "40000000" })).result[0], WAIT_R, "page-05: a buyer without an e-mail address: the result follows the order's real status");
    // ════ T18b-3b: the owner switches it on, with the daily cap on the same panel ═══
    {
      process.env[FLAG] = "1";
      db.prepare("INSERT INTO magic_links (id, email, token, agent_id, used, created_at, expires_at) VALUES ('ml-nt-auto', 'nt-auto@farm.example.no', 'tok-nt-auto', 'nt-auto', 1, ?, ?)")
        .run(new Date().toISOString(), new Date(Date.now() + 86_400_000).toISOString());
      const owner = express();
      owner.use((require("../routes/owner-features") as typeof import("../routes/owner-features")).default);
      const os = await new Promise<Server>((r) => { const s = owner.listen(0, "127.0.0.1", () => r(s)); });
      const ob = `http://127.0.0.1:${(os.address() as AddressInfo).port}`;
      const auth = { authorization: "Bearer tok-nt-auto" };
      const valg = async (q = "") => (await fetch(`${ob}/eier/nt-auto/valg${q}`, { headers: auth })).text();
      const sett = async (body: Record<string, string>) => (await fetch(`${ob}/eier/nt-auto/valg/sett`, {
        method: "POST", redirect: "manual", headers: { ...auth, origin: ob, "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ key: KEY, ...body }).toString(),
      })).headers.get("location") ?? "";
      const stored = () => [rs.featureValue("rfb", "nt-auto", KEY, { db }), rs.featureValue("rfb", "nt-auto", "orders.daily_cap", { db })];
      try {
        set("nt-auto", KEY, false);
        set("nt-auto", "orders.daily_cap", null);
        assertEq((await sett({ value: "true" })).includes(`bekreft=${encodeURIComponent(KEY)}&verdi=1`), true, "own-01: switching on asks first");
        const panel = await valg(`?bekreft=${encodeURIComponent(KEY)}&verdi=1`);
        assertEq([panel.includes('name="daily_cap"') && panel.includes('value="10"'), panel.includes("kjøpet er bindende")], [true, true], "own-02: the panel asks for the daily cap, pre-filled 10, with the approved text");
        for (const bad of ["", "0", "101", "x"]) {
          assertEq([(await sett({ value: "true", confirmed: "1", daily_cap: bad })).includes("melding=ugyldig"), stored()], [true, [false, null]], `own-03: daily cap «${bad}» → nothing written`);
        }
        await sett({ value: "true", confirmed: "1", daily_cap: "7" });
        assertEq(stored(), [true, 7], "own-04: confirmed → the switch and the cap are stored");
        await sett({ value: "false" });
        await sett({ value: "false", confirmed: "1" });
        assertEq(stored(), [false, 7], "own-05: switching off keeps the cap");
        delete process.env.ORDER_BUYER_RECEIPTS_ENABLED;
        const locked = await valg();
        assertEq(locked.includes("Kan ikke slås på ennå. Kunden må kunne få bekreftelsen på e-post først."), true, "own-06: receipts off → the row says why it is locked");
        await sett({ value: "true", confirmed: "1", daily_cap: "3" });
        assertEq(stored(), [false, 7], "own-07: a refused switch rolls the cap back");
        process.env.ORDER_BUYER_RECEIPTS_ENABLED = "1";
        delete process.env.ORDER_CAP_V2_ENABLED;
        await sett({ value: "true", confirmed: "1" });
        assertEq(rs.featureValue("rfb", "nt-auto", KEY, { db }), false, "own-08: ORDER_CAP_V2_ENABLED off → cannot be switched on");
        process.env.ORDER_CAP_V2_ENABLED = "1";
        db.prepare("UPDATE owner_feature_settings SET admin_locked = 1 WHERE subject_id = 'nt-auto' AND key = 'orders.daily_cap'").run();
        await sett({ value: "true", confirmed: "1", daily_cap: "7" });
        assertEq(stored(), [true, 7], "own-09: a locked cap that is not changed does not stop the switch");
        db.prepare("UPDATE owner_feature_settings SET admin_locked = 0 WHERE subject_id = 'nt-auto' AND key = 'orders.daily_cap'").run();
      } finally {
        await new Promise<void>((r) => os.close(() => r()));
        set("nt-auto", "orders.daily_cap", 100);
        set("nt-auto", KEY, true);
      }
      // N4 (review of lokal#1963): an ineligible producer is never announced,
      // and ?produsent= carries the notice.
      const line = [{ product_id: "p-pot", price: 30 }];
      assertEq(autoMod.autoConfirmOffered("nt-auto", line, { db }), true, "n4-01: setup: announced");
      db.prepare("UPDATE agents SET is_verified = 0 WHERE id = 'nt-auto'").run();
      assertEq(autoMod.autoConfirmOffered("nt-auto", line, { db }), false, "n4-02: a producer that cannot take real orders is not announced");
      db.prepare("UPDATE agents SET is_verified = 1 WHERE id = 'nt-auto'").run();
      // ?produsent= takes only a UUID: the same shop under one.
      const UID = "0f0e0d0c-1111-4222-8333-444455556666";
      db.prepare(`
        INSERT INTO agents (id, name, description, provider, contact_email, url, role, api_key, lat, lng, city, categories, claimed_at, order_notifications_opt_in, is_verified, is_active)
        VALUES (?, 'Lenkegården', 'Testprodusent', 'self', 'uid@farm.example.no', 'https://example.no', 'producer', 'k-uid', 59.9139, 10.7522, 'Oslo', '["vegetables"]', '2026-10-01T00:00:00.000Z', 1, 1, 1)
      `).run(UID);
      db.prepare("INSERT INTO agent_knowledge (agent_id, verification_status, email, phone) VALUES (?, 'verified', 'uid@farm.example.no', '+47 400 00 000')").run(UID);
      addProduct("p-uid", UID, "Nepe");
      process.env.OWNER_FEATURES_ALLOWED_SUBJECTS = `rfb:nt-auto,rfb:nt-man,rfb:${UID}`;
      assertEq([set(UID, KEY, true), set(UID, "orders.daily_cap", 50)], ["ok", "ok"], "n4-03: setup: the second owner's choices");
      process.env.HANDLELISTE_ENABLED = "1";
      try { (require("../config/vertical-config") as typeof import("../config/vertical-config")).loadConfigsAtBoot(); } catch { /* already loaded */ }
      const site = express();
      site.use((req: any, _res, next) => { req.lang = "no"; next(); });
      site.use((require("../routes/seo") as typeof import("../routes/seo")).default);
      const ss = await new Promise<Server>((r) => { const s = site.listen(0, "127.0.0.1", () => r(s)); });
      try {
        const html = await (await fetch(`http://127.0.0.1:${(ss.address() as AddressInfo).port}/handleliste?produsent=${UID}`)).text();
        assertEq(/"auto_confirm":\s*true/.test(html), true, "n4-03: /handleliste?produsent= marks the pre-selected offers");
      } finally {
        await new Promise<void>((r) => ss.close(() => r()));
      }
    }

    delete process.env[FLAG];
    assertEq(await order("no", ["Mandelpoteter"]), { headings: [WAIT_H], notices: [], result: [WAIT_R, `${NAME["nt-auto"]} — 30 kr`] }, "page-06: flag off → as before");
  } catch (err: any) {
    failed++;
    failures.push("✗ unexpected error: " + String(err?.stack || err?.message || err));
    if (log) console.info(failures[failures.length - 1]);
  } finally {
    console.log = prevLog;
    console.error = prevErr;
    if (server) await new Promise<void>((r) => server!.close(() => r()));
    entry.status = prevStatus;
    cartSvc.__setCartTestDb(null);
    trustSvc.__setTrustEventTestDb(null);
    capSvc.__setOrderCapNoticeTestDb(null);
    notifySvc.__setOrderNotifyTestDb(null);
    notifySvc.__setOrderNotifySendForTesting(null);
    receiptSvc.__setBuyerReceiptTestDb(null);
    receiptSvc.__setBuyerReceiptSendForTesting(null);
    initMod.__setDbForTesting(prevDb as any);
    for (const k of ENV_KEYS) { if (prevEnv[k] === undefined) delete process.env[k]; else process.env[k] = prevEnv[k]; }
    db.close();
  }
  return { passed, failed, failures };
}

if (require.main === module) {
  runOrderAutoConfirmNoticeTests({ log: true }).then((r) => {
    console.info(`\norder-auto-confirm-notice: ${r.passed} passed, ${r.failed} failed`);
    process.exit(r.failed ? 1 : 0);
  });
}
