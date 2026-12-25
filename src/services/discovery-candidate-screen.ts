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
//   - Brønnøysund food-NACE units (slice 2b, K9): brreg_discovery_candidates
//     (services/brreg-discovery-candidates.ts), every stored row — an org
//     registered since is caught by the org.nr rule below.
//
// Each unmatched candidate gets one row in discovery_candidate_screen, keyed
// by (source, candidate_key) — BM slug / Hanen row id / Brreg org.nr:
//
//   dublett       the candidate hits an ACTIVE RFB profile on
//                   - org.nr (Brreg rows): agents.org_nr, or
//                   - website domain or e-mail: findRfbDomainEmailSiblings
//                     (rfb-domain-siblings.ts — the same read-only check POST
//                     /admin/agents/register refuses on, lokal#1641), or
//                   - name + place: the name-variant rule of
//                     findKnownBmProducerVariant (equal compact name, or pruned
//                     Dice ≥ BM_KNOWN_VARIANT_NAME_THRESHOLD) AND the same place
//                     (a Brreg row tries its poststed, then its kommune), or
//                     the same name without the place behind it, in the same
//                     place (rfb-name-with-place.ts: «Lefsebua — Verdal»).
//                 screen_match_agent_id / screen_match_kind say which profile.
//   uten_nettside no duplicate and no website at all. For a Brreg row the
//                 website is Brreg's usable `hjemmeside`, or the site the
//                 nightly website search found (name AND place, or org.nr, on
//                 the page); a row not searched yet has none, so it is
//                 uten_nettside — never klar — until the search finds a site.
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
import { nameWithPlace, sameNameAndPlace, type NameWithPlace } from "./rfb-name-with-place";
import { yieldToEventLoop } from "./boot-job-gate";
import { ensureBrregDiscoveryCandidatesTable, usableBrregHjemmeside } from "./brreg-discovery-candidates";

type Db = ReturnType<typeof getDb>;

export type DiscoveryCandidateSource = "bondens_marked" | "hanen" | "brreg";
export type DiscoveryScreenStatus = "klar" | "dublett" | "uten_nettside";
export type DiscoveryScreenMatchKind = "org_nr" | "website_domain" | "email" | "name_place";
/** Where a candidate's website came from: the listing (BM/Hanen), Brreg's `hjemmeside`, or the nightly search. */
export type DiscoveryWebsiteSource = "listing" | "brreg" | "search";

/** Default nightly cap (candidates screened per run). */
export const DISCOVERY_PRESCREEN_NIGHTLY_CAP = 500;
/** GET /admin/discovery/ready-candidates: default and hard cap for `limit`. */
export const DISCOVERY_READY_DEFAULT_LIMIT = 50;
export const DISCOVERY_READY_MAX_LIMIT = 2000;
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
  /** Brreg rows: the org.nr (duplicate on agents.org_nr). */
  org_nr?: string | null;
  /** Brreg rows: the kommune, tried for name+place after `place` (the poststed). */
  place_alt?: string | null;
  kommunenummer?: string | null;
  website_source?: DiscoveryWebsiteSource | null;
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
  /** NameWithPlace.core → the profiles with that name, in id order; also those without a city. */
  byCore: Map<string, Array<{ id: string; name: NameWithPlace }>>;
  size: number;
  /**
   * Normalised org.nr (9 digits) → the lowest active RFB profile id carrying
   * it, loaded once per run, so the Brreg org.nr check is a Map lookup per
   * candidate instead of a non-indexed agents scan (review B1, lokal#1698).
   */
  orgNrs: Map<string, string>;
}

/** Digits of an org.nr when it is exactly 9 digits (spaces/dots dropped), else null. */
export function discoveryOrgNrKey(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const d = v.replace(/\D/g, "");
  return /^\d{9}$/.test(d) ? d : null;
}

/** READ-ONLY. Active RFB profiles' org.nrs (normalised) → lowest profile id. One scan. */
export function loadActiveRfbOrgNrs(db: Db): Map<string, string> {
  const rows = db
    .prepare(
      `SELECT a.id AS id, a.org_nr AS org_nr FROM agents a
        WHERE ${activeRfbProfileWhereSql("a")} AND a.org_nr IS NOT NULL AND TRIM(a.org_nr) != ''
        ORDER BY a.id`,
    )
    .all() as Array<{ id: string; org_nr: string }>;
  const out = new Map<string, string>();
  for (const r of rows) {
    const k = discoveryOrgNrKey(r.org_nr);
    if (k && !out.has(k)) out.set(k, r.id);
  }
  return out;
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
  const byCore: ProfileNameIndex["byCore"] = new Map();
  let size = 0;
  for (const r of rows) {
    const named = nameWithPlace(r.name, r.city);
    if (named.core) {
      const same = byCore.get(named.core);
      if (same) same.push({ id: r.id, name: named });
      else byCore.set(named.core, [{ id: r.id, name: named }]);
    }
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
  return { byPlaceToken, byCore, size, orgNrs: loadActiveRfbOrgNrs(db) };
}

/**
 * The active profile with the same name (findKnownBmProducerVariant's rule:
 * equal compact name, or pruned Dice ≥ threshold) AND the same place. Best
 * name score wins, lowest id on a tie (groups keep the id order of the load).
 * No such profile: one with the same name when the place behind it is left out.
 * Null without a place, behind the name or as given. Place is checked before the name score, and only
 * profiles in the candidate's place group are scored.
 */
export function findNamePlaceMatch(index: ProfileNameIndex, name: string, place: string | null): string | null {
  const compact = bmCompactName(name);
  const placeKey = discoveryPlaceKey(place);
  if (!compact) return null;
  const group = placeKey ? index.byPlaceToken.get(placeFirstToken(placeKey)) ?? [] : [];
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
  if (best) return best.id;
  const wanted = nameWithPlace(name, place);
  return index.byCore.get(wanted.core)?.find((p) => sameNameAndPlace(wanted, p.name))?.id ?? null;
}

/** READ-ONLY. The screen result for one candidate. */
export function screenDiscoveryCandidate(
  db: Db,
  c: Pick<DiscoveryCandidate, "name" | "place" | "website" | "email"> & Partial<Pick<DiscoveryCandidate, "org_nr" | "place_alt">>,
  index: ProfileNameIndex = loadActiveProfileNameIndex(db),
): DiscoveryScreenResult {
  const website = typeof c.website === "string" && c.website.trim() ? c.website.trim() : null;
  const orgKey = discoveryOrgNrKey(c.org_nr);
  const orgHit = orgKey ? index.orgNrs.get(orgKey) : undefined;
  if (orgHit) return { status: "dublett", matchAgentId: orgHit, matchKind: "org_nr" };
  const hits = findRfbDomainEmailSiblings(db, { url: website ?? undefined, email: c.email ?? undefined });
  if (hits.website_domain[0]) return { status: "dublett", matchAgentId: hits.website_domain[0], matchKind: "website_domain" };
  if (hits.email[0]) return { status: "dublett", matchAgentId: hits.email[0], matchKind: "email" };
  const np = findNamePlaceMatch(index, c.name, c.place) ?? (c.place_alt ? findNamePlaceMatch(index, c.name, c.place_alt) : null);
  if (np) return { status: "dublett", matchAgentId: np, matchKind: "name_place" };
  if (!website) return { status: "uten_nettside", matchAgentId: null, matchKind: null };
  return { status: "klar", matchAgentId: null, matchKind: null };
}

// ── candidate rows (both sources, unmatched only) ───────────────────────────

const HANEN_FIRST_SEEN_SQL = `CASE WHEN h.first_seen_at LIKE '%T%' THEN h.first_seen_at
  ELSE REPLACE(COALESCE(h.first_seen_at, ''), ' ', 'T') || 'Z' END`;

/** A Brreg row's website: Brreg's usable `hjemmeside`, or the one the nightly search found (else none). */
const BRREG_WEBSITE_SQL = `CASE r.website_search_status WHEN 'not_needed' THEN r.brreg_hjemmeside
  WHEN 'found' THEN r.found_website ELSE NULL END`;
const BRREG_WEBSITE_SOURCE_SQL = `CASE r.website_search_status WHEN 'not_needed' THEN 'brreg'
  WHEN 'found' THEN 'search' ELSE NULL END`;

/**
 * Brreg codes that almost never gave a profile (registered of assessed in the
 * routine's reports 6.–24.12.2026: 47.270 1/114, 01.452 0/11, 01.500 1/21,
 * against 68/443 for all). Last on the ready list unless the unit's own text
 * says it sells directly.
 */
export const DISCOVERY_LOW_YIELD_NACE_CODES: readonly string[] = ["47.270", "01.452", "01.500"];

/**
 * Ready-list order (dev-request 2026-12-25-discovery-direktesalg-forst-og-ko):
 * 0 = Bondens marked, Hanen and Brreg units that say they sell food directly,
 * 1 = other Brreg units, 2 = Brreg units under a low-yield code.
 */
const READY_RANK_SQL = `CASE WHEN c.source != 'brreg' OR c.direct_sales IS NOT NULL THEN 0
  WHEN c.nace_code IN (${DISCOVERY_LOW_YIELD_NACE_CODES.map((k) => `'${k}'`).join(", ")}) THEN 2 ELSE 1 END`;

/**
 * SELECT of every unmatched candidate of all sources, as DiscoveryCandidate columns.
 * The BM and Hanen tables have no e-mail column, so the e-mail track of
 * screenDiscoveryCandidate (findRfbDomainEmailSiblings' email hit) fires only
 * for Brreg rows that carry Brreg's `epostadresse` — BM and Hanen rows are
 * checked on domain and name+place only. org_nr / place_alt / kommunenummer /
 * nace_code / direct_sales / activity are set for Brreg rows only.
 */
const UNMATCHED_CANDIDATES_SQL = `
  SELECT 'bondens_marked' AS source, b.slug AS candidate_key, b.name AS name, b.city AS place,
         b.website AS website, b.source_url AS source_url, b.first_seen AS first_seen,
         NULL AS email, NULL AS org_nr, NULL AS place_alt, NULL AS kommunenummer,
         NULL AS nace_code, NULL AS direct_sales, NULL AS activity,
         CASE WHEN b.website IS NOT NULL AND TRIM(b.website) != '' THEN 'listing' ELSE NULL END AS website_source
    FROM bm_unmatched_candidates b
   WHERE b.matched_agent_id IS NULL
  UNION ALL
  SELECT 'hanen' AS source, CAST(h.id AS TEXT) AS candidate_key, h.parsed_name AS name, h.parsed_location AS place,
         h.parsed_website AS website, h.source_url AS source_url, ${HANEN_FIRST_SEEN_SQL} AS first_seen,
         NULL AS email, NULL AS org_nr, NULL AS place_alt, NULL AS kommunenummer,
         NULL AS nace_code, NULL AS direct_sales, NULL AS activity,
         CASE WHEN h.parsed_website IS NOT NULL AND TRIM(h.parsed_website) != '' THEN 'listing' ELSE NULL END AS website_source
    FROM hanen_unmatched_members h
   WHERE h.imported_agent_id IS NULL
  UNION ALL
  SELECT 'brreg' AS source, r.orgnr AS candidate_key, r.name AS name, COALESCE(r.poststed, r.kommune) AS place,
         ${BRREG_WEBSITE_SQL} AS website,
         'https://data.brreg.no/enhetsregisteret/oppslag/enheter/' || r.orgnr AS source_url, r.first_seen_at AS first_seen,
         r.brreg_email AS email, r.orgnr AS org_nr, r.kommune AS place_alt, r.kommunenummer AS kommunenummer,
         r.nace_code AS nace_code, r.direct_sales AS direct_sales, r.activity_text AS activity,
         ${BRREG_WEBSITE_SOURCE_SQL} AS website_source
    FROM brreg_discovery_candidates r`;

export interface DiscoveryPrescreenResult {
  selected: number;
  screened: number;
  klar: number;
  dublett: number;
  uten_nettside: number;
  /** The same counts per source (only sources screened in this run). */
  by_source: Partial<Record<DiscoveryCandidateSource, { klar: number; dublett: number; uten_nettside: number }>>;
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
  const out: DiscoveryPrescreenResult = { selected: 0, screened: 0, klar: 0, dublett: 0, uten_nettside: 0, by_source: {}, errors: 0, unscreened_left: 0 };
  try {
    ensureDiscoveryCandidateScreenTable(db);
    ensureBrregDiscoveryCandidatesTable(db);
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
        const bySource = (out.by_source[r.source] ??= { klar: 0, dublett: 0, uten_nettside: 0 });
        bySource[res.status]++;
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
  /** "listing" (BM/Hanen), "brreg" (Brreg's hjemmeside) or "search" (found by the nightly website search). */
  website_source: DiscoveryWebsiteSource | null;
  /** Brreg rows only (else null). */
  org_nr: string | null;
  /** Brreg rows only (else null): forretningsadresse.kommunenummer, for the routine's county check. */
  kommunenummer: string | null;
  /** Brreg rows only (else null): primary NACE code. */
  nace_code: string | null;
  /** Brreg rows only: the word in the unit's own text or name that shows direct food sales («gårdsbutikk»), else null. */
  direct_sales: string | null;
  /** Brreg rows only: the unit's registered activity in its own words (null until harvested after 2026-12-25). */
  activity: string | null;
  source_url: string;
  first_seen: string;
  screened_at: string;
}

/**
 * READ-ONLY. Stored `klar` candidates still unmatched, by READY_RANK_SQL and
 * oldest first_seen first within each rank. Each is re-screened live: one that now hits a profile (or lost its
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
  ensureBrregDiscoveryCandidatesTable(db);
  const base = `FROM (${UNMATCHED_CANDIDATES_SQL}) c
    JOIN discovery_candidate_screen s ON s.source = c.source AND s.candidate_key = c.candidate_key
   WHERE s.screen_status = 'klar'`;
  const stored = (db.prepare(`SELECT COUNT(*) AS n ${base}`).get() as { n: number }).n;
  const maxChecked = Math.max(0, Math.floor(limit)) + DISCOVERY_READY_STALE_MARGIN;
  const rows = db
    .prepare(
      `SELECT c.source, c.candidate_key, c.name, c.place, c.website, c.website_source, c.org_nr, c.kommunenummer,
              c.nace_code, c.direct_sales, c.activity, c.source_url, c.first_seen, s.screened_at, c.email, c.place_alt ${base}
        ORDER BY ${READY_RANK_SQL} ASC, c.first_seen ASC, c.source ASC, c.candidate_key ASC
        LIMIT ?`,
    )
    .all(maxChecked) as Array<DiscoveryReadyCandidate & { email: string | null; place_alt: string | null }>;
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
    // The Brreg e-mail is used for the duplicate check only, never served.
    const { email: _email, place_alt: _placeAlt, ...served } = r;
    // A Brreg hjemmeside is served as a full URL («www.x.no» → «https://www.x.no»).
    if (served.website_source === "brreg") served.website = usableBrregHjemmeside(served.website) ?? served.website;
    candidates.push(served);
  }
  return { remaining_klar: Math.max(0, stored - stale), candidates };
}
