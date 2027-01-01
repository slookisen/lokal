import { computeConfirmedAssistantOpens } from "../services/confirmed-assistant-opens";
import { Router, Request, Response } from "express";
import { readBotFloor } from "../services/bot-view-retention";
import path from "path";
import { randomUUID } from "crypto";
import { getDb } from "../database/init";
import { analyticsService, VerticalId } from "../services/analytics-service";
import { classifySession } from "../services/traffic-classifier";
import {
  computeUmbrellaTraffic,
  computeQueryStats,
  runAdminStatsQuery,
  summaryFromReport,
  topPagesFromReport,
  visitorsFromReport,
  type AdminStatsQuery,
  type QueryStats,
  type Summary24Result,
  type TopProducerRow,
  type CityStatsRow,
  type UmbrellaTrafficBucket,
  computeAiAgentBreakdown,
  AI_AGENT_RAW_MAX_HOURS,
} from "../services/admin-stats-compute";
import { computeTrafficReport, deviceForSession, type TrafficReport } from "../services/traffic-report";
import { computeHistoryView, type HistoryView } from "../services/traffic-history-compute";
import { computeTrafficAlertsFromDb } from "../services/traffic-alerts";
import { getTrafficHistoryJobState } from "../services/traffic-history";
import { getRetentionWindowDays } from "../services/traffic-stats-compute";
import { compareGroups } from "../services/rfb-andel";
import { isRfbSidemaalingEnabled, newPageShare, RFB_FOR_PRODUSENTER_V2_FLAG, RFB_FORSIDE_V3_FLAG } from "../services/rfb-nye-forsider-flags";
import { summarizeReports } from "../services/rfb-sidemaaling";
import { summarizeVeien } from "../services/rfb-veien-tall";
import { getTrafficStatsSnapshot } from "../services/traffic-stats";
import { adminTrafficYearBody } from "../services/traffic-year-compute";
import { computeAiLookupBreakdown, type AiLookupBreakdown } from "../services/search-stats-compute";
import { AI_DELIVERY_WINDOW_DAYS, computeAiDeliveries, computeAiDeliveryTopProfiles } from "../services/profile-ai-deliveries-compute";
import { ADMIN_AI_CLICK_VERTICALS, computeAdminAiClicks } from "../services/admin-ai-clicks";
import { computePartnerReport, partnerReportToCsv, PartnerReportInputError } from "../services/partner-report-service";
import { adminStatsReaderFor } from "../services/admin-stats";
import { getEventLoopReport } from "../services/event-loop-monitor";
import { readPersistedEventLoopEvents, getEventLoopPersistStats, MAX_SINCE_HOURS } from "../services/event-loop-persist";
import { getOffThreadStatsState } from "../services/offthread-stats";
import { getInstalledClientIpSnapshot } from "../middleware/client-ip";
import { MEMORY_LIMIT_MB } from "../services/memory-thresholds";
import { assertDbNotBeingRead } from "../services/db-read-lock";
import {
  isRollupTableName,
  getRollupTableColumns,
  rollupTableToCsv,
  type RollupTableName,
} from "../services/retention-service";

// SQLite stores datetimes as "YYYY-MM-DD HH:MM:SS" (space-separated).
// JS .toISOString() uses "T" separator which breaks SQLite string comparison.
function sqliteDatetime(date: Date): string {
  return date.toISOString().replace("T", " ").replace(/\.\d{3}Z$/, "");
}

// Reusable SQL fragment: exclude owner traffic from analytics
const NOT_OWNER = "(is_owner IS NULL OR is_owner = 0)";

// ─── Host-locked vertical (site isolation) ──────────────────────
// The analytics dashboard is also served on the secondary vertical hosts
// (opplevagent.no → experiences, finn-tannlege.com → dental) so each site has
// its own per-site stats view. On those hosts we hard-scope every analytics
// read to that vertical regardless of ?vertical=, so an admin-key holder on
// opplevagent.no can never read rfb/dental data, and vice versa. The central
// admin host (rettfrabonden.com / lokal.fly.dev / localhost) is NOT locked —
// that's where the dashboard switches freely between all verticals.
function lockedVerticalForHost(req: Request): VerticalId | undefined {
  const h = (req.hostname || "").toLowerCase();
  if (h.includes("finn-tannlege")) return "dental";
  if (h.includes("opplevagent")) return "experiences";
  return undefined;
}

// ─── Vertical filter (?vertical=rfb|dental|experiences) ─────────
// All three verticals (rettfrabonden.com + finn-tannlege.com + opplevagent.no)
// run on the same app and write to the same analytics tables, separated by
// vertical_id. Endpoints accept ?vertical=rfb|dental|experiences to split
// traffic per site; anything else (or omitted) = all traffic combined.
// A host lock (see above) always overrides the query param for isolation.
function parseVertical(req: Request): VerticalId | undefined {
  const locked = lockedVerticalForHost(req);
  if (locked) return locked;
  const v = String(req.query.vertical || "").toLowerCase();
  return v === "rfb" || v === "dental" || v === "experiences" ? (v as VerticalId) : undefined;
}
function verticalFilter(req: Request): { sql: string; params: string[] } {
  const v = parseVertical(req);
  return v ? { sql: " AND vertical_id = ?", params: [v] } : { sql: "", params: [] };
}

/**
 * Analytics Admin Routes
 *
 * Endpoints for viewing aggregated analytics data.
 * These are intended for internal dashboards and monitoring.
 *
 * GET /admin/analytics/summary     — High-level stats (last 24h)
 * GET /admin/analytics/summary/:hours — Stats for last N hours
 * GET /admin/analytics/producers  — Top producers by views
 * GET /admin/analytics/cities     — City-level breakdowns
 * GET /admin/analytics/mcp-usage  — MCP/A2A/agent-card usage by tool/client
 * GET /admin/analytics/consumer-usage — Top consumer-API-key holders (usage ledger)
 * GET /admin/analytics/export/:table — Raw data export
 * POST /admin/analytics/prune     — Delete old data
 */

const router = Router();

// ─── Admin statistics off the main thread (serverheng skive 3) ──
// /summary, /summary/:hours, /producers, /cities, /visitors, /pages and
// /umbrella-traffic read through the admin stats reader (services/admin-stats.ts):
// the queries run in the off-thread stats worker's admin lane with a
// stale-while-revalidate cache (served values are at most 10 min old). The
// closure passed to it is each route's original synchronous path, used only
// for in-memory DBs, OFFTHREAD_STATS_DISABLED=1 and non-WAL DBs. A worker
// failure with nothing recent enough cached is a 503, never a synchronous
// fallback on the main thread.
function readStats<T>(req: Request, query: AdminStatsQuery, computeSync: () => T) {
  return adminStatsReaderFor(req.app).read<T>(query, computeSync);
}

/**
 * The traffic report for one window and vertical (traffic-report.ts). Every
 * page-view panel reads it, so they share one cache entry and one computation
 * in the stats worker. Errors (worker or synchronous path) come back as
 * { ok: false }.
 */
async function readReport(req: Request, hours: number, vertical: VerticalId | undefined) {
  try {
    return await readStats<TrafficReport>(req, { name: "trafficReport", hours, vertical }, () =>
      computeTrafficReport(getDb(), hours, vertical, Date.now()),
    );
  } catch (err) {
    console.error("[analytics] traffic report error:", err);
    return { ok: false as const, error: String(err) };
  }
}

function windowHours(req: Request, max = 87600): number {
  return Math.max(1, Math.min(max, parseInt(req.query.hours as string) || 24));
}

function sendAdminStatsUnavailable(res: Response, error: string): void {
  res.status(503).set("Retry-After", "30").json({
    error: "Statistics temporarily unavailable (stats worker failed); try again shortly",
    detail: error,
  });
}

// ─── Simple auth check ──────────────────────────────────────────
// In production, replace with proper JWT or session auth
function requireAdminAuth(req: Request, res: Response, next: Function): void {
  const expectedKey = process.env.ADMIN_KEY || process.env.ANALYTICS_ADMIN_KEY || "";
  if (!expectedKey) {
    res.status(503).json({ error: "Analytics not configured: ANALYTICS_ADMIN_KEY not set" });
    return;
  }

  const apiKey = req.get("X-Admin-Key");
  if (!apiKey || apiKey !== expectedKey) {
    res.status(401).json({ error: "Unauthorized" });
    return;
  }

  next();
}

// ─── Owner cookie (set before auth middleware) ─────────────────
// Visit /admin/analytics/mark-owner?key=ADMIN_KEY to tag your browser.
// All subsequent page views and searches will be marked as owner traffic.
router.get("/mark-owner", (req: Request, res: Response) => {
  const expectedKey = process.env.ADMIN_KEY || process.env.ANALYTICS_ADMIN_KEY || "";
  const key = req.query.key as string;
  if (!expectedKey || key !== expectedKey) {
    res.status(401).json({ error: "Ugyldig nøkkel" });
    return;
  }

  const remove = req.query.remove === "1";
  if (remove) {
    res.setHeader("Set-Cookie", "_rfb_owner=0; Path=/; Max-Age=0; SameSite=Lax");
    res.json({ success: true, message: "Eier-cookie fjernet. Trafikken din telles som vanlig nå." });
  } else {
    // Cookie lasts 1 year
    res.setHeader("Set-Cookie", "_rfb_owner=1; Path=/; Max-Age=31536000; SameSite=Lax");
    res.json({ success: true, message: "Eier-cookie satt. All din trafikk merkes nå som 'eier' i analytics." });
  }
});

// Apply auth to all analytics routes
router.use(requireAdminAuth);

/**
 * POST /admin/analytics/tag-owner
 * Retroactively tag historical traffic as owner based on known fingerprints.
 * Body: { userAgentHashes: string[], ipHashes: string[], dryRun?: boolean }
 */
router.post("/tag-owner", (req: Request, res: Response) => {
  try {
    const db = getDb();
    const { userAgentHashes = [], ipHashes = [], dryRun = false } = req.body;

    if (userAgentHashes.length === 0 && ipHashes.length === 0) {
      res.status(400).json({ error: "Oppgi userAgentHashes og/eller ipHashes" });
      return;
    }

    const results: Record<string, number> = {};

    // Tag page views by user_agent_hash
    if (userAgentHashes.length > 0) {
      const placeholders = userAgentHashes.map(() => "?").join(",");

      if (dryRun) {
        const count = db.prepare(
          `SELECT COUNT(*) as count FROM analytics_page_views WHERE user_agent_hash IN (${placeholders}) AND (is_owner IS NULL OR is_owner = 0)`
        ).get(...userAgentHashes) as any;
        results.pageViewsByUAHash = count.count;
      } else {
        const r = db.prepare(
          `UPDATE analytics_page_views SET is_owner = 1 WHERE user_agent_hash IN (${placeholders}) AND (is_owner IS NULL OR is_owner = 0)`
        ).run(...userAgentHashes);
        results.pageViewsByUAHash = r.changes;
      }
    }

    // Tag page views by session IP (session_id starts with ip_hash:)
    if (ipHashes.length > 0) {
      let pvByIp = 0;
      for (const ip of ipHashes) {
        if (dryRun) {
          const count = db.prepare(
            `SELECT COUNT(*) as count FROM analytics_page_views WHERE session_id LIKE ? AND (is_owner IS NULL OR is_owner = 0)`
          ).get(ip + ":%") as any;
          pvByIp += count.count;
        } else {
          const r = db.prepare(
            `UPDATE analytics_page_views SET is_owner = 1 WHERE session_id LIKE ? AND (is_owner IS NULL OR is_owner = 0)`
          ).run(ip + ":%");
          pvByIp += r.changes;
        }
      }
      results.pageViewsByIP = pvByIp;

      // Tag queries by client_ip_hash
      const qPlaceholders = ipHashes.map(() => "?").join(",");
      if (dryRun) {
        const count = db.prepare(
          `SELECT COUNT(*) as count FROM analytics_queries WHERE client_ip_hash IN (${qPlaceholders}) AND (is_owner IS NULL OR is_owner = 0)`
        ).get(...ipHashes) as any;
        results.queriesByIP = count.count;
      } else {
        const r = db.prepare(
          `UPDATE analytics_queries SET is_owner = 1 WHERE client_ip_hash IN (${qPlaceholders}) AND (is_owner IS NULL OR is_owner = 0)`
        ).run(...ipHashes);
        results.queriesByIP = r.changes;
      }
    }

    res.json({
      success: true,
      dryRun,
      tagged: results,
      message: dryRun ? "Tørkjøring — ingen data endret" : "Historisk trafikk tagget som eier",
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

/**
 * GET /admin/analytics/summary
 * High-level analytics for the last 24 hours, plus a trailing-30-day `monthly_visits`
 * count (consumed by marketing-comms-agent's social-proof line).
 */
router.get("/summary", async (req: Request, res: Response) => {
  const vertical = parseVertical(req);
  // The main-thread fallback (OFFTHREAD_STATS_DISABLED=1, or a DB not in WAL
  // mode) runs the worker's own query, so monthly_visits means human visits
  // on both paths (marketing-comms-agent quotes it in outgoing e-mail).
  const r = await readStats<Summary24Result>(req, { name: "summary24", vertical }, () =>
    runAdminStatsQuery(getDb(), { name: "summary24", vertical }, Date.now()) as Summary24Result,
  );
  if (!r.ok) {
    sendAdminStatsUnavailable(res, r.error);
    return;
  }
  res.json({
    timeframe: "last 24 hours",
    vertical: vertical || "all",
    timestamp: new Date().toISOString(),
    ...r.value.summary,
    monthly_visits: r.value.monthlyVisits,
    utm: r.value.utm,
  });
});

/**
 * GET /admin/analytics/utm?hours=24
 * B4: landings by utm_source/medium/campaign (raw + rolled-up days).
 */
router.get("/utm", (req: Request, res: Response) => {
  const hours = Math.max(1, Math.min(87600, parseInt(req.query.hours as string) || 24));
  res.json({
    timeframe: `last ${hours} hours`,
    timestamp: new Date().toISOString(),
    utm: analyticsService.getUtmBreakdown(hours, parseVertical(req)),
  });
});

/**
 * GET /admin/analytics/confirmed-assistants?days=30&vertical=
 * Profile pages opened by ChatGPT, Claude, Perplexity or DuckDuckGo for someone
 * who asked, confirmed against the assistant's own address list, and how many
 * opens were checked with which outcome (confirmed-assistant-opens.ts).
 */
router.get("/confirmed-assistants", (req: Request, res: Response) => {
  try {
    const days = parseInt(req.query.days as string) || 30;
    res.json({ timestamp: new Date().toISOString(), ...computeConfirmedAssistantOpens(getDb(), days, parseVertical(req), Date.now()) });
  } catch (err) {
    console.error("[analytics] confirmed-assistants error:", err);
    res.status(500).json({ error: "confirmed-assistants failed" });
  }
});

/**
 * GET /admin/analytics/ai-agents?hours=24&days=90&vertical=
 * ai-sok B5: views per AI agent (OAI-SearchBot vs ChatGPT-User vs GPTBot, …)
 * from raw rows (`raw`, last `hours`, max 168) and, separately, from the
 * nightly rollup (`rollup`, rolled-up days within the last `days`, max 400).
 * `raw` rows also have `pages` and `matPages`: distinct pages the agent got.
 */
router.get("/ai-agents", (req: Request, res: Response) => {
  try {
    const hours = parseInt(req.query.hours as string) || 24;
    const days = parseInt(req.query.days as string) || 90;
    const out = computeAiAgentBreakdown(getDb(), hours, days, parseVertical(req), Date.now());
    res.json({
      timeframe: `last ${Math.max(1, Math.min(AI_AGENT_RAW_MAX_HOURS, hours))} hours (raw)`,
      timestamp: new Date().toISOString(),
      ...out,
    });
  } catch (err) {
    console.error("[analytics] ai-agents error:", err);
    res.status(500).json({ error: "ai-agents breakdown failed" });
  }
});

/**
 * GET /admin/analytics/summary/:hours
 * High-level analytics for the last N hours
 */
router.get("/summary/:hours", async (req: Request, res: Response) => {
  const hoursParam = req.params.hours as string;
  const hours = Math.max(1, Math.min(87600, parseInt(hoursParam) || 24));
  const vertical = parseVertical(req);
  const [rep, q] = await Promise.all([
    readReport(req, hours, vertical),
    readStats<QueryStats>(req, { name: "queryStats", hours, vertical }, () =>
      computeQueryStats(getDb(), hours, vertical, Date.now()),
    ).catch((err) => ({ ok: false as const, error: String(err) })),
  ]);
  if (!rep.ok || !q.ok) {
    sendAdminStatsUnavailable(res, !rep.ok ? rep.error : (q as { error: string }).error);
    return;
  }
  const summary = summaryFromReport(rep.value, q.value);
  res.json({
    timeframe: `last ${hours} hours`,
    vertical: vertical || "all",
    timestamp: new Date().toISOString(),
    ...summary,
    // How long raw rows are kept (the nightly prune, RFB_AUTO_PRUNE_DAYS), for the coverage note.
    coverage: summary.coverage ? { ...summary.coverage, retentionDays: rawRetentionDays() } : undefined,
  });
});

function rawRetentionDays(): number {
  return getRetentionWindowDays();
}

/**
 * GET /admin/analytics/producers
 * Top producers by view count
 * Query params:
 *   limit=20 (default)
 *   hours=24 (default)
 */
router.get("/producers", async (req: Request, res: Response) => {
  const limit = Math.min(100, parseInt(req.query.limit as string) || 20);
  const hours = Math.max(1, Math.min(87600, parseInt(req.query.hours as string) || 24));
  const vertical = parseVertical(req);

  const r = await readStats<TopProducerRow[]>(req, { name: "producers", limit, hours, vertical }, () =>
    analyticsService.getTopProducers(limit, hours, vertical)
  );
  if (!r.ok) {
    sendAdminStatsUnavailable(res, r.error);
    return;
  }
  const producers = r.value;
  res.json({
    timeframe: `last ${hours} hours`,
    count: producers.length,
    limit,
    timestamp: new Date().toISOString(),
    producers,
  });
});

/**
 * GET /admin/analytics/ai-deliveries
 * «Med i AI-svar» (dev-request 2026-10-14-med-i-ai-svar-per-profil): times
 * profiles were sent to AI assistants, platform sum for the last
 * AI_DELIVERY_WINDOW_DAYS days and since counting started (per AI and per
 * channel), plus the top profiles. Reads the daily sums in
 * profile_ai_deliveries (one row per profile x day x channel x AI), small
 * enough to read on the request.
 * Query params:
 *   vertical=rfb|dental|experiences (default: all, or host-locked)
 *   limit=10 (default; max 50)
 *   days=60 (default AI_DELIVERY_WINDOW_DAYS; 1–3650): the window of `window`
 *     and `top`, for the dashboard's «Med i AI-søk» card in the chosen period.
 */
router.get("/ai-deliveries", (req: Request, res: Response) => {
  try {
    const limit = Math.max(1, Math.min(50, parseInt(req.query.limit as string) || 10));
    const windowDays = Math.max(1, Math.min(3650, parseInt(req.query.days as string) || AI_DELIVERY_WINDOW_DAYS));
    const vertical = parseVertical(req);
    const db = getDb();
    const now = Date.now();
    const nameStmt = db.prepare("SELECT name FROM agents WHERE id = ?");
    const withNames = (rows: Array<{ profileId: string; total: number }>) =>
      rows.map((r) => ({ ...r, name: (nameStmt.get(r.profileId) as { name: string } | undefined)?.name ?? null }));
    // Top lists per vertical; with no vertical, rfb (the only vertical counted in S1).
    const topVertical = vertical ?? "rfb";
    res.json({
      vertical: vertical || "all",
      windowDays,
      window: computeAiDeliveries(db, vertical, undefined, windowDays, now),
      allTime: computeAiDeliveries(db, vertical, undefined, null, now),
      topVertical,
      top: withNames(computeAiDeliveryTopProfiles(db, topVertical, windowDays, now, limit)),
      topAllTime: withNames(computeAiDeliveryTopProfiles(db, topVertical, null, now, limit)),
    });
  } catch (err) {
    console.error("[analytics] ai-deliveries error:", err);
    res.status(500).json({ error: "internal error" });
  }
});

/**
 * GET /admin/analytics/ai-clicks
 * «Klikk fra AI-svar» (dev-request 2026-10-14-klikk-fra-ai-svar-per-profil,
 * slice 5c): visits from people who clicked through to a profile from an AI
 * assistant's answer, per vertical: platform sum for the last 60 days and
 * since counting started (per AI), the click rate (clicks per 100 «Sendt til
 * AI» deliveries over the same days; null when there were none) and the top
 * profiles of the 60 days with name and public link. Reads the daily sums in
 * profile_ai_clicks and profile_ai_deliveries; read-only, small enough for the
 * request. Each count carries `display` with the counting-since words
 * (services/admin-ai-clicks.ts).
 * Query params:
 *   vertical=rfb|dental|experiences (default: all three, or host-locked)
 *   limit=10 (default; max 50): size of each top list
 */
router.get("/ai-clicks", (req: Request, res: Response) => {
  try {
    const limit = Math.max(1, Math.min(50, parseInt(req.query.limit as string) || 10));
    const vertical = parseVertical(req);
    const verticals = vertical ? [vertical] : [...ADMIN_AI_CLICK_VERTICALS];
    res.json({
      vertical: vertical || "all",
      timestamp: new Date().toISOString(),
      ...computeAdminAiClicks(getDb(), verticals, Date.now(), limit),
    });
  } catch (err) {
    console.error("[analytics] ai-clicks error:", err);
    res.status(500).json({ error: "internal error" });
  }
});

/**
 * GET /admin/analytics/rfb-nye-forsider?dager=14&andel=10
 * Rett fra Bonden's two new pages (A2A dev-request 2026-12-22-rfb-nye-
 * forsider-kjopere-og-produsenter, S5): what they reported, by kind of
 * browser, and the front page's two groups side by side (AK14). Whole days
 * (UTC) up to and including yesterday; read-only.
 * Query params:
 *   dager=14 (default; 1 to the days raw visits are kept)
 *   andel=10|50 (default: what the switch stands at now): the share that had
 *     the new front page in those days. Without one there are no groups.
 */
router.get("/rfb-nye-forsider", (req: Request, res: Response) => {
  try {
    const days = Math.max(1, Math.min(getRetentionWindowDays(), parseInt(req.query.dager as string) || 14));
    const day = (ago: number) => new Date(Date.now() - ago * 86_400_000).toISOString().slice(0, 10);
    const now = { forside: newPageShare(RFB_FORSIDE_V3_FLAG), for_produsenter: newPageShare(RFB_FOR_PRODUSENTER_V2_FLAG), maaling: isRfbSidemaalingEnabled() };
    const asked = req.query.andel === undefined ? now.forside : Number(req.query.andel);
    const share = asked === 10 || asked === 50 ? asked : null;
    const [from, to] = [day(days), day(0)];
    res.json({
      fra: from, til_og_med: day(1), brytere_naa: now,
      meldinger: summarizeReports(getDb(), from, to),
      veien_dit: summarizeVeien(getDb(), from, to),
      grupper: share ? { andel: share, ...compareGroups(getDb(), share, from, to) } : null,
    });
  } catch (err) {
    console.error("[analytics] rfb-nye-forsider error:", err);
    res.status(500).json({ error: "internal error" });
  }
});

/**
 * GET /admin/analytics/year?vertical=rfb|dental|experiences
 * The five numbers of the site's strip over the last 12 months, each with its
 * start date (dev-request 2026-10-22-statistikk-samme-tall-12-mnd, S2): the
 * dashboard's cards when one site and «Siste år» are chosen. Read from the
 * same off-thread snapshot as the strip and /api/traffic-stats
 * (getTrafficStatsSnapshot), never computed on the request; `ready: false`
 * with `year: null` while the first computation after boot runs. One site
 * only: the strips are per site, and «Alle» uses the stored history.
 */
router.get("/year", (req: Request, res: Response) => {
  const vertical = parseVertical(req);
  if (!vertical) {
    res.status(400).json({ error: "vertical must be rfb, dental or experiences" });
    return;
  }
  try {
    res.json(adminTrafficYearBody(vertical, getTrafficStatsSnapshot(vertical)));
  } catch (err) {
    console.error("[analytics] year error:", err);
    res.status(500).json({ error: "internal error" });
  }
});

/**
 * GET /admin/analytics/cities
 * City-level analytics
 * Query params:
 *   hours=24 (default)
 */
router.get("/cities", async (req: Request, res: Response) => {
  const hours = Math.max(1, Math.min(87600, parseInt(req.query.hours as string) || 24));
  const vertical = parseVertical(req);

  const r = await readStats<CityStatsRow[]>(req, { name: "cities", hours, vertical }, () =>
    analyticsService.getCityStats(hours, vertical)
  );
  if (!r.ok) {
    sendAdminStatsUnavailable(res, r.error);
    return;
  }
  const cities = r.value;
  res.json({
    timeframe: `last ${hours} hours`,
    count: cities.length,
    timestamp: new Date().toISOString(),
    cities,
  });
});

/**
 * GET /admin/analytics/mcp-usage
 * MCP/A2A/agent-card usage — "hvilke verktøy gir mest, og hvem bruker oss mest"
 * (dev-request 2026-07-21-analytics-tre-boetter-mcp-logging-a2a-transparens,
 * Slice B). Reads analytics_mcp_calls, filled by src/services/mcp-usage-logger.ts.
 * Query params:
 *   hours=24 (default)
 *   vertical=rfb|dental|experiences (default: all, or host-locked)
 */
router.get("/mcp-usage", async (req: Request, res: Response) => {
  const hours = Math.max(1, Math.min(87600, parseInt(req.query.hours as string) || 24));
  const cutoff = sqliteDatetime(new Date(Date.now() - hours * 60 * 60 * 1000));
  const vf = verticalFilter(req);
  const db = getDb();

  const totalsByProtocol = db.prepare(`
    SELECT protocol, COUNT(*) as calls
    FROM analytics_mcp_calls
    WHERE created_at >= ? AND ${NOT_OWNER}${vf.sql}
    GROUP BY protocol
    ORDER BY calls DESC
  `).all(cutoff, ...vf.params) as Array<{ protocol: string; calls: number }>;

  const byTool = db.prepare(`
    SELECT protocol, tool_name, COUNT(*) as calls
    FROM analytics_mcp_calls
    WHERE created_at >= ? AND ${NOT_OWNER}${vf.sql} AND tool_name IS NOT NULL
    GROUP BY protocol, tool_name
    ORDER BY calls DESC
    LIMIT 50
  `).all(cutoff, ...vf.params) as Array<{ protocol: string; tool_name: string; calls: number }>;

  const byClient = db.prepare(`
    SELECT COALESCE(client_name, 'unknown') as client_name, COUNT(*) as calls,
           COUNT(DISTINCT tool_name) as distinct_tools
    FROM analytics_mcp_calls
    WHERE created_at >= ? AND ${NOT_OWNER}${vf.sql}
    GROUP BY client_name
    ORDER BY calls DESC
    LIMIT 50
  `).all(cutoff, ...vf.params) as Array<{ client_name: string; calls: number; distinct_tools: number }>;

  const byVertical = db.prepare(`
    SELECT vertical_id, COUNT(*) as calls
    FROM analytics_mcp_calls
    WHERE created_at >= ? AND ${NOT_OWNER}${vf.sql}
    GROUP BY vertical_id
    ORDER BY calls DESC
  `).all(cutoff, ...vf.params) as Array<{ vertical_id: string; calls: number }>;

  const totalCalls = totalsByProtocol.reduce((sum, r) => sum + r.calls, 0);

  // «AI-søk» lookups per vertical x client x tool, same counting rules as
  // computeAiLookups (search-stats-compute.ts). Heavy on prod-size tables, so
  // it runs in the stats worker's admin lane like the other admin statistics;
  // if that fails the rest of the response is still served.
  let aiLookups: unknown;
  try {
    const r = await readStats<AiLookupBreakdown>(req, { name: "aiLookupBreakdown", hours, vertical: parseVertical(req) }, () =>
      computeAiLookupBreakdown(getDb(), hours, parseVertical(req), Date.now()),
    );
    aiLookups = r.ok ? r.value : { error: r.error };
  } catch (err) {
    console.error("[analytics] mcp-usage aiLookups error:", err);
    aiLookups = { error: String(err) };
  }

  res.json({
    timeframe: `last ${hours} hours`,
    vertical: parseVertical(req) || "all",
    timestamp: new Date().toISOString(),
    totalCalls,
    byProtocol: totalsByProtocol,
    byTool,
    byClient,
    byVertical,
    aiLookups,
  });
});

/**
 * GET /admin/analytics/consumer-usage
 * Top consumer-API-key holders — "hvilke agenter bruker dataen min mest"
 * (dev-request 2026-07-13-agent-identity-usage-ledger, slice 2 / acceptance
 * criterion 3's second half). Reads consumer_usage_ledger + consumer_api_keys
 * (src/database/init.ts, src/middleware/consumer-identity.ts) — aggregate
 * call-counts only, never call content.
 *
 * Includes revoked AND erased keys in the aggregation: a revoke/erase only
 * stops a key from being recognized going forward, it never removes its
 * historical ledger rows (see the long comment on consumer_api_keys in
 * database/init.ts — the aggregate history stops being personal data once
 * an erased key's label/contact_email are nulled, so hiding it here would
 * just throw away real usage data for no privacy benefit). An erased key's
 * `label` is already null in the DB at that point, so it surfaces here as
 * an anonymous "key #<id>" the same way the erasure path intends.
 *
 * No join against page-view/UTM analytics tables: consumer API keys and the
 * existing anonymous analytics_* tables share no common identity column
 * (by design — issuing a key never attaches it to a browser/session), so
 * there is nothing to join on today. Flagging this explicitly rather than
 * fabricating a join — the spec's "joinable with UTM/analytics-kilde"
 * wording is satisfied by both datasets already being queryable by the same
 * `day` (YYYY-MM-DD) key for an external report to correlate manually, not
 * by this endpoint performing a SQL join itself.
 *
 * Query params:
 *   days=7 (default; 1-90)
 *   limit=50 (default; max consumers returned, 1-200)
 */
router.get("/consumer-usage", (req: Request, res: Response) => {
  const days = Math.max(1, Math.min(90, parseInt(req.query.days as string) || 7));
  const limit = Math.max(1, Math.min(200, parseInt(req.query.limit as string) || 50));
  const sinceDay = new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
  const db = getDb();

  const topConsumers = db
    .prepare(
      `SELECT k.id AS key_id, k.label, k.rate_tier, k.created_at,
              (k.revoked_at IS NOT NULL) AS revoked, (k.deleted_at IS NOT NULL) AS erased,
              SUM(l.call_count) AS total_calls,
              COUNT(DISTINCT l.endpoint_or_tool) AS distinct_tools,
              MAX(l.day) AS last_active_day
       FROM consumer_usage_ledger l
       JOIN consumer_api_keys k ON k.id = l.key_id
       WHERE l.day >= ?
       GROUP BY k.id
       ORDER BY total_calls DESC
       LIMIT ?`,
    )
    .all(sinceDay, limit) as Array<{
    key_id: number;
    label: string | null;
    rate_tier: string;
    created_at: string;
    revoked: number;
    erased: number;
    total_calls: number;
    distinct_tools: number;
    last_active_day: string;
  }>;

  const byTool = db
    .prepare(
      `SELECT endpoint_or_tool, SUM(call_count) AS total_calls, COUNT(DISTINCT key_id) AS distinct_keys
       FROM consumer_usage_ledger
       WHERE day >= ?
       GROUP BY endpoint_or_tool
       ORDER BY total_calls DESC
       LIMIT 50`,
    )
    .all(sinceDay) as Array<{ endpoint_or_tool: string; total_calls: number; distinct_keys: number }>;

  const totals = db
    .prepare(
      `SELECT COUNT(*) AS total_keys,
              SUM(CASE WHEN revoked_at IS NULL AND deleted_at IS NULL THEN 1 ELSE 0 END) AS active_keys
       FROM consumer_api_keys`,
    )
    .get() as { total_keys: number; active_keys: number };

  res.json({
    timeframe: `last ${days} days`,
    timestamp: new Date().toISOString(),
    totalKeysIssued: totals.total_keys,
    activeKeys: totals.active_keys,
    consumersWithUsage: topConsumers.length,
    topConsumers,
    byTool,
  });
});

/**
 * GET /admin/analytics/export/:table
 * Export raw analytics data — OR, as of dev-request 2026-09-02-analytics-
 * historikk-rollup-lesere-foer-retention Skive 4, one of the five permanent
 * rollup tables (page_view_daily/sessions_daily/query_daily/
 * query_text_daily/agent_view_daily — schemas in database/init.ts, written
 * by retention-service.ts's rollupAndPrune* functions before raw rows are
 * pruned).
 * Params:
 *   table = "page_views" | "queries" | "agent_views"
 *         | "page_view_daily" | "sessions_daily" | "query_daily"
 *         | "query_text_daily" | "agent_view_daily"
 * Query params:
 *   limit=1000 (default; rollup tables default 10000 — already-aggregated
 *     permanent history, much smaller per row count than raw)
 *   offset=0 (default)
 *   format=json (default) | csv — ROLLUP TABLES ONLY. The three original raw
 *     tables above are unchanged: always JSON, `format` is ignored for them,
 *     exactly as before this slice.
 */
router.get("/export/:table", (req: Request, res: Response) => {
  const table = req.params.table as string;
  const RAW_TABLES = ["page_views", "queries", "agent_views"] as const;

  // ── Original three raw tables: behaviour is 100% unchanged ───────────
  if ((RAW_TABLES as readonly string[]).includes(table)) {
    const limit = Math.min(10000, parseInt(req.query.limit as string) || 1000);
    const offset = Math.max(0, parseInt(req.query.offset as string) || 0);

    // On an isolation-locked host, scope the raw export to that vertical too so
    // a per-site dashboard can never dump another vertical's rows.
    const result = analyticsService.exportData(
      table as "page_views" | "queries" | "agent_views",
      limit,
      offset,
      lockedVerticalForHost(req),
    );
    res.json({
      table,
      timestamp: new Date().toISOString(),
      ...result,
    });
    return;
  }

  // ── Skive 4: the five permanent rollup tables, JSON or CSV ────────────
  if (isRollupTableName(table)) {
    const rollupTable = table as RollupTableName;
    const limit = Math.min(100000, parseInt(req.query.limit as string) || 10000);
    const offset = Math.max(0, parseInt(req.query.offset as string) || 0);
    const format = String(req.query.format || "json").toLowerCase();
    // Same isolation-locked-host scoping as the raw path above (no free-form
    // ?vertical= override, matching the raw export's own convention).
    const vertical = lockedVerticalForHost(req);

    if (format === "csv") {
      const csv = rollupTableToCsv(rollupTable, { vertical, limit, offset });
      res.setHeader("Content-Type", "text/csv; charset=utf-8");
      res.setHeader("Content-Disposition", `attachment; filename="${rollupTable}.csv"`);
      res.send(csv);
      return;
    }

    const db = getDb();
    const columns = getRollupTableColumns(rollupTable);
    const hasVertical = (columns as readonly string[]).includes("vertical_id");
    const where = hasVertical && vertical ? "WHERE vertical_id = ?" : "";
    const params: string[] = hasVertical && vertical ? [vertical] : [];

    const countResult = db.prepare(`SELECT COUNT(*) as count FROM ${rollupTable} ${where}`).get(...params) as any;
    const total = countResult.count;
    const data = db
      .prepare(`SELECT ${columns.join(", ")} FROM ${rollupTable} ${where} ORDER BY day DESC LIMIT ? OFFSET ?`)
      .all(...params, limit, offset) as any[];

    res.json({
      table: rollupTable,
      timestamp: new Date().toISOString(),
      data,
      total,
      limit,
      offset,
    });
    return;
  }

  res.status(400).json({
    error:
      "Invalid table. Must be one of: page_views, queries, agent_views, " +
      "page_view_daily, sessions_daily, query_daily, query_text_daily, agent_view_daily",
  });
});

/**
 * POST /admin/analytics/prune
 * Delete analytics data older than specified days
 * Body:
 *   {
 *     "olderThanDays": 90
 *   }
 */
router.post("/prune", (req: Request, res: Response) => {
  const olderThanDays = req.body.olderThanDays || 90;

  if (olderThanDays < 7) {
    res.status(400).json({ error: "Cannot prune data newer than 7 days (privacy/audit trail)" });
    return;
  }

  const pruned = analyticsService.pruneOldData(olderThanDays);
  res.json({
    success: true,
    message: `Pruned ${pruned} old analytics records`,
    olderThanDays,
    timestamp: new Date().toISOString(),
  });
});

/**
 * GET /admin/analytics/health
 * Simple health check for analytics system
 */
router.get("/health", (_req: Request, res: Response) => {
  try {
    // Try to get a summary — if it succeeds, the DB is working
    const summary = analyticsService.getSummary(1);
    res.json({
      status: "healthy",
      analytics_tables: ["analytics_page_views", "analytics_queries", "analytics_agent_views"],
      records_24h: summary.pageViews + summary.totalQueries,
      timestamp: new Date().toISOString(),
    });
  } catch (err) {
    res.status(500).json({
      status: "error",
      error: String(err),
      timestamp: new Date().toISOString(),
    });
  }
});

/**
 * GET /admin/analytics/visitors
 * Detailed visitor list with session info
 */
router.get("/visitors", async (req: Request, res: Response) => {
  const hours = windowHours(req);
  const limit = Math.min(200, parseInt(req.query.limit as string) || 50);
  const r = await readReport(req, hours, parseVertical(req));
  if (!r.ok) {
    sendAdminStatsUnavailable(res, r.error);
    return;
  }
  // Visitors of every class: the most page views first (as before S1), or the
  // most recently active first with ?sort=recent (the dashboard's activity list).
  const sort = req.query.sort === "recent" ? "recent" : "views";
  res.json({ visitors: visitorsFromReport(r.value, limit, sort) });
});

/**
 * GET /admin/analytics/history?days=90|all&vertical=
 * The stored traffic history (S3 of dev-request
 * 2026-10-13-statistikk-riktig-for-investorer): sums over the stored days of
 * the last `days` days up to yesterday (UTC), the daily series, and every
 * stored week and month plus the current one so far. Raw rows only live 60
 * days; this is what the dashboard shows for longer windows and in its
 * month-by-month table. Definitions: services/traffic-history-compute.ts.
 * `alerts[]` (additive, [] when none): yesterday vs. the median of the 7 days
 * before, per group; vertical=all also covers each vertical. services/traffic-alerts.ts.
 */
router.get("/history", async (req: Request, res: Response) => {
  const raw = String(req.query.days ?? "all");
  const days = raw === "all" ? null : Math.max(1, Math.min(3650, parseInt(raw, 10) || 90));
  const vertical = parseVertical(req);
  const r = await readStats<HistoryView>(req, { name: "trafficHistory", days, vertical }, () =>
    computeHistoryView(getDb(), days, vertical ?? "all", Date.now()),
  ).catch((err) => ({ ok: false as const, error: String(err) }));
  if (!r.ok) {
    sendAdminStatsUnavailable(res, (r as { error: string }).error);
    return;
  }
  res.json({ ...r.value, job: getTrafficHistoryJobState(), rawRetentionDays: rawRetentionDays(), alerts: computeTrafficAlertsFromDb(getDb(), vertical ?? "all", Date.now()) });
});

/**
 * GET /admin/analytics/hourly
 * Hourly traffic breakdown for chart
 */
router.get("/hourly", async (req: Request, res: Response) => {
  // Hourly buckets up to a week, UTC days beyond (the report's series), so a
  // longer window reads the same report as the cards instead of its own.
  const hours = windowHours(req);
  const r = await readReport(req, hours, parseVertical(req));
  if (!r.ok) {
    sendAdminStatsUnavailable(res, r.error);
    return;
  }
  // UTC hour buckets, zero-filled. `views` = page views of every class;
  // human/AI/bot split and visitors per hour alongside.
  res.json({
    unit: r.value.series.unit,
    hourly: r.value.series.points.map((p) => ({
      hour: p.t,
      views: p.views,
      visitors: p.visitors,
      humanViews: p.humanViews,
      aiViews: p.aiViews,
      botViews: p.botViews,
      humanVisitors: p.humanVisitors,
    })),
  });
});

/**
 * GET /admin/analytics/pages
 * Top pages by view count
 */
router.get("/pages", async (req: Request, res: Response) => {
  const hours = windowHours(req);
  const limit = Math.min(100, parseInt(req.query.limit as string) || 20);
  const r = await readReport(req, hours, parseVertical(req));
  if (!r.ok) {
    sendAdminStatsUnavailable(res, r.error);
    return;
  }
  // Page views only (page-view-definition.ts): no static files, redirects,
  // errors or scanner probes. Human / AI / bot split per page.
  res.json({ pages: topPagesFromReport(r.value, limit) });
});

// ─── Device classification for /devices (Enheter widget) ────────────────
// session_id has TWO possible shapes here (2nd review round, C2 follow-up):
//   - HUMAN traffic (current format, since the C2 privacy fix in this same
//     branch): `${ipHash}:${bucket}:${hash}` where bucket is one of
//     HUMAN_DEVICE_BUCKETS ('mobile'/'tablet'/'desktop') — no raw UA. The
//     bucket is already known; it must be read literally, not re-derived.
//   - Everything else (bots/dev-tools that keep their exact UA in
//     session_id, PLUS any pre-migration legacy human rows still holding a
//     raw UA): `${ipHash}:${rawUserAgentOrBotToken}` — same as before this
//     fix, classified by substring match over that raw string.
// Exported for direct unit coverage (more testable than driving the whole
// route + DB for every case).
export function deriveDeviceFromSessionId(sessionId: string): 'desktop' | 'mobile' | 'tablet' | 'unknown' {
  return deviceForSession(sessionId);
}

/**
 * GET /admin/analytics/devices
 * Device type breakdown
 */
router.get("/devices", async (req: Request, res: Response) => {
  const r = await readReport(req, windowHours(req), parseVertical(req));
  if (!r.ok) {
    sendAdminStatsUnavailable(res, r.error);
    return;
  }
  // Human visitors only (traffic-report.ts classes); bots have their own panel.
  // count = page views, visitors = distinct visitors, visits = visits.
  const devices = Object.entries(r.value.human.devices)
    .map(([device, t]) => ({ device, count: t.views, visitors: t.visitors, visits: t.visits }))
    .filter((d) => d.count > 0)
    .sort((a, b) => b.count - a.count);
  res.json({ devices });
});

/**
 * GET /admin/analytics/conversations
 * Samtaler (business-level agent-to-agent conversations) totals and per-source.
 * Separate signal from HTTP page-views; see conversation-service.
 * total/bySource are the PUBLIC (countable) numbers. byTrafficClass keeps
 * the excluded rows visible to admins (internal / spam / probe), and
 * a2aGuard counts the POST /a2a calls the spam guard turned away since boot
 * (those no longer leave a conversation row at all).
 */
router.get("/conversations", (req: Request, res: Response) => {
  try {
    // Lazy import to avoid circular init at module load.
    const { conversationService } = require("../services/conversation-service");
    const { getA2aGuardStats } = require("../services/a2a-traffic-classifier");
    // ?hours= and ?vertical= (S3 of 2026-10-13-statistikk-riktig-for-investorer):
    // the dashboard's window and site. Without them: all time, rettfrabonden
    // only, as before. Internal fleet traffic and classified spam/probes are
    // never counted (getSourceStats' public rule).
    const hours = req.query.hours !== undefined ? windowHours(req) : null;
    const vertical = parseVertical(req);
    const filtered = hours !== null || req.query.vertical !== undefined || !!lockedVerticalForHost(req);
    const sourceStats = conversationService.getSourceStats(filtered
      ? {
          allVerticals: !vertical,
          verticalId: vertical,
          since: hours !== null ? new Date(Date.now() - hours * 3600_000).toISOString() : undefined,
        }
      : {}) as Array<{ source: string; count: number; lastActivity: string }>;
    const total = sourceStats.reduce((s, r) => s + r.count, 0);
    const bySource: Record<string, number> = { mcp: 0, a2a: 0, web: 0, api: 0 };
    for (const r of sourceStats) {
      bySource[r.source] = r.count;
    }
    res.json({
      timestamp: new Date().toISOString(),
      ...(filtered ? { hours, vertical: vertical || "all" } : {}),
      total,
      bySource,
      sourceStats,
      byTrafficClass: conversationService.getTrafficClassBreakdown(),
      a2aGuard: getA2aGuardStats(),
    });
  } catch (err) {
    console.error("[analytics] conversations error:", err);
    res.json({ total: 0, bySource: {}, sourceStats: [] });
  }
});

/**
 * GET /admin/analytics/traffic-classification
 * Classifies visitors into: human, bot, dev, scanner
 * This is the key endpoint for understanding real vs artificial traffic
 */
router.get("/traffic-classification", async (req: Request, res: Response) => {
  const hours = windowHours(req);
  const r = await readReport(req, hours, parseVertical(req));
  if (!r.ok) {
    sendAdminStatsUnavailable(res, r.error);
    return;
  }
  const rep = r.value;
  const c = rep.classes;
  const sum = (...ts: Array<{ views: number; visitors: number; visits: number }>) => ({
    views: ts.reduce((a, t) => a + t.views, 0),
    sessions: ts.reduce((a, t) => a + t.visitors, 0),
    visits: ts.reduce((a, t) => a + t.visits, 0),
  });
  // `sessions` keeps its old name but is distinct visitors (IP + browser);
  // `visits` applies the 30-minute rule. The six buckets add up to the totals.
  const classification = {
    human: sum(c.human),
    ai_search: sum(c.ai_search),
    ai_crawler: sum(c.ai_crawler),
    bot: sum(c.search_engine, c.seo_bot, c.social, c.other_bot),
    dev: sum(c.dev),
    scanner: sum(c.scanner, c.scraper),
  };
  res.json({
    timeframe: `last ${hours} hours`,
    timestamp: new Date().toISOString(),
    totalViews: rep.totals.views,
    totalSessions: rep.totals.visitors,
    totalVisits: rep.totals.visits,
    classification,
    classes: rep.classes,
    coverage: rep.coverage,
    aiAgents: rep.aiAgents,
    bots: rep.bots,
    otherUaSamples: rep.otherUaSamples,
    humanSessions: rep.human.topSessions,
    human: {
      avgVisitSeconds: rep.human.avgVisitSeconds,
      pagesPerVisit: rep.human.pagesPerVisit,
      bounceRate: rep.human.bounceRate,
    },
  });
});

/**
 * GET /admin/analytics/referrers
 * Shows actual referrer URLs for non-direct traffic
 */
router.get("/referrers", async (req: Request, res: Response) => {
  const hours = windowHours(req);
  const r = await readReport(req, hours, parseVertical(req));
  if (!r.ok) {
    sendAdminStatsUnavailable(res, r.error);
    return;
  }
  // External sites that sent human visits (the referrer of each visit's first
  // page). Navigation inside our own sites is not a referral.
  res.json({
    timeframe: `last ${hours} hours`,
    timestamp: new Date().toISOString(),
    referrers: r.value.human.referrers.map((x) => ({
      referrer: x.host,
      host: x.host,
      source: x.key,
      label: x.label,
      visits: x.visits,
      unique_visitors: x.visitors,
    })),
  });
});

// ═══════════════════════════════════════════════════════════════
// OPS AGENT ENDPOINTS — automated remediation actions
// These are called by the rfb-ops-agent scheduled task when
// issues are detected. All require X-Admin-Key auth.
// ═══════════════════════════════════════════════════════════════

/**
 * POST /admin/analytics/ops/clear-cache
 * Clears all in-memory caches (marketplace, analytics, traffic stats).
 * Use when: memory is high, or data seems stale.
 */
router.post("/ops/clear-cache", (_req: Request, res: Response) => {
  try {
    const { marketplaceRegistry } = require("../services/marketplace-registry");
    // Invalidate marketplace cache
    marketplaceRegistry._agentsCache = null;
    marketplaceRegistry._statsCache = null;
    marketplaceRegistry._agentsCacheTime = 0;
    marketplaceRegistry._statsCacheTime = 0;

    // Invalidate analytics summary cache
    if (analyticsService._summaryCache) {
      analyticsService._summaryCache.clear();
    }

    // Force garbage collection if available
    if (global.gc) global.gc();

    const mem = process.memoryUsage();
    res.json({
      success: true,
      action: "clear-cache",
      message: "All caches cleared",
      memoryAfter: {
        rssMb: Math.round(mem.rss / 1024 / 1024),
        heapUsedMb: Math.round(mem.heapUsed / 1024 / 1024),
      },
    });
  } catch (err) {
    res.status(500).json({ success: false, error: String(err) });
  }
});

/**
 * POST /admin/analytics/ops/prune
 * Prune analytics data older than N days. Default: 30 days.
 * Use when: DB size is large, or analytics tables have too many rows.
 * Body: { daysToKeep?: number }
 *
 * dev-request 2026-09-02-analytics-historikk-rollup-lesere-foer-retention
 * (FUNN rfb-analytics-ops-prune-route-samme-blodning-annen-sti): this route
 * used to carry its own copy of the raw, unconditional
 * `DELETE ... WHERE created_at < ?` against all three analytics tables —
 * the exact history-destroying pattern lokal#782 removed from the nightly
 * auto-prune tick, reachable via a different path. It now delegates to the
 * same AnalyticsService.runAutoPrune(): analytics_page_views are rolled up
 * into page_view_daily in the same transaction as the delete, and
 * analytics_queries / analytics_agent_views were never deleted until their
 * rollup tables existed (reported via skippedPendingRollup /
 * wouldDeleteIfPruned). Response shape is a superset of the old one.
 *
 * orch-pr-20260903-analytics-rollup-slice2: those rollup tables now exist
 * (query_daily / query_text_daily / agent_view_daily), so all three tables are
 * rolled up and pruned again. This route needed NO change — it just echoes
 * whatever runAutoPrune() returns; skippedPendingRollup is simply [] now and
 * deleted.queries/.agentViews carry real counts instead of a hardcoded 0.
 */
router.post("/ops/prune", (req: Request, res: Response) => {
  try {
    const db = getDb();
    const daysToKeep = Math.max(7, parseInt(req.body?.daysToKeep) || 30);

    const result = analyticsService.runAutoPrune({ daysToKeep });

    const pvAfter = (db.prepare("SELECT COUNT(*) as c FROM analytics_page_views").get() as any).c;
    const qAfter = (db.prepare("SELECT COUNT(*) as c FROM analytics_queries").get() as any).c;
    const avAfter = (db.prepare("SELECT COUNT(*) as c FROM analytics_agent_views").get() as any).c;

    res.json({
      success: true,
      action: "prune",
      daysKept: result.daysKept,
      cutoff: result.cutoff,
      deleted: result.deleted,
      skippedPendingRollup: result.skippedPendingRollup,
      wouldDeleteIfPruned: result.wouldDeleteIfPruned,
      remaining: {
        pageViews: pvAfter,
        queries: qAfter,
        agentViews: avAfter,
      },
    });
  } catch (err) {
    res.status(500).json({ success: false, error: String(err) });
  }
});

// ─── Background maintenance jobs (tasks-prune / vacuum) ─────────────────────
// Incident (2026-07-04): a single-transaction DELETE over ~4093 `tasks` rows
// (with sizeable params/result/error BLOB columns) immediately followed by
// `wal_checkpoint(TRUNCATE)` blocked the single-threaded Node event loop for
// ~12 minutes in production, because better-sqlite3 is a SYNCHRONOUS API —
// every call blocks the JS thread for its full duration with zero yielding.
// The fix: run the delete (and VACUUM) as background jobs, chunked in small
// transactions with an explicit yield (setImmediate) between chunks so
// concurrent HTTP requests keep getting served while the job runs, and let
// callers poll GET /ops/jobs/:jobId instead of holding a request open.
//
// In-memory only — jobs don't need to survive a process restart, and a
// process-wide lock (activeJobId) ensures only one maintenance job (prune OR
// vacuum) runs at a time, since two concurrent runs of this class of job is
// what made the original incident worse.
type MaintenanceJobType = "tasks-prune" | "vacuum";
type MaintenanceJobStatus = "running" | "done" | "failed";

interface MaintenanceJob {
  jobId: string;
  type: MaintenanceJobType;
  status: MaintenanceJobStatus;
  rowsDeleted: number;
  rowsRemaining: number;
  startedAt: string;
  finishedAt?: string;
  error?: string;
  // vacuum-only, populated on completion
  sizeBeforeMb?: number;
  sizeAfterMb?: number;
  freedMb?: number;
}

const jobRegistry = new Map<string, MaintenanceJob>();
let activeJobId: string | null = null;

const PRUNE_CHUNK_SIZE = 200;
// Passive checkpoint every N chunks (=N*PRUNE_CHUNK_SIZE rows) during a prune
// job. PASSIVE never blocks on concurrent readers/writers (unlike TRUNCATE),
// so it's safe to run mid-job.
const PRUNE_CHECKPOINT_EVERY_N_CHUNKS = 10;

function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

/**
 * Tables with a foreign key referencing tasks(id) that do NOT have
 * ON DELETE CASCADE, so their rows for a chunk's task IDs must be deleted
 * BEFORE that chunk's `tasks` rows — otherwise the parent DELETE fails with
 * a SQLite "FOREIGN KEY constraint failed" error (prod incident 2026-07-07:
 * jobId e0cd7421, 4300 eligible rows, failed immediately with rowsDeleted:
 * 0). Verified against src/database/init.ts (grepped every CREATE TABLE
 * block for `REFERENCES tasks` / a plausible `task_id` column) — as of this
 * fix the ONLY such table is `conversations` (column `task_id`).
 * `messages.conversation_id` already has `ON DELETE CASCADE` onto
 * conversations(id), so deleting a conversation row here cascades its
 * messages automatically — no separate messages delete is needed.
 *
 * If a future migration adds another table with a FK to tasks(id), add its
 * scoped delete here too (see dev-request
 * 2026-07-07-tasks-prune-fk-cascade-fix.md for the re-audit method).
 */
function deleteChunkChildRows(db: ReturnType<typeof getDb>, ids: readonly string[]): void {
  if (ids.length === 0) return;
  const placeholders = ids.map(() => "?").join(",");
  db.prepare(`DELETE FROM conversations WHERE task_id IN (${placeholders})`).run(...ids);
}

/**
 * Chunked background delete for /ops/tasks-prune {dryRun:false}.
 * Deletes at most PRUNE_CHUNK_SIZE rows per transaction, yielding to the
 * event loop between chunks. Idempotent/resumable: the WHERE filter
 * (status IN (...) AND created_at < cutoff) naturally skips already-deleted
 * rows, so re-running (or a job that dies mid-way) is always safe — no
 * separate resume-state is needed beyond the activeJobId lock.
 *
 * Delete order within each chunk (2026-07-07 FK fix): child rows in tables
 * that reference tasks(id) — see deleteChunkChildRows above — are deleted
 * FIRST, scoped to that exact chunk's task IDs, then the chunk's `tasks`
 * rows are deleted, all inside the same per-chunk transaction. Selecting the
 * chunk's IDs up front (instead of the old rowid-scoped correlated
 * sub-DELETE) is what makes scoping the child-table deletes to "just this
 * chunk" possible.
 */
async function runTasksPruneJob(jobId: string, cutoff: string): Promise<void> {
  const job = jobRegistry.get(jobId);
  if (!job) return;
  try {
    const db = getDb();
    const selectChunkIds = db.prepare(
      "SELECT id FROM tasks WHERE status IN ('completed','failed','canceled') AND created_at < ? LIMIT ?"
    );
    const deleteTasksByIds = (ids: readonly string[]) => {
      const placeholders = ids.map(() => "?").join(",");
      return db.prepare(`DELETE FROM tasks WHERE id IN (${placeholders})`).run(...ids).changes;
    };
    // One transaction per chunk: child rows first, then the parent tasks
    // rows, so a chunk either fully deletes (parent + children) or fully
    // rolls back — never leaves an FK-violating half-state.
    const deleteChunkTxn = db.transaction((ids: readonly string[]) => {
      deleteChunkChildRows(db, ids);
      return deleteTasksByIds(ids);
    });

    let chunkCount = 0;
    for (;;) {
      const ids = (selectChunkIds.all(cutoff, PRUNE_CHUNK_SIZE) as Array<{ id: string }>).map((r) => r.id);
      if (ids.length === 0) break; // nothing left eligible

      const changes = deleteChunkTxn(ids);
      chunkCount++;
      job.rowsDeleted += changes;
      job.rowsRemaining = Math.max(0, job.rowsRemaining - changes);

      if (chunkCount % PRUNE_CHECKPOINT_EVERY_N_CHUNKS === 0) {
        // PASSIVE only — never TRUNCATE while the job is actively deleting.
        db.pragma("wal_checkpoint(PASSIVE)");
      }

      // Yield control back to the event loop so queued HTTP requests get a
      // turn before we start the next chunk's transaction.
      await yieldToEventLoop();
    }

    // Final passive checkpoint now that deletes are done. TRUNCATE is
    // reserved for the dedicated vacuum job — running it here (as the old
    // synchronous code did right after the delete) is exactly the pattern
    // that stalled prod, since TRUNCATE requires no concurrent readers or
    // writers holding the WAL.
    db.pragma("wal_checkpoint(PASSIVE)");

    job.status = "done";
    job.finishedAt = new Date().toISOString();
  } catch (err) {
    job.status = "failed";
    job.error = String(err);
    job.finishedAt = new Date().toISOString();
  } finally {
    if (activeJobId === jobId) activeJobId = null;
  }
}

/**
 * Background job wrapper for /ops/vacuum. Responds 202 immediately; the
 * actual work (checkpoint + VACUUM) runs here.
 *
 * IMPORTANT: db.exec("VACUUM") itself is a single, synchronous,
 * un-chunkable better-sqlite3 call — SQLite rewrites the entire database
 * file in one pass and there is no API to break that into yieldable steps.
 * This job therefore STILL briefly blocks the Node event loop for VACUUM's
 * duration (proportional to DB size) — that is a SQLite/better-sqlite3
 * constraint, not something this chunking can fix. What this DOES fix: the
 * HTTP response is no longer held open for that duration (caller gets 202 +
 * jobId immediately and can poll GET /ops/jobs/:jobId instead of blocking a
 * TCP connection), and the initial wal_checkpoint(PASSIVE) + yield below
 * moves as much work as possible out of the blocking section. Schedule
 * vacuum runs off-peak regardless.
 */
async function runVacuumJob(jobId: string): Promise<void> {
  const job = jobRegistry.get(jobId);
  if (!job) return;
  try {
    const db = getDb();
    const fs = require("fs");
    const dbPath = process.env.DB_PATH || "./data/lokal.db";

    let sizeBefore = 0;
    try { sizeBefore = fs.statSync(dbPath).size; } catch {}

    // Passive checkpoint first — never blocks on concurrent readers/writers.
    db.pragma("wal_checkpoint(PASSIVE)");
    await yieldToEventLoop();

    // Terminal step — unavoidably blocking, see doc comment above.
    assertDbNotBeingRead(db);
    db.pragma("wal_checkpoint(TRUNCATE)");
    db.exec("VACUUM");

    let sizeAfter = 0;
    try { sizeAfter = fs.statSync(dbPath).size; } catch {}

    job.sizeBeforeMb = Number((sizeBefore / 1024 / 1024).toFixed(1));
    job.sizeAfterMb = Number((sizeAfter / 1024 / 1024).toFixed(1));
    job.freedMb = Number(((sizeBefore - sizeAfter) / 1024 / 1024).toFixed(1));
    job.status = "done";
    job.finishedAt = new Date().toISOString();
  } catch (err) {
    job.status = "failed";
    job.error = String(err);
    job.finishedAt = new Date().toISOString();
  } finally {
    if (activeJobId === jobId) activeJobId = null;
  }
}

/**
 * GET /admin/analytics/ops/jobs/:jobId
 * Poll status/progress of a background maintenance job (tasks-prune or
 * vacuum) started via the endpoints below.
 */
router.get("/ops/jobs/:jobId", (req: Request, res: Response) => {
  const job = jobRegistry.get(String(req.params.jobId));
  if (!job) {
    res.status(404).json({ success: false, error: "job_not_found" });
    return;
  }
  res.json({ success: true, ...job });
});

/**
 * POST /admin/analytics/ops/vacuum
 * Run SQLite VACUUM to reclaim disk space and defragment.
 * Use when: DB size seems large relative to row counts (fragmentation).
 * WARNING: VACUUM itself still briefly locks/blocks the process (see the
 * doc comment on runVacuumJob above) — this endpoint no longer holds the
 * HTTP response open for it, but you should still schedule runs off-peak.
 *
 * Responds 202 {jobId} immediately; poll GET /ops/jobs/:jobId for status.
 * Only one maintenance job (this or tasks-prune) may run at a time — a
 * second POST while one is active gets 409 {error:"job_in_progress"}.
 */
router.post("/ops/vacuum", (_req: Request, res: Response) => {
  try {
    if (activeJobId) {
      const active = jobRegistry.get(activeJobId);
      res.status(409).json({ success: false, error: "job_in_progress", activeJobId, activeJobType: active?.type });
      return;
    }

    const jobId = randomUUID();
    const job: MaintenanceJob = {
      jobId,
      type: "vacuum",
      status: "running",
      rowsDeleted: 0,
      rowsRemaining: 0,
      startedAt: new Date().toISOString(),
    };
    jobRegistry.set(jobId, job);
    activeJobId = jobId;

    // Fire-and-forget: the job updates its own registry entry as it runs.
    runVacuumJob(jobId).catch((err) => {
      const j = jobRegistry.get(jobId);
      if (j) {
        j.status = "failed";
        j.error = String(err);
        j.finishedAt = new Date().toISOString();
      }
      if (activeJobId === jobId) activeJobId = null;
    });

    res.status(202).json({ success: true, jobId, action: "vacuum" });
  } catch (err) {
    res.status(500).json({ success: false, error: String(err) });
  }
});

/**
 * POST /admin/analytics/ops/tasks-prune
 * Delete terminal A2A tasks (completed/failed/canceled) older than N days.
 * Tasks in-flight (submitted/working/input-required) are never touched.
 * Body: { dryRun?: boolean (default true), daysToKeep?: number (default 30) }
 *
 * dryRun:true (default) — UNCHANGED: synchronous, fast, read-only, same
 * response shape as before (PR #137).
 *
 * dryRun:false — runs as a background job (see runTasksPruneJob above):
 * responds 202 {jobId} immediately instead of blocking until the delete
 * finishes. Poll GET /ops/jobs/:jobId for progress. Only one maintenance
 * job (this or vacuum) may run at a time — a second POST while one is
 * active gets 409 {error:"job_in_progress"}.
 */
router.post("/ops/tasks-prune", (req: Request, res: Response) => {
  try {
    const db = getDb();
    const dryRun = req.body.dryRun !== false; // default true — safe by default
    const daysToKeep = Math.max(7, parseInt(req.body.daysToKeep) || 30);
    const cutoff = sqliteDatetime(new Date(Date.now() - daysToKeep * 24 * 60 * 60 * 1000));

    if (dryRun) {
      const eligible = db.prepare(
        "SELECT COUNT(*) as c, SUM(LENGTH(COALESCE(params,'')) + LENGTH(COALESCE(result,'')) + LENGTH(COALESCE(error,''))) as bytes " +
        "FROM tasks WHERE status IN ('completed','failed','canceled') AND created_at < ?"
      ).get(cutoff) as any;
      const totalRows = (db.prepare("SELECT COUNT(*) as c FROM tasks").get() as any).c;
      return res.json({
        success: true,
        action: "tasks-prune-dry-run",
        daysToKeep,
        cutoff,
        eligibleRows: eligible.c ?? 0,
        eligibleMb: Number(((eligible.bytes ?? 0) / 1024 / 1024).toFixed(1)),
        totalRows,
        note: "Pass dryRun:false to execute the delete.",
      });
    }

    if (activeJobId) {
      const active = jobRegistry.get(activeJobId);
      res.status(409).json({ success: false, error: "job_in_progress", activeJobId, activeJobType: active?.type });
      return;
    }

    const eligible = (db.prepare(
      "SELECT COUNT(*) as c FROM tasks WHERE status IN ('completed','failed','canceled') AND created_at < ?"
    ).get(cutoff) as any).c ?? 0;

    const jobId = randomUUID();
    const job: MaintenanceJob = {
      jobId,
      type: "tasks-prune",
      status: "running",
      rowsDeleted: 0,
      rowsRemaining: eligible,
      startedAt: new Date().toISOString(),
    };
    jobRegistry.set(jobId, job);
    activeJobId = jobId;

    // Fire-and-forget: the job updates its own registry entry as it runs.
    runTasksPruneJob(jobId, cutoff).catch((err) => {
      const j = jobRegistry.get(jobId);
      if (j) {
        j.status = "failed";
        j.error = String(err);
        j.finishedAt = new Date().toISOString();
      }
      if (activeJobId === jobId) activeJobId = null;
    });

    res.status(202).json({ success: true, jobId, action: "tasks-prune", daysToKeep, cutoff, eligibleRows: eligible });
    return;
  } catch (err) {
    res.status(500).json({ success: false, error: String(err) });
    return;
  }
});

/**
 * GET /admin/analytics/ops/event-loop
 * Event-loop stall report — dev-request 2026-09-19-prod-event-loop-stall-mcp-unhealthy.
 * Process-wide (one Node process serves rfb, dental and experiences), so it is
 * not host-locked like the analytics reads: a stall on one host blocks all.
 * Returns the delay percentiles, the most recent stalls (newest first) each
 * with the requests in flight + background jobs running when it happened,
 * the slowest requests/jobs, and what is in flight right now.
 * The ring buffers are in-memory (reset on restart); add ?since_hours=N to also get
 * the persisted rows (14-day retention). Source: src/services/event-loop-monitor.ts.
 * Also `clientIp`: the client-IP choke point's AC2 read-out (mode, breaker,
 * since-boot counters, the open stats window; hashed keys only), null when
 * the middleware is not installed. Source: src/middleware/client-ip.ts.
 */
router.get("/ops/event-loop", (req: Request, res: Response) => {
  // ?since_hours=N (1..336): ALSO return the persisted rows (event_loop_events)
  // for the last N hours, which survive restarts. No param = unchanged output.
  let persisted: Record<string, unknown> | undefined;
  const rawSince = req.query ? req.query.since_hours : undefined;
  if (rawSince !== undefined) {
    const n = Number(Array.isArray(rawSince) ? rawSince[0] : rawSince);
    if (!Number.isFinite(n) || n < 1 || n > MAX_SINCE_HOURS) {
      res.status(400).json({ success: false, error: `since_hours must be a number between 1 and ${MAX_SINCE_HOURS}` });
      return;
    }
    try {
      const events = readPersistedEventLoopEvents(getDb(), n);
      persisted = { sinceHours: n, count: events.length, events, writer: getEventLoopPersistStats() };
    } catch (err) {
      persisted = { sinceHours: n, error: String(err) };
    }
  }
  res.json({
    timestamp: new Date().toISOString(),
    ...getEventLoopReport(),
    ...(persisted ? { persisted } : {}),
    // Off-thread stats worker (traffic strips + /health counts): broken=true
    // means it fell back to the synchronous path (src/services/offthread-stats.ts).
    offThreadStats: getOffThreadStatsState(),
    // dev-request 2026-10-16-klient-ip-fra-fly-client-ip, trinn 1b: what the
    // shadow gate (AC2) is read from, beside the client_ip_stats log line.
    clientIp: getInstalledClientIpSnapshot(),
  });
});

/**
 * GET /admin/analytics/ops/diagnostics
 * Comprehensive system diagnostics for the ops agent.
 * Returns everything needed to make remediation decisions.
 */
router.get("/ops/diagnostics", (_req: Request, res: Response) => {
  try {
    const db = getDb();
    const fs = require("fs");
    const dbPath = process.env.DB_PATH || "./data/lokal.db";

    const mem = process.memoryUsage();

    // Table row counts
    const pvCount = (db.prepare("SELECT COUNT(*) as c FROM analytics_page_views").get() as any).c;
    const qCount = (db.prepare("SELECT COUNT(*) as c FROM analytics_queries").get() as any).c;
    const avCount = (db.prepare("SELECT COUNT(*) as c FROM analytics_agent_views").get() as any).c;
    const agentCount = (db.prepare("SELECT COUNT(*) as c FROM agents WHERE is_active = 1").get() as any).c;

    // Oldest analytics record
    const oldestPv = (db.prepare("SELECT MIN(created_at) as d FROM analytics_page_views").get() as any)?.d;
    const oldestQ = (db.prepare("SELECT MIN(created_at) as d FROM analytics_queries").get() as any)?.d;

    // dev-request 2026-09-02-analytics-historikk-rollup-lesere-foer-retention,
    // Skive 4 Part B: rows + oldest `day` for each of the five permanent
    // rollup tables — additive only, nests under a new `rollup` key so every
    // pre-existing field above stays byte-identical.
    const rollup: Record<string, { rows: number; oldestDay: string | null }> = {};
    for (const t of ["page_view_daily", "sessions_daily", "query_daily", "query_text_daily", "agent_view_daily"] as const) {
      const rows = (db.prepare(`SELECT COUNT(*) as c FROM ${t}`).get() as any).c;
      const oldestDay = (db.prepare(`SELECT MIN(day) as d FROM ${t}`).get() as any)?.d ?? null;
      rollup[t] = { rows, oldestDay };
    }
    // S3 of 2026-10-13-statistikk-riktig-for-investorer: the stored traffic history.
    let trafficHistory: Record<string, unknown> = {};
    try {
      const th = db.prepare(`
        SELECT period, COUNT(*) AS rows, MIN(period_start) AS first, MAX(period_start) AS last
        FROM traffic_history WHERE vertical = 'all' GROUP BY period
      `).all() as Array<{ period: string; rows: number; first: string; last: string }>;
      trafficHistory = { ...Object.fromEntries(th.map((r) => [r.period, { rows: r.rows, first: r.first, last: r.last }])), job: getTrafficHistoryJobState() };
    } catch { /* table missing on an old schema */ }

    // DB file size
    let dbSizeMb = 0;
    try { dbSizeMb = Math.round(fs.statSync(dbPath).size / 1024 / 1024 * 10) / 10; } catch {}

    // Recent error rate (requests in last hour with high latency or errors)
    const oneHourAgo = sqliteDatetime(new Date(Date.now() - 3600000));
    const recentPv = (db.prepare("SELECT COUNT(*) as c FROM analytics_page_views WHERE created_at > ?").get(oneHourAgo) as any).c;

    // Bot ratio last hour
    const sessions = db.prepare(`
      SELECT session_id, COUNT(*) as views
      FROM analytics_page_views
      WHERE created_at > ? AND ${NOT_OWNER}
      GROUP BY session_id
    `).all(oneHourAgo) as any[];

    // Shared classifier (traffic-classifier.ts): everything non-human counts
    // as bot here — this endpoint only reports a coarse bot ratio.
    let botViews = 0;
    let humanViews = 0;
    for (const s of sessions) {
      if (classifySession(s.session_id) === 'human') {
        humanViews += s.views;
      } else {
        botViews += s.views;
      }
    }

    res.json({
      timestamp: new Date().toISOString(),
      uptime: Math.floor(process.uptime()),
      memory: {
        rssMb: Math.round(mem.rss / 1024 / 1024),
        heapUsedMb: Math.round(mem.heapUsed / 1024 / 1024),
        heapTotalMb: Math.round(mem.heapTotal / 1024 / 1024),
        // Same limit as GET /health's memory.pct (was a hardcoded 512 MB).
        pct: Math.round(mem.rss / 1024 / 1024 / MEMORY_LIMIT_MB * 100),
      },
      database: {
        sizeMb: dbSizeMb,
        tables: {
          pageViews: pvCount,
          queries: qCount,
          agentViews: avCount,
          agents: agentCount,
        },
        oldest: {
          pageView: oldestPv,
          query: oldestQ,
        },
        rollup,
        trafficHistory,
      },
      lastHour: {
        totalViews: recentPv,
        botViews,
        humanViews,
        botRatio: recentPv > 0 ? Math.round(botViews / (botViews + humanViews) * 100) : 0,
      },
    });
  } catch (err) {
    res.status(500).json({ error: String(err) });
  }
});

// ─── GET /admin/analytics/producer-outcomes ─────────────────────
// Per-day breakdown of /produsent/<slug> hits by AI-bot class and
// HTTP status. Built specifically to measure whether the
// fuzzy-redirect fix (commit 78c025d) is actually catching dead
// AI traffic — i.e. fewer 404s and a growing 301 count from
// Perplexity/GPTBot/ClaudeBot.
//
// Query params:
//   days=30          — lookback window (default 30, max 90)
//
// Response shape:
//   {
//     window: { from: ISO, to: ISO, days: 30 },
//     totals: { Perplexity: { 200: N, 301: N, 404: N }, ... },
//     byDay:  [{ day: "2026-04-25", bot: "Perplexity", status: 301, hits: 7 }, ...],
//   }
router.get("/producer-outcomes", requireAdminAuth, (req: Request, res: Response) => {
  try {
    // rfb-only content (/produsent/*). Never expose on a locked secondary host.
    if (lockedVerticalForHost(req)) {
      res.json({ window: { from: null, to: null, days: 0 }, totals: {}, byDay: [] });
      return;
    }
    const db = getDb();
    const days = Math.min(90, Math.max(1, parseInt(String(req.query.days || "30"), 10) || 30));

    // Bucket by UA token in session_id. session_id = `${ipHash}:${userAgent}`
    // so substring match works (see SessionManager.getOrCreate).
    const botCase = `
      CASE
        WHEN session_id LIKE '%Perplexity%' THEN 'Perplexity'
        WHEN session_id LIKE '%GPTBot%' OR session_id LIKE '%ChatGPT%' OR session_id LIKE '%OAI-SearchBot%' THEN 'OpenAI'
        WHEN session_id LIKE '%ClaudeBot%' OR session_id LIKE '%Claude-User%' OR session_id LIKE '%Anthropic%' THEN 'Anthropic'
        WHEN session_id LIKE '%Googlebot%' OR session_id LIKE '%Google-Extended%' THEN 'Google'
        WHEN session_id LIKE '%Gemini%' THEN 'Gemini'
        WHEN session_id LIKE '%Bytespider%' OR session_id LIKE '%CCBot%' OR session_id LIKE '%Applebot%' OR session_id LIKE '%YandexBot%' OR session_id LIKE '%bingbot%' THEN 'OtherBot'
        WHEN session_id LIKE '%Mozilla%' OR session_id LIKE '%Chrome%' OR session_id LIKE '%Safari%' THEN 'Human'
        ELSE 'Unknown'
      END
    `;

    const rows = db.prepare(`
      SELECT
        substr(created_at, 1, 10) AS day,
        ${botCase} AS bot,
        COALESCE(status_code, 0) AS status,
        COUNT(*) AS hits
      FROM analytics_page_views
      WHERE path LIKE '/produsent/%'
        AND created_at > datetime('now', '-' || ? || ' days')
        AND (is_owner IS NULL OR is_owner = 0)
      GROUP BY day, bot, status
      ORDER BY day DESC, bot, status
    `).all(days) as Array<{ day: string; bot: string; status: number; hits: number }>;

    // Roll up totals per bot
    const totals: Record<string, Record<string, number>> = {};
    for (const r of rows) {
      const key = String(r.status || "unknown");
      totals[r.bot] = totals[r.bot] || {};
      totals[r.bot][key] = (totals[r.bot][key] || 0) + r.hits;
    }

    const now = new Date();
    const from = new Date(now.getTime() - days * 24 * 3600 * 1000);

    res.json({
      window: { from: from.toISOString(), to: now.toISOString(), days },
      // Crawler and bot hits are complete from this day (raw for 30 days); null = the whole window.
      botHitsFrom: readBotFloor(db),
      totals,
      byDay: rows,
    });
  } catch (err: any) {
    res.status(500).json({ error: "Query failed", detail: err.message });
  }
});



// ─── GET /admin/analytics/umbrella-traffic ──────────────────────
// Per-umbrella (markedsnettverk) traffic breakdown.
// For each umbrella agent (umbrella_type IS NOT NULL), returns page views
// (page-view-definition.ts; owner traffic out) on:
//   - pageViews_via_profile: the umbrella's own /produsent/<slug>
//   - pageViews_via_members: member producers' /produsent/<slug>
//   - human_pageviews_profile / human_pageviews_members: the same, by people
//   - ai_bot_pageviews:      either page set, by AI assistants and AI
//                            crawlers (the shared traffic classifier); kept
//                            for older readers, the dashboard shows the split:
//   - ai_search_pageviews:   … by AI assistants fetching for someone
//   - ai_crawler_pageviews:  … by autonomous AI crawlers
//   - search_referrals:      either page set, by people arriving from a
//                            search engine (Google, Bing, DuckDuckGo referrer)
//   - active_members:        count of agent_affiliations rows where
//                            status='active' for this umbrella
// Raw rows only (the last 60 days at most); dev-request
// 2026-10-13-statistikk-riktig-for-investorer, S4.
//
// Members are joined via agent_affiliations (status='active'). Slug
// matching uses the same rules as src/utils/slug.ts so the path lookup
// stays consistent with /produsent/<slug>.
//
// Query params:
//   since_hours=24 (default, min 1, max 87600 = 10y)
//
// Response shape — see PR-74 spec in repo notes.
/**
 * GET /admin/analytics/partner-report — effect report for a group of producers
 * (dev-request 2026-10-03-partner-effektrapport-per-gaard, slice 1: contact
 * clicks, is_bot = 0, by kind and utm_source). Query: agentIds=<csv> XOR
 * umbrella=<id>; days (default 30, max 365) XOR from+to (YYYY-MM-DD);
 * format=csv. Aggregates only. views_by_class / discoveries_by_channel are
 * slices 2/3 and not yet built (omitted).
 */
router.get("/partner-report", requireAdminAuth, (req: Request, res: Response) => {
  const format = req.query.format === undefined ? "json" : String(req.query.format);
  if (format !== "json" && format !== "csv") {
    res.status(400).json({ error: "Invalid format — must be json or csv" });
    return;
  }
  try {
    const report = computePartnerReport(getDb(), req.query as any);
    if (format === "csv") {
      res.setHeader("Content-Type", "text/csv; charset=utf-8");
      res.setHeader("Content-Disposition", 'attachment; filename="partner-report.csv"');
      res.send(partnerReportToCsv(report));
      return;
    }
    res.json(report);
  } catch (err: any) {
    if (err instanceof PartnerReportInputError) {
      res.status(err.status).json({ error: err.message });
      return;
    }
    res.status(500).json({ error: "Query failed", detail: err.message });
  }
});

router.get("/umbrella-traffic", async (req: Request, res: Response) => {
  // Markedsnettverk (umbrellas) are an rfb-only concept. Never expose on a
  // locked secondary host even though the dashboard hides the panel there.
  if (lockedVerticalForHost(req)) {
    res.json({ success: true, since_hours: 0, umbrellas: [] });
    return;
  }

  // ── Param validation ────────────────────────────────────────
  // Reject malformed values explicitly (vs. silent fallback) so the
  // dashboard can't accidentally show "24h" when the user typed "abc".
  const rawHours = req.query.since_hours;
  if (rawHours !== undefined) {
    const s = String(rawHours);
    if (!/^\d+$/.test(s)) {
      res.status(400).json({ error: "Invalid since_hours — must be a positive integer" });
      return;
    }
  }
  const sinceHours = Math.max(1, Math.min(87600, parseInt(String(rawHours || "24"), 10) || 24));

  // Per umbrella: members via agent_affiliations, then one read of
  // analytics_page_views on the exact /produsent/<slug> paths (the path
  // column is indexed), classified per row. Queries: computeUmbrellaTraffic
  // in admin-stats-compute.ts.
  try {
    const r = await readStats<UmbrellaTrafficBucket[]>(req, { name: "umbrellaTraffic", sinceHours }, () =>
      computeUmbrellaTraffic(getDb(), sinceHours, Date.now())
    );
    if (!r.ok) {
      sendAdminStatsUnavailable(res, r.error);
      return;
    }
    res.json({
      success: true,
      since_hours: sinceHours,
      umbrellas: r.value,
    });
  } catch (err: any) {
    res.status(500).json({ error: "Query failed", detail: err.message });
  }
});


/**
 * POST /admin/analytics/ops/retention-rollup
 * Full retention pass: roll up + prune raw page_views older than windowDays
 * into page_view_daily, prune run-ledger older than runLedgerKeepDays into
 * runs_daily_summary, optionally run VACUUM.
 * Feature-flag: RETENTION_JOB_ENABLED env var must be "true" (or dryRun=true).
 * Body: { windowDays?: number, runLedgerKeepDays?: number, vacuum?: boolean, dryRun?: boolean }
 * dryRun is also accepted as ?dryRun=true — dry-run wins on conflict (either
 * signal true ⇒ dry): a sharp run requires explicit absence of both (mirrors
 * the strict-false convention from POST /admin/experiences-dedup-unmerge, #215).
 * Manual-only: there is no scheduler wired to this endpoint (grep confirms no
 * cron/job calls it) — a periodic trigger is a separate future decision.
 */
router.post("/ops/retention-rollup", (req: Request, res: Response) => {
  // req.body is `undefined` (not `{}`) when a request has no Content-Type
  // header at all — express.json() then skips parsing entirely. The naive
  // `req.body.dryRun` below used to throw on exactly that shape of request
  // (a plain `POST` with no body), which is how the real-pass 500 was first
  // found: dev-request 2026-07-11-retention-rollup-500-rootcause.
  const body = (req.body ?? {}) as { dryRun?: unknown; windowDays?: unknown; runLedgerKeepDays?: unknown; vacuum?: unknown };
  // A repeated ?dryRun=true&dryRun=true parses as an array in Express — treat
  // any element being "true" as a dry-run signal rather than silently falling
  // through to a real run (dry-run must win on every shape of the signal).
  const queryDryRun = Array.isArray(req.query.dryRun) ? req.query.dryRun.includes("true") : req.query.dryRun === "true";
  const dryRun = body.dryRun === true || queryDryRun;
  const enabled = process.env.RETENTION_JOB_ENABLED === "true";

  if (!dryRun && !enabled) {
    res.status(503).json({
      error: "Retention job is disabled. Set RETENTION_JOB_ENABLED=true to enable, or pass dryRun:true to preview.",
    });
    return;
  }

  try {
    const { runRetentionPass } = require("../services/retention-service");
    const windowDays = Math.max(30, Math.min(365, parseInt(body.windowDays as string) || 90));
    const runLedgerKeepDays = Math.max(14, Math.min(90, parseInt(body.runLedgerKeepDays as string) || 30));
    const vacuum = body.vacuum !== false; // default true

    const result = runRetentionPass({ windowDays, runLedgerKeepDays, vacuum, dryRun });

    console.log(`[retention] ${dryRun ? "DRY RUN" : "DONE"}: rolled up ${result.rollup.rowsRolledUp} page views, deleted ${result.rollup.rowsDeleted}, run-ledger pruned ${result.runLedger.runsDeleted}, vacuum freed ${result.vacuum.freedMb}MB`);

    res.json({
      success: true,
      ...result,
      timestamp: new Date().toISOString(),
    });
  } catch (err: any) {
    console.error("[retention] retention-rollup error:", err);
    res.status(500).json({ success: false, error: err.message });
  }
});

export default router;
