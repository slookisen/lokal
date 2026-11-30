/**
 * expired-address-hold.test.ts — dev-request
 * 2026-11-29-resend-hendelsespuls-og-dmarc-kilde-per-rad (slookisen/A2A),
 * point 8 / AK7: «en `email.bounced` av typen `Transient` med "Message
 * expired" holder adressen ute av neste utvalg på begge plattformer, og en
 * vanlig midlertidig avvisning gjør det ikke.»
 *
 *   xh1-xh3   isMessageExpiredBounce: Transient + «Message expired» in
 *             message or subType (any case / whitespace) → true; ordinary
 *             transient, Permanent, missing bounce → false
 *   xh4-xh8   receiver (processResendWebhookEvent): expired transient →
 *             outcome soft_bounce_logged + one email_expired_holds row, NO
 *             email_bounces / agent_blocklist row, profile untouched; ordinary
 *             transient → no hold; Permanent with the same text → hard bounce
 *             as before (no hold); replayed svix-id → no second count; a
 *             second expiry for the same address bumps expired_count
 *   xh9-xh12  RFB (computeOutreachCandidates, the gate behind the daily job):
 *             expired address excluded (suppressed_counts.expired_hold),
 *             ordinary-transient address still selected, a NEW address for
 *             the held producer selected again
 *   xh13-xh16 Opplevagent (computeGardssalgOutreachSendEligibility, the round
 *             selection behind daily-prep / daily-run / pilot-send): expired
 *             address → reason expired_hold, ordinary transient → eligible,
 *             new address → eligible; candidates route counts expired_hold
 *   xh17-xh19 GET /admin/resend-webhook/expired: 403 without key; the held
 *             addresses with dates and count
 *
 * Standalone:
 *   node node_modules/tsx/dist/cli.mjs src/services/expired-address-hold.test.ts
 */

import http from "http";
import type { AddressInfo } from "net";

export interface TestSummary {
  passed: number;
  failed: number;
  failures: string[];
}

const REALISTIC_ABOUT_TEXT =
  "Vi driver et lite gårdsbruk og lager drikke av råvarer fra vår egen gård. " +
  "Produktene selges direkte fra gårdsutsalget til besøkende gjennom hele sesongen.";

export function runExpiredAddressHoldTests(opts: { log?: boolean } = {}): Promise<TestSummary> {
  const log = opts.log ?? false;
  let passed = 0;
  let failed = 0;
  const failures: string[] = [];
  const out = console.log.bind(console);
  function eq(actual: unknown, expected: unknown, label: string): void {
    const a = JSON.stringify(actual);
    const e = JSON.stringify(expected);
    if (a === e) {
      passed++;
      if (log) out(`  ok ${label}`);
    } else {
      failed++;
      const msg = `✗ ${label}\n    expected: ${e}\n    actual:   ${a}`;
      failures.push(msg);
      if (log) out("  " + msg);
    }
  }

  return (async () => {
    const prevExperiencesDbPath = process.env.EXPERIENCES_DB_PATH;
    const prevPaused = process.env.OUTREACH_PAUSED;
    const prevAdminKey = process.env.ANALYTICS_ADMIN_KEY;
    process.env.EXPERIENCES_DB_PATH = ":memory:";
    delete process.env.OUTREACH_PAUSED;

    const cachePaths = [
      require.resolve("../database/db-factory"),
      require.resolve("./email-service"),
      require.resolve("./blocklist-service"),
      require.resolve("./experience-store"),
      require.resolve("../routes/opplevelser"),
    ];
    const restoreModuleCache = (require("../../tests/module-cache") as typeof import("../../tests/module-cache")).swapOutModules(cachePaths);
    const origLog = console.log;
    const origWarn = console.warn;
    let prevRfbDb: any = null;
    let server: http.Server | null = null;
    try {
      try {
        (require("../config/vertical-config") as typeof import("../config/vertical-config")).loadConfigsAtBoot();
      } catch {
        // already loaded
      }
      const dbFactory = require("../database/db-factory") as typeof import("../database/db-factory");
      dbFactory.__resetDbFactoryForTesting();
      const expDb = dbFactory.getDb("experiences");
      const initMod = require("../database/init") as typeof import("../database/init");
      const Database = require("better-sqlite3") as typeof import("better-sqlite3");
      prevRfbDb = initMod.__peekDbForTesting();
      const rfbDb = new Database(":memory:");
      initMod.__setDbForTesting(rfbDb as any);
      initMod.__initSchemaForTesting(rfbDb as any);
      if (!process.env.ADMIN_KEY && !process.env.ANALYTICS_ADMIN_KEY) process.env.ANALYTICS_ADMIN_KEY = "test-admin-key";
      const adminKey = process.env.ADMIN_KEY || process.env.ANALYTICS_ADMIN_KEY || "";

      const hold = require("./expired-address-hold") as typeof import("./expired-address-hold");
      const svc = require("./resend-webhook") as typeof import("./resend-webhook");
      const aoc = require("../routes/admin-outreach-candidates") as typeof import("../routes/admin-outreach-candidates");
      const opp = require("../routes/opplevelser") as typeof import("../routes/opplevelser");

      // ── xh1-xh3: the matching rule ─────────────────────────────────
      {
        const f = hold.isMessageExpiredBounce;
        eq(
          [
            f({ type: "Transient", subType: "General", message: "Message expired" }),
            f({ type: "transient", subType: "General", message: "smtp; 554 4.4.7 Message  EXPIRED: unable to deliver in 840 minutes" }),
            f({ type: "Transient", subType: "Message expired", message: "" }),
          ],
          [true, true, true],
          "xh1: Transient + «Message expired» in message or subType (any case / spacing) → expired",
        );
        eq(
          [
            f({ type: "Transient", subType: "MailboxFull", message: "452 4.2.2 mailbox full" }),
            f({ type: "Transient", subType: "General", message: "421 try again later" }),
            f({ type: "Transient", subType: "General", message: "expired certificate" }),
          ],
          [false, false, false],
          "xh2: an ordinary transient bounce is not expired",
        );
        eq(
          [f({ type: "Permanent", subType: "General", message: "Message expired" }), f(undefined), f({ message: "Message expired" }), f("Message expired")],
          [false, false, false, false],
          "xh3: Permanent / missing type / missing bounce → not an expired hold",
        );
      }

      // ── fixtures: RFB agents ───────────────────────────────────────
      const seedAgent = (id: string, email: string): void => {
        rfbDb.prepare(
          `INSERT INTO agents (id, name, description, provider, contact_email, url, role, api_key)
           VALUES (?, ?, 'test producer', 'test', ?, ?, 'producer', ?)`,
        ).run(id, `Gård ${id}`, email, `https://${id}.xh-farm.no`, `key-${id}`);
        rfbDb.prepare(
          `INSERT INTO agent_knowledge
             (agent_id, email, about, field_provenance, verification_status, enrichment_status, url_last_status, url_last_probed)
           VALUES (?, ?, 'Vi driver en liten gård med sau og honning, og selger kjøtt og honning direkte fra gården hele året.', '{}', 'verified', 'rich', 200, datetime('now'))`,
        ).run(id, email);
      };
      seedAgent("xh-rfb-exp", "post@exp.xh-farm.no");
      seedAgent("xh-rfb-soft", "post@soft.xh-farm.no");
      seedAgent("xh-rfb-ok", "post@ok.xh-farm.no");
      const gate = () => aoc.computeOutreachCandidates(rfbDb as any, { mode: "first", cooldownDays: 60, limit: 500 });
      const gateIds = () => gate().candidates.map((c) => c.agent_id).sort();
      eq(gateIds(), ["xh-rfb-exp", "xh-rfb-ok", "xh-rfb-soft"], "xh0: all three RFB agents are candidates before any event");

      // ── fixtures: Opplevagent providers ────────────────────────────
      let seq = 0;
      const provenanceFor = (orgNr: string, email: string) =>
        JSON.stringify({
          hjemmeside_verification: { verified: true, classification: "verified", checked_at: "2026-09-01T00:00:00.000Z" },
          epost: [{ source_type: "registry", value: email, source_url: `https://data.brreg.no/enhetsregisteret/api/enheter/${orgNr}` }],
        });
      const mkProvider = (id: string, email: string): void => {
        seq++;
        const orgNr = String(310000000 + seq);
        expDb.prepare(
          `INSERT INTO experience_providers
             (id, navn, vertical, org_nr, kommune, rfb_seed_source, producer_type,
              epost, telefon, hjemmeside, about_text, visit_text, opening_hours_text,
              products, content_source, booking_live, catalog_hidden, slug, field_provenance,
              brreg_verified, antall_ansatte, naeringskode,
              enrichment_state, verification_status, source, confidence)
           VALUES
             (?, ?, 'experiences', ?, 'Voss', 'rfb-seed', 'bryggeri',
              ?, NULL, ?, ?, NULL, NULL,
              'Øl, juleøl', 'provider_site', 0, 0, ?, ?,
              1, 4, NULL,
              'raw', 'pending_verify', 'test-fixture', 'medium')`,
        ).run(id, id, orgNr, email, `https://${id}.no`, REALISTIC_ABOUT_TEXT, id, provenanceFor(orgNr, email));
      };
      mkProvider("xh-opp-exp", "post@xh-opp-exp.no");
      mkProvider("xh-opp-soft", "post@xh-opp-soft.no");
      const oppIds = ["xh-opp-exp", "xh-opp-soft"];
      const oppView = () =>
        opp.computeGardssalgOutreachSendEligibility(expDb, oppIds, { skipRecipientDedupe: true }).map((e) => [
          e.provider_id,
          e.eligible,
          e.eligible ? null : e.reason,
        ]);
      eq(oppView(), [["xh-opp-exp", true, null], ["xh-opp-soft", true, null]], "xh0: both Opplevagent providers are eligible before any event");

      // ── xh4-xh8: the receiver ──────────────────────────────────────
      const bounced = (to: string, bounce: unknown) => ({
        type: "email.bounced",
        created_at: "2026-11-26T22:05:00.000Z",
        data: { email_id: "em_" + Math.random().toString(16).slice(2), to: [to], subject: "Hei", created_at: "2026-11-26T08:05:00.000Z", bounce },
      });
      const EXPIRED = { type: "Transient", subType: "General", message: "Message expired" };
      const ORDINARY = { type: "Transient", subType: "MailboxFull", message: "452 4.2.2 mailbox full" };
      const count = (sql: string) => (rfbDb.prepare(sql).get() as { c: number }).c;
      console.log = () => {};
      console.warn = () => {};
      {
        const r1 = svc.processResendWebhookEvent("msg_xh_1", bounced("Post@EXP.xh-farm.no", EXPIRED));
        const r2 = svc.processResendWebhookEvent("msg_xh_2", bounced("post@xh-opp-exp.no", EXPIRED));
        const r3 = svc.processResendWebhookEvent("msg_xh_3", bounced("post@soft.xh-farm.no", ORDINARY));
        const r4 = svc.processResendWebhookEvent("msg_xh_4", bounced("post@xh-opp-soft.no", ORDINARY));
        eq(
          [r1, r2, r3, r4].map((r) => [r.httpStatus, r.body.outcome]),
          [[200, "soft_bounce_logged"], [200, "soft_bounce_logged"], [200, "soft_bounce_logged"], [200, "soft_bounce_logged"]],
          "xh4: every transient bounce keeps outcome soft_bounce_logged (pulse counts unchanged)",
        );
        eq(
          rfbDb.prepare(`SELECT email, first_expired_at, expired_count, last_svix_id, last_detail FROM email_expired_holds ORDER BY email`).all(),
          [
            { email: "post@exp.xh-farm.no", first_expired_at: "2026-11-26T22:05:00.000Z", expired_count: 1, last_svix_id: "msg_xh_1", last_detail: "Transient/General — Message expired" },
            { email: "post@xh-opp-exp.no", first_expired_at: "2026-11-26T22:05:00.000Z", expired_count: 1, last_svix_id: "msg_xh_2", last_detail: "Transient/General — Message expired" },
          ],
          "xh5: an expired transient writes one hold per address (normalized); an ordinary transient writes none",
        );
        eq(
          [count(`SELECT COUNT(*) c FROM email_bounces`), count(`SELECT COUNT(*) c FROM agent_blocklist`), count(`SELECT COUNT(*) c FROM agents`)],
          [0, 0, 3],
          "xh6: no email_bounces row, no agent_blocklist row, no profile touched",
        );
        const dup = svc.processResendWebhookEvent("msg_xh_1", bounced("post@exp.xh-farm.no", EXPIRED));
        eq([dup.body.outcome, count(`SELECT expired_count c FROM email_expired_holds WHERE email = 'post@exp.xh-farm.no'`)], ["duplicate", 1], "xh7: a replayed svix-id does not count again");
        const hard = svc.processResendWebhookEvent("msg_xh_5", bounced("post@hard.xh-farm.no", { type: "Permanent", subType: "General", message: "Message expired" }));
        eq(
          [hard.body.outcome, count(`SELECT COUNT(*) c FROM email_bounces WHERE email = 'post@hard.xh-farm.no' AND bounce_type = 'hard'`), count(`SELECT COUNT(*) c FROM email_expired_holds WHERE email = 'post@hard.xh-farm.no'`)],
          ["hard_bounce_recorded", 1, 0],
          "xh8: a Permanent bounce is recorded as before (email_bounces 'hard'), never as an expired hold",
        );
        svc.processResendWebhookEvent("msg_xh_6", { ...bounced("post@exp.xh-farm.no", { type: "Transient", message: "554 4.4.7 Message expired after 840 minutes" }), created_at: "2026-11-27T22:05:00.000Z" });
        eq(
          rfbDb.prepare(`SELECT first_expired_at, last_expired_at, expired_count FROM email_expired_holds WHERE email = 'post@exp.xh-farm.no'`).get(),
          { first_expired_at: "2026-11-26T22:05:00.000Z", last_expired_at: "2026-11-27T22:05:00.000Z", expired_count: 2 },
          "xh8: a second expiry for the same address bumps the count and last date",
        );
      }
      console.log = origLog;
      console.warn = origWarn;

      // ── xh9-xh12: RFB selection ────────────────────────────────────
      {
        eq(gateIds(), ["xh-rfb-ok", "xh-rfb-soft"], "xh9 (AK7 RFB): the expired address is out of the next selection; the ordinary transient stays");
        eq((gate().suppressed_counts as any).expired_hold, 1, "xh10: suppressed_counts.expired_hold = 1");
        eq((gate().suppressed_counts as any).hard_bounced, 0, "xh10: not counted as a hard bounce");
        rfbDb.prepare(`UPDATE agent_knowledge SET email = 'salg@exp.xh-farm.no' WHERE agent_id = 'xh-rfb-exp'`).run();
        eq(gateIds(), ["xh-rfb-exp", "xh-rfb-ok", "xh-rfb-soft"], "xh11 (AK7 RFB): a new address for the held producer is selected again");
        const second = aoc.computeOutreachCandidates(rfbDb as any, { mode: "second", cooldownDays: 60, limit: 500 });
        eq((second.suppressed_counts as any).expired_hold, 0, "xh12: mode=second reports expired_hold too (0 after the new address)");
      }

      // ── xh13-xh16: Opplevagent selection ───────────────────────────
      {
        const elig = opp.computeGardssalgOutreachSendEligibility(expDb, oppIds, { skipRecipientDedupe: true });
        eq(oppView(), [["xh-opp-exp", false, "expired_hold"], ["xh-opp-soft", true, null]], "xh13 (AK7 Opplevagent): expired → expired_hold; ordinary transient → still eligible");
        eq((elig[0] as any).expired_at, "2026-11-26T22:05:00.000Z", "xh14: the skip carries when the mail expired");
        const prep = opp.computeGardssalgOutreachDailyPrep(expDb);
        const excluded = new Map(prep.response.excluded.map((x: any) => [x.provider_id, x.reason]));
        eq(
          [excluded.get("xh-opp-exp"), prep.selected.map((s) => s.provider_id).includes("xh-opp-exp"), prep.selected.map((s) => s.provider_id).includes("xh-opp-soft")],
          ["expired_hold", false, true],
          "xh15 (AK7 Opplevagent): daily-prep (the next round) leaves the expired address out and keeps the ordinary one",
        );
        const newEmail = "salg@xh-opp-exp.no";
        const orgNr = (expDb.prepare(`SELECT org_nr FROM experience_providers WHERE id = 'xh-opp-exp'`).get() as { org_nr: string }).org_nr;
        expDb.prepare(`UPDATE experience_providers SET epost = ?, field_provenance = ? WHERE id = 'xh-opp-exp'`).run(newEmail, provenanceFor(orgNr, newEmail));
        eq(oppView(), [["xh-opp-exp", true, null], ["xh-opp-soft", true, null]], "xh16 (AK7 Opplevagent): a new address for the held provider is eligible again");
      }

      // ── xh17-xh19: admin list ──────────────────────────────────────
      {
        const express = require("express");
        const routeMod = require("../routes/admin-resend-webhook");
        const app = express();
        app.use("/admin/resend-webhook", routeMod.default);
        server = await new Promise<http.Server>((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
        const port = (server!.address() as AddressInfo).port;
        const get = async (key: string | null) => {
          const res = await fetch(`http://127.0.0.1:${port}/admin/resend-webhook/expired`, { headers: key ? { "x-admin-key": key } : {} });
          return { status: res.status, body: await res.json() as any };
        };
        eq((await get(null)).status, 403, "xh17: no admin key → 403");
        eq((await get("wrong-key")).status, 403, "xh17: wrong admin key → 403");
        const r = await get(adminKey);
        eq([r.status, r.body.ok, r.body.count], [200, true, 2], "xh18: 200 with the admin key, two held addresses");
        eq(
          r.body.held.map((h: any) => [h.email, h.first_expired_at, h.last_expired_at, h.expired_count, h.detail]),
          [
            ["post@exp.xh-farm.no", "2026-11-26T22:05:00.000Z", "2026-11-27T22:05:00.000Z", 2, "Transient — 554 4.4.7 Message expired after 840 minutes"],
            ["post@xh-opp-exp.no", "2026-11-26T22:05:00.000Z", "2026-11-26T22:05:00.000Z", 1, "Transient/General — Message expired"],
          ],
          "xh19: newest expiry first, with dates, count and the bounce detail; no ordinary-transient address",
        );
      }
    } catch (err: any) {
      failed++;
      failures.push("expired-address-hold: unexpected error: " + String(err?.stack || err));
    } finally {
      console.log = origLog;
      console.warn = origWarn;
      if (server) await new Promise<void>((resolve) => server!.close(() => resolve()));
      try {
        if (prevRfbDb) (require("../database/init") as typeof import("../database/init")).__setDbForTesting(prevRfbDb);
      } catch {
        // best effort
      }
      try {
        (require("../database/db-factory") as typeof import("../database/db-factory")).__resetDbFactoryForTesting();
      } catch {
        // best effort
      }
      const restore = (k: string, v: string | undefined) => {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      };
      restore("EXPERIENCES_DB_PATH", prevExperiencesDbPath);
      restore("OUTREACH_PAUSED", prevPaused);
      restore("ANALYTICS_ADMIN_KEY", prevAdminKey);
      restoreModuleCache();
    }
    return { passed, failed, failures };
  })();
}

if (require.main === module) {
  runExpiredAddressHoldTests({ log: true }).then((r) => {
    console.log(`\nexpired-address-hold: ${r.passed} passed, ${r.failed} failed`);
    for (const f of r.failures) console.log(f);
    process.exit(r.failed === 0 ? 0 : 1);
  });
}
