// ─── outreach-dns-hold.ts ───────────────────────────────────────────────────
// dev-request 2026-11-29-resend-hendelsespuls-og-dmarc-kilde-per-rad, point 9:
// «DNS-sjekk før sending. Utsendingsjobbene sender ikke til en adresse der
// domenet ikke finnes eller ikke kan ta imot e-post. Mottakeren holdes og
// telles i kjøringens claims med grunn.»
//
// One checker per run (createOutreachDnsCheck). Before a recipient is mailed,
// the send job asks check(email). The domain is classified with the shared
// classifier (services/email-domain-dns.ts, the same rules as POST
// /admin/agents/contact-email-dns-check) and the answer is cached per domain
// for the rest of the run.
//
// Held ONLY on a definitive answer:
//   • domain_not_found — the name does not exist (NXDOMAIN),
//   • no_mail_host     — the name exists but has no MX and no A/AAAA,
//   • null_mx          — the only MX is the RFC 7505 null MX ".".
// Anything else — timeout, SERVFAIL, refused, an unexpected throw — fails
// OPEN: the recipient is sent to as before, and the domain is counted as
// `unknown` in the run's claims. Every lookup is bounded (DNS_LOOKUP_TIMEOUT_MS
// per call), so a slow resolver costs at most ~3×timeout per new domain.
//
// The hold is per run: nothing is persisted (no email_bounces, no blocklist,
// no expired-hold row, no profile change). The next run checks again, so a
// domain that comes back is mailed again. Behind OUTREACH_DNS_PRECHECK_ENABLED
// (code default OFF; `0` in testmiljo.env; not in fly.toml) — the same choice
// as other send-path changes (RFB_THIN_PROFILE_TEXT_ENABLED). With the flag
// off the send jobs and their claims are unchanged.
//
// Wired into: runRfbMarketingDaily (services/rfb-marketing-daily.ts, claim
// kind rfb_marketing_dns_hold), runGardssalgOutreachDaily and POST
// /admin/gardssalg-outreach-pilot-send (routes/opplevelser.ts, claim kind
// gardssalg_outreach_dns_hold; skipped rows carry reason dns_hold:<reason>).

import {
  classifyDomain,
  extractDomain,
  realDnsResolver,
  type DnsClassification,
  type DnsResolverSeam,
} from "./email-domain-dns";

export const OUTREACH_DNS_PRECHECK_FLAG = "OUTREACH_DNS_PRECHECK_ENABLED";
export const DNS_LOOKUP_TIMEOUT_MS = 3000;
/** Prefix of the skip reason on a held row: `dns_hold:domain_not_found` etc. */
export const DNS_HOLD_REASON_PREFIX = "dns_hold:";
const LIST_MAX = 100;

export type OutreachDnsHoldReason = "domain_not_found" | "no_mail_host" | "null_mx";

export function isOutreachDnsPrecheckEnabled(): boolean {
  const v = String(process.env[OUTREACH_DNS_PRECHECK_FLAG] ?? "").trim().toLowerCase();
  return v === "1" || v === "true" || v === "on";
}

// ── Injectable resolver seam (tests only) ───────────────────────────────────
let resolverOverrideForTesting: DnsResolverSeam | null = null;

/** Test-only. Pass null/undefined to restore the real `dns.promises` resolver. */
export function __setOutreachDnsResolverForTesting(resolver?: DnsResolverSeam | null): void {
  resolverOverrideForTesting = resolver ?? null;
}

export type OutreachDnsVerdict =
  | { held: true; domain: string; reason: OutreachDnsHoldReason }
  | { held: false; domain: string | null; outcome: "live" | "unknown" | "no_domain"; detail?: string };

export interface OutreachDnsHoldEntry {
  /** agent_id (RFB) or provider_id (Opplevagent). */
  id: string;
  domain: string;
  reason: OutreachDnsHoldReason;
}

export interface OutreachDnsHoldSummary {
  enabled: true;
  held: number;
  by_reason: Record<OutreachDnsHoldReason, number>;
  held_rows: OutreachDnsHoldEntry[];
  /** Domains whose lookup failed transiently — sent to as before (fail open). */
  unknown: number;
  unknown_domains: Array<{ domain: string; detail: string }>;
  domains_looked_up: number;
  cache_hits: number;
  truncated: boolean;
}

export interface OutreachDnsCheck {
  /** Classifies the recipient's domain (cached per domain for this run). Never throws. */
  check(email: string | null | undefined): Promise<OutreachDnsVerdict>;
  /** Record a held recipient against the run's tally (the caller knows the id). */
  recordHeld(id: string, verdict: Extract<OutreachDnsVerdict, { held: true }>): void;
  summary(): OutreachDnsHoldSummary;
}

function holdReasonOf(c: Extract<DnsClassification, { outcome: "dead" }>): OutreachDnsHoldReason {
  if (c.dead_reason === "nxdomain") return "domain_not_found";
  if (c.dead_reason === "null_mx") return "null_mx";
  return "no_mail_host";
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(Object.assign(new Error(`dns lookup timed out after ${ms}ms`), { code: "ETIMEOUT" })), ms);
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

function boundedResolver(base: DnsResolverSeam, ms: number): DnsResolverSeam {
  return {
    resolveMx: (h) => withTimeout(Promise.resolve().then(() => base.resolveMx(h)), ms),
    resolve4: (h) => withTimeout(Promise.resolve().then(() => base.resolve4(h)), ms),
    resolve6: (h) => withTimeout(Promise.resolve().then(() => base.resolve6(h)), ms),
  };
}

export function createOutreachDnsCheck(opts: { resolver?: DnsResolverSeam; timeoutMs?: number } = {}): OutreachDnsCheck {
  const resolver = boundedResolver(
    opts.resolver ?? resolverOverrideForTesting ?? realDnsResolver,
    opts.timeoutMs ?? DNS_LOOKUP_TIMEOUT_MS,
  );
  const cache = new Map<string, Promise<DnsClassification>>();
  const heldRows: OutreachDnsHoldEntry[] = [];
  const byReason: Record<OutreachDnsHoldReason, number> = { domain_not_found: 0, no_mail_host: 0, null_mx: 0 };
  const unknownDomains = new Map<string, string>();
  let cacheHits = 0;

  return {
    async check(email) {
      const domain = extractDomain(email);
      if (!domain) return { held: false, domain: null, outcome: "no_domain" };
      let pending = cache.get(domain);
      if (pending) {
        cacheHits += 1;
      } else {
        pending = classifyDomain(domain, resolver, { nullMxIsDead: true }).catch(
          (e: unknown): DnsClassification => ({ outcome: "unknown", detail: String((e as { code?: string })?.code ?? e) }),
        );
        cache.set(domain, pending);
      }
      const c = await pending;
      if (c.outcome === "dead") return { held: true, domain, reason: holdReasonOf(c) };
      if (c.outcome === "unknown") {
        unknownDomains.set(domain, c.detail);
        return { held: false, domain, outcome: "unknown", detail: c.detail };
      }
      return { held: false, domain, outcome: "live" };
    },
    recordHeld(id, verdict) {
      byReason[verdict.reason] += 1;
      heldRows.push({ id, domain: verdict.domain, reason: verdict.reason });
    },
    summary() {
      const unknown = [...unknownDomains.entries()].map(([domain, detail]) => ({ domain, detail }));
      return {
        enabled: true,
        held: heldRows.length,
        by_reason: { ...byReason },
        held_rows: heldRows.slice(0, LIST_MAX),
        unknown: unknown.length,
        unknown_domains: unknown.slice(0, LIST_MAX),
        domains_looked_up: cache.size,
        cache_hits: cacheHits,
        truncated: heldRows.length > LIST_MAX || unknown.length > LIST_MAX,
      };
    },
  };
}
