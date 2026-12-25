/**
 * rfb-thin-profile-text.test.ts — dev-request 2026-11-29-rfb-tynn-profil-egen-
 * tekst-i-stedet-for-hold (L4, Daniel 2026-11-29). With RFB_THIN_PROFILE_TEXT_
 * ENABLED on, a cold-outreach candidate held back ONLY by generic_products_only
 * and/or categories_not_corroborated gets text K (first contact) or L (second
 * contact, in the first mail's thread like text I) instead of being held.
 *
 *   AK1: held only by generic_products_only → text K with the flag on; held
 *        with the flag off (default).
 *   AK2: second contact held only by categories_not_corroborated → text L as a
 *        reply in the same thread.
 *   AK3: the K and L bodies in code equal the approved blocks byte for byte,
 *        except the fields ({navn}, {N}, {url}, {måned}). The fixture below is
 *        copied verbatim from A2A marketing-drafts/2026-11-29-utkast-rfb-
 *        tekst-tynn-profil.md (sections K and L).
 *   AK4: a thin candidate that is also blocklisted, or that got the promise
 *        («Jeg skriver ikke igjen om dette» — text I or text L), gets nothing.
 *   Plus: a data-quality reason PLUS any other reason stays held; the about-
 *   text check still holds; the daily cap is unchanged; claims count per
 *   template; a profile that gets evidence at the pre-send refresh gets text
 *   H again; the HTTP gate body is unchanged.
 *
 * Two ways to run:
 *   1. Standalone:  npx tsx src/services/rfb-thin-profile-text.test.ts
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
const APPROVED_K_LINES = [
  "Hei,",
  "",
  "Jeg har ett spørsmål om {navn}: hva selger dere? Jeg heter Daniel Fredriksen og driver Rett fra Bonden, en gratis oversikt over mer enn {N} norske matprodusenter. Dere står der allerede:",
  "",
  "{url}",
  "",
  "Jeg er usikker på om vi har fått med de riktige varene, og jeg vil ikke gjette. Svar gjerne med to eller tre linjer om hva dere selger og hvor folk kan kjøpe det, så retter jeg siden. Er noe annet feil, retter jeg det også.",
  "",
  "Grunnen til at jeg gjør dette, er at mange nå spør ChatGPT og lignende tjenester om hvor de kan kjøpe lokal mat. Små produsenter kommer ofte ikke med i svarene, fordi informasjonen om dem er spredt eller gammel. Rett fra Bonden samler den og setter den opp slik at disse tjenestene kan lese den. Det erstatter ikke nettsiden deres, men gjør at dere blir funnet der folk nå spør.",
  "",
  "Det koster ingenting å stå der, og dere binder dere ikke til noe. Vil dere styre siden selv, svarer dere bare på denne e-posten, så hjelper jeg dere med å ta den over.",
  "",
  "Vil dere ikke være med, svarer dere bare «fjern», så tar jeg siden ned innen et døgn.",
  "",
  "Vennlig hilsen",
  "Daniel Fredriksen",
  "Rett fra Bonden",
  "905 737 34",
  "",
  "Slik behandler jeg opplysningene: https://rettfrabonden.com/personvern",
];
const APPROVED_L_LINES = [
  "Hei igjen,",
  "",
  "Jeg skrev til dere {måned} om {navn} på Rett fra Bonden. Vi har lite om varene deres der. Det holder med én linje: hva selger dere?",
  "",
  "{url}",
  "",
  "Det er gratis å stå der. Vil dere ikke være med, svarer dere «fjern». Jeg skriver ikke igjen om dette.",
  "",
  "Vennlig hilsen",
  "Daniel Fredriksen",
  "",
  "Slik behandler jeg opplysningene: https://rettfrabonden.com/personvern",
];

function fill(lines: string[], fields: Record<string, string>): string {
  return lines
    .map((l) => l.replace(/\{(navn|N|url|måned)\}/g, (_m, k: string) => fields[k]))
    .join("\n");
}

const GOOD_ABOUT =
  "Vi driver en liten gård i Valdres med sau og bier, og selger lammekjøtt, honning og ull direkte fra gården hele året.";
const GENERIC_PRODUCTS = JSON.stringify([
  { name: "Kjøtt", category: "other", seasonal: false },
  { name: "Honning", category: "other", seasonal: false },
]);
const REAL_PRODUCTS = JSON.stringify([
  { name: "Lammeskank fra Valdres", category: "meat", seasonal: false },
  { name: "Lynghonning 250 g", category: "honey", seasonal: false },
]);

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

export async function runRfbThinProfileTextTests(opts: { log?: boolean } = {}): Promise<TestSummary> {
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
  const blocklist = require("./blocklist-service") as typeof import("./blocklist-service");
  const aoc = require("../routes/admin-outreach-candidates") as typeof import("../routes/admin-outreach-candidates");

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

  function seed(
    id: string,
    name: string,
    email: string,
    o: { products?: string; categories?: string; about?: string; fieldProvenance?: string; priorSendDaysAgo?: number } = {},
  ): void {
    eligibleSeq += 1;
    db.prepare(
      `INSERT INTO agents (id, name, description, provider, contact_email, url, role, api_key, categories)
       VALUES (?, ?, 'Gård', 'test', ?, ?, 'producer', ?, ?)`,
    ).run(id, name, email, `https://${id}.gard-test.no`, `key-${id}`, o.categories ?? "[]");
    db.prepare(
      `INSERT INTO agent_knowledge
         (agent_id, email, about, products, field_provenance, verification_status, enrichment_status,
          url_last_status, url_last_probed, outreach_eligible_at)
       VALUES (?, ?, ?, ?, ?, 'verified', 'rich', 200, datetime('now'), ?)`,
    ).run(
      id,
      email,
      o.about ?? GOOD_ABOUT,
      o.products ?? "[]",
      o.fieldProvenance ?? "{}",
      `2026-01-01 00:00:${String(eligibleSeq % 60).padStart(2, "0")}`,
    );
    if (o.priorSendDaysAgo) {
      db.prepare(
        `INSERT INTO outreach_sent_log (agent_id, recipient_email, sent_at, channel, message_id, notes, vertical_id)
         VALUES (?, ?, datetime('now', ?), 'email', ?, 'test:prior', 'rfb')`,
      ).run(id, email.toLowerCase(), `-${o.priorSendDaysAgo} days`, `prior-${id}`);
    }
  }

  /** A prior cold send carrying a template in the CRM row (the promise rule reads it). */
  function priorTemplatedSend(id: string, email: string, template: string, daysAgo: number): void {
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
    throw Object.assign(new Error("network disabled in rfb-thin-profile-text tests"), { name: "TimeoutError" });
  }) as unknown as typeof fetch;
  daily.__setRfbMarketingRefreshFetchForTesting(noNetworkFetch);

  async function run(
    apply: boolean,
    o: { now?: Date; transport?: ReturnType<typeof makeTransport>; homepageRefresh?: any } = {},
  ) {
    return daily.runRfbMarketingDaily({
      apply,
      trigger: "manual",
      now: o.now ?? new Date(),
      deps: { sendRaw: o.transport?.sendRaw, healthProbe: healthy, ...(o.homepageRefresh ? { homepageRefresh: o.homepageRefresh } : {}) },
    });
  }
  function claimsOf(): any[] {
    const row = db
      .prepare(`SELECT claims FROM runs WHERE agent = ? ORDER BY rowid DESC LIMIT 1`)
      .get(daily.RFB_MARKETING_DAILY_AGENT) as { claims: string } | undefined;
    return row ? JSON.parse(row.claims) : [];
  }

  try {
    // ── AK3: the text in code equals the approved blocks (pure) ────────────
    {
      const input = {
        agentId: "a-0000-0002", // even → subject A
        producerName: "Tynnli Gård AS, Voss",
        profileUrl: "https://rettfrabonden.com/produsent/tynnli-gard",
        producerCountTotal: 1743,
      };
      const k = tmpl.renderRfbOutreachThinEmail(input);
      assertEq(
        k.text,
        fill(APPROVED_K_LINES, { navn: "Tynnli Gård", N: "1 700", url: input.profileUrl }),
        "AK3: text K equals the approved block byte for byte (fields filled)",
      );
      assertEq([k.template, k.variant, k.subject], ["rfb-outreach-v4-thin", "A", "Har vi riktig info om Tynnli Gård?"], "AK3: K template id + subject A as v4");
      const kB = tmpl.renderRfbOutreachThinEmail({ ...input, agentId: "a-0000-0003" });
      assertEq([kB.variant, kB.subject], ["B", "Spørsmål om varene til Tynnli Gård"], "AK3: K subject B as v4");

      const l = tmpl.renderRfbOutreachThinFollowup({ ...input, monthPhrase: "i august", firstSubject: "Spørsmål om varene til Tynnli Gård" });
      assertEq(
        l.text,
        fill(APPROVED_L_LINES, { navn: "Tynnli Gård", måned: "i august", url: input.profileUrl }),
        "AK3: text L equals the approved block byte for byte (fields filled)",
      );
      assertEq([l.template, l.subject], ["rfb-outreach-v4-thin-followup", "Re: Spørsmål om varene til Tynnli Gård"], "AK3: L template id + Re: <first subject>");
      const lNew = tmpl.renderRfbOutreachThinFollowup({ ...input, monthPhrase: "i august" });
      assertEq(lNew.subject, "Har vi riktig info om Tynnli Gård?", "AK3: L without a known first mail → new mail, subject A");
      assertEq(
        [tmpl.RFB_OUTREACH_THIN_TEMPLATE_ID, tmpl.RFB_OUTREACH_THIN_FOLLOWUP_TEMPLATE_ID],
        ["rfb-outreach-v4-thin", "rfb-outreach-v4-thin-followup"],
        "AK3: own template ids",
      );
      let threw = "";
      try {
        tmpl.renderRfbOutreachThinFollowup({ ...input });
      } catch (err) {
        threw = (err as Error).name;
      }
      assertEq(threw, "RfbOutreachRenderError", "AK3: L refuses to render without {måned}");
      assertEq(
        promise.RFB_PROMISE_TEMPLATE_IDS.has(tmpl.RFB_OUTREACH_THIN_FOLLOWUP_TEMPLATE_ID),
        true,
        "AK3: L carries the promise sentence → registered as a promise template",
      );
      assertEq(promise.RFB_PROMISE_TEMPLATE_IDS.has(tmpl.RFB_OUTREACH_THIN_TEMPLATE_ID), false, "AK3: K carries no promise");
    }

    // ── flag parsing ──
    setEnv({});
    assertEq(daily.isRfbThinProfileTextEnabled(), false, "f1: RFB_THIN_PROFILE_TEXT_ENABLED defaults OFF");
    setEnv({ RFB_THIN_PROFILE_TEXT_ENABLED: "1" });
    assertEq(daily.isRfbThinProfileTextEnabled(), true, "f2: '1' turns it on");
    setEnv({ RFB_THIN_PROFILE_TEXT_ENABLED: "false" });
    assertEq(daily.isRfbThinProfileTextEnabled(), false, "f3: 'false' stays off");

    // ── AK1: generic_products_only, first contact ──────────────────────────
    const seedAk1 = (): void => {
      freshDb();
      seed("tp-generic", "Generisk Gård", "post@generisk.gard-test.no", { products: GENERIC_PRODUCTS });
    };
    {
      seedAk1();
      setEnv({ RFB_MARKETING_PLATFORM_ENABLED: "1", RFB_MARKETING_DAILY_CAP: "20" });
      const t = makeTransport();
      const r = await run(true, { transport: t });
      assertEq(t.calls.length, 0, "AK1: flag off → nothing sent");
      assertEq(r.results.length, 0, "AK1: flag off → not a candidate");
      assertEq(
        r.held_for_reenrichment.map((h) => [h.agent_id, h.reason]),
        [["tp-generic", "generic_products_only"]],
        "AK1: flag off → held for re-enrichment as before",
      );
      assertEq(claimsOf().some((c) => c?.meta?.kind === "rfb_marketing_sent_by_template"), false, "AK1: flag off → claims unchanged (no per-template claim)");
      assertEq(r.thin_profile_text_enabled, false, "AK1: report says the flag is off");
    }
    {
      seedAk1();
      setEnv({ RFB_MARKETING_PLATFORM_ENABLED: "1", RFB_MARKETING_DAILY_CAP: "20", RFB_THIN_PROFILE_TEXT_ENABLED: "1" });
      const t = makeTransport();
      const r = await run(true, { transport: t });
      assertEq(t.calls.length, 1, "AK1: flag on → one e-mail");
      const row = r.results[0];
      assertEq([row?.status, row?.touch, row?.template, row?.data_quality_reasons], ["sent", "first", "rfb-outreach-v4-thin", ["generic_products_only"]], "AK1: flag on → text K, first contact");
      const expected = tmpl.renderRfbOutreachThinEmail({
        agentId: "tp-generic",
        producerName: "Generisk Gård",
        profileUrl: row?.profile_url ?? "",
        producerCountTotal: r.social_proof?.producer_count ?? 0,
      });
      assertEq(t.calls[0]?.textContent, expected.text, "AK1: the wire body is text K");
      assertEq(t.calls[0]?.subject, expected.subject, "AK1: subject as v4 (A/B split)");
      assertEq(t.calls[0]?.from, "\"Daniel Fredriksen\" <kontakt@rettfrabonden.com>", "AK1: sender as v4");
      const meta = db.prepare(`SELECT raw_metadata FROM crm_messages WHERE direction = 'out' ORDER BY rowid DESC LIMIT 1`).get() as { raw_metadata: string };
      assertEq(JSON.parse(meta.raw_metadata).template, "rfb-outreach-v4-thin", "AK1: the CRM row records the K template id");
      const byTemplate = claimsOf().find((c) => c?.meta?.kind === "rfb_marketing_sent_by_template");
      assertEq(
        [byTemplate?.value, byTemplate?.meta?.by_template],
        [1, { "rfb-outreach-v4": 0, "rfb-outreach-v4-followup": 0, "rfb-outreach-v4-thin": 1, "rfb-outreach-v4-thin-followup": 0, "rfb-outreach-v5-followup": 0, "rfb-outreach-v5-thin-followup": 0 }],
        "AK1: the run's claims count sends per template",
      );
      assertEq(r.summary.by_template, { "rfb-outreach-v4-thin": 1 }, "AK1: report summary per template");

      // The HTTP route never admits thin profiles and its body is unchanged.
      const http = aoc.computeOutreachCandidates(db, { mode: "first", cooldownDays: 60, limit: 100 });
      assertEq(http.candidates.some((c) => "data_quality_reasons" in c), false, "g1: gate without the option → no data_quality_reasons key");
    }

    // ── AK2: categories_not_corroborated, second contact, threaded ─────────
    {
      freshDb();
      seed("t-0000-0002", "Kategorigård AS, Voss", "post@kategori.gard-test.no", { categories: '["honey"]', priorSendDaysAgo: 70 });
      db.prepare(`UPDATE outreach_sent_log SET sent_at = '2026-08-12 08:20:00' WHERE agent_id = ?`).run("t-0000-0002");
      db.prepare(`INSERT INTO crm_threads (id, contact_id, subject, category, vertical_id) VALUES ('compose-first-1', 'c-first', 'Spørsmål om varene til Kategorigård', 'marketing', 'rfb')`).run();
      db.prepare(
        `INSERT INTO rfb_marketing_send_ledger (day, run_id, agent_id, recipient_email, touch, subject_variant, status, reserved_at, thread_id, message_id)
         VALUES ('2026-08-12', 'run-first', 't-0000-0002', 'post@kategori.gard-test.no', 'first', 'B', 'sent', '2026-08-12T08:20:00.000Z', 'compose-first-1', '<first-mail-1@mail.rettfrabonden.com>')`,
      ).run();
      const now = new Date("2026-10-27T08:20:00.000Z");
      setEnv({ RFB_MARKETING_PLATFORM_ENABLED: "1", RFB_MARKETING_DAILY_CAP: "20" });
      const off = await run(false, { now });
      assertEq(off.results.length, 0, "AK2: flag off → the second contact is held");
      setEnv({ RFB_MARKETING_PLATFORM_ENABLED: "1", RFB_MARKETING_DAILY_CAP: "20", RFB_THIN_PROFILE_TEXT_ENABLED: "1" });
      const t = makeTransport();
      const r = await run(true, { transport: t, now });
      const row = r.results[0];
      assertEq(
        [row?.status, row?.touch, row?.template, row?.threaded, row?.data_quality_reasons],
        ["sent", "second", "rfb-outreach-v5-thin-followup", true, ["categories_not_corroborated"]],
        "AK2: flag on → thin second contact (v5 since 2026-12-13, replaces L), threaded",
      );
      assertEq(t.calls[0]?.inReplyToMessageId, "<first-mail-1@mail.rettfrabonden.com>", "AK2: In-Reply-To points at the first mail");
      assertEq(t.calls[0]?.subject, "Re: Spørsmål om varene til Kategorigård", "AK2: subject «Re: <first subject>»");
      assertEq(
        t.calls[0]?.textContent,
        tmpl.renderRfbOutreachV5ThinFollowup({
          agentId: "t-0000-0002",
          producerName: "Kategorigård AS, Voss",
          profileUrl: row?.profile_url ?? "",
          producerCountTotal: 0,
          monthPhrase: "i august",
          firstSubject: null,
        }).text,
        "AK2: the wire body is the v5 thin second contact (no promise)",
      );
      assertEq(promise.hasRfbPromiseGiven(db, "post@kategori.gard-test.no"), false, "AK2: the v5 thin second contact is not a promise template");
      const again = aoc.computeOutreachCandidates(db, { mode: "second", cooldownDays: 1, limit: 100, admitDataQualityOnly: true });
      assertEq(again.candidates.map((c) => c.agent_id), [], "AK2: no further contact after the second touch (two-touch limit), even with the option");
    }

    // ── AK4: blocklisted / promise given → nothing ─────────────────────────
    {
      freshDb();
      seed("tp-blocked", "Sperret Gård", "post@sperret.gard-test.no", { products: GENERIC_PRODUCTS });
      seed("tp-promised-i", "Lovet Gård", "post@lovet.gard-test.no", { categories: '["honey"]' });
      priorTemplatedSend("tp-promised-i", "post@lovet.gard-test.no", tmpl.RFB_OUTREACH_TEMPLATE_ID, 160);
      seed("tp-promised-l", "Lovet To Gård", "post@lovet2.gard-test.no", { categories: '["honey"]' });
      priorTemplatedSend("tp-promised-l", "post@lovet2.gard-test.no", tmpl.RFB_OUTREACH_THIN_TEMPLATE_ID, 160);
      // Control: before the block / the promise, all three are thin-only candidates.
      const ctl1 = aoc.computeOutreachCandidates(db, { mode: "first", cooldownDays: 60, limit: 100, admitDataQualityOnly: true });
      const ctl2 = aoc.computeOutreachCandidates(db, { mode: "second", cooldownDays: 60, limit: 100, admitDataQualityOnly: true });
      assertEq(
        [ctl1.candidates.map((c) => c.agent_id), ctl2.candidates.map((c) => c.agent_id).sort()],
        [["tp-blocked"], ["tp-promised-i", "tp-promised-l"]],
        "AK4 control: without block/promise they would be thin candidates",
      );
      blocklist.add({ email: "post@sperret.gard-test.no", reason: "test: fjern" });
      // The promise: text I to one, text L to the other.
      db.prepare(`DELETE FROM outreach_sent_log WHERE agent_id IN ('tp-promised-i', 'tp-promised-l')`).run();
      db.prepare(`DELETE FROM crm_messages WHERE thread_id IN ('t-tp-promised-i', 't-tp-promised-l')`).run();
      priorTemplatedSend("tp-promised-i", "post@lovet.gard-test.no", tmpl.RFB_OUTREACH_FOLLOWUP_TEMPLATE_ID, 100);
      priorTemplatedSend("tp-promised-l", "post@lovet2.gard-test.no", tmpl.RFB_OUTREACH_THIN_FOLLOWUP_TEMPLATE_ID, 100);
      setEnv({ RFB_MARKETING_PLATFORM_ENABLED: "1", RFB_MARKETING_DAILY_CAP: "20", RFB_THIN_PROFILE_TEXT_ENABLED: "1" });
      const t = makeTransport();
      const r = await run(true, { transport: t });
      assertEq(t.calls.length, 0, "AK4: blocklisted / promise given (I or L) → nothing sent");
      assertEq(r.results.map((x) => x.agent_id), [], "AK4: none of them is a candidate");
    }

    // ── a data-quality reason PLUS another reason stays held ───────────────
    {
      freshDb();
      seed("tp-plus-unverified", "Annen Grunn Gård", "post@annen.gard-test.no", {
        products: GENERIC_PRODUCTS,
        fieldProvenance: JSON.stringify({ website_ownership: { status: "unverified" } }),
      });
      seed("tp-plus-replied", "Svart Gård", "post@svart.gard-test.no", { categories: '["honey"]' });
      db.prepare(`INSERT INTO crm_contacts (id, type, agent_id, email, name) VALUES ('c-svart', 'producer', 'tp-plus-replied', 'post@svart.gard-test.no', 'Svart')`).run();
      db.prepare(`INSERT INTO crm_threads (id, contact_id, subject, category) VALUES ('t-svart', 'c-svart', 's', 'innkommende')`).run();
      db.prepare(
        `INSERT INTO crm_messages (id, thread_id, direction, from_email, to_emails, subject, body_text, sent_at, delivery_status)
         VALUES ('m-svart', 't-svart', 'in', 'post@svart.gard-test.no', '[]', 's', 'b', datetime('now'), 'sent')`,
      ).run();
      seed("tp-thin-short-about", "Kort Gård", "post@kort.gard-test.no", {
        products: GENERIC_PRODUCTS,
        about: "We are a small family farm selling lamb and honey directly to customers all year round, welcome.",
      });
      setEnv({ RFB_MARKETING_PLATFORM_ENABLED: "1", RFB_MARKETING_DAILY_CAP: "20", RFB_THIN_PROFILE_TEXT_ENABLED: "1" });
      const t = makeTransport();
      const r = await run(true, { transport: t });
      assertEq(t.calls.length, 0, "x1: data-quality reason + another reason (website unverified / replied) → held; about text not Norwegian → held");
      assertEq(
        r.results.map((x) => [x.agent_id, x.status, x.reason]),
        [["tp-thin-short-about", "skipped", "held_for_reenrichment:not_norwegian"]],
        "x2: only the thin-only row reaches the job, and the about-text check still holds it",
      );
      const gate = aoc.computeOutreachCandidates(db, { mode: "first", cooldownDays: 60, limit: 100, admitDataQualityOnly: true });
      assertEq(gate.candidates.map((c) => c.agent_id), ["tp-thin-short-about"], "x3: the gate admits only the row held by data quality alone");
    }

    // ── daily cap unchanged ────────────────────────────────────────────────
    {
      freshDb();
      for (let i = 0; i < 4; i++) seed(`tp-cap-${i}`, `Kapp ${i} Gård`, `post@kapp${i}.gard-test.no`, { products: GENERIC_PRODUCTS });
      setEnv({ RFB_MARKETING_PLATFORM_ENABLED: "1", RFB_MARKETING_DAILY_CAP: "2", RFB_THIN_PROFILE_TEXT_ENABLED: "1" });
      const t = makeTransport();
      const r = await run(true, { transport: t });
      assertEq([t.calls.length, r.summary.sent, r.budget], [2, 2, 2], "c1: thin candidates count against the same daily cap");
    }

    // ── evidence found at the pre-send refresh → back to text H ────────────
    {
      freshDb();
      seed("tp-evidence", "Belegg Gård", "post@belegg.gard-test.no", { products: GENERIC_PRODUCTS });
      setEnv({ RFB_MARKETING_PLATFORM_ENABLED: "1", RFB_MARKETING_DAILY_CAP: "20", RFB_THIN_PROFILE_TEXT_ENABLED: "1" });
      const refresh = async (d: any, agentId: string) => {
        d.prepare(`UPDATE agent_knowledge SET products = ? WHERE agent_id = ?`).run(REAL_PRODUCTS, agentId);
        return { outcome: "refreshed" as const, fields: ["products"], ms: 1 };
      };
      const t = makeTransport();
      const r = await run(true, { transport: t, homepageRefresh: refresh });
      const row = r.results[0];
      assertEq([row?.status, row?.template, row?.data_quality_reasons], ["sent", "rfb-outreach-v4", []], "e1: evidence at the refresh → text H");
      assertEq(String(t.calls[0]?.textContent ?? "").includes("stemmer varene som står på siden deres?"), true, "e2: the wire body is text H");
    }
  } catch (err) {
    failed++;
    failures.push(`rfb-thin-profile-text: unexpected error: ${err instanceof Error ? err.stack || err.message : String(err)}`);
  } finally {
    daily.__setRfbMarketingRefreshFetchForTesting(null);
    restoreAboutJudges();
    for (const k of ENV_KEYS) {
      if (prevEnv[k] === undefined) delete process.env[k];
      else process.env[k] = prevEnv[k];
    }
    if (prevDb) initMod.__setDbForTesting(prevDb);
  }

  return { passed, failed, failures };
}

if (require.main === module) {
  process.env.NODE_ENV = "test";
  process.env.EMAIL_FORCE_DRY_RUN = "true";
  process.env.OFFTHREAD_STATS_DISABLED = "1";
  runRfbThinProfileTextTests({ log: true }).then((r) => {
    console.log(`\nrfb-thin-profile-text: ${r.passed} passed, ${r.failed} failed`);
    if (r.failed > 0) {
      for (const f of r.failures) console.log(f);
      process.exit(1);
    }
    process.exit(0);
  });
}
