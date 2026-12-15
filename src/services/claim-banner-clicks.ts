// ─── claim-banner-clicks.ts — clicks on the profile banner's button ─────────
// A2A dev-request 2026-12-15-produsentloftet-p1-loftet-og-tekstene (P1-3, AK6).
//
// The banner on a profile nobody has taken over («Ta over profilen») carries
// `ref=profilbanner`. This module counts the clicks, one number per day,
// site and profile, so started ownership claims from the banner can be read
// per week:
//
//   - Rett fra Bonden: the click is counted when /selger opens with
//     `?agent=<id>&ref=profilbanner`; the claim started there is stored with
//     `source = 'profilbanner'` (agent_claims.source, as for every `ref`).
//   - Opplevagent (gårdssalg): the click is counted when the claim page
//     /kategori/gardssalg/eier/<slug> opens with `?ref=profilbanner`.
//
// What is stored: day, site, profile id and a count. No IP address, no
// session, no User-Agent. Clients that are not ordinary browsers (crawlers,
// AI fetchers, scanners) are not counted. Nothing is written while
// PRODUSENTLOFTET_ENABLED is off.
//
// The table is created by database/init.ts (ensureClaimBannerClicksSchema);
// this module never imports init.ts, so the caller passes the database.

import type Database from "better-sqlite3";
import type { NextFunction, Request, Response } from "express";
import { CLAIM_BANNER_REF, isProdusentloftetEnabled } from "./produsentloftet";
import { clientClassForUA } from "./traffic-classifier";

export type ClaimBannerSite = "rfb" | "experiences";

/** Idempotent. Called from database/init.ts; also safe to call again from a test. */
export function ensureClaimBannerClicksSchema(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS claim_banner_clicks (
      day TEXT NOT NULL,
      site TEXT NOT NULL,
      profile_id TEXT NOT NULL,
      clicks INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (day, site, profile_id)
    )
  `);
}

/** True for a request that is a banner click to count: flag on, `ref=profilbanner`, an ordinary browser. */
export function isClaimBannerClick(ref: unknown, userAgent: string | undefined, env: NodeJS.ProcessEnv = process.env): boolean {
  if (!isProdusentloftetEnabled(env)) return false;
  if (ref !== CLAIM_BANNER_REF) return false;
  return clientClassForUA(userAgent || "") === "human";
}

/** Adds one click for the profile today (UTC). */
export function recordClaimBannerClick(db: Database.Database, site: ClaimBannerSite, profileId: string, nowMs: number = Date.now()): void {
  const id = String(profileId || "");
  if (!id || id.length > 80) return;
  const day = new Date(nowMs).toISOString().slice(0, 10);
  db.prepare(
    `INSERT INTO claim_banner_clicks (day, site, profile_id, clicks) VALUES (?, ?, ?, 1)
       ON CONFLICT(day, site, profile_id) DO UPDATE SET clicks = clicks + 1`,
  ).run(day, site, id);
}

/**
 * GET /selger on Rett fra Bonden: counts the click when the page was opened
 * from the banner, for a profile that exists. Always calls next(), and a
 * failure to count never reaches the visitor: the page is served as before.
 */
export function claimBannerClickMiddleware(getDb: () => Database.Database, env: NodeJS.ProcessEnv = process.env) {
  return (req: Request, _res: Response, next: NextFunction): void => {
    try {
      if (isClaimBannerClick(req.query.ref, req.headers["user-agent"], env)) {
        const agentId = typeof req.query.agent === "string" ? req.query.agent : "";
        if (agentId && agentId.length <= 80) {
          const db = getDb();
          if (db.prepare("SELECT 1 FROM agents WHERE id = ?").get(agentId)) recordClaimBannerClick(db, "rfb", agentId);
        }
      }
    } catch { /* counting must never break the page */ }
    next();
  };
}

/** Monday (UTC) of the week a 'YYYY-MM-DD…' value falls in, as 'YYYY-MM-DD'; "" when it is not a date. */
export function weekStartOf(value: string): string {
  const ms = Date.parse(`${String(value).slice(0, 10)}T00:00:00Z`);
  if (Number.isNaN(ms)) return "";
  const d = new Date(ms);
  const back = (d.getUTCDay() + 6) % 7; // Monday = 0
  return new Date(ms - back * 86_400_000).toISOString().slice(0, 10);
}

export interface ClaimBannerWeek {
  /** Monday of the week (UTC). */
  week_start: string;
  /** Banner clicks on Rett fra Bonden profiles. */
  clicks_rfb: number;
  /** Banner clicks on Opplevagent gårdssalg profiles. */
  clicks_opplevagent: number;
  /** Rett fra Bonden profiles with a claim started from the banner that week (agent_claims.source). */
  claims_started: number;
  /** Rett fra Bonden profiles whose claim from the banner was verified that week. */
  claims_verified: number;
}

/**
 * The banner week by week, newest first, for the last `weeks` weeks (the
 * current week included). Read-only. Used by GET /admin/claim-funnel.
 */
export function claimBannerWeeklyReport(db: Database.Database, weeks = 8, nowMs: number = Date.now()): ClaimBannerWeek[] {
  const n = Math.max(1, Math.min(52, Math.floor(weeks) || 8));
  const thisWeek = weekStartOf(new Date(nowMs).toISOString());
  const firstMs = Date.parse(`${thisWeek}T00:00:00Z`) - (n - 1) * 7 * 86_400_000;
  const first = new Date(firstMs).toISOString().slice(0, 10);
  const byWeek = new Map<string, ClaimBannerWeek>();
  for (let i = 0; i < n; i++) {
    const w = new Date(firstMs + i * 7 * 86_400_000).toISOString().slice(0, 10);
    byWeek.set(w, { week_start: w, clicks_rfb: 0, clicks_opplevagent: 0, claims_started: 0, claims_verified: 0 });
  }
  const clicks = db.prepare(
    "SELECT day, site, SUM(clicks) AS n FROM claim_banner_clicks WHERE day >= ? GROUP BY day, site",
  ).all(first) as Array<{ day: string; site: string; n: number }>;
  for (const row of clicks) {
    const w = byWeek.get(weekStartOf(row.day));
    if (!w) continue;
    if (row.site === "rfb") w.clicks_rfb += row.n;
    else if (row.site === "experiences") w.clicks_opplevagent += row.n;
  }
  const claims = db.prepare(
    `SELECT agent_id, status, created_at, verified_at FROM agent_claims
       WHERE source = ? AND (created_at >= ? OR verified_at >= ?)`,
  ).all(CLAIM_BANNER_REF, first, first) as Array<{ agent_id: string; status: string; created_at: string | null; verified_at: string | null }>;
  const started = new Set<string>();
  const verified = new Set<string>();
  for (const c of claims) {
    const ws = c.created_at ? weekStartOf(c.created_at) : "";
    if (ws && byWeek.has(ws) && !started.has(`${ws}|${c.agent_id}`)) {
      started.add(`${ws}|${c.agent_id}`);
      byWeek.get(ws)!.claims_started += 1;
    }
    const wv = c.status === "verified" && c.verified_at ? weekStartOf(c.verified_at) : "";
    if (wv && byWeek.has(wv) && !verified.has(`${wv}|${c.agent_id}`)) {
      verified.add(`${wv}|${c.agent_id}`);
      byWeek.get(wv)!.claims_verified += 1;
    }
  }
  return Array.from(byWeek.values()).sort((a, b) => b.week_start.localeCompare(a.week_start));
}
