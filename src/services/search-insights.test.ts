/**
 * search-insights.test.ts — A2A dev-request 2026-12-24-sokeinnsikt-per-sok-og-side.
 *
 * No network: every call passes a fetch stub that answers as Google and as the sites' own
 * sitemap.xml, and the service-account key is generated here. Covers the pure helpers (page
 * groups, trimming, sums, sampling), the job (three domains, once per week, a failed domain is
 * tried again, AI numbers optional, indexing sample and when it stops), the views, the admin
 * route, and that no secret reaches a log line or an answer.
 */
import Database from "better-sqlite3";
import * as crypto from "crypto";
import * as fs from "fs";
import * as path from "path";
import { INDEX_SAMPLE_MAX_FAILURES, INDEX_SAMPLE_MIN_PER_GROUP, INDEX_SAMPLE_PER_DOMAIN, SEARCH_INSIGHTS_KEEP_WEEKS } from "../config/search-insights";
import { SEARCH_CONSOLE_DOMAINS } from "../config/search-consoles";
import { AI_CITATION_PANEL_BOOT_DELAY_MS, SEARCH_INSIGHTS_BOOT_DELAY_MS } from "./boot-job-gate";
import { GSC_API_BASE, GSC_TOKEN_URL } from "./search-console-fetch";
import {
  URL_INSPECTION_ENDPOINT,
  __resetSearchInsightsForTesting,
  gapsView,
  indexingView,
  insightRowsView,
  insightsWindow,
  isSearchInsightsEnabled,
  opportunitiesView,
  pageGroup,
  pagePath,
  parseInsightRows,
  parseInspection,
  positionBucket,
  producersView,
  runSearchInsightsJob,
  sampleUrls,
  searchInsightsSummary,
  startSearchInsightsScheduler,
  trimInsightRows,
  type InsightQuery,
  type SearchInsightRow,
} from "./search-insights";
import { addDays } from "./traffic-history-compute";

export interface TestSummary { passed: number; failed: number; failures: string[] }

const { privateKey: PRIV_PEM } = crypto.generateKeyPairSync("rsa", {
  modulusLength: 2048,
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
  publicKeyEncoding: { type: "spki", format: "pem" },
});
const CLIENT_EMAIL = "gsc-reader@rfb-test-proj.iam.gserviceaccount.com";
const SA_JSON = JSON.stringify({ type: "service_account", private_key: PRIV_PEM, client_email: CLIENT_EMAIL });
const ACCESS_TOKEN = "ya29.c.test-access-token-0123456789-abcdefghijklmnop";
const SECRET_MARKERS = [SA_JSON, PRIV_PEM.split("\n")[5], CLIENT_EMAIL, ACCESS_TOKEN];
const ENV = { GSC_SERVICE_ACCOUNT_JSON: SA_JSON } as NodeJS.ProcessEnv;
// Saturday 2026-10-17: the latest week over for >= 72 h (Pacific Time) is Mon 2026-10-05 .. Sun 2026-10-11.
const NOW = new Date("2026-10-17T12:00:00.000Z");
const WEEK = "2026-10-05";
const RFB = "rettfrabonden.com";
const HOST = `https://${RFB}`;

const row = (over: Partial<SearchInsightRow>): SearchInsightRow => ({ query: "", page: "", clicks: 0, impressions: 0, position: 0, ...over });
const api = (keys: string[], clicks: number, impressions: number, position?: number) =>
  ({ keys, clicks, impressions, ctr: impressions ? clicks / impressions : 0, ...(position === undefined ? {} : { position }) });

const RFB_ROWS = {
  query: [api(["gårdsbutikk oslo"], 60, 1000, 2), api(["lokalmat bergen"], 5, 800, 8), api(["solberg gård"], 0, 90, 15), api(["sjelden"], 0, 3, 30)],
  page: [
    api([`${HOST}/oslo`], 60, 1200, 3),
    api([`${HOST}/produsent/tynn-gard`], 4, 300, 7),
    api([`${HOST}/en/produsent/tynn-gard`], 1, 100, 9),
    api([`${HOST}/produsent/full-gard`], 9, 900, 4),
    api([`${HOST}/produsent/borte-gard`], 0, 500, 9),
  ],
  query_page: [
    api(["gårdsbutikk oslo", `${HOST}/oslo`], 60, 1000, 2),
    api(["lokalmat bergen", `${HOST}/bergen`], 5, 800, 8),
    api(["solberg gård", `${HOST}/stavanger`], 0, 60, 14),
    api(["solberg gård", `${HOST}/kategori/meieri`], 0, 30, 22),
  ],
  ai_page: [api([`${HOST}/oslo`], 2, 150)],
};

type Reply = { status: number; body?: unknown; text?: string };
interface Scenario {
  query?: (siteUrl: string, body: any) => Reply | null;
  inspect?: (body: any) => Reply;
  sitemap?: (host: string) => Reply;
}
interface Call { url: string; body: any }

function google(scn: Scenario = {}): { fetchImpl: typeof fetch; calls: Call[] } {
  const calls: Call[] = [];
  const reply = (url: URL, body: any): Reply => {
    if (url.href === GSC_TOKEN_URL) return { status: 200, body: { access_token: ACCESS_TOKEN } };
    if (url.href === `${GSC_API_BASE}sites`) {
      return { status: 200, body: { siteEntry: [
        { siteUrl: `${HOST}/`, permissionLevel: "siteRestrictedUser" },
        { siteUrl: "sc-domain:opplevagent.no", permissionLevel: "siteFullUser" },
        { siteUrl: "sc-domain:finn-tannlege.com", permissionLevel: "siteFullUser" },
      ] } };
    }
    const m = /\/sites\/([^/]+)\/searchAnalytics\/query$/.exec(url.pathname);
    if (m) {
      const siteUrl = decodeURIComponent(m[1]);
      const special = scn.query?.(siteUrl, body);
      if (special) return special;
      if (siteUrl !== `${HOST}/`) return { status: 200, body: {} };
      const kind = body.scope === "generativeAi" ? "ai_page" : body.dimensions.join("_");
      return { status: 200, body: { rows: RFB_ROWS[kind as keyof typeof RFB_ROWS] } };
    }
    if (url.href === URL_INSPECTION_ENDPOINT) {
      return scn.inspect?.(body) ?? { status: 200, body: { inspectionResult: { indexStatusResult: {
        verdict: body.inspectionUrl.includes("/produsent/") ? "NEUTRAL" : "PASS",
        coverageState: body.inspectionUrl.includes("/produsent/") ? "Crawled - currently not indexed" : "Submitted and indexed",
        lastCrawlTime: "2026-10-01T00:00:00Z",
        googleCanonical: body.inspectionUrl,
      } } } };
    }
    if (url.pathname === "/sitemap.xml") {
      return scn.sitemap?.(url.hostname) ?? { status: 200, text: `<urlset><url><loc>https://${url.hostname}/</loc></url><url><loc>https://${url.hostname}/produsent/a</loc></url></urlset>` };
    }
    throw new Error(`unexpected call: ${url.href}`);
  };
  const fetchImpl = (async (input: any, init: any) => {
    const url = new URL(String(input));
    let body: any = null;
    try { body = JSON.parse(init?.body); } catch { /* the token request is form-encoded */ }
    calls.push({ url: url.href, body });
    const r = reply(url, body);
    return new Response(r.text ?? JSON.stringify(r.body ?? {}), { status: r.status });
  }) as typeof fetch;
  return { fetchImpl, calls };
}

async function callRoute(router: any, url: string, headers: Record<string, string> = {}): Promise<{ status: number; body: any }> {
  const express = require("express");
  const app = express();
  app.use("/", router);
  const server = await new Promise<any>((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
  try {
    const res = await fetch(`http://127.0.0.1:${server.address().port}${url}`, { headers });
    return { status: res.status, body: await res.json() };
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

export async function runSearchInsightsTests(opts: { log?: boolean } = {}): Promise<TestSummary> {
  let passed = 0;
  let failed = 0;
  const failures: string[] = [];
  const t = (ok: boolean, name: string) => {
    if (ok) { passed++; if (opts.log) console.log("  ✓ " + name); }
    else { failed++; failures.push(name); if (opts.log) console.log("  ✗ " + name); }
  };
  const eq = (a: unknown, b: unknown, name: string) => {
    const [x, y] = [JSON.stringify(a), JSON.stringify(b)];
    t(x === y, x === y ? name : `${name} (got ${x}, want ${y})`);
  };
  const emitted: string[] = [];
  const log = (m: string) => { emitted.push(m); };
  const dbs: Database.Database[] = [];
  const newDb = () => { const d = new Database(":memory:"); dbs.push(d); return d; };
  const run = (db: Database.Database, g: { fetchImpl: typeof fetch }, now = NOW, env = ENV) =>
    runSearchInsightsJob({ db, env, fetchImpl: g.fetchImpl, now: () => now, log });
  const q = (over: Partial<InsightQuery> = {}): InsightQuery => ({ domain: RFB, limit: 100, minImpressions: 10, ...over });

  try {
    __resetSearchInsightsForTesting();

    // ── helpers ──
    eq(["/", "/oslo", "/produsent/a", "/en", "/en/oslo", "/en/produsent/a", "/mat/ost/oslo"].map(pageGroup),
      ["/", "/*", "/produsent/*", "/en", "/en/*", "/en/produsent/*", "/mat/*"], "H1: page groups come from the path");
    eq([pagePath(`${HOST}/oslo?utm_source=x#a`, RFB), pagePath(`https://www.${RFB}/`, RFB), pagePath("https://other.no/x", RFB), pagePath("nope", RFB)],
      ["/oslo", "/", null, null], "H2: path without query string; another host is null");
    eq([1, 3.4, 3.5, 10.4, 10.5, 20.5, 99].map(positionBucket), ["1-3", "1-3", "4-10", "4-10", "11-20", "21+", "21+"], "H3: position groups");
    eq(insightsWindow(WEEK), { start: "2026-09-14", end: "2026-10-11" }, "H4: 28 days up to and including the week's Sunday");
    const trimmed = trimInsightRows([row({ query: "a", impressions: 9 }), row({ query: "b", impressions: 5 }), row({ query: "c", clicks: 1, impressions: 1 })], 1);
    eq(trimmed.map((r) => r.query), ["a", "c"], "H5: the most seen, plus the most clicked");
    t(parseInsightRows({}, "query")?.length === 0 && parseInsightRows({ rows: "x" }, "query") === null && parseInsightRows({ rows: [{ keys: ["a"] }] }, "query_page") === null,
      "H6: no rows is an empty list, another shape is null");
    eq(parseInspection({ inspectionResult: { indexStatusResult: { verdict: "PASS", googleCanonical: "https://x/b" } } }, "https://x/a"),
      { verdict: "PASS", coverage: "unknown", lastCrawl: null, canonicalOk: false }, "H7: another canonical is seen");
    t(parseInspection({}, "https://x/a") === null, "H8: an inspection without a result is null");

    // ── sampling ──
    const urls = [
      ...Array.from({ length: 900 }, (_, i) => `${HOST}/produsent/p${i}`),
      ...Array.from({ length: 90 }, (_, i) => `${HOST}/sted${i}`),
      `${HOST}/`, `${HOST}/kategori/ost`, "https://other.no/x",
    ];
    const s1 = sampleUrls(urls, RFB, WEEK);
    const per = (list: { group: string }[]) => list.reduce<Record<string, number>>((a, r) => ({ ...a, [r.group]: (a[r.group] ?? 0) + 1 }), {});
    t(s1.length === INDEX_SAMPLE_PER_DOMAIN && new Set(s1.map((r) => r.url)).size === s1.length, "S1: exactly the wanted number, no address twice");
    t(per(s1)["/*"] >= INDEX_SAMPLE_MIN_PER_GROUP && per(s1)["/"] === 1 && per(s1)["/kategori/*"] === 1 && per(s1)["/produsent/*"] > 35, `S2: every group is in it, the largest gets most (${JSON.stringify(per(s1))})`);
    eq(sampleUrls([...urls].reverse(), RFB, WEEK).map((r) => r.url).sort(), s1.map((r) => r.url).sort(), "S3: the same week gives the same sample");
    t(sampleUrls(urls, RFB, addDays(WEEK, 7)).some((r) => !s1.find((x) => x.url === r.url)), "S4: the next week gives another");
    t(sampleUrls(urls.slice(0, 5), RFB, WEEK).length === 5 && sampleUrls([], RFB, WEEK).length === 0, "S5: fewer addresses than wanted");

    // ── job ──
    const db = newDb();
    const g = google();
    const first = await run(db, g);
    eq(Object.values(first.domains!).map((d) => d.insights), ["stored", "stored", "stored"], "J1: all three domains are stored");
    const bodies = g.calls.filter((c) => c.url.includes("searchAnalytics")).map((c) => c.body);
    t(bodies.length === 12 && bodies.every((b) => b.startDate === "2026-09-14" && b.endDate === "2026-10-11" && b.dataState === "final" && b.rowLimit === 25000), "J2: four requests per domain for the window");
    t(bodies.filter((b) => b.scope === "generativeAi" && b.dimensions.join() === "page").length === 3 && bodies.filter((b) => "scope" in b).length === 3, "J3: the AI scope is asked for by page only");
    const g2 = google();
    const second = await run(db, g2);
    t(Object.values(second.domains!).every((d) => d.insights === "already_stored") && g2.calls.length === 2, `J4: a second run the same week makes only the token and site calls (${g2.calls.length})`);
    const nextWeek = await run(db, google(), new Date(NOW.getTime() + 7 * 86_400_000));
    t(nextWeek.week === addDays(WEEK, 7) && nextWeek.domains![RFB].insights === "stored", "J5: the next week is stored too");
    for (let i = 2; i <= SEARCH_INSIGHTS_KEEP_WEEKS; i++) await run(db, google(), new Date(NOW.getTime() + i * 7 * 86_400_000));
    const weeks = (db.prepare("SELECT DISTINCT week FROM search_insights WHERE domain = ? ORDER BY week").all(RFB) as { week: string }[]).map((r) => r.week);
    t(weeks.length === SEARCH_INSIGHTS_KEEP_WEEKS && !weeks.includes(WEEK), "J6: the rows of the oldest week are deleted");
    t((db.prepare("SELECT COUNT(*) AS n FROM search_insights_runs WHERE domain = ?").get(RFB) as any).n === SEARCH_INSIGHTS_KEEP_WEEKS + 1, "J7: the one-row sums are kept, for trends");

    const dbFail = newDb();
    const failing = await run(dbFail, google({ query: (site) => (site.includes("opplevagent") ? { status: 403, body: { error: { code: 403 } } } : null) }));
    t(failing.domains!["opplevagent.no"].insights === "no_access" && failing.domains![RFB].insights === "stored" && failing.domains!["finn-tannlege.com"].insights === "stored", "J8: 403 on one domain does not stop the others");
    t((await run(dbFail, google())).domains!["opplevagent.no"].insights === "stored", "J9: and it is tried again on the next run");
    const dbAi = newDb();
    const noAi = await run(dbAi, google({ query: (_s, b) => (b.scope ? { status: 400, body: { error: { code: 400 } } } : null) }));
    t(noAi.domains![RFB].insights === "stored" && noAi.domains![RFB].insightsReason === "ai_http_400" && searchInsightsSummary(dbAi, ENV).domains[0].ai === null, "J10: without AI numbers the rest is stored, and `ai` is null, not 0");

    const count = (gg: { calls: Call[] }) => gg.calls.filter((c) => c.url === URL_INSPECTION_ENDPOINT).length;
    const denied = google({ inspect: () => ({ status: 403, body: { error: { code: 403 } } }) });
    const d403 = await run(newDb(), denied);
    t(count(denied) === 3 && d403.domains![RFB].inspectionReason === "http_403" && d403.domains![RFB].insights === "stored", "J11: 403 on inspection stops at the first address of each domain; the searches are stored");
    const many = Array.from({ length: 30 }, (_, i) => `<loc>${HOST}/p${i}</loc>`).join("");
    const down = google({ inspect: () => ({ status: 500 }), sitemap: () => ({ status: 200, text: many }) });
    await run(newDb(), down);
    t(count(down) === INDEX_SAMPLE_MAX_FAILURES, `J12: stops after ${INDEX_SAMPLE_MAX_FAILURES} failures in a row (other hosts in the sitemap are not checked)`);
    const noMap = await run(newDb(), google({ sitemap: () => ({ status: 503 }) }));
    t(noMap.domains![RFB].inspectionReason === "sitemap_http_503" && noMap.domains![RFB].insights === "stored", "J13: no sitemap, no sample; the searches are stored");

    const silent = google();
    eq([
      (await run(newDb(), silent, NOW, { ...ENV, SEARCH_INSIGHTS_ENABLED: "0" })).skipped,
      (await run(newDb(), silent, NOW, { ...ENV, SEARCH_CONSOLE_FETCH_ENABLED: "off" })).skipped,
      (await run(newDb(), silent, NOW, {})).skipped,
      silent.calls.length,
    ], ["disabled", "disabled", "unconfigured", 0], "J14: both switches and a missing key: no call");
    t(isSearchInsightsEnabled({}), "J15: on by default");
    const badKey = await run(newDb(), silent, NOW, { GSC_SERVICE_ACCOUNT_JSON: "{oops" });
    t(badKey.failure?.reason === "invalid_key_json", "J16: a key that cannot be read is a fixed code");

    // ── views ──
    const vdb = newDb();
    await run(vdb, google());
    const sum = searchInsightsSummary(vdb, ENV);
    const rfb = sum.domains[0] as any;
    t(rfb.domain === RFB && rfb.week === WEEK && rfb.queries.impressions === 1893 && rfb.pages.rows === 5 && rfb.pageGroups["/produsent/*"].rows === 3 && rfb.positionBuckets["1-3"].clicks === 60, "V1: the summary has sums over everything Google returned");
    eq([rfb.ai.all, "position" in rfb.ai.pageGroups["/*"]], [{ rows: 1, clicks: 2, impressions: 150 }, false], "V2: AI answers are summed, without a position");
    t(sum.lastRun?.domains?.[RFB].inspected === 2, "V3: the summary shows the last run");
    const opp = opportunitiesView(vdb, q());
    eq(opp.rows.map((r) => [r.query, r.extraClicks]), [["lokalmat bergen", 43], ["solberg gård", 3.6]], "V4: position 4-20 with the clicks the site's own top rate (6 %) would give");
    const empty = searchInsightsSummary(vdb, ENV).domains[1] as any;
    t(empty.week === WEEK && empty.queries.rows === 0, "V5: a domain with no rows is stored as zero, not missing");
    eq(gapsView(vdb, q()).rows, [{ query: "solberg gård", clicks: 0, impressions: 90, position: 15, bestPage: `${HOST}/stavanger`, bestPosition: 14 }], "V6: a search past the first ten, with our best page");
    t(gapsView(vdb, q({ minImpressions: 1 })).total === 2, "V7: minImpressions is respected");
    const profile = (missing: string[]) => (slug: string) =>
      slug === "tynn-gard" ? { id: "a1", name: "Tynn Gård", city: "Oslo", missing, lastEnrichedAt: null }
        : slug === "full-gard" ? { id: "a2", name: "Full Gård", city: "Oslo", missing: [], lastEnrichedAt: null } : null;
    const prod = producersView(vdb, q(), profile(["about", "images"]));
    t(prod.total === 1 && prod.rows[0].agentId === "a1" && prod.rows[0].impressions === 400 && prod.rows[0].score === 800, "V8: nb and en count as one profile; complete and unknown profiles are left out");
    eq(insightRowsView(vdb, "ai_page", q()).rows, [{ page: `${HOST}/oslo`, clicks: 2, impressions: 150, ctr: 0.0133 }], "V9: AI rows have no position");
    const lim = insightRowsView(vdb, "page", q({ limit: 2 }));
    t(lim.total === 5 && lim.rows.length === 2, "V10: limit cuts the list, total does not change");
    const idx = indexingView(vdb, q());
    eq([idx.checked, idx.indexed, idx.groups["/produsent/*"]], [2, 1, { checked: 1, indexed: 0, coverage: { "Crawled - currently not indexed": 1 } }], "V11: indexing per address group");
    const none = newDb();
    t(gapsView(none, q()).week === null && indexingView(none, q()).week === null && (searchInsightsSummary(none, ENV).domains[0] as any).week === null, "V12: nothing stored yet gives empty answers");

    // ── admin route ──
    {
      const initMod = require("../database/init") as typeof import("../database/init");
      const restoreDb = initMod.__pinInMemoryDbForTesting();
      const prev = { a: process.env.ADMIN_KEY, b: process.env.ANALYTICS_ADMIN_KEY };
      try {
        const rdb = initMod.getDb();
        const agent = rdb.prepare("INSERT INTO agents (id, name, description, provider, contact_email, url, role, api_key, city) VALUES (?, ?, 'd', 'p', 'e', 'u', 'producer', ?, 'Oslo')");
        agent.run("a1", "Tynn Gård", "k1");
        agent.run("a2", "Full Gård", "k2");
        rdb.prepare("INSERT INTO agent_knowledge (agent_id, about, address, website, phone, opening_hours, products, images) VALUES ('a2', ?, 'Veien 1', 'https://x.no', '1', '[{\"day\":\"mon\"}]', '[{\"name\":\"Ost\"}]', '[\"i\"]')").run("x".repeat(80));
        await run(rdb, google());
        const router = (require("../routes/admin-search-insights") as typeof import("../routes/admin-search-insights")).default;
        delete process.env.ADMIN_KEY;
        delete process.env.ANALYTICS_ADMIN_KEY;
        t((await callRoute(router, "/")).status === 503, "R1: no admin key configured -> 503");
        process.env.ADMIN_KEY = "test-admin-key-1234";
        const wrong = await callRoute(router, `/?view=queries&domain=${RFB}`, { "x-admin-key": "wrong" });
        t(wrong.status === 401 && !JSON.stringify(wrong.body).includes("oslo") && (await callRoute(router, "/")).status === 401, "R2: wrong or missing key -> 401 and no data");
        const get = async (u: string) => {
          const r = await callRoute(router, u, { "x-admin-key": "test-admin-key-1234" });
          emitted.push(JSON.stringify(r.body));
          return r;
        };
        t((await get("/")).body.domains.length === SEARCH_CONSOLE_DOMAINS.length, "R3: summary is the default");
        const producers = await get(`/?view=producers&domain=${RFB}`);
        eq(producers.body.rows.map((r: any) => [r.agentId, r.missing]), [["a1", ["about", "address", "website", "contact", "opening_hours", "products", "images"]]], "R4: producers read what each profile lacks");
        const statuses: number[] = [];
        for (const v of ["queries", "pages", "ai", "opportunities", "gaps", "indexing"]) statuses.push((await get(`/?view=${v}&domain=${RFB}&week=2026-10-07`)).status);
        t(statuses.every((s) => s === 200), "R5: every view answers, for any day of the week");
        const bad: number[] = [];
        for (const u of ["/?view=x", "/?view=queries", "/?view=queries&domain=evil.no", `/?view=queries&domain=${RFB}&week=abc`, `/?view=queries&domain=${RFB}&limit=0`, `/?view=queries&domain=${RFB}&minImpressions=-1`]) bad.push((await get(u)).status);
        t(bad.every((s) => s === 400), `R6: wrong parameters -> 400 (${bad.join(",")})`);
      } finally {
        if (prev.a === undefined) delete process.env.ADMIN_KEY; else process.env.ADMIN_KEY = prev.a;
        if (prev.b === undefined) delete process.env.ANALYTICS_ADMIN_KEY; else process.env.ANALYTICS_ADMIN_KEY = prev.b;
        restoreDb();
      }
    }

    // ── scheduler and index.ts ──
    {
      const timers: number[] = [];
      const started = startSearchInsightsScheduler({ getDb: newDb, env: ENV, log, setTimeoutFn: (_f, ms) => { timers.push(ms); }, setIntervalFn: (_f, ms) => { timers.push(ms); } });
      eq([started.started, timers], [true, [SEARCH_INSIGHTS_BOOT_DELAY_MS, 86_400_000]], "D1: first run after the boot delay, then every 24 h");
      t(SEARCH_INSIGHTS_BOOT_DELAY_MS < AI_CITATION_PANEL_BOOT_DELAY_MS, "D2: before the citation panel");
      t(!startSearchInsightsScheduler({ getDb: newDb, env: {} }).started && !startSearchInsightsScheduler({ getDb: newDb, env: { ...ENV, SEARCH_INSIGHTS_ENABLED: "0" } }).started, "D3: no key or switched off: nothing is scheduled");
      const idxSrc = fs.readFileSync(path.join(__dirname, "../index.ts"), "utf8");
      const mount = idxSrc.indexOf('app.use("/admin/analytics/search-insights", adminLimiter, adminSearchInsightsRoutes);');
      t(mount > 0 && mount < idxSrc.indexOf('app.use("/admin/analytics", analyticsRoutes);'), "D4: mounted with adminLimiter before /admin/analytics");
      t(idxSrc.includes("startSearchInsightsScheduler({ getDb: () => getDb() });"), "D5: index.ts starts the scheduler");
    }

    const out = emitted.join("\n");
    t(emitted.length > 15 && !SECRET_MARKERS.some((s) => out.includes(s)), "X1: no key, e-mail or token in any log line or answer");
  } catch (err: any) {
    failed++;
    failures.push("search-insights: unexpected error: " + String(err?.stack || err?.message || err));
  } finally {
    __resetSearchInsightsForTesting();
    for (const d of dbs) { try { d.close(); } catch { /* ignore */ } }
  }
  return { passed, failed, failures };
}

if (require.main === module) {
  runSearchInsightsTests({ log: true }).then((r) => {
    console.log(`\nsearch-insights: ${r.passed} passed, ${r.failed} failed`);
    for (const f of r.failures) console.log(f);
    process.exit(r.failed > 0 ? 1 : 0);
  });
}
