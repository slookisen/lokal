// ─── Product import: fetch at takeover + one-time batch for existing owners ──
//
// dev-request 2026-11-29-rfb-varer-klare-ved-forste-innlogging, slice 1
// (spec points 2, 3, 4, 6; no owner-facing text, no card).
//
// When an RFB owner claim is approved (self-service code, auto-assessment or
// admin approval) and the profile has a stored website, ONE background fetch
// is started for the profile — the same fetch the owner would start herself
// (startOwnerFetch, LLM layer included, robots.txt, 8 pages, 100 items, the
// 2-concurrent cap). It stages 'pending' suggestions in
// product_import_candidates and NOWHERE else (never products, never
// agent_knowledge), is marked campaign 'owner-prefetch' and does not count
// against the owner's 3-per-day limit (ownerFetchesToday).
//
// Fire-and-forget: scheduleTakeoverPrefetch() does one env read and returns;
// everything else runs on a later tick inside try/catch, so the claim approval
// can neither wait for nor fail because of the fetch. Flag off = nothing.
//
// Flag PRODUCT_PREFETCH_OWNER_ENABLED ("1"/"true"; default OFF). Access also
// follows the `product_import` owner-feature tier: an owner for whom
// productImportEnabledFor() is false gets nothing. A later slice (the card)
// gets its own flag, so this one switches only the fetch (points 2 and 3).
//
// The outreach pre-fetch for un-owned profiles (outreach-prepare.ts) is not
// touched: it still runs without the LLM layer.

import { getDb } from "../../database/init";
import { OUTREACH_FRESH_DAYS } from "./outreach-landing";
import {
  currentProductsOf, productImportEnabledFor, profileWebsite, readCurrentList, runningOwnerFetchPromises,
  siteDomain, startOwnerFetch, type StartFetchResult,
} from "./owner-import";

export const PRODUCT_PREFETCH_OWNER_FLAG = "PRODUCT_PREFETCH_OWNER_ENABLED";
/** Hard max owners started per admin call. */
export const PREFETCH_BATCH_MAX = 25;
const DAY_MS = 86_400_000;

/** Flag: "1"/"true" turns the takeover fetch and the admin batch on. Anything else = off. PURE. */
export function productPrefetchOwnerEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const v = env[PRODUCT_PREFETCH_OWNER_FLAG];
  return v === "1" || v === "true";
}

/** The fetch is on for this owner: the flag AND the `product_import` flag/tier. */
export function productPrefetchOwnerEnabledFor(agentId: string | null | undefined, env: NodeJS.ProcessEnv = process.env): boolean {
  return productPrefetchOwnerEnabled(env) && !!agentId && productImportEnabledFor(agentId, env);
}

const sqlTs = (ms: number): string => new Date(ms).toISOString().slice(0, 19).replace("T", " ");

/** True when the profile has suggestions younger than OUTREACH_FRESH_DAYS (a campaign list, or an earlier owner/takeover fetch). */
export function hasFreshSuggestions(agentId: string, nowMs: number = Date.now()): boolean {
  const since = sqlTs(nowMs - OUTREACH_FRESH_DAYS * DAY_MS);
  return !!getDb()
    .prepare(
      `SELECT 1 FROM product_import_runs r
        WHERE r.agent_id = ? AND r.created_at >= ?
          AND ((r.mode = 'outreach_prepare' AND EXISTS (SELECT 1 FROM product_import_candidates c WHERE c.run_id = r.id AND c.status = 'eligible'))
            OR (r.mode = 'owner_fetch' AND (r.status = 'running'
                OR EXISTS (SELECT 1 FROM product_import_candidates c WHERE c.run_id = r.id AND c.status = 'pending'))))
        LIMIT 1`,
    )
    .get(agentId, since);
}

/** True when the profile has any unhandled suggestion, however old. */
export function hasPendingSuggestions(agentId: string): boolean {
  return !!getDb()
    .prepare(
      `SELECT 1 FROM product_import_candidates c JOIN product_import_runs r ON r.id = c.run_id
        WHERE c.agent_id = ? AND ((r.mode = 'owner_fetch' AND c.status = 'pending') OR (r.mode = 'outreach_prepare' AND c.status = 'eligible'))
        LIMIT 1`,
    )
    .get(agentId);
}

// ── Queue ───────────────────────────────────────────────────────────────────

export interface PrefetchDeps {
  /** Test seam: replaces startOwnerFetch. */
  start?: (agentId: string) => StartFetchResult;
}
let testDeps: PrefetchDeps | null = null;
export function __setPrefetchDepsForTesting(d: PrefetchDeps | null): void {
  testDeps = d;
}

const queue: string[] = [];
const queued = new Set<string>();
let pump: Promise<void> | null = null;
/** Test-only: resolves when everything scheduled so far has been started. */
export async function __awaitPrefetchQueueForTesting(): Promise<void> {
  // The schedule runs on a later tick; let it enqueue first.
  await new Promise<void>((r) => setImmediate(r));
  await new Promise<void>((r) => setImmediate(r));
  while (pump) await pump;
}

/**
 * N1 (review of #1686): the claim approval may be rolled back by an outer
 * transaction (claim-action-link.ts, claim-merge-approve.ts) after the fetch was
 * scheduled. So the job re-checks, when it actually runs, that the profile still
 * has a verified owner claim. READ-ONLY.
 */
export function ownerClaimStillVerified(agentId: string): boolean {
  return !!getDb().prepare(`SELECT 1 FROM agent_claims WHERE agent_id = ? AND status = 'verified' LIMIT 1`).get(agentId);
}

function startOne(agentId: string): StartFetchResult {
  return testDeps?.start ? testDeps.start(agentId) : startOwnerFetch(agentId, undefined, { prefetch: true });
}

async function runPump(): Promise<void> {
  while (queue.length > 0) {
    const agentId = queue[0]!;
    let r: StartFetchResult;
    try {
      if (!ownerClaimStillVerified(agentId)) {
        console.log(`[prefetch] skipped ${agentId}: owner claim is no longer verified`);
        queue.shift(); queued.delete(agentId);
        continue;
      }
      r = startOne(agentId);
    } catch (err) {
      console.error(`[prefetch] start failed for ${agentId}:`, err instanceof Error ? err.message : "error");
      queue.shift(); queued.delete(agentId);
      continue;
    }
    if (!r.ok && r.error === "busy") {
      // The 2-concurrent cap: wait for a running fetch to end, then retry the same profile.
      const running = runningOwnerFetchPromises();
      if (running.length === 0) { queue.shift(); queued.delete(agentId); continue; }
      await Promise.race(running.map((p) => p.catch(() => undefined)));
      continue;
    }
    queue.shift(); queued.delete(agentId);
    if (!r.ok) console.log(`[prefetch] not started for ${agentId}: ${r.error}`);
  }
}

function enqueue(agentIds: string[]): void {
  for (const id of agentIds) {
    if (queued.has(id)) continue;
    queued.add(id);
    queue.push(id);
  }
  if (!pump && queue.length > 0) {
    pump = runPump()
      .catch((err) => console.error("[prefetch] queue failed:", err instanceof Error ? err.message : "error"))
      .finally(() => { pump = null; });
  }
}

// ── Takeover (spec point 2) ─────────────────────────────────────────────────

/**
 * Called after an owner claim was granted. Never throws, never waits: with the
 * flag off it returns after one env read; otherwise the checks and the fetch
 * run on a later tick, inside try/catch.
 */
export function scheduleTakeoverPrefetch(agentId: string, nowMs: () => number = Date.now): void {
  try {
    if (!productPrefetchOwnerEnabled()) return;
    setImmediate(() => {
      try {
        if (!productPrefetchOwnerEnabledFor(agentId)) return;
        if (!profileWebsite(agentId)) return;
        if (hasFreshSuggestions(agentId, nowMs())) return;
        enqueue([agentId]);
      } catch (err) {
        console.error(`[prefetch] takeover scheduling failed for ${agentId}:`, err instanceof Error ? err.message : "error");
      }
    });
  } catch (err) {
    console.error(`[prefetch] takeover scheduling failed for ${agentId}:`, err instanceof Error ? err.message : "error");
  }
}

// ── One-time batch for existing owners (spec point 3) ───────────────────────

export type PrefetchSkipReason =
  | "not_allowed" | "umbrella" | "no_website" | "has_confirmed_products" | "has_pending_suggestions" | "fresh_suggestions";

export interface PrefetchPlan {
  eligible: Array<{ agentId: string; domain: string }>;
  skipped: Array<{ agentId: string; domain: string; reason: PrefetchSkipReason }>;
}

/** READ-ONLY: which verified owners the batch would fetch for, and why the others are skipped. */
export function planOwnerPrefetch(nowMs: number = Date.now()): PrefetchPlan {
  const rows = getDb()
    .prepare(
      `SELECT a.id AS id, a.umbrella_type AS umbrella
         FROM agents a
        WHERE COALESCE(a.vertical_id, 'rfb') = 'rfb' AND a.is_active = 1
          AND EXISTS (SELECT 1 FROM agent_claims c WHERE c.agent_id = a.id AND c.status = 'verified')
        ORDER BY a.id`,
    )
    .all() as Array<{ id: string; umbrella: string | null }>;
  const plan: PrefetchPlan = { eligible: [], skipped: [] };
  for (const r of rows) {
    const website = profileWebsite(r.id);
    const domain = website ? siteDomain(website) : "";
    const skip = (reason: PrefetchSkipReason) => plan.skipped.push({ agentId: r.id, domain, reason });
    if (!productPrefetchOwnerEnabledFor(r.id)) skip("not_allowed");
    else if (r.umbrella) skip("umbrella");
    else if (!website) skip("no_website");
    else if (currentProductsOf(readCurrentList(r.id)).length > 0) skip("has_confirmed_products");
    else if (hasPendingSuggestions(r.id)) skip("has_pending_suggestions");
    else if (hasFreshSuggestions(r.id, nowMs)) skip("fresh_suggestions");
    else plan.eligible.push({ agentId: r.id, domain });
  }
  return plan;
}

/** Parse the admin body: dry_run defaults to true (only an explicit `false` writes), limit 1..PREFETCH_BATCH_MAX. PURE. */
export function parsePrefetchInput(body: unknown): { ok: true; dryRun: boolean; limit: number } | { ok: false; error: string; message: string } {
  const b = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
  if (b.dry_run !== undefined && typeof b.dry_run !== "boolean") {
    return { ok: false, error: "invalid_dry_run", message: "dry_run må være true eller false" };
  }
  let limit = PREFETCH_BATCH_MAX;
  if (b.limit !== undefined) {
    if (typeof b.limit !== "number" || !Number.isInteger(b.limit) || b.limit < 1) {
      return { ok: false, error: "invalid_limit", message: `limit må være et heltall fra 1 til ${PREFETCH_BATCH_MAX}` };
    }
    limit = Math.min(b.limit, PREFETCH_BATCH_MAX);
  }
  return { ok: true, dryRun: b.dry_run !== false, limit };
}

/** Plan, and with dryRun false queue the first `limit` eligible owners (the queue respects the 2-concurrent cap). */
export function runOwnerPrefetchBatch(opts: { dryRun: boolean; limit: number; nowMs?: number }) {
  const plan = planOwnerPrefetch(opts.nowMs);
  const batch = plan.eligible.slice(0, opts.limit);
  if (!opts.dryRun && batch.length > 0) enqueue(batch.map((b) => b.agentId));
  return {
    dry_run: opts.dryRun,
    limit: opts.limit,
    counts: {
      eligible: plan.eligible.length,
      skipped: plan.skipped.length,
      in_this_batch: batch.length,
      queued: opts.dryRun ? 0 : batch.length,
    },
    batch,
    eligible: plan.eligible,
    skipped: plan.skipped,
  };
}
