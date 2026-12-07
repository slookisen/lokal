/**
 * A2A dev-request 2026-11-06-rfb-sok-mengde-flerord-og-treffvisning, spec
 * addendum 2026-12-03 (choice A, Daniel live 2026-12-02): no normalisation of
 * a food search may remove or change a negation, a zero amount or a reduced
 * amount. Slice A is delivered alone (board decision 2026-12-07, choice B):
 * the start/end quantity extraction of utils/query-quantity.ts; slice B adds
 * the narrow word path of services/catalog-offers.ts (offersWordPath), which
 * also reads these guards. Earlier attempts (PR lokal#1433, #1722, #1735)
 * were rejected because each normalisation found a new way to flip such a
 * claim: «brød uten gluten» offered «Brød med
 * gluten», «syltetøy med lite sukker» offered «Syltetøy med sukker», and
 * «brød med 0g gluten» offered «Brød med gluten» (false allergen and
 * reduced-sugar claims).
 *
 * So the rule is coarse on purpose: when such a word or number stands
 * anywhere in the phrase, the search reads the phrase exactly as main does.
 * The lists are the one explicit place for this rule and are locked by
 * src/routes/rfb-sok-mengde-flerord.test.ts (removing a word turns it red).
 * A word that is here too often only gives main's answer, never a wrong one.
 *
 * Pure: no DB, no imports.
 */

/** Negation and absence words, whole words, lower case (Norwegian, Swedish, Danish, English, and «without» in a few more). */
export const SEARCH_NEGATION_WORDS: ReadonlySet<string> = new Set([
  "uten", "utan", "uden", "ikke", "ikkje", "inte", "ingen", "unntatt",
  "fri", "frie", "fritt",
  "without", "not", "no", "non", "free", "except", "never", "nor", "neither", "none",
  // «doesn't», «isn't», «don't», «hasn't» … split at the apostrophe (review r1 B1, PR lokal#1722)
  "doesn", "isn", "don", "dont", "doesnt", "isnt",
  "hasn", "haven", "hadn", "didn", "wasn", "weren", "aren", "won", "wouldn", "couldn", "shouldn", "mustn", "needn",
  // «without» / «not» in French, German, Italian, Spanish, Portuguese, Dutch, Swedish/Danish («ej»), and the
  // Norwegian «ei» («not», also an article) and Spanish «sin» (also Norwegian «his/her»): coarse on purpose, a
  // phrase with one only gets main's answer (review r2 N1, PR lokal#1722: «saft sin sukker» gave «Saft med sukker»).
  "sans", "ohne", "senza", "sin", "sem", "zonder", "ei", "ej",
]);

/**
 * «u/», «u.» and «u-», Norwegian short for «uten» («u/sukker», «u. gluten»,
 * «pizza u/ost», «sukker u/», «u-sukker»), and English «w/o» («saft w/o
 * sugar»): a standalone «u» right before «/», «.» or «-», or a standalone
 * «w/o». Read from the raw text in NFKC form, so the full-width «／», «．» and
 * «－» count too («u／sukker»), since claimTokens() drops the punctuation and
 * leaves a bare «u» or «w», «o» (review r1 B1, review r2 N6, PR lokal#1722).
 * Linear: a «\s*» runs only right after a standalone «u» or «w».
 */
export const SEARCH_SHORT_NEGATION = /(?:^|[^\p{L}\p{N}])(?:u\s*[\/.\-\u2010\u2011]|w\s*\/\s*o(?![\p{L}\p{N}]))/iu;

/**
 * An exclusion operator glued to the next word: «brød -gluten», «-gluten
 * brød», «brød, -gluten», «brød (-gluten)», «brød !gluten», «brød ~gluten»,
 * «brød ^gluten», «brød ¬gluten», «brød ÷gluten» and the dash variants «−», «–»,
 * «—», «‐», also before a quote, bracket or other sign a word split drops
 * («brød -"gluten"», «brød -(gluten)», «brød -«gluten»», «-.gluten»). A word
 * split drops all of these, so the operator vanished and «brød -gluten»
 * offered «Brød med gluten» (review r4 B1, r5 B1, PR lokal#1722). The
 * whitelist (isPlainSearchText) already keeps every such text as main reads
 * it; this stays as a second layer. The operator must stand at the start or after a character
 * that is no letter or digit, and the next character must be neither
 * whitespace nor a digit: «ø-merket», «hel-melk» and «2-pakning» (a letter or
 * digit before the dash), a free-standing dash with spaces around it («1 kg -
 * honning»), an operator at the end («honning -») and «~1kg» are no negation.
 * Read from the raw text in NFKC form, so the full-width «－», «！», «～», «＾»
 * count too. Linear: no quantifier at all (one lookahead character).
 */
export const SEARCH_OPERATOR_NEGATION = /(?:^|[^\p{L}\p{N}])[-\u2010\u2011\u2012\u2013\u2014\u2212!~\u00ac^\u00f7](?=[^\s\p{N}])/u;

/**
 * Endings that make a word a negation: «glutenfri», «laktosefrie»,
 * «glutenfritt», «sugarfree». A word that only ends like this («fri» alone)
 * is in SEARCH_NEGATION_WORDS too.
 */
export const SEARCH_NEGATION_SUFFIXES: readonly string[] = ["fri", "frie", "fritt", "free"];

/**
 * Exception words, whole words, lower case: «annet enn», «andre … enn»,
 * «bortsett fra», «other than», «but», «besides». They turn the next word
 * into what the buyer does NOT want («syltetøy med annet enn sukker»), so
 * they count as a negation (review r7 B1, PR lokal#1735: the word path
 * dropped them as filler and offered «Syltetøy med sukker»). Coarse on
 * purpose: a phrase with one only gets main's answer.
 */
export const SEARCH_EXCEPTION_WORDS: ReadonlySet<string> = new Set([
  "annet", "annen", "andre", "anna", "enn", "bortsett", "utenom", "foruten", "unntak",
  "other", "others", "than", "but", "besides", "excluding", "excl",
]);

/**
 * Endings that make a word a reduced or absent amount: «sukkerredusert»,
 * «fettreduserte», «laktosearm», «sukkerlett», «sugarlight», «sugarless»,
 * «sukkerløs», «glutenlaus» (review N1 on lokal#1755: the compound forms
 * slipped the whole-word lists). An ending counts only after a stem of at
 * least SEARCH_REDUCED_AMOUNT_SUFFIX_MIN_STEM letters (4 for «arm», so
 * «farm», «varm», «alarm», «sjarm» hold none), and «lett» not after an «e»
 * («kotelett», «omelett» are dishes, not «light»). Coarse on purpose: a
 * phrase with one only gets main's answer.
 */
export const SEARCH_REDUCED_AMOUNT_SUFFIXES: readonly string[] = [
  "redusert", "reduserte", "arm", "arme", "lett", "light", "less", "løs", "løse", "løst", "laus", "lause",
];

/** The shortest stem before a SEARCH_REDUCED_AMOUNT_SUFFIXES ending (see there). */
export const SEARCH_REDUCED_AMOUNT_SUFFIX_MIN_STEM = 3;

/** True for a word with a reduced/absent-amount ending (SEARCH_REDUCED_AMOUNT_SUFFIXES). */
export function isReducedAmountSuffixToken(token: string): boolean {
  return SEARCH_REDUCED_AMOUNT_SUFFIXES.some((s) => {
    if (!token.endsWith(s)) return false;
    const stem = token.slice(0, token.length - s.length);
    const minStem = s.startsWith("arm") ? 4 : SEARCH_REDUCED_AMOUNT_SUFFIX_MIN_STEM;
    if (stem.length < minStem) return false;
    return !(s === "lett" && stem.endsWith("e"));
  });
}

/** Zero-amount words, whole words, lower case. A number whose value is 0 counts too (isZeroNumberToken). */
export const SEARCH_ZERO_WORDS: ReadonlySet<string> = new Set(["null", "zero", "nil"]);

/** Reduced-amount words, whole words, lower case (Norwegian bokmål and nynorsk, English). */
export const SEARCH_REDUCED_AMOUNT_WORDS: ReadonlySet<string> = new Set([
  "lite", "litt", "lita", "liten", "lav", "lavt", "låg", "lågt", "redusert", "redusere", "mindre", "minst",
  "lett", "low", "lower", "less", "reduced", "light",
]);

/**
 * The words and numbers of `text`, lower case: a number keeps its decimals,
 * a «%» and the letters right after it («0,5kg», «0%», «0g»), so «0,5 kg» is
 * not read as a zero. Any other character separates («gluten-fri» → «gluten»,
 * «fri»; «doesn't» → «doesn», «t»).
 */
export function claimTokens(text: string): string[] {
  return String(text ?? "").normalize("NFC").toLowerCase()
    .match(/\p{N}+(?:[.,]\p{N}+)*%?\p{L}*|\p{L}+|%/gu) ?? [];
}

/** True for a number token whose value is 0, with or without a unit or «%»: «0», «0g», «0,0», «0%», «00». */
export function isZeroNumberToken(token: string): boolean {
  return /^0+(?:[.,]0+)*%?\p{L}*$/u.test(token);
}

/** True for a negation word or a word with a negation ending («glutenfri»). */
export function isNegationToken(token: string): boolean {
  if (SEARCH_NEGATION_WORDS.has(token)) return true;
  return SEARCH_NEGATION_SUFFIXES.some((s) => token.length > s.length && token.endsWith(s));
}

export type SearchClaimKind = "negation" | "exception" | "zero" | "reduced";

/** The first claim (negation, exception, zero or reduced amount) in `text` that no normalisation may touch, or null when there is none. */
export function searchClaimIn(text: string): { kind: SearchClaimKind; token: string } | null {
  const nfkc = String(text ?? "").normalize("NFKC");
  const short = SEARCH_SHORT_NEGATION.exec(nfkc);
  if (short) return { kind: "negation", token: short[0].trim() };
  const operator = SEARCH_OPERATOR_NEGATION.exec(nfkc);
  if (operator) return { kind: "negation", token: operator[0].trim() };
  // The words as written, and once more with the accents and other marks taken off, so a letter
  // that lower-cases to a letter plus a mark («İkke» → «i̇kke», review r7 N3) or an accented
  // «ikké» still reads as «ikke». Review N1 on lokal#1755: also the NFKC form (full-width
  // «ｕｔｅｎ», «ﬁ» ligatures) and the dotless «ı» read as «i» («ıkke»). Only ever more claims, never fewer.
  for (const t of claimTokenForms(text)) {
    if (isNegationToken(t)) return { kind: "negation", token: t };
    if (SEARCH_EXCEPTION_WORDS.has(t)) return { kind: "exception", token: t };
    if (SEARCH_ZERO_WORDS.has(t) || isZeroNumberToken(t)) return { kind: "zero", token: t };
    if (SEARCH_REDUCED_AMOUNT_WORDS.has(t) || isReducedAmountSuffixToken(t)) return { kind: "reduced", token: t };
  }
  return null;
}

/** `text` lower case without marks, with the dotless «ı» as «i». */
function foldedForClaims(text: string): string {
  return text.normalize("NFC").toLowerCase().normalize("NFD").replace(/\p{M}+/gu, "").replace(/ı/g, "i");
}

/**
 * The claim tokens of `text` in every form the guard reads: as written (NFC),
 * folded (no marks, «ı» → «i»), and the same two of the NFKC form.
 */
export function claimTokenForms(text: string): string[] {
  const raw = String(text ?? "");
  const nfkc = raw.normalize("NFKC");
  return [...claimTokens(raw), ...claimTokens(foldedForClaims(raw)), ...claimTokens(nfkc), ...claimTokens(foldedForClaims(nfkc))];
}

/**
 * True when `text` holds a negation, an exception word, a zero amount or a
 * reduced amount anywhere: the search must then read it exactly as main does.
 */
export function hasProtectedSearchClaim(text: string): boolean {
  return searchClaimIn(text) !== null;
}

/*
 * Whitelist (review r6 B1, PR lokal#1722/#1734). Reviews r4, r5 and r6 each
 * found a new sign that a word split drops, so an exclusion
 * operator vanished: «brød -gluten», «brød -"gluten"», «brød -´gluten´» (NFKC
 * makes «´» a space + U+0301), «brød!gluten», «brød <>gluten», «brød =/=gluten»,
 * «brød /gluten», an operator before a thin space … each offered «Brød med
 * gluten» where main offers nothing. A blacklist of operator forms does not
 * close that class, so the rule is turned round: the quantity extraction and
 * any later normalisation run only on a text that is, after trim(), in BOTH its NFC and
 * its NFKC form, made of nothing but
 * - cased letters (\p{Lu}, \p{Ll}, \p{Lt}) of the Latin script: «a–z», «æ ø å»,
 *   «é», «ü». Not modifier letters (\p{Lm}: «ʼ», «ˆ», «ʹ» look like an
 *   apostrophe, a caret or a prime) nor other letters (\p{Lo}: «ǃ», «ǀ» look
 *   like «!» and «|»; «ª», «º»), nor letters of another script (Cyrillic «а»
 *   looks like «a»). With NFC the Norwegian letters are single code points,
 *   so no combining mark (\p{M}) is allowed either;
 * - the ASCII digits 0–9 (no «½», «²», full-width «１»);
 * - the ASCII space U+0020 (no tab, NBSP, thin space, zero-width space …);
 * - «,» or «.» between two ASCII digits only: the decimal sign of a quantity
 *   («0,5 kg honning», «smør 0.5kg»).
 * Anything else — any punctuation, symbol, operator, quote, bracket, slash,
 * hyphen, apostrophe, other whitespace, zero-width or control character, a
 * letter of another script — and the search reads the text exactly as main
 * does. Deliberate choice: a hyphenated word («røkt-laks», «ø-merket») and an
 * apostrophe («butcher's») are NOT allowed, nor separators the quantity
 * grammar used to take («Honning, 1 kg», «1 kg - honning», «(500 g)»): those
 * get main's answer. The blacklist (searchClaimIn) stays as a second layer.
 * Linear: four alternatives of one character each, no quantifier.
 */
/** A character (or a «,»/«.» not between two ASCII digits) outside the whitelist. */
const OUTSIDE_PLAIN_SEARCH_TEXT =
  /[^\p{Script=Latin}0-9 .,]|[^\p{Lu}\p{Ll}\p{Lt}0-9 .,]|(?<![0-9])[.,]|[.,](?![0-9])/u;

/**
 * True when `text` (trimmed) holds only whitelisted characters in both its NFC
 * and its NFKC form (see above): only then may a search normalise it.
 */
export function isPlainSearchText(text: string): boolean {
  const t = String(text ?? "").trim();
  return !OUTSIDE_PLAIN_SEARCH_TEXT.test(t.normalize("NFC")) && !OUTSIDE_PLAIN_SEARCH_TEXT.test(t.normalize("NFKC"));
}
