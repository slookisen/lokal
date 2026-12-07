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
 */

/** Stable reason code: the candidate is written in the first person. */
export const ABOUT_FIRST_PERSON = "about_first_person";

export type AboutTextVerdict = { ok: true } | { ok: false; reason: typeof ABOUT_FIRST_PERSON };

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

/** Pure write-control for an automatic about candidate. */
export function aboutTextGuard(text: string): AboutTextVerdict {
  if (hasFirstPersonPronoun(text)) return { ok: false, reason: ABOUT_FIRST_PERSON };
  return { ok: true };
}
