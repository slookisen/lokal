// ─── Search insights: what people search for, and which pages they see ──────
// A2A dev-request 2026-12-24-sokeinnsikt-per-sok-og-side.
//
// search-console-fetch.ts stores one total per domain and week. That says how
// the sites do, not what to improve. This job stores, once per target week and
// for the 28 days up to and including it:
//   1. search_insights: the most seen (and most clicked) queries, pages and
//      query+page pairs per domain, and the pages shown in Google's AI answers,
//      from Search Analytics;
//   2. search_insights_runs: one row per domain and window with sums over ALL
//      rows Google returned, before trimming (position groups, page groups);
//   3. search_index_samples: Google's indexing status for a small sample of
//      addresses from the site's own sitemap (URL Inspection).
// GET /admin/analytics/search-insights reads them (routes/admin-search-insights.ts).
//
// Read-only towards Google, same service account, same secrets handling and
// same kill switch (SEARCH_CONSOLE_FETCH_ENABLED=0) as search-console-fetch.ts,
// plus its own: SEARCH_INSIGHTS_ENABLED=0. Google leaves rare queries out of
// the query list, so query sums are lower than page sums; the run row has both.
//
// Failures carry fixed reason codes, never response text (SearchConsoleFailure).

import * as crypto from "crypto";
import type Database from "better-sqlite3";
import {
  SEARCH_CONSOLE_CHECK_INTERVAL_MS,
  SEARCH_CONSOLE_DOMAINS,
  type SearchConsoleDomain,
  type SearchConsoleFailure,
} from "../config/search-consoles";
import {
  INDEX_SAMPLE_KEEP_WEEKS,
  INDEX_SAMPLE_MAX_FAILURES,
  INDEX_SAMPLE_MAX_SITEMAP_BYTES,
  INDEX_SAMPLE_MIN_PER_GROUP,
  INDEX_SAMPLE_PER_DOMAIN,
  POSITION_BUCKETS,
  POSITION_BUCKET_MIN_IMPRESSIONS,
  SEARCH_INSIGHTS_KEEP,
  SEARCH_INSIGHTS_KEEP_WEEKS,
  SEARCH_INSIGHTS_ROW_LIMIT,
  SEARCH_INSIGHTS_WINDOW_DAYS,
  SEARCH_INSIGHT_KINDS,
  type PositionBucketKey,
  type SearchInsightKind,
} from "../config/search-insights";
import { runExclusiveBootJob, SEARCH_INSIGHTS_BOOT_DELAY_MS, yieldToEventLoop } from "./boot-job-gate";
import { trackJob } from "./event-loop-monitor";
import {
  GSC_API_BASE,
  checkGsc,
  googleRequest,
  gscHasAccess,
  hasGscSecret,
  isSearchConsoleFetchEnabled,
  needsSearchConsoleFetch,
  readGscCredentials,
  redactSecrets,
  targetSearchConsoleWeek,
  type GscDeps,
} from "./search-console-fetch";
import { addDays } from "./traffic-history-compute";

type Db = Database.Database;

export const URL_INSPECTION_ENDPOINT = "https://searchconsole.googleapis.com/v1/urlInspection/index:inspect";

// ── Storage ───────────────────────────────────────────────────────────

export const SEARCH_INSIGHTS_DDL: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS search_insights (
        domain TEXT NOT NULL,
        week TEXT NOT NULL,
        kind TEXT NOT NULL,
        query TEXT NOT NULL DEFAULT '',
        page TEXT NOT NULL DEFAULT '',
        clicks INTEGER NOT NULL,
        impressions INTEGER NOT NULL,
        position REAL NOT NULL,
        PRIMARY KEY (domain, week, kind, query, page)
      ) WITHOUT ROWID`,
  `CREATE TABLE IF NOT EXISTS search_insights_runs (
        domain TEXT NOT NULL,
        week TEXT NOT NULL,
        window_start TEXT NOT NULL,
        window_end TEXT NOT NULL,
        summary TEXT NOT NULL,
        fetched_at TEXT NOT NULL,
        PRIMARY KEY (domain, week)
      )`,
  `CREATE TABLE IF NOT EXISTS search_index_samples (
        domain TEXT NOT NULL,
        week TEXT NOT NULL,
        url TEXT NOT NULL,
        page_group TEXT NOT NULL,
        verdict TEXT NOT NULL,
        coverage TEXT NOT NULL,
        last_crawl TEXT,
        canonical_ok INTEGER,
        checked_at TEXT NOT NULL,
        PRIMARY KEY (domain, week, url)
      )`,
];

const ensuredDbs = new WeakSet<object>();

export function ensureSearchInsightsTables(db: Db): void {
  if (ensuredDbs.has(db)) return;
  for (const ddl of SEARCH_INSIGHTS_DDL) db.exec(ddl);
  ensuredDbs.add(db);
}

export interface SearchInsightRow {
  query: string;
  page: string;
  clicks: number;
  impressions: number;
  /** Average position; 0 for ai_page, where Google gives none. */
  position: number;
}

// ── Pure helpers ──────────────────────────────────────────────────────

/** Path of a page address on the site, without query string and fragment; null for another host. */
export function pagePath(page: string, domain: string): string | null {
  let u: URL;
  try {
    u = new URL(page);
  } catch {
    return null;
  }
  if (u.hostname.toLowerCase().replace(/^www\./, "") !== domain) return null;
  return u.pathname || "/";
}

/**
 * The group an address belongs to, from its path alone, so a new page type needs no change here:
 * "/" for the front page, "/oslo" -> "/*", "/produsent/x" -> "/produsent/*", and the same under
 * "/en" ("/en/produsent/x" -> "/en/produsent/*").
 */
export function pageGroup(path: string): string {
  const segments = path.split("/").filter(Boolean);
  const prefix = segments[0] === "en" ? "/en" : "";
  if (prefix) segments.shift();
  if (segments.length === 0) return prefix || "/";
  return segments.length === 1 ? `${prefix}/*` : `${prefix}/${segments[0]}/*`;
}

export function positionBucket(position: number): PositionBucketKey {
  return POSITION_BUCKETS.find((b) => position < b.max)!.key;
}

/** Search Analytics body -> rows; null when it is not the documented shape (no rows = no data). */
export function parseInsightRows(body: any, kind: SearchInsightKind): SearchInsightRow[] | null {
  const list = body?.rows;
  if (list === undefined) return body && typeof body === "object" ? [] : null;
  if (!Array.isArray(list)) return null;
  const dims = SEARCH_INSIGHT_KINDS[kind].dimensions;
  const out: SearchInsightRow[] = [];
  for (const r of list) {
    if (!Array.isArray(r?.keys) || r.keys.length !== dims.length) return null;
    const row: SearchInsightRow = {
      query: "",
      page: "",
      clicks: Number(r.clicks) || 0,
      impressions: Number(r.impressions) || 0,
      position: Number(r.position) || 0,
    };
    dims.forEach((d, i) => { row[d] = String(r.keys[i]); });
    out.push(row);
  }
  return out;
}

/** The `keep` most seen rows, plus the `keep` most clicked ones that are not among them. */
export function trimInsightRows(rows: readonly SearchInsightRow[], keep: number): SearchInsightRow[] {
  if (rows.length <= keep) return [...rows];
  const bySeen = [...rows].sort((a, b) => b.impressions - a.impressions || b.clicks - a.clicks);
  const kept = new Set(bySeen.slice(0, keep));
  const byClicks = rows.filter((r) => r.clicks > 0).sort((a, b) => b.clicks - a.clicks || b.impressions - a.impressions);
  for (const r of byClicks.slice(0, keep)) kept.add(r);
  return [...kept];
}

export interface GroupSum {
  rows: number;
  clicks: number;
  impressions: number;
  /** Average position weighted by impressions; null without impressions. */
  position: number | null;
}

function sumBy(rows: readonly SearchInsightRow[], key: (r: SearchInsightRow) => string): Record<string, GroupSum> {
  const acc: Record<string, GroupSum & { weighted: number }> = {};
  for (const r of rows) {
    const g = (acc[key(r)] ??= { rows: 0, clicks: 0, impressions: 0, position: null, weighted: 0 });
    g.rows++;
    g.clicks += r.clicks;
    g.impressions += r.impressions;
    g.weighted += r.position * r.impressions;
  }
  const out: Record<string, GroupSum> = {};
  for (const [k, { weighted, ...g }] of Object.entries(acc).sort((a, b) => b[1].impressions - a[1].impressions)) {
    out[k] = { ...g, position: g.impressions > 0 ? Math.round((weighted / g.impressions) * 10) / 10 : null };
  }
  return out;
}

export interface InsightSummary {
  queries: GroupSum;
  pages: GroupSum;
  /** Queries by average position. */
  positionBuckets: Record<string, GroupSum>;
  /** Pages by address group (pageGroup). */
  pageGroups: Record<string, GroupSum>;
  /** The part of `pages` that was shown in Google's AI answers, by address group; null when Google did not answer. */
  ai: { all: Omit<GroupSum, "position">; pageGroups: Record<string, Omit<GroupSum, "position">> } | null;
  /** True when Google returned as many rows as we asked for: there may be more. */
  truncated: boolean;
}

const EMPTY_SUM: GroupSum = { rows: 0, clicks: 0, impressions: 0, position: null };

function withoutPosition({ rows, clicks, impressions }: GroupSum): Omit<GroupSum, "position"> {
  return { rows, clicks, impressions };
}

/** One window's rows. The AI numbers are an extra: null when that one request failed, and the rest still counts. */
export type InsightRows = Record<Exclude<SearchInsightKind, "ai_page">, SearchInsightRow[]> & { ai_page: SearchInsightRow[] | null };

export function summarizeInsights(domain: string, rows: Readonly<InsightRows>): InsightSummary {
  const total = (list: readonly SearchInsightRow[]) => sumBy(list, () => "all").all ?? { ...EMPTY_SUM };
  const group = (r: SearchInsightRow) => {
    const p = pagePath(r.page, domain);
    return p === null ? "other-host" : pageGroup(p);
  };
  return {
    queries: total(rows.query),
    pages: total(rows.page),
    positionBuckets: sumBy(rows.query, (r) => positionBucket(r.position)),
    pageGroups: sumBy(rows.page, group),
    ai: rows.ai_page && {
      all: withoutPosition(total(rows.ai_page)),
      pageGroups: Object.fromEntries(Object.entries(sumBy(rows.ai_page, group)).map(([k, g]) => [k, withoutPosition(g)])),
    },
    truncated: Object.values(rows).some((list) => (list?.length ?? 0) >= SEARCH_INSIGHTS_ROW_LIMIT),
  };
}

/**
 * The site's own click rate in the top group, used to estimate what a query would give there.
 * Our own numbers, not a published curve: null when the group has too few impressions to say.
 */
export function topBucketCtr(summary: Pick<InsightSummary, "positionBuckets">): number | null {
  const top = summary.positionBuckets["1-3"];
  return top && top.impressions >= POSITION_BUCKET_MIN_IMPRESSIONS ? top.clicks / top.impressions : null;
}

/**
 * Pick addresses to check, spread over the address groups: each group first gets
 * INDEX_SAMPLE_MIN_PER_GROUP, the rest goes to groups by size. Which ones is decided by a hash of
 * week and address, so a week always gives the same sample and the next week a different one.
 */
export function sampleUrls(urls: readonly string[], domain: string, week: string, total = INDEX_SAMPLE_PER_DOMAIN): { url: string; group: string }[] {
  const groups = new Map<string, { url: string; group: string; h: string }[]>();
  for (const url of new Set(urls)) {
    const path = pagePath(url, domain);
    if (path === null) continue;
    const group = pageGroup(path);
    const h = crypto.createHash("sha1").update(`${week}|${url}`).digest("hex");
    if (!groups.has(group)) groups.set(group, []);
    groups.get(group)!.push({ url, group, h });
  }
  const sorted = [...groups.values()].sort((a, b) => b.length - a.length);
  for (const g of sorted) g.sort((a, b) => (a.h < b.h ? -1 : 1));
  const all = sorted.reduce((n, g) => n + g.length, 0);
  const picked: { url: string; group: string }[] = [];
  const take = (g: { url: string; group: string }[], n: number) => {
    for (const { url, group } of g.splice(0, Math.max(0, Math.min(n, total - picked.length)))) picked.push({ url, group });
  };
  const share = sorted.map((g) => Math.floor((g.length / Math.max(1, all)) * total));
  for (const g of sorted) take(g, INDEX_SAMPLE_MIN_PER_GROUP);
  sorted.forEach((g, i) => take(g, share[i] - INDEX_SAMPLE_MIN_PER_GROUP));
  for (const g of sorted) take(g, total);
  // One from each group in turn, so a check that stops early has still seen every kind of page.
  const turn = new Map<string, number>();
  return picked
    .map((p) => {
      const n = turn.get(p.group) ?? 0;
      turn.set(p.group, n + 1);
      return { p, n };
    })
    .sort((a, b) => a.n - b.n)
    .map((x) => x.p);
}

// ── Kill switch ───────────────────────────────────────────────────────

/** On unless SEARCH_INSIGHTS_ENABLED or SEARCH_CONSOLE_FETCH_ENABLED is 0 / false / off / no. */
export function isSearchInsightsEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const v = (env.SEARCH_INSIGHTS_ENABLED ?? "").trim().toLowerCase();
  return !["0", "false", "off", "no"].includes(v) && isSearchConsoleFetchEnabled(env);
}

// ── Fetch ─────────────────────────────────────────────────────────────

type Fetched<T> = { ok: true; value: T } | { ok: false; failure: SearchConsoleFailure };

export function insightsWindow(week: string): { start: string; end: string } {
  const end = addDays(week, 6);
  return { start: addDays(end, -(SEARCH_INSIGHTS_WINDOW_DAYS - 1)), end };
}

async function fetchKind(token: string, siteUrl: string, week: string, kind: SearchInsightKind, deps: GscDeps): Promise<Fetched<SearchInsightRow[]>> {
  const { start, end } = insightsWindow(week);
  const r = await googleRequest(
    `${GSC_API_BASE}sites/${encodeURIComponent(siteUrl)}/searchAnalytics/query`,
    {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({
        startDate: start,
        endDate: end,
        type: "web",
        dataState: "final",
        ...SEARCH_INSIGHT_KINDS[kind],
        rowLimit: SEARCH_INSIGHTS_ROW_LIMIT,
      }),
    },
    deps,
  );
  if (!r.ok) return r.failure.reason === "http_403" ? { ok: false, failure: { status: "no_access", reason: "http_403" } } : r;
  const rows = parseInsightRows(r.body, kind);
  return rows ? { ok: true, value: rows } : { ok: false, failure: { status: "error", reason: "unexpected_response" } };
}

/**
 * Replace one domain's window and drop windows older than SEARCH_INSIGHTS_KEEP_WEEKS. Without new
 * AI numbers (rows.ai_page null) the ones already stored for the window stay.
 */
export function storeInsights(
  db: Db,
  domain: string,
  week: string,
  rows: Readonly<InsightRows>,
  summary: InsightSummary,
  fetchedAt: string,
): number {
  ensureSearchInsightsTables(db);
  const insert = db.prepare(
    "INSERT OR REPLACE INTO search_insights (domain, week, kind, query, page, clicks, impressions, position) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
  );
  const { start, end } = insightsWindow(week);
  const oldest = addDays(week, -7 * (SEARCH_INSIGHTS_KEEP_WEEKS - 1));
  let n = 0;
  db.transaction(() => {
    const before = rows.ai_page === null ? storedSummary(db, domain, week)?.ai ?? null : null;
    db.prepare("DELETE FROM search_insights WHERE domain = ? AND (week < ? OR (week = ? AND NOT (kind = 'ai_page' AND ?)))").run(domain, oldest, week, before ? 1 : 0);
    for (const kind of Object.keys(SEARCH_INSIGHT_KINDS) as SearchInsightKind[]) {
      for (const r of trimInsightRows(rows[kind] ?? [], SEARCH_INSIGHTS_KEEP[kind])) {
        insert.run(domain, week, kind, r.query, r.page, r.clicks, r.impressions, Math.round(r.position * 100) / 100);
        n++;
      }
    }
    db.prepare(
      "INSERT OR REPLACE INTO search_insights_runs (domain, week, window_start, window_end, summary, fetched_at) VALUES (?, ?, ?, ?, ?, ?)",
    ).run(domain, week, start, end, JSON.stringify(before ? { ...summary, ai: before } : summary), fetchedAt);
  })();
  return n;
}

function storedSummary(db: Db, domain: string, week: string): InsightSummary | null {
  const run = db.prepare("SELECT summary FROM search_insights_runs WHERE domain = ? AND week = ?").get(domain, week) as { summary: string } | undefined;
  return run ? JSON.parse(run.summary) : null;
}

const SITEMAP_LOC_RE = /<loc>\s*([^<\s]+)\s*<\/loc>/g;

/** Addresses in the site's own sitemap.xml (not an index: all three sites serve one file). */
async function readSitemap(domain: string, deps: GscDeps): Promise<Fetched<string[]>> {
  try {
    const res = await (deps.fetchImpl ?? fetch)(`https://${domain}/sitemap.xml`, {
      headers: { "User-Agent": "rfb-search-insights/1.0 (own sitemap check; bot)" },
      signal: AbortSignal.timeout(deps.timeoutMs ?? 60_000),
    });
    if (res.status !== 200) return { ok: false, failure: { status: "error", reason: `sitemap_http_${res.status}` } };
    const xml = await res.text();
    if (xml.length > INDEX_SAMPLE_MAX_SITEMAP_BYTES) return { ok: false, failure: { status: "error", reason: "sitemap_too_large" } };
    const urls = [...xml.matchAll(SITEMAP_LOC_RE)].map((m) => m[1].replace(/&amp;/g, "&"));
    return urls.length ? { ok: true, value: urls } : { ok: false, failure: { status: "error", reason: "sitemap_empty" } };
  } catch {
    return { ok: false, failure: { status: "error", reason: "sitemap_network" } };
  }
}

export interface IndexSample {
  verdict: string;
  coverage: string;
  lastCrawl: string | null;
  /** Google chose the address itself as canonical; null when it has not chosen one. */
  canonicalOk: boolean | null;
}

/** The same address, whether or not the front page is written with its slash. */
function sameAddress(a: string, b: string): boolean {
  try {
    return new URL(a).href === new URL(b).href;
  } catch {
    return a === b;
  }
}

export function parseInspection(body: any, url: string): IndexSample | null {
  const s = body?.inspectionResult?.indexStatusResult;
  if (!s || typeof s !== "object") return null;
  const text = (v: unknown, max: number) => (typeof v === "string" ? v.slice(0, max) : "");
  const canonical = text(s.googleCanonical, 2000);
  return {
    verdict: text(s.verdict, 40) || "UNKNOWN",
    coverage: text(s.coverageState, 120) || "unknown",
    lastCrawl: /^\d{4}-\d{2}-\d{2}T/.test(s.lastCrawlTime ?? "") ? s.lastCrawlTime : null,
    canonicalOk: canonical ? sameAddress(canonical, url) : null,
  };
}

/**
 * Check this week's sample, going on where an earlier run stopped (a restart, a spent quota, a
 * failure): an address that is stored for the week is not asked for again.
 */
async function sampleIndexing(
  db: Db,
  token: string,
  siteUrl: string,
  domain: string,
  week: string,
  deps: GscDeps,
  now: () => Date,
): Promise<{ checked: number; failure: SearchConsoleFailure | null }> {
  const stored = new Set(
    (db.prepare("SELECT url FROM search_index_samples WHERE domain = ? AND week = ?").all(domain, week) as { url: string }[]).map((r) => r.url),
  );
  if (stored.size >= INDEX_SAMPLE_PER_DOMAIN) return { checked: 0, failure: null };
  const sitemap = await readSitemap(domain, deps);
  if (!sitemap.ok) return { checked: 0, failure: sitemap.failure };
  const insert = db.prepare(
    "INSERT OR REPLACE INTO search_index_samples (domain, week, url, page_group, verdict, coverage, last_crawl, canonical_ok, checked_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
  );
  let checked = 0;
  let inARow = 0;
  let failure: SearchConsoleFailure | null = null;
  const left = sampleUrls(sitemap.value, domain, week).filter((s) => !stored.has(s.url));
  for (const { url, group } of left.slice(0, INDEX_SAMPLE_PER_DOMAIN - stored.size)) {
    const r = await googleRequest(
      URL_INSPECTION_ENDPOINT,
      {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({ inspectionUrl: url, siteUrl }),
      },
      deps,
    );
    const s = r.ok ? parseInspection(r.body, url) : null;
    if (!s) {
      failure = r.ok ? { status: "error", reason: "unexpected_response" } : r.failure;
      // The key may not use URL Inspection on this property, or the quota is spent: asking again will not help.
      if (failure.status !== "error" || failure.reason === "http_429" || ++inARow >= INDEX_SAMPLE_MAX_FAILURES) break;
      continue;
    }
    inARow = 0;
    insert.run(domain, week, url, group, s.verdict, s.coverage, s.lastCrawl, s.canonicalOk === null ? null : s.canonicalOk ? 1 : 0, now().toISOString());
    checked++;
  }
  db.prepare("DELETE FROM search_index_samples WHERE domain = ? AND week < ?").run(domain, addDays(week, -7 * (INDEX_SAMPLE_KEEP_WEEKS - 1)));
  return { checked, failure };
}

// ── Job ───────────────────────────────────────────────────────────────

/** What the last run did for one domain, for the admin GET. In memory: it is empty after a restart. */
export interface DomainRunNote {
  week: string;
  at: string;
  insights: "stored" | "already_stored" | "failed" | "no_access";
  insightsReason: string | null;
  inspected: number;
  inspectionReason: string | null;
}

export interface SearchInsightsRunSummary {
  skipped?: "disabled" | "unconfigured" | "already_running";
  failure?: SearchConsoleFailure;
  week?: string;
  domains?: Record<string, DomainRunNote>;
}

let running = false;
let lastRun: SearchInsightsRunSummary | null = null;

export function __resetSearchInsightsForTesting(): void {
  running = false;
  lastRun = null;
}

export interface SearchInsightsRunOptions {
  db: Db;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  now?: () => Date;
  timeoutMs?: number;
  log?: (msg: string) => void;
  domains?: readonly SearchConsoleDomain[];
}

/**
 * Fetch again a window that was stored before Google's last days had settled (the weekly totals
 * have the same rule), or whose AI numbers Google did not give. A failed fetch leaves the old rows.
 */
function needsFetch(db: Db, domain: string, week: string, now: Date): boolean {
  const run = db.prepare("SELECT fetched_at, summary FROM search_insights_runs WHERE domain = ? AND week = ?").get(domain, week) as
    { fetched_at: string; summary: string } | undefined;
  if (!run) return true;
  return needsSearchConsoleFetch(week, run.fetched_at, now) || (JSON.parse(run.summary) as InsightSummary).ai === null;
}

async function runDomain(db: Db, token: string, siteUrl: string, domain: string, week: string, deps: GscDeps, now: () => Date, note: DomainRunNote): Promise<void> {
  if (!needsFetch(db, domain, week, now())) {
    note.insights = "already_stored";
  } else {
    const got: InsightRows = { query: [], page: [], query_page: [], ai_page: null };
    let failure: SearchConsoleFailure | null = null;
    for (const kind of Object.keys(SEARCH_INSIGHT_KINDS) as SearchInsightKind[]) {
      const r = await fetchKind(token, siteUrl, week, kind, deps);
      if (r.ok) {
        got[kind] = r.value;
      } else if (kind === "ai_page") {
        note.insightsReason = `ai_${r.failure.reason}`;
      } else {
        failure = r.failure;
        break;
      }
      await yieldToEventLoop();
    }
    if (failure) {
      note.insights = failure.status === "no_access" ? "no_access" : "failed";
      note.insightsReason = failure.reason;
    } else {
      const summary = summarizeInsights(domain, got);
      await yieldToEventLoop();
      storeInsights(db, domain, week, got, summary, now().toISOString());
      note.insights = "stored";
    }
    await yieldToEventLoop();
  }
  const s = await sampleIndexing(db, token, siteUrl, domain, week, deps, now);
  note.inspected = s.checked;
  note.inspectionReason = s.failure?.reason ?? null;
}

/** One run: for each readable domain, fetch what the target week is missing. Never throws on a Google failure. */
export async function runSearchInsightsJob(opts: SearchInsightsRunOptions): Promise<SearchInsightsRunSummary> {
  const env = opts.env ?? process.env;
  if (!isSearchInsightsEnabled(env)) return { skipped: "disabled" };
  const creds = readGscCredentials(env);
  if (!creds) return { skipped: "unconfigured" };
  if (running) return { skipped: "already_running" };
  running = true;
  const log = opts.log ?? ((m: string) => console.log(m));
  try {
    const { db } = opts;
    const now = opts.now ?? (() => new Date());
    const domains = opts.domains ?? SEARCH_CONSOLE_DOMAINS;
    // Up to 25 000 rows per answer: more than the 15 s the small weekly requests get.
    const deps: GscDeps = { fetchImpl: opts.fetchImpl, timeoutMs: opts.timeoutMs ?? 60_000, now };
    const week = targetSearchConsoleWeek(now());
    ensureSearchInsightsTables(db);
    const check = creds.ok ? await checkGsc(creds.creds, deps, domains) : creds;
    if (!check.ok) {
      lastRun = { failure: check.failure, week };
      log(`[search-insights] week=${week} ${check.failure.status}(${check.failure.reason})`);
      return lastRun;
    }
    const notes: Record<string, DomainRunNote> = {};
    for (const { domain } of domains) {
      const note: DomainRunNote = { week, at: now().toISOString(), insights: "no_access", insightsReason: null, inspected: 0, inspectionReason: null };
      notes[domain] = note;
      const property = check.matches[domain];
      if (!property || !gscHasAccess(property)) continue;
      try {
        await runDomain(db, check.accessToken, property.siteUrl, domain, week, deps, now, note);
      } catch (err: any) {
        // The database, not Google (googleRequest() does not throw): the other domains still get their turn.
        note.insightsReason = "internal_error";
        if (note.insights === "no_access") note.insights = "failed";
        console.error(`[search-insights] ${domain}: ${err?.name ?? "Error"}: ${redactSecrets(String(err?.message ?? err), [env.GSC_SERVICE_ACCOUNT_JSON])}`);
      }
      note.at = now().toISOString();
    }
    lastRun = { week, domains: notes };
    log(
      `[search-insights] week=${week} ` +
        Object.entries(notes)
          .map(([d, n]) => `${d}=${n.insights}${n.insightsReason ? `(${n.insightsReason})` : ""} inspected=${n.inspected}${n.inspectionReason ? `(${n.inspectionReason})` : ""}`)
          .join(" "),
    );
    return lastRun;
  } finally {
    running = false;
  }
}

/**
 * Called once from src/index.ts. Like the weekly console fetch: waits for the exclusive boot-job
 * gate, then makes its calls outside it, first after SEARCH_INSIGHTS_BOOT_DELAY_MS and then every
 * 24 h. A run with nothing missing makes two small calls (token and site list).
 */
export function startSearchInsightsScheduler(opts: {
  getDb: () => Db;
  env?: NodeJS.ProcessEnv;
  log?: (msg: string) => void;
  setTimeoutFn?: (fn: () => void, ms: number) => any;
  setIntervalFn?: (fn: () => void, ms: number) => any;
  run?: Omit<SearchInsightsRunOptions, "db" | "env" | "log">;
}): { started: boolean } {
  const env = opts.env ?? process.env;
  if (!isSearchInsightsEnabled(env) || !hasGscSecret(env)) return { started: false };
  const tick = () => {
    runExclusiveBootJob(() => undefined)
      .then(trackJob("search-insights", () => runSearchInsightsJob({ ...opts.run, db: opts.getDb(), env, log: opts.log })))
      .catch((err: any) => {
        console.error(
          `[search-insights] run failed (non-fatal): ${err?.name ?? "Error"}: ${redactSecrets(String(err?.message ?? err), [env.GSC_SERVICE_ACCOUNT_JSON])}`,
        );
      });
  };
  const boot = (opts.setTimeoutFn ?? setTimeout)(tick, SEARCH_INSIGHTS_BOOT_DELAY_MS);
  const interval = (opts.setIntervalFn ?? setInterval)(tick, SEARCH_CONSOLE_CHECK_INTERVAL_MS);
  boot?.unref?.();
  interval?.unref?.();
  return { started: true };
}

// ── Views for the admin GET ───────────────────────────────────────────

export const SEARCH_INSIGHT_VIEWS = ["summary", "queries", "pages", "opportunities", "gaps", "producers", "owners", "ai", "indexing"] as const;
export type SearchInsightView = (typeof SEARCH_INSIGHT_VIEWS)[number];

export interface InsightQuery {
  domain: string;
  /** Monday of the stored week; default the newest stored one. */
  week?: string;
  limit: number;
  minImpressions: number;
}

interface RunRow { week: string; window_start: string; window_end: string; summary: string; fetched_at: string }

function runRow(db: Db, domain: string, week?: string): RunRow | null {
  const cols = "SELECT week, window_start, window_end, summary, fetched_at FROM search_insights_runs WHERE domain = ?";
  return ((week
    ? db.prepare(`${cols} AND week = ?`).get(domain, week)
    : db.prepare(`${cols} ORDER BY week DESC LIMIT 1`).get(domain)) as RunRow | undefined) ?? null;
}

/** The wanted window for a view, and what a reader must know about it before the rows. */
function openRun(db: Db, q: InsightQuery): { week: string; summary: InsightSummary; purged: boolean } | null {
  ensureSearchInsightsTables(db);
  const run = runRow(db, q.domain, q.week);
  if (!run) return null;
  const summary = JSON.parse(run.summary) as InsightSummary;
  const hasRows = !!db.prepare("SELECT 1 FROM search_insights WHERE domain = ? AND week = ? LIMIT 1").get(q.domain, run.week);
  return { week: run.week, summary, purged: !hasRows && summary.pages.rows > 0 };
}

const ctr = (clicks: number, impressions: number) => (impressions > 0 ? Math.round((clicks / impressions) * 10_000) / 10_000 : 0);

function readRows(db: Db, kind: SearchInsightKind, domain: string, week: string, minImpressions: number): SearchInsightRow[] {
  return db
    .prepare(
      "SELECT query, page, clicks, impressions, position FROM search_insights WHERE domain = ? AND week = ? AND kind = ? AND impressions >= ? ORDER BY impressions DESC, clicks DESC, query, page",
    )
    .all(domain, week, kind, minImpressions) as SearchInsightRow[];
}

/** Every stored domain's run row, and what the last run in this process did. No network. */
export function searchInsightsSummary(db: Db, env: NodeJS.ProcessEnv = process.env, domains = SEARCH_CONSOLE_DOMAINS) {
  ensureSearchInsightsTables(db);
  return {
    status: !isSearchInsightsEnabled(env) ? "disabled" : !hasGscSecret(env) ? "not_configured" : "on",
    lastRun,
    domains: domains.map(({ domain }) => {
      const run = runRow(db, domain);
      return {
        domain,
        week: run?.week ?? null,
        window: run ? { start: run.window_start, end: run.window_end } : null,
        fetchedAt: run?.fetched_at ?? null,
        ...(run ? (JSON.parse(run.summary) as InsightSummary) : {}),
      };
    }),
  };
}

export interface InsightList {
  domain: string;
  week: string | null;
  /** Matching rows among those stored (SEARCH_INSIGHTS_KEEP), before `limit`. The summary has the sums over everything. */
  total: number;
  rows: Record<string, unknown>[];
  note?: string;
}

function list(q: InsightQuery, run: { week: string; purged: boolean } | null, rows: Record<string, unknown>[], note?: string): InsightList {
  const said = run?.purged ? `the rows of this week are deleted (kept for ${SEARCH_INSIGHTS_KEEP_WEEKS} weeks); its sums are kept` : note;
  return { domain: q.domain, week: run?.week ?? null, total: rows.length, rows: rows.slice(0, q.limit), ...(said ? { note: said } : {}) };
}

/** `queries`, `pages` and `ai`: the stored rows as they are, most seen first. */
export function insightRowsView(db: Db, kind: "query" | "page" | "ai_page", q: InsightQuery): InsightList {
  const run = openRun(db, q);
  if (!run) return list(q, null, []);
  const rows = readRows(db, kind, q.domain, run.week, q.minImpressions);
  return list(
    q,
    run,
    rows.map((r) => ({
      ...(kind === "query" ? { query: r.query } : { page: r.page }),
      clicks: r.clicks,
      impressions: r.impressions,
      ctr: ctr(r.clicks, r.impressions),
      ...(kind === "ai_page" ? {} : { position: r.position }),
    })),
    kind !== "ai_page"
      ? undefined
      : run.summary.ai === null
        ? "Google did not give the AI numbers for this week; an empty list says nothing"
        : "shown in Google's AI answers; Google gives no position or query for these",
  );
}

/**
 * Query+page pairs in position 4–20: seen, but below where people click. `extraClicks` is an
 * estimate: impressions × the site's own click rate in position 1–3, minus today's clicks.
 */
export function opportunitiesView(db: Db, q: InsightQuery): InsightList {
  const run = openRun(db, q);
  if (!run) return list(q, null, []);
  const topCtr = topBucketCtr(run.summary);
  const rows = readRows(db, "query_page", q.domain, run.week, q.minImpressions)
    .filter((r) => r.position >= 3.5 && r.position < 20.5)
    .map((r) => ({
      query: r.query,
      page: r.page,
      clicks: r.clicks,
      impressions: r.impressions,
      position: r.position,
      extraClicks: topCtr === null ? null : Math.max(0, Math.round((r.impressions * topCtr - r.clicks) * 10) / 10),
    }))
    .sort((a, b) => (b.extraClicks ?? 0) - (a.extraClicks ?? 0) || b.impressions - a.impressions);
  return list(
    q,
    run,
    rows,
    topCtr === null
      ? "extraClicks is null: too few impressions in position 1-3 to estimate from"
      : `extraClicks is an estimate for ${SEARCH_INSIGHTS_WINDOW_DAYS} days, from this site's own click rate in position 1-3 (${ctr(topCtr, 1)}), which includes searches for a name and so runs high`,
  );
}

/**
 * Queries where we are past the first ten results: a subject people look for and we do not have a
 * good page about, or a producer we do not have. `shownPage` is the page Google shows most for it;
 * null when that pair is not among the stored ones. Discovery and landing pages read this.
 */
export function gapsView(db: Db, q: InsightQuery): InsightList {
  const run = openRun(db, q);
  if (!run) return list(q, null, []);
  const shown = new Map<string, SearchInsightRow>();
  // Most seen first, so the first pair of a query is the page Google shows most.
  for (const r of readRows(db, "query_page", q.domain, run.week, 1)) if (!shown.has(r.query)) shown.set(r.query, r);
  const rows = readRows(db, "query", q.domain, run.week, q.minImpressions)
    .filter((r) => r.position >= 10.5)
    .map((r) => ({
      query: r.query,
      clicks: r.clicks,
      impressions: r.impressions,
      position: r.position,
      shownPage: shown.get(r.query)?.page ?? null,
      shownPosition: shown.get(r.query)?.position ?? null,
    }));
  return list(q, run, rows);
}

/** What the enrichment job needs to know about one profile. */
export interface ProducerProfile {
  id: string;
  name: string;
  /** Of its address today. */
  slug: string;
  city: string | null;
  /** Names of the fields that are missing or thin; empty when the profile is complete. */
  missing: string[];
  /** Names of the values that are visibly wrong (rfb-profile-faults.ts). */
  faults: string[];
  lastEnrichedAt: string | null;
  /** Set when three checks in a row got no answer from its own site; the job cannot read it now. */
  siteDownSince: string | null;
  /** The owner has taken over the profile and writes it. */
  claimed: boolean;
}

/**
 * Producer profiles which lack something or have something visibly wrong, most worth doing first:
 * what people already see in Google, weighed by how much there is to do. The English address and an
 * earlier name count as the same profile; `lookup` gives null for a slug without a public profile.
 * With `minImpressions` 0 the profiles nobody sees yet (`all`) are on the list too, after the same score.
 */
export function producersView(
  db: Db,
  q: InsightQuery,
  lookup: (slug: string) => ProducerProfile | null,
  all: () => ProducerProfile[] = () => [],
): InsightList {
  const run = openRun(db, q);
  if (!run) return list(q, null, []);
  const byId = new Map<string, { p: ProducerProfile; clicks: number; impressions: number }>();
  const looked = new Map<string, ProducerProfile | null>();
  for (const r of readRows(db, "page", q.domain, run.week, 1)) {
    const slug = /^(?:\/en)?\/produsent\/([a-z0-9-]+)\/?$/.exec(pagePath(r.page, q.domain) ?? "")?.[1];
    if (!slug) continue;
    if (!looked.has(slug)) looked.set(slug, lookup(slug));
    const p = looked.get(slug);
    if (!p) continue;
    const s = byId.get(p.id) ?? { p, clicks: 0, impressions: 0 };
    s.clicks += r.clicks;
    s.impressions += r.impressions;
    byId.set(p.id, s);
  }
  if (q.minImpressions === 0) for (const p of all()) if (!byId.has(p.id)) byId.set(p.id, { p, clicks: 0, impressions: 0 });
  const rows = [...byId.values()]
    .filter((s) => s.impressions >= q.minImpressions && s.p.missing.length + s.p.faults.length > 0)
    .map(({ p, clicks, impressions }) => ({
      agentId: p.id, name: p.name, city: p.city, slug: p.slug, clicks, impressions, missing: p.missing, faults: p.faults, lastEnrichedAt: p.lastEnrichedAt, siteDownSince: p.siteDownSince, claimed: p.claimed,
      score: (impressions + 10) * (p.missing.length + 3 * p.faults.length),
    }))
    .sort((a, b) => b.score - a.score || b.impressions - a.impressions);
  return list(q, run, rows, "score = (impressions + 10) × (missing fields + 3 × faults)");
}

/** Indexing status per address group, plus the checked addresses. */
export function indexingView(db: Db, q: InsightQuery) {
  ensureSearchInsightsTables(db);
  const week =
    q.week ??
    ((db.prepare("SELECT MAX(week) AS w FROM search_index_samples WHERE domain = ?").get(q.domain) as { w: string | null }).w ?? undefined);
  const rows = (week
    ? db
        .prepare(
          "SELECT url, page_group AS pageGroup, verdict, coverage, last_crawl AS lastCrawl, canonical_ok AS canonicalOk FROM search_index_samples WHERE domain = ? AND week = ? ORDER BY page_group, url",
        )
        .all(q.domain, week)
    : []) as { url: string; pageGroup: string; verdict: string; coverage: string; lastCrawl: string | null; canonicalOk: number | null }[];
  const groups: Record<string, { checked: number; indexed: number; coverage: Record<string, number> }> = {};
  for (const r of rows) {
    const g = (groups[r.pageGroup] ??= { checked: 0, indexed: 0, coverage: {} });
    g.checked++;
    if (r.verdict === "PASS") g.indexed++;
    g.coverage[r.coverage] = (g.coverage[r.coverage] ?? 0) + 1;
  }
  return {
    domain: q.domain,
    week: week ?? null,
    checked: rows.length,
    indexed: rows.filter((r) => r.verdict === "PASS").length,
    groups,
    rows: rows.slice(0, q.limit),
  };
}
