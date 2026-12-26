/**
 * rfb-ordreside-v2.test.ts — A2A dev-request
 * 2026-12-26-rfb-gamle-sider-nytt-design, N1: the buyer's order page in the
 * look of the new pages.
 *
 *   o1  switch off: nothing of the new look, on any status.
 *   o2  switch on: the same status, title, robots and headers; no address in the head.
 *   o3  every sentence, link, form, field and button is still there; no word is new.
 *   o4  the buyer's key only where it was: in the forms.
 *   o5  a press does the same: cancelled, picked up, a message sent, a stale page refused, another site refused.
 *   o6  the sister sites, the producer's pages and the switch for the small pages are not touched by it.
 *
 * Exported runRfbOrdresideV2Tests({log}) -> TestSummary; wired into tests/test.ts.
 * Standalone: npx tsx src/routes/rfb-ordreside-v2.test.ts
 */

import Database from "better-sqlite3";
import express from "express";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { TOLD, forms, inHead, isNew, links, middle, sentences, tight, told, whole } from "./rfb-smasider-v2.test";

export interface TestSummary {
  passed: number;
  failed: number;
  failures: string[];
}

const FLAG = "RFB_HANDEL_V2_ENABLED";
const ENV_KEYS = [FLAG, "RFB_SMASIDER_V2_ENABLED", "ORDER_MESSAGES_ENABLED", "ORDER_AGENT_ACTIONS_ENABLED", "ORDER_BUYER_RECEIPTS_ENABLED", "PAYMENTS_ENABLED", "ADMIN_NOTIFICATION_EMAIL"];
interface Answer { status: number; html: string; head: http.IncomingHttpHeaders }

export async function runRfbOrdresideV2Tests(opts: { log?: boolean } = {}): Promise<TestSummary> {
  const log = opts.log ?? false;
  let passed = 0;
  let failed = 0;
  const failures: string[] = [];
  const ok = (cond: boolean, label: string, detail?: unknown): void => {
    if (cond) { passed++; if (log) console.info(`  ✓ ${label}`); }
    else {
      failed++;
      const msg = `✗ ${label}${detail === undefined ? "" : ` — ${JSON.stringify(detail)?.slice(0, 900)}`}`;
      failures.push(msg);
      if (log) console.info(`  ${msg}`);
    }
  };

  const initMod = require("../database/init") as typeof import("../database/init");
  const cartSvc = require("../services/cart-service") as typeof import("../services/cart-service");
  const trustSvc = require("../services/trust-event-service") as typeof import("../services/trust-event-service");
  const notifySvc = require("../services/order-notify-service") as typeof import("../services/order-notify-service");
  const receiptSvc = require("../services/order-receipt-service") as typeof import("../services/order-receipt-service");
  const actionsSvc = require("../services/order-actions") as typeof import("../services/order-actions");
  const env = process.env;
  const prevEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, env[k]]));
  const setEnv = (key: string, value: string | null | undefined) => { if (value == null) delete env[key]; else env[key] = value; };
  const look = (on: boolean) => setEnv(FLAG, on ? "1" : null);
  const prevDb = initMod.__peekDbForTesting();
  const [prevLog, prevError] = [console.log, console.error];
  const db = new Database(":memory:");
  let server: http.Server | null = null;
  let fresh = (): void => {};
  try {
    for (const k of ENV_KEYS) setEnv(k, null);
    if (!log) console.log = () => { /* silence */ };
    initMod.__setDbForTesting(db as any);
    initMod.__initSchemaForTesting(db as any);
    try { (require("../config/vertical-config") as typeof import("../config/vertical-config")).loadConfigsAtBoot({ dir: "./verticals" }); } catch { /* loaded already */ }
    cartSvc.__setCartTestDb(db as any);
    trustSvc.__setTrustEventTestDb(db as any);
    notifySvc.__setOrderNotifyTestDb(db as any);
    receiptSvc.__setBuyerReceiptTestDb(db as any);
    actionsSvc.__setOrderActionsTestDb(db as any);
    let sent = 0;
    notifySvc.__setOrderNotifySendForTesting(async () => { sent++; return { success: true, messageId: "stub" }; });
    receiptSvc.__setBuyerReceiptSendForTesting(async () => ({ success: true, messageId: "stub" }));

    db.prepare("INSERT INTO agents (id, name, description, provider, contact_email, url, role, api_key, categories, order_notifications_opt_in) VALUES ('ag-os', 'Ost & <b>Venner</b>', 'Test', 'self', 'gard@example.no', 'https://example.no', 'producer', 'k-os', '[\"vegetables\"]', 1)").run();
    db.prepare("INSERT INTO agent_knowledge (agent_id, verification_status, email, phone, address) VALUES ('ag-os', 'verified', 'gard@example.no', '+47 400 11 111', 'Gardsvegen 1')").run();
    const then = new Date(Date.now() - 2 * 864e5).toISOString().slice(0, 19).replace("T", " ");
    let seq = 0;
    const order = (status: string, o: { cancel?: string; total?: number | null; pickup?: string } = {}): string => {
      const [id, ref] = [`os${String(++seq).padStart(3, "0")}ord-order`, `bref_os_${seq}_secret_key`];
      db.prepare("INSERT INTO orders (id, agent_id, buyer_ref, status, fulfilment, confirm_token, pickup_time, total_nok, cancel_reason, notify_sent_at, buyer_email, created_at, updated_at) VALUES (?, 'ag-os', ?, ?, 'pickup', ?, ?, ?, ?, ?, 'kari@example.com', ?, ?)")
        .run(id, ref, status, `ctok_${id}`, o.pickup ?? null, o.total === undefined ? 90 : o.total, o.cancel ?? null, then, then, then);
      db.prepare("INSERT INTO order_items (id, order_id, product_id, name_snapshot, qty, unit_price_snapshot, line_total) VALUES (?, ?, NULL, 'Poteter & <i>løk</i>', 3, 30, ?)").run(`${id}-1`, id, o.total === undefined ? 90 : o.total);
      db.prepare("INSERT INTO order_items (id, order_id, product_id, name_snapshot, qty, unit_price_snapshot, line_total) VALUES (?, ?, NULL, 'Egg', 1, NULL, NULL)").run(`${id}-2`, id);
      db.prepare("INSERT INTO order_events (id, order_id, from_status, to_status, actor, actor_role, channel, created_at) VALUES (?, ?, NULL, 'pending', 'buyer', 'buyer', 'web', ?)").run(`${id}-e`, id, then);
      return `/ordre/${id}?ref=${ref}`;
    };

    const app = express();
    const card = require("./buyer-order-card") as typeof import("./buyer-order-card");
    /** The page takes 120 requests from one address in a quarter of an hour, and this asks for more. */
    fresh = () => { for (const a of ["127.0.0.1", "::ffff:127.0.0.1"]) card.buyerOrderCardLimiter.resetKey(a); };
    app.use(card.default);
    app.use((_req, res) => { res.status(404).send("not found"); });
    server = await new Promise<http.Server>((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
    const port = (server.address() as AddressInfo).port;
    const ask = (method: "GET" | "POST", p: string, form = "", more: Record<string, string> = {}) => new Promise<Answer>((resolve, reject) => {
      const r = http.request({ host: "127.0.0.1", port, path: p, method, agent: false, headers: { Host: "rettfrabonden.com", ...(method === "POST" ? { "Content-Type": "application/x-www-form-urlencoded", "Content-Length": String(Buffer.byteLength(form)) } : {}), ...more } }, (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => resolve({ status: res.statusCode || 0, html: String(Buffer.concat(chunks)), head: res.headers }));
      });
      r.on("error", reject);
      r.end(form);
    });

    const pending = order("pending");
    const confirmed = order("confirmed", { pickup: "2027-01-04T15:00:00.000Z" });
    const PAGES = [pending, confirmed, order("ready"), order("declined"), order("completed"), order("cancelled", { cancel: "buyer_cancelled" }), order("cancelled", { cancel: "no_show" }), order("pending", { total: null }),
      ...["error=endret", "error=ugyldig", "error=feil", "done=cancelled", "done=completed"].map((q) => `${confirmed}&${q}`), "/ordre/finnes-ikke?ref=feil", pending.replace(/ref=.*/, "ref=feil"), pending.replace(/\?.*/, "")];
    const all = async (more: Record<string, string> = {}): Promise<Record<string, Answer>> => Object.fromEntries(await Promise.all(PAGES.map(async (p) => [p, await ask("GET", p, "", more)])));
    const pages = async () => { fresh(); look(false); const off = await all(); const sister = await all({ Host: "opplevagent.no" }); fresh(); look(true); const on = await all(); const sisterOn = await all({ Host: "opplevagent.no" }); look(false); return { off, on, sister, sisterOn }; };
    /** Without the one key that is new every time the page is written. */
    const still = (h: string): string => h.replace(/name="idem" value="[^"]+"/g, "");
    const idem = (h: string): string => /name="idem" value="([^"]+)"/.exec(h)?.[1] ?? "";
    /** What the old frame puts around a page: nothing but its title is the page's own. */
    const [before, behind] = (require("./owner-orders-view") as typeof import("./owner-orders-view")).ordersShell("@", "@@").split("\n@@\n");
    const oldFrame = (h: string): boolean => h.replace(/<title>[^|]*/, "<title>@ ").startsWith(before) && h.endsWith(behind);

    for (const messages of [false, true]) {
      setEnv("ORDER_MESSAGES_ENABLED", messages ? "1" : null);
      if (messages) await ask("POST", confirmed.replace(/\?.*/, ""), `ref=${confirmed.split("ref=")[1]}&action=message&message=${encodeURIComponent("Kan jeg hente <b>fredag</b>?")}&idem=test-idem-0`);
      const with_ = messages ? " (with messages)" : "";
      const { off, on, sister, sisterOn } = await pages();

      ok(PAGES.slice(0, -3).every((p) => off[p].status === 200) && PAGES.slice(-3).every((p) => off[p].status === 404) && PAGES.every((p) => !/id="v3"|sd2-|kart3d/.test(off[p].html) && oldFrame(off[p].html)), `o1: off: every page answers, in the old frame and with nothing of the new look${with_}`, PAGES.map((p) => off[p].status));
      ok(PAGES.every((p) => isNew(on[p].html) && on[p].status === off[p].status), `o2a: on: the new look on every one, with the same status${with_}`, PAGES.filter((p) => !isNew(on[p].html)));
      ok(PAGES.every((p) => [/<title>[^<]*/g, /<meta name="robots"[^>]*>/g].every((t) => inHead(on[p].html, t) === inHead(off[p].html, t) && inHead(on[p].html, t) !== "")), `o2b: the same title and robots${with_}`);
      ok(PAGES.every((p) => ["cache-control", "referrer-policy", "x-robots-tag", "content-type"].every((h) => on[p].head[h] === off[p].head[h] && !!on[p].head[h])), `o2c: the same headers${with_}`);
      ok(PAGES.every((p) => !TOLD.test(on[p].html)), `o2d: no address, nothing to share and no app to install in the head${with_}`);

      const text = (h: string): string => tight(sentences(whole(h)).join(""));
      const lost = PAGES.flatMap((p) => { const now = text(on[p].html); return sentences(whole(off[p].html)).filter((s) => !now.includes(tight(s))).map((s) => [p.slice(0, 24), s]); });
      ok(lost.length === 0, `o3a: every sentence is still there${with_}`, lost.slice(0, 6));
      const OURS = tight("Høydedata: U.S. Geological Survey og NOAA, via Terrain Tiles. Kyst og grenser: Natural Earth.");
      const added = PAGES.flatMap((p) => { const was = text(off[p].html) + OURS; return sentences(middle(on[p].html)).filter((s) => !was.includes(tight(s))).map((s) => [p.slice(0, 24), s]); });
      ok(added.length === 0, `o3b: and no word is new${with_}`, added.slice(0, 6));
      ok(PAGES.every((p) => told(on[p].html) === told(off[p].html)), `o3g: once each, and in the same order${with_}`, PAGES.filter((p) => told(on[p].html) !== told(off[p].html)).slice(0, 2).map((p) => [told(off[p].html), told(on[p].html)]));
      ok(PAGES.every((p) => links(whole(off[p].html)).every((l) => links(middle(on[p].html)).includes(l))) && links(middle(on[confirmed].html)).some((l) => l.startsWith("tel:")), `o3c: every link too, the telephone among them${with_}`);
      ok(PAGES.every((p) => still(forms(on[p].html)) === still(forms(off[p].html))) && /name="expect" value="cancel"/.test(forms(on[confirmed].html)) && /name="expect" value="withdraw"/.test(forms(on[pending].html)), `o3d: the same forms, fields and buttons${with_}`, PAGES.filter((p) => still(forms(on[p].html)) !== still(forms(off[p].html))));
      ok(PAGES.every((p) => (middle(on[p].html).match(/<h1\b/g) ?? []).length === 1) && !/<b>|<i>løk/.test(middle(on[confirmed].html)) && !/&amp;(?:amp|lt)/.test(on[confirmed].html), `o3e: one heading, and names are text, never markup${with_}`);
      if (messages) ok(idem(on[confirmed].html).length > 8 && idem(on[confirmed].html) !== idem(off[confirmed].html), "o3h: the key against sending twice is a new one each time", idem(on[confirmed].html));
      ok(messages === on[confirmed].html.includes("Kan jeg hente &lt;b&gt;fredag&lt;/b&gt;?"), `o3f: the messages are there only while the thread is on${with_}`);

      const key = (p: string): string => p.split("ref=")[1]?.split("&")[0] ?? "";
      ok(PAGES.slice(0, -3).every((p) => !on[p].html.replace(/<input type="hidden" name="ref"[^>]*>/g, "").includes(key(p))), `o4: the buyer's key only where it was: in the forms${with_}`);
      ok(PAGES.every((p) => still(sister[p].html) === still(sisterOn[p].html)), `o6a: another host gets the page from before${with_}`);
    }

    fresh();
    look(true);
    setEnv("ORDER_MESSAGES_ENABLED", "1");
    const status = (p: string): string => (db.prepare("SELECT status FROM orders WHERE id = ?").get(p.slice(7).split("?")[0]) as { status: string }).status;
    const press = (p: string, fields: string, origin = "https://rettfrabonden.com") => ask("POST", p.replace(/\?.*/, ""), `ref=${p.split("ref=")[1]}&${fields}`, { Origin: origin });
    /** The same answer in both looks: the words, the links and the frame it stands in. */
    const alike = (was: Answer, now: Answer, code: number): boolean => was.status === code && now.status === code && oldFrame(was.html) && isNew(now.html) && told(now.html) === told(was.html) && told(now.html).length > 10 && links(middle(now.html)).join() === links(whole(was.html)).join();
    const strange = await press(pending, "action=cancel&expect=withdraw", "https://ondt.example");
    look(false);
    const strangeOff = await press(pending, "action=cancel&expect=withdraw", "https://ondt.example");
    ok(alike(strangeOff, strange, 403) && links(middle(strange.html)).some((l) => l.startsWith("/ordre/")) && status(pending) === "pending", "o5a: a press from another site is refused in the same words, with the way back, and nothing is changed", [strange.status, told(strangeOff.html), told(strange.html), links(middle(strange.html))]);
    console.error = () => { /* the page logs that it failed */ };
    cartSvc.__setCartTestDb({ prepare() { throw new Error("no database"); } } as any);
    const [brokenOff, brokenPostOff] = [await ask("GET", pending), await press(pending, "action=cancel&expect=withdraw")];
    look(true);
    const [broken, brokenPost] = [await ask("GET", pending), await press(pending, "action=cancel&expect=withdraw")];
    cartSvc.__setCartTestDb(db as any);
    console.error = prevError;
    ok(alike(brokenOff, broken, 500) && alike(brokenPostOff, brokenPost, 500), "o5f: and so is the page for something that went wrong", [brokenOff.status, broken.status, told(brokenOff.html), told(broken.html)]);
    const RULES = ["#meldinger { scroll-margin-top: 84px; }", ".mo-items li { display: flex; flex-wrap: wrap;", ".mo-items li > span + span { margin-left: auto; text-align: right; }", ".sd2-lite h1 { max-width: min(12em, 100%); overflow-wrap: break-word;", ".sd2-kort :focus-visible"];
    ok(RULES.every((r) => broken.html.includes(r)), "o2e: the styles a phone and a keyboard depend on", RULES.filter((r) => !broken.html.includes(r)));
    const none = await ask("GET", "/ordre/finnes-ikke?ref=feil");
    ok(none.status === 404 && !none.html.includes('class="sd2-kort"'), "o5g: a page with only a heading has no empty card");
    sent = 0;
    const stale = await press(pending, "action=cancel&expect=cancel");
    ok(stale.status === 303 && /error=endret/.test(String(stale.head.location)) && status(pending) === "pending", "o5b: a page that is out of date changes nothing", stale.head.location);
    const cancelled = await press(pending, "action=cancel&expect=withdraw");
    const after = await ask("GET", String(cancelled.head.location).split("#")[0]);
    ok(cancelled.status === 303 && status(pending) === "cancelled" && isNew(after.html) && sentences(middle(after.html)).includes("Bestillingen er avbestilt. Produsenten får beskjed."), "o5c: «Avbestill» cancels, and the page says so", [cancelled.status, status(pending)]);
    ok(sent === 1, "o5e: and the producer is told as before", sent);
    const fetched = await press(confirmed, "action=picked_up");
    ok(fetched.status === 303 && status(confirmed) === "completed", "o5d: «Jeg har hentet» closes the order", status(confirmed));
    const { isRfbKartEnabled } = require("../services/rfb-nye-forsider-flags") as typeof import("../services/rfb-nye-forsider-flags");
    ok(isRfbKartEnabled({ [FLAG]: "1" } as any) && isRfbKartEnabled({ RFB_SMASIDER_V2_ENABLED: "1" } as any) && !isRfbKartEnabled({} as any), "o6c: this switch alone, or the small pages' alone, opens the picture and the font they use");
    ok(!isNew((require("./owner-orders-view") as typeof import("./owner-orders-view")).ordersShell("x", "<h1>x</h1>")), "o6b: the producer's frame is untouched");
  } catch (err: any) {
    ok(false, "unexpected error", String(err?.stack || err));
  } finally {
    console.log = prevLog;
    console.error = prevError;
    fresh();
    if (server) await new Promise<void>((resolve) => { server!.closeAllConnections?.(); server!.close(() => resolve()); });
    notifySvc.__setOrderNotifySendForTesting(null as any);
    receiptSvc.__setBuyerReceiptSendForTesting(null as any);
    cartSvc.__setCartTestDb(null as any);
    trustSvc.__setTrustEventTestDb(null as any);
    notifySvc.__setOrderNotifyTestDb(null as any);
    receiptSvc.__setBuyerReceiptTestDb(null as any);
    actionsSvc.__setOrderActionsTestDb(null as any);
    for (const k of ENV_KEYS) setEnv(k, prevEnv[k]);
    initMod.__setDbForTesting(prevDb as any);
    db.close();
  }
  return { passed, failed, failures };
}

if (require.main === module) {
  runRfbOrdresideV2Tests({ log: true }).then((r) => {
    console.info(`\n${r.passed} passed, ${r.failed} failed`);
    process.exit(r.failed ? 1 : 0);
  });
}
