// ─── The KPI list: what we follow per site, and what each number means ─────
// A2A dev-request 2026-12-26-kpi-dashbord-per-nettsted.
//
// The one list the dashboard (/admin/dashboard), the API
// (/admin/analytics/kpi) and the A2A routine read. A KPI is added, removed or
// redefined here, together with A2A protocols/kpi-register.md. Texts are the
// ones Daniel reads: Norwegian, short, and saying what the number can NOT tell.
//
// No target values here: a target is Daniel's decision, set on the page
// (kpi_targets), never in code. Pure data; no imports with side effects.

import type { VerticalId } from "./analytics-service";

export type KpiKey =
  | "henvisninger" | "bestillinger" | "besoksforesporsler"
  | "aktive_besok" | "ai_klikk"
  | "google_klikk" | "google_visninger" | "google_plassering" | "google_klikkandel" | "bing_klikk"
  | "ai_sitering" | "ai_leveringer" | "ai_oppslag"
  | "sok_uten_treff"
  | "nye_eiere" | "profiler" | "kontaktbare";

export type KpiGroup = "resultat" | "synlighet" | "ai" | "besok" | "tilbud";

export const KPI_GROUPS: ReadonlyArray<{ key: KpiGroup; label: string; question: string }> = [
  { key: "resultat", label: "Resultat", question: "Fører sidene til kontakt, bestillinger og nye eiere?" },
  { key: "synlighet", label: "Synlighet i søk", question: "Blir vi funnet i Google og Bing?" },
  { key: "ai", label: "Synlighet i AI", question: "Bruker og viser AI-assistentene oss?" },
  { key: "besok", label: "Besøk og søk på siden", question: "Bruker folk sidene, og finner de det de leter etter?" },
  { key: "tilbud", label: "Innholdet vårt", question: "Er katalogen stor nok, og går det an å ta kontakt?" },
];

/**
 * How far a number can be trusted:
 *   bekreftet  counted by someone else (Google, Bing) or an exact count of our own records;
 *   anslag     our own count of visitors: robots that behave like people can be in it.
 */
export type KpiQuality = "bekreftet" | "anslag";

export interface KpiDefinition {
  key: KpiKey;
  label: string;
  group: KpiGroup;
  /** hoved = the few numbers that decide whether things go well; stotte = explains them. */
  tier: "hoved" | "stotte";
  verticals: readonly VerticalId[];
  unit: "antall" | "andel" | "plassering";
  better: "opp" | "ned";
  /** dag = one value per UTC day; uke = one per Monday–Sunday week; naa = state right now. */
  rhythm: "dag" | "uke" | "naa";
  quality: KpiQuality;
  definition: string;
  source: string;
  /** What the number cannot tell. */
  limit: string;
}

const ALL: readonly VerticalId[] = ["rfb", "dental", "experiences"];

export const KPI_REGISTRY: readonly KpiDefinition[] = [
  {
    key: "henvisninger", label: "Henvisninger videre", group: "resultat", tier: "hoved", verticals: ALL,
    unit: "antall", better: "opp", rhythm: "dag", quality: "anslag",
    definition: "Klikk på nettside, telefon, e-post, booking, nettbutikk eller sosiale medier hos en bedrift, der samme nettleser hadde åpnet en side hos oss fra 2 sekunder til 30 minutter før. Teller én per besøkende, bedrift og kanal per dag.",
    source: "Klikkloggen, sjekket mot sidevisningene.",
    limit: "Vi ser klikket, ikke om det ble et salg. Telles fra 13. november 2026 på Finn Tannlege og Opplevagent. Dager med en brå topp (minst ti, over fem ganger så mye som vanlig, høyst to dager på rad) er holdt utenfor, og perioden før regnes da om til like mange dager. En robot som oppfører seg som et menneske kan fortsatt være med.",
  },
  {
    key: "bestillinger", label: "Bestillinger", group: "resultat", tier: "hoved", verticals: ["rfb"],
    unit: "antall", better: "opp", rhythm: "dag", quality: "bekreftet",
    definition: "Bestillinger sendt inn gjennom Rett fra Bonden, uten testprodusenten.",
    source: "Bestillingstabellen, samme tall som på /admin/ordre.",
    limit: "Kjøp som skjer direkte hos produsenten ser vi ikke.",
  },
  {
    key: "besoksforesporsler", label: "Besøksforespørsler", group: "resultat", tier: "hoved", verticals: ["experiences"],
    unit: "antall", better: "opp", rhythm: "dag", quality: "bekreftet",
    definition: "Forespørsler om gårdsbesøk sendt gjennom Opplevagent, uten testtilbydere.",
    source: "Bookingtabellen, samme tall som på /admin/ordre.",
    limit: "Bookinger på tilbyderens egen side ser vi ikke; de teller som henvisninger.",
  },
  {
    key: "nye_eiere", label: "Nye eiere", group: "resultat", tier: "hoved", verticals: ["rfb", "experiences"],
    unit: "antall", better: "opp", rhythm: "dag", quality: "bekreftet",
    definition: "Bedrifter som har tatt over sin egen profil i perioden, uten testprofiler.",
    source: "Eierregisteret (dagen profilen ble tatt over).",
    limit: "Sier ikke om eieren bruker profilen etterpå.",
  },
  {
    key: "google_klikk", label: "Klikk fra Google", group: "synlighet", tier: "hoved", verticals: ALL,
    unit: "antall", better: "opp", rhythm: "uke", quality: "bekreftet",
    definition: "Klikk fra Googles søkeresultater til nettstedet.",
    source: "Google Search Console, hele uker (mandag–søndag).",
    limit: "Tallene kommer noen dager etter at uken er slutt, og kan justeres litt av Google.",
  },
  {
    key: "google_visninger", label: "Visninger i Google", group: "synlighet", tier: "stotte", verticals: ALL,
    unit: "antall", better: "opp", rhythm: "uke", quality: "bekreftet",
    definition: "Hvor mange ganger nettstedet ble vist i Googles søkeresultater.",
    source: "Google Search Console, hele uker.",
    limit: "En visning langt nede på siden teller også, selv om ingen så den.",
  },
  {
    key: "google_plassering", label: "Plassering i Google", group: "synlighet", tier: "stotte", verticals: ALL,
    unit: "plassering", better: "ned", rhythm: "uke", quality: "bekreftet",
    definition: "Gjennomsnittlig plassering når vi vises, vektet etter visninger. 1 er øverst.",
    source: "Google Search Console, hele uker.",
    limit: "Kan bli dårligere når vi begynner å vises på flere nye søk, uten at noe er blitt verre.",
  },
  {
    key: "google_klikkandel", label: "Klikkandel i Google", group: "synlighet", tier: "stotte", verticals: ALL,
    unit: "andel", better: "opp", rhythm: "uke", quality: "bekreftet",
    definition: "Klikk delt på visninger i Google.",
    source: "Google Search Console, hele uker.",
    limit: "Følger plasseringen: lavt på siden gir få klikk uansett hvor god teksten er.",
  },
  {
    key: "bing_klikk", label: "Klikk fra Bing", group: "synlighet", tier: "stotte", verticals: ALL,
    unit: "antall", better: "opp", rhythm: "uke", quality: "bekreftet",
    definition: "Klikk fra Bings søkeresultater til nettstedet.",
    source: "Bing Webmaster Tools, hele uker.",
    limit: "Bing brukes av få i Norge, men er kilden bak flere AI-assistenter.",
  },
  {
    key: "ai_sitering", label: "Nevnt av AI-assistenter", group: "ai", tier: "hoved", verticals: ALL,
    unit: "andel", better: "opp", rhythm: "uke", quality: "bekreftet",
    definition: "Andel av de faste testspørsmålene der AI-assistenten viste til nettstedet som kilde. Bare assistenter som svarte er med.",
    source: "Siteringspanelet: samme spørsmål hver uke til flere AI-assistenter.",
    limit: "Få spørsmål per nettsted, så ett svar fra eller til gir store utslag. Se etter retning over flere uker.",
  },
  {
    key: "ai_klikk", label: "Klikk fra AI-svar", group: "ai", tier: "hoved", verticals: ALL,
    unit: "antall", better: "opp", rhythm: "dag", quality: "anslag",
    definition: "Besøk på en profilside fra en lenke i et AI-svar, der assistenten røper seg i lenken eller henvisningen.",
    source: "Egen teller (samme tall som «Klikk fra AI-svar» på trafikksiden).",
    limit: "Noen AI-apper skjuler hvor besøket kommer fra. Det virkelige tallet er høyere. Telles likt fra 6. november 2026. Klikk før det er bare med på trafikksiden.",
  },
  {
    key: "ai_leveringer", label: "Med i AI-søk", group: "ai", tier: "stotte", verticals: ALL,
    unit: "antall", better: "opp", rhythm: "dag", quality: "bekreftet",
    definition: "Ganger en profil var blant treffene en AI-assistent hentet fra oss.",
    source: "Egen teller (samme tall som produsentene ser).",
    limit: "Assistenten hentet profilen, men vi vet ikke om den ble vist til noen.",
  },
  {
    key: "ai_oppslag", label: "AI-oppslag i verktøyene", group: "ai", tier: "stotte", verticals: ALL,
    unit: "antall", better: "opp", rhythm: "dag", quality: "anslag",
    definition: "Søk og oppslag AI-agenter gjør gjennom MCP og A2A, uten våre egne og uten kjente overvåkere.",
    source: "Kalloggen for MCP og A2A, lagret i trafikkhistorikken.",
    limit: "En utvikler som tester teller likt med en ekte bruker.",
  },
  {
    key: "aktive_besok", label: "Aktive besøk", group: "besok", tier: "hoved", verticals: ALL,
    unit: "antall", better: "opp", rhythm: "dag", quality: "anslag",
    definition: "Besøk der noen åpnet minst to ulike sider, eller klikket seg videre til en bedrift.",
    source: "Sidevisningene og klikkloggen. Brukes i stedet for «mennesker», som også kan ha med roboter som ikke sier fra; se Tallkontroll.",
    limit: "Folk som leser én side og går er ikke med. Dager med en brå topp er holdt utenfor, som for henvisninger. Roboter som åpner flere sider kan ellers være med; se Tallkontroll.",
  },
  {
    key: "sok_uten_treff", label: "Søk uten treff", group: "besok", tier: "stotte", verticals: ALL,
    unit: "andel", better: "ned", rhythm: "dag", quality: "anslag",
    definition: "Andel av søkene på nettstedet som ga null treff, blant besøkende med et aktivt besøk samme dag.",
    source: "Søkeloggen for søkesiden og kartet.",
    limit: "Få søk gir store svingninger. Se på hvilke søk det gjelder. Dager med en brå topp i klikk eller besøk er holdt utenfor.",
  },
  {
    key: "profiler", label: "Profiler i katalogen", group: "tilbud", tier: "stotte", verticals: ALL,
    unit: "antall", better: "opp", rhythm: "naa", quality: "bekreftet",
    definition: "Publiserte produsenter, klinikker eller opplevelser som folk kan finne på nettstedet.",
    source: "Katalogen, samme tall som vi oppgir offentlig.",
    limit: "Antall sier ikke noe om kvaliteten.",
  },
  {
    key: "kontaktbare", label: "Profiler med kontaktvei", group: "tilbud", tier: "stotte", verticals: ALL,
    unit: "andel", better: "opp", rhythm: "naa", quality: "bekreftet",
    definition: "Andel av de publiserte profilene som har minst én av nettside, telefon, e-post eller booking.",
    source: "Katalogen.",
    limit: "Sier at feltet er fylt ut, ikke at nummeret eller lenken virker.",
  },
];

const BY_KEY = new Map(KPI_REGISTRY.map((k) => [k.key, k]));

export function kpiDefinition(key: string): KpiDefinition | undefined {
  return BY_KEY.get(key as KpiKey);
}

export function kpisFor(vertical: VerticalId): KpiDefinition[] {
  return KPI_REGISTRY.filter((k) => k.verticals.includes(vertical));
}

export const SITE_NAMES: Record<VerticalId, { name: string; domain: string; company: string; companies: string }> = {
  rfb: { name: "Rett fra Bonden", domain: "rettfrabonden.com", company: "Produsent", companies: "Produsentene" },
  dental: { name: "Finn Tannlege", domain: "finn-tannlege.com", company: "Klinikk", companies: "Klinikkene" },
  experiences: { name: "Opplevagent", domain: "opplevagent.no", company: "Tilbyder", companies: "Tilbyderne" },
};
