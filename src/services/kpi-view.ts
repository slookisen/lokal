// ─── KPI view: values, comparison and number control for one site ─────────
// A2A dev-request 2026-12-26-kpi-dashbord-per-nettsted.
//
// Turns the stored daily numbers into what the page and the routine read:
// value for the last 7, 28 or 90 whole UTC days (or 1, 4 or 13 whole weeks),
// the same length before it, and whether the difference is larger than the
// number's normal swings. Rules that keep it honest:
//   - a missing day is "not measured", never 0;
//   - two periods are compared only when every day of both is measured;
//   - "bedre"/"dårligere" needs a change of at least 10 % AND two standard
//     errors, with the larger of the counting noise and the days' own spread,
//     and for weekly numbers at least four weeks on each side;
//   - a day with a sudden spike in clicks or visits (spikeDays) is left out of
//     the visitor numbers, and the page says so.
// The controls («Tallkontroll») check our numbers against each other and
// against Google, and say which of them cannot be trusted.
//
// Small tables only, so it runs on the main thread. Never throws for one
// source: that KPI then says why it has no value.

import type Database from "better-sqlite3";
import { SEARCH_CONSOLE_DOMAINS } from "../config/search-consoles";
import {
  CLICKS_COUNTED_SINCE, KPI_RFB_LEGACY_TEST_AGENT_ID, KPI_RFB_TEST_ORIGINS, nightRatio, trafficVersionOf, type KpiDaySummary,
} from "./kpi-daily-compute";
import { kpiDefinition, kpisFor, SITE_NAMES, type KpiDefinition, type KpiKey } from "./kpi-registry";
import { readKpiDays, readSnapshots, readTargets, type KpiTarget, type StoredKpiDay } from "./kpi-store";
import type { CatalogNumbers } from "./kpi-catalog";
import type { VerticalId } from "./analytics-service";
import { computeGardssalgOverview, computeRfbOverview } from "./admin-order-stats";
import { isoWeekStart, ownBrandsCited } from "./ai-citation/panel-runner";
import { aiDeliveriesCountingSince } from "./profile-ai-deliveries-compute";
import { addDays, dayMs, dayOf } from "./traffic-history-compute";

type Db = Database.Database;

export const KPI_PERIODS = [7, 28, 90] as const;
export type KpiPeriodDays = (typeof KPI_PERIODS)[number];
const WEEKS_FOR: Record<KpiPeriodDays, number> = { 7: 1, 28: 4, 90: 13 };

/** Smallest relative change shown as better or worse. */
export const MIN_CLEAR_CHANGE = 0.1;
/** Standard errors a difference must exceed to be called one (more when few days or weeks say how much is normal, see clearLimit). */
export const CLEAR_Z = 2;
/** Fewest weeks on each side before a weekly number is called better or worse: fewer do not show how much a normal week varies. */
export const MIN_JUDGED_WEEKS = 4;
/** Fewest cases on each side before two shares are compared. */
export const MIN_SHARE_CASES = 30;
/** Fewest days (or weeks) with cases on each side: with fewer, one or two visitors decide the share. */
export const MIN_SHARE_DAYS = 4;

export interface KpiDeps {
  main: Db;
  /** Null when the site is not on in this environment. */
  experiences: Db | null;
  catalog: (vertical: VerticalId) => CatalogNumbers;
}

/** `out`: a day left out because of a sudden spike (v is null, but it was measured). */
export interface KpiPoint { t: string; v: number | null; out?: true }

export type KpiSignal = "bedre" | "darligere" | "uklar";

export interface KpiRow extends KpiDefinition {
  value: number | null;
  previous: number | null;
  /** antall: relative (0.12 = +12 %); andel: difference in the share; plassering: difference in places. Null without a comparison. */
  change: number | null;
  signal: KpiSignal | null;
  /** The comparison in words, or why there is none. */
  comparison: string;
  period: { from: string; to: string; measured: number; expected: number; unit: "dager" | "uker" } | null;
  series: KpiPoint[];
  /** The number behind the number, e.g. «50 eiere totalt». */
  context: string | null;
  /** Set when the control says this KPI should be read with care right now. */
  warning: string | null;
  /** Why `value` is null. */
  missing: string | null;
  /** Days of the period left out of the number because of a sudden spike (spikeDays). */
  leftOut?: number;
  /** The same for the period before, when the two are compared. A count's `previous` is then for as many days as `value`. */
  leftOutBefore?: number;
  target: KpiTarget | null;
  /**
   * Whether the target is reached. A target for a count is for 28 days (four
   * Google weeks), so in a view of 7 or 90 days, or with days missing, it is null.
   */
  targetMet: boolean | null;
}

/** The period a count's target is for. */
export const TARGET_DAYS = 28;

export function targetMet(k: Pick<KpiRow, "unit" | "rhythm" | "better" | "value" | "period" | "leftOut">, target: KpiTarget | null, days: number): boolean | null {
  if (!target || k.value === null) return null;
  if (k.unit === "antall" && k.rhythm !== "naa" && (days !== TARGET_DAYS || !k.period || k.period.measured < k.period.expected)) return null;
  const met = k.better === "opp" ? k.value >= target.value : k.value <= target.value;
  // A count without some of its days can be too low for the target only because of that.
  return !met && k.unit === "antall" && k.leftOut ? null : met;
}

export interface KpiControl {
  key: string;
  label: string;
  status: "ok" | "se_paa" | "feil";
  text: string;
  /** What the numbers behind the sentence are. */
  numbers: Record<string, number | string | null>;
}

export interface KpiView {
  vertical: VerticalId;
  site: string;
  domain: string;
  days: KpiPeriodDays;
  generatedAt: string;
  kpis: KpiRow[];
  controls: KpiControl[];
}

// ── Formatting (Norwegian, as on the page) ─────────────────────────────

const NB = new Intl.NumberFormat("nb-NO", { maximumFractionDigits: 0 });
const NB1 = new Intl.NumberFormat("nb-NO", { maximumFractionDigits: 1 });
export const fmtCount = (n: number): string => NB.format(n);
export const fmtShare = (x: number): string => `${NB1.format(x * 100)} %`;
export function fmtDay(day: string): string {
  return new Date(`${day}T00:00:00Z`).toLocaleDateString("nb-NO", { day: "numeric", month: "short", timeZone: "UTC" });
}

/** Short month names end with a full stop, except «mai». */
const sentence = (s: string): string => (s.endsWith(".") ? s : `${s}.`);

// ── Comparing two periods ──────────────────────────────────────────────

/** Variance of a sum of counts: counting noise, or the spread between the days when that is larger. */
function sumVariance(xs: readonly number[]): number {
  const sum = xs.reduce((a, b) => a + b, 0);
  if (xs.length < 4) return Math.max(sum, 1);
  const mean = sum / xs.length;
  const spread = xs.reduce((a, x) => a + (x - mean) ** 2, 0) / (xs.length - 1);
  return Math.max(sum, spread * xs.length, 1);
}

/** Student's t at 5 % for `n` days or weeks in all, never under CLEAR_Z. */
function clearLimit(n: number): number {
  const df = n - 2;
  return df < 1 ? Infinity : Math.max(CLEAR_Z, 1.96 + 2.4 / df + 2.8 / (df * df));
}

/** Better, worse or unclear, from the two values and how much a difference between them varies. */
function verdict(a: number, b: number, variance: number, n: number, better: "opp" | "ned"): KpiSignal {
  const rel = b === 0 ? (a === 0 ? 0 : 1) : (a - b) / b;
  if (variance <= 0 || Math.abs(a - b) / Math.sqrt(variance) < clearLimit(n) || Math.abs(rel) < MIN_CLEAR_CHANGE) return "uklar";
  return (a > b) === (better === "opp") ? "bedre" : "darligere";
}

const sumOf = (xs: readonly number[]): number => xs.reduce((a, b) => a + b, 0);

export function countSignal(now: readonly number[], before: readonly number[], better: "opp" | "ned"): KpiSignal {
  // Per day, so that days left out on one side do not count as fewer.
  const per = now.length / before.length;
  return verdict(sumOf(now), sumOf(before) * per, sumVariance(now) + sumVariance(before) * per * per, now.length + before.length, better);
}

export interface Cases { hits: number; of: number }
const totalOf = (xs: readonly Cases[]): Cases => xs.reduce((a, x) => ({ hits: a.hits + x.hits, of: a.of + x.of }), { hits: 0, of: 0 });

/** A day without cases says nothing about how much a share varies. */
const withCases = (xs: readonly Cases[]): Cases[] => xs.filter((x) => x.of > 0);
const tooFewCases = (xs: readonly Cases[]): boolean => totalOf(xs).of < MIN_SHARE_CASES || withCases(xs).length < MIN_SHARE_DAYS;

/** Two shares, each given per day (or week): cases of one day often go together, so the spread between the days counts too. */
export function shareSignal(allNow: readonly Cases[], allBefore: readonly Cases[], better: "opp" | "ned"): KpiSignal {
  if (tooFewCases(allNow) || tooFewCases(allBefore)) return "uklar";
  const [now, before] = [withCases(allNow), withCases(allBefore)];
  const [a, b] = [totalOf(now), totalOf(before)];
  const p = (a.hits + b.hits) / (a.of + b.of);
  const variance = (xs: readonly Cases[], t: Cases) => {
    const spread = xs.reduce((s, x) => s + (x.hits - (t.hits / t.of) * x.of) ** 2, 0) * (xs.length / (xs.length - 1));
    return Math.max((p * (1 - p)) / t.of, spread / t.of ** 2);
  };
  return verdict(a.hits / a.of, b.hits / b.of, variance(now, a) + variance(before, b), now.length + before.length, better);
}

const UNCLEAR = "Innenfor vanlige svingninger";
const CLEAR = "Tydelig endring";
const SHORT_HISTORY = "For kort historikk til å sammenligne";
const FEW_WEEKS = "Under fire uker er for lite til å si om endringen er tydelig";
const FEW_CASES = "For få tall til å si om endringen er tydelig";
const say = (signal: KpiSignal): string => (signal === "uklar" ? UNCLEAR : CLEAR);
/** The signal between two shares and the sentence for it. */
function judgeShares(now: readonly Cases[], before: readonly Cases[], better: "opp" | "ned"): { signal: KpiSignal; comparison: string } {
  const signal = shareSignal(now, before, better);
  return { signal, comparison: tooFewCases(now) || tooFewCases(before) ? FEW_CASES : say(signal) };
}

/** Why there is no comparison: the numbers do not go that far back, or some in between are missing. */
function whyNot(before: readonly unknown[], now: readonly unknown[], unit: "dager" | "uker"): string {
  const all = [...before, ...now];
  const holes = all.slice(all.findIndex((x) => x !== null)).filter((x) => x === null).length;
  if (!holes) return SHORT_HISTORY;
  return `${holes} ${holes > 1 ? unit : unit === "dager" ? "dag" : "uke"} mangler, så periodene kan ikke sammenlignes`;
}

type RowParts = Pick<KpiRow, "value" | "previous" | "change" | "signal" | "comparison" | "period" | "series" | "context" | "missing" | "leftOut" | "leftOutBefore">;

const nothing = (missing: string): RowParts => ({
  value: null, previous: null, change: null, signal: null, comparison: "", period: null, series: [], context: null, missing,
});

function daysBetween(from: string, to: string): string[] {
  const out: string[] = [];
  for (let d = from; d <= to; d = addDays(d, 1)) out.push(d);
  return out;
}

/** Two periods of the same length; `prevTo` need not be the day before `from`. */
interface Window { from: string; to: string; prevFrom: string; prevTo: string; days: number }

export function kpiWindow(days: KpiPeriodDays, nowMs: number): Window {
  const to = addDays(dayOf(nowMs), -1);
  const from = addDays(to, -(days - 1));
  return { from, to, days, prevFrom: addDays(from, -days), prevTo: addDays(from, -1) };
}

// ── Days with a sudden spike ───────────────────────────────────────────

/** A spike is at least this many clicks or active visits in a day … */
export const SPIKE_MIN = 10;
/** … and more than this many times the median day of the SPIKE_BASE_DAYS before it. */
export const SPIKE_TIMES = 5;
export const SPIKE_BASE_DAYS = 28;
/** Fewer measured days than this before it do not show what is usual. */
export const SPIKE_MIN_BASE = 7;
/** More days in a row than this is a lasting change, not a spike: those days count. */
export const SPIKE_MAX_RUN = 2;
/** The day next to a run belongs to it when it has at least this share of the run's largest day. */
export const SPIKE_RUN_LEVEL = 1 / 3;

export interface SpikeDays {
  /** Spikes: left out of the visitor numbers. */
  out: Set<string>;
  /** Over the limit, but the days around them were high too (more than SPIKE_MAX_RUN days): they count, and the control says so. */
  lasting: Set<string>;
  /** Too few days before them to tell. */
  unjudged: Set<string>;
}

function median(xs: readonly number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

/**
 * Days when somebody went through the site in a way people do not: far more
 * confirmed clicks or active visits than usual, for a day or two. Crawlers that
 * change address look like many visitors with a few pages each, so no rule per
 * visitor finds them; the day does. `days` is oldest first.
 */
export function spikeDays(days: readonly StoredKpiDay[]): SpikeDays {
  const r: SpikeDays = { out: new Set(), lasting: new Set(), unjudged: new Set() };
  const numbers = [(s: KpiDaySummary) => s.clicks.confirmed, (s: KpiDaySummary) => s.activeVisits]
    .map((pick) => new Map(days.map((d) => [d.day, pick(d.summary)])));
  const over = numbers.map((at) => {
    const found = new Set<string>();
    for (const [day, n] of at) {
      const base: number[] = [];
      for (let i = 1; i <= SPIKE_BASE_DAYS; i++) { const v = at.get(addDays(day, -i)); if (v !== undefined) base.push(v); }
      if (base.length < SPIKE_MIN_BASE) r.unjudged.add(day);
      else if (n >= SPIKE_MIN && n > SPIKE_TIMES * median(base)) found.add(day);
    }
    return found;
  });
  const isOver = (day: string) => over.some((o) => o.has(day));
  // Days over the limit next to each other are judged together, so that a run is never split.
  for (const { day: first } of days) {
    if (!isOver(first) || isOver(addDays(first, -1))) continue;
    const run = [first];
    while (isOver(addDays(run[run.length - 1], 1))) run.push(addDays(run[run.length - 1], 1));
    const last = run[run.length - 1];
    // High beside the run's largest day, without being over the limit itself.
    const largest = over.map((o, i) => Math.max(0, ...run.filter((d) => o.has(d)).map((d) => numbers[i].get(d)!)));
    const high = (day: string) => largest.some((n, i) => n > 0 && (numbers[i].get(day) ?? -1) >= n * SPIKE_RUN_LEVEL);
    let length = run.length;
    for (let i = 1; length <= SPIKE_MAX_RUN && high(addDays(first, -i)); i++) length++;
    for (let i = 1; length <= SPIKE_MAX_RUN && high(addDays(last, i)); i++) length++;
    for (const day of run) (length > SPIKE_MAX_RUN ? r.lasting : r.out).add(day);
  }
  return r;
}

/**
 * The stored days of one site in [from, to] with clicks counted, and which of
 * them are spikes. Reads as many days on each side as the answer can depend on,
 * so a day gets the same answer whatever period is shown.
 */
export function activityDays(db: Db, vertical: VerticalId, from: string, to: string): { days: StoredKpiDay[]; spikes: SpikeDays } {
  const since = CLICKS_COUNTED_SINCE[vertical];
  const around = readKpiDays(db, vertical, addDays(from, -(SPIKE_BASE_DAYS + SPIKE_MAX_RUN)), addDays(to, SPIKE_MAX_RUN)).filter((d) => since === null || d.day >= since);
  const shown = (set: Set<string>) => new Set([...set].filter((day) => day >= from && day <= to));
  const { out, lasting, unjudged } = spikeDays(around);
  return { days: around.filter((d) => d.day >= from && d.day <= to), spikes: { out: shown(out), lasting: shown(lasting), unjudged: shown(unjudged) } };
}

const NO_DAYS: ReadonlySet<string> = new Set();
const ONLY_SPIKES = "Bare dager med robottopp i perioden";
const ONLY_SPIKES_BEFORE = "Bare dager med robottopp i perioden før";

/** A daily count. `valueOf` gives null for a day that was not measured; `leftOut` are measured days that do not count. */
export function dailyCount(def: Pick<KpiDefinition, "better">, w: Window, valueOf: (day: string) => number | null, leftOut: ReadonlySet<string> = NO_DAYS): RowParts {
  const [days, daysBefore] = [daysBetween(w.from, w.to), daysBetween(w.prevFrom, w.prevTo)];
  const [now, before] = [days.map(valueOf), daysBefore.map(valueOf)];
  const measured = now.filter((v) => v !== null).length;
  if (!measured) return nothing("Ikke målt i perioden ennå");
  const counting = (ds: string[], vs: Array<number | null>) => vs.filter((v, i): v is number => v !== null && !leftOut.has(ds[i]));
  const [a, b] = [counting(days, now), counting(daysBefore, before)];
  const period = { from: w.from, to: w.to, measured, expected: w.days, unit: "dager" as const };
  const base = { period, series: days.map((t, i): KpiPoint => (leftOut.has(t) ? { t, v: null, out: true } : { t, v: now[i] })), context: null, leftOut: measured - a.length };
  if (!a.length) return { ...nothing(ONLY_SPIKES), ...base };
  const value = sumOf(a);
  const none = { value, previous: null, change: null, signal: null, missing: null };
  if (measured < w.days || before.includes(null)) return { ...base, ...none, comparison: whyNot(before, now, "dager") };
  if (!b.length) return { ...base, ...none, comparison: ONLY_SPIKES_BEFORE };
  const previous = sumOf(b) * (a.length / b.length); // for as many days as count in this period
  const signal = countSignal(a, b, def.better);
  return {
    ...base, value, previous: Math.round(previous), change: previous > 0 ? (value - previous) / previous : null, signal,
    comparison: say(signal), missing: null, leftOutBefore: w.days - b.length,
  };
}

/** A daily share: hits and total per day. */
export function dailyShare(def: Pick<KpiDefinition, "better">, w: Window, valueOf: (day: string) => Cases | null, leftOut: ReadonlySet<string> = NO_DAYS): RowParts {
  // A day left out is a measured day without cases.
  const read = (day: string): Cases | null => { const x = valueOf(day); return x && leftOut.has(day) ? { hits: 0, of: 0 } : x; };
  const now = daysBetween(w.from, w.to).map((t) => ({ t, x: read(t) }));
  const before = daysBetween(w.prevFrom, w.prevTo).map(read);
  const measured = now.filter((p) => p.x !== null).map((p) => p.x!);
  if (!measured.length) return nothing("Ikke målt i perioden ennå");
  const a = totalOf(measured);
  const period = { from: w.from, to: w.to, measured: measured.length, expected: w.days, unit: "dager" as const };
  const series = now.map((p): KpiPoint => (leftOut.has(p.t) ? { t: p.t, v: null, out: true } : { t: p.t, v: p.x && p.x.of > 0 ? p.x.hits / p.x.of : null }));
  const leftOutDays = now.filter((p) => p.x !== null && leftOut.has(p.t)).length;
  if (!a.of) return { ...nothing(leftOutDays ? "Ingen søk utenom dagene med robottopp" : "Ingen søk å regne av i perioden"), period, series, leftOut: leftOutDays };
  const base = { value: a.hits / a.of, period, series, context: null, missing: null, leftOut: leftOutDays };
  const none = { previous: null, change: null, signal: null };
  if (measured.length < w.days || !before.every((x) => x !== null)) return { ...base, ...none, comparison: whyNot(before, now.map((p) => p.x), "dager") };
  const b = totalOf(before as Cases[]);
  if (!b.of) return { ...base, ...none, comparison: "Ingen søk å sammenligne med i perioden før" };
  return { ...base, previous: b.hits / b.of, change: a.hits / a.of - b.hits / b.of, ...judgeShares(measured, before as Cases[], def.better), leftOutBefore: daysBetween(w.prevFrom, w.prevTo).filter((t) => leftOut.has(t)).length };
}

/** What to say next to two numbers when days were left out of one of them; empty when none were. */
export const leftOutNote = (k: Pick<KpiRow, "leftOut" | "leftOutBefore">, unit: KpiDefinition["unit"]): string =>
  !k.leftOut && !k.leftOutBefore ? "" : ` Dager med robottopp er holdt utenfor${unit === "antall" ? ", og periodene er regnet for like mange dager" : ""}.`;

// ── Search consoles (whole weeks) ──────────────────────────────────────

interface ConsoleWeek { week: string; clicks: number; impressions: number; position: number | null }

export function readConsoleWeeks(db: Db, domain: string, source: "gsc" | "bing", limit = 26): ConsoleWeek[] {
  const rows = db.prepare(`
    SELECT week, MAX(CASE WHEN metric = 'clicks' THEN value END) AS clicks,
           MAX(CASE WHEN metric = 'impressions' THEN value END) AS impressions,
           MAX(CASE WHEN metric = 'position' THEN value END) AS position
      FROM search_console_weekly
     WHERE domain = ? AND source = ? AND dimension = 'total' AND metric IN ('clicks', 'impressions', 'position')
     GROUP BY week HAVING clicks IS NOT NULL AND impressions IS NOT NULL
     ORDER BY week DESC LIMIT ?
  `).all(domain, source, limit) as ConsoleWeek[];
  return rows.reverse();
}

/** The last `n` calendar weeks ending at the newest stored one, and the `n` before; null in place of a week that is not stored. */
interface WeekWindow<T> { now: Array<T | null>; before: Array<T | null>; from: string; to: string }

function weekWindows<T>(weeks: readonly T[], monday: (w: T) => string, n: number): WeekWindow<T> | null {
  if (!weeks.length) return null;
  const by = new Map(weeks.map((w) => [monday(w), w]));
  const last = monday(weeks[weeks.length - 1]);
  const at = (i: number) => by.get(addDays(last, -7 * i)) ?? null;
  const pick = (start: number) => Array.from({ length: n }, (_, i) => at(start + n - 1 - i));
  return { now: pick(0), before: pick(n), from: addDays(last, -7 * (n - 1)), to: addDays(last, 6) };
}

const consoleMonday = (w: ConsoleWeek): string => w.week;

function consoleRow(def: KpiDefinition, weeks: ConsoleWeek[], win: WeekWindow<ConsoleWeek> | null): RowParts {
  const n = win?.now.length ?? 0;
  if (!win) return nothing("Ingen tall hentet ennå");
  const now = win.now.filter((w): w is ConsoleWeek => w !== null);
  const before = win.before.filter((w): w is ConsoleWeek => w !== null);
  const clicks = (ws: ConsoleWeek[]) => ws.reduce((a, w) => a + w.clicks, 0);
  const impressions = (ws: ConsoleWeek[]) => ws.reduce((a, w) => a + w.impressions, 0);
  const position = (ws: ConsoleWeek[]) => {
    const withPos = ws.filter((w) => w.position !== null && w.impressions > 0);
    const i = impressions(withPos);
    return i ? withPos.reduce((a, w) => a + w.position! * w.impressions, 0) / i : null;
  };
  const one: Record<string, (w: ConsoleWeek) => number | null> = {
    google_klikk: (w) => w.clicks, bing_klikk: (w) => w.clicks, google_visninger: (w) => w.impressions,
    google_plassering: (w) => (w.impressions > 0 ? w.position : null),
    google_klikkandel: (w) => (w.impressions > 0 ? w.clicks / w.impressions : null),
  };
  const period = { from: win.from, to: win.to, measured: now.length, expected: n, unit: "uker" as const };
  const series = weeks.map((w) => ({ t: w.week, v: one[def.key](w) }));
  const base = { period, series, context: null, missing: null };
  const whole = now.length === n && before.length === n;
  const none = { previous: null, change: null, signal: null, comparison: whyNot(win.before, win.now, "uker") };
  const judged = (x: { signal: KpiSignal; comparison: string }) => (n < MIN_JUDGED_WEEKS ? { signal: null, comparison: FEW_WEEKS } : x);

  if (def.unit === "plassering") {
    const a = position(now);
    const b = whole ? position(before) : null;
    if (a === null) return { ...nothing("Ikke vist i Google i perioden"), period, series };
    if (!whole) return { ...base, value: a, ...none };
    if (b === null) return { ...base, value: a, ...none, comparison: "Ikke vist i Google i perioden før" };
    return { ...base, value: a, previous: b, change: a - b, signal: null, comparison: "Plassering vurderes ikke automatisk" };
  }
  if (def.unit === "andel") {
    const a = { hits: clicks(now), of: impressions(now) };
    const b = { hits: clicks(before), of: impressions(before) };
    if (!a.of) return { ...nothing("Ikke vist i Google i perioden"), period, series };
    if (!whole) return { ...base, value: a.hits / a.of, ...none };
    if (!b.of) return { ...base, value: a.hits / a.of, ...none, comparison: "Ikke vist i Google i perioden før" };
    const cases = (ws: ConsoleWeek[]): Cases[] => ws.map((x) => ({ hits: x.clicks, of: x.impressions }));
    return { ...base, value: a.hits / a.of, previous: b.hits / b.of, change: a.hits / a.of - b.hits / b.of, ...judged(judgeShares(cases(now), cases(before), def.better)) };
  }
  const pick = def.key === "google_visninger" ? (w: ConsoleWeek) => w.impressions : (w: ConsoleWeek) => w.clicks;
  const value = now.reduce((a, w) => a + pick(w), 0);
  if (!whole) return { ...base, value, ...none };
  const prev = before.reduce((a, w) => a + pick(w), 0);
  const signal = countSignal(now.map(pick), before.map(pick), def.better);
  return { ...base, value, previous: prev, change: prev > 0 ? (value - prev) / prev : null, ...judged({ signal, comparison: say(signal) }) };
}

// ── The AI citation panel (ISO weeks) ──────────────────────────────────

export const ENGINE_NAMES: Record<string, string> = { anthropic: "Claude", openai: "ChatGPT", perplexity: "Perplexity", gemini: "Gemini" };

export interface CitationWeek {
  week: string;
  start: string;
  /** engine → answers and answers that cited this site. */
  engines: Record<string, { answers: number; hits: number; errors: number }>;
}

/** Per week and engine: how many of the site's questions were answered, and how many answers cited the site itself. */
export function readCitationWeeks(db: Db, vertical: VerticalId, limit = 26): CitationWeek[] {
  const rows = db.prepare(`
    SELECT week, engine, status, cited_urls AS urls, cited_domains AS domains FROM ai_citation_results
     WHERE vertical = ? AND week IN (SELECT DISTINCT week FROM ai_citation_results WHERE vertical = ? ORDER BY week DESC LIMIT ?)
     ORDER BY week
  `).all(vertical, vertical, limit) as Array<{ week: string; engine: string; status: string; urls: string; domains: string }>;
  const list = (s: string): string[] => { try { const x = JSON.parse(s); return Array.isArray(x) ? x.map(String) : []; } catch { return []; } };
  const weeks = new Map<string, CitationWeek>();
  for (const r of rows) {
    const start = isoWeekStart(r.week);
    if (!start) continue;
    let w = weeks.get(r.week);
    if (!w) { w = { week: r.week, start, engines: {} }; weeks.set(r.week, w); }
    const e = (w.engines[r.engine] ??= { answers: 0, hits: 0, errors: 0 });
    if (r.status === "ok") {
      e.answers += 1;
      if (ownBrandsCited(list(r.urls), list(r.domains)).includes(vertical)) e.hits += 1;
    } else if (r.status === "error") e.errors += 1;
  }
  return [...weeks.values()];
}

const answered = (w: CitationWeek): Cases => totalOf(Object.values(w.engines).map((e) => ({ hits: e.hits, of: e.answers })));

/** Assistants cite us to different degrees, so only periods with the same mix can be compared: at most this much fewer answers from one of them. */
export const MAX_MIX_DIFFERENCE = 0.1;

function sameMix(now: readonly CitationWeek[], before: readonly CitationWeek[]): boolean {
  const answers = (ws: readonly CitationWeek[], engine: string) => ws.reduce((n, w) => n + (w.engines[engine]?.answers ?? 0), 0);
  const engines = new Set([...now, ...before].flatMap((w) => Object.keys(w.engines)));
  return [...engines].every((e) => { const [a, b] = [answers(now, e), answers(before, e)]; return Math.min(a, b) >= (1 - MAX_MIX_DIFFERENCE) * Math.max(a, b); });
}

export function citationRow(def: Pick<KpiDefinition, "better">, all: readonly CitationWeek[], n: number): RowParts {
  // A week without a single answer is not measured, like a week that never ran.
  const weeks = all.filter((w) => answered(w).of > 0);
  const win = weekWindows(weeks, (w) => w.start, n);
  if (!win) return nothing("Ingen svar i siteringspanelet ennå");
  const now = win.now.filter((w): w is CitationWeek => w !== null);
  const before = win.before.filter((w): w is CitationWeek => w !== null);
  const a = totalOf(now.map(answered));
  const base = {
    value: a.hits / a.of,
    period: { from: win.from, to: win.to, measured: now.length, expected: n, unit: "uker" as const },
    series: weeks.map((w) => { const x = answered(w); return { t: w.start, v: x.hits / x.of }; }),
    context: `${fmtCount(a.hits)} av ${fmtCount(a.of)} svar`,
    missing: null,
  };
  const none = { previous: null, change: null, signal: null };
  if (now.length < n || before.length < n) return { ...base, ...none, comparison: whyNot(win.before, win.now, "uker") };
  if (!sameMix(now, before)) return { ...base, ...none, comparison: "Assistentene svarte ikke like mye i de to periodene, så de kan ikke sammenlignes" };
  const b = totalOf(before.map(answered));
  return {
    ...base, previous: b.hits / b.of, change: a.hits / a.of - b.hits / b.of,
    ...(n < MIN_JUDGED_WEEKS ? { signal: null, comparison: FEW_WEEKS } : judgeShares(now.map(answered), before.map(answered), def.better)),
  };
}

// ── Daily counters in lokal.db ─────────────────────────────────────────

function sumByDay(db: Db, table: "profile_ai_clicks" | "profile_ai_deliveries", vertical: VerticalId, from: string, to: string): Map<string, number> {
  return new Map((db.prepare(`SELECT day, SUM(count) AS n FROM ${table} WHERE vertical_id = ? AND day >= ? AND day <= ? GROUP BY day`)
    .all(vertical, from, to) as Array<{ day: string; n: number }>).map((r) => [r.day, r.n]));
}

/**
 * First whole day AI clicks were counted as they are now. The counter went live
 * on 2026-10-31, but the links we hand to assistants got their mark with
 * lokal#1357, merged 2026-11-05 16:38Z; before that, clicks on them were missed.
 */
export const AI_CLICKS_COUNTED_SINCE = "2026-11-06";

interface HistoryDay { version: number; humanVisits: number; aiLookups: number | null }

/** Stored traffic-history numbers per day; null where the history says unknown. */
function historyByDay(db: Db, vertical: VerticalId, from: string, to: string): Map<string, HistoryDay> {
  return new Map((db.prepare(`
    SELECT period_start AS day, version, json_extract(summary, '$.groups.human.visits') AS v, json_extract(summary, '$.aiLookups.total') AS l
      FROM traffic_history WHERE period = 'day' AND vertical = ? AND period_start >= ? AND period_start <= ?
  `).all(vertical, from, to) as Array<{ day: string; version: number; v: number; l: number | null }>).map((r) => [r.day, { version: r.version, humanVisits: r.v, aiLookups: r.l }]));
}

const RFB_NOT_TEST = `NOT (COALESCE(origin, '') IN (${KPI_RFB_TEST_ORIGINS.map((o) => `'${o}'`).join(", ")}) OR id = '${KPI_RFB_LEGACY_TEST_AGENT_ID}')`;

/** Owners per day they took over; the same rows as computeRfbOwnerCounts / computeGardssalgOwnerCounts. */
export function newOwners(deps: KpiDeps, vertical: VerticalId, from: string, to: string): Array<{ day: string; id: string; name: string | null }> {
  const sql = vertical === "rfb"
    ? `SELECT date(claimed_at) AS day, id, name FROM agents WHERE claimed_at IS NOT NULL AND is_active = 1 AND ${RFB_NOT_TEST}`
    : `SELECT date(claimed_at) AS day, id, navn AS name FROM experience_providers WHERE claimed_at IS NOT NULL AND COALESCE(is_test_provider, 0) != 1`;
  const db = vertical === "rfb" ? deps.main : deps.experiences;
  if (!db) throw new Error("databasen er ikke tilgjengelig");
  return db.prepare(`SELECT * FROM (${sql}) WHERE day >= ? AND day <= ? ORDER BY day DESC, name`).all(from, to) as Array<{ day: string; id: string; name: string | null }>;
}

// ── The view ───────────────────────────────────────────────────────────

function domainOf(vertical: VerticalId): string {
  return SEARCH_CONSOLE_DOMAINS.find((d) => d.brand === vertical)!.domain;
}

/**
 * Reads everything the KPIs of one site need for a window, once. `read` gives
 * one KPI for that window, or for a shorter one inside it (computeEffect).
 */
function openKpiReader(deps: KpiDeps, vertical: VerticalId, outer: Window, nowMs: number) {
  const db = deps.main;
  const stored = readKpiDays(db, vertical, outer.prevFrom, outer.to);
  const history = historyByDay(db, vertical, outer.prevFrom, outer.to);
  const gsc = readConsoleWeeks(db, domainOf(vertical), "gsc");
  const bing = readConsoleWeeks(db, domainOf(vertical), "bing");
  const citations = readCitationWeeks(db, vertical);
  const catalog = deps.catalog(vertical);

  // Active visits and referrals need the clicks: a day before they were counted is not measured.
  const { days: activity, spikes } = activityDays(db, vertical, outer.prevFrom, outer.to);
  const daily = new Map(activity.map((d) => [d.day, d]));
  const byDay = (pick: (s: KpiDaySummary) => number) => (day: string) => { const d = daily.get(day); return d ? pick(d.summary) : null; };
  const sumIn = (w: Window, pick: (s: KpiDaySummary) => number, skip: ReadonlySet<string> = NO_DAYS) =>
    [...daily.values()].reduce((n, d) => (d.day >= w.from && d.day <= w.to && !skip.has(d.day) ? n + pick(d.summary) : n), 0);
  /** Days counted in different ways are shown, never compared. */
  const sameWay = (r: RowParts, w: Window): RowParts => {
    const versions = new Set([...daily.values()].filter((d) => d.day >= w.prevFrom && d.day <= w.to).map((d) => d.version));
    if (r.previous === null || versions.size < 2) return r;
    return { ...r, previous: null, change: null, signal: null, comparison: "Måten vi teller på ble endret underveis, så periodene kan ikke sammenlignes" };
  };
  const counted = (map: Map<string, number>, from: string | null) => (day: string) => (from !== null && day >= from ? map.get(day) ?? 0 : null);
  const orders = (vals: Array<{ bucket: string; total: number }>) => {
    const m = new Map(vals.map((s) => [s.bucket, s.total]));
    return (day: string) => m.get(day) ?? 0;
  };
  const range = { fra: outer.prevFrom, til: outer.to, til_eksklusiv: addDays(outer.to, 1) };

  const snapshot = (def: KpiDefinition, w: Window, metric: "profiler" | "kontaktandel", value: number | null, context: string | null): RowParts => {
    if (value === null) return nothing("Katalogen kunne ikke leses");
    const days = readSnapshots(db, vertical, metric, addDays(w.from, -1), w.to);
    const before = days.get(addDays(w.from, -1));
    const today = dayOf(nowMs);
    const series: KpiPoint[] = [...days].map(([t, v]) => ({ t, v }));
    series.push({ t: today, v: value });
    const base = { value, series, context, missing: null, period: { from: today, to: today, measured: 1, expected: 1, unit: "dager" as const } };
    if (before === undefined) return { ...base, previous: null, change: null, signal: null, comparison: days.size ? `Målt daglig siden ${fmtDay(series[0].t)}` : "Måles daglig fra i dag" };
    const diff = def.unit === "antall" ? (before > 0 ? (value - before) / before : null) : value - before;
    const same = Math.abs(value - before) < 1e-9;
    const small = same || (before > 0 && Math.abs(value - before) / before < MIN_CLEAR_CHANGE);
    return {
      ...base, previous: before, change: diff,
      signal: small ? "uklar" : (value > before) === (def.better === "opp") ? "bedre" : "darligere",
      comparison: same ? "Uendret" : `Mot ${fmtDay(addDays(w.from, -1))}`,
    };
  };

  const compute: Record<KpiKey, (def: KpiDefinition, w: Window, weeks: number) => RowParts> = {
    henvisninger: (d, w) => {
      const r = sameWay(dailyCount(d, w, byDay((s) => s.clicks.confirmed), spikes.out), w);
      return r.value === null ? r : { ...r, context: `av ${fmtCount(sumIn(w, (s) => s.clicks.stored))} registrerte klikk` };
    },
    aktive_besok: (d, w) => {
      const r = sameWay(dailyCount(d, w, byDay((s) => s.activeVisits), spikes.out), w);
      return r.value === null ? r : { ...r, context: `av ${fmtCount(sumIn(w, (s) => s.humanVisits))} besøk fra nettlesere` };
    },
    sok_uten_treff: (d, w) => {
      const r = sameWay(dailyShare(d, w, (day) => { const s = daily.get(day)?.summary.searches; return s ? { hits: s.activeZero, of: s.active } : null; }, spikes.out), w);
      return r.value === null ? r : { ...r, context: `${fmtCount(sumIn(w, (s) => s.searches.activeZero, spikes.out))} av ${fmtCount(sumIn(w, (s) => s.searches.active, spikes.out))} søk` };
    },
    bestillinger: (d, w) => dailyCount(d, w, orders(computeRfbOverview(db, range, "dag", new Date(nowMs), { db }).series)),
    besoksforesporsler: (d, w) => {
      if (!deps.experiences) return nothing("Opplevagent-databasen er ikke tilgjengelig");
      return dailyCount(d, w, orders(computeGardssalgOverview(deps.experiences, range, "dag", { db }).series));
    },
    nye_eiere: (d, w) => {
      if (vertical === "experiences" && !deps.experiences) return nothing("Opplevagent-databasen er ikke tilgjengelig");
      const perDay = new Map<string, number>();
      for (const o of newOwners(deps, vertical, w.prevFrom, w.to)) perDay.set(o.day, (perDay.get(o.day) ?? 0) + 1);
      return { ...dailyCount(d, w, (day) => perDay.get(day) ?? 0), context: catalog.eiere === null ? null : `${fmtCount(catalog.eiere)} eiere totalt` };
    },
    google_klikk: (d, _w, n) => consoleRow(d, gsc, weekWindows(gsc, consoleMonday, n)),
    google_visninger: (d, _w, n) => consoleRow(d, gsc, weekWindows(gsc, consoleMonday, n)),
    google_plassering: (d, _w, n) => consoleRow(d, gsc, weekWindows(gsc, consoleMonday, n)),
    google_klikkandel: (d, _w, n) => consoleRow(d, gsc, weekWindows(gsc, consoleMonday, n)),
    bing_klikk: (d, _w, n) => consoleRow(d, bing, weekWindows(bing, consoleMonday, n)),
    ai_sitering: (d, _w, n) => citationRow(d, citations, n),
    ai_klikk: (d, w) => dailyCount(d, w, counted(sumByDay(db, "profile_ai_clicks", vertical, w.prevFrom, w.to), AI_CLICKS_COUNTED_SINCE)),
    ai_leveringer: (d, w) => dailyCount(d, w, counted(sumByDay(db, "profile_ai_deliveries", vertical, w.prevFrom, w.to), aiDeliveriesCountingSince())),
    ai_oppslag: (d, w) => dailyCount(d, w, (day) => history.get(day)?.aiLookups ?? null),
    profiler: (d, w) => snapshot(d, w, "profiler", catalog.profiler, null),
    kontaktbare: (d, w) => snapshot(d, w, "kontaktandel",
      catalog.kontaktbare === null || !catalog.profiler ? null : catalog.kontaktbare / catalog.profiler,
      catalog.kontaktbare === null || catalog.profiler === null ? null : `${fmtCount(catalog.profiler - catalog.kontaktbare)} uten kontaktvei`),
  };

  const read = (def: KpiDefinition, w: Window, weeks: number): RowParts => {
    try {
      return compute[def.key](def, w, weeks);
    } catch (err) {
      console.error(`[kpi] ${vertical} ${def.key} failed:`, err instanceof Error ? err.message : String(err));
      return nothing("Kunne ikke leses");
    }
  };
  return { read, stored, spikes, history, gsc, bing, citations };
}

export function computeKpiView(deps: KpiDeps, vertical: VerticalId, days: KpiPeriodDays, nowMs: number): KpiView {
  const w = kpiWindow(days, nowMs);
  const { read, ...data } = openKpiReader(deps, vertical, w, nowMs);
  const controls = computeControls({ ...data, clicksSince: CLICKS_COUNTED_SINCE[vertical], w, nowMs });
  const targets = readTargets(deps.main, vertical);
  const kpis = kpisFor(vertical).map((def): KpiRow => {
    const parts = read(def, w, WEEKS_FOR[days]);
    const target = targets.get(def.key) ?? null;
    return { ...def, ...parts, warning: warningFor(def.key, controls), target, targetMet: targetMet({ ...def, ...parts }, target, days) };
  });
  return {
    vertical, site: SITE_NAMES[vertical].name, domain: domainOf(vertical), days,
    generatedAt: new Date(nowMs).toISOString(), kpis, controls,
  };
}

// ── Before and after an improvement ────────────────────────────────────

export interface KpiEffect {
  /** False until there is a whole week after the day it went live. */
  ready: boolean;
  before: number | null;
  after: number | null;
  signal: KpiSignal | null;
  /** The sentence shown next to the improvement. */
  text: string;
}

/** Whole weeks on each side: weekdays and weekends weigh the same before and after. */
const EFFECT_MAX_WEEKS = 4;

/**
 * The KPI in the 1–4 whole weeks after a day, against as many before it: the
 * largest number of weeks that is measured on both sides. The day itself (or, for
 * weekly numbers, its week) is left out. It shows what happened, not why: other
 * things change in the same weeks.
 */
export function computeEffect(deps: KpiDeps, vertical: VerticalId, kpi: string, shippedOn: string, nowMs: number): KpiEffect | null {
  const def = kpiDefinition(kpi);
  if (!def || !def.verticals.includes(vertical) || def.rhythm === "naa" || def.key === "ai_sitering") return null;
  const waiting = (text: string): KpiEffect => ({ ready: false, before: null, after: null, signal: null, text });
  const WEEK_MS = 7 * 86_400_000;
  let most: number;
  let tryWeeks: (n: number) => RowParts;
  if (def.rhythm === "dag") {
    most = Math.min(EFFECT_MAX_WEEKS, Math.floor((dayMs(dayOf(nowMs)) - dayMs(addDays(shippedOn, 1))) / WEEK_MS));
    if (!(most >= 1)) return waiting(`Kan leses fra ${fmtDay(addDays(shippedOn, 8))}, når en hel uke har gått.`);
    const win = (n: number): Window => ({ from: addDays(shippedOn, 1), to: addDays(shippedOn, 7 * n), prevFrom: addDays(shippedOn, -7 * n), prevTo: addDays(shippedOn, -1), days: 7 * n });
    const reader = openKpiReader(deps, vertical, win(most), nowMs);
    tryWeeks = (n) => reader.read(def, win(n), n);
  } else {
    const all = readConsoleWeeks(deps.main, domainOf(vertical), def.key === "bing_klikk" ? "bing" : "gsc", 104);
    const own = isoMonday(shippedOn);
    most = all.length ? Math.min(EFFECT_MAX_WEEKS, Math.round((dayMs(all[all.length - 1].week) - dayMs(own)) / WEEK_MS)) : 0;
    if (!(most >= 1)) return waiting("Kan leses når den første hele uken etter er hentet fra Google eller Bing.");
    const by = new Map(all.map((x) => [x.week, x]));
    const at = (from: string, n: number) => Array.from({ length: n }, (_, i) => by.get(addDays(from, 7 * i)) ?? null);
    tryWeeks = (n) => consoleRow(def, all, { now: at(addDays(own, 7), n), before: at(addDays(own, -7 * n), n), from: addDays(own, 7), to: addDays(own, 7 * n + 6) });
  }
  for (let weeks = most; weeks >= 1; weeks--) {
    const parts = tryWeeks(weeks);
    if (parts.value === null || parts.previous === null) continue;
    const show = def.unit === "andel" ? fmtShare : def.unit === "plassering" ? (n: number) => NB1.format(n) : fmtCount;
    const word = parts.signal === "bedre" ? "Tydelig bedre." : parts.signal === "darligere" ? "Tydelig dårligere."
      : def.unit === "plassering" ? "" : parts.signal === null ? "For få uker til å si om endringen er tydelig." : parts.comparison === FEW_CASES ? `${FEW_CASES}.` : "Ingen tydelig endring.";
    return {
      ready: true, before: parts.previous, after: parts.value, signal: parts.signal,
      text: `${show(parts.previous)} før, ${show(parts.value)} etter (${weeks} ${weeks === 1 ? "uke" : "uker"} på hver side). ${word}${leftOutNote(parts, def.unit)}`.trim(),
    };
  }
  return waiting("Kan ikke sammenlignes: tall mangler for ukene før eller etter.");
}

function isoMonday(day: string): string {
  return addDays(day, -((new Date(`${day}T00:00:00Z`).getUTCDay() + 6) % 7));
}

// ── Number control ─────────────────────────────────────────────────────

/**
 * Night visits against what a visitor that never sleeps gives (1.0). People in
 * Norway give 0.1–0.2, so 0.3 means some robots and 0.6 more than half.
 */
export const NIGHT_SOME_ROBOTS = 0.3;
export const NIGHT_MOSTLY_ROBOTS = 0.6;
/** Share of visits that go on to a second page or a company. People do that in well over 10 % of visits, so under 5 % most are not people. */
export const ACTIVE_SHARE_MOSTLY_ROBOTS = 0.05;
const ACTIVE_SHARE_MIN_VISITS = 1000;
/** Search numbers older than this are stale (the week closes on Sunday, Google needs about three days, the job runs daily). */
export const CONSOLE_MAX_AGE_DAYS = 14;

interface ControlInput {
  /** Stored days of both periods. */
  stored: readonly StoredKpiDay[];
  /** Before this day active visits and clicks were not whole; null = whole on every stored day. */
  clicksSince: string | null;
  spikes?: SpikeDays;
  history: Map<string, HistoryDay>;
  gsc: ConsoleWeek[];
  bing: ConsoleWeek[];
  citations: CitationWeek[];
  w: Window;
  nowMs: number;
}

export function computeControls(i: ControlInput): KpiControl[] {
  const out: KpiControl[] = [];
  const now = i.stored.filter((d) => d.day >= i.w.from && d.day <= i.w.to);
  const withClicks = now.filter((d) => i.clicksSince === null || d.day >= i.clicksSince);
  const sum = (pick: (s: KpiDaySummary) => number, days = now) => days.reduce((a, d) => a + pick(d.summary), 0);
  const have = new Set(now.map((d) => d.day));

  // 1. Every day measured.
  const missing = daysBetween(i.w.from, i.w.to).filter((d) => !have.has(d));
  out.push({
    key: "dager", label: "Alle dager er målt", status: missing.length ? "se_paa" : "ok",
    text: missing.length
      ? `${now.length} av ${i.w.days} dager er målt. Dager som mangler teller ikke som null, og perioden sammenlignes ikke.`
      : `Alle ${i.w.days} dager i perioden er målt.`,
    numbers: { malt: now.length, dager: i.w.days, forste_manglende: missing[0] ?? null },
  });

  // 2. The same number on both pages. A day only one of them has counted anew
  //    after a change in the counting is compared when both have.
  const both = i.stored.filter((d) => i.history.get(d.day)?.version === trafficVersionOf(d.version));
  const off = both.filter((d) => i.history.get(d.day)!.humanVisits !== d.summary.humanVisits);
  out.push({
    key: "samme_tall", label: "KPI-tallene stemmer med trafikktallene", status: off.length ? "feil" : both.length ? "ok" : "se_paa",
    text: off.length
      ? `${off.length} av ${both.length} dager har ulikt antall besøk i de to tellingene. Tallene for de dagene bør ikke brukes.`
      : both.length ? `Antall besøk er likt i begge tellingene alle ${both.length} dager.` : "Ingen dager å sammenligne ennå.",
    numbers: { dager_sjekket: both.length, dager_med_avvik: off.length, forste_avvik: off[0]?.day ?? null },
  });

  // 3. Are the visitors people? Two signs that do not depend on what the
  //    visitor says it is: people sleep, and some of them open a second page.
  const pct = (x: number) => `${Math.round(x * 100)} %`;
  const visits = sum((s) => s.humanVisits);
  const human = nightRatio(sum((s) => s.humanNightVisits), visits);
  const activeVisits = sum((s) => s.activeVisits, withClicks);
  const ofVisits = sum((s) => s.humanVisits, withClicks);
  const further = ofVisits >= ACTIVE_SHARE_MIN_VISITS ? activeVisits / ofVisits : null;
  const mostly = (human !== null && human > NIGHT_MOSTLY_ROBOTS) || (further !== null && further < ACTIVE_SHARE_MOSTLY_ROBOTS);
  const some = human !== null && human > NIGHT_SOME_ROBOTS;
  out.push({
    key: "mennesker", label: "Klassen «mennesker» er folk", status: human === null ? "se_paa" : mostly ? "feil" : some ? "se_paa" : "ok",
    text: human === null
      ? "For få besøk til å vurdere."
      : `${mostly ? "Klassen er for det meste roboter, og er ikke brukt som KPI. " : some ? "En god del roboter er trolig med. " : ""}` +
        `${further === null ? "" : `${fmtShare(further)} av besøkene gikk videre til en side til eller til en bedrift. `}` +
        `Om natten (kl. 01–06) kommer ${pct(human)} av det en robot som aldri sover ville gitt.`,
    numbers: { besok: visits, gikk_videre: activeVisits, om_natten: sum((s) => s.humanNightVisits), natt_mot_robot: human === null ? null : Math.round(human * 100) / 100 },
  });
  // The visits the KPI counts: without the days with a spike.
  const usual = withClicks.filter((d) => !i.spikes?.out.has(d.day));
  const usualVisits = sum((s) => s.activeVisits, usual);
  const active = nightRatio(sum((s) => s.activeNightVisits, usual), usualVisits);
  out.push({
    key: "aktive", label: "Aktive besøk er folk", status: active === null ? "se_paa" : active > NIGHT_MOSTLY_ROBOTS ? "feil" : active > NIGHT_SOME_ROBOTS ? "se_paa" : "ok",
    text: active === null
      ? "For få aktive besøk til å vurdere."
      : `${active > NIGHT_MOSTLY_ROBOTS ? "Også dette tallet er for det meste roboter. " : active > NIGHT_SOME_ROBOTS ? "Noen roboter er trolig med. " : ""}` +
        `Om natten (kl. 01–06) kommer ${pct(active)} av det en robot som aldri sover ville gitt.`,
    numbers: { besok: usualVisits, om_natten: sum((s) => s.activeNightVisits, usual), natt_mot_robot: active === null ? null : Math.round(active * 100) / 100 },
  });

  const inPeriod = (set: ReadonlySet<string> | undefined) => withClicks.filter((d) => set?.has(d.day));
  const [peaks, lasting, unjudged] = [inPeriod(i.spikes?.out), inPeriod(i.spikes?.lasting), inPeriod(i.spikes?.unjudged)];
  const LIMIT = `minst ${SPIKE_MIN}, og over ${SPIKE_TIMES} ganger så mye som vanlig`;
  const listed = (ds: StoredKpiDay[]) =>
    ds.slice(-3).map((d) => `${fmtDay(d.day)} (${fmtCount(d.summary.clicks.confirmed)} klikk, ${fmtCount(d.summary.activeVisits)} aktive besøk)`).join(", ") +
    (ds.length > 3 ? ` og ${fmtCount(ds.length - 3)} til` : "");
  const spikeText = [
    peaks.length ? `Brå topp (${LIMIT}): ${listed(peaks)}. Det ligner roboter som går gjennom sidene. ${peaks.length > 1 ? "Dagene" : "Dagen"} er holdt utenfor henvisninger, aktive besøk og søk uten treff.` : null,
    lasting.length ? `Over grensen, og dagene rundt var også høye: ${listed(lasting)}. Dagene er regnet med, fordi det kan være ekte vekst. Er det roboter, er tallene for høye.` : null,
    unjudged.length ? `${fmtCount(unjudged.length)} ${unjudged.length > 1 ? "dager" : "dag"} har for få dager før seg til å vurderes.` : null,
  ].filter(Boolean).join(" ");
  out.push({
    key: "robottopper", label: "Ingen brå topper i klikk og besøk", status: spikeText || !withClicks.length ? "se_paa" : "ok",
    text: !withClicks.length ? "Ingen dager å vurdere ennå." : spikeText || `Ingen dager har en brå topp (${LIMIT}).`,
    numbers: {
      dager: peaks.length, klikk: sum((s) => s.clicks.confirmed, peaks), aktive_besok: sum((s) => s.activeVisits, peaks), siste: peaks[peaks.length - 1]?.day ?? null,
      varige_dager: lasting.length, ikke_vurdert: unjudged.length,
    },
  });

  // 4. Our Google visits against Google's own clicks, for the newest week both have.
  const byDay = new Map(i.stored.map((d) => [d.day, d.summary]));
  const week = [...i.gsc].reverse().find((g) => daysBetween(g.week, addDays(g.week, 6)).every((d) => byDay.has(d)));
  if (week) {
    const ours = daysBetween(week.week, addDays(week.week, 6)).reduce((a, d) => a + byDay.get(d)!.humanGoogleVisits, 0);
    // People who hide where they came from make ours lower; more than twice Google's own count cannot be people.
    const tooMany = ours > 2 * week.clicks + 20;
    out.push({
      key: "google", label: "Besøk fra Google mot Googles egne tall", status: tooMany ? "se_paa" : "ok",
      text: `Uken fra ${fmtDay(week.week)}: Google telte ${fmtCount(week.clicks)} klikk, vi så ${fmtCount(ours)} besøk som oppga Google.` +
        (tooMany ? " Overskuddet er roboter som utgir seg for å komme fra Google. Bruk Googles tall." : ""),
      numbers: { uke: week.week, googles_klikk: week.clicks, vare_besok_fra_google: ours },
    });
  }

  // 5. How many of the stored clicks hold.
  const clicks = (pick: (c: KpiDaySummary["clicks"]) => number) => sum((s) => pick(s.clicks), withClicks);
  const stored = clicks((s) => s.stored);
  if (stored > 0) {
    const confirmed = sum((s) => s.clicks.confirmed, usual);
    const onPeaks = sum((s) => s.clicks.confirmed, peaks);
    const repeated = clicks((s) => s.repeated);
    const share = (confirmed + onPeaks + repeated) / stored;
    out.push({
      key: "klikk", label: "Klikk som kan bekreftes", status: share < 0.5 && stored >= 100 ? "se_paa" : "ok",
      text: `${fmtCount(confirmed)} av ${fmtCount(stored)} registrerte klikk er brukt. Resten: ${fmtCount(clicks((s) => s.robot))} fra roboter, ` +
        `${fmtCount(clicks((s) => s.noPageView))} uten at noen hadde åpnet siden, ${fmtCount(clicks((s) => s.tooFast))} raskere enn et menneske klikker, ${fmtCount(repeated)} gjentatte` +
        `${onPeaks ? `, ${fmtCount(onPeaks)} på dager med robottopp` : ""}.`,
      numbers: {
        registrert: stored, bekreftet: confirmed, robottopp: onPeaks, gjentatt: repeated, robot: clicks((s) => s.robot), uten_sidevisning: clicks((s) => s.noPageView),
        for_raskt: clicks((s) => s.tooFast), fra_ai_uten_sidevisning: clicks((s) => s.aiWithoutPageView),
      },
    });
  }

  // 6. Search numbers and the AI panel fresh.
  for (const [key, label, weeks] of [["search_console", "Tall fra Google er ferske", i.gsc], ["bing", "Tall fra Bing er ferske", i.bing]] as const) {
    const last = weeks[weeks.length - 1]?.week ?? null;
    const age = last === null ? null : Math.round((Date.parse(`${dayOf(i.nowMs)}T00:00:00Z`) - Date.parse(`${addDays(last, 6)}T00:00:00Z`)) / 86_400_000);
    out.push({
      key, label, status: age === null || age > CONSOLE_MAX_AGE_DAYS ? "feil" : "ok",
      text: last === null ? "Ingen uker er hentet." : `${sentence(`Nyeste hele uke er mandag ${fmtDay(last)} til søndag ${fmtDay(addDays(last, 6))}`)}${age! > CONSOLE_MAX_AGE_DAYS ? " Hentingen har stoppet." : ""}`,
      numbers: { nyeste_uke: last, dager_siden: age },
    });
  }

  // A week where every question was skipped (the cost limit) has not asked anyone.
  const lastAsked = i.citations.filter((x) => Object.values(x.engines).some((e) => e.answers + e.errors > 0)).pop();
  const panelAge = lastAsked ? Math.round((dayMs(dayOf(i.nowMs)) - dayMs(addDays(lastAsked.start, 6))) / 86_400_000) : null;
  const panelOld = panelAge === null || panelAge > CONSOLE_MAX_AGE_DAYS;
  out.push({
    key: "ai_panel", label: "Målingen av AI-assistentene er fersk", status: panelOld ? "feil" : "ok",
    text: lastAsked ? `Sist målt i uke ${lastAsked.week.slice(-2)}.${panelOld ? " Målingen har stoppet." : ""}` : "Ingen uker er målt.",
    numbers: { nyeste_uke: lastAsked?.week ?? null, dager_siden: panelAge },
  });

  // 7. Which AI assistants the citation panel got answers from.
  const lastCit = i.citations[i.citations.length - 1];
  if (lastCit) {
    const engines = Object.entries(lastCit.engines);
    const dead = engines.filter(([, e]) => e.answers === 0).map(([k]) => ENGINE_NAMES[k] ?? k);
    out.push({
      key: "siteringspanel", label: "Alle AI-assistenter i panelet svarte", status: dead.length ? "feil" : "ok",
      text: dead.length
        ? `${dead.join(" og ")} svarte ikke i uke ${lastCit.week.slice(-2)}. ${dead.length < engines.length ? "«Nevnt av AI-assistenter» gjelder bare de andre." : "Uken er ikke med i «Nevnt av AI-assistenter»."}`
        : `Alle ${engines.length} svarte i uke ${lastCit.week.slice(-2)}.`,
      numbers: { uke: lastCit.week, uten_svar: dead.join(", ") || null },
    });
  }
  return out;
}

/** Which failed control means which KPI must be read with care. */
function warningFor(kpi: KpiKey, controls: readonly KpiControl[]): string | null {
  const bad = (key: string) => controls.some((c) => c.key === key && c.status === "feil");
  const fromVisits = kpi === "aktive_besok" || kpi === "henvisninger" || kpi === "sok_uten_treff";
  if (fromVisits && bad("samme_tall")) return "Tellingen stemmer ikke med trafikktallene";
  if (kpi === "aktive_besok" && bad("aktive")) return "Tallet er for det meste roboter";
  const people = controls.find((c) => c.key === "aktive")?.numbers;
  if (kpi === "aktive_besok" && people?.besok && people.natt_mot_robot === null) return "For få besøk til å vurdere om det er folk";
  if (kpi.startsWith("google_") && bad("search_console")) return "Tallene fra Google er gamle";
  if (kpi === "bing_klikk" && bad("bing")) return "Tallene fra Bing er gamle";
  if (kpi === "ai_sitering" && bad("ai_panel")) return "Målingen er gammel";
  if (kpi === "ai_sitering" && bad("siteringspanel")) return "Ikke alle AI-assistentene svarte";
  return null;
}
