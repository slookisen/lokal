/**
 * cs-reply-proposals.test.ts — dev-request 2026-11-10-cs-paa-serveren
 * (slookisen/A2A), skive S2: proposals, the send worker and the approval queue.
 *
 *   cr1-cr8    create: recipient from the thread (never the caller), In-Reply-To,
 *              subject, autosend off → approval queue, supersede, 404/409.
 *   cr9-cr20   automatic send: every gate (kind, change verified, change wording,
 *              branding, æøå/mojibake, bounce, duplicate, quotas, live
 *              transport, newer customer message, already answered) and a clean
 *              send in the SAME thread with In-Reply-To.
 *   cr21-cr26  bookkeeping: outbox + crm_messages + action, no outreach_sent_log
 *              row, no outreach quota, thread leaves «trenger svar».
 *   cr27-cr33  transport failure: retry with back-off, one outbox/message row,
 *              failed after 3; lease expiry → «ukjent utfall», never re-sent;
 *              concurrent processing sends once.
 *   cr34-cr41  approval queue: approve (with edits) sends as daniel, reject,
 *              edit, refusal of unknown-outcome rows; worker run-ledger row.
 *   crx1-crx8  review fixes: Send from the queue never leaves a stuck row;
 *              edits after a failure are what the CRM shows; a newer customer
 *              message needs an explicit acknowledgement; never our own
 *              address, never a non-contact automatically; a change request
 *              must belong to the thread; a lost lease is not re-queued.
 *   crx9-crx12 second re-review: a live proposal's failed outbox row is not
 *              «ikke kom fram»; a kept forward copy stands for the sender it
 *              names (never a bounce, never our own address).
 *   crx13-crx14 a kept copy the server logged as an auto-reply is no person;
 *              the reply subject drops «(fra …)» with parentheses in it.
 *   ks1-ks17   «kjoper_svar»: own flag (default off), the link check (only
 *              live public profiles on rettfrabonden.com), the thread's
 *              buyer mark, other kinds unchanged, Daniel's Send not gated.
 *   cr42-cr52  routes, /outbox/:id/result validation, needs-reply + watchdog +
 *              digest integration.
 *
 * Standalone:
 *   node node_modules/tsx/dist/cli.mjs src/services/cs-reply-proposals.test.ts
 */

import Database from "better-sqlite3";
import * as initMod from "../database/init";
import { __resetDbFactoryForTesting } from "../database/db-factory";

export interface TestSummary {
  passed: number;
  failed: number;
  failures: string[];
}

export function runCsReplyProposalsTests(opts: { log?: boolean } = {}): Promise<TestSummary> {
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
    process.env.EXPERIENCES_DB_PATH = ":memory:";
    __resetDbFactoryForTesting();
    const db = new Database(":memory:");
    try {
      initMod.__setDbForTesting(db as any);
      initMod.__initSchemaForTesting(db as any);
      const rp = require("./cs-reply-proposals") as typeof import("./cs-reply-proposals");
      const crm = require("./crm-service") as typeof import("./crm-service");
      const nr = require("./crm-needs-reply") as typeof import("./crm-needs-reply");
      const cw = require("./cs-watchdog") as typeof import("./cs-watchdog");

      const ON = { CS_AUTOSEND_ENABLED: "1" } as unknown as NodeJS.ProcessEnv;
      const OFF = {} as unknown as NodeJS.ProcessEnv;
      const ago = (h: number) => new Date(Date.now() - h * 3600_000).toISOString();
      const sends: any[] = [];
      let sendResult: { success: boolean; messageId?: string; error?: string } = { success: true, messageId: "<smtp-1@rfb>" };
      const sendRaw = async (o: any) => { sends.push(o); return sendResult; };
      const deps = (extra: Record<string, unknown> = {}) => ({ env: ON, sendRaw, liveTransport: true, ...extra });

      let n = 0;
      const mkThread = (vertical: "rfb" | "experiences" = "rfb", opts: { email?: string; subject?: string; rfc?: string | null; h?: number } = {}) => {
        n++;
        const id = `rp-t${n}`;
        const email = opts.email ?? `kunde${n}@x.no`;
        crm.crmService.ingestThread(
          {
            threadId: id,
            subject: opts.subject ?? `Spørsmål ${n}`,
            category: "innkommende",
            messages: [
              {
                messageId: `${id}-in1`, direction: "in", fromEmail: email, toEmails: ["kontakt@rettfrabonden.com"],
                subject: opts.subject ?? `Spørsmål ${n}`, bodyText: "Hei, et spørsmål", sentAt: ago(opts.h ?? 2),
                rawMetadata: opts.rfc === null ? {} : { source: "resend_inbound", rfc_message_id: opts.rfc ?? `<in-${n}@mail.x.no>` },
              },
            ],
          },
          email,
          vertical,
        );
        return { id, email };
      };
      const addInbound = (threadId: string, email: string, msAhead = 1000) => {
        crm.crmService.ingestThread(
          { threadId, messages: [{ messageId: `${threadId}-in-${Date.now()}-${Math.random()}`, direction: "in", fromEmail: email, bodyText: "Og en ting til", sentAt: new Date(Date.now() + msAhead).toISOString() }] },
          email,
          "rfb",
        );
      };
      const create = (threadId: string, extra: Partial<Parameters<typeof rp.createReplyProposal>[0]> = {}, env = ON) =>
        rp.createReplyProposal({ threadId, kind: "takk", bodyText: "Takk for meldingen! Vi ser på saken og svarer deg i morgen.", createdBy: "claude", ...extra }, { env });
      const P = (id: string) => rp.getProposal(id)!;

      // ── create ───────────────────────────────────────────────────────
      const t1 = mkThread("rfb", { subject: "SV: Åpningstider i jula" });
      const c1 = create(t1.id);
      ok(c1.ok === true, "cr1: a proposal is created");
      const p1 = c1.ok ? c1.proposal : (null as any);
      eq([p1.status, p1.to_email, p1.in_reply_to], ["pending", t1.email, `<in-1@mail.x.no>`], "cr2: pending; recipient = sender of the latest inbound; In-Reply-To = its Message-ID");
      eq(p1.subject, "Re: Åpningstider i jula", "cr3: subject «Re: <original>» without stacking prefixes, æøå kept");
      const t2 = mkThread();
      const c2 = create(t2.id, {}, OFF);
      eq(c2.ok && [c2.proposal.status, c2.proposal.block_reason], ["approval_needed", "autosending_av"], "cr4: autosend off → straight to the approval queue (never a silent pending)");
      const c2b = create(t2.id, { bodyText: "Ny versjon av svaret." }, OFF);
      eq([c2b.ok && c2b.superseded, P(c2.ok ? c2.proposal.id : "").status], [[c2.ok ? c2.proposal.id : ""], "superseded"], "cr5: a newer proposal supersedes the open one on the same thread");
      eq((create("nope") as any).status, 404, "cr6: unknown thread → 404");
      crm.crmService.ingestThread(
        { threadId: "rp-out-only", subject: "Utsending", category: "marketing", messages: [{ messageId: "rp-out-only-1", direction: "out", fromEmail: "kontakt@rettfrabonden.com", toEmails: ["p@x.no"], sentAt: ago(5) }] },
        "p@x.no", "rfb");
      const c6 = create("rp-out-only");
      eq([(c6 as any).status, (c6 as any).error], [409, "no_inbound_message"], "cr7: a thread without a message from a person → 409 (use /compose)");
      eq(rp.replySubject("Re: SV: [Innkommende] Hei"), "Re: Hei", "cr8: replySubject strips Re:/SV:/[Innkommende]");

      // ── automatic send: a clean one ──────────────────────────────────
      sends.length = 0;
      const r1 = await rp.processProposal(p1.id, deps());
      eq(r1.outcome, "sent", "cr9: a clean «takk» proposal is sent automatically");
      eq([sends.length, sends[0]?.to, sends[0]?.inReplyToMessageId], [1, t1.email, "<in-1@mail.x.no>"], "cr10: to the thread's contact, in the same thread (In-Reply-To)");
      ok(String(sends[0]?.from).includes("Rett fra Bonden"), "cr11: From carries the thread platform's name");
      {
        // Same path end to end through the real sendRaw, rendered on the wire.
        const { emailService } = require("./email-service") as typeof import("./email-service");
        const wireMod = require("./email-agent-header.test") as typeof import("./email-agent-header.test");
        const tw = mkThread("rfb", { subject: "Åpningstider på lørdag" });
        const cw1 = create(tw.id, { bodyText: "Hei,\n\nTakk for meldingen! Vi har åpent lørdag 10–14. Se https://rettfrabonden.com/produsent/bjork-gard\n\nVennlig hilsen\nRett fra Bonden" });
        const wire = await wireMod.withWireTransport(async () => {
          await rp.processProposal(cw1.ok ? cw1.proposal.id : "", deps({ sendRaw: (o: any) => emailService.sendRaw(o) }));
        });
        const parts = wireMod.textParts(wire[0]?.raw ?? "");
        eq([wire.length, parts.map((p) => [p.contentType, p.encoding])], [1, [["text/plain", "base64"], ["text/html", "base64"]]], "cr11c (S1 withdrawn): the CS reply text stays base64 on the wire");
        eq(parts[0]?.decoded, cw1.ok ? cw1.proposal.body_text : null, "cr11d: æøå and the link arrive unchanged");
        ok(!/^X-Lokal-Agent:/im.test(wireMod.topHeaders(wire[0]?.raw ?? "")), "cr11e (dev-request 2026-12-05-utsending-havner-i-soppelpost-hos-microsoft, AK2): no X-Lokal-Agent header on the CS reply");
      }
      const sent1 = P(p1.id);
      eq([sent1.status, sent1.sent_mode, sent1.smtp_message_id], ["sent", "auto", "<smtp-1@rfb>"], "cr12: proposal sent (auto), SMTP id stored");

      // ── gates ────────────────────────────────────────────────────────
      const gate = async (threadOpts: Parameters<typeof mkThread>[1], extra: Partial<Parameters<typeof rp.createReplyProposal>[0]>, d: Record<string, unknown> = {}, vertical: "rfb" | "experiences" = "rfb") => {
        const t = mkThread(vertical, threadOpts);
        // A linked change belongs to the conversation it confirms.
        for (const cid of extra.changeRequestIds ?? []) db.prepare("UPDATE cs_change_requests SET thread_id = ? WHERE id = ?").run(t.id, cid);
        const c = create(t.id, extra);
        if (!c.ok) return { outcome: "create_failed", reason: (c as any).error };
        return rp.processProposal(c.proposal.id, deps(d));
      };
      eq(await gate({}, { kind: "annet" }).then((r) => [r.outcome, r.reason]), ["approval_needed", "kind_krever_godkjenning"], "cr13: kind «annet» → approval queue");
      eq(await gate({}, { kind: "fjernet", bodyText: "Profilen din er fjernet." }).then((r) => r.reason), "endring_mangler", "cr14: «fjernet» without a linked change request → stopped");
      eq(await gate({}, { kind: "takk", bodyText: "Takk! Vi har nå oppdatert åpningstidene på siden." }).then((r) => r.reason), "endring_ikke_verifisert", "cr15: text that says a change was made, without a verified change → stopped");
      eq(await gate({}, { kind: "rettelse_bekreftet", changeRequestIds: ["chg-1"], bodyText: "Vi har rettet telefonnummeret." }).then((r) => r.reason), "endring_ikke_verifisert", "cr16: a linked change that is not verified (S4 table absent) → stopped");
      const insCr = db.prepare(
        `INSERT INTO cs_change_requests (id, vertical, target_id, requester_email, kind, authority, status, created_by, created_at, updated_at)
         VALUES (?, 'rfb', 'ag-x', 'k@x.no', ?, 'registered_email', ?, 'claude', ?, ?)`,
      );
      const tsNow = new Date().toISOString();
      insCr.run("chg-ok", "profile_update", "verified", tsNow, tsNow);
      insCr.run("chg-pending", "profile_update", "executed", tsNow, tsNow);
      insCr.run("chg-failed", "profile_update", "verify_failed", tsNow, tsNow);
      insCr.run("chg-hidden", "removal", "hidden", tsNow, tsNow);
      eq(await gate({}, { kind: "rettelse_bekreftet", changeRequestIds: ["chg-pending"], bodyText: "Vi har rettet telefonnummeret." }).then((r) => [r.outcome, r.reason]), ["waiting", "venter_paa_endring"], "cr16b: executed but not yet verified → the reply WAITS (re-checked), not sent");
      eq(await gate({}, { kind: "rettelse_bekreftet", changeRequestIds: ["chg-failed"], bodyText: "Vi har rettet telefonnummeret." }).then((r) => [r.outcome, r.reason]), ["approval_needed", "endring_ikke_verifisert"], "cr16c: a change that failed verification → approval queue");
      eq(await gate({}, { kind: "fjern_steg1", changeRequestIds: ["chg-hidden"], bodyText: "Profilen din er nå skjult, og den slettes om 24 timer." }).then((r) => r.outcome), "sent", "cr16d: «fjern_steg1» may go once the removal is hidden");
      eq(await gate({}, { kind: "fjernet", changeRequestIds: ["chg-hidden"], bodyText: "Profilen din er fjernet." }).then((r) => r.outcome), "waiting", "cr16e: «fjernet» waits until the removal is VERIFIED");
      eq(await gate({}, { kind: "rettelse_bekreftet", changeRequestIds: ["chg-ok"], bodyText: "Vi har rettet telefonnummeret." }).then((r) => r.outcome), "sent", "cr17: the same reply with a VERIFIED change is sent");
      eq(await gate({}, { kind: "takk", bodyText: "Se rettfrabonden.com for mer." }, {}, "experiences").then((r) => r.reason), "feil_merkevare", "cr18: another platform's brand/domain in an Opplevagent reply → stopped");
      eq(await gate({}, { kind: "takk", bodyText: "Takk, vi ser paa saken." }).then((r) => r.reason), "tegnsett", "cr19: æøå written as «paa» → stopped");
      eq(await gate({}, { kind: "takk", bodyText: "Takk for svaret, vi ser pÃ¥ saken." }).then((r) => r.reason), "tegnsett", "cr19b: mojibake → stopped");
      eq(await gate({}, {}, { liveTransport: false }).then((r) => r.reason), "transport_ikke_live", "cr20: dry-run transport → stopped (a dry run is never «sent»)");
      {
        const t = mkThread("rfb", { email: "bounced@x.no" });
        db.prepare(`INSERT INTO email_bounces (email, bounced_at, bounce_type) VALUES ('bounced@x.no', '2026-11-01', 'hard')`).run();
        const c = create(t.id);
        eq(c.ok && (await rp.processProposal(c.proposal.id, deps())).reason, "mottaker_avvist", "cr20b: hard-bounced recipient → stopped on the automatic path");
      }
      {
        const t = mkThread();
        const c = create(t.id);
        addInbound(t.id, t.email);
        eq(c.ok && (await rp.processProposal(c.proposal.id, deps())).reason, "ny_melding_etter_forslag", "cr20c: the customer wrote again after the proposal → stopped");
      }
      {
        const t = mkThread();
        const c = create(t.id);
        crm.crmService.recordOutboundReply({ threadId: t.id, vertical: "rfb", toEmails: [t.email], subject: "Re", bodyText: "Daniel svarte selv", deliveryStatus: "sent", sentAt: new Date(Date.now() + 2000).toISOString() });
        const r = c.ok ? await rp.processProposal(c.proposal.id, deps()) : null;
        eq([r?.outcome, r?.reason], ["superseded", "allerede_besvart"], "cr20d: someone answered after the proposal → superseded, not sent");
      }

      // ── bookkeeping of the clean send ────────────────────────────────
      const msg = db.prepare(`SELECT id, direction, delivery_status, raw_metadata FROM crm_messages WHERE id = ?`).get(sent1.crm_message_id) as any;
      ok(msg?.direction === "out" && msg?.delivery_status === "sent" && JSON.parse(msg.raw_metadata).cs_reply === true, "cr21: crm_messages has the reply (out, sent, cs_reply)");
      const ob = db.prepare(`SELECT status, result_id, intent, created_by FROM crm_outbox WHERE id = ?`).get(sent1.outbox_id) as any;
      eq([ob?.status, ob?.result_id, ob?.intent, ob?.created_by], ["completed", "<smtp-1@rfb>", "resend_send", "claude"], "cr22: crm_outbox row completed with the SMTP id (threading key for the next inbound)");
      ok(!!db.prepare(`SELECT 1 FROM crm_actions WHERE thread_id = ? AND type = 'sent' AND payload LIKE ?`).get(t1.id, `%${p1.id}%`), "cr23: a «sent» action names the proposal");
      eq((db.prepare(`SELECT COUNT(*) n FROM outreach_sent_log WHERE message_id = ?`).get(sent1.crm_message_id) as any).n, 0, "cr24: a CS reply is never logged as cold outreach");
      {
        // Even when the contact maps to a producer agent (the trigger's own condition).
        db.pragma("foreign_keys = OFF");
        const t = mkThread();
        db.prepare(`UPDATE crm_contacts SET agent_id = 'ag-test-1' WHERE email = ?`).run(t.email);
        db.pragma("foreign_keys = ON");
        const c = create(t.id);
        if (c.ok) await rp.processProposal(c.proposal.id, deps());
        const mid = c.ok ? P(c.proposal.id).crm_message_id : null;
        eq((db.prepare(`SELECT COUNT(*) n FROM outreach_sent_log WHERE message_id = ?`).get(mid) as any).n, 0, "cr25: …also when the contact is a known producer");
      }
      ok(!nr.computeNeedsReply({}).threads.some((t) => t.thread_id === t1.id), "cr26: the answered thread leaves «trenger svar»");

      // ── duplicate + quotas ───────────────────────────────────────────
      {
        addInbound(t1.id, t1.email, 5000);
        const c = create(t1.id); // same body as the sent one
        eq(c.ok && (await rp.processProposal(c.proposal.id, deps())).reason, "duplikat", "cr26b: the same text again on the thread within 24 h → stopped");
        const c2 = create(t1.id, { bodyText: "Et annet svar på det nye spørsmålet." });
        eq(c2.ok && (await rp.processProposal(c2.proposal.id, deps({ env: { ...ON, CS_AUTOSEND_MAX_PER_RECIPIENT_PER_DAY: "1" } }))).reason, "kvote_mottaker", "cr26c: per-recipient reply quota");
        eq(c2.ok && (await rp.processProposal((create(t1.id, { bodyText: "Tredje variant." }) as any).proposal.id, deps({ env: { ...ON, CS_AUTOSEND_MAX_PER_DAY: "2" } }))).reason, "kvote_dag", "cr26d: per-day reply quota (separate from the outreach cap)");
      }

      // ── transport failure, lease, concurrency ────────────────────────
      {
        const t = mkThread();
        const c = create(t.id);
        const id = c.ok ? c.proposal.id : "";
        sendResult = { success: false, error: "421 try again" };
        const f1 = await rp.processProposal(id, deps());
        eq([f1.outcome, P(id).status, P(id).attempts], ["retry", "pending", 1], "cr27: a transport failure → retry later (back to pending)");
        eq((db.prepare(`SELECT status FROM crm_outbox WHERE id = ?`).get(P(id).outbox_id) as any).status, "failed", "cr28: during the back-off the outbox row is «failed», never «pending» (the routine's outbox reader must not pick it up)");
        ok(!nr.computeNeedsReply({}).outbound_failed.some((o) => o.outbox_id === P(id).outbox_id), "crx9: during the back-off the failed outbox row is NOT listed as «ikke kom fram» (the proposal is still alive)");
        eq((await rp.processProposal(id, deps())).reason, "retry_not_due", "cr29: not retried before the back-off");
        const later = (min: number) => new Date(Date.now() + min * 60_000);
        await rp.processProposal(id, deps({ now: later(3) }));
        const f3 = await rp.processProposal(id, deps({ now: later(10) }));
        eq([f3.outcome, P(id).status, P(id).block_reason, P(id).attempts], ["failed", "failed", "sending_feilet", 3], "cr30: failed after 3 attempts");
        eq([
          (db.prepare(`SELECT COUNT(*) n FROM crm_outbox WHERE thread_id = ?`).get(t.id) as any).n,
          (db.prepare(`SELECT COUNT(*) n FROM crm_messages WHERE thread_id = ? AND direction = 'out'`).get(t.id) as any).n,
          (db.prepare(`SELECT status FROM crm_outbox WHERE id = ?`).get(P(id).outbox_id) as any).status,
        ], [1, 1, "failed"], "cr31: one outbox row and one message across all attempts, both failed at the end");
        ok(nr.computeNeedsReply({}).outbound_failed.some((o) => o.proposal_id === id), "crx10: once the proposal itself has failed it is listed as «ikke kom fram»");
        sendResult = { success: true, messageId: "<smtp-2@rfb>" };
      }
      {
        const t = mkThread();
        const c = create(t.id);
        const id = c.ok ? c.proposal.id : "";
        db.prepare(`UPDATE cs_reply_proposals SET status = 'sending', lease_until = ? WHERE id = ?`).run(new Date(Date.now() - 60_000).toISOString(), id);
        sends.length = 0;
        const run = await rp.runCsAutosend(deps());
        eq([P(id).status, P(id).block_reason, sends.filter((s) => s.to === t.email).length], ["failed", "ukjent_utfall", 0], "cr32: an expired lease → failed «ukjent utfall», never re-sent");
        eq(run.recovered_leases, [id], "cr32b: …reported by the worker run");
        const ap = await rp.approveProposal(id, {}, deps());
        eq([ap.ok, (ap as any).status], [false, 409], "cr32c: an unknown-outcome row cannot be re-sent from the queue");
      }
      {
        const t = mkThread();
        const c = create(t.id);
        const id = c.ok ? c.proposal.id : "";
        sends.length = 0;
        let release: () => void = () => {};
        const hold = new Promise<void>((r) => { release = r; });
        const slow = async (o: any) => { sends.push(o); await hold; return { success: true, messageId: "<smtp-c@rfb>" }; };
        const a = rp.processProposal(id, { env: ON, sendRaw: slow, liveTransport: true });
        const b = rp.processProposal(id, { env: ON, sendRaw: slow, liveTransport: true });
        release();
        const [ra, rb] = await Promise.all([a, b]);
        eq([sends.length, [ra.outcome, rb.outcome].sort()], [1, ["sent", "skipped"]], "cr33: two concurrent senders → exactly one e-mail");
      }

      // ── approval queue ───────────────────────────────────────────────
      {
        const t = mkThread();
        const c = create(t.id, { kind: "annet", bodyText: "Et spesielt svar." });
        const id = c.ok ? c.proposal.id : "";
        await rp.processProposal(id, deps());
        eq(P(id).status, "approval_needed", "cr34: in the approval queue");
        ok(rp.listProposals({ status: "approval_needed" }).some((x) => x.id === id), "cr35: listed in the queue with age");
        const e = rp.editProposal(id, { bodyText: "Et redigert svar." }, "daniel");
        eq([e.ok, P(id).status, P(id).body_text], [true, "approval_needed", "Et redigert svar."], "cr36: Endre keeps it in the queue");
        sends.length = 0;
        const ap = await rp.approveProposal(id, { edits: { subject: "Re: Endelig" } }, deps());
        eq([ap.ok && ap.result.outcome, P(id).status, P(id).sent_mode, sends[0]?.subject, sends[0]?.textContent], ["sent", "sent", "approved", "Re: Endelig", "Et redigert svar."], "cr37: Send from the queue sends the edited reply");
        eq((db.prepare(`SELECT created_by FROM crm_outbox WHERE id = ?`).get(P(id).outbox_id) as any).created_by, "daniel", "cr38: …recorded as Daniel's");
        const ap2 = await rp.approveProposal(id, {}, deps());
        eq((ap2 as any).status, 409, "cr39: a sent proposal cannot be sent again");
      }
      {
        const t = mkThread();
        const c = create(t.id, { kind: "annet", bodyText: "Noe." });
        const id = c.ok ? c.proposal.id : "";
        const rj = rp.rejectProposal(id, "feil tone", "daniel");
        eq([rj.ok, P(id).status, P(id).decision_note], [true, "rejected", "feil tone"], "cr40: Avvis records the reason");
        ok(nr.computeNeedsReply({}).threads.some((x) => x.thread_id === t.id), "cr40b: a rejected proposal leaves the thread in «trenger svar»");
      }
      {
        const t = mkThread();
        const t2b = mkThread();
        create(t.id);
        create(t2b.id);
        const run = await rp.runCsAutosend(deps());
        const sentNow = run.processed.filter((r) => r.outcome === "sent").length;
        ok(sentNow >= 2 && !!run.run_id && !!db.prepare("SELECT 1 FROM runs WHERE run_id = ? AND claims LIKE '%cs_autosend%'").get(run.run_id), "cr41: the worker sends due proposals and writes a run-ledger row");
        // dev-request 2026-11-29-verifier-krav-uten-probe-merkes-metrikk slice 2: cs_autosend has no platform-verifier §4 probe → metric.
        eq(JSON.parse((db.prepare("SELECT claims FROM runs WHERE run_id = ?").get(run.run_id) as any).claims).map((c: any) => [c.meta?.kind, c.meta?.metric]), [["cs_autosend", true]], "cr41b: cs_autosend claim carries meta.metric === true");
        const idle = await rp.runCsAutosend(deps());
        eq([idle.run_id, idle.processed.length], [null, 0], "cr41b: an idle minute writes no ledger row");
        const t3 = mkThread();
        const c3 = create(t3.id);
        eq([rp.parkPendingWhenAutosendOff(OFF) >= 1, c3.ok && P(c3.proposal.id).status], [true, "approval_needed"], "cr41c: autosend switched off → pending proposals move to the queue");
      }

      // ── review fixes (S2 review B1–B6, N1) ──────────────────────────
      {
        // B1: Daniel presses Send with autosend off and the transport fails → back in the queue, never a stuck «approved».
        const t = mkThread();
        const c = create(t.id, { kind: "annet", bodyText: "Svar som feiler første gang." }, OFF);
        const id = c.ok ? c.proposal.id : "";
        sendResult = { success: false, error: "421 busy" };
        const a1 = await rp.approveProposal(id, {}, { env: OFF, sendRaw, liveTransport: true });
        eq([a1.ok && a1.result.outcome, P(id).status, P(id).block_reason], ["approval_needed", "approval_needed", "sending_feilet"], "crx1: a failed send from the queue goes back to the queue with the reason");
        sendResult = { success: true, messageId: "<smtp-x1@rfb>" };
        // B6: edit after the failure → the CRM shows the text actually sent
        const a2 = await rp.approveProposal(id, { edits: { bodyText: "Ny tekst fra Daniel." } }, { env: OFF, sendRaw, liveTransport: true });
        const m = db.prepare(`SELECT body_text, delivery_status FROM crm_messages WHERE id = ?`).get(P(id).crm_message_id) as any;
        const o = db.prepare(`SELECT body_text, status FROM crm_outbox WHERE id = ?`).get(P(id).outbox_id) as any;
        eq([a2.ok && a2.result.outcome, m.body_text, m.delivery_status, o.body_text, o.status], ["sent", "Ny tekst fra Daniel.", "sent", "Ny tekst fra Daniel.", "completed"], "crx2: after an edit, the reused message and outbox rows carry the text that was sent");
      }
      {
        // B2: a newer customer message stops Send too — unless Daniel explicitly acknowledges it.
        const t = mkThread();
        const c = create(t.id, { kind: "annet", bodyText: "Svar på det første spørsmålet." }, OFF);
        const id = c.ok ? c.proposal.id : "";
        addInbound(t.id, t.email, 2000);
        const b1 = await rp.approveProposal(id, {}, { env: OFF, sendRaw, liveTransport: true });
        eq([b1.ok && b1.result.reason, P(id).status], ["ny_melding_etter_forslag", "approval_needed"], "crx3: Send from the queue is stopped by a newer customer message");
        const b2 = await rp.approveProposal(id, { acknowledgeNewerInbound: true }, { env: OFF, sendRaw, liveTransport: true });
        eq(b2.ok && b2.result.outcome, "sent", "crx4: …and sent when Daniel says he has read it");
      }
      {
        // B3: our own address is never the recipient; a CC person is not the contact on the automatic path.
        const t = mkThread();
        crm.crmService.ingestThread({ threadId: t.id, messages: [{ messageId: `${t.id}-copy`, direction: "in", fromEmail: "kontakt@rettfrabonden.com", bodyText: "Videresendt kopi", sentAt: new Date(Date.now() + 1000).toISOString() }] }, t.email, "rfb");
        const c = create(t.id);
        eq(c.ok && c.proposal.to_email, t.email, "crx5: a newer message from our own address is skipped — the customer stays the recipient");
        // A thread that holds only a kept Gmail copy of a forward (the server did not file the original).
        crm.crmService.ingestThread({ threadId: "rp-copy-only", subject: "[Innkommende] Egg til helgen? (fra Ola Nord <ola@gard.no>)", category: "innkommende",
          messages: [{ messageId: "rp-copy-only-1", direction: "in", fromEmail: "kontakt@rettfrabonden.com", subject: "[Innkommende] Egg til helgen? (fra Ola Nord <ola@gard.no>)", bodyText: "Videresendt\nInbound-ID: inb-copyonly-0001\n\nHar dere egg?", sentAt: ago(1) }] }, "ola@gard.no", "rfb");
        eq(rp.latestHumanInbound("rp-copy-only")?.from_email, "ola@gard.no", "crx11: a kept forward copy stands for the sender it names in «(fra … <addr>)»");
        crm.crmService.ingestThread({ threadId: "rp-copy-bounce", subject: "[Innkommende] Undeliverable (fra Mail Delivery System (Gmail) <mailer-daemon@googlemail.com>)", category: "innkommende",
          messages: [{ messageId: "rp-copy-bounce-1", direction: "in", fromEmail: "kontakt@rettfrabonden.com", subject: "[Innkommende] Melding (fra Mail Delivery System (Gmail) <mailer-daemon@googlemail.com>)", bodyText: "Videresendt\nInbound-ID: inb-copybounce-01\n\nAddress not found", sentAt: ago(1) }] }, "ola@gard.no", "rfb");
        eq(rp.latestHumanInbound("rp-copy-bounce"), null, "crx12: …but never a bounce copy (sender name with parentheses parsed whole), so no reply goes to a mailer-daemon");
        db.prepare(`INSERT INTO inbound_email_log (id, email_id, from_email, subject, crm_status, automated_kind, received_at) VALUES ('inb-copyauto-0001', 'copyauto-1', 'ola@gard.no', 'Om helgen', 'disabled', 'auto_reply', ?)`).run(ago(1));
        crm.crmService.ingestThread({ threadId: "rp-copy-auto", subject: "[Innkommende] Om helgen (fra Ola Nord <ola@gard.no>)", category: "innkommende",
          messages: [{ messageId: "rp-copy-auto-1", direction: "in", fromEmail: "kontakt@rettfrabonden.com", subject: "[Innkommende] Om helgen (fra Ola Nord <ola@gard.no>)", bodyText: "Videresendt\nInbound-ID: inb-copyauto-0001\n\nJeg er borte til mandag", sentAt: ago(1) }] }, "ola@gard.no", "rfb");
        eq(rp.latestHumanInbound("rp-copy-auto"), null, "crx13: a kept copy whose inbound log says auto_reply is no person, even with a neutral subject");
        eq(rp.replySubject("[Innkommende] Spørsmål om egg (fra Kari (Gård) <kari@gard.no>)"), "Re: Spørsmål om egg", "crx14: the reply subject drops a «(fra …)» with parentheses in the sender name");
        const t2 = mkThread();
        crm.crmService.ingestThread({ threadId: t2.id, messages: [{ messageId: `${t2.id}-cc`, direction: "in", fromEmail: "kollega@annen.no", bodyText: "Jeg svarer for Kari", sentAt: new Date(Date.now() + 1000).toISOString() }] }, t2.email, "rfb");
        const c2 = create(t2.id);
        eq(c2.ok && (await rp.processProposal(c2.proposal.id, deps())).reason, "mottaker_ikke_kontakt", "crx6: a reply to someone other than the thread's contact waits for Daniel");
      }
      {
        // B4: a change request from another thread can neither be linked nor release a reply.
        const tA = mkThread();
        const tB = mkThread();
        const ts2 = new Date().toISOString();
        db.prepare(
          `INSERT INTO cs_change_requests (id, vertical, target_id, thread_id, requester_email, kind, authority, status, created_by, created_at, updated_at)
           VALUES ('chg-a', 'rfb', 'ag-a', ?, ?, 'profile_update', 'registered_email', 'verified', 'claude', ?, ?)`,
        ).run(tA.id, tA.email, ts2, ts2);
        const c = create(tB.id, { kind: "rettelse_bekreftet", changeRequestIds: ["chg-a"], bodyText: "Vi har nå oppdatert åpningstidene dine." });
        eq([(c as any).status, (c as any).error], [409, "change_request_other_thread"], "crx7: linking another thread's change request is refused");
      }
      {
        // N1: a lease that ran out during a slow send, then a late failure → the row is not put back in line.
        const t = mkThread();
        const c = create(t.id, { bodyText: "Treg sending." });
        const id = c.ok ? c.proposal.id : "";
        const slowFail = async () => {
          db.prepare(`UPDATE cs_reply_proposals SET status = 'failed', block_reason = 'ukjent_utfall' WHERE id = ?`).run(id);
          return { success: false, error: "timeout" };
        };
        const r = await rp.processProposal(id, { env: ON, sendRaw: slowFail, liveTransport: true });
        eq([r.reason, P(id).status], ["lease_lost", "failed"], "crx8: a late transport failure after the lease was lost does not re-queue the proposal");
      }

      // ── kjoper_svar: own flag, link check, buyer mark ───────────────
      {
        const { slugify } = require("../utils/slug") as typeof import("../utils/slug");
        const KON = { CS_AUTOSEND_ENABLED: "1", CS_KJOPER_SVAR_AUTOSEND_ENABLED: "1" } as unknown as NodeJS.ProcessEnv;
        const insAgent = db.prepare(
          `INSERT INTO agents (id, name, description, provider, contact_email, url, role, api_key, is_active, catalog_hidden, vertical_id, origin, is_vetted)
           VALUES (?, ?, 'Gård med egg og poteter.', 'test', ?, 'https://x.example.no', 'producer', ?, ?, ?, ?, 'discovery', ?)`,
        );
        const seed = (id: string, name: string, o: { active?: number; hidden?: number; vertical?: string; vetted?: number } = {}) => {
          insAgent.run(id, name, `${id}@x.example.no`, `key-${id}`, o.active ?? 1, o.hidden ?? 0, o.vertical ?? "rfb", o.vetted ?? 1);
          return `https://rettfrabonden.com/produsent/${slugify(name)}`;
        };
        const urlOk = seed("ks-ok", "Kjopetest Aktiv Gard");
        const urlHidden = seed("ks-hidden", "Kjopetest Skjult Gard", { hidden: 1 });
        const urlInactive = seed("ks-inactive", "Kjopetest Inaktiv Gard", { active: 0 });
        const urlUnvetted = seed("ks-unvetted", "Kjopetest Uvurdert Gard", { vetted: 0 });
        const urlDental = seed("ks-dental", "Kjopetest Tannklinikk", { vertical: "dental" });
        const urlPaused = seed("ks-paused", "Kjopetest Pause Gard");
        const urlDeleted = seed("ks-deleted", "Kjopetest Slettet Gard");
        db.prepare("DELETE FROM agents WHERE id = 'ks-deleted'").run();
        const urlUnknown = "https://rettfrabonden.com/produsent/finnes-ikke-gard";
        // «Good answer» gate: ks-ok sells «Gårdsegg»; the routine's declaration goes in evidence.
        db.prepare(`INSERT INTO products (id, agent_id, name, name_norm) VALUES ('ks-prod-1', 'ks-ok', 'Gårdsegg', 'gårdsegg')`).run();
        const DECL = { kjoper_svar: { tema: "vare", alle_deler_besvart: true } };
        let kn = 0;
        const buyer = (body: string, env: NodeJS.ProcessEnv = KON, extra: Partial<Parameters<typeof rp.createReplyProposal>[0]> = {}) => {
          const t = mkThread();
          const c = rp.createReplyProposal({ threadId: t.id, kind: "kjoper_svar", bodyText: `${body}\n\nVennlig hilsen (${++kn})`, createdBy: "claude", ...extra }, { env });
          return { t, c, id: c.ok ? c.proposal.id : "" };
        };
        const caseType = (threadId: string) => (db.prepare("SELECT case_type FROM crm_threads WHERE id = ?").get(threadId) as any)?.case_type ?? null;

        // AK1: flag on + a valid link → sent in the same thread
        {
          const { t, c, id } = buyer(`Hei! Du kan kjøpe gårdsegg hos ${urlOk} — se også https://rettfrabonden.com/ for flere.`, KON, { evidence: DECL });
          eq(c.ok && c.proposal.status, "pending", "ks1: flag on → the buyer answer waits for the worker (pending)");
          sends.length = 0;
          const r = await rp.processProposal(id, deps({ env: KON }));
          eq([r.outcome, P(id).status, P(id).sent_mode, sends.length, sends[0]?.to, sends[0]?.inReplyToMessageId], ["sent", "sent", "auto", 1, t.email, P(id).in_reply_to], "ks2: flag on + link to an active public profile → sent automatically, in the same thread (In-Reply-To)");
          eq(caseType(t.id), "kjoper", "ks3: the thread is marked as a buyer case (crm_threads.case_type = 'kjoper')");
        }
        // AK2: a linked profile without the named product → queue with the new reason
        {
          const { id } = buyer(`Du kan kjøpe poteter hos ${urlOk}.`, KON, { evidence: DECL });
          sends.length = 0;
          const r = await rp.processProposal(id, deps({ env: KON }));
          eq([r.outcome, r.reason, P(id).status, sends.length], ["approval_needed", "kjoper_svar_ikke_godt_svar", "approval_needed", 0], "ks-ak2: the linked profile has no product the reply names → not sent, stays in the queue");
          ok(String(P(id).block_detail).includes(urlOk), "ks-ak2b: …and the Norwegian reason names the profile");
          const { id: id2 } = buyer(`Du kan kjøpe GÅRDSEGG hos ${urlOk}.`, KON, { evidence: DECL });
          eq((await rp.processProposal(id2, deps({ env: KON }))).outcome, "sent", "ks-ak2c: the product name matches case-insensitively");
          const { id: id3 } = buyer(`Se gårdsegg her: ${urlOk}`, KON, { evidence: { kjoper_svar: { tema: "vare", alle_deler_besvart: true } } });
          db.prepare("DELETE FROM products WHERE id = 'ks-prod-1'").run();
          eq((await rp.processProposal(id3, deps({ env: KON }))).reason, "kjoper_svar_ikke_godt_svar", "ks-ak2d: a profile with no products at all → stopped");
          db.prepare(`INSERT INTO products (id, agent_id, name, name_norm) VALUES ('ks-prod-1', 'ks-ok', 'Gårdsegg', 'gårdsegg')`).run();
          const { id: id4 } = buyer(`Hvordan siden virker: velg en gård på https://rettfrabonden.com/ og ta kontakt.`, KON, { evidence: { kjoper_svar: { tema: "vare", alle_deler_besvart: true } } });
          eq((await rp.processProposal(id4, deps({ env: KON }))).reason, "kjoper_svar_ikke_godt_svar", "ks-ak2e: theme «vare» with no profile link → stopped");
          const { id: id5 } = buyer(`Slik virker siden: velg en gård på https://rettfrabonden.com/ og ta kontakt.`, KON, { evidence: { kjoper_svar: { tema: "side", alle_deler_besvart: true } } });
          eq((await rp.processProposal(id5, deps({ env: KON }))).outcome, "sent", "ks-ak2f: theme «side» with only the front page skips the product check → sent");
        }
        // B1: a product name only in the URL slug or inside another word is not «named»
        {
          db.prepare(`INSERT INTO products (id, agent_id, name, name_norm) VALUES ('ks-prod-aktiv', 'ks-ok', 'Aktiv', 'aktiv'), ('ks-prod-ost', 'ks-ok', 'Ost', 'ost')`).run();
          const { id: p1 } = buyer(`Du kan kjøpe hjortepølse hos ${urlOk}`, KON, { evidence: DECL });
          sends.length = 0;
          const r1 = await rp.processProposal(p1, deps({ env: KON }));
          eq([r1.reason, P(p1).status, sends.length], ["kjoper_svar_ikke_godt_svar", "approval_needed", 0], "ks-p1: the product «Aktiv» only in the profile URL slug → not sent");
          const { id: p2 } = buyer(`Send oss gjerne en post om hjortepølse: ${urlOk}`, KON, { evidence: DECL });
          const r2 = await rp.processProposal(p2, deps({ env: KON }));
          eq([r2.reason, P(p2).status, sends.length], ["kjoper_svar_ikke_godt_svar", "approval_needed", 0], "ks-p2: the product «Ost» inside «post» → not sent");
          const { id: p3 } = buyer(`<p>Vi har <b>ost</b> hos <a href="${urlOk}">${urlOk}</a></p>`, KON, { evidence: DECL, bodyHtml: `<p>Vi har <b>ost</b> hos <a href="${urlOk}">${urlOk}</a></p>` });
          db.prepare("UPDATE cs_reply_proposals SET body_text = ? WHERE id = ?").run(`Vi har ost hos ${urlOk}`, p3);
          eq((await rp.processProposal(p3, deps({ env: KON }))).outcome, "sent", "ks-p3: a whole-word product name outside the link still passes");
          const { id: p5 } = buyer(`x`, KON, { evidence: DECL, bodyHtml: `<p>Vi har G&aring;rdsegg: <a href="${urlOk}">her</a></p>` });
          eq((await rp.processProposal(p5, deps({ env: KON }))).outcome, "sent", "ks-n5: HTML entities (&aring;) in body_html are decoded before matching");
          db.prepare("DELETE FROM products WHERE id IN ('ks-prod-aktiv', 'ks-prod-ost')").run();
        }
        // AK3: no / invalid declaration → never sent
        {
          const bodies = `Du kan kjøpe gårdsegg hos ${urlOk}.`;
          const cases: Array<[string, unknown]> = [
            ["none", undefined],
            ["no kjoper_svar key", { annet: 1 }],
            ["flag false", { kjoper_svar: { tema: "vare", alle_deler_besvart: false } }],
            ["flag as string", { kjoper_svar: { tema: "vare", alle_deler_besvart: "true" } }],
            ["unknown theme", { kjoper_svar: { tema: "klage", alle_deler_besvart: true } }],
            ["no theme", { kjoper_svar: { alle_deler_besvart: true } }],
            ["a string", "ok"],
          ];
          for (const [label, ev] of cases) {
            const { id } = buyer(bodies, KON, ev === undefined ? {} : { evidence: ev });
            sends.length = 0;
            const r = await rp.processProposal(id, deps({ env: KON }));
            eq([r.reason, P(id).status, sends.length], ["kjoper_svar_ikke_godt_svar", "approval_needed", 0], `ks-ak3: declaration ${label} → not sent`);
          }
          const { id: idBad } = buyer(bodies, KON, { evidence: DECL });
          db.prepare("UPDATE cs_reply_proposals SET evidence = '{not json' WHERE id = ?").run(idBad);
          eq((await rp.processProposal(idBad, deps({ env: KON }))).reason, "kjoper_svar_ikke_godt_svar", "ks-ak3b: unparseable evidence → not sent");
          const { id: idDbl } = buyer(bodies, KON, {});
          db.prepare("UPDATE cs_reply_proposals SET evidence = ? WHERE id = ?").run(JSON.stringify(JSON.stringify(DECL)), idDbl);
          eq((await rp.processProposal(idDbl, deps({ env: KON }))).outcome, "sent", "ks-n1: a double-encoded declaration (JSON string of an object) is accepted");
          const { id: idGarb } = buyer(bodies, KON, {});
          db.prepare("UPDATE cs_reply_proposals SET evidence = ? WHERE id = ?").run(JSON.stringify("not json at all"), idGarb);
          eq((await rp.processProposal(idGarb, deps({ env: KON }))).reason, "kjoper_svar_ikke_godt_svar", "ks-n1b: a JSON string that is not an object stays closed");
          // Daniel pressing Send is not held by the good-answer gate.
          const { id: idD } = buyer(bodies, KON, {});
          const ap = await rp.approveProposal(idD, {}, { env: KON, sendRaw, liveTransport: true });
          eq(ap.ok && ap.result.outcome, "sent", "ks-ak3c: Daniel's Send from the queue ignores the good-answer gate");
        }
        // AK4: annet is never sent automatically, even when CS_AUTOSEND_KINDS lists it
        {
          ok(!rp.autosendKinds({ CS_AUTOSEND_KINDS: "annet,takk" } as unknown as NodeJS.ProcessEnv).includes("annet"), "ks-ak4: annet is not an auto-send kind even when listed");
          const t = mkThread();
          const c = rp.createReplyProposal({ threadId: t.id, kind: "annet", bodyText: "Vi ser på saken din.", evidence: DECL, createdBy: "claude" }, { env: ON });
          const id = c.ok ? c.proposal.id : "";
          sends.length = 0;
          const r = await rp.processProposal(id, deps({ env: { ...ON, CS_KJOPER_SVAR_AUTOSEND_ENABLED: "1", CS_AUTOSEND_KINDS: "annet,kjoper_svar" } as unknown as NodeJS.ProcessEnv }));
          eq([r.outcome, r.reason, P(id).status, sends.length], ["approval_needed", "kind_krever_godkjenning", "approval_needed", 0], "ks-ak4b: an «annet» proposal is never sent automatically");
        }
        // AK1: flag off → approval queue with the flag reason (also when the kinds env lists it)
        {
          const { t, c } = buyer(`Du kan kjøpe egg hos ${urlOk}.`, ON);
          eq(c.ok && [c.proposal.status, c.proposal.block_reason], ["approval_needed", "kjoper_svar_autosending_av"], "ks4: own flag off → straight to the approval queue");
          ok(c.ok && String(c.proposal.block_detail).includes("CS_KJOPER_SVAR_AUTOSEND_ENABLED er av"), "ks4b: …with a Norwegian reason naming the flag");
          eq(caseType(t.id), "kjoper", "ks4c: …and the thread is still marked as a buyer case");
          const p2 = buyer(`Prøv ${urlOk}.`);
          const r = await rp.processProposal(p2.id, deps({ env: { ...ON, CS_AUTOSEND_KINDS: "kjoper_svar,takk" } }));
          eq([r.outcome, r.reason, P(p2.id).status], ["approval_needed", "kjoper_svar_autosending_av", "approval_needed"], "ks5: flag off at send time → not sent, even with kjoper_svar in CS_AUTOSEND_KINDS");
        }
        {
          const { c } = buyer(`Du kan kjøpe egg hos ${urlOk}.`, { CS_KJOPER_SVAR_AUTOSEND_ENABLED: "1" } as unknown as NodeJS.ProcessEnv);
          eq(c.ok && [c.proposal.status, c.proposal.block_reason], ["approval_needed", "autosending_av"], "ks6: own flag on but CS_AUTOSEND_ENABLED off → approval queue (both flags needed)");
        }
        // AK2: invalid links → approval queue, the URL named
        const linkCase = async (label: string, body: string, url: string, html: string | null = null) => {
          const { id } = buyer(body, KON, html ? { bodyHtml: html } : {});
          sends.length = 0;
          const r = await rp.processProposal(id, deps({ env: KON }));
          ok(r.outcome === "approval_needed" && r.reason === "lenke_ugyldig" && String(P(id).block_detail).includes(url) && P(id).status === "approval_needed" && sends.length === 0,
            `${label} (got ${r.outcome}/${r.reason}: ${P(id).block_detail})`);
        };
        await linkCase("ks7: link to a hidden profile → lenke_ugyldig, URL named", `Se ${urlHidden}`, urlHidden);
        await linkCase("ks8: link to an inactive profile → lenke_ugyldig", `Se ${urlInactive}`, urlInactive);
        await linkCase("ks8b: link to a deleted profile → lenke_ugyldig", `Se ${urlDeleted}`, urlDeleted);
        await linkCase("ks9: link to an unknown slug → lenke_ugyldig", `Se ${urlUnknown}`, urlUnknown);
        await linkCase("ks10: link to another domain → lenke_ugyldig", `Se ${urlOk} og https://gardsbutikk.example.no/egg`, "https://gardsbutikk.example.no/egg");
        await linkCase("ks10b: a bare www address → lenke_ugyldig", "Se www.gardsbutikk.no for åpningstider.", "www.gardsbutikk.no");
        await linkCase("ks10c: another domain only in an HTML href → lenke_ugyldig", `Se ${urlOk}`, "https://annen.example.com/x", `<p>Se <a href="https://annen.example.com/x">${urlOk}</a></p>`);
        await linkCase("ks10d: a non-profile page on our domain → lenke_ugyldig", "Søk selv på https://rettfrabonden.com/sok?q=egg", "https://rettfrabonden.com/sok?q=egg");
        await linkCase("ks10e: a not-yet-vetted profile → lenke_ugyldig", `Se ${urlUnvetted}`, urlUnvetted);
        await linkCase("ks10f: a non-RFB row in agents → lenke_ugyldig", `Se ${urlDental}`, urlDental);
        {
          const prevPause = process.env.OWNER_PAUSE_ENABLED;
          process.env.OWNER_PAUSE_ENABLED = "1";
          try {
            db.prepare("INSERT INTO owner_profile_pause (agent_id, paused_at, pause_until) VALUES ('ks-paused', datetime('now'), NULL)").run();
            await linkCase("ks10g: a profile the owner has paused → lenke_ugyldig", `Se ${urlPaused}`, urlPaused);
          } finally {
            if (prevPause === undefined) delete process.env.OWNER_PAUSE_ENABLED;
            else process.env.OWNER_PAUSE_ENABLED = prevPause;
          }
        }
        // Review B1: a user name in the address (the host is the part after @).
        await linkCase("ks15: «https://rettfrabonden.com@evil.no/…» is held (user name, host evil.no)", "Se https://rettfrabonden.com@evil.no/produsent/x", "https://rettfrabonden.com@evil.no/produsent/x");
        await linkCase("ks15b: «http://kontakt@evil.no/kjop» is held", "Se http://kontakt@evil.no/kjop", "http://kontakt@evil.no/kjop");
        await linkCase("ks15c: a user-name URL in the HTML's visible text is held", `Se ${urlOk}`, "https://ola@evil.no", `<p>Se ${urlOk}</p><p>https://ola@evil.no</p>`);
        ok(rp.checkBuyerReplyLinks("Se https://ola@evil.no", null)[0]?.why === "brukernavn i adressen", "ks15d: …with the reason «brukernavn i adressen»");
        // Review N1: bare domains in any case, any alphabetic TLD.
        await linkCase("ks16: «Evil.No» (mixed case) is held", `Se ${urlOk} eller Evil.No`, "Evil.No");
        await linkCase("ks16b: «GARDSBUTIKK.NO» is held", "Se GARDSBUTIKK.NO for mer.", "GARDSBUTIKK.NO");
        await linkCase("ks16c: «evil.xyz/kjop» is held", "Bestill på evil.xyz/kjop.", "evil.xyz/kjop");
        eq(rp.extractLinks("Se evil.ru og evil.ai.", null), ["evil.ru", "evil.ai"], "ks16d: «evil.ru» and «evil.ai» count as links");
        eq(
          rp.checkBuyerReplyLinks(`Åpent kl. 10.30, f.eks. egg, bl.a. 50 kr pr.stk. Skriv til post@rettfrabonden.com. Hilsen RETTFRABONDEN.COM og ${urlOk}.`, null),
          [],
          "ks16e: «kl. 10.30», «f.eks.», «bl.a.», «pr.stk», a signature e-mail, the root in capitals and a valid profile are no problem",
        );
        // Review N2: other schemes in text, URL attributes in HTML.
        await linkCase("ks17: an «ftp://» address in the text is held", "Prislisten: ftp://files.example.no/priser.pdf", "ftp://files.example.no/priser.pdf");
        await linkCase("ks17b: an <img src> to another domain is held", `Se ${urlOk}`, "https://img.example.com/a.png", `<p>Se ${urlOk}</p><img src="https://img.example.com/a.png">`);
        await linkCase("ks17c: an srcset entry to another domain is held", `Se ${urlOk}`, "https://b.example.com/2.png", `<p>Se ${urlOk}</p><img srcset="${urlOk} 1x, https://b.example.com/2.png 2x">`);
        await linkCase("ks17d: a background attribute to another domain is held", `Se ${urlOk}`, "https://bg.example.com/b.jpg", `<table><tr><td background="https://bg.example.com/b.jpg">Se ${urlOk}</td></tr></table>`);
        eq(rp.checkBuyerReplyLinks("Hilsen Rett fra Bonden — rettfrabonden.com. Skriv til kontakt@rettfrabonden.com eller ola.nord@gard.no.", null), [], "ks11: the site root mentioned in a signature and e-mail addresses are no problem");
        // Daniel pressing Send is his own decision: the buyer gates are automatic-path only.
        {
          const { id } = buyer(`Se https://gardsbutikk.example.no/egg`, ON);
          sends.length = 0;
          const ap = await rp.approveProposal(id, {}, deps({ env: ON }));
          eq([ap.ok && ap.result.outcome, sends.length], ["sent", 1], "ks12: Daniel's Send from the queue is not stopped by the buyer flag or link check");
        }
        // Other kinds: unchanged by the new flag and link check.
        {
          const t = mkThread();
          const c = rp.createReplyProposal({ threadId: t.id, kind: "faq", bodyText: "Se https://gardsbutikk.example.no/faq for svar.", createdBy: "claude" }, { env: ON });
          const r = c.ok ? await rp.processProposal(c.proposal.id, deps({ env: ON })) : null;
          eq([c.ok && c.proposal.status, r?.outcome, caseType(t.id)], ["pending", "sent", null], "ks13: «faq» with the buyer flag off and a foreign link is sent as before, thread not marked");
        }
        {
          const t = mkThread();
          const c = rp.createReplyProposal({ threadId: t.id, kind: "annet", bodyText: "Et spørsmål om kjøp.", createdBy: "claude" }, { env: OFF });
          if (c.ok) rp.editProposal(c.proposal.id, { kind: "kjoper_svar" }, "daniel");
          eq(caseType(t.id), "kjoper", "ks14: changing a proposal's kind to kjoper_svar marks the thread as a buyer case");
        }
      }

      // ── routes ───────────────────────────────────────────────────────
      const crmRoutes = require("../routes/crm") as any;
      const crmRouter = crmRoutes.default ?? crmRoutes;
      const call = async (method: string, url: string, body?: any, headers: Record<string, string> = {}): Promise<{ status: number; body: any }> => {
        const [path, qs] = url.split("?");
        const query: Record<string, string> = {};
        for (const kv of (qs ?? "").split("&").filter(Boolean)) {
          const [k, v] = kv.split("=");
          query[k] = decodeURIComponent(v ?? "");
        }
        const req: any = {
          method, url, originalUrl: url, path, query, body: body ?? {},
          headers: { "x-admin-key": process.env.ADMIN_KEY || "test-admin-key", host: "rettfrabonden.com", ...headers },
          get(n: string) { return this.headers[n.toLowerCase()]; },
        };
        let settle: () => void;
        const done = new Promise<void>((r) => { settle = r; });
        const res: any = {
          statusCode: 200, _body: undefined,
          status(c: number) { this.statusCode = c; return this; },
          json(b: any) { this._body = b; settle(); return this; },
          send(b: any) { this._body = b; settle(); return this; },
        };
        crmRouter.handle(req, res, () => settle());
        await done;
        return { status: res.statusCode, body: res._body };
      };
      const prevAutosend = process.env.CS_AUTOSEND_ENABLED;
      delete process.env.CS_AUTOSEND_ENABLED; // the routes read process.env: autosend off → straight to the queue
      try {
        const t = mkThread();
        const c = await call("POST", `/threads/${t.id}/reply-proposals`, { kind: "annet", bodyText: "Hei! Her er svaret ditt." });
        eq([c.status, c.body?.proposal?.status, c.body?.proposal?.to_email], [201, "approval_needed", t.email], "cr42: POST /threads/:id/reply-proposals → 201, recipient from the thread");
        eq((await call("POST", `/threads/${t.id}/reply-proposals`, { kind: "ukjent", bodyText: "x" })).status, 400, "cr43: unknown kind → 400");
        eq((await call("POST", `/threads/${t.id}/reply-proposals`, { kind: "takk", bodyText: "x", toEmail: "annen@x.no" })).body?.proposal?.to_email, t.email, "cr44: a caller-supplied recipient is ignored");
        const nrr = await call("GET", "/needs-reply?limit=5");
        ok(nrr.status === 200 && typeof nrr.body?.server_mode?.autosend === "boolean" && nrr.body.server_mode.autosend === false && typeof nrr.body.server_mode.change_requests === "boolean", "cr44b: needs-reply reports server_mode (which parts the server does), for the CS routine");
        const q = await call("GET", "/reply-proposals?status=approval_needed");
        ok(q.status === 200 && q.body.items.some((x: any) => x.thread_id === t.id && typeof x.age_hours === "number"), "cr45: GET /reply-proposals lists the queue");
        eq((await call("GET", "/reply-proposals?status=bogus")).status, 400, "cr45b: invalid status filter → 400");
        const pid = q.body.items.find((x: any) => x.thread_id === t.id).id;
        const ed = await call("POST", `/reply-proposals/${pid}/edit`, { bodyText: "Hei! Her er et bedre svar." });
        eq([ed.status, ed.body?.proposal?.body_text], [200, "Hei! Her er et bedre svar."], "cr46: POST edit");
        const ap = await call("POST", `/reply-proposals/${pid}/approve`, {}, { "x-admin-client": "admin-crm" });
        // The route uses the real transport (dry-run under test) → the live-transport gate stops it, visibly.
        eq([ap.status, ap.body?.sent, ap.body?.result?.reason], [409, false, "transport_ikke_live"], "cr47: approve with a dry-run transport → 409, not sent, reason given");
        ok(!!db.prepare(`SELECT 1 FROM crm_actions WHERE type = 'proposal_approved' AND payload LIKE '%admin-crm%'`).get(), "cr47b: the approval records where it came from");
        const rj = await call("POST", `/reply-proposals/${pid}/reject`, { reason: "Svarer selv på telefon" });
        eq([rj.status, rj.body?.proposal?.status], [200, "rejected"], "cr48: POST reject");
        eq((await call("POST", `/reply-proposals/${pid}/reject`, {})).status, 400, "cr48b: reject without reason → 400");
        eq((await call("GET", "/reply-proposals/nope")).status, 404, "cr48c: unknown proposal → 404");
      } finally {
        if (prevAutosend === undefined) delete process.env.CS_AUTOSEND_ENABLED;
        else process.env.CS_AUTOSEND_ENABLED = prevAutosend;
      }

      // ── /outbox/:id/result validation ────────────────────────────────
      {
        const t = mkThread();
        const ob = crm.crmService.enqueueOutbox({ threadId: t.id, vertical: "rfb", intent: "gmail_draft", toEmails: [t.email], subject: "s", bodyText: "b", createdBy: "claude" });
        eq((await call("POST", "/outbox/nope/result", { status: "completed" })).status, 404, "cr49: result for an unknown outbox id → 404");
        eq((await call("POST", `/outbox/${ob.id}/result`, { status: "completed", resultId: "d1" })).status, 200, "cr49b: result for a pending row → 200");
        eq((await call("POST", `/outbox/${ob.id}/result`, { status: "completed", resultId: "d1" })).body?.unchanged, true, "cr49c: the same result again → idempotent 200");
        eq((await call("POST", `/outbox/${ob.id}/result`, { status: "failed", error: "x" })).status, 409, "cr49d: a different result on a finished row → 409 (no silent overwrite)");
      }

      // ── needs-reply, watchdog, digest ────────────────────────────────
      {
        const rep = nr.computeNeedsReply({});
        ok(rep.counts.approval_needed >= 1, "cr50: needs-reply counts the approval queue");
        ok(rep.outbound_failed.some((o) => o.reason === "sending_feilet") && rep.counts.outbound_failed_7d >= 1, "cr50b: …and replies that did not get out");
        const queued = rep.threads.find((x) => x.proposal?.status === "approval_needed");
        ok(!!queued, "cr50c: a listed thread shows its open proposal");
        const alerts: any[] = [];
        // A resend_send outbox row left pending for 2 h by a crashed send (no proposal behind it).
        const t = mkThread();
        const stale = crm.crmService.enqueueOutbox({ threadId: t.id, vertical: "rfb", intent: "resend_send", toEmails: [t.email], subject: "Hang", bodyText: "b", createdBy: "daniel" });
        db.prepare(`UPDATE crm_outbox SET created_at = datetime('now', '-2 hours') WHERE id = ?`).run(stale.id);
        const w = await cw.runCsWatchdog({ send: async (o: any) => { alerts.push(o); return { success: true }; }, adminEmail: "admin@example.no", trigger: "manual", env: ON });
        const text = String(alerts[0]?.textContent ?? "");
        ok(text.includes("[Svar ikke sendt]") && text.includes("[Utboks henger]") && text.includes("Hang"), "cr51: the watchdog alerts a failed reply and a hanging outbox row");
        ok(w.alert_sent === true, "cr51b: …in one accepted alert");
        // AK5: a new approval_needed proposal → exactly one notice in the next watchdog run, none in the one after.
        {
          const tq = mkThread();
          const cq = create(tq.id, { bodyText: "Kø-varsel-test." });
          const qid = cq.ok ? cq.proposal.id : "";
          const got: any[] = [];
          const sendQ = async (o: any) => { got.push(o); return { success: true }; };
          const base = Date.now() + 120_000;
          await cw.runCsWatchdog({ send: sendQ, now: new Date(base), adminEmail: "admin@example.no", trigger: "manual", env: OFF });
          const count = (needle: string) => got.reduce((n, o) => n + String(o.textContent).split(needle).length - 1, 0);
          eq(count(`(${qid})`), 1, "cr53: a new approval_needed proposal gives exactly one notice item in the next watchdog run");
          ok(String(got[0]?.textContent).includes("[Svarforslag venter på deg]") && !String(got[0]?.textContent).includes(tq.email), "cr53b: …in the usual wording, without the customer's address");
          await cw.runCsWatchdog({ send: sendQ, now: new Date(base + 60_000), adminEmail: "admin@example.no", trigger: "manual", env: OFF });
          eq(count(`(${qid})`), 1, "cr53c: …and not again in the run after");
          const before = got.length;
          await cw.runCsWatchdog({ send: sendQ, now: new Date(base + 25 * 3600_000), adminEmail: "admin@example.no", trigger: "manual", env: OFF });
          eq(got.slice(before).filter((o) => String(o.textContent).includes("[Svarforslag venter på deg]")).length, 0, "cr53d: …nor 25 h later while the proposal still waits (once, not every 24 h)");
        }
        const d = cw.buildDailyDigest(new Date());
        ok(d.text.includes("GODKJENNINGSKØ") && /svar sendt automatisk/.test(d.text) && d.text.includes("SVAR SOM IKKE KOM UT"), "cr52: the digest shows auto-sent vs Daniel, the approval queue and failed replies");
      }

      // ── dev-request 2026-10-22-rfb-utsending-v4, endring 4: J in Daniel's name ──
      {
        const HI = { ...ON, CS_AUTOSEND_MAX_PER_DAY: "1000" } as unknown as NodeJS.ProcessEnv;
        // A thread created by an RFB outreach send (H), then the producer's answer.
        const mkOutreachThread = (vertical: "rfb" | "experiences", template: string | null) => {
          n++;
          const id = `rp-j${n}`;
          const email = `produsent${n}@x.no`;
          crm.crmService.ingestThread(
            {
              threadId: id,
              subject: "Stemmer varene?",
              category: "marketing",
              messages: [
                {
                  messageId: `${id}-out1`, direction: "out", fromEmail: "kontakt@rettfrabonden.com", toEmails: [email],
                  subject: "Stemmer varene?", bodyText: "Hei, jeg har ett spørsmål.", sentAt: ago(5),
                  rawMetadata: template === null ? { source: "crm-compose" } : { source: "crm-compose", template, subject_arm: "a" },
                },
                {
                  messageId: `${id}-in1`, direction: "in", fromEmail: email, toEmails: ["kontakt@rettfrabonden.com"],
                  subject: "SV: Stemmer varene?", bodyText: "Ja, det stemmer.", sentAt: ago(2),
                  rawMetadata: { source: "resend_inbound", rfc_message_id: `<in-j${n}@mail.x.no>` },
                },
              ],
            },
            email,
            vertical,
          );
          return { id, email };
        };
        const sendJ = async (t: { id: string }, extra: Partial<Parameters<typeof rp.createReplyProposal>[0]> = {}) => {
          const c = create(t.id, { bodyText: `Takk for svaret! Vi ser på det (${t.id}).`, ...extra });
          if (!c.ok) return { outcome: "create_failed", send: null as any };
          sends.length = 0;
          const r = await rp.processProposal(c.proposal.id, deps({ env: HI }));
          return { outcome: r.outcome, send: sends[0], proposalId: c.proposal.id };
        };
        const DANIEL_FROM = `"Daniel Fredriksen" <kontakt@rettfrabonden.com>`;
        const RFB_FROM = `"Rett fra Bonden" <kontakt@rettfrabonden.com>`;
        const rfbReplyTo = require("./crm-platform-identity").resolveCrmIdentity("rfb").replyTo;

        const ta = mkOutreachThread("rfb", "rfb-outreach-v4");
        const ja = await sendJ(ta, { kind: "takk" });
        eq([ja.outcome, ja.send?.from], ["sent", DANIEL_FROM], "jv1: RFB outreach thread + «takk» → From is Daniel Fredriksen at the platform address");
        eq(ja.send?.replyTo, rfbReplyTo, "jv2: …Reply-To unchanged");
        ok(!!db.prepare(`SELECT 1 FROM crm_actions WHERE thread_id = ? AND type = 'sent' AND payload LIKE ?`).get(ta.id, `%"fromDisplayName":"Daniel Fredriksen"%`), "jv3: …and the «sent» action records fromDisplayName");

        const tb = mkOutreachThread("rfb", "rfb-outreach-v4-followup");
        const tsJ = new Date().toISOString();
        db.prepare(
          `INSERT INTO cs_change_requests (id, vertical, target_id, requester_email, kind, authority, status, created_by, created_at, updated_at, thread_id)
           VALUES ('chg-jv', 'rfb', 'ag-x', ?, 'profile_update', 'registered_email', 'verified', 'claude', ?, ?, ?)`,
        ).run(tb.email, tsJ, tsJ, tb.id);
        const jb = await sendJ(tb, { kind: "rettelse_bekreftet", changeRequestIds: ["chg-jv"], bodyText: "Vi har rettet telefonnummeret." });
        eq([jb.outcome, jb.send?.from], ["sent", DANIEL_FROM], "jv4: RFB outreach thread (follow-up I) + «rettelse_bekreftet» → Daniel Fredriksen");

        const tc = mkThread("rfb");
        const jc = await sendJ(tc, { kind: "takk" });
        eq([jc.outcome, jc.send?.from], ["sent", RFB_FROM], "jv5: RFB thread started by the customer (inbound) → «Rett fra Bonden» unchanged");
        ok(!db.prepare(`SELECT 1 FROM crm_actions WHERE thread_id = ? AND payload LIKE '%fromDisplayName%'`).get(tc.id), "jv5b: …and no fromDisplayName in the action");

        const tc2 = mkOutreachThread("rfb", null);
        eq((await sendJ(tc2, { kind: "takk" })).send?.from, RFB_FROM, "jv6: RFB thread started by an outbound mail WITHOUT an outreach template → unchanged");

        const td = mkOutreachThread("rfb", "rfb-outreach-v4");
        const jd = await sendJ(td, { kind: "faq" });
        eq([jd.outcome, jd.send?.from], ["sent", RFB_FROM], "jv7: RFB outreach thread + a non-J kind («faq») → unchanged");

        const te = mkOutreachThread("experiences", "rfb-outreach-v4");
        const je = await sendJ(te, { kind: "takk", bodyText: "Takk for svaret! Vi ser på det." });
        ok(je.outcome === "sent" && String(je.send?.from).startsWith(`"Opplevagent"`), `jv8: non-RFB vertical (experiences) → its own name unchanged (got ${je.send?.from})`);

        eq(
          [
            rp.jReplyFromDisplayName({ id: ta.id, vertical_id: "rfb" }, { kind: "takk" }),
            rp.jReplyFromDisplayName({ id: ta.id, vertical_id: "rfb" }, { kind: "fjernet" }),
            rp.jReplyFromDisplayName({ id: ta.id, vertical_id: "experiences" }, { kind: "takk" }),
            rp.jReplyFromDisplayName({ id: tc.id, vertical_id: "rfb" }, { kind: "takk" }),
          ],
          ["Daniel Fredriksen", null, null, null],
          "jv9: jReplyFromDisplayName — only rfb + J kind + outreach-started thread",
        );
      }
    } catch (err: any) {
      failed++;
      failures.push("unexpected error: " + String(err?.stack || err));
    } finally {
      try { db.close(); } catch { /* already closed */ }
      initMod.__setDbForTesting(prevDb as any);
      if (prevExperiencesDbPath === undefined) delete process.env.EXPERIENCES_DB_PATH;
      else process.env.EXPERIENCES_DB_PATH = prevExperiencesDbPath;
      __resetDbFactoryForTesting();
    }
    if (log) console.log(`\n${passed} passed, ${failed} failed`);
    return { passed, failed, failures };
  })();
}

if (require.main === module) {
  runCsReplyProposalsTests({ log: true }).then((s) => {
    for (const f of s.failures) console.log(f);
    process.exit(s.failed > 0 ? 1 : 0);
  });
}
