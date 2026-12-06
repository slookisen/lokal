/**
 * A2A dev-request 2026-11-06-rfb-sok-mengde-flerord-og-treffvisning, spec
 * addendum 2026-12-03 (choice A, Daniel live 2026-12-02): no normalisation of
 * a food search (quantity extraction, filler-word removal, the word path of
 * findOffers) may remove or change a negation, a zero amount or a reduced
 * amount. PR lokal#1433 was rejected three times because each normalisation
 * found a new way to flip such a claim: «brød uten gluten» offered «Brød med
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
 * «—», «‐», also before a quote, bracket or other sign the word path drops
 * («brød -"gluten"», «brød -(gluten)», «brød -«gluten»», «-.gluten»). The
 * findOffers word path splits on all of these, so without this the operator
 * vanished and «brød -gluten» offered «Brød med gluten» (review r4 B1, r5 B1,
 * PR lokal#1722). The operator must stand at the start or after a character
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

export type SearchClaimKind = "negation" | "zero" | "reduced";

/** The first claim in `text` that no normalisation may touch, or null when there is none. */
export function searchClaimIn(text: string): { kind: SearchClaimKind; token: string } | null {
  const nfkc = String(text ?? "").normalize("NFKC");
  const short = SEARCH_SHORT_NEGATION.exec(nfkc);
  if (short) return { kind: "negation", token: short[0].trim() };
  const operator = SEARCH_OPERATOR_NEGATION.exec(nfkc);
  if (operator) return { kind: "negation", token: operator[0].trim() };
  for (const t of claimTokens(text)) {
    if (isNegationToken(t)) return { kind: "negation", token: t };
    if (SEARCH_ZERO_WORDS.has(t) || isZeroNumberToken(t)) return { kind: "zero", token: t };
    if (SEARCH_REDUCED_AMOUNT_WORDS.has(t)) return { kind: "reduced", token: t };
  }
  return null;
}

/**
 * True when `text` holds a negation, a zero amount or a reduced amount
 * anywhere: the search must then read it exactly as main does.
 */
export function hasProtectedSearchClaim(text: string): boolean {
  return searchClaimIn(text) !== null;
}
