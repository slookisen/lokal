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
    "ORDER_CAP_PRODUCER_CEILING_PER_DAY", "PAYMENTS_ENABLED", "ORDER_NOTIFY_EMAIL_VERSION", "OWNER_FEATURES_ALLOWED_SUBJECTS",
    "OWNER_FEATURE_TIERS", "OWNER_BETA_MODE", "STOCK_SOFT_EXPIRY_ENABLED", "SUPPLY_GRAPH_STALE_DAYS", "SUPPLY_GRAPH_HARD_STALE_DAYS",
    "ORDER_AUTOCOMPLETE_ENABLED", "ORDER_CANCEL_DETAIL_RECEIPT_ENABLED", "ORDER_MESSAGES_ENABLED", "RFB_DISABLE_ORDER_FOLLOWUPS",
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
      return { success: true, messageId: "stub" };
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
      assertTrue(s.includes("Kan ikke levere") && s.includes(`/produsent/ordre/${row(okId).confirm_token}/kompakt`) && s.includes("Se bestillingen"), `T18a-2: the ${part} has the order link and «Kan ikke levere»`);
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
    assertEq([toProducer()[0]?.subject, /avslår du ordren/.test(toProducer()[0]!.html + toProducer()[0]!.text), toProducer()[0]!.text.includes("Kan ikke levere")],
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
    assertEq([toProducer()[0]!.text.includes("Kan ikke levere"), /avslå/i.test(toProducer()[0]!.text), !!row(f1Id).notify_sent_at], [true, false, true], "T18a-5: the same content, and the send is recorded");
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
