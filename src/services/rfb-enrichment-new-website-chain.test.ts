/**
 * rfb-enrichment-new-website-chain.test.ts — dev-request 2026-12-14-rfb-
 * nattjobb-ny-nettside-kjede: a profile whose website was written from the
 * website-review queue (agents_website_review_queue.status = 'applied') goes
 * through the rest of the nightly chain (services/rfb-enrichment-nightly.ts)
 * the first night after.
 *
 * Every block runs on a FRESH in-memory main DB with the full production
 * schema (__pinInMemoryDbForTesting, restored in finally). Step tools are
 * stub executors, except in AK-C2-3 where the real homepage_provenance
 * executor (runHomepageProvenanceBatch, the route's own body) runs against a
 * stubbed global fetch. No real network, no model call.
 *
 * Covers:
 *   (k)      knobs: RFB_ENRICHMENT_CAP_NEW_WEBSITE (7, 0 = off, clamp 50),
 *            RFB_ENRICHMENT_NEW_WEBSITE_DAYS (3, clamp 1–30)
 *   AK-C2-1  cap 0: preview and apply run are the same as with no applied
 *            queue rows at all (selection, executor calls, report keys,
 *            envelope claim kinds) — no new_website key anywhere
 *   AK-C2-2  an applied row inside the window ranks first in steps 1/3/4/5;
 *            an owned / curated / opt-out row in the same state is left out;
 *            the cap of 7 holds; a stamped row is not taken again; a row
 *            outside the window is not taken; report + envelope claim; the
 *            pool blockers after the chain (pool-blocker-explain, in process)
 *   AK-C2-3  homepage_provenance runs runHomepageProvenanceBatch — the same
 *            function the route calls, which answers as the route does;
 *            an address conflict is reported and not corrected; the write
 *            pause gives no write and no stamp; a transient outcome is not
 *            stamped
 *
 * Two ways to run:
 *   1. Standalone:  npx tsx src/services/rfb-enrichment-new-website-chain.test.ts
 *   2. Wired into the gate: tests/test.ts (runSerial — pins the DB singleton).
 */

export interface TestSummary {
  passed: number;
  failed: number;
  failures: string[];
}

const ENV_KEYS = [
  "RFB_ENRICHMENT_NIGHTLY_ENABLED",
  "RFB_ENRICHMENT_CAP_NEW_WEBSITE",
  "RFB_ENRICHMENT_NEW_WEBSITE_DAYS",
  "RFB_ENRICHMENT_CAP_URL_CHECK",
  "RFB_ENRICHMENT_CAP_EMAIL_DOMAIN_WEBSITE",
  "RFB_ENRICHMENT_CAP_BRREG",
  "RFB_ENRICHMENT_CAP_BM_SLUGS",
  "RFB_ENRICHMENT_CAP_CONTACT_EXTRACTION",
  "RFB_ENRICHMENT_CAP_CONTENT",
  "RFB_ENRICHMENT_CAP_REVERIFY",
  "RFB_ENRICHMENT_LLM_CAP",
  "RFB_ENRICHMENT_MAX_RUNTIME_MINUTES",
  "RFB_ENRICHMENT_RETRY_DAYS",
  "RFB_ENRICHMENT_NIGHTLY_HOURS_UTC",
  "RFB_ENRICHMENT_CLAIM_PRIORITY_ENABLED",
  "RFB_SECOND_LINE_VERIFICATION_ENABLED",
  "OWNER_AUTO_UPDATES_ENABLED",
  "HOMEPAGE_PROVENANCE_HEADLESS_FALLBACK_ENABLED",
  // Cleared for every block (restored after): no block may reach a real model.
  "ANTHROPIC_API_KEY",
] as const;
type EnvKey = (typeof ENV_KEYS)[number];

export async function runRfbEnrichmentNewWebsiteChainTests(opts: { log?: boolean } = {}): Promise<TestSummary> {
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
  const assertTrue = (c: boolean, label: string) => assertEq(c, true, label);

  try {
    (require("../config/vertical-config") as typeof import("../config/vertical-config")).loadConfigsAtBoot();
  } catch {
    // already loaded by an earlier suite in this process
  }
  const initMod = require("../database/init") as typeof import("../database/init");
  const job = require("./rfb-enrichment-nightly") as typeof import("./rfb-enrichment-nightly");
  const pause = require("./enrichment-write-pause") as typeof import("./enrichment-write-pause");
  const wd = require("../routes/admin-rfb-website-discovery") as typeof import("../routes/admin-rfb-website-discovery");
  const marketplace = require("../routes/marketplace") as typeof import("../routes/marketplace");

  const prevEnv: Record<string, string | undefined> = {};
  for (const k of ENV_KEYS) prevEnv[k] = process.env[k];
  const prevBrregDiscoveryCaps = [process.env.RFB_ENRICHMENT_CAP_BRREG_DISCOVERY_PAGES, process.env.RFB_ENRICHMENT_CAP_BRREG_WEBSITE_SEARCH];
  process.env.RFB_ENRICHMENT_CAP_BRREG_DISCOVERY_PAGES = "0";
  process.env.RFB_ENRICHMENT_CAP_BRREG_WEBSITE_SEARCH = "0";
  const prevAdminKey = process.env.ADMIN_KEY;
  const testKey = process.env.ADMIN_KEY || "rfb-new-website-chain-test-key";
  process.env.ADMIN_KEY = testKey;
  const prevFetch = globalThis.fetch;

  function setEnv(values: Partial<Record<EnvKey, string>>): void {
    for (const k of ENV_KEYS) delete process.env[k];
    for (const [k, v] of Object.entries(values)) if (v !== undefined) process.env[k] = v;
  }

  let db: any = null;
  async function withDb(label: string, fn: () => Promise<void>): Promise<void> {
    const restore = initMod.__pinInMemoryDbForTesting();
    db = initMod.getDb();
    try {
      wd.ensureRfbWebsiteReviewQueueTable(db);
      await fn();
    } catch (err) {
      failed++;
      failures.push(`${label}: unexpected error: ${err instanceof Error ? err.stack || err.message : String(err)}`);
    } finally {
      (globalThis as any).fetch = prevFetch;
      restore();
      db = null;
    }
  }

  let seq = 0;
  /** A row eligible for url_check, contact_extraction and content_refresh (as seedGeneric in the main suite). */
  function seedAgent(
    id: string,
    o: { claimed_at?: string; curated_fields?: string; verification_status?: string; address?: string; name?: string } = {},
  ): void {
    seq += 1;
    const cols: Record<string, unknown> = {
      id,
      name: o.name ?? `Gård ${id}`,
      description: "test",
      provider: "test",
      contact_email: "",
      url: "",
      role: "producer",
      api_key: `key-${id}`,
      created_at: `2026-01-01 00:${String(Math.floor(seq / 60) % 60).padStart(2, "0")}:${String(seq % 60).padStart(2, "0")}`,
    };
    if (o.claimed_at !== undefined) cols.claimed_at = o.claimed_at;
    const names = Object.keys(cols);
    db.prepare(`INSERT INTO agents (${names.join(", ")}) VALUES (${names.map(() => "?").join(", ")})`).run(
      ...names.map((n) => cols[n]),
    );
    const kc: Record<string, unknown> = {
      agent_id: id,
      verification_status: o.verification_status ?? "pending_verify",
      website: `https://${id}.no`,
      email: "",
      about: "",
      products: "[]",
      url_last_status: 200,
    };
    if (o.curated_fields !== undefined) kc.curated_fields = o.curated_fields;
    if (o.address !== undefined) kc.address = o.address;
    const kn = Object.keys(kc);
    db.prepare(`INSERT INTO agent_knowledge (${kn.join(", ")}) VALUES (${kn.map(() => "?").join(", ")})`).run(
      ...kn.map((n) => kc[n]),
    );
  }

  const NIGHT = new Date("2026-10-12T00:10:00Z");
  const DAY = 86_400_000;
  /** SQLite datetime('now') format (UTC, no zone) — what applyRfbAgentWebsite stores. */
  const sqlTs = (deltaMs: number): string =>
    new Date(NIGHT.getTime() + deltaMs).toISOString().replace("T", " ").slice(0, 19);
  function seedQueue(agentId: string, status: string, updatedDeltaMs: number): void {
    db.prepare(
      `INSERT INTO agents_website_review_queue (id, agent_id, candidate_url, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(`q-${agentId}`, agentId, `https://${agentId}.no`, status, sqlTs(updatedDeltaMs - DAY), sqlTs(updatedDeltaMs));
  }

  type Call = { step: string; id: string };
  function stubExecutors(calls: Call[], over: Record<string, unknown> = {}): any {
    const rec = (step: string, changed = false) => async (row: { id: string }) => {
      calls.push({ step, id: row.id });
      return { outcome: "stub_written", written: true, changed };
    };
    return {
      urlCheck: rec("url_check"),
      emailDomainWebsite: rec("email_domain_website"),
      brregContact: rec("brreg_contact"),
      contactExtraction: rec("contact_extraction", true),
      contentRefresh: async (row: { id: string }) => {
        calls.push({ step: "content_refresh", id: row.id });
        return { outcome: "unchanged", written: false, changed: false };
      },
      bmHarvest: async ({ offset }: { offset: number }) => ({
        status: 200, total_slugs: 0, offset, scanned: 0, time_budget_exceeded: false, counts: {}, changed_agent_ids: [], written: 0,
      }),
      reverify: async (agentId: string) => {
        calls.push({ step: "reverify", id: agentId });
        return { outcome: "pending_verify", prior: "pending_verify", next: "pending_verify" };
      },
      homepageProvenance: async (row: { id: string }) => {
        calls.push({ step: "homepage_provenance", id: row.id });
        return { outcome: "enriched", written: true, changed: true };
      },
      ...over,
    };
  }
  const stepIds = (p: any, step: string): string[] => p.steps.find((s: any) => s.step === step)?.selected_ids ?? [];
  const chainStamps = (): string[] =>
    (db
      .prepare(`SELECT agent_id FROM rfb_enrichment_nightly_attempts WHERE step = 'new_website_chain' ORDER BY agent_id`)
      .all() as Array<{ agent_id: string }>).map((r) => r.agent_id);
  const SMALL_CAPS: Partial<Record<EnvKey, string>> = {
    RFB_ENRICHMENT_NIGHTLY_ENABLED: "1",
    RFB_ENRICHMENT_CAP_URL_CHECK: "3",
    RFB_ENRICHMENT_CAP_EMAIL_DOMAIN_WEBSITE: "0",
    RFB_ENRICHMENT_CAP_BRREG: "0",
    RFB_ENRICHMENT_CAP_BM_SLUGS: "0",
    RFB_ENRICHMENT_CAP_CONTACT_EXTRACTION: "3",
    RFB_ENRICHMENT_CAP_CONTENT: "3",
    RFB_ENRICHMENT_CAP_REVERIFY: "3",
  };
  /** Ten generic rows g0…g9 (cohort order); g7, g8 and g9 have a website applied yesterday. */
  function seedTen(): void {
    for (let i = 0; i < 10; i++) seedAgent(`g${i}`);
    seedQueue("g7", "applied", -DAY);
    seedQueue("g8", "applied", -2 * 60 * 60_000);
    seedQueue("g9", "applied", -2 * DAY);
  }

  try {
    // ── (k) knobs ─────────────────────────────────────────────────────────
    {
      for (const [v, want] of [[undefined, 7], ["", 7], ["junk", 7], ["0", 0], ["3", 3], ["999", 50]] as const) {
        setEnv(v === undefined ? {} : { RFB_ENRICHMENT_CAP_NEW_WEBSITE: v });
        assertEq(job.resolveRfbEnrichmentNewWebsiteCap(), want, `k1: RFB_ENRICHMENT_CAP_NEW_WEBSITE=${JSON.stringify(v)} → ${want}`);
      }
      for (const [v, want] of [[undefined, 3], ["x", 3], ["0", 1], ["5", 5], ["99", 30]] as const) {
        setEnv(v === undefined ? {} : { RFB_ENRICHMENT_NEW_WEBSITE_DAYS: v });
        assertEq(job.resolveRfbEnrichmentNewWebsiteDays(), want, `k2: RFB_ENRICHMENT_NEW_WEBSITE_DAYS=${JSON.stringify(v)} → ${want}`);
      }
    }

    // ── AK-C2-1: cap 0 = as on main ──────────────────────────────────────
    {
      const runOnce = async (withQueue: boolean, capEnv: string | undefined) => {
        let out: any = null;
        await withDb(`ak1-${withQueue}-${capEnv}`, async () => {
          setEnv({ ...SMALL_CAPS, RFB_ENRICHMENT_CAP_NEW_WEBSITE: capEnv });
          seedTen();
          if (!withQueue) db.prepare(`DELETE FROM agents_website_review_queue`).run();
          const preview = await job.buildRfbEnrichmentPreview(db, NIGHT);
          const calls: Call[] = [];
          const r = await job.runRfbEnrichmentNightly({
            apply: true, trigger: "cron", now: NIGHT, deps: { executors: stubExecutors(calls), clock: () => NIGHT },
          });
          const env = db.prepare(`SELECT claims FROM runs WHERE agent = ?`).get(job.RFB_ENRICHMENT_NIGHTLY_AGENT) as { claims: string };
          out = {
            preview: { ...preview, generated_at: "-" },
            calls,
            reportKeys: Object.keys(r),
            steps: r.steps.map((s) => ({ step: s.step, eligible: s.eligible, selected: s.selected, rows: s.rows, extra: s.extra ?? null })),
            kinds: JSON.parse(env.claims).map((c: any) => c.meta?.kind),
            stamps: chainStamps(),
          };
        });
        return out;
      };
      const offWithRows = await runOnce(true, "0");
      const noRows = await runOnce(false, "0");
      assertEq(offWithRows?.preview, noRows?.preview, "AK-C2-1: cap 0 → the preview is identical to one with no applied queue rows");
      assertEq("new_website" in (offWithRows?.preview ?? {}), false, "AK-C2-1: cap 0 → no new_website preview key");
      assertEq(offWithRows?.calls, noRows?.calls, "AK-C2-1: cap 0 → the same executor calls in the same order (no homepage_provenance)");
      assertEq(offWithRows?.steps, noRows?.steps, "AK-C2-1: cap 0 → steps 1–5 select and report the same");
      assertEq(offWithRows?.reportKeys, noRows?.reportKeys, "AK-C2-1: cap 0 → the same report keys");
      assertEq((offWithRows?.reportKeys ?? []).includes("new_website_chain"), false, "AK-C2-1: cap 0 → no report.new_website_chain");
      assertEq(
        offWithRows?.kinds,
        [
          "rfb_enrichment_step_url_check",
          "rfb_enrichment_step_email_domain_website",
          "rfb_enrichment_step_brreg_contact",
          "rfb_enrichment_step_bm_harvest",
          "rfb_enrichment_step_contact_extraction",
          "rfb_enrichment_step_content_refresh",
          "rfb_enrichment_step_reverify",
          "rfb_enrichment_llm_calls",
          "rfb_enrichment_totals",
        ],
        "AK-C2-1: cap 0 → the envelope's claims are the existing ones",
      );
      assertEq(offWithRows?.stamps, [], "AK-C2-1: cap 0 → no new_website_chain stamp");
      // Default cap with no applied rows: selection the same, only the (empty) additive report key.
      const onNoRows = await runOnce(false, undefined);
      assertEq(onNoRows?.calls, noRows?.calls, "AK-C2-1: default cap, no applied rows → the same executor calls");
      assertEq(onNoRows?.kinds, noRows?.kinds, "AK-C2-1: default cap, no applied rows → no new claim");
    }

    // ── AK-C2-2: ranking, exclusions, window, stamp ───────────────────────
    await withDb("ak2-rank", async () => {
      setEnv({ ...SMALL_CAPS });
      seedTen();
      // Same state, left out by the cohort rules: owned, curated, opt-out.
      seedAgent("x-owned", { claimed_at: "2026-09-01 00:00:00" });
      seedQueue("x-owned", "applied", -DAY);
      seedAgent("x-curated", { curated_fields: JSON.stringify({ about: { by: "admin" } }) });
      seedQueue("x-curated", "applied", -DAY);
      seedAgent("x-optout", { verification_status: "opt_out" });
      seedQueue("x-optout", "applied", -DAY);
      // Outside the window / not applied.
      seedAgent("x-old");
      seedQueue("x-old", "applied", -4 * DAY);
      seedAgent("x-pending");
      seedQueue("x-pending", "pending", -DAY);
      // Stamped after its apply → not again.
      seedAgent("x-stamped");
      seedQueue("x-stamped", "applied", -DAY);
      job.ensureRfbEnrichmentNightlyTables(db);
      db.prepare(
        `INSERT INTO rfb_enrichment_nightly_attempts (agent_id, step, last_attempted_at, last_outcome, last_run_id) VALUES (?, ?, ?, ?, ?)`,
      ).run("x-stamped", "new_website_chain", new Date(NIGHT.getTime() - DAY / 2).toISOString(), "homepage_provenance=enriched", "r0");

      const p = await job.buildRfbEnrichmentPreview(db, NIGHT);
      assertEq(p.new_website?.ids, ["g9", "g7", "g8"], "AK-C2-2: preview shows the chain rows (oldest apply first); owned/curated/opt-out/old/pending/stamped left out");
      assertEq(p.new_website?.eligible, 3, "AK-C2-2: eligible = 3");
      assertEq(stepIds(p, "url_check").slice(0, 3).sort(), ["g7", "g8", "g9"], "AK-C2-2: step 1 ranks the chain rows first");
      assertEq(stepIds(p, "contact_extraction").slice(0, 3).sort(), ["g7", "g8", "g9"], "AK-C2-2: step 3 ranks the chain rows first");
      assertEq(stepIds(p, "content_refresh").slice(0, 3).sort(), ["g7", "g8", "g9"], "AK-C2-2: step 4 ranks the chain rows first");
      assertEq(p.steps.find((s) => s.step === "url_check")?.new_website, { eligible: 3, selected: 3 }, "AK-C2-2: step counts its chain rows");
      assertEq(p.steps.find((s) => s.step === "email_domain_website")?.new_website, undefined, "AK-C2-2: steps outside 1/3/4/5 are not ranked");

      const calls: Call[] = [];
      const r = await job.runRfbEnrichmentNightly({
        apply: true, trigger: "cron", now: NIGHT, deps: { executors: stubExecutors(calls), clock: () => NIGHT },
      });
      const ids = (step: string) => calls.filter((c) => c.step === step).map((c) => c.id);
      assertEq(ids("url_check").sort(), ["g7", "g8", "g9"], "AK-C2-2: run step 1 took the chain rows (cap 3)");
      assertEq(ids("contact_extraction").sort(), ["g7", "g8", "g9"], "AK-C2-2: run step 3 took the chain rows");
      assertEq(ids("homepage_provenance"), ["g9", "g7", "g8"], "AK-C2-2: homepage_provenance ran for the chain rows only");
      const order = calls.map((c) => c.step);
      assertTrue(
        order.lastIndexOf("contact_extraction") < order.indexOf("homepage_provenance") &&
          order.lastIndexOf("homepage_provenance") < order.indexOf("content_refresh"),
        "AK-C2-2: homepage_provenance runs between step 3 and step 4",
      );
      assertEq(ids("content_refresh").sort(), ["g7", "g8", "g9"], "AK-C2-2: run step 4 took the chain rows");
      assertEq(ids("reverify").sort(), ["g7", "g8", "g9"], "AK-C2-2: run step 5 took the chain rows first");
      const chain = r.new_website_chain;
      assertEq([chain?.selected, chain?.ids], [3, ["g9", "g7", "g8"]], "AK-C2-2: report.new_website_chain selected + ids");
      assertEq(
        chain?.per_id.g7.steps.map((s) => s.step),
        ["url_check", "contact_extraction", "homepage_provenance", "content_refresh", "reverify"],
        "AK-C2-2: per id, the steps that ran in order",
      );
      assertEq(Array.isArray(chain?.per_id.g7.pool_blockers), true, "AK-C2-2: pool blockers derived after the chain (pool-blocker-explain)");
      assertEq((chain?.per_id.g7.pool_blockers ?? []).includes("no_email"), true, "AK-C2-2: pool blockers are the route's own strings");
      assertEq(chainStamps(), ["g7", "g8", "g9", "x-stamped"], "AK-C2-2: the chain rows are stamped new_website_chain");
      const env = db.prepare(`SELECT claims FROM runs WHERE agent = ?`).get(job.RFB_ENRICHMENT_NIGHTLY_AGENT) as { claims: string };
      const claim = JSON.parse(env.claims).find((c: any) => c.meta?.kind === "new_website_chain_selected");
      assertEq([claim?.value, claim?.meta?.new_website_chain_selected], [3, 3], "AK-C2-2: envelope claim new_website_chain_selected");

      // Next night: stamped rows are not taken again.
      const p2 = await job.buildRfbEnrichmentPreview(db, new Date(NIGHT.getTime() + DAY));
      assertEq(p2.new_website?.ids, [], "AK-C2-2: a stamped row is not taken again");
    });

    await withDb("ak2-cap", async () => {
      setEnv({ ...SMALL_CAPS, RFB_ENRICHMENT_CAP_URL_CHECK: "20" });
      for (let i = 0; i < 12; i++) {
        seedAgent(`c${String(i).padStart(2, "0")}`);
        if (i >= 2) seedQueue(`c${String(i).padStart(2, "0")}`, "applied", -(i + 1) * 60_000);
      }
      const p = await job.buildRfbEnrichmentPreview(db, NIGHT);
      assertEq([p.new_website?.eligible, p.new_website?.ids.length], [10, 7], "AK-C2-2: the default cap of 7 holds (10 eligible)");
      assertEq(p.new_website?.ids, ["c11", "c10", "c09", "c08", "c07", "c06", "c05"], "AK-C2-2: oldest apply first");
      assertEq(
        stepIds(p, "url_check").slice(0, 7).sort(),
        ["c05", "c06", "c07", "c08", "c09", "c10", "c11"],
        "AK-C2-2: only the 7 selected rows are ranked first",
      );
    });

    // ── AK-C2-3: the same function as the route; pause; transient ─────────
    await withDb("ak3-route", async () => {
      setEnv({});
      const router = (marketplace as any).default;
      const call = (body: any, headers: Record<string, string>) =>
        new Promise<{ status: number; body: any }>((resolve) => {
          const req: any = {
            method: "POST", url: "/admin/homepage-provenance-batch", originalUrl: "/admin/homepage-provenance-batch",
            path: "/admin/homepage-provenance-batch", query: {}, headers, body, ip: "127.0.0.1",
            get: (n: string) => headers[n.toLowerCase()],
          };
          const res: any = {
            statusCode: 200,
            status(c: number) { this.statusCode = c; return this; },
            json(b: any) { resolve({ status: this.statusCode, body: b }); return this; },
            send(b: any) { resolve({ status: this.statusCode, body: b }); return this; },
            setHeader() {}, set() { return this; },
          };
          router.handle(req, res, (err?: any) => resolve({ status: err ? 500 : 404, body: { error: String(err ?? "unmatched") } }));
        });
      const auth = { "x-admin-key": testKey };
      for (const body of [{ agentIds: ["missing-1"] }, { select: "typo" }, { agentIds: [] , select: "verified_no_email" }]) {
        const viaRoute = await call(body, auth);
        const viaFn = await marketplace.runHomepageProvenanceBatch(body);
        assertEq([viaRoute.status, viaRoute.body], [viaFn.status, viaFn.body], `AK-C2-3: route and runHomepageProvenanceBatch answer alike for ${JSON.stringify(body)}`);
      }
      assertEq((await call({}, {})).status, 403, "AK-C2-3: the route still checks the admin key");

      // Real executor against a stubbed page: address differs from the stored one.
      seedAgent("hp1", { name: "Solbakken Gård", address: "Gamlevegen 3, 2850 Lena" });
      (globalThis as any).fetch = async () =>
        new Response(
          "<html><head><title>Solbakken Gård</title></head><body><h1>Solbakken Gård</h1><p>Besøk oss: Storgata 12, 2850 Lena</p></body></html>",
          { status: 200, headers: { "content-type": "text/html" } },
        );
      const row = (await job.loadRfbEnrichmentCohort(db, NIGHT.getTime())).rows.find((x) => x.id === "hp1")!;
      const out = await job.runRfbEnrichmentHomepageProvenance(db, row, 10_000);
      assertEq([out.outcome, out.address_conflict], ["enriched", true], "AK-C2-3: the real executor runs the route's body; address conflict reported");
      const addr = (db.prepare(`SELECT address FROM agent_knowledge WHERE agent_id = 'hp1'`).get() as { address: string }).address;
      assertEq(addr, "Gamlevegen 3, 2850 Lena", "AK-C2-3: the conflicting address is not corrected");

      // Write pause: the function answers 423 → transient, nothing written.
      pause.setEnrichmentWritePause(db, { vertical: "rfb", enabled: true, reason: "test" }, "test");
      const before = JSON.stringify(db.prepare(`SELECT * FROM agent_knowledge WHERE agent_id = 'hp1'`).get());
      const paused = await job.runRfbEnrichmentHomepageProvenance(db, row, 10_000);
      assertEq([paused.outcome, job.isTransientRfbEnrichmentOutcome(paused)], ["enrichment_write_paused", true], "AK-C2-3: write pause → transient outcome");
      assertEq(JSON.stringify(db.prepare(`SELECT * FROM agent_knowledge WHERE agent_id = 'hp1'`).get()), before, "AK-C2-3: write pause → nothing written");
    });

    await withDb("ak3-pause-run", async () => {
      setEnv({ ...SMALL_CAPS, RFB_ENRICHMENT_CAP_URL_CHECK: "0", RFB_ENRICHMENT_CAP_CONTACT_EXTRACTION: "0", RFB_ENRICHMENT_CAP_CONTENT: "0" });
      seedTen();
      pause.setEnrichmentWritePause(db, { vertical: "rfb", enabled: true, reason: "test" }, "test");
      const calls: Call[] = [];
      const r = await job.runRfbEnrichmentNightly({
        apply: true, trigger: "cron", now: NIGHT, deps: { executors: stubExecutors(calls), clock: () => NIGHT },
      });
      assertEq(calls.filter((c) => c.step === "homepage_provenance"), [], "AK-C2-3: write pause → homepage_provenance makes no call");
      assertEq(r.new_website_chain?.homepage_provenance.stopped_reason, "enrichment_write_paused", "AK-C2-3: stopped by the write pause");
      assertEq(chainStamps(), [], "AK-C2-3: write pause → no stamp");
    });

    await withDb("ak3-transient", async () => {
      setEnv({ ...SMALL_CAPS, RFB_ENRICHMENT_CAP_URL_CHECK: "0", RFB_ENRICHMENT_CAP_CONTACT_EXTRACTION: "0", RFB_ENRICHMENT_CAP_CONTENT: "0" });
      seedTen();
      const calls: Call[] = [];
      const r = await job.runRfbEnrichmentNightly({
        apply: true, trigger: "cron", now: NIGHT,
        deps: {
          executors: stubExecutors(calls, {
            homepageProvenance: async (row: { id: string }) => {
              calls.push({ step: "homepage_provenance", id: row.id });
              return row.id === "g7"
                ? { outcome: "http_500", written: false, changed: false, error: true }
                : { outcome: "no_data", written: false, changed: false };
            },
          }),
          clock: () => NIGHT,
        },
      });
      assertEq(r.new_website_chain?.homepage_provenance.outcomes, { no_data: 2, http_500: 1 }, "AK-C2-3: outcomes tallied");
      assertEq(chainStamps(), ["g8", "g9"], "AK-C2-3: a transient outcome (5xx) is not stamped; real ones are");
    });
  } finally {
    for (const [k, v] of [["RFB_ENRICHMENT_CAP_BRREG_DISCOVERY_PAGES", prevBrregDiscoveryCaps[0]], ["RFB_ENRICHMENT_CAP_BRREG_WEBSITE_SEARCH", prevBrregDiscoveryCaps[1]]] as const) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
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
  runRfbEnrichmentNewWebsiteChainTests({ log: true }).then((r) => {
    console.log(`\nrfb-enrichment-new-website-chain: ${r.passed} passed, ${r.failed} failed`);
    for (const f of r.failures) console.log(f);
    process.exit(r.failed === 0 ? 0 : 1);
  });
}
