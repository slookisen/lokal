/**
 * about-spot-check-pages.ts — what page text the `about` field spot-check
 * hands its LLM judge, and which of the judge's rejected claims count.
 * PURE: no network, no database.
 *
 * A2A dev-request 2026-12-26-dental-stikkprove-dommer-del-2, part 1.
 * Measured in prod 2026-12-26: 8 of 9 dental clinics were a false `mismatch`
 * in the weekly spot-check, partly because
 *   - the judge gets 24 000 characters for all pages together, and with 13
 *     pages most of each page's share was the menu every page repeats;
 *   - what stands further down a page than its share was never read;
 *   - facts that stand only in an image's alt text were never read;
 *   - the judge rejected a claim the stored text does not make.
 *
 * Used ONLY by the read-only spot-check (src/routes/admin-field-spot-check.ts,
 * which the RFB stock count shares). The write gate in admin-knowledge.ts
 * keeps judgePageTextFromHtml and the judge's own cut, unchanged.
 *
 * Nothing here decides that a claim IS supported. The code picks text; the
 * judge reads it, under the same rules as before. The one thing decided here
 * is that a claim with no word and no number in common with the stored text is
 * not a finding about that text (claimIsInText).
 */

import {
  ABOUT_JUDGE_TOTAL_PAGE_CHARS,
  allotPageBudgets,
  judgePageTextFromHtml,
  type AboutJudgePage,
} from "./about-spot-check-judge";
import { claimTokens } from "./field-spot-check-site-search";

// ── page text ───────────────────────────────────────────────────────────────

const ALT_MAX_CHARS = 300;
const ALT_ATTR_RE = /\salt\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/i;

/** Replace each <img> with its alt text, marked "[bilde: …]", where it stands.
 *  Runs before script, style, noscript and comments are removed, so an image
 *  inside one of them goes with it. Linear: once a tag's quotes do not close, later tags end at
 *  the first ">". */
function inlineImageAlts(html: string): string {
  const imgRe = /<img/gi;
  let out = "";
  let from = 0;
  let quotesClose = true;
  for (;;) {
    imgRe.lastIndex = from;
    const at = imgRe.exec(html)?.index ?? -1;
    if (at === -1) break;
    let end = -1;
    if (quotesClose) {
      let quote = "";
      for (let i = at + 4; i < html.length; i++) {
        const c = html[i]!;
        if (quote) {
          if (c === quote) quote = "";
        } else if (c === '"' || c === "'") quote = c;
        else if (c === ">") {
          end = i;
          break;
        }
      }
      if (end === -1) quotesClose = false;
    }
    if (end === -1) end = html.indexOf(">", at);
    if (end === -1) break;
    out += html.slice(from, at);
    if (/[\s/]/.test(html[at + 4]!)) {
      const m = ALT_ATTR_RE.exec(html.slice(at, end));
      const alt = (m?.[1] ?? m?.[2] ?? m?.[3] ?? "").replace(/[<>[\]]/g, " ").replace(/\s+/g, " ").trim().slice(0, ALT_MAX_CHARS);
      out += /[\p{L}\p{N}]/u.test(alt) ? ` [bilde: ${alt}] ` : " ";
    } else out += html.slice(at, end + 1); // <imgfoo>: not an image
    from = end + 1;
  }
  return out + html.slice(from);
}

const LINE_MARK = "\u0001";
const BLOCK_TAG_RE =
  /<(?=\/?(?:p|div|li|ul|ol|h[1-6]|section|article|header|footer|nav|main|aside|table|tr|td|th|dl|dt|dd|br|hr|figure|figcaption|form|blockquote|address|button|option)\b)/gi;

/** The page's text as judgePageTextFromHtml gives it, with image alt texts,
 *  split at block-level tags. The same alt text again on the page is left out.
 *  Exported for tests. */
export function spotCheckPageLines(html: string): string[] {
  const marked = inlineImageAlts((html || "").split(LINE_MARK).join(" ")).replace(BLOCK_TAG_RE, `${LINE_MARK}<`);
  const seen = new Set<string>();
  return judgePageTextFromHtml(marked)
    .replace(/\[bilde: [^\]]*\]/g, (m) => (seen.has(m) ? " " : (seen.add(m), m)))
    .split(LINE_MARK)
    .map((l) => l.replace(/\s+/g, " ").trim())
    .filter(Boolean);
}

/** One page's full text for the spot-check. */
export function spotCheckPageText(html: string): string {
  return spotCheckPageLines(html).join(" ");
}

// ── text that several pages share ───────────────────────────────────────────

/** This many lines in a row, identical on another page, are shared text. A
 *  single line is not: a name repeated on two pages must stay next to what
 *  each page says about that person. */
const SHARED_RUN_LINES = 4;
/** … or one identical line this long (a menu without block tags). */
const SHARED_LONG_LINE_CHARS = 120;
const SHARED_CUT = "[…]";
const SHARED_HEAD = "[Tekst som står likt på flere av sidene, for eksempel meny og bunntekst:] ";

/** Take text that stands on more than one page out of the pages and return it
 *  once, in `shared`. Where a run is taken out, "[…]" and the run's last line
 *  stay, so what follows keeps its heading and never reads on from the text
 *  before the run. Exported for tests. */
export function splitSharedText(pages: readonly string[][]): { shared: string; pages: string[] } {
  const keys = pages.map((lines) => lines.map((l) => l.toLowerCase()));
  const unitsAt = (p: number, i: number): Array<[string, number]> => {
    const k = keys[p]!;
    const out: Array<[string, number]> = [];
    if (i + SHARED_RUN_LINES <= k.length) out.push([k.slice(i, i + SHARED_RUN_LINES).join("\n"), SHARED_RUN_LINES]);
    if (k[i]!.length >= SHARED_LONG_LINE_CHARS) out.push([k[i]!, 1]);
    return out;
  };
  const firstPage = new Map<string, number>();
  const onSeveral = new Set<string>();
  keys.forEach((k, p) => {
    for (let i = 0; i < k.length; i++) {
      for (const [unit] of unitsAt(p, i)) {
        const first = firstPage.get(unit);
        if (first === undefined) firstPage.set(unit, p);
        else if (first !== p) onSeveral.add(unit);
      }
    }
  });

  const sent = new Set<string>();
  const sharedLines: string[] = [];
  const rest = pages.map((lines, p) => {
    const cut = new Array<boolean>(lines.length).fill(false);
    const fresh = new Array<boolean>(lines.length).fill(false);
    for (let i = 0; i < lines.length; i++) {
      for (const [unit, n] of unitsAt(p, i)) {
        if (!onSeveral.has(unit)) continue;
        const isNew = !sent.has(unit);
        sent.add(unit);
        for (let j = i; j < i + n; j++) {
          cut[j] = true;
          if (isNew) fresh[j] = true;
        }
      }
    }
    const out: string[] = [];
    for (let i = 0; i < lines.length; i++) {
      if (fresh[i]) {
        if (i > 0 && !fresh[i - 1] && sharedLines.length > 0) sharedLines.push(SHARED_CUT);
        sharedLines.push(lines[i]!);
      }
      if (!cut[i]) out.push(lines[i]!);
      else if (!cut[i + 1]) {
        out.push(SHARED_CUT);
        if (i + 1 < lines.length && lines[i]!.length < SHARED_LONG_LINE_CHARS) out.push(lines[i]!);
      }
    }
    return out.join(" ");
  });
  return { shared: sharedLines.join(" "), pages: rest };
}

// ── the judge's first look ──────────────────────────────────────────────────

/** The shared text gets at least this much of the first look's characters
 *  (when it is that long): it stands nowhere else in what the judge reads. */
const SHARED_MIN_CHARS = 6_000;

/** The text the first look read, and what it did not read. */
export interface SpotCheckJudgeText {
  /** One entry per page, in the caller's order; the shared text, when there is
   *  any, is one more entry last (best_page beyond the caller's pages = none
   *  of them). Together at most ABOUT_JUDGE_TOTAL_PAGE_CHARS characters. */
  pages: AboutJudgePage[];
  /** Per entry of `pages`: the text beyond what was sent ("" = all sent). */
  unsent: string[];
}

/** Cut at a word boundary, so no half word or number is read as a whole one. */
function cutText(text: string, max: number): [string, string] {
  if (text.length <= max) return [text, ""];
  const space = text.lastIndexOf(" ", max);
  const at = space > 0 && max - space < 200 ? space : max;
  return [text.slice(0, at), text.slice(at)];
}

/** The pages as the judge's first look reads them. When every page fits as it
 *  is, nothing is taken out. */
export function firstLookText(pages: ReadonlyArray<{ url: string; html: string }>): SpotCheckJudgeText {
  const lines = pages.map((p) => spotCheckPageLines(p.html));
  let texts = lines.map((l) => l.join(" "));
  const urls = pages.map((p) => p.url);
  if (texts.reduce((n, t) => n + t.length, 0) > ABOUT_JUDGE_TOTAL_PAGE_CHARS) {
    const split = splitSharedText(lines);
    texts = split.pages;
    if (split.shared) {
      texts.push(SHARED_HEAD + split.shared);
      urls.push(urls[0]!);
    }
  }
  const caps = allotPageBudgets(texts.map((t) => t.length), ABOUT_JUDGE_TOTAL_PAGE_CHARS);
  const last = texts.length - 1;
  if (texts.length > pages.length && caps[last]! < Math.min(texts[last]!.length, SHARED_MIN_CHARS)) {
    caps[last] = Math.min(texts[last]!.length, SHARED_MIN_CHARS);
    allotPageBudgets(texts.slice(0, last).map((t) => t.length), ABOUT_JUDGE_TOTAL_PAGE_CHARS - caps[last]!).forEach((c, i) => {
      caps[i] = c;
    });
  }
  const parts = texts.map((t, i) => cutText(t, caps[i]!));
  return { pages: parts.map(([text], i) => ({ url: urls[i]!, text })), unsent: parts.map(([, unsent]) => unsent) };
}

// ── the second look: text around the words of a rejected claim ──────────────

/** Characters the second look may add to the first look's text. */
export const SECOND_LOOK_EXCERPT_CHARS = 6_000;
export const SECOND_LOOK_NEW_PAGE_CHARS = 6_000;
const EXCERPT_BEFORE = 250;
const EXCERPT_AFTER = 350;
const EXCERPTS_PER_CLAIM = 2;
const MAX_HITS_PER_TOKEN = 40;

/** For each claim, the places in `unsent` where most of its distinctive words
 *  stand close together, as text to add to that page. Returns one string per
 *  entry ("" = nothing found), at most `maxChars` characters together. */
export function claimExcerpts(unsent: readonly string[], claims: readonly string[], maxChars: number): string[] {
  const hay = unsent.map((t) => t.toLowerCase());
  const picked: Array<Array<[number, number]>> = unsent.map(() => []);
  let used = 0;
  // Best place of every claim first, so one claim cannot spend the budget.
  const perClaim = claims.map((claim) => {
    const tokens = claimTokens(claim);
    const found: Array<{ page: number; from: number; to: number; score: number }> = [];
    hay.forEach((h, page) => {
      // toLowerCase can change a text's length (İ): positions would be off.
      if (h.length !== unsent[page]!.length) return;
      for (const t of tokens) {
        let at = h.indexOf(t);
        for (let n = 0; at !== -1 && n < MAX_HITS_PER_TOKEN; n++, at = h.indexOf(t, at + t.length)) {
          const from = Math.max(0, at - EXCERPT_BEFORE);
          const to = Math.min(h.length, at + EXCERPT_AFTER);
          const near = h.slice(from, to);
          found.push({ page, from, to, score: tokens.filter((x) => near.includes(x)).length });
        }
      }
    });
    found.sort((a, b) => b.score - a.score || a.page - b.page || a.from - b.from);
    const best: typeof found = [];
    for (const f of found) {
      if (best.length === EXCERPTS_PER_CLAIM) break;
      if (!best.some((b) => b.page === f.page && f.from < b.to && b.from < f.to)) best.push(f);
    }
    return best;
  });
  for (let k = 0; k < EXCERPTS_PER_CLAIM; k++) {
    for (const best of perClaim) {
      const f = best[k];
      if (!f) continue;
      // Room for the window, its "[…]" marks and the page's heading.
      if (picked[f.page]!.some(([a, b]) => f.from >= a && f.to <= b)) continue;
      const cost = f.to - f.from + 80;
      if (used + cost > maxChars) continue;
      used += cost;
      picked[f.page]!.push([f.from, f.to]);
    }
  }
  return picked.map((ranges, page) => {
    if (ranges.length === 0) return "";
    const text = unsent[page]!;
    ranges.sort((a, b) => a[0] - b[0]);
    const merged: Array<[number, number]> = [];
    for (const r of ranges) {
      const prev = merged[merged.length - 1];
      if (prev && r[0] <= prev[1]) prev[1] = Math.max(prev[1], r[1]);
      else merged.push([...r]);
    }
    const pieces = merged.map(([a, b]) => {
      // Whole words only: "20" cut out of "2020" would be another number.
      while (a > 0 && a < b && !/\s/.test(text[a - 1]!)) a++;
      while (b < text.length && b > a && !/\s/.test(text[b]!)) b--;
      return text.slice(a, b).trim();
    });
    return ` […] [Lenger ned på samme side:] ${pieces.filter(Boolean).join(" […] ")}`;
  });
}

/**
 * What the judge's second look reads: everything the first look read, the
 * parts of the same pages where a rejected claim's words stand, and the
 * further pages found (`newPages`). `excerpts` counts pages that got such a
 * part. `maxPageChars` is the length of it all, for the judge's own cut.
 */
export function secondLookText(
  first: SpotCheckJudgeText,
  claims: readonly string[],
  newPages: ReadonlyArray<{ url: string; html: string }>,
): { pages: AboutJudgePage[]; excerpts: number; maxPageChars: number } {
  const unread = claimExcerpts(first.unsent, claims, SECOND_LOOK_EXCERPT_CHARS);
  const pages = first.pages.map((p, i) => ({ url: p.url, text: p.text + unread[i]! }));
  const sent = pages.reduce((n, p) => n + p.text.length, 0);
  // Room the first look did not use goes to the further pages.
  const room = Math.max(SECOND_LOOK_NEW_PAGE_CHARS, ABOUT_JUDGE_TOTAL_PAGE_CHARS - sent);
  const texts = newPages.map((p) => spotCheckPageText(p.html));
  const caps = allotPageBudgets(texts.map((t) => t.length), room);
  texts.forEach((t, i) => {
    const [head, tail] = cutText(t, caps[i]!);
    // A further page longer than its share: half of it for the start of the
    // page, half for the places the claims are about.
    if (!tail) return void pages.push({ url: newPages[i]!.url, text: head });
    const [start, unsent] = cutText(t, Math.floor(caps[i]! / 2));
    const more = claimExcerpts([unsent], claims, Math.floor(caps[i]! / 2))[0]!;
    pages.push({ url: newPages[i]!.url, text: more ? start + more : head });
  });
  return {
    pages,
    excerpts: unread.filter(Boolean).length,
    maxPageChars: Math.max(ABOUT_JUDGE_TOTAL_PAGE_CHARS, pages.reduce((n, p) => n + p.text.length, 0)),
  };
}

// ── claims the stored text does not make ────────────────────────────────────

const NUMBER_WORDS: Record<string, string> = {
  to: "2", tre: "3", fire: "4", fem: "5", seks: "6", sju: "7", syv: "7", åtte: "8", ni: "9", ti: "10", elleve: "11", tolv: "12",
  femten: "15", tjue: "20", tyve: "20", tretti: "30", tredve: "30", førti: "40", femti: "50", hundre: "100",
};
/** Words that say nothing about WHAT a claim claims. Only ever used to ignore
 *  a word; a claim with nothing else in it counts. */
const EMPTY_WORDS = new Set([
  "av", "og", "er", "på", "de", "den", "det", "en", "et", "ei", "ein", "eit", "om", "nå", "så", "vi", "du", "ut", "se", "as", "at", "ca",
  "for", "med", "som", "til", "fra", "frå", "har", "hos", "ved", "kan", "ble", "blir", "var", "vart", "sin", "sitt", "sine", "ikke", "ikkje",
  "men", "enn", "når", "også", "eller", "disse", "dette", "denne", "bare", "under", "over", "etter", "består", "antall", "talet",
  "klinikken", "klinikk", "tannklinikken", "tannklinikk", "virksomheten", "virksomhet", "bedriften", "bedrift", "gården", "gård", "garden", "gard",
]);

const wordsOf = (text: string): string[] =>
  [...(text || "").toLowerCase().normalize("NFC").matchAll(/[\p{L}\p{N}]+/gu)].map((m) => NUMBER_WORDS[m[0]] ?? m[0]);

/** The word without a Norwegian inflection ending (at least 4 letters stay). */
const stemOf = (w: string): string => {
  const s = w.replace(/(?:ene|ane|ens|ets|en|et|er|ar|es|a|e|s|n|t|r)$/u, "");
  return s.length >= 4 ? s : w;
};

/** One word standing whole inside the other: "laser" / "laserbehandling",
 *  "kurs" / "ystekurs". */
const contains = (a: string, b: string): boolean =>
  a.length <= b.length ? a.length >= 4 && b.includes(a) : b.length >= 4 && a.includes(b);

/** The same start, and only a short ending apart: "etablert" / "etablering". */
function sameStart(a: string, b: string): boolean {
  let n = 0;
  while (n < a.length && a[n] === b[n]) n++;
  return n >= 5 && a.length - n <= 4 && b.length - n <= 4;
}

/** A claim about dentists ("tre tannleger") is not in a text that only has one
 *  of these words: they name a fear, a visit or a service, not who works
 *  there. Kept short on purpose: a compound not listed here counts. */
const DENTIST_RE = /^tannlege(?:n|r|ne|s|ns|nes)?$/u;
const NOT_A_DENTIST_RE = /^tannlege(?:skrekk|angst|frykt|besøk|time|vakt)/u;

/** Could the two be the same word? Another form of it, one inside the other,
 *  or the same start. Deliberately generous: a wrong yes keeps a rejected
 *  claim as a finding, a wrong no would hide one. */
function sameWord(claimWord: string, storedWord: string): boolean {
  if (claimWord === storedWord) return true;
  if (/\p{N}/u.test(claimWord) || /\p{N}/u.test(storedWord)) return false;
  if (DENTIST_RE.test(claimWord) && NOT_A_DENTIST_RE.test(storedWord)) return false;
  return contains(claimWord, storedWord) || contains(stemOf(claimWord), stemOf(storedWord)) || sameStart(claimWord, storedWord);
}

/** Does `text` say anything the claim is about? False only when the claim has
 *  words or numbers of its own and NONE of them stands in the text in any
 *  form: then the judge has rejected something the text never said. One
 *  shared word or number is enough for true, so a rejected claim is kept
 *  whenever there is doubt. */
export function claimIsInText(claim: string, text: string): boolean {
  const own = wordsOf(claim).filter((w) => !EMPTY_WORDS.has(w));
  if (own.length === 0) return true;
  const stored = [...new Set(wordsOf(text))].filter((w) => !EMPTY_WORDS.has(w));
  return own.some((w) => stored.some((s) => sameWord(w, s)));
}
