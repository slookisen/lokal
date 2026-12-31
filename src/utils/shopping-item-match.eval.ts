/**
 * Prints how judgeItemName() does against a hand-judged answer key.
 *   npx tsx src/utils/shopping-item-match.eval.ts dev|holdout [--list]
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { judgeItemName } from "./shopping-item-match";

export interface ItemKeyScore { pairs: number; chosen: number; chosenRight: number; wanted: number; found: number; wrongProduct: string[]; wrongLevel: string[]; missed: string[] }

export function scoreItemKey(file: "dev" | "holdout"): ItemKeyScore {
  const key = JSON.parse(fs.readFileSync(path.join(__dirname, `../../tests/fixtures/shopping/item-match-${file}.json`), "utf8")) as
    { items: Record<string, { yes: string[]; variant: string[]; no: string[] }> };
  const s: ItemKeyScore = { pairs: 0, chosen: 0, chosenRight: 0, wanted: 0, found: 0, wrongProduct: [], wrongLevel: [], missed: [] };
  for (const [item, marks] of Object.entries(key.items)) {
    for (const mark of ["yes", "variant", "no"] as const) {
      for (const name of marks[mark]) {
        const v = judgeItemName(item, name);
        s.pairs++;
        if (mark === "yes") { s.wanted++; if (v === "exact") s.found++; else s.missed.push(`${item}: ${name} → ${v}`); }
        if (v === "exact") { s.chosen++; if (mark === "yes") s.chosenRight++; }
        if (mark === "no" && v) s.wrongProduct.push(`${item}: ${name} → ${v}`);
        if (mark === "variant" && v !== "variant") s.wrongLevel.push(`${item}: ${name} → ${v}`);
      }
    }
  }
  return s;
}

if (require.main === module) {
  const which = process.argv[2] === "holdout" ? "holdout" : "dev";
  const s = scoreItemKey(which);
  const pct = (a: number, b: number) => `${(100 * a / b).toFixed(1)} % (${a}/${b})`;
  console.log(`${which}: ${s.pairs} pairs | automatic choice right ${pct(s.chosenRight, s.chosen)} | items found ${pct(s.found, s.wanted)} | wrong product ${s.wrongProduct.length} | variant level ${s.wrongLevel.length}`);
  if (process.argv.includes("--list")) for (const k of ["wrongProduct", "missed", "wrongLevel"] as const) { console.log(`-- ${k}`); for (const l of s[k]) console.log("  " + l); }
}
