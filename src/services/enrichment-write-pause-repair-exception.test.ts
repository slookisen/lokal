/**
 * enrichment-write-pause-repair-exception.test.ts — B5 of the dev-request
 * "stikkprøven leser kildesiden og pause på ferske skrivinger": while the RFB
 * enrichment write pause is active, exactly ONE kind of write may pass — the
 * nightly content step's about-only replacement of a value in the stock
 * count's repair queue (rfb_stock_field_checks about/mismatch, unrepaired),
 * when the new text passes the normal write checks. Every such exception is
 * recorded (enrichment_write_pause_exceptions: agent, field, run).
 *
 *   n1  pause on + queued about whose current hash matches + passing text →
 *       written, exception row with agent / field / run; counted in the step
 *       report and in GET /admin/rfb-stock-field-check
 *   n2  pause on + a mismatch row that would also write description /
 *       categories → only about written
 *   n3  pause on + a non-queued cohort row and a contacted queued row → not
 *       attempted, not written
 *   n4  pause on + the judges turn the text down → not written, no row
 *   n5  pause on + every other writing step stops with enrichment_write_paused
 *   d*  refreshRfbCandidateHomepage directly: agent not in queue, stored about
 *       changed (hash mismatch), repaired row, no exception flag, curated
 *       lock, stored about changed during the judges, dental pause, fail-
 *       closed guard → write_paused / not written, no exception row
 *   f1  fail-closed pause in the nightly run → content_refresh skipped, no write
 *   o1  pause off → behaviour unchanged (description written for the row
 *       eligible on its own merits, contacted repair runs, no exception rows)
 *   h1  POST /admin/homepage-content-refresh with every internal option name
 *       in the body → 423, nothing written, no exception row
 *
 * Exported runEnrichmentWritePauseRepairExceptionTests({log}) -> Promise<TestSummary>;
 * wired into tests/test.ts. Standalone:
 *   npx tsx src/services/enrichment-write-pause-repair-exception.test.ts
 */

export interface TestSummary {
  passed: number;
  failed: number;
  failures: string[];
}

function callRoute(
  router: any,
  method: "GET" | "POST",
  url: string,
  headers: Record<string, string>,
  body: Record<string, unknown> = {},
): Promise<{ status: number; body: any }> {
  return new Promise((resolve) => {
    const [path, qs] = url.split("?");
    const query: Record<string, string> = {};
    for (const kv of (qs ?? "").split("&").filter(Boolean)) {
      const [k, v] = kv.split("=");
      query[k] = v ?? "";
    }
    const req: any = {
      method, url, originalUrl: url, path, query, headers, body, ip: "127.0.0.1",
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
const DESC = "Gammel beskrivelse fra Google.";

export async function runEnrichmentWritePauseRepairExceptionTests(opts: { log?: boolean } = {}): Promise<TestSummary> {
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
  const pauseMod = require("./enrichment-write-pause") as typeof import("./enrichment-write-pause");
  const exc = require("./rfb-write-pause-repair-exception") as typeof import("./rfb-write-pause-repair-exception");
  const mkt = require("./rfb-marketing-daily") as typeof import("./rfb-marketing-daily");
  const knowledge = require("../routes/admin-knowledge") as typeof import("../routes/admin-knowledge");
  const stockRoute = require("../routes/admin-rfb-stock-field-check") as typeof import("../routes/admin-rfb-stock-field-check");

  const prevEnv: Record<string, string | undefined> = {};
  for (const k of ENV_KEYS) prevEnv[k] = process.env[k];
  const prevAdminKey = process.env.ADMIN_KEY;
  const testKey = process.env.ADMIN_KEY || "write-pause-repair-exception-test-key";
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
  const CAPS_ALL_WRITING = {
    ...CAPS_CONTENT_ONLY,
    RFB_ENRICHMENT_CAP_URL_CHECK: "5",
    RFB_ENRICHMENT_CAP_EMAIL_DOMAIN_WEBSITE: "5",
    RFB_ENRICHMENT_CAP_BRREG: "5",
    RFB_ENRICHMENT_CAP_BM_SLUGS: "5",
    RFB_ENRICHMENT_CAP_CONTACT_EXTRACTION: "5",
  };

  let db: any = null;
  const fetched: string[] = [];
  async function withDb(label: string, fn: () => Promise<void>): Promise<void> {
    const restore = initMod.__pinInMemoryDbForTesting();
    db = initMod.getDb();
    fetched.length = 0;
    knowledge.__setHcrAboutJudgesForTesting({
      quality: async () => ({ approved: true, reasoning: "stub" }),
      facts: async () => ({ ok: true, supported: true, unsupportedClaims: [], bestPage: 0, reason: "stub" }),
      comparison: async ({ producerName }) =>
        /Avvist/.test(producerName)
          ? { ok: true, better: false, verdict: "IKKE_BEDRE", reasoning: "stub: ikke bedre" }
          : { ok: true, better: true, verdict: "BEDRE", reasoning: "stub: bedre" },
      timeoutMs: 1,
    });
    (globalThis as any).fetch = async (url: any) => {
      fetched.push(new URL(String(url)).host);
      return new Response(PAGE, { status: 200, headers: { "content-type": "text/html; charset=utf-8" } });
    };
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
  const places = (v: string) => [{ source_type: "google_places", value: v, fetched_at: "2026-01-01T00:00:00.000Z" }];
  function seed(
    id: string,
    o: { about?: string; products?: string; curated?: string; name?: string; prov?: Record<string, unknown>; description?: string; vertical?: string } = {},
  ): void {
    seq++;
    const about = o.about ?? OLD_ABOUT;
    db.prepare(
      `INSERT INTO agents (id, name, description, provider, contact_email, url, role, api_key, created_at, categories, vertical_id)
       VALUES (?, ?, ?, 'test', '', '', 'producer', ?, ?, ?, ?)`,
    ).run(
      id, o.name ?? `Gård ${id}`, o.description ?? DESC, `key-${id}`, `2026-01-01 00:00:${String(seq % 60).padStart(2, "0")}`,
      JSON.stringify(["vegetables"]), o.vertical ?? "rfb",
    );
    const prov = o.prov ?? { about: hp(about), description: places(DESC), categories: hp("vegetables") };
    db.prepare(
      `INSERT INTO agent_knowledge (agent_id, verification_status, website, email, about, products, url_last_status, url_last_probed, field_provenance, curated_fields)
       VALUES (?, 'pending_verify', ?, ?, ?, ?, 200, '2026-10-11T00:00:00Z', ?, ?)`,
    ).run(id, `https://${id}.no`, `post@${id}.no`, about, o.products ?? REAL3, JSON.stringify(prov), o.curated ?? "{}");
  }
  function stock(id: string, value: string, repairStatus: string | null = null): void {
    db.prepare(
      `INSERT INTO rfb_stock_field_checks (agent_id, field_name, selection_reason, outcome, mismatch_kind, judge, value_hash, run_id, checked_at, repair_status)
       VALUES (?, 'about', 'old_source', 'mismatch', 'other', 'llm', ?, 'seed', '2026-11-30T03:00:00Z', ?)`,
    ).run(id, repair.stockValueHash(value), repairStatus);
  }
  const contacted = (id: string) =>
    db.prepare(
      `INSERT INTO outreach_sent_log (agent_id, recipient_email, channel, message_id, notes, vertical_id) VALUES (?, ?, 'email', ?, 'test', 'rfb')`,
    ).run(id, `post@${id}.no`, `m-${id}`);
  const aboutOf = (id: string) => (db.prepare(`SELECT about FROM agent_knowledge WHERE agent_id = ?`).get(id) as { about: string }).about;
  const descOf = (id: string) => (db.prepare(`SELECT description FROM agents WHERE id = ?`).get(id) as { description: string }).description;
  const provOf = (id: string) => JSON.parse((db.prepare(`SELECT field_provenance FROM agent_knowledge WHERE agent_id = ?`).get(id) as any).field_provenance);
  const excRows = () =>
    db.prepare(`SELECT vertical, agent_id, field_name, kind, run_id, old_value_hash FROM enrichment_write_pause_exceptions ORDER BY id`).all() as Array<any>;
  const pause = (vertical: "rfb" | "dental" | "experiences" = "rfb") =>
    pauseMod.setEnrichmentWritePause(db, { vertical, enabled: true, reason: `test pause ${vertical}` }, "test");
  const repairOpts = (hash: string, withException = true) => ({
    deadlineAt: Date.now() + 20_000,
    aboutMismatchRepair: { storedValueHash: hash, aboutOnly: true, ...(withException ? { writePauseException: { runId: "run-direct" } } : {}) },
  });
  const OLD_HASH = repair.stockValueHash(OLD_ABOUT);

  const NIGHT = new Date("2026-12-02T00:10:00Z");

  try {
    // ── n1–n5: the nightly run under a live RFB pause ─────────────────────
    await withDb("n", async () => {
      setEnv(CAPS_ALL_WRITING);
      seed("mm-pass", { name: "Gård Bestått" }); stock("mm-pass", OLD_ABOUT); // repair-only
      // Eligible on its own merits (uncorroborated categories, Places description):
      // without the pause its description would be written too.
      seed("mm-merits", { name: "Gård Egen", prov: { about: hp(OLD_ABOUT), description: places(DESC) } }); stock("mm-merits", OLD_ABOUT);
      seed("mm-fail", { name: "Gård Avvist" }); stock("mm-fail", OLD_ABOUT);
      seed("mm-contacted", { name: "Gård Kontaktet" }); stock("mm-contacted", OLD_ABOUT); contacted("mm-contacted");
      seed("thin-1", { about: "", products: "[]" }); // content-eligible, not in the queue
      pause("rfb");

      const r = await job.runRfbEnrichmentNightly({ apply: true, trigger: "manual", now: NIGHT });
      const st = r.steps.find((s) => s.step === "content_refresh")!;
      assertEq(st.skipped_reason, null, "n1: content_refresh runs under the pause (pause-repair mode)");
      assertEq([...st.rows.map((x) => x.agent_id)].sort(), ["mm-fail", "mm-merits", "mm-pass"], "n3: only non-contacted queued rows are attempted");
      assertTrue(aboutOf("mm-pass") !== OLD_ABOUT && /grønnsaker/.test(aboutOf("mm-pass")), "n1: the queued about is replaced by the text that passed the checks");
      assertEq(descOf("mm-pass"), DESC, "n1: description untouched");
      assertEq(
        (db.prepare(`SELECT homepage_content_checked_at AS c FROM agent_knowledge WHERE agent_id = 'mm-pass'`).get() as any).c,
        null,
        "n1: no rotation / fetch bookkeeping is written under the exception",
      );
      assertEq(
        excRows().map((x) => [x.vertical, x.agent_id, x.field_name, x.kind, x.run_id, x.old_value_hash]).sort(),
        [
          ["rfb", "mm-merits", "about", "about_repair_queue", r.run_id, OLD_HASH],
          ["rfb", "mm-pass", "about", "about_repair_queue", r.run_id, OLD_HASH],
        ],
        "n1: one exception row per written about, with agent, field and this run's id",
      );
      assertTrue(aboutOf("mm-merits") !== OLD_ABOUT, "n2: the merits row's about is repaired");
      assertEq(descOf("mm-merits"), DESC, "n2: …but its description (which the pause-free run writes) is not");
      assertEq(provOf("mm-merits").categories, undefined, "n2: …nor its categories provenance");
      assertEq(aboutOf("mm-fail"), OLD_ABOUT, "n4: the judges turned the text down → not written");
      assertEq(aboutOf("mm-contacted"), OLD_ABOUT, "n3: the contacted queued row is held by the pause");
      assertEq(aboutOf("thin-1"), "", "n3: a cohort row outside the queue is held by the pause");
      assertTrue(!fetched.some((h) => h.startsWith("mm-contacted") || h.startsWith("thin-1")), "n3: held rows are never fetched");
      assertEq(
        st.extra?.write_pause_repair_exception,
        { held_by_pause: 2, attempted: 3, written: 2, refused: 0, agent_ids: ["mm-pass", "mm-merits"] },
        "n1: the step report counts the exceptions",
      );
      assertEq(
        [repair.readAboutMismatchQueue(db).has("mm-pass"), repair.readAboutMismatchQueue(db).has("mm-fail")],
        [false, true],
        "n1/n4: the repaired row leaves the queue, the refused one waits",
      );
      // n5: every other writing step stops with enrichment_write_paused.
      for (const step of ["url_check", "email_domain_website", "brreg_contact", "bm_harvest", "contact_extraction"]) {
        const s = r.steps.find((x) => x.step === step);
        assertEq(s?.skipped_reason ?? s?.stopped_reason, "enrichment_write_paused", `n5: ${step} stops with enrichment_write_paused`);
        assertEq(s?.attempted, 0, `n5: ${step} attempts nothing`);
      }
      const g = await callRoute(stockRoute.rfbStockFieldCheckRouter, "GET", "/", { "x-admin-key": testKey });
      assertEq(
        [g.status, g.body.write_pause_exceptions?.total, g.body.write_pause_exceptions?.last_run_id],
        [200, 2, r.run_id],
        "n1: GET /admin/rfb-stock-field-check shows the exception count (read-only)",
      );
    });

    // ── d*: refreshRfbCandidateHomepage directly ──────────────────────────
    await withDb("d", async () => {
      setEnv(CAPS_CONTENT_ONLY);
      seed("d-ok", { name: "Gård Ok" }); stock("d-ok", OLD_ABOUT);
      seed("d-noqueue", { name: "Gård Ikke" }); // no stock row
      seed("d-changed", { name: "Gård Endret" }); stock("d-changed", OLD_ABOUT);
      db.prepare(`UPDATE agent_knowledge SET about = ? WHERE agent_id = 'd-changed'`).run("En helt annen tekst som noen skrev etterpå, om gården og dyrene.");
      seed("d-repaired", { name: "Gård Reparert" }); stock("d-repaired", OLD_ABOUT, "repaired");
      seed("d-noflag", { name: "Gård Uflagget" }); stock("d-noflag", OLD_ABOUT);
      seed("d-curated", { name: "Gård Låst", curated: JSON.stringify({ about: true }) }); stock("d-curated", OLD_ABOUT);
      seed("d-dental", { name: "Klinikk", vertical: "dental" }); stock("d-dental", OLD_ABOUT);
      pause("rfb");
      pause("dental");

      const noqueue = await mkt.refreshRfbCandidateHomepage(db, "d-noqueue", repairOpts(OLD_HASH));
      assertEq([noqueue.outcome, aboutOf("d-noqueue")], ["write_paused", OLD_ABOUT], "d1: agent not in the queue → write_paused, not written");
      const changed = await mkt.refreshRfbCandidateHomepage(db, "d-changed", repairOpts(OLD_HASH));
      assertEq(changed.outcome, "write_paused", "d2: stored about changed since the stock count (hash mismatch) → write_paused");
      const repaired = await mkt.refreshRfbCandidateHomepage(db, "d-repaired", repairOpts(OLD_HASH));
      assertEq([repaired.outcome, aboutOf("d-repaired")], ["write_paused", OLD_ABOUT], "d3: a repaired row → write_paused");
      const noflag = await mkt.refreshRfbCandidateHomepage(db, "d-noflag", repairOpts(OLD_HASH, false));
      assertEq([noflag.outcome, aboutOf("d-noflag")], ["write_paused", OLD_ABOUT], "d4: without the nightly step's exception flag → write_paused (AK2 calls unchanged)");
      const dental = await mkt.refreshRfbCandidateHomepage(db, "d-dental", repairOpts(OLD_HASH));
      assertEq([dental.outcome, aboutOf("d-dental")], ["write_paused", OLD_ABOUT], "d5: a dental pause has no exception");
      const curated = await mkt.refreshRfbCandidateHomepage(db, "d-curated", repairOpts(OLD_HASH));
      assertEq([curated.write_pause_exception, aboutOf("d-curated")], [{ written: false }, OLD_ABOUT], "d6: the curated lock still wins under the exception");
      assertEq(fetched.filter((h) => !h.startsWith("d-curated")), [], "d1–d5: a refused exception fetches nothing");
      assertEq(excRows(), [], "d1–d6: no exception row for any refused or unwritten case");

      // d7: the stored about changes while the judges run → not written.
      knowledge.__setHcrAboutJudgesForTesting({
        quality: async () => {
          db.prepare(`UPDATE agent_knowledge SET about = ? WHERE agent_id = 'd-ok'`).run("Eieren skrev en ny tekst mens dommerne jobbet med siden.");
          return { approved: true, reasoning: "stub" };
        },
        facts: async () => ({ ok: true, supported: true, unsupportedClaims: [], bestPage: 0, reason: "stub" }),
        comparison: async () => ({ ok: true, better: true, verdict: "BEDRE", reasoning: "stub" }),
        timeoutMs: 1,
      });
      const raced = await mkt.refreshRfbCandidateHomepage(db, "d-ok", repairOpts(OLD_HASH));
      assertEq(
        [raced.write_pause_exception, aboutOf("d-ok"), excRows().length],
        [{ written: false }, "Eieren skrev en ny tekst mens dommerne jobbet med siden.", 0],
        "d7: a stored about that changed during the judges is never overwritten under the exception",
      );

      // d8: the exception decision itself.
      db.prepare(`UPDATE agent_knowledge SET about = ? WHERE agent_id = 'd-ok'`).run(OLD_ABOUT);
      assertEq(exc.decideRfbAboutRepairPauseException(db, "d-ok", OLD_HASH), true, "d8: all conditions hold → granted");
      assertEq(exc.decideRfbAboutRepairPauseException(db, "d-ok", repair.stockValueHash("x")), false, "d8: another hash → refused");
      pauseMod.setEnrichmentWritePause(db, { vertical: "rfb", enabled: false, cleared_by: "test" }, "test");
      assertEq(exc.decideRfbAboutRepairPauseException(db, "d-ok", OLD_HASH), false, "d8: no pause → no exception (none needed)");
      pause("rfb");

      // f0: fail-closed guard (pause table unreadable) → no exception.
      db.exec(`DROP TABLE enrichment_write_pause`);
      assertEq(exc.rfbWritePauseKind(db), "fail_closed", "f0: guard lookup error reads as fail_closed");
      assertEq(exc.decideRfbAboutRepairPauseException(db, "d-ok", OLD_HASH), false, "f0: fail-closed → no exception");
      const fc = await mkt.refreshRfbCandidateHomepage(db, "d-ok", repairOpts(OLD_HASH));
      assertEq([fc.outcome, /^fail_closed/.test(fc.error ?? ""), aboutOf("d-ok")], ["write_paused", true, OLD_ABOUT], "f0: fail-closed pause → write_paused, not written");
    });

    // ── f1: fail-closed pause in the nightly run ──────────────────────────
    await withDb("f", async () => {
      setEnv(CAPS_CONTENT_ONLY);
      seed("f-mm", { name: "Gård Feil" }); stock("f-mm", OLD_ABOUT);
      db.exec(`DROP TABLE enrichment_write_pause`);
      const r = await job.runRfbEnrichmentNightly({ apply: true, trigger: "manual", now: NIGHT });
      const st = r.steps.find((s) => s.step === "content_refresh")!;
      assertEq([st.skipped_reason, st.attempted, aboutOf("f-mm"), excRows().length], ["enrichment_write_paused", 0, OLD_ABOUT, 0], "f1: a fail-closed pause stops content_refresh entirely");
    });

    // ── o1: pause off → unchanged ─────────────────────────────────────────
    await withDb("o", async () => {
      setEnv(CAPS_CONTENT_ONLY);
      seed("mm-merits", { name: "Gård Egen", prov: { about: hp(OLD_ABOUT), description: places(DESC) } }); stock("mm-merits", OLD_ABOUT);
      seed("mm-contacted", { name: "Gård Kontaktet" }); stock("mm-contacted", OLD_ABOUT); contacted("mm-contacted");
      seed("thin-1", { about: "", products: "[]" });
      const r = await job.runRfbEnrichmentNightly({ apply: true, trigger: "manual", now: NIGHT });
      const st = r.steps.find((s) => s.step === "content_refresh")!;
      assertEq([...st.rows.map((x) => x.agent_id)].sort(), ["mm-contacted", "mm-merits", "thin-1"], "o1: every eligible row is attempted as before");
      assertTrue(aboutOf("mm-merits") !== OLD_ABOUT && descOf("mm-merits") !== DESC, "o1: the merits row gets about AND description as before");
      assertTrue(aboutOf("mm-contacted") !== OLD_ABOUT, "o1: the contacted repair runs as before");
      assertEq([st.extra?.write_pause_repair_exception, excRows().length], [undefined, 0], "o1: no exception bookkeeping without a pause");
    });

    // ── h1: an HTTP caller cannot trigger the exception ───────────────────
    await withDb("h", async () => {
      seed("h-mm", { name: "Gård Http" }); stock("h-mm", OLD_ABOUT);
      pause("rfb");
      const body = {
        agentIds: ["h-mm"],
        apply: true,
        writePauseAboutRepairException: { agentId: "h-mm", storedValueHash: OLD_HASH, runId: "evil", pauseReason: null },
        writePauseException: { runId: "evil" },
        aboutMismatchRepair: { storedValueHash: OLD_HASH, aboutOnly: true, writePauseException: { runId: "evil" } },
        aboutMismatchRepairOnly: ["h-mm"],
      };
      const res = await callRoute(knowledge.homepageContentRefreshRouter, "POST", "/homepage-content-refresh?apply=1", { "x-admin-key": testKey }, body);
      assertEq([res.status, res.body?.paused], [423, true], "h1: the admin write route answers 423 whatever the body says");
      assertEq([aboutOf("h-mm"), excRows().length, fetched.length], [OLD_ABOUT, 0, 0], "h1: nothing written, no exception row, nothing fetched");
    });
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
  runEnrichmentWritePauseRepairExceptionTests({ log: true }).then((s) => {
    console.log(`\n${s.passed} passed, ${s.failed} failed`);
    if (s.failed > 0) {
      for (const f of s.failures) console.log(f);
      process.exit(1);
    }
    process.exit(0);
  });
}
