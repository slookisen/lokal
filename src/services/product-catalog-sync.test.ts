/**
 * product-catalog-sync.test.ts — dev-request
 * 2026-09-16-handleliste-med-produsentvalg-og-bestillingsflyt, Slice 0.
 *
 * Proves runProductCatalogSync() (extracted from POST /admin/products/
 * backfill so the new daily scheduler in src/index.ts can call the exact
 * same logic):
 *   - inserts new product rows from agent_knowledge.products, same
 *     header/noise skipping + in-batch name_norm dedupe as before.
 *   - is idempotent — a second run updates, never duplicates.
 *   - CRITICAL SAFETY: never overwrites `availability` (or
 *     availability_source / availability_updated_at) on ANY row, in
 *     particular a producer_dashboard-sourced row whose availability a
 *     producer set themselves via the owner-portal write path — this is the
 *     "supply-graph" guarantee the dev-request calls out explicitly.
 *
 * Harness: real better-sqlite3 schema in memory (mirrors
 * marketplace-catalog-supply-graph.test.ts), db passed directly into
 * runProductCatalogSync(db) — no need to touch the getDb() singleton at all.
 *
 * Two ways to run:
 *   1. Standalone: npx tsx src/services/product-catalog-sync.test.ts
 *   2. Wired into tests/test.ts.
 *
 * F1 (dev-request 2026-09-19-prod-event-loop-stall-mcp-unhealthy): also proves
 * runProductCatalogSyncBatched() — the daily scheduler's batched variant —
 * writes the same rows and totals as one synchronous pass, yields between
 * batches, is idempotent, and resolves {success:false} on a mid-run failure.
 */

import Database from "better-sqlite3";
import { __initSchemaForTesting } from "../database/init";
import { runProductCatalogSync, runProductCatalogSyncBatched, CATALOG_SYNC_DEFAULT_BATCH_SIZE } from "./product-catalog-sync";

export interface TestSummary {
  passed: number;
  failed: number;
  failures: string[];
}

export async function runProductCatalogSyncTests(opts: { log?: boolean } = {}): Promise<TestSummary> {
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

  const db = new Database(":memory:");
  db.pragma("journal_mode = DELETE");
  db.pragma("foreign_keys = ON");
  __initSchemaForTesting(db as any);

  // ── Fixture agents ────────────────────────────────────────────────────
  db.prepare(`
    INSERT INTO agents (id, name, description, provider, contact_email, url, role, api_key, city)
    VALUES ('pcs-agent', 'Sync Gård', 'test', 'test', 'sync@example.com', 'https://example.com', 'producer', 'key-pcs-agent', 'Oslo')
  `).run();

  db.prepare(`
    INSERT INTO agent_knowledge (agent_id, products, verification_status)
    VALUES ('pcs-agent', ?, 'verified')
  `).run(JSON.stringify([
    { name: "Poteter", category: "vegetables", price: "20 kr" },
    { name: "Egg", category: "eggs", price: "kr 55" },
    { name: "GRØNNSAKER", category: "other" },     // header — expect skipped
    { name: "❌ Tomt for poteter", category: "other" }, // noise — expect skipped
  ]));

  // ── Run 1: inserts real products, skips header/noise ────────────────────
  const r1 = runProductCatalogSync(db);
  assertTrue(r1.success, "run1: success");
  if (r1.success) {
    assertEq(r1.agents_processed, 1, "run1: agents_processed=1");
    assertEq(r1.inserted, 2, `run1: inserted=2 (Poteter+Egg, got ${r1.inserted})`);
    assertTrue(r1.skipped >= 1, `run1: skipped >= 1 (noise, got ${r1.skipped})`);
  }
  const countAfterRun1 = (db.prepare("SELECT COUNT(*) AS c FROM products").get() as { c: number }).c;
  assertEq(countAfterRun1, 2, `run1: exactly 2 product rows exist (got ${countAfterRun1})`);

  // ── Run 2: idempotent — no duplicate rows, inserted=0 ───────────────────
  const r2 = runProductCatalogSync(db);
  assertTrue(r2.success, "run2: success");
  if (r2.success) {
    assertEq(r2.inserted, 0, `run2: re-run inserted=0 (got ${r2.inserted})`);
    assertTrue(r2.updated >= 2, `run2: re-run updated>=2 (got ${r2.updated})`);
  }
  const countAfterRun2 = (db.prepare("SELECT COUNT(*) AS c FROM products").get() as { c: number }).c;
  assertEq(countAfterRun2, 2, `run2: row count stable after re-run (got ${countAfterRun2})`);

  // ══════════════════════════════════════════════════════════════════════
  // CRITICAL SAFETY: a producer_dashboard-sourced row's availability must
  // survive a sync run untouched, even when the SAME product name reappears
  // in agent_knowledge.products (i.e. the sync's ON CONFLICT path fires for
  // that exact row).
  // ══════════════════════════════════════════════════════════════════════
  db.prepare(`
    INSERT INTO agents (id, name, description, provider, contact_email, url, role, api_key, city)
    VALUES ('pcs-guard', 'Vern Gård', 'test', 'test', 'vern@example.com', 'https://example.com', 'producer', 'key-pcs-guard', 'Bergen')
  `).run();
  db.prepare(`
    INSERT INTO agent_knowledge (agent_id, products, verification_status)
    VALUES ('pcs-guard', ?, 'verified')
  `).run(JSON.stringify([
    { name: "Gulrøtter", category: "vegetables", price: "30 kr" },
  ]));

  // First sync creates the row as 'enrichment'-sourced, in_stock.
  runProductCatalogSync(db);
  const beforeGuardRow = db.prepare(
    "SELECT id, availability, availability_source, availability_updated_at FROM products WHERE agent_id = 'pcs-guard' AND name_norm = 'gulrøtter'"
  ).get() as { id: string; availability: string; availability_source: string; availability_updated_at: string | null };
  assertTrue(!!beforeGuardRow, "guard: row exists after first sync");

  // Simulate the producer setting their own availability via the
  // owner-portal write path (setProducerAvailability's exact UPDATE shape —
  // same as src/services/supply-graph.ts).
  db.prepare(`
    UPDATE products
       SET availability = 'out_of_stock',
           availability_source = 'producer_dashboard',
           availability_updated_at = datetime('now')
     WHERE id = ?
  `).run(beforeGuardRow.id);

  const afterProducerSet = db.prepare(
    "SELECT availability, availability_source, availability_updated_at FROM products WHERE id = ?"
  ).get(beforeGuardRow.id) as { availability: string; availability_source: string; availability_updated_at: string };
  assertEq(afterProducerSet.availability, "out_of_stock", "guard: producer-set availability recorded before sync re-run");
  assertEq(afterProducerSet.availability_source, "producer_dashboard", "guard: availability_source recorded before sync re-run");

  // Re-run the sync — same product name still present in agent_knowledge,
  // AND its price changed, so the ON CONFLICT path definitely fires for
  // this exact row (price_nok is updated).
  db.prepare(`UPDATE agent_knowledge SET products = ? WHERE agent_id = 'pcs-guard'`).run(
    JSON.stringify([{ name: "Gulrøtter", category: "vegetables", price: "45 kr" }])
  );
  const r3 = runProductCatalogSync(db);
  assertTrue(r3.success, "guard: sync re-run succeeded");

  const afterSync = db.prepare(
    "SELECT price_nok, availability, availability_source, availability_updated_at FROM products WHERE id = ?"
  ).get(beforeGuardRow.id) as { price_nok: number; availability: string; availability_source: string; availability_updated_at: string };

  // B1b-2: the row is now owner-controlled (producer_dashboard), so its price is kept.
  assertEq(afterSync.price_nok, 30, "guard: owner-controlled price_nok is kept (B1b-2) — conflict path ran, price untouched");
  assertEq(afterSync.availability, "out_of_stock",
    "guard: producer_dashboard-sourced availability is UNCHANGED after the sync re-run — the core safety guarantee");
  assertEq(afterSync.availability_source, "producer_dashboard",
    "guard: availability_source is UNCHANGED after the sync re-run");
  assertEq(afterSync.availability_updated_at, afterProducerSet.availability_updated_at,
    "guard: availability_updated_at timestamp is UNCHANGED after the sync re-run (the sync never touches this column)");

  // Row count stays 1 for pcs-guard — this was an update, not a duplicate insert.
  const guardCount = (db.prepare("SELECT COUNT(*) AS c FROM products WHERE agent_id = 'pcs-guard'").get() as { c: number }).c;
  assertEq(guardCount, 1, `guard: still exactly 1 product row for pcs-guard (got ${guardCount})`);

  // ══════════════════════════════════════════════════════════════════════
  // B1b-2: the sync never overwrites price_nok / category of owner-controlled
  // rows, and updated_at does not move; a plain scraped row still updates.
  // ══════════════════════════════════════════════════════════════════════
  db.prepare(`
    INSERT INTO agents (id, name, description, provider, contact_email, url, role, api_key, city)
    VALUES ('pcs-own', 'Eier Gård', 'test', 'test', 'eier@example.com', 'https://example.com', 'producer', 'key-pcs-own', 'Oslo')
  `).run();
  const OLD = "2020-01-01 00:00:00";
  const ownerRow = (id: string, name: string, source: string, avSource: string) =>
    db.prepare(`
      INSERT INTO products (id, agent_id, name, name_norm, category, price_nok, currency, availability, source,
                            availability_source, created_at, updated_at)
      VALUES (?, 'pcs-own', ?, ?, 'cat-old', 10, 'NOK', 'in_stock', ?, ?, ?, ?)
    `).run(id, name, name.toLowerCase(), source, avSource, OLD, OLD);
  ownerRow("own-dash", "Honning", "enrichment", "producer_dashboard");
  ownerRow("own-added", "Syltetøy", "owner", "producer_dashboard");
  ownerRow("own-added-nodash", "Saft", "owner", "enrichment");
  ownerRow("own-admin", "Ost", "enrichment", "admin_producer_confirmed");
  ownerRow("own-plain", "Brød", "enrichment", "enrichment");
  db.prepare(`INSERT INTO agent_knowledge (agent_id, products, verification_status) VALUES ('pcs-own', ?, 'verified')`).run(
    JSON.stringify([
      { name: "Honning", category: "new-cat", price: "99 kr" },
      { name: "Syltetøy", category: "new-cat", price: "99 kr" },
      { name: "Saft", category: "new-cat", price: "99 kr" },
      { name: "Ost", category: "new-cat", price: "99 kr" },
      { name: "Brød", category: "new-cat", price: "99 kr" },
    ]));
  const r4 = runProductCatalogSync(db);
  assertTrue(r4.success, "B1b-2: sync succeeded");
  const getRow = (id: string) => db.prepare("SELECT price_nok, category, source, updated_at FROM products WHERE id = ?").get(id) as
    { price_nok: number; category: string; source: string; updated_at: string };
  for (const [id, label] of [["own-dash", "producer_dashboard row"], ["own-added", "owner-added row"],
                             ["own-added-nodash", "owner-added row without producer_dashboard"],
                             ["own-admin", "admin_producer_confirmed row"]] as const) {
    const row = getRow(id);
    assertEq(row.price_nok, 10, `B1b-2: ${label}: price_nok unchanged`);
    assertEq(row.category, "cat-old", `B1b-2: ${label}: category unchanged`);
    assertEq(row.updated_at, OLD, `B1b-2: ${label}: updated_at did not move`);
  }
  assertEq(getRow("own-added").source, "owner", "B1b-2: owner-added row keeps source 'owner'");
  const plain = getRow("own-plain");
  assertEq(plain.price_nok, 99, "B1b-2: plain scraped row: price still updated");
  assertEq(plain.category, "new-cat", "B1b-2: plain scraped row: category still updated");
  assertTrue(plain.updated_at !== OLD, "B1b-2: plain scraped row: updated_at moved");

  assertTrue(r4.success && r4.updated >= 5, "B1b-2: conflict path ran for the guarded rows (updated counter)");

  // ── B1b-2 review fix: owner-SUPPLIED incoming prices still update owner rows ──
  db.prepare(`
    INSERT INTO agents (id, name, description, provider, contact_email, url, role, api_key, city)
    VALUES ('pcs-own2', 'Eier Gård 2', 'test', 'test', 'eier2@example.com', 'https://example.com', 'producer', 'key-pcs-own2', 'Oslo')
  `).run();
  const ownerRow2 = (id: string, name: string, source: string, avSource: string, srcUrl: string | null) =>
    db.prepare(`
      INSERT INTO products (id, agent_id, name, name_norm, category, price_nok, currency, availability, source, source_url,
                            availability_source, created_at, updated_at)
      VALUES (?, 'pcs-own2', ?, ?, 'cat-old', 10, 'NOK', 'in_stock', ?, ?, ?, ?, ?)
    `).run(id, name, name.toLowerCase(), source, srcUrl, avSource, OLD, OLD);
  ownerRow2("o2-dash-imp", "Epler", "owner_import", "producer_dashboard", "https://old.example/a");
  ownerRow2("o2-dash-scr", "Pærer", "owner_import", "producer_dashboard", "https://old.example/b");
  ownerRow2("o2-owner", "Plommer", "owner", "enrichment", null);
  ownerRow2("o2-admin", "Kirsebær", "enrichment", "admin_producer_confirmed", null);
  ownerRow2("o2-admin-imp", "Bringebær", "enrichment", "admin_producer_confirmed", null);
  db.prepare(`INSERT INTO agent_knowledge (agent_id, products, verification_status) VALUES ('pcs-own2', ?, 'verified')`).run(
    JSON.stringify([
      // (a) owner_import incoming on a producer_dashboard row
      { name: "Epler", category: "new-cat", price: "77 kr", source: "owner_import", sourceUrl: "https://new.example/a", fetchedAt: "2026-10-30" },
      // (e) scraped incoming on a producer_dashboard row
      { name: "Pærer", category: "new-cat", price: "99 kr", source: "enrichment", sourceUrl: "https://scrape.example/b", fetchedAt: "2026-10-30" },
      // (b) owner-sourced incoming on a source='owner' row
      { name: "Plommer", category: "new-cat", price: "55 kr", source: "owner_manual" },
      // (d) admin_producer_confirmed blocks scraped and owner-sourced incoming
      { name: "Kirsebær", category: "new-cat", price: "99 kr", source: "enrichment" },
      { name: "Bringebær", category: "new-cat", price: "99 kr", source: "owner_import", sourceUrl: "https://new.example/c" },
    ]));
  const r5 = runProductCatalogSync(db);
  assertTrue(r5.success && r5.inserted === 0 && r5.updated >= 5, "B1b-2 fix: conflict path ran (no inserts, updated counter covers the five rows)");
  const getRow2 = (id: string) => db.prepare("SELECT price_nok, category, source, source_url, fetched_at, updated_at FROM products WHERE id = ?").get(id) as
    { price_nok: number; category: string; source: string; source_url: string | null; fetched_at: string | null; updated_at: string };
  const a = getRow2("o2-dash-imp");
  assertEq(a.price_nok, 77, "B1b-2 fix (a): owner_import price updates a producer_dashboard row");
  assertEq(a.category, "new-cat", "B1b-2 fix (a): owner_import category updates");
  assertEq([a.source, a.source_url, a.fetched_at], ["owner_import", "https://new.example/a", "2026-10-30"], "B1b-2 fix (a): provenance comes from the import");
  assertTrue(a.updated_at !== OLD, "B1b-2 fix (a): updated_at moved");
  const b = getRow2("o2-owner");
  assertEq(b.price_nok, 55, "B1b-2 fix (b): owner-sourced price updates a source='owner' row");
  assertEq(b.category, "new-cat", "B1b-2 fix (b): category updates");
  assertEq(b.source, "owner", "B1b-2 fix (b): row keeps source 'owner' (written by another writer)");
  assertTrue(b.updated_at !== OLD, "B1b-2 fix (b): updated_at moved");
  const e = getRow2("o2-dash-scr");
  assertEq([e.price_nok, e.category, e.updated_at], [10, "cat-old", OLD], "B1b-2 fix (c): scraped incoming blocked on producer_dashboard row");
  assertEq([e.source, e.source_url, e.fetched_at], ["owner_import", "https://old.example/b", null],
    "B1b-2 fix (e): blocked scrape leaves provenance unchanged (no false price origin)");
  for (const id of ["o2-admin", "o2-admin-imp"]) {
    const d = getRow2(id);
    assertEq([d.price_nok, d.category, d.updated_at, d.source, d.source_url], [10, "cat-old", OLD, "enrichment", null],
      `B1b-2 fix (d): admin_producer_confirmed row ${id} fully protected (price, category, provenance)`);
  }

  // ══════════════════════════════════════════════════════════════════════
  // F1: runProductCatalogSyncBatched == runProductCatalogSync on the same data
  // ══════════════════════════════════════════════════════════════════════
  const N_AGENTS = 60; // > 2 batches of 25
  const freshFixtureDb = () => {
    const d = new Database(":memory:");
    d.pragma("journal_mode = DELETE");
    d.pragma("foreign_keys = ON");
    __initSchemaForTesting(d as any);
    const addAgent = d.prepare(`
      INSERT INTO agents (id, name, description, provider, contact_email, url, role, api_key, city)
      VALUES (?, ?, 'test', 'test', ?, 'https://example.com', 'producer', ?, 'Oslo')`);
    const addKnowledge = d.prepare(`INSERT INTO agent_knowledge (agent_id, products, verification_status) VALUES (?, ?, 'verified')`);
    for (let i = 0; i < N_AGENTS; i++) {
      const id = `pcs-b-${String(i).padStart(3, "0")}`;
      addAgent.run(id, `Batch Gård ${i}`, `${id}@example.com`, `key-${id}`);
      let products: string;
      if (i % 13 === 5) products = "{not json";                     // unparseable → not counted
      else if (i % 17 === 3) products = JSON.stringify({ name: "x" }); // not an array → not counted
      else products = JSON.stringify([
        { name: `Vare A${i}`, category: "vegetables", price: `kr ${10 + i}` },
        { name: `vare a${i}`, category: "vegetables", price: "kr 1" },  // in-agent dedupe → skipped
        { name: "Felles vare", category: i % 2 ? "eggs" : "other", price: "kr 50 - kr 70" }, // same name across agents
        { name: "GRØNNSAKER", category: "other" },                       // header → skipped
        { name: `Honning ${i}`, category: "honey", price: "99 kr", source: i % 3 ? "enrichment" : "owner_import",
          sourceUrl: "https://src.example/" + i },
        null,                                                            // bad entry → skipped
      ]);
      addKnowledge.run(id, products);
    }
    // Owner-controlled rows that the upsert must protect identically in both modes.
    const OLD_TS = "2020-01-01 00:00:00";
    d.prepare(`
      INSERT INTO products (id, agent_id, name, name_norm, category, price_nok, currency, availability, source,
                            availability_source, created_at, updated_at)
      VALUES ('f1-dash', 'pcs-b-007', 'Honning 7', 'honning 7', 'cat-old', 10, 'NOK', 'out_of_stock', 'enrichment',
              'producer_dashboard', ?, ?)`).run(OLD_TS, OLD_TS);
    d.prepare(`
      INSERT INTO products (id, agent_id, name, name_norm, category, price_nok, currency, availability, source,
                            availability_source, created_at, updated_at)
      VALUES ('f1-plain', 'pcs-b-040', 'Vare A40', 'vare a40', 'cat-old', 1, 'NOK', 'in_stock', 'enrichment',
              'enrichment', ?, ?)`).run(OLD_TS, OLD_TS);
    return d;
  };
  // Every column except the per-run random id and the wall-clock timestamps;
  // updated_at is compared as "did it move off the fixture value".
  const snapshot = (d: any) => (d.prepare(
    "SELECT *, (updated_at = '2020-01-01 00:00:00') AS updated_at_unmoved FROM products ORDER BY agent_id, name_norm"
  ).all() as any[]).map(({ id: _id, created_at: _c, updated_at: _u, ...rest }) => rest);

  // Row-set comparison without dumping hundreds of rows into the label.
  const assertSame = (actual: unknown[], expected: unknown[], label: string) =>
    assertTrue(JSON.stringify(actual) === JSON.stringify(expected), `${label} (${actual.length} vs ${expected.length} rows)`);
  const syncDb = freshFixtureDb();
  const batchDb = freshFixtureDb();
  const rs1 = runProductCatalogSync(syncDb);
  const yieldSnapshots: number[] = [];
  const rb1 = await runProductCatalogSyncBatched(batchDb, {
    batchSize: 25,
    yieldFn: async () => {
      yieldSnapshots.push((batchDb.prepare("SELECT COUNT(DISTINCT agent_id) AS c FROM products").get() as { c: number }).c);
    },
  });
  assertTrue(rs1.success && rb1.success, "F1: sync and batched runs both succeed");
  assertEq(rb1, rs1, "F1 (a): batched result totals equal the synchronous pass");
  assertTrue(rs1.success && rs1.agents_processed > 25 && rs1.agents_processed < N_AGENTS,
    "F1 (a): fixture spans several batches and has uncounted (bad JSON / non-array) agents");
  assertTrue(rs1.success && rs1.inserted > 0 && rs1.updated === 2 && rs1.skipped > 0,
    "F1 (a): fixture exercises insert, update (2 preexisting rows) and skip paths");
  const snapSync = snapshot(syncDb);
  const snapBatch = snapshot(batchDb);
  assertTrue(snapSync.length > 100, `F1 (a): fixture writes many rows (got ${snapSync.length})`);
  assertSame(snapBatch, snapSync, "F1 (a): batched run writes exactly the same rows/columns as the synchronous pass");
  assertEq(snapBatch.find((r: any) => r.name_norm === "honning 7" && r.agent_id === "pcs-b-007"),
    snapSync.find((r: any) => r.name_norm === "honning 7" && r.agent_id === "pcs-b-007"),
    "F1 (a): producer_dashboard row protected identically");
  const dashRow = batchDb.prepare("SELECT price_nok, availability, updated_at FROM products WHERE id = 'f1-dash'").get() as any;
  assertEq([dashRow.price_nok, dashRow.availability, dashRow.updated_at], [10, "out_of_stock", "2020-01-01 00:00:00"],
    "F1 (a): batched run keeps the owner-controlled price and never touches availability");

  // (b) yields between batches: 60 agents / 25 → batches 25, 25, 10 → 2 yields,
  // each after a committed batch (agents visible to another reader).
  assertEq(yieldSnapshots.length, 2, "F1 (b): yieldFn called between batches (60 agents, batch 25 → 2 yields)");
  assertTrue(yieldSnapshots.length === 2 && yieldSnapshots[0] > 0 && yieldSnapshots[0] < yieldSnapshots[1],
    `F1 (b): each batch is committed before yielding (agents with products at yields: ${JSON.stringify(yieldSnapshots)})`);
  let smallYields = 0;
  const rbSmall = await runProductCatalogSyncBatched(freshFixtureDb(), { batchSize: 7, yieldFn: async () => { smallYields++; } });
  assertEq(smallYields, Math.ceil(N_AGENTS / 7) - 1, "F1 (b): batch 7 over 60 agents → ceil(60/7)-1 = 8 yields");
  assertEq(rbSmall, rs1, "F1 (b): batch size does not change the totals");
  const defaultDb = freshFixtureDb();
  let immediateRan = false;
  setImmediate(() => { immediateRan = true; });
  const rbDefault = await runProductCatalogSyncBatched(defaultDb);
  assertTrue(CATALOG_SYNC_DEFAULT_BATCH_SIZE > 0 && CATALOG_SYNC_DEFAULT_BATCH_SIZE < N_AGENTS,
    "F1 (b): default batch size is smaller than the fixture");
  assertEq(rbDefault, rs1, "F1 (b): default options (setImmediate yield) give the same totals");
  assertTrue(immediateRan, "F1 (b): default yield lets other setImmediate work run during the sync");
  assertSame(snapshot(defaultDb), snapSync, "F1 (b): default options write the same rows");

  // (c) idempotent second run, like the synchronous one.
  const rs2 = runProductCatalogSync(syncDb);
  const rb2 = await runProductCatalogSyncBatched(batchDb, { batchSize: 25, yieldFn: async () => {} });
  assertEq(rb2, rs2, "F1 (c): second batched run returns the same totals as a second synchronous run");
  assertTrue(rb2.success && rb2.inserted === 0 && rb1.success && rb2.updated === rb1.inserted + rb1.updated,
    "F1 (c): second batched run inserts nothing and updates every row it wrote");
  assertSame(snapshot(batchDb), snapshot(syncDb), "F1 (c): rows still identical after second runs");
  assertEq(snapshot(batchDb).length, snapSync.length, "F1 (c): no duplicate rows after the second batched run");

  // (d) a failure mid-way resolves {success:false}, never throws; earlier
  // batches stay committed, the failing batch is rolled back as a whole.
  const failDb = freshFixtureDb();
  failDb.exec(`CREATE TRIGGER f1_boom BEFORE INSERT ON products WHEN NEW.agent_id = 'pcs-b-040'
               BEGIN SELECT RAISE(ABORT, 'f1 boom'); END`);
  let rFail: any;
  let threw = false;
  try {
    rFail = await runProductCatalogSyncBatched(failDb, { batchSize: 25, yieldFn: async () => {} });
  } catch {
    threw = true;
  }
  assertTrue(!threw, "F1 (d): mid-run failure does not throw");
  assertTrue(rFail && rFail.success === false && /f1 boom/.test(rFail.error), `F1 (d): returns success:false with the error (got ${JSON.stringify(rFail)})`);
  const failAgents = (failDb.prepare("SELECT agent_id FROM products WHERE source != 'owner' GROUP BY agent_id").all() as any[]).map((r) => r.agent_id);
  assertTrue(failAgents.some((a: string) => a < "pcs-b-025") && !failAgents.some((a: string) => a > "pcs-b-024" && a < "pcs-b-050" && a !== "pcs-b-040"),
    "F1 (d): batch 1 committed, the failing batch (agents 25–49) rolled back as a whole");
  assertEq(failAgents.some((a: string) => a >= "pcs-b-050"), false, "F1 (d): no batch after the failure ran");
  let yieldThrew = false;
  const rYieldFail = await runProductCatalogSyncBatched(freshFixtureDb(), {
    batchSize: 25, yieldFn: async () => { throw new Error("yield broke"); },
  }).catch(() => { yieldThrew = true; return null; });
  assertTrue(!yieldThrew && !!rYieldFail && rYieldFail.success === false && /yield broke/.test((rYieldFail as any).error),
    "F1 (d): a failing yield resolves success:false instead of rejecting");

  return { passed, failed, failures };
}

if (require.main === module) {
  runProductCatalogSyncTests({ log: true }).then((r) => {
    console.log(`\nproduct-catalog-sync: ${r.passed} passed, ${r.failed} failed`);
    if (r.failed > 0) process.exit(1);
  });
}
