/**
 * about-claim-recheck.ts — code checks on the claims the `about` spot-check
 * judge rejected (A2A dev-request
 * 2026-12-22-dental-stikkprove-dommer-falske-avslag, spec 1-2). PURE: no
 * network, no DB. Used by POST /admin/field-spot-check only, never by a
 * write path.
 *
 * Nine of nine dental `about` mismatches checked on 2026-12-22 were wrong or
 * partly wrong rejections: a synonym or an inflection ("Haukeland sykehus"
 * vs "Haukeland universitetssykehus"), "33 år" vs "over 30 år", or a claim
 * the stored text never makes. rereadUnsupportedClaims
 * (about-spot-check-judge.ts) reads each rejected claim once more; this
 * module decides what that second answer is allowed to change.
 *
 * The spot-check is a safety signal, so the model's word alone never clears
 * a claim. A claim is cleared only when
 *   - "quoted_on_page": the model quotes a page, the quote really is on a
 *     page, and ONE sentence of it carries the claim (every number and name,
 *     every protected or superlative word, nearly all other words); or
 *   - "not_in_stored_text": the model says the stored text does not make the
 *     claim AND the code finds no trace of it there.
 * Anything unclear keeps the claim, i.e. keeps the mismatch.
 *
 * Known limit: these are word checks. A quote with the same words about
 * somebody else ("Kontakt sykehuset for narkose" for a claimed "narkose") or
 * tied together differently ("to i Oslo og tre i Drammen" for "tre i Oslo")
 * passes unless the sentence names a partner/supplier. Telling those apart is
 * the model's job; both readings are told to. So a wrong claim gets through
 * here only when the second reading is wrong AND its real quote has the
 * claim's words.
 */

import { FIELD_SPOT_CHECK_STOPWORDS as STOPWORDS, foldLetters as fold } from "./field-spot-check-site-search";

export type ClaimClearedBecause = "quoted_on_page" | "not_in_stored_text";

/** What the second reading said about one claim. */
export interface ClaimRereadAnswer {
  inStoredText: boolean;
  supported: boolean;
  quote: string | null;
}

export interface ClearedClaim {
  claim: string;
  because: ClaimClearedBecause;
  /** quoted_on_page only: the verified quote and the index of its page. */
  quote: string | null;
  page: number | null;
}

// ── words and numbers ────────────────────────────────────────────────────────

const FOLDED_STOPWORDS = new Set([...STOPWORDS].map(fold));

const NUMBER_WORDS: Readonly<Record<string, number>> = {
  to: 2, tre: 3, fire: 4, fem: 5, seks: 6, sju: 7, syv: 7, atte: 8, ni: 9, ti: 10, elleve: 11, tolv: 12,
  tretten: 13, fjorten: 14, femten: 15, seksten: 16, sytten: 17, atten: 18, nitten: 19, tjue: 20,
  tretti: 30, tredve: 30, forti: 40, femti: 50, seksti: 60, sytti: 70, atti: 80, nitti: 90, hundre: 100,
};

interface Token {
  raw: string;
  word: string;
  number: number | null;
  start: number;
  end: number;
}

function tokenize(text: string): Token[] {
  return [...text.normalize("NFC").matchAll(/[\p{L}\p{N}]+/gu)].map((m) => {
    const word = fold(m[0]);
    const number = /^\d+$/.test(word)
      ? Number(word)
      : Object.prototype.hasOwnProperty.call(NUMBER_WORDS, word) ? NUMBER_WORDS[word]! : null;
    return { raw: m[0], word, number, start: m.index!, end: m.index! + m[0].length };
  });
}

const isCapitalized = (raw: string): boolean => /^\p{Lu}/u.test(raw);
const isYearUnit = (t: Token | undefined): boolean => !!t && /^(?:ar|ars|years?)$/.test(t.word);
const isYear = (t: Token): boolean => t.number !== null && t.number >= 1500 && t.number <= 2099;

/** Words that say something about the claim: 4+ letters, no function word. */
const isContentWord = (t: Token): boolean =>
  t.number === null && t.word.length >= 4 && !FOLDED_STOPWORDS.has(t.word);

const ENDING_RE =
  /^(?:|e|a|n|r|s|t|en|et|er|ar|es|te|de|ene|ane|ens|ets|ers|enes|ende|ing|inga|ingen|inger|ning|ninga|ningen|ninger|else|elsen|elser)$/;

/** Same word, other inflection ("trekking"/"trekke", "godkjent"/"godkjenning").
 *  A compound is another word: "tannlege" is not "tannlegevakt". */
function sameInflectedWord(a: string, b: string): boolean {
  if (a === b) return true;
  let p = 0;
  while (p < a.length && p < b.length && a[p] === b[p]) p++;
  // Endings can share letters with each other, so try shorter stems too.
  for (; p >= 4; p--) if (ENDING_RE.test(a.slice(p)) && ENDING_RE.test(b.slice(p))) return true;
  return false;
}

/** Everyday synonyms seen in the rejected claims (folded word starts).
 *  Titles and credentials do not belong here: they must match as written. */
const SYNONYM_STEMS: readonly (readonly string[])[] = [
  ["universitetssykehus", "universitetssjukehus", "sykehus", "sjukehus"],
  ["odontolog", "tannlegehogskol", "tannlegehoyskol", "tannlegehogskul"],
  ["fakultet", "universitet", "hogskol", "hoyskol", "tannlegehogskol", "tannlegehoyskol", "tannlegehogskul"],
  ["erfaring", "jobb", "arbeid", "praksis", "praktiser"],
  ["ansatt", "jobb", "arbeid", "tilknytt"],
  ["grunnla", "grunnlegg", "etabler", "stift", "startet", "starta"],
  ["utdann", "uteksaminer"],
  ["driv", "drev"],
];

function supportsWord(claimWord: string, pageWord: string): boolean {
  if (sameInflectedWord(claimWord, pageWord)) return true;
  // The page is more specific ("tannbleking" for a claimed "bleking"). Never
  // the other way: a page's "tannlege" does not support "spesialisttannlege".
  if (claimWord.length >= 6 && pageWord.length - claimWord.length >= 3 && pageWord.endsWith(claimWord)) return true;
  return SYNONYM_STEMS.some(
    (g) => g.some((s) => claimWord.startsWith(s)) && g.some((s) => pageWord.startsWith(s)),
  );
}

/** Folded words that may never be missing from the quote: credentials,
 *  protected terms, superlatives, prizes, "free". */
const MUST_MATCH_RE =
  /^(?:okologisk|debio|spesialist|spesialisert|autoris|sertifi|godkjen|akkrediter|gratis|enest|storst|eldst|forste?$|beste?$|ledende|prisvinn|prisbelon|vant$|vunne|gull|solv$)/;
const NEGATION_RE = /(?<![\p{L}\p{N}])(?:ikke|ikkje|aldri|ingen|inga|uten|utan|verken|hverken|not|never|without)(?![\p{L}\p{N}])/iu;
/** The sentence is about somebody the business works with, not the business. */
const THIRD_PARTY_RE = /samarbeidspartner|(?<!\p{L})partner|forhandler|leverandør|nabo(?:klinikk|gård|gard)|henvis(?:er|es|ning)?\s+(?:deg\s+|pasienter\s+)?til/iu;

/** Every folded word written in lowercase somewhere in `texts`. */
function lowercaseWords(texts: readonly string[]): Set<string> {
  const out = new Set<string>();
  for (const t of texts) for (const tok of tokenize(t)) if (!isCapitalized(tok.raw)) out.add(tok.word);
  return out;
}

function splitSentences(text: string): string[] {
  // Not after a short abbreviation ("Dr. Hansen", "f.eks. Invisalign").
  return text.split(/(?<=(?:\p{L}{4,}|\d|[)"»”])[.!?…])\s+(?=[\p{Lu}\d«"])/u).filter((s) => s.trim());
}

// ── is the claim in the stored text? ─────────────────────────────────────────

/** Ways to state a quantity without a number word. */
const VAGUE_QUANTITY_RE =
  /(?<!\p{L})(?:par|begge|duo|trio|dusin|dusinvis|én|éin|ett|eneste|single)(?!\p{L})|paret(?!\p{L})|døgn|tiår|århundre|generasjon/iu;

/**
 * Is there NO trace of `claim` in the stored text? True only when
 *   - the claim gives a number and the stored text gives no number or
 *     quantity it could be a rewording of ("tre tannleger" when no head
 *     count is stored at all; another count or year there = a possible
 *     misquote -> false), or
 *   - it gives no number, and not one of its content words (inflection,
 *     compound part, synonym) is in the stored text.
 * This is a veto, not a verdict: the model may shorten or reword the stored
 * text beyond recognition, so the caller also needs the second reading to
 * say the claim is not there.
 */
export function claimHasNoTraceInStoredText(claim: string, storedText: string): boolean {
  const c = tokenize(claim);
  const s = tokenize(storedText);
  const numbers = c.filter((t) => t.number !== null);
  if (numbers.some((n) => s.some((t) => t.number === n.number))) return false;
  if (numbers.length > 0) {
    if (VAGUE_QUANTITY_RE.test(storedText)) return false;
    // "siden 1995" and "30 års erfaring" can be rewordings of each other; a
    // head count cannot be one of a year or an age.
    const aboutTime = c.some((t) => isYear(t) || isYearUnit(t));
    const comparable = s.filter((t, i) => t.number !== null && (aboutTime || (!isYear(t) && !isYearUnit(s[i + 1]))));
    return comparable.length === 0;
  }
  const words = c.filter(isContentWord);
  if (words.length === 0) return false;
  return !words.some((w) =>
    s.some((t) => {
      if (supportsWord(w.word, t.word) || supportsWord(t.word, w.word)) return true;
      const [short, long] = w.word.length <= t.word.length ? [w.word, t.word] : [t.word, w.word];
      return short.length >= 4 && (long.includes(short) || long.startsWith(short.slice(0, 5)));
    }),
  );
}

// ── does the quote support the claim? ────────────────────────────────────────

/** Longest quote accepted: one or two sentences, not a whole page. */
const MAX_QUOTE_CHARS = 400;

const normalizeQuote = (text: string): string =>
  text
    .normalize("NFC")
    .toLowerCase()
    .replace(/[<>]/g, " ")
    .replace(/[‘’´`]/g, "'")
    .replace(/[“”«»„]/g, '"')
    .replace(/[‐‑‒–—−]/g, "-")
    .replace(/\s+/g, " ")
    .trim();

/** Index of the page that carries `quote` word for word (case, whitespace and
 *  quote/dash style ignored; whole words only), or null. */
export function findQuotePage(quote: string, pageTexts: readonly string[]): number | null {
  const q = normalizeQuote(quote);
  if (q.length < 3 || q.length > MAX_QUOTE_CHARS) return null;
  const isWordChar = (ch: string | undefined): boolean => !!ch && /[\p{L}\p{N}]/u.test(ch);
  for (let i = 0; i < pageTexts.length; i++) {
    const page = normalizeQuote(pageTexts[i]!);
    for (let at = page.indexOf(q); at !== -1; at = page.indexOf(q, at + 1)) {
      const cutsWord =
        (isWordChar(q[0]) && isWordChar(page[at - 1])) ||
        (isWordChar(q[q.length - 1]) && isWordChar(page[at + q.length]));
      if (!cutsWord) return i;
    }
  }
  return null;
}

/** Does one number of the claim stand in the sentence? Equal, or — for "over
 *  30 år" only — an age in the same decade ("33 år", not "45 år"). */
function numberSupported(claim: readonly Token[], at: number, sentence: readonly Token[]): boolean {
  const n = claim[at]!.number!;
  if (sentence.some((t) => t.number === n)) return true;
  const before = claim.slice(Math.max(0, at - 2), at).map((t) => t.word).join(" ");
  const atLeast = /(?:^| )(?:over|minst|mer enn|meir enn)$/.test(before);
  return (
    atLeast &&
    isYearUnit(claim[at + 1]) &&
    sentence.some((t, i) => t.number !== null && t.number > n && t.number < n + 10 && isYearUnit(sentence[i + 1]))
  );
}

/** Distinct people the pages name next to `noun` ("Tannlege Kari Berg",
 *  "Kari Berg, tannlege"), told apart by first name. An unusual layout gives
 *  a wrong count, which keeps the claim. */
function countNamedPeople(noun: string, pageTexts: readonly string[], lowercase: ReadonlySet<string>): number {
  const people = new Set<string>();
  for (const text of pageTexts) {
    const nfc = text.normalize("NFC");
    const toks = tokenize(nfc);
    const isName = (t: Token | undefined): boolean =>
      !!t && isCapitalized(t.raw) && t.word.length >= 2 && !lowercase.has(t.word) && !sameInflectedWord(noun, t.word);
    const adjacent = (a: Token, b: Token): boolean => /^[\s,:|–-]{1,4}$/.test(nfc.slice(a.end, b.start));
    toks.forEach((t, i) => {
      if (!sameInflectedWord(noun, t.word)) return;
      const next = toks[i + 1];
      if (isName(next) && adjacent(t, next!)) people.add(next!.word);
      let first = i;
      while (first > 0 && isName(toks[first - 1]) && adjacent(toks[first - 1]!, toks[first]!)) first--;
      if (i - first >= 2) people.add(toks[first]!.word);
    });
  }
  return people.size;
}

/** Does this one sentence, taken from a page, carry the whole claim? */
function sentenceSupportsClaim(
  claim: string,
  sentence: string,
  ctx: { storedNames: ReadonlySet<string>; lowercase: ReadonlySet<string>; pageTexts: readonly string[] },
): boolean {
  if (NEGATION_RE.test(claim) !== NEGATION_RE.test(sentence)) return false;
  if (THIRD_PARTY_RE.test(sentence) && !THIRD_PARTY_RE.test(claim)) return false;
  const c = tokenize(claim);
  const s = tokenize(sentence);

  const words = c.filter(isContentWord);
  for (let i = 0; i < c.length; i++) {
    if (c[i]!.number === null || numberSupported(c, i, s)) continue;
    // "fire tannleger" on a page that lists them by name without a total:
    // accepted only when the code counts exactly that many names.
    const n = c[i]!.number!;
    const noun = words.length === 1 && c[i + 1] === words[0] ? words[0]! : null;
    if (!noun || n < 2 || n > 12 || countNamedPeople(noun.word, ctx.pageTexts, ctx.lowercase) !== n) return false;
  }

  let missing = 0;
  let contentWords = 0;
  for (let i = 0; i < c.length; i++) {
    const t = c[i]!;
    if (t.number !== null) continue;
    const letterDigit = /\p{N}/u.test(t.raw);
    const acronym = (t.raw.match(/\p{Lu}/gu) ?? []).length >= 2;
    const name =
      letterDigit || acronym || ctx.storedNames.has(t.word) ||
      // A capital at the start of the claim counts too ("Hansen grunnla …"),
      // unless the word is an ordinary one.
      (isCapitalized(t.raw) && t.word.length >= 3 && !ctx.lowercase.has(t.word) && !(i === 0 && FOLDED_STOPWORDS.has(t.word)));
    if (name) {
      // A name matches only itself (or its genitive).
      if (!s.some((x) => x.word === t.word || x.word === `${t.word}s` || t.word === `${x.word}s`)) return false;
      contentWords++;
      continue;
    }
    if (!isContentWord(t) && !MUST_MATCH_RE.test(t.word)) continue;
    contentWords++;
    if (s.some((x) => supportsWord(t.word, x.word))) continue;
    if (MUST_MATCH_RE.test(t.word)) return false;
    missing++;
  }
  // A claim with nothing distinctive in it cannot be checked by its words.
  if (contentWords === 0) return false;
  return missing <= Math.floor(words.length / 4);
}

/**
 * Settle one rejected claim against the second reading's answer, or return
 * null to keep it. See the header for the two ways a claim is cleared.
 */
export function clearClaim(
  claim: string,
  answer: ClaimRereadAnswer,
  storedText: string,
  pageTexts: readonly string[],
): ClearedClaim | null {
  if (answer.supported && answer.quote) {
    const page = findQuotePage(answer.quote, pageTexts);
    if (page !== null) {
      const storedLowercase = lowercaseWords([storedText]);
      const storedNames = new Set(
        splitSentences(storedText)
          .flatMap((x) => tokenize(x).slice(1))
          .filter((t) => isCapitalized(t.raw) && t.word.length >= 3 && !storedLowercase.has(t.word))
          .map((t) => t.word),
      );
      const ctx = { storedNames, lowercase: lowercaseWords([storedText, ...pageTexts]), pageTexts };
      if (splitSentences(answer.quote).some((x) => sentenceSupportsClaim(claim, x, ctx))) {
        return { claim, because: "quoted_on_page", quote: answer.quote, page };
      }
    }
  }
  if (!answer.inStoredText && claimHasNoTraceInStoredText(claim, storedText)) {
    return { claim, because: "not_in_stored_text", quote: null, page: null };
  }
  return null;
}
