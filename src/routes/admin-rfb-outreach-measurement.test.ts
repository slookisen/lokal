/**
 * admin-rfb-outreach-measurement.test.ts — RFB utsending v4, AC7:
 * GET /api/marketplace/admin/rfb-outreach-measurement (read-only, per send).
 *
 *   (a) no / wrong admin key → 403;
 *   (b) «fjern» in the reply's own text → fjern true; «fjern» only in the quoted
 *       mail → fjern false (reply still counts);
 *   (c) views outside the 72 h window, owner views, bots, error statuses and a
 *       prefix-neighbour slug are not counted;
 *   (d) ledger rows with status <> 'sent' or a template outside `rfb-outreach-`
 *       (or none) are left out, as are sends older than `days`;
 *   (e) the JSON body holds no «@» (no e-mail address);
 *   (f) summary.by_template matches the rows;
 *   plus: unsubscribe via email_bounces only after the send, test claims ignored,
 *   delivery via crm_outbox → crm_message_delivery, locked secondary host → empty,
 *   and nothing is written.
 *
 * Exported runAdminRfbOutreachMeasurementTests({log}) -> TestSummary; wired into
 * tests/test.ts (runSerial). Standalone: npx tsx src/routes/admin-rfb-outreach-measurement.test.ts
 */

export interface TestSummary {
  passed: number;
  failed: number;
  failures: string[];
}

const HUMAN_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";
const BOT_UA = "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)";

function callRoute(
  router: any,
  query: Record<string, string>,
  headers: Record<string, string>,
  hostname = "rettfrabonden.com",
): Promise<{ status: number; body: any }> {
  return new Promise((resolve) => {
    const qs = Object.entries(query).map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join("&");
    const url = "/" + (qs ? `?${qs}` : "");
    const req: any = { method: "GET", url, originalUrl: url, path: "/", query, headers, hostname, body: {}, get() { return undefined; } };
    const res: any = {
      statusCode: 200,
      status(c: number) { this.statusCode = c; return this; },
      set() { return this; },
      setHeader() { return this; },
      json(p: any) { resolve({ status: this.statusCode, body: p }); return this; },
      send(p: any) { resolve({ status: this.statusCode, body: p }); return this; },
    };
    router.handle(req, res, (err?: any) => { resolve({ status: err ? 500 : 404, body: { error: String(err ?? "not handled") } }); });
  });
}

export function runAdminRfbOutreachMeasurementTests(opts: { log?: boolean } = {}): Promise<TestSummary> {
  const log = opts.log ?? false;
  let passed = 0;
  let failed = 0;
  const failures: string[] = [];
  const assertEq = (a: unknown, e: unknown, label: string) => {
    if (JSON.stringify(a) === JSON.stringify(e)) { passed++; if (log) console.log(`  ok ${label}`); }
    else { failed++; failures.push(`✗ ${label}\n    expected: ${JSON.stringify(e)}\n    actual:   ${JSON.stringify(a)}`); }
  };

  return (async () => {
    const saved: Record<string, string | undefined> = {};
    for (const k of ["ADMIN_KEY", "ANALYTICS_ADMIN_KEY"]) saved[k] = process.env[k];
    const testKey = "rfb-measurement-test-admin-key";
    process.env.ADMIN_KEY = testKey;

    const initMod = require("../database/init") as typeof import("../database/init");
    const prevDb = initMod.__peekDbForTesting();
    const prevLog = console.log;
    const prevWarn = console.warn;

    try {
      const Database = require("better-sqlite3") as typeof import("better-sqlite3");
      const db = new Database(":memory:");
      initMod.__setDbForTesting(db as any);
      initMod.__initSchemaForTesting(db as any);
      if (!log) { console.log = () => {}; console.warn = () => {}; }

      const mod = require("./admin-rfb-outreach-measurement") as typeof import("./admin-rfb-outreach-measurement");
      const router = mod.default as any;
      const auth = { "x-admin-key": testKey };

      const sqlTs = (d: Date) => d.toISOString().replace("T", " ").replace(/\.\d{3}Z$/, "");
      const HOUR = 3600 * 1000;
      const DAY = 24 * HOUR;
      const wholeSecond = (ms: number) => new Date(Math.floor(ms / 1000) * 1000);
      const nowMs = Date.now();

      const mkAgent = (id: string, name: string, email: string, claimedAt: string | null = null) =>
        db.prepare(
          `INSERT INTO agents (id, name, description, provider, contact_email, url, role, api_key, claimed_at)
           VALUES (?, ?, 'test', 'test', ?, 'https://example.no', 'producer', ?, ?)`,
        ).run(id, name, email, `key-${id}`, claimedAt);
      const mkThread = (threadId: string, email: string) => {
        db.prepare(`INSERT OR IGNORE INTO crm_contacts (id, type, email) VALUES (?, 'producer', ?)`).run(`c-${email}`, email);
        db.prepare(`INSERT INTO crm_threads (id, contact_id, subject) VALUES (?, ?, 'x')`).run(threadId, `c-${email}`);
      };
      let ledgerDay = 0;
      const mkLedger = (p: {
        agentId: string; email: string; touch: string; template: string | null; status: string;
        sentAt: Date; variant?: string | null; threadId?: string | null; outboxId?: string | null;
      }) =>
        db.prepare(
          `INSERT INTO rfb_marketing_send_ledger
             (day, run_id, agent_id, recipient_email, touch, subject_variant, template, status, reserved_at, updated_at, thread_id, outbox_id)
           VALUES (?, 'run-1', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(
          `2026-01-${String(++ledgerDay).padStart(2, "0")}`, p.agentId, p.email, p.touch, p.variant ?? null, p.template, p.status,
          new Date(p.sentAt.getTime() - 2000).toISOString(), p.sentAt.toISOString(), p.threadId ?? null, p.outboxId ?? null,
        );
      const view = (path: string, createdAt: string, o: { ua?: string; owner?: number; status?: number; cls?: string } = {}) =>
        db.prepare(`INSERT INTO analytics_page_views (path, session_id, is_owner, status_code, client_class, created_at) VALUES (?, ?, ?, ?, ?, ?)`)
          .run(path, `h${Math.random().toString(36).slice(2)}:${o.ua ?? HUMAN_UA}`, o.owner ?? 0, o.status ?? 200, o.cls ?? "human", createdAt);
      const inbound = (id: string, threadId: string, from: string, body: string, when: Date) =>
        db.prepare(`INSERT INTO crm_messages (id, thread_id, direction, from_email, subject, body_text, sent_at) VALUES (?, ?, 'in', ?, 'Re: Emne', ?, ?)`)
          .run(id, threadId, from, body, when.toISOString());

      // Send A — first touch, text rfb-outreach-v4: traffic, claim request, takeover,
      // reply with «fjern» in its own text, Resend «delivered».
      const sentA = wholeSecond(nowMs - 10 * DAY);
      const atA = (h: number) => sqlTs(new Date(sentA.getTime() + h * HOUR));
      mkAgent("a-alfa", "Alfa Gård", "post@alfa.example.no", "2026-10-20 10:00:00");
      mkThread("t-alfa", "post@alfa.example.no");
      db.prepare(`INSERT INTO crm_messages (id, thread_id, direction, from_email, to_emails, subject, body_text, sent_at)
        VALUES ('m-alfa', 't-alfa', 'out', 'kontakt@rettfrabonden.com', ?, 'Emne', 'tekst', ?)`).run(JSON.stringify(["post@alfa.example.no"]), sentA.toISOString());
      db.prepare(`INSERT INTO crm_outbox (id, thread_id, intent, status, to_emails, subject, body_text, created_by, crm_message_id)
        VALUES ('o-alfa', 't-alfa', 'resend_send', 'completed', ?, 'Emne', 'tekst', 'claude', 'm-alfa')`).run(JSON.stringify(["post@alfa.example.no"]));
      db.prepare(`INSERT INTO crm_message_delivery (crm_message_id, status, updated_at) VALUES ('m-alfa', 'delivered', ?)`).run(atA(0.1));
      mkLedger({ agentId: "a-alfa", email: "post@alfa.example.no", touch: "first", template: "rfb-outreach-v4", status: "sent", sentAt: sentA, variant: "A", threadId: "t-alfa", outboxId: "o-alfa" });
      const P = (s: string) => `/produsent/${s}`;
      view(P("alfa-gard"), atA(1));
      view(P("alfa-gard"), atA(71.9));
      view(P("alfa-gard"), atA(72.1));                                // outside (after)
      view(P("alfa-gard"), atA(-1));                                  // outside (before the send)
      view(P("alfa-gard"), atA(2), { owner: 1 });                     // owner
      view(P("alfa-gard"), atA(2), { ua: BOT_UA, cls: "search_bot" }); // bot
      view(P("alfa-gard"), atA(2), { status: 404 });                  // error status
      view(P("alfa-gard-x"), atA(1));                                 // prefix neighbour
      view("/selger", atA(3));
      db.prepare(`INSERT INTO agent_claims (id, agent_id, claimant_name, claimant_email, status, source, created_at)
        VALUES ('cl-a', 'a-alfa', 'Test Person', 'post@alfa.example.no', 'code_sent', 'organic', ?)`).run(atA(30));
      inbound("in-alfa", "t-alfa", "post@alfa.example.no", "Hei, fjern profilen vår takk.", new Date(sentA.getTime() + 20 * HOUR));

      // Send B — second touch, rfb-outreach-v5-followup: reply from the address in
      // another thread with «fjern» only in the quoted mail; a test claim; an
      // unsubscribe row from BEFORE the send.
      const sentB = wholeSecond(nowMs - 9.5 * DAY);
      mkAgent("a-beta", "Beta Gård", "post@beta.example.no");
      mkThread("t-beta", "post@beta.example.no");
      mkThread("t-beta-other", "post@beta.example.no");
      mkLedger({ agentId: "a-beta", email: "post@beta.example.no", touch: "second", template: "rfb-outreach-v5-followup", status: "sent", sentAt: sentB, variant: "B", threadId: "t-beta" });
      inbound("in-beta", "t-beta-other", "Post@Beta.example.no",
        "Takk, vi tenker på det.\n\nPå tirsdag skrev Rett fra Bonden <kontakt@rettfrabonden.com>:\n> Svar «fjern» om du ikke vil høre mer fra oss.",
        new Date(sentB.getTime() + 5 * HOUR));
      db.prepare(`INSERT INTO agent_claims (id, agent_id, claimant_name, claimant_email, status, source, created_at)
        VALUES ('cl-b', 'a-beta', 'Test', 'test@beta.example.no', 'code_sent', 'test', ?)`).run(sqlTs(new Date(sentB.getTime() + HOUR)));
      db.prepare(`INSERT INTO email_bounces (email, bounced_at, bounce_type) VALUES ('post@beta.example.no', ?, 'unsubscribe')`)
        .run(sqlTs(new Date(sentB.getTime() - DAY)));

      // Send C — first touch, rfb-outreach-v4, no reply: /avmeld unsubscribe after the send.
      const sentC = wholeSecond(nowMs - 8 * DAY);
      mkAgent("a-gamma", "Gamma Gård", "post@gamma.example.no");
      mkLedger({ agentId: "a-gamma", email: "post@gamma.example.no", touch: "first", template: "rfb-outreach-v4", status: "sent", sentAt: sentC, variant: "B" });
      db.prepare(`INSERT INTO email_bounces (email, bounced_at, bounce_type) VALUES ('Post@Gamma.example.no', ?, 'unsubscribe')`)
        .run(sqlTs(new Date(sentC.getTime() + 2 * HOUR)));

      // Excluded rows.
      mkAgent("a-x", "X Gård", "post@x.example.no");
      mkLedger({ agentId: "a-x", email: "post@x1.example.no", touch: "first", template: "rfb-outreach-v4", status: "failed", sentAt: wholeSecond(nowMs - 7 * DAY) });
      mkLedger({ agentId: "a-x", email: "post@x2.example.no", touch: "first", template: "rfb-outreach-v4", status: "unknown", sentAt: wholeSecond(nowMs - 7 * DAY) });
      mkLedger({ agentId: "a-x", email: "post@x3.example.no", touch: "first", template: "personal-v4", status: "sent", sentAt: wholeSecond(nowMs - 6 * DAY) });
      mkLedger({ agentId: "a-x", email: "post@x4.example.no", touch: "second", template: null, status: "sent", sentAt: wholeSecond(nowMs - 6 * DAY) });
      mkLedger({ agentId: "a-x", email: "post@x5.example.no", touch: "first", template: "rfb-outreach-v4", status: "sent", sentAt: wholeSecond(nowMs - 40 * DAY) });

      const counts = () =>
        ["analytics_page_views", "crm_messages", "rfb_marketing_send_ledger", "email_bounces", "agent_claims", "crm_outbox", "crm_message_delivery"]
          .map((t) => (db.prepare(`SELECT COUNT(*) AS c FROM ${t}`).get() as { c: number }).c);
      const before = counts();

      // (a) auth
      const unauth = await callRoute(router, {}, {});
      assertEq(unauth.status === 401 || unauth.status === 403, true, "a: no admin key is refused");
      const wrong = await callRoute(router, {}, { "x-admin-key": "nope" });
      assertEq(wrong.status === 401 || wrong.status === 403, true, "a: wrong admin key is refused");

      const r = await callRoute(router, {}, auth);
      assertEq(r.status, 200, "ok: status 200 with admin key");
      const sends = (r.body.sends ?? []) as any[];
      const byAgent = Object.fromEntries(sends.map((s) => [s.agent_id, s]));

      // (d) exclusions
      assertEq(sends.map((s) => s.agent_id), ["a-alfa", "a-beta", "a-gamma"], "d: only status 'sent' + rfb-outreach-* inside the window, oldest first");
      assertEq(r.body.window.days, 28, "d: default window 28 days");

      const a = byAgent["a-alfa"];
      assertEq(
        [a.slug, a.touch, a.template, a.subject_variant, a.window_complete, a.sent_at],
        ["alfa-gard", "first", "rfb-outreach-v4", "A", true, sentA.toISOString()],
        "A: slug, touch, template, variant, window_complete, sent_at (ledger updated_at)",
      );
      // (c)
      assertEq(a.views_profile_72h, 2, "c: profile views inside 72 h only (no owner/bot/404/outside, no prefix leakage)");
      assertEq(a.selger_opens_72h, null, "A: selger opens not attributable (path stored without ?agent=) → null");
      // (b)
      assertEq([a.code_requested, a.claimed, a.replied, a.fjern, a.unsubscribed, a.delivery], [true, true, true, true, true, "delivered"],
        "b: A — claim request, claimed, reply with «fjern» in own text, delivery via outbox");

      const b = byAgent["a-beta"];
      assertEq([b.slug, b.touch, b.views_profile_72h], ["beta-gard", "second", 0], "B: second touch, no views");
      assertEq([b.replied, b.fjern, b.unsubscribed], [true, false, false], "b: B — «fjern» only in quoted text → fjern false; old unsubscribe ignored");
      assertEq([b.code_requested, b.claimed, b.delivery], [false, false, null], "B: test claim ignored, no delivery link");

      const c = byAgent["a-gamma"];
      assertEq([c.replied, c.fjern, c.unsubscribed], [false, false, true], "C: unsubscribe row after the send counts");

      // (e)
      assertEq(JSON.stringify(r.body).includes("@"), false, "e: response holds no «@»");
      assertEq(JSON.stringify(r.body).includes("Test Person"), false, "e: no claimant name");

      // (f)
      assertEq(r.body.summary, {
        total_sends: 3,
        by_template: {
          "rfb-outreach-v4": { sends: 2, replied: 1, fjern: 1, unsubscribed: 2, code_requested: 1, claimed: 1, with_views_72h: 1 },
          "rfb-outreach-v5-followup": { sends: 1, replied: 1, fjern: 0, unsubscribed: 0, code_requested: 0, claimed: 0, with_views_72h: 0 },
        },
      }, "f: summary.by_template matches the rows");

      const wide = await callRoute(router, { days: "45" }, auth);
      assertEq(((wide.body.sends ?? []) as any[]).length, 4, "days=45 includes the 40-day-old send");
      const short = await callRoute(router, { days: "9" }, auth);
      assertEq(((short.body.sends ?? []) as any[]).map((s) => s.agent_id), ["a-gamma"], "days=9 leaves out older sends");
      assertEq([mod.parseRfbOutreachMeasurementDays("999"), mod.parseRfbOutreachMeasurementDays("0"), mod.parseRfbOutreachMeasurementDays("x")], [60, 28, 28],
        "days: capped at 60, default 28");

      const locked = await callRoute(router, {}, auth, "opplevagent.no");
      assertEq([locked.status, locked.body.sends, locked.body.summary.total_sends], [200, [], 0], "locked secondary host: empty answer");

      assertEq(counts(), before, "read-only: no rows written by the endpoint");
    } finally {
      console.log = prevLog;
      console.warn = prevWarn;
      try { if (prevDb) initMod.__setDbForTesting(prevDb); } catch { /* ignore */ }
      for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    }
    return { passed, failed, failures };
  })();
}

if (require.main === module) {
  runAdminRfbOutreachMeasurementTests({ log: true }).then((s) => {
    console.log(`${s.passed} passed, ${s.failed} failed`);
    for (const f of s.failures) console.log(f);
    process.exit(s.failed ? 1 : 0);
  });
}
