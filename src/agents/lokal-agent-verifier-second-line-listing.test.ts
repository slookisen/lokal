/**
 * lokal-agent-verifier-second-line-listing.test.ts — dev-request
 * 2026-11-29-rfb-uten-egen-nettside-trinn-1-bondens-marked-og-hanen, slice 3
 * (verification): an RFB profile WITHOUT its own website, registered from its
 * own Bondens marked / Hanen listing, is judged on the listing's content.
 *
 * Sections:
 *   A. Pure helpers: listingRefForAgent (allowlist, own website ⇒ null),
 *      listingMainText (main content, umbrella header/nav/footer stripped),
 *      listingCategorySupport.
 *   B. categoriesLackWebsiteCorroboration: a listing categories record counts
 *      only for the profile's OWN listing and the CURRENT category list.
 *   C. runVerifierBatch: listing profile → the judge gets the listing content
 *      (labelled, fenced) and can verify; categories on the listing are
 *      recorded and then count; partial support records nothing.
 *   D. Listing fetch fails (404, soft 404) → judge not called, not verified;
 *      transient failure keeps an already second-line-verified row verified.
 *   E. AK6: a website profile goes the same path as before (no listing fetch,
 *      identical judge params); a non-allowlisted tag is never fetched.
 *   F. Re-run: pickPendingVerifyBatch / pickBatchBiased put un-judged listing
 *      rows first and past the sweep's parking; once judged, ordinary again.
 *
 * No real network or LLM: every fetch/judge is injected.
 * Wired into tests/test.ts via runSerial().
 * Standalone: npx tsx src/agents/lokal-agent-verifier-second-line-listing.test.ts
 */

import Database from "better-sqlite3";
import * as initMod from "../database/init";

export interface TestSummary {
  passed: number;
  failed: number;
  failures: string[];
}

const BM_URL = "https://bondensmarked.no/produsenter/testgard";
const HANEN_URL = "https://hanen.no/bedrift/testgard/";
const MATARENA_URL = "https://matarena.no/portfolio/testgard/";
const OSTELOYPA_URL = "https://www.osteloypa.no/produsenter/#testgard";

// Shape of a real Bondens marked producer page (2026-12-08): <main> holds the
// listing; header/nav/footer are the umbrella's.
const BM_HTML =
  "<html><head><title>Testgård | Bondens marked</title><script>var x=1;</script></head><body>" +
  "<header><nav>Markeder Produsenter Aktuelt Om oss Logg inn</nav></header>" +
  "<main><nav aria-label=\"Brødsmulesti\">Hjem Produsenter</nav><h1>Testgård</h1>" +
  "<p>Lillehammer, Innlandet</p><p>kari.testgard@gmail.com</p>" +
  "<p>Grønt (og salat), te og krydder · Ost og meieri</p>" +
  "<h2>Om oss</h2><p>På Testgård i Lillehammer lager vi ost og dyrker urter.</p></main>" +
  "<footer>Bondens marked Norge Kontakt oss post@bondensmarked.no +47 22 00 00 00</footer></body></html>";

// Hanen member page shape: no <main>; the umbrella contact block is in <footer>.
const HANEN_HTML =
  "<html><body><header>Min side Opplev Norge Aktuelt Bli medlem</header>" +
  "<div><h1>Testgård</h1><p>Telefon: +47 92 05 00 95 E-post: kari.testgard@gmail.com</p>" +
  "<p>Vi selger lammekjøtt og egg fra gården i Lillehammer.</p></div>" +
  "<footer>Kontakt HANEN Hollendergata 5, 0190 Oslo +47 22 05 46 40 - post@hanen.no</footer></body></html>";

// Bondens marked answers 200 with a generic page for an unknown slug.
const SOFT_404_HTML = "<html><body><main><h1>Produsenter</h1><p>Finn produsenter nær deg.</p></main></body></html>";

export function runLokalAgentVerifierSecondLineListingTests(opts: { log?: boolean } = {}): Promise<TestSummary> {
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

  return (async () => {
    const verifier = require("./lokal-agent-verifier") as typeof import("./lokal-agent-verifier");
    const ev = require("../services/rfb-listing-evidence") as typeof import("../services/rfb-listing-evidence");
    const { categoriesLackWebsiteCorroboration } =
      require("../services/cross-source-validator") as typeof import("../services/cross-source-validator");
    const { buildSecondLineJudgePrompt } =
      require("../services/second-line-profile-judge") as typeof import("../services/second-line-profile-judge");

    // ═══ Section A — pure helpers ═══════════════════════════════════════
    try {
      const tags = (u: string) => JSON.stringify(["source:bondensmarked", `listing_url:${u}`]);
      assertEq(ev.listingRefForAgent("", tags(BM_URL)), { kind: "bondensmarked", url: BM_URL }, "a-1: empty url + BM tag -> listing ref");
      assertEq(ev.listingRefForAgent(null, tags("https://www.hanen.no/bedrift/testgard")), { kind: "hanen", url: HANEN_URL }, "a-2: www/no trailing slash -> canonical Hanen url");
      assertEq(ev.listingRefForAgent("https://testgard.no", tags(BM_URL)), null, "a-3: own website -> null (AK6)");
      assertEq(ev.listingRefForAgent("", tags("https://evil.example/produsenter/testgard")), null, "a-4: non-allowlisted host -> null");
      assertEq(ev.listingRefForAgent("", tags("http://bondensmarked.no/produsenter/testgard")), null, "a-5: http -> null");
      assertEq(ev.listingRefForAgent("", tags("https://bondensmarked.no/produsenter/testgard?x=1")), null, "a-6: query -> null");
      assertEq(ev.listingRefForAgent("", "not json"), null, "a-7: unparseable tags -> null");
      assertEq(
        ev.listingRefForAgent("", JSON.stringify(["listing_url:https://evil.example/x", `listing_url:${BM_URL}`])),
        { kind: "bondensmarked", url: BM_URL },
        "a-8: first VALID listing tag wins, a bad one is skipped",
      );

      const bmText = ev.listingMainText(BM_HTML);
      assertTrue(bmText.includes("Grønt (og salat)") && bmText.includes("Testgård i Lillehammer"), "a-9: BM main content kept");
      assertTrue(!bmText.includes("post@bondensmarked.no") && !bmText.includes("Logg inn") && !bmText.includes("Brødsmulesti") && !bmText.includes("var x"), "a-10: BM header/nav/footer/script stripped");
      const hText = ev.listingMainText(HANEN_HTML);
      assertTrue(hText.includes("+47 92 05 00 95") && hText.includes("lammekjøtt"), "a-11: Hanen producer block kept");
      assertTrue(!hText.includes("22 05 46 40") && !hText.includes("post@hanen.no") && !hText.includes("Bli medlem"), "a-12: Hanen umbrella header/footer (phone +47 22 05 46 40) stripped");

      assertEq(
        ev.listingCategorySupport(["dairy", "herbs", "vegetables", "meat", "nonsense"], bmText),
        { supported: ["dairy", "herbs", "vegetables"], unsupported: ["meat", "nonsense"] },
        "a-13: categories split by the platform's category vocabulary on the listing text",
      );
      assertEq(ev.listingCategorySupport(["meat"], "Vi har and og gås."), { supported: [], unsupported: ["meat"] }, "a-14: ambiguous keyword «and» does not count");
      assertEq(ev.listingCategorySupport(["dairy"], "osteproduksjon"), { supported: [], unsupported: ["dairy"] }, "a-15: whole words only");
    } catch (err: any) {
      failed++;
      failures.push("section A: unexpected error: " + String(err?.stack || err));
    }

    // ═══ Section B — categoriesLackWebsiteCorroboration ══════════════════
    try {
      const listingSource = { listing_source: [{ value: BM_URL, source_type: "bondensmarked_listing", source_url: BM_URL, fetched_at: "2026-12-08T00:00:00Z" }] };
      const catRec = (value: string, url = BM_URL, type = "bondensmarked_listing") => ({ categories: [{ value, source_type: type, source_url: url, fetched_at: "2026-12-08T00:00:00Z" }] });
      const cats = JSON.stringify(["dairy", "herbs"]);
      assertEq(categoriesLackWebsiteCorroboration(cats, JSON.stringify(listingSource)), true, "b-1: listing profile without a categories record -> lacks");
      assertEq(categoriesLackWebsiteCorroboration(cats, JSON.stringify({ ...listingSource, ...catRec(JSON.stringify(["herbs", "Dairy"])) })), false, "b-2: own listing record, same list (order/case) -> corroborated");
      assertEq(categoriesLackWebsiteCorroboration(cats, JSON.stringify({ ...listingSource, ...catRec(JSON.stringify(["dairy"])) })), true, "b-3: categories changed since the check -> lacks");
      assertEq(categoriesLackWebsiteCorroboration(cats, JSON.stringify({ ...listingSource, ...catRec(cats, "https://bondensmarked.no/produsenter/annen") })), true, "b-4: another listing's url -> lacks");
      assertEq(categoriesLackWebsiteCorroboration(cats, JSON.stringify(catRec(cats))), true, "b-5: no listing_source (website profile) -> a listing record does not count");
      assertEq(categoriesLackWebsiteCorroboration(cats, JSON.stringify({ ...listingSource, ...catRec(cats, BM_URL, "web_search") })), true, "b-6: other source_type -> lacks");
      assertEq(
        categoriesLackWebsiteCorroboration(cats, JSON.stringify({ categories: [{ value: cats, source_type: "website_homepage", fetched_at: "x" }] })),
        false,
        "b-7: website_homepage still corroborates exactly as before",
      );
    } catch (err: any) {
      failed++;
      failures.push("section B: unexpected error: " + String(err?.stack || err));
    }

    // ═══ Sections C–F — DB-backed (isolated in-memory DB) ════════════════
    const prevDb = initMod.getDb();
    const prevEnv: Record<string, string | undefined> = {
      RFB_SECOND_LINE_VERIFICATION_ENABLED: process.env.RFB_SECOND_LINE_VERIFICATION_ENABLED,
      RFB_SECOND_LINE_EVIDENCE_ENABLED: process.env.RFB_SECOND_LINE_EVIDENCE_ENABLED,
      PENDING_VERIFY_PARKING_DISABLED: process.env.PENDING_VERIFY_PARKING_DISABLED,
    };
    const setEnv = (k: string, v: string | undefined) => { if (v === undefined) delete process.env[k]; else process.env[k] = v; };
    const db = new Database(":memory:");
    try {
      initMod.__setDbForTesting(db as any);
      initMod.__initSchemaForTesting(db as any);
      setEnv("RFB_SECOND_LINE_VERIFICATION_ENABLED", "true");
      setEnv("RFB_SECOND_LINE_EVIDENCE_ENABLED", undefined);
      setEnv("PENDING_VERIFY_PARKING_DISABLED", undefined);

      const insertAgent = db.prepare(
        `INSERT INTO agents (id, name, description, provider, contact_email, url, role, api_key, is_verified, tags, categories)
         VALUES (?, ?, 'test agent', 'test', 'x@example.com', ?, 'producer', ?, 0, ?, ?)`,
      );
      const insertKnowledge = db.prepare(
        `INSERT INTO agent_knowledge
           (agent_id, email, website, about, products, field_provenance, verification_status, enrichment_status)
         VALUES (?, ?, ?, 'kort', '[]', ?, ?, 'partial')`,
      );
      function seedListing(id: string, o: { url?: string; listingUrl?: string; tagUrl?: string; categories?: string[]; status?: string; website?: string | null } = {}): void {
        const listingUrl = o.listingUrl ?? BM_URL;
        const kind = listingUrl.includes("hanen") ? "hanen" : listingUrl.includes("matarena") ? "smakfravest" : listingUrl.includes("osteloypa") ? "osteloypa" : "bondensmarked";
        const tags = JSON.stringify([`source:${kind}`, `listing_url:${o.tagUrl ?? listingUrl}`]);
        const prov = {
          email: [{ value: "kari.testgard@gmail.com", source_type: `${kind}_listing`, source_url: listingUrl, fetched_at: "2026-12-06T00:00:00Z" }],
          listing_source: [{ value: listingUrl, source_type: `${kind}_listing`, source_url: listingUrl, fetched_at: "2026-12-06T00:00:00Z" }],
        };
        insertAgent.run(id, "Testgård", o.url ?? "", `key-${id}`, tags, JSON.stringify(o.categories ?? ["dairy", "herbs"]));
        insertKnowledge.run(id, "kari.testgard@gmail.com", o.website ?? null, JSON.stringify(prov), o.status ?? "pending_verify");
      }
      const pickOnly = (id: string) => (dbi: any) => verifier.pickByIds(dbi, [id]);

      async function run(id: string, o: { judgeApproves?: boolean; listingFetch?: (url: string) => Promise<any>; websiteProbe?: number | null } = {}) {
        const judgeCalls: any[] = [];
        const listingCalls: string[] = [];
        const evidenceCalls: string[] = [];
        const out = await verifier.runVerifierBatch({
          db,
          pickFn: pickOnly(id),
          headProbe: async () => (o.websiteProbe === undefined ? null : o.websiteProbe),
          brregLookup: null,
          urlProbeFetch: (async () => ({ status: 200 })) as any,
          secondLineJudgeFn: async (p: any) => {
            judgeCalls.push(p);
            return o.judgeApproves === false ? { approved: false, reason: "for tynt" } : { approved: true, reason: "oppføringen nevner gården" };
          },
          secondLineEvidenceFetch: (async (u: any) => { evidenceCalls.push(String(u)); return new Response("<html><body>x</body></html>", { status: 200 }); }) as any,
          listingEvidenceFetch: async (url: string) => {
            listingCalls.push(url);
            return o.listingFetch ? o.listingFetch(url) : { ok: true, html: BM_HTML };
          },
        });
        const stored = db.prepare(
          `SELECT k.verification_status, k.verification_review_reason, k.field_provenance, k.verified_second_line,
                  k.pending_verify_no_progress_count, a.categories
             FROM agent_knowledge k JOIN agents a ON a.id = k.agent_id WHERE k.agent_id = ?`,
        ).get(id) as any;
        const reason = JSON.parse(stored.verification_review_reason || "{}");
        return { r: out.results[0]!, judgeCalls, listingCalls, evidenceCalls, stored, reason };
      }

      // ── Section C — listing evidence reaches the judge and can verify ──
      seedListing("c1");
      const beforeC1 = db.prepare(`SELECT a.categories, k.field_provenance FROM agents a JOIN agent_knowledge k ON k.agent_id = a.id WHERE a.id = 'c1'`).get() as any;
      assertEq(categoriesLackWebsiteCorroboration(beforeC1.categories, beforeC1.field_provenance), true, "c-0: before the run the categories lack corroboration");
      const c1 = await run("c1");
      assertEq(c1.listingCalls, [BM_URL], "c-1: exactly one fetch, of the canonical listing url");
      assertEq(c1.evidenceCalls.length, 0, "c-2: no own-website evidence fetch");
      assertEq(c1.judgeCalls.length, 1, "c-3: judge called once");
      const jc = c1.judgeCalls[0];
      assertTrue(Array.isArray(jc?.evidence) && jc.evidence.length === 1, "c-4: judge receives one evidence item");
      assertTrue(String(jc?.evidence?.[0]?.content_excerpt).includes("Grønt (og salat)"), "c-5: evidence is the listing's content");
      assertTrue(!String(jc?.evidence?.[0]?.content_excerpt).includes("post@bondensmarked.no"), "c-6: umbrella footer contact not in the evidence");
      assertTrue(String(jc?.evidence?.[0]?.source_url).startsWith(BM_URL) && String(jc?.evidence?.[0]?.source_url).includes("ikke egen nettside"), "c-7: evidence labelled as the listing, not an own website");
      assertEq(jc?.fenceEvidence, true, "c-8: evidence rendered fenced");
      assertTrue((jc?.acceptedSources ?? []).includes("bondensmarked_no"), "c-9: accepted source bondensmarked_no");
      const prompt = buildSecondLineJudgePrompt(jc);
      assertTrue(prompt.includes("Bondens marked — ikke egen nettside") && prompt.includes("Ost og meieri"), "c-10: the prompt carries the labelled listing content");
      assertEq(c1.r.new_verification_status, "verified", "c-11: judge approves -> verified");
      assertEq(c1.r.verified_second_line, true, "c-12: verified on the second line");
      assertEq(c1.reason.second_line?.listing_evidence?.status, "ok", "c-13: listing marker status ok persisted");
      assertEq(c1.reason.second_line?.listing_evidence?.categories, { supported: ["dairy", "herbs"], unsupported: [], recorded: true }, "c-14: every category found on the listing -> recorded");
      const prov = JSON.parse(c1.stored.field_provenance);
      assertEq(prov.categories?.[0]?.source_type, "bondensmarked_listing", "c-15: categories provenance record from the listing");
      assertEq(prov.categories?.[0]?.source_url, BM_URL, "c-16: provenance points at the listing");
      assertEq(prov.email?.[0]?.value, "kari.testgard@gmail.com", "c-17: other provenance untouched");
      assertEq(categoriesLackWebsiteCorroboration(c1.stored.categories, c1.stored.field_provenance), false, "c-18: the categories now count as corroborated");
      const c1b = await run("c1");
      assertEq(JSON.parse(c1b.stored.field_provenance).categories.length, 1, "c-19: a second run does not duplicate the record");

      // Partial support: "meat" is not on the listing -> nothing recorded.
      seedListing("c2", { categories: ["dairy", "meat"] });
      const c2 = await run("c2");
      assertEq(c2.r.new_verification_status, "verified", "c-20: partial category support does not block verification");
      assertEq(c2.reason.second_line?.listing_evidence?.categories, { supported: ["dairy"], unsupported: ["meat"], recorded: false }, "c-21: partial support -> not recorded");
      assertEq(JSON.parse(c2.stored.field_provenance).categories, undefined, "c-22: no categories provenance written");

      // Smak fra Vest and Osteløypa: the listing itself is the accepted source
      // (no Brreg name match here), so it is read and judged.
      for (const [id, listingUrl, source, label] of [
        ["c-mat", MATARENA_URL, "matarena_no", "Smak fra Vest (matarena.no)"],
        ["c-ost", OSTELOYPA_URL, "osteloypa_no", "Osteløypa (osteloypa.no)"],
      ] as const) {
        seedListing(id, { listingUrl });
        const c = await run(id);
        assertEq(c.listingCalls, [listingUrl], `c-30 ${id}: the listing is read`);
        assertEq([c.judgeCalls.length, c.judgeCalls[0]?.acceptedSources], [1, [source]], `c-31 ${id}: judged on the listing alone`);
        assertTrue(buildSecondLineJudgePrompt(c.judgeCalls[0]).includes(`en oppføring hos ${label}`), `c-32 ${id}: the judge is told which list`);
        assertEq([c.r.new_verification_status, c.r.verified_second_line], ["verified", true], `c-33 ${id}: verified on the second line`);
        const down = await run(id, { listingFetch: async () => ({ ok: false, detail: "listing_format_unknown" }) });
        assertEq(down.r.new_verification_status, "verified", `c-34 ${id}: an unreadable answer keeps it verified`);
        const gone = await run(id, { listingFetch: async () => ({ ok: false, detail: "listing_block_not_found" }) });
        assertTrue(gone.r.new_verification_status !== "verified", `c-35 ${id}: a removed listing does not`);
      }

      // Hanen listing, judge rejects -> not verified, nothing recorded.
      seedListing("c3", { listingUrl: HANEN_URL, categories: ["meat", "eggs"] });
      const c3 = await run("c3", { judgeApproves: false, listingFetch: async () => ({ ok: true, html: HANEN_HTML }) });
      assertEq(c3.listingCalls, [HANEN_URL], "c-23: Hanen listing fetched");
      assertTrue(String(c3.judgeCalls[0]?.evidence?.[0]?.content_excerpt).includes("lammekjøtt") && !String(c3.judgeCalls[0]?.evidence?.[0]?.content_excerpt).includes("22 05 46 40"), "c-24: Hanen evidence without the umbrella phone");
      assertTrue(String(c3.judgeCalls[0]?.evidence?.[0]?.source_url).includes("HANEN"), "c-25: Hanen label");
      assertTrue(c3.r.new_verification_status !== "verified", "c-26: judge rejects -> not verified");
      assertEq(JSON.parse(c3.stored.field_provenance).categories, undefined, "c-27: rejected -> no categories record");

      // ── Section D — listing fetch failures ──
      seedListing("d1");
      const d1 = await run("d1", { listingFetch: async () => ({ ok: false, detail: "http_404" }) });
      assertEq(d1.listingCalls.length, 1, "d-1: listing fetched once");
      assertEq(d1.judgeCalls.length, 0, "d-2: 404 -> judge NOT called");
      assertTrue(d1.r.new_verification_status !== "verified", "d-3: 404 -> not verified");
      assertEq(d1.reason.second_line?.evidence_missing, true, "d-4: second_line.evidence_missing persisted");
      assertEq(d1.reason.second_line?.listing_evidence?.status, "fetch_failed", "d-5: listing marker fetch_failed");
      assertEq(d1.stored.pending_verify_no_progress_count, d1.r.new_verification_status === "pending_verify" ? 1 : 0, "d-6: a gone listing counts as a no-progress attempt (like a dead website)");

      seedListing("d2");
      const d2 = await run("d2", { listingFetch: async () => ({ ok: true, html: SOFT_404_HTML }) });
      assertEq(d2.judgeCalls.length, 0, "d-7: soft 404 (name not on the page) -> judge NOT called");
      assertTrue(d2.r.new_verification_status !== "verified", "d-8: soft 404 -> not verified");
      assertEq(d2.reason.second_line?.listing_evidence?.status, "producer_not_shown", "d-9: marker producer_not_shown");

      // Already second-line verified + transient failure -> stays verified.
      seedListing("d3", { status: "verified" });
      db.prepare(`UPDATE agent_knowledge SET verified_second_line = 1 WHERE agent_id = 'd3'`).run();
      const d3 = await run("d3", { listingFetch: async () => ({ ok: false, detail: "timeout" }) });
      assertEq(d3.judgeCalls.length, 0, "d-10: transient failure -> judge NOT called");
      assertEq(d3.r.new_verification_status, "verified", "d-11: transient failure keeps an already second-line-verified row verified");
      assertEq(d3.reason.second_line?.listing_evidence?.transient, true, "d-12: marker says transient");
      // ...but a 404 for the same kind of row demotes it, like a dead website.
      seedListing("d4", { status: "verified" });
      db.prepare(`UPDATE agent_knowledge SET verified_second_line = 1 WHERE agent_id = 'd4'`).run();
      const d4 = await run("d4", { listingFetch: async () => ({ ok: false, detail: "http_404" }) });
      assertTrue(d4.r.new_verification_status !== "verified", "d-13: gone listing -> a verified row is not kept verified");
      // Transient failure for a never-verified row: not verified, counter untouched.
      seedListing("d5");
      const d5 = await run("d5", { listingFetch: async () => ({ ok: false, detail: "http_5xx" }) });
      assertTrue(d5.r.new_verification_status !== "verified", "d-14: transient failure never verifies");
      assertEq(d5.stored.pending_verify_no_progress_count, 0, "d-15: transient failure -> no-progress counter not bumped");

      // ── Section E — AK6 + allowlist ──
      // Website profile that ALSO carries a listing tag: the website path,
      // exactly as before — no listing fetch, judge params as before.
      seedListing("e1", { url: "https://testgard.no", website: "https://testgard.no" });
      const e1 = await run("e1", { judgeApproves: false, websiteProbe: 404 });
      assertEq(e1.listingCalls.length, 0, "e-1: website profile -> listing never fetched (AK6)");
      assertTrue(e1.judgeCalls.length === 1 && !("evidence" in e1.judgeCalls[0]), "e-2: website profile -> judge called without evidence (evidence flag off), as before");
      assertEq(e1.reason.second_line?.listing_evidence, undefined, "e-3: website profile -> no listing marker");
      assertEq(e1.reason.second_line?.evidence_missing, undefined, "e-4: website profile -> no evidence_missing");
      // Website profile with the evidence flag on: own-website evidence, still no listing fetch.
      setEnv("RFB_SECOND_LINE_EVIDENCE_ENABLED", "true");
      const e1on = await run("e1", { judgeApproves: false, websiteProbe: 200 });
      assertEq(e1on.listingCalls.length, 0, "e-5: website profile + evidence flag on -> listing never fetched");
      setEnv("RFB_SECOND_LINE_EVIDENCE_ENABLED", undefined);

      // Empty url but a non-allowlisted listing tag: never fetched, the judge
      // is called exactly as for any other website-less profile today.
      seedListing("e2", { tagUrl: "https://evil.example/produsenter/testgard" });
      const e2 = await run("e2", { judgeApproves: false });
      assertEq(e2.listingCalls.length, 0, "e-6: non-allowlisted tag -> no fetch");
      assertTrue(e2.judgeCalls.length === 1 && !("evidence" in e2.judgeCalls[0]), "e-7: non-allowlisted tag -> judge without evidence, as before");
      assertEq(e2.reason.second_line?.listing_evidence, undefined, "e-8: non-allowlisted tag -> no listing marker (and not a re-run candidate: see g-1..g-3)");

      // Second line off: nothing of this slice runs.
      setEnv("RFB_SECOND_LINE_VERIFICATION_ENABLED", "false");
      seedListing("e3");
      const e3 = await run("e3");
      assertEq(e3.listingCalls.length + e3.judgeCalls.length, 0, "e-9: second line off -> no listing fetch, no judge");
      setEnv("RFB_SECOND_LINE_VERIFICATION_ENABLED", "true");

      // ── Section F — re-run of existing listing profiles ──
      db.exec(`DELETE FROM agent_knowledge; DELETE FROM agents;`);
      // f-old: a listing profile registered before slice 3, parked by the
      // no-progress rule, never judged with its listing.
      seedListing("f-old");
      // f-web: an ordinary pending row (own website), never swept.
      insertAgent.run("f-web", "Nettgård", "https://nettgard.no", "key-f-web", "[]", "[]");
      insertKnowledge.run("f-web", "post@nettgard.no", "https://nettgard.no", "{}", "pending_verify");
      // f-parked-web: a parked ordinary row (must stay parked).
      insertAgent.run("f-parked-web", "Parkert gård", "https://parkert.no", "key-f-pw", "[]", "[]");
      insertKnowledge.run("f-parked-web", "post@parkert.no", "https://parkert.no", "{}", "pending_verify");
      db.prepare(
        `UPDATE agent_knowledge SET pending_verify_parked_since = datetime('now','-1 day'), pending_verify_no_progress_count = 3,
                sweep_processed_at = '2026-12-07T00:00:00Z' WHERE agent_id IN ('f-old','f-parked-web')`,
      ).run();
      const ids = (rows: any[]) => rows.map((r) => r.id);
      assertEq(ids(verifier.pickPendingVerifyBatch(db, 10)), ["f-old", "f-web"], "f-1: sweep: un-judged listing row first and past parking; parked website row stays parked");
      assertEq(ids(verifier.pickBatchBiased(db, 8)).slice(0, 1), ["f-old"], "f-2: hourly picker: un-judged listing row first");
      setEnv("RFB_SECOND_LINE_VERIFICATION_ENABLED", "false");
      assertEq(ids(verifier.pickPendingVerifyBatch(db, 10)), ["f-web"], "f-3: second line off -> sweep exactly as before (parked listing row stays parked)");
      assertEq(verifier.listingRerunPendingSql(), null, "f-4: second line off -> no re-run SQL");
      setEnv("RFB_SECOND_LINE_VERIFICATION_ENABLED", "true");
      // The re-run: one sweep chunk processes f-old with its listing.
      const fr = await run("f-old", { judgeApproves: false });
      assertEq(fr.listingCalls, [BM_URL], "f-5: the re-run fetches the listing");
      assertEq(fr.reason.second_line?.listing_evidence?.status, "ok", "f-6: the re-run leaves the listing marker");
      db.prepare(`UPDATE agent_knowledge SET pending_verify_parked_since = datetime('now','-1 day') WHERE agent_id = 'f-old'`).run();
      assertEq(ids(verifier.pickPendingVerifyBatch(db, 10)), ["f-web"], "f-7: once judged with its listing, the row is ordinary again (parking applies)");
      // Deterministic stop (no e-mail): marker still written, so no endless re-run.
      seedListing("f-noemail");
      db.prepare(`UPDATE agent_knowledge SET email = NULL WHERE agent_id = 'f-noemail'`).run();
      const fn = await run("f-noemail");
      assertEq(fn.listingCalls.length + fn.judgeCalls.length, 0, "f-8: no e-mail -> deterministic stop, no fetch, no judge");
      assertEq(fn.reason.second_line?.listing_evidence?.status, "not_fetched", "f-9: marker written even without a fetch");
      db.prepare(`UPDATE agent_knowledge SET pending_verify_parked_since = datetime('now','-1 day') WHERE agent_id = 'f-noemail'`).run();
      assertTrue(!ids(verifier.pickPendingVerifyBatch(db, 10)).includes("f-noemail"), "f-10: marked row is not re-run again");
      // A non-allowlisted tag never makes a row a re-run candidate... it is
      // still only ordered by the SQL selector, so assert the verifier
      // ignores it (e-6) — here: a website row with a listing tag is not one.
      insertAgent.run("f-webtag", "Webtag", "https://webtag.no", "key-f-wt", JSON.stringify([`listing_url:${BM_URL}`]), "[]");
      insertKnowledge.run("f-webtag", "post@webtag.no", "https://webtag.no", "{}", "pending_verify");
      db.prepare(`UPDATE agent_knowledge SET pending_verify_parked_since = datetime('now','-1 day') WHERE agent_id = 'f-webtag'`).run();
      assertTrue(!ids(verifier.pickPendingVerifyBatch(db, 10)).includes("f-webtag"), "f-11: website row with a listing tag is not a re-run candidate");

      // ── Section G — review r1 B1: the re-run selector cannot be gamed ──
      db.exec(`DELETE FROM agent_knowledge; DELETE FROM agents;`);
      const parkAll = () => db.prepare(
        `UPDATE agent_knowledge SET pending_verify_parked_since = datetime('now','-1 day'), pending_verify_no_progress_count = 3,
                sweep_processed_at = '2026-12-07T00:00:00Z' WHERE agent_id LIKE 'g-evil%' OR agent_id IN ('g-badslug','g-site')`,
      ).run();
      for (let i = 1; i <= 3; i++) seedListing(`g-evil${i}`, { tagUrl: `https://evil.example/x${i}` });
      // An ordinary unparked website row, swept long ago.
      insertAgent.run("g-web", "Nettgård", "https://nettgard.no", "key-g-web", "[]", "[]");
      insertKnowledge.run("g-web", "post@nettgard.no", "https://nettgard.no", "{}", "pending_verify");
      // Canonical prefix, but parseListingUrl rejects the slug.
      seedListing("g-badslug", { tagUrl: "https://bondensmarked.no/produsenter/Bad_Slug" });
      // Canonical listing tag but an own website filled in agent_knowledge later.
      seedListing("g-site", { website: "https://g-site.no" });
      parkAll();
      for (let round = 1; round <= 3; round++) {
        const picked = ids(verifier.pickPendingVerifyBatch(db, 10));
        assertTrue(!picked.some((x) => x.startsWith("g-evil")), `g-1.${round}: parked rows with a non-canonical listing tag stay parked`);
        assertTrue(picked.includes("g-web"), `g-2.${round}: the normal website row is picked`);
        assertTrue(!picked.includes("g-site"), `g-3.${round}: listing row with an own website (k.website) is not a re-run candidate`);
      }
      assertEq(ids(verifier.pickPendingVerifyBatch(db, 10))[0], "g-badslug", "g-4: canonical-prefix row is picked once, first");
      assertEq(ids(verifier.pickBatchBiased(db, 8))[0], "g-badslug", "g-5: hourly picker: same row first");
      const gb = await run("g-badslug", { judgeApproves: false });
      assertEq(gb.listingCalls.length, 0, "g-6: rejected slug -> never fetched");
      assertTrue(gb.judgeCalls.length === 1 && !("evidence" in gb.judgeCalls[0]), "g-7: rejected slug -> judge as before, no evidence");
      assertEq(gb.reason.second_line?.listing_evidence, { status: "not_applicable" }, "g-8: terminal not_applicable marker written");
      parkAll();
      const after = ids(verifier.pickPendingVerifyBatch(db, 10));
      assertTrue(!after.includes("g-badslug") && after.includes("g-web"), "g-9: marked row is not re-picked (parking applies); website row picked");
      // Selector match without reaching the second-line branch (e.g. no row
      // in the second-line path at all): simulated with a matching row whose
      // e-mail is missing — the marker still lands.
      seedListing("g-noemail2");
      db.prepare(`UPDATE agent_knowledge SET email = NULL WHERE agent_id = 'g-noemail2'`).run();
      const gn = await run("g-noemail2");
      assertTrue(!!gn.reason.second_line?.listing_evidence, "g-10: matched row gets a marker even without a listing fetch");
      assertEq(verifier.matchesListingRerunTag(JSON.stringify([`listing_url:${BM_URL}`])), true, "g-11: JS tag test: canonical BM tag");
      assertEq(verifier.matchesListingRerunTag(JSON.stringify(["listing_url:https://evil.example/x"])), false, "g-12: JS tag test: other host");

      // ── Section I — review r2 B1: SQL selector == JS twin, case-sensitive ──
      db.exec(`DELETE FROM agent_knowledge; DELETE FROM agents;`);
      const table: Array<[string, string, boolean]> = [
        ["i-bm", `listing_url:${BM_URL}`, true],
        ["i-hanen", `listing_url:${HANEN_URL}`, true],
        ["i-uphost", "listing_url:https://HANEN.no/bedrift/x/", false],
        ["i-mixed", "listing_url:https://Bondensmarked.no/Produsenter/x", false],
        ["i-upprefix", "LISTING_URL:https://hanen.no/bedrift/x/", false],
        ["i-underscore", "listing_url:https://bondensmarked.no/produsenter/a_b", true],
        ["i-percent", "listing_url:https://bondensmarked.no/produsenter/a%b", true],
        ["i-wild", "listingXurl:https://bondensmarked.no/produsenter/x", false],
        ["i-other", "listing_url:https://evil.example/produsenter/x", false],
      ];
      for (const [id, tag] of table) seedListing(id, { tagUrl: "https://placeholder.invalid/" });
      const setTags = db.prepare(`UPDATE agents SET tags = ? WHERE id = ?`);
      for (const [id, tag] of table) setTags.run(JSON.stringify(["source:x", tag]), id);
      const sqlHits = new Set(
        (db.prepare(
          `SELECT a.id FROM agents a JOIN agent_knowledge k ON k.agent_id = a.id WHERE ${verifier.listingRerunPendingSql()}`,
        ).all() as Array<{ id: string }>).map((r) => r.id),
      );
      for (const [id, tag, want] of table) {
        const js = verifier.matchesListingRerunTag(JSON.stringify(["source:x", tag]));
        assertEq([sqlHits.has(id), js], [want, want], `i-1 ${id}: SQL selector and JS twin agree (${want})`);
      }
      // Upper/mixed-case rows parked: never picked ahead, stay parked, 3 rounds.
      db.prepare(
        `UPDATE agent_knowledge SET pending_verify_parked_since = datetime('now','-1 day'), pending_verify_no_progress_count = 3,
                sweep_processed_at = '2026-12-07T00:00:00Z' WHERE agent_id IN ('i-uphost','i-mixed','i-upprefix')`,
      ).run();
      insertAgent.run("i-web", "Nettgård", "https://nettgard.no", "key-i-web", "[]", "[]");
      insertKnowledge.run("i-web", "post@nettgard.no", "https://nettgard.no", "{}", "pending_verify");
      for (let round = 1; round <= 3; round++) {
        const picked = ids(verifier.pickPendingVerifyBatch(db, 20));
        assertTrue(!picked.some((x) => ["i-uphost", "i-mixed", "i-upprefix"].includes(x)), `i-2.${round}: parked upper/mixed-case tag rows stay parked`);
        assertTrue(picked.includes("i-web"), `i-3.${round}: website row picked`);
        assertEq(picked[0], "i-bm", `i-4.${round}: canonical lowercase listing row still first`);
      }
      const ib = await run("i-uphost");
      // When the normal rotation reaches it, the verifier still uses the
      // listing (parseListingUrl canonicalises the host) — only the re-run
      // priority / parking bypass does not apply to it.
      assertEq(ib.listingCalls, ["https://hanen.no/bedrift/x/"], "i-5: upper-case host tag -> only the canonical url is fetched");
      assertEq(ib.reason.second_line?.listing_evidence?.status, "ok", "i-6: processed normally with its listing");

      // ── Section H — review r1 N3 (umbrella contacts scrubbed) + N4 (403) ──
      for (const v of ["+47 22 05 46 40", "+4722054640", "22 05 46 40", "0047 22-05-46-40", "22.05.46.40", "(+47) 22 05 46 40", "(+47 )22054640", "post [at] hanen.no", "post(at)hanen.no", "Post@Hanen.no"]) {
        assertEq(ev.scrubUmbrellaContacts(`Ring ${v} nå`), "Ring nå", `h-1: Hanen phone «${v}» scrubbed`);
      }
      assertEq(ev.scrubUmbrellaContacts("Ring 92 05 00 95"), "Ring 92 05 00 95", "h-2: producer phone untouched");
      assertEq(ev.scrubUmbrellaContacts("Ring 922054640"), "Ring 922054640", "h-3: no match inside a longer number");
      const inBody = ev.listingMainText("<html><body><div><h1>Testgård</h1><p>Kontakt POST@hanen.no / +47 22 05 46 40</p><p>Egg</p></div></body></html>");
      assertTrue(!inBody.toLowerCase().includes("post@hanen.no") && !inBody.includes("46 40") && inBody.includes("Egg"), "h-4: umbrella contacts scrubbed outside <footer> too");
      seedListing("h-403v", { status: "verified" });
      db.prepare(`UPDATE agent_knowledge SET verified_second_line = 1 WHERE agent_id = 'h-403v'`).run();
      const h1 = await run("h-403v", { listingFetch: async () => ({ ok: false, detail: "http_403" }) });
      assertEq(h1.judgeCalls.length, 0, "h-5: 403 -> judge not called");
      assertEq(h1.r.new_verification_status, "verified", "h-6: 403 (bot block) does not demote an already second-line-verified row");
      seedListing("h-403n");
      const h2 = await run("h-403n", { listingFetch: async () => ({ ok: false, detail: "http_403" }) });
      assertTrue(h2.r.new_verification_status !== "verified", "h-7: 403 never verifies a new row");
      assertEq(h2.stored.pending_verify_no_progress_count, h2.r.new_verification_status === "pending_verify" ? 1 : 0, "h-8: 403 on a new row counts as a no-progress attempt");
    } catch (err: any) {
      failed++;
      failures.push("sections C-F: unexpected error: " + String(err?.stack || err));
    } finally {
      initMod.__setDbForTesting(prevDb);
      for (const [k, v] of Object.entries(prevEnv)) setEnv(k, v);
      try { db.close(); } catch { /* ignore */ }
    }

    return { passed, failed, failures };
  })();
}

if (require.main === module) {
  runLokalAgentVerifierSecondLineListingTests({ log: true }).then((summary) => {
    console.log(`\n${summary.passed} passed, ${summary.failed} failed`);
    if (summary.failed > 0) {
      for (const f of summary.failures) console.log(f);
      process.exit(1);
    }
  });
}
