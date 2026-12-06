// ─── outreach-microsoft-hold.ts ─────────────────────────────────────────────
// dev-request 2026-12-05-utsending-havner-i-soppelpost-hos-microsoft, S6:
// hold cold outreach to Microsoft-hosted recipients. The rule itself is pure
// and lives next to the recipient policy (services/recipient-policy.ts,
// microsoftHoldBucket); this module is the I/O around it:
//
//   • MX lookup per domain (consumer domains such as hotmail.* need none),
//     bounded by MX_LOOKUP_TIMEOUT_MS;
//   • the answer (domain, provider, checked_at) is cached in
//     outreach_mx_provider_cache (main db, database/init.ts) for
//     MX_CACHE_TTL_DAYS. Only a definitive answer is cached; a failed lookup
//     (timeout, SERVFAIL, …) holds the recipient for this run as
//     "mx_unknown" and is retried the next run. The cache is written only by
//     a checker created with `persist: true` (real send runs) — dry runs and
//     the read-only gate/prep routes read it but leave no trace;
//   • a per-run tally for the dry runs, reports and run envelopes:
//     held_microsoft {private, m365} and held_mx_unknown.
//
// Difference from outreach-dns-hold.ts (point 9, behind
// OUTREACH_DNS_PRECHECK_ENABLED): there a failed lookup lets the recipient
// through; here it is held, on purpose. This hold does NOT depend on that env
// flag: it is switched per lane from admin (`microsoft_hold` next to `paused`
// in /admin/rfb-marketing-lane and /api/opplevelser/admin/gardssalg-outreach-
// lane), default ON — also when the lane row or column is absent.
//
// A held recipient is not used up: the callers hold it before any
// reservation, CRM row, touch or cooldown, so it is a candidate again the
// next run. Transactional mail, replies, seed/control copies and
// POST /admin/crm/compose never call this module.
//
// Wired into the send paths: runRfbMarketingDaily (services/rfb-marketing-
// daily.ts — right after the gate computeOutreachCandidates selects and the
// recipient policy passes a candidate, before refresh/reservation);
// computeGardssalgOutreachDailyPrep (via ...WithMicrosoftHold) used by
// runGardssalgOutreachDaily and GET .../gardssalg-outreach-daily-prep,
// POST .../gardssalg-outreach-pilot-send, and the send-time backstop in
// sendGardssalgOutreachToEligibleProvider (routes/opplevelser.ts). The
// read-only report routes GET /admin/outreach-candidates and GET
// .../gardssalg-outreach-candidates send nothing (the routines are
// report-only) and are left as they were.

import type Database from "better-sqlite3";
import { extractDomain, type DnsResolverSeam } from "./email-domain-dns";
import {
  classifyMxProvider,
  isMicrosoftConsumerDomain,
  microsoftHoldBucket,
  type MicrosoftHoldBucket,
  type MxProvider,
} from "./recipient-policy";
import * as dns from "dns";

export const MICROSOFT_HOLD_REASON_PREFIX = "microsoft_hold:";
export const MX_CACHE_TTL_DAYS = 30;
export const MX_LOOKUP_TIMEOUT_MS = 3000;
const PREFETCH_CONCURRENCY = 8;
const LIST_MAX = 100;
const DAY_MS = 86_400_000;

export type MxResolverSeam = Pick<DnsResolverSeam, "resolveMx">;

const realMxResolver: MxResolverSeam = { resolveMx: (h: string) => dns.promises.resolveMx(h) };

// ── Injectable resolver seam (tests only) ───────────────────────────────────
let resolverOverrideForTesting: MxResolverSeam | null = null;

/**
 * Test-only. Pass null/undefined to restore the real `dns.promises` resolver.
 * Returns the previous override so a test can put it back (tests/test.ts
 * installs a hermetic default for the whole suite).
 */
export function __setOutreachMxResolverForTesting(resolver?: MxResolverSeam | null): MxResolverSeam | null {
  const prev = resolverOverrideForTesting;
  resolverOverrideForTesting = resolver ?? null;
  return prev;
}

export type MicrosoftHoldVerdict =
  | { held: true; domain: string; bucket: MicrosoftHoldBucket }
  | { held: false; domain: string | null; provider: MxProvider | null };

export interface MicrosoftHoldEntry {
  /** agent_id (RFB) or provider_id (Opplevagent). */
  id: string;
  domain: string;
  bucket: MicrosoftHoldBucket;
}

export interface MicrosoftHoldSummary {
  enabled: true;
  held: number;
  held_microsoft: { private: number; m365: number };
  held_mx_unknown: number;
  held_rows: MicrosoftHoldEntry[];
  /** Domains resolved this run by a live MX lookup. */
  domains_looked_up: number;
  /** Domains answered from the 30-day cache. */
  cache_hits: number;
  truncated: boolean;
}

/** What a report shows for the hold: the tally, or that the lane switched it off. */
export type MicrosoftHoldReport = MicrosoftHoldSummary | { enabled: false };

export interface MicrosoftHoldCheck {
  /** Decide for one recipient (looks MX up when needed). Never throws. */
  check(email: string | null | undefined): Promise<MicrosoftHoldVerdict>;
  /** Decide without I/O beyond the cache table; undefined when an MX lookup is still needed. */
  peek(email: string | null | undefined): MicrosoftHoldVerdict | undefined;
  /** Look up (bounded concurrency) every domain among `emails` that peek() cannot answer. */
  prefetch(emails: Iterable<string | null | undefined>): Promise<void>;
  /** Count a held recipient against the run's tally (the caller knows the id). */
  recordHeld(id: string, verdict: Extract<MicrosoftHoldVerdict, { held: true }>): void;
  summary(): MicrosoftHoldSummary;
}

type CacheDb = Pick<Database.Database, "prepare">;

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(Object.assign(new Error(`mx lookup timed out after ${ms}ms`), { code: "ETIMEOUT" })), ms);
    p.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e) => {
        clearTimeout(timer);
        reject(e);
      },
    );
  });
}

/**
 * One MX lookup. ENODATA/ENOTFOUND (no MX / no such name) are definitive
 * "none" answers; any other failure is "unknown" (held, not cached).
 */
export async function lookupMxProvider(domain: string, resolver: MxResolverSeam, timeoutMs: number): Promise<MxProvider | "unknown"> {
  try {
    const mx = await withTimeout(Promise.resolve().then(() => resolver.resolveMx(domain)), timeoutMs);
    return classifyMxProvider(Array.isArray(mx) ? mx : []);
  } catch (e: unknown) {
    const code = (e as { code?: string } | null | undefined)?.code;
    if (code === "ENODATA" || code === "ENOTFOUND") return "none";
    return "unknown";
  }
}

export function createMicrosoftHoldCheck(opts: {
  /** Main db (outreach_mx_provider_cache). null = no cache (lookups only). */
  db: CacheDb | null;
  /** Write definitive answers to the cache (real send runs only). */
  persist: boolean;
  resolver?: MxResolverSeam;
  timeoutMs?: number;
  now?: () => Date;
}): MicrosoftHoldCheck {
  const resolver = opts.resolver ?? resolverOverrideForTesting ?? realMxResolver;
  const timeoutMs = opts.timeoutMs ?? MX_LOOKUP_TIMEOUT_MS;
  const now = opts.now ?? (() => new Date());
  // Per-run memo: definitive providers and "unknown" (an unknown is not
  // retried inside the same run, so one run gives one answer per domain).
  const memo = new Map<string, MxProvider | "unknown">();
  const inflight = new Map<string, Promise<MxProvider | "unknown">>();
  const heldRows: MicrosoftHoldEntry[] = [];
  const counts = { private: 0, m365: 0, mx_unknown: 0 };
  let lookedUp = 0;
  let cacheHits = 0;

  const readCache = (domain: string): MxProvider | null => {
    if (!opts.db) return null;
    try {
      const row = opts.db
        .prepare(`SELECT provider, checked_at FROM outreach_mx_provider_cache WHERE domain = ?`)
        .get(domain) as { provider: string; checked_at: string } | undefined;
      if (!row) return null;
      const at = Date.parse(row.checked_at);
      if (!Number.isFinite(at) || now().getTime() - at >= MX_CACHE_TTL_DAYS * DAY_MS) return null;
      if (row.provider === "microsoft" || row.provider === "other" || row.provider === "none") return row.provider;
      return null;
    } catch {
      return null; // table missing / unreadable → look up
    }
  };

  const writeCache = (domain: string, provider: MxProvider): void => {
    if (!opts.db || !opts.persist) return;
    try {
      opts.db
        .prepare(
          `INSERT INTO outreach_mx_provider_cache (domain, provider, checked_at) VALUES (?, ?, ?)
           ON CONFLICT(domain) DO UPDATE SET provider = excluded.provider, checked_at = excluded.checked_at`,
        )
        .run(domain, provider, now().toISOString());
    } catch (err) {
      console.warn(`[outreach-microsoft-hold] cache write failed for ${domain}: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const verdictOf = (email: string, domain: string, mx: MxProvider | "unknown" | null): MicrosoftHoldVerdict => {
    const bucket = microsoftHoldBucket(email, mx);
    if (bucket) return { held: true, domain, bucket };
    return { held: false, domain, provider: mx === "unknown" ? null : mx };
  };

  /** Known answer for a domain without a live lookup, or undefined. */
  const known = (domain: string): MxProvider | "unknown" | undefined => {
    const m = memo.get(domain);
    if (m !== undefined) return m;
    const cached = readCache(domain);
    if (cached) {
      cacheHits += 1;
      memo.set(domain, cached);
      return cached;
    }
    return undefined;
  };

  const resolve = (domain: string): Promise<MxProvider | "unknown"> => {
    const k = known(domain);
    if (k !== undefined) return Promise.resolve(k);
    let p = inflight.get(domain);
    if (!p) {
      p = lookupMxProvider(domain, resolver, timeoutMs).then((provider) => {
        lookedUp += 1;
        memo.set(domain, provider);
        inflight.delete(domain);
        if (provider !== "unknown") writeCache(domain, provider);
        return provider;
      });
      inflight.set(domain, p);
    }
    return p;
  };

  const peek = (email: string | null | undefined): MicrosoftHoldVerdict | undefined => {
    const domain = extractDomain(email);
    if (!domain) return { held: false, domain: null, provider: null };
    const e = String(email).trim().toLowerCase();
    if (isMicrosoftConsumerDomain(domain)) return verdictOf(e, domain, null);
    const k = known(domain);
    return k === undefined ? undefined : verdictOf(e, domain, k);
  };

  return {
    peek,
    async check(email) {
      const fast = peek(email);
      if (fast) return fast;
      const domain = extractDomain(email) as string;
      const mx = await resolve(domain);
      return verdictOf(String(email).trim().toLowerCase(), domain, mx);
    },
    async prefetch(emails) {
      const domains = new Set<string>();
      for (const e of emails) {
        if (peek(e) === undefined) domains.add(extractDomain(e) as string);
      }
      const queue = [...domains];
      const worker = async (): Promise<void> => {
        for (let d = queue.shift(); d !== undefined; d = queue.shift()) await resolve(d);
      };
      await Promise.all(Array.from({ length: Math.min(PREFETCH_CONCURRENCY, queue.length) }, worker));
    },
    recordHeld(id, verdict) {
      counts[verdict.bucket] += 1;
      heldRows.push({ id, domain: verdict.domain, bucket: verdict.bucket });
    },
    summary() {
      return {
        enabled: true,
        held: heldRows.length,
        held_microsoft: { private: counts.private, m365: counts.m365 },
        held_mx_unknown: counts.mx_unknown,
        held_rows: heldRows.slice(0, LIST_MAX),
        domains_looked_up: lookedUp,
        cache_hits: cacheHits,
        truncated: heldRows.length > LIST_MAX,
      };
    },
  };
}

/** Skip-row reason for a held recipient: `microsoft_hold:private|m365|mx_unknown`. */
export function microsoftHoldReason(verdict: Extract<MicrosoftHoldVerdict, { held: true }>): string {
  return `${MICROSOFT_HOLD_REASON_PREFIX}${verdict.bucket}`;
}

/** Lane column value → switch. NULL / absent row = ON (the default). */
export function microsoftHoldFromColumn(v: unknown): boolean {
  return !(v === 0 || v === false);
}
