/**
 * opplevagent-discover-added-since.test.ts — A2A dev-request
 * 2026-12-05-chatgpt-verktoy-gjentatte-kall-og-nytt-siden-filter, S2
 * (Opplevagent half; the RFB half is rfb-discover-added-since.test.ts).
 *
 * discover_experiences' optional `added_since` (ISO date or date-time):
 *   AK2 - a date after the newest profile gives 0 hits; an earlier date gives
 *         only the profiles published at or after it, newest first; without
 *         the field the ids and the order are as before (pinned below,
 *         measured on main 9b4c81e with this seed), also near-me.
 *       - the filter keeps the publish gate (PUBLISH_GATE_SQL): a
 *         needs_review row, a hidden row, a merged duplicate, a row of an
 *         inactive provider and a low-confidence row are never listed,
 *         however new.
 *       - experiences.created_at is read in both stored formats (SQLite
 *         datetime('now') "YYYY-MM-DD HH:MM:SS" UTC, and ISO with `Z`).
 *       - a malformed or absurd date is refused with lokal_discover's isError
 *         answer (services/mcp-input-limits.ts parseMcpAddedSince).
 *       - the zero-hit guards are unchanged: an unrecognised query is still
 *         zero hits, `added_since` is never relaxed away.
 *   discover_gardssalg gets no `added_since`: experience_providers has no
 *   column for when a producer became public (rows are born catalog_hidden=1
 *   and published later), so the field is left out on purpose.
 *   AK3 (contract-freeze + mcp-description-policy) lives in their own tests.
 *
 * Harness: opplevagent-mcp-query-intent.test.ts's in-memory experiences DB
 * (EXPERIENCES_DB_PATH=":memory:", module cache swapped and restored) and its
 * real MCP session over HTTP.
 *
 * Exported runOpplevagentDiscoverAddedSinceTests({log}) -> TestSummary; wired
 * into tests/test.ts. Standalone: npx tsx src/routes/opplevagent-discover-added-since.test.ts
 */

export interface TestSummary {
  passed: number;
  failed: number;
  failures: string[];
}

type ExpStore = typeof import("../services/experience-store");

interface SeedExperience {
  key: string;
  title: string;
  createdAt: string;
  confidence: "high" | "medium" | "low";
  price?: number;
  booking?: string;
  lat: number;
  lon: number;
  verification?: string;
}

// Visible rows: two stored created_at formats on purpose. Distances from
// Tromsø (69.65, 18.95) grow down the list.
const VISIBLE: SeedExperience[] = [
  { key: "old", title: "Alpha Fjord Cruise", createdAt: "2025-03-01 08:00:00", confidence: "medium", lat: 69.66, lon: 18.95 },
  { key: "mid", title: "Bravo Polar Museum", createdAt: "2026-06-15T12:00:00.000Z", confidence: "high", price: 120, booking: "https://bravo.example.no/book", lat: 69.75, lon: 18.95 },
  { key: "new1", title: "Charlie Kayak Trip", createdAt: "2026-11-02 09:30:00", confidence: "high", lat: 69.85, lon: 18.95 },
  { key: "new2", title: "Delta Dog Sledding", createdAt: "2026-11-20T07:00:00.000Z", confidence: "medium", price: 1800, booking: "https://delta.example.no/book", lat: 69.95, lon: 18.95 },
];
const NEVER_PUBLIC_TITLES = ["Echo Quarantined Spa", "Foxtrot Hidden Tour", "Golf Duplicate Cruise", "Hotel Inactive Provider Tour", "India Low Confidence Walk"];
/** Today's order without the field (confidence, then price+booking, then title): measured on main 9b4c81e with this seed. */
const BASELINE_ORDER = ["mid", "new1", "new2", "old"];
/** Today's near-me order without the field (nearest first): measured on main 9b4c81e with this seed. */
const BASELINE_GEO_ORDER = ["old", "mid", "new1", "new2"];

function seed(expStore: ExpStore, db: any): Record<string, string> {
  const providerId = expStore.createProvider({
    navn: "Fixture Opplevelser AS", fylke: "Troms", kommune: "Tromsø",
    brreg_verified: 1, brreg_active: 1, verification_status: "verified",
  });
  const inactiveProviderId = expStore.createProvider({
    navn: "Nedlagt Opplevelser AS", fylke: "Troms", kommune: "Tromsø",
    brreg_verified: 1, brreg_active: 0, verification_status: "verified",
  });
  const ids: Record<string, string> = {};
  const setCreated = db.prepare("UPDATE experiences SET created_at = ?, loc_lat = ?, loc_lon = ?, geo_precision = 'address' WHERE id = ?");
  const add = (row: SeedExperience, extra: Record<string, unknown> = {}) => {
    const id = expStore.createExperience({
      provider_id: providerId, provider_match_status: "matched",
      verification_status: row.verification ?? "verified", confidence: row.confidence,
      title: row.title, kommune: "Tromsø", fylke: "Troms", category: "natur_friluft", season: ["all_year"],
      price_from: row.price ?? null, booking_url: row.booking ?? null,
      ...extra,
    } as any);
    setCreated.run(row.createdAt, row.lat, row.lon, id);
    ids[row.key] = id;
    return id;
  };
  for (const row of VISIBLE) add(row);
  // Never public, however new:
  add({ key: "quarantined", title: NEVER_PUBLIC_TITLES[0]!, createdAt: "2026-11-25 10:00:00", confidence: "high", verification: "needs_review", lat: 69.66, lon: 18.95 });
  const hidden = add({ key: "hidden", title: NEVER_PUBLIC_TITLES[1]!, createdAt: "2026-11-26 10:00:00", confidence: "high", lat: 69.66, lon: 18.95 });
  db.prepare("UPDATE experiences SET catalog_hidden = 1 WHERE id = ?").run(hidden);
  const dup = add({ key: "duplicate", title: NEVER_PUBLIC_TITLES[2]!, createdAt: "2026-11-27 10:00:00", confidence: "high", lat: 69.66, lon: 18.95 });
  db.prepare("UPDATE experiences SET canonical_id = ? WHERE id = ?").run(ids.old, dup);
  add({ key: "inactive", title: NEVER_PUBLIC_TITLES[3]!, createdAt: "2026-11-28 10:00:00", confidence: "high", lat: 69.66, lon: 18.95 }, { provider_id: inactiveProviderId });
  add({ key: "low", title: NEVER_PUBLIC_TITLES[4]!, createdAt: "2026-11-29 10:00:00", confidence: "low", lat: 69.66, lon: 18.95 });
  return ids;
}

export function runOpplevagentDiscoverAddedSinceTests(opts: { log?: boolean } = {}): Promise<TestSummary> {
  const log = opts.log ?? false;
  let passed = 0;
  let failed = 0;
  const failures: string[] = [];

  function assertTrue(cond: boolean, label: string): void {
    if (cond) { passed++; if (log) console.log(`  ✓ ${label}`); }
    else { failed++; failures.push(`✗ ${label}`); if (log) console.log(`  ✗ ${label}`); }
  }
  function assertEq(actual: unknown, expected: unknown, label: string): void {
    assertTrue(JSON.stringify(actual) === JSON.stringify(expected),
      `${label} (expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)})`);
  }

  return (async () => {
    const prevExperiencesDbPath = process.env.EXPERIENCES_DB_PATH;
    process.env.EXPERIENCES_DB_PATH = ":memory:";
    const restoreModuleCache = (require("../../tests/module-cache") as typeof import("../../tests/module-cache")).swapOutModules([
      require.resolve("../database/db-factory"),
      require.resolve("../services/experience-store"),
      require.resolve("../services/experiences-query-intent"),
      require.resolve("./experiences-mcp"),
    ]);
    const conversation = (require("../services/conversation-service") as typeof import("../services/conversation-service")).conversationService;
    const realStartConversation = conversation.startConversation;
    let session: { discover: (a: Record<string, unknown>) => Promise<any>; call: (n: string, a: Record<string, unknown>) => Promise<any>; close: () => Promise<void> } | undefined;

    try {
      const dbFactory = require("../database/db-factory") as typeof import("../database/db-factory");
      dbFactory.__resetDbFactoryForTesting();
      const expStore = require("../services/experience-store") as ExpStore;
      const db = dbFactory.getDb("experiences") as any;
      const ids = seed(expStore, db);
      const keyOf = new Map(Object.entries(ids).map(([k, id]) => [id, k]));
      const keys = (list: Array<{ id: string }>) => list.map((e) => keyOf.get(e.id) ?? e.id);

      conversation.startConversation = (() => undefined as any) as any;
      const mcpModule = require("./experiences-mcp") as typeof import("./experiences-mcp");
      const { openOpplevagentMcpSession } = require("./opplevagent-mcp-query-intent.test") as typeof import("./opplevagent-mcp-query-intent.test");
      session = await openOpplevagentMcpSession(mcpModule);
      const discover = session.discover;
      const call = session.call;

      // ── Schema ──
      const field = (mcpModule.DiscoverExperiencesInputSchema as Record<string, any>).added_since;
      assertTrue(!!field, "s1: discover_experiences' inputSchema has added_since");
      assertTrue(field?.safeParse?.(undefined)?.success === true, "s2: added_since is optional");

      // ── AK2: without the field, as before ──
      assertEq(keys(expStore.discoverExperiences({}, 20)), BASELINE_ORDER, "ak2-a: discoverExperiences() without added_since: same ids, same order as main");
      const plain = await discover({});
      assertEq(keys(plain.experiences), BASELINE_ORDER, "ak2-b: discover_experiences without added_since lists the same experiences in the same order");
      assertEq(Object.keys(plain), ["summary", "count", "filter_applied", "experiences"], "ak2-c: …with exactly the old fields");
      assertEq([plain.summary, plain.filter_applied], ["Fant 4 opplevelse(r). / Found 4 experience(s).", {}], "ak2-d: …the old summary and an empty filter_applied");
      const undef = await discover({ added_since: undefined });
      assertEq(undef, plain, "ak2-e: added_since: undefined answers identically to no field");
      const near = await discover({ lat: 69.65, lng: 18.95 });
      assertEq(keys(near.experiences), BASELINE_GEO_ORDER, "ak2-f: a near-me call without added_since is nearest first, as before");

      // ── AK2: a date after the newest profile → 0 hits ──
      const after = await discover({ added_since: "2026-12-01" });
      assertEq([after.count, after.experiences], [0, []], "ak2-g: a date after the newest published experience gives 0 hits");
      assertTrue(after.relaxed_filters === undefined, "ak2-h: …and added_since is not relaxed away");
      assertEq(keys(expStore.discoverExperiences({ added_since: "2026-11-20T07:00:00.001Z" }, 20)), [], "ak2-i: one ms after the newest gives 0 hits");
      assertEq(keys(expStore.discoverExperiences({ added_since: "2026-11-20T07:00:00.000Z" }, 20)), ["new2"], "ak2-j: the bound is inclusive (at or after)");

      // ── AK2: an earlier date → only the later ones, newest first ──
      const since = await discover({ added_since: "2026-06-01" });
      assertEq(keys(since.experiences), ["new2", "new1", "mid"], "ak2-k: added_since 2026-06-01 lists only later experiences, newest first");
      assertTrue(String(since.summary).includes("Nye siden 2026-06-01, nyeste først. / Published since 2026-06-01, newest first."), "ak2-l: …and the summary says so");
      assertEq(since.filter_applied, { added_since: "2026-06-01T00:00:00.000Z" }, "ak2-m: …and filter_applied shows the instant used");
      assertEq(keys(expStore.discoverExperiences({ added_since: "2020-01-01T00:00:00.000Z" }, 20)), ["new2", "new1", "mid", "old"],
        "ak2-n: an early date keeps every published experience, newest first (both created_at formats)");
      // created_at "2026-11-02 09:30:00" is UTC: 10:00+01:00 is 09:00Z, so it is included; 10:31+01:00 (09:31Z) is not.
      assertEq(keys((await discover({ added_since: "2026-11-02T10:00:00+01:00" })).experiences), ["new2", "new1"], "ak2-o: offset read correctly (included)");
      assertEq(keys((await discover({ added_since: "2026-11-02T10:31+01:00" })).experiences), ["new2"], "ak2-p: offset read correctly (excluded)");
      const nearSince = await discover({ lat: 69.65, lng: 18.95, added_since: "2026-01-01" });
      assertEq(keys(nearSince.experiences), ["new2", "new1", "mid"], "ak2-q: near-me with added_since is newest first too");
      assertTrue(nearSince.experiences.every((e: any) => typeof e.distance_km === "number"), "ak2-r: …and still carries distance_km");
      const priced = await discover({ max_price: 500, added_since: "2026-01-01" });
      assertEq(keys(priced.experiences), ["new1", "mid"], "ak2-s: added_since combines with another filter");
      const anyTerms = expStore.discoverExperiencesRelaxed({ text_terms: ["sledding", "kayak", "cruise"], added_since: "2020-01-01T00:00:00.000Z" }, 20);
      assertEq([keys(anyTerms.results), anyTerms.textTermsMatched], [["new2", "new1", "old"], 1],
        "ak2-s2: search words no row has all of: the rows with the most of them, newest first");
      assertEq(keys(expStore.discoverExperiences({ text_terms: ["kayak"], added_since: "2026-01-01T00:00:00.000Z" }, 20)), ["new1"],
        "ak2-s3: added_since combines with search words");
      const limited = await discover({ limit: 1, added_since: "2020-01-01" });
      assertEq(keys(limited.experiences), ["new2"], "ak2-t: limit takes the newest");

      // ── Publish gate kept ──
      const all = await discover({ limit: 50, added_since: "2026-11-01" });
      const allTitles = all.experiences.map((e: any) => e.title);
      for (const t of NEVER_PUBLIC_TITLES) assertTrue(!allTitles.includes(t), `v1: never-public row «${t}» is not listed with added_since`);
      assertEq(keys(all.experiences), ["new2", "new1"], "v2: only published rows are listed");

      // ── Zero-hit guards unchanged ──
      const nonsense = await discover({ query: "xyzzyplugh", added_since: "2020-01-01" });
      assertEq([nonsense.count, nonsense.zero_hit_reason], [0, "unrecognized_query"], "g1: an unrecognised query is still zero hits with added_since");

      // ── Input validation (same answer as lokal_discover) ──
      for (const bad of ["yesterday", "2026-02-30", "2026-13-01", "1999-12-31", "2100-01-01", "2026-12-01T25:00", "2026-12-01T10:00+15:00", "x".repeat(41), "", "2026-12-01T10:00:00Zjunk"]) {
        const r = await call("discover_experiences", { added_since: bad });
        const text = String(r?.content?.[0]?.text ?? "");
        assertTrue(r?.isError === true && text.includes("`added_since`") && r?.structuredContent === undefined, `iv: «${bad.slice(0, 20)}» is refused with an isError answer`);
      }
    } catch (err: any) {
      failed++;
      failures.push("opplevagent-discover-added-since: unexpected error: " + String(err?.stack || err?.message || err));
    } finally {
      conversation.startConversation = realStartConversation;
      if (session) await session.close();
      if (prevExperiencesDbPath === undefined) delete process.env.EXPERIENCES_DB_PATH;
      else process.env.EXPERIENCES_DB_PATH = prevExperiencesDbPath;
      try {
        (require("../database/db-factory") as typeof import("../database/db-factory")).__resetDbFactoryForTesting();
      } catch {
        // best-effort cleanup
      }
      restoreModuleCache();
    }

    return { passed, failed, failures };
  })();
}

if (require.main === module) {
  runOpplevagentDiscoverAddedSinceTests({ log: true }).then((s) => {
    console.log(`\n${s.passed} passed, ${s.failed} failed`);
    for (const f of s.failures) console.log("  " + f);
    process.exit(s.failed > 0 ? 1 : 0);
  });
}
