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
 *   p-*  NO PAYMENT VALUE IN ANY ORDERING. The same code, with comments
 *        removed and identifiers split into words (is_paid, isPaid), names
 *        nothing that is paid for.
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

/** Every statement that calls `.sort(`, whole: from the start of its line to the parenthesis that closes the call, so the comparator's body is part of it. */
function sortStatements(code: string): string[] {
  const c = withoutComments(code);
  const out: string[] = [];
  let at = 0;
  for (;;) {
    const i = c.indexOf(".sort(", at);
    if (i < 0) break;
    let depth = 0;
    let j = i + 5;
    for (; j < c.length; j++) {
      if (c[j] === "(") depth++;
      else if (c[j] === ")" && --depth === 0) break;
    }
    out.push(one(c.slice(c.lastIndexOf("\n", i) + 1, j + 1)));
    at = j + 1;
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
const PAYMENT = /\b(paid|pay|sponsor\w*|boost\w*|premium|subscription\w*|commission\w*|provisjon\w*|betal\w*|annonse\w*|advert\w*|billing|stripe|vipps|promoted|plans?|partner\w*|placement\w*|fees?)\b/i;

/**
 * The code as words: comments removed, and identifiers split at `_` and at
 * a capital letter, so `is_paid`, `isPaid` and `planTierBonus` are found.
 * One name is left out first: `payment_methods` is a field of the profile
 * (how a buyer can pay the producer), one of the fields «filled in» counts.
 */
function codeWords(code: string): string {
  return withoutComments(code).replace(/payment_methods/g, " ").replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/_/g, " ");
}

function paymentWordIn(code: string): string | null {
  const hit = codeWords(code).match(PAYMENT);
  return hit ? hit[0] : null;
}

/** The text of the ordering sections of a page: from its first `<h2` to the heading with id `stopId` (the section about tools, which is not about order). */
function orderingText(html: string, stopId: string): string {
  const from = html.indexOf("<h2");
  const to = html.indexOf(`<h2 id="${stopId}"`);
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
 */
const ORDERING_TEXT_FINGERPRINTS = { no: "5ba02c7b470a2b26", en: "e4ce932212c4a6d5", oa: "849de314d53d3a04" };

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
      pageCalls: linesWith(oaSrc, /rows = searchPublishedExperiences\(|rows = listPublishedExperiences\(\{\}, 60|const sortDistance =/),
      pageSorts: sortStatements(oaSrc),
    }, doc.oaWebsite, "c-16: the Opplevagent website's search and lists: order, calls and sorts are documented");
    ok(orderByClauses(oaSrc).length === 0 && !/RANDOM\(/.test(withoutComments(oaSrc)), "c-16b: routes/experiences-seo.ts has no ORDER BY and no RANDOM() of its own");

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

    // ── s: the text and the code say the same ────────────────────────────
    const orderNo = orderingText(no, "likt");
    const orderEn = orderingText(en, "equal");
    const orderOa = orderingText(oa, "likt");
    ok(orderNo.length > 1500 && orderEn.length > 1500 && orderOa.length > 1000, "s-00a: the ordering sections are found on all three pages");
    same({ no: fingerprint(orderNo), en: fingerprint(orderEn), oa: fingerprint(orderOa) }, ORDERING_TEXT_FINGERPRINTS,
      "s-00: the ordering text is the wording sent to Daniel (a changed sentence needs his approval, then a new fingerprint)");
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
    ok(orderNo.includes("det kan veie tyngre enn noen kilometers forskjell i avstand") && orderEn.includes("it can outweigh a difference of some kilometres in distance")
      && rel(producer({ trustScore: 0.95, isVerified: true, location: kmNorth(12) }), honeyNearOslo) > rel(producer({ location: kmNorth(2) }), honeyNearOslo),
      "s-11: «kan veie tyngre enn noen kilometer»: an owner's well-kept profile 12 km away comes before a bare one 2 km away");
    ok(rel(producer({ trustScore: 0.95, isVerified: true, location: kmNorth(19) }), honeyNearOslo) < rel(producer({ location: kmNorth(1) }), honeyNearOslo)
      && rel(producer({ location: kmNorth(2) }), honeyNearOslo) > rel(producer({ location: kmNorth(12) }), honeyNearOslo),
      "s-11b: «oppgir du et sted, teller avstanden»: the nearer of two equal profiles comes first, and 18 km outweighs the profile");
    ok(orderNo.includes("viser vi inntil ti produsenter") && orderEn.includes("we show up to ten producers") && doc.rfbNameSearch.some((l) => l.includes(".slice(0, 10)")),
      "s-12: «inntil ti» is the cut in the name search");
    ok(orderNo.includes("trekkes rekkefølgen tilfeldig hver gang") && orderEn.includes("the order is drawn at random each time") && doc.rfbPageOrderBys.filter((o) => o.endsWith("RANDOM()")).length === 2,
      "s-13: «trekkes tilfeldig»: the two suggestion lists on a profile end in RANDOM()");
    ok(orderNo.includes("profiler med en viss vekting eller mer") && doc.rfbFeaturedFilter.length === 1 && doc.rfbFeaturedFilter[0].includes("a.trustScore >= 0.35"),
      "s-14: «en viss vekting eller mer»: the front page's selection has a threshold");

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
