// ─── Brreg discovery candidates (dev-request 2026-11-29-discovery-oftere-og-kravgjennomgang, slice 2b / K9) ──
//
// The discovery routine (lokal-agent-discovery, outside this repo) searched
// Brønnøysund for food-NACE businesses itself and then had to search the web
// for a website for every hit without `hjemmeside` (its Step 2c) — it ran out
// of time before doing so (29.11: 675 hits without a website, 0 searched).
// This module moves both to the nightly enrichment job:
//
//   1. harvestBrregDiscoveryCandidates — pages through the Brreg open API
//      (GET /enheter?naeringskode=<code>&size=100&page=<n>) for the routine's
//      food NACE codes, a strict number of pages per night, a cursor so the
//      next night continues where this one stopped. Konkurs / under avvikling
//      / under tvangsavvikling / deleted units are skipped (and dropped if
//      stored); so are units whose PRIMARY code is wholesale (46.x) and
//      blocklisted ones (isBlocked: org.nr, website, name). Every other unit is
//      stored in brreg_discovery_candidates, also when it already has
//      `hjemmeside` (it then needs no search).
//   2. runBrregWebsiteSearch — for stored rows without a usable Brreg
//      `hjemmeside`, the RFB website discovery's two-tier search
//      (findRfbWebsiteForUnregisteredCandidate, routes/admin-rfb-website-
//      discovery.ts): a site counts only when the page shows the org.nr, or
//      the name AND the place (the routine's Step 2c item 3). Strict per-night
//      cap and its own time budget inside the run's deadline.
//
// The result per candidate is then stamped klar / dublett / uten_nettside by
// the existing pre-screen (services/discovery-candidate-screen.ts, source
// "brreg") and served by GET /admin/discovery/ready-candidates.
//
// Nothing here writes `agents`, `agent_knowledge` or any review queue, and
// nothing is registered or sent. A Brreg e-mail address is stored only for
// the duplicate check; it is never served.
//
// Website search status per row (website_search_status):
//   not_needed  Brreg has a usable `hjemmeside` (not a social/directory host)
//   pending     no usable `hjemmeside`, not searched yet
//   found       the search found a site meeting the evidence bar (found_*)
//   not_found   searched, nothing met the bar (re-searched after
//               BRREG_WS_RETRY_NOT_FOUND_DAYS)
//   error       the search failed or ran out of its per-row time (re-tried
//               after BRREG_WS_RETRY_ERROR_DAYS)
// A `pending` row has no website, so the pre-screen can never stamp it klar
// (it is uten_nettside until searched — see discovery-candidate-screen.ts).

import { getDb } from "../database/init";
import { BRREG_BASE_URL, BRREG_SEARCH_PATH, fetchWithTimeout } from "./brreg-client";
import { brregDisplayName } from "./experience-store";
import { isBlocked } from "./blocklist-service";
import { activeRfbProfileWhereSql } from "./rfb-domain-siblings";
import { yieldToEventLoop } from "./boot-job-gate";
import {
  findRfbWebsiteForUnregisteredCandidate,
  rfbWdExistingWebsiteHosts,
  rfbWebsiteHostExclusionReason,
  type RfbWdFallbackCounters,
  type RfbWdUnregisteredSearchOutcome,
} from "../routes/admin-rfb-website-discovery";

type Db = ReturnType<typeof getDb>;

/**
 * The routine's Brreg food NACE codes (lokal-agent-discovery.md Step 2 item
 * 1), in harvest order: food and drink processing and the food shops first
 * (fewer units, more of them sell direct), the large farm codes last.
 */
export const BRREG_DISCOVERY_NACE_CODES: readonly string[] = [
  "10.110",
  "10.130",
  "10.510",
  "10.710",
  "11.020",
  "47.220",
  "47.270",
  "01.460",
  "01.500",
  "01.489",
  "01.452",
  "01.451",
  "01.410",
];

/** Units per Brreg page (the API's own maximum is far above). */
export const BRREG_DISCOVERY_PAGE_SIZE = 100;
/** Brreg serves at most 10 000 hits per query: 100 pages of 100. Also the cursor's page slots per code. */
export const BRREG_DISCOVERY_MAX_PAGES_PER_CODE = 100;
/** Per-request timeout for one Brreg page. */
export const BRREG_DISCOVERY_PAGE_TIMEOUT_MS = 15_000;
/** Pause between two Brreg pages (polite, sequential). */
export const BRREG_DISCOVERY_PAGE_PAUSE_MS = 250;
/** Default pages per night (env RFB_ENRICHMENT_CAP_BRREG_DISCOVERY_PAGES). */
export const BRREG_DISCOVERY_PAGES_NIGHTLY_CAP = 5;
/** Default searches per night (env RFB_ENRICHMENT_CAP_BRREG_WEBSITE_SEARCH). */
export const BRREG_WEBSITE_SEARCH_NIGHTLY_CAP = 40;
/** Default minutes the search step may take (env RFB_ENRICHMENT_BRREG_WEBSITE_SEARCH_MAX_MINUTES). */
export const BRREG_WEBSITE_SEARCH_MAX_MINUTES_DEFAULT = 5;
/** Per-row time budget for one search (tier 1 hosts + one Brave search + their hosts). */
export const BRREG_WS_PER_ROW_MS = 30_000;
export const BRREG_WS_RETRY_NOT_FOUND_DAYS = 60;
export const BRREG_WS_RETRY_ERROR_DAYS = 7;

export type BrregWebsiteSearchStatus = "not_needed" | "pending" | "found" | "not_found" | "error";

/** Idempotent. Also created at boot in database/init.ts. */
export function ensureBrregDiscoveryCandidatesTable(db: Db): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS brreg_discovery_candidates (
      orgnr TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      brreg_navn TEXT NOT NULL,
      poststed TEXT,
      kommune TEXT,
      kommunenummer TEXT,
      nace_code TEXT,
      harvest_nace TEXT,
      brreg_hjemmeside TEXT,
      brreg_email TEXT,
      website_search_status TEXT NOT NULL,
      website_search_reason TEXT,
      found_website TEXT,
      found_host TEXT,
      found_evidence TEXT,
      searched_at TEXT,
      first_seen_at TEXT NOT NULL,
      last_seen_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_brreg_discovery_candidates_pending
      ON brreg_discovery_candidates (website_search_status, first_seen_at, orgnr);
    CREATE INDEX IF NOT EXISTS idx_brreg_discovery_candidates_searched
      ON brreg_discovery_candidates (website_search_status, searched_at);
  `);
}

// ── cursor ──────────────────────────────────────────────────────────────────

export interface BrregDiscoveryCursor {
  code_idx: number;
  page: number;
}

/** Cursor ↔ one integer (rfb_enrichment_sweep_state.next_offset): code_idx × page slots + page. */
export function encodeBrregDiscoveryCursor(c: BrregDiscoveryCursor): number {
  return c.code_idx * BRREG_DISCOVERY_MAX_PAGES_PER_CODE + c.page;
}

export function decodeBrregDiscoveryCursor(n: number, codeCount: number = BRREG_DISCOVERY_NACE_CODES.length): BrregDiscoveryCursor {
  const v = Number.isSafeInteger(n) && n > 0 ? n : 0;
  const codeIdx = Math.floor(v / BRREG_DISCOVERY_MAX_PAGES_PER_CODE);
  const page = v % BRREG_DISCOVERY_MAX_PAGES_PER_CODE;
  if (codeIdx >= codeCount) return { code_idx: 0, page: 0 };
  return { code_idx: codeIdx, page };
}

// ── harvest ─────────────────────────────────────────────────────────────────

interface RawBrregAddress {
  poststed?: string | null;
  kommune?: string | null;
  kommunenummer?: string | null;
}

interface RawBrregEnhet {
  organisasjonsnummer?: unknown;
  navn?: unknown;
  konkurs?: unknown;
  underAvvikling?: unknown;
  underTvangsavviklingEllerTvangsopplosning?: unknown;
  slettedato?: unknown;
  hjemmeside?: unknown;
  epostadresse?: unknown;
  naeringskode1?: { kode?: unknown } | null;
  forretningsadresse?: RawBrregAddress | null;
  postadresse?: RawBrregAddress | null;
}

function str(v: unknown): string | null {
  return typeof v === "string" && v.trim() ? v.trim() : null;
}

/** Brreg's own words for a dead / winding-up unit: the routine's Step 2 skip list. */
export function brregEnhetIsDead(e: RawBrregEnhet): boolean {
  return e.konkurs === true || e.underAvvikling === true || e.underTvangsavviklingEllerTvangsopplosning === true || !!str(e.slettedato);
}

/** A unit whose PRIMARY code is wholesale (46.x) — the routine's «pure wholesalers/importers». */
export function brregEnhetIsWholesale(e: RawBrregEnhet): boolean {
  const k = str(e.naeringskode1?.kode);
  return !!k && k.startsWith("46.");
}

/** A Brreg `hjemmeside` usable as the candidate's own site (not a social/directory/hijacked host). */
export function usableBrregHjemmeside(raw: string | null): string | null {
  if (!raw) return null;
  let host: string | null = null;
  try {
    host = new URL(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`).hostname.toLowerCase().replace(/^www\./, "");
  } catch {
    return null;
  }
  if (!host || !host.includes(".")) return null;
  if (rfbWebsiteHostExclusionReason(host)) return null;
  return /^https?:\/\//i.test(raw) ? raw : `https://${raw}`;
}

function displayPlace(v: string | null): string | null {
  return v ? brregDisplayName(v) : null;
}

export interface BrregDiscoveryHarvestResult {
  pages_fetched: number;
  units_seen: number;
  stored_new: number;
  updated: number;
  with_hjemmeside: number;
  skipped_dead: number;
  skipped_wholesale: number;
  skipped_blocklisted: number;
  removed: number;
  errors: number;
  error?: string;
  stopped_reason: string | null;
  cursor: BrregDiscoveryCursor;
  next_cursor: BrregDiscoveryCursor;
  wrapped: boolean;
}

/** Drops a stored row (and its pre-screen stamp). Returns 1 when a row was stored. */
function dropStored(db: Db, orgnr: string): number {
  const n = db.prepare(`DELETE FROM brreg_discovery_candidates WHERE orgnr = ?`).run(orgnr).changes;
  if (n > 0) resetScreenStamp(db, orgnr);
  return n;
}

/**
 * Forgets the pre-screen stamp of a Brreg row whose website changed, so the
 * next pre-screen takes it first (never-screened rows go first). The table is
 * created at boot (database/init.ts); a missing table means nothing to reset.
 */
function resetScreenStamp(db: Db, orgnr: string): void {
  try {
    db.prepare(`DELETE FROM discovery_candidate_screen WHERE source = 'brreg' AND candidate_key = ?`).run(orgnr);
  } catch {
    // no screen table yet: nothing stamped
  }
}

/** Stores one Brreg unit. Returns what happened to it. */
function storeEnhet(
  db: Db,
  e: RawBrregEnhet,
  harvestCode: string,
  nowIso: string,
): "dead" | "wholesale" | "blocklisted" | "new" | "updated" | "invalid" {
  const orgnr = str(e.organisasjonsnummer);
  const navn = str(e.navn);
  if (!orgnr || !/^\d{9}$/.test(orgnr) || !navn) return "invalid";
  if (brregEnhetIsDead(e)) {
    dropStored(db, orgnr);
    return "dead";
  }
  if (brregEnhetIsWholesale(e)) {
    dropStored(db, orgnr);
    return "wholesale";
  }
  const hjemmeside = str(e.hjemmeside);
  if (isBlocked({ orgNr: orgnr, website: hjemmeside ?? undefined, name: navn }).blocked) {
    dropStored(db, orgnr);
    return "blocklisted";
  }
  const addr = e.forretningsadresse ?? e.postadresse ?? {};
  const poststed = displayPlace(str(addr.poststed));
  const kommune = displayPlace(str(addr.kommune));
  const kommunenummer = str(addr.kommunenummer);
  const usable = usableBrregHjemmeside(hjemmeside);
  const name = brregDisplayName(navn) || navn;
  const email = str(e.epostadresse);
  const nace = str(e.naeringskode1?.kode);

  const prev = db
    .prepare(`SELECT brreg_hjemmeside, website_search_status FROM brreg_discovery_candidates WHERE orgnr = ?`)
    .get(orgnr) as { brreg_hjemmeside: string | null; website_search_status: BrregWebsiteSearchStatus } | undefined;
  if (!prev) {
    db.prepare(
      `INSERT INTO brreg_discovery_candidates
         (orgnr, name, brreg_navn, poststed, kommune, kommunenummer, nace_code, harvest_nace, brreg_hjemmeside, brreg_email,
          website_search_status, first_seen_at, last_seen_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(orgnr, name, navn, poststed, kommune, kommunenummer, nace, harvestCode, hjemmeside, email, usable ? "not_needed" : "pending", nowIso, nowIso);
    return "new";
  }
  let status = prev.website_search_status;
  const prevUsable = usableBrregHjemmeside(prev.brreg_hjemmeside);
  if (usable && usable !== prevUsable) status = "not_needed";
  else if (!usable && status === "not_needed") status = "pending";
  db.prepare(
    `UPDATE brreg_discovery_candidates
        SET name = ?, brreg_navn = ?, poststed = ?, kommune = ?, kommunenummer = ?, nace_code = ?,
            brreg_hjemmeside = ?, brreg_email = ?, website_search_status = ?, last_seen_at = ?
      WHERE orgnr = ?`,
  ).run(name, navn, poststed, kommune, kommunenummer, nace, hjemmeside, email, status, nowIso, orgnr);
  if (usable !== prevUsable) resetScreenStamp(db, orgnr);
  return "updated";
}

/**
 * Fetches up to `maxPages` Brreg pages from `cursor` on and stores the units.
 * Stops early when `stopBefore()` names a reason (deadline, forbidden hour) or
 * a page fails (the cursor then stays on that page). Never throws.
 */
export async function harvestBrregDiscoveryCandidates(
  db: Db,
  opts: {
    cursor: BrregDiscoveryCursor;
    maxPages: number;
    now: Date;
    fetchImpl: typeof fetch;
    stopBefore?: () => string | null;
    pauseMs?: number;
    codes?: readonly string[];
  },
): Promise<BrregDiscoveryHarvestResult> {
  const codes = opts.codes ?? BRREG_DISCOVERY_NACE_CODES;
  const start: BrregDiscoveryCursor =
    opts.cursor.code_idx >= 0 && opts.cursor.code_idx < codes.length && opts.cursor.page >= 0 && opts.cursor.page < BRREG_DISCOVERY_MAX_PAGES_PER_CODE
      ? { ...opts.cursor }
      : { code_idx: 0, page: 0 };
  const out: BrregDiscoveryHarvestResult = {
    pages_fetched: 0,
    units_seen: 0,
    stored_new: 0,
    updated: 0,
    with_hjemmeside: 0,
    skipped_dead: 0,
    skipped_wholesale: 0,
    skipped_blocklisted: 0,
    removed: 0,
    errors: 0,
    stopped_reason: null,
    cursor: { ...start },
    next_cursor: { ...start },
    wrapped: false,
  };
  const pauseMs = opts.pauseMs ?? BRREG_DISCOVERY_PAGE_PAUSE_MS;
  const nowIso = opts.now.toISOString();
  let cur = { ...start };
  try {
    ensureBrregDiscoveryCandidatesTable(db);
    const maxPages = Math.max(0, Math.floor(opts.maxPages));
    while (out.pages_fetched < maxPages) {
      const stop = opts.stopBefore?.() ?? null;
      if (stop) {
        out.stopped_reason = stop;
        break;
      }
      if (out.pages_fetched > 0 && pauseMs > 0) await new Promise((r) => setTimeout(r, pauseMs));
      const code = codes[cur.code_idx];
      const url = `${BRREG_BASE_URL}${BRREG_SEARCH_PATH}?naeringskode=${encodeURIComponent(code)}&size=${BRREG_DISCOVERY_PAGE_SIZE}&page=${cur.page}`;
      let json: any;
      try {
        const res = await fetchWithTimeout(url, BRREG_DISCOVERY_PAGE_TIMEOUT_MS, opts.fetchImpl);
        if (!res.ok) throw new Error(`brreg_http_${res.status}`);
        json = await res.json();
      } catch (err: any) {
        out.errors++;
        out.error = `${code} page ${cur.page}: ${String(err?.message ?? err)}`.slice(0, 200);
        out.stopped_reason = "brreg_error";
        break;
      }
      out.pages_fetched++;
      const enheter: RawBrregEnhet[] = Array.isArray(json?._embedded?.enheter) ? json._embedded.enheter : [];
      const totalPagesRaw = Number(json?.page?.totalPages);
      const totalPages = Math.min(
        BRREG_DISCOVERY_MAX_PAGES_PER_CODE,
        Number.isFinite(totalPagesRaw) && totalPagesRaw > 0 ? Math.floor(totalPagesRaw) : 1,
      );
      db.transaction(() => {
        for (const e of enheter) {
          if (!e || typeof e !== "object") continue;
          out.units_seen++;
          const had = !!db.prepare(`SELECT 1 FROM brreg_discovery_candidates WHERE orgnr = ?`).get(str(e.organisasjonsnummer) ?? "");
          const r = storeEnhet(db, e, code, nowIso);
          if (r === "dead") out.skipped_dead++;
          else if (r === "wholesale") out.skipped_wholesale++;
          else if (r === "blocklisted") out.skipped_blocklisted++;
          else if (r === "new") out.stored_new++;
          else if (r === "updated") out.updated++;
          if ((r === "dead" || r === "wholesale" || r === "blocklisted") && had) out.removed++;
          if ((r === "new" || r === "updated") && usableBrregHjemmeside(str(e.hjemmeside))) out.with_hjemmeside++;
        }
      })();
      await yieldToEventLoop();
      // Advance: next page, or the next code at the end of this one (wrap at the last code).
      if (cur.page + 1 < totalPages && enheter.length > 0) cur = { code_idx: cur.code_idx, page: cur.page + 1 };
      else if (cur.code_idx + 1 < codes.length) cur = { code_idx: cur.code_idx + 1, page: 0 };
      else {
        cur = { code_idx: 0, page: 0 };
        out.wrapped = true;
      }
      out.next_cursor = { ...cur };
    }
  } catch (err: any) {
    out.errors++;
    if (!out.error) out.error = String(err?.message ?? err).slice(0, 200);
  }
  return out;
}

// ── website search ──────────────────────────────────────────────────────────

/** Rows read per batch while filling the search cap (selection yields between batches). */
export const BRREG_WS_SELECT_BATCH = 200;

type SearchRow = { orgnr: string; name: string; poststed: string | null; kommune: string | null; first_seen_at: string; searched_at: string | null };

/**
 * The rows the search takes tonight, up to `cap`: never searched first
 * (oldest first_seen), then not_found / error rows past their retry window
 * (longest ago first). Read in keyset batches of BRREG_WS_SELECT_BATCH over
 * indexed columns; a row whose org.nr is an active RFB profile (one Set,
 * loaded once) or that the pre-screen stamped dublett (PK lookup) is left out.
 * Stops as soon as the cap is filled and yields to the event loop between
 * batches (review B1, lokal#1698: no per-row agents scan).
 */
export async function selectBrregWebsiteSearchRows(db: Db, now: Date, cap: number): Promise<SearchRow[]> {
  const out: SearchRow[] = [];
  if (cap <= 0) return out;
  const orgNrs = new Set<string>();
  for (const r of db
    .prepare(
      `SELECT a.org_nr AS org_nr FROM agents a
        WHERE ${activeRfbProfileWhereSql("a")} AND a.org_nr IS NOT NULL AND TRIM(a.org_nr) != ''`,
    )
    .all() as Array<{ org_nr: string }>) {
    const d = r.org_nr.replace(/\D/g, "");
    if (/^\d{9}$/.test(d)) orgNrs.add(d);
  }
  let dublettStmt: { get: (k: string) => unknown } | null = null;
  try {
    dublettStmt = db.prepare(
      `SELECT 1 FROM discovery_candidate_screen WHERE source = 'brreg' AND candidate_key = ? AND screen_status = 'dublett'`,
    );
  } catch {
    dublettStmt = null; // no screen table yet: nothing stamped dublett
  }
  const take = (rows: SearchRow[]): void => {
    for (const r of rows) {
      if (out.length >= cap) return;
      if (orgNrs.has(r.orgnr)) continue;
      if (dublettStmt && dublettStmt.get(r.orgnr)) continue;
      out.push(r);
    }
  };
  const cols = `orgnr, name, poststed, kommune, first_seen_at, searched_at`;

  // 1. never searched, oldest first_seen first (index _pending).
  const pendingFirst = db.prepare(
    `SELECT ${cols} FROM brreg_discovery_candidates
      WHERE website_search_status = 'pending'
      ORDER BY first_seen_at ASC, orgnr ASC LIMIT ?`,
  );
  const pendingNext = db.prepare(
    `SELECT ${cols} FROM brreg_discovery_candidates
      WHERE website_search_status = 'pending' AND (first_seen_at, orgnr) > (?, ?)
      ORDER BY first_seen_at ASC, orgnr ASC LIMIT ?`,
  );
  let batch = pendingFirst.all(BRREG_WS_SELECT_BATCH) as SearchRow[];
  while (batch.length > 0 && out.length < cap) {
    take(batch);
    if (batch.length < BRREG_WS_SELECT_BATCH) break;
    const last = batch[batch.length - 1];
    await yieldToEventLoop();
    batch = pendingNext.all(last.first_seen_at, last.orgnr, BRREG_WS_SELECT_BATCH) as SearchRow[];
  }

  // 2. retries past their window, longest ago first (index _searched), one status at a time, merged by searched_at.
  if (out.length < cap) {
    const retry: SearchRow[] = [];
    for (const [status, days] of [["not_found", BRREG_WS_RETRY_NOT_FOUND_DAYS], ["error", BRREG_WS_RETRY_ERROR_DAYS]] as const) {
      const first = db.prepare(
        `SELECT ${cols} FROM brreg_discovery_candidates
          WHERE website_search_status = ? AND searched_at < ?
          ORDER BY searched_at ASC, orgnr ASC LIMIT ?`,
      );
      const next = db.prepare(
        `SELECT ${cols} FROM brreg_discovery_candidates
          WHERE website_search_status = ? AND searched_at < ? AND (searched_at, orgnr) > (?, ?)
          ORDER BY searched_at ASC, orgnr ASC LIMIT ?`,
      );
      const cutoff = daysBefore(now, days);
      const need = cap - out.length;
      const got: SearchRow[] = [];
      let b = first.all(status, cutoff, BRREG_WS_SELECT_BATCH) as SearchRow[];
      while (b.length > 0) {
        for (const r of b) {
          if (got.length >= need) break;
          if (orgNrs.has(r.orgnr) || (dublettStmt && dublettStmt.get(r.orgnr))) continue;
          got.push(r);
        }
        if (got.length >= need || b.length < BRREG_WS_SELECT_BATCH) break;
        const last = b[b.length - 1];
        await yieldToEventLoop();
        b = next.all(status, cutoff, last.searched_at, last.orgnr, BRREG_WS_SELECT_BATCH) as SearchRow[];
      }
      retry.push(...got);
    }
    retry.sort((a, b) => (a.searched_at ?? "").localeCompare(b.searched_at ?? "") || a.orgnr.localeCompare(b.orgnr));
    for (const r of retry) {
      if (out.length >= cap) break;
      out.push(r);
    }
  }
  return out;
}

export type BrregWebsiteFinder = (
  target: { name: string; orgNr: string | null; kommune: string | null; poststed: string | null },
  ctx: {
    existingHosts: Set<string>;
    hostsProposedThisBatch: Set<string>;
    fallbackCounters: RfbWdFallbackCounters;
    remainingMs: () => number;
  },
) => Promise<RfbWdUnregisteredSearchOutcome>;

export interface BrregWebsiteSearchResult {
  selected: number;
  searched: number;
  found: number;
  not_found: number;
  /** Rows not concluded because the step's time ran out (stay as they were). */
  abandoned: number;
  /** Search failures and rows that used up their per-row time (status error). */
  errors: number;
  error?: string;
  stopped_reason: string | null;
  /** Rows still never searched, after this run. */
  pending_left: number;
}

function daysBefore(now: Date, days: number): string {
  return new Date(now.getTime() - days * 86_400_000).toISOString();
}

/**
 * Searches a website for up to `cap` stored rows without a usable Brreg
 * `hjemmeside`: never searched first, then the longest ago. Skips rows whose
 * org.nr is already an active RFB profile or that the pre-screen stamped
 * dublett. Time: each row gets at most `perRowMs`, and no row starts at or
 * after `deadlineMs` (Date.now() clock). Writes only brreg_discovery_candidates
 * (and drops the pre-screen stamp of a row that got a site). Never throws.
 */
export async function runBrregWebsiteSearch(
  db: Db,
  opts: { cap: number; now: Date; deadlineMs: number; perRowMs?: number; finder?: BrregWebsiteFinder },
): Promise<BrregWebsiteSearchResult> {
  const out: BrregWebsiteSearchResult = {
    selected: 0, searched: 0, found: 0, not_found: 0, abandoned: 0, errors: 0, stopped_reason: null, pending_left: 0,
  };
  const finder = opts.finder ?? findRfbWebsiteForUnregisteredCandidate;
  const perRowMs = opts.perRowMs ?? BRREG_WS_PER_ROW_MS;
  try {
    ensureBrregDiscoveryCandidatesTable(db);
    const rows = await selectBrregWebsiteSearchRows(db, opts.now, Math.max(0, Math.floor(opts.cap)));
    await yieldToEventLoop();
    out.selected = rows.length;

    const existingHosts = rfbWdExistingWebsiteHosts(db);
    for (const r of db
      .prepare(`SELECT found_host FROM brreg_discovery_candidates WHERE website_search_status = 'found' AND found_host IS NOT NULL`)
      .all() as Array<{ found_host: string }>) {
      existingHosts.add(r.found_host);
    }
    const hostsProposedThisBatch = new Set<string>();
    const fallbackCounters: RfbWdFallbackCounters = { attempted: 0, verified: 0 };
    const stamp = db.prepare(
      `UPDATE brreg_discovery_candidates
          SET website_search_status = ?, website_search_reason = ?, found_website = ?, found_host = ?, found_evidence = ?, searched_at = ?
        WHERE orgnr = ?`,
    );

    for (const r of rows) {
      if (Date.now() >= opts.deadlineMs) {
        out.stopped_reason = "time_budget";
        break;
      }
      const rowDeadline = Math.min(Date.now() + perRowMs, opts.deadlineMs);
      const searchedAt = new Date().toISOString();
      let res: RfbWdUnregisteredSearchOutcome;
      try {
        res = await finder(
          { name: r.name, orgNr: r.orgnr, kommune: r.kommune, poststed: r.poststed },
          { existingHosts, hostsProposedThisBatch, fallbackCounters, remainingMs: () => rowDeadline - Date.now() },
        );
      } catch (err: any) {
        out.errors++;
        if (!out.error) out.error = String(err?.message ?? err).slice(0, 200);
        stamp.run("error", `error:${String(err?.message ?? err)}`.slice(0, 200), null, null, null, searchedAt, r.orgnr);
        continue;
      }
      if (res.outcome === "abandoned") {
        if (Date.now() >= opts.deadlineMs) {
          // The step's time ran out mid-row: nothing concluded, the row stays as it was.
          out.abandoned++;
          out.stopped_reason = "time_budget";
          break;
        }
        // The row used up its own time (slow sites): parked as error, re-tried after BRREG_WS_RETRY_ERROR_DAYS.
        out.errors++;
        stamp.run("error", "row_time_budget", null, null, null, searchedAt, r.orgnr);
        continue;
      }
      out.searched++;
      if (res.outcome === "found") {
        out.found++;
        existingHosts.add(res.host);
        stamp.run("found", null, res.candidate_url, res.host, JSON.stringify(res.evidence), searchedAt, r.orgnr);
        resetScreenStamp(db, r.orgnr);
      } else {
        out.not_found++;
        stamp.run("not_found", res.reason.slice(0, 200), null, null, null, searchedAt, r.orgnr);
      }
      await yieldToEventLoop();
    }
    out.pending_left = (
      db.prepare(`SELECT COUNT(*) AS n FROM brreg_discovery_candidates WHERE website_search_status = 'pending'`).get() as { n: number }
    ).n;
  } catch (err: any) {
    out.errors++;
    if (!out.error) out.error = String(err?.message ?? err).slice(0, 200);
  }
  return out;
}
