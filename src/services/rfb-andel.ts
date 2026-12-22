/**
 * Who gets Rett fra Bonden's two new pages while they are open to a share of
 * the visitors (A2A dev-request 2026-12-22-rfb-nye-forsider-kjopere-og-
 * produsenter, S5 part 2), and how the two groups are compared (AK14).
 *
 * No cookie, and nothing new is stored. A visitor's group is worked out from
 * the salted hash of the IP address that the visit is stored with anyway
 * (analytics-service.ts, hashIP), so
 *  - the same address gets the same page every time, on both pages, and one
 *    that is in at 10 % is still in at 50 %. A visitor whose address changes
 *    (another network, or a new temporary IPv6 address) may get the other
 *    page; everybody behind one address gets the same;
 *  - the statistics can tell the groups apart afterwards, from rows that are
 *    already there and are deleted after 60 days as before.
 *
 * What is not a person's browser gets today's page until the page is open to
 * everybody: the search engines and AI assistants that traffic-classifier.ts
 * knows, and our own scripts.
 */
import crypto from "node:crypto";
import type Database from "better-sqlite3";
import type { Request } from "express";
import { hashIP, isOwnerScriptUA } from "./analytics-service";
import { isInternalTraffic } from "./internal-traffic";
import { pageViewSql } from "./page-view-definition";
import { isNyeForsiderPreview, newPageShare, type NewPageFlag, type Share } from "./rfb-nye-forsider-flags";
import { clientClassForUA } from "./traffic-classifier";

/** 0–99, always the same for the same stored hash. Not the hash itself: its digits are spread by a hash of their own. */
export function groupNumber(ipHash: string): number {
  return crypto.createHash("sha256").update(`rfb-nye-forsider:${ipHash}`).digest().readUInt32BE(0) % 100;
}

/** Whether this visitor gets the new page. */
export function getsNewPage(req: Request, flag: NewPageFlag, env: NodeJS.ProcessEnv = process.env): boolean {
  if (isNyeForsiderPreview()) return true;
  const share = newPageShare(flag, env);
  if (share === 0 || share === 100) return share === 100;
  const ua = req.get("user-agent") || "";
  return clientClassForUA(ua) === "human" && !isOwnerScriptUA(ua) && !isInternalTraffic({ userAgent: ua }) && groupNumber(hashIP(req.ip || "unknown")) < share;
}

/** Two versions at one address: a cache shared by several people must keep neither. */
export function isPartlyOpen(flag: NewPageFlag, env: NodeJS.ProcessEnv = process.env): boolean {
  const share = newPageShare(flag, env);
  return share > 0 && share < 100;
}

export interface GroupNumbers {
  /** People on the front page, counted once a day each. */
  visitors: number;
  /** Of them, those who searched the same day, on the map or on /sok. */
  searched: number;
  /** Their searches; the same words from the same person on the same day count once. */
  searches: number;
}

/**
 * Searches started per visitor to the front page, for those who got the new
 * page and those who did not, over whole days (UTC) from `from` up to but not
 * including `to`. `share` is what the switch stood at in those days. The same
 * two groups can be read for days when nobody had the new page, to see how
 * alike they are to begin with.
 *
 * The English front page is stored as «/» too. Its visitors are in both groups
 * though none of them had the new page, which makes a difference look smaller
 * than it is, never larger.
 */
export function compareGroups(db: Database.Database, share: Share, from: string, to: string): { ny: GroupNumbers; dagens: GroupNumbers } {
  const people = `vertical_id = 'rfb' AND client_class = 'human' AND (is_owner IS NULL OR is_owner = 0) AND created_at >= ? AND created_at < ?`;
  const visits = db.prepare(`SELECT DISTINCT substr(created_at, 1, 10) AS day, substr(session_id, 1, instr(session_id, ':') - 1) AS ip
    FROM analytics_page_views WHERE path = '/' AND ${pageViewSql()} AND ${people}`).all(from, to) as Array<{ day: string; ip: string }>;
  const searches = db.prepare(`SELECT DISTINCT substr(created_at, 1, 10) AS day, client_ip_hash AS ip, query
    FROM analytics_queries WHERE protocol IN ('web', 'kart') AND ${people}`).all(from, to) as Array<{ day: string; ip: string | null; query: string | null }>;
  const found = new Map<string, Set<string>>();
  for (const { day, ip, query } of searches) {
    const who = `${day} ${ip}`;
    if (!found.has(who)) found.set(who, new Set());
    found.get(who)!.add((query ?? "").trim().toLowerCase());
  }
  const none = (): GroupNumbers => ({ visitors: 0, searched: 0, searches: 0 });
  const groups = { ny: none(), dagens: none() };
  for (const { day, ip } of visits) {
    if (!ip) continue;
    const group = groupNumber(ip) < share ? groups.ny : groups.dagens;
    const n = found.get(`${day} ${ip}`)?.size ?? 0;
    group.visitors++;
    if (n) { group.searched++; group.searches += n; }
  }
  return groups;
}
