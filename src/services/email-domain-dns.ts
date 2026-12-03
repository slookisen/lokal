// ─── email-domain-dns.ts ────────────────────────────────────────────────────
// The one DNS classifier for "can this e-mail domain receive mail?". Moved
// verbatim out of routes/admin-agents-contact-email-dns-check.ts (which still
// re-exports extractDomain / classifyDomain / DnsResolverSeam) so the outreach
// pre-send hold (services/outreach-dns-hold.ts, dev-request
// 2026-11-29-resend-hendelsespuls-og-dmarc-kilde-per-rad point 9) reuses the
// same rules instead of a second classifier.
//
//   1. resolveMx(domain). Non-empty -> live via "mx" (unless every record is a
//      null MX "." and the caller asked for RFC 7505 semantics — see below).
//   2. Empty MX, or MX throws ENODATA/ENOTFOUND -> fall back to resolve4, then
//      resolve6. Either non-empty -> live via "a_aaaa".
//   3. All three empty/ENODATA/ENOTFOUND -> dead ("none"). `dead_reason` says
//      whether the name itself does not exist (any step answered ENOTFOUND,
//      i.e. NXDOMAIN) or exists without any mail host ("no_mail_host").
//   4. ANY other error (ETIMEOUT, ESERVFAIL, ECONNREFUSED, an unexpected
//      throw) at any step -> "unknown", NEVER "dead". A transient network
//      blip must never be treated as a confirmed-dead domain.

import * as dns from "dns";

export interface DnsResolverSeam {
  resolveMx(hostname: string): Promise<unknown[]>;
  resolve4(hostname: string): Promise<string[]>;
  resolve6(hostname: string): Promise<string[]>;
}

/** Production resolver: the real `dns.promises`. */
export const realDnsResolver: DnsResolverSeam = {
  resolveMx: (hostname: string) => dns.promises.resolveMx(hostname),
  resolve4: (hostname: string) => dns.promises.resolve4(hostname),
  resolve6: (hostname: string) => dns.promises.resolve6(hostname),
};

/**
 * Domain part of an email, lowercased/trimmed. Returns null (not "") when
 * there's no '@' or an empty domain, so callers can tell "invalid" apart from
 * a domain that happens to classify as dead.
 */
export function extractDomain(rawEmail: string | null | undefined): string | null {
  const email = (rawEmail ?? "").trim();
  const at = email.indexOf("@");
  if (at === -1) return null;
  const domain = email.slice(at + 1).trim().toLowerCase();
  return domain.length > 0 ? domain : null;
}

/**
 * True for the two DNS "this name/record genuinely doesn't exist" codes.
 * Everything else (ETIMEOUT, ESERVFAIL, ECONNREFUSED, ...) is ambiguous and
 * must NOT be treated as proof of a dead domain.
 */
export function isNoRecordError(e: unknown): boolean {
  const code = (e as { code?: string } | null | undefined)?.code;
  return code === "ENODATA" || code === "ENOTFOUND";
}

function isNxdomainError(e: unknown): boolean {
  return (e as { code?: string } | null | undefined)?.code === "ENOTFOUND";
}

export function errorDetail(e: unknown): string {
  const err = e as { code?: string; message?: string } | null | undefined;
  return err?.code || err?.message || String(e);
}

export type DnsDeadReason = "nxdomain" | "no_mail_host" | "null_mx";

export type DnsClassification =
  | { outcome: "live"; method: "mx" | "a_aaaa" }
  | { outcome: "dead"; method: "none"; dead_reason: DnsDeadReason }
  | { outcome: "unknown"; detail: string };

/** True when every MX record is the RFC 7505 null MX (exchange "" or "."). */
function isNullMxOnly(mx: unknown[]): boolean {
  return (
    mx.length > 0 &&
    mx.every((r) => {
      const ex = (r as { exchange?: unknown } | null | undefined)?.exchange;
      return typeof ex === "string" && (ex.trim() === "" || ex.trim() === ".");
    })
  );
}

/**
 * Classifies ONE domain. MX first; empty/ENODATA/ENOTFOUND falls back to
 * A then AAAA; all-empty/ENODATA/ENOTFOUND is "dead". Any other error at any
 * step short-circuits to "unknown" immediately (fail-closed — see header).
 *
 * `opts.nullMxIsDead` (default false, which keeps the admin DNS-check route's
 * behaviour unchanged): a domain whose only MX is the null MX "." publishes
 * that it accepts no mail (RFC 7505) → dead with dead_reason "null_mx".
 */
export async function classifyDomain(
  domain: string,
  resolver: DnsResolverSeam,
  opts: { nullMxIsDead?: boolean } = {},
): Promise<DnsClassification> {
  let nxdomain = false;
  try {
    const mx = await resolver.resolveMx(domain);
    if (Array.isArray(mx) && mx.length > 0) {
      if (opts.nullMxIsDead && isNullMxOnly(mx)) {
        return { outcome: "dead", method: "none", dead_reason: "null_mx" };
      }
      return { outcome: "live", method: "mx" };
    }
    // Empty MX -> fall through to A/AAAA.
  } catch (e: unknown) {
    if (!isNoRecordError(e)) {
      return { outcome: "unknown", detail: errorDetail(e) };
    }
    if (isNxdomainError(e)) nxdomain = true;
    // ENODATA/ENOTFOUND -> fall through to A/AAAA.
  }

  try {
    const a4 = await resolver.resolve4(domain);
    if (Array.isArray(a4) && a4.length > 0) {
      return { outcome: "live", method: "a_aaaa" };
    }
  } catch (e: unknown) {
    if (!isNoRecordError(e)) {
      return { outcome: "unknown", detail: errorDetail(e) };
    }
    if (isNxdomainError(e)) nxdomain = true;
  }

  try {
    const a6 = await resolver.resolve6(domain);
    if (Array.isArray(a6) && a6.length > 0) {
      return { outcome: "live", method: "a_aaaa" };
    }
  } catch (e: unknown) {
    if (!isNoRecordError(e)) {
      return { outcome: "unknown", detail: errorDetail(e) };
    }
    if (isNxdomainError(e)) nxdomain = true;
  }

  return { outcome: "dead", method: "none", dead_reason: nxdomain ? "nxdomain" : "no_mail_host" };
}
