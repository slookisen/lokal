/**
 * slik-rangerer-vi.test.ts — the public page «Slik rangerer vi» (A2A
 * dev-request 2026-12-15-produsentloftet-p1-loftet-og-tekstene, P1-2, AK2).
 *
 *   c-*  THE CODE THE PAGE DESCRIBES. The ordering statements are read from
 *        the source files and compared with RANKING_CODE_DOCUMENTED. A new
 *        factor, a changed weight or a new sort fails here until the page and
 *        the snapshot are updated (changed wording goes to Daniel).
 *   p-*  NO PAYMENT VALUE IN ANY ORDERING. The same code, with comments
 *        removed, names nothing that is paid for.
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
const PAYMENT = /\b(paid|sponsor\w*|boost\w*|premium|subscription\w*|commission\w*|provisjon\w*|betal\w*|annonse\w*|advert\w*|billing|stripe|vipps|promoted|featured|fees?)\b/i;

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
    same(linesWith(discover, /\.sort\(/), doc.rfbDiscoverSorts, "c-02: discover(): every sort is documented");
    same(matches(active, /ORDER BY [A-Za-z_ ,]+/g), doc.rfbListOrderBy, "c-03: getActiveAgents(): the list order is documented");
    same(matches(legacyTrust, /score \+= [^;\n]*;/g), doc.rfbLegacyTrustTerms, "c-04: recalculateTrustScore(): every term is documented");
    same(TRUST_SCORE_WEIGHTS, doc.trustWeights, "c-05: the trust-score weights are documented");
    ok(Math.abs(Object.values(TRUST_SCORE_WEIGHTS).reduce((a, b) => a + b, 0) - 1) < 1e-9, "c-06: the trust-score weights sum to 1");
    const nameSortLines = withoutComments(nameMatch).split("\n").map((l) => l.trim());
    const nameSortAt = nameSortLines.indexOf("results.sort((a, b) => {");
    same(nameSortAt < 0 ? [] : nameSortLines.slice(nameSortAt, nameSortLines.indexOf("});", nameSortAt) + 1), doc.rfbNameMatchSort,
      "c-07: buildNameMatchResults(): the name-match comparator is documented");
    ok(linesWith(nameMatch, /\.sort\(/).length === 1, "c-07b: buildNameMatchResults() has that one sort");
    ok((withoutComments(registry).match(/this\.calculateRelevance\(/g) || []).length === 2
      && linesWith(discover, /this\.calculateRelevance\(/).length === 1 && linesWith(nameMatch, /this\.calculateRelevance\(/).length === 1,
      "c-07c: calculateRelevance() is called only from discover() and buildNameMatchResults()");

    const offers = read("services/catalog-offers.ts");
    same(linesWith(offers, /\.sort\(/), doc.rfbOfferSorts, "c-08: catalog-offers.ts: every sort is documented (offers by distance)");

    const store = read("services/experience-store.ts");
    const cardOrder = (store.match(/const CARD_ORDER =\s*"([^"]*)";/) || ["", ""])[1];
    const dataOrder = (store.match(/const DISCOVER_DATA_COMPLETE_ORDER =\s*"([^"]*)";/) || ["", ""])[1];
    const oaDiscover = functionBody(store, "function queryDiscoverExperiences(");
    const gsList = functionBody(store, "export function listGardssalgProviders(");
    const gsSearch = functionBody(store, "export function searchGardssalgProviders(");
    ok(oaDiscover.length > 0 && gsList.length > 0 && gsSearch.length > 0, "c-10: the three Opplevagent ordering functions are found in experience-store.ts");
    same(cardOrder, doc.oaOrder.cardOrder, "c-11: CARD_ORDER (lists) is documented");
    same(dataOrder, doc.oaOrder.dataCompleteOrder, "c-12: DISCOVER_DATA_COMPLETE_ORDER is documented");
    same(linesWith(oaDiscover, /^ORDER BY /), [doc.oaOrder.discoverOrderBy], "c-13: queryDiscoverExperiences(): the ORDER BY is documented");
    same(linesWith(oaDiscover, /\.sort\(/), doc.oaDiscoverSorts, "c-14: queryDiscoverExperiences(): every sort is documented");
    same([...matches(gsList, /ORDER BY [A-Za-z_ ,]+/g), ...matches(gsSearch, /ORDER BY [A-Za-z_ ,]+/g), ...linesWith(gsSearch, /\.sort\(/)],
      doc.oaGardssalgOrder, "c-15: gårdssalg list and search: ORDER BY and sorts are documented");

    // ── p: no payment value in any ordering ──────────────────────────────
    const trustService = read("services/trust-score-service.ts");
    const orderingCode: Array<[string, string]> = [
      ["calculateRelevance()", relevance], ["discover()", discover], ["buildNameMatchResults()", nameMatch], ["getActiveAgents()", active],
      ["recalculateTrustScore()", legacyTrust], ["trust-score-service.ts", trustService], ["catalog-offers.ts", offers],
      ["CARD_ORDER", cardOrder], ["DISCOVER_DATA_COMPLETE_ORDER", dataOrder],
      ["queryDiscoverExperiences()", oaDiscover], ["listGardssalgProviders()", gsList], ["searchGardssalgProviders()", gsSearch],
    ];
    for (const [name, code] of orderingCode) {
      const hit = withoutComments(code).match(PAYMENT);
      ok(!hit, `p-01: ${name} names nothing that is paid for${hit ? ` (found «${hit[0]}»)` : ""}`);
    }
    ok(PAYMENT.test("ORDER BY sponsored_rank DESC") && PAYMENT.test("score += 0.2 * agent.boost") && PAYMENT.test("betalt plass") && !PAYMENT.test("e.price_from IS NOT NULL"),
      "p-02: the word list finds «sponsored», «boost» and «betalt», and leaves a listed price alone");

    // ── t: the page text ─────────────────────────────────────────────────
    const no = mod.renderSlikRangererViRfb("no", {} as NodeJS.ProcessEnv);
    const en = mod.renderSlikRangererViRfb("en", {} as NodeJS.ProcessEnv);
    const oa = mod.renderSlikRangererViOpplevagent();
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
    ok(mod.SLIK_RANGERER_VI_PATH === "/slik-rangerer-vi", "t-11: the path");

    // ── r: routes, links and sitemap follow the flag ─────────────────────
    const seoSrc = read("routes/seo.ts");
    const oaSrc = read("routes/experiences-seo.ts");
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
