// ─── resend-webhook.ts (owner decision 2026-09-29 «Blacklist bounces», narrowed by «1B») ─
// Automatic bounce/complaint intake. Before this, email_bounces was filled
// ONLY by a manual POST /admin/email-bounces, so the two platform jobs whose
// auto-pause reads it — the RFB daily send (rfb-marketing-daily.ts G3) and
// the Opplevagent lane (routes/opplevelser.ts, recent-bounce auto-pause) —
// never had anything to fire on. Resend now POSTs its own events to
// /webhooks/resend (routes/resend-webhook.ts) and this module:
//
//   1. verifySvixSignature(): Resend signs webhooks with Svix. Signed content
//      is `${svix-id}.${svix-timestamp}.${raw body}`, HMAC-SHA256 keyed with
//      the base64 part of the `whsec_…` secret, base64-encoded; the
//      svix-signature header carries one or more space-separated `v1,<sig>`
//      entries (several during a secret rotation). Timestamp must be within
//      ±5 min of now (replay window); every candidate is compared with
//      crypto.timingSafeEqual. Pure — no DB, no env.
//   2. processResendWebhookEvent(): acts on a VERIFIED event, in ONE
//      transaction keyed on svix-id (resend_webhook_events PRIMARY KEY):
//        • email.bounced with bounce.type "Permanent" (hard) and
//          email.complained (spam complaint) → bounceService.record() into
//          email_bounces (bounce_type 'hard' / 'complaint'). That row is the
//          ONLY thing written. It suppresses OUTREACH, and only outreach:
//          every automated outreach sender reads it — the RFB outreach gate
//          (computeOutreachCandidates' is_hard_bounced), compose's
//          recipient_bounced guard (executeCompose, the RFB daily job's send
//          path), the Opplevagent gårdssalg eligibility
//          (computeGardssalgOutreachSendEligibility → pilot-send, daily-prep,
//          daily-run, candidates) and its send-time re-check
//          (sendGardssalgOutreachToEligibleProvider) — plus both auto-pauses.
//        • NO agent_blocklist row (owner decision «1B», 2026-09-29). The
//          general blocklist's email-keyed isBlocked() is ALSO read by
//          ordering (catalog-offers canOrder), order notifications
//          (order-notify-service) and registration (marketplace register /
//          claim). A hard bounce or a spam complaint about a cold email is not
//          a reason to stop a producer from being ordered from, being told
//          about an order, or registering — so it must not reach that table.
//          Never touches agents/profiles either.
//        • email.bounced with any other bounce.type (Transient/Undetermined/
//          missing) → soft: ledger row + console line, nothing recorded.
//          Mailbox-full / greylisting is not a dead address.
//          Exception (dev-request 2026-11-29-resend-hendelsespuls, point 8): a
//          Transient bounce whose diagnostic says «Message expired» (the mail
//          ran out undelivered) ALSO writes one email_expired_holds row
//          (services/expired-address-hold.ts), which holds that exact address
//          out of the next outreach round on both platforms. Outcome stays
//          soft_bounce_logged; no email_bounces / agent_blocklist / profile
//          write.
//        • email.delivered (eierkrav skive C2, 2026-11-06) → one
//          email_delivery_events row (svix_id UNIQUE, resend_email_id,
//          recipient, delivered_at, crm_message_id) so a verifier can tell
//          "delivered to the receiving server" from "only sent". Exactly one
//          plausible recipient is required, as for bounces; otherwise ledger
//          row (ambiguous_recipient) + console line, no delivery row. Touches
//          nothing else: no email_bounces / agent_blocklist / profiles /
//          outreach-gate effect. crm_message_id comes from
//          resolveDeliveryCrmMessage() (section 4) and may be NULL.
//        • any other event type → 200, nothing written (so subscribing to
//          more events in the Resend dashboard is harmless).
//      A failure anywhere rolls the whole event back (ledger row included),
//      the route answers 500 and Svix retries — never a half-applied event.
//   3. resolveBounceSendAttribution(): which of OUR sends bounced, so the
//      email_bounces row carries agent_id_at_send / batch_id / lane_at_send
//      (always NULL from this webhook before 2026-10-04). See its comment.
//   4. resolveDeliveryCrmMessage() / latestDeliveryFor(): which outbound
//      crm_messages row a delivery belongs to (recipient + time, same reason
//      as 3), and the read helper the verifier uses. See their comments.
//
// Deliberately OUT of scope: catching up on bounces/complaints that happened
// BEFORE the webhook was configured (would need Resend API polling —
// GET /emails/{id} per sent message, or a dashboard export fed through the
// existing POST /admin/email-bounces). Svix only delivers events that occur
// after the endpoint exists.
//
// PII: the only personal datum persisted or logged is the recipient address.
// Subject/from/body/headers of the payload are never stored or logged; the
// bounce diagnostic (bounce.message — the remote MTA's text) is kept, capped,
// in email_bounces.reason only, for the enrichment agent's investigation.

import { recordMessageDelivery } from "./crm-delivery-status";
import crypto from "crypto";
import { getDb } from "../database/init";
import { getDb as getVerticalDb } from "../database/db-factory";
import { bounceService } from "./bounce-service";
import { normalizeEmail } from "./blocklist-service";
import { isMessageExpiredBounce, recordExpiredHold } from "./expired-address-hold";
import { crmMessageByProviderMessageId, learnProviderMessageId, normalizeProviderMessageId } from "./provider-message-id";

export const SVIX_TIMESTAMP_TOLERANCE_SECONDS = 5 * 60;
export const RESEND_WEBHOOK_SOURCE = "resend-webhook";
const REASON_MAX_CHARS = 300;

// ─── 1. Svix signature ──────────────────────────────────────────────────
export type SvixVerifyResult =
  | { ok: true }
  | { ok: false; reason: "missing_headers" | "bad_timestamp" | "stale_timestamp" | "bad_signature" };

/** base64 key bytes of a `whsec_…` secret; empty Buffer when unusable. */
export function decodeSvixSecret(secret: string): Buffer {
  const s = String(secret || "").trim();
  const b64 = s.startsWith("whsec_") ? s.slice("whsec_".length) : s;
  if (!b64 || !/^[A-Za-z0-9+/]+={0,2}$/.test(b64)) return Buffer.alloc(0);
  return Buffer.from(b64, "base64");
}

/** The v1 signature Svix would send for this (id, timestamp, body). Tests sign with it too. */
export function computeSvixSignature(key: Buffer, id: string, timestamp: string, rawBody: Buffer | string): string {
  const body = typeof rawBody === "string" ? Buffer.from(rawBody, "utf8") : rawBody;
  return crypto
    .createHmac("sha256", key)
    .update(Buffer.concat([Buffer.from(`${id}.${timestamp}.`, "utf8"), body]))
    .digest("base64");
}

export function verifySvixSignature(input: {
  key: Buffer;
  id: string | undefined;
  timestamp: string | undefined;
  signatureHeader: string | undefined;
  rawBody: Buffer;
  nowSeconds?: number;
}): SvixVerifyResult {
  const { key, id, timestamp, signatureHeader, rawBody } = input;
  if (!id || !timestamp || !signatureHeader) return { ok: false, reason: "missing_headers" };
  // Svix timestamps are integer UNIX seconds; anything else is not theirs.
  if (!/^\d{1,12}$/.test(timestamp)) return { ok: false, reason: "bad_timestamp" };
  const now = input.nowSeconds ?? Math.floor(Date.now() / 1000);
  // Both directions: an old timestamp is a replay, a far-future one is a
  // pre-signed replay waiting to happen.
  if (Math.abs(now - Number(timestamp)) > SVIX_TIMESTAMP_TOLERANCE_SECONDS) {
    return { ok: false, reason: "stale_timestamp" };
  }
  const expected = Buffer.from(computeSvixSignature(key, id, timestamp, rawBody), "base64");
  for (const part of signatureHeader.split(" ")) {
    const comma = part.indexOf(",");
    if (comma < 0 || part.slice(0, comma) !== "v1") continue;
    const candidate = Buffer.from(part.slice(comma + 1), "base64");
    // timingSafeEqual throws on unequal lengths — a length mismatch is simply
    // "not this one" (and leaks nothing: the expected length is public, 32).
    if (candidate.length === expected.length && crypto.timingSafeEqual(candidate, expected)) {
      return { ok: true };
    }
  }
  return { ok: false, reason: "bad_signature" };
}

// ─── 2. Event processing ────────────────────────────────────────────────
export type ResendWebhookOutcome =
  | "hard_bounce_recorded"
  | "complaint_recorded"
  | "soft_bounce_logged"
  | "delivery_recorded"
  | "ambiguous_recipient"
  | "ignored_event_type"
  | "event_logged"
  | "duplicate";

export interface ResendWebhookResult {
  httpStatus: number;
  body: { received: true; outcome: ResendWebhookOutcome; event_type?: string; duplicate?: boolean };
}

const ACTED_EVENT_TYPES = new Set(["email.bounced", "email.complained", "email.delivered"]);
// dev-request 2026-11-29-resend-hendelsespuls-og-dmarc-kilde-per-rad, point 11:
// event types that are only RECORDED in the resend_webhook_events ledger (so
// they show in the daily pulse and GET /admin/resend-webhook/summary) and
// answered 200. Nothing else is written for them: no email_bounces row, no
// CRM delivery verdict, no suppression. Whether they are switched on in
// Resend is the owner's choice.
export const LOGGED_ONLY_EVENT_TYPES = new Set(["email.delivery_delayed", "email.failed", "email.suppressed"]);

/** 1 when the event carried a non-empty data.message_id, else 0 (point 4; a flag, never the id). */
function hasMessageId(data: any): number {
  return typeof data?.message_id === "string" && data.message_id.trim() !== "" ? 1 : 0;
}
// Mirrors the upper bound of a valid address (RFC 5321 path limit) plus a
// minimal local@domain shape. Not a validator — just "is this plausibly the
// one recipient address, and not junk we'd write into email_bounces".
const PLAUSIBLE_EMAIL = /^[^\s@]{1,64}@[^\s@]{1,255}$/;

/** Exactly one plausible recipient, normalized; null otherwise. */
function singleRecipient(data: any): string | null {
  const raw = data?.to;
  const list: unknown[] = Array.isArray(raw) ? raw : typeof raw === "string" ? [raw] : [];
  // Multi-recipient event: Resend does not say WHICH address bounced, and
  // suppressing a co-recipient that didn't bounce would be wrong. Every send
  // path in this repo mails exactly one `to`, so this never happens for our
  // own outreach — it's logged, not acted on.
  if (list.length !== 1 || typeof list[0] !== "string") return null;
  // Resend may hand back a display-name form ("Navn <a@b.no>").
  const m = /<([^<>]+)>\s*$/.exec(list[0]);
  const addr = normalizeEmail(m ? m[1] : list[0]);
  return PLAUSIBLE_EMAIL.test(addr) && addr.length <= 320 ? addr : null;
}

function isoOrNow(v: unknown): string {
  if (typeof v === "string" && !Number.isNaN(Date.parse(v))) return new Date(v).toISOString();
  return new Date().toISOString();
}

/**
 * Acts on an already signature-verified Resend event. `event` is the parsed
 * raw body. Idempotent on svixId. Throws only on a DB failure (caller → 500,
 * Svix retries; the transaction left nothing behind).
 */
export function processResendWebhookEvent(svixId: string, event: any): ResendWebhookResult {
  const type = typeof event?.type === "string" ? event.type : "";
  if (LOGGED_ONLY_EVENT_TYPES.has(type)) {
    const data = event?.data ?? {};
    const email = singleRecipient(data);
    const changes = getDb()
      .prepare(
        `INSERT OR IGNORE INTO resend_webhook_events (svix_id, event_type, email, outcome, has_message_id) VALUES (?, ?, ?, ?, ?)`,
      )
      .run(svixId, type, email, "event_logged", hasMessageId(data)).changes;
    if (changes === 0) {
      return { httpStatus: 200, body: { received: true, outcome: "duplicate", event_type: type, duplicate: true } };
    }
    console.log(`[resend-webhook] ${type} event_logged` + (email ? ` ${email}` : ""));
    return { httpStatus: 200, body: { received: true, outcome: "event_logged", event_type: type } };
  }
  if (!ACTED_EVENT_TYPES.has(type)) {
    return { httpStatus: 200, body: { received: true, outcome: "ignored_event_type", event_type: type || undefined } };
  }
  const data = event?.data ?? {};
  const email = singleRecipient(data);
  const bounceKind: string = typeof data?.bounce?.type === "string" ? data.bounce.type : "";
  const bounceSubType: string = typeof data?.bounce?.subType === "string" ? data.bounce.subType : "";
  const isHard = type === "email.bounced" && bounceKind.toLowerCase() === "permanent";
  const isComplaint = type === "email.complained";
  const isDelivered = type === "email.delivered";
  // Point 8: Transient + «Message expired» → the address is held (see header).
  const isExpired = type === "email.bounced" && !isHard && isMessageExpiredBounce(data?.bounce);

  let outcome: ResendWebhookOutcome;
  if (!email) outcome = "ambiguous_recipient";
  else if (isDelivered) outcome = "delivery_recorded";
  else if (isComplaint) outcome = "complaint_recorded";
  else if (isHard) outcome = "hard_bounce_recorded";
  else outcome = "soft_bounce_logged";

  const db = getDb();
  const ledger = db.prepare(
    `INSERT OR IGNORE INTO resend_webhook_events (svix_id, event_type, email, outcome, has_message_id) VALUES (?, ?, ?, ?, ?)`,
  );
  // Read-only and best effort, so it runs before (outside) the transaction
  // and can never be the reason an event fails.
  let attribution: BounceSendAttribution | null = null;
  if (email && (outcome === "hard_bounce_recorded" || outcome === "complaint_recorded")) {
    try {
      const acceptedAt = [data?.created_at, event?.created_at].map((v) => parseDbTime(v)).find((t) => Number.isFinite(t));
      attribution = resolveBounceSendAttribution(email, new Date(acceptedAt ?? Date.now()));
    } catch (err: any) {
      console.warn(`[resend-webhook] send attribution failed (bounce recorded without it): ${err?.message ?? err}`);
    }
  }
  // dev-request 2026-11-26-innsyn-i-levering (point 4): the exact link first — the
  // Message-ID we sent, echoed by Resend as data.message_id. When it names one of our
  // outbound CRM messages, that is the message for the delivery AND the verdict; the
  // recipient + time (+ subject) heuristics below are only the fallback for events
  // without it. Read-only, best effort.
  let exactCrmMessageId: string | null = null;
  if (email) {
    try {
      exactCrmMessageId = resolveCrmMessageByMessageId(data?.message_id, email);
    } catch (err: any) {
      console.warn(`[resend-webhook] message-id lookup failed (falling back to recipient + time): ${err?.message ?? err}`);
    }
  }
  // Same best-effort, read-only rule for a delivery's CRM message.
  let deliveryCrmMessageId: string | null = exactCrmMessageId;
  if (email && outcome === "delivery_recorded" && !deliveryCrmMessageId) {
    try {
      const acceptedAt = [data?.created_at, event?.created_at].map((v) => parseDbTime(v)).find((t) => Number.isFinite(t));
      deliveryCrmMessageId = resolveDeliveryCrmMessage(email, new Date(acceptedAt ?? Date.now()));
    } catch (err: any) {
      console.warn(`[resend-webhook] delivery attribution failed (delivery recorded without it): ${err?.message ?? err}`);
    }
  }
  // S3 (CS på serveren): which CRM message a bounce / complaint / soft bounce
  // belongs to — same recipient + time rule as a delivery. Read-only, best effort.
  let verdictCrmMessageId: string | null = exactCrmMessageId;
  if (email && outcome !== "ambiguous_recipient" && !verdictCrmMessageId) {
    try {
      const acceptedAt = [data?.created_at, event?.created_at].map((v) => parseDbTime(v)).find((t) => Number.isFinite(t));
      verdictCrmMessageId = resolveVerdictCrmMessage(email, new Date(acceptedAt ?? Date.now()), data?.subject);
    } catch (err: any) {
      console.warn(`[resend-webhook] message attribution failed (event recorded without it): ${err?.message ?? err}`);
    }
  }
  // Point 10 («Riktig ID»): the id Resend reports is the one the recipient sees
  // (SES rewrites ours). Learn it only when it named none of our messages AND the
  // STRICT resolver linked the event (subject given and matched, ambiguity guard) —
  // never via the looser delivery resolver. Written after the event, best effort.
  const providerIdToLearn =
    email && !exactCrmMessageId && verdictCrmMessageId && normSubject(data?.subject) !== ""
      ? normalizeProviderMessageId(data?.message_id)
      : null;
  let duplicate = false;
  db.transaction(() => {
    if (ledger.run(svixId, type, email, outcome, hasMessageId(data)).changes === 0) {
      duplicate = true;
      return;
    }
    const resendEmailId = typeof data?.email_id === "string" ? data.email_id.slice(0, 128) : undefined;
    if (verdictCrmMessageId) {
      recordMessageDelivery({
        crmMessageId: verdictCrmMessageId,
        status:
          outcome === "delivery_recorded" ? "delivered"
          : outcome === "complaint_recorded" ? "complained"
          : outcome === "hard_bounce_recorded" ? "bounced"
          : "soft_bounced",
        eventType: type,
        detail: type === "email.bounced" ? `${bounceKind || "?"}${bounceSubType ? "/" + bounceSubType : ""}` : null,
        svixId,
        at: isoOrNow(event?.created_at ?? data?.created_at),
      });
    }
    if (outcome === "soft_bounce_logged" && isExpired) {
      const diag = typeof data?.bounce?.message === "string" ? data.bounce.message : "";
      recordExpiredHold({
        email: email!,
        at: isoOrNow(event?.created_at ?? data?.created_at),
        svixId,
        detail: `${bounceKind}${bounceSubType ? "/" + bounceSubType : ""}${diag ? " — " + diag : ""}`,
      });
      return;
    }
    if (outcome === "delivery_recorded") {
      // Address only — no subject/from/body/headers.
      db.prepare(
        `INSERT OR IGNORE INTO email_delivery_events (svix_id, resend_email_id, email, delivered_at, crm_message_id)
         VALUES (?, ?, ?, ?, ?)`,
      ).run(svixId, resendEmailId ?? null, email!, isoOrNow(event?.created_at ?? data?.created_at), deliveryCrmMessageId);
      return;
    }
    if (outcome !== "hard_bounce_recorded" && outcome !== "complaint_recorded") return;
    const diag = typeof data?.bounce?.message === "string" ? data.bounce.message : "";
    const reason = isComplaint
      ? `${RESEND_WEBHOOK_SOURCE}: spam complaint`
      : `${RESEND_WEBHOOK_SOURCE}: ${bounceKind}${bounceSubType ? "/" + bounceSubType : ""}${diag ? " — " + diag : ""}`;
    bounceService.record({
      email: email!,
      bouncedAt: isoOrNow(event?.created_at ?? data?.created_at),
      resendEmailId,
      bounceType: isComplaint ? "complaint" : "hard",
      reason: reason.slice(0, REASON_MAX_CHARS),
      agentIdAtSend: attribution?.agentIdAtSend ?? undefined,
      batchId: attribution?.batchId ?? undefined,
      laneAtSend: attribution?.lane,
    });
    // Deliberately NO blocklist add() here (owner decision «1B»): the
    // email_bounces row above is what the outreach senders read; the general
    // agent_blocklist also gates ordering / order notifications /
    // registration, which a bounce must not touch. Undo a misclassified
    // bounce by removing its email_bounces row (or the manual
    // createdBy=daniel + force=true override on compose).
  })();

  if (duplicate) {
    return { httpStatus: 200, body: { received: true, outcome: "duplicate", event_type: type, duplicate: true } };
  }
  // Point 10: separate from the transaction above on purpose — a failure here
  // must never cost the event its verdict / bounce / delivery row.
  if (providerIdToLearn && verdictCrmMessageId) {
    try {
      learnProviderMessageId(verdictCrmMessageId, providerIdToLearn, db);
    } catch (err: any) {
      console.warn(`[resend-webhook] provider message-id not stored (event recorded): ${err?.message ?? err}`);
    }
  }
  // Address + classification only — never subject/from/body.
  console.log(
    `[resend-webhook] ${type} ${outcome}` +
      (email ? ` ${email}` : "") +
      (type === "email.bounced" ? ` bounce_type=${bounceKind || "missing"}` : "") +
      (outcome === "soft_bounce_logged" && isExpired ? " expired_hold" : "") +
      (isDelivered ? ` crm_message=${deliveryCrmMessageId ?? "-"}` : "") +
      (attribution ? ` lane=${attribution.lane} agent=${attribution.agentIdAtSend ?? "-"} batch=${attribution.batchId ?? "-"}` : ""),
  );
  return { httpStatus: 200, body: { received: true, outcome, event_type: type } };
}

// ─── 3. Send attribution ────────────────────────────────────────────────
// Which of our sends bounced. Resend's data.email_id cannot be looked up
// directly: every send path goes through Resend's SMTP relay
// (email-service.ts → nodemailer), and what we store is the SMTP Message-ID
// nodemailer generated, not Resend's id (measured 2026-10-04: email_bounces
// id 8 has resend_email_id 01a100c7-…, the CRM row of the send it belongs to
// has id <fc2b3f2d-…@rettfrabonden.com>). So the send is resolved by
// RECIPIENT + TIME: the latest outreach send to that address no later than
// when Resend accepted the mail (data.created_at, else the event time; plus
// BOUNCE_ATTRIBUTION_CLOCK_SLACK_MS, since our timestamps are taken just
// before the hand-off) and no earlier than BOUNCE_ATTRIBUTION_LOOKBACK_DAYS
// before it. Sources:
//   • rfb_marketing_send_ledger — the RFB daily job: agent_id, its run_id as
//     the batch, lane 'rfb'
//   • experience_outreach_sent_log (experiences db; only when
//     ENABLE_EXPERIENCES=1, as everywhere else) — the Opplevagent gårdssalg
//     lane: provider_id, the daily-run envelope whose [started_at,
//     finished_at] covers the send as the batch (none for a pilot-send),
//     lane 'opplevagent'
//   • outreach_sent_log — any other outreach filed through the CRM
//     (routine/manual compose, …): agent_id, no batch, lane from vertical_id
//     ('experiences' → 'opplevagent')
// When two sources hold the same send (within SAME_SEND_WINDOW_MS of the
// latest), the lane's own ledger wins over outreach_sent_log: the sent-log
// row of an RFB daily send has no run id, and that of an Opplevagent send
// carries an RFB agent id matched by e-mail, not the provider.
export const BOUNCE_ATTRIBUTION_LOOKBACK_DAYS = 30;
export const BOUNCE_ATTRIBUTION_CLOCK_SLACK_MS = 10 * 60_000;
const SAME_SEND_WINDOW_MS = 5 * 60_000;
// = GARDSSALG_OUTREACH_DAILY_AGENT (routes/opplevelser.ts) — not imported:
// that is the 20k-line route module, far too heavy for the webhook.
const OPPLEVAGENT_DAILY_AGENT = "opplevagent-outreach-platform";

export interface BounceSendAttribution {
  agentIdAtSend: string | null;
  batchId: string | null;
  /** 'rfb' | 'opplevagent' | another vertical id. */
  lane: string;
}

/** SQLite "YYYY-MM-DD HH:MM:SS" (UTC, datetime('now')) or ISO-8601 → epoch ms; NaN when unusable. */
function parseDbTime(v: unknown): number {
  if (typeof v !== "string" || v === "") return NaN;
  return /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(v) ? Date.parse(v.replace(" ", "T") + "Z") : Date.parse(v);
}

function laneForVertical(vertical: string | null): string {
  if (!vertical || vertical === "rfb") return "rfb";
  return vertical === "experiences" ? "opplevagent" : vertical;
}

/**
 * The send behind a bounce for `email` (normalized), or null when none of
 * the sources holds one in the window. Read-only; throws only on a DB error
 * (the caller records the bounce without attribution).
 */
export function resolveBounceSendAttribution(email: string, acceptedAt: Date): BounceSendAttribution | null {
  const hi = acceptedAt.getTime() + BOUNCE_ATTRIBUTION_CLOCK_SLACK_MS;
  const lo = acceptedAt.getTime() - BOUNCE_ATTRIBUTION_LOOKBACK_DAYS * 86400_000;
  // rank 0 = the lane's own ledger, 1 = outreach_sent_log.
  const candidates: Array<{ at: number; rank: number; attribution: BounceSendAttribution }> = [];
  const consider = (at: number, rank: number, attribution: BounceSendAttribution) => {
    if (Number.isFinite(at) && at >= lo && at <= hi) candidates.push({ at, rank, attribution });
  };
  const db = getDb();

  const ledgerRows = db
    .prepare(
      `SELECT agent_id, run_id, reserved_at FROM rfb_marketing_send_ledger
        WHERE LOWER(recipient_email) = ? AND status IN ('reserved', 'sent', 'unknown')
        ORDER BY id DESC LIMIT 20`,
    )
    .all(email) as Array<{ agent_id: string; run_id: string; reserved_at: string }>;
  for (const r of ledgerRows) {
    consider(parseDbTime(r.reserved_at), 0, { agentIdAtSend: r.agent_id, batchId: r.run_id, lane: "rfb" });
  }

  if (process.env.ENABLE_EXPERIENCES === "1") {
    const sentRows = getVerticalDb("experiences")
      .prepare(
        `SELECT provider_id, sent_at FROM experience_outreach_sent_log
          WHERE LOWER(recipient_email) = ? AND is_test = 0
          ORDER BY id DESC LIMIT 20`,
      )
      .all(email) as Array<{ provider_id: string; sent_at: string }>;
    const coveringRun = db.prepare(
      `SELECT run_id FROM runs
        WHERE agent = ?
          AND replace(substr(started_at, 1, 19), 'T', ' ') <= @at
          AND (finished_at IS NULL OR replace(substr(finished_at, 1, 19), 'T', ' ') >= @at)
        ORDER BY started_at DESC LIMIT 1`,
    );
    for (const r of sentRows) {
      const at = parseDbTime(r.sent_at);
      if (!Number.isFinite(at)) continue;
      const run = coveringRun.get(OPPLEVAGENT_DAILY_AGENT, { at: new Date(at).toISOString().slice(0, 19).replace("T", " ") }) as
        | { run_id: string }
        | undefined;
      consider(at, 0, { agentIdAtSend: r.provider_id, batchId: run?.run_id ?? null, lane: "opplevagent" });
    }
  }

  const sentLogRows = db
    .prepare(
      `SELECT agent_id, sent_at, vertical_id FROM outreach_sent_log
        WHERE LOWER(TRIM(recipient_email)) = ?
        ORDER BY id DESC LIMIT 20`,
    )
    .all(email) as Array<{ agent_id: string | null; sent_at: string; vertical_id: string | null }>;
  for (const r of sentLogRows) {
    consider(parseDbTime(r.sent_at), 1, { agentIdAtSend: r.agent_id, batchId: null, lane: laneForVertical(r.vertical_id) });
  }

  if (candidates.length === 0) return null;
  const latest = Math.max(...candidates.map((c) => c.at));
  const best = candidates
    .filter((c) => c.at >= latest - SAME_SEND_WINDOW_MS)
    .sort((a, b) => a.rank - b.rank || b.at - a.at)[0];
  return best.attribution;
}

// ─── 4. Delivery → CRM message ──────────────────────────────────────────
// Resend's data.email_id is not what we stored at send time (SMTP relay —
// see section 3), so a delivery is tied to OUR send by RECIPIENT + TIME: the
// latest OUTBOUND crm_messages row (direction 'out', sent_at set — only
// confirmed sends carry a sent_at) whose to_emails JSON array holds the
// address, sent no later than when Resend accepted the mail (data.created_at,
// else the event time) plus BOUNCE_ATTRIBUTION_CLOCK_SLACK_MS, and no earlier
// than DELIVERY_ATTRIBUTION_LOOKBACK_DAYS before it. Short lookback: Resend
// reports a delivery seconds to minutes after acceptance, so anything older
// is not this mail. NULL when none fits.
// Since dev-request 2026-11-26-innsyn-i-levering (point 4) this and
// resolveVerdictCrmMessage are only the FALLBACK: processResendWebhookEvent first
// links by data.message_id (resolveCrmMessageByMessageId, below).
export const DELIVERY_ATTRIBUTION_LOOKBACK_DAYS = 7;
const DELIVERY_CANDIDATE_LIMIT = 500;

/** to_emails is a JSON array of addresses; malformed/legacy values → []. */
function parseRecipientList(v: unknown): string[] {
  if (typeof v !== "string" || v === "") return [];
  try {
    const arr = JSON.parse(v);
    if (!Array.isArray(arr)) return [];
    return arr
      .filter((a): a is string => typeof a === "string")
      .map((a) => {
        const m = /<([^<>]+)>\s*$/.exec(a); // display-name form, as in singleRecipient
        return normalizeEmail(m ? m[1] : a);
      });
  } catch {
    return [];
  }
}

/**
 * The crm_messages.id of the outbound send behind a delivery to `email`
 * (normalized), or null. Read-only; throws only on a DB error (the caller
 * records the delivery with crm_message_id NULL).
 */
export function resolveDeliveryCrmMessage(email: string, acceptedAt: Date): string | null {
  const hi = acceptedAt.getTime() + BOUNCE_ATTRIBUTION_CLOCK_SLACK_MS;
  const lo = acceptedAt.getTime() - DELIVERY_ATTRIBUTION_LOOKBACK_DAYS * 86400_000;
  const toSql = (ms: number) => new Date(ms).toISOString().slice(0, 19).replace("T", " ");
  // LIKE is only a pre-filter (with %, _ and \ escaped); the exact match is
  // the parsed JSON below. datetime() normalizes ISO and SQLite-format sent_at.
  const like = "%" + email.toLowerCase().replace(/[\\%_]/g, (c) => "\\" + c) + "%";
  const rows = getDb()
    .prepare(
      `SELECT id, to_emails, sent_at FROM crm_messages
        WHERE direction = 'out' AND sent_at IS NOT NULL
          AND datetime(sent_at) >= datetime(?) AND datetime(sent_at) <= datetime(?)
          AND LOWER(to_emails) LIKE ? ESCAPE '\\'
        ORDER BY datetime(sent_at) DESC, rowid DESC
        LIMIT ${DELIVERY_CANDIDATE_LIMIT}`,
    )
    .all(toSql(lo), toSql(hi), like) as Array<{ id: string; to_emails: string | null; sent_at: string }>;
  for (const r of rows) {
    const at = parseDbTime(r.sent_at);
    if (!Number.isFinite(at) || at < lo || at > hi) continue;
    if (parseRecipientList(r.to_emails).includes(email)) return r.id;
  }
  return null;
}

/**
 * S3 (CS på serveren): the CRM message a delivery VERDICT (delivered / bounced /
 * complained) belongs to. Stricter than resolveDeliveryCrmMessage, because a
 * verdict changes what the CRM shows (a bounced reply puts its thread back
 * in «trenger svar»): the subject must match when Resend gives one, and two
 * candidate sends within VERDICT_AMBIGUITY_MS of each other make it
 * ambiguous → null (no verdict recorded rather than a wrong one).
 */
export const VERDICT_AMBIGUITY_MS = 10 * 60_000;
// RFC 2047 encoded-words (=?UTF-8?Q?G=C3=A5rdssalg?=), as nodemailer writes a
// non-ASCII Subject on the wire. If a webhook ever reports the header undecoded, the
// subject comparison must still see the same text as the stored subject (point 4).
const ENCODED_WORD = /=\?([^?\s]+)\?([bBqQ])\?([^?\s]*)\?=/g;
function decodeEncodedWords(s: string): string {
  if (!s.includes("=?")) return s;
  // Whitespace between two adjacent encoded-words is not part of the text.
  const joined = s.replace(/(\?=)\s+(?==\?)/g, "$1");
  return joined.replace(ENCODED_WORD, (whole, charset: string, enc: string, text: string) => {
    const cs = charset.toLowerCase().split("*")[0];
    if (cs !== "utf-8" && cs !== "utf8" && cs !== "iso-8859-1" && cs !== "latin1" && cs !== "us-ascii") return whole;
    try {
      const buf =
        enc.toLowerCase() === "b"
          ? Buffer.from(text, "base64")
          : Buffer.from(text.replace(/_/g, " ").replace(/=([0-9A-Fa-f]{2})/g, (_m, h: string) => String.fromCharCode(parseInt(h, 16))), "latin1");
      return buf.toString(cs === "utf-8" || cs === "utf8" ? "utf8" : "latin1");
    } catch {
      return whole;
    }
  });
}
function normSubject(s: unknown): string {
  return typeof s === "string" ? decodeEncodedWords(s).normalize("NFC").replace(/\s+/g, " ").trim().toLowerCase() : "";
}
export function resolveVerdictCrmMessage(email: string, acceptedAt: Date, subject: unknown): string | null {
  const hi = acceptedAt.getTime() + BOUNCE_ATTRIBUTION_CLOCK_SLACK_MS;
  const lo = acceptedAt.getTime() - DELIVERY_ATTRIBUTION_LOOKBACK_DAYS * 86400_000;
  const toSql = (ms: number) => new Date(ms).toISOString().slice(0, 19).replace("T", " ");
  const like = "%" + email.toLowerCase().replace(/[\\%_]/g, (c) => "\\" + c) + "%";
  const rows = getDb()
    .prepare(
      `SELECT id, to_emails, sent_at, subject FROM crm_messages
        WHERE direction = 'out' AND sent_at IS NOT NULL
          AND datetime(sent_at) >= datetime(?) AND datetime(sent_at) <= datetime(?)
          AND LOWER(to_emails) LIKE ? ESCAPE '\\'
        ORDER BY datetime(sent_at) DESC, rowid DESC
        LIMIT ${DELIVERY_CANDIDATE_LIMIT}`,
    )
    .all(toSql(lo), toSql(hi), like) as Array<{ id: string; to_emails: string | null; sent_at: string; subject: string | null }>;
  const want = normSubject(subject);
  const cands = rows.filter((r) => {
    const at = parseDbTime(r.sent_at);
    if (!Number.isFinite(at) || at < lo || at > hi) return false;
    if (!parseRecipientList(r.to_emails).includes(email)) return false;
    return !want || normSubject(r.subject) === want;
  });
  if (cands.length === 0) return null;
  if (cands.length > 1 && Math.abs(parseDbTime(cands[0].sent_at) - parseDbTime(cands[1].sent_at)) < VERDICT_AMBIGUITY_MS) return null;
  return cands[0].id;
}

/**
 * dev-request 2026-11-26-innsyn-i-levering-…-kontrollkopier, point 4: the exact link.
 * Resend's event carries data.message_id — the Message-ID header of the mail as we
 * handed it to the SMTP relay (nodemailer generates it; sendEmail/sendRaw return it).
 * Both outreach jobs already keep that id:
 *   • the Opplevagent gårdssalg send files it AS crm_messages.id (ingestThread);
 *   • a compose / reply send (the RFB daily job, POST /admin/crm/compose,
 *     /threads/:id/send) keeps it in crm_outbox.result_id, next to crm_message_id.
 * Since point 10 of dev-request 2026-11-29-resend-hendelsespuls-og-dmarc-kilde-per-rad
 * it also matches crm_messages.provider_message_id — the SES id the recipient sees,
 * which is what Resend actually reports (learnt by processResendWebhookEvent).
 * Returns the outbound crm_messages.id whose recipients include `email`, or null
 * (no id in the event, or none of ours — e.g. a seed copy, whose Message-ID is
 * stored nowhere). Read-only; throws only on a DB error.
 */
export function resolveCrmMessageByMessageId(messageIdRaw: unknown, email: string): string | null {
  if (typeof messageIdRaw !== "string") return null;
  // Normalised as cs-inbound.ts matches Message-IDs: lower-case, without <>.
  const norm = messageIdRaw.trim().replace(/[<>]/g, "").toLowerCase();
  if (!norm || norm.length > 998 || !norm.includes("@")) return null;
  const db = getDb();
  // crm_messages.id is the primary key: look the usual stored spellings up exactly
  // (as sent, and lower-cased), with and without <>.
  const raw = messageIdRaw.trim().replace(/[<>]/g, "");
  const idForms = Array.from(new Set([`<${raw}>`, raw, `<${norm}>`, norm]));
  const byId = db.prepare(`SELECT id, to_emails FROM crm_messages WHERE id = ? AND direction = 'out'`);
  // Same expression as idx_crm_outbox_result_id_norm (init.ts, cs-inbound), so the lookup is indexed.
  const byOutbox = db.prepare(
    `SELECT m.id, m.to_emails FROM crm_outbox o JOIN crm_messages m ON m.id = o.crm_message_id
      WHERE LOWER(REPLACE(REPLACE(o.result_id,'<',''),'>','')) = ? AND m.direction = 'out'
      ORDER BY o.processed_at DESC LIMIT 1`,
  );
  const ok = (r: { id: string; to_emails: string | null } | null | undefined): string | null =>
    r && parseRecipientList(r.to_emails).includes(email) ? r.id : null;
  for (const f of idForms) {
    const hit = ok(byId.get(f) as { id: string; to_emails: string | null } | undefined);
    if (hit) return hit;
  }
  const viaOutbox = ok(byOutbox.get(norm) as { id: string; to_emails: string | null } | undefined);
  if (viaOutbox) return viaOutbox;
  // Point 10 («Riktig ID»): the id the recipient saw (SES rewrites ours), once the
  // webhook has learnt it onto crm_messages.provider_message_id. Same recipient check.
  return ok(crmMessageByProviderMessageId(norm, db));
}

export interface EmailDeliveryEvent {
  id: number;
  svix_id: string;
  resend_email_id: string | null;
  email: string;
  delivered_at: string;
  crm_message_id: string | null;
  created_at: string;
}

/**
 * Latest recorded delivery for a CRM message (preferred when both are given)
 * or for a recipient address; null when none. Read-only, no HTTP route — for
 * the verifier and other in-process callers.
 */
export function latestDeliveryFor(q: { crmMessageId?: string; email?: string }): EmailDeliveryEvent | null {
  const db = getDb();
  if (q.crmMessageId) {
    return (
      (db
        .prepare(`SELECT * FROM email_delivery_events WHERE crm_message_id = ? ORDER BY delivered_at DESC, id DESC LIMIT 1`)
        .get(q.crmMessageId) as EmailDeliveryEvent | undefined) ?? null
    );
  }
  if (q.email) {
    const addr = normalizeEmail(q.email);
    if (!addr) return null;
    return (
      (db
        .prepare(`SELECT * FROM email_delivery_events WHERE email = ? ORDER BY delivered_at DESC, id DESC LIMIT 1`)
        .get(addr) as EmailDeliveryEvent | undefined) ?? null
    );
  }
  return null;
}
