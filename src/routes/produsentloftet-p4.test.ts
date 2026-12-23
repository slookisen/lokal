/**
 * produsentloftet-p4.test.ts — «Produsentløftet», slice P4 (A2A dev-request
 * 2026-12-15-produsentloftet-p4-sjekk-og-lavere-terskel-inn): the check on /selger
 * and the two lighter ways in («Vi lager profilen for deg», «Tips oss»).
 *
 *   f-*  the three switches, and that everything is as before while they are off.
 *   q-*  the queue: reading a form, storing, the same request twice, a blocked
 *        address, a full queue, closing (the reply address is deleted).
 *   k-*  AK6: no profile is made or changed by a request, a tip or a closing.
 *   d-*  AK5: the age of the oldest open row in working days, the line and the
 *        finding in the morning report.
 *   r-*  the forms over real HTTP: texts T11/T12, receipt, 422, the origin
 *        check, the honeypot, the rate limit, both sites.
 *   a-*  the admin queue and the reply e-mail.
 *   c-*  the check: AK1 (the card is lokal_info's answer for the same
 *        producer), AK2 (a phone number the owner hides is neither shown nor
 *        listed as missing), a profile that is not public answers 404.
 *   s-*  /selger: the page as served with and without the switches, and the
 *        page's own script run against a fake page (T10, escaping, the two
 *        choices without a hit, the source of a take-over from the check).
 *   l-*  the links from the footer, the empty search and «For tilbydere».
 *
 * Sets process.env and the main database for the run, restored in `finally`.
 * Standalone: npx tsx src/routes/produsentloftet-p4.test.ts — wired into
 * tests/test.ts.
 */

import fs from "fs";
import http from "http";
import path from "path";
import express from "express";
import Database from "better-sqlite3";
import { jsonResponse, runPage, settle } from "../../tests/helpers/fake-page";

export interface TestSummary {
  passed: number;
  failed: number;
  failures: string[];
}

const FLAGS = ["RFB_AI_SJEKK_ENABLED", "RFB_PROFILE_REQUESTS_ENABLED", "OPPLEVAGENT_PROFILE_REQUESTS_ENABLED"] as const;
const ENV_KEYS = [...FLAGS, "ADMIN_KEY", "SKIP_TURNSTILE", "OWNER_FEATURES_ENFORCE", "OWNER_FEATURES_ALLOWED_SUBJECTS", "BASE_URL"];
const KEY = "p4-test-admin-key";

/** The inline script of selger.html that holds the search (the one the page test of the escaping also runs). */
function selgerScript(): string {
  const html = fs.readFileSync(path.join(__dirname, "..", "public", "selger.html"), "utf8");
  const scripts = [...html.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
  const hit = scripts.find((s) => s.includes("function escHtml"));
  if (!hit) throw new Error("selger.html: the inline script was not found");
  return hit;
}

function visibleText(html: string): string {
  return html.replace(/<script[\s\S]*?<\/script>/g, " ").replace(/<style[\s\S]*?<\/style>/g, " ").replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, "\"").replace(/&#39;/g, "'").replace(/\s+/g, " ").trim();
}

export async function runProdusentloftetP4Tests(opts: { log?: boolean } = {}): Promise<TestSummary> {
  let passed = 0;
  let failed = 0;
  const failures: string[] = [];
  const log = opts.log !== false;
  const ok = (cond: boolean, name: string) => {
    if (cond) { passed++; if (log) console.info(`  ✓ ${name}`); }
    else { failed++; failures.push(name); if (log) console.info(`  ✗ ${name}`); }
  };
  const same = (actual: unknown, expected: unknown, name: string) => {
    const a = JSON.stringify(actual);
    const e = JSON.stringify(expected);
    ok(a === e, a === e ? name : `${name}\n      got:      ${a}\n      expected: ${e}`);
  };

  const prevEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  const initMod = require("../database/init") as typeof import("../database/init");
  const prevDb = initMod.__peekDbForTesting();
  const db = new Database(":memory:");
  let server: http.Server | null = null;
  const emailMod = require("../services/email-service") as typeof import("../services/email-service");
  const realSendRaw = emailMod.emailService.sendRaw;
  const setFlags = (on: Partial<Record<(typeof FLAGS)[number], boolean>>) => {
    for (const f of FLAGS) { if (on[f]) process.env[f] = "1"; else delete process.env[f]; }
  };

  try {
    initMod.__setDbForTesting(db as any);
    initMod.__initSchemaForTesting(db as any);
    try { (require("../config/vertical-config") as any).loadConfigsAtBoot(); } catch { /* loaded already */ }
    process.env.ADMIN_KEY = KEY;
    process.env.SKIP_TURNSTILE = "true";
    process.env.BASE_URL = "https://rettfrabonden.test";
    setFlags({});

    const flags = require("../services/veier-inn-flags") as typeof import("../services/veier-inn-flags");
    const reqs = require("../services/profile-requests") as typeof import("../services/profile-requests");
    const texts = require("../services/profile-request-texts") as typeof import("../services/profile-request-texts");
    const links = require("../services/profile-request-links") as typeof import("../services/profile-request-links");
    const sjekk = require("./rfb-ai-sjekk") as typeof import("./rfb-ai-sjekk");
    const routes = require("./profile-requests") as typeof import("./profile-requests");
    const mcp = require("./mcp") as typeof import("./mcp");
    const { marketplaceRegistry } = require("../services/marketplace-registry") as typeof import("../services/marketplace-registry");
    const watchdog = require("../services/cs-watchdog") as typeof import("../services/cs-watchdog");

    // ── f: the switches ──────────────────────────────────────────────────
    ok(!flags.isRfbAiSjekkEnabled({}) && !flags.isRfbProfileRequestsEnabled({}) && !flags.isOpplevagentProfileRequestsEnabled({}), "f-01: the three switches are off unless set");
    ok(flags.isRfbAiSjekkEnabled({ RFB_AI_SJEKK_ENABLED: "1" }) && flags.isRfbProfileRequestsEnabled({ RFB_PROFILE_REQUESTS_ENABLED: "true" })
      && flags.isOpplevagentProfileRequestsEnabled({ OPPLEVAGENT_PROFILE_REQUESTS_ENABLED: "1" }) && !flags.isRfbAiSjekkEnabled({ RFB_AI_SJEKK_ENABLED: "0" })
      && !flags.isRfbProfileRequestsEnabled({ RFB_PROFILE_REQUESTS_ENABLED: "yes" }), "f-02: «1» and «true» switch on; anything else is off");
    ok(!flags.isOpplevagentProfileRequestsEnabled({ RFB_PROFILE_REQUESTS_ENABLED: "1" }) && !flags.isRfbProfileRequestsEnabled({ OPPLEVAGENT_PROFILE_REQUESTS_ENABLED: "1" }),
      "f-03: each site has its own switch for the forms");
    same([links.rfbFooterTipsLinkHtml("no", {}), links.rfbSearchTipsHtml("no", "x", {}), links.opplevagentEntryLinksHtml({ selfRegisterPath: "/x", q: "y" }, {})], ["", "", ""],
      "f-04: off: the footer link, the line under an empty search and the links on «For tilbydere» are empty strings");

    // ── q: the queue ─────────────────────────────────────────────────────
    const good = { name: "  Nygården   Testbruk ", place: "Lom", link_or_phone: "nygarden.example.no", email: "Eier@Nygarden.Example.no" };
    const parsed = reqs.parseProfileRequestForm("lag_profil", good);
    same(parsed, { ok: true, input: { name: "Nygården Testbruk", place: "Lom", linkOrPhone: "nygarden.example.no", email: "eier@nygarden.example.no" } },
      "q-01: a request is read: spaces collapsed, the address in lower case");
    const bad = reqs.parseProfileRequestForm("lag_profil", { name: "", place: "Lom", link_or_phone: "ring meg", email: "ikke-en-adresse" });
    ok(!bad.ok && !!bad.errors.name && !!bad.errors.link_or_phone && !!bad.errors.email && !bad.errors.place, "q-02: an empty name, a text that is neither link nor phone, and a bad address are refused, field by field");
    ok(reqs.isLinkOrPhone("+47 912 34 567") && reqs.isLinkOrPhone("https://facebook.com/nygarden") && !reqs.isLinkOrPhone("<script>") && !reqs.isLinkOrPhone("12345"),
      "q-03: a phone number or a link passes; markup and a short number do not");
    const junk = reqs.parseProfileRequestForm("tips", { name: "Kjøp nå https://spam.example", place: "Oslo" });
    ok(!junk.ok && !!junk.errors.name, "q-04: a name with a link in it is refused");
    {
      const atLimit = reqs.parseProfileRequestForm("tips", { name: "N" + "a".repeat(119), place: "S" + "a".repeat(79) }, "no");
      const over = reqs.parseProfileRequestForm("tips", { name: "N" + "a".repeat(120), place: "S" + "a".repeat(80) }, "no");
      const overEn = reqs.parseProfileRequestForm("tips", { name: "N" + "a".repeat(120), place: "Lom" }, "en");
      same([atLimit.ok, !over.ok && over.errors, !overEn.ok && overEn.errors.name],
        [true, { name: "Navnet kan ha inntil 120 tegn.", place: "Stedet kan ha inntil 80 tegn." }, "The name can have up to 120 characters."], "q-04b: a name of 120 and a place of 80 characters pass; one more is refused with the limit in the message");
    }
    const tip = reqs.parseProfileRequestForm("tips", { name: "Tipsgården", place: "Skjåk", email: "noen@example.no", link_or_phone: "91234567" });
    same(tip, { ok: true, input: { name: "Tipsgården", place: "Skjåk", linkOrPhone: null, email: null } }, "q-05: a tip keeps the name and the place only; an address sent along is dropped");

    const agentsBefore = () => JSON.stringify(db.prepare("SELECT * FROM agents ORDER BY id").all());
    const agent = (name: string, city: string): string => {
      const slug = name.replace(/[^a-zA-Z]/g, "").toLowerCase();
      return (marketplaceRegistry as any).register({
        name, description: "Lokal mat fra egen gård, solgt direkte.", provider: name, contactEmail: `${slug}@example.invalid`,
        url: `https://${slug}.example.invalid`, role: "producer",
        location: { lat: 61.84, lng: 8.57, city }, categories: ["honey"], tags: [], skills: [{ id: "sell", name: "Selger", description: "x", tags: [] }],
      }).id as string;
    };
    const bare = agent("Testgården Uteneier", "Lom");
    const withPhone = agent("Testgården Medtelefon", "Lom");
    const snapshot = agentsBefore();

    const thu = new Date("2026-11-12T09:00:00Z");
    if (!parsed.ok || !tip.ok) throw new Error("fixture: the forms did not parse");
    const stored = reqs.submitProfileRequest(db as any, "rfb", "lag_profil", parsed.input, thu);
    ok(stored.status === "stored", "q-10: a request is stored");
    same(reqs.submitProfileRequest(db as any, "rfb", "lag_profil", { ...parsed.input, name: "NYGÅRDEN TESTBRUK", place: "lom" }, thu), { status: "duplicate" },
      "q-11: the same name and place from the same address again, while the first is open, is not stored twice");
    const other = reqs.submitProfileRequest(db as any, "rfb", "lag_profil", { ...parsed.input, email: "en-annen@nygarden.example.no" }, thu);
    ok(other.status === "stored", "q-11b: the same name and place from another address is stored: that person is promised an answer too");
    if (other.status === "stored") db.prepare("DELETE FROM profile_requests WHERE id = ?").run(other.id);
    const tipTwice = [reqs.submitProfileRequest(db as any, "opplevagent", "tips", { ...tip.input, name: "Åsen Østre" }, thu).status, reqs.submitProfileRequest(db as any, "opplevagent", "tips", { ...tip.input, name: "åsen østre" }, thu).status];
    same(tipTwice, ["stored", "duplicate"], "q-11c: a tip with the same name and place is stored once, also when only Å and Ø differ in case");
    db.prepare("DELETE FROM profile_requests WHERE platform = 'opplevagent' AND kind = 'tips'").run();
    ok(reqs.submitProfileRequest(db as any, "opplevagent", "lag_profil", parsed.input, thu).status === "stored" && reqs.submitProfileRequest(db as any, "rfb", "tips", tip.input, thu).status === "stored",
      "q-12: the other site and the other kind have their own rows");
    db.prepare("INSERT INTO agent_blocklist (identifier_type, identifier_value, reason) VALUES ('email', 'sperret@example.no', 'test')").run();
    same(reqs.submitProfileRequest(db as any, "rfb", "lag_profil", { name: "Sperret Gård", place: "Lom", linkOrPhone: null, email: "sperret@example.no" }, thu), { status: "blocked" },
      "q-13: an address on the blocklist is not stored");
    const row = () => db.prepare("SELECT * FROM profile_requests WHERE id = ?").get((stored as any).id) as any;
    same([row().reply_email, row().link_or_phone, row().status], ["eier@nygarden.example.no", "nygarden.example.no", "open"], "q-14: the row holds the reply address and the link while it is open");
    const tipRow = db.prepare("SELECT * FROM profile_requests WHERE kind = 'tips'").get() as any;
    same([tipRow.reply_email, tipRow.link_or_phone], [null, null], "q-15: a tip stores nothing about the person who sent it");

    // ── d: AK5, the age of the queue ─────────────────────────────────────
    const open = (now: Date) => reqs.listProfileRequests(db as any, { platform: "rfb" }, now).find((r) => r.id === (stored as any).id)!;
    const tue = new Date("2026-11-17T07:00:00Z");
    const wed = new Date("2026-11-18T07:00:00Z");
    same([open(tue).age_business_days, open(tue).overdue, open(wed).age_business_days, open(wed).overdue], [3, false, 4, true],
      "d-01: sent Thursday: three working days on Tuesday (the weekend is not counted) is within the limit, four on Wednesday is over");
    const emptyDb = new Database(":memory:");
    initMod.__initSchemaForTesting(emptyDb as any);
    same([reqs.profileRequestQueueAges(emptyDb as any, wed, {}), reqs.profileRequestQueueAges(new Database(":memory:") as any, wed, {}), reqs.profileRequestQueueAges(new Database(":memory:") as any, wed, { RFB_PROFILE_REQUESTS_ENABLED: "1" })],
      [[], [], null], "d-02: with both form switches off and no open row the morning report has no queue (also where the table does not exist); with a switch on and no table it is unknown");
    emptyDb.close();
    const offWed = reqs.profileRequestDigestLines(reqs.profileRequestQueueAges(db as any, wed, {}));
    ok(offWed.lines.length === 2 && offWed.lines.every((l) => l.includes("⚠")) && offWed.findings.length === 2
      && offWed.findings[0].startsWith("FUNN: Forespørsler og tips, Rett fra Bonden har en rad som har ventet 4 virkedager (over 3)"),
      `d-02b (rollback): the forms switched off while rows wait: the lines and the findings stay (${JSON.stringify(offWed)})`);
    const oneOff = reqs.profileRequestQueueAges(db as any, tue, { OPPLEVAGENT_PROFILE_REQUESTS_ENABLED: "1" })!;
    same(oneOff.map((a) => [a.platform, a.open, a.overdue]), [["rfb", 2, false], ["opplevagent", 1, false]], "d-02c: one site switched off: its open rows are still counted");
    const both = { RFB_PROFILE_REQUESTS_ENABLED: "1", OPPLEVAGENT_PROFILE_REQUESTS_ENABLED: "1" };
    const onTue = reqs.profileRequestDigestLines(reqs.profileRequestQueueAges(db as any, tue, both));
    const onWed = reqs.profileRequestDigestLines(reqs.profileRequestQueueAges(db as any, wed, both));
    ok(onTue.findings.length === 0 && onTue.lines.some((l) => l.includes("Rett fra Bonden: 2 åpne, eldste 3 virkedager (2026-11-12)") && !l.includes("⚠"))
      && onTue.lines.some((l) => l.includes("Opplevagent: 1 åpen, eldste 3 virkedager")), `d-03: Tuesday: a line per site, no finding (${JSON.stringify(onTue)})`);
    ok(onWed.findings.length === 2 && onWed.findings[0].startsWith("FUNN: Forespørsler og tips, Rett fra Bonden har en rad som har ventet 4 virkedager (over 3)")
      && onWed.lines.every((l) => l.includes("⚠")), `d-04: Wednesday: a finding per site (${JSON.stringify(onWed.findings)})`);
    setFlags({});
    const digestOff = watchdog.buildDailyDigest(wed).text;
    setFlags({ RFB_PROFILE_REQUESTS_ENABLED: true, OPPLEVAGENT_PROFILE_REQUESTS_ENABLED: true });
    const digestOn = watchdog.buildDailyDigest(wed).text;
    ok(digestOn.includes("Forespørsler og tips, Rett fra Bonden: 2 åpne, eldste 4 virkedager (2026-11-12) ⚠")
      && digestOn.includes("FUNN: Forespørsler og tips, Opplevagent har en rad som har ventet 4 virkedager"),
      "d-05: the morning report itself: the lines and the findings while the switches are on");
    ok(digestOff.includes("Forespørsler og tips, Rett fra Bonden: 2 åpne, eldste 4 virkedager (2026-11-12) ⚠")
      && digestOff.includes("FUNN: Forespørsler og tips, Rett fra Bonden har en rad som har ventet 4 virkedager")
      && digestOff.includes("FUNN: Forespørsler og tips, Opplevagent har en rad som har ventet 4 virkedager"),
      "d-05b (rollback): the morning report with the switches off: the rows that wait are still reported, with the finding");
    {
      // Before the forms have been used: the report is as it was.
      const held = db.prepare("SELECT id FROM profile_requests WHERE status = 'open'").all() as Array<{ id: string }>;
      db.exec("SAVEPOINT p4_empty_queue");
      db.prepare("UPDATE profile_requests SET status = 'closed', outcome = 'no_action', closed_at = ?, reply_email = NULL WHERE status = 'open'").run(wed.toISOString());
      setFlags({});
      const before = watchdog.buildDailyDigest(wed).text;
      db.exec("ROLLBACK TO p4_empty_queue");
      db.exec("RELEASE p4_empty_queue");
      ok(held.length === 3 && !before.includes("Forespørsler og tips"), "d-05c: switches off and no open row: nothing about the queue in the morning report");
      setFlags({ RFB_PROFILE_REQUESTS_ENABLED: true, OPPLEVAGENT_PROFILE_REQUESTS_ENABLED: true });
    }

    // ── a: closing, the admin queue and the reply ────────────────────────
    const sent: Array<{ to: string; subject: string; textContent: string }> = [];
    let transport: "ok" | "refuse" | "dry" = "ok";
    (emailMod.emailService as any).sendRaw = async (m: any) => {
      if (transport === "refuse") return { success: false, error: "refused" };
      if (transport === "dry") return { success: true, messageId: "DRY_RUN" };
      sent.push({ to: m.to, subject: m.subject, textContent: m.textContent });
      return { success: true, messageId: `<m${sent.length}@rettfrabonden.test>` };
    };
    const id = (stored as any).id as string;
    same((await routes.closeProfileRequestAction("nope", { outcome: "no_action" })).status, 404, "a-01: an unknown row: 404");
    same((await routes.closeProfileRequestAction(id, { outcome: "ferdig" })).status, 400, "a-02: an outcome that is not on the list: 400");
    same((await routes.closeProfileRequestAction(id, { outcome: "profile_ready", notify: true })).body.error, "agentId_required", "a-03: a reply needs the profile it is about");
    same((await routes.closeProfileRequestAction(id, { outcome: "profile_ready", notify: true, agentId: "00000000-0000-0000-0000-000000000000" })).body.error, "unknown_agent", "a-04: an agent id that does not exist is refused");
    same((await routes.closeProfileRequestAction(id, { outcome: "spam", notify: true, agentId: bare })).body.error, "notify_needs_a_profile_outcome", "a-05: no reply is sent for an outcome without a profile");
    transport = "refuse";
    const refused = await routes.closeProfileRequestAction(id, { outcome: "profile_ready", notify: true, agentId: bare });
    transport = "dry";
    const dry = await routes.closeProfileRequestAction(id, { outcome: "profile_ready", notify: true, agentId: bare });
    same([refused.status, refused.body.error, dry.status, dry.body.detail, row().status, row().reply_email], [502, "send_failed", 502, "no_transport", "open", "eier@nygarden.example.no"],
      "a-06: a reply that is refused, or that only would be logged, leaves the row open with its address");
    // Review of lokal#1828 (B2), and of lokal#1836 (4): the e-mail service itself writes one log line per reply, «Raw
    // email sent» or «Failed to send raw email». Neither names the submitter's address, and neither does the error an
    // admin gets back. The service runs here with a transport of the test's own, so nothing can leave the machine.
    {
      const svc = emailMod.emailService as any;
      const stub = svc.sendRaw, wasConfigured = svc.isConfigured, wasTransporter = svc.transporter;
      const second = reqs.submitProfileRequest(db as any, "rfb", "lag_profil", { ...parsed.input, email: "en-annen@nygarden.example.no" }, thu) as any;
      const delivered: string[] = [];
      let refuse = true;
      svc.isConfigured = true;
      svc.transporter = {
        sendMail: async (m: Record<string, any>) => {
          if (refuse) throw new Error(`550 5.1.1 <${m.to}>: Recipient address rejected`);
          delivered.push(String(m.to));
          return { messageId: "<a06b@rettfrabonden.test>" };
        },
      };
      svc.sendRaw = realSendRaw;
      const logged: string[] = [];
      const orig = { log: console.log, info: console.info, warn: console.warn, error: console.error };
      const capture = (...a: any[]) => { logged.push(a.map((x) => (typeof x === "string" ? x : JSON.stringify(x))).join(" ")); };
      console.log = capture; console.info = capture; console.warn = capture; console.error = capture;
      let failed: any, gone: any;
      try {
        failed = await routes.closeProfileRequestAction(second.id, { outcome: "profile_ready", notify: true, agentId: bare });
        refuse = false;
        gone = await routes.closeProfileRequestAction(second.id, { outcome: "profile_ready", notify: true, agentId: bare });
      } finally {
        Object.assign(console, orig);
        svc.sendRaw = stub; svc.isConfigured = wasConfigured; svc.transporter = wasTransporter;
      }
      const sentLine = logged.filter((l) => l.includes("Raw email sent"));
      const failedLine = logged.filter((l) => l.includes("Failed to send raw email"));
      ok(second.status === "stored" && failed.status === 502 && failed.body.error === "send_failed" && String(failed.body.detail).includes("550 5.1.1") && !JSON.stringify(failed.body).includes("nygarden.example.no")
        && failedLine.length === 1 && failedLine[0].includes('"to":"[redacted]"'),
        `a-06b: a refused reply: the log line and the error the admin gets back name no address (${JSON.stringify(failed.body.detail)})`);
      ok(gone.status === 200 && gone.body.emailed === true && JSON.stringify(delivered) === JSON.stringify(["en-annen@nygarden.example.no"]) && sentLine.length === 1 && sentLine[0].includes('"to":"[redacted]"'),
        `a-06c: a sent reply goes to the submitter, and «Raw email sent» is logged without the address (${sentLine[0] || "no line"})`);
      ok(logged.length >= 2 && !logged.some((l) => l.includes("nygarden.example.no")), "a-06d: no log line of the two replies carries the address");
      db.prepare("DELETE FROM profile_requests WHERE id = ?").run(second.id);
    }
    transport = "ok";
    db.prepare("UPDATE agents SET catalog_hidden = 1 WHERE id = ?").run(bare);
    same((await routes.closeProfileRequestAction(id, { outcome: "profile_ready", notify: true, agentId: bare })).body.error, "profile_not_public",
      "a-07: the reply links only to a profile that is public today (a hidden one is refused, and the row stays open)");
    db.prepare("UPDATE agents SET catalog_hidden = 0 WHERE id = ?").run(bare);
    const closed = await routes.closeProfileRequestAction(id, { outcome: "profile_ready", notify: true, agentId: bare, note: "laget for hånd" });
    same([closed.status, closed.body.emailed, sent.length, sent[0]?.to, row().status, row().reply_email, row().outcome, row().profile_ref],
      [200, true, 1, "eier@nygarden.example.no", "closed", null, "profile_ready", bare], "a-08: closed with a reply: one e-mail to the submitter, and the reply address is deleted from the row");
    ok(sent[0].subject === "Profilen til Nygården Testbruk er klar" && sent[0].textContent.includes("https://rettfrabonden.test/produsent/testgarden-uteneier")
      && sent[0].textContent.includes(`https://rettfrabonden.test/selger?agent=${bare}`), `a-09: the reply names the profile and where to take it over (${sent[0].subject})`);
    same((await routes.closeProfileRequestAction(id, { outcome: "no_action" })).status, 409, "a-10: a closed row cannot be closed again");
    ok(reqs.closeProfileRequest(db as any, tipRow.id, { outcome: "already_listed" }) && !reqs.closeProfileRequest(db as any, tipRow.id, { outcome: "spam" }), "a-11: the service closes a row once");

    // ── k: AK6 ───────────────────────────────────────────────────────────
    same(agentsBefore(), snapshot, "k-01 (AK6): after requests, tips, replies and closings, the table of profiles is byte for byte as before: nothing was made, changed or published");
    ok(!/INSERT INTO agents|UPDATE agents|marketplaceRegistry\.(register|update|setActive|approve)/.test(
      fs.readFileSync(path.join(__dirname, "..", "services", "profile-requests.ts"), "utf8") + fs.readFileSync(path.join(__dirname, "profile-requests.ts"), "utf8")),
      "k-02 (AK6): neither the queue service nor its routes write to the table of profiles");

    // A full queue.
    const fill = db.prepare("INSERT INTO profile_requests (id, platform, kind, name, place, status, created_at) VALUES (?, 'opplevagent', 'tips', ?, 'Oslo', 'open', ?)");
    db.transaction(() => { for (let i = 0; i < reqs.PROFILE_REQUESTS_MAX_OPEN; i++) fill.run(`fill-${i}`, `Fyll ${i}`, thu.toISOString()); })();
    same(reqs.submitProfileRequest(db as any, "opplevagent", "tips", { name: "En til", place: "Oslo", linkOrPhone: null, email: null }), { status: "queue_full" }, "q-16: a site's queue takes no more than 500 open rows");
    ok(reqs.submitProfileRequest(db as any, "rfb", "tips", { name: "En til", place: "Oslo", linkOrPhone: null, email: null }).status === "stored", "q-17: the other site's queue is not affected");
    db.prepare("DELETE FROM profile_requests WHERE id LIKE 'fill-%'").run();

    // ── r: the forms over HTTP ───────────────────────────────────────────
    const app = express();
    app.use((req, _res, next) => { if (req.headers["x-test-lang"] === "en") (req as any).lang = "en"; next(); });
    const render = (o: { title: string; main: string }) => `<!doctype html><title>${o.title}</title><main>${o.main}</main>`;
    app.get(["/selger", "/selger.html"], sjekk.serveSelgerWithFlags);
    app.use("/api/marketplace", sjekk.default);
    app.use("/admin/profile-requests", routes.adminProfileRequestsRouter);
    app.use("/", routes.createProfileRequestsRouter("rfb", render as any));
    app.use("/", routes.createProfileRequestsRouter("opplevagent", render as any));
    app.use((_req, res) => { res.status(404).send("FELL THROUGH"); });
    server = await new Promise<http.Server>((resolve) => { const srv = app.listen(0, "127.0.0.1", () => resolve(srv)); });
    const port = (server.address() as any).port as number;
    const call = (method: string, p: string, o: { form?: Record<string, string>; json?: unknown; headers?: Record<string, string> } = {}): Promise<{ status: number; text: string; location: string; json: any }> =>
      new Promise((resolve, reject) => {
        const payload = o.form ? new URLSearchParams(o.form).toString() : o.json !== undefined ? JSON.stringify(o.json) : null;
        const headers: Record<string, string> = { ...(o.headers || {}) };
        if (payload !== null) { headers["content-type"] = o.form ? "application/x-www-form-urlencoded" : "application/json"; headers["content-length"] = String(Buffer.byteLength(payload)); }
        const req = http.request({ host: "127.0.0.1", port, path: p, method, headers }, (res) => {
          let data = "";
          res.setEncoding("utf8"); // a letter can be split between two packets
          res.on("data", (c) => (data += c));
          res.on("end", () => { let json: any; try { json = JSON.parse(data); } catch { json = undefined; } resolve({ status: res.statusCode || 0, text: data, location: String(res.headers.location || ""), json }); });
        });
        req.on("error", reject);
        if (payload !== null) req.write(payload);
        req.end();
      });
    const count = (where = "1=1") => (db.prepare(`SELECT COUNT(*) AS n FROM profile_requests WHERE ${where}`).get() as { n: number }).n;

    setFlags({});
    const offPaths = ["/lag-profilen", "/tips-oss", "/for-tilbydere/lag-profilen", "/for-tilbydere/tips"];
    const offGets = await Promise.all(offPaths.map((p) => call("GET", p)));
    const offPost = await call("POST", "/lag-profilen", { form: { name: "Av Gård", place: "Lom", link_or_phone: "91234567", email: "a@example.no" } });
    ok(offGets.every((r) => r.status === 404 && r.text === "FELL THROUGH") && offPost.text === "FELL THROUGH" && count("name = 'Av Gård'") === 0,
      "r-01: off: the four pages and the POST are passed on as if the routes were not there, and nothing is stored");
    setFlags({ RFB_PROFILE_REQUESTS_ENABLED: true });
    ok((await call("GET", "/tips-oss")).status === 200 && (await call("GET", "/for-tilbydere/tips")).text === "FELL THROUGH", "r-02: the switch for Rett fra Bonden opens only Rett fra Bonden's forms");
    setFlags({ RFB_PROFILE_REQUESTS_ENABLED: true, OPPLEVAGENT_PROFILE_REQUESTS_ENABLED: true });

    const t11 = texts.requestFormText("rfb", "lag_profil");
    const t12 = texts.requestFormText("rfb", "tips");
    const lag = await call("GET", "/lag-profilen?navn=" + encodeURIComponent("Ola's <b>Gård</b>") + "&sted=Lom");
    const lagText = visibleText(lag.text);
    ok(lag.status === 200 && lagText.includes("Har du ikke tid? Vi lager profilen for deg.")
      && lagText.includes("Send oss navnet på gården og én lenke (nettside eller Facebook) eller et telefonnummer. Vi lager profilen og sender deg lenken når den ligger ute. Da kan du se over den og ta den over. Det er gratis.")
      && !lagText.includes("slik at du kan se over og godkjenne")
      && texts.requestFormText("opplevagent", "lag_profil").lede === "Send oss navnet på bedriften og én lenke (nettside eller Facebook) eller et telefonnummer. Vi lager profilen og sender deg lenken når den ligger ute. Da kan du se over den og ta den over. Det er gratis."
      && t11.submit === "Send", "r-03 (T11): the heading and the text are the approved ones, word for word (P4-05, P4-15: approved 2026-12-18)");
    ok(!lag.text.includes("<b>Gård</b>") && lag.text.includes("Ola&#39;s &lt;b&gt;Gård&lt;/b&gt;") && /name="place"[^>]*value="Lom"/.test(lag.text),
      "r-04: the name and place from the search fill the form, escaped");
    const tipsNo = visibleText((await call("GET", "/tips-oss")).text);
    const tipsEn = visibleText((await call("GET", "/tips-oss", { headers: { "x-test-lang": "en" } })).text);
    ok(tipsNo.includes("Savner du en produsent?") && tipsNo.includes("Skriv navnet og stedet, så sjekker vi om de kan stå her.") && t12.submit === "Send tips"
      && tipsEn.includes("Are we missing a producer?") && tipsEn.includes("Write the name and the place, and we will check whether they can be listed here."),
      "r-05 (T12): the tip form in Norwegian is the draft's text, and it has an English version");
    const oaLag = visibleText((await call("GET", "/for-tilbydere/lag-profilen")).text);
    const oaTips = visibleText((await call("GET", "/for-tilbydere/tips")).text);
    ok(oaLag.includes("Send oss navnet på bedriften og én lenke") && oaLag.includes("Navn på bedriften") && oaTips.includes("Savner du en tilbyder?"), "r-06: Opplevagent's two forms say «bedriften» and «tilbyder»");
    const rule7 = /\bMCP\b|\bA2A\b|protokoll|agent-kort|agentkort/i;
    ok(![lagText, tipsNo, tipsEn, oaLag, oaTips].some((t) => rule7.test(t)), "r-07: no word from rule 7 on the four forms");

    const before = count();
    const okPost = await call("POST", "/lag-profilen", { form: { name: "Http Gård", place: "Lom", link_or_phone: "+47 912 34 567", email: "http@example.no" } });
    ok(okPost.status === 303 && okPost.location === "/lag-profilen?sendt=1" && count() === before + 1 && count("name = 'Http Gård' AND platform = 'rfb' AND kind = 'lag_profil' AND reply_email = 'http@example.no'") === 1,
      "r-10 (AK3): a request sent through the form is in the queue, and the browser is sent to the receipt");
    ok(visibleText((await call("GET", okPost.location)).text).includes("Vi har fått forespørselen. Vi svarer deg på e-post når profilen er klar."), "r-11: the receipt");
    const again = await call("POST", "/lag-profilen", { form: { name: "http gård", place: "LOM", link_or_phone: "91234567", email: "HTTP@example.no" } });
    ok(again.status === 303 && count() === before + 1, "r-12: the same request again gets the same answer and is not stored twice");
    const invalid = await call("POST", "/lag-profilen", { form: { name: "Feil Gård", place: "Lom", link_or_phone: "ring meg", email: "x" } });
    ok(invalid.status === 422 && /value="Feil Gård"/.test(invalid.text) && count("name = 'Feil Gård'") === 0, "r-13: a form with errors comes back with what was written, and nothing is stored");
    const cross = await call("POST", "/lag-profilen", { form: { name: "Fremmed Gård", place: "Lom", link_or_phone: "91234567", email: "f@example.no" }, headers: { origin: "https://evil.example" } });
    ok(cross.status === 403 && count("name = 'Fremmed Gård'") === 0, "r-14: a POST from another site is refused by the shared origin check");
    const bot = await call("POST", "/tips-oss", { form: { name: "Robot Gård", place: "Lom", [(require("../services/contact-form-only") as typeof import("../services/contact-form-only")).CONTACT_FORM_HONEYPOT_FIELD]: "x" } });
    ok(bot.status === 303 && count("name = 'Robot Gård'") === 0, "r-15: a filled honeypot gets the same answer as a person, and nothing is stored");
    const enInvalid = await call("POST", "/tips-oss", { form: { name: "", place: "" }, headers: { "x-test-lang": "en" } });
    ok(enInvalid.status === 422 && enInvalid.text.includes("Write the name.") && enInvalid.text.includes("Write the place.") && !/Skriv (navnet|stedet)/.test(enInvalid.text) && enInvalid.text.includes('action="/en/tips-oss"'),
      "r-15b: the English tip form answers a form with errors in English");
    const tipPost = await call("POST", "/tips-oss", { form: { name: "Http Tips", place: "Skjåk" }, headers: { "x-test-lang": "en" } });
    ok(tipPost.status === 303 && tipPost.location === "/en/tips-oss?sendt=1" && count("name = 'Http Tips' AND kind = 'tips' AND reply_email IS NULL") === 1, "r-16 (AK4): a tip is in the queue; the English form goes to the English receipt");
    const oaPost = await call("POST", "/for-tilbydere/lag-profilen", { form: { name: "Http Opplevelser", place: "Lom", link_or_phone: "opplev.example.no", email: "oa@example.no" } });
    const oaTipPost = await call("POST", "/for-tilbydere/tips", { form: { name: "Http Tilbyder", place: "Lom" } });
    ok(oaPost.status === 303 && oaTipPost.status === 303 && count("platform = 'opplevagent' AND name IN ('Http Opplevelser', 'Http Tilbyder')") === 2, "r-17 (AK3, AK4): Opplevagent's two forms store in Opplevagent's queue");
    // Nine POSTs so far passed the limiter (the first, sent while the switch was off, never reached it).
    // The tenth: the human check says no (review, M22). Without the test bypass and without a secret the check fails closed.
    const humanEnv = { SKIP_TURNSTILE: process.env.SKIP_TURNSTILE, NODE_ENV: process.env.NODE_ENV, TURNSTILE_SECRET_KEY: process.env.TURNSTILE_SECRET_KEY };
    for (const k of Object.keys(humanEnv)) delete process.env[k];
    const realError = console.error;
    console.error = () => {};
    let noHuman: Awaited<ReturnType<typeof call>>;
    try {
      noHuman = await call("POST", "/lag-profilen", { form: { name: "Uten Menneske", place: "Lom", link_or_phone: "91234567", email: "um@example.no" } });
    } finally {
      console.error = realError;
      for (const [k, v] of Object.entries(humanEnv)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    }
    ok(noHuman.status === 403 && visibleText(noHuman.text).includes(t11.captcha) && noHuman.text.includes('value="Uten Menneske"') && noHuman.text.includes('value="um@example.no"') && count("name = 'Uten Menneske'") === 0,
      "r-17b: a failed human check: the form comes back with what was written and the message, and nothing is stored");
    const over = await call("POST", "/tips-oss", { form: { name: "Grense 11", place: "Lom" } });
    const overEn = await call("POST", "/tips-oss", { form: { name: "Grense 12", place: "Lom" }, headers: { "x-test-lang": "en" } });
    const overOa = await call("POST", "/for-tilbydere/lag-profilen", { form: { name: "Grense 13", place: "Lom", link_or_phone: "x.example.no", email: "g@example.no" } });
    same([over.status, overEn.status, overOa.status, count("name LIKE 'Grense 1%'")], [429, 429, 429, 0], "r-18: the eleventh submission from one address within the hour is refused, on every form");
    ok(over.json === undefined && /<h1>/.test(over.text) && visibleText(over.text).includes(t12.limit) && over.text.includes(`href="${t12.back.href}"`)
      && visibleText(overEn.text).includes(texts.requestFormText("rfb", "tips", "en").limit) && visibleText(overOa.text).includes(texts.requestFormText("opplevagent", "lag_profil").limit)
      && !/Grense 1/.test(over.text), `r-18b (review note 1): the refusal is a page with the message and a way back, in the form's language (${visibleText(over.text).slice(0, 120)})`);
    {
      // Something that is not a form page (no page set by the route) still gets the JSON message.
      const lim = (require("../middleware/security") as typeof import("../middleware/security")).profileRequestLimiter as any;
      ok(typeof lim === "function", "r-18c: the limiter is the shared one from middleware/security");
    }

    // The admin queue.
    const noKey = await call("GET", "/admin/profile-requests");
    const list = await call("GET", "/admin/profile-requests?platform=rfb", { headers: { "x-admin-key": KEY } });
    ok(noKey.status === 403 && list.status === 200 && list.json.success === true && list.json.due_business_days === 3 && list.json.requests.some((r: any) => r.name === "Http Gård")
      && list.json.requests.every((r: any) => r.platform === "rfb" && r.status === "open"), "a-20: the queue is read with the admin key only, per site");
    const httpRow = list.json.requests.find((r: any) => r.name === "Http Gård");
    const closeHttp = await call("POST", `/admin/profile-requests/${httpRow.id}/close`, { json: { outcome: "already_listed", agentId: withPhone }, headers: { "x-admin-key": KEY } });
    const closeNoKey = await call("POST", `/admin/profile-requests/${httpRow.id}/close`, { json: { outcome: "spam" } });
    ok(closeHttp.status === 200 && closeHttp.json.emailed === false && closeNoKey.status === 403 && count(`id = '${httpRow.id}' AND status = 'closed' AND reply_email IS NULL`) === 1 && sent.length === 1,
      "a-21: closing over the admin route without a reply: closed, the address deleted, no e-mail");
    const stats = await call("GET", "/admin/profile-requests/stats?weeks=2", { headers: { "x-admin-key": KEY } });
    const inWeeks = (kind: string) => count(`kind = '${kind}' AND substr(created_at, 1, 10) >= '${stats.json?.weeks?.[0]?.week_start}'`);
    same([stats.status, stats.json.weeks.length, stats.json.weeks.reduce((n: number, w: any) => n + w.requests, 0), stats.json.weeks.reduce((n: number, w: any) => n + w.tips, 0)],
      [200, 2, inWeeks("lag_profil"), inWeeks("tips")], "a-22 (AK7): requests and tips are counted per week");
    ok(inWeeks("lag_profil") >= 2 && inWeeks("tips") >= 2, "a-22b: there are requests and tips in those weeks to count");

    // ── Opplevagent: a reply links only to a profile page that is public today (review note 3, M39, M40) ──
    {
      const prevExpPath = process.env.EXPERIENCES_DB_PATH;
      process.env.EXPERIENCES_DB_PATH = ":memory:";
      // The store and db-factory are taken out and loaded anew against each other (and put back below), so the rows land in the database the lookups read.
      const restoreModuleCache = (require("../../tests/module-cache") as typeof import("../../tests/module-cache")).swapOutModules([
        require.resolve("../database/db-factory"), require.resolve("../services/experience-store"),
      ]);
      const dbFactory = require("../database/db-factory") as typeof import("../database/db-factory");
      dbFactory.__resetDbFactoryForTesting();
      try {
        const expDb = dbFactory.getDb("experiences") as any;
        const ins = (r: Record<string, unknown>) => { const cols = Object.keys(r); expDb.prepare(`INSERT INTO experiences (${cols.join(", ")}) VALUES (${cols.map((c) => "@" + c).join(", ")})`).run(r); };
        const base = { confidence: "high", created_at: "2026-11-01 10:00:00", updated_at: "2026-11-01 10:00:00", category: "natur-friluft", fylke: "Vestland", kommune: "Ullensvang" };
        ins({ ...base, id: "e-pub", slug: "fjordtur", title: "Fjordtur", description: "Guidet tur på fjorden med kajakk og lunsj.", enrichment_state: "enriched", verification_status: "verified" });
        ins({ ...base, id: "e-raw", slug: "utkast", title: "Utkast", description: "Ikke gjennomgått ennå, og derfor ikke vist.", enrichment_state: "raw", verification_status: "unverified" });
        same([routes.opplevagentPublicPage("/opplevelse/fjordtur"), routes.opplevagentPublicPage("/opplevelse/utkast"), routes.opplevagentPublicPage("/opplevelse/finnes-ikke"), routes.opplevagentPublicPage("/tilbyder/finnes-ikke"),
          routes.opplevagentPublicPage("/kategori/gardssalg/produsent/finnes-ikke"), routes.opplevagentPublicPage("/for-tilbydere"), routes.opplevagentPublicPage("/opplevelse/fjordtur/x")],
          ["public", "not_public", "not_public", "not_public", "not_public", "not_a_profile_page", "not_a_profile_page"],
          "a-30: an Opplevagent path is public only when it is a profile page that is shown today");
        const oaStored = reqs.submitProfileRequest(db as any, "opplevagent", "lag_profil", { name: "Fjordtur Testdrift", place: "Odda", linkOrPhone: "https://fjordtur.example.no", email: "eier@fjordtur.example.no" }) as any;
        const oaRow = () => db.prepare("SELECT * FROM profile_requests WHERE id = ?").get(oaStored.id) as any;
        const sentBefore = sent.length;
        const tryClose = async (profilePath: unknown) => { const r = await routes.closeProfileRequestAction(oaStored.id, { outcome: "profile_ready", notify: true, profilePath }); return [r.status, r.body.error]; };
        same([oaStored.status, await tryClose("/Opplevelse/fjordtur"), await tryClose("/opplevelse//fjordtur"), await tryClose("https://evil.example/opplevelse/fjordtur"), await tryClose("/opplevelse/fjordtur?x=1")],
          ["stored", [400, "profile_path"], [400, "profile_path"], [400, "profile_path"], [400, "profile_path"]], "a-31: a path that is not a plain path on the site is refused");
        same([await tryClose("/for-tilbydere"), await tryClose("/opplevelse/utkast"), await tryClose("/opplevelse/finnes-ikke"), await tryClose(undefined), sent.length - sentBefore, oaRow().status, oaRow().reply_email],
          [[400, "profile_path_not_a_profile_page"], [409, "profile_not_public"], [409, "profile_not_public"], [400, "profilePath_required"], 0, "open", "eier@fjordtur.example.no"],
          "a-32: no reply is sent to a page that is not a profile page or is not public; the row stays open with its address");
        const oaClosed = await routes.closeProfileRequestAction(oaStored.id, { outcome: "profile_ready", notify: true, profilePath: "/opplevelse/fjordtur" });
        const oaMail = sent[sent.length - 1];
        same([oaClosed.status, oaClosed.body.emailed, sent.length - sentBefore, oaMail?.to, oaRow().status, oaRow().reply_email, oaRow().profile_ref],
          [200, true, 1, "eier@fjordtur.example.no", "closed", null, "/opplevelse/fjordtur"], "a-33: a public page: one reply to the submitter, the row is closed and the address deleted");
        ok(/https:\/\/[^\s]+\/opplevelse\/fjordtur(\s|$)/.test(oaMail.textContent) && !rule7.test(oaMail.textContent), `a-34: the reply links to the page (${oaMail.textContent.slice(0, 200)})`);
        const oaTip = reqs.submitProfileRequest(db as any, "opplevagent", "tips", { name: "Tipset Tilbyder", place: "Odda", linkOrPhone: null, email: null }) as any;
        const tipTry = await routes.closeProfileRequestAction(oaTip.id, { outcome: "profile_ready", notify: true, profilePath: "/opplevelse/fjordtur" });
        const noReply = await routes.closeProfileRequestAction(oaTip.id, { outcome: "no_action", profilePath: "/for-tilbydere" });
        same([tipTry.status, tipTry.body.error, sent.length - sentBefore, noReply.status, (db.prepare("SELECT profile_ref FROM profile_requests WHERE id = ?").get(oaTip.id) as any).profile_ref],
          [400, "no_reply_address", 1, 200, "/for-tilbydere"], "a-35: a tip has nobody to reply to; closed without a reply, any path on the site can be noted");
      } finally {
        try { dbFactory.__resetDbFactoryForTesting(); } catch { /* best-effort */ }
        if (prevExpPath === undefined) delete process.env.EXPERIENCES_DB_PATH; else process.env.EXPERIENCES_DB_PATH = prevExpPath;
        restoreModuleCache();
      }
    }

    // ── c: the check ─────────────────────────────────────────────────────
    setFlags({});
    same((await call("GET", `/api/marketplace/agents/${bare}/ai-sjekk`)).text, "FELL THROUGH", "c-01: off: the check's route is passed on");
    setFlags({ RFB_AI_SJEKK_ENABLED: true });
    db.prepare("UPDATE agent_knowledge SET phone = ? WHERE agent_id = ?").run("+47 912 34 567", withPhone).changes
      || db.prepare("INSERT INTO agent_knowledge (agent_id, phone) VALUES (?, ?)").run(withPhone, "+47 912 34 567");
    const tools = new Map<string, (args: any, extra?: any) => Promise<any>>();
    mcp.registerTools({ registerTool(name: string, _c: unknown, handler: any) { tools.set(name, handler); }, resource() {}, prompt() {}, registerResource() {}, registerPrompt() {} } as any, () => "test-client", () => undefined);
    const lokalInfo = async (agentId: string): Promise<string> => String((await tools.get("lokal_info")!({ agentId }, {})).content[0].text);
    for (const [label, agentId] of [["a profile without an owner", bare], ["a profile with a phone number", withPhone]] as const) {
      const viaCheck = await call("GET", `/api/marketplace/agents/${agentId}/ai-sjekk`);
      const viaTool = await lokalInfo(agentId);
      ok(viaCheck.status === 200 && viaCheck.json.success === true && viaCheck.json.card === viaTool && viaTool.length > 50,
        `c-02 (AK1): ${label}: the card of the check is, character for character, what lokal_info answers for the same producer`);
    }
    const shown = (await call("GET", `/api/marketplace/agents/${withPhone}/ai-sjekk`)).json;
    ok(shown.card.includes("912 34 567") && !shown.missing.includes("phone") && shown.missing.includes("products") && shown.missing.includes("opening_hours"),
      `c-03: a stored phone number is in the card, and «mangler» lists what the card lacks (${JSON.stringify(shown.missing)})`);
    same((await call("GET", `/api/marketplace/agents/${bare}/ai-sjekk`)).json.missing.includes("phone"), true, "c-04: a profile without a phone number: «telefon» is listed as missing");
    // Review of lokal#1828 (B1): category names alone are not listed products, so «varer» is still missing; one real product is enough.
    {
      const setProducts = (list: unknown[]) => {
        db.prepare("UPDATE agent_knowledge SET products = ? WHERE agent_id = ?").run(JSON.stringify(list), withPhone).changes
          || db.prepare("INSERT INTO agent_knowledge (agent_id, products) VALUES (?, ?)").run(withPhone, JSON.stringify(list));
        marketplaceRegistry.invalidateCache();
      };
      const check = async () => (await call("GET", `/api/marketplace/agents/${withPhone}/ai-sjekk`)).json;
      setProducts([{ name: "Honning" }, { name: "Egg" }]);
      const onlyCategories = await check();
      setProducts([{ name: "Honning" }, { name: "Lynghonning 500 g", price: "120 kr" }]);
      const withProduct = await check();
      setProducts([]);
      const none = await check();
      ok(onlyCategories.card.includes("**Kategorier:**") && !onlyCategories.card.includes("## Produkter (") && onlyCategories.missing.includes("products"),
        `c-04b: a card with category names only still lists «varer» as missing (${JSON.stringify(onlyCategories.missing)})`);
      ok(withProduct.card.includes("## Produkter (1 stk)") && withProduct.card.includes("Lynghonning 500 g") && !withProduct.missing.includes("products"),
        `c-04c: one listed product, and «varer» is not missing (${JSON.stringify(withProduct.missing)})`);
      ok(!none.card.includes("## Produkter (") && none.missing.includes("products"), "c-04d: no products at all: «varer» is missing, as before");
      // Approval list 2026-12-18, part 3 point 3: goods the owner has entered in the owner portal
      // («Ny vare») are in the catalog only. The card now lists them, so the check does not say
      // «Dette mangler: varer» to an owner who has entered goods.
      {
        const orderability = require("../services/owner-orderability") as typeof import("../services/owner-orderability");
        const added = orderability.addOwnerProduct(withPhone, { name: "Potetlefse", price: "45", unit: "pk" }, { db });
        ok(added.ok === true, `c-04e: «Ny vare» in the owner portal writes the product (${JSON.stringify(added)})`);
        const one = await check();
        ok(one.card.includes("## Produkter (1 stk)") && /\n- Potetlefse — kr 45\/pk {2}· id: [0-9a-f-]{36} {2}· availability: in_stock/.test(one.card) && !one.missing.includes("products"),
          `c-04f: the card lists the product with its price, id and availability, and «varer» is not missing (${JSON.stringify(one.missing)})`);
        same(one.card, await lokalInfo(withPhone), "c-04g: the card of the check is still what lokal_info answers");
        setFlags({});
        const flagOff = await lokalInfo(withPhone);
        ok(!flagOff.includes("Potetlefse") && !flagOff.includes("## Produkter ("), "c-04h: with RFB_AI_SJEKK_ENABLED off, lokal_info is as before: the catalog-only product is not in the card");
        setFlags({ RFB_AI_SJEKK_ENABLED: true });
        // Not in stock, a decimal price, a product the profile's own list has too, and rows the producer did not state.
        orderability.addOwnerProduct(withPhone, { name: "Flatbrød", price: "39,50", in_stock: false }, { db });
        orderability.addOwnerProduct(withPhone, { name: "Lynghonning 500 g", price: "130" }, { db });
        db.prepare("INSERT INTO products (id, agent_id, name, name_norm, price_nok, source) VALUES ('p-enr', ?, 'Syltetøy fra nettsiden', 'syltetøy fra nettsiden', 60, 'enrichment')").run(withPhone);
        db.prepare("INSERT INTO products (id, agent_id, name, name_norm, price_nok, unit, source, availability_source) VALUES ('p-adm', ?, 'Rømme', 'rømme', 55, 'boks', 'admin', 'admin_producer_confirmed')").run(withPhone);
        setProducts([{ name: "🧀 OST" }, { name: "Lynghonning 500 g", price: "120 kr" }]);
        const mixed = await check();
        const lines = String(mixed.card).split("\n").filter((l: string) => l.startsWith("- ") || l.startsWith("**"));
        ok(mixed.card.includes("## Produkter (4 stk)") && lines.length >= 5 && lines[0].startsWith("- Flatbrød — kr 39,50") && lines[0].includes("availability: out_of_stock")
          && lines[1].startsWith("- Potetlefse — kr 45/pk") && lines[2].startsWith("- Rømme — kr 55/boks"),
          `c-04i: the stated goods come first, by name: one that is not in stock says so, a list an admin entered for the producer counts too (${JSON.stringify(lines.slice(0, 5))})`);
        ok(lines.indexOf("**OST**") === 3 && lines[4].startsWith("- Lynghonning 500 g — 120 kr") && (String(mixed.card).match(/Lynghonning 500 g/g) || []).length === 1,
          "c-04j: then the profile's own list with its heading; a product both have stands once, as the profile writes it");
        ok(!mixed.card.includes("Syltetøy fra nettsiden"), "c-04k: a catalog row the producer did not state is not added to the card");
        same(mixed.card, await lokalInfo(withPhone), "c-04l: the card of the check is still what lokal_info answers");
        // Independent review 2026-12-18 (S1): the profile's list uses a name in capitals as a heading, and a heading
        // is printed whatever the owner's choice about prices. A catalog good written in capitals is still a good:
        // one line, with its id, and no heading made of its price. A heading in the profile's list («🧀 OST») does
        // not stand in for the good «Ost».
        orderability.addOwnerProduct(withPhone, { name: "HONNING", price: "120", unit: "kg" }, { db });
        orderability.addOwnerProduct(withPhone, { name: "Ost", price: "89" }, { db });
        const caps = await check();
        const capLines = String(caps.card).split("\n").filter((l: string) => l.startsWith("- ") || l.startsWith("**") || l.startsWith("_kr"));
        ok(caps.card.includes("## Produkter (6 stk)") && capLines.some((l: string) => /^- Honning — kr 120\/kg {2}· id: [0-9a-f-]{36}/.test(l)) && capLines.some((l: string) => l.startsWith("- Ost — kr 89"))
          && !caps.card.includes("HONNING") && capLines.filter((l: string) => l.startsWith("**")).join("|") === "**OST**" && !capLines.some((l: string) => l.startsWith("_kr")),
          `c-04o: a catalog good written in capitals is a product line with its id, not a heading (${JSON.stringify(capLines)})`);
        same(caps.card, await lokalInfo(withPhone), "c-04p: the card of the check is still what lokal_info answers");
        db.prepare("INSERT INTO owner_feature_settings (vertical, subject_id, key, value_json, set_by, admin_locked, set_at) VALUES ('rfb', ?, 'products.show_prices', 'false', 'owner', 0, ?)").run(withPhone, new Date().toISOString());
        const prevEnforce = process.env.OWNER_FEATURES_ENFORCE, prevSubjects = process.env.OWNER_FEATURES_ALLOWED_SUBJECTS;
        process.env.OWNER_FEATURES_ENFORCE = "1";
        process.env.OWNER_FEATURES_ALLOWED_SUBJECTS = `rfb:${withPhone}`;
        const noPrices = await check();
        ok(noPrices.card.includes("- Potetlefse") && !noPrices.card.includes("kr 45") && !noPrices.card.includes("kr 39,50"), "c-04m: an owner who hides prices hides them on the stated goods too");
        ok(noPrices.card.includes("- Honning") && noPrices.card.includes("- Ost") && !/kr 120|120 kr|kr 89|kr 55|\*\*kr|_kr/.test(noPrices.card),
          "c-04q: …also on a good written in capitals: no price anywhere in the card, as a line or as a heading");
        if (prevEnforce === undefined) delete process.env.OWNER_FEATURES_ENFORCE; else process.env.OWNER_FEATURES_ENFORCE = prevEnforce;
        if (prevSubjects === undefined) delete process.env.OWNER_FEATURES_ALLOWED_SUBJECTS; else process.env.OWNER_FEATURES_ALLOWED_SUBJECTS = prevSubjects;
        db.prepare("DELETE FROM owner_feature_settings WHERE subject_id = ? AND key = 'products.show_prices'").run(withPhone);
        db.prepare("DELETE FROM products WHERE agent_id = ?").run(withPhone);
        setProducts([]);
        ok((await check()).missing.includes("products"), "c-04n: the goods taken away again: «varer» is missing");
      }
    }
    process.env.OWNER_FEATURES_ENFORCE = "1";
    process.env.OWNER_FEATURES_ALLOWED_SUBJECTS = `rfb:${withPhone}`;
    db.prepare("INSERT INTO owner_feature_settings (vertical, subject_id, key, value_json, set_by, admin_locked, set_at) VALUES ('rfb', ?, 'contact.phone', 'false', 'admin', 1, ?)").run(withPhone, new Date().toISOString());
    const hidden = (await call("GET", `/api/marketplace/agents/${withPhone}/ai-sjekk`)).json;
    ok(hidden.success === true && !hidden.card.includes("912 34 567") && !hidden.card.replace(/\D/g, "").includes("91234567") && !hidden.missing.includes("phone") && hidden.card === await lokalInfo(withPhone),
      "c-05 (AK2): a phone number the owner hides is not in the card, is not listed as missing, and the card is still lokal_info's answer");
    delete process.env.OWNER_FEATURES_ENFORCE;
    delete process.env.OWNER_FEATURES_ALLOWED_SUBJECTS;
    db.prepare("UPDATE agents SET catalog_hidden = 1 WHERE id = ?").run(withPhone);
    const gone = await call("GET", `/api/marketplace/agents/${withPhone}/ai-sjekk`);
    const unknown = await call("GET", "/api/marketplace/agents/00000000-0000-0000-0000-000000000000/ai-sjekk");
    db.prepare("UPDATE agents SET catalog_hidden = 0 WHERE id = ?").run(withPhone);
    ok(gone.status === 404 && unknown.status === 404 && gone.text === unknown.text && (await call("GET", "/api/marketplace/agents/not-an-id!/ai-sjekk")).status === 404,
      "c-06: a profile that is hidden answers exactly like an id that does not exist");
    const visibility = require("../services/agent-visibility") as typeof import("../services/agent-visibility");
    const prevById = process.env[visibility.BY_ID_VISIBILITY_FLAG];
    process.env[visibility.BY_ID_VISIBILITY_FLAG] = "1";
    db.prepare("UPDATE agents SET is_active = 0 WHERE id = ?").run(withPhone);
    const inactive = await call("GET", `/api/marketplace/agents/${withPhone}/ai-sjekk`);
    db.prepare("UPDATE agents SET is_active = 1 WHERE id = ?").run(withPhone);
    if (prevById === undefined) delete process.env[visibility.BY_ID_VISIBILITY_FLAG]; else process.env[visibility.BY_ID_VISIBILITY_FLAG] = prevById;
    ok(inactive.status === 404 && inactive.text === unknown.text, "c-06b: with the shared by-id rule switched on, a profile that is not active answers the same way");
    const day = new Date().toISOString().slice(0, 10);
    ok((db.prepare("SELECT checks FROM ai_sjekk_daily WHERE day = ?").get(day) as any)?.checks >= 5 && Object.keys(db.prepare("SELECT * FROM ai_sjekk_daily").get() as object).join() === "day,checks",
      "c-07 (AK7): the checks are counted per day, and nothing else about them is stored");
    const fullYear = { humanViews: { value: 120 }, aiDeliveries: { value: 34 }, labels: { nb: { humanViews: "siden januar", aiDeliveries: "siden januar" } } };
    same([sjekk.aiSjekkStats({ publicCounts: false, year: fullYear }), sjekk.aiSjekkStats({ publicCounts: true, year: fullYear })?.humanViews, sjekk.aiSjekkStats({ year: { ...fullYear, humanViews: undefined } }), sjekk.aiSjekkStats(null)],
      [null, 120, null, null], "c-08: no numbers for a profile that does not show public numbers, even when the numbers are there; none when a number is missing");
    same(sjekk.aiSjekkStats({ year: { humanViews: { value: 120 }, aiDeliveries: { value: 34 }, labels: { nb: { humanViews: "siden januar", aiDeliveries: "siden januar" } } } }),
      { humanViews: 120, humanViewsPeriod: "siden januar", aiDeliveries: 34, aiDeliveriesPeriod: "siden januar" }, "c-09: the numbers are the profile's public numbers, with their period");
    same(agentsBefore(), snapshot, "k-03 (AK6): the check changes no profile either (every row is as it was)");
    {
      // The check's own limit (review, M25): sixty lookups an hour from one address.
      let n = 0;
      let last = 200;
      while (n < 70 && last !== 429) { last = (await call("GET", `/api/marketplace/agents/${bare}/ai-sjekk`)).status; n++; }
      ok(last === 429 && n > 1 && n <= 61, `c-10: the check refuses the lookups after the sixtieth from one address within the hour (refused at call ${n} here, after the ones above)`);
    }
    {
      // The real wiring (review, M36–M38): this file builds its own app, so the lines that mount the routes and place the links are read from the source.
      const indexSrc = fs.readFileSync(path.join(__dirname, "..", "index.ts"), "utf8");
      const seoSrc = fs.readFileSync(path.join(__dirname, "seo.ts"), "utf8");
      const oaSrc = fs.readFileSync(path.join(__dirname, "experiences-seo.ts"), "utf8");
      const at = (needle: string) => indexSrc.indexOf(needle);
      ok(at('app.get(["/selger", "/selger.html"], serveSelgerWithFlags);') > 0 && at('app.get(["/selger", "/selger.html"], serveSelgerWithFlags);') < at("app.use(express.static(path.join(__dirname, \"public\")"),
        "w-01: index.ts serves /selger with the switches, before the static files");
      ok(at('app.use("/api/marketplace", rfbAiSjekkRoutes);') > 0 && at('app.use("/api/marketplace", rfbAiSjekkRoutes);') < at('app.use("/api/marketplace", marketplaceRoutes);'), "w-02: index.ts mounts the check's route, before the marketplace routes");
      ok(at('app.use("/", createProfileRequestsRouter("rfb", rfbProfileRequestPage));') > 0 && at('app.use("/admin/profile-requests", adminLimiter, adminProfileRequestsRouter);') > 0
        && oaSrc.includes('router.use(createProfileRequestsRouter("opplevagent", '), "w-03: the forms of both sites and the admin queue are mounted");
      ok(seoSrc.includes("${rfbFooterTipsLinkHtml(lang") && seoSrc.includes('${rfbSearchTipsHtml(lang === "en" ? "en" : "no", q)}')
        && (oaSrc.match(/opplevagentEntryLinksHtml\(/g) || []).length === 2 && oaSrc.includes("opplevagentEntryLinksHtml({ selfRegisterPath: null, q })"),
        "w-04: the footer link, the link under an empty search (with the search text) and Opplevagent's two link lines are placed in the pages");
    }

    // ── s: /selger ───────────────────────────────────────────────────────
    const raw = fs.readFileSync(path.join(__dirname, "..", "public", "selger.html"), "utf8");
    setFlags({});
    same((await call("GET", "/selger")).text, "FELL THROUGH", "s-01: off: /selger is passed on to the file as it is");
    const sjekkOn = { RFB_AI_SJEKK_ENABLED: "1" };
    const formsOn = { RFB_PROFILE_REQUESTS_ENABLED: "1" };
    const bothOn = { ...sjekkOn, ...formsOn };
    same([sjekk.selgerFlags({}), Object.keys(sjekk.selgerFlags(formsOn).texts), "makeProfile" in sjekk.selgerFlags(sjekkOn).texts, "title" in sjekk.selgerFlags(sjekkOn).texts],
      [{ aiSjekk: false, profileRequests: false, texts: {} }, ["makeProfile"], false, true], "s-02: the page is given the texts of the switches that are on, and no others");
    // Review finding S1: the file that is served while the switches are off holds none of the texts.
    const flat = (v: unknown): string[] => (typeof v === "string" ? [v] : v && typeof v === "object" ? Object.values(v as object).flatMap(flat) : []);
    const newTexts = flat(sjekk.selgerFlags(bothOn).texts);
    const phrases = newTexts.flatMap((t) => t.split("{navn}")).map((t) => t.replace(/^[\s.:]+|[\s.:]+$/g, "")).filter((t) => t.includes(" "));
    const alreadyThere = ["Med i AI-søk", "Vi fant ikke"]; // on main: a label in the owner's dashboard, and the start of another sentence («Vi fant ikke noe å fylle ut automatisk»)
    same([newTexts.length, phrases.filter((t) => !alreadyThere.includes(t)).filter((t) => raw.includes(t)), ["Sidevisninger", "Se kortet", "Henter …", "Ta over profilen", "Registrer deg selv", "tar to minutter", "tar et par minutter", "Prøv en annen skrivemåte"].filter((t) => raw.includes(t))],
      [20, [], []], "s-02b (review S1): selger.html itself holds none of the texts of the check or of the link to the form");
    ok(phrases.includes("Se hva AI-assistenter får vite om gården din") && phrases.includes("Dette får en AI-assistent når noen spør om") && phrases.includes("Prøv en annen skrivemåte. Finner vi deg ikke da heller, står du trolig ikke oppført ennå")
      && phrases.includes("La oss lage profilen for deg") && phrases.includes("Det er gratis og tar et par minutter"), "s-02c: the texts that are looked for are the approved ones (P4-02, P4-03: approved 2026-12-18)");
    const line = sjekk.selgerFlagsScript({ ...bothOn });
    ok(line.startsWith(`<script>${sjekk.SELGER_FLAGS_MARK}={`) && line.endsWith("};</script>") && !line.slice(8, -9).includes("<") && JSON.stringify(JSON.parse(line.slice(`<script>${sjekk.SELGER_FLAGS_MARK}=`.length, -10))) === JSON.stringify(sjekk.selgerFlags(bothOn)),
      "s-02d: the line is the switches and the texts as JSON, with no «<» inside the script");
    setFlags({ RFB_AI_SJEKK_ENABLED: true });
    const served = await call("GET", "/selger");
    ok(served.status === 200 && served.text.includes(sjekk.SELGER_FLAGS_MARK) && /"aiSjekk":true/.test(served.text) && /"profileRequests":false/.test(served.text)
      && served.text.replace(sjekk.selgerFlagsScript() + "\n", "") === raw, "s-03: on: the page is the file plus one line with the switches");

    const script = selgerScript();
    const matches = [{ id: bare, name: "Testgården <i>Uteneier</i>", city: "Lom", categories: ["honey"], similarity: 96, isClaimed: false, isVerified: false }];
    const fetched: string[] = [];
    const pageFetch = (hits: unknown[], card: Record<string, unknown>) => async (url: string) => {
      fetched.push(String(url));
      if (String(url).includes("/find-match")) return jsonResponse({ success: true, matches: hits });
      if (String(url).includes("/ai-sjekk")) return jsonResponse(card);
      return jsonResponse({ success: false }, 404);
    };
    const cardBody = { success: true, agentId: bare, name: "Testgården <i>Uteneier</i>", city: "Lom", claimed: false, card: "# Testgården <b>Uteneier</b>\n📍 Lom", missing: ["products", "phone"], stats: { humanViews: 1200, humanViewsPeriod: "siden januar", aiDeliveries: 340, aiDeliveriesPeriod: "siden januar" } };
    const flagsOn = `var __SELGER_FLAGS = ${JSON.stringify(sjekk.selgerFlags(bothOn))};\n`;
    {
      const page = runPage(flagsOn + script, pageFetch(matches, cardBody), { pathname: "/selger" });
      same([page.el("findTitle").textContent, page.el("findLede").textContent, page.el("btnFind").textContent],
        ["Se hva AI-assistenter får vite om gården din", "Skriv navnet på gården, butikken eller bedriften.", "Sjekk"], "s-10 (T10): the heading, the field text and the button are the draft's");
      page.el("findName").value = "Testgården";
      page.el("btnFind").click();
      await settle();
      const panel = page.el("aiSjekkSlot").innerHTML;
      ok(fetched.some((u) => u.endsWith(`/agents/${bare}/ai-sjekk`)), "s-11: one hit: the page fetches the card for it at once");
      ok(panel.includes("# Testgården &lt;b&gt;Uteneier&lt;/b&gt;") && !panel.includes("<b>Uteneier</b>"), "s-12: the card is shown as text (markup in it is escaped)");
      ok(panel.includes("Dette får en AI-assistent når noen spør om Testgården &lt;i&gt;Uteneier&lt;/i&gt;:") && !panel.includes("<i>Uteneier</i>"), "s-12b: the name in the line above the card is text");
      const panelText = visibleText(panel);
      ok(panelText.includes("Dette mangler: varer, telefon") && panelText.includes("Det er gratis og tar et par minutter.") && panel.includes('id="btnAiSjekkClaim">Ta over profilen</button>'),
        `s-13 (T10): «Dette mangler», the button «Ta over profilen» and «Det er gratis og tar et par minutter.» (${panelText.slice(-160)})`);
      ok(panelText.includes("Sidevisninger: 1 200 (siden januar)") && panelText.includes("Med i AI-søk: 340 (siden januar)"), "s-14: the profile's public numbers, with their period");
      ok(!/øverst|først i|flere kunder|garanter/i.test(panelText), "s-15: the panel promises no placement and no sales");
      const list = page.el("findMatchList").innerHTML;
      ok(list.includes("Testgården &lt;i&gt;Uteneier&lt;/i&gt;") && !list.includes("<i>Uteneier</i>") && list.includes(`data-sjekk-id="${bare}"`) && list.includes("Se kortet"), "s-16: the hit is listed as text, with «Se kortet»");
      ok(/href="\/lag-profilen\?navn=Testg%C3%A5rden&amp;sted="[^>]*>La oss lage profilen for deg<\/a>/.test(list), "s-17: under the hits: «La oss lage profilen for deg», with the search filled in");
      same(page.context.claimSource, "organic", "s-18: before the button: the source of a take-over is the ordinary one");
      same([page.context.aiSjekkClaimSource(bare, "organic"), page.context.aiSjekkClaimSource("another-id", "organic")], ["ai_sjekk", "organic"],
        "s-18b (AK7): the ordinary button in the list also counts as the check for a profile whose card was shown, and not for another");
      page.el("btnAiSjekkClaim").click();
      await settle();
      same(page.context.claimSource, "ai_sjekk", "s-19 (AK7): a take-over started from the check is marked as such");
    }
    {
      const page = runPage(flagsOn + script, pageFetch([], cardBody), { pathname: "/selger" });
      page.el("findName").value = "Ola's <b>Gård</b>";
      page.el("findCity").value = "Lom";
      page.el("btnFind").click();
      await settle();
      same([page.el("findNoMatchTitle").textContent, page.el("btnShowRegForm").textContent], ["Vi fant ikke Ola's <b>Gård</b>. Prøv en annen skrivemåte. Finner vi deg ikke da heller, står du trolig ikke oppført ennå.", "Registrer deg selv"],
        "s-20 (T10): no hit: «Vi fant ikke {navn}. Prøv en annen skrivemåte. Finner vi deg ikke da heller, står du trolig ikke oppført ennå.» and «Registrer deg selv»");
      ok(!page.el("findNoMatchTitle").innerHTML.includes("<b>"), "s-21: the name in that sentence is text");
      const extra = page.el("findNoMatchExtra").innerHTML;
      ok(extra.includes(">La oss lage profilen for deg</a>") && extra.includes("navn=Ola's%20%3Cb%3EG%C3%A5rd%3C%2Fb%3E&amp;sted=Lom".replace("'", "&#39;")) && !extra.includes("<b>"),
        `s-22: the second choice, «La oss lage profilen for deg», carries the name and the place, escaped (${extra.slice(0, 200)})`);
    }
    {
      // Review finding S3: the card an assistant gets ends with a link whose address has «utm_medium=mcp». The page shows the link by its label.
      const real = mcp.buildLokalInfoCard(bare)!.text;
      ok(/\[[^\]]+\]\(https?:\/\/[^)]*utm_medium=mcp[^)]*\)/.test(real), "s-26a: the tool answer has a link with «utm_medium=mcp» in its address (what the page must not show as text)");
      const evil = "\n[klikk](https://a.example/x?y=1\"onmouseover=\"z) [js](javascript:alert(1)) [<img src=x>](https://b.example/p)";
      const page = runPage(flagsOn + script, pageFetch(matches, { ...cardBody, card: real + evil }), { pathname: "/selger" });
      page.el("findName").value = "Testgården";
      page.el("btnFind").click();
      await settle();
      const panel = page.el("aiSjekkSlot").innerHTML;
      const shown = visibleText(panel);
      ok(!rule7.test(shown), `s-26 (review S3): nothing from rule 7 in what the producer reads in the check (${(shown.match(rule7) || [""])[0]})`);
      const vcard = /<a href="(https?:\/\/[^"?]+\/vcard)" target="_blank" rel="noopener">([^<]+)<\/a>/.exec(panel);
      ok(!!vcard && /vCard/.test(vcard[2]) && !/utm_|mcp/i.test(vcard[1]), `s-27: the contact-card link is shown by its label and leads to the address without the tracking part (${vcard?.[1]})`);
      ok(panel.includes('<a href="https://a.example/x" target="_blank" rel="noopener">klikk</a>') && !panel.includes("onmouseover=\"") && panel.includes("[js](javascript:alert(1))")
        && panel.includes("&lt;img src=x&gt;") && !panel.includes("<img"), "s-28: a link in a card cannot add an attribute or markup, and only http(s) addresses become links");
      same(mcp.buildLokalInfoCard(bare)!.text, real, "s-29: the tool answer itself is not changed by the page");
    }
    {
      // Review note 2: the check says no (the hourly limit, an error): the page says so.
      for (const [label, respond] of [["429", async () => jsonResponse({ success: false, error: "For mange oppslag" }, 429)], ["a broken answer", async () => { throw new Error("offline"); }]] as Array<[string, () => Promise<unknown>]>) {
        const page = runPage(flagsOn + script, async (url: string) => (String(url).includes("/find-match") ? jsonResponse({ success: true, matches }) : respond()), { pathname: "/selger" });
        page.el("findName").value = "Testgården";
        page.el("btnFind").click();
        await settle();
        same(visibleText(page.el("aiSjekkSlot").innerHTML), "Vi fikk ikke hentet kortet akkurat nå. Prøv igjen om litt.", `s-30: ${label} from the check: a line says the card could not be fetched`);
        same(page.context.aiSjekkClaimSource(bare, "organic"), "organic", `s-30b: ${label}: no card was shown, so a take-over is not counted as the check`);
      }
    }
    {
      // AI assistants get no card for the profile (the owner's choice): trying again would not help, so the page says what is so.
      const named = matches.map((m: any) => ({ ...m, name: "$& <b>Gård</b>" }));
      const page = runPage(flagsOn + script, async (url: string) => (String(url).includes("/find-match") ? jsonResponse({ success: true, matches: named }) : jsonResponse({ success: false, error: "Agent ikke funnet" }, 404)), { pathname: "/selger" });
      page.el("findName").value = "Testgården";
      page.el("btnFind").click();
      await settle();
      const panel = page.el("aiSjekkSlot").innerHTML;
      ok(panel.includes(">AI-assistenter får ikke kortet til $&amp; &lt;b&gt;Gård&lt;/b&gt; fra oss nå. Enten er det slått av under «Mine valg», eller så er profilen ny og ikke gjennomgått ennå.</p>") && !panel.includes("Prøv igjen"),
        `s-31: 404 from the check: the page says so, with the name as text (${panel})`);
      same(page.context.aiSjekkClaimSource(bare, "organic"), "organic", "s-31b: 404: no card was shown, so a take-over is not counted as the check");
    }
    {
      const page = runPage(`var __SELGER_FLAGS = ${JSON.stringify(sjekk.selgerFlags(sjekkOn))};\n` + script, pageFetch([], cardBody), { pathname: "/selger" });
      page.el("findName").value = "Ingen Gård";
      page.el("btnFind").click();
      await settle();
      same(page.el("findNoMatchExtra").innerHTML, "", "s-23: with the forms switched off, the check shows no link to them");
    }
    {
      // Without the switches the page is the old one.
      fetched.length = 0;
      const page = runPage(script, pageFetch(matches, cardBody), { pathname: "/selger" });
      page.el("findName").value = "Testgården";
      page.el("btnFind").click();
      await settle();
      const list = page.el("findMatchList").innerHTML;
      ok(!fetched.some((u) => u.includes("/ai-sjekk")) && !list.includes("Se kortet") && !list.includes("aiSjekkSlot") && !list.includes("lag-profilen") && page.el("btnFind").textContent === "Sjekk registeret",
        "s-24: off: no card is fetched, no «Se kortet», no link to the form, and the button reads as before");
      const none = runPage(script, pageFetch([], cardBody), { pathname: "/selger" });
      none.el("findName").value = "Ingen Gård";
      none.el("btnFind").click();
      await settle();
      same([none.el("findNoMatchExtra").innerHTML, none.el("findNoMatchTitle").innerHTML], ["", ""], "s-25: off, no hit: the block is left as the file has it");
    }

    // ── l: the links ─────────────────────────────────────────────────────
    const on = { RFB_PROFILE_REQUESTS_ENABLED: "1", OPPLEVAGENT_PROFILE_REQUESTS_ENABLED: "1" };
    ok(links.rfbFooterTipsLinkHtml("no", on).includes('href="/tips-oss"') && links.rfbFooterTipsLinkHtml("en", on).includes('href="/en/tips-oss"')
      && visibleText(links.rfbFooterTipsLinkHtml("no", on)) === texts.tipsLinkLabel("rfb", "no"), "l-01: the footer link, per language");
    const empty = links.rfbSearchTipsHtml("no", "finnes ikke", on);
    ok(visibleText(empty).includes(texts.tipsLinkLead("rfb", "no")) && empty.includes('href="/tips-oss'), `l-02: under an empty search: the question and the link (${visibleText(empty)})`);
    const oaLinks = links.opplevagentEntryLinksHtml({ selfRegisterPath: null, q: "Ola's <b>" }, on);
    ok(oaLinks.includes('href="/for-tilbydere/lag-profilen') && oaLinks.includes('href="/for-tilbydere/tips') && !oaLinks.includes("<b>"), "l-03: «For tilbydere»: both links, the search escaped");
    same(links.opplevagentEntryLinksHtml({ selfRegisterPath: null }, { RFB_PROFILE_REQUESTS_ENABLED: "1" }), "", "l-04: Rett fra Bonden's switch does not open Opplevagent's links");
    ok(![links.rfbFooterTipsLinkHtml("no", on), empty, oaLinks].some((h) => rule7.test(visibleText(h))), "l-05: no word from rule 7 in the links");
  } catch (err: any) {
    failed++;
    failures.push("unexpected error: " + String(err?.stack || err));
  } finally {
    (emailMod.emailService as any).sendRaw = realSendRaw;
    if (server) await new Promise<void>((resolve) => server!.close(() => resolve()));
    for (const k of ENV_KEYS) { if (prevEnv[k] === undefined) delete process.env[k]; else process.env[k] = prevEnv[k]; }
    initMod.__setDbForTesting(prevDb as any);
    try { db.close(); } catch { /* closed */ }
  }
  return { passed, failed, failures };
}

if (require.main === module) {
  runProdusentloftetP4Tests({ log: true }).then((r) => {
    console.info(`\n${r.passed} passed, ${r.failed} failed`);
    if (r.failed) { for (const f of r.failures) console.info("  - " + f); process.exit(1); }
    process.exit(0);
  });
}
