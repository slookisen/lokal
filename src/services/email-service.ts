import nodemailer, { Transporter } from 'nodemailer';
import { isTestmiljo } from '../testmiljo/guard';
import { createOutboxTransport } from '../testmiljo/outbox';
import { slugify } from "../utils/slug";
import { getConfig } from "../config/vertical-config";
// dev-request 2026-07-26-booking-test-send-guard — per-transaction test-mode
// redirect, applied at the single send boundary below so no call site can
// bypass it.
import { applyTestSendRedirect, TestSendNotConfiguredError } from "./send-guard";
import { crmFromHeader, crmSenderAddress } from "./crm-platform-identity";
import { unsubscribeHeaderValues } from "./avmeld-service";
import { claimRequestMoreBody, claimRequestMoreSignOff, claimRequestMoreSubject } from "./claim-request-more-texts";
import {
  REGISTRATION_CONFIRMATION_SUBJECT,
  buildRegistrationConfirmationHtml,
  buildRegistrationConfirmationText,
} from "./registration-confirmation-texts";
import { isOwnerSessionSlidingEnabled, ownerSessionMaxDays } from "./owner-session-sliding";

/** One line under the eierkrav B1 buttons in the admin claim-review notice. */
const CLAIM_REVIEW_LINK_NOTE = "Lenken åpner en bekreftelsesside og virker én gang innen 72 timer.";

// ─── Eierkrav B2a: the stored claim assessment in the admin notice ─────────
// Only what claim_assessment holds: the result, the anchors / supports that
// hit, the red flags and the unavailable sources, with Norwegian labels. An
// id without a label is shown as stored (escaped in the HTML part).

const CLAIM_ASSESSMENT_RESULT_LABELS: Record<string, string> = { green: "grønn", yellow: "gul", red: "rød" };
const CLAIM_ASSESSMENT_SIGNAL_LABELS: Record<string, string> = {
  A1: "e-postdomenet er profilens nettsted (uavhengig kilde)",
  A1_sibling: "e-postdomenet er nettstedet til en søskenprofil (mulig duplikat)",
  A2_website: "adressen står på gårdens nettsted",
  A2_enrichment: "adressen står i en kildeført berikelse",
  A2_brreg: "adressen står i Brreg",
  A2_bondensmarked: "adressen står hos Bondens marked",
  A2_debio: "adressen står hos Debio",
  S1: "navnet er innehaver, daglig leder eller styreleder i Brreg",
  S2: "nettstedet på e-postdomenet viser profilens org.nr., telefon eller adresse",
  S3: "domenet ble registrert for minst ett år siden",
  S4: "telefonnummeret stemmer med en uavhengig kilde (teller ikke alene)",
  has_owner: "profilen har allerede en eier",
  shared_address: "adressen er kjent e-post for flere profiler",
  free_mail: "gratis e-posttjeneste uten uavhengig treff på adressen",
  domain_young: "domenet er yngre enn 90 dager",
  no_mx: "domenet tar ikke imot e-post (ingen MX)",
  disposable: "engangsadresse",
  lookalike: "domenet ligner gårdens domene",
  other_farm_domain: "domenet tilhører en annen gård",
  velocity_email: "mange krav fra samme e-post siste døgn",
  velocity_ip: "mange krav fra samme IP siste døgn",
  velocity_domain: "mange krav fra samme domene siste døgn",
};
const CLAIM_ASSESSMENT_SOURCE_LABELS: Record<string, string> = {
  brreg_roller: "Brreg (roller)",
  rdap: "domeneregisteret (RDAP)",
  dns_mx: "DNS (MX)",
  website_farm: "gårdens nettsted",
  website_email_domain: "nettstedet på e-postdomenet",
};
const CLAIM_ASSESSMENT_NOTE = "Vurderingen er bare registrert og avgjør ikke kravet.";
/** The note under the block in the eierkrav B2b-1 «godkjent automatisk» notice. */
const CLAIM_AUTO_APPROVED_NOTE = "Kravet ble godkjent automatisk fordi vurderingen er grønn.";

/** Eierkrav B2b-2: the outcome of the notice to the farm's known address. */
export type ClaimFarmNoticeSkipReason = "no_known_email" | "same_as_claimant" | "shared_address" | "send_failed";
export type ClaimFarmNoticeOutcome = { sent: true } | { sent: false; reason: ClaimFarmNoticeSkipReason };
export const CLAIM_FARM_NOTICE_LABEL = "Varsel til gårdens kjente adresse";
export const CLAIM_FARM_NOTICE_REASON_LABELS: Record<ClaimFarmNoticeSkipReason, string> = {
  no_known_email: "ingen kjent adresse",
  same_as_claimant: "samme som innsender",
  shared_address: "delt adresse",
  send_failed: "sendefeil",
};
/** «sendt» / «ikke sendt (<grunn>)» for the admin notice. */
export function claimFarmNoticeLabel(outcome: ClaimFarmNoticeOutcome): string {
  return outcome.sent ? "sendt" : `ikke sendt (${CLAIM_FARM_NOTICE_REASON_LABELS[outcome.reason] ?? "sendefeil"})`;
}

/**
 * The assessment block's lines (plain text, unescaped), or null when the value
 * is not a stored assessment with a known result — then the notice has no block.
 */
export function claimAssessmentNoticeLines(assessment: unknown): string[] | null {
  if (!assessment || typeof assessment !== "object" || Array.isArray(assessment)) return null;
  const a = assessment as Record<string, unknown>;
  const result = typeof a.result === "string" ? CLAIM_ASSESSMENT_RESULT_LABELS[a.result] : undefined;
  if (!result) return null;
  const ids = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && x.length > 0) : []);
  const labelled = (id: string, labels: Record<string, string>) =>
    Object.prototype.hasOwnProperty.call(labels, id) ? `${id} — ${labels[id]}` : id;
  const lines = [`Automatisk vurdering: ${result}`];
  for (const id of ids(a.anchors)) lines.push(`Anker: ${labelled(id, CLAIM_ASSESSMENT_SIGNAL_LABELS)}`);
  for (const id of ids(a.supports)) lines.push(`Støtte: ${labelled(id, CLAIM_ASSESSMENT_SIGNAL_LABELS)}`);
  for (const id of ids(a.red_flags)) lines.push(`Rødt flagg: ${labelled(id, CLAIM_ASSESSMENT_SIGNAL_LABELS)}`);
  for (const id of ids(a.unavailable_sources)) lines.push(`Kilde utilgjengelig: ${labelled(id, CLAIM_ASSESSMENT_SOURCE_LABELS)}`);
  lines.push(CLAIM_ASSESSMENT_NOTE);
  return lines;
}

// Simple logger — replace with winston/pino in production
const logger = {
  info: (msg: string, meta?: any) => console.log(`[Email] ${msg}`, meta ? JSON.stringify(meta) : ""),
  warn: (msg: string, meta?: any) => console.warn(`[Email] ⚠️  ${msg}`, meta ? JSON.stringify(meta) : ""),
  error: (msg: string, meta?: any) => console.error(`[Email] ✗ ${msg}`, meta ? JSON.stringify(meta) : ""),
};

export interface EmailAttachment {
  filename: string;
  content: string | Buffer;
  contentType: string;
}

/** Masks e-mail addresses in a log/error string (redactRecipientInLogs). */
export function maskEmails(s: string): string {
  return s.replace(/[^\s<>"'(),;:]+@[^\s<>"'(),;:]+/g, "[email]");
}

// ─── Contact-form copy (sendAdminContactFormCopy) ─────────────────
const CONTACT_FORM_PLATFORM_LABELS: Record<"rfb" | "experiences" | "dental", string> = {
  rfb: "Rett fra Bonden",
  experiences: "Opplevagent",
  dental: "Finn-tannlege",
};
const CONTACT_FORM_COPY_SUBJECT_MAX = 150;
// cs-kjopere slice 2: the copy tells Daniel the CS routine answers simple
// questions itself (all three platforms share the same CS flow) and that only
// cases that need him come to the approval queue.
const CONTACT_FORM_CS_FLOW_LINE = "CS-rutinen svarer selv på enkle spørsmål. Trenger saken deg, kommer den i godkjenningskøen.";
// C0 + DEL + C1 controls (CR/LF among them) and the Unicode line/paragraph separators.
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g;
// Bidi embedding/override/isolate marks: they can make a subject display reversed.
const BIDI_CHARS_RE = /[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;

/** Visitor text for a header or a one-line field: controls → space, bidi marks dropped, runs collapsed. */
function toOneLine(s: string): string {
  return String(s ?? "").replace(CONTROL_CHARS_RE, " ").replace(BIDI_CHARS_RE, "").replace(/\s+/g, " ").trim();
}

/** Caps at `max` code points (never splits a surrogate pair), ending in "…" when cut. */
function capChars(s: string, max: number): string {
  const chars = Array.from(s);
  return chars.length <= max ? s : chars.slice(0, max - 1).join("").trimEnd() + "…";
}

export interface EmailOptions {
  to: string;
  subject: string;
  /**
   * Optional since dev-request 2026-08-15-outreach-ab-standard-vs-personlig-
   * drikke: omitted means a genuinely text-only mail (no empty text/html part
   * is ever attached) — the RFB master template's own spam-checklist calls
   * for plain text, and the "personal" outreach variant mirrors it. Every
   * pre-existing caller passes it, unchanged.
   */
  htmlContent?: string;
  textContent: string;
  replyTo?: string;
  listUnsubscribe?: string;
  /** List-Unsubscribe-Post value (RFC 8058 one-click); only set together with listUnsubscribe. */
  listUnsubscribePost?: string;
  attachments?: EmailAttachment[];
  /**
   * dev-request 2026-07-26-booking-test-send-guard. When true, this email
   * belongs to a transaction explicitly flagged as a test: it is redirected
   * to TEST_SEND_REDIRECT_EMAIL and visibly marked, and if that address is
   * NOT configured nothing is sent at all (fail-closed — never a fallback to
   * `to`). The flag can only originate from an admin-gated call; it is not
   * part of any public input schema. Omitted/false leaves this method's
   * behaviour bit-for-bit unchanged.
   */
  isTestSend?: boolean;
  /**
   * Prepayment dev-request (skive 4, buyer receipts): the recipient is a
   * consumer, so no log line may carry the address — `to` is logged as
   * "[redacted]" and e-mail addresses inside error messages are masked.
   * Omitted/false leaves the logging unchanged.
   */
  redactRecipientInLogs?: boolean;
  /**
   * Contact-form copy (2026-11-01): the subject carries free text a visitor
   * wrote, so the send log must not repeat it. When set, every log line in
   * sendEmail shows this value instead of the subject; the mail itself still
   * carries the real subject. Omitted leaves the logging unchanged.
   */
  logSubjectAs?: string;
  /**
   * Full RFC 5322 From header, e.g. `"Opplevagent" <kontakt@rettfrabonden.com>`.
   *
   * Steg 3 of the CRM platform split. A reviewer measured that wiring only
   * sendRaw closed funn 2 on paths where funn 2 was never observed: the booking
   * notice Daniel screenshotted goes through THIS method, and came out as a bare
   * `kontakt@rettfrabonden.com` with no display name at all while carrying
   * Opplevagent content. Omitted keeps the previous behaviour exactly.
   */
  from?: string;
  /**
   * F8 (dev-request 2026-10-21-rfb-bestillinger-klar-for-forste-ekte-handel):
   * transactional mail about a buyer's own order (producer order e-mail,
   * buyer receipts) must not carry the outreach header
   * `X-Lokal-Agent: outreach-system/v1`: it is not outreach, and the header
   * makes it look like it. true = send without that header. Omitted/false
   * leaves the header exactly as before.
   */
  omitAgentHeader?: boolean;
  /**
   * dev-request 2026-10-22-opplevagent-utsending-v4 (endring 7): Message-ID of
   * the message this one answers (angle brackets included). Sets both
   * `In-Reply-To` and `References` so the mail lands in the same thread.
   * Omitted leaves the headers exactly as before.
   */
  inReplyToMessageId?: string;
  /**
   * dev-request 2026-11-29-resend-hendelsespuls-og-dmarc-kilde-per-rad (point 10):
   * the References ids (angle brackets included, oldest first) when they differ
   * from In-Reply-To — e.g. the id the recipient saw plus our own. Only used
   * together with inReplyToMessageId. Omitted/empty → References = In-Reply-To,
   * exactly as before.
   */
  referencesMessageIds?: string[];
}

/**
 * The References header value: the given ids (space-separated) when there are
 * any, else In-Reply-To alone (the behaviour before point 10 of
 * dev-request 2026-11-29-resend-hendelsespuls-og-dmarc-kilde-per-rad).
 */
export function referencesHeaderValue(inReplyTo: string, referencesIds?: string[]): string {
  const ids = (referencesIds ?? []).map((v) => (typeof v === "string" ? v.trim() : "")).filter((v) => v !== "");
  return ids.length > 0 ? ids.join(" ") : inReplyTo;
}

// ─────────────────────────────────────────────────────────────────
// P0 CI fix (2026-09-11): main's CI is RED because the real SMTP_HOST/
// SMTP_PORT/SMTP_USER/SMTP_PASS env vars are now set in this environment
// (an operator-side change on Daniel's infra, outside this repo), which
// flips setupTransporter() out of dry-run and makes sendEmail()/sendRaw()
// attempt REAL network sends during the test suite. Several tests depend on
// dry-run's `messageId === "DRY_RUN"` behaviour — either to read back a
// verification code that a real send never exposes
// (marketplace-quarantine-gates.test.ts a7/a8/a10), or simply to avoid
// attempting genuine outbound delivery from seven crm-platform-identity
// booking-sender code paths during a test run.
//
// `emailService` below is a MODULE-LEVEL SINGLETON constructed exactly once
// on first import — `isConfigured`/`this.transporter` are baked in by the
// constructor and never re-evaluated later. So deleting the SMTP_* env vars
// in a test's beforeEach/try block would not reliably help: by the time any
// individual test runs, this module has almost certainly already been
// imported (and the singleton already constructed) by something else in the
// same process, and unsetting env vars afterward has no effect on an
// already-built nodemailer transporter.
//
// isEmailForceDryRun() sidesteps that entirely by being read at SEND TIME
// (inside sendEmail()/sendRaw(), on every call) rather than being folded
// into `isConfigured` at construction time — so it does not matter when the
// flag is set relative to module import order; it only has to be set before
// the actual send call happens, which in this suite is always true (the
// bootstrap sets it as one of the first things tests/test.ts does, long
// before any test body runs).
//
// Guarded so it can NEVER take effect in production — both conditions must
// hold, not just one:
//   1. NODE_ENV === 'test' exactly (set by tests/test.ts's own bootstrap;
//      Fly.io production config never sets NODE_ENV to this value).
//   2. EMAIL_FORCE_DRY_RUN === 'true' — a name no real production env
//      config plausibly sets, and even if it somehow were set, condition 1
//      still has to hold too.
// A production deploy that has NODE_ENV=test would be a much larger,
// independently-alarming misconfiguration than this flag; this is not the
// only thing that would break in that scenario.
//
// isEmailForceDryRun() must NEVER defeat a test that has deliberately
// substituted its OWN transporter to exercise the real sendEmail()/sendRaw()
// logic without a live network call — that is an established, repo-wide
// pattern (grep `\.isConfigured = true` together with `\.transporter = {` —
// crm-platform-identity.test.ts and 8 opplevelser-*.test.ts files all do
// `emailSvc.isConfigured = true; emailSvc.transporter = { sendMail: ... };`,
// restored in a `finally`) used to assert on exactly what would land on the
// wire (e.g. the From header). A blanket "every send is forced dry-run"
// would silently break every one of those assertions (verified: it does —
// 16 crm-platform-identity tests alone). See EmailService.envTransporter
// below for how the two are told apart.
// ─────────────────────────────────────────────────────────────────
function isEmailForceDryRun(): boolean {
  return process.env.NODE_ENV === 'test' && process.env.EMAIL_FORCE_DRY_RUN === 'true';
}


/** Slice 6 (punkt 4 A, dev-request 2026-11-06-rfb-krav-for-portal-og-okter-ved-
 *  eierskifte): the line in «Ny verifisert produsent» when the owner's badge was
 *  withheld (P2 / rule-1 code to a free-mail address). */
export const ADMIN_CLAIM_BADGE_WITHHELD_LINE =
  "Merket «Verifisert» er holdt tilbake og venter på manuell vurdering (claim-review-queue, «Manuell vurdering av merket»).";

export class EmailService {
  private transporter!: Transporter;
  private isConfigured: boolean;
  // Captured ONCE, immediately after setupTransporter() runs in the
  // constructor: the actual environment-derived transporter (a real
  // nodemailer client, or `null` if SMTP_* wasn't fully set). Used at send
  // time only to tell apart "this.transporter is still the one built from
  // real env" from "a test has since substituted its own stub" — see the
  // isEmailForceDryRun() doc comment above. Comparing by IDENTITY (rather
  // than a sticky "was this ever overridden" boolean) matters: every test
  // that overrides `transporter` restores the ORIGINAL reference afterwards
  // (in a `finally`), so identity correctly re-arms forced dry-run for
  // whatever runs later in the same process — a sticky flag would instead
  // disable forced dry-run for the rest of the suite the first time any ONE
  // of those ~9 files' blocks ran, regardless of what ran after it.
  private readonly envTransporter: Transporter;

  // ─── Vertical-config accessors (Phase 4.2) ───────────────────────
  // Read display_name + entity_plural_long + support email lazily on
  // each call so different verticals can share a single EmailService
  // instance, and so the constructor doesn't depend on
  // loadConfigsAtBoot() ordering.
  private get brand(): string {
    return getConfig().display_name;
  }
  private get entityPluralLong(): string {
    return getConfig().domain_dictionary.entity_plural_long;
  }
  private get supportEmail(): string {
    return `kontakt@${getConfig().connectors.resend_domain}`;
  }
  // From-address: env override > config-derived. Lazy so loadConfigsAtBoot()
  // can run between module load (where the singleton is constructed) and
  // first sendEmail() call.
  private get fromAddress(): string {
    return process.env.SMTP_FROM || this.supportEmail;
  }

  constructor() {
    this.isConfigured = this.setupTransporter();
    this.envTransporter = this.transporter;
  }

  private setupTransporter(): boolean {
    // Testmiljø (src/testmiljo): never SMTP. Every send is captured in the local
    // outbox and gets a real-looking message id, so flows that treat DRY_RUN as
    // "not sent" run to the end. isTestmiljo() is false in production.
    if (isTestmiljo()) {
      this.transporter = createOutboxTransport() as unknown as Transporter;
      return true;
    }
    const smtpHost = process.env.SMTP_HOST;
    const smtpPort = process.env.SMTP_PORT;
    const smtpUser = process.env.SMTP_USER;
    const smtpPass = process.env.SMTP_PASS;

    if (!smtpHost || !smtpPort || !smtpUser || !smtpPass) {
      logger.warn('SMTP not configured. Email service in dry-run mode.');
      this.transporter = null as any;
      return false;
    }

    this.transporter = nodemailer.createTransport({
      host: smtpHost,
      port: parseInt(smtpPort),
      secure: parseInt(smtpPort) === 465,
      auth: {
        user: smtpUser,
        pass: smtpPass,
      },
    });

    return true;
  }

  async sendClaimInvitation(
    agentId: string,
    sellerEmail: string,
    sellerName: string,
    agentName: string,
    agentPageUrl: string
  ): Promise<{ success: boolean; messageId?: string; error?: string }> {
    try {
      const unsubscribeLink = `${process.env.APP_URL || 'https://rettfrabonden.com'}/unsubscribe?email=${encodeURIComponent(sellerEmail)}&agent=${agentId}`;
      const claimUrl = `${process.env.APP_URL || 'https://rettfrabonden.com'}/agent/${agentId}/claim`;

      const subject = `${this.brand} — Vi har funnet deg og dine produkter!`;

      const htmlContent = this.generateClaimInvitationHtml(
        sellerName,
        agentName,
        agentPageUrl,
        claimUrl,
        unsubscribeLink
      );

      const textContent = this.generateClaimInvitationText(
        sellerName,
        agentName,
        agentPageUrl,
        claimUrl
      );

      return await this.sendEmail({
        to: sellerEmail,
        subject,
        htmlContent,
        textContent,
        replyTo: this.supportEmail,
        listUnsubscribe: `<${unsubscribeLink}>`,
      });
    } catch (error) {
      logger.error('Error sending claim invitation', {
        agentId,
        sellerEmail,
        error: error instanceof Error ? error.message : String(error),
      });
      return {
        success: false,
        error: error instanceof Error ? error.message : 'Unknown error',
      };
    }
  }

  async sendVerificationCode(
    email: string,
    code: string,
    agentName: string
  ): Promise<{ success: boolean; messageId?: string; error?: string }> {
    try {
      const { subject, htmlContent, textContent } = this.buildVerificationCodeEmail(code, agentName);

      return await this.sendEmail({
        to: email,
        subject,
        htmlContent,
        textContent,
        replyTo: this.supportEmail,
      });
    } catch (error) {
      logger.error('Error sending verification code', {
        email,
        agentName,
        error: error instanceof Error ? error.message : String(error),
      });
      return {
        success: false,
        error: error instanceof Error ? error.message : 'Unknown error',
      };
    }
  }

  /**
   * «Profilen til X er nå din» — sent when Daniel approves a claim by hand
   * (POST /admin/agents/claim-review-approve). K5 (dev-request
   * 2026-11-01-rfb-kravflyt-tal-eiere-fra-e-post, text approved by Daniel):
   * `loginUrl` is a one-time, 15-minute /magic-link-verify link straight into
   * the owner portal (/eier), and the mail names the portal address
   * (<host>/eier/<agentId>) the owner logs in on later with this address.
   */
  async sendClaimConfirmation(
    email: string,
    agentName: string,
    loginUrl: string,
    agentId: string
  ): Promise<{ success: boolean; messageId?: string; error?: string }> {
    try {
      const { subject, htmlContent, textContent } = this.buildClaimConfirmationEmail(agentName, loginUrl, agentId);

      return await this.sendEmail({
        to: email,
        subject,
        htmlContent,
        textContent,
        replyTo: this.supportEmail,
      });
    } catch (error) {
      logger.error('Error sending claim confirmation', {
        email,
        agentName,
        error: error instanceof Error ? error.message : String(error),
      });
      return {
        success: false,
        error: error instanceof Error ? error.message : 'Unknown error',
      };
    }
  }

  /**
   * Confirmation to a producer who registered through the public
   * POST /api/marketplace/register (S1, 2026-11-10). Only ever called by
   * services/registration-confirmation.ts, which owns the flag, the 24 h
   * per-address limit and the fire-and-forget wiring. Default sender, replies
   * go to customer service (supportEmail). The recipient is the producer's
   * own address, so it is kept out of the send log.
   */
  async sendRegistrationConfirmation(
    email: string,
    agentName: string
  ): Promise<{ success: boolean; messageId?: string; error?: string }> {
    return this.sendEmail({
      to: email,
      subject: REGISTRATION_CONFIRMATION_SUBJECT,
      htmlContent: buildRegistrationConfirmationHtml(agentName),
      textContent: buildRegistrationConfirmationText(agentName),
      replyTo: this.supportEmail,
      redactRecipientInLogs: true,
      // Transactional reply to the producer's own action, not outreach (F8).
      omitAgentHeader: true,
    });
  }

  /**
   * Subject and bodies of the claim verification-code mail, exactly as
   * sendVerificationCode sends them. Also used by claim-crm-tracking.ts to
   * file a copy in the CRM with the code replaced by a mask.
   */
  buildVerificationCodeEmail(code: string, agentName: string): { subject: string; htmlContent: string; textContent: string } {
    return {
      subject: `Din bekreftelseskode for ${agentName} på ${this.brand}`,
      htmlContent: this.generateVerificationCodeHtml(code, agentName),
      textContent: this.generateVerificationCodeText(code, agentName),
    };
  }

  /**
   * Subject and bodies of «Profilen til X er nå din», exactly as
   * sendClaimConfirmation sends them. Also used by claim-crm-tracking.ts to
   * file a copy in the CRM with the login link replaced by a placeholder.
   */
  buildClaimConfirmationEmail(agentName: string, loginUrl: string, agentId: string): { subject: string; htmlContent: string; textContent: string } {
    return {
      subject: `Profilen til ${agentName} er nå din på ${this.brand}`,
      htmlContent: this.generateClaimConfirmationHtml(agentName, loginUrl, agentId),
      textContent: this.generateClaimConfirmationText(agentName, loginUrl, agentId),
    };
  }

  /**
   * Eierkrav B2b-2 (dev-request 2026-10-30-rfb-eierkrav-automatisk-vurdering-
   * og-ettklikk): after a claim was approved automatically, the farm's KNOWN
   * address (as it was before the approval) is told that someone registered
   * as the profile's owner, and to reply if it was not them. Nothing about the
   * claimant (no name, no e-mail) and no login or action link; Reply-To is
   * the platform's support address like the other claim mails. Never throws.
   */
  async sendClaimFarmNotice(
    farmEmail: string,
    agentName: string,
    at: Date = new Date(),
  ): Promise<{ success: boolean; messageId?: string; error?: string }> {
    try {
      const { subject, htmlContent, textContent } = this.buildClaimFarmNoticeEmail(agentName, at);
      return await this.sendEmail({
        to: farmEmail,
        subject,
        htmlContent,
        textContent,
        replyTo: this.supportEmail,
        // A transactional notice to the farm, not outreach.
        omitAgentHeader: true,
      });
    } catch (error) {
      logger.error('Error sending claim farm notice', {
        agentName,
        error: error instanceof Error ? error.message : String(error),
      });
      return { success: false, error: error instanceof Error ? error.message : 'Unknown error' };
    }
  }

  /**
   * Subject and bodies of the B2b-2 farm notice, exactly as sendClaimFarmNotice
   * sends them. Also used by claim-crm-tracking.ts to file the CRM copy.
   */
  buildClaimFarmNoticeEmail(agentName: string, at: Date = new Date()): { subject: string; htmlContent: string; textContent: string } {
    const date = at.toLocaleDateString('nb-NO', { timeZone: 'Europe/Oslo', day: 'numeric', month: 'long', year: 'numeric' });
    const lead = `Ny eier registrert for ${agentName} på ${this.brand}.`;
    const what = `${date} registrerte noen seg som eier av profilen ${agentName} på ${this.brand}.`;
    const ask = 'Var det ikke dere? Svar på denne e-posten.';
    const htmlContent = `
<!DOCTYPE html>
<html lang="no">
<head>
  <meta charset="UTF-8">
</head>
<body style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', 'Helvetica Neue', sans-serif; color: #333; max-width: 600px; margin: 0 auto;">
  <div style="background: #ffffff; padding: 40px 20px;">
    <div style="font-size: 20px; font-weight: bold; color: #2d5f2e; margin-bottom: 20px;">${this.escapeHtml(this.brand)}</div>
    <p><strong>${this.escapeHtml(lead)}</strong></p>
    <p>${this.escapeHtml(what)}</p>
    <p>${this.escapeHtml(ask)}</p>
  </div>
</body>
</html>`;
    const textContent = `${lead}\n\n${what}\n\n${ask}\n`;
    return { subject: `Ny eier registrert for ${agentName} på ${this.brand}`, htmlContent, textContent };
  }

  /**
   * Eierkrav B3a: «Be om mer bekreftelse» — asks the person who submitted a
   * queued owner claim for a bit more proof. One mail to the claim's own
   * address; Reply-To the platform's support address like the other claim
   * mails; no link, only the profile name (texts: claim-request-more-texts.ts).
   * The recipient is never logged. Never throws.
   */
  async sendClaimRequestMore(
    email: string,
    agentName: string,
  ): Promise<{ success: boolean; messageId?: string; error?: string }> {
    try {
      const { subject, htmlContent, textContent } = this.buildClaimRequestMoreEmail(agentName);
      return await this.sendEmail({
        to: email,
        subject,
        htmlContent,
        textContent,
        replyTo: this.supportEmail,
        omitAgentHeader: true,
        redactRecipientInLogs: true,
      });
    } catch (error) {
      logger.error('Error sending claim request-more mail', {
        error: error instanceof Error ? maskEmails(error.message) : String(error),
      });
      return { success: false, error: error instanceof Error ? error.message : 'Unknown error' };
    }
  }

  /**
   * Subject and bodies of the B3a «Be om mer bekreftelse» mail, exactly as
   * sendClaimRequestMore sends them. Also used by claim-crm-tracking.ts to
   * file the CRM copy (kind "request_more"; nothing secret in it).
   */
  buildClaimRequestMoreEmail(agentName: string): { subject: string; htmlContent: string; textContent: string } {
    const body = claimRequestMoreBody(agentName);
    const signOff = claimRequestMoreSignOff(this.brand);
    const htmlContent = `
<!DOCTYPE html>
<html lang="no">
<head>
  <meta charset="UTF-8">
</head>
<body style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', 'Helvetica Neue', sans-serif; color: #333; max-width: 600px; margin: 0 auto;">
  <div style="background: #ffffff; padding: 40px 20px;">
    <div style="font-size: 20px; font-weight: bold; color: #2d5f2e; margin-bottom: 20px;">${this.escapeHtml(this.brand)}</div>
    <p>${this.escapeHtml(body)}</p>
    <p>${this.escapeHtml(signOff)}</p>
  </div>
</body>
</html>`;
    const textContent = `${body}\n\n${signOff}\n`;
    return { subject: claimRequestMoreSubject(agentName), htmlContent, textContent };
  }

  async sendEmail(options: EmailOptions): Promise<{ success: boolean; messageId?: string; error?: string }> {
    const redact = options.redactRecipientInLogs === true;
    const logTo = (to: string) => (redact ? "[redacted]" : to);
    const logErr = (msg: string) => (redact ? maskEmails(msg) : msg);
    const logSubject = (subject: string) => options.logSubjectAs ?? subject;
    // ── Test-send guard (dev-request 2026-07-26-booking-test-send-guard) ──
    // Applied FIRST, ahead of the dry-run short-circuit and every other
    // branch below, so there is no code path on which a test-flagged email
    // reaches its real recipient. Fail-closed: an unconfigured redirect
    // address sends nothing and reports why, rather than falling back to
    // `options.to`. Untouched when isTestSend is absent/false.
    if (options.isTestSend) {
      try {
        const redirected = applyTestSendRedirect({
          to: options.to,
          subject: options.subject,
          htmlContent: options.htmlContent,
          textContent: options.textContent,
        });
        logger.warn('Test-send redirect applied', {
          intendedRecipient: logTo(options.to),
          redirectedTo: logTo(redirected.to),
          subject: logSubject(redirected.subject),
        });
        options = { ...options, ...redirected };
      } catch (err) {
        const error =
          err instanceof TestSendNotConfiguredError
            ? err.code
            : err instanceof Error
              ? err.message
              : 'test_send_redirect_failed';
        logger.error('Test-send BLOCKED — nothing sent', {
          intendedRecipient: logTo(options.to),
          subject: logSubject(options.subject),
          error,
        });
        return { success: false, error };
      }
    }

    // See isEmailForceDryRun()'s doc comment: forced dry-run only ever steps
    // in front of the environment-derived transporter, never one a test has
    // substituted for its own inspection.
    if (!this.isConfigured || (this.transporter === this.envTransporter && isEmailForceDryRun())) {
      logger.info('DRY RUN: Would send email', {
        to: logTo(options.to),
        subject: logSubject(options.subject),
      });
      return { success: true, messageId: 'DRY_RUN' };
    }

    try {
      const headers: Record<string, string> = options.omitAgentHeader
        ? {}
        : { 'X-Lokal-Agent': 'outreach-system/v1' };
      if (options.listUnsubscribe) {
        headers['List-Unsubscribe'] = options.listUnsubscribe;
        if (options.listUnsubscribePost) headers['List-Unsubscribe-Post'] = options.listUnsubscribePost;
      }
      if (options.inReplyToMessageId) {
        headers['In-Reply-To'] = options.inReplyToMessageId;
        headers['References'] = referencesHeaderValue(options.inReplyToMessageId, options.referencesMessageIds);
      }

      const mailOptions: Record<string, unknown> = {
        from: options.from || this.fromAddress,
        to: options.to,
        subject: options.subject,
        // See EmailOptions.htmlContent — absent means text-only on the wire.
        ...(options.htmlContent !== undefined ? { html: options.htmlContent } : {}),
        text: options.textContent,
        replyTo: options.replyTo,
        headers,
        // Force base64 transfer-encoding to preserve `=` in URLs (e.g. magic-link
        // ?magic=<token>). Default quoted-printable line-wraps long URLs at the
        // `=` boundary, and some receivers decode `=XX` as a single byte before
        // Gmail's plaintext extractor strips the now-invalid char. Verified
        // 2026-05-05 (rfb-supervisor claim-flow E2E test).
        textEncoding: 'base64' as const,
      };
      if (options.attachments?.length) {
        mailOptions.attachments = options.attachments.map((a) => ({
          filename: a.filename,
          content: a.content,
          contentType: a.contentType,
        }));
      }

      const info = await this.transporter.sendMail(mailOptions);

      logger.info('Email sent successfully', {
        to: logTo(options.to),
        subject: logSubject(options.subject),
        messageId: info.messageId as string,
      });

      return { success: true, messageId: info.messageId as string };
    } catch (error) {
      logger.error('Failed to send email', {
        to: logTo(options.to),
        error: logErr(error instanceof Error ? error.message : String(error)),
      });
      return {
        success: false,
        error: logErr(error instanceof Error ? error.message : 'Unknown error'),
      };
    }
  }


  /**
   * Phase 5.4a M2 — Send the owner-portal magic-link email.
   *
   * Norwegian Bokmål body that:
   *   - Greets the owner and references the agent name explicitly,
   *   - Explains in one sentence what the link does,
   *   - Includes the verify URL (https://rettfrabonden.com/magic-link-verify?token=...),
   *   - States the 7-day expiry,
   *   - Sends from kontakt@rettfrabonden.com (config-derived).
   */
  async sendOwnerMagicLink(opts: {
    to: string;
    agentName: string;
    verifyUrl: string;
  }): Promise<{ success: boolean; messageId?: string; error?: string }> {
    const { to, agentName, verifyUrl } = opts;
    return await this.sendEmail({
      to,
      subject: `Logg inn på eierportalen for ${agentName} — Rett fra Bonden`,
      htmlContent: buildOwnerMagicLinkHtml(agentName, verifyUrl),
      textContent: buildOwnerMagicLinkText(agentName, verifyUrl),
    });
  }

  /**
   * dev-request 2026-10-22-rfb-mine-valg-eierbrytere, S1b punkt 7: the owner
   * asked for orders to go to a new address. Sent to that NEW address; the
   * link opens a confirm page (GET changes nothing). A new mail of its own —
   * no existing template is touched.
   */
  async sendOwnerOrderEmailConfirm(opts: {
    to: string;
    agentName: string;
    confirmUrl: string;
    validHours: number;
  }): Promise<{ success: boolean; messageId?: string; error?: string }> {
    const { to, agentName, confirmUrl, validHours } = opts;
    const safeName = epEscape(agentName);
    const safeUrl = epEscape(confirmUrl);
    const html = `<!DOCTYPE html>
<html lang="nb">
<head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1.0"></head>
<body style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI','Helvetica Neue',sans-serif;line-height:1.6;color:#333;max-width:600px;margin:0 auto;padding:40px 20px;">
  <div style="font-size:22px;font-weight:700;color:#2D5016;border-bottom:3px solid #2D5016;padding-bottom:16px;margin-bottom:24px;">Rett fra <span style="color:#D4A373;">Bonden</span></div>
  <h1 style="font-size:20px;color:#1a1a1a;">Bekreft ny adresse for bestillinger</h1>
  <p>Eieren av <strong>${safeName}</strong> har bedt om at bestillinger fra kunder på Rett fra Bonden skal sendes til denne e-postadressen.</p>
  <p>Trykk på knappen under for å bekrefte. Til du har bekreftet, går bestillingene til den gamle adressen.</p>
  <p style="text-align:center;"><a href="${safeUrl}" style="display:inline-block;background:#2D5016;color:#ffffff;padding:14px 32px;text-decoration:none;border-radius:8px;font-weight:700;">Bekreft adressen</a></p>
  <p style="font-size:14px;color:#666;">Eller kopier og lim inn denne lenken i nettleseren:<br><code style="word-break:break-all;">${safeUrl}</code></p>
  <p>Lenken er gyldig i ${validHours} timer.</p>
  <p>Hvis du ikke kjenner til dette, kan du trygt ignorere e-posten. Da endres ingenting.</p>
  <p style="margin-top:36px;padding-top:18px;border-top:1px solid #eee;font-size:13px;color:#666;">Mvh,<br>Rett fra Bonden — kontakt@rettfrabonden.com<br>https://rettfrabonden.com</p>
</body>
</html>`;
    const text = `Bekreft ny adresse for bestillinger

Eieren av ${agentName} har bedt om at bestillinger fra kunder på Rett fra Bonden skal sendes til denne e-postadressen.

Åpne lenken under for å bekrefte. Til du har bekreftet, går bestillingene til den gamle adressen.

${confirmUrl}

Lenken er gyldig i ${validHours} timer.

Hvis du ikke kjenner til dette, kan du trygt ignorere e-posten. Da endres ingenting.

Mvh,
Rett fra Bonden — kontakt@rettfrabonden.com
https://rettfrabonden.com`;
    return await this.sendEmail({
      to,
      subject: `Bekreft ny adresse for bestillinger — ${agentName}`,
      htmlContent: html,
      textContent: text,
    });
  }

  /**
   * dev-request 2026-07-21-opplevagent-claim-flyt-drikkeprodusenter — the
   * gårdssalg/opplevagent producer-claim magic-link email. REUSES the shape
   * of sendOwnerMagicLink() above (same one-button, 7-day-expiry template
   * structure) but is its OWN method with Opplevagent branding/copy and a
   * kontakt@opplevagent.no reply-to — sendOwnerMagicLink() itself is
   * untouched (still RFB-only, per this dev-request's explicit non-goal of
   * never modifying rettfrabonden.com's existing claim flow). Bypasses the
   * getConfig()-derived brand/supportEmail/fromAddress getters above
   * entirely (those default to the 'rfb' vertical and verticals/experiences/
   * config.yaml's resend_domain is still a stale 'rettfrabonden.com'
   * placeholder — confirmed by reading that file) — same hardcoded-
   * kontakt@opplevagent.no convention every other opplevagent-facing email
   * in this codebase already uses (see src/services/booking-store.ts's
   * replyTo on every gårdssalg booking email).
   */
  async sendGardssalgClaimMagicLink(opts: {
    to: string;
    providerName: string;
    verifyUrl: string;
    /** dev-request 2026-07-26-booking-test-send-guard — see EmailOptions. */
    isTestSend?: boolean;
  }): Promise<{ success: boolean; messageId?: string; error?: string }> {
    const { to, providerName, verifyUrl, isTestSend } = opts;
    const rendered = renderGardssalgClaimMagicLink(providerName, verifyUrl);
    return await this.sendEmail({
      to,
      subject: rendered.subject,
      htmlContent: rendered.htmlContent,
      textContent: rendered.textContent,
      replyTo: "kontakt@opplevagent.no",
      // Steg 3 / funn 2: this mail carries Opplevagent content, so it must READ
      // as Opplevagent in the inbox list. The address stays rettfrabonden.com —
      // Resend verifies one domain — so the display name is what carries it.
      from: crmFromHeader("experiences"),
      isTestSend,
    });
  }

  /**
   * A2A dev-request 2026-11-12-opplevagent-o3-eierkrav-og-innlogging, O3-4:
   * «Du er nå eier av profilen» to the claimant's address after a completed
   * claim (flag GARDSSALG_CLAIM_WELCOME_EMAIL_ENABLED in the claim route).
   * Same transport, From and Reply-To as sendGardssalgClaimMagicLink(). The
   * mail carries the owner login page, never a token.
   */
  async sendGardssalgClaimWelcome(opts: {
    to: string;
    providerName: string;
    loginUrl: string;
    isTestSend?: boolean;
  }): Promise<{ success: boolean; messageId?: string; error?: string }> {
    const rendered = buildGardssalgClaimWelcomeEmail(opts.providerName, opts.loginUrl);
    return await this.sendEmail({
      to: opts.to,
      subject: rendered.subject,
      htmlContent: rendered.htmlContent,
      textContent: rendered.textContent,
      replyTo: "kontakt@opplevagent.no",
      from: crmFromHeader("experiences"),
      isTestSend: opts.isTestSend,
    });
  }

  /**
   * dev-request 2026-11-01-opplevagent-drikkeprodusent-selvregistrering,
   * skive 2 (Spec D): the e-mail-code link sent to the address a
   * self-registering producer typed in /for-tilbydere/registrer. It proves
   * access to that mailbox only. Same transport, From and Reply-To as
   * sendGardssalgClaimMagicLink() just above; the link opens a confirm page
   * whose button POSTs (a GET changes nothing, so mail scanners are harmless).
   */
  async sendGardssalgSelfRegisterConfirmLink(opts: {
    to: string;
    providerName: string;
    confirmUrl: string;
    validHours: number;
  }): Promise<{ success: boolean; messageId?: string; error?: string }> {
    const { to, providerName, confirmUrl, validHours } = opts;
    return await this.sendEmail({
      to,
      subject: `Bekreft registreringen av ${providerName} — Opplevagent`,
      htmlContent: buildGardssalgSelfRegisterConfirmHtml(providerName, confirmUrl, validHours),
      textContent: buildGardssalgSelfRegisterConfirmText(providerName, confirmUrl, validHours),
      replyTo: "kontakt@opplevagent.no",
      from: crmFromHeader("experiences"),
    });
  }

  /**
   * dev-request 2026-11-01-opplevagent-drikkeprodusent-selvregistrering,
   * skive 3: «Profilen er godkjent» to the address the self-registering
   * producer typed (and proved with the e-mail code), with an ordinary
   * owner-portal login link. Same transport, From and Reply-To as
   * sendGardssalgClaimMagicLink(). The text is built by
   * buildGardssalgSelfRegisterApprovedEmail(), which the CRM copy also uses
   * (with a placeholder instead of the link).
   */
  async sendGardssalgSelfRegisterApproved(opts: {
    to: string;
    providerName: string;
    loginUrl: string;
    profileUrl: string;
  }): Promise<{ success: boolean; messageId?: string; error?: string }> {
    const rendered = buildGardssalgSelfRegisterApprovedEmail(opts.providerName, opts.loginUrl, opts.profileUrl);
    return await this.sendEmail({
      to: opts.to,
      subject: rendered.subject,
      htmlContent: rendered.htmlContent,
      textContent: rendered.textContent,
      replyTo: "kontakt@opplevagent.no",
      from: crmFromHeader("experiences"),
    });
  }

  /** Skive 3: the short «Registreringen ble ikke godkjent» to the submitter.
   *  No link, no secret; the admin note is never in it. */
  async sendGardssalgSelfRegisterRejected(opts: {
    to: string;
    providerName: string;
  }): Promise<{ success: boolean; messageId?: string; error?: string }> {
    const rendered = buildGardssalgSelfRegisterRejectedEmail(opts.providerName);
    return await this.sendEmail({
      to: opts.to,
      subject: rendered.subject,
      htmlContent: rendered.htmlContent,
      textContent: rendered.textContent,
      replyTo: "kontakt@opplevagent.no",
      from: crmFromHeader("experiences"),
    });
  }

  /**
   * Skive 3: tells the admin that a self-registered gårdssalg producer has
   * confirmed its e-mail and waits in the review queue. The same channel and
   * skip rule as the RFB owner-claim notices (sendAdminClaimNotification /
   * sendAdminClaimReviewNotification): ADMIN_NOTIFICATION_EMAIL, skipped
   * when it is not set. Every value is HTML-escaped.
   */
  async sendAdminGardssalgSelfRegisterNotification(opts: {
    providerName: string;
    providerId: string;
    orgNr: string;
    submitterName: string;
    submitterEmail: string;
    brregStatus: string;
    possibleDuplicateOf: string | null;
    assessmentResult: string | null;
  }): Promise<{ success: boolean; messageId?: string; error?: string }> {
    const adminEmail = process.env.ADMIN_NOTIFICATION_EMAIL;
    if (!adminEmail) {
      logger.info('ADMIN_NOTIFICATION_EMAIL not set — skipping gardssalg self-registration notification');
      return { success: true, messageId: 'NO_ADMIN_EMAIL' };
    }
    try {
      const queuePath = GARDSSALG_SELF_REGISTER_QUEUE_PATH;
      const subject = `Ny selvregistrert gårdssalg venter på godkjenning: ${opts.providerName}`;
      const lines: Array<[string, string]> = [
        ['Produsent', `${opts.providerName} (${opts.providerId})`],
        ['Org.nr.', opts.orgNr],
        ['Innsender', opts.submitterName],
        ['E-post (bekreftet)', opts.submitterEmail],
        ['Brreg', opts.brregStatus],
        ['Mulig duplikat av', opts.possibleDuplicateOf ?? 'ingen'],
        ['Vurdering', opts.assessmentResult ?? 'ingen'],
      ];
      const row = (label: string, value: string) =>
        `<tr><td style="padding: 8px; border-bottom: 1px solid #eee; font-weight: bold;">${label}:</td><td style="padding: 8px; border-bottom: 1px solid #eee;">${this.escapeHtml(value)}</td></tr>`;
      const htmlContent = `
        <div style="font-family: -apple-system, sans-serif; max-width: 600px; margin: 0 auto; padding: 20px;">
          <h2 style="color: #0f5a50;">Selvregistrert gårdssalg venter på godkjenning</h2>
          <p>Profilen er skjult til den er godkjent. Innsenderen har bekreftet e-postadressen og kan fylle ut et utkast.</p>
          <table style="width: 100%; border-collapse: collapse; margin: 16px 0;">
            ${lines.map(([l, v]) => row(l, v)).join('\n            ')}
          </table>
          <p>Køen: GET ${this.escapeHtml(queuePath)} (X-Admin-Key)</p>
          <p style="color: #888; font-size: 12px;">Automatisk varsling fra Opplevagent</p>
        </div>`;
      const textContent = `Selvregistrert gårdssalg venter på godkjenning\n\nProfilen er skjult til den er godkjent. Innsenderen har bekreftet e-postadressen og kan fylle ut et utkast.\n\n${lines.map(([l, v]) => `${l}: ${v}`).join('\n')}\n\nKøen: GET ${queuePath} (X-Admin-Key)`;
      return await this.sendEmail({ to: adminEmail, subject, htmlContent, textContent });
    } catch (error) {
      logger.error('Error sending admin gardssalg self-registration notification', {
        providerId: opts.providerId,
        error: error instanceof Error ? error.message : String(error),
      });
      return { success: false, error: error instanceof Error ? error.message : 'Unknown error' };
    }
  }

  /**
   * dev-request 2026-08-07-outreach-pool-krav123-og-pilot, AC4 (pilot
   * send-mechanic). The cold-outreach email for a gårdssalg/opplevagent
   * producer whose profile is already outreach_ready — copy is the
   * dev-request's own "Revidert e-postutkast" (already Daniel-reviewed,
   * no design judgment left to make). Mirrors sendGardssalgClaimMagicLink()
   * just above: kontakt@opplevagent.no reply-to, crmFromHeader("experiences")
   * From (display name carries the Opplevagent brand; the address itself is
   * shared across verticals), isTestSend passed straight through to
   * sendEmail() so the existing send-guard/TEST_SEND_REDIRECT_EMAIL
   * mechanism applies unchanged.
   */
  async sendGardssalgOutreach(
    to: string,
    providerName: string,
    profileUrl: string,
    opts: GardssalgOutreachSendOpts = {},
  ): Promise<{ success: boolean; messageId?: string; error?: string }> {
    return await this.sendEmail(this.buildGardssalgOutreachEmailOptions(to, providerName, profileUrl, opts));
  }

  /**
   * The exact EmailOptions sendGardssalgOutreach() hands to sendEmail(). Split out
   * (no behaviour change) so a seed copy (sendGardssalgOutreachSeedCopy) is built by
   * the same code as the real mail.
   */
  buildGardssalgOutreachEmailOptions(
    to: string,
    providerName: string,
    profileUrl: string,
    opts: GardssalgOutreachSendOpts = {},
  ): EmailOptions {
    // dev-request 2026-08-15-outreach-ab-standard-vs-personlig-drikke:
    // opts.template selects the rendered draft ("standard" HTML template vs
    // the RFB-style plain-text "personal" variant; since 2026-10-22 also the
    // v4 texts E/F). Omitted = "standard", byte-identical to the pre-existing
    // behaviour. Sender identity is the SAME for every variant — the draft
    // text is the experiment's only variable.
    const rendered = renderGardssalgOutreachVariant(opts.template ?? "standard", providerName, profileUrl, opts.ctx);
    // G1 point 6 (dev-request 2026-10-22-opplevagent-mine-valg-gardssalg): signed
    // List-Unsubscribe + One-Click (RFC 8058) on cold gårdssalg mail. Headers only —
    // no template text changes. Behind OUTREACH_UNSUBSCRIBE_ENABLED (the /avmeld route's
    // own flag), so a header never points at a 404; none when off or no server secret.
    const unsub = unsubscribeHeaderValues(to, "experiences");
    return {
      to,
      subject: rendered.subject,
      ...(rendered.html !== undefined ? { htmlContent: rendered.html } : {}),
      textContent: rendered.text,
      replyTo: GARDSSALG_OUTREACH_REPLY_TO,
      // dev-request 2026-10-22-opplevagent-utsending-v4 (endring 5): the
      // outreach goes out in Daniel's name. Address and Reply-To unchanged;
      // every other Opplevagent mail keeps crmFromHeader("experiences").
      from: gardssalgOutreachFromHeader(),
      isTestSend: opts.isTestSend,
      ...(opts.inReplyToMessageId ? { inReplyToMessageId: opts.inReplyToMessageId } : {}),
      ...(opts.inReplyToMessageId && opts.referencesMessageIds?.length ? { referencesMessageIds: opts.referencesMessageIds } : {}),
      ...(unsub ? { listUnsubscribe: unsub.listUnsubscribe, listUnsubscribePost: unsub.listUnsubscribePost } : {}),
      // dev-request 2026-12-05-utsending-havner-i-soppelpost-hos-microsoft (S2): no
      // `X-Lokal-Agent` header (a spam signal at Microsoft; nothing reads it). Built
      // here, so the seed copy carries the same.
      omitAgentHeader: true,
    };
  }

  /**
   * Seed copy (dev-request 2026-11-26-innsyn-i-levering-…-kontrollkopier, point 3):
   * the same mail sendGardssalgOutreach() sent to a producer, rendered from the same
   * inputs, to one seed address. Same From, Reply-To, subject, body, HTML-or-not,
   * In-Reply-To/References and (no) X-Lokal-Agent; the List-Unsubscribe token is signed
   * for the seed address itself (present only when the real mail had one), so it
   * cannot suppress a producer. Never a test send (no subject marking). The seed
   * address is never logged. Nothing is written anywhere.
   */
  async sendGardssalgOutreachSeedCopy(
    seedTo: string,
    model: GardssalgOutreachSeedModel,
  ): Promise<{ success: boolean; messageId?: string; error?: string }> {
    const options = this.buildGardssalgOutreachEmailOptions(seedTo, model.providerName, model.profileUrl, {
      template: model.template,
      ctx: model.ctx,
      ...(model.inReplyToMessageId ? { inReplyToMessageId: model.inReplyToMessageId } : {}),
      ...(model.referencesMessageIds?.length ? { referencesMessageIds: model.referencesMessageIds } : {}),
    });
    return await this.sendEmail({ ...options, isTestSend: false, redactRecipientInLogs: true });
  }

  /**
   * True when sendEmail()/sendRaw() would hand a message to a real transport
   * right now; false when they would take the DRY_RUN short-circuit (SMTP_*
   * not configured, or forced dry-run under test) and answer
   * `{success: true, messageId: 'DRY_RUN'}` without delivering anything.
   * Exactly the negation of that short-circuit's condition, evaluated at call
   * time like the short-circuit itself. dev-request 2026-09-19-rfb-marketing-
   * utsending-inn-i-plattformjobben: the platform-side daily send refuses to
   * run when this is false, so a DRY_RUN is never recorded as a real send.
   */
  isLiveTransport(): boolean {
    return !(!this.isConfigured || (this.transporter === this.envTransporter && isEmailForceDryRun()));
  }

  async sendRaw(options: {
    to: string;
    cc?: string;
    subject: string;
    textContent: string;
    htmlContent?: string;
    inReplyToMessageId?: string;
    /**
     * dev-request 2026-11-29-resend-hendelsespuls-og-dmarc-kilde-per-rad (point 10):
     * the References ids (angle brackets included, oldest first) when they differ
     * from In-Reply-To — e.g. the id the recipient saw plus our own. Only used
     * together with inReplyToMessageId. Omitted/empty → References = In-Reply-To,
     * exactly as before.
     */
    referencesMessageIds?: string[];
    /**
     * Full RFC 5322 From header, e.g. `"Opplevagent" <kontakt@rettfrabonden.com>`.
     * Steg 3 of the CRM platform split: the ADDRESS is the same for every
     * platform (Resend verifies one domain), so the display name is what
     * carries the brand. Omitted keeps the previous behaviour exactly.
     */
    from?: string;
    /**
     * Where a reply lands. Per-platform, and load-bearing beyond courtesy: it
     * is what makes an inbound reply arrive through the RIGHT forwarder, which
     * is the discriminator steg 4 sorts on.
     */
    replyTo?: string;
    /** List-Unsubscribe header value (`<https://…>`); cold outreach only. */
    listUnsubscribe?: string;
    /** List-Unsubscribe-Post header value (RFC 8058 one-click); needs listUnsubscribe. */
    listUnsubscribePost?: string;
    /**
     * Seed copies (outreach-seed-copies.ts): `to` is logged as "[redacted]" and
     * addresses inside error messages are masked. Not a mail header. Omitted/false
     * leaves the logging unchanged.
     */
    redactRecipientInLogs?: boolean;
  }): Promise<{ success: boolean; messageId?: string; error?: string }> {
    const redact = options.redactRecipientInLogs === true;
    const logTo = (to: string) => (redact ? "[redacted]" : to);
    const logErr = (msg: string) => (redact ? maskEmails(msg) : msg);
    // See isEmailForceDryRun()'s doc comment above sendEmail() — same rule.
    if (!this.isConfigured || (this.transporter === this.envTransporter && isEmailForceDryRun())) {
      logger.info('DRY RUN: Would send raw email', { to: logTo(options.to), subject: options.subject });
      return { success: true, messageId: 'DRY_RUN' };
    }
    try {
      // dev-request 2026-12-05-utsending-havner-i-soppelpost-hos-microsoft (S2): no
      // `X-Lokal-Agent: crm-system/v1` header. It is a spam signal at Microsoft on mail
      // that goes to producers/customers (CRM compose/reply, RFB outreach + seed copies,
      // CS replies, contact-form receipts), and nothing in the codebase reads it.
      const headers: Record<string, string> = {};
      if (options.listUnsubscribe) {
        headers['List-Unsubscribe'] = options.listUnsubscribe;
        if (options.listUnsubscribePost) headers['List-Unsubscribe-Post'] = options.listUnsubscribePost;
      }
      if (options.inReplyToMessageId) {
        headers['In-Reply-To'] = options.inReplyToMessageId;
        headers['References'] = referencesHeaderValue(options.inReplyToMessageId, options.referencesMessageIds);
      }
      const mailOptions: any = {
        from: options.from || this.fromAddress,
        ...(options.replyTo ? { replyTo: options.replyTo } : {}),
        to: options.to,
        subject: options.subject,
        text: options.textContent,
        headers,
        // See sendEmail above — base64 transfer-encoding to preserve URL `=`.
        textEncoding: 'base64',
      };
      if (options.cc) mailOptions.cc = options.cc;
      if (options.htmlContent) mailOptions.html = options.htmlContent;
      const info = await this.transporter.sendMail(mailOptions);
      logger.info('Raw email sent', { to: logTo(options.to), subject: options.subject, messageId: info.messageId as string });
      return { success: true, messageId: info.messageId as string };
    } catch (error) {
      logger.error('Failed to send raw email', { to: logTo(options.to), error: logErr(error instanceof Error ? error.message : String(error)) });
      return { success: false, error: logErr(error instanceof Error ? error.message : 'Unknown error') };
    }
  }

  private generateClaimInvitationHtml(
    sellerName: string,
    agentName: string,
    agentPageUrl: string,
    claimUrl: string,
    unsubscribeLink: string
  ): string {
    return `
<!DOCTYPE html>
<html lang="no">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <style>
    body {
      font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', 'Helvetica Neue', sans-serif;
      line-height: 1.6;
      color: #333;
      max-width: 600px;
      margin: 0 auto;
      padding: 0;
    }
    .container {
      background: #ffffff;
      padding: 40px 20px;
    }
    .header {
      margin-bottom: 30px;
      border-bottom: 3px solid #2d5f2e;
      padding-bottom: 20px;
    }
    .logo {
      font-size: 24px;
      font-weight: bold;
      color: #2d5f2e;
    }
    h1 {
      font-size: 22px;
      color: #1a1a1a;
      margin: 20px 0 15px 0;
    }
    p {
      margin: 12px 0;
      font-size: 15px;
      line-height: 1.7;
    }
    .info-box {
      background: #f5f5f5;
      border-left: 4px solid #2d5f2e;
      padding: 15px;
      margin: 20px 0;
      border-radius: 4px;
    }
    .agent-link {
      color: #2d5f2e;
      text-decoration: none;
      font-weight: 500;
    }
    .footer {
      margin-top: 40px;
      padding-top: 20px;
      border-top: 1px solid #eee;
      font-size: 13px;
      color: #666;
    }
    .footer-link {
      color: #666;
      text-decoration: none;
    }
  </style>
</head>
<body>
  <div class="container">
    <div class="header">
      <div class="logo">🌾 ${this.brand}</div>
    </div>

    <h1>Hei ${this.escapeHtml(sellerName)}!</h1>

    <p>Vi bygger et nettverk for lokale ${this.entityPluralLong} — hvor dine produkter møter mennesker som leter etter akkurat det du har.</p>

    <p><strong>Vi har funnet deg og dine produkter på ${this.brand}, og vi ønsker at du skal eie din egen agent her.</strong></p>

    <div class="info-box">
      <strong>Vi har registrert:</strong>
      <p>${this.escapeHtml(agentName)}</p>
      <p><a href="${this.escapeHtml(agentPageUrl)}" class="agent-link">Se hva som står om deg her →</a></p>
    </div>

    <h2 style="font-size: 16px; margin-top: 25px;">Hva betyr det å "eie" din agent?</h2>
    <p>Du får kontroll over informasjonen som vises — åpningstider, produkter, kontaktdetaljer, og mer. Din agent blir også smartere: over tid lærer den mer om dine produkter og kundenes preferanser, slik at den kan hjelpe deg med å nå riktige folk.</p>

    <p style="font-weight: bold; margin-top: 20px;">Det tar mindre enn 5 minutter. Klikk her:</p>

    ${ctaButtonHtml({ href: this.escapeHtml(claimUrl), label: `Krav din agent på ${this.brand}`, color: "#2d5f2e", radius: "6px", margin: "20px 0" })}

    <p style="font-size: 14px; color: #666; margin-top: 25px;">Har du spørsmål? Svar på denne e-posten eller kontakt oss på <a href="mailto:${this.supportEmail}" class="footer-link">${this.supportEmail}</a>.</p>

    <div class="footer">
      <p>${this.brand} bygger nettverk hvor norske ${this.entityPluralLong} møter mennesker som verdsetter lokal og god mat.</p>
      <p>
        <a href="${this.escapeHtml(unsubscribeLink)}" class="footer-link">Avslutt abonnement</a>
      </p>
      <p style="margin-top: 15px; color: #999;">${this.brand} | ${getConfig().domain}</p>
    </div>
  </div>
</body>
</html>
    `;
  }

  private generateClaimInvitationText(
    sellerName: string,
    agentName: string,
    agentPageUrl: string,
    claimUrl: string
  ): string {
    return `
Hei ${sellerName}!

Vi bygger et nettverk for lokale ${this.entityPluralLong} — hvor dine produkter møter mennesker som leter etter akkurat det du har.

Vi har funnet deg og dine produkter på ${this.brand}, og vi ønsker at du skal eie din egen agent her.

VI HAR REGISTRERT:
${agentName}

Se hva som står om deg her:
${agentPageUrl}

HVA BETYR DET Å "EIE" DIN AGENT?

Du får kontroll over informasjonen som vises — åpningstider, produkter, kontaktdetaljer, og mer. Din agent blir også smartere: over tid lærer den mer om dine produkter og kundenes preferanser, slik at den kan hjelpe deg med å nå riktige folk.

Det tar mindre enn 5 minutter. Klikk her:

${claimUrl}

SPØRSMÅL?

Svar på denne e-posten eller kontakt oss på ${this.supportEmail}

---
${this.brand} bygger nettverk hvor norske ${this.entityPluralLong} møter mennesker som verdsetter lokal og god mat.
    `;
  }

  private generateVerificationCodeHtml(code: string, agentName: string): string {
    return `
<!DOCTYPE html>
<html lang="no">
<head>
  <meta charset="UTF-8">
  <style>
    body {
      font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', 'Helvetica Neue', sans-serif;
      color: #333;
      max-width: 500px;
      margin: 0 auto;
    }
    .container {
      background: #ffffff;
      padding: 40px 20px;
    }
    .code-box {
      background: #f5f5f5;
      border: 2px solid #2d5f2e;
      padding: 20px;
      text-align: center;
      margin: 30px 0;
      border-radius: 6px;
    }
    .code {
      font-size: 32px;
      font-weight: bold;
      color: #2d5f2e;
      letter-spacing: 4px;
      font-family: 'Courier New', monospace;
    }
    .logo {
      font-size: 20px;
      font-weight: bold;
      color: #2d5f2e;
      margin-bottom: 20px;
    }
  </style>
</head>
<body>
  <div class="container">
    <div class="logo">🌾 ${this.brand}</div>
    <h1>Din bekreftelseskode</h1>
    <p>Noen har bedt om å bekrefte eierskap til <strong>${this.escapeHtml(agentName)}</strong> på ${this.brand}. Koden sendes bare til gårdens egen e-postadresse.</p>
    <p>Din bekreftelseskode er:</p>
    <div class="code-box">
      <div class="code">${code}</div>
    </div>
    <p>Koden er gyldig i 24 timer.</p>
    <p>Del aldri koden med andre. Vi spør aldri etter den på telefon eller e-post.</p>
    <p>Hvis du ikke ba om denne koden, kan du ignorere denne e-posten.</p>
  </div>
</body>
</html>
    `;
  }

  private generateVerificationCodeText(code: string, agentName: string): string {
    return `
Din bekreftelseskode

Noen har bedt om å bekrefte eierskap til ${agentName} på ${this.brand}. Koden sendes bare til gårdens egen e-postadresse.

Din bekreftelseskode er:

${code}

Koden er gyldig i 24 timer.

Del aldri koden med andre. Vi spør aldri etter den på telefon eller e-post.

Hvis du ikke ba om denne koden, kan du ignorere denne e-posten.
    `;
  }

  /**
   * Where the owner logs in later: <APP_URL>/eier/<agentId>. `text` is the
   * same address without the scheme (default «rettfrabonden.com/eier/<id>»),
   * as the claim confirmation shows it; `url` is what it links to. K5
   * replaced F7's order-toggle link (/eier/<id>/portal#bestillinger): the
   * login link now lands in the portal itself, where that switch is.
   */
  private ownerPortalAddress(agentId: string): { url: string; text: string } {
    const base = (process.env.APP_URL || 'https://rettfrabonden.com').replace(/\/+$/, '');
    const url = `${base}/eier/${encodeURIComponent(agentId)}`;
    return { url, text: url.replace(/^https?:\/\//i, '') };
  }

  /**
   * The «Vi ser nå etter varer på {domene}…» sentence of the takeover e-mail (dev-request
   * 2026-11-29-rfb-varer-klare-ved-forste-innlogging point 7; wording approved verbatim by Daniel 29.11).
   * Only when PRODUCT_PREFETCH_OWNER_ENABLED is on for the profile AND it has a stored website; "" otherwise,
   * so the e-mail is byte-identical to before. Never throws.
   */
  private takeoverFetchLine(agentId: string): string {
    try {
      const { productPrefetchOwnerEnabledFor } = require('./product-import/takeover-prefetch') as typeof import('./product-import/takeover-prefetch');
      const { profileWebsite, siteDomain } = require('./product-import/owner-import') as typeof import('./product-import/owner-import');
      if (!productPrefetchOwnerEnabledFor(agentId)) return '';
      const website = profileWebsite(agentId);
      const domain = website ? siteDomain(website) : '';
      if (!domain) return '';
      return `Vi ser nå etter varer på ${domain}. Finner vi noen, ligger de klare som forslag når du logger inn, og du velger selv hva som skal vises.`;
    } catch {
      return '';
    }
  }

  private generateClaimConfirmationHtml(agentName: string, loginUrl: string, agentId: string): string {
    const portal = this.ownerPortalAddress(agentId);
    const fetchLine = this.takeoverFetchLine(agentId);
    const fetchLineHtml = fetchLine ? `<p>${this.escapeHtml(fetchLine)}</p>\n    ` : '';
    return `
<!DOCTYPE html>
<html lang="no">
<head>
  <meta charset="UTF-8">
  <style>
    body {
      font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', 'Helvetica Neue', sans-serif;
      color: #333;
      max-width: 600px;
      margin: 0 auto;
    }
    .container {
      background: #ffffff;
      padding: 40px 20px;
    }
    .logo {
      font-size: 20px;
      font-weight: bold;
      color: #2d5f2e;
      margin-bottom: 20px;
    }
  </style>
</head>
<body>
  <div class="container">
    <div class="logo">🌾 ${this.escapeHtml(this.brand)}</div>
    <h1>Hei!</h1>
    <p>Profilen til <strong>${this.escapeHtml(agentName)}</strong> er nå koblet til deg, og du kan endre den selv når du vil.</p>
    <p>I eierportalen kan du:</p>
    <ul>
      <li>rette varer, åpningstider og kontaktinformasjon</li>
      <li>se hvor ofte profilen blir vist og besøkt</li>
      <li>velge om du vil få bestillinger fra kunder på e-post</li>
    </ul>
    ${fetchLineHtml}${ctaButtonHtml({ href: this.escapeHtml(loginUrl), label: "Logg inn i eierportalen", color: "#2d5f2e", radius: "6px", margin: "20px 0" })}
    <p>Lenken virker i 15 minutter. Senere logger du inn på <a href="${this.escapeHtml(portal.url)}">${this.escapeHtml(portal.text)}</a> med denne e-postadressen.</p>
    <p>Har du spørsmål, svarer du bare på denne e-posten.</p>
    <p>Hilsen Daniel, ${this.escapeHtml(this.brand)}</p>
  </div>
</body>
</html>
    `;
  }

  private generateClaimConfirmationText(agentName: string, loginUrl: string, agentId: string): string {
    const portal = this.ownerPortalAddress(agentId);
    const fetchLine = this.takeoverFetchLine(agentId);
    const fetchLineText = fetchLine ? `${fetchLine}\n\n` : '';
    return `
Hei!

Profilen til ${agentName} er nå koblet til deg, og du kan endre den selv når du vil.

I eierportalen kan du:
- rette varer, åpningstider og kontaktinformasjon
- se hvor ofte profilen blir vist og besøkt
- velge om du vil få bestillinger fra kunder på e-post

${fetchLineText}Logg inn i eierportalen:
${loginUrl}

Lenken virker i 15 minutter. Senere logger du inn på ${portal.text} med denne e-postadressen.

Har du spørsmål, svarer du bare på denne e-posten.

Hilsen Daniel, ${this.brand}
    `;
  }

  async sendMagicLink(
    email: string,
    magicUrl: string,
    agentName: string
  ): Promise<{ success: boolean; messageId?: string; error?: string }> {
    try {
      const subject = `Logg inn på ${this.brand}`;

      const htmlContent = `
<!DOCTYPE html>
<html lang="no">
<head>
  <meta charset="UTF-8">
  <style>
    body {
      font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', 'Helvetica Neue', sans-serif;
      color: #333;
      max-width: 500px;
      margin: 0 auto;
    }
    .container {
      background: #ffffff;
      padding: 40px 20px;
    }
    .logo {
      font-size: 20px;
      font-weight: bold;
      color: #2d5f2e;
      margin-bottom: 20px;
    }
    .footer {
      margin-top: 30px;
      padding-top: 15px;
      border-top: 1px solid #eee;
      font-size: 13px;
      color: #999;
    }
  </style>
</head>
<body>
  <div class="container">
    <div class="logo">\u{1F33E} ${this.brand}</div>
    <h1 style="font-size: 20px;">Logg inn</h1>
    <p>Du ba om å logge inn for å administrere <strong>${this.escapeHtml(agentName)}</strong>.</p>
    <p>Klikk knappen under for å logge inn. Lenken er gyldig i 15 minutter.</p>
    ${ctaButtonHtml({ href: this.escapeHtml(magicUrl), label: "Logg inn n\u00e5", color: "#2d5f2e", radius: "6px", margin: "25px 0" })}
    <p style="font-size: 13px; color: #666;">Eller kopier denne lenken:</p>
    <p style="font-size: 12px; color: #999; word-break: break-all;">${this.escapeHtml(magicUrl)}</p>
    <div class="footer">
      <p>Hvis du ikke ba om denne lenken, kan du trygt ignorere denne e-posten.</p>
      <p>${this.brand} | ${getConfig().domain}</p>
    </div>
  </div>
</body>
</html>`;

      const textContent = `Logg inn på ${this.brand}

Du ba om å logge inn for å administrere ${agentName}.

Klikk her for å logge inn (gyldig i 15 minutter):
${magicUrl}

Hvis du ikke ba om denne lenken, kan du trygt ignorere denne e-posten.

${this.brand} | ${getConfig().domain}`;

      return await this.sendEmail({
        to: email,
        subject,
        htmlContent,
        textContent,
        replyTo: this.supportEmail,
      });
    } catch (error) {
      logger.error('Error sending magic link', {
        email,
        error: error instanceof Error ? error.message : String(error),
      });
      return {
        success: false,
        error: error instanceof Error ? error.message : 'Unknown error',
      };
    }
  }

  async sendAdminClaimNotification(
    agentName: string,
    agentId: string,
    claimantName: string,
    claimantEmail: string,
    source: string,
    badgeWithheld = false,
  ): Promise<{ success: boolean; messageId?: string; error?: string }> {
    const adminEmail = process.env.ADMIN_NOTIFICATION_EMAIL;
    if (!adminEmail) {
      logger.info('ADMIN_NOTIFICATION_EMAIL not set — skipping claim notification');
      return { success: true, messageId: 'NO_ADMIN_EMAIL' };
    }

    try {
      // Use canonical name-slug, not UUID — UUID URLs 404. agentName
      // is the producer's display name; slugify matches the seo.ts handler.
      const profileUrl = `https://rettfrabonden.com/produsent/${slugify(agentName)}`;
      const dashboardUrl = `https://rettfrabonden.com/admin/dashboard`;
      const subject = `Ny verifisert bruker: ${claimantName} — ${agentName}`;

      const htmlContent = `
        <div style="font-family: -apple-system, sans-serif; max-width: 600px; margin: 0 auto; padding: 20px;">
          <h2 style="color: #2d5016;">Ny verifisert produsent på ${this.brand}</h2>
          <table style="width: 100%; border-collapse: collapse; margin: 16px 0;">
            <tr><td style="padding: 8px; border-bottom: 1px solid #eee; font-weight: bold;">Produsent:</td><td style="padding: 8px; border-bottom: 1px solid #eee;">${this.escapeHtml(agentName)}</td></tr>
            <tr><td style="padding: 8px; border-bottom: 1px solid #eee; font-weight: bold;">Eier:</td><td style="padding: 8px; border-bottom: 1px solid #eee;">${this.escapeHtml(claimantName)}</td></tr>
            <tr><td style="padding: 8px; border-bottom: 1px solid #eee; font-weight: bold;">E-post:</td><td style="padding: 8px; border-bottom: 1px solid #eee;">${this.escapeHtml(claimantEmail)}</td></tr>
            <tr><td style="padding: 8px; border-bottom: 1px solid #eee; font-weight: bold;">Kilde:</td><td style="padding: 8px; border-bottom: 1px solid #eee;">${this.escapeHtml(source || 'organic')}</td></tr>
            <tr><td style="padding: 8px; font-weight: bold;">Tidspunkt:</td><td style="padding: 8px;">${new Date().toLocaleString('nb-NO', { timeZone: 'Europe/Oslo' })}</td></tr>
          </table>${badgeWithheld ? `
          <p><strong>${ADMIN_CLAIM_BADGE_WITHHELD_LINE}</strong></p>` : ''}
          <p><a href="${profileUrl}" style="color: #2d5016;">Se produsentprofil →</a></p>
          <p style="color: #888; font-size: 12px;">Automatisk varsling fra ${this.brand}</p>
        </div>`;

      const textContent = `Ny verifisert produsent på ${this.brand}\n\nProdusent: ${agentName}\nEier: ${claimantName}\nE-post: ${claimantEmail}\nKilde: ${source || 'organic'}\nTidspunkt: ${new Date().toISOString()}\n${badgeWithheld ? `${ADMIN_CLAIM_BADGE_WITHHELD_LINE}\n` : ''}\nProfil: ${profileUrl}`;

      return await this.sendEmail({
        to: adminEmail,
        subject,
        htmlContent,
        textContent,
      });
    } catch (error) {
      logger.error('Error sending admin claim notification', {
        agentName, claimantEmail,
        error: error instanceof Error ? error.message : String(error),
      });
      return { success: false, error: error instanceof Error ? error.message : 'Unknown error' };
    }
  }

  /**
   * Tells the admin that a claim waits in the admin queue (decision 11=A,
   * dev-request 2026-10-17-rfb-claim-verifisering-mot-kjent-kontakt): no
   * code was sent and nothing happens until it is approved or rejected.
   * Same recipient and skip rule as sendAdminClaimNotification above.
   */
  async sendAdminClaimReviewNotification(
    agentName: string,
    agentId: string,
    claimantName: string,
    claimantEmail: string,
    reason: string,
    /** The claim domain rule's advice: the rule and what Daniel can do. */
    recommendation?: string,
    /** Signed one-click links (eierkrav B1, behind CLAIM_ACTION_LINKS_ENABLED).
     *  Undefined → the notice is rendered exactly as before. */
    actionLinks?: { approve: string; reject: string; request_more?: string; merge_approve?: Array<{ name: string; url: string }> },
    /** The stored claim assessment (eierkrav B2a). Undefined, or not a
     *  readable assessment → the notice is rendered exactly as before. */
    assessment?: unknown
  ): Promise<{ success: boolean; messageId?: string; error?: string }> {
    const adminEmail = process.env.ADMIN_NOTIFICATION_EMAIL;
    if (!adminEmail) {
      logger.info('ADMIN_NOTIFICATION_EMAIL not set — skipping claim-review notification');
      return { success: true, messageId: 'NO_ADMIN_EMAIL' };
    }

    try {
      const queuePath = '/admin/agents/claim-review-queue';
      const subject = `Eierkrav venter på godkjenning: ${agentName}`;
      const assessmentLines = claimAssessmentNoticeLines(assessment);
      const row = (label: string, value: string) =>
        `<tr><td style="padding: 8px; border-bottom: 1px solid #eee; font-weight: bold;">${label}:</td><td style="padding: 8px; border-bottom: 1px solid #eee;">${this.escapeHtml(value)}</td></tr>`;
      const htmlContent = `
        <div style="font-family: -apple-system, sans-serif; max-width: 600px; margin: 0 auto; padding: 20px;">
          <h2 style="color: #2d5016;">Eierkrav venter på godkjenning på ${this.brand}</h2>
          <p>Ingen kode er sendt. Kravet gir verken tilgang eller merke før det er godkjent.</p>
          <table style="width: 100%; border-collapse: collapse; margin: 16px 0;">
            ${row('Produsent', `${agentName} (${agentId})`)}
            ${row('Navn', claimantName)}
            ${row('E-post', claimantEmail)}
            ${row('Grunn', reason)}
            ${recommendation ? row('Anbefaling', recommendation) : ''}
            ${row('Tidspunkt', new Date().toLocaleString('nb-NO', { timeZone: 'Europe/Oslo' }))}
          </table>${assessmentLines ? this.claimAssessmentHtml(assessmentLines) : ''}${actionLinks ? this.claimReviewButtonsHtml(actionLinks) : ''}
          <p>Køen: GET ${this.escapeHtml(queuePath)} (X-Admin-Key)</p>
          <p style="color: #888; font-size: 12px;">Automatisk varsling fra ${this.brand}</p>
        </div>`;
      const textContent = `Eierkrav venter på godkjenning på ${this.brand}\n\nIngen kode er sendt. Kravet gir verken tilgang eller merke før det er godkjent.\n\nProdusent: ${agentName} (${agentId})\nNavn: ${claimantName}\nE-post: ${claimantEmail}\nGrunn: ${reason}\n${recommendation ? `Anbefaling: ${recommendation}\n` : ''}Tidspunkt: ${new Date().toISOString()}\n\n${assessmentLines ? `${assessmentLines.join('\n')}\n\n` : ''}${actionLinks ? `Godkjenn: ${actionLinks.approve}\nAvvis: ${actionLinks.reject}\n${actionLinks.request_more ? `Be om mer bekreftelse: ${actionLinks.request_more}\n` : ''}${(actionLinks.merge_approve ?? []).map((m) => `Slå sammen med ${m.name.replace(/\s+/g, ' ')} og godkjenn: ${m.url}\n`).join('')}${CLAIM_REVIEW_LINK_NOTE}\n\n` : ''}Køen: GET ${queuePath} (X-Admin-Key)`;

      return await this.sendEmail({
        to: adminEmail,
        subject,
        htmlContent,
        textContent,
      });
    } catch (error) {
      logger.error('Error sending admin claim-review notification', {
        agentId,
        error: error instanceof Error ? error.message : String(error),
      });
      return { success: false, error: error instanceof Error ? error.message : 'Unknown error' };
    }
  }

  /**
   * Eierkrav B2b-1: tells the admin (ADMIN_NOTIFICATION_EMAIL) that a queued
   * claim was approved automatically on a green claim assessment — sent
   * instead of the «claim queued» notice. Profile, claimant, whether the
   * login mail went out, the B2a assessment block (with its own note) and an
   * «Angre» button: the signed C4 revoke link when one was minted, else a line
   * naming POST /admin/agents/claim-revoke. Every value is HTML-escaped.
   */
  async sendAdminClaimAutoApprovedNotification(opts: {
    agentName: string;
    agentId: string;
    claimId: string;
    claimantName: string;
    claimantEmail: string;
    loginLinkSent: boolean;
    assessment: unknown;
    /** A signed C4 `revoke` link; undefined → the admin-route text line. */
    revokeUrl?: string;
    /** B2b-2: what happened to the notice to the farm's known address
     *  (the address itself is never shown); undefined → no line. */
    farmNotice?: ClaimFarmNoticeOutcome;
  }): Promise<{ success: boolean; messageId?: string; error?: string }> {
    const adminEmail = process.env.ADMIN_NOTIFICATION_EMAIL;
    if (!adminEmail) {
      logger.info('ADMIN_NOTIFICATION_EMAIL not set — skipping claim auto-approved notification');
      return { success: true, messageId: 'NO_ADMIN_EMAIL' };
    }

    try {
      const { agentName, agentId, claimId, claimantName, claimantEmail, revokeUrl } = opts;
      const subject = `Eierkrav godkjent automatisk: ${agentName}`;
      const intro = 'Den automatiske vurderingen var grønn, så kravet er godkjent og innsenderen er nå eier av profilen.';
      const login = opts.loginLinkSent ? 'sendt' : 'ikke sendt';
      const farmNotice = opts.farmNotice ? claimFarmNoticeLabel(opts.farmNotice) : null;
      const blockLines = claimAssessmentNoticeLines(opts.assessment);
      // B2a's block, with this notice's own note in place of «only recorded».
      const assessmentLines = blockLines ? [...blockLines.slice(0, -1), CLAIM_AUTO_APPROVED_NOTE] : null;
      const revokeCommand = `POST /admin/agents/claim-revoke {"claimId": "${claimId}", "note": "…"} (X-Admin-Key)`;
      const row = (label: string, value: string) =>
        `<tr><td style="padding: 8px; border-bottom: 1px solid #eee; font-weight: bold;">${label}:</td><td style="padding: 8px; border-bottom: 1px solid #eee;">${this.escapeHtml(value)}</td></tr>`;
      const undoHtml = revokeUrl
        ? `
          <p><a href="${this.escapeHtml(revokeUrl)}" style="display: inline-block; padding: 10px 20px; margin: 0 8px 8px 0; background: #8b1e1e; color: #ffffff; text-decoration: none; border-radius: 6px; font-weight: bold;">Angre</a></p>
          <p style="color: #555; font-size: 13px;">${this.escapeHtml(CLAIM_REVIEW_LINK_NOTE)}</p>`
        : `
          <p>Angre: ${this.escapeHtml(revokeCommand)}</p>`;
      const htmlContent = `
        <div style="font-family: -apple-system, sans-serif; max-width: 600px; margin: 0 auto; padding: 20px;">
          <h2 style="color: #2d5016;">Eierkrav godkjent automatisk på ${this.brand}</h2>
          <p>${this.escapeHtml(intro)}</p>
          <table style="width: 100%; border-collapse: collapse; margin: 16px 0;">
            ${row('Produsent', `${agentName} (${agentId})`)}
            ${row('Navn', claimantName)}
            ${row('E-post', claimantEmail)}
            ${row('Innlogging', login)}${farmNotice !== null ? `
            ${row(CLAIM_FARM_NOTICE_LABEL, farmNotice)}` : ''}
            ${row('Krav-id', claimId)}
            ${row('Tidspunkt', new Date().toLocaleString('nb-NO', { timeZone: 'Europe/Oslo' }))}
          </table>${assessmentLines ? this.claimAssessmentHtml(assessmentLines) : ''}${undoHtml}
          <p style="color: #888; font-size: 12px;">Automatisk varsling fra ${this.brand}</p>
        </div>`;
      const undoText = revokeUrl ? `Angre: ${revokeUrl}\n${CLAIM_REVIEW_LINK_NOTE}` : `Angre: ${revokeCommand}`;
      const textContent = `Eierkrav godkjent automatisk på ${this.brand}\n\n${intro}\n\nProdusent: ${agentName} (${agentId})\nNavn: ${claimantName}\nE-post: ${claimantEmail}\nInnlogging: ${login}\n${farmNotice !== null ? `${CLAIM_FARM_NOTICE_LABEL}: ${farmNotice}\n` : ''}Krav-id: ${claimId}\nTidspunkt: ${new Date().toISOString()}\n\n${assessmentLines ? `${assessmentLines.join('\n')}\n\n` : ''}${undoText}`;

      return await this.sendEmail({ to: adminEmail, subject, htmlContent, textContent });
    } catch (error) {
      logger.error('Error sending admin claim auto-approved notification', {
        agentId: opts.agentId,
        error: error instanceof Error ? error.message : String(error),
      });
      return { success: false, error: error instanceof Error ? error.message : 'Unknown error' };
    }
  }

  /**
   * Copy of a public contact-form submission (POST /api/contact) to the admin
   * — Daniel asked for it 2026-11-01; until then the form only wrote a CRM
   * thread and nothing reached an inbox. Same recipient and skip rule as
   * sendAdminClaimNotification above.
   *
   * Text-only on purpose (no htmlContent): every field is visitor input, so
   * nothing in it can ever be rendered as HTML. Reply-To is the visitor, so
   * «Svar» goes straight to them; the visitor's subject is flattened to one
   * line (no CR/LF or other control characters reach the header) and the
   * whole subject is capped. Never throws; logs carry neither the message
   * nor the visitor's address.
   */
  async sendAdminContactFormCopy(opts: {
    platform: "rfb" | "experiences" | "dental";
    name: string;
    email: string;
    subject: string;
    message: string;
    threadId: string;
  }): Promise<{ success: boolean; messageId?: string; error?: string }> {
    const adminEmail = process.env.ADMIN_NOTIFICATION_EMAIL;
    if (!adminEmail) {
      logger.info('ADMIN_NOTIFICATION_EMAIL not set — skipping contact-form copy');
      return { success: true, messageId: 'NO_ADMIN_EMAIL' };
    }

    try {
      const label = CONTACT_FORM_PLATFORM_LABELS[opts.platform] ?? String(opts.platform);
      const visitorSubject = toOneLine(opts.subject);
      const subject = capChars(`[Kontaktskjema · ${label}] ${visitorSubject || 'Ny melding'}`, CONTACT_FORM_COPY_SUBJECT_MAX);
      const textContent = [
        `Plattform: ${label}`,
        `Navn: ${toOneLine(opts.name)}`,
        `E-post: ${toOneLine(opts.email)}`,
        `Emne: ${visitorSubject || '(ikke oppgitt)'}`,
        '',
        opts.message,
        '',
        CONTACT_FORM_CS_FLOW_LINE,
        `CRM-tråd: ${opts.threadId}`,
        'Svar på denne e-posten går rett til avsenderen. Svaret havner ikke av seg selv i CRM-tråden.',
      ].join('\n');

      return await this.sendEmail({
        to: adminEmail,
        subject,
        textContent,
        replyTo: opts.email.replace(CONTROL_CHARS_RE, ''),
        // Not outreach (see EmailOptions.omitAgentHeader), and the mail carries
        // a consumer's address and free text, so keep both out of the send log.
        omitAgentHeader: true,
        redactRecipientInLogs: true,
        logSubjectAs: `[Kontaktskjema · ${label}]`,
      });
    } catch (error) {
      logger.error('Error sending admin contact-form copy', {
        platform: opts.platform,
        threadId: opts.threadId,
        error: maskEmails(error instanceof Error ? error.message : String(error)),
      });
      return { success: false, error: maskEmails(error instanceof Error ? error.message : 'Unknown error') };
    }
  }

  /** «Godkjenn» / «Avvis» buttons for the admin claim-review notice (B1). */
  private claimReviewButtonsHtml(links: { approve: string; reject: string; request_more?: string; merge_approve?: Array<{ name: string; url: string }> }): string {
    const btn = (href: string, label: string, color: string) =>
      `<a href="${this.escapeHtml(href)}" style="display: inline-block; padding: 10px 20px; margin: 0 8px 8px 0; background: ${color}; color: #ffffff; text-decoration: none; border-radius: 6px; font-weight: bold;">${label}</a>`;
    // Eierkrav B3a: the third button only when a request_more link was minted
    // (CLAIM_REQUEST_MORE_ENABLED); without it the block is today's, byte for byte.
    const more = links.request_more ? btn(links.request_more, 'Be om mer bekreftelse', '#8a6d1e') : '';
    // Eierkrav D2: one «Slå sammen med <søsken> og godkjenn» per minted
    // merge_approve link (sibling name escaped); none → today's block.
    const merges = (links.merge_approve ?? [])
      .map((m) => btn(m.url, `Slå sammen med ${this.escapeHtml(m.name)} og godkjenn`, '#3b5b7a'))
      .join('');
    return `
          <p>${btn(links.approve, 'Godkjenn', '#2d5016')}${btn(links.reject, 'Avvis', '#8b1e1e')}${more}${merges}</p>
          <p style="color: #555; font-size: 13px;">${this.escapeHtml(CLAIM_REVIEW_LINK_NOTE)}</p>`;
  }

  private claimAssessmentHtml(lines: string[]): string {
    const [head, ...rest] = lines;
    const note = rest.pop() ?? '';
    const items = rest.map((l) => `<li>${this.escapeHtml(l)}</li>`).join('');
    return `
          <p style="font-weight: bold; margin: 16px 0 4px;">${this.escapeHtml(head)}</p>${items ? `
          <ul style="margin: 0 0 8px; padding-left: 20px;">${items}</ul>` : ''}
          <p style="color: #555; font-size: 13px;">${this.escapeHtml(note)}</p>`;
  }

  private escapeHtml(text: string): string {
    const map: { [key: string]: string } = {
      '&': '&amp;',
      '<': '&lt;',
      '>': '&gt;',
      '"': '&quot;',
      "'": '&#039;',
    };
    return text.replace(/[&<>"']/g, (char) => map[char]);
  }
}


// ─────────────────────────────────────────────────────────────────
// Phase 5.4a M2 — owner-portal magic-link templates (Norwegian Bokmål)
// ─────────────────────────────────────────────────────────────────

function epEscape(s: string): string {
  return String(s).replace(/[&<>"']/g, (c) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#039;",
  } as Record<string, string>)[c]!);
}

/**
 * dev-request 2026-10-31-rfb-utgaende-eposter-design-og-lesbarhet, E1: a
 * "bulletproof" button for the owner mails (claim invitation, claim
 * confirmation, both magic links, gårdssalg claim). Those buttons used to get
 * their colours only from a `.cta-button` rule in <style>; Gmail and other
 * clients drop or override it and paint the link text in their own blue,
 * about 1.15:1 on the dark green. Every colour is now inline: the cell has
 * `bgcolor` (Outlook ignores CSS backgrounds) plus an inline background, the
 * <a> has background, white text, padding and radius, and the label sits in
 * a white <span> for clients that recolour the <a> itself. `href` and `label`
 * go in as given — callers pass them escaped, as they did into the old <a>.
 */
function ctaButtonHtml(opts: {
  href: string;
  label: string;
  /** The template's own green; white on it must stay ≥ 4.5:1 (WCAG AA). */
  color: string;
  radius: string;
  margin: string;
  center?: boolean;
}): string {
  const { href, label, color, radius, margin, center } = opts;
  return `<table role="presentation" border="0" cellspacing="0" cellpadding="0"${center ? ' align="center"' : ""} style="margin:${margin};border-collapse:separate;">
      <tr>
        <td align="center" bgcolor="${color}" style="background:${color};border-radius:${radius};">
          <a href="${href}" style="display:inline-block;background:${color};color:#ffffff;padding:14px 32px;text-decoration:none;border-radius:${radius};font-weight:bold;"><span style="color:#ffffff;">${label}</span></a>
        </td>
      </tr>
    </table>`;
}

/**
 * Tekstpakke C punkt 5 (approved 2026-11-09): the extra sentence of the
 * owner login e-mail, only while OWNER_SESSION_SLIDING_ENABLED is on (the
 * session is then renewed by use); null = off, no sentence.
 */
export function ownerLoginSlidingSentence(env: NodeJS.ProcessEnv = process.env): string | null {
  if (!isOwnerSessionSlidingEnabled(env)) return null;
  return "Når du har logget inn, holder du deg innlogget på denne enheten så lenge du bruker eierportalen minst én gang i måneden, " +
    `men høyst i ${ownerSessionMaxDays(env)} dager.`;
}

export function buildOwnerMagicLinkHtml(agentName: string, verifyUrl: string): string {
  const sliding = ownerLoginSlidingSentence();
  const safeName = epEscape(agentName);
  const safeUrl = epEscape(verifyUrl);
  return `<!DOCTYPE html>
<html lang="nb">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', 'Helvetica Neue', sans-serif; line-height: 1.6; color: #333; max-width: 600px; margin: 0 auto; padding: 0; }
    .container { background: #ffffff; padding: 40px 20px; }
    .header { margin-bottom: 24px; border-bottom: 3px solid #2D5016; padding-bottom: 16px; }
    .logo { font-size: 22px; font-weight: 700; color: #2D5016; }
    .logo span { color: #D4A373; }
    h1 { font-size: 20px; color: #1a1a1a; margin: 18px 0 14px 0; }
    p { margin: 12px 0; font-size: 15px; line-height: 1.7; }
    .footer { margin-top: 36px; padding-top: 18px; border-top: 1px solid #eee; font-size: 13px; color: #666; }
    code { word-break: break-all; background: #f5f5f5; padding: 4px 6px; display: inline-block; border-radius: 4px; }
  </style>
</head>
<body>
  <div class="container">
    <div class="header">
      <div class="logo">Rett fra <span>Bonden</span></div>
    </div>

    <h1>Hei ${safeName}!</h1>

    <p>Trykk på lenken under for å logge inn på eierportalen for <strong>${safeName}</strong>.</p>

    ${ctaButtonHtml({ href: safeUrl, label: "Logg inn på eierportalen", color: "#2D5016", radius: "8px", margin: "18px auto", center: true })}

    <p style="font-size: 14px; color: #666;">
      Eller kopier og lim inn denne lenken i nettleseren:
      <br />
      <code>${safeUrl}</code>
    </p>

    <p>Lenken virker i 7 dager. Når du har brukt den, virker den like lenge som innloggingen, så ikke send den videre.</p>

    ${sliding ? `<p>${epEscape(sliding)}</p>

    ` : ""}<p>Hvis du ikke ba om denne innloggingen, kan du trygt ignorere e-posten.</p>

    <div class="footer">
      <p>Mvh,<br>Rett fra Bonden — kontakt@rettfrabonden.com<br>https://rettfrabonden.com</p>
    </div>
  </div>
</body>
</html>`;
}

export function buildOwnerMagicLinkText(agentName: string, verifyUrl: string): string {
  const sliding = ownerLoginSlidingSentence();
  return `Hei ${agentName}!

Trykk på lenken under for å logge inn på eierportalen for ${agentName}:

${verifyUrl}

Lenken virker i 7 dager. Når du har brukt den, virker den like lenge som innloggingen, så ikke send den videre.
${sliding ? `\n${sliding}\n` : ""}
Hvis du ikke ba om denne innloggingen, kan du trygt ignorere e-posten.

Mvh,
Rett fra Bonden
kontakt@rettfrabonden.com
https://rettfrabonden.com
`;
}

// ─── Gårdssalg/opplevagent claim magic-link templates (dev-request
// 2026-07-21-opplevagent-claim-flyt-drikkeprodusenter) — Opplevagent-branded
// siblings of buildOwnerMagicLinkHtml/Text above. See
// sendGardssalgClaimMagicLink()'s doc comment for why this is a separate
// method/template rather than a change to the RFB ones. */
function buildGardssalgClaimMagicLinkHtml(providerName: string, verifyUrl: string): string {
  const safeName = epEscape(providerName);
  const safeUrl = epEscape(verifyUrl);
  return `<!DOCTYPE html>
<html lang="nb">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', 'Helvetica Neue', sans-serif; line-height: 1.6; color: #333; max-width: 600px; margin: 0 auto; padding: 0; }
    .container { background: #ffffff; padding: 40px 20px; }
    .header { margin-bottom: 24px; border-bottom: 3px solid #0f5a50; padding-bottom: 16px; }
    .logo { font-size: 22px; font-weight: 700; color: #0f5a50; }
    h1 { font-size: 20px; color: #1a1a1a; margin: 18px 0 14px 0; }
    p { margin: 12px 0; font-size: 15px; line-height: 1.7; }
    .footer { margin-top: 36px; padding-top: 18px; border-top: 1px solid #eee; font-size: 13px; color: #666; }
    code { word-break: break-all; background: #f5f5f5; padding: 4px 6px; display: inline-block; border-radius: 4px; }
  </style>
</head>
<body>
  <div class="container">
    <div class="header">
      <div class="logo">opplevagent.no</div>
    </div>

    <h1>Hei!</h1>

    <p>Klikk lenken under for å logge inn på eierportalen for <strong>${safeName}</strong> på Opplevagent.</p>

    ${ctaButtonHtml({ href: safeUrl, label: "Logg inn på eierportalen", color: "#0f5a50", radius: "8px", margin: "18px auto", center: true })}

    <p style="font-size: 14px; color: #666;">
      Eller kopier og lim inn denne lenken i nettleseren:
      <br />
      <code>${safeUrl}</code>
    </p>

    <p>Lenken er gyldig i 7 dager.</p>

    <p>Hvis du ikke ba om denne innloggingen, kan du trygt ignorere e-posten.</p>

    <div class="footer">
      <p>Mvh,<br>Opplevagent — kontakt@opplevagent.no<br>https://opplevagent.no</p>
    </div>
  </div>
</body>
</html>`;
}

function buildGardssalgSelfRegisterConfirmHtml(providerName: string, confirmUrl: string, validHours: number): string {
  const safeName = epEscape(providerName);
  const safeUrl = epEscape(confirmUrl);
  return `<!DOCTYPE html>
<html lang="nb">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
</head>
<body style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', 'Helvetica Neue', sans-serif; line-height: 1.6; color: #333; max-width: 600px; margin: 0 auto; padding: 24px 20px;">
  <div style="font-size: 22px; font-weight: 700; color: #0f5a50; border-bottom: 3px solid #0f5a50; padding-bottom: 16px;">opplevagent.no</div>
  <h1 style="font-size: 20px; color: #1a1a1a;">Hei!</h1>
  <p>Vi har mottatt en registrering av <strong>${safeName}</strong> på Opplevagent med denne e-postadressen.</p>
  <p>Klikk lenken under og trykk «Bekreft» på siden som åpnes. Da kan du fylle ut profilen mens vi vurderer registreringen. Profilen blir ikke synlig før vi har godkjent den.</p>
  ${ctaButtonHtml({ href: safeUrl, label: "Bekreft e-postadressen", color: "#0f5a50", radius: "8px", margin: "18px auto", center: true })}
  <p style="font-size: 14px; color: #666;">Eller kopier og lim inn denne lenken i nettleseren:<br /><code>${safeUrl}</code></p>
  <p>Lenken er gyldig i ${validHours} timer og kan bare brukes én gang.</p>
  <p>Hvis du ikke har registrert noe hos oss, kan du trygt ignorere e-posten.</p>
  <p style="margin-top: 36px; font-size: 13px; color: #666;">Mvh,<br>Opplevagent — kontakt@opplevagent.no<br>https://opplevagent.no</p>
</body>
</html>`;
}

function buildGardssalgSelfRegisterConfirmText(providerName: string, confirmUrl: string, validHours: number): string {
  return `Hei!

Vi har mottatt en registrering av ${providerName} på Opplevagent med denne e-postadressen.

Åpne lenken under og trykk «Bekreft» på siden som åpnes. Da kan du fylle ut profilen mens vi vurderer registreringen. Profilen blir ikke synlig før vi har godkjent den.

${confirmUrl}

Lenken er gyldig i ${validHours} timer og kan bare brukes én gang.

Hvis du ikke har registrert noe hos oss, kan du trygt ignorere e-posten.

Mvh,
Opplevagent
kontakt@opplevagent.no
https://opplevagent.no
`;
}

/** The admin review queue for self-registered gårdssalg producers (skive 3). */
export const GARDSSALG_SELF_REGISTER_QUEUE_PATH = "/api/opplevelser/admin/gardssalg-self-registered-review-queue";

export interface RenderedGardssalgMail {
  subject: string;
  htmlContent: string;
  textContent: string;
}

/** «Profilen er godkjent» (skive 3). Also rendered for the CRM copy, with a
 *  placeholder instead of the login link. */
export function buildGardssalgSelfRegisterApprovedEmail(providerName: string, loginUrl: string, profileUrl: string): RenderedGardssalgMail {
  const safeName = epEscape(providerName);
  const safeLogin = epEscape(loginUrl);
  const safeProfile = epEscape(profileUrl);
  const subject = `${providerName} er godkjent på Opplevagent`;
  const htmlContent = `<!DOCTYPE html>
<html lang="nb">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
</head>
<body style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', 'Helvetica Neue', sans-serif; line-height: 1.6; color: #333; max-width: 600px; margin: 0 auto; padding: 24px 20px;">
  <div style="font-size: 22px; font-weight: 700; color: #0f5a50; border-bottom: 3px solid #0f5a50; padding-bottom: 16px;">opplevagent.no</div>
  <h1 style="font-size: 20px; color: #1a1a1a;">Hei!</h1>
  <p>Vi har godkjent registreringen av <strong>${safeName}</strong>. Profilen er nå synlig på Opplevagent:<br /><a href="${safeProfile}">${safeProfile}</a></p>
  <p>Du kan logge inn på eierportalen og endre profilen med lenken under. Der kan du også slå på booking.</p>
  ${ctaButtonHtml({ href: safeLogin, label: "Logg inn på eierportalen", color: "#0f5a50", radius: "8px", margin: "18px auto", center: true })}
  <p style="font-size: 14px; color: #666;">Eller kopier og lim inn denne lenken i nettleseren:<br /><code>${safeLogin}</code></p>
  <p>Lenken er personlig. Ikke del den med andre.</p>
  <p style="margin-top: 36px; font-size: 13px; color: #666;">Mvh,<br>Opplevagent — kontakt@opplevagent.no<br>https://opplevagent.no</p>
</body>
</html>`;
  const textContent = `Hei!

Vi har godkjent registreringen av ${providerName}. Profilen er nå synlig på Opplevagent:
${profileUrl}

Du kan logge inn på eierportalen og endre profilen med lenken under. Der kan du også slå på booking.

${loginUrl}

Lenken er personlig. Ikke del den med andre.

Mvh,
Opplevagent
kontakt@opplevagent.no
https://opplevagent.no
`;
  return { subject, htmlContent, textContent };
}

/** «Registreringen ble ikke godkjent» (skive 3): short, no link. */
export function buildGardssalgSelfRegisterRejectedEmail(providerName: string): RenderedGardssalgMail {
  const safeName = epEscape(providerName);
  const subject = `Registreringen av ${providerName} på Opplevagent`;
  const htmlContent = `<!DOCTYPE html>
<html lang="nb">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
</head>
<body style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', 'Helvetica Neue', sans-serif; line-height: 1.6; color: #333; max-width: 600px; margin: 0 auto; padding: 24px 20px;">
  <div style="font-size: 22px; font-weight: 700; color: #0f5a50; border-bottom: 3px solid #0f5a50; padding-bottom: 16px;">opplevagent.no</div>
  <h1 style="font-size: 20px; color: #1a1a1a;">Hei!</h1>
  <p>Vi har vurdert registreringen av <strong>${safeName}</strong>, og vi kan dessverre ikke godkjenne den. Profilen blir ikke publisert.</p>
  <p>Mener du at dette er feil, kan du svare på denne e-posten eller skrive til kontakt@opplevagent.no.</p>
  <p style="margin-top: 36px; font-size: 13px; color: #666;">Mvh,<br>Opplevagent — kontakt@opplevagent.no<br>https://opplevagent.no</p>
</body>
</html>`;
  const textContent = `Hei!

Vi har vurdert registreringen av ${providerName}, og vi kan dessverre ikke godkjenne den. Profilen blir ikke publisert.

Mener du at dette er feil, kan du svare på denne e-posten eller skrive til kontakt@opplevagent.no.

Mvh,
Opplevagent
kontakt@opplevagent.no
https://opplevagent.no
`;
  return { subject, htmlContent, textContent };
}

/** The claim magic-link mail as sent; the CRM copy renders it with a
 *  placeholder instead of the link (O3-4). */
export function renderGardssalgClaimMagicLink(providerName: string, verifyUrl: string): RenderedGardssalgMail {
  return {
    subject: `Logg inn på eierportalen for ${providerName} — Opplevagent`,
    htmlContent: buildGardssalgClaimMagicLinkHtml(providerName, verifyUrl),
    textContent: buildGardssalgClaimMagicLinkText(providerName, verifyUrl),
  };
}

/**
 * O3-4: the welcome mail after a completed claim — the Daniel-approved text
 * (marketing-drafts/2026-11-12-opplevagent-tekstpakke-oa-4.md, part 3)
 * verbatim. The HTML is derived from the same text: every line escaped, one
 * <p> per paragraph, the login address as a link.
 */
export function buildGardssalgClaimWelcomeEmail(providerName: string, loginUrl: string): RenderedGardssalgMail {
  const subject = `Du er nå eier av profilen til ${providerName} på Opplevagent`;
  const textContent = `Hei,

Du har tatt over profilen til ${providerName} på Opplevagent.

Du er logget inn i 7 dager på enheten du brukte nå. Senere logger du inn her: ${loginUrl}
Der ber du om en innloggingslenke, som kommer på e-post. Du trenger ikke passord.

Som eier kan du:
- rette opplysningene om stedet og åpningstidene
- bestemme om stedet skal ta imot forespørsler om besøk
- svare på forespørsler og se oversikten over dem

Har du ikke tatt over denne profilen selv, svarer du på denne e-posten med en gang, så stopper vi det.

Hilsen
Opplevagent`;
  const safeLogin = epEscape(loginUrl);
  const paragraphs = textContent.split("\n\n").map((para) =>
    `  <p>${para.split("\n").map((line) => epEscape(line).split(safeLogin).join(`<a href="${safeLogin}">${safeLogin}</a>`)).join("<br />\n")}</p>`,
  );
  const htmlContent = `<!DOCTYPE html>
<html lang="nb">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
</head>
<body style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', 'Helvetica Neue', sans-serif; line-height: 1.6; color: #333; max-width: 600px; margin: 0 auto; padding: 24px 20px;">
${paragraphs.join("\n")}
</body>
</html>`;
  return { subject, htmlContent, textContent };
}

function buildGardssalgClaimMagicLinkText(providerName: string, verifyUrl: string): string {
  return `Hei!

Klikk lenken under for å logge inn på eierportalen for ${providerName} på Opplevagent:

${verifyUrl}

Lenken er gyldig i 7 dager.

Hvis du ikke ba om denne innloggingen, kan du trygt ignorere e-posten.

Mvh,
Opplevagent
kontakt@opplevagent.no
https://opplevagent.no
`;
}

// ─── Gårdssalg/opplevagent cold-outreach templates (dev-request
// 2026-08-07-outreach-pool-krav123-og-pilot, AC4/AC6) — the "Revidert
// e-postutkast" from that dev-request, translated verbatim: Markdown -> HTML
// for the HTML version, plain text for the text version. [Produsentnavn] ->
// providerName, [profil-lenke] -> profileUrl. No other copy changes — the
// text itself was already reviewed/revised (statistikk-løftet + avsender-
// identitet fixes) in that dev-request, not re-derived here. See
// sendGardssalgOutreach()'s doc comment for why this is its own template
// rather than reusing buildGardssalgClaimMagicLinkHtml/Text above (different
// email entirely — cold outreach, not a magic-link login).
/** Where a producer's reply to the outreach mail lands. Exported so the CRM
 *  record of a send can name the same address the recipient actually sees. */
export const GARDSSALG_OUTREACH_REPLY_TO = "kontakt@opplevagent.no";

/**
 * The rendered gårdssalg outreach mail — subject + both body parts, exactly as
 * sendGardssalgOutreach() will put them on the wire.
 *
 * dev-request 2026-08-09-outreach-send-uten-crm-spor: the pilot-send route has
 * to file what it sent into the CRM, and a second hand-written copy of the copy
 * would drift from the real template the first time either changed. So the
 * renderer is the single source of truth and both callers go through it — the
 * sender to send it, the route to record it.
 */
export function renderGardssalgOutreach(
  providerName: string,
  profileUrl: string,
): { subject: string; text: string; html: string } {
  return {
    // Daniel, live session 2026-08-14. The previous subject was
    // «${providerName} har fått en profil på Opplevagent — vil dere se over den?»
    //
    // It ANNOUNCES something done to the recipient by a sender they have never
    // heard of, and «har fått en profil» reads to some as having been signed up
    // for something. The RFB campaign — same From address, same domain, same
    // DKIM, same Resend infrastructure — instead asks a question («Har vi info
    // riktig om X?») and got 9 replies from 64 sends over the same 14-day
    // window (14%), against Opplevagent's 1 of 24 (4%). Same plumbing, 3-4x the
    // reply rate, so the difference is the approach, not deliverability.
    //
    // This borrows that formula: a short question that asks a small favour and
    // presumes nothing. Changed as the ONLY variable on the next batch, so any
    // movement is attributable — see the copy assessment of 2026-08-14.
    subject: `Stemmer det vi har om ${providerName}?`,
    text: buildGardssalgOutreachText(providerName, profileUrl),
    html: buildGardssalgOutreachHtml(providerName, profileUrl),
  };
}

function buildGardssalgOutreachHtml(providerName: string, profileUrl: string): string {
  const safeName = epEscape(providerName);
  const safeUrl = epEscape(profileUrl);
  // Every style is INLINE, and there is deliberately no <style> block.
  // 2026-08-08: a <style>-block version of this template was observed in a
  // real inbox with the whole CSS rule-set rendered as visible body text (the
  // tags had been stripped upstream, the text content had not). Inline
  // attributes cannot fail that way — if they are dropped, the mail degrades
  // to unstyled but READABLE text, never to CSS-as-prose. Same reason the
  // signature below uses separate <p> elements rather than <br>: a stripped
  // <br> silently glues "Rett fra Bonden" onto the address on the next line.
  const P = `margin:0 0 14px;font-size:15px;line-height:1.7;color:#333`;
  return `<!DOCTYPE html>
<html lang="nb">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
</head>
<body style="margin:0;padding:0;background:#ffffff;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI','Helvetica Neue',sans-serif;color:#333">
  <div style="max-width:600px;margin:0 auto;padding:40px 20px;background:#ffffff">
    <div style="margin-bottom:24px;border-bottom:3px solid #0f5a50;padding-bottom:16px">
      <span style="font-size:22px;font-weight:700;color:#0f5a50">opplevagent.no</span>
    </div>

    <p style="${P}">Hei,</p>

    <p style="${P}"><strong>${safeName}</strong> har fått en profil på Opplevagent, bygget på offentlige kilder &mdash; Brønnøysundregistrene og deres egen nettside. Jeg vil gjerne at dere ser over den: <a href="${safeUrl}" style="color:#0f5a50">${safeUrl}</a></p>

    <p style="${P}">Grunnen til at jeg tar kontakt nå: regjeringens forslag om utvidet gårdssalg av alkohol er på høring med frist 5. september. Slik forslaget er formulert, skal salget knyttes til et betalt besøk med faglig innhold &mdash; omvisning, smaking eller foredrag. Blir det vedtatt, blir det å ta imot besøk en praktisk forutsetning for salg, ikke bare et hyggelig tillegg.</p>

    <p style="${P}">Kort om meg: jeg har bygget rettfrabonden.com, en katalog over norske matprodusenter laget for at AI-assistenter som ChatGPT og Claude skal kunne hente informasjon derfra og gi den videre til folk som spør. Mange produsenter har overtatt profilen sin der og fylt den ut selv. Opplevagent er det samme for opplevelser, og jeg har begynt med drikkeprodusenter.</p>

    <p style="${P}">Tre ting dere kan gjøre &mdash; alt er gratis:</p>
    <ol style="margin:0 0 14px;padding-left:22px;font-size:15px;line-height:1.7;color:#333">
      <li style="margin:8px 0"><strong>Se over profilen.</strong> Stemmer beskrivelsen og produktene? Si fra, så retter jeg.</li>
      <li style="margin:8px 0"><strong>Overta profilen.</strong> Da styrer dere innholdet selv, og ser hvor ofte profilen blir besøkt &mdash; inkludert hvor stor del av trafikken som kommer fra AI-assistenter.</li>
      <li style="margin:8px 0"><strong>Ta imot besøk.</strong> Hver profil har et påmeldingssystem dere kan velge å skru på. Gjesten melder seg på, dere bekrefter hver påmelding selv.</li>
    </ol>

    <p style="${P}">Slik det fungerer i dag, henter AI-assistenter informasjon herfra og gir den videre til den som spør. På sikt er målet at profilen deres skal kunne svare gjestens assistent direkte. Mer om hvordan det henger sammen: <a href="https://opplevagent.no/slik-fungerer-det" style="color:#0f5a50">opplevagent.no/slik-fungerer-det</a></p>

    <p style="${P}">Dette er et prosjekt under utvikling, så ting vil endre seg underveis &mdash; jeg setter stor pris på tilbakemeldinger. Vil dere ikke stå oppført, si fra, så fjerner jeg profilen med en gang.</p>

    <p style="${P}">Slik behandler vi opplysningene: <a href="https://opplevagent.no/personvern" style="color:#0f5a50">opplevagent.no/personvern</a>. Du kan når som helst protestere &ndash; svar &laquo;fjern&raquo;, så fjerner jeg profilen.</p>

    <div style="margin-top:36px;padding-top:18px;border-top:1px solid #eee">
      <p style="margin:0;font-size:13px;line-height:1.6;color:#666">Med vennlig hilsen</p>
      <p style="margin:0;font-size:13px;line-height:1.6;color:#666">Daniel Fredriksen</p>
      <p style="margin:0;font-size:13px;line-height:1.6;color:#666">Opplevagent</p>
      <p style="margin:0;font-size:13px;line-height:1.6;color:#666"><a href="mailto:kontakt@opplevagent.no" style="color:#0f5a50">kontakt@opplevagent.no</a></p>
    </div>
  </div>
</body>
</html>`;
}

function buildGardssalgOutreachText(providerName: string, profileUrl: string): string {
  return `Hei,

${providerName} har fått en profil på Opplevagent, bygget på offentlige kilder —
Brønnøysundregistrene og deres egen nettside. Jeg vil gjerne at dere ser over den:
${profileUrl}

Grunnen til at jeg tar kontakt nå: regjeringens forslag om utvidet gårdssalg av
alkohol er på høring med frist 5. september. Slik forslaget er formulert, skal
salget knyttes til et betalt besøk med faglig innhold — omvisning, smaking eller
foredrag. Blir det vedtatt, blir det å ta imot besøk en praktisk forutsetning for
salg, ikke bare et hyggelig tillegg.

Kort om meg: jeg har bygget rettfrabonden.com, en katalog over norske
matprodusenter laget for at AI-assistenter som ChatGPT og Claude skal kunne hente
informasjon derfra og gi den videre til folk som spør. Mange produsenter har
overtatt profilen sin der og fylt den ut selv. Opplevagent er det samme for
opplevelser, og jeg har begynt med drikkeprodusenter.

Tre ting dere kan gjøre — alt er gratis:
1. Se over profilen. Stemmer beskrivelsen og produktene? Si fra, så retter jeg.
2. Overta profilen. Da styrer dere innholdet selv, og ser hvor ofte profilen blir
   besøkt — inkludert hvor stor del av trafikken som kommer fra AI-assistenter.
3. Ta imot besøk. Hver profil har et påmeldingssystem dere kan velge å skru på.
   Gjesten melder seg på, dere bekrefter hver påmelding selv.

Slik det fungerer i dag, henter AI-assistenter informasjon herfra og gir den videre
til den som spør. På sikt er målet at profilen deres skal kunne svare gjestens
assistent direkte. Mer om hvordan det henger sammen:
https://opplevagent.no/slik-fungerer-det

Dette er et prosjekt under utvikling, så ting vil endre seg underveis — jeg setter
stor pris på tilbakemeldinger. Vil dere ikke stå oppført, si fra, så fjerner jeg
profilen med en gang.

Slik behandler vi opplysningene: https://opplevagent.no/personvern
Du kan når som helst protestere – svar «fjern», så fjerner jeg profilen.

Med vennlig hilsen
Daniel Fredriksen
Opplevagent
kontakt@opplevagent.no
`;
}

// ─── Gårdssalg outreach: template variants (dev-request 2026-08-15-outreach-
// ab-standard-vs-personlig-drikke) ───────────────────────────────────────────
//
// Daniel's A/B for the 2026-08-16 batch: 8 sends on the existing "standard"
// draft above vs. 8 on a "personal" draft that mirrors the RFB master
// template (A2A verticals/rfb/email-templates/outreach-v2.md) adapted for
// drink producers on Opplevagent. The two arms are attributable in every log
// by SUBJECT alone: standard asks «Stemmer det vi har om …?», personal asks
// «Har vi riktig info om …?» (adapted from the RFB formula «Har vi info
// riktig om …?» — word order corrected 2026-09-03, dev-request
// 2026-09-03-opplevagent-e-postmal-spraak-og-linjeskift; the RFB master
// template's own wording is untouched, tracked separately if ever fixed).
// Historical rows sent before 2026-09-03 were filed under the old subject —
// attribution queries over that period must match on both formulas.
//
// The personal variant is deliberately TEXT-ONLY (html: undefined) — the RFB
// template's spam-checklist specifies plain text, and matching its wire
// format is part of matching the draft. Signature is the PLATFORM address
// (kontakt@opplevagent.no), never the personal gmail the RFB template used
// to carry (removed 2026-08-15, Daniel live) — and never the RFB identity:
// the draft STYLE is borrowed, the platform separation is not.
export type GardssalgOutreachTemplate =
  | "standard"
  | "personal"
  | "personal-v4"
  | "personal-v4-followup"
  // dev-request 2026-11-15-opplevagent-fem-henvendelser (A2): round 2 and round 3.
  | "personal-v5-round2"
  | "personal-v5-round3"
  // dev-request 2026-12-13-oppfolgingstekster-uten-loftet-rfb-og-opplevagent-runde-2-3 (S2): rounds 2 and 3 for new sends.
  | "personal-v8-round2"
  | "personal-v8-round3"
  // dev-request 2026-11-15-opplevagent-fem-henvendelser (A3): round 4.
  | "personal-v6-round4"
  // dev-request 2026-12-08-opplevagent-ny-forste-henvendelse-synlighet: round 1 (replaces E for new sends).
  | "personal-v7-synlighet";

export function renderGardssalgOutreachPersonal(
  providerName: string,
  profileUrl: string,
): { subject: string; text: string; html?: string } {
  return {
    subject: `Har vi riktig info om ${providerName}?`,
    text: `Hei,

Jeg har laget en profil for ${providerName} som del av en åpen katalog over norske drikkeprodusenter og gårdsopplevelser. Du finner den her:

${profileUrl}

Bakgrunnen: AI-assistenter som ChatGPT og Claude svarer i økende grad direkte på spørsmål som «hvor kan jeg besøke en lokal produsent i nærheten». Norske produsenter forsvinner ofte i svarene fordi informasjonen deres ligger spredt. Jeg samler den på ett sted og holder profilene oppdaterte.

Det koster ingenting, og dere er ikke bundet til noe. Jeg ville bare sjekke at informasjonen stemmer, og at dere er OK med å være synlige der.

Si fra om noe må endres, eller om dere heller vil fjernes. Begge deler ordnes innen 24 timer.

Mvh,
Daniel Fredriksen
Opplevagent
kontakt@opplevagent.no

Slik behandler vi opplysningene: https://opplevagent.no/personvern

Du kan når som helst protestere – svar «fjern», så fjerner jeg profilen med en gang.
`,
  };
}

// ─── Gårdssalg outreach v4 (dev-request 2026-10-22-opplevagent-utsending-v4) ──
//
// Texts E (first) and F (follow-up) from marketing-drafts/2026-10-22-
// utsendingstekster-v4-opplevagent.md, approved by Daniel 2026-10-22 and used
// VERBATIM: only the table's fields are substituted. Text-only, one paragraph
// per line, no «katalog»/«registrert»/«oppføring».

/** Daniel's mobile number as he gave it live 2026-10-22 (fixed value, not a per-recipient field). */
export const GARDSSALG_OUTREACH_SIGNATURE_PHONE = "905 737 34";

/** Display name for the cold outreach only (the address is the platform's shared one). */
export const GARDSSALG_OUTREACH_FROM_NAME = "Daniel Fredriksen";

/**
 * `"Daniel Fredriksen" <kontakt@rettfrabonden.com>`. The ADDRESS is taken from
 * the platform identity (crmSenderAddress) so it can never drift from it; only the
 * display name differs from the other Opplevagent mail.
 */
export function gardssalgOutreachFromHeader(): string {
  // crmSenderAddress follows OPPLEVAGENT_SENDER_DOMAIN_ENABLED (O4-1): off =
  // kontakt@rettfrabonden.com exactly as before, on = kontakt@opplevagent.no.
  return `"${GARDSSALG_OUTREACH_FROM_NAME}" <${crmSenderAddress("experiences")}>`;
}

/**
 * Shared producer-name wash (also for the RFB lane later). Cut at the first
 * « — » or «, » and drop everything from there, then drop ONE trailing « AS»,
 * « SA», « DA», « ANS» or « ENK». Used in subject and text, never in URLs.
 */
export function cleanOutreachProviderName(raw: string): string {
  const name = (raw ?? "").trim();
  const cuts = [name.indexOf(" — "), name.indexOf(", ")].filter((i) => i >= 0);
  let out = cuts.length > 0 ? name.slice(0, Math.min(...cuts)) : name;
  out = out.trim().replace(/ (AS|SA|DA|ANS|ENK)$/, "").trim();
  return out === "" ? name : out;
}

export type GardssalgOutreachSubjectArm = "A" | "B";

/** Options for EmailService.sendGardssalgOutreach(). */
export interface GardssalgOutreachSendOpts {
  isTestSend?: boolean;
  template?: GardssalgOutreachTemplate;
  /** v4 render context (subject arm, {eier_url}, {måned}, first subject). */
  ctx?: GardssalgOutreachRenderCtx;
  /** Message-ID of the first mail; set on the v4 follow-up so it threads. */
  inReplyToMessageId?: string;
  /** References ids when they differ from In-Reply-To (point 10, see EmailOptions). */
  referencesMessageIds?: string[];
}

/** What a seed copy needs to re-render a run's real gårdssalg outreach mail exactly. */
export interface GardssalgOutreachSeedModel {
  providerName: string;
  profileUrl: string;
  template: GardssalgOutreachTemplate;
  ctx?: GardssalgOutreachRenderCtx;
  inReplyToMessageId?: string;
  referencesMessageIds?: string[];
}

export interface GardssalgOutreachRenderCtx {
  /** Subject arm for text E; alternates every first mail. Default "A". */
  arm?: GardssalgOutreachSubjectArm;
  /** `{eier_url}`. Default: derived from the profile URL (same slug). */
  eierUrl?: string;
  /** `{måned}` phrase for text F, see gardssalgOutreachMonthPhrase(). Required for F. */
  monthPhrase?: string;
  /** Subject of the first mail, when it exists in the CRM: F becomes `Re: <it>`. */
  firstSubject?: string | null;
  /** The provider's `producer_type`, for `{type_flertall}` in round 4 (A3) and in personal-v7-synlighet. Missing -> fallback. */
  producerType?: string | null;
  /**
   * Template of the producer's first real send (rounds 2-4 only). Picks the subject a
   * follow-up falls back to when there is no usable first mail to thread on: the
   * personal-v7-synlighet subject A for a producer whose first mail was that text,
   * else the E subject A, exactly as before.
   */
  firstTemplate?: string | null;
}

const NORWEGIAN_MONTHS = [
  "januar", "februar", "mars", "april", "mai", "juni",
  "juli", "august", "september", "oktober", "november", "desember",
];

function osloYearMonth(d: Date): { year: number; month: number } {
  const parts = new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Oslo", year: "numeric", month: "numeric" }).formatToParts(d);
  return {
    year: Number(parts.find((p) => p.type === "year")?.value),
    month: Number(parts.find((p) => p.type === "month")?.value),
  };
}

/**
 * `{måned}` for text F, from the month the first mail was sent (Oslo time):
 * same month as now -> «tidligere denne måneden»; same year -> «i september»;
 * last year -> «i desember i fjor»; older -> «i desember 2024».
 */
export function gardssalgOutreachMonthPhrase(firstSentAt: Date, now: Date): string {
  const a = osloYearMonth(firstSentAt);
  const b = osloYearMonth(now);
  if (a.year === b.year && a.month === b.month) return "tidligere denne måneden";
  const name = NORWEGIAN_MONTHS[a.month - 1];
  if (a.year === b.year) return `i ${name}`;
  if (a.year === b.year - 1) return `i ${name} i fjor`;
  return `i ${name} ${a.year}`;
}

export function gardssalgOutreachSubjectA(providerName: string): string {
  return `Har vi riktig info om ${cleanOutreachProviderName(providerName)}?`;
}

export function gardssalgOutreachSubjectB(providerName: string): string {
  return `Spørsmål om besøk hos ${cleanOutreachProviderName(providerName)}`;
}

/** Subject arm A of personal-v7-synlighet (arm B is gardssalgOutreachSubjectB, unchanged). */
export function gardssalgOutreachSubjectASynlighet(providerName: string): string {
  return `Jeg vil gjøre ${cleanOutreachProviderName(providerName)} lettere å finne`;
}

/** Text E — first contact. */
export function renderGardssalgOutreachV4First(
  providerName: string,
  profileUrl: string,
  ctx: GardssalgOutreachRenderCtx = {},
): { subject: string; text: string; html?: string } {
  const navn = cleanOutreachProviderName(providerName);
  const eierUrl = ctx.eierUrl ?? profileUrl.replace("/kategori/gardssalg/produsent/", "/kategori/gardssalg/eier/");
  const subject = ctx.arm === "B" ? gardssalgOutreachSubjectB(providerName) : gardssalgOutreachSubjectA(providerName);
  const paragraphs = [
    `Hei,`,
    `Jeg har ett spørsmål om ${navn}: tar dere imot besøk? Jeg heter Daniel Fredriksen og driver Opplevagent, en gratis oversikt over bryggerier, siderier og brennerier i Norge som man kan besøke. Dere står der allerede:`,
    `${profileUrl}`,
    `Besøk er det vi oftest tar feil av, så et kort svar hjelper mye. Er noe annet feil, kan dere bare svare på denne e-posten, så retter jeg det.`,
    `Grunnen til at jeg gjør dette, er at mange nå spør ChatGPT og lignende tjenester om hvor de kan dra på smaking. Små produsenter kommer ofte ikke med i svarene, fordi informasjonen om dem er spredt eller gammel. Opplevagent samler den og setter den opp slik at disse tjenestene kan lese den. Det erstatter ikke nettsiden deres, men gjør at dere blir funnet der folk nå spør.`,
    `Det koster ingenting å stå der, og dere binder dere ikke til noe. Vil dere styre siden selv, kan dere ta den over her, uten passord: ${eierUrl}`,
    `Vil dere ikke være med, svarer dere bare «fjern», så tar jeg siden ned innen et døgn.`,
    `Vennlig hilsen\nDaniel Fredriksen\nOpplevagent\n${GARDSSALG_OUTREACH_SIGNATURE_PHONE}`,
    `Slik behandler jeg opplysningene: https://opplevagent.no/personvern`,
  ];
  return { subject, text: paragraphs.join("\n\n") };
}

/** Text F — follow-up (threaded as `Re: <first subject>` when the first mail is known). */
export function renderGardssalgOutreachV4Followup(
  providerName: string,
  profileUrl: string,
  ctx: GardssalgOutreachRenderCtx = {},
): { subject: string; text: string; html?: string } {
  if (!ctx.monthPhrase) throw new Error("renderGardssalgOutreachV4Followup: monthPhrase is required");
  const navn = cleanOutreachProviderName(providerName);
  const first = ctx.firstSubject?.trim();
  const subject = first ? (/^Re: /i.test(first) ? first : `Re: ${first}`) : gardssalgOutreachSubjectA(providerName);
  const paragraphs = [
    `Hei igjen,`,
    `Jeg skrev til dere ${ctx.monthPhrase} om ${navn} på Opplevagent. Det holder med ett ord: tar dere imot besøk, ja eller nei?`,
    `${profileUrl}`,
    `Det er gratis å stå der. Vil dere ikke være med, svarer dere «fjern». Jeg skriver ikke igjen om dette.`,
    `Vennlig hilsen\nDaniel Fredriksen`,
    `Slik behandler jeg opplysningene: https://opplevagent.no/personvern`,
  ];
  return { subject, text: paragraphs.join("\n\n") };
}

// ─── Gårdssalg outreach rounds 2 and 3 (dev-request 2026-11-15-opplevagent-fem-henvendelser, A2) ──
//
// Texts «Runde 2 (godkjent)» and «Runde 3 (godkjent)» from marketing-drafts/
// 2026-11-15-utsendingstekster-opplevagent-runde-2-5.md, approved by Daniel
// 2026-11-15 and used VERBATIM: only {navn}, {måned}, {profileUrl} and {eier_url}
// are substituted. Round 2 is text F without «Jeg skriver ikke igjen om dette.».
// Both are sent like F: plain text, `Re: <first subject>` in the first mail's
// thread when it exists, else a new mail with subject A.

/** Templates sent as a reply in the first mail's thread (every round after the first). */
export const GARDSSALG_OUTREACH_FOLLOWUP_TEMPLATES: ReadonlySet<string> = new Set<GardssalgOutreachTemplate>([
  "personal-v4-followup",
  "personal-v5-round2",
  "personal-v5-round3",
  "personal-v8-round2",
  "personal-v8-round3",
  "personal-v6-round4",
]);

function gardssalgOutreachFollowupSubject(providerName: string, ctx: GardssalgOutreachRenderCtx): string {
  const first = ctx.firstSubject?.trim();
  if (first) return /^Re: /i.test(first) ? first : `Re: ${first}`;
  // No usable first mail: a new mail with subject A of the text the producer got first
  // (dev-request 2026-12-08-…-synlighet). E threads and unknown first templates: E's subject A.
  return ctx.firstTemplate === "personal-v7-synlighet"
    ? gardssalgOutreachSubjectASynlighet(providerName)
    : gardssalgOutreachSubjectA(providerName);
}

/** Round 2 — text F without the promise sentence. */
export function renderGardssalgOutreachRound2(
  providerName: string,
  profileUrl: string,
  ctx: GardssalgOutreachRenderCtx = {},
): { subject: string; text: string; html?: string } {
  if (!ctx.monthPhrase) throw new Error("renderGardssalgOutreachRound2: monthPhrase is required");
  const navn = cleanOutreachProviderName(providerName);
  const paragraphs = [
    `Hei igjen,`,
    `Jeg skrev til dere ${ctx.monthPhrase} om ${navn} på Opplevagent. Det holder med ett ord: tar dere imot besøk, ja eller nei?`,
    `${profileUrl}`,
    `Det er gratis å stå der. Vil dere ikke være med, svarer dere «fjern».`,
    `Vennlig hilsen\nDaniel Fredriksen`,
    `Slik behandler jeg opplysningene: https://opplevagent.no/personvern`,
  ];
  return { subject: gardssalgOutreachFollowupSubject(providerName, ctx), text: paragraphs.join("\n\n") };
}

/** Round 3 — «Kan dere se over siden?». */
export function renderGardssalgOutreachRound3(
  providerName: string,
  profileUrl: string,
  ctx: GardssalgOutreachRenderCtx = {},
): { subject: string; text: string; html?: string } {
  const navn = cleanOutreachProviderName(providerName);
  const eierUrl = ctx.eierUrl ?? profileUrl.replace("/kategori/gardssalg/produsent/", "/kategori/gardssalg/eier/");
  const paragraphs = [
    `Hei,`,
    `${navn} står på Opplevagent med det jeg har funnet i Brønnøysundregistrene og på nettsiden deres. Jeg har ikke hørt fra dere, så jeg vet ikke om det stemmer.`,
    `Kan dere se over siden? Det tar to minutter: ${profileUrl}`,
    `Er noe feil, svarer dere på denne e-posten, så retter jeg det. Dere kan også rette alt selv, uten passord: ${eierUrl}`,
    `Vil dere ikke stå der, svarer dere «fjern».`,
    `Vennlig hilsen\nDaniel Fredriksen`,
    `Slik behandler jeg opplysningene: https://opplevagent.no/personvern`,
  ];
  return { subject: gardssalgOutreachFollowupSubject(providerName, ctx), text: paragraphs.join("\n\n") };
}

// ─── Gårdssalg outreach rounds 2 and 3 without the promise (dev-request
// 2026-12-13-oppfolgingstekster-uten-loftet-rfb-og-opplevagent-runde-2-3, S2) ──
//
// Texts «Opplevagent, runde 2» and «Opplevagent, runde 3» from marketing-drafts/
// 2026-12-13-oppfolgingstekster-rfb-andre-henvendelse-og-opplevagent-runde-2-3.md, approved by
// Daniel 2026-12-13 and used VERBATIM: only {måned}, {navn}, {profileUrl} and {eier_url}
// are substituted. They replace personal-v5-round2/-round3 for new sends (those stay in the
// types and the measurement for history). Sent like every follow-up: plain text,
// `Re: <first subject>` in the first mail's thread when it exists. Neither text contains a
// promise sentence, so neither is in GARDSSALG_OUTREACH_PROMISE_TEMPLATES.

/** Approved round-2 text with its placeholders, character for character as in the markdown fence. */
export const GARDSSALG_OUTREACH_V8_ROUND2_TEXT = `Hei igjen,

Jeg skrev til dere {måned} om {navn} på Opplevagent. Siden er gratis markedsføring for dere. Jeg har bygget Opplevagent som en kunnskapsbase, så folk som leter etter et sted å besøke, kan finne dere når de søker på Google eller spør ChatGPT og lignende tjenester. Siden deres ligger her:

{profileUrl}

Gi gjerne en tilbakemelding om dere ønsker noe endret, eller om det ser bra ut slik det står nå. Skriv også gjerne om dere tar imot besøk, så fører jeg det inn.

Det koster ingenting å stå der. Vil dere ikke være med, svarer dere «fjern», så tar jeg siden ned innen et døgn.

Vennlig hilsen
Daniel Fredriksen
Opplevagent

Slik behandler jeg opplysningene: https://opplevagent.no/personvern`;

/** Approved round-3 text with its placeholders, character for character as in the markdown fence. */
export const GARDSSALG_OUTREACH_V8_ROUND3_TEXT = `Hei igjen,

Jeg har skrevet til dere før om {navn} på Opplevagent. Siden er gratis markedsføring for dere. Jeg har bygget Opplevagent som en kunnskapsbase, så folk som leter etter et sted å besøke, kan finne dere når de søker på Google eller spør ChatGPT og lignende tjenester. Siden deres ligger her:

{profileUrl}

Gi gjerne en tilbakemelding om dere ønsker noe endret, eller om det ser bra ut slik det står nå. Et kort svar på denne e-posten er nok. Dere kan også rette alt selv, uten passord: {eier_url}

Det koster ingenting å stå der. Vil dere ikke være med, svarer dere «fjern», så tar jeg siden ned innen et døgn.

Vennlig hilsen
Daniel Fredriksen
Opplevagent

Slik behandler jeg opplysningene: https://opplevagent.no/personvern`;

function fillGardssalgOutreachV8(text: string, fields: Record<string, string>): string {
  // One pass: a substituted value is never scanned for placeholders again.
  return text.replace(/\{(måned|navn|profileUrl|eier_url)\}/g, (m, k: string) => (k in fields ? fields[k] : m));
}

/** personal-v8-round2 — second contact without the promise; no owner link. */
export function renderGardssalgOutreachV8Round2(
  providerName: string,
  profileUrl: string,
  ctx: GardssalgOutreachRenderCtx = {},
): { subject: string; text: string; html?: string } {
  if (!ctx.monthPhrase) throw new Error("renderGardssalgOutreachV8Round2: monthPhrase is required");
  const text = fillGardssalgOutreachV8(GARDSSALG_OUTREACH_V8_ROUND2_TEXT, {
    "måned": ctx.monthPhrase,
    navn: cleanOutreachProviderName(providerName),
    profileUrl,
  });
  return { subject: gardssalgOutreachFollowupSubject(providerName, ctx), text };
}

/** personal-v8-round3 — third contact without the promise; with the owner link. */
export function renderGardssalgOutreachV8Round3(
  providerName: string,
  profileUrl: string,
  ctx: GardssalgOutreachRenderCtx = {},
): { subject: string; text: string; html?: string } {
  const text = fillGardssalgOutreachV8(GARDSSALG_OUTREACH_V8_ROUND3_TEXT, {
    navn: cleanOutreachProviderName(providerName),
    profileUrl,
    eier_url: ctx.eierUrl ?? profileUrl.replace("/kategori/gardssalg/produsent/", "/kategori/gardssalg/eier/"),
  });
  return { subject: gardssalgOutreachFollowupSubject(providerName, ctx), text };
}

// ─── Gårdssalg outreach round 4 (dev-request 2026-11-15-opplevagent-fem-henvendelser, A3) ──
//
// Text «Runde 4 (godkjent)» from marketing-drafts/2026-12-04-utkast-opplevagent-synlighet-
// forste-henvendelse-og-runde-4.md, approved by Daniel 2026-12-05 (first bullet «Dere kan bli funnet», 12:15Z) and used VERBATIM: only
// {type_flertall}, {navn}, {profileUrl} and {eier_url} are substituted. Sent like rounds 2
// and 3: plain text, `Re: <first subject>` in the first mail's thread when it exists.
// No promise sentence, so not in GARDSSALG_OUTREACH_PROMISE_TEMPLATES.

/** Fallback `{type_flertall}` when the provider has no (known) producer_type. */
export const GARDSSALG_OUTREACH_TYPE_FLERTALL_FALLBACK = "bryggerier og destillerier";

const GARDSSALG_OUTREACH_TYPE_FLERTALL: Readonly<Record<string, string>> = {
  // DRINK_PRODUCER_TYPES (route-corridor-service.ts), both spellings where it has two.
  bryggeri: "bryggerier",
  seltzeri: "bryggerier", // hard seltzer is brewed; closest word in the approved list
  destilleri: "destillerier",
  sideri: "siderier",
  cideri: "siderier",
  "vingård": "vingårder",
  vingard: "vingårder",
  "mjøderi": "mjøderier",
  mjoderi: "mjøderier",
};

/** `{type_flertall}` for round 4, from the provider's `producer_type` (trimmed, case-insensitive). */
export function gardssalgOutreachTypeFlertall(producerType: string | null | undefined): string {
  const key = String(producerType ?? "").trim().toLowerCase();
  return Object.prototype.hasOwnProperty.call(GARDSSALG_OUTREACH_TYPE_FLERTALL, key)
    ? GARDSSALG_OUTREACH_TYPE_FLERTALL[key]
    : GARDSSALG_OUTREACH_TYPE_FLERTALL_FALLBACK;
}

/** Round 4 — what the producer gets out of the page, and one yes/no question. */
export function renderGardssalgOutreachRound4(
  providerName: string,
  profileUrl: string,
  ctx: GardssalgOutreachRenderCtx = {},
): { subject: string; text: string; html?: string } {
  const navn = cleanOutreachProviderName(providerName);
  const eierUrl = ctx.eierUrl ?? profileUrl.replace("/kategori/gardssalg/produsent/", "/kategori/gardssalg/eier/");
  const typeFlertall = gardssalgOutreachTypeFlertall(ctx.producerType);
  const paragraphs = [
    `Hei,`,
    `Opplevagent har en egen del for norske ${typeFlertall} som tar imot besøk, og ${navn} har allerede en gratis side der. Dette får dere ut av den:`,
    [
      `– Dere kan bli funnet når folk spør Google, ChatGPT og lignende tjenester om ${typeFlertall} de kan besøke.`,
      `– Dere styrer teksten, åpningstidene og varene selv, uten passord.`,
      `– Dere ser hvor mange som har vært inne på siden.`,
      `– Dere kan selv slå på besøksforespørsler, og svare ja eller nei på e-post.`,
    ].join("\n"),
    `Siden deres: ${profileUrl}\nTa den over her: ${eierUrl}`,
    `Ett spørsmål uansett: tar dere imot besøk? Svar «ja» eller «nei», så fører jeg det inn.`,
    `Vil dere ikke stå der, svarer dere «fjern».`,
    `Vennlig hilsen\nDaniel Fredriksen`,
    `Slik behandler jeg opplysningene: https://opplevagent.no/personvern`,
  ];
  return { subject: gardssalgOutreachFollowupSubject(providerName, ctx), text: paragraphs.join("\n\n") };
}

// ─── Gårdssalg outreach first contact, synlighet (dev-request 2026-12-08-opplevagent-ny-forste-henvendelse-synlighet) ──
//
// Text «Første henvendelse, versjon 3 (godkjent 2026-12-08)» from marketing-drafts/
// 2026-12-04-utkast-opplevagent-synlighet-forste-henvendelse-og-runde-4.md, approved by
// Daniel 2026-12-08 and used VERBATIM (the fence content, 1 176 chars, sha256
// 7a0c476d2f766c86f3b9ab2ba1bd29938fa7495265fb37b2c0395207c7f5f899): only {type_flertall},
// {navn}, {url}, {eier_url} and {mobil} are substituted. Round 1 for producers who never got
// a mail; producers who got E (personal-v4) are past round 1 and never get it. Plain text,
// subject arm A «Jeg vil gjøre {navn} lettere å finne», arm B unchanged.

/** The approved text with its placeholders, character for character as in the markdown fence. */
export const GARDSSALG_OUTREACH_SYNLIGHET_FIRST_TEXT = `Hei,

Jeg heter Daniel Fredriksen og driver Opplevagent, som har en egen del for norske {type_flertall} som tar imot besøk. Jeg vil gjøre {navn} lettere å finne for folk som leter etter et sted å besøke.

Mange spør nå ChatGPT og lignende tjenester om hvor de kan dra på smaking. Små produsenter kommer sjelden med i svarene, fordi informasjonen om dem er spredt eller gammel. {navn} har allerede en gratis side hos oss:

{url}

Dette får dere ut av den:

– Dere kan bli funnet når folk spør Google, ChatGPT og lignende tjenester om {type_flertall} de kan besøke.
– Dere styrer teksten, åpningstidene og varene selv, uten passord.
– Dere ser hvor mange som har vært inne på siden.
– Dere kan selv slå på besøksforespørsler, og svare ja eller nei på e-post.

Ett spørsmål avgjør om siden er til nytte: tar dere imot besøk? Det holder med ja eller nei.

Det koster ingenting, og dere binder dere ikke til noe. Vil dere styre siden selv, kan dere ta den over her: {eier_url}

Vil dere ikke være med, svarer dere «fjern», så tar jeg siden ned innen et døgn.

Vennlig hilsen
Daniel Fredriksen
Opplevagent
{mobil}

Slik behandler jeg opplysningene: https://opplevagent.no/personvern`;

/** First-contact templates (round 1): E and its successor. Arm alternation and the measurement read these. */
export const GARDSSALG_OUTREACH_FIRST_TEMPLATES: ReadonlySet<string> = new Set<GardssalgOutreachTemplate>([
  "personal-v4",
  "personal-v7-synlighet",
]);

/** personal-v7-synlighet — first contact with visibility as the main message. */
export function renderGardssalgOutreachSynlighetFirst(
  providerName: string,
  profileUrl: string,
  ctx: GardssalgOutreachRenderCtx = {},
): { subject: string; text: string; html?: string } {
  const fields: Record<string, string> = {
    navn: cleanOutreachProviderName(providerName),
    url: profileUrl,
    eier_url: ctx.eierUrl ?? profileUrl.replace("/kategori/gardssalg/produsent/", "/kategori/gardssalg/eier/"),
    type_flertall: gardssalgOutreachTypeFlertall(ctx.producerType),
    mobil: GARDSSALG_OUTREACH_SIGNATURE_PHONE,
  };
  // One pass: a substituted value is never scanned for placeholders again.
  const text = GARDSSALG_OUTREACH_SYNLIGHET_FIRST_TEXT.replace(/\{(navn|url|eier_url|type_flertall|mobil)\}/g, (_m, k: string) => fields[k]);
  const subject = ctx.arm === "B" ? gardssalgOutreachSubjectB(providerName) : gardssalgOutreachSubjectASynlighet(providerName);
  return { subject, text };
}

/**
 * The one variant dispatcher both the send path and the CRM-filing path go
 * through (same single-source rule as renderGardssalgOutreach itself, per
 * dev-request 2026-08-09-outreach-send-uten-crm-spor): what left the wire is
 * what gets filed, for either arm.
 */
export function renderGardssalgOutreachVariant(
  template: GardssalgOutreachTemplate,
  providerName: string,
  profileUrl: string,
  ctx?: GardssalgOutreachRenderCtx,
): { subject: string; text: string; html?: string } {
  if (template === "personal-v4") return renderGardssalgOutreachV4First(providerName, profileUrl, ctx);
  if (template === "personal-v4-followup") return renderGardssalgOutreachV4Followup(providerName, profileUrl, ctx);
  if (template === "personal-v5-round2") return renderGardssalgOutreachRound2(providerName, profileUrl, ctx);
  if (template === "personal-v5-round3") return renderGardssalgOutreachRound3(providerName, profileUrl, ctx);
  if (template === "personal-v8-round2") return renderGardssalgOutreachV8Round2(providerName, profileUrl, ctx);
  if (template === "personal-v8-round3") return renderGardssalgOutreachV8Round3(providerName, profileUrl, ctx);
  if (template === "personal-v6-round4") return renderGardssalgOutreachRound4(providerName, profileUrl, ctx);
  if (template === "personal-v7-synlighet") return renderGardssalgOutreachSynlighetFirst(providerName, profileUrl, ctx);
  if (template === "personal") return renderGardssalgOutreachPersonal(providerName, profileUrl);
  if (template === "standard") return renderGardssalgOutreach(providerName, profileUrl);
  // dev-request 2026-11-15-opplevagent-fem-henvendelser (A1): an unknown name never
  // falls back to `standard` (an August text with a September deadline).
  throw new UnknownGardssalgOutreachTemplateError(String(template));
}

export class UnknownGardssalgOutreachTemplateError extends Error {
  constructor(public readonly template: string) {
    super(`unknown gårdssalg outreach template: ${template}`);
    this.name = "UnknownGardssalgOutreachTemplateError";
  }
}

const GARDSSALG_OUTREACH_TEMPLATE_NAMES: ReadonlySet<string> = new Set<GardssalgOutreachTemplate>([
  "standard",
  "personal",
  "personal-v4",
  "personal-v4-followup",
  "personal-v5-round2",
  "personal-v5-round3",
  "personal-v8-round2",
  "personal-v8-round3",
  "personal-v6-round4",
  "personal-v7-synlighet",
]);

export function isGardssalgOutreachTemplate(name: unknown): name is GardssalgOutreachTemplate {
  return typeof name === "string" && GARDSSALG_OUTREACH_TEMPLATE_NAMES.has(name);
}

export const emailService = new EmailService();
