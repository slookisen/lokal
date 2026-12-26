// ─── KPI drill-down: what is behind one number ───────────────────────────
// A2A dev-request 2026-12-26-kpi-dashbord-per-nettsted.
//
// GET /admin/analytics/kpi/detail answers with sections the page draws the
// same way for every KPI: a list with bars, a table, or an hour chart. The
// visitor sections are sums of the same stored days as the KPI itself
// (kpi_daily.detail). Each day keeps only its longest lists' largest entries;
// when something is left out of a list, its note says how much.

import type Database from "better-sqlite3";
import type { VerticalId } from "./analytics-service";
import { defaultAiClickProfileResolver, type AiClickProfileResolver } from "./admin-ai-clicks";
import { computeRfbOverview, computeGardssalgOverview } from "./admin-order-stats";
import { CLICK_CHANNELS, CLICKS_COUNTED_SINCE, type ClickChannel, type KpiDayDetail, type KpiDaySummary } from "./kpi-daily-compute";
import { CHANNEL_LABELS, zeroTermSums } from "./kpi-findings";
import { kpiDefinition, SITE_NAMES, type KpiKey } from "./kpi-registry";
import { readKpiDetails } from "./kpi-store";
import {
  activityDays, AI_CLICKS_COUNTED_SINCE, ENGINE_NAMES, fmtCount, fmtDay, fmtShare, kpiWindow, newOwners, readCitationWeeks, readConsoleWeeks, type KpiDeps, type KpiPeriodDays,
} from "./kpi-view";
import { aiDeliveriesCountingSince } from "./profile-ai-deliveries-compute";
import { citedDomainsOf } from "./ai-citation/panel-runner";
import { insightRowsView, opportunitiesView } from "./search-insights";
import { addDays } from "./traffic-history-compute";

type Db = Database.Database;

export interface DetailBar { label: string; value: number; href?: string; note?: string }
export type DetailSection =
  | { type: "bars"; title: string; note?: string; bars: DetailBar[]; more?: number }
  | { type: "table"; title: string; note?: string; columns: Array<{ label: string; num?: boolean }>; rows: Array<Array<string | null>>; hrefs?: Array<string | null>; more?: number }
  | { type: "hours"; title: string; note?: string; series: Array<{ label: string; values: number[] }> }
  | { type: "text"; title: string; text: string };

export interface KpiDetail {
  kpi: KpiKey;
  vertical: VerticalId;
  from: string;
  to: string;
  sections: DetailSection[];
  /** Pages with more on the subject. */
  links: Array<{ label: string; href: string }>;
}

const LIST = 15;

export function computeKpiDetail(
  deps: KpiDeps, vertical: VerticalId, kpi: KpiKey, days: KpiPeriodDays, nowMs: number,
  resolve: AiClickProfileResolver = defaultAiClickProfileResolver(deps.main),
): KpiDetail {
  const def = kpiDefinition(kpi);
  if (!def || !def.verticals.includes(vertical)) throw new Error(`no KPI ${kpi} for ${vertical}`);
  const db = deps.main;
  const w = kpiWindow(days, nowMs);
  const { domain, company, companies: theCompanies } = SITE_NAMES[vertical];
  /** The period's first day this number was counted (the same as in the KPI itself). */
  const countedFrom = (since: string | null) => (since !== null && since > w.from ? since : w.from);
  const clicksFrom = countedFrom(CLICKS_COUNTED_SINCE[vertical]);
  const out: KpiDetail = { kpi, vertical, from: w.from, to: w.to, sections: [], links: [] };
  const push = (...s: DetailSection[]) => out.sections.push(...s);
  // The same days as in the KPI itself: without the ones with a sudden spike.
  const activity = () => activityDays(db, vertical, w.from, w.to);
  const summaries = () => { const { days: ds, spikes } = activity(); return ds.filter((d) => !spikes.out.has(d.day)).map((d) => d.summary); };
  const details = () => readKpiDetails(db, vertical, clicksFrom, w.to, activity().spikes.out);
  const bars = (title: string, all: DetailBar[], note?: string): DetailSection => ({
    type: "bars", title, bars: all.slice(0, LIST), ...(note ? { note } : {}), ...(all.length > LIST ? { more: all.length - LIST } : {}),
  });

  switch (kpi) {
    case "henvisninger": {
      const s = summaries();
      const total = (pick: (x: KpiDaySummary) => number) => s.reduce((a, x) => a + pick(x), 0);
      const { days: all, spikes } = activity();
      const every = (pick: (x: KpiDaySummary) => number) => all.reduce((a, d) => a + pick(d.summary), 0);
      const peaks = all.filter((d) => spikes.out.has(d.day));
      push(bars("Hvor de ble sendt", CLICK_CHANNELS.map((c) => ({ label: CHANNEL_LABELS[c], value: total((x) => x.clicks.byChannel[c]) })).filter((b) => b.value > 0).sort((a, b) => b.value - a.value)));
      const companies = mergeCompanies(details());
      const listed = companies.reduce((a, c) => a + c.total, 0);
      const missing = total((x) => x.clicks.confirmed) - listed;
      push(bars(`${theCompanies} som fikk flest`, companies.map((c) => {
        const r = resolve(vertical, c.id);
        return { label: r.name ?? c.id, value: c.total, ...(r.url ? { href: r.url } : {}), note: CLICK_CHANNELS.filter((k) => c.byChannel[k]).map((k) => `${CHANNEL_LABELS[k].toLowerCase()} ${fmtCount(c.byChannel[k]!)}`).join(", ") };
      }), `${missing > 0 ? "Minst " : ""}${fmtCount(companies.length)} fikk minst én henvisning i perioden.${missing > 0 ? ` ${fmtCount(missing)} henvisninger gikk til andre som ikke er i listen.` : ""}`));
      push({
        type: "bars", title: "Klikk som ikke er regnet med", note: "Alle klikk i loggen, delt etter hvorfor de ikke teller.",
        bars: [
          { label: "Roboter og skrapere", value: every((x) => x.clicks.robot) },
          { label: "Ingen hadde åpnet siden først", value: every((x) => x.clicks.noPageView), note: `${fmtCount(every((x) => x.clicks.aiWithoutPageView))} av dem kom rett fra et AI-svar` },
          { label: "Raskere enn et menneske klikker", value: every((x) => x.clicks.tooFast) },
          { label: "Samme person og bedrift igjen", value: every((x) => x.clicks.repeated) },
          ...(peaks.length ? [{ label: "Dager med robottopp", value: peaks.reduce((a, d) => a + d.summary.clicks.confirmed, 0), note: peaks.map((d) => fmtDay(d.day)).join(", ") }] : []),
        ],
      });
      out.links.push({ label: "Bestillinger og henvisninger", href: "/admin/ordre" });
      break;
    }
    case "aktive_besok": {
      const d = details();
      push(bars("Hvor de kom fra", merge(d.map((x) => x.sources.map((s) => ({ key: s.key, label: s.label, value: s.visits }))))));
      const entry = merge(d.map((x) => x.entryPages.map((p) => ({ key: p.path, label: p.path, value: p.visits, href: `https://${domain}${p.path}` }))));
      const others = summaries().reduce((a, x) => a + x.activeVisits, 0) - entry.reduce((a, b) => a + b.value, 0);
      push(bars("Første side", entry, `Siden besøket startet på.${others > 0 ? ` ${fmtCount(others)} besøk startet på andre sider som ikke er i listen.` : ""}`));
      push({
        type: "hours", title: "Når på døgnet", note: "Norsk tid, andel av besøkene per time. Folk sover om natten; et jevnt døgn betyr roboter.",
        series: [
          { label: "Aktive besøk", values: sumHours(d.map((x) => x.activeByHour)) },
          { label: "Alle i klassen «mennesker»", values: sumHours(d.map((x) => x.humanByHour)) },
        ],
      });
      break;
    }
    case "sok_uten_treff": {
      const terms = zeroTermSums(details());
      const s = summaries();
      const hidden = s.reduce((a, x) => a + x.searches.activeZero, 0) - terms.reduce((a, t) => a + t.count, 0);
      push(bars("Søk som ikke ga treff", terms.map((t) => ({ label: t.query, value: t.count })), hidden > 0
        ? `${fmtCount(hidden)} søk er ikke i listen: tekst med e-post, lange tall eller bare ett tegn, og de sjeldneste på dager med mange.` : undefined));
      const logged = activity().days.map((d) => d.summary.searches);
      const all = logged.reduce((a, x) => a + x.all, 0);
      const zero = logged.reduce((a, x) => a + x.allZero, 0);
      push({ type: "text", title: "Alle søk i loggen", text: `${fmtCount(zero)} av ${fmtCount(all)} søk ga ingen treff når alle nettlesere og alle dager regnes med. KPI-en bruker bare søk fra besøkende med et aktivt besøk, på dager uten robottopp.` });
      break;
    }
    case "google_klikk": case "google_visninger": case "google_plassering": case "google_klikkandel": {
      push(consoleTable("Uke for uke", readConsoleWeeks(db, domain, "gsc", 13)));
      const query = { domain, limit: LIST, minImpressions: 1 };
      type Pair = { query: string; page: string; clicks: number; impressions: number; position: number };
      const table = (title: string, note: string, rows: Pair[], first: "query" | "page"): DetailSection => ({
        type: "table", title, note, columns: [{ label: first === "query" ? "Søk" : "Side" }, { label: "Klikk", num: true }, { label: "Visninger", num: true }, { label: "Plass", num: true }],
        rows: rows.map((r) => [first === "query" ? r.query : r.page, fmtCount(r.clicks), fmtCount(r.impressions), place(r.position)]),
        hrefs: rows.map((r) => (r.page ? pageUrl(domain, r.page) : null)),
      });
      const note = "Siste 28 dager Google har tall for.";
      push(table("Søk som viser oss mest", note, insightRowsView(db, "query", query).rows as unknown as Pair[], "query"));
      push(table("Sidene som vises mest", note, insightRowsView(db, "page", query).rows as unknown as Pair[], "page"));
      push(table("Nesten øverst", "Søk der vi ligger på plass 4–20, sortert etter hvor mange klikk vi kan vinne.", opportunitiesView(db, { ...query, minImpressions: 50 }).rows as unknown as Pair[], "query"));
      break;
    }
    case "bing_klikk":
      push(consoleTable("Uke for uke", readConsoleWeeks(db, domain, "bing", 13)));
      break;
    case "ai_sitering": {
      const weeks = readCitationWeeks(db, vertical, 13).reverse();
      const engines = [...new Set(weeks.flatMap((x) => Object.keys(x.engines)))].sort();
      push({
        type: "table", title: "Uke for uke, per assistent", note: "Treff av svar. «Feil» betyr at assistenten ikke svarte.",
        columns: [{ label: "Uke" }, ...engines.map((e) => ({ label: ENGINE_NAMES[e] ?? e, num: true }))],
        rows: weeks.map((x) => [`${x.week.slice(-2)} (${fmtDay(x.start)})`, ...engines.map((e) => {
          const c = x.engines[e];
          return !c ? "–" : c.answers ? `${c.hits} av ${c.answers}` : c.errors ? "Feil" : "–";
        })]),
      });
      const latest = weeks[0];
      if (latest) {
        const rows = db.prepare("SELECT cited_domains AS d FROM ai_citation_results WHERE vertical = ? AND week = ? AND status = 'ok'").all(vertical, latest.week) as Array<{ d: string }>;
        const count = new Map<string, number>();
        for (const r of rows) {
          let list: string[] = [];
          try { list = JSON.parse(r.d) as string[]; } catch { /* unreadable row: not counted */ }
          for (const x of citedDomainsOf(list)) count.set(x, (count.get(x) ?? 0) + 1);
        }
        push(bars(`Nettstedene de viser til i uke ${latest.week.slice(-2)}`, [...count].map(([label, value]) => ({ label, value })).sort((a, b) => b.value - a.value || (a.label < b.label ? -1 : 1)), `Antall svar av ${fmtCount(rows.length)}.`));
      }
      break;
    }
    case "ai_klikk": case "ai_leveringer": {
      const t = kpi === "ai_klikk" ? "profile_ai_clicks" : "profile_ai_deliveries";
      const from = countedFrom(kpi === "ai_klikk" ? AI_CLICKS_COUNTED_SINCE : aiDeliveriesCountingSince());
      const sum = (col: string) => db.prepare(`SELECT ${col} AS k, SUM(count) AS n FROM ${t} WHERE vertical_id = ? AND day >= ? AND day <= ? GROUP BY 1 ORDER BY n DESC, k`)
        .all(vertical, from, w.to) as Array<{ k: string; n: number }>;
      push(bars("Hvilken assistent", sum("ai_vendor").map((r) => ({ label: VENDOR_NAMES[r.k] ?? r.k, value: r.n }))));
      if (kpi === "ai_leveringer") push(bars("Hvordan den hentet oss", sum("channel").map((r) => ({ label: DELIVERY_NAMES[r.k] ?? r.k, value: r.n }))));
      // Only the profiles shown are looked up by name.
      push(bars("Profilene med flest", sum("profile_id").map((r, i) => { const p = i < LIST ? resolve(vertical, r.k) : { name: null, url: null }; return { label: p.name ?? r.k, value: r.n, ...(p.url ? { href: p.url } : {}) }; })));
      break;
    }
    case "ai_oppslag": {
      const r = db.prepare(`
        SELECT COALESCE(SUM(json_extract(summary, '$.aiLookups.mcp')), 0) AS mcp, COALESCE(SUM(json_extract(summary, '$.aiLookups.a2a')), 0) AS a2a
          FROM traffic_history WHERE period = 'day' AND vertical = ? AND period_start >= ? AND period_start <= ?
      `).get(vertical, w.from, w.to) as { mcp: number; a2a: number };
      push(bars("Hvilken vei inn", [{ label: "MCP (verktøy i AI-apper)", value: r.mcp }, { label: "A2A (agent til agent)", value: r.a2a }]));
      push({ type: "text", title: "Hvem de er", text: "Verktøy og klienter vises under Trafikk, i panelet «MCP og A2A»." });
      break;
    }
    case "bestillinger": case "besoksforesporsler": {
      const range = { fra: w.from, til: w.to, til_eksklusiv: addDays(w.to, 1) };
      if (kpi === "bestillinger") {
        const o = computeRfbOverview(db, range, "dag", new Date(nowMs), { db });
        push(bars("Status", Object.entries(o.by_status).map(([k, v]) => ({ label: ORDER_STATUS[k] ?? k, value: v })).filter((b) => b.value > 0)));
        push(bars("Produsent", o.producers.map((p) => ({ label: p.name ?? p.agent_id, value: p.total }))));
      } else if (deps.experiences) {
        const o = computeGardssalgOverview(deps.experiences, range, "dag", { db });
        push(bars("Status", Object.entries(o.by_status).map(([k, v]) => ({ label: ORDER_STATUS[k] ?? k, value: v })).filter((b) => b.value > 0)));
        push(bars("Gård", o.providers.map((p) => ({ label: p.name ?? p.provider_id, value: p.total }))));
      }
      const cat = deps.catalog(vertical);
      if (cat.eiereMedSalg !== null) push({ type: "text", title: "Hvem kan ta imot", text: `${fmtCount(cat.eiereMedSalg)} av ${fmtCount(cat.eiere ?? 0)} eiere har slått på ${kpi === "bestillinger" ? "bestilling" : "booking"}.` });
      out.links.push({ label: "Bestillinger og henvisninger", href: "/admin/ordre" });
      break;
    }
    case "nye_eiere": {
      const list = newOwners(deps, vertical, w.from, w.to);
      push({
        type: "table", title: "Nye eiere i perioden", columns: [{ label: company }, { label: "Tok over" }],
        rows: list.slice(0, 50).map((o) => [o.name ?? o.id, fmtDay(o.day)]), hrefs: list.slice(0, 50).map((o) => resolve(vertical, o.id).url),
        ...(list.length > 50 ? { more: list.length - 50 } : {}),
      });
      break;
    }
    case "profiler": case "kontaktbare": {
      const c = deps.catalog(vertical);
      if (c.profiler) {
        const part = (label: string, n: number | null): DetailBar[] => (n === null || (label === "Booking" && n === 0) ? [] : [{ label, value: n, note: fmtShare(n / c.profiler!) }]);
        push(bars("Kontaktveier i profilene", [...part("Minst én kontaktvei", c.kontaktbare), ...part("Nettside", c.medNettside), ...part("Telefon", c.medTelefon), ...part("E-post", c.medEpost), ...part("Booking", c.medBooking)], `Av ${fmtCount(c.profiler)} publiserte.`));
      }
      break;
    }
  }
  out.sections = out.sections.filter((s) => !(s.type === "bars" && !s.bars.length) && !(s.type === "table" && !s.rows.length));
  return out;
}

const place = (p: number) => new Intl.NumberFormat("nb-NO", { minimumFractionDigits: 1, maximumFractionDigits: 1 }).format(p);

/** search_insights.page is a path; anything else is not made into a link. */
function pageUrl(domain: string, page: string): string | null {
  return page.startsWith("/") && !page.startsWith("//") ? `https://${domain}${page}` : null;
}

function consoleTable(title: string, weeks: ReturnType<typeof readConsoleWeeks>): DetailSection {
  return {
    type: "table", title, columns: [{ label: "Uke fra" }, { label: "Klikk", num: true }, { label: "Visninger", num: true }, { label: "Klikkandel", num: true }, { label: "Plass", num: true }],
    rows: [...weeks].reverse().map((x) => [fmtDay(x.week), fmtCount(x.clicks), fmtCount(x.impressions), x.impressions ? fmtShare(x.clicks / x.impressions) : "–", x.position === null || !x.impressions ? "–" : place(x.position)]),
  };
}

function merge(lists: Array<Array<{ key: string; label: string; value: number; href?: string }>>): DetailBar[] {
  const by = new Map<string, DetailBar>();
  for (const list of lists) {
    for (const { key, ...b } of list) {
      const e = by.get(key);
      if (e) e.value += b.value; else by.set(key, { ...b });
    }
  }
  return [...by.values()].sort((a, b) => b.value - a.value || (a.label < b.label ? -1 : 1));
}

function mergeCompanies(details: readonly KpiDayDetail[]): Array<{ id: string; total: number; byChannel: Partial<Record<ClickChannel, number>> }> {
  const by = new Map<string, { id: string; total: number; byChannel: Partial<Record<ClickChannel, number>> }>();
  for (const d of details) {
    for (const c of d.companies) {
      let e = by.get(c.id);
      if (!e) { e = { id: c.id, total: 0, byChannel: {} }; by.set(c.id, e); }
      e.total += c.total;
      for (const k of CLICK_CHANNELS) if (c.byChannel[k]) e.byChannel[k] = (e.byChannel[k] ?? 0) + c.byChannel[k]!;
    }
  }
  return [...by.values()].sort((a, b) => b.total - a.total || (a.id < b.id ? -1 : 1));
}

function sumHours(days: number[][]): number[] {
  return Array.from({ length: 24 }, (_, h) => days.reduce((a, d) => a + (d[h] ?? 0), 0));
}

const VENDOR_NAMES: Record<string, string> = { chatgpt: "ChatGPT", claude: "Claude", perplexity: "Perplexity", gemini: "Gemini", copilot: "Copilot", other: "Andre", unknown: "Ukjent" };
const DELIVERY_NAMES: Record<string, string> = { ai_page_list: "Leste en listeside", ai_page_profile: "Leste profilsiden", mcp: "Brukte verktøyet vårt (MCP)", a2a: "Spurte agenten vår (A2A)" };
const ORDER_STATUS: Record<string, string> = {
  pending: "Venter på svar", confirmed: "Bekreftet", declined: "Avslått", ready: "Klar til henting", completed: "Fullført", cancelled: "Avlyst",
  reserved: "Reservert", confirmed_attended: "Gjennomført", no_show: "Møtte ikke",
};
