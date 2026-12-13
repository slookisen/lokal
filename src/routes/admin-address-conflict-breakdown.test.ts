/**
 * admin-address-conflict-breakdown.test.ts — dev-request
 * 2026-11-15-rfb-adressekonflikt-smal-regel-torrkjoring, skive G1:
 * GET /admin/address-conflict-breakdown (src/routes/admin-address-conflict-
 * breakdown.ts), the READ-ONLY count of the address quarantine cohort.
 *
 * Covers:
 *   (a) 403 without X-Admin-Key.
 *   (b) AK1: 200, and the call writes nothing (total_changes unchanged,
 *       agents/agent_knowledge byte-identical).
 *   (c) AK2: sum_of_groups == total, and total == the hand-counted cohort.
 *   (d) grouping per fixture (same postnummer / same kommune / different
 *       kommune / postnummer missing or unknown / fewer than two sources).
 *   (e) cohort exclusions (inactive, other vertical, verified, no e-mail, no
 *       homepage, already sent, CRM-contacted, non-address quarantine).
 *   (f) brreg_vs_own_website dimension: count, by_group, examples.
 *   (g) examples capped at 10 per group, carry name + source + address.
 *   (h) pure classifyAddressValues / isBrregVsOwnWebsite.
 *   (i) skive G2: g2_dry_run (same-postcode rule forced on against the stored
 *       field_provenance): would_change, same_postcode_group_unchanged,
 *       flag_enabled, examples without e-mail/phone, and still no writes.
 *   (j) dev-request 2026-11-29-rfb-adresseregel-vid-adressen-stopper-ikke-
 *       profilen: AK3 kommune by NUMBER (two Herøy kommuner = different);
 *       ?rule=wide dry run (består / til dommeren / stoppes av annet, sum =
 *       total, otherwise_pool_ready, no writes, flag-independent); 400 on an
 *       unknown rule; address_uncertain_marked counts stored markers.
 *
 * All names and addresses are fictitious. Postnumre are real Kartverket
 * numbers (0150/0151 Oslo, 5003 Bergen) so the bundled lookup resolves them;
 * 9999 is not in the register.
 *
 * Exported runAdminAddressConflictBreakdownTests({log}) -> TestSummary, wired
 * into tests/test.ts. Standalone:
 *   npx tsx src/routes/admin-address-conflict-breakdown.test.ts
 */

import Database from "better-sqlite3";

export interface TestSummary {
  passed: number;
  failed: number;
  failures: string[];
}

function fakeRes() {
  const r: any = { statusCode: 200, body: undefined };
  r.status = (c: number) => { r.statusCode = c; return r; };
  r.json = (b: any) => { r.body = b; return r; };
  return r;
}

export async function runAdminAddressConflictBreakdownTests(opts: { log?: boolean } = {}): Promise<TestSummary> {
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
      const msg = `✗ ${label} — expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`;
      failures.push(msg);
      if (log) console.log("  " + msg);
    }
  }
  function assertTrue(cond: boolean, label: string): void {
    assertEq(cond, true, label);
  }

  const { __setDbForTesting, __initSchemaForTesting, getDb } = require("../database/init") as
    typeof import("../database/init");

  const prevDb = (() => {
    try { return getDb(); } catch { return undefined; }
  })();
  const prevAdminKey = process.env.ADMIN_KEY;
  const prevAnalyticsAdminKey = process.env.ANALYTICS_ADMIN_KEY;
  const G2_ENV = "RFB_ADDRESS_SAME_POSTCODE_RULE_ENABLED";
  const prevG2 = process.env[G2_ENV];
  const prevWide = process.env.RFB_ADDRESS_WIDE_RULE_ENABLED;

  const testDb = new Database(":memory:");
  testDb.pragma("journal_mode = DELETE");
  testDb.pragma("foreign_keys = OFF");
  const ADMIN_KEY = "acb-test-key";

  try {
    __setDbForTesting(testDb as any);
    __initSchemaForTesting(testDb as any);
    process.env.ADMIN_KEY = ADMIN_KEY;
    delete process.env.ANALYTICS_ADMIN_KEY;
    delete process.env[G2_ENV];

    const routePath = require.resolve("./admin-address-conflict-breakdown");
    delete require.cache[routePath];
    const mod = require("./admin-address-conflict-breakdown") as typeof import("./admin-address-conflict-breakdown");
    const layer = (mod.default as any).stack.find(
      (l: any) => l.route && l.route.path === "/" && l.route.methods && l.route.methods.get,
    );
    assertTrue(!!layer, "setup: GET / handler registered");
    const handler = layer.route.stack[0].handle;

    async function call(headers: Record<string, string> = { "x-admin-key": ADMIN_KEY }) {
      const res = fakeRes();
      await handler({ headers, query: {} } as any, res as any);
      return { status: res.statusCode as number, body: res.body as any };
    }

    function conflictVerdict(values: [string, string][]): string {
      return JSON.stringify({
        address: {
          agree: false,
          source_count: values.length,
          sources_used: values.map((v) => v[0]),
          verdict: "review_required",
          conflict: { values: values.map(([source, value]) => ({ source, value })), severity: "major" },
        },
      });
    }
    const UNCORROBORATED = JSON.stringify({
      address: { agree: false, source_count: 1, sources_used: ["homepage"], verdict: "review_required" },
    });

    function insert(o: {
      id: string;
      name: string;
      reviewReason: string;
      fieldProvenance?: string;
      status?: string;
      enrichment?: string;
      urlStatus?: number;
      active?: number;
      vertical?: string;
      email?: string | null;
      website?: string | null;
      contactEmail?: string;
    }): void {
      testDb.prepare(
        `INSERT INTO agents (id, name, description, provider, contact_email, url, role, api_key, vertical_id, created_at, is_active)
         VALUES (?, ?, 't', 't', ?, '', 'producer', ?, ?, '2026-01-01 00:00:00', ?)`,
      ).run(o.id, o.name, o.contactEmail ?? `${o.id}@eksempel.test`, `key-${o.id}`, o.vertical ?? "rfb", o.active ?? 1);
      testDb.prepare(
        `INSERT INTO agent_knowledge (agent_id, website, email, address, verification_status,
           verification_review_reason, field_provenance, updated_at, enrichment_status, url_last_status, url_last_probed)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        o.id,
        o.website === undefined ? `https://${o.id}.eksempel.test` : o.website,
        o.email === undefined ? `post@${o.id}.eksempel.test` : o.email,
        "Profilveien 1",
        o.status ?? "review_required",
        o.reviewReason,
        o.fieldProvenance ?? "{}",
        "2026-11-01T00:00:00Z",
        o.enrichment ?? "thin",
        o.urlStatus ?? null,
        o.urlStatus ? new Date().toISOString() : null,
      );
    }

    // ── cohort fixtures ──
    // 12 x same_postcode (cap test). G2: rows 01-03 carry the same Tier-A pair
    // in field_provenance (the rule would clear them); row 04 carries a
    // homepage + Tier-C (osm) pair (the <2 high-quality branch, unchanged);
    // 05: provenance that agrees WITHOUT the rule (newer than the stored
    // conflict) — pool_eligible on re-run but not a G2 change (review r1 N4);
    // 06: house number read as postcode by parseAddressCore, postcode missing
    // for the G2 extractor (review r1 B1) — unchanged;
    // 07-12 have no stored provenance (unchanged);
    // 13-22 are further Tier-A same-postnummer pairs (would change), so
    // would_change (13) exceeds the example cap (10) — G2b.
    const prov = (pairs: [string, string][]) =>
      JSON.stringify({
        address: pairs.map(([source_type, value]) => ({ value, source_type, fetched_at: "2026-11-01T00:00:00Z" })),
        phone: [{ value: "+47 91234567", source_type: "homepage", fetched_at: "2026-11-01T00:00:00Z" }],
      });
    for (let i = 1; i <= 22; i++) {
      const pairs: [string, string][] = [
        ["homepage", `Testveien ${i}, 0150 Oslo`],
        [i === 4 ? "osm" : "google_places", `Annenveien ${i}, 0150 Oslo`],
      ];
      insert({
        id: `acb-same-${String(i).padStart(2, "0")}`,
        name: `Testgard Lik ${String(i).padStart(2, "0")}`,
        reviewReason: conflictVerdict(pairs),
        fieldProvenance:
          i <= 4 || i >= 13 ? prov(pairs)
          : i === 5 ? prov([["homepage", "Testveien 5, 0150 Oslo"], ["google_places", "Testveien 5, 0150 Oslo"]])
          : i === 6 ? prov([["homepage", "Gardsveien 1500"], ["google_places", "Annenveien 6, 1500 Moss"]])
          : undefined,
      });
    }
    // same kommune, different postnummer; brreg vs own website
    insert({
      id: "acb-kom",
      name: "Testgard Kommune",
      reviewReason: conflictVerdict([
        ["brreg", "Kontorveien 2, 0150 Oslo"],
        ["homepage", "Gardsvegen 3, 0151 Oslo"],
      ]),
    });
    // different kommune; brreg vs own website (website_homepage form).
    // Otherwise pool-ready (rich + fresh 200 probe) for the wide dry run.
    insert({
      id: "acb-diff",
      enrichment: "rich",
      urlStatus: 200,
      name: "Testgard Ulik",
      reviewReason: conflictVerdict([
        ["brreg", "Kontorgata 4, 5003 Bergen"],
        ["website_homepage", "Gardsgata 4, 0150 Oslo"],
      ]),
      fieldProvenance: prov([
        ["brreg", "Kontorgata 4, 5003 Bergen"],
        ["homepage", "Gardsgata 4, 0150 Oslo"],
      ]),
    });
    // postnummer missing on one side
    insert({
      id: "acb-missing",
      name: "Testgard Mangler",
      reviewReason: conflictVerdict([
        ["homepage", "Testgata 5"],
        ["google_places", "Testgata 6, 0150 Oslo"],
      ]),
    });
    // postnummer not in the register
    insert({
      id: "acb-unknown",
      name: "Testgard Ukjent",
      reviewReason: conflictVerdict([
        ["brreg", "Testgata 7, 9999 Ingensted"],
        ["homepage", "Testgata 8, 0150 Oslo"],
      ]),
    });
    // address_uncorroborated: one source
    insert({
      id: "acb-one",
      name: "Testgard En Kilde",
      reviewReason: UNCORROBORATED,
      fieldProvenance: JSON.stringify({
        address: [{ value: "Enkildeveien 9, 0150 Oslo", source_type: "homepage", fetched_at: "2026-11-01T00:00:00Z" }],
      }),
    });

    // ── excluded fixtures (must not be counted) ──
    const conflict = conflictVerdict([["homepage", "X 1, 0150 Oslo"], ["google_places", "Y 2, 5003 Bergen"]]);
    insert({ id: "acb-x-inactive", name: "X Inaktiv", reviewReason: conflict, active: 0 });
    insert({ id: "acb-x-dental", name: "X Tannlege", reviewReason: conflict, vertical: "dental" });
    insert({ id: "acb-x-verified", name: "X Verifisert", reviewReason: conflict, status: "verified" });
    insert({ id: "acb-x-noemail", name: "X Uten epost", reviewReason: conflict, email: null });
    insert({ id: "acb-x-nosite", name: "X Uten side", reviewReason: conflict, website: null });
    insert({ id: "acb-x-sent", name: "X Sendt", reviewReason: conflict });
    testDb.prepare(
      `INSERT INTO outreach_sent_log (agent_id, recipient_email, sent_at, channel, vertical_id)
       VALUES (?, ?, ?, 'email', 'rfb')`,
    ).run("acb-x-sent", null, "2026-11-02T00:00:00Z");
    insert({ id: "acb-x-crm", name: "X Kontaktet", reviewReason: conflict, contactEmail: "kontaktet@eksempel.test" });
    testDb.prepare(`INSERT INTO crm_contacts (id, type, email) VALUES (?, 'producer', ?)`).run("acb-c1", "kontaktet@eksempel.test");
    testDb.prepare(`INSERT INTO crm_threads (id, contact_id) VALUES (?, ?)`).run("acb-t1", "acb-c1");
    testDb.prepare(
      `INSERT INTO crm_messages (id, thread_id, direction, from_email, sent_at) VALUES (?, ?, 'out', 'avsender@eksempel.test', ?)`,
    ).run("acb-m1", "acb-t1", "2026-11-03T00:00:00Z");
    insert({
      id: "acb-x-domain",
      name: "X Domene",
      reviewReason: JSON.stringify({
        address: { verdict: "pool_eligible", agree: true },
        domain_coherence: { coherent: false, reason: "mismatch" },
      }),
    });
    insert({
      id: "acb-x-insufficient",
      name: "X Ingen data",
      reviewReason: JSON.stringify({ address: { verdict: "data_insufficient", agree: false } }),
    });

    // AK3 (wide-rule dev-request): same kommune NAME, different kommunenummer:
    // 6070 Tjørvåg = Herøy (Møre og Romsdal, 1515), 8842 Brasøy = Herøy
    // (Nordland, 1818). Not counted in the totals below (the later section j
    // inserts it after the G1/G2 assertions).

    // ── (a) auth ──
    {
      const r = await call({});
      assertEq(r.status, 403, "a1: 403 without X-Admin-Key");
    }

    // ── (b) AK1: 200 and no writes ──
    const snapshot = () => JSON.stringify([
      testDb.prepare(`SELECT * FROM agents ORDER BY id`).all(),
      testDb.prepare(`SELECT * FROM agent_knowledge ORDER BY agent_id`).all(),
      testDb.prepare(`SELECT * FROM outreach_sent_log ORDER BY id`).all(),
    ]);
    const before = snapshot();
    const changesBefore = (testDb.prepare(`SELECT total_changes() AS c`).get() as any).c;
    const r = await call();
    const changesAfter = (testDb.prepare(`SELECT total_changes() AS c`).get() as any).c;
    assertEq(r.status, 200, "b1: AK1 200 with admin key");
    assertEq(changesAfter - changesBefore, 0, "b2: AK1 call adds 0 to total_changes");
    assertEq(snapshot(), before, "b3: AK1 agents/agent_knowledge/outreach_sent_log byte-identical");
    assertEq(r.body.read_only, true, "b4: read_only flag");

    // ── (c) AK2 ──
    const b = r.body;
    assertEq(b.total, 27, "c1: total = 22 same + kom + diff + missing + unknown + one");
    assertEq(b.sum_of_groups, b.total, "c2: AK2 sum_of_groups == total");
    const summed = b.groups.reduce((s: number, g: any) => s + g.count, 0);
    assertEq(summed, b.total, "c3: AK2 summing groups[].count gives total");
    assertEq(b.by_quarantine_reason, { address_conflict: 26, address_uncorroborated: 1 }, "c4: by_quarantine_reason");

    // ── (d) grouping ──
    const g = (name: string) => b.groups.find((x: any) => x.group === name);
    const ids = (name: string) => g(name).examples.map((e: any) => e.agent_id);
    assertEq(b.groups.map((x: any) => x.group), [
      "same_postcode",
      "same_kommune_different_postcode",
      "different_kommune",
      "postcode_missing_or_unknown",
      "fewer_than_two_sources",
    ], "d0: group order");
    assertEq(g("same_postcode").count, 22, "d1: same_postcode = 22");
    assertEq(g("same_kommune_different_postcode").count, 1, "d2: same kommune, different postnummer = 1");
    assertEq(ids("same_kommune_different_postcode"), ["acb-kom"], "d2b: it is acb-kom");
    assertEq(ids("different_kommune"), ["acb-diff"], "d3: different kommune = acb-diff");
    assertEq(ids("postcode_missing_or_unknown").sort(), ["acb-missing", "acb-unknown"], "d4: missing/unknown postnummer");
    assertEq(ids("fewer_than_two_sources"), ["acb-one"], "d5: one source = acb-one");

    // ── (e) exclusions ──
    const allIds = b.groups.flatMap((x: any) => x.examples.map((e: any) => e.agent_id));
    assertTrue(!allIds.some((id: string) => id.startsWith("acb-x-")), "e1: no excluded fixture appears");

    // ── (f) brreg vs own website ──
    const pair = b.source_pairs.brreg_vs_own_website;
    assertEq(pair.count, 3, "f1: brreg_vs_own_website = kom + diff + unknown");
    assertEq(pair.by_group, {
      same_postcode: 0,
      same_kommune_different_postcode: 1,
      different_kommune: 1,
      postcode_missing_or_unknown: 1,
      fewer_than_two_sources: 0,
    }, "f2: by_group split");
    assertEq(
      Object.values(pair.by_group).reduce((s: number, n: any) => s + n, 0),
      pair.count,
      "f3: by_group sums to count",
    );
    assertEq(pair.examples.map((e: any) => e.agent_id).sort(), ["acb-diff", "acb-kom", "acb-unknown"], "f4: pair examples");

    // ── (g) examples ──
    assertEq(g("same_postcode").examples.length, 10, "g1: examples capped at 10");
    assertEq(b.examples_per_group, 10, "g2: examples_per_group");
    const kom = g("same_kommune_different_postcode").examples[0];
    assertEq(kom.name, "Testgard Kommune", "g3: example carries the business name");
    assertEq(kom.addresses, [
      { source: "brreg", address: "Kontorveien 2, 0150 Oslo", postcode: "0150", kommune: "Oslo", kommunenummer: "0301" },
      { source: "homepage", address: "Gardsvegen 3, 0151 Oslo", postcode: "0151", kommune: "Oslo", kommunenummer: "0301" },
    ], "g4: example carries both addresses with source, postnummer, kommune");
    assertEq(kom.quarantine_reason, "quarantine:address_conflict(major)", "g5: quarantine reason");
    const one = g("fewer_than_two_sources").examples[0];
    assertEq(one.addresses, [
      { source: "homepage", address: "Enkildeveien 9, 0150 Oslo", postcode: "0150", kommune: "Oslo", kommunenummer: "0301" },
    ], "g6: one-source example shows its stored provenance address");
    assertEq(one.quarantine_reason, "quarantine:address_uncorroborated", "g7: uncorroborated reason");

    // ── (h) pure helpers ──
    const KNR: Record<string, string> = { Oslo: "0301", Bergen: "4601" };
    const v = (source: string, postcode: string | null, kommune: string | null) =>
      ({ source, address: "x", postcode, kommune, kommunenummer: kommune ? KNR[kommune] ?? null : null });
    assertEq(mod.classifyAddressValues([]), "fewer_than_two_sources", "h1: empty");
    assertEq(mod.classifyAddressValues([v("homepage", "0150", "Oslo")]), "fewer_than_two_sources", "h2: one");
    assertEq(mod.classifyAddressValues([v("a", "0150", "Oslo"), v("b", "0150", "Oslo")]), "same_postcode", "h3");
    assertEq(mod.classifyAddressValues([v("a", "0150", "Oslo"), v("b", "0151", "Oslo")]), "same_kommune_different_postcode", "h4");
    assertEq(mod.classifyAddressValues([v("a", "0150", "Oslo"), v("b", "5003", "Bergen")]), "different_kommune", "h5");
    assertEq(mod.classifyAddressValues([v("a", null, null), v("b", "5003", "Bergen")]), "postcode_missing_or_unknown", "h6");
    assertEq(mod.classifyAddressValues([v("a", "9999", null), v("b", "5003", "Bergen")]), "postcode_missing_or_unknown", "h7");
    assertEq(
      mod.classifyAddressValues([v("a", "0150", "Oslo"), v("b", "0150", "Oslo"), v("c", "0151", "Oslo")]),
      "same_kommune_different_postcode",
      "h8: three values",
    );
    assertTrue(mod.isBrregVsOwnWebsite([v("brreg", null, null), v("homepage", null, null)]), "h9: brreg+homepage");
    assertTrue(mod.isBrregVsOwnWebsite([v("brreg", null, null), v("website_homepage:x.no", null, null)]), "h10: prefixed");
    assertTrue(!mod.isBrregVsOwnWebsite([v("brreg", null, null), v("google_places", null, null)]), "h11: brreg+places no");
    assertTrue(!mod.isBrregVsOwnWebsite([v("homepage", null, null)]), "h12: homepage alone no");

    // ── (i) G2 dry run ──
    const d = b.g2_dry_run;
    assertTrue(!!d, "i0: g2_dry_run present");
    assertEq(d.flag_enabled, false, "i1: flag_enabled false with env unset");
    assertEq(d.would_change, 13, "i2: would_change = acb-same-01..03 + 13..22 (Tier-A pair, one postnummer)");
    assertEq(d.same_postcode_group_unchanged, 9,
      "i3: same_postcode rows unchanged = 04 (Tier-C) + 05 (agrees without rule, N4) + 06 (house number, B1) + 07-12");
    assertTrue(!d.examples.some((e: any) => e.id === "acb-same-05"), "i3b: N4 row agreeing without the rule is not a G2 change");
    assertTrue(!d.examples.some((e: any) => e.id === "acb-same-06"), "i3c: B1 house-number row is not a G2 change");
    assertTrue(/Tier-C/.test(d.note) && /same_postcode_group_unchanged/.test(d.note),
      "i3d: note says Tier-C same_postcode rows are not changed and are counted as unchanged (N5)");
    const wantIds = ["01", "02", "03", ...Array.from({ length: 10 }, (_, k) => String(13 + k))].map((n) => `acb-same-${n}`);
    assertEq(d.examples.map((e: any) => e.id), wantIds.slice(0, 10), "i4: example ids (capped at 10)");
    assertEq(d.examples.length, 10, "i4b: examples capped at 10");
    assertTrue(d.would_change > 10, "i4c: would_change exceeds the example cap");
    assertEq(d.rows.length, d.would_change, "i4d: rows.length === would_change (uncapped)");
    assertEq(d.rows.map((e: any) => e.id), wantIds, "i4e: rows ids equal the would_change ids");
    assertEq(d.rows.slice(0, 10), d.examples, "i4f: examples is the first 10 rows");
    assertTrue(!d.rows.some((e: any) => ["acb-same-05", "acb-same-06"].includes(e.id)), "i4g: non-changing rows absent from rows");
    assertTrue(!/@|\+47/.test(JSON.stringify(d.rows)), "i4h: no e-mail or phone in rows");
    assertTrue(/rows/.test(d.note), "i4i: note mentions rows");
    assertEq(d.examples[0], {
      id: "acb-same-01",
      name: "Testgard Lik 01",
      addresses: [
        { source: "homepage", address: "Testveien 1, 0150 Oslo", postcode: "0150" },
        { source: "google_places", address: "Annenveien 1, 0150 Oslo", postcode: "0150" },
      ],
    }, "i5: example shape id/name/addresses(source, address, postcode)");
    assertTrue(!/@|\+47/.test(JSON.stringify(d)), "i6: no e-mail or phone in g2_dry_run");
    // The existing G1 fields are unchanged by the G2 additions.
    assertEq(g("same_postcode").count, 22, "i7: G1 same_postcode count unchanged");
    // flag_enabled follows the env; counts do not (the rule is forced on).
    process.env[G2_ENV] = "1";
    const before2 = snapshot();
    const r2 = await call();
    assertEq(snapshot(), before2, "i8: no writes with flag on either");
    assertEq(r2.body.g2_dry_run.flag_enabled, true, "i9: flag_enabled true with env 1");
    assertEq(r2.body.g2_dry_run.would_change, 13, "i10: would_change independent of env");
    delete process.env[G2_ENV];

    // ── (j) wide address rule (dev-request 2026-11-29-rfb-adresseregel-vid-
    //    adressen-stopper-ikke-profilen) ──
    // j-AK3 pure: same name, different number → different_kommune.
    assertEq(
      mod.classifyAddressValues([
        { source: "a", address: "x", postcode: "6070", kommune: "Herøy", kommunenummer: "1515" },
        { source: "b", address: "y", postcode: "8842", kommune: "Herøy", kommunenummer: "1818" },
      ]),
      "different_kommune",
      "j1: AK3 two kommuner with the same name, different kommunenummer → different_kommune",
    );
    assertEq(
      mod.classifyAddressValues([
        { source: "a", address: "x", postcode: "1592", kommune: "Våler", kommunenummer: "3114" },
        { source: "b", address: "y", postcode: "2436", kommune: "Våler", kommunenummer: "3419" },
      ]),
      "different_kommune",
      "j2: AK3 Våler (Østfold) vs Våler (Innlandet) → different_kommune",
    );
    // j-AK3 through the route: real Herøy postnumre.
    insert({
      id: "acb-heroy",
      name: "Testgard Herøy",
      reviewReason: conflictVerdict([
        ["homepage", "Strandvegen 1, 6070 Tjørvåg"],
        ["google_places", "Strandvegen 1, 8842 Brasøy"],
      ]),
    });
    // blocked by another quarantine reason (corroborated e-mail missing)
    insert({
      id: "acb-other",
      name: "Testgard Annet",
      reviewReason: JSON.stringify({
        ...JSON.parse(conflictVerdict([["homepage", "A 1, 0150 Oslo"], ["google_places", "B 2, 0150 Oslo"]])),
        corroborated_email_missing: true,
      }),
    });
    // a verified row already marked by the verifier (marker count)
    insert({
      id: "acb-marked",
      name: "Testgard Merket",
      status: "verified",
      reviewReason: JSON.stringify({
        ...JSON.parse(conflictVerdict([["homepage", "A 1, 0150 Oslo"], ["google_places", "B 2, 0151 Oslo"]])),
        address_uncertain: { rule: "wide", reason: "address_conflict", kommune_check: "same", decision: "pass", values: [] },
      }),
    });
    const before3 = snapshot();
    const changes3 = (testDb.prepare(`SELECT total_changes() AS c`).get() as any).c;
    const callQ = async (query: Record<string, string>) => {
      const res = fakeRes();
      await handler({ headers: { "x-admin-key": ADMIN_KEY }, query } as any, res as any);
      return { status: res.statusCode as number, body: res.body as any };
    };
    const w = await callQ({ rule: "wide" });
    assertEq(w.status, 200, "j3: ?rule=wide → 200");
    assertEq((testDb.prepare(`SELECT total_changes() AS c`).get() as any).c - changes3, 0, "j4: dry run adds 0 to total_changes");
    assertEq(snapshot(), before3, "j5: dry run writes nothing (tables byte-identical)");
    const heroy = w.body.groups.find((x: any) => x.group === "different_kommune").examples.map((e: any) => e.agent_id);
    assertEq(heroy.sort(), ["acb-diff", "acb-heroy"], "j6: AK3 Herøy/Herøy counted as different_kommune in the route");
    const wr = w.body.wide_rule_dry_run;
    assertTrue(!!wr && wr.read_only === true, "j7: wide_rule_dry_run present, read_only");
    assertEq(wr.flag_enabled, false, "j8: flag_enabled false (env unset)");
    assertEq(wr.total, 29, "j9: total = 27 + acb-heroy + acb-other");
    assertEq(wr.sum_of_categories, wr.total, "j10: AK4 shape: categories sum to total");
    const cat = (c: string) => wr.categories.find((x: any) => x.category === c);
    assertEq(wr.categories.map((x: any) => [x.category, x.label]), [
      ["passes", "består"],
      ["to_judge", "til dommeren"],
      ["blocked_by_other", "stoppes av annet"],
    ], "j11: categories and Norwegian labels");
    // to_judge: acb-diff (Bergen/Oslo), acb-heroy (1515/1818), acb-unknown
    // (9999 not in register), acb-missing (no postnummer on one side).
    const judgeIds = cat("to_judge").examples.map((e: any) => e.id).sort();
    assertEq(judgeIds, ["acb-diff", "acb-heroy", "acb-missing", "acb-unknown"], "j12: to_judge rows");
    assertEq(cat("to_judge").by_kommune_check, { different: 2, unknown: 2 }, "j13: to_judge by kommune_check");
    assertEq(cat("to_judge").otherwise_pool_ready, 1, "j14: acb-diff is otherwise pool-ready");
    assertEq(cat("blocked_by_other").count, 1, "j15: blocked_by_other = acb-other");
    assertEq(cat("blocked_by_other").examples[0].other_reasons, ["quarantine:corroborated_email_missing"], "j16: other reason named");
    assertEq(cat("passes").count, 24, "j17: passes = 22 same_postcode + acb-kom + acb-one");
    assertEq(cat("passes").otherwise_pool_ready, 0, "j18: none of the passes fixtures is pool-ready (thin)");
    const heroyEx = cat("to_judge").examples.find((e: any) => e.id === "acb-heroy");
    assertEq(heroyEx.kommune_check, "different", "j19: Herøy example kommune_check different");
    assertEq(heroyEx.addresses.map((a: any) => a.kommunenummer), ["1515", "1818"], "j20: Herøy example shows both kommunenumre");
    assertTrue(!/@|\+47/.test(JSON.stringify(wr)), "j21: no e-mail or phone in wide_rule_dry_run");
    assertEq(w.body.address_uncertain_marked.count, 1, "j22: address_uncertain_marked counts the stored marker");
    assertEq(w.body.address_uncertain_marked.by_status, { verified: 1 }, "j23: marker by status");
    const plain = await callQ({});
    assertTrue(!("wide_rule_dry_run" in plain.body), "j24: no wide_rule_dry_run without ?rule=wide");
    const bad = await callQ({ rule: "bred" });
    assertEq(bad.status, 400, "j25: unknown rule → 400");
    process.env.RFB_ADDRESS_WIDE_RULE_ENABLED = "1";
    const w2 = await callQ({ rule: "wide" });
    assertEq(w2.body.wide_rule_dry_run.flag_enabled, true, "j26: flag_enabled follows env");
    assertEq(
      w2.body.wide_rule_dry_run.categories.map((x: any) => x.count),
      wr.categories.map((x: any) => x.count),
      "j27: dry-run counts independent of the flag",
    );
    assertEq(snapshot(), before3, "j28: still no writes with flag on");
    delete process.env.RFB_ADDRESS_WIDE_RULE_ENABLED;
  } catch (err: any) {
    failed++;
    failures.push("admin-address-conflict-breakdown: unexpected error: " + String(err?.stack || err?.message || err));
  } finally {
    if (prevAdminKey === undefined) delete process.env.ADMIN_KEY;
    else process.env.ADMIN_KEY = prevAdminKey;
    if (prevAnalyticsAdminKey === undefined) delete process.env.ANALYTICS_ADMIN_KEY;
    else process.env.ANALYTICS_ADMIN_KEY = prevAnalyticsAdminKey;
    if (prevWide === undefined) delete process.env.RFB_ADDRESS_WIDE_RULE_ENABLED;
    else process.env.RFB_ADDRESS_WIDE_RULE_ENABLED = prevWide;
    if (prevG2 === undefined) delete process.env[G2_ENV];
    else process.env[G2_ENV] = prevG2;
    try {
      if (prevDb) __setDbForTesting(prevDb);
    } catch {
      /* best-effort restore */
    }
  }

  return { passed, failed, failures };
}

if (require.main === module) {
  runAdminAddressConflictBreakdownTests({ log: true }).then((s) => {
    console.log(`\n${s.passed} passed, ${s.failed} failed`);
    for (const f of s.failures) console.log(f);
    process.exit(s.failed === 0 ? 0 : 1);
  });
}
