// ─── KPI findings: what the numbers say can be improved ──────────────────
// A2A dev-request 2026-12-26-kpi-dashbord-per-nettsted.
//
// Rules over the KPI view and the search data. Each finding has a stable key,
// so the same problem stays one row in the improvement list
// (kpi_improvements) and is closed by itself when the numbers no longer show
// it. A finding says what we see, why it matters and what to do; it never
// changes anything on the sites.
//
// The limits below only decide when something is worth a line on the page.
// They are not targets: targets are Daniel's, set per KPI on the page.

import type Database from "better-sqlite3";
import type { VerticalId } from "./analytics-service";
import type { ClickChannel, KpiDayDetail } from "./kpi-daily-compute";
import { KPI_VERTICALS } from "./kpi-daily-compute";
import type { KpiKey } from "./kpi-registry";
import { readKpiDetails, syncAutoFindings, writeSnapshots, type AutoFinding, type KpiJobError } from "./kpi-store";
import { readCatalogNumbers, verticalDb, type CatalogNumbers } from "./kpi-catalog";
import {
  activityDays, computeKpiView, fmtCount, fmtShare, kpiWindow, leftOutNote, readCitationWeeks, type KpiDeps, type KpiRow, type KpiView,
} from "./kpi-view";
import { opportunitiesView } from "./search-insights";
import { dayOf } from "./traffic-history-compute";

type Db = Database.Database;

export const FINDING_LIMITS = {
  /** Site searches without a hit, as a share of at least this many searches. */
  zeroShare: 0.15,
  zeroMinSearches: 30,
  /** A search text is listed when it gave nothing at least this many times in the period. */
  zeroTermTimes: 2,
  /** Published profiles without any way to make contact. */
  noContactShare: 0.02,
  /** Weeks without a single mention before it is a finding. */
  citationWeeks: 4,
  /** Estimated extra clicks per 28 days for a search to be listed. */
  extraClicks: 5,
  /** Contact clicks before «nobody orders» means anything. */
  ordersMinReferrals: 50,
} as const;

/** The findings are always made on the same period, whatever the page shows. */
export const FINDINGS_DAYS = 28 as const;

const row = (v: KpiView, key: KpiKey): KpiRow | undefined => v.kpis.find((k) => k.key === key);
const control = (v: KpiView, key: string) => v.controls.find((c) => c.key === key);

export function zeroTermSums(details: readonly KpiDayDetail[]): Array<{ query: string; count: number }> {
  const sums = new Map<string, number>();
  for (const d of details) for (const t of d.zeroTerms) sums.set(t.query, (sums.get(t.query) ?? 0) + t.count);
  return [...sums].map(([query, count]) => ({ query, count })).sort((a, b) => b.count - a.count || (a.query < b.query ? -1 : 1));
}

export interface FindingRun {
  findings: AutoFinding[];
  /** Rules the numbers could not answer this time. A finding from one of them stays open: no numbers is not the same as solved. */
  unjudged: string[];
  errors: string[];
}

export function computeFindings(db: Db, v: KpiView, nowMs: number, cat: CatalogNumbers): FindingRun {
  const out: AutoFinding[] = [];
  const unjudged: string[] = [];
  const errors: string[] = [];
  const unless = (judged: boolean, rule: string) => { if (!judged) unjudged.push(`${rule}:${v.vertical}`); };
  /** Every day of the period is measured. */
  const wholePeriod = control(v, "dager")?.status === "ok";
  const add = (f: Omit<AutoFinding, "vertical" | "key"> & { rule: string }) => {
    const { rule, ...rest } = f;
    out.push({ ...rest, vertical: v.vertical, key: `${rule}:${v.vertical}` });
  };

  // ── Can the numbers be trusted? ──
  const same = control(v, "samme_tall");
  unless(same !== undefined && same.status !== "se_paa", "tall_ulike");
  if (same?.status === "feil") {
    add({
      rule: "tall_ulike", kpi: "aktive_besok", severity: "hoy", title: "To tellinger av samme besøk er ulike",
      detail: same.text, suggestion: "Finn hvorfor kpi_daily og traffic_history er ulike for dagene, og regn dem på nytt.", evidence: evidence(same.numbers),
    });
  }
  const human = control(v, "mennesker");
  unless(typeof human?.numbers.natt_mot_robot === "number", "mennesker_er_roboter");
  if (human?.status === "feil") {
    add({
      rule: "mennesker_er_roboter", kpi: "aktive_besok", severity: "hoy", title: "Tallet «mennesker» er for det meste roboter",
      detail: human.text,
      suggestion: "Bruk aktive besøk og Googles tall når vi viser frem trafikken. En sikker måling krever en liten beskjed fra nettleseren, og det må personvernteksten åpne for først.",
      evidence: evidence(human.numbers),
    });
  }
  const clicks = control(v, "klikk");
  unless(wholePeriod, "klikk_fra_roboter");
  if (clicks?.status === "se_paa") {
    add({
      rule: "klikk_fra_roboter", kpi: "henvisninger", severity: "middels", title: "De fleste registrerte klikk kan ikke bekreftes",
      detail: clicks.text, suggestion: "Vis bekreftede henvisninger, ikke alle klikk, til produsenter og i rapporter.", evidence: evidence(clicks.numbers),
    });
  }
  const peaks = control(v, "robottopper");
  unless(wholePeriod, "robottopper");
  if (Number(peaks?.numbers.dager) > 0 || Number(peaks?.numbers.varige_dager) > 0) {
    add({
      rule: "robottopper", kpi: "henvisninger", severity: "middels", title: "Brå topper i klikk og besøk",
      detail: peaks!.text,
      suggestion: "Hadde vi en kampanje eller omtale den dagen, kan toppen være ekte. Ellers: finn mønsteret i trafikkloggen og lær robotfilteret å kjenne det igjen.",
      evidence: evidence(peaks!.numbers),
    });
  }
  for (const [key, what] of [["search_console", "Google"], ["bing", "Bing"]] as const) {
    const c = control(v, key);
    if (c?.status !== "feil") continue;
    add({
      rule: `gamle_tall_${key}`, kpi: key === "bing" ? "bing_klikk" : "google_klikk", severity: "hoy", title: `Tallene fra ${what} har stoppet`,
      detail: c.text, suggestion: "Sjekk status for søkekonsollene i /health og nøkkelen til tjenesten.", evidence: evidence(c.numbers),
    });
  }
  const fresh = control(v, "ai_panel");
  if (fresh?.status === "feil") {
    add({
      rule: "gamle_tall_ai_panel", kpi: "ai_sitering", severity: "middels", title: "Målingen av AI-assistentene har stoppet",
      detail: fresh.text, suggestion: "Sjekk den ukentlige jobben som stiller spørsmålene til assistentene (siteringspanelet).", evidence: evidence(fresh.numbers),
    });
  }
  const panel = control(v, "siteringspanel");
  unless(panel !== undefined, "assistenter_svarer_ikke");
  if (panel?.status === "feil") {
    add({
      rule: "assistenter_svarer_ikke", kpi: "ai_sitering", severity: "middels", title: "Noen AI-assistenter i målingen svarer ikke",
      detail: panel.text, suggestion: "Sjekk nøkkel, saldo, kostnadstak og modellnavn for assistentene som ikke svarer i siteringspanelet.", evidence: evidence(panel.numbers),
    });
  }

  // ── Main numbers clearly going the wrong way ──
  for (const k of v.kpis) {
    if (k.tier === "hoved") unless(k.signal !== null, `fall_${k.key}`);
    if (k.tier !== "hoved" || k.signal !== "darligere" || k.value === null || k.previous === null) continue;
    const say = k.unit === "andel" ? fmtShare : fmtCount;
    add({
      rule: `fall_${k.key}`, kpi: k.key, severity: "hoy", title: `${k.label} går ned`,
      detail: `${say(k.value)} siste periode mot ${say(k.previous)} perioden før. Endringen er større enn vanlige svingninger.${leftOutNote(k, k.unit)}`,
      suggestion: "Åpne tallet og se hvilken dag, kilde eller side fallet kommer fra.",
      evidence: [`siste periode: ${say(k.value)}`, `perioden før: ${say(k.previous)}`],
    });
  }

  // ── What people look for and do not find ──
  const zero = row(v, "sok_uten_treff");
  const w = kpiWindow(FINDINGS_DAYS, nowMs);
  const { days, spikes } = activityDays(db, v.vertical, w.from, w.to);
  const searches = days.reduce((n, d) => (spikes.out.has(d.day) ? n : n + d.summary.searches.active), 0);
  unless(wholePeriod && searches >= FINDING_LIMITS.zeroMinSearches, "sok_uten_treff");
  if (zero && zero.value !== null && zero.context) {
    if (searches >= FINDING_LIMITS.zeroMinSearches && zero.value >= FINDING_LIMITS.zeroShare) {
      const terms = zeroTermSums(readKpiDetails(db, v.vertical, w.from, w.to, spikes.out)).filter((t) => t.count >= FINDING_LIMITS.zeroTermTimes).slice(0, 10);
      add({
        rule: "sok_uten_treff", kpi: "sok_uten_treff", severity: "middels", title: "Mange søk på siden gir ingen treff",
        detail: `${zero.context} ga ingen treff siste ${FINDINGS_DAYS} dager (${fmtShare(zero.value)}).`,
        suggestion: "Gå gjennom søkene under: noen er skrivemåter søket bør forstå, andre er varer eller steder vi mangler.",
        evidence: terms.map((t) => `«${t.query}» ${fmtCount(t.count)} ganger`),
      });
    }
  }

  // ── Search results where we are seen, but too low to be clicked ──
  try {
    const found = opportunitiesView(db, { domain: v.domain, limit: Number.MAX_SAFE_INTEGER, minImpressions: 50 });
    const list = found.rows as Array<{ query: string; page: string; impressions: number; position: number; extraClicks: number | null }>;
    // No week: no search data for the site; «deleted»: only its sums are kept. extraClicks null: too little shown at the
    // top to estimate from. A week with no search at place 4–20 is an answer: there is nothing left to lift.
    const readable = found.week !== null && !found.note?.includes("are deleted");
    unless(readable && (!list.length || list.some((r) => r.extraClicks !== null)), "nesten_oeverst_i_google");
    // One line per search, with the page that has most to gain (the list is sorted by it).
    const best = new Map<string, (typeof list)[number]>();
    for (const r of list) if ((r.extraClicks ?? 0) >= FINDING_LIMITS.extraClicks && !best.has(r.query)) best.set(r.query, r);
    if (best.size) {
      add({
        rule: "nesten_oeverst_i_google", kpi: "google_klikk", severity: "middels", title: "Søk der vi er nesten øverst i Google",
        detail: `${fmtCount(best.size)} søk vises mye, men vi ligger på plass 4–20. Løftes de, kan de gi flere klikk. Anslaget er regnet av nettstedets egen klikkandel øverst og er et høyt anslag.`,
        suggestion: "Forbedre siden Google viser for hvert søk: tittel, ingress og innhold som svarer på søket.",
        evidence: [...best.values()].slice(0, 10).map((r) => `«${r.query}»: plass ${r.position.toFixed(1).replace(".", ",")}, ${fmtCount(r.impressions)} visninger`),
      });
    }
  } catch (err) {
    unless(false, "nesten_oeverst_i_google");
    errors.push(`søk nesten øverst i Google: ${err instanceof Error ? err.message : String(err)}`);
  }

  // ── AI assistants never point to us ──
  const cit = readCitationWeeks(db, v.vertical).filter((x) => Object.values(x.engines).some((e) => e.answers > 0)).slice(-FINDING_LIMITS.citationWeeks);
  unless(cit.length === FINDING_LIMITS.citationWeeks, "aldri_nevnt_av_ai");
  if (cit.length === FINDING_LIMITS.citationWeeks && cit.every((x) => Object.values(x.engines).every((e) => e.hits === 0))) {
    const answers = cit.reduce((a, x) => a + Object.values(x.engines).reduce((b, e) => b + e.answers, 0), 0);
    add({
      rule: "aldri_nevnt_av_ai", kpi: "ai_sitering", severity: "middels", title: "AI-assistentene viser aldri til nettstedet",
      detail: `${fmtCount(answers)} svar over ${cit.length} uker, og ingen av dem viste til ${v.domain}.`,
      suggestion: "Se hvilke nettsteder assistentene viser til i stedet, og hva de sidene svarer på som vi ikke gjør.",
      evidence: [`uke ${cit[0].week.slice(-2)}–${cit[cit.length - 1].week.slice(-2)}: ${fmtCount(answers)} svar, 0 treff`],
    });
  }

  // ── The catalogue ──
  const contact = row(v, "kontaktbare");
  unless(contact !== undefined && contact.value !== null, "uten_kontaktvei");
  if (contact && contact.value !== null && 1 - contact.value >= FINDING_LIMITS.noContactShare) {
    add({
      rule: "uten_kontaktvei", kpi: "kontaktbare", severity: "middels", title: "Noen profiler har ingen måte å ta kontakt på",
      detail: `${contact.context} (${fmtShare(1 - contact.value)}). De kan ikke gi en eneste henvisning.`,
      suggestion: "La berikelsen ta disse først, eller skjul dem til de har en kontaktvei.", evidence: [contact.context ?? ""],
    });
  }

  // ── People are sent on, but nobody orders ──
  const referrals = row(v, "henvisninger");
  for (const key of ["bestillinger", "besoksforesporsler"] as const) {
    const o = row(v, key);
    // An order settles it; otherwise it takes a whole period with enough people sent on.
    unless(!!o?.value || (wholePeriod && o?.value === 0 && (referrals?.value ?? 0) >= FINDING_LIMITS.ordersMinReferrals), `ingen_${key}`);
    if (!o || o.value !== 0 || !referrals?.value || referrals.value < FINDING_LIMITS.ordersMinReferrals) continue;
    add({
      rule: `ingen_${key}`, kpi: key, severity: "middels", title: `Ingen ${o.label.toLowerCase()} siste ${FINDINGS_DAYS} dager`,
      detail: `${fmtCount(referrals.value)} henvisninger videre, men ingen ${o.label.toLowerCase()}.` +
        (cat.eiereMedSalg === null ? "" : ` ${fmtCount(cat.eiereMedSalg)} av ${fmtCount(cat.eiere ?? 0)} eiere har slått på ${key === "bestillinger" ? "bestilling" : "booking"}.`),
      suggestion: key === "bestillinger" ? "Få de første eierne til å slå på bestilling. Uten dem kan ingen bestille." : "Få de første gårdene til å åpne for booking. Uten dem kan ingen booke.",
      evidence: [`henvisninger: ${fmtCount(referrals.value)}`, `eiere som tar imot: ${cat.eiereMedSalg === null ? "ukjent" : fmtCount(cat.eiereMedSalg)}`],
    });
  }
  return { findings: out, unjudged, errors };
}

function evidence(numbers: Record<string, number | string | null>): string[] {
  return Object.entries(numbers).filter(([, x]) => x !== null).map(([k, x]) => `${k.replace(/_/g, " ")}: ${typeof x === "number" ? new Intl.NumberFormat("nb-NO").format(x) : x}`);
}

const CATALOG_TTL_MS = 5 * 60_000;
const catalogCache = new Map<VerticalId, { at: number; numbers: CatalogNumbers }>();

/** Databases for the view; the sites' own are opened only when they are on. Pages read catalogue numbers up to 5 minutes old, the job (`fresh`) reads them anew. */
export function kpiDeps(main: Db, opts: { fresh?: boolean; nowMs?: number } = {}): KpiDeps {
  const nowMs = opts.nowMs ?? Date.now();
  return {
    main,
    experiences: verticalDb("experiences") as Db | null,
    catalog: (v) => {
      const hit = catalogCache.get(v);
      if (!opts.fresh && hit && nowMs - hit.at < CATALOG_TTL_MS && nowMs >= hit.at) return hit.numbers;
      const numbers = readCatalogNumbers(v, new Date(nowMs));
      catalogCache.set(v, { at: nowMs, numbers });
      return numbers;
    },
  };
}

/** The hourly job's last step (kpi-store.ts `after`): today's catalogue snapshot, then the findings, per site. Gives what went wrong. */
export function refreshSnapshotsAndFindings(main: Db, nowMs: number, deps: KpiDeps = kpiDeps(main, { fresh: true, nowMs })): KpiJobError[] {
  const errors: KpiJobError[] = [];
  const day = dayOf(nowMs);
  for (const v of KPI_VERTICALS) {
    try {
      const c = deps.catalog(v);
      const own: KpiDeps = { ...deps, catalog: () => c };
      writeSnapshots(main, day, v, {
        profiler: c.profiler,
        kontaktandel: c.kontaktbare === null || !c.profiler ? null : c.kontaktbare / c.profiler,
        eiere: c.eiere,
      });
      const run = computeFindings(main, computeKpiView(own, v, FINDINGS_DAYS, nowMs), nowMs, c);
      syncAutoFindings(main, v, run.findings, day, run.unjudged);
      errors.push(...run.errors.map((message) => ({ vertical: v, message })));
    } catch (err) {
      errors.push({ vertical: v, message: err instanceof Error ? err.message : String(err) });
    }
  }
  return errors;
}

export const CHANNEL_LABELS: Record<ClickChannel, string> = {
  nettside: "Nettside", telefon: "Telefon", epost: "E-post", booking: "Booking", nettbutikk: "Nettbutikk", annet: "Sosiale medier og annet",
};
