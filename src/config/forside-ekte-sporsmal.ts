// «Et ekte spørsmål» on the front page of Rett fra Bonden: the questions that
// may be shown. A2A dev-request 2026-12-15-produsentloftet-p2-forsidene-ryddes.
//
// Daniel decided on 2026-12-18 (approval list, post 20, alternative a; A2A
// daniel-responses/2026-12-18-live-produsentloftet-godkjenningslista-godkjent-
// som-anbefalt.md) that the part shows only real questions from a list that
// has been read through in advance. Before that the part picked the newest
// question with an accepted shape on its own, and a shape cannot tell what a
// question means («svin på Lena»).
//
// How it works:
//
//   - A question from the log is shown only when it is on this list, letter
//     for letter (case, a question mark at the end and runs of spaces aside:
//     reviewedQuestionKey). The list does not make questions: an entry is
//     shown only while someone has really asked it and it is among the newest
//     conversations.
//   - The checks that were there before still run on top (no personal data,
//     an accepted shape, an automatic answer with something in it), so an
//     entry that does not pass them is never shown. produsentloftet-p2.test.ts
//     fails on such an entry.
//   - An empty list hides the part. There is no fallback to an automatic
//     choice, with or without an error.
//
// How the list is filled: an entry is added in a pull request that shows the
// new questions word for word, and the one who merges it has read them. A
// question belongs here when it is plain goods, a place or both, written as
// a search, and says nothing about a person or a named producer.
//
// The first list (2026-12-21): seven questions Daniel read word for word that
// day and said yes to (A2A daniel-responses/2026-12-21-live-produsentloftet-
// forste-liste-ekte-sporsmal-ja-ga-videre.md; what was read and why, in A2A
// marketing-drafts/2026-12-21-produsentloftet-forste-liste-ekte-sporsmal.md).
// They come from the open conversation pages on rettfrabonden.com. Six of
// them are the words of the front page's own category buttons, so most of
// the time the part shows a click on one of those; «Fenalår» was typed by a
// visitor. «frukt», «bær», «fisk» and «meieri» pass the checks too and were
// left out: the answer the search gave them that day read badly.
//
// produsentloftet-p2.test.ts (p20-14b) names the questions on the list, so a
// new entry is written twice, here and there, in the pull request that shows
// it.

import { isTestmiljo } from "../testmiljo/guard";

export interface ReviewedFrontPageQuestion {
  /** The question as it may stand on the front page. */
  question: string;
  /** The day it was read through (ISO). */
  reviewed: string;
}

export const REVIEWED_FRONT_PAGE_QUESTIONS: readonly ReviewedFrontPageQuestion[] = [
  { question: "honning", reviewed: "2026-12-21" },
  { question: "brød", reviewed: "2026-12-21" },
  { question: "kjøtt", reviewed: "2026-12-21" },
  { question: "egg", reviewed: "2026-12-21" },
  { question: "grønnsaker", reviewed: "2026-12-21" },
  { question: "urter", reviewed: "2026-12-21" },
  { question: "Fenalår", reviewed: "2026-12-21" },
];

/**
 * The question of the one conversation the local test environment is seeded
 * with (scripts/testmiljo/seed.ts). It is on the list in the test environment
 * only (isTestmiljo() is false in production whatever the environment says),
 * so part 2 can be looked at there before anyone has asked one of the real
 * list's questions.
 */
export const TESTMILJO_FRONT_PAGE_QUESTION = "poteter i nærheten av Gjøvik";

/** A question as the list compares it: NFC, lower case, single spaces, no question mark at the end. */
export function reviewedQuestionKey(question: string): string {
  return String(question ?? "").normalize("NFC").replace(/\s+/g, " ").trim().toLowerCase().replace(/ ?\?$/, "").trim();
}

let listForTesting: readonly ReviewedFrontPageQuestion[] | null = null;

/** Tests only: the list the front page reads instead of REVIEWED_FRONT_PAGE_QUESTIONS (null puts the real one back). */
export function __setReviewedFrontPageQuestionsForTesting(list: readonly ReviewedFrontPageQuestion[] | null): void {
  listForTesting = list;
}

/** The keys of the list the front page reads. `list` is a parameter so a test can give its own. */
export function reviewedQuestionKeys(list?: readonly ReviewedFrontPageQuestion[], env: NodeJS.ProcessEnv = process.env): Set<string> {
  const keys = new Set<string>();
  for (const entry of list ?? listForTesting ?? REVIEWED_FRONT_PAGE_QUESTIONS) {
    const key = reviewedQuestionKey(entry?.question);
    if (key) keys.add(key);
  }
  // Only for the list that ships, never for one a caller or a test hands in.
  if (!list && !listForTesting && isTestmiljo(env)) keys.add(reviewedQuestionKey(TESTMILJO_FRONT_PAGE_QUESTION));
  return keys;
}
