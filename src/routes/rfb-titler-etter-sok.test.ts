/**
 * rfb-titler-etter-sok.test.ts — A2A dev-request 2026-12-25-rfb-titler-etter-sok.
 * Page titles in the words people search for: «Lokalmat og gårdsutsalg i …» on
 * place pages (gårdsutsalg only where the page says so), and on half of the
 * producer pages what the page shows. No title promises what the page lacks.
 */
import Database from "better-sqlite3";

export interface TestSummary { passed: number; failed: number; failures: string[] }

export async function runRfbTitlerEtterSokTests(opts: { log?: boolean } = {}): Promise<TestSummary> {
  let passed = 0;
  const failures: string[] = [];
  const same = (actual: unknown, expected: unknown, label: string): void => {
    const ok = JSON.stringify(actual) === JSON.stringify(expected);
    if (ok) passed++; else failures.push(`${label} (expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)})`);
    if (opts.log) console.log(`  ${ok ? "ok" : "✗"} ${label}`);
  };
  const { __setDbForTesting, __initSchemaForTesting, getDb } = require("../database/init") as typeof import("../database/init");
  const prevDb = (() => { try { return getDb(); } catch { return undefined; } })();
  const db = new Database(":memory:");
  const origLog = console.log;
  const prevEnv = { OWNER_FEATURES_ENFORCE: process.env.OWNER_FEATURES_ENFORCE, OWNER_FEATURES_ALLOWED_SUBJECTS: process.env.OWNER_FEATURES_ALLOWED_SUBJECTS };
  const clearCache = (): void => {
    const registry = require("../services/marketplace-registry").marketplaceRegistry;
    registry._agentsCache = null;
    registry._statsCache = null;
  };
  try {
    __setDbForTesting(db as any);
    __initSchemaForTesting(db as any);
    const { loadConfigsAtBoot } = require("../config/vertical-config") as typeof import("../config/vertical-config");
    try { loadConfigsAtBoot(); } catch { /* already loaded */ }
    delete require.cache[require.resolve("./seo")];
    const seo = require("./seo") as typeof import("./seo");
    const { titleFacts, inTitleTest, buildProducerPageTitle, hasStreetAddress } = seo;
    const { saysOwnFarmShop } = require("../services/salgskanal-matcher") as typeof import("../services/salgskanal-matcher");

    // 1. The words, and only what the page shows.
    const none = { hours: false, address: false, products: false, phone: false };
    same(titleFacts({ hours: true, address: true, products: true, phone: true }), "åpningstider, adresse og varer", "1a: three words at most");
    same(titleFacts({ ...none, address: true, phone: true }), "adresse og telefon", "1b: two words");
    same([titleFacts(none), titleFacts({ ...none, address: true })], ["", ""], "1c: fewer than two: no such title");

    same(["Bærheimsveien 1, 4313 Sandnes", "Hafrsfjordveien 1204, 4041 Hafrsfjord", "Haugen 12"].filter((a) => !hasStreetAddress(a)), [], "1d: an address with a house number");
    same(["Stavanger, 4307", "4313 Sandnes", "Reine, Lofoten, 8390", "Postboks 12, 4313 Sandnes", "Sandnes", "", null].filter(hasStreetAddress), [], "1e: a town, a postcode or a PO box is no address to drive to");
    same(["Vi har gårdsbutikk på tunet.", "Bærheim Gårdsutsalg", "Selvbetjent gardsbutikk, åpen hele døgnet", "Ingen parkering ved veien. Gårdsbutikken er åpen fredag."].filter((s) => !saysOwnFarmShop(s)), [], "1f: says it has a farm shop");
    same(["Ingen eget utsalg — selger via nettbutikk og til gårdsbutikker og delikatesseforretninger", "Nå bygger vi en liten gårdsbutikk", "Vi har ikke gårdsutsalg", "Selges hos Strand gårdsbutikk", "Kjøtt fra egen gård", ""].filter(saysOwnFarmShop), [], "1g: no shop, a planned one, or someone else's");

    // 2. The split. A2A scripts/test_title_test_report.py pins the same slugs.
    same(["h-brakstad-eftf-godvik", "baerheim-gardsutsalg", "hommelstad-gard", "tt-meat"].map(inTitleTest), [false, false, false, true], "2: the split is the one the report reads");

    // 3. The producer title.
    const now = new Date("2026-12-25T00:00:00Z");
    same(buildProducerPageTitle("Bærheim Gårdsutsalg", "Sandnes", "no", now, now, "åpningstider og adresse"), "Bærheim Gårdsutsalg i Sandnes: åpningstider og adresse", "3a: name, town and what the page shows");
    same(buildProducerPageTitle("Tverås Gårdsmat — Malm", "Malm", "no", null, now, "adresse og varer"), "Tverås Gårdsmat i Malm: adresse og varer", "3b: the town once");
    same(buildProducerPageTitle("Tverås Gårdsmat", "", "no", null, now, "adresse og varer"), "Tverås Gårdsmat: adresse og varer", "3c: without a town");
    same(buildProducerPageTitle("Tverås Gårdsmat", "Malm", "en", null, now, "adresse og varer"), buildProducerPageTitle("Tverås Gårdsmat", "Malm", "en", null, now), "3d: English is as before");
    same(buildProducerPageTitle("Tverås Gårdsmat", "Malm", "no", null, now), "Tverås Gårdsmat — Lokal matprodusent i Malm", "3e: without facts as before");

    same(["Bakeriet i Lom", "REKO-ringen Lom"].map((n) => buildProducerPageTitle(n, "Lom", "no", null, now, "adresse og varer")), ["Bakeriet i Lom: adresse og varer", "REKO-ringen Lom: adresse og varer"], "3f: a name that ends with the town says it once");
    same(buildProducerPageTitle("Slalom", "Lom", "no", null, now, "adresse og varer"), "Slalom i Lom: adresse og varer", "3g: … as a word of its own");

    // 4. The rendered pages.
    const seed = (id: string, name: string, city: string, k: { address?: string; hours?: string; products?: string } = {}, shop = false, description = "Lokal produsent."): void => {
      db.prepare(`INSERT INTO agents (id, name, description, provider, contact_email, url, role, api_key, categories, tags, skills, capabilities, languages, city, lat, lng, trust_score, is_active, is_verified, created_at, last_seen_at)
        VALUES (?, ?, ?, ?, ?, ?, 'producer', ?, '["meat"]', '[]', '[]', '{}', '["no"]', ?, 58.85, 5.73, 0.5, 1, 0, datetime('now'), datetime('now'))`)
        .run(id, name, description, name, `${id}@example.no`, `https://${id}.example.no`, `key-${id}`, city);
      db.prepare("INSERT INTO agent_knowledge (agent_id, address, opening_hours, products, updated_at, created_at) VALUES (?, ?, ?, ?, datetime('now'), datetime('now'))")
        .run(id, k.address ?? null, k.hours ?? null, k.products ?? null);
      if (shop) db.prepare("INSERT INTO agent_salgskanal (agent_id, category_slug, source) VALUES (?, 'gardsbutikk', 'auto')").run(id);
    };
    const hours = JSON.stringify([{ day: "fre", open: "10:00", close: "17:00" }]);
    const products = JSON.stringify(["Lammelår", "Pinnekjøtt", "Poteter"].map((name) => ({ name, source: "website" })));
    // Named so that the first of each pair is in the test half and the second is not.
    const names = Array.from({ length: 40 }, (_, i) => `Prøvegard ${i + 1}`);
    const { slugify } = require("../utils/slug") as typeof import("../utils/slug");
    const inHalf = names.filter((n) => inTitleTest(slugify(n)));
    const outside = names.filter((n) => !inTitleTest(slugify(n)));
    const ownShop = "Vi har gårdsbutikk på tunet, med egne poteter og lammekjøtt.";
    seed("full", inHalf[0], "Sandnes", { address: "Bærheimsveien 1, 4313 Sandnes", hours, products }, true, ownShop);
    seed("thin", inHalf[1], "Sandnes", { address: "Bærheimsveien 2, 4313 Sandnes" });
    seed("other", outside[0], "Sandnes", { address: "Bærheimsveien 3, 4313 Sandnes", hours, products });
    seed("alone", outside[1], "Kvitsøy");
    seed("tagged", outside[2], "Hernes", {}, true);
    seed("denies", outside[3], "Hernes", {}, true, "Ingen eget utsalg, men varene selges via nettbutikk og til gårdsbutikker i fylket.");
    seed("town", inHalf[2], "Sandnes", { address: "Sandnes, 4313", hours });
    seed("two", inHalf[3], "Sandnes", { address: "Bærheimsveien 4, 4313 Sandnes", products: JSON.stringify([{ name: "Lammelår", source: "website" }, { name: "Pinnekjøtt", source: "website" }]) });
    seed("free", inHalf[4], "Sandnes", { address: "Bærheimsveien 5, 4313 Sandnes", hours: "Etter avtale på telefon" });
    seed("hidden", inHalf[5], "Sandnes", { address: "Bærheimsveien 6, 4313 Sandnes", hours });
    process.env.OWNER_FEATURES_ENFORCE = "1";
    process.env.OWNER_FEATURES_ALLOWED_SUBJECTS = "rfb:hidden";
    db.prepare("INSERT INTO owner_feature_settings (vertical, subject_id, key, value_json, set_by, admin_locked, set_at) VALUES ('rfb', 'hidden', 'contact.address', '\"place\"', 'owner', 0, datetime('now'))").run();
    clearCache();

    const router = seo.default as any;
    const get = (routePath: string, params: Record<string, string>, lang = "no"): { title: string; body: string } => {
      const layer = router.stack.find((l: any) => l.route?.path === routePath && l.route.methods?.get);
      const path = routePath.replace(/:(\w+)/g, (_m, p) => params[p]);
      let body = "";
      const res: any = { status: () => res, send: (b: unknown) => { body = String(b); return res; }, redirect: () => res, setHeader: () => res, set: () => res, locals: {} };
      const req: any = { params, query: {}, headers: {}, path, originalUrl: path, url: path, method: "GET", get: () => undefined, header: () => undefined, lang, cookies: {}, protocol: "https", hostname: "rettfrabonden.com", ip: "127.0.0.1" };
      console.log = () => {};
      try { layer.route.stack[layer.route.stack.length - 1].handle(req, res, () => {}); } finally { console.log = origLog; }
      return { title: /<title>([^<]*)<\/title>/.exec(body)?.[1] ?? "", body };
    };
    same(get("/:city", { city: "sandnes" }).title, "Lokalmat og gårdsutsalg i Sandnes — 7 produsenter", "4a: a town with a farm shop");
    same(get("/:city", { city: "sandnes" }).body.includes(ownShop), true, "4a2: … and the page says so");
    same(get("/:city", { city: "hernes" }).title, "Lokalmat i Hernes", "4a3: in the category by a tag nobody sees, or by «ingen eget utsalg»: no farm shop. Two producers: no count");
    same(get("/:city", { city: "kvitsoy" }).title, "Lokalmat i Kvitsøy", "4b: one producer without a shop: no farm shop and no count");
    const full = get("/produsent/:slug", { slug: slugify(inHalf[0]) });
    same(full.title, `${inHalf[0]} i Sandnes: åpningstider, adresse og varer`, "4c: a page in the test says what it shows");
    same(["10:00", "Bærheimsveien 1", "Lammelår"].filter((s) => !full.body.includes(s)), [], "4d: … and the page shows it");
    same(get("/produsent/:slug", { slug: slugify(inHalf[1]) }).title.startsWith(`${inHalf[1]} — Lokal matprodusent i Sandnes`), true, "4e: an address alone gives the title as before");
    same(get("/produsent/:slug", { slug: slugify(outside[0]) }).title.startsWith(`${outside[0]} — Lokal matprodusent i Sandnes`), true, "4f: the other half has the title as before");
    same(get("/kategori/:slug", { slug: "gardsbutikk" }).title, "Gårdsutsalg og gårdsbutikker i Norge — 3 produsenter", "4g: the farm shop page has both words");
    const asBefore = (n: number): boolean => get("/produsent/:slug", { slug: slugify(inHalf[n]) }).title.startsWith(`${inHalf[n]} — Lokal matprodusent i Sandnes`);
    same([2, 3].map(asBefore), [true, true], "4h: a town and postcode is no address, and two products are no «varer»");
    same(get("/produsent/:slug", { slug: slugify(inHalf[4]) }).title, `${inHalf[4]} i Sandnes: åpningstider og adresse`, "4i: opening hours in words count");
    same([asBefore(5), get("/produsent/:slug", { slug: slugify(inHalf[5]) }).body.includes("Bærheimsveien 6")], [true, false], "4j: an address the owner has hidden is neither on the page nor in the title");
    same(["en", "sv"].flatMap((l) => [get("/:city", { city: "sandnes" }, l).title, get("/kategori/:slug", { slug: "gardsbutikk" }, l).title]).filter((x) => !x || /Lokalmat og|Gårdsutsalg og/.test(x)), [], "4k: English and Swedish titles are as before");
  } catch (err) {
    failures.push(`unexpected error: ${err instanceof Error ? err.stack || err.message : String(err)}`);
  } finally {
    console.log = origLog;
    for (const [key, value] of Object.entries(prevEnv)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    if (prevDb) __setDbForTesting(prevDb);
    try { clearCache(); delete require.cache[require.resolve("./seo")]; } catch { /* ignore */ }
    db.close();
  }
  return { passed, failed: failures.length, failures };
}

if (require.main === module) {
  runRfbTitlerEtterSokTests({ log: true }).then((r) => {
    console.log(`\nrfb-titler-etter-sok: ${r.passed} passed, ${r.failed} failed`);
    for (const f of r.failures) console.log(`  FAIL ${f}`);
    process.exit(r.failed > 0 ? 1 : 0);
  });
}
