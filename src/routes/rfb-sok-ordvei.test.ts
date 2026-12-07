/**
 * rfb-sok-ordvei.test.ts — A2A dev-request
 * 2026-11-06-rfb-sok-mengde-flerord-og-treffvisning, slice B (the word path of
 * findOffers: lokal_find_offers, GET /api/marketplace/catalog/offers, /handleliste),
 * built under the board decision of 2026-12-07:
 * - the whole phrase is tried first; when it has hits the answer is main's,
 *   byte for byte;
 * - only when it found nothing may the word path remove words, and only words
 *   of OFFERS_WORD_PATH_REMOVABLE (intent words and «norsk»; pinned here);
 * - 1–2 words of letters only (each ≥ 3) must be left, and all of them must
 *   match the SAME product name;
 * - never with a negation, exception, zero or reduced amount anywhere
 *   (hasProtectedSearchClaim, hardened here: NFKC, dotless «ı», «-redusert»,
 *   «-arm», «-lett», «-less», «-løs» …), nor outside the whitelist
 *   (isPlainSearchText).
 *
 * "Main's answer" is findOffers with `wholePhraseOnly` (the whole-phrase
 * lookup alone, which is main's code path). The claim table of slice A
 * (rfb-sok-mengde-flerord.test.ts TABLE) runs once on its own and once with
 * every removable word before and after it, and must show zero deviations.
 *
 * Data: slice A's fixtures plus a few rows of its own, in an in-memory DB with
 * the production schema (restored in finally).
 *
 * Exported runRfbSokOrdveiTests({log}) -> TestSummary; wired into tests/test.ts.
 * Standalone: npx tsx src/routes/rfb-sok-ordvei.test.ts
 */

import Database from "better-sqlite3";
import { __setDbForTesting, __initSchemaForTesting, __peekDbForTesting } from "../database/init";
import { __setGeocodingFetchForTesting, __clearGeocodeCacheForTesting } from "../services/geocoding-service";
import { seedCategoryLabelOfferFixtures, sqliteTimestamp, type Seed } from "./rfb-kategorietiketter-ikke-tilbud.test";
import { callRoute } from "./rfb-kategoritreff-i-offers.test";
import { SEEDS as SLICE_A_SEEDS, TABLE as SLICE_A_TABLE } from "./rfb-sok-mengde-flerord.test";

export interface TestSummary {
  passed: number;
  failed: number;
  failures: string[];
}

const O = { lat: 59.9139, lng: 10.7522 }; // Oslo (geocoding-service MAJOR_CITIES)
const id = (n: number) => `1f000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const near = (dLat: number) => ({ lat: O.lat - dLat, lng: O.lng });
const p = (name: string, category: string, priceNok: number) =>
  ({ products: [{ name, category, price: `${priceNok} kr` }], catalog: [{ name, priceNok }] });

const LAKS = "Laksebua Fixture";
const FERSKLAKS = "Ferskfisk Fixture";
const SUKKERRED = "Sukkerredusert Sylteri Fixture";
const LAKTOSEARM = "Laktosearm Meieri Fixture";
const FETTRED = "Fettredusert Meieri Fixture";
const HJEMME = "Hjemmesylteri Fixture";

/** Slice A's fixtures plus rows a word-by-word reading would find for a claim or a «fersk»/«hjemmelaget» phrase. */
const SEEDS: Seed[] = [
  ...SLICE_A_SEEDS,
  { id: id(31), name: LAKS, ...near(0.004), city: "Oslo", categories: ["fish"], ...p("Laks", "fish", 300) },
  { id: id(32), name: FERSKLAKS, ...near(0.008), city: "Oslo", categories: ["fish"], ...p("Fersk laks", "fish", 350) },
  { id: id(33), name: SUKKERRED, ...near(0.012), city: "Oslo", categories: ["bakery"], ...p("Sukkerredusert syltetøy", "bakery", 70) },
  { id: id(34), name: LAKTOSEARM, ...near(0.016), city: "Oslo", categories: ["dairy"], ...p("Laktosearm melk", "dairy", 30) },
  { id: id(35), name: FETTRED, ...near(0.020), city: "Oslo", categories: ["dairy"], ...p("Fettredusert yoghurt, sukkerlett", "dairy", 45) },
  { id: id(36), name: HJEMME, ...near(0.024), city: "Oslo", categories: ["bakery"], ...p("Syltetøy av jordbær", "bakery", 80) },
];

/** The pinned word path list (catalog-offers.ts OFFERS_WORD_PATH_REMOVABLE). Changing it means changing this too. */
const PINNED_REMOVABLE = ["jeg", "vil", "ha", "kjøpe", "finn", "søk", "hvor", "norsk"];

/** Claim words that must never be on the list. */
const NEVER_REMOVABLE = ["fersk", "ferske", "hjemmelaget", "kortreist", "økologisk", "økologiske", "organic", "debio", "ekte", "ren",
  "naturlig", "lokal", "lokale", "uten", "ikke", "fri", "lite", "lavt", "null", "annet", "enn", "other", "than", "but", "med", "og", "i"];

/** Pinned reduced-amount endings (search-claim-guard.ts SEARCH_REDUCED_AMOUNT_SUFFIXES). */
const PINNED_REDUCED_SUFFIXES = ["redusert", "reduserte", "arm", "arme", "lett", "light", "less", "løs", "løse", "løst", "laus", "lause"];

/** Claim phrases on top of slice A's table (review N1 on lokal#1755, and two-word claims a word path could reach). */
const EXTRA_CLAIMS = [
  "sukkerredusert syltetøy", "syltetøy sukkerredusert", "laktosearm melk", "fettredusert yoghurt", "yoghurt sukkerlett",
  "sukkerfri saft", "sukkerfritt syltetøy", "glutenfritt brød", "brød glutenfritt", "lavt saltinnhold", "saltinnhold lavt",
  "sukker uten", "uten gluten", "ikke sukker", "gluten ikke", "laktosefri melk", "sugarless jam", "sukkerløs saft",
  // Full-width and dotless forms the NFC-only guard missed.
  "brød ｕｔｅｎ gluten", "ｕｔｅｎ gluten", "brød ıkke gluten", "ıkke gluten", "ｓｕｋｋｅｒｒｅｄｕｓｅｒｔ syltetøy",
  "ｌａｋｔｏｓｅａｒｍ melk", "ｇｌｕｔｅｎｆｒｉｔｔ brød", "syltetøy ｌｉｔｅ sukker", "brød ｍｅｄ ０ｇ gluten",
];

export async function runRfbSokOrdveiTests(opts: { log?: boolean } = {}): Promise<TestSummary> {
  const log = opts.log ?? false;
  let passed = 0;
  let failed = 0;
  const failures: string[] = [];

  function assertTrue(cond: boolean, label: string): void {
    if (cond) { passed++; if (log) console.log(`  ✓ ${label}`); }
    else { failed++; failures.push(`✗ ${label}`); if (log) console.log(`  ✗ ${label}`); }
  }
  function assertEq(actual: unknown, expected: unknown, label: string): void {
    assertTrue(JSON.stringify(actual) === JSON.stringify(expected),
      `${label} (expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)})`);
  }

  const guard = require("../utils/search-claim-guard") as typeof import("../utils/search-claim-guard");
  const { splitQueryQuantity } = require("../utils/query-quantity") as typeof import("../utils/query-quantity");
  const co = require("../services/catalog-offers") as typeof import("../services/catalog-offers");

  // ══════════════════════════════════════════════════════════════
  // The lists (pure)
  // ══════════════════════════════════════════════════════════════
  {
    assertEq([...co.OFFERS_WORD_PATH_REMOVABLE], PINNED_REMOVABLE, "list: OFFERS_WORD_PATH_REMOVABLE is the pinned whitelist");
    assertEq(NEVER_REMOVABLE.filter((w) => co.OFFERS_WORD_PATH_REMOVABLE.has(w)), [],
      "list: no claim word («fersk», «hjemmelaget», «kortreist», «økologisk», «ekte», «lokal» …) and no guard word is removable");
    assertEq([co.OFFERS_WORD_PATH_MAX_WORDS, co.OFFERS_WORD_PATH_MIN_WORD_LENGTH], [2, 3], "list: at most 2 words left, each ≥ 3 letters");
    assertEq([...guard.SEARCH_REDUCED_AMOUNT_SUFFIXES], PINNED_REDUCED_SUFFIXES, "guard: SEARCH_REDUCED_AMOUNT_SUFFIXES is the pinned list");
  }

  // ══════════════════════════════════════════════════════════════
  // Guard hardening (review N1 on lokal#1755)
  // ══════════════════════════════════════════════════════════════
  {
    const kinds = (qs: string[]) => qs.map((q) => guard.searchClaimIn(q)?.kind ?? null);
    assertEq(kinds(["sukkerredusert syltetøy", "fettreduserte", "laktosearm melk", "fettarme", "sukkerlett", "sugarlight", "sugarless jam",
      "sukkerløs", "sukkerløse", "fettløst", "sukkerlaus"]), Array(11).fill("reduced"),
    "guard: compounds with a reduced/absent-amount ending («-redusert», «-arm», «-lett», «-light», «-less», «-løs», «-laus») count");
    assertEq(kinds(["sukkerfri", "laktosefrie", "glutenfritt", "sugarfree"]), Array(4).fill("negation"), "guard: «-fri», «-frie», «-fritt», «-free» still count");
    assertEq(kinds(["brød ｕｔｅｎ gluten", "ｉｋｋｅ", "ｌｉｔｅ sukker", "ｓｕｋｋｅｒｒｅｄｕｓｅｒｔ", "ｇｌｕｔｅｎｆｒｉｔｔ", "０ｇ gluten", "ｎｕｌｌ sukker"]),
      ["negation", "negation", "reduced", "reduced", "negation", "zero", "zero"], "guard: full-width forms count (NFKC)");
    assertEq(kinds(["brød ıkke gluten", "IKKE", "ıngen", "lıte sukker", "unntatt", "wıthout"]),
      ["negation", "negation", "negation", "reduced", "negation", "negation"], "guard: the dotless «ı» reads as «i»");
    assertEq(kinds(["farm egg", "varm", "alarm", "sjarm", "kotelett", "svinekotelett", "omelett", "lettmelk", "lettrømme", "delight",
      "unless", "honning", "biff", "lam", "laks", "syltetøy"]), Array(16).fill(null),
    "guard: «farm», «varm», «alarm», «kotelett», «omelett», «lettmelk» and plain products hold no claim");
    // A guard change may only make slice A more conservative: these phrases now keep their quantity, as main reads them.
    const nowWhole = ["sukkerredusert syltetøy 1kg", "laktosearm melk 1 l", "1 kg ｕｔｅｎ sukker", "ıkke biff 1kg", "sugarless jam 500 g"];
    assertEq(nowWhole.map((q) => splitQueryQuantity(q)), nowWhole.map((q) => ({ product: q, quantities: [] })),
      "guard → slice A: a phrase with a hardened claim form is read whole, as main reads it (no quantity taken out)");
    assertEq(splitQueryQuantity("svinekotelett 1kg"), { product: "svinekotelett", quantities: ["1kg"] },
      "guard → slice A: «svinekotelett 1kg» still loses its quantity (no false «-lett»)");
  }

  // ══════════════════════════════════════════════════════════════
  // offersWordPath (pure)
  // ══════════════════════════════════════════════════════════════
  {
    const cases: Array<[string, string[] | null]> = [
      ["norsk lam", ["lam"]],
      ["Norsk Lam", ["Lam"]],
      ["NORSK lam", ["lam"]],
      ["jeg vil kjøpe honning", ["honning"]],
      ["finn tørrmodnet biff", ["tørrmodnet", "biff"]],
      ["hvor søk lam", ["lam"]],
      ["SØK honning", ["honning"]],
      ["jeg vil ha økologisk honning", ["økologisk", "honning"]],
      ["norsk fersk laks", ["fersk", "laks"]],
      // Nothing removed: the whole phrase is all there is (main's answer).
      ["økologisk honning", null],
      ["butchers cut biff", null],
      ["biff tørrmodnet", null],
      ["lam", null],
      ["fersk laks", null],
      // Too many or too short words left, or not letters only.
      ["jeg vil ha tørrmodnet biff indrefilet", null],
      ["norsk lam biff kjøtt", null],
      ["jeg vil ha butchers cut biff", null],
      ["norsk ost", ["ost"]],
      ["norsk is", null],
      ["norsk øl", null],
      ["norsk 500", null],
      ["norsk", null],
      ["jeg vil ha", null],
      ["norske lam", null],
      // Guards.
      ["norsk brød uten gluten", null],
      ["norsk glutenfritt brød", null],
      ["norsk sukker uten", null],
      ["jeg vil ha lite sukker", null],
      ["norsk sukkerredusert syltetøy", null],
      ["norsk laktosearm melk", null],
      ["norsk ıkke gluten", null],
      ["norsk ｕｔｅｎ gluten", null],
      ["norsk brød -gluten", null],
      ["norsk-lam", null],
      ["norsk lam", null],
      ["norsk annet enn sukker", null],
      ["norsk 0g sukker", null],
    ];
    assertEq(cases.map(([q]) => co.offersWordPath(q)), cases.map(([, w]) => w),
      "offersWordPath: only whitelisted words are removed; 1–2 words of ≥ 3 letters left; never with a claim or outside the whitelist");
  }

  const prevDb = __peekDbForTesting();
  const conn = new Database(":memory:");
  conn.pragma("journal_mode = DELETE");
  conn.pragma("foreign_keys = ON");
  __setDbForTesting(conn as any);
  __initSchemaForTesting(conn as any);
  seedCategoryLabelOfferFixtures(conn, sqliteTimestamp(new Date(Date.now() - 24 * 3600 * 1000)), SEEDS);
  __setGeocodingFetchForTesting((async () => ({ ok: false, status: 404, json: async () => ({}) } as Response)) as typeof fetch);
  __clearGeocodeCacheForTesting();
  const { marketplaceRegistry } = require("../services/marketplace-registry") as typeof import("../services/marketplace-registry");
  marketplaceRegistry._agentsCache = null;
  const prevLog = console.log;
  if (!log) console.log = () => { /* silence module chatter */ };

  try {
    const { findOffers } = co;
    const { catalogRouter } = require("./marketplace-catalog") as typeof import("./marketplace-catalog");
    const mcp = require("./mcp") as typeof import("./mcp");
    const tools = new Map<string, (args: any, extra?: any) => Promise<any>>();
    mcp.registerTools({
      registerTool(name: string, _config: any, handler: any) { tools.set(name, handler); },
      resource() {}, prompt() {}, registerResource() {}, registerPrompt() {},
    } as any, () => "test-client", () => undefined);
    const textOf = (r: any) => String(r?.content?.[0]?.text ?? "");
    const offers = async (q: string) => findOffers({ q, lat: O.lat, lng: O.lng, radiusKm: 50 }, { db: conn });
    const mainOffers = async (q: string) => findOffers({ q, lat: O.lat, lng: O.lng, radiusKm: 50 }, { db: conn, wholePhraseOnly: true });
    const offerNames = (r: { offers: any[] }) => r.offers.map((o) => o.product_name);
    const LAM_OFFERS = ["Lammelår"];

    // ══════════════════════════════════════════════════════════════
    // The rows of the dev-request (AC4–AC6) and the board's claim words
    // ══════════════════════════════════════════════════════════════
    {
      // [q, expected offers, expected matched_term (undefined: main's answer, no field)]
      const rows: Array<[string, string[], string | undefined]> = [
        ["norsk lam", LAM_OFFERS, "lam"],
        ["Norsk Lam", LAM_OFFERS, "Lam"],
        ["jeg vil kjøpe honning", offerNames(await offers("honning")), "honning"],
        ["finn tørrmodnet biff", ["Tørrmodnet biff indrefilet"], "tørrmodnet biff"],
        ["norsk lam 1kg", LAM_OFFERS, "lam"],
        // AC5: only names with the organic word, or nothing.
        ["økologisk honning", ["Økologisk honning"], undefined],
        ["jeg vil ha økologisk honning", ["Økologisk honning"], "økologisk honning"],
        ["økologisk lam", [], undefined],
        ["norsk økologisk lam", [], undefined],
        // AC6: no generic biff.
        ["butchers cut biff", [], undefined],
        ["jeg vil ha butchers cut biff", [], undefined],
        ["norsk butchers biff", [], undefined],
        // Claim words stay: a product needs both words, or nothing.
        ["fersk laks", ["Fersk laks"], undefined],
        ["norsk fersk laks", ["Fersk laks"], "fersk laks"],
        ["hjemmelaget syltetøy", [], undefined],
        ["jeg vil ha hjemmelaget syltetøy", [], undefined],
        ["kortreist lam", [], undefined],
        ["norsk kortreist lam", [], undefined],
        // A phrase with hits is main's answer (norsk stays a product word there).
        ["norsk honning", ["Norsk honning"], undefined],
        // Mutant guards: any-word (a), the 2-word limit (d).
        ["jeg vil ha lam biff", [], undefined],
        ["jeg vil ha tørrmodnet biff indrefilet", [], undefined],
      ];
      for (const [q, expected, matched] of rows) {
        const r = await offers(q);
        const main = await mainOffers(q);
        assertEq(offerNames(r), expected, `row «${q}»: offers`);
        if (matched === undefined) {
          assertEq(JSON.stringify(r), JSON.stringify(main), `row «${q}»: byte-identical to main's answer (no matched_term)`);
        } else {
          assertEq([offerNames(main), Object.keys(r), r.term, r.matched_term], [[], ["term", "matched_term", "offers"], q, matched],
            `row «${q}»: the whole phrase finds nothing; term as sent, matched_term «${matched}»`);
        }
      }
      // AC4 near Oslo by name, and the one-word answer equals a search for that word.
      const byName = await findOffers({ q: "norsk lam", near: "Oslo", radiusKm: 50 }, { db: conn });
      assertEq([offerNames(byName), byName.matched_term], [LAM_OFFERS, "lam"], "AC4: «norsk lam» near Oslo offers lamb");
      const lam = await offers("lam");
      const { matched_term: _m, ...rest } = await offers("norsk lam");
      assertEq(JSON.stringify(rest.offers), JSON.stringify(lam.offers), "«norsk lam» gives the very offers of «lam»");
    }

    // ══════════════════════════════════════════════════════════════
    // The claim table (slice A's TABLE + EXTRA_CLAIMS): main's answer, alone
    // and with EVERY removable word before and after it, and «jeg vil ha …».
    // ══════════════════════════════════════════════════════════════
    {
      const claims = [
        ...SLICE_A_TABLE.filter((r) => r.kind === "claim" || r.kind === "unplain" || r.kind === "middle").map((r) => r.q),
        ...EXTRA_CLAIMS,
      ];
      const phrases: string[] = [];
      for (const c of claims) {
        phrases.push(c, `jeg vil ha ${c}`, `jeg vil kjøpe ${c}`);
        for (const w of PINNED_REMOVABLE) phrases.push(`${w} ${c}`, `${c} ${w}`, `${w[0].toUpperCase()}${w.slice(1)} ${c}`);
      }
      const deviations: string[] = [];
      for (const q of phrases) {
        const r = await offers(q);
        const main = await mainOffers(q);
        if (JSON.stringify(r) !== JSON.stringify(main) || "matched_term" in r) {
          deviations.push(`${JSON.stringify(q)} → ${JSON.stringify({ k: Object.keys(r), o: offerNames(r) })}`);
          if (deviations.length >= 20) break;
        }
      }
      assertTrue(phrases.length > 3_000, `claim table × removable words: more than 3 000 phrases (${phrases.length})`);
      assertEq(deviations, [], "claim table × removable words: zero deviations from main's answer");
      // Control: a fixture name holds every word of these guarded two-word claims, so without the guard
      // the word path would find them («norsk glutenfritt brød» → «Brød, glutenfritt»): the loop tests something.
      const { productNameMatch } = require("../utils/product-name-match") as typeof import("../utils/product-name-match");
      const names = SEEDS.flatMap((x) => x.catalog.map((c) => c.name));
      const control = ["glutenfritt brød", "lavt saltinnhold", "sukker uten", "sukkerredusert syltetøy", "laktosearm melk", "yoghurt sukkerlett"];
      assertEq(control.map((c) => names.some((n) => c.split(" ").every((w) => productNameMatch(n, w) > 0))), control.map(() => true),
        "claim table control: a product name matches every word of each guarded two-word claim");
    }

    // ══════════════════════════════════════════════════════════════
    // Slice A's whole table: wherever offersWordPath gives nothing, the answer is main's
    // ══════════════════════════════════════════════════════════════
    {
      const broken: string[] = [];
      for (const row of SLICE_A_TABLE) {
        if (row.kind === "qty-only") continue;
        const r = await offers(row.q);
        const main = await mainOffers(row.q);
        const words = co.offersWordPath(splitQueryQuantity(row.q).product, row.q);
        const same = JSON.stringify(r) === JSON.stringify(main);
        if (main.offers.length > 0 || !words ? !same : (!same && r.matched_term !== words.join(" "))) broken.push(row.q);
      }
      assertEq(broken, [], "slice A table: main's answer unless the whole phrase found nothing and the word path did");
    }

    // ══════════════════════════════════════════════════════════════
    // AC11 parity: REST and MCP give findOffers' answer; MCP adds a bilingual note
    // ══════════════════════════════════════════════════════════════
    {
      const direct = await findOffers({ q: "norsk lam", near: "Oslo", radiusKm: 50, limit: 5 }, { db: conn });
      const rest = await callRoute(catalogRouter, "GET", "/offers?q=norsk%20lam&near=Oslo&radius_km=50&limit=5");
      assertEq([rest.status, rest.body?.term, rest.body?.matched_term, offerNames(rest.body ?? { offers: [] })],
        [200, "norsk lam", "lam", offerNames(direct)], "AC11: GET /catalog/offers «norsk lam» gives matched_term and findOffers' offers");
      const mcpOffers = tools.get("lokal_find_offers")!;
      const viaMcp = JSON.parse(textOf(await mcpOffers({ items: ["norsk lam", "biff", "brød uten gluten"], lat: O.lat, lng: O.lng, radius_km: 50 })));
      assertEq([Object.keys(viaMcp[0]), viaMcp[0].matched_term, offerNames(viaMcp[0])], [["term", "matched_term", "matched_note", "offers"], "lam", LAM_OFFERS],
        "AC11: lokal_find_offers «norsk lam» gives term, matched_term, matched_note and the lamb offers");
      assertTrue(/«norsk lam»/.test(viaMcp[0].matched_note) && /«lam»/.test(viaMcp[0].matched_note) && / \/ No product is named/.test(viaMcp[0].matched_note),
        "MCP: matched_note names both terms, in Norwegian and English");
      assertEq([Object.keys(viaMcp[1]), viaMcp[2]], [["term", "offers"], { term: "brød uten gluten", offers: [] }],
        "MCP: a result without matched_term has no note (main's shape)");
      assertEq(mcp.withMatchedNote({ term: "biff", offers: [] }), { term: "biff", offers: [] }, "withMatchedNote: no matched_term → unchanged");
    }
  } finally {
    console.log = prevLog;
    __setGeocodingFetchForTesting(null as any);
    __clearGeocodeCacheForTesting();
    marketplaceRegistry._agentsCache = null;
    if (prevDb) __setDbForTesting(prevDb as any);
    conn.close();
  }

  return { passed, failed, failures };
}

if (require.main === module) {
  runRfbSokOrdveiTests({ log: true }).then((s) => {
    console.log(`\n${s.passed} passed, ${s.failed} failed`);
    if (s.failed) console.log(s.failures.join("\n"));
    process.exit(s.failed > 0 ? 1 : 0);
  });
}
