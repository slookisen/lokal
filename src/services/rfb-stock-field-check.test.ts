/**
 * rfb-stock-field-check.test.ts — the read-only stock count (A2A dev-request
 * 2026-11-30-rfb-gammelt-lager-om-oss-og-telefon-repareres, points 1 and 3,
 * AK1):
 *   - selection: about without source / undated / latest source before
 *     2026-10-05; phone with latest source before 2026-08-11 or Places-only;
 *     freshly sourced values, blank values, non-RFB / umbrella / consumer
 *     agents excluded;
 *   - the job stores one outcome per profile and field and changes no
 *     profile (every other table byte-identical, no agent_knowledge_audit row),
 *     owner-claimed profiles included;
 *   - per-run cap (items, judge calls), judge outage stores nothing, resume
 *     (counted rows skipped; a changed value is a candidate again);
 *   - GET /admin/rfb-stock-field-check: admin key, counts per field ×
 *     outcome × mismatch kind, remaining;
 *   - one pass through the real spotCheckStoredField (fetch stubbed).
 *
 * Exported runRfbStockFieldCheckTests({log}) -> Promise<TestSummary>; wired
 * into tests/test.ts. Standalone: npx tsx src/services/rfb-stock-field-check.test.ts
 */

import Database from "better-sqlite3";
import * as initMod from "../database/init";
import type { SpotCheckStoredFieldInput, SpotCheckStoredFieldOutput } from "../routes/admin-field-spot-check";

export interface TestSummary {
  passed: number;
  failed: number;
  failures: string[];
}

function callRoute(
  router: any,
  method: "GET" | "POST",
  url: string,
  headers: Record<string, string>,
  body?: any,
): Promise<{ status: number; body: any }> {
  return new Promise((resolve) => {
    const req: any = {
      method, url, originalUrl: url, path: url, query: {}, headers, body: body ?? {}, ip: "127.0.0.1",
      get(name: string) { return headers[name.toLowerCase()]; },
    };
    const res: any = {
      statusCode: 200,
      status(code: number) { this.statusCode = code; return this; },
      json(payload: any) { resolve({ status: this.statusCode, body: payload }); return this; },
      end() { resolve({ status: this.statusCode, body: undefined }); return this; },
    };
    router.handle(req, res, (err?: any) => resolve({ status: err ? 500 : 404, body: err ? { error: String(err) } : undefined }));
  });
}

function htmlResponse(status: number, body: string): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: status === 200 ? "OK" : "Not Found",
    url: "",
    headers: { get: (h: string) => (h.toLowerCase() === "content-type" ? "text/html; charset=utf-8" : null) } as unknown as Headers,
    arrayBuffer: async () => new TextEncoder().encode(body).buffer,
    text: async () => body,
  } as unknown as Response;
}

/** Every table except the job's own (and boot_job_state) as a JSON snapshot. */
function snapshotOtherTables(db: Database.Database): Record<string, string> {
  const out: Record<string, string> = {};
  const tables = db
    .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name`)
    .all() as Array<{ name: string }>;
  for (const { name } of tables) {
    if (name === "rfb_stock_field_checks" || name === "boot_job_state") continue;
    try {
      out[name] = JSON.stringify(db.prepare(`SELECT * FROM "${name}" ORDER BY rowid`).all());
    } catch {
      try {
        out[name] = JSON.stringify(db.prepare(`SELECT * FROM "${name}"`).all());
      } catch {
        /* virtual tables without rowid support */
      }
    }
  }
  return out;
}

const rec = (value: string, source_type: string, fetched_at: string | null, source_url: string | null = "https://gard.no/") =>
  ({ value, source_type, ...(source_url ? { source_url } : {}), ...(fetched_at ? { fetched_at } : {}) });

export async function runRfbStockFieldCheckTests(opts: { log?: boolean } = {}): Promise<TestSummary> {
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
  function assertTrue(cond: boolean, label: string, detail = ""): void {
    if (cond) {
      passed++;
      if (log) console.log(`  ok ${label}`);
    } else {
      failed++;
      const msg = `✗ ${label}${detail ? `\n    ${detail}` : ""}`;
      failures.push(msg);
      if (log) console.log("  " + msg);
    }
  }

  const mod = require("./rfb-stock-field-check") as typeof import("./rfb-stock-field-check");

  // ── classifyStockCandidate (pure) ──────────────────────────────────────────
  {
    const c = mod.classifyStockCandidate;
    const A = "Vi driv ein liten gard ved fjorden.";
    assertEq(c("about", A, null)?.reason, "no_source", "about without provenance -> no_source");
    assertEq(c("about", A, { phone: [rec("1", "homepage", "2026-11-01T00:00:00Z")] })?.reason, "no_source",
      "about with provenance for other fields only -> no_source");
    assertEq(c("about", A, { about: [rec(A, "homepage", null)] })?.reason, "undated_source", "about with undated record -> undated_source");
    assertEq(c("about", A, { about: [rec(A, "homepage", "2026-10-04T23:59:59Z")] })?.reason, "old_source", "about sourced 4.10 -> old_source");
    assertEq(c("about", A, { about: [rec(A, "homepage", "2026-10-05T00:00:00Z")] }), null, "about sourced 5.10 -> not a candidate (fresh)");
    assertEq(
      c("about", A, { about: [rec(A, "homepage", "2026-11-20T00:00:00Z"), rec("annen tekst", "homepage", "2026-01-01T00:00:00Z")] }),
      null,
      "about: the record for the stored value decides (fresh) even with an older record for another value",
    );
    assertEq(
      c("about", A, { about: [rec(A, "homepage", "2026-09-01T00:00:00Z"), rec("ny annen tekst", "homepage", "2026-11-20T00:00:00Z")] })?.reason,
      "old_source",
      "about: a fresh record for ANOTHER value does not make the stored value fresh",
    );
    assertEq(c("about", "   ", null), null, "blank about -> not a candidate");
    assertEq(c("about", null, null), null, "null about -> not a candidate");

    const P = "+47 913 45 678";
    assertEq(c("phone", P, null), null, "phone without source -> not in the phone criteria");
    assertEq(c("phone", P, { phone: [rec(P, "google_places", "2026-11-25T00:00:00Z")] })?.reason, "places_only",
      "phone with google_places as only source (fresh) -> places_only");
    assertEq(c("phone", P, { phone: [rec(P, "homepage", "2026-08-10T12:00:00Z")] })?.reason, "old_source", "phone sourced 10.8 -> old_source");
    assertEq(c("phone", P, { phone: [rec(P, "homepage", "2026-08-11T00:00:00Z")] }), null, "phone sourced 11.8 from homepage -> fresh");
    assertEq(
      c("phone", P, { phone: [rec(P, "google_places", "2026-11-01T00:00:00Z"), rec(P, "homepage", "2026-11-02T00:00:00Z")] }),
      null,
      "phone with Places AND a fresh homepage source -> not a candidate",
    );
    assertEq(c("phone", P, { phone: [rec(P, "homepage", null)] }), null, "phone with undated homepage record -> not a candidate");
    const sel = c("phone", P, { phone: [rec(P, "brreg", "2026-05-02T00:00:00Z", "https://brreg.no/x")] });
    assertEq([sel?.reason, sel?.source_date, sel?.source_url], ["old_source", "2026-05-02T00:00:00Z", "https://brreg.no/x"],
      "selection carries source date and url");

    const now = (iso: string) => new Date(iso);
    assertEq(mod.isStockFieldCheckDue(now("2026-12-02T03:10:00Z"), null), true, "due at 03Z with no previous run");
    assertEq(mod.isStockFieldCheckDue(now("2026-12-02T12:00:00Z"), null), false, "not due outside the night slot");
    assertEq(mod.isStockFieldCheckDue(now("2026-12-02T04:10:00Z"), now("2026-12-02T03:05:00Z")), false, "not due twice in a night");
    assertEq(mod.isStockFieldCheckDue(now("2026-12-03T03:10:00Z"), now("2026-12-02T03:05:00Z")), true, "due the next night");
  }

  // ── DB-backed tests ────────────────────────────────────────────────────────
  const prevDb = initMod.getDb();
  const prevAdminKey = process.env.ADMIN_KEY;
  const prevFetch = (globalThis as any).fetch;
  const testKey = "rfb-stock-field-check-test-key";
  const db = new Database(":memory:");
  try {
    initMod.__setDbForTesting(db as any);
    initMod.__initSchemaForTesting(db as any);
    process.env.ADMIN_KEY = testKey;

    const insertAgent = db.prepare(
      `INSERT INTO agents (id, name, description, provider, contact_email, url, role, api_key, claimed_at, vertical_id, umbrella_type)
       VALUES (?, ?, 'test agent', 'test', 'x@example.com', ?, ?, ?, ?, ?, ?)`,
    );
    const insertKnowledge = db.prepare(
      `INSERT INTO agent_knowledge (agent_id, website, about, phone, verification_status, curated_fields, field_provenance)
       VALUES (?, ?, ?, ?, 'verified', '{}', ?)`,
    );
    function seed(
      id: string,
      o: { about?: string | null; phone?: string | null; prov?: object; role?: string; vertical?: string; umbrella?: string | null; claimed?: string | null; website?: string | null },
    ): void {
      insertAgent.run(id, `Gard ${id}`, `https://${id}.no`, o.role ?? "producer", `key-${id}`, o.claimed ?? null, o.vertical ?? "rfb", o.umbrella ?? null);
      insertKnowledge.run(id, o.website === undefined ? `https://${id}.no` : o.website, o.about ?? null, o.phone ?? null, JSON.stringify(o.prov ?? {}));
    }
    const OLD = "2026-06-01T00:00:00Z";
    const FRESH = "2026-11-20T00:00:00Z";
    // a01: about no source + phone old -> 2 items
    seed("a01", { about: "Tekst a01 om garden.", phone: "+47 400 00 001", prov: { phone: [rec("+47 400 00 001", "homepage", OLD)] } });
    // a02: about old, phone fresh homepage -> 1 item (about)
    seed("a02", {
      about: "Tekst a02 om garden.", phone: "+47 400 00 002",
      prov: { about: [rec("Tekst a02 om garden.", "homepage", OLD)], phone: [rec("+47 400 00 002", "homepage", FRESH)] },
    });
    // a03: about fresh, phone Places-only -> 1 item (phone), owner-claimed
    seed("a03", {
      about: "Tekst a03 om garden.", phone: "+47 400 00 003", claimed: "2026-10-01T00:00:00Z",
      prov: { about: [rec("Tekst a03 om garden.", "homepage", FRESH)], phone: [rec("+47 400 00 003", "google_places", FRESH)] },
    });
    // a04: all fresh -> 0 items
    seed("a04", {
      about: "Tekst a04 om garden.", phone: "+47 400 00 004",
      prov: { about: [rec("Tekst a04 om garden.", "homepage", FRESH)], phone: [rec("+47 400 00 004", "homepage", FRESH)] },
    });
    // a05: about undated, no homepage at all -> unverifiable without a fetch
    seed("a05", { about: "Tekst a05 om garden.", website: null, prov: { about: [rec("Tekst a05 om garden.", "homepage", null)] } });
    insertAgent.run("a05x", "x", "", "producer", "key-a05x", null, "rfb", null); // no knowledge row -> ignored
    db.prepare(`UPDATE agents SET url = '' WHERE id = 'a05'`).run();
    // excluded populations
    seed("d01", { about: "Dental tekst.", vertical: "dental" });
    seed("e01", { about: "Opplevelse tekst.", vertical: "experiences" });
    seed("u01", { about: "Paraply tekst.", umbrella: "market" });
    seed("c01", { about: "Kunde tekst.", role: "consumer" });

    const keys = (cs: Array<{ agent_id: string; field: string }>) => cs.map((x) => `${x.agent_id}:${x.field}`);
    const cands = mod.listStockCandidates(db);
    assertEq(keys(cands), ["a01:about", "a01:phone", "a02:about", "a03:phone", "a05:about"],
      "candidates: RFB producers only, fresh values excluded, owner-claimed included");
    assertEq(cands.map((x) => x.reason), ["no_source", "old_source", "old_source", "places_only", "undated_source"], "selection reasons");

    // Dry run stores nothing.
    const before = snapshotOtherTables(db);
    const dry = await mod.runStockFieldCheckBatch({ dryRun: true, limit: 3, db });
    assertEq(keys(dry.selected), ["a01:about", "a01:phone", "a02:about"], "dry run lists the next batch");
    assertEq((db.prepare(`SELECT COUNT(*) AS n FROM rfb_stock_field_checks`).get() as any).n, 0, "dry run stores nothing");

    // Stubbed spot-check: outcome per agent/field; about asks the judge twice.
    const calls: string[] = [];
    const outcomes: Record<string, Partial<SpotCheckStoredFieldOutput["result"]> & { kind?: any }> = {
      "a01:about": { status: "mismatch", judge: "llm", kind: "no_source" },
      "a01:phone": { status: "match", matched_page_kind: "about_contact" },
      "a02:about": { status: "unverifiable" },
      "a03:phone": { status: "mismatch", kind: "third_party_source" },
    };
    const stubCheck = async (input: SpotCheckStoredFieldInput): Promise<SpotCheckStoredFieldOutput> => {
      const key = `${input.ownName.replace("Gard ", "")}:${input.fieldName}`;
      calls.push(key);
      if (input.fieldName === "about") {
        await input.judge!({ about: input.fieldValue ?? "", pages: [] });
        await input.judge!({ about: input.fieldValue ?? "", pages: [] });
      }
      const o = outcomes[key] ?? { status: "match" };
      return {
        result: {
          status: o.status as any, checked_url: "https://x.no/", urls_tried: [], reason: `stub ${key}`,
          matched_page_kind: (o.matched_page_kind ?? null) as any, judge: (o.judge ?? "deterministic") as any,
          unsupported_claims: [], judge_failure: null,
        } as any,
        mismatchKind: o.kind ?? null,
        sourceUrl: null,
      };
    };
    const okJudge = async () => ({ ok: true, supported: true, unsupportedClaims: [], bestPage: 0, reason: "stub" }) as any;

    // Cap: limit 2 -> exactly two items.
    const r1 = await mod.runStockFieldCheckBatch({ dryRun: false, limit: 2, db }, { check: stubCheck, judge: okJudge });
    assertEq(calls, ["a01:about", "a01:phone"], "run 1 checks exactly `limit` items in order");
    assertEq([r1.checked, r1.stopped_reason, r1.judge_calls, r1.remaining_before, r1.remaining_after], [2, "limit", 2, 5, 3],
      "run 1 report: checked, stopped by limit, judge calls, remaining");
    const rows1 = db.prepare(`SELECT agent_id, field_name, outcome, mismatch_kind, selection_reason FROM rfb_stock_field_checks ORDER BY agent_id, field_name`).all();
    assertEq(rows1, [
      { agent_id: "a01", field_name: "about", outcome: "mismatch", mismatch_kind: "no_source", selection_reason: "no_source" },
      { agent_id: "a01", field_name: "phone", outcome: "match", mismatch_kind: null, selection_reason: "old_source" },
    ], "outcomes stored per profile and field");

    // Judge cap: 3 calls -> the next about (needs 2) still fits once; a03:phone and a05 too.
    calls.length = 0;
    const r2 = await mod.runStockFieldCheckBatch({ dryRun: false, limit: 50, judgeCap: 1, db }, { check: stubCheck, judge: okJudge });
    assertEq(calls, ["a03:phone"], "judge cap: about items deferred, phone still checked; counted rows skipped (resume)");
    assertEq([r2.about_halted_reason, r2.about_deferred, r2.judge_calls], ["judge_cap", 2, 0], "judge cap report");
    // a05 (about) is deferred too, but has no homepage -> still an about item, deferred.
    assertEq(r2.remaining_after, 2, "two about items remain after the judge-capped run");

    // Judge outage: nothing stored for that item, about halted.
    calls.length = 0;
    const failingCheck = async (input: SpotCheckStoredFieldInput): Promise<SpotCheckStoredFieldOutput> => {
      calls.push(`${input.ownName.replace("Gard ", "")}:${input.fieldName}`);
      return {
        result: { status: "mismatch", checked_url: null, urls_tried: [], reason: "det", matched_page_kind: null, judge: "deterministic", unsupported_claims: [], judge_failure: "unavailable" } as any,
        mismatchKind: "no_source",
        sourceUrl: null,
      };
    };
    const r3 = await mod.runStockFieldCheckBatch({ dryRun: false, db }, { check: failingCheck, judge: okJudge });
    assertEq([calls, r3.about_halted_reason, r3.stored, r3.remaining_after],
      [["a02:about"], "judge_unavailable", { match: 0, mismatch: 0, unverifiable: 0 }, 2],
      "judge outage: nothing stored, about checks stop for the run");

    // Full run: the rest; a05 without homepage -> unverifiable without a check call.
    calls.length = 0;
    const r4 = await mod.runStockFieldCheckBatch({ dryRun: false, db }, { check: stubCheck, judge: okJudge });
    assertEq(calls, ["a02:about"], "only uncounted items checked; no check call for a profile without homepage");
    assertEq([r4.stored, r4.remaining_after, r4.stopped_reason], [{ match: 0, mismatch: 0, unverifiable: 2 }, 0, null], "final run stores the rest");
    const a05 = db.prepare(`SELECT outcome, reason FROM rfb_stock_field_checks WHERE agent_id = 'a05'`).get() as any;
    assertTrue(a05?.outcome === "unverifiable" && /no homepage_url/.test(a05.reason), "no homepage -> unverifiable with reason");

    // Nothing else changed: every other table identical, no audit/revision rows.
    const after = snapshotOtherTables(db);
    assertEq(Object.keys(after).filter((t) => after[t] !== before[t]), [], "no table other than rfb_stock_field_checks changed");
    assertEq((db.prepare(`SELECT COUNT(*) AS n FROM agent_knowledge_audit`).get() as any).n, 0, "no revision rows");

    // Nothing left -> a further run checks nothing.
    calls.length = 0;
    const r5 = await mod.runStockFieldCheckBatch({ dryRun: false, db }, { check: stubCheck, judge: okJudge });
    assertEq([calls.length, r5.checked], [0, 0], "resume: a fully counted stock checks nothing");

    // Changed value -> candidate again (and a row for a no-longer-candidate stays but is not current).
    db.prepare(`UPDATE agent_knowledge SET about = 'Ny tekst a01.' WHERE agent_id = 'a01'`).run();
    const again = mod.listStockCandidates(db).filter((x) => !x.counted);
    assertEq(keys(again), ["a01:about"], "a changed value is a candidate again");

    // ── GET endpoint ──────────────────────────────────────────────────────
    const { rfbStockFieldCheckRouter } = require("../routes/admin-rfb-stock-field-check") as typeof import("../routes/admin-rfb-stock-field-check");
    const noKey = await callRoute(rfbStockFieldCheckRouter, "GET", "/", {});
    assertEq(noKey.status, 403, "GET without admin key -> 403");
    const badKey = await callRoute(rfbStockFieldCheckRouter, "GET", "/", { "x-admin-key": "wrong" });
    assertEq(badKey.status, 403, "GET with wrong admin key -> 403");
    const g = await callRoute(rfbStockFieldCheckRouter, "GET", "/", { "x-admin-key": testKey });
    assertEq(g.status, 200, "GET with admin key -> 200");
    assertEq(g.body?.fields?.about, {
      candidates: 3, counted: 2, remaining: 1, remaining_by_reason: { no_source: 1 },
      outcomes: { match: 0, mismatch: { total: 1, by_kind: { no_source: 1 } }, unverifiable: 2 },
      rows_not_current: 1,
    }, "GET about: counts per outcome and kind, remaining");
    assertEq(g.body?.fields?.phone, {
      candidates: 2, counted: 2, remaining: 0, remaining_by_reason: {},
      outcomes: { match: 1, mismatch: { total: 1, by_kind: { third_party_source: 1 } }, unverifiable: 0 },
      rows_not_current: 0,
    }, "GET phone: counts per outcome and kind");
    const postNoKey = await callRoute(rfbStockFieldCheckRouter, "POST", "/run", {}, { apply: true });
    assertEq(postNoKey.status, 403, "POST /run without admin key -> 403");
    const postDry = await callRoute(rfbStockFieldCheckRouter, "POST", "/run", { "x-admin-key": testKey }, {});
    assertEq([postDry.status, postDry.body?.dry_run, keys(postDry.body?.selected ?? [])], [200, true, ["a01:about"]],
      "POST /run without apply is a dry run");

    // ── N3: tick off without the flag, 409 on a parallel apply, /last auth ──
    const prevFlag = process.env.RFB_ENRICHMENT_NIGHTLY_ENABLED;
    process.env.RFB_ENRICHMENT_NIGHTLY_ENABLED = "false";
    const rowsBeforeTick = (db.prepare(`SELECT COUNT(*) AS n FROM rfb_stock_field_checks`).get() as any).n;
    const tick = await mod.tickStockFieldCheck(new Date("2026-12-02T03:10:00Z"));
    assertEq([tick, (db.prepare(`SELECT COUNT(*) AS n FROM rfb_stock_field_checks`).get() as any).n], [null, rowsBeforeTick],
      "tick does nothing while RFB_ENRICHMENT_NIGHTLY_ENABLED is off");
    if (prevFlag === undefined) delete process.env.RFB_ENRICHMENT_NIGHTLY_ENABLED;
    else process.env.RFB_ENRICHMENT_NIGHTLY_ENABLED = prevFlag;
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => { release = r; });
    const blockingCheck = async (input: SpotCheckStoredFieldInput): Promise<SpotCheckStoredFieldOutput> => {
      await gate;
      return stubCheck(input);
    };
    const inFlight = mod.runStockFieldCheckBatch({ dryRun: false, db }, { check: blockingCheck, judge: okJudge });
    assertEq(mod.isStockFieldCheckRunning(), true, "a batch is running");
    const parallel = await callRoute(rfbStockFieldCheckRouter, "POST", "/run", { "x-admin-key": testKey }, { apply: true });
    assertEq(parallel.status, 409, "POST /run apply while a batch runs -> 409");
    release();
    await inFlight;
    const lastNoKey = await callRoute(rfbStockFieldCheckRouter, "GET", "/last", {});
    assertEq(lastNoKey.status, 403, "GET /last without admin key -> 403");

    // ── B1: per-item judge failure vs. outage streak ──────────────────────
    const mkDb = (ids: string[]): Database.Database => {
      const d = new Database(":memory:");
      initMod.__initSchemaForTesting(d as any);
      for (const id of ids) {
        d.prepare(
          `INSERT INTO agents (id, name, description, provider, contact_email, url, role, api_key, vertical_id)
           VALUES (?, ?, 'x', 'test', 'x@example.com', ?, 'producer', ?, 'rfb')`,
        ).run(id, `Gard ${id}`, `https://${id}.no`, `k-${id}`);
        d.prepare(
          `INSERT INTO agent_knowledge (agent_id, website, about, verification_status, curated_fields, field_provenance)
           VALUES (?, ?, ?, 'verified', '{}', '{}')`,
        ).run(id, `https://${id}.no`, `Tekst ${id} om garden.`);
      }
      return d;
    };
    const judgeFailCheck = (failing: Set<string>, failure: "error" | "timeout") =>
      async (input: SpotCheckStoredFieldInput): Promise<SpotCheckStoredFieldOutput> => {
        const id = input.ownName.replace("Gard ", "");
        calls.push(id);
        const fails = failing.has(id);
        return {
          result: {
            status: fails ? "mismatch" : "match", checked_url: null, urls_tried: [],
            reason: fails ? "LLM judge unavailable (error: uventet/tvetydig dommersvar)" : "ok",
            matched_page_kind: null, judge: fails ? "deterministic" : "llm", unsupported_claims: [],
            judge_failure: fails ? failure : null,
          } as any,
          mismatchKind: fails ? "no_source" : null,
          sourceUrl: null,
        };
      };
    const db3 = mkDb(["b01", "b02", "b03", "b04", "b05"]);
    calls.length = 0;
    const p1 = await mod.runStockFieldCheckBatch({ dryRun: false, db: db3 }, { check: judgeFailCheck(new Set(["b02", "b05"]), "error"), judge: okJudge });
    const rows3 = db3.prepare(`SELECT agent_id, outcome, reason FROM rfb_stock_field_checks ORDER BY agent_id`).all() as any[];
    assertEq(rows3.map((r) => `${r.agent_id}:${r.outcome}`), ["b01:match", "b02:unverifiable", "b03:match", "b04:match", "b05:unverifiable"],
      "per-item judge failure stored as unverifiable; later items counted in the same run (incl. a failure at the end)");
    assertTrue(/uventet\/tvetydig dommersvar/.test(rows3[1]?.reason ?? ""), "unverifiable row carries the judge reason");
    assertEq([p1.about_halted_reason, p1.about_judge_item_failures, p1.checked, p1.remaining_after], [null, 2, 5, 0],
      "per-item failures do not halt the run");
    calls.length = 0;
    const p2 = await mod.runStockFieldCheckBatch({ dryRun: false, db: db3 }, { check: judgeFailCheck(new Set(["b02", "b05"]), "error"), judge: okJudge });
    assertEq([calls.length, p2.checked], [0, 0], "next run does not stall on the failed item (it is counted)");
    db3.close();

    const db4 = mkDb(["c01", "c02", "c03", "c04", "c05"]);
    calls.length = 0;
    const s1 = await mod.runStockFieldCheckBatch({ dryRun: false, db: db4 }, { check: judgeFailCheck(new Set(["c01", "c02", "c03", "c04", "c05"]), "timeout"), judge: okJudge });
    assertEq([calls, s1.about_halted_reason, s1.stored, s1.about_deferred, s1.remaining_after],
      [["c01", "c02", "c03"], "judge_failure_streak", { match: 0, mismatch: 0, unverifiable: 0 }, 5, 5],
      `${mod.JUDGE_FAILURE_STREAK_HALT} judge failures in a row = outage: nothing stored, about checks stop`);
    db4.close();

    // ── B2: only a real judge answer releases held failures / breaks the streak
    // plan per item: "llm" = real judge answer (match), "det" = deterministic
    // match, "detu" = deterministic unverifiable (judge never asked),
    // "fail" = judge timeout on this item.
    type Step = "llm" | "det" | "detu" | "fail";
    const scriptedCheck = (plan: Record<string, Step>) =>
      async (input: SpotCheckStoredFieldInput): Promise<SpotCheckStoredFieldOutput> => {
        const id = input.ownName.replace("Gard ", "");
        calls.push(id);
        const step = plan[id] ?? "llm";
        const fails = step === "fail";
        return {
          result: {
            status: fails ? "mismatch" : step === "detu" ? "unverifiable" : "match", checked_url: null, urls_tried: [],
            reason: fails ? "LLM judge unavailable (timeout: judge timed out)" : `stub ${step}`,
            matched_page_kind: null, judge: step === "llm" ? "llm" : "deterministic", unsupported_claims: [],
            judge_failure: fails ? "timeout" : null,
          } as any,
          mismatchKind: fails ? "no_source" : null,
          sourceUrl: null,
        };
      };
    const storedRows = (d: Database.Database) =>
      (d.prepare(`SELECT agent_id, outcome, reason FROM rfb_stock_field_checks ORDER BY agent_id`).all() as any[]);

    // Outage with deterministic hits interspersed: the about count halts and
    // no outage item is stored as unverifiable.
    const gIds = ["g01", "g02", "g03", "g04", "g05", "g06", "g07", "g08"];
    const db5 = mkDb(gIds);
    calls.length = 0;
    const o1 = await mod.runStockFieldCheckBatch({ dryRun: false, db: db5 }, {
      check: scriptedCheck({ g01: "det", g02: "fail", g03: "detu", g04: "fail", g05: "det", g06: "fail", g07: "detu", g08: "fail" }),
      judge: okJudge,
    });
    const rows5 = storedRows(db5);
    assertEq([o1.about_halted_reason, o1.stored, o1.about_judge_item_failures, o1.about_deferred],
      ["judge_failure_streak", { match: 2, mismatch: 0, unverifiable: 1 }, 0, 5],
      "B2: deterministic hits do not break the failure streak; the about count halts on the outage");
    assertEq(rows5.map((r) => `${r.agent_id}:${r.outcome}`), ["g01:match", "g03:unverifiable", "g05:match"],
      "B2: deterministic results still stored; no outage item (g02/g04/g06/g08) stored");
    assertTrue(rows5.every((r) => !/judge failed on this item/.test(r.reason ?? "")),
      "B2: no outage item stored as a per-item judge failure");
    assertEq(o1.remaining_after, 5, "B2: outage items stay in the stock for a later run");
    db5.close();

    // N3: a held failure followed by a real judge answer is stored as
    // unverifiable and the streak restarts (no halt across two answers).
    const db6 = mkDb(["f01", "f02", "f03", "f04", "f05", "f06"]);
    calls.length = 0;
    const n3 = await mod.runStockFieldCheckBatch({ dryRun: false, db: db6 }, {
      check: scriptedCheck({ f01: "fail", f02: "fail", f03: "llm", f04: "fail", f05: "fail", f06: "llm" }),
      judge: okJudge,
    });
    assertEq(storedRows(db6).map((r) => `${r.agent_id}:${r.outcome}`),
      ["f01:unverifiable", "f02:unverifiable", "f03:match", "f04:unverifiable", "f05:unverifiable", "f06:match"],
      "N3: a real judge answer releases the held failures as unverifiable");
    assertEq([n3.about_halted_reason, n3.about_judge_item_failures, n3.checked, n3.remaining_after], [null, 4, 6, 0],
      "N3: a real judge answer resets the failure streak");
    db6.close();

    // N2: held failures at the end of a run with no real judge answer in the
    // run are not stored (retried next night).
    const db7 = mkDb(["h01", "h02", "h03"]);
    calls.length = 0;
    const n2 = await mod.runStockFieldCheckBatch({ dryRun: false, db: db7 }, {
      check: scriptedCheck({ h01: "det", h02: "fail", h03: "det" }),
      judge: okJudge,
    });
    assertEq(storedRows(db7).map((r) => `${r.agent_id}:${r.outcome}`), ["h01:match", "h03:match"],
      "N2: without a judge answer in the run, the held failure is not stored");
    assertEq([n2.about_halted_reason, n2.about_judge_item_failures, n2.about_deferred, n2.checked, n2.remaining_after],
      [null, 0, 1, 2, 1], "N2: the held failure is deferred and stays in the stock");
    db7.close();

    // N4: held failures count toward the per-run item cap.
    const db8 = mkDb(["k01", "k02", "k03", "k04"]);
    calls.length = 0;
    const n4 = await mod.runStockFieldCheckBatch({ dryRun: false, limit: 3, db: db8 }, {
      check: scriptedCheck({ k01: "llm", k02: "fail", k03: "fail", k04: "llm" }),
      judge: okJudge,
    });
    assertEq([calls, n4.stopped_reason, n4.checked, n4.stored, n4.remaining_after],
      [["k01", "k02", "k03"], "limit", 3, { match: 1, mismatch: 0, unverifiable: 2 }, 1],
      "N4: held failures count toward the item cap (k04 not checked); flushed since the judge answered this run");
    db8.close();

    // ── one pass through the real spot-check (fetch stubbed, no judge) ─────
    const db2 = new Database(":memory:");
    initMod.__setDbForTesting(db2 as any);
    initMod.__initSchemaForTesting(db2 as any);
    db2.prepare(
      `INSERT INTO agents (id, name, description, provider, contact_email, url, role, api_key, vertical_id)
       VALUES ('r01', 'Ekte Gard', 'x', 'test', 'x@example.com', 'https://ektegard.no', 'producer', 'k-r01', 'rfb')`,
    ).run();
    db2.prepare(
      `INSERT INTO agent_knowledge (agent_id, website, phone, verification_status, curated_fields, field_provenance)
       VALUES ('r01', 'https://ektegard.no', '+47 913 45 678', 'verified', '{}', ?)`,
    ).run(JSON.stringify({ phone: [rec("+47 913 45 678", "google_places", FRESH, null)] }));
    const filler = "<p>" + "Velkommen innom gardsbutikken vår når det passer deg, vi har ope i helgane. ".repeat(12) + "</p>";
    (globalThis as any).fetch = (async (url: string | URL | Request) => {
      const u = String(url).replace("://www.", "://");
      if (u === "https://ektegard.no" || u === "https://ektegard.no/") {
        return htmlResponse(200, `<html><body><h1>Ekte Gard</h1><p>Ring oss på 913 45 678.</p>${filler}</body></html>`);
      }
      return htmlResponse(404, "<html><body>Not found</body></html>");
    }) as unknown as typeof fetch;
    const before2 = snapshotOtherTables(db2);
    const real = await mod.runStockFieldCheckBatch({ dryRun: false, db: db2 });
    const realRow = db2.prepare(`SELECT agent_id, field_name, selection_reason, outcome FROM rfb_stock_field_checks`).all();
    assertEq([real.checked, realRow], [1, [{ agent_id: "r01", field_name: "phone", selection_reason: "places_only", outcome: "match" }]],
      "real spot-check path: Places-only phone on the homepage -> match stored");
    const after2 = snapshotOtherTables(db2);
    assertEq(Object.keys(after2).filter((t) => after2[t] !== before2[t]), [], "real path: no other table changed");
    db2.close();
  } catch (err: any) {
    failed++;
    failures.push(`unexpected error: ${String(err?.stack || err?.message || err)}`);
  } finally {
    (globalThis as any).fetch = prevFetch;
    if (prevAdminKey === undefined) delete process.env.ADMIN_KEY;
    else process.env.ADMIN_KEY = prevAdminKey;
    initMod.__setDbForTesting(prevDb as any);
    db.close();
  }
  return { passed, failed, failures };
}

if (require.main === module) {
  runRfbStockFieldCheckTests({ log: true }).then((s) => {
    console.log(`\n${s.passed} passed, ${s.failed} failed`);
    for (const f of s.failures) console.log(f);
    process.exit(s.failed ? 1 : 0);
  });
}
