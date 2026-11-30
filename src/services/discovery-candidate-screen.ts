// ─── Discovery pre-screen of stored candidate lists (dev-request 2026-11-29-discovery-oftere-og-kravgjennomgang, slice 2a) ──
//
// The discovery routine (lokal-agent-discovery, outside this repo) used to
// re-run duplicate checks on candidate lists the server already holds. This
// module moves that pre-screen to the server, DB only (no external HTTP):
//
//   - Bondens Marked pages without a profile: bm_unmatched_candidates
//     (services/bm-unmatched-candidates.ts), unmatched = matched_agent_id IS NULL.
//   - Hanen members without a profile: hanen_unmatched_members
//     (services/hanen-scraper.ts), unmatched = imported_agent_id IS NULL.
//
// Each unmatched candidate gets one row in discovery_candidate_screen, keyed
// by (source, candidate_key) — BM slug / Hanen row id:
//
//   dublett       the candidate hits an ACTIVE RFB profile on
//                   - website domain or e-mail: findRfbDomainEmailSiblings
//                     (rfb-domain-siblings.ts — the same read-only check POST
//                     /admin/agents/register refuses on, lokal#1641), or
//                   - name + place: the name-variant rule of
//                     findKnownBmProducerVariant (equal compact name, or pruned
//                     Dice ≥ BM_KNOWN_VARIANT_NAME_THRESHOLD) AND the same place.
//                 screen_match_agent_id / screen_match_kind say which profile.
//   uten_nettside no duplicate and no website at all.
//   klar          otherwise.
//
// Nothing is registered, merged or sent here. The nightly enrichment job
// (rfb-enrichment-nightly.ts) stamps up to a cap per night, never-screened
// first, then the oldest screened_at. GET /admin/discovery/ready-candidates
// lists the `klar` ones, re-checking each live so a candidate that has since
// been matched or registered never appears.

import { getDb } from "../database/init";
import { normaliseName, normaliseNamePruned } from "./brreg-client";
import { diceCoefficient } from "./debio-cross-check";
import { BM_KNOWN_VARIANT_NAME_THRESHOLD, bmCompactName } from "./bm-unmatched-candidates";
import { activeRfbProfileWhereSql, findRfbDomainEmailSiblings } from "./rfb-domain-siblings";
import { yieldToEventLoop } from "./boot-job-gate";

type Db = ReturnType<typeof getDb>;

export type DiscoveryCandidateSource = "bondens_marked" | "hanen";
export type DiscoveryScreenStatus = "klar" | "dublett" | "uten_nettside";
export type DiscoveryScreenMatchKind = "website_domain" | "email" | "name_place";

/** Default nightly cap (candidates screened per run). */
export const DISCOVERY_PRESCREEN_NIGHTLY_CAP = 500;
/** GET /admin/discovery/ready-candidates: default and hard cap for `limit`. */
export const DISCOVERY_READY_DEFAULT_LIMIT = 50;
export const DISCOVERY_READY_MAX_LIMIT = 500;
/**
 * GET /admin/discovery/ready-candidates re-screens at most `limit` + this many
 * stored rows per call, so a long run of stale rows cannot make one request
 * walk the whole klar list. Stale rows are re-stamped by the nightly run.
 */
export const DISCOVERY_READY_STALE_MARGIN = 200;
/**
 * Rows screened between two event-loop yields (nightly run and the list).
 * Each row costs a few ms (mostly the domain LIKE lookup), so a batch stays
 * well below the event-loop stall threshold.
 */
export const DISCOVERY_SCREEN_YIELD_EVERY = 25;

/** Idempotent. Also created at boot in database/init.ts. */
export function ensureDiscoveryCandidateScreenTable(db: Db): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS discovery_candidate_screen (
      source TEXT NOT NULL,
      candidate_key TEXT NOT NULL,
      screen_status TEXT NOT NULL,
      screen_match_agent_id TEXT,
      screen_match_kind TEXT,
      screened_at TEXT NOT NULL,
      PRIMARY KEY (source, candidate_key)
    );
  `);
}

export interface DiscoveryCandidate {
  source: DiscoveryCandidateSource;
  candidate_key: string;
  name: string;
  place: string | null;
  website: string | null;
  email?: string | null;
  source_url: string;
  /** ISO-like, comparable as a string (Hanen's `YYYY-MM-DD HH:MM:SS` is turned into `YYYY-MM-DDTHH:MM:SSZ`). */
  first_seen: string;
}

export interface DiscoveryScreenResult {
  status: DiscoveryScreenStatus;
  matchAgentId: string | null;
  matchKind: DiscoveryScreenMatchKind | null;
}

/** Folded place for comparison: first comma segment, normaliseName. */
export function discoveryPlaceKey(place: string | null | undefined): string {
  if (typeof place !== "string") return "";
  return normaliseName(place.split(",")[0] ?? "");
}

/** Same place: equal folded key, or one is the other followed by more words («Bø» vs «Bø i Telemark»). */
export function discoverySamePlace(a: string | null | undefined, b: string | null | undefined): boolean {
  return samePlaceKey(discoveryPlaceKey(a), discoveryPlaceKey(b));
}

interface ProfileNameEntry {
  id: string;
  compact: string;
  pruned: string;
  city: string | null;
  /** discoveryPlaceKey(city), precomputed once per run. */
  placeKey: string;
}

/**
 * Active profiles grouped by the FIRST token of their place key. Two places
 * can only be the same (discoverySamePlace: equal key, or one key is the other
 * followed by more words) when their first tokens are equal, so a candidate
 * only needs to be compared with its own group — the full rule is then applied
 * inside the group. Keeps the per-candidate cost proportional to the profiles
 * in that place, not to all active profiles (reviewer B1, lokal#1694).
 */
export interface ProfileNameIndex {
  byPlaceToken: Map<string, ProfileNameEntry[]>;
  size: number;
}

function placeFirstToken(placeKey: string): string {
  const sp = placeKey.indexOf(" ");
  return sp < 0 ? placeKey : placeKey.slice(0, sp);
}

/** Same rule as discoverySamePlace, on already-folded keys. */
function samePlaceKey(x: string, y: string): boolean {
  if (!x || !y) return false;
  return x === y || x.startsWith(`${y} `) || y.startsWith(`${x} `);
}

/** READ-ONLY. Active RFB profiles with a name and a place, loaded once per screen run. */
export function loadActiveProfileNameIndex(db: Db): ProfileNameIndex {
  const rows = db
    .prepare(
      `SELECT a.id AS id, a.name AS name, a.city AS city FROM agents a
        WHERE ${activeRfbProfileWhereSql("a")} AND a.name IS NOT NULL
        ORDER BY a.id`,
    )
    .all() as Array<{ id: string; name: string; city: string | null }>;
  const byPlaceToken = new Map<string, ProfileNameEntry[]>();
  let size = 0;
  for (const r of rows) {
    const placeKey = discoveryPlaceKey(r.city);
    // A profile without a place can never satisfy discoverySamePlace.
    if (!placeKey) continue;
    const compact = bmCompactName(r.name);
    if (!compact) continue;
    const entry: ProfileNameEntry = { id: r.id, compact, pruned: normaliseNamePruned(r.name), city: r.city, placeKey };
    const tok = placeFirstToken(placeKey);
    const group = byPlaceToken.get(tok);
    if (group) group.push(entry);
    else byPlaceToken.set(tok, [entry]);
    size++;
  }
  return { byPlaceToken, size };
}

/**
 * The active profile with the same name (findKnownBmProducerVariant's rule:
 * equal compact name, or pruned Dice ≥ threshold) AND the same place. Best
 * name score wins, lowest id on a tie (groups keep the id order of the load).
 * Null without a place. Place is checked before the name score, and only
 * profiles in the candidate's place group are scored.
 */
export function findNamePlaceMatch(index: ProfileNameIndex, name: string, place: string | null): string | null {
  const compact = bmCompactName(name);
  const placeKey = discoveryPlaceKey(place);
  if (!compact || !placeKey) return null;
  const group = index.byPlaceToken.get(placeFirstToken(placeKey));
  if (!group) return null;
  let pruned: string | null = null;
  let best: { id: string; score: number } | null = null;
  for (const p of group) {
    if (!samePlaceKey(placeKey, p.placeKey)) continue;
    let score: number;
    if (p.compact === compact) score = 1;
    else {
      if (pruned === null) pruned = normaliseNamePruned(name);
      score = diceCoefficient(pruned, p.pruned);
    }
    if (score < BM_KNOWN_VARIANT_NAME_THRESHOLD) continue;
    if (!best || score > best.score) best = { id: p.id, score };
  }
  return best?.id ?? null;
}

/** READ-ONLY. The screen result for one candidate. */
export function screenDiscoveryCandidate(
  db: Db,
  c: Pick<DiscoveryCandidate, "name" | "place" | "website" | "email">,
  index: ProfileNameIndex = loadActiveProfileNameIndex(db),
): DiscoveryScreenResult {
  const website = typeof c.website === "string" && c.website.trim() ? c.website.trim() : null;
  const hits = findRfbDomainEmailSiblings(db, { url: website ?? undefined, email: c.email ?? undefined });
  if (hits.website_domain[0]) return { status: "dublett", matchAgentId: hits.website_domain[0], matchKind: "website_domain" };
  if (hits.email[0]) return { status: "dublett", matchAgentId: hits.email[0], matchKind: "email" };
  const np = findNamePlaceMatch(index, c.name, c.place);
  if (np) return { status: "dublett", matchAgentId: np, matchKind: "name_place" };
  if (!website) return { status: "uten_nettside", matchAgentId: null, matchKind: null };
  return { status: "klar", matchAgentId: null, matchKind: null };
}

// ── candidate rows (both sources, unmatched only) ───────────────────────────

const HANEN_FIRST_SEEN_SQL = `CASE WHEN h.first_seen_at LIKE '%T%' THEN h.first_seen_at
  ELSE REPLACE(COALESCE(h.first_seen_at, ''), ' ', 'T') || 'Z' END`;

/**
 * SELECT of every unmatched candidate of both sources, as DiscoveryCandidate columns.
 * Neither source table has an e-mail column, so `email` is never set here and
 * the e-mail track of screenDiscoveryCandidate (findRfbDomainEmailSiblings'
 * email hit) does not fire for stored candidates — only domain and name+place do.
 */
const UNMATCHED_CANDIDATES_SQL = `
  SELECT 'bondens_marked' AS source, b.slug AS candidate_key, b.name AS name, b.city AS place,
         b.website AS website, b.source_url AS source_url, b.first_seen AS first_seen
    FROM bm_unmatched_candidates b
   WHERE b.matched_agent_id IS NULL
  UNION ALL
  SELECT 'hanen' AS source, CAST(h.id AS TEXT) AS candidate_key, h.parsed_name AS name, h.parsed_location AS place,
         h.parsed_website AS website, h.source_url AS source_url, ${HANEN_FIRST_SEEN_SQL} AS first_seen
    FROM hanen_unmatched_members h
   WHERE h.imported_agent_id IS NULL`;

export interface DiscoveryPrescreenResult {
  selected: number;
  screened: number;
  klar: number;
  dublett: number;
  uten_nettside: number;
  errors: number;
  /** Unmatched candidates never screened, after this run. */
  unscreened_left: number;
  error?: string;
}

/**
 * Stamps up to `cap` unmatched candidates: never screened first, then the
 * oldest screened_at (oldest first_seen within each). Writes only
 * discovery_candidate_screen. Yields to the event loop every
 * DISCOVERY_SCREEN_YIELD_EVERY rows. Never throws (never rejects).
 */
export async function runDiscoveryPrescreen(db: Db, opts: { cap: number; now: Date }): Promise<DiscoveryPrescreenResult> {
  const out: DiscoveryPrescreenResult = { selected: 0, screened: 0, klar: 0, dublett: 0, uten_nettside: 0, errors: 0, unscreened_left: 0 };
  try {
    ensureDiscoveryCandidateScreenTable(db);
    const cap = Math.max(0, Math.floor(opts.cap));
    const rows = db
      .prepare(
        `SELECT c.*, s.screened_at AS screened_at FROM (${UNMATCHED_CANDIDATES_SQL}) c
           LEFT JOIN discovery_candidate_screen s ON s.source = c.source AND s.candidate_key = c.candidate_key
          ORDER BY (s.screened_at IS NOT NULL) ASC, s.screened_at ASC, c.first_seen ASC, c.source ASC, c.candidate_key ASC
          LIMIT ?`,
      )
      .all(cap) as Array<DiscoveryCandidate & { screened_at: string | null }>;
    out.selected = rows.length;
    const index = loadActiveProfileNameIndex(db);
    const nowIso = opts.now.toISOString();
    const upsert = db.prepare(
      `INSERT INTO discovery_candidate_screen (source, candidate_key, screen_status, screen_match_agent_id, screen_match_kind, screened_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(source, candidate_key) DO UPDATE SET
         screen_status = excluded.screen_status,
         screen_match_agent_id = excluded.screen_match_agent_id,
         screen_match_kind = excluded.screen_match_kind,
         screened_at = excluded.screened_at`,
    );
    for (let i = 0; i < rows.length; i++) {
      if (i > 0 && i % DISCOVERY_SCREEN_YIELD_EVERY === 0) await yieldToEventLoop();
      const r = rows[i];
      try {
        const res = screenDiscoveryCandidate(db, r, index);
        upsert.run(r.source, r.candidate_key, res.status, res.matchAgentId, res.matchKind, nowIso);
        out.screened++;
        out[res.status]++;
      } catch (err: any) {
        out.errors++;
        if (!out.error) out.error = String(err?.message ?? err).slice(0, 200);
      }
    }
    out.unscreened_left = (
      db
        .prepare(
          `SELECT COUNT(*) AS n FROM (${UNMATCHED_CANDIDATES_SQL}) c
            WHERE NOT EXISTS (SELECT 1 FROM discovery_candidate_screen s WHERE s.source = c.source AND s.candidate_key = c.candidate_key)`,
        )
        .get() as { n: number }
    ).n;
  } catch (err: any) {
    out.errors++;
    out.error = String(err?.message ?? err).slice(0, 200);
  }
  return out;
}

export interface DiscoveryReadyCandidate {
  source: DiscoveryCandidateSource;
  candidate_key: string;
  name: string;
  place: string | null;
  website: string | null;
  source_url: string;
  first_seen: string;
  screened_at: string;
}

/**
 * READ-ONLY. Stored `klar` candidates still unmatched, oldest first_seen
 * first. Each is re-screened live: one that now hits a profile (or lost its
 * website) is left out and not counted. At most `limit` +
 * DISCOVERY_READY_STALE_MARGIN stored rows are re-screened per call, so the
 * page can come back shorter than `limit` when more stale rows than that lie
 * ahead (the nightly run re-stamps them). `remaining_klar` = stored klar
 * unmatched candidates minus the stale ones found while building this page
 * (stale rows beyond the re-screened window are still counted in it).
 * Yields to the event loop every DISCOVERY_SCREEN_YIELD_EVERY rows.
 */
export async function listDiscoveryReadyCandidates(
  db: Db,
  limit: number,
): Promise<{ remaining_klar: number; candidates: DiscoveryReadyCandidate[] }> {
  ensureDiscoveryCandidateScreenTable(db);
  const base = `FROM (${UNMATCHED_CANDIDATES_SQL}) c
    JOIN discovery_candidate_screen s ON s.source = c.source AND s.candidate_key = c.candidate_key
   WHERE s.screen_status = 'klar'`;
  const stored = (db.prepare(`SELECT COUNT(*) AS n ${base}`).get() as { n: number }).n;
  const maxChecked = Math.max(0, Math.floor(limit)) + DISCOVERY_READY_STALE_MARGIN;
  const rows = db
    .prepare(
      `SELECT c.source, c.candidate_key, c.name, c.place, c.website, c.source_url, c.first_seen, s.screened_at ${base}
        ORDER BY c.first_seen ASC, c.source ASC, c.candidate_key ASC
        LIMIT ?`,
    )
    .all(maxChecked) as DiscoveryReadyCandidate[];
  const index = loadActiveProfileNameIndex(db);
  const candidates: DiscoveryReadyCandidate[] = [];
  let stale = 0;
  for (let i = 0; i < rows.length && candidates.length < limit; i++) {
    if (i > 0 && i % DISCOVERY_SCREEN_YIELD_EVERY === 0) await yieldToEventLoop();
    const r = rows[i];
    if (screenDiscoveryCandidate(db, r, index).status !== "klar") {
      stale++;
      continue;
    }
    candidates.push(r);
  }
  return { remaining_klar: Math.max(0, stored - stale), candidates };
}
