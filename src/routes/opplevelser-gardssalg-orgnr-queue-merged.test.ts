/**
 * opplevelser-gardssalg-orgnr-queue-merged.test.ts — dev-request
 * 2026-12-05-gardssalg-orgnr-ko-rader-paa-sammenslaatte-profiler, slice S1.
 *
 * A merged-away gårdssalg profile (merged_into set) can never resolve in the
 * org.nr review queue — its org_nr lives on the survivor. Store-level tests:
 *
 *   (a) upsertGardssalgOrgnrReviewQueue refuses a merged profile (and drops a
 *       stale row) — every queue writer (backfill, providerIds override, NACE
 *       discovery) goes through it; a live profile is still queued; the
 *       backfill eligibility (selectGardssalgProvidersForOrgnrBackfill)
 *       excludes merged profiles while the providerIds target lookup
 *       (getGardssalgProviderOrgnrTarget) still resolves them, which is why
 *       the upsert guard is needed
 *   (b) a real merge (applyGardssalgProviderMergePair) deletes the removed
 *       profile's queue row; a dry-run (previewGardssalgProviderMergePair)
 *       leaves it in place; the keep profile's row is untouched
 *   (c) purgeMergedGardssalgOrgnrReviewQueueRows deletes rows of merged
 *       profiles only, returns the count, and is idempotent
 */

export interface TestSummary {
  passed: number;
  failed: number;
  failures: string[];
}

export function runOpplevelserGardssalgOrgnrQueueMergedTests(
  opts: { log?: boolean } = {},
): Promise<TestSummary> {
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
      failures.push(`✗ ${label}\n    expected: ${JSON.stringify(expected)}\n    actual:   ${JSON.stringify(actual)}`);
    }
  }

  return (async () => {
    const prevExperiencesDbPath = process.env.EXPERIENCES_DB_PATH;
    process.env.EXPERIENCES_DB_PATH = ":memory:";

    const cachePaths = [
      require.resolve("../database/db-factory"),
      require.resolve("../services/experience-store"),
      require.resolve("../services/gardssalg-provider-merge"),
      require.resolve("../database/init-experiences"),
    ];
    const restoreModuleCache = (require("../../tests/module-cache") as typeof import("../../tests/module-cache")).swapOutModules(cachePaths);

    try {
      const dbFactory = require("../database/db-factory") as typeof import("../database/db-factory");
      dbFactory.__resetDbFactoryForTesting();
      const expDb = dbFactory.getDb("experiences");
      const store = require("../services/experience-store") as typeof import("../services/experience-store");
      const merge = require("../services/gardssalg-provider-merge") as typeof import("../services/gardssalg-provider-merge");
      const initExp = require("../database/init-experiences") as typeof import("../database/init-experiences");

      function mk(p: Record<string, unknown>): void {
        const row = { vertical: "experiences", created_at: "2026-01-01 00:00:00", producer_type: "cideri", ...p } as Record<string, unknown>;
        const cols = Object.keys(row);
        expDb.prepare(`INSERT INTO experience_providers (${cols.join(",")}) VALUES (${cols.map((c) => "@" + c).join(",")})`).run(row);
      }
      const queued = (id: string): any =>
        expDb.prepare(`SELECT * FROM gardssalg_orgnr_review_queue WHERE provider_id = ?`).get(id);
      const entry = (id: string) => ({
        provider_id: id, provider_name: id, candidate_orgnr: "999888777",
        candidate_name: "Kandidat", candidate_confidence: 0.8, candidate_address: null,
        reason: "needs_human_review",
      });

      // ── (a) upsert guard + backfill eligibility ────────────────────────
      mk({ id: "a-live", navn: "Live Gard" });
      mk({ id: "a-keep", navn: "Keep Gard" });
      mk({ id: "a-merged", navn: "Merged Gard", merged_into: "a-keep" });
      store.upsertGardssalgOrgnrReviewQueue(entry("a-live"));
      store.upsertGardssalgOrgnrReviewQueue(entry("a-merged"));
      assertEq(!!queued("a-live"), true, "a1: a live profile is still queued");
      assertEq(!!queued("a-merged"), false, "a2: a merged profile is NOT queued by upsert");
      // stale row (inserted before the merge) is dropped by a later upsert
      expDb.prepare(`UPDATE experience_providers SET merged_into = 'a-keep' WHERE id = 'a-live'`).run();
      store.upsertGardssalgOrgnrReviewQueue(entry("a-live"));
      assertEq(!!queued("a-live"), false, "a3: upsert for a now-merged profile removes its stale row");
      expDb.prepare(`UPDATE experience_providers SET merged_into = NULL WHERE id = 'a-live'`).run();

      const eligible = store.selectGardssalgProvidersForOrgnrBackfill(48).map((t) => t.id);
      assertEq(eligible.includes("a-live"), true, "a4: backfill eligibility includes the live blank-org_nr profile");
      assertEq(eligible.includes("a-merged"), false, "a5: backfill eligibility excludes the merged profile");
      assertEq(!!store.getGardssalgProviderOrgnrTarget("a-merged"), true, "a6: providerIds target lookup still resolves a merged profile (upsert guard covers it)");

      // ── (b) merge deletes the removed profile's queue row ──────────────
      mk({ id: "b-keep", navn: "B Keep" });
      mk({ id: "b-remove", navn: "B Remove" });
      store.upsertGardssalgOrgnrReviewQueue(entry("b-keep"));
      store.upsertGardssalgOrgnrReviewQueue(entry("b-remove"));
      const prev = merge.previewGardssalgProviderMergePair(expDb as any, "b-remove", "b-keep");
      assertEq(prev.outcome, "would_merge", "b1: dry-run reports would_merge");
      assertEq(!!queued("b-remove"), true, "b2: dry-run leaves the removed profile's queue row in place");
      assertEq((expDb.prepare(`SELECT merged_into FROM experience_providers WHERE id='b-remove'`).get() as any).merged_into, null, "b3: dry-run does not stamp merged_into");
      const mr = merge.applyGardssalgProviderMergePair(expDb as any, "b-remove", "b-keep", null, "batch-queue-1");
      assertEq(mr.outcome, "merged", "b4: real merge applies");
      assertEq(!!queued("b-remove"), false, "b5: real merge deletes the removed profile's queue row");
      assertEq(!!queued("b-keep"), true, "b6: the surviving profile's queue row is untouched");
      const rej = merge.applyGardssalgProviderMergePair(expDb as any, "b-remove", "b-keep", null, "batch-queue-2");
      assertEq(rej.outcome === "merged", false, "b7: re-merging an already-merged pair is not 'merged'");

      // ── (c) one-time cleanup ───────────────────────────────────────────
      mk({ id: "c-keep", navn: "C Keep" });
      mk({ id: "c-live", navn: "C Live" });
      mk({ id: "c-merged-1", navn: "C Merged 1", merged_into: "c-keep" });
      mk({ id: "c-merged-2", navn: "C Merged 2", merged_into: "c-keep" });
      const rawInsert = expDb.prepare(
        `INSERT INTO gardssalg_orgnr_review_queue (id, provider_id, reason) VALUES (?, ?, 'needs_human_review')`,
      );
      for (const id of ["c-live", "c-merged-1", "c-merged-2"]) rawInsert.run("q-" + id, id);
      const before = (expDb.prepare(`SELECT COUNT(*) AS n FROM gardssalg_orgnr_review_queue`).get() as any).n;
      const removed = initExp.purgeMergedGardssalgOrgnrReviewQueueRows(expDb);
      assertEq(removed, 2, "c1: cleanup deletes exactly the 2 merged rows");
      assertEq(!!queued("c-live"), true, "c2: cleanup keeps the live profile's row");
      assertEq(!!queued("c-merged-1") || !!queued("c-merged-2"), false, "c3: merged profiles' rows are gone");
      assertEq((expDb.prepare(`SELECT COUNT(*) AS n FROM gardssalg_orgnr_review_queue`).get() as any).n, before - 2, "c4: other rows untouched");
      assertEq(initExp.purgeMergedGardssalgOrgnrReviewQueueRows(expDb), 0, "c5: second run is a no-op (idempotent)");
      // the same cleanup also runs as part of schema init (safe on every boot)
      expDb.prepare(`INSERT INTO gardssalg_orgnr_review_queue (id, provider_id, reason) VALUES ('q-boot', 'c-merged-1', 'needs_human_review')`).run();
      initExp.initExperiencesSchema(expDb);
      assertEq(!!queued("c-merged-1"), false, "c6: initExperiencesSchema re-run purges a stale merged row");
      assertEq(!!queued("c-live"), true, "c7: initExperiencesSchema re-run keeps the live row");
    } catch (err: any) {
      failed++;
      failures.push("opplevelser-gardssalg-orgnr-queue-merged: unexpected error: " + String(err?.stack || err?.message || err));
    } finally {
      if (prevExperiencesDbPath === undefined) delete process.env.EXPERIENCES_DB_PATH;
      else process.env.EXPERIENCES_DB_PATH = prevExperiencesDbPath;
      try {
        (require("../database/db-factory") as typeof import("../database/db-factory")).__resetDbFactoryForTesting();
      } catch { /* best-effort */ }
      restoreModuleCache();
    }

    return { passed, failed, failures };
  })();
}

// Standalone runner: `npx tsx src/routes/opplevelser-gardssalg-orgnr-queue-merged.test.ts`
if (require.main === module) {
  runOpplevelserGardssalgOrgnrQueueMergedTests({ log: true }).then((summary) => {
    for (const f of summary.failures) console.log(f);
    console.log(`\n${summary.passed} passed, ${summary.failed} failed`);
    process.exit(summary.failed > 0 ? 1 : 0);
  });
}
