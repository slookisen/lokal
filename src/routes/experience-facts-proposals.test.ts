/**
 * experience-facts-proposals.test.ts — A2A dev-request 2026-10-16-
 * opplevagent-katalogfakta-alder-og-title-no, slice S3a: the LLM-free,
 * dry-run-by-default catalogue facts write path.
 *
 *   A. GET /admin/experience-facts-candidates — only PUBLISHED, IN-SCOPE
 *      rows with an empty, unlocked fact field and a verified website; the
 *      page text the server will check against; nothing written.
 *   B. applyExperienceFactsProposals() through POST /admin/experience-facts-
 *      write — dry-run default, every per-item gate (field registry, scope,
 *      publish gate, locks, fill-only, excerpt + number checks, group
 *      ordering, languages, title_no, host match, SSRF guard, the server's
 *      own fetch), the write-pause 423, a real fill-only write with
 *      provenance, and ZERO calls to api.anthropic.com throughout.
 *
 *   D. `meeting_point` (dev-request 2026-12-26-opplevagent-gaa-ut-andre-
 *      opplevelser, U5): refused while its switch is off; on, only a whole
 *      address in the row's own kommune that the page gives to guests.
 *
 * Conventions as in gardssalg-visit-proposals-job.test.ts (in-memory DBs,
 * router.handle(), globalThis.fetch stubbed and restored in finally).
 */
export interface TestSummary { passed: number; failed: number; failures: string[]; }

export function runExperienceFactsProposalsTests(opts: { log?: boolean } = {}): Promise<TestSummary> {
  const log = opts.log ?? false;
  let passed = 0; let failed = 0; const failures: string[] = [];
  function assertEq(actual: unknown, expected: unknown, label: string): void {
    if (JSON.stringify(actual) === JSON.stringify(expected)) { passed++; if (log) console.log(`  ok ${label}`); }
    else { failed++; const msg = `✗ ${label}\n    expected: ${JSON.stringify(expected)}\n    actual:   ${JSON.stringify(actual)}`; failures.push(msg); if (log) console.log("  " + msg); }
  }
  function assertTrue(cond: boolean, label: string): void {
    if (cond) { passed++; if (log) console.log(`  ok ${label}`); }
    else { failed++; failures.push(`✗ ${label}`); if (log) console.log(`  ✗ ${label}`); }
  }

  return (async () => {
    const prevExperiencesDbPath = process.env.EXPERIENCES_DB_PATH;
    const prevAdminKey = process.env.ADMIN_KEY;
    const prevAnthropicKey = process.env.ANTHROPIC_API_KEY;
    const prevFetch = globalThis.fetch;
    const prevMeetingPoint = process.env.EXPERIENCE_FACTS_MEETING_POINT_ENABLED;
    delete process.env.EXPERIENCE_FACTS_MEETING_POINT_ENABLED;
    process.env.EXPERIENCES_DB_PATH = ":memory:";
    process.env.ADMIN_KEY = process.env.ADMIN_KEY || "experience-facts-proposals-test-key";
    process.env.ANTHROPIC_API_KEY = "test-anthropic-key-experience-facts";
    const testKey = process.env.ADMIN_KEY;

    const cachePaths = [
      require.resolve("../database/db-factory"),
      require.resolve("../services/experience-store"),
      require.resolve("./opplevelser"),
    ];
    for (const p of cachePaths) delete require.cache[p];
    let restoreMainDb: (() => void) | null = null;

    try {
      const dbFactory = require("../database/db-factory") as typeof import("../database/db-factory");
      dbFactory.__resetDbFactoryForTesting();
      const expDb = dbFactory.getDb("experiences") as any;
      require("../services/experience-store");
      const init = require("../database/init") as typeof import("../database/init");
      restoreMainDb = init.__pinInMemoryDbForTesting();
      const pauseSvc = require("../services/enrichment-write-pause") as typeof import("../services/enrichment-write-pause");
      const route = require("./opplevelser") as typeof import("./opplevelser");
      const router = route.default as any;

      const call = (method: "GET" | "POST", url: string, body?: any): Promise<{ status: number; body: any }> =>
        new Promise((resolve) => {
          const q: Record<string, string> = {};
          const qi = url.indexOf("?");
          if (qi >= 0) for (const [k, v] of new URLSearchParams(url.slice(qi + 1))) q[k] = v;
          const req: any = { method, url, originalUrl: url, path: url.split("?")[0], query: q, headers: { "x-admin-key": testKey }, body: body ?? {}, get() { return undefined; } };
          const res: any = { statusCode: 200, status(c: number) { this.statusCode = c; return this; }, json(p: any) { resolve({ status: this.statusCode, body: p }); return this; } };
          router.handle(req, res, (err?: any) => { if (err) resolve({ status: 500, body: { error: String(err) } }); });
        });

      // ── Seed ─────────────────────────────────────────────────────────
      const fp = (verified: boolean) => JSON.stringify({
        hjemmeside_verification: { verified, classification: verified ? "verified" : "unverified", checked_at: "2026-01-01T00:00:00.000Z" },
      });
      const insertProvider = expDb.prepare(
        `INSERT INTO experience_providers
           (id, navn, vertical, hjemmeside, content_source, field_provenance, producer_type, brreg_active,
            created_at, enrichment_state, verification_status, source, confidence)
         VALUES (@id, @navn, 'experiences', @hjemmeside, @content_source, @fp, @producer_type, 1,
            '2026-01-01 00:00:00', 'raw', 'verified', 'test-fixture', 'high')`,
      );
      const provider = (id: string, over: Record<string, unknown> = {}) => insertProvider.run({
        id, navn: `Navn ${id}`, hjemmeside: `https://${id}.example.no`, content_source: null, fp: fp(true), producer_type: "bryggeri", ...over,
      });
      provider("fa");                                         // gårdssalg cohort, verified site
      provider("fb", { producer_type: null });                // NOT in the cohort
      provider("fu", { fp: fp(false) });                      // unverified website
      provider("fm", { content_source: "manual" });           // provider owner-managed
      provider("fl", { hjemmeside: "http://127.0.0.1" });     // SSRF target

      const insertExp = expDb.prepare(
        `INSERT INTO experiences
           (id, provider_id, title, slug, category, title_no, min_age, group_min, group_max, age_suitability, languages,
            content_source, content_field_evidence, source_page_url, verification_status, confidence, canonical_id, created_at, updated_at)
         VALUES (@id, @provider_id, @title, @id, @category, @title_no, @min_age, @group_min, @group_max, @age_suitability, @languages,
            @content_source, @cfe, @source_page_url, @verification_status, 'high', NULL, '2026-01-01 00:00:00', '2026-01-01 00:00:00')`,
      );
      const exp = (id: string, over: Record<string, unknown> = {}) => insertExp.run({
        id, provider_id: "fa", title: "Ølsmaking på garden", category: "natur_friluft", title_no: null, min_age: null,
        group_min: null, group_max: null, age_suitability: null, languages: null, content_source: null,
        cfe: JSON.stringify({ description: "https://fa.example.no/" }), source_page_url: null, verification_status: "verified", ...over,
      });
      exp("e-ok", { source_page_url: "https://fa.example.no/smaking" });
      exp("e-matdrikke", { provider_id: "fb", category: "mat_drikke" }); // in scope via category
      exp("e-out", { provider_id: "fb", category: "kultur_historie" });  // out of scope
      exp("e-unpub", { verification_status: "needs_review" });           // not published
      exp("e-locked", { content_source: "manual" });
      exp("e-claim", { content_source: "claim" });
      exp("e-provlock", { provider_id: "fm" });
      exp("e-unv", { provider_id: "fu" });
      exp("e-local", { provider_id: "fl" });
      exp("e-partial", { group_max: 10 });
      exp("e-full", { title_no: "Eksisterende tittel", min_age: 12, group_min: 2, group_max: 10, age_suitability: "all", languages: JSON.stringify(["no"]) });

      const PAGE = `<html><head><title>Smaking</title></head><body><h1>Ølsmaking på gården</h1>
        <p>Passer for voksne fra 18 år.</p><p>Grupper fra 4 til 20 personer.</p>
        <p>Omvisningen foregår på norsk og engelsk.</p><p>Vi tar imot hele familien.</p></body></html>`;
      let anthropicCalls = 0;
      const fetched: string[] = [];
      globalThis.fetch = (async (url: string | URL | Request) => {
        const u = String(url);
        fetched.push(u);
        if (u.includes("api.anthropic.com")) { anthropicCalls++; return { ok: true, status: 200, json: async () => ({ content: [{ type: "text", text: "x" }] }) } as unknown as Response; }
        const host = new URL(u).hostname;
        if (host.endsWith(".example.no") && host !== "other.example.no") {
          return { ok: true, status: 200, text: async () => PAGE, arrayBuffer: async () => new TextEncoder().encode(PAGE).buffer, headers: { get: () => null } } as unknown as Response;
        }
        return { ok: false, status: 404, text: async () => "", headers: { get: () => null } } as unknown as Response;
      }) as typeof fetch;

      const row = (id: string): any => expDb.prepare(
        "SELECT title_no, min_age, group_min, group_max, age_suitability, languages, content_field_evidence FROM experiences WHERE id = ?",
      ).get(id);
      const item = (id: string, field: string, value: unknown, excerpt: unknown, over: Record<string, unknown> = {}) =>
        ({ id, field, value, excerpt, source_url: "https://fa.example.no/smaking", ...over });
      const write = (items: unknown[], dryRun?: boolean) =>
        call("POST", "/admin/experience-facts-write", dryRun === undefined ? { items } : { dry_run: dryRun, items });
      const resultOf = (r: { body: any }, id: string, field: string) =>
        (r.body.results ?? []).find((x: any) => x.id === id && x.field === field);
      const reasonOf = (r: { body: any }, id: string, field: string) => {
        const x = resultOf(r, id, field);
        return x ? (x.result === "rejected" ? `rejected:${x.reason}` : x.result) : "missing";
      };

      // ═══════════════ A. candidates GET ════════════════════════════════
      {
        const before = JSON.stringify(expDb.prepare("SELECT * FROM experiences ORDER BY id").all());
        const r = await call("GET", "/admin/experience-facts-candidates?limit=25");
        assertEq(r.status, 200, "a1: candidates -> 200");
        const ids = (r.body.items ?? []).map((x: any) => x.id).sort();
        assertEq(ids, ["e-local", "e-matdrikke", "e-ok", "e-partial"], "a2: only published, in-scope, unlocked rows with a verified site and an empty field");
        assertTrue(!ids.includes("e-out"), "a3: out-of-scope row excluded");
        assertTrue(!ids.includes("e-unpub"), "a4: unpublished row excluded");
        const ok = (r.body.items ?? []).find((x: any) => x.id === "e-ok");
        assertEq(ok?.empty_fields, ["min_age", "group_min", "group_max", "age_suitability", "languages", "title_no"], "a5: all six empty fields listed");
        assertEq([ok?.title, ok?.title_no, ok?.source_url, ok?.provider_hjemmeside], ["Ølsmaking på garden", null, "https://fa.example.no/smaking", "https://fa.example.no"], "a6: title, title_no, source + provider website");
        assertTrue(ok?.fetch_ok === true && String(ok?.page_text).includes("voksne fra 18 år"), "a7: page text the server will check against");
        const partial = (r.body.items ?? []).find((x: any) => x.id === "e-partial");
        assertTrue(!partial?.empty_fields.includes("group_max") && partial?.current?.group_max === 10, "a8: stored group_max reported as current, not empty");
        const local = (r.body.items ?? []).find((x: any) => x.id === "e-local");
        assertEq([local?.fetch_ok, local?.fetch_reason], [false, "fetch_failed:ssrf_blocked"], "a9: SSRF-guarded fetch in the candidates GET");
        assertEq([typeof r.body.time_budget_ms, typeof r.body.per_row_timeout_ms, r.body.truncated], ["number", "number", false], "a10: time budget reported");
        const r2 = await call("GET", "/admin/experience-facts-candidates?limit=1");
        assertEq([r2.body.returned, r2.body.next_after_id], [1, "e-local"], "a11: limit + cursor");
        const r3 = await call("GET", "/admin/experience-facts-candidates?limit=10&after_id=e-matdrikke");
        assertEq((r3.body.items ?? []).map((x: any) => x.id), ["e-ok", "e-partial"], "a12: after_id pages through");
        assertEq(JSON.stringify(expDb.prepare("SELECT * FROM experiences ORDER BY id").all()), before, "a13: candidates GET writes nothing");
      }

      // ═══════════════ B. write endpoint ════════════════════════════════
      {
        // b1: dry run is the default.
        const d = await write([item("e-ok", "min_age", 18, "voksne fra 18 år")]);
        assertEq([d.status, d.body.dry_run, reasonOf(d, "e-ok", "min_age")], [200, true, "would_write"], "b1-1: no dry_run key -> dry run, would_write");
        assertEq(row("e-ok").min_age, null, "b1-2: dry run writes nothing");
        const d2 = await write([item("e-ok", "min_age", 18, "voksne fra 18 år")], true);
        assertEq(reasonOf(d2, "e-ok", "min_age"), "would_write", "b1-3: explicit dry_run:true -> would_write");
        const d3 = await call("POST", "/admin/experience-facts-write", { dry_run: "false", items: [item("e-ok", "min_age", 18, "voksne fra 18 år")] });
        assertEq([d3.body.dry_run, row("e-ok").min_age], [true, null], "b1-4: dry_run:\"false\" (string) is still a dry run");

        // b2: excerpt / number evidence.
        const e = await write([
          item("e-ok", "min_age", 18, undefined),
          item("e-ok", "group_min", 4, "Grupper fra 4 til 30 personer"),
          item("e-ok", "group_max", 20, "  "),
          item("e-matdrikke", "min_age", 16, "voksne fra 18 år", { source_url: "https://fb.example.no/" }),
          item("e-partial", "age_suitability", "adults", "Passer for voksne", { source_url: "https://fa.example.no/" }),
        ]);
        assertEq(reasonOf(e, "e-ok", "min_age"), "rejected:missing_excerpt", "b2-1: missing excerpt -> rejected");
        assertEq(reasonOf(e, "e-ok", "group_min"), "rejected:evidence_not_found", "b2-2: false excerpt (not on the page) -> rejected");
        assertEq(reasonOf(e, "e-ok", "group_max"), "rejected:missing_excerpt", "b2-3: blank excerpt -> rejected");
        assertEq(reasonOf(e, "e-matdrikke", "min_age"), "rejected:number_not_in_excerpt", "b2-4: number not in excerpt -> rejected");
        assertEq(reasonOf(e, "e-partial", "age_suitability"), "would_write", "b2-5: valid enum + verbatim excerpt -> would_write");

        // b3: locks, scope, publish gate, registry.
        const g = await write([
          item("e-locked", "min_age", 18, "voksne fra 18 år"),
          item("e-claim", "min_age", 18, "voksne fra 18 år"),
          item("e-provlock", "min_age", 18, "voksne fra 18 år", { source_url: "https://fm.example.no/" }),
          item("e-out", "min_age", 18, "voksne fra 18 år", { source_url: "https://fb.example.no/" }),
          item("e-unpub", "min_age", 18, "voksne fra 18 år"),
          item("e-ok", "description", "Fin tur", "voksne fra 18 år"),
          item("e-ok", "price_from", 100, "voksne fra 18 år"),
          item("e-nope", "min_age", 18, "voksne fra 18 år"),
        ], false);
        assertEq(reasonOf(g, "e-locked", "min_age"), "rejected:owner_locked", "b3-1: manual row skipped");
        assertEq(reasonOf(g, "e-claim", "min_age"), "rejected:owner_locked", "b3-2: claim row skipped");
        assertEq(reasonOf(g, "e-provlock", "min_age"), "rejected:field_owner_locked", "b3-3: provider owner lock on the field skipped");
        assertEq(reasonOf(g, "e-out", "min_age"), "rejected:out_of_scope", "b3-4: out-of-scope row -> rejected:out_of_scope");
        assertEq(reasonOf(g, "e-unpub", "min_age"), "rejected:not_published", "b3-5: unpublished row -> rejected:not_published");
        assertEq(reasonOf(g, "e-ok", "description"), "rejected:field_not_allowed", "b3-6: field not in FACT_VALIDATORS -> field_not_allowed");
        assertEq(reasonOf(g, "e-ok", "price_from"), "rejected:field_not_allowed", "b3-7: price_from not allowed either");
        assertEq(reasonOf(g, "e-nope", "min_age"), "rejected:not_found", "b3-8: unknown id -> not_found");
        assertEq([row("e-locked").min_age, row("e-out").min_age, row("e-unpub").min_age, row("e-provlock").min_age], [null, null, null, null], "b3-9: none of those rows written");
        assertEq(g.body.totals, { written: 0, would_write: 0, rejected: 8 }, "b3-10: totals");

        // b4: group checks.
        const gr = await write([
          item("e-ok", "group_min", 20, "Grupper fra 4 til 20 personer"),
          item("e-ok", "group_max", 4, "Grupper fra 4 til 20 personer"),
          item("e-partial", "group_min", 20, "Grupper fra 4 til 20 personer", { source_url: "https://fa.example.no/" }),
          item("e-matdrikke", "group_max", 25, "Grupper fra 4 til 20 personer", { source_url: "https://fb.example.no/" }),
          item("e-matdrikke", "group_min", 0, "Grupper fra 4 til 20 personer", { source_url: "https://fb.example.no/" }),
        ]);
        assertEq(reasonOf(gr, "e-ok", "group_min"), "rejected:group_min_gt_group_max", "b4-1: group_min > proposed group_max -> rejected");
        assertEq(reasonOf(gr, "e-ok", "group_max"), "rejected:group_min_gt_group_max", "b4-2: group_max < proposed group_min -> rejected");
        assertEq(reasonOf(gr, "e-partial", "group_min"), "rejected:group_min_gt_group_max", "b4-3: group_min > STORED group_max -> rejected");
        assertEq(reasonOf(gr, "e-matdrikke", "group_max"), "rejected:number_not_in_excerpt", "b4-4: group number not in excerpt -> rejected");
        assertEq(reasonOf(gr, "e-matdrikke", "group_min"), "rejected:invalid_value", "b4-5: group 0 is not a positive integer");

        // b5: languages + title_no + min_age range.
        const lt = await write([
          item("e-ok", "languages", ["no", "de"], "Omvisningen foregår på norsk og engelsk."),
          item("e-ok", "title_no", "Beer tasting at the farm", "Ølsmaking på gården"),
          item("e-matdrikke", "languages", ["xx"], "Omvisningen foregår på norsk og engelsk.", { source_url: "https://fb.example.no/" }),
          item("e-matdrikke", "title_no", "Ølsmaking på Hansens gården", "Ølsmaking på gården", { source_url: "https://fb.example.no/" }),
          item("e-partial", "title_no", "Kajakkpadling", "Ølsmaking på gården", { source_url: "https://fa.example.no/" }),
          item("e-partial", "min_age", 120, "Passer for voksne fra 18 år.", { source_url: "https://fa.example.no/" }),
        ]);
        assertEq(reasonOf(lt, "e-ok", "languages"), "rejected:language_not_in_excerpt", "b5-1: a language the excerpt never names -> rejected");
        assertEq(reasonOf(lt, "e-ok", "title_no"), "rejected:not_norwegian", "b5-2: English title_no -> rejected");
        assertEq(reasonOf(lt, "e-matdrikke", "languages"), "rejected:language_not_allowed", "b5-3: code outside the allow-list -> rejected");
        assertEq(reasonOf(lt, "e-matdrikke", "title_no"), "rejected:new_proper_noun", "b5-4: new proper noun -> rejected");
        assertTrue(String(reasonOf(lt, "e-partial", "title_no")).startsWith("rejected:title_not_similar:"), "b5-5: dissimilar title_no -> rejected");
        assertEq(reasonOf(lt, "e-partial", "min_age"), "rejected:invalid_value", "b5-6: min_age outside 0–99 -> rejected");

        // b6: source gates + SSRF.
        const fetchedBefore = fetched.length;
        const sg = await write([
          item("e-ok", "min_age", 18, "voksne fra 18 år", { source_url: "https://other.example.no/" }),
          item("e-unv", "min_age", 18, "voksne fra 18 år", { source_url: "https://fu.example.no/" }),
          item("e-local", "min_age", 18, "voksne fra 18 år", { source_url: "http://127.0.0.1/" }),
          item("e-partial", "min_age", 18, "voksne fra 18 år", { source_url: undefined }),
        ]);
        assertEq(reasonOf(sg, "e-ok", "min_age"), "rejected:source_host_mismatch", "b6-1: source on another host -> rejected");
        assertEq(reasonOf(sg, "e-unv", "min_age"), "rejected:unverified_website", "b6-2: unverified provider website -> rejected");
        assertEq(reasonOf(sg, "e-local", "min_age"), "rejected:fetch_failed:ssrf_blocked", "b6-3: SSRF guard blocks a private address");
        assertEq(reasonOf(sg, "e-partial", "min_age"), "rejected:missing_source_url", "b6-4: missing source_url -> rejected");
        assertTrue(!fetched.slice(fetchedBefore).some((u) => u.includes("127.0.0.1") || u.includes("other.example.no")), "b6-5: blocked / mismatched URLs never fetched");

        // b7: structural bounds -> 400.
        const s1 = await write([]);
        assertEq(s1.status, 400, "b7-1: empty items -> 400");
        const s2 = await write(Array.from({ length: 26 }, (_, i) => item(`e-x${i}`, "min_age", 18, "voksne fra 18 år")));
        assertEq(s2.status, 400, "b7-2: 26 items -> 400 (cap 25)");
        const s3 = await write([item("e-ok", "min_age", 18, "voksne fra 18 år"), item("e-ok", "min_age", 18, "voksne fra 18 år")]);
        assertEq(s3.status, 400, "b7-3: duplicate (id, field) -> 400");
        const s4 = await write(Array.from({ length: 11 }, (_, i) => item(`e-x${i}`, "min_age", 18, "voksne fra 18 år", { source_url: `https://fa.example.no/p${i}` })));
        assertEq(s4.status, 400, "b7-4: more than 10 distinct source URLs -> 400");
        const s5 = await write([{ id: "e-ok", value: 18 }]);
        assertEq(s5.status, 400, "b7-5: item without field -> 400");

        // b8: write-pause.
        pauseSvc.setEnrichmentWritePause(init.getDb() as any, { vertical: "experiences", enabled: true, reason: "facts test" }, "verifier");
        const p1 = await write([item("e-ok", "min_age", 18, "voksne fra 18 år")], false);
        assertEq(p1.status, 423, "b8-1: apply under write-pause -> 423");
        assertEq(row("e-ok").min_age, null, "b8-2: nothing written under the pause");
        const p2 = await write([item("e-ok", "min_age", 18, "voksne fra 18 år")]);
        assertEq([p2.status, reasonOf(p2, "e-ok", "min_age")], [200, "would_write"], "b8-3: dry run still answers under the pause (same as the visit lane)");
        pauseSvc.setEnrichmentWritePause(init.getDb() as any, { vertical: "experiences", enabled: false, cleared_by: "daniel" }, "verifier");

        // b9: a real write fills ONLY empty fields.
        const w = await write([
          item("e-ok", "min_age", 18, "voksne fra 18 år"),
          item("e-ok", "group_min", 4, "Grupper fra 4 til 20 personer"),
          item("e-ok", "group_max", 20, "Grupper fra 4 til 20 personer"),
          item("e-ok", "age_suitability", "adults", "Passer for voksne fra 18 år."),
          item("e-ok", "languages", ["no", "EN"], "Omvisningen foregår på norsk og engelsk."),
          item("e-ok", "title_no", "Ølsmaking på gården", "Ølsmaking på gården"),
          item("e-full", "min_age", 18, "voksne fra 18 år", { source_url: "https://fa.example.no/" }),
          item("e-full", "title_no", "Ølsmaking på gården", "Ølsmaking på gården", { source_url: "https://fa.example.no/" }),
          item("e-partial", "group_min", 4, "Grupper fra 4 til 20 personer", { source_url: "https://fa.example.no/" }),
          item("e-partial", "group_max", 20, "Grupper fra 4 til 20 personer", { source_url: "https://fa.example.no/" }),
        ], false);
        assertEq(w.status, 200, "b9-1: apply -> 200");
        assertEq(w.body.totals, { written: 7, would_write: 0, rejected: 3 }, "b9-2: totals");
        const ok = row("e-ok");
        assertEq([ok.min_age, ok.group_min, ok.group_max, ok.age_suitability, ok.languages, ok.title_no],
          [18, 4, 20, "adults", JSON.stringify(["no", "en"]), "Ølsmaking på gården"], "b9-3: all six empty fields written");
        const ev = JSON.parse(ok.content_field_evidence);
        assertEq([ev.min_age, ev.title_no, ev.description], ["https://fa.example.no/smaking", "https://fa.example.no/smaking", "https://fa.example.no/"], "b9-4: per-field provenance recorded, prior entries kept");
        assertEq([reasonOf(w, "e-full", "min_age"), reasonOf(w, "e-full", "title_no")], ["rejected:field_not_empty", "rejected:field_not_empty"], "b9-5: existing values -> field_not_empty");
        const full = row("e-full");
        assertEq([full.min_age, full.title_no, full.content_field_evidence], [12, "Eksisterende tittel", JSON.stringify({ description: "https://fa.example.no/" })], "b9-6: existing values left untouched");
        assertEq([reasonOf(w, "e-partial", "group_min"), reasonOf(w, "e-partial", "group_max"), row("e-partial").group_min, row("e-partial").group_max],
          ["written", "rejected:field_not_empty", 4, 10], "b9-7: partial row: empty group_min filled (≤ stored max), stored group_max kept");
        const again = await write([item("e-ok", "min_age", 18, "voksne fra 18 år")], false);
        assertEq(reasonOf(again, "e-ok", "min_age"), "rejected:field_not_empty", "b9-8: re-run never overwrites");

        // b10: no LLM anywhere.
        assertEq(anthropicCalls, 0, "b10: ZERO calls to api.anthropic.com across the candidates GET and every write");
        assertTrue(!fetched.some((u) => u.includes("anthropic")), "b10-2: no request to any anthropic host");
      }

      // ═══════════════ C. registry shape ════════════════════════════════
      assertEq(Object.keys(route.FACT_VALIDATORS).sort(), ["age_suitability", "group_max", "group_min", "languages", "meeting_point", "min_age", "title_no"], "c1: exactly the six fields, and meeting_point behind its own switch (part D)");
      assertEq(route.EXPERIENCE_FACTS_TITLE_NO_MIN_SIMILARITY, 0.6, "c2: title_no similarity threshold is a named constant");
      // c3/c4: languages — only "no" for Norwegian, and whole-word language names.
      {
        const lang = route.FACT_VALIDATORS.languages;
        const ctxOf = (excerpt: string) => ({ excerpt } as unknown as Parameters<typeof lang.validate>[1]);
        assertTrue(!Object.prototype.hasOwnProperty.call(route.EXPERIENCE_FACTS_LANGUAGE_NAMES, "nb"), "c3-1: nb is not an allowed code (catalogue uses no)");
        assertTrue(!Object.prototype.hasOwnProperty.call(route.EXPERIENCE_FACTS_LANGUAGE_NAMES, "nn"), "c3-2: nn is not an allowed code (catalogue uses no)");
        assertEq(lang.validate(["nb"], ctxOf("Omvisningen foregår på norsk")), { ok: false, reason: "language_not_allowed" }, "c3-3: [nb] rejected");
        assertEq(lang.validate(["no"], ctxOf("Omvisningen foregår på bokmål")), { ok: true, stored: JSON.stringify(["no"]) }, "c3-4: bokmål evidence stores no");
        assertEq(lang.validate(["de"], ctxOf("Gjester fra Tyskland er velkomne")), { ok: false, reason: "language_not_in_excerpt" }, "c4-1: Tyskland does not name German");
        assertEq(lang.validate(["no"], ctxOf("Gården ligger langs norskekysten")), { ok: false, reason: "language_not_in_excerpt" }, "c4-2: norskekysten does not name Norwegian");
        assertEq(lang.validate(["en"], ctxOf("En engelskmann startet bryggeriet")), { ok: false, reason: "language_not_in_excerpt" }, "c4-3: engelskmann does not name English");
        assertEq(lang.validate(["no", "en"], ctxOf("Guidede turer på norske og engelske.")), { ok: true, stored: JSON.stringify(["no", "en"]) }, "c4-4: inflected -e form still counts");
        assertEq(lang.validate(["de"], ctxOf("Vi snakker tysk.")), { ok: true, stored: JSON.stringify(["de"]) }, "c4-5: word before punctuation counts");
      }

      // ═══════════════ D. meeting_point (U5) ════════════════════════════
      {
        const F = "EXPERIENCE_FACTS_MEETING_POINT_ENABLED";
        const Q = "/admin/experience-facts-candidates?limit=25";
        const SITE = `<html><body><h1>Turen</h1><p>${"Lang tekst om turen. ".repeat(400)}</p>
          <footer><p>Oppmøte: Sjøgata 21, 8006 Bodø</p><p>Kontoradresse: Havnegata 7, 8006 Bodø</p>
          <p>Sjøgata 21, 8006 Bodø</p><p>Møt opp i Karl Johans gate 1, 0154 Oslo</p><p>Besøksadresse: Strandgata 5, 8006 Bodø</p>
          <h3>Møtested</h3><p>Se kart.</p><p>Tur AS, Kari Nordmann, Heimvegen 3, 8006 Bodø</p></footer></body></html>`;
        // One page each, where the excerpt alone says yes. The page decides.
        const H = "Havnegata 7, 8006 Bodø";
        const PAGES: Record<string, string> = {
          "ja-avsnitt": `<p>Oppmøte: ${H}</p>`, "ja-overskrift": `<h2>Oppmøte</h2><p>${H}</p>`, "ja-linje": `<p><strong>Oppmøte:</strong><br>Havnegata 7<br>8006 Bodø</p>`, "ja-tabell": `<table><tr><td>Møtested</td><td>${H}</td></tr></table>`,
          "ja-lenke": `<p>Oppmøte: <a href="https://kart.example">${H}</a></p><footer>Kontor: Sjøgata 1</footer>`,
          "nei-kart": `<h2>Oppmøte</h2><iframe src="https://kart.example"></iframe><footer>${H}</footer>`, "nei-tomt-kart": `<h2>Oppmøte</h2><div id="kart"></div>${H}`, "nei-meny": `<nav><ul><li><a href="#o">Oppmøte</a></li></ul></nav><div>${H}</div>`,
          "nei-menylenke": `<div><a href="#o">Oppmøte</a> ${H}</div>`, "nei-langt-unna": `<div><div><h2>Oppmøte</h2></div></div><div><p>${H}</p></div>`, "nei-ikke": `<p>Ikke oppmøte: ${H}</p>`, "nei-ikke-lenger": `<p>Vi har ikke lenger oppmøte i ${H}</p>`,
          // What stands between is not text: the title of the page, a picture, a map in any wrapping, a menu, something struck out.
          "nei-tittel": `<html><head><title>Bodø Tur - Oppmøte</title></head><body><div class="topp">${H}</div><p>Turen starter ved kaia.</p></body></html>`, "nei-bilde": `<div><h2>Oppmøte</h2><img src="kart.png"></div><div>${H}</div>`,
          ...Object.fromEntries(["<script src='map.js'></script>", "<svg><path d='M0 0'/></svg>", "<span id='map'></span>", "<google-map></google-map>", "<noscript>Kart</noscript>", "<div><p>&nbsp;</p></div>", "<picture></picture>", "<label>Post</label>", "<del>Kaia</del>", "<s>Kaia</s>", "<img alt=\"a > b\">", "<!--", "<img src='kart.png'>", "<input>"].map((x, i) => [`nei-mellom-${i}`, `<h2>Oppmøte</h2>${x}<p>${H}</p>`])),
          "nei-stroket": `<p><del>Oppmøte: ${H}</del></p>`, "nei-stroket-2": `<p><s>Før <span>var</span> oppmøte: ${H}</s></p>`, "nei-stort-i": `<p>İ İ İ</p><p><DEL>Oppmøte: ${H}</DEL></p>`, "ja-stort-i": `<p>İstanbul og İzmir</p><H2>Oppmøte</H2><p>${H}</p>`, "nei-tomt-kart-2": `<b>Oppmøte</b><div id="kart">&nbsp;</div>${H}`, "nei-i-bildetekst": `<img alt="x > Oppmøte: ${H}">`, "nei-linje-ikke": `<p>Vi har ikke<br>oppmøte i ${H}</p>`, "nei-linje-kontor": `<p>Oppmøte: ${H}<br>(kun kontor)</p>`, "nei-dato": `<p>Ikke lenger, fra 1. mai, oppmøte i ${H}</p>`,
          "nei-etterpaa": `<p>Oppmøte: ${H}. Gjelder ikke lenger.</p>`, "nei-moet-oss": `<h2>Møt oss</h2><p>Oppmøte ved kaia.</p><p>${H}</p>`,
          "ja-linje-etter": `<p>Oppmøte: ${H}<br>Kontoret er stengt i påsken.</p>`, "ja-ikon": `<p><i class="ikon"></i> <b>Oppmøte:</b> <i class="ikon"></i> <span class="adr">${H}</span></p>`, "ja-stil": `<h3>Oppmøte</h3><style>p{color:red}</style><!-- her --><p>${H}</p>`,
          "nei-kontor": `<p>Oppmøte: ${H} - kun kontor</p>`, "nei-flyttet": `<p>Oppmøte: ${H} gjelder ikke lenger.</p>`,
        };
        const visible = (require("../services/search-enrich") as typeof import("../services/search-enrich")).extractVisibleText;
        const stubbed = globalThis.fetch;
        globalThis.fetch = (async (url: string | URL | Request) => {
          if (String(url).startsWith("https://tur.example.no")) {
            const html = PAGES[new URL(String(url)).pathname.slice(1)] ?? SITE;
            return { ok: true, status: 200, text: async () => html, arrayBuffer: async () => new TextEncoder().encode(html).buffer, headers: { get: () => null } } as unknown as Response;
          }
          return stubbed(url as string);
        }) as typeof fetch;
        provider("tur", { producer_type: null, hjemmeside: "https://tur.example.no" });
        const tur = (id: string, over: Record<string, unknown> = {}, kommune: string | null = "Bodø", precision = "kommune") => {
          exp(id, { provider_id: "tur", category: "natur_friluft", ...over });
          expDb.prepare("UPDATE experiences SET kommune = ?, fylke = 'Nordland', geo_precision = ? WHERE id = ?").run(kommune, precision, id);
        };
        tur("t-ok"); tur("t-office"); tur("t-bare"); tur("t-oslo"); tur("t-unpub", { verification_status: "needs_review" });
        tur("t-manual", { content_source: "manual" }); tur("t-known", {}, "Bodø", "address"); tur("t-nokommune", {}, null); tur("t-home");
        // One without a position yet, and one whose provider has not said yes to showing the address.
        tur("t-new"); expDb.prepare("UPDATE experiences SET geo_precision = NULL WHERE id = 't-new'").run(); tur("t-visit");
        provider("privat", { producer_type: null, hjemmeside: "https://tur.example.no" });
        expDb.prepare("UPDATE experience_providers SET organisasjonsform = 'ENK', origin = 'self_registered' WHERE id = 'privat'").run();
        tur("t-privat", { provider_id: "privat" });
        const place = (id: string) => expDb.prepare("SELECT meeting_point, content_field_evidence FROM experiences WHERE id = ?").get(id) as any;
        const at = (id: string, value: unknown, excerpt: unknown) => ({ id, field: "meeting_point", value, excerpt, source_url: "https://tur.example.no/" });
        const good = at("t-ok", "Sjøgata 21, 8006 Bodø", "Oppmøte: Sjøgata 21, 8006 Bodø");

        // Off: as before.
        const off = await write([good], false);
        assertEq([reasonOf(off, "t-ok", "meeting_point"), place("t-ok").meeting_point], ["rejected:field_not_allowed", null], "d1: off, the field does not exist");
        const offList = await call("GET", Q);
        assertTrue(offList.body.rules.fields.length === 6 && !offList.body.rules.fields.includes("meeting_point"), "d2: off, the candidates name the six fields");
        const offOnly = await call("GET", `${Q}&field=meeting_point`);
        assertEq((offOnly.body.items ?? []).map((x: any) => x.id), (offList.body.items ?? []).map((x: any) => x.id), "d3: off, ?field= changes nothing");

        process.env[F] = "1";
        const list = await call("GET", `${Q}&field=meeting_point`);
        const tours = (list.body.items ?? []).filter((x: any) => x.id.startsWith("t-"));
        assertEq(tours.map((x: any) => x.id), ["t-bare", "t-home", "t-nokommune", "t-office", "t-ok", "t-oslo", "t-visit"], "d4: on, every published unlocked row that stands at its kommune, also outside the 2026-09-18 scope; never a private address");
        const one = tours.find((x: any) => x.id === "t-ok");
        assertEq([one?.empty_fields, one?.kommune, one?.page_text], [["meeting_point"], "Bodø", undefined], "d5: one field, the kommune, and no page text");
        assertTrue(Array.isArray(one?.address_hints) && one.address_hints.length === 5 && one.address_hints[0].includes("Oppmøte: Sjøgata 21, 8006 Bodø"), `d6: the addresses in the footer with the words around them, each once (${JSON.stringify(one?.address_hints)})`);
        const usual = await call("GET", Q);
        assertTrue(!(usual.body.items ?? []).some((x: any) => x.id.startsWith("t-")) && JSON.stringify([usual.body.items, usual.body.rules]) === JSON.stringify([offList.body.items, offList.body.rules]), "d7: on, the usual list is the same as with the switch off");
        assertEq(place("t-ok").meeting_point, null, "d8: the list writes nothing");

        const r = await write([
          good,
          at("t-office", "Havnegata 7, 8006 Bodø", "Kontoradresse: Havnegata 7, 8006 Bodø"),
          at("t-bare", "Sjøgata 21, 8006 Bodø", "Sjøgata 21, 8006 Bodø"),
          at("t-oslo", "Karl Johans gate 1, 0154 Oslo", "Møt opp i Karl Johans gate 1, 0154 Oslo"),
          at("t-unpub", "Sjøgata 21, 8006 Bodø", "Oppmøte: Sjøgata 21, 8006 Bodø"),
          at("t-manual", "Sjøgata 21, 8006 Bodø", "Oppmøte: Sjøgata 21, 8006 Bodø"),
          at("t-nokommune", "Sjøgata 21, 8006 Bodø", "Oppmøte: Sjøgata 21, 8006 Bodø"),
          { ...at("t-ok", 12, "Oppmøte: Sjøgata 21, 8006 Bodø"), field: "min_age" },
          at("t-home", "Heimvegen 3, 8006 Bodø", "Møtested Se kart. Tur AS, Kari Nordmann, Heimvegen 3, 8006 Bodø"),
          at("t-visit", "Strandgata 5, 8006 Bodø", "Besøksadresse: Strandgata 5, 8006 Bodø"),
          ...["t-privat", "t-known", "t-new"].map((id) => at(id, "Sjøgata 21, 8006 Bodø", "Oppmøte: Sjøgata 21, 8006 Bodø")),
        ], false);
        assertEq(["t-ok", "t-office", "t-bare", "t-home", "t-visit", "t-privat", "t-known", "t-new", "t-oslo", "t-unpub", "t-manual", "t-nokommune"].map((id) => reasonOf(r, id, "meeting_point")),
          ["written", "rejected:not_given_as_the_place_to_meet", "rejected:not_given_as_the_place_to_meet", "rejected:not_given_as_the_place_to_meet", "rejected:not_given_as_the_place_to_meet", "rejected:address_private", "rejected:position_already_exact", "rejected:position_not_set", "rejected:other_kommune", "rejected:not_published", "rejected:owner_locked", "rejected:other_kommune"],
          "d9: only the address guests are given, in the row's own kommune");
        assertEq(reasonOf(r, "t-ok", "min_age"), "rejected:out_of_scope", "d10: the other facts keep the scope rule");
        assertEq([place("t-ok").meeting_point, JSON.parse(place("t-ok").content_field_evidence).meeting_point], ["Sjøgata 21, 8006 Bodø", "https://tur.example.no/"], "d11: written with its source");
        assertEq(["t-office", "t-bare", "t-oslo", "t-home", "t-visit", "t-privat", "t-known", "t-new"].map((id) => place(id).meeting_point).filter(Boolean), [], "d12: the refused ones stay empty");
        const twice = await write([at("t-ok", "Sjøgata 21, 8006 Bodø", "Oppmøte: Sjøgata 21, 8006 Bodø")], false);
        assertEq(reasonOf(twice, "t-ok", "meeting_point"), "rejected:field_not_empty", "d13: never overwritten");
        const missing = await write([at("t-bare", "Sjøgata 22, 8006 Bodø", "Oppmøte: Sjøgata 22, 8006 Bodø")]);
        assertEq(reasonOf(missing, "t-bare", "meeting_point"), "rejected:evidence_not_found", "d14: an excerpt the page does not have is refused");

        for (const [side, html] of Object.entries(PAGES)) {
          // The best quote there is: from the word to the address, as the page has it.
          const text = visible(html), end = /Havnegata 7,? 8006 Bodø/.exec(text)!, from = Math.max(...["Møtested", "Oppmøte", "oppmøte", "Møt oss"].map((w) => text.lastIndexOf(w, end.index)));
          const r1 = await write([{ ...at("t-bare", H, text.slice(from, end.index + end[0].length)), source_url: `https://tur.example.no/${side}` }]);
          assertEq(reasonOf(r1, "t-bare", "meeting_point"), side.startsWith("ja") ? "would_write" : "rejected:not_given_as_the_place_to_meet", `d14b: the page decides, not the piece quoted from it: ${side}`);
        }

        const v = (value: unknown, excerpt: string, kommune: string | null = "Bodø", fylke: string | null = "Nordland") => {
          const x = route.FACT_VALIDATORS.meeting_point.validate(value, { excerpt, row: { kommune, fylke } } as any);
          return x.ok ? x.stored : x.reason;
        };
        assertEq(v("Sjøgata 21, 8006 Bodø", "Vi møtes i Sjøgata 21 8006 Bodø kl. 10"), "Sjøgata 21, 8006 Bodø", "d15: the comma may be missing on the page");
        assertEq(v("Sjøgata 21, 8006 Bodø", "Meeting point: Sjøgata 21, 8006 Bodø"), "Sjøgata 21, 8006 Bodø", "d16: English pages");
        for (const [bad, why] of [["ved brygga", "prose"], ["Sjøgata 21", "no postnummer"], ["Oppmøte: Sjøgata 21, 8006 Bodø", "a label in it"], ["c/o Kari Nordmann, Sjøgata 21, 8006 Bodø", "a person's name"],
          ["Postboks 21, 8006 Bodø", "a post box"], ["P.O. Box 7, 8006 Bodø", "one in English"], ["P O Box 7, 8006 Bodø", "and without points"], ["Pb. 7, 8006 Bodø", "and short"], ["Sjøgata 21, 8006 Bodø, ring 99 99 99 99", "more than an address"], [21, "a number"], ["Sjøgata 21, 8006", "no poststed"]] as Array<[unknown, string]>) {
          assertEq(v(bad, `Oppmøte: ${bad}`), typeof bad === "string" ? "not_a_street_address" : "invalid_value", `d17: refused: ${why}`);
        }
        for (const yes of ["Oppmøte kl. 10.00 i Havnegata 7, 8006 Bodø", "Møtestedet er Havnegata 7, 8006 Bodø", "Møt opp i Havnegata 7, 8006 Bodø.", "Vi møtes i Havnegata 7, 8006 Bodø. Kontoret er stengt.", "Meeting point is at Havnegata 7, 8006 Bodø", "OPPMØTE: HAVNEGATA 7, 8006 BODØ", "Kontor: Havnegata 7, 8006 Bodø. Oppmøte: Havnegata 7, 8006 Bodø"]) assertEq(v("Havnegata 7, 8006 Bodø", yes), "Havnegata 7, 8006 Bodø", `d18: «${yes}»`);
        for (const nei of ["Oppmøte ved kaia kl. 10. Kontor: Havnegata 7, 8006 Bodø", "Meeting point is at the pier. Our office: Havnegata 7, 8006 Bodø", "Oppmøte: Sjøgata 21, 8006 Bodø. Arrangør: Bodø Tur AS, Havnegata 7, 8006 Bodø",
          "Sesongen starter i mai. Bodø Tur AS, Havnegata 7, 8006 Bodø", "Book 24 h before departure. Bodø Tur AS, Havnegata 7, 8006 Bodø", "Oppmøte er IKKE på kontoret i Havnegata 7, 8006 Bodø", "Oppmøte er ikke i Havnegata 7, 8006 Bodø",
          "Møt opp ved kaia. Daglig leder Kari Nordmann, privat: Havnegata 7, 8006 Bodø", "Oppmøte: se kart. Leveringsadresse: Havnegata 7, 8006 Bodø", "Oppmøte se kart Post: Havnegata 7, 8006 Bodø", "Tidligere oppmøte: Havnegata 7, 8006 Bodø",
          "Besøksadresse: Havnegata 7, 8006 Bodø", "Finn oss: Havnegata 7, 8006 Bodø", "Møt oss: Havnegata 7, 8006 Bodø", "Visiting address: Havnegata 7, 8006 Bodø", "Oppmøte: Havnegata 7, 8006 Bodø (kun kontor)", "Please don't meet us at Havnegata 7, 8006 Bodø", "Det er ingen oppmøte i Havnegata 7, 8006 Bodø", "Oppmøte: Havnegata 7, 8006 Bodø er ikke lenger i bruk", "Finn oss på Facebook. Havnegata 7, 8006 Bodø", "Finn oss på Facebook, Havnegata 7, 8006 Bodø", "Havnegata 7, 8006 Bodø. Oppmøte ved kaia.",
          "Ikke oppmøte: Havnegata 7, 8006 Bodø"]) assertEq(v("Havnegata 7, 8006 Bodø", nei), "not_given_as_the_place_to_meet", `d19: not «${nei}»`);
        for (const [cut, page] of [["vnegata 7, 8006 Bodø", "Oppmøte: Havnegata 7, 8006 Bodø"], ["Havnegata 7, 8006 Bo", "Oppmøte: Havnegata 7, 8006 Bodø"], ["Havnegata 7, 8006 Bodø", "Oppmøte: Havnegata 7B, 8006 Bodø"]]) assertEq(v(cut, page), "address_not_in_excerpt", `d19b: «${cut}» is not all of «${page}»`);
        for (const [cut, page] of [["Olavs gate 5, 8006 Bodø", "Oppmøte: St. Olavs gate 5, 8006 Bodø"], ["Strandgate 5, 8006 Bodø", "Oppmøte: Nedre Strandgate 5, 8006 Bodø"], ["Dammen 5, 8006 Bodø", "Oppmøte: Ved Dammen 5, 8006 Bodø"]]) assertEq(v(cut, page), "not_given_as_the_place_to_meet", `d19c: «${cut}» is not all of «${page}»`);
        assertEq(v("Havnegata 7, 6070 Tjørvåg", "Oppmøte: Havnegata 7, 6070 Tjørvåg", "Herøy"), "other_kommune", "d19e: Herøy in Møre og Romsdal is not Herøy in Nordland");
        assertEq(v("Havnegata 7, 6070 Tjørvåg", "Oppmøte: Havnegata 7, 6070 Tjørvåg", "Herøy", "Møre og Romsdal"), "Havnegata 7, 6070 Tjørvåg", "d19f: and there it is right");
        assertEq([v("Havnegata 7, 8622 Mo", "Oppmøte: Havnegata 7, 8622 Mo i Rana", "Rana"), v("Havnegata 7, 8006 Bodø", "Oppmøte: Havnegata 7, 8006 Bodø", "Bodø", null)], ["other_poststed", "other_kommune"], "d19g: the whole poststed, and a row that has a fylke");
        assertEq(v("Sjøgata 21, 9999 Bodø", "Oppmøte: Sjøgata 21, 9999 Bodø"), "postnummer_unknown", "d20: an unknown postnummer is refused");
        assertEq(v("Sjøgata 21, 8006 Bodø", "Oppmøte: Sjøgata 21, 8006 Bodø", "Fauske"), "other_kommune", "d21: another kommune is refused");
        globalThis.fetch = stubbed;
        delete process.env[F];
      }
    } finally {
      if (prevMeetingPoint === undefined) delete process.env.EXPERIENCE_FACTS_MEETING_POINT_ENABLED; else process.env.EXPERIENCE_FACTS_MEETING_POINT_ENABLED = prevMeetingPoint;
      if (restoreMainDb) restoreMainDb();
      globalThis.fetch = prevFetch;
      if (prevAnthropicKey === undefined) delete process.env.ANTHROPIC_API_KEY; else process.env.ANTHROPIC_API_KEY = prevAnthropicKey;
      if (prevAdminKey === undefined) delete process.env.ADMIN_KEY; else process.env.ADMIN_KEY = prevAdminKey;
      if (prevExperiencesDbPath === undefined) delete process.env.EXPERIENCES_DB_PATH; else process.env.EXPERIENCES_DB_PATH = prevExperiencesDbPath;
      try { (require("../database/db-factory") as typeof import("../database/db-factory")).__resetDbFactoryForTesting(); } catch { /* best-effort */ }
      for (const p of cachePaths) delete require.cache[p];
    }
    return { passed, failed, failures };
  })();
}

if (require.main === module) {
  runExperienceFactsProposalsTests({ log: true }).then((s) => {
    console.log(`\n${s.passed} passed, ${s.failed} failed`);
    process.exit(s.failed === 0 ? 0 : 1);
  });
}
