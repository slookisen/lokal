// ─── Recipient policy for COLD outreach ───────────────────────────────────────
//
// dev-request 2026-10-08-mottakerpolicy-alle-adresser (Daniel live 2026-10-08:
// «A, la alle adresser slippe gjennom»): cold outreach goes to EVERY well-formed
// address, personal addresses and free-mail domains included — small producers
// often use their own mailbox. Only malformed or empty input is held back.
//
// This replaces the "strict" mode of dev-request 2026-10-06-mottakerpolicy-
// kald-utsending-mfl-15 (lokal#997: general role addresses only). The
// classifier below is kept unchanged, now for REPORTING only: the dry runs
// count what kind of address each selected recipient has
// (countRecipientAddressTypes), so reply rates can be compared per type later.
//
// Pure: no I/O, no env. The mode is a constant in code (no secret needed).
// Used by every cold-send selection/send path (RFB gate + daily job,
// gårdssalg/opplevagent eligibility + send). Transactional mail (account,
// booking, service notifications, replies to people who wrote to us) never
// goes through this module. All other suppressions (cooldown, opt-out,
// bounces, blocklist, cross-platform) live elsewhere and are unaffected.

/** "all_valid": every well-formed address may receive cold outreach. */
export const RECIPIENT_POLICY_MODE = "all_valid" as const;

/**
 * Reason string for the existing `personal_address` suppressed_counts bucket
 * and skip rows. The key is kept so the response contract does not change;
 * under "all_valid" it is only produced for a malformed or empty address.
 */
export const PERSONAL_ADDRESS_REASON = "personal_address";

/**
 * Local parts (before the @) accepted as a general/role address. Exact match
 * after lower-casing — «post.ola» or «info2» are NOT matched (fail-closed).
 */
export const GENERAL_ROLE_LOCAL_PARTS: ReadonlySet<string> = new Set([
  "post",
  "firmapost",
  "postmottak",
  "kontakt",
  "kontor",
  "info",
  "informasjon",
  "epost",
  "e-post",
  "mail",
  "contact",
  "office",
  "salg",
  "bestilling",
  "bestillinger",
  "booking",
  "reservasjon",
  "kundeservice",
  "order",
]);

/** Free-mail / consumer-ISP domains: a mailbox there is a private person's. */
export const FREE_MAIL_DOMAINS: ReadonlySet<string> = new Set([
  "gmail.com",
  "googlemail.com",
  "hotmail.com",
  "hotmail.no",
  "hotmail.co.uk",
  "outlook.com",
  "outlook.no",
  "live.com",
  "live.no",
  "msn.com",
  "yahoo.com",
  "yahoo.no",
  "icloud.com",
  "me.com",
  "mac.com",
  "aol.com",
  "gmx.com",
  "gmx.net",
  "mail.com",
  "proton.me",
  "protonmail.com",
  "yandex.com",
  "online.no",
  "broadpark.no",
  "c2i.net",
  "getmail.no",
  "start.no",
  "frisurf.no",
  "lyse.net",
  "altibox.no",
  "tele2.no",
  "chello.no",
  "bbnett.no",
]);

export interface RecipientClassification {
  general: boolean;
  /** Short machine-readable reason (stable strings, safe to log/report). */
  reason: RecipientAddressType;
}

/** The address types the classifier tells apart (stable strings). */
export type RecipientAddressType =
  | "general_role_address"
  | "personal_local_part"
  | "free_mail_domain"
  | "malformed_or_empty";

const SIMPLE_EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/**
 * What kind of address is this? `general: true` only when the local part is in
 * GENERAL_ROLE_LOCAL_PARTS AND the domain is not a free-mail domain. Reporting
 * only since 2026-10-08 — isColdRecipientAllowed no longer filters on it.
 */
export function classifyRecipientAddress(email: unknown): RecipientClassification {
  if (typeof email !== "string") return { general: false, reason: "malformed_or_empty" };
  const addr = email.trim().toLowerCase();
  if (!addr || !SIMPLE_EMAIL.test(addr) || addr.split("@").length !== 2) {
    return { general: false, reason: "malformed_or_empty" };
  }
  const [local, domainRaw] = addr.split("@");
  const domain = domainRaw.replace(/\.$/, "");
  if (FREE_MAIL_DOMAINS.has(domain)) return { general: false, reason: "free_mail_domain" };
  if (!GENERAL_ROLE_LOCAL_PARTS.has(local)) return { general: false, reason: "personal_local_part" };
  return { general: true, reason: "general_role_address" };
}

/**
 * The helper every cold-send path calls: true = this recipient may receive cold
 * outreach. Under "all_valid" that is every well-formed address; only a
 * malformed or empty one is held back.
 */
export function isColdRecipientAllowed(email: unknown): boolean {
  return classifyRecipientAddress(email).reason !== "malformed_or_empty";
}

/**
 * Count the address types of a set of recipients — reporting only, never a
 * filter. Used by the dry runs so the share of general / personal / free-mail
 * recipients is visible per run.
 */
export function countRecipientAddressTypes(emails: Iterable<unknown>): Record<RecipientAddressType, number> {
  const counts: Record<RecipientAddressType, number> = {
    general_role_address: 0,
    personal_local_part: 0,
    free_mail_domain: 0,
    malformed_or_empty: 0,
  };
  for (const e of emails) counts[classifyRecipientAddress(e).reason]++;
  return counts;
}

// ─── S6: hold cold outreach to Microsoft-hosted recipients ────────────────────
//
// dev-request 2026-12-05-utsending-havner-i-soppelpost-hos-microsoft, S6
// (owner's choice C, 2026-12-06): cold outreach lands in junk at Microsoft, so
// it resumes only to recipients NOT hosted at Microsoft. A recipient is
// Microsoft when
//   • the domain is one of Microsoft's own consumer domains (hotmail.*,
//     outlook.*, live.*, msn.com, windowslive.com) → bucket "private"; or
//   • the domain's MX points to Microsoft (*.mail.protection.outlook.com,
//     *.olc.protection.outlook.com, *.mx.microsoft) → bucket "m365".
// When MX could not be read, the recipient is held too ("mx_unknown") and
// retried the next run — on purpose the opposite of the DNS pre-check
// (outreach-dns-hold.ts), which fails open.
//
// Known limitation: a business with a filter in front of Microsoft 365
// (Proofpoint, Mimecast and the like) publishes the filter's MX, not
// Microsoft's, and is NOT caught.
//
// The functions here are pure (no I/O). The MX lookup, its 30-day cache and
// the per-lane switch live in services/outreach-microsoft-hold.ts; every cold
// send path asks that checker right after isColdRecipientAllowed.

/** Exact Microsoft consumer domains outside the hotmail/outlook/live brands. */
const MICROSOFT_CONSUMER_EXACT: ReadonlySet<string> = new Set(["msn.com", "windowslive.com"]);
/** First label of Microsoft's consumer brand domains: hotmail.*, outlook.*, live.*. */
const MICROSOFT_CONSUMER_BRANDS: ReadonlySet<string> = new Set(["hotmail", "outlook", "live"]);

function normaliseDomain(domain: unknown): string {
  return typeof domain === "string" ? domain.trim().toLowerCase().replace(/\.$/, "") : "";
}

/**
 * True for a Microsoft consumer domain: msn.com, windowslive.com, or
 * hotmail/outlook/live followed by a TLD (`live.no`, `hotmail.com`) or a
 * two-part country suffix (`hotmail.co.uk`, `outlook.com.au`). A deeper name
 * such as `live.gard.no` is somebody else's domain and does not match.
 */
export function isMicrosoftConsumerDomain(domain: unknown): boolean {
  const d = normaliseDomain(domain);
  if (!d) return false;
  if (MICROSOFT_CONSUMER_EXACT.has(d)) return true;
  const labels = d.split(".");
  if (!MICROSOFT_CONSUMER_BRANDS.has(labels[0])) return false;
  const rest = labels.slice(1);
  if (rest.length === 1) return rest[0].length >= 2;
  if (rest.length === 2) return rest[0].length >= 2 && rest[0].length <= 3 && rest[1].length === 2;
  return false;
}

/** True when an MX host is Microsoft's (Exchange Online / Outlook.com / the new mx.microsoft). */
export function isMicrosoftMxHost(host: unknown): boolean {
  const h = normaliseDomain(host);
  return (
    h.endsWith(".mail.protection.outlook.com") ||
    h.endsWith(".olc.protection.outlook.com") ||
    h.endsWith(".mx.microsoft")
  );
}

/** Who receives a domain's mail, by its MX records. "none": no usable MX. */
export type MxProvider = "microsoft" | "other" | "none";

/**
 * Classify a domain's MX answer (records as returned by dns.resolveMx, or bare
 * host strings). Any Microsoft host → "microsoft"; an empty answer or only the
 * RFC 7505 null MX "." → "none"; otherwise "other".
 */
export function classifyMxProvider(records: readonly unknown[]): MxProvider {
  const hosts = records
    .map((r) => (typeof r === "string" ? r : (r as { exchange?: unknown } | null | undefined)?.exchange))
    .map(normaliseDomain)
    .filter((h) => h !== "" && h !== ".");
  if (hosts.length === 0) return "none";
  return hosts.some(isMicrosoftMxHost) ? "microsoft" : "other";
}

/** Why a recipient is held: private Microsoft address, Microsoft 365, or MX unreadable. */
export type MicrosoftHoldBucket = "private" | "m365" | "mx_unknown";

/**
 * The hold decision. `mx` is the domain's provider (from the cache or a fresh
 * lookup), "unknown" when MX could not be read, or null when it was not looked
 * up. Consumer domains are decided without MX. Returns null when the recipient
 * may be sent to (as before S6). A malformed address returns null here — the
 * recipient policy above already holds it.
 */
export function microsoftHoldBucket(email: unknown, mx: MxProvider | "unknown" | null): MicrosoftHoldBucket | null {
  if (!isColdRecipientAllowed(email)) return null;
  const domain = normaliseDomain(String(email).split("@")[1]);
  if (isMicrosoftConsumerDomain(domain)) return "private";
  if (mx === "microsoft") return "m365";
  if (mx === "other" || mx === "none") return null;
  return "mx_unknown";
}
