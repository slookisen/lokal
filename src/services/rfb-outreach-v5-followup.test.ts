/**
 * rfb-outreach-v5-followup.test.ts — dev-request 2026-12-13-oppfolgingstekster-
 * uten-loftet-rfb-og-opplevagent-runde-2-3, skive 1 (RFB, andre henvendelse).
 *
 *   AK1: the two new second-contact texts (rfb-outreach-v5-followup and
 *        rfb-outreach-v5-thin-followup) equal the approved blocks character
 *        for character once the fields are filled. The fixture below is copied
 *        verbatim from A2A marketing-drafts/2026-12-13-oppfolgingstekster-rfb-
 *        andre-henvendelse-og-opplevagent-runde-2-3.md (the two RFB blocks);
 *        CI cannot read the A2A repo, so the text is embedded here.
 *   AK2: the daily job builds every new RFB second touch from the v5 texts
 *        (ordinary and thin profile); no new send contains «Jeg skriver ikke
 *        igjen om dette»; the ledger row records the v5 template id.
 *   AK3: an address that got text I or L (CRM template, or a pre-switch ledger
 *        row with no template) is promise_given; an address that got the v5
 *        second touch is NOT promise_given but is still held by the limit of
 *        two touches. The ledger leg's template clause is pinned: the old
 *        (pre-fix) ledger query is run as a mutant and must disagree with the
 *        rule on the v5 address.
 *   B1:  the two-touch limit is applied in the candidate gate (mode=second)
 *        BEFORE the limit cut: >100 held addresses (oldest contact, sorted
 *        first) do not crowd out real second touches; the job's fetch limit
 *        still reaches them.
 *   N1:  compose refuses a cold (claude) RFB send to a held address
 *        (409 max_two_touches); the job's own reserved row does not block it.
 *
 * Two ways to run:
 *   1. Standalone:  npx tsx src/services/rfb-outreach-v5-followup.test.ts
 *   2. Wired into the gate: tests/test.ts (runSerial — pins the DB singleton).
 */

import Database from "better-sqlite3";
import { useApproveAllAboutJudges } from "../../tests/helpers/hcr-about-judges";

export interface TestSummary {
  passed: number;
  failed: number;
  failures: string[];
}

// ── Approved text, copied verbatim (one array entry per source line) ────────
const APPROVED_V5_LINES = [
  "Hei igjen,",
  "",
  "Jeg skrev til dere {måned} om {navn} på Rett fra Bonden. Siden er gratis markedsføring for dere. Jeg har bygget oversikten som en kunnskapsbase, så små produsenter kan bli funnet når folk søker på Google eller spør ChatGPT og lignende tjenester om lokal mat. Sidene våre vises flere tusen ganger i Google-søk hver uke. Siden deres ligger her:",
  "",
  "{url}",
  "",
  "Gi gjerne en tilbakemelding om dere ønsker noe endret, eller om det ser bra ut slik det står nå. Det er varene vi oftest tar feil av. Et kort svar på denne e-posten er nok, så retter jeg det.",
  "",
  "Det koster ingenting å stå der. Vil dere ikke være med, svarer dere «fjern», så tar jeg siden ned innen et døgn.",
  "",
  "Vennlig hilsen",
  "Daniel Fredriksen",
  "Rett fra Bonden",
  "",
  "Slik behandler jeg opplysningene: https://rettfrabonden.com/personvern",
];
const APPROVED_V5_THIN_LINES = [
  "Hei igjen,",
  "",
  "Jeg skrev til dere {måned} om {navn} på Rett fra Bonden. Siden er gratis markedsføring for dere. Jeg har bygget oversikten som en kunnskapsbase, så små produsenter kan bli funnet når folk søker på Google eller spør ChatGPT og lignende tjenester om lokal mat. Sidene våre vises flere tusen ganger i Google-søk hver uke. Siden deres ligger her:",
  "",
  "{url}",
  "",
  "Vi har lite om varene deres der. Skriv gjerne et par linjer om hva dere selger, så fører jeg det inn. Ønsker dere noe annet endret, tar jeg det også.",
  "",
  "Det koster ingenting å stå der. Vil dere ikke være med, svarer dere «fjern», så tar jeg siden ned innen et døgn.",
  "",
  "Vennlig hilsen",
  "Daniel Fredriksen",
  "Rett fra Bonden",
  "",
  "Slik behandler jeg opplysningene: https://rettfrabonden.com/personvern",
];

const PROMISE_SENTENCE = "Jeg skriver ikke igjen om dette";

function fill(lines: string[], fields: Record<string, string>): string {
  return lines.map((l) => l.replace(/\{(navn|url|måned)\}/g, (_m, k: string) => fields[k])).join("\n");
}

const GOOD_ABOUT =
  "Vi driver en liten gård i Valdres med sau og bier, og selger lammekjøtt, honning og ull direkte fra gården hele året.";

const ENV_KEYS = [
  "RFB_MARKETING_PLATFORM_ENABLED",
  "RFB_MARKETING_DAILY_CAP",
  "RFB_THIN_PROFILE_TEXT_ENABLED",
  "OUTREACH_MAX_PER_DAY",
  "OUTREACH_COOLDOWN_DAYS",
  "OUTREACH_PAUSED",
  "RFB_OUTREACH_SIBLING_DOMAIN_HOLD_ENABLED",
  "OUTREACH_SEED_RECIPIENTS",
] as const;

export async function runRfbOutreachV5FollowupTests(opts: { log?: boolean } = {}): Promise<TestSummary> {
  const log = opts.log ?? false;
  let passed = 0;
  let failed = 0;
  const failures: string[] = [];
  const restoreAboutJudges = useApproveAllAboutJudges();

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

  try {
    (require("../config/vertical-config") as typeof import("../config/vertical-config")).loadConfigsAtBoot();
  } catch {
    // already loaded by an earlier suite in this process
  }
  const initMod = require("../database/init") as typeof import("../database/init");
  const daily = require("./rfb-marketing-daily") as typeof import("./rfb-marketing-daily");
  const tmpl = require("./rfb-outreach-template") as typeof import("./rfb-outreach-template");
  const promise = require("./rfb-outreach-promise") as typeof import("./rfb-outreach-promise");
  const aoc = require("../routes/admin-outreach-candidates") as typeof import("../routes/admin-outreach-candidates");
  const twoTouch = require("./rfb-outreach-two-touch") as typeof import("./rfb-outreach-two-touch");
  const crm = require("../routes/crm") as typeof import("../routes/crm");

  const prevDb = initMod.__peekDbForTesting();
  const prevEnv: Record<string, string | undefined> = {};
  for (const k of ENV_KEYS) prevEnv[k] = process.env[k];

  let db: any = null;
  let eligibleSeq = 0;

  function setEnv(values: Partial<Record<(typeof ENV_KEYS)[number], string>>): void {
    for (const k of ENV_KEYS) delete process.env[k];
    for (const [k, v] of Object.entries(values)) if (v !== undefined) process.env[k] = v;
  }

  function freshDb(): void {
    eligibleSeq = 0;
    db = new Database(":memory:");
    db.pragma("journal_mode = DELETE");
    db.pragma("foreign_keys = OFF");
    initMod.__setDbForTesting(db);
    initMod.__initSchemaForTesting(db);
    // 150 non-pool producers so the social-proof count clears 100.
    const insA = db.prepare(
      `INSERT INTO agents (id, name, description, provider, contact_email, url, role, api_key)
       VALUES (?, ?, 'filler', 'test', '', 'https://filler-farm.no', 'producer', ?)`,
    );
    const insK = db.prepare(`INSERT INTO agent_knowledge (agent_id, verification_status) VALUES (?, 'pending_verify')`);
    db.transaction(() => {
      for (let i = 0; i < 150; i++) {
        insA.run(`filler-${i}`, `Filler ${i}`, `key-filler-${i}`);
        insK.run(`filler-${i}`);
      }
    })();
  }

  function seed(id: string, name: string, email: string, o: { categories?: string } = {}): void {
    eligibleSeq += 1;
    db.prepare(
      `INSERT INTO agents (id, name, description, provider, contact_email, url, role, api_key, categories)
       VALUES (?, ?, 'Gård', 'test', ?, ?, 'producer', ?, ?)`,
    ).run(id, name, email, `https://${id}.gard-test.no`, `key-${id}`, o.categories ?? "[]");
    db.prepare(
      `INSERT INTO agent_knowledge
         (agent_id, email, about, products, field_provenance, verification_status, enrichment_status,
          url_last_status, url_last_probed, outreach_eligible_at)
       VALUES (?, ?, ?, '[]', '{}', 'verified', 'rich', 200, datetime('now'), ?)`,
    ).run(id, email, GOOD_ABOUT, `2026-01-01 00:00:${String(eligibleSeq % 60).padStart(2, "0")}`);
  }

  /** The first touch as the job records it: sent-log row + ledger row with Message-ID and thread. */
  function firstTouch(id: string, email: string, subject: string, sentAt: string): void {
    db.prepare(
      `INSERT INTO outreach_sent_log (agent_id, recipient_email, sent_at, channel, message_id, notes, vertical_id)
       VALUES (?, ?, ?, 'email', ?, 'test:first', 'rfb')`,
    ).run(id, email, sentAt.replace("T", " ").slice(0, 19), `first-${id}`);
    db.prepare(
      `INSERT INTO crm_threads (id, contact_id, subject, category, vertical_id) VALUES (?, ?, ?, 'marketing', 'rfb')`,
    ).run(`thread-first-${id}`, `c-first-${id}`, subject);
    db.prepare(
      `INSERT INTO rfb_marketing_send_ledger (day, run_id, agent_id, recipient_email, touch, subject_variant, status, reserved_at, thread_id, message_id)
       VALUES (?, 'run-first', ?, ?, 'first', 'A', 'sent', ?, ?, ?)`,
    ).run(sentAt.slice(0, 10), id, email, sentAt, `thread-first-${id}`, `<first-${id}@mail.rettfrabonden.com>`);
  }

  /** A cold send whose CRM row carries a template (the promise rule's first leg). */
  function templatedSend(id: string, email: string, template: string, daysAgo: number): void {
    const msgId = `m-${id}-${template}`;
    db.prepare(`INSERT OR IGNORE INTO crm_contacts (id, type, agent_id, email, name) VALUES (?, 'producer', ?, ?, ?)`).run(`c-${id}`, id, email, id);
    db.prepare(`INSERT OR IGNORE INTO crm_threads (id, contact_id, subject, category) VALUES (?, ?, 's', 'marketing')`).run(`t-${id}`, `c-${id}`);
    db.prepare(
      `INSERT INTO crm_messages (id, thread_id, direction, from_email, to_emails, subject, body_text, sent_at, raw_metadata, delivery_status)
       VALUES (?, ?, 'out', 'x@y.no', '[]', 's', 'b', datetime('now', ?), ?, 'queued')`,
    ).run(msgId, `t-${id}`, `-${daysAgo} days`, JSON.stringify({ template, subject_arm: "A", source: "crm-compose" }));
    db.prepare(
      `INSERT INTO outreach_sent_log (agent_id, recipient_email, sent_at, channel, message_id, notes, vertical_id)
       VALUES (?, ?, datetime('now', ?), 'email', ?, 'test', 'rfb')`,
    ).run(id, email, `-${daysAgo} days`, msgId);
  }

  /** A second-touch ledger row; template null = a row from before the column / the switch. */
  function ledgerSecond(id: string, email: string, status: string, template: string | null, daysAgo: number): void {
    db.prepare(
      `INSERT INTO rfb_marketing_send_ledger (day, run_id, agent_id, recipient_email, touch, subject_variant, template, status, reserved_at)
       VALUES (date('now', ?), 'run-second', ?, ?, 'second', 'A', ?, ?, datetime('now', ?))`,
    ).run(`-${daysAgo} days`, id, email, template, status, `-${daysAgo} days`);
  }

  function makeTransport() {
    const calls: Array<Record<string, any>> = [];
    const sendRaw = async (o: any) => {
      calls.push(o);
      return { success: true, messageId: `stub-msg-${calls.length}@mail.rettfrabonden.com` };
    };
    return { calls, sendRaw };
  }
  const healthy = () => ({ red: false, reasons: [] as string[], rss_mb: 100, disk_used_pct: 10 });
  const noNetworkFetch = (async () => {
    throw Object.assign(new Error("network disabled in rfb-outreach-v5-followup tests"), { name: "TimeoutError" });
  }) as unknown as typeof fetch;
  daily.__setRfbMarketingRefreshFetchForTesting(noNetworkFetch);

  async function run(apply: boolean, o: { now?: Date; transport?: ReturnType<typeof makeTransport> } = {}) {
    return daily.runRfbMarketingDaily({
      apply,
      trigger: "manual",
      now: o.now ?? new Date(),
      deps: { sendRaw: o.transport?.sendRaw, healthProbe: healthy },
    });
  }

  try {
    // ── AK1: the text in code equals the approved blocks (pure) ────────────
    {
      const input = {
        agentId: "a-0000-0003", // odd → arm B for a first mail; the follow-up's own subject is A
        producerName: "Fjellgløtt Gård AS, Voss",
        profileUrl: "https://rettfrabonden.com/produsent/fjellglott-gard",
        producerCountTotal: 1743,
        monthPhrase: "i oktober",
        firstSubject: "Spørsmål om varene til Fjellgløtt Gård",
      };
      const fields = { navn: "Fjellgløtt Gård", måned: "i oktober", url: input.profileUrl };
      const v5 = tmpl.renderRfbOutreachV5Followup(input);
      assertEq(v5.text, fill(APPROVED_V5_LINES, fields), "AK1: v5 second contact equals the approved block character for character");
      assertEq(
        [v5.template, v5.subject],
        ["rfb-outreach-v5-followup", "Re: Spørsmål om varene til Fjellgløtt Gård"],
        "AK1: v5 template id + Re: <first subject>",
      );
      const v5t = tmpl.renderRfbOutreachV5ThinFollowup(input);
      assertEq(v5t.text, fill(APPROVED_V5_THIN_LINES, fields), "AK1: v5 thin second contact equals the approved block character for character");
      assertEq(
        [v5t.template, v5t.subject],
        ["rfb-outreach-v5-thin-followup", "Re: Spørsmål om varene til Fjellgløtt Gård"],
        "AK1: v5 thin template id + Re: <first subject>",
      );
      const unthreaded = tmpl.renderRfbOutreachV5Followup({ ...input, firstSubject: null });
      const unthreadedThin = tmpl.renderRfbOutreachV5ThinFollowup({ ...input, firstSubject: "  " });
      assertEq(
        [unthreaded.subject, unthreadedThin.subject],
        ["Har vi riktig info om Fjellgløtt Gård?", "Har vi riktig info om Fjellgløtt Gård?"],
        "AK1: without a known first mail → a new mail with subject A (as texts I/L)",
      );
      for (const r of [v5, v5t]) {
        assertEq(
          [r.text.includes(PROMISE_SENTENCE), r.text.includes(tmpl.RFB_OUTREACH_SIGNATURE_PHONE), r.text.endsWith(tmpl.RFB_OUTREACH_PRIVACY_LINE)],
          [false, false, true],
          `AK1: ${r.template}: no promise, no phone number, privacy line last`,
        );
      }
      for (const render of [tmpl.renderRfbOutreachV5Followup, tmpl.renderRfbOutreachV5ThinFollowup]) {
        let threw = "";
        try {
          render({ ...input, monthPhrase: "" });
        } catch (err) {
          threw = (err as Error).name;
        }
        assertEq(threw, "RfbOutreachRenderError", "AK1: refuses to render without {måned}");
      }
      assertEq(
        [
          promise.RFB_PROMISE_TEMPLATE_IDS.has(tmpl.RFB_OUTREACH_V5_FOLLOWUP_TEMPLATE_ID),
          promise.RFB_PROMISE_TEMPLATE_IDS.has(tmpl.RFB_OUTREACH_V5_THIN_FOLLOWUP_TEMPLATE_ID),
          [...promise.RFB_PROMISE_TEMPLATE_IDS].sort(),
        ],
        [false, false, ["rfb-outreach-v4-followup", "rfb-outreach-v4-thin-followup"]],
        "AK1/AK3: v5 ids are not promise templates; RFB_PROMISE_TEMPLATE_IDS unchanged (I and L)",
      );
    }

    // ── AK2: the job builds every new second touch from v5 ─────────────────
    const now = new Date("2026-12-15T08:20:00.000Z");
    {
      freshDb();
      seed("v-0000-0002", "Ordinær Gård AS", "post@ordinaer.gard-test.no");
      firstTouch("v-0000-0002", "post@ordinaer.gard-test.no", "Har vi riktig info om Ordinær Gård?", "2026-10-01T08:20:00.000Z");
      seed("v-0000-0004", "Tynn Gård", "post@tynn.gard-test.no", { categories: '["honey"]' });
      firstTouch("v-0000-0004", "post@tynn.gard-test.no", "Spørsmål om varene til Tynn Gård", "2026-10-02T08:20:00.000Z");
      setEnv({ RFB_MARKETING_PLATFORM_ENABLED: "1", RFB_MARKETING_DAILY_CAP: "20", RFB_THIN_PROFILE_TEXT_ENABLED: "1" });

      const dry = await run(false, { now });
      const drySecond = dry.results.filter((r) => r.touch === "second");
      assertEq(
        drySecond.map((r) => [r.agent_id, r.status, r.template]).sort(),
        [
          ["v-0000-0002", "would_send", "rfb-outreach-v5-followup"],
          ["v-0000-0004", "would_send", "rfb-outreach-v5-thin-followup"],
        ],
        "AK2: dry run builds both second touches from the v5 texts",
      );
      assertEq(drySecond.some((r) => String(r.preview_text ?? "").includes(PROMISE_SENTENCE)), false, "AK2: no previewed second touch carries the promise");

      const t = makeTransport();
      const r = await run(true, { now, transport: t });
      const sent = r.results.filter((x) => x.status === "sent");
      assertEq(
        sent.map((x) => [x.agent_id, x.touch, x.template, x.threaded]).sort(),
        [
          ["v-0000-0002", "second", "rfb-outreach-v5-followup", true],
          ["v-0000-0004", "second", "rfb-outreach-v5-thin-followup", true],
        ],
        "AK2: apply run sends both second touches from v5, threaded",
      );
      assertEq(t.calls.length, 2, "AK2: two e-mails on the wire");
      assertEq(t.calls.some((c) => String(c.textContent).includes(PROMISE_SENTENCE)), false, "AK2: no sent e-mail contains «Jeg skriver ikke igjen om dette»");
      const wireOrd = t.calls.find((c) => c.to === "post@ordinaer.gard-test.no");
      const ordRow = sent.find((x) => x.agent_id === "v-0000-0002");
      assertEq(
        [wireOrd?.subject, wireOrd?.inReplyToMessageId, wireOrd?.from],
        ["Re: Har vi riktig info om Ordinær Gård?", "<first-v-0000-0002@mail.rettfrabonden.com>", "\"Daniel Fredriksen\" <kontakt@rettfrabonden.com>"],
        "AK2: subject, In-Reply-To and sender as text I",
      );
      assertEq(
        wireOrd?.textContent,
        fill(APPROVED_V5_LINES, { navn: "Ordinær Gård", måned: "i oktober", url: ordRow?.profile_url ?? "" }),
        "AK2: the wire body is the approved v5 text",
      );
      const ledgerTemplates = db
        .prepare(`SELECT agent_id, template FROM rfb_marketing_send_ledger WHERE touch = 'second' ORDER BY agent_id`)
        .all();
      assertEq(
        ledgerTemplates,
        [
          { agent_id: "v-0000-0002", template: "rfb-outreach-v5-followup" },
          { agent_id: "v-0000-0004", template: "rfb-outreach-v5-thin-followup" },
        ],
        "AK2: the ledger row records the v5 template id",
      );
      const crmTemplates = (db.prepare(`SELECT raw_metadata FROM crm_messages WHERE direction = 'out' ORDER BY rowid`).all() as Array<{ raw_metadata: string }>)
        .map((m) => JSON.parse(m.raw_metadata).template)
        .sort();
      assertEq(crmTemplates, ["rfb-outreach-v5-followup", "rfb-outreach-v5-thin-followup"], "AK2: the CRM rows record the v5 template id");

      // AK3 (end to end): after the v5 second touch, no promise, but no third touch either.
      assertEq(
        [promise.hasRfbPromiseGiven(db, "post@ordinaer.gard-test.no"), promise.hasRfbPromiseGiven(db, "post@tynn.gard-test.no")],
        [false, false],
        "AK3: v5 second touch → not promise_given",
      );
      // Move the second touch 90 days back (the gate's cooldown reads the wall
      // clock), so only the two-touch limit can hold these addresses. The first
      // touch has a fixed date, so it moves to 180 days back first: otherwise
      // «90 days ago» lands on that same date on one calendar day and breaks the
      // ledger's UNIQUE (day, recipient_email).
      db.exec(`UPDATE outreach_sent_log SET sent_at = datetime('now', '-180 days') WHERE notes = 'test:first'`);
      db.exec(
        `UPDATE rfb_marketing_send_ledger SET day = date('now', '-180 days'),
                reserved_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-180 days')
          WHERE touch = 'first'`,
      );
      db.exec(`UPDATE outreach_sent_log SET sent_at = datetime('now', '-90 days') WHERE notes != 'test:first'`);
      db.exec(`UPDATE crm_messages SET sent_at = datetime('now', '-90 days')`);
      db.exec(
        `UPDATE rfb_marketing_send_ledger SET day = date('now', '-90 days'),
                reserved_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-90 days'),
                updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-90 days')
          WHERE touch = 'second'`,
      );
      const later = new Date();
      const gateLater = aoc.computeOutreachCandidates(db, { mode: "second", cooldownDays: 60, limit: 100 }) as any;
      assertEq(
        [gateLater.count, gateLater.suppressed_counts?.max_two_touches, gateLater.suppressed_counts?.promise_given],
        [0, 2, 0],
        "AK3/B1: the gate holds both v5 addresses as max_two_touches (not promise_given)",
      );
      const t3 = makeTransport();
      const third = await run(true, { now: later, transport: t3 });
      assertEq(t3.calls.length, 0, "AK3: no third RFB e-mail after the v5 second touch");
      assertEq(
        third.results.filter((x) => x.touch === "second" && x.status !== "skipped").length,
        0,
        "AK3: the job builds no third touch",
      );
      // Defence in depth: the job's own per-candidate check holds them too.
      assertEq(
        [
          daily.rfbAlreadyHadTwoTouches(db, "post@ordinaer.gard-test.no", "v-0000-0002"),
          daily.rfbAlreadyHadTwoTouches(db, "post@tynn.gard-test.no", "v-0000-0004"),
          daily.RFB_MAX_TWO_TOUCHES_REASON,
        ],
        [true, true, "max_two_touches"],
        "AK3: the job-side check (shared helper) holds both addresses",
      );
    }

    // ── AK3: the promise rule per source ───────────────────────────────────
    {
      freshDb();
      const addrs = {
        i: "post@tekst-i.pg-test.no",
        l: "post@tekst-l.pg-test.no",
        legacyLedger: "post@legacy.pg-test.no",
        legacyUnknown: "post@legacy-unknown.pg-test.no",
        v4Ledger: "post@v4-ledger.pg-test.no",
        v5: "post@v5.pg-test.no",
        v5Thin: "post@v5-thin.pg-test.no",
        first: "post@first.pg-test.no",
      };
      for (const [k, email] of Object.entries(addrs)) seed(`pg-${k}`, `Gard ${k}`, email);
      templatedSend("pg-i", addrs.i, tmpl.RFB_OUTREACH_TEMPLATE_ID, 200);
      templatedSend("pg-i", addrs.i, tmpl.RFB_OUTREACH_FOLLOWUP_TEMPLATE_ID, 100);
      templatedSend("pg-l", addrs.l, tmpl.RFB_OUTREACH_THIN_TEMPLATE_ID, 200);
      templatedSend("pg-l", addrs.l, tmpl.RFB_OUTREACH_THIN_FOLLOWUP_TEMPLATE_ID, 100);
      // Pre-switch ledger rows: no template recorded.
      ledgerSecond("pg-legacyLedger", addrs.legacyLedger, "sent", null, 100);
      ledgerSecond("pg-legacyUnknown", addrs.legacyUnknown, "unknown", null, 100);
      ledgerSecond("pg-v4Ledger", addrs.v4Ledger, "sent", tmpl.RFB_OUTREACH_FOLLOWUP_TEMPLATE_ID, 100);
      // After the switch: the v5 second touch (CRM row + ledger row both say v5).
      templatedSend("pg-v5", addrs.v5, tmpl.RFB_OUTREACH_TEMPLATE_ID, 200);
      templatedSend("pg-v5", addrs.v5, tmpl.RFB_OUTREACH_V5_FOLLOWUP_TEMPLATE_ID, 100);
      ledgerSecond("pg-v5", addrs.v5, "sent", tmpl.RFB_OUTREACH_V5_FOLLOWUP_TEMPLATE_ID, 100);
      ledgerSecond("pg-v5Thin", addrs.v5Thin, "unknown", tmpl.RFB_OUTREACH_V5_THIN_FOLLOWUP_TEMPLATE_ID, 100);
      templatedSend("pg-first", addrs.first, tmpl.RFB_OUTREACH_TEMPLATE_ID, 100);

      const expected: Record<string, boolean> = {
        i: true,
        l: true,
        legacyLedger: true,
        legacyUnknown: true,
        v4Ledger: true,
        v5: false,
        v5Thin: false,
        first: false,
      };
      const single = Object.fromEntries(Object.entries(addrs).map(([k, e]) => [k, promise.hasRfbPromiseGiven(db, e)]));
      assertEq(single, expected, "AK3: hasRfbPromiseGiven — I/L (CRM) and pre-switch ledger rows yes; v5 no");
      const set = promise.loadRfbPromiseGivenEmails(db);
      const bulk = Object.fromEntries(Object.entries(addrs).map(([k, e]) => [k, set.has(e)]));
      assertEq(bulk, expected, "AK3: loadRfbPromiseGivenEmails agrees with the single-address form");

      // The gate: promise_given counts exactly the five promised addresses.
      const gate = aoc.computeOutreachCandidates(db, { mode: "second", cooldownDays: 60, limit: 100 });
      assertEq((gate as any).suppressed_counts?.promise_given, 5, "AK3: gate suppressed_counts.promise_given = 5 (v5 not counted)");

      // Two-touch limit holds the v5 addresses anyway (the job's own check).
      assertEq(
        [
          daily.rfbAlreadyHadTwoTouches(db, addrs.v5, "pg-v5"),
          daily.rfbAlreadyHadTwoTouches(db, addrs.v5Thin, "pg-v5Thin"),
          daily.rfbAlreadyHadTwoTouches(db, addrs.first, "pg-first"),
        ],
        [true, true, false],
        "AK3: v5 addresses are held by the two-touch limit; a first-touch-only address is not",
      );

      // N1: compose refuses a cold (claude) RFB send to a held address —
      // v5 (ledger second 'sent' + two RFB sent-log rows) and v5Thin (ledger
      // second 'unknown' only). Daniel's manual send is not held by this rule.
      const wire: unknown[] = [];
      const sendRaw = async (o: any) => {
        wire.push(o);
        return { success: true, messageId: `stub-n1-${wire.length}` };
      };
      const composeBase = {
        to: addrs.v5,
        contactName: "Gard",
        subject: "Hei",
        bodyText: "Hei.",
        intent: "resend_send",
        category: "marketing",
        createdBy: "claude",
        vertical: "rfb",
      };
      setEnv({ OUTREACH_COOLDOWN_DAYS: "60", OUTREACH_MAX_PER_DAY: "50" });
      const capBefore = (db.prepare(`SELECT COUNT(*) AS n FROM outreach_daily_send_cap`).get() as { n: number }).n;
      const n1a = await crm.executeCompose(composeBase, { sendRaw });
      const n1b = await crm.executeCompose({ ...composeBase, to: addrs.v5Thin, force: true }, { sendRaw });
      assertEq(
        [n1a.httpStatus, n1a.body.error, n1a.delivery, n1b.httpStatus, n1b.body.error],
        [409, "max_two_touches", "not_sent", 409, "max_two_touches"],
        "N1: claude compose to a two-touch address -> 409 max_two_touches (force does not override)",
      );
      assertEq(
        [wire.length, (db.prepare(`SELECT COUNT(*) AS n FROM outreach_daily_send_cap`).get() as { n: number }).n],
        [0, capBefore],
        "N1: nothing on the wire, no daily-cap slot reserved",
      );
      const n1c = await crm.executeCompose({ ...composeBase, to: addrs.first }, { sendRaw });
      const n1d = await crm.executeCompose({ ...composeBase, createdBy: "daniel", force: true }, { sendRaw });
      assertEq(
        [n1c.body?.error === "max_two_touches", n1d.body?.error === "max_two_touches"],
        [false, false],
        "N1: a first-touch-only address, and Daniel's manual send, are not held by max_two_touches",
      );
      // A 'reserved' second-touch row (the job's own in-flight reservation)
      // does not make compose refuse; the job/gate form does count it.
      const reservedAddr = "post@reserved.pg-test.no";
      seed("pg-reserved", "Gard reserved", reservedAddr);
      templatedSend("pg-reserved", reservedAddr, tmpl.RFB_OUTREACH_TEMPLATE_ID, 100);
      ledgerSecond("pg-reserved", reservedAddr, "reserved", tmpl.RFB_OUTREACH_V5_FOLLOWUP_TEMPLATE_ID, 0);
      assertEq(
        [
          twoTouch.rfbAlreadyHadTwoTouches(db, reservedAddr, "pg-reserved"),
          twoTouch.rfbAlreadyHadTwoTouches(db, reservedAddr, null, { countReserved: false }),
        ],
        [true, false],
        "N1: 'reserved' counts for the job/gate, not for compose (the job reserves before compose)",
      );
      setEnv({});

      // Mutant: the ledger leg as it was before this change (no template
      // clause). It must count the v5 addresses as promised — so the
      // assertions above (v5 → false) fail on that mutant.
      const mutant = new Set(
        (db
          .prepare(
            `SELECT LOWER(l.recipient_email) AS email FROM rfb_marketing_send_ledger l
              WHERE l.touch = 'second' AND l.status IN ('sent', 'unknown')`,
          )
          .all() as Array<{ email: string }>).map((r) => r.email),
      );
      assertEq(
        [mutant.has(addrs.v5), mutant.has(addrs.v5Thin), set.has(addrs.v5Thin)],
        [true, true, false],
        "AK3 mutant: a ledger leg without the template clause would mark v5 as promise_given; the rule does not",
      );

      // A ledger table without the template column (pre-migration shape):
      // every second touch counts, as before.
      const legacy = new Database(":memory:");
      legacy.exec(`
        CREATE TABLE outreach_sent_log (recipient_email TEXT, message_id TEXT);
        CREATE TABLE crm_messages (id TEXT, direction TEXT, raw_metadata TEXT);
        CREATE TABLE rfb_marketing_send_ledger (recipient_email TEXT, touch TEXT, status TEXT);
        INSERT INTO rfb_marketing_send_ledger VALUES ('Old@Ledger.pg-test.no', 'second', 'sent');
      `);
      assertEq(
        [promise.hasRfbPromiseGiven(legacy as any, "old@ledger.pg-test.no"), [...promise.loadRfbPromiseGivenEmails(legacy as any)]],
        [true, ["old@ledger.pg-test.no"]],
        "AK3: a ledger without the template column counts every second touch (pre-switch)",
      );
      legacy.close();
    }

    // ── B1: held addresses do not crowd out real second touches ────────────
    // 105 producers that already had their v5 second touch (ledger only —
    // one sent-log row each, from the first touch 200 days ago) sort FIRST
    // (oldest contact) and outnumber the job's fetch limit (100). Three real
    // second-touch candidates (first touch 70 days ago) must still be returned
    // within the limit, and the job must reach them.
    {
      freshDb();
      const HELD = 105;
      const insHeld = () => {
        for (let i = 0; i < HELD; i++) {
          const id = `held-${String(i).padStart(4, "0")}`;
          const email = `post@${id}.gard-test.no`;
          seed(id, `Holdt Gård ${i}`, email);
          firstTouch(id, email, `Har vi riktig info om Holdt Gård ${i}?`, "2026-05-01T08:20:00.000Z");
          db.prepare(`UPDATE outreach_sent_log SET sent_at = datetime('now', '-200 days') WHERE agent_id = ?`).run(id);
          ledgerSecond(id, email, "sent", tmpl.RFB_OUTREACH_V5_FOLLOWUP_TEMPLATE_ID, 100);
        }
      };
      db.transaction(insHeld)();
      const legit = ["ok-0000-0002", "ok-0000-0004", "ok-0000-0006"];
      for (const id of legit) {
        const email = `post@${id}.gard-test.no`;
        seed(id, `Ekte Gård ${id}`, email);
        firstTouch(id, email, `Har vi riktig info om Ekte Gård ${id}?`, "2026-10-01T08:20:00.000Z");
        db.prepare(`UPDATE outreach_sent_log SET sent_at = datetime('now', '-70 days') WHERE agent_id = ?`).run(id);
      }
      const limit = daily.RFB_MARKETING_CANDIDATE_FETCH_LIMIT;
      const gate = aoc.computeOutreachCandidates(db, { mode: "second", cooldownDays: 60, limit }) as any;
      assertEq(
        [gate.count, (gate.candidates as Array<{ agent_id: string }>).map((c) => c.agent_id).sort(), gate.suppressed_counts?.max_two_touches],
        [3, legit, HELD],
        `B1: gate mode=second (limit ${limit}) returns the 3 real second touches; ${HELD} held as max_two_touches`,
      );
      assertEq(gate.suppressed_counts?.promise_given, 0, "B1: the held v5 addresses are not promise_given");
      const firstMode = aoc.computeOutreachCandidates(db, { mode: "first", cooldownDays: 60, limit }) as any;
      assertEq(firstMode.suppressed_counts?.max_two_touches, 0, "B1: mode=first never counts max_two_touches");

      // Sent-log leg alone: two RFB rows for an address, no ledger row.
      const oslOnly = "post@osl-only.gard-test.no";
      seed("osl-only", "OSL Gård", oslOnly);
      db.prepare(
        `INSERT INTO outreach_sent_log (agent_id, recipient_email, sent_at, channel, notes, vertical_id)
         VALUES ('osl-only', ?, datetime('now', '-300 days'), 'email', 'manual', 'rfb'),
                ('osl-only', ?, datetime('now', '-200 days'), 'email', 'manual', 'rfb')`,
      ).run(oslOnly, oslOnly.toUpperCase());
      const gate2 = aoc.computeOutreachCandidates(db, { mode: "second", cooldownDays: 60, limit }) as any;
      assertEq(
        [gate2.count, gate2.suppressed_counts?.max_two_touches, twoTouch.loadRfbTwoTouchHeld(db).has(` ${oslOnly.toUpperCase()} `, "x")],
        [3, HELD + 1, true],
        "B1: two RFB sent-log rows (case-insensitive) hold the address in the gate",
      );

      // The job: its fetch limit reaches the real second touches.
      setEnv({ RFB_MARKETING_PLATFORM_ENABLED: "1", RFB_MARKETING_DAILY_CAP: "20" });
      const dry = await run(false, { now: new Date() });
      assertEq(
        dry.results
          .filter((r) => r.touch === "second" && r.status === "would_send")
          .map((r) => r.agent_id)
          .sort(),
        legit,
        "B1: the job (dry run) would send the 3 real second touches despite 106 held addresses",
      );
      setEnv({});
    }

    // ── migration: the column is added to an existing ledger ───────────────
    {
      const old = new Database(":memory:");
      old.pragma("foreign_keys = OFF");
      old.exec(`
        CREATE TABLE rfb_marketing_send_ledger (
          id INTEGER PRIMARY KEY AUTOINCREMENT, day TEXT NOT NULL, run_id TEXT NOT NULL, agent_id TEXT NOT NULL,
          recipient_email TEXT NOT NULL, touch TEXT NOT NULL, subject_variant TEXT,
          status TEXT NOT NULL DEFAULT 'reserved' CHECK (status IN ('reserved', 'sent', 'unknown', 'refused', 'failed')),
          reserved_at TEXT NOT NULL, updated_at TEXT, http_status INTEGER, thread_id TEXT, outbox_id TEXT,
          message_id TEXT, error TEXT, UNIQUE (day, recipient_email))`);
      old.exec(`INSERT INTO rfb_marketing_send_ledger (day, run_id, agent_id, recipient_email, touch, status, reserved_at)
                VALUES ('2026-12-13', 'r', 'a', 'old@x.no', 'second', 'sent', '2026-12-13T08:00:00Z')`);
      initMod.__setDbForTesting(old as any);
      initMod.__initSchemaForTesting(old as any);
      const cols = (old.prepare(`PRAGMA table_info(rfb_marketing_send_ledger)`).all() as Array<{ name: string }>).map((c) => c.name);
      const row = old.prepare(`SELECT template FROM rfb_marketing_send_ledger WHERE recipient_email = 'old@x.no'`).get() as { template: string | null };
      assertEq([cols.includes("template"), row.template], [true, null], "migration: template column added, existing row NULL");
      assertEq(promise.hasRfbPromiseGiven(old as any, "old@x.no"), true, "migration: the pre-switch row still counts as promise_given");
      old.close();
    }
  } catch (err) {
    failed++;
    failures.push(`rfb-outreach-v5-followup: unexpected error: ${err instanceof Error ? err.stack || err.message : String(err)}`);
  } finally {
    restoreAboutJudges();
    daily.__setRfbMarketingRefreshFetchForTesting(null);
    for (const k of ENV_KEYS) {
      if (prevEnv[k] === undefined) delete process.env[k];
      else process.env[k] = prevEnv[k];
    }
    if (prevDb) initMod.__setDbForTesting(prevDb);
  }
  return { passed, failed, failures };
}

if (require.main === module) {
  runRfbOutreachV5FollowupTests({ log: true }).then((r) => {
    console.log(`\n${r.passed} passed, ${r.failed} failed`);
    for (const f of r.failures) console.log(f);
    process.exit(r.failed > 0 ? 1 : 0);
  });
}
