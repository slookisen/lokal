/**
 * rfb-discover-added-since.test.ts — A2A dev-request
 * 2026-12-05-chatgpt-verktoy-gjentatte-kall-og-nytt-siden-filter, S2 (RFB).
 *
 * lokal_discover's optional `added_since` (ISO date or date-time):
 *   AK2 - a date after the newest profile gives 0 hits; an earlier date gives
 *         only the profiles listed at or after it, newest first; without the
 *         field the ids and the order are as before (pinned below, measured
 *         on main fd796bb with this seed).
 *       - the filter keeps the search's visibility gates: a not-yet-vetted
 *         self-registered row, a catalog_hidden row, an inactive row and an
 *         umbrella are never listed, however new.
 *       - agents.created_at is read in both stored formats (SQLite
 *         datetime('now') "YYYY-MM-DD HH:MM:SS" UTC, and ISO with `Z`).
 *       - a malformed or absurd date is refused with an isError answer
 *         (services/mcp-input-limits.ts parseMcpAddedSince).
 *   AK3 (contract-freeze + mcp-description-policy) lives in their own tests.
 *
 * Harness mirrors drink-subcategory-mcp.test.ts: registerTools() through a
 * duck-typed server, the production schema in an in-memory DB (restored in
 * finally), the geocoder stubbed to 404.
 *
 * Exported runRfbDiscoverAddedSinceTests({log}) -> TestSummary; wired into
 * tests/test.ts. Standalone: npx tsx src/routes/rfb-discover-added-since.test.ts
 */

import Database from "better-sqlite3";
import { __setDbForTesting, __initSchemaForTesting, __peekDbForTesting } from "../database/init";
import { __setGeocodingFetchForTesting, __clearGeocodeCacheForTesting } from "../services/geocoding-service";
import { marketplaceRegistry, agentCreatedAtMs } from "../services/marketplace-registry";
import { parseMcpAddedSince } from "../services/mcp-input-limits";

export interface TestSummary {
  passed: number;
  failed: number;
  failures: string[];
}

interface CapturedTool {
  config: any;
  handler: (args: any, extra?: any) => Promise<any>;
}

interface SeedRow {
  id: string; name: string; createdAt: string; trust: number; categories: string[];
  isActive?: number; isVetted?: number; origin?: string; catalogHidden?: number; umbrella?: string | null;
}

// Visible rows: two stored created_at formats on purpose.
const SEED: SeedRow[] = [
  { id: "as-old", name: "Gammelgården Honning", createdAt: "2025-03-01 08:00:00", trust: 0.9, categories: ["honey"] },
  { id: "as-mid", name: "Midtlia Grønt", createdAt: "2026-06-15T12:00:00.000Z", trust: 0.6, categories: ["vegetables"] },
  { id: "as-new1", name: "Nyløkka Egg", createdAt: "2026-11-02 09:30:00", trust: 0.5, categories: ["eggs"] },
  { id: "as-new2", name: "Ferskeng Meieri", createdAt: "2026-11-20T07:00:00.000Z", trust: 0.7, categories: ["dairy"] },
  // Never public, however new:
  { id: "as-selfreg", name: "Ventende Selvregistrert", createdAt: "2026-11-25 10:00:00", trust: 0.5, categories: ["eggs"], origin: "self_registered", isVetted: 0 },
  { id: "as-hidden", name: "Skjult Testprodusent", createdAt: "2026-11-26 10:00:00", trust: 0.5, categories: ["eggs"], catalogHidden: 1 },
  { id: "as-inactive", name: "Nedlagt Gård", createdAt: "2026-11-27 10:00:00", trust: 0.5, categories: ["eggs"], isActive: 0 },
  { id: "as-umbrella", name: "Paraply Lokallag", createdAt: "2026-11-28 10:00:00", trust: 0.5, categories: ["eggs"], umbrella: "market_network" },
];
const VISIBLE_IDS = ["as-old", "as-mid", "as-new1", "as-new2"];
const NEVER_PUBLIC_NAMES = ["Ventende Selvregistrert", "Skjult Testprodusent", "Nedlagt Gård", "Paraply Lokallag"];
/** Today's answer without the field (relevance = trust here): measured on main fd796bb with this seed. */
const BASELINE_ORDER = ["as-old", "as-new2", "as-mid", "as-new1"];

function seedAgents(db: Database.Database): void {
  const stmt = db.prepare(`
    INSERT INTO agents
      (id, name, description, provider, contact_email, url, version, role, api_key,
       lat, lng, city, radius_km, categories, tags, skills, capabilities, languages,
       trust_score, is_active, is_verified, discovery_count, interaction_count,
       total_interactions, created_at, last_seen_at, origin, is_vetted, catalog_hidden, umbrella_type)
    VALUES (?, ?, ?, 'test', ?, ?, '1.0.0', 'producer', ?, 59.9, 10.7, 'Oslo', NULL, ?, '[]', '[]', '{}', '["no"]',
            ?, ?, 0, 0, 0, 0, ?, ?, ?, ?, ?, ?)
  `);
  for (const a of SEED) {
    stmt.run(a.id, a.name, `${a.name} er en lokal produsent.`, `${a.id}@example.no`, `https://${a.id}.example.no`,
      "key-" + a.id, JSON.stringify(a.categories), a.trust, a.isActive ?? 1, a.createdAt, a.createdAt,
      a.origin ?? "discovery", a.isVetted ?? 1, a.catalogHidden ?? 0, a.umbrella ?? null);
  }
}

export async function runRfbDiscoverAddedSinceTests(opts: { log?: boolean } = {}): Promise<TestSummary> {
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

  const prevDb = __peekDbForTesting();
  const db = new Database(":memory:");
  db.pragma("journal_mode = DELETE");
  db.pragma("foreign_keys = ON");
  __setDbForTesting(db as any);
  __initSchemaForTesting(db as any);
  seedAgents(db);
  (marketplaceRegistry as any).invalidateCache?.();

  __setGeocodingFetchForTesting((async () =>
    ({ ok: false, status: 404, json: async () => ({}) } as unknown as Response)) as unknown as typeof fetch);
  __clearGeocodeCacheForTesting();

  const prevLog = console.log;
  if (!log) console.log = () => { /* silence registry chatter */ };

  try {
    const { registerTools } = require("./mcp") as typeof import("./mcp");
    const tools = new Map<string, CapturedTool>();
    const fakeServer: any = {
      registerTool(name: string, config: any, handler: any) { tools.set(name, { config, handler }); },
      resource() { /* no-op */ },
      prompt() { /* no-op */ },
      registerResource() { /* no-op */ },
      registerPrompt() { /* no-op */ },
    };
    registerTools(fakeServer, () => "test-client", () => undefined);
    const discover = tools.get("lokal_discover")!;
    assertTrue(!!discover, "s0: lokal_discover is registered");

    const textOf = (r: any) => String(r?.content?.[0]?.text ?? "");
    const nameOrder = (text: string) => SEED
      .filter((a) => text.includes(a.name))
      .sort((a, b) => text.indexOf(a.name) - text.indexOf(b.name))
      .map((a) => a.id);
    const ids = (opt: { addedSinceMs?: number } = {}) =>
      marketplaceRegistry.discover({ role: "producer", limit: 20 } as any, {}, { trackDiscovery: false, audience: "ai", ...opt })
        .map((r) => r.agent.id);

    // ── Schema ──
    const field = discover.config.inputSchema?.added_since;
    assertTrue(!!field, "s1: inputSchema has added_since");
    assertTrue(field?.safeParse?.(undefined)?.success === true, "s2: added_since is optional");

    // ── AK2: without the field, as before ──
    assertEq(ids(), BASELINE_ORDER, "ak2-a: discover() without addedSinceMs: same ids, same order as main");
    const plain = textOf(await discover.handler({ limit: 10 }));
    assertEq(nameOrder(plain), BASELINE_ORDER, "ak2-b: lokal_discover without added_since lists the same producers in the same order");
    assertTrue(plain.includes("🔍 **Strukturert søk** — 4 resultater:\n"), "ak2-c: …with the same header as before");
    const undef = textOf(await discover.handler({ limit: 10, added_since: undefined }));
    assertTrue(undef === plain, "ak2-d: added_since: undefined answers byte-identically to no field");

    // ── AK2: a date after the newest profile → 0 hits ──
    const after = textOf(await discover.handler({ limit: 10, added_since: "2026-12-01" }));
    assertTrue(after.includes("Ingen produsenter funnet"), "ak2-e: a date after the newest visible profile gives 0 hits");
    assertEq(ids({ addedSinceMs: Date.parse("2026-11-20T07:00:00.001Z") }), [], "ak2-f: one ms after the newest profile gives 0 hits");
    assertEq(ids({ addedSinceMs: Date.parse("2026-11-20T07:00:00.000Z") }), ["as-new2"], "ak2-g: the bound is inclusive (at or after)");

    // ── AK2: an earlier date → only the later ones, newest first ──
    const since = textOf(await discover.handler({ limit: 10, added_since: "2026-06-01" }));
    assertEq(nameOrder(since), ["as-new2", "as-new1", "as-mid"], "ak2-h: added_since 2026-06-01 lists only later profiles, newest first");
    assertTrue(since.includes("nye siden 2026-06-01, nyeste først / listed since 2026-06-01, newest first"), "ak2-i: …and the header says so");
    assertEq(ids({ addedSinceMs: Date.parse("2020-01-01T00:00:00Z") }), ["as-new2", "as-new1", "as-mid", "as-old"],
      "ak2-j: an early date keeps every visible profile, newest first (both created_at formats)");
    // created_at "2026-11-02 09:30:00" is UTC: 10:00+01:00 is 09:00Z, so it is included; 10:31+01:00 (09:31Z) is not.
    assertEq(ids({ addedSinceMs: parseMcpAddedSince("2026-11-02T10:00:00+01:00")! }), ["as-new2", "as-new1"], "ak2-k: offset read correctly (included)");
    assertEq(ids({ addedSinceMs: parseMcpAddedSince("2026-11-02T10:31+01:00")! }), ["as-new2"], "ak2-l: offset read correctly (excluded)");
    const withCat = textOf(await discover.handler({ categories: ["eggs"], limit: 10, added_since: "2026-01-01" }));
    assertEq(nameOrder(withCat), ["as-new1"], "ak2-m: added_since combines with the category filter");

    // ── Visibility gates kept ──
    const all = textOf(await discover.handler({ limit: 50, added_since: "2026-11-01" }));
    for (const n of NEVER_PUBLIC_NAMES) assertTrue(!all.includes(n), `v1: never-public row «${n}» is not listed with added_since`);
    assertTrue(ids({ addedSinceMs: 0 }).every((id) => VISIBLE_IDS.includes(id)), "v2: discover() with addedSinceMs lists visible rows only");

    // ── Input validation ──
    for (const bad of ["yesterday", "2026-02-30", "2026-13-01", "1999-12-31", "2100-01-01", "2026-12-01T25:00", "2026-12-01T10:00+15:00", "x".repeat(41), "", "2026-12-01T10:00:00Zjunk"]) {
      const r = await discover.handler({ limit: 10, added_since: bad });
      assertTrue(r?.isError === true && textOf(r).includes("`added_since`"), `iv: «${bad.slice(0, 20)}» is refused with an isError answer`);
    }
    for (const good of ["2026-12-01", "2026-12-01T10:00", "2026-12-01T10:00:00Z", "2026-12-01T10:00:00.123+01:00", "2026-12-01 10:00:00"]) {
      assertTrue(parseMcpAddedSince(good) !== null, `ok: «${good}» is accepted`);
    }
    assertEq(parseMcpAddedSince("2026-12-01"), Date.parse("2026-12-01T00:00:00Z"), "ok: a bare date is 00:00 UTC");

    // ── agentCreatedAtMs ──
    assertEq(agentCreatedAtMs("2026-11-02 09:30:00"), Date.parse("2026-11-02T09:30:00Z"), "c1: SQLite datetime() text is UTC");
    assertEq(agentCreatedAtMs("2026-11-20T07:00:00.000Z"), Date.parse("2026-11-20T07:00:00.000Z"), "c2: ISO with Z");
    assertTrue(Number.isNaN(agentCreatedAtMs(null)) && Number.isNaN(agentCreatedAtMs("garbage")), "c3: missing/unreadable is NaN (left out)");
  } catch (err: any) {
    failed++;
    failures.push("rfb-discover-added-since: unexpected error: " + String(err?.stack || err?.message || err));
  } finally {
    console.log = prevLog;
    __setGeocodingFetchForTesting();
    __clearGeocodeCacheForTesting();
    (marketplaceRegistry as any).invalidateCache?.();
    if (prevDb) __setDbForTesting(prevDb as any);
  }

  return { passed, failed, failures };
}

if (require.main === module) {
  runRfbDiscoverAddedSinceTests({ log: true }).then((s) => {
    console.log(`\n${s.passed} passed, ${s.failed} failed`);
    for (const f of s.failures) console.log("  " + f);
    process.exit(s.failed > 0 ? 1 : 0);
  });
}
