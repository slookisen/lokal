/**
 * A2A dev-request 2026-11-06-rfb-sok-mengde-flerord-og-treffvisning, slice A
 * (narrow, spec addendum 2026-12-03, choice A; delivered alone, board decision
 * 2026-12-07, choice B): a quantity in a food search
 * is not a product word. «biff 1kg» searched the product names for «1kg» too,
 * so lokal_search put the honey producer with «Honning 1kg» on the page,
 * «1kg» alone gave only that producer, and lokal_find_offers looked for the
 * whole text «biff 1kg» as one phrase and found nothing (live 2026-11-06).
 *
 * splitQueryQuantity() takes a quantity out of a search text before it is
 * split into words (once split, «0,5kg» becomes «0» and «5kg»). A quantity is
 * a number («,» or «.» decimals, or «1/2»), optionally after a count and «x»
 * («2 x 500 g»), then a unit, with or without a space: «1kg», «1 kg»,
 * «1000g», «0,5 kg», «500 g», «2 stk», «2stk», «1 l», «3 dl». The unit must
 * end the word, so «5 gårder» and «2 lam» hold no quantity.
 *
 * Narrow on purpose (review rounds 1–3 of PR lokal#1433):
 * - only a quantity at the very start or the very end of the trimmed text is
 *   taken out: «biff 1kg», «1 kg honning»; «honning 1kg biff» and «brød med
 *   0,5 g salt» are left as they are;
 * - never a quantity whose value is 0;
 * - a text of two or more quantities and nothing else («1kg 500g») is
 *   quantity-only too, not a search for «500g» (review r1 N2, PR lokal#1722);
 * - never anything when the text holds a negation, a zero amount or a reduced
 *   amount anywhere (utils/search-claim-guard.ts): the text is returned as
 *   given, so the search reads it exactly as main does;
 * - never anything when the text holds a character outside the whitelist of
 *   isPlainSearchText() (Latin letters, ASCII digits, ASCII space, a decimal
 *   «,»/«.» between digits; review r6 B1, PR lokal#1722/#1734): «Honning, 1 kg»,
 *   «1 kg - honning» and «(500 g)» are read as main reads them too.
 *
 * The quantity is only removed from the search. It never changes which
 * products match or their order, and it is never the quantity of a cart line.
 * Product names are not touched: «Honning 1kg» still matches «honning».
 */

import { hasProtectedSearchClaim, isPlainSearchText } from "./search-claim-guard";

/** The units a quantity may carry, longest first so «kg» is not read as «k» + «g». */
export const QUANTITY_UNITS: readonly string[] = [
  "kilogram", "kilos", "kilo", "kg", "hg", "grams", "gram", "gr", "g",
  "liters", "litres", "liter", "litre", "dl", "cl", "ml", "l",
  "stykker", "stykk", "stk", "pieces", "pcs",
];

const NUMBER = String.raw`\d+(?:[.,/]\d+)?`;
const QUANTITY = String.raw`(?:\d+\s*[x×]\s*)?${NUMBER}\s*(?:${QUANTITY_UNITS.join("|")})(?![\p{L}\p{N}])`;

/*
 * Linear time (review r2 B1, PR lokal#1722). No two neighbouring parts of a
 * pattern below may take the same character, or a long run of spaces or
 * separators makes the regex engine try every way of sharing it out: the old
 * TRAILING (`[\s,;:\-–—]+[(\[]?\s*…`, no start anchor) took ~1 s on 2 000
 * spaces and ONLY_QUANTITIES (the same overlap inside a repeated group)
 * doubled its time per «1kg  ». So:
 * - spaces before a quantity belong to the separator run, and `\s*` follows
 *   only an opening bracket: `SEP+(?:[(\[]\s*)?` (same texts as `SEP+[(\[]?\s*`);
 * - the end `[\s)\]]*[.!?]*\s*$` is written `[\s)\]]*(?:[.!?]+\s*)?$`
 *   (same texts: without a «.!?» the last `\s*` adds nothing);
 * - TRAILING starts only where a separator run starts (lookbehind), which is
 *   where its leftmost match started before too, so `trail.index` is unchanged.
 * Locked by the timing checks in src/routes/rfb-sok-mengde-flerord.test.ts.
 */
/** The end of a text after its last quantity: closing brackets, spaces, then «.!?» and spaces. */
const END = String.raw`[\s)\]]*(?:[.!?]+\s*)?$`;
/** The text is one quantity (optionally in brackets): «1kg», « 500 g », «(2 stk)». */
const WHOLE = new RegExp(String.raw`^[\s(\[]*(${QUANTITY})${END}`, "iu");
/** The text is two or more quantities and separators only: «1kg 500g», «1 kg, 2 stk» (review r1 N2, PR lokal#1722). */
const ONLY_QUANTITIES = new RegExp(
  String.raw`^[\s(\[]*(?:${QUANTITY})(?:[\s)\],;:\-–—+]+(?:[(\[]\s*)?(?:${QUANTITY}))+${END}`, "iu");
/** Each quantity of a text, in order. */
const EACH_QUANTITY = new RegExp(QUANTITY, "giu");
/** A quantity that starts the text and is followed by a separator. */
const LEADING = new RegExp(String.raw`^[\s(\[]*(${QUANTITY})[\s)\]]*[\s,;:\-–—]+`, "iu");
/** A quantity that ends the text and follows a separator (matched from the start of a separator run only). */
const TRAILING = new RegExp(String.raw`(?<![\s,;:\-–—])[\s,;:\-–—]+(?:[(\[]\s*)?(${QUANTITY})${END}`, "iu");

export interface QueryQuantity {
  /** The text without the quantity (trimmed); the text exactly as given when nothing was taken out; "" for a quantity only. */
  product: string;
  /** The quantities taken out, as written, in text order. */
  quantities: string[];
}

/** True when every number in `quantity` has a value above 0 («0 g», «0,0 kg», «2 x 0 g» do not). */
export function quantityIsNonZero(quantity: string): boolean {
  const nums = quantity.match(/\d+(?:[.,/]\d+)?/g) ?? [];
  if (nums.length === 0) return false;
  return nums.every((n) => {
    const [a, b] = n.replace(",", ".").split("/");
    const v = b === undefined ? Number(a) : Number(a) / Number(b);
    return Number.isFinite(v) && v > 0;
  });
}

/**
 * The quantity at the start and/or end of `text`, without the claim guard
 * (exported for the tests that check the start/end and the zero rule on
 * their own). Use splitQueryQuantity().
 */
export function splitEdgeQuantity(text: string): QueryQuantity {
  const raw = String(text ?? "");
  const unchanged: QueryQuantity = { product: raw, quantities: [] };
  const whole = WHOLE.exec(raw);
  if (whole) return quantityIsNonZero(whole[1]) ? { product: "", quantities: [whole[1].trim()] } : unchanged;
  if (ONLY_QUANTITIES.test(raw)) {
    const all = (raw.match(EACH_QUANTITY) ?? []).map((q) => q.trim());
    return all.length > 0 && all.every(quantityIsNonZero) ? { product: "", quantities: all } : unchanged;
  }
  let rest = raw;
  const quantities: string[] = [];
  const lead = LEADING.exec(rest);
  if (lead && quantityIsNonZero(lead[1])) {
    quantities.push(lead[1].trim());
    rest = rest.slice(lead[0].length);
  }
  const trail = TRAILING.exec(rest);
  if (trail && quantityIsNonZero(trail[1])) {
    quantities.push(trail[1].trim());
    rest = rest.slice(0, trail.index);
  }
  if (quantities.length === 0) return unchanged;
  const product = rest.replace(/\s+/g, " ").trim();
  // Nothing but separators left: not a product, and not a clean quantity either — leave the text alone.
  if (!/[\p{L}\p{N}]/u.test(product)) return unchanged;
  return { product, quantities };
}

/** Splits a search text into the product text and its start/end quantity (see the module comment). */
export function splitQueryQuantity(text: string): QueryQuantity {
  const raw = String(text ?? "");
  if (!isPlainSearchText(raw) || hasProtectedSearchClaim(raw)) return { product: raw, quantities: [] };
  return splitEdgeQuantity(raw);
}

/** True when `text` is a quantity and nothing else («1kg», «500 g»): there is no product to search for. */
export function isQuantityOnly(text: string): boolean {
  const { product, quantities } = splitQueryQuantity(text);
  return quantities.length > 0 && product === "";
}
