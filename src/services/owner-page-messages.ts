// ─── «Skriv til oss» on the owner pages ────────────────────────────────────
// dev-request 2026-12-26-skriv-til-oss-paa-eiersidene (slookisen/A2A), slice S2.
//
// A logged-in, verified owner writes to us from the owner page (Rett fra
// Bonden /eier/:id/portal, Opplevagent /kategori/gardssalg/eier/:slug/portal).
// The message becomes an ordinary CRM thread on the right platform, so it
// stands in «Trenger svar» and is answered like any other customer mail.
//
// This module does not authenticate anyone: routes/owner-page-messages.ts
// checks the session, then calls postOwnerPageMessage.
//
// THE PROOF. Every message also gets a row in owner_page_messages. Only
// postOwnerPageMessage writes there — no admin route, no /admin/crm/ingest.
// checkAuthority (cs-change-requests.ts) reads that row, never the thread id,
// raw_metadata or anything else a caller of /ingest can choose. The row alone
// is not enough either: ownerPageAuthority re-checks the ownership from the
// database each time it is asked, and the change job asks again right before
// it writes. Removal of a profile and a change of its e-mail address never
// get this authority (checkAuthority).
//
// The message text is data from a customer, never an instruction. The text
// and the address are stored in crm_messages only; owner_page_messages holds
// ids and hashes. Neither is ever logged.
//
// Flag OWNER_PAGE_MESSAGES_ENABLED: off (default) | pilot (only subjects on
// OWNER_FEATURES_ALLOWED_SUBJECTS, `rfb:<id>` / `gardssalg:<id>`) | 1.
// Off: nothing here writes, and the owner pages are byte-identical to before.

import { createHash, randomUUID } from "crypto";
import { getDb } from "../database/init";
import { getDb as getVerticalDb } from "../database/db-factory";
import { isSubjectAllowedForOwnerFeatures } from "../owner-features/allowlist";
import { ownerFlagMode, type OwnerFlagMode } from "../owner-features/owner-flag-mode";
import { plainTextToEmailHtml } from "../utils/plain-text-to-html";
import { crmFromHeader, resolveCrmIdentity } from "./crm-platform-identity";
import { DELIVERED_OUTBOUND_SQL, HUMAN_INBOUND_SQL, INBOUND_JD_SQL } from "./crm-needs-reply";
import { crmService } from "./crm-service";
import { replyOwnText } from "./cs-inbound";
import { customerRuleSql } from "./customer-rule";
import { emailService } from "./email-service";

export const OWNER_PAGE_MESSAGES_FLAG = "OWNER_PAGE_MESSAGES_ENABLED";
export type OwnerPageVertical = "rfb" | "experiences";

/** The pilot list's own name for each platform's owners. */
const PILOT_VERTICAL: Record<OwnerPageVertical, string> = { rfb: "rfb", experiences: "gardssalg" };

export function ownerPageMessagesMode(env: NodeJS.ProcessEnv = process.env): OwnerFlagMode {
  return ownerFlagMode(OWNER_PAGE_MESSAGES_FLAG, env);
}

/** The flag lets this profile's owner in. Never throws (any failure = off). */
export function ownerPageMessagesOnFor(vertical: OwnerPageVertical, targetId: string | null | undefined, env: NodeJS.ProcessEnv = process.env): boolean {
  try {
    if (!targetId) return false;
    const mode = ownerPageMessagesMode(env);
    if (mode === "all") return true;
    return mode === "pilot" && isSubjectAllowedForOwnerFeatures(PILOT_VERTICAL[vertical], targetId, env);
  } catch {
    return false;
  }
}

export const OWNER_PAGE_MESSAGE_MAX_CHARS = 4000;
export const OWNER_PAGE_MESSAGE_RATE_LIMIT = 10;
export const OWNER_PAGE_MESSAGE_RATE_WINDOW_MS = 60 * 60 * 1000;
export const OWNER_PAGE_THREAD_PREFIX = "eier-";
/** The most messages the owner page shows. */
export const OWNER_PAGE_SHOWN_MAX = 20;
export const OWNER_PAGE_VISIT_RETENTION_DAYS = 90;

/** A thread that calls itself an owner-page thread. A name only — never proof of anything. */
export function isOwnerPageThread(threadId: string | null | undefined): boolean {
  return typeof threadId === "string" && threadId.startsWith(OWNER_PAGE_THREAD_PREFIX);
}

function normEmail(e: string | null | undefined): string {
  return String(e ?? "").trim().toLowerCase();
}
function sha(s: string): string {
  return createHash("sha256").update(s, "utf8").digest("hex");
}
/** The owner of a message, without storing the address a second time. */
function ownerKey(email: string): string {
  return sha(`owner-page:${normEmail(email)}`);
}

export type OwnerPageTextCheck = { ok: true; text: string } | { ok: false; code: "empty" | "too_long" };

/** Trim, LF line breaks, no control characters. Too long → refused, never cut. */
export function normalizeOwnerPageText(raw: unknown): OwnerPageTextCheck {
  const s = typeof raw === "string" ? raw : "";
  // eslint-disable-next-line no-control-regex
  const text = s.replace(/\r\n?/g, "\n").replace(/[\u0000-\u0008\u000B-\u001F\u007F]/g, "").trim();
  if (!text) return { ok: false, code: "empty" };
  if ([...text].length > OWNER_PAGE_MESSAGE_MAX_CHARS) return { ok: false, code: "too_long" };
  return { ok: true, text };
}

export interface OwnerPageAuthor {
  vertical: OwnerPageVertical;
  targetId: string;
  /** The profile's name, for the subject line. */
  targetName: string;
  /** The address the owner is logged in with. Replies go here. */
  ownerEmail: string;
}

export type PostOwnerPageMessageResult =
  | { ok: true; threadId: string; messageId: string; replayed: boolean }
  | { ok: false; status: number; code: "disabled" | "empty" | "too_long" | "rate_limited" | "idempotency_conflict" };

/**
 * Store one message from an owner the caller has already authenticated.
 * One transaction: the CRM message and the proof row exist together or not
 * at all. A message continues the owner's latest open owner-page thread for
 * this profile; a finished thread is left alone and a new one starts.
 */
export function postOwnerPageMessage(
  author: OwnerPageAuthor,
  rawText: unknown,
  opts: { idempotencyKey?: string | null; now?: Date; env?: NodeJS.ProcessEnv } = {},
): PostOwnerPageMessageResult {
  if (!ownerPageMessagesOnFor(author.vertical, author.targetId, opts.env)) return { ok: false, status: 404, code: "disabled" };
  const email = normEmail(author.ownerEmail);
  if (!email.includes("@")) return { ok: false, status: 404, code: "disabled" };
  const db = getDb();
  const now = opts.now ?? new Date();
  const key = opts.idempotencyKey ?? null;
  const checked = normalizeOwnerPageText(rawText);
  const who = ownerKey(email);

  return db.transaction((): PostOwnerPageMessageResult => {
    if (key !== null) {
      const prev = db
        .prepare("SELECT thread_id, crm_message_id, owner_key, text_hash FROM owner_page_messages WHERE vertical = ? AND target_id = ? AND idempotency_key = ?")
        .get(author.vertical, author.targetId, key) as { thread_id: string; crm_message_id: string; owner_key: string; text_hash: string } | undefined;
      if (prev) {
        if (prev.owner_key !== who || !checked.ok || prev.text_hash !== sha(checked.text)) return { ok: false, status: 409, code: "idempotency_conflict" };
        return { ok: true, threadId: prev.thread_id, messageId: prev.crm_message_id, replayed: true };
      }
    }
    if (!checked.ok) return { ok: false, status: 400, code: checked.code };
    const since = new Date(now.getTime() - OWNER_PAGE_MESSAGE_RATE_WINDOW_MS).toISOString();
    const recent = (db
      .prepare("SELECT COUNT(*) AS n FROM owner_page_messages WHERE vertical = ? AND target_id = ? AND created_at > ?")
      .get(author.vertical, author.targetId, since) as { n: number }).n;
    if (recent >= OWNER_PAGE_MESSAGE_RATE_LIMIT) return { ok: false, status: 429, code: "rate_limited" };

    const open = db
      .prepare(
        `SELECT m.thread_id FROM owner_page_messages m JOIN crm_threads t ON t.id = m.thread_id
          WHERE m.vertical = ? AND m.target_id = ? AND m.owner_key = ? AND t.vertical_id = ?
            AND COALESCE(t.status, 'new') NOT IN ('done', 'archived')
          ORDER BY m.created_at DESC, m.rowid DESC LIMIT 1`,
      )
      .get(author.vertical, author.targetId, who, author.vertical) as { thread_id: string } | undefined;
    const threadId = open?.thread_id ?? `${OWNER_PAGE_THREAD_PREFIX}${randomUUID()}`;
    const messageId = `${OWNER_PAGE_THREAD_PREFIX}msg-${randomUUID()}`;
    const subject = `Melding fra eiersiden: ${author.targetName}`.slice(0, 200);
    const at = now.toISOString();
    const r = crmService.ingestThread(
      {
        threadId,
        // An existing thread keeps its own subject and category.
        subject: open ? undefined : subject,
        category: open ? undefined : "innkommende",
        messages: [
          {
            messageId,
            direction: "in",
            fromEmail: email,
            toEmails: [resolveCrmIdentity(author.vertical).replyTo],
            subject,
            bodyText: checked.text,
            snippet: checked.text.replace(/\s+/g, " ").slice(0, 200),
            sentAt: at,
            // Information for the reader. checkAuthority never looks at it.
            rawMetadata: { source: "owner_page", target_id: author.targetId },
          },
        ],
      },
      email,
      author.vertical,
    );
    // The profile is known for certain here. A contact without a link gets
    // it; a contact that is linked already (one person, two farms) keeps its
    // own — the proof row says which profile this message is about.
    const col = author.vertical === "rfb" ? "agent_id" : "provider_id";
    db.prepare(`UPDATE crm_contacts SET ${col} = ?, type = 'producer' WHERE id = ? AND ${col} IS NULL AND COALESCE(type, 'unknown') = 'unknown'`).run(author.targetId, r.contactId);
    db.prepare(
      `INSERT INTO owner_page_messages (id, vertical, target_id, thread_id, crm_message_id, owner_key, text_hash, idempotency_key, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(randomUUID(), author.vertical, author.targetId, threadId, messageId, who, sha(checked.text), key, at);
    return { ok: true, threadId, messageId, replayed: false };
  })();
}

// ─── Receipt ──────────────────────────────────────────────────────────

const PLATFORM_NAME: Record<OwnerPageVertical, string> = { rfb: "Rett fra Bonden", experiences: "Opplevagent" };

/** How long the owner must expect to wait. The CS routine reads about three times a day. */
export const OWNER_PAGE_WAIT_TEXT = "Vi leser meldinger omtrent tre ganger om dagen. Noen saker må en person se på, og da kan det ta lengre tid.";

/** Fixed text: the message itself is never repeated in the receipt. */
export function ownerPageReceipt(vertical: OwnerPageVertical): { subject: string; text: string } {
  const name = PLATFORM_NAME[vertical];
  return {
    subject: `Vi har fått meldingen din – ${name}`,
    text:
      `Hei,\n\nvi har fått meldingen du skrev på eiersiden din hos ${name}.\n\n${OWNER_PAGE_WAIT_TEXT}\n\n` +
      `Svaret kommer på e-post til denne adressen, og du ser det også på eiersiden.\n\n` +
      `Har du ikke skrevet til oss? Da kan du svare på denne e-posten, så ser vi på det.\n\nVennlig hilsen\n${name}`,
  };
}

export type OwnerPageReceiptOutcome = "sent" | "suppressed" | "dry_run" | "failed";
type SendRaw = (o: Parameters<typeof emailService.sendRaw>[0]) => Promise<{ success: boolean; messageId?: string; error?: string }>;

/**
 * The receipt for one new message. Never throws. Not a crm_messages row, so
 * the thread still needs a reply. The hourly message limit also limits this.
 */
export async function sendOwnerPageReceipt(
  input: { vertical: OwnerPageVertical; ownerEmail: string; messageId: string },
  deps: { sendRaw?: SendRaw; liveTransport?: boolean } = {},
): Promise<OwnerPageReceiptOutcome> {
  const email = normEmail(input.ownerEmail);
  let outcome: OwnerPageReceiptOutcome = "failed";
  try {
    const db = getDb();
    const blocked =
      !!db.prepare(`SELECT 1 FROM email_bounces WHERE LOWER(TRIM(email)) = ? AND bounce_type IN ('hard', 'complaint') LIMIT 1`).get(email) ||
      !!db.prepare(`SELECT 1 FROM agent_blocklist WHERE identifier_type = 'email' AND identifier_value = ? LIMIT 1`).get(email);
    if (blocked) outcome = "suppressed";
    else {
      const t = ownerPageReceipt(input.vertical);
      const send: SendRaw = deps.sendRaw ?? ((o) => emailService.sendRaw(o));
      const r = await send({
        to: email,
        subject: t.subject,
        textContent: t.text,
        htmlContent: plainTextToEmailHtml(t.text),
        from: crmFromHeader(input.vertical),
        replyTo: resolveCrmIdentity(input.vertical).replyTo,
      });
      outcome = !r.success ? "failed" : (deps.liveTransport ?? emailService.isLiveTransport()) ? "sent" : "dry_run";
    }
  } catch {
    outcome = "failed";
  }
  try {
    getDb().prepare("UPDATE owner_page_messages SET receipt = ? WHERE crm_message_id = ?").run(outcome, input.messageId);
  } catch { /* the receipt is not worth an error */ }
  if (outcome === "failed") console.error(`[owner-page-messages] receipt failed for ${input.messageId}`);
  return outcome;
}

// ─── Authority ────────────────────────────────────────────────────────

/** Does this address own the profile right now, by the database alone (no session)? */
export function stillOwnsProfile(vertical: OwnerPageVertical, targetId: string, ownerEmail: string, registeredEmails: readonly string[]): boolean {
  const email = normEmail(ownerEmail);
  if (!email || !targetId) return false;
  if (vertical === "rfb") {
    const db = getDb();
    const claim = db.prepare("SELECT 1 FROM agent_claims WHERE agent_id = ? AND status = 'verified' AND LOWER(TRIM(claimant_email)) = ? LIMIT 1").get(targetId, email);
    if (claim) return true;
    // Without an own claim, the address only counts as the owner's while it is
    // the profile's registered address (the login link was sent there). Never
    // when this address had its ownership withdrawn: the profile can still be
    // owned — by someone else — and still carry the old address.
    const revoked = db.prepare("SELECT 1 FROM agent_claims WHERE agent_id = ? AND status = 'revoked' AND LOWER(TRIM(claimant_email)) = ? LIMIT 1").get(targetId, email);
    if (revoked || !registeredEmails.map(normEmail).includes(email)) return false;
    const owned = db.prepare(`SELECT ${customerRuleSql("a")} AS owned FROM agents a WHERE a.id = ?`).get(targetId) as { owned?: number } | undefined;
    return owned?.owned === 1;
  }
  // Opplevagent: always the address's own live claim, never another owner's.
  // A logout also withdraws it; then the request goes to Daniel.
  const live = getVerticalDb("experiences")
    .prepare("SELECT LOWER(TRIM(email)) AS email FROM gardssalg_claims WHERE provider_id = ? AND used = 1 AND revoked_at IS NULL AND COALESCE(draft_mode, 0) = 0")
    .all(targetId) as Array<{ email: string | null }>;
  return live.some((c) => c.email === email);
}

/**
 * Is this request backed by a message the logged-in owner of exactly this
 * profile wrote on the owner page, and does that person still own it?
 */
export function ownerPageAuthority(input: {
  vertical: OwnerPageVertical;
  targetId: string;
  registeredEmails: readonly string[];
  requesterEmail: string;
  threadId: string;
  messageId: string | null;
}): { ok: true } | { ok: false; reason: string } {
  // The exact message must be named: an older one in the thread is no proof of this request.
  if (!input.messageId) return { ok: false, reason: "melding_fra_eieren_ikke_oppgitt" };
  const row = getDb()
    .prepare(
      `SELECT p.id FROM owner_page_messages p
         JOIN crm_messages m ON m.id = p.crm_message_id AND m.thread_id = p.thread_id AND m.direction = 'in'
        WHERE p.thread_id = ? AND p.vertical = ? AND p.target_id = ? AND p.owner_key = ?
          AND LOWER(TRIM(m.from_email)) = ? AND p.crm_message_id = ? LIMIT 1`,
    )
    .get(input.threadId, input.vertical, input.targetId, ownerKey(input.requesterEmail), normEmail(input.requesterEmail), input.messageId);
  if (!row) return { ok: false, reason: "ingen_melding_fra_innlogget_eier" };
  if (!stillOwnsProfile(input.vertical, input.targetId, input.requesterEmail, input.registeredEmails)) return { ok: false, reason: "ikke_lenger_eier" };
  return { ok: true };
}

/** Which profile an owner-page thread is about, proved by the server's own rows (for «Trenger svar»). */
export function ownerPageTargets(threadId: string): Array<{ vertical: string; target_id: string; message_id: string }> {
  return getDb()
    .prepare("SELECT vertical, target_id, crm_message_id AS message_id FROM owner_page_messages WHERE thread_id = ? ORDER BY created_at, rowid")
    .all(threadId) as Array<{ vertical: string; target_id: string; message_id: string }>;
}

// ─── The owner's view ─────────────────────────────────────────────────

export interface OwnerPageThreadItem {
  from: "owner" | "us";
  text: string;
  at: string;
}
export interface OwnerPageChangeItem {
  what: string;
  state: "done" | "in_progress" | "not_done";
  at: string;
}
export interface OwnerPageThreadView {
  messages: OwnerPageThreadItem[];
  changes: OwnerPageChangeItem[];
}

const FIELD_LABEL: Record<string, string> = {
  name: "Navn", description: "Kort beskrivelse", city: "Sted", email: "E-post", phone: "Telefon", address: "Adresse", postalCode: "Postnummer",
  website: "Nettside", about: "Beskrivelse", openingHours: "Åpningstider", products: "Varer",
  about_text: "Om produsenten", visit_text: "Besøket", opening_hours_text: "Åpningstider",
};

function changeLabel(kind: string, raw: string): string {
  if (kind === "removal") return "Fjerning av profilen";
  let keys: string[] = [];
  try { keys = Object.keys(JSON.parse(raw || "{}") ?? {}); } catch { keys = []; }
  return keys.map((k) => FIELD_LABEL[k]).filter(Boolean).join(", ") || "Endring på profilen";
}

/**
 * What this owner may see: the messages they wrote here, their own later
 * e-mails in the same threads (only those the server itself received), our
 * replies that were sent to them, and whether a requested change is done.
 * Never notes, reasons, proposals, or another owner's threads.
 */
export function ownerPageThreadView(author: Pick<OwnerPageAuthor, "vertical" | "targetId" | "ownerEmail">): OwnerPageThreadView {
  const db = getDb();
  const email = normEmail(author.ownerEmail);
  const mine = `SELECT thread_id FROM owner_page_messages WHERE vertical = ? AND target_id = ? AND owner_key = ?`;
  const p = [author.vertical, author.targetId, ownerKey(email)];
  const rows = db
    .prepare(
      `SELECT m.direction, m.body_text, COALESCE(m.sent_at, m.received_at) AS at, o.id AS own
         FROM crm_messages m LEFT JOIN owner_page_messages o ON o.crm_message_id = m.id AND o.thread_id = m.thread_id
        WHERE m.thread_id IN (${mine})
          AND (
            (m.direction = 'in' AND LOWER(TRIM(m.from_email)) = ? AND (
               o.id IS NOT NULL
               OR (${HUMAN_INBOUND_SQL("m")} AND EXISTS (SELECT 1 FROM inbound_email_log l
                     WHERE ('rsnd-' || COALESCE(l.email_id, l.id)) = m.id AND LOWER(TRIM(l.from_email)) = LOWER(TRIM(m.from_email))))))
            OR (${DELIVERED_OUTBOUND_SQL("m")} AND instr(LOWER(COALESCE(m.to_emails, '')), '"' || ? || '"') > 0)
          )
        ORDER BY ${INBOUND_JD_SQL("m")} DESC, m.rowid DESC LIMIT ${OWNER_PAGE_SHOWN_MAX}`,
    )
    .all(...p, email, email) as Array<{ direction: string; body_text: string | null; at: string; own: string | null }>;
  const messages = rows
    .reverse()
    .map((r): OwnerPageThreadItem => ({
      from: r.direction === "in" ? "owner" : "us",
      text: (r.direction === "in" && !r.own ? replyOwnText(r.body_text) : r.body_text ?? "").trim(),
      at: r.at,
    }))
    .filter((r) => r.text !== "");
  const changes = (db
    .prepare(
      `SELECT kind, changes, status, created_at FROM cs_change_requests
        WHERE vertical = ? AND target_id = ? AND LOWER(TRIM(requester_email)) = ? AND thread_id IN (${mine}) AND status <> 'cancelled'
        ORDER BY created_at DESC LIMIT 10`,
    )
    .all(author.vertical, author.targetId, email, ...p) as Array<{ kind: string; changes: string; status: string; created_at: string }>)
    .map((c): OwnerPageChangeItem => ({
      what: changeLabel(c.kind, c.changes),
      state: c.status === "verified" ? "done" : c.status === "rejected" ? "not_done" : "in_progress",
      at: c.created_at,
    }));
  return { messages, changes };
}

// ─── Measurement (point 9) ────────────────────────────────────────────

/** One row per profile and day the owner opened an owner page. No person, no address. */
export function recordOwnerPageVisit(vertical: OwnerPageVertical, targetId: string, now: Date = new Date()): void {
  try {
    getDb().prepare("INSERT OR IGNORE INTO owner_page_visits (day, vertical, target_id) VALUES (?, ?, ?)").run(now.toISOString().slice(0, 10), vertical, targetId);
  } catch (e) {
    // Counting must never break a page.
    console.error("[owner-page-messages] visit not counted:", e instanceof Error ? e.message : "error");
  }
}

/** Old visit rows, and proof rows whose thread is gone (privacy retention, erasure). */
export function purgeOwnerPageRows(now: Date = new Date()): void {
  const db = getDb();
  db.prepare("DELETE FROM owner_page_visits WHERE day < ?").run(new Date(now.getTime() - OWNER_PAGE_VISIT_RETENTION_DAYS * 86_400_000).toISOString().slice(0, 10));
  db.prepare("DELETE FROM owner_page_messages WHERE NOT EXISTS (SELECT 1 FROM crm_threads t WHERE t.id = owner_page_messages.thread_id)").run();
}

export interface OwnerPageStats {
  vertical: OwnerPageVertical;
  /** Different profiles whose owner opened an owner page in the window. */
  owners_visited: number;
  owners_writing: number;
  messages: number;
  /** Threads whose first owner-page message is in the window. */
  threads: number;
  answered: number;
  /** Median hours from the first message to our first reply (answered threads). */
  median_hours_to_first_reply: number | null;
  /** Answered threads where Daniel sent, approved and decided nothing. (A status or note call without an actor is logged as his, so those do not count.) */
  answered_without_daniel: number;
  share_without_daniel: number | null;
}

export function ownerPageStats(opts: { days?: number; now?: Date } = {}): OwnerPageStats[] {
  const db = getDb();
  const now = opts.now ?? new Date();
  const days = Math.min(Math.max(Math.trunc(opts.days ?? 30) || 30, 1), OWNER_PAGE_VISIT_RETENTION_DAYS);
  const since = new Date(now.getTime() - days * 86_400_000).toISOString();
  return (["rfb", "experiences"] as const).map((v) => {
    const n = (sql: string, ...args: unknown[]) => (db.prepare(sql).get(...args) as { n: number }).n;
    const threads = db
      .prepare(
        `SELECT f.thread_id, f.first_at,
                (SELECT MIN(julianday(m.sent_at)) FROM crm_messages m WHERE m.thread_id = f.thread_id AND ${DELIVERED_OUTBOUND_SQL("m")}
                    AND julianday(m.sent_at) >= julianday(f.first_at)) AS reply_jd,
                julianday(f.first_at) AS first_jd,
                (EXISTS (SELECT 1 FROM crm_actions a WHERE a.thread_id = f.thread_id AND a.actor = 'daniel' AND a.type IN ('sent', 'proposal_approved'))
                 OR EXISTS (SELECT 1 FROM cs_change_requests c WHERE c.thread_id = f.thread_id AND (c.authority = 'approved' OR c.status IN ('approval_needed', 'rejected')))) AS daniel
           FROM (SELECT thread_id, MIN(created_at) AS first_at FROM owner_page_messages WHERE vertical = ? GROUP BY thread_id) f
          WHERE f.first_at > ?`,
      )
      .all(v, since) as Array<{ reply_jd: number | null; first_jd: number; daniel: number }>;
    const answered = threads.filter((t) => t.reply_jd !== null);
    const hours = answered.map((t) => (t.reply_jd! - t.first_jd) * 24).sort((a, b) => a - b);
    const mid = Math.floor(hours.length / 2);
    const median = hours.length === 0 ? null : hours.length % 2 ? hours[mid] : (hours[mid - 1] + hours[mid]) / 2;
    const alone = answered.filter((t) => !t.daniel).length;
    return {
      vertical: v,
      owners_visited: n("SELECT COUNT(DISTINCT target_id) AS n FROM owner_page_visits WHERE vertical = ? AND day > ?", v, since.slice(0, 10)),
      owners_writing: n("SELECT COUNT(DISTINCT target_id) AS n FROM owner_page_messages WHERE vertical = ? AND created_at > ?", v, since),
      messages: n("SELECT COUNT(*) AS n FROM owner_page_messages WHERE vertical = ? AND created_at > ?", v, since),
      threads: threads.length,
      answered: answered.length,
      median_hours_to_first_reply: median === null ? null : Math.round(median * 10) / 10,
      answered_without_daniel: alone,
      share_without_daniel: answered.length ? Math.round((alone / answered.length) * 100) / 100 : null,
    };
  });
}

/** The lines for Daniel's daily digest; empty while the flag is off. */
export function ownerPageDigestLines(now: Date = new Date(), env: NodeJS.ProcessEnv = process.env): string[] {
  if (ownerPageMessagesMode(env) === "off") return [];
  const out = ["EIERSIDENE (siste 30 dager)"];
  for (const s of ownerPageStats({ now })) {
    const reply = s.median_hours_to_first_reply === null ? "ingen svar ennå" : `første svar etter ${String(s.median_hours_to_first_reply).replace(".", ",")} t (median)`;
    out.push(
      `• ${PLATFORM_NAME[s.vertical]}: ${s.owners_visited} eiere har brukt eiersiden, ${s.owners_writing} har skrevet til oss (${s.messages} meldinger)` +
        (s.threads ? `, ${reply}, ${s.answered_without_daniel} av ${s.answered} besvarte saker løst uten deg` : ""),
    );
  }
  return out;
}
