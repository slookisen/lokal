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
import { INDEX_SAMPLE_MAX_FAILURES, INDEX_SAMPLE_MIN_PER_GROUP, INDEX_SAMPLE_PER_DOMAIN, SEARCH_INSIGHTS_KEEP_WEEKS, SEARCH_INSIGHTS_ROW_LIMIT } from "../config/search-insights";
import { SEARCH_CONSOLE_DOMAINS } from "../config/search-consoles";
import { AI_CITATION_PANEL_BOOT_DELAY_MS, SEARCH_INSIGHTS_BOOT_DELAY_MS } from "./boot-job-gate";
import { GSC_API_BASE, GSC_TOKEN_URL } from "./search-console-fetch";
import {
  URL_INSPECTION_ENDPOINT,
  __resetSearchInsightsForTesting,
  ensureSearchInsightsTables,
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
  summarizeInsights,
  topBucketCtr,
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
    t(parseInspection({ inspectionResult: { indexStatusResult: { googleCanonical: `${HOST}/` } } }, HOST)?.canonicalOk === true, "H9: the front page is the same address with and without its slash");
    const weighted = summarizeInsights(RFB, { query: [row({ impressions: 300, position: 1 }), row({ impressions: 100, position: 5 })], page: [], query_page: [], ai_page: [] });
    t(weighted.queries.position === 2 && !weighted.truncated, "H10: the average position is weighted by impressions");
    t(summarizeInsights(RFB, { query: [], page: Array.from({ length: SEARCH_INSIGHTS_ROW_LIMIT }, () => row({ page: `${HOST}/a` })), query_page: [], ai_page: [] }).truncated, "H11: as many rows as we asked for = there may be more");
    const top = (impressions: number) => topBucketCtr({ positionBuckets: { "1-3": { rows: 1, clicks: 50, impressions, position: 2 } } });
    t(top(500) === 0.1 && top(499) === null, "H12: no estimate from fewer than 500 impressions");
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
    t(new Set(s1.slice(0, 4).map((r) => r.group)).size === 4, "S6: one of each group first, so a sample that is cut short has seen them all");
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
    t(Object.values(second.domains!).every((d) => d.insights === "already_stored") && g2.calls.filter((c) => !c.url.endsWith("/sitemap.xml")).length === 2, `J4: a second run the same week makes only the token and site calls to Google (${g2.calls.length})`);
    const nextWeek = await run(db, google(), new Date(NOW.getTime() + 7 * 86_400_000));
    t(nextWeek.week === addDays(WEEK, 7) && nextWeek.domains![RFB].insights === "stored", "J5: the next week is stored too");
    for (let i = 2; i <= SEARCH_INSIGHTS_KEEP_WEEKS; i++) await run(db, google(), new Date(NOW.getTime() + i * 7 * 86_400_000));
    const weeks = (db.prepare("SELECT DISTINCT week FROM search_insights WHERE domain = ? ORDER BY week").all(RFB) as { week: string }[]).map((r) => r.week);
    t(weeks.length === 6 && !weeks.includes(WEEK), "J6: six weeks of rows are kept");
    t((db.prepare("SELECT COUNT(*) AS n FROM search_insights_runs WHERE domain = ?").get(RFB) as any).n === SEARCH_INSIGHTS_KEEP_WEEKS + 1, "J7: the one-row sums are kept, for trends");

    const old = insightRowsView(db, "page", q({ week: WEEK }));
    t(old.week === WEEK && old.total === 0 && /are deleted/.test(old.note ?? ""), "J17: a week whose rows are deleted says so");
    db.prepare("INSERT INTO search_index_samples VALUES (?, '2026-01-05', 'u', '/', 'PASS', 'x', NULL, NULL, 'x')").run(RFB);
    await run(db, google(), new Date(NOW.getTime() + 20 * 7 * 86_400_000));
    t((db.prepare("SELECT MIN(week) AS w FROM search_index_samples WHERE domain = ?").get(RFB) as any).w > "2026-11", "J18: old samples are deleted");

    const early = newDb();
    const at = (d: string) => new Date(d);
    await run(early, google(), at("2026-10-15T12:00:00Z"));
    t((await run(early, google(), at("2026-10-16T12:00:00Z"))).domains![RFB].insights === "already_stored" &&
      (await run(early, google(), at("2026-10-20T12:00:00Z"))).domains![RFB].insights === "stored" &&
      (await run(early, google(), at("2026-10-21T12:00:00Z"))).domains![RFB].insights === "already_stored",
      "J19: a window stored before Google's days had settled is fetched once more");
    const kept = newDb();
    await run(kept, google(), at("2026-10-15T12:00:00Z"));
    const noAiLater = await run(kept, google({ query: (_s, b) => (b.scope ? { status: 500, body: {} } : null) }), at("2026-10-20T12:00:00Z"));
    eq([noAiLater.domains![RFB].insights, noAiLater.domains![RFB].insightsReason, insightRowsView(kept, "ai_page", q()).total, searchInsightsSummary(kept, ENV).domains[0].ai?.all.impressions],
      ["stored", "ai_http_500", 1, 150], "J26: AI numbers already stored for the window stay when Google gives none the next time");
    const both = newDb();
    const slow = google();
    const [r1, r2] = await Promise.all([run(both, slow), run(both, slow)]);
    t(!r1.skipped && r2.skipped === "already_running", "J20: two runs never overlap");

    const broken = newDb();
    ensureSearchInsightsTables(broken);
    broken.exec(`CREATE TRIGGER no_rfb BEFORE INSERT ON search_insights WHEN NEW.domain = '${RFB}' BEGIN SELECT RAISE(ABORT, 'no'); END`);
    const realError = console.error;
    console.error = (m: string) => { emitted.push(m); };
    try {
      const b = await run(broken, google());
      t(b.domains![RFB].insights === "failed" && b.domains![RFB].insightsReason === "internal_error" && b.domains!["finn-tannlege.com"].insights === "stored", "J21: a database error on one domain does not stop the others");
    } finally { console.error = realError; }

    const dbFail = newDb();
    const failing = await run(dbFail, google({ query: (site) => (site.includes("opplevagent") ? { status: 403, body: { error: { code: 403 } } } : null) }));
    t(failing.domains!["opplevagent.no"].insights === "no_access" && failing.domains![RFB].insights === "stored" && failing.domains!["finn-tannlege.com"].insights === "stored", "J8: 403 on one domain does not stop the others");
    t((await run(dbFail, google())).domains!["opplevagent.no"].insights === "stored", "J9: and it is tried again on the next run");
    const dbAi = newDb();
    const noAi = await run(dbAi, google({ query: (_s, b) => (b.scope ? { status: 400, body: { error: { code: 400 } } } : null) }));
    t(noAi.domains![RFB].insights === "stored" && noAi.domains![RFB].insightsReason === "ai_http_400" && searchInsightsSummary(dbAi, ENV).domains[0].ai === null, "J10: without AI numbers the rest is stored, and `ai` is null, not 0");
    t(/did not give the AI numbers/.test(insightRowsView(dbAi, "ai_page", q()).note ?? "") && (await run(dbAi, google())).domains![RFB].insights === "stored" && insightRowsView(dbAi, "ai_page", q()).total === 1, "J22: the AI view says so, and the next run asks again");

    const count = (gg: { calls: Call[] }) => gg.calls.filter((c) => c.url === URL_INSPECTION_ENDPOINT).length;
    const denied = google({ inspect: () => ({ status: 403, body: { error: { code: 403 } } }) });
    const d403 = await run(newDb(), denied);
    t(count(denied) === 3 && d403.domains![RFB].inspectionReason === "http_403" && d403.domains![RFB].insights === "stored", "J11: 403 on inspection stops at the first address of each domain; the searches are stored");
    const many = Array.from({ length: 30 }, (_, i) => `<loc>${HOST}/p${i}</loc>`).join("");
    const down = google({ inspect: () => ({ status: 500 }), sitemap: () => ({ status: 200, text: many }) });
    await run(newDb(), down);
    t(count(down) === INDEX_SAMPLE_MAX_FAILURES, `J12: stops after ${INDEX_SAMPLE_MAX_FAILURES} failures in a row (other hosts in the sitemap are not checked)`);
    const mapOf = (n: number) => () => ({ status: 200, text: Array.from({ length: n }, (_, i) => `<loc>${HOST}/p${i}</loc>`).join("") });
    let asked = 0;
    const quota = google({ sitemap: mapOf(80), inspect: () => (++asked > 6 ? { status: 429 } : { status: 200, body: { inspectionResult: { indexStatusResult: { verdict: "PASS" } } } }) });
    const dbQ = newDb();
    const cut = await run(dbQ, quota);
    t(cut.domains![RFB].inspected === 6 && cut.domains![RFB].inspectionReason === "http_429" && count(quota) === 7, "J23: a spent quota stops the check at once");
    const rest = google({ sitemap: mapOf(80) });
    const done = await run(dbQ, rest);
    t(done.domains![RFB].inspected === INDEX_SAMPLE_PER_DOMAIN - 6 && count(rest) === INDEX_SAMPLE_PER_DOMAIN - 6 && indexingView(dbQ, q()).checked === INDEX_SAMPLE_PER_DOMAIN, "J24: the next run goes on where it stopped");
    const again = google({ sitemap: mapOf(80) });
    await run(dbQ, again);
    t(count(again) === 0, "J25: a full sample is not asked for again");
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
    eq([sum.status, searchInsightsSummary(vdb, {}).status, searchInsightsSummary(vdb, { ...ENV, SEARCH_INSIGHTS_ENABLED: "0" }).status], ["on", "not_configured", "disabled"], "V16: the summary says whether the job is on");
    const empty = searchInsightsSummary(vdb, ENV).domains[1] as any;
    t(empty.week === WEEK && empty.queries.rows === 0, "V5: a domain with no rows is stored as zero, not missing");
    eq(gapsView(vdb, q()).rows, [{ query: "solberg gård", clicks: 0, impressions: 90, position: 15, shownPage: `${HOST}/stavanger`, shownPosition: 14 }], "V6: a search past the first ten, with the page Google shows most");
    t(gapsView(vdb, q({ minImpressions: 1 })).total === 2, "V7: minImpressions is respected");
    const profiles: Record<string, [string, string[], string[]?]> = { "tynn-gard": ["a1", ["about", "images"]], "full-gard": ["a2", ["images"]], "gammelt-navn": ["a1", ["about", "images"]] };
    const lookup = (slug: string) => {
      const p = profiles[slug];
      return p ? { id: p[0], name: p[0], slug, city: "Oslo", missing: p[1], faults: p[2] ?? [], lastEnrichedAt: null, siteDownSince: null } : null;
    };
    eq(producersView(vdb, q(), lookup).rows.map((r) => [r.agentId, r.impressions, r.score]), [["a2", 900, 910], ["a1", 400, 820]], "V8: nb and en count as one profile, highest score first, unknown profiles left out");
    profiles["borte-gard"] = profiles["gammelt-navn"];
    eq(producersView(vdb, q({ limit: 1 }), lookup).rows.map((r) => [r.agentId, r.impressions]), [["a1", 900]], "V13: an earlier name counts as the same profile");
    profiles["full-gard"] = ["a2", []];
    t(producersView(vdb, q(), lookup).total === 1, "V14: a complete profile is left out");
    profiles["full-gard"] = ["a2", [], ["text"]];
    const unseen = () => ["full-gard", "usett-gard", "tynn-gard"].map((s) => lookup(s) ?? { id: "a9", name: "a9", slug: s, city: "Oslo", missing: ["about"], faults: [], lastEnrichedAt: null, siteDownSince: null });
    eq([producersView(vdb, q(), lookup, unseen), producersView(vdb, q({ minImpressions: 0 }), lookup, unseen)].map((l) => l.rows.map((r) => [r.agentId, r.score])),
      [[["a2", 2730], ["a1", 1820]], [["a2", 2730], ["a1", 1820], ["a9", 10]]], "V17: something wrong counts as three missing; a profile nobody sees is listed only with minImpressions 0");
    eq(insightRowsView(vdb, "ai_page", q()).rows, [{ page: `${HOST}/oslo`, clicks: 2, impressions: 150, ctr: 0.0133 }], "V9: AI rows have no position");
    const lim = insightRowsView(vdb, "page", q({ limit: 2 }));
    t(lim.total === 5 && lim.rows.length === 2, "V10: limit cuts the list, total does not change");
    const idx = indexingView(vdb, q());
    eq([idx.checked, idx.indexed, idx.groups["/produsent/*"]], [2, 1, { checked: 1, indexed: 0, coverage: { "Crawled - currently not indexed": 1 } }], "V11: indexing per address group");
    t(insightRowsView(vdb, "page", q({ week: "2026-09-28" })).week === null, "V15: a week that is not stored gives nothing, not another week");
    const none = newDb();
    t(gapsView(none, q()).week === null && indexingView(none, q()).week === null && (searchInsightsSummary(none, ENV).domains[0] as any).week === null, "V12: nothing stored yet gives empty answers");

    // ── admin route ──
    {
      const initMod = require("../database/init") as typeof import("../database/init");
      const restoreDb = initMod.__pinInMemoryDbForTesting();
      const { marketplaceRegistry } = require("./marketplace-registry") as any;
      const prev = { a: process.env.ADMIN_KEY, b: process.env.ANALYTICS_ADMIN_KEY };
      try {
        const rdb = initMod.getDb();
        const TEXT = "Gården i Oslo lager ost av egen melk og selger den i gårdsbutikken";
        const agent = rdb.prepare("INSERT INTO agents (id, name, description, provider, contact_email, url, role, api_key, city) VALUES (?, ?, 'd', 'p', 'e', 'u', 'producer', ?, 'Oslo')");
        agent.run("a1", "Tynn Gård", "k1");
        agent.run("a2", "Full Gård", "k2");
        rdb.prepare("INSERT INTO agent_knowledge (agent_id, about, address, website, phone, opening_hours, products, images) VALUES ('a2', ?, 'Veien 1', 'https://x.no', '1', '[{\"day\":\"mon\"}]', '[{\"name\":\"Ost\"}]', '[\"i\"]')").run(TEXT.padEnd(79, "a") + ".");
        // Filled in, in the forms the owner portal and older rows have; a text of 79 characters is thin.
        agent.run("a3", "Borte Gård", "k3");
        rdb.prepare("INSERT INTO agent_knowledge (agent_id, about, address, website, email, opening_hours, products, images) VALUES ('a3', ?, 'Veien 2', 'https://y.no', 'e', '\"Man-fre 10-16\"', 'Ost, honning', '[\"i\"]')").run(TEXT.padEnd(78, "a") + ".");
        rdb.prepare("UPDATE agents SET is_vetted = 1").run();
        marketplaceRegistry._agentsCache = null;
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
        eq(producers.body.rows.map((r: any) => [r.agentId, r.city, r.missing]), [
          ["a1", "Oslo", ["about", "address", "website", "contact", "opening_hours", "products", "images"]],
          ["a3", "Oslo", ["about"]],
        ], "R4: what each profile lacks; opening hours and products written as text are not missing");
        rdb.prepare("UPDATE agent_knowledge SET about = 'Hjem Produkter Om oss Kontakt Hjem Produkter Om oss Kontakt Handlekurv Logg inn Meny Butikk Galleri' WHERE agent_id = 'a2'").run();
        rdb.prepare("UPDATE agent_knowledge SET homepage_unreachable_since = '2026-10-01' WHERE agent_id = 'a2'").run();
        eq((await get(`/?view=producers&domain=${RFB}`)).body.rows.filter((r: any) => r.agentId === "a2").map((r: any) => [r.missing, r.faults, r.siteDownSince]), [[[], ["text"], "2026-10-01"]],
          "R8: a complete profile with a menu for its text is on the list, with the date its site went down");
        agent.run("a4", "Usett Gård", "k4");
        rdb.prepare("UPDATE agents SET is_vetted = 1 WHERE id = 'a4'").run();
        marketplaceRegistry._agentsCache = null;
        const seen = async (u: string) => (await get(`/?view=producers&domain=${RFB}${u}`)).body.rows.some((r: any) => r.agentId === "a4");
        eq([await seen(""), await seen("&minImpressions=0")], [false, true], "R9: a profile nobody sees in Google is listed only with minImpressions=0");
        const other = await get("/?view=producers&domain=opplevagent.no&minImpressions=0");
        eq([other.status, typeof other.body.week, other.body.rows], [200, "string", []], "R10: another site's list has no Rett fra Bonden profiles");
        rdb.prepare("INSERT INTO agent_claims (id, agent_id, claimant_name, claimant_email, status) VALUES ('c1', 'a1', 'n', 'e', 'verified'), ('c2', 'a3', 'n', 'e', 'pending')").run();
        eq((await get(`/?view=producers&domain=${RFB}`)).body.rows.filter((r: any) => r.agentId !== "a2").map((r: any) => [r.agentId, r.claimed]).sort(), [["a1", true], ["a3", false]],
          "R11: a profile its owner has taken over is marked");
        rdb.prepare("UPDATE agents SET claimed_at = '2026-12-01' WHERE id = 'a3'").run();
        eq((await get(`/?view=producers&domain=${RFB}`)).body.rows.find((r: any) => r.agentId === "a3")?.claimed, true, "R13: also one taken over without a claim (activation link)");
        rdb.prepare("UPDATE agents SET claimed_at = NULL WHERE id = 'a3'").run();
        rdb.prepare("DELETE FROM agents WHERE id = 'a4'").run();
        const gone = await get(`/?view=producers&domain=${RFB}&minImpressions=0`);
        eq([gone.status, gone.body.rows?.some((r: any) => r.agentId === "a4")], [200, false], "R12: a profile deleted a moment ago is left out, and the list still answers");
        rdb.prepare("DELETE FROM agent_knowledge WHERE agent_id = 'a2'").run();
        rdb.prepare("UPDATE agents SET is_vetted = 0 WHERE id = 'a2'").run();
        rdb.prepare("UPDATE agents SET is_vetted = 0 WHERE id = 'a1'").run();
        marketplaceRegistry._agentsCache = null;
        eq((await get(`/?view=producers&domain=${RFB}`)).body.rows.map((r: any) => r.agentId), ["a3"], "R7: a profile that is not public is left out");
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
        marketplaceRegistry._agentsCache = null;
      }
    }

    // ── scheduler and index.ts ──
    {
      const timers: number[] = [];
      const started = startSearchInsightsScheduler({ getDb: newDb, env: ENV, log, setTimeoutFn: (_f, ms) => { timers.push(ms); }, setIntervalFn: (_f, ms) => { timers.push(ms); } });
      eq([started.started, timers], [true, [SEARCH_INSIGHTS_BOOT_DELAY_MS, 86_400_000]], "D1: first run after the boot delay, then every 24 h");
      let tick: () => void = () => {};
      const sdb = newDb();
      startSearchInsightsScheduler({ getDb: () => sdb, env: ENV, log, setTimeoutFn: (f) => { tick = f; }, setIntervalFn: () => {}, run: { fetchImpl: google().fetchImpl, now: () => NOW } });
      tick();
      for (let i = 0; i < 200 && (searchInsightsSummary(sdb, ENV).domains[2] as any).week === null; i++) await new Promise((r) => setTimeout(r, 5));
      t((searchInsightsSummary(sdb, ENV).domains[2] as any).week === WEEK, "D6: the timer runs the job");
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
