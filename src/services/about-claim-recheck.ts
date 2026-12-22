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
 *     page, and ONE sentence of it carries every number, name and other word
 *     of the claim except function words; or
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

import { foldLetters as fold } from "./field-spot-check-site-search";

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

/** The only words of a claim that may be missing from the quote (folded).
 *  Everything else counts, however short: "egg", "øl", "lån". Words that
 *  change a claim ("før", "eneste", "gratis", "egen", "alle") are not here. */
const FUNCTION_WORDS = new Set(
  (
    "i pa av til for fra med ved hos om og eller samt bade som at saa sa der her en ei et ein eit den det de dei " +
    "denne dette disse er var vaere vere vaert vore blir ble blitt vart vert bli har hadde ha kan man vi me oss var vart vare " +
    "seg sin sitt sine hun han ho hennar hennes hans dere deres deira du deg din ditt dine ogsa ogso siden sidan " +
    "ar ars year years over minst mer meir enn tilbyr tilby the of and in is a an our we"
  ).split(" "),
);

const NUMBER_WORDS: Readonly<Record<string, number>> = {
  "én": 1, "éin": 1, to: 2, tre: 3, fire: 4, fem: 5, seks: 6, sju: 7, syv: 7, atte: 8, ni: 9, ti: 10, elleve: 11, tolv: 12,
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

/** Every word that is neither a number nor a function word. */
const isContentWord = (t: Token): boolean => t.number === null && !FUNCTION_WORDS.has(t.word);

const ENDING_RE =
  /^(?:|e|a|n|r|s|t|en|et|er|ar|es|te|de|ene|ane|ens|ets|ers|enes|ende|ing|inga|ingen|inger|ning|ninga|ningen|ninger|else|elsen|elser)$/;

/** Same word, other inflection ("trekking"/"trekke", "godkjent"/"godkjenning").
 *  A compound is another word: "tannlege" is not "tannlegevakt". */
function sameInflectedWord(a: string, b: string): boolean {
  if (a === b) return true;
  let p = 0;
  while (p < a.length && p < b.length && a[p] === b[p]) p++;
  // A three-letter word only as a whole stem ("egg"/"egget", "lån"/"låner").
  if (p === 3 && Math.min(a.length, b.length) === 3) return /^(?:e|a|en|et|er|ene)$/.test(a.slice(3) + b.slice(3));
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

const NEGATION_RE = /(?<![\p{L}\p{N}])(?:ikke|ikkje|aldri|ingen|inga|uten|utan|verken|hverken|not|never|without)(?![\p{L}\p{N}])/iu;
/** The sentence is about somebody the business works with, not the business. */
const THIRD_PARTY_RE = /samarbeid|(?<!\p{L})partner|forhandler|leverandør|nabo(?:klinikk|gård|gard)|henvis(?:er|es|ning)?\s+(?:deg\s+|pasienter\s+)?til/iu;

/** Words that turn a sentence into "no longer" or "not quite". */
const STATUS_WORDS = ["slutta", "sluttet", "tidligere", "tidlegare", "forhenværende", "nedlagt", "nesten"].map(fold);

/** Does the page's sentence say something that undoes the claim? Negation, a
 *  third party or a status word, unless the claim says it too. */
function sentenceUndoesClaim(claim: string, sentence: string): boolean {
  if (NEGATION_RE.test(claim) !== NEGATION_RE.test(sentence)) return true;
  if (THIRD_PARTY_RE.test(sentence) && !THIRD_PARTY_RE.test(claim)) return true;
  const said = new Set(tokenize(claim).map((t) => t.word));
  return tokenize(sentence).some((t) => STATUS_WORDS.includes(t.word) && !said.has(t.word));
}

/** Every folded word written in lowercase somewhere in `tokens`. */
function lowercaseWords(tokens: readonly Token[]): Set<string> {
  return new Set(tokens.filter((t) => !isCapitalized(t.raw)).map((t) => t.word));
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
      return (
        (short.length >= 2 && long.startsWith(short)) ||
        (short.length >= 3 && long.includes(short)) ||
        (short.length >= 5 && long.startsWith(short.slice(0, 5)))
      );
    }),
  );
}

// ── does the quote support the claim? ────────────────────────────────────────

/** Put between a page's block elements by judgePageTextFromHtml(html, mark):
 *  a heading and the paragraph under it are not one sentence. A private-use
 *  character; an icon font's own use of it only adds a boundary. */
export const PAGE_BLOCK_MARK = "\uE000";

/** Longest quote accepted: one or two sentences, not a whole page. */
const MAX_QUOTE_CHARS = 400;

/** One spelling for whitespace, quote marks and dashes; case kept. */
const normalizeText = (text: string): string =>
  text
    .normalize("NFC")
    .replace(/İ/g, "I") // the one letter whose lowercase is longer
    .replace(/[<>]/g, " ")
    .replace(/[‘’´`]/g, "'")
    .replace(/[“”«»„]/g, '"')
    .replace(/[‐‑‒–—−]/g, "-")
    .replace(/\s+/g, " ")
    .trim();

/** The page as the model reads it (no block marks), and where its sentences
 *  start. A sentence never runs across a block boundary. */
interface PreparedPage {
  text: string;
  lower: string;
  sentences: { start: number; text: string }[];
  tokens: Token[];
}

function preparePage(marked: string): PreparedPage {
  const blocks = marked.split(PAGE_BLOCK_MARK).map(normalizeText).filter(Boolean);
  const sentences: PreparedPage["sentences"] = [];
  let at = 0;
  for (const block of blocks) {
    let from = 0;
    for (const s of splitSentences(block)) {
      from = block.indexOf(s, from);
      sentences.push({ start: at + from, text: s });
      from += s.length;
    }
    at += block.length + 1;
  }
  const text = blocks.join(" ");
  return { text, lower: text.toLowerCase(), sentences, tokens: tokenize(text) };
}

/** A sentence the quote touches: the part inside the quote, and all of it. */
interface QuotedSentence {
  quoted: string;
  whole: string;
}

/** Find `quote` word for word (case, whitespace and quote/dash style ignored;
 *  whole words only) and return the page's own sentences there, or null. */
function locateQuote(quote: string, pages: readonly PreparedPage[]): { page: number; sentences: QuotedSentence[] } | null {
  const q = normalizeText(quote).toLowerCase();
  if (q.length < 3 || q.length > MAX_QUOTE_CHARS) return null;
  const isWordChar = (ch: string | undefined): boolean => !!ch && /[\p{L}\p{N}]/u.test(ch);
  for (let i = 0; i < pages.length; i++) {
    const { text, lower, sentences } = pages[i]!;
    for (let at = lower.indexOf(q); at !== -1; at = lower.indexOf(q, at + 1)) {
      const end = at + q.length;
      const cutsWord =
        (isWordChar(q[0]) && isWordChar(lower[at - 1])) || (isWordChar(q[q.length - 1]) && isWordChar(lower[end]));
      if (cutsWord) continue;
      const touched = sentences.filter((s) => s.start < end && s.start + s.text.length > at);
      return {
        page: i,
        sentences: touched.map((s) => ({
          quoted: text.slice(Math.max(at, s.start), Math.min(end, s.start + s.text.length)),
          whole: s.text,
        })),
      };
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

/**
 * How many people do the pages name next to `noun` ("Tannlege Kari Berg",
 * "Kari Berg, tannlege"), told apart by first name? null when a page also
 * states a total before the noun ("fem tannleger", "fem erfarne tannleger")
 * that is not that count: the list is then not the whole staff. An unusual
 * layout gives a wrong count, which keeps the claim.
 */
function countNamedPeople(noun: string, pages: readonly PreparedPage[], lowercase: ReadonlySet<string>): number | null {
  const people = new Set<string>();
  const totals = new Set<number>();
  for (const { text, tokens: toks } of pages) {
    const isName = (t: Token | undefined): boolean =>
      !!t && isCapitalized(t.raw) && t.word.length >= 2 && !lowercase.has(t.word) && !sameInflectedWord(noun, t.word);
    const adjacent = (a: Token, b: Token): boolean => /^[\s,:|-]{1,4}$/.test(text.slice(a.end, b.start));
    toks.forEach((t, i) => {
      if (!sameInflectedWord(noun, t.word)) return;
      for (let k = i - 1; k >= 0 && k >= i - 3; k--) {
        // Within one phrase; two digits at most (not a year or postal code).
        if (!/^[ -]+$/.test(text.slice(toks[k]!.end, toks[k + 1]!.start))) break;
        if (toks[k]!.number !== null && toks[k]!.number! < 100) {
          totals.add(toks[k]!.number!);
          break;
        }
      }
      const next = toks[i + 1];
      if (isName(next) && adjacent(t, next!)) people.add(next!.word);
      let first = i;
      while (first > 0 && isName(toks[first - 1]) && adjacent(toks[first - 1]!, toks[first]!)) first--;
      if (i - first >= 2) people.add(toks[first]!.word);
    });
  }
  return [...totals].every((n) => n === people.size) ? people.size : null;
}

/** Settles one rejected claim against the second reading's answer: how it was
 *  cleared, or null to keep it. */
export type ClaimChecker = (claim: string, answer: ClaimRereadAnswer) => ClearedClaim | null;

/**
 * Checker for the rejected claims of one stored text. `markedPageTexts`: the
 * pages from judgePageTextFromHtml(html, PAGE_BLOCK_MARK). See the header for
 * the two ways a claim is cleared. The pages are prepared once, on first use.
 */
export function makeClaimChecker(storedText: string, markedPageTexts: readonly string[]): ClaimChecker {
  let prepared: { pages: PreparedPage[]; lowercase: Set<string>; storedNames: Set<string> } | null = null;
  const prepare = (): NonNullable<typeof prepared> => {
    if (prepared) return prepared;
    const pages = markedPageTexts.map(preparePage);
    const storedLowercase = lowercaseWords(tokenize(storedText));
    const lowercase = new Set(storedLowercase);
    for (const p of pages) for (const w of lowercaseWords(p.tokens)) lowercase.add(w);
    const storedNames = new Set(
      splitSentences(storedText)
        .flatMap((x) => tokenize(x).slice(1))
        .filter((t) => isCapitalized(t.raw) && t.word.length >= 3 && !storedLowercase.has(t.word))
        .map((t) => t.word),
    );
    return (prepared = { pages, lowercase, storedNames });
  };
  const headCounts = new Map<string, number | null>();
  const headCount = (noun: string): number | null => {
    if (!headCounts.has(noun)) headCounts.set(noun, countNamedPeople(noun, prepare().pages, prepare().lowercase));
    return headCounts.get(noun)!;
  };

  /** Does this one sentence, taken from a page, carry the whole claim? */
  const sentenceSupportsClaim = (claim: string, sentence: string): boolean => {
    const { lowercase, storedNames } = prepare();
    const c = tokenize(claim);
    const s = tokenize(sentence);
    const words = c.filter(isContentWord);
    // A claim of function words only cannot be checked by its words.
    if (words.length === 0) return false;
    const wordsSupported = words.every((t) => {
      const name =
        /\p{N}/u.test(t.raw) || (t.raw.match(/\p{Lu}/gu) ?? []).length >= 2 || storedNames.has(t.word) ||
        // A capital at the start of the claim counts too ("Hansen grunnla …").
        (isCapitalized(t.raw) && t.word.length >= 3 && !lowercase.has(t.word));
      // A name matches only itself (or its genitive).
      return name
        ? s.some((x) => x.word === t.word || x.word === `${t.word}s` || t.word === `${x.word}s`)
        : s.some((x) => supportsWord(t.word, x.word));
    });
    if (!wordsSupported) return false;
    return c.every((t, i) => {
      if (t.number === null || numberSupported(c, i, s)) return true;
      // "fire tannleger" on a page that lists them by name without a total:
      // accepted only when the code counts exactly that many names.
      const isHeadCount = words.length === 1 && c[i + 1] === words[0] && t.number >= 2 && t.number <= 12;
      return isHeadCount && headCount(words[0]!.word) === t.number;
    });
  };

  return (claim, answer) => {
    if (answer.supported && answer.quote) {
      const found = locateQuote(answer.quote, prepare().pages);
      // The quoted part must carry the claim; what undoes it may stand in the
      // part of the sentence the quote left out.
      if (found?.sentences.some((x) => !sentenceUndoesClaim(claim, x.whole) && sentenceSupportsClaim(claim, x.quoted))) {
        return { claim, because: "quoted_on_page", quote: answer.quote, page: found.page };
      }
    }
    if (!answer.inStoredText && claimHasNoTraceInStoredText(claim, storedText)) {
      return { claim, because: "not_in_stored_text", quote: null, page: null };
    }
    return null;
  };
}
