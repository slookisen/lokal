/**
 * owner-smaafeil-eiersider.test.ts — dev-request
 * 2026-11-29-rfb-smaafeil-fra-testen-av-eiersidene, punkt 1–4 (wording
 * approved by the board, styret T9, 2026-12-06).
 *
 *   AK1  /handleliste: «Tilgjengelighet: På lager» / «Utsolgt» (EN «In stock» /
 *        «Out of stock»); the raw value (in_stock / out_of_stock) never shows
 *        in what the buyer sees; any other or empty value → no line.
 *   AK2  «Mine valg»: an owner with an item confirmed in stock and a profile
 *        that is not ready gets «Du kan ikke ta imot bestillinger ennå. Dette
 *        mangler:» with the concrete reason (ORDER_REQUIREMENT_TEXTS), not the
 *        missing-items text and not «Dette valget kan ikke endres nå.» — on the
 *        page before the attempt, and after the refused POST (melding=sperret).
 *   AK3  «Varer» and «Mine valg» never point at each other: «Varer» links to
 *        «Mine valg» only when the switch is the one thing missing; the
 *        reasons stand profile first, the switch last.
 *   AK4  «Mine ordrer» with orders off says so and links to «Mine valg» by the
 *        menu's own constant (OWNER_SHELL_TEXTS.features); with orders on the
 *        empty text is unchanged.
 *
 * Exported runOwnerSmaafeilEiersiderTests({log}) -> TestSummary; wired into
 * tests/test.ts. Standalone: npx tsx src/routes/owner-smaafeil-eiersider.test.ts
 */

import Database from "better-sqlite3";
import vm from "vm";
import { FakeNode } from "./rfb-kategoritreff-i-offers.test";

export interface TestSummary {
  passed: number;
  failed: number;
  failures: string[];
}

interface HandlerResult {
  status: number;
  body: any;
  headers: Record<string, string>;
}

const ALLOW_ENV = "OWNER_FEATURES_ALLOWED_SUBJECTS";
const GATE_ENV = "OWNER_VERIFIED_OWNER_GATE_ENABLED";

interface Seed {
  isVerified?: boolean;
  checked?: "verified" | "pending";
  optIn?: boolean;
  products?: number;
}

function seed(db: Database.Database, id: string, o: Seed = {}): void {
  const email = `post@${id}.example.no`;
  db.prepare(
    `INSERT INTO agents
       (id, name, description, provider, contact_email, url, role, api_key, lat, lng, city,
        categories, tags, trust_score, is_active, is_verified, origin, vertical_id, catalog_hidden, claimed_at,
        order_notifications_opt_in)
     VALUES (?, ?, 'Testprodusent for småfeil.', 'test', ?, ?, 'producer', ?, 59.9139, 10.7522, 'Oslo', '["vegetables"]', '[]', 0.7, 1, ?, 'discovery', 'rfb', 0, '2026-10-01T00:00:00.000Z', ?)`,
  ).run(id, `Småfeil Gard ${id}`, email, `https://${id}.example.no`, `key-${id}`, o.isVerified === false ? 0 : 1, o.optIn ? 1 : 0);
  db.prepare(
    `INSERT INTO agent_knowledge (agent_id, email, website, about, verification_status, verified_second_line)
     VALUES (?, ?, ?, 'Liten familiegård.', ?, 0)`,
  ).run(id, email, `https://${id}.example.no`, o.checked === "pending" ? "pending" : "verified");
  for (let i = 0; i < (o.products ?? 1); i++) {
    db.prepare(
      `INSERT INTO products (id, agent_id, name, name_norm, price_nok, unit, availability, category, description, availability_source)
       VALUES (?, ?, 'Poteter', 'poteter', 30, 'kg', 'in_stock', 'vegetables', NULL, 'admin_producer_confirmed')`,
    ).run(`p-${id}-${i}`, id);
  }
  db.prepare("INSERT INTO magic_links (id, email, token, agent_id, used, created_at, expires_at) VALUES (?, ?, ?, ?, 1, ?, ?)")
    .run(`mlsess_${id}`, email, `tok-${id}`, id, new Date().toISOString(), new Date(Date.now() + 86_400_000).toISOString());
}

export async function runOwnerSmaafeilEiersiderTests(opts: { log?: boolean } = {}): Promise<TestSummary> {
  const log = opts.log ?? false;
  const sum: TestSummary = { passed: 0, failed: 0, failures: [] };
  const eq = (actual: unknown, expected: unknown, label: string) => {
    if (JSON.stringify(actual) === JSON.stringify(expected)) {
      sum.passed++;
      if (log) console.info(`  ok ${label}`);
    } else {
      sum.failed++;
      const msg = `✗ ${label}\n    expected: ${JSON.stringify(expected)}\n    actual:   ${JSON.stringify(actual)}`;
      sum.failures.push(msg);
      if (log) console.info("  " + msg);
    }
  };
  const ok = (c: boolean, label: string) => eq(!!c, true, label);

  // ══════════════════════════════════════════════════════════════════════════
  // AK1: the shopping list's availability line (client script, fake DOM)
  // ══════════════════════════════════════════════════════════════════════════
  {
    const page = require("./handleliste-page") as typeof import("./handleliste-page");
    for (const lang of ["no", "en"] as const) {
      const built = page.buildHandelistePage(lang).content;
      const copyJson = (built.match(/<script type="application\/json" id="hl-copy">([\s\S]*?)<\/script>/) || [])[1] || "{}";
      const C = JSON.parse(copyJson);
      eq([C.availability_in_stock, C.availability_out_of_stock], lang === "no" ? ["På lager", "Utsolgt"] : ["In stock", "Out of stock"],
        `AK1 (${lang}): the approved texts are in the page copy`);
      const nodes = new Map<string, FakeNode>();
      const el = (id: string) => { if (!nodes.has(id)) nodes.set(id, new FakeNode("div")); return nodes.get(id)!; };
      el("hl-copy").textContent = copyJson;
      const offer = (name: string, availability: unknown) => ({
        product_id: `p-${name}`, product_name: name, price_nok: 30, unit: "kg", availability, match: "product",
        producer: { name: `Gård ${name}`, city: "Oslo", distance_km: 1, can_order: true },
      });
      const offers = [offer("A", "in_stock"), offer("B", "out_of_stock"), offer("C", "limited_weird"), offer("D", "")];
      const fetchStub = () => Promise.resolve({ status: 200, json: async () => ({ term: "poteter", offers }) });
      const store = new Map<string, string>();
      const context = vm.createContext({
        document: { getElementById: el, createElement: (tag: string) => new FakeNode(tag), createTextNode: (s: string) => new FakeNode("#text", s) },
        fetch: fetchStub,
        localStorage: { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => store.set(k, v), removeItem: (k: string) => store.delete(k) },
        navigator: {},
      });
      vm.runInContext(page.HANDELISTE_CLIENT_SCRIPT, context);
      el("hl-rows").getElementsByTagName("input")[0]!.value = "poteter";
      el("hl-place").value = "Oslo";
      el("hl-find").dispatch("click");
      for (let i = 0; i < 50; i++) await new Promise((r) => setImmediate(r));
      const rows = el("hl-offers").querySelectorAll(".hl-offer");
      eq(rows.length, 4, `AK1 (${lang}): four offers rendered`);
      const metaOf = (n: FakeNode | undefined) => (n ? n.querySelectorAll(".hl-meta").map((m) => m.textContent) : []);
      const availOf = (n: FakeNode | undefined) => metaOf(n).filter((t) => t.startsWith(C.availability));
      const byName = (name: string) => rows.find((r) => r.textContent.includes(`Gård ${name}`));
      eq(availOf(byName("A")), [`${C.availability} ${C.availability_in_stock}`], `AK1 (${lang}): in_stock → «${C.availability} ${C.availability_in_stock}»`);
      eq(availOf(byName("B")), [`${C.availability} ${C.availability_out_of_stock}`], `AK1 (${lang}): out_of_stock → «${C.availability} ${C.availability_out_of_stock}»`);
      eq(availOf(byName("C")), [], `AK1 (${lang}): an unknown value → no availability line`);
      eq(availOf(byName("D")), [], `AK1 (${lang}): an empty value → no availability line`);
      const visible = el("hl-offers").textContent;
      ok(!/in_stock|out_of_stock|limited_weird/.test(visible), `AK1 (${lang}): no raw availability value in the text the buyer sees`);
      ok(!/Tilgjengelighet: in_stock|Availability: in_stock/.test(built), `AK1 (${lang}): the served HTML has no «${C.availability} in_stock»`);
    }
  }

  // ══════════════════════════════════════════════════════════════════════════
  // AK4 (view): the overview block of «Mine ordrer»
  // ══════════════════════════════════════════════════════════════════════════
  const view = require("./owner-orders-view") as typeof import("./owner-orders-view");
  const texts = require("../owner-features/order-texts") as typeof import("../owner-features/order-texts");
  const shell = require("../owner-ui/shell") as typeof import("../owner-ui/shell");
  {
    const empty = { monthName: "desember", month: { received: 0, pickedUp: 0 }, total: { received: 0, pickedUp: 0 } };
    const OFF = "Du tar ikke imot bestillinger gjennom Rett fra Bonden nå.";
    eq(texts.OWNER_ORDERS_OFF_LINE, OFF, "AK4: the approved sentence");
    const offHtml = view.ownerOrderOverviewHtml({ ...empty, ordersOff: true }, "ag-x");
    ok(offHtml.includes(`${OFF} Du slår det på under «<a href="/eier/ag-x/valg">${shell.OWNER_SHELL_TEXTS.features}</a>».`),
      "AK4: orders off → «Du tar ikke imot … Du slår det på under «Mine valg».» with the link to the settings page");
    ok(!offHtml.includes(texts.OWNER_ORDER_OVERVIEW_EMPTY), "AK4: orders off → not the «Ingen bestillinger ennå» text");
    const onHtml = view.ownerOrderOverviewHtml({ ...empty, ordersOff: false }, "ag-x");
    ok(onHtml.includes(texts.OWNER_ORDER_OVERVIEW_EMPTY) && !onHtml.includes(OFF), "AK4: orders on → the existing empty text, unchanged");
    eq(view.ownerOrderOverviewHtml(empty), view.ownerOrderOverviewHtml({ ...empty, ordersOff: false }, "ag-x"), "AK4: ordersOff absent = as before");
    // The menu name comes from the menu's constant (follows a rename).
    const T = shell.OWNER_SHELL_TEXTS as { features: string };
    const prev = T.features;
    try {
      T.features = "Innstillinger";
      const renamed = view.ownerOrderOverviewHtml({ ...empty, ordersOff: true }, "ag-x");
      ok(renamed.includes(`under «<a href="/eier/ag-x/valg">Innstillinger</a>».`) && !renamed.includes("Mine valg"),
        "AK4: the menu name follows OWNER_SHELL_TEXTS.features (no hard-coded «Mine valg»)");
    } finally {
      T.features = prev;
    }
    const withOrders = view.ownerOrderOverviewHtml({ ...empty, month: { received: 1, pickedUp: 0 }, total: { received: 2, pickedUp: 1 }, ordersOff: true }, "ag-x");
    ok(withOrders.includes("Siden start: 2 bestillinger, 1 hentet") && withOrders.includes(OFF), "AK4: with earlier orders the numbers stay and the off line follows");
  }

  // ══════════════════════════════════════════════════════════════════════════
  // Route level: «Mine valg», «Varer» and «Mine ordrer» on one DB
  // ══════════════════════════════════════════════════════════════════════════
  const initMod = require("../database/init") as typeof import("../database/init");
  const prevDb = initMod.__peekDbForTesting();
  const prevAllow = process.env[ALLOW_ENV];
  const prevGate = process.env[GATE_ENV];

  function findRouteHandler(router: any, path: string, method: "get" | "post"): Function {
    const layer = (router.stack as any[]).find((l: any) => l.route && l.route.path === path && l.route.methods?.[method]);
    if (!layer) throw new Error(`route not found: ${method.toUpperCase()} ${path}`);
    return layer.route.stack[layer.route.stack.length - 1].handle;
  }
  function makeReq(o: { params?: Record<string, string>; body?: any; query?: Record<string, string>; token?: string; method?: string }): any {
    const headers: Record<string, string> = { host: "rettfrabonden.com" };
    if (o.token) headers.authorization = `Bearer ${o.token}`;
    return {
      method: o.method ?? "GET", url: "/", path: "/", originalUrl: "/",
      params: o.params || {}, body: o.body, query: o.query || {}, headers, cookies: {},
      ip: "127.0.0.1", lang: "no", protocol: "https", hostname: "rettfrabonden.com",
      get(name: string) { return headers[name.toLowerCase()]; },
    };
  }
  function invoke(handler: Function, req: any): Promise<HandlerResult> {
    return new Promise((resolve) => {
      let status = 200;
      let settled = false;
      const headers: Record<string, string> = {};
      const settle = (body: any) => { if (!settled) { settled = true; resolve({ status, body, headers }); } };
      const res: any = {
        req,
        status(c: number) { status = c; return res; },
        json(p: any) { settle(p); return res; },
        send(p: any) { settle(p); return res; },
        redirect(c: number, loc: string) { status = c; settle({ __redirect: loc }); return res; },
        end() { settle(undefined); return res; },
        header() { return res; }, set() { return res; }, type() { return res; }, cookie() { return res; },
        setHeader(k: string, v: string) { headers[k.toLowerCase()] = String(v); return res; },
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
  const cart = require("../services/cart-service") as typeof import("../services/cart-service");

  try {
    initMod.__setDbForTesting(db as any);
    initMod.__initSchemaForTesting(db as any);
    cart.__setCartTestDb(db as any);
    delete process.env[GATE_ENV];
    for (const m of ["./owner-features", "./owner-orders"]) {
      try { delete require.cache[require.resolve(m)]; } catch { /* not loaded yet */ }
    }
    const featuresMod = require("./owner-features") as typeof import("./owner-features");
    const ordersMod = require("./owner-orders") as typeof import("./owner-orders");
    const items = require("../services/owner-items-view") as typeof import("../services/owner-items-view");
    const card = require("./owner-items-card") as typeof import("./owner-items-card");
    const rs = require("../owner-features/resolve") as typeof import("../owner-features/resolve");

    const IDS = {
      unchecked: "sf-unchecked", unver: "sf-unver", noProd: "sf-noprod", onlySwitch: "sf-onlyswitch",
      noProdUnchecked: "sf-noprod-unchecked", on: "sf-on",
    };
    seed(db, IDS.unchecked, { checked: "pending" });
    seed(db, IDS.unver, { isVerified: false });
    seed(db, IDS.noProd, { products: 0 });
    seed(db, IDS.onlySwitch);
    seed(db, IDS.noProdUnchecked, { products: 0, checked: "pending" });
    seed(db, IDS.on, { optIn: true });
    process.env[ALLOW_ENV] = Object.values(IDS).map((id) => `rfb:${id}`).join(",");

    const H = {
      page: findRouteHandler(featuresMod.default, "/eier/:agentId/valg", "get"),
      set: findRouteHandler(featuresMod.default, "/eier/:agentId/valg/sett", "post"),
      orders: findRouteHandler(ordersMod.default, "/eier/:agentId/ordrer", "get"),
    };
    const page = (id: string, query: Record<string, string> = {}) => invoke(H.page, makeReq({ params: { agentId: id }, query, token: `tok-${id}` }));
    const html = (r: HandlerResult) => String(r.body ?? "");
    const queryOf = (loc: string): Record<string, string> => {
      const qs = (loc.split("?")[1] || "").split("#")[0];
      const out: Record<string, string> = {};
      for (const pair of qs.split("&")) { if (!pair) continue; const [k, v] = pair.split("="); out[decodeURIComponent(k)] = decodeURIComponent(v || ""); }
      return out;
    };
    const optIn = (id: string) => (db.prepare("SELECT order_notifications_opt_in AS v FROM agents WHERE id = ?").get(id) as any).v;

    const LEAD = "Du kan ikke ta imot bestillinger ennå. Dette mangler:";
    const NO_ITEMS = "Du har ingen varer som kan bestilles ennå.";
    const GENERIC = "Dette valget kan ikke endres nå.";
    eq([texts.OWNER_ORDERS_NOT_READY_LEAD, texts.OWNER_ORDERS_NO_ITEMS, texts.OWNER_ORDERS_GO_TO_ITEMS], [LEAD, NO_ITEMS, "Gå til varene"], "AK2: the approved texts");

    // ── AK2: an item in stock, a profile that is not ready ─────────────────
    for (const [id, code] of [[IDS.unchecked, "profile_not_checked"], [IDS.unver, "owner_not_verified"]] as const) {
      const reason = rs.ORDER_REQUIREMENT_TEXTS[code].no;
      eq(cart.orderReadiness(db, id).orderable_if_on, 1, `AK2 ${code}: the fixture has one item that passes every product check`);
      const before = html(await page(id));
      ok(before.includes(LEAD) && before.includes(`<li>${reason}</li>`), `AK2 ${code} (before): «${LEAD}» + «${reason}»`);
      ok(!before.includes(NO_ITEMS), `AK2 ${code} (before): not «${NO_ITEMS}»`);
      ok(!before.includes(GENERIC), `AK2 ${code} (before): not «${GENERIC}»`);

      featuresMod.__resetOwnerFeaturesRateLimitForTesting();
      const p = await invoke(H.set, makeReq({ method: "POST", params: { agentId: id }, body: { key: "orders.enabled", value: "true", confirmed: "1" }, token: `tok-${id}` }));
      const loc = String(p.body?.__redirect ?? "");
      eq([p.status, queryOf(loc).melding, queryOf(loc).nokkel], [303, "sperret", "orders.enabled"], `AK2 ${code}: «Ja, slå på» is refused (melding=sperret)`);
      eq(optIn(id), 0, `AK2 ${code}: the refusal wrote nothing`);
      const after = html(await page(id, queryOf(loc)));
      const toast = (after.match(/<div class="mv-toast[^"]*mv-toast-error"[^>]*>[\s\S]*?<\/div>/) || [""])[0];
      ok(toast.includes(`<span>${LEAD}</span>`) && toast.includes(`<li>${reason}</li>`), `AK2 ${code} (after): the message is «${LEAD}» + «${reason}» (got ${JSON.stringify(toast)})`);
      ok(!after.includes(GENERIC), `AK2 ${code} (after): «${GENERIC}» is not shown`);
      ok(!after.includes(NO_ITEMS), `AK2 ${code} (after): not «${NO_ITEMS}»`);
    }
    {
      // Without items and with the profile not ready: the profile first, then the items with «Gå til varene».
      const before = html(await page(IDS.noProdUnchecked));
      const reason = rs.ORDER_REQUIREMENT_TEXTS.profile_not_checked.no;
      const iR = before.indexOf(`<li>${reason}</li>`);
      const iP = before.indexOf(NO_ITEMS);
      ok(before.includes(LEAD) && iR > 0 && iP > iR, "AK2/AK3: order of reasons — the profile first, then the items");
      ok(/Du har ingen varer som kan bestilles ennå\. <a class="ep-btn ep-btn-secondary" href="[^"]+">Gå til varene<\/a>/.test(before), "AK2: the items line has the «Gå til varene» button");
      const q = { melding: "sperret", nokkel: "orders.enabled" };
      const toast = (html(await page(IDS.noProdUnchecked, q)).match(/<div class="mv-toast[^"]*mv-toast-error"[^>]*>[\s\S]*?<\/div>/) || [""])[0];
      ok(toast.includes(`<li>${reason}</li><li>${NO_ITEMS}</li>`), `AK2 (after): the refused switch-on lists the profile, then the items (got ${JSON.stringify(toast)})`);
    }
    {
      // A ready owner with items: no «Dette mangler» block, the count line as before.
      const g = html(await page(IDS.onlySwitch));
      ok(!g.includes(LEAD) && g.includes("Du har 1 vare som kan bestilles.") && !g.includes(NO_ITEMS), "AK2: ready with one item → «Du har 1 vare som kan bestilles.», no block");
    }

    // ── AK3: «Varer» and «Mine valg» do not point at each other ────────────
    const now = new Date();
    const varer = (id: string) => card.renderOwnerItemsSection({ agentId: id, model: items.readOwnerItems(id, db, now), now, canEdit: true, returnTo: "varer" } as any);
    const VALG_LINK = (id: string) => `href="/eier/${id}/valg"`;
    {
      const id = IDS.noProd;
      const v = varer(id);
      const valg = html(await page(id));
      ok(!v.includes(VALG_LINK(id)), "AK3 (no items, orders off): «Varer» does not link to «Mine valg»");
      ok(valg.includes(NO_ITEMS) && valg.includes(">Gå til varene</a>"), "AK3 (no items, orders off): «Mine valg» names the items and links to them");
    }
    {
      const id = IDS.onlySwitch;
      const m = items.readOwnerItems(id, db, now);
      eq(m.profile_reasons.map((r) => r.code), ["orders_off"], "AK3 (switch only): the one reason is orders_off");
      const v = varer(id);
      ok(v.includes(`<a ${VALG_LINK(id)}>Gå til Mine valg</a>`), "AK3 (switch only): «Varer» links to «Mine valg»");
      const valg = html(await page(id));
      ok(!valg.includes(NO_ITEMS) && !valg.includes(LEAD), "AK3 (switch only): «Mine valg» does not send the owner back to «Varer» for items");
    }
    {
      const id = IDS.unchecked;
      const m = items.readOwnerItems(id, db, now);
      eq(m.profile_reasons.map((r) => r.code), ["profile_not_checked", "orders_off"], "AK3 (unchecked, orders off): the profile first, the switch last");
      const v = varer(id);
      ok(!v.includes(VALG_LINK(id)) && v.includes(`data-reason="profile_not_checked"`), "AK3 (unchecked, orders off): «Varer» shows the reason, no link to «Mine valg»");
    }
    {
      const id = IDS.unver;
      const m = items.readOwnerItems(id, db, now);
      eq(m.profile_reasons.map((r) => r.code), ["owner_not_verified", "orders_off"], "AK3 (not verified, orders off): the profile first, the switch last");
      ok(!varer(id).includes(VALG_LINK(id)), "AK3 (not verified): no link to «Mine valg»");
    }
    {
      const id = IDS.on;
      const m = items.readOwnerItems(id, db, now);
      eq([m.profile_reasons, m.choicesLink], [[], false], "AK3 (ready, orders on): no profile block");
    }

    // ── AK4: the «Mine ordrer» route ───────────────────────────────────────
    {
      const off = html(await invoke(H.orders, makeReq({ params: { agentId: IDS.onlySwitch }, token: `tok-${IDS.onlySwitch}` })));
      ok(off.includes(texts.OWNER_ORDERS_OFF_LINE) && off.includes(`<a href="/eier/${IDS.onlySwitch}/valg">${shell.OWNER_SHELL_TEXTS.features}</a>`),
        "AK4 (route): orders off → «Mine ordrer» says so and links to «Mine valg»");
      ok(!off.includes(texts.OWNER_ORDER_OVERVIEW_EMPTY), "AK4 (route): orders off → not the empty text");
      const on = html(await invoke(H.orders, makeReq({ params: { agentId: IDS.on }, token: `tok-${IDS.on}` })));
      ok(on.includes(texts.OWNER_ORDER_OVERVIEW_EMPTY) && !on.includes(texts.OWNER_ORDERS_OFF_LINE), "AK4 (route): orders on → the existing empty text");
    }
  } catch (err: any) {
    sum.failed++;
    sum.failures.push(`✗ unexpected error: ${err?.stack || err}`);
  } finally {
    console.log = prevLog;
    try { cart.__setCartTestDb(null as any); } catch { /* ignore */ }
    if (prevDb) initMod.__setDbForTesting(prevDb as any);
    if (prevAllow === undefined) delete process.env[ALLOW_ENV]; else process.env[ALLOW_ENV] = prevAllow;
    if (prevGate === undefined) delete process.env[GATE_ENV]; else process.env[GATE_ENV] = prevGate;
    db.close();
  }
  return sum;
}

if (require.main === module) {
  runOwnerSmaafeilEiersiderTests({ log: true }).then((r) => {
    console.log(`\nowner-smaafeil-eiersider: ${r.passed} passed, ${r.failed} failed`);
    for (const f of r.failures) console.log(f);
    process.exit(r.failed ? 1 : 0);
  });
}
