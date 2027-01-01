/**
 * rfb-mat-landing.test.ts — dev-request 2026-09-24-ai-sok-bli-svaret-rfb,
 * slice B6: /mat/<kategori>/<sted> produkt×sted landing pages on RFB.
 *
 * Against the real seo.ts router and sitemap builder on the production schema
 * in an in-memory DB (same harness as rfb-hidden-test-producer.test.ts):
 *   (a) flag RFB_MAT_LANDING_ENABLED off: the route falls through (404) and
 *       the sitemap has no /mat/ entry.
 *   (b) flag on: a combination with exactly MAT_LANDING_MIN_PRODUCERS (2)
 *       visible producers answers 200 with an answer-first opening, the
 *       producers linked to /produsent/<slug>, FAQPage + BreadcrumbList JSON-LD
 *       and a self canonical, and is in the sitemap; a combination with 1 does
 *       not (404, not listed) — the pair pins the threshold both ways.
 *   (c) hidden (catalog_hidden), inactive, unvetted, non-producer-role and
 *       knowledge-less unclaimed producers neither count toward the gate nor
 *       appear on the page.
 *   (d) unknown category («ost»: no such category), unknown place, /en → 404;
 *       an upper-case variant of a served page → 301 to the canonical URL.
 *   (e) producer names are HTML-escaped; no rating markup.
 *   (f) the sitemap has no duplicate <loc>, and route ⇔ sitemap agree.
 *   (h) A2A dev-request 2026-12-24-rfb-internlenker-og-landssider-per-vare:
 *       /mat/<kategori> for the whole country, the links between the place
 *       pages, the /mat pages and /kategori (every one of them answers 200),
 *       owner-hidden producers in none of them, and the off switch.
 *   (g) wrong host: the dental and Opplevagent routers, which own their hosts
 *       before seo.ts is reached, answer /mat/… themselves with a 404.
 *
 * Exported runRfbMatLandingTests({log}) -> TestSummary; wired into
 * tests/test.ts. Standalone: npx tsx src/routes/rfb-mat-landing.test.ts
 */

import Database from "better-sqlite3";
import { jsonLdBlocks, offersWithoutPrice, forbiddenNodes } from "../../tests/helpers/jsonld-invariants";

export interface TestSummary {
  passed: number;
  failed: number;
  failures: string[];
}

type RouteResult = { handled: boolean; status: number; body: string; location: string | null };

function callRoute(router: any, url: string, opts: { lang?: string; hostname?: string } = {}): Promise<RouteResult> {
  return new Promise((resolve) => {
    let statusCode = 200;
    const headers: Record<string, string> = {};
    const req: any = {
      method: "GET",
      url,
      originalUrl: url,
      path: url.split("?")[0],
      query: {},
      headers: { host: opts.hostname || "rettfrabonden.com", "user-agent": "test" },
      hostname: opts.hostname || "rettfrabonden.com",
      cookies: {},
      ip: "127.0.0.1",
      lang: opts.lang || "no",
      get(name: string) { return this.headers[String(name).toLowerCase()]; },
      header(name: string) { return this.headers[String(name).toLowerCase()]; },
    };
    const res: any = {
      statusCode: 200,
      locals: {},
      status(code: number) { statusCode = code; this.statusCode = code; return this; },
      setHeader(k: string, v: unknown) { headers[k.toLowerCase()] = String(v); return this; },
      getHeader(k: string) { return headers[k.toLowerCase()]; },
      header(k: string, v: unknown) { headers[k.toLowerCase()] = String(v); return this; },
      set(k: string, v: unknown) { headers[k.toLowerCase()] = String(v); return this; },
      type() { return this; },
      cookie() { return this; },
      append() { return this; },
      redirect(a: any, b?: any) {
        const code = typeof a === "number" ? a : 302;
        const loc = typeof a === "number" ? b : a;
        resolve({ handled: true, status: code, body: "", location: String(loc) });
      },
      send(body: unknown) { resolve({ handled: true, status: statusCode, body: String(body), location: null }); },
      end(body?: unknown) { resolve({ handled: true, status: statusCode, body: body == null ? "" : String(body), location: null }); },
      json(body: unknown) { resolve({ handled: true, status: statusCode, body: JSON.stringify(body), location: null }); },
    };
    router.handle(req, res, (err?: any) => {
      resolve({ handled: false, status: 404, body: err ? String(err?.stack || err) : "", location: null });
    });
  });
}

const BERGEN = { lat: 60.3913, lng: 5.3221 };
const OSLO = { lat: 59.9139, lng: 10.7522 };

interface Seed {
  id: string;
  name: string;
  categories: string[];
  city?: string;
  coord?: { lat: number; lng: number };
  isActive?: number;
  isVetted?: number;
  catalogHidden?: number;
  role?: string;
  knowledge?: boolean;
  verified?: number;
  trust?: number;
}

function seed(db: Database.Database, s: Seed): void {
  const c = s.coord ?? BERGEN;
  db.prepare(
    `INSERT INTO agents
       (id, name, description, provider, contact_email, url, role, api_key, lat, lng, city,
        categories, tags, trust_score, is_active, is_verified, is_vetted, catalog_hidden, origin, vertical_id)
     VALUES (?, ?, ?, 'test', ?, ?, ?, ?, ?, ?, ?, ?, '[]', ?, ?, ?, ?, ?, 'discovery', 'rfb')`,
  ).run(
    s.id, s.name, "Liten familiegård som selger egne råvarer direkte fra gården.",
    `post@${s.id}.example.no`, `https://${s.id}.example.no`, s.role ?? "producer", `key-${s.id}`,
    c.lat, c.lng, s.city ?? "Bergen", JSON.stringify(s.categories), s.trust ?? 0.7,
    s.isActive ?? 1, s.verified ?? 0, s.isVetted ?? 1, s.catalogHidden ?? 0,
  );
  if (s.knowledge !== false) {
    db.prepare(`INSERT INTO agent_knowledge (agent_id, about, updated_at) VALUES (?, ?, ?)`)
      .run(s.id, "Vi selger direkte fra gården.", "2026-10-20 10:00:00");
  }
}

const XSS_NAME = `Melkebu <script>alert(1)</script> & "Co"`;

function locs(xml: string): string[] {
  const out: string[] = [];
  const re = /<loc>([^<]*)<\/loc>/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(xml))) out.push(m[1]);
  return out;
}

export async function runRfbMatLandingTests(opts: { log?: boolean } = {}): Promise<TestSummary> {
  const log = opts.log === true;
  let passed = 0;
  let failed = 0;
  const failures: string[] = [];
  const check = (cond: boolean, msg: string) => {
    if (cond) passed++;
    else { failed++; failures.push(msg); if (log) console.log("  FAIL " + msg); }
  };

  const initMod = require("../database/init") as typeof import("../database/init");
  const prevDb = initMod.__peekDbForTesting();
  const { marketplaceRegistry } = require("../services/marketplace-registry") as any;
  const clearRegistryCaches = () => {
    marketplaceRegistry._agentsCache = null;
    marketplaceRegistry._statsCache = null;
    marketplaceRegistry._agentsCacheTime = 0;
    marketplaceRegistry._statsCacheTime = 0;
  };
  const prevFlag = process.env.RFB_MAT_LANDING_ENABLED;
  const prevLog = console.log;
  const prevWarn = console.warn;
  if (!log) { console.log = () => {}; console.warn = () => {}; }

  const db = new Database(":memory:");
  db.pragma("journal_mode = DELETE");
  db.pragma("foreign_keys = ON");
  try {
    initMod.__setDbForTesting(db as any);
    initMod.__initSchemaForTesting(db as any);
    const { loadConfigsAtBoot } = require("../config/vertical-config") as typeof import("../config/vertical-config");
    try { loadConfigsAtBoot(); } catch { /* already loaded */ }
    clearRegistryCaches();

    // Meieri i Bergen: exactly 2 visible producers + 4 that must not count.
    seed(db, { id: "mat-a", name: "Fjellost Gard", categories: ["dairy"], verified: 1, trust: 0.9 });
    seed(db, { id: "mat-b", name: XSS_NAME, categories: ["Dairy", "meat"], trust: 0.8 });
    seed(db, { id: "mat-c", name: "Skjult Meieri Test", categories: ["dairy"], catalogHidden: 1 });
    seed(db, { id: "mat-d", name: "Inaktiv Meieri Test", categories: ["dairy"], isActive: 0 });
    seed(db, { id: "mat-e", name: "Logistikk Meieri Test", categories: ["dairy"], role: "logistics" });
    seed(db, { id: "mat-f", name: "Uvettet Meieri Test", categories: ["dairy"], isVetted: 0 });
    // Slug on SITEMAP_EXCLUDED_PRODUCER_SLUGS (its /produsent page 404s): not counted, not listed.
    seed(db, { id: "mat-x", name: "Debio Sertifisering", categories: ["dairy"] });
    // Kjøtt i Bergen: 1 visible (mat-b above) + 1 unvetted → 404.
    seed(db, { id: "mat-g", name: "Uvettet Kjott Test", categories: ["meat"], isVetted: 0 });
    // Fisk i Bergen: 1 visible + 1 hidden → 404 (would be 2 if hidden counted).
    seed(db, { id: "mat-h", name: "Havfisk Bergen", categories: ["fish"] });
    seed(db, { id: "mat-i", name: "Skjult Fisk Test", categories: ["fish"], catalogHidden: 1 });
    // Honning i Bergen: 1 with knowledge + 1 unclaimed without (no producer page) → 404.
    seed(db, { id: "mat-j", name: "Honningbu Bergen", categories: ["honey"] });
    seed(db, { id: "mat-k", name: "Honning Uten Kunnskap", categories: ["honey"], knowledge: false });
    // Egg i Oslo: 3 visible.
    seed(db, { id: "mat-l", name: "Eggegarden Oslo", categories: ["eggs"], city: "Oslo", coord: OSLO });
    seed(db, { id: "mat-m", name: "Hønsehuset Oslo", categories: ["eggs"], city: "Oslo", coord: OSLO });
    seed(db, { id: "mat-n", name: "Morgenegg Oslo", categories: ["eggs", "vegetables"], city: "Oslo", coord: OSLO });
    db.prepare(`INSERT INTO agent_salgskanal (agent_id, category_slug, source) VALUES ('mat-a', 'gardsbutikk', 'manual')`).run();
    db.prepare(`INSERT INTO agent_salgskanal (agent_id, category_slug, source) VALUES ('mat-c', 'gardsbutikk', 'manual')`).run();
    clearRegistryCaches();

    delete require.cache[require.resolve("./seo")];
    const seoMod = require("./seo") as typeof import("./seo");
    const router = (seoMod as any).default;
    const svc = require("../services/rfb-mat-landing") as typeof import("../services/rfb-mat-landing");

    // ── Gate constant + predicate (mutation-sensitive) ──
    check(svc.MAT_LANDING_MIN_PRODUCERS === 2, `MIN is 2 (got ${svc.MAT_LANDING_MIN_PRODUCERS})`);
    check(svc.isMatLandingComboIndexable(1) === false, "gate: 1 producer is not indexable");
    check(svc.isMatLandingComboIndexable(2) === true, "gate: 2 producers are indexable");
    check(svc.isMatLandingComboIndexable(0) === false && svc.isMatLandingComboIndexable(NaN) === false, "gate: 0/NaN not indexable");
    check(svc.buildMatLandingFaqJsonLd({
      category: svc.matCategoryBySlug("kjott")!, placeName: "X", url: "u", producerNames: ["A"], verifiedCount: 0,
      channels: { gardsbutikk: 0, rekoRing: 0, selvplukk: 0, hjemlevering: 0 },
    }) === null, "FAQ builder returns null below the gate");
    check(svc.matCategoryBySlug("ost") === undefined, "no «ost» category (cheese is under meieri)");
    for (const c of svc.MAT_CATEGORIES) {
      check(/^[a-z0-9]+(-[a-z0-9]+)*$/.test(c.slug), `category slug ${c.slug} is lowercase ASCII`);
    }
    check(new Set(svc.MAT_CATEGORIES.map((c) => c.slug)).size === svc.MAT_CATEGORIES.length, "category slugs unique");

    // ── Norwegian: adjective agreement and V2 word order ──
    const NO_CH = { gardsbutikk: 0, rekoRing: 0, selvplukk: 0, hjemlevering: 0 };
    const firstQ = (slug: string) => {
      const ld = svc.buildMatLandingFaqJsonLd({
        category: svc.matCategoryBySlug(slug)!, placeName: "Bergen", url: "u", producerNames: ["A", "B"], verifiedCount: 0, channels: NO_CH,
      });
      return ld?.mainEntity?.[0]?.name;
    };
    check(firstQ("kjott") === "Hvor kan jeg kjøpe lokalt kjøtt i Bergen?", `kjøtt question: ${firstQ("kjott")}`);
    check(firstQ("fisk") === "Hvor kan jeg kjøpe lokal fisk i Bergen?", `fisk question: ${firstQ("fisk")}`);
    check(firstQ("gronnsaker") === "Hvor kan jeg kjøpe lokale grønnsaker i Bergen?", `grønnsaker question: ${firstQ("gronnsaker")}`);
    check(firstQ("frukt") === "Hvor kan jeg kjøpe lokal frukt i Bergen?", `frukt question: ${firstQ("frukt")}`);
    for (const c of svc.MAT_CATEGORIES) {
      check(/^lokal[et]? /.test(c.localNoun) && c.localNoun.endsWith(" " + c.noun), `${c.slug}: localNoun «${c.localNoun}» is lokal/lokale/lokalt + noun`);
    }
    const opening = (ch: typeof NO_CH, n = 3) => svc.buildMatLandingAnswerFirst({
      category: svc.matCategoryBySlug("kjott")!, placeName: "Bergen", producerNames: ["A", "B", "C", "D"].slice(0, n), channels: ch,
    });
    const o1 = opening({ ...NO_CH, gardsbutikk: 1, rekoRing: 2 });
    check(!!o1 && o1.includes(" 1 av dem har gårdsbutikk eller gårdsutsalg og 2 selger via REKO-ring. "), `V2 opening, counts 1 and 2: ${o1}`);
    const o2 = opening({ ...NO_CH, gardsbutikk: 2, selvplukk: 1, hjemlevering: 1 });
    check(!!o2 && o2.includes(" 2 av dem har gårdsbutikk eller gårdsutsalg, 1 har selvplukk og 1 leverer hjem. "), `V2 opening, three channels: ${o2}`);
    check(opening(NO_CH)!.startsWith("Kjøtt i Bergen: 3 lokale produsenter på Rett fra Bonden — A, B og C. Du handler direkte"), `opening without channels: ${opening(NO_CH)}`);
    const faq = svc.buildMatLandingFaqJsonLd({
      category: svc.matCategoryBySlug("gronnsaker")!, placeName: "Bergen", url: "u", producerNames: ["A", "B"], verifiedCount: 0,
      channels: { gardsbutikk: 1, rekoRing: 1, selvplukk: 2, hjemlevering: 0 },
    });
    const qa = new Map<string, string>((faq?.mainEntity || []).map((e: any) => [e.name, e.acceptedAnswer.text]));
    const pickupA = qa.get("Kan jeg hente grønnsaker selv hos produsenten i Bergen?");
    check(pickupA === "1 av de 2 produsentene har gårdsbutikk eller gårdsutsalg og 2 har selvplukk. Se profilsiden til hver produsent for adresse og hvordan du handler.", `pickup answer V2, no REKO: ${pickupA}`);
    const rekoA = qa.get("Kan jeg kjøpe grønnsaker via REKO-ring i Bergen?");
    check(!!rekoA && rekoA.startsWith("1 av de 2 produsentene selger via REKO-ring"), `REKO in its own question: ${rekoA}`);
    const onlyReko = svc.buildMatLandingFaqJsonLd({
      category: svc.matCategoryBySlug("gronnsaker")!, placeName: "Bergen", url: "u", producerNames: ["A", "B"], verifiedCount: 0,
      channels: { ...NO_CH, rekoRing: 2 },
    });
    check(!(onlyReko?.mainEntity || []).some((e: any) => /hente .* selv hos produsenten/.test(e.name)), "REKO alone does not produce the «hente selv hos produsenten» question");

    // ── (a) flag off ──
    delete process.env.RFB_MAT_LANDING_ENABLED;
    check(svc.isRfbMatLandingEnabled() === false, "flag default off");
    const offPage = await callRoute(router, "/mat/meieri/bergen");
    check(!offPage.handled, `flag off: /mat/meieri/bergen falls through (handled=${offPage.handled}, status=${offPage.status})`);
    seoMod.__resetSitemapCacheForTesting();
    const offXml = seoMod.buildSitemapXml();
    check(!offXml.includes("/mat/"), "flag off: sitemap has no /mat/ entries");

    // ── (b) flag on ──
    process.env.RFB_MAT_LANDING_ENABLED = "true";
    clearRegistryCaches();
    const page = await callRoute(router, "/mat/meieri/bergen");
    check(page.handled && page.status === 200, `flag on: /mat/meieri/bergen → 200 (handled=${page.handled}, status=${page.status}) ${page.handled ? "" : page.body.slice(0, 300)}`);
    const body = page.body;
    check(body.includes(`"@type":"FAQPage"`), "page has FAQPage JSON-LD");
    check(body.includes(`"@type":"BreadcrumbList"`), "page has BreadcrumbList JSON-LD");
    check(body.includes(`<link rel="canonical" href="https://rettfrabonden.com/mat/meieri/bergen">`), "self canonical");
    check(body.includes(`id="faq"`), "visible FAQ section");
    check(/Meieriprodukter i Bergen: 2 lokale produsenter på Rett fra Bonden/.test(body), "answer-first opening states product, place and count 2");
    check(body.includes("1 av dem har gårdsbutikk eller gårdsutsalg."), "pickup channel from agent_salgskanal, V2 order (hidden producer's row not counted)");
    check(!/Av dem \d|Av de \d+ produsentene \d/.test(body), "no «Av dem 1 har …» word order");
    check(body.includes("kontaktinformasjonen produsenten har gjort offentlig, står på profilsiden"), "opening hedges contact info");
    check(body.includes("Hvor kan jeg kjøpe lokale meieriprodukter i Bergen?"), "FAQ question rendered on the page");
    try {
      const blocks = jsonLdBlocks(body);
      check(blocks.length === 3, `3 JSON-LD blocks parse (got ${blocks.length})`);
      check(forbiddenNodes(blocks).length === 0, `jsonld-invariants: no forbidden nodes (${forbiddenNodes(blocks).join(", ")})`);
      check(offersWithoutPrice(blocks) === 0, "jsonld-invariants: no Offer without price");
    } catch (e: any) {
      check(false, `jsonld-invariants: ${e?.message || e}`);
    }
    check(body.includes(`href="/produsent/fjellost-gard"`), "producer A linked to /produsent/");
    check(body.includes(`href="/produsent/melkebu-script-alert-1-script-co"`), "producer B linked to /produsent/");
    check(body.includes(`href="/bergen"`), "links the place page");
    check(!body.includes(`hreflang="en"`), "no EN alternate");
    check(!/aggregateRating|ratingValue/.test(body), "no rating markup");

    // ── (c) hidden producers do not appear ──
    for (const n of ["Skjult Meieri Test", "Inaktiv Meieri Test", "Logistikk Meieri Test", "Uvettet Meieri Test", "Debio Sertifisering"]) {
      check(!body.includes(n), `${n} does not appear`);
    }

    // ── (e) escaping ──
    check(!body.includes("<script>alert(1)</script>"), "producer name script tag is escaped");
    check(body.includes("Melkebu &lt;script&gt;alert(1)&lt;/script&gt; &amp; &quot;Co&quot;"), "producer name HTML-escaped in card");

    // ── below the gate → 404 ──
    for (const [url, why] of [
      ["/mat/kjott/bergen", "1 visible + 1 unvetted"],
      ["/mat/fisk/bergen", "1 visible + 1 catalog_hidden"],
      ["/mat/honning/bergen", "1 visible + 1 without producer page"],
      ["/mat/ost/bergen", "unknown category"],
      ["/mat/meieri/atlantis", "unknown place"],
      ["/mat/meieri/b%C3%A6rum", "non-ASCII place"],
    ] as const) {
      const r = await callRoute(router, url);
      check(!r.handled, `${url} (${why}) → 404 (handled=${r.handled}, status=${r.status})`);
    }
    const two = await callRoute(router, "/mat/egg/oslo");
    check(two.handled && two.status === 200 && two.body.includes("3 lokale produsenter"), "/mat/egg/oslo → 200 with 3 producers");

    // ── (d) variants ──
    const upper = await callRoute(router, "/mat/Meieri/Bergen");
    check(upper.status === 301 && upper.location === "/mat/meieri/bergen", `upper-case → 301 canonical (got ${upper.status} ${upper.location})`);
    const en = await callRoute(router, "/mat/meieri/bergen", { lang: "en" });
    check(!en.handled, "/en variant is not served");

    // ── owner visibility choices (OWNER_FEATURES_ENFORCE on) ──
    {
      const vis = require("../owner-features/visibility") as typeof import("../owner-features/visibility");
      const reg = require("../owner-features/registry") as typeof import("../owner-features/registry");
      const rs = require("../owner-features/resolve") as typeof import("../owner-features/resolve");
      const prevEnforce = process.env.OWNER_FEATURES_ENFORCE;
      const prevAllow = process.env.OWNER_FEATURES_ALLOWED_SUBJECTS;
      const LIVE = reg.OWNER_FEATURE_REGISTRY.map((e: any) =>
        e.key.startsWith("visibility.") ? { ...e, status: "live" as const } : e);
      try {
        vis.__setVisibilityRegistryForTesting(LIVE as any);
        process.env.OWNER_FEATURES_ENFORCE = "1";
        process.env.OWNER_FEATURES_ALLOWED_SUBJECTS = "rfb:mat-l,rfb:mat-m";
        const setChoice = (id: string, key: string, value: boolean) => {
          const r = rs.setOwnerFeatureValue("rfb", id, key as any, value, { actor: "owner" } as any, { db, registry: LIVE as any });
          if ((r as any).kind !== "ok") throw new Error(`setOwnerFeatureValue(${key}) → ${(r as any).kind}`);
          clearRegistryCaches();
        };
        setChoice("mat-l", "visibility.profile", false);
        const hiddenOne = await callRoute(router, "/mat/egg/oslo");
        check(hiddenOne.handled && hiddenOne.status === 200, `owner-hidden: /mat/egg/oslo still 200 with 2 (status ${hiddenOne.status})`);
        check(hiddenOne.body.includes("Egg i Oslo: 2 lokale produsenter"), "owner-hidden: profile-hidden producer not counted");
        check(!hiddenOne.body.includes("Eggegarden Oslo"), "owner-hidden: profile-hidden producer not listed");
        setChoice("mat-m", "visibility.search_engines", false);
        const below = await callRoute(router, "/mat/egg/oslo");
        check(!below.handled, "owner-hidden: search_engines-hidden producer not counted → below the gate → 404");
        seoMod.__resetSitemapCacheForTesting();
        check(!seoMod.buildSitemapXml().includes("/mat/egg/oslo"), "owner-hidden: below the gate → not in sitemap");
      } catch (e: any) {
        check(false, `owner-hidden: ${e?.stack || e}`);
      } finally {
        try { db.prepare("DELETE FROM owner_feature_settings WHERE subject_id IN ('mat-l','mat-m')").run(); } catch { /* ignore */ }
        try { db.prepare("DELETE FROM owner_profile_pause WHERE agent_id IN ('mat-l','mat-m')").run(); } catch { /* ignore */ }
        vis.__setVisibilityRegistryForTesting(null);
        if (prevEnforce === undefined) delete process.env.OWNER_FEATURES_ENFORCE; else process.env.OWNER_FEATURES_ENFORCE = prevEnforce;
        if (prevAllow === undefined) delete process.env.OWNER_FEATURES_ALLOWED_SUBJECTS; else process.env.OWNER_FEATURES_ALLOWED_SUBJECTS = prevAllow;
        clearRegistryCaches();
      }
      const restored = await callRoute(router, "/mat/egg/oslo");
      check(restored.handled && restored.body.includes("Egg i Oslo: 3 lokale produsenter"), "owner-hidden: choices cleared → back to 3");
    }

    // ── (f) sitemap ──
    seoMod.__resetSitemapCacheForTesting();
    const xml = seoMod.buildSitemapXml();
    const all = locs(xml);
    check(all.length === new Set(all).size, `sitemap has 0 duplicate <loc> (${all.length - new Set(all).size} dups)`);
    const matLocs = all.filter((l) => l.includes("/mat/")).map((l) => l.replace("https://rettfrabonden.com", "")).sort();
    check(matLocs.includes("/mat/meieri/bergen"), "sitemap lists /mat/meieri/bergen");
    check(matLocs.includes("/mat/egg/oslo"), "sitemap lists /mat/egg/oslo");
    for (const thin of ["/mat/kjott/bergen", "/mat/fisk/bergen", "/mat/honning/bergen"]) {
      check(!matLocs.includes(thin), `sitemap does not list ${thin}`);
    }
    check(!all.some((l) => l.includes("/en/mat/")), "sitemap has no /en/mat/ URL");
    // Route ⇔ sitemap: every listed /mat URL answers 200.
    for (const p of matLocs) {
      const r = await callRoute(router, p);
      check(r.handled && r.status === 200, `sitemap-listed ${p} answers 200 (got ${r.status})`);
    }
    // Bergen producers are also on the Vestland fylke page; the fylke combo follows the same gate.
    check(matLocs.includes("/mat/meieri/vestland") === (await callRoute(router, "/mat/meieri/vestland")).handled,
      "fylke combo: sitemap and route agree");

    // ── (h) national pages and the links between the pages ──
    {
      const at = (lat: number, lng: number) => ({ lat, lng });
      // Voss (Vestland, ~65 km from Bergen) and Askøy (Vestland, ~10 km), so a place page has places around it.
      // «Osøyro» is in neither lookup table, so its producer is on no fylke page, only on the national one.
      seed(db, { id: "lnk-a", name: "Vossaost", categories: ["ost"], city: "Voss", coord: at(60.63, 6.42) });
      seed(db, { id: "lnk-b", name: "Vossabakeren", categories: ["Bakeri", "dairy"], city: "Voss", coord: at(60.63, 6.42) });
      seed(db, { id: "lnk-c", name: "Askøyost", categories: ["dairy"], city: "Askøy", coord: at(60.41, 5.2) });
      seed(db, { id: "lnk-d", name: "Askøymeieriet", categories: ["dairy", "seafood"], city: "Askøy", coord: at(60.41, 5.2) });
      seed(db, { id: "lnk-e", name: "Alene på Os", categories: ["dairy"], city: "Osøyro", coord: at(60.18, 5.47) });
      // Two producers in Suldal, one with a coordinate in Bergen: its position is unknown, so it is near nothing.
      seed(db, { id: "lnk-f", name: "Suldal Gard", categories: ["meat"], city: "Suldal", coord: at(59.49, 6.25) });
      seed(db, { id: "lnk-g", name: "Suldal Kjøtt", categories: ["honey"], city: "Suldal", coord: at(60.39, 5.32) });
      clearRegistryCaches();
      seoMod.__resetPlaceLinkIndexForTesting();
      const get = (u: string, o: { lang?: string } = {}) => callRoute(router, u, o);
      const blocks = (html: string) => [...html.matchAll(/<section class="rl"><h2>([\s\S]*?)<\/h2><ul>([\s\S]*?)<\/ul><\/section>/g)].map((m) => ({
        heading: m[1].replace(/<[^>]+>/g, ""),
        links: [...m[2].matchAll(/<a href="([^"]+)">([^<]*) <small>(\d+)<\/small>/g)].map((l) => `${l[1]} ${l[2]} ${l[3]}`),
      }));
      const show = (b: unknown) => JSON.stringify(b);

      const bergen = blocks((await get("/bergen")).body);
      check(show(bergen) === show([
        { heading: "Varer i Bergen", links: ["/mat/meieri/bergen Meieriprodukter 2"] },
        { heading: "Steder i nærheten", links: ["/vestland Vestland 11", "/askoy Askøy 2", "/voss Voss 2"] },
      ]), `h1: /bergen links to its goods, its fylke and the places around it, not to a place with one producer: ${show(bergen)}`);
      const vestland = blocks((await get("/vestland")).body);
      check(vestland[1]?.heading === "Steder i Vestland" && vestland[1].links.join() === "/askoy Askøy 2,/bergen Bergen 7,/voss Voss 2" && vestland[0].links.includes("/mat/meieri/vestland Meieriprodukter 6"),
        `h2: a fylke page links to the places in it: ${show(vestland)}`);
      const meieriBergen = blocks((await get("/mat/meieri/bergen")).body);
      check(show(meieriBergen) === show([{ heading: "Meieriprodukter andre steder", links: ["/mat/meieri Hele Norge 7", "/mat/meieri/vestland Vestland 6", "/mat/meieri/askoy Askøy 2", "/mat/meieri/voss Voss 2"] }]),
        `h3: a goods page links to the same goods elsewhere, and no block without links: ${show(meieriBergen)}`);

      const national = await get("/mat/meieri");
      check(national.status === 200 && /<title>Meieriprodukter i Norge — 7 lokale produsenter \| /.test(national.body), "h4: /mat/meieri answers for the whole country");
      check(national.body.includes(`<link rel="canonical" href="https://rettfrabonden.com/mat/meieri">`) && !national.body.includes(`hreflang="en"`), "h5: self canonical, no EN alternate");
      check(national.body.indexOf('href="/produsent/fjellost-gard"') > 0 && national.body.indexOf('href="/produsent/fjellost-gard"') < national.body.indexOf('href="/produsent/vossaost"'), "h6: the order of the other lists: the highest trust score first");
      check(!/Skjult Meieri Test|Inaktiv Meieri Test|Uvettet Meieri Test|Logistikk Meieri Test|Debio Sertifisering/.test(national.body) && !national.body.includes("<script>alert(1)</script>"), "h7: none of the producers that must not count, and the name is escaped");
      const honey = (await get("/mat/honning")).body;
      check(/<title>Honning i Norge — 2 lokale produsenter \| /.test(honey) && !honey.includes("Honning Uten Kunnskap"), "h7b: nor a producer without a producer page in the sitemap");
      check(national.body.includes("Alene på Os"), "h8: a producer alone in its place is on the national page");
      check(!national.body.includes("Listen viser"), "h9: the whole list is shown when it is short");
      const nb = blocks(national.body);
      check(nb[0]?.heading === "Meieriprodukter etter fylke" && nb[0].links.join() === "/mat/meieri/vestland Vestland 6" && nb[1]?.heading === "Andre varer" && nb[1].links.includes("/mat/egg Egg 3"),
        `h10: the national page links to the fylker and the other goods: ${show(nb)}`);
      check((await get("/mat/Meieri")).location === "/mat/meieri", "h11: upper case -> 301");
      check(!(await get("/mat/fisk")).handled && !(await get("/mat/ost")).handled && !(await get("/mat/meieri", { lang: "en" })).handled, "h12: one producer, unknown goods and /en -> 404");

      const index = blocks((await get("/kategori")).body);
      check(index[0]?.heading === "Varer" && index[0].links.includes("/mat/meieri Meieriprodukter 7") && index[1]?.heading === "Fylker" && index[1].links.join() === "/oslo Oslo 3,/rogaland Rogaland 1,/vestland Vestland 11",
        `h13: /kategori links to the goods and the fylker, Oslo among them: ${show(index)}`);
      check(blocks((await get("/kategori", { lang: "en" })).body).length === 0 && blocks((await get("/bergen", { lang: "en" })).body).length === 0, "h14: nothing on the English pages");

      // Every link leads to a page.
      const seen = new Set<string>();
      for (const page of ["/kategori", "/bergen", "/vestland", "/oslo", "/voss", "/mat/meieri", "/mat/meieri/bergen", "/mat/egg/oslo"]) {
        for (const b of blocks((await get(page)).body)) for (const l of b.links) seen.add(l.split(" ")[0]);
      }
      const dead: string[] = [];
      for (const href of seen) { const r = await get(href); if (!r.handled || r.status !== 200) dead.push(href); }
      check(seen.size >= 12 && dead.length === 0, `h15: all ${seen.size} linked pages answer 200 (${dead.join(", ")})`);

      seoMod.__resetSitemapCacheForTesting();
      const national2 = locs(seoMod.buildSitemapXml()).map((l) => l.replace("https://rettfrabonden.com", "")).filter((l) => /^\/mat\/[^/]+$/.test(l));
      check(national2.sort().join() === "/mat/egg,/mat/honning,/mat/kjott,/mat/meieri", `h16: the sitemap lists the national pages that exist: ${national2.join()}`);

      // Words for the goods: «ost» and «Bakeri» count, «seafood» is not fish.
      check(svc.matCategoriesOf(["OST", "dairy", "kjøtt", "seafood", "constructor", 3]).map((c) => c.slug).join() === "meieri,kjott", "h17: Norwegian words mean the same goods; shellfish is not fish");

      // The place page names kinds of goods, in Norwegian, and counts a producer once per kind.
      seed(db, { id: "lnk-h", name: "Tynsetmarkedet", categories: ["market", "farm-pickup", "reko", "kjøtt", "meat"], city: "Tynset", coord: at(62.28, 10.77) });
      seed(db, { id: "lnk-i", name: "Tynsetkorn", categories: ["grain", "market", "dairy", "ost"], city: "Tynset", coord: at(62.28, 10.77) });
      clearRegistryCaches();
      const tynset = (await get("/tynset")).body;
      const popular = /Populære kategorier her er ([^.<]*)/.exec(tynset)?.[1] ?? "";
      check(popular.split(/, | og /).sort().join() === "kjøtt,korn,meieri", `h21: the popular kinds are goods in Norwegian: ${popular}`);
      seed(db, { id: "lnk-j", name: "Hesseng Sjø", categories: ["sjømat", "seafood", "syltetøy"], city: "Hesseng", coord: at(69.65, 29.85) });
      seed(db, { id: "lnk-k", name: "Hesseng Kai", categories: ["seafood", "other"], city: "Hesseng", coord: at(69.65, 29.85) });
      clearRegistryCaches();
      const hesseng = /Populære kategorier her er ([^.<]*)/.exec((await get("/hesseng")).body)?.[1] ?? "";
      check(hesseng === "sjømat og syltetøy", `h21b: a kind stored in Norwegian counts too, and «other» is none: ${hesseng}`);
      // The labels are for reading. A product named after one of them stays a product, for the cart and the offers.
      check(["Ost", "Kaffe", "Sopp", "Sjokolade", "Kaker", "Øl", "Korn", "Sjømat"].every((w) => !seoMod.isCategoryWord(w)) && ["Kjøtt", "Bakeri", "Syltetøy"].every((w) => seoMod.isCategoryWord(w)),
        "h22b: a new label makes no product name a category word");
      check(seoMod.catLabel("farm-pickup", "no") === "Henting på gården" && seoMod.catLabel("market", "en") === "Market" && seoMod.catLabel("farm-shop", "sv") === "Gårdsbutik", "h22: the ways to sell have labels");

      // A producer hidden from the catalogue is gone from the counts and the list.
      db.prepare("UPDATE agents SET catalog_hidden = 1 WHERE id IN ('lnk-c', 'lnk-d')").run();
      clearRegistryCaches();
      seoMod.__resetPlaceLinkIndexForTesting();
      const after = await get("/bergen");
      check(!after.body.includes('href="/askoy"') && !(await get("/mat/meieri")).body.includes("Askøyost"), "h18: hidden producers and their place are gone from the links and the list");

      // A place name from a producer's profile is text, never markup.
      const evil = `Vik<img src=x>`;
      seed(db, { id: "lnk-x", name: "Vik En", categories: ["eggs"], city: evil, coord: at(61.08, 6.58) });
      seed(db, { id: "lnk-y", name: "Vik To", categories: ["eggs"], city: evil, coord: at(61.08, 6.58) });
      // More producers than one page shows.
      for (let k = 0; k < svc.MAT_NATIONAL_MAX_ROWS; k++) seed(db, { id: `lnk-egg-${k}`, name: `Eggbua nummer ${k}`, categories: ["eggs"], trust: 0.3 });
      // The list is newest first: the rows are made in the same second, also when the clock ticks halfway.
      db.prepare("UPDATE agents SET created_at = '2026-10-20 10:00:00' WHERE id LIKE 'lnk-egg-%'").run();
      clearRegistryCaches();
      const cachedCount = blocks((await get("/kategori")).body)[0].links.find((l) => l.startsWith("/mat/egg "));
      check(cachedCount === "/mat/egg Egg 3", `h23: the links are read from the index kept for ten minutes: ${cachedCount}`);
      const realNow = Date.now;
      Date.now = () => realNow() + 11 * 60_000;
      let fresh: string | undefined;
      try { fresh = blocks((await get("/kategori")).body)[0].links.find((l) => l.startsWith("/mat/egg ")); } finally { Date.now = realNow; }
      const eggs = 3 + 2 + svc.MAT_NATIONAL_MAX_ROWS;
      check(fresh === `/mat/egg Egg ${eggs}`, `h24: and built again after that: ${fresh}`);
      seoMod.__resetPlaceLinkIndexForTesting();
      const many = (await get("/mat/egg")).body;
      check((many.match(/href="\/produsent\//g) ?? []).length >= svc.MAT_NATIONAL_MAX_ROWS && many.includes(`Listen viser ${svc.MAT_NATIONAL_MAX_ROWS} av ${eggs}. Velg fylke for å se flere.`) &&
        !many.includes("Eggbua nummer 99<"), "h25: a long list is cut, and says so");
      const voss = (await get("/voss")).body;
      const vik = /<a href="\/(vik[^"]*)">Vik&lt;img src=x&gt; <small>2<\/small>/.exec(voss)?.[1] ?? "";
      const pages = [voss, (await get(`/${vik}`)).body, (await get(`/mat/egg/${vik}`)).body, many];
      check(vik !== "" && pages.every((b) => b.includes("Vik&lt;img src=x&gt;") && !b.includes("<img src=x>")), `h26: a place name is escaped in the links and the headings: ${vik}`);

      process.env.RFB_STEDSLENKER_ENABLED = "0";
      check((await get("/mat/egg")).body.includes(`Listen viser ${svc.MAT_NATIONAL_MAX_ROWS} av ${eggs}.<`), "h27: without the links the page asks nobody to choose a fylke");
      const off = await get("/bergen");
      check(off.status === 200 && !off.body.includes('class="rl"') && !off.body.includes(".rl a"), "h19: RFB_STEDSLENKER_ENABLED=0 takes the links away, the page stays");
      delete process.env.RFB_STEDSLENKER_ENABLED;
      delete process.env.RFB_MAT_LANDING_ENABLED;
      seoMod.__resetPlaceLinkIndexForTesting();
      const noMat = await get("/bergen");
      check(!(await get("/mat/meieri")).handled && !noMat.body.includes('href="/mat/') && noMat.body.includes("Steder i nærheten"), "h20: with the /mat pages off, no link to them, and the places stay");
      process.env.RFB_MAT_LANDING_ENABLED = "1";
      seoMod.__resetPlaceLinkIndexForTesting();

      // ── (i) slice B9: profiles, the front page and /kategori/<slug> link to the goods pages ──
      const goodsLinks = (html: string) => {
        const m = /<section class="rl rl-varer"><ul>([\s\S]*?)<\/ul><\/section>/.exec(html);
        return m ? [...m[1].matchAll(/<a href="([^"]+)">([^<]*)<\/a>/g)].map((l) => `${l[1]} ${l[2]}`) : [];
      };
      const looks = ["RFB_PROFIL_V2_ENABLED", "RFB_LISTER_V2_ENABLED", "RFB_FORSIDE_V3_ENABLED", "RFB_VARELENKER_ENABLED"] as const;
      const before = looks.map((k) => process.env[k]);
      const profile = "/produsent/fjellost-gard";
      try {
        for (const k of looks) delete process.env[k];
        for (const u of [profile, "/kategori/gardsbutikk"]) {
          const page = await get(u);
          check(page.handled && page.status === 200 && !page.body.includes("rl-varer") && !page.body.includes('href="/mat/'), `i1: switch off, ${u} has no link to a goods page (status ${page.status})`);
        }
        process.env.RFB_VARELENKER_ENABLED = "1";
        for (const look of ["0", "1"]) {
          process.env.RFB_PROFIL_V2_ENABLED = process.env.RFB_LISTER_V2_ENABLED = look;
          const own = goodsLinks((await get(profile)).body);
          check(own.join() === "/mat/meieri/bergen Meieriprodukter i Bergen,/mat/meieri/vestland Meieriprodukter i Vestland", `i2: look ${look}: own goods, own place first, then the fylke: ${own.join()}`);
          const channel = await get("/kategori/gardsbutikk");
          const national = goodsLinks(channel.body);
          check(national.includes("/mat/meieri Meieriprodukter i Norge") && national.includes("/mat/egg Egg i Norge") && !national.some((l) => l.startsWith("/mat/fisk")), `i3: look ${look}: /kategori/<slug> links to the goods pages that exist: ${national.join()}`);
          check(channel.body.includes(".rl a"), `i4: look ${look}: the links have their styles`);
        }
        process.env.RFB_FORSIDE_V3_ENABLED = "1";
        const front = await get("/");
        check(front.status === 200 && front.body.includes('id="v3"') && goodsLinks(front.body).includes("/mat/meieri Meieriprodukter i Norge"), `i5: the front page links to the goods pages: ${front.status} ${goodsLinks(front.body).join()}`);

        // Every link answers 200, and its text is the start of that page's own title.
        const seen = new Set<string>();
        for (const u of [profile, "/produsent/vossabakeren", "/produsent/morgenegg-oslo", "/produsent/eggegarden-oslo", "/produsent/vossaost", "/"]) {
          const links = goodsLinks((await get(u)).body);
          if (u !== "/") check(links.length >= 1 && links.length <= 3, `i6: ${u} has one to three links: ${links.join()}`);
          for (const l of links) seen.add(l);
        }
        for (const l of seen) {
          const [href, ...text] = l.split(" ");
          const target = await get(href);
          check(target.status === 200 && target.body.includes(`<title>${text.join(" ")} — `), `i7: ${href} answers 200 and is called «${text.join(" ")}» (status ${target.status})`);
        }

        check(goodsLinks((await get("/produsent/havfisk-bergen")).body).length === 0, "i8: a producer whose goods have no page gets no block");
        for (const u of [profile, "/kategori/gardsbutikk", "/"]) {
          const en = await get(u, { lang: "en" });
          check(en.status === 200 && !en.body.includes("rl-varer"), `i9: nothing on the English ${u} (status ${en.status})`);
        }
        process.env.RFB_STEDSLENKER_ENABLED = "0";
        check(goodsLinks((await get(profile)).body).length === 0, "i10: RFB_STEDSLENKER_ENABLED=0 takes these links away too");
        delete process.env.RFB_STEDSLENKER_ENABLED;
        delete process.env.RFB_MAT_LANDING_ENABLED;
        seoMod.__resetPlaceLinkIndexForTesting();
        check(!(await get(profile)).body.includes("rl-varer"), "i11: with the /mat pages off, no link to them");
        process.env.RFB_MAT_LANDING_ENABLED = "1";
        seoMod.__resetPlaceLinkIndexForTesting();
      } finally {
        looks.forEach((k, n) => { if (before[n] === undefined) delete process.env[k]; else process.env[k] = before[n]; });
        delete process.env.RFB_STEDSLENKER_ENABLED;
        process.env.RFB_MAT_LANDING_ENABLED = "1";
      }

      // Which pages are chosen, without the database.
      const links = require("../services/rfb-place-links") as typeof import("../services/rfb-place-links");
      const page = (category: string, placeSlug: string) => ({ category: svc.matCategoryBySlug(category)!, placeSlug, placeName: placeSlug, producers: 2 });
      const all = [page("egg", "voss"), page("egg", "vestland"), page("kjott", "vestland"), page("honning", "voss"), page("honning", "vestland"), page("frukt", "voss"), page("egg", "oslo")];
      const pick = (cats: string[], places: string[]) => links.goodsPagesForProducer(all, cats, places).map((g) => `${g.category.slug}/${g.placeSlug}`).join();
      check(pick(["egg", "kjott", "honning", "frukt"], ["voss", "vestland"]) === "egg/voss,kjott/vestland,honning/voss", `i12: one page for each of the goods, at most three: ${pick(["egg", "kjott", "honning", "frukt"], ["voss", "vestland"])}`);
      check(pick(["egg", "fisk"], ["voss", "vestland"]) === "egg/voss,egg/vestland" && pick(["egg"], []) === "" && pick([], ["voss"]) === "", "i13: the fylke fills up; no goods or no place gives no link");
      check(!links.isRfbGoodsLinksEnabled({}) && !links.isRfbGoodsLinksEnabled({ RFB_VARELENKER_ENABLED: "0" }) && links.isRfbGoodsLinksEnabled({ RFB_VARELENKER_ENABLED: "true" }), "i14: off unless switched on");
    }

    // ── (g) wrong host ──
    for (const mod of ["./dental-seo", "./experiences-seo"]) {
      try {
        const other = (require(mod) as any).default;
        const r = await callRoute(other, "/mat/meieri/bergen", { hostname: mod === "./dental-seo" ? "finn-tannlege.com" : "opplevagent.no" });
        check(r.handled && r.status === 404 && !r.body.includes("Fjellost Gard"),
          `${mod} answers /mat/… itself with 404 (handled=${r.handled}, status=${r.status}) — seo.ts is never reached on that host`);
      } catch (e: any) {
        check(false, `${mod}: ${e?.message || e}`);
      }
    }
  } catch (err: any) {
    failed++;
    failures.push(`rfb-mat-landing: unexpected error: ${err?.stack || err}`);
  } finally {
    console.log = prevLog;
    console.warn = prevWarn;
    if (prevFlag === undefined) delete process.env.RFB_MAT_LANDING_ENABLED;
    else process.env.RFB_MAT_LANDING_ENABLED = prevFlag;
    clearRegistryCaches();
    try { (require("./seo") as any).__resetSitemapCacheForTesting(); } catch { /* ignore */ }
    if (prevDb) initMod.__setDbForTesting(prevDb);
    try { delete require.cache[require.resolve("./seo")]; } catch { /* ignore */ }
    try { db.close(); } catch { /* ignore */ }
  }
  return { passed, failed, failures };
}

if (require.main === module) {
  runRfbMatLandingTests({ log: true }).then((r) => {
    console.log(`\nrfb-mat-landing: ${r.passed} passed, ${r.failed} failed`);
    if (r.failed > 0) { console.log(r.failures.join("\n")); process.exit(1); }
    process.exit(0);
  });
}
