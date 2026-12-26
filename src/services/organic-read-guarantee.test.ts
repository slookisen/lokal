/**
 * organic-read-guarantee.test.ts — Daniel 2026-12-22: no producer is shown
 * with «økologisk» that is not verified. Every public read of a producer
 * without a valid Debio status loses the organic claim in free text and
 * product names, with no flag, whoever wrote the text. Stored data is never
 * changed. In-memory DB on the production schema.
 *
 * Standalone: npx tsx src/services/organic-read-guarantee.test.ts
 */

import Database from "better-sqlite3";
import { containsOrganicClaim, dropOrganicSentences, publicOrganicProducts, publicProductName } from "./organic-claims";
import { runExperienceOrganicPublicTests } from "./experience-organic-public.test";

export interface TestSummary { passed: number; failed: number; failures: string[] }

const U = "okoles-uten";
const V = "okoles-med";
const ABOUT = "Vi er en økologisk gård. Gården ligger i Hurdal.";
const DESC = "Økologisk eggprodusent i Hyen.";

export async function runOrganicReadGuaranteeTests(opts: { log?: boolean } = {}): Promise<TestSummary> {
  let passed = 0;
  let failed = 0;
  const failures: string[] = [];
  const eq = (actual: unknown, expected: unknown, label: string) => {
    if (JSON.stringify(actual) === JSON.stringify(expected)) { passed++; return; }
    failed++;
    failures.push(`✗ ${label}\n    expected: ${JSON.stringify(expected)}\n    actual:   ${JSON.stringify(actual)}`);
    if (opts.log) console.info(failures[failures.length - 1]);
  };

  // ── pure rules ──
  eq(dropOrganicSentences("Vi selger bl.a. økologiske egg. Vi har gårdsbutikk."), "Vi har gårdsbutikk.", "abbreviation does not split a sentence");
  eq(dropOrganicSentences("Vi har f.eks. Økologiske egg. Kom innom."), "Kom innom.", "abbreviation before a capital");
  eq(dropOrganicSentences("Tilknyttet Hurdal Økolandsby. Økologisk mat."), "Tilknyttet Hurdal Økolandsby.", "proper name kept");
  const landsby = "Bergen Økologiske Landsby held til i Osterøy.";
  eq(dropOrganicSentences(landsby, ["Bergen Økologiske Landsby — Bruvik"]), landsby, "the producer's own name is kept");
  eq(dropOrganicSentences("Bergen Økologiske Landsby selger økologiske egg.", ["Bergen Økologiske Landsby — Bruvik"]), "", "a claim next to the own name is dropped");
  eq(dropOrganicSentences("Økogården selger egg.", ["Økogården"]), "", "a one-word name exempts nothing");
  eq(publicProductName("Økologiske egg"), "Egg", "product name");
  eq(publicProductName("Økologisk"), "Produkt", "name that was only the claim");
  eq(["Kjøtt fra økologisk gård", "Jordbær – ikke økologisk", "Honning (ikke sertifisert økologisk)", "Ikke-økologiske egg",
    "Økologisk 5 kg", "Egg (6 stk) økologisk", "Poteter, økologiske"].map((n) => publicProductName(n)),
    ["Kjøtt", "Jordbær", "Honning", "Egg", "Produkt", "Egg (6 stk)", "Poteter"], "no broken or inverted names");
  eq(["Ikke pasteurisert økologisk eplemost", "Ikke-homogenisert økologisk melk", "Non-alcoholic organic cider",
    "Uten sprøytemidler og økologisk dyrket poteter", "Brød uten gluten med økologisk mel", "Saft uten tilsatt sukker av økologiske bær",
    "Honning, ikke sertifisert økologisk"].map((n) => publicProductName(n)),
    ["Ikke pasteurisert eplemost", "Ikke-homogenisert melk", "Non-alcoholic cider", "Uten sprøytemidler og dyrket poteter",
      "Brød uten gluten med mel", "Saft uten tilsatt sukker av bær", "Honning"], "another negation stays; only the organic word goes");
  eq(dropOrganicSentences("Vi har økologiske egg. hjertelig velkommen."), "hjertelig velkommen.", "a lower-case start is still a new sentence");
  const stored = [{ name: "Egg" }, { name: "Økologiske egg", organic: true }, { name: "Økologisk mel", note: "Økologisk dyrket. Males her." }, "Debio-sertifisert"];
  const frozen = JSON.stringify(stored);
  eq(publicOrganicProducts(stored as any[]), [{ name: "Egg" }, { name: "Mel", note: "Males her." }], "products");
  eq(JSON.stringify(stored), frozen, "stored list not mutated");

  // The quick no in containsOrganicClaim must not lose a word any rule finds.
  eq(["økologi", "Halvøko", "landbruksøkologisk", "okologisk", "OEKOLOGISK", "Ø-merket", "ømerket", "ØKO-EGG", "localorganic", "organisk", "Ekologisk",
    "bio-dynamisk", "Biodynamic", "DEMETER", "Debio-godkjent", "100%Økologisk"].filter((w) => !containsOrganicClaim(`Egg, ${w} og mel`)), [], "every claim word is still found");
  eq(["økonomi", "Vi har egg og honning.", "økosystem", "biologi"].filter((w) => containsOrganicClaim(w)), [], "no new hits");

  // ── public reads ──
  const initMod = require("../database/init") as typeof import("../database/init");
  const prevDb = initMod.__peekDbForTesting();
  const ENV = ["RFB_DEBIO_REGISTER_SYNC", "RFB_ORGANIC_CLAIM_GATE", "RFB_ORGANIC_OWNER_GATE", "PROFILE_TRANSLATIONS_SERVE_ENABLED", "ADMIN_KEY"];
  const prevEnv = ENV.map((k) => process.env[k]);
  const prevLog = console.log;
  if (!opts.log) console.log = () => { /* quiet */ };
  const db = new Database(":memory:");
  db.pragma("foreign_keys = OFF");
  try {
    initMod.__setDbForTesting(db as any);
    initMod.__initSchemaForTesting(db as any);
    for (const k of ENV) delete process.env[k];
    process.env.PROFILE_TRANSLATIONS_SERVE_ENABLED = "true";
    for (const [id, verified] of [[U, 0], [V, 1]] as const) {
      db.prepare(
        `INSERT INTO agents (id, name, description, provider, contact_email, url, role, api_key, city, categories, tags,
           trust_score, is_active, is_verified, origin, vertical_id, catalog_hidden, debio_verified)
         VALUES (?, ?, ?, 'test', 'a@example.no', 'https://example.no', 'producer', ?, 'Hurdal', '["eggs"]', '[]', 0.7, 1, 1, 'discovery', 'rfb', 0, ?)`,
      ).run(id, `${id} Testgard`, DESC, `key-${id}`, verified);
      db.prepare(
        "INSERT INTO agent_knowledge (agent_id, about, products, seasonality, curated_fields) VALUES (?, ?, ?, ?, '{}')",
      ).run(id, ABOUT, JSON.stringify([{ name: "Økologiske egg", category: "eggs" }]),
        JSON.stringify([{ product: "Økologiske egg", months: [6], note: "Økologisk fôr." }]));
      db.prepare(
        `INSERT INTO profile_translations (platform, entity_type, entity_id, field, lang, source_hash, source_text, translated_text, status)
         VALUES ('rfb', 'agent', ?, 'about', 'en', 'h', 'x', 'We are an organic farm. It is in Hurdal.', 'published')`,
      ).run(id);
    }
    const { marketplaceRegistry } = require("./marketplace-registry") as typeof import("./marketplace-registry");
    const { knowledgeService, publicOwnerAboutText } = require("./knowledge-service") as typeof import("./knowledge-service");
    const { getPublishedProfileTranslations, getPublishedProfileTranslationsBulk } = require("./profile-translations") as typeof import("./profile-translations");

    const info = (id: string) => knowledgeService.getAgentInfo(id)!.knowledge;
    eq([info(U).about, info(U).description], ["Gården ligger i Hurdal.", ""], "getAgentInfo: unverified free text");
    eq(info(U).products.map((p) => p.name), ["Egg"], "getAgentInfo: product name");
    eq(info(U).seasonality, [{ product: "Egg", months: [6], note: "" }], "getAgentInfo: season row");
    eq([info(V).about, info(V).description, info(V).products[0]!.name], [ABOUT, DESC, "Økologiske egg"], "getAgentInfo: verified unchanged");
    eq(knowledgeService.getAgentInfo(U, { ownerView: true })!.knowledge.about, ABOUT, "owner editor sees the stored text");
    eq([marketplaceRegistry.getAgent(U)!.description, marketplaceRegistry.getAgent(V)!.description], ["", DESC], "registry description");
    eq([publicOwnerAboutText(U, ABOUT), publicOwnerAboutText(V, ABOUT)], ["Gården ligger i Hurdal.", ABOUT], "direct about readers, scraped text");
    eq(getPublishedProfileTranslations(db as any, "rfb", "agent", U, "en").about, "It is in Hurdal.", "translation");
    eq(getPublishedProfileTranslationsBulk(db as any, "rfb", "agent", [U, V], "en").get(U)!.about, "It is in Hurdal.", "translation bulk");
    eq(getPublishedProfileTranslations(db as any, "rfb", "agent", V, "en").about, "We are an organic farm. It is in Hurdal.", "translation, verified");
    eq((db.prepare("SELECT about FROM agent_knowledge WHERE agent_id = ?").get(U) as any).about, ABOUT, "stored about unchanged");

    // ── catalog, cart and orders (review of lokal#1864) ──
    const mcp = require("../routes/mcp") as typeof import("../routes/mcp");
    const cart = require("./cart-service") as typeof import("./cart-service");
    const { withPublicNameKeys, withheldTextBlocksWrite } = require("./organic-public") as typeof import("./organic-public");
    const addProduct = (id: string, agent: string, name: string) => db.prepare(
      `INSERT INTO products (id, agent_id, name, name_norm, price_nok, availability, availability_source, availability_updated_at)
       VALUES (?, ?, ?, ?, 50, 'in_stock', 'producer_dashboard', datetime('now'))`,
    ).run(id, agent, name, name.toLowerCase());
    // The organic row first: without the two passes it would take «egg».
    addProduct("p-oko-egg", U, "Økologiske egg");
    addProduct("p-egg", U, "Egg");
    addProduct("p-honning", U, "Økologisk honning");
    const ids = mcp.getCatalogProductIdMap(U, db);
    eq([ids.get("egg"), ids.get("honning"), ids.get("økologiske egg")], ["p-egg", "p-honning", "p-oko-egg"], "catalog ids: exact name wins, alias only where free");
    eq(mcp.getCatalogAvailabilityMap(U, db).get("honning")?.availability, "in_stock", "availability answers to the public name");
    db.prepare("UPDATE products SET availability = 'out_of_stock' WHERE id = 'p-egg'").run();
    eq(mcp.getCatalogProductIdMap(U, db).get("egg"), undefined, "no alias over a stored row, even one left out of the map");
    db.prepare("UPDATE products SET availability = 'in_stock' WHERE id = 'p-egg'").run();
    const norm = (n: string) => n.toLowerCase();
    eq(withPublicNameKeys(V, new Map([["økologisk honning", 1]]), norm, db).has("honning"), false, "verified: no alias");

    db.prepare("UPDATE agent_knowledge SET verification_status = 'verified'").run();
    const c = cart.createCart({});
    eq(cart.addCartItem(c.cart_id, "p-honning", 1).success, true, "cart setup");

    eq(/[Øø]kologisk/.test(JSON.stringify(cart.viewCart(c.cart_id))), false, "cart view");
    const sent = JSON.stringify(cart.submitCart(c.cart_id));
    eq([sent.includes("Honning"), /[Øø]kologisk/.test(sent)], [true, false], "first submit: handoff lines and message");
    db.prepare("INSERT INTO orders (id, agent_id, buyer_ref, confirm_token) VALUES ('o1', ?, 'ref1', 'tok1')").run(U);
    db.prepare("INSERT INTO order_items (id, order_id, product_id, name_snapshot, qty) VALUES ('oi1', 'o1', 'p-honning', 'Økologisk honning', 1)").run();
    const view = cart.getOrder("o1", "ref1");
    eq(view.success && view.items[0]!.name_snapshot, "Honning", "getOrder");
    eq(cart.getOrderByConfirmToken("tok1")!.items[0]!.name_snapshot, "Honning", "order by confirm token");
    eq((db.prepare("SELECT name_snapshot FROM order_items WHERE id = 'oi1'").get() as any).name_snapshot, "Økologisk honning", "stored snapshot unchanged");

    // ── admin writes over withheld text ──
    eq([withheldTextBlocksWrite(db, U, "about", "Ny tekst."), withheldTextBlocksWrite(db, U, "about", ABOUT),
      withheldTextBlocksWrite(db, V, "about", "Ny tekst."), withheldTextBlocksWrite(db, U, "description", "Ny tekst.")],
      [true, false, false, true], "admin write over withheld text is refused");

    // ── over the routes ──
    process.env.ADMIN_KEY = "okoles-admin";
    const SKILL = { id: "s1", name: "Økologisk gårdsutsalg", description: "Gårdsutsalg med økologiske egg. Åpent lørdag.", tags: ["egg"] };
    db.prepare("UPDATE agents SET skills = ?, lat = 60.4, lng = 11.05").run(JSON.stringify([SKILL]));
    (marketplaceRegistry as any).invalidateCache();
    const call = (router: any, method: string, url: string, body?: unknown, headers: Record<string, string> = {}) => new Promise<{ status: number; text: string }>((resolve) => {
      const query = Object.fromEntries(new URL(url, "http://x").searchParams);
      const req: any = { method, url, originalUrl: url, query, headers, body, ip: "127.0.0.1", socket: {}, protocol: "https", hostname: "rettfrabonden.com",
        get(h: string) { return headers[h.toLowerCase()]; }, header(h: string) { return headers[h.toLowerCase()]; } };
      const done = (status: number, x: unknown) => resolve({ status, text: typeof x === "string" ? x : JSON.stringify(x) ?? "" });
      const res: any = { statusCode: 200, headersSent: false, locals: {}, status(c: number) { this.statusCode = c; return this; }, setHeader() { return this; }, set() { return this; },
        header() { return this; }, type() { return this; }, on() { return this; }, once() { return this; },
        json(x: unknown) { done(this.statusCode, x); return this; }, send(x: unknown) { done(this.statusCode, x); return this; }, end(x: unknown) { done(this.statusCode, x); return this; } };
      router.handle(req, res, (e?: unknown) => done(e ? 500 : 0, String(e ?? "")));
    });
    const market = (require("../routes/marketplace") as any).default;
    const catalog = (require("../routes/marketplace-catalog") as any).catalogRouter;
    const ORG = /økologisk/i;
    const u = marketplaceRegistry.getAgent(U)!.skills[0] as any;
    eq([u.name, u.description, u.id], ["Gårdsutsalg", "Åpent lørdag.", "s1"], "skill name and description, unverified");
    eq(marketplaceRegistry.getAgent(V)!.skills[0], SKILL, "skill, verified unchanged");
    eq(ORG.test(JSON.stringify(marketplaceRegistry.getAgentCard(U))), false, "agent card");
    const only = async (router: any, url: string, id: string, label: string) => {
      const r = await call(router, "GET", url);
      const find = (x: any): any[] => Array.isArray(x) ? x.flatMap(find) : x && typeof x === "object"
        ? ([x.id, x.agent_id, x.agentId, x.producer_id, x.producer?.id].includes(id) ? [x] : Object.values(x).flatMap(find)) : [];
      const hits = r.status === 200 ? find(JSON.parse(r.text)) : [];
      return { found: hits.length > 0, organic: ORG.test(JSON.stringify(hits)), status: r.status, label };
    };
    for (const [router, url, label] of [
      [market, "/agents?limit=50", "/agents"],
      [market, `/agents/%/info`, "/agents/:id/info"],
      [market, `/agents/%/card`, "/agents/:id/card"],
      [catalog, "/feed?limit=50", "catalog feed"],
      [catalog, `/agents/%/products`, "catalog agent products"],
    ] as Array<[any, string, string]>) {
      const at = (id: string) => url.replace("%", id);
      const r = await call(router, "GET", at(U));
      const own = url.includes("%") ? { found: r.status === 200 && r.text.length > 20, organic: ORG.test(r.text) } : await only(router, url, U, label);
      eq([own.found, own.organic], [true, false], `${label}: unverified`);
      const rv = await call(router, "GET", at(V));
      if (url.includes("/info") || url.includes("/card") || url.includes("/agents?")) eq(ORG.test(rv.text), true, `${label}: verified still shows it`);
    }

    // The feed row carries the product's id and title next to each other.
    const feed = JSON.parse((await call(catalog, "GET", "/feed?limit=50")).text);
    const rowOf = (x: any): any => Array.isArray(x) ? x.map(rowOf).find(Boolean) : x && typeof x === "object"
      ? (Object.values(x).some((v) => typeof v === "string" && v.includes("p-honning")) && x.title ? x : Object.values(x).map(rowOf).find(Boolean)) : undefined;
    eq(rowOf(feed)?.title, "Honning", "catalog feed: product title");

    const { findOffers } = require("./catalog-offers") as typeof import("./catalog-offers");
    const offers = (q: string) => findOffers({ q, lat: 60.4, lng: 11.05, radiusKm: 30 } as any).then((r) => JSON.stringify(r));
    eq(/p-honning/.test(await offers("honning")), true, "offers: found under the public name");
    eq(ORG.test((await offers("honning")).replace(/"(query|product|term)":"[^"]*"/g, "")), false, "offers: no organic word");
    eq(/p-honning/.test(await offers("økologisk honning")), false, "offers: a withheld word is no match");

    // Admin routes: nothing is written over text the public reads withhold.
    const admin = { "x-admin-key": "okoles-admin" };
    const storedOf = (id: string) => [
      (db.prepare("SELECT description AS v FROM agents WHERE id = ?").get(id) as any).v,
      (db.prepare("SELECT about AS v FROM agent_knowledge WHERE agent_id = ?").get(id) as any).v,
    ];
    const NEW = "Familiegård i Hurdal med egg og honning fra egne høns og bier.";
    eq((await call(market, "PATCH", `/agents/${U}`, { description: NEW }, admin)).status, 409, "PATCH /agents/:id: 409");
    eq((await call(market, "PUT", `/agents/${U}/description`, { description: NEW }, admin)).status, 409, "PUT /agents/:id/description: 409");
    const k = await call(market, "PUT", `/agents/${U}/knowledge`, { about: NEW }, admin);
    eq([k.status, k.text.includes("about_rejected_reason")], [200, true], "PUT /agents/:id/knowledge: about kept, reason given");
    db.prepare("UPDATE agents SET umbrella_type = 'market_network' WHERE id = ?").run(U);
    eq((await call(market, "PATCH", `/admin/agents/${U}/umbrella-meta`, { description: NEW }, admin)).status, 409, "PATCH umbrella-meta: 409");
    eq((await call(market, "PATCH", `/admin/agents/${U}/umbrella-meta`, { umbrella_member_count: 3 }, admin)).status, 200, "umbrella-meta without description still writes");
    db.prepare("UPDATE agents SET umbrella_type = NULL WHERE id = ?").run(U);
    const adminKnowledge = (require("../routes/admin-knowledge") as any).default;
    const ak = (body: unknown) => call(adminKnowledge, "PUT", "/", { agentId: U, agent_id: U, ...(body as object) }, admin);
    eq((await ak({ description: NEW })).status, 409, "PUT /admin/knowledge description: 409");
    const aka = await ak({ about: NEW });
    eq([aka.status, aka.text.includes("stored_organic_text_withheld")], [200, true], "PUT /admin/knowledge about: kept, reason given");
    const bulk = await call(market, "POST", "/admin/bulk-enrich", { agents: [{ agentId: U, data: { about: NEW } }] }, admin);
    eq([bulk.status, bulk.text.includes("stored_organic_text_withheld")], [200, true], "POST /admin/bulk-enrich about: kept, reason given");
    eq(storedOf(U), [DESC, ABOUT], "stored text kept by all of them");
    eq((await call(market, "PATCH", `/agents/${U}`, { city: "Hurdal" }, admin)).status, 200, "PATCH without description still writes");
    eq((await call(market, "PATCH", `/agents/${U}`, { description: NEW }, { "x-api-key": `key-${U}` })).status, 200, "the producer's own key still writes");
    db.prepare("UPDATE agents SET description = ? WHERE id = ?").run(DESC, U);
    eq((await call(market, "PATCH", `/agents/${V}`, { description: NEW }, admin)).status, 200, "PATCH on a verified producer still writes");
    db.prepare("UPDATE agents SET description = ? WHERE id = ?").run(DESC, V);

    // ── same status signal as /info: a register status that is not «okologisk» ──
    db.prepare("INSERT INTO agent_debio_status (agent_id, debio_status, debio_checked_at) VALUES (?, 'annet', datetime('now'))").run(V);
    process.env.RFB_DEBIO_REGISTER_SYNC = "1";
    eq([info(V).description, marketplaceRegistry.getAgent(V)!.description], ["", ""], "registry and /info agree on a lapsed status");
  } catch (err: any) {
    failed++;
    failures.push("unexpected error: " + String(err?.stack || err));
  } finally {
    console.log = prevLog;
    ENV.forEach((k, i) => { if (prevEnv[i] === undefined) delete process.env[k]; else process.env[k] = prevEnv[i]; });
    if (prevDb) initMod.__setDbForTesting(prevDb);
    db.close();
  }
  // The same guarantee on Opplevagent.
  const oa = await runExperienceOrganicPublicTests(opts);
  return { passed: passed + oa.passed, failed: failed + oa.failed, failures: [...failures, ...oa.failures] };
}

if (require.main === module) {
  runOrganicReadGuaranteeTests({ log: true }).then((r) => {
    for (const f of r.failures) console.info(f);
    console.info(`${r.passed} passed, ${r.failed} failed`);
    process.exit(r.failed ? 1 : 0);
  });
}
