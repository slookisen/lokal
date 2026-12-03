/**
 * resend-webhook-pulse.test.ts — dev-request
 * 2026-11-29-resend-hendelsespuls-og-dmarc-kilde-per-rad (slookisen/A2A),
 * points 1, 2, 3, 4 and 7 (AK1, AK2, AK3).
 *
 *   rp1-rp4   AK1: three events of two types in the last 24 h → the digest's
 *             RESEND-PULS line with the right numbers, counts.resend_pulse the
 *             same; an event older than 24 h is not counted; no warning
 *   rp5-rp6   AK1: no events and no mail sent → line without warning, plain subject
 *   rp7-rp9   AK2: mail sent and zero events → «⚠» in the line and in the subject
 *   rp10      events but no mail sent / events and mail sent → no warning
 *   rp11-rp19 AK3: GET /admin/resend-webhook/summary — 403 without key; counts
 *             per day, type and outcome; last_event_at; soft bounces; delivered
 *             not linked to a CRM message; with/without/unknown data.message_id;
 *             days clamped; no «@» anywhere in the response
 *
 * Standalone:
 *   node node_modules/tsx/dist/cli.mjs src/services/resend-webhook-pulse.test.ts
 */

import Database from "better-sqlite3";
import http from "http";
import type { AddressInfo } from "net";
import * as initMod from "../database/init";
import { __resetDbFactoryForTesting } from "../database/db-factory";

export interface TestSummary {
  passed: number;
  failed: number;
  failures: string[];
}

export function runResendWebhookPulseTests(opts: { log?: boolean } = {}): Promise<TestSummary> {
  const log = opts.log ?? false;
  let passed = 0;
  let failed = 0;
  const failures: string[] = [];
  function ok(cond: boolean, label: string): void {
    if (cond) { passed++; if (log) console.log(`  ok ${label}`); }
    else { failed++; failures.push(`✗ ${label}`); if (log) console.log(`  ✗ ${label}`); }
  }
  function eq(actual: unknown, expected: unknown, label: string): void {
    const a = JSON.stringify(actual);
    const e = JSON.stringify(expected);
    ok(a === e, `${label} (expected ${e}, got ${a})`);
  }

  return (async () => {
    const prevDb = initMod.__peekDbForTesting();
    const prevExperiencesDbPath = process.env.EXPERIENCES_DB_PATH;
    const prevAdminKey = process.env.ANALYTICS_ADMIN_KEY;
    process.env.EXPERIENCES_DB_PATH = ":memory:";
    __resetDbFactoryForTesting();
    const db = new Database(":memory:");
    let server: http.Server | null = null;
    try {
      initMod.__setDbForTesting(db as any);
      initMod.__initSchemaForTesting(db as any);
      if (!process.env.ADMIN_KEY && !process.env.ANALYTICS_ADMIN_KEY) process.env.ANALYTICS_ADMIN_KEY = "test-admin-key";
      const adminKey = process.env.ADMIN_KEY || process.env.ANALYTICS_ADMIN_KEY || "";
      const cw = require("./cs-watchdog") as typeof import("./cs-watchdog");
      const pulse = require("./resend-webhook-pulse") as typeof import("./resend-webhook-pulse");

      const NOW = new Date("2026-11-30T06:00:00.000Z");
      const H = 3600_000;
      const sqlTime = (msAgo: number) => new Date(NOW.getTime() - msAgo).toISOString().replace("T", " ").slice(0, 19);
      let n = 0;
      const ev = (type: string, outcome: string, msAgo: number, hasMid: number | null = 0, email = "mottaker@rp.invalid") => {
        n++;
        db.prepare(
          `INSERT INTO resend_webhook_events (svix_id, event_type, email, outcome, received_at, has_message_id) VALUES (?, ?, ?, ?, ?, ?)`,
        ).run(`msg_rp_${n}`, type, email, outcome, sqlTime(msAgo), hasMid);
        return `msg_rp_${n}`;
      };
      db.prepare(`INSERT INTO crm_contacts (id, type, email) VALUES ('c-rp', 'producer', 'mottaker@rp.invalid')`).run();
      db.prepare(`INSERT INTO crm_threads (id, contact_id, subject) VALUES ('t-rp', 'c-rp', 'Hei')`).run();
      let m = 0;
      const sent = (msAgo: number, status = "sent") => {
        m++;
        db.prepare(
          `INSERT INTO crm_messages (id, thread_id, direction, from_email, to_emails, subject, sent_at, delivery_status)
           VALUES (?, 't-rp', 'out', 'kontakt@rettfrabonden.com', '["mottaker@rp.invalid"]', 'Hei', ?, ?)`,
        ).run(`<rp-${m}@rettfrabonden.com>`, new Date(NOW.getTime() - msAgo).toISOString(), status);
      };
      const pulseLines = (t: string) => t.split("\n").filter((l) => l.includes("RESEND-PULS"));

      // ── rp5-rp6: AK1 — nothing at all → no warning ─────────────────
      {
        const d = cw.buildDailyDigest(NOW);
        const lines = pulseLines(d.text);
        eq(lines.length, 1, "rp5: the digest always has exactly one pulse line");
        ok(!lines[0].startsWith("⚠") && !lines[0].includes("Webhooken kan ha stoppet"), `rp5: no events, no mail sent → no warning (${lines[0]})`);
        ok(!d.subject.includes("⚠") && !d.subject.includes("Resend"), "rp6: no warning marker in the subject");
        eq((d.counts as any).resend_pulse, { total: 0, by_type_outcome: [], soft_bounces: 0, sent: 0, silent: false }, "rp6: counts.resend_pulse is zero");
        // A failed send / queued draft is not «sent from the server».
        sent(2 * H, "failed");
        sent(2 * H, "queued");
        const d2 = cw.buildDailyDigest(NOW);
        ok(!d2.subject.includes("⚠"), "rp6: failed / queued messages do not count as sent");
      }

      // ── rp7-rp9: AK2 — mail sent, zero events → warning ─────────────
      {
        sent(3 * H);
        sent(5 * H);
        sent(30 * H); // outside the window
        const d = cw.buildDailyDigest(NOW);
        const line = pulseLines(d.text)[0] ?? "";
        ok(line.startsWith("⚠ RESEND-PULS siste døgn: 0 hendelser"), `rp7: the line is a warning (${line})`);
        ok(line.includes("e-post sendt fra serveren 2") && line.includes("Webhooken kan ha stoppet"), "rp8: the warning names the 2 mails sent in the window");
        ok(d.subject.endsWith(" · ⚠ ingen hendelser fra Resend"), `rp9: the subject carries the warning marker (${d.subject})`);
        eq([(d.counts as any).resend_pulse.silent, (d.counts as any).resend_pulse.sent], [true, 2], "rp9: counts.resend_pulse.silent");
      }

      // ── rp1-rp4: AK1 — three events of two types ────────────────────
      {
        ev("email.delivered", "delivery_recorded", 1 * H, 1);
        ev("email.delivered", "delivery_recorded", 4 * H, 0);
        ev("email.bounced", "soft_bounce_logged", 6 * H, 1);
        ev("email.bounced", "hard_bounce_recorded", 25 * H, 1); // older than 24 h
        const d = cw.buildDailyDigest(NOW);
        const lines = pulseLines(d.text);
        eq(lines.length, 1, "rp1: exactly one pulse line");
        eq(
          lines[0],
          "RESEND-PULS siste døgn: 3 hendelser (email.delivered/delivery_recorded 2, email.bounced/soft_bounce_logged 1) · midlertidige avvisninger 1 · e-post sendt fra serveren 2",
          "rp2: the line has the right numbers per type and outcome, transient bounces and mail sent",
        );
        ok(!d.subject.includes("⚠"), "rp3: events arrived → no warning in the subject");
        eq(
          (d.counts as any).resend_pulse,
          {
            total: 3,
            by_type_outcome: [
              { event_type: "email.delivered", outcome: "delivery_recorded", n: 2 },
              { event_type: "email.bounced", outcome: "soft_bounce_logged", n: 1 },
            ],
            soft_bounces: 1,
            sent: 2,
            silent: false,
          },
          "rp4: counts.resend_pulse carries the same numbers",
        );
        ok(!pulseLines(d.text)[0].includes("@"), "rp4: no address in the line");
      }

      // ── rp10: events but nothing sent → no warning ──────────────────
      {
        const p = pulse.resendWebhookPulse(new Date(NOW.getTime() + 0));
        ok(!p.silent, "rp10: events + mail → not silent");
        const later = new Date(NOW.getTime() + 23.5 * H); // every event and mail is older than that window
        const p2 = pulse.resendWebhookPulse(later);
        eq([p2.total, p2.sent, p2.silent], [0, 0, false], "rp10: 0 events and 0 sent → no warning");
        ok(!pulse.resendPulseDigestLine(p2).startsWith("⚠"), "rp10: line without warning");
      }

      // ── rp11-rp19: AK3 — admin summary over HTTP ────────────────────
      {
        // A delivery linked to a CRM message and one that is not.
        const linked = ev("email.delivered", "delivery_recorded", 2 * H, 1);
        const unlinked = ev("email.delivered", "delivery_recorded", 3 * H, null); // pre-column row → unknown
        db.prepare(`INSERT INTO email_delivery_events (svix_id, email, delivered_at, crm_message_id) VALUES (?, 'mottaker@rp.invalid', ?, ?)`)
          .run(linked, NOW.toISOString(), "<rp-4@rettfrabonden.com>");
        db.prepare(`INSERT INTO email_delivery_events (svix_id, email, delivered_at, crm_message_id) VALUES (?, 'mottaker@rp.invalid', ?, NULL)`)
          .run(unlinked, NOW.toISOString());
        ev("email.delivery_delayed", "event_logged", 3 * 24 * H, 0); // 3 days ago

        const express = require("express");
        const routeMod = require("../routes/admin-resend-webhook");
        const app = express();
        app.use("/admin/resend-webhook", routeMod.default);
        server = await new Promise<http.Server>((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
        const port = (server!.address() as AddressInfo).port;
        const get = async (path: string, key: string | null = adminKey) => {
          const res = await fetch(`http://127.0.0.1:${port}${path}`, { headers: key ? { "x-admin-key": key } : {} });
          const text = await res.text();
          return { status: res.status, text, body: JSON.parse(text) };
        };
        eq((await get("/admin/resend-webhook/summary", null)).status, 403, "rp11: no admin key → 403");
        eq((await get("/admin/resend-webhook/summary", "wrong-key")).status, 403, "rp11: wrong admin key → 403");

        // Direct call with a fixed clock for exact numbers.
        const s = pulse.summarizeResendWebhookEvents(7, NOW);
        eq(s.since, "2026-11-24T00:00:00.000Z", "rp12: 7 whole UTC days incl. today");
        eq(
          s.by_day,
          [
            { day: "2026-11-30", event_type: "email.delivered", outcome: "delivery_recorded", n: 4 },
            { day: "2026-11-30", event_type: "email.bounced", outcome: "soft_bounce_logged", n: 1 },
            { day: "2026-11-29", event_type: "email.bounced", outcome: "hard_bounce_recorded", n: 1 },
            { day: "2026-11-27", event_type: "email.delivery_delayed", outcome: "event_logged", n: 1 },
          ],
          "rp13: counts per day, type and outcome",
        );
        eq(s.total, 7, "rp14: total in the window");
        eq(s.soft_bounces, 1, "rp15: transient bounces counted");
        eq(s.delivered, { total: 4, not_linked_to_crm_message: 3 }, "rp16: delivered events not linked to a CRM message (no row or NULL crm_message_id)");
        eq(s.message_id, { with: 4, without: 2, unknown: 1 }, "rp17: events with / without data.message_id, and unknown (pre-column)");
        eq(s.last_event_at, "2026-11-30T05:00:00.000Z", "rp18: time of the latest event (ISO)");
        const s1 = pulse.summarizeResendWebhookEvents(1, NOW);
        eq([s1.total, s1.by_day.every((r) => r.day === "2026-11-30")], [5, true], "rp18: days=1 → today only");

        const r = await get("/admin/resend-webhook/summary?days=7");
        eq([r.status, r.body.ok, r.body.days], [200, true, 7], "rp19: 200 with the admin key");
        ok(Array.isArray(r.body.by_day) && "last_event_at" in r.body && "delivered" in r.body && "message_id" in r.body, "rp19: response has by_day, last_event_at, delivered, message_id");
        ok(!r.text.includes("@"), "rp19 (AK3): no «@» anywhere in the response");
        eq((await get("/admin/resend-webhook/summary")).body.days, 7, "rp19: default days 7");
        eq((await get("/admin/resend-webhook/summary?days=0")).body.days, 1, "rp19: days=0 clamped to 1");
        eq((await get("/admin/resend-webhook/summary?days=9999")).body.days, 90, "rp19: days=9999 clamped to 90");
        eq((await get("/admin/resend-webhook/summary?days=abc")).body.days, 7, "rp19: days=abc → default 7");
      }
    } catch (err: any) {
      failed++;
      failures.push("resend-webhook-pulse: unexpected error: " + String(err?.stack || err));
    } finally {
      if (server) await new Promise<void>((resolve) => server!.close(() => resolve()));
      try { db.close(); } catch { /* already closed */ }
      initMod.__setDbForTesting(prevDb as any);
      if (prevExperiencesDbPath === undefined) delete process.env.EXPERIENCES_DB_PATH;
      else process.env.EXPERIENCES_DB_PATH = prevExperiencesDbPath;
      if (prevAdminKey === undefined) delete process.env.ANALYTICS_ADMIN_KEY;
      else process.env.ANALYTICS_ADMIN_KEY = prevAdminKey;
      __resetDbFactoryForTesting();
    }
    return { passed, failed, failures };
  })();
}

if (require.main === module) {
  runResendWebhookPulseTests({ log: true }).then((r) => {
    console.log(`\nresend-webhook-pulse: ${r.passed} passed, ${r.failed} failed`);
    for (const f of r.failures) console.log(f);
    process.exit(r.failed === 0 ? 0 : 1);
  });
}
