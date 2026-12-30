/**
 * order-owner-daily-cap.test.ts — dev-request 2026-10-30-rfb-eierportal-
 * testrunde-1, T17 (punkt 5, the owner's own daily cap, orders.daily_cap),
 * acceptance criterion 13.
 *
 * No network, no real e-mail, no production DB: a fresh in-memory SQLite with
 * the production schema, the e-mail transport stubbed.
 *
 *   off-*     ORDER_OWNER_DAILY_CAP_ENABLED or ORDER_CAP_V2_ENABLED off: owner
 *             API, «Mine valg», /for-produsenter, the web cart, the admin stats
 *             and the order gate are byte-identical to the registry entry from
 *             before the slice (LEGACY_ENTRY, copied verbatim), also with a
 *             stored cap.
 *   val-*     1–100 or empty; 0, 101, 1.5 and text are refused.
 *   old-*     an old default, an old row or an out-of-range value is never a cap.
 *   gate-*    5 → the 6th active order today is a contact handoff; declined and
 *             cancelled orders free a place; null = the platform ceiling only.
 *   day-*     the count starts at Oslo midnight, winter, summer and DST days.
 *   prec-*    platform ceiling → owner cap → the buyer's own limits.
 *   err-*     a read error never blocks a buyer; the other caps still apply.
 *   ev-*      reason (CHECK unchanged) + reason_detail, no admin alert, replay.
 *   mail-*    the digest: owner variant, both, ceiling unchanged, flag off.
 *   ui-*      the row, the explanation, the API fields; the public page.
 *
 * Standalone: npx tsx src/services/order-owner-daily-cap.test.ts
 * Wired into `npm test` by tests/test.ts.
 */

import Database from "better-sqlite3";
import type { OwnerFeatureEntry } from "../owner-features/registry";

export interface TestSummary { passed: number; failed: number; failures: string[] }

/** orders.daily_cap exactly as it stood in the registry before T17 (lokal a35927c). */
const LEGACY_ENTRY: OwnerFeatureEntry = {
  requires: ["orders.enabled"],
  status: "coming_soon",
  consent: false,
  outward: false,
  advanced: true,
  verticals: ["rfb"],
  since: "2026-10-27",
  devRequest: "2026-10-22-rfb-mine-valg-eierbrytere",
  key: "orders.daily_cap", group: "orders", type: "number",
  label: { no: "Maks nye bestillinger per dag", en: "Max new orders per day" },
  description: { no: "Flere bestillinger enn dette samme dag blir ikke tatt imot.", en: "More orders than this on the same day are not accepted." },
  min: 1, max: 1000,
  default: { owner: 10, unclaimed: null },
  surfaces: ["order_gate"],
  today: (f) =>
    f.orderCapV2On
      ? { no: `Får du flere enn ${f.orderLimits.producerCeilingPerDay} bestillinger på én dag, tar vi ikke imot flere til deg resten av dagen. Kundene får da kontaktinformasjonen din i stedet. Grensen kan du ikke endre.`, en: `If you get more than ${f.orderLimits.producerCeilingPerDay} orders in one day, we do not accept more for you for the rest of the day. The customers then get your contact details instead. You cannot change the limit.` }
      : { no: `Du kan få inntil ${f.dailyCap} bestillinger de siste 24 timene. Kommer det flere, får kunden kontaktinformasjonen din i stedet. Grensen kan du ikke endre.`, en: `You can get up to ${f.dailyCap} orders in the last 24 hours. If more come, the customer gets your contact details instead. You cannot change the limit.` },
};

export async function runOrderOwnerDailyCapTests(opts: { log?: boolean } = {}): Promise<TestSummary> {
  const log = opts.log ?? false;
  let passed = 0;
  let failed = 0;
  const failures: string[] = [];
  function assertEq(actual: unknown, expected: unknown, label: string): void {
    const a = JSON.stringify(actual);
    const e = JSON.stringify(expected);
    if (a === e) { passed++; if (log) console.log(`  ok ${label}`); return; }
    failed++;
    const msg = `✗ ${label}\n    expected: ${e?.slice(0, 700)}\n    actual:   ${a?.slice(0, 700)}`;
    failures.push(msg);
    if (log) console.log("  " + msg);
  }
  const assertTrue = (cond: boolean, label: string) => assertEq(cond, true, label);

  const initMod = require("../database/init") as typeof import("../database/init");
  const cartSvc = require("./cart-service") as typeof import("./cart-service");
  const notifySvc = require("./order-notify-service") as typeof import("./order-notify-service");
  const receiptSvc = require("./order-receipt-service") as typeof import("./order-receipt-service");
  const trustSvc = require("./trust-event-service") as typeof import("./trust-event-service");
  const capSvc = require("./order-cap-notice") as typeof import("./order-cap-notice");
  const texts = require("../owner-features/order-texts") as typeof import("../owner-features/order-texts");
  const reg = require("../owner-features/registry") as typeof import("../owner-features/registry");
  const rs = require("../owner-features/resolve") as typeof import("../owner-features/resolve");
  const pg = require("../owner-features/page") as typeof import("../owner-features/page");
  const capMod = require("../owner-features/daily-cap") as typeof import("../owner-features/daily-cap");
  const routes = require("../routes/owner-features") as typeof import("../routes/owner-features");
  const fp = require("../routes/rfb-for-produsenter") as typeof import("../routes/rfb-for-produsenter");
  const hl = require("../routes/handleliste-page") as typeof import("../routes/handleliste-page");
  const adminOrders = require("../routes/admin-orders") as typeof import("../routes/admin-orders");

  const FLAG = "ORDER_OWNER_DAILY_CAP_ENABLED";
  const V2 = "ORDER_CAP_V2_ENABLED";
  const ENV_KEYS = [
    "ADMIN_KEY", "ANALYTICS_ADMIN_KEY", "ADMIN_NOTIFICATION_EMAIL", "ORDER_BUYER_RECEIPTS_ENABLED", "ORDER_CAP_OPEN_PENDING_PER_BUYER",
    "ORDER_CAP_NEW_PER_PRODUCER_PER_DAY", "ORDER_CAP_NOTICE_ENABLED", V2, FLAG, "ORDER_CAP_NEW_PER_BUYER_PER_DAY",
    "ORDER_CAP_PRODUCER_CEILING_PER_DAY", "PAYMENTS_ENABLED", "ORDER_NOTIFY_EMAIL_VERSION", "OWNER_FEATURES_ALLOWED_SUBJECTS",
    "FOR_PRODUSENTER_DEMO_ENABLED",
  ];
  const prevEnv: Record<string, string | undefined> = {};
  for (const k of ENV_KEYS) prevEnv[k] = process.env[k];
  const prevDb = initMod.__peekDbForTesting();
  const prevErr = console.error;
  const db = new Database(":memory:");
  const ADMIN_TO = "admin-alerts@example.org";
  const sent: Array<{ to: string; subject: string; textContent: string; htmlContent: string }> = [];
  const flags = (v2: string | null, own: string | null) => {
    if (v2 === null) delete process.env[V2]; else process.env[V2] = v2;
    if (own === null) delete process.env[FLAG]; else process.env[FLAG] = own;
  };

  try {
    initMod.__setDbForTesting(db as any);
    initMod.__initSchemaForTesting(db as any);
    cartSvc.__setCartTestDb(db as any);
    trustSvc.__setTrustEventTestDb(db as any);
    notifySvc.__setOrderNotifyTestDb(db as any);
    receiptSvc.__setBuyerReceiptTestDb(db as any);
    capSvc.__setOrderCapNoticeTestDb(db as any);
    adminOrders.__setAdminOrdersTestDb(db as any);
    notifySvc.__setOrderNotifySendForTesting(async (o) => {
      sent.push({ to: o.to, subject: o.subject, textContent: o.textContent || "", htmlContent: o.htmlContent || "" });
      return { success: true, messageId: "stub" };
    });
    receiptSvc.__setBuyerReceiptSendForTesting(async () => ({ success: true, messageId: "stub" }));
    for (const k of ENV_KEYS) delete process.env[k];
    process.env.ADMIN_KEY = "t17-test-admin-key";
    process.env.ADMIN_NOTIFICATION_EMAIL = ADMIN_TO;
    process.env.ORDER_CAP_NOTICE_ENABLED = "1";

    const AGENTS = ["off", "gate", "free", "none", "ceil", "buyer", "day", "err", "old", "lock", "unlisted", "mail", "both", "ceilmail"];
    for (const a of AGENTS) {
      db.prepare(`
        INSERT INTO agents (id, name, description, provider, contact_email, url, role, api_key, categories, claimed_at, order_notifications_opt_in, is_verified)
        VALUES (?, ?, 'Testprodusent', 'self', ?, 'https://example.no', 'producer', ?, '["vegetables"]', '2026-10-01T00:00:00.000Z', 1, 1)
      `).run(`ag-${a}`, `Gård ${a}`, `${a}@farm.example.no`, `k-${a}`);
      db.prepare("INSERT INTO agent_knowledge (agent_id, verification_status, email, phone) VALUES (?, 'verified', ?, '+47 400 00 000')").run(`ag-${a}`, `${a}@farm.example.no`);
      db.prepare(`
        INSERT INTO products (id, agent_id, name, name_norm, price_nok, unit, availability, category, description, availability_source)
        VALUES (?, ?, 'Poteter', 'poteter', 30, 'kg', 'in_stock', 'vegetables', NULL, 'admin_producer_confirmed')
      `).run(`p-${a}`, `ag-${a}`);
    }
    process.env.OWNER_FEATURES_ALLOWED_SUBJECTS = AGENTS.filter((a) => a !== "unlisted").map((a) => `rfb:ag-${a}`).join(",");

    let n = 0;
    const submit = (a: string, email = `kunde${++n}@example.com`): any => {
      const c = cartSvc.createCart();
      const r = cartSvc.addCartItem(c.cart_id, `p-${a}`, 1);
      if (!r.success) throw new Error(`setup: ${r.error}`);
      return { cart_id: c.cart_id, ...cartSvc.submitCart(c.cart_id, { buyer_name: "Ola", buyer_email: email, contact_consent: true }) };
    };
    const reasonOf = (r: any): string => (r.success && r.orders.length === 1 ? "ordre" : r.contact_handoffs?.[0]?.cap_reason ?? "?");
    const setCap = (a: string, v: unknown) => rs.setOwnerFeatureValue("rfb", `ag-${a}`, "orders.daily_cap", v, { actor: "owner", detail: "eier@example.no" }, { db });
    const storeRaw = (a: string, json: string, setAt: string, locked = 0) => db.prepare(`
      INSERT OR REPLACE INTO owner_feature_settings (vertical, subject_id, key, value_json, set_by, admin_locked, set_at) VALUES ('rfb', ?, 'orders.daily_cap', ?, 'admin', ?, ?)
    `).run(`ag-${a}`, json, locked, setAt);
    const insOrder = (a: string, createdAt: string, status = "pending", email: string | null = null) => db.prepare(`
      INSERT INTO orders (id, cart_id, agent_id, buyer_ref, status, created_at, updated_at, buyer_email) VALUES (?, NULL, ?, 'b', ?, ?, ?, ?)
    `).run(`o-${++n}`, `ag-${a}`, status, createdAt, createdAt, email);
    const events = (a: string) => db.prepare("SELECT reason, reason_detail, cap FROM order_cap_events WHERE agent_id = ? ORDER BY rowid").all(`ag-${a}`);
    const settle = () => new Promise((r) => setTimeout(r, 40));
    const pageOf = (a: string, registry: OwnerFeatureEntry[]) => pg.renderOwnerFeaturesPageBody({
      agent: { id: `ag-${a}`, name: `Gård ${a}` }, resolved: rs.resolveOwnerFeatures("rfb", `ag-${a}`, { db, registry }), level: null, showIntro: false,
      notice: null, confirm: null, levelPreview: null, log: { rows: [], page: 1, pages: 1, total: 0 }, registry,
      orderTimings: {
        reminderHours: 24, autocancelHours: 72, dailyCap: 10, capNotice: true,
        ...(capSvc.isOrderCapV2Enabled() ? { limits: { openPerBuyer: 3, perBuyerPerDay: 10, producerCeilingPerDay: 50 }, buyerReceipts: false } : {}),
      },
    } as any);
    const apiOf = (a: string, registry: OwnerFeatureEntry[]) => {
      const r = rs.resolveOwnerFeatures("rfb", `ag-${a}`, { db, registry });
      return JSON.stringify(registry.map((e) => routes.featureJson(e, r.byKey[e.key]!, r.subject)));
    };
    const adminHandler = (adminOrders.default as any).stack.find((l: any) => l.route?.path === "/cap-stats").route.stack.slice(-1)[0].handle as Function;
    const capStats = (): any => {
      let out: any = null;
      const res: any = { status() { return res; }, json(b: any) { out = b; return res; } };
      const headers: Record<string, string> = { "x-admin-key": "t17-test-admin-key" };
      adminHandler({ query: {}, headers, get: (k: string) => headers[k.toLowerCase()] }, res);
      return out;
    };

    const REAL = reg.OWNER_FEATURE_REGISTRY;
    const LEGACY = REAL.map((e) => (e.key === "orders.daily_cap" ? LEGACY_ENTRY : e));

    // ════ off ════════════════════════════════════════════════════════════════
    // A cap stored while the flag was on stays stored after a rollback: it must have no effect.
    storeRaw("off", "1", "2026-12-23T10:00:00.000Z");
    const publicPages = () => (["no", "en"] as const).flatMap((lang) => ["", "1"].map((demo) => {
      const p = (registry: OwnerFeatureEntry[]) => fp.renderForProdusenterPage(lang, "https://x/for-produsenter", fp.currentForProdusenterFacts(), { env: { FOR_PRODUSENTER_DEMO_ENABLED: demo }, registry });
      const [now, before] = [p(REAL), p(LEGACY)];
      return now.content === before.content && JSON.stringify(now.jsonLd) === JSON.stringify(before.jsonLd);
    }));
    let offN = 0;
    for (const [v2, own] of [[null, null], ["1", null], ["1", "0"], [null, "1"], ["0", "true"]] as Array<[string | null, string | null]>) {
      flags(v2, own);
      const L = `off-${++offN} (v2=${v2}, own=${own})`;
      assertEq(capSvc.isOwnerDailyCapEnabled(), false, `${L}: not in force`);
      assertEq(reg.ownerFeatureStatus(reg.getOwnerFeature("orders.daily_cap")), "coming_soon", `${L}: status coming_soon`);
      assertTrue(apiOf("off", REAL) === apiOf("off", LEGACY), `${L}: the owner API JSON is byte-identical to the entry from before`);
      assertTrue(pageOf("off", REAL) === pageOf("off", LEGACY) && pageOf("off", REAL).includes(`data-planned-key="orders.daily_cap"`), `${L}: «Mine valg» is byte-identical, the entry in «Planlagt»`);
      const r = rs.resolveOwnerFeature("rfb", "ag-off", "orders.daily_cap", { db });
      assertEq([r.value, r.source, r.block], [10, "default", "coming_soon"], `${L}: the resolver answers as before (stored value ignored)`);
      const w = setCap("off", 5);
      assertEq([w.kind, (w as any).block], ["blocked", "coming_soon"], `${L}: an owner write is refused`);
      assertEq(capMod.ownerDailyCapFor("ag-off", { db }), null, `${L}: no cap`);
      assertEq(publicPages(), [true, true, true, true], `${L}: /for-produsenter (NO/EN, demo off/on) is byte-identical`);
      assertTrue(!hl.buildHandelistePage("no").content.includes("owner_daily_cap"), `${L}: the web cart does not know the new value`);
      assertTrue(!JSON.stringify(capStats()).includes("owner_daily_cap"), `${L}: the admin stats have no new field`);
      assertEq([reasonOf(submit("off")), db.prepare("DELETE FROM orders WHERE agent_id = 'ag-off'").run().changes], ["ordre", 1], `${L}: the order gate ignores the stored cap`);
    }
    flags("1", null);
    db.prepare("DELETE FROM owner_feature_settings").run();
    const cap2 = ["o1", "o2"].map(() => reasonOf(submit("off")));
    assertEq(cap2, ["ordre", "ordre"], "off-6: v2 only → no owner cap");

    // ════ on ═════════════════════════════════════════════════════════════════
    flags("1", "1");
    assertTrue(capSvc.isOwnerDailyCapEnabled() && capSvc.isOwnerDailyCapEnabled({ [V2]: "true", [FLAG]: "true" } as any), "on-1: both flags on («1» or «true»)");
    const live = rs.resolveOwnerFeature("rfb", "ag-gate", "orders.daily_cap", { db });
    assertEq([reg.ownerFeatureStatus(reg.getOwnerFeature("orders.daily_cap")), live.value, live.source, live.changeable], ["live", null, "default", true], "on-2: live, default «Ingen egen grense» (null), changeable");

    // ── val ──
    for (const bad of [0, 101, 1.5, -5, 1000, "5", "abc", "", true, NaN]) {
      assertEq([setCap("gate", bad).kind, capMod.ownerDailyCapFor("ag-gate", { db })], ["invalid_value", null], `val-1: ${JSON.stringify(bad)} (${typeof bad}) is refused, nothing stored`);
    }
    for (const good of [1, 100, 5, null]) assertEq([setCap("gate", good).kind, capMod.ownerDailyCapFor("ag-gate", { db })], ["ok", good], `val-2: ${good} is accepted`);

    // ── old ──
    storeRaw("old", "10", "2026-11-01T10:00:00.000Z");
    assertEq([capMod.ownerDailyCapFor("ag-old", { db }), rs.resolveOwnerFeature("rfb", "ag-old", "orders.daily_cap", { db }).value], [null, null], "old-1: a row from before the entry went live (the old default 10) is no cap, and the page shows none");
    for (const v of ["500", "0", "\"5\"", "1.5", "true"]) {
      storeRaw("old", v, "2027-01-05T10:00:00.000Z");
      assertEq([capMod.ownerDailyCapFor("ag-old", { db }), rs.resolveOwnerFeature("rfb", "ag-old", "orders.daily_cap", { db }).value], [null, null], `old-2: a stored ${v} is no cap, and the page shows none`);
    }
    assertEq([setCap("old", 10).kind, capMod.ownerDailyCapFor("ag-old", { db })], ["ok", 10], "old-3: the owner can choose 10 over an old row");
    storeRaw("lock", "500", "2027-01-05T10:00:00.000Z", 1);
    const lk = rs.resolveOwnerFeature("rfb", "ag-lock", "orders.daily_cap", { db });
    assertEq([lk.value, lk.block, capMod.ownerDailyCapFor("ag-lock", { db })], [null, "admin_locked", null], "old-4: an invalid value under an admin lock is no cap either");
    const bulk = rs.resolveOwnerFeatureKeysForSubjects("rfb", ["ag-lock", "ag-old"], ["orders.daily_cap"], { db });
    assertEq([bulk.get("ag-lock")?.["orders.daily_cap"]?.value, bulk.get("ag-old")?.["orders.daily_cap"]?.value], [null, 10], "old-5: the bulk resolver answers the same");
    storeRaw("unlisted", "1", "2027-01-05T10:00:00.000Z");
    assertEq([capMod.ownerDailyCapFor("ag-unlisted", { db }), reasonOf(submit("unlisted")), reasonOf(submit("unlisted"))], [null, "ordre", "ordre"], "old-6: a producer without «Mine valg» never has a cap they cannot see");

    // ── gate ──
    setCap("gate", 5);
    assertEq(Array.from({ length: 6 }, () => reasonOf(submit("gate"))), ["ordre", "ordre", "ordre", "ordre", "ordre", "owner_daily_cap"], "gate-1: cap 5 → five orders, the 6th active one is a contact handoff");
    const h = submit("gate");
    const handoff = h.contact_handoffs[0];
    assertEq([h.orders.length, handoff.cap_reached, handoff.cap_reason, handoff.cap, handoff.cap_notice, !!handoff.message],
      [0, true, "owner_daily_cap", 5, texts.buyerOrderCapNotice("platform_ceiling", 50, "no"), true], "gate-2: the buyer gets the approved «dagen full» text and the contact message");
    assertEq(texts.buyerOrderCapNotice("owner_daily_cap", 5, "en"), texts.buyerOrderCapNotice("platform_ceiling", 50, "en"), "gate-3: the same in English");
    assertEq([cartSvc.submitCart(h.cart_id, { buyer_email: "x@example.com", contact_consent: true } as any)].map((r: any) => [r.success, r.contact_handoffs?.[0]?.cap_reason, r.contact_handoffs?.[0]?.cap_notice]),
      [[true, "owner_daily_cap", handoff.cap_notice]], "gate-4: a repeated submit answers the same");
    process.env.ORDER_CAP_NOTICE_ENABLED = "0";
    assertEq(Object.keys(submit("gate").contact_handoffs[0]), ["agent_id", "name", "phone", "email", "profile_url", "message"], "gate-5: without ORDER_CAP_NOTICE_ENABLED the handoff has exactly today's fields");
    process.env.ORDER_CAP_NOTICE_ENABLED = "1";
    setCap("gate", 6);
    assertEq([reasonOf(submit("gate")), reasonOf(submit("gate"))], ["ordre", "owner_daily_cap"], "gate-6: raising the cap opens places right away");
    setCap("gate", 2);
    assertEq(reasonOf(submit("gate")), "owner_daily_cap", "gate-7: lowering it below today's count stops new orders");
    setCap("gate", null);
    assertEq(reasonOf(submit("gate")), "ordre", "gate-8: empty = no cap of their own");

    setCap("free", 2);
    const f1 = submit("free"); submit("free");
    const setStatus = (id: string, s: string) => db.prepare("UPDATE orders SET status = ? WHERE id = ?").run(s, id);
    assertEq(reasonOf(submit("free")), "owner_daily_cap", "gate-9: setup: full at 2");
    const first = f1.orders[0].order_id;
    for (const s of ["confirmed", "ready", "completed"]) { setStatus(first, s); assertEq(reasonOf(submit("free")), "owner_daily_cap", `gate-10: a ${s} order still takes its place`); }
    setStatus(first, "declined");
    const f3 = submit("free");
    assertEq([reasonOf(f3), reasonOf(submit("free"))], ["ordre", "owner_daily_cap"], "gate-11: a declined order frees one place, not more");
    setStatus(f3.orders[0].order_id, "cancelled");
    assertEq([reasonOf(submit("free")), reasonOf(submit("free"))], ["ordre", "owner_daily_cap"], "gate-12: a cancelled order frees one place");

    assertEq(Array.from({ length: 51 }, () => reasonOf(submit("none"))).reduce((m: any, x) => { m[x] = (m[x] ?? 0) + 1; return m; }, {}), { ordre: 50, platform_ceiling: 1 }, "gate-13: no cap of their own → only the platform ceiling (50)");

    // ── prec ──
    const dayStart = capSvc.osloDayStartUtc(new Date());
    for (let i = 0; i < 50; i++) insOrder("ceil", dayStart, i < 47 ? "cancelled" : "pending");
    setCap("ceil", 3);
    assertEq(reasonOf(submit("ceil")), "platform_ceiling", "prec-1: both reached → the platform ceiling (all statuses) wins");
    setCap("ceil", 100);
    assertEq(reasonOf(submit("ceil")), "platform_ceiling", "prec-2: a cap above the ceiling does not raise the ceiling");
    setCap("buyer", 5);
    for (let i = 0; i < 3; i++) submit("buyer", "samme@example.com");
    assertEq(reasonOf(submit("buyer", "samme@example.com")), "buyer_open_cap", "prec-3: the buyer's own limit still applies below the owner cap");
    setCap("buyer", 3);
    assertEq(reasonOf(submit("buyer", "samme@example.com")), "owner_daily_cap", "prec-4: both reached → the owner cap (the day is full for everyone)");

    // ── day ──
    setCap("day", 1);
    const at = (iso: string) => cartSvc.orderCapReachedV2(db, "ag-day", { buyer_email: "ny@example.com" } as any, new Date(iso))?.detail ?? "ordre";
    const DAYS: Array<[string, string, string, string]> = [
      // label, last second of the day before (UTC), first second of the day (UTC), last second of the day (UTC)
      ["winter 2027-01-15", "2027-01-14T22:59:59Z", "2027-01-14T23:00:00Z", "2027-01-15T22:59:59Z"],
      ["summer 2027-07-15", "2027-07-14T21:59:59Z", "2027-07-14T22:00:00Z", "2027-07-15T21:59:59Z"],
      ["to summer time 2027-03-28 (23 h)", "2027-03-27T22:59:59Z", "2027-03-27T23:00:00Z", "2027-03-28T21:59:59Z"],
      ["to winter time 2027-10-31 (25 h)", "2027-10-30T21:59:59Z", "2027-10-30T22:00:00Z", "2027-10-31T22:59:59Z"],
    ];
    const sql = (iso: string) => iso.slice(0, 19).replace("T", " ");
    for (const [label, before, start, end] of DAYS) {
      db.prepare("DELETE FROM orders WHERE agent_id = 'ag-day'").run();
      insOrder("day", sql(before));
      assertEq([at(before), at(start), at(end)], ["owner_daily_cap", "ordre", "ordre"], `day-1 ${label}: an order one second before Oslo midnight counts that day only`);
      insOrder("day", sql(start));
      const next = new Date(Date.parse(end) + 1000).toISOString();
      assertEq([at(start), at(end), at(next)], ["owner_daily_cap", "owner_daily_cap", "ordre"], `day-2 ${label}: an order at midnight counts until the next midnight`);
    }

    // ── err ──
    setCap("err", 1);
    submit("err", "a@example.com");
    const failing = (needle: string) => new Proxy(db, {
      get(t: any, p) {
        if (p === "prepare") return (q: string) => { if (q.includes(needle)) throw new Error("disk I/O error"); return t.prepare(q); };
        const v = t[p];
        return typeof v === "function" ? v.bind(t) : v;
      },
    });
    console.error = () => { /* the read error is logged */ };
    const who = { buyer_email: "a@example.com" } as any;
    assertEq(cartSvc.orderCapReachedV2(db, "ag-err", who)?.detail, "owner_daily_cap", "err-0: setup: full");
    assertEq(cartSvc.orderCapReachedV2(failing("owner_feature_settings"), "ag-err", who), null, "err-1: the owner's choice cannot be read → the buyer is not blocked");
    assertEq(cartSvc.orderCapReachedV2(failing("FROM orders"), "ag-err", who), null, "err-2: the orders cannot be read → the buyer is not blocked");
    for (let i = 0; i < 2; i++) insOrder("err", dayStart, "pending", "a@example.com");
    assertEq(cartSvc.orderCapReachedV2(failing("owner_feature_settings"), "ag-err", who)?.detail, "buyer_open_cap", "err-3: … and the other caps still apply");
    cartSvc.__setCartTestDb(failing("owner_feature_settings"));
    assertEq(reasonOf(submit("err")), "ordre", "err-4: submitCart() creates the order when the owner's choice cannot be read");
    cartSvc.__setCartTestDb(db as any);
    console.error = prevErr;

    // ── ev ──
    await settle();
    assertEq(events("free")[0], { reason: "producer_daily_cap", reason_detail: "owner_daily_cap", cap: 2 }, "ev-1: the event row: reason within the CHECK, reason_detail owner_daily_cap, the owner's cap");
    assertTrue(/CHECK\(reason IN \('producer_daily_cap','buyer_open_cap'\)\)/.test((db.prepare("SELECT sql FROM sqlite_master WHERE name = 'order_cap_events'").get() as any).sql), "ev-2: the CHECK is unchanged");
    const alerts = db.prepare("SELECT agent_id, kind FROM order_cap_admin_alerts ORDER BY agent_id, kind").all() as any[];
    assertEq(alerts.map((a) => `${a.agent_id}:${a.kind}`), ["ag-ceil:ceiling", "ag-none:ceiling", "ag-none:prewarn"], "ev-3: admin alerts only for the platform ceiling, never for an owner cap");
    assertTrue(!sent.some((m) => m.to === ADMIN_TO && /Gård (gate|free|buyer)/.test(m.subject)), "ev-4: no admin e-mail about an owner cap");
    const stats = capStats();
    const row = stats.days.find((d: any) => d.agent_id === "ag-free");
    assertEq([stats.caps.owner_daily_cap_enabled, row.owner_daily_cap === events("free").length, row.platform_ceiling, stats.total_owner_daily_cap > row.owner_daily_cap], [true, true, 0, true], "ev-5: the admin stats count owner-cap hits apart from the platform ceiling");

    // ── mail ──
    const DAY = "2026-12-28";
    // The sections above submit with the real clock. On DAY itself those hits would land in this digest too.
    db.prepare("DELETE FROM order_cap_events").run();
    const ev = (a: string, detail: "owner_daily_cap" | "platform_ceiling" | "buyer_open_cap", cap: number, times: number) => {
      for (let i = 0; i < times; i++) capSvc.recordOrderCapEvent({ agent_id: `ag-${a}`, cart_id: null, reason: capSvc.orderCapReasonForDetail(detail), cap, reason_detail: detail, now: new Date(`${DAY}T12:00:00Z`) }, db);
    };
    ev("mail", "owner_daily_cap", 5, 3);
    ev("both", "owner_daily_cap", 100, 1);
    ev("both", "platform_ceiling", 50, 2);
    ev("ceilmail", "platform_ceiling", 50, 2);
    ev("buyer", "buyer_open_cap", 3, 1);
    const run = async () => {
      sent.length = 0;
      const r = await capSvc.processOrderCapNotices({ now: new Date("2026-12-29T09:00:00Z"), db });
      return { r, to: (a: string) => sent.filter((m) => m.to === `${a}@farm.example.no`) };
    };
    flags("1", null);
    const offRun = await run();
    assertEq([offRun.r.sent, offRun.to("mail").length, offRun.to("both").length], [2, 0, 1], "mail-1: flag off → the digest covers the platform ceiling only, as before");
    const ceilingOnly = offRun.to("ceilmail")[0]!;
    assertTrue(offRun.to("both")[0]!.textContent.includes("De neste 2 kundene") && !offRun.to("both")[0]!.textContent.includes("egen grense"), "mail-2: flag off → owner-cap hits are not counted or named");
    db.prepare("DELETE FROM order_cap_notices").run();
    flags("1", "1");
    const on = await run();
    assertEq([on.r.sent, sent.length], [3, 3], "mail-3: one e-mail per producer; a buyer's own limit gives none");
    const own = on.to("mail")[0]!;
    assertEq(own.textContent,
      "Hei,\n\nI går (28. desember) nådde du din egen grense for bestillinger per dag. 3 kunder fikk kontaktinformasjonen din i stedet, og kan ta kontakt med deg direkte.\n\n" +
      `Du kan endre grensen i Mine valg (krever innlogging): ${own.textContent.match(/https?:\S+\/eier\/ag-mail\/valg/)?.[0]}\n\n` +
      `Se bestillingene du har fått i Mine ordrer (krever innlogging): ${own.textContent.match(/https?:\S+\/eier\/ag-mail\/ordrer/)?.[0]}\n\n` +
      "Du får høyst én slik e-post per dag.\n\nHilsen\nRett fra Bonden", "mail-4: the owner variant, whole text");
    assertTrue(own.subject === "3 kunder fikk kontaktinformasjonen din i går" && !/mer enn|50|taket/.test(own.textContent + own.htmlContent), "mail-5: … and it never claims the platform ceiling");
    const both = on.to("both")[0]!;
    assertTrue(both.subject.startsWith("3 kunder") && both.textContent.includes("fikk du mer enn 50 bestillinger gjennom Rett fra Bonden. De neste 2 kundene fikk")
      && both.textContent.includes("Du nådde også din egen grense for bestillinger per dag i går. Da fikk 1 kunde kontaktinformasjonen din i stedet."), "mail-6: both limits the same day → one e-mail, each limit with its own count (the ceiling 50, not the owner's 100)");
    assertEq(on.to("ceilmail")[0], ceilingOnly, "mail-7: only the ceiling → byte-identical to the approved text");
    assertEq((await run()).r.sent, 0, "mail-8: a second run sends nothing");
    assertTrue(notifySvc.renderOrderCapNoticeEmail({ agent_id: "a", count: 1, cap: 5, oslo_day: DAY, v2: true, owner_count: 1 }).textContent.includes("1 kunde fikk kontaktinformasjonen din i stedet, og kan ta kontakt"), "mail-9: singular");

    // ── ui ──
    const D = texts.OWNER_DAILY_CAP_DRAFT_TEXTS;
    setCap("gate", 7);
    const html = pageOf("gate", REAL);
    const i = html.indexOf(`data-key="orders.daily_cap"`);
    const rowHtml = html.slice(i, html.indexOf("</li>", i));
    assertTrue(i > 0 && !html.includes(`data-planned-key="orders.daily_cap"`), "ui-1: a row in the main view, not in «Planlagt»");
    assertTrue(/type="number" value="7" min="1" max="100"/.test(rowHtml) && rowHtml.includes(`placeholder="Ingen egen grense"`) && rowHtml.includes(D.fieldHelp) && rowHtml.includes(D.description.no), "ui-2: the field 1–100 with the value, the placeholder, the help line and the description");
    assertEq([...rowHtml.matchAll(/<option value="(\d+)">/g)].map((m) => m[1]), ["5", "10", "20", "30"], "ui-3: the suggestions");
    assertTrue(D.fieldHelp.startsWith(`Forslag: ${(reg.getOwnerFeature("orders.daily_cap").suggestions ?? []).join(", ").replace(/, (\d+)$/, " eller $1")}.`), "ui-4: the help line names the registry's suggestions");
    assertTrue(html.includes(`<li>${D.explainSet(7)}</li>`), "ui-5: «Slik fungerer bestillinger» names the owner's cap");
    setCap("gate", null);
    const empty = pageOf("gate", REAL);
    assertTrue(empty.includes(`<li>${D.explainUnset}</li>`) && /type="number" value="" min="1"/.test(empty), "ui-6: no cap → an empty field and the other line");
    assertEq(pg.formatOwnerFeatureValue(reg.getOwnerFeature("orders.daily_cap"), null), "Ingen egen grense", "ui-7: the change log says «Ingen egen grense»");
    const api = JSON.parse(apiOf("gate", REAL)).find((x: any) => x.key === "orders.daily_cap");
    assertEq([api.status, api.min, api.max, api.nullable, api.default, api.value, api.suggestions, api.null_label?.no, "today" in api], ["live", 1, 100, true, null, null, [5, 10, 20, 30], "Ingen egen grense", false], "ui-8: the owner API entry");
    assertTrue(apiOf("gate", REAL.filter((e) => e.key !== "orders.daily_cap")) === apiOf("gate", LEGACY.filter((e) => e.key !== "orders.daily_cap")), "ui-9: every other API entry is unchanged with the flag on");
    assertEq(publicPages(), [true, true, true, true], "ui-10: /for-produsenter does not show the draft texts, also with the flag on");
    assertTrue(JSON.parse(hl.buildHandelistePage("no").content.match(/id="hl-copy">([\s\S]*?)<\/script>/)![1]!).__cap_v2.owner_daily_cap === texts.buyerOrderCapNotice("platform_ceiling", 50), "ui-11: the web cart shows the approved «dagen full» text");
  } catch (err: any) {
    failed++;
    failures.push(`✗ unexpected error: ${String(err?.stack || err)}`);
    if (log) console.log(failures[failures.length - 1]);
  } finally {
    console.error = prevErr;
    await new Promise((r) => setTimeout(r, 20));
    notifySvc.__setOrderNotifySendForTesting(null);
    notifySvc.__setOrderNotifyTestDb(null);
    receiptSvc.__setBuyerReceiptSendForTesting(null);
    receiptSvc.__setBuyerReceiptTestDb(null);
    capSvc.__setOrderCapNoticeTestDb(null);
    cartSvc.__setCartTestDb(null);
    trustSvc.__setTrustEventTestDb(null);
    adminOrders.__setAdminOrdersTestDb(null);
    for (const k of ENV_KEYS) { if (prevEnv[k] === undefined) delete process.env[k]; else process.env[k] = prevEnv[k]; }
    if (prevDb) initMod.__setDbForTesting(prevDb);
    try { db.close(); } catch { /* best-effort */ }
  }
  return { passed, failed, failures };
}

if (require.main === module) {
  runOrderOwnerDailyCapTests({ log: true }).then((r) => {
    console.log(`\norder-owner-daily-cap: ${r.passed} passed, ${r.failed} failed`);
    if (r.failed > 0) console.log(r.failures.join("\n"));
    process.exit(r.failed > 0 ? 1 : 0);
  });
}
