// ─── Admin: DB Table-Size Diagnostic (read-only) ────────────────
//
// GET /admin/db/table-sizes
//
// Filed 2026-07-03 as Step 1 of dev-requests/2026-06-30-platform-housekeeping-audit.md:
// prod SQLite DB is 476.2MB, growing ~4.7MB/day, ~5 days from a 500MB
// threshold. The existing page-view retention job finds 0 rows to prune at
// any window, so the bloat is NOT page-views — the real consumer is
// unidentified. This endpoint answers "what is actually big" so a pruning
// decision can be made with data instead of guesses.
//
// Strictly read-only / additive: SELECT-only against sqlite_master and the
// SQLite built-in `dbstat` virtual table. No DELETE/DROP/ALTER anywhere in
// this file — diagnostic only.
//
// Auth follows the same convention as admin-runs.ts: X-Admin-Key header,
// checked against ADMIN_KEY (falling back to ANALYTICS_ADMIN_KEY).
//
// ─── The scan never runs on the main thread ──────────────────────
// (dev-request 2026-12-24-tabellstorrelser-uten-aa-fryse-serveren, A2A)
// The `dbstat` scan and the COUNT(*)s stopped every host for 7.7–22.2 s when
// they ran here. They now run in the off-thread stats worker's own
// "diagnostics" lane (services/offthread-stats.ts):
//   1. A result is cached for TABLE_SIZES_CACHE_TTL_MS (default 5 min).
//   2. At most one scan at a time: a call during a scan waits for that scan.
//   3. A call waits at most TABLE_SIZES_MAX_WAIT_MS (default 30 s, below the
//      proxy's idle limit), then gets 202 { status: "computing" }. The scan
//      goes on; ask again and the result comes from the cache.
//   4. When the worker cannot be used for a file DB (OFFTHREAD_STATS_DISABLED=1,
//      or not in WAL mode) the answer is 503. There is no main-thread fallback.
//      Only an in-memory DB (tests), which no other thread can open, is
//      computed here.
//   5. The file is marked as being read during the scan, so a TRUNCATE
//      checkpoint on the main thread does not wait for it (db-read-lock.ts).

import { Router, Request, Response } from "express";
import { getDb } from "../database/init";
import { markDbBeingRead } from "../services/db-read-lock";
import { offThreadStatsEnvUsable, runStatsTaskOffThread } from "../services/offthread-stats";
import { computeTableSizes, type TableSizesPayload } from "../services/table-sizes-compute";

const router = Router();

function getAdminKey(): string {
  return process.env.ADMIN_KEY || process.env.ANALYTICS_ADMIN_KEY || "";
}

function requireAdmin(req: Request, res: Response): boolean {
  const expected = getAdminKey();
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

const DEFAULT_CACHE_TTL_MS = 5 * 60 * 1000; // 5 min
const DEFAULT_MAX_WAIT_MS = 30_000;
/**
 * Only to catch a hung worker. Generous: a running scan cannot be interrupted,
 * so giving up early would let the next call start a second one beside it.
 */
const SCAN_TIMEOUT_MS = 20 * 60_000;

function envMs(name: string, fallback: number): number {
  const raw = process.env[name];
  const parsed = raw !== undefined && raw !== "" ? Number(raw) : NaN;
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

/** The scan cannot run off the main thread here, so it does not run at all. */
class OffThreadUnavailableError extends Error {}

// ─── Module-level cache + in-flight de-dup state ─────────────────
let _cache: { value: TableSizesPayload; expires: number } | null = null;
let _inFlight: Promise<TableSizesPayload> | null = null;

/**
 * Test-only: reset cache/in-flight state. Production code never calls this.
 */
export function __resetTableSizesCacheForTesting(): void {
  _cache = null;
  _inFlight = null;
}

async function computeFresh(): Promise<TableSizesPayload> {
  const db = getDb();
  if (db.memory) return computeTableSizes(db);
  if (!offThreadStatsEnvUsable(db)) {
    throw new OffThreadUnavailableError("The off-thread worker is unavailable; the scan does not run on the main thread");
  }
  const release = markDbBeingRead(db.name);
  try {
    return await runStatsTaskOffThread<TableSizesPayload>(db.name, { kind: "tableSizes" }, SCAN_TIMEOUT_MS);
  } finally {
    release();
  }
}

// Single entry point for handlers: cache hit -> instant, no scan. Cache
// miss + nothing in flight -> starts (and caches) one fresh computation.
// Cache miss + already in flight -> awaits and shares that same computation
// instead of starting a second one.
function getTableSizes(): Promise<{ payload: TableSizesPayload; cached: boolean }> {
  const now = Date.now();
  if (_cache && now < _cache.expires) {
    return Promise.resolve({ payload: _cache.value, cached: true });
  }

  if (_inFlight) {
    return _inFlight.then((payload) => ({ payload, cached: false }));
  }

  const ttlMs = envMs("TABLE_SIZES_CACHE_TTL_MS", DEFAULT_CACHE_TTL_MS);
  const promise = computeFresh().then((payload) => {
    _cache = { value: payload, expires: Date.now() + ttlMs };
    return payload;
  });
  _inFlight = promise;
  // Always clear in-flight state once settled (success or failure) so the
  // next request can retry. Both branches are handled here (rather than
  // .finally) so this internal bookkeeping branch never becomes an
  // unhandled rejection — the real rejection still propagates to callers
  // via the `promise.then(...)` returned below.
  promise.then(
    () => {
      _inFlight = null;
    },
    () => {
      _inFlight = null;
    },
  );

  return promise.then((payload) => ({ payload, cached: false }));
}

// ─── GET /table-sizes ─────────────────────────────────────────
router.get("/table-sizes", (req: Request, res: Response) => {
  if (!requireAdmin(req, res)) return;

  let answered = false;
  const waitTimer = setTimeout(() => {
    answered = true;
    res.status(202).json({
      status: "computing",
      detail: "The scan is still running off the main thread. Ask again in a minute.",
    });
  }, envMs("TABLE_SIZES_MAX_WAIT_MS", DEFAULT_MAX_WAIT_MS));

  getTableSizes()
    .then(({ payload, cached }) => {
      clearTimeout(waitTimer);
      if (!answered) res.json({ ...payload, cached });
    })
    .catch((err: any) => {
      clearTimeout(waitTimer);
      if (answered) {
        console.error(`[table-sizes] scan failed after the 202 answer: ${err?.message || String(err)}`);
        return;
      }
      // dbstat is a compile-time-optional SQLite virtual table. If this
      // particular better-sqlite3 build somehow lacks it, fail loud with a
      // clear message instead of crashing the process.
      res.status(err instanceof OffThreadUnavailableError ? 503 : 500).json({
        error: "Table-size diagnostic failed",
        detail: err?.message || String(err),
      });
    });
});

export default router;
