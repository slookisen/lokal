/**
 * shopping-item-match.test.ts — shopping planner, slice S1.
 *
 * - readShoppingItem(): quantities, inflections, English, and what must never
 *   be interpreted (negations, zero and reduced amounts, unknown words) or
 *   dropped (the organic claim).
 * - judgeItemName() against the two hand-judged answer keys. The gate is the
 *   agreed one: at least 97 % of the automatic choices right, at least 95 % of
 *   the right products found, and no wrong product at all in either key.
 * - findOffers() with RFB_ITEM_MATCH_ENABLED off (as before) and on.
 *
 * Standalone: npx tsx src/utils/shopping-item-match.test.ts
 */

import Database from "better-sqlite3";
import { __setDbForTesting, __initSchemaForTesting, __peekDbForTesting } from "../database/init";
import { readShoppingItem, judgeItemName, judgeShoppingItem } from "./shopping-item-match";
import { scoreItemKey } from "./shopping-item-match.eval";

export interface TestSummary { passed: number; failed: number; failures: string[] }

const OSLO = { lat: 59.9289, lng: 10.7522 };

export async function runShoppingItemMatchTests(opts: { log?: boolean } = {}): Promise<TestSummary> {
  const log = opts.log ?? false;
  let passed = 0;
  let failed = 0;
  const failures: string[] = [];
  const ok = (cond: boolean, label: string): void => {
    if (cond) { passed++; if (log) console.log(`  ✓ ${label}`); } else { failed++; failures.push(`✗ ${label}`); if (log) console.log(`  ✗ ${label}`); }
  };
  const eq = (actual: unknown, expected: unknown, label: string): void =>
    ok(JSON.stringify(actual) === JSON.stringify(expected), `${label} (expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)})`);

  // ── Lines ──
  const lines: Array<[string, string | null, string | null]> = [
    ["egg", "egg", null], ["12 egg", "egg", "12"], ["egg 12", "egg", "12"], ["2 x brød", "brød", "2"], ["Brød x 2", "brød", "2"],
    ["poteter (2 kg)", "poteter", "2 kg"], ["2 kg poteter", "poteter", "2 kg"], ["Poteter, 2 kg", "poteter", "2 kg"], ["- 1,5 l melk", "melk", "1,5 l"],
    ["gulrot", "gulrøtter", null], ["Gulrøtter", "gulrøtter", null], ["et brød", "brød", null], ["1 pakke smør", "smør", "1"],
    ["eggs", "egg", null], ["2 kg potatoes", "poteter", "2 kg"], ["butter", "smør", null], ["karbonadedeig", "kjøttdeig", null],
  ];
  for (const [line, key, quantity] of lines) {
    const r = readShoppingItem(line);
    eq([r.key, r.quantity], [key, quantity], `reads «${line}»`);
  }
  // A protected claim, or a word this module does not know: never interpreted, the text is kept.
  const unread = [
    "melk uten laktose", "laktosefri melk", "glutenfritt brød", "brød -gluten", "litt smør", "syltetøy med lite sukker",
    "brød (0 g gluten)", "brød u/gluten", "ikke smør", "blå poteter", "veganost", "drage", "", "   ", "x".repeat(500),
  ];
  for (const line of unread) {
    const r = readShoppingItem(line);
    eq([r.key, r.organic], [null, false], `does not interpret «${line.slice(0, 30)}»`);
  }
  eq(readShoppingItem("melk uten laktose").product, "melk uten laktose", "an unread line keeps its text");
  const organic = readShoppingItem("økologiske egg");
  eq([organic.key, organic.organic], ["egg", true], "«økologiske egg» keeps the organic claim");
  const free = readShoppingItem("frittgående egg");
  eq(judgeShoppingItem(free, "Egg fra frittgående høner"), "exact", "«frittgående egg» accepts a name that says so");
  eq(judgeShoppingItem(free, "Egg"), null, "«frittgående egg» rejects a name that does not say so");
  const fresh = readShoppingItem("fersk laks");
  eq([judgeShoppingItem(fresh, "Laks"), judgeShoppingItem(fresh, "Røkt laks")], ["exact", null], "«fersk laks» is not smoked salmon");
  eq(judgeShoppingItem(readShoppingItem("røkt laks"), "Varmrøkt laks"), "exact", "«røkt laks» is what was asked for, not a variant");
  eq([judgeShoppingItem(readShoppingItem("laks"), "Varmrøkt laks"), judgeShoppingItem(readShoppingItem("lammelår"), "Lammelår")], ["variant", "exact"], "a variant of a plain wish, exact for its own name");

  // ── Names ──
  for (const file of ["dev", "holdout"] as const) {
    const s = scoreItemKey(file);
    ok(s.pairs >= 300, `${file}: at least 300 pairs (${s.pairs})`);
    ok(s.chosenRight / s.chosen >= 0.97, `${file}: ≥ 97 % of automatic choices right (${s.chosenRight}/${s.chosen})`);
    ok(s.found / s.wanted >= 0.95, `${file}: ≥ 95 % of right products found (${s.found}/${s.wanted})`);
    eq(s.wrongProduct, [], `${file}: no wrong product`);
  }
  const otherProducts: Array<[string, string]> = [
    ["mel", "Caramel Explorer"], ["brød", "Bibrød / perga"], ["løk", "Frø og løk"], ["epler", "Eple & bringebær saft"],
    ["pølser", "Blodpølse"], ["bringebær", "Bringebær Gose"], ["elgkjøtt", "Elg Chorizo"],
  ];
  for (const [key, name] of otherProducts) eq(judgeItemName(key, name), null, `«${name}» is not ${key} (read in the whole catalogue)`);
  eq(judgeItemName("egg", "Sunnmørsegg", ["eggs"]), "exact", "an unseen compound in its own category");
  eq(judgeItemName("egg", "Sunnmørsegg", ["bakery"]), null, "an unseen compound in another category");
  eq(judgeItemName("no-such-item", "Egg"), null, "an unknown key gives no verdict");

  // Linear time: long hostile names and lines.
  const t0 = Date.now();
  for (const s of [" ".repeat(20000), "(".repeat(20000), "egg ".repeat(5000), "1 ".repeat(10000), "a-".repeat(10000), "med ".repeat(5000)]) {
    judgeItemName("egg", s); judgeItemName("brunost", s); readShoppingItem(s);
  }
  ok(Date.now() - t0 < 500, `hostile input stays fast (${Date.now() - t0} ms)`);

  // ── findOffers ──
  const prevDb = __peekDbForTesting();
  const prevFlag = process.env.RFB_ITEM_MATCH_ENABLED;
  const db = new Database(":memory:");
  db.pragma("foreign_keys = ON");
  __setDbForTesting(db as any);
  __initSchemaForTesting(db as any);
  const prevLog = console.log;
  if (!log) console.log = () => { /* quiet */ };
  try {
    const add = (id: string, products: string[], km: number): void => {
      db.prepare(`
        INSERT INTO agents (id, name, description, provider, contact_email, url, role, api_key, lat, lng, city, is_active, is_verified)
        VALUES (?, ?, 'test', 'test', ?, 'https://example.com', 'producer', ?, ?, ?, 'Oslo', 1, 1)
      `).run(id, `${id} Gård`, `${id}@example.com`, `key-${id}`, OSLO.lat + km / 111, OSLO.lng);
      db.prepare("INSERT INTO agent_knowledge (agent_id, verification_status) VALUES (?, 'verified')").run(id);
      products.forEach((n, i) => db.prepare("INSERT INTO products (id, agent_id, name, name_norm) VALUES (?, ?, ?, ?)").run(`${id}-${i}`, id, n, n.toLowerCase()));
    };
    add("a-kniv", ["Smørkniv av einer", "Påskeegg - Flåklypa"], 1);
    add("b-gront", ["Gulrøtter", "BRINGEBÆR"], 2);
    add("c-meieri", ["Hemsmør", "Dagsferske egg"], 3);
    add("d-okologisk", ["Økologiske egg"], 4);
    const { findOffers } = require("../services/catalog-offers") as typeof import("../services/catalog-offers");
    const names = async (q: string): Promise<string[]> => (await findOffers({ q, ...OSLO, radiusKm: 20 }, { db })).offers.map((o) => o.product_name);

    delete process.env.RFB_ITEM_MATCH_ENABLED;
    eq(await names("smør"), ["Smørkniv av einer", "Hemsmør"], "flag off: as before");
    eq([await names("gulrot"), await names("12 egg")], [[], []], "flag off: no inflection, no count");
    process.env.RFB_ITEM_MATCH_ENABLED = "1";
    eq(await names("smør"), ["Hemsmør"], "flag on: no butter knife");
    eq(await names("gulrot"), ["Gulrøtter"], "flag on: «gulrot» finds «Gulrøtter»");
    ok((await names("12 egg")).includes("Dagsferske egg") && !(await names("12 egg")).some((n) => n.startsWith("Påske")), "flag on: «12 egg» finds eggs, not the Easter egg");
    eq(await names("bringebær"), ["BRINGEBÆR"], "flag on: a name in capitals with æ is found");
    eq(await names("økologiske egg"), [], "flag on: without a Debio status no row answers an organic wish");
    eq(await names("smørkniv"), ["Smørkniv av einer"], "flag on: a term the module does not know is looked up as before");
    eq((await findOffers({ q: "12 egg", ...OSLO }, { db })).term, "12 egg", "flag on: `term` is what was sent");
  } finally {
    console.log = prevLog;
    if (prevFlag === undefined) delete process.env.RFB_ITEM_MATCH_ENABLED; else process.env.RFB_ITEM_MATCH_ENABLED = prevFlag;
    __setDbForTesting(prevDb as any);
    db.close();
  }
  return { passed, failed, failures };
}

if (require.main === module) {
  runShoppingItemMatchTests({ log: process.argv.includes("--log") }).then((r) => {
    console.log(`\n  shopping-item-match: ${r.passed} passed, ${r.failed} failed`);
    for (const f of r.failures) console.log("  " + f);
    process.exit(r.failed ? 1 : 0);
  });
}
