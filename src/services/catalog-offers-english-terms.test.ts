/**
 * catalog-offers-english-terms.test.ts — A2A dev-request
 * 2026-12-25-rfb-varesok-engelske-ord-og-claude-lenke, point 1:
 *
 *   AK2  an English product name gives the offers of the Norwegian word, and
 *        an English word without a Norwegian one gives an empty answer;
 *   AK3  a Norwegian search is looked up alone, with no new field.
 *
 * Own in-memory DB, coordinates as position: no geocoding, no network.
 * Standalone: npx tsx src/services/catalog-offers-english-terms.test.ts
 */

import Database from "better-sqlite3";
import { __setDbForTesting, __initSchemaForTesting, __peekDbForTesting } from "../database/init";
import { norwegianTermsForEnglishProduct } from "../i18n/product-glossary";
import { findOffers } from "./catalog-offers";

export interface TestSummary { passed: number; failed: number; failures: string[] }

const OSLO = { lat: 59.9139, lng: 10.7522 };

export async function runCatalogOffersEnglishTermsTests(opts: { log?: boolean } = {}): Promise<TestSummary> {
  const s: TestSummary = { passed: 0, failed: 0, failures: [] };
  const eq = (actual: unknown, expected: unknown, label: string): void => {
    const good = JSON.stringify(actual) === JSON.stringify(expected);
    if (good) s.passed++;
    else { s.failed++; s.failures.push(`✗ ${label} (expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)})`); }
    if (opts.log) console.log(good ? `  ok ${label}` : `  ${s.failures[s.failures.length - 1]}`);
  };

  const prevDb = __peekDbForTesting();
  const db = new Database(":memory:");
  __setDbForTesting(db as any);
  __initSchemaForTesting(db as any);
  try {
    // Each producer a little further north than the one before, so the order by distance is known.
    let n = 0;
    const producer = (id: string, products: string[]): void => {
      n++;
      db.prepare(
        `INSERT INTO agents (id, name, description, provider, contact_email, url, role, api_key, lat, lng, city, is_active, is_verified)
         VALUES (?, ?, 'test', 'test', ?, 'https://example.com', 'producer', ?, ?, ?, 'Oslo', 1, 1)`,
      ).run(id, `Gården ${n}`, `${id}@example.com`, `key-${id}`, OSLO.lat + n / 1000, OSLO.lng);
      db.prepare("INSERT INTO agent_knowledge (agent_id, verification_status) VALUES (?, 'verified')").run(id);
      products.forEach((name, i) => db.prepare(
        "INSERT INTO products (id, agent_id, name, name_norm, price_nok) VALUES (?, ?, ?, ?, 50)",
      ).run(`${id}-${i}`, id, name, name.toLowerCase()));
    };
    producer("fersk-fisk", ["Fersk fisk"]);
    producer("honning", ["Sommerhonning", "Honning"]);
    producer("egg", ["Egg fra frittgående høns"]);
    producer("potet", ["Poteter"]);
    producer("jordbaer", ["Jordbær"]);
    producer("eple", ["Epler"]);
    producer("gulrot", ["Gulrøtter"]);
    producer("lam", ["Lammekjøtt", "Lam"]);
    producer("laks", ["Røkt laks"]);
    producer("smor", ["Smør"]);
    producer("brod", ["Brød"]);
    producer("melk", ["Melk"]);
    producer("geitost", ["Geitost"]);
    producer("honning-2", ["Lynghonning"]);

    const find = (q: string) => findOffers({ q, ...OSLO, radiusKm: 20, limit: 5 }, { db: db as any });
    const shown = (r: Awaited<ReturnType<typeof find>>) =>
      [...r.offers.map((o) => [o.producer.agent_id, o.product_name]), ...(r.category_matches ?? []).map((c) => [c.producer.agent_id, c.category])];

    // ── AK2: the English name gives what the Norwegian word gives ──────────
    for (const [en, no, id] of [
      ["honey", "honning", "honning"], ["eggs", "egg", "egg"], ["potatoes", "poteter", "potet"], ["strawberries", "jordbær", "jordbaer"],
      ["apples", "epler", "eple"], ["carrots", "gulrøtter", "gulrot"], ["lamb", "lam", "lam"], ["salmon", "laks", "laks"],
      ["butter", "smør", "smor"], ["bread", "brød", "brod"], ["milk", "melk", "melk"],
    ] as const) {
      const [e, o] = [await find(en), await find(no)];
      eq(shown(o).some(([agent]) => agent === id), true, `«${no}» finds ${id} (the fixture)`);
      eq(shown(e), shown(o), `«${en}» gives the same as «${no}»`);
      eq([e.term, e.searched_as?.includes(no)], [en, true], `«${en}»: term is what was sent, searched_as names «${no}»`);
    }
    const honey = await find("honey");
    eq(shown(honey), [["honning", "Honning"], ["honning-2", "Lynghonning"]], "«honey»: one offer per producer, its best match, nearest first");
    eq(shown(await find("Honey ")), shown(honey), "case and spaces do not matter");
    eq(shown(await find("honey 500 g")), shown(honey), "a quantity beside the English name does not matter");
    eq(shown(await find("goat cheese")), [["geitost", "Geitost"]], "a name of two words is looked up as one product");

    // The whole text must be the name: «fresh» alone would offer fresh fish for eggs.
    eq(norwegianTermsForEnglishProduct("fresh eggs"), [], "«fresh eggs» is no product name in the glossary");
    eq(shown(await find("fresh eggs")).some(([agent]) => agent === "fersk-fisk"), false, "«fresh eggs» does not offer «Fersk fisk»");

    // An English word without a Norwegian one: empty, no error, no searched_as.
    for (const q of ["dragonfruit", "surfboard", "", "   "]) eq(await find(q), { term: q.trim(), offers: [] }, `«${q}» gives an empty answer`);

    // ── AK3: a Norwegian search has no translation ─────────────────────────
    for (const q of ["honning", "egg", "poteter", "laks", "fisk", "smør", "geitost", "lam", "melk", "epler", "ost", "saft", "burger", "and"]) {
      const r = await find(q);
      eq([norwegianTermsForEnglishProduct(q), "searched_as" in r], [[], false], `«${q}» is looked up alone`);
    }
    eq(shown(await find("honning")), [["honning", "Honning"], ["honning-2", "Lynghonning"]], "«honning»: as before");
    eq(shown(await find("fisk")), [["fersk-fisk", "Fersk fisk"]], "«fisk»: as before");

    // ── Several words for one name: the best match over all of them, the sent word included ──
    producer("honningol", ["Honey beer"]);
    eq(shown(await find("honey")).at(-1), ["honningol", "Honey beer"], "«honey» also finds a product whose own name is English");
    producer("storfe", ["Storfebein", "Storfekjøtt"]);
    eq(shown(await find("beef")), [["storfe", "Storfekjøtt"]], "«beef»: the best match over the Norwegian words, not the last one's");
    // «ost» may end a word of a row in its own category; the category is the Norwegian word's.
    producer("brunost", ["Brunost"]);
    db.prepare("UPDATE products SET category = 'ost' WHERE agent_id = 'brunost'").run();
    eq(shown(await find("cheese")).some(([agent]) => agent === "brunost"), true, "«cheese» finds «Brunost», as «ost» does");
    eq(shown(await find("cheese")), shown(await find("ost")), "«cheese» gives the same as «ost»");
    // A producer that lists only the category.
    producer("gront", ["Grønnsaker"]);
    db.prepare("UPDATE products SET price_nok = NULL WHERE agent_id = 'gront'").run();
    const vegetables = await find("vegetables");
    eq([vegetables.offers.length, vegetables.category_matches?.map((c) => c.producer.agent_id), vegetables.searched_as?.includes("grønnsaker")], [0, ["gront"], true], "«vegetables»: a category answer also names the Norwegian words");

    // LIKE signs in the text are plain characters, also beside a translation.
    eq(shown(await find("hone_")), [], "«hone_» is no wildcard");
  } finally {
    if (prevDb) __setDbForTesting(prevDb as any);
    db.close();
  }
  return s;
}

if (require.main === module) {
  runCatalogOffersEnglishTermsTests({ log: true }).then((r) => {
    console.log(`\ncatalog-offers-english-terms: ${r.passed} passed, ${r.failed} failed`);
    process.exit(r.failed === 0 ? 0 : 1);
  });
}
