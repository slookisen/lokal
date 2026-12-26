/**
 * agentplatform-site.ts — the company site for Agentplatform.no AS on
 * agentplatform.no (A2A dev-request 2026-10-08-agentplatform-no-paraplyside,
 * Daniel live 2026-10-08).
 *
 * agentplatform.no AS (org.nr 938 635 676, registered 2026-10-07) owns the
 * three services this app already runs: Rett fra Bonden (rettfrabonden.com),
 * Opplevagent (opplevagent.no) and Finn-tannlege (finn-tannlege.com). This
 * page is the umbrella over them: who the company is, and a direct way into
 * each service.
 *
 * Host-gated exactly like the finn-tannlege.com / opplevagent.no gates in
 * index.ts, with two differences that are deliberate:
 *   1. NOTHING passes through. No /api, /mcp, /a2a, /health or /.well-known
 *      from the rfb routers can answer on this host; every path is either one
 *      of the pages below or the branded 404.
 *   2. The gate is mounted BEFORE the analytics middleware and the RFB Link
 *      headers, so a visit here is never stamped vertical_id='rfb' (see
 *      analytics-service.ts getVerticalFromHost, whose default is rfb) and the
 *      page stays cookie- and tracking-free, as /personvern says. Clicks out to
 *      the services carry utm_source=agentplatform.no, which each service's own
 *      analytics already records (B4 UTM capture).
 *
 * No third-party requests: the font, every picture and the 3D map of the front
 * page (src/kart3d/paraply.js) are served from this host. The page is whole
 * without the map and without JavaScript. The way into each service is one
 * movement over two sites: services/paraply-overgang.ts. Styles:
 * agentplatform-stil.ts.
 */

import { Router, type Request, type Response, type NextFunction, type RequestHandler } from "express";
import * as fs from "fs";
import * as path from "path";
import { safeHonestCatalogCount, type CatalogVertical } from "../services/honest-count";
import { COMPANY_INFO } from "../config/company-info";
import { BRAND_ENTITIES } from "../config/brand-entities";
import { companyVatStatus, organizationJsonLd } from "../services/company-legal";
import { getTrafficStatsSnapshot } from "../services/traffic-stats";
import { TRAFFIC_YEAR_KEYS, trafficYearPeriodLabel, type TrafficYearCount, type TrafficYearKey } from "../services/traffic-year-compute";
import { getAgentToolCallsSnapshot } from "../services/agent-usage";
import { ARRIVAL_HASH, UMBRELLA_UTM_SOURCE, VEIL_IN_MS } from "../services/paraply-overgang";
import { createUmbrellaPoints, UMBRELLA_POINTS_TTL_MS, type ReadPlaces } from "../services/paraply-kart";
import { AGENTPLATFORM_MARK, SERVICE_MARKS } from "../services/paraply-merker";
import { kart3dEntryUrl, KART3D_URL_PREFIX, sendKart3dFile } from "../services/rfb-kart-filer";
import { jsonLdScriptTag, serializeJsonForScript } from "../services/safe-script-json";
import { agentplatformCss } from "./agentplatform-stil";
import { picture } from "./rfb-nye-forsider-grunn";

export const AGENTPLATFORM_HOSTS = new Set(["agentplatform.no", "www.agentplatform.no"]);
/**
 * Hosts that only ever redirect to the apex: www, and the Norwegian spelling
 * agentplattform.no (not registered yet, 2026-10-08 — once it is, DNS + a Fly
 * certificate are all it needs; see A2A runbooks/2026-10-08-agentplatform-no-dns-sertifikat-epost.md).
 */
export const AGENTPLATFORM_REDIRECT_HOSTS = new Set(["www.agentplatform.no", "agentplattform.no", "www.agentplattform.no"]);
export const AGENTPLATFORM_BASE_URL = "https://agentplatform.no";

// Company facts live in config/company-info.ts (shared with the product sites).
const COMPANY = COMPANY_INFO;
const ADDRESS_LINE = `${COMPANY.address.street}, ${COMPANY.address.postalCode} ${COMPANY.address.city}`;

/** Where the lights of the front page's map are (services/paraply-kart.ts). */
const UMBRELLA_POINTS_PATH = "/kart/punkter.json";

type Lang = "nb" | "en";
type Text = Record<Lang, string>;

interface Service {
  vertical: CatalogVertical;
  name: string;
  domain: string;
  category: Text;
  description: Text;
  countLabel: Text;
  /** Short form for the list at the top ("1 809 produsenter"). */
  shortLabel: Text;
  /** The service has an English site under /en (finn-tannlege.com does not). */
  hasEnglish: boolean;
  /** CSS class s-<key>: the colour of its lights on the map. */
  key: string;
  /** The front page's part about it: its id, and its pictures in src/kart3d/bilder (wide, tall). */
  anchor: string;
  pictures: [string, string];
  /** Inline SVG; `uid` keeps gradient ids unique when a mark appears more than once on a page. */
  mark: (uid: string) => string;
}

const UTM = `utm_source=${UMBRELLA_UTM_SOURCE}&utm_medium=referral&utm_campaign=paraply`;

export function serviceUrl(s: Pick<Service, "domain" | "hasEnglish">, lang: Lang): string {
  return `https://${s.domain}/${lang === "en" && s.hasEnglish ? "en" : ""}?${UTM}`;
}

export const SERVICES: Service[] = [
  {
    vertical: "rfb",
    name: "Rett fra Bonden",
    domain: "rettfrabonden.com",
    hasEnglish: true,
    key: "rfb",
    anchor: "rett-fra-bonden",
    pictures: ["norge-bred.webp", "paraply-rfb-hoy.webp"],
    category: { nb: "Lokal mat", en: "Local food" },
    description: {
      nb: "Finn gårder, gårdsbutikker og markeder som selger lokalprodusert mat direkte – med kontaktinfo, produkter og åpningstider.",
      en: "Find farms, farm shops and markets that sell local food direct – with contact details, products and opening hours.",
    },
    countLabel: { nb: "lokale matprodusenter", en: "local food producers" },
    shortLabel: { nb: "produsenter", en: "producers" },
    mark: SERVICE_MARKS.rfb,
  },
  {
    vertical: "experiences",
    name: "Opplevagent",
    domain: "opplevagent.no",
    hasEnglish: true,
    key: "oa",
    anchor: "opplevagent",
    pictures: ["paraply-nordlys-bred.webp", "paraply-nordlys-hoy.webp"],
    category: { nb: "Opplevelser", en: "Experiences" },
    description: {
      nb: "Norske opplevelser og aktiviteter – fra hvalsafari og guidede turer til gårdssalg og matopplevelser.",
      en: "Norwegian experiences and activities – from whale safaris and guided tours to farm sales and food experiences.",
    },
    countLabel: { nb: "opplevelser", en: "experiences" },
    shortLabel: { nb: "opplevelser", en: "experiences" },
    mark: SERVICE_MARKS.experiences,
  },
  {
    vertical: "dental",
    name: "Finn-tannlege",
    domain: "finn-tannlege.com",
    hasEnglish: false,
    key: "ft",
    anchor: "finn-tannlege",
    pictures: ["paraply-klar-bred.webp", "paraply-klar-hoy.webp"],
    category: { nb: "Tannhelse", en: "Dental care" },
    description: {
      nb: "Uavhengig oversikt over tannlegeklinikker i hele Norge. Søk etter Helfo-avtale, spesialitet og tannlegevakt.",
      en: "An independent directory of dental clinics across Norway. Search by Helfo agreement, speciality and emergency care.",
    },
    countLabel: { nb: "tannlegeklinikker", en: "dental clinics" },
    shortLabel: { nb: "klinikker", en: "clinics" },
    mark: SERVICE_MARKS.dental,
  },
];

export { AGENTPLATFORM_MARK };

export const FAVICON_SVG = AGENTPLATFORM_MARK.replace(
  '<svg viewBox="0 0 64 64" aria-hidden="true" focusable="false">',
  '<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64" viewBox="0 0 64 64">',
);

// ─── Small helpers ──────────────────────────────────────────────────────────
function esc(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

/** Escape, then keep hyphenated "AI-…" words on one line ("AI-agenter" must not break after "AI-"). */
export function escKeep(s: string): string {
  return esc(s).replace(/\b(AI-[\p{L}]+)/gu, '<span class="nw">$1</span>');
}

/** 1809 → "1 809" with a no-break space, independent of the runtime's ICU data. */
export function formatCount(n: number): string {
  return String(Math.trunc(n)).replace(/\B(?=(\d{3})+(?!\d))/g, "\u00a0");
}

/** "Over N": round DOWN so the claim stays true (7 912 → 7 900; under 1 000 → exact). */
export function floorForClaim(n: number): number {
  return n >= 1000 ? Math.floor(n / 100) * 100 : n;
}

// ─── Live catalog counts (honest-count.ts), cached ──────────────────────────
export const COUNT_TTL_MS = 10 * 60_000;
/** A missing count (e.g. a vertical DB not ready at cold start) is retried sooner. */
export const COUNT_RETRY_MS = 30_000;
export type ServiceCounts = Record<CatalogVertical, number | null>;

export interface TrafficReading {
  /**
   * The service's 12-month block: the five numbers of its strip with their
   * start dates (traffic-year-compute.ts, dev-request
   * 2026-10-22-statistikk-samme-tall-12-mnd, S2). null while not computed.
   * The tiles used to show 60-day humanVisits / aiCrawlerViews.
   */
  year: Record<TrafficYearKey, TrafficYearCount> | null;
  /** When the figures were computed (epoch ms). */
  computedAt?: number;
}

export interface AgentCallReading {
  toolCalls: number;
  windowDays: number;
  /** When the figure was computed (epoch ms). */
  computedAt?: number;
}

export interface AgentplatformDeps {
  readCount: (v: CatalogVertical) => number | null;
  /** Cached off-thread traffic stats for one service; null until they are ready. */
  readTraffic: (v: CatalogVertical) => TrafficReading | null;
  /** Cached off-thread tool-call count; null until it is ready. */
  readAgentCalls: () => AgentCallReading | null;
  /** Where a service's listings are, for the lights on the map; undefined reads the services' own (paraply-kart.ts). */
  readPlaces?: ReadPlaces;
  now: () => number;
}

function defaultReadTraffic(v: CatalogVertical): TrafficReading | null {
  try {
    const snap = getTrafficStatsSnapshot(v);
    if (!snap.ready) return null;
    const y = snap.stats.year;
    return {
      year: y ? { humanVisits: y.humanVisits, humanViews: y.humanViews, aiSearch: y.aiSearch, aiCrawlerViews: y.aiCrawlerViews, aiDeliveries: y.aiDeliveries } : null,
      computedAt: snap.computedAt,
    };
  } catch {
    return null;
  }
}

function defaultReadAgentCalls(): AgentCallReading | null {
  try {
    const snap = getAgentToolCallsSnapshot();
    return snap.ready ? { toolCalls: snap.stats.toolCalls, windowDays: snap.stats.windowDays, computedAt: snap.computedAt } : null;
  } catch {
    return null;
  }
}

// ─── Platform metrics for /partnere (Daniel live 2026-10-09) ─────────────────
// Every number is shown only when it is real: all three services must report
// (a sum over two of three would understate silently and is hidden instead),
// and 0 is treated as "no data", never printed.
export interface PlatformMetrics {
  catalogTotal: number | null;
  /**
   * The strips' five numbers over the last 12 months, summed over the three
   * services; null per number unless all three report it and the sum is > 0.
   * since: the latest of the three start dates (the first day every service
   * has data for), null when all three cover the whole 12 months.
   */
  year: Record<TrafficYearKey, TrafficYearCount | null>;
  agentToolCalls: number | null;
  agentWindowDays: number | null;
  /**
   * The oldest computation time (epoch ms) among the figures shown, so
   * «Oppdatert …» never claims more freshness than the stalest tile has.
   * Null when nothing is shown or a shown figure has no timestamp.
   */
  updatedAt?: number | null;
}

export function collectPlatformMetrics(
  deps: Pick<AgentplatformDeps, "readTraffic" | "readAgentCalls">,
  counts: ServiceCounts,
  countsComputedAt?: number | null,
): PlatformMetrics {
  const verticals: CatalogVertical[] = ["rfb", "experiences", "dental"];
  const catalog = verticals.map((v) => counts[v]);
  const catalogTotal = catalog.every((n) => n != null) ? catalog.reduce((a: number, n) => a + (n as number), 0) : null;
  const traffic = verticals.map((v) => deps.readTraffic(v));
  const allTraffic = traffic.every((t) => t != null && t.year != null) ? (traffic as TrafficReading[]) : null;
  const agent = deps.readAgentCalls();
  const positive = (n: number | null) => (n != null && Number.isFinite(n) && n > 0 ? n : null);
  const year = {} as Record<TrafficYearKey, TrafficYearCount | null>;
  for (const key of TRAFFIC_YEAR_KEYS) {
    const parts = allTraffic ? allTraffic.map((t) => t.year![key]) : null;
    const ok = parts && parts.every((c) => c && typeof c.value === "number" && Number.isFinite(c.value));
    const value = ok ? positive(parts!.reduce((a, c) => a + c.value, 0)) : null;
    const sinces = ok ? parts!.map((c) => c.since).filter((s): s is string => typeof s === "string") : [];
    year[key] = value == null ? null : { value, since: sinces.length ? sinces.reduce((a, b) => (b > a ? b : a)) : null };
  }
  const metrics: PlatformMetrics = {
    catalogTotal: positive(catalogTotal),
    year,
    agentToolCalls: agent ? positive(agent.toolCalls) : null,
    agentWindowDays: agent ? agent.windowDays : null,
  };
  const stamps: Array<number | null | undefined> = [];
  if (metrics.catalogTotal != null) stamps.push(countsComputedAt);
  if (TRAFFIC_YEAR_KEYS.some((k) => metrics.year[k] != null)) stamps.push(...(allTraffic ?? []).map((t) => t.computedAt));
  if (metrics.agentToolCalls != null) stamps.push(agent?.computedAt);
  const known = stamps.every((t) => typeof t === "number" && Number.isFinite(t));
  metrics.updatedAt = stamps.length && known ? Math.min(...(stamps as number[])) : null;
  return metrics;
}

const MONTHS: Record<Lang, string[]> = {
  nb: ["januar", "februar", "mars", "april", "mai", "juni", "juli", "august", "september", "oktober", "november", "desember"],
  en: ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"],
};

const OSLO_PARTS = new Intl.DateTimeFormat("en-GB", {
  timeZone: "Europe/Oslo",
  day: "numeric",
  month: "numeric",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});

/** «11. oktober kl. 14.50» / «11 October, 14:50» in Norwegian time (Europe/Oslo). */
export function formatOsloStamp(ms: number, lang: Lang): string {
  const parts = OSLO_PARTS.formatToParts(new Date(ms));
  const part = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
  const day = Number(part("day"));
  const month = MONTHS[lang][Number(part("month")) - 1];
  return lang === "en"
    ? `${day} ${month}, ${part("hour")}:${part("minute")}`
    : `${day}. ${month} kl. ${part("hour")}.${part("minute")}`;
}

/** "At least" display: 123 456 → 123 000, 5 527 → 5 500, 812 → 812 (always rounded down). */
export function floorForTile(n: number): number {
  if (n >= 10_000) return Math.floor(n / 1000) * 1000;
  if (n >= 1000) return Math.floor(n / 100) * 100;
  return n;
}

function makeCountCache(deps: AgentplatformDeps) {
  let cache: { at: number; ttl: number; counts: ServiceCounts } | null = null;
  const counts = (): ServiceCounts => {
    const now = deps.now();
    if (!cache || now - cache.at >= cache.ttl) {
      const read = (v: CatalogVertical) => {
        const n = deps.readCount(v);
        return typeof n === "number" && Number.isFinite(n) && n > 0 ? n : null;
      };
      const fresh = { rfb: read("rfb"), experiences: read("experiences"), dental: read("dental") };
      const anyMissing = Object.values(fresh).some((n) => n == null);
      cache = { at: now, ttl: anyMissing ? COUNT_RETRY_MS : COUNT_TTL_MS, counts: fresh };
    }
    return cache.counts;
  };
  /** When the cached counts were read (epoch ms); call after counts(). */
  const computedAt = (): number | null => (cache ? cache.at : null);
  return { counts, computedAt };
}

// ─── Copy ───────────────────────────────────────────────────────────────────
const T = {
  nb: {
    htmlLang: "nb",
    ogLocale: "nb_NO",
    title: "Agentplatform.no AS – Rett fra Bonden, Opplevagent og Finn-tannlege",
    description:
      "Agentplatform.no AS står bak Rett fra Bonden, Opplevagent og Finn-tannlege – uavhengige norske tjenester for lokal mat, opplevelser og tannleger, laget for både mennesker og AI-agenter.",
    skip: "Hopp til innhold",
    navAbout: "Om oss",
    navContact: "Kontakt",
    navPartners: "Partnere",
    partnersHref: "/partnere",
    teaserTitle: "For plattformer og bransjeaktører",
    teaserBody:
      "Representerer dere produsenter, gårder, opplevelsestilbydere eller klinikker? Vi kan gjøre tilbudene synlige for AI-assistenter – i våre tjenester, eller koblet til deres egen tjeneste etter avtale.",
    teaserCta: "Les om partnerskap",
    founderLabel: "Daglig leder",
    founderLinkedIn: "LinkedIn-profil",
    pTitle: "Partnerskap – Agentplatform.no AS",
    pDescription:
      "Samarbeid med Agentplatform.no AS: gjør produsenter, opplevelser og andre lokale tilbud synlige for AI-assistenter. Tall, samarbeidsform og kontakt.",
    pKicker: "For partnere",
    pH1: "Gjør tilbyderne synlige når noen spør en AI-assistent",
    pLead:
      "Vi samarbeider med plattformer, organisasjoner og bransjeaktører som representerer lokale tilbydere. Sammen sørger vi for at tilbudene blir funnet – både av mennesker som søker selv, og av ChatGPT, Claude og andre assistenter som søker for dem.",
    pCta: "Ta kontakt",
    pCtaSecondary: "Se tallene",
    pMailSubject: "Samarbeid",
    pOfferTitle: "Tre måter å samarbeide på",
    pOffers: [
      {
        title: "Synlighet i tjenestene våre",
        body: "Tilbyderne dere representerer presenteres samlet i Rett fra Bonden, Opplevagent eller Finn-tannlege, med kontrollerte opplysninger og lenke tilbake til dere.",
      },
      {
        title: "Agent-tilgang til katalogen deres",
        body: "Vi kan gjøre katalogen deres søkbar for AI-agenter gjennom MCP og A2A, koblet til deres egen tjeneste etter avtale.",
      },
      {
        title: "Data og grensesnitt",
        body: "Strukturerte data om tilbudene gjennom grensesnittene våre, til bruk i egne tjenester etter avtale.",
      },
    ],
    mUpdated: (stamp: string) => `Oppdatert ${stamp}`,
    pMetricsTitle: "Bruk vi kan dokumentere",
    pMetricsLead:
      "Tallene hentes automatisk fra plattformens egen statistikk og gjelder Rett fra Bonden, Opplevagent og Finn-tannlege samlet. Det er de samme tallene som nederst på forsidene, for de siste 12 månedene eller fra datoen under tallet når tellingen er yngre. Alle tall unntatt katalogen er rundet ned.",
    mCatalogLabel: "oppføringer i katalogene",
    mCatalogDef: "Aktive, publiserte oppføringer akkurat nå.",
    mYear: {
      humanVisits: { label: "Besøk fra mennesker", def: "Et besøk er en rekke sidevisninger fra én besøkende uten mer enn 30 minutters pause. Roboter, crawlere, søkemotorer og AI er ikke med." },
      humanViews: { label: "Sidevisninger fra mennesker", def: "Sider som ble vist for mennesker. Roboter, crawlere, søkemotorer og AI er ikke med." },
      aiSearch: { label: "AI-søk", def: "Sider AI-assistenter som ChatGPT og Claude hentet for noen, pluss AI-agenters oppslag via MCP og A2A." },
      aiCrawlerViews: { label: "AI-crawlere", def: "Sidevisninger fra kjente KI-crawlere, som GPTBot og ClaudeBot." },
      aiDeliveries: { label: "Med i AI-søk", def: "Ganger en produsent, klinikk eller tilbyder var blant treffene en AI-assistent hentet, summert over alle profiler." },
    } as Record<TrafficYearKey, { label: string; def: string }>,
    mAgentLabel: (d: number) => `verktøykall fra AI-agenter siste ${d} dager`,
    mAgentDef: "Kall til verktøyene våre via MCP: søk, oppslag, handlekurv og bestilling. Oppkobling, verktøylister, egne agenter og kjente register- og overvåkingsprober er holdt utenfor.",
    pStepsTitle: "Fra samtale til avtale",
    pSteps: [
      { title: "Samtale", body: "Vi går gjennom hvem dere representerer og hva dere vil oppnå." },
      { title: "Pilot", body: "Et avgrenset utvalg tilbydere, der vi måler effekten før dere bestemmer dere." },
      { title: "Avtale", body: "En fast avtale tilpasset omfanget." },
    ],
    pInvKicker: "For investorer",
    pInvTitle: "Tidlig fase, åpen for de riktige partnerne",
    pInvBody:
      "Agentplatform.no AS eies i dag av gründeren og er i en tidlig fase. Vi er åpne for dialog med strategiske investorer som kan bidra med kunder, bransjetilgang eller distribusjon, og som deler målet om å gjøre lokale tilbydere synlige for AI-assistenter.",
    pInvCta: "Ta kontakt for en samtale",
    pInvMailSubject: "Investering",
    pDisclaimer: "Informasjonen på denne siden er ikke et tilbud om kjøp eller tegning av aksjer i Agentplatform.no AS.",
    pContactTitle: "La oss snakke sammen",
    pContactBody: "Fortell kort hvem dere er og hva dere ønsker å få til, så tar vi kontakt for en samtale.",
    langSwitch: "English",
    langSwitchShort: "EN",
    langSwitchHref: "/en",
    langSwitchHreflang: "en",
    h1: ["Hvert lys er ", "lokal mat", ", ", "en opplevelse", " eller ", "en tannlege", "."],
    lead: "Vi har laget tre gratis tjenester som hjelper deg å finne fram, enten du søker selv eller spør en AI-assistent.",
    servicesLabel: "Tjenestene våre",
    stop: "Stans bevegelsen",
    start: "Start bevegelsen",
    mapCredit:
      "Kartet på forsiden er laget på datamaskin av åpne høydedata, med et lys der oppføringene våre ligger. Høydedata: U.S. Geological Survey og NOAA, via Terrain Tiles. Kyst og grenser: Natural Earth.",
    heroFactsOver: (n: string) => `Over ${n} oppføringer`,
    sumRest: "i tre tjenester.",
    visit: (name: string) => `Gå til ${name}`,
    platformTitle: "Laget for måten mennesker leter på i dag",
    platformLead:
      "Stadig flere spør en AI-assistent i stedet for å søke selv. Tjenestene våre virker for begge deler.",
    pillars: [
      {
        title: "Kontrollerte opplysninger",
        body: "Vi sjekker tilbyderne mot Brønnøysundregistrene og tilbydernes egne nettsider, og holder oppføringene oppdatert.",
      },
      {
        title: "Åpent for AI-agenter",
        body: "Hver tjeneste har åpne grensesnitt (MCP og A2A), slik at AI-assistenter kan slå opp i oppdaterte data i stedet for å gjette.",
      },
      {
        title: "Uavhengig og gratis",
        body: "Tjenestene er gratis å bruke, og selskapet er ikke eid av noen av aktørene vi viser fram.",
      },
    ],
    devTitle: "Koble til direkte",
    devLead: "Alle endepunktene er åpne. Detaljer, verktøy og eksempler står i hver tjenestes llms.txt.",
    devColService: "Tjeneste",
    devColMcp: "MCP-endepunkt",
    devColCard: "Agent card",
    devColDocs: "Dokumentasjon",
    aboutTitle: "Et norsk teknologiselskap",
    aboutBody: [
      "Agentplatform.no AS ble stiftet i 2026 for å samle tjenestene under ett selskap. Vi utvikler programvare som gjør lokale tilbud lettere å finne, både for mennesker som søker selv, og for AI-assistentene de bruker.",
      "Tjenestene deler én teknisk plattform. Våre egne AI-agenter hjelper til med å hente inn, kontrollere og oppdatere opplysningene, og et menneske godkjenner der det er viktig.",
    ],
    factsTitle: "Selskapsinformasjon",
    factName: "Foretaksnavn",
    factOrg: "Organisasjonsnummer",
    factFounded: "Stiftet",
    factFoundedValue: "3. oktober 2026",
    factAddress: "Forretningsadresse",
    factEmail: "E-post",
    factRegister: "Registrert i",
    factRegisterValue: "Foretaksregisteret",
    factForm: "Organisasjonsform",
    factHeadOffice: "Hovedkontor",
    factVat: "MVA",
    factsMore: "All kontaktinformasjon",
    contactHref: "/kontakt",
    footerRegistered: "Registrert i Foretaksregisteret",
    contactPageTitle: "Kontakt og selskapsinformasjon",
    contactPageLead: "Ta kontakt med oss om tjenestene, samarbeid eller presse.",
    contactPageServicesTitle: "Gjelder det en oppføring på en av tjenestene?",
    contactPageServicesBody: "Tjenestene har egne kontaktsider der du raskest får hjelp med en oppføring:",
    factOrgLinkTitle: "Se selskapet i Brønnøysundregistrene",
    contactTitle: "Ta kontakt",
    contactBody:
      "Spørsmål om en av tjenestene, samarbeid eller presse? Send oss en e-post, så svarer vi så raskt vi kan.",
    contactNote: "Er du tilbyder og vil oppdatere en oppføring? Det gjør du enklest på tjenesten der du står oppført.",
    footerTagline: "Norske tjenester for mennesker og AI-agenter.",
    footerServices: "Tjenester",
    footerCompany: "Selskapet",
    footerPrivacy: "Personvern",
    privacyHref: "/personvern",
    homeHref: "/",
    notFoundTitle: "Siden finnes ikke",
    notFoundBody: "Adressen kan være feil, eller siden er flyttet. Herfra kommer du videre til tjenestene våre.",
    notFoundCta: "Til forsiden",
  },
  en: {
    htmlLang: "en",
    ogLocale: "en_GB",
    title: "Agentplatform.no AS – Rett fra Bonden, Opplevagent and Finn-tannlege",
    description:
      "Agentplatform.no AS is the company behind Rett fra Bonden, Opplevagent and Finn-tannlege – independent Norwegian services for local food, experiences and dental care, built for people and AI agents alike.",
    skip: "Skip to content",
    navAbout: "About",
    navContact: "Contact",
    navPartners: "Partners",
    partnersHref: "/en/partners",
    teaserTitle: "For platforms and industry players",
    teaserBody:
      "Do you represent producers, farms, experience providers or clinics? We can make their offerings visible to AI assistants – in our services, or connected to your own service by agreement.",
    teaserCta: "Read about partnerships",
    founderLabel: "CEO",
    founderLinkedIn: "LinkedIn profile",
    pTitle: "Partnerships – Agentplatform.no AS",
    pDescription:
      "Partner with Agentplatform.no AS: make producers, experiences and other local offerings visible to AI assistants. Figures, ways of working and contact.",
    pKicker: "For partners",
    pH1: "Make providers visible where people ask AI assistants",
    pLead:
      "We work with platforms, organisations and industry players that represent local providers. Together we make sure their offerings are found – by people searching themselves, and by ChatGPT, Claude and other assistants searching for them.",
    pCta: "Get in touch",
    pCtaSecondary: "See the figures",
    pMailSubject: "Partnership",
    pOfferTitle: "Three ways to work together",
    pOffers: [
      {
        title: "Visibility in our services",
        body: "The providers you represent are presented together in Rett fra Bonden, Opplevagent or Finn-tannlege, with checked details and a link back to you.",
      },
      {
        title: "Agent access to your catalogue",
        body: "We can make your catalogue searchable for AI agents through MCP and A2A, connected to your own service by agreement.",
      },
      {
        title: "Data and interfaces",
        body: "Structured data about the offerings through our interfaces, for use in your own services by agreement.",
      },
    ],
    mUpdated: (stamp: string) => `Updated ${stamp} (Norwegian time)`,
    pMetricsTitle: "Usage we can document",
    pMetricsLead:
      "The figures come automatically from the platform's own statistics and cover Rett fra Bonden, Opplevagent and Finn-tannlege together. They are the same figures as at the bottom of the front pages, for the last 12 months or from the date under the figure when the count is younger. All figures except the catalogue are rounded down.",
    mCatalogLabel: "listings in the directories",
    mCatalogDef: "Active, published listings right now.",
    mYear: {
      humanVisits: { label: "Visits by people", def: "A visit is a series of page views by one visitor with no break longer than 30 minutes. Bots, crawlers, search engines and AI are not included." },
      humanViews: { label: "Page views by people", def: "Pages shown to people. Bots, crawlers, search engines and AI are not included." },
      aiSearch: { label: "AI search", def: "Pages AI assistants such as ChatGPT and Claude fetched for someone, plus AI agents' lookups over MCP and A2A." },
      aiCrawlerViews: { label: "AI crawlers", def: "Page views by known AI crawlers, such as GPTBot and ClaudeBot." },
      aiDeliveries: { label: "In AI searches", def: "Times a producer, clinic or provider was among the results an AI assistant fetched, summed over all profiles." },
    } as Record<TrafficYearKey, { label: string; def: string }>,
    mAgentLabel: (d: number) => `tool calls from AI agents in the last ${d} days`,
    mAgentDef: "Calls to our tools over MCP: search, lookup, cart and ordering. Connection set-up, tool listings, our own agents and known registry and monitoring probes are excluded.",
    pStepsTitle: "From conversation to agreement",
    pSteps: [
      { title: "Conversation", body: "We go through who you represent and what you want to achieve." },
      { title: "Pilot", body: "A limited set of providers, where we measure the effect before you decide." },
      { title: "Agreement", body: "A fixed agreement sized to the scope." },
    ],
    pInvKicker: "For investors",
    pInvTitle: "Early stage, open to the right partners",
    pInvBody:
      "Agentplatform.no AS is currently owned by its founder and is at an early stage. We are open to conversations with strategic investors who can contribute customers, industry access or distribution, and who share the goal of making local providers visible to AI assistants.",
    pInvCta: "Get in touch for a conversation",
    pInvMailSubject: "Investment",
    pDisclaimer: "The information on this page is not an offer to buy or subscribe for shares in Agentplatform.no AS.",
    pContactTitle: "Let's talk",
    pContactBody: "Tell us briefly who you are and what you want to achieve, and we will get back to you for a conversation.",
    langSwitch: "Norsk",
    langSwitchShort: "NO",
    langSwitchHref: "/",
    langSwitchHreflang: "nb",
    h1: ["Every light is ", "local food", ", ", "an experience", " or ", "a dentist", "."],
    lead: "We have built three free services that help you find what you are looking for, whether you search yourself or ask an AI assistant.",
    servicesLabel: "Our services",
    stop: "Stop the motion",
    start: "Start the motion",
    mapCredit:
      "The map on the front page is computer-made from open elevation data, with a light where our listings are. Elevation data: U.S. Geological Survey and NOAA, via Terrain Tiles. Coast and borders: Natural Earth.",
    heroFactsOver: (n: string) => `Over ${n} listings`,
    sumRest: "in three services.",
    visit: (name: string) => `Go to ${name}`,
    platformTitle: "Built for how people search today",
    platformLead:
      "More and more people ask an AI assistant instead of searching themselves. Our services work for both.",
    pillars: [
      {
        title: "Checked details",
        body: "We check providers against the Norwegian business register and their own websites, and keep listings up to date.",
      },
      {
        title: "Open to AI agents",
        body: "Every service has open interfaces (MCP and A2A), so AI assistants can look up current data instead of guessing.",
      },
      {
        title: "Independent and free",
        body: "The services are free to use, and the company is not owned by any of the businesses we list.",
      },
    ],
    devTitle: "Connect directly",
    devLead: "All endpoints are open. Tools, details and examples are in each service's llms.txt.",
    devColService: "Service",
    devColMcp: "MCP endpoint",
    devColCard: "Agent card",
    devColDocs: "Documentation",
    aboutTitle: "A Norwegian technology company",
    aboutBody: [
      "Agentplatform.no AS was founded in 2026 to bring the services together under one company. We build software that makes local offerings easier to find – for people searching themselves, and for the AI assistants they use.",
      "The services share one technical platform. Day-to-day operations are supported by our own AI agents that collect, check and update data, with human approval where it matters.",
    ],
    factsTitle: "Company information",
    factName: "Company name",
    factOrg: "Organisation number",
    factFounded: "Founded",
    factFoundedValue: "3 October 2026",
    factAddress: "Registered address",
    factEmail: "Email",
    factRegister: "Registered in",
    factRegisterValue: "the Register of Business Enterprises",
    factForm: "Organisation form",
    factHeadOffice: "Head office",
    factVat: "VAT",
    factsMore: "Full contact details",
    contactHref: "/en/contact",
    footerRegistered: "Registered in the Norwegian Register of Business Enterprises",
    contactPageTitle: "Contact and company details",
    contactPageLead: "Get in touch about the services, partnerships or press.",
    contactPageServicesTitle: "Is it about a listing on one of the services?",
    contactPageServicesBody: "Each service has its own contact page, where you get help with a listing fastest:",
    factOrgLinkTitle: "View the company in the Brønnøysund Register Centre",
    contactTitle: "Get in touch",
    contactBody: "Questions about one of the services, partnerships or press? Send us an email and we will reply as soon as we can.",
    contactNote: "Are you a provider who wants to update a listing? That is easiest on the service where you are listed.",
    footerTagline: "Norwegian services for people and AI agents.",
    footerServices: "Services",
    footerCompany: "Company",
    footerPrivacy: "Privacy",
    privacyHref: "/en/privacy",
    homeHref: "/en",
    notFoundTitle: "Page not found",
    notFoundBody: "The address may be wrong, or the page has moved. You can reach our services from here.",
    notFoundCta: "Go to the front page",
  },
} as const;

// ─── Icons ──────────────────────────────────────────────────────────────────
const ARROW = `<svg viewBox="0 0 20 20" fill="none" aria-hidden="true" focusable="false"><path d="M4 10h11m0 0-4.5-4.5M15 10l-4.5 4.5" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
const PLAY = `<svg class="start" viewBox="0 0 20 20" width="16" height="16" fill="currentColor" aria-hidden="true" focusable="false"><path d="M6 3.6v12.8L16.4 10z"/></svg>`;
const PAUSE = `<svg class="stopp" viewBox="0 0 20 20" width="16" height="16" fill="currentColor" aria-hidden="true" focusable="false"><path d="M5 4h3.4v12H5zM11.6 4H15v12h-3.4z"/></svg>`;
const MAIL = `<svg viewBox="0 0 20 20" fill="none" aria-hidden="true" focusable="false"><rect x="2.5" y="4.5" width="15" height="11" rx="2.5" stroke="currentColor" stroke-width="1.6"/><path d="m3.5 6 6.5 5 6.5-5" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>`;

// ─── Page shell ─────────────────────────────────────────────────────────────
interface ShellOpts {
  lang: Lang;
  title: string;
  description: string;
  canonicalPath: string;
  alternates: Record<Lang, string>;
  body: string;
  jsonLd?: object;
  /** The page starts on paper, not on a picture. */
  solidHeader?: boolean;
  noindex?: boolean;
  /** The front page: its map, and the script that draws it. */
  map?: boolean;
}

const WORDMARK = `${AGENTPLATFORM_MARK}<span>agentplatform<span>.no</span></span>`;

function header(lang: Lang, solid: boolean): string {
  const t = T[lang];
  return `<header class="hdr${solid ? " is-solid" : ""}"><div class="wrap hdr-in">
<a class="brand" href="${t.homeHref}" aria-label="Agentplatform.no – ${lang === "en" ? "front page" : "forsiden"}">${WORDMARK}</a>
<nav class="nav" aria-label="${lang === "en" ? "Main" : "Hovedmeny"}">
<a class="opt opt-2" href="${t.homeHref}#om">${t.navAbout}</a>
<a class="opt" href="${t.partnersHref}">${t.navPartners}</a>
<a class="opt opt-2" href="${t.contactHref}">${t.navContact}</a>
<a class="lang" href="${t.langSwitchHref}" hreflang="${t.langSwitchHreflang}" lang="${t.langSwitchHreflang}">${t.langSwitch}</a>
</nav></div></header>`;
}

function footer(lang: Lang, credit: boolean): string {
  const t = T[lang];
  const year = Math.max(2026, new Date().getFullYear());
  return `<footer class="ftr"><div class="wrap">
<div class="ftr-grid">
<div class="ftr-brand"><a class="brand" href="${t.homeHref}">${WORDMARK}</a><p>${t.footerTagline}</p></div>
<div><h2 class="ftr-h">${t.footerServices}</h2><ul>${SERVICES.map((s) => `<li><a ${toService(s, lang)}>${esc(s.name)}</a></li>`).join("")}</ul></div>
<div><h2 class="ftr-h">${t.footerCompany}</h2><ul><li><a href="${t.homeHref}#om">${t.navAbout}</a></li><li><a href="${t.partnersHref}">${t.navPartners}</a></li><li><a href="${t.contactHref}">${t.navContact}</a></li><li><a href="${t.privacyHref}">${t.footerPrivacy}</a></li></ul></div>
</div>
<div class="ftr-base"><span>© ${year} <a href="${t.contactHref}">${COMPANY.legalName} · ${lang === "en" ? "Org. no." : "Org.nr."} ${COMPANY.orgNrDisplay}</a></span><span>${t.footerRegistered}</span>${credit ? `<span>${esc(t.mapCredit)}</span>` : ""}</div>
</div></footer>`;
}

/** A link to a service's front page: on the front page src/kart3d/paraply.js flies there, elsewhere it is a plain link. */
function toService(s: Service, lang: Lang): string {
  return `href="${esc(serviceUrl(s, lang))}" data-til="${s.vertical}"`;
}

function shell(o: ShellOpts): string {
  const t = T[o.lang];
  const canonical = AGENTPLATFORM_BASE_URL + o.canonicalPath;
  const ld = o.jsonLd ? jsonLdScriptTag(o.jsonLd) : "";
  const font = kart3dEntryUrl("familjen.woff2");
  return `<!doctype html>
<html lang="${t.htmlLang}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(o.title)}</title>
<meta name="description" content="${esc(o.description)}">
${o.noindex ? `<meta name="robots" content="noindex">` : `<link rel="canonical" href="${canonical}">`}
<link rel="alternate" hreflang="nb" href="${AGENTPLATFORM_BASE_URL}${o.alternates.nb}">
<link rel="alternate" hreflang="en" href="${AGENTPLATFORM_BASE_URL}${o.alternates.en}">
<link rel="alternate" hreflang="x-default" href="${AGENTPLATFORM_BASE_URL}${o.alternates.nb}">
<meta name="theme-color" content="#040b14">
<link rel="icon" href="/favicon.svg" type="image/svg+xml">
<link rel="icon" href="/favicon-192.png" type="image/png" sizes="192x192">
<link rel="apple-touch-icon" href="/apple-touch-icon.png">
${font ? `<link rel="preload" href="${font}" as="font" type="font/woff2" crossorigin>` : ""}
<meta property="og:type" content="website">
<meta property="og:site_name" content="Agentplatform.no">
<meta property="og:locale" content="${t.ogLocale}">
<meta property="og:title" content="${esc(o.title)}">
<meta property="og:description" content="${esc(o.description)}">
<meta property="og:url" content="${canonical}">
<meta property="og:image" content="${AGENTPLATFORM_BASE_URL}/og.png">
<meta property="og:image:width" content="1200">
<meta property="og:image:height" content="630">
<meta property="og:image:alt" content="Agentplatform.no – Rett fra Bonden, Opplevagent, Finn-tannlege">
<meta name="twitter:card" content="summary_large_image">
<style>${agentplatformCss(font)}</style>
${ld}
</head>
<body>
<a class="skip" href="#innhold">${t.skip}</a>
${header(o.lang, !!o.solidHeader)}
<main id="innhold">
${o.body}
</main>
${footer(o.lang, !!o.map)}
${o.map ? mapScript(o.lang) : ""}
</body>
</html>`;
}

// ─── Front page ─────────────────────────────────────────────────────────────
/**
 * The company's Organization (name, logo, sameAs, legal name, org.nr.) from
 * the shared builder (G3-S1, config/brand-entities.ts), plus what only the
 * company site says about it. The brands come from the same brand entries.
 */
function homeJsonLd(lang: Lang): object {
  const t = T[lang];
  return {
    ...organizationJsonLd("company"),
    image: `${AGENTPLATFORM_BASE_URL}/og.png`,
    description: t.description,
    foundingDate: COMPANY.foundedDate,
    email: COMPANY.email,
    address: {
      "@type": "PostalAddress",
      addressLocality: COMPANY.address.city,
      addressCountry: COMPANY.address.countryCode,
    },
    founder: {
      "@type": "Person",
      name: COMPANY.founder.name,
      jobTitle: COMPANY.founder.role[lang],
      ...(COMPANY.founder.linkedin ? { sameAs: [COMPANY.founder.linkedin] } : {}),
    },
    brand: SERVICES.map((s) => ({ "@type": "Brand", name: BRAND_ENTITIES[s.vertical].name, url: BRAND_ENTITIES[s.vertical].url })),
  };
}

/** What src/kart3d/paraply.js reads, and its address. Without the built files the page keeps its still pictures and plain links. */
function mapScript(lang: Lang): string {
  const entry = kart3dEntryUrl("paraply");
  if (!entry) return "";
  const t = T[lang];
  const data = { kart: true, punkter: UMBRELLA_POINTS_PATH, spor: ARRIVAL_HASH, slor: VEIL_IN_MS, ord: { stans: t.stop, start: t.start } };
  return `<script type="application/json" id="ap-data">${serializeJsonForScript(data)}</script>
<script type="module">import("${entry}")</script>`;
}

export function renderHome(lang: Lang, counts: ServiceCounts): string {
  const t = T[lang];
  const allKnown = SERVICES.every((s) => counts[s.vertical] != null);
  const total = SERVICES.reduce((sum, s) => sum + (counts[s.vertical] ?? 0), 0);
  const count = (s: Service, label: Text) => {
    const n = counts[s.vertical];
    return n == null ? "" : `<span><strong>${formatCount(n)}</strong> ${esc(label[lang])}</span>`;
  };

  // «Hvert lys er lokal mat, en opplevelse eller en tannlege.»: each in the colour of its lights on the map.
  const title = t.h1.map((part, i) => (i % 2 ? `<span class="l-${SERVICES[(i - 1) / 2].key}">${esc(part)}</span>` : esc(part))).join("");

  const ports = SERVICES.map(
    (s) => `<li><a class="port s-${s.key}" ${toService(s, lang)}><i aria-hidden="true"></i><b>${esc(s.name)}</b>${count(s, s.shortLabel) || "<span></span>"}${ARROW}</a></li>`,
  ).join("");

  const chapters = SERVICES.map((s) => `<section class="kapittel s-${s.key}" id="${s.anchor}" aria-labelledby="${s.anchor}-h" data-kapittel>
${still(...s.pictures, 'loading="lazy" decoding="async"')}
<div class="wrap">
<div class="merke">${s.mark("k")}</div>
<h2 id="${s.anchor}-h">${esc(s.name)}</h2>
<p>${esc(s.description[lang])}</p>
<div class="videre"><a class="knapp" ${toService(s, lang)}>${esc(t.visit(s.name))}${ARROW}</a>${count(s, s.countLabel)}</div>
</div></section>`).join("\n");

  const pillars = t.pillars.map((p) => `<div><h3>${esc(p.title)}</h3><p>${esc(p.body)}</p></div>`).join("");

  const devRows = SERVICES.map((s) => {
    const base = `https://${s.domain}`;
    return `<tr>
<td><span class="dev-svc">${s.mark("dev")}${esc(s.name)}</span></td>
<td data-l="${t.devColMcp}"><code>${base}/mcp</code></td>
<td data-l="${t.devColCard}"><a href="${base}/.well-known/agent-card.json">agent-card.json</a></td>
<td data-l="${t.devColDocs}"><a href="${base}/llms.txt">llms.txt</a></td>
</tr>`;
  }).join("");

  const body = `
<div class="reise" id="reise">
<div class="verden" aria-hidden="true"><div><canvas hidden></canvas></div></div>
<div class="lag"><button class="stans" id="stans" type="button" hidden>${PAUSE}${PLAY}<span>${t.stop}</span></button></div>
<section class="apning" aria-labelledby="apning-h">
${still("paraply-natt-bred.webp", "paraply-natt-hoy.webp", 'fetchpriority="high"')}
<div class="wrap">
<h1 id="apning-h">${title}</h1>
<p class="lead">${escKeep(t.lead)}</p>
<ul class="porter" id="tjenester" aria-label="${t.servicesLabel}">${ports}</ul>
</div></section>
${chapters}
</div>

<section id="plattformen" aria-labelledby="plattformen-h"><div class="wrap">
<h2 id="plattformen-h">${t.platformTitle}</h2><p class="sec-lead">${t.platformLead}</p>
${allKnown && total > 0 ? `<p class="sum"><strong>${t.heroFactsOver(formatCount(floorForClaim(total)))}</strong> ${t.sumRest}</p>` : ""}
<div class="pillars">${pillars}</div>
</div></section>

<section id="utviklere" aria-labelledby="utviklere-h"><div class="wrap">
<h2 id="utviklere-h">${t.devTitle}</h2><p class="sec-lead">${t.devLead}</p>
<table class="dev-table">
<thead><tr><th scope="col">${t.devColService}</th><th scope="col">${t.devColMcp}</th><th scope="col">${t.devColCard}</th><th scope="col">${t.devColDocs}</th></tr></thead>
<tbody>${devRows}</tbody>
</table>
</div></section>

<section id="samarbeid" aria-labelledby="samarbeid-h"><div class="wrap">
<a class="teaser" href="${t.partnersHref}">
<div><h2 id="samarbeid-h">${t.teaserTitle}</h2><p>${esc(t.teaserBody)}</p></div>
<span class="go">${t.teaserCta}${ARROW}</span>
</a>
</div></section>

<section id="om" aria-labelledby="om-h"><div class="wrap about">
<div><h2 id="om-h">${t.aboutTitle}</h2>${t.aboutBody.map((p) => `<p>${esc(p)}</p>`).join("")}
${founderBlock(lang)}</div>
<div class="facts-card"><h3 class="facts-h">${t.factsTitle}</h3><dl>
<div><dt>${t.factName}</dt><dd>${COMPANY.legalName}</dd></div>
<div><dt>${t.factOrg}</dt><dd><a href="${COMPANY.brregUrl}" title="${esc(t.factOrgLinkTitle)}">${COMPANY.orgNrDisplay}</a></dd></div>
<div><dt>${t.factFounded}</dt><dd>${t.factFoundedValue}</dd></div>
<div><dt>${t.founderLabel}</dt><dd>${esc(COMPANY.founder.name)}</dd></div>
<div><dt>${t.factRegister}</dt><dd>${t.factRegisterValue}</dd></div>
<div><dt>${t.factEmail}</dt><dd><a href="mailto:${COMPANY.email}">${COMPANY.email}</a></dd></div>
</dl><p class="facts-more"><a href="${t.contactHref}">${t.factsMore}${ARROW}</a></p></div>
</div></section>

<section id="kontakt" aria-labelledby="kontakt-h"><div class="wrap">
<div class="contact">
<div><h2 id="kontakt-h">${t.contactTitle}</h2><p>${esc(t.contactBody)}</p><p>${esc(t.contactNote)}</p></div>
<div><a class="btn btn-primary btn-mail" href="mailto:${COMPANY.email}">${MAIL}<span>${COMPANY.email}</span></a></div>
</div>
</div></section>`;

  return shell({
    lang,
    title: t.title,
    description: t.description,
    canonicalPath: lang === "en" ? "/en" : "/",
    alternates: { nb: "/", en: "/en" },
    body,
    jsonLd: homeJsonLd(lang),
    map: true,
  });
}

/** A picture of the map behind a part of the page; nothing when the files are not built. */
function still(wide: string, tall: string, attributes: string): string {
  return picture(wide, tall, attributes).replace("<picture>", '<picture class="bilde">');
}

function founderBlock(lang: Lang): string {
  const t = T[lang];
  const f = COMPANY.founder;
  const li = f.linkedin
    ? ` · <a href="${esc(f.linkedin)}" rel="me noopener">${t.founderLinkedIn}</a>`
    : "";
  return `<p class="founder"><strong>${esc(f.name)}</strong><span>${esc(f.role[lang])}${li}</span></p>`;
}

function mailtoHref(subject: string): string {
  return `mailto:${COMPANY.email}?subject=${encodeURIComponent(subject)}`;
}

// ─── Partners (+ a short section for investors) ─────────────────────────────
// A2A dev-request 2026-10-09-agentplatform-partnerside. Deliberately NOT on the
// page: prices, valuation, funding applications, names of prospective partners,
// and how the platform is operated. No offer of shares (see pDisclaimer).
export function renderPartners(lang: Lang, metrics: PlatformMetrics): string {
  const t = T[lang];
  const tiles: string[] = [];
  const tile = (value: string, label: string, def: string, period?: string) =>
    `<div class="metric"><strong>${value}</strong><span class="m-label">${esc(label)}</span>${period ? `<span class="m-period">${esc(period)}</span>` : ""}<span class="m-def">${esc(def)}</span></div>`;
  if (metrics.catalogTotal != null) tiles.push(tile(formatCount(metrics.catalogTotal), t.mCatalogLabel, t.mCatalogDef));
  // The strips' five numbers and names, each with «siste 12 måneder» or «siden <dato>».
  for (const key of TRAFFIC_YEAR_KEYS) {
    const c = metrics.year[key];
    if (c == null) continue;
    tiles.push(tile(`${formatCount(floorForTile(c.value))}+`, t.mYear[key].label, t.mYear[key].def, trafficYearPeriodLabel(c.since, lang === "en" ? "en" : "nb")));
  }
  if (metrics.agentToolCalls != null && metrics.agentWindowDays != null)
    tiles.push(tile(`${formatCount(floorForTile(metrics.agentToolCalls))}+`, t.mAgentLabel(metrics.agentWindowDays), t.mAgentDef));

  const offers = t.pOffers
    .map((o) => `<div class="offer"><h3>${esc(o.title)}</h3><p>${esc(o.body)}</p></div>`)
    .join("");
  const steps = t.pSteps
    .map((st, i) => `<li><span class="step-n">${i + 1}</span><h3>${esc(st.title)}</h3><p>${esc(st.body)}</p></li>`)
    .join("");

  const body = `
<section class="hero">${still("paraply-natt-bred.webp", "paraply-natt-hoy.webp", 'fetchpriority="high"')}<div class="wrap">
<p class="kicker">${t.pKicker}</p>
<h1>${escKeep(t.pH1)}</h1>
<p class="lead">${esc(t.pLead)}</p>
<div class="ctas"><a class="btn btn-primary" href="${esc(mailtoHref(t.pMailSubject))}">${MAIL}${t.pCta}</a>${tiles.length ? `<a class="btn btn-ghost" href="#tall">${t.pCtaSecondary}</a>` : ""}</div>
</div></section>

<section aria-labelledby="tilbud-h"><div class="wrap">
<div class="sec-head"><h2 id="tilbud-h">${t.pOfferTitle}</h2></div>
<div class="offers">${offers}</div>
</div></section>

${tiles.length ? `<section class="band" id="tall" aria-labelledby="tall-h"><div class="wrap">
<h2 id="tall-h">${t.pMetricsTitle}</h2><p class="sec-lead">${esc(t.pMetricsLead)}</p>
<div class="metrics">${tiles.join("")}</div>
${metrics.updatedAt != null ? `<p class="m-updated"><time datetime="${new Date(metrics.updatedAt).toISOString()}">${esc(t.mUpdated(formatOsloStamp(metrics.updatedAt, lang)))}</time></p>` : ""}
</div></section>` : ""}

<section aria-labelledby="steg-h"><div class="wrap">
<div class="sec-head"><h2 id="steg-h">${t.pStepsTitle}</h2></div>
<ol class="steps">${steps}</ol>
</div></section>

<section id="investorer" aria-labelledby="inv-h"><div class="wrap">
<div class="invest">
<p class="kicker">${t.pInvKicker}</p>
<h2 id="inv-h">${t.pInvTitle}</h2>
<p>${esc(t.pInvBody)}</p>
<p><a class="inline-cta" href="${esc(mailtoHref(t.pInvMailSubject))}">${t.pInvCta}${ARROW}</a></p>
<p class="disclaimer">${esc(t.pDisclaimer)}</p>
</div>
</div></section>

<section aria-labelledby="pkontakt-h"><div class="wrap">
<div class="contact">
<div><h2 id="pkontakt-h">${t.pContactTitle}</h2><p>${esc(t.pContactBody)}</p></div>
<div><a class="btn btn-primary btn-mail" href="${esc(mailtoHref(t.pMailSubject))}">${MAIL}<span>${COMPANY.email}</span></a></div>
</div>
</div></section>`;

  return shell({
    lang,
    title: t.pTitle,
    description: t.pDescription,
    canonicalPath: t.partnersHref,
    alternates: { nb: "/partnere", en: "/en/partners" },
    body,
  });
}

// ─── Privacy ────────────────────────────────────────────────────────────────
export function renderPrivacy(lang: Lang): string {
  const svcLinks = SERVICES.map((s) => `<li><a href="https://${s.domain}/personvern">${esc(s.name)}</a></li>`).join("");
  const nb = `
<div class="page"><div class="wrap">
<p class="kicker">Personvern</p>
<h1>Personvernerklæring for agentplatform.no</h1>
<p class="updated">Sist oppdatert 8. oktober 2026</p>
<h2>Kort fortalt</h2>
<p>Denne siden bruker ingen informasjonskapsler (cookies), ingen analyseverktøy og ikke noe innhold fra tredjeparter. Vi lagrer ikke besøksstatistikk for agentplatform.no.</p>
<h2>Behandlingsansvarlig</h2>
<p>${COMPANY.legalName}, org.nr. ${COMPANY.orgNrDisplay}, ${ADDRESS_LINE}. E-post: <a href="mailto:${COMPANY.email}">${COMPANY.email}</a>.</p>
<h2>Hva som behandles når du besøker siden</h2>
<p>For å levere siden behandler serveren og hostingleverandøren vår (Fly.io, datasenter i Stockholm) tekniske opplysninger som IP-adresse og nettlesertype. Dette er nødvendig for å vise siden og beskytte tjenesten mot misbruk (berettiget interesse, GDPR art. 6 nr. 1 f). Opplysningene brukes ikke til å identifisere deg eller lage profiler.</p>
<p>Når du klikker deg videre til en av tjenestene våre, inneholder lenken en merking (utm_source=agentplatform.no) slik at tjenesten kan telle hvor mange som kommer herfra. Merkingen inneholder ingen opplysninger om deg.</p>
<h2>Når du sender oss e-post</h2>
<p>Hvis du kontakter oss, bruker vi navnet ditt, e-postadressen og innholdet i henvendelsen til å svare deg (GDPR art. 6 nr. 1 b og f). Vi sletter henvendelsen når den ikke lenger trengs for å følge opp saken.</p>
<h2>Tjenestene våre</h2>
<p>Rett fra Bonden, Opplevagent og Finn-tannlege har egne personvernerklæringer som gjelder når du bruker dem:</p>
<ul>${svcLinks}</ul>
<h2>Dine rettigheter</h2>
<p>Du kan be om innsyn i, retting av eller sletting av opplysninger om deg, og du kan protestere mot behandlingen. Send en e-post til <a href="mailto:${COMPANY.email}">${COMPANY.email}</a>. Du kan også klage til <a href="https://www.datatilsynet.no/">Datatilsynet</a>.</p>
</div></div>`;
  const en = `
<div class="page"><div class="wrap">
<p class="kicker">Privacy</p>
<h1>Privacy notice for agentplatform.no</h1>
<p class="updated">Last updated 8 October 2026</p>
<h2>In short</h2>
<p>This site uses no cookies, no analytics tools and no third-party content. We do not store visitor statistics for agentplatform.no.</p>
<h2>Controller</h2>
<p>${COMPANY.legalName}, org. no. ${COMPANY.orgNrDisplay}, ${ADDRESS_LINE}, Norway. Email: <a href="mailto:${COMPANY.email}">${COMPANY.email}</a>.</p>
<h2>What is processed when you visit</h2>
<p>To deliver the site, our server and hosting provider (Fly.io, data centre in Stockholm) process technical data such as your IP address and browser type. This is necessary to show the page and protect the service against abuse (legitimate interest, GDPR Art. 6(1)(f)). The data is not used to identify you or build profiles.</p>
<p>When you follow a link to one of our services, the link carries a tag (utm_source=agentplatform.no) so that service can count how many visitors come from here. The tag contains no information about you.</p>
<h2>When you email us</h2>
<p>If you contact us, we use your name, email address and message to reply (GDPR Art. 6(1)(b) and (f)). We delete the message once it is no longer needed to follow up.</p>
<h2>Our services</h2>
<p>Rett fra Bonden, Opplevagent and Finn-tannlege have their own privacy notices, which apply when you use them:</p>
<ul>${svcLinks}</ul>
<h2>Your rights</h2>
<p>You can ask for access to, correction of or deletion of your data, and you can object to the processing. Email <a href="mailto:${COMPANY.email}">${COMPANY.email}</a>. You can also complain to the Norwegian Data Protection Authority (<a href="https://www.datatilsynet.no/en/">Datatilsynet</a>).</p>
</div></div>`;
  return shell({
    lang,
    title: lang === "en" ? "Privacy – Agentplatform.no AS" : "Personvern – Agentplatform.no AS",
    description:
      lang === "en"
        ? "How Agentplatform.no AS handles personal data on agentplatform.no: no cookies, no analytics, no third-party content."
        : "Slik behandler Agentplatform.no AS personopplysninger på agentplatform.no: ingen informasjonskapsler, ingen analyse og ikke noe innhold fra tredjeparter.",
    canonicalPath: lang === "en" ? "/en/privacy" : "/personvern",
    alternates: { nb: "/personvern", en: "/en/privacy" },
    body: lang === "en" ? en : nb,
    solidHeader: true,
  });
}

// ─── Contact (ehandelsloven § 8) ────────────────────────────────────────────
export function renderContact(lang: Lang): string {
  const t = T[lang];
  const svcLinks = SERVICES.map(
    (s) => `<a href="https://${s.domain}/kontakt">${s.mark("contact")}<span>${esc(s.name)}</span></a>`,
  ).join("");
  const body = `<div class="page"><div class="wrap">
<h1>${t.contactPageTitle}</h1>
<p>${t.contactPageLead}</p>
<div class="ctas"><a class="btn btn-primary btn-mail" href="mailto:${COMPANY.email}">${MAIL}<span>${COMPANY.email}</span></a></div>
<div class="facts-card"><h2 class="facts-h">${t.factsTitle}</h2><dl>
<div><dt>${t.factName}</dt><dd>${COMPANY.legalName}</dd></div>
<div><dt>${t.factForm}</dt><dd>${esc(COMPANY.organizationForm[lang])}</dd></div>
<div><dt>${t.factOrg}</dt><dd><a href="${COMPANY.brregUrl}" title="${esc(t.factOrgLinkTitle)}">${COMPANY.orgNrDisplay}</a></dd></div>
<div><dt>${t.factRegister}</dt><dd>${t.factRegisterValue}</dd></div>
<div><dt>${t.factHeadOffice}</dt><dd>${esc(COMPANY.headOffice)}</dd></div>
<div><dt>${t.factAddress}</dt><dd>${ADDRESS_LINE}${lang === "en" ? ", Norway" : ""}</dd></div>
<div><dt>${t.factVat}</dt><dd>${esc(companyVatStatus(lang))}</dd></div>
<div><dt>${t.factEmail}</dt><dd><a href="mailto:${COMPANY.email}">${COMPANY.email}</a></dd></div>
</dl></div>
<h2>${t.contactPageServicesTitle}</h2>
<p>${t.contactPageServicesBody}</p>
<div class="nf-links">${svcLinks}</div>
</div></div>`;
  return shell({
    lang,
    title: `${t.contactPageTitle} – Agentplatform.no AS`,
    description:
      lang === "en"
        ? `Contact Agentplatform.no AS (org. no. ${COMPANY.orgNrDisplay}), the company behind Rett fra Bonden, Opplevagent and Finn-tannlege.`
        : `Kontakt Agentplatform.no AS (org.nr. ${COMPANY.orgNrDisplay}), selskapet bak Rett fra Bonden, Opplevagent og Finn-tannlege.`,
    canonicalPath: t.contactHref,
    alternates: { nb: "/kontakt", en: "/en/contact" },
    body,
    solidHeader: true,
  });
}

// ─── 404 ────────────────────────────────────────────────────────────────────
export function renderNotFound(lang: Lang): string {
  const t = T[lang];
  const links = SERVICES.map(
    (s) => `<a href="${esc(serviceUrl(s, lang))}">${s.mark("nf")}<span>${esc(s.name)}</span></a>`,
  ).join("");
  const body = `<div class="page"><div class="wrap">
<p class="kicker">404</p>
<h1>${t.notFoundTitle}</h1>
<p>${t.notFoundBody}</p>
<div class="ctas"><a class="btn btn-primary" href="${t.homeHref}">${t.notFoundCta}</a></div>
<div class="nf-links">${links}</div>
</div></div>`;
  return shell({
    lang,
    title: `${t.notFoundTitle} – Agentplatform.no`,
    description: t.description,
    canonicalPath: t.homeHref,
    alternates: { nb: "/", en: "/en" },
    body,
    solidHeader: true,
    noindex: true,
  });
}

// ─── Machine surfaces ───────────────────────────────────────────────────────
export function renderLlmsTxt(counts: ServiceCounts): string {
  const line = (s: Service) => {
    const n = counts[s.vertical];
    const base = `https://${s.domain}`;
    return `## ${s.name} (${s.domain})
${s.description.en}${n != null ? ` Catalog: ${n} ${s.countLabel.en}.` : ""}
- Website: ${base}/
- MCP (Streamable HTTP): ${base}/mcp
- A2A agent card: ${base}/.well-known/agent-card.json
- Full documentation for agents: ${base}/llms.txt`;
  };
  return `# Agentplatform.no AS

> Agentplatform.no AS (org. no. ${COMPANY.orgNrDisplay}, Oslo, Norway) is the company behind three independent Norwegian directories built for people and AI agents: Rett fra Bonden (local food producers), Opplevagent (experiences and activities) and Finn-tannlege (dental clinics). Each service has its own website, MCP server and A2A agent. This site only describes the company; to search, use the services below.

${SERVICES.map(line).join("\n\n")}

## Partnerships
- Platforms, organisations and industry players that represent local providers: ${AGENTPLATFORM_BASE_URL}/en/partners

## Company
- Legal name: ${COMPANY.legalName}
- Organisation number: ${COMPANY.orgNr} (${COMPANY.brregUrl})
- Contact: ${COMPANY.email}
- Privacy: ${AGENTPLATFORM_BASE_URL}/en/privacy
`;
}

const ROBOTS_TXT = `User-agent: *
Allow: /

Sitemap: ${AGENTPLATFORM_BASE_URL}/sitemap.xml
`;

function renderSitemap(): string {
  const pages: Array<{ nb: string; en: string }> = [
    { nb: "/", en: "/en" },
    { nb: "/partnere", en: "/en/partners" },
    { nb: "/kontakt", en: "/en/contact" },
    { nb: "/personvern", en: "/en/privacy" },
  ];
  const urls = pages
    .flatMap((p) =>
      (["nb", "en"] as const).map((l) => {
        const loc = AGENTPLATFORM_BASE_URL + p[l];
        return `  <url><loc>${loc}</loc><xhtml:link rel="alternate" hreflang="nb" href="${AGENTPLATFORM_BASE_URL}${p.nb}"/><xhtml:link rel="alternate" hreflang="en" href="${AGENTPLATFORM_BASE_URL}${p.en}"/></url>`;
      }),
    )
    .join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:xhtml="http://www.w3.org/1999/xhtml">
${urls}
</urlset>
`;
}

// ─── Router ─────────────────────────────────────────────────────────────────
const PUBLIC_DIR = path.join(__dirname, "..", "public");

function servePublicFile(fileName: string, contentType: string, maxAge: number) {
  let cached: Buffer | null = null; // read once, then served from memory (under 300 KB in total)
  return (_req: Request, res: Response, next: NextFunction) => {
    let data: Buffer;
    try {
      data = cached ?? (cached = fs.readFileSync(path.join(PUBLIC_DIR, fileName)));
    } catch {
      return next(); // missing on disk → branded 404, never a crash
    }
    res.setHeader("Content-Type", contentType);
    res.setHeader("Cache-Control", `public, max-age=${maxAge}`);
    res.send(data);
  };
}

function sendHtml(res: Response, status: number, html: string, lang: Lang, maxAge = 300): void {
  res.status(status);
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.setHeader("Content-Language", lang === "en" ? "en" : "nb");
  res.setHeader("Cache-Control", status === 200 ? `public, max-age=${maxAge}` : "no-store");
  res.send(html);
}

export function createAgentplatformRouter(overrides: Partial<AgentplatformDeps> = {}): Router {
  const deps: AgentplatformDeps = {
    readCount: overrides.readCount ?? safeHonestCatalogCount,
    readTraffic: overrides.readTraffic ?? defaultReadTraffic,
    readAgentCalls: overrides.readAgentCalls ?? defaultReadAgentCalls,
    readPlaces: overrides.readPlaces,
    now: overrides.now ?? Date.now,
  };
  const countCache = makeCountCache(deps);
  const getCounts = countCache.counts;
  const lights = createUmbrellaPoints(deps.readPlaces, deps.now);
  const partnerMetrics = () => collectPlatformMetrics(deps, getCounts(), countCache.computedAt());
  const router = Router();

  router.get("/", (_req, res) => sendHtml(res, 200, renderHome("nb", getCounts()), "nb"));
  router.get("/en", (_req, res) => sendHtml(res, 200, renderHome("en", getCounts()), "en"));
  router.get("/partnere", (_req, res) => sendHtml(res, 200, renderPartners("nb", partnerMetrics()), "nb"));
  router.get("/en/partners", (_req, res) => sendHtml(res, 200, renderPartners("en", partnerMetrics()), "en"));
  router.get(["/partners", "/en/partnere", "/investorer", "/investors", "/en/investors"], (req, res) =>
    res.redirect(301, req.path === "/investorer" ? "/partnere#investorer" : req.path.includes("invest") ? "/en/partners#investorer" : "/en/partners"),
  );
  router.get("/kontakt", (_req, res) => sendHtml(res, 200, renderContact("nb"), "nb", 3600));
  router.get("/en/contact", (_req, res) => sendHtml(res, 200, renderContact("en"), "en", 3600));
  router.get(["/contact", "/en/kontakt"], (_req, res) => res.redirect(301, "/en/contact"));
  router.get("/personvern", (_req, res) => sendHtml(res, 200, renderPrivacy("nb"), "nb", 3600));
  router.get("/en/privacy", (_req, res) => sendHtml(res, 200, renderPrivacy("en"), "en", 3600));
  // Common spellings people and crawlers try.
  router.get(["/privacy", "/en/personvern"], (_req, res) => res.redirect(301, "/en/privacy"));

  router.get("/robots.txt", (_req, res) => {
    res.type("text/plain; charset=utf-8").setHeader("Cache-Control", "public, max-age=3600");
    res.send(ROBOTS_TXT);
  });
  router.get("/sitemap.xml", (_req, res) => {
    res.type("application/xml; charset=utf-8").setHeader("Cache-Control", "public, max-age=3600");
    res.send(renderSitemap());
  });
  router.get("/llms.txt", (_req, res) => {
    res.type("text/plain; charset=utf-8").setHeader("Cache-Control", "public, max-age=600");
    res.send(renderLlmsTxt(getCounts()));
  });

  router.get("/favicon.svg", (_req, res) => {
    res.type("image/svg+xml").setHeader("Cache-Control", "public, max-age=86400");
    res.send(FAVICON_SVG);
  });
  router.get("/favicon.ico", servePublicFile("agentplatform-icon-192.png", "image/png", 86400));
  router.get("/favicon-192.png", servePublicFile("agentplatform-icon-192.png", "image/png", 86400));
  router.get("/favicon-512.png", servePublicFile("agentplatform-icon-512.png", "image/png", 86400));
  router.get("/apple-touch-icon.png", servePublicFile("agentplatform-apple-touch-icon.png", "image/png", 86400));
  router.get("/og.png", servePublicFile("agentplatform-og.png", "image/png", 86400));

  // The map of the front page (src/kart3d/paraply.js): its files, and where the lights are.
  router.get(`${KART3D_URL_PREFIX}:file`, (req, res, next) => sendKart3dFile(req, res, next, { films: false }));
  router.get(UMBRELLA_POINTS_PATH, (req, res) => {
    const answer = lights();
    res.type("application/json; charset=utf-8").setHeader("Cache-Control", `public, max-age=${UMBRELLA_POINTS_TTL_MS / 1000}`);
    res.vary("Accept-Encoding");
    if (req.acceptsEncodings("gzip")) res.setHeader("Content-Encoding", "gzip").send(answer.gzip);
    else res.send(answer.json);
  });

  // Everything else on this host: branded 404 (English under /en, else Norwegian).
  router.use((req, res) => {
    const lang: Lang = req.path === "/en" || req.path.startsWith("/en/") ? "en" : "nb";
    sendHtml(res, 404, renderNotFound(lang), lang);
  });

  return router;
}

/**
 * Host gate for index.ts. Requests for any other host fall straight through.
 * www.agentplatform.no and agentplattform.no → https://agentplatform.no (301).
 */
export function createAgentplatformHostGate(router: Router = createAgentplatformRouter()): RequestHandler {
  return (req: Request, res: Response, next: NextFunction) => {
    // Hostnames are case-insensitive and may carry the root's trailing dot.
    const host = (req.hostname || "").toLowerCase().replace(/\.$/, "");
    if (AGENTPLATFORM_REDIRECT_HOSTS.has(host)) {
      return res.redirect(301, `${AGENTPLATFORM_BASE_URL}${req.originalUrl}`);
    }
    if (!AGENTPLATFORM_HOSTS.has(host)) return next();
    return router(req, res, next);
  };
}
