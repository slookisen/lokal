/**
 * rfb-sok-mengde-flerord.test.ts — A2A dev-request
 * 2026-11-06-rfb-sok-mengde-flerord-og-treffvisning, slice A alone (narrow,
 * spec addendum 2026-12-03 choice A; board decision 2026-12-07 choice B:
 * quantity extraction only, no word path).
 *
 * - Ground rule (utils/search-claim-guard.ts): a phrase holding a negation,
 *   an exception word («annet enn», «other than»), a zero amount or a reduced
 *   amount anywhere is read exactly as main reads it, by lokal_search
 *   (parseNaturalQuery) and findOffers alike.
 * - Whitelist (isPlainSearchText): any character but Latin letters, ASCII
 *   digits, the ASCII space and a decimal «,»/«.» between digits keeps main's
 *   reading.
 * - Slice A (utils/query-quantity.ts): a non-zero quantity at the very start
 *   or end («biff 1kg», «1 kg honning») is no product word; never one in the
 *   middle, never a 0. A quantity alone asks for a product (lokal_search) or
 *   gives needs_product:true (findOffers).
 * - Everything else is main's: a multi-word phrase («norsk lam», «butchers
 *   cut biff») is still searched as one phrase by findOffers, and the answer
 *   carries only the fields main gives.
 *
 * "Main's answer" is shown two ways: the text reaches parseNaturalQuery and
 * the findOffers match byte-identical (splitQueryQuantity gives it back
 * unchanged, which is the only change on those paths), and findOffers gives
 * the offers main gives on these fixtures (checked against an origin/main
 * worktree when this was written). The shared table runs every row through
 * both paths. Every guard word is also run through both paths on its own,
 * and the lists are pinned, so a word taken out of a list turns this red.
 *
 * Data: own fixtures through seedCategoryLabelOfferFixtures
 * (rfb-kategorietiketter-ikke-tilbud.test.ts) in an in-memory DB with the
 * production schema (restored in finally). MCP tools through a duck-typed
 * server, the REST router driven directly. The frozen MCP contract is pinned
 * in rfb-mcp-contract-freeze.test.ts (no fixture change for this slice).
 *
 * Exported runRfbSokMengdeFlerordTests({log}) -> TestSummary; wired into tests/test.ts.
 * Standalone: npx tsx src/routes/rfb-sok-mengde-flerord.test.ts
 */

import Database from "better-sqlite3";
import { __setDbForTesting, __initSchemaForTesting, __peekDbForTesting } from "../database/init";
import { __setGeocodingFetchForTesting, __clearGeocodeCacheForTesting } from "../services/geocoding-service";
import { seedCategoryLabelOfferFixtures, sqliteTimestamp, type Seed } from "./rfb-kategorietiketter-ikke-tilbud.test";
import { callRoute } from "./rfb-kategoritreff-i-offers.test";

export interface TestSummary {
  passed: number;
  failed: number;
  failures: string[];
}

const O = { lat: 59.9139, lng: 10.7522 }; // Oslo (geocoding-service MAJOR_CITIES)
const id = (n: number) => `1f000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const near = (dLat: number) => ({ lat: O.lat + dLat, lng: O.lng });

const HONEY_1KG = "Helnora Honning Fixture";
const BIFF = "Biffgården Fixture";
const TORRMODNET = "Pølsemaker Fixture";
const LAM = "Lammegården Fixture";
const OKO = "Økobigården Fixture";
const VANLIG = "Vanlig Bigård Fixture";
const NORSK = "Norskbigården Fixture";
const BAKER = "Glutenbakeriet Fixture";
const MEIERI = "Laktosemeieriet Fixture";
const SYLTERI = "Sylteriet Fixture";
const SALTBAKER = "Saltbakeriet Fixture";
const GLUTENFRI = "Glutenfribakeriet Fixture";
const POLSE = "Pølsebua Fixture";
const YOGHURT = "Yoghurtgården Fixture";
const TILSETNING = "Tilsetningsfritt Sylteri Fixture";
const UKESBAKST = "Ukesbakeriet Fixture";
const SUGARJAM = "Sugar Jam Farm Fixture";
const PIZZA = "Pizzabakeriet Fixture";
const ALL = [HONEY_1KG, BIFF, TORRMODNET, LAM, OKO, VANLIG, NORSK, BAKER, MEIERI, SYLTERI, SALTBAKER, GLUTENFRI, POLSE, YOGHURT,
  TILSETNING, UKESBAKST, SUGARJAM, PIZZA];

const p = (name: string, category: string, priceNok: number) =>
  ({ products: [{ name, category, price: `${priceNok} kr` }], catalog: [{ name, priceNok }] });

export const SEEDS: Seed[] = [
  { id: id(1), name: HONEY_1KG, ...near(0.002), city: "Oslo", categories: ["honey"], ...p("Honning 1kg", "honey", 250) },
  { id: id(2), name: BIFF, ...near(0.004), city: "Oslo", categories: ["meat"],
    products: [{ name: "Biff", category: "meat", price: "450 kr" }], catalog: [{ name: "Biff", priceNok: 450, unit: "kg" }] },
  { id: id(3), name: TORRMODNET, ...near(0.006), city: "Oslo", categories: ["meat"],
    products: [{ name: "Tørrmodnet biff indrefilet", category: "meat", price: "520 kr" }],
    catalog: [{ name: "Tørrmodnet biff indrefilet", priceNok: 520, unit: "kg" }] },
  { id: id(4), name: LAM, ...near(0.008), city: "Oslo", categories: ["meat"], ...p("Lammelår", "meat", 320) },
  { id: id(5), name: OKO, ...near(0.010), city: "Oslo", categories: ["honey"], ...p("Økologisk honning", "honey", 200) },
  { id: id(6), name: VANLIG, ...near(0.012), city: "Oslo", categories: ["honey"], ...p("Honning", "honey", 150) },
  { id: id(7), name: NORSK, ...near(0.014), city: "Oslo", categories: ["honey"], ...p("Norsk honning", "honey", 180) },
  // Products that hold what a negated / zero / reduced search asks to be without, or to have less of.
  { id: id(8), name: BAKER, ...near(0.016), city: "Oslo", categories: ["bakery"],
    products: [{ name: "Brød med gluten", category: "bakery", price: "60 kr" }, { name: "Bread with gluten", category: "bakery", price: "60 kr" }],
    catalog: [{ name: "Brød med gluten", priceNok: 60 }, { name: "Bread with gluten", priceNok: 60 }] },
  { id: id(9), name: MEIERI, ...near(0.018), city: "Oslo", categories: ["dairy"], ...p("Melk med laktose", "dairy", 25) },
  { id: id(10), name: SYLTERI, ...near(0.020), city: "Oslo", categories: ["bakery"], ...p("Syltetøy med sukker", "bakery", 70) },
  { id: id(11), name: SALTBAKER, ...near(0.022), city: "Oslo", categories: ["bakery"], ...p("Brød med salt", "bakery", 55) },
  // A word-by-word reading would find these for «glutenfritt brød» and «lavt saltinnhold»; main finds nothing.
  { id: id(12), name: GLUTENFRI, ...near(0.024), city: "Oslo", categories: ["bakery"], ...p("Brød, glutenfritt", "bakery", 80) },
  { id: id(13), name: POLSE, ...near(0.026), city: "Oslo", categories: ["meat"], ...p("Pølse, saltinnhold lavt", "meat", 90) },
  { id: id(14), name: YOGHURT, ...near(0.028), city: "Oslo", categories: ["dairy"], ...p("Yoghurt med fett", "dairy", 40) },
  // Review r1 B1 (PR lokal#1722): a 1-letter leftover («u» of «u/sukker», «t» of «hasn't») matched any name
  // word with that initial, so a word-by-word reading offered these for «u/sukker», «u. gluten», «hasn't sugar».
  { id: id(15), name: TILSETNING, ...near(0.030), city: "Oslo", categories: ["bakery"],
    ...p("Syltetøy med sukker, uten tilsetningsstoffer", "bakery", 75) },
  { id: id(16), name: UKESBAKST, ...near(0.032), city: "Oslo", categories: ["bakery"], ...p("Glutenbolle, tradisjonell ukesbakst", "bakery", 30) },
  { id: id(17), name: SUGARJAM, ...near(0.034), city: "Oslo", categories: ["bakery"], ...p("Sugar jam, traditional", "bakery", 65) },
  { id: id(18), name: PIZZA, ...near(0.036), city: "Oslo", categories: ["bakery"], ...p("Pizza med ost, ukens", "bakery", 120) },
];


/**
 * The shared table (spec addendum 2026-12-03). `kind`:
 * - "claim": negation / exception / zero / reduced amount — main's answer, nothing reinterpreted;
 * - "middle": a quantity inside the phrase — left alone, main's answer;
 * - "unplain": a character outside the whitelist (isPlainSearchText, review r6 B1) — main's answer;
 * - "plain": no quantity at an edge (multi-word phrases of the dropped word path) — main's answer;
 * - "qty": a start/end quantity — taken out, same offers and producers as `product`;
 * - "qty-only": a quantity alone — ask for a product / needs_product.
 * `offers` is findOffers' expected "producer: product" list (main's on these fixtures).
 */
export interface Row {
  q: string;
  kind: "claim" | "middle" | "unplain" | "plain" | "qty" | "qty-only";
  offers?: string[];
  /** "qty": the product text the quantity is taken from. */
  product?: string;
}

export const TABLE: Row[] = [
  { q: "brød uten gluten", kind: "claim", offers: [] },
  { q: "Brød UTEN gluten", kind: "claim", offers: [] },
  { q: "bread without gluten", kind: "claim", offers: [] },
  { q: "melk uten laktose", kind: "claim", offers: [] },
  { q: "glutenfritt brød", kind: "claim", offers: [] },
  { q: "syltetøy med lite sukker", kind: "claim", offers: [] },
  { q: "lite sukker syltetøy", kind: "claim", offers: [] },
  { q: "lavt saltinnhold", kind: "claim", offers: [] },
  { q: "brød med 0g gluten", kind: "claim", offers: [] },
  { q: "brød med 0 g gluten", kind: "claim", offers: [] },
  { q: "syltetøy 0g sukker", kind: "claim", offers: [] },
  { q: "0 % fett yoghurt", kind: "claim", offers: [] },
  { q: "melk med 0 g laktose", kind: "claim", offers: [] },
  { q: "brød 0,0 g salt", kind: "claim", offers: [] },
  { q: "brød null gluten", kind: "claim", offers: [] },
  { q: "brød gluten 1kg uten", kind: "claim", offers: [] },
  { q: "lite brød 1kg", kind: "claim", offers: [] },
  // Review r1 B1: «u/» / «u.» (short for «uten») and the English n't stems; main finds nothing for these.
  { q: "u/sukker", kind: "claim", offers: [] },
  { q: "sukker u/", kind: "claim", offers: [] },
  { q: "u/gluten", kind: "claim", offers: [] },
  { q: "u. gluten", kind: "claim", offers: [] },
  { q: "pizza u/ost", kind: "claim", offers: [] },
  { q: "hasn't sugar", kind: "claim", offers: [] },
  { q: "didn't gluten", kind: "claim", offers: [] },
  // Review r2 N1: «sin» / «ei» («without» / «not») are filler or stop words, so without the guard a word-by-word reading
  // offered «Saft med sukker» / «Syltetøy med sukker»; main finds nothing.
  { q: "saft sin sukker", kind: "claim", offers: [] },
  { q: "syltetøy ei sukker", kind: "claim", offers: [] },
  { q: "syltetøy sans sukker", kind: "claim", offers: [] },
  // Review r2 N6: «w/o», «u-» and the full-width «u／» are a negation too.
  { q: "saft w/o sugar 1l", kind: "claim", offers: [] },
  { q: "u-sukker", kind: "claim", offers: [] },
  { q: "u／sukker", kind: "claim", offers: [] },
  { q: "syltetøy u-sukker 1kg", kind: "claim", offers: [] },
  // Review r4 B1: an exclusion operator glued to a word is a negation; a word split dropped it, so «brød -gluten»
  // offered «Brød med gluten». Main finds nothing for these.
  { q: "brød -gluten", kind: "claim", offers: [] },
  { q: "-gluten brød", kind: "claim", offers: [] },
  { q: "brød, -gluten", kind: "claim", offers: [] },
  { q: "brød (-gluten)", kind: "claim", offers: [] },
  { q: "brød !gluten", kind: "claim", offers: [] },
  { q: "brød ~gluten", kind: "claim", offers: [] },
  { q: "brød ^gluten", kind: "claim", offers: [] },
  { q: "pizza -ost", kind: "claim", offers: [] },
  { q: "syltetøy -sukker", kind: "claim", offers: [] },
  { q: "melk -laktose", kind: "claim", offers: [] },
  { q: "brød ÷gluten 1kg", kind: "claim", offers: [] },
  // Review r5 B1: the operator before a quote, bracket or sign a word split drops is a negation too.
  { q: "brød -\"gluten\"", kind: "claim", offers: [] },
  { q: "brød -'gluten'", kind: "claim", offers: [] },
  { q: "brød -(gluten)", kind: "claim", offers: [] },
  { q: "brød -[gluten]", kind: "claim", offers: [] },
  { q: "brød -“gluten”", kind: "claim", offers: [] },
  { q: "brød !(gluten)", kind: "claim", offers: [] },
  { q: "brød -#gluten", kind: "claim", offers: [] },
  { q: "-*gluten", kind: "claim", offers: [] },
  { q: "-+gluten", kind: "claim", offers: [] },
  { q: "-.gluten", kind: "claim", offers: [] },
  { q: "-/gluten", kind: "claim", offers: [] },
  { q: "pizza -\"ost\"", kind: "claim", offers: [] },
  { q: "syltetøy -\"sukker\"", kind: "claim", offers: [] },
  { q: "melk -(laktose)", kind: "claim", offers: [] },
  { q: "-(gluten) brød", kind: "claim", offers: [] },
  { q: "brød -«gluten»", kind: "claim", offers: [] },
  // Review r6 B1 / N1 / N2: «´» used as a quote (NFKC: space + U+0301), an operator glued to the previous word, «<>»,
  // «=/=», «/», and an operator before a thin or hair space. Main finds nothing for these; the whitelist keeps them so.
  { q: "brød -´gluten´", kind: "unplain", offers: [] },
  { q: "brød -´gluten", kind: "unplain", offers: [] },
  { q: "brød !´gluten", kind: "unplain", offers: [] },
  { q: "brød,-´gluten", kind: "unplain", offers: [] },
  { q: "melk -´laktose", kind: "unplain", offers: [] },
  { q: "syltetøy -´sukker´", kind: "unplain", offers: [] },
  { q: "brød!gluten", kind: "unplain", offers: [] },
  { q: "brød <>gluten", kind: "unplain", offers: [] },
  { q: "brød =/=gluten", kind: "unplain", offers: [] },
  { q: "brød /gluten", kind: "unplain", offers: [] },
  { q: "brød -\u2009gluten", kind: "unplain", offers: [] },
  { q: "brød -\u200agluten", kind: "unplain", offers: [] },
  { q: "brød -\u202fgluten", kind: "unplain", offers: [] },
  { q: "brød !\u2009gluten", kind: "unplain", offers: [] },
  { q: "melk -\u202flaktose", kind: "unplain", offers: [] },
  // Non-ASCII spaces and zero-width characters anywhere (NBSP U+00A0, ZWSP U+200B, ideographic space U+3000).
  { q: "brød\u00a0-gluten", kind: "unplain", offers: [] },
  { q: "brød -\u00a0gluten", kind: "unplain", offers: [] },
  { q: "brød\u00a0gluten", kind: "unplain", offers: [] },
  { q: "brød\u200b-gluten", kind: "unplain", offers: [] },
  { q: "brød -\u200bgluten", kind: "unplain", offers: [] },
  { q: "brød\u200bgluten", kind: "unplain", offers: [] },
  { q: "brød\u3000gluten", kind: "unplain", offers: [] },
  { q: "norsk\u00a0lam", kind: "unplain", offers: [] },
  { q: "biff\u00a01kg", kind: "unplain", offers: [] },
  // Full-width forms (U+FF01–U+FF0F) in place of the ASCII operator, quote, slash or separator.
  { q: "brød －gluten", kind: "unplain", offers: [] },
  { q: "brød！gluten", kind: "unplain", offers: [] },
  { q: "brød ＂gluten＂", kind: "unplain", offers: [] },
  { q: "brød （gluten）", kind: "unplain", offers: [] },
  { q: "brød／gluten", kind: "unplain", offers: [] },
  { q: "brød，gluten", kind: "unplain", offers: [] },
  { q: "brød ＋gluten", kind: "unplain", offers: [] },
  // Review r5 N1 / N2 and r4 rows without a glued operator: a free-standing operator, a trailing «:-».
  { q: "brød - gluten", kind: "unplain", offers: [] },
  { q: "brød ! gluten", kind: "unplain", offers: [] },
  { q: "brød gluten:-", kind: "unplain", offers: [] },
  { q: "-ost pizza", kind: "unplain", offers: [] },
  // Deliberate whitelist choice: hyphen, apostrophe and separators the quantity grammar used to take get main's answer.
  { q: "1 kg - honning", kind: "unplain", offers: [] },
  { q: "Honning, 1 kg", kind: "unplain", offers: [] },
  { q: "(500 g)", kind: "unplain", offers: [] },
  { q: "norsk-lam", kind: "unplain", offers: [] },
  { q: "butcher's biff", kind: "unplain", offers: [] },
  { q: "honning 1kg biff", kind: "middle", offers: [] },
  { q: "brød med 0,5 g salt", kind: "middle", offers: [] },
  { q: "1kg", kind: "qty-only" },
  { q: "500g", kind: "qty-only" },
  { q: "2stk", kind: "qty-only" },
  // Review r1 N2: quantities only — no product «500g».
  { q: "1kg 500g", kind: "qty-only" },
  // Review r7 B1 (PR lokal#1735): exception words; with a quantity at an edge too. Main finds nothing for these.
  { q: "syltetøy med annet enn sukker", kind: "claim", offers: [] },
  { q: "brød med noe annet enn gluten", kind: "claim", offers: [] },
  { q: "melk annet enn laktose", kind: "claim", offers: [] },
  { q: "pølse med annet enn nitritt", kind: "claim", offers: [] },
  { q: "saft med andre ting enn sukker", kind: "claim", offers: [] },
  { q: "bread other than gluten", kind: "claim", offers: [] },
  { q: "jam with other than sugar", kind: "claim", offers: [] },
  { q: "jam but sugar", kind: "claim", offers: [] },
  { q: "syltetøy med annet enn sukker 1kg", kind: "claim", offers: [] },
  { q: "1 kg brød bortsett fra gluten", kind: "claim", offers: [] },
  { q: "bread other than gluten 500 g", kind: "claim", offers: [] },
  { q: "jam but sugar 1kg", kind: "claim", offers: [] },
  { q: "brød med salt utenom gluten 1kg", kind: "claim", offers: [] },
  // Review r7 N3: «İ» lower-cases to «i» + a combining dot; the guard reads the words without marks too.
  { q: "İkke brød 1kg", kind: "claim", offers: [] },
  { q: "brød ikké gluten 1kg", kind: "claim", offers: [] },
  // A small non-zero amount next to a reduced-amount word stays whole too (review r3 N1, r7 N1).
  { q: "lite sukker 1 g", kind: "claim", offers: [] },
  // Multi-word phrases that only the dropped word path reinterpreted (slice B, later PR): main's answer.
  { q: "økologisk honning", kind: "plain", offers: [`${OKO}: Økologisk honning`] },
  { q: "honning økologisk", kind: "plain", offers: [] },
  { q: "økologisk lam", kind: "plain", offers: [] },
  { q: "organic honning", kind: "plain", offers: [] },
  { q: "norsk lam", kind: "plain", offers: [] },
  { q: "Norsk Lam", kind: "plain", offers: [] },
  { q: "norsk honning", kind: "plain", offers: [`${NORSK}: Norsk honning`] },
  { q: "butchers cut biff", kind: "plain", offers: [] },
  { q: "indrefilet tørrmodnet biff", kind: "plain", offers: [] },
  { q: "biff tørrmodnet", kind: "plain", offers: [] },
  { q: "brød gluten", kind: "plain", offers: [] },
  { q: "syltetøy med sukker", kind: "plain",
    offers: [`${SYLTERI}: Syltetøy med sukker`, `${TILSETNING}: Syltetøy med sukker, uten tilsetningsstoffer`] },
  { q: "jeg vil ha tørrmodnet biff", kind: "plain", offers: [] },
  { q: "t sugar", kind: "plain", offers: [] },
  { q: "u sukker", kind: "plain", offers: [] },
  // Slice A: a non-zero quantity at the very start or end.
  { q: "biff 1kg", kind: "qty", product: "biff" },
  { q: "biff 1 kg", kind: "qty", product: "biff" },
  { q: "1 kg honning", kind: "qty", product: "honning" },
  { q: "honning 500 g", kind: "qty", product: "honning" },
  { q: "0,5 kg honning", kind: "qty", product: "honning" },
  { q: "2 stk biff", kind: "qty", product: "biff" },
  { q: "økologisk honning 1kg", kind: "qty", product: "økologisk honning" },
  { q: "tørrmodnet biff 1kg", kind: "qty", product: "tørrmodnet biff" },
  { q: "syltetøy med sukker 500 g", kind: "qty", product: "syltetøy med sukker" },
];

/** The pinned guard lists (utils/search-claim-guard.ts). Changing a list means changing this too. */
const PINNED_NEGATION = ["uten", "utan", "uden", "ikke", "ikkje", "inte", "ingen", "unntatt", "fri", "frie", "fritt",
  "without", "not", "no", "non", "free", "except", "never", "nor", "neither", "none",
  "doesn", "isn", "don", "dont", "doesnt", "isnt",
  "hasn", "haven", "hadn", "didn", "wasn", "weren", "aren", "won", "wouldn", "couldn", "shouldn", "mustn", "needn",
  "sans", "ohne", "senza", "sin", "sem", "zonder", "ei", "ej"];
const PINNED_EXCEPTION = ["annet", "annen", "andre", "anna", "enn", "bortsett", "utenom", "foruten", "unntak",
  "other", "others", "than", "but", "besides", "excluding", "excl"];
const PINNED_NEGATION_SUFFIXES = ["fri", "frie", "fritt", "free"];
const PINNED_ZERO = ["null", "zero", "nil"];
const PINNED_REDUCED = ["lite", "litt", "lita", "liten", "lav", "lavt", "låg", "lågt", "redusert", "redusere", "mindre",
  "minst", "lett", "low", "lower", "less", "reduced", "light"];
/** Zero amounts written as numbers. */
const ZERO_NUMBERS = ["0", "0g", "0 g", "0,0 g", "0.0", "0%", "0 %", "00"];

/**
 * Review r6 B1: the code points the generative tests insert — every ASCII character but letters, digits and the
 * space (punctuation and controls), U+00A0–U+00BF, U+2000–U+206F, U+FF01–U+FF0F, and a few look-alikes («´», «ʼ»,
 * «ˆ», «ǃ», «ŉ», combining marks, U+3000, U+FEFF, soft hyphen, «−», «∕», «⁄», «﹣», «～»).
 */
const GENERATIVE_CODE_POINTS: readonly number[] = (() => {
  const cps: number[] = [];
  for (let c = 0x00; c <= 0x7f; c++) if (!/[A-Za-z0-9 ]/.test(String.fromCharCode(c))) cps.push(c);
  for (let c = 0xa0; c <= 0xbf; c++) cps.push(c);
  for (let c = 0x2000; c <= 0x206f; c++) cps.push(c);
  for (let c = 0xff01; c <= 0xff0f; c++) cps.push(c);
  cps.push(0x00b4, 0x02bc, 0x02c6, 0x01c3, 0x0149, 0x0301, 0x0308, 0x3000, 0xfeff, 0x00ad, 0x2212, 0x2215, 0x2044, 0xfe63, 0xff5e);
  return cps;
})();

/** Review r2 B1: long inputs that made a backtracking quantity regex slow (name, text of about n characters). */
const PERF_INPUTS: Array<[string, (n: number) => string]> = [
  ["spaces", (n) => " ".repeat(n)],
  ["tabs", (n) => "\t".repeat(n)],
  ["a<spaces>b", (n) => "a" + " ".repeat(n) + "b"],
  ["biff<spaces>1", (n) => "biff" + " ".repeat(n) + "1"],
  ["biff<spaces>(1", (n) => "biff" + " ".repeat(n) + "(1"],
  ["« ,- » repeated", (n) => " ,- ".repeat(n / 4)],
  ["«1 » repeated", (n) => "1 ".repeat(n / 2)],
  ["digits", (n) => "1".repeat(n)],
  ["1kg<spaces>x", (n) => "1kg" + " ".repeat(n) + "x"],
  ["1kg<)>x", (n) => "1kg" + ")".repeat(n) + "x"],
  ["«1kg  » repeated, then x", (n) => "1kg  ".repeat(n / 5) + "x"],
  ["1<spaces>x<spaces>1", (n) => "1" + " ".repeat(n / 2) + "x" + " ".repeat(n / 2) + "1"],
  ["«u » repeated", (n) => "u ".repeat(n / 2)],
  ["w<spaces>/", (n) => "w" + " ".repeat(n) + "/"],
  ["«a -» repeated", (n) => "a -".repeat(n / 3)],
];

export async function runRfbSokMengdeFlerordTests(opts: { log?: boolean } = {}): Promise<TestSummary> {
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
  const { splitQueryQuantity, splitEdgeQuantity, isQuantityOnly, quantityIsNonZero } =
    require("../utils/query-quantity") as typeof import("../utils/query-quantity");

  // ══════════════════════════════════════════════════════════════
  // Ground rule: the pinned lists (pure)
  // ══════════════════════════════════════════════════════════════
  {
    assertEq([...guard.SEARCH_NEGATION_WORDS], PINNED_NEGATION, "guard: SEARCH_NEGATION_WORDS is the pinned list");
    assertEq([...guard.SEARCH_EXCEPTION_WORDS], PINNED_EXCEPTION, "guard: SEARCH_EXCEPTION_WORDS is the pinned list");
    assertEq([...guard.SEARCH_NEGATION_SUFFIXES], PINNED_NEGATION_SUFFIXES, "guard: SEARCH_NEGATION_SUFFIXES is the pinned list");
    assertEq([...guard.SEARCH_ZERO_WORDS], PINNED_ZERO, "guard: SEARCH_ZERO_WORDS is the pinned list");
    assertEq([...guard.SEARCH_REDUCED_AMOUNT_WORDS], PINNED_REDUCED, "guard: SEARCH_REDUCED_AMOUNT_WORDS is the pinned list");
    for (const w of ["uten", "ikke", "fri", "free", "no", "without"]) {
      assertTrue(guard.SEARCH_NEGATION_WORDS.has(w), `guard: the spec's negation word «${w}» is listed`);
    }
    for (const w of ["lite", "litt", "lav", "lavt", "redusert", "mindre", "low", "less", "reduced"]) {
      assertTrue(guard.SEARCH_REDUCED_AMOUNT_WORDS.has(w), `guard: the spec's reduced-amount word «${w}» is listed`);
    }
    assertTrue(guard.SEARCH_ZERO_WORDS.has("null"), "guard: the spec's zero word «null» is listed");
    const kinds = (qs: string[]) => qs.map((q) => guard.searchClaimIn(q)?.kind ?? null);
    assertEq(kinds(["brød uten gluten", "Bread WITHOUT gluten", "melk, uten laktose", "glutenfritt brød", "glutenfri", "gluten-fri kake",
      "laktosefrie", "sugarfree jam", "doesn't contain gluten"]),
    ["negation", "negation", "negation", "negation", "negation", "negation", "negation", "negation", "negation"],
    "guard: negation by whole word, by the -fri/-frie/-fritt/-free ending, any case, after a hyphen or apostrophe");
    // Review r7 B1: exception words («annet enn», «other than», «but»).
    assertEq(kinds(["syltetøy med annet enn sukker", "melk annet enn laktose", "saft med andre ting enn sukker", "bread other than gluten",
      "jam but sugar", "brød bortsett fra gluten", "Brød UTENOM gluten"]),
    ["exception", "exception", "exception", "exception", "exception", "exception", "exception"],
    "guard: an exception word («annet», «andre», «enn», «other», «than», «but», «bortsett», «utenom») counts, any case");
    assertEq(kinds(["İkke brød", "IKKÉ sukker", "sukker wíthout"]), ["negation", "negation", "negation"],
      "guard: a claim word with a mark on a letter («İkke», «ikké») still counts (review r7 N3)");
    assertEq(kinds(["anneks", "andregrads", "butter", "brenning", "otherwise", "enig"]), [null, null, null, null, null, null],
      "guard: exception words count as whole words only («butter», «anneks», «otherwise» hold none)");
    assertEq(kinds(["brød med 0g gluten", "0 % fett", "0%", "syltetøy 0,0 g sukker", "null sukker", "zero sugar", "0.0 fett"]),
      ["zero", "zero", "zero", "zero", "zero", "zero", "zero"], "guard: a zero amount, as a number (with unit or %) or a word");
    assertEq(kinds(["syltetøy med lite sukker", "LAVT saltinnhold", "low sugar", "Light-yoghurt", "redusert fett"]),
      ["reduced", "reduced", "reduced", "reduced", "reduced"], "guard: a reduced amount by whole word and any case");
    // Review r1 B1: «u/» and «u.» (short for «uten») from the raw text, and the English n't stems.
    assertEq(kinds(["u/sukker", "sukker u/", "u/gluten", "u. gluten", "pizza u/ost", "Pizza U/ost", "u /sukker", "brød (u/gluten)"]),
      ["negation", "negation", "negation", "negation", "negation", "negation", "negation", "negation"],
      "guard: «u/» and «u.» are a negation (read from the raw text, before the slash or dot is dropped)");
    assertEq(kinds(["hasn't sugar", "didn't gluten", "haven't", "won't", "never gluten", "none sugar"]),
      ["negation", "negation", "negation", "negation", "negation", "negation"], "guard: the English n't stems and never/none are a negation");
    assertEq(kinds(["ullost", "sukkerbit", "u sukker", "tu/ost", "lu. ost", "nu-sukker"]), [null, null, null, null, null, null],
      "guard: «u» only counts standalone and right before «/», «.» or «-»");
    // Review r2 N1 / N6: «sin», «ei» and «without» in more languages; «w/o», «u-» and the full-width «u／».
    assertEq(kinds(["saft sin sukker", "syltetøy ei sukker", "Brot ohne Gluten", "pain sans gluten", "pane senza glutine", "pan sin gluten",
      "pão sem glúten", "brood zonder gluten", "bröd ej gluten"]),
    ["negation", "negation", "negation", "negation", "negation", "negation", "negation", "negation", "negation"],
    "guard: «sin», «ei», «ohne», «sans», «senza», «sem», «zonder», «ej» are a negation");
    assertEq(kinds(["saft w/o sugar 1l", "W/O sugar", "w / o gluten", "u-sukker", "U-sukker", "u‐sukker", "u／sukker", "ｕ／sukker", "u．gluten", "u－sukker"]),
      ["negation", "negation", "negation", "negation", "negation", "negation", "negation", "negation", "negation", "negation"],
      "guard: «w/o», «u-» (any hyphen) and full-width «u／», «u．», «u－» are a negation (raw text in NFKC form)");
    // Review r4 B1: an exclusion operator glued to the next word, after the start or a non-letter/digit.
    assertEq(kinds(["brød -gluten", "-gluten brød", "brød, -gluten", "brød (-gluten)", "brød !gluten", "brød ~gluten", "brød ^gluten",
      "pizza -ost", "syltetøy -sukker", "melk -laktose", "brød −gluten", "brød –gluten", "brød ¬gluten", "brød ÷gluten", "brød －gluten",
      "brød ！gluten"]),
    Array(16).fill("negation"),
    "guard: «-», «−», «–», «!», «~», «¬», «^», «÷» (and full-width forms) glued to a word are a negation");
    assertEq(kinds(["brød -\"gluten\"", "brød -'gluten'", "brød -(gluten)", "brød -[gluten]", "brød -“gluten”", "brød !(gluten)", "brød -#gluten", "-*gluten", "-+gluten", "-.gluten", "-/gluten", "pizza -\"ost\"", "syltetøy -\"sukker\"", "melk -(laktose)", "-(gluten) brød", "brød -«gluten»"]), Array(16).fill("negation"),
      "guard: an operator before a quote, bracket or other non-space, non-digit sign is a negation (review r5 B1)");
    assertEq(kinds(["1 kg - honning", "ø-merket honning", "økologisk honning", "1kg honning", "hel-melk", "2-pakning egg", "honning!",
      "brød - gluten", "~1kg honning", "honning -"]),
    [null, null, null, null, null, null, null, null, null, null],
    "guard: a dash after a letter or digit, a free-standing dash, or an operator before a digit or nothing is no negation");
    // Review r6 B1: the dash is outside the whitelist, so «1 kg - honning» keeps its quantity (main's reading); the grammar alone would take it.
    assertEq(splitQueryQuantity("1 kg - honning"), { product: "1 kg - honning", quantities: [] }, "whitelist: «1 kg - honning» is read as main reads it");
    assertEq(splitEdgeQuantity("1 kg - honning").quantities, ["1 kg"], "quantity grammar: «1 kg - honning» has a start quantity");
    assertEq(kinds(["sinnep", "eik", "seminar", "w/ost", "wo sugar", "two/one"]), [null, null, null, null, null, null],
      "guard: «sinnep», «eik», «seminar», «w/ost», «wo» and «two/one» hold no negation (whole words, standalone «w/o» only)");
    assertEq(kinds(["honning", "biff 1kg", "0,5 kg honning", "10 egg", "500 g honning", "lettmelk", "lavendel honning", "utenlandsk ost",
      "nullstilt", "Øl fra Lindheim", "frisk fisk", "fritert", "100g"]),
    [null, null, null, null, null, null, null, null, null, null, null, null, null],
    "guard: no claim in «honning», «0,5 kg», «10», «500 g», «lettmelk», «lavendel», «utenlandsk», «nullstilt», «frisk», «fritert», «100g»");
  }

  // ══════════════════════════════════════════════════════════════
  // Review r6 B1: the whitelist (isPlainSearchText). Quantity extraction and
  // any later normalisation run only on Latin cased letters, ASCII digits, ASCII space
  // and a «,»/«.» between digits, in both the NFC and the NFKC form.
  // ══════════════════════════════════════════════════════════════
  {
    const plain = ["biff 1kg", "1 kg honning", "honning 500 g", "0,5 kg honning", "smør 0.5kg", "norsk lam", "økologisk honning",
      "1kg", "500g", "1kg 500g", "butchers cut biff", "Øl fra Lindheim", "  biff 1kg  ", "crème brûlée", "BIFF",
      // A combining mark that NFC composes with its letter is that letter («g» + U+0301 → «ǵ»); full-width letters are letters.
      "brød g\u0301luten", "o\u0308l", "ｂｒｏｄ gluten"];
    assertEq(plain.map(guard.isPlainSearchText), plain.map(() => true),
      "whitelist: letters (æøå, é, û, composed marks, full-width letters), ASCII digits, ASCII space and a decimal «,»/«.» between digits pass");
    const unplain = ["brød -´gluten´", "brød!gluten", "brød <>gluten", "brød =/=gluten", "brød /gluten", "brød -\u2009gluten",
      "brød -\u200agluten", "brød -\u202fgluten", "brød\u00a0gluten", "brød\u200bgluten", "brød\u3000gluten", "brød －gluten",
      "brød\tgluten", "brød\ngluten", "røkt-laks", "butcher's biff", "Honning, 1 kg", "honning 1kg.", ",5 kg honning", "5, kg honning",
      "brød ǃgluten", "brød ǀ gluten", "brød ʼgluten", "brød ˆgluten", "nors\u00aak lam", "brød ŉgluten", "brød \u0430gluten",
      "brød \u0301gluten", "\u0308brød", "１kg honning", "½ kg honning", "brød\u00adgluten", "brød\u2060gluten", "brød\ufeffgluten",
      "brød\u0000gluten"];
    assertEq(unplain.filter(guard.isPlainSearchText), [],
      "whitelist: any other character fails — operators, quotes, «´» (NFKC space + mark), NBSP, thin/hair space, ZWSP, tab, hyphen, " +
      "apostrophe, «,»/«.» not between digits, click/modifier letters, «ª», «ŉ» (NFKC «ʼn»), Cyrillic «а», combining marks, full-width forms, «½», soft hyphen, controls");
    assertEq(["brød ŉgluten", "nors\u00aak lam"].map((q) => [/^[\p{L} ]*$/u.test(q.normalize("NFC")), guard.isPlainSearchText(q)]),
      [[true, false], [true, false]], "whitelist: a letter that NFKC turns into a modifier letter, and «ª», fail although \\p{L}");
  }

  // ══════════════════════════════════════════════════════════════
  // Review r6 B1, generative: insert each punctuation / symbol / space /
  // format code point at every position of each base query. Whenever the
  // inserted character is not whitelisted (anything but an ASCII space, or a
  // «,»/«.» between two ASCII digits), the text must reach the parse path
  // and the findOffers match byte-identical (no quantity taken out).
  // ══════════════════════════════════════════════════════════════
  {
    const codePoints = GENERATIVE_CODE_POINTS;
    const bases = ["brød uten gluten", "brød -gluten", "melk ikke laktose", "syltetøy lite sukker", "brød gluten", "norsk lam", "biff 1kg",
      "1 kg honning", "biff tørrmodnet", "honning 500 g", "1kg", "2 stk biff"];
    const broken: string[] = [];
    let checked = 0;
    for (const base of bases) {
      for (let i = 0; i <= base.length; i++) {
        for (const c of codePoints) {
          const ch = String.fromCharCode(c);
          const q = base.slice(0, i) + ch + base.slice(i);
          const decimal = (ch === "," || ch === ".") && /[0-9]/.test(base[i - 1] ?? "") && /[0-9]/.test(base[i] ?? "");
          // Whitespace that trim() removes at either end inserts nothing (findOffers trims the term too).
          // A combining mark NFC composes with the letter before it only makes another letter («glúten»).
          const composed = /\p{M}/u.test(ch) && !/\p{M}/u.test(q.normalize("NFC"));
          if (decimal || composed || q.trim() === base) continue;
          checked++;
          const split = splitQueryQuantity(q);
          if (split.product !== q || split.quantities.length > 0) broken.push(`split ${JSON.stringify(q)}`);
          if (broken.length > 20) break;
        }
      }
    }
    assertTrue(checked > 20_000, `generative: more than 20 000 insertions checked (${checked})`);
    assertEq(broken.slice(0, 20), [], "generative: a non-whitelisted character anywhere → no quantity taken out (main's reading)");
  }

  // ══════════════════════════════════════════════════════════════
  // Slice A: start/end-only quantity (pure)
  // ══════════════════════════════════════════════════════════════
  {
    const cases: Array<[string, string, string[]]> = [
      ["biff 1kg", "biff", ["1kg"]],
      ["biff 1 kg", "biff", ["1 kg"]],
      ["1000g honning", "honning", ["1000g"]],
      ["0,5 kg smør", "smør", ["0,5 kg"]],
      ["smør 0.5kg", "smør", ["0.5kg"]],
      ["500 g kaffe", "kaffe", ["500 g"]],
      ["2 stk kyllingfilet", "kyllingfilet", ["2 stk"]],
      ["2stk egg", "egg", ["2stk"]],
      ["eplemost 3 l", "eplemost", ["3 l"]],
      ["2 x 500 g kjøttdeig", "kjøttdeig", ["2 x 500 g"]],
      ["1 kg honning i Oslo", "honning i Oslo", ["1 kg"]],
      ["  biff 1kg  ", "biff", ["1kg"]],
      ["1 kg biff 500 g", "biff", ["1 kg", "500 g"]],
    ];
    assertEq(cases.map(([q]) => { const r = splitQueryQuantity(q); return [r.product, r.quantities]; }), cases.map(([, pr, qs]) => [pr, qs]),
      "quantity: a quantity at the very start or end is taken out («1kg», «1 kg», «1000g», «0,5 kg», «500 g», «2 stk», «2stk», «3 l», «2 x 500 g»)");
    const untouched = ["honning 1kg biff", "brød med 0,5 g salt", "biff 1kg tørrmodnet", "5 gårder", "2 lam", "17. mai", "Lager 11", "12 egg",
      "honning", "Øl fra Lindheim", "kg", "biff kilo", "omega3", "b12g", " Honning "];
    assertEq(untouched.map((q) => splitQueryQuantity(q)), untouched.map((q) => ({ product: q, quantities: [] })),
      "quantity: a quantity inside the phrase, a unit without a number or a number without a unit is left alone, text byte-identical");
    const zeros = ["0 g biff", "biff 0g", "biff 0,0 kg", "0 kg", "0g", "2 x 0 g biff", "biff 0/1 kg"];
    assertEq(zeros.map((q) => splitEdgeQuantity(q)), zeros.map((q) => ({ product: q, quantities: [] })),
      "quantity: never a quantity whose value is 0, even without the claim guard (splitEdgeQuantity)");
    assertEq(["1kg", "0,5 kg", "2 x 500 g", "0 g", "0,0kg", "2 x 0 g"].map(quantityIsNonZero), [true, true, true, false, false, false],
      "quantity: quantityIsNonZero");
    assertEq(["1kg", "500g", " 1 kg ", "0,5 kg", "2 stk"].map(isQuantityOnly), [true, true, true, true, true],
      "quantity only: «1kg», «500g», «0,5 kg», «2 stk» name no product");
    // Review r6 B1: separators outside the whitelist leave the text as main reads it; the grammar alone (splitEdgeQuantity) still reads them.
    const separated = ["Honning, 1 kg", "(500 g)", "1 kg, 2 stk", "biff 1kg.", "biff\t1kg", "biff\u00a01kg", "1kg\u200b"];
    assertEq(separated.map((q) => splitQueryQuantity(q)), separated.map((q) => ({ product: q, quantities: [] })),
      "whitelist: a comma, bracket, full stop, tab, NBSP or ZWSP leaves the text byte-identical (main's reading)");
    assertEq(["Honning, 1 kg", "(500 g)", "1 kg, 2 stk"].map((q) => splitEdgeQuantity(q)),
      [{ product: "Honning", quantities: ["1 kg"] }, { product: "", quantities: ["500 g"] }, { product: "", quantities: ["1 kg", "2 stk"] }],
      "quantity grammar: «Honning, 1 kg», «(500 g)», «1 kg, 2 stk» (splitEdgeQuantity, without the guards)");
    // Review r1 N2: two or more quantities and nothing else name no product either.
    assertEq(["1kg 500g", "1 kg 2 stk", "2 x 500 g 1 l"].map((q) => splitQueryQuantity(q)),
      [{ product: "", quantities: ["1kg", "500g"] }, { product: "", quantities: ["1 kg", "2 stk"] }, { product: "", quantities: ["2 x 500 g", "1 l"] }],
      "quantity only: «1kg 500g», «1 kg 2 stk» name no product (every quantity taken out)");
    assertEq(["1kg 0g", "1kg biff 500g"].map((q) => isQuantityOnly(q)), [false, false],
      "quantity only: a zero among them, or a product word, is no quantity-only search");
    assertEq(["biff 1kg", "honning", "", "1", "0g", "0 g", "null"].map(isQuantityOnly), [false, false, false, false, false, false, false],
      "quantity only: a product word, an empty text, a bare number or a zero amount is no quantity-only search");
  }

  // ══════════════════════════════════════════════════════════════
  // Review r2 B1: linear time. The old TRAILING regex took ~1 s on 2 000
  // spaces (cubic) and ONLY_QUANTITIES doubled per «1kg  » (exponential).
  // Each input of 2 000 and 10 000 characters must take < 50 ms in both the
  // quantity split and the claim guard (a second try absorbs a GC pause; a
  // slow 2 000 skips its 10 000, which would take minutes on a bad regex).
  // ══════════════════════════════════════════════════════════════
  {
    const BUDGET_MS = 50;
    const slow: string[] = [];
    const timed = (fn: () => unknown): number => {
      let best = Infinity;
      for (let i = 0; i < 2 && best >= BUDGET_MS; i++) {
        const t0 = performance.now();
        fn();
        best = Math.min(best, performance.now() - t0);
      }
      return best;
    };
    for (const [name, make] of PERF_INPUTS) {
      for (const n of [2_000, 10_000]) {
        const text = make(n);
        const a = timed(() => splitQueryQuantity(text));
        const b = timed(() => guard.hasProtectedSearchClaim(text));
        if (a >= BUDGET_MS) slow.push(`splitQueryQuantity ${name} ${n}: ${Math.round(a)} ms`);
        if (b >= BUDGET_MS) slow.push(`hasProtectedSearchClaim ${name} ${n}: ${Math.round(b)} ms`);
        if (a >= BUDGET_MS || b >= BUDGET_MS) break;
      }
    }
    assertEq(slow, [], `timing: splitQueryQuantity and hasProtectedSearchClaim take < ${BUDGET_MS} ms on every 2 000 / 10 000-character input`);
  }

  const prevDb = __peekDbForTesting();
  const conn = new Database(":memory:");
  conn.pragma("journal_mode = DELETE");
  conn.pragma("foreign_keys = ON");
  __setDbForTesting(conn as any);
  __initSchemaForTesting(conn as any);
  seedCategoryLabelOfferFixtures(conn, sqliteTimestamp(new Date(Date.now() - 24 * 3600 * 1000)), SEEDS);
  // With a Debio status: an unverified producer's «Økologisk honning» is shown and matched as «Honning».
  conn.prepare("UPDATE agents SET debio_verified = 1 WHERE name = ?").run(OKO);
  __setGeocodingFetchForTesting((async () => ({ ok: false, status: 404, json: async () => ({}) } as Response)) as typeof fetch);
  __clearGeocodeCacheForTesting();
  const { marketplaceRegistry } = require("../services/marketplace-registry") as typeof import("../services/marketplace-registry");
  marketplaceRegistry._agentsCache = null;
  const prevLog = console.log;
  if (!log) console.log = () => { /* silence module chatter */ };

  try {
    const { findOffers } = require("../services/catalog-offers") as typeof import("../services/catalog-offers");
    const { catalogRouter } = require("./marketplace-catalog") as typeof import("./marketplace-catalog");
    const mcp = require("./mcp") as typeof import("./mcp");
    const tools = new Map<string, (args: any, extra?: any) => Promise<any>>();
    mcp.registerTools({
      registerTool(name: string, _config: any, handler: any) { tools.set(name, handler); },
      resource() {}, prompt() {}, registerResource() {}, registerPrompt() {},
    } as any, () => "test-client", () => undefined);
    const textOf = (r: any) => String(r?.content?.[0]?.text ?? "");
    const producersIn = (text: string) => ALL.filter((n) => text.includes(n));
    const offers = async (q: string) => findOffers({ q, lat: O.lat, lng: O.lng, radiusKm: 50 }, { db: conn });
    const offerNames = (r: { offers: any[] }) => r.offers.map((o) => `${o.producer.name}: ${o.product_name}`);
    const search = tools.get("lokal_search")!;
    const searchText = async (q: string) => textOf(await search({ query: q, limit: 20 }));
    const isAsk = (t: string) => /ikke en vare/.test(t) && /not a product/.test(t);
    const parse = (q: string) => marketplaceRegistry.parseNaturalQuery(q) as any;
    // ══════════════════════════════════════════════════════════════
    // The shared table: every row through the parseNaturalQuery path
    // (lokal_search) and findOffers
    // ══════════════════════════════════════════════════════════════
    const MAIN_KEYS = ["term", "offers"];
    for (const row of TABLE) {
      const { q, kind } = row;
      const split = splitQueryQuantity(q);
      const r = await offers(q);
      const t = await searchText(q);
      if (kind === "claim" || kind === "middle" || kind === "unplain" || kind === "plain") {
        // The only change on the parseNaturalQuery path and in the findOffers match is splitQueryQuantity():
        // a text it gives back unchanged is read by main's code, byte for byte.
        assertEq(split, { product: q, quantities: [] }, `table «${q}» (${kind}): the text reaches parseNaturalQuery and the findOffers match byte-identical`);
        assertTrue(!isAsk(t), `table «${q}» (${kind}): lokal_search does not ask for a product`);
        assertEq(r, { term: q, offers: r.offers }, `table «${q}» (${kind}): findOffers answers with main's fields only (term as sent, offers)`);
        assertEq(offerNames(r), row.offers, `table «${q}» (${kind}): findOffers gives main's offers`);
      }
      if (kind === "unplain") {
        assertTrue(!guard.isPlainSearchText(q), `table «${q}» (unplain): outside the whitelist`);
      }
      if (kind === "claim") {
        assertTrue(guard.hasProtectedSearchClaim(q) || !guard.isPlainSearchText(q), `table «${q}» (claim): the guard or the whitelist holds it`);
      }
      if (kind === "plain" || kind === "middle") {
        assertTrue(guard.isPlainSearchText(q), `table «${q}» (${kind}): inside the whitelist (it is the quantity grammar that leaves it alone)`);
      }
      if (kind === "qty") {
        assertEq(split.product, row.product, `table «${q}» (qty): the quantity is taken out for the parse path`);
        assertEq(parse(q)._unknownTerms ?? null, parse(row.product!)._unknownTerms ?? null,
          `table «${q}» (qty): parseNaturalQuery looks up the same words as «${row.product}»`);
        assertEq(producersIn(t), producersIn(await searchText(row.product!)), `table «${q}» (qty): lokal_search lists the same producers as «${row.product}»`);
        const same = await offers(row.product!);
        assertEq(offerNames(r), offerNames(same), `table «${q}» (qty): findOffers gives the same offers as «${row.product}»`);
        assertTrue(offerNames(r).length > 0, `table «${q}» (qty): findOffers finds offers`);
        assertEq([r.term, Object.keys(r)], [q, MAIN_KEYS], `table «${q}» (qty): term is what was sent, no new field`);
      }
      if (kind === "qty-only") {
        assertEq(producersIn(t), [], `table «${q}» (qty-only): lokal_search lists no producers`);
        assertTrue(isAsk(t) && t.includes(`«${q}»`), `table «${q}» (qty-only): lokal_search asks for a product in NO and EN (got ${JSON.stringify(t.slice(0, 120))})`);
        assertEq(r, { term: q, offers: [], needs_product: true }, `table «${q}» (qty-only): findOffers gives needs_product:true`);
      }
    }

    // ══════════════════════════════════════════════════════════════
    // Review r6 B1, generative end to end: the same code points inserted at
    // the start, the end and next to every space of each base query; findOffers
    // must give main's answer: the term as sent (trimmed), main's fields only
    // (no needs_product), so the offers are the whole phrase's as on main
    // («brød, gluten» finds «Brød, glutenfritt» on main too). For the bases
    // with a negation the whole phrase finds nothing: empty.
    // ══════════════════════════════════════════════════════════════
    {
      const bases = ["brød uten gluten", "brød gluten", "melk laktose", "syltetøy sukker", "norsk lam", "biff 1kg"];
      const broken: string[] = [];
      let checked = 0;
      for (const base of bases) {
        const positions = new Set<number>([0, base.length]);
        for (let i = 0; i < base.length; i++) if (base[i] === " ") { positions.add(i); positions.add(i + 1); }
        for (const i of positions) {
          for (const c of GENERATIVE_CODE_POINTS) {
            const q = base.slice(0, i) + String.fromCharCode(c) + base.slice(i);
            if (q.trim() === base) continue;
            checked++;
            const r = await offers(q);
            const keys = Object.keys(r).filter((k) => k !== "category_matches");
            const mainLike = r.term === q.trim() && JSON.stringify(keys) === JSON.stringify(["term", "offers"]) &&
              (!guard.hasProtectedSearchClaim(base) || r.offers.length === 0);
            if (!mainLike) {
              broken.push(`${JSON.stringify(q)} → ${JSON.stringify({ k: Object.keys(r), o: offerNames(r) })}`);
              if (broken.length >= 20) break;
            }
          }
        }
      }
      assertTrue(checked > 5_000, `generative findOffers: more than 5 000 insertions checked (${checked})`);
      assertEq(broken, [], "generative findOffers: a non-whitelisted character next to a space or at an end gives main's answer");
    }

    // ══════════════════════════════════════════════════════════════
    // Ground rule, word by word: each listed word (and each zero number),
    // in a phrase that would otherwise lose its end quantity, keeps the phrase
    // exactly as main reads it in both paths.
    // ══════════════════════════════════════════════════════════════
    {
      const claimForms = [
        ...PINNED_NEGATION, ...PINNED_EXCEPTION, ...PINNED_NEGATION_SUFFIXES.map((s) => `gluten${s}`), ...PINNED_ZERO, ...PINNED_REDUCED, ...ZERO_NUMBERS,
      ];
      const parseBroken: string[] = [];
      const offersBroken: string[] = [];
      for (const w of claimForms) {
        const q = `${w} biff 1kg`;
        if (JSON.stringify(splitQueryQuantity(q)) !== JSON.stringify({ product: q, quantities: [] })) parseBroken.push(w);
        const r = await offers(q);
        if (JSON.stringify(r) !== JSON.stringify({ term: q, offers: [] })) offersBroken.push(`${w} → ${JSON.stringify({ k: Object.keys(r), o: offerNames(r) })}`);
      }
      assertEq(parseBroken, [], "ground rule: «<word> biff 1kg» reaches parseNaturalQuery unchanged for every guard word and zero number");
      assertEq(offersBroken, [], "ground rule: findOffers «<word> biff 1kg» is main's answer (empty, main's fields only) for every guard word and zero number");
      // Control: without a claim word the same shape is reinterpreted, so the loop above tests something.
      const control = await offers("tørrmodnet biff 1kg");
      assertEq([splitQueryQuantity("tørrmodnet biff 1kg").product, offerNames(control)], ["tørrmodnet biff", [`${TORRMODNET}: Tørrmodnet biff indrefilet`]],
        "ground rule control: «tørrmodnet biff 1kg» (no claim word) loses its end quantity");
    }

    // ══════════════════════════════════════════════════════════════
    // Slice A: lokal_search and REST extras
    // ══════════════════════════════════════════════════════════════
    {
      const biff1kg = await searchText("biff 1kg");
      assertTrue(!biff1kg.includes(HONEY_1KG), "AC1: lokal_search «biff 1kg» does not list the honey producer with «Honning 1kg»");
      const honey = await searchText("honning");
      assertTrue(honey.includes(HONEY_1KG), "lokal_search «honning» still finds «Honning 1kg» (product names are untouched)");
      assertTrue(!isAsk(await searchText("0g")), "lokal_search «0g» is no quantity-only search (a zero is never a quantity)");
      const noPos = await findOffers({ q: "500 g" }, { db: conn });
      assertEq(noPos, { term: "500 g", offers: [], needs_product: true }, "findOffers «500 g» gives needs_product:true before any position is needed");
      const biff = await offers("biff");
      assertEq(Object.keys(biff), ["term", "offers"], "findOffers «biff»: a phrase that finds offers gives the same fields as before");
      const rest = await callRoute(catalogRouter, "GET", "/offers?q=1kg&near=Oslo&radius_km=50&limit=5");
      assertEq([rest.status, rest.body?.needs_product, rest.body?.offers], [200, true, []],
        "GET /catalog/offers?q=1kg: the shared findOffers gives needs_product:true");
      const mcpOffers = tools.get("lokal_find_offers")!;
      const viaMcp = JSON.parse(textOf(await mcpOffers({ items: ["biff 1kg", "1kg", "brød uten gluten", "norsk lam"], lat: O.lat, lng: O.lng, radius_km: 50 })));
      assertEq([viaMcp[0].term, Object.keys(viaMcp[0]), viaMcp[0].offers.length > 0, viaMcp[1], viaMcp[2], viaMcp[3]],
        ["biff 1kg", ["term", "offers"], true, { term: "1kg", offers: [], needs_product: true }, { term: "brød uten gluten", offers: [] },
          { term: "norsk lam", offers: [] }],
        "lokal_find_offers: «biff 1kg» finds offers with main's fields, «1kg» gives needs_product, a negation and «norsk lam» stay main's answer");
      const allowed = new Set(["term", "offers", "category_matches", "needs_product"]);
      assertEq(viaMcp.flatMap((r: any) => Object.keys(r).filter((k) => !allowed.has(k))), [],
        "lokal_find_offers: no field beyond main's and needs_product");
      // Review r2 B1: 20 long items took ~19 s in lokal_find_offers (main: 5 ms). 1 990 characters, so
      // capFreeText (2 000) leaves them whole.
      const longItems = Array.from({ length: 20 }, (_, i) => PERF_INPUTS[i % PERF_INPUTS.length][1](1_990));
      const t0 = performance.now();
      const viaMcpLong = JSON.parse(textOf(await mcpOffers({ items: longItems, lat: O.lat, lng: O.lng, radius_km: 50 })));
      const mcpMs = performance.now() - t0;
      assertTrue(Array.isArray(viaMcpLong) && viaMcpLong.length === 20 && mcpMs < 2_000,
        `timing: lokal_find_offers with 20 items of about 2 000 characters answers in < 2 s (took ${Math.round(mcpMs)} ms)`);
      const t1 = performance.now();
      for (const item of longItems) await offers(item);
      const findMs = performance.now() - t1;
      assertTrue(findMs < 2_000, `timing: findOffers on the same 20 items in < 2 s (took ${Math.round(findMs)} ms)`);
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
  runRfbSokMengdeFlerordTests({ log: true }).then((s) => {
    console.log(`\n${s.passed} passed, ${s.failed} failed`);
    if (s.failed) console.log(s.failures.join("\n"));
    process.exit(s.failed > 0 ? 1 : 0);
  });
}
