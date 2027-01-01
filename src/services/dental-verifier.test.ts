/**
 * dental-verifier.test.ts — unit + integration tests for
 * src/services/dental-verifier.ts (dev-request
 * 2026-09-02-dental-verifier-website-ownership).
 *
 * Two blocks:
 *   1. Pure-function unit tests (no DB, no network) for the small exported
 *      helpers -- countRichFields, websiteOwnershipMatch,
 *      isWebsiteOwnershipCacheFresh, interpretBrregResult,
 *      computeDentalVerifiedRule.
 *   2. Integration tests driving the real runDentalVerifierBatch()
 *      entrypoint against an in-memory dental.db, with brregLookupFn/
 *      fetchPageFn/now all injected (test seams -- never a real network
 *      call), covering: the verified rule end-to-end, the downgrade rule
 *      (3x website_ownership_streak), "any success resets the streak",
 *      the Brreg-dissolved/bankrupt inactive path, the 7-day homepage
 *      cache/TTL, the offentlig_klinikk+directory_url verified path, the
 *      NACE-mismatch review path, specialists_verified, and that a
 *      'rejected' clinic is never re-picked/promoted, and that the picker
 *      orders enrichment_state='enriched' rows first.
 *   Plus pure tests for the scheduler gate / batch-size helpers in
 *   dental-verifier-scheduler.ts, the hourly tick (slice V9: write-pause
 *   skip, daily inactive cap + run-ledger alert, normal run below the cap),
 *   and block M: the cap against the in-memory dental.db.
 *
 * Same fixture/mocking discipline as dental-wrong-entity-streak.test.ts:
 * DENTAL_DB_PATH=":memory:", db-factory reset + require-cache clear
 * around each in-process DB, injectable fns rather than real network.
 *
 * Two ways to run:
 *   1. Standalone:  npx tsx src/services/dental-verifier.test.ts
 *   2. Wired into the gate: tests/test.ts imports runDentalVerifierTests()
 *      and folds its pass/fail counts into the `npm test` summary.
 */

import {
  countRichFields,
  websiteOwnershipMatch,
  isWebsiteOwnershipCacheFresh,
  interpretBrregResult,
  computeDentalVerifiedRule,
  DENTAL_RICH_FIELDS,
  coreClinicName,
  findOwnershipSubpages,
  DENTAL_VERIFIER_HOMEPAGE_CACHE_MS,
  type DentalVerifierCandidateRow,
} from "./dental-verifier";
import {
  shouldRunDentalVerifierScheduler,
  resolveDentalVerifierSchedulerBatchSize,
  DENTAL_VERIFIER_SCHEDULER_DEFAULT_BATCH_SIZE,
  DENTAL_VERIFIER_SCHEDULER_MAX_BATCH_SIZE,
  DENTAL_VERIFIER_DAILY_INACTIVE_CAP,
  runDentalVerifierSchedulerTick,
  buildDentalVerifierDailyCapAlert,
  countDentalVerifierInactivationsOnUtcDay,
  utcDayOf,
  type DentalVerifierTickDeps,
} from "./dental-verifier-scheduler";
import { countDentalVerificationGaps } from "./dental-verification-gaps";
import type { RunEnvelope } from "../types/run-envelope";
import type { EnrichmentWritePausedBody } from "./enrichment-write-pause";
import type { BrregVerifyResult } from "./brreg-client";
import type { FetchPageResult } from "./fetch-page";

export interface TestSummary {
  passed: number;
  failed: number;
  failures: string[];
}

export async function runDentalVerifierTests(opts: { log?: boolean } = {}): Promise<TestSummary> {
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

  // ═══════════════════════════════════════════════════════════════════
  // Block 1: pure-function unit tests (no DB, no network)
  // ═══════════════════════════════════════════════════════════════════

  // ── countRichFields ─────────────────────────────────────────────────
  assertEq(countRichFields({}), 0, "rich-01: empty row -> 0 rich fields");
  assertEq(countRichFields({ om_oss: "  " }), 0, "rich-02: whitespace-only om_oss doesn't count");
  assertEq(countRichFields({ om_oss: "Vi er en moderne tannklinikk." }), 1, "rich-03: real om_oss text -> 1");
  assertEq(countRichFields({ specialists: "[]" }), 0, "rich-04: stored '[]' doesn't count (never written by jsonOrNull, defensively guarded anyway)");
  assertEq(countRichFields({ treatments_subtypes: "{}" }), 0, "rich-05: stored '{}' doesn't count");
  assertEq(
    countRichFields({
      om_oss: "Om klinikken vår",
      specialists: JSON.stringify([{ name: "Kari Nordmann", specialty: "endodonti" }]),
      treatment_tech: JSON.stringify(["laser", "cbct"]),
    }),
    3,
    "rich-06: om_oss + specialists + treatment_tech all populated -> 3"
  );
  assertEq(
    countRichFields({ treatments_subtypes: JSON.stringify({ fyllinger: ["hvit", "amalgam"] }) }),
    1,
    "rich-07: non-empty JSON object counts"
  );
  assertEq(countRichFields({ social_media: "not valid json {" }), 1, "rich-08: malformed-but-nonempty text still counts (write-bug tolerant, not silently 'not rich')");

  // ── websiteOwnershipMatch ───────────────────────────────────────────
  {
    const r = websiteOwnershipMatch("Kontakt oss. Org.nr: 911 234 567. Velkommen!", {
      orgNr: "911234567",
      navn: "Bjørn Tannlege AS",
      poststed: "Oslo",
      postnummer: "0150",
    });
    assertEq(r, { matched: true, reason: "org_nr" }, "wom-01: spaced org-nr on page matches stored bare org-nr");
  }
  {
    const r = websiteOwnershipMatch("Velkommen til Bjørn Tannlege. Vi holder til i Oslo sentrum.", {
      orgNr: "911234567",
      navn: "Bjørn Tannlege AS",
      poststed: "Oslo",
      postnummer: "0150",
    });
    assertEq(r, { matched: true, reason: "name_location" }, "wom-02: core name (AS stripped) + poststed both present -> matched");
  }
  {
    const r = websiteOwnershipMatch("Velkommen til Bjørn Tannlege.", {
      orgNr: "911234567",
      navn: "Bjørn Tannlege AS",
      poststed: "Oslo",
      postnummer: "0150",
    });
    assertTrue(!r.matched, "wom-03: name present but NO location signal at all -> not matched");
  }
  {
    const r = websiteOwnershipMatch("Book time hos en av våre tannleger i Oslo.", {
      orgNr: "911234567",
      navn: "Bjørn Tannlege AS",
      poststed: "Oslo",
      postnummer: "0150",
    });
    assertTrue(!r.matched, "wom-04: directory-style page mentioning only the city, not this clinic's name -> not matched");
  }
  {
    const r = websiteOwnershipMatch("Tannklinikken ligger i postnummer 0150 Oslo sentrum.", {
      orgNr: null,
      navn: "Helt Annet Navn AS",
      poststed: "Oslo",
      postnummer: "0150",
    });
    assertTrue(!r.matched, "wom-05: location present but wrong clinic name -> not matched (never location-only)");
  }
  assertEq(coreClinicName("Bjørn Tannlege AS"), "Bjørn Tannlege", "wom-06: coreClinicName strips trailing AS");
  assertEq(coreClinicName("Nordre Tannhelse ENK"), "Nordre Tannhelse", "wom-07: coreClinicName strips trailing ENK");

  // ── findOwnershipSubpages ───────────────────────────────────────────
  {
    const at = "https://klinikk.no/";
    const link = (href: string, text = "x") => `<a class="m" href="${href}">${text}</a>`;
    assertEq(
      findOwnershipSubpages(link("/personvern") + link("/om-oss") + link("/priser") + link("/kontakt") + link("/kontakt-skjema"), at),
      ["https://klinikk.no/kontakt", "https://klinikk.no/om-oss", "https://klinikk.no/personvern"],
      "sub-01: contact, about and privacy, three at most",
    );
    assertEq(
      findOwnershipSubpages(link("https://annen.no/kontakt") + link("https://annen.no/personvern") + link("mailto:kontakt@klinikk.no") + link("#kontakt") + link("/produkter") + link("/"), at),
      [],
      "sub-02: no other host, no mail link, no in-page anchor, no product page",
    );
    assertEq(findOwnershipSubpages(link("https://annen.no/personvern") + link("/privacy-policy"), at), ["https://klinikk.no/privacy-policy"], "sub-03: another host's privacy page does not hide our own");
    assertEq(findOwnershipSubpages(link("/kontakt-personvern"), at), ["https://klinikk.no/kontakt-personvern"], "sub-04: the same page is not listed twice");
    assertEq(findOwnershipSubpages(link("/logout?next=/personvern") + link("http://[/personvern") + link("/personvern#info"), at), ["https://klinikk.no/personvern"], "sub-06: only the path names a privacy page, and an unusable address is skipped");
    assertEq(findOwnershipSubpages(link("/kontakt"), "not a url"), [], "sub-05: a broken page address gives nothing, never throws");
  }

  // ── isWebsiteOwnershipCacheFresh ────────────────────────────────────
  {
    const now = Date.parse("2026-09-04T12:00:00.000Z");
    const twoDaysAgo = new Date(now - 2 * 86_400_000).toISOString();
    const eightDaysAgo = new Date(now - 8 * 86_400_000).toISOString();
    assertTrue(isWebsiteOwnershipCacheFresh("verified", twoDaysAgo, now), "ttl-01: 2 days ago, verified -> fresh");
    assertTrue(isWebsiteOwnershipCacheFresh("unverified", twoDaysAgo, now), "ttl-02: 2 days ago, unverified -> ALSO fresh (spec: successfully fetched, whether or not it matched)");
    assertTrue(!isWebsiteOwnershipCacheFresh("verified", eightDaysAgo, now), "ttl-03: 8 days ago -> stale");
    assertTrue(!isWebsiteOwnershipCacheFresh(null, twoDaysAgo, now), "ttl-04: never-checked (null status) -> never fresh");
    assertTrue(!isWebsiteOwnershipCacheFresh("verified", null, now), "ttl-05: no checked_at timestamp -> never fresh");
    assertTrue(!isWebsiteOwnershipCacheFresh("n/a", twoDaysAgo, now), "ttl-06: 'n/a' never counts as a cached fetch");
    assertEq(DENTAL_VERIFIER_HOMEPAGE_CACHE_MS, 7 * 86_400_000, "ttl-07: cache window constant is exactly 7 days");
  }

  // ── interpretBrregResult ────────────────────────────────────────────
  function fakeBrreg(over: Partial<BrregVerifyResult>): BrregVerifyResult {
    return {
      exists: true,
      active: true,
      name: "Test AS",
      nace: [],
      registrertDato: null,
      slettetDato: null,
      flag: null,
      employees: null,
      ...over,
    };
  }
  assertEq(
    interpretBrregResult(fakeBrreg({ nace: ["86.230"] })),
    { status: "active", naceMismatch: false },
    "brreg-01: active + allowed dental NACE -> active, no mismatch"
  );
  assertEq(
    interpretBrregResult(fakeBrreg({ nace: ["47.110"] })),
    { status: "active", naceMismatch: true },
    "brreg-02: active + only a non-dental NACE code -> active status, naceMismatch=true"
  );
  assertEq(
    interpretBrregResult(fakeBrreg({ nace: [] })),
    { status: "active", naceMismatch: false },
    "brreg-03: active + NO nace on file at all -> never flagged (no data to mismatch on)"
  );
  assertEq(
    interpretBrregResult(fakeBrreg({ active: false, flag: "dissolved", slettetDato: "2026-01-01" })),
    { status: "dissolved", naceMismatch: false },
    "brreg-04: dissolved"
  );
  assertEq(
    interpretBrregResult(fakeBrreg({ active: false, flag: "bankrupt" })),
    { status: "bankrupt", naceMismatch: false },
    "brreg-05: bankrupt"
  );
  assertEq(
    interpretBrregResult({ exists: false, active: false, name: null, nace: [], registrertDato: null, slettetDato: null, flag: "no_orgnr", employees: null }),
    { status: "orgnr_not_found_or_unreachable", naceMismatch: false },
    "brreg-06: exists:false (404 or network failure, indistinguishable) -> ambiguous bucket, never a confirmed-dead verdict"
  );
  assertEq(
    interpretBrregResult(fakeBrreg({ active: false, flag: null })),
    { status: "inactive_other", naceMismatch: false },
    "brreg-07: exists:true, active:false, flag:null (underAvvikling/tvangsopplosning) -> confirmed inactive_other, not the ambiguous bucket"
  );

  // ── computeDentalVerifiedRule ───────────────────────────────────────
  assertTrue(
    computeDentalVerifiedRule({ brregStatus: "active", websiteOwnership: "verified", catalogClass: "klinikk", directoryUrl: null, richFieldCount: 3 }),
    "vr-01: active + website verified + 3 rich fields -> verified"
  );
  assertTrue(
    !computeDentalVerifiedRule({ brregStatus: "active", websiteOwnership: "verified", catalogClass: "klinikk", directoryUrl: null, richFieldCount: 2 }),
    "vr-02: only 2 rich fields -> not verified"
  );
  assertTrue(
    !computeDentalVerifiedRule({ brregStatus: "dissolved", websiteOwnership: "verified", catalogClass: "klinikk", directoryUrl: null, richFieldCount: 5 }),
    "vr-03: brreg not active -> never verified regardless of everything else"
  );
  assertTrue(
    !computeDentalVerifiedRule({ brregStatus: "active", websiteOwnership: "unverified", catalogClass: "klinikk", directoryUrl: null, richFieldCount: 5 }),
    "vr-04: klinikk with unverified website and no directory_url escape hatch -> not verified"
  );
  assertTrue(
    computeDentalVerifiedRule({ brregStatus: "active", websiteOwnership: "n/a", catalogClass: "offentlig_klinikk", directoryUrl: "https://mrfylke.no/tannhelse/klinikk-1", richFieldCount: 3 }),
    "vr-05: offentlig_klinikk with directory_url present -> verified even with no own website"
  );
  assertTrue(
    !computeDentalVerifiedRule({ brregStatus: "active", websiteOwnership: "n/a", catalogClass: "offentlig_klinikk", directoryUrl: null, richFieldCount: 5 }),
    "vr-06: offentlig_klinikk but NO directory_url and no verified website -> not verified"
  );
  assertTrue(
    !computeDentalVerifiedRule({ brregStatus: "active", websiteOwnership: "unverified", catalogClass: "klinikk", directoryUrl: "https://x.no", richFieldCount: 3 }),
    "vr-07: a plain klinikk's directory_url does NOT count as the escape hatch -- only offentlig_klinikk gets it"
  );

  // ── Scheduler gate + batch-size resolution (dental-verifier-scheduler.ts) ──
  assertEq(shouldRunDentalVerifierScheduler({}), false, "sch-01: no flags -> scheduler off");
  assertEq(shouldRunDentalVerifierScheduler({ DENTAL_VERIFIER_SCHEDULER_ENABLED: "1" }), false, "sch-02: scheduler flag alone (dental off) -> off");
  assertEq(shouldRunDentalVerifierScheduler({ ENABLE_DENTAL: "1" }), false, "sch-03: dental on but scheduler flag unset -> off");
  assertEq(shouldRunDentalVerifierScheduler({ DENTAL_VERIFIER_SCHEDULER_ENABLED: "true", ENABLE_DENTAL: "1" }), false, "sch-04: 'true' is not '1' -> off");
  assertEq(shouldRunDentalVerifierScheduler({ DENTAL_VERIFIER_SCHEDULER_ENABLED: "1", ENABLE_DENTAL: "0" }), false, "sch-05: ENABLE_DENTAL=0 -> off");
  assertEq(shouldRunDentalVerifierScheduler({ DENTAL_VERIFIER_SCHEDULER_ENABLED: " 1", ENABLE_DENTAL: "1" }), false, "sch-06: whitespace-padded flag is not exactly '1' -> off");
  assertEq(shouldRunDentalVerifierScheduler({ DENTAL_VERIFIER_SCHEDULER_ENABLED: "1", ENABLE_DENTAL: "1" }), true, "sch-07: both flags exactly '1' -> on");

  const D = DENTAL_VERIFIER_SCHEDULER_DEFAULT_BATCH_SIZE;
  const M = DENTAL_VERIFIER_SCHEDULER_MAX_BATCH_SIZE;
  assertEq(D, 30, "bs-00: conservative default is 30");
  assertEq(M, 200, "bs-00b: cap is 200");
  assertEq(resolveDentalVerifierSchedulerBatchSize({}), D, "bs-01: missing -> default");
  assertEq(resolveDentalVerifierSchedulerBatchSize({ DENTAL_VERIFIER_BATCH_SIZE: "" }), D, "bs-02: empty -> default");
  assertEq(resolveDentalVerifierSchedulerBatchSize({ DENTAL_VERIFIER_BATCH_SIZE: "abc" }), D, "bs-03: non-numeric -> default");
  assertEq(resolveDentalVerifierSchedulerBatchSize({ DENTAL_VERIFIER_BATCH_SIZE: "0" }), D, "bs-04: zero -> default");
  assertEq(resolveDentalVerifierSchedulerBatchSize({ DENTAL_VERIFIER_BATCH_SIZE: "-5" }), D, "bs-05: negative -> default");
  assertEq(resolveDentalVerifierSchedulerBatchSize({ DENTAL_VERIFIER_BATCH_SIZE: "12abc" }), D, "bs-06: trailing garbage -> default");
  assertEq(resolveDentalVerifierSchedulerBatchSize({ DENTAL_VERIFIER_BATCH_SIZE: "7.5" }), D, "bs-07: decimal -> default");
  assertEq(resolveDentalVerifierSchedulerBatchSize({ DENTAL_VERIFIER_BATCH_SIZE: "50" }), 50, "bs-08: valid value used as-is");
  assertEq(resolveDentalVerifierSchedulerBatchSize({ DENTAL_VERIFIER_BATCH_SIZE: " 75 " }), 75, "bs-09: surrounding whitespace tolerated");
  assertEq(resolveDentalVerifierSchedulerBatchSize({ DENTAL_VERIFIER_BATCH_SIZE: "200" }), 200, "bs-10: exactly the cap -> cap");
  assertEq(resolveDentalVerifierSchedulerBatchSize({ DENTAL_VERIFIER_BATCH_SIZE: "100000" }), M, "bs-11: huge value capped");
  assertEq(resolveDentalVerifierSchedulerBatchSize({ DENTAL_VERIFIER_BATCH_SIZE: "99999999999999999999999" }), M, "bs-12: absurdly huge value capped");
  assertEq(resolveDentalVerifierSchedulerBatchSize({ DENTAL_VERIFIER_BATCH_SIZE: "1" }), 1, "bs-13: minimum 1 accepted");

  // ── Hourly tick (slice V9): write-pause, daily inactive cap, normal run ──
  {
    const T0 = Date.parse("2026-12-06T10:00:00.000Z");
    const pausedBody = (failClosed: boolean): EnrichmentWritePausedBody => ({
      error: "paused", paused: true, vertical: "dental", reason: "test pause", triggered_at: null, fail_closed: failClosed,
    });
    const fakeResults = (n: number, inactive: number) =>
      Array.from({ length: n }, (_, i) => ({ new_verification_status: i === 0 ? "verified" : "pending_verify", new_is_inactive: i < inactive }));
    function harness(over: Partial<DentalVerifierTickDeps> & { count?: number; inactive?: number; processed?: number } = {}) {
      const calls = { count: 0, batch: [] as Array<{ batchSize: number; maxNewInactive: number }>, alerts: [] as RunEnvelope[] };
      const deps: DentalVerifierTickDeps = {
        batchSize: 30,
        now: () => T0,
        pauseBlock: () => null,
        countInactivatedOnDay: () => { calls.count++; return over.count ?? 0; },
        runBatch: async (o) => { calls.batch.push(o); return { run_id: "run-x", results: fakeResults(over.processed ?? 5, over.inactive ?? 0) }; },
        recordAlert: (e) => { calls.alerts.push(e); },
        log: () => {},
        warn: () => {},
        ...over,
      };
      return { deps, calls };
    }

    assertEq(DENTAL_VERIFIER_DAILY_INACTIVE_CAP, 10, "tick-00: the daily inactive cap is 10");

    {
      const { deps, calls } = harness({ pauseBlock: () => pausedBody(false) });
      const out = await runDentalVerifierSchedulerTick(deps);
      assertEq(out.kind, "paused", "tick-01: write-pause on -> tick reports paused");
      assertEq([calls.batch.length, calls.count, calls.alerts.length], [0, 0, 0], "tick-02: write-pause on -> no batch run, no count, no alert");
    }
    {
      const { deps, calls } = harness({ pauseBlock: () => pausedBody(true) });
      const out = await runDentalVerifierSchedulerTick(deps);
      assertTrue(out.kind === "paused" && out.fail_closed === true && calls.batch.length === 0, "tick-03: a failed pause lookup (fail_closed) also skips the batch");
    }
    {
      const { deps, calls } = harness({ count: 4, inactive: 2, processed: 5 });
      const out = await runDentalVerifierSchedulerTick(deps);
      assertEq(calls.batch, [{ batchSize: 30, maxNewInactive: 6 }], "tick-04: below the cap -> one batch, batch size unchanged, told to stop at the remaining 6");
      assertTrue(out.kind === "ran" && out.processed === 5 && out.newly_inactive === 2 && out.inactivated_today === 6 && !out.cap_reached,
        "tick-05: below the cap -> runs normally and reports the day's count");
      assertEq(calls.alerts.length, 0, "tick-06: below the cap -> no alert");
    }
    {
      const { deps, calls } = harness({ count: 0, inactive: 0, processed: 30 });
      const out = await runDentalVerifierSchedulerTick(deps);
      assertTrue(out.kind === "ran" && calls.batch[0]?.maxNewInactive === 10 && calls.alerts.length === 0, "tick-07: a fresh day -> the batch may set up to 10 inactive, no alert");
    }
    {
      const { deps, calls } = harness({ count: 10 });
      const out = await runDentalVerifierSchedulerTick(deps);
      assertEq(out.kind, "capped", "tick-08: 10 inactivated today -> tick stops");
      assertEq(calls.batch.length, 0, "tick-09: cap reached -> no batch run");
      assertEq(calls.alerts.length, 1, "tick-10: cap reached -> one alert recorded");
      const a = calls.alerts[0];
      assertTrue(!!a && a.run_id === "run-2026-12-06-dental-verifier-scheduler-daily-cap-dental" && a.status === "partial" &&
        a.vertical === "dental" && a.agent === "dental-verifier-scheduler" && (a.notes ?? "").includes("10") && (a.notes ?? "").length < 500,
        "tick-11: the alert is a 'partial' run-ledger row for dental, fixed run_id per UTC day (one row a day)");
    }
    {
      const { deps, calls } = harness({ count: 13 });
      const out = await runDentalVerifierSchedulerTick(deps);
      assertTrue(out.kind === "capped" && calls.batch.length === 0, "tick-12: over the cap -> still stopped");
    }
    {
      const { deps, calls } = harness({ count: 7, inactive: 3, processed: 3 });
      const out = await runDentalVerifierSchedulerTick(deps);
      assertTrue(out.kind === "ran" && out.cap_reached && out.inactivated_today === 10 && calls.batch[0]?.maxNewInactive === 3,
        "tick-13: a run that reaches the cap reports it");
      assertTrue(calls.alerts.length === 1 && calls.alerts[0].claims[0]?.value === 10, "tick-14: … and raises the alert in the same tick");
    }
    {
      const { deps, calls } = harness({ countInactivatedOnDay: () => { throw new Error("db down"); } });
      let threw = false;
      try { await runDentalVerifierSchedulerTick(deps); } catch { threw = true; }
      assertTrue(threw && calls.batch.length === 0, "tick-15: the day count failing -> the tick fails, no batch run (fails closed)");
    }
    {
      const { deps } = harness({ count: 10, recordAlert: () => { throw new Error("ledger down"); } });
      const out = await runDentalVerifierSchedulerTick(deps);
      assertEq(out.kind, "capped", "tick-16: a failing alert write does not break the tick; it still stops");
    }
    {
      let seenDay = "";
      const { deps } = harness({ now: () => Date.parse("2026-12-06T23:59:59.999Z"), countInactivatedOnDay: (d) => { seenDay = d; return 0; } });
      await runDentalVerifierSchedulerTick(deps);
      assertTrue(seenDay === "2026-12-06" && utcDayOf(Date.parse("2026-12-07T00:00:00.000Z")) === "2026-12-07", "tick-17: the day is the UTC day");
    }
    assertEq(buildDentalVerifierDailyCapAlert("2026-12-06", 10, "x").run_id, buildDentalVerifierDailyCapAlert("2026-12-06", 12, "y").run_id,
      "tick-18: the alert's run_id depends only on the day");
  }

  // ═══════════════════════════════════════════════════════════════════
  // Block 2: integration tests via runDentalVerifierBatch, in-memory DB
  // ═══════════════════════════════════════════════════════════════════

  const prevPath = process.env.DENTAL_DB_PATH;
  process.env.DENTAL_DB_PATH = ":memory:";

  const dbFacPath = require.resolve("../database/db-factory");
  const dentalStorePath = require.resolve("./dental-store");
  const dentalVerifierPath = require.resolve("./dental-verifier");
  const cachePaths = [dbFacPath, dentalStorePath, dentalVerifierPath];
  const restoreModuleCache = (require("../../tests/module-cache") as typeof import("../../tests/module-cache")).swapOutModules(cachePaths);

  const dbFactory = require("../database/db-factory") as typeof import("../database/db-factory");
  dbFactory.__resetDbFactoryForTesting();
  const dstore = require("./dental-store") as typeof import("./dental-store");
  const verifierMod = require("./dental-verifier") as typeof import("./dental-verifier");

  try {
    const dentalDb = dbFactory.getDb("dental");

    function updateRow(id: string, patch: Record<string, unknown>): void {
      const cols = Object.keys(patch);
      const setSql = cols.map((c) => `${c} = @${c}`).join(", ");
      dentalDb.prepare(`UPDATE dental_agents SET ${setSql} WHERE id = @id`).run({ ...patch, id });
    }

    function readRow(id: string): any {
      return dentalDb.prepare("SELECT * FROM dental_agents WHERE id = ?").get(id);
    }

    function makeClinic(navn: string, orgNr: string, overrides: Record<string, unknown> = {}): string {
      const id = dstore.createDentalAgent({ navn, org_nr: orgNr, hjemmeside: null } as any);
      updateRow(id, { catalog_class: "klinikk", ...overrides });
      return id;
    }

    function activeBrreg(nace: string[] = ["86.230"]): BrregVerifyResult {
      return { exists: true, active: true, name: null, nace, registrertDato: null, slettetDato: null, flag: null, employees: null };
    }
    function dissolvedBrreg(): BrregVerifyResult {
      return { exists: true, active: false, name: null, nace: [], registrertDato: null, slettetDato: "2026-01-01", flag: "dissolved", employees: null };
    }
    function bankruptBrreg(): BrregVerifyResult {
      return { exists: true, active: false, name: null, nace: [], registrertDato: null, slettetDato: null, flag: "bankrupt", employees: null };
    }

    function richPatch(): Record<string, unknown> {
      return {
        om_oss: "En etablert tannklinikk med fullt tilbud.",
        specialists: JSON.stringify([{ name: "Kari Nordmann", specialty: "endodonti" }]),
        treatment_tech: JSON.stringify(["laser", "cbct"]),
      };
    }

    function okFetch(html: string): FetchPageResult {
      return { ok: true, html, status: 200, finalUrl: "https://example.no", bytes: html.length, attempts: 1, redirected: false };
    }
    function transientFetch(): FetchPageResult {
      return { ok: false, reason: "timeout", persistence: "transient", status: null, detail: "timeout", attempts: 1 };
    }
    function deadFetch(): FetchPageResult {
      return { ok: false, reason: "dns_not_found", persistence: "permanent", status: null, detail: "dns", attempts: 1 };
    }

    // ── A: Verified rule end-to-end ─────────────────────────────────
    {
      const id = makeClinic("Solvik Tannklinikk AS", "911111111", {
        hjemmeside: "https://solvik-tannklinikk.no",
        poststed: "Bergen",
        postnummer: "5003",
        ...richPatch(),
      });
      const result = await verifierMod.runDentalVerifierBatch({
        db: dentalDb,
        pickFn: () => [readCandidateRow(dentalDb, id)],
        brregLookupFn: async () => activeBrreg(),
        fetchPageFn: async () => okFetch("Solvik Tannklinikk holder til i Bergen 5003. Velkommen!"),
        now: () => Date.parse("2026-09-04T08:00:00.000Z"),
      });
      assertEq(result.results.length, 1, "int-A-01: batch processed exactly the 1 candidate");
      assertEq(result.results[0].new_verification_status, "verified", "int-A-02: verified rule fires end-to-end");
      const row = readRow(id);
      assertEq(row.verification_status, "verified", "int-A-03: DB row persisted as verified");
      assertEq(row.website_ownership, "verified", "int-A-04: website_ownership persisted as verified");
      assertEq(row.website_ownership_streak, 0, "int-A-05: streak stays 0 on a verified result");
      assertEq(row.brreg_status, "active", "int-A-06: brreg_status persisted");
      assertTrue(!!row.last_verified_at, "int-A-07: last_verified_at stamped");
      assertTrue(!!row.website_ownership_checked_at, "int-A-08: website_ownership_checked_at stamped on a real fetch");
    }

    // ── A2: the homepage does not name the clinic, another page does ──
    {
      const at = "https://fjord-eksempel.no/";
      const menu = '<a href="/kontakt">Kontakt</a> <a href="/om-oss">Om oss</a> <a href="/personvern">Personvern</a>';
      const page = (html: string, finalUrl: string): FetchPageResult => ({ ok: true, html, status: 200, finalUrl, bytes: html.length, attempts: 1, redirected: false });
      let orgNo = 922000100;
      const check = async (pages: Record<string, FetchPageResult | Error>, streak = 0, navn = "Fjord Tannlege AS") => {
        const orgNr = String(orgNo++);
        const id = makeClinic(navn, orgNr, { hjemmeside: at, poststed: "Bergen", postnummer: "5003", website_ownership_streak: streak, ...richPatch() });
        const read: string[] = [];
        const r = await verifierMod.runDentalVerifierBatch({
          db: dentalDb,
          pickFn: () => [readCandidateRow(dentalDb, id)],
          brregLookupFn: async () => activeBrreg(),
          fetchPageFn: async (url) => {
            read.push(url.replace(at, "/"));
            const p = pages[url.replace(at, "/")] ?? deadFetch();
            if (p instanceof Error) throw p;
            return p.ok ? { ...p, html: p.html.replace("ORGNR", orgNr) } : p;
          },
          now: () => Date.parse("2026-12-30T08:00:00.000Z"),
        });
        const row = readRow(id);
        return { read, own: row.website_ownership, streak: row.website_ownership_streak, status: r.results[0].new_verification_status, checked: row.website_ownership_checked_at };
      };
      const home = page(`Velkommen til oss i Bergen! ${menu}`, at);

      const contact = await check({ "/": home, "/kontakt": page("Fjord Tannlege, 5003 Bergen. Org.nr. ORGNR", `${at}kontakt`) }, 2);
      assertEq([contact.own, contact.streak, contact.status], ["verified", 0, "verified"], "int-A2-01: org number on the contact page: verified, the counter is reset");
      assertEq(contact.read, ["/", "/kontakt"], "int-A2-02: stops at the first page that matches");

      const privacy = await check({ "/": home, "/kontakt": page("Ring oss", `${at}kontakt`), "/personvern": page("Behandlingsansvarlig: org.nr. ORGNR", `${at}personvern`) });
      assertEq([privacy.own, privacy.read], ["verified", ["/", "/kontakt", "/om-oss", "/personvern"]], "int-A2-03: org number on the privacy page, after a page that failed");

      for (const navn of ["Tannlege Kari Nordmann AS", "TANNLEGE KARI NORDMANN", "Kari Nordmann AS"]) {
        const staff = page("Strandgaten 1, 5003 Bergen. Vi som jobber her: Tannlege Kari Nordmann. Org.nr. 987654321 Sentrum Tannklinikk AS", `${at}om-oss`);
        const r = await check({ "/": home, "/kontakt": staff, "/om-oss": staff }, 0, navn);
        assertEq([r.own, r.streak, r.status], ["unverified", 1, "pending_verify"], `int-A2-04: ${navn} does not own the site of the clinic that lists the dentist`);
      }
      const moved = "https://ny-eksempel.no/";
      const redirected = await check({ "/": page(menu, moved), "https://ny-eksempel.no/kontakt": page("Org.nr. ORGNR", `${moved}kontakt`) });
      assertEq([redirected.own, redirected.read[1]], ["verified", "https://ny-eksempel.no/kontakt"], "int-A2-09: links are read from the address the homepage ended up on");

      const elsewhere = await check({ "/": home, "/kontakt": page("Org.nr. ORGNR", "https://annen-eksempel.no/kontakt") });
      assertEq(elsewhere.own, "unverified", "int-A2-05: a page that sends us to another host does not count");

      const failing = await check({ "/": home, "/kontakt": new Error("boom"), "/om-oss": transientFetch() });
      assertEq([failing.own, failing.streak, !!failing.checked], ["unverified", 1, true], "int-A2-06: failing pages leave the result as it was: one strike, not two, and a timestamp");

      const direct = await check({ "/": page(`Fjord Tannlege, 5003 Bergen ${menu}`, at) });
      assertEq([direct.own, direct.read], ["verified", ["/"]], "int-A2-07: a match on the homepage reads nothing more");
      const down = await check({ "/": transientFetch() });
      assertEq([down.own, down.read], [null, ["/"]], "int-A2-08: a homepage that does not load reads nothing more");
    }

    // ── B: downgrade rule -- 3 consecutive unverified strikes ────────
    {
      const id = makeClinic("Nordbø Tannlege AS", "911111222", {
        hjemmeside: "https://nordbo-eksempel.no",
        poststed: "Trondheim",
        postnummer: "7010",
      });
      let now = Date.parse("2026-01-01T08:00:00.000Z");
      const runOnce = () =>
        verifierMod.runDentalVerifierBatch({
          db: dentalDb,
          pickFn: () => [readCandidateRow(dentalDb, id)],
          brregLookupFn: async () => activeBrreg(),
          fetchPageFn: async () => okFetch("En helt annen tannklinikk i en annen by."),
          now: () => now,
        });

      const r1 = await runOnce();
      assertEq(r1.results[0].website_ownership, "unverified", "int-B-01: strike 1 -> unverified");
      assertEq(r1.results[0].website_ownership_streak, 1, "int-B-02: streak=1");
      assertEq(r1.results[0].new_verification_status, "pending_verify", "int-B-03: not yet downgraded at strike 1");

      now += 40 * 86_400_000; // past the 30-day re-verify cycle so the SAME row is picked again if using the default picker; here pickFn is overridden anyway
      const r2 = await runOnce();
      assertEq(r2.results[0].website_ownership_streak, 2, "int-B-04: streak=2");
      assertEq(r2.results[0].new_verification_status, "pending_verify", "int-B-05: still not downgraded at strike 2");

      now += 40 * 86_400_000;
      const r3 = await runOnce();
      assertEq(r3.results[0].website_ownership_streak, 3, "int-B-06: strike 3 -> streak=3");
      assertEq(r3.results[0].new_verification_status, "needs_review", "int-B-07: 3rd strike downgrades to needs_review");
      assertEq(r3.results[0].verifier_review_reason, "website_ownership_streak", "int-B-08: review reason recorded");
      const row = readRow(id);
      assertEq(row.verification_status, "needs_review", "int-B-09: DB row persisted as needs_review");
      assertEq(row.website_ownership_streak, 3, "int-B-10: DB row streak persisted as 3");

      // ── C: any success resets the strike counter ──────────────────
      now += 40 * 86_400_000;
      const r4 = await verifierMod.runDentalVerifierBatch({
        db: dentalDb,
        pickFn: () => [readCandidateRow(dentalDb, id)],
        brregLookupFn: async () => activeBrreg(),
        fetchPageFn: async () => okFetch("Nordbø Tannlege holder til i Trondheim 7010."),
        now: () => now,
      });
      assertEq(r4.results[0].website_ownership, "verified", "int-C-01: a real ownership match succeeds");
      assertEq(r4.results[0].website_ownership_streak, 0, "int-C-02: success resets the streak to 0 (mirrors RFB's own semantics)");
    }

    // ── D: Brreg dissolved -> is_inactive + needs_review, excluded from picker ──
    {
      const id = makeClinic("Nedlagt Tannlege AS", "911111333", { ...richPatch() });
      const result = await verifierMod.runDentalVerifierBatch({
        db: dentalDb,
        pickFn: () => [readCandidateRow(dentalDb, id)],
        brregLookupFn: async () => dissolvedBrreg(),
        fetchPageFn: async () => transientFetch(),
        now: () => Date.parse("2026-09-04T08:00:00.000Z"),
      });
      assertEq(result.results[0].new_is_inactive, true, "int-D-01: dissolved -> is_inactive true");
      assertEq(result.results[0].inactive_reason, "brreg_dissolved", "int-D-02: inactive_reason set");
      assertEq(result.results[0].new_verification_status, "needs_review", "int-D-03: dissolved -> needs_review");
      const row = readRow(id);
      assertEq(row.is_inactive, 1, "int-D-04: DB row is_inactive=1");
      assertEq(row.inactive_reason, "brreg_dissolved", "int-D-05: DB row inactive_reason");

      // Excluded from the REAL picker (not the injected pickFn) from now on.
      const picked = verifierMod.pickDentalVerifierBatch(dentalDb, 500);
      assertTrue(!picked.some((c) => c.id === id), "int-D-06: is_inactive=1 row never re-enters pickDentalVerifierBatch's candidate pool");
    }

    // ── D2: Brreg bankrupt -> same treatment ─────────────────────────
    {
      const id = makeClinic("Konkurs Tannlege AS", "911111444");
      const result = await verifierMod.runDentalVerifierBatch({
        db: dentalDb,
        pickFn: () => [readCandidateRow(dentalDb, id)],
        brregLookupFn: async () => bankruptBrreg(),
        fetchPageFn: async () => transientFetch(),
        now: () => Date.parse("2026-09-04T08:00:00.000Z"),
      });
      assertEq(result.results[0].inactive_reason, "brreg_bankrupt", "int-D2-01: bankrupt -> inactive_reason=brreg_bankrupt");
    }

    // ── E: 7-day homepage cache/TTL ───────────────────────────────────
    {
      const id = makeClinic("Cache Tannklinikk AS", "911111555", {
        hjemmeside: "https://cache-tannklinikk.no",
      });
      let fetchCalls = 0;
      const t0 = Date.parse("2026-05-01T08:00:00.000Z");

      const r1 = await verifierMod.runDentalVerifierBatch({
        db: dentalDb,
        pickFn: () => [readCandidateRow(dentalDb, id)],
        brregLookupFn: async () => activeBrreg(),
        fetchPageFn: async () => {
          fetchCalls++;
          return okFetch("uinteressant innhold");
        },
        now: () => t0,
      });
      assertEq(fetchCalls, 1, "int-E-01: first pass really fetches the homepage");
      assertEq(r1.results[0].website_ownership, "unverified", "int-E-02: no match -> unverified");

      // 2 days later -- inside the 7-day cache window -> NOT re-fetched.
      const r2 = await verifierMod.runDentalVerifierBatch({
        db: dentalDb,
        pickFn: () => [readCandidateRow(dentalDb, id)],
        brregLookupFn: async () => activeBrreg(),
        fetchPageFn: async () => {
          fetchCalls++;
          return okFetch("uinteressant innhold");
        },
        now: () => t0 + 2 * 86_400_000,
      });
      assertEq(fetchCalls, 1, "int-E-03: within 7 days -> cache hit, homepage NOT re-fetched");
      assertEq(r2.results[0].website_ownership, "unverified", "int-E-04: cached value reused");
      assertEq(r2.results[0].website_ownership_streak, 1, "int-E-05: streak untouched on a cache hit (no new observation)");

      // 8 days later -- past the cache window -> re-fetched.
      const r3 = await verifierMod.runDentalVerifierBatch({
        db: dentalDb,
        pickFn: () => [readCandidateRow(dentalDb, id)],
        brregLookupFn: async () => activeBrreg(),
        fetchPageFn: async () => {
          fetchCalls++;
          return okFetch("uinteressant innhold");
        },
        now: () => t0 + 8 * 86_400_000,
      });
      assertEq(fetchCalls, 2, "int-E-06: past 7 days -> homepage IS re-fetched");
      assertEq(r3.results[0].website_ownership_streak, 2, "int-E-07: streak increments again on the real re-fetch's negative result");

      // Transient failure never stamps checked_at nor counts a strike. A
      // real fetch RESETS website_ownership_checked_at (r3, above, at
      // t0+8d) so the cache is fresh again for a full 7 more days from
      // THAT point -- advance past t0+8d by another 8 days, not just 1, to
      // land outside the new window.
      const beforeTransient = readRow(id);
      const r4 = await verifierMod.runDentalVerifierBatch({
        db: dentalDb,
        pickFn: () => [readCandidateRow(dentalDb, id)],
        brregLookupFn: async () => activeBrreg(),
        fetchPageFn: async () => {
          fetchCalls++;
          return transientFetch();
        },
        now: () => t0 + 16 * 86_400_000,
      });
      assertEq(fetchCalls, 3, "int-E-08: cache expired again -> attempted fetch");
      assertEq(r4.results[0].website_ownership_streak, 2, "int-E-09: transient failure does not increment the streak");
      const afterTransient = readRow(id);
      assertEq(afterTransient.website_ownership_checked_at, beforeTransient.website_ownership_checked_at, "int-E-10: transient failure does not bump website_ownership_checked_at");
    }

    // ── F: n/a case -- no hjemmeside at all ───────────────────────────
    {
      const id = dstore.createDentalAgent({ navn: "Uten Nettside Tannlege AS", org_nr: "911111666", hjemmeside: null } as any);
      updateRow(id, { catalog_class: "klinikk" });
      let fetchCalls = 0;
      const result = await verifierMod.runDentalVerifierBatch({
        db: dentalDb,
        pickFn: () => [readCandidateRow(dentalDb, id)],
        brregLookupFn: async () => activeBrreg(),
        fetchPageFn: async () => {
          fetchCalls++;
          return okFetch("x");
        },
        now: () => Date.parse("2026-09-04T08:00:00.000Z"),
      });
      assertEq(fetchCalls, 0, "int-F-01: blank hjemmeside -> never fetched");
      assertEq(result.results[0].website_ownership, "n/a", "int-F-02: website_ownership='n/a'");
      assertEq(result.results[0].website_ownership_streak, 0, "int-F-03: streak untouched by n/a");
    }

    // ── G: offentlig_klinikk + directory_url verified path ───────────
    {
      const id = makeClinic("Fylkestannklinikk 1", "911111777", {
        catalog_class: "offentlig_klinikk",
        directory_url: "https://mrfylke.no/tannhelse/klinikk-1",
        ...richPatch(),
      });
      const result = await verifierMod.runDentalVerifierBatch({
        db: dentalDb,
        pickFn: () => [readCandidateRow(dentalDb, id)],
        brregLookupFn: async () => activeBrreg(),
        fetchPageFn: async () => okFetch("uinteressant"),
        now: () => Date.parse("2026-09-04T08:00:00.000Z"),
      });
      assertEq(result.results[0].new_verification_status, "verified", "int-G-01: offentlig_klinikk + directory_url + brreg active + rich fields -> verified without any own hjemmeside");
    }

    // ── H: NACE mismatch -> needs_review ──────────────────────────────
    {
      const id = makeClinic("Feil Bransje AS", "911111888", { ...richPatch() });
      const result = await verifierMod.runDentalVerifierBatch({
        db: dentalDb,
        pickFn: () => [readCandidateRow(dentalDb, id)],
        brregLookupFn: async () => activeBrreg(["47.110"]),
        fetchPageFn: async () => transientFetch(),
        now: () => Date.parse("2026-09-04T08:00:00.000Z"),
      });
      assertEq(result.results[0].new_verification_status, "needs_review", "int-H-01: NACE mismatch -> needs_review");
      assertEq(result.results[0].verifier_review_reason, "brreg_nace_mismatch", "int-H-02: review reason set");
    }

    // ── I: specialists_verified via dental_persons/affiliations ──────
    {
      const clinicId = makeClinic("HPR Sjekk Tannklinikk AS", "911111999", {
        specialists: JSON.stringify([{ name: "Ola Nordmann", specialty: "kjeveortopedi" }]),
      });
      const personId = dstore.upsertDentalPerson({ navn: "Ola Nordmann", hpr_nr: "HPR-12345" } as any);
      dstore.createAffiliation({ person_id: personId, clinic_agent_id: clinicId, is_active: 1 } as any);

      const result = await verifierMod.runDentalVerifierBatch({
        db: dentalDb,
        pickFn: () => [readCandidateRow(dentalDb, clinicId)],
        brregLookupFn: async () => activeBrreg(),
        fetchPageFn: async () => transientFetch(),
        now: () => Date.parse("2026-09-04T08:00:00.000Z"),
      });
      assertEq(result.results[0].specialists_verified, true, "int-I-01: an active dental_clinic_affiliations row -> specialists_verified true");

      const clinicId2 = makeClinic("HPR Uverifisert Tannklinikk AS", "911112000", {
        specialists: JSON.stringify([{ name: "Ukjent Person", specialty: "generell" }]),
      });
      const result2 = await verifierMod.runDentalVerifierBatch({
        db: dentalDb,
        pickFn: () => [readCandidateRow(dentalDb, clinicId2)],
        brregLookupFn: async () => activeBrreg(),
        fetchPageFn: async () => transientFetch(),
        now: () => Date.parse("2026-09-04T08:00:00.000Z"),
      });
      assertEq(result2.results[0].specialists_verified, false, "int-I-02: specialists JSON present but no matching affiliation row -> specialists_verified false");
    }

    // ── J: a 'rejected' clinic is never re-picked/promoted ────────────
    {
      const id = makeClinic("Avvist Tannlege AS", "911112111", {
        verification_status: "rejected",
        hjemmeside: "https://avvist-eksempel.no",
        ...richPatch(),
      });
      const picked = verifierMod.pickDentalVerifierBatch(dentalDb, 500);
      assertTrue(!picked.some((c) => c.id === id), "int-J-01: verification_status='rejected' row never enters the default picker's candidate pool");
    }

    // ── K: non-clinic catalog_class rows never enter the picker either ─
    {
      const id = dstore.createDentalAgent({ navn: "Tannteknisk Laboratorium AS", org_nr: "911112222" } as any);
      updateRow(id, { catalog_class: "lab_leverandor" });
      const picked = verifierMod.pickDentalVerifierBatch(dentalDb, 500);
      assertTrue(!picked.some((c) => c.id === id), "int-K-01: lab_leverandor row excluded from the picker (DENTAL_CLINIC_CLASS_SQL)");
    }

    // ── L: enriched rows are picked before raw rows ──────────────────
    {
      // Park every row created by earlier blocks so only this block's
      // fixtures are eligible (is_inactive=1 is a picker exclusion).
      dentalDb.prepare("UPDATE dental_agents SET is_inactive = 1").run();
      const rawNever = makeClinic("Raa Aldri Tannklinikk AS", "911113001", { enrichment_state: "raw", last_verified_at: null });
      const rawOld = makeClinic("Raa Gammel Tannklinikk AS", "911113002", { enrichment_state: "raw", last_verified_at: "2020-01-01T00:00:00.000Z" });
      const enrNewer = makeClinic("Beriket Nyere Tannklinikk AS", "911113003", { enrichment_state: "enriched", last_verified_at: "2025-06-01T00:00:00.000Z" });
      const enrOlder = makeClinic("Beriket Eldre Tannklinikk AS", "911113004", { enrichment_state: "enriched", last_verified_at: "2024-06-01T00:00:00.000Z" });

      const all = verifierMod.pickDentalVerifierBatch(dentalDb, 500).map((c) => c.id);
      assertEq(all, [enrOlder, enrNewer, rawNever, rawOld], "int-L-01: enriched rows first (oldest-verified first among them), then raw rows (never-verified first)");

      const top2 = verifierMod.pickDentalVerifierBatch(dentalDb, 2).map((c) => c.id);
      assertEq(top2, [enrOlder, enrNewer], "int-L-02: with limit 2, only the enriched rows are picked even though raw rows are older/never-verified");

      const top3 = verifierMod.pickDentalVerifierBatch(dentalDb, 3).map((c) => c.id);
      assertEq(top3, [enrOlder, enrNewer, rawNever], "int-L-03: raw rows remain eligible after the enriched ones when the limit allows");
    }

    // ── M: daily inactive cap against the DB (slice V9) ───────────────
    {
      // Every earlier row is is_inactive=1 since block L; fixtures here only.
      const DAY = "2026-12-06";
      const at = (h: number) => Date.parse(`${DAY}T${String(h).padStart(2, "0")}:00:00.000Z`);
      const ids = Array.from({ length: 12 }, (_, i) => makeClinic(`Kapp Tannklinikk ${i} AS`, `91111${String(5000 + i)}`));
      const batchOf = (list: string[]) => () => list.map((id) => readCandidateRow(dentalDb, id));
      const runDissolved = (list: string[], nowMs: number, maxNewInactive?: number) =>
        verifierMod.runDentalVerifierBatch({
          db: dentalDb, pickFn: batchOf(list), brregLookupFn: async () => dissolvedBrreg(), fetchPageFn: async () => transientFetch(),
          now: () => nowMs, maxNewInactive,
        });

      const r1 = await runDissolved(ids.slice(0, 5), at(1), 3);
      assertEq(r1.results.length, 3, "int-M-01: maxNewInactive stops the batch before the next row once 3 rows went inactive");
      assertEq(readRow(ids[3]).last_verified_at, null, "int-M-02: rows after the stop are not written");
      assertEq(countDentalVerifierInactivationsOnUtcDay(dentalDb, DAY), 3, "int-M-03: the day count sees the verifier's 3 inactivations");
      assertEq(countDentalVerifierInactivationsOnUtcDay(dentalDb, "2026-12-07"), 0, "int-M-04: … and none on another day");
      // A row another writer (triage / mark-inactive) closed today does not count.
      const other = makeClinic("Annen Skriver Tannklinikk AS", "911116999", {
        is_inactive: 1, inactive_reason: "brreg_dissolved", inactive_since: `${DAY}T02:00:00.000Z`, last_verified_at: "2026-01-01T00:00:00.000Z",
      });
      assertEq(countDentalVerifierInactivationsOnUtcDay(dentalDb, DAY), 3, "int-M-05: a row closed by another writer is not counted");
      void other;

      // Full tick against the DB: 3 already today -> the batch may close 7 more.
      const alerts: RunEnvelope[] = [];
      let batchCalls = 0;
      const deps = (nowMs: number): DentalVerifierTickDeps => ({
        batchSize: 30,
        now: () => nowMs,
        pauseBlock: () => null,
        countInactivatedOnDay: (d) => countDentalVerifierInactivationsOnUtcDay(dentalDb, d),
        runBatch: (o) => { batchCalls++; return runDissolved(ids.slice(3), nowMs, o.maxNewInactive); },
        recordAlert: (e) => { alerts.push(e); },
        log: () => {}, warn: () => {},
      });
      const t1 = await runDentalVerifierSchedulerTick(deps(at(2)));
      assertTrue(t1.kind === "ran" && t1.newly_inactive === 7 && t1.cap_reached, "int-M-06: the tick closes 7 more and reaches the cap of 10");
      assertEq(countDentalVerifierInactivationsOnUtcDay(dentalDb, DAY), 10, "int-M-07: 10 inactivated today in the DB, not more");
      assertEq(readRow(ids[11]).is_inactive, 0, "int-M-08: the rows after the cap stay untouched");
      assertEq(alerts.length, 1, "int-M-09: reaching the cap raises the alert");
      const t2 = await runDentalVerifierSchedulerTick(deps(at(3)));
      assertTrue(t2.kind === "capped" && batchCalls === 1, "int-M-10: the next tick the same day stops before any batch");
      const t3 = await runDentalVerifierSchedulerTick(deps(Date.parse("2026-12-07T00:30:00.000Z")));
      assertTrue(t3.kind === "ran" && batchCalls === 2, "int-M-11: the next UTC day it runs again");
    }

    // ── N. why enriched clinics are not verified (parking-stats) ──────────
    {
      dentalDb.prepare("UPDATE dental_agents SET enrichment_state = 'raw'").run();
      const SEEN = "2026-12-20T00:00:00.000Z";
      let n = 0;
      const enriched = (patch: Record<string, unknown>): string => makeClinic(`Gapklinikk ${++n}`, String(930000000 + n), {
        enrichment_state: "enriched", verification_status: "unverified", last_verified_at: SEEN, brreg_status: "active",
        website_ownership: "verified", ...richPatch(), ...patch,
      });
      const poor = { specialists: null, treatment_tech: null };
      enriched({ verification_status: "verified" }); // not counted
      enriched({ enrichment_state: "raw", website_ownership: "unverified" }); // not counted
      enriched({ verification_status: "rejected", is_inactive: 1 });
      enriched({ is_inactive: 1, catalog_class: "holding" });
      enriched({ catalog_class: "holding", last_verified_at: null });
      enriched({ last_verified_at: null, website_ownership: null });
      enriched({ verifier_review_reason: "brreg_nace_mismatch", verification_status: "needs_review", website_ownership: "unverified" });
      enriched({ brreg_status: null, website_ownership: "unverified", ...poor });
      enriched({ brreg_status: "orgnr_not_found_or_unreachable" });
      enriched({ website_ownership: "unverified" });
      enriched({ website_ownership: "n/a", verification_status: null });
      enriched({ website_ownership: null, ...poor });
      enriched(poor);
      enriched({});
      // The rule's own exception for public clinics must hold here too.
      enriched({ catalog_class: "offentlig_klinikk", directory_url: "https://fylke.example/tannklinikk", website_ownership: "n/a" });

      const g = countDentalVerificationGaps(dentalDb);
      assertEq(g.first_reason, {
        rejected: 1, inactive: 1, not_a_clinic: 1, not_seen: 1, nace_mismatch: 1,
        brreg_not_active: 2, website_ownership: 3, rich_fields: 1, passes_on_stored_values: 2,
      }, "gap-01: one first reason per enriched clinic without 'verified'");
      assertEq([g.total, Object.values(g.first_reason).reduce((a, b) => a + b, 0), g.checked], [13, 13, 8], "gap-02: the reasons add up to the total");
      assertEq(g.missing, { brreg_not_active: 2, website_ownership: 4, rich_fields: 3 }, "gap-03: a clinic lacking two things counts in both");
      assertEq(g.missing_only, { brreg_not_active: 1, website_ownership: 2, rich_fields: 1 }, "gap-04: lacking only that one");
      assertEq(g.website_ownership_values, { unverified: 2, "n/a": 1, "(null)": 1 }, "gap-05: which ownership value the clinics have");
      assertEq(g.rich_field_counts, { "1": 3 }, "gap-06: how many rich fields the clinics have");

      assertEq(g.brreg_status_values, { "(null)": 1, orgnr_not_found_or_unreachable: 1 }, "gap-08: which Brreg status the clinics have");

      // Every combination: nothing missing exactly when the Verified rule passes.
      dentalDb.prepare("UPDATE dental_agents SET enrichment_state = 'raw'").run();
      const row = enriched({});
      let combos = 0;
      const wrong: unknown[] = [];
      for (const brreg_status of ["active", "dissolved", "inactive_other", null])
        for (const website_ownership of ["verified", "unverified", "n/a", null])
          for (const catalog_class of ["klinikk", "offentlig_klinikk", null])
            for (const directory_url of ["https://fylke.example/a", null])
              for (const rich of [richPatch(), { ...richPatch(), specialists: null }, { ...poor, om_oss: null }]) {
                const patch = { brreg_status, website_ownership, catalog_class, directory_url, ...rich };
                updateRow(row, patch);
                const stored = readRow(row);
                const passes = computeDentalVerifiedRule({
                  brregStatus: stored.brreg_status, websiteOwnership: stored.website_ownership, catalogClass: stored.catalog_class,
                  directoryUrl: stored.directory_url, richFieldCount: countRichFields(stored),
                });
                combos++;
                if ((countDentalVerificationGaps(dentalDb).first_reason.passes_on_stored_values === 1) !== passes) wrong.push(patch);
              }
      assertEq([combos, wrong], [288, []], "gap-07: nothing is missing exactly when the Verified rule passes");

      // Each rich field is read: with only that one filled in, the count is 1.
      const empty = Object.fromEntries(DENTAL_RICH_FIELDS.map((f) => [f, null]));
      const unread = DENTAL_RICH_FIELDS.filter((f) => {
        updateRow(row, { ...empty, brreg_status: "active", website_ownership: "verified", [f]: "Tekst" });
        return countDentalVerificationGaps(dentalDb).rich_field_counts["1"] !== 1;
      });
      assertEq([DENTAL_RICH_FIELDS.length > 0, unread], [true, []], "gap-09: every rich field is read");
    }

    if (log) console.log(`  dental-verifier: OK (${passed} assertions)`);
  } catch (err) {
    failed++;
    failures.push(`dental-verifier: unexpected error: ${err instanceof Error ? (err.stack || err.message) : String(err)}`);
  } finally {
    if (prevPath === undefined) delete process.env.DENTAL_DB_PATH; else process.env.DENTAL_DB_PATH = prevPath;
    dbFactory.__resetDbFactoryForTesting();
    restoreModuleCache();
  }

  return { passed, failed, failures };
}

// Reads one row back in DentalVerifierCandidateRow shape (mirrors
// pickDentalVerifierBatch's own SELECT column list) so injected pickFn
// stubs in the tests above reflect real, freshly-read row state rather
// than a stale in-test snapshot.
function readCandidateRow(db: any, id: string): DentalVerifierCandidateRow {
  return db
    .prepare(
      `SELECT id, navn, org_nr, hjemmeside, poststed, postnummer, catalog_class, directory_url,
              verification_status, last_verified_at,
              website_ownership, website_ownership_checked_at, website_ownership_streak,
              om_oss, specialists, treatment_tech, equipment_brands, patient_focus,
              accessibility, payment_options, online_booking_url, social_media, treatments_subtypes
         FROM dental_agents WHERE id = ?`
    )
    .get(id) as DentalVerifierCandidateRow;
}

// Standalone runner: `npx tsx src/services/dental-verifier.test.ts`
if (require.main === module) {
  runDentalVerifierTests({ log: true }).then((summary) => {
    console.log(`\n${summary.passed} passed, ${summary.failed} failed`);
    process.exit(summary.failed > 0 ? 1 : 0);
  });
}
