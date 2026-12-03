/**
 * resend-provider-message-id.test.ts — dev-request
 * 2026-11-29-resend-hendelsespuls-og-dmarc-kilde-per-rad, point 10 («Riktig ID», AK9).
 *
 * Resend / Amazon SES rewrites our nodemailer Message-ID on the wire; the
 * recipient sees `<0102…@eu-west-1.amazonses.com>` and Resend's webhook reports
 * that id in data.message_id. The server stores it next to its own
 * (crm_messages.provider_message_id) and uses it.
 *
 *   pm1-pm3   normalizeProviderMessageId
 *   pm4-pm8   (a) learnt from a webhook event the STRICT resolver links (subject
 *             match); a second, different id never overwrites it; a loose-only
 *             link (subject mismatch, delivery resolver only), an event without a
 *             subject and an ambiguous pair store nothing
 *   pm9-pm10  (b) a later event naming that SES id links by message id, without a
 *             subject, even when a newer send to the same address exists
 *   pm11-pm15 (c) a follow-up threads on the SES id: In-Reply-To = SES id,
 *             References = both (compose path, real sendRaw headers, gårdssalg
 *             options); unknown → exactly as before
 *   pm16-pm18 (d) an inbound reply whose In-Reply-To is the SES id, from a
 *             DIFFERENT sender, lands in the right thread by header (not subject)
 *
 * Standalone:
 *   npx tsx src/services/resend-provider-message-id.test.ts
 */

export interface TestSummary {
  passed: number;
  failed: number;
  failures: string[];
}

export function runResendProviderMessageIdTests(opts: { log?: boolean } = {}): Promise<TestSummary> {
  const log = opts.log ?? false;
  let passed = 0;
  let failed = 0;
  const failures: string[] = [];
  const out = console.log.bind(console);
  function eq(actual: unknown, expected: unknown, label: string): void {
    if (JSON.stringify(actual) === JSON.stringify(expected)) {
      passed++;
      if (log) out(`  ok ${label}`);
    } else {
      failed++;
      const msg = `✗ ${label}\n    expected: ${JSON.stringify(expected)}\n    actual:   ${JSON.stringify(actual)}`;
      failures.push(msg);
      if (log) out("  " + msg);
    }
  }

  return (async () => {
    const prevEnv = {
      EXPERIENCES_DB_PATH: process.env.EXPERIENCES_DB_PATH,
      EMAIL_FORCE_DRY_RUN: process.env.EMAIL_FORCE_DRY_RUN,
      OUTREACH_PAUSED: process.env.OUTREACH_PAUSED,
    };
    process.env.EXPERIENCES_DB_PATH = ":memory:";
    process.env.EMAIL_FORCE_DRY_RUN = "true";
    delete process.env.OUTREACH_PAUSED;

    const initMod = require("../database/init") as typeof import("../database/init");
    const dbFactory = require("../database/db-factory") as typeof import("../database/db-factory");
    const prevDb = initMod.__peekDbForTesting();
    dbFactory.__resetDbFactoryForTesting();
    const Database = require("better-sqlite3") as typeof import("better-sqlite3");
    const db = new Database(":memory:");
    let emailSvc: any = null;
    let prevTransport: { isConfigured: boolean; transporter: unknown } | null = null;
    const origLog = console.log;
    const origWarn = console.warn;
    const quiet = <T>(fn: () => T): T => {
      console.log = () => undefined;
      console.warn = () => undefined;
      try {
        return fn();
      } finally {
        console.log = origLog;
        console.warn = origWarn;
      }
    };
    try {
      try {
        (require("../config/vertical-config") as typeof import("../config/vertical-config")).loadConfigsAtBoot();
      } catch {
        // already loaded
      }
      initMod.__setDbForTesting(db as any);
      initMod.__initSchemaForTesting(db as any);
      const pmi = require("./provider-message-id") as typeof import("./provider-message-id");
      const wh = require("./resend-webhook") as typeof import("./resend-webhook");
      const crmRoute = require("../routes/crm") as typeof import("../routes/crm");
      const crm = require("./crm-service") as typeof import("./crm-service");
      const csi = require("./cs-inbound") as typeof import("./cs-inbound");
      const emailMod = require("./email-service") as typeof import("./email-service");

      // ── pm1-pm3: normalisation ─────────────────────────────────────
      eq(pmi.normalizeProviderMessageId("  <0102ABC-def@EU-WEST-1.amazonses.com> "), "0102abc-def@eu-west-1.amazonses.com", "pm1: trimmed, <> removed, lower-case");
      eq([pmi.normalizeProviderMessageId(""), pmi.normalizeProviderMessageId("DRY_RUN"), pmi.normalizeProviderMessageId(42), pmi.normalizeProviderMessageId("a b@c")], [null, null, null, null], "pm2: junk is not an id");
      eq(pmi.normalizeProviderMessageId("x@" + "y".repeat(1000)), null, "pm3: over-long is not an id");

      // A send through the real compose path (what the RFB daily job uses).
      const sends: Array<Record<string, any>> = [];
      let seq = 0;
      const compose = async (to: string, subject: string, extra: Record<string, unknown> = {}) => {
        const outcome = await quiet(() =>
          crmRoute.executeCompose(
            { to, contactName: "Produsent", subject, bodyText: "Hei!", intent: "resend_send", category: "innkommende", createdBy: "daniel", force: true, vertical: "rfb" },
            {
              sendRaw: async (o) => {
                sends.push(o as any);
                return { success: true, messageId: `<pm-ours-${++seq}@rettfrabonden.com>` };
              },
              ...extra,
            },
          ),
        );
        const b = outcome.body as any;
        const row = db
          .prepare(`SELECT o.result_id AS ours, o.crm_message_id AS mid FROM crm_outbox o WHERE o.id = ?`)
          .get(b.outboxId) as { ours: string; mid: string } | undefined;
        if (!row) throw new Error(`compose failed: ${JSON.stringify(b)}`);
        return { threadId: b.threadId as string, ours: row.ours, crmMessageId: row.mid, last: sends[sends.length - 1] };
      };
      const setSentAt = (crmMessageId: string, minutesAgo: number) =>
        db.prepare(`UPDATE crm_messages SET sent_at = ? WHERE id = ?`).run(new Date(Date.now() - minutesAgo * 60_000).toISOString(), crmMessageId);
      const provider = (crmMessageId: string) =>
        (db.prepare(`SELECT provider_message_id AS p FROM crm_messages WHERE id = ?`).get(crmMessageId) as { p: string | null }).p;
      let svix = 0;
      const event = (type: string, to: string, data: Record<string, unknown>) =>
        quiet(() =>
          wh.processResendWebhookEvent(`svix-pm-${++svix}`, {
            type,
            created_at: new Date().toISOString(),
            data: { to: [to], created_at: new Date().toISOString(), email_id: `re_pm_${svix}`, ...data },
          }),
        );
      const deliveryRowFor = (n: number) =>
        (db.prepare(`SELECT crm_message_id FROM email_delivery_events WHERE svix_id = ?`).get(`svix-pm-${n}`) as { crm_message_id: string | null } | undefined)?.crm_message_id;

      // ── (a) pm4-pm8: learning ──────────────────────────────────────
      const SES_A = "<0102019A1B2C3D4E-AAAA-1111@eu-west-1.amazonses.com>";
      const SES_A_NORM = "0102019a1b2c3d4e-aaaa-1111@eu-west-1.amazonses.com";
      const a = await compose("pm-a@gard-test.no", "Hei fra Rett fra Bonden");
      setSentAt(a.crmMessageId, 30);
      event("email.delivered", "pm-a@gard-test.no", { subject: "Hei fra Rett fra Bonden", message_id: SES_A });
      eq(provider(a.crmMessageId), SES_A_NORM, "pm4: the SES id of a strictly-linked event is stored, normalised, on that message");
      event("email.delivered", "pm-a@gard-test.no", { subject: "Hei fra Rett fra Bonden", message_id: "<0102-other-id@eu-west-1.amazonses.com>" });
      eq(provider(a.crmMessageId), SES_A_NORM, "pm5: a second event with a different id does not overwrite (first seen wins)");

      // Loose-only: the subject does not match → the strict resolver finds nothing;
      // the delivery resolver links the delivery row, but nothing is learnt.
      const c = await compose("pm-c@gard-test.no", "Emne C");
      setSentAt(c.crmMessageId, 20);
      event("email.delivered", "pm-c@gard-test.no", { subject: "Et helt annet emne", message_id: "<0102-loose@eu-west-1.amazonses.com>" });
      eq([deliveryRowFor(svix), provider(c.crmMessageId)], [c.crmMessageId, null], "pm6: a loose-only (delivery resolver) link stores nothing");
      event("email.delivered", "pm-c@gard-test.no", { message_id: "<0102-nosubject@eu-west-1.amazonses.com>" });
      eq(provider(c.crmMessageId), null, "pm7: an event without a subject stores nothing");

      // Ambiguous: two sends with the same subject minutes apart.
      const d1 = await compose("pm-d@gard-test.no", "Samme emne");
      const d2 = await compose("pm-d@gard-test.no", "Samme emne");
      setSentAt(d1.crmMessageId, 6);
      setSentAt(d2.crmMessageId, 4);
      event("email.delivered", "pm-d@gard-test.no", { subject: "Samme emne", message_id: "<0102-ambig@eu-west-1.amazonses.com>" });
      eq([provider(d1.crmMessageId), provider(d2.crmMessageId)], [null, null], "pm8: an ambiguous strict link stores nothing");

      // ── (b) pm9-pm10: linking by the learnt id ──────────────────────
      // A newer send to the same address: without the id, recipient + time would pick it.
      const a2 = await compose("pm-a@gard-test.no", "Noe nytt fra Rett fra Bonden");
      setSentAt(a2.crmMessageId, 2);
      eq(wh.resolveCrmMessageByMessageId(SES_A.toUpperCase(), "pm-a@gard-test.no"), a.crmMessageId, "pm9: resolveCrmMessageByMessageId matches the learnt SES id (any case, with <>)");
      event("email.delivered", "pm-a@gard-test.no", { message_id: SES_A });
      eq(deliveryRowFor(svix), a.crmMessageId, "pm10: a later event with that SES id and no subject links to the first message, not the newer one");
      eq(wh.resolveCrmMessageByMessageId(SES_A, "someone-else@gard-test.no"), null, "pm10b: the recipient check still applies");

      // ── (c) pm11-pm15: follow-ups ──────────────────────────────────
      const f = await compose("pm-a@gard-test.no", "Re: Hei fra Rett fra Bonden", { inReplyToMessageId: a.ours });
      eq([f.last.inReplyToMessageId, f.last.referencesMessageIds], [`<${SES_A_NORM}>`, [`<${SES_A_NORM}>`, a.ours]], "pm11: compose follow-up: In-Reply-To = the SES id, References = SES id + ours");
      const fc = await compose("pm-c@gard-test.no", "Re: Emne C", { inReplyToMessageId: c.ours });
      eq([fc.last.inReplyToMessageId, "referencesMessageIds" in fc.last], [c.ours, false], "pm12: no SES id known → In-Reply-To = ours, no References override (as before)");
      eq(pmi.threadingHeadersFor("<pm-ours-unknown@rettfrabonden.com>"), { inReplyToMessageId: "<pm-ours-unknown@rettfrabonden.com>" }, "pm12b: an id that is none of ours → unchanged");

      // The real transport: the headers on the wire.
      emailSvc = emailMod.emailService as any;
      prevTransport = { isConfigured: emailSvc.isConfigured, transporter: emailSvc.transporter };
      const wire: any[] = [];
      emailSvc.isConfigured = true;
      emailSvc.transporter = { sendMail: async (o: any) => { wire.push(o); return { messageId: "<pm-wire@rettfrabonden.com>" }; } };
      await quiet(() => emailSvc.sendRaw({ to: "pm-a@gard-test.no", subject: "Re: x", textContent: "x", ...pmi.threadingHeadersFor(a.ours) }));
      eq([wire[0]?.headers?.["In-Reply-To"], wire[0]?.headers?.["References"]], [`<${SES_A_NORM}>`, `<${SES_A_NORM}> ${a.ours}`], "pm13: sendRaw puts the SES id in In-Reply-To and both ids in References");
      await quiet(() => emailSvc.sendRaw({ to: "pm-c@gard-test.no", subject: "Re: y", textContent: "y", ...pmi.threadingHeadersFor(c.ours) }));
      eq([wire[1]?.headers?.["In-Reply-To"], wire[1]?.headers?.["References"]], [c.ours, c.ours], "pm14: unknown → In-Reply-To = References = ours, exactly as before");
      await quiet(() => emailSvc.sendEmail({ to: "pm-a@gard-test.no", subject: "Re: z", textContent: "z", isTestSend: false, ...pmi.threadingHeadersFor(a.ours) }));
      eq([wire[2]?.headers?.["In-Reply-To"], wire[2]?.headers?.["References"]], [`<${SES_A_NORM}>`, `<${SES_A_NORM}> ${a.ours}`], "pm14b: sendEmail (gårdssalg path) does the same");

      // Gårdssalg: the send files our Message-ID AS crm_messages.id.
      const G_OURS = "<pm-gard-1@rettfrabonden.com>";
      quiet(() =>
        crm.crmService.ingestThread(
          { threadId: "gardssalg-outreach-pm", subject: "Gårdssalg", category: "marketing", messages: [{ messageId: G_OURS, direction: "out", fromEmail: "kontakt@rettfrabonden.com", toEmails: ["pm-g@gard-test.no"], subject: "Gårdssalg", sentAt: new Date(Date.now() - 10 * 60_000).toISOString() }] } as any,
          "pm-g@gard-test.no",
          "experiences",
        ),
      );
      event("email.delivered", "pm-g@gard-test.no", { subject: "Gårdssalg", message_id: "<0102-GARD@eu-west-1.amazonses.com>" });
      const gOpts = emailSvc.buildGardssalgOutreachEmailOptions("pm-g@gard-test.no", "Gård", "https://opplevagent.no/x", { template: "standard", ...pmi.threadingHeadersFor(G_OURS) });
      eq([provider(G_OURS), gOpts.inReplyToMessageId, gOpts.referencesMessageIds], ["0102-gard@eu-west-1.amazonses.com", "<0102-gard@eu-west-1.amazonses.com>", ["<0102-gard@eu-west-1.amazonses.com>", G_OURS]], "pm15: gårdssalg (id = crm_messages.id): learnt, and the follow-up options carry both ids");

      // ── (d) pm16-pm18: inbound reply ───────────────────────────────
      const inbound = (logId: string, from: string, subject: string, headers: Record<string, string>) =>
        quiet(() =>
          csi.registerInboundInCrm({
            logId,
            emailId: `em-${logId}`,
            fromEmail: from,
            toEmails: ["kontakt@rettfrabonden.com"],
            ccEmails: [],
            subject,
            bodyText: "Ja takk, det høres bra ut.",
            bodyHtml: null,
            sentAt: new Date().toISOString(),
            headers: csi.readInboundHeaders({ headers }),
          }),
        );
      const r1 = inbound("inb-pm-0001-aaaa", "kollega@en-annen-gard.no", "Svar på henvendelse", { "In-Reply-To": "<0102019A1B2C3D4E-AAAA-1111@EU-WEST-1.amazonses.com>" });
      eq(r1.status === "registered" ? [r1.threadId, r1.linkedBy] : r1, [a.threadId, "header"], "pm16: a reply naming the SES id from a DIFFERENT address lands in the thread by header");
      const r2 = inbound("inb-pm-0002-bbbb", "kollega@en-annen-gard.no", "Svar på henvendelse", { References: `<x@y.no> ${SES_A}` });
      eq(r2.status === "registered" ? [r2.threadId, r2.linkedBy] : r2, [a.threadId, "header"], "pm17: …also when the SES id is only in References");
      const r3 = inbound("inb-pm-0003-cccc", "kollega2@en-annen-gard.no", "Svar på henvendelse", { "In-Reply-To": "<0102-never-seen@eu-west-1.amazonses.com>" });
      eq(r3.status === "registered" ? [r3.threadId === a.threadId, r3.linkedBy] : r3, [false, null], "pm18: an unknown SES id links nothing (new thread)");
      const r4 = inbound("inb-pm-0004-dddd", "pm-c@gard-test.no", "Svar", { "In-Reply-To": c.ours });
      eq(r4.status === "registered" ? [r4.threadId, r4.linkedBy] : r4, [c.threadId, "header"], "pm18b: our own Message-ID still links as before");
    } catch (err: any) {
      failed++;
      failures.push("unexpected error: " + String(err?.stack || err));
    } finally {
      console.log = origLog;
      console.warn = origWarn;
      if (emailSvc && prevTransport) {
        emailSvc.isConfigured = prevTransport.isConfigured;
        emailSvc.transporter = prevTransport.transporter;
      }
      try { db.close(); } catch { /* already closed */ }
      initMod.__setDbForTesting(prevDb as any);
      for (const [k, v] of Object.entries(prevEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      dbFactory.__resetDbFactoryForTesting();
    }
    if (log) out(`\n${passed} passed, ${failed} failed`);
    return { passed, failed, failures };
  })();
}

if (require.main === module) {
  runResendProviderMessageIdTests({ log: true }).then((s) => {
    for (const f of s.failures) console.log(f);
    process.exit(s.failed > 0 ? 1 : 0);
  });
}
