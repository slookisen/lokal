/**
 * kpi.test.ts — A2A dev-request 2026-12-26-kpi-dashbord-per-nettsted.
 *
 * Covers:
 *   (a) one day: active visits, confirmed clicks and why the others do not
 *       count, searches, the day's edges, test producers, no personal data;
 *   (b) the job: every finished day once, a failed day does not stop the rest,
 *       nothing without the stats worker when it is required, an unreadable
 *       row computed again;
 *   (c) comparison rules: noise is not a change, a missing day or week is not
 *       0, a day before the counting began is not measured;
 *   (d) the view: same orders, owners and AI numbers as the other admin pages,
 *       whole Google weeks, citations per own site, every KPI readable;
 *   (e) the number control;
 *   (f) findings: open, close by themselves, come back, keep Daniel's status;
 *   (g) before/after of a shipped improvement;
 *   (h) the API: key, host lock, validation, targets, improvements;
 *   (i) the KPI list itself;
 *   (j) contact routes counted over the same clinics and experiences as the
 *       catalogue number each site states;
 *   (k) the page: its script before the traffic script, text never as HTML,
 *       every view and KPI group there; the job started with a kill switch.
 *
 * Exported runKpiTests({log}) -> Promise<TestSummary>; wired into tests/test.ts.
 * Standalone: npx tsx src/services/kpi.test.ts
 */

import * as fs from "fs";
import * as http from "http";
import * as path from "path";
import Database from "better-sqlite3";
import express from "express";
import * as initMod from "../database/init";
import { RFB_LEGACY_TEST_AGENT_ID, RFB_TEST_ORIGINS, computeRfbOverview, computeRfbOwnerCounts } from "./admin-order-stats";
import type { CatalogNumbers } from "./kpi-catalog";
import {
  CLICKS_COUNTED_SINCE, computeKpiDay, KPI_DAILY_VERSION, KPI_RFB_LEGACY_TEST_AGENT_ID, KPI_RFB_TEST_ORIGINS, KPI_VERTICALS, planKpiDays, trafficVersionOf,
  type KpiDaySummary,
} from "./kpi-daily-compute";
import { computeKpiDetail } from "./kpi-detail";
import { computeFindings, refreshSnapshotsAndFindings } from "./kpi-findings";
import { KPI_GROUPS, KPI_REGISTRY, kpisFor } from "./kpi-registry";
import {
  addImprovement, patchImprovement, readImprovements, readKpiDays, readTargets, runKpiJob, setTarget, syncAutoFindings, writeKpiDay, writeSnapshots,
  type AutoFinding, type StoredKpiDay,
} from "./kpi-store";
import {
  activityDays, citationRow, computeControls, computeEffect, computeKpiView, countSignal, dailyCount, dailyShare, fmtCount, kpiWindow, shareSignal, spikeDays, targetMet,
  type KpiDeps, type KpiRow,
} from "./kpi-view";
import { aiDeliveriesCountingSince } from "./profile-ai-deliveries-compute";
import { storeInsights, summarizeInsights } from "./search-insights";
import { addDays, dayMs, TRAFFIC_HISTORY_VERSION } from "./traffic-history-compute";

export interface TestSummary { passed: number; failed: number; failures: string[] }

const H = 3600_000;
const M = 60_000;
const S = 1000;

function ts(ms: number): string {
  return new Date(ms).toISOString().replace("T", " ").replace(/\.\d{3}Z$/, "");
}

function quiet<T>(fn: () => T): T {
  const [log, err] = [console.log, console.error];
  console.log = console.error = () => {};
  try { return fn(); } finally { console.log = log; console.error = err; }
}

function freshDb(): Database.Database {
  const db = new Database(":memory:");
  quiet(() => initMod.__initSchemaForTesting(db as any));
  return db;
}

function seeder(db: Database.Database) {
  const pv = db.prepare(`
    INSERT INTO analytics_page_views (path, referrer, session_id, is_owner, status_code, vertical_id, created_at, client_class)
    VALUES (?, ?, ?, ?, 200, ?, ?, ?)`);
  const q = db.prepare(`
    INSERT INTO analytics_queries (query, protocol, is_owner, vertical_id, created_at, client_class, result_count, client_ip_hash)
    VALUES (?, ?, 0, ?, ?, ?, ?, ?)`);
  const rc = db.prepare("INSERT INTO contact_clicks (agent_id, kind, session_id, is_bot, ai_source, created_at) VALUES (?, ?, ?, ?, ?, ?)");
  const pc = db.prepare("INSERT INTO profile_link_clicks (platform, entity_type, entity_id, provider_id, kind, session_id, is_bot, is_test, created_at) VALUES (?, ?, ?, NULL, ?, ?, 0, ?, ?)");
  return {
    view: (sid: string, at: number, path = "/", vertical = "rfb", o: { ref?: string; owner?: boolean; cls?: string } = {}) =>
      pv.run(path, o.ref ?? null, sid, o.owner ? 1 : 0, vertical, ts(at), o.cls ?? null),
    search: (query: string, at: number, n: number, ip: string, cls = "human", vertical = "rfb") => q.run(query, "web", vertical, ts(at), cls, n, ip),
    click: (agent: string, kind: string, sid: string, at: number, o: { bot?: boolean; ai?: string } = {}) => rc.run(agent, kind, sid, o.bot ? 1 : 0, o.ai ?? null, ts(at)),
    profileClick: (platform: string, id: string, kind: string, sid: string, at: number, test = false) => pc.run(platform, "clinic", id, kind, sid, test ? 1 : 0, ts(at)),
  };
}

/** A producer row; the other required columns get a value of their own. */
function addAgent(db: Database.Database, id: string, claimed: string | null, origin: string | null): void {
  const extra = (db.prepare("PRAGMA table_info(agents)").all() as Array<{ name: string; notnull: number; dflt_value: unknown }>)
    .filter((c) => c.notnull && c.dflt_value === null && !["id", "origin", "claimed_at", "is_active", "role"].includes(c.name));
  db.prepare(`INSERT INTO agents (id, claimed_at, origin, is_active, role${extra.map((c) => `, ${c.name}`).join("")}) VALUES (?, ?, ?, 1, 'producer'${extra.map((c) => `, '${id}_${c.name}'`).join("")})`)
    .run(id, claimed, origin ?? "unknown");
}

const CATALOG: CatalogNumbers = { profiler: 100, kontaktbare: 90, medNettside: 80, medTelefon: 70, medEpost: 60, medBooking: 0, eiere: 5, eiereMedSalg: 0 };

const daysFrom = (from: string, to: string) => Math.round((Date.parse(to) - Date.parse(from)) / 86_400_000) + 1;

function summary(p: Partial<Omit<KpiDaySummary, "clicks" | "searches">> & { confirmed?: number; stored?: number; robot?: number; searches?: Partial<KpiDaySummary["searches"]> } = {}): KpiDaySummary {
  const { confirmed = 0, stored = confirmed, robot = stored - confirmed, searches, ...rest } = p;
  return {
    humanVisits: 1000, humanViews: 1100, humanNightVisits: 30, humanGoogleVisits: 10, activeVisits: 50, activeNightVisits: 1, ...rest,
    clicks: { stored, confirmed, repeated: 0, robot, noPageView: 0, tooFast: 0, aiWithoutPageView: 0, byChannel: { nettside: confirmed, telefon: 0, epost: 0, booking: 0, nettbutikk: 0, annet: 0 } },
    searches: { active: 10, activeZero: 1, all: 20, allZero: 4, ...searches },
  };
}

export async function runKpiTests(opts: { log?: boolean } = {}): Promise<TestSummary> {
  const log = opts.log ?? false;
  let passed = 0;
  let failed = 0;
  const failures: string[] = [];
  const ok = (cond: boolean, label: string, detail?: unknown) => {
    if (cond) { passed++; if (log) console.log(`  ok ${label}`); return; }
    failed++;
    const msg = `✗ ${label}${detail === undefined ? "" : `\n    ${JSON.stringify(detail)}`}`;
    failures.push(msg);
    if (log) console.log("  " + msg);
  };
  const eq = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
  const deps = (db: Database.Database, catalog: CatalogNumbers = CATALOG): KpiDeps => ({ main: db, experiences: null, catalog: () => catalog });

  // ── (a) One day ────────────────────────────────────────────────────
  const DAY = "2026-12-15";
  const t0 = Date.parse(`${DAY}T00:00:00Z`);
  const NOW = Date.parse("2026-12-26T12:00:00Z"); // Saturday
  {
    const db = freshDb();
    const s = seeder(db);
    // A: two different pages, then the same company's website twice, then its phone.
    s.view("ipA:desktop:a", t0 + 10 * H, "/", "rfb", { ref: "https://www.google.com/" });
    s.view("ipA:desktop:a", t0 + 10 * H + M, "/produsent/x");
    s.click("p1", "website", "ipA:desktop:a", t0 + 10 * H + 2 * M);
    s.click("p1", "website", "ipA:desktop:a", t0 + 10 * H + 3 * M);
    s.click("p1", "phone", "ipA:desktop:a", t0 + 10 * H + 4 * M);
    // B: the same page twice: a visit, not an active one.
    s.view("ipB:desktop:b", t0 + 11 * H, "/sok");
    s.view("ipB:desktop:b", t0 + 11 * H + M, "/sok");
    // C: one page and a click after 10 s = active; a later visit (2 h) is not.
    s.view("ipC:mobile:c", t0 + 12 * H, "/produsent/y");
    s.click("p2", "website", "ipC:mobile:c", t0 + 12 * H + 10 * S);
    s.view("ipC:mobile:c", t0 + 14 * H, "/produsent/y");
    // D: a click 1 s after the page = too fast; E: 40 minutes after = no page view; F: no page at all, from an AI answer.
    s.view("ipD:desktop:d", t0 + 13 * H, "/produsent/z");
    s.click("p2", "website", "ipD:desktop:d", t0 + 13 * H + S);
    s.view("ipE:desktop:e", t0 + 13 * H, "/produsent/z");
    s.click("p2", "website", "ipE:desktop:e", t0 + 13 * H + 40 * M);
    s.click("p2", "website", "ipF:desktop:f", t0 + 15 * H, { ai: "chatgpt" });
    // G: declared robot; H: robot flagged at the click; owner traffic; another site.
    s.view("ipG:Mozilla/5.0 (compatible; GPTBot/1.2)", t0 + 9 * H, "/a");
    s.view("ipG:Mozilla/5.0 (compatible; GPTBot/1.2)", t0 + 9 * H + M, "/b");
    s.click("p2", "website", "ipG:Mozilla/5.0 (compatible; GPTBot/1.2)", t0 + 9 * H + 2 * M);
    s.view("ipH:desktop:h", t0 + 9 * H, "/a");
    s.click("p2", "website", "ipH:desktop:h", t0 + 9 * H + M, { bot: true });
    s.view("ipO:desktop:o", t0 + 9 * H, "/a", "rfb", { owner: true });
    s.view("ipO:desktop:o", t0 + 9 * H + M, "/b", "rfb", { owner: true });
    s.view("ipA:desktop:a", t0 + 10 * H, "/x", "dental");
    // I: opened the page at 23:50 the day before, clicks 00:05. The click counts; the visit belongs to the day before.
    s.view("ipI:desktop:i", t0 - 10 * M, "/produsent/x");
    s.click("p3", "website", "ipI:desktop:i", t0 + 5 * M);
    // N: awake at 02:30 Norwegian time, two pages.
    s.view("ipN:desktop:n", t0 + 1.5 * H, "/a");
    s.view("ipN:desktop:n", t0 + 1.5 * H + M, "/b");
    // Test producer.
    addAgent(db, "t1", null, "test_fixture");
    s.click("t1", "website", "ipA:desktop:a", t0 + 10 * H + 2 * M);
    s.click(KPI_RFB_LEGACY_TEST_AGENT_ID, "website", "ipA:desktop:a", t0 + 10 * H + 2 * M);
    // Searches: A finds nothing twice, once with an e-mail address; B is not active; a robot's search.
    s.search("Geitost ", t0 + 10 * H, 0, "ipA");
    s.search("geitost", t0 + 10 * H + M, 0, "ipA");
    s.search("ola@example.no", t0 + 10 * H, 0, "ipA");
    s.search("egg", t0 + 10 * H, 5, "ipA");
    s.search("rakfisk", t0 + 11 * H, 0, "ipB");
    s.search("bot", t0 + 11 * H, 0, "ipG", "ai_crawler");

    const d = quiet(() => computeKpiDay(db, { day: DAY, vertical: "rfb" }, NOW));
    const c = d.summary.clicks;
    // Visits: A, B, C twice, D, E, H and N.
    ok(d.summary.humanVisits === 8 && d.summary.activeVisits === 3 && d.summary.humanGoogleVisits === 1, "a1: a visit is active with two different pages or a confirmed click; the same page twice is not", d.summary);
    ok(c.stored === 10 && c.confirmed === 4 && c.repeated === 1 && c.robot === 2 && c.noPageView === 2 && c.tooFast === 1 && c.aiWithoutPageView === 1, "a2: every stored click has one reason", c);
    ok(c.stored === c.confirmed + c.repeated + c.robot + c.noPageView + c.tooFast && Object.values(c.byChannel).reduce((a, b) => a + b, 0) === c.confirmed && c.byChannel.telefon === 1, "a3: the parts add up to the total", c);
    ok(eq(d.detail.companies.map((x) => [x.id, x.total]), [["p1", 2], ["p2", 1], ["p3", 1]]), "a4: test producers are left out, a click just after midnight counts", d.detail.companies);
    ok(d.summary.activeNightVisits === 1 && d.detail.activeByHour[2] === 1 && d.detail.activeByHour.reduce((a, b) => a + b, 0) === 3 && d.detail.humanByHour.reduce((a, b) => a + b, 0) === 8, "a5: hours are Norwegian time and add up", d.detail.activeByHour);
    ok(eq(d.summary.searches, { active: 4, activeZero: 3, all: 5, allZero: 4 }) && eq(d.detail.zeroTerms, [{ query: "geitost", count: 2 }]), "a6: searches by active visitors; an e-mail address is never stored as a search text", d);
    const json = JSON.stringify(d);
    ok(!/ip[A-Z]\b|desktop|mobile|Mozilla|example\.no/.test(json), "a7: nothing that identifies a visitor is stored", json.slice(0, 200));
    ok(d.detail.sources.reduce((a, x) => a + x.visits, 0) === 3 && d.detail.entryPages.reduce((a, x) => a + x.visits, 0) === 3, "a8: sources and first pages add up to the active visits");
    const empty = quiet(() => computeKpiDay(db, { day: "2026-12-20", vertical: "experiences" }, NOW));
    ok(empty.summary.humanVisits === 0 && empty.summary.clicks.stored === 0, "a9: an empty day is measured as 0");

    for (let i = 0; i < 3; i++) s.view(`ipT${i}:desktop:t`, t0 + (8 + i) * H, "/klinikk/a", "dental");
    s.view("ipT0:desktop:t", t0 + 8 * H + M, "/klinikk/b", "dental");
    s.profileClick("tannlege", "k1", "booking", "ipT1:desktop:t", t0 + 9 * H + 20 * S);
    s.profileClick("tannlege", "k1", "booking", "ipT1:desktop:t", t0 + 9 * H + 20 * S, true);
    s.profileClick("opplevelser", "o1", "website", "ipT1:desktop:t", t0 + 9 * H + 20 * S);
    // The same clinic twice: Facebook and Instagram are one channel, the phone is another.
    s.profileClick("tannlege", "k2", "external:facebook", "ipT2:desktop:t", t0 + 10 * H + 20 * S);
    s.profileClick("tannlege", "k2", "external:instagram", "ipT2:desktop:t", t0 + 10 * H + 30 * S);
    const dental = quiet(() => computeKpiDay(db, { day: DAY, vertical: "dental" }, NOW));
    ok(dental.summary.activeVisits === 3 && dental.summary.clicks.stored === 3 && dental.summary.clicks.byChannel.booking === 1, "a10: a site counts its own clicks only, without tests", dental.summary);
    ok(dental.summary.clicks.byChannel.annet === 1 && dental.summary.clicks.repeated === 1, "a11: one per visitor, company and channel, also when two links are the same channel", dental.summary.clicks);
    let gone = "";
    try { quiet(() => computeKpiDay(db, { day: "2026-12-10", vertical: "rfb" }, NOW)); } catch (e) { gone = String(e); }
    ok(gone.includes("no longer stored"), "a12: a day whose page views are deleted gives no number instead of a wrong one", gone);
    db.prepare("INSERT OR REPLACE INTO boot_job_state (job, last_completed_at) VALUES ('retention-rolled-delete-pending:analytics_page_views', '2026-12-14T23:59:00Z')").run();
    let half = "";
    try { quiet(() => computeKpiDay(db, { day: "2026-12-14", vertical: "rfb" }, NOW)); } catch (e) { half = String(e); }
    ok(half.includes("no longer stored"), "a13: nor does a day the nightly delete is in the middle of", half);
    db.prepare("DELETE FROM boot_job_state WHERE job LIKE 'retention-rolled%'").run();

    // ── (b) The job ──
    ok(eq([...new Set(planKpiDays(db, [], NOW).map((x) => x.day))], [DAY, "2026-12-14"]), "b0: a day without one page view on any site is not measured, instead of 0", planKpiDays(db, [], NOW).map((x) => x.day));
    for (let day = "2026-12-16"; day <= "2026-12-25"; day = addDays(day, 1)) s.view("ipG:Mozilla/5.0 (compatible; GPTBot/1.2)", Date.parse(`${day}T09:00:00Z`), "/a");
    ok(!planKpiDays(db, KPI_VERTICALS.map((vertical) => ({ day: "2026-12-14", vertical, version: KPI_DAILY_VERSION - 1 })), NOW).some((x) => x.day === "2026-12-14"), "b0b: the first raw day keeps its stored numbers: the evening before it is deleted");
    ok(planKpiDays(db, [], NOW).length === 3 * 12 && planKpiDays(db, [], NOW)[0].day === "2026-12-25", "b1: every finished day from the first stored view, newest first, not today", planKpiDays(db, [], NOW).slice(0, 2));
    let after = 0;
    const r1 = await runKpiJob({ db, nowMs: NOW, compute: async (item, now) => { if (item.day === "2026-12-16") throw new Error("boom"); return computeKpiDay(db, item, now); }, after: () => { after++; return [{ vertical: "dental", message: "nede" }]; } });
    ok(r1.computed === 33 && r1.failed === 4 && after === 1 && eq(r1.errors.map((e) => e.vertical).sort(), ["dental", "dental", "experiences", "rfb"]), "b2: a day that fails does not stop the others, and every error says which site it is", r1);
    const r2 = await runKpiJob({ db, nowMs: NOW });
    ok(r2.planned === 3 && r2.computed === 3 && r2.failed === 0, "b3: only the missing days are computed again", r2);
    const r3 = await runKpiJob({ db, nowMs: NOW, requireWorker: true });
    ok(!!r3.skipped && r3.computed === 0, "b4: nothing on the main thread when the worker is required", r3);
    const stored = readKpiDays(db, "rfb", DAY, DAY);
    ok(stored.length === 1 && eq(stored[0].summary, d.summary) && stored[0].version === KPI_DAILY_VERSION, "b5: what is stored is what was computed");
    db.prepare("UPDATE kpi_daily SET summary = '{' WHERE day = ? AND vertical = 'rfb'").run(DAY);
    ok(quiet(() => readKpiDays(db, "rfb", DAY, DAY)).length === 0, "b6: a row that cannot be read is a day that is not measured");
    const r4 = await runKpiJob({ db, nowMs: NOW });
    ok(r4.planned === 1 && r4.computed === 1 && eq(readKpiDays(db, "rfb", DAY, DAY)[0]?.summary, d.summary), "b7: and is computed again", r4);
    ok(trafficVersionOf(KPI_DAILY_VERSION) === TRAFFIC_HISTORY_VERSION && planKpiDays(db, [{ day: DAY, vertical: "rfb", version: KPI_DAILY_VERSION - 1 }], NOW).some((x) => x.day === DAY && x.vertical === "rfb"), "b8: a new version of the traffic history counts the KPI days again too");
    db.close();
  }

  // ── (c) Comparing ──────────────────────────────────────────────────
  {
    const w = kpiWindow(28, NOW);
    ok(eq([w.from, w.to, w.prevFrom, w.prevTo], ["2026-11-28", "2026-12-25", "2026-10-31", "2026-11-27"]), "c1: 28 whole days until yesterday, and the 28 before", w);
    const flat = (n: number, days = 28) => new Array<number>(days).fill(n);
    ok(countSignal(flat(1), flat(1.2), "opp") === "uklar" && countSignal([3], [1], "opp") === "uklar", "c2: a few more or fewer is not a change");
    ok(countSignal(flat(20), flat(10), "opp") === "bedre" && countSignal(flat(20), flat(10), "ned") === "darligere" && countSignal(flat(1000), flat(1050), "opp") === "uklar", "c3: a clear change has a direction; under 10 % is never called one");
    ok(countSignal([0, 0, 0, 0, 0, 0, 280], flat(20, 7), "opp") === "uklar", "c4: one wild day does not make a trend");
    const spread = (hits: number, of: number, days = 28) => new Array(days).fill({ hits: hits / days, of: of / days });
    ok(shareSignal(spread(1, 6), spread(6, 6), "opp") === "uklar" && shareSignal(spread(300, 1000), spread(100, 1000), "ned") === "darligere", "c5: shares need enough cases");
    const oneDay = [...new Array(27).fill({ hits: 1, of: 20 }), { hits: 60, of: 60 }];
    ok(shareSignal(oneDay, spread(28, 600), "ned") === "uklar" && shareSignal(spread(87, 600), spread(28, 600), "ned") === "darligere", "c5b: one day with one visitor searching again and again is not a change in the share");
    const once = (hits: number, of: number) => [{ hits, of }, ...new Array(27).fill({ hits: 0, of: 0 })];
    ok(shareSignal(once(41, 45), once(0, 40), "ned") === "uklar", "c5c: nor are one visitor's searches in each period");
    {
      const w = kpiWindow(28, NOW);
      const few = dailyShare({ better: "ned" }, w, (day) => (day === w.from ? { hits: 41, of: 45 } : day === w.prevFrom ? { hits: 0, of: 40 } : { hits: 0, of: 0 }));
      ok(few.signal === "uklar" && few.comparison.startsWith("For få tall"), "c5d: and the page says why", few);
    }
    const hole = dailyCount({ better: "opp" }, w, (day) => (day === "2026-12-01" ? null : 2));
    ok(hole.value === 54 && hole.period?.measured === 27 && hole.previous === null && hole.signal === null && hole.series.find((p) => p.t === "2026-12-01")?.v === null, "c6: a missing day is a hole, not 0, and stops the comparison", hole);
    const early = dailyCount({ better: "opp" }, w, (day) => (day >= "2026-11-01" ? 2 : null));
    ok(early.value === 56 && early.previous === null && early.comparison.includes("historikk"), "c7: no comparison with a half measured period", early.comparison);
    ok(dailyCount({ better: "opp" }, w, () => null).missing !== null, "c8: nothing measured gives a reason, not 0");
    ok(hole.comparison === "1 dag mangler, så periodene kan ikke sammenlignes" && dailyShare({ better: "ned" }, w, (day) => ({ hits: 1, of: day >= w.from ? 2 : 0 })).comparison === "Ingen søk å sammenligne med i perioden før", "c9: why there is no comparison is said as it is", hole.comparison);
    // The AI panel: weeks by the calendar, and the same assistants on both sides.
    const cw = (n: number, engines: Record<string, [number, number]>) => ({ week: `2026-W${n}`, start: addDays("2026-10-26", 7 * (n - 44)), engines: Object.fromEntries(Object.entries(engines).map(([k, [hits, answers]]) => [k, { hits, answers, errors: 0 }])) });
    const both = { a: [2, 20] as [number, number], b: [10, 20] as [number, number] };
    const gap = citationRow({ better: "opp" }, [44, 45, 47, 48, 49, 50, 51].map((n) => cw(n, both)), 4);
    ok(gap.previous === null && gap.comparison.startsWith("1 uke mangler") && gap.period?.measured === 4 && gap.period.from === "2026-11-23", "c10: a week the panel did not run is missing, not replaced by the one before", gap);
    const inWeek = citationRow({ better: "opp" }, [44, 45, 46, 47, 48, 50, 51].map((n) => cw(n, both)), 4);
    ok(inWeek.period?.measured === 3 && inWeek.period.expected === 4 && inWeek.previous === null, "c11: also inside the period", inWeek);
    const mix = citationRow({ better: "opp" }, [44, 45, 46, 47, 48, 49, 50, 51].map((n) => cw(n, n === 45 ? { a: [2, 20] } : both)), 4);
    ok(mix.previous === null && mix.comparison.includes("like mye"), "c12: not compared when an assistant answered in fewer of the weeks", mix);
    const thin = citationRow({ better: "opp" }, [44, 45, 46, 47, 48, 49, 50, 51].map((n) => cw(n, n < 48 ? { a: [2, 20], b: [1, 2] } : both)), 4);
    ok(thin.previous === null && thin.comparison.includes("like mye"), "c12b: or answered only a few of the questions", thin);
    const sameMix = citationRow({ better: "opp" }, [44, 45, 46, 47, 48, 49, 50, 51].map((n) => cw(n, both)), 4);
    ok(sameMix.previous === 0.3 && sameMix.signal === "uklar" && citationRow({ better: "opp" }, [50, 51].map((n) => cw(n, both)), 1).signal === null, "c13: compared with the same assistants, and never judged on one week", sameMix);
  }

  // ── (d)–(g) A site with stored numbers ─────────────────────────────
  {
    const db = freshDb();
    db.prepare("DELETE FROM agents").run();
    const put = (vertical: "rfb" | "dental" | "experiences", day: string, s: KpiDaySummary) =>
      writeKpiDay(db, { day, vertical, version: KPI_DAILY_VERSION, summary: s, detail: { humanByHour: new Array(24).fill(1), activeByHour: new Array(24).fill(1), sources: [{ key: "google", label: "Google", visits: s.activeVisits }], entryPages: [], companies: [{ id: "p1", platform: "rfb", total: s.clicks.confirmed, byChannel: { nettside: s.clicks.confirmed } }], zeroTerms: [{ query: "geitost", count: 1 }] } });
    const hist = db.prepare(`INSERT INTO traffic_history (period, period_start, period_end, vertical, version, partial_from, summary) VALUES ('day', ?, ?, ?, ${TRAFFIC_HISTORY_VERSION}, NULL, ?)`);
    for (const v of KPI_VERTICALS) {
      for (let day = "2026-10-31"; day <= "2026-12-25"; day = addDays(day, 1)) {
        const recent = day >= "2026-11-28";
        put(v, day, summary(v === "dental" ? { humanNightVisits: 200, confirmed: 2, stored: 100 } : { confirmed: recent ? 20 : 10 }));
        hist.run(day, addDays(day, 1), v, JSON.stringify({ groups: { human: { visits: 1000 } }, aiLookups: day < "2026-12-01" ? null : { mcp: 2, a2a: 1, total: 3 } }));
      }
    }
    const gsc = db.prepare("INSERT INTO search_console_weekly (domain, source, week, metric, dimension, value, fetched_at) VALUES (?, ?, ?, ?, 'total', ?, '2026-12-24')");
    const weeks = Array.from({ length: 9 }, (_, i) => addDays("2026-10-19", 7 * i)); // … 2026-12-14
    weeks.forEach((week, i) => {
      for (const [m, v] of [["clicks", i < 5 ? 100 : 200], ["impressions", i === 8 ? 9000 : 1000], ["ctr", 0.1], ["position", i === 8 ? 2 : 10]] as const) gsc.run("rettfrabonden.com", "gsc", week, m, v);
      gsc.run("rettfrabonden.com", "bing", week, "clicks", 3);
      gsc.run("rettfrabonden.com", "bing", week, "impressions", 30);
    });
    const cit = db.prepare("INSERT INTO ai_citation_results (week, engine, prompt_id, vertical, status, cited_urls, cited_domains, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, 'x')");
    for (const week of ["2026-W49", "2026-W50", "2026-W51", "2026-W52"]) {
      for (let i = 0; i < 10; i++) {
        cit.run(week, "anthropic", `r${i}`, "rfb", "ok", i < 2 ? '["https://www.rettfrabonden.com/x"]' : '["https://finn-tannlege.com/"]', i < 2 ? '["rettfrabonden.com"]' : '["finn-tannlege.com"]');
        cit.run(week, "gemini", `r${i}`, "rfb", "error", "[]", "[]");
        cit.run(week, "anthropic", `d${i}`, "dental", "ok", "[]", '["helfo.no"]');
      }
    }
    const aiClick = db.prepare("INSERT INTO profile_ai_clicks VALUES (?, ?, ?, ?, ?)");
    aiClick.run("rfb", "p1", "2026-11-20", "chatgpt", 3);
    aiClick.run("rfb", "p1", "2026-12-20", "chatgpt", 4);
    aiClick.run("rfb", "p2", "2026-12-20", "claude", 1);
    const agent = (id: string, claimed: string | null, origin: string | null) => addAgent(db, id, claimed, origin);
    agent("p1", "2026-12-20 10:00:00", null);
    agent("p2", "2026-11-01T10:00:00.000Z", null);
    agent("p3", null, null);
    agent("t1", "2026-12-20 10:00:00", "test_fixture");
    const order = db.prepare("INSERT INTO orders (id, agent_id, buyer_ref, status, created_at) VALUES (?, ?, 'b', ?, ?)");
    order.run("o1", "p1", "pending", "2026-12-20 10:00:00");
    order.run("o2", "p1", "confirmed", "2026-12-21 10:00:00");
    order.run("o3", "t1", "pending", "2026-12-21 10:00:00");
    order.run("o4", "p1", "pending", "2026-12-26 08:00:00"); // today: not in the period

    const v = computeKpiView(deps(db), "rfb", 28, NOW);
    const k = (key: string, view = v) => view.kpis.find((x) => x.key === key)!;
    ok(v.kpis.length === kpisFor("rfb").length && v.kpis.every((x) => x.missing !== "Kunne ikke leses"), "d1: every KPI in the list can be read", v.kpis.filter((x) => x.missing).map((x) => [x.key, x.missing]));
    ok(k("henvisninger").value === 560 && k("henvisninger").previous === 280 && k("henvisninger").change === 1 && k("henvisninger").signal === "bedre" && k("henvisninger").series.length === 28, "d2: value, period before and change", k("henvisninger"));
    const overview = computeRfbOverview(db, { fra: "2026-11-28", til: "2026-12-25", til_eksklusiv: "2026-12-26" }, "dag", new Date(NOW), { db });
    ok(k("bestillinger").value === 2 && k("bestillinger").value === overview.series.reduce((a, x) => a + x.total, 0), "d3: orders are the ones on /admin/ordre, without the test producer", k("bestillinger").value);
    ok(k("nye_eiere").value === 1 && k("nye_eiere").previous === 1 && computeRfbOwnerCounts(db, new Date(NOW)).tatt_over === 2, "d4: new owners by day taken over, both date formats, without tests", k("nye_eiere"));
    ok(k("google_klikk").value === 800 && k("google_klikk").previous === 500 - 100 && k("google_klikk").period?.from === "2026-11-23" && k("google_klikk").period?.to === "2026-12-20", "d5: four whole Google weeks against the four before", k("google_klikk"));
    ok(Math.abs(k("google_plassering").value! - (2 * 9000 + 10 * 3000) / 12000) < 1e-9 && k("google_plassering").signal === null, "d6: position is weighted by impressions and never judged", k("google_plassering"));
    ok(Math.abs(k("google_klikkandel").value! - 800 / 12000) < 1e-9, "d7: click share is clicks over impressions, not an average of weeks");
    ok(k("ai_sitering").value === 0.2 && k("ai_sitering").context === "8 av 40 svar" && k("ai_sitering").warning !== null && k("ai_sitering").previous === null, "d8: only answers that point to the site itself; engines that failed are left out and said so", k("ai_sitering"));
    ok(k("ai_klikk").value === 5 && k("ai_klikk").previous === null, "d9: a counter that started inside the period before is not compared", k("ai_klikk"));
    ok(k("ai_oppslag").value === 75 && k("ai_oppslag").period?.measured === 25, "d10: days without a lookup count are not 0", k("ai_oppslag"));
    ok(k("kontaktbare").value === 0.9 && k("kontaktbare").context === "10 uten kontaktvei" && k("profiler").value === 100, "d11: catalogue numbers now", k("kontaktbare"));
    const seven = computeKpiView(deps(db), "rfb", 7, NOW);
    ok(k("henvisninger", seven).value === 140 && k("google_klikk", seven).value === 200 && k("google_klikk", seven).period?.expected === 1, "d12: 7 days is one Google week");
    ok(k("google_klikk", seven).previous === 200 && k("google_klikk", seven).signal === null && k("google_klikk").signal === "bedre" && k("google_klikkandel", seven).signal === null, "d12b: one week against one is shown, never called better or worse", k("google_klikk", seven));
    const ninety = computeKpiView(deps(db), "rfb", 90, NOW);
    ok(k("henvisninger", ninety).previous === null && k("henvisninger", ninety).period?.measured === 56 && k("google_klikk", ninety).previous === null, "d13: a period longer than the history is shown with how much is measured", k("henvisninger", ninety).period);
    ok(!computeKpiView(deps(db), "dental", 28, NOW).kpis.some((x) => ["bestillinger", "nye_eiere"].includes(x.key)), "d14: a site has only its own KPIs");
    {
      // Clicks were first counted on 13 November on dental and experiences: the days before are not 0.
      const first = CLICKS_COUNTED_SINCE.dental!;
      const d28 = computeKpiView(deps(db), "dental", 28, NOW);
      const d90 = computeKpiView(deps(db), "dental", 90, NOW);
      const measured = daysFrom(first, "2026-12-25");
      ok(["henvisninger", "aktive_besok", "sok_uten_treff"].every((x) => k(x, d28).previous === null && k(x, d28).signal === null && k(x, d28).comparison.includes("historikk")), "d18: no comparison with days before the clicks were counted", k("henvisninger", d28));
      ok(k("henvisninger", d90).period?.measured === measured && k("henvisninger", d90).value === 2 * measured && k("henvisninger", d90).context === `av ${fmtCount(100 * measured)} registrerte klikk`, "d19: nor are they in the sum", k("henvisninger", d90));
      ok(d90.controls.find((c) => c.key === "klikk")!.numbers.registrert === 100 * measured && d90.controls.find((c) => c.key === "dager")!.numbers.malt === 56, "d20: the control counts clicks from the same day, and visits from every stored day");
      const det = computeKpiDetail(deps(db), "dental", "henvisninger", 90, NOW, (_x, id) => ({ name: id, url: null }));
      ok(det.sections[0].type === "bars" && det.sections[0].bars.reduce((a, b) => a + b.value, 0) === k("henvisninger", d90).value, "d21: and so does what is behind the number", det.sections[0]);
      ok(!computeEffect(deps(db), "dental", "henvisninger", "2026-11-14", NOW)!.ready, "d22: an improvement cannot be measured against them either");
    }
    {
      const del = db.prepare("INSERT INTO profile_ai_deliveries (vertical_id, profile_id, day, channel, ai_vendor, count) VALUES ('rfb', 'p1', ?, 'mcp', 'chatgpt', ?)");
      const start = aiDeliveriesCountingSince()!;
      del.run(addDays(start, -1), 1000);
      del.run(addDays(start, 1), 7);
      const row90 = k("ai_leveringer", computeKpiView(deps(db), "rfb", 90, NOW));
      const det = computeKpiDetail(deps(db), "rfb", "ai_leveringer", 90, NOW, (_x, id) => ({ name: id, url: null }));
      ok(row90.value === 7 && det.sections.length === 3 && det.sections.every((x) => x.type === "bars" && x.bars.reduce((a, b) => a + b.value, 0) === 7), "d23: AI deliveries behind the number start on the same day as the number", [row90.value, det.sections]);
      db.prepare("DELETE FROM profile_ai_deliveries").run();
    }
    {
      // Cut lists say what they leave out.
      const cut = db.prepare("SELECT detail FROM kpi_daily WHERE vertical = 'rfb' AND day = '2026-12-20'").get() as { detail: string };
      const shorter = JSON.parse(cut.detail); shorter.companies = []; shorter.entryPages = [{ path: "/a", visits: 20 }];
      db.prepare("UPDATE kpi_daily SET detail = ? WHERE vertical = 'rfb' AND day = '2026-12-20'").run(JSON.stringify(shorter));
      const refs = computeKpiDetail(deps(db), "rfb", "henvisninger", 28, NOW, (_x, id) => ({ name: id, url: null })).sections[1];
      const visits = computeKpiDetail(deps(db), "rfb", "aktive_besok", 28, NOW).sections[1];
      ok(refs.note!.startsWith("Minst 1 ") && refs.note!.includes("20 henvisninger") && refs.title === "Produsentene som fikk flest" && visits.note!.includes(`${fmtCount(28 * 50 - 20)} besøk`), "d24: what is not in a list is said beside it", [refs.note, visits.note]);
      db.prepare("UPDATE kpi_daily SET detail = ? WHERE vertical = 'rfb' AND day = '2026-12-20'").run(cut.detail);
    }
    {
      db.prepare("UPDATE kpi_daily SET version = version + 100 WHERE vertical = 'rfb' AND day >= '2026-12-01'").run();
      const changed = k("henvisninger", computeKpiView(deps(db), "rfb", 28, NOW));
      ok(changed.value === 560 && changed.previous === null && changed.comparison.startsWith("Måten vi teller på"), "d25: days counted in two ways are shown, not compared", changed);
      db.prepare("UPDATE kpi_daily SET version = ? WHERE vertical = 'rfb'").run(KPI_DAILY_VERSION);
      writeSnapshots(db, "2026-11-27", "rfb", { profiler: 95, kontaktandel: 0.5 });
      const snap = computeKpiView(deps(db), "rfb", 28, NOW);
      ok(k("profiler", snap).previous === 95 && k("profiler", snap).signal === "uklar" && k("kontaktbare", snap).signal === "bedre", "d26: catalogue numbers follow the same 10 % rule", [k("profiler", snap), k("kontaktbare", snap).signal]);
      db.prepare("DELETE FROM kpi_snapshots").run();
    }
    const noExp = computeKpiView(deps(db), "experiences", 28, NOW);
    ok(k("besoksforesporsler", noExp).value === null && k("besoksforesporsler", noExp).missing !== null, "d15: a database that is off gives no number, not 0");
    for (const def of kpisFor("rfb")) {
      const dt = computeKpiDetail(deps(db), "rfb", def.key, 28, NOW, (_x, id) => ({ name: `navn ${id}`, url: null }));
      if (def.key === "henvisninger") ok(dt.sections.length === 3 && dt.sections[1].type === "bars" && dt.sections[1].bars[0].label === "navn p1" && dt.sections[1].bars[0].value === k("henvisninger").value, "d16: what is behind a number adds up to it", dt.sections);
      if (def.key === "ai_klikk") ok(dt.sections[0].type === "bars" && dt.sections[0].bars.reduce((a, b) => a + b.value, 0) === k("ai_klikk").value, "d17: AI clicks per assistant add up", dt.sections[0]);
    }

    // ── (e) Number control ──
    const ctl = (key: string, view = v) => view.controls.find((c) => c.key === key)!;
    ok(ctl("dager").status === "ok" && ctl("samme_tall").status === "ok" && ctl("mennesker").status === "ok" && ctl("aktive").status === "ok" && ctl("search_console").status === "ok" && ctl("siteringspanel").status === "feil", "e1: the control passes what holds and names what does not", v.controls.map((c) => [c.key, c.status]));
    const dv = computeKpiView(deps(db), "dental", 28, NOW);
    ok(ctl("mennesker", dv).status === "feil" && ctl("klikk", dv).status === "se_paa" && ctl("search_console", dv).status === "feil", "e2: visits through the night, unconfirmed clicks and missing Google weeks are flagged", dv.controls.map((c) => [c.key, c.status]));
    {
      // The two signs, on their own: 3 % go on but sleep at night; many go on but a third as often at night as a robot.
      const w = kpiWindow(7, NOW);
      const judge = (s: KpiDaySummary) => {
        const c = computeControls({ stored: Array.from({ length: 7 }, (_, i) => ({ day: addDays(w.from, i), version: KPI_DAILY_VERSION, summary: s })), clicksSince: null, history: new Map(), gsc: [], bing: [], citations: [], w, nowMs: NOW });
        return [c.find((x) => x.key === "mennesker")!.status, c.find((x) => x.key === "aktive")!.status];
      };
      ok(eq(judge(summary({ humanNightVisits: 20, activeVisits: 30, activeNightVisits: 1 })), ["feil", "ok"]) &&
         eq(judge(summary({ humanNightVisits: 70, activeVisits: 200, activeNightVisits: 15 })), ["se_paa", "se_paa"]) &&
         eq(judge(summary({ humanNightVisits: 20, activeVisits: 200, activeNightVisits: 30 })), ["ok", "feil"]) &&
         eq(judge(summary({ humanVisits: 5, humanNightVisits: 0, activeVisits: 1, activeNightVisits: 0 })), ["se_paa", "se_paa"]), "e2b: people sleep and go on; too few visits are not judged");
    }
    {
      // A number nobody can judge says so where it stands, not only in the number control.
      const own = freshDb();
      for (let day = "2026-11-28"; day <= "2026-12-25"; day = addDays(day, 1)) {
        writeKpiDay(own, { day, vertical: "dental", version: KPI_DAILY_VERSION, summary: summary({ activeVisits: 9, activeNightVisits: 0 }), detail: { humanByHour: [], activeByHour: [], sources: [], entryPages: [], companies: [], zeroTerms: [] } });
      }
      const said = (vertical: "dental" | "experiences", days: number) => computeKpiView(deps(own), vertical, days, NOW).kpis.filter((x) => x.warning?.startsWith("For få besøk")).map((x) => [x.key, x.value]);
      ok(eq(said("dental", 7), [["aktive_besok", 63]]) && eq(said("dental", 28), []) && eq(said("experiences", 7), []), "e2c: active visits too few to judge carry a warning; enough visits and no visits do not", [said("dental", 7), said("dental", 28), said("experiences", 7)]);
    }
    db.prepare("UPDATE traffic_history SET summary = json_set(summary, '$.groups.human.visits', 999) WHERE vertical = 'rfb' AND period_start = '2026-12-10'").run();
    const off = computeKpiView(deps(db), "rfb", 28, NOW);
    ok(ctl("samme_tall", off).status === "feil" && ctl("samme_tall", off).numbers.forste_avvik === "2026-12-10" && k("aktive_besok", off).warning !== null, "e3: two different numbers for the same day is an error on the page", ctl("samme_tall", off));
    db.prepare("UPDATE traffic_history SET version = version + 1 WHERE vertical = 'rfb' AND period_start = '2026-12-10'").run();
    ok(ctl("samme_tall", computeKpiView(deps(db), "rfb", 28, NOW)).status === "ok", "e3b: a day only one of them has counted anew is not called an error");
    db.prepare("UPDATE traffic_history SET version = ?, summary = json_set(summary, '$.groups.human.visits', 1000) WHERE vertical = 'rfb'").run(TRAFFIC_HISTORY_VERSION);
    const old = computeKpiView(deps(db), "rfb", 28, NOW + 12 * 86_400_000);
    ok(ctl("search_console", old).status === "feil" && k("google_klikk", old).warning !== null && ctl("dager", old).status === "se_paa", "e4: old Google numbers and missing days are flagged", old.controls.map((c) => [c.key, c.status]));

    ok(ctl("ai_panel").status === "ok" && ctl("ai_panel", old).status === "ok" && ctl("ai_panel", computeKpiView(deps(db), "rfb", 28, NOW + 20 * 86_400_000)).status === "feil" && ctl("ai_panel", noExp).status === "feil", "e5: an AI panel that has stopped is an error, not an old number");

    {
      const w = kpiWindow(28, NOW);
      const skipped = { week: "2026-W52", start: "2026-12-21", engines: { anthropic: { answers: 0, hits: 0, errors: 0 }, openai: { answers: 0, hits: 0, errors: 0 } } };
      const c = computeControls({ stored: [], clicksSince: null, history: new Map(), gsc: [], bing: [], citations: [skipped], w, nowMs: NOW });
      ok(c.find((x) => x.key === "ai_panel")!.status === "feil" && c.find((x) => x.key === "siteringspanel")!.status === "feil", "e6: questions that were skipped are not answers", c.filter((x) => /panel/.test(x.key)));
    }

    // ── (s) Days with a sudden spike ──
    {
      const at = (vals: number[], active = (n: number) => 50 + n): StoredKpiDay[] =>
        vals.map((n, i) => ({ day: addDays("2026-11-01", i), version: KPI_DAILY_VERSION, summary: summary({ confirmed: n, activeVisits: active(n) }) }));
      const usual = [1, 0, 2, 0, 0, 1, 0, 0];
      const judge = (vals: number[], active?: (n: number) => number) => { const r = spikeDays(at(vals, active)); return [[...r.out], [...r.lasting]].map((x) => x.map((d) => Number(d.slice(8))).sort((a, b) => a - b)); };
      ok(eq(judge([...usual, 40, 0]), [[9], []]) && eq(judge([...usual, 40, 41, 0]), [[9, 10], []]), "s1: a day or two far above the usual is a spike");
      ok(eq(judge([...usual, 9]), [[], []]) && eq(judge([20, 22, 19, 25, 21, 20, 24, 60, 100]), [[], []]) && eq(judge([20, 22, 19, 25, 21, 20, 24, 23, 120]), [[9], []]), "s2: under ten, or under five times the usual, is not");
      ok(eq(judge([...usual, 40, 41, 42, 0]), [[], [9, 10, 11]]), "s3: three days in a row is a lasting change: it counts, and is named");
      ok(eq(judge([...usual, 9, 14, 8, 15, 10, 8, 12, 9]), [[], [10, 12, 13, 15]]), "s3b: growth that moves around the limit does not lose its best days", judge([...usual, 9, 14, 8, 15, 10, 8, 12, 9]));
      ok(eq(judge([...usual, 300, 90, 40, 20, 12]), [[], [9, 10, 11, 12, 13]]) && eq(judge([...usual, 40, 300, 90]), [[], [9, 10, 11]]) && eq(judge([...usual, 30, 300, 8, 0]), [[9, 10], []]) && eq(judge([2, 2, 2, 2, 2, 2, 2, 2, 300, 12, 5, 2]), [[9, 10], []]), "s3c: an uneven run is judged as one, never split", judge([...usual, 300, 90, 40, 20, 12]));
      ok(eq(judge([...usual, 12, 3, 11, 3, 12], (n) => (n >= 3 ? 400 : 50)), [[], [9, 10, 11, 12, 13]]), "s3d: clicks and visits over the limit in the same days are one run");
      ok(eq(judge([...usual, 40, 100, 40, 0]), [[], [9, 10, 11]]) && eq(judge([...usual, 4, 14, 4, 0]), [[10], []]) && eq(judge([...usual, 5, 14, 5, 0]), [[], [10]]), "s3e: the day next to it belongs to the run from a third of it");
      const early = spikeDays(at([1, 0, 0, 1, 0, 0, 40, 0]));
      ok(!early.out.size && early.unjudged.size === 7 && early.unjudged.has("2026-11-07") && !early.unjudged.has("2026-11-08"), "s4: under a week of days before says nothing about what is usual", early);
      ok(eq(judge([0, 0, 0, 0, 0, 0, 0, 1], (n) => (n ? 80 : 8)), [[8], []]), "s5: a spike in active visits counts too");

      const w = kpiWindow(28, NOW);
      const both = new Set(["2026-12-07", "2026-11-03", "2026-11-04", "2026-11-05", "2026-11-06"]);
      const flat = dailyCount({ better: "opp" }, w, (day) => (both.has(day) ? 500 : 20), both);
      ok(flat.value === 540 && flat.previous === 540 && flat.change === 0 && flat.signal === "uklar" && flat.leftOut === 1 && flat.leftOutBefore === 4 && flat.period!.measured === 28, "s6: spikes are left out on both sides, and the period before is for as many days", flat);
      const same = dailyCount({ better: "ned" }, w, (day) => (both.has(day) ? 0 : 20 + (dayMs(day) / 86_400_000) % 2), new Set([...both].slice(1)));
      ok(same.signal === "uklar" && Math.abs(same.change!) < 0.05, "s6b: fewer days in the period before are not a change", same);
      ok(eq(flat.series.find((p) => p.t === "2026-12-07"), { t: "2026-12-07", v: null, out: true }), "s6c: the chart has a hole that says why");
      ok(countSignal(new Array(28).fill(20), new Array(14).fill(20), "opp") === "uklar" && countSignal(new Array(28).fill(20), new Array(14).fill(40), "opp") === "darligere", "s6d: periods of different length are compared per day");
      // The spread of the short side is scaled too: 14 wild days are not a clear change from 28 calm ones.
      ok(countSignal(new Array(28).fill(20), Array.from({ length: 14 }, (_, i) => (i % 2 ? 0 : 60)), "opp") === "uklar", "s6e: and so is how much they vary");
      const sh = dailyShare({ better: "ned" }, w, (day) => (both.has(day) ? { hits: 300, of: 300 } : { hits: 1, of: 10 }), both);
      ok(sh.value === 0.1 && sh.previous === 0.1 && sh.signal === "uklar" && sh.leftOut === 1 && sh.leftOutBefore === 4, "s7: a share leaves the cases of those days out on both sides", sh);
      const none = dailyCount({ better: "opp" }, w, () => 2, new Set(Array.from({ length: w.days }, (_, i) => addDays(w.from, i))));
      ok(none.value === null && none.leftOut === 28 && none.missing === "Bare dager med robottopp i perioden", "s8: only spikes gives no number, not 0", none);
      const target = { value: 550, note: null, setAt: "" };
      const t = (value: number, leftOut: number) => targetMet({ unit: "antall", rhythm: "dag", better: "opp", value, leftOut, period: { from: w.from, to: w.to, measured: 28, expected: 28, unit: "dager" } }, target, 28);
      ok(t(540, 1) === null && t(560, 1) === true && t(540, 0) === false, "s8b: a target is not called missed because a day was left out");
    }
    {
      // The same day through the page: value, lists behind it, controls, findings.
      const names = (_x: string, id: string) => ({ name: id, url: null });
      const withSpike = (day: string, s: KpiDaySummary) => writeKpiDay(db, { day, vertical: "rfb", version: KPI_DAILY_VERSION, summary: s, detail: {
        humanByHour: new Array(24).fill(1), activeByHour: new Array(24).fill(1), sources: [], entryPages: [], companies: [{ id: "p1", platform: "rfb", total: s.clicks.confirmed, byChannel: { nettside: s.clicks.confirmed } }], zeroTerms: [{ query: "robotsøk", count: 390 }] } });
      const reset = (...days: string[]) => { for (const day of days) put("rfb", day, summary({ confirmed: day >= "2026-11-28" ? 20 : 10 })); };
      const view = (days: 7 | 28 | 90 = 28) => computeKpiView(deps(db), "rfb", days, NOW);
      const spike = summary({ confirmed: 300, activeVisits: 600, activeNightVisits: 500, searches: { active: 400, activeZero: 390, all: 500, allZero: 480 } });
      const [before, activeBefore] = [k("henvisninger").value!, k("aktive_besok").value!];
      withSpike("2026-12-15", spike);
      const pv = view();
      ok(k("henvisninger", pv).value === before - 20 && k("henvisninger", pv).leftOut === 1 && k("aktive_besok", pv).value === activeBefore - 50 && k("sok_uten_treff", pv).value === 0.1 && k("sok_uten_treff", pv).context === "27 av 270 søk", "s9: clicks, visits and searches of the day are left out", [k("henvisninger", pv), k("aktive_besok", pv), k("sok_uten_treff", pv)]);
      const c = ctl("robottopper", pv);
      ok(c.status === "se_paa" && c.numbers.dager === 1 && c.numbers.klikk === 300 && c.text.includes("15. des. (300 klikk, 600 aktive besøk)") && c.text.includes("Dagen er holdt utenfor") && ctl("robottopper").status === "ok", "s10: the control names the day", c);
      ok(ctl("aktive", pv).status === "ok" && ctl("aktive", pv).numbers.besok === k("aktive_besok", pv).value, "s10b: the night control judges the visits the KPI counts", ctl("aktive", pv));
      const n = ctl("klikk", pv).numbers as Record<string, number>;
      ok(n.registrert === n.bekreftet + n.robottopp + n.gjentatt + n.robot + n.uten_sidevisning + n.for_raskt && n.bekreftet === k("henvisninger", pv).value && ctl("klikk", pv).text.endsWith("300 på dager med robottopp."), "s11: every stored click still has one reason", ctl("klikk", pv));
      withSpike("2026-12-15", summary({ ...spike, confirmed: 900 }));
      ok(ctl("klikk", view()).status === "ok" && ctl("klikk", view()).numbers.robottopp === 900, "s11b: clicks on a spike day are not «clicks that cannot be confirmed»", ctl("klikk", view()));
      withSpike("2026-12-15", spike);
      const dt = computeKpiDetail(deps(db), "rfb", "henvisninger", 28, NOW, names);
      const sum = (i: number, of = dt) => (of.sections[i] as { bars: Array<{ value: number }> }).bars.reduce((a, b) => a + b.value, 0);
      ok(sum(0) === n.bekreftet && sum(1) === n.bekreftet && sum(0) + sum(2) === n.registrert, "s12: the lists behind the number leave out the same day", dt.sections);
      const searchDetail = computeKpiDetail(deps(db), "rfb", "sok_uten_treff", 28, NOW, names).sections;
      ok(!JSON.stringify(searchDetail[0]).includes("robotsøk") && (searchDetail[1] as { text: string }).text.startsWith(`${fmtCount(27 * 4 + 480)} av ${fmtCount(27 * 20 + 500)} søk`), "s12b: its searches are not in the list, but still in «all searches in the log»", searchDetail);
      const found = computeFindings(db, pv, NOW, CATALOG).findings;
      ok(found.some((f) => f.key === "robottopper:rfb") && !found.some((f) => ["sok_uten_treff:rfb", "klikk_fra_roboter:rfb"].includes(f.key)), "s13: the spike is a finding, the searches of that day are not", found.map((f) => f.key));
      ok(ctl("robottopper", view(90)).text.includes("7 dager har for få dager før seg til å vurderes"), "s13b: the control says which days nobody can judge", ctl("robottopper", view(90)));
      ok(k("henvisninger", view(7)).leftOutBefore === 1 && k("henvisninger", view(90)).leftOut === 1, "s14: the same day is left out in every period it is in");

      // Searches people did not find are still a finding, without the spike day's.
      for (let day = "2026-12-01"; day <= "2026-12-10"; day = addDays(day, 1)) put("rfb", day, summary({ confirmed: 20, searches: { active: 10, activeZero: 9 } }));
      const zero = computeFindings(db, view(), NOW, CATALOG).findings.find((f) => f.key === "sok_uten_treff:rfb");
      ok(!!zero && eq(zero.evidence, ["«geitost» 27 ganger"]) && zero.detail.startsWith("107 av 270 søk"), "s15: a finding about searches lists only days that count", zero);
      reset(...Array.from({ length: 10 }, (_, i) => addDays("2026-12-01", i)), "2026-12-15");

      // Only the spike day has searches: that is not «few searches», and the finding is not judged.
      const quietDays = Array.from({ length: 28 }, (_, i) => addDays("2026-11-28", i));
      for (const day of quietDays) put("rfb", day, summary({ confirmed: 20, searches: { active: 0, activeZero: 0 } }));
      withSpike("2026-12-15", spike);
      const only = view();
      ok(k("sok_uten_treff", only).value === null && k("sok_uten_treff", only).missing === "Ingen søk utenom dagene med robottopp" && computeFindings(db, only, NOW, CATALOG).unjudged.includes("sok_uten_treff:rfb"), "s16: a period with searches only on the spike day says so", k("sok_uten_treff", only));
      reset(...quietDays);

      // A spike in the period before: the numbers, the percent and the texts agree.
      withSpike("2026-11-10", spike); withSpike("2026-11-11", spike);
      for (const day of quietDays) put("rfb", day, summary({ confirmed: 7 }));
      const pre = k("henvisninger", view());
      ok(pre.value === 196 && pre.previous === 280 && Math.abs(pre.change! + 0.3) < 1e-9 && pre.signal === "darligere" && !pre.leftOut && pre.leftOutBefore === 2, "s17: a spike in the period before: value, the one before and percent agree", pre);
      const fall = computeFindings(db, view(), NOW, CATALOG).findings.find((f) => f.key === "fall_henvisninger:rfb");
      ok(!!fall && fall.detail.startsWith("196 siste periode mot 280 perioden før.") && fall.detail.includes("robottopp"), "s17b: and the finding says days are left out", fall);
      const effect = computeEffect(deps(db), "rfb", "henvisninger", "2026-11-14", NOW)!;
      ok(effect.ready && effect.text.includes("robottopp") && effect.before === 140 && effect.after === 137, "s18: before and after an improvement says it too", effect);
      reset(...quietDays, "2026-11-10", "2026-11-11");
      withSpike("2026-12-15", summary({ ...spike, confirmed: 20, searches: { active: 10, activeZero: 1 } }));
      const shareEffect = computeEffect(deps(db), "rfb", "sok_uten_treff", "2026-12-10", NOW)!;
      ok(shareEffect.text.endsWith("Dager med robottopp er holdt utenfor."), "s18b: a share is not said to be for as many days", shareEffect);
      // 27 days now against 28 before.
      put("rfb", "2026-11-01", summary({ confirmed: 11 }));
      ok(k("henvisninger", view()).previous === Math.round((281 * 27) / 28), "s18c: the period before is a whole number of clicks", k("henvisninger", view()).previous);
      reset("2026-11-01", "2026-12-15");
      // Growth that lasts, from two days before the period after the improvement ends: those two days count.
      for (let day = "2026-12-20"; day <= "2026-12-25"; day = addDays(day, 1)) withSpike(day, summary({ confirmed: 300 }));
      const grown = computeEffect(deps(db), "rfb", "henvisninger", "2026-12-14", NOW)!;
      ok(grown.after === 5 * 20 + 2 * 300 && !grown.text.includes("robottopp"), "s18d: lasting growth that starts two days before the weeks after an improvement end is not cut there", grown);
      reset(...Array.from({ length: 6 }, (_, i) => addDays("2026-12-20", i)));

      // Three days: counted, and never «all fine».
      for (const day of ["2026-12-15", "2026-12-16", "2026-12-17"]) withSpike(day, spike);
      const long = view();
      ok(k("henvisninger", long).leftOut === 0 && k("henvisninger", long).value === 25 * 20 + 900 && ctl("robottopper", long).status === "se_paa" && ctl("robottopper", long).text.includes("Dagene er regnet med") && computeFindings(db, long, NOW, CATALOG).findings.some((f) => f.key === "robottopper:rfb"), "s19: a longer one counts, and the page asks if it is real", ctl("robottopper", long));
      reset("2026-12-15", "2026-12-16", "2026-12-17");

      // The run crosses the edge of the period: value, lists and control agree on every day.
      for (const [edge, days] of [["2026-11-28", 28], ["2026-12-19", 7]] as const) {
        for (const lengthOfRun of [1, 2, 3, 4]) {
          for (let start = -3; start <= 1; start++) {
            const run = Array.from({ length: lengthOfRun }, (_, i) => addDays(edge, start + i));
            for (const day of run) withSpike(day, spike);
            const [a, b] = [view(days), computeKpiDetail(deps(db), "rfb", "henvisninger", days, NOW, names)];
            const good = sum(0, b) === k("henvisninger", a).value && ctl("klikk", a).numbers.bekreftet === k("henvisninger", a).value && sum(0, b) + sum(2, b) === ctl("klikk", a).numbers.registrert;
            if (!good) ok(false, `s20: run of ${lengthOfRun} from day ${start} around ${edge} agrees`, [k("henvisninger", a), sum(0, b)]);
            reset(...run);
          }
        }
      }
      // Uneven days: the answer for a period is the answer from every stored day.
      {
        const own = freshDb();
        let seed = 7;
        const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
        const all: StoredKpiDay[] = [];
        for (let day = "2026-07-01"; day <= "2026-12-25"; day = addDays(day, 1)) {
          const s = summary({ confirmed: Math.floor(rnd() < (all.length % 23 < 4 ? 0.9 : 0.1) ? rnd() * 90 : rnd() * 5), activeVisits: Math.floor(rnd() < 0.08 ? rnd() * 300 : 10 + rnd() * 20) });
          writeKpiDay(own, { day, vertical: "rfb", version: KPI_DAILY_VERSION, summary: s, detail: { humanByHour: [], activeByHour: [], sources: [], entryPages: [], companies: [], zeroTerms: [] } });
          all.push({ day, version: KPI_DAILY_VERSION, summary: s });
        }
        const whole = spikeDays(all);
        let wrong = 0;
        for (let from = "2026-07-01"; from <= "2026-12-18"; from = addDays(from, 1)) {
          const to = addDays(from, 6);
          const part = activityDays(own, "rfb", from, to).spikes;
          for (const key of ["out", "lasting", "unjudged"] as const) if (!eq([...part[key]].sort(), [...whole[key]].filter((d) => d >= from && d <= to).sort())) wrong++;
        }
        ok(wrong === 0 && whole.out.size > 5 && whole.lasting.size > 5, "s20b: a day gets the same answer in every period", [wrong, whole.out.size, whole.lasting.size]);
        // The oldest days the answer can depend on: 29 and 30 days before the period, for the two days just before it.
        const edge = freshDb();
        const vals = [1, ...Array.from({ length: 27 }, (_, i) => (i < 13 ? 1 : 3)), 12, 40, 40, 1, 1, 1, 1, 1];
        vals.forEach((n, i) => writeKpiDay(edge, { day: addDays("2026-11-01", i), vertical: "rfb", version: KPI_DAILY_VERSION, summary: summary({ confirmed: n }), detail: { humanByHour: [], activeByHour: [], sources: [], entryPages: [], companies: [], zeroTerms: [] } }));
        const cut = activityDays(edge, "rfb", "2026-11-30", "2026-12-06").spikes;
        ok(eq([[...cut.out], [...cut.lasting]], [[], ["2026-11-30", "2026-12-01"]]), "s20c: a run that began the day before the period is seen whole", [[...cut.out], [...cut.lasting]]);
        const later = activityDays(edge, "rfb", "2026-12-01", "2026-12-06").spikes;
        ok(eq([[...later.out], [...later.lasting]], [[], ["2026-12-01"]]), "s20d: and one that began two days before", [[...later.out], [...later.lasting]]);
      }
      ok(eq(view().kpis, v.kpis), "s21: the numbers are back where they started");
    }

    // ── (f) Findings ──
    const rules = (view = v, vertical = "rfb") => computeFindings(db, view, NOW, CATALOG).findings.map((f) => { ok(f.key.endsWith(`:${vertical}`) && !!f.title && !!f.suggestion, `f0: ${f.key} is complete`); return f.key.split(":")[0]; });
    ok(eq(rules().sort(), ["assistenter_svarer_ikke", "uten_kontaktvei"]), "f1: a site that does well gets only what is really wrong", rules());
    const dr = rules(dv, "dental");
    ok(["mennesker_er_roboter", "klikk_fra_roboter", "gamle_tall_search_console", "aldri_nevnt_av_ai", "uten_kontaktvei"].every((x) => dr.includes(x)), "f2: robots in the numbers, stale sources and no mentions become findings", dr);
    for (let day = "2026-11-28"; day <= "2026-12-25"; day = addDays(day, 1)) put("rfb", day, summary({ confirmed: 4, searches: { active: 10, activeZero: 5 } }));
    const worse = computeKpiView(deps(db), "rfb", 28, NOW);
    const wf = computeFindings(db, worse, NOW, CATALOG).findings;
    ok(wf.some((f) => f.key === "fall_henvisninger:rfb") && wf.some((f) => f.key === "sok_uten_treff:rfb" && f.evidence[0] === "«geitost» 28 ganger"), "f3: a clear fall and searches without a hit", wf.map((f) => f.key));
    db.prepare("DELETE FROM orders").run();
    const none = computeFindings(db, computeKpiView(deps(db), "rfb", 28, NOW), NOW, CATALOG).findings.find((f) => f.key === "ingen_bestillinger:rfb");
    ok(!!none && none.detail.includes("0 av 5 eiere"), "f4: referrals without orders say how many can take one", none);
    {
      // No numbers is not the same as solved.
      const later = NOW + 40 * 86_400_000;
      const blind = computeFindings(db, computeKpiView(deps(db), "rfb", 28, later), later, CATALOG);
      ok(["fall_henvisninger", "sok_uten_treff", "ingen_bestillinger", "mennesker_er_roboter", "klikk_fra_roboter", "robottopper", "nesten_oeverst_i_google"].every((x) => blind.unjudged.includes(`${x}:rfb`)) && !blind.unjudged.includes("uten_kontaktvei:rfb"), "f4b: a period that is not measured answers nothing", blind.unjudged);
      const sure = computeFindings(db, v, NOW, CATALOG).unjudged;
      ok(!["fall_henvisninger", "tall_ulike", "mennesker_er_roboter", "klikk_fra_roboter", "sok_uten_treff", "ingen_bestillinger", "aldri_nevnt_av_ai"].some((x) => sure.includes(`${x}:rfb`)), "f4c: a measured one does", sure);
      const store = (position: number) => {
        const rows = { query: [{ query: "rett fra bonden", page: "", clicks: 300, impressions: 1000, position: 1 }], page: [], query_page: [{ query: "honning", page: "/honning", clicks: 1, impressions: 400, position }], ai_page: null } as any;
        storeInsights(db, "rettfrabonden.com", "2026-12-14", rows, summarizeInsights("rettfrabonden.com", rows), "2026-12-24T00:00:00Z");
        const run = computeFindings(db, v, NOW, CATALOG);
        return [run.findings.some((x) => x.key === "nesten_oeverst_i_google:rfb"), run.unjudged.includes("nesten_oeverst_i_google:rfb")];
      };
      ok(eq(store(8), [true, false]) && eq(store(1.4), [false, false]), "f4e: a search that is lifted to the top closes the finding");
      const insights = db.prepare("SELECT sql FROM sqlite_master WHERE name = 'search_insights_runs'").get() as { sql: string } | undefined;
      if (insights) db.exec("ALTER TABLE search_insights_runs RENAME TO search_insights_runs_x");
      db.exec("CREATE TABLE search_insights_runs (x)");
      const broken = computeFindings(db, v, NOW, CATALOG);
      ok(broken.errors.length === 1 && broken.unjudged.includes("nesten_oeverst_i_google:rfb"), "f4d: search data that cannot be read is an error, not «nothing to improve»", broken.errors);
      db.exec("DROP TABLE search_insights_runs");
      if (insights) db.exec("ALTER TABLE search_insights_runs_x RENAME TO search_insights_runs");
    }

    const f1: AutoFinding = { key: "x:rfb", vertical: "rfb", kpi: null, severity: "lav", title: "a", detail: "", suggestion: "s", evidence: ["1"] };
    const mine = addImprovement(db, { vertical: "rfb", kpi: null, severity: "hoy", title: "min", detail: "", suggestion: "" }, "2026-12-01");
    syncAutoFindings(db, "rfb", [f1], "2026-12-20");
    const id = readImprovements(db, "rfb").find((i) => i.key === "x:rfb")!.id;
    patchImprovement(db, id, { status: "planlagt", note: "notat" });
    syncAutoFindings(db, "rfb", [{ ...f1, title: "b" }], "2026-12-21");
    const again = readImprovements(db, "rfb").find((i) => i.id === id)!;
    ok(again.title === "b" && again.status === "planlagt" && again.note === "notat" && again.firstSeen === "2026-12-20" && again.lastSeen === "2026-12-21", "f5: the text follows the numbers, the status is Daniel's", again);
    syncAutoFindings(db, "dental", [], "2026-12-22");
    ok(readImprovements(db, "rfb").find((i) => i.id === id)!.resolvedAt === null, "f6: one site's run does not close another's");
    syncAutoFindings(db, "rfb", [], "2026-12-22");
    ok(readImprovements(db, "rfb").find((i) => i.id === id)!.resolvedAt === "2026-12-22" && readImprovements(db, "rfb").find((i) => i.id === mine.id)!.resolvedAt === null, "f7: gone when the numbers no longer show it; a reported one stays");
    syncAutoFindings(db, "rfb", [f1], "2026-12-23");
    ok(readImprovements(db, "rfb").find((i) => i.id === id)!.resolvedAt === null && readImprovements(db).filter((i) => i.key === "x:rfb").length === 1, "f8: the same problem opens again on the same line");
    {
      const { isOpenImprovement } = require("../routes/admin-kpi") as typeof import("../routes/admin-kpi");
      const line = () => readImprovements(db, "rfb").find((i) => i.id === id)!;
      syncAutoFindings(db, "rfb", [], "2026-12-23", ["x:rfb"]);
      ok(line().resolvedAt === null && line().lastSeen === "2026-12-23", "f8b: a finding the numbers could not judge stays open");
      patchImprovement(db, id, { status: "satt_i_drift", shippedOn: "2026-12-23" });
      syncAutoFindings(db, "rfb", [f1], "2026-12-24");
      ok(line().returnedOn === null && !isOpenImprovement(line()), "f8c: shipped and not yet gone from the numbers is not a new problem", line());
      syncAutoFindings(db, "rfb", [], "2026-12-25");
      syncAutoFindings(db, "rfb", [f1], "2026-12-26");
      ok(line().returnedOn === "2026-12-26" && line().status === "satt_i_drift" && isOpenImprovement(line()), "f8d: shipped, gone and then back is open again", line());
      patchImprovement(db, id, { status: "satt_i_drift", shippedOn: "2026-12-23", note: "ser på det" });
      ok(line().returnedOn === "2026-12-26" && line().note === "ser på det" && isOpenImprovement(line()), "f8e: a note does not answer it", line());
      patchImprovement(db, id, { status: "satt_i_drift", shippedOn: "2026-12-26" });
      ok(!isOpenImprovement(line()), "f8f: a new day in production does");
    }
    refreshSnapshotsAndFindings(db, NOW, deps(db));
    ok((db.prepare("SELECT value FROM kpi_snapshots WHERE day = '2026-12-26' AND vertical = 'rfb' AND metric = 'kontaktandel'").get() as { value: number }).value === 0.9 && readImprovements(db, "dental").some((i) => i.key === "mennesker_er_roboter:dental" && i.origin === "auto"), "f9: the job stores the catalogue numbers and the findings for each site");
    const failedSites = refreshSnapshotsAndFindings(db, NOW, { ...deps(db), catalog: (x) => { if (x === "rfb") throw new Error("nede"); return CATALOG; } });
    ok(eq(failedSites, [{ vertical: "rfb", message: "nede" }]), "f10: a failure is reported with its site, not hidden", failedSites);

    // ── (g) Before and after ──
    for (let day = "2026-11-28"; day <= "2026-12-25"; day = addDays(day, 1)) put("rfb", day, summary({ confirmed: day > "2026-12-10" ? 30 : day === "2026-12-10" ? 999 : 10 }));
    const eff = computeEffect(deps(db), "rfb", "henvisninger", "2026-12-10", NOW)!;
    ok(eff.ready && eff.before === 140 && eff.after === 420 && eff.signal === "bedre", "g1: two whole weeks on each side, without the day itself", eff);
    const soon = computeEffect(deps(db), "rfb", "henvisninger", "2026-12-22", NOW)!;
    ok(!soon.ready && soon.text.includes("30. des"), "g2: too early says when", soon);
    const g = computeEffect(deps(db), "rfb", "google_klikk", "2026-11-18", NOW)!;
    ok(g.ready && g.before === 400 && g.after === 800, "g3: whole Google weeks, without the week it went live", g);
    const g2 = computeEffect(deps(db), "rfb", "google_klikk", "2026-12-03", NOW)!;
    ok(g2.ready && g2.signal === null && g2.text.includes("2 uker på hver side") && g2.text.includes("For få uker"), "g3b: two weeks are shown without a verdict", g2);
    // Measured from 1 December: three weeks after, one and a half before. The largest whole number on both sides counts.
    const few = computeEffect(deps(db), "dental", "henvisninger", addDays(CLICKS_COUNTED_SINCE.dental!, 10), NOW)!;
    ok(few.ready && few.text.includes("(1 uke på hver side)"), "g3c: more weeks after than before does not take the comparison away", few);
    db.prepare("DELETE FROM search_console_weekly WHERE domain = 'rettfrabonden.com' AND source = 'gsc' AND week = '2026-12-07'").run();
    const holed = computeEffect(deps(db), "rfb", "google_klikk", "2026-11-18", NOW)!;
    ok(holed.ready && holed.text.includes("2 uker på hver side") && holed.before === 200 && holed.after === 400, "g3d: a missing week shortens it to the whole weeks before the hole", holed);
    const t1 = Date.now();
    ok(!computeEffect(deps(db), "rfb", "henvisninger", "0001-01-01", NOW)!.ready && Date.now() - t1 < 500, "g3e: a day far back costs nothing", Date.now() - t1);
    ok(computeEffect(deps(db), "rfb", "profiler", "2026-12-10", NOW) === null && computeEffect(deps(db), "dental", "bestillinger", "2026-12-10", NOW) === null, "g4: no effect for state numbers or another site's KPI");
    ok(!computeEffect(deps(db), "rfb", "henvisninger", "2026-10-31", NOW)!.ready, "g5: no comparison with days that were never measured");

    setTarget(db, "rfb", "henvisninger", 600, "mål");
    setTarget(db, "rfb", "henvisninger", 700, null);
    ok(readTargets(db, "rfb").get("henvisninger")?.value === 700 && readTargets(db, "dental").size === 0, "g6: the newest target counts, per site");
    setTarget(db, "rfb", "henvisninger", null, null);
    ok(readTargets(db, "rfb").size === 0 && (db.prepare("SELECT COUNT(*) AS n FROM kpi_targets").get() as { n: number }).n === 3, "g7: a removed target is gone, its history is kept");

    // ── (h) The API ──
    const prevDb = quiet(() => { try { return initMod.getDb(); } catch { return null; } });
    const prevKey = process.env.ADMIN_KEY;
    const prevExp = process.env.ENABLE_EXPERIENCES;
    const prevDental = process.env.ENABLE_DENTAL;
    initMod.__setDbForTesting(db as any);
    process.env.ADMIN_KEY = "kpi-test-key";
    delete process.env.ENABLE_EXPERIENCES;
    delete process.env.ENABLE_DENTAL;
    const app = express();
    app.use(express.json());
    app.use("/admin/analytics/kpi", (require("../routes/admin-kpi") as typeof import("../routes/admin-kpi")).default);
    const server = http.createServer(app);
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const port = (server.address() as { port: number }).port;
    const call = (method: string, path: string, o: { body?: unknown; host?: string; key?: string | null } = {}) => new Promise<{ status: number; body: any }>((resolve, reject) => {
      const req = http.request({
        host: "127.0.0.1", port, method, path: `/admin/analytics/kpi${path}`,
        headers: { host: o.host ?? "rettfrabonden.com", ...(o.key === null ? {} : { "x-admin-key": o.key ?? "kpi-test-key" }), "content-type": "application/json" },
      }, (res) => {
        let s = "";
        res.on("data", (c) => (s += c));
        res.on("end", () => { try { resolve({ status: res.statusCode!, body: JSON.parse(s) }); } catch { resolve({ status: res.statusCode!, body: s }); } });
      });
      req.on("error", reject);
      if (o.body !== undefined) req.write(JSON.stringify(o.body));
      req.end();
    });
    try {
      for (const [m, p] of [["GET", ""], ["GET", "/registry"], ["GET", "/detail?vertical=rfb&kpi=henvisninger"], ["GET", "/improvements"], ["POST", "/improvements"], ["PATCH", "/improvements/1"], ["POST", "/targets"]] as const) {
        const [a, b] = [await call(m, p, { key: null }), await call(m, p, { key: "feil" })];
        ok(a.status === 401 && b.status === 401, `h1: ${m} ${p || "/"} needs the key`, [a.status, b.status]);
      }
      const all = await call("GET", "");
      ok(all.status === 200 && eq(all.body.sites.map((s: any) => s.vertical), KPI_VERTICALS) && all.body.days === 28 && all.body.sites[0].improvements.length > 0, "h2: all three sites with their open improvements", all.body?.error);
      ok((await call("GET", "?vertical=rfb&days=7")).body.sites.length === 1 && (await call("GET", "?days=8")).status === 400 && (await call("GET", "?vertical=alle")).status === 400, "h3: one site, known periods only");
      const locked = await call("GET", "?vertical=rfb", { host: "finn-tannlege.com" });
      const lockedList = await call("GET", "/improvements", { host: "opplevagent.no" });
      ok(eq(locked.body.sites.map((s: any) => s.vertical), ["dental"]) && lockedList.body.improvements.every((i: any) => i.vertical === "experiences"), "h4: a site's own address only gives that site");
      const rfbId = all.body.sites[0].improvements[0].id;
      ok((await call("PATCH", `/improvements/${rfbId}`, { host: "finn-tannlege.com", body: { status: "avvist" } })).status === 404 && (await call("POST", "/targets", { host: "finn-tannlege.com", body: { vertical: "rfb", kpi: "henvisninger", target: 1 } })).status === 400, "h5: nor can it change another's");
      const det = await call("GET", "/detail?vertical=rfb&kpi=henvisninger");
      ok(det.status === 200 && det.body.sections.length > 0 && (await call("GET", "/detail?vertical=dental&kpi=bestillinger")).status === 400 && (await call("GET", "/detail?kpi=henvisninger")).status === 400, "h6: details for a KPI the site has");
      const bad = [{}, { vertical: "rfb" }, { vertical: "rfb", title: "x".repeat(161) }, { vertical: "rfb", title: "x", kpi: "nei" }, { vertical: "rfb", title: "x", severity: "x" }, { vertical: "rfb", title: "x", status: "avvist" }, { vertical: "rfb", title: { a: 1 } }];
      const st = await Promise.all(bad.map((b) => call("POST", "/improvements", { body: b })));
      ok(st.every((r) => r.status === 400), "h7: a report is checked", st.map((r) => r.status));
      const made = await call("POST", "/improvements", { body: { vertical: "rfb", kpi: "henvisninger", title: "Tydeligere knapp", suggestion: "Flytt den opp" } });
      ok(made.status === 201 && made.body.origin === "manuell" && made.body.status === "ny" && made.body.severity === "middels", "h8: a report becomes a line in the list", made.body);
      const path = `/improvements/${made.body.id}`;
      const shipped = await call("PATCH", path, { body: { status: "satt_i_drift", shippedOn: "2026-12-10", link: "slookisen/lokal#1" } });
      ok(shipped.body.shippedOn === "2026-12-10" && shipped.body.effect !== null && shipped.body.link === "slookisen/lokal#1", "h9: shipped with a day gives before and after", shipped.body);
      const back = await call("PATCH", path, { body: { status: "i_arbeid" } });
      ok(back.body.shippedOn === null && back.body.effect === null, "h10: back to work removes the day", back.body);
      const today = await call("PATCH", path, { body: { status: "satt_i_drift" } });
      ok(today.body.shippedOn === new Date().toISOString().slice(0, 10), "h11: no day given means today", today.body.shippedOn);
      ok((await call("PATCH", path, { body: { shippedOn: "2999-01-01" } })).status === 400 && (await call("PATCH", path, { body: { status: "ferdig" } })).status === 400 && (await call("PATCH", path, { body: { title: "x" } })).status === 400 && (await call("PATCH", "/improvements/999999", { body: {} })).status === 404 && (await call("PATCH", path, { body: { status: "ny", shippedOn: "2026-12-10" } })).status === 400, "h12: a change is checked");
      const badDays = await Promise.all(["0000-01-01", "0001-01-01", "2025-12-31", "2026-02-31", "2026-13-01", 20261210].map((shippedOn) => call("PATCH", path, { body: { status: "satt_i_drift", shippedOn } })));
      ok(badDays.every((r) => r.status === 400) && (await call("GET", "/improvements?vertical=rfb")).body.improvements.find((i: any) => i.id === made.body.id).shippedOn === new Date().toISOString().slice(0, 10), "h12b: a day that does not exist or is from before the sites is refused and not stored", badDays.map((r) => r.status));
      ok((await call("GET", "?vertical=rfb")).body.sites[0].improvements.every((i: any) => i.id !== made.body.id) && (await call("GET", "?vertical=rfb")).body.sites[0].shipped.some((i: any) => i.id === made.body.id), "h13: a shipped one leaves the open list and is marked on the chart");
      const t = await call("POST", "/targets", { body: { vertical: "rfb", kpi: "henvisninger", target: 900, note: "før sommeren" } });
      ok(t.status === 201 && (await call("GET", "?vertical=rfb")).body.sites[0].kpis.find((x: any) => x.key === "henvisninger").target.value === 900, "h14: a target is shown on its KPI");
      const badT = await Promise.all([{ target: -1 }, { target: "5" }, {}, { target: 2, kpi: "kontaktbare" }].map((b) => call("POST", "/targets", { body: { vertical: "rfb", kpi: "henvisninger", ...b } })));
      ok(badT.every((r) => r.status === 400), "h15: a target is checked", badT.map((r) => r.status));
      await runKpiJob({ db, nowMs: NOW, after: () => [{ vertical: "rfb", message: "hemmelig rfb" }, { vertical: "dental", message: "egen feil" }, { vertical: null, message: "SQLITE noe" }] });
      const jobOf = async (host?: string) => (await call("GET", "", { host })).body.job.lastRun;
      const [own, other, everyone] = [await jobOf("finn-tannlege.com"), await jobOf("opplevagent.no"), await jobOf()];
      ok(eq(own.errors, ["egen feil", "et felles steg feilet"]) && eq(other.errors, ["et felles steg feilet"]) && everyone.errors.length === 3 && !/rfb|planned|computed/.test(JSON.stringify([own, other])), "h17: a site's own address says nothing about the other sites' errors", [own, other, everyone]);
      const reg = await call("GET", "/registry");
      ok(reg.body.kpis.length === KPI_REGISTRY.length && reg.body.sites.length === 3, "h16: the list with definitions");
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
      if (prevDb) initMod.__setDbForTesting(prevDb as any);
      for (const [name, val] of [["ADMIN_KEY", prevKey], ["ENABLE_EXPERIENCES", prevExp], ["ENABLE_DENTAL", prevDental]] as const) {
        if (val === undefined) delete process.env[name]; else process.env[name] = val;
      }
    }
    db.close();
  }

  // ── (i) The list ───────────────────────────────────────────────────
  ok(eq(KPI_RFB_TEST_ORIGINS, RFB_TEST_ORIGINS) && KPI_RFB_LEGACY_TEST_AGENT_ID === RFB_LEGACY_TEST_AGENT_ID, "i1: the same test producers as /admin/ordre");
  ok(new Set(KPI_REGISTRY.map((x) => x.key)).size === KPI_REGISTRY.length && KPI_REGISTRY.every((x) => x.definition && x.source && x.limit && KPI_GROUPS.some((g) => g.key === x.group)), "i2: every KPI says what it is, where it comes from and what it cannot tell");
  ok(KPI_VERTICALS.every((x) => { const h = kpisFor(x).filter((y) => y.tier === "hoved").length; return h >= 4 && h <= 8; }), "i3: four to eight main numbers per site");
  {
    const row = (x: Partial<KpiRow>) => ({ unit: "antall", rhythm: "daglig", better: "opp", value: 100, period: { from: "", to: "", measured: 28, expected: 28, unit: "dager" }, ...x }) as KpiRow;
    const t = (value: number) => ({ value, note: null, setAt: "2026-12-01" }) as any;
    ok(targetMet(row({}), t(100), 28) === true && targetMet(row({}), t(101), 28) === false && targetMet(row({ better: "ned" }), t(100), 28) === true && targetMet(row({ better: "ned" }), t(99), 28) === false, "i4: reached means at or past the target, in the KPI's own direction");
    ok(targetMet(row({}), t(100), 7) === null && targetMet(row({}), t(100), 90) === null && targetMet(row({ period: { from: "", to: "", measured: 27, expected: 28, unit: "dager" } }), t(100), 28) === null, "i5: a count's target is for 28 whole days, never judged on other periods or with days missing");
    ok(targetMet(row({ unit: "andel", value: 0.2 }), t(0.1), 7) === true && targetMet(row({ rhythm: "naa" }), t(100), 7) === true && targetMet(row({ value: null }), t(1), 28) === null && targetMet(row({}), null, 28) === null, "i6: a share or a current number holds for any period; no number or no target, no verdict");
  }

  // ── (j) Contact routes over the catalogue's own rows ─────────────────
  {
    const env = { DENTAL_DB_PATH: process.env.DENTAL_DB_PATH, EXPERIENCES_DB_PATH: process.env.EXPERIENCES_DB_PATH, ENABLE_DENTAL: process.env.ENABLE_DENTAL, ENABLE_EXPERIENCES: process.env.ENABLE_EXPERIENCES };
    Object.assign(process.env, { DENTAL_DB_PATH: ":memory:", EXPERIENCES_DB_PATH: ":memory:", ENABLE_DENTAL: "1", ENABLE_EXPERIENCES: "1" });
    const restore = (require("../../tests/module-cache") as typeof import("../../tests/module-cache"))
      .swapOutModules(["../database/db-factory", "./dental-store", "./experience-store", "./honest-count", "./kpi-catalog"].map((m) => require.resolve(m)));
    let factory: typeof import("../database/db-factory") | null = null;
    const [log, err] = [console.log, console.error];
    console.log = console.error = () => {};
    let dental: CatalogNumbers | null = null;
    let exp: CatalogNumbers | null = null;
    try {
      factory = require("../database/db-factory") as typeof import("../database/db-factory");
      const dentalStore = require("./dental-store") as typeof import("./dental-store");
      const expStore = require("./experience-store") as typeof import("./experience-store");
      const clinic = (n: number, more: object) => dentalStore.createDentalAgent({ navn: `Klinikk ${n} Tannlege AS`, org_nr: `91880019${n}`, poststed: "OSLO", fylke: "Oslo", adresse: `Storgata ${n}`, ...more } as any);
      const ids = [clinic(0, { telefon: "22110090", hjemmeside: "https://en.example.no" }), clinic(1, { epost: "post@to.example.no" }), clinic(2, {}), clinic(3, { telefon: "22110093" })];
      const ddb = factory.getDb("dental");
      ddb.prepare("UPDATE dental_agents SET telefon = NULL, mobil = NULL, hjemmeside = '  ' WHERE id = ?").run(ids[2]);
      ddb.prepare("UPDATE dental_agents SET verification_status = 'rejected' WHERE id = ?").run(ids[3]);
      const prov = (navn: string, more: object) => expStore.createProvider({ navn, fylke: "Troms", kommune: "Tromsø", brreg_verified: 1, brreg_active: 1, verification_status: "verified", ...more } as any);
      const experience = (title: string, provider_id: string, more: object = {}) => expStore.createExperience({ title, provider_id, provider_match_status: "matched", kommune: "Tromsø", fylke: "Troms", verification_status: "verified", confidence: "high", ...more } as any);
      const withSite = prov("Nordlys AS", { hjemmeside: "https://nordlys.example.no" });
      const bare = prov("Uten Kontakt AS", {});
      experience("Hvalsafari i Tromsø", withSite);
      experience("Nordlysjakt i Tromsø", bare, { booking_url: "https://book.example.no/x" });
      experience("Skitur i Tromsø", bare);
      experience("Ikke godkjent tur", withSite, { verification_status: "needs_review" });
      const catalog = require("./kpi-catalog") as typeof import("./kpi-catalog");
      dental = catalog.readCatalogNumbers("dental");
      exp = catalog.readCatalogNumbers("experiences");
    } finally {
      [console.log, console.error] = [log, err];
      try { factory?.__resetDbFactoryForTesting(); } catch { /* closed */ }
      restore();
      for (const [k, v] of Object.entries(env)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    }
    ok(dental?.profiler === 3 && dental.kontaktbare === 2 && dental.medTelefon === 1 && dental.medEpost === 1 && dental.medNettside === 1 && dental.eiere === null, "j1: clinics that can be contacted, over the published clinics; blanks are not a contact route", dental);
    ok(exp?.profiler === 3 && exp.kontaktbare === 2 && exp.medNettside === 1 && exp.medBooking === 1, "j2: the same for experiences, with the provider's contact and the booking link", exp);
  }

  // ── (k) The page and the job ─────────────────────────────────────────
  {
    const html = fs.readFileSync(path.join(__dirname, "../public/admin-dashboard.html"), "utf8");
    const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((x) => x[1]);
    ok(scripts.length === 2 && scripts[0].includes("var KPI = (function") && scripts[1].includes("renderAiClicks"), "k1: one page, the KPI script first and the traffic script last", scripts.length);
    ok(!/innerHTML|insertAdjacentHTML|outerHTML|document\.write/.test(scripts[0]), "k2: names and notes from the database are never read as HTML");
    ok(["oversikt", "forbedringer", "tallkontroll", "kpiliste", "trafikk"].every((v) => html.includes(`data-view="${v}"`)) && /id="trafficView"[^>]*hidden/.test(html), "k3: every view has a tab and the traffic waits behind its own");
    ok(/function doLogout\(\)[\s\S]{0,900}dialog\[open\][\s\S]{0,200}btn\.disabled = false/.test(scripts[1]), "k3b: logging out closes an open box and makes the login button work again");
    const index = fs.readFileSync(path.join(__dirname, "../index.ts"), "utf8");
    ok(index.indexOf('app.use("/admin/analytics/kpi"') > 0 && index.indexOf('app.use("/admin/analytics/kpi"') < index.search(/app\.use\("\/admin\/analytics",/) && index.includes("startKpiScheduler("), "k4: the API comes before the analytics router and the job is started");
    {
      const src = scripts[0].slice(scripts[0].indexOf("function changeNode("), scripts[0].indexOf("const partly ="));
      const h = (_t: string, _a: unknown, ...kids: unknown[]): string => kids.flat().filter((x) => x !== null && x !== undefined).join("");
      const changeNode = new Function("h", "changeText", "fmt", "SMALL", `${src}; return changeNode;`)(h, () => "+5 prosentpoeng", () => "10 %", 20) as (k: unknown, long: boolean) => string;
      const row = (signal: string | null, comparison: string) => changeNode({ value: 0.15, previous: 0.1, change: 0.05, unit: "andel", rhythm: "dag", signal, comparison, period: { unit: "dager", expected: 28 } }, true);
      ok(row("uklar", "For få tall til å si om endringen er tydelig") === "+5 prosentpoeng mot de 28 dagene før (10 %). For få tall til å si om endringen er tydelig."
        && row("uklar", "Innenfor vanlige svingninger").endsWith("(10 %). Innenfor vanlige svingninger.") && row("bedre", "Tydelig endring").endsWith("(10 %) · ▲ Bedre"), "k6: the sentence on the page says what the comparison says, and nothing against it", row("uklar", "For få tall til å si om endringen er tydelig"));
    }
    {
      const src = scripts[0].slice(scripts[0].indexOf("const spikes ="), scripts[0].indexOf("const targetWord ="));
      const { partly, noNumber } = new Function(`${src}; return { partly, noNumber };`)() as { partly: (k: object) => string | null; noNumber: (p: object) => string };
      const k = (measured: number, leftOut?: number, leftOutBefore?: number) => partly({ rhythm: "dag", period: { measured, expected: 28, unit: "dager" }, leftOut, leftOutBefore });
      ok(k(28) === null && k(28, 0, 0) === null && k(28, 1) === "Uten 1 dag med robottopp" && k(28, 2, 1) === "Uten 2 dager med robottopp, og 1 i perioden før" && k(28, 0, 4) === "Uten 4 dager med robottopp i perioden før" && k(20, 2) === "Målt 20 av 28 dager · Uten 2 dager med robottopp",
        "k7: the page says how many days are left out, on which side", [k(28, 2, 1), k(28, 0, 4), k(20, 2)]);
      ok(noNumber({ t: "x", v: null, out: true }) !== noNumber({ t: "x", v: null }) && /function row\([\s\S]{0,500}k\.period \? "Ingen tall" : "Ikke målt"[\s\S]{0,300}partly\(k\)/.test(scripts[0]) && scripts[0].includes("gaps: pts.map(noNumber)"), "k7b: a day left out is not «not measured», in the chart, the table and the rows");
    }
    ok(/^KPI_DASHBOARD_JOB_DISABLED=1$/m.test(fs.readFileSync(path.join(__dirname, "../../testmiljo.env"), "utf8")), "k5: the job is off in the test environment");
  }
  return { passed, failed, failures };
}

if (require.main === module) {
  runKpiTests({ log: true }).then((r) => {
    console.log(`\nkpi: ${r.passed} passed, ${r.failed} failed`);
    process.exit(r.failed ? 1 : 0);
  });
}
