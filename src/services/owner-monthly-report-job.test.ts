/**
 * owner-monthly-report-job.test.ts — the quarterly owner report and its send job
 * (A2A dev-request 2026-12-15-produsentloftet-p3-synlighetsrapporten-ut).
 *
 *   AK1  the preview shows «Dette spurte folk om da de fant deg» and «Én ting
 *        du kan gjøre» for a profile with searches and a missing field, and
 *        leaves them out for a profile with neither;
 *   AK2  the dry run lists the recipients with numbers, and the Google numbers
 *        equal GET /admin/analytics/search-insights?view=owners for the period;
 *   AK3  no owner, notify.report «aldri» and nothing to show get no e-mail;
 *   AK4  the unsubscribe link in a sent report sets notify.report to «aldri»
 *        with one request;
 *   F2.3 no edition has the three old lines, a number below its threshold or one
 *        of our own example texts;
 *   F2.4 a producer with no line gets no report and is in the dry run as no_lines;
 *   the period (three whole months, a quarter's end, none before 2027-03), the
 *   lines, unknown against 0, the assistants' coverage, Google not final, and
 *   that Google's addresses are looked up once per run;
 *   F2.5  «Mine valg» and «Statistikk» show the e-mail's own lines;
 *   plus the guards (blocklist, bounce, quarantine, Microsoft hold), the
 *   ledger (never twice), the control copy, the tick's window and the flag.
 *
 * Own in-memory DB, fixed clock, injected sender and MX lookup: nothing is
 * sent and nothing leaves the process. Every env var the code reads is set
 * (or cleared) explicitly and restored in finally.
 */

import { readFileSync } from "fs";
import http from "http";
import { join } from "path";
import express from "express";
import Database from "better-sqlite3";
import { BRAND_ENTITIES } from "../config/brand-entities";
import * as initMod from "../database/init";
import {
  OWNER_REPORT_PROMISE,
  OWNER_REPORT_SEARCHES_HEADING,
  OWNER_REPORT_SUGGESTION_HEADING,
  OWNER_REPORT_SUGGESTIONS,
  OWNER_REPORT_FIRST_MONTH,
  buildOwnerMonthlyReport,
  defaultReportMonth,
  osloMonthOf,
  ownerReportLines,
  parseReportMonth,
  readOwnerReportSources,
  type OwnerReportNumbers,
} from "./owner-monthly-report";
import {
  OWNER_REPORT_DELIVERY_SLACK_MINUTES,
  OWNER_REPORT_BEFORE_FIRST,
  OWNER_REPORT_MONTH_NOT_FINISHED,
  OWNER_REPORT_REPLY_TO,
  ownerReportDefaultSender,
  ownerReportMicrosoftHoldOn,
  ownerReportMonthStatus,
  ownerReportRunMarkdown,
  ownerReportSendWindowOpen,
  resolveOwnerReportRecipient,
  runOwnerMonthlyReport,
  tickOwnerMonthlyReport,
  type OwnerReportMail,
} from "./owner-monthly-report-job";
import { ensureOwnerReportSendsSchema, reserveOwnerReportSend } from "./owner-report-ledger";
import { OWNER_MONTHLY_REPORT_SEND_FLAG, OWNER_REPORT_SOURCES_TEXT, isOwnerMonthlyReportSendEnabled, REPORT_MICROSOFT_NOTE, REPORT_TODAY_ON, REPORT_TODAY_UNSUBSCRIBED, reportAnswerOn, reportMicrosoftHoldOn, reportTodayOn } from "./owner-report-flag";
import { ownerReportMissingFields, renderOwnerMonthlyReport } from "./owner-monthly-report";
import { ownerReportFigures } from "./owner-report-figures";
import { OWNER_REPORT_FIGURES_TEXTS } from "../owner-ui/report-figures";
import { renderOwnerStatsPageBody } from "../owner-ui/stats-page";
import { ownerProfileFieldBlank } from "../owner-features/blank-field";
import { ownerProfileTip, renderOwnerFeaturesPageBody } from "../owner-features/page";
import { resolveOwnerFeatures } from "../owner-features/resolve";
import { processResendWebhookEvent } from "./resend-webhook";
import { OWNER_REPORT_DELIVERY_WINDOW_HOURS } from "./owner-monthly-report-job";
import { renderForProdusenterPage } from "../routes/rfb-for-produsenter";
import { agentIdOfProfileSlug, ensureProfileGoogleTables, ownersGoogleView } from "./profile-google-numbers";
import { ownerFeatureEntryForEnv, ownerFeatureRegistryFor } from "../owner-features/registry";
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
// Fixed clock: Saturday 10 April 2027, 10:00 UTC = 12:00 in Oslo → the report is January–March 2027, the first that
// may be sent, the send window is open, and Google's numbers for it have settled.
const NOW = Date.parse("2027-04-10T10:00:00Z");
const MONTH = "2027-03";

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
  setEnv("ANALYTICS_ROLLUP_READ", undefined);
  setEnv("OUTREACH_SEED_RECIPIENTS", undefined);
  setEnv("OWNER_PAUSE_ENABLED", undefined);
  setEnv("OWNER_VISIBILITY_ENFORCE_BY_ID", undefined);
  setEnv("OWNER_FEATURES_ENFORCE", undefined);
  setEnv(OWNER_MONTHLY_REPORT_SEND_FLAG, undefined);

  const db = new Database(":memory:");
  let server: http.Server | null = null;
  // The delivery webhook and the texts' Microsoft reservation read the app's
  // own database handle; it points at this test's database until the end.
  const prevGlobalDb = initMod.__peekDbForTesting();
  try {
    initMod.__setDbForTesting(db as any);
    initMod.__initSchemaForTesting(db as any);
    __setOwnerReportPreviewDbForTesting(db as any, { now: () => NOW });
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
    const pv = db.prepare(
      `INSERT INTO analytics_page_views (path, source, user_agent_hash, session_id, is_owner, status_code, vertical_id, created_at)
       VALUES (?, 'direct', 'h', ?, 0, 200, 'rfb', ?)`,
    );
    const deliv = db.prepare("INSERT INTO profile_ai_deliveries (vertical_id, profile_id, day, channel, ai_vendor, count) VALUES ('rfb', ?, ?, 'mcp', 'chatgpt', ?)");
    const click = db.prepare("INSERT INTO contact_clicks (agent_id, kind, session_id, is_bot, created_at) VALUES (?, ?, ?, 0, ?)");
    const conv = db.prepare("INSERT INTO conversations (id, seller_agent_id, query_text, created_at) VALUES (?, ?, ?, ?)");
    const opens = db.prepare("INSERT INTO confirmed_assistant_opens_daily (vertical_id, profile_id, day, assistant, count) VALUES ('rfb', ?, ?, ?, ?)");
    const check = db.prepare("INSERT INTO assistant_open_checks_daily (vertical_id, day, assistant, outcome, count) VALUES ('rfb', ?, ?, ?, ?)");
    /** Enough for one line: six confirmed opens in March. */
    const active = (id: string, n = 6) => opens.run(id, "2027-03-12", "chatgpt", n);
    // The assistants have been counted since before the period; one day Claude's list was missing.
    check.run("2026-12-20", "chatgpt", "not_listed", 1);
    check.run("2027-03-12", "chatgpt", "confirmed", 60);
    check.run("2027-02-02", "claude", "no_list", 2);
    ensureProfileGoogleTables(db as any);
    const googlePeriod = (month: string, kind: string, fetchedAt: string, start = "2027-01-01", end = "2027-03-31") =>
      db.prepare("INSERT OR REPLACE INTO profile_google_periods (month, kind, period_start, period_end, fetched_at) VALUES (?, ?, ?, ?, ?)").run(month, kind, start, end, fetchedAt);
    const googlePage = (kind: string, path: string, clicks: number, impressions: number, month = MONTH) =>
      db.prepare("INSERT INTO profile_google_pages (month, kind, page, clicks, impressions) VALUES (?, ?, ?, ?, ?)").run(month, kind, `https://rettfrabonden.com${path}`, clicks, impressions);
    for (const kind of ["search", "ai"]) googlePeriod(MONTH, kind, "2027-04-09T09:00:00.000Z");

    // j-a: owner by a verified claim; every number and searches in the period; opening hours missing.
    googlePage("search", "/produsent/bakken-gard", 8, 2600);
    googlePage("search", "/en/produsent/bakken-gard", 2, 52);
    googlePage("ai", "/produsent/bakken-gard", 1, 131);
    opens.run("j-a", "2027-01-01", "chatgpt", 4);
    opens.run("j-a", "2027-03-31", "claude", 7);
    opens.run("j-a", "2027-02-10", "perplexity", 50); // not one of the two the line names
    opens.run("j-a", "2026-12-31", "chatgpt", 90); // the day before
    opens.run("j-a", "2027-04-01", "chatgpt", 90); // the day after
    db.prepare("INSERT INTO confirmed_assistant_opens_daily (vertical_id, profile_id, day, assistant, count) VALUES ('experiences', 'j-a', '2027-02-10', 'chatgpt', 90)").run(); // another site
    // What the report used to show, and does not any more.
    agent("j-a", "Bakken Gård");
    claim.run("cl-a-old", "j-a", "gammel@bakken.example", "verified", "2026-01-01T00:00:00Z", "2026-01-01T00:00:00Z");
    claim.run("cl-a-new", "j-a", "Eier@Bakken.example", "verified", "2026-03-01T00:00:00Z", "2026-03-01T00:00:00Z");
    claim.run("cl-a-pend", "j-a", "annen@bakken.example", "pending", "2027-03-01T00:00:00Z", null);
    knowledge.run("j-a", "post@bakken.example", "+47 000 00 001", "Om gården.", "[]", PRODUCTS);
    const pathA = "/produsent/bakken-gard";
    pv.run(pathA, `s1:${CHROME_UA}`, "2027-03-03 10:00:00");
    pv.run(pathA, `s1:${CHROME_UA}`, "2027-03-03 10:02:00");
    pv.run(pathA, `s2:${CHROME_UA}`, "2027-03-20 10:00:00");
    pv.run(pathA, `s3:${CHROME_UA}`, "2027-03-30 22:00:00");
    deliv.run("j-a", "2027-03-02", 4);
    deliv.run("j-a", "2027-03-28", 3);
    click.run("j-a", "phone", "c1", "2027-03-04 10:00:00");
    click.run("j-a", "website", "c2", "2027-03-15 10:00:00");
    conv.run("cv1", "j-a", "rå honning", "2027-03-05 10:00:00");
    conv.run("cv2", "j-a", "rå honning", "2027-03-06 10:00:00");
    conv.run("cv3", "j-a", "egg hamar", "2027-01-07 10:00:00"); // the first of the three months
    conv.run("cv4", "j-a", "poteter", "2026-12-31 10:00:00"); // December: before the three months
    conv.run("cv5", "j-a", "ring ola 91234567", "2027-03-08 10:00:00"); // a phone number: never shown
    conv.run("cv6", "j-a", "økologiske egg", "2027-03-09 10:00:00"); // organic claim, no Debio status shown: left out
    conv.run("cv7", "j-a", "gulrot", "2027-02-10 10:00:00");
    conv.run("cv8", "j-a", "lammekjøtt", "2027-03-11 10:00:00"); // a fourth term: at most three are shown

    // j-full: owner with nothing missing and no searches.
    agent("j-full", "Fullført Gård");
    claim.run("cl-full", "j-full", "eier@fullfort.example", "verified", "2026-02-01T00:00:00Z", "2026-02-01T00:00:00Z");
    knowledge.run("j-full", "post@fullfort.example", "+47 000 00 002", "Om gården.", HOURS, PRODUCTS);
    active("j-full");
    googlePage("search", "/produsent/fullfort-gard", 4, 30); // four clicks: the click sentence is left out
    googlePage("ai", "/produsent/fullfort-gard", 0, 9); // below ten

    // AK3: no owner (with activity), notify.report off, nothing to show.
    agent("j-noowner", "Uten Eier", { claimedAt: null });
    knowledge.run("j-noowner", "post@uteneier.example", "+47 000 00 003", "Om.", HOURS, PRODUCTS);
    active("j-noowner", 9);
    agent("j-off", "Av Gård");
    claim.run("cl-off", "j-off", "eier@avgard.example", "verified", "2026-02-01T00:00:00Z", "2026-02-01T00:00:00Z");
    active("j-off");
    db.prepare(
      `INSERT INTO owner_feature_settings (vertical, subject_id, key, value_json, set_by, admin_locked, set_at)
       VALUES ('rfb', 'j-off', 'notify.report', '"off"', 'owner', 0, '2027-03-01T00:00:00Z')`,
    ).run();
    agent("j-zero", "Stille Gård");
    claim.run("cl-zero", "j-zero", "eier@stille.example", "verified", "2026-02-01T00:00:00Z", "2026-02-01T00:00:00Z");
    click.run("j-zero", "phone", "cz", "2027-03-04 10:00:00"); // visits, clicks and AI fetches are no longer a reason to send
    pv.run("/produsent/stille-gard", `s9:${CHROME_UA}`, "2027-03-03 10:00:00");
    deliv.run("j-zero", "2027-03-03", 40);
    googlePage("search", "/produsent/stille-gard", 4, 4);

    // A stored «hvert kvartal». The choice is not open in «Mine valg» yet, so
    // the default (monthly) applies; both get the one report a quarter.
    agent("j-quarter", "Kvartal Gård");
    claim.run("cl-quarter", "j-quarter", "eier@kvartal.example", "verified", "2026-02-01T00:00:00Z", "2026-02-01T00:00:00Z");
    active("j-quarter");
    db.prepare(
      `INSERT INTO owner_feature_settings (vertical, subject_id, key, value_json, set_by, admin_locked, set_at)
       VALUES ('rfb', 'j-quarter', 'notify.report', '"quarterly"', 'owner', 0, '2027-03-01T00:00:00Z')`,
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
      return { success: true, messageId: `<msg-${sentMails.length}@rettfrabonden.com>` };
    };
    const changes = () => (db.prepare("SELECT total_changes() AS n").get() as any).n as number;
    const now = new Date(NOW);
    const q1 = parseReportMonth(MONTH, NOW)!;

    // ── B1 (review of lokal#1827): «filled» is the owner portal's own answer ──
    {
      const forms: Array<[string, unknown, boolean]> = [
        ["a JSON string (the owner portal today)", JSON.stringify("Lørdag 10–14"), false],
        ["raw text (the owner portal before T0d)", "Lørdag 10–14", false],
        ["a one-item list (a CS change request)", JSON.stringify(["Lørdag 10–14"]), false],
        ["a structured list", JSON.stringify([{ day: "sat", open: "10:00", close: "14:00" }]), false],
        ["an empty list", "[]", true],
        ["an empty JSON string", JSON.stringify(""), true],
        ["an empty string", "", true],
        ["null", null, true],
      ];
      agent("j-hours", "Åpningstid Gård");
      db.prepare("INSERT INTO agent_knowledge (agent_id, email, phone, about, opening_hours, products) VALUES ('j-hours', 'post@hours.example', '+47 000 00 009', 'Om gården.', '[]', ?)").run(PRODUCTS);
      for (const [label, stored, blank] of forms) {
        db.prepare("UPDATE agent_knowledge SET opening_hours = ? WHERE agent_id = 'j-hours'").run(stored);
        const missing = ownerReportMissingFields(db as any, "j-hours");
        ok(missing.includes("opening_hours") === blank, `B1: opening hours stored as ${label} → ${blank ? "missing" : "filled"} (got ${JSON.stringify(missing)})`);
        ok(ownerProfileFieldBlank(stored) === blank, `B1: the shared check agrees for ${label}`);
        const tipSaysMissing = ownerProfileTip({ opening_hours: stored, products: PRODUCTS, about: "x", phone: "1", website: "w" }).startsWith("Legg til åpningstider");
        ok(tipSaysMissing === blank, `B1: the owner portal's tip and the report's suggestion agree for ${label}`);
      }
      db.prepare("UPDATE agent_knowledge SET opening_hours = ?, products = ? WHERE agent_id = 'j-hours'").run(JSON.stringify("Lørdag 10–14"), JSON.stringify("Egg og honning"));
      ok(!ownerReportMissingFields(db as any, "j-hours").includes("products"), "B1: products written as text count as filled too");
      db.prepare("DELETE FROM agent_knowledge WHERE agent_id = 'j-hours'").run();
      db.prepare("DELETE FROM agents WHERE id = 'j-hours'").run();
    }

    // ── The address guard, rule by rule (review N12: M07b, M08b, M08c, M08d) ──
    {
      const { ownerReportAddressSuppressed } = require("./owner-monthly-report-job") as typeof import("./owner-monthly-report-job");
      const bounce = db.prepare("INSERT INTO email_bounces (email, bounced_at, bounce_type) VALUES (?, '2026-10-01T00:00:00Z', ?)");
      bounce.run("klage@guard.example", "complaint");
      bounce.run("Avmeldt@Guard.example", "unsubscribe");
      bounce.run("myk@guard.example", "soft");
      db.prepare("INSERT INTO agent_blocklist (identifier_type, identifier_value, reason) VALUES ('agent_id', 'g-blocked-agent', 'test')").run();
      ok(ownerReportAddressSuppressed(db as any, "g-1", "klage@guard.example") === "suppressed", "guard: a complaint on the address stops the report");
      ok(ownerReportAddressSuppressed(db as any, "g-1", "avmeldt@guard.example") === "suppressed", "guard: an address that unsubscribed from our outreach gets no report (any casing)");
      ok(ownerReportAddressSuppressed(db as any, "g-1", "myk@guard.example") === null, "guard: a soft bounce alone does not stop it");
      ok(ownerReportAddressSuppressed(db as any, "G-Blocked-Agent", "fri@guard.example") === "blocklisted", "guard: a blocklisted profile stops the report whatever the address");
      ok(ownerReportAddressSuppressed(db as any, "g-1", "fri@guard.example") === null, "guard: a clean address passes");
      const broken = { prepare() { throw new Error("db down"); } };
      ok(ownerReportAddressSuppressed(broken as any, "g-1", "fri@guard.example") === "suppressed", "guard: when the check cannot be read, the address counts as suppressed (fails closed)");
      db.prepare("DELETE FROM email_bounces WHERE email LIKE '%guard.example'").run();
      db.prepare("DELETE FROM agent_blocklist WHERE identifier_value = 'g-blocked-agent'").run();
    }

    // ── The searches in the e-mail: each rule on its own (review N12, M20–M20e) ──
    // Every term a rule must stop is asked MORE often than the terms that may
    // be shown, so a rule that is taken away puts its term first in the list.
    {
      agent("j-sok", "Søk Gård");
      claim.run("cl-sok", "j-sok", "eier@sok.example", "verified", "2026-02-01T00:00:00Z", "2026-02-01T00:00:00Z");
      active("j-sok");
      let n = 0;
      const ask = (term: string, day: string, times: number, extra: { traffic_class?: string; is_internal?: number } = {}) => {
        for (let i = 0; i < times; i++) {
          db.prepare("INSERT INTO conversations (id, seller_agent_id, query_text, created_at, traffic_class, is_internal) VALUES (?, 'j-sok', ?, ?, ?, ?)")
            .run(`sok-${++n}`, term, `${day} 10:00:00`, extra.traffic_class ?? "external", extra.is_internal ?? 0);
        }
      };
      ask("ring ola 91234567", "2027-03-03", 6);                       // a phone number
      ask("ola@example.no honning", "2027-03-03", 6);                  // an e-mail address
      ask("poteter", "2026-12-31", 6);                                 // the day before the period
      ask("jordbær", "2027-04-01", 6);                                 // the day after
      ask("økologiske egg", "2027-03-04", 6);                          // an organic claim, no Debio status shown
      ask("billig lån", "2027-03-05", 6, { traffic_class: "spam" });   // a conversation classified as spam
      ask("intern test", "2027-03-05", 6, { is_internal: 1 });         // an internal conversation
      ask("gulrot", "2027-03-06", 3);
      ask("rå honning", "2027-03-07", 2);
      ask("løk", "2027-03-31", 1);                                     // the last day of the period
      ask("egg", "2027-01-01", 1);                                     // the first day; a fourth term
      const sok = buildOwnerMonthlyReport(db as any, "j-sok", q1, { nowMs: NOW, extras: true })!;
      const listed = (/Dette spurte folk om da de fant deg[^\n]*\n((?:- [^\n]*\n)+)/.exec(sok.text)?.[1] ?? "").trim().split("\n");
      ok(JSON.stringify(listed) === JSON.stringify(["- gulrot", "- rå honning", "- egg"]) || JSON.stringify(listed) === JSON.stringify(["- gulrot", "- rå honning", "- løk"]),
        `searches: exactly the three most asked terms that pass every rule (got ${JSON.stringify(listed)})`);
      for (const [bad, why] of [["91234567", "a phone number"], ["ola@example.no", "an e-mail address"], ["poteter", "the day before the period"], ["jordbær", "the day after the period"],
        ["økologiske egg", "an organic claim"], ["billig lån", "a spam conversation"], ["intern test", "an internal conversation"]] as const) {
        ok(!sok.text.includes(bad) && !sok.html.includes(bad), `searches: ${why} is not in the e-mail, though it was asked most`);
      }
      ok(listed.length === 3, "searches: a term a rule drops gives its place to the next (three are still shown)");
      for (const t of ["sok-"]) db.prepare("DELETE FROM conversations WHERE id LIKE ?").run(`${t}%`);
      db.prepare("DELETE FROM agent_claims WHERE agent_id = 'j-sok'").run();
      db.prepare("DELETE FROM confirmed_assistant_opens_daily WHERE profile_id = 'j-sok'").run();
      db.prepare("DELETE FROM agents WHERE id = 'j-sok'").run();
      // The HTML version escapes a term (the reader's own rule refuses markup, so the template is tried directly).
      const escd = renderOwnerMonthlyReport({
        producerName: "Søk Gård", numbers: sok.numbers, mineValgUrl: "https://x.test/valg", unsubscribeUrl: null,
        extras: { searches: ["egg <b>&</b> \"ost\""], suggestion: null, frequencyChoice: false },
      } as any);
      ok(escd.html.includes("<li>egg &lt;b&gt;&amp;&lt;/b&gt; &quot;ost&quot;</li>") && !escd.html.includes("<b>&</b>"), "searches: a term is escaped in the HTML version");
    }

    // ── F1: text nobody wrote, and searches for another place (searched-terms-rule.ts) ──
    // Again every term that must go is asked more often than those that may stand.
    {
      const place = db.prepare("UPDATE agents SET city = ?, lat = ?, lng = ?, categories = ? WHERE id = ?");
      const at = (id: string, name: string, city: string, lat: number | null, lng: number | null, categories: string[]) => {
        agent(id, name);
        place.run(city, lat, lng, JSON.stringify(categories), id);
      };
      at("f1-reko", "REKO-ringen Tønsberg", "Tønsberg", 59.27, 10.41, ["reko"]);
      at("f1-fisk", "Hommelstad Gård", "Hamar", 60.79, 11.07, ["meat", "fish"]);
      at("f1-honning", "Bilyst Elbe", "Hønefoss", 60.17, 10.26, ["honey"]);
      at("f1-marked", "Farmors Marked", "Kristiansand", 58.15, 8.0, ["vegetables", "other"]);
      at("f1-navn", "Voss Ysteri", "Hamar", 60.79, 11.07, ["dairy"]);
      at("f1-to", "Selvplukk", "Mjøndalen/Drammen", null, null, ["berries"]);
      at("f1-ukjent", "Uten Sted", "", null, null, ["eggs"]);
      // Producers elsewhere: their category buttons are where the button texts come from.
      at("f1-x1", "REKO Gol", "Gol", 60.7, 8.95, ["reko"]);
      at("f1-x2", "REKO Kvam", "Kvam", 61.66, 9.7, ["reko"]);
      at("f1-x3", "REKO Rosendal", "Rosendal", 59.99, 6.01, ["reko"]);
      at("f1-x4", "Bodø Fisk", "Bodø", 67.28, 14.4, ["fish"]);
      at("f1-x5", "Farsund Butikk", "Farsund", 58.09, 6.8, ["other", "sheep"]);
      let n = 0;
      const ask = (id: string, term: string, times: number) => {
        for (let i = 0; i < times; i++) conv.run(`f1-${++n}`, id, term, "2027-03-10 10:00:00");
      };
      const shown = (id: string): string[] => buildOwnerMonthlyReport(db as any, id, q1, { nowMs: NOW, extras: true })!.extras!.searches;
      const eq = (got: string[], want: string[], label: string) => ok(JSON.stringify(got) === JSON.stringify(want), `F1: ${label} (got ${JSON.stringify(got)})`);

      for (const t of ["reko-ring Gol", "reko-ring Kvam", "reko-ring Rosendal"]) ask("f1-reko", t, 9);
      const reko = buildOwnerMonthlyReport(db as any, "f1-reko", q1, { nowMs: NOW, extras: true })!;
      eq(reko.extras!.searches, [], "the three REKO searches for other places are not listed");
      ok(!reko.text.includes(OWNER_REPORT_SEARCHES_HEADING) && !reko.html.includes(OWNER_REPORT_SEARCHES_HEADING), "F1: with no search left the whole section is left out");
      ask("f1-reko", "rå honning tønsberg", 3);
      ask("f1-reko", "rå honning", 2);
      ask("f1-reko", "reko vestfold", 1);
      eq(shown("f1-reko"), ["rå honning tønsberg", "rå honning", "reko vestfold"], "the producer's own town, no place, and its own fylke are listed");

      ask("f1-fisk", "fisk Bodø", 9);
      ask("f1-fisk", "fisk bodø", 8);          // typed by a person: another place all the same
      ask("f1-fisk", "fersk fisk i Nordland", 7);
      ask("f1-fisk", "laks averøy", 6);         // no producer there and no town in the table: judged by its fylke
      ask("f1-fisk", "fisk Hamar", 5);          // the producer's own button
      ask("f1-fisk", "fersk fisk Hamar", 3);    // no button says this
      ask("f1-fisk", "fisk brumunddal", 2);     // the next town
      ask("f1-fisk", "fisk hedmarken", 1);      // the district it lies in
      eq(shown("f1-fisk"), ["fersk fisk Hamar", "fisk brumunddal", "fisk hedmarken"], "another place goes, however it is written; the town, the next town and the district stand");

      ask("f1-honning", "nærhetssøk", 9);
      ask("f1-honning", "Nærhetssøk", 8);
      ask("f1-honning", "honey, meat — organic", 7);
      ask("f1-honning", "honning", 2);
      ask("f1-honning", "honning hønefoss", 1);
      eq(shown("f1-honning"), ["honning", "honning hønefoss"], "phrases our own code writes are not listed");

      ask("f1-marked", "annet Farsund", 9);
      ask("f1-marked", "annet kristiansand", 8);
      ask("f1-marked", "annet", 7);
      ask("f1-marked", "sheep Farsund", 6);
      ask("f1-marked", "vegetables Kristiansand", 5); // the English page's button
      ask("f1-marked", "gulrot", 1);
      eq(shown("f1-marked"), ["gulrot"], "«annet» and the buttons of the Norwegian and English pages are not listed");

      ask("f1-navn", "voss ysteri", 3);
      ask("f1-navn", "ysteri voss sentrum", 2);
      ask("f1-navn", "ost bergen", 9);
      eq(shown("f1-navn"), ["voss ysteri", "ysteri voss sentrum"], "a place in the producer's own name is its name");

      ask("f1-to", "bær Mjøndalen/Drammen", 3);
      ask("f1-to", "bær drammen", 2);
      ask("f1-to", "bær larvik", 9);
      eq(shown("f1-to"), ["bær drammen"], "a stored place that names two towns: both are its own");

      ask("f1-ukjent", "egg bodø", 2);
      ask("f1-ukjent", "nærhetssøk", 3);
      eq(shown("f1-ukjent"), ["egg bodø"], "a producer without a known place is not judged on places");

      const { getProfileActivity, getTopQueryTermsInRange } = require("./profile-activity-service") as typeof import("./profile-activity-service");
      // The rule itself, term by term (first review of lokal#1949).
      const { searchedTermRule } = require("./searched-terms-rule") as typeof import("./searched-terms-rule");
      const judge = (id: string, stand: string[], go: string[]) => {
        const rule = searchedTermRule(db as any, id);
        for (const t of stand) ok(rule(t), `F1 rule: ${id} keeps «${t}»`);
        for (const t of go) ok(!rule(t), `F1 rule: ${id} drops «${t}»`);
      };
      // Keys and phrases the server stores; one key alone is a word a person can type.
      judge("f1-ukjent", ["honey", "egg, honning", "egg og ost"], ["honey, meat", "dairy, eggs", "local, fresh", "honey — local", "strukturert søk", "Strukturert søk", "annat", "other"]);
      judge("f1-reko", ["røkt ål", "ål", "juletre gran", "honning moss", "egg tønsberg eller bergen", "egg oslo og tønsberg", "mat østlandet"],
        ["egg kristiansand", "egg bergen", "mat vestlandet", "fisk lofoten", "fisk fosen", "egg troms"]);
      // Without coordinates: what cannot be told stands.
      at("f1-u1", "Potetgården", "Brandbu", null, null, ["vegetables"]);
      at("f1-u2", "Tørrfiskbua", "Henningsvær", null, null, ["fish"]);
      at("f1-u3", "Fiskebua", "Herøy", null, null, ["fish"]);
      at("f1-u4", "Eggbua", "Ukjentgrenda", null, null, ["eggs"]);
      judge("f1-u1", ["potet hadeland", "egg jevnaker", "egg roa"], ["egg bodø"]);
      judge("f1-u2", ["tørrfisk lofoten"], ["fisk bergen"]);
      judge("f1-u3", ["fisk ulsteinvik"], []);
      judge("f1-u4", ["egg holmestrand"], []);
      judge("f1-to", ["bær eiker", "bær hokksund", "bær lier"], ["bær bergen"]);
      // A place with no known position, just across a fylke border, may be near.
      at("f1-u5", "Fjellgården", "Røros", 62.57, 11.38, ["meat"]);
      judge("f1-u5", ["egg os", "egg tolga", "egg vingelen"], ["egg farsund", "fisk averøya kristiansand"]);
      // A region and a district far from the producer, and near it.
      at("f1-u6", "Lofotfisk", "Svolvær", 68.23, 14.57, ["fish"]);
      judge("f1-u6", ["fisk lofoten", "røkt ål"], ["fisk i ål", "potet hadeland", "egg toten"]);
      // A stored city that is a fylke or a region is no point (second review): its towns stand, towns far from it go.
      const wide = (id: string, city: string, stand: string[], go: string[]) => {
        at(id, "Gården", city, null, null, []);
        judge(id, stand, go);
        at(`${id}-p`, "Gården", city, 60.5, 6.5, []); // the area's middle, stored as if it were the producer's
        judge(`${id}-p`, stand, go);
      };
      wide("f1-w1", "Vestland", ["fisk bergen", "ost sogndal", "egg førde", "egg stryn"], ["fisk bodø", "egg hamar"]);
      wide("f1-w2", "Innlandet", ["egg hamar", "egg lillehammer", "egg gjøvik"], ["fisk bodø"]);
      wide("f1-w3", "Rogaland", ["egg egersund", "egg stavanger"], ["egg hamar"]);
      wide("f1-w4", "Lofoten", ["fisk svolvær", "fisk bergen"], []);
      wide("f1-w5", "Trøndelag", ["ost røros"], ["egg oslo"]);
      // The neighbouring fylke is near; one that is all far away is another place (third review of lokal#1949).
      const border = (id: string, city: string, lat: number, lng: number, stand: string[], go: string[]) => {
        at(id, "Gården", city, lat, lng, []);
        judge(id, stand, go);
        at(`${id}-u`, "Gården", city, null, null, []); // the same town without a coordinate of its own
        judge(`${id}-u`, stand, go);
      };
      border("f1-n1", "Oslo", 59.91, 10.75, ["honning akershus", "egg oslo", "honning østfold", "mat østlandet"], ["honning agder", "honning vestland", "fisk nordland", "mat vestlandet", "fisk nord-norge"]);
      border("f1-n2", "Larvik", 59.05, 10.03, ["honning telemark", "honning vestfold", "mat sørlandet"], ["honning trøndelag", "fisk rogaland"]);
      border("f1-n3", "Porsgrunn", 59.14, 9.66, ["honning vestfold", "honning telemark"], ["honning innlandet", "fisk nordland"]);
      border("f1-n4", "Kragerø", 58.87, 9.41, ["fisk agder", "fisk telemark"], ["fisk vestland", "fisk troms"]);
      // Beside a town, the neighbouring fylke only says where the town is; the town decides.
      border("f1-n5", "Oslo", 59.91, 10.75, ["honning ås akershus", "honning lillestrøm, akershus", "honning trysil, oslo"], ["honning trysil", "honning trysil, innlandet"]);
      border("f1-n6", "Tønsberg", 59.27, 10.41, ["reko buskerud", "reko telemark"], ["reko gol", "reko gol buskerud"]);
      border("f1-n7", "Kragerø", 58.87, 9.41, ["fisk risør agder"], ["fisk farsund agder"]);
      border("f1-n10", "Arendal", 58.46, 8.77, ["fisk farsund agder", "fisk agder"], ["fisk farsund"]); // its own fylke still counts
      // A merged fylke or a landsdel is near when one of its fylker is, and far when all are.
      border("f1-n8", "Kristiansand", 58.15, 8.0, ["mat vestlandet", "mat rogaland"], ["mat møre og romsdal", "mat viken"]);
      border("f1-n9", "Drammen", 59.74, 10.2, ["mat viken", "mat vestfold og telemark"], ["mat troms og finnmark"]);
      // Only a fylke is known: measured from that fylke.
      wide("f1-w6", "Telemark", ["honning agder", "honning vestfold"], ["fisk nordland", "fisk finnmark"]);

      // A name that is two towns, with a producer in the other one.
      at("f1-h1", "Nordfisk", "Herøy", 65.97, 12.29, []);
      at("f1-h2", "Sørfisk", "Herøy", 62.32, 5.75, []);
      judge("f1-u3", ["fisk ulsteinvik", "fisk ålesund", "fisk sandnessjøen"], ["fisk oslo"]);
      // …and as the place asked for: near one of the two is enough.
      at("f1-h3", "Kystgården", "Ulsteinvik", 62.34, 5.85, []);
      judge("f1-h3", ["fisk herøy"], []);
      // The same kommune, however far apart.
      at("f1-k2", "Annen", "Heimdal", 63.35, 10.35, []);
      at("f1-k3", "Feilplassert", "Trondheim", 62.4, 10.9, []); // 100 km from Heimdal by its coordinate
      judge("f1-k3", ["egg heimdal"], []);
      // Goods and everyday words that are place names too.
      judge("f1-fisk", ["sylte", "hjemmelaget sylte", "sylte til jul", "fersk torsken", "silda", "gård ved fjellet", "sand"], ["fisk i torsken", "ost i sylte"]);

      // The Swedish page's button, and a stored city with a space after it.
      at("f1-u7", "Ägg", "Skien ", 59.21, 9.61, ["eggs"]);
      judge("f1-u7", ["egg Skien nord"], ["ägg Skien", "eggs Skien", "egg Skien"]);
      // Odd stored categories never throw.
      db.prepare("UPDATE agents SET categories = 'ikke json' WHERE id = 'f1-u7'").run();
      judge("f1-u7", ["ferske egg Skien"], ["egg Skien"]);
      db.prepare("UPDATE agents SET categories = '{\"a\":1}' WHERE id = 'f1-u7'").run();
      judge("f1-u7", ["ferske egg Skien"], ["egg Skien"]);

      // Seen in the December reports of 30.12.2026. A producer without a stored city: its button names the geocoder's place.
      const label = db.prepare("UPDATE agents SET city = ?, geo_place_label = ? WHERE id = ?");
      at("f1-g1", "Bryggeriet", "", 60.07, 11.03, ["beer", "kortreist"]);
      at("f1-g2", "Bryggerhuset", "Stange", 60.4, 11.2, ["beverages"]);
      label.run(null, "Stedutenregister", "f1-g1");
      judge("f1-g2", ["øl fra Stedutenregister", "øl"], ["øl Stedutenregister", "beer Stedutenregister", "kortreist Stedutenregister"]);
      label.run("", "Stedutenregister", "f1-g1");
      judge("f1-g2", ["øl fra Stedutenregister"], ["øl Stedutenregister"]);
      // A city filled in later: the clicks on the old label are still there. A city with stray spaces.
      label.run("Stange", "Stedutenregister", "f1-g1");
      judge("f1-g2", [], ["øl Stedutenregister", "øl Stange"]);
      label.run(" Annetsted", null, "f1-g1");
      judge("f1-g2", ["lyst øl  Annetsted"], ["øl  Annetsted", "øl Annetsted"]);
      // A tag of a structured search is no button.
      judge("f1-g2", ["fresh Stange", "organic Stange"], []);
      label.run("", "Gjerdrum", "f1-g1");
      judge("f1-g2", ["øl gjerdrum", "lyst øl Gjerdrum"], ["øl Gjerdrum"]);
      // Nobody stands there now (the place or the category is corrected since the click): still a button's text.
      at("f1-g3", "Gårdsutsalget", "Kleppe", 58.77, 5.63, ["vegetables"]);
      judge("f1-g3", ["nypoteter Klepp", "urter klepp"], ["urter Klepp kommune", "herbs Klepp kommune", "örter Klepp kommune", "grønnsaker Klepp"]);
      // A label before a name that is no place is a person's search.
      judge("f1-g2", ["øl Nøgne Ø", "kjøtt Hereford", "bryggeri Stange"], []);
      // One question is listed once: whatever its capitals, and one category in one language.
      for (const [t, times] of [["Hjort", 9], ["hjort", 8], ["kjøtt", 7], ["meat", 6], ["Kjøtt", 5], ["hjortekjøtt", 1]] as const) ask("f1-g3", t, times);
      eq(shown("f1-g3"), ["Hjort", "kjøtt", "hjortekjøtt"], "the same question in other capitals or as the English category is not listed again");
      // A button text left out does not hide the same words typed by a person.
      ask("f1-g3", "urter Klepp", 20);
      ask("f1-g3", "urter klepp", 10);
      eq(shown("f1-g3"), ["urter klepp", "Hjort", "kjøtt"], "a left-out button text does not hide a person's search");

      // F2 rule 5: a place or a postal code alone says where, not what. Goods beside it, or the producer's whole name, stand.
      at("f1-p1", "Hamar", "Hamar", 60.79, 11.07, ["meat"]);
      judge("f1-fisk", ["fisk hamar", "mat hamar", "2316 potet", "gårdsbutikk i hamar"],
        ["hamar", "Hamar", "i Hamar", "Hamar kommune", "hamar og stange", "nær hamar", "innlandet", "hedmarken", "2316", "2316 Hamar", "Hamar 2316"]);
      judge("f1-p1", ["hamar", "Hamar"], ["stange", "2316"]);
      // «and» is duck and «ved» is firewood: goods, unless «and» stands between two places. The country is a place.
      judge("f1-fisk", ["and", "and hamar", "ved", "ved Hamar", "fersk and", "and og ved"],
        ["Hamar and Stange", "Hamar, Norge", "Hamar Norway", "Norge", "norway", "i Norge", "2316 Hamar, Norway", "Hamar sentrum", "Hamar by"]);
      judge("f1-ukjent", ["egg"], ["hamar", "2316"]);

      // F2 rule 5: our own examples, however they are written. A person's search with the same goods and place stands.
      const { RFB_EXAMPLE_QUERIES, isRfbExampleQuery } = require("../config/rfb-example-queries") as typeof import("../config/rfb-example-queries");
      at("f1-e1", "Bigården", "Trondheim", 63.43, 10.4, ["honey"]);
      at("f1-e2", "Osloparsellen", "Oslo", 59.91, 10.75, ["honey", "vegetables"]);
      judge("f1-e1", ["finn honning nær Trondheim", "honning trondheim levering", "fersk ost Trondheim"],
        ["finn honning med levering nær Trondheim", "Finn honning  med levering nær trondheim?", "«honning Trondheim»", "ost trondheim", "honey Trondheim."]);
      judge("f1-e2", ["lokal honning oslo", "lokale grønnsaker oslo"], ["honning oslo", "grønnsaker i Oslo", "honey Oslo", "honey oslo", "vegetables oslo", "local eggs", "vingård"]);
      for (const t of RFB_EXAMPLE_QUERIES) ok(!searchedTermRule(db as any, "f1-ukjent")(t), `F2 rule 5: the example «${t}» is not shown`);
      ask("f1-e1", "finn honning med levering nær Trondheim", 9);
      ask("f1-e1", "Trondheim", 8);
      ask("f1-e1", "lynghonning", 1);
      eq(shown("f1-e1"), ["lynghonning"], "neither our own example nor a place alone is listed in the report");
      eq(getProfileActivity(db as any, "f1-e1", "/produsent/x").topQueryTerms.map((t) => t.term), ["lynghonning"], "nor on the profile");

      // Every example we publish is in the list, so a new one cannot come back as a question from people.
      const source = (file: string): string => readFileSync(join(__dirname, "..", file), "utf8");
      const quoted = (text: string): string[] => [...text.matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((m) => m[1]);
      const published: Record<string, string[]> = {
        "agent card": [...source("services/marketplace-registry.ts").matchAll(/^\s*examples: \[([^\]]*)\]/gm)].flatMap((m) => quoted(m[1])),
        "extended card": [...source("routes/a2a.ts").matchAll(/examples: \[("[^\]]*")\]/g)].flatMap((m) => quoted(m[1])).filter((t) => !t.startsWith("MCP tools/call") && !/^[\w\\]*$/.test(t)),
        "lokal_search": [...(source("routes/mcp.ts").match(/Producer name, product query, or location search[^"]*Examples: ([^"]*?)\. May be/)?.[1] ?? "").matchAll(/'([^']+)'/g)].map((m) => m[1]),
        "guide": [...source("routes/seo.ts").matchAll(/<div class="gma-examples">([\s\S]*?)<\/div>/g)].flatMap((m) => [...m[1].matchAll(/<li>["«](.*?)["»]<\/li>/g)].map((x) => x[1])),
        "brand": [...(BRAND_ENTITIES.rfb.exampleQueries)],
        "manifest": quoted((JSON.parse(source("../mcp-server/manifest.json")).long_description as string).split("Examples:")[1] ?? ""),
        "custom GPT": [...(source("../custom-gpt-instructions.md").split("## Conversation starters")[1] ?? "").matchAll(/^- (.+)$/gm)].map((m) => m[1].trim()),
        "setup guide": [...source("../SETUP-GUIDE.md").matchAll(/(?:spørre Claude|Claude:\*\* Spør) "([^"]+)"|Skriv til Claude:\s+```\s+([^\n]+)/g)].map((m) => m[1] ?? m[2]),
      };
      const least: Record<string, number> = { "agent card": 7, "extended card": 3, "lokal_search": 3, "guide": 10, "brand": 3, "manifest": 4, "custom GPT": 4, "setup guide": 3 };
      for (const [where, texts] of Object.entries(published)) {
        ok(texts.length >= least[where], `F2 rule 5: the examples of the ${where} are read (got ${texts.length})`);
        for (const t of texts) ok(isRfbExampleQuery(t), `F2 rule 5: «${t}» (${where}) is in RFB_EXAMPLE_QUERIES`);
      }

      // It runs on every profile page: many producers and 300 texts for other places must stay cheap.
      // The time is generous (a slow CI machine); the first version, which read every producer per text, took 250–650 ms.
      db.transaction(() => {
        for (let i = 0; i < 1900; i++) at(`f1-many-${i}`, `Gård ${i}`, `Sted${i % 700}`, 59 + (i % 90) / 10, 6 + (i % 50) / 10, ["eggs", "meat"]);
      })();
      const towns = ["bodø", "tromsø", "alta", "narvik", "harstad", "mosjøen"];
      const many = Array.from({ length: 300 }, (_, i) => `vare${i} ${towns[i % towns.length]}`);
      searchedTermRule(db as any, "f1-reko")("oppvarming bodø");
      const best = Math.min(...[0, 1, 2].map(() => {
        const t0 = performance.now();
        const rule = searchedTermRule(db as any, "f1-reko");
        const kept = many.filter(rule).length;
        ok(kept === 0, "F1 cost: 300 texts for towns far away are all left out");
        return performance.now() - t0;
      }));
      ok(best < 150, `F1 cost: 300 texts against 1900 producers in under 150 ms (took ${best.toFixed(0)} ms)`);

      // Rows beyond the first 30 are read, so a real search is found behind many button texts.
      for (let i = 0; i < 40; i++) ask("f1-u1", `${"a".repeat(2 + (i % 20))}${i} bodø`, 2);
      ask("f1-u1", "mandelpotet", 1);
      eq(getTopQueryTermsInRange(db as any, "f1-u1", { from: "2027-03-01", to: "2027-03-30" }).map((t) => t.term), ["mandelpotet"], "a real search behind 40 texts for another place is found");

      // The profile's «Hva folk søker etter» follows the same rule.
      eq(getProfileActivity(db as any, "f1-fisk", "/produsent/x").topQueryTerms.map((t) => t.term), ["fersk fisk Hamar", "fisk brumunddal", "fisk hedmarken"], "the profile page shows the same three");

      db.prepare("DELETE FROM conversations WHERE id LIKE 'f1-%'").run();
      db.prepare("DELETE FROM agents WHERE id LIKE 'f1-%'").run();
    }

    // ── The flag ─────────────────────────────────────────────────────────
    ok(!isOwnerMonthlyReportSendEnabled({}), "flag: unset = off");
    ok(isOwnerMonthlyReportSendEnabled({ [OWNER_MONTHLY_REPORT_SEND_FLAG]: "1" }) && isOwnerMonthlyReportSendEnabled({ [OWNER_MONTHLY_REPORT_SEND_FLAG]: "true" }), "flag: «1» and «true» = on");
    ok(!isOwnerMonthlyReportSendEnabled({ [OWNER_MONTHLY_REPORT_SEND_FLAG]: "0" }) && !isOwnerMonthlyReportSendEnabled({ [OWNER_MONTHLY_REPORT_SEND_FLAG]: "yes" }), "flag: anything else = off");

    // ── AK1: the two additions in the template ───────────────────────────
    const plain = buildOwnerMonthlyReport(db as any, "j-a", q1, { nowMs: NOW })!;
    ok(plain.extras === null && !plain.text.includes(OWNER_REPORT_SEARCHES_HEADING) && !plain.text.includes(OWNER_REPORT_SUGGESTION_HEADING) && !plain.text.includes(OWNER_REPORT_PROMISE),
      "flag off: the e-mail without the additions and the promise line");
    const withA = buildOwnerMonthlyReport(db as any, "j-a", q1, { nowMs: NOW, extras: true })!;
    ok(withA.text.includes(`${OWNER_REPORT_SEARCHES_HEADING}\n- rå honning\n- egg hamar\n- gulrot\n`), "AK1: searches listed, most asked first, at most three");
    ok(!withA.text.includes("poteter"), "AK1: a search from before the three months is not listed");
    ok(!withA.text.includes("91234567") && !withA.html.includes("91234567"), "AK1: a search with a phone number is never shown");
    ok(!withA.text.includes("økologiske egg"), "AK1: a search with an organic claim is left out where the profile shows no Debio status");
    const suggestionText = OWNER_REPORT_SUGGESTIONS.find((x) => x.field === "opening_hours")!.text;
    ok(suggestionText === "Legg inn åpningstidene, så kan assistentene svare på om du har åpent.", "AK1: the opening-hours suggestion is the draft's sentence");
    ok(withA.text.includes(`${OWNER_REPORT_SUGGESTION_HEADING}\n${suggestionText}\nhttps://report.example.test/eier/j-a\n`), "AK1: one suggestion for the first missing field, with the link to the owner's pages");
    ok(withA.html.includes(OWNER_REPORT_SEARCHES_HEADING) && withA.html.includes("<li>rå honning</li>") && withA.html.includes(`href="https://report.example.test/eier/j-a"`), "AK1: the same in the HTML version");
    ok(withA.text.indexOf(OWNER_REPORT_PROMISE) > withA.text.indexOf(OWNER_REPORT_SUGGESTION_HEADING) && withA.text.indexOf("Hilsen") > withA.text.indexOf(OWNER_REPORT_PROMISE), "AK1: the promise stands at the bottom, before the greeting");
    ok(OWNER_REPORT_PROMISE === "Å stå oppført er gratis, og ingen kan betale for plass.", "T9: the promise line is the draft's");
    ok(withA.text.includes("\nhttps://report.example.test/eier/j-a/valg\n") && !withA.text.includes("/valg#") && !withA.html.includes("/valg#"),
      "B2: the send edition links to the top of «Mine valg», not into the box «Planlagt», while the frequency choice is not built");
    ok(plain.text.includes("/eier/j-a/valg#planlagt-notify.report"), "B2: without the additions the link is as before");
    ok(!withA.text.includes("Endre hvor ofte") && !withA.html.includes("Endre hvor ofte"), "send edition: no «Endre hvor ofte» link while the choice is not open in «Mine valg»");
    ok(withA.text.includes("/rapport-avmeld/") && withA.html.includes("/rapport-avmeld/"), "send edition: the one-click unsubscribe link is there");
    const withFull = buildOwnerMonthlyReport(db as any, "j-full", q1, { nowMs: NOW, extras: true })!;
    ok(!withFull.text.includes(OWNER_REPORT_SEARCHES_HEADING) && !withFull.text.includes(OWNER_REPORT_SUGGESTION_HEADING), "AK1: a profile with no searches and nothing missing gets neither section");
    ok(withFull.text.includes(OWNER_REPORT_PROMISE), "AK1: ... and still the promise line");
    ok(!/undefined|NaN|null/.test(withA.text + withFull.text), "no undefined/NaN/null in the text");
    setEnv(OWNER_MONTHLY_REPORT_SEND_FLAG, "1");
    ok(buildOwnerMonthlyReport(db as any, "j-a", q1, { nowMs: NOW })!.text.includes(OWNER_REPORT_SEARCHES_HEADING), "flag on: the template is the send edition by default");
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
    ok(row(dry, "j-zero")?.outcome === "skipped" && row(dry, "j-zero")?.reason === "no_lines", "AK3, F2.4: nothing above a threshold → no e-mail, and the dry run says no_lines (visits, clicks and AI fetches do not count)");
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
    ok(a.google_impressions === 2652 && a.google_clicks === 10 && a.google_ai_impressions === 131 && a.assistant_opens === 11 && a.searches === 3 && a.suggestion === "opening_hours",
      `AK2: shown 2652, clicked 10, in AI answers 131, opened 11 (ChatGPT and Claude on this site, first and last day included), three searches, one suggestion (got ${JSON.stringify(a)})`);
    ok(JSON.stringify(a.lines) === JSON.stringify(["search_with_clicks", "ai", "assistants"]) && a.assistant_unknown_days === 1 && a.assistant_counted_from === null, "F2.3: the row names the lines the e-mail has, and the one unknown day");
    const z0 = row(dry, "j-zero")!;
    ok(z0.google_impressions === 4 && z0.google_clicks === 4 && z0.google_ai_impressions === 0 && z0.assistant_opens === 0 && z0.lines.length === 0, "F2.4: the row without a report still has its raw numbers");
    ok(!("views" in a) && !("ai_deliveries" in a) && !("clicks" in a), "F2.3: the old numbers are gone from the rows");
    ok(dry.blocked === undefined && dry.google?.provisional === false && dry.period.from === "2027-01-01" && dry.period.to === "2027-03-31", "dry run: the period, and that Google's numbers are final");
    ok(dry.would_send === 5 && dry.held === 1 && dry.skipped === 7 && dry.already === 0, `dry run: 5 would send, 1 held, 7 skipped (got ${dry.would_send}/${dry.held}/${dry.skipped})`);
    ok(dry.owners === dry.rows.length && dry.rows.length === dry.would_send + dry.held + dry.skipped, "dry run: every owner is on the list with an outcome");

    // AK2: the same Google numbers as the admin view for the same period.
    const view = ownersGoogleView(db as any, { month: MONTH, limit: 100 }, dry.rows.map((x) => ({ id: x.agent_id, name: x.producer_name }))).rows;
    ok(view.length === dry.rows.length && view.every((v) => { const x = row(dry, v.agentId)!; return (v.search?.impressions ?? null) === x.google_impressions && (v.search?.clicks ?? null) === x.google_clicks && (v.ai?.impressions ?? null) === x.google_ai_impressions; }),
      "AK2: every row has the numbers view=owners has");

    const md = ownerReportRunMarkdown(dry);
    ok(md.includes("tørrkjøring for 2027-03") && md.includes("| Bakken Gård | would_send |") && md.includes("| 2652 | 10 | 131 | 11 |  | 1 | Google-søk med klikk, Googles AI-svar, ChatGPT eller Claude | 3 | opening_hours |"), `dry run: the readable report has the recipients, their numbers and the e-mail's lines (got ${md})`);
    ok(md.includes("| Stille Gård | skipped | no_lines |") && !/Besøk|Med i AI-søk|Trykk/.test(md), "F2.4: the readable report says why a producer gets none, and has none of the old columns");
    ok(md.includes("Tørrkjøring: ingenting er sendt"), "dry run: the report says nothing was sent");

    // ══ F2.3 and F2.4: the period, the lines and what stops a send ═══════
    {
      // The period and the months.
      ok(q1.from === "2027-01-01" && q1.to === "2027-03-31" && q1.label === "januar–mars 2027", `period: 2027-03 = the three whole months (got ${JSON.stringify(q1)})`);
      const defaults = [["2027-01-01T00:30:00Z", "2026-12"], ["2027-03-31T12:00:00Z", "2026-12"], ["2027-03-31T22:30:00Z", "2027-03"], ["2027-05-10T12:00:00Z", "2027-03"], ["2027-07-01T12:00:00Z", "2027-06"], ["2027-12-31T12:00:00Z", "2027-09"]];
      for (const [at, want] of defaults) ok(defaultReportMonth(Date.parse(at)) === want, `period: default on ${at} is ${want} (got ${defaultReportMonth(Date.parse(at))})`);
      ok(OWNER_REPORT_FIRST_MONTH === "2027-03", "period: the first report is January–March 2027");

      // The e-mail, word for word as approved 2026-12-31.
      const nbsp = String.fromCharCode(160);
      const approved = [
        "Hei!", "", "Slik ble Bakken Gård funnet gjennom Rett fra Bonden de siste tre månedene.", "",
        `- Vist i Google-søk: 2${nbsp}652 ganger. 10 ganger gikk noen videre til siden din.`,
        "- Vist i Googles AI-svar: 131 ganger.",
        "- Åpnet av ChatGPT eller Claude for noen som spurte: 11 ganger.", "",
        "Tallene kommer fra Google og fra assistenter vi har bekreftet. Andre roboter er ikke med.", "",
      ].join("\n");
      ok(withA.subject === "Slik blir Bakken Gård funnet – Rett fra Bonden" && withA.text.startsWith(approved), `F2 text: subject, intro, lines and sources as approved (got ${withA.text.slice(0, 500)})`);
      ok(approved.split("\n").filter(Boolean).every((l) => withA.html.includes(l.replace(/^- /, "<li>"))), "F2 text: the same in the HTML version");

      // F2.3: no edition of any report has an old line or a number below its threshold.
      for (const { agent_id: id } of dry.rows) {
        for (const extras of [true, false]) {
          const e = buildOwnerMonthlyReport(db as any, id, q1, { nowMs: NOW, extras })!;
          const all = e.text + e.html;
          ok(!/Besøk på profilen|Med i treffene|Trykk på telefon|måneden før|Det var stille|ingen tall for denne/.test(all), `F2.3: ${id} (extras ${extras}) has none of the old lines`);
          const shownCounts = [...e.text.matchAll(/^- (Vist i Google-søk|Vist i Googles AI-svar|Åpnet av [^:]*): ([\d\u00a0]+) ganger/gm)].map((m) => [m[1], Number(m[2].replace(/\u00a0/g, ""))] as const);
          ok(shownCounts.length === e.lines.length && shownCounts.every(([what, n]) => n >= (what.includes("AI-svar") ? 10 : 5)), `F2.3: ${id} shows no number below its threshold (got ${JSON.stringify(shownCounts)})`);
          ok(e.wouldSendReason === "no_lines" ? shownCounts.length === 0 && !e.text.includes(OWNER_REPORT_SOURCES_TEXT) : true, `F2.4: ${id}: no_lines means no line at all`);
        }
      }
      const full = buildOwnerMonthlyReport(db as any, "j-full", q1, { nowMs: NOW, extras: true })!;
      ok(full.text.includes("- Vist i Google-søk: 30 ganger.\n") && !full.text.includes("gikk noen videre") && !full.text.includes("AI-svar") && full.text.includes("for noen som spurte: 6 ganger."),
        `F2.3: four clicks and nine AI impressions are left out, the rest stands (got ${full.text.slice(0, 400)})`);

      // The thresholds, the order and unknown against 0, one at a time.
      const N = (o: Partial<OwnerReportNumbers>): OwnerReportNumbers => ({ search: null, ai: null, assistants: null, assistantUnknownDays: 0, ...o });
      const kinds = (n: OwnerReportNumbers) => ownerReportLines(n).map((l) => l.kind).join(",");
      const sum = (impressions: number, clicks = 0) => ({ impressions, clicks });
      const open = (value: number, countedFrom: string | null = null) => ({ value, countedFrom });
      ok(kinds(N({})) === "" && kinds(N({ search: sum(0), ai: sum(0), assistants: open(0) })) === "", "lines: unknown and 0 give no line");
      ok(kinds(N({ search: sum(4, 4) })) === "" && kinds(N({ search: sum(5, 4) })) === "search" && kinds(N({ search: sum(5, 5) })) === "search_with_clicks", "lines: search from 5, its click sentence from 5 clicks");
      ok(kinds(N({ ai: sum(9) })) === "" && kinds(N({ ai: sum(10) })) === "ai", "lines: Google's AI answers from 10");
      ok(kinds(N({ assistants: open(4) })) === "" && kinds(N({ assistants: open(5) })) === "assistants", "lines: the assistants from 5");
      ok(kinds(N({ search: sum(20), ai: sum(30), assistants: open(40) })) === "assistants,ai,search" && kinds(N({ search: sum(20, 19), ai: sum(21), assistants: open(5) })) === "ai,search_with_clicks,assistants", "lines: highest main number first");
      ok(ownerReportLines(N({ search: sum(1550, 10), ai: sum(140) })).map((l) => l.value).join() === "1550,140", "lines: search and AI answers are never added together");
      ok(ownerReportLines(N({ assistants: open(7, "2027-01-02") }))[0].text === "Åpnet av ChatGPT eller Claude for noen som spurte: 7 ganger (telt fra 2. januar).", "lines: counting started inside the period → «telt fra»");

      // The assistants' coverage, in a database of its own.
      const mem = new Database(":memory:");
      try {
        initMod.__initSchemaForTesting(mem as any);
        const chk = mem.prepare("INSERT INTO assistant_open_checks_daily (vertical_id, day, assistant, outcome, count) VALUES (?, ?, ?, ?, 1)");
        const cov = () => readOwnerReportSources(mem as any, q1, () => null).assistants;
        ok(!cov().counted && cov().unknownDays === 0, "coverage: no check at all → unknown");
        chk.run("rfb", "2027-01-05", "chatgpt", "no_list");
        chk.run("rfb", "2027-01-06", "perplexity", "confirmed"); // an assistant the line does not name
        chk.run("experiences", "2027-01-06", "chatgpt", "confirmed"); // another site
        chk.run("rfb", "2027-04-01", "chatgpt", "confirmed"); // after the period
        ok(!cov().counted && cov().unknownDays === 1, "coverage: only missing lists in the period → unknown, and the day is counted as unknown");
        chk.run("rfb", "2027-01-09", "claude", "not_listed");
        ok(cov().counted && cov().countingSince === "2027-01-09", "coverage: counting starts at the first day something was checked against a list");
        chk.run("rfb", "2027-01-09", "claude", "no_list"); // a day with a real check too
        chk.run("rfb", "2027-02-01", "claude", "no_list");
        chk.run("rfb", "2027-02-01", "chatgpt", "no_list"); // the same day counts once
        chk.run("rfb", "2027-02-03", "claude", "no_list");
        chk.run("rfb", "2027-02-03", "chatgpt", "confirmed"); // Claude's opens that day are still unknown
        ok(cov().unknownDays === 3, `coverage: days where one of them had only no_list, each once (got ${cov().unknownDays})`);
        mem.prepare("INSERT INTO agents (id, name, description, provider, contact_email, url, role, api_key, vertical_id, claimed_at, is_active) VALUES ('m', 'Minne Gård', 'd', 'p', '', '', 'producer', 'km', 'rfb', '2026-01-01', 1)").run();
        mem.prepare("INSERT INTO confirmed_assistant_opens_daily VALUES ('rfb', 'm', '2027-02-03', 'chatgpt', 5)").run();
        const built = buildOwnerMonthlyReport(mem as any, "m", q1, { nowMs: NOW })!;
        ok(built.numbers.search === null && built.numbers.ai === null && built.text.includes("spurte: 5 ganger (telt fra 9. januar)."), "coverage: the number is shown as a minimum, with the day it is counted from; Google not stored is unknown, not 0");
        chk.run("rfb", "2027-01-01", "chatgpt", "not_listed");
        ok(!buildOwnerMonthlyReport(mem as any, "m", q1, { nowMs: NOW })!.text.includes("telt fra"), "coverage: counted from the period's first day → no «telt fra»");
      } finally { mem.close(); }

      // Two profiles with one name: the address shows one of them, so the other's Google numbers are unknown, not 0.
      agent("j-twin", "Bakken gård");
      claim.run("cl-twin", "j-twin", "eier@tvilling.example", "verified", "2026-02-01T00:00:00Z", "2026-02-01T00:00:00Z");
      let lookups = 0;
      // Every read of the stored Google pages, whoever does it: a producer that reads them for itself is one more.
      let googleReads = 0;
      const prepare = db.prepare;
      (db as any).prepare = function (sql: string) { if (/FROM profile_google_pages/.test(sql)) googleReads++; return prepare.call(this, sql); };
      const twins = await runOwnerMonthlyReport({
        trigger: "admin", apply: false, month: MONTH, db: db as any, now, mxResolver, env: {},
        agentIdOf: (slug) => { lookups++; return slug === "bakken-gard" ? "j-a" : agentIdOfProfileSlug(slug); },
      });
      delete (db as any).prepare;
      ok(googleReads === 1 && twins.rows.length > 3, `cost: a run reads Google's pages once, whatever the number of producers (got ${googleReads} for ${twins.rows.length})`);
      const tw = row(twins, "j-twin")!;
      ok(tw.google_impressions === null && tw.google_clicks === null && tw.google_ai_impressions === null && tw.assistant_opens === 0 && row(twins, "j-a")?.google_impressions === 2652,
        `twins: the other profile is unknown, never 0 (got ${JSON.stringify(tw)})`);
      ok(ownerReportRunMarkdown(twins).includes("| – | – | – | 0 |"), "twins: unknown is «–» in the readable report");
      const listed = (db.prepare("SELECT COUNT(DISTINCT page) AS n FROM profile_google_pages WHERE month = ?").get(MONTH) as any).n as number;
      ok(lookups <= listed + twins.rows.length, `cost: Google's addresses are looked up once per run, not per producer (${lookups} lookups, ${listed} addresses, ${twins.rows.length} producers)`);
      db.prepare("DELETE FROM agent_claims WHERE agent_id = 'j-twin'").run();
      db.prepare("DELETE FROM agents WHERE id = 'j-twin'").run();

      // Only a quarter's last month, and nothing before the first report.
      const ONQ = { [OWNER_MONTHLY_REPORT_SEND_FLAG]: "1" };
      const may = new Date("2027-06-10T10:00:00Z");
      for (const kind of ["search", "ai"]) googlePeriod("2027-05", kind, "2027-06-09T09:00:00.000Z", "2027-03-01", "2027-05-31");
      const offQuarter = await runOwnerMonthlyReport({ trigger: "admin", apply: true, month: "2027-05", db: db as any, now: may, mxResolver, env: ONQ, send, controlRecipients: ["kontroll@example.test"] });
      ok(offQuarter.sent === 0 && sentMails.length === 0 && row(offQuarter, "j-a")?.reason === "quarterly_not_due" && row(offQuarter, "j-full")?.reason === "quarterly_not_due", "period: a month inside a quarter is never sent (quarterly_not_due)");
      db.prepare("DELETE FROM profile_google_periods WHERE month = '2027-05'").run();
      let early = "";
      try { await runOwnerMonthlyReport({ trigger: "admin", apply: true, month: "2026-12", db: db as any, now, mxResolver, env: ONQ, send }); } catch (err) { early = err instanceof Error ? err.message : String(err); }
      ok(early === OWNER_REPORT_BEFORE_FIRST && sentMails.length === 0, `period: a send for a month before the first report is refused in the service too (got «${early}»)`);
      const rehearsal = await runOwnerMonthlyReport({ trigger: "admin", apply: false, month: "2026-12", db: db as any, now, mxResolver, env: {} });
      ok(rehearsal.rows.length === dry.rows.length && rehearsal.note.includes("kan ikke sendes"), "period: the dry run takes an earlier month and says it cannot be sent");
      const tickAt = (iso: string) => tickOwnerMonthlyReport({ db: db as any, now: new Date(iso), env: ONQ, send, mxResolver, controlRecipients: ["kontroll@example.test"] });
      for (const [iso, why] of [["2027-01-09T10:00:00Z", "December 2026 is before the first report"], ["2027-02-09T10:00:00Z", "January is no quarter's end"], ["2027-05-09T10:00:00Z", "April is no quarter's end: an owner who joined since gets nothing late"], ["2027-06-09T10:00:00Z", "May is no quarter's end"]] as const) {
        ok((await tickAt(iso)) === null && sentMails.length === 0, `tick: ${iso.slice(0, 10)}: ${why}`);
      }

      // Google's numbers missing or not final: an apply run sends and reserves nothing, the dry run says it.
      const settled = "2027-04-09T09:00:00.000Z";
      const stop = async (label: string, want: RegExp) => {
        let stoppedLookups = 0;
        await tickOwnerMonthlyReport({ db: db as any, now: new Date("2027-04-10T10:00:00Z"), env: ONQ, send, mxResolver, controlRecipients: ["kontroll@example.test"], agentIdOf: () => { stoppedLookups++; return null; } });
        ok(stoppedLookups === 0, `google, ${label}: a stopped run looks up no address (got ${stoppedLookups})`);
        const run = await tickAt("2027-04-10T10:00:00Z");
        ok(run?.blocked === "google_not_final" && run.sent === 0 && run.rows.length === 0 && want.test(run.note) && run.note.startsWith("Ingenting er sendt."), `google, ${label}: the send is stopped and says why (got ${run?.blocked} «${run?.note}»)`);
        ok(sentMails.length === 0 && !db.prepare("SELECT 1 FROM owner_report_sends LIMIT 1").get(), `google, ${label}: nothing sent, nothing reserved`);
        const d = await runOwnerMonthlyReport({ trigger: "admin", apply: false, month: MONTH, db: db as any, now, mxResolver, env: {} });
        ok(d.blocked === "google_not_final" && d.rows.length === dry.rows.length && want.test(d.note) && ownerReportRunMarkdown(d).includes(d.note), `google, ${label}: the dry run still lists everyone, with the same information`);
        return d;
      };
      googlePeriod(MONTH, "search", "2027-04-05T09:00:00.000Z");
      await stop("search provisional", /kan fortsatt endre/);
      googlePeriod(MONTH, "search", settled);
      googlePeriod(MONTH, "ai", "2027-04-05T09:00:00.000Z");
      await stop("AI provisional", /kan fortsatt endre/);
      db.prepare("DELETE FROM profile_google_periods WHERE month = ? AND kind = 'ai'").run(MONTH);
      const noAi = await stop("AI missing", /mangler tallene fra Googles AI-svar\./);
      ok(row(noAi, "j-a")?.google_ai_impressions === null && row(noAi, "j-a")?.google_impressions === 2652 && !row(noAi, "j-a")?.lines.includes("ai"), "google, AI missing: unknown (null), and no line");
      db.prepare("DELETE FROM profile_google_periods WHERE month = ?").run(MONTH);
      const none = await stop("both missing", /mangler tallene fra Google-søk og tallene fra Googles AI-svar/);
      ok(none.google === null && row(none, "j-a")?.google_impressions === null && row(none, "j-a")?.outcome === "would_send" && row(none, "j-a")?.lines.join() === "assistants", "google, both missing: the dry run shows what is known");
      for (const kind of ["search", "ai"]) googlePeriod(MONTH, kind, settled);

      // ── F2.5: the same numbers on the owner's own pages ────────────────
      const nameOf = (id: string) => (db.prepare("SELECT name FROM agents WHERE id = ?").get(id) as { name: string }).name;
      const figures = (id: string, nowMs = NOW) => ownerReportFigures(db as any, { id, name: nameOf(id) }, { nowMs });
      const mailed = (id: string, month = MONTH, nowMs = NOW) => buildOwnerMonthlyReport(db as any, id, parseReportMonth(month, nowMs)!, { nowMs })!;
      setEnv(OWNER_MONTHLY_REPORT_SEND_FLAG, undefined);
      ok(figures("j-a") === null, "F2.5: flag off → nothing on the owner's pages");
      setEnv(OWNER_MONTHLY_REPORT_SEND_FLAG, "1");

      // An earlier name, and a producer merged into this one: both addresses count for j-a, in the e-mail and on the page.
      agent("j-merged", "Gamle Bakken");
      db.prepare("UPDATE agents SET is_active = 0, merged_into = 'j-a' WHERE id = 'j-merged'").run();
      agentIdOfProfileSlug("finnes-ikke"); // the registry makes the alias table at its first lookup
      db.prepare("INSERT INTO agent_slug_aliases (old_slug, agent_id) VALUES ('bakken-for', 'j-a'), ('gamle-bakken-for', 'j-merged')").run();
      googlePage("search", "/produsent/gamle-bakken", 1, 100);
      googlePage("search", "/en/produsent/bakken-for/", 1, 20);
      googlePage("ai", "/produsent/gamle-bakken-for", 0, 3);
      ok(mailed("j-a").numbers.search?.impressions === 2772 && mailed("j-a").numbers.ai?.impressions === 134, `F2.5: the fixture's other addresses count in the e-mail (got ${JSON.stringify(mailed("j-a").numbers)})`);
      const ids = (db.prepare("SELECT id FROM agents WHERE vertical_id = 'rfb' AND is_active = 1").all() as { id: string }[]).map((r) => r.id);
      const differ = ids.filter((id) => JSON.stringify(figures(id)?.lines) !== JSON.stringify(mailed(id).lines.map((l) => l.text)));
      ok(ids.length > 5 && ids.some((id) => mailed(id).lines.length === 3) && ids.some((id) => mailed(id).lines.length === 0) && differ.length === 0, `F2.5: the owner's page has the e-mail's lines for every producer (${ids.length}; differs: ${differ.join()})`);
      ok(figures("j-a")?.periodLabel === "januar–mars 2027", "F2.5: the period is named");
      const asked: string[] = [];
      ownerReportFigures(db as any, { id: "j-a", name: nameOf("j-a") }, { nowMs: NOW, agentIdOf: (slug) => { asked.push(slug); return agentIdOfProfileSlug(slug); } });
      ok([...new Set(asked)].sort().join() === "bakken-for,bakken-gard,gamle-bakken,gamle-bakken-for", `F2.5: a page request looks up this producer's addresses only (got ${asked.join()})`);

      // Google's numbers for the newest quarter are not final: the quarter before, when that one is; else nothing.
      googlePeriod(MONTH, "ai", "2027-04-05T09:00:00.000Z");
      ok(figures("j-a") === null, "F2.5: no quarter with final numbers → nothing");
      for (const kind of ["search", "ai"]) googlePeriod("2026-12", kind, "2027-01-09T09:00:00.000Z", "2026-10-01", "2026-12-31");
      googlePage("search", "/produsent/bakken-gard", 6, 700, "2026-12");
      const before = figures("j-a");
      ok(before?.periodLabel === "oktober–desember 2026" && before.lines.join() === mailed("j-a", "2026-12").lines.map((l) => l.text).join() && before.lines[0].includes("700 ganger"), `F2.5: until the new quarter is final the page shows the one before (got ${JSON.stringify(before)})`);
      // No report was sent for that quarter, or to an owner who has unsubscribed: the text must not say so.
      ok(!/(samme tallene som i rapporten|fikk|har sendt|sendte|sender vi)/.test(Object.values(OWNER_REPORT_FIGURES_TEXTS).join(" ")), "F2.5: the page does not claim that an e-mail was sent for the period");
      googlePeriod(MONTH, "ai", settled);
      ok(figures("j-a")?.periodLabel === "januar–mars 2027", "F2.5: final → the new quarter");

      // The two pages.
      const valg = (id: string, stats: unknown = undefined) => renderOwnerFeaturesPageBody({
        agent: { id, name: id }, resolved: resolveOwnerFeatures("rfb", id, { db: db as any }), level: null, showIntro: false, notice: null, confirm: null, levelPreview: null,
        log: { rows: [], page: 1, pages: 1, total: 0 }, statsHref: "/x", interest: new Set<string>(), stats, reportFigures: figures(id),
      } as any);
      const stat = (id: string) => renderOwnerStatsPageBody({ stats: null, nowMs: NOW, reportFigures: figures(id) });
      const small = ids.find((id) => mailed(id).lines.length === 0)!;
      for (const [page, html, none] of [["Mine valg", valg("j-a", null), valg(small, null)], ["Statistikk", stat("j-a"), stat(small)]] as const) {
        ok(mailed("j-a").lines.every((l) => html.includes(`<li>${l.text}</li>`)) && html.includes("Slik ble profilen funnet januar–mars 2027</h") && html.includes(`${OWNER_REPORT_SOURCES_TEXT} ${OWNER_REPORT_FIGURES_TEXTS.same}`), `F2.5: «${page}» shows the lines, the period and where the numbers come from`);
        ok(none.includes(OWNER_REPORT_FIGURES_TEXTS.none) && !none.includes(OWNER_REPORT_FIGURES_TEXTS.same), `F2.5: «${page}» says so when there is too little to show`);
      }
      ok(renderOwnerStatsPageBody({ stats: null, nowMs: NOW, reportFigures: null }) === renderOwnerStatsPageBody({ stats: null, nowMs: NOW }) && !renderOwnerStatsPageBody({ stats: null, nowMs: NOW }).includes("Slik ble profilen"), "F2.5: nothing to show → «Statistikk» is as before");
      const entry = ownerFeatureRegistryFor("rfb").find((x) => x.key === "notify.report")!;
      ok(ownerFeatureEntryForEnv(entry, ONQ).description.no.includes("vist i Google") && ownerFeatureEntryForEnv(entry, {}).description.no === "Visninger, med i AI-svar og klikk, sendt på e-post.", "F2.5: «Mine valg» describes the report as it is now; flag off, the text from before");
      for (const t of Object.values(OWNER_REPORT_FIGURES_TEXTS)) ok(!/[—–]/.test(t), `text rule: no dash in «${t.slice(0, 40)}…»`);

      // A read that fails takes the numbers away, never the page.
      const logged = console.error;
      console.error = () => undefined;
      try {
        ok(ownerReportFigures(db as any, { id: "j-a", name: nameOf("j-a") }, { nowMs: NOW, agentIdOf: () => { throw new Error("nede"); } }) === null, "F2.5: a failed read → nothing, no error on the page");
      } finally { console.error = logged; }

      // As it was, for the rest of this file.
      setEnv(OWNER_MONTHLY_REPORT_SEND_FLAG, undefined);
      db.prepare("DELETE FROM profile_google_pages WHERE month = '2026-12' OR page LIKE '%gamle-bakken%' OR page LIKE '%bakken-for%'").run();
      db.prepare("DELETE FROM profile_google_periods WHERE month = '2026-12'").run();
      db.prepare("DELETE FROM agent_slug_aliases").run();
      db.prepare("DELETE FROM agents WHERE id = 'j-merged'").run();
    }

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
    ok(ownerReportSendWindowOpen(new Date("2026-12-20T16:59:00Z")) && !ownerReportSendWindowOpen(new Date("2026-12-20T17:00:00Z")), "window: closes 18:00 Oslo on the 20th");
    ok(!ownerReportSendWindowOpen(new Date("2026-12-21T10:00:00Z")), "window: the 21st → closed");
    ok(ownerReportSendWindowOpen(new Date("2026-07-02T06:00:00Z")), "window: summer time, 08:00 Oslo = 06:00 UTC");
    const ON = { [OWNER_MONTHLY_REPORT_SEND_FLAG]: "1" };
    ok((await tickOwnerMonthlyReport({ db: db as any, now: new Date("2027-04-21T10:00:00Z"), env: ON, send, mxResolver })) === null && sentMails.length === 0, "tick outside the window: does nothing");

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
    ok(mailA.to === "eier@bakken.example" && mailA.subject === "Slik blir Bakken Gård funnet – Rett fra Bonden", "first send: to the owner, the template's subject");
    ok(mailA.textContent.includes(OWNER_REPORT_SEARCHES_HEADING) && mailA.textContent.includes(OWNER_REPORT_SUGGESTION_HEADING) && mailA.textContent.includes(OWNER_REPORT_PROMISE), "first send: the send edition (both additions and the promise)");
    ok(!!mailA.unsubscribeUrl && mailA.textContent.includes(mailA.unsubscribeUrl!) && mailA.unsubscribeUrl!.startsWith("https://report.example.test/rapport-avmeld/"), "first send: the unsubscribe link is in the mail and in its header value");
    const copy = sentMails[1];
    ok(copy.to === "kontroll@example.test" && copy.subject.startsWith("Kontrollkopi: ") && copy.unsubscribeUrl === null, "control copy: marked in the subject, no unsubscribe header");
    ok(!copy.textContent.includes("/rapport-avmeld/") && !copy.htmlContent.includes("/rapport-avmeld/"), "control copy: the owner's unsubscribe link is taken out");
    const valgLinks = (t: string): string[] => Array.from(new Set(t.match(/https?:\/\/[^\s"<>]*\/valg[^\s"<>]*/g) ?? [])).sort();
    ok(valgLinks(mailA.textContent).length === 1 && !valgLinks(mailA.textContent)[0].includes("#"), `the owner's mail links to the top of «Mine valg» (got ${JSON.stringify(valgLinks(mailA.textContent))})`);
    ok(JSON.stringify(valgLinks(copy.textContent)) === JSON.stringify(valgLinks(mailA.textContent)) && JSON.stringify(valgLinks(copy.htmlContent)) === JSON.stringify(valgLinks(mailA.htmlContent)),
      `control copy: the same «Mine valg» link as the owner's mail, in text and HTML (got ${JSON.stringify(valgLinks(copy.textContent))})`);
    ok(ownerReportLines(buildOwnerMonthlyReport(db as any, "j-a", q1, { nowMs: NOW })!.numbers).every((l) => copy.textContent.includes(`- ${l.text}\n`)) && copy.textContent.includes(OWNER_REPORT_SOURCES_TEXT), "control copy: the same lines as the owner's mail");
    ok(copy.textContent.startsWith("Kontrollkopi av rapporten til Bakken Gård."), "control copy: says what it is on the first line");
    const ledgerA = db.prepare("SELECT status, message_id, sent_at FROM owner_report_sends WHERE agent_id = 'j-a' AND month = ?").get(MONTH) as any;
    ok(ledgerA?.status === "sent" && ledgerA.message_id === "<msg-1@rettfrabonden.com>" && !!ledgerA.sent_at, "ledger: the send is recorded with the transport's id");
    const cols = (db.prepare("PRAGMA table_info(owner_report_sends)").all() as Array<{ name: string }>).map((c) => c.name).join(",");
    ok(!/mail|recipient|address/.test(cols), "ledger: holds no address column");
    ok(OWNER_REPORT_REPLY_TO === "kontakt@rettfrabonden.com", "reply-to: the contact address");

    // ── The tick: everyone else once, never twice ────────────────────────
    const tick = await tickOwnerMonthlyReport({ db: db as any, now, env: ON, send, mxResolver, controlRecipients: ["kontroll@example.test"] });
    ok(!!tick && tick.month === MONTH && tick.sent === 4 && tick.already === 1 && tick.held === 1 && tick.control_copies === 0, `tick: the four others are sent, Bakken is «already», no second control copy (sent ${tick?.sent}, already ${tick?.already})`);
    ok(sentMails.length === 6 && !sentMails.slice(2).some((m) => m.to === "eier@bakken.example"), "tick: Bakken Gård does not get the quarter twice");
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
    // A send the transport refuses (success: false) is recorded as failed, and is not tried again by the tick (M16b, M16c).
    {
      agent("j-refused", "Avvist Gård");
      claim.run("cl-refused", "j-refused", "eier@avvist.example", "verified", "2026-02-01T00:00:00Z", "2026-02-01T00:00:00Z");
      active("j-refused");
      const refusedRun = await runOwnerMonthlyReport({
        trigger: "admin", apply: true, month: MONTH, db: db as any, now, mxResolver, env: ON, agentIds: ["j-refused"],
        send: async () => ({ success: false, error: "refused" }),
      });
      const led = db.prepare("SELECT status, error, sent_at FROM owner_report_sends WHERE agent_id = 'j-refused'").get() as any;
      ok(refusedRun.sent === 0 && refusedRun.failed === 1 && led?.status === "failed" && led.error === "send_refused" && !led.sent_at, `a refused send is recorded as failed, not as sent (got ${JSON.stringify(led)})`);
      const again = await runOwnerMonthlyReport({ trigger: "admin", apply: true, month: MONTH, db: db as any, now, mxResolver, env: ON, agentIds: ["j-refused"], send });
      ok(again.sent === 0 && again.already === 1, "a refused send stays in the ledger: no second try on an unclear failure");
      db.prepare("DELETE FROM owner_report_sends WHERE agent_id = 'j-refused'").run();
      db.prepare("DELETE FROM agent_claims WHERE agent_id = 'j-refused'").run();
      db.prepare("DELETE FROM confirmed_assistant_opens_daily WHERE profile_id = 'j-refused'").run();
      db.prepare("DELETE FROM agents WHERE id = 'j-refused'").run();
    }
    // N1: an e-mail service without a transport only logs the mail. That is not a send.
    {
      agent("j-dry", "Tørr Gård");
      claim.run("cl-dry", "j-dry", "eier@torr.example", "verified", "2026-02-01T00:00:00Z", "2026-02-01T00:00:00Z");
      active("j-dry");
      const dry1 = await runOwnerMonthlyReport({
        trigger: "admin", apply: true, month: MONTH, db: db as any, now, mxResolver, env: ON, agentIds: ["j-dry"],
        send: async () => ({ success: true, messageId: "DRY_RUN" }),
      });
      ok(dry1.sent === 0 && dry1.failed === 1 && dry1.rows[0]?.reason === "no_transport", `N1: a dry transport is not counted as sent (got sent=${dry1.sent} failed=${dry1.failed} ${dry1.rows[0]?.reason})`);
      ok(!db.prepare("SELECT 1 FROM owner_report_sends WHERE agent_id = 'j-dry'").get(), "N1: the month is not used up: no ledger row is left");
      db.prepare("DELETE FROM agent_claims WHERE agent_id = 'j-dry'").run();
      db.prepare("DELETE FROM agents WHERE id = 'j-dry'").run();
    }
    const afterFail = await tickOwnerMonthlyReport({ db: db as any, now, env: ON, send, mxResolver });
    ok(afterFail?.sent === 0 && sentMails.length === 6, "a failed send is not sent again by the tick (no double send on an unclear failure)");

    // Microsoft hold off in the lane → the held recipient is a candidate.
    db.prepare("INSERT INTO rfb_marketing_lane_state (id, paused, microsoft_hold) VALUES (1, 0, 0) ON CONFLICT(id) DO UPDATE SET microsoft_hold = 0").run();
    const noHold = await runOwnerMonthlyReport({ trigger: "admin", apply: false, month: MONTH, db: db as any, now, mxResolver, env: ON, agentIds: ["j-ms"] });
    ok(noHold.microsoft_hold === false && noHold.rows[0]?.outcome === "would_send", "Microsoft hold lifted in the lane → the recipient would get the report");
    db.prepare("UPDATE rfb_marketing_lane_state SET microsoft_hold = 1").run();

    // ── Routes ───────────────────────────────────────────────────────────
    __setOwnerMonthlyReportAdminForTesting(db as any, send, () => NOW);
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
    const prevBase = "/admin/agents/j-a/owner-report-preview?month=2027-03";
    const pOff = await call("GET", `${prevBase}&format=text`);
    ok(pOff.status === 200 && !pOff.text.includes(OWNER_REPORT_SEARCHES_HEADING), "preview: flag off, no parameter → without the additions");
    const pOn = await call("GET", `${prevBase}&format=text&tillegg=1`);
    ok(pOn.status === 200 && pOn.text.includes(OWNER_REPORT_SEARCHES_HEADING) && pOn.text.includes(OWNER_REPORT_SUGGESTION_HEADING) && pOn.text.includes(OWNER_REPORT_PROMISE), "AK1: preview with tillegg=1 shows both sections and the promise");
    const pFull = await call("GET", "/admin/agents/j-full/owner-report-preview?month=2027-03&format=text&tillegg=1");
    ok(pFull.status === 200 && !pFull.text.includes(OWNER_REPORT_SEARCHES_HEADING) && !pFull.text.includes(OWNER_REPORT_SUGGESTION_HEADING), "AK1: preview leaves both sections out for a profile with neither");
    const pJson = await call("GET", `${prevBase}&tillegg=1`);
    ok(pJson.body?.additions?.searches?.length === 3 && pJson.body.additions.suggestion === "opening_hours", "preview: the JSON answer names the additions");
    ok(typeof pJson.body?.links?.mine_valg === "string" && JSON.stringify(valgLinks(pOn.text)) === JSON.stringify([pJson.body.links.mine_valg]),
      `preview: «links.mine_valg» is the link the shown e-mail carries (got ${pJson.body?.links?.mine_valg} / ${JSON.stringify(valgLinks(pOn.text))})`);
    ok((await call("GET", `${prevBase}&tillegg=ja`)).status === 400, "preview: invalid tillegg → 400");
    setEnv(OWNER_MONTHLY_REPORT_SEND_FLAG, "1");
    ok((await call("GET", `${prevBase}&format=text`)).text.includes(OWNER_REPORT_SEARCHES_HEADING), "preview: flag on → the send edition by default");
    ok(!(await call("GET", `${prevBase}&format=text&tillegg=0`)).text.includes(OWNER_REPORT_SEARCHES_HEADING), "preview: tillegg=0 leaves the additions out");
    setEnv(OWNER_MONTHLY_REPORT_SEND_FLAG, undefined);

    // The job's admin routes. (The dry-run route does the real MX lookup for
    // a recipient it has to ask about; narrowed to one already-sent producer
    // here, it asks nothing.)
    const dryBase = "/admin/owner-monthly-report/dry-run?month=2027-03&agent=j-a";
    ok((await call("GET", dryBase, null)).status === 403 && (await call("GET", dryBase, "wrong")).status === 403, "dry-run route: admin key required");
    ok((await call("GET", "/admin/owner-monthly-report/dry-run?month=2026-13")).status === 400, "dry-run route: invalid month → 400");
    ok((await call("GET", `${dryBase}&format=csv`)).status === 400, "dry-run route: invalid format → 400");
    const c1 = changes();
    const dr = await call("GET", dryBase);
    ok(dr.status === 200 && dr.body.apply === false && dr.body.enabled === false && dr.body.rows.length === 1 && dr.body.rows[0].outcome === "already", "dry-run route: works with the flag off; a sent producer reads «already»");
    const drMd = await call("GET", `${dryBase}&format=md`);
    ok(drMd.status === 200 && drMd.text.startsWith("# Kvartalsrapport til eiere: tørrkjøring for 2027-03"), "dry-run route: format=md gives the readable report");
    ok(changes() === c1, "dry-run route: writes nothing");
    ok((await call("POST", "/admin/owner-monthly-report/run", null, { apply: true })).status === 403, "run route: admin key required");
    ok((await call("POST", "/admin/owner-monthly-report/run", KEY, {})).status === 400, "run route: without apply → 400 (points to the dry run)");
    const off = await call("POST", "/admin/owner-monthly-report/run", KEY, { apply: true, month: MONTH, agent_ids: ["j-a"] });
    ok(off.status === 409 && off.body.error === "send_flag_off" && sentMails.length === 6, "run route: flag off → 409, nothing sent");
    setEnv(OWNER_MONTHLY_REPORT_SEND_FLAG, "1");
    ok((await call("POST", "/admin/owner-monthly-report/run", KEY, { apply: true, agent_ids: "j-a" })).status === 400, "run route: agent_ids must be a list");
    const thisMonth = osloMonthOf(NOW);
    const current = await call("POST", "/admin/owner-monthly-report/run", KEY, { apply: true, month: thisMonth, agent_ids: ["j-a"] });
    ok(current.status === 400 && current.body.error === "month_not_finished" && sentMails.length === 6 && !db.prepare("SELECT 1 FROM owner_report_sends WHERE month = ?").get(thisMonth),
      `N3: a send for the month that is not finished is refused, nothing sent or reserved (got ${current.status} ${current.body?.error})`);
    const early = await call("POST", "/admin/owner-monthly-report/run", KEY, { apply: true, month: "2026-12", agent_ids: ["j-a"] });
    ok(early.status === 400 && early.body.error === "before_first_report" && sentMails.length === 6, `run route: a month before the first report → 400 (got ${early.status} ${early.body?.error})`);
    ok((await call("GET", "/admin/owner-monthly-report/dry-run?month=2026-12&agent=j-a")).status === 200, "dry-run route: an earlier month is accepted");
    const noMonth = await call("GET", "/admin/owner-monthly-report/dry-run?agent=j-a");
    ok(noMonth.body.month === MONTH, "dry-run route: default month = the last of the latest finished quarter");
    const onRun = await call("POST", "/admin/owner-monthly-report/run", KEY, { apply: true, month: MONTH, agent_ids: ["j-a"] });
    ok(onRun.status === 200 && onRun.body.sent === 0 && onRun.body.already === 1 && sentMails.length === 6, "run route: flag on, already sent → nothing sent twice");
    setEnv(OWNER_MONTHLY_REPORT_SEND_FLAG, undefined);

    // ── AK4: the link in the sent report unsubscribes with one request ───
    const unsubPath = new URL(mailA.unsubscribeUrl!).pathname;
    const before = buildOwnerMonthlyReport(db as any, "j-a", q1, { nowMs: NOW })!;
    ok(before.notifyReport === "monthly", "AK4: before the click the choice is «månedlig»");
    const getOff = await call("GET", unsubPath, null);
    ok(getOff.status === 200 && getOff.text.includes("«Mine valg»") && !getOff.text.includes(REPORT_AGAIN_BY_CONTACT), "unsubscribe page, flag off: the «Mine valg» line as before");
    setEnv(OWNER_MONTHLY_REPORT_SEND_FLAG, "1");
    const getOn = await call("GET", unsubPath, null);
    ok(getOn.status === 200 && getOn.text.includes(REPORT_AGAIN_BY_CONTACT) && !getOn.text.includes("kan du endre det i"), "unsubscribe page, flag on and the choice not open in «Mine valg»: does not promise a switch that is not there");
    ok(buildOwnerMonthlyReport(db as any, "j-a", q1, { nowMs: NOW })!.notifyReport === "monthly", "unsubscribe page: a GET writes nothing (a mail scanner following the link does not unsubscribe)");
    setEnv(OWNER_MONTHLY_REPORT_SEND_FLAG, undefined);
    const post = await call("POST", unsubPath, null, undefined);
    ok(post.status === 200, `AK4: the one-click request answers 200 (got ${post.status})`);
    const after = buildOwnerMonthlyReport(db as any, "j-a", q1, { nowMs: NOW })!;
    ok(after.notifyReport === "off" && after.wouldSendReason === "notify_report_off", "AK4: notify.report is «aldri» after one request");
    const decA = await runOwnerMonthlyReport({ trigger: "admin", apply: false, month: MONTH, db: db as any, now, mxResolver, env: ON, agentIds: ["j-a"] });
    ok(decA.rows[0]?.reason === "notify_report_off", "AK4: the unsubscribed owner is left out of the next run");

    // ── AK5: what the month's send-out led to ────────────────────────────
    const sentAt = (db.prepare("SELECT sent_at FROM owner_report_sends WHERE agent_id = 'j-a'").get() as any).sent_at as string;
    const ledgerId = (db.prepare("SELECT message_id FROM owner_report_sends WHERE agent_id = 'j-a'").get() as any).message_id as string;
    ok(/^<msg-\d+@rettfrabonden\.com>$/.test(ledgerId), "B3 fixture: the ledger keeps our own Message-ID");
    const at = (ms: number) => new Date(Date.parse(sentAt) + ms).toISOString();
    const delivered = (svix: string, to: string, when: string) => processResendWebhookEvent(svix, {
      type: "email.delivered", created_at: when,
      data: {
        email_id: "4ef9a417-02e9-4d39-ad75-9611e0fcc33c", message_id: "<0102019a5c1d2e3f-aaaa-bbbb@eu-west-1.amazonses.com>",
        from: "Rett fra Bonden <kontakt@rettfrabonden.com>", to: [to], subject: "Slik blir Bakken Gård funnet – Rett fra Bonden", created_at: when,
      },
    });
    ok(ownerReportMonthStatus(db as any, MONTH).delivered === 0, "B3: no delivery event yet → delivered 0");
    // A delivery to another address, and one to an owner's address after the window: neither counts.
    delivered("sv-other", "noen@andre.example", at(60_000));
    delivered("sv-late", "eier@fullfort.example", at((OWNER_REPORT_DELIVERY_WINDOW_HOURS + 1) * 3600_000));
    ok(ownerReportMonthStatus(db as any, MONTH).delivered === 0, "B3: a delivery to another address or after the window is not counted");
    // The provider's event for j-a's report: its own e-mail id, no id of ours, the owner's address in another case.
    delivered("sv-a", "Eier@Bakken.example", at(60_000));
    delivered("sv-a2", "eier@bakken.example", at(120_000)); // a second event for the same owner counts once
    const dRow = db.prepare("SELECT resend_email_id FROM email_delivery_events WHERE svix_id = 'sv-a'").get() as { resend_email_id: string } | undefined;
    ok(!!dRow && dRow.resend_email_id !== ledgerId.replace(/[<>]/g, ""), "B3 fixture: the webhook stored the provider's id, which is not the ledger's");
    const plusDays = (d: number) => new Date(Date.parse(sentAt) + d * 86400000).toISOString().slice(0, 19).replace("T", " ");
    const link = db.prepare("INSERT INTO magic_links (id, email, token, agent_id, used, created_at, expires_at) VALUES (?, 'x', ?, ?, 1, ?, '2099-01-01')");
    link.run("mlsess_1", "t1", "j-a", plusDays(2));
    link.run("mlsess_2", "t2", "j-a", plusDays(3)); // the same owner twice counts once
    link.run("mlsess_3", "t3", "j-full", plusDays(9)); // after seven days
    link.run("ml_4", "t4", "j-softbounce", plusDays(1)); // a login link that was only requested, not a session
    const st = ownerReportMonthStatus(db as any, MONTH);
    ok(st.sent === 4 && st.failed === 1 && st.reserved === 0, `AK5: sent 4, failed 1 (got ${st.sent}/${st.failed})`);
    ok(st.delivered === 1 && st.unsubscribed === 1 && st.logged_in_within_7_days === 1, `AK5: delivered 1, unsubscribed 1, logged in within 7 days 1 (got ${st.delivered}/${st.unsubscribed}/${st.logged_in_within_7_days})`);
    ok(st.delivered_note.includes(`${OWNER_REPORT_DELIVERY_WINDOW_HOURS} timer`) && st.logged_in_note.length > 0, "AK5: the answer says how «levert» and «innlogget» are counted");
    ok(st.opened === null && st.opened_note.length > 0, "AK5: opens are not measured, and the answer says so");
    const stRoute = await call("GET", "/admin/owner-monthly-report/status?month=2027-03");
    ok(stRoute.status === 200 && stRoute.body.sent === 4 && stRoute.body.send_enabled === false, "status route: the same numbers");
    ok(ownerReportMonthStatus(db as any, "2026-12").sent === 0, "status: a month with no send-out reads zeros");

    // ── The texts that follow the flag ───────────────────────────────────
    const todayOf = () => {
      const e = ownerFeatureRegistryFor("rfb").find((x) => x.key === "notify.report")!;
      const t = (e as any).today?.({} as any);
      return typeof t === "string" ? t : JSON.stringify(t);
    };
    ok(todayOf().includes("Vi sender ingen rapport på e-post."), "«I dag»: flag off → the approved text, unchanged");
    setEnv(OWNER_MONTHLY_REPORT_SEND_FLAG, "1");
    db.prepare("INSERT INTO rfb_marketing_lane_state (id, paused, microsoft_hold) VALUES (1, 0, 1) ON CONFLICT(id) DO UPDATE SET microsoft_hold = 1").run();
    ok(reportMicrosoftHoldOn() === true, "B2: the texts read the same hold as the job (on)");
    ok(todayOf().includes(REPORT_TODAY_ON.no) && todayOf().includes(REPORT_MICROSOFT_NOTE.no) && !todayOf().includes("Vi sender ingen rapport"),
      "«I dag»: flag on, hold on → the report is sent, the frequency choice is not built, Microsoft addresses do not get it yet");
    ok(!/Du får en rapport/.test(todayOf()), "B2: the general text does not tell every owner «du får»");
    ok(reportAnswerOn("no").endsWith(REPORT_MICROSOFT_NOTE.no) && reportAnswerOn("en").endsWith(REPORT_MICROSOFT_NOTE.en), "B2: the answer on «For produsenter» carries the reservation while the hold is on");
    db.prepare("UPDATE rfb_marketing_lane_state SET microsoft_hold = 0").run();
    ok(reportMicrosoftHoldOn() === false && !todayOf().includes("Microsoft") && !reportAnswerOn("no").includes("Microsoft") && reportAnswerOn("no") === REPORT_ANSWER_ON.no,
      "B2: hold lifted → no reservation in either text");
    ok(reportTodayOn(true).no !== reportTodayOn(false).no, "B2: the reservation follows the hold");
    db.prepare("UPDATE rfb_marketing_lane_state SET microsoft_hold = 1").run();

    const faqPages = () => ({
      no: renderForProdusenterPage("no", "https://report.example.test/for-produsenter").content,
      en: renderForProdusenterPage("en", "https://report.example.test/en/for-produsenter").content,
    });
    // «Mine valg» for the owner who unsubscribed above (j-a) and for one who has not (j-full).
    const reportRow = (id: string): string => {
      const html = renderOwnerFeaturesPageBody({
        agent: { id, name: id }, resolved: resolveOwnerFeatures("rfb", id, { db: db as any }), level: null, showIntro: false, notice: null, confirm: null, levelPreview: null,
        log: { rows: [], page: 1, pages: 1, total: 0 }, statsHref: `/selger?agent=${id}#statistikk`, interest: new Set<string>(),
      } as any);
      const i = html.indexOf('data-planned-key="notify.report"');
      return i < 0 ? "" : html.slice(i, html.indexOf("</li>", i));
    };
    ok(reportRow("j-a").includes(`<strong>I dag:</strong> ${REPORT_TODAY_UNSUBSCRIBED.no}`) && !reportRow("j-a").includes("Vi sender rapporten"),
      "B2: «Mine valg» tells the unsubscribed owner that they do not get the report, and how to get it again");
    ok(reportRow("j-full").includes(REPORT_TODAY_ON.no) && !reportRow("j-full").includes("meldt deg av rapporten"), "B2: an owner who has not unsubscribed reads the general text");
    // The page itself («For produsenter», Norwegian and English) gives the flag-on answer.
    const faqOn = faqPages();
    ok(faqOn.no.includes(reportAnswerOn("no")) && faqOn.en.includes(reportAnswerOn("en")), "P3-5: «For produsenter» answers with the flag-on text in both languages");
    setEnv(OWNER_MONTHLY_REPORT_SEND_FLAG, undefined);
    ok(reportRow("j-a").includes("Vi sender ingen rapport på e-post.") && !reportRow("j-a").includes("meldt deg av rapporten"), "B2: flag off → «Mine valg» is as before for every owner");
    const faqOff = faqPages();
    ok(faqOff.no.includes("Ikke ennå. En rapport på e-post er planlagt.") && faqOff.en.includes("Not yet. A report by e-mail is planned.") && !faqOff.no.includes("Én gang i kvartalet får du"),
      "P3-5: flag off → the answer on «For produsenter» is as before");
    ok(REPORT_ANSWER_ON.no.startsWith("Ja, hvis du har tatt over profilen og ikke har meldt deg av.") && REPORT_ANSWER_ON.en.startsWith("Yes, if you have taken over the profile and have not unsubscribed."), "FAQ: the flag-on answer exists in both languages");
    for (const [lang, words] of [["no", ["kvartal", "Google-søk", "Googles AI-svar", "ChatGPT eller Claude", "for lite å vise"]], ["en", ["quarter", "Google Search", "AI answers from Google", "ChatGPT or Claude", "too little to show"]]] as const) {
      for (const t of [REPORT_ANSWER_ON[lang], REPORT_TODAY_ON[lang]]) {
        ok(words.every((w) => t.includes(w)) && !/måned|month|besøk|visits|trykk|taps|treffene/i.test(t), `F2: the text describes the quarterly report with its own numbers («${t.slice(0, 40)}…»)`);
      }
    }
    for (const t of [REPORT_ANSWER_ON.no, REPORT_ANSWER_ON.en, REPORT_TODAY_ON.no, REPORT_TODAY_ON.en, REPORT_TODAY_UNSUBSCRIBED.no, REPORT_TODAY_UNSUBSCRIBED.en, REPORT_MICROSOFT_NOTE.no, REPORT_MICROSOFT_NOTE.en,
      ...OWNER_REPORT_SUGGESTIONS.map((x) => x.text), OWNER_REPORT_PROMISE, REPORT_AGAIN_BY_CONTACT]) {
      ok(!/\b(MCP|A2A|protokoll|protocol|agent-kort)\b/i.test(t) && !/[—–]/.test(t), `text rule: no forbidden word and no dash in «${t.slice(0, 40)}…»`);
    }

    // ══ Second review of lokal#1827 ══════════════════════════════════════
    setEnv(OWNER_MONTHLY_REPORT_SEND_FLAG, undefined);
    const mailsBefore = sentMails.length;

    // A send takes a finished month only, in the service too (not just in the route).
    {
      let thrown = "";
      try {
        await runOwnerMonthlyReport({ trigger: "admin", apply: true, month: "2027-04", db: db as any, now, mxResolver, env: ON, send, agentIds: ["j-full"] });
      } catch (err) { thrown = err instanceof Error ? err.message : String(err); }
      ok(thrown === OWNER_REPORT_MONTH_NOT_FINISHED && sentMails.length === mailsBefore && !db.prepare("SELECT 1 FROM owner_report_sends WHERE month = '2027-04'").get(),
        `service: a send for the current month is refused, nothing sent or reserved (got «${thrown}»)`);
      const dryCurrent = await runOwnerMonthlyReport({ trigger: "admin", apply: false, month: "2027-04", db: db as any, now, mxResolver, env: ON, agentIds: ["j-full"] });
      ok(dryCurrent.month === "2027-04" && dryCurrent.rows.length === 1, "service: the dry run still takes the current month");
    }

    // The reservation: one row per owner and month, and the second one is refused.
    {
      const mem = new Database(":memory:");
      try {
        ensureOwnerReportSendsSchema(mem as any);
        const r1 = reserveOwnerReportSend(mem as any, "x", "2027-03", now);
        const r2 = reserveOwnerReportSend(mem as any, "x", "2027-03", now);
        const rows = (mem.prepare("SELECT COUNT(*) AS n FROM owner_report_sends").get() as any).n as number;
        ok(r1 === true && r2 === false && rows === 1, `ledger: the second reservation for the same owner and month is refused (got ${r1}/${r2}, ${rows} rows)`);
        ok(reserveOwnerReportSend(mem as any, "x", "2026-12", now) === true && reserveOwnerReportSend(mem as any, "y", "2027-03", now) === true, "ledger: another month and another owner are their own reservations");
      } finally { mem.close(); }
      ok(reserveOwnerReportSend(db as any, "j-full", MONTH, now) === false, "ledger: the app's own table refuses a second reservation too");
      // Another run reserves the owner between this run's look in the ledger and its own reservation.
      agent("j-race", "Kappløp Gård");
      claim.run("cl-race", "j-race", "eier@kapplop.example", "verified", "2026-02-01T00:00:00Z", "2026-02-01T00:00:00Z");
      active("j-race");
      let raced = 0;
      const racing = { resolveMx: async (_h: string) => { raced++; reserveOwnerReportSend(db as any, "j-race", MONTH, now); return [{ exchange: "mx.example.test", priority: 10 }]; } };
      const race = await runOwnerMonthlyReport({ trigger: "admin", apply: true, month: MONTH, db: db as any, now, mxResolver: racing, env: ON, send, agentIds: ["j-race"] });
      ok(raced > 0 && race.sent === 0 && race.already === 1 && race.rows[0]?.reason === "ledger:reserved" && sentMails.length === mailsBefore,
        `job: an owner another run reserved in the meantime is not sent to (raced ${raced}, got ${JSON.stringify(race.rows[0])})`);
      db.prepare("DELETE FROM owner_report_sends WHERE agent_id = 'j-race'").run();
    }

    // A Microsoft hold that cannot be read counts as on, in the job and in the texts.
    {
      const broken = { prepare() { throw new Error("no such table"); } };
      ok(ownerReportMicrosoftHoldOn(broken as any) === true, "job: a lane state that cannot be read counts as held");
      initMod.__setDbForTesting(broken as any);
      let textHold = false;
      let todayText = "";
      try { textHold = reportMicrosoftHoldOn(); todayText = reportTodayOn().no; } finally { initMod.__setDbForTesting(db as any); }
      ok(textHold === true && todayText.endsWith(REPORT_MICROSOFT_NOTE.no), "texts: a lane state that cannot be read counts as held (the reservation is shown)");
    }

    // An inactive profile gets no report.
    {
      agent("j-inactive", "Hvilende Gård");
      claim.run("cl-inactive", "j-inactive", "eier@hvilende.example", "verified", "2026-02-01T00:00:00Z", "2026-02-01T00:00:00Z");
      active("j-inactive");
      db.prepare("UPDATE agents SET is_active = 0 WHERE id = 'j-inactive'").run();
      const built = buildOwnerMonthlyReport(db as any, "j-inactive", q1, { nowMs: NOW, extras: true });
      ok(!!built && built.wouldSend === false && built.wouldSendReason === "inactive", `template: an inactive profile would not get the report (got ${built?.wouldSendReason})`);
      const run = await runOwnerMonthlyReport({ trigger: "admin", apply: true, month: MONTH, db: db as any, now, mxResolver, env: ON, send, agentIds: ["j-inactive"] });
      ok(run.sent === 0 && sentMails.length === mailsBefore && !db.prepare("SELECT 1 FROM owner_report_sends WHERE agent_id = 'j-inactive'").get(), "job: an inactive profile is not sent to and not reserved");
    }

    // The period's first and last day are in it; the days on either side are not.
    {
      agent("j-last", "Sistedag Gård");
      claim.run("cl-last", "j-last", "eier@sistedag.example", "verified", "2026-02-01T00:00:00Z", "2026-02-01T00:00:00Z");
      active("j-last");
      conv.run("cvl1", "j-last", "sistedag honning", "2027-03-31 12:00:00");
      conv.run("cvl4", "j-last", "førstedag bær", "2027-01-01 12:00:00");
      conv.run("cvl2", "j-last", "nestemnd ost", "2027-04-01 12:00:00");
      conv.run("cvl3", "j-last", "forrigemnd egg", "2026-12-31 12:00:00");
      const built = buildOwnerMonthlyReport(db as any, "j-last", q1, { nowMs: NOW, extras: true });
      ok(JSON.stringify(built?.extras?.searches) === JSON.stringify(["førstedag bær", "sistedag honning"]), `searches: the first and the last day of the three months count, the days on either side do not (got ${JSON.stringify(built?.extras?.searches)})`);
    }

    // The limit of one run.
    {
      const lim = await runOwnerMonthlyReport({ trigger: "admin", apply: false, month: MONTH, db: db as any, now, mxResolver, env: ON, limit: 2 });
      const all = await runOwnerMonthlyReport({ trigger: "admin", apply: false, month: MONTH, db: db as any, now, mxResolver, env: ON });
      ok(lim.truncated === true && lim.rows.length === 2 && ownerReportRunMarkdown(lim).includes("Lista er kuttet ved grensen"), `limit: a run stops at its limit and says so (got ${lim.rows.length} rows, truncated ${lim.truncated})`);
      ok(all.truncated === false && all.rows.length > 2 && !ownerReportRunMarkdown(all).includes("Lista er kuttet"), "limit: a run under its limit is not marked as cut");
    }

    // The real send path: the report's own reply address, the unsubscribe
    // headers, and no recipient address in the log.
    {
      const mod = await import("./email-service");
      const es = mod.emailService as any;
      const own = Object.prototype.hasOwnProperty.call(es, "sendEmail");
      const orig = es.sendEmail;
      const seen: any[] = [];
      es.sendEmail = async (o: any) => { seen.push(o); return { success: true, messageId: `<real-${seen.length}@rettfrabonden.com>` }; };
      const logged: string[] = [];
      const cons = { log: console.log, error: console.error, warn: console.warn, info: console.info };
      const capture = (...a: unknown[]) => { logged.push(a.map((x) => (typeof x === "string" ? x : JSON.stringify(x))).join(" ")); };
      agent("j-real", "Ekte Gård");
      claim.run("cl-real", "j-real", "eier@ekte.example", "verified", "2026-02-01T00:00:00Z", "2026-02-01T00:00:00Z");
      active("j-real");
      let realRun: Awaited<ReturnType<typeof runOwnerMonthlyReport>> | null = null;
      try {
        await ownerReportDefaultSender({ to: "a@b.example", subject: "S", textContent: "T", htmlContent: "<p>T</p>", unsubscribeUrl: "https://report.example.test/rapport-avmeld/tok" });
        await ownerReportDefaultSender({ to: "a@b.example", subject: "S", textContent: "T", htmlContent: "<p>T</p>", unsubscribeUrl: null });
        console.log = capture; console.error = capture; console.warn = capture; console.info = capture;
        // No `send` given: the job uses the real path.
        realRun = await runOwnerMonthlyReport({ trigger: "admin", apply: true, month: MONTH, db: db as any, now, mxResolver, env: ON, agentIds: ["j-real"] });
      } finally {
        console.log = cons.log; console.error = cons.error; console.warn = cons.warn; console.info = cons.info;
        if (own) es.sendEmail = orig; else delete es.sendEmail;
      }
      ok(seen[0]?.replyTo === OWNER_REPORT_REPLY_TO && seen[0].redactRecipientInLogs === true && seen[0].omitAgentHeader === true,
        "real send path: the report's reply address, the recipient hidden in the log, no agent header");
      ok(seen[0]?.listUnsubscribe === "<https://report.example.test/rapport-avmeld/tok>" && seen[0].listUnsubscribePost === "List-Unsubscribe=One-Click",
        "real send path: the unsubscribe link goes out as List-Unsubscribe with one-click");
      ok(!!seen[1] && !("listUnsubscribe" in seen[1]) && !("listUnsubscribePost" in seen[1]) && seen[1].redactRecipientInLogs === true, "real send path: a mail without an unsubscribe link carries no unsubscribe header");
      const realMail = seen[2];
      ok(!!realRun && realRun.sent === 1 && seen.length === 3 && realMail.to === "eier@ekte.example" && realMail.replyTo === OWNER_REPORT_REPLY_TO && realMail.redactRecipientInLogs === true,
        `job without a sender of its own: the real path is used (sent ${realRun?.sent}, calls ${seen.length})`);
      ok(typeof realMail?.listUnsubscribe === "string" && /^<https:\/\/report\.example\.test\/rapport-avmeld\/[^>]+>$/.test(realMail.listUnsubscribe) && realMail.textContent.includes(realMail.listUnsubscribe.slice(1, -1)),
        "job without a sender of its own: the header carries the unsubscribe link that stands in the mail");
      ok(logged.length > 0 && !logged.some((l) => /eier@ekte\.example/i.test(l)), `job: the run's log lines name no recipient address (${logged.length} lines read)`);
    }

    // A dry transport at the very first send gives no control copy either.
    {
      db.exec("CREATE TEMP TABLE ors_bak AS SELECT * FROM owner_report_sends; DELETE FROM owner_report_sends;");
      agent("j-dry2", "Tørr To Gård");
      claim.run("cl-dry2", "j-dry2", "eier@torrto.example", "verified", "2026-02-01T00:00:00Z", "2026-02-01T00:00:00Z");
      active("j-dry2");
      const calls: OwnerReportMail[] = [];
      const dry2 = await runOwnerMonthlyReport({
        trigger: "admin", apply: true, month: MONTH, db: db as any, now, mxResolver, env: ON, agentIds: ["j-dry2"], controlRecipients: ["kontroll@example.test"],
        send: async (m) => { calls.push(m); return { success: true, messageId: "DRY_RUN" }; },
      });
      const left = (db.prepare("SELECT COUNT(*) AS n FROM owner_report_sends").get() as any).n as number;
      ok(dry2.sent === 0 && dry2.failed === 1 && dry2.control_copies === 0 && calls.length === 1 && left === 0,
        `first send on a dry transport: no control copy, nothing counted as sent (calls ${calls.length}, copies ${dry2.control_copies}, ledger rows ${left})`);
      db.exec("DELETE FROM owner_report_sends; INSERT INTO owner_report_sends SELECT * FROM ors_bak; DROP TABLE ors_bak;");
    }

    // «Levert»: the lower edge, the address's case, and a bounce in the window.
    {
      const sentOf = (id: string): string => ((db.prepare("SELECT sent_at FROM owner_report_sends WHERE agent_id = ? AND month = ? AND status = 'sent'").get(id, MONTH) as any) ?? {}).sent_at as string;
      const fullAt = sentOf("j-full");
      const softAt = sentOf("j-softbounce");
      ok(!!fullAt && !!softAt, "fixture: j-full and j-softbounce have a sent report");
      const rel = (base: string, ms: number) => new Date(Date.parse(base) + ms).toISOString();
      const ev = db.prepare("INSERT INTO email_delivery_events (svix_id, email, delivered_at) VALUES (?, ?, ?)");
      const base = ownerReportMonthStatus(db as any, MONTH).delivered;
      ev.run("sv-early", "eier@fullfort.example", rel(fullAt, -10 * 60_000));
      ok(ownerReportMonthStatus(db as any, MONTH).delivered === base, "delivered: a delivery ten minutes before the send is not the report");
      ev.run("sv-edge", "eier@fullfort.example", rel(fullAt, -(OWNER_REPORT_DELIVERY_SLACK_MINUTES * 60_000 - 20_000)));
      ok(ownerReportMonthStatus(db as any, MONTH).delivered === base + 1, "delivered: a delivery stamped just before the send time is counted (the send time is written when the call returns)");
      db.prepare("DELETE FROM email_delivery_events WHERE svix_id = 'sv-edge'").run();
      ev.run("sv-case", "EIER@FULLFORT.EXAMPLE", rel(fullAt, 60_000));
      ok(ownerReportMonthStatus(db as any, MONTH).delivered === base + 1, "delivered: the stored address is compared without regard to case");
      // The report itself bounced; another mail to the same address got through.
      db.prepare("INSERT INTO email_bounces (email, bounced_at, bounce_type) VALUES ('Eier@Fullfort.example', ?, 'hard')").run(rel(fullAt, 2 * 3600_000));
      const afterBounce = ownerReportMonthStatus(db as any, MONTH);
      ok(afterBounce.delivered === base && afterBounce.delivered_note.includes("retur"), "delivered: an address with a bounce in the window is not counted, and the note says so");
      // A bounce long before the send (j-softbounce, 1 Oct) does not take a later delivery away.
      ev.run("sv-soft", "eier@mykretur.example", rel(softAt, 60_000));
      ok(ownerReportMonthStatus(db as any, MONTH).delivered === base + 1, "delivered: a bounce from before the send does not stop a delivery from counting");
    }

    // The owner writes in and asks for the report again (admin route).
    {
      const stored = (id: string) => db.prepare("SELECT value_json, admin_locked FROM owner_feature_settings WHERE vertical = 'rfb' AND subject_id = ? AND key = 'notify.report'").get(id) as { value_json: string; admin_locked: number } | undefined;
      const audits = (id: string) => (db.prepare("SELECT COUNT(*) AS n FROM owner_feature_audit WHERE subject_id = ? AND key = 'notify.report'").get(id) as any).n as number;
      const path = "/admin/owner-monthly-report/resubscribe";
      ok(stored("j-a")?.value_json === '"off"', "fixture: j-a has unsubscribed");
      ok((await call("POST", path, null, { agent_id: "j-a" })).status === 403 && stored("j-a")?.value_json === '"off"', "resubscribe: admin key required");
      ok((await call("POST", path, KEY, {})).status === 400, "resubscribe: without agent_id → 400");
      ok((await call("POST", path, KEY, { agent_id: "finnes-ikke" })).status === 404, "resubscribe: unknown profile → 404");
      const nFull = audits("j-full");
      const none = await call("POST", path, KEY, { agent_id: "j-full" });
      ok(none.status === 200 && none.body.resubscribed === false && none.body.result === "not_unsubscribed" && audits("j-full") === nFull, "resubscribe: an owner who has not unsubscribed → nothing changes");
      const quarter = await call("POST", path, KEY, { agent_id: "j-quarter" });
      ok(quarter.body.resubscribed === false && stored("j-quarter")?.value_json === '"quarterly"', "resubscribe: a stored choice other than the unsubscribe is left alone");
      db.prepare("UPDATE owner_feature_settings SET admin_locked = 1 WHERE subject_id = 'j-off' AND key = 'notify.report'").run();
      const locked = await call("POST", path, KEY, { agent_id: "j-off" });
      ok(locked.status === 409 && locked.body.error === "admin_locked" && stored("j-off")?.value_json === '"off"', "resubscribe: a row locked by admin is left alone (409)");
      db.prepare("UPDATE owner_feature_settings SET admin_locked = 0 WHERE subject_id = 'j-off' AND key = 'notify.report'").run();
      const nA = audits("j-a");
      const back = await call("POST", path, KEY, { agent_id: "j-a" });
      const lastAudit = db.prepare("SELECT old_json, new_json, actor FROM owner_feature_audit WHERE subject_id = 'j-a' AND key = 'notify.report' ORDER BY id DESC LIMIT 1").get() as { old_json: string; new_json: string; actor: string } | undefined;
      ok(back.status === 200 && back.body.resubscribed === true && !stored("j-a") && audits("j-a") === nA + 1 && lastAudit?.old_json === '"off"' && lastAudit.new_json !== '"off"' && lastAudit.actor === "cs",
        `resubscribe: the unsubscribe is taken back with one row in the owner's log (got ${back.status} ${JSON.stringify(back.body)} ${JSON.stringify(lastAudit)})`);
      const builtA = buildOwnerMonthlyReport(db as any, "j-a", q1, { nowMs: NOW, extras: true });
      ok(!!builtA && builtA.notifyReport !== "off" && builtA.wouldSendReason !== "notify_report_off", "resubscribe: the owner is a recipient again");
      setEnv(OWNER_MONTHLY_REPORT_SEND_FLAG, "1");
      ok(!reportRow("j-a").includes("meldt deg av rapporten") && reportRow("j-a").includes(REPORT_TODAY_ON.no), "resubscribe: «Mine valg» no longer says the owner has unsubscribed");
      setEnv(OWNER_MONTHLY_REPORT_SEND_FLAG, undefined);
      const twice = await call("POST", path, KEY, { agent_id: "j-a" });
      ok(twice.body.resubscribed === false && audits("j-a") === nA + 1, "resubscribe: a second call changes nothing");
    }
  } catch (err) {
    s.failed++;
    s.failures.push(`✗ threw: ${err instanceof Error ? `${err.message}\n${err.stack}` : String(err)}`);
  } finally {
    if (server) await new Promise<void>((resolve) => server!.close(() => resolve()));
    __setOwnerReportPreviewDbForTesting(null);
    __setOwnerMonthlyReportAdminForTesting(null, null);
    __setRapportAvmeldDbForTesting(null);
    initMod.__setDbForTesting(prevGlobalDb as any);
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
