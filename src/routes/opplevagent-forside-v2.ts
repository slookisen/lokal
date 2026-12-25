// ─── Opplevagent: the front page tidied («Produsentløftet» P2-3 and P2-4) ───
// A2A dev-request 2026-12-15-produsentloftet-p2-forsidene-ryddes.
//
// Behind OPPLEVAGENT_FORSIDE_V2_ENABLED (off = the front page exactly as
// before). With the flag on:
//   - a provider band (T5 in the text draft) under the first row of numbers,
//   - the block «For AI-agenter» without code: one sentence and the links to
//     ChatGPT and the guide (the calls are shown on /guide-opplevelser-mcp),
//   - the row of numbers on one line on a wide screen,
//   - «1 opplevelse», and no box for a merged category («mat drikke,kultur
//     historie») or a county that no longer exists («Viken»).
// T8 («Håndplukket» replaced) has its own flag,
// OPPLEVAGENT_APENT_FOR_ALLE_TEKST_ENABLED, and is not to be turned on before
// every kind of provider has a way in (P4, slice P4-4).
//
// Texts, rules and markup only: no database and no request. The texts are
// drafts; T5 and T8 are word for word from the text draft, and none is shown
// before the owner of the site has approved it and set the flag.

export const OPPLEVAGENT_FORSIDE_V2_FLAG = "OPPLEVAGENT_FORSIDE_V2_ENABLED";
export const OPPLEVAGENT_APENT_FOR_ALLE_FLAG = "OPPLEVAGENT_APENT_FOR_ALLE_TEKST_ENABLED";

function flagOn(name: string, env: NodeJS.ProcessEnv): boolean {
  const v = (env[name] || "").trim().toLowerCase();
  return v === "1" || v === "true";
}

export function isOpplevagentForsideV2Enabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return flagOn(OPPLEVAGENT_FORSIDE_V2_FLAG, env);
}

/** T8. Needs no other flag: the two texts stand on the front page as it is today too. */
export function isOpplevagentApentForAlleEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return flagOn(OPPLEVAGENT_APENT_FOR_ALLE_FLAG, env);
}

export type OaV2Lang = "no" | "en";

export const OA_FINN_BEDRIFTEN_PATH = "/for-tilbydere/finn";
export const OA_GUIDE_PATH = "/guide-opplevelser-mcp";
export const OA_GUIDE_CALLS_ANCHOR = "direkte-kall";

function esc(s: unknown): string {
  return String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

// ─── The provider band (T5) ─────────────────────────────────────────────────

export const OA_PROVIDER_BAND: Record<OaV2Lang, { heading: string; body: string; button: string }> = {
  // T5, word for word.
  no: {
    heading: "Driver du bryggeri, sideri eller gårdsutsalg?",
    body: "Mange står oppført allerede. Ta over profilen gratis, og bestem selv hva gjestene og AI-assistentene får vite.",
    button: "Finn bedriften din",
  },
  en: {
    heading: "Do you run a brewery, a cidery or a farm shop?",
    body: "Many are listed already. Take over the profile for free, and decide for yourself what guests and AI assistants learn.",
    button: "Find your business",
  },
};

export function renderOaProviderBand(lang: OaV2Lang, href: string = OA_FINN_BEDRIFTEN_PATH): string {
  const T = OA_PROVIDER_BAND[lang];
  return `
  <section class="oa-band" data-v2="tilbyderband" aria-labelledby="oa-band-h">
    <div class="oa-band-inner">
      <div>
        <h2 id="oa-band-h">${esc(T.heading)}</h2>
        <p>${esc(T.body)}</p>
      </div>
      <a href="${esc(href)}">${esc(T.button)}</a>
    </div>
  </section>`;
}

// ─── «For AI-agenter» without code ──────────────────────────────────────────

export const OA_AGENTS_PLAIN: Record<OaV2Lang, { kicker: string; body: string; guide: string; linksAria: string }> = {
  no: {
    kicker: "For AI-assistenter",
    body: "Spør i ChatGPT, eller koble Opplevagent til din egen AI-assistent. Assistenten søker i de samme opplysningene som står på sidene her.",
    guide: "Slik kobler du til",
    linksAria: "Lenker for AI-assistenter",
  },
  en: {
    kicker: "For AI assistants",
    body: "Ask in ChatGPT, or connect Opplevagent to your own AI assistant. The assistant searches the same information that is on these pages.",
    guide: "How to connect",
    linksAria: "Links for AI assistants",
  },
};

/** The block's inner markup: heading, one sentence and two links. No code, and none of the trade words. */
/**
 * The explanations of the number row (shown when the pointer rests on a
 * number), for the new front page. The page's own explanations name «MCP»
 * and «A2A», and the new front page has no trade words on it. Each is the
 * page's own sentence with that part taken out or said plainly (the wording
 * «slik teller vi» on Rett fra Bonden uses); opplevagent-forside-v2 tests
 * hold them against the originals.
 */
export const OA_NUMBERS_EXPLAIN_PLAIN: Record<OaV2Lang, { aiSearch: string; deliveries: string; lookupsNote: string }> = {
  no: {
    aiSearch: "AI-søk: sider en AI-assistent (ChatGPT, Claude, Perplexity …) hentet fra nettsiden i sanntid fordi noen spurte den, pluss oppslag assistentene gjorde direkte i dataene våre. AI-crawlere: AI-tjenester som leser og indekserer sidene.",
    deliveries: "Med i AI-søk: ganger en tilbyder var blant treffene en AI-assistent (ChatGPT, Claude …) hentet for noen som spurte, summert over alle tilbydere. Tallet viser ikke hvor mange som så det.",
    lookupsNote: "oppslag direkte i dataene våre",
  },
  en: {
    aiSearch: "AI search: pages an AI assistant (ChatGPT, Claude, Perplexity …) fetched from the website in real time because someone asked it, plus lookups the assistants made directly in our data. AI crawlers: AI services that read and index the pages.",
    deliveries: "In AI searches: times a provider was among the results an AI assistant (ChatGPT, Claude …) fetched for someone who asked, summed over all providers. It does not show how many people saw it.",
    lookupsNote: "lookups made directly in our data",
  },
};

/** The English heading of the part, word for word as approved 2026-12-18 (post 29). The Norwegian one is the page's own. */
export const OA_AGENTS_TITLE_EN = "Ask your AI assistant about farm sales and tastings";

export function renderOaAgentsPlain(i: { lang: OaV2Lang; title: string; chatgptUrl: string; guideHref?: string }): string {
  const T = OA_AGENTS_PLAIN[i.lang];
  return `<div class="oa-agents-plain" data-v2="ai-uten-kode">
            <span class="kicker" style="color:var(--teal-400)">${esc(T.kicker)}</span>
            <h2 id="agent-title">${esc(i.title)}</h2>
            <p>${esc(T.body)}</p>
            <ul class="endpoints" aria-label="${esc(T.linksAria)}">
              <li><a href="${esc(i.chatgptUrl)}" target="_blank" rel="noopener">ChatGPT ↗</a></li>
              <li><a href="${esc(i.guideHref || OA_GUIDE_PATH)}">${esc(T.guide)}</a></li>
            </ul>
          </div>`;
}

/**
 * The calls and machine-readable files the front page showed, for the guide
 * page (in the guide's language). On the guide only while the front page flag
 * is on, so nothing is lost and nothing is shown twice.
 */
export function renderOaGuideDirectCalls(lang: OaV2Lang): string {
  const en = lang === "en";
  return `
  <section class="gom-sec" id="${OA_GUIDE_CALLS_ANCHOR}" data-v2="direkte-kall">
    <h2>${en ? "Direct calls" : "Direkte kall"}</h2>
    <p>${en ? "Without an AI assistant, the same catalogue answers two plain calls." : "Uten en AI-assistent svarer den samme katalogen på to enkle kall."}</p>
    <div class="gom-code">POST /a2a<br># message/send, ${en ? "natural language" : "naturlig språk"}<br>«hva kan vi finne på i Tromsø i vinter?»<br><br>GET /api/opplevelser/discover<br>&nbsp;&nbsp;?fylke=Oslo&amp;weather=rain<br>&nbsp;&nbsp;&amp;season=summer&amp;group_size=4</div>
    <p>${en ? "Machine-readable files" : "Maskinlesbare filer"}: <a href="/.well-known/agent-card.json">agent-card.json</a> · <a href="/mcp">/mcp</a> · <a href="/openapi.json">openapi.json</a> · <a href="/llms.txt">llms.txt</a> · <a href="/.well-known/agents.txt">agents.txt</a></p>
  </section>`;
}

// ─── Counts and boxes (P2-4) ────────────────────────────────────────────────

/** «1 opplevelse», «2 opplevelser». */
export function experiencesWord(n: number, lang: OaV2Lang): string {
  if (lang === "en") return n === 1 ? "experience" : "experiences";
  return n === 1 ? "opplevelse" : "opplevelser";
}

/**
 * A category value that is several categories written as one («mat
 * drikke,kultur historie»). It gets no box of its own; the rows behind it go
 * on the list for the enrichment job.
 */
export function isMergedCategory(category: unknown): boolean {
  return typeof category === "string" && /[,;|]/.test(category);
}

/** Counties that no longer exist. A row that still carries one gets no county box. */
export const DISSOLVED_COUNTIES: readonly string[] = [
  "Viken", "Vestfold og Telemark", "Troms og Finnmark",
  "Hedmark", "Oppland", "Hordaland", "Sogn og Fjordane",
  "Sør-Trøndelag", "Nord-Trøndelag", "Aust-Agder", "Vest-Agder",
];

const DISSOLVED_KEYS = new Set(DISSOLVED_COUNTIES.map((c) => c.toLowerCase()));

export function isDissolvedCounty(fylke: unknown): boolean {
  return typeof fylke === "string" && DISSOLVED_KEYS.has(fylke.trim().replace(/\s+/g, " ").toLowerCase());
}

// ─── T8 (own flag) ──────────────────────────────────────────────────────────

/** T8, word for word in Norwegian: the mark at the top, and step 1 under «Slik funker det». */
export const OA_APENT_FOR_ALLE: Record<OaV2Lang, { heroPill: string; step1Title: string; step1Body: string }> = {
  no: {
    heroPill: "Kontrollert mot Brønnøysund",
    step1Title: "Åpent for alle ekte tilbydere",
    step1Body: "Alle norske tilbydere kan stå her. Vi tar ikke betalt for plass, og vi selger ikke annonser.",
  },
  en: {
    heroPill: "Checked against the Brønnøysund registers",
    step1Title: "Open to all genuine providers",
    step1Body: "Every Norwegian provider can be listed here. We do not charge for a place, and we do not sell advertising.",
  },
};

// ─── CSS ────────────────────────────────────────────────────────────────────

export const OA_FORSIDE_V2_CSS = `
  .oa-band{background:var(--fjord-700);color:#fff}
  .oa-band-inner{max-width:var(--maxw);margin:0 auto;padding:22px 24px;display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:14px 28px}
  .oa-band h2{font-size:1.25rem;font-weight:800;margin:0 0 4px;color:#fff}
  .oa-band p{margin:0;font-size:.98rem;max-width:720px;color:#fff;opacity:.94}
  .oa-band a{display:inline-block;padding:12px 22px;background:#fff;color:var(--fjord-700);border-radius:12px;font-weight:800;font-size:.95rem;text-decoration:none;white-space:nowrap}
  .oa-band a:hover{text-decoration:underline}
  .oa-agents-plain{max-width:720px}
  @media(min-width:1200px){
    .counters-inner{flex-wrap:nowrap;gap:10px 18px;padding-left:16px;padding-right:16px}
    .counter-val{font-size:1.15rem}
    .counter-lbl{font-size:.62rem;letter-spacing:.02em}
    .counter-period{font-size:.6rem}
  }
  @media(max-width:600px){
    .oa-band-inner{padding:20px 16px}
    .oa-band a{width:100%;text-align:center}
  }
`;
