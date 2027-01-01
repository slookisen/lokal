import express, { Router, Request, Response } from "express";
import crypto from "crypto";
import { getDb } from "../database/init";
import {
  verifyOwnerSession, isVerifiedOwner, OWNER_NOT_VERIFIED_MESSAGE, portalWriteRefusedPage,
  portalShell, ownerNotVerifiedPage,
  ownerOrderEmailEnabledFor, currentOrderRecipient, pendingOrderEmailChange, requestOwnerOrderEmailChange,
  parseResumeDate, ownerUnifiedSessionEnabledFor, ownerEmailNeedsClaimantLoginPage,
} from "./owner-portal";
import { isCrossSiteWrite } from "../middleware/same-origin-write";
import { ownerFeatureAccess } from "../owner-features/feature-tiers";
import { OWNER_FEATURE_GROUPS, OWNER_FEATURE_REGISTRY, ownerFeatureEntryForEnv, ownerFeatureStatus, visibleOwnerFeatureOptions, type OwnerFeatureEntry } from "../owner-features/registry";
import {
  orderRequirementText,
  readOrderReadiness,
  resolveOwnerFeatures,
  setOwnerFeatureValue,
  webshopEnableBlockReason,
  ownerFeatureConditionReason,
  type ResolvedOwnerFeature,
  type OwnerFeatureSubject,
} from "../owner-features/resolve";
import { SlidingWindowCap } from "../services/a2a-traffic-classifier";
import {
  applyOwnerLevel,
  applyOwnerSingleChange,
  answerOwnerNewsQuestion,
  batchKeys,
  currentOwnerLevel,
  findOwnerLevel,
  readOwnerLevelChoiceFor,
  getOwnerChangeBatch,
  latestUndoableBatch,
  ownerFeatureChangeLog,
  previewOwnerLevel,
  readOwnerNewsState,
  undoOwnerChange,
  type OwnerNewsAnswer,
} from "../owner-features/changes";
import {
  OWNER_NEWS_ANSWER_TEXT, OWNER_NEWS_CONSENT_VERSION, OWNER_NEWS_PLACEMENTS, OWNER_NEWS_PLACEMENT_OVERVIEW, OWNER_NEWS_PLACEMENT_QUESTION, OWNER_NEWS_PLACEMENT_ROW,
  type OwnerNewsPlacement,
} from "../owner-features/news-consent";
import { OWNER_PAGE_AFFILIATIONS_GROUP, OWNER_PAGE_AFFILIATIONS_KEY, OWNER_PAGE_ORDERS_KEY, type OwnerPageAffiliations, formatOwnerFeatureValue, ownerPageStatsFrom, renderOwnerFeaturesPageBody, renderOwnerFeaturesPageFragment, type OwnerPageModel, type OwnerPageNotice, type OwnerPageStats } from "../owner-features/page";
import { OWNER_FRAGMENT_HEADER } from "../owner-ui/enhance";
import { ownerDashboardActiveFor, ownerItemsPagePath, ownerShellStatsHref, ownerStatsPagePath, renderOwnerShellStart } from "../owner-ui/shell";
import { ownerOverviewNewsBack, type OwnerOverviewNewsResult } from "../owner-ui/overview";
import { ownerActionCounts, ownerItemsPageActiveFor, ownerStatsPageActiveFor } from "../owner-ui/overview-data";
import {
  OWNER_ANCHOR_FALLBACK, OWNER_ANCHOR_LEVEL, OWNER_ANCHOR_LEVEL_PREVIEW, OWNER_ANCHOR_NEWS_QUESTION, OWNER_ANCHOR_PLANNED,
  isOwnerPageAnchor, ownerBatchAnchor, ownerPageTail, ownerPlannedAnchor, ownerRowAnchor, ownerUndoAnchor,
  parseOwnerFragmentParam, withOwnerFragment,
} from "../owner-features/anchors";
import { getOwnerStats } from "../services/owner-stats-service";
import { ownerReportFigures } from "../services/owner-report-figures";
import { OWNER_ORDERS_NO_ITEMS, OWNER_ORDERS_NOT_READY_LEAD } from "../owner-features/order-texts";
import { publicStatsMinViews } from "../services/public-stats-threshold";
import { slugify } from "../utils/slug";
import { findOwnerFeature } from "../owner-features/registry";
import { readOwnerFeatureInterest, recordOwnerFeatureInterest } from "../owner-features/interest";
import { countOrderableProducts, orderCapNewPerBuyerPerDay, orderCapNewPerDay, orderCapOpenPerBuyer, orderCapProducerCeilingPerDay } from "../services/cart-service";
import { ownerOrderabilityPortalEnabledFor } from "../services/owner-orderability";
import { readOrderNotificationsOptIn, writeOrderNotificationsOptIn } from "../services/order-opt-in";
import { OWNER_PAUSE_TABLE } from "../services/agent-visibility";
import { orderReminderHours, orderAutocancelHours } from "../services/order-followups";
import { isOrderCapNoticeEnabled, isOrderCapV2Enabled } from "../services/order-cap-notice";
import { AUTO_CONFIRM_GUARD_TEXTS, autoConfirmGuardFor, keepAutoConfirm } from "../services/order-auto-confirm-guard";
import { ownerDailyCapFor } from "../owner-features/daily-cap";
import { isBuyerReceiptsEnabled } from "../services/order-receipt-service";
import { OWNER_AFFILIATION_HIDDEN_FIELD } from "./owner-audit-log";
import { affiliationsPerItemEnabled, affiliationsSwitchOffAgentIds, debioSwitchOffAgentIds } from "../owner-features/enforce";
import { producerAffiliationRows } from "../services/producer-affiliations";
import { debioStatusShownFor } from "../services/knowledge-service";
import { safeTodayFacts, safeTodayText } from "../owner-features/today-facts";

// ─────────────────────────────────────────────────────────────────
// «Mine valg» owner API — dev-request 2026-10-22-rfb-mine-valg-eierbrytere S2a
// ─────────────────────────────────────────────────────────────────
//   GET /api/owner/:id/features        → every registry entry, resolved
//   PUT /api/owner/:id/features/:key   { value } → 200 new state | 400 invalid
//       value | 409 blocked (reason + reason_en) | 404 unknown key | 429
//
// Every call: allowlist (OWNER_FEATURES_ALLOWED_SUBJECTS, `rfb:<agents.id>`;
// not listed / unset → 404, nothing read or written) → owner session (none →
// 401) → isVerifiedOwner (the same predicate as the other owner endpoints;
// an e-mail-match session without verified ownership → 403). PUT also gets
// the Origin check the /eier form routes use and a per-session write limit.
// S2b adds the «Mine valg» page under /eier/:agentId/valg (below), behind the
// same allowlist and checks.

const router = Router();
const VERTICAL = "rfb" as const;

/** Per-session write limit: 30 PUTs per minute per session token. */
export const OWNER_FEATURES_WRITES_PER_MINUTE = 30;
const writeCap = new SlidingWindowCap(OWNER_FEATURES_WRITES_PER_MINUTE, 60 * 1000);

export function __resetOwnerFeaturesRateLimitForTesting(): void {
  writeCap.reset();
}

function notFound(res: Response) {
  return res.status(404).json({ success: false, error: "not_found" });
}

type Gate =
  | { ok: true; agentId: string; token: string }
  | { ok: false; send: (res: Response) => Response };

function gate(req: Request): Gate {
  const agentId = String(req.params.id || "");
  if (!ownerFeatureAccess("mine_valg", VERTICAL, agentId).allowed) return { ok: false, send: notFound };
  const session = verifyOwnerSession(req);
  if (!session.valid || !session.token) {
    return {
      ok: false,
      send: (res) => res.status(401).json({ success: false, error: "session_invalid", message: "Din sesjon er utløpt. Logg inn på nytt." }),
    };
  }
  if (!isVerifiedOwner(agentId, session)) {
    const body = session.agentId === agentId
      ? { success: false, error: "ownership_not_verified", message: OWNER_NOT_VERIFIED_MESSAGE }
      : { success: false, error: "forbidden", message: "Du har ikke tilgang til denne agenten." };
    return { ok: false, send: (res) => res.status(403).json(body) };
  }
  return { ok: true, agentId, token: session.token };
}

export function featureJson(entry: OwnerFeatureEntry, r: ResolvedOwnerFeature, subject: OwnerFeatureSubject) {
  // A liveFlag entry with its flag off: the pre-live default / options / since.
  const e = ownerFeatureEntryForEnv(entry);
  const todayText = e.today ? safeTodayText(e, safeTodayFacts()) : null;
  return {
    key: e.key,
    group: e.group,
    type: e.type,
    // A hidden option (auto.updates «Foreslå til meg») is never offered.
    ...(e.options ? { options: visibleOwnerFeatureOptions(e) } : {}),
    ...(e.min !== undefined ? { min: e.min } : {}),
    ...(e.max !== undefined ? { max: e.max } : {}),
    ...(e.nullable ? { nullable: true } : {}),
    // T17: orders.daily_cap while it is live.
    ...(e.nullLabel ? { null_label: e.nullLabel } : {}),
    ...(e.suggestions ? { suggestions: e.suggestions } : {}),
    label: e.label,
    description: e.description,
    ...(todayText ? { today: todayText } : {}),
    status: ownerFeatureStatus(e),
    advanced: e.advanced,
    consent: e.consent,
    outward: e.outward,
    confirm_on: e.confirmOn ?? null,
    confirm_off: e.confirmOff ?? null,
    requires: e.requires,
    since: e.since,
    surfaces: e.surfaces,
    value: r.value,
    default: subject.segment === "owner" ? e.default.owner : e.default.unclaimed,
    source: r.source,
    changeable: r.changeable,
    reason: r.reason,
  };
}

function sessionEmail(token: string): string | null {
  try {
    const row = getDb().prepare("SELECT email FROM magic_links WHERE token = ?").get(token) as { email?: string } | undefined;
    return row?.email ?? null;
  } catch {
    return null;
  }
}

router.get("/api/owner/:id/features", (req: Request, res: Response) => {
  try {
    const g = gate(req);
    if (!g.ok) return g.send(res);
    const resolved = resolveOwnerFeatures(VERTICAL, g.agentId);
    if (!resolved.subject.exists) return notFound(res);
    res.setHeader("Cache-Control", "no-store");
    return res.json({
      success: true,
      vertical: VERTICAL,
      subject_id: g.agentId,
      segment: resolved.subject.segment,
      groups: OWNER_FEATURE_GROUPS,
      features: OWNER_FEATURE_REGISTRY.map((e) => featureJson(e, resolved.byKey[e.key], resolved.subject)),
    });
  } catch (e: any) {
    console.error("[owner-features] GET features failed:", e);
    return res.status(500).json({ success: false, error: "server_error" });
  }
});

router.put("/api/owner/:id/features/:key", (req: Request, res: Response) => {
  try {
    const g = gate(req);
    if (!g.ok) return g.send(res);
    if (isCrossSiteWrite(req, "/api/owner/:id/features/:key")) return res.status(403).json({ success: false, error: "cross_site" });
    const capKey = crypto.createHash("sha256").update(g.token).digest("hex");
    if (writeCap.isOver(capKey)) {
      return res.status(429).json({ success: false, error: "rate_limited", message: "For mange endringer. Prøv igjen om litt." });
    }
    writeCap.record(capKey);

    const key = String(req.params.key || "");
    const body = req.body && typeof req.body === "object" ? req.body : {};
    if (!Object.prototype.hasOwnProperty.call(body, "value")) {
      return res.status(400).json({ success: false, error: "invalid_value", reason: "Mangler verdi.", reason_en: "Missing value." });
    }
    const out = setOwnerFeatureValue(VERTICAL, g.agentId, key, body.value, { actor: "owner", detail: sessionEmail(g.token) });
    switch (out.kind) {
      case "unknown_key":
        return res.status(404).json({ success: false, error: "unknown_key" });
      case "not_found":
        return notFound(res);
      case "invalid_value":
        return res.status(400).json({ success: false, error: "invalid_value", key, reason: out.reason.no, reason_en: out.reason.en });
      case "blocked":
        return res.status(409).json({ success: false, error: out.block, key, reason: out.reason.no, reason_en: out.reason.en });
      case "ok": {
        const resolved = resolveOwnerFeatures(VERTICAL, g.agentId);
        const e = OWNER_FEATURE_REGISTRY.find((x) => x.key === key)!;
        if (out.changed) console.log(`[owner-features] owner set ${key} for agent ${g.agentId}`);
        res.setHeader("Cache-Control", "no-store");
        return res.json({ success: true, changed: out.changed, feature: featureJson(e, resolved.byKey[key], resolved.subject) });
      }
    }
  } catch (e: any) {
    console.error("[owner-features] PUT feature failed:", e);
    return res.status(500).json({ success: false, error: "server_error" });
  }
});

// ─────────────────────────────────────────────────────────────────
// «Mine valg» page — dev-request 2026-10-22-rfb-mine-valg-eierbrytere S2b
// ─────────────────────────────────────────────────────────────────
//   GET  /eier/:agentId/valg            the page (?niva= level confirm panel,
//                                       ?bekreft=&verdi= switch confirm panel,
//                                       ?side= change-log page, ?endret= /
//                                       ?melding= the message at the bottom;
//                                       T9: ?fragment=<region>[,…] only those
//                                       regions, unknown id → 404)
//   POST /eier/:agentId/valg/sett       { key, value[, confirmed] } one entry
//   POST /eier/:agentId/valg/behold-automatisk { fra } T18b-3a: «Behold
//                                       automatisk» on the guard's question
//   POST /eier/:agentId/valg/niva       { level, confirmed } apply a level
//   POST /eier/:agentId/valg/angre      { batch } undo the newest change
//   POST /eier/:agentId/valg/intro      { answer: yes|later|never } the
//                                       «Nyheter og tips» question (T7)
// Same order of checks as the API: allowlist (404) → owner session (401) →
// isVerifiedOwner (403) → [POST] Origin check (403) → per-session write limit
// (shared with PUT: the PUT answers 429, a page POST 303 «For mange
// endringer», T5). Every write goes through setOwnerFeatureValue.
// POSTs answer 303 back to the page; nothing is e-mailed.
// T5 (anchor contract, owner-features/anchors.ts): every outcome after the
// session checks — saved, no change, refused, invalid, rate-limited, failed —
// is a 303 with the anchor of the card or row the form sits in, and a message
// carries `ved=<id>` so it is shown there. Only the gate (404/401/403) and the
// cross-site refusal (403) answer with their own page.

function pagePath(agentId: string, tail = ""): string {
  return `/eier/${encodeURIComponent(agentId)}/valg${tail}`;
}

function simplePage(status: number, title: string, html: string) {
  return (res: Response) => res.status(status).send(portalShell(title, `<div class="ep-card">${html}</div>`));
}

function pageGate(req: Request): Gate {
  const agentId = String((req.params as any).agentId || "");
  if (!ownerFeatureAccess("mine_valg", VERTICAL, agentId).allowed) {
    return { ok: false, send: simplePage(404, "Fant ikke siden", `<h1>Fant ikke siden</h1>`) };
  }
  const session = verifyOwnerSession(req);
  if (!session.valid || !session.token) {
    return {
      ok: false,
      send: simplePage(401, "Logg inn", `<h1>Logg inn</h1><p>Din sesjon er utløpt. <a href="/eier/${encodeURIComponent(agentId)}">Logg inn på nytt</a>.</p>`),
    };
  }
  if (!isVerifiedOwner(agentId, session)) {
    if (session.agentId === agentId) return { ok: false, send: (res) => res.status(403).send(ownerNotVerifiedPage(agentId)) };
    return { ok: false, send: simplePage(403, "Ingen tilgang", `<h1>Ingen tilgang</h1><p>Du har ikke tilgang til denne produsenten.</p>`) };
  }
  return { ok: true, agentId, token: session.token };
}

/**
 * T5: 303 back to the page — `query` with the message placed at `anchor`, and
 * `#anchor`. T9: a POST sent by the script with `?fragment=` passes it on.
 */
function backTo(res: Response, agentId: string, query: string, anchor: string, opts: { place?: boolean } = {}): Response {
  res.redirect(303, pagePath(agentId, ownerPageTail(withOwnerFragment(query, (res as any).req), anchor, opts)));
  return res;
}

/**
 * Origin check + per-session write limit for the page's POSTs. Over the
 * limit (T5): 303 back to `anchor` with «For mange endringer».
 */
function pageWriteGuard(req: Request, token: string, anchor: string | (() => string)): ((res: Response) => Response) | null {
  if (isCrossSiteWrite(req)) {
    const agentId = String((req.params as any).agentId || "");
    return (res: Response) => res.status(403).send(portalWriteRefusedPage(pagePath(agentId), "Tilbake til Mine valg"));
  }
  const capKey = crypto.createHash("sha256").update(token).digest("hex");
  if (writeCap.isOver(capKey)) {
    const agentId = String((req.params as any).agentId || "");
    const at = typeof anchor === "function" ? anchor() : anchor;
    return (res: Response) => backTo(res, agentId, "melding=for_mange", at);
  }
  writeCap.record(capKey);
  return null;
}

/** The owner may try a write (setOwnerFeatureValue decides): changeable, or only a requirement missing (turning off is allowed). */
function canAttempt(r: ResolvedOwnerFeature | undefined): boolean {
  return !!r && (r.changeable || r.block === "requirement_not_met");
}

/** Form text → the typed value setOwnerFeatureValue validates. */
function formValue(e: OwnerFeatureEntry, raw: unknown): unknown {
  const s = typeof raw === "string" ? raw : "";
  switch (e.type) {
    case "switch":
      return s === "true" ? true : s === "false" ? false : s;
    case "number": {
      if (s.trim() === "") return e.nullable ? null : s;
      const n = Number(s);
      return Number.isFinite(n) ? n : s;
    }
    case "email":
    case "date":
      return s.trim() === "" && e.nullable ? null : s;
    default:
      return s;
  }
}

const PAGE_MESSAGES: Record<string, { ok: boolean; text: string }> = {
  ingen_endring: { ok: true, text: "Ingen endring — valget var allerede slik." },
  angret: { ok: true, text: "Endringen er angret." },
  angre_umulig: { ok: false, text: "Denne endringen kan ikke angres lenger." },
  angre_endret: { ok: false, text: "Endringen kan ikke angres fordi valget er endret siden." },
  // T7: the «Nyheter og tips» answers (shown in the group / the row).
  intro_ja: { ok: true, text: OWNER_NEWS_ANSWER_TEXT.yes },
  intro_ikke_na: { ok: true, text: OWNER_NEWS_ANSWER_TEXT.later },
  intro_nei: { ok: true, text: OWNER_NEWS_ANSWER_TEXT.never },
  ugyldig: { ok: false, text: "Verdien er ikke gyldig." },
  feil: { ok: false, text: "Klarte ikke å lagre. Prøv igjen." },
  for_mange: { ok: false, text: "For mange endringer. Prøv igjen om litt." },
  // S2e
  niva_valgt: { ok: true, text: "Nivået er valgt. Valgene dine var allerede slik, så ingenting annet er endret." },
  interesse: { ok: true, text: "Takk! Vi har notert at du vil ha dette. Ingenting er endret, og vi sender ingen e-post nå." },
  interesse_finnes: { ok: true, text: "Du har allerede sagt fra om dette." },
  ugyldig_dato: { ok: false, text: "Tilbakedato må være en dato fram i tid (innen ett år). Ingenting er endret." },
  ordre_epost_sendt: { ok: true, text: "Vi har sendt en bekreftelse til den nye adressen. Bestillinger går til den gamle adressen til lenken er brukt." },
  ordre_epost_ugyldig: { ok: false, text: "Skriv inn en gyldig e-postadresse." },
  ordre_epost_samme: { ok: false, text: "Bestillinger sendes allerede til denne adressen." },
  ordre_epost_sperret: { ok: false, text: "Vi kan ikke sende bestillinger til denne adressen. Kontakt kontakt@rettfrabonden.com." },
  ordre_epost_grense: { ok: false, text: "For mange forsøk. Prøv igjen om en time." },
  ordre_epost_feil: { ok: false, text: "Klarte ikke å sende bekreftelsen. Prøv igjen senere." },
  ordre_epost_av: { ok: false, text: "Adressen for bestillinger kan ikke endres her nå." },
  // T18b-3a: «Behold automatisk».
  automatisk_beholdt: { ok: true, text: AUTO_CONFIRM_GUARD_TEXTS.kept },
  // S3-2: one affiliation hidden / shown again.
  tilknytning_skjult: { ok: true, text: "Tilknytningen er skjult. Den vises ikke lenger på profilen din." },
  tilknytning_vist: { ok: true, text: "Tilknytningen vises igjen på profilen din." },
};

/** S2e: requestOwnerOrderEmailChange error → page message. */
const ORDER_EMAIL_MESSAGES: Record<string, string> = {
  invalid_email: "ordre_epost_ugyldig",
  same_email: "ordre_epost_samme",
  email_blocked: "ordre_epost_sperret",
  rate_limited: "ordre_epost_grense",
  not_found: "ordre_epost_av",
};

class OrderableRollback extends Error {
  constructor() { super("orderable count rollback"); }
}

/**
 * S2e (v2 principle 4, AC28): how many of the producer's items can be ordered
 * — rows that pass cart-service isRowOrderableForRealOrder() (the same check
 * the order flow uses), counted by cart-service countOrderableProducts().
 * The check stands above the orders switch, so while
 * orders are off it is evaluated as if they were on: the opt-in column is set
 * inside a transaction that is always rolled back (nothing is kept, the same
 * pattern as the level preview). isEligibleForRealOrder() is not changed.
 */
export function countOwnerOrderableItems(agentId: string, db: any = getDb(), now: Date = new Date()): number {
  // B1: the one count (cart-service countOrderableProducts = rows the gate accepts).
  const count = (): number => countOrderableProducts(agentId, db, now);
  const optIn = readOrderNotificationsOptIn(db, agentId);
  if (optIn === null) return 0;
  if (optIn) return count();
  let n = 0;
  try {
    db.transaction(() => {
      writeOrderNotificationsOptIn(db, agentId, true);
      n = count();
      throw new OrderableRollback();
    })();
  } catch (e) {
    if (!(e instanceof OrderableRollback)) throw e;
  }
  return n;
}

/** Where the owner edits the items (the Varer page, the unified session's portal card, else /selger). */
function itemsHref(agentId: string): string {
  const id = encodeURIComponent(agentId);
  // Tekstpakke B (N2): with the Varer page (T15c), «Gå til varene dine» goes there.
  if (ownerItemsPageActiveFor(agentId, true)) return ownerItemsPagePath(agentId);
  // B1: with the orderability card on, it is the place to make items orderable.
  if (ownerOrderabilityPortalEnabledFor(agentId)) return `/eier/${id}/portal#bestillbare-varer`;
  return ownerUnifiedSessionEnabledFor(agentId) ? `/eier/${id}/portal#produkter` : `/selger?agent=${id}`;
}

/**
 * FAQ anchor for the orders explanation («Les mer»). The page
 * /for-produsenter#bestillinger is not published yet, so this is null and the
 * row shows only the inline text (v2 principle 4). Set it when the page ships.
 */
export const ORDERS_FAQ_URL: string | null = null;

/** «Se all statistikk»: the Statistikk tab in /selger (selger.html opens it on #statistikk). */
export function ownerStatsHref(agentId: string): string {
  return ownerShellStatsHref(agentId);
}

/**
 * S2f: the statistics block's numbers — the /selger Statistikk tab's own
 * payload (getOwnerStats, same path derivation as GET /api/agents/:id/
 * owner-stats) plus the profile fields the tip looks at. null = the read
 * failed (the block says so).
 */
export function ownerPageStats(agentId: string, agentName: string, db: any = getDb()): OwnerPageStats | null {
  try {
    const s = getOwnerStats(db, agentId, `/produsent/${slugify(agentName)}`);
    const profile = db.prepare(`SELECT opening_hours, products, about, phone, website FROM agent_knowledge WHERE agent_id = ?`).get(agentId) as any;
    return ownerPageStatsFrom(s, { minPublicViews: publicStatsMinViews(), profile: profile ?? null });
  } catch (e) {
    console.error("[owner-features] statistics block read failed:", e);
    return null;
  }
}

function currentPauseUntil(agentId: string): string | null {
  try {
    const row = getDb().prepare(`SELECT pause_until FROM ${OWNER_PAUSE_TABLE} WHERE agent_id = ?`).get(agentId) as { pause_until?: string | null } | undefined;
    return row?.pause_until ?? null;
  } catch {
    return null;
  }
}

function batchNotice(agentId: string, batchId: number): OwnerPageNotice | null {
  const batch = getOwnerChangeBatch(VERTICAL, agentId, batchId);
  if (!batch) return null;
  const db = getDb();
  const rows = db
    .prepare(`SELECT key, new_json FROM owner_feature_audit WHERE vertical = ? AND subject_id = ? AND id BETWEEN ? AND ? ORDER BY id`)
    .all(VERTICAL, agentId, batch.first_audit_id, batch.last_audit_id) as Array<{ key: string; new_json: string | null }>;
  const parts = rows.map((r) => {
    const e = findOwnerFeature(r.key);
    let v: any = null;
    try { v = r.new_json == null ? null : JSON.parse(r.new_json); } catch { v = null; }
    return `«${e ? e.label.no : r.key}» er ${formatOwnerFeatureValue(e, v)}`;
  });
  let text: string;
  if (batch.kind === "level") {
    const l = findOwnerLevel(batch.level);
    text = `Du har valgt «${l ? l.label.no : "nivå"}». Lagret: ${parts.join(", ")}.`;
  } else if (batch.kind === "undo") {
    text = `Angret. ${parts.join(", ")}.`;
  } else {
    text = `Lagret: ${parts.join(", ")}.`;
  }
  const undoable = latestUndoableBatch(VERTICAL, agentId);
  return { ok: true, text, undoBatchId: undoable && undoable.id === batch.id ? batch.id : null };
}

/** T7: is batch `batchId` a single comms.news change (not an undo, not a level)? */
function isNewsBatch(agentId: string, batchId: number): boolean {
  const batch = getOwnerChangeBatch(VERTICAL, agentId, batchId);
  if (!batch || batch.kind !== "single") return false;
  const keys = batchKeys(batch);
  return keys.length === 1 && keys[0] === "comms.news";
}

// ─────────────────────────────────────────────────────────────────
// «Mine valg» S3-2 — the owner hides single affiliations
// ─────────────────────────────────────────────────────────────────
// Gate: affiliationsPerItemEnabled (OWNER_FEATURES_ENFORCE AND the mine_valg
// allowlist AND auto.affiliations live). Outside it the page shows no list
// and POST /valg/tilknytning answers 404 without writing. The list is the
// producer page's own selection (services/producer-affiliations.ts) with the
// hidden rows included, so a hidden one can be shown again.

/** The selection the producer page uses: organic-claim umbrellas only with a valid Debio status (and auto.debio not off). */
function ownerAffiliationRows(db: any, agentId: string) {
  const organicShown = !debioSwitchOffAgentIds([agentId], { db }).has(agentId) && debioStatusShownFor(agentId);
  return producerAffiliationRows(db, agentId, { organicShown, ownerHidden: "include" });
}

/** The page's list; null = gate shut (no list) or the read failed (logged). */
function ownerPageAffiliations(db: any, agentId: string, resolved: { byKey: Record<string, ResolvedOwnerFeature> }): OwnerPageAffiliations | null {
  if (!affiliationsPerItemEnabled(agentId, { db })) return null;
  try {
    const items = ownerAffiliationRows(db, agentId).map((r) => ({
      umbrellaId: String(r.umbrella_id), name: String(r.umbrella_name || ""), hidden: !!r.owner_hidden_at,
    }));
    const r = resolved.byKey[OWNER_PAGE_AFFILIATIONS_KEY];
    // What the producer page does (enforce.ts, same gate): the switch off → none shown.
    return { items, switchOff: affiliationsSwitchOffAgentIds([agentId], { db }).has(agentId), locked: affiliationsLocked(r) };
  } catch (e) {
    console.error("[owner-features] affiliation list read failed:", e);
    return null;
  }
}

/** An admin lock (or the kill switch) on auto.affiliations also locks the single rows, as /valg/sett refuses a locked key. */
function affiliationsLocked(r: ResolvedOwnerFeature | undefined): boolean {
  return !!r && (r.block === "admin_locked" || r.block === "killswitch");
}

/** Where the list stands: the switch row once it is built, else its group card. */
function affiliationsAnchor(): string {
  const e = findOwnerFeature(OWNER_PAGE_AFFILIATIONS_KEY);
  return e && ownerFeatureStatus(e) !== "coming_soon" ? ownerRowAnchor(e.key) : `gruppe-${OWNER_PAGE_AFFILIATIONS_GROUP}`;
}

router.get("/eier/:agentId/valg", (req: Request, res: Response) => {
  try {
    const g = pageGate(req);
    if (!g.ok) return g.send(res);
    const agentId = g.agentId;
    const db = getDb();
    const agent = db.prepare("SELECT id, name FROM agents WHERE id = ?").get(agentId) as { id: string; name: string } | undefined;
    if (!agent) return simplePage(404, "Fant ikke siden", `<h1>Fant ikke siden</h1>`)(res);
    const resolved = resolveOwnerFeatures(VERTICAL, agentId);
    const q = req.query as Record<string, unknown>;
    const qs = (k: string) => (typeof q[k] === "string" ? (q[k] as string) : "");
    // Only own keys are looked up (never prototype names from the query).
    const own = <T>(o: Record<string, T>, k: string): T | undefined =>
      (Object.prototype.hasOwnProperty.call(o, k) ? o[k] : undefined);
    const resolvedKey = (k: string) => own(resolved.byKey, k);
    // Småfeil punkt 2 (styret T9): what is missing before the owner can take
    // orders — cart-service orderReadiness() (the gate as it answers with
    // orders on; nothing is kept), read once, the profile's reasons in
    // ORDER_REQUIREMENT_TEXTS (unchanged).
    let readinessRead: { ready: boolean; missing: string[]; orderableIfOn: number } | null = null;
    const readiness = () => (readinessRead ??= readOrderReadiness(db, agentId));
    const missingTexts = () => (readiness().ready ? [] : readiness().missing.map((c) => orderRequirementText(c).no));

    let notice: OwnerPageNotice | null = null;
    // T5: the card or row the message stands in (`ved=`, or the saved batch's own row/card).
    let noticeAt: string | null = isOwnerPageAnchor(qs("ved")) ? qs("ved") : null;
    const changedId = Number.parseInt(qs("endret"), 10);
    if (Number.isFinite(changedId) && changedId > 0) {
      notice = batchNotice(agentId, changedId);
      if (notice && !noticeAt) noticeAt = ownerBatchAnchor(VERTICAL, agentId, changedId, db);
      // T7: «Ja takk» says so in its own words («Angre» stays on the message) —
      // only when that batch is the comms.news change; else the normal message.
      if (notice && qs("melding") === "intro_ja" && isNewsBatch(agentId, changedId)) notice = { ...notice, text: OWNER_NEWS_ANSWER_TEXT.yes };
    }
    const msg = own(PAGE_MESSAGES, qs("melding"));
    if (!notice && msg) notice = { ok: msg.ok, text: msg.text };
    if (!notice && qs("melding") === "sperret") {
      const r = resolvedKey(qs("nokkel"));
      // «Kjøp i nettbutikken» skive 2: a refused switch-on of orders.webshop /
      // orders.enabled names why (T4 / T5 / T6); every other refusal as before.
      const webshopWhy = r && r.value !== true ? webshopEnableBlockReason(VERTICAL, agentId, r.key, { db }) : null;
      const why = r?.reason ?? webshopWhy;
      // Småfeil punkt 2 (styret T9): a refused switch-on of orders names what
      // is missing (profile first, then the items), as on the page before the
      // attempt — never the generic text alone. A lock, a coming-soon state or
      // a webshop refusal keeps its own text.
      const orderCase = !!r && r.key === OWNER_PAGE_ORDERS_KEY && r.value !== true && !webshopWhy
        && (r.block === null || r.block === "requirement_not_met");
      const orderLines = orderCase ? missingTexts() : [];
      if (orderLines.length && readiness().orderableIfOn <= 0) orderLines.push(OWNER_ORDERS_NO_ITEMS);
      notice = orderLines.length ? { ok: false, text: OWNER_ORDERS_NOT_READY_LEAD, lines: orderLines }
        : why ? { ok: false, text: `Kan ikke endres: ${why.no}` }
        : { ok: false, text: "Dette valget kan ikke endres nå." };
    }
    if (!notice && qs("melding") === "hoppet") {
      const reasons = qs("nokkel").split(",").map((k) => resolvedKey(k)).filter((r) => r && r.reason)
        .map((r) => `«${findOwnerFeature(r!.key)?.label.no ?? r!.key}»: ${r!.reason!.no}`);
      notice = { ok: false, text: reasons.length ? `Ingenting ble endret. ${reasons.join(" ")}` : "Ingenting ble endret." };
    }

    let confirm: { key: string; value: boolean } | null = null;
    const ck = qs("bekreft");
    if (ck && canAttempt(resolvedKey(ck))) confirm = { key: ck, value: qs("verdi") === "1" };
    const levelPreview = findOwnerLevel(qs("niva")) ? previewOwnerLevel(VERTICAL, agentId, qs("niva")) : null;

    const page = Number.parseInt(qs("side"), 10);
    const log = ownerFeatureChangeLog(VERTICAL, agentId, Number.isFinite(page) ? page : 1);
    // T7: the «Nyheter og tips» question (top of #gruppe-comms) and the row's
    // «Du sa ja/nei {dato}» — read only, a GET writes nothing.
    const news = readOwnerNewsState(VERTICAL, agentId, resolved, { db });
    // T15a/T15b: the shared owner shell — flag + allowlist (pageGate) + verified owner (pageGate).
    // With it on, the news question stands on «Oversikt» (the portal), not here.
    const dashboard = ownerDashboardActiveFor(VERTICAL, agentId, true);
    let orderable: { count: number; itemsHref: string; missing?: string[] } | null = null;
    try {
      // Småfeil punkt 2: with the profile not ready the count is the items
      // that pass every product check (orderable_if_on), so an owner with an
      // item in stock is never told that items are missing.
      const ready = readiness().ready;
      orderable = {
        count: ready ? countOwnerOrderableItems(agentId, db) : readiness().orderableIfOn,
        itemsHref: itemsHref(agentId),
        missing: missingTexts(),
      };
    } catch (e) {
      console.error("[owner-features] orderable count failed:", e);
      orderable = null;
    }
    let orderEmail: { enabled: boolean; current: string | null; pending: string | null } | null = null;
    try {
      orderEmail = {
        enabled: ownerOrderEmailEnabledFor(agentId),
        current: currentOrderRecipient(agentId),
        pending: pendingOrderEmailChange(agentId)?.new_email ?? null,
      };
    } catch { orderEmail = null; }
    const model: OwnerPageModel = {
      agent: { id: agent.id, name: String(agent.name || "") },
      resolved,
      level: currentOwnerLevel(VERTICAL, agentId, resolved),
      // T8: who chose — read only (the status line's «Du valgte …»).
      levelChoice: readOwnerLevelChoiceFor(VERTICAL, agentId, { db }),
      showIntro: news.showQuestion && !dashboard,
      newsAnswer: news.answer,
      notice,
      noticeAt,
      confirm,
      levelPreview,
      log,
      interest: readOwnerFeatureInterest(VERTICAL, agentId, db),
      orderable,
      autoConfirmGuard: autoConfirmGuardFor(agentId, { db }),
      autoConfirmCap: ownerDailyCapFor(agentId, { db }),
      autoConfirmLocked: isBuyerReceiptsEnabled() ? null : ownerFeatureConditionReason("autoConfirmReady").no,
      orderEmail,
      pauseUntil: resolvedKey("visibility.profile")?.value === false ? currentPauseUntil(agentId) : null,
      ordersReadMoreUrl: ORDERS_FAQ_URL,
      orderTimings: {
        reminderHours: orderReminderHours(), autocancelHours: orderAutocancelHours(), dailyCap: orderCapNewPerDay(), capNotice: isOrderCapNoticeEnabled(),
        // T11: the v2 limits (and the receipts promise) only with ORDER_CAP_V2_ENABLED on; off, nothing new is passed.
        ...(isOrderCapV2Enabled()
          ? {
            limits: { openPerBuyer: orderCapOpenPerBuyer(), perBuyerPerDay: orderCapNewPerBuyerPerDay(), producerCeilingPerDay: orderCapProducerCeilingPerDay() },
            buyerReceipts: isBuyerReceiptsEnabled(),
          }
          : {}),
      },
      stats: ownerPageStats(agent.id, String(agent.name || ""), db),
      reportFigures: ownerReportFigures(db, { id: agent.id, name: String(agent.name || "") }),
      // T15d: with the Statistikk page (dashboard active), «Se all statistikk» goes there.
      statsHref: dashboard && ownerStatsPageActiveFor(agentId, true) ? ownerStatsPagePath(agent.id) : ownerStatsHref(agent.id),
      affiliations: ownerPageAffiliations(db, agentId, resolved),
    };
    res.setHeader("Cache-Control", "no-store");
    // T9: `?fragment=` → only those regions (same render), after the same gate; a GET writes nothing.
    const fragment = qs("fragment");
    if (fragment !== "") {
      const ids = parseOwnerFragmentParam(fragment);
      const html = ids ? renderOwnerFeaturesPageFragment(model, ids) : null;
      if (html === null) return res.status(404).type("text/plain").send("Fant ikke delen av siden.");
      res.setHeader(OWNER_FRAGMENT_HEADER, ids!.join(","));
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      return res.send(html);
    }
    // T15a: the shared owner shell; off = as before. T15b: with the menu badges.
    const shellHtml = dashboard
      ? renderOwnerShellStart({
        agentId, current: "valg", profileSlug: slugify(String(agent.name || "")), counts: ownerActionCounts(db, agentId),
        // T15c: with the Varer page, the menu's Varer goes there.
        ...(ownerItemsPageActiveFor(agentId, true) ? { itemsPage: true } : {}),
        // T15d: the dashboard is active here, so Mer → Statistikk goes to its page.
        statsPage: true,
      })
      : null;
    return res.send(portalShell(`Mine valg · ${agent.name}`, renderOwnerFeaturesPageBody(model), shellHtml ? { ownerShellHtml: shellHtml } : {}));
  } catch (e: any) {
    console.error("[owner-features] GET /eier/:agentId/valg failed:", e);
    return simplePage(500, "Feil", `<h1>Noe gikk galt</h1><p>Prøv igjen senere.</p>`)(res);
  }
});

router.post("/eier/:agentId/valg/sett", express.urlencoded({ extended: false }), (req: Request, res: Response) => {
  let anchor = OWNER_ANCHOR_FALLBACK;
  try {
    const g = pageGate(req);
    if (!g.ok) return g.send(res);
    const agentId = g.agentId;
    const body = (req.body && typeof req.body === "object" ? req.body : {}) as Record<string, unknown>;
    const key = typeof body.key === "string" ? body.key : "";
    const e = findOwnerFeature(key);
    if (e) anchor = ownerRowAnchor(e.key);
    const guard = pageWriteGuard(req, g.token, anchor);
    if (guard) return guard(res);
    if (!e) return backTo(res, agentId, "melding=ugyldig", anchor);
    const value = formValue(e, body.value);
    // In-page confirm panel first for entries with confirmOn / confirmOff (T5: inside the row).
    if (body.confirmed !== "1" && typeof value === "boolean" && (value ? e.confirmOn : e.confirmOff)
        && canAttempt(resolveOwnerFeatures(VERTICAL, agentId).byKey[key])) {
      return backTo(res, agentId, `bekreft=${encodeURIComponent(key)}&verdi=${value ? "1" : "0"}`, anchor, { place: false });
    }
    // S2e: the pause keeps the /eier card's optional resume date.
    let until: string | null = null;
    const rawUntil = typeof body.until === "string" ? body.until.trim() : "";
    if (e.key === "visibility.profile" && value === false && rawUntil !== "") {
      until = parseResumeDate(rawUntil);
      if (!until) return backTo(res, agentId, "melding=ugyldig_dato", anchor);
    }
    const db = getDb();
    // T7: a consent key changed in its row records the place (and, for
    // comms.news, the consent text version) on its audit row.
    const consent = e.consent
      ? { textVersion: e.key === "comms.news" ? OWNER_NEWS_CONSENT_VERSION : null, placement: OWNER_NEWS_PLACEMENT_ROW }
      : null;
    // T18b-3b: automatic confirmation is switched on together with the owner's
    // daily cap, asked for on the same confirm panel. The cap is written first,
    // so «Angre» undoes the switch; a refused switch rolls the cap back.
    let cap: number | null = null;
    if (e.key === "orders.auto_confirm" && value === true && body.daily_cap !== undefined) {
      const raw = typeof body.daily_cap === "string" ? body.daily_cap.trim() : "";
      const n = /^\d{1,3}$/.test(raw) ? Number(raw) : 0;
      if (n < 1 || n > 100) return backTo(res, agentId, "melding=ugyldig", anchor);
      cap = n;
    }
    const refused = new Error("switch refused");
    let out!: ReturnType<typeof applyOwnerSingleChange>;
    try {
      out = db.transaction(() => {
      if (cap !== null && cap !== ownerDailyCapFor(agentId, { db })) {
        const c = applyOwnerSingleChange(VERTICAL, agentId, "orders.daily_cap", cap, { actor: "owner", detail: sessionEmail(g.token), consent: null });
        if (c.result.kind !== "ok") { out = c; throw refused; }
      }
      const o = applyOwnerSingleChange(VERTICAL, agentId, key, value, { actor: "owner", detail: sessionEmail(g.token), consent });
      if (cap !== null && o.result.kind !== "ok") { out = o; throw refused; }
      if (until && o.result.kind === "ok" && o.result.changed) {
        db.prepare(`UPDATE ${OWNER_PAUSE_TABLE} SET pause_until = ? WHERE agent_id = ?`).run(until, agentId);
      }
      return o;
      })();
    } catch (err) {
      if (err !== refused) throw err;
    }
    const r = out.result;
    if (r.kind === "ok") {
      if (!r.changed) return backTo(res, agentId, "melding=ingen_endring", anchor);
      console.log(`[owner-features] owner set ${key} for agent ${agentId} (page)`);
      return backTo(res, agentId, `endret=${out.batchId}`, anchor, { place: false });
    }
    if (r.kind === "blocked") return backTo(res, agentId, `melding=sperret&nokkel=${encodeURIComponent(key)}`, anchor);
    if (r.kind === "invalid_value") return backTo(res, agentId, "melding=ugyldig", anchor);
    return backTo(res, agentId, "melding=feil", anchor);
  } catch (e: any) {
    console.error("[owner-features] POST valg/sett failed:", e);
    return backTo(res, String(req.params.agentId || ""), "melding=feil", anchor);
  }
});

// T18b-3a: the owner keeps automatic confirmation. Answers back on the page the
// question stood on; writes nothing when there is no question (any more).
router.post("/eier/:agentId/valg/behold-automatisk", express.urlencoded({ extended: false }), (req: Request, res: Response) => {
  const anchor = ownerRowAnchor("orders.auto_confirm");
  try {
    const g = pageGate(req);
    if (!g.ok) return g.send(res);
    const guard = pageWriteGuard(req, g.token, anchor);
    if (guard) return guard(res);
    const kept = keepAutoConfirm(g.agentId);
    if (kept) console.log(`[owner-features] owner keeps auto_confirm for agent ${g.agentId}`);
    const body = (req.body && typeof req.body === "object" ? req.body : {}) as Record<string, unknown>;
    if (body.fra === "ordrer") return res.redirect(303, `/eier/${encodeURIComponent(g.agentId)}/ordrer${kept ? "?done=automatisk" : ""}`);
    return backTo(res, g.agentId, kept ? "melding=automatisk_beholdt" : "melding=ingen_endring", anchor);
  } catch (e: any) {
    console.error("[owner-features] POST valg/behold-automatisk failed:", e);
    return backTo(res, String(req.params.agentId || ""), "melding=feil", anchor);
  }
});

router.post("/eier/:agentId/valg/niva", express.urlencoded({ extended: false }), (req: Request, res: Response) => {
  const anchor = OWNER_ANCHOR_LEVEL;
  try {
    const g = pageGate(req);
    if (!g.ok) return g.send(res);
    const guard = pageWriteGuard(req, g.token, anchor);
    if (guard) return guard(res);
    const agentId = g.agentId;
    const body = (req.body && typeof req.body === "object" ? req.body : {}) as Record<string, unknown>;
    const level = findOwnerLevel(body.level);
    if (!level) return backTo(res, agentId, "melding=ugyldig", anchor);
    // T5: the preview stands inside the level card.
    if (body.confirmed !== "1") return backTo(res, agentId, `niva=${encodeURIComponent(level.key)}`, OWNER_ANCHOR_LEVEL_PREVIEW, { place: false });
    const out = applyOwnerLevel(VERTICAL, agentId, level.key, { actor: "owner", detail: sessionEmail(g.token) });
    // T10: a hard requirement is missing — nothing was written; back to the
    // preview, which lists «Dette mangler» and has no confirm button.
    if (out.kind === "not_ready") return backTo(res, agentId, `niva=${encodeURIComponent(level.key)}`, OWNER_ANCHOR_LEVEL_PREVIEW, { place: false });
    if (out.kind !== "ok") return backTo(res, agentId, "melding=feil", anchor);
    if (out.batchId) {
      console.log(`[owner-features] owner chose level ${level.key} for agent ${agentId}: ${out.changed.join(",")}`);
      return backTo(res, agentId, `endret=${out.batchId}`, anchor, { place: false });
    }
    if (out.skipped.length) {
      return backTo(res, agentId, `melding=hoppet&nokkel=${encodeURIComponent(out.skipped.map((s) => s.key).join(","))}`, anchor);
    }
    return backTo(res, agentId, "melding=niva_valgt", anchor);
  } catch (e: any) {
    console.error("[owner-features] POST valg/niva failed:", e);
    return backTo(res, String(req.params.agentId || ""), "melding=feil", anchor);
  }
});

router.post("/eier/:agentId/valg/angre", express.urlencoded({ extended: false }), (req: Request, res: Response) => {
  let anchor = OWNER_ANCHOR_FALLBACK;
  try {
    const g = pageGate(req);
    if (!g.ok) return g.send(res);
    const agentId = g.agentId;
    const body = (req.body && typeof req.body === "object" ? req.body : {}) as Record<string, unknown>;
    const batchId = Number.parseInt(String(body.batch ?? ""), 10);
    // T5: «Angre» returns to the row or card that was undone (read after the Origin check).
    let placed = false;
    const undoAnchor = () => {
      if (!placed) { anchor = ownerUndoAnchor(VERTICAL, agentId, batchId); placed = true; }
      return anchor;
    };
    const guard = pageWriteGuard(req, g.token, undoAnchor);
    if (guard) return guard(res);
    undoAnchor();
    if (!Number.isFinite(batchId) || batchId <= 0) return backTo(res, agentId, "melding=angre_umulig", anchor);
    const out = undoOwnerChange(VERTICAL, agentId, batchId, { actor: "owner", detail: sessionEmail(g.token) });
    if (out.kind === "ok") {
      console.log(`[owner-features] owner undid batch ${batchId} for agent ${agentId}`);
      return out.batchId
        ? backTo(res, agentId, `endret=${out.batchId}`, anchor, { place: false })
        : backTo(res, agentId, "melding=angret", anchor);
    }
    if (out.kind === "changed_since") return backTo(res, agentId, "melding=angre_endret", anchor);
    if (out.kind === "blocked") return backTo(res, agentId, `melding=sperret&nokkel=${encodeURIComponent(out.key)}`, anchor);
    return backTo(res, agentId, "melding=angre_umulig", anchor);
  } catch (e: any) {
    console.error("[owner-features] POST valg/angre failed:", e);
    return backTo(res, String(req.params.agentId || ""), "melding=feil", anchor);
  }
});

/** The form's answer → yes | later | never ("no" from a page cached before T7 = an explicit no). */
function newsAnswerOf(raw: unknown): OwnerNewsAnswer | null {
  if (raw === "yes" || raw === "later" || raw === "never") return raw;
  if (raw === "no") return "never";
  return null;
}

router.post("/eier/:agentId/valg/intro", express.urlencoded({ extended: false }), (req: Request, res: Response) => {
  // T5/T7: the question stands in #gruppe-comms; «Ja takk» lands on its row (#valg-comms.news).
  const anchor = OWNER_ANCHOR_NEWS_QUESTION;
  const rawBody = (req.body && typeof req.body === "object" ? req.body : {}) as Record<string, unknown>;
  // T15b: an answer from «Oversikt» (placement oversikt_question) goes back
  // to the portal's news block; every other answer as before.
  const fromOverview = rawBody.placement === OWNER_NEWS_PLACEMENT_OVERVIEW;
  const overviewBack = (r: OwnerOverviewNewsResult) => {
    res.redirect(303, ownerOverviewNewsBack(String(req.params.agentId || ""), r));
    return res;
  };
  try {
    const g = pageGate(req);
    if (!g.ok) return g.send(res);
    if (fromOverview && isCrossSiteWrite(req)) {
      return res.status(403).send(portalWriteRefusedPage(`/eier/${encodeURIComponent(g.agentId)}/portal`));
    }
    const guard = pageWriteGuard(req, g.token, anchor);
    if (guard) return fromOverview ? overviewBack("error") : guard(res);
    const agentId = g.agentId;
    const body = rawBody;
    const answer = newsAnswerOf(body.answer);
    if (!answer) return fromOverview ? overviewBack("error") : backTo(res, agentId, "melding=ugyldig", anchor);
    const placement: OwnerNewsPlacement = (OWNER_NEWS_PLACEMENTS as readonly string[]).includes(String(body.placement))
      ? (body.placement as OwnerNewsPlacement)
      : OWNER_NEWS_PLACEMENT_QUESTION;
    const out = answerOwnerNewsQuestion(VERTICAL, agentId, answer, { actor: "owner", detail: sessionEmail(g.token) }, { placement });
    if (out.kind !== "ok") return fromOverview ? overviewBack("error") : backTo(res, agentId, "melding=ingen_endring", anchor);
    console.log(`[owner-features] owner answered the news question (${answer}) for agent ${agentId}`);
    if (fromOverview) return overviewBack(answer);
    if (out.batchId) return backTo(res, agentId, `endret=${out.batchId}&melding=intro_ja`, anchor, { place: false });
    return backTo(res, agentId, `melding=${answer === "yes" ? "intro_ja" : answer === "later" ? "intro_ikke_na" : "intro_nei"}`, anchor);
  } catch (e: any) {
    console.error("[owner-features] POST valg/intro failed:", e);
    if (fromOverview) return overviewBack("error");
    return backTo(res, String(req.params.agentId || ""), "melding=feil", anchor);
  }
});

// ─────────────────────────────────────────────────────────────────
// S2e — «Gi meg beskjed» and the order address in «Mine valg»
// ─────────────────────────────────────────────────────────────────
//   POST /eier/:agentId/valg/interesse    { key } a planned (coming_soon)
//        entry: one interest row per (subject, key), idempotent; no effect,
//        nothing e-mailed. Any other key → «ugyldig», nothing written.
//   POST /eier/:agentId/valg/ordre-epost  { email } the S1b punkt 7 flow
//        (requestOwnerOrderEmailChange: confirmation link to the NEW address;
//        the column changes only when it is used). Off with
//        OWNER_ORDER_EMAIL_ENABLED unset, as on the old /eier card.
// Same checks as the other page POSTs: allowlist → session → isVerifiedOwner
// → Origin → per-session write limit.

router.post("/eier/:agentId/valg/interesse", express.urlencoded({ extended: false }), (req: Request, res: Response) => {
  let anchor = OWNER_ANCHOR_PLANNED;
  try {
    const g = pageGate(req);
    if (!g.ok) return g.send(res);
    const agentId = g.agentId;
    const body = (req.body && typeof req.body === "object" ? req.body : {}) as Record<string, unknown>;
    const key = typeof body.key === "string" ? body.key : "";
    const planned = findOwnerFeature(key);
    if (planned && ownerFeatureStatus(planned) === "coming_soon") anchor = ownerPlannedAnchor(planned.key);
    const guard = pageWriteGuard(req, g.token, anchor);
    if (guard) return guard(res);
    const out = recordOwnerFeatureInterest(VERTICAL, agentId, key, sessionEmail(g.token));
    if (out.kind !== "ok") return backTo(res, agentId, "melding=ugyldig", OWNER_ANCHOR_PLANNED);
    if (out.created) console.log(`[owner-features] owner interest in ${key} for agent ${agentId}`);
    return backTo(res, agentId, `melding=${out.created ? "interesse" : "interesse_finnes"}`, ownerPlannedAnchor(key));
  } catch (e: any) {
    console.error("[owner-features] POST valg/interesse failed:", e);
    return backTo(res, String(req.params.agentId || ""), "melding=feil", anchor);
  }
});

router.post("/eier/:agentId/valg/ordre-epost", express.urlencoded({ extended: false }), async (req: Request, res: Response) => {
  const anchor = ownerRowAnchor("orders.email");
  try {
    const g = pageGate(req);
    if (!g.ok) return g.send(res);
    const guard = pageWriteGuard(req, g.token, anchor);
    if (guard) return guard(res);
    const agentId = g.agentId;
    const body = (req.body && typeof req.body === "object" ? req.body : {}) as Record<string, unknown>;
    const back = (melding: string) => backTo(res, agentId, `melding=${melding}`, anchor);
    const out = await requestOwnerOrderEmailChange(req, agentId, body.email);
    if (out.status === 200) {
      console.log(`[owner-features] owner requested a new order address for agent ${agentId} (page)`);
      return back("ordre_epost_sendt");
    }
    if (out.status === 403 && out.body?.error === "claimant_login_required") return res.status(403).send(ownerEmailNeedsClaimantLoginPage(agentId, "order_email"));
    const mapped = ORDER_EMAIL_MESSAGES[String(out.body?.error || "")];
    if (mapped) return back(mapped);
    return back("ordre_epost_feil");
  } catch (e: any) {
    console.error("[owner-features] POST valg/ordre-epost failed:", e);
    return backTo(res, String(req.params.agentId || ""), "melding=ordre_epost_feil", anchor);
  }
});

router.post("/eier/:agentId/valg/tilknytning", express.urlencoded({ extended: false }), (req: Request, res: Response) => {
  const anchor = affiliationsAnchor();
  try {
    const g = pageGate(req);
    if (!g.ok) return g.send(res);
    const guard = pageWriteGuard(req, g.token, anchor);
    if (guard) return guard(res);
    const agentId = g.agentId;
    const db = getDb();
    const notFoundPage = simplePage(404, "Fant ikke siden", `<h1>Fant ikke siden</h1>`);
    if (!affiliationsPerItemEnabled(agentId, { db })) return notFoundPage(res);
    const body = (req.body && typeof req.body === "object" ? req.body : {}) as Record<string, unknown>;
    const umbrellaId = typeof body.umbrella_id === "string" ? body.umbrella_id : "";
    const hide = body.hidden === "1" ? true : body.hidden === "0" ? false : null;
    if (hide === null) return backTo(res, agentId, "melding=ugyldig", anchor);
    if (affiliationsLocked(resolveOwnerFeatures(VERTICAL, agentId).byKey[OWNER_PAGE_AFFILIATIONS_KEY])) {
      return backTo(res, agentId, `melding=sperret&nokkel=${encodeURIComponent(OWNER_PAGE_AFFILIATIONS_KEY)}`, anchor);
    }
    // Only a row the producer page shows (or would show, when hidden) — never another producer's row.
    const row = umbrellaId ? ownerAffiliationRows(db, agentId).find((r) => r.umbrella_id === umbrellaId) : undefined;
    if (!row) return notFoundPage(res);
    const changed = db.transaction(() => {
      const now = new Date().toISOString();
      const r = db.prepare(
        hide
          ? `UPDATE agent_affiliations SET owner_hidden_at = ? WHERE producer_id = ? AND umbrella_id = ? AND owner_hidden_at IS NULL`
          : `UPDATE agent_affiliations SET owner_hidden_at = NULL WHERE producer_id = ? AND umbrella_id = ? AND owner_hidden_at IS NOT NULL`,
      ).run(...(hide ? [now, agentId, umbrellaId] : [agentId, umbrellaId]));
      if (r.changes === 0) return false;
      // The owner's «Endringslogg» (routes/owner-audit-log.ts OWNER_AUDIT_FIELDS["affiliations.hidden"]).
      const name = String(row.umbrella_name || umbrellaId);
      db.prepare(
        `INSERT INTO agent_knowledge_audit
         (id, agent_id, field_name, old_value, new_value, changed_by, changed_by_email, changed_at, notes)
         VALUES (?, ?, ?, ?, ?, 'owner', ?, ?, ?)`,
      ).run(`audit_${crypto.randomBytes(8).toString("hex")}`, agentId, OWNER_AFFILIATION_HIDDEN_FIELD,
        hide ? null : name, hide ? name : null, sessionEmail(g.token), now,
        `owner ${hide ? "hid" : "showed again"} affiliation ${umbrellaId} in «Mine valg» (S3-2)`);
      return true;
    })();
    if (!changed) return backTo(res, agentId, "melding=ingen_endring", anchor);
    console.log(`[owner-features] owner ${hide ? "hid" : "showed"} affiliation ${umbrellaId} for agent ${agentId} (page)`);
    return backTo(res, agentId, `melding=${hide ? "tilknytning_skjult" : "tilknytning_vist"}`, anchor);
  } catch (e: any) {
    console.error("[owner-features] POST valg/tilknytning failed:", e);
    return backTo(res, String(req.params.agentId || ""), "melding=feil", anchor);
  }
});

export default router;
