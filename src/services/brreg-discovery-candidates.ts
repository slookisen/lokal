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
//      `hjemmeside` (it then needs no search) — except under the codes below.
//      Dev-request 2026-12-25-discovery-direktesalg-forst-og-ko: the unit's own
//      activity text is stored with the word that shows direct food sales
//      (services/brreg-direct-sales.ts); codes that are mostly not direct
//      sellers are read with that word as the filter
//      (BRREG_DISCOVERY_DIRECT_SALES_ONLY_CODES), and the two very large
//      livestock codes need the word, a website or an own e-mail domain
//      (BRREG_DISCOVERY_SIGNAL_CODES).
//   2. runBrregWebsiteSearch — for stored rows without a usable Brreg
//      `hjemmeside`, the RFB website discovery's two-tier search
//      (findRfbWebsiteForUnregisteredCandidate, routes/admin-rfb-website-
//      discovery.ts): a site counts only when the page shows the org.nr, or
//      the name AND the place (the routine's Step 2c item 3). Strict per-night
//      cap and its own time budget inside the run's deadline. Rows with a
//      direct-sales word go first, then rows whose Brreg e-mail is on the
//      business's own domain; that domain is the first host tried.
//
// The result per candidate is then stamped klar / dublett / uten_nettside by
// the existing pre-screen (services/discovery-candidate-screen.ts, source
// "brreg") and served by GET /admin/discovery/ready-candidates.
//
// Nothing here writes `agents`, `agent_knowledge` or any review queue, and
// nothing is registered or sent. A Brreg e-mail address is stored only for
// the duplicate check and its domain as a website hint; it is never served.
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
import { brregActivityText, directSalesWord } from "./brreg-direct-sales";
import { isFreeMailDomain, isHostedPlatformHost, registrableDomain } from "./claim-domain-rule";
import {
  findRfbWebsiteForUnregisteredCandidate,
  rfbWdExistingWebsiteHosts,
  rfbWebsiteHostExclusionReason,
  type RfbWdFallbackCounters,
  type RfbWdUnregisteredSearchOutcome,
} from "../routes/admin-rfb-website-discovery";

type Db = ReturnType<typeof getDb>;

/**
 * Codes where few units sell food directly (grain, vegetables, eggs, mixed
 * livestock, other food processing and shops, mail order). Read only for the
 * units whose own text or name says so. Measured on the full register
 * 2026-12-25: 347 of 28 955 active units.
 */
export const BRREG_DISCOVERY_DIRECT_SALES_ONLY_CODES: readonly string[] = [
  "10.390",
  "10.520",
  "10.890",
  "47.210",
  "47.230",
  "01.250",
  "01.240",
  "01.471",
  "01.479",
  "01.481",
  "01.130",
  "01.190",
  "47.780",
  "01.420",
  "01.110",
];

/**
 * The two very large livestock codes (24 000 units). A new unit is stored only
 * with a sign that it can become a profile: a direct-sales word, a usable
 * Brreg `hjemmeside` or an e-mail on its own domain. Rows already stored stay.
 */
export const BRREG_DISCOVERY_SIGNAL_CODES: readonly string[] = ["01.451", "01.410"];

/**
 * The 13 food NACE codes (lokal-agent-discovery.md Step 2 item 1): food and
 * drink processing, the food shops and the farm codes. Also the list of what
 * counts as a food business when a unit is registered from Brønnøysund alone
 * (routes/admin-agents.ts, services/profile-request-register.ts), so codes the
 * harvest reads with a filter do not belong here.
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

/**
 * Brønnøysund serves the first 10 000 hits by name and no more. Three farm
 * codes have more (25.12.2026: 12 043, 13 170 and 10 799), so the businesses
 * from «St» to «Å» were never read. An entry with this mark reads the same code
 * from the end of the alphabet, as far as the first round did not reach.
 */
export const BRREG_DISCOVERY_TAIL = " Å-A";

/**
 * What the nightly harvest reads, in order: the food codes without a filter,
 * then the direct-sales-only codes, the two large livestock codes last. The
 * stored cursor is an index into this list: after a change the harvest goes on
 * at the same index, and every code is reached within one round.
 */
export const BRREG_DISCOVERY_HARVEST_CODES: readonly string[] = [
  ...BRREG_DISCOVERY_NACE_CODES.filter((c) => !BRREG_DISCOVERY_SIGNAL_CODES.includes(c)),
  ...BRREG_DISCOVERY_DIRECT_SALES_ONLY_CODES,
  ...BRREG_DISCOVERY_SIGNAL_CODES,
  // Last, so the positions stored in the cursor keep their meaning.
  ...["01.110", "01.451", "01.410"].map((c) => `${c}${BRREG_DISCOVERY_TAIL}`),
];

/** Units per Brreg page (the API's own maximum is far above). */
export const BRREG_DISCOVERY_PAGE_SIZE = 100;
/** Brreg serves at most 10 000 hits per query: 100 pages of 100. Also the cursor's page slots per code. */
export const BRREG_DISCOVERY_MAX_PAGES_PER_CODE = 100;
/** Per-request timeout for one Brreg page. */
export const BRREG_DISCOVERY_PAGE_TIMEOUT_MS = 15_000;
/** Pause between two Brreg pages (polite, sequential). */
export const BRREG_DISCOVERY_PAGE_PAUSE_MS = 250;
/**
 * Default pages per night (env RFB_ENRICHMENT_CAP_BRREG_DISCOVERY_PAGES).
 * 15 pages ≈ 6 weeks for a round over all codes (5 took about 10 weeks for
 * the 13 first codes alone).
 */
export const BRREG_DISCOVERY_PAGES_NIGHTLY_CAP = 15;
/** Default searches per night (env RFB_ENRICHMENT_CAP_BRREG_WEBSITE_SEARCH). */
export const BRREG_WEBSITE_SEARCH_NIGHTLY_CAP = 40;
/** Default minutes the search step may take (env RFB_ENRICHMENT_BRREG_WEBSITE_SEARCH_MAX_MINUTES). */
export const BRREG_WEBSITE_SEARCH_MAX_MINUTES_DEFAULT = 5;
/** Per-row time budget for one search (tier 1 hosts + one Brave search + their hosts). */
export const BRREG_WS_PER_ROW_MS = 30_000;
export const BRREG_WS_RETRY_NOT_FOUND_DAYS = 60;
export const BRREG_WS_RETRY_ERROR_DAYS = 7;

export type BrregWebsiteSearchStatus = "not_needed" | "pending" | "found" | "not_found" | "error";

/** search_priority: which rows the website search takes first. NULL = not set yet (rows stored before 2026-12-25). */
export const BRREG_WS_PRIORITY_DIRECT_SALES = 2;
export const BRREG_WS_PRIORITY_OWN_DOMAIN = 1;
export const BRREG_WS_PRIORITY_NONE = 0;
/** Rows without a search_priority that one run fills in. */
export const BRREG_WS_PRIORITY_BACKFILL_PER_RUN = 20_000;

/**
 * The domain of a Brreg e-mail address when it can be the business's own site:
 * not free mail or an internet provider, not a platform, not a social or
 * directory host. Only a hint for where to look; the page must still show the
 * org.nr, or the name and the place.
 */
export function ownDomainFromBrregEmail(email: string | null): string | null {
  const m = /^[^@\s]+@([a-z0-9æøå.-]+\.[a-z]{2,})$/i.exec((email ?? "").trim());
  if (!m) return null;
  const host = m[1].toLowerCase().replace(/^www\./, "");
  const reg = registrableDomain(host);
  if (!reg || isFreeMailDomain(host) || isHostedPlatformHost(host) || rfbWebsiteHostExclusionReason(reg)) return null;
  return reg;
}

function searchPriority(directSales: string | null, email: string | null): number {
  if (directSales) return BRREG_WS_PRIORITY_DIRECT_SALES;
  return ownDomainFromBrregEmail(email) ? BRREG_WS_PRIORITY_OWN_DOMAIN : BRREG_WS_PRIORITY_NONE;
}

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
      last_seen_at TEXT NOT NULL,
      activity_text TEXT,
      direct_sales TEXT,
      search_priority INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_brreg_discovery_candidates_pending
      ON brreg_discovery_candidates (website_search_status, first_seen_at, orgnr);
    CREATE INDEX IF NOT EXISTS idx_brreg_discovery_candidates_searched
      ON brreg_discovery_candidates (website_search_status, searched_at);
  `);
  // Tables created before 2026-12-25 lack the last three columns.
  const have = new Set((db.prepare(`PRAGMA table_info(brreg_discovery_candidates)`).all() as Array<{ name: string }>).map((c) => c.name));
  if (!have.has("activity_text")) db.exec(`ALTER TABLE brreg_discovery_candidates ADD COLUMN activity_text TEXT`);
  if (!have.has("direct_sales")) db.exec(`ALTER TABLE brreg_discovery_candidates ADD COLUMN direct_sales TEXT`);
  if (!have.has("search_priority")) db.exec(`ALTER TABLE brreg_discovery_candidates ADD COLUMN search_priority INTEGER`);
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_brreg_discovery_candidates_priority
      ON brreg_discovery_candidates (website_search_status, search_priority, first_seen_at, orgnr);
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

export function decodeBrregDiscoveryCursor(n: number, codeCount: number = BRREG_DISCOVERY_HARVEST_CODES.length): BrregDiscoveryCursor {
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
  aktivitet?: unknown;
  vedtektsfestetFormaal?: unknown;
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
  /** New units under a filtered code without the sign that code asks for. */
  skipped_no_signal: number;
  /** Units stored or updated whose own text or name shows direct food sales. */
  with_direct_sales: number;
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
): "dead" | "wholesale" | "blocklisted" | "no_signal" | "new" | "updated" | "invalid" {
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
  const activity = brregActivityText(e);
  const directSales = directSalesWord(activity, navn);
  const priority = searchPriority(directSales, email);

  const prev = db
    .prepare(`SELECT brreg_hjemmeside, brreg_email, website_search_status, search_priority FROM brreg_discovery_candidates WHERE orgnr = ?`)
    .get(orgnr) as
    | { brreg_hjemmeside: string | null; brreg_email: string | null; website_search_status: BrregWebsiteSearchStatus; search_priority: number | null }
    | undefined;
  if (!prev) {
    if (BRREG_DISCOVERY_DIRECT_SALES_ONLY_CODES.includes(harvestCode) && !directSales) return "no_signal";
    if (BRREG_DISCOVERY_SIGNAL_CODES.includes(harvestCode) && !usable && priority === BRREG_WS_PRIORITY_NONE) return "no_signal";
    db.prepare(
      `INSERT INTO brreg_discovery_candidates
         (orgnr, name, brreg_navn, poststed, kommune, kommunenummer, nace_code, harvest_nace, brreg_hjemmeside, brreg_email,
          website_search_status, first_seen_at, last_seen_at, activity_text, direct_sales, search_priority)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(orgnr, name, navn, poststed, kommune, kommunenummer, nace, harvestCode, hjemmeside, email, usable ? "not_needed" : "pending", nowIso, nowIso,
      activity, directSales, priority);
    return "new";
  }
  let status = prev.website_search_status;
  const prevUsable = usableBrregHjemmeside(prev.brreg_hjemmeside);
  if (usable && usable !== prevUsable) status = "not_needed";
  else if (!usable && status === "not_needed") status = "pending";
  // Searched without a result before this e-mail domain could be tried: search again.
  const domain = ownDomainFromBrregEmail(email);
  if (status === "not_found" && domain && (prev.search_priority === null || domain !== ownDomainFromBrregEmail(prev.brreg_email))) status = "pending";
  db.prepare(
    `UPDATE brreg_discovery_candidates
        SET name = ?, brreg_navn = ?, poststed = ?, kommune = ?, kommunenummer = ?, nace_code = ?,
            brreg_hjemmeside = ?, brreg_email = ?, website_search_status = ?, last_seen_at = ?,
            activity_text = ?, direct_sales = ?, search_priority = ?
      WHERE orgnr = ?`,
  ).run(name, navn, poststed, kommune, kommunenummer, nace, hjemmeside, email, status, nowIso, activity, directSales, priority, orgnr);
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
  const codes = opts.codes ?? BRREG_DISCOVERY_HARVEST_CODES;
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
    skipped_no_signal: 0,
    with_direct_sales: 0,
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
      const tail = codes[cur.code_idx].endsWith(BRREG_DISCOVERY_TAIL);
      const code = tail ? codes[cur.code_idx].slice(0, -BRREG_DISCOVERY_TAIL.length) : codes[cur.code_idx];
      const url =
        `${BRREG_BASE_URL}${BRREG_SEARCH_PATH}?naeringskode=${encodeURIComponent(code)}&size=${BRREG_DISCOVERY_PAGE_SIZE}&page=${cur.page}` +
        (tail ? "&sort=navn,desc" : "");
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
        Number.isFinite(totalPagesRaw) && totalPagesRaw > 0
          ? // From the end of the alphabet only as far as the round from the start did not reach.
            Math.max(1, Math.floor(totalPagesRaw) - (tail ? BRREG_DISCOVERY_MAX_PAGES_PER_CODE : 0))
          : 1,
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
          else if (r === "no_signal") out.skipped_no_signal++;
          else if (r === "new") out.stored_new++;
          else if (r === "updated") out.updated++;
          if ((r === "dead" || r === "wholesale" || r === "blocklisted") && had) out.removed++;
          if ((r === "new" || r === "updated") && usableBrregHjemmeside(str(e.hjemmeside))) out.with_hjemmeside++;
          if ((r === "new" || r === "updated") && directSalesWord(brregActivityText(e), str(e.navn))) out.with_direct_sales++;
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

type SearchRow = {
  orgnr: string;
  name: string;
  poststed: string | null;
  kommune: string | null;
  brreg_email: string | null;
  first_seen_at: string;
  searched_at: string | null;
};

/**
 * Sets search_priority on rows stored before the column existed, from the name
 * and the stored e-mail (the activity text comes with the next harvest). A
 * not_found row with an own e-mail domain goes back to pending: that domain
 * was never tried. Returns how many rows were set.
 */
export async function fillMissingSearchPriority(db: Db, limit: number = BRREG_WS_PRIORITY_BACKFILL_PER_RUN): Promise<number> {
  const select = db.prepare(
    `SELECT orgnr, brreg_navn, brreg_email, activity_text, direct_sales FROM brreg_discovery_candidates
      WHERE search_priority IS NULL LIMIT ?`,
  );
  const update = db.prepare(
    `UPDATE brreg_discovery_candidates
        SET search_priority = ?, direct_sales = ?,
            website_search_status = CASE WHEN website_search_status = 'not_found' AND ? = 1 THEN 'pending' ELSE website_search_status END
      WHERE orgnr = ?`,
  );
  let done = 0;
  while (done < limit) {
    const rows = select.all(Math.min(500, limit - done)) as Array<{
      orgnr: string; brreg_navn: string; brreg_email: string | null; activity_text: string | null; direct_sales: string | null;
    }>;
    if (rows.length === 0) break;
    db.transaction(() => {
      for (const r of rows) {
        const direct = r.direct_sales ?? directSalesWord(r.activity_text, r.brreg_navn);
        update.run(searchPriority(direct, r.brreg_email), direct, ownDomainFromBrregEmail(r.brreg_email) ? 1 : 0, r.orgnr);
      }
    })();
    done += rows.length;
    await yieldToEventLoop();
  }
  return done;
}

/**
 * The rows the search takes tonight, up to `cap`: never searched first — by
 * search_priority (direct-sales word, then own e-mail domain, then the rest),
 * oldest first_seen within each — then not_found / error rows past their retry window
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
  const cols = `orgnr, name, poststed, kommune, brreg_email, first_seen_at, searched_at`;

  // 1. never searched, one priority at a time, oldest first_seen first (index _priority). `IS` also matches
  //    a NULL priority (a row the backfill did not reach), taken last.
  const pendingFirst = db.prepare(
    `SELECT ${cols} FROM brreg_discovery_candidates
      WHERE website_search_status = 'pending' AND search_priority IS ?
      ORDER BY first_seen_at ASC, orgnr ASC LIMIT ?`,
  );
  const pendingNext = db.prepare(
    `SELECT ${cols} FROM brreg_discovery_candidates
      WHERE website_search_status = 'pending' AND search_priority IS ? AND (first_seen_at, orgnr) > (?, ?)
      ORDER BY first_seen_at ASC, orgnr ASC LIMIT ?`,
  );
  for (const priority of [BRREG_WS_PRIORITY_DIRECT_SALES, BRREG_WS_PRIORITY_OWN_DOMAIN, BRREG_WS_PRIORITY_NONE, null]) {
    let batch = pendingFirst.all(priority, BRREG_WS_SELECT_BATCH) as SearchRow[];
    while (batch.length > 0 && out.length < cap) {
      take(batch);
      if (batch.length < BRREG_WS_SELECT_BATCH) break;
      const last = batch[batch.length - 1];
      await yieldToEventLoop();
      batch = pendingNext.all(priority, last.first_seen_at, last.orgnr, BRREG_WS_SELECT_BATCH) as SearchRow[];
    }
    if (out.length >= cap) break;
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
  target: { name: string; orgNr: string | null; kommune: string | null; poststed: string | null; hintHosts?: readonly string[] },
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
 * `hjemmeside`, in the order of selectBrregWebsiteSearchRows. Skips rows whose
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
    await fillMissingSearchPriority(db);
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
      const mailDomain = ownDomainFromBrregEmail(r.brreg_email);
      let res: RfbWdUnregisteredSearchOutcome;
      try {
        res = await finder(
          { name: r.name, orgNr: r.orgnr, kommune: r.kommune, poststed: r.poststed, hintHosts: mailDomain ? [mailDomain] : [] },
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
