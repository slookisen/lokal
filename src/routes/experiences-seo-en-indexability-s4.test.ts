/**
 * experiences-seo-en-indexability-s4.test.ts — dev-request
 * 2026-10-16-opplevagent-indekserbarhet-og-strukturdata, E3 slice S4: with
 * OPPLEVAGENT_LANG_SWITCHER_ENABLED on, English detail pages are indexable
 * only when really translated, so search engines never get an English URL
 * with Norwegian text. Everything is behind the switcher.
 *
 * Covers (PROFILE_TRANSLATIONS_SERVE_ENABLED="true" throughout):
 *   (a) switcher on + published translated title AND description: lang="en",
 *       self-canonical /en, hreflang nb + en + x-default, `index`, no
 *       X-Robots-Tag; the NO page carries the same hreflang pair.
 *   (b) switcher on + untranslated, title only, or description only: the /en
 *       page is noindex (meta and X-Robots-Tag) with no hreflang alternate at
 *       all, and the NO page emits no hreflang en.
 *   (c) sitemap: /en detail URLs only for translated items with the switcher
 *       on, none with it off, no N+1 (one bulk query per entity type).
 *   (d) switcher off: lang="nb", NO canonical, no hreflang, no X-Robots-Tag,
 *       no /en URL in the sitemap, and the output is byte-identical to the
 *       same page rendered with every translation deleted.
 *   (e) producer pages: same rules on the translated about_text.
 *   (f) with the switcher on the English home copy is about farm sales,
 *       tastings and drinks; with it off GET / (en) keeps the main text (the
 *       /en prefix is always on). A `verified` but unpublished translation
 *       never makes a page indexable (case (b)/(c)).
 *
 * Run standalone: npx tsx src/routes/experiences-seo-en-indexability-s4.test.ts
 * Wired into `npm test` via tests/test.ts.
 */

export interface TestSummary {
  passed: number;
  failed: number;
  failures: string[];
}

type Resp = { handled: boolean; status: number; body: string; headers: Record<string, string> };

function callHtmlRoute(router: any, url: string, lang: "no" | "en"): Promise<Resp> {
  return new Promise((resolve) => {
    let statusCode = 200;
    const headers: Record<string, string> = {};
    const req: any = {
      method: "GET",
      url,
      originalUrl: url,
      path: url.split("?")[0],
      query: {},
      headers: {},
      lang,
      get() { return undefined; },
    };
    const res: any = {
      statusCode: 200,
      status(code: number) { statusCode = code; this.statusCode = code; return this; },
      setHeader(k: string, v: string) { headers[k.toLowerCase()] = String(v); },
      redirect(code: number, loc: string) { resolve({ handled: true, status: code, body: loc, headers }); },
      send(body: unknown) { resolve({ handled: true, status: statusCode, body: String(body), headers }); },
    };
    router.handle(req, res, (err?: any) => {
      resolve({ handled: false, status: statusCode, body: err ? String(err) : "", headers });
    });
  });
}

const HREFLANG_LINK = (code: string) => `<link rel="alternate" hreflang="${code}"`;

export function runExperiencesSeoEnIndexabilityS4Tests(opts: { log?: boolean } = {}): Promise<TestSummary> {
  const log = opts.log ?? false;
  let passed = 0;
  let failed = 0;
  const failures: string[] = [];
  function assertTrue(cond: boolean, label: string): void {
    if (cond) { passed++; if (log) console.log(`  ok ${label}`); }
    else { failed++; failures.push(`✗ ${label}`); if (log) console.log(`  ✗ ${label}`); }
  }

  return (async () => {
    const prevDb = process.env.EXPERIENCES_DB_PATH;
    const prevSwitcher = process.env.OPPLEVAGENT_LANG_SWITCHER_ENABLED;
    const prevServe = process.env.PROFILE_TRANSLATIONS_SERVE_ENABLED;
    process.env.EXPERIENCES_DB_PATH = ":memory:";
    delete process.env.OPPLEVAGENT_LANG_SWITCHER_ENABLED;
    process.env.PROFILE_TRANSLATIONS_SERVE_ENABLED = "true";

    const paths = [
      require.resolve("../database/db-factory"),
      require.resolve("../services/experience-store"),
      require.resolve("./experiences-seo"),
    ];
    const restoreModuleCache = (require("../../tests/module-cache") as typeof import("../../tests/module-cache")).swapOutModules(paths);

    try {
      const dbFactory = require("../database/db-factory") as typeof import("../database/db-factory");
      dbFactory.__resetDbFactoryForTesting();
      const expStore = require("../services/experience-store") as typeof import("../services/experience-store");
      const db = dbFactory.getDb("experiences") as any;

      const provId = expStore.createProvider({
        navn: "Lysefjorden Padling AS", org_nr: "912345670",
        fylke: "Rogaland", kommune: "Strand", hjemmeside: "https://padling.example.no",
        brreg_verified: 1, brreg_active: 1, verification_status: "verified",
      });
      const mkExp = (title: string, description: string): { id: string; slug: string } => {
        const id = expStore.createExperience({
          title, provider_id: provId, provider_match_status: "matched",
          category: "natur_friluft", fylke: "Rogaland", kommune: "Strand", indoor_outdoor: "outdoor",
          description, confidence: "high", verification_status: "verified",
        });
        return { id, slug: (expStore.getExperienceById(id) as any).slug as string };
      };
      const NO_DESC = (n: string) => `Guidet kajakktur ${n} i Lysefjorden med erfarne guider og alt utstyr inkludert i prisen.`;
      const EN_DESC = (n: string) => `Guided kayak tour ${n} on the Lysefjord with experienced guides and all equipment included in the price.`;
      const full = mkExp("Kajakktur full", NO_DESC("full"));
      const none = mkExp("Kajakktur uten oversettelse", NO_DESC("none"));
      const titleOnly = mkExp("Kajakktur bare tittel", NO_DESC("title"));
      const descOnly = mkExp("Kajakktur bare beskrivelse", NO_DESC("desc"));
      const verifiedOnly = mkExp("Kajakktur verifisert", NO_DESC("verified"));

      const insTr = db.prepare(
        `INSERT INTO profile_translations (platform, entity_type, entity_id, field, lang, source_text, source_hash, translated_text, status, published_at)
         VALUES ('opplevagent', @type, @id, @field, 'en', 'kilde', 'h', @text, 'published', datetime('now'))`,
      );
      insTr.run({ type: "experience", id: full.id, field: "title", text: "Kayak tour full" });
      insTr.run({ type: "experience", id: full.id, field: "description", text: EN_DESC("full") });
      insTr.run({ type: "experience", id: titleOnly.id, field: "title", text: "Kayak tour title only" });
      insTr.run({ type: "experience", id: descOnly.id, field: "description", text: EN_DESC("desc") });
      // A complete title + description that is only `verified`, never published:
      // must not count (only `published`/`owner_text` rows are served).
      const insVerified = db.prepare(
        `INSERT INTO profile_translations (platform, entity_type, entity_id, field, lang, source_text, source_hash, translated_text, status)
         VALUES ('opplevagent', 'experience', @id, @field, 'en', 'kilde', 'h', @text, 'verified')`,
      );
      insVerified.run({ id: verifiedOnly.id, field: "title", text: "Kayak tour verified only" });
      insVerified.run({ id: verifiedOnly.id, field: "description", text: EN_DESC("verified") });

      // Five gårdssalg producers so the vertical is visible in the sitemap
      // (threshold 5): one translated, one not, three fillers.
      const NO_ABOUT = "Vi lager eplemost og sider av egne epler på gården i Hardanger.";
      const EN_ABOUT = "We make apple juice and cider from our own apples on the farm in Hardanger.";
      const insProv = db.prepare(
        `INSERT INTO experience_providers (id, navn, vertical, fylke, kommune, poststed, producer_type, slug, about_text,
           enrichment_state, verification_status, source, confidence)
         VALUES (@id, @navn, 'experiences', 'Vestland', 'Ullensvang', 'Lofthus', 'cideri', @slug, @about,
           'raw', 'pending_verify', 'test-fixture', 'medium')`,
      );
      for (const [id, navn, slug] of [
        ["s4-p1", "Sideri Ett", "sideri-ett"], ["s4-p2", "Sideri To", "sideri-to"], ["s4-p3", "Sideri Tre", "sideri-tre"],
        ["s4-p4", "Sideri Fire", "sideri-fire"], ["s4-p5", "Sideri Fem", "sideri-fem"],
      ]) insProv.run({ id, navn, slug, about: NO_ABOUT });
      insTr.run({ type: "provider", id: "s4-p1", field: "about_text", text: EN_ABOUT });

      const seo = require("./experiences-seo") as typeof import("./experiences-seo");
      const router = seo.default as any;
      const P = (e: { slug: string }) => `/opplevelse/${e.slug}`;
      const PROD = (slug: string) => `/kategori/gardssalg/produsent/${slug}`;
      const sitemap = (): string => {
        seo.__resetExperiencesSitemapCacheForTesting();
        return seo.getExperiencesSitemapXml();
      };
      const notIndexed = (r: Resp): boolean =>
        /<meta name="robots" content="noindex, follow">/.test(r.body) && r.headers["x-robots-tag"] === "noindex, follow";
      const indexed = (r: Resp): boolean =>
        /<meta name="robots" content="index, follow[^"]*">/.test(r.body) && r.headers["x-robots-tag"] === undefined;

      // ── (d) switcher OFF first: the safety property ───────────────────────
      sitemap(); // backfills provider slugs once, so later renders compare like with like
      const offPages: Record<string, string> = {};
      const offUrls: Array<[string, string, "no" | "en"]> = [];
      for (const e of [full, none]) { offUrls.push([P(e), `${e.slug}`, "no"], [P(e), `${e.slug}`, "en"]); }
      for (const slug of ["sideri-ett", "sideri-to"]) { offUrls.push([PROD(slug), slug, "no"], [PROD(slug), slug, "en"]); }
      for (const [path, key, lang] of offUrls) {
        const r = await callHtmlRoute(router, path, lang);
        offPages[`${lang}:${path}`] = r.body;
        const isProd = path.includes("/produsent/");
        assertTrue(r.status === 200 && r.body.includes('<html lang="nb">'), `s4-d1: switcher off ${lang} ${key}: lang="nb"`);
        assertTrue(r.body.includes(`<link rel="canonical" href="https://opplevagent.no${path}">`), `s4-d2: switcher off ${lang} ${key}: NO canonical`);
        assertTrue(!r.body.includes(HREFLANG_LINK("en")) && !r.body.includes(HREFLANG_LINK("nb")) && !r.body.includes(HREFLANG_LINK("x-default")),
          `s4-d3: switcher off ${lang} ${key}: no hreflang links`);
        assertTrue(r.headers["x-robots-tag"] === undefined && /<meta name="robots" content="index, follow/.test(r.body),
          `s4-d4: switcher off ${lang} ${key}: indexable as before${isProd ? " (producer)" : ""}`);
      }
      {
        const xml = sitemap();
        assertTrue(!xml.includes("/en/opplevelse/") && !xml.includes("/en/kategori/gardssalg/produsent/"),
          "s4-d5: switcher off → no /en detail or producer URL in the sitemap");
        assertTrue(xml.includes(`/opplevelse/${full.slug}</loc>`) && xml.includes(`${PROD("sideri-ett")}</loc>`),
          "s4-d6: switcher off → the Norwegian detail and producer URLs are still listed");
        // Byte-for-byte: with the switcher off the output does not depend on
        // translations at all. Delete every translation and render again.
        db.prepare("CREATE TABLE _s4_tr_backup AS SELECT * FROM profile_translations").run();
        db.prepare("DELETE FROM profile_translations").run();
        let identical = true;
        for (const [path, , lang] of offUrls) {
          const r = await callHtmlRoute(router, path, lang);
          if (r.body !== offPages[`${lang}:${path}`]) { identical = false; if (log) { const a = offPages[`${lang}:${path}`].split("\n"), b = r.body.split("\n"); const i = a.findIndex((l, k) => l !== b[k]); console.log(`  differs: ${lang} ${path} line ${i}: «${a[i]?.slice(200, 700)}» vs «${b[i]?.slice(200, 700)}»`); } }
        }
        const xmlNoTr = sitemap();
        assertTrue(identical, "s4-d7: switcher off → every page is byte-identical with and without translations");
        assertTrue(xmlNoTr === xml, "s4-d8: switcher off → the sitemap is byte-identical with and without translations");
        db.prepare("INSERT INTO profile_translations SELECT * FROM _s4_tr_backup").run();
        db.prepare("DROP TABLE _s4_tr_backup").run();
      }

      {
        // The /en prefix is always on, so the English front page must keep the
        // main text with the switcher off (B1 of the PR review).
        const home = await callHtmlRoute(router, "/", "en");
        const title = (home.body.match(/<title>([\s\S]*?)<\/title>/) ?? [])[1] ?? "";
        const h1 = (home.body.match(/<h1 id="hero-title">([\s\S]*?)<\/h1>/) ?? [])[1] ?? "";
        assertTrue(title === "Opplevagent — curated marketplace for Norwegian experiences" && h1.replace(/<[^>]+>/g, "") === "What can we do today?",
          `s4-d9: switcher off → GET / (en) keeps the main title and H1 (got «${title}» / «${h1}»)`);
        assertTrue(seo.homeStrings("en").metaDesc.startsWith("Opplevagent is a curated marketplace") && !/farm sales/i.test(JSON.stringify(seo.homeStrings("en"))),
          "s4-d10: switcher off → homeStrings(\"en\") is the old copy");
      }

      // ── switcher ON ───────────────────────────────────────────────────────
      process.env.OPPLEVAGENT_LANG_SWITCHER_ENABLED = "true";

      // (a) translated experience
      {
        const en = await callHtmlRoute(router, P(full), "en");
        assertTrue(en.body.includes('<html lang="en">'), "s4-a1: translated /en page is lang=\"en\"");
        assertTrue(en.body.includes(`<link rel="canonical" href="https://opplevagent.no/en${P(full)}">`), "s4-a2: self-canonical to the /en URL");
        assertTrue(en.body.includes(`${HREFLANG_LINK("nb")} href="https://opplevagent.no${P(full)}">`)
          && en.body.includes(`${HREFLANG_LINK("en")} href="https://opplevagent.no/en${P(full)}">`)
          && en.body.includes(`${HREFLANG_LINK("x-default")} href="https://opplevagent.no${P(full)}">`),
          "s4-a3: hreflang nb + en + x-default");
        assertTrue(en.body.includes(EN_DESC("full")) && en.body.includes("<h1>Kayak tour full</h1>"), "s4-a4: English description and title");
        assertTrue(indexed(en), "s4-a5: translated /en page is indexable (no noindex meta, no X-Robots-Tag)");
        const no = await callHtmlRoute(router, P(full), "no");
        assertTrue(no.body.includes(`${HREFLANG_LINK("en")} href="https://opplevagent.no/en${P(full)}">`) && indexed(no),
          "s4-a6: the NO page of a translated item emits hreflang en and stays indexable");
      }

      // (b) untranslated / incomplete
      for (const [label, e] of [["untranslated", none], ["title only", titleOnly], ["description only", descOnly], ["verified, unpublished", verifiedOnly]] as const) {
        const en = await callHtmlRoute(router, P(e), "en");
        assertTrue(en.status === 200 && notIndexed(en), `s4-b1 ${label}: /en page is noindex in meta and X-Robots-Tag`);
        assertTrue(!en.body.includes('<link rel="alternate" hreflang='), `s4-b2 ${label}: /en page emits no hreflang alternate`);
        const no = await callHtmlRoute(router, P(e), "no");
        assertTrue(!no.body.includes(HREFLANG_LINK("en")) && !no.body.includes('<link rel="alternate" hreflang='), `s4-b3 ${label}: the NO page emits no hreflang en`);
        assertTrue(indexed(no), `s4-b4 ${label}: the NO page stays indexable`);
      }
      {
        // A translated description that fails the description rule is noindex too.
        db.prepare("UPDATE profile_translations SET translated_text = ? WHERE entity_id = ? AND field = 'description'").run("   ", full.id);
        const blank = await callHtmlRoute(router, P(full), "en");
        assertTrue(notIndexed(blank) && !blank.body.includes('<link rel="alternate" hreflang='), "s4-b5: blank translated description → noindex, no hreflang");
        db.prepare("UPDATE profile_translations SET translated_text = ? WHERE entity_id = ? AND field = 'description'")
          .run("Importert fra Hanen-medlemslisten — venter på verifisering", full.id);
        const junk = await callHtmlRoute(router, P(full), "en");
        assertTrue(notIndexed(junk), "s4-b6: translated description that fails isExperienceIndexable → noindex");
        db.prepare("UPDATE profile_translations SET translated_text = ? WHERE entity_id = ? AND field = 'description'").run(EN_DESC("full"), full.id);
      }
      {
        // Serve flag off: nothing is translated, so the /en page is noindex.
        delete process.env.PROFILE_TRANSLATIONS_SERVE_ENABLED;
        const en = await callHtmlRoute(router, P(full), "en");
        assertTrue(notIndexed(en) && !en.body.includes('<link rel="alternate" hreflang='), "s4-b7: serve flag off → even a translated item's /en page is noindex without hreflang");
        const xml = sitemap();
        assertTrue(!xml.includes("/en/opplevelse/"), "s4-b8: serve flag off → no /en detail URL in the sitemap");
        process.env.PROFILE_TRANSLATIONS_SERVE_ENABLED = "true";
      }

      // (c) sitemap
      {
        const xml = sitemap();
        assertTrue(xml.includes(`<loc>https://opplevagent.no/en${P(full)}</loc>`), "s4-c1: switcher on → the translated item's /en URL is in the sitemap");
        for (const [label, e] of [["untranslated", none], ["title only", titleOnly], ["description only", descOnly], ["verified, unpublished", verifiedOnly]] as const) {
          assertTrue(!xml.includes(`/en${P(e)}</loc>`), `s4-c2 ${label}: not in the sitemap as /en`);
          assertTrue(xml.includes(`<loc>https://opplevagent.no${P(e)}</loc>`), `s4-c3 ${label}: the Norwegian URL is still listed`);
        }
        assertTrue((xml.match(/\/en\/opplevelse\//g) || []).length === 1, "s4-c4: exactly one /en detail URL");
        // No N+1: count profile_translations SELECTs during a build.
        let selects = 0;
        const origPrepare = db.prepare.bind(db);
        db.prepare = (sql: string) => { if (/FROM profile_translations/i.test(sql)) selects++; return origPrepare(sql); };
        try { sitemap(); } finally { db.prepare = origPrepare; }
        assertTrue(selects <= 2, `s4-c5: the sitemap reads translations in bulk (${selects} queries for 4 experiences + 5 producers)`);
      }

      // (e) producers
      {
        const en = await callHtmlRoute(router, PROD("sideri-ett"), "en");
        assertTrue(en.body.includes('<html lang="en">') && en.body.includes(`<p>${EN_ABOUT}</p>`), "s4-e1: translated producer /en page is lang=\"en\" with the English about text");
        assertTrue(en.body.includes(`<link rel="canonical" href="https://opplevagent.no/en${PROD("sideri-ett")}">`), "s4-e2: producer self-canonical /en");
        assertTrue(en.body.includes(`${HREFLANG_LINK("nb")} href="https://opplevagent.no${PROD("sideri-ett")}">`)
          && en.body.includes(`${HREFLANG_LINK("en")} href="https://opplevagent.no/en${PROD("sideri-ett")}">`), "s4-e3: producer hreflang nb + en");
        assertTrue(indexed(en), "s4-e4: translated producer /en page is indexable");
        const no = await callHtmlRoute(router, PROD("sideri-ett"), "no");
        assertTrue(no.body.includes(HREFLANG_LINK("en")) && indexed(no), "s4-e5: NO producer page of a translated producer emits hreflang en");

        const enU = await callHtmlRoute(router, PROD("sideri-to"), "en");
        assertTrue(notIndexed(enU) && !enU.body.includes('<link rel="alternate" hreflang='), "s4-e6: untranslated producer /en page is noindex without hreflang");
        const noU = await callHtmlRoute(router, PROD("sideri-to"), "no");
        assertTrue(!noU.body.includes(HREFLANG_LINK("en")) && indexed(noU), "s4-e7: NO page of an untranslated producer emits no hreflang en and stays indexable");

        const xml = sitemap();
        assertTrue(xml.includes(`<loc>https://opplevagent.no/en${PROD("sideri-ett")}</loc>`), "s4-e8: translated producer's /en URL is in the sitemap");
        assertTrue(!xml.includes(`/en${PROD("sideri-to")}</loc>`) && (xml.match(/\/en\/kategori\/gardssalg\/produsent\//g) || []).length === 1,
          "s4-e9: only the translated producer has an /en URL in the sitemap");
      }

      // (f) English home copy
      {
        const en = seo.homeStrings("en");
        const sv = seo.homeStrings("sv" as any);
        const all = (o: Record<string, string>) => Object.values(o).join(" ");
        const enHome = [en.metaTitle, en.metaDesc, en.ogTitle, en.ogImageAlt, en.heroPill, en.heroH1, en.heroAccent, en.heroSub, en.searchPlaceholder, en.agentsTitle].join(" ");
        assertTrue(/farm sales/i.test(enHome) && /tasting/i.test(enHome) && /cider|beer|spirits|mead|drink/i.test(enHome),
          "s4-f1: English home copy names farm sales, tastings and drinks");
        assertTrue(!/whale|treehouse|searchable for ai agents/i.test(all(en as any)), "s4-f2: English home copy no longer mentions whale safaris, treehouses or «Searchable for AI agents»");
        assertTrue(/gårdsförsäljning/i.test(sv.metaDesc + sv.heroH1) && !/valsafari|trädkojor/i.test(all(sv as any)), "s4-f3: Swedish home copy follows the same positioning");
        assertTrue(seo.homeStrings("no").metaTitle === "Opplevagent — gårdssalg, smaking og lokale drikkeprodusenter", "s4-f4: the Norwegian copy is unchanged");
        const landing = await callHtmlRoute(router, "/", "en");
        assertTrue(!landing.body.includes('<link rel="alternate" hreflang="nb" href="https://opplevagent.no/opplevelse'), "s4-f5: sanity — landing renders");
      }

      return { passed, failed, failures };
    } finally {
      if (prevDb === undefined) delete process.env.EXPERIENCES_DB_PATH; else process.env.EXPERIENCES_DB_PATH = prevDb;
      if (prevSwitcher === undefined) delete process.env.OPPLEVAGENT_LANG_SWITCHER_ENABLED; else process.env.OPPLEVAGENT_LANG_SWITCHER_ENABLED = prevSwitcher;
      if (prevServe === undefined) delete process.env.PROFILE_TRANSLATIONS_SERVE_ENABLED; else process.env.PROFILE_TRANSLATIONS_SERVE_ENABLED = prevServe;
      try {
        (require("../database/db-factory") as typeof import("../database/db-factory")).__resetDbFactoryForTesting();
      } catch { /* best-effort */ }
      restoreModuleCache();
    }
  })();
}

if (require.main === module) {
  runExperiencesSeoEnIndexabilityS4Tests({ log: true }).then((result) => {
    console.log(`\n${result.passed} passed, ${result.failed} failed`);
    for (const f of result.failures) console.log(f);
    process.exit(result.failed > 0 ? 1 : 0);
  });
}
