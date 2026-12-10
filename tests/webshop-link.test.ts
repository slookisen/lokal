/**
 * webshop-link.test.ts — A2A dev-request 2026-11-21-rfb-kjop-i-nettbutikken-
 * for-produsenter-med-egen-butikk, skive 2 («eiervalget»).
 *
 * Covers:
 *   rule      the link rule of spec §5.1 with S2 = A and the board's
 *             additions (services/webshop-link.ts webshopLinkFor /
 *             webshopLinkRejection), AK3: a product page on the website's own
 *             host passes; another domain, a look-alike or a sub-domain does
 *             not; «www.» on either side is the same host; an IDN website and
 *             its punycode form are the same host (shop_domain in Unicode);
 *             /products.json, /wp-json/, /wc/store/ and ?rest_route= are API
 *             addresses; the front page («/», index.html, the website address
 *             itself) gets no link; owner_manual / enrichment / an unconfirmed
 *             import / no source_url / a non-http URL get no link; a category
 *             label and alcohol get no link (an alcohol-free drink does).
 *   column    agents.webshop_link_opt_in exists, defaults to 0, and the
 *             schema init can run twice.
 *   flag off  orders.webshop is coming_soon: a write is refused (409
 *             coming_soon), nothing is stored, webshopLinkActiveFor is false;
 *             orders.enabled answers exactly as with its pre-slice entry
 *             (enableRequires orderGateReady only) — on, no-op, off, and the
 *             not-ready refusal (AK4).
 *   flag on   default off → on → off → on again (column follows, the shared
 *             decision follows); mutual exclusion both ways (409 with T4 and
 *             with T6, nothing written); no approved product with a link →
 *             409 with T5; a value already on is never refused or changed by
 *             an enableRequires condition, and switching off is always
 *             allowed; off the pilot list → requirement_not_met («Kommer
 *             snart.»), a stored 1 has no effect; unclaimed and unbadged
 *             profiles are refused; the owner API answers 409 with the texts;
 *             the «Mine valg» page names T5 after a refused switch-on, and
 *             keeps its old text for every other refusal.
 *
 * Real router + services on the production schema in an in-memory DB.
 * Exported runWebshopLinkTests({log}) -> TestSummary; wired into tests/test.ts.
 * Standalone: npx tsx tests/webshop-link.test.ts
 */

import Database from "better-sqlite3";
import { domainToASCII } from "url";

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

const KEY = "orders.webshop";
const FLAG = "RFB_WEBSHOP_LINK_ENABLED";
const ALLOW_ENV = "OWNER_FEATURES_ALLOWED_SUBJECTS";
const SAVED_ENV = [FLAG, ALLOW_ENV, "OWNER_VERIFIED_OWNER_GATE_ENABLED", "OWNER_UNIFIED_SESSION_ENABLED", "OWNER_FEATURES_ENFORCE",
  "ORDER_CAP_OPEN_PENDING_PER_BUYER", "ORDER_CAP_NEW_PER_PRODUCER_PER_DAY", "OWNER_FEATURE_TIERS", "OWNER_BETA_MODE"];

// Spec §7, verbatim (approved by Daniel 2026-12-06).
const T4 = { no: "Slå av «Ta imot bestillinger» først. Bare ett av de to valgene kan være på.", en: "Switch off «Accept orders» first. Only one of the two can be on." };
const T5 = { no: "Du har ingen godkjente varer med lenke til nettbutikken din. Hent varene fra nettsiden din først.", en: "You have no approved products with a link to your online shop. Import your products from your website first." };
const T6 = { no: "Slå av «Send kunden til nettbutikken min» først. Bare ett av de to valgene kan være på.", en: "Switch off «Send customers to my online shop» first. Only one of the two can be on." };

const SHOP = "w-shop";        // owner, verified, one approved product with a link, on the pilot list
const NOLINK = "w-nolink";    // owner, verified, products but none passes the rule
const ORDERS = "w-orders";    // owner, verified, orders on, an approved product with a link
const OFFLIST = "w-offlist";  // like SHOP, but not on the pilot list
const UNCLAIMED = "w-unclaimed";
const UNBADGED = "w-unbadged";

export async function runWebshopLinkTests(opts: { log?: boolean } = {}): Promise<TestSummary> {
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

  function findRouteHandler(router: any, p: string, method: "get" | "post" | "put"): Function {
    const layer = (router.stack as any[]).find((l: any) => l.route && l.route.path === p && l.route.methods?.[method]);
    if (!layer) throw new Error(`route not found: ${method.toUpperCase()} ${p}`);
    return layer.route.stack[layer.route.stack.length - 1].handle;
  }
  function makeReq(o: { params?: Record<string, string>; body?: any; query?: Record<string, string>; token?: string }): any {
    const headers: Record<string, string> = { host: "rettfrabonden.com" };
    if (o.token) headers.authorization = `Bearer ${o.token}`;
    return {
      method: "GET", url: "/", path: "/", originalUrl: "/",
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

  // ── rule: the link rule, pure (AK3) ─────────────────────────────────────
  const svc = require("../src/services/webshop-link") as typeof import("../src/services/webshop-link");
  {
    const SITE = "https://www.solvanggard.com";
    const row = (o: Partial<import("../src/services/webshop-link").WebshopLinkRow> = {}): import("../src/services/webshop-link").WebshopLinkRow => ({
      name: "Bivoksark XL", price_nok: 189, category: "other", source: "owner_import",
      source_url: "https://solvanggard.com/products/bivoksark-xl", owner_confirmed_at: "2026-11-21T08:00:00Z", ...o,
    });
    const why = (o: Partial<import("../src/services/webshop-link").WebshopLinkRow>, site: string | null = SITE) => svc.webshopLinkRejection(row(o), site);

    assertEq(svc.webshopLinkFor(row(), SITE), { url: "https://solvanggard.com/products/bivoksark-xl", shopDomain: "solvanggard.com" },
      "rule: a confirmed import on the website's own host gets a link (website with www., link without)");
    assertEq(why({ source: "owner_auto_sync" }), null, "rule: owner_auto_sync counts as approved from the website");
    assertEq(why({ source_url: "https://www.solvanggard.com/products/bivoksark-xl" }, "solvanggard.com"), null, "rule: www. on the link, bare domain as website → same host");
    assertEq(why({ source_url: "https://SOLVANGGARD.com./products/x" }), null, "rule: upper case and a trailing dot → same host");
    assertEq(why({ source_url: "http://solvanggard.com/kategori/honning" }), null, "rule (S2 = A): any page on the own domain except the front page and API addresses, http too");
    // AK3: other domains.
    assertEq(why({ source_url: "https://annengard.no/products/bivoksark-xl" }), "other_domain", "rule (AK3): another domain → no link");
    assertEq(why({ source_url: "https://solvanggard.com.evil.example/products/x" }), "other_domain", "rule (AK3): a look-alike host → no link");
    assertEq(why({ source_url: "https://shop.solvanggard.com/products/x" }), "other_domain", "rule (AK3): another sub-domain than the website's → no link");
    assertEq(why({ source_url: "https://solvanggard.myshopify.com/products/x" }), "other_domain", "rule (AK3): the platform's own domain → no link");
    // IDN.
    {
      const site = "https://www.gårdsbutikk.no/";
      const puny = domainToASCII("gårdsbutikk.no");
      assertTrue(puny.startsWith("xn--"), "rule (IDN): fixture host has a punycode form");
      assertEq(svc.webshopLinkFor(row({ source_url: `https://${puny}/vare/lynghonning` }), site),
        { url: `https://${puny}/vare/lynghonning`, shopDomain: "gårdsbutikk.no" }, "rule (IDN): punycode link on a Unicode website → link, shop domain in Unicode");
      assertEq(why({ source_url: "https://gårdsbutikk.no/vare/lynghonning" }, `https://www.${puny}`), null, "rule (IDN): Unicode link on a punycode website → same host");
      assertEq(why({ source_url: "https://gardsbutikk.no/vare/lynghonning" }, site), "other_domain", "rule (IDN): the ASCII look-alike without å is another domain");
    }
    // API addresses.
    assertEq(why({ source_url: "https://solvanggard.com/products.json" }), "api_address", "rule: /products.json → no link");
    assertEq(why({ source_url: "https://solvanggard.com/collections/all/products.json?page=2" }), "api_address", "rule: a collection's products.json → no link");
    assertEq(why({ source_url: "https://solvanggard.com/wp-json/wc/store/v1/products/12" }), "api_address", "rule: /wp-json/ → no link");
    assertEq(why({ source_url: "https://solvanggard.com/wc/store/products" }), "api_address", "rule: /wc/store/ → no link");
    assertEq(why({ source_url: "https://solvanggard.com/?rest_route=/wc/store/v1/products" }), "api_address", "rule: ?rest_route= (WordPress API) → no link");
    assertEq(why({ source_url: "https://solvanggard.com/products/bivoksark-xl.js" }), "api_address", "rule: a .js product feed → no link");
    // Front page.
    assertEq(why({ source_url: "https://solvanggard.com/" }), "front_page", "rule: the front page / → no link");
    assertEq(why({ source_url: "https://www.solvanggard.com" }), "front_page", "rule: the front page without a slash → no link");
    assertEq(why({ source_url: "https://solvanggard.com/?ref=x" }), "front_page", "rule: the front page with a query → no link");
    assertEq(why({ source_url: "https://solvanggard.com/index.html" }), "front_page", "rule: /index.html → no link");
    assertEq(why({ source_url: "https://gard.no/butikk/" }, "https://gard.no/butikk"), "front_page", "rule: the website address itself (shop under a sub-path) → no link");
    assertEq(why({ source_url: "https://gard.no/butikk/honning" }, "https://gard.no/butikk"), null, "rule: a page under that sub-path → link");
    // Owner-approved only.
    assertEq(why({ source: "owner_manual" }), "not_owner_confirmed", "rule (AK3): owner_manual (typed in by hand) → no link");
    assertEq(why({ source: "owner_manual", source_url: null }), "not_owner_confirmed", "rule (AK3): owner_manual without source_url → no link");
    assertEq(why({ source: "enrichment" }), "not_owner_confirmed", "rule: a scraped (enrichment) row → no link");
    assertEq(why({ source: "owner" }), "not_owner_confirmed", "rule: a row added in the owner portal → no link");
    assertEq(why({ owner_confirmed_at: null }), "not_owner_confirmed", "rule: an import the owner has not confirmed → no link");
    assertEq(why({ owner_confirmed_at: "  " }), "not_owner_confirmed", "rule: a blank confirmation stamp → no link");
    assertEq(why({ source_url: null }), "no_source_url", "rule: a confirmed import without source_url → no link");
    assertEq(why({ source_url: "javascript:alert(1)" }), "not_http", "rule: a javascript: URL → no link");
    assertEq(why({ source_url: "ftp://solvanggard.com/products/x" }), "not_http", "rule: ftp → no link");
    assertEq(why({ source_url: "/products/bivoksark-xl" }), "not_http", "rule: a relative path → no link");
    assertEq(why({ source_url: "https://kunde:pass@solvanggard.com/products/x" }), "not_http", "rule: credentials in the URL → no link");
    assertEq(why({}, null), "no_website", "rule: no website → no link");
    assertEq(why({}, "ikke en adresse"), "no_website", "rule: an unusable website → no link");
    // Category label and alcohol (board addition: alcohol never gets a link).
    assertEq(why({ name: "Honning", price_nok: null, source_url: "https://solvanggard.com/kategori/honning" }), "category_label", "rule: a category label (no price) → no link");
    assertEq(why({ name: "Eplesider tørr", category: "beverages", source_url: "https://solvanggard.com/products/eplesider" }), "alcohol", "rule (board): cider → no link");
    assertEq(why({ name: "Gårdspils 0,5 l", category: "beverages", source_url: "https://solvanggard.com/products/pils" }), "alcohol", "rule (board): beer → no link");
    assertEq(why({ name: "Rødvin", source_url: "https://solvanggard.com/products/rodvin" }), "alcohol", "rule (board): wine → no link");
    assertEq(why({ name: "Eplemost", category: "beverages", source_url: "https://solvanggard.com/products/eplemost" }), null, "rule: an alcohol-free apple must keeps its link");
    assertEq(svc.webshopLinkFor(row({ name: "Eplesider", category: "beverages" }), SITE), null, "rule: webshopLinkFor answers null for a rejected row");
    // Fail-closed (review N6): a classifier error counts as alcohol → no link.
    svc.__setWebshopAlcoholClassifierForTesting(() => { throw new Error("classifier down"); });
    try {
      assertEq(why({ name: "Lynghonning", category: "honey", source_url: "https://solvanggard.com/products/lynghonning" }), "alcohol",
        "rule (fail-closed): the alcohol classifier throws → no link");
    } finally {
      svc.__setWebshopAlcoholClassifierForTesting(null);
    }
    assertEq(why({ name: "Lynghonning", category: "honey", source_url: "https://solvanggard.com/products/lynghonning" }), null,
      "rule (fail-closed): the real classifier back → the same row gets its link");
  }

  // ── switch probe: restoreValues writes off-values first (review N2) ─────
  {
    const probe = require("../src/owner-features/switch-probe") as typeof import("../src/owner-features/switch-probe");
    const byKey: Record<string, any> = {
      "orders.enabled": { value: true }, "orders.webshop": { value: false }, "products.stock_check": { value: true },
      "contact.address": { value: "full" }, "orders.email": { value: null },
    };
    assertEq(probe.restoreValuesOrder({ byKey }, ["products.stock_check", "orders.enabled", "orders.webshop", "contact.address", "orders.email", "unknown.key"]),
      ["orders.webshop", "contact.address", "orders.email", "unknown.key", "products.stock_check", "orders.enabled"],
      "probe: restoreValues writes every non-true start value first, then the true ones, each in the given order");
    assertEq(probe.restoreValuesOrder({ byKey }, ["orders.enabled", "orders.webshop"]), ["orders.webshop", "orders.enabled"],
      "probe: orders.webshop back off before orders.enabled back on (S1 = A)");
  }

  // ── DB, resolver, owner API and page ───────────────────────────────────
  const initMod = require("../src/database/init") as typeof import("../src/database/init");
  const prevDb = initMod.__peekDbForTesting();
  const prevEnv: Record<string, string | undefined> = {};
  for (const k of SAVED_ENV) prevEnv[k] = process.env[k];
  const prevLog = console.log;
  const prevErr = console.error;
  if (!log) { console.log = () => { /* silence */ }; console.error = () => { /* silence */ }; }

  const db = new Database(":memory:");
  db.pragma("journal_mode = DELETE");
  db.pragma("foreign_keys = OFF");
  let cartSvc: typeof import("../src/services/cart-service") | null = null;

  try {
    initMod.__setDbForTesting(db as any);
    initMod.__initSchemaForTesting(db as any);
    for (const k of SAVED_ENV) delete process.env[k];
    process.env.ORDER_CAP_OPEN_PENDING_PER_BUYER = "1000";
    process.env.ORDER_CAP_NEW_PER_PRODUCER_PER_DAY = "1000";
    for (const m of ["../src/routes/owner-portal", "../src/routes/owner-features"]) {
      try { delete require.cache[require.resolve(m)]; } catch { /* not loaded yet */ }
    }
    const featuresMod = require("../src/routes/owner-features") as typeof import("../src/routes/owner-features");
    const reg = require("../src/owner-features/registry") as typeof import("../src/owner-features/registry");
    const rs = require("../src/owner-features/resolve") as typeof import("../src/owner-features/resolve");
    cartSvc = require("../src/services/cart-service") as typeof import("../src/services/cart-service");
    cartSvc.__setCartTestDb(db as any);

    // ── column ──
    {
      const cols = (db.prepare("PRAGMA table_info(agents)").all() as Array<{ name: string; dflt_value: string | null; notnull: number }>)
        .filter((c) => c.name === "webshop_link_opt_in");
      assertEq(cols.map((c) => [c.dflt_value, c.notnull]), [["0", 1]], "column: agents.webshop_link_opt_in INTEGER NOT NULL DEFAULT 0");
      let again = true;
      try { initMod.__initSchemaForTesting(db as any); } catch { again = false; }
      assertTrue(again, "column: the schema init runs twice (the migration is idempotent)");
    }

    const emailOf = (id: string) => `post@${id}.example.no`;
    const seed = (id: string, o: { claimed: boolean; isVerified: boolean; ordersOn?: boolean }) => {
      db.prepare(
        `INSERT INTO agents
           (id, name, description, provider, contact_email, url, role, api_key, lat, lng, city,
            categories, tags, trust_score, is_active, is_verified, origin, vertical_id, catalog_hidden, claimed_at,
            order_notifications_opt_in)
         VALUES (?, ?, 'Testprodusent for nettbutikkvalget.', 'test', ?, ?, 'producer', ?, 59.9139, 10.7522, 'Oslo', '["honey"]', '[]', 0.7, 1, ?, 'discovery', 'rfb', 1, ?, ?)`,
      ).run(id, `Nettbutikk Gard ${id}`, emailOf(id), `https://${id}.example.no`, `key-${id}`, o.isVerified ? 1 : 0,
        o.claimed ? "2026-10-01T00:00:00.000Z" : null, o.ordersOn ? 1 : 0);
      db.prepare(
        `INSERT INTO agent_knowledge (agent_id, email, website, about, verification_status, verified_second_line, url_last_status, url_last_probed)
         VALUES (?, ?, ?, 'Liten gård med honning.', 'verified', 0, 200, datetime('now'))`,
      ).run(id, emailOf(id), `https://www.${id}.example.no`);
      // A producer-confirmed row (the real-order gate counts it) — never a link (source enrichment).
      db.prepare(
        `INSERT INTO products (id, agent_id, name, name_norm, price_nok, unit, availability, category, availability_source)
         VALUES (?, ?, 'Sommerhonning', 'sommerhonning', 120, 'glass', 'in_stock', 'honey', 'admin_producer_confirmed')`,
      ).run(`p-${id}`, id);
      db.prepare("INSERT INTO magic_links (id, email, token, agent_id, used, created_at, expires_at) VALUES (?, ?, ?, ?, 1, ?, ?)")
        .run(`mlsess_${id}`, emailOf(id), `tok-${id}`, id, new Date().toISOString(), new Date(Date.now() + 86_400_000).toISOString());
    };
    const linkedProduct = (id: string, o: { source?: string; url?: string; name?: string; confirmed?: boolean } = {}) => {
      const name = o.name ?? "Lynghonning";
      db.prepare(
        `INSERT INTO products (id, agent_id, name, name_norm, price_nok, unit, availability, category, source, source_url, fetched_at, owner_confirmed_at)
         VALUES (?, ?, ?, ?, 149, 'glass', 'in_stock', 'honey', ?, ?, '2026-11-20T15:42:01Z', ?)`,
      ).run(`pw-${id}-${name.toLowerCase()}`, id, name, name.toLowerCase(), o.source ?? "owner_import",
        o.url ?? `https://${id}.example.no/produkt/${name.toLowerCase()}`, o.confirmed === false ? null : "2026-11-21T08:00:00Z");
    };
    seed(SHOP, { claimed: true, isVerified: true });
    linkedProduct(SHOP);
    seed(NOLINK, { claimed: true, isVerified: true });
    linkedProduct(NOLINK, { source: "owner_manual", name: "Skrevetinn" });
    linkedProduct(NOLINK, { name: "Annetdomene", url: "https://markedsplass.example.com/produkt/annetdomene" });
    linkedProduct(NOLINK, { name: "Forside", url: `https://${NOLINK}.example.no/` });
    linkedProduct(NOLINK, { name: "Apiadresse", url: `https://${NOLINK}.example.no/products.json` });
    linkedProduct(NOLINK, { name: "Ubekreftet", confirmed: false });
    linkedProduct(NOLINK, { name: "Eplesider" });
    seed(ORDERS, { claimed: true, isVerified: true, ordersOn: true });
    linkedProduct(ORDERS);
    seed(OFFLIST, { claimed: true, isVerified: true });
    linkedProduct(OFFLIST);
    seed(UNCLAIMED, { claimed: false, isVerified: false });
    linkedProduct(UNCLAIMED);
    seed(UNBADGED, { claimed: true, isVerified: false });
    linkedProduct(UNBADGED);
    process.env[ALLOW_ENV] = [SHOP, NOLINK, ORDERS, UNCLAIMED, UNBADGED].map((id) => `rfb:${id}`).join(",");

    assertEq(svc.webshopLinkedProducts(db, SHOP).map((p) => [p.productId, p.url, p.shopDomain, p.fetchedAt]),
      [[`pw-${SHOP}-lynghonning`, `https://${SHOP}.example.no/produkt/lynghonning`, `${SHOP}.example.no`, "2026-11-20T15:42:01Z"]],
      "db: the one approved product with a link (the producer-confirmed row has none)");
    assertEq([svc.hasWebshopLinks(db, SHOP), svc.hasWebshopLinks(db, NOLINK)], [true, false],
      "db: hasWebshopLinks — yes with one; no when every row fails the rule (owner_manual, other domain, front page, API, unconfirmed, alcohol)");

    const H = {
      put: findRouteHandler(featuresMod.default, "/api/owner/:id/features/:key", "put"),
      page: findRouteHandler(featuresMod.default, "/eier/:agentId/valg", "get"),
    };
    const put = (id: string, key: string, value: unknown) => {
      featuresMod.__resetOwnerFeaturesRateLimitForTesting();
      return invoke(H.put, makeReq({ params: { id, key }, body: { value }, token: `tok-${id}` }));
    };
    const pageHtml = async (id: string, query: Record<string, string>) =>
      String((await invoke(H.page, makeReq({ params: { agentId: id }, query, token: `tok-${id}` }))).body ?? "");
    const set = (id: string, key: string, value: boolean, registry?: import("../src/owner-features/registry").OwnerFeatureEntry[]) =>
      rs.setOwnerFeatureValue("rfb", id, key, value, { actor: "owner", detail: emailOf(id) }, { db, ...(registry ? { registry } : {}) });
    const col = (id: string) => (db.prepare("SELECT webshop_link_opt_in AS v FROM agents WHERE id = ?").get(id) as { v: number }).v;
    const ordersCol = (id: string) => (db.prepare("SELECT order_notifications_opt_in AS v FROM agents WHERE id = ?").get(id) as { v: number }).v;
    const audits = (id: string, key: string) => (db.prepare("SELECT COUNT(*) AS n FROM owner_feature_audit WHERE subject_id = ? AND key = ?").get(id, key) as { n: number }).n;
    const value = (id: string, key: string) => rs.resolveOwnerFeature("rfb", id, key as any, { db }).value;
    const active = (id: string) => svc.webshopLinkActiveFor(id, { db });

    // ── registry wiring ──
    const e = reg.getOwnerFeature(KEY);
    assertEq([e.type, e.group, e.status, e.liveFlag, e.storage?.column, e.default, e.requires, e.enableRequires, e.consent, e.outward, e.since, e.devRequest],
      ["switch", "orders", "live", FLAG, "agents.webshop_link_opt_in", { owner: false, unclaimed: false },
        ["verifiedOwner", "isVerifiedBadge", "webshopPilot"], ["ordersOff", "hasWebshopLinks"], false, false, "2026-12-08",
        "2026-11-21-rfb-kjop-i-nettbutikken-for-produsenter-med-egen-butikk"],
      "registry: orders.webshop as the spec proposes (switch, off for all, verified owner + badge, pilot, ordersOff + hasWebshopLinks, the flag)");
    assertEq([e.label, e.description, e.confirmOn], [
      { no: "Send kunden til nettbutikken min", en: "Send customers to my online shop" },
      { no: "Varene dine vises med pris og en lenke til varen i nettbutikken din. Kunden kjøper der, og pris og lager gjelder der. Kunden kan ikke bestille hos Rett fra Bonden.",
        en: "Your products are shown with price and a link to the product in your online shop. The customer buys there, and price and stock apply there. The customer cannot order through Rett fra Bonden." },
      { no: "Bare varer du har godkjent fra nettsiden din, får lenke. Du kan slå det av når som helst.",
        en: "Only products you have approved from your website get a link. You can switch it off at any time." },
    ], "registry: T1, T2 and T3 verbatim");
    const ordersEntry = reg.getOwnerFeature("orders.enabled");
    assertEq(ordersEntry.enableRequires, ["webshopOff", "orderGateReady"], "registry: orders.enabled also needs webshopOff to switch on");
    assertEq(reg.OWNER_FEATURE_KEYS.indexOf(KEY as any), reg.OWNER_FEATURE_KEYS.indexOf("orders.enabled") + 1, "registry: the key stands right after orders.enabled in «Bestillinger»");

    // ── flag off (AK4) ──
    for (const v of [undefined, "0", "false", "yes"]) {
      if (v === undefined) delete process.env[FLAG]; else process.env[FLAG] = v;
      const L = `flag off (${v ?? "unset"})`;
      const r = set(SHOP, KEY, true);
      assertEq([r.kind, (r as any).block, col(SHOP), audits(SHOP, KEY)], ["blocked", "coming_soon", 0, 0], `${L}: switching on → blocked coming_soon, nothing written`);
      assertEq([value(SHOP, KEY), active(SHOP)], [false, false], `${L}: resolves off, never in effect`);
    }
    delete process.env[FLAG];
    {
      // A stored 1 (e.g. after a rollback) has no effect while the flag is off.
      db.prepare("UPDATE agents SET webshop_link_opt_in = 1 WHERE id = ?").run(SHOP);
      assertEq([value(SHOP, KEY), active(SHOP)], [false, false], "flag off: a stored column 1 has no effect (rollback)");
      db.prepare("UPDATE agents SET webshop_link_opt_in = 0 WHERE id = ?").run(SHOP);
    }
    {
      // orders.enabled answers exactly as with its pre-slice entry.
      const legacyReg = reg.OWNER_FEATURE_REGISTRY
        .filter((x) => x.key !== KEY)
        .map((x) => (x.key === "orders.enabled" ? { ...x, enableRequires: ["orderGateReady" as const] } : x));
      const strip = (o: any) => JSON.parse(JSON.stringify(o));
      // Two identical producers: the same steps on the current entry (A) and on the pre-slice entry (B).
      const A = "w-ak4-now", B = "w-ak4-before";
      seed(A, { claimed: true, isVerified: true });
      seed(B, { claimed: true, isVerified: true });
      const steps: Array<[string, boolean]> = [["on", true], ["no-op", true], ["off", false], ["on again", true], ["off again", false]];
      for (const [label, v] of steps) {
        const now = set(A, "orders.enabled", v);
        const before = set(B, "orders.enabled", v, legacyReg);
        assertEq(strip(now), strip(before), `flag off (AK4): orders.enabled ${label} answers exactly as before`);
        assertEq(ordersCol(A), ordersCol(B), `flag off (AK4): orders.enabled ${label} writes the same column value`);
      }
      db.prepare("UPDATE agent_knowledge SET verification_status = 'pending' WHERE agent_id = ?").run(NOLINK);
      const now = set(NOLINK, "orders.enabled", true);
      const before = set(NOLINK, "orders.enabled", true, legacyReg);
      assertEq([strip(now), now.kind], [strip(before), "blocked"], "flag off (AK4): the not-ready refusal (orderGateReady) is unchanged");
      db.prepare("UPDATE agent_knowledge SET verification_status = 'verified' WHERE agent_id = ?").run(NOLINK);
      const html = await pageHtml(NOLINK, { melding: "sperret", nokkel: "orders.enabled" });
      db.prepare("UPDATE agent_knowledge SET verification_status = 'pending' WHERE agent_id = ?").run(NOLINK);
      const htmlPending = await pageHtml(NOLINK, { melding: "sperret", nokkel: "orders.enabled" });
      db.prepare("UPDATE agent_knowledge SET verification_status = 'verified' WHERE agent_id = ?").run(NOLINK);
      // Småfeil punkt 2 (styret T9): a not-ready profile now names what is missing instead of the generic text.
      assertTrue(html.includes("Dette valget kan ikke endres nå.") && htmlPending.includes("Du kan ikke ta imot bestillinger ennå. Dette mangler:")
        && htmlPending.includes("Rett fra Bonden har ikke kontrollert profilen ennå.") && !htmlPending.includes("Dette valget kan ikke endres nå."),
        "flag off (AK4): the refusal text for orders.enabled is the old one when ready, and names the missing check when not");
    }

    // ── flag on ──
    process.env[FLAG] = "1";
    // default → on → off → on again
    assertEq([value(SHOP, KEY), col(SHOP), active(SHOP)], [false, 0, false], "flag on [default]: off, column 0, not in effect");
    for (const [label, v] of [["on", true], ["off", false], ["on again", true]] as Array<[string, boolean]>) {
      const r = set(SHOP, KEY, v);
      assertEq([r.kind, (r as any).changed, col(SHOP), value(SHOP, KEY), active(SHOP)], ["ok", true, v ? 1 : 0, v, v], `flag on [${label}]: written, column ${v ? 1 : 0}, in effect = ${v}`);
    }
    assertEq(audits(SHOP, KEY), 3, "flag on: one owner_feature_audit row per change");

    // T6: webshop on → orders.enabled on refused (webshopOff), nothing written.
    {
      const a0 = audits(SHOP, "orders.enabled");
      const r = set(SHOP, "orders.enabled", true);
      assertEq([r.kind, (r as any).block, (r as any).reason, ordersCol(SHOP), audits(SHOP, "orders.enabled") - a0],
        ["blocked", "requirement_not_met", T6, 0, 0], "T6: webshop on → switching orders on → 409 with T6, nothing written");
      const api = await put(SHOP, "orders.enabled", true);
      assertEq([api.status, api.body?.error, api.body?.reason, api.body?.reason_en], [409, "requirement_not_met", T6.no, T6.en], "T6: the owner API answers 409 with T6 (NO + EN)");
      assertEq(set(SHOP, "orders.enabled", false).kind, "ok", "T6: switching orders off stays allowed (no-op)");
    }
    // A value already on is never refused or changed by enableRequires; off is always allowed.
    {
      db.prepare("UPDATE products SET source = 'owner_manual' WHERE id = ?").run(`pw-${SHOP}-lynghonning`);
      assertEq([value(SHOP, KEY), active(SHOP)], [true, true], "on stays on: the link product gone → the switch is not changed by it");
      const same = set(SHOP, KEY, true);
      assertEq([same.kind, (same as any).changed], ["ok", false], "on stays on: switching on again is a no-op, never refused");
      const off = set(SHOP, KEY, false);
      assertEq([off.kind, col(SHOP)], ["ok", 0], "off always allowed: switched off without any link product");
      const on = set(SHOP, KEY, true);
      assertEq([on.kind, (on as any).reason, col(SHOP)], ["blocked", T5, 0], "T5: now no approved product with a link → 409 with T5");
      db.prepare("UPDATE products SET source = 'owner_import' WHERE id = ?").run(`pw-${SHOP}-lynghonning`);
      assertEq([set(SHOP, KEY, true).kind, col(SHOP), active(SHOP)], ["ok", 1, true], "T5: the link product back → switched on");
    }

    // T4: orders on → webshop on refused (ordersOff).
    {
      assertEq(value(ORDERS, "orders.enabled"), true, "T4 setup: orders on");
      const r = set(ORDERS, KEY, true);
      assertEq([r.kind, (r as any).block, (r as any).reason, col(ORDERS), audits(ORDERS, KEY)],
        ["blocked", "requirement_not_met", T4, 0, 0], "T4: orders on → switching the webshop on → 409 with T4, nothing written");
      const api = await put(ORDERS, KEY, true);
      assertEq([api.status, api.body?.reason, api.body?.reason_en], [409, T4.no, T4.en], "T4: the owner API answers 409 with T4 (NO + EN)");
      assertEq([value(ORDERS, "orders.enabled"), ordersCol(ORDERS)], [true, 1], "T4: orders are never switched off for the owner");
      assertEq(set(ORDERS, "orders.enabled", false).kind, "ok", "T4: the owner switches orders off …");
      assertEq([set(ORDERS, KEY, true).kind, col(ORDERS), active(ORDERS)], ["ok", 1, true], "T4: … then the webshop on");
    }

    // T5: no approved product with a link.
    {
      const r = set(NOLINK, KEY, true);
      assertEq([r.kind, (r as any).block, (r as any).reason, col(NOLINK), audits(NOLINK, KEY)],
        ["blocked", "requirement_not_met", T5, 0, 0], "T5: no product passes the link rule → 409 with T5, nothing written");
      const api = await put(NOLINK, KEY, true);
      assertEq([api.status, api.body?.error, api.body?.reason, api.body?.reason_en], [409, "requirement_not_met", T5.no, T5.en], "T5: the owner API answers 409 with T5 (NO + EN)");
      const html = await pageHtml(NOLINK, { melding: "sperret", nokkel: KEY });
      assertTrue(html.includes(`Kan ikke endres: ${T5.no}`), "T5: the «Mine valg» page names T5 after the refused switch-on");
      const html2 = await pageHtml(SHOP, { melding: "sperret", nokkel: "orders.enabled" });
      assertTrue(html2.includes(`Kan ikke endres: ${T6.no}`), "T6: the «Mine valg» page names T6 after a refused orders switch-on");
    }

    // Pilot list, unclaimed, unbadged.
    {
      const r = set(OFFLIST, KEY, true);
      assertEq([r.kind, (r as any).block, (r as any).reason, col(OFFLIST)], ["blocked", "requirement_not_met", { no: "Kommer snart.", en: "Coming soon." }, 0],
        "pilot: off the list → requirement_not_met («Kommer snart.»), nothing written");
      db.prepare("UPDATE agents SET webshop_link_opt_in = 1 WHERE id = ?").run(OFFLIST);
      assertEq([value(OFFLIST, KEY), active(OFFLIST)], [false, false], "pilot: off the list, a stored 1 has no effect");
      process.env[ALLOW_ENV] += `,rfb:${OFFLIST}`;
      assertEq([value(OFFLIST, KEY), active(OFFLIST)], [true, true], "pilot: on the list, the stored choice applies");
      const u = set(UNCLAIMED, KEY, true);
      assertEq([u.kind, (u as any).block, col(UNCLAIMED)], ["blocked", "requirement_not_met", 0], "unclaimed: no verified owner → refused, nothing written");
      const b = set(UNBADGED, KEY, true);
      assertEq([b.kind, (b as any).block, col(UNBADGED)], ["blocked", "requirement_not_met", 0], "unbadged: is_verified = 0 → refused, nothing written");
    }

    // ── review B1: the owner-portal order switch (writes the column directly) ──
    {
      const portalMod = require("../src/routes/owner-portal") as typeof import("../src/routes/owner-portal");
      const P = {
        api: findRouteHandler(portalMod.default, "/api/agents/:id/order-notifications", "post"),
        form: findRouteHandler(portalMod.default, "/eier/:agentId/order-notifications", "post"),
      };
      const api = (id: string, optIn: unknown) => invoke(P.api, makeReq({ params: { id }, body: { opt_in: optIn }, token: `tok-${id}` }));
      const form = (id: string, optIn: string) => invoke(P.form, makeReq({ params: { agentId: id }, body: { opt_in: optIn }, token: `tok-${id}` }));
      assertEq([active(SHOP), ordersCol(SHOP)], [true, 0], "B1 setup: flag on, webshop in effect for SHOP, orders off");
      const a0 = audits(SHOP, "orders.enabled");
      const r1 = await api(SHOP, true);
      assertEq([r1.status, r1.body], [409, { success: false, error: "webshop_on", message: T6.no, message_en: T6.en }],
        "B1 (API): flag on + webshop on → orders on refused, 409 with T6 (NO + EN)");
      const r2 = await form(SHOP, "1");
      assertEq([r2.status, r2.body?.error, r2.body?.message, r2.body?.message_en], [409, "webshop_on", T6.no, T6.en],
        "B1 (form): flag on + webshop on → 409 with T6");
      assertEq([ordersCol(SHOP), audits(SHOP, "orders.enabled") - a0, value(SHOP, "orders.enabled")], [0, 0, false],
        "B1: nothing written (column 0, no audit row), orders stay off");
      const r3 = await api(SHOP, false);
      assertEq([r3.status, r3.body?.order_notifications_opt_in], [200, false], "B1: switching orders off stays allowed");
      // Webshop off again → the route switches orders on as before.
      assertEq(set(SHOP, KEY, false).kind, "ok", "B1: the owner switches the webshop off");
      const r4 = await api(SHOP, true);
      assertEq([r4.status, r4.body, ordersCol(SHOP)], [200, { success: true, agent_id: SHOP, order_notifications_opt_in: true }, 1],
        "B1: webshop off → orders on (200, column 1)");
      assertEq((await api(SHOP, false)).status, 200, "B1: orders off again");
      assertEq(set(SHOP, KEY, true).kind, "ok", "B1: webshop on again");

      // Flag off: the routes are exactly as before — the stored webshop choice has no effect.
      delete process.env[FLAG];
      assertEq(col(SHOP), 1, "B1 flag off: the webshop column still 1 (no effect)");
      const f1 = await api(SHOP, true);
      assertEq([f1.status, f1.body, ordersCol(SHOP)], [200, { success: true, agent_id: SHOP, order_notifications_opt_in: true }, 1],
        "B1 flag off (API): orders on → 200 as before, column 1");
      const f2 = await api(SHOP, false);
      assertEq([f2.status, f2.body, ordersCol(SHOP)], [200, { success: true, agent_id: SHOP, order_notifications_opt_in: false }, 0],
        "B1 flag off (API): orders off → 200 as before");
      const f3 = await form(SHOP, "1");
      assertEq([f3.status, f3.body?.__redirect, ordersCol(SHOP)], [303, `/eier/${SHOP}/portal?status=orders_on#bestillinger`, 1],
        "B1 flag off (form): orders on → 303 to the portal as before, column 1");
      const f4 = await form(SHOP, "0");
      assertEq([f4.status, f4.body?.__redirect, ordersCol(SHOP)], [303, `/eier/${SHOP}/portal?status=orders_off#bestillinger`, 0],
        "B1 flag off (form): orders off → 303 as before");
      const u = await api(UNBADGED, true);
      assertEq([u.status, u.body?.error], [409, "ownership_not_verified"], "B1 flag off: the is_verified refusal is unchanged");
      process.env[FLAG] = "1";
    }

    // webshopLinkActiveFor guards.
    assertEq([svc.webshopLinkActiveFor(null, { db }), svc.webshopLinkActiveFor("finnes-ikke", { db })], [false, false], "decision: no id / unknown id → off");
    delete process.env[FLAG];
    assertEq([active(SHOP), active(ORDERS)], [false, false], "decision: flag off again → off for everyone, choices kept in the column");
    assertEq([col(SHOP), col(ORDERS)], [1, 1], "decision: the columns stand without effect (rollback)");
  } catch (err: any) {
    failed++;
    failures.push("unexpected error: " + String(err?.stack || err));
  } finally {
    console.log = prevLog;
    console.error = prevErr;
    try { cartSvc?.__setCartTestDb(null); } catch { /* ignore */ }
    for (const k of SAVED_ENV) { if (prevEnv[k] === undefined) delete process.env[k]; else process.env[k] = prevEnv[k]; }
    if (prevDb) initMod.__setDbForTesting(prevDb);
    try { db.close(); } catch { /* ignore */ }
  }

  return { passed, failed, failures };
}

if (require.main === module) {
  runWebshopLinkTests({ log: true }).then((r) => {
    console.info(`\nwebshop-link: ${r.passed} passed, ${r.failed} failed`);
    for (const f of r.failures) console.info(f);
    process.exit(r.failed ? 1 : 0);
  });
}
