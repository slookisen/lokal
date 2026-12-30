/**
 * owner-product-import-price-not-given.test.ts — dev-request
 * 2026-11-24-rfb-vareopphenting-til-alle-eiere, punkt 7 (board decision K17,
 * 2026-12-06): products found on the owner's website WITHOUT a price are kept
 * as import candidates, shown in the preview marked «Pris ikke oppgitt», and,
 * when published without a price, stored without one and shown on the
 * producer page as «Pris ikke oppgitt». They can never be ordered.
 *
 *   (a) extractor, LLM tier: a page that names products without prices gives
 *       candidates with price_nok null (outcome ok), not no_products_found.
 *   (b) structured tiers: a Shopify product with no priced variant and a
 *       WooCommerce product with an empty price are kept with price_nok null;
 *       no price is invented.
 *   (c) preview: an unpriced new row carries the «Pris ikke oppgitt» mark and
 *       the note; a priced row does not; a run whose only candidates are
 *       unpriced shows the list, never the «fant ingen» view.
 *   (d) publish: the unpriced candidate is stored without a price (knowledge
 *       and catalog row price_nok NULL) and the producer page shows
 *       «Pris ikke oppgitt» for it (en: «Price not stated»); a priced product
 *       still shows its price.
 *   (e) not orderable: the catalog row fails the order gate (even with the
 *       producer passed as eligible), addCartItem refuses it, and the owner
 *       cannot confirm it in stock (missing_price), so it never becomes
 *       orderable through the portal.
 *   (f) weekly auto-sync: a candidate without a price never replaces a stored
 *       price with null.
 *
 * Real schema in an in-memory DB swapped in as the getDb() singleton; fake
 * fetch and LLM (no network); fixed clock. Env restored in finally.
 * Exported runOwnerProductImportPriceNotGivenTests({log}) -> TestSummary;
 * wired into tests/test.ts. Standalone: npx tsx src/routes/owner-product-import-price-not-given.test.ts
 */

import Database from "better-sqlite3";

export interface TestSummary {
  passed: number;
  failed: number;
  failures: string[];
}

const SAVED_ENV = ["PRODUCT_IMPORT_ENABLED", "PRODUCT_IMPORT_STOCK_READ_ENABLED", "OWNER_LOCK_ENFORCE_WRITES", "OWNER_FEATURES_ENFORCE", "OWNER_FEATURES_ALLOWED_SUBJECTS"];
const T0 = Date.UTC(2026, 11, 7, 10, 0, 0);
const HTML = (body: string) => `<!doctype html><html><head><title>t</title></head><body>${body}</body></html>`;
type FakeRoute = { status?: number; body: string; contentType?: string };
const ROBOTS_OPEN: FakeRoute = { body: "User-agent: *\nDisallow:\n", contentType: "text/plain" };

export async function runOwnerProductImportPriceNotGivenTests(opts: { log?: boolean } = {}): Promise<TestSummary> {
  const log = opts.log ?? false;
  let passed = 0;
  let failed = 0;
  const failures: string[] = [];
  function assertTrue(cond: boolean, label: string): void {
    if (cond) { passed++; if (log) console.info(`  ok ${label}`); }
    else { failed++; failures.push(`✗ ${label}`); if (log) console.info(`  ✗ ${label}`); }
  }
  function assertEq(actual: unknown, expected: unknown, label: string): void {
    assertTrue(JSON.stringify(actual) === JSON.stringify(expected),
      `${label} (expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)})`);
  }

  const initMod = require("../database/init") as typeof import("../database/init");
  const prevDb = initMod.__peekDbForTesting();
  const prevEnv: Record<string, string | undefined> = {};
  for (const k of SAVED_ENV) prevEnv[k] = process.env[k];
  const db = new Database(":memory:");
  db.pragma("foreign_keys = OFF");
  const prevLog = console.log;
  const prevErr = console.error;
  if (!log) { console.log = () => undefined; console.error = () => undefined; }

  let oi: typeof import("../services/product-import/owner-import") | null = null;
  let cart: typeof import("../services/cart-service") | null = null;
  try {
    initMod.__setDbForTesting(db as any);
    initMod.__initSchemaForTesting(db as any);
    for (const k of SAVED_ENV) delete process.env[k];
    oi = require("../services/product-import/owner-import") as typeof import("../services/product-import/owner-import");
    const extractor = require("../services/product-import/extractor") as typeof import("../services/product-import/extractor");
    const structured = require("../services/product-import/structured") as typeof import("../services/product-import/structured");
    const autoSync = require("../services/product-import/auto-sync") as typeof import("../services/product-import/auto-sync");
    const robots = require("../services/product-import/robots") as typeof import("../services/product-import/robots");
    const importMod = require("./owner-product-import") as typeof import("./owner-product-import");
    const ks = require("../services/knowledge-service") as typeof import("../services/knowledge-service");
    const orderability = require("../services/owner-orderability") as typeof import("../services/owner-orderability");
    cart = require("../services/cart-service") as typeof import("../services/cart-service");
    cart.__setCartTestDb(null);
    robots.__clearRobotsCacheForTesting();
    oi.__forgetOwnerFetchJobsForTesting();

    // ─── Fake web ───────────────────────────────────────────────────────────
    const routes: Record<string, FakeRoute> = {
      // Shopify shop: one priced product, one without any priced variant.
      "https://pristom-gard.no/robots.txt": ROBOTS_OPEN,
      "https://pristom-gard.no/products.json?limit=250": {
        contentType: "application/json",
        body: JSON.stringify({ products: [
          { title: "Honning", handle: "honning", variants: [{ title: "Default Title", price: "120.00" }] },
          { title: "Rømme", handle: "romme", variants: [{ title: "Default Title", price: null }] },
        ] }),
      },
      // Plain website (no shop API): products named, no prices anywhere.
      "https://tekst-gard.no/robots.txt": ROBOTS_OPEN,
      "https://tekst-gard.no/": {
        body: HTML(`<h1>Tekst Gard</h1><p>Velkommen til gården vår. Vi selger egne varer i gårdsbutikken hver lørdag.</p>
          <ul><li>Lammepølse</li><li>Rabarbrasaft</li><li>Bringebærsyltetøy</li></ul>
          <p>Ta kontakt for bestilling og spørsmål om varene. Vi har åpent fra mai til oktober.</p>`),
      },
    };
    const fetchImpl = (async (input: any) => {
      const url = String(typeof input === "string" ? input : input?.url ?? input);
      const r = routes[url] ?? { status: 404, body: HTML("404") };
      return new Response(r.body, { status: r.status ?? 200, headers: { "content-type": r.contentType ?? "text/html; charset=utf-8" } });
    }) as unknown as typeof fetch;
    const llmAnswer = JSON.stringify([
      { name: "Lammepølse", price: null, unit: null },
      { name: "Rabarbrasaft", price: null, unit: null },
      { name: "Bringebærsyltetøy", price: null, unit: null },
    ]);
    const llm = async () => ({ text: llmAnswer });

    // ─── (a) extractor, LLM tier: named products without prices ────────────
    {
      const r = await extractor.extractProductsFromWebsite("https://tekst-gard.no/", {
        fetchImpl, llm, now: () => T0, sleep: async () => undefined,
      });
      assertEq(r.outcome, "ok", "(a) LLM tier: unpriced named products → outcome ok, not no_products_found");
      assertEq(r.tier, "llm", "(a) LLM tier answered");
      assertEq(r.products.map((p) => [p.name, p.price_nok]),
        [["Lammepølse", null], ["Rabarbrasaft", null], ["Bringebærsyltetøy", null]],
        "(a) every named product is a candidate with price_nok null (no price invented)");
    }
    // A model price that is not in the source text is dropped; the product is kept.
    {
      const r = await extractor.extractProductsFromWebsite("https://tekst-gard.no/", {
        fetchImpl, now: () => T0, sleep: async () => undefined,
        llm: async () => ({ text: JSON.stringify([{ name: "Lammepølse", price: "189 kr", unit: null }]) }),
      });
      assertEq([r.outcome, r.products.map((p) => [p.name, p.price_nok])], ["ok", [["Lammepølse", null]]],
        "(a) an invented model price is dropped to null, the product kept");
    }

    // ─── (b) structured tiers keep an unpriced product ──────────────────────
    {
      const allowed = new Set(["gard.no"]);
      const shop = structured.parseShopifyProductsJson(JSON.stringify({ products: [
        { title: "Rømme", handle: "romme", variants: [{ title: "Default Title", price: null }] },
        { title: "Smør", handle: "smor", variants: [] },
      ] }), "https://gard.no", allowed);
      assertEq(shop.map((c) => [c.name, c.price_nok, c.price_text]), [["Rømme", null, ""], ["Smør", null, ""]],
        "(b) Shopify: products without a priced variant are kept with price_nok null");
      const woo = structured.parseWooStoreProducts(JSON.stringify([
        { name: "Kjøttdeig", permalink: "https://gard.no/kjottdeig", is_purchasable: true,
          prices: { price: "", currency_code: "NOK", currency_minor_unit: 2 } },
        { name: "Lammelår", permalink: "https://gard.no/lammelar", is_purchasable: true,
          prices: { price: "28900", currency_code: "NOK", currency_minor_unit: 2 } },
      ]), "https://gard.no", allowed);
      assertEq(woo.map((c) => [c.name, c.price_nok]), [["Kjøttdeig", null], ["Lammelår", 289]],
        "(b) WooCommerce: a product with an empty price is kept with price_nok null beside a priced one");
      const rules = require("../services/product-import/rules") as typeof import("../services/product-import/rules");
      const { kept, excluded } = rules.applyCandidateRules([...shop, ...woo]);
      assertEq([kept.length, excluded.length], [4, 0], "(b) the candidate rules keep the unpriced products");
      const shopExcluded: any[] = [];
      structured.parseShopifyProductsJson(JSON.stringify({ products: [
        { title: "Gavekort", handle: "gavekort", variants: [] },
      ] }), "https://gard.no", allowed, shopExcluded);
      assertEq(shopExcluded.map((e) => e.reason), ["excluded_gift_card"],
        "(b) the product/non-product rules still apply to unpriced items (Shopify gift card excluded)");
      const llmLike = (name: string): any => ({ name, price_nok: null, price_text: "", unit: null, price_is_from: false,
        source_url: "https://gard.no/", tier: "llm", raw_price_text: null, pack_size: null, rules: [] });
      const byName = rules.applyCandidateRules([llmLike("Gavekort 500"), llmLike("Kaffeabonnement"), llmLike("Omvisning på gården"), llmLike("Lammepølse")]);
      assertEq([byName.kept.map((c) => c.name), byName.excluded.map((e) => e.reason)],
        [["Lammepølse"], ["excluded_gift_card", "excluded_subscription", "excluded_service"]],
        "(b) unpriced LLM candidates: gift card, subscription and service still excluded, the product kept");
    }

    // ─── (f) auto-sync never replaces a stored price with null ──────────────
    {
      const current = oi!.currentProductsOf([
        { name: "Honning", category: "honey", seasonal: false, price: "kr 120", priceUnit: "kr", source: "owner_import" },
        { name: "Pølse", category: "meat", seasonal: false, price: "kr 89/kg", priceUnit: "kr", source: "owner_import" },
      ] as any);
      const cand = (name: string, unit: string | null): any => ({
        name, price_nok: null, price_text: "", unit, price_is_from: false, source_url: "https://gard.no/x", tier: "shopify",
        raw_price_text: null, pack_size: null, rules: [],
      });
      // Honning: no price, same unit → unchanged. Pølse: no price, a new unit → «changed», price kept.
      const plan = autoSync.planAutoSync([cand("Honning", null), cand("Pølse", "stk")], current);
      assertTrue(plan.ok === true, "(f) plan ok");
      if (plan.ok) {
        assertTrue(plan.changes.every((ch) => ch.new_price_nok !== null), "(f) no change carries a null price");
        assertEq(plan.changes.map((ch) => [ch.current.name, ch.new_price_nok]), [["Pølse", 89]],
          "(f) a changed row without a site price keeps the stored price (89)");
      }
    }

    // ─── DB fixture: verified owner with a Shopify site ─────────────────────
    const AG = "pi-pristom";
    db.prepare(
      `INSERT INTO agents (id, name, description, provider, contact_email, url, role, api_key,
        categories, tags, skills, capabilities, languages, city, lat, lng,
        trust_score, is_active, is_verified, discovery_count, interaction_count,
        total_interactions, created_at, last_seen_at, claimed_at, vertical_id)
       VALUES (?, 'Pristom Gard', 'Lokal produsent med gardsutsalg og mye godt.', 'p', 'post@pristom.example.no', 'https://example.no', 'producer', 'key-pristom',
        '["dairy"]', '[]', '[]', '{}', '["no"]', 'Testby', 59.91, 10.75, 0.7, 1, 1, 0, 0, 0, datetime('now'), datetime('now'), '2026-10-01T00:00:00.000Z', 'rfb')`,
    ).run(AG);
    db.prepare(
      `INSERT INTO agent_knowledge (agent_id, email, website, products, data_source, verification_status, verified_second_line)
       VALUES (?, 'post@pristom.example.no', 'https://pristom-gard.no', '[]', 'hybrid', 'verified', 0)`,
    ).run(AG);
    db.prepare(
      `INSERT INTO agent_claims (id, agent_id, claimant_name, claimant_email, status, verified_at)
       VALUES ('claim-pristom', ?, 'Eier', 'post@pristom.example.no', 'verified', '2026-10-01T00:00:00.000Z')`,
    ).run(AG);
    process.env.PRODUCT_IMPORT_ENABLED = "1";
    oi.__setOwnerImportDepsForTesting({ fetchImpl, llm, now: () => T0, sleep: async () => undefined, hostIntervalMs: 0 });

    const start = oi.startOwnerFetch(AG);
    assertTrue(start.ok === true, "fetch started");
    const runId = start.ok ? start.run_id : "";
    await oi.__awaitOwnerFetchForTesting(runId);
    const candId = (name: string) =>
      (db.prepare("SELECT id FROM product_import_candidates WHERE run_id = ? AND name = ?").get(runId, name) as { id: string } | undefined)?.id ?? "";
    const idRomme = candId("Rømme");
    const idHon = candId("Honning");
    assertTrue(!!idRomme && !!idHon, "(b) the Shopify fetch stages the unpriced product as a candidate");
    assertEq((db.prepare("SELECT price_nok FROM product_import_candidates WHERE id = ?").get(idRomme) as any)?.price_nok, null,
      "(b) staged candidate has price_nok NULL");

    // ─── (c) preview ────────────────────────────────────────────────────────
    {
      const preview = oi.getOwnerImportPreview(AG, runId);
      assertTrue(!!preview, "(c) preview readable");
      const h = importMod.renderImportPreviewPage(AG, preview as any);
      const row = (cid: string) => h.slice(h.indexOf(`data-candidate-id="${cid}"`), h.indexOf("</li>", h.indexOf(`data-candidate-id="${cid}"`)));
      assertTrue(!h.includes('data-import-zero="1"'), "(c) a run with an unpriced product shows the list, not the «fant ingen» view");
      assertTrue(row(idRomme).includes('data-price-not-given="1"') && row(idRomme).includes("<strong>Pris ikke oppgitt</strong>"),
        "(c) the unpriced row is marked «Pris ikke oppgitt»");
      assertTrue(row(idRomme).includes(importMod.PRICE_NOT_GIVEN_NOTE_NB) && row(idRomme).includes("Publiseres som: Pris ikke oppgitt"),
        "(c) the unpriced row says how it will be published");
      assertTrue(row(idRomme).includes(`name="pris_${idRomme}" type="text" value=""`), "(c) the owner can still type a price (empty field)");
      assertTrue(row(idRomme).includes(`value="${idRomme}" checked`), "(c) the unpriced row is preselected like any other suggestion");
      assertTrue(!row(idHon).includes("Pris ikke oppgitt") && !row(idHon).includes('data-price-not-given'), "(c) a priced row is not marked");
    }
    // Only unpriced candidates: still the list, never the «fant ingen» text.
    {
      const p: any = {
        run_id: "run-x", status: "completed", outcome: "ok", tier: "llm", website: "https://tekst-gard.no/", created_at: "2026-12-07 10:00:00",
        finished_at: null, excluded: [], message: null, llm_status: "ok",
        counts: { new: 1, changed: 0, unchanged: 0, not_found: 0, published: 0, rejected: 0 },
        new: [{
          id: "c1", name: "Lammepølse", price_nok: null, price_text: "", unit: null, price_is_from: false, price_excl_vat: false, pack_size: null,
          tier: "llm", llm: true, source_url: null, fetched_at: "2026-12-07 10:00:00", rules: [], status: "pending",
          price_missing_on_site: true, price_missing_text: null, publish_blocked: null, publish_blocked_text: null,
        }],
        changed: [], unchanged: [], not_found: [], published: [], rejected: [],
      };
      const h = importMod.renderImportPreviewPage("a1", p);
      assertTrue(!h.includes("Vi fant ingen varer med pris på") && !h.includes('data-import-zero="1"') && h.includes("Pris ikke oppgitt"),
        "(c) only unpriced candidates: shown with «Pris ikke oppgitt», no «fant ingen» text");
    }

    // ─── (d) publish stores it without a price ──────────────────────────────
    {
      const r = oi.publishOwnerImport(AG, runId, [{ id: idRomme }, { id: idHon }], [], { actorEmail: "post@pristom.example.no", now: () => T0 });
      assertTrue(r.ok === true, "(d) publish ok");
      if (r.ok) assertEq([r.published.length, r.rejected.length], [2, 0], "(d) both rows published, none rejected");
      const prods = (ks.knowledgeService.getKnowledge(AG)?.products || []) as any[];
      const romme = prods.find((p) => p.name === "Rømme");
      assertTrue(!!romme && romme.price === undefined && romme.priceUnit === undefined && romme.source === "owner_import",
        "(d) knowledge: the unpriced product is stored without a price, source owner_import");
      assertEq(prods.find((p) => p.name === "Honning")?.price, "kr 120", "(d) the priced product keeps its price");
      const row = db.prepare("SELECT id, price_nok, availability_source FROM products WHERE agent_id = ? AND name = ?").get(AG, "Rømme") as any;
      assertTrue(!!row && row.price_nok === null, "(d) catalog row exists with price_nok NULL");

      // ─── (e) not orderable ────────────────────────────────────────────────
      const full = db.prepare(
        "SELECT agent_id, name, description, category, price_nok, availability, availability_updated_at, availability_source FROM products WHERE id = ?",
      ).get(row.id) as any;
      assertTrue(!cart.isRowOrderableForRealOrder(db, full), "(e) the order gate refuses the unpriced row");
      const reasons = cart.orderabilityReasons(db, full, new Date(), { eligible: true, reasons: [] });
      assertTrue(!reasons.orderable && reasons.reasons.some((x) => x.code === "not_confirmed_by_owner"),
        "(e) not orderable even with the producer counted as eligible (not confirmed by the owner)");
      // Orders on for the producer (a real order would be sent): the line is refused.
      db.prepare("UPDATE agents SET order_notifications_opt_in = 1 WHERE id = ?").run(AG);
      assertTrue(cart.isEligibleForRealOrder(AG, db), "(e) fixture: the producer takes real orders");
      const c = cart.createCart();
      const add = cart.addCartItem(c.cart_id, row.id, 1);
      assertTrue(add.success === false && add.status === 422 && /^not_producer_confirmed/.test(add.error),
        "(e) addCartItem refuses the unpriced product (not_producer_confirmed)");
      assertEq((db.prepare("SELECT COUNT(*) AS n FROM cart_items WHERE product_id = ?").get(row.id) as any).n, 0, "(e) no cart line written");
      const conf = orderability.confirmOwnerProductInStock(AG, row.id, { db, actorEmail: "post@pristom.example.no" });
      assertEq(conf, { ok: false, error: "missing_price" }, "(e) the owner cannot confirm an unpriced product in stock");
      const all = orderability.confirmAllOwnerProductsInStock(AG, { db, actorEmail: "post@pristom.example.no" } as any);
      assertTrue(all.ok === true && all.skipped_missing_price >= 1, "(e) «confirm all» skips the unpriced product");
      const after = db.prepare("SELECT availability_source FROM products WHERE id = ?").get(row.id) as any;
      assertEq(after.availability_source, "enrichment", "(e) the unpriced row stays unconfirmed");
      assertTrue(!cart.isRowOrderableForRealOrder(db, db.prepare(
        "SELECT agent_id, name, description, category, price_nok, availability, availability_updated_at, availability_source FROM products WHERE id = ?",
      ).get(row.id) as any), "(e) still not orderable after «confirm all»");
    }

    // ─── (d) producer page shows «Pris ikke oppgitt» ────────────────────────
    {
      const { loadConfigsAtBoot } = require("../config/vertical-config") as typeof import("../config/vertical-config");
      try { loadConfigsAtBoot(); } catch { /* already loaded */ }
      const regMod = require("../services/marketplace-registry");
      regMod.marketplaceRegistry._agentsCache = null;
      regMod.marketplaceRegistry._statsCache = null;
      delete require.cache[require.resolve("./seo")];
      const seo = require("./seo") as typeof import("./seo");
      const router = seo.default as any;
      const layer = (router.stack as any[]).find((l: any) => l.route && l.route.path === "/produsent/:slug" && l.route.methods?.get);
      const handler = layer.route.stack[layer.route.stack.length - 1].handle;
      const producer = (lang: "no" | "en") => {
        let status = 200;
        let body = "";
        const res: any = {
          status: (c: number) => { status = c; return res; },
          send: (b: unknown) => { body = typeof b === "string" ? b : String(b); return res; },
          redirect: () => { status = 301; return res; },
          setHeader: () => res, set: () => res, locals: {},
        };
        handler({ params: { slug: "pristom-gard" }, lang, ip: "127.0.0.1", headers: {}, get: () => undefined, query: {} }, res, () => { status = -1; });
        return { status, body };
      };
      const no = producer("no");
      assertEq(no.status, 200, "(d) producer page 200");
      assertTrue(/<span class="prod-name">Rømme<\/span><span class="prod-price" data-price-not-given="1">Pris ikke oppgitt<\/span>/.test(no.body),
        "(d) producer page: the unpriced imported product shows «Pris ikke oppgitt»");
      assertTrue(/<span class="prod-name">Honning<\/span><span class="prod-price">kr 120<\/span>/.test(no.body),
        "(d) producer page: the priced product shows its price");
      const en = producer("en");
      assertTrue(en.body.includes('data-price-not-given="1">Price not stated</span>'), "(d) producer page (en): «Price not stated»");

      // The owner hid prices: no price element at all, not «Pris ikke oppgitt».
      process.env.OWNER_FEATURES_ENFORCE = "1";
      process.env.OWNER_FEATURES_ALLOWED_SUBJECTS = `rfb:${AG}`;
      db.prepare(
        "INSERT INTO owner_feature_settings (vertical, subject_id, key, value_json, set_by, admin_locked, set_at) VALUES ('rfb', ?, 'products.show_prices', 'false', 'owner', 0, ?)",
      ).run(AG, new Date(T0).toISOString());
      const hidden = producer("no");
      assertTrue(hidden.body.includes('<span class="prod-name">Rømme</span>'), "(g) hidden prices: the product is still listed");
      assertTrue(!hidden.body.includes('class="prod-price"') && !hidden.body.includes("Pris ikke oppgitt"),
        "(g) hidden prices: no price element and no «Pris ikke oppgitt»");
      regMod.marketplaceRegistry._agentsCache = null;
      regMod.marketplaceRegistry._statsCache = null;
    }
  } catch (err: any) {
    failed++;
    failures.push(`✗ unexpected error: ${String(err?.stack || err?.message || err)}`);
  } finally {
    console.log = prevLog;
    console.error = prevErr;
    try { oi?.__setOwnerImportDepsForTesting(null); oi?.__forgetOwnerFetchJobsForTesting(); } catch { /* ignore */ }
    try { cart?.__setCartTestDb(null); } catch { /* ignore */ }
    for (const k of SAVED_ENV) {
      if (prevEnv[k] === undefined) delete process.env[k];
      else process.env[k] = prevEnv[k];
    }
    if (prevDb) initMod.__setDbForTesting(prevDb as any);
    db.close();
  }
  return { passed, failed, failures };
}

if (require.main === module) {
  runOwnerProductImportPriceNotGivenTests({ log: true }).then((r) => {
    console.info(`\nowner-product-import-price-not-given: ${r.passed} passed, ${r.failed} failed`);
    for (const f of r.failures) console.info(f);
    process.exit(r.failed ? 1 : 0);
  });
}
