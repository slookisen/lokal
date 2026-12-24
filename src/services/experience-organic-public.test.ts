/**
 * experience-organic-public.test.ts — Opplevagent shows no «økologisk» for a
 * provider without a valid Debio status (A2A dev-request 2026-10-28-rfb-
 * okologisk-merking-…, S6): store reads, search, translations, the trip
 * corridor and the experience page's address. In-memory databases on the
 * production schemas. Run by organic-read-guarantee.test.ts, or standalone:
 *   npx tsx src/services/experience-organic-public.test.ts
 */

import Database from "better-sqlite3";

export interface TestSummary { passed: number; failed: number; failures: string[] }

const ORG = /[øo]kologisk|organic/i;
const U = "aaaaaaaa-0000-4000-8000-000000000001"; // no status
const V = "bbbbbbbb-0000-4000-8000-000000000002"; // Debio status on Rett fra Bonden, same org number
const L = "cccccccc-0000-4000-8000-000000000003"; // org number of a producer without a status
const DESC = "Holtens lager økologisk øl. Gården ligger i Stavern.";

export async function runExperienceOrganicPublicTests(opts: { log?: boolean } = {}): Promise<TestSummary> {
  let passed = 0;
  let failed = 0;
  const failures: string[] = [];
  const eq = (actual: unknown, expected: unknown, label: string) => {
    if (JSON.stringify(actual) === JSON.stringify(expected)) { passed++; return; }
    failed++;
    failures.push(`✗ opplevagent organic: ${label}\n    expected: ${JSON.stringify(expected)}\n    actual:   ${JSON.stringify(actual)}`);
  };

  const initMod = require("../database/init") as typeof import("../database/init");
  const prevMain = initMod.__peekDbForTesting();
  const ENV = ["EXPERIENCES_DB_PATH", "RFB_DEBIO_REGISTER_SYNC", "PROFILE_TRANSLATIONS_SERVE_ENABLED", "OPPLEVAGENT_LANG_SWITCHER_ENABLED"];
  const prevEnv = ENV.map((k) => process.env[k]);
  for (const k of ENV) delete process.env[k];
  process.env.EXPERIENCES_DB_PATH = ":memory:";
  const paths = ["../database/db-factory", "./experience-store", "../routes/experiences-seo"].map((p) => require.resolve(p));
  const restoreModules = (require("../../tests/module-cache") as typeof import("../../tests/module-cache")).swapOutModules(paths);
  const main = new Database(":memory:");
  main.pragma("foreign_keys = OFF");
  const prevLog = console.log;
  if (!opts.log) console.log = () => { /* quiet */ };
  try {
    initMod.__setDbForTesting(main as any);
    initMod.__initSchemaForTesting(main as any);
    for (const [id, org, verified] of [["rfb-v", "911111111", 1], ["rfb-l", "922222222", 0]] as const) {
      main.prepare(
        `INSERT INTO agents (id, name, description, provider, contact_email, url, role, api_key, org_nr, debio_verified)
         VALUES (?, ?, '', 'test', 'a@example.no', 'https://example.no', 'producer', ?, ?, ?)`,
      ).run(id, id, `key-${id}`, org, verified);
    }
    const factory = require("../database/db-factory") as typeof import("../database/db-factory");
    factory.__resetDbFactoryForTesting();
    const db = factory.getDb("experiences");
    const store = require("./experience-store") as typeof import("./experience-store");
    const pub = require("./experience-organic-public") as typeof import("./experience-organic-public");

    const slugOf = (id: string) => `okologisk-most-og-ol-fra-holtens--${id.slice(0, 8)}`;
    for (const [id, org] of [[U, "933333333"], [V, "911111111"], [L, "922222222"]] as const) {
      db.prepare(
        `INSERT INTO experience_providers (id, navn, org_nr, slug, brreg_active, brreg_verified, producer_type, about_text, visit_text, opening_hours_text, products, catalog_hidden)
         VALUES (?, 'Holtens Gård', ?, ?, 1, 1, 'bryggeri', ?, 'Økologisk smaking. Ring først.', 'Lørdag 10-14', '["Ekte økologisk most","Pils"]', 0)`,
      ).run(id, org, `holtens-gard--${id.slice(0, 8)}`, DESC);
      db.prepare(
        `INSERT INTO experiences (id, provider_id, title, title_no, slug, description, category, activity_tags, verification_status, confidence, kommune, fylke, loc_lat, loc_lon, geo_precision)
         VALUES (?, ?, 'Organic juice from Holtens', 'Økologisk most og øl fra Holtens', ?, ?, 'mat_drikke', '["smaking","økologisk"]', 'verified', 'high', 'Larvik', 'Vestfold', 59.0, 10.0, 'address')`,
      ).run(`e-${id}`, id, slugOf(id), DESC);
      for (const [type, entity, field, text] of [
        ["experience", `e-${id}`, "title", "Organic juice from Holtens"],
        ["experience", `e-${id}`, "description", "They make organic beer. The farm is in Stavern."],
        ["provider", id, "about_text", "Organic farm."],
      ] as const) {
        db.prepare(
          `INSERT INTO profile_translations (platform, entity_type, entity_id, field, lang, source_hash, source_text, translated_text, status)
           VALUES ('opplevagent', ?, ?, ?, 'en', 'h', 'x', ?, 'published')`,
        ).run(type, entity, field, text);
      }
    }
    const snapshot = () => JSON.stringify([db.prepare("SELECT * FROM experiences ORDER BY id").all(), db.prepare("SELECT * FROM experience_providers ORDER BY id").all()]);
    const before = snapshot();
    const free = (id: string) => `most-og-ol-fra-holtens--${id.slice(0, 8)}`;

    // ── slug rule ──
    eq(pub.organicFreeSlug("okologisk-most--x1"), "most--x1", "slug: organic word out");
    eq(pub.organicFreeSlug("kjott-og-organic--x1"), "kjott--x1", "slug: connector at the end goes too");
    eq(pub.organicFreeSlug("okologisk--x1"), "opplevelse--x1", "slug: never empty");
    eq(pub.organicFreeSlug("besok-bergen-okologiske-landsby--x1", ["Bergen Økologiske Landsby"]), "besok-bergen-okologiske-landsby--x1", "slug: the provider's own name is kept");
    eq(pub.organicFreeSlug("okonomi-og-kultur--x1"), "okonomi-og-kultur--x1", "slug: another word is untouched");

    eq(["debio-godkjent-syltetoy--x1", "ost-og-okologisk-og-brod--x1"].map((x) => pub.organicFreeSlug(x)), ["syltetoy--x1", "ost-og-brod--x1"], "slug: label word and double «og»");

    // ── titles ──
    const title = (t: string) => pub.publicExperienceRow({ provider_id: U, title: t }, db).title;
    eq(["Ost og honning fra Debio-sertifiserte Skarsmoen Gård", "Egg (økologiske), grønnsaker", "Økologisk ost fra Skarsmoen Gård", "Økologisk", "Økologisk mat hos Holtens Gård",
      "Musserende drikke av norsk frukt og bær og økologisk håndverksøl fra Holtens", "Øko-egg og most", "Debio godkjent gårdsbesøk", "Økologisk mangfold i fjæra", "Mellom Fange Gård – økologiske gårdsprodukter", "Gårdsbesøk, Ø-merket"].map(title),
      ["Ost og honning fra Skarsmoen Gård", "Egg, grønnsaker", "Ost fra Skarsmoen Gård", "Opplevelse", "Mat hos Holtens Gård",
        "Musserende drikke av norsk frukt og bær og håndverksøl fra Holtens", "Egg og most", "Gårdsbesøk", "Økologisk mangfold i fjæra", "Mellom Fange Gård – gårdsprodukter", "Gårdsbesøk"], "titles keep names and read whole");

    // ── experience reads ──
    for (const [id, label] of [[U, "no producer with the org number"], [L, "producer without a status"]] as const) {
      const e = store.getPublishedExperienceById(`e-${id}`)!;
      eq([e.title, e.title_no, e.description, e.activity_tags, e.slug],
        ["Juice from Holtens", "Most og øl fra Holtens", "Gården ligger i Stavern.", ["smaking"], free(id)], `by id, ${label}`);
    }
    const v = store.getPublishedExperienceById(`e-${V}`)!;
    eq([v.title_no, v.description, v.activity_tags, v.slug], ["Økologisk most og øl fra Holtens", DESC, ["smaking", "økologisk"], slugOf(V)], "by id, verified unchanged");
    eq([store.getPublishedExperienceBySlug(slugOf(U))?.slug, store.getPublishedExperienceBySlug(free(U))?.id], [free(U), `e-${U}`], "both addresses find the unverified row");
    eq(store.getPublishedExperienceBySlug(free(V))?.slug, slugOf(V), "a shorter address leads to a verified row's stored one");
    eq(store.getPublishedExperienceBySlug("most-og-ol-fra-holtens--finnesik"), null, "unknown slug");

    const lists: Array<[string, any[]]> = [
      ["cards", store.listPublishedExperiences({}, 50, 0)],
      ["discover", store.discoverExperiences({}, 50)],
      ["sitemap rows", store.listPublishedExperienceSlugs()],
      ["map points", store.listPublishedExperienceMapPoints({})],
      ["related", store.getRelatedPublishedExperiences("mat_drikke", "none")],
      ["corridor", (require("./route-corridor-service") as typeof import("./route-corridor-service")).loadExperienceCandidates({ minLat: 58, maxLat: 60, minLng: 9, maxLng: 11 }, db)],
      ["gårdssalg list", store.listGardssalgProviders(50, 0)],
      ["gårdssalg search", store.searchGardssalgProviders({}, 50)],
    ];
    for (const [label, rows] of lists) {
      const of = (id: string) => rows.filter((r) => JSON.stringify(r).includes(id.slice(0, 8)));
      eq([of(U).length, ORG.test(JSON.stringify(of(U))), ORG.test(JSON.stringify(of(V)))], [1, false, true], `${label}: withheld for one, shown for the verified`);
      eq(rows.some((r) => "provider_id" in r) && label !== "discover", false, `${label}: no new field on the row`);
    }

    // ── search: a withheld word is no match, the rest is ──
    const ids = (rows: Array<{ id?: string }>) => rows.map((r) => r.id).sort();
    eq(ids(store.searchPublishedExperiences("økologisk")), [`e-${V}`], "search on the organic word");
    eq(ids(store.searchPublishedExperiences("holtens")).length, 3, "search on another word");
    eq(ids(store.discoverExperiences({ text_terms: ["økologisk"] }, 50)), [`e-${V}`], "discover on the organic word");
    eq(store.countDiscoverExperiences({ text_terms: ["økologisk"] }), 1, "its count agrees");
    eq(store.discoverExperiences({ text_terms: ["holtens"] }, 50).length, 3, "discover on another word");
    eq(ids(store.searchGardssalgProvidersByQuery("økologisk")), [V], "producer search on the organic word");
    eq(store.searchGardssalgProvidersByQuery("pils").length, 3, "producer search on another product");
    const rename = (navn: string) => db.prepare("UPDATE experience_providers SET navn = ? WHERE id = ?").run(navn, U);
    rename("Hansens økologiske bryggeri");
    eq(["Hansens økologiske bryggeri", "økologiske", "økologiske pils"].map((q) => ids(store.searchGardssalgProvidersByQuery(q)).includes(U)), [true, false, false],
      "a producer is found by its own full name, not by the withheld word");
    rename("Holtens Gård");
    initMod.__setDbForTesting({ prepare() { throw new Error("closed"); } } as any);
    eq(store.getPublishedExperienceById(`e-${V}`)!.title_no, "Most og øl fra Holtens", "a failed read of the main database counts as not verified");
    initMod.__setDbForTesting(main as any);

    // ── provider reads ──
    const gs = (id: string) => store.getGardssalgProviderBySlug(`holtens-gard--${id.slice(0, 8)}`)!;
    eq([gs(U).about_text, gs(U).visit_text, gs(U).opening_hours_text, gs(U).products], ["Gården ligger i Stavern.", "Ring først.", "Lørdag 10-14", '["Ekte most","Pils"]'], "gårdssalg page, unverified");
    eq([gs(V).about_text, gs(V).products], [DESC, '["Ekte økologisk most","Pils"]'], "gårdssalg page, verified unchanged");
    eq([store.getPublishedProviderById(U)!.about_text, store.getPublishedProviderBySlug(`holtens-gard--${U.slice(0, 8)}`)!.about_text],
      ["Gården ligger i Stavern.", "Gården ligger i Stavern."], "tilbyder page");
    const setHours = (t: string) => db.prepare("UPDATE experience_providers SET opening_hours_text = ?").run(t);
    const hours = "Lørdag 10-14. Økologisk kafé på søndager.";
    setHours(hours);
    eq([gs(U).opening_hours_text, gs(V).opening_hours_text], ["Lørdag 10-14.", hours], "opening hours, unverified and verified");
    eq([store.bookingHoursOf(U), store.bookingHoursOf(V), store.bookingHoursOf("none")].map((h) => [h.opening_hours_text, h.public_opening_hours_text]),
      [[hours, "Lørdag 10-14."], [hours, hours], [null, null]], "booking: stored hours for the check, public ones for the answer");
    setHours("Lørdag 10-14");
    const small = { provider_id: U, meeting_point: "Økologisk gårdsbutikk", subcategory: "økologisk mat" };
    eq([pub.publicExperienceRow(small, db), pub.publicExperienceRow({ ...small, provider_id: V }, db)],
      [{ provider_id: U, meeting_point: "Gårdsbutikk", subcategory: null }, { ...small, provider_id: V }], "meeting point and subcategory");
    const phrase = { id: U, about_text: "Deltakerne lærer om lokal økologi og kultur. They have grown organically.", visit_text: null, opening_hours_text: null, products: null };
    eq(pub.publicProviderRow(phrase, db).about_text, phrase.about_text, "another meaning of the word stays");
    for (const t of ["Lokal økologi er tema.", "Fjordens økologi og dyreliv.", "Marin økologi og historie.", "Du lærer om den lokale økologien ved fjorden.", "Den marine økologien i Lofoten."]) {
      eq(pub.publicExperienceRow({ provider_id: U, description: t }, db).description, t, `another meaning first in a sentence: ${t}`);
    }
    eq(pub.publicExperienceRow({ provider_id: U, description: "Lokal økologi er tema. Vi driver med økologi." }, db).description, "Lokal økologi er tema.", "the claim next to it still goes");

    // ── translations ──
    process.env.PROFILE_TRANSLATIONS_SERVE_ENABLED = "true";
    const tr = require("./profile-translations") as typeof import("./profile-translations");
    const one = (type: string, id: string) => tr.getPublishedProfileTranslations(db as any, "opplevagent", type, id, "en");
    const bulk = (type: string, id: string) => tr.getPublishedProfileTranslationsBulk(db as any, "opplevagent", type, [id], "en").get(id) ?? {};
    for (const [label, read] of [["single", one], ["bulk", bulk]] as const) {
      eq(read("experience", `e-${U}`), { title: "Juice from Holtens", description: "The farm is in Stavern." }, `translation ${label}, unverified`);
      eq(read("provider", U), {}, `translation ${label}: a text with nothing left is no translation`);
      eq(read("experience", `e-${V}`).title, "Organic juice from Holtens", `translation ${label}, verified`);
    }

    // ── the page and its address ──
    const seo = (require("../routes/experiences-seo") as any).default;
    const get = (url: string, lang = "no") => new Promise<{ status: number; to?: string; cache?: string; body: string }>((resolve) => {
      let cache: string | undefined;
      let status = 200;
      const req: any = { method: "GET", url, originalUrl: url, path: url.split("?")[0], query: Object.fromEntries(new URLSearchParams(url.split("?")[1] || "")),
        headers: {}, lang, ip: "127.0.0.1", socket: {}, get() { return undefined; }, header() { return undefined; } };
      const res: any = { statusCode: 200, headersSent: false, locals: {}, status(c: number) { status = c; this.statusCode = c; return this; }, setHeader(k: string, v: string) { if (k === "Cache-Control") cache = v; return this; }, set() { return this; },
        getHeader() { return undefined; }, on() { return this; }, once() { return this; },
        redirect(c: number, to: string) { resolve({ status: c, to, cache, body: "" }); }, send(b: unknown) { resolve({ status, body: String(b) }); } };
      seo.handle(req, res, (e?: unknown) => resolve({ status: 404, body: String(e ?? "") }));
    });
    const old = await get(`/opplevelse/${slugOf(U)}?utm_source=x`);
    eq([old.status, old.to, old.cache], [301, `/opplevelse/${free(U)}?utm_source=x`, "no-cache"], "the old address leads to the new one");
    const page = await get(`/opplevelse/${free(U)}`);
    eq([page.status, page.body.includes("Most og øl fra Holtens"), ORG.test(page.body.replaceAll(V.slice(0, 8), "").replace(/<a class="rel-card"[\s\S]*?<\/a>/g, ""))], [200, true, false], "the page has no organic word");
    eq((await get(`/opplevelse/${slugOf(V)}`)).status, 200, "a verified page keeps its address");
    process.env.OPPLEVAGENT_LANG_SWITCHER_ENABLED = "true";
    eq((await get(`/opplevelse/${slugOf(U)}`, "en")).to, `/en/opplevelse/${free(U)}`, "the English address too");

    eq(snapshot(), before, "stored rows unchanged");

    // ── two rows that shorten to the same address, and one where it is stored ──
    const tail = U.slice(0, 8);
    const addExp = (id: string, slug: string, status = "verified") => db.prepare(
      `INSERT INTO experiences (id, provider_id, title, slug, verification_status, confidence) VALUES (?, ?, 'Gårdsbesøk', ?, ?, 'high')`).run(id, U, slug, status);
    addExp("c1", `okologisk-gardsbesok--${tail}`);
    addExp("c2", `biodynamisk-gardsbesok--${tail}`);
    addExp("c3", `okologisk-smaking--${tail}`);
    addExp("c4", `smaking--${tail}`);
    addExp("c5", `okologisk-tur--${tail}`);
    addExp("c6", `tur--${tail}`, "needs_review");
    addExp("c7", "okologisk-uten-hale");
    const shown = new Map(store.listPublishedExperienceSlugs().map((r) => [r.id, r.slug]));
    const mine = ["c1", "c2", "c3", "c4", "c5", "c7"];
    eq(new Set(mine.map((i) => shown.get(i))).size, mine.length, "every experience has its own address");
    eq(mine.filter((i) => /kologisk|biodynamisk/.test(shown.get(i)!)), [], "none of them holds the word");
    eq(mine.map((i) => store.getPublishedExperienceBySlug(shown.get(i)!)?.id), mine, "each address leads to its own experience");
    eq(["okologisk-gardsbesok", "biodynamisk-gardsbesok", "okologisk-smaking", "smaking", "okologisk-tur"].map((x) => store.getPublishedExperienceBySlug(`${x}--${tail}`)?.id), ["c1", "c2", "c3", "c4", "c5"], "each old address too");
    eq(shown.get("c4"), `smaking--${tail}`, "the row that stores the shorter address keeps it");

    // A status that is no longer «okologisk» in the register counts here too.
    main.prepare("INSERT INTO agent_debio_status (agent_id, debio_status, debio_checked_at) VALUES ('rfb-v', 'annet', datetime('now'))").run();
    process.env.RFB_DEBIO_REGISTER_SYNC = "1";
    eq(store.getPublishedExperienceById(`e-${V}`)!.title_no, "Most og øl fra Holtens", "lapsed status");
  } catch (err: any) {
    failed++;
    failures.push("opplevagent organic: unexpected error: " + String(err?.stack || err));
  } finally {
    console.log = prevLog;
    try { (require("../database/db-factory") as typeof import("../database/db-factory")).__resetDbFactoryForTesting(); } catch { /* closed */ }
    restoreModules();
    ENV.forEach((k, i) => { if (prevEnv[i] === undefined) delete process.env[k]; else process.env[k] = prevEnv[i]; });
    if (prevMain) initMod.__setDbForTesting(prevMain);
    main.close();
  }
  return { passed, failed, failures };
}

if (require.main === module) {
  runExperienceOrganicPublicTests().then((r) => {
    for (const f of r.failures) console.info(f);
    console.info(`${r.passed} passed, ${r.failed} failed`);
    process.exit(r.failed ? 1 : 0);
  });
}
