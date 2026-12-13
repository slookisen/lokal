/**
 * admin-corrected-about-guard.test.ts — dev-request
 * 2026-12-04-rfb-om-oss-tekst-uten-privatpersoners-navn, slice 2 (spec point 3).
 * Incident 2026-12-11: the enrichment routine's admin-key PUT
 * /api/marketplace/agents/:id/knowledge replaced an about text a person had
 * corrected with POST /admin/agents/content-correction.
 *
 *   U.   the shared check (services/admin-corrected-about.ts): the
 *        content-correction audit row's new_value is the column value.
 *   AK3a an about saved via content-correction is not replaced by
 *        refreshHomepageContent (nightly step / repair queue / pre-send /
 *        POST /admin/homepage-content-refresh), PUT /admin/knowledge (with and
 *        without allow_correct) or the admin-key marketplace PUT with a
 *        different text; reason admin_corrected is reported.
 *   AK3b a newer content-correction is protected in its turn; after an owner
 *        write (API key lane) the guard is gone and automatic writes go through.
 *   AK3c the same value as stored, and a profile with no correction, are
 *        written as before.
 *
 * Harness: better-sqlite3 ":memory:" + __setDbForTesting/__initSchemaForTesting,
 * routers driven through router.handle() with a fake req/res, page fetch and
 * about judges stubbed. No network.
 *
 * Exported runAdminCorrectedAboutGuardTests({log}) -> TestSummary; wired into
 * tests/test.ts. Standalone: npx tsx src/routes/admin-corrected-about-guard.test.ts
 */

import Database from "better-sqlite3";
import * as initMod from "../database/init";

export interface TestSummary {
  passed: number;
  failed: number;
  failures: string[];
}

interface RouteResult {
  status: number;
  body: any;
}

function callRoute(
  router: any,
  opts: { method?: string; url: string; headers?: Record<string, string>; body?: any; query?: Record<string, string> },
): Promise<RouteResult> {
  return new Promise((resolve) => {
    const headers = opts.headers || {};
    const req: any = {
      method: opts.method || "PUT",
      url: opts.url,
      originalUrl: opts.url,
      query: opts.query || {},
      headers,
      body: opts.body,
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
      end() {
        resolve({ status: this.statusCode, body: undefined });
        return this;
      },
    };
    router.handle(req, res, (err?: any) => {
      if (err) resolve({ status: 500, body: { error: String(err) } });
      else resolve({ status: 0, body: undefined });
    });
  });
}

const OLD =
  "Gården på Sømna har melkekyr og selger kalvekjøtt i sesong, med gårdsbutikk åpen lørdager hele sommeren.";
const FIXED =
  "Gården på Sømna driver med melkekyr og egen ysting av hvitost og brunost, og har gårdsbutikk åpen lørdager.";
const FIXED2 =
  "Gården på Sømna driver med melkekyr, ysting av hvitost og brunost, og selger kalvekjøtt fra gårdsbutikken.";
const CANDIDATE =
  "Gården på Sømna driver med melkekyr, egen ysting av hvitost og brunost, og selger kalvekjøtt i sesong til både private og restauranter.";

function pageHtml(text: string): string {
  return `<html><head><title>Gård</title><meta property="og:description" content="${text}"></head><body><h1>Gård</h1><p>${text}</p></body></html>`;
}

export async function runAdminCorrectedAboutGuardTests(opts: { log?: boolean } = {}): Promise<TestSummary> {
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
    if (cond) {
      passed++;
      if (log) console.log(`  ok ${label}`);
    } else {
      failed++;
      failures.push(`✗ ${label}`);
      if (log) console.log(`  ✗ ${label}`);
    }
  }

  const guard = require("../services/admin-corrected-about") as typeof import("../services/admin-corrected-about");

  const prevDb = initMod.__peekDbForTesting();
  const prevAdminKey = process.env.ADMIN_KEY;
  const prevAnalyticsAdminKey = process.env.ANALYTICS_ADMIN_KEY;
  const prevParking = process.env.HOMEPAGE_PARKING_DISABLED;
  const prevLog = console.log;
  const ADMIN_KEY = process.env.ADMIN_KEY || "admin-corrected-about-guard-test-key";
  const db = new Database(":memory:");
  db.pragma("foreign_keys = OFF");
  let ccMod: any = null;
  try {
    initMod.__setDbForTesting(db as any);
    initMod.__initSchemaForTesting(db as any);
    process.env.ADMIN_KEY = ADMIN_KEY;
    delete process.env.ANALYTICS_ADMIN_KEY;
    delete process.env.HOMEPAGE_PARKING_DISABLED;

    const insertAgent = (id: string, name: string) =>
      db.prepare(
        `INSERT INTO agents (id, name, description, provider, contact_email, url, role, api_key, vertical_id, created_at)
         VALUES (?, ?, 't', 't', '', ?, 'producer', ?, 'rfb', '2026-01-01 00:00:00')`,
      ).run(id, name, `https://${id}.about-guard-test.no`, `key-${id}`);
    const insertKnowledge = (id: string, about: string | null) =>
      db.prepare(
        `INSERT INTO agent_knowledge (agent_id, website, about, products, field_provenance, curated_fields, updated_at)
         VALUES (?, ?, ?, '[]', '{}', '{}', '2020-01-01T00:00:00.000Z')`,
      ).run(id, `https://${id}.about-guard-test.no`, about);
    const know = (id: string) =>
      db.prepare(`SELECT about, email FROM agent_knowledge WHERE agent_id = ?`).get(id) as any;
    const aboutOf = (id: string) => know(id)?.about ?? null;
    const aboutAudits = (id: string) =>
      db.prepare(
        `SELECT old_value, new_value, changed_by, notes FROM agent_knowledge_audit WHERE agent_id = ? AND field_name = 'about' ORDER BY rowid`,
      ).all(id) as any[];

    delete require.cache[require.resolve("./admin-agents-content-correction")];
    ccMod = require("./admin-agents-content-correction");
    ccMod.__setContentCorrectionDbForTesting(db as any);
    const ccRouter = ccMod.default;
    delete require.cache[require.resolve("./admin-knowledge")];
    const akMod = require("./admin-knowledge") as typeof import("./admin-knowledge");
    const akRouter = (akMod as any).default as any;
    delete require.cache[require.resolve("./marketplace")];
    const mpRouter = require("./marketplace").default as any;
    const daily = require("../services/rfb-marketing-daily") as typeof import("../services/rfb-marketing-daily");

    const adminHeaders = { "x-admin-key": ADMIN_KEY, "content-type": "application/json" };
    const correct = (id: string, text: string) =>
      callRoute(ccRouter, {
        method: "POST",
        url: "/",
        headers: adminHeaders,
        body: { reason: "Test: om oss-teksten rettes uten privatpersoners navn", items: [{ agent_id: id, field: "about", text }] },
        query: { apply: "1" },
      });
    const putAdminKnowledge = (body: any, query?: Record<string, string>) =>
      callRoute(akRouter, { method: "PUT", url: "/", headers: adminHeaders, body, query });
    const putMarketplaceKnowledge = (id: string, body: any, headers: Record<string, string> = adminHeaders) =>
      callRoute(mpRouter, { method: "PUT", url: `/agents/${id}/knowledge`, headers, body });
    const correctedAgent = async (id: string, start: string | null, to: string) => {
      insertAgent(id, `Gård ${id}`);
      insertKnowledge(id, start);
      const r = await correct(id, to);
      assertEq([r.status, r.body?.results?.[0]?.outcome, aboutOf(id)], [200, "written", to], `fixture ${id}: content-correction written`);
    };

    // Homepage refresh harness: one page per host, judges that approve.
    const pages: Record<string, string> = {};
    const pageFetch = (async (url: string) => {
      const u = new URL(url);
      if (u.pathname !== "/" && u.pathname !== "") return new Response("", { status: 404 });
      const html = pages[u.host];
      if (html === undefined) return new Response("", { status: 404 });
      return new Response(html, { status: 200, headers: { "content-type": "text/html; charset=utf-8" } });
    }) as unknown as typeof fetch;
    const judgeCalls: string[] = [];
    const judges: import("./admin-knowledge").HcrAboutJudges = {
      timeoutMs: 1,
      quality: async () => (judgeCalls.push("quality"), { approved: true, reasoning: "ok" }),
      facts: async () => (judgeCalls.push("facts"), { ok: true, supported: true, unsupportedClaims: [], bestPage: 0, reason: "ok" }),
      comparison: async () => (judgeCalls.push("comparison"), { ok: true, better: true, verdict: "BEDRE", reasoning: "ok" }),
    };
    const refresh = (id: string) => {
      pages[`${id}.about-guard-test.no`] = pageHtml(CANDIDATE);
      return akMod.refreshHomepageContent(
        db as any,
        [{ agent_id: id, name: `Gård ${id}`, homepage_url: `https://${id}.about-guard-test.no` }] as any,
        { dryRun: false, fetchImpl: pageFetch, aboutJudges: judges },
      );
    };
    const reasonsOf = (r: any, id: string): string[] =>
      r.skipped_unsubstantiated.filter((s: any) => s.agent_id === id).map((s: any) => s.reason);
    const changedFields = (r: any, id: string): string[] =>
      (r.changed.find((c: any) => c.agent_id === id)?.fields ?? []) as string[];

    console.log = () => undefined;

    // ═══ U. the shared check ═══════════════════════════════════════════════
    assertEq(guard.ADMIN_CORRECTED, "admin_corrected", "U00: reason constant");
    assertEq(akMod.HCR_ABOUT_ADMIN_CORRECTED, "admin_corrected", "U00b: refresh reason constant exported from admin-knowledge");
    insertAgent("u-none", "U Ingen");
    insertKnowledge("u-none", OLD);
    assertEq(guard.isAdminCorrectedAbout(db as any, "u-none"), false, "U01: no audit rows -> not admin-corrected");
    assertEq(guard.isAdminCorrectedAbout(db as any, "u-missing"), false, "U02: unknown agent -> false");
    await correctedAgent("u-a", OLD, FIXED);
    const a = aboutAudits("u-a");
    assertEq(a.length, 1, "U03: content-correction wrote one about audit row");
    assertTrue(a[0]?.changed_by === "admin" && String(a[0]?.notes).startsWith("content-correction-"), "U04: audit row is the content-correction shape");
    assertEq(a[0]?.new_value, aboutOf("u-a"), "U05: the audit row's new_value is exactly the stored column value");
    assertEq(guard.isAdminCorrectedAbout(db as any, "u-a"), true, "U06: after content-correction -> admin-corrected");
    assertEq(guard.adminCorrectedAboutBlocks(db as any, "u-a", OLD), true, "U07: a different value is blocked");
    assertEq(guard.adminCorrectedAboutBlocks(db as any, "u-a", `  ${FIXED} `), false, "U08: the same value (trimmed) is not blocked");
    assertEq(guard.adminCorrectedAboutBlocks(db as any, "u-a", undefined), false, "U09: no about in the write -> not blocked");
    // An address correction does not protect the about (field-scoped).
    insertAgent("u-addr", "U Adresse");
    insertKnowledge("u-addr", OLD);
    db.prepare(
      `INSERT INTO agent_knowledge_audit (id, agent_id, field_name, old_value, new_value, changed_by, changed_at, notes)
       VALUES ('u-addr-1', 'u-addr', 'address', 'A', 'B', 'admin', datetime('now'), 'content-correction-20261213-120000: r')`,
    ).run();
    assertEq(guard.isAdminCorrectedAbout(db as any, "u-addr"), false, "U10: an address content-correction does not protect the about");

    // ═══ AK3a. refresh path ════════════════════════════════════════════════
    await correctedAgent("r1", OLD, FIXED);
    judgeCalls.length = 0;
    let rr = await refresh("r1");
    assertEq(aboutOf("r1"), FIXED, "AK3a-R01: refresh does not replace a content-corrected about");
    assertEq(reasonsOf(rr, "r1"), ["admin_corrected"], "AK3a-R02: reason admin_corrected in skipped_unsubstantiated");
    assertEq(judgeCalls, [], "AK3a-R03: stopped before the judges (no LLM call)");
    assertTrue(!changedFields(rr, "r1").includes("about") && !changedFields(rr, "r1").includes("description"), "AK3a-R04: neither about nor description written");
    assertEq(daily.rfbAboutRepairReason(rr as any, "r1"), { written: false, reason: "admin_corrected" }, "AK3a-R05: rfbAboutRepairReason reports admin_corrected");
    assertEq(aboutAudits("r1").length, 1, "AK3a-R06: no new about audit row");

    // ═══ AK3a. PUT /admin/knowledge ═══════════════════════════════════════
    await correctedAgent("p1", OLD, FIXED);
    let r = await putAdminKnowledge({ agent_id: "p1", about: OLD, email: "post@p1.no" });
    assertEq(r.status, 200, "AK3a-P1-01: mixed write -> 200");
    assertEq(aboutOf("p1"), FIXED, "AK3a-P1-02: corrected about kept");
    assertEq(r.body?.about_rejected_reason, "admin_corrected", "AK3a-P1-03: about_rejected_reason admin_corrected");
    assertEq(know("p1")?.email, "post@p1.no", "AK3a-P1-04: the rest of the call written");
    assertTrue(!(r.body?.columns_updated ?? []).includes("about"), "AK3a-P1-05: about absent from columns_updated");
    r = await putAdminKnowledge({ agent_id: "p1", about: CANDIDATE }, { allow_correct: "1" });
    assertEq(aboutOf("p1"), FIXED, "AK3a-P1-06: refused under allow_correct too");
    assertEq(
      (r.body?.corrections ?? []).filter((c: any) => c.field === "about"),
      [{ field: "about", action: "refused", reason: "admin_corrected" }],
      "AK3a-P1-07: corrections[] has one refused/admin_corrected about entry",
    );
    assertEq(r.body?.about_rejected_reason, "admin_corrected", "AK3a-P1-08: about_rejected_reason under allow_correct");

    // ═══ AK3a. PUT /api/marketplace/agents/:id/knowledge (admin key) ══════
    await correctedAgent("m1", OLD, FIXED);
    r = await putMarketplaceKnowledge("m1", { about: OLD, email: "post@m1.no" });
    assertEq(r.status, 200, "AK3a-M-01: admin lane mixed write -> 200");
    assertEq(aboutOf("m1"), FIXED, "AK3a-M-02: corrected about kept");
    assertEq(r.body?.about_rejected_reason, "admin_corrected", "AK3a-M-03: about_rejected_reason admin_corrected");
    assertEq(know("m1")?.email, "post@m1.no", "AK3a-M-04: the rest of the call written");
    r = await putMarketplaceKnowledge("m1", { about: CANDIDATE, dataSource: "owner" });
    assertEq([aboutOf("m1"), r.body?.about_rejected_reason], [FIXED, "admin_corrected"], "AK3a-M-05: dataSource owner on the shared admin key is not the owner");
    r = await putMarketplaceKnowledge("m1", { about: "" });
    assertEq([aboutOf("m1"), r.body?.about_rejected_reason], [FIXED, "admin_corrected"], "AK3a-M-06: clearing the corrected about on the admin lane is refused");

    // ═══ AK3b. newer content-correction / owner write ════════════════════
    r = await correct("m1", FIXED2);
    assertEq([r.body?.results?.[0]?.outcome, aboutOf("m1")], ["written", FIXED2], "AK3b-01: a newer content-correction passes");
    r = await putMarketplaceKnowledge("m1", { about: FIXED });
    assertEq([aboutOf("m1"), r.body?.about_rejected_reason], [FIXED2, "admin_corrected"], "AK3b-02: the guard protects the newer value (marketplace)");
    r = await putAdminKnowledge({ agent_id: "m1", about: FIXED });
    assertEq([aboutOf("m1"), r.body?.about_rejected_reason], [FIXED2, "admin_corrected"], "AK3b-03: the guard protects the newer value (PUT /admin/knowledge)");
    rr = await refresh("m1");
    assertEq([aboutOf("m1"), reasonsOf(rr, "m1")], [FIXED2, ["admin_corrected"]], "AK3b-04: the guard protects the newer value (refresh)");

    const OWNER_TEXT = "Gården på Sømna selger ost, kalvekjøtt og egg i egen gårdsbutikk, og tar imot bestillinger på e-post.";
    r = await putMarketplaceKnowledge("m1", { about: OWNER_TEXT }, { "x-api-key": "key-m1" });
    assertEq([r.status, aboutOf("m1"), r.body?.about_rejected_reason], [200, OWNER_TEXT, undefined], "AK3b-05: owner (API key) write passes");
    assertEq(guard.isAdminCorrectedAbout(db as any, "m1"), false, "AK3b-06: after the owner's write the guard is gone");
    r = await putAdminKnowledge({ agent_id: "m1", about: OLD });
    assertEq([aboutOf("m1"), r.body?.about_rejected_reason], [OLD, undefined], "AK3b-07: an automatic write after the owner's write goes through");

    await correctedAgent("o2", OLD, FIXED);
    r = await putMarketplaceKnowledge("o2", { about: OWNER_TEXT }, { "x-api-key": "key-o2" });
    assertEq(aboutOf("o2"), OWNER_TEXT, "AK3b-08: owner write passes (refresh fixture)");
    judgeCalls.length = 0;
    rr = await refresh("o2");
    assertEq([aboutOf("o2"), reasonsOf(rr, "o2")], [CANDIDATE, []], "AK3b-09: refresh after the owner's write goes through");
    assertTrue(judgeCalls.length > 0, "AK3b-10: judges ran as usual");

    // ═══ AK3c. same value / no correction ════════════════════════════════
    await correctedAgent("s1", OLD, FIXED);
    r = await putAdminKnowledge({ agent_id: "s1", about: FIXED });
    assertEq([r.status, r.body?.about_rejected_reason, aboutOf("s1")], [200, undefined, FIXED], "AK3c-01: PUT /admin/knowledge with the same value -> no refusal");
    r = await putMarketplaceKnowledge("s1", { about: ` ${FIXED} ` });
    assertEq([r.status, r.body?.about_rejected_reason], [200, undefined], "AK3c-02: marketplace with the same (trimmed) value -> no refusal");

    insertAgent("c1", "Gård c1");
    insertKnowledge("c1", OLD);
    r = await putAdminKnowledge({ agent_id: "c1", about: FIXED });
    assertEq([r.status, aboutOf("c1"), r.body?.about_rejected_reason], [200, FIXED, undefined], "AK3c-03: PUT /admin/knowledge without a correction writes as before");
    insertAgent("c2", "Gård c2");
    insertKnowledge("c2", OLD);
    r = await putMarketplaceKnowledge("c2", { about: FIXED });
    assertEq([r.status, aboutOf("c2"), r.body?.about_rejected_reason], [200, FIXED, undefined], "AK3c-04: marketplace admin lane without a correction writes as before");
    insertAgent("c3", "Gård c3");
    insertKnowledge("c3", OLD);
    rr = await refresh("c3");
    assertEq([aboutOf("c3"), reasonsOf(rr, "c3")], [CANDIDATE, []], "AK3c-05: refresh without a correction writes as before");
    assertEq(daily.rfbAboutRepairReason(rr as any, "c3"), { written: true, reason: "about_replaced" }, "AK3c-06: repair reason about_replaced");
  } finally {
    console.log = prevLog;
    try { ccMod?.__setContentCorrectionDbForTesting(null); } catch { /* ignore */ }
    initMod.__setDbForTesting(prevDb as any);
    const restore = (k: string, v: string | undefined) => (v === undefined ? delete process.env[k] : (process.env[k] = v));
    restore("ADMIN_KEY", prevAdminKey);
    restore("ANALYTICS_ADMIN_KEY", prevAnalyticsAdminKey);
    restore("HOMEPAGE_PARKING_DISABLED", prevParking);
    try { db.close(); } catch { /* ignore */ }
  }

  return { passed, failed, failures };
}

if (require.main === module) {
  runAdminCorrectedAboutGuardTests({ log: true }).then((summary) => {
    console.log(`\n${summary.passed} passed, ${summary.failed} failed`);
    for (const f of summary.failures) console.log(f);
    // marketplace.ts keeps module-level timers alive — exit explicitly.
    process.exit(summary.failed > 0 ? 1 : 0);
  });
}
