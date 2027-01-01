// ─── Quarterly owner report: the send job ───────────────────────────────────
// A2A dev-request 2026-12-15-produsentloftet-p3-synlighetsrapporten-ut (P3-3).
// Sends the report (services/owner-monthly-report.ts, with the T9 additions)
// once a quarter to producers who have an owner. `month` is the quarter's last
// month; no report before OWNER_REPORT_FIRST_MONTH is ever sent.
//
// Off by default. Without `apply` this module only READS: it lists who would
// get the e-mail, the numbers each would see and why everyone else is left
// out. With `apply` it needs OWNER_MONTHLY_REPORT_SEND_ENABLED on, and every
// send is reserved in owner_report_sends (agent, month) BEFORE it is made, so
// a month is never sent twice to the same producer, whatever fails afterwards.
//
// Nothing is sent or reserved while Google's numbers for the period are
// missing or may still change (`blocked: google_not_final`); they settle around
// day 8-9 of the month after, so the tick's window is open to day 20.
//
// Who gets it (all must hold):
//   • the profile has an owner by the shared customer rule and is active;
//   • the profile is not quarantined from public view (delisted, not vetted,
//     hidden test row) — the owner's own pause is not a reason by itself;
//   • notify.report is not «aldri», and the month is a quarter's last one;
//     a signing secret exists (no report without the one-click unsubscribe
//     link);
//   • at least one number is high enough to be shown (else `no_lines`);
//   • an address that belongs to the owner: the address of the newest
//     verified claim, else the profile's address when ownership was granted
//     without a claim row (the address that logs in to the owner pages);
//   • the address is not on the blocklist and has no hard bounce, complaint
//     or unsubscribe on record;
//   • while the outreach lane holds Microsoft-hosted recipients
//     (rfb_marketing_lane_state.microsoft_hold, default on), a Microsoft
//     recipient is held — not reserved, so it is a candidate again when the
//     hold is lifted inside the send window.
//
// Segment `unclaimed` never gets this e-mail, whatever the registry default.
// The gårdssalg report on Opplevagent (P3-4) is not built here.
//
// Nothing is logged or stored about the recipient address: the ledger holds
// agent, month, status and the transport's message id.

import type Database from "better-sqlite3";
import {
  OWNER_REPORT_FIRST_MONTH,
  buildOwnerMonthlyReport,
  defaultReportMonth,
  isQuarterEndMonth,
  osloMonthOf,
  ownerReportGoogleFinal,
  ownerReportNumbersView,
  parseReportMonth,
  previousMonth,
  readOwnerReportSources,
  renderOwnerMonthlyReport,
  type OwnerMonthlyReport,
  type OwnerReportLineKind,
  type ReportPeriod,
} from "./owner-monthly-report";
import { OWNER_MONTHLY_REPORT_SEND_FLAG, isOwnerMonthlyReportSendEnabled } from "./owner-report-flag";
import { storedProfileGooglePeriod } from "./profile-google-numbers";
import { customerRuleSql } from "./customer-rule";
import { isAgentPubliclyVisible, isDelistedAgentId } from "./agent-visibility";
import { createMicrosoftHoldCheck, microsoftHoldReason, type MicrosoftHoldCheck, type MxResolverSeam } from "./outreach-microsoft-hold";
import { resolveOutreachSeedRecipients } from "./outreach-seed-copies";
import { ensureOwnerReportSendsSchema, reserveOwnerReportSend } from "./owner-report-ledger";

type Db = Database.Database;

export const OWNER_REPORT_JOB = "owner-monthly-report";
/** Thrown by a send (apply) for the current month. */
export const OWNER_REPORT_MONTH_NOT_FINISHED = "month_not_finished";
/** Thrown by a send (apply) for a month before OWNER_REPORT_FIRST_MONTH. */
export const OWNER_REPORT_BEFORE_FIRST = "before_first_report";
export const OWNER_REPORT_REPLY_TO = "kontakt@rettfrabonden.com";
/** The tick sends on these days of the month after the quarter (Europe/Oslo). */
export const OWNER_REPORT_SEND_FROM_DAY = 2;
export const OWNER_REPORT_SEND_UNTIL_DAY = 20;
/** ... and inside these hours (Europe/Oslo): from 08:00 up to, not including, 18:00. */
export const OWNER_REPORT_SEND_FROM_HOUR = 8;
export const OWNER_REPORT_SEND_UNTIL_HOUR = 18;
export const OWNER_REPORT_RUN_LIMIT_DEFAULT = 500;
const CONTROL_COPY_PREFIX = "Kontrollkopi: ";

// ── Recipient ───────────────────────────────────────────────────────────────
const ADDRESS_RE = /^[^\s@<>,;"'()]+@[^\s@<>,;"'()]+\.[^\s@<>,;"'()]+$/;

function cleanAddress(raw: unknown): string | null {
  const a = String(raw ?? "").trim().toLowerCase();
  return a.length > 0 && a.length <= 254 && ADDRESS_RE.test(a) ? a : null;
}

export type OwnerReportAddressSource = "claim" | "profile";

/**
 * The owner's address: the address of the newest verified claim; when
 * ownership was granted without a claim row (agents.claimed_at only), the
 * profile's own address — the one that logs in to the owner pages. null = no
 * address we can tie to the owner. Read only.
 */
export function resolveOwnerReportRecipient(db: Db, agentId: string): { email: string; source: OwnerReportAddressSource } | null {
  const claims = db.prepare(
    `SELECT claimant_email FROM agent_claims
      WHERE agent_id = ? AND status = 'verified'
      ORDER BY datetime(COALESCE(verified_at, created_at)) DESC, rowid DESC`,
  ).all(agentId) as Array<{ claimant_email: string | null }>;
  for (const c of claims) {
    const a = cleanAddress(c.claimant_email);
    if (a) return { email: a, source: "claim" };
  }
  if (claims.length > 0) return null;
  const row = db.prepare(
    `SELECT a.claimed_at AS claimed_at, k.email AS email
       FROM agents a LEFT JOIN agent_knowledge k ON k.agent_id = a.id
      WHERE a.id = ?`,
  ).get(agentId) as { claimed_at: string | null; email: string | null } | undefined;
  if (!row || !row.claimed_at) return null;
  const a = cleanAddress(row.email);
  return a ? { email: a, source: "profile" } : null;
}

/** Blocklist (the address or the agent) or a hard bounce / complaint / unsubscribe on the address. Fails closed. */
export function ownerReportAddressSuppressed(db: Db, agentId: string, email: string): "blocklisted" | "suppressed" | null {
  try {
    const blocked = db.prepare(
      `SELECT 1 FROM agent_blocklist
        WHERE (identifier_type = 'email' AND identifier_value = ?)
           OR (identifier_type = 'agent_id' AND identifier_value = ?) LIMIT 1`,
    ).get(email, agentId.toLowerCase());
    if (blocked) return "blocklisted";
    const bounced = db.prepare(
      `SELECT 1 FROM email_bounces
        WHERE LOWER(TRIM(email)) = ? AND bounce_type IN ('hard', 'complaint', 'unsubscribe') LIMIT 1`,
    ).get(email);
    return bounced ? "suppressed" : null;
  } catch {
    return "suppressed";
  }
}

// ── The run ─────────────────────────────────────────────────────────────────
export type OwnerReportOutcome = "would_send" | "sent" | "failed" | "skipped" | "held" | "already";

export interface OwnerReportRunRow extends ReturnType<typeof ownerReportNumbersView> {
  agent_id: string;
  producer_name: string;
  outcome: OwnerReportOutcome;
  /** Why the producer is skipped, held or failed; absent for would_send / sent. */
  reason?: string;
  /** Admin output only; never logged, never stored. */
  recipient?: string;
  address_source?: OwnerReportAddressSource;
  notify_report: string | null;
  searches: number;
  suggestion: string | null;
}

export interface OwnerReportRunResult {
  job: typeof OWNER_REPORT_JOB;
  month: string;
  /** The three whole months the numbers are for. */
  period: { from: string; to: string };
  apply: boolean;
  trigger: "tick" | "admin";
  /** OWNER_MONTHLY_REPORT_SEND_ENABLED at the time of the run. */
  enabled: boolean;
  /** When Google's numbers were fetched and whether they may still change; null = not stored. */
  google: OwnerMonthlyReport["google"];
  /** The outreach lane's Microsoft hold, which this e-mail follows. */
  microsoft_hold: boolean;
  owners: number;
  would_send: number;
  sent: number;
  failed: number;
  held: number;
  already: number;
  skipped: number;
  skipped_by_reason: Record<string, number>;
  control_copies: number;
  /**
   * Set when an apply run sent nothing for a reason that is not about one
   * producer. A dry run has `google_not_final` too: a send now would be stopped.
   */
  blocked?: "no_control_recipient" | "google_not_final";
  truncated: boolean;
  rows: OwnerReportRunRow[];
  note: string;
}

export interface OwnerReportMail {
  to: string;
  subject: string;
  textContent: string;
  htmlContent: string;
  /** null on the control copy (its unsubscribe link is taken out). */
  unsubscribeUrl: string | null;
}
export type OwnerReportSender = (mail: OwnerReportMail) => Promise<{ success: boolean; messageId?: string; error?: string }>;

/** The real send path: the e-mail service, with the report's own reply address, list-unsubscribe headers and a hidden recipient in the log. */
export const ownerReportDefaultSender: OwnerReportSender = async (mail) => {
  const { emailService } = await import("./email-service");
  return emailService.sendEmail({
    to: mail.to,
    subject: mail.subject,
    htmlContent: mail.htmlContent,
    textContent: mail.textContent,
    replyTo: OWNER_REPORT_REPLY_TO,
    omitAgentHeader: true,
    redactRecipientInLogs: true,
    ...(mail.unsubscribeUrl
      ? { listUnsubscribe: `<${mail.unsubscribeUrl}>`, listUnsubscribePost: "List-Unsubscribe=One-Click" }
      : {}),
  });
};

/** The lane's Microsoft hold. A state that cannot be read counts as held. */
export function ownerReportMicrosoftHoldOn(db: Db): boolean {
  try {
    const { getRfbMarketingLaneState } = require("./rfb-marketing-daily") as typeof import("./rfb-marketing-daily");
    return getRfbMarketingLaneState(db).microsoft_hold;
  } catch {
    return true; // unknown = held
  }
}

/**
 * The quarantine rule of marketplaceRegistry.isQuarantinedFromPublicView
 * (delisted, not vetted, hidden, wrong vertical, merged away), read from the job's own
 * database handle. The owner's own pause is not part of it.
 */
function quarantined(db: Db, agentId: string): boolean {
  try {
    if (isDelistedAgentId(agentId)) return true;
    const row = db.prepare("SELECT origin, is_vetted, is_active, catalog_hidden, vertical_id, merged_into FROM agents WHERE id = ?").get(agentId) as
      { origin: string | null; is_vetted: number | null; is_active: number | null; catalog_hidden: number | null; vertical_id: string | null; merged_into: string | null } | undefined;
    if (!row) return true;
    return !isAgentPubliclyVisible(row, { surface: "gated" });
  } catch {
    return true; // unknown = left out
  }
}

function googleNotFinalNote(google: OwnerMonthlyReport["google"]): string {
  const missing = [
    ...(google?.fetchedAt.search ? [] : ["tallene fra Google-søk"]),
    ...(google?.fetchedAt.ai ? [] : ["tallene fra Googles AI-svar"]),
  ];
  return `Google-tallene for perioden er ikke klare: ${missing.length ? `vi mangler ${missing.join(" og ")}` : "Google kan fortsatt endre dem"}. `
    + "De er vanligvis klare rundt dag 9 i måneden etter kvartalet.";
}

export async function runOwnerMonthlyReport(opts: {
  trigger: "tick" | "admin";
  apply?: boolean;
  /** YYYY-MM, the last of the three months; default the latest finished quarter (Europe/Oslo). */
  month?: string;
  /** Only these producers (admin: a first send to one owner). */
  agentIds?: string[];
  limit?: number;
  now?: Date;
  db?: Db;
  env?: NodeJS.ProcessEnv;
  send?: OwnerReportSender;
  controlRecipients?: string[];
  /** Tests only: the MX lookup behind the Microsoft hold. */
  mxResolver?: MxResolverSeam;
  /** The profile an address leads to; default the app's own registry, which reads the app's database and not `db`. */
  agentIdOf?: (slug: string) => string | null;
}): Promise<OwnerReportRunResult> {
  const env = opts.env ?? process.env;
  const now = opts.now ?? new Date();
  const nowMs = now.getTime();
  const db = opts.db ?? (require("../database/init") as typeof import("../database/init")).getDb();
  const apply = opts.apply === true;
  const enabled = isOwnerMonthlyReportSendEnabled(env);
  const month: ReportPeriod | null = parseReportMonth(opts.month ?? defaultReportMonth(nowMs), nowMs);
  if (!month) throw new Error("invalid month");
  if (apply && !enabled) throw new Error(`${OWNER_MONTHLY_REPORT_SEND_FLAG} is off`);
  // A send uses up the month for the owner, so it takes a finished month only
  // (the admin route answers 400 before it gets here; the tick asks for the
  // previous month). The dry run still accepts the current month.
  if (apply && month.month >= osloMonthOf(nowMs)) throw new Error(OWNER_REPORT_MONTH_NOT_FINISHED);
  if (apply && month.month < OWNER_REPORT_FIRST_MONTH) throw new Error(OWNER_REPORT_BEFORE_FIRST);
  const limit = Math.max(1, Math.min(opts.limit ?? OWNER_REPORT_RUN_LIMIT_DEFAULT, 5000));
  const send = opts.send ?? ownerReportDefaultSender;
  if (apply) ensureOwnerReportSendsSchema(db);

  const holdOn = ownerReportMicrosoftHoldOn(db);
  const hold: MicrosoftHoldCheck | null = holdOn ? createMicrosoftHoldCheck({ db, persist: apply, now: () => now, ...(opts.mxResolver ? { resolver: opts.mxResolver } : {}) }) : null;

  const google = storedProfileGooglePeriod(db, month.month);

  const out: OwnerReportRunResult = {
    job: OWNER_REPORT_JOB, month: month.month, period: { from: month.from, to: month.to }, apply, trigger: opts.trigger, enabled, google, microsoft_hold: holdOn,
    owners: 0, would_send: 0, sent: 0, failed: 0, held: 0, already: 0, skipped: 0, skipped_by_reason: {},
    control_copies: 0, truncated: false, rows: [],
    note: apply
      ? "Sendt til eierne under «sent». Hver sending er reservert i owner_report_sends før den ble gjort."
      : "Tørrkjøring: ingenting er sendt og ingenting er skrevet. «would_send» er de som får rapporten når jobben kjøres med sending.",
  };

  // Google's numbers are missing or may still change: nothing is sent and
  // nothing is reserved. The dry run lists everyone and says the same.
  if (!ownerReportGoogleFinal(google)) {
    if (apply && isQuarterEndMonth(month.month)) {
      out.blocked = "google_not_final";
      out.note = `Ingenting er sendt. ${googleNotFinalNote(google)}`;
      console.log(`[owner-report] month=${out.month} nothing sent: Google's numbers are missing or not final`);
      return out;
    }
    if (!apply) {
      out.blocked = "google_not_final";
      out.note += ` ${googleNotFinalNote(google)} En sending nå ville blitt stoppet.`;
    }
  }
  if (!apply && month.month < OWNER_REPORT_FIRST_MONTH) {
    out.note += ` Denne perioden kan ikke sendes: den første rapporten gjelder ${OWNER_REPORT_FIRST_MONTH}.`;
  }

  // Once per run, and only now that the run goes on: every address Google lists is looked up here.
  const sources = readOwnerReportSources(db, month, opts.agentIdOf);

  const only = Array.isArray(opts.agentIds) ? opts.agentIds.map((s) => String(s)).filter((s) => s.length > 0 && s.length <= 200) : null;
  const owners = db.prepare(
    `SELECT a.id AS id FROM agents a WHERE COALESCE(a.vertical_id, 'rfb') = 'rfb' AND ${customerRuleSql("a")} ORDER BY a.id`,
  ).all() as Array<{ id: string }>;
  const candidates = only ? owners.filter((o) => only.includes(o.id)) : owners;
  out.owners = candidates.length;

  const ledgerExists = !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'owner_report_sends'").get();
  const ledgerRow = (agentId: string): { status: string } | undefined =>
    ledgerExists || apply
      ? (db.prepare("SELECT status FROM owner_report_sends WHERE agent_id = ? AND month = ?").get(agentId, month.month) as { status: string } | undefined)
      : undefined;
  const firstRealSend = apply && !db.prepare("SELECT 1 FROM owner_report_sends WHERE status = 'sent' LIMIT 1").get();
  const controlRecipients = opts.controlRecipients ?? resolveOutreachSeedRecipients();
  // The first real send ever carries a control copy. With nobody to send the
  // copy to, nothing is sent at all (fails closed, the run says why).
  if (firstRealSend && controlRecipients.length === 0) {
    out.blocked = "no_control_recipient";
    out.note = "Ingenting er sendt: den første sendingen skal ha kontrollkopi, og ingen mottaker for kontrollkopien er satt (OUTREACH_SEED_RECIPIENTS).";
    console.error(`[owner-report] month=${out.month} first send blocked: no control-copy recipient configured`);
    return out;
  }
  let controlCopyOf: { report: OwnerMonthlyReport } | null = null;

  const skip = (row: OwnerReportRunRow, reason: string) => {
    row.outcome = "skipped";
    row.reason = reason;
    out.skipped++;
    out.skipped_by_reason[reason] = (out.skipped_by_reason[reason] ?? 0) + 1;
  };

  let handled = 0;
  for (const { id } of candidates) {
    if (handled >= limit) { out.truncated = true; break; }
    let report: OwnerMonthlyReport | null;
    try {
      report = buildOwnerMonthlyReport(db, id, month, { nowMs, extras: true, sources });
    } catch (err) {
      console.error(`[owner-report] build failed agent=${id}:`, err instanceof Error ? err.message : "error");
      report = null;
    }
    if (!report) continue;
    handled++;
    const row: OwnerReportRunRow = {
      agent_id: id,
      producer_name: report.producerName,
      outcome: "would_send",
      notify_report: report.notifyReport,
      ...ownerReportNumbersView(report),
      searches: report.extras ? report.extras.searches.length : 0,
      suggestion: report.extras?.suggestion ? report.extras.suggestion.field : null,
    };
    out.rows.push(row);

    if (!report.wouldSend) { skip(row, report.wouldSendReason); continue; }
    if (quarantined(db, id)) { skip(row, "quarantined"); continue; }
    const rcpt = resolveOwnerReportRecipient(db, id);
    if (!rcpt) { skip(row, "no_owner_address"); continue; }
    row.recipient = rcpt.email;
    row.address_source = rcpt.source;
    const suppressed = ownerReportAddressSuppressed(db, id, rcpt.email);
    if (suppressed) { skip(row, suppressed); continue; }
    const existing = ledgerRow(id);
    if (existing) {
      row.outcome = "already";
      row.reason = `ledger:${existing.status}`;
      out.already++;
      continue;
    }
    if (hold) {
      const verdict = await hold.check(rcpt.email);
      if (verdict.held) {
        row.outcome = "held";
        row.reason = microsoftHoldReason(verdict);
        out.held++;
        continue;
      }
    }
    if (!apply) { out.would_send++; continue; }

    let reserved = false;
    try {
      reserved = reserveOwnerReportSend(db, id, month.month, now);
    } catch (err) {
      console.error(`[owner-report] reservation failed agent=${id}:`, err instanceof Error ? err.message : "error");
    }
    if (!reserved) {
      row.outcome = "already";
      row.reason = "ledger:reserved";
      out.already++;
      continue;
    }
    try {
      const res = await send({
        to: rcpt.email, subject: report.subject, textContent: report.text, htmlContent: report.html,
        unsubscribeUrl: report.unsubscribeUrl,
      });
      if (res && res.success && res.messageId === "DRY_RUN") {
        // The e-mail service has no transport (SMTP not configured) and only
        // logged the mail. Nothing left the server: the reservation is given
        // back, so the owner gets the report when a transport exists.
        db.prepare(`DELETE FROM owner_report_sends WHERE agent_id = ? AND month = ? AND status = 'reserved'`).run(id, month.month);
        row.outcome = "failed";
        row.reason = "no_transport";
        out.failed++;
      } else if (res && res.success) {
        db.prepare(`UPDATE owner_report_sends SET status = 'sent', message_id = ?, sent_at = ? WHERE agent_id = ? AND month = ?`)
          .run(res.messageId ?? null, new Date().toISOString(), id, month.month);
        row.outcome = "sent";
        out.sent++;
        if (firstRealSend && !controlCopyOf) controlCopyOf = { report };
      } else {
        db.prepare(`UPDATE owner_report_sends SET status = 'failed', error = ? WHERE agent_id = ? AND month = ?`)
          .run("send_refused", id, month.month);
        row.outcome = "failed";
        row.reason = "send_refused";
        out.failed++;
      }
    } catch (err) {
      try {
        db.prepare(`UPDATE owner_report_sends SET status = 'failed', error = ? WHERE agent_id = ? AND month = ?`)
          .run("send_threw", id, month.month);
      } catch { /* best effort */ }
      row.outcome = "failed";
      row.reason = "send_threw";
      out.failed++;
      console.error(`[owner-report] send failed agent=${id}:`, err instanceof Error ? err.name : "error");
    }
  }

  // Control copy at the first real send ever: the first report that went out,
  // with its unsubscribe link taken out (a click in the copy must never
  // unsubscribe the owner).
  if (controlCopyOf) {
    const r = controlCopyOf.report;
    const copy = renderOwnerMonthlyReport({
      producerName: r.producerName, numbers: r.numbers,
      mineValgUrl: r.mineValgUrl, unsubscribeUrl: null, extras: r.extras,
    });
    const lead = `Kontrollkopi av rapporten til ${r.producerName}. Avmeldingslenken er tatt ut av kopien.`;
    for (const to of controlRecipients) {
      try {
        const res = await send({
          to,
          subject: `${CONTROL_COPY_PREFIX}${copy.subject}`,
          textContent: `${lead}\n\n${copy.text}`,
          htmlContent: copy.html.replace("<p>Hei!</p>", `<p style="color:#555;font-size:13px">${lead.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")}</p>\n<p>Hei!</p>`),
          unsubscribeUrl: null,
        });
        if (res && res.success) out.control_copies++;
      } catch { /* a control copy never fails the run */ }
    }
  }

  if (apply || opts.trigger === "tick") {
    console.log(
      `[owner-report] month=${out.month} apply=${apply} owners=${out.owners} sent=${out.sent} failed=${out.failed} held=${out.held} already=${out.already} skipped=${out.skipped} control_copies=${out.control_copies}`,
    );
  }
  return out;
}

// ── The tick ────────────────────────────────────────────────────────────────
function osloParts(now: Date): { day: number; hour: number } {
  const parts = new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Oslo", day: "2-digit", hour: "2-digit", hour12: false }).formatToParts(now);
  const get = (t: string) => parseInt(parts.find((p) => p.type === t)?.value ?? "0", 10);
  return { day: get("day"), hour: get("hour") % 24 };
}

/** The tick's send window: days 2–20 of a month, 08–18 Oslo time. */
export function ownerReportSendWindowOpen(now: Date): boolean {
  const { day, hour } = osloParts(now);
  return day >= OWNER_REPORT_SEND_FROM_DAY && day <= OWNER_REPORT_SEND_UNTIL_DAY
    && hour >= OWNER_REPORT_SEND_FROM_HOUR && hour < OWNER_REPORT_SEND_UNTIL_HOUR;
}

/**
 * One tick (src/index.ts, hourly): a no-op while the flag is off or the send
 * window is closed, and unless the month that just ended is a quarter's last
 * one (an owner who joins in February does not get December's report then);
 * else that quarter's report to everyone not yet in the ledger for it.
 */
export async function tickOwnerMonthlyReport(
  opts: { now?: Date; db?: Db; env?: NodeJS.ProcessEnv; send?: OwnerReportSender; controlRecipients?: string[]; mxResolver?: MxResolverSeam; agentIdOf?: (slug: string) => string | null } = {},
): Promise<OwnerReportRunResult | null> {
  const env = opts.env ?? process.env;
  if (!isOwnerMonthlyReportSendEnabled(env)) return null;
  const now = opts.now ?? new Date();
  if (!ownerReportSendWindowOpen(now)) return null;
  const month = previousMonth(osloMonthOf(now.getTime()));
  if (!isQuarterEndMonth(month) || month < OWNER_REPORT_FIRST_MONTH) return null;
  return runOwnerMonthlyReport({ ...opts, now, env, month, trigger: "tick", apply: true });
}

// ── What a month's send-out led to (AK5) ────────────────────────────────────
export interface OwnerReportMonthStatus {
  month: string;
  sent: number;
  failed: number;
  reserved: number;
  /** Sent reports with a delivery reported to the owner's address within OWNER_REPORT_DELIVERY_WINDOW_HOURS after the send. */
  delivered: number;
  delivered_note: string;
  /** Owners who used the report's one-click unsubscribe after their report went out. */
  unsubscribed: number;
  /** Owners who logged in to the owner pages within seven days after their report. */
  logged_in_within_7_days: number;
  logged_in_note: string;
  opened: null;
  opened_note: string;
}

/** How long after the send a delivery to the owner's address is read as this report's delivery. */
export const OWNER_REPORT_DELIVERY_WINDOW_HOURS = 24;
/** `sent_at` is written when the send call returns; a delivery stamped up to this long before it still belongs to the send. */
export const OWNER_REPORT_DELIVERY_SLACK_MINUTES = 2;

export const OWNER_REPORT_DELIVERED_NOTE =
  `Telt når e-posttjenesten meldte en levering til eierens adresse innen ${OWNER_REPORT_DELIVERY_WINDOW_HOURS} timer etter sendingen. ` +
  "Leveringen kan ikke kobles til rapporten med en ID, så en annen e-post til samme adresse i det tidsrommet telles også. " +
  "En adresse med en retur i samme tidsrom telles ikke, heller ikke når en annen e-post til den kom fram. " +
  "Har eieren byttet adresse etter sendingen, telles den ikke.";

export const OWNER_REPORT_LOGGED_IN_NOTE =
  "Teller eiere som logget inn på nytt innen sju dager. En eier som alt var innlogget og åpnet sidene uten ny innlogging, telles ikke.";

/**
 * Sent reports of `month` whose owner's address got a delivery in the window
 * after the send. The ledger keeps our own Message-ID, and the delivery event
 * keeps the provider's e-mail id (services/provider-message-id.ts explains
 * why they differ), so the two cannot be joined on an id. The ledger holds no
 * address either: the owner's address is resolved the way the job resolves it.
 */
function countDeliveredReports(db: Db, month: string): number {
  try {
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'email_delivery_events'").get()) return 0;
    const sent = db.prepare("SELECT agent_id, sent_at FROM owner_report_sends WHERE month = ? AND status = 'sent' AND sent_at IS NOT NULL")
      .all(month) as Array<{ agent_id: string; sent_at: string }>;
    const hit = db.prepare(
      `SELECT 1 FROM email_delivery_events
        WHERE LOWER(email) = ?
          AND datetime(delivered_at) >= datetime(?, '-${OWNER_REPORT_DELIVERY_SLACK_MINUTES} minutes')
          AND datetime(delivered_at) <= datetime(?, '+${OWNER_REPORT_DELIVERY_WINDOW_HOURS} hours')
        LIMIT 1`);
    // A bounce for the address in the same window: the report may be the mail
    // that bounced, so the address is not counted as delivered even when
    // another mail to it got through.
    const bounced = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'email_bounces'").get()
      ? db.prepare(
        `SELECT 1 FROM email_bounces
          WHERE LOWER(email) = ?
            AND datetime(bounced_at) >= datetime(?, '-${OWNER_REPORT_DELIVERY_SLACK_MINUTES} minutes')
            AND datetime(bounced_at) <= datetime(?, '+${OWNER_REPORT_DELIVERY_WINDOW_HOURS} hours')
          LIMIT 1`)
      : null;
    let n = 0;
    for (const r of sent) {
      const rcpt = resolveOwnerReportRecipient(db, r.agent_id);
      if (!rcpt) continue;
      const address = rcpt.email.toLowerCase();
      if (bounced && bounced.get(address, r.sent_at, r.sent_at)) continue;
      if (hit.get(address, r.sent_at, r.sent_at)) n++;
    }
    return n;
  } catch {
    return 0;
  }
}

export function ownerReportMonthStatus(db: Db, month: string): OwnerReportMonthStatus {
  const out: OwnerReportMonthStatus = {
    month, sent: 0, failed: 0, reserved: 0,
    delivered: 0, delivered_note: OWNER_REPORT_DELIVERED_NOTE,
    unsubscribed: 0,
    logged_in_within_7_days: 0, logged_in_note: OWNER_REPORT_LOGGED_IN_NOTE,
    opened: null, opened_note: "Åpninger måles ikke for denne e-posten.",
  };
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'owner_report_sends'").get()) return out;
  for (const r of db.prepare("SELECT status, COUNT(*) AS n FROM owner_report_sends WHERE month = ? GROUP BY status").all(month) as Array<{ status: string; n: number }>) {
    if (r.status === "sent") out.sent = r.n;
    else if (r.status === "failed") out.failed = r.n;
    else if (r.status === "reserved") out.reserved = r.n;
  }
  const one = (sql: string, ...args: unknown[]): number => {
    try {
      return (db.prepare(sql).get(...args) as { n: number } | undefined)?.n ?? 0;
    } catch {
      return 0;
    }
  };
  out.delivered = countDeliveredReports(db, month);
  out.unsubscribed = one(
    `SELECT COUNT(DISTINCT s.agent_id) AS n FROM owner_report_sends s
       JOIN owner_feature_audit f ON f.vertical = 'rfb' AND f.subject_id = s.agent_id AND f.key = 'notify.report'
      WHERE s.month = ? AND s.status = 'sent' AND f.actor_detail = 'rapport-avmeld'
        AND datetime(f.at) >= datetime(s.sent_at)`, month);
  out.logged_in_within_7_days = one(
    `SELECT COUNT(DISTINCT s.agent_id) AS n FROM owner_report_sends s
       JOIN magic_links l ON l.agent_id = s.agent_id AND l.id LIKE 'mlsess_%'
      WHERE s.month = ? AND s.status = 'sent'
        AND datetime(l.created_at) >= datetime(s.sent_at)
        AND datetime(l.created_at) < datetime(s.sent_at, '+7 days')`, month);
  return out;
}

// ── A report Daniel can read (the dry run as text) ──────────────────────────
function cell(v: unknown): string {
  return String(v ?? "").replace(/\|/g, "/").replace(/[\r\n]+/g, " ");
}

const LINE_NAMES: Record<OwnerReportLineKind, string> = {
  search: "Google-søk",
  search_with_clicks: "Google-søk med klikk",
  ai: "Googles AI-svar",
  assistants: "ChatGPT eller Claude",
};

export function ownerReportRunMarkdown(r: OwnerReportRunResult): string {
  const num = (n: number | null) => (n === null ? "–" : String(n));
  const lines: string[] = [
    `# Kvartalsrapport til eiere: ${r.apply ? "sending" : "tørrkjøring"} for ${r.month}`,
    "",
    r.note,
    "",
    `- Periode: ${r.period.from} til ${r.period.to}`,
    `- Google-tallene: ${!r.google ? "ikke hentet" : r.google.provisional ? "ikke endelige" : "endelige"}`,
    `- Flagget ${OWNER_MONTHLY_REPORT_SEND_FLAG}: ${r.enabled ? "på" : "av"}`,
    `- Sperren for Microsoft-mottakere: ${r.microsoft_hold ? "på" : "av"}`,
    `- Profiler med eier: ${r.owners}`,
    r.apply ? `- Sendt: ${r.sent}, feilet: ${r.failed}, kontrollkopier: ${r.control_copies}` : `- Får rapporten: ${r.would_send}`,
    `- Holdt tilbake (Microsoft): ${r.held}`,
    `- Har alt fått den for måneden: ${r.already}`,
    `- Får den ikke: ${r.skipped}${Object.keys(r.skipped_by_reason).length ? ` (${Object.entries(r.skipped_by_reason).sort().map(([k, v]) => `${k}: ${v}`).join(", ")})` : ""}`,
    "",
    "Tallene står her også når de er for små til å vises i e-posten. «–» er ukjent, ikke null. «Linjer i e-posten» er det eieren får se. Har åpningene ukjente dager, er tallet et minstetall.",
    "",
    "| Produsent | Utfall | Grunn | Mottaker | Adresse fra | Vist i Google-søk | Klikk fra Google-søk | Vist i Googles AI-svar | Åpnet av ChatGPT eller Claude | Telt fra | Ukjente dager | Linjer i e-posten | Søk | Forslag |",
    "|---|---|---|---|---|---|---|---|---|---|---|---|---|---|",
  ];
  for (const row of r.rows) {
    lines.push(`| ${cell(row.producer_name)} | ${row.outcome} | ${cell(row.reason ?? "")} | ${cell(row.recipient ?? "")} | ${row.address_source ?? ""} | ${num(row.google_impressions)} | ${num(row.google_clicks)} | ${num(row.google_ai_impressions)} | ${num(row.assistant_opens)} | ${row.assistant_counted_from ?? ""} | ${row.assistant_unknown_days} | ${row.lines.map((l) => LINE_NAMES[l]).join(", ")} | ${row.searches} | ${row.suggestion ?? ""} |`);
  }
  if (r.truncated) lines.push("", "Lista er kuttet ved grensen for én kjøring.");
  return lines.join("\n") + "\n";
}
