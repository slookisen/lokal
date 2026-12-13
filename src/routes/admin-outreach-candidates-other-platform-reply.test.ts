/**
 * admin-outreach-candidates-other-platform-reply.test.ts — dev-request
 * 2026-12-05-rfb-holder-igjen-ved-negativt-svar-paa-opplevagent.
 *
 * The RFB gate holds a profile whose producer gave a NEGATIVE (or
 * unclassified) reply in an Opplevagent outreach thread, behind
 * RFB_GATE_HOLD_NEGATIVE_OTHER_PLATFORM (default OFF); the shadow block
 * `other_platform_reply_shadow` is returned regardless.
 *
 *   AK1: negative reply («fjern» in the reply text, a fjern_* CS proposal, a
 *        removal change request, a matching website) → held with
 *        suppressed_counts.replied_negative_other_platform when on, in both
 *        mode=first and mode=second; with the flag off counted in the shadow
 *        but not held.
 *   AK2: positive reply (CS proposal «takk», a profile_update correction) →
 *        never held by this rule.
 *   AK3: reply without classification → held when on, counted as
 *        replied_unsorted_other_platform.
 *   Also: no address in the shadow; experiences DB unavailable → nobody held,
 *        `unavailable: true`; route body === computeOutreachCandidates().
 *
 * Standalone: npx tsx src/routes/admin-outreach-candidates-other-platform-reply.test.ts
 * Wired into the gate: tests/test.ts.
 */

import Database from "better-sqlite3";
import { __setDbForTesting, __initSchemaForTesting } from "../database/init";
import { initExperiencesSchema } from "../database/init-experiences";

export interface TestSummary {
  passed: number;
  failed: number;
  failures: string[];
}

const FLAG = "RFB_GATE_HOLD_NEGATIVE_OTHER_PLATFORM";

export function runAdminOutreachCandidatesOtherPlatformReplyTests(opts: { log?: boolean } = {}): TestSummary {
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

  const prevFlag = process.env[FLAG];
  const prevPaused = process.env.OUTREACH_PAUSED;
  delete process.env[FLAG];
  delete process.env.OUTREACH_PAUSED;

  const db = new Database(":memory:");
  __setDbForTesting(db as any);
  __initSchemaForTesting(db as any);
  const expDb = new Database(":memory:");
  initExperiencesSchema(expDb);

  const emailOf = (id: string) => `post@${id}.opl-test.no`;
  function agent(id: string, url: string): void {
    db.prepare(`
      INSERT INTO agents (id, name, description, provider, contact_email, url, role, api_key, is_active)
      VALUES (?, ?, 'test producer', 'test', ?, ?, 'producer', ?, 1)
    `).run(id, `Gard ${id}`, emailOf(id), url, `key-${id}`);
    db.prepare(`
      INSERT INTO agent_knowledge
        (agent_id, email, website, about, field_provenance, verification_status, enrichment_status,
         url_last_status, url_last_probed)
      VALUES (?, ?, ?, ?, '{}', 'verified', 'rich', 200, datetime('now'))
    `).run(id, emailOf(id), url, "x".repeat(200));
  }
  function rfbSent(id: string, daysAgo: number): void {
    db.prepare(`
      INSERT INTO outreach_sent_log (agent_id, recipient_email, sent_at, channel, message_id, notes)
      VALUES (?, ?, datetime('now', '-${daysAgo} days'), 'email', ?, 'test')
    `).run(id, emailOf(id), `msg-${id}-${daysAgo}`);
  }
  /** An Opplevagent provider that got outreach and replied in its outreach thread. */
  function opplevReply(
    pid: string,
    email: string,
    body: string,
    o: { website?: string; proposalKind?: string; changeKind?: string } = {},
  ): string {
    expDb.prepare(`INSERT INTO experience_providers (id, navn, epost, hjemmeside) VALUES (?, ?, ?, ?)`).run(
      pid, `Opplev ${pid}`, email, o.website ?? null,
    );
    expDb.prepare(`
      INSERT INTO experience_outreach_sent_log (provider_id, recipient_email, sent_at, is_test)
      VALUES (?, ?, datetime('now', '-200 days'), 0)
    `).run(pid, email);
    const threadId = `opplevagent-outreach-${pid}`;
    db.prepare(`INSERT INTO crm_contacts (id, type, email, name, vertical_id) VALUES (?, 'producer', ?, ?, 'experiences')`).run(
      `xc-${pid}`, email, pid,
    );
    db.prepare(`
      INSERT INTO crm_threads (id, contact_id, subject, category, status, assigned_to, vertical_id)
      VALUES (?, ?, 'Opplevagent', 'innkommende', 'in_progress', 'claude', 'experiences')
    `).run(threadId, `xc-${pid}`);
    db.prepare(`
      INSERT INTO crm_messages (id, thread_id, direction, from_email, to_emails, subject, body_text, sent_at, received_at, delivery_status)
      VALUES (?, ?, 'in', ?, '["post@opplevagent.no"]', 'Re: Opplevagent', ?, datetime('now', '-190 days'), datetime('now', '-190 days'), 'sent')
    `).run(`xm-${pid}`, threadId, email, body);
    if (o.proposalKind) {
      db.prepare(`
        INSERT INTO cs_reply_proposals (id, thread_id, vertical, kind, to_email, subject, body_text, created_by, status, created_at, updated_at)
        VALUES (?, ?, 'experiences', ?, ?, 'Re', 'svar', 'test', 'sent', datetime('now'), datetime('now'))
      `).run(`xp-${pid}`, threadId, o.proposalKind, email);
    }
    if (o.changeKind) {
      db.prepare(`
        INSERT INTO cs_change_requests (id, vertical, target_id, thread_id, requester_email, kind, authority, status, created_by, created_at, updated_at)
        VALUES (?, 'experiences', ?, ?, ?, ?, 'owner', 'done', 'test', datetime('now'), datetime('now'))
      `).run(`xr-${pid}`, pid, threadId, email, o.changeKind);
    }
    return threadId;
  }

  try {
    // ── mode=first fixtures ──
    agent("neg-1", "https://neg-1-gard.no");
    opplevReply("p-neg", emailOf("neg-1"), "Nei takk, ikke interessert.", { proposalKind: "fjern_beholdes" }); // negative (CS kind)
    agent("fjn-1", "https://fjn-1-gard.no");
    opplevReply("p-fjn", emailOf("fjn-1").toUpperCase(), "Fjern oss fra lista deres.\n\n> Svar «fjern» om du ikke vil ha mer."); // negative («fjern», case-insensitive address)
    agent("rem-1", "https://rem-1-gard.no");
    opplevReply("p-rem", emailOf("rem-1"), "Vi ønsker ikke å være med.", { changeKind: "removal" }); // negative (removal request)
    agent("web-1", "https://www.web-gard.no/");
    opplevReply("p-web", "eier@gmail.com", "fjern", { website: "https://web-gard.no" }); // negative, same business by website
    agent("ubs-1", "https://ubs-gard.no");
    opplevReply("p-ubs", "gardeier@gmail.com", "Hei", { website: "https://www.ubs-gard.no" });
    db.prepare(`INSERT INTO email_bounces (email, bounced_at, bounce_type) VALUES ('gardeier@gmail.com', datetime('now'), 'unsubscribe')`).run(); // negative (unsubscribed), same business by website
    agent("pos-1", "https://pos-1-gard.no");
    opplevReply("p-pos", emailOf("pos-1"), "Takk! Ser fint ut.", { proposalKind: "takk" }); // positive
    agent("cor-1", "https://cor-1-gard.no");
    opplevReply("p-cor", emailOf("cor-1"), "Åpningstidene er feil, rett gjerne.", { changeKind: "profile_update" }); // positive (correction)
    agent("uns-1", "https://uns-1-gard.no");
    opplevReply("p-uns", emailOf("uns-1"), "Hvem står bak dette?"); // no classification
    agent("ann-1", "https://ann-1-gard.no");
    opplevReply("p-ann", emailOf("ann-1"), "Hm.", { proposalKind: "annet" }); // «annet» = unsorted
    agent("cln-1", "https://cln-1-gard.no"); // no Opplevagent reply

    // ── mode=second fixtures (RFB contacted 100 days ago, outside cooldown) ──
    agent("two-neg", "https://two-neg-gard.no");
    rfbSent("two-neg", 100);
    opplevReply("p-two-neg", emailOf("two-neg"), "Ikke send mer, fjern meg.");
    agent("two-pos", "https://two-pos-gard.no");
    rfbSent("two-pos", 100);
    opplevReply("p-two-pos", emailOf("two-pos"), "Takk for info", { proposalKind: "takk" });
    agent("two-uns", "https://two-uns-gard.no");
    rfbSent("two-uns", 100);
    opplevReply("p-two-uns", emailOf("two-uns"), "Ok?");

    const aoc = require("./admin-outreach-candidates") as typeof import("./admin-outreach-candidates");
    const run = (mode: "first" | "second", exp: any = expDb) =>
      aoc.computeOutreachCandidates(db as any, { mode, cooldownDays: 60, limit: 100, experiencesDb: exp }) as any;
    const ids = (body: any): string[] => (body?.candidates || []).map((c: any) => c.agent_id).sort();
    const examples = (s: any) => (s?.examples || []).map((e: any) => [e.agent_id, e.reason, e.match]).sort();

    const NEG_FIRST = ["fjn-1", "neg-1", "rem-1", "ubs-1", "web-1"];
    const UNS_FIRST = ["ann-1", "uns-1"];
    const KEPT_FIRST = ["cln-1", "cor-1", "pos-1"];

    // ══ flag OFF (shadow) ═══════════════════════════════════════════════
    const firstOff = run("first");
    assertEq(ids(firstOff), [...NEG_FIRST, ...UNS_FIRST, ...KEPT_FIRST].sort(), "AK1 off-first: nobody held in shadow mode");
    const sOff = firstOff.other_platform_reply_shadow;
    assertEq([sOff.flag, sOff.flag_enabled, sOff.unavailable], [FLAG, false, false], "off-first: shadow names the flag, flag off, available");
    assertEq(sOff.would_hold, 7, "off-first: shadow would_hold = 5 negative + 2 unsorted");
    assertEq(
      sOff.by_reason,
      { replied_negative_other_platform: 5, replied_unsorted_other_platform: 2 },
      "AK1/AK3 off-first: shadow by_reason",
    );
    assertEq(sOff.positive_not_held, 2, "AK2 off-first: positive replies counted as not held (pos-1, cor-1)");
    assertEq(
      examples(sOff),
      [
        ["ann-1", "replied_unsorted_other_platform", "email"],
        ["fjn-1", "replied_negative_other_platform", "email"],
        ["neg-1", "replied_negative_other_platform", "email"],
        ["rem-1", "replied_negative_other_platform", "email"],
        ["ubs-1", "replied_negative_other_platform", "website"],
        ["uns-1", "replied_unsorted_other_platform", "email"],
        ["web-1", "replied_negative_other_platform", "website"],
      ],
      "off-first: shadow examples (agent, reason, match)",
    );
    assertEq(sOff.examples.every((e: any) => typeof e.name === "string" && e.name.startsWith("Gard ")), true, "off-first: examples carry the name");
    assertEq(JSON.stringify(sOff).includes("@"), false, "off-first: no e-mail address in the shadow");
    assertEq(
      [firstOff.suppressed_counts.replied_negative_other_platform, firstOff.suppressed_counts.replied_unsorted_other_platform],
      [0, 0],
      "off-first: suppression counters stay 0 while the flag is off",
    );
    assertEq(firstOff.suppressed_counts.replied, 0, "off-first: an Opplevagent reply is not an RFB reply (same-vertical rule unchanged)");

    const secondOff = run("second");
    assertEq(ids(secondOff), ["two-neg", "two-pos", "two-uns"], "AK1 off-second: follow-ups unchanged");
    assertEq(secondOff.other_platform_reply_shadow.by_reason, { replied_negative_other_platform: 1, replied_unsorted_other_platform: 1 }, "off-second: shadow counts");

    // ══ flag ON ═══════════════════════════════════════════════════════════
    process.env[FLAG] = "1";
    const firstOn = run("first");
    assertEq(ids(firstOn), KEPT_FIRST, "AK1/AK2/AK3 on-first: negative + unsorted held; positive and clean kept");
    for (const id of [...NEG_FIRST, ...UNS_FIRST]) assertEq(ids(firstOn).includes(id), false, `on-first: ${id} held`);
    assertEq(ids(firstOn).includes("pos-1"), true, "AK2 on-first: positive reply (takk) not held");
    assertEq(ids(firstOn).includes("cor-1"), true, "AK2 on-first: correction not held");
    assertEq(
      [firstOn.suppressed_counts.replied_negative_other_platform, firstOn.suppressed_counts.replied_unsorted_other_platform],
      [5, 2],
      "AK1/AK3 on-first: own reasons in suppressed_counts",
    );
    const sOn = firstOn.other_platform_reply_shadow;
    assertEq([sOn.flag_enabled, sOn.would_hold], [true, 7], "on-first: shadow reports what was held");
    assertEq(JSON.stringify(sOn).includes("@"), false, "on-first: no e-mail address in the shadow");

    const secondOn = run("second");
    assertEq(ids(secondOn), ["two-pos"], "AK1/AK3 on-second: negative + unsorted held in the second-touch gate; positive kept");
    // suppressed_counts are reasons, not a partition: in mode=second they also
    // count never-contacted rows held for contacted_or_cooldown (as the sibling
    // counters do). The shadow counts only rows that would otherwise be sent to.
    assertEq(
      [secondOn.suppressed_counts.replied_negative_other_platform >= 1, secondOn.suppressed_counts.replied_unsorted_other_platform >= 1],
      [true, true],
      "on-second: own reasons in suppressed_counts",
    );
    assertEq(
      secondOn.other_platform_reply_shadow.by_reason,
      { replied_negative_other_platform: 1, replied_unsorted_other_platform: 1 },
      "on-second: shadow counts two-neg (negative) and two-uns (unsorted)",
    );

    // Experiences DB unavailable → nobody held, said so.
    const firstNoExp = run("first", null);
    assertEq(ids(firstNoExp), [...NEG_FIRST, ...UNS_FIRST, ...KEPT_FIRST].sort(), "on-first, no experiences DB: nobody held");
    assertEq(
      [firstNoExp.other_platform_reply_shadow.unavailable, firstNoExp.other_platform_reply_shadow.would_hold],
      [true, 0],
      "on-first, no experiences DB: shadow unavailable, would_hold 0",
    );
    assertEq(firstNoExp.suppressed_counts.replied_negative_other_platform, 0, "on-first, no experiences DB: counter 0");

    // Flag parsing.
    const svc = require("../services/rfb-other-platform-replies") as typeof import("../services/rfb-other-platform-replies");
    assertEq(
      [
        svc.rfbGateHoldNegativeOtherPlatformEnabled({} as any),
        svc.rfbGateHoldNegativeOtherPlatformEnabled({ [FLAG]: "true" } as any),
        svc.rfbGateHoldNegativeOtherPlatformEnabled({ [FLAG]: "0" } as any),
      ],
      [false, true, false],
      "flag: default off, '1'/'true' on",
    );
  } catch (err) {
    failed++;
    failures.push(`unexpected error: ${err instanceof Error ? err.stack || err.message : String(err)}`);
  } finally {
    if (prevFlag === undefined) delete process.env[FLAG];
    else process.env[FLAG] = prevFlag;
    if (prevPaused === undefined) delete process.env.OUTREACH_PAUSED;
    else process.env.OUTREACH_PAUSED = prevPaused;
    try {
      expDb.close();
    } catch {
      /* ignore */
    }
  }

  return { passed, failed, failures };
}

if (require.main === module) {
  const r = runAdminOutreachCandidatesOtherPlatformReplyTests({ log: true });
  console.log(`\nadmin-outreach-candidates-other-platform-reply: ${r.passed} passed, ${r.failed} failed`);
  for (const f of r.failures) console.log(f);
  // Imported modules keep timers alive; exit explicitly.
  process.exit(r.failed > 0 ? 1 : 0);
}
