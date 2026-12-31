/**
 * Shopping planner: the lines of a list as people and assistants write them,
 * read as foods.
 *
 *   splitShoppingList  a pasted text → its lines
 *   readShoppingLine   «- [ ] ½ kg løk, finhakket» → løk, ½ kg
 *
 * Taken off a line: list marks, amounts, packaging («1 pk»), sizes («store»)
 * and what the food is for («til steking»). A line with a claim («uten
 * laktose», «0 % fett») is never shortened: hasProtectedSearchClaim decides, as
 * in the rest of the search. A size, a preparation or a purpose is only taken
 * off when a known food is left.
 *
 * Lines are capped before any pattern runs, and every pattern is anchored.
 */

import { hasProtectedSearchClaim } from "./search-claim-guard";
import { readShoppingItem, SHOPPING_LINE_MAX_LENGTH, type ShoppingItem } from "./shopping-item-match";

/** A pasted list, at most. */
export const SHOPPING_TEXT_MAX_LENGTH = 6000;
/** Lines read from one text. */
export const SHOPPING_TEXT_MAX_LINES = 60;

const MARK = /^(?:[-*•·–—▢□☐✓✔]|\[[ xX]?\]|\d{1,2}[.)](?= )) ?/u;
const ABOUT = /^(?:ca\.?|cirka|omtrent|omlag|about|approx\.?|litt|noen|noe|some|en|ei|et|a|an) /iu;
const NUMBER = /^(?:(?:\d{1,2} ?)?[½¼¾⅓⅔]|\d{1,2}\/\d{1,2}|\d{1,4}(?:[.,]\d{1,2})?(?: ?[-–] ?\d{1,4}(?:[.,]\d{1,2})?)?)(?![\d%/.,½¼¾⅓⅔])/u;
const UNIT = /^(?:kilo(?:gram)?|kg|hg|gram|g|liter|litre|dl|cl|ml|l|pounds?|lbs?|oz|stk|stykk(?:er)?|pk|pakk(?:e|er)|packs?|packets?|boks(?:er)?|cans?|glass|jars?|poser?|bags?|bunt(?:er)?|bunch(?:es)?|fedd|cloves?|neve|klype|beger|kartong(?:er)?|flasker?|bottles?|skiver?|slices?|brett|ss|ts|spiseskje(?:er)?|teskje(?:er)?|dozen|dusin|hoder?|heads?)\.? (?:of |med )?/iu;
const SIZE = /^(?:stor|stort|store|liten|lite|små|mellomstore?|middels|large|small|medium) /iu;
/** «smør (til steking)», «ost, revet», «løk i skiver», «lammekjøtt til fårikål». */
const PURPOSE = / ?(?:\((?:til|for|to|gjerne|helst) [^()]*\)|,? (?:til|for) [^,()]+|,? (?:fin|grov)?(?:revet|hakket|skåret|kuttet|skrelt|smeltet|romtemperert|chopped|grated|sliced|diced|melted|peeled)|,? i (?:skiver|terninger|biter|båter))$/iu;
const FREE_RANGE = /^(egg|eggs) (?:fra|from) (?:frittgående høner|frittgående høns|free[- ]range hens)$/iu;
/** «Meieri:», «Til middag:» — a heading, not a food. */
const HEADING = /^[^\d:]{2,40}:$/u;

function tidy(line: string): string {
  return line.normalize("NFC").replace(/\s+/gu, " ").trim();
}

/** One line of a list as a food. `product` is what is left, `quantity` the amount as written. */
export function readShoppingLine(line: string): ShoppingItem {
  let text = tidy(String(line).slice(0, SHOPPING_LINE_MAX_LENGTH));
  for (let i = 0; i < 2 && MARK.test(text); i++) text = text.replace(MARK, "").trim();
  text = text.replace(/[.;,]+$/u, "");
  // «litt smør» is an amount. With more words it can be a claim («litt salt smør»), and is left alone.
  const some = /^(litt|noe|some) (\p{L}+)$/iu.exec(text);
  const someFood = some ? readShoppingItem(some[2]!) : null;
  if (someFood?.key) return { ...someFood, raw: line, quantity: some![1]! };
  const raw = readShoppingItem(text);
  if (!text || hasProtectedSearchClaim(text)) return raw;

  // The amount in front: «ca. 3-4 store», «en pakke», «½ kg».
  let rest = text;
  let amount = "";
  const take = (pattern: RegExp): void => {
    const m = pattern.exec(rest);
    if (m && m[0].length < rest.length) { amount += m[0]; rest = rest.slice(m[0].length).trimStart(); if (!amount.endsWith(" ")) amount += " "; }
  };
  take(ABOUT);
  take(ABOUT);
  take(NUMBER);
  take(/^x /iu);
  take(UNIT);
  const plain = readShoppingItem(rest);
  const quantity = /\d|[½¼¾⅓⅔]|\p{L}{4}/u.test(amount) ? amount.trim() : null;
  const withAmount = (item: ShoppingItem): ShoppingItem => ({ ...item, raw: line, quantity: item.quantity ?? quantity });
  if (plain.key) return withAmount(plain);

  // Only when a known food is left.
  let short = rest.replace(FREE_RANGE, "frittgående $1");
  for (let i = 0; i < 2; i++) {
    short = short.replace(SIZE, "").replace(PURPOSE, "").trim();
    const known = readShoppingItem(short);
    if (known.key) return withAmount(known);
  }
  return withAmount(plain);
}

/**
 * The lines of a pasted list. One per line; a text on one line is split at
 * commas and semicolons, but not inside a number («1,5 kg»), and an amount
 * alone stays with the food before it («poteter, 2 kg»).
 */
export function splitShoppingList(text: string): string[] {
  const capped = String(text).slice(0, SHOPPING_TEXT_MAX_LENGTH);
  const lines = capped.split(/\r\n|\r|\n/u).map(tidy).filter((l) => l && !HEADING.test(l));
  const out: string[] = [];
  const single = lines.length === 1;
  for (const line of lines) {
    const parts = single ? line.replace(/^[^,;:]{2,40}: (?=[^,;]+[,;])/u, "").split(/;|,(?!\d)|\s(?:og|and)\s(?=[^,;]*$)/u) : [line];
    for (const part of parts) {
      const p = tidy(part);
      if (!p) continue;
      const last = out.length - 1;
      if (single && last >= 0 && (/^(?:ca\.? )?\d[\d.,/ ]{0,8} ?\p{L}{0,8}\.?$/u.test(p) && readShoppingItem(p).key === null || PURPOSE.test(`x, ${p}`))) {
        // «poteter, 2 kg» and «ost, revet» are one food.
        if (!readShoppingLine(p).key) { out[last] += `, ${p}`; continue; }
      }
      out.push(p);
      if (out.length >= SHOPPING_TEXT_MAX_LINES) return out;
    }
  }
  return out;
}
