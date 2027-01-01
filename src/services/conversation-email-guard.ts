/**
 * conversation-email-guard.ts — dev-request
 * 2026-09-09-epost-eksponering-skjerming-mot-masseinnhosting, S-A5 for the
 * public RFB conversation answers.
 *
 * S-A6c («strømmer»): with the switch on, the live streams (/api/live, the
 * AG-UI live stream and the AG-UI run replay) never follow the per-IP
 * counter: the seller's e-mail is always left out there and no budget is
 * spent (messageForStream, conversationForStream), and GET
 * /api/conversations reads at most GUARDED_CONVERSATION_LIST_MAX_LIMIT
 * conversations (conversationListLimit). Switch off: unchanged.
 *
 * The seller's auto-reply (conversation-service generateSellerResponse) holds
 * a contact block with the line «✉️ <producer e-mail>». The public
 * conversation answers (REST /api/conversations*, the /api/live and AG-UI
 * streams, the /samtale/:id page) follow the rfb per-IP counter of
 * services/email-reveal-guard.ts — the counter the profile page and the
 * REST/A2A answers of S-A5 share (switch EMAIL_REVEAL_GUARD_RFB, default
 * off). The producer is the conversation's seller agent; each seller whose
 * message carries an e-mail counts once, in list order, and a seller already
 * counted is free. Over the limit, for CCBot or without an IP the ✉️ line is
 * left out (nothing else in the text changes; a «Kontakt oss:» header left
 * with no contact line under it goes too, with the blank line before it, so
 * the text reads as the auto-reply of a producer without an e-mail), and the
 * same e-mail is taken out of the message metadata. Stored rows are never
 * changed. Switch off: every function returns its input as given.
 *
 * Shared pages that are the same for every visitor (the /samtaler list and
 * the front page showcase, both cached as finished HTML) cannot follow a
 * per-IP counter: with the switch on their reply previews never show the ✉️
 * line and spend no budget (withoutSellerEmailAlways).
 *
 * S-D2 («Kontaktskjema som valg per profil»): with CONTACT_FORM_RFB on, a
 * conversation whose seller has agents.contact_form_only = 1 always has the
 * seller's e-mail left out the same way, on every one of these answers, and
 * spends no budget. CONTACT_FORM_RFB off: the flag is not read and every
 * function behaves as before.
 *
 * Slice A4-R (dev-request 2026-10-16-rfb-strukturerte-data-tredjepartsrating-
 * og-places-treffvakt): a stored reply also holds the address, phone, website
 * and opening hours of the day it was written. With
 * RFB_PLACES_DISPLAY_ENABLED on, the line of a field the profile hides now
 * (rfb-places-display.ts) is left out of the stored conversations on the same
 * answers (withoutHiddenContactLines). A new reply never has the line. Off:
 * nothing is read or changed.
 *
 * Nothing here logs; the guard logs ids and counts only.
 */

import type { Request, Response } from "express";
import { emailRevealGuardEnabled, emailWithheldIds } from "./email-reveal-guard";
import { knowledgeService, rfbPlacesHiddenFieldsOf } from "./knowledge-service";
import { rfbPlacesDisplayEnabled } from "./rfb-places-display";
import type { PlacesDisplayField } from "./places-display-policy";
import { getDb } from "../database/init";
import { contactFormEnabled, contactFormOnlyIds } from "./contact-form-only";

/** A «✉️ …» line of the seller's contact block (with or without the emoji variation selector). */
const EMAIL_LINE_RE = /^\s*✉/u;
/**
 * The header over the contact block: «Kontakt:» since the third-person reply
 * (dev-request 2026-11-06-rfb-svar-til-kjoperagenter-tredje-person), «Kontakt
 * oss:» in replies stored before it.
 */
const CONTACT_HEADERS = new Set(["Kontakt:", "Kontakt oss:"]);
/** The contact lines generateSellerResponse writes under the header: 📍 📞 🌐 ✉. */
const CONTACT_LINE_RE = /^\s*(\u{1F4CD}|\u{1F4DE}|\u{1F310}|✉)/u;
/** The line generateSellerResponse writes for each field of the Places rule. */
const PLACES_FIELD_LINE_RE: Record<PlacesDisplayField, RegExp> = {
  address: /^\s*\u{1F4CD}/u,
  phone: /^\s*\u{1F4DE}/u,
  website: /^\s*\u{1F310}/u,
  opening_hours: /^\s*\u{1F550} Åpningstider:/u,
};

type MsgLike = { senderRole?: string; senderAgentId?: string | null; content?: unknown; metadata?: unknown };
type ConvLike = { sellerAgentId?: string | null; messages?: MsgLike[] };

/** Whether a text has a «✉️ …» line. */
export function hasEmailLine(content: unknown): boolean {
  return typeof content === "string" && content.split("\n").some((l) => EMAIL_LINE_RE.test(l));
}

/** The e-mail addresses written on the «✉️ …» lines of a text. */
function emailsOnLines(content: string): string[] {
  return content.split("\n").filter((l) => EMAIL_LINE_RE.test(l))
    .map((l) => l.replace(/^\s*✉️?\s*/u, "").trim()).filter((e) => e.length > 0);
}

/**
 * The text without its «✉️ …» lines. A «Kontakt oss:» header then left with
 * no 📍/📞/🌐 line under it is dropped too, with the blank line before it (the
 * auto-reply of a producer with no contact line has no header at all). A text
 * without a ✉️ line is returned as given.
 */
export function withoutEmailLines(content: string): string {
  return withoutLines(content, [EMAIL_LINE_RE]);
}

/** withoutEmailLines for the lines matching any of `dropped`. */
function withoutLines(content: string, dropped: readonly RegExp[]): string {
  const lines = content.split("\n");
  const drop = (l: string) => dropped.some((re) => re.test(l));
  if (!lines.some(drop)) return content;
  const kept = lines.filter((l) => !drop(l));
  const out: string[] = [];
  for (let i = 0; i < kept.length; i++) {
    const line = kept[i]!;
    if (CONTACT_HEADERS.has(line.trim()) && !CONTACT_LINE_RE.test(kept[i + 1] ?? "")) {
      if (out.length > 0 && out[out.length - 1] === "") out.pop();
      continue;
    }
    out.push(line);
  }
  return out.join("\n");
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** `value` with every (case-insensitive) occurrence of `emails` taken out of its strings; the same object when none occurs. */
function scrubEmails(value: unknown, emails: string[]): unknown {
  if (emails.length === 0) return value;
  const json = JSON.stringify(value);
  if (typeof json !== "string") return value;
  const lower = json.toLowerCase();
  if (!emails.some((e) => lower.includes(e.toLowerCase()))) return value;
  const re = new RegExp(emails.map(escapeRe).join("|"), "gi");
  const walk = (v: unknown): unknown => {
    if (typeof v === "string") return v.replace(re, "");
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === "object") {
      const o: Record<string, unknown> = {};
      for (const [k, x] of Object.entries(v as Record<string, unknown>)) o[k] = walk(x);
      return o;
    }
    return v;
  };
  return walk(value);
}

/** The producer's stored e-mail (cached per call), or null. */
function storedEmailOf(sellerId: string | null | undefined, cache: Map<string, string | null>): string | null {
  if (!sellerId) return null;
  if (!cache.has(sellerId)) {
    let email: string | null = null;
    try {
      const e = knowledgeService.getAgentInfo(sellerId)?.knowledge?.email;
      email = typeof e === "string" && e.trim() !== "" ? e.trim() : null;
    } catch { /* no knowledge row: nothing to look for */ }
    cache.set(sellerId, email);
  }
  return cache.get(sellerId) ?? null;
}

/** The seller's e-mails in a seller-role message (its ✉️ lines; the stored e-mail when it is in the metadata); [] for any other message. */
function sellerEmailsIn(msg: MsgLike, sellerId: string | null | undefined, cache: Map<string, string | null>): string[] {
  if (!msg || msg.senderRole !== "seller") return [];
  const content = typeof msg.content === "string" ? msg.content : "";
  const emails = emailsOnLines(content);
  const stored = storedEmailOf(sellerId, cache);
  if (stored && !emails.some((e) => e.toLowerCase() === stored.toLowerCase())) emails.push(stored);
  if (hasEmailLine(content)) return emails;
  // No ✉️ line: only an e-mail that is in the metadata counts.
  return scrubEmails(msg.metadata, emails) !== msg.metadata ? emails : [];
}

/** A seller-role message without the seller's e-mail (✉️ line out of the text, the address out of the metadata). */
function messageWithoutEmail<M extends MsgLike>(msg: M, emails: string[]): M {
  const out: M = { ...msg };
  if (typeof msg.content === "string") (out as MsgLike).content = withoutEmailLines(msg.content);
  if (msg.metadata !== undefined) (out as MsgLike).metadata = scrubEmails(msg.metadata, emails);
  return out;
}

/** Slice A4-R (above): the conversations without the lines of the fields each seller's profile hides; `convs` as given while the switch is off. */
function withoutHiddenContactLines<C extends ConvLike>(convs: C[]): C[] {
  if (!rfbPlacesDisplayEnabled()) return convs;
  const hiddenOf = rfbPlacesHiddenFieldsOf(convs.map((c) => (c ? producerOf(c) : null)).filter((p): p is string => !!p));
  if (hiddenOf.size === 0) return convs;
  return convs.map((c) => {
    const hidden = hiddenOf.get((c && producerOf(c)) || "");
    if (!hidden || !Array.isArray(c.messages)) return c;
    const dropped = [...hidden].map((field) => PLACES_FIELD_LINE_RE[field]);
    return {
      ...c,
      messages: c.messages.map((m) =>
        m && m.senderRole === "seller" && typeof m.content === "string" ? { ...m, content: withoutLines(m.content, dropped) } : m),
    };
  });
}

/** The producer a conversation's seller messages belong to: its seller agent (else a seller message's sender). */
function producerOf(conv: ConvLike): string | null {
  if (conv.sellerAgentId) return conv.sellerAgentId;
  const m = (conv.messages ?? []).find((x) => x && x.senderRole === "seller" && x.senderAgentId);
  return m?.senderAgentId ?? null;
}

/** The conversation's seller messages without the seller's e-mail. */
function conversationWithoutEmail<C extends ConvLike>(conv: C, cache: Map<string, string | null>): C {
  if (!Array.isArray(conv.messages)) return conv;
  const seller = producerOf(conv);
  let changed = false;
  const messages = conv.messages.map((m) => {
    const emails = sellerEmailsIn(m, seller, cache);
    if (emails.length === 0) return m;
    changed = true;
    return messageWithoutEmail(m, emails);
  });
  return changed ? { ...conv, messages } : conv;
}

function carriesEmail(conv: ConvLike, cache: Map<string, string | null>): boolean {
  if (!conv || !Array.isArray(conv.messages)) return false;
  const seller = producerOf(conv);
  return conv.messages.some((m) => sellerEmailsIn(m, seller, cache).length > 0);
}

/**
 * For a public conversation answer: the conversations with the seller's
 * e-mail left out where this request may not get it (rfb counter, sellers
 * counted in list order). Switch on: Cache-Control: private (also with no
 * e-mail in the answer). Switch off: `convs` as given, headers untouched.
 */
export function guardConversationEmails<C extends ConvLike>(req: Request, res: Response, stored: C[]): C[] {
  const convs = withoutHiddenContactLines(stored);
  const guardOn = emailRevealGuardEnabled("rfb");
  // S-D2: the contact-form-only sellers (null with CONTACT_FORM_RFB off).
  const flagged = flaggedSellers(convs);
  if (!guardOn && !(flagged && flagged.size > 0)) return convs;
  const cache = new Map<string, string | null>();
  const carrying = convs.map((c) => carriesEmail(c, cache));
  const ids: string[] = [];
  convs.forEach((c, i) => { const p = producerOf(c); if (carrying[i] && p && !flagged?.has(p)) ids.push(p); });
  const withheld = emailWithheldIds(req, res, "rfb", ids);
  return convs.map((c, i) => {
    if (!carrying[i]) return c;
    const p = producerOf(c);
    if (p && flagged?.has(p)) return conversationWithoutEmail(c, cache);
    if (withheld === null) return c;
    // A seller message with no producer id cannot be counted: left out.
    return !p || withheld.has(p) ? conversationWithoutEmail(c, cache) : c;
  });
}

/** S-D2: the sellers of `convs` with the contact-form-only flag; null with CONTACT_FORM_RFB off (the flag is not read). */
function flaggedSellers(convs: ConvLike[]): ReadonlySet<string> | null {
  if (!contactFormEnabled("rfb")) return null;
  const ids = convs.map((c) => (c ? producerOf(c) : null)).filter((p): p is string => !!p);
  return ids.length === 0 ? new Set() : contactFormOnlyIds(getDb(), ids);
}

/** The seller agent of a stored conversation (the /api/live and AG-UI streams get bare messages). */
function storedSellerOf(conversationId: unknown): string | null {
  if (typeof conversationId !== "string") return null;
  try {
    const row = getDb().prepare("SELECT seller_agent_id FROM conversations WHERE id = ?").get(conversationId) as { seller_agent_id?: string | null } | undefined;
    return row?.seller_agent_id ?? null;
  } catch { return null; }
}

/**
 * A message broadcast on a live stream (/api/live, the AG-UI live stream), as
 * every listener gets it. S-A6c («strømmer»): with the switch on, a seller
 * message carrying an e-mail ALWAYS has the seller's e-mail left out (✉️ line
 * out of the text, the address out of the metadata) and no per-IP counter is
 * read or spent — an open stream tab must not use up its IP's budget
 * passively. The answer is therefore the same for every listener: the
 * callers work it out once per message. S-D2: a contact-form-only seller's
 * e-mail is always left out too. Both switches off, or a message without
 * the seller's e-mail: `msg` as given.
 */
export function messageForStream<M extends MsgLike & { conversationId?: string }>(msg: M, cache: Map<string, string | null> = new Map()): M {
  const guardOn = emailRevealGuardEnabled("rfb");
  const formOn = contactFormEnabled("rfb");
  if ((!guardOn && !formOn) || !msg || msg.senderRole !== "seller") return msg;
  const seller = storedSellerOf(msg.conversationId) ?? msg.senderAgentId ?? null;
  // S-D2: a contact-form-only seller's e-mail is always left out (no budget).
  const flagged = !guardOn && formOn && !!seller && !!contactFormOnlyIds(getDb(), [seller])?.has(seller);
  if (!guardOn && !flagged) return msg;
  const emails = sellerEmailsIn(msg, seller, cache);
  if (emails.length === 0) return msg;
  return messageWithoutEmail(msg, emails);
}

/**
 * messageForStream for one listener (kept for its callers; `req` is no longer
 * read — a stream never consults the per-IP counter, S-A6c).
 */
export function messageForListener<M extends MsgLike & { conversationId?: string }>(_req: Request, msg: M, cache: Map<string, string | null> = new Map()): M {
  return messageForStream(msg, cache);
}

/**
 * A stored conversation replayed on a stream (the AG-UI run replay). S-A6c:
 * with the switch on, every seller e-mail is left out and no per-IP counter
 * is read or spent (as withoutSellerEmailAlways). Switch off: exactly
 * guardConversationEmails (S-D2's contact-form-only sellers; headers as
 * before).
 */
export function conversationForStream<C extends ConvLike>(req: Request, res: Response, conv: C): C {
  if (emailRevealGuardEnabled("rfb")) return withoutSellerEmailAlways([conv])[0]!;
  return guardConversationEmails(req, res, [conv])[0]!;
}

/**
 * S-A6c: with the switch on, GET /api/conversations reads at most this many
 * conversations (each is a seller lookup and a counter step).
 */
export const GUARDED_CONVERSATION_LIST_MAX_LIMIT = 50;

/**
 * The `limit` GET /api/conversations reads for a `?limit=` value. Switch off:
 * exactly as before (`parseInt(raw) || 50`, no upper bound). Switch on: a
 * whole number from 1 to GUARDED_CONVERSATION_LIST_MAX_LIMIT; a larger value
 * is capped, an invalid, zero or negative one reads the cap.
 */
export function conversationListLimit(raw: unknown): number {
  const n = parseInt(raw as string) || 50;
  if (!emailRevealGuardEnabled("rfb")) return n;
  if (!Number.isFinite(n) || n < 1) return GUARDED_CONVERSATION_LIST_MAX_LIMIT;
  return Math.min(n, GUARDED_CONVERSATION_LIST_MAX_LIMIT);
}

/**
 * With the switch on: the conversations with every seller e-mail left out,
 * no budget spent — for HTML that is the same for every visitor (/samtaler,
 * the front page showcase). Switch off: `convs` as given.
 */
export function withoutSellerEmailAlways<C extends ConvLike>(stored: C[]): C[] {
  const convs = withoutHiddenContactLines(stored);
  if (emailRevealGuardEnabled("rfb")) {
    const cache = new Map<string, string | null>();
    return convs.map((c) => conversationWithoutEmail(c, cache));
  }
  // S-D2: guard off, CONTACT_FORM_RFB on → only the contact-form-only sellers' e-mail is left out.
  const flagged = flaggedSellers(convs);
  if (!flagged || flagged.size === 0) return convs;
  const cache = new Map<string, string | null>();
  return convs.map((c) => { const p = producerOf(c); return p && flagged.has(p) ? conversationWithoutEmail(c, cache) : c; });
}

/** Cache-Control for a live stream: "no-cache" as before; switch on: also private. */
export function liveStreamCacheControl(): string {
  return emailRevealGuardEnabled("rfb") ? "no-cache, private" : "no-cache";
}
