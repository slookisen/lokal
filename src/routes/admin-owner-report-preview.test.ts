/**
 * admin-owner-report-preview.test.ts — quarterly owner report e-mail template +
 * admin-only preview (dev-request 2026-10-22-rfb-mine-valg-eierbrytere, S5-3).
 * Service-level render checks on a fixed clock, then
 * GET /admin/agents/:id/owner-report-preview over a real express app on an
 * ephemeral port, own in-memory DB via the route's seam. Every env var the
 * code reads is set (or cleared) explicitly and restored in finally.
 */

import http from "http";
import express from "express";
import Database from "better-sqlite3";
import * as initMod from "../database/init";
import { makeUnsubscribeToken, verifyUnsubscribeToken } from "../services/avmeld-service";
import { makeOwnerPreviewToken, verifyOwnerPreviewToken } from "./owner-preview";
import {
  buildOwnerMonthlyReport,
  defaultReportMonth,
  makeOwnerReportUnsubToken,
  ownerProfilePath,
  parseReportMonth,
  readOwnerReportSources,
  readProfileViews,
  renderOwnerMonthlyReport,
  verifyOwnerReportUnsubToken,
} from "../services/owner-monthly-report";
import { ensureProfileGoogleTables } from "../services/profile-google-numbers";
import { slugify } from "../utils/slug";
import { ownerFeatureRegistryFor } from "../owner-features/registry";
import ownerReportPreviewRouter, { __setOwnerReportPreviewDbForTesting } from "./admin-owner-report-preview";

export interface TestSummary {
  passed: number;
  failed: number;
  failures: string[];
}

const CHROME_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";
const CLAUDE_USER = "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; Claude-User/1.0; +Claude-User@anthropic.com)";
// Fixed clock: 23 May 2027, 12:00 UTC → default month 2027-03 (the latest finished quarter).
const NOW = Date.parse("2027-05-23T12:00:00Z");
// readProfileViews (the milestone e-mail's number) is read on a clock of its own, near its rows.
const VIEWS_NOW = Date.parse("2026-11-23T12:00:00Z");

export async function runOwnerReportPreviewTests(opts: { log?: boolean } = {}): Promise<TestSummary> {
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
  const KEY = "owner-report-preview-test-key";
  setEnv("ADMIN_KEY", KEY);
  setEnv("ANALYTICS_ADMIN_KEY", undefined);
  setEnv("UNSUBSCRIBE_TOKEN_SECRET", "owner-report-preview-test-secret");
  setEnv("APP_URL", "https://report.example.test");
  setEnv("ANALYTICS_ROLLUP_READ", undefined);

  const db = new Database(":memory:");
  let server: http.Server | null = null;
  try {
    initMod.__initSchemaForTesting(db as any);
    // The registry's own slug lookup reads the app's database; this one reads the test's.
    const agentIdOf = (slug: string) => (db.prepare("SELECT id, name FROM agents ORDER BY id").all() as Array<{ id: string; name: string }>).find((a) => slugify(a.name) === slug)?.id ?? null;
    __setOwnerReportPreviewDbForTesting(db as any, { agentIdOf, now: () => NOW });

    const insertAgent = db.prepare(
      `INSERT INTO agents (id, name, description, provider, contact_email, url, role, api_key, vertical_id, claimed_at, is_active, catalog_hidden)
       VALUES (?, ?, 'test agent', 'test', '', 'https://example.no', 'producer', ?, 'rfb', ?, 1, 0)`,
    );
    insertAgent.run("rp-a", "Bakken Gård", "k1", "2026-01-01T00:00:00Z");
    insertAgent.run("rp-zero", "Stille Gård", "k2", "2026-01-01T00:00:00Z");
    insertAgent.run("rp-xss", `<script>alert(1)</script> "Gård" & Co`, "k3", "2026-01-01T00:00:00Z");
    insertAgent.run("rp-plain", "Ikke Eid", "k4", null);
    insertAgent.run("rp-off", "Av Gård", "k5", "2026-01-01T00:00:00Z");

    // Raw floor of analytics_agent_views = 2026-10-10 → days before it come from agent_view_daily.
    db.prepare("INSERT INTO analytics_agent_views (agent_id, agent_name, created_at) VALUES ('rp-a', 'Bakken Gård', '2026-10-10 08:00:00')").run();
    const daily = db.prepare("INSERT INTO agent_view_daily (day, agent_id, view_source, city, view_count) VALUES (?, ?, ?, '', ?)");
    daily.run("2026-10-05", "rp-a", "direct", 3); // stored, in October
    daily.run("2026-10-06", "rp-a", "legacy_unclassified", 50); // legacy bucket: never counted
    daily.run("2026-10-12", "rp-a", "direct", 100); // on/after the raw floor: never counted (raw covers it)
    daily.run("2026-09-20", "rp-a", "direct", 7); // before classification began: never counted

    const pv = db.prepare(
      `INSERT INTO analytics_page_views (path, source, user_agent_hash, session_id, is_owner, status_code, vertical_id, created_at)
       VALUES (?, 'direct', 'h', ?, ?, 200, 'rfb', ?)`,
    );
    const pathA = "/produsent/bakken-gard";
    pv.run(pathA, `s1:${CHROME_UA}`, 0, "2026-10-15 10:00:00");
    pv.run(pathA, `s1:${CHROME_UA}`, 0, "2026-10-15 10:01:00");
    pv.run(pathA, `s2:${CHROME_UA}`, 0, "2026-10-20 10:00:00");
    pv.run(pathA, `s3:${CHROME_UA}`, 0, "2026-10-31 23:59:59");
    pv.run(pathA, `s4:${CHROME_UA}`, 0, "2026-11-02 09:00:00"); // November: not October
    pv.run(pathA, `s5:${CHROME_UA}`, 1, "2026-10-16 09:00:00"); // the owner: left out
    pv.run(pathA, `s6:${CLAUDE_USER}`, 0, "2026-10-17 09:00:00"); // AI search: not a person
    pv.run(pathA, `s7:${CHROME_UA}`, 0, "2026-10-09 09:00:00"); // before the raw floor: stored part covers it

    // Google's numbers for January–March 2027, final, and the assistants' opens.
    ensureProfileGoogleTables(db as any);
    for (const kind of ["search", "ai"]) db.prepare("INSERT INTO profile_google_periods VALUES ('2027-03', ?, '2027-01-01', '2027-03-31', '2027-04-09T09:00:00.000Z')").run(kind);
    const google = db.prepare("INSERT INTO profile_google_pages (month, kind, page, clicks, impressions) VALUES (?, ?, 'https://rettfrabonden.com' || ?, ?, ?)");
    google.run("2027-03", "search", "/produsent/bakken-gard", 6, 300);
    google.run("2027-03", "search", "/en/produsent/bakken-gard", 1, 12);
    google.run("2027-03", "ai", "/produsent/bakken-gard", 0, 44);
    google.run("2026-12", "search", "/produsent/bakken-gard", 90, 9000); // another period
    google.run("2027-03", "search", "/produsent/script-alert-1-script-gard-co", 0, 20);
    google.run("2027-03", "search", "/produsent/av-gard", 0, 20);
    google.run("2027-03", "search", "/produsent/ikke-eid", 0, 20);
    db.prepare("INSERT INTO assistant_open_checks_daily (vertical_id, day, assistant, outcome, count) VALUES ('rfb', '2027-01-02', 'chatgpt', 'confirmed', 60)").run();
    db.prepare("INSERT INTO confirmed_assistant_opens_daily (vertical_id, profile_id, day, assistant, count) VALUES ('rfb', 'rp-a', '2027-01-02', 'chatgpt', 58)").run();

    db.prepare(
      `INSERT INTO owner_feature_settings (vertical, subject_id, key, value_json, set_by, admin_locked, set_at)
       VALUES ('rfb', 'rp-off', 'notify.report', '"off"', 'owner', 0, '2026-11-01T00:00:00Z')`,
    ).run();

    // ── Month parsing ────────────────────────────────────────────────────
    ok(defaultReportMonth(NOW) === "2027-03", "month: default = the last month of the latest finished quarter");
    ok(defaultReportMonth(Date.parse("2026-12-31T23:30:00Z")) === "2026-12", "month: Oslo is already in January at 23:30 UTC 31 Dec");
    ok(defaultReportMonth(Date.parse("2027-02-15T12:00:00Z")) === "2026-12", "month: February → December");
    const q1 = parseReportMonth("2027-03", NOW);
    ok(!!q1 && q1.from === "2027-01-01" && q1.to === "2027-03-31" && q1.label === "januar–mars 2027", "month: 2027-03 → 1 Jan – 31 March, «januar–mars 2027»");
    const feb = parseReportMonth("2024-02", NOW);
    ok(feb?.from === "2023-12-01" && feb.to === "2024-02-29" && feb.label === "desember 2023–februar 2024", "month: across a year change, leap February");
    for (const bad of ["2026-13", "2026-00", "2026-1", "26-10", "abc", "", "2026-10-01", "2019-12", "2027-06"]) {
      ok(parseReportMonth(bad, NOW) === null, `month: «${bad}» rejected`);
    }
    ok(parseReportMonth(123 as unknown, NOW) === null, "month: non-string rejected");
    ok(parseReportMonth("2027-05", NOW) !== null, "month: current month allowed (partial)");

    // ── The milestone e-mail's views (readProfileViews) ──────────────────
    const viewsOf = (from: string, to: string) => readProfileViews(db as any, "rp-a", ownerProfilePath("Bakken Gård"), { from, to }, VIEWS_NOW);
    const octViews = viewsOf("2026-10-01", "2026-10-31");
    ok(octViews?.value === 3 + 4, "views: 3 stored (5 Oct) + 4 raw people's views (owner, AI, Nov, pre-floor raw, legacy, post-floor stored out)");
    ok(octViews?.countedFrom === "2026-10-04", "views: counted from 4 Oct (classification start), not the whole month");
    ok(viewsOf("2026-09-01", "2026-09-30") === null && viewsOf("2025-03-01", "2025-03-31") === null, "views: no source for the range → null");

    // ── A period with every number ───────────────────────────────────────
    const build = (id: string, period = q1!, opts: Parameters<typeof buildOwnerMonthlyReport>[3] = {}) =>
      buildOwnerMonthlyReport(db as any, id, period, { nowMs: NOW, sources: readOwnerReportSources(db as any, period, agentIdOf), ...opts });
    const r = build("rp-a")!;
    ok(!!r, "build: known agent");
    ok(r.numbers.search?.impressions === 312 && r.numbers.search.clicks === 7 && r.numbers.ai?.impressions === 44, "numbers: Google's for this period only, both addresses");
    ok(r.numbers.assistants?.value === 58 && r.numbers.assistants.countedFrom === "2027-01-02" && r.numbers.assistantUnknownDays === 0, "numbers: confirmed opens, counted from 2 January");
    ok(r.subject === "Slik blir Bakken Gård funnet – Rett fra Bonden", "render: subject");
    ok(r.text.includes("Slik ble Bakken Gård funnet gjennom Rett fra Bonden de siste tre månedene.\n\n- Vist i Google-søk: 312 ganger. 7 ganger gikk noen videre til siden din.\n- Åpnet av ChatGPT eller Claude for noen som spurte: 58 ganger (telt fra 2. januar).\n- Vist i Googles AI-svar: 44 ganger.\n\nTallene kommer fra Google"),
      `render: the lines, highest first (got ${r.text.slice(0, 500)})`);
    ok(r.text.includes("https://report.example.test/eier/rp-a/valg#"), "render: link to «Mine valg» (/eier/:id/valg)");
    ok(r.html.includes('href="https://report.example.test/eier/rp-a/valg#'), "render: HTML link to «Mine valg»");
    ok(!/NaN|undefined|Infinity/.test(r.text + r.html), "render: no NaN/undefined/Infinity");
    ok(r.isOwner && r.notifyReport === "monthly" && r.wouldSend === true && r.wouldSendReason === "would_send_if_sending_existed", "would_send: owner with default monthly");

    // Unsubscribe link at the bottom.
    ok(!!r.unsubscribeUrl && r.unsubscribeUrl.startsWith("https://report.example.test/rapport-avmeld/"), "unsubscribe: URL on the public base");
    const tok = r.unsubscribeUrl!.slice(r.unsubscribeUrl!.lastIndexOf("/") + 1);
    ok(r.text.trimEnd().endsWith(r.unsubscribeUrl!), "unsubscribe: last line of the text");
    const hi = r.html.indexOf(r.unsubscribeUrl!);
    ok(hi > r.html.indexOf("<hr") && r.html.indexOf("Ikke send flere rapporter") > 0, "unsubscribe: in the HTML footer");
    ok(r.text.includes("Endre hvor ofte du får rapporten"), "unsubscribe: «endre hvor ofte» link");

    // ── Token scope isolation ────────────────────────────────────────────
    ok(verifyOwnerReportUnsubToken(tok) === "rp-a", "token: round-trip");
    ok(verifyOwnerReportUnsubToken(tok.slice(0, -2) + (tok.endsWith("xx") ? "yy" : "xx")) === null, "token: tampered → invalid");
    const [, sig] = tok.split(".");
    const forged = Buffer.from("ru1\nrp-zero").toString("base64").replace(/=+$/, "");
    ok(verifyOwnerReportUnsubToken(`${forged}.${sig}`) === null, "token: other agent with old signature → invalid");
    ok(verifyUnsubscribeToken(tok) === null, "token: report token is not an /avmeld token");
    ok(verifyOwnerPreviewToken(tok).status === "invalid", "token: report token is not a preview token");
    ok(verifyOwnerReportUnsubToken(makeUnsubscribeToken("rp-a")!) === null, "token: /avmeld token is not a report token");
    ok(verifyOwnerReportUnsubToken(makeOwnerPreviewToken("rp-a", Math.floor(NOW / 1000) + 100)!) === null, "token: preview token is not a report token");
    ok(verifyOwnerReportUnsubToken("garbage") === null && verifyOwnerReportUnsubToken("") === null, "token: garbage → invalid");
    {
      const keep = { u: process.env.UNSUBSCRIBE_TOKEN_SECRET, a: process.env.ADMIN_KEY };
      delete process.env.UNSUBSCRIBE_TOKEN_SECRET;
      delete process.env.ADMIN_KEY;
      try {
        ok(makeOwnerReportUnsubToken("rp-a") === null && verifyOwnerReportUnsubToken(tok) === null, "token: no secret → none minted, none verified (fail closed)");
        const noSecret = build("rp-a")!;
        ok(noSecret.unsubscribeUrl === null && noSecret.wouldSend === false && noSecret.wouldSendReason === "no_signing_secret"
          && !noSecret.html.includes("rapport-avmeld"), "no secret: no one-click link, would_send false");
      } finally {
        process.env.UNSUBSCRIBE_TOKEN_SECRET = keep.u;
        process.env.ADMIN_KEY = keep.a;
      }
    }

    // ── Nothing to show ──────────────────────────────────────────────────
    const z = build("rp-zero")!;
    ok(z.numbers.search?.impressions === 0 && z.numbers.ai?.impressions === 0 && z.numbers.assistants?.value === 0, "zero: Google does not list the profile and nobody opened it: 0, not unknown");
    ok(z.lines.length === 0 && z.wouldSend === false && z.wouldSendReason === "no_lines" && !z.text.includes("- "), "zero: no line, and no report (no_lines)");
    ok(!/NaN|undefined|Infinity/.test(z.text + z.html), "zero: no NaN/undefined/Infinity");
    // A period with no source at all: every number is unknown, never 0.
    const old = build("rp-a", parseReportMonth("2025-03", NOW)!)!;
    ok(old.numbers.search === null && old.numbers.ai === null && old.numbers.assistants === null && old.google === null && old.wouldSendReason === "no_lines", "no source: unknown, and no report");
    const empty = renderOwnerMonthlyReport({
      producerName: "", numbers: { search: { clicks: 0, impressions: 5 }, ai: null, assistants: null, assistantUnknownDays: 0 },
      mineValgUrl: "https://x.test/eier/a/valg", unsubscribeUrl: null,
    });
    ok(empty.subject === "Slik blir profilen din funnet – Rett fra Bonden" && !/NaN|undefined|null/.test(empty.text + empty.html), "render: a profile without a name");

    // ── HTML escaping ────────────────────────────────────────────────────
    const x = build("rp-xss")!;
    ok(!x.html.includes("<script>alert(1)") && x.html.includes("&lt;script&gt;alert(1)&lt;/script&gt;"), "escape: <script> in the name is escaped");
    ok(x.html.includes("&quot;Gård&quot; &amp; Co") && !x.html.includes('"Gård" & Co'), "escape: quotes and ampersand escaped");
    ok(!/[\r\n]/.test(x.subject), "escape: subject has no line breaks");

    // ── would_send reasons ───────────────────────────────────────────────
    const plainR = build("rp-plain")!;
    ok(plainR.wouldSend === false && plainR.wouldSendReason === "not_owner", "would_send: not an owner → false, not_owner");
    // notify.report is coming_soon today. S5-4: a stored «off» (the entry's
    // recipientOptOut) is still honoured — an unsubscribe is never ignored.
    const offToday = build("rp-off")!;
    ok(offToday.notifyReportStatus === "coming_soon" && offToday.notifyReport === "off" && offToday.wouldSendReason === "notify_report_off",
      "would_send: coming_soon entry with a stored «off» → off honoured (S5-4)");
    // Any other stored value is not applied while coming_soon (the default is).
    db.prepare(`UPDATE owner_feature_settings SET value_json = '"quarterly"' WHERE subject_id = 'rp-off'`).run();
    const qToday = build("rp-off")!;
    ok(qToday.notifyReport === "monthly" && qToday.wouldSend === true, "would_send: coming_soon entry with a stored «quarterly» → default monthly applies");
    db.prepare(`UPDATE owner_feature_settings SET value_json = '"off"' WHERE subject_id = 'rp-off'`).run();
    // With the entry live, the owner's «off» is honoured (information only).
    const liveRegistry = ownerFeatureRegistryFor("rfb").map((e) => (e.key === "notify.report" ? { ...e, status: "live" as const, liveFlag: undefined } : e));
    const offR = build("rp-off", q1!, { registry: liveRegistry })!;
    ok(offR.notifyReport === "off" && offR.wouldSend === false && offR.wouldSendReason === "notify_report_off", "would_send: notify.report=off → false, notify_report_off");
    db.prepare(`UPDATE owner_feature_settings SET value_json = '"quarterly"' WHERE subject_id = 'rp-off'`).run();
    const q = build("rp-off", q1!, { registry: liveRegistry })!;
    const apr = parseReportMonth("2027-04", NOW)!;
    ok(q.notifyReport === "quarterly" && q.wouldSend === true && build("rp-off", apr, { registry: liveRegistry })!.wouldSendReason === "quarterly_not_due", "would_send: quarterly → only for a quarter's last month");
    ok(build("rp-a", apr)!.notifyReport === "monthly" && build("rp-a", apr)!.wouldSendReason === "quarterly_not_due", "would_send: and the same for «månedlig»");
    db.prepare(`UPDATE owner_feature_settings SET value_json = '"off"' WHERE subject_id = 'rp-off'`).run();
    ok(build("nope") === null, "build: unknown agent → null");

    // ── Route ────────────────────────────────────────────────────────────
    const app = express();
    app.use("/admin/agents/:id/owner-report-preview", ownerReportPreviewRouter);
    server = http.createServer(app);
    await new Promise<void>((res) => server!.listen(0, "127.0.0.1", () => res()));
    const port = (server.address() as any).port;
    const call = (path: string, key: string | null = KEY, method = "GET") =>
      new Promise<{ status: number; body: any; text: string; headers: http.IncomingHttpHeaders }>((resolve, reject) => {
        const headers: Record<string, string> = {};
        if (key !== null) headers["x-admin-key"] = key;
        const req = http.request({ host: "127.0.0.1", port, path, method, headers }, (res) => {
          let data = "";
          res.on("data", (c) => (data += c));
          res.on("end", () => {
            let parsed: any = undefined;
            try { parsed = data ? JSON.parse(data) : undefined; } catch { parsed = undefined; }
            resolve({ status: res.statusCode || 0, body: parsed, text: data, headers: res.headers });
          });
        });
        req.on("error", reject);
        req.end();
      });
    const base = "/admin/agents/rp-a/owner-report-preview";
    const changes = () => (db.prepare("SELECT total_changes() AS n").get() as any).n as number;
    const counts = () =>
      ["agents", "owner_feature_settings", "owner_feature_audit", "analytics_page_views", "contact_clicks", "email_bounces", "profile_ai_deliveries"]
        .map((t) => { try { return (db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get() as any).n; } catch { return -1; } })
        .join(",");
    const before = counts();
    const c0 = changes();

    ok((await call(`${base}?month=2027-03`, null)).status === 403, "route: admin key required (403)");
    ok((await call(`${base}?month=2027-03`, "wrong")).status === 403, "route: wrong key → 403");
    ok((await call("/admin/agents/nope/owner-report-preview?month=2027-03")).status === 404, "route: unknown agent → 404");
    for (const bad of ["2026-13", "2026-1", "abc", "2099-01"]) {
      ok((await call(`${base}?month=${bad}`)).status === 400, `route: month «${bad}» → 400`);
    }
    ok((await call(`${base}?month=2027-03&format=xml`)).status === 400, "route: unknown format → 400");
    const j = await call(`${base}?month=2027-03`);
    ok(j.status === 200 && j.body?.month === "2027-03" && j.body?.agent_id === "rp-a", "route: JSON 200 for the month");
    ok(typeof j.body?.subject === "string" && typeof j.body?.text === "string" && typeof j.body?.html === "string", "route: JSON carries subject/text/html");
    ok(JSON.stringify(j.body?.numbers) === JSON.stringify({ google_impressions: 312, google_clicks: 7, google_ai_impressions: 44, assistant_opens: 58, assistant_counted_from: "2027-01-02", assistant_unknown_days: 0, lines: ["search_with_clicks", "assistants", "ai"] })
      && j.body?.google?.provisional === false && !("metrics" in j.body) && !("previous_month" in j.body) && j.body?.would_send === true && j.body?.sending === "none", "route: numbers, would_send, sending none");
    ok(j.body?.unsubscribe?.route_live === true && typeof j.body?.links?.unsubscribe === "string", "route: unsubscribe link + route_live true (S5-4)");
    ok(j.headers["cache-control"] === "no-store", "route: no-store");
    const d = await call(base);
    ok(d.status === 200 && d.body?.month === "2027-03" && d.body?.period?.from === "2027-01-01" && d.body?.period?.to === "2027-03-31", "route: default month = the latest finished quarter, with its period");
    const h = await call(`${base}?month=2027-03&format=html`);
    ok(h.status === 200 && String(h.headers["content-type"]).startsWith("text/html") && h.text.includes("Bakken Gård"), "route: format=html serves the e-mail HTML");
    const t = await call(`${base}?month=2027-03&format=text`);
    ok(t.status === 200 && String(t.headers["content-type"]).startsWith("text/plain") && t.text.startsWith("Hei!"), "route: format=text serves the plain text");
    const offJ = await call("/admin/agents/rp-off/owner-report-preview?month=2027-03");
    ok(offJ.status === 200 && offJ.body?.notify_report_status === "coming_soon" && offJ.body?.notify_report === "off",
      "route: JSON reports notify.report value and its coming_soon status");
    const plainJ = await call("/admin/agents/rp-plain/owner-report-preview?month=2027-03");
    ok(plainJ.body?.would_send === false && plainJ.body?.reason === "not_owner", "route: non-owner → would_send false");
    ok((await call(`${base}?month=2027-03`, KEY, "POST")).status === 404, "route: no POST (nothing to send)");
    const xh = await call("/admin/agents/rp-xss/owner-report-preview?month=2027-03&format=html");
    ok(!xh.text.includes("<script>alert(1)"), "route: html preview escapes the name");

    ok(changes() === c0 && counts() === before, "route: no DB writes (total_changes and row counts unchanged)");
  } catch (err: any) {
    s.failed++;
    s.failures.push("✗ owner-report-preview: unexpected error: " + String(err?.stack || err));
  } finally {
    __setOwnerReportPreviewDbForTesting(null);
    if (server) await new Promise<void>((r) => server!.close(() => r()));
    db.close();
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
  return s;
}

if (require.main === module) {
  runOwnerReportPreviewTests({ log: true }).then((r) => {
    console.log(`${r.passed} passed, ${r.failed} failed`);
    for (const f of r.failures) console.log(f);
    process.exit(r.failed ? 1 : 0);
  });
}
