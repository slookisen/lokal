/**
 * Crawler and bot page views are raw for 30 days, people and AI search for 60
 * (dev-request 2026-12-24-sidevisninger-raadata-30-dager, choice A): every reader
 * gives the same numbers before and after the prune, also part-way through it.
 *
 * Standalone: npx tsx src/services/bot-view-prune.test.ts
 * In the gate: called from runAutoPruneRollupTests (analytics-auto-prune-rollup.test.ts).
 */
import Database from "better-sqlite3";
import { sessionIdFor } from "./analytics-service";
import { computeTrafficReport, type TrafficReport } from "./traffic-report";
import { computeUmbrellaTraffic } from "./admin-stats-compute";
import { computeTrafficStats } from "./traffic-stats-compute";
import { computeHistoryView, firstCompleteRawDay, planHistoryItems } from "./traffic-history-compute";
import { ensureTrafficHistoryForDaySync, readStoredHistoryRows, runTrafficHistoryJob } from "./traffic-history";
import { computeAgentStats } from "./agent-stats-compute";
import { cutoffIsoFor, readPathViewGroups } from "./owner-stats-service";
import { getPrunedPageViewCount } from "./analytics-rollup-reads";
import { pageViewRollupSql, rollupAndPrunePageViews, rollupAndPrunePageViewsAsync } from "./retention-service";
import { clientClassForUA } from "./traffic-classifier";
import { getBotRetentionDays, isPrunableBotRow, readBotDeletePending, readBotFloor, readPrunedSelgerOpens } from "./bot-view-retention";
import {
  inBotPruneWindow, pruneBotViewsSteps, resetBotPruneTickForTests, runBotPruneTick, shouldRunBotPrune, type BotPruneResult,
} from "./bot-view-prune";

const DAY = 86_400_000;
const UA = {
  person: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/138.0 Safari/537.36",
  phone: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Safari/604.1",
  aiSearch: "Mozilla/5.0; compatible; ChatGPT-User/1.0; +https://openai.com/bot",
  exa: "Mozilla/5.0 (compatible; ExaSearchBot/1.0)",
  gpt: "Mozilla/5.0; compatible; GPTBot/1.2",
  google: "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)",
  semrush: "Mozilla/5.0 (compatible; SemrushBot/7~bl)",
  facebook: "facebookexternalhit/1.1",
  odd: "SomeRandomBot/0.1",
  curl: "curl/8.4.0",
  scanner: "Mozilla/5.0 (Windows NT 10.0) AppleWebKit/537.36 Chrome/78.0 Safari/537.36",
};

export async function runBotViewPruneTests(opts: { log?: boolean } = {}): Promise<{ passed: number; failed: number; failures: string[] }> {
  let passed = 0;
  const failures: string[] = [];
  const eq = (actual: unknown, expected: unknown, label: string) => {
    const a = JSON.stringify(actual), e = JSON.stringify(expected);
    if (a === e) { passed++; if (opts.log) console.log(`  ok ${label}`); }
    else { failures.push(`✗ ${label}\n    expected: ${e?.slice(0, 900)}\n    actual:   ${a?.slice(0, 900)}`); if (opts.log) console.log("  " + failures[failures.length - 1]); }
  };
  const ok = (c: boolean, label: string) => eq(c, true, label);

  const { __setDbForTesting, __initSchemaForTesting, getDb } = require("../database/init") as typeof import("../database/init");
  const prevDb = (() => { try { return getDb(); } catch { return undefined; } })();
  const prevEnv = { full: process.env.RFB_AUTO_PRUNE_DAYS, bot: process.env.RFB_BOT_PRUNE_DAYS, hist: process.env.TRAFFIC_HISTORY_DISABLED };
  delete process.env.RFB_AUTO_PRUNE_DAYS; delete process.env.RFB_BOT_PRUNE_DAYS; delete process.env.TRAFFIC_HISTORY_DISABLED;

  // Midnight today: a 60-day window then starts at a day boundary.
  const now = Math.floor(Date.now() / DAY) * DAY;
  const dayStr = (ago: number) => new Date(now - ago * DAY).toISOString().slice(0, 10);

  const open = () => {
    const db = new Database(":memory:");
    __setDbForTesting(db as any);
    __initSchemaForTesting(db as any);
    return db;
  };
  const seed = (db: Database.Database) => {
    db.exec("DELETE FROM analytics_page_views; DELETE FROM traffic_history; DELETE FROM boot_job_state;");
    const ins = db.prepare(`INSERT INTO analytics_page_views
      (path, referrer, source, session_id, is_owner, status_code, vertical_id, client_class, utm_source, created_at) VALUES (?, ?, 'direct', ?, ?, ?, ?, ?, ?, ?)`);
    const add = (ago: number, time: string, ip: string, ua: string, path: string, o: { site?: string; status?: number | null; owner?: number; cls?: string | null; sid?: string | null; ref?: string; utm?: string } = {}) =>
      ins.run(path, o.ref ?? null, o.sid === undefined ? sessionIdFor(ip, ua) : o.sid, o.owner ?? 0, o.status === undefined ? 200 : o.status, o.site ?? "rfb",
        o.cls === undefined ? clientClassForUA(ua) : o.cls, o.utm ?? null, `${dayStr(ago)} ${time}`);
    for (let d = 60; d >= 1; d--) {
      add(d, "00:00:30", `n${d}`, UA.person, "/"); // the oldest raw row stays a person's, as in prod
      for (let i = 0; i < 4 + (d % 3); i++) add(d, `0${i + 1}:10:00`, "e1", UA.exa, `/produsent/gard-${(d + i) % 7}`);
      add(d, "10:00:00", "e2", UA.gpt, "/oslo");
      add(d, "10:20:00", "e2", UA.gpt, "/bergen");
      add(d, "11:00:00", `g${d % 5}`, UA.google, "/");
      add(d, "11:00:30", `g${d % 5}`, UA.google, "/gammel", { status: 301 });
      add(d, "11:01:00", "g9", UA.google, "/bilde.png");
      add(d, "12:00:00", "s1", UA.semrush, "/produsent/gard-1", { site: d % 2 ? "dental" : "rfb" });
      // One client on two sites within the same visit.
      add(d, "13:00:00", "f1", UA.facebook, "/", { site: "rfb" });
      add(d, "13:10:00", "f1", UA.facebook, "/", { site: "experiences" });
      add(d, "13:20:00", "f1", UA.facebook, "/a", { site: "rfb" });
      // Two visits on one site joined to one by a view on another.
      add(d, "20:00:00", "f2", UA.facebook, "/", { site: "rfb" });
      add(d, "20:25:00", "f2", UA.facebook, "/", { site: "dental" });
      add(d, "20:50:00", "f2", UA.facebook, "/b", { site: "rfb" });
      // The claim funnel's opens: a link preview and a person (no status, as trackSelgerHtmlOpen).
      if (d === 40 || d === 60) add(d, "09:00:00", "f3", UA.facebook, `/selger.html?agent=bot${d}`, { status: null });
      if (d === 40) add(d, "09:30:00", "p77", UA.person, "/selger.html?agent=person", { status: null });
      // A visit that runs over midnight.
      add(d, "00:05:00", "o1", UA.odd, "/natt"); add(d, "23:50:00", "o1", UA.odd, "/natt");
      add(d, "14:00:00", `p${d}`, UA.person, "/produsent/gard-1", { ref: "https://www.google.com/" });
      add(d, "15:00:00", `p${d % 4}`, UA.phone, "/oslo", { utm: "nyhetsbrev" });
      add(d, "16:00:00", "a1", UA.aiSearch, "/produsent/gard-1");
      add(d, "17:00:00", "c1", UA.curl, "/oslo"); add(d, "17:30:00", "x1", UA.scanner, "/oslo");
      add(d, "18:00:00", "own", UA.google, "/oslo", { owner: 1 });
      add(d, "19:00:00", "", "", "/ukjent", { sid: null, cls: null });
    }
    const agent = db.prepare("INSERT INTO agents (id, name, description, provider, contact_email, url, role, api_key, is_active, umbrella_type) VALUES (?, ?, 'd', 'p', 'x@example.test', 'u', 'producer', ?, 1, ?)");
    if (!(db.prepare("SELECT 1 FROM agents WHERE id = 'gard1'").get())) {
      agent.run("gard1", "Gard 1", "k1", null);
      agent.run("nett", "Nettet", "k2", "market_network");
      db.prepare("INSERT INTO agent_affiliations (producer_id, umbrella_id, status, source) VALUES ('gard1', 'nett', 'active', 'admin')").run();
    }
  };
  /** Everything the readers show, without the two fields that are null for summed bot days and the raw UA samples. */
  const strip = (r: TrafficReport) => ({
    ...r,
    otherUaSamples: undefined,
    topPages: r.topPages.map((p) => ({ ...p, visitors: null })),
    recentSessions: r.recentSessions.map((s) => ({ ...s, uniquePages: s.group === "human" ? s.uniquePages : null })),
    busiestSessions: r.busiestSessions.map((s) => ({ ...s, uniquePages: s.group === "human" ? s.uniquePages : null })),
  });
  const snapshot = (db: Database.Database) => ({
    reports: [undefined, "rfb", "dental", "experiences"].map((v) => strip(computeTrafficReport(db, 1440, v as any, now))),
    month: strip(computeTrafficReport(db, 720, undefined, now)),
    odd: computeTrafficReport(db, 45 * 24, undefined, now, { detail: false }).groups,
    publicStats: computeTrafficStats(db, "rfb", 60, now),
    umbrella: computeUmbrellaTraffic(db, 1440, now),
    agent: computeAgentStats(db, "gard1", "/produsent/gard-1", now),
    owner: readPathViewGroups(db, "/produsent/gard-1", cutoffIsoFor(60, now)).filter((g) => g.cls === "human" || g.cls === "ai_search"),
    history: computeHistoryView(db, null, "all", now),
    opens: funnelOpens(db),
  });
  // The route's own read: raw rows of any client, plus the bots' older ones.
  const funnelOpens = (db: Database.Database) => [...new Set([
    ...(db.prepare("SELECT path FROM analytics_page_views WHERE path LIKE '/selger.html?%'").all() as Array<{ path: string }>).map((r) => r.path),
    ...readPrunedSelgerOpens(db, 90, now),
  ])].sort();
  const compare = (after: ReturnType<typeof snapshot>, before: ReturnType<typeof snapshot>, label: string) => {
    for (const k of Object.keys(before) as Array<keyof typeof before>) eq(after[k], before[k], `${label}: ${k}`);
  };
  const run = (db: Database.Database, o: { maxDays?: number; steps?: number } = {}): BotPruneResult | null => {
    const gen = pruneBotViewsSteps(db, { nowMs: now, maxDays: o.maxDays ?? 100, chunkSize: 7, rollupSql: pageViewRollupSql as any });
    let r = gen.next();
    for (let i = 1; !r.done; i++) { if (o.steps && i >= o.steps) return null; r = gen.next(); }
    return r.value;
  };
  const ROLLUPS = ["page_view_daily", "sessions_daily", "page_view_utm_daily", "page_view_ai_agent_daily"];
  const rollups = (db: Database.Database) => ROLLUPS.map((t) => db.prepare(`SELECT * FROM ${t}`).all().map((r) => JSON.stringify(r)).sort());

  try {
    // ── What may be deleted ──
    const sid = (ua: string) => sessionIdFor("ip", ua);
    for (const k of ["exa", "gpt", "google", "semrush", "facebook", "odd"] as const) ok(isPrunableBotRow(sid(UA[k]), clientClassForUA(UA[k]), 0), `prunable: ${k}`);
    for (const k of ["person", "phone", "aiSearch", "curl", "scanner"] as const) ok(!isPrunableBotRow(sid(UA[k]), clientClassForUA(UA[k]), 0), `kept: ${k}`);
    ok(!isPrunableBotRow(null, null, 0) && !isPrunableBotRow("abc:", null, null), "kept: a row of unknown class");
    ok(isPrunableBotRow("abc:", "other_bot", 0), "prunable: an empty user agent stored as other_bot");
    ok(!isPrunableBotRow(sid(UA.google), "search_engine", 1), "kept: owner rows");

    // ── The limit ──
    eq(getBotRetentionDays(), 30, "limit: 30 days by default");
    process.env.RFB_BOT_PRUNE_DAYS = "7"; eq(getBotRetentionDays(), 30, "limit: never under 30");
    process.env.RFB_BOT_PRUNE_DAYS = "90"; eq(getBotRetentionDays(), 60, "limit: never over the full window");
    process.env.RFB_BOT_PRUNE_DAYS = "60";
    let db = open(); seed(db);
    const rowsBefore = (db.prepare("SELECT COUNT(*) AS c FROM analytics_page_views").get() as any).c;
    eq(run(db)?.daysPruned, 0, "rollback: RFB_BOT_PRUNE_DAYS=60 prunes nothing");
    eq((db.prepare("SELECT COUNT(*) AS c FROM analytics_page_views").get() as any).c, rowsBefore, "rollback: no rows deleted");
    delete process.env.RFB_BOT_PRUNE_DAYS;

    // ── Held until the week and month summaries exist ──
    ok(/^history missing: (week|month)/.test(run(db)?.stopped ?? ""), "held: no week/month summary, nothing deleted");
    eq(readBotFloor(db), null, "held: no floor");

    await runTrafficHistoryJob({ db, nowMs: now });
    const before = snapshot(db);

    // ── Stopped after the first transaction: summed, nothing deleted yet ──
    run(db, { steps: 1 });
    eq(readBotFloor(db), dayStr(59), "stopped: floor is the day after the first");
    ok(readBotDeletePending(db) !== null, "stopped: delete pending");
    compare(snapshot(db), before, "stopped before the delete");
    // …and in the middle of the delete.
    run(db, { steps: 2 });
    ok(readBotDeletePending(db) !== null, "mid-delete: still pending");
    compare(snapshot(db), before, "stopped mid-delete");

    // ── Capped, then caught up ──
    const capped = run(db, { maxDays: 3 });
    eq([capped?.daysPruned, capped?.stopped, readBotFloor(db)], [3, "day cap reached", dayStr(56)], "cap: three days, then stop");
    compare(snapshot(db), before, "after three days");
    const full = run(db);
    eq([full?.stopped, readBotFloor(db)], [null, dayStr(30)], "caught up: floor is 30 days ago");
    compare(snapshot(db), before, "after the prune");
    const left = db.prepare("SELECT session_id, client_class, is_owner, substr(created_at,1,10) AS d FROM analytics_page_views").all() as any[];
    eq(left.filter((r) => r.d < dayStr(30) && isPrunableBotRow(r.session_id, r.client_class, r.is_owner)).length, 0, "no bot row older than 30 days");
    ok(left.some((r) => r.d === dayStr(60) && r.client_class === "human") && left.some((r) => r.d === dayStr(60) && r.client_class === "ai_search"), "people and AI search are kept 60 days");
    ok(left.some((r) => r.d === dayStr(60) && r.session_id === null) && left.some((r) => r.d === dayStr(60) && r.is_owner === 1), "unknown and owner rows are kept 60 days");
    ok(left.some((r) => r.d === dayStr(30) && r.client_class === "ai_crawler"), "bot rows of day 30 are kept");
    eq(run(db)?.daysPruned, 0, "a second run does nothing");
    ok(computeTrafficReport(db, 1440, undefined, now).topPages.some((p) => p.path === "/bergen" && p.visitors === null), "a page with summed bot views has no visitor count");

    ok(before.opens.length === 3 && (db.prepare("SELECT COUNT(*) AS c FROM analytics_page_views WHERE path = '/selger.html?agent=bot40'").get() as any).c === 0, "funnel: the bots' opens are gone from the raw rows, and still counted");
    eq(readPrunedSelgerOpens(db, 45, now), ["/selger.html?agent=bot40"], "funnel: only the asked days");

    // ── A user agent that becomes a bot later: its kept rows are still counted ──
    const views = () => computeTrafficReport(db, 1440, undefined, now, { detail: false }).totals.views;
    const was = views();
    db.prepare("INSERT INTO analytics_page_views (path, source, session_id, is_owner, status_code, vertical_id, client_class, created_at) VALUES ('/oslo', 'direct', 'ip:NewlyListedBot/1', 0, 200, 'rfb', 'dev2', ?)").run(`${dayStr(40)} 05:00:00`);
    eq(views(), was + 1, "a kept row that is a bot by today's rules is counted, not skipped");
    db.exec("DELETE FROM analytics_page_views WHERE session_id = 'ip:NewlyListedBot/1'");

    // ── The stored history is never recomputed without its bot rows ──
    eq(firstCompleteRawDay(db), dayStr(30), "history: first complete raw day is the floor");
    db.exec("UPDATE traffic_history SET version = 1");
    ok(planHistoryItems(db, readStoredHistoryRows(db), now).every((i) => i.start >= dayStr(30)), "history: older periods are not redone after a version bump");

    db.exec("UPDATE traffic_history SET summary = 'keep' WHERE period = 'day'");
    ensureTrafficHistoryForDaySync(db, dayStr(45), now);
    eq((db.prepare("SELECT COUNT(*) AS c FROM traffic_history WHERE period = 'day' AND period_start = ? AND summary = 'keep'").get(dayStr(45)) as any).c, 4, "history: the full prune does not redo a day that has lost its bot rows");

    // ── A window that starts inside a day: the whole first day for bots, exact for people ──
    const noon = now + 12 * 3600_000;
    const oldDb = open(); seed(oldDb);
    const [mid, midOld] = [computeTrafficReport(db, 1440, undefined, noon), computeTrafficReport(oldDb, 1440, undefined, noon)];
    eq([mid.groups.human, mid.groups.ai_search], [midOld.groups.human, midOld.groups.ai_search], "mid-day start: people and AI search are exact");
    const firstDayBots = (oldDb.prepare("SELECT COUNT(*) AS c FROM analytics_page_views WHERE created_at < ? AND client_class = 'ai_crawler' AND created_at <= ?").get(`${dayStr(59)} 00:00:00`, `${dayStr(60)} 12:00:00`) as any).c;
    eq(mid.groups.ai_crawler.views - midOld.groups.ai_crawler.views, firstDayBots, "mid-day start: bots get the start of the first day, nothing else");

    // ── page_view_daily blend: raw + rolled-up bots = every row that is not the owner's ──
    const cutoff = `${dayStr(60)} 00:00:00`;
    const raw = (db.prepare("SELECT COUNT(*) AS c FROM analytics_page_views WHERE created_at > ? AND is_owner = 0").get(cutoff) as any).c;
    const ref = open(); seed(ref);
    eq(raw + getPrunedPageViewCount(cutoff, undefined, db), (ref.prepare("SELECT COUNT(*) AS c FROM analytics_page_views WHERE is_owner = 0").get() as any).c, "rollup blend: no row lost or counted twice");

    // ── 60-day prune afterwards: the permanent sums equal a single pass ──
    __setDbForTesting(db as any);
    rollupAndPrunePageViews(40, 7);
    eq((db.prepare("SELECT MIN(day) AS d FROM page_view_bot_client_daily").get() as any).d, dayStr(40), "full prune: client sums leave with the day");
    eq((db.prepare("SELECT MIN(day) AS d FROM page_view_bot_page_daily").get() as any).d, dayStr(40), "full prune: page sums leave with the day");
    rollupAndPrunePageViews(7, 7);
    eq((db.prepare("SELECT (SELECT COUNT(*) FROM page_view_bot_client_daily) + (SELECT COUNT(*) FROM page_view_bot_page_daily) AS c").get() as any).c, 0, "full prune: both bot sums are empty");
    __setDbForTesting(ref as any);
    rollupAndPrunePageViews(7, 7);
    const [a, b] = [rollups(db), rollups(ref)];
    ROLLUPS.forEach((t, i) => eq(a[i], b[i], `two passes = one pass: ${t}`));

    // ── A full prune finishes a half-deleted bot day, without summing it again ──
    db = open(); seed(db);
    await runTrafficHistoryJob({ db, nowMs: now });
    run(db, { steps: 2 });
    rollupAndPrunePageViews(7, 7);
    eq(readBotDeletePending(db), null, "half-deleted bot day + full prune: marker cleared");
    eq(rollups(db), b, "half-deleted bot day + full prune: sums are right");
    // And the bot prune waits for a half-finished full prune.
    seed(db);
    db.prepare("INSERT INTO boot_job_state (job, last_completed_at) VALUES ('retention-rolled-delete-pending:analytics_page_views', 'x|y')").run();
    eq(run(db)?.stopped, "full prune not finished", "waits for a half-finished full prune");

    // …also when the full prune gets there after the bot prune has started.
    db = open(); seed(db);
    await runTrafficHistoryJob({ db, nowMs: now });
    const mid2 = pruneBotViewsSteps(db, { nowMs: now, maxDays: 100, chunkSize: 100_000, rollupSql: pageViewRollupSql as any });
    mid2.next();
    db.prepare("INSERT INTO boot_job_state (job, last_completed_at) VALUES ('retention-rolled-delete-pending:analytics_page_views', 'x|y')").run();
    let last = mid2.next();
    while (!last.done) last = mid2.next();
    eq([(last.value as BotPruneResult).daysPruned, (last.value as BotPruneResult).stopped], [1, "full prune not finished"], "stops at the next day when the full prune is half-finished");

    // ── The two prunes at the same time, from every offset: no day is summed twice ──
    for (let offset = 0; offset < 24; offset += 2) {
      db = open(); seed(db);
      await runTrafficHistoryJob({ db, nowMs: now });
      const step = (fn: () => { done?: boolean }) => fn().done === true;
      const bot = pruneBotViewsSteps(db, { nowMs: now, maxDays: 100, chunkSize: 7, rollupSql: pageViewRollupSql as any });
      let fullDone = false;
      const full = rollupAndPrunePageViewsAsync(50, 7, false, { chunkSize: 7 }).then(() => { fullDone = true; });
      for (let i = 0; i < offset; i++) await new Promise<void>((r) => setImmediate(r));
      let botDone = false;
      while (!fullDone || !botDone) { if (!botDone) botDone = step(() => bot.next()); await new Promise<void>((r) => setImmediate(r)); }
      await full;
      rollupAndPrunePageViews(7, 7);
      const same = JSON.stringify(rollups(db)) === JSON.stringify(b);
      if (!same || offset === 22) ok(same, `both prunes at once (offset ${offset}): sums are right`);
      db.close();
    }

    // ── The sums never outlive the full window, also for a day with no raw rows left ──
    db = open(); seed(db);
    db.prepare("INSERT INTO page_view_bot_client_daily (day, vertical_id, session_id, views, visits, first_at, last_at) VALUES (?, 'rfb', 'x:y', 1, 1, '', '')").run(dayStr(80));
    rollupAndPrunePageViews(60, 7);
    eq((db.prepare("SELECT COUNT(*) AS c FROM page_view_bot_client_daily WHERE day = ?").get(dayStr(80)) as any).c, 0, "bot sums of a day without raw rows are deleted too");

    // ── When it runs ──
    const at = (hm: string) => new Date(`2026-12-25T${hm}:00Z`);
    eq(["03:59", "04:00", "06:44", "06:45", "07:30"].map((t) => inBotPruneWindow(at(t))), [false, true, true, false, false], "window: 04:00-06:45 UTC");
    const good = { configured: true, running: null, lastSuccessAt: { rfb: "2026-12-25T04:09:00Z" } };
    ok(shouldRunBotPrune(at("04:30"), good), "runs after tonight's backup");
    ok(!shouldRunBotPrune(at("04:30"), { ...good, lastSuccessAt: { rfb: "2026-12-24T04:09:00Z", dental: "2026-12-25T04:09:00Z" } }), "waits: last rfb backup is yesterday's");
    ok(!shouldRunBotPrune(at("04:30"), { ...good, lastSuccessAt: { rfb: "2026-12-25T03:59:00Z" } }), "waits: a copy from before 04:00 is not tonight's");
    ok(!shouldRunBotPrune(at("04:30"), { ...good, lastSuccessAt: null }), "waits: no backup known");
    ok(!shouldRunBotPrune(at("04:30"), { ...good, running: "backup" }), "waits: a backup is running");
    ok(!shouldRunBotPrune(at("04:30"), { ...good, configured: false }), "waits: backup not configured");

    // ── The tick: stops when a backup starts, finishes later, once per night ──
    db = open(); seed(db);
    await runTrafficHistoryJob({ db, nowMs: now });
    resetBotPruneTickForTests();
    let clock = now + 4.5 * 3600_000;
    let calls = 0;
    const backup = { ...good, lastSuccessAt: { rfb: new Date(now + 4.2 * 3600_000).toISOString() } };
    const deps = { db: db as any, rollupSql: pageViewRollupSql as any, now: () => new Date(clock), pauseMs: 0, maxDays: 2, backup: () => (++calls > 1 ? { ...backup, running: "backup" } : backup) };
    eq(await runBotPruneTick(deps), null, "tick: stops when a backup starts");
    ok(readBotDeletePending(db) !== null, "tick: the stop leaves the marker");
    const done = await runBotPruneTick({ ...deps, backup: () => backup });
    eq([done?.daysPruned, readBotDeletePending(db)], [2, null], "tick: the next one finishes and goes on");
    eq(await runBotPruneTick({ ...deps, backup: () => backup }), null, "tick: once per night");
    clock = now + 7.5 * 3600_000; resetBotPruneTickForTests();
    eq(await runBotPruneTick({ ...deps, backup: () => backup }), null, "tick: never 07-09 UTC");
  } catch (err) {
    failures.push(`✗ threw: ${err instanceof Error ? err.stack : String(err)}`);
    if (opts.log) console.log("  " + failures[failures.length - 1]);
  } finally {
    resetBotPruneTickForTests();
    for (const [k, v] of [["RFB_AUTO_PRUNE_DAYS", prevEnv.full], ["RFB_BOT_PRUNE_DAYS", prevEnv.bot], ["TRAFFIC_HISTORY_DISABLED", prevEnv.hist]] as const) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
    if (prevDb) __setDbForTesting(prevDb);
  }
  return { passed, failed: failures.length, failures };
}

if (require.main === module) {
  runBotViewPruneTests({ log: true }).then((s) => {
    console.log(`\n${s.passed} passed, ${s.failed} failed`);
    process.exit(s.failed ? 1 : 0);
  });
}
