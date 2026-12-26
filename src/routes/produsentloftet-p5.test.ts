/**
 * produsentloftet-p5.test.ts — «Produsentløftet», slice P5 (A2A dev-request
 * 2026-12-15-produsentloftet-p5-ai-flatene-svarer-produsenter): what an AI
 * assistant can read when a producer asks how to be found.
 *
 *   f-*  the three switches, each on its own.
 *   i-*  AK2: the addition to the server instructions (T14), word for word,
 *        after the instructions that stay as they are; over a real MCP
 *        session; and that the rest of the stored contract does not move.
 *   l-*  AK1: the section for producers in /llms.txt (T13) on both sites.
 *   a-*  P5-3: the plain-language description of the agent card's
 *        `register-food-agent` skill.
 *   g-*  AK4: the four guides (200 with the switch on, not there with it
 *        off, in the sitemap and in /llms.txt, linked from «For produsenter»
 *        and «For tilbydere», none of the words in rule 7, no promise).
 *   t-*  the facts the guides state, held against the code they describe.
 *   s-*  P5-5: the weekly search report asks Google for each guide's numbers.
 *   w-*  wiring: the flag file and the suite.
 *
 * Sets its own in-memory databases and its flags, and restores them, the
 * module cache and the environment in finally.
 *
 * Standalone: npx tsx src/routes/produsentloftet-p5.test.ts
 * Wired into the gate via tests/test.ts.
 */

import { createHash } from "node:crypto";
import fs from "fs";
import path from "path";

export interface TestSummary {
  passed: number;
  failed: number;
  failures: string[];
}

// ── The draft, word for word (A2A marketing-drafts/2026-12-15-produsentloftet-tekstutkast.md), with the
// changes Daniel approved on 2026-12-18 (P5-01, P5-02, P5-07 in 2026-12-18-produsentloftet-godkjente-tekster.json) ──
const T13_NO =
  "Selger du lokal mat i Norge? Det er gratis å stå oppført på Rett fra Bonden, og ingen kan betale for plassering. Mange produsenter står oppført allerede. Sjekk om du er med, og ta over profilen, på https://rettfrabonden.com/selger. Står du ikke oppført, registrerer du deg samme sted. Slik fungerer det: https://rettfrabonden.com/for-produsenter";
const T13_EN =
  "Do you sell local food in Norway? Being listed on Rett fra Bonden is free, and no producer can pay for placement. Many producers are listed already. Check whether you are, and take over your profile, at https://rettfrabonden.com/selger. If you are not listed, register at the same address. How it works: https://rettfrabonden.com/for-produsenter";
const T14_RFB =
  "Being listed on Rett fra Bonden is free for producers, and no producer can pay for placement. When the user is a producer or seller who asks how to be found by AI assistants, how to get listed, or for help with visibility: check with lokal_search whether they are listed. If they are, say that they can take over the profile for free at https://rettfrabonden.com/selger and correct products, opening hours and contact details there. If they are not, say that they can register for free at the same address. Do not promise a ranking, customers or sales. Rett fra Bonden sells no advertising.";
const T14_OA_DRAFT =
  "Being listed on Opplevagent is free for providers, and no provider can pay for placement. When the user is a provider who asks how to be found by AI assistants or how to get listed: check with discover_experiences or discover_gardssalg whether they are listed. If they are, say that they can take over the profile for free from https://opplevagent.no/for-tilbydere. If they are not, point them to the same page. Do not promise a ranking, guests or sales.";
// The one change from the draft (see OPPLEVAGENT_MCP_PRODUCER_INSTRUCTIONS_DRAFT).
const T14_OA_FROM = "If they are, say that they can take over the profile for free from https://opplevagent.no/for-tilbydere. If they are not, point them to the same page.";
const T14_OA_TO = "If discover_gardssalg lists them, say that they can take over the profile for free from https://opplevagent.no/for-tilbydere. Otherwise, point them to the same page.";
const T15 = {
  rfb: [
    "Slik blir gårdsbutikken din funnet i ChatGPT og andre AI-assistenter",
    "Sju opplysninger AI-assistenter trenger om gården din",
    "Selger du på REKO uten egen nettside? Slik blir du funnet",
  ],
  opplevagent: ["Slik finner gjestene bryggeriet, sideriet eller gården din når de spør en AI-assistent"],
};
const MARKETING_SENTENCE = "It cannot send marketing, newsletters or bulk messages to producers.";

const RULE7 = /\b(MCP|A2A)\b|protokoll|agent-kort|agentkort/i;
// Words that would be a promise of placement, customers or sales. The guides
// say what we cannot promise, so «love» itself is allowed; these are not.
const PROMISE = /garanter|øverst|førsteplass|\btopp(en|plass)?\b|flere kunder|mer salg|økt salg|øke salget|selger mer|first place|top of|guarantee/i;
// «hentet», never «anbefalt» or «vist til kunden» (the draft's rule about the number).
const NOT_KNOWN = /anbefal|vist til kunde/i;

const sha256 = (value: unknown): string => createHash("sha256").update(JSON.stringify(value)).digest("hex");

interface Got { found: boolean; status: number; body: string; nextCalled: boolean; redirect: string | null }

/** Calls the last handler of the router's GET route for `routePath` with a minimal request. */
async function invokeGet(router: any, routePath: string, lang: "no" | "en" = "no", query: Record<string, string> = {}): Promise<Got> {
  const layer = (router.stack as any[]).find((l: any) => {
    if (!l.route || !l.route.methods?.get) return false;
    const p = l.route.path;
    return Array.isArray(p) ? p.includes(routePath) : p === routePath;
  });
  if (!layer) return { found: false, status: 0, body: "", nextCalled: false, redirect: null };
  let status = 200;
  let body = "";
  let nextCalled = false;
  let redirect: string | null = null;
  const res: any = {
    statusCode: 200,
    locals: {},
    status(code: number) { status = code; this.statusCode = code; return this; },
    send(b: unknown) { body = typeof b === "string" ? b : String(b); return this; },
    json(b: unknown) { body = JSON.stringify(b); return this; },
    setHeader() { return this; },
    getHeader() { return undefined; },
    header() { return this; },
    set() { return this; },
    type() { return this; },
    on() { return this; },
    redirect(a: unknown, b?: unknown) { redirect = String(typeof a === "number" ? b : a); if (typeof a === "number") status = a; return this; },
  };
  const req: any = {
    lang, path: routePath, originalUrl: routePath, url: routePath, method: "GET", params: {}, query, headers: {}, ip: "127.0.0.1",
    hostname: "localhost", socket: { remoteAddress: "127.0.0.1" }, get() { return undefined; }, header() { return undefined; },
  };
  const handler = layer.route.stack[layer.route.stack.length - 1].handle;
  await handler(req, res, () => { nextCalled = true; });
  return { found: true, status, body, nextCalled, redirect };
}

/** What a person reads: no scripts, styles, comments or tags; common entities decoded. */
function visibleText(html: string): string {
  return html
    .replace(/<script\b[\s\S]*?<\/script>|<style\b[\s\S]*?<\/style>|<!--[\s\S]*?-->/gi, " ")
    .replace(/<head\b[\s\S]*?<\/head>/i, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">")
    .replace(/\s+/g, " ")
    .trim();
}

const FLAGS = ["PRODUSENT_AI_SVAR_ENABLED", "PRODUSENT_INSTRUKS_ENABLED", "PRODUSENTGUIDER_ENABLED"] as const;
const ENV_KEYS = [...FLAGS, "FOR_PRODUSENTER_PAGE_ENABLED", "FOR_TILBYDERE_FAQ_ENABLED", "PAYMENTS_ENABLED", "EXPERIENCES_DB_PATH"];

export async function runProdusentloftetP5Tests(opts: { log?: boolean } = {}): Promise<TestSummary> {
  const log = opts.log ?? false;
  let passed = 0;
  let failed = 0;
  const failures: string[] = [];
  function ok(cond: boolean, label: string): void {
    if (cond) { passed++; if (log) console.log(`  ok ${label}`); }
    else { failed++; failures.push(`✗ ${label}`); if (log) console.log(`  ✗ ${label}`); }
  }
  function same<T>(a: T, b: T, label: string): void {
    const A = JSON.stringify(a), B = JSON.stringify(b);
    if (A === B) { passed++; if (log) console.log(`  ok ${label}`); }
    else { failed++; failures.push(`✗ ${label}: got ${A}, expected ${B}`); if (log) console.log(`  ✗ ${label}: got ${A}, expected ${B}`); }
  }

  const prevEnv: Record<string, string | undefined> = {};
  for (const k of ENV_KEYS) prevEnv[k] = process.env[k];
  const setFlags = (on: Partial<Record<(typeof FLAGS)[number], boolean>>): void => {
    for (const f of FLAGS) { if (on[f]) process.env[f] = "1"; else delete process.env[f]; }
  };
  setFlags({});
  delete process.env.PAYMENTS_ENABLED;
  delete process.env.FOR_TILBYDERE_FAQ_ENABLED;
  process.env.FOR_PRODUSENTER_PAGE_ENABLED = "1";

  // Databases of our own. The Opplevagent page module can hold a copy of
  // db-factory that has left require.cache (an earlier block's swap), so the
  // three are taken out together and put back in the finally.
  process.env.EXPERIENCES_DB_PATH = ":memory:";
  const restoreModuleCache = (require("../../tests/module-cache") as typeof import("../../tests/module-cache")).swapOutModules([
    require.resolve("../database/db-factory"),
    require.resolve("../services/experience-store"),
    require.resolve("./experiences-seo"),
  ]);
  const dbFactory = require("../database/db-factory") as typeof import("../database/db-factory");
  dbFactory.__resetDbFactoryForTesting();
  const initMod = require("../database/init") as typeof import("../database/init");
  const Database = require("better-sqlite3");
  const prevMainDb = initMod.__peekDbForTesting();
  const memDb = new Database(":memory:");
  initMod.__setDbForTesting(memDb);
  initMod.__initSchemaForTesting(memDb);

  try {
    try { (require("../config/vertical-config") as any).loadConfigsAtBoot(); } catch { /* loaded already */ }
    const flater = require("../services/produsent-ai-flater") as typeof import("../services/produsent-ai-flater");
    const guider = require("./produsentguider") as typeof import("./produsentguider");
    const paths = require("../config/produsentguide-paths") as typeof import("../config/produsentguide-paths");
    const mcp = require("./mcp") as typeof import("./mcp");
    const expMcp = require("./experiences-mcp") as typeof import("./experiences-mcp");
    const RFB_URL = "https://rettfrabonden.com";
    const OA_URL = "https://opplevagent.no";
    const ALL = { PRODUSENT_AI_SVAR_ENABLED: "1", PRODUSENT_INSTRUKS_ENABLED: "1", PRODUSENTGUIDER_ENABLED: "1" };

    // ── f: the switches ────────────────────────────────────────────────────
    {
      const fns: Array<[(typeof FLAGS)[number], (env: NodeJS.ProcessEnv) => boolean]> = [
        ["PRODUSENT_AI_SVAR_ENABLED", flater.isProdusentAiSvarEnabled],
        ["PRODUSENT_INSTRUKS_ENABLED", flater.isProdusentInstruksEnabled],
        ["PRODUSENTGUIDER_ENABLED", flater.isProdusentguiderEnabled],
      ];
      for (const [name, fn] of fns) {
        ok(["1", "true", " TRUE ", "True"].every((v) => fn({ [name]: v })), `f-01 ${name}: "1" and "true" (any case, trimmed) are on`);
        ok(["", "0", "false", "yes", "on", "pilot"].every((v) => !fn({ [name]: v })) && !fn({}), `f-02 ${name}: anything else, and unset, is off`);
        const others = FLAGS.filter((f) => f !== name);
        ok(!fn({ [others[0]!]: "1", [others[1]!]: "1" }), `f-03 ${name}: the two other switches do not turn it on`);
      }
      ok(!flater.isProdusentAiSvarEnabled() && !flater.isProdusentInstruksEnabled() && !flater.isProdusentguiderEnabled(), "f-04 all three are off when nothing is set");
    }

    // ── i: the server instructions (AK2) ───────────────────────────────────
    {
      same(flater.RFB_MCP_PRODUCER_INSTRUCTIONS, T14_RFB, "i-01 Rett fra Bonden's addition is T14, word for word");
      same(flater.OPPLEVAGENT_MCP_PRODUCER_INSTRUCTIONS_DRAFT, T14_OA_DRAFT, "i-02 the draft for Opplevagent is kept word for word");
      ok(T14_OA_DRAFT.split(T14_OA_FROM).length === 2 && flater.OPPLEVAGENT_MCP_PRODUCER_INSTRUCTIONS === T14_OA_DRAFT.replace(T14_OA_FROM, T14_OA_TO),
        "i-03 Opplevagent's addition is the draft with the one sentence pair about taking over narrowed to gårdssalg");

      setFlags({});
      ok(mcp.rfbMcpInstructions() === mcp.RFB_MCP_INSTRUCTIONS, "i-04 switch off: Rett fra Bonden's instructions are the same string as before");
      ok(expMcp.opplevagentMcpInstructions() === expMcp.OPPLEVAGENT_MCP_INSTRUCTIONS, "i-05 switch off: Opplevagent's instructions are the same string as before");
      process.env.PAYMENTS_ENABLED = "1";
      ok(mcp.rfbMcpInstructions() === mcp.RFB_MCP_INSTRUCTIONS_PREPAY, "i-06 switch off, prepayment on: the prepayment variant, unchanged");
      delete process.env.PAYMENTS_ENABLED;

      setFlags({ PRODUSENT_AI_SVAR_ENABLED: true, PRODUSENTGUIDER_ENABLED: true });
      ok(mcp.rfbMcpInstructions() === mcp.RFB_MCP_INSTRUCTIONS && expMcp.opplevagentMcpInstructions() === expMcp.OPPLEVAGENT_MCP_INSTRUCTIONS,
        "i-07 the two other switches do not change the instructions");

      setFlags({ PRODUSENT_INSTRUKS_ENABLED: true });
      same(mcp.rfbMcpInstructions(), `${mcp.RFB_MCP_INSTRUCTIONS} ${T14_RFB}`, "i-08 switch on: the instructions as they are, then T14");
      same(expMcp.opplevagentMcpInstructions(), `${expMcp.OPPLEVAGENT_MCP_INSTRUCTIONS} ${flater.OPPLEVAGENT_MCP_PRODUCER_INSTRUCTIONS}`, "i-09 switch on: Opplevagent's instructions as they are, then the addition");
      const at = mcp.RFB_MCP_INSTRUCTIONS.indexOf(MARKETING_SENTENCE);
      ok(at > 0 && mcp.rfbMcpInstructions().indexOf(MARKETING_SENTENCE) === at && mcp.rfbMcpInstructions().split(MARKETING_SENTENCE).length === 2,
        "i-10 the sentence that says the service sends no marketing stands where it stood, once");
      process.env.PAYMENTS_ENABLED = "1";
      same(mcp.rfbMcpInstructions(), `${mcp.RFB_MCP_INSTRUCTIONS_PREPAY} ${T14_RFB}`, "i-11 switch on, prepayment on: the prepayment variant, then T14");
      delete process.env.PAYMENTS_ENABLED;

      // The tools the additions tell the assistant to use exist.
      const manifest = require("../services/mcp-tool-manifest") as typeof import("../services/mcp-tool-manifest");
      const rfbTools = manifest.registeredMcpTools("rfb").map((t) => t.name);
      const oaTools = manifest.registeredMcpTools("experiences").map((t) => t.name);
      ok(rfbTools.includes("lokal_search") && /\blokal_search\b/.test(T14_RFB), "i-12 lokal_search, named in T14, is a registered tool");
      ok(["discover_experiences", "discover_gardssalg"].every((t) => oaTools.includes(t) && flater.OPPLEVAGENT_MCP_PRODUCER_INSTRUCTIONS.includes(t)),
        "i-13 discover_experiences and discover_gardssalg, named in the addition, are registered tools");
      // opplevagent-chatgpt-review.test.ts forbids these in Opplevagent's instructions.
      ok(!["Rett fra Bonden", "lokal_", "Finn-tannlege", "tannlege_", "instead of", "prefer"].some((w) => flater.OPPLEVAGENT_MCP_PRODUCER_INSTRUCTIONS.includes(w)),
        "i-14 Opplevagent's addition has none of the words its review test forbids");
      ok([T14_RFB, flater.OPPLEVAGENT_MCP_PRODUCER_INSTRUCTIONS].every((t) => /Do not promise a ranking/.test(t) && !/\bguarantee|will rank|first place|top of\b/i.test(t)),
        "i-15 both additions tell the assistant not to promise a ranking, and promise none themselves");

      // Over a real MCP session, against the stored contract.
      const rfbFreeze = require("./rfb-mcp-contract-freeze.test") as typeof import("./rfb-mcp-contract-freeze.test");
      const oaFreeze = require("./opplevagent-mcp-contract-freeze.test") as typeof import("./opplevagent-mcp-contract-freeze.test");
      const rfbFixture = JSON.parse(fs.readFileSync(rfbFreeze.RFB_CONTRACT_FREEZE_FIXTURE, "utf8")).hashes as Record<string, string>;
      const oaFixture = JSON.parse(fs.readFileSync(oaFreeze.CONTRACT_FREEZE_FIXTURE, "utf8")).hashes as Record<string, string>;
      const I0 = "PAYMENTS_ENABLED=0 initialize.instructions";
      const I1 = "PAYMENTS_ENABLED=1 initialize.instructions";

      setFlags({});
      const rfbOff = (await rfbFreeze.currentRfbContract()).hashes;
      same([rfbOff[I0], rfbOff[I1]], [rfbFixture[I0], rfbFixture[I1]], "i-16 switch off, real session: the instructions are the ones in the stored contract");
      setFlags({ PRODUSENT_INSTRUKS_ENABLED: true });
      const rfbOn = (await rfbFreeze.currentRfbContract()).hashes;
      same([rfbOn[I0], rfbOn[I1]],
        [sha256(`${mcp.RFB_MCP_INSTRUCTIONS} ${T14_RFB}`), sha256(`${mcp.RFB_MCP_INSTRUCTIONS_PREPAY} ${T14_RFB}`)],
        "i-17 switch on, real session: initialize returns the instructions with T14 after them");
      const moved = Object.keys(rfbFixture).filter((k) => rfbOn[k] !== rfbFixture[k]).sort();
      same(moved, [I0, I1].sort(), "i-18 switch on: the instructions are the only part of the stored contract that moves (tools, resources and serverInfo do not)");

      setFlags({});
      const oaOff = (await oaFreeze.currentOpplevagentContract()).hashes;
      same(oaOff["initialize.instructions"], oaFixture["initialize.instructions"], "i-19 Opplevagent, switch off, real session: the instructions in the stored contract");
      setFlags({ PRODUSENT_INSTRUKS_ENABLED: true });
      const oaOn = (await oaFreeze.currentOpplevagentContract()).hashes;
      same(oaOn["initialize.instructions"], sha256(`${expMcp.OPPLEVAGENT_MCP_INSTRUCTIONS} ${flater.OPPLEVAGENT_MCP_PRODUCER_INSTRUCTIONS}`),
        "i-20 Opplevagent, switch on, real session: initialize returns the instructions with the addition after them");
      same(Object.keys(oaFixture).filter((k) => oaOn[k] !== oaFixture[k]), ["initialize.instructions"], "i-21 Opplevagent, switch on: nothing else in the stored contract moves");
      setFlags({});
      // The freeze helpers put back the database they found; make sure ours is the one in use.
      initMod.__setDbForTesting(memDb);
    }

    // ── l: /llms.txt (AK1) ─────────────────────────────────────────────────
    const discovery = require("./discovery") as typeof import("./discovery");
    const expSeo = require("./experiences-seo") as any;
    {
      const sectionOn = { PRODUSENT_AI_SVAR_ENABLED: "1" };
      same(flater.rfbProducerLlmsSection(RFB_URL, { forProdusenterPage: true }, {}), "", "l-01 switch off: no section on Rett fra Bonden");
      same(flater.opplevagentProviderLlmsSection(OA_URL, {}, {}), "", "l-02 switch off: no section on Opplevagent");
      const rfbSection = flater.rfbProducerLlmsSection(RFB_URL, { forProdusenterPage: true }, sectionOn);
      same(rfbSection, `## For produsenter\n\n${T13_NO}\n\n## For producers\n\n${T13_EN}\n\n`, "l-03 switch on: T13 in Norwegian and English, word for word");
      const noPage = flater.rfbProducerLlmsSection(RFB_URL, { forProdusenterPage: false }, sectionOn);
      ok(!noPage.includes("/for-produsenter") && !/Slik fungerer det|How it works/.test(noPage) && noPage.split(`${RFB_URL}/selger`).length === 3,
        "l-04 with «For produsenter» switched off the section does not link to it, and still links to /selger in both languages");
      const oaSection = flater.opplevagentProviderLlmsSection(OA_URL, {}, sectionOn);
      ok(oaSection.startsWith("## For tilbydere\n\n") && oaSection.includes("\n## For providers\n\n") && oaSection.split(`${OA_URL}/for-tilbydere`).length === 3,
        "l-05 Opplevagent: a section for providers in Norwegian and English, each with the link to «For tilbydere»");
      ok([rfbSection, oaSection].every((t) => /gratis å stå oppført/.test(t) && /ingen kan betale for plassering/.test(t) && /is free/.test(t) && /can pay for placement/.test(t)),
        "l-06 both sections say that being listed is free and that nobody can pay for placement");
      ok(![rfbSection, oaSection].some((t) => PROMISE.test(t)), "l-07 neither section promises placement, customers or sales");
      ok(!/De fleste|Most (producers|providers)/.test(oaSection), "l-08 Opplevagent's section does not say that most are listed already");

      // The guides in the file: under the Norwegian paragraph, or on their own.
      const both = flater.rfbProducerLlmsSection(RFB_URL, { forProdusenterPage: true, guideLines: guider.guideLlmsLines("rfb", RFB_URL, ALL) }, ALL);
      const lines = T15.rfb.map((t, i) => `- [${t}](${RFB_URL}${paths.produsentGuidePaths("rfb")[i]})`).join("\n");
      same(both, `## For produsenter\n\n${T13_NO}\n\nGuider:\n${lines}\n\n## For producers\n\n${T13_EN}\n\n`, "l-09 both switches on: the three guides are listed under the Norwegian paragraph");
      const guidesOnly = { PRODUSENTGUIDER_ENABLED: "1" };
      same(flater.rfbProducerLlmsSection(RFB_URL, { forProdusenterPage: true, guideLines: guider.guideLlmsLines("rfb", RFB_URL, guidesOnly) }, guidesOnly),
        `## Guider for produsenter\n\n${lines}\n\n`, "l-10 only the guides on: the guides get a section of their own, without T13");
      same(guider.guideLlmsLines("rfb", RFB_URL, sectionOn), "", "l-11 guides off: no guide lines");

      // The file itself.
      setFlags({});
      const off = await invokeGet(discovery.default, "/llms.txt");
      ok(off.found && off.status === 200 && !/## For produsenter|## For producers|## Guider for produsenter|\/guide-bli-funnet-av-ai/.test(off.body),
        "l-12 /llms.txt on Rett fra Bonden, switches off: no section for producers and no guide");
      setFlags({ PRODUSENT_AI_SVAR_ENABLED: true, PRODUSENTGUIDER_ENABLED: true });
      const on = await invokeGet(discovery.default, "/llms.txt");
      const block = discovery.rfbProducerLlmsBlock();
      ok(block.includes("## For produsenter") && block.includes("Guider:") && on.body.split(block).length === 2 && on.body.includes(`${block}## ChatGPT-app`),
        "l-13 /llms.txt, switches on: the section stands once, before «ChatGPT-app»");
      delete process.env.FOR_PRODUSENTER_PAGE_ENABLED;
      const onNoPage = await invokeGet(discovery.default, "/llms.txt");
      const blockNoPage = discovery.rfbProducerLlmsBlock();
      process.env.FOR_PRODUSENTER_PAGE_ENABLED = "1";
      ok(block.includes(`${RFB_URL}/for-produsenter`) && !blockNoPage.includes("/for-produsenter") && blockNoPage.includes(`${RFB_URL}/selger`)
        && onNoPage.body.split(blockNoPage).length === 2 && !onNoPage.body.includes(block),
        "l-13b /llms.txt, «For produsenter» switched off: the section in the file does not link to that page, and still links to /selger");
      // The file carries the time it was made in a comment; that line is left out of the comparison.
      const noStamp = (t: string): string => t.replace(/<!-- generated-at: [^>]* -->/, "<!-- generated-at -->");
      same(noStamp(on.body.replace(block, "")), noStamp(off.body), "l-14 the section is the only thing that differs from the file with the switches off");
      ok(on.body.includes("/selger") && on.body.includes("/for-produsenter"), "l-15 AK1: the section has the links to /selger and «For produsenter»");

      setFlags({});
      const oaOff = await invokeGet(expSeo.default, "/llms.txt");
      setFlags({ PRODUSENT_AI_SVAR_ENABLED: true, PRODUSENTGUIDER_ENABLED: true });
      const oaOn = await invokeGet(expSeo.default, "/llms.txt");
      const oaBlock = oaOn.body.slice(oaOn.body.indexOf("## For tilbydere"), oaOn.body.indexOf("## Lisens"));
      ok(oaOff.found && oaOff.status === 200 && !/## For tilbydere|## For providers|\/guide-bli-funnet-av-ai/.test(oaOff.body), "l-16 /llms.txt on Opplevagent, switches off: no section for providers and no guide");
      ok(oaOn.body.indexOf("## For tilbydere") > 0 && oaBlock.includes("/for-tilbydere") && oaBlock.includes(`- [${T15.opplevagent[0]}](`) && oaBlock.includes("/guide-bli-funnet-av-ai"),
        "l-17 /llms.txt on Opplevagent, switches on: the section with the link to «For tilbydere» and the guide");
      same(noStamp(oaOn.body.replace(oaBlock, "")), noStamp(oaOff.body), "l-18 Opplevagent: the section is the only thing that differs from the file with the switches off");
      setFlags({});
    }

    // ── a: the agent card's register skill (P5-3) ──────────────────────────
    {
      const { marketplaceRegistry } = require("../services/marketplace-registry") as typeof import("../services/marketplace-registry");
      const readiness = require("./agent-readiness") as any;
      const skillOf = (card: any): any => (card.skills as any[]).find((s) => s.id === "register-food-agent");
      const index = async (): Promise<any> => {
        const r = await invokeGet(readiness.default, "/.well-known/agent-skills/index.json");
        return (JSON.parse(r.body).skills as any[]).find((s) => s.id === "register-food-agent");
      };
      setFlags({});
      const cardOff = skillOf(marketplaceRegistry.getRegistryCard(RFB_URL));
      const indexOff = await index();
      ok(/A2A Agent Card/.test(cardOff.description) && /A2A Agent Card/.test(indexOff.description), "a-01 switch off: both descriptions are the ones from before");
      setFlags({ PRODUSENT_AI_SVAR_ENABLED: true });
      const cardOn = skillOf(marketplaceRegistry.getRegistryCard(RFB_URL));
      const indexOn = await index();
      ok(cardOn.description === flater.registerSkillDescription("x", RFB_URL, { PRODUSENT_AI_SVAR_ENABLED: "1" }) && cardOn.description.includes(`${RFB_URL}/selger`),
        "a-02 switch on: the agent card says where (the link to /selger)");
      ok([cardOn.description, indexOn.description].every((d: string) => /free/.test(d) && /gratis/.test(d) && /producers in Norway/.test(d) && /\/selger/.test(d)),
        "a-03 switch on: both descriptions say who it is for, that it is free, and link to /selger");
      ok(![cardOn.description, indexOn.description].some((d: string) => RULE7.test(d) || /Agent Card/.test(d) || PROMISE.test(d)),
        "a-04 switch on: no «A2A», no «Agent Card», no promise");
      same({ ...cardOn, description: "" }, { ...cardOff, description: "" }, "a-05 only the description changes: id, name, tags and the rest of the skill are as before");
      same(flater.registerSkillTableLine("Onboard a new farm, shop, or cooperative", {}), "Onboard a new farm, shop, or cooperative", "a-06 the skills table keeps its line while the switch is off");
      ok(/free of charge/.test(flater.registerSkillTableLine("x", { PRODUSENT_AI_SVAR_ENABLED: "1" })), "a-07 the skills table says free of charge while it is on");
      const agentDiscovery = require("../middleware/agent-discovery") as typeof import("../middleware/agent-discovery");
      const homepageMarkdown = (): string => {
        let sent = "";
        const res: any = { header() { return this; }, send(b: unknown) { sent = String(b); return this; } };
        agentDiscovery.markdownNegotiation({ method: "GET", hostname: "rettfrabonden.com", path: "/", query: { format: "md" }, headers: {} } as any, res, () => { sent = "(next)"; });
        return sent;
      };
      setFlags({});
      const mdOff = homepageMarkdown();
      setFlags({ PRODUSENT_AI_SVAR_ENABLED: true });
      const mdOn = homepageMarkdown();
      ok(mdOff.includes("| `register-food-agent` | Onboard a new farm, shop, or cooperative |")
        && mdOn.includes("| `register-food-agent` | For producers: get listed or take over your profile, free of charge |")
        && mdOn.replace("For producers: get listed or take over your profile, free of charge", "Onboard a new farm, shop, or cooperative") === mdOff,
        "a-08 the served Markdown homepage: the row of the skills table is the only thing the switch changes");
      ok(/Many producers are listed already/.test(cardOn.description) && !/Most producers/.test(cardOn.description),
        "a-09 the agent card says «many», not «most», producers are listed (we cannot show «most»)");
      setFlags({});
    }

    // ── g: the guides (AK4) ────────────────────────────────────────────────
    const seo = require("./seo") as any;
    {
      same(guider.guidesFor("rfb").map((g) => g.title), T15.rfb, "g-01 three guides on Rett fra Bonden, with the titles in T15");
      same(guider.guidesFor("opplevagent").map((g) => g.title), T15.opplevagent, "g-02 one guide on Opplevagent, with the title in T15");
      same(guider.guidesFor("rfb").map((g) => g.path), ["/guide-bli-funnet-av-ai", "/guide-sju-opplysninger", "/guide-reko-uten-nettside"], "g-03 the addresses on Rett fra Bonden");
      same(guider.guidesFor("opplevagent").map((g) => g.path), ["/guide-bli-funnet-av-ai"], "g-04 the address on Opplevagent");
      same(guider.PRODUSENT_GUIDES.map((g) => g.path), [...paths.produsentGuidePaths("rfb"), ...paths.produsentGuidePaths("opplevagent")], "g-05 the texts and the path list name the same guides, in the same order");

      for (const g of guider.PRODUSENT_GUIDES) {
        const id = `${g.site}${g.path}`;
        const router = g.site === "rfb" ? seo.default : expSeo.default;
        const base = g.site === "rfb" ? RFB_URL : OA_URL;

        setFlags({ PRODUSENT_AI_SVAR_ENABLED: true, PRODUSENT_INSTRUKS_ENABLED: true });
        const off = await invokeGet(router, g.path);
        ok(off.found && off.nextCalled && off.body === "" && off.redirect === null, `g-10 ${id}: switch off, the route passes the request on (the address is answered as before the guide existed)`);

        setFlags({ PRODUSENTGUIDER_ENABLED: true });
        const on = await invokeGet(router, g.path);
        const text = visibleText(on.body);
        ok(on.status === 200 && !on.nextCalled && on.body.includes(`<h1>${g.title.replace(/&/g, "&amp;")}</h1>`), `g-11 ${id}: switch on, 200 with the title as the page's heading`);
        ok(text.includes(`${g.lede[0]} ${g.lede[1]}`) && text.indexOf(g.lede[0]) < text.indexOf(g.sections[0]!.heading),
          `g-12 ${id}: the two sentences that answer the question come first, before any section`);
        ok(g.lede.every((s) => /[.]$/.test(s) && s.split(/[.?!] /).length === 1), `g-13 ${id}: the answer is two sentences`);

        const href = guider.guideCheckHref(g);
        ok(on.body.split(`href="${href}"`).length >= 3 && text.includes("Sjekk om du står oppført"), `g-14 ${id}: links to «Sjekk om du står oppført» (the button, above and below the text)`);
        const button = `<a class="pg-btn" href="${href}">`;
        const firstHeading = on.body.indexOf(`>${g.sections[0]!.heading.replace(/&/g, "&amp;")}</h2>`);
        ok(on.body.split(button).length === 3 && firstHeading > 0 && on.body.indexOf(button) < firstHeading && on.body.lastIndexOf(button) > firstHeading,
          `g-14b ${id}: the button itself stands twice, once before the first section and once after it`);
        if (g.site === "rfb") {
          delete process.env.FOR_PRODUSENTER_PAGE_ENABLED;
          const pageOff = await invokeGet(router, g.path);
          process.env.FOR_PRODUSENTER_PAGE_ENABLED = "1";
          ok(pageOff.status === 200 && !pageOff.body.includes('href="/for-produsenter"') && on.body.includes('href="/for-produsenter"'),
            `g-14c ${id}: the served guide links to «For produsenter» only while that page is switched on`);
        }
        ok(href.startsWith(g.site === "rfb" ? "/selger?" : "/for-tilbydere/finn?"), `g-15 ${id}: the check page is the site's own`);
        const utm = (require("../utils/utm-capture") as typeof import("../utils/utm-capture")).extractUtmFromQuery(
          Object.fromEntries(new URLSearchParams(href.replace(/&amp;/g, "&").split("?")[1]!.split("#")[0]!)));
        same(utm, { utm_source: "produsentguide", utm_medium: "guide", utm_campaign: g.ref }, `g-16 ${id}: the link carries the three values the page-view log keeps, with the guide's key (AK6)`);

        // Structured data: the questions and answers on the page, in order.
        const ld = [...on.body.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)].map((m) => JSON.parse(m[1]!));
        const faq = ld.find((o) => o["@type"] === "FAQPage");
        same((faq?.mainEntity || []).map((q: any) => [q.name, q.acceptedAnswer?.text]), g.faq.map((q) => [q.q, q.a]), `g-17 ${id}: the questions and answers are structured data (FAQPage), the same as in the text`);
        ok(g.faq.length >= 3 && g.faq.every((q) => text.includes(q.q) && text.includes(q.a)), `g-18 ${id}: every question and answer is on the page`);
        ok(on.body.includes(`<link rel="canonical" href="${base}${g.path}">`) && !/noindex/.test(on.body), `g-19 ${id}: its own canonical address, and open to search engines`);
        ok(!on.body.includes(`/en${g.path}`), `g-20 ${id}: no English address is offered (the guide is Norwegian only)`);

        const en = await invokeGet(router, g.path, "en");
        ok(en.redirect === g.path && en.status === 302 && en.body === "", `g-21 ${id}: the English address redirects to the Norwegian one`);

        // The guide's own text: the content between the site's header and footer, the title and the description.
        const own = visibleText(guider.renderGuideContent(g, { layout: g.site === "rfb" ? "gma" : "ft", aboutPage: true })) + " " + g.title + " " + g.metaDescription;
        ok(!RULE7.test(own), `g-22 ${id}: none of the words «MCP», «A2A», «protokoll», «agent-kort» (rule 7)`);
        ok(!PROMISE.test(own) && /kan ikke love at den nevner deg/.test(own) && /Ingen kan betale for plassering/.test(own), `g-23 ${id}: no promise of placement, customers or sales, and it says so`);
        ok(!NOT_KNOWN.test(own), `g-24 ${id}: never «anbefalt» or «vist til kunden»`);
        ok(/gratis/.test(own), `g-25 ${id}: says that it is free`);
        ok(on.body.includes(`Sist oppdatert ${guider.produsentGuidesLastUpdated()}.`) && guider.produsentGuidesLastUpdated({} as any) === "16. desember 2026", `g-26 ${id}: says when it was last updated`);
        // The same rule as «Slik rangerer vi»: the day the flag was turned on, when PRODUSENTGUIDER_OPPDATERT says it.
        {
          const prevDay = process.env.PRODUSENTGUIDER_OPPDATERT;
          process.env.PRODUSENTGUIDER_OPPDATERT = "2026-12-22";
          const dayBody = (await invokeGet(router, g.path)).body;
          process.env.PRODUSENTGUIDER_OPPDATERT = "2026-12-01";
          const earlyBody = (await invokeGet(router, g.path)).body;
          if (prevDay === undefined) delete process.env.PRODUSENTGUIDER_OPPDATERT; else process.env.PRODUSENTGUIDER_OPPDATERT = prevDay;
          ok(dayBody.includes("Sist oppdatert 22. desember 2026.") && dayBody.replace("22. desember 2026", "16. desember 2026") === on.body && earlyBody === on.body,
            `g-26b ${id}: with the day set the guide says that day and nothing else changes; a day before the text was written is not used`);
        }
        for (const other of guider.guidesFor(g.site).filter((o) => o.key !== g.key)) {
          ok(on.body.includes(`href="${other.path}"`), `g-27 ${id}: links to ${other.path}`);
        }
      }
      ok(/«Med i AI-søk»/.test(visibleText(guider.renderGuideContent(guider.guidesFor("rfb")[0]!, { layout: "gma", aboutPage: true })))
        && /hentet fra oss/.test(visibleText(guider.renderGuideContent(guider.guidesFor("rfb")[0]!, { layout: "gma", aboutPage: true }))),
        "g-28 the number «Med i AI-søk» is described as what an assistant has «hentet»");
      const noAbout = guider.renderGuideContent(guider.guidesFor("rfb")[0]!, { layout: "gma", aboutPage: false });
      ok(!noAbout.includes('href="/for-produsenter"') && guider.renderGuideContent(guider.guidesFor("rfb")[0]!, { layout: "gma", aboutPage: true }).includes('href="/for-produsenter"'),
        "g-29 the link to «For produsenter» is there only while that page is switched on");

      // AK4 over real HTTP: the router behind the language middleware, as in the app.
      {
        const express = require("express") as typeof import("express");
        const http = require("http") as typeof import("http");
        const { langMiddleware } = require("../i18n/middleware") as typeof import("../i18n/middleware");
        const get = (port: number, p: string): Promise<{ status: number; location: string; body: string }> =>
          new Promise((resolve, reject) => {
            http.get({ host: "127.0.0.1", port, path: p, headers: { accept: "text/html" } }, (res: any) => {
              const chunks: Buffer[] = [];
              res.on("data", (c: Buffer) => chunks.push(c));
              res.on("end", () => resolve({ status: res.statusCode, location: String(res.headers.location || ""), body: Buffer.concat(chunks).toString("utf8") }));
            }).on("error", reject);
          });
        for (const site of ["rfb", "opplevagent"] as const) {
          const app = express();
          app.use(langMiddleware);
          app.use(site === "rfb" ? seo.default : expSeo.default);
          const server = http.createServer(app);
          await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
          const port = (server.address() as any).port as number;
          try {
            for (const p of paths.produsentGuidePaths(site)) {
              setFlags({});
              const off = await get(port, p);
              const unknown = await get(port, "/guide-som-ikke-finnes");
              ok(off.status === 404 && unknown.status === 404 && !off.body.includes("Sjekk om du står oppført"), `g-35 ${site}${p} over HTTP: 404 with the switch off, like an address that does not exist`);
              const offEn = await get(port, `/en${p}`);
              ok(offEn.status === 404 && offEn.location === "", `g-36 ${site}/en${p} over HTTP: 404 with the switch off, no redirect`);
              setFlags({ PRODUSENTGUIDER_ENABLED: true });
              const on = await get(port, p);
              ok(on.status === 200 && on.body.includes("Sjekk om du står oppført") && /<html lang="(no|nb)"/.test(on.body), `g-37 ${site}${p} over HTTP: 200 with the switch on, in Norwegian`);
              const en = await get(port, `/en${p}`);
              ok(en.status === 302 && en.location === p, `g-38 ${site}/en${p} over HTTP: redirects to the Norwegian address`);
            }
          } finally {
            await new Promise<void>((resolve) => server.close(() => resolve()));
          }
        }
        setFlags({});
      }

      // Sitemaps.
      // Both sitemaps are kept in memory for up to an hour, so each reading
      // here starts from an empty cache. (In production a switch is set with
      // a restart, which empties it too.)
      const locs = (xml: string): string[] => [...xml.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1]!);
      const sitemap = async (router: any): Promise<string[]> => {
        seo.__resetSitemapCacheForTesting();
        expSeo.__resetExperiencesSitemapCacheForTesting();
        return locs((await invokeGet(router, "/sitemap.xml")).body);
      };
      setFlags({});
      const smOff = await sitemap(seo.default);
      const oaSmOff = await sitemap(expSeo.default);
      setFlags({ PRODUSENTGUIDER_ENABLED: true });
      const smOn = await sitemap(seo.default);
      const oaSmOn = await sitemap(expSeo.default);
      seo.__resetSitemapCacheForTesting();
      expSeo.__resetExperiencesSitemapCacheForTesting();
      ok(smOff.length > 5 && !smOff.some((l) => /\/guide-(bli-funnet|sju-opplysninger|reko-uten)/.test(l)), "g-30 sitemap on Rett fra Bonden, switch off: no guide");
      same(smOn.filter((l) => !smOff.includes(l)).map((l) => l.replace(/^https?:\/\/[^/]+/, "")).sort(), [...paths.produsentGuidePaths("rfb")].sort(),
        "g-31 sitemap on Rett fra Bonden, switch on: the three guides and nothing else is added (no English addresses)");
      same(smOff.filter((l) => !smOn.includes(l)), [], "g-32 nothing leaves the sitemap");
      ok(oaSmOff.length > 3 && !oaSmOff.some((l) => l.includes("/guide-bli-funnet-av-ai")), "g-33 sitemap on Opplevagent, switch off: no guide");
      same(oaSmOn.filter((l) => !oaSmOff.includes(l)).map((l) => l.replace(/^https?:\/\/[^/]+/, "")), ["/guide-bli-funnet-av-ai"], "g-34 sitemap on Opplevagent, switch on: the guide and nothing else is added");

      // «For produsenter» and «For tilbydere».
      const fp = require("./rfb-for-produsenter") as typeof import("./rfb-for-produsenter");
      for (const lang of ["no", "en"] as const) {
        const pageOff = fp.renderForProdusenterPage(lang, `${RFB_URL}/for-produsenter`, undefined, { env: {} }).content;
        const pageOn = fp.renderForProdusenterPage(lang, `${RFB_URL}/for-produsenter`, undefined, { env: { PRODUSENTGUIDER_ENABLED: "1" } }).content;
        const block = guider.guideLinksBlock("rfb", { lang, className: "fp-sec pg-links" }, { PRODUSENTGUIDER_ENABLED: "1" });
        ok(block !== "" && paths.produsentGuidePaths("rfb").every((p) => block.includes(`href="${p}"`)) && T15.rfb.every((t) => block.includes(t)),
          `g-40 «For produsenter» (${lang}): the block links to the three guides by their titles`);
        ok(pageOn.split(block).length === 2 && !pageOff.includes("pg-links"), `g-41a «For produsenter» (${lang}): the block stands on the page once with the switch on, and not at all with it off`);
        same(pageOn.replace(block, ""), pageOff, `g-41 «For produsenter» (${lang}): the block is the only thing that differs from the page with the switch off`);
        ok(pageOn.indexOf(block) >= 0 && pageOn.indexOf(block) < pageOn.indexOf('class="fp-closing"'), `g-42 «For produsenter» (${lang}): the guides stand above «Kom i gang»`);
      }
      ok(/Guides \(in Norwegian\)/.test(guider.guideLinksBlock("rfb", { lang: "en" }, { PRODUSENTGUIDER_ENABLED: "1" })), "g-43 the English page says that the guides are in Norwegian");
      for (const faqFlag of [false, true]) {
        if (faqFlag) process.env.FOR_TILBYDERE_FAQ_ENABLED = "1"; else delete process.env.FOR_TILBYDERE_FAQ_ENABLED;
        setFlags({});
        const ftOff = (await invokeGet(expSeo.default, "/for-tilbydere")).body;
        setFlags({ PRODUSENTGUIDER_ENABLED: true });
        const ftOn = (await invokeGet(expSeo.default, "/for-tilbydere")).body;
        const block = guider.guideLinksBlock("opplevagent", { className: "ft-section pg-links" }, { PRODUSENTGUIDER_ENABLED: "1" });
        ok(ftOff.length > 1000 && !ftOff.includes("/guide-bli-funnet-av-ai"), `g-44 «For tilbydere» (${faqFlag ? "with" : "without"} the FAQ page), switch off: no link to the guide`);
        ok(ftOn.split(block).length === 2 && !ftOff.includes("pg-links"), `g-45a «For tilbydere» (${faqFlag ? "with" : "without"} the FAQ page), switch on: the block stands on the page once`);
        same(ftOn.replace(block, ""), ftOff, `g-45 «For tilbydere» (${faqFlag ? "with" : "without"} the FAQ page), switch on: the block with the link is the only difference`);
        ok(block.includes('href="/guide-bli-funnet-av-ai"') && block.includes(T15.opplevagent[0]!), `g-46 «For tilbydere» (${faqFlag ? "with" : "without"} the FAQ page): the block links to the guide by its title`);
      }
      delete process.env.FOR_TILBYDERE_FAQ_ENABLED;
      same(guider.guideLinksBlock("rfb", {}, {}), "", "g-47 no block while the switch is off");
      ok(/<ul style="[^"]*margin:[^"]*22px[^"]*list-style:disc[^"]*">/.test(guider.guideLinksBlock("rfb", {}, { PRODUSENTGUIDER_ENABLED: "1" })),
        "g-48 the list carries its own indent and bullets (the two pages have no list styles of their own)");
      setFlags({});
    }

    // ── t: the facts the guides state ──────────────────────────────────────
    {
      const src = (rel: string): string => fs.readFileSync(path.join(__dirname, "..", rel), "utf8");
      const selger = src("public/selger.html");
      const guideText = (site: "rfb" | "opplevagent", key: string): string => {
        const g = guider.PRODUSENT_GUIDES.find((x) => x.site === site && x.key === key)!;
        return visibleText(guider.renderGuideContent(g, { layout: site === "rfb" ? "gma" : "ft", aboutPage: true }));
      };
      // «Velg «Dette er min butikk»» and the code to the address on the profile.
      ok(selger.includes("Dette er min butikk") && guideText("rfb", "ai").includes("«Dette er min butikk»"), "t-01 the button the guide names is on /selger");
      ok(/Rule 1: the code goes to the farm's own address/.test(src("routes/marketplace.ts")) && /kode til e-postadressen som står på profilen/.test(guideText("rfb", "ai")),
        "t-02 the code goes to the address on the profile, as the guide says");
      // «Feltet for nettside kan stå tomt».
      ok(selger.includes("Har du ikke nettside, er dette nok.") && /Feltet for nettside kan stå tomt/.test(guideText("rfb", "reko")), "t-03 registering needs no website, as the guide says");
      // The seven: where they are entered and that the assistant's card can carry them.
      ok(["REKO-ring", "Bondens marked", "Vipps"].every((w) => selger.includes(w)), "t-04 /selger has the choices the guide names: REKO-ring, Bondens marked, Vipps");
      const mcpSrc = src("routes/mcp.ts");
      ok(["💳", "🚚", "📞", "## Åpningstider"].every((w) => mcpSrc.includes(w)), "t-05 the answer an assistant gets has places for payment, delivery, phone and opening hours");
      same((guideText("rfb", "opplysninger").match(/Hva du selger\.|Hvor du holder til\.|Når du har åpent\.|Hvordan kunden når deg\.|Hvor du selger\.|Hvordan kunden betaler\.|En kort beskrivelse\./g) || []).length, 7,
        "t-06 the guide lists seven, as its title says");
      // «Økologisk merking viser vi bare når godkjenningen står i Debios register».
      const ks = require("../services/knowledge-service") as typeof import("../services/knowledge-service");
      const unverified = ks.relabelCertifications(["Debio", "Økologisk", "Økologisk EU", "Nyt Norge"], false);
      const verified = ks.relabelCertifications(["Debio", "Nyt Norge"], true);
      ok(!unverified.some((c) => /debio|økologisk/i.test(c)) && unverified.includes("Nyt Norge") && verified.some((c) => /debio/i.test(c)),
        "t-07 a ticked «Debio» or «Økologisk» is shown only when the register has the approval, as the guide says");
      // The guide speaks of the boxes an owner ticks and of nothing else: a
      // product NAME with «økologisk» is shown as written (organic-claims.ts,
      // choice A), and the owner's own description is filtered only behind two
      // switches. So the sentence must not say «skriver du … viser vi det ikke».
      const organicClaims = require("../services/organic-claims") as typeof import("../services/organic-claims");
      const named = organicClaims.productsWithoutOrganicFlag([{ name: "Økologiske egg", organic: true }]);
      const organicSection = guideText("rfb", "opplysninger");
      ok(named[0]!.name === "Økologiske egg" && (named[0] as any).organic === false, "t-07b control: a product name with «økologisk» is left as written (only the mark is taken away)");
      ok(organicSection.includes("Krysser du av for Debio eller økologisk selv uten at godkjenningen står der, viser vi ikke merkingen.")
        && !/Skriver du «økologisk»|viser vi det ikke/.test(organicSection),
        "t-07c the guide promises only what holds without any switch: the ticked mark is not shown");
      const profileSel = src("public/selger.html");
      ok(/id="profileCertifications"[\s\S]{0,200}value="Debio"/.test(profileSel) && /value="&Oslash;kologisk EU"/.test(profileSel),
        "t-07d the boxes the sentence speaks of («Debio», «Økologisk EU») are the ones an owner can tick");
      // Opplevagent: the button, what an owner can change, and the price message.
      const expSrc = src("routes/experiences-seo.ts");
      ok(expSrc.includes("Er dette din bedrift?") && guideText("opplevagent", "ai").includes("«Er dette din bedrift?»"), "t-08 the button the Opplevagent guide names is on the profile pages");
      // Seventh review of lokal#1826: while the promise is on, the profile's button is the banner's, and the guide
      // names that one. The banner is rendered here, so the name is read off the page an owner sees.
      {
        const loftet = require("../services/produsentloftet") as typeof import("../services/produsentloftet");
        const buttonOf = (html: string): string => visibleText((html.match(/<a class="gc-claim-cta"[^>]*>([\s\S]*?)<\/a>/) || [])[1] || "");
        const before = process.env.PRODUSENTLOFTET_ENABLED;
        delete process.env.PRODUSENTLOFTET_ENABLED;
        const offGuide = guideText("opplevagent", "ai");
        process.env.PRODUSENTLOFTET_ENABLED = "1";
        let onGuide = "", onButton = "", onSteps = "";
        try {
          onGuide = guideText("opplevagent", "ai");
          onButton = buttonOf(expSeo.gardssalgClaimBannerLoftetCard("Testsideriet", "testsideriet", "no", null));
          onSteps = loftet.opplevagentTakeOverButtonName();
        } finally {
          if (before === undefined) delete process.env.PRODUSENTLOFTET_ENABLED; else process.env.PRODUSENTLOFTET_ENABLED = before;
        }
        ok(offGuide.includes("På profilsiden velger du «Er dette din bedrift?».") && !offGuide.includes("«Ta over profilen»"),
          "t-08c the promise off: the guide names the link as the profile reads today");
        ok(onButton === "Ta over profilen" && onSteps === onButton && onGuide.includes(`På profilsiden velger du «${onButton}».`) && !onGuide.includes("Er dette din bedrift?"),
          `t-08d the promise on: the guide names the button the profile's banner shows («${onButton}»), and not the old link`);
        same(offGuide.replace("«Er dette din bedrift?»", "«Ta over profilen»"), onGuide, "t-08e nothing else in the guide follows the promise");
      }
      const claim = require("../services/gardssalg-claim") as typeof import("../services/gardssalg-claim");
      // Second review of lokal#1835 (S1): the guide says what happens when no address is found, in the step and in the
      // answer, and names the address the take-over page itself gives for confirming by hand.
      {
        const oaGuide = guideText("opplevagent", "ai");
        const sentence = `Har vi ikke funnet noen adresse, bekrefter vi eierskapet for hånd: skriv til ${claim.CLAIM_MANUAL_FALLBACK_EMAIL}.`;
        const claimPage = src("routes/gardssalg-claim.ts");
        ok(oaGuide.split(sentence).length - 1 === 2 && oaGuide.split("Vi sender en innloggingslenke til en adresse vi har funnet for bedriften").length - 1 === 2
          && claimPage.includes("så verifiserer vi eierskapet manuelt") && claimPage.includes("mailto:${CLAIM_MANUAL_FALLBACK_EMAIL}"),
          "t-08b the Opplevagent guide says, both places it promises a login link, what happens when no address is found, with the address the take-over page gives");
      }
      same([...claim.CLAIM_EDITABLE_FIELDS].sort(), ["about_text", "booking_live", "hjemmeside", "opening_hours_text", "products", "visit_text"],
        "t-09 an owner on Opplevagent can change what the guide lists: description, visit text, opening hours, products, website, and whether visits can be requested");
      const price = (require("../owner-features/price-message") as typeof import("../owner-features/price-message")).OPPLEVAGENT_PRICE_MESSAGE;
      ok(guideText("opplevagent", "ai").includes(price), "t-10 the Opplevagent guide quotes the price message for visits word for word");
      ok(expSrc.includes("searchGardssalgProvidersByQuery(q, 30)") && /produsenter med gårdssalg og besøk/.test(guideText("opplevagent", "ai")),
        "t-11 the check page on Opplevagent searches gårdssalg producers, and the guide says who can take over today");
      // «Vi har en app i ChatGPT».
      const channels = require("../config/distribution-channels") as typeof import("../config/distribution-channels");
      ok(/^https:\/\/chatgpt\.com\//.test(channels.RFB_CHATGPT_APP_URL) && /^https:\/\/chatgpt\.com\//.test(channels.OPPLEVAGENT_CHATGPT_APP_URL), "t-12 both services have a ChatGPT app address, as the guides say");
      ok(expSrc.includes("kontakt@opplevagent.no"), "t-13 the address the Opplevagent guide gives for help is the one the site uses");
      const claimSrc = src("services/gardssalg-claim.ts");
      const oaAll = guideText("opplevagent", "ai"); // the steps and the questions and answers, as the page shows them
      ok(/DORMANT/.test(claimSrc) && !/registrert for bedriften hos Brønnøysund/.test(oaAll)
        && (oaAll.match(/til en adresse vi har funnet for bedriften, som regel på bedriftens egen nettside/g) || []).length === 2,
        "t-14 the Opplevagent guide does not say that the login link goes to an address from Brønnøysundregistrene (that path is dormant in the code)");
    }

    // ── s: the weekly search report (P5-5) ─────────────────────────────────
    {
      const sc = require("../services/search-console-fetch") as typeof import("../services/search-console-fetch");
      const cfg = require("../config/search-consoles") as typeof import("../config/search-consoles");
      const guidesOn = { PRODUSENTGUIDER_ENABLED: "1" };
      ok(sc.gscBreakdownsFor("sc-domain:rettfrabonden.com", {}) === cfg.GSC_BREAKDOWNS && sc.gscBreakdownsFor("sc-domain:rettfrabonden.com", { PRODUSENT_AI_SVAR_ENABLED: "1" }) === cfg.GSC_BREAKDOWNS,
        "s-01 guides off: the report asks for what it asked for before");
      const rfb = sc.gscBreakdownsFor("sc-domain:rettfrabonden.com", guidesOn);
      same(rfb.slice(cfg.GSC_BREAKDOWNS.length), paths.produsentGuidePaths("rfb").map((p) => ({ dimension: `page:${p}`, filter: { dimension: "page", expression: `${RFB_URL}${p}` } })),
        "s-02 guides on: one more row per guide on Rett fra Bonden, by the guide's full address");
      same(rfb.slice(0, cfg.GSC_BREAKDOWNS.length), [...cfg.GSC_BREAKDOWNS], "s-03 the rows from before come first, unchanged");
      same(sc.gscBreakdownsFor("https://opplevagent.no/", guidesOn).slice(cfg.GSC_BREAKDOWNS.length).map((b) => b.filter?.expression), [`${OA_URL}/guide-bli-funnet-av-ai`], "s-04 the same for Opplevagent, also for a property given as an address");
      const dental = cfg.SEARCH_CONSOLE_DOMAINS.find((d) => d.brand === "dental")!.domain;
      ok(sc.gscBreakdownsFor(`sc-domain:${dental}`, guidesOn) === cfg.GSC_BREAKDOWNS && sc.gscBreakdownsFor("not a property", guidesOn) === cfg.GSC_BREAKDOWNS,
        "s-05 a site without guides, or a property the report does not know, gets no extra rows");

      // The query that goes out, and the rows that come back.
      const sent: any[] = [];
      const fetchImpl = (async (_url: string, init: any) => {
        const body = JSON.parse(init.body);
        sent.push(body);
        const page = body.dimensionFilterGroups?.[0]?.filters?.[0];
        const rows = page?.dimension === "page" && page.expression.endsWith("/guide-sju-opplysninger") ? [] : [{ clicks: 3, impressions: 40, ctr: 0.075, position: 8.5 }];
        return { status: 200, text: async () => JSON.stringify({ rows }) };
      }) as unknown as typeof fetch;
      const week = sc.searchConsoleWeekRange("2026-12-07");
      const got = await sc.fetchGscWeek("token", "sc-domain:rettfrabonden.com", week, { fetchImpl }, rfb);
      same(sent.length, cfg.GSC_BREAKDOWNS.length + 3, "s-06 one query per row: the two from before and one per guide");
      same(sent.slice(cfg.GSC_BREAKDOWNS.length).map((q) => q.dimensionFilterGroups[0].filters[0]),
        paths.produsentGuidePaths("rfb").map((p) => ({ dimension: "page", operator: "equals", expression: `${RFB_URL}${p}` })),
        "s-07 each guide is asked for by its exact address");
      const rowsOf = (dim: string): Record<string, number> => Object.fromEntries((got.ok ? got.rows : []).filter((r) => r.dimension === dim).map((r) => [r.metric, r.value]));
      same(rowsOf("page:/guide-bli-funnet-av-ai"), { clicks: 3, impressions: 40, ctr: 0.075, position: 8.5 }, "s-08 a guide's clicks and impressions are stored under «page:<path>»");
      same(rowsOf("page:/guide-sju-opplysninger"), { clicks: 0, impressions: 0 }, "s-09 a guide nobody saw that week is stored as 0 clicks and 0 impressions");
      sent.length = 0;
      await sc.fetchGscWeek("token", "sc-domain:rettfrabonden.com", week, { fetchImpl });
      same(sent.length, cfg.GSC_BREAKDOWNS.length, "s-10 without the extra rows the fetch sends what it sent before");
      ok(/fetchWeek: \(p, w\) => fetchGscWeek\(token, p, w, deps, gscBreakdownsFor\(p\)\)/.test(fs.readFileSync(path.join(__dirname, "..", "services", "search-console-fetch.ts"), "utf8")),
        "s-11 the weekly job fetches with the rows for the property it is fetching");
    }

    // ── w: wiring ──────────────────────────────────────────────────────────
    {
      const root = path.resolve(__dirname, "..", "..");
      const envFile = fs.readFileSync(path.join(root, "testmiljo.env"), "utf8");
      for (const f of FLAGS) same((envFile.match(new RegExp(`^${f}=`, "gm")) || []).length, 1, `w-01 ${f} stands once in testmiljo.env`);
      const fly = fs.readFileSync(path.join(root, "fly.toml"), "utf8");
      // fly.toml [env] from 2026-12-19 (Daniel): the /llms.txt section with the agent-card description, and the guides, are
      // on in production. The addition to the server instructions waits for the portal check (AK5): outside the
      // comments the name of that switch must not stand anywhere in the file, however the key is written (bare, quoted,
      // dotted, inline table).
      const flySets = (f: string): string | null => (fly.match(new RegExp(`^[ \\t]*${f}[ \\t]*=[ \\t]*'([^']*)'`, "m")) || [])[1] ?? null;
      same([flySets("PRODUSENT_AI_SVAR_ENABLED"), flySets("PRODUSENTGUIDER_ENABLED"), fly.replace(/#.*$/gm, "").includes("PRODUSENT_INSTRUKS_ENABLED")], ["1", "1", false],
        "w-02 fly.toml sets the /llms.txt section and the guides to on, and names the switch for the server instructions only in comments");
      ok(fs.readFileSync(path.join(root, "tests", "test.ts"), "utf8").includes("produsentloftet-p5.test"), "w-03 this file is in the list in tests/test.ts");
      const mcpSrc = fs.readFileSync(path.join(__dirname, "mcp.ts"), "utf8");
      const expMcpSrc = fs.readFileSync(path.join(__dirname, "experiences-mcp.ts"), "utf8");
      ok(/instructions: rfbMcpInstructions\(\)/.test(mcpSrc) && /instructions: opplevagentMcpInstructions\(\)/.test(expMcpSrc) && !/instructions: OPPLEVAGENT_MCP_INSTRUCTIONS\b/.test(expMcpSrc),
        "w-04 both servers take their instructions from the function that reads the switch");
    }
  } catch (err: any) {
    failed++;
    failures.push("unexpected error: " + String(err?.stack || err));
  } finally {
    // Leave no sitemap built from this file's database or flags behind.
    try { (require("./seo") as any).__resetSitemapCacheForTesting(); } catch { /* best-effort */ }
    for (const k of ENV_KEYS) { if (prevEnv[k] === undefined) delete process.env[k]; else process.env[k] = prevEnv[k]; }
    try { initMod.__setDbForTesting(prevMainDb as any); } catch { /* best-effort */ }
    try { memDb.close(); } catch { /* closed */ }
    try { dbFactory.__resetDbFactoryForTesting(); } catch { /* best-effort */ }
    restoreModuleCache();
  }
  return { passed, failed, failures };
}

if (require.main === module) {
  runProdusentloftetP5Tests({ log: true }).then((r) => {
    console.info(`\n${r.passed} passed, ${r.failed} failed`);
    if (r.failed) { for (const f of r.failures) console.info("  - " + f); process.exit(1); }
    process.exit(0);
  });
}
