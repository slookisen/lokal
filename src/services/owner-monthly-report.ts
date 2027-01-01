// ─── Quarterly owner report e-mail: TEMPLATE only (no sending) ──────────────
// dev-request 2026-10-22-rfb-mine-valg-eierbrytere, S5-3, rebuilt in A2A
// dev-request 2026-12-15-produsentloftet-p3-synlighetsrapporten-ut, F2.3 and
// F2.4. This module only READS the numbers and RENDERS the e-mail for one
// producer. Nothing here sends, schedules or writes; the send job is
// owner-monthly-report-job.ts. («Monthly» in the names is from before: the
// report goes out once a quarter.)
//
// Period: the three whole months ending in `month` (YYYY-MM), which is also
// the ledger's key. Only a quarter's last month is ever sent.
//
// Numbers, each from a source that does not count robots as people:
//
//   search      shown and clicked in Google Search, and
//   ai          shown in Google's AI answers: profile-google-numbers.ts, the
//               stored Google numbers for exactly these three months. Google
//               counts an AI impression in `search` too, so the two are never
//               added together.
//   assistants  the profile opened by ChatGPT or Claude for someone who asked,
//               from an address on the assistant's own list:
//               confirmed-assistant-opens-compute.ts.
//
// An unknown number is null and gives no line, never 0. A number below its
// threshold gives no line either, and with no line left there is no report
// (`no_lines`).
//
// Unsubscribe: a stateless signed token for this agent with its OWN purpose
// string (avmeld-service.serverSignatureFor), so neither an /avmeld token nor
// an S5-2 preview token validates as one and vice versa. S5-4: the route that
// consumes it is live — `/rapport-avmeld/:token` (routes/rapport-avmeld.ts):
// GET confirms only, POST (or the RFC 8058 one-click body) sets
// notify.report = off through recordOwnerReportUnsubscribe below, also while
// the entry is coming_soon (registry `recipientOptOut`), and this builder then
// answers would_send false / notify_report_off. The preview says so
// (`unsubscribe.route_live: true`).

import crypto from "crypto";
import { notRemovedSql } from "./removed-products";
import type Database from "better-sqlite3";
import { serverSignatureFor } from "./avmeld-service";
import { customerRuleSql } from "./customer-rule";
import { readPathViewGroups } from "./owner-stats-service";
import { AGENT_VIEW_CLASSIFIED_SINCE, profileYearRawFrom } from "./profile-year-compute";
import type { ConfirmedAssistant } from "./confirmed-assistant-opens";
import { assistantOpensCoverage, confirmedOpensOf, type AssistantOpensCoverage } from "./confirmed-assistant-opens-compute";
import { profileGooglePeriod, readProfileGoogle, readProfileGoogleOf, type ProfileGoogleReader, type ProfileGoogleSum } from "./profile-google-numbers";
import { isAnalyticsRollupReadEnabled } from "./analytics-rollup-boundary";
import { LEGACY_AGENT_VIEW_SOURCE } from "../database/analytics-sql";
import { getOwnerFeature, ownerFeatureRegistryFor, ownerFeatureStatus, type OwnerFeatureEntry, type OwnerFeatureStatus } from "../owner-features/registry";
import { featureValue, setOwnerFeatureValue, type SetOwnerFeatureResult } from "../owner-features/resolve";
import { ownerPlannedAnchor, ownerRowAnchor } from "../owner-features/anchors";
import { ownerProfileFieldBlank } from "../owner-features/blank-field";
import { slugify } from "../utils/slug";
import { getTopQueryTermsInRange } from "./profile-activity-service";
import { containsOrganicClaim } from "./organic-claims";
import { debioStatusShown } from "./debio-approval";
import { OWNER_REPORT_SOURCES_TEXT, isOwnerMonthlyReportSendEnabled } from "./owner-report-flag";

type Db = Database.Database;

export const OWNER_REPORT_UNSUB_PURPOSE = "owner-report-unsub-v1";
export const OWNER_REPORT_UNSUB_PATH = "/rapport-avmeld/";
const REPORT_TZ = "Europe/Oslo";
const MONTH_RE = /^(\d{4})-(0[1-9]|1[0-2])$/;
const MIN_YEAR = 2020;

const MONTHS_NB = [
  "januar", "februar", "mars", "april", "mai", "juni",
  "juli", "august", "september", "oktober", "november", "desember",
];

// ── Period helpers ──────────────────────────────────────────────────────────
/** The first report that may be sent: January–March 2027. Before it, confirmed assistants were not counted. */
export const OWNER_REPORT_FIRST_MONTH = "2027-03";

export interface ReportPeriod {
  /** The last of the three months, 'YYYY-MM'. */
  month: string;
  /** First day of the first month, 'YYYY-MM-DD'. */
  from: string;
  /** Last day of `month` (inclusive). */
  to: string;
  /** «januar–mars 2027», or «november 2026–januar 2027» across a year change. */
  label: string;
}

function pad2(n: number): string {
  return n < 10 ? `0${n}` : String(n);
}

function periodOf(month: string): ReportPeriod {
  const { start, end } = profileGooglePeriod(month);
  const name = (day: string) => MONTHS_NB[parseInt(day.slice(5, 7), 10) - 1];
  const [y1, y2] = [start.slice(0, 4), end.slice(0, 4)];
  return { month, from: start, to: end, label: `${name(start)}${y1 === y2 ? "" : ` ${y1}`}–${name(end)} ${y2}` };
}

/** Is `month` a quarter's last month? Only such a report is sent. */
export function isQuarterEndMonth(month: string): boolean {
  return /-(03|06|09|12)$/.test(month);
}

/** The current calendar month in Europe/Oslo, 'YYYY-MM'. */
export function osloMonthOf(nowMs: number): string {
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone: REPORT_TZ, year: "numeric", month: "2-digit" }).formatToParts(new Date(nowMs));
  const y = parts.find((p) => p.type === "year")?.value ?? "1970";
  const m = parts.find((p) => p.type === "month")?.value ?? "01";
  return `${y}-${m}`;
}

/** The month before 'YYYY-MM'. */
export function previousMonth(month: string): string {
  const [y, m] = month.split("-").map((s) => parseInt(s, 10));
  return m === 1 ? `${y - 1}-12` : `${y}-${pad2(m - 1)}`;
}

/** Default report month: the last month of the latest finished quarter (Europe/Oslo). */
export function defaultReportMonth(nowMs: number = Date.now()): string {
  let month = previousMonth(osloMonthOf(nowMs));
  while (!isQuarterEndMonth(month)) month = previousMonth(month);
  return month;
}

/**
 * 'YYYY-MM' → the three months ending in it, or null when malformed, before
 * MIN_YEAR or after the current Oslo month (the current month is allowed; it
 * is marked partial).
 */
export function parseReportMonth(raw: unknown, nowMs: number = Date.now()): ReportPeriod | null {
  if (typeof raw !== "string") return null;
  const m = MONTH_RE.exec(raw);
  if (!m) return null;
  if (parseInt(m[1], 10) < MIN_YEAR) return null;
  if (raw > osloMonthOf(nowMs)) return null;
  return periodOf(raw);
}

function addDaysIso(day: string, n: number): string {
  return new Date(Date.parse(`${day}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
}

function shortDate(day: string): string {
  const d = new Date(`${day}T00:00:00Z`);
  return `${d.getUTCDate()}. ${MONTHS_NB[d.getUTCMonth()]}`;
}

// ── Unsubscribe token (own purpose) ─────────────────────────────────────────
function b64url(buf: Buffer): string {
  return buf.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/**
 * A stateless signed token «<tag>\n<agentId>» under its own HMAC purpose.
 * null when no server secret is configured (fail closed) or the id is
 * unusable. Shared by the report (ru1) and the milestone e-mail (S5-5, mu1);
 * each purpose string makes the other's tokens invalid.
 */
export function makeOwnerAgentToken(purpose: string, tag: string, agentId: string): string | null {
  if (!agentId || agentId.includes("\n") || agentId.length > 200) return null;
  const payload = b64url(Buffer.from(`${tag}\n${agentId}`, "utf8"));
  const sig = serverSignatureFor(purpose, payload);
  return sig ? `${payload}.${sig}` : null;
}

/** The agent id a makeOwnerAgentToken(purpose, tag, …) token was signed for, or null. */
export function verifyOwnerAgentToken(purpose: string, tag: string, token: string): string | null {
  if (typeof token !== "string" || token.length > 600) return null;
  const dot = token.indexOf(".");
  if (dot <= 0 || dot === token.length - 1) return null;
  const payload = token.slice(0, dot);
  const expectedSig = serverSignatureFor(purpose, payload);
  if (!expectedSig) return null;
  const given = Buffer.from(token.slice(dot + 1), "utf8");
  const expected = Buffer.from(expectedSig, "utf8");
  if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) return null;
  const parts = Buffer.from(payload.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8").split("\n");
  if (parts.length !== 2 || parts[0] !== tag || !parts[1]) return null;
  return parts[1];
}

/** null when no server secret is configured (fail closed) or the id is unusable. */
export function makeOwnerReportUnsubToken(agentId: string): string | null {
  return makeOwnerAgentToken(OWNER_REPORT_UNSUB_PURPOSE, "ru1", agentId);
}

/** The agent id the token was signed for, or null when it is not a report-unsubscribe token. */
export function verifyOwnerReportUnsubToken(token: string): string | null {
  return verifyOwnerAgentToken(OWNER_REPORT_UNSUB_PURPOSE, "ru1", token);
}

/** The value the report's unsubscribe link sets (registry notify.report.recipientOptOut). */
export const OWNER_REPORT_OFF_VALUE = "off";

/**
 * S5-4: a recipient's unsubscribe — sets the RFB owner feature notify.report
 * to "off" (one owner_feature_audit row when it changed, actor system,
 * detail «rapport-avmeld»). Idempotent. Never touches the profile or the
 * outreach suppression (email_bounces). Only ever writes "off".
 */
export function recordOwnerReportUnsubscribe(db: Db, agentId: string): SetOwnerFeatureResult {
  return setOwnerFeatureValue(
    "rfb",
    agentId,
    "notify.report",
    OWNER_REPORT_OFF_VALUE,
    { actor: "system", detail: "rapport-avmeld" },
    { db, recipientOptOut: true },
  );
}

export type OwnerReportResubscribeResult = "resubscribed" | "not_unsubscribed" | "locked" | "not_found";

/**
 * Takes a recipient's unsubscribe back, for an owner who writes in and asks
 * for the report again («Mine valg» cannot do it while notify.report is not
 * live, and setOwnerFeatureValue then accepts nothing but "off"). Removes the
 * stored "off", so the entry answers its default again, and writes one
 * owner_feature_audit row (actor cs). Removes the unsubscribe value and
 * nothing else; a row locked by admin is left alone.
 */
export function undoOwnerReportUnsubscribe(db: Db, agentId: string, detail: string | null): OwnerReportResubscribeResult {
  return db.transaction((): OwnerReportResubscribeResult => {
    if (!db.prepare("SELECT 1 FROM agents WHERE id = ?").get(agentId)) return "not_found";
    const row = db.prepare(
      "SELECT value_json, admin_locked FROM owner_feature_settings WHERE vertical = 'rfb' AND subject_id = ? AND key = 'notify.report'",
    ).get(agentId) as { value_json: string; admin_locked: number } | undefined;
    let stored: unknown = null;
    try { stored = row ? JSON.parse(row.value_json) : null; } catch { stored = null; }
    if (!row || stored !== OWNER_REPORT_OFF_VALUE) return "not_unsubscribed";
    if (row.admin_locked) return "locked";
    db.prepare("DELETE FROM owner_feature_settings WHERE vertical = 'rfb' AND subject_id = ? AND key = 'notify.report'").run(agentId);
    const after = featureValue("rfb", agentId, "notify.report", { db });
    db.prepare(
      `INSERT INTO owner_feature_audit (vertical, subject_id, key, old_json, new_json, actor, actor_detail, at)
       VALUES ('rfb', ?, 'notify.report', ?, ?, 'cs', ?, ?)`,
    ).run(agentId, JSON.stringify(OWNER_REPORT_OFF_VALUE), JSON.stringify(after ?? null), detail, new Date().toISOString());
    return "resubscribed";
  })();
}

// ── Numbers ─────────────────────────────────────────────────────────────────
export interface MonthMetric {
  value: number;
  /** null = the whole period is covered; else the first day counted. */
  countedFrom: string | null;
}

/** One producer's numbers for the period, below the thresholds too. null = unknown, never 0. */
export interface OwnerReportNumbers {
  search: ProfileGoogleSum | null;
  ai: ProfileGoogleSum | null;
  assistants: MonthMetric | null;
  /** Days an assistant's list was missing: with any, `assistants` is a minimum. */
  assistantUnknownDays: number;
}

function tableExists(db: Db, name: string): boolean {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name);
}

/**
 * People's profile page views for agentId/path over the UTC days m.from..m.to.
 * Days still in the raw tables (from profileYearRawFrom) come from
 * analytics_page_views via readPathViewGroups (class 'human', owner rows out,
 * 2xx/304); older days from agent_view_daily (legacy bucket out), never before
 * AGENT_VIEW_CLASSIFIED_SINCE. null = no source covers the range. For the S5-5
 * milestone e-mail (cumulative total); the owner report does not use it. Read only.
 */
export function readProfileViews(db: Db, agentId: string, path: string, m: { from: string; to: string }, nowMs: number): MonthMetric | null {
  const rawFrom = profileYearRawFrom(db, nowMs);
  let value = 0;
  let firstCovered: string | null = null;

  // Stored part: days before the raw floor, never before classification began.
  const storedFrom = m.from > AGENT_VIEW_CLASSIFIED_SINCE ? m.from : AGENT_VIEW_CLASSIFIED_SINCE;
  const storedTo = m.to < addDaysIso(rawFrom, -1) ? m.to : addDaysIso(rawFrom, -1);
  if (storedFrom <= storedTo && isAnalyticsRollupReadEnabled() && tableExists(db, "agent_view_daily")) {
    const r = db.prepare(
      `SELECT COALESCE(SUM(view_count), 0) AS n FROM agent_view_daily
        WHERE agent_id = ? AND day >= ? AND day <= ? AND view_source != ?`,
    ).get(agentId, storedFrom, storedTo, LEGACY_AGENT_VIEW_SOURCE) as { n: number };
    value += r.n;
    firstCovered = storedFrom;
  }

  // Raw part: from the raw floor (or the month's first day) to the month's end.
  const rawStart = m.from > rawFrom ? m.from : rawFrom;
  if (rawStart <= m.to) {
    const iso = `${rawStart} 00:00:00`;
    for (const g of readPathViewGroups(db, path, iso, { yearFromIso: iso })) {
      if (g.cls !== "human" || g.day < rawStart || g.day > m.to) continue;
      value += g.yearViews ?? 0;
    }
    if (firstCovered === null) firstCovered = rawStart;
  }

  if (firstCovered === null) return null;
  return { value, countedFrom: firstCovered > m.from ? firstCovered : null };
}

/** The assistants the report names. */
const REPORT_ASSISTANTS: readonly ConfirmedAssistant[] = ["chatgpt", "claude"];

/** What every producer's numbers for one period are read from. */
export interface OwnerReportSources {
  google: ProfileGoogleReader;
  assistants: AssistantOpensCoverage;
}

/**
 * Reads the period's sources once. A run for many producers passes the result
 * to every buildOwnerMonthlyReport: looking up every address Google lists is
 * the expensive part. `agentIdOf` = the profile an address leads to (default:
 * the app's own registry). With `only` the sources are for that producer and
 * no other, and no other address is looked up. Read only.
 */
export function readOwnerReportSources(db: Db, period: ReportPeriod, agentIdOf?: (slug: string) => string | null, only?: { id: string; name: string }): OwnerReportSources {
  return {
    google: only ? readProfileGoogleOf(db, period.month, only, agentIdOf) : readProfileGoogle(db, period.month, agentIdOf),
    assistants: tableExists(db, "assistant_open_checks_daily") && tableExists(db, "confirmed_assistant_opens_daily")
      ? assistantOpensCoverage(db, period, REPORT_ASSISTANTS)
      : { countingSince: null, counted: false, unknownDays: 0 },
  };
}

/** Are both Google numbers fetched after Google stopped changing them? A report is sent only then. */
export function ownerReportGoogleFinal(period: ProfileGoogleReader["period"]): boolean {
  return period !== null && !period.provisional;
}

export function readOwnerReportNumbers(db: Db, producer: { id: string; name: string }, period: ReportPeriod, sources: OwnerReportSources): OwnerReportNumbers {
  const { search, ai } = sources.google.of(producer);
  const { countingSince, counted, unknownDays } = sources.assistants;
  return {
    search,
    ai,
    assistants: counted
      ? { value: confirmedOpensOf(db, producer.id, period, REPORT_ASSISTANTS), countedFrom: countingSince && countingSince > period.from ? countingSince : null }
      : null,
    assistantUnknownDays: unknownDays,
  };
}

// ── Render ──────────────────────────────────────────────────────────────────
export interface OwnerMonthlyReportEmail {
  subject: string;
  text: string;
  html: string;
}

export interface OwnerMonthlyReportInput {
  producerName: string;
  numbers: OwnerReportNumbers;
  mineValgUrl: string;
  /** null when no signing secret is configured (no one-click link). */
  unsubscribeUrl: string | null;
  /**
   * The send edition (Produsentløftet P3, T9): the two additions and the
   * promise line. Absent/null = the e-mail without them.
   */
  extras?: OwnerReportExtras | null;
}

// ── T9: the two additions and the promise (the send edition) ────────────────
export const OWNER_REPORT_SEARCHES_HEADING = "Dette spurte folk om da de fant deg";
export const OWNER_REPORT_SUGGESTION_HEADING = "Én ting du kan gjøre";
export const OWNER_REPORT_PROMISE = "Å stå oppført er gratis, og ingen kan betale for plass.";

export type OwnerReportSuggestionField = "opening_hours" | "products" | "phone" | "about";

/** One suggestion per missing field, in the order they are tried. */
export const OWNER_REPORT_SUGGESTIONS: ReadonlyArray<{ field: OwnerReportSuggestionField; text: string }> = [
  { field: "opening_hours", text: "Legg inn åpningstidene, så kan assistentene svare på om du har åpent." },
  { field: "products", text: "Legg inn varene dine, så kan assistentene svare på hva du selger." },
  { field: "phone", text: "Legg inn telefonnummeret ditt, så kan kundene ringe deg." },
  { field: "about", text: "Skriv noen setninger om deg selv, så har assistentene mer å fortelle." },
];

export interface OwnerReportExtras {
  /** Up to three things people searched for when they found the profile in the three months. */
  searches: string[];
  /** One suggestion from a field the profile lacks; null when none is missing. */
  suggestion: { field: OwnerReportSuggestionField; text: string; url: string } | null;
  /**
   * false while the owner cannot yet choose how often in «Mine valg»
   * (notify.report coming_soon): the footer then offers the one-click
   * unsubscribe only, not «Endre hvor ofte».
   */
  frequencyChoice: boolean;
}

/** The fields the profile lacks, in suggestion order. Read only. */
export function ownerReportMissingFields(db: Db, agentId: string): OwnerReportSuggestionField[] {
  const k = db.prepare("SELECT opening_hours, products, phone, about FROM agent_knowledge WHERE agent_id = ?").get(agentId) as
    { opening_hours: string | null; products: string | null; phone: string | null; about: string | null } | undefined;
  const text = (v: unknown) => String(v ?? "").trim().length > 0;
  // The owner portal's own check (owner-features/blank-field.ts): opening
  // hours written in the portal are a JSON string or, in older rows, raw text.
  let hasProducts = !ownerProfileFieldBlank(k?.products);
  if (!hasProducts && tableExists(db, "products")) {
    hasProducts = !!db.prepare(`SELECT 1 FROM products WHERE agent_id = ? AND ${notRemovedSql()} LIMIT 1`).get(agentId);
  }
  const missing: OwnerReportSuggestionField[] = [];
  if (ownerProfileFieldBlank(k?.opening_hours)) missing.push("opening_hours");
  if (!hasProducts) missing.push("products");
  if (!text(k?.phone)) missing.push("phone");
  if (!text(k?.about)) missing.push("about");
  return missing;
}

/** The owner's own pages (login first when there is no session). */
export function ownerPortalUrl(agentId: string): string {
  return `${ownerEmailPublicBase()}/eier/${encodeURIComponent(agentId)}`;
}

/**
 * Reads the two additions for one producer and period. The searches are the
 * profile panel's own (same table, same public allow-list), cut to the period;
 * a term with an organic claim is shown only where the profile shows it
 * (Debio status shown). Read only.
 */
export function readOwnerReportExtras(db: Db, agentId: string, m: ReportPeriod, opts: { frequencyChoice: boolean }): OwnerReportExtras {
  let searches: string[] = [];
  try {
    const agent = db.prepare("SELECT id, debio_verified FROM agents WHERE id = ?").get(agentId) as { id?: unknown; debio_verified?: unknown } | undefined;
    const organicShown = debioStatusShown(agent, db);
    searches = getTopQueryTermsInRange(db, agentId, { from: m.from, to: m.to }, (term) => organicShown || !containsOrganicClaim(term))
      .map((t) => t.term);
  } catch {
    searches = [];
  }
  const first = ownerReportMissingFields(db, agentId)[0];
  const hit = first ? OWNER_REPORT_SUGGESTIONS.find((s) => s.field === first) : undefined;
  return {
    searches,
    suggestion: hit ? { field: hit.field, text: hit.text, url: ownerPortalUrl(agentId) } : null,
    frequencyChoice: opts.frequencyChoice,
  };
}

export function esc(s: unknown): string {
  return String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

export function nbNum(n: number): string {
  const v = Number.isFinite(n) ? Math.max(0, Math.round(n)) : 0;
  return String(v).replace(/\B(?=(\d{3})+(?!\d))/g, " ");
}

/** Strip control characters / newlines from a header value (the subject). */
export function headerSafe(s: string): string {
  return s.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
}

/** From this many a number is shown; a smaller one says too little. */
export const OWNER_REPORT_MIN_SEARCH = 5;
export const OWNER_REPORT_MIN_SEARCH_CLICKS = 5;
export const OWNER_REPORT_MIN_AI = 10;
export const OWNER_REPORT_MIN_ASSISTANTS = 5;

/** `search_with_clicks` = the search line with its second sentence. */
export type OwnerReportLineKind = "search" | "search_with_clicks" | "ai" | "assistants";

export interface OwnerReportLine {
  kind: OwnerReportLineKind;
  value: number;
  text: string;
}

/** Pure: the lines the e-mail has for these numbers, highest first. [] = no report. */
export function ownerReportLines(n: OwnerReportNumbers): OwnerReportLine[] {
  const lines: OwnerReportLine[] = [];
  if (n.search && n.search.impressions >= OWNER_REPORT_MIN_SEARCH) {
    const clicks = n.search.clicks >= OWNER_REPORT_MIN_SEARCH_CLICKS;
    lines.push({
      kind: clicks ? "search_with_clicks" : "search",
      value: n.search.impressions,
      text: `Vist i Google-søk: ${nbNum(n.search.impressions)} ganger.${clicks ? ` ${nbNum(n.search.clicks)} ganger gikk noen videre til siden din.` : ""}`,
    });
  }
  if (n.ai && n.ai.impressions >= OWNER_REPORT_MIN_AI) {
    lines.push({ kind: "ai", value: n.ai.impressions, text: `Vist i Googles AI-svar: ${nbNum(n.ai.impressions)} ganger.` });
  }
  if (n.assistants && n.assistants.value >= OWNER_REPORT_MIN_ASSISTANTS) {
    const since = n.assistants.countedFrom ? ` (telt fra ${shortDate(n.assistants.countedFrom)})` : "";
    lines.push({ kind: "assistants", value: n.assistants.value, text: `Åpnet av ChatGPT eller Claude for noen som spurte: ${nbNum(n.assistants.value)} ganger${since}.` });
  }
  return lines.sort((a, b) => b.value - a.value);
}

/** Pure: the e-mail for already-read numbers. */
export function renderOwnerMonthlyReport(input: OwnerMonthlyReportInput): OwnerMonthlyReportEmail {
  const name = String(input.producerName ?? "").trim() || "profilen din";
  const subject = headerSafe(`Slik blir ${name} funnet – Rett fra Bonden`);
  const lines = ownerReportLines(input.numbers);
  const intro = `Slik ble ${name} funnet gjennom Rett fra Bonden de siste tre månedene.`;

  // Plain text.
  const textLines: string[] = ["Hei!", "", intro];
  // Without a line the e-mail is only ever seen in a preview (`no_lines`).
  if (lines.length) textLines.push("", ...lines.map((l) => `- ${l.text}`), "", OWNER_REPORT_SOURCES_TEXT);
  const extras = input.extras ?? null;
  const searches = extras ? extras.searches.map((s) => headerSafe(String(s))).filter((s) => s.length > 0).slice(0, 3) : [];
  if (searches.length) textLines.push("", OWNER_REPORT_SEARCHES_HEADING, ...searches.map((s) => `- ${s}`));
  if (extras?.suggestion) textLines.push("", OWNER_REPORT_SUGGESTION_HEADING, extras.suggestion.text, extras.suggestion.url);
  textLines.push(
    "",
    "Se mer og bestem selv hva profilen din viser i «Mine valg»:",
    input.mineValgUrl,
    "",
    ...(extras ? [OWNER_REPORT_PROMISE, ""] : []),
    "Hilsen Rett fra Bonden",
    "",
    "--",
    `Du får denne e-posten fordi du eier profilen ${name} på Rett fra Bonden.`,
    ...(extras && !extras.frequencyChoice ? [] : [`Endre hvor ofte du får rapporten: ${input.mineValgUrl}`]),
  );
  if (input.unsubscribeUrl) textLines.push(`Ikke send flere rapporter: ${input.unsubscribeUrl}`);
  const text = textLines.join("\n") + "\n";

  // HTML (every interpolated value escaped).
  const linesHtml = lines.length
    ? `<ul style="margin:12px 0;padding-left:20px">${lines.map((l) => `<li>${esc(l.text)}</li>`).join("")}</ul>\n<p>${esc(OWNER_REPORT_SOURCES_TEXT)}</p>\n`
    : "";
  const frequencyLink = extras && !extras.frequencyChoice ? "" : `<a href="${esc(input.mineValgUrl)}" style="color:#555">Endre hvor ofte du får rapporten</a>`;
  const unsubLink = input.unsubscribeUrl ? `<a href="${esc(input.unsubscribeUrl)}" style="color:#555">Ikke send flere rapporter</a>` : "";
  const unsub = input.unsubscribeUrl ? ` · ${unsubLink}` : "";
  const searchesHtml = searches.length
    ? `<h2 style="font-size:16px;margin:20px 0 6px">${esc(OWNER_REPORT_SEARCHES_HEADING)}</h2>\n<ul style="margin:0 0 12px;padding-left:20px">${searches.map((s) => `<li>${esc(s)}</li>`).join("")}</ul>\n`
    : "";
  const suggestionHtml = extras?.suggestion
    ? `<h2 style="font-size:16px;margin:20px 0 6px">${esc(OWNER_REPORT_SUGGESTION_HEADING)}</h2>\n<p style="margin:0 0 12px"><a href="${esc(extras.suggestion.url)}" style="color:#2D5016">${esc(extras.suggestion.text)}</a></p>\n`
    : "";
  const promiseHtml = extras ? `<p>${esc(OWNER_REPORT_PROMISE)}</p>\n` : "";
  const html = `<!doctype html><html lang="nb"><head><meta charset="utf-8"><title>${esc(subject)}</title></head>
<body style="margin:0;background:#ffffff;color:#1a1a1a;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;line-height:1.5">
<div style="max-width:560px;margin:0 auto;padding:24px 16px">
<p>Hei!</p>
<p>${esc(intro)}</p>
${linesHtml}${searchesHtml}${suggestionHtml}<p><a href="${esc(input.mineValgUrl)}" style="color:#2D5016">Se mer og bestem selv i «Mine valg»</a></p>
${promiseHtml}<p>Hilsen Rett fra Bonden</p>
<hr style="border:none;border-top:1px solid #ddd;margin:24px 0 12px">
<p style="color:#555;font-size:13px">Du får denne e-posten fordi du eier profilen ${esc(name)} på Rett fra Bonden.<br>
${frequencyLink ? `${frequencyLink}${unsub}` : unsubLink}</p>
</div></body></html>`;

  return { subject, text, html };
}

// ── Build (read + render) ───────────────────────────────────────────────────
export type WouldSendReason =
  | "would_send_if_sending_existed"
  | "notify_report_off"
  | "quarterly_not_due"
  | "not_owner"
  | "inactive"
  | "no_signing_secret"
  | "no_lines"
  | "setting_unreadable";

export interface OwnerMonthlyReport extends OwnerMonthlyReportEmail {
  agentId: string;
  producerName: string;
  month: ReportPeriod;
  /** True when the month is the current (unfinished) Oslo month. */
  partialMonth: boolean;
  /** Every number, also those below the threshold. */
  numbers: OwnerReportNumbers;
  /** The lines the e-mail has. */
  lines: OwnerReportLine[];
  /** The stored Google period the numbers are from; null = not stored. */
  google: ProfileGoogleReader["period"];
  mineValgUrl: string;
  unsubscribeUrl: string | null;
  /** The two additions when this is the send edition; null = without them. */
  extras: OwnerReportExtras | null;
  notifyReport: string | null;
  /** The entry's run-time status (coming_soon = owners cannot change it yet; the default applies, except a recipient's unsubscribe). */
  notifyReportStatus: OwnerFeatureStatus;
  isOwner: boolean;
  wouldSend: boolean;
  wouldSendReason: WouldSendReason;
}

export function ownerEmailPublicBase(): string {
  return (process.env.APP_URL || "https://rettfrabonden.com").replace(/\/+$/, "");
}

/** «Mine valg» for one RFB agent, anchored at the row (live) or the planned list (coming_soon) of `key`. */
export function ownerMineValgUrlFor(agentId: string, key: string): string {
  const entry = getOwnerFeature(key, ownerFeatureRegistryFor("rfb"));
  const anchor = ownerFeatureStatus(entry) === "live" ? ownerRowAnchor(key) : ownerPlannedAnchor(key);
  return `${ownerEmailPublicBase()}/eier/${encodeURIComponent(agentId)}/valg#${anchor}`;
}

export function ownerMineValgReportUrl(agentId: string): string {
  return ownerMineValgUrlFor(agentId, "notify.report");
}

/** The agent's public profile path (the key the raw page-view rows use). */
export function ownerProfilePath(producerName: string): string {
  return `/produsent/${slugify(producerName)}`;
}

export function ownerReportUnsubscribeUrl(agentId: string): string | null {
  const token = makeOwnerReportUnsubToken(agentId);
  return token ? `${ownerEmailPublicBase()}${OWNER_REPORT_UNSUB_PATH}${token}` : null;
}

/** The numbers and lines as the dry run and the admin preview show them. */
export function ownerReportNumbersView(report: Pick<OwnerMonthlyReport, "numbers" | "lines">) {
  const n = report.numbers;
  return {
    /** null = unknown, never 0. */
    google_impressions: n.search ? n.search.impressions : null,
    google_clicks: n.search ? n.search.clicks : null,
    google_ai_impressions: n.ai ? n.ai.impressions : null,
    assistant_opens: n.assistants ? n.assistants.value : null,
    /** The first day counted, when that is after the period's first day. */
    assistant_counted_from: n.assistants ? n.assistants.countedFrom : null,
    /** With any, assistant_opens is a minimum. */
    assistant_unknown_days: n.assistantUnknownDays,
    /** The lines the e-mail has, in its order. */
    lines: report.lines.map((l) => l.kind),
  };
}

/**
 * Reads and renders the report for one producer and period. null = unknown
 * agent. `sources` = readOwnerReportSources for the same period; without it
 * they are read here. Read only: SELECTs, no writes, no sending.
 */
export function buildOwnerMonthlyReport(
  db: Db,
  agentId: string,
  month: ReportPeriod,
  opts: { nowMs?: number; registry?: OwnerFeatureEntry[]; extras?: boolean; sources?: OwnerReportSources } = {},
): OwnerMonthlyReport | null {
  const nowMs = opts.nowMs ?? Date.now();
  const row = db.prepare(
    `SELECT a.id AS id, a.name AS name, a.is_active AS is_active, ${customerRuleSql("a")} AS owned
       FROM agents a WHERE a.id = ?`,
  ).get(agentId) as { id: string; name: string | null; is_active: number | null; owned: number } | undefined;
  if (!row) return null;

  const producerName = String(row.name ?? "");
  const sources = opts.sources ?? readOwnerReportSources(db, month);
  const numbers = readOwnerReportNumbers(db, { id: agentId, name: producerName }, month, sources);
  const lines = ownerReportLines(numbers);
  const mineValgUrl = ownerMineValgReportUrl(agentId);
  const unsubscribeUrl = ownerReportUnsubscribeUrl(agentId);

  let notifyReport: string | null = null;
  let settingOk = true;
  try {
    const v = featureValue("rfb", agentId, "notify.report", { db, ...(opts.registry ? { registry: opts.registry } : {}) });
    notifyReport = typeof v === "string" ? v : null;
  } catch {
    settingOk = false;
  }
  const isOwner = row.owned === 1;
  let wouldSendReason: WouldSendReason = "would_send_if_sending_existed";
  if (!isOwner) wouldSendReason = "not_owner";
  else if (row.is_active !== 1) wouldSendReason = "inactive";
  else if (!settingOk) wouldSendReason = "setting_unreadable";
  else if (notifyReport === "off") wouldSendReason = "notify_report_off";
  // Once a quarter for everyone: the choice «månedlig» has no report of its own.
  else if (!isQuarterEndMonth(month.month)) wouldSendReason = "quarterly_not_due";
  else if (!unsubscribeUrl) wouldSendReason = "no_signing_secret";
  else if (lines.length === 0) wouldSendReason = "no_lines";

  const notifyReportStatus = ownerFeatureStatus(getOwnerFeature("notify.report", opts.registry ?? ownerFeatureRegistryFor("rfb")));
  // The send edition (T9): when the send flag is on, or when the caller asks
  // for it (admin preview ?tillegg=1, the job's dry run).
  const withExtras = opts.extras ?? isOwnerMonthlyReportSendEnabled();
  const extras = withExtras ? readOwnerReportExtras(db, agentId, month, { frequencyChoice: notifyReportStatus === "live" }) : null;
  // The send edition links to the top of «Mine valg» while the frequency
  // choice is not built: its row then stands in the box «Planlagt» («Dette er
  // ikke bygget ennå»), which is the wrong place to land from a report that
  // has just arrived. Without the additions the link is as before.
  const linkUrl = extras && !extras.frequencyChoice ? mineValgUrl.replace(/#.*$/, "") : mineValgUrl;
  const email = renderOwnerMonthlyReport({ producerName, numbers, mineValgUrl: linkUrl, unsubscribeUrl, extras });
  return {
    ...email,
    agentId,
    producerName,
    month,
    partialMonth: month.month === osloMonthOf(nowMs),
    numbers,
    lines,
    google: sources.google.period,
    // The link the e-mail above carries, so a copy rendered from this object
    // (the control copy) and the admin preview's `links` show the same one.
    mineValgUrl: linkUrl,
    unsubscribeUrl,
    extras,
    notifyReport,
    notifyReportStatus,
    isOwner,
    wouldSend: wouldSendReason === "would_send_if_sending_existed",
    wouldSendReason,
  };
}
