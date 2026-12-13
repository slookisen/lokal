/**
 * product-import.test.ts — dev-request 2026-10-21-rfb-produktimport-fra-egen-
 * nettside, Skive 1 (extractor + dry-run measurement, no write path).
 *
 *   AC1  POST /admin/product-import/dry-run: 403 without X-Admin-Key; with the
 *        key it runs (202 + background job), and agent_knowledge / products
 *        are byte-identical (row count AND content) afterwards. Flag off → 404.
 *   AC2  robots.txt `Disallow: /` → robots_blocked, only robots.txt fetched.
 *   AC3  Shopify /products.json, WooCommerce Store API and JSON-LD
 *        Product/Offer fixtures → right name, price and unit.
 *   AC4  LLM fixture: a price not in the source → price dropped; a name not
 *        in the source → product dropped; invalid JSON stays invalid.
 *   AC5  a link to another host is never fetched; a private-IP website is
 *        rejected by fetchPage()'s SSRF guard before any request.
 *   + normalisation cases, robots parsing, js_unreadable, fetch failures,
 *     LLM budget cap, stratified sample.
 *   Round 2 (measurement 2026-10-30, «Rettinger i uthenteren, runde 2»):
 *   R2-1 price at the right name (ovrejorde.no: price above the name, «Bog»
 *        = 269 not 150); R2-2 «X eller Y … kr N» only for X and Y (not
 *        «Byhonning»); R2-3 a blog post is no price source; R2-4 «ekskl.
 *        mva.» → price_excl_vat; R2-5 a run cut by a restart resumes and
 *        completes with no duplicate rows.
 *
 * No network: every request goes to an injected fake fetch; the LLM is an
 * injected function. The DB is a pinned in-memory instance (restored in
 * finally).
 */

/**
 * Best-of-N wall-clock timing for linearity guards: runs fn up to `attempts`
 * times, stops early once one run is under limitMs, returns the fastest run.
 * A quadratic scanner is tens of seconds slower on these inputs, so it still
 * fails every attempt; runner noise (one slow run) no longer does.
 */
function bestOf<T>(limitMs: number, fn: () => T, attempts = 3): { ms: number; result: T } {
  let best = Infinity;
  let result!: T;
  for (let i = 0; i < attempts; i++) {
    const t0 = Date.now();
    result = fn();
    const ms = Date.now() - t0;
    if (ms < best) best = ms;
    if (best < limitMs) break;
  }
  return { ms: best, result };
}

export interface TestSummary {
  passed: number;
  failed: number;
  failures: string[];
}

type FakeRoute = { status?: number; body: string; contentType?: string; url?: string };

function makeFetch(routes: Record<string, FakeRoute | ((url: string) => FakeRoute)>) {
  const calls: string[] = [];
  const impl = (async (input: any) => {
    const url = String(typeof input === "string" ? input : input?.url ?? input);
    calls.push(url);
    const hit = routes[url];
    const r: FakeRoute = typeof hit === "function" ? hit(url) : hit ?? { status: 404, body: "<html><body>404</body></html>" };
    const resp = new Response(r.body, {
      status: r.status ?? 200,
      headers: { "content-type": r.contentType ?? "text/html; charset=utf-8" },
    });
    if (r.url) Object.defineProperty(resp, "url", { value: r.url });
    return resp;
  }) as unknown as typeof fetch;
  return { impl, calls };
}

interface RouteResult {
  status: number;
  body: any;
}

function callRoute(
  router: any,
  opts: { method?: string; path: string; headers?: Record<string, string>; body?: any },
): Promise<RouteResult> {
  return new Promise((resolve) => {
    const req: any = {
      method: opts.method || "GET",
      url: opts.path,
      originalUrl: opts.path,
      path: opts.path,
      params: {},
      query: {},
      headers: opts.headers || {},
      body: opts.body,
      get() {
        return undefined;
      },
    };
    const res: any = {
      statusCode: 200,
      status(code: number) {
        this.statusCode = code;
        return this;
      },
      json(payload: any) {
        resolve({ status: this.statusCode, body: payload });
        return this;
      },
      set() {
        return this;
      },
    };
    router.handle(req, res, (err?: any) => {
      resolve({ status: err ? 500 : 404, body: { error: String(err ?? "no route") } });
    });
  });
}

const sortKeys = (o: Record<string, unknown>) => Object.fromEntries(Object.entries(o ?? {}).sort(([a], [b]) => a.localeCompare(b)));

const ROBOTS_OPEN = { body: "User-agent: *\nDisallow:\n", contentType: "text/plain" };
const HTML = (body: string) => `<!doctype html><html><head><title>t</title></head><body>${body}</body></html>`;

export function runProductImportTests(opts: { log?: boolean } = {}): Promise<TestSummary> {
  const log = opts.log ?? false;
  let passed = 0;
  let failed = 0;
  const failures: string[] = [];

  function assertEq(actual: unknown, expected: unknown, label: string): void {
    if (JSON.stringify(actual) === JSON.stringify(expected)) {
      passed++;
      if (log) console.log(`  ok ${label}`);
    } else {
      failed++;
      const msg = `✗ ${label}\n    expected: ${JSON.stringify(expected)}\n    actual:   ${JSON.stringify(actual)}`;
      failures.push(msg);
      if (log) console.log("  " + msg);
    }
  }
  function assertTrue(cond: boolean, label: string): void {
    assertEq(cond, true, label);
  }

  return (async () => {
    const norm = require("./normalize") as typeof import("./normalize");
    const robots = require("./robots") as typeof import("./robots");
    const ex = require("./extractor") as typeof import("./extractor");
    const llmMod = require("./llm") as typeof import("./llm");

    const noLlm = async () => {
      throw new Error("LLM must not be called");
    };

    // ── Normalisation ──────────────────────────────────────────────────────
    const p = (t: string) => norm.parseNokPrice(t);
    assertEq(p("kr 250"), { price_nok: 250, price_is_from: false, unit: null }, "norm: kr 250");
    assertEq(p("250 kr"), { price_nok: 250, price_is_from: false, unit: null }, "norm: 250 kr");
    assertEq(p("250,-"), { price_nok: 250, price_is_from: false, unit: null }, "norm: 250,-");
    assertEq(p("NOK 1 250"), { price_nok: 1250, price_is_from: false, unit: null }, "norm: NOK 1 250");
    assertEq(p("1.250,50 kr"), { price_nok: 1250.5, price_is_from: false, unit: null }, "norm: 1.250,50 kr");
    assertEq(p("89,50 kr/kg"), { price_nok: 89.5, price_is_from: false, unit: "kg" }, "norm: 89,50 kr/kg");
    assertEq(p("fra 250"), { price_nok: 250, price_is_from: true, unit: null }, "norm: fra 250 → price_is_from");
    assertEq(p("Fra kr 250,- pr kg"), { price_nok: 250, price_is_from: true, unit: "kg" }, "norm: Fra kr 250,- pr kg");
    assertEq(p("120 kr per stk").unit, "stk", "norm: per stk");
    assertEq(p("kr 60 pr. pakke").unit, "pakke", "norm: pr. pakke");
    assertEq(p("45 kr/l").unit, "l", "norm: /l");
    assertEq(p("Ring for pris").price_nok, null, "norm: no number → null");
    assertEq(p("2 for 100").price_nok, null, "norm: ambiguous bare numbers → null");
    assertEq(p("€ 25").price_nok, null, "norm: non-NOK → null");
    assertEq(norm.detectSizeUnit("500 g"), "g", "norm: size 500 g");
    assertEq(norm.detectSizeUnit("1 kg"), "kg", "norm: size 1 kg");
    assertEq(norm.detectSizeUnit("Default Title"), null, "norm: Default Title → null");
    assertEq(norm.normalizeProductName("  Lam   med  ben \n"), "Lam med ben", "norm: name trimmed + collapsed");
    assertEq(norm.normalizeProductName("x".repeat(500)), null, "norm: over-long name dropped");

    // ── robots.txt parsing ─────────────────────────────────────────────────
    const star = robots.parseRobotsTxt("User-agent: *\nDisallow: /");
    assertEq(robots.isPathAllowed(star, "/"), false, "robots: * Disallow: / blocks /");
    const own = robots.parseRobotsTxt("User-agent: *\nDisallow: /\n\nUser-agent: Lokal-RFB-Scraper\nAllow: /\n");
    assertEq(own.matched, "ua", "robots: our own group wins over *");
    assertEq(robots.isPathAllowed(own, "/produkter"), true, "robots: own group Allow: /");
    const ownBlock = robots.parseRobotsTxt("User-agent: lokal-rfb-scraper\nDisallow: /\n\nUser-agent: *\nAllow: /\n");
    assertEq(robots.isPathAllowed(ownBlock, "/"), false, "robots: own-UA Disallow honoured (case-insensitive)");
    const mixed = robots.parseRobotsTxt("User-agent: *\nDisallow: /wp-json/\nAllow: /wp-json/wc/store/\nDisallow: /*.json$\n");
    assertEq(robots.isPathAllowed(mixed, "/wp-json/wc/store/v1/products?per_page=100"), true, "robots: longest Allow wins");
    assertEq(robots.isPathAllowed(mixed, "/wp-json/wp/v2/users"), false, "robots: Disallow prefix");
    assertEq(robots.isPathAllowed(mixed, "/a/products.json"), false, "robots: wildcard + $ anchor");
    assertEq(robots.isPathAllowed(mixed, "/products.json?limit=250"), true, "robots: $ anchor does not match with query");
    assertEq(robots.isPathAllowed(robots.parseRobotsTxt("User-agent: *\nDisallow:\n"), "/"), true, "robots: empty Disallow allows all");
    assertEq(robots.isPathAllowed(robots.parseRobotsTxt("User-agent: Googlebot\nDisallow: /\n"), "/"), true, "robots: other bot's group does not apply");
    assertEq(robots.isPathAllowed(robots.parseRobotsTxt("User-agent: *\nDisallow: /a**b$\n"), "/axxb"), false, "robots: collapsed ** + $ matches");
    assertEq(robots.isPathAllowed(robots.parseRobotsTxt("User-agent: *\nDisallow: /ab*b$\n"), "/ab"), true, "robots: $ tail may not overlap consumed prefix");
    assertEq(robots.isPathAllowed(robots.parseRobotsTxt("User-agent: *\nDisallow: /*x*y\n"), "/qqxzzyrr"), false, "robots: multi-wildcard unanchored match");
    assertEq(robots.isPathAllowed(robots.parseRobotsTxt(`User-agent: *\nDisallow: /${"a".repeat(600)}\n`), `/${"a".repeat(700)}`), true, "robots: overlong rule ignored");
    {
      // ReDoS guard: these patterns took minutes with the old RegExp matcher.
      const evil = robots.parseRobotsTxt("User-agent: *\nDisallow: /****************z\nDisallow: /*a*a*a*a*a*a*a*a*a*a*a*a*b\nDisallow: /*a*a*a*a*a*a*a*a*b$\n");
      const t0 = Date.now();
      const ok = robots.isPathAllowed(evil, "/" + "a".repeat(5000));
      const ms = Date.now() - t0;
      assertTrue(ok === true && ms < 50, `robots: many-star rules on a long path finish fast (${ms} ms)`);
    }

    // ── AC2: robots Disallow: / → robots_blocked, nothing else fetched ─────
    robots.__clearRobotsCacheForTesting();
    {
      const f = makeFetch({
        "https://blokkert.no/robots.txt": { body: "User-agent: *\nDisallow: /\n", contentType: "text/plain" },
        "https://blokkert.no/products.json?limit=250": { body: '{"products":[{"title":"X","variants":[{"price":"1.00"}]}]}', contentType: "application/json" },
      });
      const r = await ex.extractProductsFromWebsite("https://blokkert.no", { fetchImpl: f.impl, llm: noLlm });
      assertEq(r.outcome, "robots_blocked", "AC2: Disallow: / → robots_blocked");
      assertEq(f.calls, ["https://blokkert.no/robots.txt"], "AC2: only robots.txt fetched");
      assertEq(r.pages_fetched, 0, "AC2: zero product pages fetched");
      assertEq(r.products.length, 0, "AC2: no products");
    }
    // Cached: the second run on the same host does not re-read robots.txt.
    {
      const f = makeFetch({});
      const r = await ex.extractProductsFromWebsite("https://blokkert.no/", { fetchImpl: f.impl, llm: noLlm });
      assertEq(r.outcome, "robots_blocked", "robots cache: still blocked");
      assertEq(f.calls.length, 0, "robots cache: no request within 24 h");
    }
    // Path-level Disallow: products.json skipped, never requested.
    robots.__clearRobotsCacheForTesting();
    {
      const f = makeFetch({
        "https://delvis.no/robots.txt": { body: "User-agent: *\nDisallow: /products.json\nDisallow: /wp-json/\n", contentType: "text/plain" },
        "https://delvis.no/": { body: HTML("<p>Velkommen til gården vår. Vi selger egg og honning fra egne bikuber hele sommeren og høsten.</p><p>Honning 250 g koster 120 kr.</p>") },
      });
      const r = await ex.extractProductsFromWebsite("delvis.no", {
        fetchImpl: f.impl,
        llm: async () => ({ text: '[{"name":"Honning","price":"120 kr","unit":null}]' }),
      });
      assertTrue(!f.calls.some((u) => u.includes("products.json") || u.includes("wp-json")), "robots: disallowed paths never requested");
      assertEq(r.robots_skipped.length, 2, "robots: two skipped URLs recorded");
      assertEq(r.outcome, "ok", "robots: allowed homepage still processed");
    }
    // robots.txt 404 = no rules published = allowed.
    robots.__clearRobotsCacheForTesting();
    {
      const f = makeFetch({
        "https://ingenrobots.no/robots.txt": { status: 404, body: "not found", contentType: "text/plain" },
        "https://ingenrobots.no/products.json?limit=250": {
          body: JSON.stringify({ products: [{ title: "Egg", handle: "egg", variants: [{ title: "Default Title", price: "60.00" }] }] }),
          contentType: "application/json",
        },
      });
      const r = await ex.extractProductsFromWebsite("https://ingenrobots.no", { fetchImpl: f.impl, llm: noLlm });
      assertEq(r.outcome, "ok", "robots 404 → allowed");
    }
    // robots.txt 503 twice → fetch_failed, nothing else fetched.
    robots.__clearRobotsCacheForTesting();
    {
      const f = makeFetch({ "https://nede.no/robots.txt": { status: 503, body: "down", contentType: "text/plain" } });
      const r = await ex.extractProductsFromWebsite("https://nede.no", { fetchImpl: f.impl, llm: noLlm });
      assertEq(r.outcome, "fetch_failed:http_5xx", "robots 5xx → fetch_failed:http_5xx (never assumed allowed)");
      assertTrue(f.calls.every((u) => u.endsWith("/robots.txt")), "robots 5xx: no page fetched");
    }

    // ── AC3: Shopify ───────────────────────────────────────────────────────
    robots.__clearRobotsCacheForTesting();
    {
      const shopify = {
        products: [
          { title: "Lammelår", handle: "lammelar", variants: [{ title: "1 kg", price: "289.00" }] },
          {
            title: "Honning &amp; propolis",
            handle: "honning",
            variants: [
              { title: "250 g", price: "120.00" },
              { title: "500 g", price: "210.00" },
            ],
          },
          { title: "Gavekort", handle: "gavekort", variants: [] },
        ],
      };
      const f = makeFetch({
        "https://butikk.no/robots.txt": ROBOTS_OPEN,
        "https://butikk.no/products.json?limit=250": { body: JSON.stringify(shopify), contentType: "application/json" },
      });
      const r = await ex.extractProductsFromWebsite("https://butikk.no", { fetchImpl: f.impl, llm: noLlm });
      assertEq(r.outcome, "ok", "AC3 shopify: ok");
      assertEq(r.tier, "shopify", "AC3 shopify: tier");
      assertEq(
        r.products.map((x) => [x.name, x.price_nok, x.unit, x.price_is_from, x.source_url]),
        [
          ["Lammelår", 289, "kg", false, "https://butikk.no/products/lammelar"],
          ["Honning & propolis", 120, "pakke", true, "https://butikk.no/products/honning"],
        ],
        "AC3 shopify: names, prices, units, from-price, source_url (a 250 g variant is the pack, not the price unit)",
      );
      assertEq(r.products.map((x) => [x.pack_size, x.rules]), [[null, []], ["250 g", ["unit_pack_weight"]]],
        "AC3 shopify: «1 kg» keeps kg; «250 g» → pack_size + unit_pack_weight");
      // dev-request 2026-11-29-rfb-vareforslag-uten-abonnement-og-gavekort-…: a gift card is no proposal.
      assertEq(r.excluded.map((x) => [x.name, x.reason, x.source_url]), [["Gavekort", "excluded_gift_card", "https://butikk.no/products/gavekort"]],
        "AC3 shopify: «Gavekort» excluded as a gift card");
      assertEq(f.calls.length, 2, "AC3 shopify: stops at tier 1 (robots + products.json)");
    }

    // ── AC3: WooCommerce Store API ─────────────────────────────────────────
    robots.__clearRobotsCacheForTesting();
    {
      const woo = [
        {
          name: "Storfe kjøttdeig pr kg",
          permalink: "https://www.gardwoo.no/produkt/kjottdeig/",
          prices: { price: "18900", currency_code: "NOK", currency_minor_unit: 2, price_range: null },
        },
        {
          name: "Pølsepakke",
          permalink: "https://annet-domene.no/x",
          prices: { price: "15000", currency_code: "NOK", currency_minor_unit: 2, price_range: { min_amount: "15000", max_amount: "25000" } },
        },
        { name: "Utenlandsk", permalink: "https://www.gardwoo.no/produkt/u/", prices: { price: "1000", currency_code: "EUR", currency_minor_unit: 2 } },
      ];
      const f = makeFetch({
        "https://www.gardwoo.no/robots.txt": ROBOTS_OPEN,
        "https://www.gardwoo.no/products.json?limit=250": { status: 404, body: "<html><body>nope</body></html>" },
        "https://www.gardwoo.no/wp-json/wc/store/v1/products?per_page=100": { body: JSON.stringify(woo), contentType: "application/json" },
      });
      const r = await ex.extractProductsFromWebsite("https://www.gardwoo.no/", { fetchImpl: f.impl, llm: noLlm });
      assertEq(r.tier, "woocommerce", "AC3 woo: tier");
      assertEq(
        r.products.map((x) => [x.name, x.price_nok, x.unit, x.price_is_from, x.source_url]),
        [
          ["Storfe kjøttdeig pr kg", 189, "kg", false, "https://www.gardwoo.no/produkt/kjottdeig/"],
          ["Pølsepakke", 150, null, true, "https://www.gardwoo.no/wp-json/wc/store/v1/products"],
          ["Utenlandsk", null, null, false, "https://www.gardwoo.no/produkt/u/"],
        ],
        "AC3 woo: minor units, price range → from, off-host permalink not used, non-NOK price dropped",
      );
    }

    // ── AC3: JSON-LD Product / Offer ───────────────────────────────────────
    robots.__clearRobotsCacheForTesting();
    {
      const ld1 = {
        "@context": "https://schema.org",
        "@type": "Product",
        name: "Røkt laks",
        offers: {
          "@type": "Offer",
          price: "349.00",
          priceCurrency: "NOK",
          priceSpecification: { "@type": "UnitPriceSpecification", price: "349.00", priceCurrency: "NOK", referenceQuantity: { unitCode: "KGM" } },
        },
      };
      const ld2 = {
        "@graph": [
          { "@type": "WebPage", name: "Produkter" },
          { "@type": ["Product"], name: "Fiskesuppe", url: "/produkter/suppe", offers: { "@type": "AggregateOffer", lowPrice: "95", highPrice: "180", priceCurrency: "NOK" } },
        ],
      };
      const productPage = `<!doctype html><html><head>
        <script type="application/ld+json">${JSON.stringify(ld1)}</script>
        <script type="application/ld+json">${JSON.stringify(ld2)}</script>
        <script type="application/ld+json">{"@type":"Product","name":"Ødelagt",</script>
        </head><body><h1>Våre produkter</h1></body></html>`;
      const f = makeFetch({
        "https://fisk.no/robots.txt": ROBOTS_OPEN,
        "https://fisk.no/": { body: HTML('<a href="/produkter">Produkter</a> <a href="/kontakt">Kontakt</a> <a href="https://facebook.com/produkter">FB</a>') },
        "https://fisk.no/produkter": { body: productPage },
      });
      const r = await ex.extractProductsFromWebsite("https://fisk.no", { fetchImpl: f.impl, llm: noLlm });
      assertEq(r.tier, "jsonld", "AC3 jsonld: tier");
      assertEq(
        r.products.map((x) => [x.name, x.price_nok, x.unit, x.price_is_from, x.source_url]),
        [
          ["Røkt laks", 349, "kg", false, "https://fisk.no/produkter"],
          ["Fiskesuppe", 95, null, true, "https://fisk.no/produkter/suppe"],
        ],
        "AC3 jsonld: Offer + unitCode, AggregateOffer → from, @graph, invalid block ignored (not repaired)",
      );
      assertTrue(!f.calls.some((u) => u.includes("facebook.com")), "AC5: off-host link never fetched");
      assertTrue(r.rejected_urls.some((x) => x.url.startsWith("https://facebook.com") && x.reason === "other_host"), "AC5: off-host link recorded as rejected");
      assertTrue(!f.calls.includes("https://fisk.no/kontakt"), "links: non-product page not fetched");
    }

    // ── AC4: LLM grounding ─────────────────────────────────────────────────
    const llmSite = (host: string) => ({
      [`https://${host}/robots.txt`]: ROBOTS_OPEN,
      [`https://${host}/`]: { body: HTML(`<a href="/priser">Priser</a><p>Velkommen til ${host}. Vi er en liten gård med sau og høner.</p>`) },
      [`https://${host}/priser`]: {
        body: HTML("<h1>Prisliste</h1><ul><li>Lammelår 250 kr/kg</li><li>Honning – ring for pris</li><li>Egg, 12 stk: 60,-</li></ul><p>Henting på gården lørdager.</p>"),
      },
    });
    robots.__clearRobotsCacheForTesting();
    {
      const f = makeFetch(llmSite("sau.no"));
      let prompt = "";
      const r = await ex.extractProductsFromWebsite("https://sau.no", {
        fetchImpl: f.impl,
        llm: async (pr) => {
          prompt = pr;
          return {
            text: JSON.stringify([
              { name: "Lammelår", price: "250 kr/kg", unit: "kg" },
              { name: "Honning", price: "199 kr", unit: null },
              { name: "Elgpølse", price: "89 kr", unit: "stk" },
              { name: "Egg, 12 stk", price: "60,-", unit: "stk" },
            ]),
          };
        },
      });
      assertEq(r.tier, "llm", "AC4: tier llm");
      assertEq(
        r.products.map((x) => [x.name, x.price_nok, x.unit, x.source_url]),
        [
          ["Lammelår", 250, "kg", "https://sau.no/priser"],
          ["Honning", null, null, "https://sau.no/priser"],
          ["Egg, 12 stk", 60, "stk", "https://sau.no/priser"],
        ],
        "AC4: ungrounded price dropped (product kept), ungrounded name dropped",
      );
      assertEq(r.grounding, { llm_candidates: 4, names_rejected: 1, prices_rejected: 1 }, "AC4: grounding counts");
      assertEq(r.llm_calls, 1, "AC4: one LLM call");
      assertTrue(prompt.indexOf("Prisliste") < prompt.indexOf("Velkommen"), "AC4: product page text before homepage text");
    }
    robots.__clearRobotsCacheForTesting();
    {
      const f = makeFetch(llmSite("ugyldig.no"));
      const r = await ex.extractProductsFromWebsite("https://ugyldig.no", {
        fetchImpl: f.impl,
        llm: async () => ({ text: '[{"name":"Lammelår","price":"250 kr"},' }),
      });
      assertEq([r.outcome, r.llm_status, r.products.length], ["no_products_found", "invalid_json", 0], "AC4: invalid JSON stays invalid → nothing extracted");
    }
    assertEq(llmMod.parseLlmAnswer('```json\n[{"name":"A","price":null}]\n```').status, "ok", "AC4: a complete code fence is unwrapped");
    assertEq(llmMod.parseLlmAnswer('```json\n[{"name":"A"}').status, "invalid_json", "AC4: half a fence is not repaired");
    assertEq(llmMod.parseLlmAnswer("[{'name':'A'}]").status, "invalid_json", "AC4: single-quoted JSON not repaired");
    assertEq(llmMod.parseLlmAnswer('{"name":"A"}').status, "not_array", "AC4: object is not an array");
    assertEq(llmMod.parseLlmAnswer("INGEN_PRODUKTER_FUNNET").status, "sentinel", "AC4: sentinel");
    robots.__clearRobotsCacheForTesting();
    {
      const f = makeFetch(llmSite("oppdiktet.no"));
      const r = await ex.extractProductsFromWebsite("https://oppdiktet.no", {
        fetchImpl: f.impl,
        llm: async () => ({ text: '[{"name":"Reinsdyrfilet","price":"499 kr"},{"name":"Elgpølse","price":null}]' }),
      });
      assertEq(r.outcome, "grounding_rejected_all", "AC4: every name ungrounded → grounding_rejected_all");
    }
    // Shared LLM budget: exhausted → model not called.
    robots.__clearRobotsCacheForTesting();
    {
      const f = makeFetch(llmSite("budsjett.no"));
      const budget = { cap: 1, used: 1 };
      const r = await ex.extractProductsFromWebsite("https://budsjett.no", { fetchImpl: f.impl, llm: noLlm, llmBudget: budget });
      assertEq([r.outcome, r.llm_status, r.llm_calls, budget.used], ["no_products_found", "budget_exhausted", 0, 1], "LLM cap: no call past the cap");
    }

    // ── Accuracy rules (prod measurement 2026-10-29, 70.6 %) ──────────────
    // A2A reports/2026-10-29-produktimport-maaling.md, error types 1–4.
    const wooItem = (o: Record<string, any>) => ({
      id: 1,
      type: "simple",
      is_purchasable: true,
      is_in_stock: true,
      is_password_protected: false,
      categories: [],
      add_to_cart: { text: "Legg i handlekurv" },
      ...o,
      prices: {
        currency_code: "NOK",
        currency_minor_unit: 2,
        price_range: null,
        ...(o.prices ?? {}),
      },
    });
    robots.__clearRobotsCacheForTesting();
    {
      // Shapes copied from real Store API responses (bjerkemat.no,
      // ergagardsutsalg.no, torresvangen.no, kringler.no — 2026-10-29).
      const woo = [
        wooItem({ name: "Brie de Paris", permalink: "https://gardwoo2.no/produkt/brie-de-paris/", is_purchasable: false, add_to_cart: { text: "Les mer" }, prices: { price: "0", regular_price: "0" } }),
        wooItem({ name: "Kvitlin", permalink: "https://gardwoo2.no/produkt/kvitlin/", add_to_cart: { text: "Skriv inn sum" }, prices: { price: "0", regular_price: "0" } }),
        wooItem({ name: "Julepølser 500 g", permalink: "https://gardwoo2.no/produkt/julepolser-500-g/", categories: [{ name: "Gårdsmat" }], prices: { price: "11500" } }),
        wooItem({ name: "Gammel stabbur-pris", permalink: "https://gardwoo2.no/produkt/gammel/", is_purchasable: false, prices: { price: "9900" } }),
        wooItem({ name: "Kjøttpakke", type: "variable", permalink: "https://gardwoo2.no/produkt/kjottpakke/", prices: { price: "120000", price_range: { min_amount: "120000", max_amount: "180000" } } }),
        wooItem({ name: "Veterinærtreff (91) på Kringler Gjestegård 3.april 2027", type: "variable", is_password_protected: true, permalink: "https://gardwoo2.no/nettbutikk/veterinaertreff/", prices: { price: "285000", price_range: { min_amount: "285000", max_amount: "465000" } } }),
        wooItem({ name: "Operapub på gården fredag 18. desember", permalink: "https://gardwoo2.no/nettbutikk/operapub/", categories: [{ name: "Arrangement" }], prices: { price: "37500" } }),
        wooItem({ name: "Ostesmaking for grupper", permalink: "https://gardwoo2.no/nettbutikk/ostesmaking/", prices: { price: "45000" } }),
        // External/affiliate product: never purchasable here, keeps its real price. (Was «Gavekort hos partner»;
        // gift cards are excluded since dev-request 2026-11-29-rfb-vareforslag-uten-abonnement-og-gavekort-….)
        wooItem({ name: "Spekeskinke hos partner", type: "external", is_purchasable: false, permalink: "https://gardwoo2.no/produkt/spekeskinke/", prices: { price: "50000" } }),
      ];
      const f = makeFetch({
        "https://gardwoo2.no/robots.txt": ROBOTS_OPEN,
        "https://gardwoo2.no/wp-json/wc/store/v1/products?per_page=100": { body: JSON.stringify(woo), contentType: "application/json" },
      });
      const r = await ex.extractProductsFromWebsite("https://gardwoo2.no", { fetchImpl: f.impl, llm: noLlm });
      assertEq(r.tier, "woocommerce", "rules woo: tier");
      assertEq(
        r.products.map((x) => [x.name, x.price_nok, x.price_is_from, x.rules]),
        [
          ["Brie de Paris", null, false, ["price_not_purchasable"]],
          ["Kvitlin", null, false, ["price_zero_dropped"]],
          ["Julepølser 500 g", 115, false, []],
          ["Gammel stabbur-pris", null, false, ["price_not_purchasable"]],
          ["Kjøttpakke", 1200, true, []],
          ["Spekeskinke hos partner", 500, false, []],
        ],
        "rules woo: not purchasable / price 0 → no price; normal item unchanged; variation range → lowest + from",
      );
      assertEq(r.products[0]!.raw_price_text, "price=0 minor=2 NOK", "rules woo: raw Store API price kept for audit");
      assertEq(r.products[2]!.price_text, "115 NOK", "rules woo: normal item price text unchanged");
      assertEq(
        r.excluded.map((x) => [x.name, x.reason]),
        [
          ["Veterinærtreff (91) på Kringler Gjestegård 3.april 2027", "excluded_password_protected"],
          ["Operapub på gården fredag 18. desember", "excluded_event_category"],
          ["Ostesmaking for grupper", "excluded_service"],
        ],
        "rules woo: password-protected, the shop's «Arrangement» category (import-only) and service (gate classifier) excluded with reason",
      );
    }
    // A Woo shop selling only events: the tier found candidates and excluded
    // them all → no_products_found, NO fall-through to HTML/LLM, no duplicates.
    for (const [host, items] of [
      ["bare-event.no", [wooItem({ name: "Operapub fredag 18. desember", permalink: "https://bare-event.no/x/", categories: [{ name: "Arrangement" }], prices: { price: "37500" } })]],
      ["bare-smaking.no", [wooItem({ name: "Ostesmaking for grupper", permalink: "https://bare-smaking.no/x/", prices: { price: "45000" } })]],
    ] as Array<[string, any[]]>) {
      robots.__clearRobotsCacheForTesting();
      const f = makeFetch({
        [`https://${host}/robots.txt`]: ROBOTS_OPEN,
        [`https://${host}/wp-json/wc/store/v1/products?per_page=100`]: { body: JSON.stringify(items), contentType: "application/json" },
        [`https://${host}/`]: { body: HTML('<a href="/priser">Priser</a><p>Operapub fredag 18. desember 375 kr. Ostesmaking for grupper 450 kr.</p>') },
      });
      const r = await ex.extractProductsFromWebsite(`https://${host}`, { fetchImpl: f.impl, llm: noLlm });
      assertEq(
        [r.outcome, r.tier, r.products.length, r.llm_calls, r.excluded.length],
        ["no_products_found", null, 0, 0, 1],
        `rules woo ${host}: events-only shop → no_products_found, no LLM call, one exclusion`,
      );
      assertTrue(!f.calls.includes(`https://${host}/`), `rules woo ${host}: no fall-through to the homepage`);
    }
    // Shopify variants at different prices → lowest + from (unchanged rule, pinned).
    robots.__clearRobotsCacheForTesting();
    {
      const shopify = {
        products: [
          { title: "Spekeskinke", handle: "spekeskinke", variants: [{ title: "Hel", price: "1890.00" }, { title: "Halv", price: "990.00" }, { title: "Skiver 100 g", price: "179.00" }] },
          { title: "Gratisprøve", handle: "prove", variants: [{ title: "Default Title", price: "0.00" }] },
          { title: "Ostesmaking", handle: "ostesmaking", variants: [{ title: "Default Title", price: "450.00" }] },
        ],
      };
      const f = makeFetch({
        "https://shopvar.no/robots.txt": ROBOTS_OPEN,
        "https://shopvar.no/products.json?limit=250": { body: JSON.stringify(shopify), contentType: "application/json" },
      });
      const r = await ex.extractProductsFromWebsite("https://shopvar.no", { fetchImpl: f.impl, llm: noLlm });
      assertEq(
        r.products.map((x) => [x.name, x.price_nok, x.price_is_from, x.raw_price_text, x.rules]),
        [
          ["Spekeskinke", 179, true, "1890.00 | 990.00 | 179.00", []],
          ["Gratisprøve", null, false, "0.00", ["price_zero_dropped"]],
        ],
        "rules shopify: variants at different prices → lowest + from; price 0 → no price",
      );
      assertEq(r.excluded.map((x) => [x.name, x.reason, x.tier]), [["Ostesmaking", "excluded_service", "shopify"]], "rules shopify: service excluded by the gate classifier");
    }

    // LLM tier: pack weight, unit price, several prices, placeholder.
    robots.__clearRobotsCacheForTesting();
    {
      const host = "pakke.no";
      const page = HTML(
        "<h1>Prisliste</h1><ul>" +
          "<li>Poteter 10 kg 160,-</li>" +
          "<li>Lam, 189 kr/kg</li>" +
          "<li>Kjøttdeigspakken</li><li>5kg. 1.200,-</li>" +
          "<li>Kokos, mango &amp; pasjonsfrukt 585,- 8-10 porsjoner / 985,- 16-20 porsjoner</li>" +
          "<li>Sommerhonning fra Lillestrøm, 250g 0 NOK – kommer høsten</li>" +
          "<li>Høsthonning 150 kr – kommer høsten</li>" +
          "<li>Lammelår 299 kr</li>" +
          "<li>Juleribbe – kommer i desember 349 kr</li>" +
          "<li>Gårdsomvisning 250 kr</li>" +
          "</ul>",
      );
      const f = makeFetch({
        [`https://${host}/robots.txt`]: ROBOTS_OPEN,
        [`https://${host}/`]: { body: HTML('<a href="/priser">Priser</a><p>Velkommen til gården.</p>') },
        [`https://${host}/priser`]: { body: page },
      });
      const r = await ex.extractProductsFromWebsite(`https://${host}`, {
        fetchImpl: f.impl,
        llm: async () => ({
          text: JSON.stringify([
            { name: "Poteter 10 kg", price: "160,-", unit: "kg" },
            { name: "Lam", price: "189 kr", unit: "kg" },
            { name: "Kjøttdeigspakken", price: "1.200,-", unit: "kg" },
            { name: "Kokos, mango & pasjonsfrukt", price: "585,- / 985,-", unit: null },
            { name: "Sommerhonning fra Lillestrøm, 250g", price: "0 NOK", unit: "g" },
            { name: "Høsthonning", price: "150 kr – kommer høsten", unit: null },
            { name: "Lammelår", price: "299 kr", unit: "kg" },
            { name: "Juleribbe – kommer i desember", price: "349 kr", unit: null },
            { name: "Gårdsomvisning", price: "250 kr", unit: null },
          ]),
        }),
      });
      assertEq(r.tier, "llm", "rules llm: tier");
      assertEq(
        r.products.map((x) => [x.name, x.price_nok, x.unit, x.pack_size, x.price_is_from, x.rules]),
        [
          ["Poteter 10 kg", 160, "pakke", "10 kg", false, ["unit_pack_weight"]],
          ["Lam", 189, "kg", null, false, []],
          ["Kjøttdeigspakken", 1200, "pakke", "5 kg", false, ["unit_pack_weight"]],
          ["Kokos, mango & pasjonsfrukt", 585, null, null, true, ["price_multiple_lowest"]],
          ["Sommerhonning fra Lillestrøm, 250g", null, null, null, false, ["price_zero_dropped"]],
          ["Høsthonning", null, null, null, false, ["price_placeholder_dropped"]],
          ["Lammelår", 299, null, null, false, ["unit_unstated_dropped"]],
          ["Juleribbe – kommer i desember", 349, null, null, false, []],
        ],
        "rules llm: pack weight → pakke (name keeps «10 kg»); explicit kr/kg → kg; 585/985 → 585 + from; 0 NOK and «kommer høsten» → no price",
      );
      assertEq(r.products[0]!.raw_price_text, "160,-", "rules llm: the model's raw price kept for audit");
      assertEq(r.excluded.map((x) => [x.name, x.reason, x.tier]), [["Gårdsomvisning", "excluded_service", "llm"]], "rules llm: service excluded by the gate classifier");
    }
    // Pure helpers.
    assertEq(norm.statesUnitPrice("Lam, 189 kr/kg", "kg"), true, "statesUnitPrice: kr/kg");
    assertEq(norm.statesUnitPrice("155,- kiloen inkl. mva", "kg"), true, "statesUnitPrice: kiloen");
    assertEq(norm.statesUnitPrice("45 kr pr. liter", "l"), true, "statesUnitPrice: pr. liter");
    assertEq(norm.statesUnitPrice("Poteter 10 kg 160,-", "kg"), false, "statesUnitPrice: pack weight is not a unit price");
    assertEq(norm.statesUnitPrice("à 500 g", "g"), false, "statesUnitPrice: «à 500 g» is a pack");
    assertEq(norm.nokPriceValues("kr 585,- / 985,-"), [585, 985], "nokPriceValues: two variants");
    assertEq(norm.nokPriceValues("585,- 8-10 porsjoner / 985,- 16-20 porsjoner"), [585, 985], "nokPriceValues: portion counts are not prices");
    assertEq(norm.nokPriceValues("1.200,-"), [1200], "nokPriceValues: thousands");
    assertEq(norm.nokPriceValues("150–250 kr"), [150, 250], "nokPriceValues: range");
    assertEq(norm.packSizeIn("5kg. 1.200,-"), "5 kg", "packSizeIn: 5kg.");
    const rulesMod = require("./rules") as typeof import("./rules");
    assertEq(
      [rulesMod.isEventShopCategory("Gårdsmat Arrangement"), rulesMod.isEventShopCategory("Arrangementer"), rulesMod.isEventShopCategory("Arrangementsmat"), rulesMod.isEventShopCategory("Gårdsmat")],
      [true, true, false, false],
      "isEventShopCategory: whole token only",
    );
    assertTrue(llmMod.buildProductImportPrompt("x").includes("pakkestørrelsen"), "prompt: pack-weight rule stated");

    // ── Round 2 (prod measurement 2026-10-30, 91.2 %) ─────────────────────
    // A2A reports/2026-10-30-produktimport-maaling-2.md: the three wrong hits
    // and the «ekskl. mva.» prices. Fixtures copy the real pages' layout.
    const assoc = require("./association") as typeof import("./association");

    // R2-1 Price at the right name — ovrejorde.no/nettbutikk: each product is
    // a column with the price button ABOVE the name (markup as on the page).
    const ovreCol = (price: string, name: string) =>
      `<div class="Preview_column__1KeVx col isExpandable" style="min-height:214px;width:157px;float:left">` +
      `<div class="Preview_float__1PmYU float" style="top:164px;left:27px;z-index:1015"><div data-kind="BUTTON" style="width:130px;height:50px" class="Preview_componentWrapper__2i4QI"><div data-in-template="false" data-kind="Component" data-specific-kind="BUTTON" class="Preview_component__SbiKo align-center"><div class="ButtonPreview_container__22hQi ButtonPreview_buttonTransition__CKIAx button1"><div class="ButtonPreview_buttonComponent__17NP0"><a class="ButtonPreview_textContainer__t8q7_" data-testid="button"><span>${price}</span></a></div></div></div></div></div>` +
      `<div data-kind="BUTTON" style="width:130px;height:119px;margin-top:95px;margin-left:27px;z-index:1017" class="Preview_componentWrapper__2i4QI"><div data-in-template="false" data-kind="Component" data-specific-kind="BUTTON" class="Preview_component__SbiKo align-center"><div class="ButtonPreview_container__22hQi ButtonPreview_buttonTransition__CKIAx button1"><div class="ButtonPreview_buttonComponent__17NP0"><a class="ButtonPreview_textContainer__t8q7_" data-testid="button"><span>${name}</span></a></div></div></div></div>` +
      `<div style="clear:both"></div></div>`;
    const ovreRow = (...cols: string[]) => `<div class="Preview_row__3Fkye row" style="min-height:158px;width:946px">${cols.join("")}<div style="clear:both"></div></div>`;
    const ovrePage = HTML(
      "<h1>Nettbutikk</h1><p>Kjøtt fra egne geiter. Bestill på e-post, hentes på gården.</p>" +
        ovreRow(ovreCol("269,- kr/kg", "Sadel"), ovreCol("269,- kr/kg", "Bog")) +
        ovreRow(ovreCol("150,- kr/kg", "Kje Kjøttdeig "), ovreCol("299,- kr/kg", "Lår")),
    );
    const ovreRoutes = (host: string) => ({
      [`https://${host}/robots.txt`]: ROBOTS_OPEN,
      [`https://${host}/`]: { body: HTML('<a href="/nettbutikk">Nettbutikk</a><p>Øvrejorde Geitegård — geitekjøtt fra Hardanger.</p>') },
      [`https://${host}/nettbutikk`]: { body: ovrePage },
    });
    for (const [label, bogPrice] of [["the model's wrong 150", "150,- kr/kg"], ["the model's right 269", "269,- kr/kg"]] as const) {
      robots.__clearRobotsCacheForTesting();
      const f = makeFetch(ovreRoutes("ovrejorde.no"));
      const r = await ex.extractProductsFromWebsite("https://ovrejorde.no", {
        fetchImpl: f.impl,
        llm: async () => ({
          text: JSON.stringify([
            { name: "Sadel", price: "269,- kr/kg", unit: "kg" },
            { name: "Bog", price: bogPrice, unit: "kg" },
            { name: "Kje Kjøttdeig", price: "150,- kr/kg", unit: "kg" },
            { name: "Lår", price: "299,- kr/kg", unit: "kg" },
          ]),
        }),
      });
      assertEq(
        r.products.map((x) => [x.name, x.price_nok, x.unit, x.source_url]),
        [
          ["Sadel", 269, "kg", "https://ovrejorde.no/nettbutikk"],
          ["Bog", 269, "kg", "https://ovrejorde.no/nettbutikk"],
          ["Kje Kjøttdeig", 150, "kg", "https://ovrejorde.no/nettbutikk"],
          ["Lår", 299, "kg", "https://ovrejorde.no/nettbutikk"],
        ],
        `R2-1 ovrejorde (${label}): price button above the name → «Bog» = 269, never the next column's 150`,
      );
      const bog = r.products.find((x) => x.name === "Bog")!;
      assertEq(bog.rules, bogPrice.startsWith("150") ? ["price_reanchored"] : [], `R2-1 ovrejorde (${label}): rule recorded only when the price was re-read from the name's own column`);
      if (bogPrice.startsWith("150")) assertEq(bog.raw_price_text, "150,- kr/kg", "R2-1 ovrejorde: the model's string kept for audit");
    }
    {
      // Pure: a price in ANOTHER product's block is never accepted; in a plain
      // list the price belongs to the nearest name before it.
      const page = assoc.parsePageBlocks(ovrePage);
      const occs = assoc.findNameOccurrences(page.text, ["Sadel", "Bog", "Kje Kjøttdeig", "Lår"]);
      assertEq(
        [assoc.findPriceAtName(page, occs, "bog", 150) >= 0, assoc.findPriceAtName(page, occs, "bog", 269) >= 0, assoc.findPriceAtName(page, occs, "kje kjøttdeig", 150) >= 0],
        [false, true, true],
        "R2-1 findPriceAtName: 150 belongs to Kje Kjøttdeig's column, 269 to Bog's",
      );
      const list = assoc.parsePageBlocks(HTML("<ul><li>Bog</li><li>269,- kr/kg</li><li>Kje Kjøttdeig</li><li>150,- kr/kg</li></ul>"));
      const lo = assoc.findNameOccurrences(list.text, ["Bog", "Kje Kjøttdeig"]);
      assertEq(
        [assoc.findPriceAtName(list, lo, "bog", 269) >= 0, assoc.findPriceAtName(list, lo, "bog", 150) >= 0],
        [true, false],
        "R2-1 findPriceAtName: plain list — the price right after the name is its own, the next product's is not",
      );
      assertEq(assoc.findNameOccurrences("Lammelår og Lam, 189 kr/kg", ["Lam", "Lammelår"]).map((o) => o.key), ["lammelår", "lam"], "R2-1 names match as whole words («Lam» is not inside «Lammelår»)");
    }

    // R2-2 Shared price — henrikshonning.no: «Sommerhonning eller Høsthonning /
    // 500 grams glass kr 130,-» (paragraph layout as on the page, but on a
    // non-blog URL so only the shared-price rule is in play).
    robots.__clearRobotsCacheForTesting();
    {
      const para = (t: string) => `<p class="wp-block-paragraph">${t}</p>\n\n`;
      const honningPage = HTML(
        `<div class="entry-content" itemprop="text">` +
          para("Jeg har følgende honning:") +
          para("🐝🍯") +
          para("Jeg har Byhonning som er sanket av mine bier i Skien by, denne er veldig rund og fin i smaken og har en litt karamell smak.") +
          para("Også har jeg Sommerhonning som er veldig frisk og fin i smaken og høsthonning som smaker litt mer typisk &laquo;honning&raquo;.") +
          para("Jeg har også laget en veldig ren og god leppepomade, den heter Henriks Lucky lips.") +
          para("Jeg har følgende priser:") +
          para("🍯🐝") +
          para("Sommerhonning eller Høsthonning") +
          para("500 grams glass kr 130,-") +
          para("1 kilos glass kr 230,-") +
          para("2 kilos spann kr 450,-") +
          para("Leppepomade:") +
          para("Henriks Lucky lips kr 60,-") +
          `</div>`,
      );
      const f = makeFetch({
        "https://henrikshonning.no/robots.txt": ROBOTS_OPEN,
        "https://henrikshonning.no/": { body: HTML('<a href="/kjope-honning/">Kjøp honning</a><p>Lokal honning fra Skien.</p>') },
        "https://henrikshonning.no/kjope-honning/": { body: honningPage },
      });
      const r = await ex.extractProductsFromWebsite("https://henrikshonning.no", {
        fetchImpl: f.impl,
        llm: async () => ({
          text: JSON.stringify([
            { name: "Byhonning", price: "kr 130,-", unit: null },
            { name: "Sommerhonning", price: "kr 130,-", unit: null },
            { name: "Høsthonning", price: "kr 130,-", unit: null },
            { name: "Henriks Lucky lips", price: "kr 60,-", unit: null },
          ]),
        }),
      });
      assertEq(
        r.products.map((x) => [x.name, x.price_nok, x.rules]),
        [
          ["Byhonning", null, ["price_not_at_name"]],
          ["Sommerhonning", 130, []],
          ["Høsthonning", 130, []],
          ["Henriks Lucky lips", 60, []],
        ],
        "R2-2 «X eller Y … kr 130» applies to Sommerhonning and Høsthonning only; Byhonning gets no price from it",
      );
    }

    // R2-3 Old sources — henrikshonning.no's 2022 blog post with an old price
    // list (WordPress post markup as on the site).
    const blogPost = (title: string, body: string) =>
      `<!doctype html><html><head><title>${title}</title><meta property="og:type" content="article" />` +
      `<meta property="article:published_time" content="2022-06-14T10:02:11+00:00" /></head><body>` +
      `<article id="post-512" class="post-512 post type-post status-publish format-standard hentry category-honning" itemtype="https://schema.org/CreativeWork" itemscope>` +
      `<div class="inside-article"><header class="entry-header"><h1 class="entry-title" itemprop="headline">${title}</h1>` +
      `<div class="entry-meta"><span class="posted-on"><time class="entry-date published" datetime="2022-06-14T12:02:11+02:00" itemprop="datePublished">14. juni 2022</time></span></div></header>` +
      `<div class="entry-content" itemprop="text">${body}</div></div></article></body></html>`;
    robots.__clearRobotsCacheForTesting();
    {
      const f = makeFetch({
        "https://www.henrikshonning.no/robots.txt": ROBOTS_OPEN,
        "https://www.henrikshonning.no/": {
          body: HTML('<a href="/2022/06/skien-venstre-mijopris/">Skien Venstre miljøpris – priser</a><a href="/produkter/">Produkter</a><p>Henriks Honning og Bier, Rosenvold.</p>'),
        },
        "https://www.henrikshonning.no/2022/06/skien-venstre-mijopris/": {
          body: blogPost("Skien Venstre miljøpris", '<p class="wp-block-paragraph">Høsthonning ½ kg kr 130,-</p><p class="wp-block-paragraph">Lynghonning ½ kg kr 160,-</p>'),
        },
        "https://www.henrikshonning.no/produkter/": { body: HTML("<h1>Honning</h1><ul><li>Høsthonning ½ kg kr 150,-</li><li>Sommerhonning</li></ul>") },
      });
      const r = await ex.extractProductsFromWebsite("https://www.henrikshonning.no", {
        fetchImpl: f.impl,
        llm: async () => ({
          text: JSON.stringify([
            { name: "Høsthonning", price: "kr 130,-", unit: null },
            { name: "Lynghonning", price: "kr 160,-", unit: null },
            { name: "Sommerhonning", price: null, unit: null },
          ]),
        }),
      });
      assertTrue(f.calls.includes("https://www.henrikshonning.no/2022/06/skien-venstre-mijopris/"), "R2-3 the blog post was fetched (and shown to the model)");
      assertEq(
        r.products.map((x) => [x.name, x.price_nok, x.rules, x.source_url]),
        [
          ["Høsthonning", null, ["price_blog_source_dropped"], "https://www.henrikshonning.no/produkter/"],
          ["Lynghonning", null, ["price_blog_source_dropped"], "https://www.henrikshonning.no/2022/06/skien-venstre-mijopris/"],
          ["Sommerhonning", null, [], "https://www.henrikshonning.no/produkter/"],
        ],
        "R2-3 a price only on a dated blog post is not used: products kept without price, rule recorded",
      );
    }
    assertEq(
      [
        assoc.isBlogPostPage("https://www.henrikshonning.no/2022/06/skien-venstre-mijopris/", HTML("<p>x</p>")),
        assoc.isBlogPostPage("https://gard.no/nyheter/honningpris", blogPost("Ny pris", "<p>x</p>").replace(/\/2022/g, "")),
        assoc.isBlogPostPage("https://gard.no/innlegg", `<html><head><script type="application/ld+json">{"@context":"https://schema.org","@type":"BlogPosting","headline":"Ny sesong"}</script></head><body></body></html>`),
        assoc.isBlogPostPage("https://gard.no/butikk", HTML('<article class="product"><h2>Lam</h2><p>250 kr</p></article>')),
        assoc.isBlogPostPage("https://gard.no/produkt/lam", '<html><head><meta property="og:type" content="article" /></head><body><p>Lam 250 kr</p></body></html>'),
        assoc.isBlogPostPage("https://gard.no/2024-priser", HTML("<p>x</p>")),
      ],
      [true, true, true, false, false, false],
      "R2-3 isBlogPostPage: dated URL, post markup, BlogPosting JSON-LD → blog; product cards in <article> or og:type=article without a date → not",
    );

    // R2-4 «ekskl. mva.» — bjerkemat.no: the Store API's price_html carries
    // the shop's suffix (shape copied from the live response).
    robots.__clearRobotsCacheForTesting();
    {
      const woo = [
        wooItem({
          name: "Dessertkonfekt",
          permalink: "https://bjerkemat.no/produkt/dessertkonfekt/",
          prices: { price: "19000", regular_price: "19000", currency_symbol: "kr", currency_prefix: "kr " },
          price_html: '<span class="woocommerce-Price-amount amount"><span class="woocommerce-Price-currencySymbol" dir="auto">&#107;&#114;</span>&nbsp;190,00</span> <small class="woocommerce-price-suffix">ekskl. mva.</small>',
        }),
        wooItem({
          name: "Juleribbe",
          permalink: "https://bjerkemat.no/produkt/juleribbe/",
          prices: { price: "34900" },
          price_html: '<span class="woocommerce-Price-amount amount"><span class="woocommerce-Price-currencySymbol">kr</span>&nbsp;349,00</span>',
        }),
      ];
      const f = makeFetch({
        "https://bjerkemat.no/robots.txt": ROBOTS_OPEN,
        "https://bjerkemat.no/wp-json/wc/store/v1/products?per_page=100": { body: JSON.stringify(woo), contentType: "application/json" },
      });
      const r = await ex.extractProductsFromWebsite("https://bjerkemat.no", { fetchImpl: f.impl, llm: noLlm });
      assertEq(
        r.products.map((x) => [x.name, x.price_nok, x.price_text, x.price_excl_vat ?? null, x.rules]),
        [
          ["Dessertkonfekt", 190, "190 NOK ekskl. mva.", true, ["price_excl_vat"]],
          ["Juleribbe", 349, "349 NOK", null, []],
        ],
        "R2-4 woo: «ekskl. mva.» suffix → price_excl_vat and the mark in price_text; a normal price has no flag",
      );
      const sum = (require("./dry-run") as typeof import("./dry-run")).summarizeDryRun([
        { agent_id: "a", agent_name: "Bjerke", website: "https://bjerkemat.no", is_owned: 1, result: r },
      ]);
      assertEq([sum.products_price_excl_vat, sum.rule_counts.price_excl_vat], [1, 1], "R2-4 summary: excl. VAT prices counted (count + rule_counts)");
    }
    robots.__clearRobotsCacheForTesting();
    {
      const f = makeFetch({
        "https://spekemat.no/robots.txt": ROBOTS_OPEN,
        "https://spekemat.no/": { body: HTML('<a href="/prisliste">Prisliste</a><p>Spekemat fra Bjerke, for restauranter og butikker.</p>') },
        "https://spekemat.no/prisliste": {
          body: HTML("<h1>Prisliste</h1><ul><li>Tradisjonell medium kr 1 150,00 ekskl. mva.</li><li>Fenalår kr 690,00</li></ul>"),
        },
      });
      const r = await ex.extractProductsFromWebsite("https://spekemat.no", {
        fetchImpl: f.impl,
        llm: async () => ({ text: '[{"name":"Tradisjonell medium","price":"kr 1 150,00","unit":null},{"name":"Fenalår","price":"kr 690,00","unit":null}]' }),
      });
      assertEq(
        r.products.map((x) => [x.name, x.price_nok, x.price_text, x.price_excl_vat ?? null]),
        [
          ["Tradisjonell medium", 1150, "kr 1 150,00 ekskl. mva.", true],
          ["Fenalår", 690, "kr 690,00", null],
        ],
        "R2-4 llm: «ekskl. mva.» right after the price on the page → flagged even when the model left the mark out",
      );
    }
    {
      const ld = { "@type": "Product", name: "Pinnekjøtt", offers: { "@type": "Offer", price: "450", priceCurrency: "NOK", priceSpecification: { "@type": "PriceSpecification", price: "450", priceCurrency: "NOK", valueAddedTaxIncluded: false } } };
      const items = (require("./structured") as typeof import("./structured")).parseJsonLdProducts(
        `<script type="application/ld+json">${JSON.stringify(ld)}</script>`,
        "https://gard.no/p",
        ex.allowedHostsFor("gard.no"),
      );
      assertEq([items[0]?.price_nok, items[0]?.price_excl_vat, items[0]?.rules], [450, true, ["price_excl_vat"]], "R2-4 jsonld: valueAddedTaxIncluded=false → price_excl_vat");
    }
    assertEq(
      [norm.statesExclVat("kr 190,00 ekskl. mva."), norm.statesExclVat("250 kr eks. mva"), norm.statesExclVat("NOK 99 excl. VAT"), norm.statesExclVat("1200,- + mva"), norm.statesExclVat("2500,- inkl. Mva"), norm.statesExclVat("Mvaregistrert")],
      [true, true, true, true, false, false],
      "R2-4 statesExclVat: ekskl./eks./excl./+ mva yes; inkl. mva no",
    );
    assertEq([norm.statesPagePricesExclVat("Alle priser er ekskl. mva."), norm.statesPagePricesExclVat("Prisene er inkl. mva.")], [true, false], "R2-4 page-wide «Alle priser er ekskl. mva.»");

    // ── Round 2 review fix-ups (B1/B2/N1–N3) ──────────────────────────────
    for (const [text, want] of [
      ["Pris eksklusiv mva", true],
      ["190 kr eksklusive moms", true],
      ["Pris ekskl. 15 % mva", true],
      ["190 kr + 15% mva", true],
      ["190 kr u/mva", true],
      ["190 kr inkl. mva", false],
      ["190 kr inkl. 15 % mva", false],
    ] as const) {
      assertEq(norm.statesExclVat(text), want, `B2 statesExclVat(«${text}») = ${want}`);
    }
    for (const [text, want] of [
      ["Pris ekskl. mva", true],
      ["Produkt | Pris eks. mva. | Enhet", true],
      ["Pris inkl. mva", false],
    ] as const) {
      assertEq(norm.statesPagePricesExclVat(text), want, `B2 statesPagePricesExclVat(«${text}») = ${want} (singular «Pris» table header)`);
    }
    {
      // B1: a ~2 MB catalog page parses in well under a second or two.
      const card = (i: number) => `<div class="product"><h3>Vare nummer ${i}</h3><p class="price">kr ${100 + (i % 900)},-</p><p>Beskrivelse av varen fra gården.</p></div>`;
      const cards: string[] = [];
      let size = 0;
      for (let i = 0; size < 2_000_000; i++) {
        const c = card(i);
        cards.push(c);
        size += c.length;
      }
      const grid = HTML(`<section class="grid">${cards.join("")}</section>`);
      let { ms, result: parsedGrid } = bestOf(1500, () => assoc.parsePageBlocks(grid));
      assertTrue(parsedGrid.text.length > 500_000 && ms < 1500, `B1 parsePageBlocks: 2 MB product grid in ${ms} ms (< 1500)`);
      const brs = "<p>" + "<br>x".repeat(200_000) + "</p>";
      ms = bestOf(1500, () => assoc.parsePageBlocks(brs)).ms;
      assertTrue(ms < 1500, `B1 parsePageBlocks: <br>x × 200k in ${ms} ms (< 1500)`);
      const paras = "<p>Litt tekst om gården og varene våre.</p>".repeat(45_000);
      ms = bestOf(1500, () => assoc.parsePageBlocks(paras)).ms;
      assertTrue(ms < 1500, `B1 parsePageBlocks: ${(paras.length / 1e6).toFixed(1)} MB of <p> in ${ms} ms (< 1500)`);
    }
    {
      // N2: unclosed tags / scripts from a third-party page stay linear.
      const evilTime = '<time class="'.repeat(80_000);
      let { ms, result: blog } = bestOf(1000, () => assoc.isBlogPostPage("https://gard.no/x", '<article class="type-post">' + evilTime));
      assertTrue(blog === false && ms < 1000, `N2 isBlogPostPage: unclosed <time class=" × 80k in ${ms} ms (< 1000)`);
      const evilScript = '<script type="application/ld+json">{"@type":"BlogPosting"'.repeat(40_000);
      ms = bestOf(1000, () => assoc.isBlogPostPage("https://gard.no/x", evilScript)).ms;
      assertTrue(ms < 1000, `N2 isBlogPostPage: unclosed ld+json scripts × 40k in ${ms} ms (< 1000)`);
      ms = bestOf(1000, () => assoc.parsePageBlocks(evilTime)).ms;
      assertTrue(ms < 1000, `N2 parsePageBlocks: unclosed <time class=" × 80k in ${ms} ms (< 1000)`);
    }
    {
      // N3: many occurrences — sort-and-sweep, still drops names inside longer names.
      const text = "Egg fra gården, ".repeat(20_000);
      const t0 = Date.now();
      const occs = assoc.findNameOccurrences(text, ["Egg", "Egg fra gården", "gården"]);
      const ms = Date.now() - t0;
      assertTrue(occs.length === 20_000 && occs.every((o) => o.key === "egg fra gården") && ms < 1000, `N3 findNameOccurrences: 60k raw occurrences in ${ms} ms, nested ones dropped`);
    }
    // R1 (re-review): a raw «<»/«>» inside a quoted attribute (Alpine/Vue)
    // must not break the element tree — ovrejorde columns with x-show.
    robots.__clearRobotsCacheForTesting();
    {
      const alpinePage = ovrePage
        .split('class="Preview_column__1KeVx col isExpandable"').join(`x-show="i < 3" class="Preview_column__1KeVx col isExpandable"`)
        .split('class="Preview_float__1PmYU float"').join(`x-show="i < 3" :class="qty <= 1 ? 'tom' : 'full'" @click="n > 0 && open()" class="Preview_float__1PmYU float"`);
      assertTrue(alpinePage.includes('x-show="i < 3"') && alpinePage.includes('@click="n > 0'), "R1 fixture: attributes with raw < and > on columns and price wrappers");
      const f = makeFetch({ ...ovreRoutes("ovrejorde.no"), "https://ovrejorde.no/nettbutikk": { body: alpinePage } });
      const r = await ex.extractProductsFromWebsite("https://ovrejorde.no", {
        fetchImpl: f.impl,
        llm: async () => ({
          text: JSON.stringify([
            { name: "Sadel", price: "269,- kr/kg", unit: "kg" },
            { name: "Bog", price: "150,- kr/kg", unit: "kg" },
            { name: "Kje Kjøttdeig", price: "299,- kr/kg", unit: "kg" },
            { name: "Lår", price: "299,- kr/kg", unit: "kg" },
          ]),
        }),
      });
      assertEq(
        r.products.map((x) => [x.name, x.price_nok, x.rules]),
        [
          ["Sadel", 269, []],
          ["Bog", 269, ["price_reanchored"]],
          ["Kje Kjøttdeig", 150, ["price_reanchored"]],
          ["Lår", 299, []],
        ],
        "R1 ovrejorde with x-show=\"i < 3\": «Bog» = 269, «Kje Kjøttdeig» = 150 — the next column's price is never accepted",
      );
      const blocks = assoc.parsePageBlocks(alpinePage);
      assertTrue(!blocks.text.includes("x-show") && !blocks.text.includes("open()"), "R1 attribute text never leaks into the visible text");
    }
    {
      // R1 timings: the hand-written tag scanner stays linear.
      const cases: Array<[string, string]> = [
        ['<a "', '<a "'.repeat(200_000)],
        ["<a x=\"", '<a x="'.repeat(200_000)],
        ['<time class="', '<time class="'.repeat(80_000)],
        ["<div>×200k + </span>×200k", "<div>".repeat(200_000) + "</span>".repeat(200_000)],
        ["<p x=\"<\">", '<p x="<">t</p>'.repeat(150_000)],
      ];
      for (const [label, input] of cases) {
        const { ms } = bestOf(1500, () => assoc.parsePageBlocks(input));
        assertTrue(ms < 1500, `R1 parsePageBlocks: ${label} (${(input.length / 1e6).toFixed(1)} MB) in ${ms} ms (< 1500)`);
      }
    }
    {
      // R1 (non-blocking): number tokens are computed once per page.
      const card = (i: number) => `<div class="product"><h3>Vare ${i}</h3><p>kr ${100 + i},-</p></div>`;
      const html = HTML(Array.from({ length: 20_000 }, (_, i) => card(i)).join(""));
      const page = assoc.parsePageBlocks(html);
      const names = Array.from({ length: 100 }, (_, i) => `Vare ${i}`);
      const occs = assoc.findNameOccurrences(page.text, names);
      const t0 = Date.now();
      let hits = 0;
      for (let i = 0; i < 100; i++) if (assoc.findPriceAtName(page, occs, `vare ${i}`, 100 + i) >= 0) hits++;
      const ms = Date.now() - t0;
      assertTrue(hits === 100 && ms < 1500, `R1 findPriceAtName: 100 candidates on a ${(html.length / 1e6).toFixed(1)} MB page in ${ms} ms, all at their names`);
    }
    {
      // N1: SEO-plugin markup on ordinary shop pages is not a blog post.
      const rankMathShop =
        '<html><head><meta property="og:type" content="product" /><meta property="article:published_time" content="2021-03-02T09:00:00+00:00" />' +
        '<meta property="article:modified_time" content="2026-10-01T09:00:00+00:00" /></head>' +
        '<body class="product-template-default single single-product"><article class="product"><h1>Lammelår</h1><p>kr 299,-</p></article></body></html>';
      const yoastShop =
        '<html><head><meta property="og:type" content="article" /><script type="application/ld+json">' +
        JSON.stringify({ "@context": "https://schema.org", "@graph": [{ "@type": "WebPage", name: "Nettbutikk" }, { "@type": "Article", headline: "Nettbutikk", datePublished: "2020-05-01" }, { "@type": "Organization", name: "Gård" }] }) +
        '</script></head><body class="page-template-default page"><article class="page type-page"><h1>Nettbutikk</h1><time class="entry-date published" datetime="2020-05-01">1. mai 2020</time><p>Lammelår kr 299,-</p></article></body></html>';
      const yoastPost = yoastShop.replace("page-template-default page", "post-template-default single single-post").replace("page type-page", "post type-post");
      assertEq(
        [
          assoc.isBlogPostPage("https://gard.no/produkt/lammelar/", rankMathShop),
          assoc.isBlogPostPage("https://gard.no/nettbutikk/", yoastShop),
          assoc.isBlogPostPage("https://gard.no/ny-sesong/", yoastPost),
        ],
        [false, false, true],
        "N1 isBlogPostPage: Rank Math article:published_time / Yoast @graph Article alone → not a blog; with post classes → blog",
      );
    }

    // ── AC5: host + SSRF ───────────────────────────────────────────────────
    {
      const allowed = ex.allowedHostsFor("gard.no");
      assertEq(ex.isAllowedHost("https://www.gard.no/x", allowed), true, "AC5: www variant allowed");
      assertEq(ex.isAllowedHost("https://gard.no.evil.com/x", allowed), false, "AC5: suffix trick rejected");
      assertEq(ex.isAllowedHost("https://shop.gard.no/x", allowed), false, "AC5: other subdomain rejected");
    }
    for (const bad of [
      "http://192.168.1.10/", "http://169.254.169.254/latest/meta-data", "http://127.0.0.1:8080", "http://localhost/",
      "http://[::ffff:127.0.0.1]/", "http://[::ffff:169.254.169.254]/", "http://[::ffff:0:10.0.0.1]/", "http://[::ffff:7f00:1]/",
      "http://[::]/", "http://[::1]/", "http://[64:ff9b::192.168.1.1]/", "http://[fc00::1]/", "http://[fd12::1]/", "http://[fe80::1]/",
    ]) {
      const f = makeFetch({});
      const r = await ex.extractProductsFromWebsite(bad, { fetchImpl: f.impl, llm: noLlm });
      assertEq([r.outcome, f.calls.length], ["fetch_failed:ssrf_blocked", 0], `AC5: private target rejected before any request (${bad})`);
    }
    {
      const { isSafeFetchUrl } = require("../fetch-page") as typeof import("../fetch-page");
      for (const pub of ["http://[2001:4860:4860::8888]/", "http://[2a00:1450:400f:80d::200e]/", "http://[::ffff:8.8.8.8]/", "https://gard.no/"]) {
        assertEq(isSafeFetchUrl(pub), true, `AC5: public address still allowed (${pub})`);
      }
    }
    robots.__clearRobotsCacheForTesting();
    {
      const f = makeFetch({
        "https://redir.no/robots.txt": ROBOTS_OPEN,
        "https://redir.no/": { body: HTML("<p>Lammelår 250 kr. Mye tekst her om gården og produktene som selges gjennom hele året.</p>"), url: "https://annen-vert.no/" },
      });
      const r = await ex.extractProductsFromWebsite("https://redir.no", { fetchImpl: f.impl, llm: noLlm });
      assertEq(r.outcome, "fetch_failed:offhost", "AC5: redirect to another host → body discarded");
    }

    // ── js_unreadable / fetch failures ─────────────────────────────────────
    robots.__clearRobotsCacheForTesting();
    {
      const f = makeFetch({
        "https://spa.no/robots.txt": ROBOTS_OPEN,
        "https://spa.no/": { body: '<!doctype html><html><head><script src="/app.js"></script></head><body><div id="root"></div><noscript>Aktiver JavaScript</noscript></body></html>' },
      });
      const r = await ex.extractProductsFromWebsite("https://spa.no", { fetchImpl: f.impl, llm: noLlm });
      assertEq(r.outcome, "js_unreadable", "js_unreadable: near-empty page, no LLM call");
    }
    robots.__clearRobotsCacheForTesting();
    {
      const f = makeFetch({
        "https://feil.no/robots.txt": ROBOTS_OPEN,
        "https://feil.no/": { status: 503, body: "Service Unavailable", contentType: "text/plain" },
      });
      const r = await ex.extractProductsFromWebsite("https://feil.no", { fetchImpl: f.impl, llm: noLlm });
      assertEq(r.outcome, "fetch_failed:http_5xx", "fetch_failed:<reason> from fetchPage");
    }
    assertEq((await ex.extractProductsFromWebsite("ikke en url ://", { llm: noLlm })).outcome, "fetch_failed:invalid_url", "invalid URL");
    // Fetch cap: never more than PRODUCT_IMPORT_MAX_FETCHES counted requests.
    robots.__clearRobotsCacheForTesting();
    {
      const links = Array.from({ length: 20 }, (_, i) => `<a href="/produkt-${i}">Produkt ${i}</a>`).join(" ");
      const f = makeFetch({
        "https://mange.no/robots.txt": ROBOTS_OPEN,
        "https://mange.no/": { body: HTML(links + "<p>" + "Gårdsbutikk med mye tekst. ".repeat(10) + "</p>") },
      });
      const r = await ex.extractProductsFromWebsite("https://mange.no", {
        fetchImpl: f.impl,
        llm: async () => ({ text: "INGEN_PRODUKTER_FUNNET" }),
      });
      assertEq(r.pages_fetched, ex.PRODUCT_IMPORT_MAX_FETCHES, "fetch cap: pages_fetched = max");
      assertEq(f.calls.filter((u) => !u.endsWith("/robots.txt")).length <= ex.PRODUCT_IMPORT_MAX_FETCHES * 2, true, "fetch cap: bounded requests (incl. retries)");
      assertEq(new Set(f.calls.filter((u) => /produkt-/.test(u))).size, ex.PRODUCT_IMPORT_MAX_FETCHES - 3, "fetch cap: product pages fill the remaining budget only");
    }
    // Per-host pacing waits between two requests to one host.
    {
      let t = 0;
      const slept: number[] = [];
      const pacer = new ex.HostPacer(1000, () => t, async (ms) => {
        slept.push(ms);
        t += ms;
      });
      await pacer.wait("a.no");
      await pacer.wait("www.a.no");
      await pacer.wait("b.no");
      assertEq(slept, [1000], "pacing: www twin shares the host slot; other host not delayed");
    }

    // ── Stock status (dev-request 2026-11-21 …-lagerstatus…, point 3) ─────
    {
      const st = require("./structured") as typeof import("./structured");
      const hosts = ex.allowedHostsFor("gard.no");
      // Shopify, modelled on solvanggard.com /products.json.
      const shop = st.parseShopifyProductsJson(JSON.stringify({ products: [
        { title: "Julegave-sett «Til hund»", handle: "hund", variants: [{ title: "Default Title", price: "299.00", available: false }] },
        { title: "Bivoksark sett", handle: "bivoks", variants: [
          { title: "Jul1", price: "149.00", available: false }, { title: "Jul2", price: "149.00", available: true },
          { title: "S1", price: "149.00", available: true }, { title: "S2", price: "149.00", available: true },
        ] },
        { title: "Saft", handle: "saft", variants: [{ title: "Default Title", price: "40.00" }] },
        { title: "Honning", handle: "honning", variants: [{ title: "A", price: "90.00", available: false }, { title: "B", price: "90.00", available: false }] },
        { title: "Ost", handle: "ost", variants: [{ title: "A", price: "90.00", available: false }, { title: "B", price: "90.00" }] },
        { title: "Kjøtt", handle: "kjott", variants: [] },
      ] }), "https://gard.no", hosts);
      assertEq(shop.map((c) => c.stock_status), ["out_of_stock", "in_stock", "unknown", "out_of_stock", "unknown", "unknown"],
        "stock shopify: only variant false → sold out; mixed → in stock; no field → unknown; all false → sold out; false + missing → unknown; no variants → unknown");

      // WooCommerce Store API.
      const woo = st.parseWooStoreProducts(JSON.stringify([
        { name: "Lammelår", permalink: "https://gard.no/p/lam", is_in_stock: false, prices: { price: "25000", currency_code: "NOK", currency_minor_unit: 2 } },
        { name: "Egg", permalink: "https://gard.no/p/egg", is_in_stock: true, prices: { price: "6000", currency_code: "NOK", currency_minor_unit: 2 } },
        { name: "Poteter", permalink: "https://gard.no/p/pot", prices: { price: "3000", currency_code: "NOK", currency_minor_unit: 2 } },
        { name: "Gulrøtter", permalink: "https://gard.no/p/gul", is_in_stock: "false", prices: { price: "3000", currency_code: "NOK", currency_minor_unit: 2 } },
      ]), "https://gard.no", hosts);
      assertEq(woo.map((c) => [c.name, c.stock_status]), [["Lammelår", "out_of_stock"], ["Egg", "in_stock"], ["Poteter", "unknown"], ["Gulrøtter", "unknown"]],
        "stock woo: is_in_stock false → sold out, true → in stock, missing / non-boolean → unknown");

      // JSON-LD offers.availability.
      const ldStock = (offers: unknown) => st.parseJsonLdProducts(
        `<script type="application/ld+json">${JSON.stringify({ "@type": "Product", name: "Vare", offers })}</script>`, "https://gard.no/p", hosts,
      )[0]?.stock_status;
      const offer = (availability?: unknown) => ({ "@type": "Offer", price: "100", priceCurrency: "NOK", ...(availability === undefined ? {} : { availability }) });
      const cases: Array<[unknown, string]> = [
        ["https://schema.org/OutOfStock", "out_of_stock"],
        ["http://schema.org/OutOfStock", "out_of_stock"],
        ["https://schema.org/SoldOut", "out_of_stock"],
        ["http://schema.org/Discontinued", "out_of_stock"],
        ["OutOfStock", "out_of_stock"],
        ["schema:SoldOut", "out_of_stock"],
        ["https://schema.org/InStock", "in_stock"],
        ["http://schema.org/InStock", "in_stock"],
        ["https://schema.org/LimitedAvailability", "in_stock"],
        ["https://schema.org/OnlineOnly", "in_stock"],
        ["InStoreOnly", "in_stock"],
        ["https://schema.org/PreOrder", "unknown"],
        ["https://schema.org/BackOrder", "unknown"],
        ["https://example.com/OutOfStock", "unknown"],
        ["utsolgt", "unknown"],
        [42, "unknown"],
        [undefined, "unknown"],
      ];
      for (const [a, want] of cases) assertEq(ldStock(offer(a)), want, `stock jsonld: ${JSON.stringify(a)} → ${want}`);
      assertEq(ldStock([offer("https://schema.org/OutOfStock"), offer("https://schema.org/InStock")]), "in_stock", "stock jsonld: offers array, one in stock → in stock");
      assertEq(ldStock([offer("https://schema.org/OutOfStock"), offer("http://schema.org/SoldOut")]), "out_of_stock", "stock jsonld: offers array, all sold out → sold out");
      // N1 (PR #1621 review): same rule as Shopify — sold out only if EVERY offer is explicitly sold out.
      assertEq(ldStock([offer("https://schema.org/OutOfStock"), offer("https://schema.org/PreOrder"), offer()]), "unknown", "stock jsonld: offers array, sold out + PreOrder + missing → unknown");
      assertEq(ldStock([offer("https://schema.org/OutOfStock"), offer()]), "unknown", "stock jsonld: [OutOfStock, missing] → unknown");
      assertEq(ldStock([offer("https://schema.org/OutOfStock"), offer("https://schema.org/PreOrder")]), "unknown", "stock jsonld: [OutOfStock, PreOrder] → unknown");
      assertEq(ldStock([offer("https://schema.org/OutOfStock"), offer("https://schema.org/OutOfStock")]), "out_of_stock", "stock jsonld: [OutOfStock, OutOfStock] → sold out");
      assertEq(ldStock([offer("https://schema.org/OutOfStock")]), "out_of_stock", "stock jsonld: [OutOfStock] (array of one) → sold out");
      assertEq(ldStock(offer("https://schema.org/OutOfStock")), "out_of_stock", "stock jsonld: single OutOfStock offer → sold out");
      // Availability only from offers the price logic accepts (NOK).
      const eurOffer = (availability: string) => ({ "@type": "Offer", price: "10", priceCurrency: "EUR", availability });
      assertEq(ldStock([eurOffer("https://schema.org/OutOfStock"), offer()]), "unknown", "stock jsonld: non-NOK OutOfStock + NOK unknown → unknown");
      assertEq(ldStock([eurOffer("https://schema.org/OutOfStock"), offer("https://schema.org/InStock")]), "in_stock", "stock jsonld: non-NOK OutOfStock + NOK InStock → in stock");
      assertEq(ldStock([eurOffer("https://schema.org/OutOfStock")]), "unknown", "stock jsonld: only a non-NOK OutOfStock offer → unknown (never a false sold out)");
      assertEq(ldStock([offer("https://schema.org/PreOrder"), offer()]), "unknown", "stock jsonld: offers array, none known → unknown");
      assertEq(ldStock(undefined), "unknown", "stock jsonld: no offers → unknown");

      // The extractor keeps the status only with the flag on (off = as before).
      const fx = () => makeFetch({
        "https://lager.no/robots.txt": { body: "User-agent: *\nDisallow:\n", contentType: "text/plain" },
        "https://lager.no/products.json?limit=250": {
          contentType: "application/json",
          body: JSON.stringify({ products: [{ title: "Julegave-sett", handle: "jg", variants: [{ title: "Default Title", price: "299.00", available: false }] }] }),
        },
      });
      robots.__clearRobotsCacheForTesting();
      const rOff = await ex.extractProductsFromWebsite("https://lager.no", { fetchImpl: fx().impl, llm: noLlm, env: {} });
      robots.__clearRobotsCacheForTesting();
      const rOn = await ex.extractProductsFromWebsite("https://lager.no", { fetchImpl: fx().impl, llm: noLlm, env: { PRODUCT_IMPORT_STOCK_READ_ENABLED: "1" } });
      assertEq(["stock_status" in (rOff.products[0] ?? {}), rOn.products[0]?.stock_status], [false, "out_of_stock"],
        "stock extractor: flag off → no stock_status on the candidate; flag on → kept");
      assertEq([st.productImportStockReadEnabled({}), st.productImportStockReadEnabled({ PRODUCT_IMPORT_STOCK_READ_ENABLED: "yes" }),
        st.productImportStockReadEnabled({ PRODUCT_IMPORT_STOCK_READ_ENABLED: "1" }), st.productImportStockReadEnabled({ PRODUCT_IMPORT_STOCK_READ_ENABLED: "true" })],
        [false, false, true, true], "stock flag: default off; 1/true on");

      // ── Variant names (point 2): listed on the product, never products ──
      const vName = ["B1", "B2", "B3", "B4", "B5", "B6", "B8", "B9"];
      const vFx = () => makeFetch({
        "https://varianter.no/robots.txt": { body: "User-agent: *\nDisallow:\n", contentType: "text/plain" },
        "https://varianter.no/products.json?limit=250": {
          contentType: "application/json",
          body: JSON.stringify({
            products: [
              {
                title: "Bivoksark XL", handle: "bivoksark-xl",
                variants: vName.map((t, i) => ({ title: i === 0 ? `  B1 ` : t, price: "149.00", available: t !== "B5" }))
                  .concat([{ title: "B2", price: "149.00", available: true }]), // a duplicate name
              },
              { title: "Honning", handle: "honning", variants: [{ title: "Default Title", price: "120.00", available: true }] },
              { title: "Lys", handle: "lys", variants: [{ title: "Rød &amp; hvit", price: "50.00" }, { title: "Default Title", price: "50.00" }] },
            ],
          }),
        },
      });
      robots.__clearRobotsCacheForTesting();
      const vOff = await ex.extractProductsFromWebsite("https://varianter.no", { fetchImpl: vFx().impl, llm: noLlm, env: {} });
      robots.__clearRobotsCacheForTesting();
      const vOn = await ex.extractProductsFromWebsite("https://varianter.no", { fetchImpl: vFx().impl, llm: noLlm, env: { PRODUCT_IMPORT_STOCK_READ_ENABLED: "1" } });
      const vOf = (r: typeof vOff, n: string) => r.products.find((c) => c.name === n);
      assertEq(vOff.products.length, 3, "variants: one candidate per product (variants are not products)");
      assertEq(vOf(vOff, "Bivoksark XL")?.variant_names, vName, "variants: flag off → all 8 names, trimmed, deduped, in source order");
      assertEq(vOf(vOn, "Bivoksark XL")?.variant_names, vName.filter((n) => n !== "B5"), "variants: flag on → the sold-out variant (B5) left out, 7 names");
      assertEq("variant_names" in (vOf(vOff, "Honning") ?? {}), false, "variants: «Default Title» single variant → no variant_names");
      assertEq("variant_names" in (vOf(vOff, "Lys") ?? {}), false, "variants: one real name + «Default Title» → not a list");
      assertEq(vOff.products.some((c) => "variant_options" in c), false, "variants: parse-time options never leave the extractor");
      assertEq(st.shopifyVariantOptions([{ title: "Rød &amp; hvit", available: false }, { title: "Default Title" }, { title: " " }, { title: 7 }]),
        [{ name: "Rød & hvit", available: false }], "variants: HTML-decoded; Default Title / empty / non-text left out");
      assertEq(st.variantNamesFrom([{ name: "A", available: false }, { name: "B", available: false }], true), undefined,
        "variants: flag on, every variant sold out → no list");
      assertEq(st.variantNamesFrom([{ name: "A", available: null }, { name: "B", available: false }], false), ["A", "B"],
        "variants: flag off keeps sold-out names");

      const pv = require("../product-variants") as typeof import("../product-variants");
      const nm = (n: number) => Array.from({ length: n }, (_, i) => `B${i + 1}`);
      assertEq([pv.formatVariantList(nm(2), "nb"), pv.formatVariantList(nm(2), "en")], ["Finnes i: B1, B2", "Available in: B1, B2"],
        "formatVariantList: 2 names, nb and en");
      assertEq(pv.formatVariantList(nm(10), "nb"), `Finnes i: ${nm(10).join(", ")}`, "formatVariantList: 10 names, no rest");
      assertEq(pv.formatVariantList(nm(10), "en"), `Available in: ${nm(10).join(", ")}`, "formatVariantList: 10 names en");
      assertEq(pv.formatVariantList(nm(12), "nb"), `Finnes i: ${nm(10).join(", ")} og 2 til`, "formatVariantList: 12 names → ten + «og 2 til»");
      assertEq(pv.formatVariantList(nm(12), "en"), `Available in: ${nm(10).join(", ")} and 2 more`, "formatVariantList: 12 names → ten + «and 2 more»");
      assertEq([pv.formatVariantList(["B1"], "nb"), pv.formatVariantList([], "en"), pv.formatVariantList(undefined, "nb"), pv.formatVariantList("B1" as any, "nb")],
        [null, null, null, null], "formatVariantList: < 2 names or not a list → null");
      assertEq([pv.variantNamesToJson(["B1"]), pv.variantNamesToJson(["B1", "B2"]), pv.variantNamesFromJson("[\"B1\",\"B2\"]"), pv.variantNamesFromJson("{bad"), pv.variantNamesFromJson(null)],
        [null, "[\"B1\",\"B2\"]", ["B1", "B2"], undefined, undefined], "variant names: DB form round-trips; < 2 / bad JSON → none");
    }

    // ── The shop's own category follows the candidate (dev-request ────────
    //    2026-11-29-rfb-alkoholregel-kjenner-ikke-igjen-olnavn, spec 3) ────
    {
      const st = require("./structured") as typeof import("./structured");
      const oiMod = require("./owner-import") as typeof import("./owner-import");
      const hosts = ex.allowedHostsFor("gard.no");
      const wooRow = (name: string, cats: string[]) => ({
        name, permalink: `https://gard.no/p/${encodeURIComponent(name)}`, is_purchasable: true,
        prices: { price: "4900", currency_code: "NOK", currency_minor_unit: 2 }, categories: cats.map((n) => ({ name: n })),
      });
      const woo = st.parseWooStoreProducts(JSON.stringify([
        wooRow("Fjellbekk 0,33 l", ["Bryggeriet"]),
        wooRow("Fjellbekk alkoholfri 0,33 l", ["Bryggeriet"]),
        wooRow("Arbeidspils (alkoholfri)", ["Bryggeriet"]),
        wooRow("Gårdspils", ["Bryggeriet"]),
        wooRow("Lys 0,5 l", ["Fra bryggeriet"]),
        wooRow("Ossobuco", ["Kjøtt"]),
        // Review B2: a pairing category on food is no drink category.
        wooRow("Hvitmuggost 200 g", ["Ost", "Passer til vin"]),
        wooRow("Spekepølse 300 g", ["Spekemat", "Til øl"]),
        // Review B1: «bier» are bees.
        wooRow("Honning 500 g", ["Fra våre bier"]),
        wooRow("Honning 250 g", ["Bier"]),
        // A drink category among other categories, and with a joiner.
        wooRow("Fjellbekk 0,5 l", ["Nyheter", "Øl og cider"]),
        wooRow("Fjellbekk 0,75 l", ["Bryggeri"]),
        wooRow("Amber", ["Drikke"]),
        // Food by its name is not marked by the brewery category; a soft drink without «alkoholfri» is.
        wooRow("Lammepølse 500 g", ["Bryggeriet"]),
        wooRow("Sitronbrus 0,33 l", ["Bryggeriet"]),
      ]), "https://gard.no", hosts);
      const rulesOf = (n: string) => woo.find((c) => c.name === n)?.rules ?? null;
      assertEq(["Hvitmuggost 200 g", "Spekepølse 300 g", "Honning 500 g", "Honning 250 g", "Lammepølse 500 g"].map(rulesOf), [[], [], [], [], []],
        "B1/B2 woo: food in «Ost» + «Passer til vin», «Spekemat» + «Til øl», «Fra våre bier», «Bier», and a sausage in «Bryggeriet», carry no alcohol mark");
      assertEq(["Fjellbekk 0,5 l", "Fjellbekk 0,75 l", "Amber", "Sitronbrus 0,33 l"].map(rulesOf),
        [["flag_alcohol", "flag_alcohol_category"], ["flag_alcohol", "flag_alcohol_category"], ["flag_alcohol", "flag_alcohol_category"], ["flag_alcohol", "flag_alcohol_category"]],
        "B2 woo: «Øl og cider» (next to «Nyheter»), «Bryggeri», an ambiguous beer word in «Drikke», and a drink without «alkoholfri» in «Bryggeriet», are marked");
      assertEq(["Hvitmuggost 200 g", "Spekepølse 300 g", "Honning 500 g", "Honning 250 g", "Lammepølse 500 g"].map((n) => oiMod.publishBlockReason(n, 49, [], rulesOf(n) ?? [])),
        [null, null, null, null, null], "B1/B2 woo: publishBlockReason lets the food rows through");
      assertEq(rulesOf("Fjellbekk 0,33 l"), ["flag_alcohol", "flag_alcohol_category"], "olnavn woo: «Bryggeriet» + unknown name → flag_alcohol + flag_alcohol_category");
      assertEq(rulesOf("Lys 0,5 l"), ["flag_alcohol", "flag_alcohol_category"], "olnavn woo: «Fra bryggeriet» is a brewery category too");
      assertEq(rulesOf("Gårdspils"), ["flag_alcohol"], "olnavn woo: «Gårdspils» is alcohol by its name (no category mark needed)");
      assertEq([rulesOf("Fjellbekk alkoholfri 0,33 l"), rulesOf("Arbeidspils (alkoholfri)"), rulesOf("Ossobuco")], [[], [], []],
        "olnavn woo: marked alkoholfri, and food in a food category, carry no alcohol mark");
      const block = (n: string) => oiMod.publishBlockReason(n, 49, [], rulesOf(n) ?? []);
      assertEq(["Fjellbekk 0,33 l", "Lys 0,5 l", "Gårdspils", "Fjellbekk alkoholfri 0,33 l", "Arbeidspils (alkoholfri)", "Ossobuco"].map(block),
        ["alcohol", "alcohol", "alcohol", null, null, null], "olnavn: publishBlockReason refuses the category-marked and the beer names, not the alkoholfri ones or food");
      assertEq(oiMod.publishBlockReason("Fjellbekk 0,33 l", 49, []), null, "olnavn: without the stored rules the name alone is unknown (the mark is what carries the category)");
      assertEq(oiMod.publishBlockReason("Omvisning på gården", 200, [], ["flag_alcohol_category"]), "service", "olnavn: a service stays a service even with the mark");

      // Shopify: product_type and tags (array or comma string), each label read on its own.
      const shop = st.parseShopifyProductsJson(JSON.stringify({ products: [
        { title: "Fjellbekk 0,33 l", handle: "a", product_type: "Øl", variants: [{ title: "Default Title", price: "49.00" }] },
        { title: "Fjellbekk 0,5 l", handle: "b", product_type: "", tags: ["Kurs", "Bryggeriet"], variants: [{ title: "Default Title", price: "49.00" }] },
        { title: "Fjellbekk 0,75 l", handle: "c", tags: "Jul, Bryggeri", variants: [{ title: "Default Title", price: "49.00" }] },
        { title: "Fjellbekk alkoholfri 0,33 l", handle: "d", product_type: "Bryggeriet", variants: [{ title: "Default Title", price: "49.00" }] },
        { title: "Kjevle m/belegg og lager", handle: "e", product_type: "Bakervarer", tags: ["Lefse"], variants: [{ title: "Default Title", price: "49.00" }] },
        { title: "Honning", handle: "f", tags: ["Kurs"], variants: [{ title: "Default Title", price: "49.00" }] },
      ] }), "https://gard.no", hosts);
      assertEq(shop.map((c) => [c.name, c.rules]), [
        ["Fjellbekk 0,33 l", ["flag_alcohol", "flag_alcohol_category"]],
        ["Fjellbekk 0,5 l", ["flag_alcohol", "flag_alcohol_category"]],
        ["Fjellbekk 0,75 l", ["flag_alcohol", "flag_alcohol_category"]],
        ["Fjellbekk alkoholfri 0,33 l", []],
        ["Kjevle m/belegg og lager", []],
        ["Honning", []],
      ], "olnavn shopify: product_type «Øl» and tags «Bryggeriet»/«Bryggeri» mark alcohol; a «Kurs» tag neither hides it nor excludes the row; alkoholfri and food unmarked");
      assertEq(st.shopifyCategoryLabels({ product_type: " Øl ", tags: "Jul, ,Bryggeri" }), ["Øl", "Jul", "Bryggeri"], "olnavn shopify: labels from product_type and comma tags");

      // Review B2 (Shopify): pairing tags on food do not mark it; review B1: a «bier» tag is bees.
      const v49 = [{ title: "Default Title", price: "49.00" }];
      const food = st.parseShopifyProductsJson(JSON.stringify({ products: [
        { title: "Hvitmuggost 200 g", handle: "g", product_type: "Ost", tags: ["Ost", "Passer til vin"], variants: v49 },
        { title: "Spekepølse 300 g", handle: "h", tags: "Spekemat, Til øl", variants: v49 },
        { title: "Rakfisk", handle: "i", tags: ["Akevittmat"], variants: v49 },
        { title: "Kjeks til ost", handle: "j", tags: ["Vin og ost"], variants: v49 },
        { title: "Sjokolade", handle: "k", tags: ["Gin"], variants: v49 },
        { title: "Honning 500 g", handle: "l", product_type: "Bier", tags: ["Fra våre bier"], variants: v49 },
        { title: "Fjellbekk 0,33 l", handle: "m", product_type: "Drikke", tags: ["Passer til vin", "Øl og cider"], variants: v49 },
      ] }), "https://gard.no", hosts);
      assertEq(food.map((c) => [c.name, c.rules, oiMod.publishBlockReason(c.name, 49, [], c.rules)]), [
        ["Hvitmuggost 200 g", [], null],
        ["Spekepølse 300 g", [], null],
        ["Rakfisk", [], null],
        ["Kjeks til ost", [], null],
        ["Sjokolade", [], null],
        ["Honning 500 g", [], null],
        ["Fjellbekk 0,33 l", ["flag_alcohol", "flag_alcohol_category"], "alcohol"],
      ], "B1/B2 shopify: «Passer til vin», «Til øl», «Akevittmat», «Vin og ost», «Gin» on food and «Bier» on honey do not mark it; «Øl og cider» next to a pairing tag does");

      // The label rule on its own: a drink category and nothing else.
      const banMod = require("../cart-item-ban") as typeof import("../cart-item-ban");
      const drinkLabels = ["Bryggeriet", "Bryggeri", "Fra bryggeriet", "Vårt bryggeri", "Mikrobryggeri", "Øl", "Øl og cider", "Øl & sider", "Vin",
        "Likører", "Brennevin", "Juleøl", "Sideriet", "Gin", "Alkoholholdige drikker", "Drikke"];
      const otherLabels = ["Passer til vin", "Til øl", "Akevittmat", "Vin og ost", "Fra våre bier", "Bier", "Ost", "Spekemat", "Kurs", "Julegaver",
        "Ciderglass", "Kaffebryggeri", "Alkoholfri drikke", "Øl og brus", "Rogn og rom", ""];
      assertEq(drinkLabels.filter((l) => !banMod.isDrinkCategoryLabel(l)), [], "B2 label: every drink category label counts");
      assertEq(otherLabels.filter((l) => banMod.isDrinkCategoryLabel(l)), [], "B2 label: pairing, theme, food and bee labels do not count");
      assertEq(["Sjokolade", "Lammepølse 500 g", "Kjeks til ost", "Spekepølse 300 g", "Røkt laks 200 g", "Fenalår av bokk"].filter((n) => !banMod.isFoodName(n)), [],
        "B2 name: food by the food heads and the fish and meat nouns");
      assertEq(["Fjellbekk 0,33 l", "Sitronbrus 0,33 l", "Sjokolade 0,33 l", "Gavepakke med sjokolade", "Varm sjokolade", "Solaris", "Chablis", "Lys 0,5 l", "Rakfisk"].filter((n) => banMod.isFoodName(n)), [],
        "B2 name: an unknown name, a drink sign, a gift pack, a served drink and a grape or wine name are not food names");
      type LabelRow = [name: string, labels: string[], want: boolean];
      const labelRows: LabelRow[] = [
        ["Fjellbekk 0,33 l", ["Bryggeriet"], true],
        ["Fjellbekk 0,33 l", ["Bryggeri"], true],
        ["Fjellbekk 0,33 l", ["Fra bryggeriet"], true],
        ["Fjellbekk 0,33 l", ["Øl"], true],
        ["Fjellbekk 0,33 l", ["Øl og cider"], true],
        ["Fjellbekk 0,33 l", ["Passer til vin", "Øl"], true],
        ["Solaris", ["Vin"], true],
        ["Fjellbekk alkoholfri 0,33 l", ["Bryggeriet"], false],
        ["Eplemost 1 l", ["Sideriet"], false],
        ["Fjellbekk 0,33 l", ["Passer til vin"], false],
        ["Fjellbekk 0,33 l", ["Til øl"], false],
        ["Fjellbekk 0,33 l", ["Fra våre bier"], false],
        ["Fjellbekk 0,33 l", ["Drikke"], false],
        ["Fjellbekk 0,33 l", [], false],
        ["Hvitmuggost 200 g", ["Ost", "Passer til vin"], false],
        ["Spekepølse 300 g", ["Spekemat", "Til øl"], false],
        ["Rakfisk", ["Akevittmat"], false],
        ["Kjeks til ost", ["Vin og ost"], false],
        ["Sjokolade", ["Gin"], false],
        ["Honning 500 g", ["Fra våre bier"], false],
        ["Honning 500 g", ["Bier"], false],
        ["Lammepølse 500 g", ["Bryggeriet"], false],
        ["Røkt laks 200 g", ["Fisk", "Akevitt"], false],
        ["Fenalår av bokk", ["Bryggeriet"], false],
        // Known limits (fail-closed): a bare drink label on a name the food words do not know, and a drink without «alkoholfri».
        ["Rakfisk", ["Gin"], true],
        ["Sitronbrus 0,33 l", ["Bryggeriet"], true],
        // The name already says alcohol: no category mark is needed.
        ["Gårdspils", ["Bryggeriet"], false],
      ];
      for (const [n, labels, want] of labelRows) {
        assertEq(rulesMod.shopCategorySaysAlcohol(n, labels), want, `B2 rule: «${n}» with labels ${JSON.stringify(labels)} → ${want ? "alcohol by its category" : "no category mark"}`);
      }
    }

    // ── AC1 + flag: the dry-run endpoint ───────────────────────────────────
    const prevAdminKey = process.env.ADMIN_KEY;
    const prevAnalyticsKey = process.env.ANALYTICS_ADMIN_KEY;
    const prevFlag = process.env.PRODUCT_IMPORT_DRYRUN_ENABLED;
    const initMod = require("../../database/init") as typeof import("../../database/init");
    const restoreDb = initMod.__pinInMemoryDbForTesting();
    const dry = require("./dry-run") as typeof import("./dry-run");
    try {
      const key = "product-import-test-key";
      process.env.ADMIN_KEY = key;
      delete process.env.ANALYTICS_ADMIN_KEY;
      const db = initMod.getDb();
      const addAgent = (id: string, o: { verified?: number; umbrella?: string | null; website?: string | null }) => {
        db.prepare(
          `INSERT INTO agents (id, name, description, provider, contact_email, url, role, api_key, is_verified, umbrella_type)
           VALUES (?, ?, 'd', 'p', ?, 'https://x', 'producer', ?, ?, ?)`,
        ).run(id, `Gård ${id}`, `${id}@ex.no`, `key-${id}`, o.verified ?? 0, o.umbrella ?? null);
        db.prepare(`INSERT INTO agent_knowledge (agent_id, website, products) VALUES (?, ?, ?)`).run(
          id,
          o.website ?? null,
          JSON.stringify([{ name: "Eksisterende vare" }]),
        );
      };
      addAgent("pi-own-1", { verified: 1, website: "https://eier1.no" });
      addAgent("pi-own-2", { verified: 1, website: "https://eier2.no" });
      addAgent("pi-un-1", { website: "https://uten1.no" });
      addAgent("pi-un-2", { website: "https://uten2.no" });
      addAgent("pi-umbrella", { umbrella: "venue", website: "https://paraply.no" });
      addAgent("pi-nosite", { website: "  " });
      db.prepare(
        `INSERT INTO products (id, agent_id, name, name_norm, price_nok, source) VALUES ('prod-1', 'pi-own-1', 'Eksisterende vare', 'eksisterende vare', 100, 'enrichment')`,
      ).run();

      const snapshot = () =>
        JSON.stringify({
          k: db.prepare(`SELECT * FROM agent_knowledge ORDER BY agent_id`).all(),
          p: db.prepare(`SELECT * FROM products ORDER BY id`).all(),
          kc: db.prepare(`SELECT COUNT(*) AS n FROM agent_knowledge`).get(),
          pc: db.prepare(`SELECT COUNT(*) AS n FROM products`).get(),
        });
      const before = snapshot();

      // Sampling (read-only): umbrella and no-website rows never selected; stratified.
      const all = dry.selectDryRunSample({ sampleSize: 100 }).map((r) => r.agent_id).sort();
      assertEq(all, ["pi-own-1", "pi-own-2", "pi-un-1", "pi-un-2"], "sample: umbrellas and rows without website excluded");
      const two = dry.selectDryRunSample({ sampleSize: 2 });
      assertEq([two.filter((r) => r.is_owned === 1).length, two.filter((r) => r.is_owned === 0).length], [1, 1], "sample: stratified owned/unowned");
      assertEq(dry.selectDryRunSample({ agentIds: ["pi-umbrella", "pi-un-1"] }).map((r) => r.agent_id), ["pi-un-1"], "sample: agentIds still filtered");

      // Fake network for the four sample sites.
      const routes: Record<string, FakeRoute> = {};
      for (const h of ["eier1.no", "eier2.no", "uten1.no", "uten2.no"]) {
        routes[`https://${h}/robots.txt`] = ROBOTS_OPEN;
      }
      routes["https://eier1.no/products.json?limit=250"] = {
        body: JSON.stringify({ products: [{ title: "Lammelår", handle: "lam", variants: [{ title: "1 kg", price: "289.00" }] }] }),
        contentType: "application/json",
      };
      routes["https://uten1.no/robots.txt"] = { body: "User-agent: *\nDisallow: /\n", contentType: "text/plain" };
      Object.assign(routes, llmSite("eier2.no"));
      routes["https://uten2.no/"] = { status: 503, body: "down", contentType: "text/plain" };
      const f = makeFetch(routes);
      robots.__clearRobotsCacheForTesting();
      dry.__setDryRunDepsForTesting({
        fetchImpl: f.impl,
        llm: async () => ({ text: '[{"name":"Lammelår","price":"250 kr/kg"},{"name":"Honning","price":"99 kr"}]' }),
        sleep: async () => {},
        hostIntervalMs: 0,
      });

      const router = (require("../../routes/admin-product-import") as { default: any }).default;

      // Flag off → 404 (even with the key).
      delete process.env.PRODUCT_IMPORT_DRYRUN_ENABLED;
      const off = await callRoute(router, { method: "POST", path: "/dry-run", headers: { "x-admin-key": key }, body: {} });
      assertEq(off.status, 404, "flag off: POST → 404");
      const offGet = await callRoute(router, { method: "GET", path: "/dry-run/x", headers: { "x-admin-key": key } });
      assertEq(offGet.status, 404, "flag off: GET → 404");
      assertEq(f.calls.length, 0, "flag off: nothing fetched");

      process.env.PRODUCT_IMPORT_DRYRUN_ENABLED = "1";
      const noKey = await callRoute(router, { method: "POST", path: "/dry-run", body: {} });
      assertTrue(noKey.status === 401 || noKey.status === 403, "AC1: no X-Admin-Key → 401/403");
      const wrongKey = await callRoute(router, { method: "POST", path: "/dry-run", headers: { "x-admin-key": "nope" }, body: {} });
      assertEq(wrongKey.status, 403, "AC1: wrong key → 403");
      const badBody = await callRoute(router, { method: "POST", path: "/dry-run", headers: { "x-admin-key": key }, body: { agentIds: "x" } });
      assertEq(badBody.status, 400, "body validation: agentIds must be a list");

      const started = await callRoute(router, { method: "POST", path: "/dry-run", headers: { "x-admin-key": key }, body: { sampleSize: 100 } });
      assertEq(started.status, 202, "AC1: with key → 202");
      assertEq(started.body.profiles_total, 4, "AC1: four profiles sampled");
      const runId = String(started.body.run_id);
      const busy = await callRoute(router, { method: "POST", path: "/dry-run", headers: { "x-admin-key": key }, body: {} });
      assertEq(busy.status, 409, "one run at a time → 409");
      await dry.__awaitDryRunForTesting(runId);

      const got = await callRoute(router, { method: "GET", path: `/dry-run/${runId}`, headers: { "x-admin-key": key } });
      assertEq(got.status, 200, "GET run → 200");
      assertEq(got.body.status, "completed", "run completed");
      assertEq(got.body.mode, "dry_run", "mode dry_run");
      const byId = Object.fromEntries((got.body.results as any[]).map((r) => [r.agent_id, r]));
      assertEq(
        [byId["pi-own-1"]?.outcome, byId["pi-own-2"]?.outcome, byId["pi-un-1"]?.outcome, byId["pi-un-2"]?.outcome],
        ["ok", "ok", "robots_blocked", "fetch_failed:http_5xx"],
        "per-profile outcomes",
      );
      assertEq(byId["pi-own-1"]?.candidates?.[0], {
        name: "Lammelår", price_nok: 289, price_text: "289 NOK", unit: "kg", price_is_from: false,
        source_url: "https://eier1.no/products/lam", tier: "shopify",
        raw_price_text: "289.00", pack_size: null, rules: [],
      }, "candidate carries source_url, tier and the audit fields (raw price, pack size, rules)");
      assertEq(byId["pi-own-1"]?.excluded, [], "result carries the excluded list");
      const s = got.body.summary;
      assertEq(sortKeys(s.outcome_counts), sortKeys({ ok: 2, robots_blocked: 1, "fetch_failed:http_5xx": 1 }), "summary: per-outcome counts");
      assertEq(sortKeys(s.tier_counts), sortKeys({ shopify: 1, llm: 1, none: 2 }), "summary: tier distribution");
      assertEq([s.profiles_with_priced_product, s.share_with_priced_product], [2, 0.5], "summary: share with ≥1 priced product");
      assertEq(s.grounding.prices_rejected, 1, "summary: grounding price rejections");
      assertEq([s.llm_calls_total, got.body.llm_calls], [1, 1], "summary: LLM calls");
      assertTrue(typeof s.duration_ms?.mean_per_profile === "number", "summary: time per profile");
      assertTrue(typeof s.products_per_profile?.mean_with_products === "number", "summary: products per profile");
      assertEq(s.by_ownership.owned.profiles, 2, "summary: by ownership");
      assertEq([s.excluded_total, s.excluded_reasons, typeof s.rule_counts], [0, {}, "object"], "summary: rule audit fields");
      const noCand = await callRoute(router, { method: "GET", path: `/dry-run/${runId}`, headers: { "x-admin-key": key } });
      assertTrue(Array.isArray(noCand.body.results), "GET results list");
      const list = await callRoute(router, { method: "GET", path: "/dry-run", headers: { "x-admin-key": key } });
      assertEq(list.body.count, 1, "GET list → one run");

      // AC1: agent_knowledge and products untouched (row count AND content).
      assertEq(snapshot(), before, "AC1: agent_knowledge + products unchanged after the run");
      assertEq((db.prepare(`SELECT COUNT(*) AS n FROM product_import_run_results WHERE run_id = ?`).get(runId) as any).n, 4, "results stored in product_import_run_results");

      // llmCallCap 0 → the LLM tier never runs.
      robots.__clearRobotsCacheForTesting();
      dry.__setDryRunDepsForTesting({ fetchImpl: f.impl, llm: noLlm, sleep: async () => {}, hostIntervalMs: 0 });
      const capped = await callRoute(router, { method: "POST", path: "/dry-run", headers: { "x-admin-key": key }, body: { agentIds: ["pi-own-2"], llmCallCap: 0 } });
      assertEq(capped.status, 202, "cap run started");
      await dry.__awaitDryRunForTesting(String(capped.body.run_id));
      const cappedRun = dry.getDryRun(String(capped.body.run_id))!;
      assertEq([cappedRun.results[0]?.outcome, cappedRun.results[0]?.llm_status, cappedRun.llm_calls], ["no_products_found", "budget_exhausted", 0], "LLM cap 0: no model call");
      assertEq(dry.getDryRun("pir-missing"), null, "unknown run → null");
      assertEq(snapshot(), before, "AC1: still unchanged after the second run");

      // ── R2-5 The measurement survives a deploy ──────────────────────────
      // A run is cut mid-way (the process "dies" while the 3rd profile waits
      // on the model), a fresh process boots and resumes it with the profiles
      // that remained: completed, every profile once, no duplicate rows.
      {
        for (const id of ["pr5-a1", "pr5-a2", "pr5-a3", "pr5-a4"]) addAgent(id, { verified: 1, website: `https://${id}.no` });
        const r5: Record<string, FakeRoute> = {};
        for (const id of ["pr5-a1", "pr5-a2", "pr5-a4"]) {
          r5[`https://${id}.no/robots.txt`] = ROBOTS_OPEN;
          r5[`https://${id}.no/products.json?limit=250`] = {
            body: JSON.stringify({ products: [{ title: `Egg ${id}`, handle: "egg", variants: [{ title: "Default Title", price: "60.00" }] }] }),
            contentType: "application/json",
          };
        }
        Object.assign(r5, llmSite("pr5-a3.no"));
        const f5 = makeFetch(r5);
        let hung = false;
        robots.__clearRobotsCacheForTesting();
        dry.__setDryRunDepsForTesting({
          fetchImpl: f5.impl,
          // The deploy hits while the 3rd profile waits on the model: it never answers.
          llm: () => {
            hung = true;
            return new Promise<{ text: string | null }>(() => {});
          },
          sleep: async () => {},
          hostIntervalMs: 0,
          concurrency: 1,
        });
        const ids5 = ["pr5-a1", "pr5-a2", "pr5-a3", "pr5-a4"];
        const run5 = dry.startProductImportDryRun({ agentIds: ids5, llmCallCap: 5 });
        for (let i = 0; i < 2000 && !hung; i++) await new Promise((res) => setImmediate(res));
        const rows5 = () => db.prepare(`SELECT agent_id FROM product_import_run_results WHERE run_id = ? ORDER BY agent_id`).all(run5.run_id).map((x: any) => x.agent_id);
        assertEq([hung, rows5()], [true, ["pr5-a1", "pr5-a2"]], "R2-5: cut mid-way — two profiles stored, the third in flight");

        // Restart: the new process has no job in memory → the run reads as interrupted.
        dry.__forgetDryRunJobsForTesting();
        assertEq(dry.getDryRun(run5.run_id)!.status, "interrupted", "R2-5: after the restart the run reads as interrupted");

        // Flag off at boot → no resume.
        delete process.env.PRODUCT_IMPORT_DRYRUN_ENABLED;
        assertEq(dry.resumeProductImportDryRunOnBoot(), null, "R2-5: flag off at boot → not resumed");
        assertEq(dry.getDryRun(run5.run_id)!.status, "interrupted", "R2-5: flag off → still interrupted");
        process.env.PRODUCT_IMPORT_DRYRUN_ENABLED = "1";

        const callsBefore = f5.calls.length;
        dry.__setDryRunDepsForTesting({
          fetchImpl: f5.impl,
          llm: async () => ({ text: '[{"name":"Lammelår","price":"250 kr/kg","unit":"kg"}]' }),
          sleep: async () => {},
          hostIntervalMs: 0,
          concurrency: 1,
        });
        const resumed = dry.resumeProductImportDryRunOnBoot();
        assertEq(
          resumed && [resumed.run_id, resumed.profiles_done, resumed.profiles_remaining, resumed.resume_count],
          [run5.run_id, 2, 2, 1],
          "R2-5: boot resumes the run with the two profiles that remained",
        );
        assertEq(dry.activeDryRunId(), run5.run_id, "R2-5: the resumed run is the active one (a new POST gets 409)");
        await dry.__awaitDryRunForTesting(run5.run_id);
        const after = dry.getDryRun(run5.run_id)!;
        assertEq([after.status, after.profiles_done, after.resume_count], ["completed", 4, 1], "R2-5: resumed run completes with every profile");
        assertEq(rows5(), ids5, "R2-5: one result row per profile");
        const dup = db
          .prepare(`SELECT COUNT(*) AS n, COUNT(DISTINCT agent_id) AS d FROM product_import_run_results WHERE run_id = ?`)
          .get(run5.run_id) as { n: number; d: number };
        assertEq([dup.n, dup.d], [4, 4], "R2-5: no duplicate rows");
        const resumedCalls = f5.calls.slice(callsBefore);
        assertTrue(!resumedCalls.some((u) => u.includes("pr5-a1.no") || u.includes("pr5-a2.no")), "R2-5: finished profiles are not fetched again");
        assertEq([after.summary?.profiles_total, after.summary?.outcome_counts?.ok, after.summary?.resume_count], [4, 4, 1], "R2-5: the summary covers the rows from before and after the restart");
        assertEq(dry.resumeProductImportDryRunOnBoot(), null, "R2-5: nothing left to resume");
        // A second write for a stored profile is ignored, not duplicated.
        db.prepare(
          `INSERT OR IGNORE INTO product_import_run_results (run_id, agent_id, outcome, result_json) VALUES (?, 'pr5-a1', 'ok', '{}')`,
        ).run(run5.run_id);
        assertEq((db.prepare(`SELECT COUNT(*) AS n FROM product_import_run_results WHERE run_id = ?`).get(run5.run_id) as any).n, 4, "R2-5: the (run_id, agent_id) key keeps one row");
      }
      // ── Pack size is not the price unit (dev-request 2026-11-30-rfb-vareforslag-pakkestorrelse-lest-som-prisenhet) ──
      {
        const st = require("./structured") as typeof import("./structured");
        const oi = require("./owner-import") as typeof import("./owner-import");
        const hosts = ex.allowedHostsFor("hommelstad.no");
        const shop = (name: string, variants: Array<[string, string]>) =>
          st.parseShopifyProductsJson(JSON.stringify({ products: [
            { title: name, handle: "v", variants: variants.map(([title, price]) => ({ title, price })) },
          ] }), "https://hommelstad.no", hosts)[0]!;
        const pub = (c: import("./structured").ProductCandidate) => oi.formatPrice(c.price_nok, c.unit, c.price_is_from, false);

        // AK1: «Ca. 400 g» (165 kr) / «Ca. 600 g» → pakke, pack_size, unit_pack_weight, no «/g».
        const indre = shop("Indrefilet", [["Ca. 400 g", "165.00"], ["Ca. 600 g", "245.00"]]);
        assertEq([indre.unit, indre.pack_size, indre.rules, indre.price_nok, indre.price_is_from], ["pakke", "Ca. 400 g", ["unit_pack_weight"], 165, true],
          "AK1: «Ca. 400 g» cheapest → pakke + pack_size «Ca. 400 g» + unit_pack_weight");
        assertEq(pub(indre), "fra kr 165/pakke", "AK1: formatPrice has no «/g»");
        assertTrue(!/\/g\b/.test(pub(indre) ?? ""), "AK1: no «/g» in the price text");
        const deig = shop("Kjøttdeig", [["Ca. 500 gram", "92.00"], ["Ca. 1 kilo", "180.00"]]);
        assertEq([deig.unit, deig.pack_size], ["pakke", "Ca. 500 gram"], "AK1: «Ca. 500 gram» → pakke");

        // AK2: sizes other than one kilo are not kg.
        for (const [t, p] of [["Ca. 6 kilo", "7320.00"], ["Ca. 0.6 kilo", "828.00"], ["Ca. 0.5 kilo", "131.00"], ["2 kilo", "59.00"], ["Ca. 0,5 kg", "131.00"], ["1000 g", "200.00"], ["0.5 l", "60.00"]] as Array<[string, string]>) {
          const c = shop("Vare", [[t, p]]);
          assertEq([c.unit, c.pack_size, c.rules], ["pakke", t, ["unit_pack_weight"]], `AK2: «${t}» → pakke, not a unit price`);
          assertTrue(!/\/(kg|g|l)\b/.test(pub(c) ?? ""), `AK2: «${t}» price text has no /kg, /g or /l`);
        }
        assertEq(pub(shop("Hommelstad Reserve, hel skinke u/ben", [["Ca. 6 kilo", "7320.00"], ["Ca. 8 kilo", "9760.00"]])), "fra kr 7320/pakke", "AK2: «Ca. 6 kilo» → «fra kr 7320/pakke»");

        // AK3: one unit keeps its unit.
        for (const [t, want] of [["Ca. 1 kilo", "kg"], ["1 kg", "kg"], ["Kg", "kg"], ["1,0 kg", "kg"], ["1 l", "l"], ["Stk", "stk"], ["Pakke", "pakke"], ["pr kg", "kg"]] as Array<[string, string]>) {
          const c = shop("Vare", [[t, "189.00"]]);
          assertEq([c.unit, c.pack_size, c.rules], [want, null, []], `AK3: «${t}» → ${want}`);
        }
        assertEq(pub(shop("Bogstek", [["Ca. 1 kilo", "189.00"]])), "kr 189/kg", "AK3: «Ca. 1 kilo» → «kr 189/kg»");
        const dt = shop("Lammelår kr/kg", [["Default Title", "289.00"]]);
        assertEq([dt.unit, dt.pack_size, dt.rules], ["kg", null, []], "AK3: «Default Title» + «kr/kg» in the name → kg");
        const noSize = shop("Spekeskinke", [["Hel", "1890.00"], ["Halv", "990.00"]]);
        assertEq([noSize.unit, noSize.pack_size, noSize.rules], [null, null, []], "AK3: no size, no unit in the name → no unit (as before)");
        // The name path: «kr/kg» is a unit price (above), «pr 100 g» is neither per gram nor a pack.
        const nameA = shop("Kjøttdeig à 500 g", [["Default Title", "92.00"]]);
        assertEq([nameA.unit, nameA.pack_size, nameA.rules], [null, null, []], "name: «à 500 g» → no unit (unchanged: detectPriceUnit does not read «à»)");
        const name100 = shop("Spekepølse, pris pr 100 g", [["Default Title", "39.00"]]);
        assertEq([name100.unit, name100.pack_size, name100.rules], [null, null, ["unit_unstated_dropped"]], "name: «pr 100 g» → no unit (not per gram, not a pack)");

        // Review B1 (lokal#1708): a name that states a price PER kg / l keeps that unit even when it
        // also writes a weight other than one («ca 10 kg, pris pr kg») — as before main and as
        // llm.ts packWeightRule. Never «kr 159» with no unit (reads as the whole animal for 159).
        for (const [n, v, want] of [
          ["Halvt lam ca 10 kg, pris pr kg", "Default Title", "kg"],
          ["Lammeskrott 10 kg kr/kg", "Default Title", "kg"],
          ["Halv gris ca 40 kg – pris pr kg", "Hel", "kg"],
          ["Saft pr liter 0,5 l", "Default Title", "l"],
        ] as Array<[string, string, string]>) {
          const c = shop(n, [[v, "159.00"]]);
          assertEq([c.unit, c.pack_size, c.rules], [want, null, []], `B1: «${v}» + «${n}» → ${want}`);
        }
        assertEq(pub(shop("Halvt lam ca 10 kg, pris pr kg", [["Default Title", "159.00"]])), "kr 159/kg", "B1: «pris pr kg» → «kr 159/kg», not «kr 159»");
        // The variant's weight with «pris pr kg» in the name is the per-kg price too (as before main).
        const varKg = shop("Halvt lam, pris pr kg", [["Ca. 10 kg", "159.00"]]);
        assertEq([varKg.unit, varKg.pack_size, varKg.rules], ["kg", null, []], "B1: variant «Ca. 10 kg» + name «pris pr kg» → kg");
        // g is not kept on «pr 100 g»: that is a price per 100 g, not per gram.
        const g100 = shop("Spekepølse 300 g, pris pr 100 g", [["Default Title", "39.00"]]);
        assertEq([g100.unit, g100.pack_size], [null, null], "B1: «pr 100 g» still sets no «/g»");

        // WooCommerce: the unit comes from the name only; same rule.
        const woo = st.parseWooStoreProducts(JSON.stringify([
          { name: "Storfe kjøttdeig pr kg", permalink: "https://hommelstad.no/p/a", prices: { price: "18900", currency_code: "NOK", currency_minor_unit: 2 } },
          { name: "Spekepølse, kr pr 100 g", permalink: "https://hommelstad.no/p/b", prices: { price: "3900", currency_code: "NOK", currency_minor_unit: 2 } },
          { name: "Honning 250 g", permalink: "https://hommelstad.no/p/c", prices: { price: "12000", currency_code: "NOK", currency_minor_unit: 2 } },
          { name: "Halvt lam ca 10 kg, pris pr kg", permalink: "https://hommelstad.no/p/d", prices: { price: "15900", currency_code: "NOK", currency_minor_unit: 2 } },
          { name: "Saft pr liter 0,5 l", permalink: "https://hommelstad.no/p/e", prices: { price: "6000", currency_code: "NOK", currency_minor_unit: 2 } },
        ]), "https://hommelstad.no", hosts);
        assertEq(woo.map((c) => [c.name, c.unit, c.pack_size, c.rules]), [
          ["Storfe kjøttdeig pr kg", "kg", null, []],
          ["Spekepølse, kr pr 100 g", null, null, ["unit_unstated_dropped"]],
          ["Honning 250 g", null, null, []],
          ["Halvt lam ca 10 kg, pris pr kg", "kg", null, []],
          ["Saft pr liter 0,5 l", "l", null, []],
        ], "woo: «pr kg» → kg; «pr 100 g» → no unit (was «g»); a bare weight in the name sets no unit (as before); B1: «ca 10 kg, pris pr kg» → kg, «pr liter 0,5 l» → l");

        // JSON-LD: referenceQuantity.value is how much the price buys.
        const ld = (spec: unknown, name = "Vare") => st.parseJsonLdProducts(
          `<script type="application/ld+json">${JSON.stringify({ "@type": "Product", name, offers: { "@type": "Offer", price: "89", priceCurrency: "NOK", priceSpecification: spec } })}</script>`,
          "https://hommelstad.no/p", hosts,
        )[0]!;
        const ldCases: Array<[unknown, unknown[]]> = [
          [{ "@type": "UnitPriceSpecification", referenceQuantity: { unitCode: "KGM" } }, ["kg", null, []]],
          [{ "@type": "UnitPriceSpecification", referenceQuantity: { value: 1, unitCode: "KGM" } }, ["kg", null, []]],
          [{ "@type": "UnitPriceSpecification", referenceQuantity: { value: "1", unitCode: "LTR" } }, ["l", null, []]],
          [{ "@type": "UnitPriceSpecification", referenceQuantity: { value: 100, unitCode: "GRM" } }, ["pakke", "100 g", ["unit_pack_weight"]]],
          [{ "@type": "UnitPriceSpecification", referenceQuantity: { value: 0.5, unitCode: "KGM" } }, ["pakke", "0.5 kg", ["unit_pack_weight"]]],
          [{ "@type": "UnitPriceSpecification", referenceQuantity: { value: 6, unitCode: "H87" } }, ["stk", null, []]],
          [{ "@type": "UnitPriceSpecification", referenceQuantity: { unitText: "500 g" } }, ["pakke", "500 g", ["unit_pack_weight"]]],
          [{ "@type": "UnitPriceSpecification", referenceQuantity: { unitText: "kg" } }, ["kg", null, []]],
          [{ "@type": "UnitPriceSpecification", unitText: "pr 100 g" }, [null, null, ["unit_unstated_dropped"]]],
        ];
        for (const [spec, want] of ldCases) {
          const c = ld(spec);
          assertEq([c.unit, c.pack_size, c.rules], want, `jsonld: ${JSON.stringify(spec)} → ${JSON.stringify(want)}`);
        }
        // B1: no offer unit → the name; «pris pr kg» keeps kg next to «ca 10 kg».
        const ldName = ld(undefined, "Halvt lam ca 10 kg, pris pr kg");
        assertEq([ldName.unit, ldName.pack_size, ldName.rules], ["kg", null, []], "jsonld B1: name «ca 10 kg, pris pr kg» → kg");
        assertEq(oi.formatPrice(ld(ldCases[3]![0]).price_nok, ld(ldCases[3]![0]).unit, false, false), "kr 89/pakke", "jsonld: «per 100 g» → «kr 89/pakke», not «/g»");
      }
    } finally {
      dry.__setDryRunDepsForTesting(null);
      robots.__clearRobotsCacheForTesting();
      if (prevAdminKey === undefined) delete process.env.ADMIN_KEY;
      else process.env.ADMIN_KEY = prevAdminKey;
      if (prevAnalyticsKey === undefined) delete process.env.ANALYTICS_ADMIN_KEY;
      else process.env.ANALYTICS_ADMIN_KEY = prevAnalyticsKey;
      if (prevFlag === undefined) delete process.env.PRODUCT_IMPORT_DRYRUN_ENABLED;
      else process.env.PRODUCT_IMPORT_DRYRUN_ENABLED = prevFlag;
      restoreDb();
    }

    return { passed, failed, failures };
  })();
}

if (require.main === module) {
  runProductImportTests({ log: true }).then((r) => {
    console.log(`\n${r.passed} passed, ${r.failed} failed`);
    if (r.failed > 0) process.exit(1);
  });
}
