/**
 * email-text-redact.ts — dev-request
 * 2026-09-09-epost-eksponering-skjerming-mot-masseinnhosting, slice S-A6a
 * («fritekst»).
 *
 * The e-mail reveal guard (services/email-reveal-guard.ts) leaves a
 * profile's e-mail field out when a client is over the per-IP limit, is
 * CCBot, has no IP or is trap-blocked, and the contact-form-only flag
 * (services/contact-form-only.ts) leaves it out always. A profile's free
 * text (dental om_oss, RFB description / about, gårdssalg about / visit /
 * opening-hours text) can carry the same address in prose, so the callers
 * that withhold the e-mail field run that free text through
 * redactEmailsInText as well. Clients that get the e-mail, and every client
 * while the host's switches are off, get the free text unchanged — the
 * callers do not call this then.
 *
 * Scope (kept simple on purpose): plain RFC-ish addresses (`post@gard.no`,
 * Unicode letters allowed, as in `ola@gård.no`) and `mailto:` links (with
 * any `?subject=…` query). Obfuscations («post (at) gard.no», «post@gard dot
 * no», HTML entities) are not handled. A filename like `logo@2x.png` also
 * looks like an address and is replaced; in profile prose that is rare and
 * only ever happens for a client whose e-mail is withheld.
 *
 * Each address is replaced by EMAIL_TEXT_PLACEHOLDER rather than removed, so
 * a sentence like «Kontakt oss på post@gard.no for bestilling» still reads
 * («Kontakt oss på (e-post skjult) for bestilling») instead of leaving
 * «på  for». The placeholder has no character HTML, JSON-LD or vCard
 * escaping changes; callers redact the raw text and escape afterwards, as
 * before.
 *
 * Pure: no I/O, no logging. A text without an address is returned as the
 * same value, and withEmailsRedactedIn returns the same object when nothing
 * changed.
 */

/** What an address in free text is replaced with. */
export const EMAIL_TEXT_PLACEHOLDER = "(e-post skjult)";

// local@domain.tld — the TLD is letters only (2+), so «kl. 10@11.30» and
// version strings do not match. Unicode letters and digits in both parts.
const ADDRESS = String.raw`[\p{L}\p{N}._%+-]+@[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)*\.\p{L}{2,}`;
// A `mailto:` link (and its `?subject=…` query) goes as a whole. A bare
// address may only start where a local part starts (the lookbehind), so a
// text without «@» is scanned once and nothing is retried quadratically.
const EMAIL_IN_TEXT_RE = new RegExp(
  String.raw`mailto:(?:\/\/)?${ADDRESS}(?:\?[^\s"'<>]*)?|(?<![\p{L}\p{N}._%+-])${ADDRESS}`,
  "giu"
);

/** Whether `text` holds an e-mail address (or a mailto: link). */
export function containsEmailAddress(text: unknown): boolean {
  if (typeof text !== "string" || !text.includes("@")) return false;
  EMAIL_IN_TEXT_RE.lastIndex = 0;
  const found = EMAIL_IN_TEXT_RE.test(text);
  EMAIL_IN_TEXT_RE.lastIndex = 0;
  return found;
}

/**
 * `text` with every e-mail address and mailto: link replaced by
 * EMAIL_TEXT_PLACEHOLDER. Anything that is not a non-empty string (null,
 * undefined, a number) and a text without an address come back as given.
 */
export function redactEmailsInText<T>(text: T): T {
  if (typeof text !== "string" || !text.includes("@")) return text;
  const out = text.replace(EMAIL_IN_TEXT_RE, EMAIL_TEXT_PLACEHOLDER);
  return (out === text ? text : out) as T;
}

/**
 * A shallow copy of `obj` with the string values of `keys` redacted, or
 * `obj` itself when none of them held an address (so an untouched answer
 * stays the same object). Keys keep their place; absent keys stay absent.
 */
export function withEmailsRedactedIn<T extends object>(obj: T, keys: readonly string[]): T {
  if (!obj || typeof obj !== "object") return obj;
  let copy: Record<string, unknown> | null = null;
  for (const key of keys) {
    if (!Object.prototype.hasOwnProperty.call(obj, key)) continue;
    const value = (obj as Record<string, unknown>)[key];
    const redacted = redactEmailsInText(value);
    if (redacted === value) continue;
    copy ??= { ...(obj as Record<string, unknown>) };
    copy[key] = redacted;
  }
  return (copy ?? obj) as T;
}
