// ─── CS på serveren, S2: svarforslag, sendejobb og godkjenningskø ──────────
// dev-request 2026-11-10-cs-paa-serveren (slookisen/A2A), skive S2.
//
// The CS routine no longer sends. It writes a PROPOSAL for a thread; the server
// decides whether that proposal may go out on its own:
//
//   • createReplyProposal — stores the proposal. The recipient is NEVER taken
//     from the caller: it is the sender of the thread's latest human inbound
//     message, so a reply can only ever go back to whoever wrote to us.
//   • evaluateProposal — every gate a reply must pass, as data (no side
//     effects): known kind, linked change requests verified (S4), no claim of
//     a change in the text without a verified change behind it, platform
//     branding, mojibake / transliterated æøå, bounce/complaint, 24 h
//     duplicate, per-recipient and per-day reply quotas (separate from the
//     outreach cap), live transport.
//   • processProposal — evaluate, take a lease, send in the SAME thread
//     (In-Reply-To), record outbox + crm_messages + action, release. A
//     transport failure is retried (PROPOSAL_MAX_ATTEMPTS); a lease that
//     expires mid-send is NOT retried (the mail may have gone out) but marked
//     failed with «ukjent utfall» so the watchdog alerts.
//   • a proposal that fails a gate is never dropped: it becomes
//     `approval_needed` with the reason, shows in admin-CRM «Godkjenningskø»
//     and in «Trenger svar», and Daniel sends / edits / rejects it there.
//   • runCsAutosend — the per-minute worker (CS_AUTOSEND_ENABLED).
//
// CS replies made here go through crm_outbox (intent resend_send) and
// crm_messages like any reply. They never call executeCompose, so they never
// reserve OUTREACH_MAX_PER_DAY, and since a proposal requires an inbound
// message on its thread, the cold-outreach triggers (which skip any thread
// with an inbound message) never log them to outreach_sent_log.

import { randomUUID } from "crypto";
import { getDb } from "../database/init";
import { threadingHeadersFor } from "./provider-message-id";
import { crmService, isCrmVertical, CrmVertical } from "./crm-service";
import { crmFromHeader, resolveCrmIdentity, lintOutboundBodyForForeignBranding } from "./crm-platform-identity";
import { emailService, GARDSSALG_OUTREACH_FROM_NAME } from "./email-service";
import { plainTextToEmailHtml } from "../utils/plain-text-to-html";
import { containsMojibake } from "./search-enrich";
import { classifyForwardCopy, forwardCopyMarker, forwardOriginalSender, forwardSuffix, inboundLogAutomatedKind, isOurPlatformAddress, readInboundHeaders } from "./cs-inbound";
import { recordRun } from "./run-ledger";
import { EnvelopeBuilder } from "../types/run-envelope";
import { marketplaceRegistry } from "./marketplace-registry";
import { hasProducerPage, isProfileOwnerHidden } from "./agent-visibility";
import { isValidRfbProfileUrl } from "./rfb-outreach-template";
import { notRemovedSql } from "./removed-products";

export const CS_AUTOSEND_FLAG = "CS_AUTOSEND_ENABLED";
export function csAutosendEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const v = env[CS_AUTOSEND_FLAG];
  return v === "1" || v === "true";
}

export const REPLY_KINDS = [
  "takk",
  "rettelse_bekreftet",
  "faq",
  "fjern_steg1",
  "fjern_beholdes",
  "fjernet",
  "eierkrav_info",
  "kontakt_kvittering",
  "kjoper_svar",
  "annet",
] as const;
export type ReplyKind = (typeof REPLY_KINDS)[number];
export function isReplyKind(k: unknown): k is ReplyKind {
  return typeof k === "string" && (REPLY_KINDS as readonly string[]).includes(k);
}

/** Kinds the worker may send without Daniel. `annet` always goes to the approval queue. Override: CS_AUTOSEND_KINDS (comma list). */
export const DEFAULT_AUTOSEND_KINDS: readonly ReplyKind[] = REPLY_KINDS.filter((k) => k !== "annet");
export function autosendKinds(env: NodeJS.ProcessEnv = process.env): ReplyKind[] {
  const raw = (env.CS_AUTOSEND_KINDS ?? "").trim();
  if (!raw) return [...DEFAULT_AUTOSEND_KINDS];
  // `annet` is never an auto-send kind, whatever the override lists.
  return raw
    .split(",")
    .map((s) => s.trim())
    .filter((s): s is ReplyKind => isReplyKind(s) && s !== "annet");
}

/**
 * «kjoper_svar» — an answer to a buyer («where can I buy X»). It goes out on
 * its own only when CS_AUTOSEND_ENABLED is on AND this flag is on (default
 * OFF, set by Daniel). Listing it in CS_AUTOSEND_KINDS is not enough.
 */
export const BUYER_REPLY_KIND: ReplyKind = "kjoper_svar";
export const CS_KJOPER_SVAR_AUTOSEND_FLAG = "CS_KJOPER_SVAR_AUTOSEND_ENABLED";
export function csKjoperSvarAutosendEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const v = env[CS_KJOPER_SVAR_AUTOSEND_FLAG];
  return v === "1" || v === "true";
}
/**
 * «Good answer» declaration the CS routine writes in a kjoper_svar proposal's
 * `evidence` (JSON): `{ "kjoper_svar": { "tema": "vare" | "side" | "bestilling", "alle_deler_besvart": true } }`.
 * Missing, malformed or unparseable → the proposal is never sent automatically.
 */
export const KJOPER_SVAR_TEMAER = ["vare", "side", "bestilling"] as const;
export type KjoperSvarTema = (typeof KJOPER_SVAR_TEMAER)[number];
export interface KjoperSvarErklaering {
  tema: KjoperSvarTema;
  alle_deler_besvart: true;
}
export function parseKjoperSvarErklaering(evidence: string | null | undefined): KjoperSvarErklaering | null {
  if (!evidence) return null;
  try {
    let parsed: unknown = JSON.parse(evidence);
    // A double-encoded declaration (a JSON string holding a JSON object) is accepted; anything else fails closed.
    if (typeof parsed === "string") parsed = JSON.parse(parsed);
    const e = (parsed as { kjoper_svar?: { tema?: unknown; alle_deler_besvart?: unknown } } | null)?.kjoper_svar;
    if (!e || typeof e !== "object") return null;
    if (e.alle_deler_besvart !== true) return null;
    if (typeof e.tema !== "string" || !(KJOPER_SVAR_TEMAER as readonly string[]).includes(e.tema)) return null;
    return { tema: e.tema as KjoperSvarTema, alle_deler_besvart: true };
  } catch {
    return null;
  }
}

const KJOPER_SVAR_FLAG_OFF_DETAIL = `${CS_KJOPER_SVAR_AUTOSEND_FLAG} er av — kjøpersvaret venter på Daniel`;

/** crm_threads.case_type for a thread that got a buyer answer (counted on its own). */
export const BUYER_CASE_TYPE = "kjoper";

function markBuyerCase(threadId: string): void {
  getDb().prepare(`UPDATE crm_threads SET case_type = ? WHERE id = ?`).run(BUYER_CASE_TYPE, threadId);
}

/** Kinds whose whole point is to confirm a change: they need at least one linked, verified change request. */
export const CHANGE_CONFIRMING_KINDS: readonly ReplyKind[] = ["rettelse_bekreftet", "fjernet"];

export const PROPOSAL_MAX_ATTEMPTS = 3;
/** Longer than the SMTP socket timeout (nodemailer default 10 min), so a slow send cannot outlive its lease. */
export const PROPOSAL_LEASE_MS = 15 * 60_000;
export const PROPOSAL_RETRY_BASE_MS = 2 * 60_000;
export const DUPLICATE_WINDOW_HOURS = 24;

function intEnv(env: NodeJS.ProcessEnv, name: string, dflt: number): number {
  const n = parseInt(String(env[name] ?? ""), 10);
  return Number.isFinite(n) && n > 0 ? n : dflt;
}
export function autosendMaxPerDay(env: NodeJS.ProcessEnv = process.env): number {
  return intEnv(env, "CS_AUTOSEND_MAX_PER_DAY", 40);
}
export function autosendMaxPerRecipientPerDay(env: NodeJS.ProcessEnv = process.env): number {
  return intEnv(env, "CS_AUTOSEND_MAX_PER_RECIPIENT_PER_DAY", 3);
}

export type ProposalStatus =
  | "pending" // waiting for the worker
  | "approval_needed" // stopped by a gate (or autosend off) — in the approval queue
  | "approved" // Daniel pressed Send — being sent
  | "sending" // leased by a sender
  | "sent"
  | "failed" // transport failed PROPOSAL_MAX_ATTEMPTS times, or outcome unknown
  | "rejected"
  | "superseded"; // a newer proposal or a reply already sent on the thread

export interface ProposalRow {
  id: string;
  thread_id: string;
  vertical: string;
  kind: string;
  to_email: string;
  subject: string;
  body_text: string;
  body_html: string | null;
  in_reply_to: string | null;
  answers_message_id: string | null;
  change_request_ids: string;
  evidence: string | null;
  created_by: string;
  status: ProposalStatus;
  block_reason: string | null;
  block_detail: string | null;
  attempts: number;
  lease_until: string | null;
  next_attempt_at: string | null;
  outbox_id: string | null;
  crm_message_id: string | null;
  smtp_message_id: string | null;
  last_error: string | null;
  decided_by: string | null;
  decided_at: string | null;
  decision_note: string | null;
  sent_at: string | null;
  sent_mode: string | null;
  created_at: string;
  updated_at: string;
}

// ─── Text checks ──────────────────────────────────────────────────────

/**
 * Norwegian written without æøå («paa», «naar», «ogsaa» …). The CS SKILL's P0
 * rule forbids it in visible text; a whole-word match on these spellings is
 * unambiguous (none is a Norwegian word in its own right).
 */
const TRANSLITERATED_RE = /(?<![\p{L}\p{N}])(paa|naar|ogsaa|faar|gaar|vaar|hilsner fra oss paa|tilbakemeldingen din paa)(?![\p{L}\p{N}])/iu;

export function findEncodingProblem(...texts: Array<string | null | undefined>): string | null {
  for (const t of texts) {
    if (!t) continue;
    if (containsMojibake(t)) return "mojibake";
    const m = TRANSLITERATED_RE.exec(t);
    if (m) return `æøå mangler («${m[1]}»)`;
  }
  return null;
}

/**
 * Does the text tell the recipient a change HAS been made? Used only on the
 * automatic path: such a claim needs a verified change request behind it.
 */
const CHANGE_CLAIM_RE =
  /(?<![\p{L}])(har|er|ble|blitt)\s+(nå\s+|na\s+|no\s+)?(fjernet|slettet|oppdatert|endret|rettet|korrigert|skjult|avpublisert|lagt inn|lagt til|byttet)(?![\p{L}])/iu;
export function claimsChange(text: string | null | undefined): boolean {
  return !!text && CHANGE_CLAIM_RE.test(text);
}

/** «Re: <original subject>» without stacking prefixes, original case kept. */
export function replySubject(s: string | null | undefined): string {
  let t = (s ?? "").replace(/\s+/g, " ").trim();
  const PREFIX = /^(((re|sv|aw|vs|fw|fwd|vb|wg|tr)\s*(\[\d+\])?\s*:)|\[innkommende\])\s*/i;
  for (let i = 0; i < 10 && PREFIX.test(t); i++) t = t.replace(PREFIX, "").trim();
  const f = forwardSuffix(t);
  if (f) t = t.slice(0, f.start).trim();
  return t ? `Re: ${t}` : "Re: din henvendelse";
}

function nowIso(now: Date): string {
  return now.toISOString();
}

function parseIdList(raw: string | null | undefined): string[] {
  try {
    const v = JSON.parse(raw ?? "[]");
    return Array.isArray(v) ? v.filter((x) => typeof x === "string" && x) : [];
  } catch {
    return [];
  }
}

// ─── Buyer-reply link check ───────────────────────────────────────────

/** The only non-profile link a buyer reply may carry: the site root (also as a bare mention, e.g. in a signature). */
const RFB_SITE_ROOTS = new Set(["https://rettfrabonden.com", "https://rettfrabonden.com/", "rettfrabonden.com", "rettfrabonden.com/"]);
const RFB_PROFILE_PREFIX = "https://rettfrabonden.com/produsent/";

/** Any «scheme://…» in text (http, https, ftp, …): every one is a link. */
const SCHEME_URL_RE = /(?<![A-Za-z0-9+.-])[A-Za-z][A-Za-z0-9+.-]*:\/\/[^\s<>"'`]+/g;
const WWW_URL_RE = /(?<![\p{L}\p{N}./@-])www\.[^\s<>"'`]+/giu;
/**
 * A bare domain a mail client may auto-link («gardx.no», «Evil.No», «evil.xyz/kjop»):
 * labels of 2+ letters/digits, an alphabetic TLD of 2–24, any case. Digits-only
 * endings («kl. 10.30») and one-letter labels («f.eks.», «bl.a.») never match.
 */
const BARE_DOMAIN_RE = /(?<![\p{L}\p{N}./@:-])(?:[\p{L}\p{N}-]{2,}\.)+\p{L}{2,24}(?:\/[^\s<>"'`]*)?(?![\p{L}\p{N}-])/gu;
/** Norwegian abbreviations that look like a bare domain. */
const NOT_A_DOMAIN = new Set(["pr.stk", "pr.stykk", "pr.kg", "pr.liter", "pr.pk", "ca.kl"]);
/** Real e-mail addresses (only stripped AFTER scheme URLs are taken, so «https://x@evil.no» stays a link). */
const EMAIL_RE = /[\p{L}\p{N}._%+-]+@[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)+/gu;
/** HTML attributes that carry a URL. */
const URL_ATTR_RE = /\b(href|src|srcset|background)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi;
const TRAILING_PUNCT_RE = /[.,;:!?»”’'")\]]+$/;

function decodeHtmlEntities(s: string): string {
  return s
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(parseInt(d, 10)))
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&nbsp;/g, " ")
    .replace(/&aring;/g, "å").replace(/&Aring;/g, "Å")
    .replace(/&oslash;/g, "ø").replace(/&Oslash;/g, "Ø")
    .replace(/&aelig;/g, "æ").replace(/&AElig;/g, "Æ")
    .replace(/&amp;/g, "&");
}

/**
 * Every link in a reply: any «scheme://» URL, «www.» hosts and bare domains
 * a mail client may auto-link in the text and the HTML's visible text, and
 * every href / src / srcset / background value (any scheme, relative ones
 * included) in the HTML. Unique, in order of appearance.
 */
export function extractLinks(bodyText: string | null | undefined, bodyHtml?: string | null): string[] {
  const found: string[] = [];
  const push = (l: string) => {
    const c = l.replace(TRAILING_PUNCT_RE, "");
    if (c) found.push(c);
  };
  const scan = (raw: string) => {
    // Order matters: scheme URLs first (a «user@host» inside one must not be
    // mistaken for an e-mail address), then e-mail addresses are dropped, then
    // www and bare domains are looked for in what is left.
    for (const l of raw.match(SCHEME_URL_RE) ?? []) push(l);
    const rest1 = raw.replace(SCHEME_URL_RE, " ").replace(EMAIL_RE, " ");
    for (const l of rest1.match(WWW_URL_RE) ?? []) push(l);
    const rest2 = rest1.replace(WWW_URL_RE, " ");
    for (const l of rest2.match(BARE_DOMAIN_RE) ?? []) {
      if (!NOT_A_DOMAIN.has(l.replace(TRAILING_PUNCT_RE, "").toLowerCase())) push(l);
    }
  };
  if (bodyText) scan(bodyText);
  if (bodyHtml) {
    URL_ATTR_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = URL_ATTR_RE.exec(bodyHtml))) {
      const v = decodeHtmlEntities((m[2] ?? m[3] ?? m[4] ?? "").trim());
      if (m[1].toLowerCase() === "srcset") {
        for (const part of v.split(",")) {
          const u = part.trim().split(/\s+/)[0];
          if (u) found.push(u);
        }
      } else {
        found.push(v);
      }
    }
    scan(decodeHtmlEntities(bodyHtml.replace(/<[^>]*>/g, " ")));
  }
  return Array.from(new Set(found));
}

export interface LinkProblem {
  url: string;
  why: string;
}

function whyNotAllowed(url: string): string {
  if (url.startsWith("/")) return "ikke en full adresse";
  const hasScheme = /^[a-z][a-z0-9+.-]*:/i.test(url);
  // «https://rettfrabonden.com@evil.no/…»: the part before @ is a user name, the host is evil.no.
  const authority = url.replace(/^[a-z][a-z0-9+.-]*:\/\//i, "").split(/[/?#]/)[0];
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(url) && authority.includes("@")) return "brukernavn i adressen";
  let u: URL;
  try {
    u = new URL(hasScheme ? url : `https://${url}`);
  } catch {
    return "ugyldig adresse";
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") return "ikke en nettadresse";
  if (u.hostname !== "rettfrabonden.com") return u.hostname.endsWith("rettfrabonden.com") ? "bruk https://rettfrabonden.com/produsent/…" : "annet domene";
  if (!hasScheme || u.protocol !== "https:") return "bruk https://rettfrabonden.com/produsent/…";
  return "ikke en profilside på rettfrabonden.com";
}

/**
 * The buyer-reply link rule. A link may only be
 *   • the site root https://rettfrabonden.com (with or without «/»), or
 *   • a producer profile in its canonical form https://rettfrabonden.com/produsent/<slug>
 *     (isValidRfbProfileUrl: https, that exact host, [a-z0-9-] slug, no
 *     trailing slash, no query, no fragment),
 * (a bare «rettfrabonden.com» mention, e.g. in a signature, counts as the root;
 * any other bare or «www.» address is a link and fails),
 * and the profile must exist and be public: the slug resolves to an active
 * agent the way GET /produsent/:slug finds it (getAgentBySlugIncludingUmbrellas:
 * agents.is_active = 1, slugify(name)), that agent has a public page
 * (hasProducerPage: role/umbrella_type, is_vetted, catalog_hidden,
 * vertical_id = rfb, origin) and the owner has not paused or hidden it
 * (isProfileOwnerHidden). DB lookups only — never a network call.
 */
export function checkBuyerReplyLinks(bodyText: string | null | undefined, bodyHtml?: string | null): LinkProblem[] {
  const problems: LinkProblem[] = [];
  for (const url of extractLinks(bodyText, bodyHtml)) {
    if (RFB_SITE_ROOTS.has(url) || (!/^[a-z][a-z0-9+.-]*:/i.test(url) && RFB_SITE_ROOTS.has(url.toLowerCase()))) continue;
    if (!isValidRfbProfileUrl(url)) {
      problems.push({ url, why: whyNotAllowed(url) });
      continue;
    }
    const slug = url.slice(RFB_PROFILE_PREFIX.length);
    const agent = marketplaceRegistry.getAgentBySlugIncludingUmbrellas(slug);
    if (!agent) {
      problems.push({ url, why: "ukjent, inaktiv eller slettet profil" });
      continue;
    }
    const row = getDb()
      .prepare(`SELECT role, umbrella_type, is_vetted, catalog_hidden, vertical_id, origin FROM agents WHERE id = ?`)
      .get(agent.id) as Parameters<typeof hasProducerPage>[0];
    if (!hasProducerPage(row)) {
      problems.push({ url, why: "skjult profil" });
      continue;
    }
    if (isProfileOwnerHidden(getDb(), agent.id)) problems.push({ url, why: "profilen er satt på pause av eieren" });
  }
  return problems;
}

/** Names shorter than this are too generic to count as «the reply names the product». */
const MIN_PRODUCT_NAME_LEN = 3;

/**
 * Profiles the reply links to (the front page and other non-profile links are
 * skipped; checkBuyerReplyLinks has already vetted them). Unresolvable slugs
 * come back with agentId null.
 */
function linkedProfiles(bodyText: string | null | undefined, bodyHtml?: string | null): Array<{ url: string; agentId: string | null }> {
  const out: Array<{ url: string; agentId: string | null }> = [];
  for (const url of extractLinks(bodyText, bodyHtml)) {
    if (!isValidRfbProfileUrl(url)) continue;
    const agent = marketplaceRegistry.getAgentBySlugIncludingUmbrellas(url.slice(RFB_PROFILE_PREFIX.length));
    out.push({ url, agentId: agent?.id ?? null });
  }
  return out;
}

/** Does `textLower` name (case-insensitive) at least one product of the agent? */
function textNamesProductOf(agentId: string, text: string): boolean {
  const rows = getDb().prepare(`SELECT name FROM products WHERE agent_id = ? AND ${notRemovedSql()}`).all(agentId) as Array<{ name: string }>;
  return rows.some((r) => {
    const n = String(r.name ?? "").trim();
    if (n.length < MIN_PRODUCT_NAME_LEN) return false;
    // Whole-word, Unicode-aware match: «Ost» must not hit «post», inflected forms fail closed.
    return new RegExp(`(?<![\\p{L}\\p{N}])${n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\p{L}\\p{N}])`, "iu").test(text);
  });
}

/**
 * «Good answer» gate for an automatic kjoper_svar (after the link check):
 *  - the routine declared a theme and «all parts answered» in evidence;
 *  - every linked producer profile has a product the reply names;
 *  - theme «vare» needs at least one profile link. For «side» and «bestilling»
 *    a reply that links no profile (front page only) skips the product check,
 *    since how-the-site-works answers need no producer.
 * Returns null when the answer is good, else a Norwegian reason.
 */
export function kjoperSvarNotGoodReason(p: Pick<ProposalRow, "body_text" | "body_html" | "evidence">): string | null {
  const decl = parseKjoperSvarErklaering(p.evidence);
  if (!decl) return "erklæring mangler i evidence (tema og at alle deler av spørsmålet er besvart)";
  const profiles = linkedProfiles(p.body_text, p.body_html);
  if (profiles.length === 0) {
    return decl.tema === "vare" ? "temaet er «vare», men svaret lenker ikke til noen produsentprofil" : null;
  }
  // Match against the prose only: tags (and so href values), URLs and links are removed first,
  // since a profile slug is the farm name and would otherwise «name» a product by itself.
  let text = `${p.body_text ?? ""}\n${decodeHtmlEntities((p.body_html ?? "").replace(/<[^>]*>/g, " "))}`;
  for (const l of extractLinks(p.body_text, p.body_html).sort((a, b) => b.length - a.length)) text = text.split(l).join(" ");
  text = text.replace(SCHEME_URL_RE, " ").replace(WWW_URL_RE, " ");
  const missing = profiles.filter((l) => !l.agentId || !textNamesProductOf(l.agentId, text)).map((l) => l.url);
  if (missing.length > 0) return `svaret nevner ingen vare fra den lenkede profilen: ${missing.join(", ")}`;
  return null;
}

// ─── Thread facts ─────────────────────────────────────────────────────

export interface LatestInbound {
  message_id: string;
  from_email: string;
  subject: string | null;
  at: string;
  rfc_message_id: string | null;
}

/** The thread's latest inbound message from a person (auto-replies and bounces skipped). */
export function latestHumanInbound(threadId: string): LatestInbound | null {
  const db = getDb();
  const rows = db
    .prepare(
      `SELECT id, from_email, subject, COALESCE(sent_at, received_at) AS at, raw_metadata, body_text, body_html
         FROM crm_messages
        WHERE thread_id = ? AND direction = 'in'
          AND NOT (COALESCE(json_valid(raw_metadata), 0) = 1 AND COALESCE(json_extract(raw_metadata, '$.automated'), 0) = 1)
        ORDER BY COALESCE(julianday(sent_at), julianday(received_at)) DESC, rowid DESC
        LIMIT 20`,
    )
    .all(threadId) as Array<{ id: string; from_email: string; subject: string | null; at: string; raw_metadata: string | null; body_text: string | null; body_html: string | null }>;
  // Our own platform addresses (an internal note) are never «the person who
  // wrote». A kept Gmail copy of a forward (sent from our address) stands for
  // the original sender it names in «(fra … <addr>)» — unless that sender is
  // automated (a bounce, an auto-reply) or one of our own addresses.
  let row: (typeof rows)[number] | undefined;
  let fromEmail = "";
  for (const r of rows) {
    if (!r.from_email) continue;
    if (!isOurPlatformAddress(r.from_email)) {
      row = r;
      fromEmail = r.from_email;
      break;
    }
    const marker = forwardCopyMarker({ direction: "in", subject: r.subject, bodyText: r.body_text, bodyHtml: r.body_html });
    if (!marker) continue;
    // The server's own classification of that e-mail counts, as on /ingest.
    try {
      if (inboundLogAutomatedKind(marker)) continue;
    } catch {
      continue; // cannot tell → never pick a possibly automated sender
    }
    const orig = forwardOriginalSender(r.subject);
    if (!orig?.email || isOurPlatformAddress(orig.email)) continue;
    let meta: Record<string, unknown> = {};
    try {
      meta = JSON.parse(r.raw_metadata ?? "{}") ?? {};
    } catch {
      meta = {};
    }
    if (classifyForwardCopy({ subject: r.subject, fromEmail: r.from_email, headers: readInboundHeaders(meta) }).kind !== null) continue;
    row = r;
    fromEmail = orig.email;
    break;
  }
  if (!row) return null;
  let rfc: string | null = null;
  try {
    const meta = JSON.parse(row.raw_metadata ?? "{}");
    if (typeof meta?.rfc_message_id === "string" && meta.rfc_message_id) rfc = meta.rfc_message_id;
  } catch {
    // ignore
  }
  if (!rfc) {
    try {
      const log = db
        .prepare(
          `SELECT rfc_message_id FROM inbound_email_log
            WHERE crm_thread_id = ? AND LOWER(from_email) = LOWER(?) AND rfc_message_id IS NOT NULL
            ORDER BY received_at DESC LIMIT 1`,
        )
        .get(threadId, fromEmail) as { rfc_message_id: string } | undefined;
      if (log?.rfc_message_id) rfc = log.rfc_message_id;
    } catch {
      // inbound_email_log missing — reply still threads by subject
    }
  }
  return { message_id: row.id, from_email: fromEmail.trim().toLowerCase(), subject: row.subject, at: row.at, rfc_message_id: rfc };
}

interface LinkedChange {
  status: string;
  kind: string;
  thread_id: string | null;
  requester_email: string | null;
}
function changeRequestStatuses(ids: string[]): Map<string, LinkedChange> {
  const out = new Map<string, LinkedChange>();
  if (ids.length === 0) return out;
  try {
    const db = getDb();
    const stmt = db.prepare("SELECT status, kind, thread_id, requester_email FROM cs_change_requests WHERE id = ?");
    for (const id of ids) {
      const r = stmt.get(id) as LinkedChange | undefined;
      if (r) out.set(id, r);
    }
  } catch {
    // cs_change_requests not there yet (S4 not deployed) — every id counts as unverified
  }
  return out;
}

/** A linked change must belong to THIS conversation: same thread, or (no thread) the same person. */
function changeBelongsTo(c: LinkedChange, threadId: string, toEmail: string): boolean {
  if (c.thread_id) return c.thread_id === threadId;
  return (c.requester_email ?? "").trim().toLowerCase() === toEmail.trim().toLowerCase();
}

/** Change-request states that are still on their way (the reply waits for them). */
const CHANGE_IN_PROGRESS = new Set(["approval_needed", "queued", "executing", "executed", "hidden", "deleting"]);
/** How long a reply waits for its linked change before it goes to Daniel. */
export const CHANGE_WAIT_HOURS = 72;
export const CHANGE_WAIT_RECHECK_MS = 5 * 60_000;

// ─── Create ───────────────────────────────────────────────────────────

export interface CreateProposalInput {
  threadId: string;
  kind: ReplyKind;
  subject?: string | null;
  bodyText: string;
  bodyHtml?: string | null;
  changeRequestIds?: string[];
  evidence?: unknown;
  createdBy: "claude" | "daniel";
}

export type CreateProposalResult =
  | { ok: true; proposal: ProposalRow; superseded: string[] }
  | { ok: false; status: number; error: string; detail?: string };

export function createReplyProposal(input: CreateProposalInput, deps: { now?: Date; env?: NodeJS.ProcessEnv } = {}): CreateProposalResult {
  const now = deps.now ?? new Date();
  const env = deps.env ?? process.env;
  const db = getDb();
  const thread = db.prepare("SELECT id, subject, vertical_id, contact_id FROM crm_threads WHERE id = ?").get(input.threadId) as
    | { id: string; subject: string | null; vertical_id: string; contact_id: string }
    | undefined;
  if (!thread) return { ok: false, status: 404, error: "thread not found" };
  if (!isCrmVertical(thread.vertical_id)) {
    return { ok: false, status: 409, error: "thread has no valid vertical", detail: String(thread.vertical_id) };
  }
  const inbound = latestHumanInbound(thread.id);
  if (!inbound) {
    return {
      ok: false,
      status: 409,
      error: "no_inbound_message",
      detail: "a reply proposal answers a message from a person on this thread; this thread has none — use /compose for a new e-mail",
    };
  }
  // A linked change must belong to this conversation (or not exist yet).
  if (input.changeRequestIds?.length) {
    const st = changeRequestStatuses(input.changeRequestIds);
    const foreign = input.changeRequestIds.filter((cid) => st.has(cid) && !changeBelongsTo(st.get(cid)!, thread.id, inbound.from_email));
    if (foreign.length) return { ok: false, status: 409, error: "change_request_other_thread", detail: foreign.join(", ") };
  }
  const subject = (input.subject ?? "").trim() || replySubject(thread.subject ?? inbound.subject);
  const id = `rp-${randomUUID()}`;
  const ts = nowIso(now);
  const autosend = csAutosendEnabled(env);
  // A buyer answer with its own flag off goes straight to the queue (the worker would park it anyway).
  const buyerHeld = autosend && input.kind === BUYER_REPLY_KIND && !csKjoperSvarAutosendEnabled(env);
  const status: ProposalStatus = autosend && !buyerHeld ? "pending" : "approval_needed";
  const blockReason = !autosend ? "autosending_av" : buyerHeld ? "kjoper_svar_autosending_av" : null;
  const blockDetail = !autosend ? `${CS_AUTOSEND_FLAG} er av — forslaget venter på Daniel` : buyerHeld ? KJOPER_SVAR_FLAG_OFF_DETAIL : null;

  const superseded: string[] = [];
  const tx = db.transaction(() => {
    const older = db
      .prepare(`SELECT id, outbox_id FROM cs_reply_proposals WHERE thread_id = ? AND status IN ('pending', 'approval_needed')`)
      .all(thread.id) as Array<{ id: string; outbox_id: string | null }>;
    for (const o of older) {
      if (o.outbox_id) db.prepare(`UPDATE crm_outbox SET status = 'superseded' WHERE id = ? AND status IN ('pending', 'processing', 'failed')`).run(o.outbox_id);
      db.prepare(
        `UPDATE cs_reply_proposals SET status = 'superseded', block_reason = 'nyere_forslag', block_detail = ?, updated_at = ? WHERE id = ?`,
      ).run(id, ts, o.id);
      superseded.push(o.id);
    }
    db.prepare(
      `INSERT INTO cs_reply_proposals
         (id, thread_id, vertical, kind, to_email, subject, body_text, body_html, in_reply_to, answers_message_id,
          change_request_ids, evidence, created_by, status, block_reason, block_detail, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      id,
      thread.id,
      thread.vertical_id,
      input.kind,
      inbound.from_email,
      subject,
      input.bodyText,
      input.bodyHtml ?? null,
      inbound.rfc_message_id,
      inbound.message_id,
      JSON.stringify(Array.from(new Set(input.changeRequestIds ?? []))),
      input.evidence === undefined ? null : JSON.stringify(input.evidence),
      input.createdBy,
      status,
      blockReason,
      blockDetail,
      ts,
      ts,
    );
    // The thread is a buyer case from the moment a buyer answer is proposed for it.
    if (input.kind === BUYER_REPLY_KIND) markBuyerCase(thread.id);
  });
  tx();
  crmService.logAction({
    threadId: thread.id,
    contactId: thread.contact_id,
    type: "reply_proposed",
    actor: input.createdBy,
    payload: { proposalId: id, kind: input.kind, status, superseded },
  });
  return { ok: true, proposal: getProposal(id)!, superseded };
}

export function getProposal(id: string): ProposalRow | null {
  return (getDb().prepare("SELECT * FROM cs_reply_proposals WHERE id = ?").get(id) as ProposalRow | undefined) ?? null;
}

// ─── Evaluate ─────────────────────────────────────────────────────────

export type SendMode = "auto" | "approved";

export type Evaluation =
  | { ok: true; to: string; inReplyTo: string | null }
  | { ok: false; outcome: "approval_needed" | "superseded" | "waiting"; reason: string; detail: string };

/**
 * Every gate, read-only. `auto` is the worker; `approved` is Daniel pressing
 * Send — that skips the gates that exist only to make Daniel look (kind,
 * the buyer-answer flag and link check, change wording in the text, quotas,
 * recipient ≠ thread contact) but keeps
 * the hard ones (thread, recipient never our own address, a newer customer
 * message unless explicitly acknowledged, linked changes verified and on this
 * thread, branding, encoding, duplicate, bounce/complaint, live transport).
 */
export function evaluateProposal(
  p: ProposalRow,
  mode: SendMode,
  deps: { now?: Date; env?: NodeJS.ProcessEnv; liveTransport?: boolean; acknowledgeNewerInbound?: boolean } = {},
): Evaluation {
  const now = deps.now ?? new Date();
  const env = deps.env ?? process.env;
  const db = getDb();
  const stop = (reason: string, detail: string): Evaluation => ({ ok: false, outcome: "approval_needed", reason, detail });

  const thread = db.prepare("SELECT id, vertical_id, last_outbound_at FROM crm_threads WHERE id = ?").get(p.thread_id) as
    | { id: string; vertical_id: string; last_outbound_at: string | null }
    | undefined;
  if (!thread) return stop("traad_mangler", `tråden ${p.thread_id} finnes ikke lenger`);
  if (!isCrmVertical(thread.vertical_id) || thread.vertical_id !== p.vertical) {
    return stop("feil_plattform", `trådens plattform er ${thread.vertical_id}, forslaget gjelder ${p.vertical}`);
  }

  // Someone already answered after this proposal was written.
  if (thread.last_outbound_at && Date.parse(normTs(thread.last_outbound_at)) > Date.parse(normTs(p.created_at))) {
    return { ok: false, outcome: "superseded", reason: "allerede_besvart", detail: `tråden fikk svar ${thread.last_outbound_at}` };
  }

  const inbound = latestHumanInbound(p.thread_id);
  if (!inbound) return stop("ingen_innkommende", "tråden har ingen innkommende melding fra en person");
  if (isOurPlatformAddress(p.to_email)) return stop("mottaker_er_egen_adresse", "mottakeren er en av våre egne adresser");
  if (inbound.from_email !== p.to_email.trim().toLowerCase()) {
    return stop("mottaker_endret", `siste innkommende er nå fra en annen adresse enn forslaget svarer`);
  }
  if (mode === "auto") {
    const contact = db.prepare("SELECT c.email FROM crm_threads t JOIN crm_contacts c ON c.id = t.contact_id WHERE t.id = ?").get(p.thread_id) as { email: string } | undefined;
    if ((contact?.email ?? "").trim().toLowerCase() !== p.to_email.trim().toLowerCase()) {
      return stop("mottaker_ikke_kontakt", "siste melding er fra en annen enn trådens kontakt — Daniel avgjør hvem som skal ha svaret");
    }
  }
  // Both modes: a newer customer message means the proposal may not answer
  // it. Daniel may still send it, but only explicitly (acknowledgeNewerInbound).
  if (p.answers_message_id && inbound.message_id !== p.answers_message_id && !deps.acknowledgeNewerInbound) {
    return stop("ny_melding_etter_forslag", "kunden har skrevet igjen etter at forslaget ble laget");
  }

  // Buyer answers: own flag, and every link must be a live public profile.
  // Automatic path only — Daniel pressing Send has read the text himself,
  // like the other gates that exist only to make him look.
  if (mode === "auto" && p.kind === BUYER_REPLY_KIND) {
    if (!csKjoperSvarAutosendEnabled(env)) return stop("kjoper_svar_autosending_av", KJOPER_SVAR_FLAG_OFF_DETAIL);
    const bad = checkBuyerReplyLinks(p.body_text, p.body_html);
    if (bad.length > 0) return stop("lenke_ugyldig", `ugyldig lenke i kjøpersvaret: ${bad.map((b) => `${b.url} (${b.why})`).join(", ")}`);
    const notGood = kjoperSvarNotGoodReason(p);
    if (notGood) return stop("kjoper_svar_ikke_godt_svar", `kjøpersvaret er ikke godt nok til å sendes automatisk: ${notGood}`);
  }
  if (mode === "auto" && !autosendKinds(env).includes(p.kind as ReplyKind)) {
    return stop("kind_krever_godkjenning", `type «${p.kind}» sendes ikke automatisk`);
  }

  const crIds = parseIdList(p.change_request_ids);
  if (CHANGE_CONFIRMING_KINDS.includes(p.kind as ReplyKind) && crIds.length === 0) {
    return stop("endring_mangler", `type «${p.kind}» bekrefter en endring, men ingen endringsforespørsel er koblet til`);
  }
  if (crIds.length > 0) {
    const st = changeRequestStatuses(crIds);
    // «fjern_steg1» tells the customer the profile is hidden and will be
    // deleted: a removal that has reached «hidden» is enough for that text.
    const foreign = crIds.filter((id) => st.has(id) && !changeBelongsTo(st.get(id)!, p.thread_id, p.to_email));
    if (foreign.length > 0) return stop("endring_feil_traad", `koblet endring gjelder en annen tråd eller person: ${foreign.join(", ")}`);
    const satisfied = (id: string) => {
      const c = st.get(id);
      if (!c) return false;
      if (c.status === "verified") return true;
      return p.kind === "fjern_steg1" && c.kind === "removal" && c.status === "hidden";
    };
    const notVerified = crIds.filter((id) => !satisfied(id));
    if (notVerified.length > 0) {
      const inProgress = notVerified.every((id) => CHANGE_IN_PROGRESS.has(st.get(id)?.status ?? ""));
      const ageH = (now.getTime() - Date.parse(normTs(p.created_at))) / 3600_000;
      if (inProgress && ageH < CHANGE_WAIT_HOURS) {
        return {
          ok: false,
          outcome: "waiting",
          reason: "venter_paa_endring",
          detail: `venter på at endringen blir verifisert: ${notVerified.map((id) => `${id} (${st.get(id)?.status})`).join(", ")}`,
        };
      }
      return stop("endring_ikke_verifisert", `endring(er) ikke verifisert som utført: ${notVerified.map((id) => `${id} (${st.get(id)?.status ?? "finnes ikke"})`).join(", ")}`);
    }
  } else if (mode === "auto" && claimsChange(p.body_text)) {
    return stop("endring_ikke_verifisert", "teksten sier at noe er endret, men ingen verifisert endring er koblet til");
  }

  const lint = lintOutboundBodyForForeignBranding(thread.vertical_id as CrmVertical, p.subject, p.body_text, p.body_html ?? undefined);
  if (lint.violation) return stop("feil_merkevare", `teksten nevner en annen plattform: ${lint.matches.join(", ")}`);
  const enc = findEncodingProblem(p.subject, p.body_text, p.body_html);
  if (enc) return stop("tegnsett", enc);

  const bounced = db
    .prepare(
      `SELECT bounce_type FROM email_bounces
        WHERE LOWER(TRIM(email)) = LOWER(TRIM(?)) AND bounce_type IN ('hard', 'complaint')
        ORDER BY id DESC LIMIT 1`,
    )
    .get(p.to_email) as { bounce_type: string } | undefined;
  // Both modes: a hard bounce cannot be delivered and a spam complaint must not be mailed again.
  if (bounced) {
    return stop("mottaker_avvist", bounced.bounce_type === "complaint" ? "mottakeren har klaget (spam)" : "adressen har hard bounce");
  }

  const dup = db
    .prepare(
      `SELECT id FROM crm_messages
        WHERE thread_id = ? AND direction = 'out' AND delivery_status = 'sent'
          AND TRIM(COALESCE(body_text, '')) = TRIM(?)
          AND julianday(COALESCE(sent_at, received_at)) >= julianday(?) - (? / 24.0)
        LIMIT 1`,
    )
    .get(p.thread_id, p.body_text, nowIso(now), DUPLICATE_WINDOW_HOURS) as { id: string } | undefined;
  if (dup) return stop("duplikat", `samme tekst er allerede sendt i tråden siste ${DUPLICATE_WINDOW_HOURS} t`);

  if (mode === "auto") {
    const perRecipient = (
      db
        .prepare(
          `SELECT COUNT(*) AS n FROM cs_reply_proposals
            WHERE status = 'sent' AND LOWER(to_email) = LOWER(?) AND julianday(sent_at) >= julianday(?) - 1`,
        )
        .get(p.to_email, nowIso(now)) as { n: number }
    ).n;
    if (perRecipient >= autosendMaxPerRecipientPerDay(env)) {
      return stop("kvote_mottaker", `${perRecipient} automatiske svar til samme adresse siste døgn`);
    }
    const perDay = (
      db
        .prepare(`SELECT COUNT(*) AS n FROM cs_reply_proposals WHERE status = 'sent' AND sent_mode = 'auto' AND julianday(sent_at) >= julianday(?) - 1`)
        .get(nowIso(now)) as { n: number }
    ).n;
    if (perDay >= autosendMaxPerDay(env)) return stop("kvote_dag", `${perDay} automatiske svar siste døgn`);
  }

  const live = deps.liveTransport ?? emailService.isLiveTransport();
  if (!live) return stop("transport_ikke_live", "e-posttransporten er i tørrkjøring — ingenting ville blitt sendt");

  return { ok: true, to: p.to_email, inReplyTo: p.in_reply_to };
}

function normTs(s: string): string {
  return s.includes("T") ? s : s.replace(" ", "T") + "Z";
}

// ─── Process (send) ───────────────────────────────────────────────────

export type SendRawFn = (options: Parameters<typeof emailService.sendRaw>[0]) => Promise<{ success: boolean; messageId?: string; error?: string }>;

export interface ProcessResult {
  id: string;
  outcome: "sent" | "approval_needed" | "superseded" | "retry" | "failed" | "skipped" | "waiting";
  reason?: string;
  detail?: string;
  smtpMessageId?: string;
}

/**
 * Evaluate and, if every gate passes, send one proposal. Safe to call
 * concurrently: the lease UPDATE only succeeds for one caller, and nothing
 * awaits between the evaluation and the lease.
 */
/**
 * dev-request 2026-10-22-rfb-utsending-v4, endring 4: the thank-you reply J
 * (`takk`, `rettelse_bekreftet`) on an RFB thread that STARTED with an RFB
 * outreach send (H or I) goes out in Daniel's name, like the outreach itself.
 * Every other reply keeps the platform's own name.
 */
export const RFB_J_REPLY_KINDS: readonly ReplyKind[] = ["takk", "rettelse_bekreftet"];
export const RFB_OUTREACH_TEMPLATE_PREFIX = "rfb-outreach-";

/**
 * True when the thread's first message (insertion order — the outreach is
 * always the message that creates its thread via composeNewThread) is ours
 * and its raw_metadata.template starts with `rfb-outreach-`.
 */
export function threadStartedWithRfbOutreach(threadId: string): boolean {
  const first = getDb()
    .prepare(`SELECT direction, raw_metadata FROM crm_messages WHERE thread_id = ? ORDER BY rowid ASC LIMIT 1`)
    .get(threadId) as { direction: string; raw_metadata: string | null } | undefined;
  if (!first || first.direction !== "out") return false;
  let meta: unknown;
  try {
    meta = JSON.parse(first.raw_metadata || "{}");
  } catch {
    return false;
  }
  const template = (meta as { template?: unknown } | null)?.template;
  return typeof template === "string" && template.startsWith(RFB_OUTREACH_TEMPLATE_PREFIX);
}

/**
 * The From display-name override for a CS reply, or undefined for the
 * platform default. Only the display name changes; address and Reply-To stay.
 */
export function jReplyFromDisplayName(thread: { id: string; vertical_id: string }, proposal: { kind: string }): string | undefined {
  if (thread.vertical_id !== "rfb") return undefined;
  if (!RFB_J_REPLY_KINDS.includes(proposal.kind as ReplyKind)) return undefined;
  return threadStartedWithRfbOutreach(thread.id) ? GARDSSALG_OUTREACH_FROM_NAME : undefined;
}

export async function processProposal(
  id: string,
  deps: { now?: Date; env?: NodeJS.ProcessEnv; sendRaw?: SendRawFn; liveTransport?: boolean; acknowledgeNewerInbound?: boolean } = {},
): Promise<ProcessResult> {
  const now = deps.now ?? new Date();
  const ts = nowIso(now);
  const db = getDb();
  const p = getProposal(id);
  if (!p) return { id, outcome: "skipped", reason: "not_found" };
  if (p.status !== "pending" && p.status !== "approved") return { id, outcome: "skipped", reason: `status_${p.status}` };
  if (p.next_attempt_at && Date.parse(p.next_attempt_at) > now.getTime()) return { id, outcome: "skipped", reason: "retry_not_due" };
  const mode: SendMode = p.status === "approved" ? "approved" : "auto";

  let ev = evaluateProposal(p, mode, { now, env: deps.env, liveTransport: deps.liveTransport, acknowledgeNewerInbound: deps.acknowledgeNewerInbound });
  // Daniel pressed Send but the linked change is not verified yet: back to
  // the queue with the reason (an «approved» row must never linger unseen).
  if (!ev.ok && ev.outcome === "waiting" && mode === "approved") {
    ev = { ok: false, outcome: "approval_needed", reason: ev.reason, detail: `${ev.detail} — trykk Send igjen når endringen er bekreftet` };
  }
  if (!ev.ok && ev.outcome === "waiting") {
    // Stays in its state; re-checked after CHANGE_WAIT_RECHECK_MS. Visible on the proposal.
    db.prepare(`UPDATE cs_reply_proposals SET block_reason = ?, block_detail = ?, next_attempt_at = ?, updated_at = ? WHERE id = ? AND status = ?`).run(
      ev.reason,
      ev.detail,
      new Date(now.getTime() + CHANGE_WAIT_RECHECK_MS).toISOString(),
      ts,
      id,
      p.status,
    );
    return { id, outcome: "waiting", reason: ev.reason, detail: ev.detail };
  }
  if (!ev.ok) {
    db.prepare(`UPDATE cs_reply_proposals SET status = ?, block_reason = ?, block_detail = ?, updated_at = ? WHERE id = ? AND status = ?`).run(
      ev.outcome,
      ev.reason,
      ev.detail,
      ts,
      id,
      p.status,
    );
    const thread = db.prepare("SELECT contact_id FROM crm_threads WHERE id = ?").get(p.thread_id) as { contact_id: string } | undefined;
    crmService.logAction({
      threadId: p.thread_id,
      contactId: thread?.contact_id ?? null,
      type: ev.outcome === "superseded" ? "proposal_superseded" : "send_blocked",
      actor: "system",
      payload: { proposalId: id, reason: ev.reason, detail: ev.detail, mode },
    });
    return { id, outcome: ev.outcome, reason: ev.reason, detail: ev.detail };
  }

  // Lease — synchronous, right after the synchronous evaluation.
  const leaseUntil = new Date(now.getTime() + PROPOSAL_LEASE_MS).toISOString();
  const leased = db
    .prepare(
      `UPDATE cs_reply_proposals SET status = 'sending', lease_until = ?, attempts = attempts + 1, updated_at = ?
        WHERE id = ? AND status = ?`,
    )
    .run(leaseUntil, ts, id, p.status);
  if (leased.changes !== 1) return { id, outcome: "skipped", reason: "lease_lost" };
  const attempt = p.attempts + 1;

  const thread = db.prepare("SELECT contact_id, vertical_id FROM crm_threads WHERE id = ?").get(p.thread_id) as { contact_id: string; vertical_id: CrmVertical };
  const createdBy: "claude" | "daniel" = mode === "approved" ? "daniel" : "claude";
  const fromDisplayName = jReplyFromDisplayName({ id: p.thread_id, vertical_id: thread.vertical_id }, p);

  // Outbox + message rows: created on the first attempt, reused on a retry so
  // the thread does not collect one failed copy per attempt.
  let outboxId = p.outbox_id;
  let messageId = p.crm_message_id;
  try {
    if (!outboxId) {
      outboxId = crmService.enqueueOutbox({
        threadId: p.thread_id,
        contactId: thread.contact_id,
        vertical: thread.vertical_id,
        intent: "resend_send",
        toEmails: [p.to_email],
        subject: p.subject,
        bodyText: p.body_text,
        bodyHtml: p.body_html ?? undefined,
        replyToMessageId: p.in_reply_to,
        createdBy,
      }).id;
    }
    if (!messageId) {
      messageId = crmService.recordOutboundReply({
        threadId: p.thread_id,
        vertical: thread.vertical_id,
        toEmails: [p.to_email],
        subject: p.subject,
        bodyText: p.body_text,
        bodyHtml: p.body_html,
        deliveryStatus: "queued",
        outboxId,
        rawMetadata: { source: "cs_reply_proposal", cs_reply: true, proposal_id: id, kind: p.kind, sent_mode: mode },
      }).messageId;
    } else {
      // Reused after a failed attempt: the text may have been edited since —
      // the CRM must show what is sent now, not what failed before.
      db.prepare(`UPDATE crm_messages SET subject = ?, body_text = ?, body_html = ?, snippet = ?, to_emails = ? WHERE id = ?`).run(
        p.subject,
        p.body_text,
        p.body_html ?? null,
        p.body_text.slice(0, 200),
        JSON.stringify([p.to_email]),
        messageId,
      );
      crmService.updateMessageDeliveryStatus(messageId, "queued");
    }
    db.prepare(`UPDATE crm_outbox SET status = 'processing', error = NULL, subject = ?, body_text = ?, body_html = ?, to_emails = ?, created_by = ? WHERE id = ?`).run(
      p.subject,
      p.body_text,
      p.body_html ?? null,
      JSON.stringify([p.to_email]),
      createdBy,
      outboxId,
    );
    db.prepare(`UPDATE cs_reply_proposals SET outbox_id = ?, crm_message_id = ? WHERE id = ?`).run(outboxId, messageId, id);
  } catch (e: any) {
    const msg = String(e?.message ?? e);
    db.prepare(
      `UPDATE cs_reply_proposals SET status = 'failed', block_reason = 'lagring_feilet', block_detail = ?, last_error = ?, lease_until = NULL, updated_at = ? WHERE id = ?`,
    ).run(msg, msg, ts, id);
    if (outboxId) db.prepare(`UPDATE crm_outbox SET status = 'failed', error = ? WHERE id = ? AND status IN ('pending', 'processing')`).run(`lagring feilet: ${msg}`.slice(0, 500), outboxId);
    return { id, outcome: "failed", reason: "lagring_feilet", detail: msg };
  }

  const sendRaw: SendRawFn = deps.sendRaw ?? ((o) => emailService.sendRaw(o));
  let result: { success: boolean; messageId?: string; error?: string };
  try {
    const identity = resolveCrmIdentity(thread.vertical_id);
    result = await sendRaw({
      to: p.to_email,
      subject: p.subject,
      textContent: p.body_text,
      htmlContent: p.body_html ?? plainTextToEmailHtml(p.body_text),
      // Point 10: the recipient-visible id when p.in_reply_to is one of our own sends.
      ...(p.in_reply_to ? threadingHeadersFor(p.in_reply_to) : { inReplyToMessageId: undefined }),
      from: crmFromHeader(thread.vertical_id, fromDisplayName),
      replyTo: identity.replyTo,
    });
  } catch (e: any) {
    result = { success: false, error: String(e?.message ?? e) };
  }
  const doneTs = nowIso(deps.now ?? new Date());

  if (result.success) {
    try {
      crmService.markOutboxResult(outboxId!, "completed", result.messageId);
      crmService.updateMessageDeliveryStatus(messageId!, "sent");
      crmService.logAction({
        threadId: p.thread_id,
        contactId: thread.contact_id,
        type: "sent",
        actor: createdBy,
        payload: { outboxId, messageId: result.messageId, channel: "resend_smtp", internalMessageId: messageId, proposalId: id, kind: p.kind, mode, ...(fromDisplayName !== undefined ? { fromDisplayName } : {}) },
      });
    } catch (e) {
      console.error("[cs-autosend] bookkeeping after an accepted send failed:", e);
    }
    // The mail went out: recorded as sent even if the lease ran out meanwhile
    // (the truth beats the bookkeeping state it would otherwise overwrite).
    db.prepare(
      `UPDATE cs_reply_proposals
          SET status = 'sent', sent_at = ?, sent_mode = ?, smtp_message_id = ?, lease_until = NULL,
              block_reason = NULL, block_detail = NULL, last_error = NULL, updated_at = ?
        WHERE id = ?`,
    ).run(doneTs, mode, result.messageId ?? null, doneTs, id);
    return { id, outcome: "sent", smtpMessageId: result.messageId };
  }

  const err = result.error || "send failed";
  // Only while OUR lease still holds: if it ran out and the row moved on
  // (ukjent utfall, rejected), a late failure must not put it back in line.
  const stillOurs = !!db.prepare(`SELECT 1 FROM cs_reply_proposals WHERE id = ? AND status = 'sending' AND lease_until = ?`).get(id, leaseUntil);
  try {
    crmService.markOutboxResult(outboxId!, "failed", undefined, err);
    crmService.updateMessageDeliveryStatus(messageId!, "failed");
  } catch (e) {
    console.error("[cs-autosend] could not record a failed send:", e);
  }
  if (!stillOurs) return { id, outcome: "failed", reason: "lease_lost", detail: err };
  if (mode === "approved") {
    // Daniel pressed Send: he sees the failure in the queue and decides.
    db.prepare(
      `UPDATE cs_reply_proposals SET status = 'approval_needed', block_reason = 'sending_feilet', block_detail = ?, last_error = ?, lease_until = NULL, next_attempt_at = NULL, updated_at = ? WHERE id = ? AND status = 'sending'`,
    ).run(`sendingen feilet: ${err} — trykk Send for å prøve igjen`, err, doneTs, id);
    return { id, outcome: "approval_needed", reason: "sending_feilet", detail: err };
  }
  if (attempt < PROPOSAL_MAX_ATTEMPTS) {
    const next = new Date(now.getTime() + PROPOSAL_RETRY_BASE_MS * 2 ** (attempt - 1)).toISOString();
    // Back to pending for the next try; the outbox row stays «failed» until
    // then (never «pending», which the CS routine's outbox reader would see).
    db.prepare(
      `UPDATE cs_reply_proposals SET status = 'pending', lease_until = NULL, next_attempt_at = ?, last_error = ?, updated_at = ? WHERE id = ? AND status = 'sending'`,
    ).run(next, err, doneTs, id);
    return { id, outcome: "retry", reason: "transport", detail: err };
  }
  db.prepare(
    `UPDATE cs_reply_proposals
        SET status = 'failed', block_reason = 'sending_feilet', block_detail = ?, last_error = ?, lease_until = NULL, updated_at = ?
      WHERE id = ? AND status = 'sending'`,
  ).run(`transporten feilet ${attempt} ganger: ${err}`, err, doneTs, id);
  crmService.logAction({
    threadId: p.thread_id,
    contactId: thread.contact_id,
    type: "send_failed",
    actor: "system",
    payload: { proposalId: id, attempts: attempt, error: err },
  });
  return { id, outcome: "failed", reason: "sending_feilet", detail: err };
}

/**
 * A lease that ran out means the process died between handing the mail to the
 * transport and recording the result. The mail may have been delivered, so it
 * is NOT re-sent: the proposal is marked failed («ukjent utfall») and alerted.
 */
export function recoverExpiredLeases(now: Date = new Date()): string[] {
  const db = getDb();
  const rows = db
    .prepare(`SELECT id, outbox_id, crm_message_id FROM cs_reply_proposals WHERE status = 'sending' AND lease_until IS NOT NULL AND julianday(lease_until) < julianday(?)`)
    .all(nowIso(now)) as Array<{ id: string; outbox_id: string | null; crm_message_id: string | null }>;
  for (const r of rows) {
    db.prepare(
      `UPDATE cs_reply_proposals
          SET status = 'failed', block_reason = 'ukjent_utfall',
              block_detail = 'sendingen ble avbrutt underveis — kan ha blitt levert; sjekk før du sender på nytt',
              lease_until = NULL, updated_at = ?
        WHERE id = ? AND status = 'sending'`,
    ).run(nowIso(now), r.id);
    if (r.outbox_id) {
      db.prepare(`UPDATE crm_outbox SET status = 'failed', error = 'lease expired — outcome unknown', processed_at = datetime('now') WHERE id = ? AND status IN ('pending', 'processing')`).run(r.outbox_id);
    }
  }
  return rows.map((r) => r.id);
}

// ─── Approval queue actions ───────────────────────────────────────────

export interface ProposalEdits {
  subject?: string;
  bodyText?: string;
  bodyHtml?: string | null;
  kind?: ReplyKind;
  changeRequestIds?: string[];
}

function applyEdits(p: ProposalRow, edits: ProposalEdits, ts: string): void {
  const db = getDb();
  db.prepare(
    `UPDATE cs_reply_proposals
        SET subject = ?, body_text = ?, body_html = ?, kind = ?, change_request_ids = ?, updated_at = ?
      WHERE id = ?`,
  ).run(
    edits.subject !== undefined ? edits.subject : p.subject,
    edits.bodyText !== undefined ? edits.bodyText : p.body_text,
    // An edited plain text makes the stored HTML stale — drop it unless a new one came with the edit.
    edits.bodyHtml !== undefined ? edits.bodyHtml : edits.bodyText !== undefined ? null : p.body_html,
    edits.kind ?? p.kind,
    edits.changeRequestIds !== undefined ? JSON.stringify(Array.from(new Set(edits.changeRequestIds))) : p.change_request_ids,
    ts,
    p.id,
  );
  // Changing the kind AWAY from kjoper_svar leaves the mark: the thread did
  // come in as a buyer question, and case_type is never cleared here.
  if (edits.kind === BUYER_REPLY_KIND) markBuyerCase(p.thread_id);
}

const EDITABLE: ProposalStatus[] = ["pending", "approval_needed"];

export function editProposal(id: string, edits: ProposalEdits, actor: "daniel" | "claude", now: Date = new Date()): { ok: true; proposal: ProposalRow } | { ok: false; status: number; error: string } {
  const p = getProposal(id);
  if (!p) return { ok: false, status: 404, error: "proposal not found" };
  if (!EDITABLE.includes(p.status)) return { ok: false, status: 409, error: `proposal is ${p.status}` };
  const ts = nowIso(now);
  applyEdits(p, edits, ts);
  // An edited proposal always waits for an explicit Send.
  getDb().prepare(`UPDATE cs_reply_proposals SET status = 'approval_needed', block_reason = COALESCE(block_reason, 'endret'), updated_at = ? WHERE id = ?`).run(ts, id);
  crmService.logAction({ threadId: p.thread_id, type: "proposal_edited", actor, payload: { proposalId: id, fields: Object.keys(edits) } });
  return { ok: true, proposal: getProposal(id)! };
}

/** Daniel pressed Send (optionally with edits): approve and send now. */
export async function approveProposal(
  id: string,
  opts: { edits?: ProposalEdits; note?: string | null; actor?: "daniel"; source?: "admin-crm" | "api"; acknowledgeNewerInbound?: boolean } = {},
  deps: { now?: Date; env?: NodeJS.ProcessEnv; sendRaw?: SendRawFn; liveTransport?: boolean } = {},
): Promise<{ ok: true; result: ProcessResult; proposal: ProposalRow } | { ok: false; status: number; error: string }> {
  const now = deps.now ?? new Date();
  const p = getProposal(id);
  if (!p) return { ok: false, status: 404, error: "proposal not found" };
  // A failed send may be retried by hand only when the outcome is known (transport said no).
  const approvable = EDITABLE.includes(p.status) || (p.status === "failed" && p.block_reason !== "ukjent_utfall");
  if (!approvable) return { ok: false, status: 409, error: `proposal is ${p.status}${p.block_reason ? ` (${p.block_reason})` : ""}` };
  const ts = nowIso(now);
  if (opts.edits && Object.keys(opts.edits).length > 0) applyEdits(p, opts.edits, ts);
  getDb()
    .prepare(
      `UPDATE cs_reply_proposals
          SET status = 'approved', decided_by = ?, decided_at = ?, decision_note = ?, attempts = 0, next_attempt_at = NULL, updated_at = ?
        WHERE id = ?`,
    )
    .run(opts.actor ?? "daniel", ts, opts.note ?? null, ts, id);
  crmService.logAction({ threadId: p.thread_id, type: "proposal_approved", actor: opts.actor ?? "daniel", payload: { proposalId: id, source: opts.source ?? "api" } });
  if (opts.acknowledgeNewerInbound) {
    // Daniel saw the newer customer message and still wants this reply sent:
    // it now answers the latest message.
    const latest = latestHumanInbound(p.thread_id);
    if (latest) getDb().prepare(`UPDATE cs_reply_proposals SET answers_message_id = ?, in_reply_to = COALESCE(?, in_reply_to) WHERE id = ?`).run(latest.message_id, latest.rfc_message_id, id);
  }
  const result = await processProposal(id, { ...deps, acknowledgeNewerInbound: opts.acknowledgeNewerInbound });
  return { ok: true, result, proposal: getProposal(id)! };
}

export function rejectProposal(id: string, reason: string, actor: "daniel" | "claude", now: Date = new Date()): { ok: true } | { ok: false; status: number; error: string } {
  const p = getProposal(id);
  if (!p) return { ok: false, status: 404, error: "proposal not found" };
  // An «approved» row without a live lease (stuck) may be rejected too.
  const stuckApproved = p.status === "approved" && (!p.lease_until || Date.parse(p.lease_until) < now.getTime());
  if (!EDITABLE.includes(p.status) && p.status !== "failed" && !stuckApproved) return { ok: false, status: 409, error: `proposal is ${p.status}` };
  const ts = nowIso(now);
  if (p.outbox_id) getDb().prepare(`UPDATE crm_outbox SET status = 'superseded' WHERE id = ? AND status IN ('pending', 'processing', 'failed')`).run(p.outbox_id);
  getDb()
    .prepare(`UPDATE cs_reply_proposals SET status = 'rejected', decided_by = ?, decided_at = ?, decision_note = ?, updated_at = ? WHERE id = ?`)
    .run(actor, ts, reason, ts, id);
  crmService.logAction({ threadId: p.thread_id, type: "proposal_rejected", actor, payload: { proposalId: id, reason } });
  return { ok: true };
}

/**
 * Daniel answered the thread himself (POST /admin/crm/threads/:id/send) —
 * dev-request 2026-11-23-crm-send-dobbeltsending-og-tydelig-kvittering,
 * point 3. Unsent proposals on THAT thread that are still waiting (worker
 * queue or approval queue) are now stale: mark them `superseded` with the
 * same `allerede_besvart` reason evaluateProposal() uses, and release their
 * outbox rows the same way createReplyProposal() does. Proposals already
 * approved/sending/sent/failed/rejected, and every other thread, are left
 * alone. Returns the ids that were superseded.
 */
export function supersedePendingProposalsForThread(
  threadId: string,
  opts: { actor: "daniel" | "claude"; crmMessageId?: string | null; now?: Date },
): string[] {
  const db = getDb();
  const ts = nowIso(opts.now ?? new Date());
  const detail = `eget svar sendt i tråden${opts.crmMessageId ? ` (${opts.crmMessageId})` : ""}`;
  const superseded: string[] = [];
  const tx = db.transaction(() => {
    const open = db
      .prepare(`SELECT id, outbox_id FROM cs_reply_proposals WHERE thread_id = ? AND status IN ('pending', 'approval_needed')`)
      .all(threadId) as Array<{ id: string; outbox_id: string | null }>;
    for (const o of open) {
      if (o.outbox_id) db.prepare(`UPDATE crm_outbox SET status = 'superseded' WHERE id = ? AND status IN ('pending', 'processing', 'failed')`).run(o.outbox_id);
      const r = db
        .prepare(
          `UPDATE cs_reply_proposals SET status = 'superseded', block_reason = 'allerede_besvart', block_detail = ?, updated_at = ?
            WHERE id = ? AND status IN ('pending', 'approval_needed')`,
        )
        .run(detail, ts, o.id);
      if (r.changes > 0) superseded.push(o.id);
    }
  });
  tx();
  if (superseded.length > 0) {
    crmService.logAction({
      threadId,
      type: "proposal_superseded",
      actor: opts.actor,
      payload: { proposalIds: superseded, reason: "allerede_besvart", crmMessageId: opts.crmMessageId ?? null },
    });
  }
  return superseded;
}

export interface ProposalListItem extends ProposalRow {
  thread_subject: string | null;
  contact_name: string | null;
  contact_id: string | null;
  contact_type: string | null;
  age_hours: number;
}

export function listProposals(opts: { status?: ProposalStatus | "open"; threadId?: string; limit?: number } = {}): ProposalListItem[] {
  const db = getDb();
  const where: string[] = [];
  const params: unknown[] = [];
  if (opts.status === "open") where.push("p.status IN ('pending', 'approval_needed', 'approved', 'sending', 'failed')");
  else if (opts.status) {
    where.push("p.status = ?");
    params.push(opts.status);
  }
  if (opts.threadId) {
    where.push("p.thread_id = ?");
    params.push(opts.threadId);
  }
  const limit = Math.min(Math.max(opts.limit ?? 100, 1), 500);
  const rows = db
    .prepare(
      `SELECT p.*, t.subject AS thread_subject, c.name AS contact_name, c.id AS contact_id, c.type AS contact_type,
              (julianday('now') - julianday(p.created_at)) * 24.0 AS age_hours
         FROM cs_reply_proposals p
         LEFT JOIN crm_threads t ON t.id = p.thread_id
         LEFT JOIN crm_contacts c ON c.id = t.contact_id
        ${where.length ? "WHERE " + where.join(" AND ") : ""}
        ORDER BY p.created_at ASC
        LIMIT ${limit}`,
    )
    .all(...params) as ProposalListItem[];
  return rows.map((r) => ({ ...r, age_hours: Math.max(0, Math.round(Number(r.age_hours) * 10) / 10) }));
}

// ─── Worker ───────────────────────────────────────────────────────────

export interface AutosendRunResult {
  run_id: string | null;
  recovered_leases: string[];
  processed: ProcessResult[];
  envelope_recorded: boolean;
}

export async function runCsAutosend(
  deps: { now?: Date; env?: NodeJS.ProcessEnv; sendRaw?: SendRawFn; liveTransport?: boolean; limit?: number; trigger?: "cron" | "manual" } = {},
): Promise<AutosendRunResult> {
  const now = deps.now ?? new Date();
  const db = getDb();
  const recovered = recoverExpiredLeases(now);
  const due = db
    .prepare(
      `SELECT id FROM cs_reply_proposals
        WHERE status IN ('pending', 'approved')
          AND (next_attempt_at IS NULL OR julianday(next_attempt_at) <= julianday(?))
        ORDER BY created_at ASC
        LIMIT ?`,
    )
    .all(nowIso(now), Math.min(Math.max(deps.limit ?? 20, 1), 100)) as Array<{ id: string }>;
  const processed: ProcessResult[] = [];
  for (const d of due) {
    try {
      processed.push(await processProposal(d.id, deps));
    } catch (e: any) {
      processed.push({ id: d.id, outcome: "failed", reason: "exception", detail: String(e?.message ?? e) });
    }
  }
  const acted = processed.filter((r) => r.outcome !== "skipped" && r.outcome !== "waiting");
  if (acted.length === 0 && recovered.length === 0) return { run_id: null, recovered_leases: [], processed, envelope_recorded: false };

  // One run-ledger row per minute that actually did something.
  const runId = `run-${now.toISOString().slice(0, 19).replace(/[:]/g, "")}-cs-autosend`;
  const env = new EnvelopeBuilder({ run_id: runId, vertical: "rfb", agent: "cs-autosend", trigger_source: deps.trigger ?? "cron" });
  const count = (o: ProcessResult["outcome"]) => acted.filter((r) => r.outcome === o).length;
  env.claim({
    type: "custom",
    value: count("sent"),
    meta: {
      kind: "cs_autosend",
      sent: count("sent"),
      approval_needed: count("approval_needed"),
      superseded: count("superseded"),
      retry: count("retry"),
      failed: count("failed"),
      recovered_leases: recovered.length,
      items: acted.map((r) => ({ id: r.id, outcome: r.outcome, reason: r.reason ?? null })),
      metric: true,
    },
  });
  for (const r of acted.filter((x) => x.outcome === "failed")) env.error(`proposal ${r.id} failed: ${r.reason}${r.detail ? ` — ${r.detail}` : ""}`);
  for (const id of recovered) env.error(`proposal ${id}: lease expired mid-send — outcome unknown, not re-sent`);
  env.notes(
    `sent=${count("sent")} approval_needed=${count("approval_needed")} superseded=${count("superseded")} retry=${count("retry")} failed=${count("failed")} recovered=${recovered.length}`,
  );
  const status = count("failed") > 0 || recovered.length > 0 ? "partial" : "completed";
  let recorded = false;
  try {
    recordRun(env.finish(status));
    recorded = true;
  } catch (e) {
    console.error("[cs-autosend] recordRun failed:", e);
  }
  return { run_id: runId, recovered_leases: recovered, processed, envelope_recorded: recorded };
}

/** With autosend off, nothing may sit in `pending`: move it to the approval queue. */
export function parkPendingWhenAutosendOff(env: NodeJS.ProcessEnv = process.env, now: Date = new Date()): number {
  if (csAutosendEnabled(env)) return 0;
  const r = getDb()
    .prepare(
      `UPDATE cs_reply_proposals
          SET status = 'approval_needed', block_reason = 'autosending_av', block_detail = ?, updated_at = ?
        WHERE status = 'pending'`,
    )
    .run(`${CS_AUTOSEND_FLAG} er av — forslaget venter på Daniel`, nowIso(now));
  return r.changes;
}
