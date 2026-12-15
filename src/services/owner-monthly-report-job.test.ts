/**
 * owner-monthly-report-job.test.ts — the monthly owner report's send job
 * (A2A dev-request 2026-12-15-produsentloftet-p3-synlighetsrapporten-ut).
 *
 *   AK1  the preview shows «Dette spurte folk om da de fant deg» and «Én ting
 *        du kan gjøre» for a profile with searches and a missing field, and
 *        leaves them out for a profile with neither;
 *   AK2  the dry run lists the recipients with numbers, and each number equals
 *        the owner portal's own reader for the same period;
 *   AK3  no owner, notify.report «aldri» and a month of zeros get no e-mail;
 *   AK4  the unsubscribe link in a sent report sets notify.report to «aldri»
 *        with one request;
 *   plus the guards (blocklist, bounce, quarantine, Microsoft hold), the
 *   ledger (never twice), the control copy, the tick's window and the flag.
 *
 * Own in-memory DB, fixed clock, injected sender and MX lookup: nothing is
 * sent and nothing leaves the process. Every env var the code reads is set
 * (or cleared) explicitly and restored in finally.
 */

import http from "http";
import express from "express";
import Database from "better-sqlite3";
import * as initMod from "../database/init";
import {
  OWNER_REPORT_PROMISE,
  OWNER_REPORT_SEARCHES_HEADING,
  OWNER_REPORT_SUGGESTION_HEADING,
  OWNER_REPORT_SUGGESTIONS,
  buildOwnerMonthlyReport,
  parseReportMonth,
} from "./owner-monthly-report";
import {
  OWNER_REPORT_REPLY_TO,
  ownerReportMonthStatus,
  ownerReportRunMarkdown,
  ownerReportSendWindowOpen,
  resolveOwnerReportRecipient,
  runOwnerMonthlyReport,
  tickOwnerMonthlyReport,
  type OwnerReportMail,
} from "./owner-monthly-report-job";
import { reserveOwnerReportSend } from "./owner-report-ledger";
import { OWNER_MONTHLY_REPORT_SEND_FLAG, isOwnerMonthlyReportSendEnabled } from "./owner-report-flag";
import { countContactClicksByKind, getOwnerStats } from "./owner-stats-service";
import { ownerFeatureRegistryFor } from "../owner-features/registry";
import { REPORT_ANSWER_ON } from "./owner-report-flag";
import ownerReportPreviewRouter, { __setOwnerReportPreviewDbForTesting } from "../routes/admin-owner-report-preview";
import ownerMonthlyReportAdminRouter, { __setOwnerMonthlyReportAdminForTesting } from "../routes/admin-owner-monthly-report";
import rapportAvmeldRouter, { REPORT_AGAIN_BY_CONTACT, __setRapportAvmeldDbForTesting } from "../routes/rapport-avmeld";

export interface TestSummary {
  passed: number;
  failed: number;
  failures: string[];
}

const CHROME_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";
// Fixed clock: Saturday 5 Dec 2026, 10:00 UTC = 11:00 in Oslo → the report month is 2026-11, the send window is open.
const NOW = Date.parse("2026-12-05T10:00:00Z");
const MONTH = "2026-11";

export async function runOwnerMonthlyReportJobTests(opts: { log?: boolean } = {}): Promise<TestSummary> {
  const log = opts.log ?? false;
  const s: TestSummary = { passed: 0, failed: 0, failures: [] };
  const ok = (cond: boolean, label: string) => {
    if (cond) {
      s.passed++;
      if (log) console.log(`  ok ${label}`);
    } else {
      s.failed++;
      s.failures.push(`✗ ${label}`);
      if (log) console.log(`  ✗ ${label}`);
    }
  };

  const saved: Record<string, string | undefined> = {};
  const setEnv = (k: string, v: string | undefined) => {
    if (!(k in saved)) saved[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  };
  const KEY = "owner-report-job-test-key";
  setEnv("ADMIN_KEY", KEY);
  setEnv("ANALYTICS_ADMIN_KEY", undefined);
  setEnv("UNSUBSCRIBE_TOKEN_SECRET", "owner-report-job-test-secret");
  setEnv("APP_URL", "https://report.example.test");
  setEnv("PROFILE_AI_DELIVERIES_COUNTING_SINCE", "2026-09-01");
  setEnv("ANALYTICS_ROLLUP_READ", undefined);
  setEnv("OUTREACH_SEED_RECIPIENTS", undefined);
  setEnv("OWNER_PAUSE_ENABLED", undefined);
  setEnv("OWNER_VISIBILITY_ENFORCE_BY_ID", undefined);
  setEnv("OWNER_FEATURES_ENFORCE", undefined);
  setEnv(OWNER_MONTHLY_REPORT_SEND_FLAG, undefined);

  const db = new Database(":memory:");
  let server: http.Server | null = null;
  try {
    initMod.__initSchemaForTesting(db as any);
    __setOwnerReportPreviewDbForTesting(db as any);
    __setRapportAvmeldDbForTesting(db as any);

    // ── Fixture ──────────────────────────────────────────────────────────
    const insertAgent = db.prepare(
      `INSERT INTO agents (id, name, description, provider, contact_email, url, role, api_key, vertical_id, claimed_at, is_active, catalog_hidden, is_vetted, origin)
       VALUES (?, ?, 'test agent', 'test', '', 'https://example.no', 'producer', ?, ?, ?, 1, ?, ?, 'discovery')`,
    );
    const agent = (id: string, name: string, o: { claimedAt?: string | null; vertical?: string; hidden?: number; vetted?: number } = {}) =>
      insertAgent.run(id, name, `key-${id}`, o.vertical ?? "rfb", o.claimedAt === undefined ? "2026-01-01T00:00:00Z" : o.claimedAt, o.hidden ?? 0, o.vetted ?? 1);
    const claim = db.prepare(
      `INSERT INTO agent_claims (id, agent_id, claimant_name, claimant_email, status, created_at, verified_at)
       VALUES (?, ?, 'Eier (test)', ?, ?, ?, ?)`,
    );
    const knowledge = db.prepare(
      `INSERT INTO agent_knowledge (agent_id, email, phone, about, opening_hours, products) VALUES (?, ?, ?, ?, ?, ?)`,
    );
    const HOURS = JSON.stringify([{ day: "lørdag", open: "10:00", close: "14:00" }]);
    const PRODUCTS = JSON.stringify([{ name: "Egg" }]);
    const daily = db.prepare("INSERT INTO agent_view_daily (day, agent_id, view_source, city, view_count) VALUES (?, ?, 'direct', '', ?)");
    const pv = db.prepare(
      `INSERT INTO analytics_page_views (path, source, user_agent_hash, session_id, is_owner, status_code, vertical_id, created_at)
       VALUES (?, 'direct', 'h', ?, 0, 200, 'rfb', ?)`,
    );
    const deliv = db.prepare("INSERT INTO profile_ai_deliveries (vertical_id, profile_id, day, channel, ai_vendor, count) VALUES ('rfb', ?, ?, 'mcp', 'chatgpt', ?)");
    const click = db.prepare("INSERT INTO contact_clicks (agent_id, kind, session_id, is_bot, created_at) VALUES (?, ?, ?, 0, ?)");
    const conv = db.prepare("INSERT INTO conversations (id, seller_agent_id, query_text, created_at) VALUES (?, ?, ?, ?)");
    const active = (id: string, n = 2) => deliv.run(id, "2026-11-12", n);

    // The raw floor of the views: 1 Oct (the first raw row for anyone).
    db.prepare("INSERT INTO analytics_agent_views (agent_id, agent_name, created_at) VALUES ('j-a', 'Bakken Gård', '2026-10-01 08:00:00')").run();
    // The click tracking's first day: long before the month.
    click.run("j-other", "phone", "c0", "2026-06-01 10:00:00");

    // j-a: owner by a verified claim; views, AI fetches, clicks and searches in November; opening hours missing.
    agent("j-a", "Bakken Gård");
    claim.run("cl-a-old", "j-a", "gammel@bakken.example", "verified", "2026-01-01T00:00:00Z", "2026-01-01T00:00:00Z");
    claim.run("cl-a-new", "j-a", "Eier@Bakken.example", "verified", "2026-03-01T00:00:00Z", "2026-03-01T00:00:00Z");
    claim.run("cl-a-pend", "j-a", "annen@bakken.example", "pending", "2026-11-01T00:00:00Z", null);
    knowledge.run("j-a", "post@bakken.example", "+47 000 00 001", "Om gården.", "[]", PRODUCTS);
    const pathA = "/produsent/bakken-gard";
    pv.run(pathA, `s1:${CHROME_UA}`, "2026-11-03 10:00:00");
    pv.run(pathA, `s1:${CHROME_UA}`, "2026-11-03 10:02:00");
    pv.run(pathA, `s2:${CHROME_UA}`, "2026-11-20 10:00:00");
    pv.run(pathA, `s3:${CHROME_UA}`, "2026-11-30 22:00:00");
    deliv.run("j-a", "2026-11-02", 4);
    deliv.run("j-a", "2026-11-28", 3);
    click.run("j-a", "phone", "c1", "2026-11-04 10:00:00");
    click.run("j-a", "website", "c2", "2026-11-15 10:00:00");
    conv.run("cv1", "j-a", "rå honning", "2026-11-05 10:00:00");
    conv.run("cv2", "j-a", "rå honning", "2026-11-06 10:00:00");
    conv.run("cv3", "j-a", "egg hamar", "2026-11-07 10:00:00");
    conv.run("cv4", "j-a", "poteter", "2026-10-07 10:00:00"); // October: not this month
    conv.run("cv5", "j-a", "ring ola 91234567", "2026-11-08 10:00:00"); // a phone number: never shown
    conv.run("cv6", "j-a", "økologiske egg", "2026-11-09 10:00:00"); // organic claim, no Debio status shown: left out
    conv.run("cv7", "j-a", "gulrot", "2026-11-10 10:00:00");
    conv.run("cv8", "j-a", "lammekjøtt", "2026-11-11 10:00:00"); // a fourth term: at most three are shown

    // j-full: owner with nothing missing and no searches.
    agent("j-full", "Fullført Gård");
    claim.run("cl-full", "j-full", "eier@fullfort.example", "verified", "2026-02-01T00:00:00Z", "2026-02-01T00:00:00Z");
    knowledge.run("j-full", "post@fullfort.example", "+47 000 00 002", "Om gården.", HOURS, PRODUCTS);
    active("j-full");
    daily.run("2026-09-15", "j-full", 9); // before the raw floor, outside the month: never in November's number

    // AK3: no owner (with activity), notify.report off, a month of zeros.
    agent("j-noowner", "Uten Eier", { claimedAt: null });
    knowledge.run("j-noowner", "post@uteneier.example", "+47 000 00 003", "Om.", HOURS, PRODUCTS);
    active("j-noowner", 9);
    agent("j-off", "Av Gård");
    claim.run("cl-off", "j-off", "eier@avgard.example", "verified", "2026-02-01T00:00:00Z", "2026-02-01T00:00:00Z");
    active("j-off");
    db.prepare(
      `INSERT INTO owner_feature_settings (vertical, subject_id, key, value_json, set_by, admin_locked, set_at)
       VALUES ('rfb', 'j-off', 'notify.report', '"off"', 'owner', 0, '2026-11-01T00:00:00Z')`,
    ).run();
    agent("j-zero", "Stille Gård");
    claim.run("cl-zero", "j-zero", "eier@stille.example", "verified", "2026-02-01T00:00:00Z", "2026-02-01T00:00:00Z");
    click.run("j-zero", "phone", "cz", "2026-11-04 10:00:00"); // a click alone is not «activity»

    // A stored «hvert kvartal». The choice is not open in «Mine valg» yet, so
    // the default (monthly) applies; the quarterly rule itself is covered with
    // a live registry in routes/admin-owner-report-preview.test.ts.
    agent("j-quarter", "Kvartal Gård");
    claim.run("cl-quarter", "j-quarter", "eier@kvartal.example", "verified", "2026-02-01T00:00:00Z", "2026-02-01T00:00:00Z");
    active("j-quarter");
    db.prepare(
      `INSERT INTO owner_feature_settings (vertical, subject_id, key, value_json, set_by, admin_locked, set_at)
       VALUES ('rfb', 'j-quarter', 'notify.report', '"quarterly"', 'owner', 0, '2026-11-01T00:00:00Z')`,
    ).run();

    // Guards.
    agent("j-block", "Sperret Gård");
    claim.run("cl-block", "j-block", "eier@sperret.example", "verified", "2026-02-01T00:00:00Z", "2026-02-01T00:00:00Z");
    active("j-block");
    db.prepare("INSERT INTO agent_blocklist (identifier_type, identifier_value, reason) VALUES ('email', 'eier@sperret.example', 'test')").run();
    agent("j-bounce", "Retur Gård");
    claim.run("cl-bounce", "j-bounce", "eier@retur.example", "verified", "2026-02-01T00:00:00Z", "2026-02-01T00:00:00Z");
    active("j-bounce");
    db.prepare("INSERT INTO email_bounces (email, bounced_at, bounce_type) VALUES ('Eier@Retur.example', '2026-10-01T00:00:00Z', 'hard')").run();
    agent("j-softbounce", "Myk Retur Gård");
    claim.run("cl-soft", "j-softbounce", "eier@mykretur.example", "verified", "2026-02-01T00:00:00Z", "2026-02-01T00:00:00Z");
    active("j-softbounce");
    db.prepare("INSERT INTO email_bounces (email, bounced_at, bounce_type) VALUES ('eier@mykretur.example', '2026-10-01T00:00:00Z', 'soft')").run();
    agent("j-hidden", "Skjult Gård", { hidden: 1 });
    claim.run("cl-hidden", "j-hidden", "eier@skjult.example", "verified", "2026-02-01T00:00:00Z", "2026-02-01T00:00:00Z");
    active("j-hidden");
    agent("j-ms", "Hotmail Gård");
    claim.run("cl-ms", "j-ms", "eier.gard@hotmail.com", "verified", "2026-02-01T00:00:00Z", "2026-02-01T00:00:00Z");
    active("j-ms");
    // Ownership granted without a claim row: the profile's own address.
    agent("j-profile", "Tildelt Gård");
    knowledge.run("j-profile", "Post@Tildelt.example", "+47 000 00 004", "Om.", HOURS, PRODUCTS);
    active("j-profile");
    // Owner by claimed_at with no address anywhere.
    agent("j-noaddr", "Adresseløs Gård");
    active("j-noaddr");
    // A verified claim whose address is not an address: the profile's address is NOT used instead.
    agent("j-badclaim", "Rar Adresse Gård");
    claim.run("cl-bad", "j-badclaim", "ikke en adresse", "verified", "2026-02-01T00:00:00Z", "2026-02-01T00:00:00Z");
    knowledge.run("j-badclaim", "post@raradresse.example", null, null, "[]", "[]");
    active("j-badclaim");
    // Another vertical's owner never gets the RFB report.
    agent("j-dental", "Tannklinikken", { vertical: "dental" });
    claim.run("cl-dental", "j-dental", "eier@tann.example", "verified", "2026-02-01T00:00:00Z", "2026-02-01T00:00:00Z");

    const mxResolver = { resolveMx: async (_h: string) => [{ exchange: "mx.example.test", priority: 10 }] };
    const sentMails: OwnerReportMail[] = [];
    const send = async (mail: OwnerReportMail) => {
      sentMails.push(mail);
      return { success: true, messageId: `msg-${sentMails.length}` };
    };
    const changes = () => (db.prepare("SELECT total_changes() AS n").get() as any).n as number;
    const now = new Date(NOW);
    const nov = parseReportMonth(MONTH, NOW)!;

    // ── The flag ─────────────────────────────────────────────────────────
    ok(!isOwnerMonthlyReportSendEnabled({}), "flag: unset = off");
    ok(isOwnerMonthlyReportSendEnabled({ [OWNER_MONTHLY_REPORT_SEND_FLAG]: "1" }) && isOwnerMonthlyReportSendEnabled({ [OWNER_MONTHLY_REPORT_SEND_FLAG]: "true" }), "flag: «1» and «true» = on");
    ok(!isOwnerMonthlyReportSendEnabled({ [OWNER_MONTHLY_REPORT_SEND_FLAG]: "0" }) && !isOwnerMonthlyReportSendEnabled({ [OWNER_MONTHLY_REPORT_SEND_FLAG]: "yes" }), "flag: anything else = off");

    // ── AK1: the two additions in the template ───────────────────────────
    const plain = buildOwnerMonthlyReport(db as any, "j-a", nov, { nowMs: NOW })!;
    ok(plain.extras === null && !plain.text.includes(OWNER_REPORT_SEARCHES_HEADING) && !plain.text.includes(OWNER_REPORT_SUGGESTION_HEADING) && !plain.text.includes(OWNER_REPORT_PROMISE),
      "flag off: the template is the S5-3 one (no additions, no promise line)");
    const withA = buildOwnerMonthlyReport(db as any, "j-a", nov, { nowMs: NOW, extras: true })!;
    ok(withA.text.includes(`${OWNER_REPORT_SEARCHES_HEADING}\n- rå honning\n- egg hamar\n- gulrot\n`), "AK1: searches listed, most asked first, at most three");
    ok(!withA.text.includes("poteter"), "AK1: a search from another month is not listed");
    ok(!withA.text.includes("91234567") && !withA.html.includes("91234567"), "AK1: a search with a phone number is never shown");
    ok(!withA.text.includes("økologiske egg"), "AK1: a search with an organic claim is left out where the profile shows no Debio status");
    const suggestionText = OWNER_REPORT_SUGGESTIONS.find((x) => x.field === "opening_hours")!.text;
    ok(suggestionText === "Legg inn åpningstidene, så kan assistentene svare på om du har åpent.", "AK1: the opening-hours suggestion is the draft's sentence");
    ok(withA.text.includes(`${OWNER_REPORT_SUGGESTION_HEADING}\n${suggestionText}\nhttps://report.example.test/eier/j-a\n`), "AK1: one suggestion for the first missing field, with the link to the owner's pages");
    ok(withA.html.includes(OWNER_REPORT_SEARCHES_HEADING) && withA.html.includes("<li>rå honning</li>") && withA.html.includes(`href="https://report.example.test/eier/j-a"`), "AK1: the same in the HTML version");
    ok(withA.text.indexOf(OWNER_REPORT_PROMISE) > withA.text.indexOf(OWNER_REPORT_SUGGESTION_HEADING) && withA.text.indexOf("Hilsen") > withA.text.indexOf(OWNER_REPORT_PROMISE), "AK1: the promise stands at the bottom, before the greeting");
    ok(OWNER_REPORT_PROMISE === "Å stå oppført er gratis, og ingen kan betale for plass.", "T9: the promise line is the draft's");
    ok(!withA.text.includes("Endre hvor ofte") && !withA.html.includes("Endre hvor ofte"), "send edition: no «Endre hvor ofte» link while the choice is not open in «Mine valg»");
    ok(withA.text.includes("/rapport-avmeld/") && withA.html.includes("/rapport-avmeld/"), "send edition: the one-click unsubscribe link is there");
    const withFull = buildOwnerMonthlyReport(db as any, "j-full", nov, { nowMs: NOW, extras: true })!;
    ok(!withFull.text.includes(OWNER_REPORT_SEARCHES_HEADING) && !withFull.text.includes(OWNER_REPORT_SUGGESTION_HEADING), "AK1: a profile with no searches and nothing missing gets neither section");
    ok(withFull.text.includes(OWNER_REPORT_PROMISE), "AK1: ... and still the promise line");
    ok(!/undefined|NaN|null/.test(withA.text + withFull.text), "no undefined/NaN/null in the text");
    setEnv(OWNER_MONTHLY_REPORT_SEND_FLAG, "1");
    ok(buildOwnerMonthlyReport(db as any, "j-a", nov, { nowMs: NOW })!.text.includes(OWNER_REPORT_SEARCHES_HEADING), "flag on: the template is the send edition by default");
    setEnv(OWNER_MONTHLY_REPORT_SEND_FLAG, undefined);

    // ── Recipient ────────────────────────────────────────────────────────
    const rA = resolveOwnerReportRecipient(db as any, "j-a");
    ok(rA?.email === "eier@bakken.example" && rA.source === "claim", "recipient: the newest verified claim's address, lower-cased (not the pending claim, not the profile's address)");
    const rP = resolveOwnerReportRecipient(db as any, "j-profile");
    ok(rP?.email === "post@tildelt.example" && rP.source === "profile", "recipient: ownership without a claim row → the profile's own address");
    ok(resolveOwnerReportRecipient(db as any, "j-noaddr") === null, "recipient: owner with no address → none");
    ok(resolveOwnerReportRecipient(db as any, "j-badclaim") === null, "recipient: a verified claim without a usable address does not fall back to the profile's address");
    ok(resolveOwnerReportRecipient(db as any, "j-noowner") === null, "recipient: no owner → none, even with an address on the profile");

    // ── The dry run (flag off) ───────────────────────────────────────────
    const c0 = changes();
    const dry = await runOwnerMonthlyReport({ trigger: "admin", apply: false, month: MONTH, db: db as any, now, mxResolver, env: {} });
    ok(changes() === c0, "dry run: writes nothing");
    ok(dry.apply === false && dry.enabled === false && dry.month === MONTH && dry.sent === 0, "dry run: works with the flag off, sends nothing");
    const row = (r: typeof dry, id: string) => r.rows.find((x) => x.agent_id === id);
    ok(!row(dry, "j-noowner"), "AK3: a profile without an owner is not on the list at all");
    ok(!row(dry, "j-dental"), "another vertical's owner is not on the list");
    ok(row(dry, "j-off")?.outcome === "skipped" && row(dry, "j-off")?.reason === "notify_report_off", "AK3: notify.report «aldri» → no e-mail");
    ok(row(dry, "j-zero")?.outcome === "skipped" && row(dry, "j-zero")?.reason === "no_activity", "AK3: no views and no AI fetches → no e-mail (a click alone does not count)");
    ok(row(dry, "j-quarter")?.outcome === "would_send" && row(dry, "j-quarter")?.notify_report === "monthly", "a stored «hvert kvartal» is not honoured while the choice is not open: monthly applies");
    ok(row(dry, "j-block")?.reason === "blocklisted", "guard: blocklisted address");
    ok(row(dry, "j-bounce")?.reason === "suppressed", "guard: a hard bounce on the address (any casing)");
    ok(row(dry, "j-softbounce")?.outcome === "would_send", "guard: a soft bounce does not stop the report");
    ok(row(dry, "j-hidden")?.reason === "quarantined", "guard: a profile hidden from public view");
    ok(row(dry, "j-ms")?.outcome === "held" && String(row(dry, "j-ms")?.reason).startsWith("microsoft_hold:"), "guard: a Microsoft recipient is held while the lane's hold is on");
    ok(row(dry, "j-noaddr")?.reason === "no_owner_address" && row(dry, "j-badclaim")?.reason === "no_owner_address", "no address tied to the owner → no e-mail");
    ok(row(dry, "j-profile")?.outcome === "would_send" && row(dry, "j-profile")?.address_source === "profile", "ownership without a claim row → would send to the profile's address");
    const a = row(dry, "j-a")!;
    ok(a.outcome === "would_send" && a.recipient === "eier@bakken.example" && a.address_source === "claim", "AK2: the recipient is listed");
    ok(a.views === 4 && a.ai_deliveries === 7 && a.clicks === 2 && a.searches === 3 && a.suggestion === "opening_hours", "AK2: views 4, AI fetches 7, clicks 2, three searches, one suggestion");
    ok(dry.would_send === 5 && dry.held === 1 && dry.skipped === 7 && dry.already === 0, `dry run: 5 would send, 1 held, 7 skipped (got ${dry.would_send}/${dry.held}/${dry.skipped})`);
    ok(dry.owners === dry.rows.length && dry.rows.length === dry.would_send + dry.held + dry.skipped, "dry run: every owner is on the list with an outcome");

    // AK2: the same numbers as the owner portal's readers for the same period.
    // All of Bakken Gård's activity lies in November, so the portal's 12-month
    // numbers on 5 Dec are November's numbers.
    const portal = getOwnerStats(db as any, "j-a", pathA, NOW);
    ok(portal.year.humanViews.value === a.views, `AK2: views equal the portal's «Sett» (${portal.year.humanViews.value})`);
    ok(portal.aiDeliveries.window.total === a.ai_deliveries, `AK2: AI fetches equal the portal's «Med i AI-søk» (${portal.aiDeliveries.window.total})`);
    const portalClicks = countContactClicksByKind(db as any, "j-a", { from: "2026-11-01", to: "2026-11-30" }).reduce((n, r) => n + r.count, 0);
    ok(portalClicks === a.clicks, `AK2: clicks equal the portal's click reader for the month (${portalClicks})`);
    ok(row(dry, "j-full")?.views === 0 && row(dry, "j-full")?.ai_deliveries === 2, "AK2: a stored day outside the month is not in the month's number");

    const md = ownerReportRunMarkdown(dry);
    ok(md.includes("tørrkjøring for 2026-11") && md.includes("| Bakken Gård | would_send |") && md.includes("| 4 | 7 | 2 | 3 | opening_hours |"), "dry run: the readable report has the recipients and their numbers");
    ok(md.includes("Tørrkjøring: ingenting er sendt"), "dry run: the report says nothing was sent");

    // ── apply needs the flag ─────────────────────────────────────────────
    let refused = false;
    try {
      await runOwnerMonthlyReport({ trigger: "admin", apply: true, month: MONTH, db: db as any, now, mxResolver, env: {}, send });
    } catch {
      refused = true;
    }
    ok(refused && sentMails.length === 0, "apply with the flag off: refused, nothing sent");
    ok((await tickOwnerMonthlyReport({ db: db as any, now, env: {}, send, mxResolver })) === null && sentMails.length === 0, "tick with the flag off: does nothing");

    // ── The tick's window ────────────────────────────────────────────────
    ok(ownerReportSendWindowOpen(new Date("2026-12-05T10:00:00Z")), "window: 5 Dec 11:00 Oslo → open");
    ok(!ownerReportSendWindowOpen(new Date("2026-12-01T10:00:00Z")), "window: the 1st → closed");
    ok(ownerReportSendWindowOpen(new Date("2026-12-02T07:00:00Z")) && !ownerReportSendWindowOpen(new Date("2026-12-02T06:59:00Z")), "window: opens 08:00 Oslo on the 2nd");
    ok(ownerReportSendWindowOpen(new Date("2026-12-10T16:59:00Z")) && !ownerReportSendWindowOpen(new Date("2026-12-10T17:00:00Z")), "window: closes 18:00 Oslo on the 10th");
    ok(!ownerReportSendWindowOpen(new Date("2026-12-11T10:00:00Z")), "window: the 11th → closed");
    ok(ownerReportSendWindowOpen(new Date("2026-07-02T06:00:00Z")), "window: summer time, 08:00 Oslo = 06:00 UTC");
    const ON = { [OWNER_MONTHLY_REPORT_SEND_FLAG]: "1" };
    ok((await tickOwnerMonthlyReport({ db: db as any, now: new Date("2026-12-11T10:00:00Z"), env: ON, send, mxResolver })) === null && sentMails.length === 0, "tick outside the window: does nothing");

    // ── The first send ever needs somebody to send the control copy to ───
    const blocked = await runOwnerMonthlyReport({ trigger: "admin", apply: true, month: MONTH, db: db as any, now, mxResolver, env: ON, send });
    ok(blocked.blocked === "no_control_recipient" && blocked.sent === 0 && sentMails.length === 0, "first send without a control-copy recipient: nothing is sent");
    ok(!db.prepare("SELECT 1 FROM owner_report_sends LIMIT 1").get(), "first send without a control-copy recipient: nothing is reserved");

    // ── A first send to one owner (admin), with the control copy ─────────
    const first = await runOwnerMonthlyReport({
      trigger: "admin", apply: true, month: MONTH, db: db as any, now, mxResolver, env: ON, send,
      agentIds: ["j-a"], controlRecipients: ["kontroll@example.test"],
    });
    ok(first.sent === 1 && first.owners === 1 && first.control_copies === 1 && sentMails.length === 2, "first send: one report and one control copy");
    const mailA = sentMails[0];
    ok(mailA.to === "eier@bakken.example" && mailA.subject === "Profilen din i november 2026 – Rett fra Bonden", "first send: to the owner, the template's subject");
    ok(mailA.textContent.includes(OWNER_REPORT_SEARCHES_HEADING) && mailA.textContent.includes(OWNER_REPORT_SUGGESTION_HEADING) && mailA.textContent.includes(OWNER_REPORT_PROMISE), "first send: the send edition (both additions and the promise)");
    ok(!!mailA.unsubscribeUrl && mailA.textContent.includes(mailA.unsubscribeUrl!) && mailA.unsubscribeUrl!.startsWith("https://report.example.test/rapport-avmeld/"), "first send: the unsubscribe link is in the mail and in its header value");
    const copy = sentMails[1];
    ok(copy.to === "kontroll@example.test" && copy.subject.startsWith("Kontrollkopi: ") && copy.unsubscribeUrl === null, "control copy: marked in the subject, no unsubscribe header");
    ok(!copy.textContent.includes("/rapport-avmeld/") && !copy.htmlContent.includes("/rapport-avmeld/"), "control copy: the owner's unsubscribe link is taken out");
    ok(copy.textContent.startsWith("Kontrollkopi av rapporten til Bakken Gård."), "control copy: says what it is on the first line");
    const ledgerA = db.prepare("SELECT status, message_id, sent_at FROM owner_report_sends WHERE agent_id = 'j-a' AND month = ?").get(MONTH) as any;
    ok(ledgerA?.status === "sent" && ledgerA.message_id === "msg-1" && !!ledgerA.sent_at, "ledger: the send is recorded with the transport's id");
    const cols = (db.prepare("PRAGMA table_info(owner_report_sends)").all() as Array<{ name: string }>).map((c) => c.name).join(",");
    ok(!/mail|recipient|address/.test(cols), "ledger: holds no address column");
    ok(OWNER_REPORT_REPLY_TO === "kontakt@rettfrabonden.com", "reply-to: the contact address");

    // ── The tick: everyone else once, never twice ────────────────────────
    const tick = await tickOwnerMonthlyReport({ db: db as any, now, env: ON, send, mxResolver, controlRecipients: ["kontroll@example.test"] });
    ok(!!tick && tick.month === MONTH && tick.sent === 4 && tick.already === 1 && tick.held === 1 && tick.control_copies === 0, `tick: the four others are sent, Bakken is «already», no second control copy (sent ${tick?.sent}, already ${tick?.already})`);
    ok(sentMails.length === 6 && !sentMails.slice(2).some((m) => m.to === "eier@bakken.example"), "tick: Bakken Gård does not get November twice");
    ok(!sentMails.some((m) => ["eier@avgard.example", "eier@stille.example", "eier@sperret.example", "eier@retur.example", "eier@skjult.example", "eier.gard@hotmail.com", "post@uteneier.example", "eier@tann.example"].includes(m.to)),
      "AK3: none of the left-out profiles got an e-mail");
    ok(!db.prepare("SELECT 1 FROM owner_report_sends WHERE agent_id = 'j-ms'").get(), "a held recipient is not reserved (a candidate again when the hold is lifted)");
    const again = await tickOwnerMonthlyReport({ db: db as any, now: new Date(NOW + 3600_000), env: ON, send, mxResolver });
    ok(again?.sent === 0 && again.already === 5 && sentMails.length === 6, "tick again: nothing more is sent");
    ok(reserveOwnerReportSend(db as any, "j-a", MONTH, now) === false && reserveOwnerReportSend(db as any, "j-a", "2026-12", now) === true, "ledger: one reservation per producer and month");
    db.prepare("DELETE FROM owner_report_sends WHERE agent_id = 'j-a' AND month = '2026-12'").run();

    // A failed send is recorded and not retried by the tick.
    db.prepare("DELETE FROM owner_report_sends WHERE agent_id = 'j-profile'").run();
    const failing = await runOwnerMonthlyReport({
      trigger: "admin", apply: true, month: MONTH, db: db as any, now, mxResolver, env: ON, agentIds: ["j-profile"],
      send: async () => { throw new Error("transport down"); },
    });
    ok(failing.failed === 1 && (db.prepare("SELECT status FROM owner_report_sends WHERE agent_id = 'j-profile'").get() as any)?.status === "failed", "a send that throws is recorded as failed");
    const afterFail = await tickOwnerMonthlyReport({ db: db as any, now, env: ON, send, mxResolver });
    ok(afterFail?.sent === 0 && sentMails.length === 6, "a failed send is not sent again by the tick (no double send on an unclear failure)");

    // Microsoft hold off in the lane → the held recipient is a candidate.
    db.prepare("INSERT INTO rfb_marketing_lane_state (id, paused, microsoft_hold) VALUES (1, 0, 0) ON CONFLICT(id) DO UPDATE SET microsoft_hold = 0").run();
    const noHold = await runOwnerMonthlyReport({ trigger: "admin", apply: false, month: MONTH, db: db as any, now, mxResolver, env: ON, agentIds: ["j-ms"] });
    ok(noHold.microsoft_hold === false && noHold.rows[0]?.outcome === "would_send", "Microsoft hold lifted in the lane → the recipient would get the report");
    db.prepare("UPDATE rfb_marketing_lane_state SET microsoft_hold = 1").run();

    // ── Routes ───────────────────────────────────────────────────────────
    __setOwnerMonthlyReportAdminForTesting(db as any, send);
    const app = express();
    app.use(express.json());
    app.use("/admin/agents/:id/owner-report-preview", ownerReportPreviewRouter);
    app.use("/admin/owner-monthly-report", ownerMonthlyReportAdminRouter);
    app.use("/", rapportAvmeldRouter);
    server = await new Promise<http.Server>((resolve) => {
      const srv = app.listen(0, "127.0.0.1", () => resolve(srv));
    });
    const port = (server.address() as any).port as number;
    const call = (method: string, path: string, key: string | null = KEY, body?: unknown): Promise<{ status: number; body: any; text: string }> =>
      new Promise((resolve, reject) => {
        const payload = body === undefined ? null : JSON.stringify(body);
        const headers: Record<string, string> = {};
        if (key !== null) headers["x-admin-key"] = key;
        if (payload !== null) { headers["content-type"] = "application/json"; headers["content-length"] = String(Buffer.byteLength(payload)); }
        const req = http.request({ host: "127.0.0.1", port, path, method, headers }, (res) => {
          let data = "";
          res.on("data", (c) => (data += c));
          res.on("end", () => {
            let parsed: any = undefined;
            try { parsed = data ? JSON.parse(data) : undefined; } catch { parsed = undefined; }
            resolve({ status: res.statusCode || 0, body: parsed, text: data });
          });
        });
        req.on("error", reject);
        if (payload !== null) req.write(payload);
        req.end();
      });

    // AK1 over the preview route.
    const prevBase = "/admin/agents/j-a/owner-report-preview?month=2026-11";
    const pOff = await call("GET", `${prevBase}&format=text`);
    ok(pOff.status === 200 && !pOff.text.includes(OWNER_REPORT_SEARCHES_HEADING), "preview: flag off, no parameter → the S5-3 template");
    const pOn = await call("GET", `${prevBase}&format=text&tillegg=1`);
    ok(pOn.status === 200 && pOn.text.includes(OWNER_REPORT_SEARCHES_HEADING) && pOn.text.includes(OWNER_REPORT_SUGGESTION_HEADING) && pOn.text.includes(OWNER_REPORT_PROMISE), "AK1: preview with tillegg=1 shows both sections and the promise");
    const pFull = await call("GET", "/admin/agents/j-full/owner-report-preview?month=2026-11&format=text&tillegg=1");
    ok(pFull.status === 200 && !pFull.text.includes(OWNER_REPORT_SEARCHES_HEADING) && !pFull.text.includes(OWNER_REPORT_SUGGESTION_HEADING), "AK1: preview leaves both sections out for a profile with neither");
    const pJson = await call("GET", `${prevBase}&tillegg=1`);
    ok(pJson.body?.additions?.searches?.length === 3 && pJson.body.additions.suggestion === "opening_hours", "preview: the JSON answer names the additions");
    ok((await call("GET", `${prevBase}&tillegg=ja`)).status === 400, "preview: invalid tillegg → 400");
    setEnv(OWNER_MONTHLY_REPORT_SEND_FLAG, "1");
    ok((await call("GET", `${prevBase}&format=text`)).text.includes(OWNER_REPORT_SEARCHES_HEADING), "preview: flag on → the send edition by default");
    ok(!(await call("GET", `${prevBase}&format=text&tillegg=0`)).text.includes(OWNER_REPORT_SEARCHES_HEADING), "preview: tillegg=0 shows the S5-3 template");
    setEnv(OWNER_MONTHLY_REPORT_SEND_FLAG, undefined);

    // The job's admin routes. (The dry-run route does the real MX lookup for
    // a recipient it has to ask about; narrowed to one already-sent producer
    // here, it asks nothing.)
    const dryBase = "/admin/owner-monthly-report/dry-run?month=2026-11&agent=j-a";
    ok((await call("GET", dryBase, null)).status === 403 && (await call("GET", dryBase, "wrong")).status === 403, "dry-run route: admin key required");
    ok((await call("GET", "/admin/owner-monthly-report/dry-run?month=2026-13")).status === 400, "dry-run route: invalid month → 400");
    ok((await call("GET", `${dryBase}&format=csv`)).status === 400, "dry-run route: invalid format → 400");
    const c1 = changes();
    const dr = await call("GET", dryBase);
    ok(dr.status === 200 && dr.body.apply === false && dr.body.enabled === false && dr.body.rows.length === 1 && dr.body.rows[0].outcome === "already", "dry-run route: works with the flag off; a sent producer reads «already»");
    const drMd = await call("GET", `${dryBase}&format=md`);
    ok(drMd.status === 200 && drMd.text.startsWith("# Månedsrapport til eiere: tørrkjøring for 2026-11"), "dry-run route: format=md gives the readable report");
    ok(changes() === c1, "dry-run route: writes nothing");
    ok((await call("POST", "/admin/owner-monthly-report/run", null, { apply: true })).status === 403, "run route: admin key required");
    ok((await call("POST", "/admin/owner-monthly-report/run", KEY, {})).status === 400, "run route: without apply → 400 (points to the dry run)");
    const off = await call("POST", "/admin/owner-monthly-report/run", KEY, { apply: true, month: MONTH, agent_ids: ["j-a"] });
    ok(off.status === 409 && off.body.error === "send_flag_off" && sentMails.length === 6, "run route: flag off → 409, nothing sent");
    setEnv(OWNER_MONTHLY_REPORT_SEND_FLAG, "1");
    ok((await call("POST", "/admin/owner-monthly-report/run", KEY, { apply: true, agent_ids: "j-a" })).status === 400, "run route: agent_ids must be a list");
    const onRun = await call("POST", "/admin/owner-monthly-report/run", KEY, { apply: true, month: MONTH, agent_ids: ["j-a"] });
    ok(onRun.status === 200 && onRun.body.sent === 0 && onRun.body.already === 1 && sentMails.length === 6, "run route: flag on, already sent → nothing sent twice");
    setEnv(OWNER_MONTHLY_REPORT_SEND_FLAG, undefined);

    // ── AK4: the link in the sent report unsubscribes with one request ───
    const unsubPath = new URL(mailA.unsubscribeUrl!).pathname;
    const before = buildOwnerMonthlyReport(db as any, "j-a", nov, { nowMs: NOW })!;
    ok(before.notifyReport === "monthly", "AK4: before the click the choice is «månedlig»");
    const getOff = await call("GET", unsubPath, null);
    ok(getOff.status === 200 && getOff.text.includes("«Mine valg»") && !getOff.text.includes(REPORT_AGAIN_BY_CONTACT), "unsubscribe page, flag off: the «Mine valg» line as before");
    setEnv(OWNER_MONTHLY_REPORT_SEND_FLAG, "1");
    const getOn = await call("GET", unsubPath, null);
    ok(getOn.status === 200 && getOn.text.includes(REPORT_AGAIN_BY_CONTACT) && !getOn.text.includes("kan du endre det i"), "unsubscribe page, flag on and the choice not open in «Mine valg»: does not promise a switch that is not there");
    ok(buildOwnerMonthlyReport(db as any, "j-a", nov, { nowMs: NOW })!.notifyReport === "monthly", "unsubscribe page: a GET writes nothing (a mail scanner following the link does not unsubscribe)");
    setEnv(OWNER_MONTHLY_REPORT_SEND_FLAG, undefined);
    const post = await call("POST", unsubPath, null, undefined);
    ok(post.status === 200, `AK4: the one-click request answers 200 (got ${post.status})`);
    const after = buildOwnerMonthlyReport(db as any, "j-a", nov, { nowMs: NOW })!;
    ok(after.notifyReport === "off" && after.wouldSendReason === "notify_report_off", "AK4: notify.report is «aldri» after one request");
    const decA = await runOwnerMonthlyReport({ trigger: "admin", apply: false, month: MONTH, db: db as any, now, mxResolver, env: ON, agentIds: ["j-a"] });
    ok(decA.rows[0]?.reason === "notify_report_off", "AK4: the unsubscribed owner is left out of the next run");

    // ── AK5: what the month's send-out led to ────────────────────────────
    db.prepare("INSERT INTO email_delivery_events (svix_id, resend_email_id, email, delivered_at) VALUES ('sv1', 'msg-1', 'x', '2026-12-05T10:01:00Z')").run();
    const sentAt = (db.prepare("SELECT sent_at FROM owner_report_sends WHERE agent_id = 'j-a'").get() as any).sent_at as string;
    const plusDays = (d: number) => new Date(Date.parse(sentAt) + d * 86400000).toISOString().slice(0, 19).replace("T", " ");
    const link = db.prepare("INSERT INTO magic_links (id, email, token, agent_id, used, created_at, expires_at) VALUES (?, 'x', ?, ?, 1, ?, '2099-01-01')");
    link.run("mlsess_1", "t1", "j-a", plusDays(2));
    link.run("mlsess_2", "t2", "j-a", plusDays(3)); // the same owner twice counts once
    link.run("mlsess_3", "t3", "j-full", plusDays(9)); // after seven days
    link.run("ml_4", "t4", "j-softbounce", plusDays(1)); // a login link that was only requested, not a session
    const st = ownerReportMonthStatus(db as any, MONTH);
    ok(st.sent === 4 && st.failed === 1 && st.reserved === 0, `AK5: sent 4, failed 1 (got ${st.sent}/${st.failed})`);
    ok(st.delivered === 1 && st.unsubscribed === 1 && st.logged_in_within_7_days === 1, `AK5: delivered 1, unsubscribed 1, logged in within 7 days 1 (got ${st.delivered}/${st.unsubscribed}/${st.logged_in_within_7_days})`);
    ok(st.opened === null && st.opened_note.length > 0, "AK5: opens are not measured, and the answer says so");
    const stRoute = await call("GET", "/admin/owner-monthly-report/status?month=2026-11");
    ok(stRoute.status === 200 && stRoute.body.sent === 4 && stRoute.body.send_enabled === false, "status route: the same numbers");
    ok(ownerReportMonthStatus(db as any, "2026-10").sent === 0, "status: a month with no send-out reads zeros");

    // ── The texts that follow the flag ───────────────────────────────────
    const todayOf = () => {
      const e = ownerFeatureRegistryFor("rfb").find((x) => x.key === "notify.report")!;
      const t = (e as any).today?.({} as any);
      return typeof t === "string" ? t : JSON.stringify(t);
    };
    ok(todayOf().includes("Vi sender ingen rapport på e-post."), "«I dag»: flag off → the approved text, unchanged");
    setEnv(OWNER_MONTHLY_REPORT_SEND_FLAG, "1");
    ok(todayOf().includes("Du får en rapport på e-post én gang i måneden.") && !todayOf().includes("Vi sender ingen rapport"), "«I dag»: flag on → says the report is sent");
    setEnv(OWNER_MONTHLY_REPORT_SEND_FLAG, undefined);
    ok(REPORT_ANSWER_ON.no.startsWith("Ja, hvis du har tatt over profilen.") && REPORT_ANSWER_ON.en.startsWith("Yes, if you have taken over the profile."), "FAQ: the flag-on answer exists in both languages");
    for (const t of [REPORT_ANSWER_ON.no, REPORT_ANSWER_ON.en, ...OWNER_REPORT_SUGGESTIONS.map((x) => x.text), OWNER_REPORT_PROMISE, REPORT_AGAIN_BY_CONTACT]) {
      ok(!/\b(MCP|A2A|protokoll|protocol|agent-kort)\b/i.test(t) && !/[—–]/.test(t), `text rule: no forbidden word and no dash in «${t.slice(0, 40)}…»`);
    }
  } catch (err) {
    s.failed++;
    s.failures.push(`✗ threw: ${err instanceof Error ? `${err.message}\n${err.stack}` : String(err)}`);
  } finally {
    if (server) await new Promise<void>((resolve) => server!.close(() => resolve()));
    __setOwnerReportPreviewDbForTesting(null);
    __setOwnerMonthlyReportAdminForTesting(null, null);
    __setRapportAvmeldDbForTesting(null);
    for (const k of Object.keys(saved)) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    db.close();
  }
  return s;
}

if (require.main === module) {
  runOwnerMonthlyReportJobTests({ log: true }).then((r) => {
    console.log(`\nowner-monthly-report-job: ${r.passed} passed, ${r.failed} failed`);
    for (const f of r.failures) console.log(f);
    process.exit(r.failed === 0 ? 0 : 1);
  });
}
