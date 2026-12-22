/**
 * admin-agents-html-entity-sweep.test.ts — tests for
 * POST /admin/agents/html-entity-sweep, the one-off cleanup of HTML codes
 * («G&#229;rd») stored in agents.description and agent_knowledge.about.
 *
 * Setup mirrors admin-agents-theme-spam-sweep.test.ts: better-sqlite3
 * ":memory:" + __initSchemaForTesting, the route pointed at that DB through
 * its own seam. No shared global is changed; router.handle() with a fake
 * req/res, no HTTP.
 *
 *   a  auth
 *   b  dry run by default: reports, writes nothing
 *   c  apply: decoded values, one audit row per field with the full old value
 *   d  owner-locked (claimed_at, verified claim) and curated rows, and an about
 *      a person corrected, are never written, also when the lock arrives late
 *      Same for text a producer wrote without claiming the profile, and for
 *      page code, which another sweep empties
 *   e  about that was nothing but a code → NULL, description → ''
 *   f  names are reported, never written
 *   g  a second run finds nothing to write
 *   h  write pause: 423 and zero writes, also for the dry run
 *   i  the cap counts only rows that can be written
 */
import Database from "better-sqlite3";
import * as initMod from "../database/init";
import { setEnrichmentWritePause } from "../services/enrichment-write-pause";

export interface TestSummary {
  passed: number;
  failed: number;
  failures: string[];
}

const CODED = "Hos Hevd bakeri p&#229; Torget finner du bakerh&#xE5;ndverk &#8211; hver dag.";
const DECODED = "Hos Hevd bakeri på Torget finner du bakerhåndverk – hver dag.";
/** Page code next to a code: left whole for description-code-artifact-sweep. */
const PAGE_CODE = "G&#229;rd &#8211; egg <script>fbq('init','1');fbq('track','PageView')</script>";
const CODED_TAGS = "&lt;p&gt;Liamyrane 6&lt;br /&gt;5132 Nyborg&lt;/p&gt; &lt;o&amp;k&gt;";

function post(router: any, body: unknown, key: string | null, query: Record<string, string> = {}): Promise<{ status: number; body: any }> {
  return new Promise((resolve) => {
    const headers: Record<string, string> = key === null ? {} : { "x-admin-key": key };
    const req: any = { method: "POST", url: "/", originalUrl: "/", query, headers, body, ip: "127.0.0.1", get: (n: string) => headers[n.toLowerCase()] };
    const res: any = {
      statusCode: 200,
      status(code: number) { this.statusCode = code; return this; },
      json(payload: any) { resolve({ status: this.statusCode, body: payload }); return this; },
      end() { resolve({ status: this.statusCode, body: undefined }); return this; },
    };
    router.handle(req, res, (err?: any) => resolve({ status: err ? 500 : 0, body: err ? { error: String(err) } : undefined }));
  });
}

export async function runAdminAgentsHtmlEntitySweepTests(opts: { log?: boolean } = {}): Promise<TestSummary> {
  const log = opts.log !== false;
  let passed = 0;
  let failed = 0;
  const failures: string[] = [];
  const eq = (actual: unknown, expected: unknown, label: string): void => {
    if (JSON.stringify(actual) === JSON.stringify(expected)) { passed++; if (log) console.log(`  ok ${label}`); return; }
    failed++;
    const msg = `✗ ${label}\n    expected: ${JSON.stringify(expected)}\n    actual:   ${JSON.stringify(actual)}`;
    failures.push(msg);
    if (log) console.log("  " + msg);
  };

  const setKeyOurselves = !(process.env.ADMIN_KEY || process.env.ANALYTICS_ADMIN_KEY);
  if (setKeyOurselves) process.env.ADMIN_KEY = "html-entity-sweep-standalone-key";
  const key = (process.env.ADMIN_KEY || process.env.ANALYTICS_ADMIN_KEY) as string;

  const routeMod = require("./admin-agents-html-entity-sweep") as typeof import("./admin-agents-html-entity-sweep");
  const router = routeMod.default;

  /** A fresh database with the given rows, used for one block. */
  async function withDb(fn: (db: any, add: (id: string, r: Partial<{ name: string; description: string; about: string | null; curated: unknown; claimedAt: string; claim: string; origin: string; dataSource: string; ownerUpdatedAt: string }>) => void) => Promise<void>): Promise<void> {
    const db = new Database(":memory:") as any;
    try {
      initMod.__initSchemaForTesting(db);
      routeMod.__setHtmlEntitySweepDbForTesting(db);
      await fn(db, (id, r) => {
        db.prepare(
          `INSERT INTO agents (id, name, description, provider, contact_email, url, role, api_key, vertical_id, claimed_at, origin)
           VALUES (?, ?, ?, 'test', 'post@example.no', '', 'producer', ?, 'rfb', ?, ?)`,
        ).run(id, r.name ?? id, r.description ?? "Vanlig tekst.", `k-${id}`, r.claimedAt ?? null, r.origin ?? "discovery");
        if (r.about !== undefined || r.curated !== undefined || r.dataSource) {
          db.prepare("INSERT INTO agent_knowledge (agent_id, curated_fields, about, data_source, owner_updated_at) VALUES (?, ?, ?, ?, ?)").run(
            id, typeof r.curated === "string" ? r.curated : JSON.stringify(r.curated ?? {}), r.about ?? null, r.dataSource ?? "auto", r.ownerUpdatedAt ?? null);
        }
        if (r.claim) {
          db.prepare("INSERT INTO agent_claims (id, agent_id, claimant_name, claimant_email, status) VALUES (?, ?, 'Test', 't@example.no', ?)").run(`c-${id}`, id, r.claim);
        }
      });
    } finally {
      routeMod.__setHtmlEntitySweepDbForTesting(null);
      db.close();
    }
  }
  const dump = (db: any) => JSON.stringify([
    db.prepare("SELECT id, name, description FROM agents ORDER BY id").all(),
    db.prepare("SELECT agent_id, about FROM agent_knowledge ORDER BY agent_id").all(),
    db.prepare("SELECT COUNT(*) AS n FROM agent_knowledge_audit").get(),
  ]);
  const values = (db: any, id: string) => {
    const r = db.prepare("SELECT a.description AS d, k.about AS b FROM agents a LEFT JOIN agent_knowledge k ON k.agent_id = a.id WHERE a.id = ?").get(id);
    return [r.d, r.b];
  };

  try {
    await withDb(async (db, add) => {
      add("a-both", { name: "Hevd Håndverksbakeri", description: CODED, about: CODED_TAGS });
      add("b-no-knowledge", { description: CODED });
      add("c-only-code", { description: "&#xE145;", about: "&#xE145; &nbsp;" });
      add("d-claimed", { description: CODED, about: CODED, claimedAt: "2026-01-01T00:00:00.000Z" });
      add("e-verified", { description: CODED, about: CODED, claim: "verified" });
      add("f-pending", { description: CODED, claim: "pending" });
      add("g-curated-about", { description: CODED, about: CODED, curated: { about: { by: "owner" } } });
      add("h-curated-description", { description: CODED, about: CODED, curated: { description: { by: "admin" } } });
      add("i-bad-locks", { description: CODED, about: CODED, curated: "{ikke json" });
      add("j-corrected", { about: CODED });
      add("k-clean", { description: "Egg & honning, 5 < 10 kg.", about: "Vi &unknownthing; selger." });
      add("l-name", { name: "Selma Kafe &amp; Konditori" });
      add("m-cut-tag", { description: "Findal Gård | Et godt sted å være <link rel='stylesheet' id='wp-mediaelement-css' href='https://x" });
      add("n-self-registered", { description: CODED, about: CODED, origin: "self_registered" });
      add("o-owner-data", { description: CODED, about: CODED, dataSource: "owner" });
      add("p-hybrid-data", { description: CODED, about: CODED, dataSource: "hybrid" });
      // The producer wrote it with their own key; a later enrichment write set data_source back to auto.
      add("p2-owner-then-auto", { description: CODED, about: CODED, ownerUpdatedAt: "2026-05-01T00:00:00Z" });
      add("q-page-code", { description: PAGE_CODE, about: PAGE_CODE });
      db.prepare(
        `INSERT INTO agent_knowledge_audit (id, agent_id, field_name, old_value, new_value, changed_by, changed_at, notes)
         VALUES ('audit-1', 'j-corrected', 'about', 'x', ?, 'admin', datetime('now'), 'content-correction-20261201: rettet')`,
      ).run(CODED);

      // a: auth
      eq((await post(router, {}, null)).status, 403, "a1: no key → 403");
      eq((await post(router, { apply: true }, "feil")).status, 403, "a2: wrong key → 403");

      // b: dry run
      const before = dump(db);
      const dry = await post(router, {}, key);
      eq([dry.status, dry.body.dry_run, dump(db) === before], [200, true, true], "b1: dry run by default, nothing written");
      eq(dry.body.description.counts, { would_write: 6, skipped_claimed: 2, skipped_curated: 2, skipped_owner_text: 4 }, "b2: description counts");
      eq(dry.body.about.counts, { would_write: 3, skipped_claimed: 2, skipped_curated: 3, skipped_owner_text: 4 }, "b3: about counts");
      const item = dry.body.description.results.find((r: any) => r.agent_id === "a-both");
      eq([item.outcome, item.old_value_preview.includes("&#229;"), item.new_value_preview.includes("på Torget")], ["would_write", true, true], "b4: the preview shows the change");
      eq(dry.body.names_with_codes, [{ agent_id: "l-name", name: "Selma Kafe &amp; Konditori", decoded: "Selma Kafe & Konditori" }], "f1: a name with a code is reported");
      eq([dry.body.scanned, dry.body.description.candidates, dry.body.about.candidates], [18, 14, 12], "b5: scan size and candidates");

      // c, d, e: apply
      const run = await post(router, { apply: true, reason: "test" }, key);
      eq([run.status, run.body.dry_run], [200, false], "c1: apply");
      eq(run.body.description.counts, { written: 6, skipped_claimed: 2, skipped_curated: 2, skipped_owner_text: 4 }, "c2: description outcomes");
      eq(run.body.about.counts, { written: 3, skipped_claimed: 2, skipped_curated: 3, skipped_owner_text: 4 }, "c3: about outcomes");
      eq(values(db, "a-both"), [DECODED, "Liamyrane 6\n5132 Nyborg\n&lt;o&k>"], "c4: codes decoded, coded tags removed, no «<» that opens a tag is stored");
      eq(values(db, "b-no-knowledge"), [DECODED, null], "c5: a row without agent_knowledge");
      eq(values(db, "m-cut-tag"), ["Findal Gård | Et godt sted å være", null], "c5b: a tag cut off at the end is removed, the text before it stays");
      eq(values(db, "c-only-code"), ["", null], "e1: nothing but codes → description '' and about NULL");
      eq([values(db, "d-claimed"), values(db, "e-verified")], [[CODED, CODED], [CODED, CODED]], "d1: a claimed profile is never written (claimed_at, verified claim)");
      eq(["n-self-registered", "o-owner-data", "p-hybrid-data", "p2-owner-then-auto"].map((id) => values(db, id)), Array(4).fill([CODED, CODED]), "d1b: text a producer wrote without claiming is never written");
      eq(values(db, "q-page-code"), [PAGE_CODE, PAGE_CODE], "d1c: page code is left whole, so the sweep for page code still finds it");
      eq(values(db, "f-pending"), [DECODED, null], "d2: a pending claim is no lock");
      eq(values(db, "g-curated-about"), [DECODED, CODED], "d3: a curated about is left, its description is cleaned");
      eq(values(db, "h-curated-description"), [CODED, DECODED], "d4: a curated description is left, its about is cleaned");
      eq(values(db, "i-bad-locks"), [CODED, CODED], "d5: unreadable locks count as locked");
      eq(values(db, "j-corrected"), ["Vanlig tekst.", CODED], "d6: an about a person corrected is left");
      eq(values(db, "k-clean"), ["Egg & honning, 5 < 10 kg.", "Vi &unknownthing; selger."], "d7: text without codes is untouched");
      eq(db.prepare("SELECT name FROM agents WHERE id = 'l-name'").get().name, "Selma Kafe &amp; Konditori", "f2: the name is not written");
      const audit = db.prepare("SELECT field_name, old_value, new_value, changed_by, notes FROM agent_knowledge_audit WHERE agent_id = 'a-both' ORDER BY field_name DESC").all();
      eq(audit.map((r: any) => [r.field_name, r.old_value, r.new_value, r.changed_by]), [["description", CODED, DECODED, "system"], ["about", CODED_TAGS, "Liamyrane 6\n5132 Nyborg\n&lt;o&k>", "system"]], "c6: one audit row per field, with the full old value");
      eq(audit.every((r: any) => r.notes === `${run.body.batch_tag}: test`), true, "c7: … tagged with the batch and the reason");
      eq(db.prepare("SELECT COUNT(*) AS n FROM agent_knowledge_audit").get().n, 1 + 9, "c8: no audit row for a row that was not written");

      // g: second run
      const after = dump(db);
      const again = await post(router, { apply: "1" }, key);
      eq([again.body.description.counts, again.body.about.counts, dump(db) === after], [{ skipped_claimed: 2, skipped_curated: 2, skipped_owner_text: 4 }, { skipped_claimed: 2, skipped_curated: 3, skipped_owner_text: 4 }, true], "g1: a second run writes nothing");
    });

    // h: write pause
    await withDb(async (db, add) => {
      add("a", { description: CODED });
      setEnrichmentWritePause(db, { vertical: "rfb", enabled: true, reason: "test" }, "test");
      const before = dump(db);
      const dry = await post(router, {}, key);
      const run = await post(router, { apply: true }, key);
      eq([dry.status, run.status, dump(db) === before], [423, 423, true], "h1: while writes are paused: 423, nothing written");
    });

    // i: the cap
    await withDb(async (db, add) => {
      const cap = routeMod.HTML_ENTITY_SWEEP_MAX_ITEMS;
      for (let i = 0; i < 10; i++) add(`a-locked-${i}`, { description: CODED, claimedAt: "2026-01-01T00:00:00.000Z" });
      for (let i = 0; i < cap + 3; i++) add(`b-${String(i).padStart(4, "0")}`, { description: CODED });
      const first = await post(router, { apply: true }, key);
      eq([first.body.description.counts.written, first.body.description.remaining_after_this_call], [cap, 3], "i1: at most the cap per call, locked rows take no place");
      const second = await post(router, { apply: true }, key);
      eq([second.body.description.counts.written, second.body.description.remaining_after_this_call], [3, 0], "i2: the next call takes the rest");
    });
  } catch (e) {
    failed++;
    failures.push("✗ threw: " + (e as Error).stack);
  } finally {
    if (setKeyOurselves) delete process.env.ADMIN_KEY;
  }
  return { passed, failed, failures };
}

if (require.main === module) {
  runAdminAgentsHtmlEntitySweepTests({ log: true }).then((r) => {
    for (const f of r.failures) console.log(f);
    console.log(`\n${r.passed} passed, ${r.failed} failed`);
    process.exit(r.failed > 0 ? 1 : 0);
  });
}
