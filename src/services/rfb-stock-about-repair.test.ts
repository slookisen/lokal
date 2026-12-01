/**
 * rfb-stock-about-repair.test.ts — A2A dev-request 2026-11-30-rfb-gammelt-
 * lager-om-oss-og-telefon-repareres, spec point 4 (AK2): a stored `about` the
 * stock count judged a `mismatch` is repaired by the nightly content step.
 *
 *   (a) selection: a mismatch row is taken by content_refresh FIRST (ahead of
 *       an older tier-1 thin row, within the cap); a contacted-only mismatch
 *       row is added for content_refresh alone; a stale hash / repaired /
 *       match row is not;
 *   (d) an owner-claimed or curated-locked mismatch profile is never taken;
 *   (e) a qualified profile without a mismatch is not newly taken;
 *   (f) every other step selects exactly the same rows with or without the
 *       stock rows;
 *   (b) through the real executor (fetch + about judges stubbed): the
 *       mismatched homepage-sourced about is replaced when the candidate
 *       passes the write checks; the stock row is kept and marked repaired;
 *   (c) the judges turn the candidate down → nothing written, the row waits
 *       with its reason, counted in GET /admin/rfb-stock-field-check; the
 *       retry window holds it the next night;
 *   (g) canCorrectFactualField: the mismatch rule is about-only, never over an
 *       owner-attested value, an unverified site or a curated lock; without
 *       it a homepage-sourced about is not replaced.
 *
 * Exported runRfbStockAboutRepairTests({log}) -> Promise<TestSummary>; wired
 * into tests/test.ts. Standalone: npx tsx src/services/rfb-stock-about-repair.test.ts
 */

export interface TestSummary {
  passed: number;
  failed: number;
  failures: string[];
}

function callRoute(router: any, url: string, headers: Record<string, string>): Promise<{ status: number; body: any }> {
  return new Promise((resolve) => {
    const req: any = {
      method: "GET", url, originalUrl: url, path: url, query: {}, headers, body: {}, ip: "127.0.0.1",
      get(name: string) { return headers[name.toLowerCase()]; },
    };
    const res: any = {
      statusCode: 200,
      status(code: number) { this.statusCode = code; return this; },
      json(payload: any) { resolve({ status: this.statusCode, body: payload }); return this; },
    };
    router.handle(req, res, (err?: any) => resolve({ status: err ? 500 : 404, body: { error: String(err ?? "unmatched") } }));
  });
}

const ENV_KEYS = [
  "RFB_ENRICHMENT_NIGHTLY_ENABLED",
  "RFB_ENRICHMENT_CAP_URL_CHECK",
  "RFB_ENRICHMENT_CAP_EMAIL_DOMAIN_WEBSITE",
  "RFB_ENRICHMENT_CAP_BRREG",
  "RFB_ENRICHMENT_CAP_BM_SLUGS",
  "RFB_ENRICHMENT_CAP_CONTACT_EXTRACTION",
  "RFB_ENRICHMENT_CAP_CONTENT",
  "RFB_ENRICHMENT_CAP_REVERIFY",
  "RFB_ENRICHMENT_CLAIM_PRIORITY_ENABLED",
  "ENRICHMENT_ABOUT_PAGE_ENABLED",
  "ANTHROPIC_API_KEY",
] as const;

const OLD_ABOUT =
  "Vi er et bakeri i Bergen som lager surdeigsbrød og kanelboller hver dag, og selger kaffe i kafeen vår ved torget.";
const REAL3 = JSON.stringify([{ name: "Lammepølse" }, { name: "Spekeskinke" }, { name: "Eplemost" }]);
const PAGE =
  `<html><head><title>Grønt Gård</title></head><body><h1>Grønt Gård</h1>` +
  `<p>Vi selger grønnsaker, honning og lammekjøtt rett fra gården.</p></body></html>`;

export async function runRfbStockAboutRepairTests(opts: { log?: boolean } = {}): Promise<TestSummary> {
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
  const assertTrue = (cond: boolean, label: string) => assertEq(cond, true, label);

  try {
    (require("../config/vertical-config") as typeof import("../config/vertical-config")).loadConfigsAtBoot();
  } catch {
    /* already loaded */
  }
  const initMod = require("../database/init") as typeof import("../database/init");
  const job = require("./rfb-enrichment-nightly") as typeof import("./rfb-enrichment-nightly");
  const repair = require("./rfb-stock-about-repair") as typeof import("./rfb-stock-about-repair");
  const knowledge = require("../routes/admin-knowledge") as typeof import("../routes/admin-knowledge");
  const stockRoute = require("../routes/admin-rfb-stock-field-check") as typeof import("../routes/admin-rfb-stock-field-check");

  const prevEnv: Record<string, string | undefined> = {};
  for (const k of ENV_KEYS) prevEnv[k] = process.env[k];
  const prevAdminKey = process.env.ADMIN_KEY;
  const testKey = process.env.ADMIN_KEY || "rfb-stock-about-repair-test-key";
  process.env.ADMIN_KEY = testKey;
  const prevFetch = globalThis.fetch;
  const setEnv = (values: Record<string, string>) => {
    for (const k of ENV_KEYS) delete process.env[k];
    for (const [k, v] of Object.entries(values)) process.env[k] = v;
  };
  const CAPS_CONTENT_ONLY = {
    RFB_ENRICHMENT_NIGHTLY_ENABLED: "1",
    RFB_ENRICHMENT_CAP_URL_CHECK: "0",
    RFB_ENRICHMENT_CAP_EMAIL_DOMAIN_WEBSITE: "0",
    RFB_ENRICHMENT_CAP_BRREG: "0",
    RFB_ENRICHMENT_CAP_BM_SLUGS: "0",
    RFB_ENRICHMENT_CAP_CONTACT_EXTRACTION: "0",
    RFB_ENRICHMENT_CAP_CONTENT: "10",
    RFB_ENRICHMENT_CAP_REVERIFY: "0",
  };

  let db: any = null;
  async function withDb(label: string, fn: () => Promise<void>): Promise<void> {
    const restore = initMod.__pinInMemoryDbForTesting();
    db = initMod.getDb();
    try {
      await fn();
    } catch (err) {
      failed++;
      failures.push(`${label}: unexpected error: ${err instanceof Error ? err.stack || err.message : String(err)}`);
    } finally {
      (globalThis as any).fetch = prevFetch;
      knowledge.__setHcrAboutJudgesForTesting(null);
      restore();
      db = null;
    }
  }

  let seq = 0;
  const hp = (v: string) => [{ source_type: "website_homepage", value: v, fetched_at: "2026-01-01T00:00:00.000Z", source_url: "https://x.no" }];
  /** A content-qualified, uncontacted RFB producer whose about is homepage-sourced (old) and categories corroborated. */
  function seed(
    id: string,
    o: { about?: string; products?: string; claimed_at?: string; curated?: string; email?: string; name?: string; prov?: Record<string, unknown>; site?: string; description?: string } = {},
  ): void {
    seq++;
    const about = o.about ?? OLD_ABOUT;
    db.prepare(
      `INSERT INTO agents (id, name, description, provider, contact_email, url, role, api_key, created_at, categories${o.claimed_at ? ", claimed_at" : ""})
       VALUES (?, ?, ?, 'test', '', '', 'producer', ?, ?, ?${o.claimed_at ? ", ?" : ""})`,
    ).run(
      id, o.name ?? `Gård ${id}`, o.description ?? "test", `key-${id}`, `2026-01-01 00:00:${String(seq).padStart(2, "0")}`, JSON.stringify(["vegetables"]),
      ...(o.claimed_at ? [o.claimed_at] : []),
    );
    const prov = o.prov ?? { about: hp(about), description: hp(about), categories: hp("vegetables") };
    db.prepare(
      `INSERT INTO agent_knowledge (agent_id, verification_status, website, email, about, products, url_last_status, url_last_probed, field_provenance, curated_fields)
       VALUES (?, 'pending_verify', ?, ?, ?, ?, 200, '2026-10-11T00:00:00Z', ?, ?)`,
    ).run(id, o.site ?? `https://${id}.no`, o.email ?? `post@${id}.no`, about, o.products ?? REAL3, JSON.stringify(prov), o.curated ?? "{}");
  }
  function stock(id: string, outcome: "match" | "mismatch" | "unverifiable", value: string, repairStatus: string | null = null): void {
    db.prepare(
      `INSERT INTO rfb_stock_field_checks (agent_id, field_name, selection_reason, outcome, mismatch_kind, judge, value_hash, run_id, checked_at, repair_status)
       VALUES (?, 'about', 'old_source', ?, ?, 'llm', ?, 'seed', '2026-11-30T03:00:00Z', ?)`,
    ).run(id, outcome, outcome === "mismatch" ? "other" : null, repair.stockValueHash(value), repairStatus);
  }
  const stockRow = (id: string) =>
    db.prepare(`SELECT outcome, repair_status, repair_reason, repair_attempts, repaired_at FROM rfb_stock_field_checks WHERE agent_id = ? AND field_name = 'about'`).get(id);
  const aboutOf = (id: string) => (db.prepare(`SELECT about FROM agent_knowledge WHERE agent_id = ?`).get(id) as { about: string }).about;

  const NIGHT = new Date("2026-12-02T00:10:00Z");

  try {
    // ── (a)(d)(e)(f) selection ────────────────────────────────────────────
    await withDb("a", async () => {
      setEnv({ ...CAPS_CONTENT_ONLY, RFB_ENRICHMENT_CAP_CONTENT: "3", RFB_ENRICHMENT_CAP_URL_CHECK: "10", RFB_ENRICHMENT_CAP_REVERIFY: "10" });
      // Thin tier-1 rows first in cohort order (oldest): without the rank they would be taken first.
      seed("thin-1", { about: "", products: "[]" });
      seed("thin-2", { about: "", products: "[]" });
      seed("qual"); // qualified, no stock row (e)
      seed("qual-match"); stock("qual-match", "match", OLD_ABOUT);
      seed("mm-stale"); stock("mm-stale", "mismatch", "a different text that was checked earlier");
      seed("mm-repaired"); stock("mm-repaired", "mismatch", OLD_ABOUT, "repaired");
      seed("mm-customer", { claimed_at: "2026-05-01T00:00:00Z" }); stock("mm-customer", "mismatch", OLD_ABOUT);
      seed("mm-curated", { curated: JSON.stringify({ about: true }) }); stock("mm-curated", "mismatch", OLD_ABOUT);
      seed("mm-qual"); stock("mm-qual", "mismatch", OLD_ABOUT);
      seed("mm-contacted"); stock("mm-contacted", "mismatch", OLD_ABOUT);
      seed("mm-fb", { site: "https://www.facebook.com/mm-fb" }); stock("mm-fb", "mismatch", OLD_ABOUT);
      db.prepare(`INSERT INTO outreach_sent_log (agent_id, recipient_email, channel, message_id, notes, vertical_id) VALUES ('mm-contacted', 'post@mm-contacted.no', 'email', 'm-1', 'test', 'rfb')`).run();

      const p = await job.buildRfbEnrichmentPreview(db, NIGHT);
      const cr = p.steps.find((s) => s.step === "content_refresh")!;
      assertEq(cr.selected_ids, ["mm-qual", "mm-contacted", "thin-1"], "a1: mismatch rows are taken first (ahead of older tier-1 thin rows), within the cap of 3");
      assertEq(cr.about_mismatch, { eligible: 2, selected: 2 }, "a1: preview counts the about-mismatch rows");
      assertEq(cr.eligible, 4, "a2/e: eligible = 2 mismatch + 2 thin; qual / qual-match / stale / repaired / customer / curated are not");
      assertEq(cr.skipped, { skipped_directory_or_social_host: 1 }, "M6: a mismatch row on a social host is counted skipped, never taken");
      const cohort = await job.loadRfbEnrichmentCohort(db, NIGHT.getTime());
      assertEq(
        [...(cohort.aboutMismatch?.keys() ?? [])].sort(),
        ["mm-contacted", "mm-fb", "mm-qual"],
        "d: an owner-claimed or curated mismatch profile never enters (cohort exclusions win); stale hash / repaired are not queued",
      );
      assertEq(p.cohort.excluded.contacted, 1, "a3: the contacted mismatch row is still counted as contacted");

      // (f) other steps: identical with and without the stock rows.
      const others = (pv: any) =>
        pv.steps.filter((s: any) => s.step !== "content_refresh").map((s: any) => [s.step, s.selected_ids, s.eligible]);
      const withStock = others(p);
      db.prepare(`DELETE FROM rfb_stock_field_checks`).run();
      const p2 = await job.buildRfbEnrichmentPreview(db, NIGHT);
      assertEq(others(p2), withStock, "f: every other step selects exactly the same rows with or without the stock rows");
      const cr2 = p2.steps.find((s) => s.step === "content_refresh")!;
      assertEq([cr2.selected_ids, cr2.about_mismatch], [["thin-1", "thin-2"], undefined], "e: without a mismatch, no qualified profile is taken and the preview shape is unchanged");
    });

    // ── (b)(c)(d) apply through the real executor ─────────────────────────
    await withDb("b", async () => {
      setEnv(CAPS_CONTENT_ONLY);
      const judgeCalls: string[] = [];
      knowledge.__setHcrAboutJudgesForTesting({
        quality: async (_c, name) => { judgeCalls.push(`quality:${name}`); return { approved: true, reasoning: "stub" }; },
        facts: async () => ({ ok: true, supported: true, unsupportedClaims: [], bestPage: 0, reason: "stub" }),
        comparison: async ({ producerName }) =>
          /Avvist/.test(producerName)
            ? { ok: true, better: false, verdict: "IKKE_BEDRE", reasoning: "stub: ikke bedre" }
            : { ok: true, better: true, verdict: "BEDRE", reasoning: "stub: bedre" },
        timeoutMs: 1,
      });
      const fetched: string[] = [];
      (globalThis as any).fetch = async (url: any) => {
        fetched.push(new URL(String(url)).host);
        return new Response(PAGE, { status: 200, headers: { "content-type": "text/html; charset=utf-8" } });
      };
      seed("mm-pass", { name: "Gård Bestått" }); stock("mm-pass", "mismatch", OLD_ABOUT);
      seed("mm-fail", { name: "Gård Avvist" }); stock("mm-fail", "mismatch", OLD_ABOUT);
      seed("mm-owner", { name: "Gård Eier", claimed_at: "2026-05-01T00:00:00Z" }); stock("mm-owner", "mismatch", OLD_ABOUT);
      seed("qual2", { name: "Gård Kvalifisert" }); // qualified, no mismatch: never taken
      // B1: repair-only rows whose description is NOT homepage-sourced (today's
      // gate would let the shared candidate overwrite it): Places-sourced,
      // unsourced, and a contacted one. Plus a row eligible on its own merits
      // (uncorroborated categories) with a Places description: today's behaviour.
      const places = (v: string) => [{ source_type: "google_places", value: v, fetched_at: "2026-01-01T00:00:00.000Z" }];
      const DESC = "Gammel beskrivelse fra Google.";
      seed("mm-desc-places", { name: "Gård Places", description: DESC, prov: { about: hp(OLD_ABOUT), description: places(DESC), categories: hp("vegetables") } });
      stock("mm-desc-places", "mismatch", OLD_ABOUT);
      seed("mm-desc-none", { name: "Gård Ukildet", description: DESC, prov: { about: hp(OLD_ABOUT), categories: hp("vegetables") } });
      stock("mm-desc-none", "mismatch", OLD_ABOUT);
      seed("mm-desc-contacted", { name: "Gård Kontaktet", description: DESC, prov: { about: hp(OLD_ABOUT), description: places(DESC), categories: hp("vegetables") } });
      stock("mm-desc-contacted", "mismatch", OLD_ABOUT);
      db.prepare(`INSERT INTO outreach_sent_log (agent_id, recipient_email, channel, message_id, notes, vertical_id) VALUES ('mm-desc-contacted', 'post@mm-desc-contacted.no', 'email', 'm-2', 'test', 'rfb')`).run();
      seed("mm-merits", { name: "Gård Egen", description: DESC, prov: { about: hp(OLD_ABOUT), description: places(DESC) } });
      stock("mm-merits", "mismatch", OLD_ABOUT);
      const descOf = (id: string) => (db.prepare(`SELECT description FROM agents WHERE id = ?`).get(id) as { description: string }).description;
      const catProvOf = (id: string) => JSON.parse((db.prepare(`SELECT field_provenance FROM agent_knowledge WHERE agent_id = ?`).get(id) as any).field_provenance).categories;

      const r = await job.runRfbEnrichmentNightly({ apply: true, trigger: "manual", now: NIGHT });
      const st = r.steps.find((s) => s.step === "content_refresh")!;
      assertEq(
        [...st.rows.map((x) => x.agent_id)].sort(),
        ["mm-desc-contacted", "mm-desc-none", "mm-desc-places", "mm-fail", "mm-merits", "mm-pass"],
        "b0: content_refresh took exactly the mismatch rows",
      );
      for (const id of ["mm-desc-places", "mm-desc-none", "mm-desc-contacted"]) {
        assertEq(
          [aboutOf(id) !== OLD_ABOUT, descOf(id), st.rows.find((x) => x.agent_id === id)?.detail],
          [true, DESC, "about"],
          `B1: repair-only ${id} — about replaced, description untouched, only about written`,
        );
      }
      assertEq(catProvOf("mm-desc-places").length, 1, "B1: repair-only row — no categories provenance added");
      assertTrue(
        aboutOf("mm-merits") !== OLD_ABOUT && descOf("mm-merits") !== DESC,
        "B1: a row eligible on its own merits keeps today's behaviour for its other fields (description written by today's gate)",
      );
      assertTrue(aboutOf("mm-pass") !== OLD_ABOUT && /grønnsaker/.test(aboutOf("mm-pass")), "b1: the mismatched about is replaced by the page text that passed the write checks");
      const prov = JSON.parse((db.prepare(`SELECT field_provenance FROM agent_knowledge WHERE agent_id = 'mm-pass'`).get() as any).field_provenance);
      assertTrue(
        (prov.about as any[]).some((x) => x.source_type === "website_homepage" && x.value === aboutOf("mm-pass") && x.fetched_at >= "2026-12-01"),
        "b1: written with a fresh website_homepage provenance record",
      );
      const pass = stockRow("mm-pass");
      assertEq([pass?.outcome, pass?.repair_status, pass?.repair_reason, pass?.repair_attempts, !!pass?.repaired_at], ["mismatch", "repaired", "about_replaced", 1, true], "b2: the stock row is kept and marked repaired");
      assertEq(aboutOf("mm-fail"), OLD_ABOUT, "c1: no candidate passed (comparison IKKE_BEDRE) → nothing written");
      const fail = stockRow("mm-fail");
      assertEq([fail?.repair_status, fail?.repair_reason, fail?.repair_attempts], ["waiting", "about_not_better", 1], "c2: the row waits in the queue with its reason");
      assertEq([aboutOf("mm-owner"), stockRow("mm-owner")?.repair_status], [OLD_ABOUT, null], "d: the owner-claimed profile is untouched (no attempt recorded)");
      assertEq(aboutOf("qual2"), OLD_ABOUT, "e: the qualified profile without a mismatch is untouched");
      assertTrue(!fetched.some((h) => h.startsWith("mm-owner") || h.startsWith("qual2")), "d/e: their sites are never fetched");
      assertEq(
        st.extra?.about_mismatch_repair,
        { eligible: 6, selected: 6, attempted: 6, repaired: 5, waiting: 1, waiting_reasons: { about_not_better: 1 } },
        "4: the step report counts selected / repaired / waiting with reasons",
      );

      const g = await callRoute(stockRoute.rfbStockFieldCheckRouter, "/", { "x-admin-key": testKey });
      assertEq(g.status, 200, "c3: GET answers");
      assertEq(
        [g.body.about_repair?.mismatch_total, g.body.about_repair?.repaired, g.body.about_repair?.waiting, g.body.about_repair?.not_attempted],
        [7, 5, { total: 1, by_reason: { about_not_better: 1 } }, 1],
        "c3: GET counts repaired / waiting by reason / not attempted",
      );

      // The retry window: the next night the waiting row is not tried again.
      const NEXT = new Date(NIGHT.getTime() + 86_400_000);
      const p = await job.buildRfbEnrichmentPreview(db, NEXT);
      const cr = p.steps.find((s) => s.step === "content_refresh")!;
      assertEq([cr.selected_ids, cr.about_mismatch], [[], { eligible: 0, selected: 0 }], "c4: inside the retry window the waiting row is not re-selected; the repaired one is out of the queue");
      const r2 = await job.runRfbEnrichmentNightly({ apply: true, trigger: "manual", now: NEXT });
      assertEq([r2.steps.find((s) => s.step === "content_refresh")?.attempted, stockRow("mm-fail")?.repair_attempts], [0, 1], "c4: the second night attempts nothing");
    });

    // ── M8 / M9 / N2 bookkeeping ──────────────────────────────────────────
    await withDb("m", async () => {
      seed("m8"); stock("m8", "mismatch", OLD_ABOUT);
      const wrong = repair.recordAboutRepairAttempt(db, "m8", repair.stockValueHash("another text"), { repaired: true, reason: "", atIso: "2026-12-02T00:00:00Z", runId: "r" });
      assertEq([wrong, stockRow("m8")?.repair_status], [false, null], "M8: an attempt for a value other than the judged one updates nothing");
      // M9: a repaired row whose about changed (and is old stock again) is re-judged → repair columns reset.
      repair.recordAboutRepairAttempt(db, "m8", repair.stockValueHash(OLD_ABOUT), { repaired: true, reason: "", atIso: "2026-12-02T00:00:00Z", runId: "r" });
      db.prepare(`UPDATE agent_knowledge SET about = ?, field_provenance = '{}' WHERE agent_id = 'm8'`).run("En helt ny tekst om gården uten kilde, skrevet for hånd.");
      const stockMod = require("./rfb-stock-field-check") as typeof import("./rfb-stock-field-check");
      await stockMod.runStockFieldCheckBatch({ dryRun: false, db }, {
        check: async () => ({
          result: { status: "mismatch", checked_url: "https://x.no/", urls_tried: [], reason: "stub", matched_page_kind: null, judge: "llm", unsupported_claims: [], judge_failure: null } as any,
          mismatchKind: "other" as any,
          sourceUrl: null,
        }),
        judge: (async () => ({ ok: true, supported: true, unsupportedClaims: [], bestPage: 0, reason: "stub" })) as any,
      });
      const m9 = stockRow("m8");
      assertEq([m9?.outcome, m9?.repair_status, m9?.repair_attempts, m9?.repaired_at], ["mismatch", null, 0, null], "M9: re-judging a changed value resets the repair columns (back in the queue)");
      assertEq(repair.readAboutMismatchQueue(db).has("m8"), true, "M9: the re-judged mismatch is queued again");
      // N2: a refresh error is its own reason.
      const mkt = require("./rfb-marketing-daily") as typeof import("./rfb-marketing-daily");
      const empty = { changed: [], skipped_curated: [], skipped_unsubstantiated: [], about_reviews: [] };
      assertEq(mkt.rfbAboutRepairReason({ ...empty, errors: [{ agent_id: "x", error: "fetch_failed: dns_not_found" }] }, "x").reason, "homepage_fetch_failed", "N2: a fetch failure is counted as homepage_fetch_failed");
      assertEq(mkt.rfbAboutRepairReason({ ...empty, errors: [] }, "x").reason, "no_about_candidate", "N2: no error and no candidate → no_about_candidate");
    });

    // ── (g) the narrow write-gate rule ────────────────────────────────────
    {
      const inc = [{ source_type: "website_homepage", value: "ny", fetched_at: "2026-12-01T00:00:00Z", source_url: "https://x.no" }];
      const base = { existingFieldProvenance: hp("gammel"), websiteOwnershipUnverified: false, incomingFieldProvenance: inc, isCurated: false };
      const d = (o: Record<string, unknown>) => knowledge.canCorrectFactualField({ field: "about", ...base, ...o } as any);
      assertEq(d({}).allowed, false, "g1: without the flag a homepage-sourced about is not replaced (today's rule)");
      assertEq(d({ storedAboutSpotCheckMismatch: true }), { allowed: true, reason: "ok_stored_about_spot_check_mismatch" }, "g2: with it, the page's text may replace it");
      assertEq(d({ storedAboutSpotCheckMismatch: true, isCurated: true }).reason, "curated_locked", "g3: the curated lock still wins");
      assertEq(
        d({ storedAboutSpotCheckMismatch: true, existingFieldProvenance: [{ source_type: "owner", value: "gammel", fetched_at: "2026-01-01T00:00:00Z" }] }).allowed,
        false,
        "g4: never over an owner-attested value",
      );
      assertEq(d({ storedAboutSpotCheckMismatch: true, websiteOwnershipUnverified: true }).reason !== "ok_stored_about_spot_check_mismatch", true, "g5: never on an unverified site");
      assertEq(
        knowledge.canCorrectFactualField({ field: "description", ...base, storedAboutSpotCheckMismatch: true } as any).allowed,
        false,
        "g6: description keeps today's rules",
      );
    }
  } finally {
    for (const k of ENV_KEYS) {
      if (prevEnv[k] === undefined) delete process.env[k];
      else process.env[k] = prevEnv[k];
    }
    if (prevAdminKey === undefined) delete process.env.ADMIN_KEY;
    else process.env.ADMIN_KEY = prevAdminKey;
    (globalThis as any).fetch = prevFetch;
  }
  return { passed, failed, failures };
}

if (require.main === module) {
  runRfbStockAboutRepairTests({ log: true }).then((s) => {
    console.log(`\n${s.passed} passed, ${s.failed} failed`);
    if (s.failed > 0) {
      for (const f of s.failures) console.log(f);
      process.exit(1);
    }
    process.exit(0);
  });
}
