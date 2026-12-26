/**
 * Deterministic write-control for automatically written RFB `about` text
 * (dev-request 2026-11-30-rfb-om-oss-tekst-jeg-form-avgjorelse, skive 1; board
 * decision V30): text the platform writes about a producer is third person
 * ("Gården leverer …"), never "vi", "jeg", "oss", "vår" … The check is a pure
 * function so a second rule (private persons' names, dev-request
 * 2026-12-04-rfb-om-oss-tekst-uten-privatpersoners-navn, point 1) can be added
 * as a further reason in the same verdict union.
 *
 * In doubt the text is not written ("i vår" meaning the season is also
 * stopped; fewer texts is safe). Nynorsk `eg` / `me` are deliberately NOT in
 * the list (too many false hits); the dev-request names exactly these ten.
 *
 * Second rule (dev-request 2026-12-04-rfb-om-oss-tekst-uten-privatpersoners-navn,
 * skive 1; slice 2 of the V30 dev-request): a candidate that names a private
 * person is not written either (reason `about_names_person`). Deterministic, no
 * LLM: a whole word with an initial capital (Title case: "Kari", not "kari" or
 * "KARI") that is on the static list of common Norwegian given names
 * (norwegian-given-names.ts) counts as a person's name, except
 *   - a word of the producer's own name (compared word by word, case-insensitively:
 *     profile "Ola Nordmann Gård" may say "Ola Nordmann Gård leverer …");
 *   - part of a compound ("Olavsgården", "Kristiansand" — whole words only);
 *   - a name that is also an ordinary word ("Per kilo", "Hans gård", "Dag",
 *     "Stein", "Mai", "August" …) when it is the first word of a sentence (start
 *     of text, or after `.` `!` `?` `:` or a newline, skipping whitespace,
 *     quotes and an opening parenthesis).
 * A Title-case word right after "familie(n)" / "familiene" / "familia" is a
 * surname and counts as a person's name too, on the list or not ("familien
 * Rettedal", "barnefamilien Berg", every name in "familiene Berg og Dahl"; S4),
 * except a word of the producer's own name, also in the genitive ("familien
 * Skårens gård" for the profile "Skåren Gård").
 * First person is checked first and wins when both apply.
 *
 * Known limitations (in doubt the text is stopped; fewer texts is safe):
 *   - persons in a farm's older history ("Gården ble ryddet av Ola Haugen i
 *     1820") are NOT told apart from today's owners; they are stopped too;
 *   - given names that are also product/variety names (apple "Ingrid Marie",
 *     "Torstein"; potato "Saga") stop the text mid-sentence;
 *   - names not on the list, surnames without "familien" in front of them
 *     ("ekteparet Berg", "Berg-familien") and all-caps names pass.
 */

import { AMBIGUOUS_GIVEN_NAMES, NORWEGIAN_GIVEN_NAMES } from "./norwegian-given-names";

/** Stable reason code: the candidate is written in the first person. */
export const ABOUT_FIRST_PERSON = "about_first_person";

/** Stable reason code: the candidate names a private person (a common given name). */
export const ABOUT_NAMES_PERSON = "about_names_person";

export type AboutTextVerdict =
  | { ok: true }
  | { ok: false; reason: typeof ABOUT_FIRST_PERSON | typeof ABOUT_NAMES_PERSON };

const FIRST_PERSON_WORDS = ["vi", "jeg", "oss", "vår", "vårt", "våre", "meg", "min", "mitt", "mine"];

// JS `\b` does not treat æøå as word characters, so whole-word matching uses
// Unicode letter/digit lookarounds instead. Compounds (Vårstølen) and names
// (Vigdis, Minnesund) therefore never match.
const FIRST_PERSON_RE = new RegExp(
  `(?<![\\p{L}\\p{N}])(?:${FIRST_PERSON_WORDS.join("|")})(?![\\p{L}\\p{N}])`,
  "iu",
);

/** Pure: does the text contain a first-person pronoun as a whole word? */
export function hasFirstPersonPronoun(text: string): boolean {
  return FIRST_PERSON_RE.test(text);
}

// A Title-case whole word (æøå aware): initial capital, the rest lowercase.
const TITLE_WORD_RE = /(?<![\p{L}\p{N}])\p{Lu}\p{Ll}+(?![\p{L}\p{N}])/gu;
const WORD_RE = /[\p{L}\p{N}]+/gu;
// Skipped when looking back for the start of a sentence.
const SENTENCE_GAP_RE = /[\s"'«»“”„‘’(\[–—-]/u;

// The text right before a family's surname: "familien ", "familien van ", or, in
// the plural only, "familiene Berg, Dahl og ". Never across a line break, and not
// after the genitive "familiens" ("familiens Angus-kyr").
const FAMILY_GAP = "[^\\S\\r\\n]+";
const FAMILY_PARTICLE = `(?:(?:van|von|de|der|den|af|av)${FAMILY_GAP})*`;
const FAMILY_BEFORE_RE = new RegExp(
  `[Ff]amili(?:e|en|a|ene)${FAMILY_GAP}${FAMILY_PARTICLE}$` +
    `|[Ff]amiliene${FAMILY_GAP}(?:\\p{Lu}[\\p{L}-]+(?:,${FAMILY_GAP}|${FAMILY_GAP}(?:og|&)${FAMILY_GAP}))+$`,
  "u",
);
// Bounded look-back, so a long text costs a constant amount per word.
const FAMILY_LOOKBACK_CHARS = 120;

/** Is the word at `index` the surname in "familien <surname>"? */
function isFamilySurname(text: string, index: number): boolean {
  return FAMILY_BEFORE_RE.test(text.slice(Math.max(0, index - FAMILY_LOOKBACK_CHARS), index));
}

/** Is the word at `index` the first word of a sentence? */
function isSentenceStart(text: string, index: number): boolean {
  let i = index - 1;
  while (i >= 0) {
    const ch = text[i];
    if (ch === "\n" || ch === "\r") return true;
    if (!SENTENCE_GAP_RE.test(ch)) break;
    i--;
  }
  return i < 0 || ".!?:".includes(text[i]);
}

/**
 * Pure: the first person's name in the text (a common Norwegian given name, or
 * the surname in "familien <surname>") that is not part of the producer's own
 * name (and not an ambiguous word at a sentence start), or null.
 */
export function findPersonName(text: string, producerName?: string | null): string | null {
  return findPersonNames(text, producerName, 1)[0] ?? null;
}

/**
 * Pure: every distinct person's name in the text, by the same
 * rule as findPersonName (whose answer is the first of these), in order of
 * appearance. `max` stops early.
 */
export function findPersonNames(text: string, producerName?: string | null, max = Infinity): string[] {
  const own = new Set((producerName ?? "").toLowerCase().match(WORD_RE) ?? []);
  const found: string[] = [];
  for (const m of text.matchAll(TITLE_WORD_RE)) {
    if (found.length >= max) break;
    const word = m[0];
    const lower = word.toLowerCase();
    if (own.has(lower)) continue;
    if (isFamilySurname(text, m.index ?? 0)) {
      if (lower.endsWith("s") && own.has(lower.slice(0, -1))) continue;
      if (!found.includes(word)) found.push(word);
      continue;
    }
    if (!NORWEGIAN_GIVEN_NAMES.has(word)) continue;
    if (AMBIGUOUS_GIVEN_NAMES.has(word) && isSentenceStart(text, m.index ?? 0)) continue;
    if (!found.includes(word)) found.push(word);
  }
  return found;
}

/** Pure write-control for an automatic about candidate. */
export function aboutTextGuard(text: string, opts: { producerName?: string | null } = {}): AboutTextVerdict {
  if (hasFirstPersonPronoun(text)) return { ok: false, reason: ABOUT_FIRST_PERSON };
  if (findPersonName(text, opts.producerName) !== null) return { ok: false, reason: ABOUT_NAMES_PERSON };
  return { ok: true };
}
