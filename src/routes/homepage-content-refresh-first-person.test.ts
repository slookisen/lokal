/**
 * homepage-content-refresh-first-person.test.ts — dev-request
 * 2026-11-30-rfb-om-oss-tekst-jeg-form-avgjorelse, skive 1 (V30).
 *
 *   S1-1 candidate «Vi driver gården …» is not written; reason about_first_person
 *        in skipped_unsubstantiated; no judge (LLM) call; rfbAboutRepairReason
 *        names it as about_first_person.
 *   S1-2 a third-person text (also one that contains the producer's name) is
 *        written as before.
 *   S1-3 about-text-guard unit tests: whole words only (æøå aware).
 *
 * Standalone: npx tsx src/routes/homepage-content-refresh-first-person.test.ts
 */

import Database from "better-sqlite3";
import * as initMod from "../database/init";
import { aboutTextGuard, hasFirstPersonPronoun, ABOUT_FIRST_PERSON } from "../services/about-text-guard";

export interface TestSummary {
  passed: number;
  failed: number;
  failures: string[];
}

const FIRST_PERSON =
  "Vi driver gården på Sømna med melkekyr, egen ysting av hvitost og brunost, og selger kalvekjøtt i sesong til både private og restauranter.";
const THIRD_PERSON =
  "Gården på Sømna driver med melkekyr, egen ysting av hvitost og brunost, og selger kalvekjøtt i sesong til både private og restauranter.";
const THIRD_PERSON_NAMED =
  "Gård fp3 på Sømna driver med melkekyr, egen ysting av hvitost og brunost, og selger kalvekjøtt i sesong til både private og restauranter.";

function pageHtml(text: string): string {
  return `<html><head><title>Gård</title><meta property="og:description" content="${text}"></head><body><h1>Gård</h1><p>${text}</p></body></html>`;
}

export async function runHomepageContentRefreshFirstPersonTests(opts: { log?: boolean } = {}): Promise<TestSummary> {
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

  // ── S1-3: pure guard ──────────────────────────────────────────────────
  for (const t of ["Vigdis", "Minnesund", "Jegersborg", "Ossian", "Vårstølen", "Vigdis driver Minnesund gård", "Gården leverer ost.", "Mineral og Mitten"]) {
    assertEq(aboutTextGuard(t), { ok: true }, `S1-3: «${t}» is not stopped (whole words only)`);
  }
  for (const t of ["vi", "Vi", "VI", "Hos oss.", "oss.", "(vår)", "våre", "mitt", "vårt", "Vår gård", "ÅRETS GÅRD ER VÅRE", "meg", "min", "mine", "jeg", "Gården er der, vi lager ost", "Her\nvi"]) {
    assertEq(aboutTextGuard(t), { ok: false, reason: "about_first_person" }, `S1-3: «${t}» is stopped`);
  }
  assertEq([ABOUT_FIRST_PERSON, hasFirstPersonPronoun("Ola Nordmann driver Gården AS")], ["about_first_person", false], "S1-3: constant and a named third-person text passes");

  const prevDb = initMod.__peekDbForTesting();
  const prevAdminKey = process.env.ADMIN_KEY;
  const prevParking = process.env.HOMEPAGE_PARKING_DISABLED;
  const prevLog = console.log;
  delete process.env.HOMEPAGE_PARKING_DISABLED;
  process.env.ADMIN_KEY = process.env.ADMIN_KEY || "hcr-first-person-test-key";

  const mod = require("./admin-knowledge") as typeof import("./admin-knowledge");
  const daily = require("../services/rfb-marketing-daily") as typeof import("../services/rfb-marketing-daily");

  const db = new Database(":memory:");
  db.pragma("foreign_keys = OFF");
  initMod.__setDbForTesting(db as any);
  initMod.__initSchemaForTesting(db as any);

  function seed(id: string, name: string): void {
    const url = `https://${id}.fp-test.no`;
    db.prepare(
      `INSERT INTO agents (id, name, description, provider, contact_email, url, role, api_key, categories)
       VALUES (?, ?, '', 'test', '', ?, 'producer', ?, NULL)`,
    ).run(id, name, url, `key-${id}`);
    db.prepare(
      `INSERT INTO agent_knowledge (agent_id, website, about, products, field_provenance, curated_fields, updated_at)
       VALUES (?, ?, NULL, '[]', '{}', '{}', '2020-01-01T00:00:00.000Z')`,
    ).run(id, url);
  }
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
  const aboutOf = (id: string) => (db.prepare(`SELECT about FROM agent_knowledge WHERE agent_id = ?`).get(id) as any)?.about ?? null;
  const refresh = (id: string, name: string, extra: Record<string, unknown> = {}) =>
    mod.refreshHomepageContent(
      db as any,
      [{ agent_id: id, name, homepage_url: `https://${id}.fp-test.no` }] as any,
      { dryRun: false, fetchImpl: pageFetch, aboutJudges: judges, ...extra },
    );
  const reasonsOf = (r: any, id: string): string[] => r.skipped_unsubstantiated.filter((s: any) => s.agent_id === id).map((s: any) => s.reason);

  try {
    console.log = () => undefined;
    assertEq(mod.HCR_ABOUT_FIRST_PERSON, "about_first_person", "constant exported from admin-knowledge");

    // S1-1
    seed("fp1", "Gård fp1");
    pages["fp1.fp-test.no"] = pageHtml(FIRST_PERSON);
    const r1 = await refresh("fp1", "Gård fp1");
    assertEq(aboutOf("fp1"), null, "S1-1: first-person candidate is not written");
    assertEq(reasonsOf(r1, "fp1"), ["about_first_person"], "S1-1: reason about_first_person in skipped_unsubstantiated");
    assertEq(judgeCalls, [], "S1-1: stopped before the judges (no LLM call)");
    assertEq(
      daily.rfbAboutRepairReason(r1 as any, "fp1"),
      { written: false, reason: "about_first_person" },
      "S1-1: rfbAboutRepairReason has its own code",
    );

    // S1-2
    seed("fp2", "Gård fp2");
    pages["fp2.fp-test.no"] = pageHtml(THIRD_PERSON);
    const r2 = await refresh("fp2", "Gård fp2");
    assertEq([aboutOf("fp2"), reasonsOf(r2, "fp2")], [THIRD_PERSON, []], "S1-2: third-person text is written as before");
    assertEq(daily.rfbAboutRepairReason(r2 as any, "fp2"), { written: true, reason: "about_replaced" }, "S1-2: repair reason about_replaced");

    // S1-2b: text with the producer's name, third person
    seed("fp3", "Gård fp3");
    pages["fp3.fp-test.no"] = pageHtml(THIRD_PERSON_NAMED);
    const r3 = await refresh("fp3", "Gård fp3");
    assertEq([aboutOf("fp3"), reasonsOf(r3, "fp3")], [THIRD_PERSON_NAMED, []], "S1-2: third-person text naming the producer is written");
  } finally {
    console.log = prevLog;
    const restore = (k: string, v: string | undefined) => (v === undefined ? delete process.env[k] : (process.env[k] = v));
    restore("ADMIN_KEY", prevAdminKey);
    restore("HOMEPAGE_PARKING_DISABLED", prevParking);
    initMod.__setDbForTesting(prevDb as any);
    try {
      db.close();
    } catch {
      /* ignore */
    }
  }
  return { passed, failed, failures };
}

if (require.main === module) {
  runHomepageContentRefreshFirstPersonTests({ log: true }).then((r) => {
    console.log(`\nhomepage-content-refresh-first-person: ${r.passed} passed, ${r.failed} failed`);
    for (const f of r.failures) console.log(f);
    process.exit(r.failed > 0 ? 1 : 0);
  });
}
