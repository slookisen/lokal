/**
 * homepage-content-refresh-names-person.test.ts — dev-request
 * 2026-12-04-rfb-om-oss-tekst-uten-privatpersoners-navn, skive 1 (also skive 2
 * of 2026-11-30-rfb-om-oss-tekst-jeg-form-avgjorelse, V30).
 *
 *   AK1 candidate «Gården drives av Kari og Ola Hansen …» is not written; reason
 *       about_names_person in skipped_unsubstantiated; no judge (LLM) call;
 *       rfbAboutRepairReason names it as about_names_person.
 *   AK2 the producer's own name, compounds and a plain third-person text pass
 *       and are written as before.
 *   S4  «familien <surname>» is stopped unless the surname is the producer's own.
 *   Guard unit tests: ambiguous words at sentence start, case, first person wins.
 *
 * Standalone: npx tsx src/routes/homepage-content-refresh-names-person.test.ts
 */

import Database from "better-sqlite3";
import * as initMod from "../database/init";
import { aboutTextGuard, findPersonName, findPersonNames, ABOUT_NAMES_PERSON } from "../services/about-text-guard";

export interface TestSummary {
  passed: number;
  failed: number;
  failures: string[];
}

const NAMES_PERSON =
  "Gården drives av Kari og Ola Hansen på Sømna med melkekyr, egen ysting av hvitost og brunost, og selger kalvekjøtt i sesong.";
const OWN_NAME =
  "Ola Nordmann Gård leverer lam og kje fra Valdres, med egen slakting og foredling av spekepølse og fenalår til private kunder.";
const THIRD_PERSON =
  "Gården på Sømna driver med melkekyr, egen ysting av hvitost og brunost, og selger kalvekjøtt i sesong til både private og restauranter.";

function pageHtml(text: string): string {
  return `<html><head><title>Gård</title><meta property="og:description" content="${text}"></head><body><h1>Gård</h1><p>${text}</p></body></html>`;
}

export async function runHomepageContentRefreshNamesPersonTests(opts: { log?: boolean } = {}): Promise<TestSummary> {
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
  const stopped = { ok: false, reason: "about_names_person" };

  // ── pure guard ────────────────────────────────────────────────────────
  assertEq(ABOUT_NAMES_PERSON, "about_names_person", "constant");
  assertEq(aboutTextGuard("Gården drives av Kari og Ola Hansen."), stopped, "AK1: «Kari og Ola Hansen» is stopped");
  assertEq(findPersonName("Gården drives av Kari og Ola Hansen."), "Kari", "AK1: the first name found is reported");
  assertEq(
    aboutTextGuard("Ola Nordmann Gård leverer lam og kje fra Valdres.", { producerName: "Ola Nordmann Gård" }),
    { ok: true },
    "AK2: the producer's own name is not a private person",
  );
  assertEq(
    aboutTextGuard("Ola Nordmann Gård leverer lam og kje fra Valdres."),
    stopped,
    "AK2: without the producer name the same text is stopped",
  );
  assertEq(
    aboutTextGuard("Gården drives av Kari og Ola.", { producerName: "Ola Nordmann Gård" }),
    stopped,
    "AK2: a name outside the producer's own name still stops the text",
  );
  for (const t of [
    "Olavsgården ligger i Gudbrandsdalen.",
    "Kristiansand har mange gårder.",
    "Gården leverer lam og kje fra Valdres.",
    "Per kilo koster lammet 180 kroner.",
    "Hans gård ligger ved sjøen",
    "Lammet selges i hele skrotter. Per kilo koster det 180 kroner.",
    "Åpent hver lørdag:\nDag og kveld etter avtale.",
    "«Stein og jord» er gårdens motto.",
    "Gården til kari ligger ved fjorden.",
    "Gården leverer melk til Tine.",
    "KARI OG OLA",
  ]) {
    assertEq(aboutTextGuard(t), { ok: true }, `guard: «${t}» passes`);
  }
  for (const t of [
    "Gården drives sammen med Per.",
    "Gården ble overtatt av Hans i 1990.",
    "Gården ligger ved sjøen, og Bjørn driver den.",
    "Ingrid og Øystein selger honning.",
    "Anne-Lise selger honning.",
    "Gården ble ryddet av Ola Haugen i 1820.",
  ]) {
    assertEq(aboutTextGuard(t), stopped, `guard: «${t}» is stopped`);
  }
  // ── S4: the surname in «familien <surname>» ───────────────────────────
  for (const t of [
    "Gården leverer lam fra familien Rettedal på Jæren.",
    "Familien Rettedal har drevet gården siden 1920.",
    "Gården eies av familie Rettedal.",
    "Garden er driven av familia Rettedal.",
    "Barnefamilien Rettedal driver gården.",
    "Gården eies av familien Berg-Rettedal.",
    "Gården eies av familien van Rettedal.",
    "Gården eies av familien\u00a0Rettedal.",
  ]) {
    assertEq(aboutTextGuard(t), stopped, `S4: «${t}» is stopped`);
  }
  assertEq(findPersonNames("Gården drives av familiene Rettedal, Sømme og Aarrestad."), ["Rettedal", "Sømme", "Aarrestad"], "S4: every surname after «familiene»");
  assertEq(findPersonNames("Familien Rettedal og Kari driver gården."), ["Rettedal", "Kari"], "S4: surname and given name, in order");
  assertEq(
    findPersonNames("Gården drives av familiene Rettedal og Sømme.", "Rettedal Gård"),
    ["Sømme"],
    "S4: the other family still counts when the first is the producer's own name",
  );
  for (const [t, producerName] of [
    ["Familien Rettedal har drevet gården siden 1920.", "Rettedal Gård"],
    ["Besøk familien Rettedals gårdsbutikk.", "Rettedal Gård"],
    ["Gården er et familiebruk på Jæren.", null],
    ["Familien på Jæren leverer lam.", null],
    ["Familiens Angus-kyr beiter ute.", null],
    ["Et tilbud for hele familien. Åpent hver lørdag.", null],
    ["Et tilbud for hele familien\nÅpent hver lørdag.", null],
    ["Familien Rettedal og Jæren Kjøtt leverer lam.", "Rettedal Gård"],
    ["Lam fra Rettedal på Jæren.", null],
  ] as const) {
    assertEq(aboutTextGuard(t, { producerName }), { ok: true }, `S4: «${t}» passes (producer ${producerName})`);
  }
  assertEq(aboutTextGuard("Vi driver gården sammen med Kari."), { ok: false, reason: "about_first_person" }, "first person wins over a name");

const prevDb = initMod.__peekDbForTesting();
  const prevAdminKey = process.env.ADMIN_KEY;
  const prevParking = process.env.HOMEPAGE_PARKING_DISABLED;
  const prevLog = console.log;
  delete process.env.HOMEPAGE_PARKING_DISABLED;
  process.env.ADMIN_KEY = process.env.ADMIN_KEY || "hcr-names-person-test-key";

  const mod = require("./admin-knowledge") as typeof import("./admin-knowledge");
  const daily = require("../services/rfb-marketing-daily") as typeof import("../services/rfb-marketing-daily");

  const db = new Database(":memory:");
  db.pragma("foreign_keys = OFF");
  initMod.__setDbForTesting(db as any);
  initMod.__initSchemaForTesting(db as any);

  function seed(id: string, name: string): void {
    const url = `https://${id}.np-test.no`;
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
      [{ agent_id: id, name, homepage_url: `https://${id}.np-test.no` }] as any,
      { dryRun: false, fetchImpl: pageFetch, aboutJudges: judges, ...extra },
    );
  const reasonsOf = (r: any, id: string): string[] => r.skipped_unsubstantiated.filter((s: any) => s.agent_id === id).map((s: any) => s.reason);

  try {
    console.log = () => undefined;
    assertEq(mod.HCR_ABOUT_NAMES_PERSON, "about_names_person", "constant exported from admin-knowledge");

    // AK1
    seed("np1", "Gård np1");
    pages["np1.np-test.no"] = pageHtml(NAMES_PERSON);
    const r1 = await refresh("np1", "Gård np1");
    assertEq(aboutOf("np1"), null, "AK1: candidate naming a person is not written");
    assertEq(reasonsOf(r1, "np1"), ["about_names_person"], "AK1: reason about_names_person in skipped_unsubstantiated");
    assertEq(judgeCalls, [], "AK1: stopped before the judges (no LLM call)");
    assertEq(
      daily.rfbAboutRepairReason(r1 as any, "np1"),
      { written: false, reason: "about_names_person" },
      "AK1: rfbAboutRepairReason has its own code",
    );

    // AK2: the producer's own name
    seed("np2", "Ola Nordmann Gård");
    pages["np2.np-test.no"] = pageHtml(OWN_NAME);
    const r2 = await refresh("np2", "Ola Nordmann Gård");
    assertEq([aboutOf("np2"), reasonsOf(r2, "np2")], [OWN_NAME, []], "AK2: text naming the producer itself is written");

    // AK2: plain third person
    seed("np3", "Gård np3");
    pages["np3.np-test.no"] = pageHtml(THIRD_PERSON);
    const r3 = await refresh("np3", "Gård np3");
    assertEq([aboutOf("np3"), reasonsOf(r3, "np3")], [THIRD_PERSON, []], "AK2: third-person text without names is written as before");
    assertEq(daily.rfbAboutRepairReason(r3 as any, "np3"), { written: true, reason: "about_replaced" }, "AK2: repair reason about_replaced");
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
  runHomepageContentRefreshNamesPersonTests({ log: true }).then((r) => {
    console.log(`\nhomepage-content-refresh-names-person: ${r.passed} passed, ${r.failed} failed`);
    for (const f of r.failures) console.log(f);
    process.exit(r.failed > 0 ? 1 : 0);
  });
}
