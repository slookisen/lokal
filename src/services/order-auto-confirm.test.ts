/**
 * order-auto-confirm.test.ts — dev-request 2026-10-30-rfb-eierportal-
 * testrunde-1, T18a (automatic confirmation, orders.auto_confirm).
 *
 * No network, no real e-mail, no production DB: a fresh in-memory SQLite with
 * the production schema, the e-mail transports stubbed. The registry entry is
 * «Kommer snart» in production; here its status is `live` while the test runs
 * and restored afterwards.
 *
 *   T18a-1  flag off, owner off, not live, no «Mine valg»: same answer, e-mails and row.
 *   T18a-2  every condition met: confirmed, one confirmation, one new e-mail.
 *   T18a-3  each condition on its own: pending, with the reason line.
 *   T18a-4  availability_updated_at is never renewed.
 *   T18a-5  the one retry of a failed producer e-mail.
 *   T18a-6  a throwing decision or action: an ordinary request.
 *   T18a-7  «Kan ikke levere» on an automatically confirmed order.
 *   T18b1-1 the automatic close never takes an order the producer was not told about.
 *   T18b1-2 the producer e-mail that was never sent, skipped or failed twice.
 *   T18b1-3 the buyer's confirmation: one retry, one alert.
 *   T18b1-4 the automatic close of an order the producer was told about.
 *   T18b1-5 orders with confirm_source NULL behave as before.
 *   T18b3a-1..6 the guard (3 of the last 10 cancelled by the producer), its two
 *           pages, the admin alert, the numbers and prepayment producers.
 *   page-*  the badge on the three order pages.
 *
 * Standalone: npx tsx src/services/order-auto-confirm.test.ts
 * Wired into `npm test` by tests/test.ts.
 */

import Database from "better-sqlite3";

export interface TestSummary { passed: number; failed: number; failures: string[] }

interface Mail { via: "notify" | "receipt"; to: string; subject: string; text: string; html: string }

export async function runOrderAutoConfirmTests(opts: { log?: boolean } = {}): Promise<TestSummary> {
  const log = opts.log ?? false;
  let passed = 0;
  let failed = 0;
  const failures: string[] = [];
  function assertEq(actual: unknown, expected: unknown, label: string): void {
    const a = JSON.stringify(actual);
    const e = JSON.stringify(expected);
    if (a === e) { passed++; if (log) console.log(`  ok ${label}`); return; }
    failed++;
    const msg = `✗ ${label}\n    expected: ${e?.slice(0, 1500)}\n    actual:   ${a?.slice(0, 1500)}`;
    failures.push(msg);
    if (log) console.log("  " + msg);
  }
  const assertTrue = (cond: boolean, label: string) => assertEq(cond, true, label);

  const initMod = require("../database/init") as typeof import("../database/init");
  const cartSvc = require("./cart-service") as typeof import("./cart-service");
  const actions = require("./order-actions") as typeof import("./order-actions");
  const autoMod = require("./order-auto-confirm") as typeof import("./order-auto-confirm");
  const notifySvc = require("./order-notify-service") as typeof import("./order-notify-service");
  const receiptSvc = require("./order-receipt-service") as typeof import("./order-receipt-service");
  const followups = require("./order-followups") as typeof import("./order-followups");
  const trustSvc = require("./trust-event-service") as typeof import("./trust-event-service");
  const capSvc = require("./order-cap-notice") as typeof import("./order-cap-notice");
  const blocklist = require("./blocklist-service") as typeof import("./blocklist-service");
  const reg = require("../owner-features/registry") as typeof import("../owner-features/registry");
  const rs = require("../owner-features/resolve") as typeof import("../owner-features/resolve");
  const view = require("../routes/owner-orders-view") as typeof import("../routes/owner-orders-view");
  const cartRoutes = require("../routes/marketplace-cart") as typeof import("../routes/marketplace-cart");

  const FLAG = "ORDER_AUTO_CONFIRM_ENABLED";
  const KEY = "orders.auto_confirm" as const;
  const ENV_KEYS = [
    FLAG, "ADMIN_NOTIFICATION_EMAIL", "ORDER_BUYER_RECEIPTS_ENABLED", "ORDER_CAP_OPEN_PENDING_PER_BUYER", "ORDER_CAP_NEW_PER_PRODUCER_PER_DAY",
    "ORDER_CAP_NOTICE_ENABLED", "ORDER_CAP_V2_ENABLED", "ORDER_OWNER_DAILY_CAP_ENABLED", "ORDER_CAP_NEW_PER_BUYER_PER_DAY",
    "ORDER_CAP_PRODUCER_CEILING_PER_DAY", "PAYMENTS_ENABLED", "PAYMENTS_ALLOWED_AGENT_IDS", "ORDER_NOTIFY_EMAIL_VERSION", "OWNER_FEATURES_ALLOWED_SUBJECTS",
    "OWNER_FEATURE_TIERS", "OWNER_BETA_MODE", "STOCK_SOFT_EXPIRY_ENABLED", "SUPPLY_GRAPH_STALE_DAYS", "SUPPLY_GRAPH_HARD_STALE_DAYS",
    "ORDER_AUTOCOMPLETE_ENABLED", "ORDER_AUTOCOMPLETE_SINCE", "ORDER_AUTOCOMPLETE_GRACE_HOURS", "ORDER_AUTOCOMPLETE_DEFAULT_DAYS", "ORDER_CANCEL_DETAIL_RECEIPT_ENABLED", "ORDER_MESSAGES_ENABLED", "RFB_DISABLE_ORDER_FOLLOWUPS",
    "ORDER_REMINDER_HOURS", "ORDER_AUTOCANCEL_HOURS",
  ];
  const prevEnv: Record<string, string | undefined> = {};
  for (const k of ENV_KEYS) prevEnv[k] = process.env[k];
  const prevDb = initMod.__peekDbForTesting();
  const prevErr = console.error;
  const entry = reg.getOwnerFeature(KEY) as { status: string };
  const prevStatus = entry.status;
  const db = new Database(":memory:");

  const mails: Mail[] = [];
  let failProducerMail = false;
  let failReceipt: false | "result" | "throw" = false;
  const settle = async () => { for (let i = 0; i < 25; i++) await new Promise((r) => setImmediate(r)); };
  const quiet = async <T>(fn: () => T | Promise<T>): Promise<T> => {
    console.error = () => { /* expected errors */ };
    try { return await fn(); } finally { console.error = prevErr; }
  };

  try {
    assertEq(prevStatus, "coming_soon", "setup: the registry entry is still «Kommer snart» (T18b makes it live)");
    initMod.__setDbForTesting(db as any);
    initMod.__initSchemaForTesting(db as any);
    cartSvc.__setCartTestDb(db as any);
    actions.__setOrderActionsTestDb(null);
    trustSvc.__setTrustEventTestDb(db as any);
    notifySvc.__setOrderNotifyTestDb(db as any);
    receiptSvc.__setBuyerReceiptTestDb(db as any);
    capSvc.__setOrderCapNoticeTestDb(db as any);
    notifySvc.__setOrderNotifySendForTesting(async (o) => {
      mails.push({ via: "notify", to: String(o.to), subject: o.subject, text: o.textContent || "", html: o.htmlContent || "" });
      return failProducerMail && String(o.to).endsWith("@farm.example.no") ? { success: false, error: "smtp 451" } : { success: true, messageId: "stub" };
    });
    receiptSvc.__setBuyerReceiptSendForTesting(async (o) => {
      mails.push({ via: "receipt", to: String(o.to), subject: o.subject, text: o.textContent || "", html: o.htmlContent || "" });
      if (failReceipt === "throw") throw new Error(`connect refused for ${o.to}`);
      return failReceipt ? { success: false, error: `smtp 451 <${o.to}>` } : { success: true, messageId: "stub" };
    });

    const baseEnv = () => {
      for (const k of ENV_KEYS) delete process.env[k];
      process.env.ADMIN_NOTIFICATION_EMAIL = "admin-alerts@example.org";
      process.env.ORDER_BUYER_RECEIPTS_ENABLED = "1";
      process.env.ORDER_CAP_V2_ENABLED = "1";
      process.env.ORDER_OWNER_DAILY_CAP_ENABLED = "1";
      process.env.ORDER_CAP_PRODUCER_CEILING_PER_DAY = "1000";
      process.env.ORDER_CAP_NEW_PER_BUYER_PER_DAY = "1000";
      process.env.ORDER_CAP_OPEN_PENDING_PER_BUYER = "1000";
      process.env.OWNER_FEATURES_ALLOWED_SUBJECTS = ALLOWED;
      process.env[FLAG] = "1";
    };

    const DAY = 86_400_000;
    const sqlTs = (ms: number) => new Date(ms).toISOString().slice(0, 19).replace("T", " ");
    const daysAgo = (n: number) => sqlTs(Date.now() - n * DAY);
    const addProduct = (id: string, agent: string, p: { price?: number | null; source?: string; at?: string | null } = {}) => db.prepare(`
      INSERT INTO products (id, agent_id, name, name_norm, price_nok, unit, availability, category, description, availability_source, availability_updated_at)
      VALUES (?, ?, ?, ?, ?, 'kg', 'in_stock', 'vegetables', NULL, ?, ?)
    `).run(id, `ag-${agent}`, `Poteter ${id}`, `poteter ${id}`, p.price === undefined ? 30 : p.price, p.source ?? "producer_dashboard", p.at === undefined ? daysAgo(1) : p.at);
    const AGENTS = ["a", "b", "off", "nocap", "unlisted", "cap"];
    const ALLOWED = AGENTS.filter((a) => a !== "unlisted").map((a) => `rfb:ag-${a}`).join(",");
    for (const a of AGENTS) {
      db.prepare(`
        INSERT INTO agents (id, name, description, provider, contact_email, url, role, api_key, categories, claimed_at, order_notifications_opt_in, is_verified)
        VALUES (?, ?, 'Testprodusent', 'self', ?, 'https://example.no', 'producer', ?, '["vegetables"]', '2026-10-01T00:00:00.000Z', 1, 1)
      `).run(`ag-${a}`, `Gård ${a}`, `${a}@farm.example.no`, `k-${a}`);
      db.prepare("INSERT INTO agent_knowledge (agent_id, verification_status, email, phone) VALUES (?, 'verified', ?, '+47 400 00 000')").run(`ag-${a}`, `${a}@farm.example.no`);
      addProduct(`p-${a}`, a);
    }
    baseEnv();
    entry.status = "live";
    const set = (a: string, key: any, v: unknown) => rs.setOwnerFeatureValue("rfb", `ag-${a}`, key, v as any, { actor: "owner", detail: "eier@example.no" }, { db }).kind;
    for (const a of ["a", "b", "nocap", "cap", "off"]) assertEq(set(a, KEY, a !== "off"), "ok", `setup: owner ${a} chooses auto_confirm=${a !== "off"}`);
    for (const a of ["a", "b", "cap", "off"]) assertEq(set(a, "orders.daily_cap", 100), "ok", `setup: owner ${a} sets a daily cap`);

    let n = 0;
    const DEFAULT_CONTACT = { buyer_name: "Ola <Kunde>", buyer_email: "ola@example.com", buyer_phone: "40000000", contact_consent: true };
    const submit = async (products: string[], contact: any = DEFAULT_CONTACT, o?: any) => {
      n++;
      const c = cartSvc.createCart();
      for (const p of products) {
        const r = cartSvc.addCartItem(c.cart_id, p, 2);
        if (!r.success) throw new Error(`setup add ${p}: ${r.error}`);
      }
      mails.length = 0;
      const r: any = cartSvc.submitCart(c.cart_id, contact, o);
      if (!r.success) throw new Error(`setup submit: ${r.error}`);
      await settle();
      return { ...r, cart_id: c.cart_id };
    };
    const row = (id: string): any => db.prepare("SELECT * FROM orders WHERE id = ?").get(id);
    const state = (id: string) => { const r = row(id); return [r.status, r.confirm_source]; };
    const toProducer = () => mails.filter((m) => m.to.endsWith("@farm.example.no"));
    const toBuyer = () => mails.filter((m) => m.via === "receipt");
    const lineOf = (m: Mail | undefined) => /Denne bestillingen ble ikke bekreftet automatisk[^\n]*/.exec(m?.text ?? "")?.[0] ?? null;
    const L = (grunn: string) => `Denne bestillingen ble ikke bekreftet automatisk fordi ${grunn}. Bekreft eller avslå den.`;
    /** Asserts an ordinary pending request, with (reason) or without (null) the line. */
    const assertManual = (r: any, reason: string | null, label: string, receipts = 1) => {
      const o = r.orders[0];
      const p = toProducer();
      assertEq([o.status, state(o.order_id)], ["pending", ["pending", null]], `${label}: pending, confirm_source NULL`);
      assertEq([p.length, p[0]?.subject, lineOf(p[0])], [1, `Ny henteordre — ${o.order_id.slice(0, 8)}`, reason === null ? null : L(reason)], `${label}: one ordinary order e-mail, ${reason === null ? "no reason line" : "with the reason"}`);
      assertEq(p[0]!.html.includes("ble ikke bekreftet automatisk"), reason !== null, `${label}: the HTML part agrees`);
      assertEq(toBuyer().map((m) => m.subject.startsWith("Bestillingen din er sendt til")), Array(receipts).fill(true), `${label}: ${receipts} «sendt» receipt`);
      assertEq((db.prepare("SELECT COUNT(*) AS n FROM order_events WHERE order_id = ?").get(o.order_id) as any).n, 0, `${label}: no transition`);
    };

    // ════ T18a-1 ═════════════════════════════════════════════════════════════
    const snapshot = async (a: string) => {
      const r = await submit([`p-${a}`]);
      const id: string = r.orders[0].order_id;
      const o = row(id);
      const norm = (s: string) => s.split(o.confirm_token).join("TOKEN").split(id).join("ID").split(id.slice(0, 8)).join("REF")
        .split(o.buyer_ref).join("BUYER").split(r.cart_id).join("CART").split(o.created_at).join("T").split(o.updated_at).join("T").split(o.notify_sent_at ?? "T").join("T");
      return norm(JSON.stringify({ answer: r, mails, row: o }));
    };
    delete process.env[FLAG];
    const before = await snapshot("off");
    assertTrue(before.includes("Ny henteordre — REF") && before.includes("\"status\":\"pending\"") && before.includes("\"confirm_source\":null"), "T18a-1: flag off = an ordinary request");
    set("off", KEY, true);
    assertEq(await snapshot("off") === before, true, "T18a-1: flag off, owner on → byte-identical answer, e-mails and row");
    process.env[FLAG] = "0";
    assertEq(await snapshot("off") === before, true, "T18a-1: flag «0» → byte-identical");
    process.env[FLAG] = "1";
    set("off", KEY, false);
    assertEq(await snapshot("off") === before, true, "T18a-1: flag on, owner off → byte-identical");
    set("off", KEY, true);
    entry.status = "coming_soon";
    assertEq(await snapshot("off") === before, true, "T18a-1: a stored «on» while the entry is «Kommer snart» → byte-identical");
    db.prepare("UPDATE owner_feature_settings SET admin_locked = 1 WHERE subject_id = 'ag-off' AND key = ?").run(KEY);
    assertEq(rs.featureValue("rfb", "ag-off", KEY, { db }), true, "T18a-1: setup: an admin lock answers with its value also while «Kommer snart»");
    assertEq(await snapshot("off") === before, true, "T18a-1: … and still nothing is confirmed");
    entry.status = "live";
    db.prepare("UPDATE owner_feature_settings SET admin_locked = 0 WHERE subject_id = 'ag-off' AND key = ?").run(KEY);
    process.env.OWNER_FEATURES_ALLOWED_SUBJECTS = "rfb:ag-a";
    assertManual(await submit(["p-off"]), null, "T18a-1: a producer without «Mine valg»");
    process.env.OWNER_FEATURES_ALLOWED_SUBJECTS = ALLOWED;
    {
      const sql: string[] = [];
      const spy = new Proxy(db, {
        get(t: any, p) {
          if (p === "prepare") return (q: string) => { sql.push(q); return t.prepare(q); };
          const v = t[p];
          return typeof v === "function" ? v.bind(t) : v;
        },
      });
      cartSvc.__setCartTestDb(spy);
      const reads = async () => { sql.length = 0; await submit(["p-off"]); return sql.filter((q) => /confirm_source|osloDayStart|SELECT agent_id, status, buyer_email/.test(q)).length; };
      delete process.env[FLAG];
      assertEq(await reads(), 0, "T18a-1: flag off reads nothing for the decision");
      process.env[FLAG] = "1";
      assertTrue(await reads() > 0, "T18a-1: self-check: the spy sees the reads with the flag on");
      cartSvc.__setCartTestDb(db as any);
    }

    // The ordinary mail, literally as before T18a.
    const plain = notifySvc.renderOrderNotificationEmailV2({
      order_id: "12345678-x", agent_id: "ag-a", producer_name: "Gård a", buyer_ref: "b", confirm_token: "tok", pickup_time: null, total_nok: 60,
      items: [{ name: "Poteter", qty: 2, unit: "kg", line_total: 60 }],
    });
    assertEq(plain.textContent, "Hei,\n\nDu har fått en ny henteordre via Rett fra Bonden.\nBestilling: 12345678\nSum: 60 kr\n\nVarer:\n- Poteter: 2 kg\n\nSe og bekreft bestillingen (personlig lenke, ikke del videre):\n" +
      `${process.env.APP_URL || "https://rettfrabonden.com"}/produsent/ordre/tok/kompakt\n\nSe alle bestillingene dine (krever innlogging): ${process.env.APP_URL || "https://rettfrabonden.com"}/eier/ag-a/ordrer\n\nKunden betaler deg når varene hentes. Rett fra Bonden tar ikke betalt.\n\nHilsen\nRett fra Bonden`,
      "T18a-1: the ordinary order e-mail is unchanged, word for word");

    // ════ T18a-2 + T18a-4 ════════════════════════════════════════════════════
    const stockOf = (p: string) => db.prepare("SELECT availability, availability_updated_at, updated_at, availability_source FROM products WHERE id = ?").get(p);
    process.env.STOCK_SOFT_EXPIRY_ENABLED = "1"; // the rule under which a seller's confirmation renews the date
    const stockBefore = stockOf("p-a");
    const ok = await submit(["p-a"]);
    const okId: string = ok.orders[0].order_id;
    const okRef = okId.slice(0, 8);
    assertEq([ok.orders[0].status, state(okId)], ["confirmed", ["confirmed", "auto"]], "T18a-2: the answer and the row are confirmed, confirm_source auto");
    assertEq(db.prepare("SELECT from_status, to_status, actor_role, channel, idempotency_key FROM order_events WHERE order_id = ?").all(okId),
      [{ from_status: "pending", to_status: "confirmed", actor_role: "system", channel: "system_job", idempotency_key: `auto_confirm:${okId}` }], "T18a-2: one system transition with the idempotency key");
    assertEq(toBuyer().map((m) => [m.to, m.subject]), [["ola@example.com", `Bestillingen din hos Gård a er bekreftet (${okRef})`]], "T18a-2: the buyer gets one e-mail, the confirmation");
    assertTrue(toBuyer()[0]!.text.includes("Bestillingen din hos Gård a via Rett fra Bonden er bekreftet. Gård a bekrefter bestillinger med en gang, og kjøpet er dermed bindende. Denne e-posten er bekreftelsen din"), "T18a-2: … in its own variant");
    assertEq([toProducer().length, toProducer()[0]?.subject], [1, `Ny bestilling, bekreftet automatisk — ${okRef}`], "T18a-2: the producer gets one e-mail with the fixed subject");
    const pm = toProducer()[0]!;
    for (const [part, s] of [["text", pm.text], ["html", pm.html]] as const) {
      assertTrue(s.includes("Har du ikke varen?") && s.includes("Jeg kan ikke levere likevel") && s.includes(`/produsent/ordre/${row(okId).confirm_token}/kompakt`) && s.includes("Se bestillingen"), `T18a-2: the ${part} has the order link and «Jeg kan ikke levere likevel», as the button on the order page`);
      assertTrue(!/Bekreft eller avslå|bekrefte eller avslå|Se og bekreft|ble ikke bekreftet/.test(s), `T18a-2: the ${part} does not ask the producer to confirm`);
      assertTrue(s.includes("Kunden betaler deg når varene hentes."), `T18a-2: the ${part} keeps the payment line`);
    }
    assertTrue(pm.html.includes("Ola &lt;Kunde&gt;") && !pm.html.includes("Ola <Kunde>"), "T18a-2: the buyer's name is escaped");
    assertTrue(!!row(okId).notify_sent_at, "T18a-2: the send is recorded");
    assertEq((db.prepare("SELECT COUNT(*) AS n FROM trust_events WHERE ref = ?").get(okId) as any).n, 0, "T18a-2: no trust event");
    assertEq(stockOf("p-a"), stockBefore, "T18a-4: the stock date is unchanged after an automatic confirmation");
    mails.length = 0;
    const again: any = cartSvc.submitCart(ok.cart_id, DEFAULT_CONTACT);
    await settle();
    assertEq([again.orders.map((o: any) => [o.order_id, o.status]), mails.length], [[[okId, "confirmed"]], 0], "T18a-2: a repeated submit answers with the real status and sends nothing");
    process.env.ORDER_NOTIFY_EMAIL_VERSION = "v1";
    const v1 = await submit(["p-a"]);
    assertEq([toProducer()[0]?.subject, /avslår du ordren/.test(toProducer()[0]!.html + toProducer()[0]!.text), toProducer()[0]!.text.includes("Jeg kan ikke levere likevel")],
      [`Ny bestilling, bekreftet automatisk — ${v1.orders[0].order_id.slice(0, 8)}`, false, true], "T18a-2: the v1 template too");
    delete process.env.ORDER_NOTIFY_EMAIL_VERSION;
    process.env.ORDER_AUTOCOMPLETE_ENABLED = "1";
    await submit(["p-a"]);
    assertTrue(toProducer()[0]!.text.includes("Du trenger ikke svare. Bestillingen avsluttes av seg selv etter henting.") && !toProducer()[0]!.text.includes("Du trenger bare"), "T18a-2: with the automatic close on, the mail says so without asking for an answer");
    delete process.env.ORDER_AUTOCOMPLETE_ENABLED;
    // A seller's own confirmation still renews the date (unchanged).
    process.env[FLAG] = "0";
    const man = await submit(["p-a"]);
    await actions.applyOrderAction(man.orders[0].order_id, "confirm", { role: "seller", channel: "producer_page" }, {});
    assertEq([state(man.orders[0].order_id), JSON.stringify(stockOf("p-a")) === JSON.stringify(stockBefore)], [["confirmed", null], false], "T18a-4: self-check: a seller's confirmation renews it, and confirm_source stays NULL");
    await settle();
    assertEq(mails.filter((m) => m.subject === `Bestillingen er bekreftet av Gård a (${man.orders[0].order_id.slice(0, 8)})`).length, 1, "T18a-2: the ordinary confirmation keeps its subject");
    process.env[FLAG] = "1";

    // ════ multi-producer carts and simultaneous submits ══════════════════════
    const mixed = await submit(["p-a", "p-nocap", "p-b"]);
    assertEq(mixed.orders.map((o: any) => [o.agent_id, o.status, ...state(o.order_id)]), [
      ["ag-a", "confirmed", "confirmed", "auto"], ["ag-nocap", "pending", "pending", null], ["ag-b", "confirmed", "confirmed", "auto"],
    ], "multi-1: decided per order");
    assertEq(["a", "nocap", "b"].map((a) => mails.filter((m) => m.to === `${a}@farm.example.no`).map((m) => m.subject.split(" — ")[0])),
      [["Ny bestilling, bekreftet automatisk"], ["Ny henteordre"], ["Ny bestilling, bekreftet automatisk"]], "multi-2: each producer gets the right e-mail");
    assertEq(toBuyer().map((m) => m.subject.replace(/ \(.*/, "")).sort(), ["Bestillingen din er sendt til Gård nocap", "Bestillingen din hos Gård a er bekreftet", "Bestillingen din hos Gård b er bekreftet"], "multi-3: the buyer gets one e-mail per order, the right one");
    {
      const carts = ["p-a", "p-nocap"].map((p) => { const c = cartSvc.createCart(); cartSvc.addCartItem(c.cart_id, p, 1); return c.cart_id; });
      mails.length = 0;
      const rs2 = await Promise.all(carts.map(async (c) => cartSvc.submitCart(c, DEFAULT_CONTACT) as any));
      await settle();
      assertEq([rs2.map((r) => r.orders[0].status), toProducer().map((m) => m.subject.split(" — ")[0]).sort(), toBuyer().length],
        [["confirmed", "pending"], ["Ny bestilling, bekreftet automatisk", "Ny henteordre"], 2], "multi-4: two carts at once both come out right");
    }

    // ════ T18a-3: each condition on its own ══════════════════════════════════
    const prepay = await submit(["p-a"], DEFAULT_CONTACT, { prepay: () => true });
    assertEq([prepay.orders[0].status, state(prepay.orders[0].order_id), mails.length], ["pending", ["pending", null], 0], "T18a-3 prepay: pending, its own flow (no e-mail here)");
    const prepayId = prepay.orders[0].order_id;
    assertEq(autoMod.decideAutoConfirm(prepayId), { confirm: false, block: "prepay", reason: null }, "T18a-3 prepay: the decision says no, without a reason");
    const forced = await actions.applyOrderAction(prepayId, "auto_confirm", { role: "system", channel: "system_job" }, {});
    assertEq([forced.success, (forced as any).status, state(prepayId)], [false, 409, ["pending", null]], "T18a-3 prepay: the action refuses it too");

    process.env.STOCK_SOFT_EXPIRY_ENABLED = "1";
    addProduct("p-soft", "a", { at: daysAgo(20) });
    const STALE = "du ikke har bekreftet lagerstatusen for alle varene de siste 14 dagene";
    assertManual(await submit(["p-soft"]), STALE, "T18a-3 stock confirmed 20 days ago (soft window)");
    addProduct("p-soft59", "a", { at: daysAgo(59) });
    assertManual(await submit(["p-soft59"]), STALE, "T18a-3 stock confirmed 59 days ago");
    delete process.env.STOCK_SOFT_EXPIRY_ENABLED;
    addProduct("p-adm-new", "a", { source: "admin_producer_confirmed", at: daysAgo(3) });
    addProduct("p-adm-old", "a", { source: "admin_producer_confirmed", at: daysAgo(15) });
    addProduct("p-adm-null", "a", { source: "admin_producer_confirmed", at: null });
    assertEq((await submit(["p-adm-new"])).orders[0].status, "confirmed", "T18a-3 an admin_producer_confirmed row from 3 days ago is fresh");
    assertManual(await submit(["p-adm-old"]), STALE, "T18a-3 an admin_producer_confirmed row from 15 days ago");
    assertManual(await submit(["p-adm-null"]), STALE, "T18a-3 an admin_producer_confirmed row without a date");
    assertManual(await submit(["p-a", "p-adm-old"]), STALE, "T18a-3 one fresh and one old line in the same order");
    addProduct("p-noprice", "a", { price: null });
    assertManual(await submit(["p-noprice"]), "en vare i bestillingen mangler pris", "T18a-3 a line without a price");
    assertManual(await submit(["p-a", "p-noprice"]), "en vare i bestillingen mangler pris", "T18a-3 one of two lines without a price");
    addProduct("p-zero", "a", { price: 0 });
    assertManual(await submit(["p-zero"]), "en vare i bestillingen mangler pris", "T18a-3 a line with the price 0");
    const NO_MAIL = "kunden ikke har oppgitt en gyldig e-postadresse";
    assertManual(await submit(["p-a"], { buyer_phone: "40000000", contact_consent: true }), NO_MAIL, "T18a-3 only a phone number", 0);
    assertManual(await submit(["p-a"], { buyer_phone: "40000000", buyer_email: "ola@", contact_consent: true }), NO_MAIL, "T18a-3 an address that is not valid", 0);
    db.prepare("INSERT INTO agent_blocklist (identifier_type, identifier_value, reason) VALUES ('email', 'sperret@example.com', 'test')").run();
    assertTrue(blocklist.isBlocked({ email: "Sperret@example.com" }).blocked, "setup: suppressed");
    assertManual(await submit(["p-a"], { buyer_email: "Sperret@example.com", contact_consent: true }), "vi ikke kan sende e-post til kunden", "T18a-3 a suppressed address", 0);
    assertManual(await submit(["p-nocap"]), "du ikke har satt en grense for nye bestillinger per dag", "T18a-3 no daily cap");
    process.env.ORDER_BUYER_RECEIPTS_ENABLED = "0";
    assertManual(await submit(["p-a"]), "kunden ikke kan få bekreftelsen på e-post ennå", "T18a-3 buyer receipts off", 0);
    process.env.ORDER_BUYER_RECEIPTS_ENABLED = "1";
    assertEq((await submit(["p-a"])).orders[0].status, "confirmed", "T18a-3 self-check: with everything back it is confirmed");

    // The exact boundaries, with a fixed clock (the decision itself).
    const NOW = Date.parse("2027-01-15T12:00:00Z");
    const at = (ms: number) => autoMod.decideAutoConfirm("o-fix", { db, now: new Date(ms) });
    const verdict = (d: ReturnType<typeof at>) => (d.confirm ? "ja" : d.block);
    addProduct("p-fix", "cap", { at: sqlTs(NOW - 14 * DAY) });
    const insOrder = (id: string, createdAt: string, status = "pending") => db.prepare(`
      INSERT INTO orders (id, cart_id, agent_id, buyer_ref, status, confirm_token, created_at, updated_at, buyer_email, contact_consent_at)
      VALUES (?, NULL, 'ag-cap', 'b', ?, ?, ?, ?, 'ola@example.com', ?)
    `).run(id, status, `t-${id}`, createdAt, createdAt, createdAt);
    insOrder("o-fix", sqlTs(NOW));
    db.prepare("INSERT INTO order_items (id, order_id, product_id, name_snapshot, qty, unit_price_snapshot, line_total) VALUES ('oi-fix', 'o-fix', 'p-fix', 'Poteter', 1, 30, 30)").run();
    for (const source of ["producer_dashboard", "admin_producer_confirmed"]) {
      db.prepare("UPDATE products SET availability_source = ? WHERE id = 'p-fix'").run(source);
      assertEq([verdict(at(NOW - 1000)), verdict(at(NOW)), verdict(at(NOW + 1000))], ["ja", "ja", "item_not_fresh"], `T18a-3 boundary (${source}): exactly 14 days is fresh, one second more is not`);
    }
    db.prepare("UPDATE products SET availability_source = 'enrichment' WHERE id = 'p-fix'").run();
    assertEq(verdict(at(NOW)), "item_not_fresh", "T18a-3 a scraped row is never enough");
    db.prepare("UPDATE products SET availability_source = 'producer_dashboard', availability = 'out_of_stock' WHERE id = 'p-fix'").run();
    assertEq(at(NOW), { confirm: false, block: "item_not_in_stock", reason: "en vare i bestillingen ikke er merket som på lager" }, "T18a-3 a row that is not in stock");
    db.prepare("UPDATE products SET availability = 'in_stock' WHERE id = 'p-fix'").run();
    db.prepare("UPDATE orders SET contact_consent_at = NULL WHERE id = 'o-fix'").run();
    assertEq(verdict(at(NOW)), "buyer_no_email", "T18a-3 an address without consent does not count");
    db.prepare("UPDATE orders SET contact_consent_at = created_at WHERE id = 'o-fix'").run();
    // The cap counts this order itself; Oslo midnight that day is 23:00Z the day before.
    set("cap", "orders.daily_cap", 3);
    insOrder("o-c1", "2027-01-14 23:00:00", "confirmed");
    insOrder("o-yesterday", "2027-01-14 22:59:59");
    insOrder("o-declined", "2027-01-15 08:00:00", "declined");
    insOrder("o-cancelled", "2027-01-15 08:00:00", "cancelled");
    insOrder("o-c2", "2027-01-15 09:00:00");
    assertEq(verdict(at(NOW)), "ja", "T18a-3 cap 3: this order is the third active one today → yes");
    insOrder("o-c3", "2027-01-15 10:00:00");
    assertEq(at(NOW), { confirm: false, block: "daily_cap_reached", reason: "du har fått flere bestillinger i dag enn grensen du har satt" }, "T18a-3 cap 3: the fourth active one → no");
    db.prepare("UPDATE orders SET status = 'cancelled' WHERE id = 'o-fix'").run();
    assertEq(verdict(at(NOW)), "not_pending", "T18a-3 an order that is no longer pending");

    // ════ T18a-5 ═════════════════════════════════════════════════════════════
    const adminMails = () => mails.filter((m) => m.to === "admin-alerts@example.org").map((m) => m.subject);
    const run = (hours = 1) => quiet(() => followups.processOrderFollowups({ db, now: new Date(Date.now() + hours * 3600_000) }));
    db.prepare("DELETE FROM orders WHERE id LIKE 'o-%'").run();
    failProducerMail = true;
    const f1 = await quiet(() => submit(["p-a"]));
    const f1Id = f1.orders[0].order_id;
    const f1Ref = f1Id.slice(0, 8);
    assertEq([f1.orders[0].status, state(f1Id), !!row(f1Id).notify_failed_at, row(f1Id).notify_sent_at], ["confirmed", ["confirmed", "auto"], true, null], "T18a-5: the order stays confirmed, the failure is recorded");
    assertEq(adminMails(), [`Ordre ${f1Ref}: produsent-e-posten feilet`], "T18a-5: the admin is told as today");
    // A manually confirmed order whose e-mail failed is not retried (as before).
    const manual = await quiet(async () => { process.env[FLAG] = "0"; const r = await submit(["p-a"]); process.env[FLAG] = "1"; return r.orders[0].order_id as string; });
    await actions.applyOrderAction(manual, "confirm", { role: "admin", channel: "admin" }, {});
    failProducerMail = false;
    await settle(); mails.length = 0;
    const r1 = await run();
    assertEq([r1.retried, r1.errors, toProducer().map((m) => m.subject)], [1, 0, [`Ny bestilling, bekreftet automatisk — ${f1Ref}`]], "T18a-5: one retry with the new template, and none for a manually confirmed order");
    assertEq([toProducer()[0]!.text.includes("Jeg kan ikke levere likevel"), /avslå/i.test(toProducer()[0]!.text), !!row(f1Id).notify_sent_at], [true, false, true], "T18a-5: the same content, and the send is recorded");
    mails.length = 0;
    const r2 = await run(200);
    assertEq([r2.retried, mails.filter((m) => m.text.includes(f1Ref)).length, state(f1Id), row(f1Id).reminder_sent_at], [0, 0, ["confirmed", "auto"], null], "T18a-5: never again, and no reminder or cancellation for it");
    failProducerMail = true;
    const f2 = await quiet(() => submit(["p-a"]));
    const f2Ref = f2.orders[0].order_id.slice(0, 8);
    mails.length = 0;
    const r3 = await run();
    await settle();
    assertEq([r3.retried, adminMails(), toProducer().length], [1, [`Ordre ${f2Ref}: nytt forsøk på produsent-e-post feilet`], 1], "T18a-5: a failed retry alerts the admin as today");
    mails.length = 0;
    failProducerMail = false;
    assertEq([(await run()).retried, mails.length], [0, 0], "T18a-5: only one retry, also after it failed");
    {
      // A producer who can no longer get order mail: the alert must not say «venter på bekreftelse».
      const input = cartSvc.buildOrderNotificationInput(f2.orders[0].order_id)!;
      assertEq(input.auto_confirmed, true, "T18a-5: the rebuilt input carries the fact from confirm_source");
      assertTrue(!("auto_confirmed" in cartSvc.buildOrderNotificationInput(manual)!), "T18a-5: … and only then");
      db.prepare("UPDATE agents SET order_notifications_opt_in = 0 WHERE id = 'ag-a'").run();
      await quiet(() => notifySvc.sendOrderNotificationForOrder(input));
      db.prepare("UPDATE agents SET order_notifications_opt_in = 1 WHERE id = 'ag-a'").run();
      const alert = mails.find((m) => m.to === "admin-alerts@example.org")!;
      assertTrue(alert.text.includes("bekreftet automatisk til kjøperen") && !alert.text.includes("venter på bekreftelse"), "T18a-5: the «not sent» alert says what is true for a confirmed order");
    }

    // ════ T18a-6 ═════════════════════════════════════════════════════════════
    const failing = (needle: string) => {
      let hits = 0;
      const p = new Proxy(db, {
        get(t: any, k) {
          if (k === "prepare") return (q: string) => { if (q.includes(needle)) { hits++; throw new Error("disk I/O error"); } return t.prepare(q); };
          const v = t[k];
          return typeof v === "function" ? v.bind(t) : v;
        },
      });
      return { p, hits: () => hits };
    };
    for (const [label, needle] of [
      ["the owner's choice cannot be read", "FROM owner_feature_settings"],
      ["the lines cannot be read", "FROM order_items oi LEFT JOIN products p ON p.id = oi.product_id AND"],
      ["today's orders cannot be read", "SELECT status FROM orders WHERE agent_id = ? AND created_at"],
      ["the action throws", "SELECT id, agent_id, status, cancel_reason, completion_source, pickup_time"],
      ["the action fails in its transaction", "UPDATE orders SET confirm_source"],
    ] as const) {
      const f = failing(needle);
      cartSvc.__setCartTestDb(f.p);
      const r = await quiet(() => submit(["p-a"]));
      cartSvc.__setCartTestDb(db as any);
      assertTrue(f.hits() > 0, `T18a-6 ${label}: self-check: the error was hit`);
      assertManual(r, null, `T18a-6 ${label}`);
    }
    {
      const orig = initMod.__peekDbForTesting();
      const f = failing("agent_blocklist");
      const r = await submit(["p-a"], DEFAULT_CONTACT, { prepay: () => true }); // an order nobody has confirmed
      db.prepare("UPDATE orders SET payment_mode = NULL WHERE id = ?").run(r.orders[0].order_id);
      assertEq(autoMod.decideAutoConfirm(r.orders[0].order_id), { confirm: true }, "T18a-6 the suppression list: setup");
      initMod.__setDbForTesting(f.p as any);
      const d = await quiet(() => autoMod.decideAutoConfirm(r.orders[0].order_id));
      initMod.__setDbForTesting(orig as any);
      assertEq(d, { confirm: false, block: "read_error", reason: null }, "T18a-6 the suppression list cannot be read → manual");
    }
    // The action layer: role, switch, idempotency.
    const p1 = await quiet(async () => { process.env[FLAG] = "0"; const r = await submit(["p-a"]); return r.orders[0].order_id as string; });
    const sys = { role: "system", channel: "system_job" } as const;
    assertEq([(await actions.applyOrderAction(p1, "auto_confirm", sys, {}) as any).status, state(p1)], [409, ["pending", null]], "T18a-6 the action is refused while the flag is off");
    process.env[FLAG] = "1";
    for (const role of ["seller", "buyer", "admin"] as const) {
      assertEq((await actions.applyOrderAction(p1, "auto_confirm", { role, channel: "admin" }, {}) as any).status, 403, `T18a-6 role ${role} cannot use auto_confirm`);
    }
    const first = await actions.applyOrderAction(p1, "auto_confirm", sys, { idempotencyKey: `auto_confirm:${p1}` });
    await settle(); mails.length = 0;
    const second = await actions.applyOrderAction(p1, "auto_confirm", sys, { idempotencyKey: `auto_confirm:${p1}` });
    await settle();
    assertEq([(first as any).replayed, (second as any).replayed, mails.length], [false, true, 0], "T18a-6 the same key again is a replay without e-mails");

    // ════ pages ══════════════════════════════════════════════════════════════
    const getPage = (token: string): string => {
      const layer = (cartRoutes.producerOrderRouter as any).stack.find((l: any) => l.route?.path === "/:token" && l.route.methods.get);
      let out = "";
      const res: any = { status() { return res; }, setHeader() { return res; }, send(b: string) { out = b; return res; } };
      layer.route.stack.slice(-1)[0].handle({ params: { token }, query: {}, headers: {} }, res);
      return out;
    };
    const token = row(okId).confirm_token as string;
    const fixedNow = new Date();
    const strip = (h: string) => h.replace(/name="idem" value="[^"]+"/g, "IDEM").replace(/min="[^"]+"/g, "MIN");
    const pages: Record<string, () => string> = {
      "«Mine ordrer»": () => view.renderOrderRow(view.getOwnerOrder("ag-a", okId, db)!, { postTo: "/x", open: true, now: fixedNow, t12: true }),
      "the compact page": () => view.renderTokenOrderPage(view.getOwnerOrderByToken(token, db)!, "/x", "", "", fixedNow, true),
      "the old order page": () => getPage(token),
    };
    for (const [name, render] of Object.entries(pages)) {
      db.prepare("UPDATE orders SET confirm_source = 'auto' WHERE id = ?").run(okId);
      const withBadge = strip(render());
      db.prepare("UPDATE orders SET confirm_source = NULL WHERE id = ?").run(okId);
      const without = strip(render());
      assertEq([withBadge.split("Bekreftet automatisk").length - 1, without.includes("Bekreftet automatisk")], [1, false], `page ${name}: the badge only with confirm_source auto`);
      const snippet = /\n    <(span class="mo-pick-line"><span class="mo-badge mo-ok">Bekreftet automatisk<\/span><\/span|div class="status-line">Bekreftet automatisk<\/div)>/;
      assertTrue(withBadge.replace(snippet, "") === without, `page ${name}: nothing else differs`);
    }
    db.prepare("UPDATE orders SET confirm_source = 'auto' WHERE id = ?").run(okId);

    // ════ T18a-7 ═════════════════════════════════════════════════════════════
    mails.length = 0;
    const cd = await actions.applyOrderAction(okId, "cannot_deliver", { role: "seller", channel: "producer_page" }, { cancelDetail: "cannot_deliver" });
    await settle();
    const oc = row(okId);
    assertEq([cd.success, oc.status, oc.cancel_reason, oc.cancel_detail, oc.confirm_source], [true, "cancelled", "producer_cancelled", "cannot_deliver", "auto"], "T18a-7: «Kan ikke levere» cancels an automatically confirmed order");
    assertEq(toBuyer().map((m) => m.subject), [`Bestillingen er kansellert (${okRef})`], "T18a-7: the buyer is told at once");
    const bc = (await submit(["p-a"])).orders[0].order_id as string;
    mails.length = 0;
    await actions.applyOrderAction(bc, "cancel", { role: "buyer", channel: "web" }, {});
    await settle();
    assertTrue(toProducer()[0]!.text.includes("etter at den ble bekreftet automatisk.") && !toProducer()[0]!.text.includes("du bekreftet"), "T18a-7: the buyer's cancellation notice does not say that the producer confirmed it");

    // ════ T18b-1: the safety net ═════════════════════════════════════════════
    const alerts = () => mails.filter((m) => m.to === "admin-alerts@example.org");
    const stamps = (id: string) => { const r = row(id); return [!!r.notify_sent_at, !!r.notify_failed_at, !!r.notify_retried_at]; };
    const buyerStamps = (id: string) => { const r = row(id); return [!!r.buyer_confirm_failed_at, !!r.buyer_confirm_retried_at]; };
    const clear = () => { mails.length = 0; };
    /** One run at `hours` from now; only what this run sent. */
    const runAt = async (hours: number) => { clear(); const r = await run(hours); await settle(); return r; };
    const newOrder = async (): Promise<string> => (await quiet(() => submit(["p-a"]))).orders[0].order_id;
    /** As after a restart between the confirmation and the send: no stamps. */
    const unstamp = (id: string) => db.prepare("UPDATE orders SET notify_sent_at = NULL, notify_failed_at = NULL, notify_retried_at = NULL WHERE id = ?").run(id);
    const manualOrder = async (): Promise<string> => {
      process.env[FLAG] = "0";
      const id = await newOrder();
      process.env[FLAG] = "1";
      await actions.applyOrderAction(id, "confirm", { role: "seller", channel: "producer_page" }, {});
      await settle();
      return id;
    };
    const reset = () => {
      db.prepare("UPDATE orders SET status = 'cancelled' WHERE status IN ('pending', 'confirmed', 'ready')").run();
      failProducerMail = false; failReceipt = false; clear();
    };
    const optIn = (v: 0 | 1) => db.prepare("UPDATE agents SET order_notifications_opt_in = ? WHERE id = 'ag-a'").run(v);
    const NOT_TOLD = (id: string) => `Ordre ${id.slice(0, 8)}: produsenten har ikke fått beskjed`;
    const RETRY_FAILED = (id: string) => `Ordre ${id.slice(0, 8)}: nytt forsøk på produsent-e-post feilet`;
    const BUYER_FAILED = (id: string) => `Ordre ${id.slice(0, 8)}: kjøperen har ikke fått bekreftelsen`;

    // T18b1-1, T18b1-4 and T18b1-5: the automatic close.
    reset();
    process.env.ORDER_AUTOCOMPLETE_ENABLED = "1";
    process.env.ORDER_AUTOCOMPLETE_SINCE = "2020-01-01T00:00:00Z";
    {
      const told = await newOrder();
      const untold = await newOrder();
      const untoldReady = await newOrder();
      const plainUntold = await manualOrder();
      for (const id of [untold, untoldReady, plainUntold]) unstamp(id);
      db.prepare("UPDATE orders SET notify_retried_at = datetime('now') WHERE id IN (?, ?)").run(untold, untoldReady); // the one attempt is spent
      db.prepare("UPDATE orders SET status = 'ready' WHERE id = ?").run(untoldReady);
      const due = (h: number) => followups.listAutoCompleteDue(db, new Date(Date.now() + h * 3600_000)).map((o) => o.id).sort();
      assertEq(due(71), [], "T18b1-4: nothing is due before the deadline");
      assertEq(due(24 * 30), [told, plainUntold].sort(), "T18b1-1/5: the selection leaves out only the automatic orders without notify_sent_at");
      const r = await runAt(24 * 30);
      assertEq([r.auto_completed, r.errors], [2, 0], "T18b1-1: the job closes two orders");
      assertEq([row(told).status, row(told).completion_source], ["completed", "auto"], "T18b1-4: an automatic order the producer was told about is closed like any other");
      assertEq([row(plainUntold).status, row(plainUntold).completion_source], ["completed", "auto"], "T18b1-1/5: an ordinary confirmed order without notify_sent_at is closed as before");
      assertEq([row(untold).status, row(untoldReady).status], ["confirmed", "ready"], "T18b1-1: an automatic order the producer was never told about stays open");
    }
    delete process.env.ORDER_AUTOCOMPLETE_ENABLED;
    delete process.env.ORDER_AUTOCOMPLETE_SINCE;

    // T18b1-2: a restart before the send → sent, no alert. Also with the flag off afterwards.
    reset();
    {
      const id = await newOrder();
      unstamp(id);
      db.prepare("UPDATE orders SET created_at = '2027-03-01 10:00:00' WHERE id = ?").run(id);
      const at = async (iso: string) => { clear(); const r = await quiet(() => followups.processOrderFollowups({ db, now: new Date(iso) })); await settle(); return r; };
      assertEq([(await at("2027-03-01T11:00:00Z")).retried, mails.length, stamps(id)], [0, 0, [false, false, false]], "T18b1-2: not before the order is older than one hour");
      process.env[FLAG] = "0";
      assertEq([(await at("2027-03-01T11:00:01Z")).retried, mails.map((m) => m.subject), stamps(id)],
        [1, [`Ny bestilling, bekreftet automatisk — ${id.slice(0, 8)}`], [true, false, true]], "T18b1-2 restart: the same e-mail is sent once, without an alert, also with the flag off");
      process.env[FLAG] = "1";
      assertEq([(await at("2027-03-09T11:00:00Z")).retried, mails.length], [0, 0], "T18b1-2 restart: a second run sends nothing");
    }
    // A restart, and the attempt fails.
    reset();
    {
      const id = await newOrder();
      unstamp(id);
      failProducerMail = true;
      assertEq([(await runAt(2)).retried, toProducer().length, alerts().map((m) => m.subject), stamps(id)], [1, 1, [RETRY_FAILED(id)], [false, false, true]], "T18b1-2 restart, then a failed attempt: one alert");
      assertEq([(await runAt(3)).retried, mails.length], [0, 0], "T18b1-2 restart, then a failed attempt: a second run gives nothing");
    }
    // Skipped at the submit, and still skipped.
    reset();
    {
      const id = await newOrder();
      unstamp(id);
      optIn(0);
      clear();
      await quiet(() => notifySvc.sendOrderNotificationForOrder(cartSvc.buildOrderNotificationInput(id)!));
      assertEq([alerts().length, stamps(id)], [1, [false, false, false]], "T18b1-2 skipped: setup: the first skip alerts as today and leaves no stamp");
      await runAt(2);
      assertEq([toProducer().length, alerts().map((m) => m.subject), stamps(id)], [0, [NOT_TOLD(id)], [false, false, true]], "T18b1-2 skipped: one alert from the attempt");
      assertEq(alerts()[0]!.text, `Ordre ${id} (produsent Gård a, ag-a) er bekreftet automatisk til kjøperen, men produsenten har ikke fått beskjed om den.\n` +
        "E-posten ble ikke sendt ved nytt forsøk, fordi produsenten ikke kan motta bestillinger på e-post nå.\nIngen flere forsøk. Kontakt produsenten direkte.", "T18b1-2 skipped: the alert text");
      await runAt(3);
      assertEq(mails.length, 0, "T18b1-2 skipped: a second run gives nothing");
      optIn(1);
      await runAt(4);
      assertEq(mails.length, 0, "T18b1-2 skipped: at most one attempt, also when the producer can receive again");
    }
    // Failed at the submit; then failed again, or skipped.
    for (const second of ["failed", "skipped"] as const) {
      reset();
      failProducerMail = true;
      const id = await newOrder();
      assertEq([alerts().length, stamps(id)], [1, [false, true, false]], `T18b1-2 failed, then ${second}: setup: the first failure alerts as today`);
      if (second === "skipped") optIn(0);
      await runAt(2);
      assertEq([alerts().map((m) => m.subject), stamps(id)], [[second === "failed" ? RETRY_FAILED(id) : NOT_TOLD(id)], [false, true, true]], `T18b1-2 failed, then ${second}: one alert`);
      await runAt(3);
      assertEq(mails.length, 0, `T18b1-2 failed, then ${second}: a second run gives nothing`);
      optIn(1);
    }
    // The e-mail cannot be built: still one alert.
    reset();
    {
      const id = await newOrder();
      unstamp(id);
      db.prepare("UPDATE orders SET confirm_token = NULL WHERE id = ?").run(id);
      await runAt(2);
      assertEq([alerts().map((m) => m.subject), alerts()[0]?.text.includes("på grunn av en teknisk feil")], [[NOT_TOLD(id)], true], "T18b1-2: an e-mail that cannot be built gives one alert");
      await runAt(3);
      assertEq(mails.length, 0, "T18b1-2: … and only one");
    }
    // Two orders in one run; the second is cancelled while the first is sent.
    reset();
    {
      const ids = [await newOrder(), await newOrder()];
      ids.forEach(unstamp);
      clear();
      const p = followups.processOrderFollowups({ db, now: new Date(Date.now() + 2 * 3600_000) }); // runs to its first await
      const other = ids.find((id) => !row(id).notify_retried_at)!;
      db.prepare("UPDATE orders SET status = 'cancelled' WHERE id = ?").run(other);
      await p;
      assertEq([toProducer().length, alerts().length, stamps(other)], [1, 0, [false, false, false]], "T18b1-2: an order cancelled meanwhile is not announced");
    }

    // T18b1-3: the buyer's confirmation.
    reset();
    failReceipt = "result";
    {
      const id = await newOrder();
      assertEq([state(id), buyerStamps(id), alerts().length], [["confirmed", "auto"], [true, false], 0], "T18b1-3: a failure is recorded, without an alert; the order stays confirmed");
      failReceipt = false;
      process.env[FLAG] = "0";
      const r = await runAt(1);
      process.env[FLAG] = "1";
      assertEq([r.receipts_retried, mails.map((m) => [m.to, m.subject]), buyerStamps(id)], [1, [["ola@example.com", `Bestillingen din hos Gård a er bekreftet (${id.slice(0, 8)})`]], [true, true]], "T18b1-3 failed, then sent: the same confirmation once, also with the flag off");
      assertEq([(await runAt(2)).receipts_retried, mails.length], [0, 0], "T18b1-3 failed, then sent: a second run sends nothing");
    }
    for (const how of ["result", "throw"] as const) {
      reset();
      failReceipt = how;
      const id = await newOrder();
      const logged: string[] = [];
      console.error = (...a: unknown[]) => { logged.push(a.map(String).join(" ")); };
      clear();
      await followups.processOrderFollowups({ db, now: new Date(Date.now() + 3600_000) });
      console.error = prevErr;
      assertEq([toBuyer().length, alerts().map((m) => m.subject), buyerStamps(id)], [1, [BUYER_FAILED(id)], [true, true]], `T18b1-3 failed twice (${how}): one alert`);
      assertEq(alerts()[0]!.text, `Ordre ${id} (produsent ag-a) er bekreftet automatisk, men e-posten med bekreftelsen til kjøperen kunne ikke sendes, heller ikke ved nytt forsøk.\nIngen flere forsøk. Kontakt kjøperen direkte.`, `T18b1-3 failed twice (${how}): the alert text`);
      assertTrue(logged.length > 0 && !/ola@example\.com/.test(logged.join("\n") + alerts().map((m) => m.subject + m.text + m.html).join("\n")), `T18b1-3 failed twice (${how}): the buyer's address is in neither the log nor the alert`);
      await runAt(2);
      assertEq(mails.length, 0, `T18b1-3 failed twice (${how}): a second run gives nothing`);
    }
    for (const [label, before, after] of [
      ["receipts off", () => { process.env.ORDER_BUYER_RECEIPTS_ENABLED = "0"; }, () => { process.env.ORDER_BUYER_RECEIPTS_ENABLED = "1"; }],
      ["no address", (id: string) => { db.prepare("UPDATE orders SET buyer_email = NULL WHERE id = ?").run(id); db.prepare("UPDATE carts SET buyer_email = NULL WHERE id = (SELECT cart_id FROM orders WHERE id = ?)").run(id); }, () => { /* the row is done */ }],
      ["suppressed", () => { db.prepare("INSERT INTO agent_blocklist (identifier_type, identifier_value, reason) VALUES ('email', 'ola@example.com', 'test')").run(); }, () => { db.prepare("DELETE FROM agent_blocklist WHERE identifier_value = 'ola@example.com'").run(); }],
    ] as Array<[string, (id: string) => void, () => void]>) {
      reset();
      const id = await newOrder();
      before(id);
      clear();
      const direct = await receiptSvc.sendBuyerOrderReceipt(id, "confirmed");
      assertEq([direct, mails.length, buyerStamps(id)], ["skipped", 0, [false, false]], `T18b1-3 skipped (${label}): no failure is recorded`);
      db.prepare("UPDATE orders SET buyer_confirm_failed_at = datetime('now') WHERE id = ?").run(id);
      await runAt(1);
      assertEq([mails.length, buyerStamps(id)], [0, [true, true]], `T18b1-3 skipped at the retry (${label}): no e-mail and no alert`);
      after();
    }
    reset();
    failReceipt = "result";
    {
      const id = await newOrder();
      await quiet(() => actions.applyOrderAction(id, "cancel", { role: "buyer", channel: "web" }, {}));
      await settle();
      failReceipt = false;
      await runAt(1);
      assertEq([row(id).status, mails.length, buyerStamps(id)], ["cancelled", 0, [true, false]], "T18b1-3: no retry for an order that is no longer confirmed");
      const other = await newOrder();
      failReceipt = "result";
      for (const event of ["submitted", "declined", "cancelled"] as const) await quiet(() => receiptSvc.sendBuyerOrderReceipt(other, event));
      assertEq(buyerStamps(other), [false, false], "T18b1-3: only the confirmation is ever recorded");
      db.prepare("UPDATE orders SET buyer_confirm_failed_at = datetime('now'), payment_mode = 'prepay' WHERE id = ?").run(other);
      unstamp(other);
      await runAt(2);
      assertEq([mails.length, stamps(other), buyerStamps(other)], [0, [false, false, false], [true, false]], "T18b1-2/3: a prepay order is left alone");
    }

    // T18b1-5: confirm_source NULL, everything failing.
    reset();
    failReceipt = "result";
    {
      const confirmed = await manualOrder();
      assertEq([state(confirmed), buyerStamps(confirmed)], [["confirmed", null], [false, false]], "T18b1-5: a failed confirmation of an ordinary order is not recorded");
      unstamp(confirmed);
      process.env[FLAG] = "0";
      const pending = await newOrder();
      process.env[FLAG] = "1";
      unstamp(pending);
      const r = await runAt(500);
      assertEq([r.retried, r.receipts_retried, r.reminders_sent, r.cancelled, mails.length, stamps(confirmed), stamps(pending), row(pending).status],
        [0, 0, 0, 0, 0, [false, false, false], [false, false, false], "pending"], "T18b1-5: ordinary orders without stamps are left alone");
      db.prepare("UPDATE orders SET notify_failed_at = datetime('now') WHERE id IN (?, ?)").run(confirmed, pending);
      optIn(0);
      const r2b = await runAt(1);
      optIn(1);
      assertEq([r2b.retried, mails.length, stamps(confirmed), stamps(pending)], [1, 0, [false, true, false], [false, true, true]], "T18b1-5: a skipped retry of an ordinary pending order gives no alert, as before");
    }
    reset();

    // ════ T18b-3a: the guard (3 of the last 10 cancelled by the producer) ════
    {
      const guard = require("./order-auto-confirm-guard") as typeof import("./order-auto-confirm-guard");
      const adminOrders = require("../routes/admin-orders") as typeof import("../routes/admin-orders");
      const T0 = Date.now();
      const hoursAgo = (h: number) => sqlTs(T0 - h * 3600_000);
      let g = 0;
      /** An automatically confirmed order of `a`, created `h` hours ago. */
      const auto = (h: number, status = "confirmed", reason: string | null = null, a = "a", source: string | null = "auto") => {
        const id = `guard-${++g}`;
        db.prepare(`INSERT INTO orders (id, agent_id, buyer_ref, status, fulfilment, confirm_token, cancel_reason, confirm_source, notify_sent_at, buyer_name, buyer_email, created_at, updated_at)
                    VALUES (?, ?, ?, ?, 'pickup', ?, ?, ?, ?, 'Kari Kjøper', 'kari@example.com', ?, ?)`)
          .run(id, `ag-${a}`, `b-${id}`, status, `c-${id}`, reason, source, hoursAgo(h), hoursAgo(h), hoursAgo(h));
        return id;
      };
      const mine = (h: number, a = "a") => auto(h, "cancelled", "producer_cancelled", a);
      const clean = () => {
        db.prepare("DELETE FROM orders").run();
        db.prepare("DELETE FROM order_auto_confirm_guard").run();
        clear();
      };
      const at = (h = 0) => ({ db, now: new Date(T0 + h * 3600_000) });
      const q = (a = "a", h = 0) => guard.autoConfirmGuardFor(`ag-${a}`, at(h));
      const guardRow = (a = "a") => db.prepare("SELECT kept_at, alerted_at FROM order_auto_confirm_guard WHERE agent_id = ?").get(`ag-${a}`) as any ?? null;
      const TEXT = (n: number, m: number) => `Du har kansellert ${n} av de siste ${m} bestillingene som ble bekreftet automatisk. Vil du heller bekrefte hver bestilling selv?`;

      // T18b3a-1: the rule.
      db.pragma("foreign_keys = OFF");
      clean();
      assertEq(q(), null, "T18b3a-1: no orders → nothing to ask");
      for (let i = 0; i < 8; i++) auto(20 + i);
      mine(10); mine(9);
      assertEq(q(), null, "T18b3a-1: 2 of 10 → nothing to ask");
      mine(8);
      assertEq(q(), { cancelled: 3, of: 10 }, "T18b3a-1: 3 of the last 10 → ask");
      for (let i = 0; i < 7; i++) auto(5 - i * 0.1);
      assertEq(q(), { cancelled: 3, of: 10 }, "T18b3a-1: still 3 of the last 10");
      auto(1);
      assertEq(q(), null, "T18b3a-1: the 11th newest does not count");
      clean();
      for (const h of [719, 718, 717]) mine(h);
      assertEq([q(), q("a", 2)], [{ cancelled: 3, of: 3 }, { cancelled: 3, of: 3 }].map((x, i) => i === 0 ? x : null), "T18b3a-1: older than 30 days does not count");
      clean();
      mine(3); mine(2);
      for (const [s, r] of [["cancelled", "buyer_cancelled"], ["cancelled", "no_show"], ["declined", null], ["completed", null]] as const) auto(1, s, r);
      auto(1, "cancelled", "producer_cancelled", "a", null);
      mine(1, "b");
      assertEq(q(), null, "T18b3a-1: other reasons, manually confirmed orders and other producers do not count");
      clean();
      {
        // Through the real flow: submit, confirmed automatically, «Jeg kan ikke levere likevel».
        for (let i = 0; i < 3; i++) {
          const id = await newOrder();
          assertEq(state(id), ["confirmed", "auto"], `T18b3a-1: real order ${i + 1} is confirmed automatically`);
          await actions.applyOrderAction(id, "cannot_deliver", { role: "seller", channel: "producer_page" }, { cancelDetail: "cannot_deliver" });
        }
        await settle();
        assertEq(guard.autoConfirmGuardFor("ag-a", { db }), { cancelled: 3, of: 3 }, "T18b3a-1: three real cancellations → ask");
      }

      // T18b3a-2: off means as before; nothing is read with the flag off.
      clean();
      const five = (a = "a") => { for (const h of [5, 4, 3]) mine(h, a); auto(2, "confirmed", null, a); auto(1, "confirmed", null, a); };
      five(); five("nocap");
      process.env[FLAG] = "0";
      {
        const f = failing("SELECT");
        assertEq([guard.autoConfirmGuardFor("ag-a", { db: f.p }), guard.claimAutoConfirmGuardAlerts({ db: f.p }), f.hits()], [null, [], 0], "T18b3a-2: flag off → nothing, and nothing is read");
      }
      process.env[FLAG] = "1";
      entry.status = "coming_soon";
      assertEq([q(), guard.claimAutoConfirmGuardAlerts(at())], [null, []], "T18b3a-2: «Kommer snart» → nothing");
      entry.status = "live";
      set("a", KEY, false);
      assertEq([q(), guard.keepAutoConfirm("ag-a", at()), guardRow()], [null, false, null], "T18b3a-2: the owner has it off → nothing, nothing written");
      set("a", KEY, true);
      {
        const f = failing("order_auto_confirm_guard");
        assertEq([await quiet(() => guard.autoConfirmGuardFor("ag-a", { db: f.p })), f.hits()], [null, 1], "T18b3a-2: a read error → no question");
      }

      // T18b3a-4: the admin is told exactly once, without buyer data.
      const r1 = await runAt(0);
      const a1 = alerts();
      assertEq([r1.guard_alerts, r1.errors, a1.map((m) => m.subject).sort()], [2, 0, ["Gård a", "Gård nocap"].map((n) => `${n} kansellerer mange automatisk bekreftede bestillinger`)], "T18b3a-4: one alert per producer");
      assertTrue(a1.every((m) => m.text.includes("har kansellert 3 av de siste 5 bestillingene") && !/kari/i.test(m.subject + m.text + m.html)), "T18b3a-4: the numbers, no buyer data");
      mine(0.5);
      assertEq([(await runAt(1)).guard_alerts, (await runAt(2)).guard_alerts, alerts().length], [0, 0, 0], "T18b3a-4: later runs and another cancellation → no new alert");

      // T18b3a-3: «Behold automatisk».
      assertEq([guard.keepAutoConfirm("ag-a", at(0.1)), q(), guard.keepAutoConfirm("ag-a", at(0.1))], [true, null, false], "T18b3a-3: kept → the question is gone");
      assertTrue(q("nocap") !== null, "T18b3a-3: another producer's question stands");
      auto(-1); mine(-2); mine(-3);
      assertEq(q("a", 4), null, "T18b3a-3: two cancellations after the answer → not yet");
      mine(-4);
      assertEq(q("a", 5), { cancelled: 3, of: 4 }, "T18b3a-3: a new series is asked about again, counting only what came after the answer");
      assertEq([(await runAt(5)).guard_alerts, (await runAt(6)).guard_alerts], [1, 0], "T18b3a-3/4: and the admin is told once more");

      // N1: the owner answered before the admin was told; a new series is still reported.
      clean();
      five();
      assertEq([guard.keepAutoConfirm("ag-a", at()), (await runAt(0)).guard_alerts, guardRow()?.alerted_at], [true, 0, null], "T18b3a-4: answered before the job ran → no alert for that series");
      for (const h of [-1, -2, -3]) mine(h);
      assertEq([(await runAt(4)).guard_alerts, (await runAt(5)).guard_alerts], [1, 0], "T18b3a-4: … and one alert for the next series");
      // N4: locked on by the admin → the owner cannot answer, so no question.
      clean();
      five();
      db.prepare("UPDATE owner_feature_settings SET admin_locked = 1 WHERE subject_id = 'ag-a' AND key = ?").run(KEY);
      assertEq([rs.featureValue("rfb", "ag-a", KEY, { db }), q()], [true, null], "T18b3a-2: locked on by the admin → no question");
      db.prepare("UPDATE owner_feature_settings SET admin_locked = 0 WHERE subject_id = 'ag-a' AND key = ?").run(KEY);
      assertTrue(q() !== null, "T18b3a-2: unlocked → the question again");

      // The pages, over HTTP.
      clean();
      five();
      const http = require("http") as typeof import("http");
      const express = require("express");
      const ownerOrders = require("../routes/owner-orders") as typeof import("../routes/owner-orders");
      const ownerFeatures = require("../routes/owner-features") as typeof import("../routes/owner-features");
      await ownerOrders.ownerOrdersLimiter.resetKey("127.0.0.1");
      ownerFeatures.__resetOwnerFeaturesRateLimitForTesting();
      const cookie = (a: string) => {
        db.prepare("INSERT INTO magic_links (id, email, token, agent_id, used, expires_at) VALUES (?, ?, ?, ?, 1, datetime('now', '+1 day'))").run(`ml-${a}`, `${a}@farm.example.no`, `tok-guard-${a}`, `ag-${a}`);
        return `rfb_owner_session=tok-guard-${a}`;
      };
      const A = cookie("a"), B = cookie("b");
      const app = express();
      app.use("/", ownerFeatures.default);
      app.use("/", ownerOrders.default);
      const server = http.createServer(app);
      await new Promise<void>((ok) => server.listen(0, "127.0.0.1", () => ok()));
      try {
        const call = async (method: string, path: string, ck: string | null, form?: Record<string, string>, headers: Record<string, string> = {}) => {
          const res = await fetch(`http://127.0.0.1:${(server.address() as any).port}${path}`, {
            method, redirect: "manual", headers: { ...(ck ? { cookie: ck } : {}), ...headers }, ...(form ? { body: new URLSearchParams(form) } : {}),
          });
          return { status: res.status, location: res.headers.get("location"), html: await res.text() };
        };
        const ORD = "/eier/ag-a/ordrer", VALG = "/eier/ag-a/valg", KEEP = `${VALG}/behold-automatisk`;
        const pages = async () => [(await call("GET", ORD, A)).html, (await call("GET", VALG, A)).html];
        const shows = (h: string) => [h.split("data-auto-confirm-guard=").length - 1, h.includes(TEXT(3, 5)), h.includes(">Bekreft selv i stedet</button>"), h.includes(">Behold automatisk</button>")];
        const YES = [1, true, true, true], NO = [0, false, false, false];
        const both = await pages();
        assertEq(both.map(shows), [YES, YES], "T18b3a-3: the question stands on «Mine ordrer» and on the row in «Mine valg»");
        process.env[FLAG] = "0";
        assertEq((await pages()).map(shows), [NO, NO], "T18b3a-2: flag off → no question on either page");
        process.env[FLAG] = "1";

        const cross = await call("POST", KEEP, A, { fra: "valg" }, { origin: "https://evil.example", "sec-fetch-site": "cross-site" });
        const refused = [(await call("POST", KEEP, null, { fra: "valg" })).status, (await call("POST", KEEP, B, { fra: "valg" })).status, cross.status];
        db.prepare("UPDATE agents SET claimed_at = NULL, is_verified = 0 WHERE id = 'ag-a'").run();
        refused.push((await call("POST", KEEP, A, { fra: "valg" })).status);
        db.prepare("UPDATE agents SET claimed_at = '2026-10-01T00:00:00.000Z', is_verified = 1 WHERE id = 'ag-a'").run();
        assertEq([refused, guardRow()], [[401, 403, 403, 403], null], "T18b3a-3: no session, another producer, another site, unverified owner → refused, nothing written");

        const kept = await call("POST", KEEP, A, { fra: "ordrer" });
        assertEq([kept.status, kept.location], [303, `${ORD}?done=automatisk`], "T18b3a-3: «Behold automatisk» goes back to «Mine ordrer»");
        const after = (await call("GET", kept.location!, A)).html;
        assertEq([after.includes("Bestillinger bekreftes fortsatt automatisk."), ...(await pages()).map(shows)], [true, NO, NO], "T18b3a-3: it says so, and the question is gone on both pages");
        db.prepare("UPDATE order_auto_confirm_guard SET kept_at = NULL").run();
        const keptValg = await call("POST", KEEP, A, { fra: "https://evil.example" });
        assertTrue(keptValg.status === 303 && keptValg.location!.startsWith(`${VALG}?`) && keptValg.location!.includes("melding=automatisk_beholdt"), "T18b3a-3: any other `fra` goes back to «Mine valg»");
        assertEq((await call("POST", KEEP, A, { fra: "valg" })).location!.includes("melding=ingen_endring"), true, "T18b3a-3: a second answer changes nothing");

        // «Bekreft selv i stedet»: exactly the form on the page.
        db.prepare("DELETE FROM order_auto_confirm_guard").run();
        const form = /<form method="post" action="([^"]+)"[^>]*>((?:<input[^>]*>)*)<button[^>]*>Bekreft selv i stedet/.exec((await pages())[0]!)!;
        const fields = Object.fromEntries([...form[2]!.matchAll(/name="([^"]+)" value="([^"]*)"/g)].map((m) => [m[1]!, m[2]!]));
        const off = await call("POST", form[1]!, A, fields);
        assertEq([off.status, /endret=\d+/.test(off.location!), rs.featureValue("rfb", "ag-a", KEY, { db }), q()], [303, true, false, null], "T18b3a-3: «Bekreft selv i stedet» switches the choice off, in the change log with «Angre»");
        set("a", KEY, true);
      } finally {
        await new Promise<void>((ok) => { server.close(() => ok()); (server as any).closeAllConnections?.(); });
      }

      // T18b3a-5: the numbers in GET /admin/orders/pilot-status.
      clean();
      auto(1); auto(2, "completed"); mine(3); auto(4, "cancelled", "buyer_cancelled"); auto(5, "cancelled", "no_show", "b"); auto(6, "cancelled", "legacy");
      auto(7, "cancelled", "producer_cancelled", "a", null); mine(24 * 31);
      const prevKey = process.env.ADMIN_KEY;
      process.env.ADMIN_KEY = "guard-test-key";
      try {
        const layer = (adminOrders.default as any).stack.find((l: any) => l.route?.path === "/pilot-status");
        let status = 200, body: any = null;
        const res: any = { status(c: number) { status = c; return res; }, json(b: any) { body = b; return res; }, setHeader() { return res; } };
        layer.route.stack.slice(-1)[0].handle({ query: {}, headers: { "x-admin-key": "guard-test-key" }, get: () => "guard-test-key" }, res);
        assertEq([status, body?.auto_confirm], [200, { enabled: true, window_days: 30, confirmed: 6, cancelled: { producer: 1, buyer: 1, no_show: 1, other: 1 } }], "T18b3a-5: pilot-status counts them");
      } finally {
        if (prevKey === undefined) delete process.env.ADMIN_KEY; else process.env.ADMIN_KEY = prevKey;
      }

      // T18b3a-6 (N1): a producer who can take prepayment is never bound without notice.
      clean();
      const pay = require("./payment-service") as typeof import("./payment-service");
      assertEq(state(await newOrder()), ["confirmed", "auto"], "T18b3a-6: setup: without prepayment the order is confirmed");
      db.prepare("INSERT INTO payment_accounts (id, agent_id, livemode, stripe_account_id, charges_enabled, details_submitted) VALUES ('pa-guard', 'ag-a', 0, 'acct_guard', 1, 1)").run();
      pay.recordProducerTermsAcceptance(db, "ag-a", "trader");
      process.env.PAYMENTS_ALLOWED_AGENT_IDS = "ag-a";
      process.env.PAYMENTS_ENABLED = "1";
      assertTrue(pay.canProducerTakePrepayment(db, "ag-a"), "T18b3a-6: setup: the producer can take prepayment");
      assertEq(autoMod.autoConfirmOffered("ag-a", [{ product_id: "p-a", price: 30 }], { db }), false, "T18b3a-6: the buyer gets no notice");
      assertManual(await submit(["p-a"]), null, "T18b3a-6: pay at pickup → an ordinary request");
      delete process.env.PAYMENTS_ENABLED;
      delete process.env.PAYMENTS_ALLOWED_AGENT_IDS;
      db.pragma("foreign_keys = ON");
      clean();
    }
  } catch (err: any) {
    failed++;
    failures.push("✗ unexpected error: " + String(err?.stack || err?.message || err));
    if (log) console.log(failures[failures.length - 1]);
  } finally {
    console.error = prevErr;
    entry.status = prevStatus;
    cartSvc.__setCartTestDb(null);
    trustSvc.__setTrustEventTestDb(null);
    notifySvc.__setOrderNotifyTestDb(null);
    notifySvc.__setOrderNotifySendForTesting(null);
    receiptSvc.__setBuyerReceiptTestDb(null);
    receiptSvc.__setBuyerReceiptSendForTesting(null);
    capSvc.__setOrderCapNoticeTestDb(null);
    initMod.__setDbForTesting(prevDb as any);
    for (const k of ENV_KEYS) { if (prevEnv[k] === undefined) delete process.env[k]; else process.env[k] = prevEnv[k]; }
    db.close();
  }
  return { passed, failed, failures };
}

if (require.main === module) {
  runOrderAutoConfirmTests({ log: true }).then((r) => {
    console.log(`\norder-auto-confirm: ${r.passed} passed, ${r.failed} failed`);
    process.exit(r.failed ? 1 : 0);
  });
}
