// ─── KPI per day: activity and contact clicks that can be confirmed ────────
// A2A dev-request 2026-12-26-kpi-dashbord-per-nettsted.
//
// The class "human" (traffic-classifier.ts) means "a user agent that looks like
// a browser", so it can hold robots that do not say so. Clicks on the outgoing
// /ut/ links are plain redirects, so robots follow them too. Neither number is
// used as a KPI; the measurements behind that are in the dev-request.
//
// This module therefore counts what a visitor DID, from the raw rows of one UTC
// day and one site:
//   active visit     a human-class visit (30-minute rule, same as
//                    traffic-report.ts) that opened at least two DIFFERENT
//                    pages, or that made a confirmed contact click.
//   confirmed click  an outgoing contact click whose session also looked at a
//                    page on the same site between 2 seconds and 30 minutes
//                    earlier, is not a robot/scanner/scraper/owner session and
//                    does not concern a test producer. One per visitor, company
//                    and channel per day.
// Both are still estimates: a robot that opens two pages and follows a link
// looks the same. nightShare() and the controls in kpi-view.ts say how much of
// that is left, instead of hiding it.
//
// The day's human visits must equal computeTrafficReport's for the same day, or
// the day is not stored (thrown): the KPI page can never disagree with the
// traffic page about the same number.
//
// Pure: takes the DB handle, no database/init import; runs in the off-thread
// stats worker. Only aggregates leave it: no session id, IP hash or user agent.

import type Database from "better-sqlite3";
import type { VerticalId } from "./analytics-service";
import { classifyReferralSource } from "./human-referrals";
import { isPagePath, isPageViewStatus } from "./page-view-definition";
import { isFreeTextQuery } from "./search-tracking";
import { storedClientClass } from "./traffic-classifier";
import { addDays, dayMs, dayOf, TRAFFIC_HISTORY_VERSION } from "./traffic-history-compute";
import { computeTrafficReport, VISIT_GAP_MS } from "./traffic-report";

type Db = Database.Database;

/**
 * Bump the first number when a definition below changes. The traffic report's
 * version is part of it, because a day's visits must equal the ones stored in
 * traffic_history: a new version of either computes the days again whose raw
 * rows still exist. 1: 2026-12-26, first version.
 */
export const KPI_DAILY_VERSION = 1 * 100 + TRAFFIC_HISTORY_VERSION;
/** The traffic-history version a stored day was counted with. */
export const trafficVersionOf = (kpiVersion: number): number => kpiVersion % 100;

export const KPI_VERTICALS: readonly VerticalId[] = ["rfb", "dental", "experiences"];

/** A person needs at least this long between opening a page and clicking on it. */
export const CLICK_MIN_AFTER_VIEW_MS = 2_000;
/** A click belongs to a page opened at most this long ago (the visit rule). */
export const CLICK_MAX_AFTER_VIEW_MS = VISIT_GAP_MS;

/** Norwegian hours counted as night: 01:00–05:59. */
export const NIGHT_HOURS: readonly number[] = [1, 2, 3, 4, 5];
/** Share of the day the night hours make up: what a robot that never sleeps gets. */
export const FLAT_NIGHT_SHARE = NIGHT_HOURS.length / 24;

const TOP_COMPANIES = 300;
const TOP_ENTRY_PAGES = 40;
const TOP_ZERO_TERMS = 30;

export const CLICK_CHANNELS = ["nettside", "telefon", "epost", "booking", "nettbutikk", "annet"] as const;
export type ClickChannel = (typeof CLICK_CHANNELS)[number];

/** Test producers' origins (admin-order-stats.ts RFB_TEST_ORIGINS; kpi.test.ts checks they agree). */
export const KPI_RFB_TEST_ORIGINS = ["test_fixture", "test_claim_fixture"] as const;
export const KPI_RFB_LEGACY_TEST_AGENT_ID = "dff0c55e-8770-47cb-9e19-bd8099fcd5d5";

/** profile_link_clicks.platform values per site. */
const PROFILE_PLATFORMS: Record<Exclude<VerticalId, "rfb">, readonly string[]> = {
  dental: ["tannlege"],
  experiences: ["opplevelser", "gardssalg"],
};

export interface KpiDaySummary {
  humanVisits: number;
  humanViews: number;
  humanNightVisits: number;
  /** Human-class visits that entered from a Google page (compared with Search Console). */
  humanGoogleVisits: number;
  activeVisits: number;
  activeNightVisits: number;
  clicks: {
    /** Stored clicks, test producers left out. confirmed + repeated + the four reasons below = stored. */
    stored: number;
    confirmed: number;
    /** Same visitor, company and channel again the same day. */
    repeated: number;
    /** The user agent says it is a robot, or the session is a scanner or scraper. */
    robot: number;
    /** No page view on the site in the 30 minutes before. */
    noPageView: number;
    /** Only page views less than 2 seconds before. */
    tooFast: number;
    byChannel: Record<ClickChannel, number>;
    /** Of noPageView: clicks that carry an AI assistant's mark (a link given in an AI answer). */
    aiWithoutPageView: number;
  };
  searches: {
    /** Searches on the site's search page or map by visitors with an active visit that day. */
    active: number;
    activeZero: number;
    /** The same for every caller that is not a declared robot (for comparison). */
    all: number;
    allZero: number;
  };
}

export interface KpiDayDetail {
  // The three lists are cut to the largest; what is left out is the summary's
  // total minus the list (kpi-detail.ts says how much).
  humanByHour: number[];
  activeByHour: number[];
  sources: Array<{ key: string; label: string; visits: number }>;
  entryPages: Array<{ path: string; visits: number }>;
  /** Companies with confirmed clicks; id is the agent/provider/clinic id. */
  companies: Array<{ id: string; platform: string; total: number; byChannel: Partial<Record<ClickChannel, number>> }>;
  zeroTerms: Array<{ query: string; count: number }>;
}

export interface KpiDay {
  day: string;
  vertical: VerticalId;
  version: number;
  summary: KpiDaySummary;
  detail: KpiDayDetail;
}

export interface KpiDayItem {
  day: string;
  vertical: VerticalId;
}

// ── Small helpers ──────────────────────────────────────────────────────

function sqliteDatetime(ms: number): string {
  return new Date(ms).toISOString().replace("T", " ").replace(/\.\d{3}Z$/, "");
}

function parseTs(s: string): number {
  return Date.parse(`${s.replace(" ", "T")}${s.endsWith("Z") ? "" : "Z"}`);
}

function tableExists(db: Db, name: string): boolean {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name);
}

const OSLO_HOUR = new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Oslo", hour: "2-digit", hourCycle: "h23" });

/** Hour of day in Norway (0–23), one Intl call per UTC hour. */
export function createOsloHour(): (ms: number) => number {
  const cache = new Map<number, number>();
  return (ms) => {
    const utcHour = Math.floor(ms / 3600_000);
    let h = cache.get(utcHour);
    if (h === undefined) {
      h = Number(OSLO_HOUR.format(new Date(utcHour * 3600_000))) % 24;
      cache.set(utcHour, h);
    }
    return h;
  };
}

/**
 * Night visits as a share of all, divided by the share a flat day gives: 1 =
 * evenly spread over the day (robots), near 0 = people. Null under `min` visits.
 */
export function nightRatio(night: number, total: number, min = 100): number | null {
  if (total < min) return null;
  return night / total / FLAT_NIGHT_SHARE;
}

export function clickChannel(kind: string): ClickChannel {
  switch (kind) {
    case "website": return "nettside";
    case "phone": return "telefon";
    case "email": return "epost";
    case "booking": return "booking";
    case "webshop": return "nettbutikk";
    default: return "annet";
  }
}

/** A search text that could carry a person's contact details is not kept. */
function looksPersonal(q: string): boolean {
  return q.includes("@") || (q.match(/\d/g)?.length ?? 0) >= 6;
}

/**
 * First whole day with outgoing clicks counted. Before it a day has no clicks
 * because nobody counted, not because nobody clicked, and an active visit could
 * not be one with a click. Dental and experiences: lokal#1521, merged
 * 2026-11-12 09:11Z. Null: counted on every day stored here (rfb, since July).
 */
export const CLICKS_COUNTED_SINCE: Record<VerticalId, string | null> = {
  rfb: null, dental: "2026-11-13", experiences: "2026-11-13",
};

interface RawClick {
  company: string;
  platform: string;
  kind: string;
  sid: string;
  isBot: number;
  ai: string | null;
  at: string;
}

function readClicks(db: Db, vertical: VerticalId, from: string, to: string): RawClick[] {
  const out: RawClick[] = [];
  if (vertical === "rfb") {
    const notTest = `NOT (COALESCE(a.origin, '') IN (${KPI_RFB_TEST_ORIGINS.map((o) => `'${o}'`).join(", ")}) OR c.agent_id = '${KPI_RFB_LEGACY_TEST_AGENT_ID}')`;
    for (const [table, kindSql] of [["contact_clicks", "c.kind"], ["webshop_link_clicks", "'webshop'"]] as const) {
      if (!tableExists(db, table)) continue;
      out.push(...(db.prepare(`
        SELECT c.agent_id AS company, 'rfb' AS platform, ${kindSql} AS kind, COALESCE(c.session_id, '') AS sid,
               c.is_bot AS isBot, c.ai_source AS ai, c.created_at AS at
          FROM ${table} c LEFT JOIN agents a ON a.id = c.agent_id
         WHERE c.created_at >= ? AND c.created_at < ? AND ${notTest}
         ORDER BY c.created_at, c.id
      `).all(from, to) as RawClick[]));
    }
    return out;
  }
  if (!tableExists(db, "profile_link_clicks")) return out;
  const platforms = PROFILE_PLATFORMS[vertical];
  return db.prepare(`
    SELECT COALESCE(provider_id, entity_id) AS company, platform, kind, COALESCE(session_id, '') AS sid,
           is_bot AS isBot, NULL AS ai, created_at AS at
      FROM profile_link_clicks
     WHERE platform IN (${platforms.map(() => "?").join(", ")}) AND created_at >= ? AND created_at < ? AND is_test = 0
     ORDER BY created_at, id
  `).all(...platforms, from, to) as RawClick[];
}

interface View { ts: number; path: string; referrer: string | null; utmSource: string | null; utmCampaign: string | null }
interface Visit { start: number; end: number; views: number; pages: Set<string>; first: View; clicked: boolean }

// ── One day ────────────────────────────────────────────────────────────

/** Every KPI number of one finished UTC day for one site, from the raw rows. */
export function computeKpiDay(db: Db, item: KpiDayItem, nowMs: number): KpiDay {
  const run = () => computeKpiDayInTx(db, item, nowMs);
  // One read transaction: the control report and the scan see the same rows.
  return db.inTransaction ? run() : db.transaction(run)();
}

function computeKpiDayInTx(db: Db, item: KpiDayItem, nowMs: number): KpiDay {
  const { day, vertical } = item;
  const fromMs = dayMs(day);
  const toMs = dayMs(addDays(day, 1));
  const from = sqliteDatetime(fromMs);
  const to = sqliteDatetime(toMs);
  const osloHour = createOsloHour();
  // The nightly prune may have removed rows since the job planned this day.
  // Half a day must never replace a whole one that is already stored.
  const first = firstRawHumanDay(db);
  if (!first || day < first) throw new Error(`kpi day ${day} ${vertical}: its page views are no longer stored`);

  const report = computeTrafficReport(db, 24, vertical, nowMs, { fromMs, toMs, detail: false, reclassified: true });
  const notHuman = new Set((report.reclassifiedSessions ?? []).map(([sid]) => sid));

  // Page views by session, from 30 minutes before the day (only used to find
  // the page behind a click just after midnight).
  const views = new Map<string, View[]>();
  const before = new Map<string, number[]>();
  // Class of the session's last classified row: the day's own rows decide (the
  // report's rule); the 30 minutes before only count for sessions without any.
  const dayClass = new Map<string, string | null>();
  const beforeClass = new Map<string, string | null>();
  const rows = db.prepare(`
    SELECT session_id, client_class, path, created_at, referrer, is_owner, status_code, utm_source, utm_campaign
      FROM analytics_page_views
     WHERE vertical_id = ? AND created_at >= ? AND created_at < ?
     ORDER BY created_at
  `).raw(true);
  for (const r of rows.iterate(vertical, sqliteDatetime(fromMs - CLICK_MAX_AFTER_VIEW_MS), to) as Iterable<[
    string | null, string | null, string | null, string, string | null, number | null, number | null, string | null, string | null,
  ]>) {
    const sid = r[0] ?? "";
    const path = r[2] ?? "";
    if (r[5] === 1 || !isPagePath(path) || !isPageViewStatus(r[6])) continue;
    const ts = parseTs(r[3]);
    if (!Number.isFinite(ts)) continue;
    const classes = ts < fromMs ? beforeClass : dayClass;
    if (r[1] || !classes.has(sid)) classes.set(sid, r[1]);
    if (ts < fromMs) {
      const b = before.get(sid);
      if (b) b.push(ts); else before.set(sid, [ts]);
      continue;
    }
    const v: View = { ts, path, referrer: r[4], utmSource: r[7], utmCampaign: r[8] };
    const list = views.get(sid);
    if (list) list.push(v); else views.set(sid, [v]);
  }
  const human = (sid: string) =>
    !notHuman.has(sid) && storedClientClass(sid, (dayClass.has(sid) ? dayClass : beforeClass).get(sid) ?? null) === "human";

  const visitsOf = new Map<string, Visit[]>();
  let humanVisits = 0;
  let humanViews = 0;
  for (const [sid, list] of views) {
    if (!human(sid)) continue;
    const vs: Visit[] = [];
    for (const v of list) {
      const cur = vs[vs.length - 1];
      if (cur && v.ts - cur.end <= VISIT_GAP_MS) {
        cur.end = v.ts;
        cur.views += 1;
        cur.pages.add(v.path);
      } else {
        vs.push({ start: v.ts, end: v.ts, views: 1, pages: new Set([v.path]), first: v, clicked: false });
      }
    }
    visitsOf.set(sid, vs);
    humanVisits += vs.length;
    humanViews += list.length;
  }
  if (humanVisits !== report.groups.human.visits || humanViews !== report.groups.human.views) {
    throw new Error(
      `kpi day ${day} ${vertical}: ${humanVisits} visits / ${humanViews} views, the traffic report says ` +
      `${report.groups.human.visits} / ${report.groups.human.views}`,
    );
  }

  // ── Clicks ──
  const byChannel = Object.fromEntries(CLICK_CHANNELS.map((c) => [c, 0])) as Record<ClickChannel, number>;
  const clicks: KpiDaySummary["clicks"] = {
    stored: 0, confirmed: 0, repeated: 0, robot: 0, noPageView: 0, tooFast: 0, byChannel, aiWithoutPageView: 0,
  };
  const companies = new Map<string, KpiDayDetail["companies"][number]>();
  const seen = new Set<string>();
  for (const c of readClicks(db, vertical, from, to)) {
    clicks.stored += 1;
    const at = parseTs(c.at);
    // A session without any page view keeps its class from the session id alone.
    if (c.isBot === 1 || !human(c.sid)) {
      clicks.robot += 1;
      continue;
    }
    const pageTimes = [...(before.get(c.sid) ?? []), ...(views.get(c.sid) ?? []).map((v) => v.ts)];
    const inWindow = pageTimes.filter((t) => t <= at && at - t <= CLICK_MAX_AFTER_VIEW_MS);
    if (!inWindow.length) {
      clicks.noPageView += 1;
      if (c.ai) clicks.aiWithoutPageView += 1;
      continue;
    }
    const pageAt = inWindow.filter((t) => at - t >= CLICK_MIN_AFTER_VIEW_MS).pop();
    if (pageAt === undefined) { clicks.tooFast += 1; continue; }
    // The visit counts as active also when the click is a repeated one.
    const visit = visitsOf.get(c.sid)?.find((v) => pageAt >= v.start && pageAt <= v.end);
    if (visit) visit.clicked = true;
    const channel = clickChannel(c.kind);
    const key = `${c.sid}|${c.company}|${channel}`;
    if (seen.has(key)) { clicks.repeated += 1; continue; }
    seen.add(key);
    clicks.confirmed += 1;
    byChannel[channel] += 1;
    const ck = `${c.platform}|${c.company}`;
    let e = companies.get(ck);
    if (!e) { e = { id: c.company, platform: c.platform, total: 0, byChannel: {} }; companies.set(ck, e); }
    e.total += 1;
    e.byChannel[channel] = (e.byChannel[channel] ?? 0) + 1;
  }

  // ── Visits ──
  const humanByHour = new Array<number>(24).fill(0);
  const activeByHour = new Array<number>(24).fill(0);
  const sources = new Map<string, { key: string; label: string; visits: number }>();
  const entryPages = new Map<string, number>();
  const activeIps = new Set<string>();
  let activeVisits = 0;
  let humanGoogleVisits = 0;
  for (const [sid, vs] of visitsOf) {
    for (const v of vs) {
      const h = osloHour(v.start);
      humanByHour[h] += 1;
      const src = classifyReferralSource(v.first.referrer, { utm_source: v.first.utmSource, utm_campaign: v.first.utmCampaign });
      if (src.key === "google") humanGoogleVisits += 1;
      if (v.pages.size < 2 && !v.clicked) continue;
      activeVisits += 1;
      activeByHour[h] += 1;
      activeIps.add(sid.split(":")[0]);
      // Our own page as the referrer = back after more than 30 minutes (traffic-report.ts).
      const own = src.key === "intern";
      const key = own ? "direkte" : src.key;
      let s = sources.get(key);
      if (!s) { s = { key, label: own ? "Direkte" : src.label, visits: 0 }; sources.set(key, s); }
      s.visits += 1;
      entryPages.set(v.first.path, (entryPages.get(v.first.path) ?? 0) + 1);
    }
  }
  const night = (byHour: number[]) => NIGHT_HOURS.reduce((sum, h) => sum + byHour[h], 0);

  // ── Searches on the site's own search page and map ──
  const searches = { active: 0, activeZero: 0, all: 0, allZero: 0 };
  const zero = new Map<string, number>();
  if (tableExists(db, "analytics_queries")) {
    for (const q of db.prepare(`
      SELECT query, result_count AS n, client_ip_hash AS ip FROM analytics_queries
       WHERE vertical_id = ? AND created_at >= ? AND created_at < ?
         AND protocol IN ('web', 'kart') AND COALESCE(is_owner, 0) = 0 AND client_class = 'human'
    `).iterate(vertical, from, to) as Iterable<{ query: string | null; n: number | null; ip: string | null }>) {
      const none = !q.n;
      searches.all += 1;
      if (none) searches.allZero += 1;
      if (!q.ip || !activeIps.has(q.ip)) continue;
      searches.active += 1;
      if (!none) continue;
      searches.activeZero += 1;
      const text = String(q.query ?? "").trim().toLocaleLowerCase("nb-NO").slice(0, 80);
      if (text.length >= 2 && isFreeTextQuery(text) && !looksPersonal(text)) zero.set(text, (zero.get(text) ?? 0) + 1);
    }
  }

  const top = <T extends { n: number; k: string }>(xs: T[], limit: number) =>
    xs.sort((a, b) => b.n - a.n || (a.k < b.k ? -1 : a.k > b.k ? 1 : 0)).slice(0, limit);
  return {
    day, vertical, version: KPI_DAILY_VERSION,
    summary: {
      humanVisits, humanViews, humanNightVisits: night(humanByHour), humanGoogleVisits,
      activeVisits, activeNightVisits: night(activeByHour), clicks, searches,
    },
    detail: {
      humanByHour, activeByHour,
      sources: [...sources.values()].sort((a, b) => b.visits - a.visits || a.key.localeCompare(b.key)),
      entryPages: top([...entryPages].map(([k, n]) => ({ k, n })), TOP_ENTRY_PAGES).map(({ k, n }) => ({ path: k, visits: n })),
      companies: top([...companies.values()].map((c) => ({ k: c.id, n: c.total, c })), TOP_COMPANIES).map((x) => x.c),
      zeroTerms: top([...zero].map(([k, n]) => ({ k, n })), TOP_ZERO_TERMS).map(({ k, n }) => ({ query: k, count: n })),
    },
  };
}

// ── Which days still need computing ────────────────────────────────────

const PRUNE_MARKER_JOB = "retention-rolled-delete-pending:analytics_page_views";

/**
 * First UTC day whose human page views are all still stored (people's rows are
 * kept 60 days; the 30-day limit of bot-view-retention.ts only removes declared
 * robots). Null without rows.
 */
export function firstRawHumanDay(db: Db): string | null {
  const oldest = (db.prepare("SELECT substr(MIN(created_at), 1, 10) AS d FROM analytics_page_views WHERE created_at >= '1970'").get() as { d: string | null } | undefined)?.d ?? null;
  if (!oldest || !/^\d{4}-\d{2}-\d{2}$/.test(oldest)) return null;
  if (tableExists(db, "boot_job_state")) {
    const marker = (db.prepare("SELECT last_completed_at AS v FROM boot_job_state WHERE job = ?").get(PRUNE_MARKER_JOB) as { v: string } | undefined)?.v;
    if (marker && marker.slice(0, 10) === oldest) return addDays(oldest, 1);
  }
  return oldest;
}

/**
 * Finished days not stored at the current version while their raw rows exist,
 * newest first (the page needs those first). Not planned:
 *   - a day without one page view on any site: the logging was down, and that is
 *     a day that is not measured, not a day without visitors;
 *   - the first day with raw rows when it is already stored: the page views of
 *     the evening before are deleted, so clicks just after midnight would be lost.
 */
export function planKpiDays(db: Db, stored: ReadonlyArray<{ day: string; vertical: string; version: number }>, nowMs: number): KpiDayItem[] {
  const first = firstRawHumanDay(db);
  if (!first) return [];
  const have = new Map(stored.map((r) => [`${r.day}|${r.vertical}`, r.version]));
  const anyView = db.prepare("SELECT 1 FROM analytics_page_views WHERE created_at >= ? AND created_at < ? LIMIT 1");
  const items: KpiDayItem[] = [];
  for (let day = addDays(dayOf(nowMs), -1); day >= first; day = addDays(day, -1)) {
    const missing = KPI_VERTICALS.filter((vertical) => {
      const version = have.get(`${day}|${vertical}`) ?? 0;
      return version < KPI_DAILY_VERSION && !(day === first && version > 0);
    });
    if (missing.length && anyView.get(day, addDays(day, 1))) items.push(...missing.map((vertical) => ({ day, vertical })));
  }
  return items;
}
