/**
 * rfb-stock-about-names-person.test.ts — dev-request
 * 2026-12-04-rfb-om-oss-tekst-uten-privatpersoners-navn, spec point 5 (AK4):
 * the read-only stock count of stored RFB about texts that name a private
 * person, per about source.
 *
 *   - «Gården drives av Kari og Ola Hansen …» -> names_person;
 *   - profile «Ola Nordmann Gård» with its own name in the text -> clean;
 *   - third-person text without names -> clean; empty about -> empty (not counted);
 *   - by-source breakdown (homepage / website_homepage / owner / curated /
 *     content-correction / unknown);
 *   - profile tables byte-identical before/after the run (read-only proof);
 *   - 403 without the admin key; GET returns the stored count, POST /run recomputes.
 *
 * Standalone: npx tsx src/services/rfb-stock-about-names-person.test.ts
 */

import Database from "better-sqlite3";
import * as initMod from "../database/init";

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
): Promise<{ status: number; body: any }> {
  return new Promise((resolve) => {
    const req: any = {
      method, url, originalUrl: url, path: url, query: {}, headers, body: {}, ip: "127.0.0.1",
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

/** Every table except the count's own as a JSON snapshot. */
function snapshotOtherTables(db: Database.Database): Record<string, string> {
  const out: Record<string, string> = {};
  const tables = db
    .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name`)
    .all() as Array<{ name: string }>;
  for (const { name } of tables) {
    if (name === "rfb_stock_about_names_person") continue;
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

const NAMES = "Gården drives av Kari og Ola Hansen på Sømna med melkekyr og egen ysting av hvitost og brunost.";
const OWN = "Ola Nordmann Gård leverer lam og kje fra Valdres, med egen slakting og foredling av spekepølse.";
const THIRD = "Gården på Sømna driver med melkekyr, egen ysting av hvitost og brunost, og selger kalvekjøtt i sesong.";

export async function runRfbStockAboutNamesPersonTests(opts: { log?: boolean } = {}): Promise<TestSummary> {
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

  const mod = require("./rfb-stock-about-names-person") as typeof import("./rfb-stock-about-names-person");
  const guard = require("./about-text-guard") as typeof import("./about-text-guard");

  // ── pure helpers ───────────────────────────────────────────────────────────
  assertEq(guard.findPersonNames(NAMES), ["Kari", "Ola"], "findPersonNames: both names, in order");
  assertEq(guard.findPersonNames("Kari og Kari."), ["Kari"], "findPersonNames: distinct");
  assertEq(guard.findPersonName(NAMES), "Kari", "findPersonName still the first of findPersonNames");
  assertEq(guard.findPersonNames(OWN, "Ola Nordmann Gård"), [], "findPersonNames: the profile's own name is excepted");
  const src = (o: Partial<Parameters<typeof mod.aboutSourceOf>[0]>) =>
    mod.aboutSourceOf({ about: "T", fieldProvenance: "{}", curatedFields: "{}", adminCorrected: false, ...o });
  assertEq(src({}), "unknown", "source: no provenance -> unknown");
  assertEq(src({ fieldProvenance: "not json" }), "unknown", "source: broken provenance -> unknown");
  assertEq(
    src({ fieldProvenance: JSON.stringify({ about: [{ value: "T", source_type: "homepage", fetched_at: "2026-01-01T00:00:00Z" }, { value: "annen", source_type: "brreg", fetched_at: "2026-11-01T00:00:00Z" }] }) }),
    "homepage",
    "source: the record for the stored value wins over a later record for another value",
  );
  assertEq(
    src({ fieldProvenance: JSON.stringify({ about: [{ value: "T", source_type: "homepage", fetched_at: "2026-01-01T00:00:00Z" }, { value: "T", source_type: "website_homepage", fetched_at: "2026-11-01T00:00:00Z" }] }) }),
    "website_homepage",
    "source: latest record for the stored value",
  );
  assertEq(src({ fieldProvenance: JSON.stringify({ about: { value: "T", source: "homepage" } }) }), "homepage", "source: legacy single record with `source`");
  assertEq(src({ curatedFields: JSON.stringify({ about: { by: "owner" } }) }), "owner", "source: owner-written (curated_fields.about.by owner)");
  assertEq(src({ curatedFields: JSON.stringify({ about: { by: "rfb-customer-service" } }) }), "curated", "source: CS-curated lock");
  assertEq(src({ adminCorrected: true, curatedFields: JSON.stringify({ about: { by: "owner" } }) }), "content-correction", "source: admin content-correction first");

  // ── DB-backed: count + routes ──────────────────────────────────────────────
  const prevDb = initMod.getDb();
  const prevAdminKey = process.env.ADMIN_KEY;
  const testKey = "rfb-about-names-person-test-key";
  const db = new Database(":memory:");
  try {
    initMod.__setDbForTesting(db as any);
    initMod.__initSchemaForTesting(db as any);
    process.env.ADMIN_KEY = testKey;

    const insertAgent = db.prepare(
      `INSERT INTO agents (id, name, description, provider, contact_email, url, role, api_key, vertical_id, umbrella_type)
       VALUES (?, ?, 'test agent', 'test', 'x@example.com', ?, ?, ?, ?, ?)`,
    );
    const insertKnowledge = db.prepare(
      `INSERT INTO agent_knowledge (agent_id, about, verification_status, curated_fields, field_provenance)
       VALUES (?, ?, 'verified', ?, ?)`,
    );
    function seed(
      id: string,
      o: { name?: string; about: string | null; prov?: object; curated?: object; role?: string; vertical?: string; umbrella?: string | null },
    ): void {
      insertAgent.run(id, o.name ?? `Gard ${id}`, `https://${id}.no`, o.role ?? "producer", `key-${id}`, o.vertical ?? "rfb", o.umbrella ?? null);
      insertKnowledge.run(id, o.about, JSON.stringify(o.curated ?? {}), JSON.stringify(o.prov ?? {}));
    }
    const hp = (v: string, t = "homepage") => ({ about: [{ value: v, source_type: t, fetched_at: "2026-11-01T00:00:00Z", source_url: "https://g.no/" }] });
    seed("p01", { about: NAMES, prov: hp(NAMES) });                                        // names_person, homepage
    seed("p02", { name: "Ola Nordmann Gård", about: OWN, prov: hp(OWN, "website_homepage") }); // clean, website_homepage
    seed("p03", { about: THIRD, prov: hp(THIRD) });                                        // clean, homepage
    seed("p04", { about: null });                                                          // empty
    seed("p05", { about: "   " });                                                         // empty
    seed("p06", { about: "Gården drives i dag av Ingrid og sønnen.", curated: { about: { by: "owner" } } }); // names_person, owner
    seed("p07", { about: NAMES });                                                          // names_person, unknown
    seed("p08", { about: "Siri og Lars selger egg på gården.", prov: hp("annen tekst") });   // names_person, homepage (other value)
    seed("p09", { about: "Tekst om gården med eplemost fra Hardanger." });                   // clean (-> content-correction)
    db.prepare(
      `INSERT INTO agent_knowledge_audit (id, agent_id, field_name, old_value, new_value, changed_by, notes)
       VALUES ('au1', 'p09', 'about', 'gammel', 'Tekst om gården med eplemost fra Hardanger.', 'admin', 'content-correction-test')`,
    ).run();
    // Outside the population: never counted.
    seed("x01", { about: NAMES, role: "consumer" });
    seed("x02", { about: NAMES, vertical: "dental" });
    seed("x03", { about: NAMES, umbrella: "cooperative" });

    const { rfbAboutNamesPersonRouter } = require("../routes/admin-rfb-about-names-person") as
      typeof import("../routes/admin-rfb-about-names-person");
    const auth = { "x-admin-key": testKey };

    assertEq((await callRoute(rfbAboutNamesPersonRouter, "GET", "/", {})).status, 403, "GET without admin key -> 403");
    assertEq((await callRoute(rfbAboutNamesPersonRouter, "POST", "/run", { "x-admin-key": "wrong" })).status, 403, "POST /run with wrong key -> 403");
    assertEq(
      db.prepare(`SELECT COUNT(*) AS n FROM rfb_stock_about_names_person`).get(),
      { n: 0 },
      "403 ran nothing",
    );
    const empty = await callRoute(rfbAboutNamesPersonRouter, "GET", "/", auth);
    assertEq([empty.status, empty.body.profiles, empty.body.run_id], [200, 0, null], "GET before any run: zero counts");

    const before = snapshotOtherTables(db);
    const run = await callRoute(rfbAboutNamesPersonRouter, "POST", "/run", auth);
    const after = snapshotOtherTables(db);
    assertEq(Object.keys(after).filter((t) => after[t] !== before[t]), [], "read-only: every other table byte-identical after the run");
    assertEq(run.status, 200, "POST /run -> 200");
    const b = run.body;
    assertEq(
      { profiles: b.profiles, with_about: b.with_about, names_person: b.names_person, clean: b.clean, empty: b.empty },
      { profiles: 9, with_about: 7, names_person: 4, clean: 3, empty: 2 },
      "totals",
    );
    assertEq(
      b.by_source,
      {
        "content-correction": { names_person: 0, clean: 1 },
        homepage: { names_person: 2, clean: 1 },
        owner: { names_person: 1, clean: 0 },
        unknown: { names_person: 1, clean: 0 },
        website_homepage: { names_person: 0, clean: 1 },
      },
      "by-source breakdown",
    );
    const outcome = (id: string) =>
      db.prepare(`SELECT outcome, source, matched_names FROM rfb_stock_about_names_person WHERE agent_id = ?`).get(id);
    assertEq(outcome("p01"), { outcome: "names_person", source: "homepage", matched_names: 2 }, "Kari og Ola Hansen -> names_person, 2 names");
    assertEq(outcome("p02"), { outcome: "clean", source: "website_homepage", matched_names: 0 }, "own name «Ola Nordmann Gård» -> clean");
    assertEq(outcome("p03"), { outcome: "clean", source: "homepage", matched_names: 0 }, "third person without names -> clean");
    assertEq(outcome("p04"), { outcome: "empty", source: "unknown", matched_names: 0 }, "NULL about -> empty");
    assertEq(outcome("x01"), undefined, "non-producer not counted");
    const cols = (db.prepare(`PRAGMA table_info(rfb_stock_about_names_person)`).all() as Array<{ name: string }>).map((c) => c.name);
    assertEq(cols, ["agent_id", "outcome", "source", "matched_names", "run_id", "checked_at"], "no names or contact data stored");
    assertEq(
      (db.prepare(`SELECT COUNT(*) AS n FROM rfb_stock_about_names_person WHERE source LIKE '%Kari%' OR source LIKE '%Ola%'`).get() as { n: number }).n,
      0,
      "no name in any stored column",
    );

    const got = await callRoute(rfbAboutNamesPersonRouter, "GET", "/", auth);
    assertEq(got.body, b, "GET returns the stored count of the last run");

    // Recompute after a stored text changes elsewhere: the count follows; the run replaces rows.
    db.prepare(`UPDATE agent_knowledge SET about = ? WHERE agent_id = 'p01'`).run(THIRD);
    db.prepare(`DELETE FROM agents WHERE id = 'p03'`).run();
    const rerun = await callRoute(rfbAboutNamesPersonRouter, "POST", "/run", auth);
    assertEq([rerun.body.profiles, rerun.body.names_person, rerun.body.clean], [8, 3, 3], "rerun: changed and removed profiles follow");
    assertEq(rerun.body.run_id !== b.run_id, true, "rerun: new run_id");
  } catch (err: any) {
    failed++;
    failures.push(`unexpected error: ${String(err?.stack || err?.message || err)}`);
  } finally {
    if (prevAdminKey === undefined) delete process.env.ADMIN_KEY;
    else process.env.ADMIN_KEY = prevAdminKey;
    initMod.__setDbForTesting(prevDb as any);
    db.close();
  }
  return { passed, failed, failures };
}

if (require.main === module) {
  runRfbStockAboutNamesPersonTests({ log: true }).then((s) => {
    console.log(`\n${s.passed} passed, ${s.failed} failed`);
    for (const f of s.failures) console.log(f);
    process.exit(s.failed ? 1 : 0);
  });
}
