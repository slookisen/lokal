// ─── Admin: KPI dashboard per site ──────────────────────────────────────────
// A2A dev-request 2026-12-26-kpi-dashbord-per-nettsted.
//
//   GET   /admin/analytics/kpi[?vertical=&days=7|28|90]   the KPIs, the number control and open improvements
//   GET   /admin/analytics/kpi/registry                   the KPI list with definitions
//   GET   /admin/analytics/kpi/detail?vertical=&kpi=&days= what is behind one number
//   GET   /admin/analytics/kpi/improvements[?vertical=]    all improvements, with before/after for shipped ones
//   POST  /admin/analytics/kpi/improvements               report one
//   PATCH /admin/analytics/kpi/improvements/:id           status, note, link, day it went live
//   POST  /admin/analytics/kpi/targets                    set or remove a target (Daniel's, on the page)
//
// Read by /admin/dashboard and by the A2A routine platform-kpi-review, which
// only uses the GETs. Stored numbers and small tables only: no page-view scan.
// Mounted in src/index.ts before /admin/analytics with adminLimiter. Auth and
// the host lock follow routes/analytics.ts: on finn-tannlege.com and
// opplevagent.no only that site's numbers can be read or changed.

import { Router, Request, Response } from "express";
import { getDb } from "../database/init";
import type { VerticalId } from "../services/analytics-service";
import { computeKpiDetail } from "../services/kpi-detail";
import { KPI_VERTICALS } from "../services/kpi-daily-compute";
import { kpiDeps } from "../services/kpi-findings";
import { kpiDefinition, KPI_GROUPS, KPI_REGISTRY, SITE_NAMES } from "../services/kpi-registry";
import {
  addImprovement, getKpiJobState, IMPROVEMENT_SEVERITIES, IMPROVEMENT_STATUSES, patchImprovement, readImprovement, readImprovements, setTarget,
  type Improvement, type ImprovementPatch, type ImprovementSeverity, type ImprovementStatus,
} from "../services/kpi-store";
import { computeEffect, computeKpiView, KPI_PERIODS, type KpiEffect, type KpiPeriodDays } from "../services/kpi-view";
import { addDays, dayOf, isDay } from "../services/traffic-history-compute";

const router = Router();

class BadRequest extends Error {}

function requireAdmin(req: Request, res: Response): boolean {
  const expected = process.env.ADMIN_KEY || process.env.ANALYTICS_ADMIN_KEY || "";
  if (!expected) {
    res.status(503).json({ error: "Analytics not configured: ANALYTICS_ADMIN_KEY not set" });
    return false;
  }
  if (req.headers["x-admin-key"] !== expected) {
    res.status(401).json({ error: "Unauthorized" });
    return false;
  }
  return true;
}

function handle(fn: (req: Request) => { status?: number; body: unknown }) {
  return (req: Request, res: Response) => {
    if (!requireAdmin(req, res)) return;
    res.setHeader("Cache-Control", "no-store");
    try {
      const r = fn(req);
      res.status(r.status ?? 200).json(r.body);
    } catch (err) {
      if (err instanceof BadRequest) { res.status(400).json({ error: err.message }); return; }
      console.error("[kpi] request failed:", err instanceof Error ? err.message : String(err));
      res.status(500).json({ error: "KPI-tallene kunne ikke leses" });
    }
  };
}

/** The site a secondary host is bound to (same rule as routes/analytics.ts). */
function lockedVertical(req: Request): VerticalId | undefined {
  const h = (req.hostname || "").toLowerCase();
  if (h.includes("finn-tannlege")) return "dental";
  if (h.includes("opplevagent")) return "experiences";
  return undefined;
}

function siteIn(v: unknown): VerticalId {
  if (typeof v === "string" && (KPI_VERTICALS as readonly string[]).includes(v)) return v as VerticalId;
  throw new BadRequest(`nettstedet må være ett av ${KPI_VERTICALS.join(", ")} (vertical)`);
}

/** The asked site; undefined = all of them. A bound host always gets its own. */
function siteOf(req: Request, v: unknown): VerticalId | undefined {
  const locked = lockedVertical(req);
  if (locked) return locked;
  return v === undefined || v === "" ? undefined : siteIn(v);
}

/** The site a write is for: named in the body, and allowed on this host. */
function siteForWrite(req: Request, v: unknown): VerticalId {
  const site = siteIn(v);
  const locked = lockedVertical(req);
  if (locked && locked !== site) throw new BadRequest(`bare ${locked} kan endres på denne adressen`);
  return site;
}

function daysOf(req: Request): KpiPeriodDays {
  const raw = req.query.days;
  if (raw === undefined || raw === "") return 28;
  const n = typeof raw === "string" ? Number(raw) : NaN;
  if (!(KPI_PERIODS as readonly number[]).includes(n)) throw new BadRequest(`perioden må være ${KPI_PERIODS.join(", ")} dager (days)`);
  return n as KpiPeriodDays;
}

function text(v: unknown, name: string, max: number, required = false): string {
  if (v === undefined || v === null) v = "";
  if (typeof v !== "string") throw new BadRequest(`${name} må være tekst`);
  const s = v.trim();
  if (required && !s) throw new BadRequest(`${name} mangler`);
  if (s.length > max) throw new BadRequest(`${name} kan ha høyst ${max} tegn`);
  return s;
}

function body(req: Request, allowed: readonly string[]): Record<string, unknown> {
  const b = req.body as unknown;
  if (typeof b !== "object" || b === null || Array.isArray(b)) throw new BadRequest("send et JSON-objekt");
  const unknown = Object.keys(b).filter((k) => !allowed.includes(k));
  if (unknown.length) throw new BadRequest(`ukjent felt: ${unknown.join(", ")}`);
  return b as Record<string, unknown>;
}

function kpiFor(v: unknown, vertical: VerticalId): string {
  const def = typeof v === "string" ? kpiDefinition(v) : undefined;
  if (!def || !def.verticals.includes(vertical)) throw new BadRequest(`tallet er ikke i listen for ${vertical} (kpi)`);
  return def.key;
}

/** Open = something to look at: not rejected, not shipped (unless it came back afterwards), and (for automatic ones) still true. */
export function isOpenImprovement(i: Improvement): boolean {
  return i.resolvedAt === null && i.status !== "avvist" && (i.status !== "satt_i_drift" || i.returnedOn !== null);
}

/** An improvement cannot have gone live before the sites did. Also keeps the before/after window to dates that exist. */
const FIRST_SHIP_DAY = "2026-01-01";

/** «2026-02-31» has the right form but is no day. */
const isRealDay = (v: unknown): v is string => typeof v === "string" && isDay(v) && addDays(v, 0) === v;

/** The last run as one site may see it: on a bound host nothing about the other sites. */
function jobFor(locked: VerticalId | undefined) {
  const { running, lastRun } = getKpiJobState();
  if (!lastRun) return { running, lastRun: null };
  const errors = locked
    ? lastRun.errors.filter((e) => e.vertical === locked || e.vertical === null).map((e) => (e.vertical ? e.message : "et felles steg feilet"))
    : lastRun.errors.map((e) => (e.vertical ? `${SITE_NAMES[e.vertical].name}, ${e.message}` : e.message));
  return { running, lastRun: { at: lastRun.at, ms: lastRun.ms, errors, ...(lastRun.skipped ? { skipped: lastRun.skipped } : {}) } };
}

const SEVERITY_ORDER = Object.fromEntries(IMPROVEMENT_SEVERITIES.map((s, i) => [s, i])) as Record<ImprovementSeverity, number>;
const bySeverity = (a: Improvement, b: Improvement) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity] || a.id - b.id;

router.get("/", handle((req) => {
  const db = getDb();
  const only = siteOf(req, req.query.vertical);
  const days = daysOf(req);
  const nowMs = Date.now();
  const deps = kpiDeps(db);
  const sites = (only ? [only] : [...KPI_VERTICALS]).map((v) => ({
    ...computeKpiView(deps, v, days, nowMs),
    improvements: readImprovements(db, v).filter(isOpenImprovement).sort(bySeverity),
    shipped: readImprovements(db, v).filter((i) => i.shippedOn !== null).map((i) => ({ id: i.id, kpi: i.kpi, title: i.title, day: i.shippedOn })),
  }));
  return { body: { days, groups: KPI_GROUPS, sites, job: jobFor(lockedVertical(req)) } };
}));

router.get("/registry", handle((req) => {
  const locked = lockedVertical(req);
  return {
    body: {
      groups: KPI_GROUPS,
      sites: KPI_VERTICALS.filter((v) => !locked || v === locked).map((v) => ({ vertical: v, ...SITE_NAMES[v] })),
      kpis: KPI_REGISTRY.filter((k) => !locked || k.verticals.includes(locked)),
    },
  };
}));

router.get("/detail", handle((req) => {
  const vertical = siteOf(req, req.query.vertical);
  if (!vertical) throw new BadRequest("nettstedet mangler (vertical)");
  const kpi = kpiFor(req.query.kpi, vertical);
  return { body: computeKpiDetail(kpiDeps(getDb()), vertical, kpiDefinition(kpi)!.key, daysOf(req), Date.now()) };
}));

type WithEffect = Improvement & { effect: KpiEffect | null };

function withEffect(i: Improvement): WithEffect {
  const effect = i.status === "satt_i_drift" && i.shippedOn && i.kpi ? computeEffect(kpiDeps(getDb()), i.vertical, i.kpi, i.shippedOn, Date.now()) : null;
  return { ...i, effect };
}

router.get("/improvements", handle((req) => {
  const list = readImprovements(getDb(), siteOf(req, req.query.vertical)).map(withEffect);
  return { body: { statuses: IMPROVEMENT_STATUSES, improvements: list.sort(bySeverity) } };
}));

router.post("/improvements", handle((req) => {
  const b = body(req, ["vertical", "kpi", "severity", "title", "detail", "suggestion"]);
  const vertical = siteForWrite(req, b.vertical);
  const severity = b.severity === undefined ? "middels" : b.severity;
  if (!(IMPROVEMENT_SEVERITIES as readonly unknown[]).includes(severity)) throw new BadRequest(`viktighet må være en av ${IMPROVEMENT_SEVERITIES.join(", ")} (severity)`);
  const created = addImprovement(getDb(), {
    vertical,
    kpi: b.kpi === undefined || b.kpi === null || b.kpi === "" ? null : kpiFor(b.kpi, vertical),
    severity: severity as ImprovementSeverity,
    title: text(b.title, "tittel", 160, true),
    detail: text(b.detail, "beskrivelsen", 4000),
    suggestion: text(b.suggestion, "forslaget", 4000),
  }, dayOf(Date.now()));
  return { status: 201, body: created };
}));

router.patch("/improvements/:id", handle((req) => {
  const id = Number(req.params.id);
  const db = getDb();
  const row = Number.isSafeInteger(id) && id > 0 ? readImprovement(db, id) : null;
  const locked = lockedVertical(req);
  if (!row || (locked && row.vertical !== locked)) return { status: 404, body: { error: "forbedringen finnes ikke" } };
  const b = body(req, ["status", "note", "link", "shippedOn"]);
  const today = dayOf(Date.now());
  const patch: ImprovementPatch = {};
  if (b.status !== undefined) {
    if (!(IMPROVEMENT_STATUSES as readonly unknown[]).includes(b.status)) throw new BadRequest(`status må være en av ${IMPROVEMENT_STATUSES.join(", ")}`);
    patch.status = b.status as ImprovementStatus;
  }
  if (b.note !== undefined) patch.note = text(b.note, "notatet", 4000) || null;
  if (b.link !== undefined) patch.link = text(b.link, "lenken", 300) || null;
  if (b.shippedOn !== undefined) {
    if (b.shippedOn !== null && (!isRealDay(b.shippedOn) || b.shippedOn > today || b.shippedOn < FIRST_SHIP_DAY)) {
      throw new BadRequest(`datoen må være en dag fra ${FIRST_SHIP_DAY} til i dag, skrevet ÅÅÅÅ-MM-DD (shippedOn)`);
    }
    patch.shippedOn = b.shippedOn;
  }
  // The day it went live belongs to that status: set with it, gone without it.
  const status = patch.status ?? row.status;
  if (status === "satt_i_drift") {
    if ((patch.shippedOn === undefined ? row.shippedOn : patch.shippedOn) === null) patch.shippedOn = today;
  } else {
    if (typeof patch.shippedOn === "string") throw new BadRequest("dato satt i drift hører til status satt_i_drift (shippedOn)");
    if (row.shippedOn !== null) patch.shippedOn = null;
  }
  return { body: withEffect(patchImprovement(db, id, patch)!) };
}));

router.post("/targets", handle((req) => {
  const b = body(req, ["vertical", "kpi", "target", "note"]);
  const vertical = siteForWrite(req, b.vertical);
  const kpi = kpiFor(b.kpi, vertical);
  const def = kpiDefinition(kpi)!;
  if (b.target !== null && (typeof b.target !== "number" || !Number.isFinite(b.target) || b.target < 0 || (def.unit === "andel" && b.target > 1))) {
    throw new BadRequest(def.unit === "andel" ? "målet må være en andel fra 0 til 1 (0 til 100 prosent), eller null for å fjerne det (target)" : "målet må være et tall fra 0 og opp, eller null for å fjerne det (target)");
  }
  setTarget(getDb(), vertical, kpi, b.target as number | null, text(b.note, "notatet", 500) || null);
  return { status: 201, body: { vertical, kpi, target: b.target } };
}));

export default router;
