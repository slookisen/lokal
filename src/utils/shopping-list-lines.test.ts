/**
 * shopping-list-lines.test.ts — shopping planner: pasted lists read as foods.
 * Standalone: npx tsx src/utils/shopping-list-lines.test.ts
 */
import { readShoppingLine, splitShoppingList, SHOPPING_TEXT_MAX_LINES } from "./shopping-list-lines";

export interface TestSummary { passed: number; failed: number; failures: string[] }

/** line → food key, amount. */
const LINES: ReadonlyArray<[string, string | null, string | null]> = [
  ["12 egg", "egg", "12"], ["2 kg poteter", "poteter", "2 kg"], ["poteter 2 kg", "poteter", "2 kg"], ["poteter, 2 kg", "poteter", "2 kg"],
  ["egg (12 stk)", "egg", "12 stk"], ["Poteter: 2 kg", "poteter", "2 kg"], ["melk 1l", "melk", "1l"], ["hvitløk x 2", "hvitløk", "2"],
  ["- 2 kg poteter", "poteter", "2 kg"], ["• egg", "egg", null], ["- [ ] egg", "egg", null], ["[x] 6 egg", "egg", "6"], ["1. poteter", "poteter", null], ["2) smør", "smør", null],
  ["en pakke smør", "smør", "en pakke"], ["1 pk smør", "smør", "1 pk"], ["1 pk. smør", "smør", "1 pk."], ["1 boks honning", "honning", "1 boks"], ["1 bunt gulrøtter", "gulrøtter", "1 bunt"],
  ["½ kg løk", "løk", "½ kg"], ["1/2 kg løk", "løk", "1/2 kg"], ["1 ½ kg løk", "løk", "1 ½ kg"], ["3-4 gulrøtter", "gulrøtter", "3-4"], ["ca. 1 kg epler", "epler", "ca. 1 kg"], ["litt smør", "smør", "litt"], ["litt salt smør", null, null],
  ["2 store løk", "løk", "2"], ["smør (til steking)", "smør", null], ["ost, revet", "ost", null], ["2 løk, finhakket", "løk", "2"], ["1,5 kg lammekjøtt til fårikål", "lammekjøtt", "1,5 kg"],
  ["a dozen eggs", "egg", "a dozen"], ["2 lbs potatoes", "poteter", "2 lbs"], ["1 jar of honey", "honning", "1 jar of"], ["3 large carrots", "gulrøtter", "3"],
  ["6 egg fra frittgående høner", "egg", "6"],
  // A claim is never taken off, so the line is not read as the plain food.
  ["melk uten laktose", null, null], ["1 liter melk (uten laktose)", null, null], ["ost, 0 % fett", null, null], ["egg, ikke fra burhøns", null, null],
  // Not foods we know: the words stay.
  ["1 pk tannkrem", null, "1 pk"], ["vaskemiddel", null, null],
];

const LISTS: ReadonlyArray<[string, string[]]> = [
  ["2 kg poteter\n12 egg\r\n\nsmør\n", ["2 kg poteter", "12 egg", "smør"]],
  ["poteter, gulrøtter og løk", ["poteter", "gulrøtter", "løk"]],
  ["Handleliste: 2 kg poteter, 1,5 kg lammekjøtt, 12 egg", ["2 kg poteter", "1,5 kg lammekjøtt", "12 egg"]],
  ["poteter, 2 kg, egg", ["poteter, 2 kg", "egg"]],
  ["ost, revet, egg", ["ost, revet", "egg"]],
  ["Grønt:\n- løk\n- kål\nMeieri:\n- smør", ["- løk", "- kål", "- smør"]],
  ["løk; kål; smør", ["løk", "kål", "smør"]],
  ["ost, revet\negg", ["ost, revet", "egg"]],
  ["eggs, butter and honey", ["eggs", "butter", "honey"]],
  ["", []],
];

export async function runShoppingListLinesTests(opts: { log?: boolean } = {}): Promise<TestSummary> {
  let passed = 0, failed = 0;
  const failures: string[] = [];
  const eq = (a: unknown, b: unknown, label: string): void => {
    const good = JSON.stringify(a) === JSON.stringify(b);
    if (good) passed++; else { failed++; failures.push(`✗ ${label} (expected ${JSON.stringify(b)}, got ${JSON.stringify(a)})`); }
    if (opts.log && !good) console.log("  " + failures[failures.length - 1]);
  };
  for (const [line, key, quantity] of LINES) {
    const r = readShoppingLine(line);
    eq([r.key, r.quantity], [key, quantity], `«${line}»`);
  }
  eq(readShoppingLine("6 egg fra frittgående høner").requires.length > 0, true, "«frittgående» is kept as a requirement");
  eq(readShoppingLine("1 kg økologiske gulrøtter").organic, true, "«økologisk» is kept");
  eq(/uten laktose/.test(readShoppingLine("1 liter melk (uten laktose)").product), true, "the claim is still in the product text");
  eq(readShoppingLine("1 pk tannkrem").product, "tannkrem", "an unknown item loses its amount, nothing else");
  for (const [text, want] of LISTS) eq(splitShoppingList(text), want, `list ${JSON.stringify(text.slice(0, 40))}`);
  eq(splitShoppingList("egg\n".repeat(500)).length, SHOPPING_TEXT_MAX_LINES, "a long text is cut");
  // Linear time: hostile text of every kind the patterns look at.
  const t0 = Date.now();
  for (const bad of ["1 ", "a ", "- ", "(til ", ", ", "½", "en pakke ", "1-", " i ", "x, "]) { splitShoppingList(bad.repeat(6000)); readShoppingLine(bad.repeat(6000)); }
  const ms = Date.now() - t0;
  eq(ms < 1000, true, `hostile text is read in ${ms} ms`);
  return { passed, failed, failures };
}

if (require.main === module) {
  runShoppingListLinesTests({ log: true }).then((s) => { console.log(`\n  shopping-list-lines: ${s.passed} passed, ${s.failed} failed`); process.exit(s.failed ? 1 : 0); });
}
