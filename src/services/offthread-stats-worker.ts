// ─── Off-thread stats worker (worker_threads entry) ─────────────────
// dev-request 2026-09-19-prod-event-loop-stall-mcp-unhealthy (A2A).
//
// Runs the analytics aggregations that used to freeze the main event loop
// (getTrafficStats: 8–23 s per homepage render in prod; /health's COUNT(*):
// ~1.8 s) on its own READ-ONLY better-sqlite3 connection. The DB is in WAL
// mode, so these reads never block the main connection's writes, and the
// main thread stays free to serve every host while they run.
//
// Since serverheng skive 3 (dev-request 2026-10-08) the same script also
// runs the admin-dashboard statistics ("adminStats", admin-stats-compute.ts)
// in a second worker, the "admin" lane (see offthread-stats.ts).
//
// Started by offthread-stats.ts with workerData = { dbPath }. tsx's loader
// hooks do not reach worker threads, so under tsx this .ts file is loaded by
// a small CommonJS bootstrap that registers tsx/cjs first (see ensureWorker
// in offthread-stats.ts). Keep the import graph pure: no database/init,
// nothing with side effects.

import { parentPort, workerData } from "worker_threads";
import Database from "better-sqlite3";
import type { VerticalId } from "./analytics-service";
import { computeTrafficStats } from "./traffic-stats-compute";
import { computePageViewCounts } from "./health-counts-compute";
import { runAdminStatsQuery, type AdminStatsQuery } from "./admin-stats-compute";
import { computeAgentToolCalls } from "./agent-usage-compute";
import { computeAgentStats } from "./agent-stats-compute";
import { computeTableSizes } from "./table-sizes-compute";
import { lowerCurrentThreadPriority } from "./thread-priority";
import { computeHistorySummary, type HistoryItem } from "./traffic-history-compute";
import { computeKpiDay, type KpiDayItem } from "./kpi-daily-compute";

export type StatsTask =
  | { kind: "trafficStats"; vertical?: VerticalId; windowDays: number }
  | { kind: "pageViewCounts"; nowMs: number }
  // Admin-dashboard statistics (admin-stats.ts); runs in the "admin" lane's worker.
  | { kind: "adminStats"; query: AdminStatsQuery; nowMs: number }
  // Public tool-call count for agentplatform.no (agent-usage.ts).
  | { kind: "agentToolCalls"; nowMs: number; windowDays: number }
  // Public per-producer stats behind GET /api/agents/:id/stats (agent-stats.ts);
  // runs in the "public" lane's worker (serverheng skive 6).
  | { kind: "agentStats"; agentId: string; path: string; nowMs: number }
  // One stored traffic-history summary (traffic-history.ts); background lane.
  | { kind: "trafficHistory"; item: HistoryItem; nowMs: number }
  // One day's KPI counts for one site (kpi-store.ts); background lane.
  | { kind: "kpiDay"; item: KpiDayItem; nowMs: number }
  // GET /admin/db/table-sizes (admin-db-table-sizes.ts); "diagnostics" lane.
  | { kind: "tableSizes" };

export interface StatsWorkerRequest {
  id: number;
  task: StatsTask;
}

export type StatsWorkerResponse =
  | { id: number; ok: true; result: unknown }
  | { id: number; ok: false; error: string };

export function runStatsTask(db: Database.Database, task: StatsTask): unknown {
  switch (task.kind) {
    case "trafficStats":
      return computeTrafficStats(db, task.vertical, task.windowDays);
    case "pageViewCounts":
      return computePageViewCounts(db, task.nowMs);
    case "adminStats":
      return runAdminStatsQuery(db, task.query, task.nowMs);
    case "agentToolCalls":
      return computeAgentToolCalls(db, task.nowMs, task.windowDays);
    case "agentStats":
      return computeAgentStats(db, task.agentId, task.path, task.nowMs);
    case "trafficHistory":
      return computeHistorySummary(db, task.item, task.nowMs);
    case "kpiDay":
      return computeKpiDay(db, task.item, task.nowMs);
    case "tableSizes":
      return computeTableSizes(db);
    default:
      throw new Error(`unknown stats task: ${JSON.stringify(task)}`);
  }
}

if (parentPort && workerData && typeof workerData.dbPath === "string") {
  const port = parentPort;
  // Serverheng skive 6: on a 1-vCPU machine this thread competes with the
  // main thread for the same core; a lower priority keeps request handling
  // ahead of background aggregation (Linux nice is per thread).
  lowerCurrentThreadPriority();
  const db = new Database(workerData.dbPath, { readonly: true, fileMustExist: true });
  port.on("message", (req: StatsWorkerRequest) => {
    let res: StatsWorkerResponse;
    try {
      res = { id: req.id, ok: true, result: runStatsTask(db, req.task) };
    } catch (err) {
      res = { id: req.id, ok: false, error: err instanceof Error ? err.message : String(err) };
    }
    port.postMessage(res);
  });
}
