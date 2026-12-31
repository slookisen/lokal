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
 *   - the judge rejected a head count the stored text does not give.
 *
 * Used ONLY by the read-only spot-check (src/routes/admin-field-spot-check.ts,
 * which the RFB stock count shares). The write gate in admin-knowledge.ts
 * keeps judgePageTextFromHtml and the judge's own cut, unchanged.
 *
 * Nothing here decides that a claim IS supported. The code picks text; the
 * judge reads it, under the same rules as before. The one thing decided here
 * is that a rejected head count is no finding about a text that says nothing
 * about who works there (isInventedHeadCount).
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

/** Where the <img> tag that starts at `at` ends: its first ">" outside a quoted
 *  value. A quote only opens a value right after "=" (a stray one opens
 *  nothing), and a value with a tag inside it was never closed: then the tag
 *  ends at the first ">", as it does for judgePageTextFromHtml. -1 = no end. */
function imgTagEnd(html: string, at: number): number {
  let quote = "";
  let afterEquals = false;
  for (let i = at + 4; i < html.length; i++) {
    const c = html[i]!;
    if (quote) {
      if (c === quote) quote = "";
      else if (c === "<" && /[a-z/!]/i.test(html[i + 1] ?? "")) break;
    } else if (c === ">") return i;
    else if (afterEquals && (c === '"' || c === "'")) quote = c;
    if (!/\s/.test(c)) afterEquals = c === "=" && !quote;
  }
  return html.indexOf(">", at);
}

/** Replace each <img> with its alt text, marked "[bilde: …]", where it stands. */
function inlineImageAlts(html: string): string {
  const imgRe = /<img(?=[\s/])/gi;
  let out = "";
  let from = 0;
  for (;;) {
    imgRe.lastIndex = from;
    const at = imgRe.exec(html)?.index ?? -1;
    if (at === -1) break;
    const end = imgTagEnd(html, at);
    if (end === -1) break;
    const m = ALT_ATTR_RE.exec(html.slice(at, end));
    const alt = (m?.[1] ?? m?.[2] ?? m?.[3] ?? "").replace(/[<>[\]]/g, " ").replace(/\s+/g, " ").trim().slice(0, ALT_MAX_CHARS);
    out += html.slice(from, at) + (/[\p{L}\p{N}]/u.test(alt) ? ` [bilde: ${alt}] ` : " ");
    from = end + 1;
  }
  return out + html.slice(from);
}

const LINE_MARK = "\u0001";
const BLOCK_TAG_RE =
  /<(?=\/?(?:p|div|li|ul|ol|h[1-6]|section|article|header|footer|nav|main|aside|table|tr|td|th|dl|dt|dd|br|hr|figure|figcaption|form|blockquote|address|button|option)\b)/gi;
/** What judgePageTextFromHtml removes with its content. Removed first here, so
 *  no image tag is looked for inside a script. */
const UNSEEN_RE = /<(script|style|noscript|svg)[\s\S]*?<\/\1>|<!--[\s\S]*?-->/gi;

/** The page's text as judgePageTextFromHtml gives it, with image alt texts,
 *  split at block-level tags. The same alt text again on the page is left out.
 *  Exported for tests. */
export function spotCheckPageLines(html: string): string[] {
  const seenHtml = (html || "").split(LINE_MARK).join(" ").replace(UNSEEN_RE, " ");
  const marked = inlineImageAlts(seenHtml).replace(BLOCK_TAG_RE, `${LINE_MARK}<`);
  const seen = new Set<string>();
  return judgePageTextFromHtml(marked)
    .replace(/\[bilde: [^\][]{0,400}\]/g, (m) => (seen.has(m) ? " " : (seen.add(m), m)))
    .split(LINE_MARK)
    .map((l) => l.replace(/\s+/g, " ").trim())
    .filter(Boolean);
}

/** One page's full text for the spot-check. */
export function spotCheckPageText(html: string): string {
  return spotCheckPageLines(html).join(" ");
}

// ── text the pages repeat ───────────────────────────────────────────────────

/** A menu or a footer: this many lines in a row, or one line this long (a menu
 *  without block tags), standing the same on at least half of the pages.
 *  Shorter runs, and text two of many pages share (a staff card, a person's
 *  presentation), are left alone: they cost little, and what a page says about
 *  a name must stay beside that name. */
const REPEATED_RUN_LINES = 8;
const REPEATED_LINE_CHARS = 200;
const CUT_MARK = "[…]";

/** Of a copy taken out, this many of its last lines stay: they may be the
 *  heading, or the name, that what follows belongs to. */
const REPEATED_RUN_TAIL_LINES = 3;

/** Take out copies of menus and footers. One copy always stays where it stands,
 *  whole, on the first page in `order` that has it; a copy taken out leaves
 *  "[…]" and its last lines. A page that has the same lines more often than the
 *  other pages do has them as its own text too (a list of treatments that also
 *  is the menu): nothing of it is taken out there. Exported for tests. */
export function dropRepeatedText(pages: readonly string[][], order: readonly number[] = pages.map((_, p) => p)): string[] {
  const keys = pages.map((lines) => lines.map((l) => l.toLowerCase()));
  const unitsAt = (p: number, i: number): Array<[string, number]> => {
    const k = keys[p]!;
    const out: Array<[string, number]> = [];
    if (i + REPEATED_RUN_LINES <= k.length) out.push([k.slice(i, i + REPEATED_RUN_LINES).join("\n"), REPEATED_RUN_LINES]);
    if (k[i]!.length >= REPEATED_LINE_CHARS) out.push([k[i]!, 1]);
    return out;
  };
  const onPages = new Map<string, number>();
  const fewest = new Map<string, number>(); // … times on a page that has it
  const times = keys.map((k, p) => {
    const here = new Map<string, number>();
    for (let i = 0; i < k.length; i++) for (const [unit] of unitsAt(p, i)) here.set(unit, (here.get(unit) ?? 0) + 1);
    for (const [unit, n] of here) {
      onPages.set(unit, (onPages.get(unit) ?? 0) + 1);
      fewest.set(unit, Math.min(n, fewest.get(unit) ?? n));
    }
    return here;
  });
  const least = Math.max(2, Math.ceil(pages.length / 2));

  const standing = new Set<string>(); // units that stand whole on a page already done
  const out = new Array<string>(pages.length).fill("");
  for (const p of order) {
    const lines = pages[p]!;
    const cut = new Array<boolean>(lines.length).fill(false);
    for (let i = 0; i < lines.length; i++) {
      for (const [unit, n] of unitsAt(p, i)) {
        if (standing.has(unit) && onPages.get(unit)! >= least && times[p]!.get(unit) === fewest.get(unit)) cut.fill(true, i, i + n);
      }
    }
    for (let i = 0; i < lines.length; i++) {
      for (const [unit, n] of unitsAt(p, i)) if (!cut.slice(i, i + n).includes(true)) standing.add(unit);
    }
    const kept: string[] = [];
    for (let i = 0; i < lines.length; i++) {
      if (!cut[i]) {
        kept.push(lines[i]!);
        continue;
      }
      const from = i;
      while (cut[i + 1]) i++;
      kept.push(CUT_MARK);
      if (i + 1 < lines.length) {
        kept.push(...lines.slice(Math.max(from, i + 1 - REPEATED_RUN_TAIL_LINES), i + 1).filter((l) => l.length < REPEATED_LINE_CHARS));
      }
    }
    out[p] = kept.join(" ");
  }
  return out;
}

// ── the judge's first look ──────────────────────────────────────────────────

/** The text the first look read, and what it did not read. */
export interface SpotCheckJudgeText {
  /** One entry per page, in the caller's order (best_page). Together at most
   *  ABOUT_JUDGE_TOTAL_PAGE_CHARS characters. */
  pages: AboutJudgePage[];
  /** Per page: the text beyond what was sent ("" = all sent). */
  unsent: string[];
  /** Per page: all its lines, for the second look. */
  lines: string[][];
}

/** May text be cut at this index? At a space, but not inside "30 000". */
const isBreak = (text: string, i: number): boolean =>
  /\s/.test(text[i]!) && !(/\d/.test(text[i - 1] ?? "") && /\d/.test(text[i + 1] ?? ""));

/** Cut between words, so no half word or number is read as a whole one. */
function cutText(text: string, max: number): [string, string] {
  if (text.length <= max) return [text, ""];
  let at = max;
  while (at > 0 && max - at < 200 && !isBreak(text, at)) at--;
  if (!isBreak(text, at)) at = max;
  return [text.slice(0, at), text.slice(at)];
}

const total = (texts: readonly string[]): number => texts.reduce((n, t) => n + t.length, 0);

/** The pages as the judge's first look reads them. When every page fits as it
 *  is, nothing is taken out. */
export function firstLookText(pages: ReadonlyArray<{ url: string; html: string }>): SpotCheckJudgeText {
  const lines = pages.map((p) => spotCheckPageLines(p.html));
  let texts = lines.map((l) => l.join(" "));
  if (total(texts) > ABOUT_JUDGE_TOTAL_PAGE_CHARS) {
    // The shortest page keeps its menu and footer: it is the one read to its end.
    texts = dropRepeatedText(lines, texts.map((_, i) => i).sort((a, b) => texts[a]!.length - texts[b]!.length));
  }
  const caps = allotPageBudgets(texts.map((t) => t.length), ABOUT_JUDGE_TOTAL_PAGE_CHARS);
  const parts = texts.map((t, i) => cutText(t, caps[i]!));
  return { pages: parts.map(([text], i) => ({ url: pages[i]!.url, text })), unsent: parts.map(([, unsent]) => unsent), lines };
}

// ── the second look: text around the words of a rejected claim ──────────────

/** Characters of excerpts the second look may add: for the pages the first look
 *  read, and again for the further pages. */
export const SECOND_LOOK_EXCERPT_CHARS = 6_000;
/** Characters of the further pages' own text, all of them together: as much as
 *  the judge used to have for every page, so none of them is read less than
 *  before (at most 8 further pages). */
export const SECOND_LOOK_NEW_PAGE_CHARS = ABOUT_JUDGE_TOTAL_PAGE_CHARS;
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
      while (a > 0 && a < b && !isBreak(text, a - 1)) a++;
      while (b < text.length && b > a && !isBreak(text, b)) b--;
      return a === 0 ? text.slice(a, b) : text.slice(a, b).trim();
    });
    // From the very cut, the page just reads on.
    const lead = merged[0]![0] === 0 ? "" : " […] [Lenger ned på samme side:] ";
    return lead + pieces.filter(Boolean).join(" […] ");
  });
}

/**
 * What the judge's second look reads: everything the first look read, the
 * parts of the same pages where a rejected claim's words stand, and the
 * further pages found (`newPages`), with the same kind of parts where a page is
 * longer than its share. `excerpts` counts the first look's pages that got such
 * a part. `maxPageChars` is the length of it all, for the judge's own cut.
 */
export function secondLookText(
  first: SpotCheckJudgeText,
  claims: readonly string[],
  newPages: ReadonlyArray<{ url: string; html: string }>,
): { pages: AboutJudgePage[]; excerpts: number; maxPageChars: number } {
  const unread = claimExcerpts(first.unsent, claims, SECOND_LOOK_EXCERPT_CHARS);
  const pages = first.pages.map((p, i) => ({ url: p.url, text: p.text + unread[i]! }));

  const newLines = newPages.map((p) => spotCheckPageLines(p.html));
  let texts = newLines.map((l) => l.join(" "));
  if (total(texts) > SECOND_LOOK_NEW_PAGE_CHARS) {
    texts = dropRepeatedText([...first.lines, ...newLines]).slice(first.lines.length);
  }
  const caps = allotPageBudgets(texts.map((t) => t.length), SECOND_LOOK_NEW_PAGE_CHARS);
  const parts = texts.map((t, i) => cutText(t, caps[i]!));
  const more = claimExcerpts(parts.map(([, unsent]) => unsent), claims, SECOND_LOOK_EXCERPT_CHARS);
  parts.forEach(([text], i) => pages.push({ url: newPages[i]!.url, text: text + more[i]! }));
  return {
    pages,
    excerpts: unread.filter(Boolean).length,
    maxPageChars: Math.max(ABOUT_JUDGE_TOTAL_PAGE_CHARS, total(pages.map((p) => p.text))),
  };
}

// ── a head count the stored text does not give ──────────────────────────────

const NUMBER_WORDS: Record<string, string> = {
  to: "2", tre: "3", fire: "4", fem: "5", seks: "6", sju: "7", syv: "7", åtte: "8", ni: "9", ti: "10", elleve: "11", tolv: "12",
  tretten: "13", fjorten: "14", femten: "15", seksten: "16", sytten: "17", atten: "18", nitten: "19", tyve: "20",
};
const TENS: Record<string, number> = { tjue: 20, tretti: 30, førti: 40, femti: 50, seksti: 60, sytti: 70, åtti: 80, nitti: 90 };
const TENS_RE = /^(tjue|tretti|førti|femti|seksti|sytti|åtti|nitti)(?:og)?(en|ein|én|ett|eitt|to|tre|fire|fem|seks|sju|syv|åtte|ni)?$/u;

/** "tre" -> "3", "tjuefem" -> "25"; any other word as it is. */
function digitsOf(word: string): string {
  const m = TENS_RE.exec(word);
  if (m) return String(TENS[m[1]!]! + (m[2] ? Number(NUMBER_WORDS[m[2]] ?? "1") : 0));
  return NUMBER_WORDS[word] ?? word;
}
/** A word for somebody who works at the business, alone or last in a compound
 *  ("tannhelsesekretærer"; "tannlegeskrekk" is not one). */
const STAFF_WORD_RE =
  /^[\p{L}]*(?:tannlege|lege|pleier|pleiar|sekretær|assistent|resepsjonist|spesialist|kirurg|ortoped|endodontist|periodontist|protetiker|protetikar|hygienist|tekniker|teknikar|behandler|behandlar|terapeut|student|vikar|leder|leiar|eier|eigar|ansatt|tilsett|medarbeider|medarbeidar|arbeider|arbeidar|kollega|kolleger|kollegaer|årsverk)(?:n|r|ne|s|ns|nes|en|er|ene|e|a|ar|ane|ens|ets)?$/u;
/** Other ways a text can say who, or how many, are behind the business
 *  ("eies av Kari Vik" for "en eier", "spesialisert" for "en spesialist"). */
const PEOPLE_WORD_RE =
  /^(?:team\p{L}*|stab|staben|personale|personalet|personell|\p{L}*bemann\p{L}*|gjeng\p{L}*|folk|folka|\p{L}*person(?:er|ar)|mennesker|\p{L}*par(?:et)?|ektefolk|\p{L}*søsken\p{L}*|\p{L}*brør(?:ne)?|\p{L}*brødre(?:ne)?|\p{L}*søst(?:re|rene|rer)|\p{L}*syst(?:rer|rene)|famili\p{L}*|kompis\p{L}*|venner|vener|venninner|\p{L}*bonde\p{L}*|\p{L}*bønder|\p{L}*brukere?|\p{L}*brukar(?:ar)?|generasjon\p{L}*|kvinner|kvinnelige|menn|damer|jenter|gutter|fagfolk\p{L}*|far|faren|mor|moren|mora|sønn\p{L}*|son|sonen|sønene|datter\p{L}*|dotter\p{L}*|døtre\p{L}*|bror\p{L}*|søster|syster|foreldre\p{L}*|kona|kone|mann|mannen|samboer\p{L}*|eies|eiges|eid|eigd|ledes|leies|leiast|ledet|leia|drives|drivast|drevet|spesialis\p{L}*|doktor\p{L}*|dr|\p{L}*teknisk\p{L}*|alene|aleine|åleine|enmanns\p{L}*|einmanns\p{L}*)$/u;
/** Words a head count may be put in without saying anything more. */
const HEAD_COUNT_FILLER = new Set([
  "teamet", "team", "består", "av", "og", "samt", "har", "med", "er", "det", "på", "hos", "i", "en", "ei", "et", "én", "ett", "antall", "antallet",
  "talet", "tallet", "jobber", "arbeider", "klinikken", "klinikk", "tannklinikken", "bedriften", "virksomheten", "oss", "vi", "totalt",
]);

const ONE_RE = /^(?:en|ei|én|ett)$/u;

const wordsOf = (text: string): string[] =>
  [...(text || "").toLowerCase().normalize("NFC").matchAll(/[\p{L}\p{N}]+/gu)].map((m) => digitsOf(m[0]));

/**
 * Has the judge rejected a head count ("tre tannleger", "fem sekretærer") that
 * the stored text does not give? Measured (Askim, 2026-12-26 and 30): the site's
 * own pages disagree about the number, and the judge rejects a number our text
 * never mentions. True only when the claim is a head count and nothing else,
 * and the text has no word for anybody who works there and not that number.
 *
 * "en tannpleier" (Askim again, 2026-12-31) is one too. It can also mean that
 * there is one at all, so the text must not have the word inside another one
 * either ("tannpleierteamet"; "en tannlege" beside "tannlegeskrekk").
 *
 * Kept this narrow on purpose. Whether a rejected claim is in the text cannot
 * be settled by comparing words ("prisbelønte oster" / "prisvinnende", "mjølk" /
 * "melk", "laurdag" / "lørdager"): any other claim counts, as before.
 */
export function isInventedHeadCount(claim: string, storedText: string): boolean {
  const own = wordsOf(claim);
  const numbers = own.filter((w) => /^\p{N}+$/u.test(w));
  const staff = own.filter((w) => STAFF_WORD_RE.test(w));
  if (staff.length === 0) return false;
  const oneOfEach = own.every((w, i) => !staff.includes(w) || ONE_RE.test(own[i - 1] ?? ""));
  if (numbers.length === 0 && !oneOfEach && !own.includes("antall")) return false;
  if (own.some((w) => !numbers.includes(w) && !staff.includes(w) && !HEAD_COUNT_FILLER.has(w))) return false;
  const stored = wordsOf(storedText);
  return !stored.some((w) =>
    numbers.includes(w) || STAFF_WORD_RE.test(w) || PEOPLE_WORD_RE.test(w) || staff.some((s) => w.includes(s)));
}
