/**
 * slik-rangerer-vi.test.ts — the public page «Slik rangerer vi» (A2A
 * dev-request 2026-12-15-produsentloftet-p1-loftet-og-tekstene, P1-2, AK2).
 *
 *   c-*  THE CODE THE PAGE DESCRIBES. The ordering statements are read from
 *        the source files and compared with RANKING_CODE_DOCUMENTED: every
 *        sort WITH its whole comparator, every ORDER BY, the score terms, the
 *        trust-score sum, and the functions that rank (byDistance,
 *        gardssalgQueryRank). It covers the search and list code of both
 *        sites, the list sorts of the Rett fra Bonden pages (routes/seo.ts)
 *        and the Opplevagent website search (routes/experiences-seo.ts). A new
 *        factor, a changed weight or a new sort fails here until the page and
 *        the snapshot are updated (changed wording goes to Daniel).
 *        `.toSorted(`, `.reverse(` and `.toReversed(` count as sorts. The
 *        functions that rank are also held whole, by fingerprint (c-20), and
 *        so are the ways out: the files AI assistants search through (c-17)
 *        and every handler that calls a search function (c-18), so a
 *        reordering or a split added after the search returned fails too.
 *   p-*  NO PAYMENT VALUE IN ANY ORDERING. The same code, with comments
 *        removed and identifiers split into words (is_paid, isPaid), names
 *        nothing that is paid for. p-04: nor does the code of the handlers
 *        the results pass through.
 *        What this cannot see: a reordering in a helper the handlers call
 *        in another file, and a paid value under a name that is not on the
 *        word list. s-30 and s-31 run the AI tools and compare their answer
 *        with what the search function returned.
 *   s-*  THE TEXT AND THE CODE SAY THE SAME. The ordering sections of the
 *        three pages are frozen by a fingerprint (a changed sentence fails
 *        until Daniel has approved it), and the sentences that could be wrong
 *        are checked against what the code does: the ranking functions are
 *        run with producers and experiences made for the purpose.
 *   t-*  the page text: the trust-score weights are printed from the constant,
 *        the promise is there, and no word from rule 7 («MCP», «A2A»,
 *        «protokoll», «agent-kort») is used.
 *   r-*  the routes: 404 (Rett fra Bonden) / passed on (Opplevagent) while
 *        PRODUSENTLOFTET_ENABLED is off; 200 while it is on. The footer link,
 *        the terms-of-purchase link and the sitemap entries follow the flag.
 *
 * Only the r-* block sets process.env, restored in `finally`.
 * Standalone: npx tsx src/routes/slik-rangerer-vi.test.ts — wired into
 * tests/test.ts.
 */

import crypto from "crypto";
import fs from "fs";
import path from "path";

export interface TestSummary {
  passed: number;
  failed: number;
  failures: string[];
}

const FLAG = "PRODUSENTLOFTET_ENABLED";
const SRC = path.join(__dirname, "..");

function read(rel: string): string {
  return fs.readFileSync(path.join(SRC, rel), "utf8").replace(/\r\n/g, "\n");
}

/** A class method's source, from its signature to the closing brace at method indent. */
function methodBody(src: string, signature: string): string {
  const i = src.indexOf(signature);
  if (i < 0) return "";
  const j = src.indexOf("\n  }\n", i);
  return j < 0 ? "" : src.slice(i, j + 5);
}

/** A top-level function's source, from its signature to the closing brace in column 0. */
function functionBody(src: string, signature: string): string {
  const i = src.indexOf(signature);
  if (i < 0) return "";
  const j = src.indexOf("\n}\n", i);
  return j < 0 ? "" : src.slice(i, j + 3);
}

/** Whitespace collapsed, so a statement over several lines compares as one. */
function one(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/**
 * Every statement that reorders a list: `.sort(`, `.toSorted(`, `.reverse(`
 * and `.toReversed(`. Whole: from the start of its line to the parenthesis
 * that closes the call, so a comparator's body is part of it.
 */
function sortStatements(code: string): string[] {
  const c = withoutComments(code);
  const out: string[] = [];
  const re = /\.(?:sort|toSorted|reverse|toReversed)\(/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(c))) {
    let depth = 0;
    let j = m.index + m[0].length - 1;
    for (; j < c.length; j++) {
      if (c[j] === "(") depth++;
      else if (c[j] === ")" && --depth === 0) break;
    }
    out.push(one(c.slice(c.lastIndexOf("\n", m.index) + 1, j + 1)));
    re.lastIndex = j + 1;
  }
  return out;
}

/** Every ORDER BY clause in the SQL of a piece of code, whole: up to LIMIT or the end of the string it is written in. */
function orderByClauses(code: string): string[] {
  return [...withoutComments(code).matchAll(/ORDER BY[^`"]*?(?=\s+LIMIT\b|\s*[`"])/g)].map((m) => one(m[0]));
}

/** A function's lines, comments and blank lines removed. */
function bodyLines(code: string): string[] {
  return withoutComments(code).split("\n").map((l) => l.trim()).filter((l) => l.length > 0);
}

/** The code without block comments and line comments. */
function withoutComments(code: string): string {
  return code.replace(/\/\*[\s\S]*?\*\//g, "").split("\n").map((l) => l.replace(/(^|\s)\/\/.*$/, "")).join("\n");
}

function linesWith(code: string, needle: RegExp): string[] {
  return withoutComments(code).split("\n").map((l) => l.trim()).filter((l) => needle.test(l));
}

function matches(code: string, re: RegExp): string[] {
  return [...withoutComments(code).matchAll(re)].map((m) => m[0].trim());
}

function visibleText(html: string): string {
  return html.replace(/<script[\s\S]*?<\/script>/g, " ").replace(/<style[\s\S]*?<\/style>/g, " ").replace(/<[^>]+>/g, " ");
}

/** Rule 7: words that are not used on pages producers or buyers read. */
const RULE_7 = /\bMCP\b|\bA2A\b|protokoll|protocol|agent-kort|agentkort|agent card/i;

/** Words for something a producer could pay for to be placed. Not «price»: a listed price is data about the offer, not a payment to us. */
const PAYMENT = /\b(paid|pay|sponsor\w*|boost\w*|premium|subscription\w*|commission\w*|provisjon\w*|betal\w*|annonse\w*|advert\w*|billing|stripe|vipps|promoted|plans?|partner\w*|placement\w*|entitlement\w*|fees?)\b/i;

/**
 * The code as words: comments removed, and identifiers split at `_` and at
 * a capital letter, so `is_paid`, `isPaid` and `planTierBonus` are found.
 * One name is left out first: `payment_methods` is a field of the profile
 * (how a buyer can pay the producer), one of the fields «filled in» counts.
 */
function codeWords(code: string): string {
  return withoutComments(code).replace(/payment_methods/g, " ").replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/_/g, " ");
}

/** Every non-test source file under src/, with forward slashes, sorted. */
function sourceFiles(): string[] {
  const out: string[] = [];
  const walk = (dir: string): void => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (/\.ts$/.test(e.name) && !/\.test\.ts$/.test(e.name) && !/\.d\.ts$/.test(e.name)) out.push(path.relative(SRC, p).replace(/\\/g, "/"));
    }
  };
  walk(SRC);
  return out.sort();
}

/** The payment words, and «featured»: a place bought is often called that. */
const PAID_NAME = new RegExp(PAYMENT.source.replace("|fees?)", "|fees?|featured)"), "i");

/**
 * Every name in a piece of code that is made of such a word: a property
 * (`.sponsored`), a name with `_` (`is_paid`) or with a capital inside
 * (`isPaid`, `featuredRank`). Text inside double quotes is left out, as in
 * paymentWordsIn(); a bare word in a page text («paid») is not a name.
 */
function paidNamesIn(code: string): string[] {
  const names = new Set<string>();
  for (const line of withoutComments(code).split("\n")) {
    const bare = line.replace(/"(?:[^"\\]|\\.)*"/g, '""').replace(/payment_methods/g, " ");
    for (const m of bare.matchAll(/(\.?)([A-Za-z_$][\w$]*)/g)) {
      const name = m[2];
      if (!(m[1] === "." || name.includes("_") || /[a-z0-9][A-Z]/.test(name))) continue;
      if (PAID_NAME.test(name.replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/_/g, " "))) names.add(name);
    }
  }
  return [...names].sort();
}

/** What puts a file on the path of a search or a list: a call of one of these, or the trust score by name. */
const RANKING_PATH_MARKS = ["marketplaceRegistry.discover(", "runSokSearch(", ".getActiveAgents(", "findOffers(", "discoverExperiences(", "discoverExperiencesRelaxed(", "searchPublishedExperiences(", "runOpplevagentSokTextSearch(",
  "listPublishedExperiences(", "searchGardssalgProviders(", "searchGardssalgProvidersByQuery(", "listGardssalgProviders(", "getRelatedPublishedExperiences(", "rowToAgent(", "trust_score"];

function paymentWordIn(code: string): string | null {
  const hit = codeWords(code).match(PAYMENT);
  return hit ? hit[0] : null;
}

/**
 * Every payment word in a piece of code, lower-cased and sorted. Text inside
 * double quotes on one line is left out first (tool descriptions and page
 * texts say «pay at pickup»); template literals are kept, because they hold
 * SQL and `${code}`.
 */
function paymentWordsIn(code: string): string[] {
  const words = new Set<string>();
  const all = new RegExp(PAYMENT.source, "gi");
  for (const line of withoutComments(code).split("\n")) {
    for (const m of codeWords(line.replace(/"(?:[^"\\]|\\.)*"/g, '""')).matchAll(all)) words.add(m[0].toLowerCase());
  }
  return [...words].sort();
}

/** Where a route handler, a tool registration or a top-level function starts. */
const HANDLER_START = /^(?:router\.(?:get|post|use|all)\(|\s*(?:server\.)?registerTool\(|(?:export )?(?:async )?function \w+\()/;

/**
 * What a handler is called in RANKING_CODE_DOCUMENTED: its first line, and for
 * a route only the method and the path (`router.get("/sok")`). The rest of a
 * route's first line names its middleware, and other tests count the lines of
 * the source that name a rate limiter.
 */
function handlerKey(line: string): string {
  const t = line.trim();
  const route = /^(router\.\w+\("[^"]*")/.exec(t);
  return route ? `${route[1]})` : t;
}

/**
 * The handlers and functions of a file that call one of `calls`: each from
 * its first line to the line before the next handler or function starts.
 * These are the places a search result passes through on its way out, so a
 * reordering or a split added after the search function returned is in one
 * of them.
 */
function handlersCalling(src: string, calls: string[]): Array<{ start: string; code: string }> {
  const lines = src.split("\n");
  const starts = [0];
  lines.forEach((l, i) => { if (i > 0 && HANDLER_START.test(l)) starts.push(i); });
  const out: Array<{ start: string; code: string }> = [];
  for (let k = 0; k < starts.length; k++) {
    const code = lines.slice(starts[k], starts[k + 1] ?? lines.length).join("\n");
    const bare = withoutComments(code);
    if (calls.some((c) => bare.includes(c))) out.push({ start: handlerKey(lines[starts[k]]), code });
  }
  return out;
}

/** The files AI assistants and other programs search through. */
const ENTRY_FILES = ["routes/mcp.ts", "routes/a2a.ts", "routes/marketplace.ts", "routes/experiences-mcp.ts", "routes/experiences-a2a.ts"];
// runSokSearch() (services/rfb-sok-search.ts) is the search of GET /sok, also called by the WebMCP tool's endpoint.
const RFB_SEARCH = ["marketplaceRegistry.discover(", "runSokSearch("];
const OA_SEARCH = ["discoverExperiences(", "discoverExperiencesRelaxed(", "searchGardssalgProviders("];
// runOpplevagentSokTextSearch() (services/experience-store.ts) is the free-text search of GET /sok, also called by the WebMCP tool's endpoint.
const OA_WEB_SEARCH = ["discoverExperiences(", "searchPublishedExperiences(", "runOpplevagentSokTextSearch(", "searchGardssalgProvidersByQuery(", "listGardssalgProviders(", "listPublishedExperiences("];
/** Every file where a search function of the page is called, with the functions it is called by name. */
const SEARCH_CALLERS: Array<[string, string[]]> = [
  ["routes/mcp.ts", RFB_SEARCH], ["routes/a2a.ts", RFB_SEARCH], ["routes/marketplace.ts", RFB_SEARCH], ["routes/seo.ts", RFB_SEARCH],
  ["services/rfb-search-widening.ts", RFB_SEARCH], ["services/rfb-sok-search.ts", RFB_SEARCH], ["routes/rfb-webmcp.ts", RFB_SEARCH], ["routes/rfb-kart.ts", RFB_SEARCH], ["services/rfb-samtale.ts", RFB_SEARCH],
  ["routes/experiences-mcp.ts", OA_SEARCH], ["routes/experiences-a2a.ts", OA_SEARCH], ["routes/opplevelser.ts", OA_SEARCH],
  ["routes/experiences-seo.ts", OA_WEB_SEARCH],
  ["routes/opplevagent-webmcp.ts", OA_WEB_SEARCH],
];

/**
 * The handlers behind the lists the page describes under «I lister uten søk»
 * (c-18d): the city and county pages, and the list other programs fetch. Other
 * handlers that call getActiveAgents() (the front page, the sitemap, a profile
 * page's neighbours) are not held line by line; getActiveAgents() itself is (c-20).
 * s-32 runs these two, «Verifisert av eier» and the two lists for a sales
 * channel as they are served, and compares the order of the answer.
 */
const LIST_HANDLERS: Array<[string, string]> = [["routes/seo.ts", 'router.get("/:city")'], ["routes/marketplace.ts", 'router.get("/agents")']];

/** The text of the ordering sections of a page: from its first `<h2` to the heading with id `stopId` (the section about tools, which is not about order). */
function orderingText(html: string, stopId: string): string {
  const from = html.indexOf("<h2");
  const to = html.indexOf(`<h2 id="${stopId}"`);
  return from < 0 || to < 0 ? "" : one(visibleText(html.slice(from, to)).replace(/&nbsp;/g, " "));
}

/** The text of the last section of a page (the tools, «Likt for alle»): from the heading with id `fromId` to the line with the date. */
function equalText(html: string, fromId: string): string {
  const from = html.indexOf(`<h2 id="${fromId}"`);
  const end = from < 0 ? null : /<p class="pv-updated">|<p><strong>Sist oppdatert/.exec(html.slice(from));
  const to = end ? from + end.index : -1;
  return from < 0 || to < 0 ? "" : one(visibleText(html.slice(from, to)).replace(/&nbsp;/g, " "));
}

function fingerprint(text: string): string {
  return crypto.createHash("sha256").update(text, "utf8").digest("hex").slice(0, 16);
}

/**
 * The ordering sections of the three pages, as a fingerprint of their text.
 * The wording is Daniel's to approve: a changed sentence changes the
 * fingerprint and fails s-00. Update a value here only together with the
 * text, and send the new wording to Daniel.
 * Last: 2026-12-28, Opplevagent: other words for the same, and what is near a place without experiences (proposed in lokal#2004, his to approve).
 */
const EQUAL_TEXT_FINGERPRINTS = { no: "7478be6d925922b6", en: "9541498c76917c6f", oa: "fb9b75921bd336f5" };
const META_DESCRIPTION_FINGERPRINTS = { no: "3d200b2347e80eb9", en: "1daef23a29976097", oa: "1198fd160aaf2b5f" };
const ORDERING_TEXT_FINGERPRINTS = { no: "e707b65142b35b8c", en: "7f3dc8f93dbb4745", oa: "fe038864d5add61a" };
/**
 * Sixth review (2): the whole visible text of each page, from the heading to
 * the date line. The three above hold parts of it; a sentence put anywhere
 * else (in the heading, after the date) changes only this one.
 */
const WHOLE_TEXT_FINGERPRINTS = { no: "789d3578102654a0", en: "8a6939d13338422b", oa: "0d9f925e638b4f9e" };

function invokeGet(router: any, routePath: string, lang: "no" | "en" = "no"): { found: boolean; status: number; body: string; nextCalled: boolean } {
  const layer = (router.stack as any[]).find((l: any) => l.route && l.route.methods?.get &&
    (Array.isArray(l.route.path) ? l.route.path.includes(routePath) : l.route.path === routePath));
  if (!layer) return { found: false, status: 0, body: "", nextCalled: false };
  let status = 200;
  let body = "";
  let nextCalled = false;
  const res: any = {
    status(c: number) { status = c; return this; }, send(b: unknown) { body = String(b); return this; },
    setHeader() { return this; }, header() { return this; }, redirect() { return this; },
  };
  const req: any = { lang, path: routePath, params: {}, query: {}, headers: {}, get() { return undefined; } };
  layer.route.stack[layer.route.stack.length - 1].handle(req, res, () => { nextCalled = true; });
  return { found: true, status, body, nextCalled };
}

/**
 * Runs a block with its own :memory: experiences database (the same steps as
 * withMemoryVerticalDb() in tests/test.ts): «For tilbydere» reads the site's
 * counters while the flag is on, and must never open /app/data/experiences.db.
 */
function withMemoryExperiencesDb<T>(fn: () => T): T {
  const prev = process.env.EXPERIENCES_DB_PATH;
  process.env.EXPERIENCES_DB_PATH = ":memory:";
  const dbFactory = require("../database/db-factory") as typeof import("../database/db-factory");
  dbFactory.__resetDbFactoryForTesting();
  try {
    return fn();
  } finally {
    if (prev === undefined) delete process.env.EXPERIENCES_DB_PATH; else process.env.EXPERIENCES_DB_PATH = prev;
    dbFactory.__resetDbFactoryForTesting();
  }
}

/** The same, for a block that awaits (a tool handler is async). */
interface FreshExperienceModules {
  dbFactory: typeof import("../database/db-factory");
  store: typeof import("../services/experience-store");
  mcp: typeof import("./experiences-mcp");
}

/**
 * Runs `fn` against an empty in-memory experiences database, with its own
 * copies of db-factory, the store and the tool file. In the full suite other
 * blocks have swapped these modules in and out of require.cache, so the copy
 * this file imported at the top and the copy the tool file is bound to need
 * not be the same one; a database filled through one is then empty through
 * the other. The copies required here are bound to each other
 * (tests/module-cache.ts, the pattern of opplevagent-discover-added-since.test.ts).
 */
async function withMemoryExperiencesDbAsync<T>(fn: (m: FreshExperienceModules) => Promise<T>): Promise<T> {
  const prev = process.env.EXPERIENCES_DB_PATH;
  process.env.EXPERIENCES_DB_PATH = ":memory:";
  const restoreModuleCache = (require("../../tests/module-cache") as typeof import("../../tests/module-cache")).swapOutModules([
    require.resolve("../database/db-factory"),
    require.resolve("../services/experience-store"),
    require.resolve("../services/experiences-query-intent"),
    require.resolve("./experiences-mcp"),
  ]);
  let dbFactory: typeof import("../database/db-factory") | undefined;
  try {
    dbFactory = require("../database/db-factory") as typeof import("../database/db-factory");
    dbFactory.__resetDbFactoryForTesting();
    const store = require("../services/experience-store") as typeof import("../services/experience-store");
    const mcp = require("./experiences-mcp") as typeof import("./experiences-mcp");
    return await fn({ dbFactory, store, mcp });
  } finally {
    if (prev === undefined) delete process.env.EXPERIENCES_DB_PATH; else process.env.EXPERIENCES_DB_PATH = prev;
    try { dbFactory?.__resetDbFactoryForTesting(); } catch { /* best-effort cleanup */ }
    restoreModuleCache();
  }
}

/** The names of `names` that stand in `text`, in the order they first appear there. */
function namesInOrder(text: string, names: string[]): string[] {
  return names
    .map((n) => [n, text.search(new RegExp(`(^|[^A-Za-zÆØÅæøå])${n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![a-zæøå])`))] as [string, number])
    .filter(([, at]) => at >= 0)
    .sort((a, b) => a[1] - b[1])
    .map(([n]) => n);
}

/** A stand-in for the MCP server: keeps the handler of every tool that is registered on it. */
function toolCatcher(): { server: any; tools: Map<string, (args: any, extra?: any) => Promise<any>> } {
  const tools = new Map<string, (args: any, extra?: any) => Promise<any>>();
  const server = {
    registerTool(name: string, _config: unknown, handler: any) { tools.set(name, handler); },
    resource() { /* not read */ }, prompt() { /* not read */ }, registerResource() { /* not read */ }, registerPrompt() { /* not read */ },
  };
  return { server, tools };
}

function toolText(out: any): string {
  return ((out?.content as Array<{ text?: string }> | undefined) ?? []).map((c) => c.text ?? "").join("\n");
}

export async function runSlikRangererViTests(opts: { log?: boolean } = {}): Promise<TestSummary> {
  let passed = 0;
  let failed = 0;
  const failures: string[] = [];
  const log = opts.log !== false;
  const ok = (cond: boolean, name: string) => {
    if (cond) { passed++; if (log) console.info(`  ✓ ${name}`); }
    else { failed++; failures.push(name); if (log) console.info(`  ✗ ${name}`); }
  };
  const same = (actual: unknown, expected: unknown, name: string) => {
    const a = JSON.stringify(actual);
    const e = JSON.stringify(expected);
    ok(a === e, a === e ? name : `${name}\n      code:       ${a}\n      documented: ${e}`);
  };

  const prevFlag = process.env[FLAG];
  try {
    const mod = require("./slik-rangerer-vi") as typeof import("./slik-rangerer-vi");
    const { TRUST_SCORE_WEIGHTS } = require("../services/trust-score-service") as typeof import("../services/trust-score-service");
    const doc = mod.RANKING_CODE_DOCUMENTED;

    // ── c: the code the page describes ───────────────────────────────────
    const registry = read("services/marketplace-registry.ts");
    const relevance = methodBody(registry, "  private calculateRelevance(");
    const discover = methodBody(registry, "  discover(query: DiscoveryQuery");
    const nameMatch = methodBody(registry, "  private buildNameMatchResults(");
    const active = methodBody(registry, "  getActiveAgents(opts");
    const legacyTrust = methodBody(registry, "  recalculateTrustScore(agentId");
    ok(relevance.length > 0 && discover.length > 0 && nameMatch.length > 0 && active.length > 0 && legacyTrust.length > 0, "c-00: the five ordering methods are found in marketplace-registry.ts");
    same(matches(relevance, /score \+= [^;\n]*;/g), doc.rfbRelevanceTerms, "c-01: calculateRelevance(): every term of the relevance score is documented");
    same(linesWith(relevance, /const maxDist =|const distScore =|return \{ score:/), doc.rfbRelevanceScale, "c-01b: calculateRelevance(): the distance scale and the cap are documented");
    same(sortStatements(discover), doc.rfbDiscoverSorts, "c-02: discover(): every sort is documented, with its whole comparator");
    same(linesWith(discover, /const nameOrderSql =|\.slice\(0, 10\)|fuzzyCandidates, query, 0\.75,|geoFiltered, query, 0\.9,/), doc.rfbNameSearch, "c-02b: discover(): the name search's base order, its base scores and the cut at ten are documented");
    same(matches(active, /ORDER BY [A-Za-z_ ,]+/g), doc.rfbListOrderBy, "c-03: getActiveAgents(): the list order is documented");
    same(matches(legacyTrust, /score \+= [^;\n]*;/g), doc.rfbLegacyTrustTerms, "c-04: recalculateTrustScore(): every term is documented");
    same(TRUST_SCORE_WEIGHTS, doc.trustWeights, "c-05: the trust-score weights are documented");
    ok(Math.abs(Object.values(TRUST_SCORE_WEIGHTS).reduce((a, b) => a + b, 0) - 1) < 1e-9, "c-06: the trust-score weights sum to 1");
    const trustService = read("services/trust-score-service.ts");
    const trustCalculate = methodBody(trustService, "  calculate(agentId: string): number {");
    same(bodyLines(trustCalculate), doc.rfbTrustCalculate, "c-06b: trust-score-service calculate(): the whole sum is documented (a new term fails here)");
    same(sortStatements(nameMatch), doc.rfbNameMatchSorts, "c-07: buildNameMatchResults(): the name-match sort is documented, with its whole comparator");
    same(linesWith(nameMatch, /relevanceScore: /), doc.rfbNameMatchScore, "c-07b: buildNameMatchResults(): the name-match score is documented");
    ok((withoutComments(registry).match(/this\.calculateRelevance\(/g) || []).length === 2
      && linesWith(discover, /this\.calculateRelevance\(/).length === 1 && linesWith(nameMatch, /this\.calculateRelevance\(/).length === 1,
      "c-07c: calculateRelevance() is called only from discover() and buildNameMatchResults()");

    const offers = read("services/catalog-offers.ts");
    const offerByDistance = functionBody(offers, "function byDistance(");
    same(sortStatements(offers), doc.rfbOfferSorts, "c-08: catalog-offers.ts: every sort is documented (offers by distance)");
    same(bodyLines(offerByDistance), doc.rfbOfferByDistance, "c-08b: catalog-offers.ts byDistance(): the comparator the offers are sorted with is documented");

    // The Rett fra Bonden pages: every sort and every ORDER BY in routes/seo.ts.
    const seoSrc = read("routes/seo.ts");
    same(sortStatements(seoSrc), doc.rfbPageSorts, "c-09: routes/seo.ts: every sort on the pages is documented, with its whole comparator");
    same(orderByClauses(seoSrc), doc.rfbPageOrderBys, "c-09b: routes/seo.ts: every ORDER BY on the pages is documented");
    same(linesWith(seoSrc, /const featuredCandidates =/), doc.rfbFeaturedFilter, "c-09c: routes/seo.ts: the threshold of the front page's selection is documented");

    const store = read("services/experience-store.ts");
    const cardOrder = (store.match(/const CARD_ORDER =\s*"([^"]*)";/) || ["", ""])[1];
    const dataOrder = (store.match(/const DISCOVER_DATA_COMPLETE_ORDER =\s*"([^"]*)";/) || ["", ""])[1];
    const oaDiscover = functionBody(store, "function queryDiscoverExperiences(");
    const oaDiscoverWhere = functionBody(store, "function buildDiscoverWhere(");
    const oaWebSearch = functionBody(store, "export function searchPublishedExperiences(");
    const oaRelated = functionBody(store, "export function getRelatedPublishedExperiences(");
    const gsList = functionBody(store, "export function listGardssalgProviders(");
    const gsSearch = functionBody(store, "export function searchGardssalgProviders(");
    const gsWebSearch = functionBody(store, "export function searchGardssalgProvidersByQuery(");
    const gsRank = functionBody(store, "export function gardssalgQueryRank(");
    ok([oaDiscover, oaDiscoverWhere, oaWebSearch, oaRelated, gsList, gsSearch, gsWebSearch, gsRank].every((c) => c.length > 0), "c-10: the eight Opplevagent ordering functions are found in experience-store.ts");
    same(cardOrder, doc.oaOrder.cardOrder, "c-11: CARD_ORDER (lists and the website's search) is documented");
    same(dataOrder, doc.oaOrder.dataCompleteOrder, "c-12: DISCOVER_DATA_COMPLETE_ORDER is documented");
    same(linesWith(oaDiscover, /^ORDER BY /), [doc.oaOrder.discoverOrderBy], "c-13: queryDiscoverExperiences(): the ORDER BY is documented");
    same(linesWith(oaDiscoverWhere, /textOrderSql = |const titleRank = |const recency = /), doc.oaTextOrder, "c-13b: buildDiscoverWhere(): what the ORDER BY starts with (text match, newest first) is documented");
    same(sortStatements(oaDiscover), doc.oaDiscoverSorts, "c-14: queryDiscoverExperiences(): every sort is documented");
    same([...orderByClauses(gsList), ...orderByClauses(gsSearch), ...sortStatements(gsSearch)],
      doc.oaGardssalgOrder, "c-15: gårdssalg list and search: ORDER BY and sorts are documented");
    same(bodyLines(gsRank), doc.oaGardssalgRank, "c-15b: gardssalgQueryRank(): the whole ranking is documented");

    // The Opplevagent website: its search and its lists.
    const oaSrc = read("routes/experiences-seo.ts");
    const oaBoostGroups = functionBody(oaSrc, "function splitBoostedRows(");
    same({
      boostGroups: bodyLines(oaBoostGroups),
      storeOrder: linesWith(oaWebSearch, /ORDER BY|CARD_ORDER/),
      cardOrderUses: (withoutComments(store).match(/\$\{CARD_ORDER\}/g) || []).length,
      relatedOrder: orderByClauses(oaRelated),
      producerOrder: orderByClauses(gsWebSearch),
      pageCalls: [
        ...linesWith(oaSrc, /rows = searchPublishedExperiences\(|sok = runOpplevagentSokTextSearch\(|rows = sok\.rows|rows = allCards|allCards = |const sortDistance =/),
        // The free-text search of /sok (runOpplevagentSokTextSearch in services/experience-store.ts): what it reads and what it returns.
        ...linesWith(functionBody(store, "export function runOpplevagentSokTextSearch("), /searchPublishedExperiences\(|discoverExperiences\(|return /),
        ...linesWith(store, /export const OPPLEVAGENT_SOK_TEXT_LIMIT/),
      ],
      pageSorts: sortStatements(oaSrc),
    }, doc.oaWebsite, "c-16: the Opplevagent website's search and lists: order, calls and sorts are documented");
    const gaaUtSrc = read("routes/opplevagent-gaa-ut.ts");
    same(sortStatements(gaaUtSrc), doc.oaGaaUtSorts, "c-16c: «Gå ut»: every sort is documented");
    const opplevelseSrc = read("routes/opplevagent-opplevelse.ts");
    same(sortStatements(opplevelseSrc), doc.oaOpplevelseSorts, "c-16e: the page of one experience: every sort is documented");
    ok(orderByClauses(opplevelseSrc).length === 0 && paidNamesIn(opplevelseSrc).length === 0, "c-16f: the page of one experience has no ORDER BY of its own and names nothing paid for");
    ok(orderByClauses(gaaUtSrc).length === 0 && paidNamesIn(gaaUtSrc).length === 0, "c-16d: «Gå ut» has no ORDER BY of its own and names nothing paid for");
    ok(orderByClauses(oaSrc).length === 0 && !/RANDOM\(/.test(withoutComments(oaSrc)), "c-16b: routes/experiences-seo.ts has no ORDER BY and no RANDOM() of its own");

    // The functions that rank, whole. A change inside one of them that is not a
    // new sort, ORDER BY or `score +=` (a value read from another field, a
    // bonus added on another line) is caught here: the function's code, without
    // comments and with white space collapsed, has a fingerprint.
    const signal = (name: string) => methodBody(trustService, `  private ${name}(`);
    const rankingBodies: Record<string, string> = {
      "marketplace-registry.ts calculateRelevance()": relevance,
      "marketplace-registry.ts buildNameMatchResults()": nameMatch,
      "marketplace-registry.ts filterNameCandidatesByGeo()": methodBody(registry, "  private filterNameCandidatesByGeo("),
      "trust-score-service.ts verificationSignal()": signal("verificationSignal"),
      "trust-score-service.ts completenessSignal()": signal("completenessSignal"),
      "trust-score-service.ts freshnessSignal()": signal("freshnessSignal"),
      "trust-score-service.ts interactionSignal()": signal("interactionSignal"),
      "trust-score-service.ts communitySignal()": signal("communitySignal"),
      "experience-store.ts searchGardssalgProviders(), from the query to the end": gsSearch.slice(Math.max(0, gsSearch.indexOf("  let rows = db"))),
      // Fourth review: the offers search computes the distance it sorts on in findOffers(), so the whole function is held.
      "catalog-offers.ts findOffers()": functionBody(offers, "export async function findOffers("),
      // Shopping planner: the producers per item, and the choice of stops.
      "catalog-offers.ts itemCandidatesNear()": functionBody(offers, "export function itemCandidatesNear("),
      "shopping-trip.ts compareTrips()": functionBody(read("services/shopping-trip.ts"), "function compareTrips("),
      "shopping-trip.ts bestTrips()": functionBody(read("services/shopping-trip.ts"), "export function bestTrips("),
      "experiences-seo.ts renderBoostedResultsHtml()": functionBody(oaSrc, "function renderBoostedResultsHtml("),
      // Fifth review: a reordering written without a sort (a list split with filter, a loop that pushes) inside the search or the list itself.
      "marketplace-registry.ts discover()": discover,
      "marketplace-registry.ts getActiveAgents()": active,
      // Those near the place before those of all of Norway, when a search with few near it is widened.
      "rfb-search-widening.ts nearFirst()": functionBody(read("services/rfb-search-widening.ts"), "export function nearFirst("),
    };
    ok(Object.values(rankingBodies).every((b) => b.length > 100), "c-20a: the seventeen ranking functions are found");
    for (const [name, body] of Object.entries(rankingBodies)) {
      same(fingerprint(one(withoutComments(body))), (doc.rankingBodies as Record<string, string>)[name],
        `c-20: ${name} is as it was when the page was written (read the change against the page, then update the fingerprint)`);
    }
    same(linesWith(discover, /const documented =|const matchedCount =/), doc.rfbDiscoverRankLines,
      "c-20b: discover(): what counts as «has the product» and as a word of the name is documented");

    // Third review of lokal#1826: paid ordering written where this file did
    // not read. (1) The functions every producer and experience passes
    // through on its way into a list, whole.
    const listingBodies: Record<string, string> = {
      "marketplace-registry.ts rowToAgent()": methodBody(registry, "  private rowToAgent(row: any)"),
      "experience-store.ts listPublishedExperiences()": functionBody(store, "export function listPublishedExperiences("),
      "experience-store.ts discoverExperiences()": functionBody(store, "export function discoverExperiences("),
      "experience-store.ts discoverExperiencesRelaxed()": functionBody(store, "export function discoverExperiencesRelaxed("),
      "experience-store.ts queryDiscoverExperiences()": oaDiscover,
      // Fourth review: «Lista er sortert etter navn» is about the whole of this function, not only its ORDER BY.
      "experience-store.ts listGardssalgProviders()": gsList,
    };
    ok(Object.values(listingBodies).every((b) => b.length > 100), "c-21a: the six listing functions are found");
    same(Object.fromEntries(Object.entries(listingBodies).map(([name, body]) => [name, fingerprint(one(withoutComments(body)))])), doc.listingBodies,
      "c-21: rowToAgent() and the Opplevagent list and discover functions are as they were when the page was written (read the change against the page, then update the fingerprint)");
    // (2) What makes a search a name search.
    const parse = withoutComments(methodBody(registry, "  parseNaturalQuery(query: string)"));
    same([one((parse.match(/const nameIndicators = \[[^\]]*\];/) || [""])[0]), one((parse.match(/const indicatorIndex = [\s\S]*?\n    \}\);/) || [""])[0])], doc.rfbNameSearchTrigger,
      "c-22: parseNaturalQuery(): the words that make a search a name search, and where they count, are documented");
    // (3) The routes behind the offers search and the shopping list.
    same(Object.fromEntries(["routes/marketplace-catalog.ts", "routes/handleliste-page.ts"].map((f) => [f, [...sortStatements(read(f)), ...orderByClauses(read(f))]])), doc.offerRouteOrder,
      "c-23: the offers search and the shopping list: every sort and ORDER BY in their routes is documented");
    // (4) Every file on the path of a search or a list, and every name in it made of a payment word.
    const allFiles = sourceFiles().filter((f) => f !== "routes/slik-rangerer-vi.ts");
    const pathFiles = allFiles.filter((f) => { const bare = withoutComments(read(f)); return RANKING_PATH_MARKS.some((mark) => bare.includes(mark)); });
    ok(allFiles.length > 300 && pathFiles.length >= 20, `p-10a: the source files are read (${allFiles.length}), and those on the path of a search or a list are found (${pathFiles.length})`);
    same(pathFiles, doc.rankingPathFiles, "p-10: no new file calls a search or list function, or names the trust score, without being read here");
    same(Object.fromEntries(pathFiles.map((f) => [f, paidNamesIn(read(f))] as [string, string[]]).filter(([, names]) => names.length > 0)), doc.paidNames,
      "p-11: in those files no new name is made of a payment word or «featured»");
    same([
      paidNamesIn("result.offers.sort((a, b) => Number(b.producer.is_paid) - Number(a.producer.is_paid));"),
      paidNamesIn("const first = list.filter((a: any) => a.isPaid);"),
      paidNamesIn("const top = offers.filter((o) => o.sponsored);"),
      paidNamesIn("trustScore: row.is_paid ? 1 : row.trust_score,"),
      paidNamesIn("rows.sort((a, b) => b.featuredRank - a.featuredRank)"),
      paidNamesIn("score += agent.featured ? 0.3 : 0;"),
      paidNamesIn('describe("pay at pickup, no prepayment"); const x = k.payment_methods; const y = e.price_from; // is_paid'),
    ], [["is_paid"], ["isPaid"], ["sponsored"], ["is_paid"], ["featuredRank"], ["featured"], []],
      "p-12: the name check finds «is_paid», «isPaid», «.sponsored», «featuredRank» and «.featured», and leaves a quoted text, the payment methods, a price and a comment alone");
    // Fourth review: the repo's own question «has this producer bought X» is
    // checkEntitlement() in services/billing-service.ts. Its name is found as
    // a payment word, and the files that import the billing service are counted.
    ok(JSON.stringify(paidNamesIn('const first = list.filter((a) => checkEntitlement(getDb(), a.id, "top_placement"));')) === JSON.stringify(["checkEntitlement"])
      && paymentWordIn("checkEntitlement(db, agentId, featureKey)") === "Entitlement",
      "p-12b: the word list finds «checkEntitlement»");
    same(allFiles.filter((f) => /["']\.{1,2}\/(?:[\w-]+\/)*billing-service["']/.test(read(f))), doc.billingServiceImporters,
      "p-14: no new file imports the billing service (a ranking that asks what a producer has paid for would start there)");
    // Fifth review: a payment table read with SQL of the file's own («SELECT agent_id FROM billing_subscriptions …») has its payment word inside a string, where p-11 does not read.
    // Sixth review (4): every source file, not only those on the path of a search: SQL of its own in a new helper file is then seen as well.
    same(Object.fromEntries(allFiles.map((f) => [f, (withoutComments(read(f)).match(/billing_/gi) || []).length] as [string, number]).filter(([, n]) => n > 0)), doc.billingTableMentions,
      "p-15: in every source file, «billing_» stands only where it is documented, also inside SQL and other strings (read the new file or line against the page, then update the count)");
    same(Object.fromEntries(allFiles.map((f) => [f, linesWith(read(f), /\btrust_score\s*=(?!=)/).length] as [string, number]).filter(([, n]) => n > 0)), doc.trustScoreWriters,
      "p-13: no new line writes agents.trust_score");

    // The entries AI assistants and other programs search through, and every
    // handler a search result passes through on its way out. The page says
    // they get the order of the search functions above; a reordering added
    // after the function returned would make that untrue.
    const entryCode = Object.fromEntries(ENTRY_FILES.map((f) => [f, read(f)]));
    same(Object.fromEntries(ENTRY_FILES.map((f) => [f, sortStatements(entryCode[f])])), doc.entryFileSorts,
      "c-17: the entry files (routes/mcp.ts, a2a.ts, marketplace.ts, experiences-mcp.ts, experiences-a2a.ts): every reordering in them is documented");
    same(Object.fromEntries(ENTRY_FILES.filter((f) => f !== "routes/marketplace.ts").map((f) => [f, orderByClauses(entryCode[f])])), doc.entryFileOrderBys,
      "c-17b: the entry files: every ORDER BY is documented (routes/marketplace.ts is read handler by handler in c-18)");
    const searchHandlers = SEARCH_CALLERS.flatMap(([file, calls]) => handlersCalling(read(file), calls).map((h) => ({
      file, start: h.start, reorders: sortStatements(h.code), orderBys: orderByClauses(h.code), paymentWords: paymentWordsIn(h.code),
    })));
    same(searchHandlers.map((h) => `${h.file}: ${h.start}`), doc.searchHandlers.map((h) => `${h.file}: ${h.start}`),
      "c-18: every handler and function that calls a search function of the page is documented (a new caller is a new way out for the results)");
    for (const [i, h] of searchHandlers.entries()) {
      const d = doc.searchHandlers[i];
      if (!d || d.file !== h.file || d.start !== h.start) continue; // c-18 has failed and says which
      same({ reorders: h.reorders, orderBys: h.orderBys }, { reorders: d.reorders, orderBys: d.orderBys },
        `c-18b: ${h.file} «${h.start.slice(0, 60)}»: the handler reorders nothing that is not documented`);
      same(h.paymentWords, d.paymentWords, `p-04: ${h.file} «${h.start.slice(0, 60)}»: the handler names nothing paid for that is not documented`);
    }
    // Fourth review: a handler can also take hits away after the search
    // function returned («only those with an owner, when there are three»).
    // Every line of a handler that filters or cuts a list is held by fingerprint.
    const handlerCuts = SEARCH_CALLERS.flatMap(([file, calls]) => handlersCalling(read(file), calls).map((h) =>
      `${file}: ${h.start.slice(0, 60)}: ${fingerprint(linesWith(withoutComments(h.code), /\.(?:filter|slice|splice)\(/).map(one).join("\n"))}`));
    same(handlerCuts, doc.searchHandlerCuts,
      "c-18c: in the handlers that pass a search on, every line that filters or cuts a list is as it was when the page was written (read the change against the page, then update the fingerprint)");
    // Fifth review: the same for the handlers that build a list without a search (the city and county pages, GET /api/marketplace/agents).
    const listCuts = LIST_HANDLERS.flatMap(([file, start]) => handlersCalling(read(file), [".getActiveAgents("]).filter((h) => h.start === start).map((h) =>
      `${file}: ${h.start}: ${fingerprint(linesWith(withoutComments(h.code), /\.(?:filter|slice|splice)\(/).map(one).join("\n"))}`));
    same(listCuts, doc.listHandlerCuts,
      "c-18d: in the handlers that build a list from getActiveAgents(), every line that filters or cuts the list is as it was when the page was written (read the change against the page, then update the fingerprint)");
    ok(searchHandlers.every((h) => h.paymentWords.every((w) => w === "betaling" || w.startsWith("boost"))),
      "p-04b: in those handlers the only such words are «Betaling» (how a buyer can pay the producer, printed in a search hit) and «boost» (the page a search started on)");
    ok(JSON.stringify(paymentWordsIn("const first = rows.filter((r) => r.is_paid);\nconst top = list.toSorted((a, b) => b.sponsoredRank - a.sponsoredRank);")) === JSON.stringify(["paid", "sponsored"])
      && paymentWordsIn('describe("pay at pickup, no prepayment")').length === 0,
      "p-04c: the handler check finds «is_paid» and «sponsoredRank» in code, and leaves a quoted text alone");
    ok(JSON.stringify(sortStatements("const a = list.toSorted((x, y) => y.n - x.n);\nconst b = rows.reverse();\nconst c = rows.toReversed();\nrows.sort(byName);"))
      === JSON.stringify(["const a = list.toSorted((x, y) => y.n - x.n)", "const b = rows.reverse()", "const c = rows.toReversed()", "rows.sort(byName)"]),
      "c-19: `.toSorted(`, `.reverse(` and `.toReversed(` are read as reorderings, like `.sort(`");

    // ── p: no payment value in any ordering ──────────────────────────────
    const orderingCode: Array<[string, string]> = [
      ["calculateRelevance()", relevance], ["discover()", discover], ["buildNameMatchResults()", nameMatch], ["getActiveAgents()", active],
      ["recalculateTrustScore()", legacyTrust], ["trust-score-service.ts", trustService], ["catalog-offers.ts", offers],
      ["the sorts and ORDER BYs of routes/seo.ts", [...sortStatements(seoSrc), ...orderByClauses(seoSrc)].join("\n")],
      ["CARD_ORDER", cardOrder], ["DISCOVER_DATA_COMPLETE_ORDER", dataOrder],
      ["queryDiscoverExperiences()", oaDiscover], ["buildDiscoverWhere()", oaDiscoverWhere], ["searchPublishedExperiences()", oaWebSearch],
      ["getRelatedPublishedExperiences()", oaRelated], ["listGardssalgProviders()", gsList], ["searchGardssalgProviders()", gsSearch],
      ["searchGardssalgProvidersByQuery()", gsWebSearch], ["gardssalgQueryRank()", gsRank],
      ["the sorts of routes/experiences-seo.ts", sortStatements(oaSrc).join("\n")],
      ["the reorderings and ORDER BYs of the entry files", ENTRY_FILES.flatMap((f) => [...sortStatements(entryCode[f]), ...orderByClauses(entryCode[f])]).join("\n")],
      ["the reorderings and ORDER BYs of the handlers that pass a search on", searchHandlers.flatMap((h) => [...h.reorders, ...h.orderBys]).join("\n")],
    ];
    for (const [name, code] of orderingCode) {
      const hit = paymentWordIn(code);
      ok(!hit, `p-01: ${name} names nothing that is paid for${hit ? ` (found «${hit}»)` : ""}`);
    }
    ok(["ORDER BY sponsored_rank DESC", "score += 0.2 * agent.boost", "betalt plass", "return (b.row.is_paid || 0) - (a.row.is_paid || 0);", "if (a.isPaid && !b.isPaid) return -1;",
      "this.planTierBonus(agentId) +", "p.partner_level DESC", "(agent as any).placementTier"].every((c) => paymentWordIn(c) !== null),
      "p-02: the word list finds «sponsored», «boost», «betalt», «is_paid», «isPaid», «planTierBonus», «partner_level» and «placementTier»");
    // splitBoostedRows() is named after the page the search started on (its «boost context»), so it is checked by what it reads instead.
    same([...new Set([...withoutComments(oaBoostGroups).matchAll(/\b(?:r|boost)\.(\w+)/g)].map((m) => m[1]))].sort(), ["category", "fylke"],
      "p-01b: the grouping of search hits reads the experience's category and county, and nothing else");
    ok(paymentWordIn("e.price_from IS NOT NULL") === null && paymentWordIn("k.payment_methods") === null && paymentWordIn("const tiers = [nameTokens];") === null,
      "p-03: a listed price, the profile's payment methods and the name search's «tiers» are left alone");

    // ── t: the page text ─────────────────────────────────────────────────
    const no = mod.renderSlikRangererViRfb("no", {} as NodeJS.ProcessEnv);
    const en = mod.renderSlikRangererViRfb("en", {} as NodeJS.ProcessEnv);
    const oa = mod.renderSlikRangererViOpplevagent({} as NodeJS.ProcessEnv);
    for (const [key, w] of Object.entries(TRUST_SCORE_WEIGHTS)) {
      const pct = String(Math.round(w * 100));
      ok(no.includes(`data-trust-weight="${pct}"`) && en.includes(`data-trust-weight="${pct}"`), `t-01: the weight for ${key} (${pct}) is printed from the constant, NO and EN`);
    }
    ok((no.match(/data-trust-weight="/g) || []).length === Object.keys(TRUST_SCORE_WEIGHTS).length, "t-02: one list item per weight");
    ok(no.includes("Ingen kan betale") && en.includes("Nobody can pay") && oa.includes("Ingen kan betale"), "t-03: the promise is on all three pages");
    ok(no.includes("selger ikke annonser") && en.includes("sell no advertising") && oa.includes("selger ikke annonser"), "t-04: «vi selger ikke annonser» is on all three pages");
    for (const [name, html] of [["RFB NO", no], ["RFB EN", en], ["Opplevagent", oa]] as const) {
      const hit = visibleText(html).match(RULE_7);
      ok(!hit, `t-05: ${name}: no word from rule 7${hit ? ` (found «${hit[0]}»)` : ""}`);
      ok(!/øverst|garanter|guarantee|first place|førsteplass/i.test(visibleText(html)), `t-06: ${name}: no promise of a placement`);
      ok((html.match(/<h1[ >]/g) || []).length === 1, `t-07: ${name}: exactly one <h1>`);
    }
    ok(no.includes('data-page="slik-rangerer-vi"') && en.includes('data-page="slik-rangerer-vi"'), "t-08: RFB page marker");
    const metaNo = mod.slikRangererViMeta("rfb", "no");
    const metaEn = mod.slikRangererViMeta("rfb", "en");
    const metaOa = mod.slikRangererViMeta("opplevagent", "no");
    ok(metaNo.title.startsWith("Slik rangerer vi") && metaEn.title.startsWith("How we rank") && metaOa.title === "Slik rangerer vi", "t-09: titles");
    ok([metaNo, metaEn, metaOa].every((m) => m.description.length >= 60 && m.description.length <= 170), "t-10: meta descriptions are 60–170 characters");
    same({ no: fingerprint(metaNo.description), en: fingerprint(metaEn.description), oa: fingerprint(metaOa.description) }, META_DESCRIPTION_FINGERPRINTS,
      "t-10b: the meta descriptions are the wording sent to Daniel (search engines show them; a changed sentence needs his approval, then a new fingerprint)");
    ok(mod.SLIK_RANGERER_VI_PATH === "/slik-rangerer-vi", "t-11: the path");

    // ── s: the text and the code say the same ────────────────────────────
    const orderNo = orderingText(no, "likt");
    const orderEn = orderingText(en, "equal");
    const orderOa = orderingText(oa, "likt");
    ok(orderNo.length > 1500 && orderEn.length > 1500 && orderOa.length > 1000, "s-00a: the ordering sections are found on all three pages");
    same({ no: fingerprint(orderNo), en: fingerprint(orderEn), oa: fingerprint(orderOa) }, ORDERING_TEXT_FINGERPRINTS,
      "s-00: the ordering text is the wording sent to Daniel (a changed sentence needs his approval, then a new fingerprint)");
    same({ no: fingerprint(equalText(no, "likt")), en: fingerprint(equalText(en, "equal")), oa: fingerprint(equalText(oa, "likt")) }, EQUAL_TEXT_FINGERPRINTS,
      "s-00b: the section «Likt for alle» is the wording sent to Daniel (it says that everyone gets the same tools)");
    ok(equalText(no, "likt").length > 80 && equalText(en, "equal").length > 80 && equalText(oa, "likt").length > 80, "s-00c: the section «Likt for alle» is found on all three pages");
    // Fifth review: the paragraph under the heading (the promise) stands before the first <h2>, outside the fingerprints above.
    const lede = (html: string): string => { const a = html.indexOf("</h1>"); const b = html.indexOf("<h2"); return a < 0 || b < a ? "" : one(visibleText(html.slice(a + 5, b)).replace(/&nbsp;/g, " ")); };
    same({ no: lede(no), en: lede(en), oa: lede(oa) }, {
      no: "Ingen kan betale for plass. Vi selger ikke annonser, og vi tar ikke betalt for å stå oppført.",
      en: "Nobody can pay for a place. We sell no advertising, and we do not charge for being listed.",
      oa: "Ingen kan betale for plass. Vi selger ikke annonser, og vi tar ikke betalt for å stå oppført.",
    }, "s-00d: under the heading stands the promise and nothing else, on all three pages");
    const wholeText = (html: string): string => one(visibleText(html).replace(/&nbsp;/g, " "));
    const { GAA_UT: gaaUtOrd, OPPLEVELSE: opplevelseOrd } = await import("./opplevagent-gaa-ut-tekster");
    const oaGaaUt = mod.renderSlikRangererViOpplevagent({} as NodeJS.ProcessEnv, false, true);
    const today = /<h2 id="lister">[^<]*<\/h2>\n<p>([^<]*)<\/p>/.exec(oa)?.[1] ?? "";
    ok(today.length > 100 && oaGaaUt === oa.replace(today, gaaUtOrd.rangering) && oaGaaUt !== oa, "s-00f: with «Gå ut» the paragraph about the lists is another, and nothing else on the page");
    ok(mod.renderSlikRangererViOpplevagent({} as NodeJS.ProcessEnv, false, false, true) === oa.replace(today, `${today} ${opplevelseOrd.rangering}`), "s-00g: with the pages of one experience on, three sentences more in the same paragraph, and nothing else");
    same({ no: fingerprint(wholeText(no)), en: fingerprint(wholeText(en)), oa: fingerprint(wholeText(oa)) }, WHOLE_TEXT_FINGERPRINTS,
      "s-00e: the whole visible text of each page, the heading and the date line included, is the wording sent to Daniel (a changed or added sentence anywhere needs his approval, then a new fingerprint)");
    ok(wholeText(no).startsWith("Slik rangerer vi Ingen kan betale for plass.") && wholeText(en).startsWith("How we rank Nobody can pay for a place.") && wholeText(oa).startsWith("Slik rangerer vi Ingen kan betale for plass.")
      && /Sist oppdatert: \d{1,2}\. \p{L}+ \d{4}$/u.test(wholeText(no)) && /Last updated: \d{1,2} \p{L}+ \d{4}$/u.test(wholeText(en)) && /Sist oppdatert: \d{1,2}\. \p{L}+ \d{4}$/u.test(wholeText(oa)),
      "s-00f: each page starts with its heading and the promise and ends with the date line, with nothing after it");
    // «Sist oppdatert» is the day the flag was turned on (Daniel 2026-12-18, post 11 and 17 of the approval list):
    // SLIK_RANGERER_VI_OPPDATERT, set together with the flag. Without it: the day the text was last changed.
    {
      const pl = require("../services/produsentloftet") as typeof import("../services/produsentloftet");
      const day = { [pl.SLIK_RANGERER_VI_OPPDATERT_ENV]: "2026-12-28" } as NodeJS.ProcessEnv;
      const noDay = mod.renderSlikRangererViRfb("no", day), enDay = mod.renderSlikRangererViRfb("en", day), oaDay = mod.renderSlikRangererViOpplevagent(day);
      ok(wholeText(noDay).endsWith("Sist oppdatert: 28. desember 2026") && wholeText(enDay).endsWith("Last updated: 28 December 2026") && wholeText(oaDay).endsWith("Sist oppdatert: 28. desember 2026"),
        "s-00g: with the day set, each page says that day");
      same([noDay.replace("28. desember 2026", "25. desember 2026"), enDay.replace("28 December 2026", "25 December 2026"), oaDay], [no, en, oa],
        "s-00h: …and nothing else on the page changes");
      same([wholeText(no).slice(-33), wholeText(en).slice(-30), wholeText(oa).slice(-33)], ["Sist oppdatert: 25. desember 2026", "Last updated: 25 December 2026", "Sist oppdatert: 28. desember 2026"], "s-00i: without the day: the day the text of that page was last changed");
      const d = (value: string | undefined, text = "2026-12-15") => pl.publishedDateText("X_OPPDATERT", text, (value === undefined ? {} : { X_OPPDATERT: value }) as NodeJS.ProcessEnv);
      same([d("2026-12-21"), d(" 2027-01-02 "), d("2026-12-15")], [{ no: "21. desember 2026", en: "21 December 2026" }, { no: "2. januar 2027", en: "2 January 2027" }, { no: "15. desember 2026", en: "15 December 2026" }],
        "s-00j: an ISO date on or after the text's day is written out in Norwegian and English");
      for (const bad of [undefined, "", "1", "true", "21.12.2026", "2026-13-01", "2026-02-30", "2026-12-14", "2025-12-31", "2026-12-21T10:00:00Z", "<b>2026-12-21</b>"])
        same(d(bad), { no: "15. desember 2026", en: "15 December 2026" }, `s-00k: «${bad}» (missing, no real date, or a day before the text was written) leaves the text's own day`);
      let threw = false;
      try { pl.publishedDateText("X_OPPDATERT", "15.12.2026", {} as NodeJS.ProcessEnv); } catch { threw = true; }
      ok(threw, "s-00l: the text's own day must be an ISO date in the code");
      same([mod.slikRangererViLastUpdated("rfb", {} as NodeJS.ProcessEnv), mod.slikRangererViLastUpdated("opplevagent", {} as NodeJS.ProcessEnv)],
        [{ no: "25. desember 2026", en: "25 December 2026" }, { no: "28. desember 2026", en: "28 December 2026" }], "s-00m: the text is from 25 December 2026 on Rett fra Bonden and from 28 December 2026 on Opplevagent");
      // fly.toml [env]: when the promise is on in production, the day stands with it (Daniel 2026-12-18: «Sist oppdatert»
      // is the day the switch was turned on), and it is a day the page takes: a real ISO date, not before the text's own.
      // Only the [env] table is read, and every line in it must have the one form this reads: a bare key and a string
      // without escapes, on one line. A quoted or escaped key, a value in another form, a key set twice, a table header
      // written with spaces or quotes, or the two names in another table could set or hide the switch without this
      // seeing it, so each of those fails here.
      {
        const lines = fs.readFileSync(path.join(SRC, "..", "fly.toml"), "utf8").split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith("#"));
        const PLAIN = /^([A-Za-z_][A-Za-z0-9_]*)[ \t]*=[ \t]*(?:'([^']*)'|"([^"\\]*)")[ \t]*(?:#.*)?$/;
        const env = new Map<string, string[]>(), unread: string[] = [], elsewhere: string[] = [];
        let table = "", envTables = 0;
        for (const line of lines) {
          if (line.startsWith("[")) {
            table = line.replace(/[ \t]*#.*$/, "");
            if (!/^(\[[A-Za-z0-9_.-]+\]|\[\[[A-Za-z0-9_.-]+\]\])$/.test(table)) unread.push(line);
            if (table === "[env]") envTables++;
            continue;
          }
          const m = table === "[env]" ? PLAIN.exec(line) : null;
          if (m) env.set(m[1], [...(env.get(m[1]) || []), m[2] ?? m[3]]);
          else if (table === "[env]") unread.push(line);
          else if (line.includes(FLAG) || line.includes(pl.SLIK_RANGERER_VI_OPPDATERT_ENV)) elsewhere.push(line);
        }
        same([envTables, unread, Array.from(env.entries()).filter(([, v]) => v.length > 1).map(([k]) => k), elsewhere], [1, [], [], []],
          "s-00n: fly.toml has one [env] table, every table header is plain (`[name]`, no spaces or quotes), every line in [env] is `KEY = 'value'` (bare key, no escapes, one line), no key is set twice, and no other table names the switch or its day");
        const flyFlag = (env.get(FLAG) || [])[0], flyDay = (env.get(pl.SLIK_RANGERER_VI_OPPDATERT_ENV) || [])[0];
        if (pl.isProdusentloftetEnabled({ [FLAG]: flyFlag } as NodeJS.ProcessEnv)) {
          const written = /^\d{4}-\d{2}-\d{2}$/.test(flyDay ?? "") ? pl.publishedDateText("X_OPPDATERT", "2000-01-01", { X_OPPDATERT: flyDay } as NodeJS.ProcessEnv) : null;
          ok(written !== null && written.no !== "1. januar 2000", `s-00n2: the day in fly.toml is a day in the calendar, written YYYY-MM-DD (${flyDay})`);
          same(mod.slikRangererViLastUpdated("opplevagent", { [pl.SLIK_RANGERER_VI_OPPDATERT_ENV]: flyDay } as NodeJS.ProcessEnv), String(flyDay) > mod.SLIK_RANGERER_VI_TEXT_DATE.opplevagent ? written : { no: "28. desember 2026", en: "28 December 2026" },
            "s-00o: with the switch on in fly.toml, SLIK_RANGERER_VI_OPPDATERT stands with it and is the day the page says, unless the text was changed after it");
          const later = String(flyDay) > mod.SLIK_RANGERER_VI_TEXT_DATE.rfb ? written : { no: "25. desember 2026", en: "25 December 2026" };
          same(mod.slikRangererViLastUpdated("rfb", { [pl.SLIK_RANGERER_VI_OPPDATERT_ENV]: flyDay } as NodeJS.ProcessEnv), later,
            "s-00o2: …and on Rett fra Bonden, where a sentence was changed after that day, the day of the change");
        }
      }
    }
    ok(!/tidel|halvpart|liten del|prosent av rekkefølgen/i.test(orderNo.replace(/\d+ %:/g, "")) && !/one tenth|one half|small part|per cent of the order/i.test(orderEn),
      "s-01: the text gives the profile's share of a search no size (the share depends on the search)");

    // Rett fra Bonden: calculateRelevance() run with producers made for the purpose.
    const { marketplaceRegistry } = require("../services/marketplace-registry") as typeof import("../services/marketplace-registry");
    const oslo = { lat: 59.9139, lng: 10.7522 };
    const kmNorth = (km: number) => ({ lat: oslo.lat + km / 111.2, lng: oslo.lng, city: "Oslo" });
    const producer = (over: Record<string, unknown>) => ({
      id: "p", name: "p", categories: ["honey"], tags: [], skills: [], trustScore: 0.2, isVerified: false, location: kmNorth(0), geoPrecision: "address", ...over,
    });
    const rel = (agent: unknown, query: unknown): number => (marketplaceRegistry as any).calculateRelevance(agent, query).score;
    const honey = { categories: ["honey"] };
    const honeyNearOslo = { categories: ["honey"], location: oslo };
    ok(rel(producer({}), honey) > 0 && rel(producer({ categories: ["meat"] }), honey) < rel(producer({}), honey), "s-10a: the producers made for the test match the search by category");
    ok(orderNo.includes("Mellom produsenter som passer like godt til søket, er det dette som avgjør rekkefølgen") && orderEn.includes("Between producers that match your search equally well, this decides the order")
      && rel(producer({ trustScore: 0.8, isVerified: true }), honey) > rel(producer({}), honey)
      && rel(producer({ isVerified: true }), honey) > rel(producer({}), honey)
      && rel(producer({ trustScore: 0.8 }), honey) > rel(producer({}), honey),
      "s-10: «mellom produsenter som passer like godt, avgjør profilen»: with the same match, an owner and a higher weighting each put the producer first");
    const honeyWithin90 = { categories: ["honey"], location: oslo, maxDistanceKm: 90 };
    const best = (km: number) => producer({ trustScore: 1, isVerified: true, location: kmNorth(km) });
    const bare = (km: number) => producer({ trustScore: 0, location: kmNorth(km) });
    ok(orderNo.includes("forskjellen mellom to profiler kan tilsvare inntil to tredeler av avstanden du søker innenfor")
      && orderEn.includes("the difference between two profiles can equal up to two thirds of the distance you search within")
      && rel(best(59), honeyWithin90) > rel(bare(0), honeyWithin90) && rel(best(61), honeyWithin90) < rel(bare(0), honeyWithin90)
      && rel(best(13), honeyNearOslo) > rel(bare(0), honeyNearOslo) && rel(best(14), honeyNearOslo) < rel(bare(0), honeyNearOslo),
      "s-11: «inntil to tredeler av avstanden du søker innenfor»: the best profile beats a bare one up to 60 of 90 km away (and 13.3 of the 20 km a search has by default), not further");
    ok(rel(producer({ trustScore: 0.95, isVerified: true, location: kmNorth(12) }), honeyNearOslo) > rel(producer({ location: kmNorth(2) }), honeyNearOslo),
      "s-11a: an owner's well-kept profile 12 km away comes before a bare one 2 km away");
    const tomato = { categories: ["vegetables"] };
    const withProduct = (marketplaceRegistry as any).calculateRelevance(producer({ id: "has", categories: ["vegetables"] }), tomato, ["tomat"], new Map([["has", ["tomat"]]])).score;
    const categoryOnly = (marketplaceRegistry as any).calculateRelevance(producer({ id: "hasnot", categories: ["vegetables"] }), tomato, ["tomat"], new Map([["has", ["tomat"]]])).score;
    ok(orderNo.includes("Produsenter som har varen du spør om i varelista si, kommer foran dem som bare står i riktig kategori.") && withProduct > categoryOnly,
      "s-11c: «varen i varelista foran dem som bare står i riktig kategori»: the producer with the product scores higher than one in the same category without it");
    ok(rel(producer({ trustScore: 0.95, isVerified: true, location: kmNorth(19) }), honeyNearOslo) < rel(producer({ location: kmNorth(1) }), honeyNearOslo)
      && rel(producer({ location: kmNorth(2) }), honeyNearOslo) > rel(producer({ location: kmNorth(12) }), honeyNearOslo),
      "s-11b: «oppgir du et sted, teller avstanden»: the nearer of two equal profiles comes first, and 18 km outweighs the profile");
    ok(orderNo.includes("Vi viser inntil ti produsenter") && orderEn.includes("We show up to ten producers") && doc.rfbNameSearch.some((l) => l.includes(".slice(0, 10)")),
      "s-12: «inntil ti» is the cut in the name search");

    // The name search and the AI entry, run on producers in a database of their own.
    {
      const initMod = require("../database/init") as typeof import("../database/init");
      const Database = require("better-sqlite3");
      const prevMainDb = initMod.__peekDbForTesting();
      const memDb = new Database(":memory:");
      const realDiscover = marketplaceRegistry.discover;
      initMod.__setDbForTesting(memDb);
      initMod.__initSchemaForTesting(memDb);
      try {
        try { (require("../config/vertical-config") as any).loadConfigsAtBoot(); } catch { /* loaded already */ }
        const mk = (name: string, lat: number, lng: number, city: string, over: { trust?: number; verified?: boolean; tags?: string[] } = {}): string => {
          const slug = name.replace(/[^a-zA-Z]/g, "").toLowerCase();
          const a = (marketplaceRegistry as any).register({
            name, description: "Lokal mat fra egen gård, solgt direkte.", provider: name, contactEmail: `${slug}@example.invalid`,
            url: `https://${slug}.example.invalid`, role: "producer",
            location: { lat, lng, city }, categories: ["honey"], tags: over.tags ?? [], skills: [{ id: "sell", name: "Selger", description: "x", tags: [] }],
          });
          memDb.prepare("UPDATE agents SET trust_score = ?, is_verified = ? WHERE id = ?").run(over.trust ?? 0.2, over.verified ? 1 : 0, a.id);
          return a.id;
        };
        // The producer the search names: far north, the owner has taken over the profile, weighted high.
        mk("Berg Gård", 63.43, 10.39, "Trondheim", { trust: 0.95, verified: true });
        // Two whose names only contain the words: further south, no owner, weighted low.
        mk("Solberg Gårdsmat", 58.15, 8.0, "Kristiansand");
        mk("Nordberg Gårdsbutikk", 59.91, 10.75, "Oslo", { trust: 0.25 });
        // One that matches the category, but not the name.
        mk("Honninghuset", 59.92, 10.76, "Oslo", { trust: 0.9, verified: true });
        const nameSearch = (extra: Record<string, unknown> = {}): string[] =>
          marketplaceRegistry.discover({ ...(marketplaceRegistry as any).parseNaturalQuery("Berg Gård"), ...extra, limit: 20, offset: 0 } as any, {}, { trackDiscovery: false })
            .map((r: any) => r.agent.name as string);
        same(nameSearch({ location: { lat: 69.65, lng: 18.96 }, maxDistanceKm: 20 }), ["Berg Gård", "Nordberg Gårdsbutikk", "Solberg Gårdsmat"],
          "s-12b: name search near Tromsø, 20 km: no name hit is within the distance, so all are shown, the nearest first");
        const noPosition = mk("Bergtun Gårdsysteri", 60.0, 10.0, "Ukjent");
        memDb.prepare("UPDATE agents SET lat = NULL, lng = NULL WHERE id = ?").run(noPosition);
        const noPlace = nameSearch();
        same(noPlace, ["Bergtun Gårdsysteri", "Solberg Gårdsmat", "Nordberg Gårdsbutikk", "Berg Gård"],
          "s-12c: name search without a place: only producers with every word in the name, the one without a position first, then from south to north");
        ok(orderNo.includes("den som heter akkurat det du skrev, kommer ikke foran de andre av den grunn") && orderEn.includes("the one whose name is exactly what you wrote does not come before the others for that reason")
          && noPlace.indexOf("Berg Gård") === noPlace.length - 1 && !orderNo.includes("kommer den først") && !orderEn.includes("that producer comes first"),
          "s-12d: «kommer ikke foran de andre av den grunn»: the producer named exactly, with an owner and the highest weighting, is last here, and the page promises it no place");
        ok(orderNo.includes("Finnes det produsenter som har alle ordene som er igjen, i navnet sitt, viser vi bare dem") && orderEn.includes("If there are producers that have all the words that are left in their name, we show only them")
          && !noPlace.includes("Honninghuset"), "s-12e: «viser vi bare dem»: a producer that only matches the category is not shown");
        same(nameSearch({ location: oslo, maxDistanceKm: 20 }), ["Nordberg Gårdsbutikk", "Bergtun Gårdsysteri"],
          "s-12f: name search near Oslo, 20 km: the nearest first, the one without a position last, and those outside the distance are left out while there are other name hits");
        ok(orderNo.includes("produsenter utenfor avstanden du har valgt, tar vi bare med når vi ikke har andre navnetreff å vise")
          && orderNo.includes("fra sør mot nord, med dem vi ikke har posisjon for, først")
          && orderEn.includes("producers outside the distance you chose are included only when we have no other name matches to show")
          && orderEn.includes("from south to north, with those we have no position for first"), "s-12g: the page says what s-12b, s-12c and s-12f show");

        // AI assistants: the tools give the producers in the order the search function returned them.
        const { server, tools } = toolCatcher();
        (require("./mcp") as typeof import("./mcp")).registerTools(server, () => "test-client", () => undefined);
        const returned: string[][] = [];
        const asked: any[] = [];
        (marketplaceRegistry as any).discover = function (...args: unknown[]) {
          const r = (realDiscover as any).apply(marketplaceRegistry, args);
          returned.push(r.map((x: any) => x.agent.name as string));
          asked.push(args[0]);
          return r;
        };
        const everyone = ["Berg Gård", "Solberg Gårdsmat", "Nordberg Gårdsbutikk", "Honninghuset", "Bergtun Gårdsysteri"];
        const cases: Array<[string, Record<string, unknown>]> = [
          // Lower case, so the search text the answer repeats is not read as a producer's name.
          ["lokal_search", { query: "berg gård", lat: oslo.lat, lng: oslo.lng, radius_km: 2000 }],
          ["lokal_search", { query: "honning", lat: oslo.lat, lng: oslo.lng, radius_km: 2000 }],
          ["lokal_discover", { categories: ["honey"], lat: oslo.lat, lng: oslo.lng, maxDistanceKm: 2000 }],
        ];
        for (const [tool, args] of cases) {
          returned.length = 0;
          const out = await tools.get(tool)!(args, {});
          const fromFunction = [...returned].reverse().find((l) => l.length > 0) ?? [];
          const shown = namesInOrder(toolText(out), everyone);
          ok(fromFunction.length >= 3 && JSON.stringify(shown) === JSON.stringify(fromFunction.slice(0, shown.length)) && shown.length >= 3,
            `s-30: ${tool} ${JSON.stringify(args)}: the answer lists the producers in the order discover() returned them (answer ${JSON.stringify(shown)}, function ${JSON.stringify(fromFunction)})`);
        }
        ok(orderNo.includes("får den treffene sortert på samme måte som søket på nettsiden"), "s-30b: the page says that AI assistants get the order of the website's search");

        // A word of the name that is also a place: both the website's reading
        // (services/rfb-search-reading.ts, used by /sok and the agent-to-agent
        // search) and lokal_search read it as a place. No network: the place
        // lookup's fetch fails here, so only the built-in list of towns answers.
        const geo = require("../services/geocoding-service") as typeof import("../services/geocoding-service");
        const reading = require("../services/rfb-search-reading") as typeof import("../services/rfb-search-reading");
        geo.__setGeocodingFetchForTesting((async () => { throw new Error("no network in this test"); }) as unknown as typeof fetch);
        geo.__clearGeocodeCacheForTesting();
        try {
          const text = "Bergen Gårdsysteri";
          const read = reading.readSearchText(text);
          await reading.geocodeSearchPlace(read.parsed, text);
          const site = read.parsed as any;
          asked.length = 0;
          await tools.get("lokal_search")!({ query: text }, {});
          const tool = asked.find((q) => q && q._nameQuery) ?? {};
          const nearBergen = (l: any) => !!l && Math.abs(l.lat - 60.39) < 0.3 && Math.abs(l.lng - 5.32) < 0.3;
          ok(typeof site._nameQuery === "string" && nearBergen(site.location) && nearBergen(tool.location),
            `s-12h: «${text}» is a name search, and «Bergen» in it is read as the place, on the website and in lokal_search (website ${JSON.stringify(site.location)}, tool ${JSON.stringify(tool.location)})`);
          ok(orderNo.includes("Er et av ordene i navnet også et stedsnavn, kan søket lese det som et sted, og da regnes avstanden derfra.")
            && orderEn.includes("If one of the words in the name is also the name of a place, the search can read it as a place, and distance is then counted from there."),
            "s-12i: the page says so, in both languages");
        } finally {
          geo.__setGeocodingFetchForTesting();
          geo.__clearGeocodeCacheForTesting();
        }

        // A search that names no producer, but has a word that is common in
        // names, is read as a name search (third review of lokal#1826).
        (marketplaceRegistry as any).discover = realDiscover;
        const eggs = (name: string, lat: number, over: { trust?: number; verified?: boolean } = {}): void => {
          memDb.prepare("UPDATE agents SET categories = ? WHERE id = ?").run(JSON.stringify(["eggs"]), mk(name, lat, 10.5, "Hamar", over));
        };
        eggs("Eggebua", 60.8, { trust: 0.95, verified: true });
        eggs("Eggen Gård", 61.1);
        mk("Solli Butikk", 59.0, 10.0, "Larvik");
        mk("Fjell Ysteri", 62.0, 10.0, "Tynset");
        mk("Bondens Marked Hamar", 60.79, 11.07, "Hamar");
        const read = (text: string): any => (marketplaceRegistry as any).parseNaturalQuery(text);
        const search = (text: string): string[] =>
          marketplaceRegistry.discover({ ...read(text), limit: 20, offset: 0 } as any, {}, { trackDiscovery: false }).map((r: any) => r.agent.name as string);
        const gardEgg = read("gård med egg");
        ok(gardEgg._nameQuery === "gård" && JSON.stringify(gardEgg.categories) === JSON.stringify(["eggs"]),
          `s-12j: «gård med egg» is read as a search for the name «gård»; «med» and «egg» are no part of the name (name ${JSON.stringify(gardEgg._nameQuery)}, categories ${JSON.stringify(gardEgg.categories)})`);
        const gardHits = search("gård med egg");
        same(gardHits, ["Bergtun Gårdsysteri", "Solberg Gårdsmat", "Nordberg Gårdsbutikk", "Eggen Gård", "Berg Gård"],
          "s-12k: «gård med egg» gives the producers with «gård» in the name, with or without eggs, from south to north whatever the profile; «Eggebua», which has eggs and an owner, is not shown");
        same(search("egg fra gård"), gardHits, "s-12l: «egg fra gård» gives the same list");
        same(search("egg"), ["Eggebua", "Eggen Gård"], "s-12m: «egg» alone is an ordinary search: the producers with eggs, the profile deciding the order");
        const exampleWords = [...(/som ((?:«[^»]+»(?:, | eller )?)+)\./.exec(orderNo.slice(orderNo.indexOf("ofte står i navn")))?.[1] ?? "").matchAll(/«([^»]+)»/g)].map((m) => m[1]);
        same(exampleWords, ["gård", "butikk", "ysteri", "marked"], "s-12n: the page gives four examples of words that are common in names");
        for (const word of exampleWords) {
          const hits = search(`${word} med egg`);
          ok(read(`${word} med egg`)._nameQuery === word && hits.length > 0 && hits.every((n) => n.toLowerCase().includes(word)) && !hits.includes("Eggebua"),
            `s-12o: «${word} med egg» is a name search on «${word}» (${JSON.stringify(hits)})`);
        }
        ok(["«gård», «butikk», «ysteri» or «marked»", "«med»", "«fra»", "«egg»", "«gård med egg»"].every((w) => orderEn.includes(w)) && orderNo.includes("«gård med egg»"),
          "s-12p: the English page gives the same examples");
        ok(read("fersk fisk")._nameQuery === undefined && read("økologiske egg i Hamar")._nameQuery === undefined, "s-12q: a search without such a word and without a name is no name search");
        ok(orderNo.includes("og da teller verken kategori, varer eller profil") && orderEn.includes("and then neither category, products nor profile count")
          && orderNo.includes("Småord som «med» og «fra» regner vi ikke som del av navnet. Det gjør vi heller ikke med ord søket kjenner igjen som en kategori, som «egg».")
          && orderEn.includes("Small words such as «med» and «fra» are not counted as part of the name. Neither are words the search recognises as a category, such as «egg»."),
          "s-12r: the page says what s-12j to s-12o show");

        // Fourth review of lokal#1826: what the name search does with a
        // product word it does not know as a category, with a word that
        // stands in a producer's name, and when no name matches.
        const all = (extra: Record<string, unknown> = {}): string[] =>
          marketplaceRegistry.discover({ ...extra, limit: 50, offset: 0 } as any, {}, { trackDiscovery: false }).map((r: any) => r.agent.name as string);
        const sorted = (l: string[]): string[] => [...l].sort();
        const profileOf = (name: string): { owner: number; weight: number } => {
          const row = memDb.prepare("SELECT is_verified AS owner, trust_score AS weight FROM agents WHERE name = ?").get(name) as any;
          return { owner: Number(row.owner), weight: Number(row.weight) };
        };
        // Sorted by profile: every producer with an owner before every one without, and within each group the weighting never rises.
        const byProfile = (l: string[]): boolean => l.every((n, i) => {
          if (i === 0) return true;
          const a = profileOf(l[i - 1]), b = profileOf(n);
          return a.owner > b.owner || (a.owner === b.owner && a.weight >= b.weight);
        });
        same(search("fjell ysteri"), ["Fjell Ysteri"],
          "s-12s: «alle ordene som er igjen»: a search of two words gives only the producer with both in its name, not «Bergtun Gårdsysteri», which has one");
        // The same without the name index (RFB_NAME_FTS=0): then every producer is read, and only the check in discover() keeps those with all the words.
        const prevFts = process.env.RFB_NAME_FTS;
        process.env.RFB_NAME_FTS = "0";
        try {
          same(search("fjell ysteri"), ["Fjell Ysteri"], "s-12s2: and the same when the search reads every producer instead of the name index");
        } finally {
          if (prevFts === undefined) delete process.env.RFB_NAME_FTS; else process.env.RFB_NAME_FTS = prevFts;
        }
        const productWords = [...(/Andre ord for varer, som ((?:«[^»]+»(?:, | og )?)+), regner vi som del av navnet\./.exec(orderNo)?.[1] ?? "").matchAll(/«([^»]+)»/g)].map((m) => m[1]);
        same(productWords, ["biff", "asparges"], "s-12t: the page names two product words that are counted as part of the name");
        for (const word of productWords) {
          const r = read(`gård med ${word}`);
          ok(r._nameQuery === `gård ${word}` && !r.categories, `s-12u: «gård med ${word}»: «${word}» is no category the search knows, and is part of the name (name ${JSON.stringify(r._nameQuery)}, categories ${JSON.stringify(r.categories)})`);
        }
        ok(orderEn.includes("Other words for products, such as «biff» and «asparges», are counted as part of the name."), "s-12v: the English page names the same two");

        // No producer has «biff» in its name, and «gård» does not count in a partial match: no longer a name search.
        const everyoneNow = all();
        const biff = search("gård med biff");
        ok(everyoneNow.length === 10 && JSON.stringify(sorted(biff)) === JSON.stringify(sorted(everyoneNow)),
          `s-12w: «gård med biff» gives every producer, not the ones with «gård» in their name (${JSON.stringify(biff)})`);
        ok(byProfile(biff) && profileOf(biff[0]).owner === 1 && profileOf(biff[biff.length - 1]).owner === 0,
          `s-12x: and they are ordered by profile: those with an owner first, then by weighting (${JSON.stringify(biff.map((n) => [n, profileOf(n)]))})`);
        const nearOslo = { location: oslo, maxDistanceKm: 100 };
        same(marketplaceRegistry.discover({ ...read("gård med biff"), ...nearOslo, limit: 50, offset: 0 } as any, {}, { trackDiscovery: false }).map((r: any) => r.agent.name as string), all(nearOslo),
          "s-12y: with a place, «gård med biff» gives what a search with no words gives there: profile and distance");
        const gardMarked = search("gård og marked");
        ok(read("gård og marked")._nameQuery === "gård marked" && JSON.stringify(sorted(gardMarked)) === JSON.stringify(sorted(everyoneNow)) && byProfile(gardMarked),
          `s-12z: «gård og marked»: both words are common in names, no producer has both, and neither counts in a partial match: every producer, by profile (${JSON.stringify(gardMarked)})`);
        same(search("gård og butikk"), ["Nordberg Gårdsbutikk"], "s-12z2: «gård og butikk»: one producer has both words in its name, and only that one is shown");
        ok(orderNo.includes("Finner vi ingen på den måten heller, er det ikke lenger et navnesøk. Da går søket som et vanlig søk: etter kategorien og stikkordene om søket har slike, og ellers bare etter profilen og avstanden.")
          && orderNo.includes("Søker du etter «gård med biff», og ingen produsent har «biff» i navnet, får du derfor produsentene sortert etter profilen, uansett hvilke ord du skrev.")
          && orderEn.includes("If we find nobody that way either, it is no longer a search for a name. The search then runs as an ordinary search: by the category and the keywords if the search has any, and otherwise by profile and distance only.")
          && orderEn.includes("If you search for «gård med biff», and no producer has «biff» in its name, you therefore get the producers ordered by profile, whatever words you wrote."),
          "s-12aa: the page says what s-12w to s-12z show, in both languages");
        // Fifth review: a name search that finds nobody keeps the search's keywords. Two producers are marked «fresh».
        mk("Dagens Fangst", 59.3, 10.4, "Tønsberg", { tags: ["fresh"] });
        mk("Morgenhøst", 60.4, 5.3, "Bergen", { tags: ["fresh"], trust: 0.6, verified: true });
        const ferskBiff = read("gård med fersk biff");
        ok(ferskBiff._nameQuery === "gård fersk biff" && JSON.stringify(ferskBiff.tags) === JSON.stringify(["fresh"]) && !ferskBiff.categories,
          `s-12al: «gård med fersk biff» is read as a name search with the keyword «fersk» and no category, and the keyword is part of the name looked for (name ${JSON.stringify(ferskBiff._nameQuery)}, tags ${JSON.stringify(ferskBiff.tags)})`);
        same(sorted(search("gård med fersk biff")), ["Dagens Fangst", "Morgenhøst"],
          "s-12am: «gård med fersk biff»: nobody has «fersk» or «biff» in its name, so the search runs as an ordinary one, and only the producers marked with the keyword are shown");
        same(search("gård med fersk biff"), ["Morgenhøst", "Dagens Fangst"], "s-12an: and among them the profile decides the order");
        const billigBiff = search("gård med billig biff");
        ok(JSON.stringify(read("gård med billig biff").tags) === JSON.stringify(["budget"]) && billigBiff.length === 12 && JSON.stringify(sorted(billigBiff)) === JSON.stringify(sorted(all())),
          `s-12ao: «finnes det ingen, ser vi bort fra stikkordet»: no producer is marked «billig», and «gård med billig biff» gives every producer (${billigBiff.length})`);
        same(search("gård med biff").length, 12, "s-12ap: and «gård med biff», with no keyword, still gives every producer, also those marked «fresh»");
        // Sixth review (5): the keyword is part of the name looked for. «fersk gård» has no producer with both words in
        // its name, so it ends as an ordinary search for the keyword: the two marked, not everyone with «gård» in the name.
        const withGard = all().filter((n) => /gård/i.test(n));
        ok(read("fersk gård")._nameQuery === "fersk gård" && withGard.length >= 2 && !withGard.includes("Dagens Fangst") && !withGard.includes("Morgenhøst"),
          `s-12ap2: «fersk gård» is read as a name search for both words, and the fixture has producers with «gård» in the name that are not marked (${JSON.stringify(withGard)})`);
        same(sorted(search("fersk gård")), ["Dagens Fangst", "Morgenhøst"], "s-12ap3: «fersk gård» gives the producers marked «fersk», not the ones with «gård» in their name");
        // Sixth review (1): the keyword is tried among the producers the category and the distance have chosen.
        const near20 = { location: oslo, maxDistanceKm: 20 };
        const namesNear = (q: string, where: { location: { lat: number; lng: number }; maxDistanceKm: number }): string[] =>
          marketplaceRegistry.discover({ ...read(q), ...where, limit: 50, offset: 0 } as any, {}, { trackDiscovery: false }).map((r: any) => r.agent.name as string);
        const ferskNear20 = namesNear("gård med fersk biff", near20);
        ok(ferskNear20.length >= 2 && !ferskNear20.includes("Dagens Fangst") && !ferskNear20.includes("Morgenhøst") && JSON.stringify(sorted(ferskNear20)) === JSON.stringify(sorted(all(near20))),
          `s-12ap4: «gård med fersk biff» within 20 km of Oslo, where nobody is marked «fersk»: the keyword is disregarded, and you get the producers there (${JSON.stringify(ferskNear20)})`);
        same(namesNear("gård med fersk biff", { location: oslo, maxDistanceKm: 100 }), ["Dagens Fangst"],
          "s-12ap5: within 100 km one marked producer is inside the distance, and only that one is shown");
        ok(orderNo.includes("Stikkord er ord som «økologisk», «fersk» og «billig». Er noen av produsentene i kategorien og innenfor avstanden du søker i, merket med stikkordet, får du bare dem; er ingen av dem det, ser vi bort fra stikkordet.")
          && orderNo.includes("Skriver du «gård med fersk biff», og ingen har «fersk» eller «biff» i navnet, får du produsentene som er merket med stikkordet «fersk».")
          && orderEn.includes("Keywords are words such as «økologisk» (organic), «fersk» (fresh) and «billig» (cheap). If any of the producers in the category and within the distance you search in are marked with the keyword, you get only them; if none of them are, we disregard the keyword.")
          && orderEn.includes("If you write «gård med fersk biff», and nobody has «fersk» or «biff» in their name, you get the producers marked with the keyword «fersk»."),
          "s-12aq: the page says what s-12am to s-12ap5 show, in both languages");
        for (const [word, tag] of [["økologisk", "organic"], ["fersk", "fresh"], ["billig", "budget"]] as const) {
          same(read(`${word} honning`).tags, [tag], `s-12ar: «${word}» is a keyword the search knows`);
        }

        // Sixth review (3): the lists without a search, run as they are served. A reordering inside a handler is seen
        // here however it is written (a loop, a filter, a sort), which the line fingerprints of c-18d are not.
        {
          const extra = [
            mk("Lomseggen Høyvekt", 61.84, 8.57, "Lom", { trust: 0.9 }),
            mk("Lomseggen Eier", 61.84, 8.58, "Lom", { trust: 0.5, verified: true }),
            mk("Lomseggen Aaa", 61.84, 8.59, "Lom", { trust: 0.1 }),
            mk("Lomseggen Uten Nettside", 61.84, 8.6, "Lom", { trust: 0.7 }),
            mk("Lomseggen Eier Uten Nettside", 61.84, 8.61, "Lom", { trust: 0.6, verified: true }),
          ];
          // Two without a website, weighted above producers that have one: a list that put «those with a website first» would move them.
          memDb.prepare("UPDATE agents SET url = '' WHERE id IN (?, ?)").run(extra[3], extra[4]);
          const channel = (require("../services/salgskanal-matcher") as typeof import("../services/salgskanal-matcher")).SALGSKANAL_CATEGORY_SLUGS[0];
          memDb.prepare("INSERT OR IGNORE INTO salgskanal_categories (slug, name) VALUES (?, ?)").run(channel, channel);
          for (const id of extra) memDb.prepare("INSERT INTO agent_salgskanal (agent_id, category_slug) VALUES (?, ?)").run(id, channel);
          (marketplaceRegistry as any).invalidateCache?.();
          const seoR = (require("./seo") as any).default;
          const mpR = (require("./marketplace") as any).default;
          const serve = (router: any, routePath: string, params: Record<string, string> = {}): { status: number; body: string; json: any } => {
            const layer = (router.stack as any[]).find((l: any) => l.route && l.route.methods?.get && l.route.path === routePath);
            let status = 200, body = "", json: any = null;
            const res: any = {
              status(c: number) { status = c; return this; }, send(b: unknown) { body = String(b); return this; }, json(o: unknown) { json = o; return this; },
              setHeader() { return this; }, set() { return this; }, header() { return this; }, type() { return this; }, redirect() { return this; },
            };
            const req: any = { lang: "no", path: routePath, params, query: {}, headers: {}, protocol: "https", hostname: "rettfrabonden.test", get() { return undefined; } };
            if (layer) layer.route.stack[layer.route.stack.length - 1].handle(req, res, () => { status = 0; });
            return { status: layer ? status : 0, body, json };
          };
          const cardNames = (html: string): string[] => [...html.matchAll(/<div class="pc-name"[^>]*>([^<]*)<\/div>/g)].map((m) => m[1]);
          const active = marketplaceRegistry.getActiveAgents() as any[];
          const activeNames = active.map((a) => a.name as string);
          const inLom = activeNames.filter((n) => n.startsWith("Lomseggen "));
          same(inLom, ["Lomseggen Høyvekt", "Lomseggen Uten Nettside", "Lomseggen Eier Uten Nettside", "Lomseggen Eier", "Lomseggen Aaa"],
            "s-32a: getActiveAgents() gives the five by weighting, whoever has an owner or a website");
          const city = serve(seoR, "/:city", { city: "lom" });
          same([city.status, cardNames(city.body)], [200, inLom], "s-32b: the city page lists the producers of the place in the order getActiveAgents() gives");
          // Review of lokal#1836 (2): the county page is the same handler with a county's name.
          const county = serve(seoR, "/:city", { city: "innlandet" });
          const inCounty = cardNames(county.body);
          ok(county.status === 200 && inLom.every((n) => inCounty.includes(n)) && inCounty.length > inLom.length && JSON.stringify(inCounty) === JSON.stringify(activeNames.filter((n) => inCounty.includes(n))),
            `s-32b2: the county page lists the producers of the county, the five and others, in the order getActiveAgents() gives (${JSON.stringify(inCounty)})`);
          const owners = serve(seoR, "/verifisert-av-eier");
          same([owners.status, cardNames(owners.body)], [200, active.filter((a) => a.isVerified === true).map((a) => a.name as string)],
            "s-32c: «Verifisert av eier» lists the producers with an owner in the order getActiveAgents() gives");
          ok(cardNames(owners.body).indexOf("Lomseggen Eier Uten Nettside") >= 0 && cardNames(owners.body).indexOf("Lomseggen Eier Uten Nettside") < cardNames(owners.body).indexOf("Lomseggen Eier"),
            "s-32c2: and a producer without a website stands above one with a website and a lower weighting");
          const api = serve(mpR, "/agents");
          same([api.status, (api.json?.agents || []).map((a: any) => a.name as string)], [200, activeNames], "s-32d: GET /api/marketplace/agents lists every producer in the order getActiveAgents() gives");
          // The lists for a sales channel: producers with an owner first, then the weighting (the page: «Deretter avgjør vektingen»).
          const byChannel = ["Lomseggen Eier Uten Nettside", "Lomseggen Eier", "Lomseggen Høyvekt", "Lomseggen Uten Nettside", "Lomseggen Aaa"];
          const channelPage = serve(seoR, "/kategori/:slug", { slug: channel });
          same([channelPage.status, cardNames(channelPage.body)], [200, byChannel], "s-32e: the page for a sales channel: those with an owner first, then by weighting; a website moves nobody");
          const channelApi = serve(mpR, "/salgskanal/:slug", { slug: channel });
          same([channelApi.status, (channelApi.json?.producers || []).map((x: any) => x.name as string)], [200, byChannel], "s-32f: and the same list as other programs fetch it");
          memDb.prepare("DELETE FROM agent_salgskanal WHERE category_slug = ? AND agent_id IN (?, ?, ?, ?, ?)").run(channel, ...extra);
          for (const id of extra) memDb.prepare("DELETE FROM agents WHERE id = ?").run(id);
          (marketplaceRegistry as any).invalidateCache?.();
        }
        // «etter kategorien om søket har slike»: a name search («gård» and «kransekake») that finds nobody, with a category word beside it.
        const kransekake = read("gård med kransekake og egg");
        ok(typeof kransekake._nameQuery === "string" && /kransekake/.test(kransekake._nameQuery) && JSON.stringify(kransekake.categories) === JSON.stringify(["eggs"]),
          `s-12as: «gård med kransekake og egg» is read as a name search with the category eggs (name ${JSON.stringify(kransekake._nameQuery)}, categories ${JSON.stringify(kransekake.categories)})`);
        same(sorted(search("gård med kransekake og egg")), ["Eggebua", "Eggen Gård"],
          "s-12at: no producer has «kransekake» in its name and «gård» does not count, so the category answers: the two producers with eggs, not every producer");
        // With no producer named «gård» the search is not read as a name search at all, and the category answers.
        mk("Zzgård Uten Egg", 59.5, 10.5, "Moss");
        memDb.prepare("DELETE FROM agents WHERE name LIKE '%gård%' OR name LIKE '%Gård%'").run();
        const noGard = search("gård med egg");
        same(sorted(noGard), ["Eggebua"], "s-12ab: with no producer named «gård», «gård med egg» is an ordinary search for the category, and gives the producers with eggs");

        // A partial match: which words count.
        mk("Berg Gård", 63.43, 10.39, "Trondheim", { trust: 0.95, verified: true });
        mk("Lia Gård", 59.2, 10.2, "Sandefjord");
        mk("Aspargesbonden", 59.4, 10.5, "Moss");
        same(search("gård med asparges"), ["Aspargesbonden"],
          "s-12ac: «gård med asparges»: nobody has both words, «gård» does not count, so the producers with «asparges» in their name are shown, and «Berg Gård» and «Lia Gård» are not");
        same(search("solli gård"), ["Solli Butikk"], "s-12ad: «vanlige ord teller ikke»: «solli gård» gives «Solli Butikk», and no producer for having «gård» in its name");
        same(search("lia butikk"), ["Lia Gård"], "s-12ad2: and «butikk» does not count either: «lia butikk» gives «Lia Gård», and not «Solli Butikk»");
        mk("Ku Meieri", 60.2, 10.2, "Hønefoss");
        const two = marketplaceRegistry.discover({ _nameQuery: "ku xyzq", limit: 50, offset: 0 } as any, {}, { trackDiscovery: false }).map((r: any) => r.agent.name as string);
        const three = marketplaceRegistry.discover({ _nameQuery: "lia xyzq", limit: 50, offset: 0 } as any, {}, { trackDiscovery: false }).map((r: any) => r.agent.name as string);
        ok(two.length > 5 && JSON.stringify(three) === JSON.stringify(["Lia Gård"]),
          `s-12ae: «ord på under tre bokstaver teller ikke»: the name «ku xyzq» finds no partial match («Ku Meieri» is not picked out, ${two.length} producers shown), «lia xyzq» finds «Lia Gård»`);
        mk("Grini Mølle", 59.93, 10.6, "Bærum");
        mk("Bærum Bakeri", 59.9, 10.5, "Bærum", { trust: 0.9, verified: true });
        same(marketplaceRegistry.discover({ _nameQuery: "grini bærum", limit: 50, offset: 0 } as any, {}, { trackDiscovery: false }).map((r: any) => r.agent.name as string), ["Grini Mølle"],
          "s-12af: «stedsnavn teller ikke så lenge andre ord gir treff»: the name «grini bærum» gives «Grini Mølle», not «Bærum Bakeri», which has an owner and a higher weighting");
        ok(orderNo.includes("Da teller ikke ord på under tre bokstaver, og heller ikke ord som er vanlige i navn, som «gård» og «butikk». Stedsnavn teller ikke så lenge andre ord gir treff.")
          && orderNo.includes("Søker du etter «gård med asparges», og ingen har begge ordene i navnet, får du produsentene med «asparges» i navnet, om det finnes noen.")
          && orderEn.includes("Words of fewer than three letters do not count then, and neither do words that are common in names, such as «gård» and «butikk». Names of places do not count as long as other words give matches.")
          && orderEn.includes("If you search for «gård med asparges», and nobody has both words in their name, you get the producers with «asparges» in their name, if there are any."),
          "s-12ag: the page says what s-12ac to s-12af show, in both languages");

        // A word that stands in a producer's name makes a search of one word a name search, but not when it is goods others list.
        const sjokoladeriet = mk("Sjokoladeriet", 58.1, 8.0, "Kristiansand");
        const seller = memDb.prepare("SELECT id FROM agents WHERE name = ?").get("Honninghuset") as any;
        memDb.prepare("INSERT INTO products (id, agent_id, name, name_norm, price_nok) VALUES (?, ?, ?, ?, ?)").run("p-sjokolade", seller.id, "Sjokolade 100 g", "sjokolade 100 g", 49);
        memDb.prepare("INSERT OR REPLACE INTO agent_knowledge (agent_id, products) VALUES (?, ?)").run(seller.id, JSON.stringify([{ name: "Sjokolade 100 g" }]));
        ok(read("sjokolade")._nameQuery === undefined && JSON.stringify(search("sjokolade")) === JSON.stringify(["Sjokoladeriet", "Honninghuset"]),
          `s-12ah: «sjokolade» alone gives «Honninghuset», which has it on its product list, after «Sjokoladeriet», which is named after it (${JSON.stringify(search("sjokolade"))})`);
        ok(read("solli")._nameQuery === "solli" && JSON.stringify(search("solli")) === JSON.stringify(["Solli Butikk"]),
          `s-12ah2: a word in a name that nobody sells is a name search (${JSON.stringify(search("solli"))})`);
        memDb.prepare("DELETE FROM agents WHERE id = ?").run(sjokoladeriet);
        ok(read("sjokolade")._nameQuery === undefined && search("sjokolade").includes("Honninghuset"),
          `s-12ai: with no producer of that name, «sjokolade» finds the one that sells it (${JSON.stringify(search("sjokolade"))})`);
        mk("Sjokoladeriet", 58.1, 8.0, "Kristiansand");
        const withCategory = read("sjokolade egg");
        ok(withCategory._nameQuery === undefined && JSON.stringify(withCategory.categories) === JSON.stringify(["eggs"]),
          "s-12aj: «det kan også gjelde»: next to a category the search knows («sjokolade egg»), the word in a name makes no name search");
        const griniEgg = read("grini egg");
        ok(griniEgg._nameQuery === undefined && JSON.stringify(griniEgg.categories) === JSON.stringify(["eggs"]) && !search("grini egg").includes("Grini Mølle") && search("grini egg").includes("Eggebua"),
          `s-12aj2: nor does a whole word of a name: «grini egg» gives the producers with eggs, and not «Grini Mølle» (${JSON.stringify(search("grini egg"))})`);
        ok(orderNo.includes("Har søket også et ord for en kategori, som i «sjokolade egg», er det et vanlig søk etter kategorien.")
          && orderEn.includes("If the search also has a word for a category, as in «sjokolade egg», it is an ordinary search by the category."),
          "s-12aj3: the page says so, in both languages");
        ok(orderNo.includes("Det kan også gjelde når et ord du skriver, står i navnet til en produsent, men ikke når ordet er en vare som flere andre selger: Søker du bare etter «sjokolade», får du først produsentene med «sjokolade» i navnet, og så de andre som har sjokolade i varelista.")
          && orderEn.includes("It can also be the case when a word you write is in the name of a producer, but not when the word is a product that several others sell: if you search for «sjokolade» only, you first get the producers with «sjokolade» in their name, and then the others with chocolate on their product list."),
          "s-12ak: the page says what s-12ah to s-12aj show, in both languages");
      } finally {
        (marketplaceRegistry as any).discover = realDiscover;
        initMod.__setDbForTesting(prevMainDb as any);
        try { memDb.close(); } catch { /* closed */ }
      }
    }
    ok(orderNo.includes("trekkes rekkefølgen tilfeldig hver gang") && orderEn.includes("the order is drawn at random each time") && doc.rfbPageOrderBys.filter((o) => o.endsWith("RANDOM()")).length === 2,
      "s-13: «trekkes tilfeldig»: the two suggestion lists on a profile end in RANDOM()");
    // «På forsiden viser vi seks produsenter som er verifisert av eieren. Vi bytter dem ut hver dag, så alle får sin tur.»
    {
      ok(orderNo.includes("På forsiden viser vi seks produsenter som er verifisert av eieren. Vi bytter dem ut hver dag, så alle får sin tur.")
        && orderEn.includes("On the front page we show six producers verified by their owner. We change them every day, so everyone gets a turn.")
        && !/viss vekting|certain weighting/.test(orderNo + orderEn), "s-14: the page says how the front page chooses, in both languages");
      const { pickFrontPageProducers } = require("./seo") as typeof import("./seo");
      const producers = Array.from({ length: 20 }, (_, n) => ({ id: `eier-${n}`, name: `Gård ${n}`, isVerified: true, trustScore: n / 20, categories: [], location: {} }));
      const others = Array.from({ length: 20 }, (_, n) => ({ id: `andre-${n}`, name: `Annen ${n}`, isVerified: false, trustScore: 0.99, categories: [], location: {} }));
      const day = (n: number): string[] => pickFrontPageProducers([...others, ...producers], "no", Date.UTC(2026, 11, 23 + n, 11)).map((x) => x.id);
      const week = Array.from({ length: 7 }, (_, n) => day(n));
      ok(week.every((ids) => ids.length === 6 && new Set(ids).size === 6 && ids.every((id) => id.startsWith("eier-"))), "s-14b: «seks … verifisert av eieren»: six each day, and nobody the owner has not verified, whatever the trust score");
      ok(week.every((ids, n) => n === 0 || ids.join() !== week[n - 1].join()) && new Set(week.slice(0, 4).flat()).size === 20, "s-14c: «hver dag … alle får sin tur»: a new six each day, and all twenty within four days");
      same(day(0), pickFrontPageProducers([...others, ...producers].reverse(), "no", Date.UTC(2026, 11, 23, 20)).map((x) => x.id), "s-14d: the same six the whole day");
      const fly = fs.readFileSync(path.join(SRC, "..", "fly.toml"), "utf8");
      ok(/^\s*RFB_FORSIDE_V2_ENABLED = '1'/m.test(fly), "s-14e: the switch that makes the sentence true is on in production");
    }

    // Opplevagent: the website's search and the AI assistants' search, run on the same three experiences.
    const storeMod = require("../services/experience-store") as typeof import("../services/experience-store");
    const orders = withMemoryExperiencesDb(() => {
      const db = (require("../database/db-factory") as typeof import("../database/db-factory")).getDb("experiences");
      const ins = (row: Record<string, unknown>) => {
        const cols = Object.keys(row);
        db.prepare(`INSERT INTO experiences (${cols.join(", ")}) VALUES (${cols.map((c) => "@" + c).join(", ")})`).run(row);
      };
      const base = { category: "aktivitet", fylke: "Vestland", kommune: "Ullensvang", enrichment_state: "enriched", verification_status: "verified", created_at: "2026-11-01 10:00:00", updated_at: "2026-11-01 10:00:00" };
      // «kajakk» only in the description; sure of the details; no price, no booking link.
      ins({ ...base, id: "e1", slug: "alfa-fjordtur", title: "Alfa fjordtur", description: "Guidet tur på fjorden med kajakk og lunsj.", confidence: "high" });
      // «kajakk» in the title; less sure of the details; price and booking link.
      ins({ ...base, id: "e2", slug: "kajakk-i-hardanger", title: "Kajakk i Hardanger", description: "Padletur for nybegynnere.", confidence: "medium", price_from: 690, booking_url: "https://example.invalid/bestill" });
      // «kajakk» only in the description; sure of the details; price and booking link.
      ins({ ...base, id: "e3", slug: "zulu-padling", title: "Zulu padling", description: "Kajakk og SUP til leie.", confidence: "high", price_from: 300, booking_url: "https://example.invalid/leie" });
      return {
        web: storeMod.searchPublishedExperiences("kajakk", 60).map((r: any) => r.title as string),
        ai: (storeMod.discoverExperiences({ text_terms: ["kajakk"] } as any, 20) as any[]).map((r: any) => r.title as string),
      };
    });
    same(orders.web, ["Alfa fjordtur", "Zulu padling", "Kajakk i Hardanger"],
      "s-20: the website's search: the ones we are surest of first, then by title; a match in the title does not move a result up");
    same(orders.ai, ["Kajakk i Hardanger", "Zulu padling", "Alfa fjordtur"],
      "s-21: AI assistants: the match in the title first, then the ones we are surest of, then price and booking link");
    ok(orderOa.includes("Treffene sorteres ikke etter hvor godt de passer.") && orderOa.includes("får treffene i en annen rekkefølge enn søket på nettsiden")
      && JSON.stringify(orders.web) !== JSON.stringify(orders.ai), "s-22: the page says that the two orders differ, and they do");
    ok(orderOa.includes("Søker du fra siden til en kategori eller et fylke, står treffene derfra for seg, foran de andre.") && doc.oaWebsite.boostGroups.includes("(inBoost ? boosted : rest).push(r);"),
      "s-22b: «treffene derfra for seg, foran de andre»: the search page groups the hits from the page the search started on");
    const rank = (navn: string, producerType: string | null = null) =>
      storeMod.gardssalgQueryRank({ navn, slug: null, poststed: null, kommune: null, producer_type: producerType }, ["nordre", "gård"]);
    ok(rank("Nordre Gård") === 0 && rank("Nordre Gård Bryggeri") === 1 && rank("Bryggeriet Nordre Gård", "bryggeri") === 2 && rank("Søndre Gård") === null
      && rank("Nordre Gård Bryggeri", "bryggeri") === 1,
      "s-23: gårdssalg for AI assistants: the exact name, then a name that starts with it, then the rest; the kind of producer moves nobody");
    ok(orderOa.includes("På sidene for fylke og kommune kan du velge «Nærmest deg først».") && oaSrc.includes("Nærmest deg først</button>")
      && /href="\$\{buildSortToggleUrl\(sokQueryForToggle, true\)\}"[^>]*>Avstand<\/a>/.test(oaSrc),
      "s-24: the two choices the page names («Nærmest deg først», sorting by distance in the search) are on the website");

    // Opplevagent, AI assistants: a place given as a name and as a position, and the tools against the search functions.
    await withMemoryExperiencesDbAsync(async (fresh) => {
      const db = fresh.dbFactory.getDb("experiences");
      const ins = (table: string, row: Record<string, unknown>) => {
        const cols = Object.keys(row);
        db.prepare(`INSERT INTO ${table} (${cols.join(", ")}) VALUES (${cols.map((c) => "@" + c).join(", ")})`).run(row);
      };
      // Three experiences and three producers in Bergen, 18, 9 and 1 km north of the centre (60.3913, 5.3221).
      const centre = { lat: 60.3913, lng: 5.3221 };
      const exp = { category: "aktivitet", fylke: "Vestland", kommune: "Bergen", enrichment_state: "enriched", verification_status: "verified", confidence: "high", geo_precision: "address", description: "Tur.", created_at: "2026-11-01 10:00:00", updated_at: "2026-11-01 10:00:00" };
      ins("experiences", { ...exp, id: "e1", slug: "alfa-tur", title: "Alfa tur", loc_lat: 60.553, loc_lon: 5.3221 });
      ins("experiences", { ...exp, id: "e2", slug: "midt-tur", title: "Midt tur", loc_lat: 60.472, loc_lon: 5.3221 });
      ins("experiences", { ...exp, id: "e3", slug: "zulu-tur", title: "Zulu tur", loc_lat: 60.4, loc_lon: 5.3221 });
      const prov = { vertical: "experiences", brreg_verified: 1, brreg_active: 1, products: '["Eplesider"]', producer_type: "cideri", enrichment_state: "raw", verification_status: "verified", source: "test-fixture", confidence: "medium", booking_live: 0, fylke: "Vestland", kommune: "Bergen", poststed: "Bergen", geocode_confidence: "high", created_at: "2026-10-01 08:00:00" };
      ins("experience_providers", { ...prov, id: "p1", navn: "Alfa Sideri", slug: "alfa-sideri", org_nr: "918300001", epost: "post@alfa-sideri.example.no", lat: 60.553, lon: 5.3221 });
      ins("experience_providers", { ...prov, id: "p2", navn: "Midt Sideri", slug: "midt-sideri", org_nr: "918300002", epost: "post@midt-sideri.example.no", lat: 60.472, lon: 5.3221 });
      ins("experience_providers", { ...prov, id: "p3", navn: "Zulu Sideri", slug: "zulu-sideri", org_nr: "918300003", epost: "post@zulu-sideri.example.no", lat: 60.4, lon: 5.3221 });
      const position = { lat: centre.lat, lng: centre.lng, radius_km: 50 };
      const titles = (filter: Record<string, unknown>) => (fresh.store.discoverExperiences(filter as any, 20) as any[]).map((r) => r.title as string);
      const producers = (filter: Record<string, unknown>) => (fresh.store.searchGardssalgProviders(filter as any, 20, { surface: "mcp" }) as any[]).map((r) => r.navn as string);
      const fn = {
        kommune: titles({ kommune: "Bergen" }), fylke: titles({ fylke: "Vestland" }), position: titles(position),
        gsKommune: producers({ kommune: "Bergen" }), gsFylke: producers({ fylke: "Vestland" }), gsPosition: producers(position),
      };
      same([fn.kommune, fn.fylke], [["Alfa tur", "Midt tur", "Zulu tur"], ["Alfa tur", "Midt tur", "Zulu tur"]],
        "s-25: experiences, the place given as the name of a municipality or a county: the order «over» (here by title), the nearest is last");
      same(fn.position, ["Zulu tur", "Midt tur", "Alfa tur"], "s-25b: experiences, the place given as a position: the nearest first");
      ok(orderOa.includes("Oppgir assistenten en posisjon (koordinater), kommer de nærmeste først. Oppgir den bare navnet på en kommune eller et fylke, får den treffene derfra i rekkefølgen over.")
        && !orderOa.includes("Oppgir assistenten et sted, kommer de nærmeste først"), "s-25c: the page says both, and no longer «oppgir assistenten et sted»");
      same([fn.gsKommune, fn.gsFylke], [["Alfa Sideri", "Midt Sideri", "Zulu Sideri"], ["Alfa Sideri", "Midt Sideri", "Zulu Sideri"]],
        "s-26: gårdssalg, the place given as a name: by name, the nearest is last");
      same(fn.gsPosition, ["Zulu Sideri", "Midt Sideri", "Alfa Sideri"], "s-26b: gårdssalg, the place given as a position: the nearest first");
      ok(orderOa.includes("Oppgir den bare navnet på en kommune eller et fylke, får den produsentene derfra i rekkefølgen over."), "s-26c: the page says so for gårdssalg too");

      // The tools AI assistants call give the same order as the search functions.
      const { server, tools } = toolCatcher();
      fresh.mcp.registerExperienceTools(server, () => "test-client", () => undefined);
      const allTitles = ["Alfa tur", "Midt tur", "Zulu tur"];
      const allProducers = ["Alfa Sideri", "Midt Sideri", "Zulu Sideri"];
      const toolCases: Array<[string, Record<string, unknown>, string[], string[]]> = [
        ["discover_experiences", { kommune: "Bergen" }, allTitles, fn.kommune],
        ["discover_experiences", position, allTitles, fn.position],
        ["discover_gardssalg", { kommune: "Bergen" }, allProducers, fn.gsKommune],
        ["discover_gardssalg", position, allProducers, fn.gsPosition],
      ];
      for (const [tool, args, names, fromFunction] of toolCases) {
        const answer = toolText(await tools.get(tool)!(args, {}));
        const shown = namesInOrder(answer, names);
        same(shown, fromFunction, `s-31: ${tool} ${JSON.stringify(args)}: the answer lists the hits in the order the search function returns them${shown.length ? "" : ` (the answer began: ${answer.slice(0, 400).replace(/\s+/g, " ")})`}`);
      }
    });

    // ── r: routes, links and sitemap follow the flag ─────────────────────
    ok(/if \(isProdusentloftetEnabled\(\)\) addEntry\(SLIK_RANGERER_VI_PATH,/.test(seoSrc), "r-01: RFB sitemap: the entry is added only while the flag is on");
    ok(/\.\.\.\(isProdusentloftetEnabled\(\) \? \[\{ p: SLIK_RANGERER_VI_PATH,/.test(oaSrc), "r-02: Opplevagent sitemap: the entry is added only while the flag is on");
    ok(/citySlug === "slik-rangerer-vi"/.test(seoSrc), "r-03: «slik-rangerer-vi» is reserved, never a city page");
    ok(read("i18n/middleware.ts").includes('"/slik-rangerer-vi"'), "r-04: /en/slik-rangerer-vi is a localized path");

    // shell() reads the site config, as at boot.
    const { loadConfigsAtBoot } = require("../config/vertical-config") as typeof import("../config/vertical-config");
    try { loadConfigsAtBoot(); } catch { /* already loaded by another suite */ }
    const seo = require("./seo") as any;
    const seoRouter = seo.default;
    const oaRouter = (require("./experiences-seo") as any).default;
    const kjop = require("./rfb-kjopsvilkar") as typeof import("./rfb-kjopsvilkar");

    delete process.env[FLAG];
    const offNo = invokeGet(seoRouter, "/slik-rangerer-vi", "no");
    ok(offNo.found && offNo.status === 404 && !offNo.body.includes('data-page="slik-rangerer-vi"'), "r-10: RFB, flag off: 404, and not the page");
    const offOa = invokeGet(oaRouter, "/slik-rangerer-vi");
    ok(offOa.found && offOa.nextCalled && offOa.body === "", "r-11: Opplevagent, flag off: the route passes on (the site's 404 answers)");
    ok(seo.slikRangererViFooterLink("no") === "" && seo.slikRangererViFooterLink("en") === "", "r-12: RFB footer, flag off: no link");
    const kjopOffNo = kjop.renderKjopsvilkarContent("no");
    const kjopOffEn = kjop.renderKjopsvilkarContent("en");
    ok(!kjopOffNo.includes("/slik-rangerer-vi") && !kjopOffEn.includes("/slik-rangerer-vi"), "r-13: terms of purchase, flag off: no link");
    process.env[FLAG] = "0";
    ok(kjop.renderKjopsvilkarContent("no") === kjopOffNo && invokeGet(seoRouter, "/slik-rangerer-vi", "no").status === 404, "r-14: flag «0» is off");

    process.env[FLAG] = "1";
    const onNo = invokeGet(seoRouter, "/slik-rangerer-vi", "no");
    const onEn = invokeGet(seoRouter, "/slik-rangerer-vi", "en");
    ok(onNo.status === 200 && onNo.body.includes('data-page="slik-rangerer-vi"') && onNo.body.includes("<title>Slik rangerer vi | Rett fra Bonden</title>"), "r-20: RFB NO, flag on: 200 with the page");
    ok(onEn.status === 200 && onEn.body.includes("How we rank") && onEn.body.includes('<html lang="en"'), "r-21: RFB EN, flag on: 200, English");
    ok(/<link rel="canonical" href="[^"]*\/slik-rangerer-vi"/.test(onNo.body) && /<link rel="canonical" href="[^"]*\/en\/slik-rangerer-vi"/.test(onEn.body), "r-22: canonical per language");
    ok(!/noindex/.test((onNo.body.match(/<meta name="robots"[^>]*>/) || [""])[0]), "r-23: the page is indexable");
    const onOa = invokeGet(oaRouter, "/slik-rangerer-vi");
    ok(onOa.status === 200 && !onOa.nextCalled && onOa.body.includes("<h1>Slik rangerer vi</h1>") && onOa.body.includes("<title>Slik rangerer vi — Opplevagent</title>"), "r-24: Opplevagent, flag on: 200 with the page");
    ok(/<link rel="canonical" href="[^"]*\/slik-rangerer-vi">/.test(onOa.body), "r-25: Opplevagent canonical");
    const onOaRule7 = visibleText(onOa.body).match(RULE_7);
    ok(/<footer>/.test(onOa.body) && !onOaRule7, `r-25b: the whole Opplevagent page, footer included: no word from rule 7${onOaRule7 ? ` (found «${onOaRule7[0]}»)` : ""}`);
    ok((oaSrc.match(/plainFooter: true/g) || []).length === 1 && oaSrc.includes('${seo?.plainFooter ? "" : ` &middot; <a href="/.well-known/agent-card.json">Agent Card</a>`}'),
      "r-25c: only this page leaves the link out of the footer; the other pages keep theirs as it was");
    ok(/<a href="\/slik-rangerer-vi">Slik rangerer vi<\/a>/.test(seo.slikRangererViFooterLink("no")) && /<a href="\/en\/slik-rangerer-vi">How we rank<\/a>/.test(seo.slikRangererViFooterLink("en")), "r-26: RFB footer, flag on: the link, per language");
    ok(onNo.body.split('href="/slik-rangerer-vi"').length - 1 >= 1 && /<footer[\s\S]*href="\/slik-rangerer-vi"/.test(onNo.body), "r-27: the link is in the rendered footer");
    ok(/<a href="\/slik-rangerer-vi">Slik rangerer vi<\/a>/.test(kjop.renderKjopsvilkarContent("no")) && /<a href="\/en\/slik-rangerer-vi">How we rank<\/a>/.test(kjop.renderKjopsvilkarContent("en")), "r-28: terms of purchase, flag on: the link under «Slik sorteres tilbudene»");
    const oaPage = withMemoryExperiencesDb(() => invokeGet(oaRouter, "/for-tilbydere"));
    ok(/<footer[\s\S]*<a href="\/slik-rangerer-vi">Slik rangerer vi<\/a>/.test(oaPage.body), "r-29: Opplevagent footer, flag on: the link");
    delete process.env[FLAG];
    ok(!invokeGet(oaRouter, "/for-tilbydere").body.includes("/slik-rangerer-vi"), "r-30: Opplevagent footer, flag off: no link");
  } catch (err: any) {
    failed++;
    failures.push("unexpected error: " + String(err?.stack || err));
  } finally {
    if (prevFlag === undefined) delete process.env[FLAG]; else process.env[FLAG] = prevFlag;
  }
  return { passed, failed, failures };
}

if (require.main === module) {
  runSlikRangererViTests({ log: true }).then((r) => {
    console.info(`\n${r.passed} passed, ${r.failed} failed`);
    if (r.failed) { for (const f of r.failures) console.info("  - " + f); process.exit(1); }
    process.exit(0);
  });
}
