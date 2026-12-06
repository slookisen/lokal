/**
 * takeover-prefetch.test.ts — dev-request 2026-11-29-rfb-varer-klare-ved-forste-
 * innlogging, slice 1 (fetch at takeover + one-time admin batch, no owner text).
 *
 *   AK2  approving an owner claim starts exactly ONE fetch when the profile has a
 *        website, none without; a throwing fetch never fails the approval.
 *   AK3  the fetch stages only 'pending' suggestions: products and agent_knowledge
 *        unchanged; same layers as the owner's own fetch (LLM cap 1); not counted
 *        in the owner's 3-per-day limit.
 *   AK4  POST /admin/product-import/prefetch-owners: dry run (the default) writes
 *        nothing and skips owners with confirmed products / pending suggestions;
 *        dry_run:false starts a capped batch within the 2-concurrent cap.
 *   AK5  flag off → no fetch at takeover, endpoint 404. product_import off → nothing.
 *   fresh campaign suggestions (< 7 days) → no new fetch on takeover.
 *
 * Real schema in an in-memory DB swapped in as the getDb() singleton; fake fetch
 * (no network); env restored in finally. Exported runTakeoverPrefetchTests({log}).
 * Standalone: npx tsx src/services/product-import/takeover-prefetch.test.ts
 */

import Database from "better-sqlite3";

export interface TestSummary {
  passed: number;
  failed: number;
  failures: string[];
}

const SAVED_ENV = ["PRODUCT_PREFETCH_OWNER_ENABLED", "PRODUCT_IMPORT_ENABLED", "ADMIN_KEY", "ANALYTICS_ADMIN_KEY", "OWNER_FEATURES_ALLOWED_SUBJECTS"];
const T0 = Date.UTC(2026, 10, 29, 9, 0, 0);
const KEY = "test-admin-key";
const DAY = 86_400_000;

export async function runTakeoverPrefetchTests(opts: { log?: boolean } = {}): Promise<TestSummary> {
  const log = opts.log ?? false;
  let passed = 0;
  let failed = 0;
  const failures: string[] = [];
  const assertTrue = (cond: boolean, label: string): void => {
    if (cond) { passed++; if (log) console.info(`  ok ${label}`); }
    else { failed++; failures.push(`✗ ${label}`); if (log) console.info(`  ✗ ${label}`); }
  };
  const assertEq = (actual: unknown, expected: unknown, label: string): void =>
    assertTrue(JSON.stringify(actual) === JSON.stringify(expected), `${label} (expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)})`);

  const initMod = require("../../database/init") as typeof import("../../database/init");
  const prevDb = initMod.__peekDbForTesting();
  const prevEnv: Record<string, string | undefined> = {};
  for (const k of SAVED_ENV) prevEnv[k] = process.env[k];
  const db = new Database(":memory:");
  db.pragma("foreign_keys = OFF");
  const prevLog = console.log;
  const prevErr = console.error;
  if (!log) { console.log = () => undefined; console.error = () => undefined; }
  let oi: typeof import("./owner-import") | null = null;
  let tp: typeof import("./takeover-prefetch") | null = null;

  try {
    initMod.__setDbForTesting(db as any);
    initMod.__initSchemaForTesting(db as any);
    for (const k of SAVED_ENV) delete process.env[k];
    oi = require("./owner-import") as typeof import("./owner-import");
    tp = require("./takeover-prefetch") as typeof import("./takeover-prefetch");
    const robots = require("./robots") as typeof import("./robots");
    const { knowledgeService } = require("../knowledge-service") as typeof import("../knowledge-service");
    const router = (require("../../routes/admin-product-import") as any).default;
    robots.__clearRobotsCacheForTesting();

    // ─── Harness ───────────────────────────────────────────────────────────
    const layer = (router.stack as any[]).find((l: any) => l.route?.path === "/prefetch-owners" && l.route.methods?.post);
    const handler: Function = layer.route.stack[layer.route.stack.length - 1].handle;
    const call = (body: any, key: string | null = KEY) =>
      new Promise<{ status: number; body: any }>((resolve) => {
        const headers: Record<string, string> = {};
        if (typeof key === "string") headers["x-admin-key"] = key;
        const req: any = { params: {}, body, query: {}, headers, get: (n: string) => headers[n.toLowerCase()] };
        let status = 200;
        const res: any = { status(c: number) { status = c; return res; }, json(b: any) { resolve({ status, body: b }); return res; } };
        try { handler(req, res, () => resolve({ status: 0, body: "next" })); } catch (e) { resolve({ status: -1, body: String(e) }); }
      });
    const totalChanges = () => (db.prepare("SELECT total_changes() AS n").get() as { n: number }).n;
    const settle = async () => {
      await tp!.__awaitPrefetchQueueForTesting();
      for (let i = 0; i < 5; i++) {
        const ids = db.prepare("SELECT id FROM product_import_runs").all() as Array<{ id: string }>;
        await Promise.all(ids.map((r) => oi!.__awaitOwnerFetchForTesting(r.id)));
        await tp!.__awaitPrefetchQueueForTesting();
      }
    };
    const runsOf = (id: string) => db.prepare("SELECT * FROM product_import_runs WHERE agent_id = ? AND mode = 'owner_fetch'").all(id) as any[];
    const pendingOf = (id: string) => (db.prepare("SELECT COUNT(*) AS n FROM product_import_candidates WHERE agent_id = ? AND status = 'pending'").get(id) as { n: number }).n;

    // ─── Fixture ───────────────────────────────────────────────────────────
    const addAgent = (id: string, o: { website?: string | null; products?: unknown[]; umbrella?: string | null; claim?: "pending_review" | "verified" | null }) => {
      db.prepare(
        `INSERT INTO agents (id, name, description, provider, contact_email, url, role, api_key,
          categories, tags, skills, capabilities, languages, city, lat, lng,
          trust_score, is_active, is_verified, discovery_count, interaction_count,
          total_interactions, created_at, last_seen_at, vertical_id, umbrella_type)
         VALUES (?, ?, 'En liten gård.', 'p', ?, 'https://example.no', 'producer', ?,
          '["meat"]', '[]', '[]', '{}', '["no"]', 'Testby', 59.91, 10.75, 0.7, 1, 0, 0, 0, 0, datetime('now'), datetime('now'), 'rfb', ?)`,
      ).run(id, `Gard ${id}`, `post@${id}.example.no`, `key-${id}`, o.umbrella ?? null);
      db.prepare(
        `INSERT INTO agent_knowledge (agent_id, email, website, products, data_source, verification_status, verified_second_line)
         VALUES (?, ?, ?, ?, 'hybrid', 'verified', 0)`,
      ).run(id, `post@${id}.example.no`, o.website === undefined ? `https://${id}.no` : o.website, JSON.stringify(o.products ?? []));
      if (o.claim) {
        db.prepare("INSERT INTO agent_claims (id, agent_id, claimant_name, claimant_email, status) VALUES (?, ?, 'Eier', ?, ?)")
          .run(`claim-${id}`, id, `post@${id}.example.no`, o.claim);
      }
    };
    const confirmed = [{ name: "Pølse", category: "meat", seasonal: false, price: "kr 89", priceUnit: "kr", source: "owner_manual" }];
    const stageCandidate = (agentId: string, mode: "owner_fetch" | "outreach_prepare", ageMs: number, status: string) => {
      const runId = `seed-${agentId}-${mode}`;
      const at = new Date(T0 - ageMs).toISOString().slice(0, 19).replace("T", " ");
      db.prepare(
        `INSERT INTO product_import_runs (id, mode, status, params_json, profiles_total, agent_id, outcome, created_at, finished_at)
         VALUES (?, ?, 'completed', '{}', 1, ?, 'ok', ?, ?)`,
      ).run(runId, mode, agentId, at, at);
      db.prepare(
        `INSERT INTO product_import_candidates (id, run_id, agent_id, position, name, name_norm, price_nok, price_text, unit, price_is_from, price_excl_vat, tier, rules_json, fetched_at, status, created_at)
         VALUES (?, ?, ?, 0, 'Honning', 'honning', 90, '90 kr', NULL, 0, 0, 'structured', '[]', ?, ?, ?)`,
      ).run(`cand-${runId}`, runId, agentId, at, status, at);
    };

    // Any host serves a tiny Shopify catalogue; robots.txt open. Tracks fetch counts and concurrency.
    const hostCalls: Record<string, number> = {};
    let inFlight = 0;
    let maxInFlight = 0;
    const fetchImpl = (async (input: any) => {
      const url = new URL(String(typeof input === "string" ? input : input?.url ?? input));
      hostCalls[url.host] = (hostCalls[url.host] ?? 0) + 1;
      if (url.pathname === "/robots.txt") return new Response("User-agent: *\nDisallow:\n", { status: 200, headers: { "content-type": "text/plain" } });
      if (url.pathname === "/products.json") {
        inFlight++; maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise((r) => setTimeout(r, 15));
        inFlight--;
        return new Response(JSON.stringify({ products: [
          { title: "Rabarbrasaft", handle: "rabarbrasaft", variants: [{ title: "Default Title", price: "59.00" }] },
          { title: "Gulrøtter", handle: "gulrotter", variants: [{ title: "Default Title", price: "25.00" }] },
        ] }), { status: 200, headers: { "content-type": "application/json" } });
      }
      return new Response("<html><body>404</body></html>", { status: 404, headers: { "content-type": "text/html" } });
    }) as unknown as typeof fetch;
    const llm = async () => ({ text: "[]" });
    const clock = T0;
    oi.__setOwnerImportDepsForTesting({ fetchImpl, llm, now: () => clock, sleep: async () => undefined, hostIntervalMs: 0 });
    process.env.ADMIN_KEY = KEY;
    const approve = (agentId: string) => knowledgeService.approveClaimReview(`claim-${agentId}`);

    addAgent("tk-off", { claim: "pending_review" });
    addAgent("tk-site", { claim: "pending_review" });
    addAgent("tk-nosite", { website: "", claim: "pending_review" });
    addAgent("tk-fresh", { claim: "pending_review" });
    addAgent("tk-old", { claim: "pending_review" });
    addAgent("tk-throw", { claim: "pending_review" });
    addAgent("tk-noimport", { claim: "pending_review" });
    addAgent("tk-roll", { claim: "pending_review" });
    addAgent("tk-revoke", { claim: "pending_review" });
    // The takeover path (approveClaimReview -> scheduleTakeoverPrefetch) reads the wall clock,
    // not T0, so these two ages are measured from Date.now(); measured from T0 the "fresh" row
    // aged past OUTREACH_FRESH_DAYS a week after T0 and the test started failing.
    const wallAge = (ageMs: number) => ageMs - (Date.now() - T0);
    stageCandidate("tk-fresh", "outreach_prepare", wallAge(2 * DAY), "eligible");
    stageCandidate("tk-old", "outreach_prepare", wallAge(10 * DAY), "eligible");

    // ─── AK5: flag off → nothing at takeover ────────────────────────────────
    {
      process.env.PRODUCT_IMPORT_ENABLED = "1";
      const r = approve("tk-off");
      await settle();
      assertTrue(r.ok === true, "AK5: flag off: the claim is approved as before");
      assertEq([runsOf("tk-off").length, hostCalls["tk-off.no"] ?? 0], [0, 0], "AK5: flag off: no run, no fetch at takeover");
    }

    // ─── product_import off → nothing even with the new flag on ─────────────
    process.env.PRODUCT_PREFETCH_OWNER_ENABLED = "1";
    delete process.env.PRODUCT_IMPORT_ENABLED;
    {
      const r = approve("tk-noimport");
      await settle();
      assertTrue(r.ok === true && runsOf("tk-noimport").length === 0, "tier: product_import off → approved, no fetch");
    }
    process.env.PRODUCT_IMPORT_ENABLED = "1";

    // ─── AK2 + AK3: one fetch with a website, pending suggestions only ──────
    {
      db.prepare("UPDATE agent_knowledge SET products = ? WHERE agent_id = 'tk-site'").run(JSON.stringify([
        { name: "Egg", category: "eggs", seasonal: false, price: "kr 50", priceUnit: "kr", source: "owner_manual" }]));
      require("../product-catalog-sync").runProductCatalogSync(db as any);
      assertTrue((db.prepare("SELECT COUNT(*) AS n FROM products").get() as any).n > 0, "fixture: products table has rows to protect");
      const r = approve("tk-site");
      assertTrue(r.ok === true, "AK2: claim approved");
      const knowledgeAfterApprove = JSON.stringify(db.prepare("SELECT agent_id, products FROM agent_knowledge ORDER BY agent_id").all());
      const productsAfterApprove = JSON.stringify(db.prepare("SELECT * FROM products ORDER BY id").all());
      assertEq(runsOf("tk-site").length, 0, "AK2: the fetch is not started inside the approval call (fire-and-forget)");
      await settle();
      const runs = runsOf("tk-site");
      assertEq(runs.length, 1, "AK2: exactly one fetch run for the profile");
      assertEq([runs[0].campaign, runs[0].llm_call_cap, runs[0].status], [oi.OWNER_PREFETCH_CAMPAIGN, 1, "completed"], "AK4: marked prefetch, same LLM cap as the owner's own fetch, completed");
      assertEq(hostCalls["tk-site.no"] !== undefined && (db.prepare("SELECT COUNT(*) AS n FROM product_import_candidates WHERE run_id = ?").get(runs[0].id) as any).n, 2, "AK3: candidates staged");
      assertEq(pendingOf("tk-site"), 2, "AK3: all staged as pending");
      assertEq(JSON.stringify(db.prepare("SELECT agent_id, products FROM agent_knowledge ORDER BY agent_id").all()), knowledgeAfterApprove, "AK3: agent_knowledge unchanged by the fetch");
      assertEq(JSON.stringify(db.prepare("SELECT * FROM products ORDER BY id").all()), productsAfterApprove, "AK3: products unchanged by the fetch");
      assertEq([oi.ownerFetchesToday("tk-site", T0), oi.getOwnerImportOverview("tk-site", T0).fetches_left_today], [0, 3], "not counted in the owner's 3-per-day limit");
      const own: boolean[] = [];
      for (let i = 0; i < 3; i++) { own.push(oi.startOwnerFetch("tk-site").ok); await settle(); }
      assertEq(own, [true, true, true], "the owner can still start three fetches of her own after a prefetch");
      assertEq(oi.ownerFetchesToday("tk-site", T0), 3, "the owner's own fetches count as before");
    }

    // ─── AK2: no website → none ─────────────────────────────────────────────
    {
      const r = approve("tk-nosite");
      await settle();
      assertTrue(r.ok === true && runsOf("tk-nosite").length === 0, "AK2: no website → approved, no fetch");
    }

    // ─── fresh campaign suggestions (< 7 days) → none; older → a fetch ──────
    {
      const a = approve("tk-fresh");
      const b = approve("tk-old");
      await settle();
      assertTrue(a.ok === true && b.ok === true, "claims approved");
      assertEq(runsOf("tk-fresh").length, 0, "fresh campaign suggestions (2 days) → no new fetch");
      assertEq(runsOf("tk-old").length, 1, "campaign suggestions older than 7 days → one fetch");
    }

    // ─── AK2: a throwing fetch never fails the approval ─────────────────────
    {
      tp.__setPrefetchDepsForTesting({ start: () => { throw new Error("boom"); } });
      let r: ReturnType<typeof approve> | null = null;
      let threw = false;
      try { r = approve("tk-throw"); } catch { threw = true; }
      await settle();
      tp.__setPrefetchDepsForTesting(null);
      assertTrue(!threw && r?.ok === true, "AK2: fetch throws → the approval call does not throw and returns ok");
      assertEq((db.prepare("SELECT status FROM agent_claims WHERE id = 'claim-tk-throw'").get() as any).status, "verified", "AK2: fetch throws → the claim is verified in the database");
    }

    // ─── N1: the job re-checks the claim when it runs ───────────────────────
    {
      const r = approve("tk-roll");
      // An outer transaction rolls the approval back after the fetch was scheduled.
      db.prepare("UPDATE agent_claims SET status = 'pending_review' WHERE id = 'claim-tk-roll'").run();
      await settle();
      assertTrue(r.ok === true, "N1: approval returned ok");
      assertEq([runsOf("tk-roll").length, hostCalls["tk-roll.no"] ?? 0], [0, 0], "N1: approval rolled back → no fetch, no run");
      const r2 = approve("tk-revoke");
      db.prepare("UPDATE agent_claims SET status = 'revoked' WHERE id = 'claim-tk-revoke'").run();
      await settle();
      assertTrue(r2.ok === true && runsOf("tk-revoke").length === 0, "N1: claim no longer verified (revoked) → no fetch");
      assertTrue(tp!.ownerClaimStillVerified("tk-site") === true && tp!.ownerClaimStillVerified("tk-roll") === false, "N1: ownerClaimStillVerified reads the claim status");
    }

    // ─── Endpoint ──────────────────────────────────────────────────────────
    db.prepare("UPDATE agent_claims SET status = 'revoked' WHERE id LIKE 'claim-tk-%'").run(); // the takeover fixtures are out of the batch
    addAgent("ep-a", { claim: "verified" });
    addAgent("ep-b", { claim: "verified", products: confirmed });
    addAgent("ep-c", { claim: "verified" });
    addAgent("ep-d", { claim: "verified", website: "" });
    addAgent("ep-e", {});
    addAgent("ep-f", { claim: "verified" });
    addAgent("ep-g", { claim: "verified" });
    stageCandidate("ep-c", "owner_fetch", 30 * DAY, "pending");

    process.env.PRODUCT_PREFETCH_OWNER_ENABLED = "";
    {
      const before = totalChanges();
      const r = await call({ dry_run: false }, null);
      assertEq([r.status, totalChanges()], [404, before], "AK5: flag off → endpoint 404 (before the key check), nothing written");
    }
    process.env.PRODUCT_PREFETCH_OWNER_ENABLED = "1";
    {
      assertEq((await call({}, null)).status, 403, "endpoint: no admin key → 403");
      assertEq((await call({}, "wrong")).status, 403, "endpoint: wrong admin key → 403");
      assertEq((await call({ limit: 0 })).status, 400, "endpoint: limit 0 → 400");
      assertEq((await call({ dry_run: "no" })).status, 400, "endpoint: non-boolean dry_run → 400");
    }
    {
      const before = totalChanges();
      const runsBefore = (db.prepare("SELECT COUNT(*) AS n FROM product_import_runs").get() as any).n;
      const r = await call(undefined);
      await settle();
      assertEq([r.status, r.body.dry_run], [200, true], "AK4: dry_run defaults to true");
      assertEq(totalChanges(), before, "AK4: dry run writes nothing");
      assertEq((db.prepare("SELECT COUNT(*) AS n FROM product_import_runs").get() as any).n, runsBefore, "AK4: dry run starts no fetch");
      const skipped = Object.fromEntries(r.body.skipped.map((s: any) => [s.agentId, s.reason]));
      assertEq(r.body.eligible.map((e: any) => e.agentId), ["ep-a", "ep-f", "ep-g"], "AK4: eligible = verified owners with a website, no products, no pending suggestions");
      assertEq([skipped["ep-b"], skipped["ep-c"], skipped["ep-d"]], ["has_confirmed_products", "has_pending_suggestions", "no_website"], "AK4: skips owners with confirmed products / pending suggestions / no website, with reasons");
      assertTrue(!("ep-e" in skipped) && !r.body.eligible.some((e: any) => e.agentId === "ep-e"), "profile without verified ownership is not listed");
      assertEq(r.body.eligible[0].domain, "ep-a.no", "domain shown");
    }
    {
      const r = await call({ dry_run: false, limit: 2 });
      await settle();
      assertEq([r.status, r.body.dry_run, r.body.counts.in_this_batch, r.body.counts.eligible], [200, false, 2, 3], "batch: limit 2 → two of three eligible owners");
      const started = ["ep-a", "ep-f", "ep-g"].filter((id) => runsOf(id).length === 1);
      assertEq(started, ["ep-a", "ep-f"], "batch: one fetch each for the first two only");
      assertEq([pendingOf("ep-a"), runsOf("ep-a")[0].campaign], [2, oi.OWNER_PREFETCH_CAMPAIGN], "batch: pending suggestions only, marked prefetch");
      assertEq(oi.ownerFetchesToday("ep-a", T0), 0, "batch: not counted in the owner's daily limit");
      const again = await call({});
      assertEq(again.body.eligible.map((e: any) => e.agentId), ["ep-g"], "after the batch the started owners are skipped (pending suggestions)");
    }
    {
      const r = await call({ limit: 500 });
      assertEq(r.body.limit, 25, "limit is capped at 25");
    }
    {
      // Concurrency: six eligible owners, cap 2 at a time, all end up fetched.
      for (let i = 0; i < 6; i++) addAgent(`cc-${i}`, { claim: "verified" });
      maxInFlight = 0;
      const r = await call({ dry_run: false, limit: 25 });
      await settle();
      const done = [0, 1, 2, 3, 4, 5].every((i) => runsOf(`cc-${i}`).length === 1 && runsOf(`cc-${i}`)[0].status === "completed");
      assertTrue(r.status === 200 && done, "batch: every queued owner gets one completed fetch");
      assertTrue(maxInFlight >= 1 && maxInFlight <= oi.OWNER_FETCH_MAX_CONCURRENT, `batch: never more than ${oi.OWNER_FETCH_MAX_CONCURRENT} fetches at once (saw ${maxInFlight})`);
    }
    assertEq(JSON.stringify(db.prepare("SELECT * FROM products WHERE agent_id LIKE 'ep-%' OR agent_id LIKE 'cc-%'").all()), "[]", "batch: no products written");
  } catch (err: any) {
    failed++;
    failures.push(`unexpected error: ${String(err?.stack || err?.message || err)}`);
  } finally {
    oi?.__setOwnerImportDepsForTesting(null);
    tp?.__setPrefetchDepsForTesting(null);
    for (const k of SAVED_ENV) {
      if (prevEnv[k] === undefined) delete process.env[k];
      else process.env[k] = prevEnv[k];
    }
    initMod.__setDbForTesting(prevDb as any);
    try { db.close(); } catch { /* already closed */ }
    console.log = prevLog;
    console.error = prevErr;
  }
  return { passed, failed, failures };
}

if (require.main === module) {
  runTakeoverPrefetchTests({ log: true }).then((r) => {
    console.info(`\ntakeover-prefetch: ${r.passed} passed, ${r.failed} failed`);
    for (const f of r.failures) console.info(f);
    process.exit(r.failed ? 1 : 0);
  });
}
