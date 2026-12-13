// ─── Admin: GET /admin/cross-platform-overlap (READ-ONLY) ──────────────────
//
// dev-request 2026-12-04-kryssplattform-lik-epost-sperrer-begge-veier (V4-A),
// slice S2, acceptance criterion AK3: after the deploy of S1 (lokal#1790) no
// producer should be cold-mailed by BOTH Rett fra Bonden and Opplevagent inside
// the cooldown window. This read pairs the two send logs so that can be checked:
//
//   * RFB side:        outreach_sent_log (main DB), through
//                      listRfbSendsForOpplevagent with excludeVerticals
//                      ['experiences'] — the SAME rows and identities the
//                      Opplevagent send check (computeGardssalgOutreachSend-
//                      Eligibility) uses. Opplevagent's own sends mirrored
//                      into that table (vertical 'experiences') are left out,
//                      otherwise every Opplevagent send pairs with its mirror.
//   * Opplevagent side: experience_outreach_sent_log (is_test = 0) joined to
//                      experience_providers for website (hjemmeside) and
//                      org_nr.
//
// "Same producer" is decided ONLY by cross-platform-match.ts
// (CrossPlatformIndex.find: email, then domain, website, org_nr). Each send is
// looked up against the other lane's index (most recent matching send per key);
// both directions are run and the pairs de-duplicated, so every send that has a
// counterpart in the other lane shows up in at least one pair.
//
// Query:
//   days   window in days, integer, default 60, clamped to 1..365; non-numeric → 400
//   since  optional ISO date/time; `pairs_second_at_or_after_since` counts the
//          pairs whose second send is at/after it (AK3: deploy time → expect 0)
//
// Never returned: e-mail addresses, e-mail domains, website hosts, org numbers.
// Only send ids, agent / provider ids, match kind and timestamps.
//
// STRICTLY READ-ONLY: SELECTs only; the experiences DB is used only if the
// server already opened it (getOpenExperiencesDb) — 503 otherwise.
//
// Auth: X-Admin-Key against ADMIN_KEY (fallback ANALYTICS_ADMIN_KEY), same as
// admin-owner-gate-impact.ts; `adminLimiter` at the mount in src/index.ts.

import { Router, Request, Response } from "express";
import { getDb } from "../database/init";
import {
  CrossPlatformIndex,
  buildCrossPlatformIdentity,
  type CrossPlatformIdentity,
  type CrossPlatformMatch,
} from "../services/cross-platform-match";
import { getOpenExperiencesDb, listRfbSendsForOpplevagent } from "../services/outreach-suppression-signals";

const router = Router();

export const DEFAULT_DAYS = 60;
export const MIN_DAYS = 1;
export const MAX_DAYS = 365;
export const MAX_PAIRS_RETURNED = 1000;
export const EXCLUDED_RFB_VERTICALS: ReadonlyArray<string> = ["experiences"];

const MATCH_ORDER: ReadonlyArray<CrossPlatformMatch> = ["email", "domain", "website", "org_nr"];

// ── Injectable DB seam (tests only) ─────────────────────────────────────────
let dbsOverrideForTesting: { rfbDb: any; expDb: any | null } | null = null;

/** Test-only. Pass null to clear. Never called by production code. */
export function __setCrossPlatformOverlapDbsForTesting(dbs: { rfbDb: any; expDb: any | null } | null): void {
  dbsOverrideForTesting = dbs;
}

function resolveDbs(): { rfbDb: any; expDb: any | null } {
  if (dbsOverrideForTesting) return dbsOverrideForTesting;
  return { rfbDb: getDb(), expDb: getOpenExperiencesDb() };
}

function requireAdmin(req: Request, res: Response): boolean {
  const expected = process.env.ADMIN_KEY || process.env.ANALYTICS_ADMIN_KEY || "";
  if (!expected) {
    res.status(503).json({ error: "Admin not configured" });
    return false;
  }
  const provided = (req.headers["x-admin-key"] as string) || "";
  if (provided !== expected) {
    res.status(403).json({ error: "Krever X-Admin-Key header" });
    return false;
  }
  return true;
}

/**
 * Send timestamps come in two shapes: ISO ("2026-12-01T08:00:00.000Z") and
 * SQLite datetime('now') ("2026-12-01 08:00:00", UTC without a zone). Both
 * are read as UTC; null when unparseable.
 */
export function sentAtMs(value: unknown): number | null {
  if (typeof value !== "string" || !value.trim()) return null;
  let v = value.trim();
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(v)) v = v.replace(" ", "T") + "Z";
  const ms = Date.parse(v);
  return Number.isNaN(ms) ? null : ms;
}

export type SecondLane = "rfb" | "opplevagent" | "same_time";

export interface CrossPlatformOverlapPair {
  match: CrossPlatformMatch;
  rfb_send_id: number;
  rfb_agent_id: string | null;
  rfb_vertical: string;
  rfb_sent_at: string;
  opplevagent_send_id: number;
  opplevagent_provider_id: string;
  opplevagent_sent_at: string;
  second_lane: SecondLane;
  second_send_at: string;
  gap_days: number;
}

export interface CrossPlatformOverlap {
  generated_at: string;
  days: number;
  window_start: string;
  since: string | null;
  excluded_rfb_verticals: ReadonlyArray<string>;
  rfb_sends_scanned: number;
  opplevagent_sends_scanned: number;
  pairs_total: number;
  pairs_by_match: Record<CrossPlatformMatch, number>;
  pairs_by_second_lane: Record<SecondLane, number>;
  pairs_second_at_or_after_since: number | null;
  pairs_returned: number;
  pairs_truncated: boolean;
  pairs: CrossPlatformOverlapPair[];
}

interface SendRef {
  id: number;
  ms: number;
  last_sent_at: string;
}

export function computeCrossPlatformOverlap(
  rfbDb: any,
  expDb: any,
  opts: { days: number; sinceMs?: number | null; nowMs?: number },
): CrossPlatformOverlap {
  const nowMs = opts.nowMs ?? Date.now();
  const windowStartMs = nowMs - opts.days * 86400 * 1000;
  const windowStartIso = new Date(windowStartMs).toISOString();
  // SQL pre-filter one day early (string compare across the two timestamp
  // shapes is off near the boundary); the exact cut is done on parsed times.
  const sqlCutoff = new Date(windowStartMs - 86400 * 1000).toISOString().slice(0, 10);

  // ── RFB lane ──
  const rfbSends: Array<{ id: number; agent_id: string | null; vertical_id: string; sent_at: string; ms: number; identity: CrossPlatformIdentity; keys?: ReadonlyArray<CrossPlatformMatch> }> = [];
  for (const r of listRfbSendsForOpplevagent(rfbDb, sqlCutoff, { excludeVerticals: EXCLUDED_RFB_VERTICALS })) {
    const ms = sentAtMs(r.sent_at);
    if (ms === null || ms < windowStartMs) continue;
    rfbSends.push({ ...r, ms });
  }
  const rfbIndex = new CrossPlatformIndex<SendRef>();
  const rfbById = new Map<number, (typeof rfbSends)[number]>();
  for (const r of rfbSends) {
    rfbById.set(r.id, r);
    rfbIndex.add(r.identity, { id: r.id, ms: r.ms, last_sent_at: isoOf(r.ms) }, r.keys);
  }

  // ── Opplevagent lane ──
  const oppRows = expDb
    .prepare(
      `SELECT l.id AS id, l.provider_id AS provider_id, LOWER(l.recipient_email) AS email,
              l.sent_at AS sent_at, p.hjemmeside AS hjemmeside, p.org_nr AS org_nr
         FROM experience_outreach_sent_log l
         LEFT JOIN experience_providers p ON p.id = l.provider_id
        WHERE l.is_test = 0
          AND l.recipient_email IS NOT NULL AND l.recipient_email != ''
          AND l.sent_at >= ?`,
    )
    .all(sqlCutoff) as Array<{
    id: number;
    provider_id: string;
    email: string;
    sent_at: string;
    hjemmeside: string | null;
    org_nr: string | null;
  }>;
  const oppSends: Array<{ id: number; provider_id: string; ms: number; identity: CrossPlatformIdentity }> = [];
  for (const r of oppRows) {
    const ms = sentAtMs(r.sent_at);
    if (ms === null || ms < windowStartMs) continue;
    oppSends.push({
      id: r.id,
      provider_id: r.provider_id,
      ms,
      identity: buildCrossPlatformIdentity({ email: r.email, website: r.hjemmeside, orgNr: r.org_nr }),
    });
  }
  const oppIndex = new CrossPlatformIndex<SendRef>();
  const oppById = new Map<number, (typeof oppSends)[number]>();
  for (const o of oppSends) {
    oppById.set(o.id, o);
    oppIndex.add(o.identity, { id: o.id, ms: o.ms, last_sent_at: isoOf(o.ms) });
  }

  // ── Pair both ways, de-duplicate on (rfb id, opplevagent id) ──
  const found = new Map<string, { rfbId: number; oppId: number; match: CrossPlatformMatch }>();
  const note = (rfbId: number, oppId: number, match: CrossPlatformMatch) => {
    const key = `${rfbId}:${oppId}`;
    const prev = found.get(key);
    if (!prev || MATCH_ORDER.indexOf(match) < MATCH_ORDER.indexOf(prev.match)) found.set(key, { rfbId, oppId, match });
  };
  for (const o of oppSends) {
    const hit = rfbIndex.find(o.identity);
    if (hit) note(hit.hit.id, o.id, hit.match);
  }
  for (const r of rfbSends) {
    // An RFB row only feeds the keys it is indexed under; look it up the same way.
    const identity = r.keys ? restrictIdentity(r.identity, r.keys) : r.identity;
    const hit = oppIndex.find(identity);
    if (hit) note(r.id, hit.hit.id, hit.match);
  }

  const pairs: CrossPlatformOverlapPair[] = [];
  for (const p of found.values()) {
    const r = rfbById.get(p.rfbId)!;
    const o = oppById.get(p.oppId)!;
    const secondMs = Math.max(r.ms, o.ms);
    pairs.push({
      match: p.match,
      rfb_send_id: r.id,
      rfb_agent_id: r.agent_id,
      rfb_vertical: r.vertical_id,
      rfb_sent_at: isoOf(r.ms),
      opplevagent_send_id: o.id,
      opplevagent_provider_id: o.provider_id,
      opplevagent_sent_at: isoOf(o.ms),
      second_lane: r.ms > o.ms ? "rfb" : o.ms > r.ms ? "opplevagent" : "same_time",
      second_send_at: isoOf(secondMs),
      gap_days: Math.round((Math.abs(r.ms - o.ms) / 86400000) * 100) / 100,
    });
  }
  pairs.sort(
    (a, b) =>
      b.second_send_at.localeCompare(a.second_send_at) ||
      a.rfb_send_id - b.rfb_send_id ||
      a.opplevagent_send_id - b.opplevagent_send_id,
  );

  const byMatch: Record<CrossPlatformMatch, number> = { email: 0, domain: 0, website: 0, org_nr: 0 };
  const byLane: Record<SecondLane, number> = { rfb: 0, opplevagent: 0, same_time: 0 };
  let sinceCount: number | null = opts.sinceMs == null ? null : 0;
  for (const p of pairs) {
    byMatch[p.match]++;
    byLane[p.second_lane]++;
    if (sinceCount !== null && Date.parse(p.second_send_at) >= (opts.sinceMs as number)) sinceCount++;
  }

  const returned = pairs.slice(0, MAX_PAIRS_RETURNED);
  return {
    generated_at: new Date(nowMs).toISOString(),
    days: opts.days,
    window_start: windowStartIso,
    since: opts.sinceMs == null ? null : new Date(opts.sinceMs).toISOString(),
    excluded_rfb_verticals: EXCLUDED_RFB_VERTICALS,
    rfb_sends_scanned: rfbSends.length,
    opplevagent_sends_scanned: oppSends.length,
    pairs_total: pairs.length,
    pairs_by_match: byMatch,
    pairs_by_second_lane: byLane,
    pairs_second_at_or_after_since: sinceCount,
    pairs_returned: returned.length,
    pairs_truncated: returned.length < pairs.length,
    pairs: returned,
  };
}

function isoOf(ms: number): string {
  return new Date(ms).toISOString();
}

function restrictIdentity(identity: CrossPlatformIdentity, keys: ReadonlyArray<CrossPlatformMatch>): CrossPlatformIdentity {
  return {
    email: keys.includes("email") ? identity.email : null,
    emailDomain: keys.includes("domain") ? identity.emailDomain : null,
    website: keys.includes("website") ? identity.website : null,
    orgNr: keys.includes("org_nr") ? identity.orgNr : null,
  };
}

/** Parses ?days= : undefined → default, digits only (else null = 400), clamped. */
export function parseDays(raw: unknown): number | null {
  if (raw === undefined || raw === "") return DEFAULT_DAYS;
  if (typeof raw !== "string" || !/^\d{1,6}$/.test(raw.trim())) return null;
  const n = parseInt(raw.trim(), 10);
  return Math.min(MAX_DAYS, Math.max(MIN_DAYS, n));
}

/** Parses ?since= : undefined → null (no filter); an ISO date / date-time, else NaN (= 400). */
export function parseSince(raw: unknown): number | null {
  if (raw === undefined || raw === "") return null;
  if (typeof raw !== "string" || !/^\d{4}-\d{2}-\d{2}([T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?)?$/.test(raw.trim())) {
    return NaN;
  }
  const v = raw.trim();
  // A bare date or a zone-less date-time is UTC.
  const withZone = /^\d{4}-\d{2}-\d{2}$/.test(v) ? v + "T00:00:00Z" : /(Z|[+-]\d{2}:?\d{2})$/.test(v) ? v.replace(" ", "T") : v.replace(" ", "T") + "Z";
  const ms = Date.parse(withZone);
  return Number.isNaN(ms) ? NaN : ms;
}

router.get("/", (req: Request, res: Response) => {
  if (!requireAdmin(req, res)) return;
  const days = parseDays(req.query.days);
  if (days === null) {
    res.status(400).json({ error: "invalid_days", detail: `days must be an integer ${MIN_DAYS}-${MAX_DAYS}` });
    return;
  }
  const sinceMs = parseSince(req.query.since);
  if (sinceMs !== null && Number.isNaN(sinceMs)) {
    res.status(400).json({ error: "invalid_since", detail: "since must be an ISO date or date-time" });
    return;
  }
  try {
    const { rfbDb, expDb } = resolveDbs();
    if (!expDb) {
      res.status(503).json({ error: "experiences_db_unavailable" });
      return;
    }
    res.json(computeCrossPlatformOverlap(rfbDb, expDb, { days, sinceMs }));
  } catch (err) {
    console.error("[admin/cross-platform-overlap] failed:", err);
    res.status(500).json({ error: "cross_platform_overlap_failed" });
  }
});

export default router;
