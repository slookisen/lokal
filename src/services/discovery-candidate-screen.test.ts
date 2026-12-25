/**
 * discovery-candidate-screen.test.ts — dev-request
 * 2026-11-29-discovery-oftere-og-kravgjennomgang, slice 2a: the server-side
 * pre-screen of the stored discovery candidate lists.
 *
 *   s1 (AK1) screen: website domain / e-mail / name+place hit on an ACTIVE
 *      RFB profile → dublett (+ the profile id and kind); inactive / merged /
 *      other vertical / other place never count; no website → uten_nettside;
 *      otherwise klar
 *   s2 runDiscoveryPrescreen: both sources, unmatched only, stamps one row per
 *      candidate, cap respected (never-screened first), re-run re-stamps
 *   s3 (AK2) GET /admin/discovery/ready-candidates: only klar, oldest first,
 *      both sources, limit default/cap, remaining_klar; a candidate matched
 *      (BM matched_agent_id / Hanen imported_agent_id) or now hitting a new
 *      profile disappears
 *   s4 auth: no key / wrong key → 403, no ADMIN_KEY → 503; repeated limit → 400
 *   s3b the ready list re-screens at most limit + DISCOVERY_READY_STALE_MARGIN rows
 *   s3c (slice 2b) the route serves klar Brreg rows (org_nr, kommunenummer,
 *      website_source), never an unsearched one; a since-registered org
 *      disappears
 *   s5 nightly job: step 2d stamps candidates and reports counts in
 *      report.discovery_prescreen; cap 0 → skipped; an error in the step is
 *      counted and the run still completes
 *   s6 performance: 500 candidates against 5000 active profiles stay well
 *      bounded (profiles read per lookup, and a CPU-time ceiling) and the step yields between batches
 *      (counted in rows per event-loop turn, not in time)
 *
 * Fresh in-memory DB per scenario (pinned + restored).
 * Standalone: npx tsx src/services/discovery-candidate-screen.test.ts
 */

export interface TestSummary {
  passed: number;
  failed: number;
  failures: string[];
}

function callRoute(
  routerInstance: any,
  opts: { url: string; headers: Record<string, string>; query: Record<string, unknown> },
): Promise<{ status: number; body: any }> {
  return new Promise((resolve) => {
    const headers = opts.headers;
    const req: any = {
      method: "GET",
      url: opts.url,
      originalUrl: opts.url,
      query: opts.query,
      headers,
      ip: "127.0.0.1",
      get(name: string) {
        return headers[name.toLowerCase()];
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
    };
    routerInstance.handle(req, res, (err?: any) => resolve({ status: err ? 500 : 404, body: { error: String(err ?? "unmatched") } }));
  });
}

export async function runDiscoveryCandidateScreenTests(opts: { log?: boolean } = {}): Promise<TestSummary> {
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

  try {
    (require("../config/vertical-config") as typeof import("../config/vertical-config")).loadConfigsAtBoot();
  } catch {
    // already loaded by an earlier suite in this process
  }
  const initMod = require("../database/init") as typeof import("../database/init");
  const svc = require("./discovery-candidate-screen") as typeof import("./discovery-candidate-screen");
  const router = (require("../routes/admin-discovery-ready-candidates") as typeof import("../routes/admin-discovery-ready-candidates")).default;
  const job = require("./rfb-enrichment-nightly") as typeof import("./rfb-enrichment-nightly");

  const ENV_KEYS = [
    "ADMIN_KEY",
    "ANALYTICS_ADMIN_KEY",
    "RFB_ENRICHMENT_NIGHTLY_ENABLED",
    "RFB_ENRICHMENT_CAP_URL_CHECK",
    "RFB_ENRICHMENT_CAP_EMAIL_DOMAIN_WEBSITE",
    "RFB_ENRICHMENT_CAP_BRREG",
    "RFB_ENRICHMENT_CAP_BM_SLUGS",
    "RFB_ENRICHMENT_CAP_CONTACT_EXTRACTION",
    "RFB_ENRICHMENT_CAP_CONTENT",
    "RFB_ENRICHMENT_CAP_REVERIFY",
    "RFB_ENRICHMENT_CAP_DISCOVERY_PRESCREEN",
    "RFB_ENRICHMENT_CAP_BRREG_DISCOVERY_PAGES",
    "RFB_ENRICHMENT_CAP_BRREG_WEBSITE_SEARCH",
    "OWNER_AUTO_UPDATES_ENABLED",
  ] as const;
  const prevEnv: Record<string, string | undefined> = {};
  for (const k of ENV_KEYS) prevEnv[k] = process.env[k];
  const key = process.env.ADMIN_KEY || "discovery-screen-test-key";
  for (const k of ENV_KEYS) delete process.env[k];
  process.env.ADMIN_KEY = key;
  const auth = { "x-admin-key": key };

  let db: any = null;
  const scenario = async (label: string, fn: () => Promise<void>) => {
    const restore = initMod.__pinInMemoryDbForTesting();
    db = initMod.getDb();
    try {
      await fn();
    } catch (err: any) {
      failed++;
      failures.push(`${label}: unexpected error: ${err?.stack || err?.message || String(err)}`);
    } finally {
      restore();
      db = null;
    }
  };

  const agent = (
    id: string,
    o: { name: string; city?: string | null; url?: string; email?: string; active?: number; merged?: string | null; vertical?: string; kWebsite?: string },
  ) => {
    db.prepare(
      `INSERT INTO agents (id, name, description, provider, contact_email, url, role, api_key, city, vertical_id, is_active, merged_into)
       VALUES (?, ?, 'test', 'test', ?, ?, 'producer', ?, ?, ?, ?, ?)`,
    ).run(id, o.name, o.email ?? "kontakt@rettfrabonden.com", o.url ?? "", `key-${id}`, o.city ?? null, o.vertical ?? "rfb", o.active ?? 1, o.merged ?? null);
    if (o.kWebsite) db.prepare(`INSERT INTO agent_knowledge (agent_id, website) VALUES (?, ?)`).run(id, o.kWebsite);
  };
  const bm = (slug: string, name: string, city: string | null, website: string | null, firstSeen: string, matched: string | null = null) =>
    db
      .prepare(
        `INSERT INTO bm_unmatched_candidates (slug, name, city, source_url, website, first_seen, last_seen, seen_count, matched_agent_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?)`,
      )
      .run(slug, name, city, `https://bondensmarked.no/produsenter/${slug}`, website, firstSeen, firstSeen, matched);
  const hanen = (name: string, place: string | null, website: string | null, firstSeen: string): number =>
    Number(
      db
        .prepare(
          `INSERT INTO hanen_unmatched_members (parsed_name, parsed_location, parsed_website, source_url, first_seen_at, last_seen_at)
           VALUES (?, ?, ?, 'https://hanen.no/medlemmer', ?, ?)`,
        )
        .run(name, place, website, firstSeen, firstSeen).lastInsertRowid,
    );
  const screenRows = () =>
    db.prepare(`SELECT source, candidate_key, screen_status, screen_match_agent_id, screen_match_kind FROM discovery_candidate_screen ORDER BY source, candidate_key`).all();
  const ready = (query: Record<string, unknown> = {}, headers: Record<string, string> = auth) =>
    callRoute(router, { url: "/ready-candidates", headers, query });

  try {
    // ── s1 screen rules (AK1) ──
    await scenario("s1", async () => {
      agent("a-site", { name: "Fjordnær Sjokolade", city: "Geiranger", url: "https://www.fjordsjokolade.no" });
      agent("a-ksite", { name: "Kunnskap Gard", city: "Ål", url: "https://www.facebook.com/kgard", kWebsite: "https://kunnskapgard.no/" });
      agent("a-mail", { name: "Epost Gard", city: "Bø", email: "Post@EpostGard.no" });
      agent("a-name", { name: "Kjent Gård AS", city: "Bø i Telemark" });
      agent("a-inactive", { name: "Sovende Gård", city: "Lom", url: "https://sovende.no", active: 0 });
      agent("a-merged", { name: "Sammen Gård", city: "Lom", url: "https://sammen.no", merged: "a-site" });
      agent("a-exp", { name: "Opplevelse Gard", city: "Lom", url: "https://opplev.no", vertical: "experiences" });
      const s = (c: { name: string; place: string | null; website: string | null; email?: string | null }) => {
        const r = svc.screenDiscoveryCandidate(db, c);
        return [r.status, r.matchAgentId, r.matchKind];
      };
      assertEq(s({ name: "Geiranger Sjokolade AS", place: "Stranda", website: "https://fjordsjokolade.no/om" }), ["dublett", "a-site", "website_domain"], "s1: same website domain (www/deep path) → dublett website_domain");
      assertEq(s({ name: "Annen", place: "Ål", website: "http://kunnskapgard.no" }), ["dublett", "a-ksite", "website_domain"], "s1: agent_knowledge.website domain → dublett");
      assertEq(s({ name: "Ny Gard", place: "Voss", website: "https://nygard.no", email: " post@epostgard.no " }), ["dublett", "a-mail", "email"], "s1: e-mail (case/space-insensitive) → dublett email");
      assertEq(s({ name: "Kjent Gard", place: "Bø", website: "https://kjentgard-ny.no" }), ["dublett", "a-name", "name_place"], "s1: name variant + same place («Bø» vs «Bø i Telemark») → dublett name_place");
      assertEq(s({ name: "Kjent Gard", place: "Bø", website: null }), ["dublett", "a-name", "name_place"], "s1: a duplicate without website is dublett, not uten_nettside");
      assertEq(s({ name: "Kjent Gard", place: "Voss", website: "https://kjentvoss.no" }), ["klar", null, null], "s1: same name, other place → klar");
      agent("a-short", { name: "Kort Sted Gard", city: "Lom" });
      assertEq(s({ name: "Kort Sted Gard", place: "Lom i Gudbrandsdalen, Innlandet", website: "https://kortsted.no" }), ["dublett", "a-short", "name_place"], "s1: prefix rule works the other way too (candidate place longer than profile place)");
      agent("a-lefse", { name: "Lefsebua — Verdal", city: "Verdal" });
      agent("a-kraft", { name: "Superkraftmat — Nes på Hedmarken", city: "" });
      assertEq(s({ name: "Lefsebua", place: "Verdal", website: "https://ny-lefse.no" }), ["dublett", "a-lefse", "name_place"], "s1: the profile has its place behind the name → dublett name_place");
      assertEq(s({ name: "Superkraftmat", place: "Nes på Hedmarken", website: "https://ny-kraft.no" }), ["dublett", "a-kraft", "name_place"], "s1: also a profile without a city");
      assertEq(s({ name: "Lefsebua — Verdal", place: null, website: "https://ny-lefse.no" }), ["dublett", "a-lefse", "name_place"], "s1: a candidate without a place, but with one behind its name");
      assertEq(s({ name: "Lefsebua", place: "Sortland", website: "https://ny-lefse.no" }), ["klar", null, null], "s1: the same name in another place is another producer");
      assertEq(s({ name: "Lefsebua", place: null, website: "https://ny-lefse.no" }), ["klar", null, null], "s1: a name without any place says nothing");
      assertEq(s({ name: "Kort Sted Gard", place: "Lomen", website: "https://kortsted.no" }), ["klar", null, null], "s1: a place that only shares a letter prefix («Lomen» vs «Lom») is not the same place");
      assertEq(s({ name: "Kjent Gard", place: null, website: "https://kjentvoss.no" }), ["klar", null, null], "s1: no place → no name+place match");
      assertEq(s({ name: "Sovende Gård", place: "Lom", website: "https://sovende.no" }), ["klar", null, null], "s1: inactive profile never counts");
      assertEq(s({ name: "Sammen Gård", place: "Lom", website: "https://sammen.no" }), ["klar", null, null], "s1: merged profile never counts");
      assertEq(s({ name: "Opplevelse Gard", place: "Lom", website: "https://opplev.no" }), ["klar", null, null], "s1: other vertical never counts");
      assertEq(s({ name: "Helt Ny Gard", place: "Voss", website: null }), ["uten_nettside", null, null], "s1: no website → uten_nettside");
      assertEq(s({ name: "Helt Ny Gard", place: "Voss", website: "   " }), ["uten_nettside", null, null], "s1: blank website → uten_nettside");
      assertEq(s({ name: "Helt Ny Gard", place: "Voss", website: "https://www.facebook.com/heltny" }), ["klar", null, null], "s1: a hosted-platform website is no domain key → klar");
      assertEq(s({ name: "Helt Ny Gard", place: "Voss", website: "https://heltnygard.no" }), ["klar", null, null], "s1: new candidate with website → klar");
    });

    // ── s2 runDiscoveryPrescreen ──
    await scenario("s2", async () => {
      agent("a-site", { name: "Fjordnær Sjokolade", city: "Geiranger", url: "https://fjordsjokolade.no" });
      bm("bm-klar", "Nyhage Gård", "Voss", "https://nyhage.no", "2026-11-01T00:00:00.000Z");
      bm("bm-dup", "Fjord Butikk", "Stranda", "https://www.fjordsjokolade.no", "2026-11-02T00:00:00.000Z");
      bm("bm-nosite", "Uten Side", "Voss", null, "2026-11-03T00:00:00.000Z");
      bm("bm-matched", "Matchet", "Voss", "https://matchet.no", "2026-10-01T00:00:00.000Z", "a-site");
      const h1 = hanen("Hanen Klar", "Lom", "https://hanenklar.no", "2026-10-15 10:00:00");
      const h2 = hanen("Hanen Importert", "Lom", "https://hanenimp.no", "2026-10-16 10:00:00");
      db.prepare(`UPDATE hanen_unmatched_members SET imported_agent_id = 'a-imp' WHERE id = ?`).run(h2);
      const r = await svc.runDiscoveryPrescreen(db, { cap: 500, now: new Date("2026-11-30T00:20:00Z") });
      assertEq([r.selected, r.screened, r.klar, r.dublett, r.uten_nettside, r.errors, r.unscreened_left], [4, 4, 2, 1, 1, 0, 0], "s2: unmatched candidates of both sources screened, counts by status");
      assertEq(screenRows(), [
        { source: "bondens_marked", candidate_key: "bm-dup", screen_status: "dublett", screen_match_agent_id: "a-site", screen_match_kind: "website_domain" },
        { source: "bondens_marked", candidate_key: "bm-klar", screen_status: "klar", screen_match_agent_id: null, screen_match_kind: null },
        { source: "bondens_marked", candidate_key: "bm-nosite", screen_status: "uten_nettside", screen_match_agent_id: null, screen_match_kind: null },
        { source: "hanen", candidate_key: String(h1), screen_status: "klar", screen_match_agent_id: null, screen_match_kind: null },
      ], "s2: one stored row per unmatched candidate; matched BM / imported Hanen rows are not screened");
      db.exec(`DELETE FROM discovery_candidate_screen`);
      const c = await svc.runDiscoveryPrescreen(db, { cap: 2, now: new Date("2026-11-30T00:20:00Z") });
      assertEq([c.selected, c.screened, c.unscreened_left], [2, 2, 2], "s2: the cap bounds a run; unscreened_left counts the rest");
      const c2 = await svc.runDiscoveryPrescreen(db, { cap: 2, now: new Date("2026-12-01T00:20:00Z") });
      assertEq([c2.screened, c2.unscreened_left, (screenRows() as unknown[]).length], [2, 0, 4], "s2: the next run takes the never-screened ones first");
      agent("a-new", { name: "Nyhage Gård", city: "Voss" });
      const c3 = await svc.runDiscoveryPrescreen(db, { cap: 500, now: new Date("2026-12-02T00:20:00Z") });
      const klarRow = (screenRows() as any[]).find((x) => x.candidate_key === "bm-klar");
      assertEq([c3.screened, klarRow.screen_status, klarRow.screen_match_agent_id], [4, "dublett", "a-new"], "s2: a re-run re-stamps: a new profile turns klar into dublett");
      db.exec(`DROP TABLE hanen_unmatched_members`);
      const bad = await svc.runDiscoveryPrescreen(db, { cap: 500, now: new Date() });
      assertEq([bad.errors > 0, typeof bad.error], [true, "string"], "s2: a DB error is reported, never thrown");
    });

    // ── s3 GET /ready-candidates (AK2) ──
    await scenario("s3", async () => {
      agent("a-site", { name: "Fjordnær Sjokolade", city: "Geiranger", url: "https://fjordsjokolade.no" });
      bm("bm-new", "Nyeste Gård", "Voss", "https://nyeste.no", "2026-11-20T00:00:00.000Z");
      bm("bm-old", "Eldste Gård", "Voss", "https://eldste.no", "2026-09-01T00:00:00.000Z");
      bm("bm-dup", "Fjord Butikk", "Stranda", "https://fjordsjokolade.no", "2026-08-01T00:00:00.000Z");
      bm("bm-nosite", "Uten Side", "Voss", null, "2026-08-02T00:00:00.000Z");
      const h = hanen("Hanen Midt", "Lom", "https://hanenmidt.no", "2026-10-01 12:00:00");
      bm("bm-unscreened", "Ikke Screenet", "Voss", "https://ikkescreenet.no", "2026-07-01T00:00:00.000Z");
      await svc.runDiscoveryPrescreen(db, { cap: 500, now: new Date("2026-11-30T00:20:00Z") });
      db.prepare(`DELETE FROM discovery_candidate_screen WHERE candidate_key = 'bm-unscreened'`).run();

      const r = await ready();
      assertEq([r.status, r.body?.success, r.body?.limit, r.body?.remaining_klar], [200, true, 50, 3], "s3: 200, default limit 50, remaining_klar counts the klar ones");
      assertEq(r.body?.candidates?.map((c: any) => [c.source, c.candidate_key]), [
        ["bondens_marked", "bm-old"], ["hanen", String(h)], ["bondens_marked", "bm-new"],
      ], "s3: only klar (no dublett / uten_nettside / unscreened), oldest first_seen first, both sources");
      assertEq(r.body?.candidates?.[1], {
        source: "hanen", candidate_key: String(h), name: "Hanen Midt", place: "Lom", website: "https://hanenmidt.no",
        website_source: "listing", org_nr: null, kommunenummer: null, nace_code: null, direct_sales: null, activity: null,
        source_url: "https://hanen.no/medlemmer", first_seen: "2026-10-01T12:00:00Z", screened_at: "2026-11-30T00:20:00.000Z",
      }, "s3: a row carries source, name, place, website (+ its source), org_nr/kommunenummer/nace_code/direct_sales/activity (Brreg only), source page, first_seen, screened_at");
      const one = await ready({ limit: "1" });
      assertEq([one.body?.limit, one.body?.candidates?.length, one.body?.remaining_klar], [1, 1, 3], "s3: limit applies; remaining_klar is the whole klar list");
      assertEq((await ready({ limit: "99999" })).body?.limit, 2000, "s3: limit hard cap 2000");
      assertEq((await ready({ limit: "abc" })).body?.limit, 50, "s3: junk limit → 50");
      assertEq((await ready({ limit: "0" })).body?.limit, 50, "s3: limit 0 → 50");

      db.prepare(`UPDATE bm_unmatched_candidates SET matched_agent_id = 'a-x', matched_at = 't', matched_via = 'profile' WHERE slug = 'bm-old'`).run();
      db.prepare(`UPDATE hanen_unmatched_members SET imported_agent_id = 'a-h' WHERE id = ?`).run(h);
      const after = await ready();
      assertEq([after.body?.candidates?.map((c: any) => c.candidate_key), after.body?.remaining_klar], [["bm-new"], 1], "s3: a matched BM row and an imported Hanen row disappear");
      agent("a-registered", { name: "Nyeste Gård", city: "Voss", url: "https://nyeste.no" });
      const reg = await ready();
      assertEq([reg.body?.candidates, reg.body?.remaining_klar], [[], 0], "s3: a candidate registered since the last screen (now a profile) disappears at once");
    });

    // ── s3b the ready list re-screens a bounded window ──
    await scenario("s3b", async () => {
      const margin = svc.DISCOVERY_READY_STALE_MARGIN;
      // margin + 5 klar rows first in line that turn stale (a profile now has their domain), then 3 fresh ones.
      const ins = db.prepare(
        `INSERT INTO agents (id, name, description, provider, contact_email, url, role, api_key, city, vertical_id, is_active, merged_into)
         VALUES (?, ?, 'test', 'test', 'kontakt@rettfrabonden.com', ?, 'producer', ?, 'Voss', 'rfb', 1, NULL)`,
      );
      for (let i = 0; i < margin + 5; i++) bm(`st-${String(i).padStart(4, "0")}`, `Stale ${i}`, "Oslo", `https://stale${i}.no`, "2026-01-01T00:00:00.000Z");
      for (let i = 0; i < 3; i++) bm(`fr-${i}`, `Fresh ${i}`, "Oslo", `https://fresh${i}.no`, "2026-06-01T00:00:00.000Z");
      await svc.runDiscoveryPrescreen(db, { cap: 5000, now: new Date("2026-11-30T00:20:00Z") });
      db.transaction(() => {
        for (let i = 0; i < margin + 5; i++) ins.run(`p-st-${i}`, `Profil ${i}`, `https://stale${i}.no`, `k-st-${i}`);
      })();
      const r = await svc.listDiscoveryReadyCandidates(db, 1);
      assertEq([r.candidates.length, r.remaining_klar], [0, margin + 8 - (margin + 1)],
        "s3b: at most limit + margin rows are re-screened per call; stale ones inside the window are subtracted from remaining_klar");
      const r2 = await svc.listDiscoveryReadyCandidates(db, 10);
      assertEq([r2.candidates.map((c) => c.candidate_key), r2.remaining_klar], [["fr-0", "fr-1", "fr-2"], 3],
        "s3b: a wider window reaches the fresh rows behind the stale ones");
    });

    // ── s3c GET /ready-candidates with Brreg rows (slice 2b, AK2) ──
    await scenario("s3c", async () => {
      const brreg = (orgnr: string, name: string, status: string, hjemmeside: string | null, found: string | null, firstSeen: string) =>
        db
          .prepare(
            `INSERT INTO brreg_discovery_candidates
               (orgnr, name, brreg_navn, poststed, kommune, kommunenummer, brreg_hjemmeside, website_search_status, found_website, first_seen_at, last_seen_at)
             VALUES (?, ?, ?, 'Vik', 'Vik', '4640', ?, ?, ?, ?, ?)`,
          )
          .run(orgnr, name, name.toUpperCase(), hjemmeside, status, found, firstSeen, firstSeen);
      bm("bm-klar", "Nyhage Gård", "Voss", "https://nyhage.no", "2026-11-01T00:00:00.000Z");
      brreg("960000001", "Brreg Side", "not_needed", "https://brregside.no", null, "2026-10-01T00:00:00.000Z");
      brreg("960000002", "Brreg Funnet", "found", null, "https://brregfunnet.no", "2026-12-01T00:00:00.000Z");
      brreg("960000003", "Brreg Ikke Sokt", "pending", null, null, "2026-09-01T00:00:00.000Z");
      await svc.runDiscoveryPrescreen(db, { cap: 500, now: new Date("2026-11-30T00:20:00Z") });
      const r = await ready();
      assertEq(r.body?.candidates?.map((c: any) => [c.source, c.candidate_key, c.website_source, c.org_nr, c.kommunenummer]), [
        ["bondens_marked", "bm-klar", "listing", null, null],
        ["brreg", "960000001", "brreg", "960000001", "4640"],
        ["brreg", "960000002", "search", "960000002", "4640"],
      ], "s3c: the route serves klar Brreg rows after the lists (their own text does not say direct sales), never an unsearched one");
      agent("a-reg", { name: "Annet Navn", city: "Oslo" });
      db.prepare(`UPDATE agents SET org_nr = '960000002' WHERE id = 'a-reg'`).run();
      const after = await ready();
      assertEq([after.body?.candidates?.map((c: any) => c.candidate_key), after.body?.remaining_klar], [["bm-klar", "960000001"], 2],
        "s3c: a Brreg org registered since (its org.nr on an active profile) disappears from the route at once");
    });

    // ── s6 performance: 500 candidates against 5000 active profiles ──
    await scenario("s6", async () => {
      const CEILING_MS = 10_000;
      const cpuMs = (since: NodeJS.CpuUsage): number => {
        const u = process.cpuUsage(since);
        return Math.round((u.user + u.system) / 1000);
      };
      const ins = db.prepare(
        `INSERT INTO agents (id, name, description, provider, contact_email, url, role, api_key, city, vertical_id, is_active, merged_into)
         VALUES (?, ?, 'test', 'test', 'kontakt@rettfrabonden.com', ?, 'producer', ?, ?, 'rfb', 1, NULL)`,
      );
      db.transaction(() => {
        for (let i = 0; i < 5000; i++) ins.run(`perf-${i}`, `Produsent Gard ${i} Mat`, `https://perf${i}.no`, `k-perf-${i}`, `Sted${i % 300}`);
        for (let i = 0; i < 500; i++) bm(`perf-c-${i}`, `Kandidat Gard ${i}`, `Sted${i % 300}`, `https://kand${i}.no`, "2026-01-01T00:00:00.000Z");
      })();
      // One known name+place hit, so the benchmark also exercises the matching path.
      bm("perf-hit", "Produsent Gard 7 Mat", "Sted7", "https://ny-perf7.no", "2026-01-02T00:00:00.000Z");
      // The yield check counts rows, not time: a wall-clock gap went red on a
      // slow runner (lokal#1891: 1287 ms where 1000 ms was allowed, 81 ms
      // locally). On every event-loop turn, how many rows were stamped since
      // the previous turn?
      const stamped = () => (db.prepare(`SELECT COUNT(*) AS n FROM discovery_candidate_screen`).get() as { n: number }).n;
      svc.ensureDiscoveryCandidateScreenTable(db);
      const perTurn: number[] = [];
      let seen = stamped();
      const countTurn = () => {
        const n = stamped();
        if (n > seen) perTurn.push(n - seen);
        seen = n;
      };
      let watching = true;
      const watch = () => {
        if (!watching) return;
        countTurn();
        setImmediate(watch);
      };
      setImmediate(watch);
      const c0 = process.cpuUsage();
      const r = await svc.runDiscoveryPrescreen(db, { cap: 501, now: new Date("2026-11-30T00:20:00Z") });
      const ms = cpuMs(c0);
      watching = false;
      countTurn(); // the last batch
      const hit = db.prepare(`SELECT screen_status, screen_match_agent_id FROM discovery_candidate_screen WHERE candidate_key = 'perf-hit'`).get();
      assertEq([r.screened, r.klar, r.dublett, hit], [501, 500, 1, { screen_status: "dublett", screen_match_agent_id: "perf-7" }], "s6: 501 candidates screened against 5000 profiles, one name+place hit");
      if (log) console.log(`  [s6] prescreen 501 × 5000: ${ms} ms, rows per event-loop turn ${perTurn.join("/")}`);
      // Was ~14 s on a dev box before the place-grouped index. What the index
      // saves is counted: how many profiles does one lookup read? The time
      // limits are only a ceiling, in CPU time, so a busy machine passes.
      let read = 0;
      const index = svc.loadActiveProfileNameIndex(db);
      const byPlaceToken: typeof index.byPlaceToken = new Map();
      for (const [tok, group] of index.byPlaceToken) {
        byPlaceToken.set(tok, group.map((e) => Object.defineProperty({ ...e }, "placeKey", { get: () => (read++, e.placeKey) })));
      }
      const found = svc.findNamePlaceMatch({ ...index, byPlaceToken }, "Produsent Gard 7 Mat", "Sted7");
      assertEq([found, read > 0 && read <= 50], ["perf-7", true], `s6: a name+place lookup reads only the profiles of that place (${read} of 5000, 50 allowed)`);
      assertEq(ms < CEILING_MS, true, `s6: screening 500 candidates against 5000 profiles stays well bounded (${ms} ms CPU < ${CEILING_MS} ms)`);
      const MOST_ROWS = 50; // the step yields every 25 rows; fixed here so that a raised constant is caught too
      const most = Math.max(...perTurn);
      assertEq([perTurn.reduce((x, y) => x + y, 0), most <= MOST_ROWS], [501, true], `s6: the step yields to the event loop between batches (at most ${most} of 501 rows in one turn, ${MOST_ROWS} allowed)`);
      const c1 = process.cpuUsage();
      const l = await svc.listDiscoveryReadyCandidates(db, 500);
      const lms = cpuMs(c1);
      assertEq([l.candidates.length, lms < CEILING_MS], [500, true], `s6: ready list with limit 500 stays well bounded (${lms} ms CPU < ${CEILING_MS} ms)`);
    });

    // ── s4 auth + params ──
    await scenario("s4", async () => {
      assertEq((await ready({}, {})).status, 403, "s4: no admin key → 403");
      assertEq((await ready({}, { "x-admin-key": "wrong" })).status, 403, "s4: wrong admin key → 403");
      assertEq((await ready({ limit: ["1", "2"] })).status, 400, "s4: repeated limit → 400");
      delete process.env.ADMIN_KEY;
      try {
        assertEq((await ready({}, auth)).status, 503, "s4: admin not configured → 503");
      } finally {
        process.env.ADMIN_KEY = key;
      }
    });

    // ── s5 nightly job step 2d ──
    const CAPS_ZERO = {
      RFB_ENRICHMENT_NIGHTLY_ENABLED: "1",
      RFB_ENRICHMENT_CAP_URL_CHECK: "0",
      RFB_ENRICHMENT_CAP_EMAIL_DOMAIN_WEBSITE: "0",
      RFB_ENRICHMENT_CAP_BRREG: "0",
      RFB_ENRICHMENT_CAP_BM_SLUGS: "0",
      RFB_ENRICHMENT_CAP_CONTACT_EXTRACTION: "0",
      RFB_ENRICHMENT_CAP_CONTENT: "0",
      RFB_ENRICHMENT_CAP_REVERIFY: "0",
      // slice 2b's Brreg steps make external HTTP: off in these scenarios.
      RFB_ENRICHMENT_CAP_BRREG_DISCOVERY_PAGES: "0",
      RFB_ENRICHMENT_CAP_BRREG_WEBSITE_SEARCH: "0",
    };
    const NIGHT = new Date("2026-11-30T00:10:00Z");
    const run = () => {
      job.__resetRfbEnrichmentRunInFlightForTesting();
      return job.runRfbEnrichmentNightly({ apply: true, trigger: "manual", now: NIGHT, deps: { executors: {} } });
    };
    await scenario("s5", async () => {
      Object.assign(process.env, CAPS_ZERO);
      bm("bm-klar", "Nyhage Gård", "Voss", "https://nyhage.no", "2026-11-01T00:00:00.000Z");
      hanen("Hanen Uten", "Lom", null, "2026-10-15 10:00:00");
      const r = await run();
      const p = r.discovery_prescreen;
      assertEq([r.skipped_reason, p?.skipped_reason, p?.cap, p?.screened, p?.klar, p?.uten_nettside, p?.errors], [null, null, 500, 2, 1, 1, 0], "s5: step 2d runs in the nightly job (default cap 500) and reports counts");
      assertEq((screenRows() as unknown[]).length, 2, "s5: candidates stamped by the nightly job");
    });
    await scenario("s5 cap zero", async () => {
      Object.assign(process.env, CAPS_ZERO, { RFB_ENRICHMENT_CAP_DISCOVERY_PRESCREEN: "0" });
      bm("bm-klar", "Nyhage Gård", "Voss", "https://nyhage.no", "2026-11-01T00:00:00.000Z");
      const r = await run();
      assertEq([r.discovery_prescreen?.skipped_reason, r.discovery_prescreen?.screened, (screenRows() as unknown[]).length], ["cap_zero", 0, 0], "s5: cap 0 turns the step off");
      delete process.env.RFB_ENRICHMENT_CAP_DISCOVERY_PRESCREEN;
    });
    await scenario("s5 fail-soft", async () => {
      Object.assign(process.env, CAPS_ZERO);
      db.exec(`DROP TABLE hanen_unmatched_members`);
      const r = await run();
      assertEq([r.skipped_reason, r.lock.released, r.envelope_recorded, (r.discovery_prescreen?.errors ?? 0) > 0, r.steps.length],
        [null, true, true, true, 7], "s5: an error in step 2d is counted; the run still finishes every step and records its envelope");
    });
  } finally {
    for (const k of ENV_KEYS) {
      if (prevEnv[k] === undefined) delete process.env[k];
      else process.env[k] = prevEnv[k];
    }
  }

  return { passed, failed, failures };
}

if (require.main === module) {
  runDiscoveryCandidateScreenTests({ log: true }).then((s) => {
    console.log(`\n${s.passed} passed, ${s.failed} failed`);
    // The nightly module keeps timers alive; exit explicitly when standalone.
    process.exit(s.failed > 0 ? 1 : 0);
  });
}
