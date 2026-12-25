/**
 * admin-agents-location-coherence-fix.test.ts — dev-request
 * 2026-12-04-rfb-gamle-feil-i-sted-og-avstand, S3. The real POST route against
 * an in-memory DB with a mocked Kartverket fetch (no network): dry-run default,
 * apply on a Myrvang-shaped row (postnummer, city, geocode reset, audit rows),
 * not confirmed / ambiguous left alone, owner lock respected, clean rows not
 * candidates, auth, and the per-call lookup cap.
 */

import Database from "better-sqlite3";
import { __setDbForTesting, __initSchemaForTesting } from "../database/init";

export interface TestSummary {
  passed: number;
  failed: number;
  failures: string[];
}

const KEY = "location-coherence-fix-test-key";

export async function runAdminAgentsLocationCoherenceFixTests(
  opts: { log?: boolean } = {},
): Promise<TestSummary> {
  let passed = 0;
  let failed = 0;
  const failures: string[] = [];
  const origLog = console.log;
  const eq = (a: unknown, b: unknown, label: string) => {
    const ok = JSON.stringify(a) === JSON.stringify(b);
    if (ok) passed++;
    else {
      failed++;
      failures.push(`✗ ${label}\n    expected: ${JSON.stringify(b)}\n    actual:   ${JSON.stringify(a)}`);
    }
    if (opts.log) origLog(`  ${ok ? "ok" : "✗"} ${label}`);
  };

  const prevDb = (() => {
    try { return require("../database/init").getDb(); } catch { return undefined; }
  })();
  const prevAdminKey = process.env.ADMIN_KEY;
  process.env.ADMIN_KEY = KEY;
  const db = new Database(":memory:");
  db.pragma("foreign_keys = OFF");
  const mod = require("./admin-agents-location-coherence-fix") as typeof import("./admin-agents-location-coherence-fix");
  const budget = require("../services/kartverket-budget") as typeof import("../services/kartverket-budget");

  try {
    __setDbForTesting(db as any);
    __initSchemaForTesting(db as any);

    // ── Kartverket mock: answers by the `sok` query, records every call ──
    const fetchCalls: string[] = [];
    const answers: Record<string, Array<{ postnummer: string; poststed: string; kommunenavn: string }>> = {
      "Sundliveien 416 9360": [{ postnummer: "9360", poststed: "BARDU", kommunenavn: "BARDU" }],
      "Storgata 12 0155": [],
      "Bygdeveien 3 9360": [
        { postnummer: "9360", poststed: "BARDU", kommunenavn: "BARDU" },
        { postnummer: "9365", poststed: "BARDU", kommunenavn: "BARDU" },
      ],
      "Flyttveien 1 9360": [{ postnummer: "9365", poststed: "BARDU", kommunenavn: "BARDU" }],
      "Vollvegen 38 4354": [{ postnummer: "4354", poststed: "VOLL", kommunenavn: "KLEPP" }],
    };
    // Runs while Kartverket is asked, as another write would.
    let duringLookup: ((sok: string) => void) | null = null;
    const fakeFetch = (async (input: any) => {
      const url = String(input);
      fetchCalls.push(url);
      if (!url.startsWith("https://ws.geonorge.no/adresser/v1/sok?")) throw new Error("unexpected url " + url);
      const sok = new URL(url).searchParams.get("sok") ?? "";
      duringLookup?.(sok);
      const hits = (answers[sok] ?? []).map((h) => ({ ...h, kommunenummer: "5520", adressetekst: sok }));
      return {
        ok: true,
        status: 200,
        json: async () => ({ metadata: { totaltAntallTreff: hits.length }, adresser: hits }),
      } as any;
    }) as unknown as typeof fetch;
    mod.__setLocationCoherenceFixDepsForTesting({ fetchImpl: fakeFetch, sleep: async () => {} });
    console.log = () => {};

    const ins = (id: string, city: string | null, opt: { lat?: number | null; prec?: string | null } = {}) => {
      db.prepare(
        `INSERT INTO agents (id, name, description, provider, contact_email, url, role, api_key, city, is_active,
                             lat, lng, geo_precision, vertical_id, geocode_source, geocode_attempts)
         VALUES (?, ?, '', 't', 'secret-owner@example.com', 'https://example.com', 'producer', ?, ?, 1, ?, ?, ?, 'rfb', 'kartverket_stedsnavn', 3)`,
      ).run(id, `Gard ${id}`, `key-${id}`, city, opt.lat ?? null, opt.lat == null ? null : 18.98, opt.prec ?? null);
    };
    const know = (id: string, address: string, postal: string, curated = "{}") =>
      db.prepare(
        `INSERT INTO agent_knowledge (agent_id, address, postal_code, phone, email, curated_fields)
         VALUES (?, ?, ?, '99999999', 'kontakt@example.com', ?)`,
      ).run(id, address, postal, curated);

    ins("a-myrvang", "Tromsø", { lat: 69.65, prec: "address" });
    know("a-myrvang", "Sundliveien 416, 9360 Bardu", "9107");
    ins("b-clean", "Bardu", { lat: 68.86, prec: "address" });
    know("b-clean", "Sundliveien 416, 9360 Bardu", "9360");
    ins("c-locked", "Tromsø", { lat: 69.6, prec: "city" });
    know("c-locked", "Sundliveien 416, 9360 Bardu", "9107",
      JSON.stringify({ postal_code: { locked_at: "2026-11-01T00:00:00Z", by: "owner" } }));
    ins("d-notconfirmed", "Tromsø", { lat: 69.6, prec: "city" });
    know("d-notconfirmed", "Storgata 12, 0155 Oslo", "9107");
    ins("e-ambiguous", "Tromsø");
    know("e-ambiguous", "Bygdeveien 3, 9360 Bardu", "9107");

    ins("f-claimed", "Tromsø", { lat: 69.6, prec: "city" });
    know("f-claimed", "Sundliveien 416, 9360 Bardu", "9107");
    db.prepare("UPDATE agents SET claimed_at = '2026-11-01T00:00:00Z' WHERE id = 'f-claimed'").run();
    ins("g-verifiedclaim", "Tromsø", { lat: 69.6, prec: "city" });
    know("g-verifiedclaim", "Sundliveien 416, 9360 Bardu", "9107");
    db.prepare("INSERT INTO agent_claims (id, agent_id, claimant_name, claimant_email, verification_code, status) VALUES ('cl-1', 'g-verifiedclaim', 'Eier', 'eier@example.com', '123456', 'verified')").run();

    const router = mod.default;
    const call = (headers: Record<string, string>, body: unknown, query: Record<string, string> = {}) =>
      new Promise<{ status: number; body: any }>((resolve) => {
        const res: any = {
          statusCode: 200,
          status(c: number) { this.statusCode = c; return this; },
          json(p: any) { resolve({ status: this.statusCode, body: p }); return this; },
        };
        router.handle({ method: "POST", url: "/", query, headers, body }, res, () => resolve({ status: 404, body: null }));
      });
    const auth = { "x-admin-key": KEY };
    const changes = () => (db.prepare("SELECT total_changes() AS n").get() as { n: number }).n;
    const auditCount = () => (db.prepare("SELECT COUNT(*) AS n FROM agent_knowledge_audit").get() as { n: number }).n;
    const state = (id: string) => db.prepare(
      `SELECT k.postal_code, a.city, a.lat, a.lng, a.geo_precision, a.geocode_source, a.geocode_attempts
         FROM agents a JOIN agent_knowledge k ON k.agent_id = a.id WHERE a.id = ?`,
    ).get(id) as any;

    // (6) auth
    budget.__resetKartverketBudgetForTesting();
    eq((await call({}, { apply: true })).status, 403, "auth: no admin key -> 403");
    eq((await call({ "x-admin-key": "wrong" }, { apply: true })).status, 403, "auth: wrong admin key -> 403");
    eq(fetchCalls.length, 0, "auth: rejected calls make no Kartverket lookup");

    // (1) default call is dry-run and writes nothing — also for non-boolean apply spellings.
    const before = changes();
    const auditBefore = auditCount();
    const dry = await call(auth, undefined);
    for (const b of [{}, { apply: "true" }, { apply: 1 }, { dry_run: false }]) {
      const r = await call(auth, b);
      eq(r.body?.dry_run, true, `dry-run: body ${JSON.stringify(b)} is a dry-run`);
    }
    eq(changes(), before, "dry-run: zero DB writes");
    eq(auditCount(), auditBefore, "dry-run: zero audit rows");
    eq(dry.status, 200, "dry-run: 200");
    eq(dry.body.dry_run, true, "dry-run: default is dry_run true");
    eq(dry.body.scanned_count, 7, "dry-run: all active RFB producers scanned");
    // (5) the clean row is not a candidate
    eq(dry.body.candidates, 6, "dry-run: 6 postnummer_mismatch candidates (clean row excluded)");
    eq(dry.body.rows.some((r: any) => r.id === "b-clean"), false, "clean row is not a candidate");
    const dryBy: Record<string, any> = {};
    for (const r of dry.body.rows) dryBy[r.id] = r;
    eq(dryBy["a-myrvang"], {
      id: "a-myrvang", old_postnummer: "9107", new_postnummer: "9360", old_city: "Tromsø", new_city: "Bardu", outcome: "would_fix",
    }, "dry-run: Myrvang would be fixed to 9360 / Bardu");
    eq([dryBy["c-locked"]?.outcome, dryBy["c-locked"]?.reason], ["skipped", "owner_locked"], "dry-run: locked row skipped");
    eq([dryBy["f-claimed"]?.outcome, dryBy["f-claimed"]?.reason], ["skipped", "owner_claimed"], "dry-run: claimed profile skipped");
    eq([dryBy["d-notconfirmed"]?.outcome, dryBy["d-notconfirmed"]?.reason], ["skipped", "kartverket_no_match"],
      "dry-run: unconfirmed row skipped with reason");
    eq(dryBy["e-ambiguous"]?.reason, "kartverket_ambiguous", "dry-run: ambiguous Kartverket answer skipped");
    eq(dry.body.counts, { would_fix: 1, skipped: 5, skipped_by_reason: { owner_locked: 1, kartverket_no_match: 1, kartverket_ambiguous: 1, owner_claimed: 2 } },
      "dry-run: counts");
    eq(dry.body.lookups_used, 3, "dry-run: locked and claimed rows cost no lookup");
    const blob = JSON.stringify(dry.body);
    eq(/example\.com|99999999|Gard |Sundliveien|Storgata/.test(blob), false, "response: no contact data, names or address text");

    // (7) lookup cap
    fetchCalls.length = 0;
    const capped = await call(auth, { limit: 1 });
    eq(fetchCalls.length, 1, "cap: limit 1 -> exactly one Kartverket request");
    eq([capped.body.lookup_limit, capped.body.lookups_used], [1, 1], "cap: reported");
    eq(capped.body.counts.skipped_by_reason.lookup_cap_reached, 2, "cap: rows past the cap reported lookup_cap_reached");
    fetchCalls.length = 0;
    const capMax = await call(auth, undefined, { limit: "100000" });
    eq(capMax.body.lookup_limit, mod.LOOKUP_LIMIT_MAX, "cap: limit clamped to the max");
    eq((await call(auth, undefined)).body.lookup_limit, mod.LOOKUP_LIMIT_DEFAULT, "cap: default limit");

    // Enrichment write-pause: an apply call is refused (423) and writes nothing.
    const ewp = require("../services/enrichment-write-pause") as typeof import("../services/enrichment-write-pause");
    ewp.setEnrichmentWritePause(db as any, { vertical: "rfb", enabled: true, reason: "test-pause" }, "test-actor");
    const pausedBefore = changes();
    const paused = await call(auth, { apply: true });
    eq(paused.status, ewp.ENRICHMENT_WRITE_PAUSE_HTTP_STATUS, "pause: apply refused while the RFB write-pause is on");
    eq(state("a-myrvang").postal_code, "9107", "pause: nothing written");
    eq(changes(), pausedBefore, "pause: zero DB writes");
    ewp.setEnrichmentWritePause(db as any, { vertical: "rfb", enabled: false, cleared_by: "test-actor" }, "test-actor");

    // (2) apply: Myrvang fixed
    const applied = await call(auth, { apply: true });
    eq(applied.status, 200, "apply: 200");
    eq(applied.body.dry_run, false, "apply: dry_run false");
    eq(applied.body.counts.fixed, 1, "apply: one row fixed");
    const after = state("a-myrvang");
    eq([after.postal_code, after.city], ["9360", "Bardu"], "apply: postnummer 9360, city = register kommune Bardu");
    eq([after.lat, after.lng, after.geo_precision, after.geocode_source, after.geocode_attempts],
      [null, null, null, null, 0], "apply: geocode invalidated (same reset as PUT /admin/knowledge)");
    const audits = db.prepare(
      "SELECT field_name, old_value, new_value, changed_by FROM agent_knowledge_audit WHERE agent_id = 'a-myrvang' ORDER BY field_name",
    ).all() as any[];
    eq(audits.map((a) => [a.field_name, a.old_value, a.new_value, a.changed_by]),
      [["city", "Tromsø", "Bardu", "admin"], ["postal_code", "9107", "9360", "admin"]],
      "apply: one audit row per changed field with old and new value");
    const pcNote = (db.prepare("SELECT notes FROM agent_knowledge_audit WHERE agent_id='a-myrvang' AND field_name='postal_code'").get() as any).notes;
    eq(/old lat=69\.65 lng=18\.98 geo_precision=address geocode_source=kartverket_stedsnavn/.test(pcNote), true, "apply: audit notes keep the old point for rollback");
    const appliedBy: Record<string, any> = {};
    for (const r of applied.body.rows) appliedBy[r.id] = r;
    eq([appliedBy["a-myrvang"]?.outcome, appliedBy["a-myrvang"]?.geocode_invalidated], ["fixed", true], "apply: row outcome fixed");

    // (3) not confirmed / ambiguous: unchanged
    eq([state("d-notconfirmed").postal_code, state("d-notconfirmed").city, state("d-notconfirmed").lat],
      ["9107", "Tromsø", 69.6], "apply: unconfirmed row unchanged");
    eq(state("e-ambiguous").postal_code, "9107", "apply: ambiguous row unchanged");
    // (4) owner lock respected
    eq([state("c-locked").postal_code, state("c-locked").city, state("c-locked").lat],
      ["9107", "Tromsø", 69.6], "apply: owner-locked row not overwritten");
    eq(appliedBy["c-locked"]?.reason, "owner_locked", "apply: owner-locked reason reported");
    eq([state("f-claimed").postal_code, state("f-claimed").city, state("f-claimed").lat],
      ["9107", "Tromsø", 69.6], "apply: claimed profile not touched");
    eq([state("g-verifiedclaim").postal_code, state("g-verifiedclaim").city], ["9107", "Tromsø"], "apply: profile with a verified claim not touched");
    // clean row untouched
    eq([state("b-clean").postal_code, state("b-clean").lat], ["9360", 68.86], "apply: clean row untouched");
    eq(auditCount(), 2, "apply: exactly two audit rows in total");

    // Idempotent: a second apply finds Myrvang clean.
    const again = await call(auth, { apply: true });
    eq([again.body.candidates, again.body.counts.fixed], [5, 0], "apply again: Myrvang no longer a candidate");

    // ── More rows, one at a time: only the row under test is a candidate ──
    db.prepare("UPDATE agents SET is_active = 0").run();
    const only = async (id: string, body: Record<string, unknown> = { apply: true }) => {
      const r = await call(auth, body);
      db.prepare("UPDATE agents SET is_active = 0").run();
      const row = r.body.rows.find((x: any) => x.id === id);
      return [row?.outcome, row?.reason ?? null];
    };
    const place = (id: string) => [state(id).postal_code, state(id).city];

    ins("h-other", "Tromsø"); know("h-other", "Flyttveien 1, 9360 Bardu", "9107");
    eq([await only("h-other"), place("h-other")], [["skipped", "kartverket_other_postnummer"], ["9107", "Tromsø"]], "Kartverket gives another postnummer than the address text: not touched");
    ins("i-poststed", "Voll"); know("i-poststed", "Vollvegen 38, 4354 Voll", "4307");
    eq([await only("i-poststed"), place("i-poststed")], [["fixed", null], ["4354", "Voll"]], "city already the poststed of the new postnummer: kept, not turned into the kommune");
    ins("j-kommune", "Klepp"); know("j-kommune", "Vollvegen 38, 4354 Voll", "4307");
    eq([await only("j-kommune"), place("j-kommune")], [["fixed", null], ["4354", "Klepp"]], "… nor is a city that already is the kommune changed");
    ins("k-dental", "Tromsø"); know("k-dental", "Sundliveien 416, 9360 Bardu", "9107");
    db.prepare("UPDATE agents SET vertical_id = 'dental' WHERE id = 'k-dental'").run();
    eq([await only("k-dental"), place("k-dental")], [[undefined, null], ["9107", "Tromsø"]], "another vertical is never a candidate");

    // A value a person corrected through POST /admin/agents/content-correction stays.
    const correct = async (id: string, item: Record<string, string>) => {
      const cc = require("./admin-agents-content-correction").default;
      return await new Promise<any>((resolve) => {
        const res: any = { statusCode: 200, status(c: number) { this.statusCode = c; return this; }, json(p: any) { resolve(p); return this; }, setHeader() {} };
        cc.handle({ method: "POST", url: "/", query: {}, headers: auth, body: { apply: true, reason: "test", items: [{ agent_id: id, expected_name: `Gard ${id}`, ...item }] } }, res, () => resolve(null));
      });
    };
    ins("l-city", "Tromsø"); know("l-city", "Gammelveien 1, 9107 Kvaløya", "9107");
    const c1 = await correct("l-city", { field: "address", text: "Sundliveien 416, 9360 Bardu", city: "Setermoen", source_url: "https://example.com/kontakt" });
    eq(state("l-city").city, "Setermoen", `content-correction wrote the city (${JSON.stringify(c1?.results)?.slice(0, 200)})`);
    eq([await only("l-city"), place("l-city")], [["skipped", "admin_corrected"], ["9107", "Setermoen"]], "a city a person corrected is not overwritten");
    ins("m-postal", "Bardu"); know("m-postal", "Sundliveien 416, 9360 Bardu", "9107");
    await correct("m-postal", { field: "address", text: "Sundliveien 416, 9360 Bardu", postal_code: "9365", source_url: "https://example.com/kontakt" });
    eq([await only("m-postal"), place("m-postal")], [["skipped", "admin_corrected"], ["9365", "Bardu"]], "a postnummer a person corrected is not overwritten");

    // Changes while Kartverket is asked.
    const during: Array<[string, string]> = [
      ["claimed", "UPDATE agents SET claimed_at = '2026-12-25' WHERE id = ?"],
      ["city", "UPDATE agents SET city = 'Eierens by' WHERE id = ?"],
      ["address", "UPDATE agent_knowledge SET address = 'Storgata 5, 0155 Oslo' WHERE agent_id = ?"],
      ["lock", `UPDATE agent_knowledge SET curated_fields = '{"city":{"by":"owner"}}' WHERE agent_id = ?`],
      ["removed", "UPDATE agents SET is_active = 0 WHERE id = ?"],
    ];
    for (const [what, sql] of during) {
      const id = `n-${what}`;
      ins(id, "Tromsø"); know(id, "Sundliveien 416, 9360 Bardu", "9107");
      duringLookup = () => { db.prepare(sql).run(id); };
      eq([await only(id), state(id).postal_code], [["skipped", "changed_since_read"], "9107"], `${what} changed during the lookup: not touched`);
      duringLookup = null;
    }
    ins("o-pause", "Tromsø"); know("o-pause", "Sundliveien 416, 9360 Bardu", "9107");
    ins("p-pause", "Tromsø"); know("p-pause", "Sundliveien 416, 9360 Bardu", "9107");
    duringLookup = () => { ewp.setEnrichmentWritePause(db as any, { vertical: "rfb", enabled: true, reason: "test-pause" }, "test-actor"); };
    fetchCalls.length = 0;
    const mid = await call(auth, { apply: true });
    duringLookup = null;
    ewp.setEnrichmentWritePause(db as any, { vertical: "rfb", enabled: false, cleared_by: "test-actor" }, "test-actor");
    eq([mid.body.counts.fixed, mid.body.counts.skipped_by_reason, fetchCalls.length], [0, { write_paused: 2 }, 1], "a pause set during the call stops it: nothing written, no more lookups");
    eq([state("o-pause").postal_code, state("p-pause").postal_code], ["9107", "9107"], "… and both rows are as they were");

    // Owner lock via provenance, and unreadable lock data, are pure-checked too.
    eq(mod.ownerLockReason("{}", JSON.stringify({ city: [{ source_type: "owner", value: "X" }] })), "owner_locked",
      "pure: owner provenance on city locks the row");
    eq(mod.ownerLockReason("{not json", "{}"), "owner_lock_unreadable", "pure: unreadable curated_fields fails closed");
    eq(mod.ownerLockReason("{}", null), null, "pure: no locks -> null");
  } catch (err) {
    failed++;
    failures.push(`location-coherence-fix: unexpected error: ${err instanceof Error ? (err.stack || err.message) : String(err)}`);
  } finally {
    console.log = origLog;
    mod.__setLocationCoherenceFixDepsForTesting(null);
    budget.__resetKartverketBudgetForTesting();
    if (prevAdminKey === undefined) delete process.env.ADMIN_KEY;
    else process.env.ADMIN_KEY = prevAdminKey;
    if (prevDb) __setDbForTesting(prevDb);
    db.close();
  }
  return { passed, failed, failures };
}

if (require.main === module) {
  runAdminAgentsLocationCoherenceFixTests({ log: true }).then((r) => {
    console.log(`\nlocation-coherence-fix: ${r.passed} passed, ${r.failed} failed`);
    if (r.failed > 0) { console.log(r.failures.join("\n")); process.exit(1); }
    process.exit(0);
  });
}
