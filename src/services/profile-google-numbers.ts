// ─── Google numbers per producer profile, for three whole months ────────────
// A2A dev-request 2026-12-15-produsentloftet-p3-synlighetsrapporten-ut, slice F2.1.
//
// The owner report is to say how often a profile was shown in Google Search and
// in Google's AI answers over the last three whole months. search-insights.ts
// keeps 28-day windows trimmed to the most seen pages, so neither its period
// nor its rows can be used for that. This job stores every /produsent/ page
// Google lists for the three months, untrimmed:
//   profile_google_pages    clicks and impressions per period, kind and page address;
//   profile_google_periods  one row per period and kind that was fetched.
// kind `search` = Search Analytics by page; `ai` = the same with scope
// generativeAi (AI Overviews and AI Mode). Google counts an AI impression in
// `search` as well, so the two are never added together.
//
// A period is fetched when its last day has been over for
// SEARCH_CONSOLE_WEEK_LAG_DAYS, and once more after SEARCH_CONSOLE_WEEK_SETTLED_DAYS,
// the same rule as the weekly totals. The months are Google's days (Pacific
// Time), as in the Search Console page, so the two can be compared.
//
// A producer is told these numbers, so an answer that may be wrong is a failed
// fetch and leaves what is stored: a list with no producer page at all, a row
// without numbers, a list that may be cut short, and a second fetch of a month
// with far fewer impressions than the first (another Search Console property
// that covers only part of the site, for example).
//
// Read-only towards Google, same key and switches as search-insights.ts. Read
// by the owner report (services/owner-monthly-report.ts, slices F2.3 and F2.4)
// and at GET /admin/analytics/search-insights?view=owners.

import type Database from "better-sqlite3";
import { SEARCH_CONSOLE_CHECK_INTERVAL_MS, SEARCH_CONSOLE_DOMAINS, SEARCH_CONSOLE_WEEK_LAG_DAYS, type SearchConsoleFailure } from "../config/search-consoles";
import { SEARCH_INSIGHTS_ROW_LIMIT, SEARCH_INSIGHT_KINDS } from "../config/search-insights";
import { PROFILE_GOOGLE_BOOT_DELAY_MS, runExclusiveBootJob, yieldToEventLoop } from "./boot-job-gate";
import { trackJob } from "./event-loop-monitor";
import {
  GSC_API_BASE,
  checkGsc,
  googleRequest,
  gscHasAccess,
  hasGscSecret,
  isSearchConsoleWeekOverFor,
  isSearchConsoleWeekProvisional,
  needsSearchConsoleFetch,
  readGscCredentials,
  redactSecrets,
  type GscDeps,
} from "./search-console-fetch";
import { isSearchInsightsEnabled, pagePath, parseInsightRows, type SearchInsightRow } from "./search-insights";
import { addDays } from "./traffic-history-compute";
import { slugify } from "../utils/slug";

type Db = Database.Database;

const RFB = SEARCH_CONSOLE_DOMAINS.find((d) => d.brand === "rfb")!;

export const PROFILE_GOOGLE_MONTHS = 3;
/** Periods kept; Google itself keeps 16 months. */
export const PROFILE_GOOGLE_KEEP_PERIODS = 16;
/**
 * Requests of SEARCH_INSIGHTS_ROW_LIMIT rows before we say the list is too long to be sure it is
 * whole. Two: Google stops at 50 000 rows, and a list that fills both answers may have been cut there.
 */
export const PROFILE_GOOGLE_MAX_REQUESTS = 2;
/** A new fetch of a stored month with fewer impressions than this share of what is stored is a failed fetch. */
export const PROFILE_GOOGLE_MIN_SHARE_OF_STORED = 0.8;

export type ProfileGoogleKind = "search" | "ai";
const KINDS: Readonly<Record<ProfileGoogleKind, (typeof SEARCH_INSIGHT_KINDS)["page"]>> = {
  search: SEARCH_INSIGHT_KINDS.page,
  ai: SEARCH_INSIGHT_KINDS.ai_page,
};

// ── Period ────────────────────────────────────────────────────────────

export interface ProfileGooglePeriod {
  /** The last month, YYYY-MM. The key of the stored rows. */
  month: string;
  start: string;
  end: string;
}

const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;

export function isProfileGoogleMonth(s: string): boolean {
  return MONTH_RE.test(s);
}

function addMonths(month: string, n: number): string {
  const [y, m] = month.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1 + n, 1)).toISOString().slice(0, 7);
}

/** The PROFILE_GOOGLE_MONTHS whole months up to and including `month`. */
export function profileGooglePeriod(month: string): ProfileGooglePeriod {
  return { month, start: `${addMonths(month, 1 - PROFILE_GOOGLE_MONTHS)}-01`, end: addDays(`${addMonths(month, 1)}-01`, -1) };
}

/** The week rules in search-console-fetch.ts take a Monday and count from the day after its Sunday. */
const asWeekStart = (period: ProfileGooglePeriod) => addDays(period.end, -6);

/** The latest period whose last day has been over long enough for Google's final data. */
export function targetProfileGooglePeriod(now: Date): ProfileGooglePeriod {
  const previous = profileGooglePeriod(addMonths(now.toISOString().slice(0, 7), -1));
  return isSearchConsoleWeekOverFor(asWeekStart(previous), now, SEARCH_CONSOLE_WEEK_LAG_DAYS) ? previous : profileGooglePeriod(addMonths(previous.month, -1));
}

// ── Storage ───────────────────────────────────────────────────────────

const DDL: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS profile_google_pages (
        month TEXT NOT NULL,
        kind TEXT NOT NULL,
        page TEXT NOT NULL,
        clicks INTEGER NOT NULL,
        impressions INTEGER NOT NULL,
        PRIMARY KEY (month, kind, page)
      ) WITHOUT ROWID`,
  `CREATE TABLE IF NOT EXISTS profile_google_periods (
        month TEXT NOT NULL,
        kind TEXT NOT NULL,
        period_start TEXT NOT NULL,
        period_end TEXT NOT NULL,
        fetched_at TEXT NOT NULL,
        PRIMARY KEY (month, kind)
      )`,
];

const ensuredDbs = new WeakSet<object>();

export function ensureProfileGoogleTables(db: Db): void {
  if (ensuredDbs.has(db)) return;
  for (const ddl of DDL) db.exec(ddl);
  ensuredDbs.add(db);
}

/** The slug of a profile address, Norwegian or English; null for any other page. */
export function profileSlugOf(page: string): string | null {
  return /^(?:\/en)?\/produsent\/([^/]+)\/?$/.exec(pagePath(page, RFB.domain) ?? "")?.[1]?.toLowerCase() ?? null;
}

function storePeriod(db: Db, period: ProfileGooglePeriod, kind: ProfileGoogleKind, rows: readonly SearchInsightRow[], fetchedAt: string): void {
  const insert = db.prepare("INSERT INTO profile_google_pages (month, kind, page, clicks, impressions) VALUES (?, ?, ?, ?, ?)");
  const oldest = addMonths(period.month, 1 - PROFILE_GOOGLE_KEEP_PERIODS);
  db.transaction(() => {
    db.prepare("DELETE FROM profile_google_pages WHERE (month = ? AND kind = ?) OR month < ?").run(period.month, kind, oldest);
    db.prepare("DELETE FROM profile_google_periods WHERE month < ?").run(oldest);
    for (const r of rows) insert.run(period.month, kind, r.page, r.clicks, r.impressions);
    db.prepare("INSERT OR REPLACE INTO profile_google_periods (month, kind, period_start, period_end, fetched_at) VALUES (?, ?, ?, ?, ?)")
      .run(period.month, kind, period.start, period.end, fetchedAt);
  })();
}

// ── Fetch ─────────────────────────────────────────────────────────────

type Pages = { ok: true; rows: SearchInsightRow[] } | { ok: false; failure: SearchConsoleFailure };

/** Every profile page Google lists for the period, or a failure: never a list that may be cut short. */
async function fetchPages(token: string, siteUrl: string, period: ProfileGooglePeriod, kind: ProfileGoogleKind, deps: GscDeps): Promise<Pages> {
  const byPage = new Map<string, SearchInsightRow>();
  for (let request = 0; request < PROFILE_GOOGLE_MAX_REQUESTS; request++) {
    const r = await googleRequest(
      `${GSC_API_BASE}sites/${encodeURIComponent(siteUrl)}/searchAnalytics/query`,
      {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({
          startDate: period.start,
          endDate: period.end,
          type: "web",
          dataState: "final",
          ...KINDS[kind],
          rowLimit: SEARCH_INSIGHTS_ROW_LIMIT,
          startRow: request * SEARCH_INSIGHTS_ROW_LIMIT,
        }),
      },
      deps,
    );
    if (!r.ok) return r.failure.reason === "http_403" ? { ok: false, failure: { status: "no_access", reason: "http_403" } } : r;
    const rows = parseInsightRows(r.body, "page");
    // parseInsightRows reads a missing number as 0; here that would be told to a producer as a fact.
    const counted = (r.body?.rows ?? []).every?.((x: any) => Number.isFinite(x?.clicks) && Number.isFinite(x?.impressions));
    if (!rows || !counted) return { ok: false, failure: { status: "error", reason: "unexpected_response" } };
    for (const row of rows) if (profileSlugOf(row.page)) byPage.set(row.page, row);
    if (rows.length < SEARCH_INSIGHTS_ROW_LIMIT) {
      // Google always lists some of the producer pages; none means the answer says nothing about them.
      return byPage.size > 0 ? { ok: true, rows: [...byPage.values()] } : { ok: false, failure: { status: "error", reason: "no_rows" } };
    }
    await yieldToEventLoop();
  }
  return { ok: false, failure: { status: "error", reason: "too_many_rows" } };
}

// ── Job ───────────────────────────────────────────────────────────────

export interface ProfileGoogleRunSummary {
  skipped?: "disabled" | "unconfigured" | "already_running";
  /** The connection itself failed, or the site is not readable with the key. */
  failure?: SearchConsoleFailure;
  month?: string;
  kinds?: Record<ProfileGoogleKind, "stored" | "already_stored" | SearchConsoleFailure>;
}

let running = false;
let lastRun: (ProfileGoogleRunSummary & { at: string }) | null = null;

export function __resetProfileGoogleForTesting(): void {
  running = false;
  lastRun = null;
}

export interface ProfileGoogleRunOptions {
  db: Db;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  now?: () => Date;
  timeoutMs?: number;
  log?: (msg: string) => void;
}

function fetchedAt(db: Db, month: string, kind: ProfileGoogleKind): string | null {
  const row = db.prepare("SELECT fetched_at FROM profile_google_periods WHERE month = ? AND kind = ?").get(month, kind) as { fetched_at: string } | undefined;
  return row?.fetched_at ?? null;
}

/** Is the new list so much smaller than the stored one that it cannot be the same numbers, only settled? */
function totalDropped(db: Db, month: string, kind: ProfileGoogleKind, rows: readonly SearchInsightRow[]): boolean {
  const stored = (db.prepare("SELECT COALESCE(SUM(impressions), 0) AS n FROM profile_google_pages WHERE month = ? AND kind = ?").get(month, kind) as { n: number }).n;
  return rows.reduce((n, r) => n + r.impressions, 0) < stored * PROFILE_GOOGLE_MIN_SHARE_OF_STORED;
}

/**
 * One run: fetch what the target period is missing. The two kinds are stored apart, so one failing
 * leaves the other; what was stored stays until a new fetch works. With nothing missing: no call.
 */
export async function runProfileGoogleJob(opts: ProfileGoogleRunOptions): Promise<ProfileGoogleRunSummary> {
  const env = opts.env ?? process.env;
  if (!isSearchInsightsEnabled(env)) return { skipped: "disabled" };
  const creds = readGscCredentials(env);
  if (!creds) return { skipped: "unconfigured" };
  if (running) return { skipped: "already_running" };
  running = true;
  try {
    const { db } = opts;
    const now = opts.now ?? (() => new Date());
    const deps: GscDeps = { fetchImpl: opts.fetchImpl, timeoutMs: opts.timeoutMs ?? 60_000, now };
    ensureProfileGoogleTables(db);
    const period = targetProfileGooglePeriod(now());
    const done = (s: ProfileGoogleRunSummary): ProfileGoogleRunSummary => {
      const text = (v: string | SearchConsoleFailure) => (typeof v === "string" ? v : `${v.status}(${v.reason})`);
      lastRun = { ...s, at: now().toISOString() };
      (opts.log ?? ((m: string) => console.log(m)))(
        `[profile-google] month=${period.month} ${s.failure ? text(s.failure) : `search=${text(s.kinds!.search)} ai=${text(s.kinds!.ai)}`}`,
      );
      return s;
    };
    const kinds: Record<ProfileGoogleKind, "stored" | "already_stored" | SearchConsoleFailure> = { search: "already_stored", ai: "already_stored" };
    const missing = (Object.keys(KINDS) as ProfileGoogleKind[]).filter((k) => needsSearchConsoleFetch(asWeekStart(period), fetchedAt(db, period.month, k), now()));
    if (missing.length === 0) return done({ month: period.month, kinds });

    const check = creds.ok ? await checkGsc(creds.creds, deps, [RFB]) : creds;
    if (!check.ok) return done({ month: period.month, failure: check.failure });
    const property = check.matches[RFB.domain];
    if (!property || !gscHasAccess(property)) return done({ month: period.month, failure: { status: "no_access", reason: "no_property" } });
    for (const kind of missing) {
      let r = await fetchPages(check.accessToken, property.siteUrl, period, kind, deps);
      await yieldToEventLoop();
      if (r.ok && totalDropped(db, period.month, kind, r.rows)) r = { ok: false, failure: { status: "error", reason: "total_dropped" } };
      if (r.ok) storePeriod(db, period, kind, r.rows, now().toISOString());
      kinds[kind] = r.ok ? "stored" : r.failure;
    }
    return done({ month: period.month, kinds });
  } finally {
    running = false;
  }
}

/** Called once from src/index.ts; same pattern as startSearchInsightsScheduler. */
export function startProfileGoogleScheduler(opts: {
  getDb: () => Db;
  env?: NodeJS.ProcessEnv;
  log?: (msg: string) => void;
  setTimeoutFn?: (fn: () => void, ms: number) => any;
  setIntervalFn?: (fn: () => void, ms: number) => any;
  run?: Omit<ProfileGoogleRunOptions, "db" | "env" | "log">;
}): { started: boolean } {
  const env = opts.env ?? process.env;
  if (!isSearchInsightsEnabled(env) || !hasGscSecret(env)) return { started: false };
  const tick = () => {
    runExclusiveBootJob(() => undefined)
      .then(trackJob("profile-google", () => runProfileGoogleJob({ ...opts.run, db: opts.getDb(), env, log: opts.log })))
      .catch((err: any) => {
        console.error(
          `[profile-google] run failed (non-fatal): ${err?.name ?? "Error"}: ${redactSecrets(String(err?.message ?? err), [env.GSC_SERVICE_ACCOUNT_JSON])}`,
        );
      });
  };
  const boot = (opts.setTimeoutFn ?? setTimeout)(tick, PROFILE_GOOGLE_BOOT_DELAY_MS);
  const interval = (opts.setIntervalFn ?? setInterval)(tick, SEARCH_CONSOLE_CHECK_INTERVAL_MS);
  boot?.unref?.();
  interval?.unref?.();
  return { started: true };
}

// ── Reading ───────────────────────────────────────────────────────────

export interface ProfileGoogleSum { clicks: number; impressions: number }

export interface ProfileGoogleNumbers {
  search: ProfileGoogleSum;
  ai: ProfileGoogleSum;
  /** The addresses behind the sums, so each can be looked up in Search Console. */
  pages: { kind: ProfileGoogleKind; page: string; clicks: number; impressions: number }[];
}

export interface StoredProfileGooglePeriod {
  month: string;
  start: string;
  end: string;
  /** null = not fetched: the number is unknown, not 0. */
  fetchedAt: Record<ProfileGoogleKind, string | null>;
  /** True until both kinds have been fetched after the month settled: Google may still change the numbers. */
  provisional: boolean;
}

/** The stored period ending in `month`, or the newest one that has the search numbers; null when there is none. */
export function storedProfileGooglePeriod(db: Db, month?: string): StoredProfileGooglePeriod | null {
  ensureProfileGoogleTables(db);
  const wanted = month ?? (db.prepare("SELECT MAX(month) AS m FROM profile_google_periods WHERE kind = 'search'").get() as { m: string | null }).m;
  if (!wanted) return null;
  const at = { search: fetchedAt(db, wanted, "search"), ai: fetchedAt(db, wanted, "ai") };
  if (!at.search && !at.ai) return null;
  const period = profileGooglePeriod(wanted);
  const provisional = [at.search, at.ai].some((t) => !t || isSearchConsoleWeekProvisional(asWeekStart(period), t));
  return { ...period, fetchedAt: at, provisional };
}

/** Pages and impressions of one kind. */
export interface ProfileGoogleUnmatched { pages: number; impressions: number }

/**
 * Sums per producer for a stored period, and what led to no profile. The Norwegian and the English
 * address, and an earlier name, count as the same profile; `agentIdOf` gives null for a slug that
 * leads to no profile. A producer that is not in the map had no page Google lists: 0 when the kind
 * was fetched, else unknown. `only` = look at these slugs alone.
 */
function profileGoogleSums(db: Db, month: string, agentIdOf: (slug: string) => string | null, only?: ReadonlySet<string>) {
  ensureProfileGoogleTables(db);
  const rows = db
    .prepare("SELECT kind, page, clicks, impressions FROM profile_google_pages WHERE month = ? ORDER BY impressions DESC, kind, page")
    .all(month) as ProfileGoogleNumbers["pages"];
  const ids = new Map<string, string | null>();
  const numbers = new Map<string, ProfileGoogleNumbers>();
  const unmatched: Record<ProfileGoogleKind, ProfileGoogleUnmatched> = { search: { pages: 0, impressions: 0 }, ai: { pages: 0, impressions: 0 } };
  for (const r of rows) {
    const slug = profileSlugOf(r.page);
    if (!slug || (only && !only.has(slug))) continue;
    if (!ids.has(slug)) ids.set(slug, agentIdOf(slug));
    const id = ids.get(slug);
    if (!id) {
      unmatched[r.kind].pages++;
      unmatched[r.kind].impressions += r.impressions;
      continue;
    }
    const n = numbers.get(id) ?? { search: { clicks: 0, impressions: 0 }, ai: { clicks: 0, impressions: 0 }, pages: [] };
    n[r.kind].clicks += r.clicks;
    n[r.kind].impressions += r.impressions;
    n.pages.push(r);
    numbers.set(id, n);
  }
  return { numbers, unmatched };
}

export function profileGoogleNumbers(db: Db, month: string, agentIdOf: (slug: string) => string | null): Map<string, ProfileGoogleNumbers> {
  return profileGoogleSums(db, month, agentIdOf).numbers;
}

/** The profile an address leads to today, also from an earlier name. Reads the app's own database, as the profile page does. */
export function agentIdOfProfileSlug(slug: string): string | null {
  // Required lazily: the registry is large, and the owner report is read from modules it imports.
  const { marketplaceRegistry } = require("./marketplace-registry") as typeof import("./marketplace-registry");
  return (marketplaceRegistry.getAgentBySlugIncludingUmbrellas(slug) ?? marketplaceRegistry.resolveAgentSlugAlias(slug))?.id ?? null;
}

export interface ProfileGoogleReader {
  /** null = the month is not stored: every number is unknown. */
  period: StoredProfileGooglePeriod | null;
  /** What Google lists that leads to no profile; null = the kind was not fetched, or only one producer was read. */
  unmatched: Record<ProfileGoogleKind, ProfileGoogleUnmatched | null>;
  /**
   * One producer's numbers; null = unknown. Two active profiles can have the same name and so the
   * same address; it shows one of them, and the other's numbers are unknown, not 0.
   */
  of(producer: { id: string; name: string }): { search: ProfileGoogleSum | null; ai: ProfileGoogleSum | null; pages: ProfileGoogleNumbers["pages"] };
}

/** Reads a stored period once (every address is looked up here), for any number of producers. No network. */
export function readProfileGoogle(db: Db, month: string | undefined, agentIdOf: (slug: string) => string | null = agentIdOfProfileSlug): ProfileGoogleReader {
  return profileGoogleReader(db, month, agentIdOf);
}

function profileGoogleReader(db: Db, month: string | undefined, agentIdOf: (slug: string) => string | null, only?: ReadonlySet<string>): ProfileGoogleReader {
  const period = storedProfileGooglePeriod(db, month);
  if (!period) return { period, unmatched: { search: null, ai: null }, of: () => ({ search: null, ai: null, pages: [] }) };
  const { numbers, unmatched } = profileGoogleSums(db, period.month, agentIdOf, only);
  const fetched = period.fetchedAt;
  return {
    period,
    unmatched: { search: fetched.search && !only ? unmatched.search : null, ai: fetched.ai && !only ? unmatched.ai : null },
    of: (producer) => {
      const n = numbers.get(producer.id);
      const ownAddress = agentIdOf(slugify(producer.name)) === producer.id;
      const sum = (kind: ProfileGoogleKind) => (fetched[kind] && ownAddress ? n?.[kind] ?? { clicks: 0, impressions: 0 } : null);
      return { search: sum("search"), ai: sum("ai"), pages: n?.pages ?? [] };
    },
  };
}

/**
 * Every slug that can lead to one producer: its name, an earlier name, and the same for the
 * producers merged into it. `agentIdOf` still decides where each one leads.
 */
function slugsLeadingTo(db: Db, producer: { id: string; name: string }): Set<string> {
  const family = `WITH RECURSIVE family(id) AS (
    SELECT ? UNION SELECT a.id FROM agents a JOIN family f ON a.merged_into = f.id WHERE a.is_active = 0)`;
  const names = db.prepare(`${family} SELECT name FROM agents WHERE id IN (SELECT id FROM family)`).all(producer.id) as { name: string | null }[];
  // The registry creates the table at its first lookup.
  const hasAliases = !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'agent_slug_aliases'").get();
  const aliases = hasAliases
    ? (db.prepare(`${family} SELECT old_slug FROM agent_slug_aliases WHERE agent_id IN (SELECT id FROM family)`).all(producer.id) as { old_slug: string }[])
    : [];
  return new Set([slugify(producer.name), ...names.map((n) => slugify(n.name ?? "")), ...aliases.map((a) => a.old_slug)]);
}

/**
 * readProfileGoogle for one producer, for a page request: the same numbers, but only that
 * producer's own addresses are looked up. Its `of` is for this producer alone, and `unmatched`
 * is null. No network.
 */
export function readProfileGoogleOf(db: Db, month: string, producer: { id: string; name: string }, agentIdOf: (slug: string) => string | null = agentIdOfProfileSlug): ProfileGoogleReader {
  return profileGoogleReader(db, month, agentIdOf, slugsLeadingTo(db, producer));
}

/** `view=owners`: the numbers for each producer in `owners`, most seen first. No network. */
export function ownersGoogleView(
  db: Db,
  q: { month?: string; limit: number },
  owners: readonly { id: string; name: string }[],
  agentIdOf: (slug: string) => string | null = agentIdOfProfileSlug,
) {
  const google = readProfileGoogle(db, q.month, agentIdOf);
  const rows = google.period
    ? owners
        .map((o) => ({ agentId: o.id, name: o.name, ...google.of(o) }))
        .sort((a, b) => (b.search?.impressions ?? 0) - (a.search?.impressions ?? 0) || a.name.localeCompare(b.name, "nb"))
    : [];
  return {
    domain: RFB.domain,
    period: google.period,
    lastRun,
    unmatched: google.unmatched,
    total: rows.length,
    rows: rows.slice(0, q.limit),
    note: "whole months in Google's own days (Pacific Time); null = unknown (not fetched, or another profile has the address), 0 = Google lists no page for the profile; an AI impression is counted in `search` too; `unmatched` = producer addresses Google lists that lead to no profile today",
  };
}
