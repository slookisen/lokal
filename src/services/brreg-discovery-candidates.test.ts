/**
 * brreg-discovery-candidates.test.ts — dev-request
 * 2026-11-29-discovery-oftere-og-kravgjennomgang, slice 2b (K9): the nightly
 * Brreg harvest, the website search for Brreg rows without `hjemmeside`, and
 * their pre-screen (source "brreg").
 *
 *   b1 harvest: stores live units (also those with hjemmeside → not_needed,
 *      social-host hjemmeside → pending); skips + drops konkurs /
 *      underAvvikling / tvangsavvikling / slettet / wholesale (46.x) /
 *      blocklisted; page cap respected; cursor advances page → next code →
 *      wraps; a failing page stops the harvest and leaves the cursor there
 *   b2 website search: cap respected, never-searched first; found → website
 *      from search; not_found stamped; a row whose org.nr is an active profile
 *      is not searched; time budget stops the step without stamping; per-row
 *      time-out → error
 *   b3 (AK1) screen for brreg: dublett on org.nr / website domain / e-mail /
 *      name+place (poststed or kommune); klar with a Brreg hjemmeside or a
 *      found site; an unsearched row is uten_nettside, never klar
 *   b4 (AK2) ready list: only klar brreg rows, with org_nr / kommunenummer /
 *      website_source; a since-registered org disappears; the Brreg e-mail is
 *      never served
 *   b5 findRfbWebsiteForUnregisteredCandidate (stubbed fetch + search seam):
 *      name AND place on the page → found; name only → not found; org.nr
 *      alone → found; never writes agent_knowledge / the review queue
 *   b6 nightly wiring: report.brreg_discovery counters (harvested, searched,
 *      found, klar), cursor stored, cap 0 → skipped, test env without seams →
 *      skipped (no HTTP)
 *
 *   Dev-request 2026-12-25-discovery-direktesalg-forst-og-ko:
 *   c1 directSalesWord / brregActivityText: farm words, general words only with
 *      a food, broken lines joined, words inside other words left alone
 *   c2 harvest filters: a direct-sales-only code stores only units that say so
 *      (text or name); 01.410 / 01.451 need the word, a website or an own
 *      e-mail domain; the first 11 codes still store every live unit
 *   c3 the code list: no duplicates, the filtered codes are in it
 *   c4 website search order: direct-sales word, own e-mail domain, the rest;
 *      the e-mail domain is passed as the first host; rows from before the
 *      column get a priority, and not_found with an own domain is searched again
 *   c5 ready list order and fields
 *   c6 hintHosts: tried first, same evidence bar
 *   c7 a table created before the new columns gets them
 *   c8 the end of the alphabet for the codes with more than 10 000 hits
 *
 * No external HTTP: Brreg is a stub fetchImpl, the web search a stub finder
 * or the route's own seams with a stubbed globalThis.fetch (restored).
 * Standalone: npx tsx src/services/brreg-discovery-candidates.test.ts
 */

export interface TestSummary {
  passed: number;
  failed: number;
  failures: string[];
}

type Enhet = Record<string, unknown>;

function enhet(orgnr: string, navn: string, o: Partial<{
  poststed: string; kommune: string; kommunenummer: string; hjemmeside: string; epost: string; nace1: string;
  konkurs: boolean; underAvvikling: boolean; tvang: boolean; slettedato: string; aktivitet: string[]; formaal: string[];
}> = {}): Enhet {
  return {
    organisasjonsnummer: orgnr,
    navn,
    konkurs: o.konkurs ?? false,
    underAvvikling: o.underAvvikling ?? false,
    underTvangsavviklingEllerTvangsopplosning: o.tvang ?? false,
    ...(o.slettedato ? { slettedato: o.slettedato } : {}),
    ...(o.hjemmeside ? { hjemmeside: o.hjemmeside } : {}),
    ...(o.epost ? { epostadresse: o.epost } : {}),
    ...(o.aktivitet ? { aktivitet: o.aktivitet } : {}),
    ...(o.formaal ? { vedtektsfestetFormaal: o.formaal } : {}),
    naeringskode1: { kode: o.nace1 ?? "01.410" },
    forretningsadresse: { poststed: o.poststed ?? "VOSS", kommune: o.kommune ?? "VOSS", kommunenummer: o.kommunenummer ?? "4621" },
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return { ok: status >= 200 && status < 300, status, json: async () => body } as unknown as Response;
}

export async function runBrregDiscoveryCandidatesTests(opts: { log?: boolean } = {}): Promise<TestSummary> {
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

  try {
    (require("../config/vertical-config") as typeof import("../config/vertical-config")).loadConfigsAtBoot();
  } catch {
    // already loaded by an earlier suite in this process
  }
  const initMod = require("../database/init") as typeof import("../database/init");
  const bd = require("./brreg-discovery-candidates") as typeof import("./brreg-discovery-candidates");
  const screen = require("./discovery-candidate-screen") as typeof import("./discovery-candidate-screen");
  const wd = require("../routes/admin-rfb-website-discovery") as typeof import("../routes/admin-rfb-website-discovery");
  const blocklist = require("./blocklist-service") as typeof import("./blocklist-service");
  const job = require("./rfb-enrichment-nightly") as typeof import("./rfb-enrichment-nightly");
  const { gardssalgWebsiteCandidateHosts } = require("./experience-store") as typeof import("./experience-store");

  const ENV_KEYS = [
    "NODE_ENV",
    "BRAVE_API_KEY",
    "BRAVE_SEARCH_API_KEY",
    "RFB_WD_HEADLESS_FALLBACK_ENABLED",
    "RFB_ENRICHMENT_NIGHTLY_ENABLED",
    "RFB_ENRICHMENT_CAP_URL_CHECK",
    "RFB_ENRICHMENT_CAP_EMAIL_DOMAIN_WEBSITE",
    "RFB_ENRICHMENT_CAP_BRREG",
    "RFB_ENRICHMENT_CAP_BM_SLUGS",
    "RFB_ENRICHMENT_CAP_CONTACT_EXTRACTION",
    "RFB_ENRICHMENT_CAP_CONTENT",
    "RFB_ENRICHMENT_CAP_REVERIFY",
    "RFB_ENRICHMENT_CAP_DISCOVERY_PRESCREEN",
    "RFB_ENRICHMENT_CAP_BRREG_DISCOVERY_PAGES",
    "RFB_ENRICHMENT_CAP_BRREG_WEBSITE_SEARCH",
    "RFB_ENRICHMENT_BRREG_WEBSITE_SEARCH_MAX_MINUTES",
    "OWNER_AUTO_UPDATES_ENABLED",
  ] as const;
  const prevEnv: Record<string, string | undefined> = {};
  for (const k of ENV_KEYS) prevEnv[k] = process.env[k];
  for (const k of ENV_KEYS) delete process.env[k];
  process.env.NODE_ENV = "test";
  const prevFetch = globalThis.fetch;

  let db: any = null;
  const scenario = async (label: string, fn: () => Promise<void>) => {
    const restore = initMod.__pinInMemoryDbForTesting();
    db = initMod.getDb();
    try {
      await fn();
    } catch (err: any) {
      failed++;
      failures.push(`${label}: unexpected error: ${err?.stack || err?.message || String(err)}`);
    } finally {
      globalThis.fetch = prevFetch;
      wd.__setRfbWdSearchForTesting(null);
      restore();
      db = null;
    }
  };

  const agent = (id: string, o: { name: string; city?: string | null; url?: string; email?: string; orgNr?: string; active?: number }) =>
    db
      .prepare(
        `INSERT INTO agents (id, name, description, provider, contact_email, url, role, api_key, city, vertical_id, is_active, org_nr)
         VALUES (?, ?, 'test', 'test', ?, ?, 'producer', ?, ?, 'rfb', ?, ?)`,
      )
      .run(id, o.name, o.email ?? "kontakt@rettfrabonden.com", o.url ?? "", `key-${id}`, o.city ?? null, o.active ?? 1, o.orgNr ?? null);
  const stored = () =>
    db.prepare(`SELECT orgnr, name, poststed, website_search_status FROM brreg_discovery_candidates ORDER BY orgnr`).all();
  const row = (orgnr: string) => db.prepare(`SELECT * FROM brreg_discovery_candidates WHERE orgnr = ?`).get(orgnr);

  /** Brreg stub: pages[code][page] = units; totalPages per code = pages[code].length. */
  const brregStub = (pages: Record<string, Enhet[][]>, calls: string[], failOn?: string) =>
    (async (url: string | URL | Request) => {
      const u = new URL(String(url));
      calls.push(`${u.searchParams.get("naeringskode")}:${u.searchParams.get("page")}`);
      if (failOn && String(url).includes(failOn)) return jsonResponse({}, 503);
      const code = u.searchParams.get("naeringskode") ?? "";
      const page = Number(u.searchParams.get("page") ?? "0");
      const p = pages[code] ?? [[]];
      return jsonResponse({ _embedded: { enheter: p[page] ?? [] }, page: { totalPages: p.length, number: page } });
    }) as unknown as typeof fetch;
  const NOW = new Date("2026-11-30T00:10:00Z");
  const CODES = ["10.110", "01.410"] as const;

  /** A stored Brreg row inserted directly (website search / screen scenarios). */
  const brregRow = (orgnr: string, name: string, o: Partial<{ poststed: string | null; kommune: string | null; hjemmeside: string | null; email: string | null;
    status: string; found: string | null; firstSeen: string; searchedAt: string | null }> = {}) =>
    db
      .prepare(
        `INSERT INTO brreg_discovery_candidates
           (orgnr, name, brreg_navn, poststed, kommune, kommunenummer, nace_code, harvest_nace, brreg_hjemmeside, brreg_email,
            website_search_status, found_website, found_host, searched_at, first_seen_at, last_seen_at)
         VALUES (?, ?, ?, ?, ?, '4621', '01.410', '01.410', ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        orgnr, name, name.toUpperCase(), o.poststed === undefined ? "Voss" : o.poststed, o.kommune === undefined ? "Voss" : o.kommune,
        o.hjemmeside ?? null, o.email ?? null, o.status ?? (o.hjemmeside ? "not_needed" : "pending"),
        o.found ?? null, o.found ? new URL(o.found).hostname : null, o.searchedAt ?? null,
        o.firstSeen ?? "2026-11-01T00:00:00.000Z", o.firstSeen ?? "2026-11-01T00:00:00.000Z",
      );

  try {
    // ── b1 harvest ──
    await scenario("b1", async () => {
      blocklist.add({ orgNr: "999000006", reason: "test: fjern oss" });
      const calls: string[] = [];
      const pages: Record<string, Enhet[][]> = {
        "10.110": [
          [
            enhet("999000001", "NYHAGE GÅRD AS", { poststed: "VOSS", kommune: "VOSS" }),
            enhet("999000002", "SIDE GARD", { hjemmeside: "www.sidegard.no", epost: "post@sidegard.no" }),
            enhet("999000003", "KONKURS GARD", { konkurs: true }),
            enhet("999000004", "AVVIKLES GARD", { underAvvikling: true }),
            enhet("999000005", "GROSSIST AS", { nace1: "46.330" }),
            enhet("999000006", "FJERNET GARD", {}),
          ],
          [enhet("999000007", "TVANG GARD", { tvang: true }), enhet("999000008", "FACEBOOK GARD", { hjemmeside: "https://www.facebook.com/fbgard" })],
        ],
        "01.410": [[enhet("999000009", "MELK GARD", { slettedato: "2020-01-01" }), enhet("999000010", "FJELL MELK", { aktivitet: ["Melkeproduksjon og gårdsutsalg."] })]],
      };
      const r = await bd.harvestBrregDiscoveryCandidates(db, { cursor: { code_idx: 0, page: 0 }, maxPages: 2, now: NOW, fetchImpl: brregStub(pages, calls), pauseMs: 0, codes: CODES });
      assertEq(calls, ["10.110:0", "10.110:1"], "b1: the page cap bounds the harvest (2 pages)");
      assertEq([r.pages_fetched, r.units_seen, r.stored_new, r.with_hjemmeside, r.skipped_dead, r.skipped_wholesale, r.skipped_blocklisted, r.errors],
        [2, 8, 3, 1, 3, 1, 1, 0], "b1: counts — dead (konkurs, underAvvikling, tvang), wholesale, blocklisted skipped; hjemmeside counted");
      assertEq(stored(), [
        { orgnr: "999000001", name: "Nyhage Gård", poststed: "Voss", website_search_status: "pending" },
        { orgnr: "999000002", name: "Side Gard", poststed: "Voss", website_search_status: "not_needed" },
        { orgnr: "999000008", name: "Facebook Gard", poststed: "Voss", website_search_status: "pending" },
      ], "b1: live units stored with display names; Brreg hjemmeside → not_needed; a social-host hjemmeside needs a search");
      assertEq([r.next_cursor, r.wrapped], [{ code_idx: 1, page: 0 }, false], "b1: cursor moves to the next code after the last page");
      calls.length = 0;
      const r2 = await bd.harvestBrregDiscoveryCandidates(db, { cursor: r.next_cursor, maxPages: 5, now: NOW, fetchImpl: brregStub(pages, calls), pauseMs: 0, codes: CODES });
      assertEq([calls, r2.next_cursor, r2.wrapped, r2.pages_fetched], [["01.410:0", "10.110:0", "10.110:1", "01.410:0", "10.110:0"], { code_idx: 0, page: 1 }, true, 5],
        "b1: the next night continues at the cursor and wraps to the first code after the last");
      assertEq(row("999000010").website_search_status, "pending", "b1: second code stored");
      // A unit that turns konkurs later is dropped (with its pre-screen stamp).
      db.prepare(`INSERT INTO discovery_candidate_screen (source, candidate_key, screen_status, screened_at) VALUES ('brreg', '999000001', 'uten_nettside', 'x')`).run();
      pages["10.110"][0][0] = enhet("999000001", "NYHAGE GÅRD AS", { konkurs: true });
      const r3 = await bd.harvestBrregDiscoveryCandidates(db, { cursor: { code_idx: 0, page: 0 }, maxPages: 1, now: NOW, fetchImpl: brregStub(pages, []), pauseMs: 0, codes: CODES });
      assertEq([r3.removed, row("999000001") ?? null, db.prepare(`SELECT COUNT(*) AS n FROM discovery_candidate_screen`).get().n], [1, null, 0],
        "b1: a stored unit now konkurs is removed with its pre-screen stamp");
      // A failing page: the harvest stops and the cursor stays on it.
      const r4 = await bd.harvestBrregDiscoveryCandidates(db, { cursor: { code_idx: 1, page: 0 }, maxPages: 3, now: NOW, fetchImpl: brregStub(pages, [], "naeringskode=01.410"), pauseMs: 0, codes: CODES });
      assertEq([r4.pages_fetched, r4.errors, r4.stopped_reason, r4.next_cursor], [0, 1, "brreg_error", { code_idx: 1, page: 0 }], "b1: a failing Brreg page stops the harvest; cursor unchanged");
      const r5 = await bd.harvestBrregDiscoveryCandidates(db, { cursor: { code_idx: 0, page: 0 }, maxPages: 3, now: NOW, fetchImpl: brregStub(pages, []), pauseMs: 0, codes: CODES, stopBefore: () => "time_budget" });
      assertEq([r5.pages_fetched, r5.stopped_reason], [0, "time_budget"], "b1: stopBefore (deadline / forbidden hour) is checked before every page");
      // Changed hjemmeside: a pending row that now has one → not_needed, its stamp reset.
      db.prepare(`INSERT INTO discovery_candidate_screen (source, candidate_key, screen_status, screened_at) VALUES ('brreg', '999000010', 'uten_nettside', 'x')`).run();
      pages["01.410"][0][1] = enhet("999000010", "FJELL MELK", { hjemmeside: "fjellmelk.no" });
      await bd.harvestBrregDiscoveryCandidates(db, { cursor: { code_idx: 1, page: 0 }, maxPages: 1, now: NOW, fetchImpl: brregStub(pages, []), pauseMs: 0, codes: CODES });
      assertEq([row("999000010").website_search_status, db.prepare(`SELECT COUNT(*) AS n FROM discovery_candidate_screen WHERE candidate_key = '999000010'`).get().n],
        ["not_needed", 0], "b1: a new Brreg hjemmeside makes the row not_needed and resets its pre-screen stamp");
      assertEq([bd.decodeBrregDiscoveryCursor(bd.encodeBrregDiscoveryCursor({ code_idx: 3, page: 7 })), bd.decodeBrregDiscoveryCursor(99999)],
        [{ code_idx: 3, page: 7 }, { code_idx: 0, page: 0 }], "b1: cursor encodes to one integer; out of range → start");
    });

    // ── b2 website search ──
    const finderFrom = (results: Record<string, "found" | "not_found" | "abandoned" | "throw">, seen: string[]): import("./brreg-discovery-candidates").BrregWebsiteFinder =>
      async (t) => {
        seen.push(t.orgNr ?? "");
        const r = results[t.orgNr ?? ""] ?? "not_found";
        if (r === "throw") throw new Error("boom");
        if (r === "abandoned") return { outcome: "abandoned", search_attempted: false };
        if (r === "found") {
          const host = `${t.orgNr}.no`;
          return {
            outcome: "found", host, final_url: `https://${host}/`, candidate_url: `https://${host}`, search_attempted: true,
            evidence: { org_nr_found: false, name_found: true, place_found: true, phone_found: false, address_found: false, postnr_found: false, verified: true },
          };
        }
        return { outcome: "not_found", reason: "no_candidate_verified", tried: [], excluded: [], search_attempted: true };
      };
    await scenario("b2", async () => {
      brregRow("900000001", "Eldste Gard", { firstSeen: "2026-10-01T00:00:00.000Z" });
      brregRow("900000002", "Andre Gard", { firstSeen: "2026-10-02T00:00:00.000Z" });
      brregRow("900000003", "Tredje Gard", { firstSeen: "2026-10-03T00:00:00.000Z" });
      brregRow("900000004", "Har Side", { hjemmeside: "https://harside.no" });
      brregRow("900000005", "Registrert Gard", { firstSeen: "2026-09-01T00:00:00.000Z" });
      brregRow("900000006", "Lenge Siden", { status: "not_found", searchedAt: "2026-08-01T00:00:00.000Z", firstSeen: "2026-01-01T00:00:00.000Z" });
      brregRow("900000007", "Nylig Sokt", { status: "not_found", searchedAt: "2026-11-20T00:00:00.000Z" });
      agent("a-reg", { name: "Registrert Gard", city: "Voss", orgNr: "900000005" });
      const seen: string[] = [];
      const r = await bd.runBrregWebsiteSearch(db, { cap: 2, now: NOW, deadlineMs: Date.now() + 60_000, finder: finderFrom({ "900000001": "found" }, seen) });
      assertEq([seen, r.selected, r.searched, r.found, r.not_found, r.pending_left], [["900000001", "900000002"], 2, 2, 1, 1, 2],
        "b2: cap 2, never-searched first (oldest first); a registered org.nr and a row with hjemmeside are not searched (pending_left counts every never-searched row)");
      const f = row("900000001");
      assertEq([f.website_search_status, f.found_website, f.found_host, JSON.parse(f.found_evidence).place_found], ["found", "https://900000001.no", "900000001.no", true],
        "b2: a found site is stored with host and evidence");
      assertEq(row("900000002").website_search_status, "not_found", "b2: no site → not_found");
      seen.length = 0;
      const r2 = await bd.runBrregWebsiteSearch(db, { cap: 10, now: NOW, deadlineMs: Date.now() + 60_000, finder: finderFrom({ "900000003": "throw" }, seen) });
      assertEq([seen, r2.errors, row("900000003").website_search_status], [["900000003", "900000006"], 1, "error"],
        "b2: then a not_found row older than the retry window; a recent not_found is left; a finder error → status error");
      // Time budget: an already-passed deadline searches nothing; a mid-row abandon at the deadline stamps nothing.
      brregRow("900000008", "Tid Gard");
      const r3 = await bd.runBrregWebsiteSearch(db, { cap: 10, now: NOW, deadlineMs: Date.now() - 1, finder: finderFrom({}, []) });
      assertEq([r3.searched, r3.stopped_reason, row("900000008").website_search_status], [0, "time_budget", "pending"], "b2: no row starts after the step deadline");
      const r4 = await bd.runBrregWebsiteSearch(db, { cap: 10, now: NOW, deadlineMs: Date.now() + 60_000, finder: finderFrom({ "900000008": "abandoned" }, []) });
      assertEq([r4.errors, row("900000008").website_search_status, row("900000008").website_search_reason], [1, "error", "row_time_budget"],
        "b2: a row that used up its own time is parked as error (re-tried later), not left first in line");
    });

    // ── b3 screen (AK1) ──
    await scenario("b3", async () => {
      agent("a-org", { name: "Helt Annet Navn", city: "Lom", orgNr: "910000001" });
      agent("a-site", { name: "Fjordnær Sjokolade", city: "Geiranger", url: "https://www.fjordsjokolade.no" });
      agent("a-mail", { name: "Epost Gard", city: "Bø", email: "post@epostgard.no" });
      agent("a-name", { name: "Kjent Gård", city: "Voss" });
      agent("a-kommune", { name: "Kommune Gard", city: "Ulvik" });
      brregRow("910000001", "Org Treff", { hjemmeside: "https://orgtreff.no" });
      brregRow("910000002", "Geiranger Sjokolade", { poststed: "Stranda", kommune: "Stranda", hjemmeside: "fjordsjokolade.no" });
      brregRow("910000003", "Ny Gard", { poststed: "Vik", kommune: "Vik", hjemmeside: "https://nygard-vik.no", email: "Post@EpostGard.no" });
      brregRow("910000004", "Kjent Gard", { hjemmeside: "https://kjentgard-ny.no" });
      brregRow("910000005", "Kommune Gard", { poststed: "Osa", kommune: "Ulvik", hjemmeside: "https://kommunegard.no" });
      brregRow("910000006", "Klar Brreg", { poststed: "Vik", kommune: "Vik", hjemmeside: "https://klarbrreg.no" });
      brregRow("910000007", "Klar Sok", { poststed: "Vik", kommune: "Vik", status: "found", found: "https://klarsok.no" });
      brregRow("910000008", "Ikke Sokt", { poststed: "Vik", kommune: "Vik" });
      brregRow("910000009", "Fant Ingen", { poststed: "Vik", kommune: "Vik", status: "not_found", searchedAt: "2026-11-29T00:00:00.000Z" });
      const r = await screen.runDiscoveryPrescreen(db, { cap: 500, now: NOW });
      const rows = db.prepare(`SELECT candidate_key, screen_status, screen_match_agent_id, screen_match_kind FROM discovery_candidate_screen WHERE source = 'brreg' ORDER BY candidate_key`).all()
        .map((x: any) => [x.candidate_key, x.screen_status, x.screen_match_agent_id, x.screen_match_kind]);
      assertEq(rows, [
        ["910000001", "dublett", "a-org", "org_nr"],
        ["910000002", "dublett", "a-site", "website_domain"],
        ["910000003", "dublett", "a-mail", "email"],
        ["910000004", "dublett", "a-name", "name_place"],
        ["910000005", "dublett", "a-kommune", "name_place"],
        ["910000006", "klar", null, null],
        ["910000007", "klar", null, null],
        ["910000008", "uten_nettside", null, null],
        ["910000009", "uten_nettside", null, null],
      ], "b3 (AK1): dublett on org.nr / domain / e-mail / name+place (poststed or kommune); klar with Brreg's or a found site; unsearched and not-found rows are uten_nettside");
      assertEq(r.by_source.brreg, { klar: 2, dublett: 5, uten_nettside: 2 }, "b3: per-source counts");
    });

    // ── b4 ready list (AK2) ──
    await scenario("b4", async () => {
      brregRow("920000001", "Klar Brreg", { poststed: "Vik", kommune: "Vik", hjemmeside: "https://klarbrreg.no", email: "hemmelig@klarbrreg.no", firstSeen: "2026-10-01T00:00:00.000Z" });
      brregRow("920000002", "Klar Sok", { poststed: "Vik", kommune: "Vik", status: "found", found: "https://klarsok.no", firstSeen: "2026-10-02T00:00:00.000Z" });
      brregRow("920000003", "Ikke Sokt", { poststed: "Vik", kommune: "Vik", firstSeen: "2026-09-01T00:00:00.000Z" });
      await screen.runDiscoveryPrescreen(db, { cap: 500, now: NOW });
      const l = await screen.listDiscoveryReadyCandidates(db, 50);
      assertEq([l.remaining_klar, l.candidates.map((c) => [c.source, c.candidate_key, c.website, c.website_source, c.org_nr, c.kommunenummer])], [2, [
        ["brreg", "920000001", "https://klarbrreg.no", "brreg", "920000001", "4621"],
        ["brreg", "920000002", "https://klarsok.no", "search", "920000002", "4621"],
      ]], "b4 (AK2): only klar Brreg rows, oldest first, with org_nr / kommunenummer / where the website came from");
      assertEq([l.candidates[0].place, l.candidates[0].source_url, "email" in (l.candidates[0] as object)],
        ["Vik", "https://data.brreg.no/enhetsregisteret/oppslag/enheter/920000001", false], "b4: place, Brreg source page; the Brreg e-mail is never served");
      agent("a-now", { name: "Helt Nytt Navn", city: "Oslo", orgNr: "920000001" });
      const after = await screen.listDiscoveryReadyCandidates(db, 50);
      assertEq([after.remaining_klar, after.candidates.map((c) => c.candidate_key)], [1, ["920000002"]], "b4 (AK2): an org registered since (org.nr on an active profile) disappears at once");
    });

    // ── b4b (review N2/N6) unusable Brreg hjemmeside; served URL form ──
    await scenario("b4b", async () => {
      brregRow("921000001", "Face Gard", { poststed: "Vik", kommune: "Vik", hjemmeside: "https://www.facebook.com/facegard", status: "pending" });
      brregRow("921000002", "Bar Domene", { poststed: "Vik", kommune: "Vik", hjemmeside: "www.bardomene.no" });
      await screen.runDiscoveryPrescreen(db, { cap: 500, now: NOW });
      const st = db.prepare(`SELECT screen_status FROM discovery_candidate_screen WHERE candidate_key = '921000001'`).get();
      const l = await screen.listDiscoveryReadyCandidates(db, 50);
      assertEq([st.screen_status, l.candidates.map((c) => [c.candidate_key, c.website])], ["uten_nettside", [["921000002", "https://www.bardomene.no"]]],
        "b4b: a pending row whose Brreg hjemmeside is a social host is uten_nettside and not on the ready list; a bare Brreg hjemmeside is served as a full URL");
    });

    // ── b7 (review B1) performance: selection and screening against many rows ──
    await scenario("b7", async () => {
      const insA = db.prepare(
        `INSERT INTO agents (id, name, description, provider, contact_email, url, role, api_key, city, vertical_id, is_active, org_nr)
         VALUES (?, ?, 'test', 'test', 'kontakt@rettfrabonden.com', ?, 'producer', ?, ?, 'rfb', 1, ?)`,
      );
      const insB = db.prepare(
        `INSERT INTO brreg_discovery_candidates (orgnr, name, brreg_navn, poststed, kommune, kommunenummer, website_search_status, first_seen_at, last_seen_at)
         VALUES (?, ?, ?, ?, ?, '4621', 'pending', ?, ?)`,
      );
      db.transaction(() => {
        for (let i = 0; i < 5000; i++) insA.run(`pf-${i}`, `Profil Gard ${i}`, `https://pf${i}.no`, `k-pf-${i}`, `Sted${i % 300}`, String(970000000 + i));
        // The 50 oldest pending rows are registered orgs (skipped), then 9950 searchable ones.
        for (let i = 0; i < 10000; i++) {
          const orgnr = String(i < 50 ? 970000000 + i : 980000000 + i);
          const fs = `2026-01-01T00:00:${String(Math.floor(i / 1000)).padStart(2, "0")}.${String(i % 1000).padStart(3, "0")}Z`;
          insB.run(orgnr, `Kandidat ${i}`, `KANDIDAT ${i}`, `Sted${i % 300}`, `Sted${i % 300}`, fs, fs);
        }
      })();
      const t0 = Date.now();
      const rows = await bd.selectBrregWebsiteSearchRows(db, NOW, 40);
      const ms = Date.now() - t0;
      if (log) console.log(`  [b7] select 40 of 10000 pending × 5000 profiles: ${ms} ms`);
      assertEq([rows.length, rows[0].orgnr, ms < 500], [40, String(980000050), true], `b7: selection skips registered orgs, fills the cap, stays fast (${ms} ms < 500 ms)`);
      const t1 = Date.now();
      const p = await screen.runDiscoveryPrescreen(db, { cap: 500, now: NOW });
      const pms = Date.now() - t1;
      if (log) console.log(`  [b7] prescreen 500 brreg rows × 5000 profiles: ${pms} ms`);
      assertEq([p.screened, p.dublett >= 50, pms < 4000], [500, true, true], `b7: pre-screen of 500 Brreg rows (org.nr via one Map) stays bounded (${pms} ms < 4000 ms)`);
    });

    // ── b5 the search function itself (route machinery, stubbed fetch + search) ──
    await scenario("b5", async () => {
      const page = (host: string, body: string) => ({
        ok: true, status: 200, url: `https://${host}/`,
        headers: { get: (n: string) => (n.toLowerCase() === "content-type" ? "text/html; charset=utf-8" : null) },
        arrayBuffer: async () => new TextEncoder().encode(`<html><head><title>${host}</title></head><body>${body}</body></html>`).buffer,
      });
      const notFound = { ok: false, status: 404, url: undefined, headers: { get: () => null }, arrayBuffer: async () => new ArrayBuffer(0) };
      const sites = new Map<string, string>();
      const fetchCalls: string[] = [];
      globalThis.fetch = (async (url: string | URL | Request) => {
        const host = new URL(String(url)).hostname;
        fetchCalls.push(host);
        const body = sites.get(host);
        return (body === undefined ? notFound : page(host, body)) as unknown as Response;
      }) as typeof fetch;
      const searchQueries: string[] = [];
      wd.__setRfbWdSearchForTesting(async (q) => {
        searchQueries.push(q);
        return [{ url: "https://www.searchfound.no/om", title: "x", description: "x" } as any];
      });
      const ctx = () => ({ existingHosts: new Set<string>(), hostsProposedThisBatch: new Set<string>(), fallbackCounters: { attempted: 0, verified: 0 }, remainingMs: () => 60_000 });

      // c6 — the e-mail domain is the first host, on the same evidence bar.
      sites.set("lyngmo.no", "Nyhage Gård på Voss. Vi selger egg og kjøtt.");
      sites.set("annetfirma.no", "Rørlegger i Bergen. Ring oss i dag.");
      const target = { name: "Nyhage Gård", orgNr: "930000001", kommune: "Voss", poststed: "Voss" };
      const h1 = await wd.findRfbWebsiteForUnregisteredCandidate({ ...target, hintHosts: ["lyngmo.no"] }, ctx());
      assertEq([h1.outcome, h1.outcome === "found" ? h1.host : null, [...new Set(fetchCalls)]], ["found", "lyngmo.no", ["lyngmo.no"]], "c6: the hint host is tried before the name-guessed ones");
      const h2 = await wd.findRfbWebsiteForUnregisteredCandidate({ ...target, hintHosts: ["annetfirma.no"] }, ctx());
      assertEq([h2.outcome, fetchCalls.includes("annetfirma.no")], ["not_found", true], "c6: a hint host without the name and the place is not taken");
      searchQueries.length = 0;

      const guessed = gardssalgWebsiteCandidateHosts("Nyhage Gård")[0];
      sites.set(guessed, "Velkommen til Nyhage Gård på Voss. Vi selger kjøtt.");
      const a = await wd.findRfbWebsiteForUnregisteredCandidate({ name: "Nyhage Gård", orgNr: "930000001", kommune: "Voss", poststed: "Voss" }, ctx());
      assertEq([a.outcome, a.outcome === "found" ? a.host : null, a.outcome === "found" ? [a.evidence.name_found, a.evidence.place_found] : null, searchQueries.length],
        ["found", guessed, [true, true], 0], "b5: a name-guessed host whose page shows name AND place → found (no search needed)");

      sites.clear();
      sites.set(gardssalgWebsiteCandidateHosts("Bare Navn Gard")[0], "Bare Navn Gard selger egg.");
      const b = await wd.findRfbWebsiteForUnregisteredCandidate({ name: "Bare Navn Gard", orgNr: "930000002", kommune: "Voss", poststed: "Voss" }, ctx());
      assertEq([b.outcome, b.outcome === "not_found" ? b.reason : null, searchQueries.length], ["not_found", "evidence_mismatch", 1],
        "b5: a page with the name but not the place is not enough; tier 2 search ran once on the miss");

      sites.clear();
      sites.set("searchfound.no", "Org.nr 930 000 003 — vi selger honning.");
      const c = await wd.findRfbWebsiteForUnregisteredCandidate({ name: "Honning Hagen", orgNr: "930000003", kommune: "Voss", poststed: "Voss" }, ctx());
      assertEq([c.outcome, c.outcome === "found" ? [c.candidate_url, c.evidence.org_nr_found, c.search_attempted] : null], ["found", ["https://searchfound.no", true, true]],
        "b5: the org.nr on a page found by the search → found");

      const d = await wd.findRfbWebsiteForUnregisteredCandidate({ name: "Honning Hagen", orgNr: "930000003", kommune: "Voss", poststed: "Voss" }, { ...ctx(), existingHosts: new Set(["searchfound.no"]) });
      assertEq([d.outcome, d.outcome === "not_found" ? d.excluded.some((x) => x.host === "searchfound.no" && x.reason === "host_already_in_use") : null], ["not_found", true],
        "b5: a host already used by a profile is excluded");
      const e = await wd.findRfbWebsiteForUnregisteredCandidate({ name: "Honning Hagen", orgNr: "930000003", kommune: "Voss", poststed: "Voss" }, { ...ctx(), remainingMs: () => 0 });
      assertEq(e.outcome, "abandoned", "b5: no budget left → abandoned, nothing concluded");
      assertEq([db.prepare(`SELECT COUNT(*) AS n FROM agent_knowledge`).get().n, db.prepare(`SELECT COUNT(*) AS n FROM sqlite_master WHERE name = 'agents_website_review_queue'`).get().n === 0
        || db.prepare(`SELECT COUNT(*) AS n FROM agents_website_review_queue`).get().n === 0], [0, true], "b5: writes no agent_knowledge row and no review-queue row");
      assertEq(fetchCalls.every((h) => !h.includes("brreg")), true, "b5: only the stubbed fetch was used");
    });

    // ── c1 the words ──
    {
      const ds = require("./brreg-direct-sales") as typeof import("./brreg-direct-sales");
      const hit = (t: string | null, n: string | null = null) => ds.directSalesWord(t, n);
      const yes: Array<[string, string]> = [
        ["Jordbruk, skiferbrudd, gårdsbutikk.", "gårdsbutikk"],
        ["Gardsutsal og kafé.", "gardsutsal"],
        ["Produksjon av gards- mat.", "gardsmat"],
        ["Dyrking av bær til selvplukk.", "selvplukk"],
        ["Sjølvplukk av jordbær", "sjølvplukk"],
        ["Markedshage med grønnsaker.", "markedshage"],
        ["Andelslandbruk med medlemmer.", "andelslandbruk"],
        ["Selges på messer og via REKO-ringen Grenland.", "reko-ring"],
        ["Salg via REKO og marked.", "reko"],
        ["Salg av honning direkte til forbruker.", "direkte til forbruker"],
        ["Småskala grønnsaksproduksjon for direktesalg.", "direktesalg"],
        ["Skogsdrift og produksjon av lokal mat.", "lokal mat"],
        ["Utmarksbeite, gårdssalg.", "gårdssalg"],
        ["Gårdsutsalg.", "gårdsutsalg"],
        ["Gardssal av egg.", "gardssal"],
        ["Gårds butikk og kafé.", "gårds butikk"],
        ["Foredling og sal av gardsprodukt.", "gardsprodukt"],
        ["Torgsalg av bær.", "torgsalg"],
        ["Salg av egg og kjøtt fra gården.", "salg av egg og kjøtt fra gården"],
        ["Sal av lammekjøt frå eigen gard.", "sal av lammekjøt frå eigen gard"],
      ];
      assertEq(yes.map(([t]) => hit(ds.brregActivityText({ aktivitet: [t] }))), yes.map(([, w]) => w), "c1: words for direct food sales, bokmål and nynorsk");
      const no = [
        "Direktesalg av velværeprodukter. Hudanalyse.",
        "Konsulent, salg direkte til kunder av programvare.",
        "Rekonstruksjon og rekondisjonering av bil.",
        "Gårdsdrift, gårdsmatrikkel og gårdsarbeid.",
        "Salg av klær direkte til forbruker, også lokale materialer.",
        "Eiendom: utleie av gårdsbygninger.",
        "Utleie av gårdssal, matservering.",
        "Bygg i lokale materialer, matservering.",
        "Bygg i lokalt materiale, matservering.",
        "Salg av tømmer og ved fra gården.",
        "Import og salg av kjøtt. Kontor i Gardveien, varer fra Danmark.",
        "",
      ];
      assertEq(no.map((t) => hit(t || null)), no.map(() => null), "c1: general sales words without a food, and longer words that only contain one, do not count");
      assertEq([hit(null, "DALHEIM GÅRDSYSTERI AS"), hit("Eiendom.", "SKJÆVELAND GARDSUTSALG"), hit("Storfe.", "REKORD GARD"), hit("Klær.", "NYGÅRD BUTIKK AS")], ["gårdsysteri", "gardsutsalg", null, null], "c1: the name counts too, but a surname before «butikk» does not");
      assertEq([
        ds.brregActivityText({ aktivitet: ["Produksjon av grøn-", "saker og egg."], vedtektsfestetFormaal: ["Produksjon av grønsaker og egg."] }),
        ds.brregActivityText({ aktivitet: ["Dyrking av frukt-", "og bær, korn-", "eller grøn-", "saker."] }),
        ds.brregActivityText({ aktivitet: "Sauehold", vedtektsfestetFormaal: ["Drift av gard."] }),
        ds.brregActivityText({}),
        ds.brregActivityText({ aktivitet: ["x".repeat(2000)] })?.length,
      ], ["Produksjon av grønsaker og egg.", "Dyrking av frukt- og bær, korn- eller grønsaker.", "Sauehold Drift av gard.", null, ds.BRREG_ACTIVITY_MAX_CHARS], "c1: broken lines joined, but not «frukt- og bær», the same purpose not repeated, length bounded");
    }

    // ── c2 harvest filters ──
    await scenario("c2", async () => {
      const units = (code: string): Enhet[] => [
        enhet(`800${code.replace(".", "")}` + "1", "VANLIG BRUK", { nace1: code, aktivitet: ["Husdyrhold."] }),
        enhet(`800${code.replace(".", "")}` + "2", "BUTIKK BRUK", { nace1: code, aktivitet: ["Husdyrhold og gårdsbutikk."] }),
        enhet(`800${code.replace(".", "")}` + "3", "SIDE BRUK", { nace1: code, hjemmeside: "www.sidebruk.no" }),
        enhet(`800${code.replace(".", "")}` + "4", "POST BRUK", { nace1: code, epost: "post@postbruk.no" }),
        enhet(`800${code.replace(".", "")}` + "5", "GRATIS BRUK", { nace1: code, epost: "bruk@gmail.com" }),
      ];
      const run = async (code: string) => {
        const r = await bd.harvestBrregDiscoveryCandidates(db, { cursor: { code_idx: 0, page: 0 }, maxPages: 1, now: NOW, fetchImpl: brregStub({ [code]: [units(code)] }, []), pauseMs: 0, codes: [code] });
        const names = db.prepare(`SELECT name FROM brreg_discovery_candidates WHERE harvest_nace = ? ORDER BY orgnr`).all(code).map((x: any) => x.name);
        return [names, r.stored_new, r.skipped_no_signal, r.with_direct_sales];
      };
      assertEq(await run("01.130"), [["Butikk Bruk"], 1, 4, 1], "c2: a direct-sales-only code stores only the unit that says it sells directly");
      assertEq(await run("01.410"), [["Butikk Bruk", "Side Bruk", "Post Bruk"], 3, 2, 1], "c2: 01.410 stores units with the word, a website or an own e-mail domain; free mail is no sign");
      assertEq(await run("10.710"), [["Vanlig Bruk", "Butikk Bruk", "Side Bruk", "Post Bruk", "Gratis Bruk"], 5, 0, 1], "c2: the first codes store every live unit as before");
      const r = db.prepare(`SELECT activity_text, direct_sales, search_priority FROM brreg_discovery_candidates WHERE harvest_nace = '10.710' ORDER BY orgnr`).all().map((x: any) => [x.direct_sales, x.search_priority]);
      assertEq(r, [[null, 0], ["gårdsbutikk", 2], [null, 0], [null, 1], [null, 0]], "c2: the word and the search priority are stored");
      // A stored unit stays when it no longer matches, and is updated.
      await bd.harvestBrregDiscoveryCandidates(db, { cursor: { code_idx: 0, page: 0 }, maxPages: 1, now: NOW, pauseMs: 0, codes: ["01.130"],
        fetchImpl: brregStub({ "01.130": [[enhet("800011302", "BUTIKK BRUK", { nace1: "01.130" }), enhet("800011309", "NYTT BRUK", { nace1: "01.130" })]] }, []) });
      assertEq([row("800011302")?.direct_sales, row("800011302")?.search_priority, row("800011309") ?? null], [null, 0, null],
        "c2: a stored unit stays when it no longer says so, a new one without the word is left out");
    });

    // ── c3 the code lists ──
    assertEq([
      new Set(bd.BRREG_DISCOVERY_HARVEST_CODES).size === bd.BRREG_DISCOVERY_HARVEST_CODES.length,
      bd.BRREG_DISCOVERY_NACE_CODES.every((c) => bd.BRREG_DISCOVERY_HARVEST_CODES.includes(c)),
      bd.BRREG_DISCOVERY_NACE_CODES.length,
      bd.BRREG_DISCOVERY_DIRECT_SALES_ONLY_CODES.some((c) => bd.BRREG_DISCOVERY_NACE_CODES.includes(c)),
      bd.BRREG_DISCOVERY_HARVEST_CODES.length,
      bd.BRREG_DISCOVERY_HARVEST_CODES.every((c) => /^\d{2}\.\d{3}( Å-A)?$/.test(c)),
      bd.BRREG_DISCOVERY_HARVEST_CODES.slice(26, 28),
      bd.BRREG_DISCOVERY_HARVEST_CODES.slice(28),
    ], [true, true, 13, false, 31, true, ["01.451", "01.410"], ["01.110 Å-A", "01.451 Å-A", "01.410 Å-A"]],
      "c3: the harvest reads every code once; the filtered codes are not among the 13 food codes a registration accepts; the large livestock codes last, then the end of the alphabet");

    // ── c8 past the 10 000 hits Brønnøysund serves ──
    await scenario("c8", async () => {
      const urls: string[] = [];
      const page = (total: number, units: any[]) => (async (url: any) => {
        urls.push(String(url).replace(/^.*\?/, ""));
        return { ok: true, status: 200, json: async () => ({ _embedded: { enheter: units }, page: { totalPages: total } }) } as any;
      }) as unknown as typeof fetch;
      const at = (code: string, p: number, total: number, units: any[] = [enhet("980000001", "ØSTRE BRUK GARDSBUTIKK", { nace1: "01.110" })]) =>
        bd.harvestBrregDiscoveryCandidates(db, { cursor: { code_idx: 0, page: p }, maxPages: 1, now: NOW, pauseMs: 0, codes: [code, "10.710"], fetchImpl: page(total, units) });
      const TAIL = `01.110${bd.BRREG_DISCOVERY_TAIL}`;
      const next = [(await at(TAIL, 0, 121)).next_cursor, (await at(TAIL, 19, 121)).next_cursor, (await at(TAIL, 20, 121)).next_cursor, (await at(TAIL, 0, 80)).next_cursor, (await at("01.110", 98, 121)).next_cursor, (await at("01.110", 99, 121)).next_cursor];
      assertEq(next, [{ code_idx: 0, page: 1 }, { code_idx: 0, page: 20 }, { code_idx: 1, page: 0 }, { code_idx: 1, page: 0 }, { code_idx: 0, page: 99 }, { code_idx: 1, page: 0 }],
        "c8: from the end only the pages the round from the start does not reach (121 pages: 21); one page when the code is not that long");
      assertEq([urls[0], urls[4]], ["naeringskode=01.110&size=100&page=0&sort=navn,desc", "naeringskode=01.110&size=100&page=98"], "c8: the same code, read from the end");
      assertEq([row("980000001")?.harvest_nace, row("980000001")?.direct_sales], ["01.110", "gardsbutikk"], "c8: stored under the code itself");
      await at(TAIL, 0, 121, [enhet("980000002", "ØVRE BRUK", { nace1: "01.110" })]);
      assertEq(row("980000002") ?? null, null, "c8: the filter of the code applies there too");
    });

    // ── c4 website search order ──
    await scenario("c4", async () => {
      brregRow("930000001", "Eldst Uten Tegn", { firstSeen: "2026-09-01T00:00:00.000Z" });
      brregRow("930000002", "Post Gard", { email: "ola@postgard.no", firstSeen: "2026-10-01T00:00:00.000Z" });
      brregRow("930000003", "Nyest Gårdsbutikk", { firstSeen: "2026-11-01T00:00:00.000Z" });
      brregRow("930000004", "Gratis Gard", { email: "gard@online.no", firstSeen: "2026-09-02T00:00:00.000Z" });
      brregRow("930000005", "Sokt Med Post", { email: "post@soktmedpost.no", status: "not_found", searchedAt: "2026-11-25T00:00:00.000Z", firstSeen: "2026-10-02T00:00:00.000Z" });
      brregRow("930000006", "Sokt Uten Post", { status: "not_found", searchedAt: "2026-11-25T00:00:00.000Z" });
      const seen: Array<[string, readonly string[] | undefined]> = [];
      const r = await bd.runBrregWebsiteSearch(db, { cap: 5, now: NOW, deadlineMs: Date.now() + 60_000, finder: async (t) => {
        seen.push([t.orgNr ?? "", t.hintHosts]);
        return { outcome: "not_found", reason: "no_candidate_verified", tried: [], excluded: [], search_attempted: true };
      } });
      assertEq(seen, [["930000003", []], ["930000002", ["postgard.no"]], ["930000005", ["soktmedpost.no"]], ["930000001", []], ["930000004", []]],
        "c4: direct-sales word first, then own e-mail domain (also one searched before the domain could be tried), then the rest by age; the domain is passed as a host to try");
      assertEq([r.searched, row("930000005").search_priority], [5, 1], "c4: rows from before the column got their priority");
      const again = await bd.runBrregWebsiteSearch(db, { cap: 5, now: NOW, deadlineMs: Date.now() + 60_000, finder: finderFrom({}, []) });
      assertEq(again.selected, 0, "c4: searched once, not again the same night");
      // A new e-mail domain in Brreg makes a not_found row searchable again; the same domain does not.
      const harvest = (epost: string) => bd.harvestBrregDiscoveryCandidates(db, { cursor: { code_idx: 0, page: 0 }, maxPages: 1, now: NOW, pauseMs: 0, codes: ["10.710"],
        fetchImpl: brregStub({ "10.710": [[enhet("930000002", "POST GARD", { epost })]] }, []) });
      await harvest("kari@postgard.no");
      const same = row("930000002").website_search_status;
      await harvest("kari@nygard-mat.no");
      assertEq([same, row("930000002").website_search_status], ["not_found", "pending"], "c4: only a new own domain puts a searched row back in line");
      // Searched before the domain could be tried, and read again by the harvest before the search job filled in its priority.
      brregRow("930000007", "Tidlig Gard", { email: "post@tidliggard.no", status: "not_found", searchedAt: "2026-11-25T00:00:00.000Z" });
      await bd.harvestBrregDiscoveryCandidates(db, { cursor: { code_idx: 0, page: 0 }, maxPages: 1, now: NOW, pauseMs: 0, codes: ["10.710"],
        fetchImpl: brregStub({ "10.710": [[enhet("930000007", "TIDLIG GARD", { epost: "post@tidliggard.no" })]] }, []) });
      assertEq([row("930000007").website_search_status, row("930000007").search_priority], ["pending", 1], "c4: the harvest too puts back a row whose domain was never tried");
      assertEq(["a@gmail.com", "a@online.no", "a@facebook.com", "a@gard.wixsite.com", "ikke-epost", "", "a@www.gard.no", "a@mail.gard.no", "a@gård.no"].map((e) => bd.ownDomainFromBrregEmail(e)),
        [null, null, null, null, null, null, "gard.no", "gard.no", "gård.no"], "c4: free mail, internet providers and social hosts are not an own domain");
    });

    // ── c5 ready list order and fields ──
    await scenario("c5", async () => {
      brregRow("940000001", "Eldst Svak", { hjemmeside: "https://eldstsvak.no", firstSeen: "2026-09-01T00:00:00.000Z" });
      brregRow("940000002", "Eldre Vanlig", { hjemmeside: "https://eldrevanlig.no", firstSeen: "2026-10-01T00:00:00.000Z" });
      brregRow("940000003", "Nyest Direkte", { hjemmeside: "https://nyestdirekte.no", firstSeen: "2026-11-20T00:00:00.000Z" });
      brregRow("940000004", "Svak Direkte", { hjemmeside: "https://svakdirekte.no", firstSeen: "2026-11-21T00:00:00.000Z" });
      db.prepare(`UPDATE brreg_discovery_candidates SET nace_code = '47.270' WHERE orgnr IN ('940000001', '940000004')`).run();
      for (const [i, c] of ["01.452", "01.500"].entries()) {
        brregRow(`94000001${i}`, `Eldst Kode ${c}`, { hjemmeside: `https://kode${i}.no`, firstSeen: `2026-08-0${i + 1}T00:00:00.000Z` });
        db.prepare(`UPDATE brreg_discovery_candidates SET nace_code = ? WHERE orgnr = ?`).run(c, `94000001${i}`);
      }
      db.prepare(`UPDATE brreg_discovery_candidates SET direct_sales = 'gårdsbutikk', activity_text = 'Sau og gårdsbutikk.' WHERE orgnr IN ('940000003', '940000004')`).run();
      db.prepare(`INSERT INTO bm_unmatched_candidates (slug, name, city, source_url, website, first_seen, last_seen) VALUES ('bm-gard', 'Bm Gard', 'Voss', 'https://bondensmarked.no/produsenter/bm-gard', 'https://bmgard.no', '2026-11-10T00:00:00.000Z', '2026-11-10T00:00:00.000Z')`).run();
      await screen.runDiscoveryPrescreen(db, { cap: 500, now: NOW });
      const l = await screen.listDiscoveryReadyCandidates(db, 50);
      assertEq(l.candidates.map((c) => [c.candidate_key, c.nace_code, c.direct_sales, c.activity]), [
        ["bm-gard", null, null, null],
        ["940000003", "01.410", "gårdsbutikk", "Sau og gårdsbutikk."],
        ["940000004", "47.270", "gårdsbutikk", "Sau og gårdsbutikk."],
        ["940000002", "01.410", null, null],
        ["940000010", "01.452", null, null],
        ["940000011", "01.500", null, null],
        ["940000001", "47.270", null, null],
      ], "c5: listings and direct sellers first, other Brreg rows next, low-yield codes last; nace_code, word and activity are served");
      assertEq((await screen.listDiscoveryReadyCandidates(db, 2)).candidates.map((c) => c.candidate_key), ["bm-gard", "940000003"], "c5: a short page holds the first ranks");
    });

    // ── c7 an older table ──
    await scenario("c7", async () => {
      db.exec(`DROP TABLE brreg_discovery_candidates`);
      db.exec(`CREATE TABLE brreg_discovery_candidates (orgnr TEXT PRIMARY KEY, name TEXT NOT NULL, brreg_navn TEXT NOT NULL, poststed TEXT, kommune TEXT, kommunenummer TEXT,
        nace_code TEXT, harvest_nace TEXT, brreg_hjemmeside TEXT, brreg_email TEXT, website_search_status TEXT NOT NULL, website_search_reason TEXT, found_website TEXT, found_host TEXT,
        found_evidence TEXT, searched_at TEXT, first_seen_at TEXT NOT NULL, last_seen_at TEXT NOT NULL)`);
      brregRow("960000001", "Gammel Rad", { poststed: "Vik", kommune: "Vik", hjemmeside: "https://gammelrad.no" });
      await screen.runDiscoveryPrescreen(db, { cap: 10, now: NOW });
      const l = await screen.listDiscoveryReadyCandidates(db, 10);
      assertEq(l.candidates.map((c) => [c.candidate_key, c.direct_sales]), [["960000001", null]], "c7: the columns are added to an existing table and its rows still served");
      bd.ensureBrregDiscoveryCandidatesTable(db);
      assertEq(db.prepare(`SELECT COUNT(*) AS n FROM pragma_table_info('brreg_discovery_candidates')`).get().n, 21, "c7: adding them is idempotent");
    });

    // ── b6 nightly wiring ──
    const CAPS_ZERO = {
      RFB_ENRICHMENT_NIGHTLY_ENABLED: "1",
      RFB_ENRICHMENT_CAP_URL_CHECK: "0",
      RFB_ENRICHMENT_CAP_EMAIL_DOMAIN_WEBSITE: "0",
      RFB_ENRICHMENT_CAP_BRREG: "0",
      RFB_ENRICHMENT_CAP_BM_SLUGS: "0",
      RFB_ENRICHMENT_CAP_CONTACT_EXTRACTION: "0",
      RFB_ENRICHMENT_CAP_CONTENT: "0",
      RFB_ENRICHMENT_CAP_REVERIFY: "0",
    };
    const run = (deps: any) => {
      job.__resetRfbEnrichmentRunInFlightForTesting();
      return job.runRfbEnrichmentNightly({ apply: true, trigger: "manual", now: NOW, deps: { executors: {}, ...deps } });
    };
    await scenario("b6", async () => {
      Object.assign(process.env, CAPS_ZERO, { RFB_ENRICHMENT_CAP_BRREG_DISCOVERY_PAGES: "1", RFB_ENRICHMENT_CAP_BRREG_WEBSITE_SEARCH: "2" });
      const calls: string[] = [];
      const units = [
        enhet("940000001", "SOKT GARD", { poststed: "VIK", kommune: "VIK" }),
        enhet("940000002", "SIDE GARD", { poststed: "VIK", kommune: "VIK", hjemmeside: "sidegard-vik.no" }),
        enhet("940000003", "INGEN GARD", { poststed: "VIK", kommune: "VIK" }),
        enhet("940000004", "VENTER GARD", { poststed: "VIK", kommune: "VIK" }),
      ];
      const firstCode = bd.BRREG_DISCOVERY_HARVEST_CODES[0];
      const seen: string[] = [];
      const r = await run({ brregDiscovery: { fetchImpl: brregStub({ [firstCode]: [units, []] }, calls), pauseMs: 0, finder: finderFrom({ "940000001": "found" }, seen) } });
      const b = r.brreg_discovery!;
      assertEq([calls, b.harvest.pages_fetched, b.harvest.stored_new, b.harvest.with_hjemmeside, b.harvest.next_cursor, b.harvest.skipped_reason],
        [[`${firstCode}:0`], 1, 4, 1, { code_idx: 0, page: 1 }, null], "b6: harvest runs in the nightly job within its page cap and reports counts");
      assertEq([b.website_search.cap, b.website_search.selected, b.website_search.searched, b.website_search.found, b.website_search.pending_left], [2, 2, 2, 1, 1],
        "b6: website search runs within its cap and reports searched / found / pending_left");
      assertEq([r.discovery_prescreen?.by_source?.brreg, b.stored, b.klar_stored], [{ klar: 2, dublett: 0, uten_nettside: 2 }, 4, 2],
        "b6: step 2d screens the Brreg rows in the same night (found + Brreg site → klar) and klar_stored is reported");
      assertEq(job.getRfbEnrichmentBrregDiscoveryCursor(db), { code_idx: 0, page: 1 }, "b6: the cursor is stored for the next night");
      assertEq([r.skipped_reason, r.envelope_recorded, r.steps.length], [null, true, 7], "b6: the run itself is unchanged (7 steps, envelope recorded)");
    });
    await scenario("b6 cap zero", async () => {
      Object.assign(process.env, CAPS_ZERO, { RFB_ENRICHMENT_CAP_BRREG_DISCOVERY_PAGES: "0", RFB_ENRICHMENT_CAP_BRREG_WEBSITE_SEARCH: "0" });
      const calls: string[] = [];
      const r = await run({ brregDiscovery: { fetchImpl: brregStub({}, calls), finder: finderFrom({}, []) } });
      assertEq([r.brreg_discovery?.harvest.skipped_reason, r.brreg_discovery?.website_search.skipped_reason, calls.length], ["cap_zero", "cap_zero", 0], "b6: cap 0 turns each step off");
    });
    await scenario("b6 test env", async () => {
      Object.assign(process.env, CAPS_ZERO);
      delete process.env.RFB_ENRICHMENT_CAP_BRREG_DISCOVERY_PAGES;
      delete process.env.RFB_ENRICHMENT_CAP_BRREG_WEBSITE_SEARCH;
      brregRow("950000001", "Ventende Gard");
      const r2 = await run({});
      assertEq([r2.brreg_discovery?.harvest.skipped_reason, r2.brreg_discovery?.harvest.cap_pages, r2.brreg_discovery?.website_search.skipped_reason, r2.brreg_discovery?.website_search.cap],
        ["test_env_no_fetch", 15, "test_env_no_fetch", 40], "b6: default caps 15 pages / 40 searches; under NODE_ENV=test without seams nothing reaches Brreg or the web");
    });
  } finally {
    globalThis.fetch = prevFetch;
    wd.__setRfbWdSearchForTesting(null);
    for (const k of ENV_KEYS) {
      if (prevEnv[k] === undefined) delete process.env[k];
      else process.env[k] = prevEnv[k];
    }
  }

  return { passed, failed, failures };
}

if (require.main === module) {
  runBrregDiscoveryCandidatesTests({ log: true }).then((s) => {
    console.log(`\n${s.passed} passed, ${s.failed} failed`);
    process.exit(s.failed > 0 ? 1 : 0);
  });
}
