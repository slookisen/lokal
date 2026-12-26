import express, { Router, Request, Response } from "express";
import { createGardssalgOwnerMessagesRouter, ownerMessageBoxHtml } from "./owner-page-messages";
import { OWNER_MESSAGE_BOX_ANCHOR } from "../owner-ui/message-box";
import {
  getClaimProviderById,
  getClaimProviderBySlug,
  deriveOrgLinkedEmailCandidatesWithHarvest,
  issueClaimMagicLink,
  resendClaimLinkForToken,
  verifyClaimToken,
  peekClaimToken,
  confirmClaimToken,
  type VerifyClaimResult,
  type ClaimFirstCompletion,
  verifyGardssalgOwnerSessionToken,
  gardssalgOwnerSessionCookieMaxAge,
  revokeClaimToken,
  updateClaimedProviderProfile,
  releaseClaimedProviderFieldLock,
  pauseOwnedProvider,
  resumeOwnedProvider,
  getOwnedVisibilityStateById,
  type OwnedVisibilityState,
  type OwnerVisibilityOutcome,
  getClaimOwnerLocks,
  CLAIM_RELEASABLE_FIELDS,
  maskEmail,
  CLAIM_MANUAL_FALLBACK_EMAIL,
  CLAIM_EDITABLE_FIELDS,
  GARDSSALG_OWNER_SESSION_COOKIE,
  isGardssalgProviderClaimed,
  type ClaimProviderRow,
} from "../services/gardssalg-claim";
import { getGardssalgOwnerStats } from "../services/gardssalg-owner-stats-service";
import { emailService, renderGardssalgClaimMagicLink, buildGardssalgClaimWelcomeEmail } from "../services/email-service";
import { archiveGardssalgClaimMail, isGardssalgClaimWelcomeEmailEnabled, GARDSSALG_CLAIM_CRM_LINK_PLACEHOLDER } from "../services/gardssalg-claim-crm-archive";
import { generalLimiter } from "../middleware/security";
import { ownerBookingEnableBlock, type OwnerBookingBlock } from "../services/gardssalg-booking-gate";
import { createGardssalgOwnerFeaturesRouter, gardssalgOversiktHtml, gardssalgOwnerDashboardActiveFor, gardssalgOwnerDashboardOnForSession, gardssalgOwnerFeaturesTabOpen } from "./gardssalg-owner-features";
import { gardssalgDashboardPath, wrapGardssalgDashboard } from "../owner-ui/gardssalg-dashboard";
import { CLAIM_LINK_TEXTS, CLAIM_CONFIRM_TEXTS, MANUAL_CLAIM_TEXTS, MANUAL_CLAIM_FORM_TEXTS_NOT_APPROVED } from "./gardssalg-claim-texts";
import { isManualClaimQueueEnabled, isManualClaimReceiptEnabled, sendManualClaimMail, submitManualClaim } from "../services/gardssalg-manual-claims";
import {
  gardssalgOwnerAddressEditOpenFor, saveGardssalgOwnerAddress, ownerAddressMessage, OWNER_ADDRESS_STREET_MAX, OWNER_ADDRESS_POSTSTED_MAX,
  type OwnerAddressError, type OwnerAddressOutcome,
} from "../services/gardssalg-owner-address";
import { poststedForPostnummer } from "../services/norway-postnummer";
import { isCrossSiteWrite, writeGuardRefusedBody, WRITE_GUARD_REFUSED_TITLE, WRITE_GUARD_CONTACT_OPPLEVAGENT } from "../middleware/same-origin-write";
import { SlidingWindowCap } from "../services/a2a-traffic-classifier";
import { getDb as getVerticalDb } from "../database/db-factory";
import { getDb as getMainDb } from "../database/init";
import { isClaimBannerClick, recordClaimBannerClick } from "../services/claim-banner-clicks";
import crypto from "crypto";
import { isGardssalgSelfRegisterEnabled, confirmGardssalgVisitAddress } from "../services/gardssalg-self-register";
import { visitAddressConfirmCardHtml } from "./gardssalg-self-register";

// ─────────────────────────────────────────────────────────────────
// GÅRDSSALG PRODUCER OWNER-CLAIM — dev-request 2026-07-21-opplevagent-
// claim-flyt-drikkeprodusenter
// ─────────────────────────────────────────────────────────────────
// REUSES the RFB rettfrabonden.com owner-portal PATTERN (src/routes/
// owner-portal.ts): magic link -> HttpOnly session cookie -> session-gated
// profile edit. Does NOT modify owner-portal.ts or any RFB behavior — this
// is a self-contained, vertical-scoped MIRROR of that pattern for the
// gårdssalg (drikkeprodusent) providers in experiences.db, following the
// SAME shape (own claim table, own session cookie, own routes) rather than
// sharing RFB's magic_links table/agents identity (which would require a
// cross-database FK and blur the two verticals' isolation — see db-factory
// .ts's "CRITICAL ISOLATION INVARIANT" doc comment).
//
// Differences from RFB's owner-portal.ts, all deliberate (see
// services/gardssalg-claim.ts's module doc for the full rationale):
//   - The claim entry page never asks the visitor to type an email. Every
//     org-linked candidate address is derived entirely server-side —
//     Daniel's "never open claiming by name alone" requirement — and only
//     MASKED forms are ever rendered, so the visitor knows where the link
//     went without the page ever carrying a full address.
//     (Was "the ONE org-linked email (Brreg contact, or
//     post@<ownership-verified-domain>)". Both halves of that are now
//     wrong: dev-request 2026-08-06-claim-produsent-velger-mottakeradresse
//     made it a LIST the producer can choose from, and dev-request
//     2026-08-06-aldri-gjett-epostadresse retired the post@<domain> guess
//     outright (slice 1) and replaced it with tiers of addresses actually
//     FOUND on the producer's own verified site / their umbrella's member
//     list (slices 2 & 4, live-wired into this route in slice 5). See
//     services/gardssalg-claim.ts's module doc for the tier list.)
//   - If no org-linked email can be derived, there is NO self-service path
//     at all: the page shows the manual-fallback contact
//     (kontakt@opplevagent.no) instead of a request form.
//   - A successful claim stamps experience_providers.content_source='claim'
//     immediately on verify (not on first edit) — see verifyClaimToken()'s
//     doc comment — which is the acceptance-critical write every
//     enrichment/retro-scan write-path already respects.
//   - Session cookie is its own name (oa_owner_session) and its own
//     table/verify function — entirely independent of rfb_owner_session.
//   - Logout performs a REAL revoke (gardssalg_claims.revoked_at), not just
//     a cookie clear (RFB's logout only clears the cookie — the token
//     itself stays a valid Bearer credential until its 7-day expiry). An
//     intentional, additive GDPR-minimum improvement scoped to this flow.

const router = Router();

const OPPLEVAGENT_BASE_URL = (process.env.OPPLEVAGENT_BASE_URL || "https://opplevagent.no").replace(/\/$/, "");

// ── Host isolation + rate limit (dev-request 2026-10-17-integrasjonstest-
// oppfolging, I-U; FUNN gardssalg-claim-request-uten-limiter) ─────────────
// index.ts mounts this router at "/" ahead of the opplevagent.no gate and
// every limiter. It used to answer on every host — rettfrabonden.com served
// the claim pages (live 2026-10-17: «Fant ikke produsent — Opplevagent» on
// RFB) — and no IP limiter covered it: the entry page and the link request
// below harvest the producer's own website, the request also sends an e-mail,
// and the /api/opplevelser/gardssalg-claim/* routes answer before index.ts's
// app.use("/api", generalLimiter). Two parts:
//   - gardssalgClaimHostGate, mounted by index.ts on
//     GARDSSALG_CLAIM_PATH_PREFIXES above the finn-tannlege.com gate. The
//     claim paths are served on opplevagent.no only. Any other host
//     (rettfrabonden.com, finn-tannlege.com, www.opplevagent.no, a fly.dev
//     name) gets a 301 to the same path and query on https://opplevagent.no
//     for GET/HEAD, so an old link still lands, and a 404 for any other
//     method. The router is never reached there, so nothing is looked up,
//     harvested or sent. The links already name that host: the e-mailed
//     verify link is built on OPPLEVAGENT_BASE_URL, which is
//     https://opplevagent.no in prod, and the produsent pages link here
//     relatively from opplevagent.no. The target is fixed, as in the
//     opplevagent.no gate's own www redirect, so a request's Host never
//     chooses where it is sent.
//   - generalLimiter, the shared instance, is the first handler of every
//     route below — before the body parsers, as on the gårdssalg booking
//     form post in experiences-seo.ts (I-T). One quota per client with /api,
//     /sok and /reise. On the route rather than router-wide, so only a
//     request a claim route serves is counted here, once; an unmatched
//     /api/opplevelser/gardssalg-claim/* path falls through to the "/api"
//     mount and is counted there instead. ac2LimitersFor (client-ip.ts)
//     counts these paths as general. The per-provider limit in the claim
//     service is unchanged; this is the per-client limit in front of it.
export const GARDSSALG_CLAIM_HOST = "opplevagent.no";
export const GARDSSALG_CLAIM_PATH_PREFIXES = ["/kategori/gardssalg/eier", "/api/opplevelser/gardssalg-claim"];

export const gardssalgClaimHostGate: express.RequestHandler = (req, res, next) => {
  if (req.hostname === GARDSSALG_CLAIM_HOST) return next();
  if (req.method === "GET" || req.method === "HEAD") {
    return res.redirect(301, `https://${GARDSSALG_CLAIM_HOST}${req.originalUrl}`);
  }
  res.status(404).json({ success: false, error: "not_found" });
};

// ── Owner-portal save receipt (dev-request 2026-08-03-eierportal-lagre-
// knapp-henger) ─────────────────────────────────────────────────────────
// Diagnosis: the portal's save button previously depended on a fetch's
// .then/.catch BOTH settling to ever leave "Lagrer ..." — one branch showed
// the receipt via a full-page redirect (`?status=saved`), the other reset
// the button on a rejection. Live reproduction wasn't possible from this
// session (the portal requires a real magic-link session and this session
// has no mailbox to receive one — the same structural blocker documented in
// the sibling dev-request 2026-08-03-claim-reinnlogging-kan-ikke-testes),
// but the reported symptom (server-side write succeeded, button frozen on
// "Lagrer ...", no receipt, no error) is only explained by the fetch
// promise never settling at all — network layer completes the request
// server-side (hence the write happens) but the browser's callback never
// runs (e.g. a dropped connection after the response was sent, or a
// backgrounded/suspended tab on mobile deferring the callback
// indefinitely). Neither existing branch can fire in that case, since both
// require the promise to settle. Fixed two ways, independent of the exact
// trigger: (1) the receipt no longer depends on a second round-trip (a
// full-page redirect) succeeding — it renders directly from the POST's own
// response; (2) a client-side watchdog timeout guarantees the button is
// never permanently stuck, regardless of whether the fetch promise ever
// settles.
//
// `describeSaveOutcome` is pure (no DOM/fetch) so it's unit-testable
// directly in Node, and is shipped to the browser via
// `describeSaveOutcome.toString()` in the inline <script> below — the
// tested code IS the code that runs in the browser, no hand-copied,
// driftable duplicate. Must stay dependency-free for that to work.
export function describeSaveOutcome(ok: boolean, body: any): { success: boolean; message: string } {
  if (ok && body && body.success === true) {
    // G1 pkt 2: nothing differed from what was stored -> say so honestly.
    if (Array.isArray(body.updated_fields) && body.updated_fields.length === 0 &&
        !(Array.isArray(body.skipped_fields) && body.skipped_fields.length > 0)) {
      return { success: true, message: "Ingen endringer å lagre." };
    }
    return { success: true, message: "Endringene er lagret." };
  }
  // 409 booking_blocked (dev-request 2026-10-22-opplevagent-mine-valg-
  // gardssalg, G1 item 3): show the server's Norwegian reason, HTML-escaped
  // here because the receipt is inserted with innerHTML.
  if (body && body.error === "booking_blocked" && typeof body.message === "string" && body.message) {
    var safe = body.message.replace(/[&<>"']/g, function (c: string) {
      return c === "&" ? "&amp;" : c === "<" ? "&lt;" : c === ">" ? "&gt;" : c === '"' ? "&quot;" : "&#039;";
    });
    return { success: false, message: safe };
  }
  return { success: false, message: "Klarte ikke å lagre. Prøv igjen." };
}

// Safety-net timeout for the watchdog described above.
const GC_SAVE_WATCHDOG_MS = 15000;

function escapeHtml(text: string): string {
  const map: { [key: string]: string } = {
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#039;",
  };
  return String(text ?? "").replace(/[&<>"']/g, (char) => map[char]);
}

// ── Booking switch state for the portal (G1 item 3) ─────────────────────────
// Why the owner cannot switch booking ON right now, or null. Only relevant
// while booking is off: the admin brake always sets booking_live=0.
function portalBookingBlock(provider: ClaimProviderRow): OwnerBookingBlock | null {
  if (provider.booking_live === 1) return null;
  return ownerBookingEnableBlock(provider);
}

function bookingBlockAlertHtml(block: OwnerBookingBlock): string {
  if (block.reason === "admin_brake") {
    return `<div class="gc-alert gc-alert-error" role="alert" data-booking-state="stopped_by_opplevagent">
      <strong>Booking er stanset av Opplevagent.</strong>
      ${block.note ? `Grunn: ${escapeHtml(block.note)}.` : ""}
      Du kan ikke slå booking på igjen selv. Ta kontakt med ${CLAIM_MANUAL_FALLBACK_EMAIL}.
    </div>`;
  }
  const state = block.reason === "pending_review" ? "pending_review" : "needs_booking_email";
  return `<div class="gc-alert gc-alert-error" role="alert" data-booking-state="${state}">${escapeHtml(block.message)}</div>`;
}

// ── Cookie parsing (no new deps — same fallback approach as owner-portal.ts
// when cookie-parser middleware isn't mounted) ─────────────────────────────
function parseCookieHeader(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const pair of header.split(";")) {
    const idx = pair.indexOf("=");
    if (idx < 0) continue;
    const name = pair.slice(0, idx).trim();
    const value = pair.slice(idx + 1).trim();
    if (!name) continue;
    try { out[name] = decodeURIComponent(value); } catch { out[name] = value; }
  }
  return out;
}

function readSessionCookie(req: Request): string | undefined {
  const fromMiddleware = (req as any).cookies?.[GARDSSALG_OWNER_SESSION_COOKIE] as string | undefined;
  if (fromMiddleware) return fromMiddleware;
  const parsed = parseCookieHeader(req.headers.cookie as string | undefined);
  return parsed[GARDSSALG_OWNER_SESSION_COOKIE];
}

export function sessionFromRequest(req: Request, opts: { renew?: boolean } = {}): { valid: boolean; providerId?: string; token?: string } {
  const cookieToken = readSessionCookie(req);
  if (cookieToken) {
    const s = verifyGardssalgOwnerSessionToken(cookieToken, opts);
    if (s.valid) {
      // O3-3: a renewed cookie session gets its cookie re-set to the new expiry.
      const res = (req as any).res as Response | undefined;
      if (s.renewedExpiresAtMs && res && !res.headersSent && typeof res.cookie === "function") {
        setOwnerSessionCookie(res, cookieToken, s.renewedExpiresAtMs - Date.now());
      }
      return s;
    }
  }
  const authHeader = req.headers.authorization;
  if (authHeader && authHeader.startsWith("Bearer ")) {
    const s = verifyGardssalgOwnerSessionToken(authHeader.substring(7), opts);
    if (s.valid) return s;
  }
  return { valid: false };
}

// ─────────────────────────────────────────────────────────────────
// Page shell — teal/gårdssalg theme, mirrors experiences-seo.ts's produsent
// hero colors (#0f5a50/#0e3c36) and owner-portal.ts's shell structure
// (noindex, PWA service-worker registration skipped — this IS opplevagent.no
// so the existing sw.js exclusion regex in owner-portal.ts's shell doesn't
// even apply here; this page just never registers one).
// ─────────────────────────────────────────────────────────────────
const SHELL_CSS = `
  :root { color-scheme: light; }
  *, *::before, *::after { box-sizing: border-box; }
  body { margin: 0; background: #f4f1ea; color: #1a1a1a; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif; line-height: 1.6; }
  a { color: #0f5a50; }
  .gc-shell { max-width: 720px; margin: 0 auto; padding: 24px 16px 80px; }
  .gc-topbar { display: flex; align-items: center; justify-content: space-between; gap: 12px; margin-bottom: 24px; }
  .gc-logo { font-size: 1.15rem; font-weight: 700; color: #0f5a50; text-decoration: none; }
  .gc-card { background: #fff; border: 1px solid #e5e0d3; border-radius: 10px; padding: 24px 20px; margin-bottom: 20px; box-shadow: 0 1px 3px rgba(0,0,0,0.05); }
  .gc-card h1 { font-size: 1.4rem; color: #0f5a50; margin: 0 0 12px; }
  .gc-card h2 { font-size: 1.1rem; color: #0f5a50; margin: 0 0 12px; padding-bottom: 8px; border-bottom: 1px solid #f0ede2; }
  .gc-card p { margin: 8px 0; }
  .gc-field { margin-bottom: 16px; }
  .gc-field label { display: block; font-size: 0.92rem; font-weight: 600; color: #404040; margin-bottom: 6px; }
  .gc-field input, .gc-field textarea {
    width: 100%; min-height: 44px; padding: 10px 12px; font-size: 1rem; font-family: inherit;
    color: #1a1a1a; background: #fff; border: 1px solid #d4d4d4; border-radius: 8px;
  }
  .gc-field textarea { min-height: 96px; resize: vertical; }
  .gc-field input:focus, .gc-field textarea:focus { outline: 2px solid #0f5a50; outline-offset: 1px; border-color: #0f5a50; }
  .gc-field .gc-hint { font-size: 0.78rem; color: #737373; margin-top: 4px; }
  .gc-btn { display: inline-flex; align-items: center; justify-content: center; min-height: 44px; padding: 10px 20px; font-size: 1rem; font-weight: 600; border: none; border-radius: 8px; cursor: pointer; text-decoration: none; }
  .gc-btn-primary { background: #0f5a50; color: #fff; }
  .gc-btn-primary:hover, .gc-btn-primary:focus { background: #0e3c36; }
  .gc-btn-secondary { background: #fff; color: #0f5a50; border: 1px solid #0f5a50; }
  .gc-btn-ghost { background: transparent; color: #737373; }
  .gc-btn-ghost:hover { color: #dc2626; }
  .gc-alert { padding: 12px 14px; border-radius: 8px; margin-bottom: 16px; font-size: 0.92rem; }
  .gc-alert-error { background: #fef2f2; color: #991b1b; border: 1px solid #fecaca; }
  .gc-alert-ok { background: #f0fdf4; color: #166534; border: 1px solid #bbf7d0; }
  .gc-form-actions { display: flex; gap: 12px; flex-wrap: wrap; margin-top: 8px; }
  .gc-stats { display: grid; grid-template-columns: repeat(auto-fit, minmax(140px, 1fr)); gap: 12px; }
  .gc-stat { background: #f4f1ea; border: 1px solid #ece6d4; border-radius: 8px; padding: 12px; text-align: center; }
  .gc-stat-num { font-size: 1.5rem; font-weight: 700; color: #0f5a50; }
  .gc-stat-label { font-size: 0.78rem; color: #737373; }
  .gc-toggle-row { display: flex; align-items: center; gap: 10px; }
  .gc-lock-note { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; margin-top: 6px; font-size: 0.82rem; color: #525252; }
  .gc-btn-small { padding: 8px 14px; font-size: 0.88rem; }
  @media (max-width: 480px) { .gc-card { padding: 18px 14px; } .gc-card h1 { font-size: 1.25rem; } }
`;

function shell(title: string, body: string): string {
  return `<!DOCTYPE html>
<html lang="nb">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <meta name="robots" content="noindex,nofollow">
  <meta name="color-scheme" content="light">
  <title>${escapeHtml(title)} — Opplevagent</title>
  <style>${SHELL_CSS}</style>
</head>
<body>
  <div class="gc-shell">
    <div class="gc-topbar">
      <a href="/" class="gc-logo">opplevagent.no</a>
    </div>
    ${body}
  </div>
</body>
</html>`;
}

function notFoundPage(): string {
  return shell("Fant ikke produsent", `<div class="gc-card">
    <h1>Fant ikke produsent</h1>
    <p>Vi finner ingen gårdssalg-produsent med denne lenken. Gå tilbake til <a href="/kategori/gardssalg">Gårdssalg og smaking</a>.</p>
  </div>`);
}

function manualFallbackBlock(): string {
  return `<div class="gc-card">
    <h1>Er dette din bedrift?</h1>
    <p>Vi kan ikke bekrefte automatisk at du representerer denne produsenten ennå. Ta kontakt med
      <a href="mailto:${CLAIM_MANUAL_FALLBACK_EMAIL}">${CLAIM_MANUAL_FALLBACK_EMAIL}</a>, så verifiserer vi eierskapet manuelt.</p>
  </div>`;
}

// ── Dead claim link: message + «Send ny lenke» (A2A dev-request 2026-11-12-
// opplevagent-o3-eierkrav-og-innlogging, O3-1; funn R12) ──────────────────
// An expired, revoked, unknown or missing token on magic-link-verify used to
// redirect to /kategori/gardssalg?error=invalid_token, which shows nothing.
// It now answers 200 with the approved OA-4 texts and a form that posts the
// same token back to /kategori/gardssalg/eier/send-ny-lenke. That POST sends
// a new link only to the address already on that claim row (see
// resendClaimLinkForToken) and answers with the same page whether or not
// anything was sent. Both pages are no-store and no-referrer (the token is in
// the URL and in the form); nothing here logs a token or a link.
const CLAIM_TOKEN_SHAPE = /^[0-9a-f]{64}$/;

function claimHelpHtml(): string {
  const [before, after] = CLAIM_LINK_TEXTS["claim.help"].split("{kontaktadresse}");
  return `<p>${escapeHtml(before)}<a href="mailto:${CLAIM_MANUAL_FALLBACK_EMAIL}">${CLAIM_MANUAL_FALLBACK_EMAIL}</a>${escapeHtml(after)}</p>`;
}

function claimInvalidPage(token: string): string {
  const T = CLAIM_LINK_TEXTS;
  // Only a token-shaped value is echoed back into the form; anything else
  // posts an empty token, which gets the same answer.
  const tokenValue = CLAIM_TOKEN_SHAPE.test(token) ? token : "";
  return shell(T["claim.invalid.heading"], `<div class="gc-card" data-gc-claim-invalid="1">
    <h1>${escapeHtml(T["claim.invalid.heading"])}</h1>
    <p>${escapeHtml(T["claim.invalid.body"])}</p>
    <form id="gc-claim-resend-form" method="post" action="/kategori/gardssalg/eier/send-ny-lenke">
      <input type="hidden" name="token" value="${escapeHtml(tokenValue)}">
      <div class="gc-form-actions">
        <button type="submit" class="gc-btn gc-btn-primary">${escapeHtml(T["claim.invalid.button"])}</button>
      </div>
    </form>
    ${claimHelpHtml()}
  </div>`);
}

function claimResendAnswerPage(outcome: "done" | "too_many"): string {
  const T = CLAIM_LINK_TEXTS;
  const text = outcome === "too_many" ? T["claim.resend.tooMany"] : T["claim.resend.done"];
  const cls = outcome === "too_many" ? "gc-alert gc-alert-error" : "gc-alert gc-alert-ok";
  return shell(T["claim.invalid.button"], `<div class="gc-card" data-gc-claim-resend="${outcome}">
    <h1>${escapeHtml(T["claim.invalid.button"])}</h1>
    <div class="${cls}" role="status">${escapeHtml(text)}</div>
    ${claimHelpHtml()}
  </div>`);
}

function sendClaimLinkPage(res: Response, html: string) {
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Referrer-Policy", "no-referrer");
  return res.status(200).send(html);
}

/** Mails a claim row's link with the existing claim-link e-mail. Never logs the link.
 *  O3-4 (welcome flag on): the sent mail is filed in the CRM without the link. */
function mailClaimLink(providerId: string, providerName: string, claim: { token: string; email: string; isTest: boolean; claimId?: string }): void {
  const verifyUrl = `${OPPLEVAGENT_BASE_URL}/kategori/gardssalg/eier/magic-link-verify?token=${claim.token}`;
  emailService
    .sendGardssalgClaimMagicLink({
      to: claim.email,
      providerName,
      verifyUrl,
      // Read from the claim row (is_test) rather than hardcoded.
      isTestSend: claim.isTest,
    })
    .then((emailResult) => {
      if (!emailResult.success) {
        console.error(`[gardssalg-claim] Failed to send magic link email for provider ${providerId}`);
      }
      if (isGardssalgClaimWelcomeEmailEnabled()) {
        archiveGardssalgClaimMail({
          kind: "magic_link",
          providerId,
          claimId: claim.claimId,
          to: claim.email,
          rendered: renderGardssalgClaimMagicLink(providerName, GARDSSALG_CLAIM_CRM_LINK_PLACEHOLDER),
          isTest: claim.isTest,
          sendResult: emailResult,
        });
      }
    })
    .catch((e) => console.error("[gardssalg-claim] sendGardssalgClaimMagicLink error:", e));
}

// POST /kategori/gardssalg/eier/send-ny-lenke — the «Send ny lenke» form.
// Reads only `token` from the body; an address in the body is never read.
router.post(
  "/kategori/gardssalg/eier/send-ny-lenke",
  generalLimiter,
  express.urlencoded({ extended: false }),
  async (req: Request, res: Response) => {
    let outcome: "done" | "too_many" = "done";
    try {
      const result = await resendClaimLinkForToken((req.body as any)?.token);
      outcome = result.outcome;
      if (result.outcome === "done" && result.issued) {
        mailClaimLink(result.issued.providerId, result.issued.providerName || "din profil", result.issued);
      }
    } catch (err: any) {
      console.error("[gardssalg-claim] POST send-ny-lenke error:", String(err?.message || err));
    }
    return sendClaimLinkPage(res, claimResendAnswerPage(outcome));
  },
);

// ─────────────────────────────────────────────────────────────────
// GET /kategori/gardssalg/eier/magic-link-verify?token=... — validate,
// mark used, stamp content_source='claim' (verifyClaimToken), set session
// cookie, redirect to the portal.
//
// MUST be registered BEFORE the /:providerSlug route below — Express
// matches routes in registration order, and "magic-link-verify" would
// otherwise be swallowed by :providerSlug (and 404, since no provider has
// that slug) rather than ever reaching this handler.
// ─────────────────────────────────────────────────────────────────
router.get("/kategori/gardssalg/eier/magic-link-verify", generalLimiter, (req: Request, res: Response) => {
  try {
    const { token } = req.query;
    if (!token || typeof token !== "string") {
      return sendClaimLinkPage(res, claimInvalidPage(""));
    }
    if (claimConfirmStepEnabled()) {
      // O3-2: the GET only looks. No row changes, no cookie.
      const peek = peekClaimToken(token);
      const provider = peek.valid && peek.providerId ? getClaimProviderById(peek.providerId) : null;
      if (!provider) return sendClaimLinkPage(res, claimInvalidPage(token));
      return sendClaimLinkPage(res, claimConfirmPage(token, provider.navn));
    }
    const result = verifyClaimToken(token);
    if (!result.valid || !result.providerId) {
      return sendClaimLinkPage(res, claimInvalidPage(token));
    }
    return grantOwnerSessionAndRedirect(res, result);
  } catch (err) {
    console.error("[gardssalg-claim] magic-link-verify error:", err);
    return res.redirect(302, "/kategori/gardssalg?error=verify_failed");
  }
});

/** Session cookie + redirect to the portal after a successful claim — the
 *  same answer the link GET has always given; the O3-2 confirm POST reuses it. */
function setOwnerSessionCookie(res: Response, token: string, maxAgeMs: number) {
  res.cookie(GARDSSALG_OWNER_SESSION_COOKIE, token, {
    path: "/",
    maxAge: maxAgeMs,
    httpOnly: true,
    secure: true,
    sameSite: "lax",
  });
}

function grantOwnerSessionAndRedirect(res: Response, result: VerifyClaimResult) {
  // Flag off: the fixed 7 days as before (O3-3: services/gardssalg-owner-session-sliding.ts).
  setOwnerSessionCookie(res, result.token!, gardssalgOwnerSessionCookieMaxAge(result.token!));

  const provider = getClaimProviderById(result.providerId!);
  if (result.firstCompletion && isGardssalgClaimWelcomeEmailEnabled()) {
    mailClaimWelcome(result.providerId!, provider, result.firstCompletion);
  }
  const target = provider?.slug ? `/kategori/gardssalg/eier/${encodeURIComponent(provider.slug)}/portal` : "/kategori/gardssalg";
  return res.redirect(302, target);
}

// ── O3-4: «Du er nå eier av profilen» after a completed claim (A2A
// dev-request 2026-11-12-opplevagent-o3-eierkrav-og-innlogging; flag
// GARDSSALG_CLAIM_WELCOME_EMAIL_ENABLED, default off, read per request) ─────
// Both claim paths end in grantOwnerSessionAndRedirect() above: the link GET
// (confirm step off) and the confirm POST (confirm step on). The service sets
// result.firstCompletion only on the use that completed the claim (row used
// 0 -> 1, and this address never completed a claim on the provider before),
// so a re-click, a second POST or a later login link sends nothing. The mail
// goes only to the address the claim was made with. With the flag on, the
// sent mail is filed in the producer's CRM thread (fail-open).
function mailClaimWelcome(providerId: string, provider: ClaimProviderRow | null, done: ClaimFirstCompletion): void {
  if (!provider?.slug) {
    console.error(`[gardssalg-claim] welcome mail for provider ${providerId} not sent: no login page (no slug)`);
    return;
  }
  const providerName = provider.navn || "din profil";
  // The owner login page, where an owner asks for a new login link.
  const loginUrl = `${OPPLEVAGENT_BASE_URL}/kategori/gardssalg/eier/${encodeURIComponent(provider.slug)}`;
  emailService
    .sendGardssalgClaimWelcome({ to: done.email, providerName, loginUrl, isTestSend: done.isTest })
    .then((sendResult) => {
      if (!sendResult.success) console.error(`[gardssalg-claim] welcome mail for provider ${providerId} was not sent`);
      archiveGardssalgClaimMail({
        kind: "welcome",
        providerId,
        claimId: done.claimId,
        to: done.email,
        rendered: buildGardssalgClaimWelcomeEmail(providerName, loginUrl),
        isTest: done.isTest,
        sendResult,
      });
    })
    .catch((e) => console.error("[gardssalg-claim] welcome mail error:", e instanceof Error ? e.message : "error"));
}

// ── O3-2: a GET does not grant ownership (A2A dev-request 2026-11-12-
// opplevagent-o3-eierkrav-og-innlogging; flag GARDSSALG_CLAIM_CONFIRM_STEP_
// ENABLED, default off, read per request) ───────────────────────────────────
// With the flag on, the link GET above renders a confirm page (OA-4 part 2)
// and writes nothing, so an e-mail scanner that opens the link triggers
// nothing. Ownership and the session come only from the POST below, which
// takes the token in the form body (never in a URL or a log) and accepts a
// link once: a second POST gets the O3-1 dead-link page. The token itself is
// the capability, as on send-ny-lenke; no session exists before this POST.
// «Dette er ikke meg» posts action=not_me and changes nothing.
// With the flag off the POST route falls through (next()), exactly as before
// it existed, and the GET behaves as it always has.
export function claimConfirmStepEnabled(): boolean {
  return process.env.GARDSSALG_CLAIM_CONFIRM_STEP_ENABLED === "true";
}

const CLAIM_CONFIRM_PATH = "/kategori/gardssalg/eier/magic-link-confirm";

function fillProdusent(text: string, produsent: string): string {
  return text.split("{produsent}").map(escapeHtml).join(escapeHtml(produsent));
}

function claimConfirmPage(token: string, produsent: string): string {
  const T = CLAIM_CONFIRM_TEXTS;
  return shell(T["claim.confirm.heading"].replace("{produsent}", produsent), `<div class="gc-card" data-gc-claim-confirm="1">
    <h1>${fillProdusent(T["claim.confirm.heading"], produsent)}</h1>
    <p>${escapeHtml(T["claim.confirm.body"])}</p>
    <p>${fillProdusent(T["claim.confirm.responsibility"], produsent)}</p>
    <form id="gc-claim-confirm-form" method="post" action="${CLAIM_CONFIRM_PATH}">
      <input type="hidden" name="token" value="${escapeHtml(token)}">
      <div class="gc-form-actions">
        <button type="submit" name="action" value="confirm" class="gc-btn gc-btn-primary">${escapeHtml(T["claim.confirm.button"])}</button>
        <button type="submit" name="action" value="not_me" class="gc-btn gc-btn-ghost">${escapeHtml(T["claim.confirm.notMe"])}</button>
      </div>
    </form>
    ${claimHelpHtml()}
  </div>`);
}

function claimNotMePage(): string {
  const T = CLAIM_CONFIRM_TEXTS;
  return shell(T["claim.confirm.notMe"], `<div class="gc-card" data-gc-claim-not-me="1">
    <h1>${escapeHtml(T["claim.confirm.notMe"])}</h1>
    <p>${escapeHtml(T["claim.confirm.notMe.done"])}</p>
  </div>`);
}

router.post(
  CLAIM_CONFIRM_PATH,
  generalLimiter,
  express.urlencoded({ extended: false }),
  (req: Request, res: Response, next: express.NextFunction) => {
    if (!claimConfirmStepEnabled()) return next();
    try {
      const body = (req.body || {}) as Record<string, unknown>;
      if (body.action === "not_me") return sendClaimLinkPage(res, claimNotMePage());
      const token = typeof body.token === "string" ? body.token : "";
      const result = token ? confirmClaimToken(token) : { valid: false };
      if (!result.valid || !result.providerId) return sendClaimLinkPage(res, claimInvalidPage(token));
      res.setHeader("Cache-Control", "no-store");
      return grantOwnerSessionAndRedirect(res, result);
    } catch (err: any) {
      console.error("[gardssalg-claim] magic-link-confirm error:", String(err?.message || err));
      return res.redirect(302, "/kategori/gardssalg?error=verify_failed");
    }
  },
);

// ─────────────────────────────────────────────────────────────────
// GET /kategori/gardssalg/eier/:providerSlug — unauthenticated claim entry
// point ("Er dette din bedrift?"). Never asks for a typed email — the
// eligible org-linked address (if any) is derived server-side.
// ─────────────────────────────────────────────────────────────────
// ASYNC since dev-request 2026-08-06-aldri-gjett-epostadresse SLICE 5 / AC7:
// the candidate derivation below now performs the found-address harvest,
// which is IO. The handler keeps the SAME single top-level try/catch this
// file uses on every other page-rendering handler (see magic-link-verify
// above and .../portal below) — an `await` inside a try block is caught by
// that block exactly like a synchronous throw was, so the 500-page fallback
// and its console.error line are unchanged, not re-invented.
router.get("/kategori/gardssalg/eier/:providerSlug", generalLimiter, async (req: Request, res: Response) => {
  try {
    const slug = String((req.params as any).providerSlug || "");
    const provider = getClaimProviderBySlug(slug);
    if (!provider) return res.status(404).send(notFoundPage());

    // «Produsentløftet» (A2A dev-request 2026-12-15-produsentloftet-p1, P1-3):
    // the profile banner's button comes here with ?ref=profilbanner. The click
    // is counted (day and profile, nothing else); never while the flag is off.
    try {
      if (isClaimBannerClick(req.query.ref, req.headers["user-agent"])) {
        recordClaimBannerClick(getMainDb(), "experiences", String(provider.id));
      }
    } catch { /* counting must never break the page */ }

    // Slice 5 (dev-request 2026-11-24-opplevagent-eierdashbord-lyst-tema-og-
    // testfunn): the logged-in owner of THIS profile, with the owner dashboard
    // on, goes straight to «Oversikt» instead of «Er dette din bedrift?».
    // Same session helper and dashboard gate as the portal itself; anyone
    // else (no or invalid session, another profile's owner, dashboard off)
    // gets the claim page exactly as before. The session is read only when
    // the dashboard is on for this profile, and read only (renew: false — no
    // renewal UPDATE, no Set-Cookie); the portal renews it as before. Checked
    // before the address harvest, so the redirect costs the website nothing.
    if (gardssalgOwnerDashboardActiveFor(provider.id)
      && gardssalgOwnerDashboardOnForSession(provider.id, sessionFromRequest(req, { renew: false }))) {
      res.setHeader("Cache-Control", "private, no-store");
      res.setHeader("Vary", "Cookie");
      return res.redirect(302, gardssalgDashboardPath(slug, "oversikt"));
    }

    // Must mirror issueClaimMagicLink()'s own derivation exactly — otherwise
    // this page could show the "send me a link" form for a provider whose
    // POST would then fail (or vice versa: show the fallback for a provider
    // the POST would actually succeed for). Same harvest-aware wrapper
    // issueClaimMagicLink() uses, with the SAME cacheKey (provider.id), so
    // the two halves cannot disagree AND a repeat page view inside the
    // harvest TTL costs the producer's website nothing — see
    // CLAIM_HARVEST_CACHE_TTL_MS's own comment in services/gardssalg-claim.ts
    // for why that cache exists and why this UNAUTHENTICATED route is the
    // reason it exists. Candidates form (dev-request 2026-08-06-claim-
    // produsent-velger-mottakeradresse) — 0/1/2+ are the three cases below.
    const candidates = await deriveOrgLinkedEmailCandidatesWithHarvest(provider, undefined, { cacheKey: provider.id });
    const backUrl = provider.slug ? `/kategori/gardssalg/produsent/${encodeURIComponent(provider.slug)}` : "/kategori/gardssalg";

    const status = String(req.query.status || "");
    const reason = String(req.query.reason || "");
    let alert = "";
    if (status === "sent") {
      alert = `<div class="gc-alert gc-alert-ok" role="status">Vi har sendt en innloggingslenke. Sjekk e-posten (også søppelpost). Lenken er gyldig i 7 dager.</div>`;
    } else if (status === "error") {
      const msg = reason === "rate_limited"
        ? "For mange forsøk. Prøv igjen om en time."
        : reason === "selection_required"
        ? "Velg en adresse under."
        : reason === "invalid_selection"
        ? "Det valget er ikke lenger gyldig. Velg på nytt."
        : "Kunne ikke sende lenke. Prøv igjen senere, eller kontakt kontakt@opplevagent.no.";
      alert = `<div class="gc-alert gc-alert-error" role="alert">${escapeHtml(msg)}</div>`;
    }

    if (candidates.length === 0) {
      const manualForm = isManualClaimQueueEnabled() && !isGardssalgProviderClaimed(provider.id) ? manualClaimFormHtml(provider) : "";
      return res.send(shell("Er dette din bedrift?", `${alert}${manualFallbackBlock()}${manualForm}
        <div class="gc-card"><a href="${escapeHtml(backUrl)}" class="gc-btn gc-btn-secondary">Tilbake til profilen</a></div>`));
    }

    // Exactly one candidate: unchanged from before this dev-request — same
    // markup, same single-button flow, no selection concept at all (AC3).
    const addressChoiceHtml = candidates.length === 1
      ? `<p>Vi sender en innloggingslenke til <strong>${escapeHtml(maskEmail(candidates[0].email))}</strong> — adressen vi har registrert for
          <strong>${escapeHtml(provider.navn)}</strong> hos Brønnøysundregistrene/på deres verifiserte nettside.</p>`
      // Two or more: producer picks. The value posted back is the SOURCE TAG
      // ("verified_domain_address" etc.), never the address itself — the
      // masked text is display-only and the full address never reaches the
      // page's HTML/JS in any form (AC4). issueClaimMagicLink() re-derives
      // and re-validates the tag server-side (AC5) — the client's choice of
      // WHICH candidate is trusted, never a value naming an address.
      : `<p>Vi fant flere adresser registrert for <strong>${escapeHtml(provider.navn)}</strong>. Velg hvor
          innloggingslenken skal sendes:</p>
         <div class="gc-field" role="radiogroup" aria-label="Velg mottakeradresse">
           ${candidates
             .map(
               (c, i) => `<label style="display:flex;align-items:center;gap:8px;font-weight:400;margin:6px 0;">
             <input type="radio" name="selected" value="${escapeHtml(c.source)}" ${i === 0 ? "checked" : ""} style="width:auto;min-height:0;">
             ${escapeHtml(maskEmail(c.email))}
           </label>`,
             )
             .join("")}
         </div>`;

    const body = `
      <div class="gc-card">
        <h1>Er dette din bedrift?</h1>
        <form id="gc-request-form" method="post" action="/kategori/gardssalg/eier/${encodeURIComponent(provider.id)}/request" novalidate>
          ${addressChoiceHtml}
          ${alert}
          <div class="gc-form-actions">
            <button type="submit" class="gc-btn gc-btn-primary">Send meg tilgangslenke</button>
            <a href="${escapeHtml(backUrl)}" class="gc-btn gc-btn-secondary">Tilbake til profilen</a>
          </div>
        </form>
      </div>
      <div class="gc-card">
        <h2>Ikke riktig adresse?</h2>
        <p>Hvis du ikke har tilgang til denne adressen, kontakt <a href="mailto:${CLAIM_MANUAL_FALLBACK_EMAIL}">${CLAIM_MANUAL_FALLBACK_EMAIL}</a> for manuell verifisering.</p>
      </div>
      <script>
      (function () {
        var form = document.getElementById("gc-request-form");
        if (!form || !window.fetch) return;
        form.addEventListener("submit", function (ev) {
          ev.preventDefault();
          var btn = form.querySelector("button[type=submit]");
          if (btn) { btn.disabled = true; btn.textContent = "Sender ..."; }
          var selectedInput = form.querySelector('input[name="selected"]:checked');
          var payload = selectedInput ? { selected: selectedInput.value } : {};
          fetch(form.action, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload) })
            .then(function (r) { return r.json().then(function (j) { return { ok: r.ok, body: j }; }); })
            .then(function (out) {
              var base = window.location.pathname;
              if (out.ok && out.body && out.body.success) {
                window.location.href = base + "?status=sent";
              } else {
                var reason = (out.body && out.body.error) || "internal_error";
                window.location.href = base + "?status=error&reason=" + encodeURIComponent(reason);
              }
            }).catch(function () {
              if (btn) { btn.disabled = false; btn.textContent = "Send meg tilgangslenke"; }
            });
        });
      })();
      </script>
    `;
    return res.send(shell("Er dette din bedrift?", body));
  } catch (err) {
    console.error("[gardssalg-claim] GET /kategori/gardssalg/eier/:providerSlug error:", err);
    return res.status(500).send(shell("Feil", `<div class="gc-card"><h1>Noe gikk galt</h1><p>Prøv igjen senere.</p></div>`));
  }
});

// ─────────────────────────────────────────────────────────────────
// POST /kategori/gardssalg/eier/:providerId/request — issues the magic link
// (works both as a plain no-JS form POST and as the JS-fetch target above;
// response shape adapts to Accept/Content-Type like RFB's dual routes).
// ─────────────────────────────────────────────────────────────────
// Runtime allow-list mirroring OrgLinkedEmailCandidate["source"] — the ONLY
// values issueClaimMagicLink() will ever accept as opts.selectedSource. Any
// other posted "selected" value (typo, stale page, hostile client) is
// treated as no selection at all, never forwarded — the union type alone is
// a compile-time guarantee, not a runtime one, since req.body is unknown().
// SLICE 5 / AC7 (2026-08-07) — the four found-tiers ARE now in this list,
// because deriveOrgLinkedEmailCandidatesWithHarvest() is now what both this
// route and the GET entry page above derive from, so a harvested candidate
// really can be rendered as a radio option here. (The slice-2 version of this
// comment warned that whoever wired the harvest in had to extend this list at
// the same time or a harvested selection would silently fail to register —
// this is that extension.)
//
// "verified_domain_address" stays for exactly the reason gardssalg-claim.ts's
// module doc gives: it is still a valid member of the OrgLinkedEmailCandidate
// union and a valid HISTORICAL email_source value, and keeping it here costs
// nothing — no live derivation can produce it, so a client naming it still
// lands on issueClaimMagicLink()'s "invalid_selection" (there is no such
// candidate to match), which is what the j2 regression test pins.
//
// "outreach_delivered" (OA-01, 2026-10-31): the Opplevagent-outreach tier —
// listed so a producer offered it next to another address can pick it.
const CLAIM_EMAIL_SOURCES = [
  "brreg_contact",
  "verified_domain_address",
  "stored_epost_verified",
  "found_same_domain",
  "found_contact_page",
  "found_site_other",
  "found_umbrella_member",
  "outreach_delivered",
] as const;
function parseSelectedSource(value: unknown): (typeof CLAIM_EMAIL_SOURCES)[number] | undefined {
  return typeof value === "string" && (CLAIM_EMAIL_SOURCES as readonly string[]).includes(value)
    ? (value as (typeof CLAIM_EMAIL_SOURCES)[number])
    : undefined;
}

router.post(
  "/kategori/gardssalg/eier/:providerId/request",
  generalLimiter,
  express.json(),
  express.urlencoded({ extended: false }),
  // ASYNC since SLICE 5 / AC7 — issueClaimMagicLink() is now async (it can
  // harvest). The awaited call is wrapped in the same shape as this file's
  // other handlers' try/catch: log with the `[gardssalg-claim]` prefix, then
  // answer in whichever of the two response shapes this dual route is being
  // used in. Express 5 would already funnel a rejected handler promise to its
  // default error handler (a bare 500 HTML page) even without this, so the
  // catch is not load-bearing for correctness — it exists so the JS-fetch
  // client above gets a parseable `{success:false, error}` body it can turn
  // into the page's own generic "Kunne ikke sende lenke ..." alert, instead
  // of an HTML error page it would fail to JSON-parse and silently swallow.
  async (req: Request, res: Response) => {
    const providerId = String((req.params as any).providerId || "");
    const wantsJson = (req.headers["content-type"] || "").includes("application/json") || (req.headers.accept || "").includes("application/json");
    const selectedSource = parseSelectedSource((req.body as any)?.selected);

    const provider = getClaimProviderById(providerId);
    const redirectBase = provider?.slug ? `/kategori/gardssalg/eier/${encodeURIComponent(provider.slug)}` : null;

    let result: Awaited<ReturnType<typeof issueClaimMagicLink>>;
    try {
      result = await issueClaimMagicLink(providerId, undefined, { selectedSource });
    } catch (err) {
      console.error("[gardssalg-claim] POST /kategori/gardssalg/eier/:providerId/request error:", err);
      if (wantsJson) return res.status(500).json({ success: false, error: "internal_error" });
      if (!redirectBase) return res.status(404).send(notFoundPage());
      return res.redirect(303, `${redirectBase}?status=error&reason=internal_error`);
    }

    if (!result.ok) {
      const status =
        result.error === "provider_not_found" ? 404 : result.error === "rate_limited" ? 429 : result.error === "selection_required" ? 400 : 403;
      if (wantsJson) return res.status(status).json({ success: false, error: result.error });
      if (!redirectBase) return res.status(404).send(notFoundPage());
      return res.redirect(303, `${redirectBase}?status=error&reason=${encodeURIComponent(result.error)}`);
    }

    // result.claim.isTest is always false on this public route
    // (issueClaimMagicLink above is called without opts.isTest).
    mailClaimLink(providerId, provider?.navn || "din profil", result.claim);

    if (wantsJson) {
      return res.json({ success: true, maskedEmail: result.claim.maskedEmail, message: "Innloggingslenke sendt." });
    }
    if (!redirectBase) return res.status(404).send(notFoundPage());
    return res.redirect(303, `${redirectBase}?status=sent`);
  },
);

// ── O3-5: manual claim into the admin queue (services/gardssalg-manual-claims.ts),
// flag GARDSSALG_CLAIM_MANUAL_QUEUE_ENABLED (default off: the POST falls through,
// the page is as before). Same answer for a new and an already queued claim. The
// receipt (GARDSSALG_CLAIM_MANUAL_QUEUE_RECEIPT_ENABLED, default off) goes once,
// to the address the claimant typed.
function manualClaimFormHtml(provider: ClaimProviderRow): string {
  const T = MANUAL_CLAIM_FORM_TEXTS_NOT_APPROVED;
  return `<div class="gc-card" data-gc-manual-claim="1">
    <h2>${escapeHtml(T.heading)}</h2>
    <p>${fillProdusent(T.intro, provider.navn)}</p>
    <form method="post" action="/kategori/gardssalg/eier/${encodeURIComponent(provider.id)}/manuelt-krav">
      <div class="gc-field"><label for="gc-mk-name">${escapeHtml(T.name)}</label><input id="gc-mk-name" name="name" required maxlength="200"></div>
      <div class="gc-field"><label for="gc-mk-email">${escapeHtml(T.email)}</label><input id="gc-mk-email" name="email" type="email" required maxlength="254"></div>
      <div class="gc-field"><label for="gc-mk-msg">${escapeHtml(T.message)}</label><textarea id="gc-mk-msg" name="message" maxlength="2000"></textarea></div>
      <div class="gc-form-actions"><button type="submit" class="gc-btn gc-btn-primary">${escapeHtml(T.button)}</button></div>
    </form>
  </div>`;
}

router.post("/kategori/gardssalg/eier/:providerId/manuelt-krav", generalLimiter, express.json(), express.urlencoded({ extended: false }),
  async (req: Request, res: Response, next: express.NextFunction) => {
    if (!isManualClaimQueueEnabled()) return next();
    const wantsJson = (req.headers["content-type"] || "").includes("application/json") || (req.headers.accept || "").includes("application/json");
    const T = MANUAL_CLAIM_FORM_TEXTS_NOT_APPROVED;
    let result: Awaited<ReturnType<typeof submitManualClaim>>;
    try {
      result = await submitManualClaim(String((req.params as any).providerId || ""), (req.body ?? {}) as Record<string, unknown>);
    } catch (err) {
      console.error("[gardssalg-claim] POST manuelt-krav error:", err instanceof Error ? err.message : "error");
      return wantsJson ? res.status(500).json({ success: false, error: "internal_error" }) : res.status(500).send(shell("Feil", `<div class="gc-card"><h1>Noe gikk galt</h1><p>Prøv igjen senere.</p></div>`));
    }
    if (!result.ok) {
      const status = { provider_not_found: 404, invalid_input: 400, already_claimed: 409, self_service_available: 409, too_many: 429 }[result.error];
      if (wantsJson) return res.status(status).json({ success: false, error: result.error });
      if (result.error === "provider_not_found") return res.status(404).send(notFoundPage());
      const msg = result.error === "invalid_input" ? T.invalid : T.failed;
      return res.status(status).send(shell(T.heading, `<div class="gc-card"><div class="gc-alert gc-alert-error" role="alert">${escapeHtml(msg)}</div></div>`));
    }
    if (result.created && isManualClaimReceiptEnabled()) sendManualClaimMail("receipt", result.id, result.email, result.provider.navn || "din profil");
    if (wantsJson) return res.json({ success: true });
    return res.send(shell(T.heading, `<div class="gc-card"><div class="gc-alert gc-alert-ok" role="status">${fillProdusent(MANUAL_CLAIM_TEXTS["claim.manual.receipt.page"], result.provider.navn)}</div></div>`));
  },
);

// ─────────────────────────────────────────────────────────────────
// GET /kategori/gardssalg/eier/:providerSlug/portal — session-gated edit page.
// ─────────────────────────────────────────────────────────────────
router.get("/kategori/gardssalg/eier/:providerSlug/portal", generalLimiter, (req: Request, res: Response) => {
  try {
    const slug = String((req.params as any).providerSlug || "");
    const provider = getClaimProviderBySlug(slug);
    if (!provider) return res.status(404).send(notFoundPage());

    const session = sessionFromRequest(req);
    if (!session.valid) {
      return res.redirect(302, `/kategori/gardssalg/eier/${encodeURIComponent(slug)}`);
    }
    if (session.providerId !== provider.id) {
      return res.status(403).send(shell("Ingen tilgang", `<div class="gc-card">
        <h1>Ingen tilgang</h1>
        <p>Sesjonen din er knyttet til en annen produsent. <a href="/kategori/gardssalg/eier/${encodeURIComponent(slug)}">Logg inn på nytt</a>.</p>
      </div>`));
    }

    const status = String(req.query.status || "");
    let alert = "";
    if (status === "saved") alert = `<div class="gc-alert gc-alert-ok" role="status">Endringene er lagret.</div>`;
    else if (status === "error") alert = `<div class="gc-alert gc-alert-error" role="alert">Klarte ikke å lagre. Prøv igjen.</div>`;
    else if (status === "booking_blocked") alert = `<div class="gc-alert gc-alert-error" role="alert">Booking ble ikke slått på. Ingen endringer er lagret.</div>`;
    else if (status === "released") alert = `<div class="gc-alert gc-alert-ok" role="status">Opplevagent kan nå oppdatere feltet igjen.</div>`;
    else if (status === "paused") alert = `<div class="gc-alert gc-alert-ok" role="status">Profilen er satt på pause og vises ikke offentlig.</div>`;
    else if (status === "resumed") alert = `<div class="gc-alert gc-alert-ok" role="status">Profilen er synlig igjen.</div>`;
    else if (status === "visibility_error") alert = `<div class="gc-alert gc-alert-error" role="alert">Klarte ikke å endre synligheten. Prøv igjen.</div>`;
    else if (status === "release_error") alert = `<div class="gc-alert gc-alert-error" role="alert">Klarte ikke å gi tilbake feltet. Prøv igjen.</div>`;
    else if (status === "managed_in_mine_valg") alert = `<div class="gc-alert gc-alert-error" role="alert">Dette velger du nå i «Mine valg». Ingen endringer er lagret.</div>`;

    // content_source='manual' locks the content fields only; the booking
    // switch is the owner's consent and follows the shared gate instead.
    const locked = provider.content_source === "manual";
    const bookingBlock = portalBookingBlock(provider);
    const bookingDisabled = !!bookingBlock;
    // O1b (v2 principle 7, «Én bryter, ett sted»): with the «Mine valg» tab
    // open, the booking checkbox and the pause card live only there.
    const mineValg = mineValgOwnsBookingAndPause(provider.id);
    const nothingEditable = locked && (mineValg || bookingDisabled);
    const visibilityState = getOwnedVisibilityStateById(provider.id) ?? "visible";
    let products: string[] = [];
    try { const p = JSON.parse(provider.products || "[]"); if (Array.isArray(p)) products = p.filter((x) => typeof x === "string"); } catch { /* ignore */ }

    // G1 pkt 2: per-field lock note + «gi tilbake» button. The button submits
    // its OWN form (#gc-release-form, outside the profile form) via the
    // form="" attribute, so Enter in a profile input always hits «Lagre»
    // (implicit submission picks the profile form's own first submit button).
    const ownerLocks = getClaimOwnerLocks(provider);
    const releaseAction = `/kategori/gardssalg/eier/${encodeURIComponent(slug)}/release-field`;
    const lockNote = (field: string): string => {
      if (locked || !Object.prototype.hasOwnProperty.call(ownerLocks, field)) return "";
      if (ownerLocks[field].locked_by === "admin") {
        return `<div class="gc-lock-note" data-lock-field="${field}">Opplevagent-support har låst dette feltet.</div>`;
      }
      return `<div class="gc-lock-note" data-lock-field="${field}"><span>Du har skrevet dette selv, så Opplevagent endrer det ikke.</span>` +
        `<button type="submit" form="gc-release-form" class="gc-btn gc-btn-secondary gc-btn-small" name="release_field" value="${field}">La Opplevagent oppdatere dette</button></div>`;
    };

    // O2-1/O2-3 (dev-request 2026-11-12-opplevagent-o2-eierdashbord-for-besok):
    // with the owner dashboard on, the portal is «Oversikt» — the overview card
    // goes under the name card. Off = "" and the page exactly as before.
    const dashboardOn = gardssalgOwnerDashboardOnForSession(provider.id, session);
    const overviewHtml = dashboardOn ? gardssalgOversiktHtml(provider.id, slug) : "";
    // «Skriv til oss» (dev-request 2026-12-26-skriv-til-oss-paa-eiersidene, S2). Off = "".
    const messageBoxHtml = ownerMessageBoxHtml("experiences", { id: provider.id, name: provider.navn, pageId: slug }, session, () => isGardssalgProviderClaimed(provider.id), req.query as Record<string, unknown>);
    if (messageBoxHtml) res.setHeader("Cache-Control", "no-store");
    // Slice 4 (dev-request 2026-11-24-opplevagent-eierdashbord-lyst-tema-og-
    // testfunn): with the dashboard on, the numbers live in «Statistikk» only —
    // «Oversikt» drops the old stats box (and its fetch), which showed «Med i
    // AI-søk» twice with labels unlike the tab's. Off = the box as before.

    const body = `
      <div class="gc-card">
        <div style="display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;">
          <h1 style="margin:0;">${escapeHtml(provider.navn)}</h1>
          <form method="post" action="/kategori/gardssalg/eier/${encodeURIComponent(slug)}/logout" style="margin:0;">
            <button type="submit" class="gc-btn gc-btn-ghost">Logg ut</button>
          </form>
        </div>
        <p>Rediger profilen din for Gårdssalg og smaking.</p>
        ${alert}
        ${locked ? `<div class="gc-alert gc-alert-error" role="alert">Teksten i denne profilen er låst av Opplevagent-support. Kontakt ${CLAIM_MANUAL_FALLBACK_EMAIL} for å endre den. Booking kan du fortsatt slå av og på selv.</div>` : ""}
      </div>
      ${overviewHtml}${mineValgCardHtml(slug, provider.id)}${messageBoxHtml}<div class="gc-card">
        <h2>Profilinformasjon</h2>
        <form id="gc-profile-form" method="post" action="/kategori/gardssalg/eier/${encodeURIComponent(slug)}/save" novalidate>
          <div class="gc-field">
            <label for="f-about">Om produsenten</label>
            <textarea id="f-about" name="field_about_text" ${locked ? "disabled" : ""}>${escapeHtml(provider.about_text || "")}</textarea>
            ${lockNote("about_text")}
          </div>
          <div class="gc-field">
            <label for="f-visit">Besøket</label>
            <textarea id="f-visit" name="field_visit_text" ${locked ? "disabled" : ""}>${escapeHtml(provider.visit_text || "")}</textarea>
            ${lockNote("visit_text")}
          </div>
          <div class="gc-field">
            <label for="f-hours">Åpningstider</label>
            <input id="f-hours" name="field_opening_hours_text" type="text" value="${escapeHtml(provider.opening_hours_text || "")}" ${locked ? "disabled" : ""}>
            ${lockNote("opening_hours_text")}
          </div>
          <div class="gc-field">
            <label for="f-products">Produkter (kommaseparert)</label>
            <input id="f-products" name="field_products" type="text" value="${escapeHtml(products.join(", "))}" ${locked ? "disabled" : ""}>
            ${lockNote("products")}
          </div>
          <div class="gc-field">
            <label for="f-website">Nettside</label>
            <input id="f-website" name="field_hjemmeside" type="url" value="${escapeHtml(provider.hjemmeside || "")}" ${locked ? "disabled" : ""}>
            ${lockNote("hjemmeside")}
          </div>
          ${mineValg ? "" : `<div class="gc-field gc-toggle-row">
            <input id="f-booking" name="field_booking_live" type="checkbox" value="1" style="width:auto;min-height:0;" ${provider.booking_live ? "checked" : ""} ${bookingDisabled ? "disabled" : ""}>
            <label for="f-booking" style="margin:0;">Aktiver reservasjoner (booking) for besøkende</label>
          </div>
          `}${!mineValg && bookingBlock ? bookingBlockAlertHtml(bookingBlock) : ""}
          <div class="gc-form-actions">
            <button type="submit" id="gc-save-btn" class="gc-btn gc-btn-primary" ${nothingEditable ? "disabled" : ""}>Lagre alle endringer</button>
            <a href="/kategori/gardssalg/produsent/${encodeURIComponent(slug)}" class="gc-btn gc-btn-secondary">Se profilen</a>
          </div>
          <div id="gc-save-status" aria-live="polite"></div>
        </form>
        <form id="gc-release-form" method="post" action="${releaseAction}"></form>
      </div>${ownerAddressCardHtml(slug, provider, req.query as Record<string, unknown>)}${ownerVisitAddressCardHtml(slug, provider.id, req.query as Record<string, unknown>)}
      ${mineValg && ownerControlsVisibility(visibilityState) ? mineValgMovedCardHtml(slug) : visibilityCardHtml(slug, visibilityState)}
      ${dashboardOn ? "" : `<div class="gc-card">
        <h2>Statistikk</h2>
        <div id="gc-stats" class="gc-stats"><div class="gc-stat"><div class="gc-stat-num">…</div><div class="gc-stat-label">Laster</div></div></div>
        <p id="gc-stats-note" style="margin-top:12px;color:#737373;font-size:0.82rem;"></p>
      </div>
      `}<script>
      (function () {
        ${dashboardOn ? "" : `fetch("/api/opplevelser/gardssalg-claim/${encodeURIComponent(provider.id)}/stats", { credentials: "same-origin" })
          .then(function (r) { return r.json(); })
          .then(function (j) {
            var el = document.getElementById("gc-stats");
            var note = document.getElementById("gc-stats-note");
            if (!el || !j || !j.success) return;
            el.innerHTML =
              '<div class="gc-stat"><div class="gc-stat-num">' + j.stats.humanViews + '</div><div class="gc-stat-label">Sidevisninger fra mennesker (' + j.stats.windowDays + ' dager)</div></div>' +
              '<div class="gc-stat" title="Ganger en AI-assistent (ChatGPT, Claude, Perplexity …) hentet siden din for noen som spurte"><div class="gc-stat-num">' + j.stats.aiSearchViews + '</div><div class="gc-stat-label">AI-søk (' + j.stats.windowDays + ' dager)</div></div>';
            // «Med i AI-søk»: among the results an AI fetched, not seen by a person; a minimum.
            // The window is the last 12 months with the public tile's label (statistikk S2d).
            var dl = j.stats.aiDeliveries;
            if (dl && dl.window && dl.allTime) {
              var dlTip = "Antall ganger profilen var blant treffene en AI-assistent som ChatGPT eller Claude hentet for noen som spurte. Forsiden telles ikke. Tallet viser ikke hvor mange som så den.";
              var dlSinceMs = dl.allTime.countingSince ? Date.parse(dl.allTime.countingSince + "T00:00:00Z") : NaN;
              var dlSince = isNaN(dlSinceMs) ? "" : new Date(dlSinceMs).toLocaleDateString("nb-NO", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
              el.innerHTML +=
                '<div class="gc-stat" title="' + dlTip + '"><div class="gc-stat-num">' + dl.window.total + '</div><div class="gc-stat-label">Med i AI-søk: ganger profilen var blant treffene en AI-assistent hentet (' + dl.windowLabel + ')</div></div>' +
                '<div class="gc-stat" title="' + dlTip + '"><div class="gc-stat-num">' + dl.allTime.total + '</div><div class="gc-stat-label">Med i AI-søk: ganger profilen var blant treffene en AI-assistent hentet (' + (dlSince ? 'siden ' + dlSince : 'hele perioden') + ')</div></div>';
            }
            if (note && j.stats.notAvailable && j.stats.notAvailable.length) {
              note.textContent = "Ikke tilgjengelig ennå: " + j.stats.notAvailable.join(", ") + ".";
            }
          }).catch(function () {});
`}
        var gcDescribeSaveOutcome = ${describeSaveOutcome.toString()};

        var form = document.getElementById("gc-profile-form");
        if (form && window.fetch) {
          var statusEl = document.getElementById("gc-save-status");
          form.addEventListener("submit", function (ev) {
            ev.preventDefault();
            var fd = new FormData(form);
            var payload = ${locked ? "{}" : `{
              about_text: fd.get("field_about_text"),
              visit_text: fd.get("field_visit_text"),
              opening_hours_text: fd.get("field_opening_hours_text"),
              products: String(fd.get("field_products") || "").split(",").map(function (s) { return s.trim(); }).filter(Boolean),
              hjemmeside: fd.get("field_hjemmeside"),
            }`};
            ${mineValg ? "" : `payload.booking_live = fd.get("field_booking_live") ? 1 : 0;
            `}var btn = document.getElementById("gc-save-btn");
            var settled = false;
            function showReceipt(success, message) {
              if (statusEl) {
                statusEl.innerHTML = '<div class="gc-alert ' + (success ? "gc-alert-ok" : "gc-alert-error") +
                  '" role="' + (success ? "status" : "alert") + '">' + message + '</div>';
              }
              if (btn) { btn.disabled = false; btn.textContent = "Lagre alle endringer"; }
            }
            if (btn) { btn.disabled = true; btn.textContent = "Lagrer ..."; }
            if (statusEl) statusEl.innerHTML = "";
            // Watchdog: guarantees the button is NEVER stuck on "Lagrer ..."
            // forever, independent of whether the fetch promise below ever
            // settles (see the diagnosis note above describeSaveOutcome).
            var watchdog = setTimeout(function () {
              if (settled) return;
              settled = true;
              showReceipt(false, "Lagringen tar uventet lang tid. Prøv å laste siden på nytt for å se om endringene ble lagret.");
            }, ${GC_SAVE_WATCHDOG_MS});
            fetch("/api/opplevelser/gardssalg-claim/${encodeURIComponent(provider.id)}/update-profile", {
              method: "POST", headers: { "Content-Type": "application/json" }, credentials: "same-origin",
              body: JSON.stringify(payload),
            }).then(function (r) { return r.json().then(function (j) { return { ok: r.ok, body: j }; }); })
              .then(function (out) {
                if (settled) return;
                settled = true;
                clearTimeout(watchdog);
                var outcome = gcDescribeSaveOutcome(out.ok, out.body);
                showReceipt(outcome.success, outcome.message);
              }).catch(function () {
                if (settled) return;
                settled = true;
                clearTimeout(watchdog);
                showReceipt(false, "Klarte ikke å lagre. Prøv igjen.");
              });
          });
        }
      })();
      </script>
    `;
    // O2-1 (dev-request 2026-11-12-opplevagent-o2-eierdashbord-for-besok): with
    // the gårdssalg owner dashboard on for this owner, the portal is «Oversikt»
    // inside the shell, sent no-store. Off = the response exactly as before.
    if (dashboardOn) {
      res.setHeader("Cache-Control", "no-store");
      return res.send(shell(`Eierportal · ${provider.navn}`, wrapGardssalgDashboard(slug, "oversikt", body, CLAIM_MANUAL_FALLBACK_EMAIL, messageBoxHtml ? `#${OWNER_MESSAGE_BOX_ANCHOR}` : null)));
    }
    return res.send(shell(`Eierportal · ${provider.navn}`, body));
  } catch (err) {
    console.error("[gardssalg-claim] GET portal error:", err);
    return res.status(500).send(shell("Feil", `<div class="gc-card"><h1>Noe gikk galt</h1><p>Prøv igjen senere.</p></div>`));
  }
});

// «Mine valg» tab (dev-request 2026-10-22-opplevagent-mine-valg-gardssalg,
// O1a): a link card, only while the tab is open for this producer
// (OA_OWNER_FEATURES_ENABLED + allowlist). Otherwise nothing
// is added and the portal is exactly as before.
function mineValgCardHtml(slug: string, providerId: string): string {
  if (!gardssalgOwnerFeaturesTabOpen(providerId)) return "";
  return `<div class="gc-card" data-mine-valg="1">
        <h2>Mine valg</h2>
        <p>Bestem hvem som finner deg og om du tar imot besøk, og se hva profilen har gjort for deg.</p>
        <div class="gc-form-actions"><a href="/kategori/gardssalg/eier/${encodeURIComponent(slug)}/valg" class="gc-btn gc-btn-primary">Åpne «Mine valg»</a></div>
      </div>`;
}

// O1b (v2 principle 7, «Én bryter, ett sted»): while the «Mine valg» tab is
// open for this producer (flag + allowlist, the same check as
// the tab itself, plus the live claim the tab requires), «Ta imot besøk»
// (booking.enabled ↔ booking_live) and the profile pause (visibility.profile)
// are chosen there only. The portal then shows no booking checkbox and no
// pause card, and its old write paths (the save form's booking field, the
// update-profile API's booking_live, the pause/resume endpoints) change
// neither. Tab not open → the portal and those paths are exactly as before.
function mineValgOwnsBookingAndPause(providerId: string): boolean {
  try {
    return gardssalgOwnerFeaturesTabOpen(providerId) && isGardssalgProviderClaimed(providerId);
  } catch {
    return false;
  }
}

/** The owner's own pause applies only to a visible or owner-paused profile (removed / quality-hidden are not the owner's switch). */
function ownerControlsVisibility(state: OwnedVisibilityState): boolean {
  return state === "visible" || state === "owner_pause";
}

/** Pointer that replaces the pause card while «Mine valg» owns booking and the pause. */
function mineValgMovedCardHtml(slug: string): string {
  const valg = `/kategori/gardssalg/eier/${encodeURIComponent(slug)}/valg`;
  return `<div class="gc-card" data-moved-to-mine-valg="1">
        <h2>Besøk og pause</h2>
        <p>Om du tar imot besøk, og pause av profilen, velger du nå i «Mine valg».</p>
        <div class="gc-form-actions">
          <a href="${valg}#gruppe-booking" class="gc-btn gc-btn-secondary">Gå til besøk i «Mine valg»</a>
          <a href="${valg}#gruppe-visibility" class="gc-btn gc-btn-secondary">Gå til pause i «Mine valg»</a>
        </div>
      </div>`;
}

// ─────────────────────────────────────────────────────────────────
// POST /kategori/gardssalg/eier/:providerSlug/save — no-JS fallback for the
// portal form (forwards to the JSON update-profile endpoint with the
// session's Bearer token, mirrors owner-portal.ts's /save route).
// ─────────────────────────────────────────────────────────────────
router.post(
  "/kategori/gardssalg/eier/:providerSlug/save",
  generalLimiter,
  express.urlencoded({ extended: false }),
  (req: Request, res: Response) => {
    const slug = String((req.params as any).providerSlug || "");
    const provider = getClaimProviderBySlug(slug);
    const base = `/kategori/gardssalg/eier/${encodeURIComponent(slug)}/portal`;
    if (!provider) return res.status(404).send(notFoundPage());

    const session = sessionFromRequest(req);
    if (!session.valid || session.providerId !== provider.id) {
      return res.redirect(303, `/kategori/gardssalg/eier/${encodeURIComponent(slug)}`);
    }

    const b = req.body || {};
    // A manual-locked row sends only the booking switch (its content fields
    // are disabled in the form, so they never reach this body anyway).
    const payload: Record<string, unknown> = provider.content_source === "manual"
      ? {}
      : {
          about_text: b.field_about_text,
          visit_text: b.field_visit_text,
          opening_hours_text: b.field_opening_hours_text,
          products: String(b.field_products || "").split(",").map((s: string) => s.trim()).filter(Boolean),
          hjemmeside: b.field_hjemmeside,
        };
    // O1b: with «Mine valg» open, a posted booking field is ignored (booking_live unchanged).
    if (!mineValgOwnsBookingAndPause(provider.id)) payload.booking_live = b.field_booking_live ? 1 : 0;
    const outcome = updateClaimedProviderProfile(provider.id, payload);
    if (!outcome.ok && outcome.error === "booking_blocked") return res.redirect(303, `${base}?status=booking_blocked`);
    if (!outcome.ok) return res.redirect(303, `${base}?status=error`);
    return res.redirect(303, `${base}?status=saved`);
  },
);

// ─────────────────────────────────────────────────────────────────
// The owner changes the address — dev-request 2026-11-26-opplevagent-eier-
// endrer-adresse-selv (slookisen/A2A), slice 1. Behind
// GARDSSALG_OWNER_ADDRESS_EDIT_ENABLED (off | pilot | 1, default off;
// services/gardssalg-owner-address.ts):
//   flag off for the producer → no card on the portal, and both POST routes
//   fall through (next('route') → 404), nothing read or written.
// Then, before anything is written: the producer row (404); the owner
// session (401 / the login page); the session is this producer's (403); a
// live claim (403); the same-origin write check (isCrossSiteWrite, 403); a
// per-session cap on saves (each save is one map lookup; 429 / «for mange»).
// The save itself (saveGardssalgOwnerAddress): the address-unit rules and
// the map lookup of the CS address writing, then the one-unit writer with
// the owner-portal context — adresse, postnummer, poststed, lat, lon
// together or not at all, with the owner as the source. The owner lock for
// every other writer is unchanged.
//   POST /kategori/gardssalg/eier/:providerSlug/adresse              form, 303 back to the card
//   POST /api/opplevelser/gardssalg-claim/:providerId/update-address  JSON
// ─────────────────────────────────────────────────────────────────

/** Saves per session token per minute (each one is a map lookup). */
export const GARDSSALG_OWNER_ADDRESS_SAVES_PER_MINUTE = 10;
const ownerAddressCap = new SlidingWindowCap(GARDSSALG_OWNER_ADDRESS_SAVES_PER_MINUTE, 60 * 1000);

export function __resetGardssalgOwnerAddressRateLimitForTesting(): void {
  ownerAddressCap.reset();
}

const OWNER_ADDRESS_ERRORS: readonly OwnerAddressError[] = [
  "gate_mangler", "gate_for_lang", "gate_ugyldig", "postnummer_ugyldig", "postnummer_ukjent", "poststed_mangler",
  "poststed_ugyldig", "poststed_passer_ikke", "postboks", "adresse_ugyldig", "kartoppslag_feilet", "laast", "ikke_tilgang", "feil",
];

/** The address card is on for this producer: the flag (mode / allowlist), the owner's switch and a live claim. Never throws. */
function ownerAddressEditOpen(providerId: string): boolean {
  try {
    return gardssalgOwnerAddressEditOpenFor(providerId) && isGardssalgProviderClaimed(providerId);
  } catch {
    return false;
  }
}

function ownerAddressCapHit(token: string): boolean {
  const key = crypto.createHash("sha256").update(token).digest("hex");
  if (ownerAddressCap.isOver(key)) return true;
  ownerAddressCap.record(key);
  return false;
}

function claimSessionEmail(token: string | undefined): string | null {
  if (!token) return null;
  try {
    const r = getVerticalDb("experiences").prepare(`SELECT email FROM gardssalg_claims WHERE token = ?`).get(token) as { email: string | null } | undefined;
    return r?.email ?? null;
  } catch {
    return null;
  }
}

/** The message for the card from the 303's query (`adresse=<code>`, `pn=` for the register words). */
function ownerAddressNotice(q: Record<string, unknown>): { ok: boolean; text: string } | null {
  const code = typeof q.adresse === "string" ? q.adresse : "";
  if (!code) return null;
  if (code === "lagret") return { ok: true, text: ownerAddressMessage({ ok: true, changed: true, address: { adresse: "", postnummer: "", poststed: "" } }, CLAIM_MANUAL_FALLBACK_EMAIL) };
  if (code === "uendret") return { ok: true, text: ownerAddressMessage({ ok: true, changed: false, address: { adresse: "", postnummer: "", poststed: "" } }, CLAIM_MANUAL_FALLBACK_EMAIL) };
  if (code === "for_mange") return { ok: false, text: "For mange forsøk på kort tid. Vent et minutt og prøv igjen. Ingenting er lagret." };
  if (!(OWNER_ADDRESS_ERRORS as readonly string[]).includes(code)) return null;
  const pn = typeof q.pn === "string" && /^\d{4}$/.test(q.pn) ? q.pn : undefined;
  const register = pn && code === "poststed_passer_ikke" ? poststedForPostnummer(pn) ?? undefined : undefined;
  return { ok: false, text: ownerAddressMessage({ ok: false, error: code as OwnerAddressError, postnummer: pn, registerPoststed: register }, CLAIM_MANUAL_FALLBACK_EMAIL) };
}

/** The «Adresse» card on the portal; "" (the portal exactly as before) while the flag is off for the producer. */
function ownerAddressCardHtml(slug: string, provider: ClaimProviderRow, q: Record<string, unknown>): string {
  if (!ownerAddressEditOpen(provider.id)) return "";
  const p = (getVerticalDb("experiences")
    .prepare(`SELECT adresse, postnummer, poststed FROM experience_providers WHERE id = ?`)
    .get(provider.id) as { adresse: string | null; postnummer: string | null; poststed: string | null } | undefined)
    ?? { adresse: null, postnummer: null, poststed: null };
  const locked = provider.content_source === "manual";
  const notice = ownerAddressNotice(q);
  // After a refused save the form shows what the owner wrote (`g`/`pn`/`ps`), not the stored address.
  const back = notice && !notice.ok;
  const val = (k: string, stored: string | null | undefined, max: number) =>
    escapeHtml((back && typeof q[k] === "string" ? String(q[k]) : String(stored ?? "")).slice(0, max));
  const dis = locked ? " disabled" : "";
  const alert = notice
    ? `<div class="gc-alert ${notice.ok ? "gc-alert-ok" : "gc-alert-error"}" role="${notice.ok ? "status" : "alert"}">${escapeHtml(notice.text)}</div>`
    : "";
  return `
      <div class="gc-card" id="adresse" data-owner-address="1">
        <h2>Adresse</h2>
        <p>Adressen vises på profilen din og bestemmer hvor du står på kartet. Når du lagrer, slår vi opp det nye stedet på kartet. Finner vi det ikke, lagres ingenting.</p>
        ${alert}${locked ? `<div class="gc-alert gc-alert-error" role="alert">Adressen er låst av Opplevagent-support. Skriv til ${CLAIM_MANUAL_FALLBACK_EMAIL} for å endre den.</div>` : ""}
        <form id="gc-address-form" method="post" action="/kategori/gardssalg/eier/${encodeURIComponent(slug)}/adresse" novalidate>
          <div class="gc-field">
            <label for="f-gate">Gateadresse</label>
            <input id="f-gate" name="gate" type="text" autocomplete="address-line1" maxlength="${OWNER_ADDRESS_STREET_MAX}" value="${val("g", p.adresse, OWNER_ADDRESS_STREET_MAX)}"${dis}>
            <div class="gc-hint">Gatenavn og nummer, for eksempel «Gardsvegen 12».</div>
          </div>
          <div class="gc-field">
            <label for="f-postnummer">Postnummer</label>
            <input id="f-postnummer" name="postnummer" type="text" inputmode="numeric" autocomplete="postal-code" maxlength="4" value="${val("pn", p.postnummer, 4)}"${dis}>
          </div>
          <div class="gc-field">
            <label for="f-poststed">Poststed</label>
            <input id="f-poststed" name="poststed" type="text" autocomplete="address-level2" maxlength="${OWNER_ADDRESS_POSTSTED_MAX}" value="${val("ps", p.poststed, OWNER_ADDRESS_POSTSTED_MAX)}"${dis}>
          </div>
          <div class="gc-form-actions">
            <button type="submit" class="gc-btn gc-btn-primary"${dis}>Lagre adressen</button>
          </div>
        </form>
      </div>`;
}

const ownerAddressFlagGate = (req: Request, _res: Response, next: (arg?: unknown) => void) => {
  // Flag off for the producer, or the owner switched contact.address_edit
  // off in «Mine valg» (slice 2): the route does not exist (falls through
  // exactly as before, 404), nothing read or written.
  const id = String((req.params as any).providerId || "") || (getClaimProviderBySlug(String((req.params as any).providerSlug || ""))?.id ?? "");
  return gardssalgOwnerAddressEditOpenFor(id) ? next() : next("route");
};

router.post(
  "/kategori/gardssalg/eier/:providerSlug/adresse",
  generalLimiter,
  ownerAddressFlagGate,
  express.urlencoded({ extended: false }),
  async (req: Request, res: Response) => {
    res.setHeader("Cache-Control", "no-store");
    const slug = String((req.params as any).providerSlug || "");
    const base = `/kategori/gardssalg/eier/${encodeURIComponent(slug)}/portal`;
    try {
      const provider = getClaimProviderBySlug(slug);
      if (!provider) return res.status(404).send(notFoundPage());
      const session = sessionFromRequest(req);
      if (!session.valid || !session.token) return res.redirect(303, `/kategori/gardssalg/eier/${encodeURIComponent(slug)}`);
      if (session.providerId !== provider.id || !isGardssalgProviderClaimed(provider.id)) {
        return res.status(403).send(shell("Ingen tilgang", `<div class="gc-card"><h1>Ingen tilgang</h1><p>Du har ikke tilgang til denne produsenten.</p></div>`));
      }
      if (isCrossSiteWrite(req)) {
        return res.status(403).send(shell(WRITE_GUARD_REFUSED_TITLE, `<div class="gc-card">${writeGuardRefusedBody({
          contact: WRITE_GUARD_CONTACT_OPPLEVAGENT, backHref: base, backLabel: "Tilbake til eiersiden",
        })}</div>`));
      }
      const b = (req.body && typeof req.body === "object" ? req.body : {}) as Record<string, unknown>;
      const keep = (o: OwnerAddressOutcome) => {
        const pn = typeof b.postnummer === "string" ? b.postnummer.slice(0, 4) : "";
        const q = new URLSearchParams({ adresse: o.ok ? (o.changed ? "lagret" : "uendret") : o.error });
        if (!o.ok) {
          q.set("g", typeof b.gate === "string" ? b.gate.slice(0, OWNER_ADDRESS_STREET_MAX) : "");
          q.set("pn", pn);
          q.set("ps", typeof b.poststed === "string" ? b.poststed.slice(0, OWNER_ADDRESS_POSTSTED_MAX) : "");
        }
        return res.redirect(303, `${base}?${q.toString()}#adresse`);
      };
      if (ownerAddressCapHit(session.token)) return res.redirect(303, `${base}?adresse=for_mange#adresse`);
      const out = await saveGardssalgOwnerAddress(
        provider.id,
        { street: b.gate, postnummer: b.postnummer, poststed: b.poststed },
        { sessionToken: session.token, actorDetail: claimSessionEmail(session.token) },
      );
      return keep(out);
    } catch (err) {
      console.error("[gardssalg-claim] POST adresse error:", err);
      return res.redirect(303, `${base}?adresse=feil#adresse`);
    }
  },
);

router.post(
  "/api/opplevelser/gardssalg-claim/:providerId/update-address",
  generalLimiter,
  ownerAddressFlagGate,
  express.json(),
  async (req: Request, res: Response) => {
    res.setHeader("Cache-Control", "no-store");
    const { providerId } = req.params as any;
    try {
      const session = sessionFromRequest(req);
      if (!session.valid || !session.token) return res.status(401).json({ success: false, error: "session_invalid", message: "Din sesjon er utløpt. Logg inn på nytt." });
      if (session.providerId !== providerId) return res.status(403).json({ success: false, error: "forbidden", message: "Du har ikke tilgang til denne produsenten." });
      if (!getClaimProviderById(providerId)) return res.status(404).json({ success: false, error: "provider_not_found" });
      if (!isGardssalgProviderClaimed(providerId)) return res.status(403).json({ success: false, error: "forbidden", message: "Du har ikke tilgang til denne produsenten." });
      if (isCrossSiteWrite(req)) return res.status(403).json({ success: false, error: "cross_site_write", message: "Endringen ble ikke lagret. Gå tilbake til eiersiden og prøv igjen." });
      if (ownerAddressCapHit(session.token)) {
        return res.status(429).json({ success: false, error: "too_many", message: "For mange forsøk på kort tid. Vent et minutt og prøv igjen. Ingenting er lagret." });
      }
      const b = (req.body && typeof req.body === "object" ? req.body : {}) as Record<string, unknown>;
      const out = await saveGardssalgOwnerAddress(
        providerId,
        { street: b.street, postnummer: b.postnummer, poststed: b.poststed },
        { sessionToken: session.token, actorDetail: claimSessionEmail(session.token) },
      );
      const message = ownerAddressMessage(out, CLAIM_MANUAL_FALLBACK_EMAIL);
      if (out.ok) return res.json({ success: true, changed: out.changed, address: out.address, message });
      const status = out.error === "laast" ? 409 : out.error === "ikke_tilgang" ? 403 : out.error === "kartoppslag_feilet" ? 422 : out.error === "feil" ? 500 : 400;
      return res.status(status).json({ success: false, error: out.error, message });
    } catch (err) {
      console.error("[gardssalg-claim] POST update-address error:", err);
      return res.status(500).json({ success: false, error: "feil", message: "Klarte ikke å lagre adressen. Prøv igjen." });
    }
  },
);

// ─────────────────────────────────────────────────────────────────
// Skive 5 of the self-registration dev-request (2026-11-01-opplevagent-
// drikkeprodusent-selvregistrering): the owner of an approved self-
// registered sole proprietorship (ENK) confirms the Brreg address is the
// visiting address. Until then no public surface shows the street address,
// postnummer or map point (services/gardssalg-enk-address.ts). The route
// exists only while GARDSSALG_SELF_REGISTER_ENABLED is on (off → next('route'),
// 404, nothing read or written); POST only. Same checks as the address POST
// above: the producer row (404), the owner session (login page), the
// session is this producer's and a live claim (403), the same-origin write
// check (isCrossSiteWrite, 403).
//   POST /kategori/gardssalg/eier/:providerSlug/besoksadresse   303 back to the card
// ─────────────────────────────────────────────────────────────────

export const GARDSSALG_OWNER_VISIT_ADDRESS_SUFFIX = "/besoksadresse";

/** The portal's «Besøksadresse» card: "" unless the flag is on and the row is a self-registered ENK whose address is hidden. Never throws. */
function ownerVisitAddressCardHtml(slug: string, providerId: string, q: Record<string, unknown>): string {
  try {
    if (!isGardssalgSelfRegisterEnabled()) return "";
    const row = getVerticalDb("experiences")
      .prepare(`SELECT adresse, postnummer, poststed, origin, organisasjonsform, visit_address_confirmed_at FROM experience_providers WHERE id = ?`)
      .get(providerId) as
      | { adresse: string | null; postnummer: string | null; poststed: string | null; origin: string | null; organisasjonsform: string | null; visit_address_confirmed_at: string | null }
      | undefined;
    if (!row) return "";
    const confirmedNow = q.besoksadresse === "bekreftet";
    const card = visitAddressConfirmCardHtml(row, {
      action: `/kategori/gardssalg/eier/${encodeURIComponent(slug)}${GARDSSALG_OWNER_VISIT_ADDRESS_SUFFIX}`,
      wrapClass: "gc-card",
      buttonClass: "gc-btn gc-btn-primary",
      showConfirmed: confirmedNow,
    });
    if (!card) return "";
    const notice = q.besoksadresse === "feil"
      ? `<div class="gc-alert gc-alert-error" role="alert">Klarte ikke å bekrefte adressen. Prøv igjen.</div>`
      : confirmedNow
      ? `<div class="gc-alert gc-alert-ok" role="status">Takk! Adressen er bekreftet og vises nå på profilen.</div>`
      : "";
    return notice ? card.replace("<h2>Besøksadresse</h2>", `<h2>Besøksadresse</h2>${notice}`) : card;
  } catch {
    return "";
  }
}

router.post(
  `/kategori/gardssalg/eier/:providerSlug${GARDSSALG_OWNER_VISIT_ADDRESS_SUFFIX}`,
  generalLimiter,
  (_req: Request, _res: Response, next: (arg?: unknown) => void) => (isGardssalgSelfRegisterEnabled() ? next() : next("route")),
  express.urlencoded({ extended: false, limit: "4kb" }),
  (req: Request, res: Response) => {
    res.setHeader("Cache-Control", "no-store");
    const slug = String((req.params as any).providerSlug || "");
    const base = `/kategori/gardssalg/eier/${encodeURIComponent(slug)}/portal`;
    try {
      const provider = getClaimProviderBySlug(slug);
      if (!provider) return res.status(404).send(notFoundPage());
      const session = sessionFromRequest(req);
      if (!session.valid || !session.token) return res.redirect(303, `/kategori/gardssalg/eier/${encodeURIComponent(slug)}`);
      if (session.providerId !== provider.id || !isGardssalgProviderClaimed(provider.id)) {
        return res.status(403).send(shell("Ingen tilgang", `<div class="gc-card"><h1>Ingen tilgang</h1><p>Du har ikke tilgang til denne produsenten.</p></div>`));
      }
      if (isCrossSiteWrite(req)) {
        return res.status(403).send(shell(WRITE_GUARD_REFUSED_TITLE, `<div class="gc-card">${writeGuardRefusedBody({
          contact: WRITE_GUARD_CONTACT_OPPLEVAGENT, backHref: base, backLabel: "Tilbake til eiersiden",
        })}</div>`));
      }
      const out = confirmGardssalgVisitAddress(provider.id, "owner");
      if (!out.ok) return res.redirect(303, `${base}?besoksadresse=feil#besoksadresse`);
      return res.redirect(303, `${base}?besoksadresse=bekreftet#besoksadresse`);
    } catch (err) {
      console.error("[gardssalg-claim] POST besoksadresse error:", err);
      return res.redirect(303, `${base}?besoksadresse=feil#besoksadresse`);
    }
  },
);

// ─────────────────────────────────────────────────────────────────
// POST /kategori/gardssalg/eier/:providerSlug/release-field — «gi tilbake»
// (G1 pkt 2, dev-request 2026-10-22-opplevagent-mine-valg-gardssalg). The
// owner lets Opplevagent update one field again: removes the owner lock and
// logs it (releaseClaimedProviderFieldLock). Posted by the per-field button
// in the portal (its own #gc-release-form), so it works with and without JS.
// ─────────────────────────────────────────────────────────────────
router.post(
  "/kategori/gardssalg/eier/:providerSlug/release-field",
  generalLimiter,
  express.urlencoded({ extended: false }),
  (req: Request, res: Response) => {
    const slug = String((req.params as any).providerSlug || "");
    const provider = getClaimProviderBySlug(slug);
    const base = `/kategori/gardssalg/eier/${encodeURIComponent(slug)}/portal`;
    if (!provider) return res.status(404).send(notFoundPage());

    const session = sessionFromRequest(req);
    if (!session.valid || session.providerId !== provider.id) {
      return res.redirect(303, `/kategori/gardssalg/eier/${encodeURIComponent(slug)}`);
    }
    const field = String((req.body || {}).release_field || "");
    const outcome = releaseClaimedProviderFieldLock(provider.id, field);
    return res.redirect(303, `${base}?status=${outcome.ok ? "released" : "release_error"}`);
  },
);

// ─────────────────────────────────────────────────────────────────
// Synlighet (G1 pkt 4, dev-request 2026-10-22-opplevagent-mine-valg-gardssalg):
// tre tilstander — eierens pause (skjult, ingen sperre, eieren kan slå på
// igjen), «fjern» (skjult + sperret, bare Opplevagent kan oppheve) og
// kvalitetsskjul (admin). Pause/gjenoppta krever eier-sesjon for raden på
// hvert kall; selve tilstandsendringen ligger i services/gardssalg-claim.ts.
// ─────────────────────────────────────────────────────────────────
function visibilityCardHtml(slug: string, state: OwnedVisibilityState): string {
  const base = `/kategori/gardssalg/eier/${encodeURIComponent(slug)}`;
  let text: string;
  let action = "";
  if (state === "visible") {
    text = "Profilen din er synlig.";
    action = `<form method="post" action="${base}/pause"><button type="submit" class="gc-btn gc-btn-secondary">Sett profilen på pause</button></form>` +
      `<p style="font-size:0.82rem;color:#737373;">Mens profilen er på pause vises den ikke offentlig. Du kan slå den på igjen når som helst.</p>`;
  } else if (state === "owner_pause") {
    text = "Profilen din er på pause og vises ikke offentlig.";
    action = `<form method="post" action="${base}/resume"><button type="submit" class="gc-btn gc-btn-primary">Gjør profilen synlig igjen</button></form>`;
  } else if (state === "removed") {
    text = "Profilen er fjernet etter ditt ønske. Den vises ikke offentlig.";
    action = `<p style="font-size:0.82rem;color:#737373;">Kontakt ${CLAIM_MANUAL_FALLBACK_EMAIL} hvis du vil ha den tilbake.</p>`;
  } else {
    text = "Profilen er skjult av Opplevagent.";
    action = `<p style="font-size:0.82rem;color:#737373;">Kontakt ${CLAIM_MANUAL_FALLBACK_EMAIL} for å høre hvorfor.</p>`;
  }
  return `<div class="gc-card" data-visibility-state="${state}"><h2>Synlighet</h2><p>${text}</p>${action}</div>`;
}

const VISIBILITY_ERROR_MESSAGES: Record<string, string> = {
  removed: "Profilen er fjernet etter ditt ønske og kan ikke gjøres synlig herfra.",
  quality_hidden: "Profilen er skjult av Opplevagent og kan ikke gjøres synlig herfra.",
};

function visibilityJson(res: Response, outcome: OwnerVisibilityOutcome) {
  if (outcome.ok) return res.json({ success: true, state: outcome.state, changed: outcome.changed });
  if (outcome.error === "provider_not_found") return res.status(404).json({ success: false, error: outcome.error });
  if (outcome.error === "not_owner") return res.status(403).json({ success: false, error: "forbidden" });
  return res.status(409).json({ success: false, error: outcome.error, message: VISIBILITY_ERROR_MESSAGES[outcome.error] });
}

for (const action of ["pause", "resume"] as const) {
  const run = (providerId: string) => (action === "pause" ? pauseOwnedProvider(providerId) : resumeOwnedProvider(providerId));

  // JSON: 401 no session / 403 other producer / 409 refused (norsk melding).
  router.post(
    `/api/opplevelser/gardssalg-claim/:providerId/${action}`,
    generalLimiter,
    (req: Request, res: Response) => {
    const { providerId } = req.params as any;
    const session = sessionFromRequest(req);
    if (!session.valid) return res.status(401).json({ success: false, error: "session_invalid" });
    if (session.providerId !== providerId) return res.status(403).json({ success: false, error: "forbidden" });
    if (mineValgOwnsBookingAndPause(providerId)) {
      return res.status(409).json({ success: false, error: "managed_in_mine_valg", message: "Pause av profilen velger du nå i «Mine valg»." });
    }
    return visibilityJson(res, run(providerId));
    },
  );

  // No-JS form on the portal.
  router.post(
    `/kategori/gardssalg/eier/:providerSlug/${action}`,
    generalLimiter,
    (req: Request, res: Response) => {
    const slug = String((req.params as any).providerSlug || "");
    const provider = getClaimProviderBySlug(slug);
    const base = `/kategori/gardssalg/eier/${encodeURIComponent(slug)}/portal`;
    if (!provider) return res.status(404).send(notFoundPage());
    const session = sessionFromRequest(req);
    if (!session.valid || session.providerId !== provider.id) {
      return res.redirect(303, `/kategori/gardssalg/eier/${encodeURIComponent(slug)}`);
    }
    if (mineValgOwnsBookingAndPause(provider.id)) return res.redirect(303, `${base}?status=managed_in_mine_valg`);
    const outcome = run(provider.id);
    return res.redirect(303, `${base}?status=${outcome.ok ? (action === "pause" ? "paused" : "resumed") : "visibility_error"}`);
  });
}

// ─────────────────────────────────────────────────────────────────
// POST /kategori/gardssalg/eier/:providerSlug/logout — real revoke (see
// module doc) + clear cookie.
// ─────────────────────────────────────────────────────────────────
router.post("/kategori/gardssalg/eier/:providerSlug/logout", generalLimiter, (req: Request, res: Response) => {
  const slug = String((req.params as any).providerSlug || "");
  const cookieToken = readSessionCookie(req);
  if (cookieToken) revokeClaimToken(cookieToken);
  res.clearCookie(GARDSSALG_OWNER_SESSION_COOKIE, { path: "/", httpOnly: true, secure: true, sameSite: "lax" });
  return res.redirect(303, `/kategori/gardssalg/produsent/${encodeURIComponent(slug)}`);
});

// ─────────────────────────────────────────────────────────────────
// JSON API — session-gated (mirrors RFB's GET/POST /api/agents/:id/* shape).
// ─────────────────────────────────────────────────────────────────

router.get("/api/opplevelser/gardssalg-claim/:providerId/profile", generalLimiter, (req: Request, res: Response) => {
  const { providerId } = req.params as any;
  const session = sessionFromRequest(req);
  if (!session.valid) return res.status(401).json({ success: false, error: "session_invalid" });
  if (session.providerId !== providerId) return res.status(403).json({ success: false, error: "forbidden" });

  const provider = getClaimProviderById(providerId);
  if (!provider) return res.status(404).json({ success: false, error: "provider_not_found" });

  let products: string[] = [];
  try { const p = JSON.parse(provider.products || "[]"); if (Array.isArray(p)) products = p; } catch { /* ignore */ }
  const locked = provider.content_source === "manual";
  const bookingBlock = portalBookingBlock(provider);

  return res.json({
    success: true,
    provider: { id: provider.id, navn: provider.navn, slug: provider.slug },
    editable: !locked,
    // G1 item 3: the booking switch has its own state, independent of the
    // content lock. stopped_by_opplevagent = admin brake (owner cannot
    // switch it back on); reason = the operator's note, if any.
    booking: {
      can_enable: provider.booking_live === 1 || !bookingBlock,
      blocked_reason: bookingBlock ? bookingBlock.reason : null,
      stopped_by_opplevagent: bookingBlock?.reason === "admin_brake",
      stop_reason: bookingBlock?.reason === "admin_brake" ? bookingBlock.note : null,
      message: bookingBlock ? bookingBlock.message : null,
    },
    // G1 pkt 2: fields the owner has locked (and can give back).
    owner_locked_fields: CLAIM_RELEASABLE_FIELDS.filter((f) => Object.prototype.hasOwnProperty.call(getClaimOwnerLocks(provider), f)),
    fields: {
      about_text: provider.about_text,
      visit_text: provider.visit_text,
      opening_hours_text: provider.opening_hours_text,
      products,
      hjemmeside: provider.hjemmeside,
      booking_live: !!provider.booking_live,
    },
  });
});

router.post("/api/opplevelser/gardssalg-claim/:providerId/update-profile", generalLimiter, express.json(), (req: Request, res: Response) => {
  const { providerId } = req.params as any;
  const session = sessionFromRequest(req);
  if (!session.valid) return res.status(401).json({ success: false, error: "session_invalid" });
  if (session.providerId !== providerId) return res.status(403).json({ success: false, error: "forbidden" });

  const body: Record<string, unknown> = {};
  for (const f of CLAIM_EDITABLE_FIELDS) if (f in (req.body || {})) body[f] = (req.body as any)[f];
  // O1b: with «Mine valg» open, booking_live is chosen there only; a posted value is ignored.
  let ignoredFields: string[] | null = null;
  if ("booking_live" in body && mineValgOwnsBookingAndPause(providerId)) {
    delete body.booking_live;
    ignoredFields = ["booking_live"];
  }

  const outcome = updateClaimedProviderProfile(providerId, body);
  if (!outcome.ok && outcome.error === "booking_blocked") {
    // 409 with the Norwegian reason; nothing was written (G1 item 3).
    return res.status(409).json({
      success: false,
      error: "booking_blocked",
      reason: outcome.block.reason,
      message: outcome.block.message,
      stop_reason: outcome.block.note,
    });
  }
  if (!outcome.ok) return res.status(404).json({ success: false, error: outcome.error });
  return res.json({
    success: true, updated_fields: outcome.updatedFields, skipped_fields: outcome.skippedFields,
    ...(ignoredFields ? { ignored_fields: ignoredFields, message: "Besøk velger du nå i «Mine valg»." } : {}),
  });
});

// G1 pkt 2: «gi tilbake» as JSON — {field} -> 200 {released} | 400 unknown_field
// | 409 locked_by_manual / locked_by_admin (norsk melding) | 404.
router.post("/api/opplevelser/gardssalg-claim/:providerId/release-field", generalLimiter, express.json(), (req: Request, res: Response) => {
  const { providerId } = req.params as any;
  const session = sessionFromRequest(req);
  if (!session.valid) return res.status(401).json({ success: false, error: "session_invalid" });
  if (session.providerId !== providerId) return res.status(403).json({ success: false, error: "forbidden" });

  const outcome = releaseClaimedProviderFieldLock(providerId, String((req.body || {}).field || ""));
  if (outcome.ok) return res.json({ success: true, field: outcome.field, released: outcome.released });
  if (outcome.error === "provider_not_found") return res.status(404).json({ success: false, error: outcome.error });
  if (outcome.error === "unknown_field") return res.status(400).json({ success: false, error: outcome.error });
  const message = outcome.error === "locked_by_admin"
    ? "Feltet er låst av Opplevagent-support og kan ikke gis tilbake herfra."
    : "Profilen er låst av Opplevagent-support.";
  return res.status(409).json({ success: false, error: outcome.error, message });
});

router.get("/api/opplevelser/gardssalg-claim/:providerId/stats", generalLimiter, (req: Request, res: Response) => {
  const { providerId } = req.params as any;
  const session = sessionFromRequest(req);
  if (!session.valid) return res.status(401).json({ success: false, error: "session_invalid" });
  if (session.providerId !== providerId) return res.status(403).json({ success: false, error: "forbidden" });

  const provider = getClaimProviderById(providerId);
  if (!provider) return res.status(404).json({ success: false, error: "provider_not_found" });

  const path = `/kategori/gardssalg/produsent/${provider.slug || ""}`;
  const stats = getGardssalgOwnerStats(path, providerId);
  res.setHeader("Cache-Control", "private, max-age=60");
  return res.json({ success: true, stats });
});

// ─────────────────────────────────────────────────────────────────
// GET /api/opplevelser/gardssalg-claim/:providerId/session-status —
// dev-request 2026-08-06-eier-ser-reserver-knapp-paa-egen-profil.
//
// The produsent profile page (src/routes/experiences-seo.ts) is a public,
// shared-cacheable response (`Cache-Control: public, max-age=300`) — its
// server-rendered HTML must stay byte-identical regardless of the
// request's Cookie header, or a CDN/proxy will serve one owner's
// personalized variant to a different visitor of the same cached URL
// (AC4 of that dev-request). So the "does the current viewer own THIS
// provider?" check can't happen in that route's own render at all — it
// happens here, in a separate, `no-store` JSON endpoint the page's own
// inline <script> calls client-side AFTER the (identically-cached) HTML
// has already loaded. This endpoint is deliberately request-scoped and
// per-visitor by design — the opposite cacheability contract of the page
// that calls it.
//
// Answers a plain boolean, nothing more: never reveals whether a session
// exists/is valid at all, and never reveals anything about some OTHER
// provider — only "does the CURRENT session (if any) own THIS providerId".
// Fails closed (isOwner:false) on any invalid/missing/errored session so a
// caller can never be shown the wrong owner affordance.
// ─────────────────────────────────────────────────────────────────
router.get("/api/opplevelser/gardssalg-claim/:providerId/session-status", generalLimiter, (req: Request, res: Response) => {
  // Set even on the error path below — this response varies per-visitor by
  // design and must never be cached, unlike the profile page that calls it.
  res.setHeader("Cache-Control", "no-store");
  const { providerId } = req.params as any;
  try {
    const session = sessionFromRequest(req);
    const isOwner = !!(session.valid && providerId && session.providerId === providerId);
    return res.json({ isOwner });
  } catch (err) {
    console.error("[gardssalg-claim] GET session-status error:", err);
    return res.json({ isOwner: false });
  }
});

// «Mine valg» for gårdssalg owners (O1a): the tab and its JSON API, behind
// OA_OWNER_FEATURES_ENABLED + the allowlist; the same shell and session.
router.use(createGardssalgOwnerFeaturesRouter({ shell, sessionFromRequest }));
router.use(createGardssalgOwnerMessagesRouter({ shell, sessionFromRequest }));

export default router;
export type { ClaimProviderRow };
