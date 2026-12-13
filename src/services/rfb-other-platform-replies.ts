// ─── rfb-other-platform-replies.ts — Opplevagent replies seen by the RFB gate ─
//
// dev-request 2026-12-05-rfb-holder-igjen-ved-negativt-svar-paa-opplevagent.
//
// The RFB cold-outreach gate (computeOutreachCandidates) sees replies given on
// RFB only (loadRfbRepliedContactEmails, same vertical). The time-based
// cross-platform cooldown lets a producer through once it has passed, and the
// blocklist / email_bounces complaint+unsubscribe already act across both
// platforms. Missing: a NEGATIVE free-text reply in an Opplevagent outreach
// thread («nei takk», «fjern», «slutt å sende») that never reached the
// blocklist. This module builds, once per gate pass, an index of such replies
// keyed on the same producer identity the cross-platform cooldown uses
// (cross-platform-match.ts: address, non-free-mail e-mail domain, website host,
// org.nr), so the gate can hold the RFB profile.
//
// What counts as an Opplevagent reply (RFB database, crm_*):
//   • an inbound message in the lane's outreach thread
//     (`opplevagent-outreach-<provider_id>`, routes/opplevelser.ts), or
//   • an inbound message in another thread of an Opplevagent ('experiences')
//     CRM contact, when the address received an Opplevagent outreach send
//     (experience_outreach_sent_log, is_test = 0).
//
// Classification, per thread — ONLY what already exists, nothing new is judged:
//   negative  «fjern» in the sender's own text (the same /\bfjern\b/ test on
//             replyOwnText() the Opplevagent opt-out classifier uses);
//             a CS reply proposal of kind fjern_steg1 / fjern_beholdes /
//             fjernet; a cs_change_requests 'removal' on the thread; the CRM
//             contact set to 'blocked'; a complaint / unsubscribe row in
//             email_bounces; isBlocked() on the address / provider website /
//             org.nr; or the provider hidden with catalog_hidden_reason
//             'remove_request'.
//   positive  a CS reply proposal of kind takk / rettelse_bekreftet / faq /
//             eierkrav_info / kontakt_kvittering / kjoper_svar, or a
//             'profile_update' change request (a correction) — and no
//             negative signal.
//   unsorted  an inbound reply with neither (incl. a proposal of kind
//             «annet»). Held like a negative one: we do not know it was not a
//             refusal.
// Negative beats unsorted beats positive, per thread and per producer.
//
// The experiences database is needed to tell which addresses got Opplevagent
// outreach and the providers' website / org.nr. Without it (null) the index is
// `unavailable`: the gate holds nobody under this rule and says so.
//
// SHADOW FIRST: the gate only holds under RFB_GATE_HOLD_NEGATIVE_OTHER_PLATFORM
// (default OFF, read per call). The shadow report (counts + names + reasons,
// never an address) is returned either way. Read-only throughout.

import { isBlocked } from "./blocklist-service";
import { isOurPlatformAddress, replyOwnText } from "./cs-inbound";
import { buildCrossPlatformIdentity, type CrossPlatformIdentity, type CrossPlatformMatch } from "./cross-platform-match";

export const RFB_GATE_HOLD_NEGATIVE_OTHER_PLATFORM_FLAG = "RFB_GATE_HOLD_NEGATIVE_OTHER_PLATFORM";

/** Env flag, read at call time. "1" / "true" / "on" = enforce; default OFF (shadow only). */
export function rfbGateHoldNegativeOtherPlatformEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const v = String(env[RFB_GATE_HOLD_NEGATIVE_OTHER_PLATFORM_FLAG] ?? "").trim().toLowerCase();
  return v === "1" || v === "true" || v === "on";
}

export type OtherPlatformReplyVerdict = "negative" | "unsorted" | "positive";

/** The gate's reason keys (suppressed_counts / shadow by_reason). */
export type OtherPlatformReplyHoldReason = "replied_negative_other_platform" | "replied_unsorted_other_platform";

export function otherPlatformHoldReason(v: OtherPlatformReplyVerdict): OtherPlatformReplyHoldReason | null {
  if (v === "negative") return "replied_negative_other_platform";
  if (v === "unsorted") return "replied_unsorted_other_platform";
  return null;
}

const SEVERITY: Record<OtherPlatformReplyVerdict, number> = { positive: 0, unsorted: 1, negative: 2 };

export const OPPLEVAGENT_OUTREACH_THREAD_PREFIX = "opplevagent-outreach-";

const NEGATIVE_PROPOSAL_KINDS: ReadonlySet<string> = new Set(["fjern_steg1", "fjern_beholdes", "fjernet"]);
const POSITIVE_PROPOSAL_KINDS: ReadonlySet<string> = new Set([
  "takk",
  "rettelse_bekreftet",
  "faq",
  "eierkrav_info",
  "kontakt_kvittering",
  "kjoper_svar",
]);
const FJERN_RE = /\bfjern\b/i;

export interface OtherPlatformReplyHit {
  verdict: OtherPlatformReplyVerdict;
}

export interface OtherPlatformReplyIndex {
  unavailable: boolean;
  /** Opplevagent reply threads seen, by verdict. */
  threads: Record<OtherPlatformReplyVerdict, number>;
  find(identity: CrossPlatformIdentity): { match: CrossPlatformMatch; hit: OtherPlatformReplyHit } | undefined;
}

function emptyIndex(unavailable: boolean): OtherPlatformReplyIndex {
  return { unavailable, threads: { negative: 0, unsorted: 0, positive: 0 }, find: () => undefined };
}

function tableHasColumn(db: any, table: string, column: string): boolean {
  try {
    return (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).some((c) => c.name === column);
  } catch {
    return false;
  }
}

/** A prepared statement, or null when the table is missing on this database. */
function tryPrepare(db: any, sql: string): any | null {
  try {
    return db.prepare(sql);
  } catch {
    return null;
  }
}

interface ThreadAcc {
  addresses: Set<string>;
  fjern: boolean;
  contactBlocked: boolean;
  providerIds: Set<string>;
}

/**
 * Build the index. `rfbDb` must be the getDb() singleton (isBlocked() reads
 * getDb()). `expDb` null → `unavailable`, an index that matches nothing.
 * `opts.removalEmails`: normalized addresses with a complaint / unsubscribe in
 * email_bounces — the gate passes the set from its own single email_bounces
 * scan (serverheng slice 5: that table is read once per run).
 */
export function buildOtherPlatformReplyIndex(
  rfbDb: any,
  expDb: any | null,
  opts: { removalEmails?: ReadonlySet<string> } = {},
): OtherPlatformReplyIndex {
  if (!expDb) return emptyIndex(true);

  // Opplevagent outreach recipients (real sends only) → provider ids.
  const providersByRecipient = new Map<string, Set<string>>();
  let providerStmt: any;
  const hasHiddenReason = tableHasColumn(expDb, "experience_providers", "catalog_hidden_reason");
  try {
    for (const r of expDb
      .prepare(
        `SELECT LOWER(TRIM(recipient_email)) AS email, provider_id
           FROM experience_outreach_sent_log
          WHERE is_test = 0 AND recipient_email IS NOT NULL AND recipient_email != ''`,
      )
      .all() as Array<{ email: string | null; provider_id: string }>) {
      if (!r.email) continue;
      let set = providersByRecipient.get(r.email);
      if (!set) providersByRecipient.set(r.email, (set = new Set()));
      set.add(r.provider_id);
    }
    providerStmt = expDb.prepare(
      `SELECT id, epost, hjemmeside, org_nr, ${hasHiddenReason ? "catalog_hidden_reason" : "NULL"} AS hidden_reason
         FROM experience_providers WHERE id = ?`,
    );
  } catch {
    // experiences schema not readable — same as no database.
    return emptyIndex(true);
  }

  // Inbound messages in Opplevagent threads (RFB database CRM).
  const hasVertical = tableHasColumn(rfbDb, "crm_contacts", "vertical_id");
  const rows = rfbDb
    .prepare(
      `SELECT m.thread_id AS thread_id, LOWER(TRIM(m.from_email)) AS from_email, m.body_text AS body_text,
              LOWER(TRIM(c.email)) AS contact_email, c.status AS contact_status,
              ${hasVertical ? "COALESCE(c.vertical_id, 'rfb')" : "'rfb'"} AS vertical
         FROM crm_messages m
         JOIN crm_threads t ON t.id = m.thread_id
         JOIN crm_contacts c ON c.id = t.contact_id
        WHERE m.direction = 'in'
          AND (m.thread_id LIKE ? ${hasVertical ? "OR COALESCE(c.vertical_id, 'rfb') = 'experiences'" : ""})`,
    )
    .all(`${OPPLEVAGENT_OUTREACH_THREAD_PREFIX}%`) as Array<{
    thread_id: string;
    from_email: string | null;
    body_text: string | null;
    contact_email: string | null;
    contact_status: string | null;
    vertical: string;
  }>;

  const threads = new Map<string, ThreadAcc>();
  for (const r of rows) {
    const isOutreachThread = r.thread_id.startsWith(OPPLEVAGENT_OUTREACH_THREAD_PREFIX);
    const addrs = [r.contact_email, r.from_email].filter(
      (e): e is string => typeof e === "string" && e.includes("@") && !isOurPlatformAddress(e),
    );
    // Outside the outreach thread: only an address that got Opplevagent outreach.
    if (!isOutreachThread && !addrs.some((a) => providersByRecipient.has(a))) continue;
    let acc = threads.get(r.thread_id);
    if (!acc) {
      acc = { addresses: new Set(), fjern: false, contactBlocked: false, providerIds: new Set() };
      threads.set(r.thread_id, acc);
      if (isOutreachThread) acc.providerIds.add(r.thread_id.slice(OPPLEVAGENT_OUTREACH_THREAD_PREFIX.length));
    }
    for (const a of addrs) {
      acc.addresses.add(a);
      for (const p of providersByRecipient.get(a) ?? []) acc.providerIds.add(p);
    }
    if (FJERN_RE.test(replyOwnText(r.body_text))) acc.fjern = true;
    if (r.contact_status === "blocked") acc.contactBlocked = true;
  }

  const proposalStmt = tryPrepare(rfbDb, `SELECT kind FROM cs_reply_proposals WHERE thread_id = ?`);
  const changeStmt = tryPrepare(rfbDb, `SELECT kind FROM cs_change_requests WHERE thread_id = ?`);
  const removalEmails = opts.removalEmails ?? new Set<string>();

  const counts: Record<OtherPlatformReplyVerdict, number> = { negative: 0, unsorted: 0, positive: 0 };
  const byKey: Record<CrossPlatformMatch, Map<string, OtherPlatformReplyHit>> = {
    email: new Map(),
    domain: new Map(),
    website: new Map(),
    org_nr: new Map(),
  };
  const put = (m: Map<string, OtherPlatformReplyHit>, key: string | null, hit: OtherPlatformReplyHit) => {
    if (!key) return;
    const prev = m.get(key);
    if (!prev || SEVERITY[hit.verdict] > SEVERITY[prev.verdict]) m.set(key, hit);
  };

  for (const [threadId, acc] of threads) {
    const providers = [...acc.providerIds]
      .map((id) => providerStmt.get(id) as { id: string; epost: string | null; hjemmeside: string | null; org_nr: string | null; hidden_reason: string | null } | undefined)
      .filter((p): p is NonNullable<typeof p> => p !== undefined);

    const proposalKinds = proposalStmt ? (proposalStmt.all(threadId) as Array<{ kind: string }>).map((p) => p.kind) : [];
    const changeKinds = changeStmt ? (changeStmt.all(threadId) as Array<{ kind: string }>).map((c) => c.kind) : [];

    let negative =
      acc.fjern ||
      acc.contactBlocked ||
      proposalKinds.some((k) => NEGATIVE_PROPOSAL_KINDS.has(k)) ||
      changeKinds.includes("removal") ||
      providers.some((p) => p.hidden_reason === "remove_request");
    if (!negative) negative = [...acc.addresses].some((a) => removalEmails.has(a));
    if (!negative) negative = [...acc.addresses].some((a) => isBlocked({ email: a }).blocked);
    if (!negative) {
      negative = providers.some(
        (p) => isBlocked({ website: p.hjemmeside ?? undefined, orgNr: p.org_nr ?? undefined }).blocked,
      );
    }
    const positive =
      proposalKinds.some((k) => POSITIVE_PROPOSAL_KINDS.has(k)) || changeKinds.includes("profile_update");
    const verdict: OtherPlatformReplyVerdict = negative ? "negative" : positive ? "positive" : "unsorted";
    counts[verdict]++;

    const hit: OtherPlatformReplyHit = { verdict };
    const identities: CrossPlatformIdentity[] = [...acc.addresses].map((a) => buildCrossPlatformIdentity({ email: a }));
    for (const p of providers) {
      identities.push(buildCrossPlatformIdentity({ email: p.epost, website: p.hjemmeside, orgNr: p.org_nr }));
    }
    for (const id of identities) {
      put(byKey.email, id.email, hit);
      put(byKey.domain, id.emailDomain, hit);
      put(byKey.website, id.website, hit);
      put(byKey.org_nr, id.orgNr, hit);
    }
  }

  return {
    unavailable: false,
    threads: counts,
    // Most severe verdict on any identity key; `match` is the strongest key that gave it.
    find(identity) {
      let best: { match: CrossPlatformMatch; hit: OtherPlatformReplyHit } | undefined;
      const probe = (match: CrossPlatformMatch, key: string | null) => {
        const hit = key ? byKey[match].get(key) : undefined;
        if (hit && (!best || SEVERITY[hit.verdict] > SEVERITY[best.hit.verdict])) best = { match, hit };
      };
      probe("email", identity.email);
      probe("domain", identity.emailDomain);
      probe("website", identity.website);
      probe("org_nr", identity.orgNr);
      return best;
    },
  };
}

// ── Shadow report (always returned by the gate; never an e-mail address) ─────

export const OTHER_PLATFORM_REPLY_SHADOW_EXAMPLES = 20;

export interface OtherPlatformReplyShadow {
  flag: string;
  flag_enabled: boolean;
  /** True when the experiences database was not available: nothing was (or would be) held. */
  unavailable: boolean;
  /** Profiles that pass every other suppression and that this rule holds (flag on) / would hold (flag off). */
  would_hold: number;
  by_reason: Record<OtherPlatformReplyHoldReason, number>;
  /** Profiles that pass every other suppression and match only a positive Opplevagent reply: never held by this rule. */
  positive_not_held: number;
  /** Opplevagent reply threads seen this pass, by verdict. */
  reply_threads: Record<OtherPlatformReplyVerdict, number>;
  examples: Array<{ agent_id: string; name: string; reason: OtherPlatformReplyHoldReason; match: CrossPlatformMatch }>;
  truncated: boolean;
}

export function createOtherPlatformReplyShadow(flagEnabled: boolean, index: OtherPlatformReplyIndex | null): OtherPlatformReplyShadow {
  return {
    flag: RFB_GATE_HOLD_NEGATIVE_OTHER_PLATFORM_FLAG,
    flag_enabled: flagEnabled,
    unavailable: index === null || index.unavailable,
    would_hold: 0,
    by_reason: { replied_negative_other_platform: 0, replied_unsorted_other_platform: 0 },
    positive_not_held: 0,
    reply_threads: index ? { ...index.threads } : { negative: 0, unsorted: 0, positive: 0 },
    examples: [],
    truncated: false,
  };
}

/** Record a profile that would otherwise be a candidate and matches an Opplevagent reply. */
export function recordOtherPlatformReplyShadow(
  shadow: OtherPlatformReplyShadow,
  row: { agent_id: string; name: string },
  found: { match: CrossPlatformMatch; hit: OtherPlatformReplyHit },
): void {
  const reason = otherPlatformHoldReason(found.hit.verdict);
  if (!reason) {
    shadow.positive_not_held++;
    return;
  }
  shadow.would_hold++;
  shadow.by_reason[reason]++;
  if (shadow.examples.length < OTHER_PLATFORM_REPLY_SHADOW_EXAMPLES) {
    shadow.examples.push({ agent_id: row.agent_id, name: row.name, reason, match: found.match });
  } else {
    shadow.truncated = true;
  }
}
