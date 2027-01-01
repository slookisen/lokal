/**
 * handleliste-plan.test.ts — shopping planner, slice S4: /handleliste for a
 * whole list, and the cart's list form. The page's own script runs against a
 * small DOM and the real routers over HTTP (rate limiters included), in an
 * in-memory database. No routing service, no network.
 *
 * Standalone: npx tsx src/routes/handleliste-plan.test.ts
 */
import Database from "better-sqlite3";
import express from "express";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { __setDbForTesting, __initSchemaForTesting, __peekDbForTesting } from "../database/init";
import { runClient } from "./handleliste-bestillingsknapp.test";

export interface TestSummary { passed: number; failed: number; failures: string[] }

const FLAGS = ["SHOPPING_PLANNER_ENABLED", "HANDLELISTE_ENABLED", "RFB_HANDEL_V2_ENABLED", "ROUTING_PROVIDER", "RFB_ITEM_MATCH_ENABLED", "PAYMENTS_ENABLED"] as const;

export async function runHandelistePlanTests(opts: { log?: boolean } = {}): Promise<TestSummary> {
  let passed = 0, failed = 0;
  const failures: string[] = [];
  const ok = (cond: boolean, label: string): void => { if (cond) passed++; else { failed++; failures.push(`✗ ${label}`); } if (opts.log) console.info(`  ${cond ? "✓" : "✗"} ${label}`); };
  const eq = (a: unknown, b: unknown, label: string): void => { const same = JSON.stringify(a) === JSON.stringify(b); ok(same, same ? label : `${label} (expected ${JSON.stringify(b)}, got ${JSON.stringify(a)})`); };

  const prevDb = __peekDbForTesting();
  const saved = Object.fromEntries(FLAGS.map((f) => [f, process.env[f]]));
  const g = globalThis as any;
  const prevLocation = Object.getOwnPropertyDescriptor(g, "location");
  const prevHistory = Object.getOwnPropertyDescriptor(g, "history");
  const prevListen = Object.getOwnPropertyDescriptor(g, "addEventListener");
  const db = new Database(":memory:");
  const prevLog = console.log;
  let server: Server | null = null;
  console.log = () => { /* quiet */ };
  const notify = require("../services/order-notify-service") as typeof import("../services/order-notify-service");
  try {
    __setDbForTesting(db as any);
    __initSchemaForTesting(db as any);
    notify.__setOrderNotifyTestDb(db as any);
    const mails: any[] = [];
    notify.__setOrderNotifySendForTesting(async (m: any) => { mails.push(m); return { success: true, messageId: "stub" }; });
    try { (require("../config/vertical-config") as typeof import("../config/vertical-config")).loadConfigsAtBoot(); } catch { /* loaded already */ }
    for (const f of FLAGS) delete process.env[f];
    process.env.ROUTING_PROVIDER = "none";
    process.env.HANDLELISTE_ENABLED = "1";

    type Row = string | { name: string; price: number; unit?: string };
    const EVIL = "<img src=x onerror=alert(1)>";
    const add = (id: string, name: string, lat: number, orders: boolean, rows: Row[]): void => {
      db.prepare(`INSERT INTO agents (id, name, description, provider, contact_email, url, role, api_key, lat, lng, city, geo_precision, is_active, is_verified, order_notifications_opt_in)
        VALUES (?, ?, 't', 't', ?, 'https://example.com', 'producer', ?, ?, 10.7522, 'Oslo', 'address', 1, ?, ?)`).run(id, name, `${id}@example.com`, `k-${id}`, lat, Number(orders), Number(orders));
      db.prepare("INSERT INTO agent_knowledge (agent_id, verification_status, phone, email) VALUES (?, 'verified', '+47 90000001', ?)").run(id, `${id}@example.com`);
      rows.forEach((r, i) => {
        const p = typeof r === "string" ? null : r;
        db.prepare("INSERT INTO products (id, agent_id, name, name_norm, price_nok, unit, allergens, availability, availability_updated_at, availability_source) VALUES (?, ?, ?, ?, ?, ?, ?, 'in_stock', ?, ?)")
          .run(`${id}-${i}`, id, p?.name ?? r, String(p?.name ?? r).toLowerCase(), p?.price ?? null, p?.unit ?? null, p ? JSON.stringify(["melk"]) : null, new Date().toISOString(), p ? "producer_dashboard" : "scraped");
      });
    };
    add("tar-ordre", `Ordregård ${EVIL}`, 59.95, true, [{ name: "Poteter", price: 25, unit: "kg" }, { name: "Egg", price: 90, unit: "brett" }, { name: "Gulost", price: 120, unit: "stk" }]);
    add("kontakt", "Kontaktgård", 59.96, false, ["Lynghonning", "Gårdssmør", "Gulrøtter", "Gul løk", "Hvitkål", "Epler Gravenstein", "Cherrytomater", "Slangeagurk", "Purre", "Rødbeter", "Kålrot", "Squash", "Hodesalat", "Jordbær", "Bringebær", "Fersk laks", "Seterrømme"]);

    add("bare-navn", "Bare navn", 59.94, false, ["Brød"]);

    const page = require("./handleliste-page") as typeof import("./handleliste-page");
    const plan = require("./handleliste-plan") as typeof import("./handleliste-plan");

    // ── The script is put together from the page's own ──
    for (const [name, script] of [["the page's script", page.HANDELISTE_CLIENT_SCRIPT], ["with the order caps", page.HANDELISTE_CLIENT_SCRIPT_CAP_V2]] as const) {
      const made = plan.withPlannerScript(script);
      eq(made.missed, [], `every part is found once in ${name}`);
      let parses = true;
      try { new Function(made.script); } catch { parses = false; }
      ok(parses && !/innerHTML|outerHTML|insertAdjacentHTML|document\.write|eval\(|console\./.test(made.script), `${name}: valid, builds the page as text only, logs nothing`);
      const addresses = [...new Set([...made.script.matchAll(/'(\/api\/marketplace\/[^']*)'/g)].map((m) => m[1]!.replace(/\?.*$/, "")))].sort();
      eq(addresses, ["/api/marketplace/agents/", "/api/marketplace/cart", "/api/marketplace/cart/", "/api/marketplace/catalog/offers", "/api/marketplace/catalog/shopping-plan"], `${name}: the addresses it calls`);
    }
    eq(plan.withPlannerScript("").missed.length > 5, true, "a script it does not know: every part is named as missed");

    // ── The page, off and on ──
    const off = page.buildHandelistePage("no");
    ok(!/hl-plans|hl-list|__plan/.test(off.content) && !off.extraCss.includes(".hl-plan"), "flag off: nothing of the planner");
    process.env.SHOPPING_PLANNER_ENABLED = "1";
    const farm = { producer_name: "X", offers: [{ product_id: "p", product_name: "Y", producer: { agent_id: "a", name: "X", can_order: true } }] } as any;
    ok(!/hl-plans|__plan/.test(page.buildHandelistePage("no", farm).content), "one farm's own products (?produsent=): the page as before");
    const on = page.buildHandelistePage("no");
    const en = page.buildHandelistePage("en");
    ok(["hl-list", "hl-place", "hl-drive", "hl-find", "hl-plans", "hl-own-btn", "hl-offers", "hl-next2", "hl-summary", "hl-submit"].every((id) => on.content.split(`id="${id}"`).length === 2 && en.content.split(`id="${id}"`).length === 2), "flag on: every field and button once, in both languages");
    ok(/href="\/slik-rangerer-vi"/.test(on.content) && /href="\/en\//.test(en.content) && /Lag handleplan/.test(on.content) && /Make a shopping plan/.test(en.content), "both languages, with a link to how plans are made");
    ok(on.content.indexOf('href="/slik-rangerer-vi"') > on.content.indexOf('id="hl-next2"') && on.content.split('href="/slik-rangerer-vi"').length === 2, "and that link is the last thing in the step, once");
    ok(/Ingen betaling skjer her/.test(on.content), "no payment, and it says so");
    process.env.PAYMENTS_ENABLED = "1";
    ok(!/Ingen betaling skjer her/.test(page.buildHandelistePage("no").content), "with prepayment on it does not say that");
    delete process.env.PAYMENTS_ENABLED;
    const v2 = require("./rfb-handleliste-v2") as typeof import("./rfb-handleliste-v2");
    const moved = v2.handlelisteV2(on.content);
    ok(!!moved && moved.includes('id="hl-plans"') && v2.handlelisteV2Shell(true).extraCss.includes(".hl-plan.top") && !v2.handlelisteV2Shell().extraCss.includes(".hl-plan"), "the new look carries it, with its own styles");
    const named = [...new Set(`${on.content}${on.extraCss}`.match(/hl-(?:plan|rest|line|links|how)\b/g) ?? [])];
    ok(named.length === 5 && named.every((n) => v2.handlelisteV2Shell(true).extraCss.includes(`.${n}`)), "every new name has a style in the new look");

    // ── The real routers, behind the real limiters ──
    const app = express();
    app.use(express.json());
    app.use("/api/marketplace/catalog", (require("./marketplace-catalog") as typeof import("./marketplace-catalog")).catalogRouter);
    app.use("/api/marketplace", (require("./marketplace-cart") as typeof import("./marketplace-cart")).cartRouter);
    server = await new Promise<Server>((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const calls: Array<{ method: string; path: string; body: any; status: number }> = [];
    const fetchImpl = async (path: string, o: any = {}): Promise<Response> => {
      const r = await fetch(origin + path, o);
      calls.push({ method: o.method, path, body: o.body ? JSON.parse(o.body) : null, status: r.status });
      return r;
    };
    const copyOf = (content: string): string => /id="hl-copy">([\s\S]*?)<\/script>/.exec(content)![1]!;
    const open = (content = on.content) => {
      calls.length = 0;
      return runClient(plan.withPlannerScript(page.HANDELISTE_CLIENT_SCRIPT).script, copyOf(content), fetchImpl);
    };
    const until = async (cond: () => boolean): Promise<boolean> => {
      for (let i = 0; i < 300; i++) { if (cond()) return true; await new Promise((r) => setTimeout(r, 10)); }
      return false;
    };
    type Page = ReturnType<typeof open>;
    const button = (p: Page, box: string, text: string) => p.el(box)!.getElementsByTagName("button").find((b) => b.textContent === text);
    const ask = async (p: Page, list: string, place = "Oslo", drive = ""): Promise<boolean> => {
      p.el("hl-list")!.value = list; p.el("hl-place")!.value = place; p.el("hl-drive")!.value = drive;
      const asked = calls.length;
      p.el("hl-find")!.fire("click");
      if (!list) return true;
      return until(() => calls.length > asked && !p.el("hl-find")!.disabled);
    };

    // ── List → plans → choice → order ──
    const p = open();
    await ask(p, "");
    ok(!p.el("hl-msg1")!.hidden && calls.length === 0, "an empty list is asked for, not sent");
    ok(await ask(p, "2 kg poteter\n12 egg\nhonning\n½ kg smør\nkaffe") && !p.el("hl-s2")!.hidden, "a pasted list gives plans");
    eq([calls[0]!.method, calls[0]!.path, calls[0]!.body.near], ["POST", "/api/marketplace/catalog/shopping-plan", "Oslo"], "list and place go in the body, not in the address");
    const shown = p.el("hl-plans")!.textContent;
    ok(/Anbefalt/.test(shown) && /4 av 5 varer/.test(shown) && /2 stopp/.test(shown), `the plan says what it covers (${shown})`);
    ok(/Kjøretiden er ikke kjent akkurat nå/.test(shown) && !/\d min kjøring/.test(shown), "no routing service: no driving time is made up");
    ok(/ikke bekreftet på lager/.test(shown) && /kaffe: ingen produsent i nærheten/.test(shown) && !/billigst|på lager\./i.test(shown.replace("ikke bekreftet på lager.", "")), "listed, not in stock; what nobody has is named; nothing is called cheapest");
    ok(!/Kjente priser|sum|totalt/i.test(shown), "and no sum is shown before the amounts are settled");
    ok(/2 kg poteter · 25 kr\/kg/.test(shown) && /honning — Lynghonning/.test(shown), "the product's name is shown when it says more than the item does");
    ok(shown.includes(EVIL), "a hostile farm name is shown as text");
    for (const [fields, says, not] of [
      [{ drive_minutes: null, same_area: true }, /I samme område som du oppga/, /\d min kjøring|ikke kjent akkurat nå/],
      [{ drive_minutes: 45, drive_approximate: true }, /omtrent 45 min kjøring/, /I samme område/],
      [{ drive_minutes: 18 }, /18 min kjøring/, /omtrent|I samme område/],
    ] as const) {
      const timed = runClient(plan.withPlannerScript(page.HANDELISTE_CLIENT_SCRIPT).script, copyOf(on.content), async (path: string, o: any = {}) => {
        const r = await fetchImpl(path, o);
        const answer: any = await r.json();
        const plans = (answer.plans ?? answer.data?.plans) as any[] | undefined;
        plans?.forEach((x) => Object.assign(x, fields));
        return new Response(JSON.stringify(answer), { status: r.status, headers: { "Content-Type": "application/json" } });
      });
      await ask(timed, "2 kg poteter");
      const text = timed.el("hl-plans")!.textContent;
      ok(says.test(text) && !not.test(text), `driving time as the plan gives it: ${JSON.stringify(fields)}`);
    }
    const label = open();
    await ask(label, "brød");
    ok(/Bare navn, Oslo, er oppført med «Brød»\. Spør om/.test(label.el("hl-plans")!.textContent), "a row that is only a category name is something to ask about, not something they have");
    button(p, "hl-plans", "Velg denne planen")!.fire("click");
    const summary = p.el("hl-summary")!;
    ok(!p.el("hl-s3")!.hidden && /melk/.test(summary.textContent), "the summary has the allergens before anything is ordered");
    const amounts = summary.getElementsByTagName("input");
    eq(amounts.map((n) => n.value), ["2", "1"], "«2 kg» is two of a product sold per kg; «12 egg» is not twelve trays");
    ok(/Du skrev «12»\. Sjekk antallet/.test(summary.textContent), "and the customer is told to check that one");
    calls.length = 0;
    amounts[1]!.value = "3"; amounts[1]!.fire("input");
    amounts[0]!.value = "0"; amounts[0]!.fire("input"); amounts[0]!.fire("change");
    eq(amounts[0]!.value, "2", "a number that is not one is put back");
    p.el("hl-email")!.value = "kari@example.com"; p.el("hl-consent")!.checked = true;
    p.el("hl-submit")!.fire("click");
    ok(await until(() => !p.el("hl-s4")!.hidden || !p.el("hl-msg3")!.hidden) && !p.el("hl-s4")!.hidden, `the order goes through (${p.el("hl-msg3")!.textContent})`);
    const cartCalls = calls.filter((c) => c.path.startsWith("/api/marketplace/cart"));
    eq(cartCalls.map((c) => c.path.split("/").pop()!.replace(/^[0-9a-f-]{36}$/, "id")), ["cart", "wishes", "submit"], "three calls, however long the list");
    eq((db.prepare("SELECT product_id, qty FROM order_items ORDER BY product_id").all() as any[]).map((r) => [r.product_id, r.qty]), [["tar-ordre-0", 2], ["tar-ordre-1", 3]], "what is ordered is what the customer saw");
    const result = p.el("hl-result")!.textContent;
    ok(/Kontaktgård/.test(result) && /1 honning/i.test(result) && /1 smør \(½ kg\)/i.test(result), `the farm that takes no orders gets a ready message, with the amount as written (${/Hei![^?]*\?/.exec(result)?.[0]})`);
    ok(!/kari@example/.test(JSON.stringify(p.store)), "the customer's details are not kept in the browser");
    p.el("hl-new")!.fire("click");
    eq([p.el("hl-list")!.value, p.el("hl-s1")!.hidden], ["", false], "«Ny handleliste» starts over");

    // ── Twenty items, through the cart's limiter of twenty calls a minute ──
    const twenty = ["poteter", "egg", "gulost", "honning", "smør", "gulrøtter", "løk", "hvitkål", "epler", "tomater", "agurk", "purre", "rødbeter", "kålrot", "squash", "salat", "jordbær", "bringebær", "laks", "rømme"];
    const long = open();
    await ask(long, [...twenty, "melk", "bacon"].join("\n"));
    ok(/20 av 20 varer/.test(long.el("hl-plans")!.textContent) && /Listen var for lang.*melk, bacon/.test(long.el("hl-plans")!.textContent), "twenty items, and what was left out is named");
    button(long, "hl-plans", "Velg denne planen")!.fire("click");
    long.el("hl-phone")!.value = "90000000"; long.el("hl-consent")!.checked = true;
    long.el("hl-submit")!.fire("click");
    ok(await until(() => !long.el("hl-s4")!.hidden || !long.el("hl-msg3")!.hidden) && !long.el("hl-s4")!.hidden, `a list of twenty can be sent (${long.el("hl-msg3")!.textContent})`);

    // ── Two lines, one product ──
    const twice = open();
    await ask(twice, "gulost\nost");
    button(twice, "hl-plans", "Velg denne planen")!.fire("click");
    eq(twice.el("hl-summary")!.getElementsByTagName("input").length, 1, "two lines met by one product are one order line");

    // ── A producer per item, under the plans ──
    const own = open();
    await ask(own, "2 kg poteter\nhonning");
    ok(own.el("hl-next2")!.hidden, "no «Gå til oppsummering» before anything can be chosen");
    own.el("hl-own-btn")!.fire("click");
    ok(await until(() => own.el("hl-offers")!.getElementsByTagName("input").length > 0) && !own.el("hl-next2")!.hidden, "the producers per item are shown");
    ok(/2 kg poteter/.test(own.el("hl-offers")!.textContent), "under the item with its amount");
    const first = own.el("hl-offers")!.getElementsByTagName("input")[0]!;
    first.checked = true; first.fire("change");
    button(own, "hl-plans", "Velg denne planen")!.fire("click");
    ok(/honning/.test(own.el("hl-summary")!.textContent), "a plan can still be chosen");
    own.el("hl-back2")!.fire("click");
    own.el("hl-next2")!.fire("click");
    ok(/poteter/.test(own.el("hl-summary")!.textContent) && !/honning/.test(own.el("hl-summary")!.textContent), "and back again the customer's own choices are the ones that count");

    // ── No place, no hits, delivery ──
    const lost = open();
    await ask(lost, "egg", "Xqzwvv");
    ok(/fant ikke stedet/.test(lost.el("hl-msg1")!.textContent) && lost.el("hl-find")!.textContent === "Lag handleplan" && !lost.el("hl-find")!.disabled, "a place nobody knows is said, and the button works again");
    const none = open();
    await ask(none, "kaffe");
    ok(/Vi fant ingen gårder/.test(none.el("hl-plans")!.textContent), "nothing nearby: said plainly");
    await ask(none, "egg", "Oslo", "delivery");
    eq([calls.at(-1)!.body.fulfilment, calls.at(-1)!.body.max_minutes], ["delivery", undefined], "delivery is asked for as delivery");
    await ask(none, "egg", "Oslo", "30");
    eq(calls.at(-1)!.body.max_minutes, 30, "a driving limit is passed on");

    // ── A link from an assistant ──
    const { shoppingListUrl } = require("../services/shopping-planner") as typeof import("../services/shopping-planner");
    const link = new URL(shoppingListUrl("https://rettfrabonden.com", ["2 kg poteter", "smør & brød", "100 % eplejuice"], "Oslo"));
    const replaced: string[] = [];
    Object.defineProperty(g, "location", { value: { hash: link.hash, pathname: link.pathname, search: link.search }, configurable: true, writable: true });
    Object.defineProperty(g, "history", { value: { replaceState: (_s: unknown, _t: string, u: string) => replaced.push(u) }, configurable: true, writable: true });
    const linked = open();
    eq([linked.el("hl-list")!.value, linked.el("hl-place")!.value], ["2 kg poteter\nsmør & brød\n100 % eplejuice", "Oslo"], "a link fills in the list and the place");
    eq(replaced, ["/handleliste"], "and the list is taken out of the address");
    ok(await until(() => !linked.el("hl-s2")!.hidden), "the plan is made at once");
    let changed: (() => void) | null = null;
    g.addEventListener = (type: string, fn: () => void) => { if (type === "hashchange") changed = fn; };
    g.location = { hash: "", pathname: "/handleliste", search: "" };
    const same = open();
    g.location = { hash: link.hash, pathname: "/handleliste", search: "" };
    changed!();
    ok(/poteter/.test(same.el("hl-list")!.value) && await until(() => !same.el("hl-s2")!.hidden), "a new link in the same tab works too");
    g.location = { hash: "#varer=%E0%A4%A&sted=Oslo", pathname: "/handleliste", search: "" };
    eq(open().el("hl-list")!.value, "", "a broken link gives an empty list, not an error");
    g.location = { hash: "", pathname: "/handleliste", search: "" };

    // ── The cart's list form ──
    const post = async (path: string, body: unknown) => { const r = await fetch(origin + path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }); return { status: r.status, body: await r.json() as any }; };
    const cart = (await post("/api/marketplace/cart", {})).body;
    const url = `/api/marketplace/cart/${cart.cart_id}/wishes`;
    const wish = (o: object) => ({ term: "x", qty: 1, agent_id: "kontakt", ...o });
    const count = (): number => (db.prepare("SELECT COUNT(*) n FROM cart_wishes WHERE cart_id = ?").get(cart.cart_id) as any).n;
    const single = await post(url, { term: "x", qty: 1 });
    eq([(await post(url, { wishes: [wish({})] })).status, single.status], [403, 403], "without the cart's token the list form is refused, as one item is");
    const bad = await post(url, { buyer_ref: cart.buyer_ref, wishes: [wish({}), wish({ agent_id: "finnes-ikke" })] });
    eq([bad.status, count()], [404, 0], "one refused: none is added");
    eq((await post(url, { buyer_ref: cart.buyer_ref, wishes: Array.from({ length: 21 }, () => wish({})) })).status, 400, "at most twenty");
    eq((await post(url, { buyer_ref: cart.buyer_ref, wishes: [wish({ qty: 1.5 })] })).status, 400, "whole numbers only, as before");
    eq((await post(url, { buyer_ref: cart.buyer_ref, wishes: [{ term: "x", qty: 1 }] })).status, 400, "every line needs a choice");
    db.prepare("INSERT INTO products (id, agent_id, name, name_norm, price_nok, availability, availability_source) VALUES ('skrapet', 'tar-ordre', 'Rips', 'rips', 40, 'in_stock', 'scraped')").run();
    const scraped = await post(url, { buyer_ref: cart.buyer_ref, wishes: [wish({ term: "rips", product_id: "skrapet", agent_id: "tar-ordre" })] });
    eq([scraped.status, scraped.body.wishes?.[0]?.mode, scraped.body.notes?.length], [201, "contact", 1], "a row the producer has not confirmed becomes a contact choice, with the reason");
    delete process.env.SHOPPING_PLANNER_ENABLED;
    eq((await post(url, { buyer_ref: cart.buyer_ref, wishes: [wish({})] })).body.error, "term is required", "flag off: the list form is not there");
    void mails;
  } catch (e: any) {
    failed++; failures.push("✗ unexpected: " + String(e?.stack || e));
  } finally {
    console.log = prevLog;
    if (server) await new Promise<void>((resolve) => { server!.closeAllConnections?.(); server!.close(() => resolve()); });
    for (const f of FLAGS) { if (saved[f] === undefined) delete process.env[f]; else process.env[f] = saved[f]; }
    for (const [k, d] of [["location", prevLocation], ["history", prevHistory], ["addEventListener", prevListen]] as const) { if (d) Object.defineProperty(g, k, d); else delete g[k]; }
    notify.__setOrderNotifySendForTesting(null as any);
    notify.__setOrderNotifyTestDb(null as any);
    __setDbForTesting(prevDb as any);
    db.close();
  }
  return { passed, failed, failures };
}

if (require.main === module) {
  runHandelistePlanTests({ log: true }).then((s) => { console.log(`\n  handleliste-plan: ${s.passed} passed, ${s.failed} failed`); for (const f of s.failures) console.log("  " + f); process.exit(s.failed ? 1 : 0); });
}
