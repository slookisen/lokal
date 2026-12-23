// ─── Organic claims on public read surfaces (økologi S0) ─────────────────────
// A2A dev-request 2026-10-28-rfb-okologisk-merking-debio-register-og-
// tekstrevisjon, slice S0 (P0, regulator complaint from Debio): «økologisk» is
// a legally protected term (EU 2018/848, økologiforskriften). An organic claim
// may only be shown for a producer with a valid Debio status — until S1 that
// is `agents.debio_verified = 1`.
//
// This module is the ONE shared word list and the read-side filter every
// display surface uses (profile HTML, JSON-LD, /api/marketplace/agents,
// /agents/:id/info, /agents/:id/card, MCP, A2A, search tags). It is read-side
// only: it never writes, and callers hand it copies, so stored values in
// `agents` / `agent_knowledge` are unchanged.
//
// Scope (Daniel's choice A, 2026-10-28): list fields only — certifications,
// specialties, tags, products[].organic. Product names and free text
// (description/about) are NOT touched here; they are rewritten properly in S2.
//
// Word list: protocols/debio-okologisk-tekstregler-2026-10-28.md §2. The
// "other meaning" words (økonomi, økosystem, økologisk mangfold/balanse/
// fotavtrykk/kretsløp, økologiske prosesser/sammenhenger) are not hits.
//
// PURE (no project imports).

/**
 * Separators between words. Fix-up round 1 (review B1): not only whitespace —
 * «Kortreist/økologisk», «Lokal,økologisk», «100%økologisk», «local/organic»
 * and hyphenated compounds («Debio-sertifisert», «øko-egg») are split too, so
 * an organic word glued to another word is still found, and only it is
 * removed. Captured, so the remainder keeps its own punctuation.
 */
const SEPARATORS = /([\s/,;:|+()%&*·•–—-]+)/u;

/**
 * Two organic words carry a hyphen of their own; they are joined before
 * splitting so the hyphen split above does not cut them in two.
 */
function joinOrganicHyphens(text: string): string {
  return text.replace(/(ø)-(merk)/giu, "$1$2").replace(/(bio)-(dynami)/giu, "$1$2");
}

/** One word part (lower-cased, edge punctuation stripped): is it an organic claim word? */
function isOrganicToken(token: string): boolean {
  const t = token.toLowerCase();
  if (!t) return false;
  // Other meanings first (regelbok §2, «Ikke treff»): økonomi, økosystem —
  // also inside compounds («samfunnsøkonomi», «kystøkosystem»).
  if (/økonom|økosystem/.test(t)) return false;
  return (
    /^øko/.test(t) ||                 // økologisk/økologiske/økologi, øko, økogård, økomerket …
    /øko$/.test(t) ||                 // «Halvøko», «Heløko»
    /økolog/.test(t) ||               // «landbruksøkologisk», «Halvøkologisk»
    /o(?:e)?kolog/.test(t) ||         // written without ø: «Okologisk», «oekologisk» (no other meaning)
    /ømerk/.test(t) ||                // Ø-merket, Ø-merke (joined above)
    /organic/.test(t) ||              // organic, organically, «localorganic»
    /organisk/.test(t) ||             // organisk, organiske
    /ekologi/.test(t) ||              // ekologisk (sv)
    /biodynami/.test(t) ||            // biodynamisk, bio-dynamisk, biodynamic
    /demeter/.test(t) ||              // Demeter
    /debio/.test(t)                   // Debio, Debio-sertifisert, Debio-godkjent, DEBIO
  );
}

/**
 * Quick no for a whole text: every rule in isOrganicToken needs one of these
 * letter runs, so a text without them has no claim and is not split into words
 * (this runs per description and product name on the uncached search path).
 * A new rule in isOrganicToken must have its letters here too.
 */
const MAYBE_ORGANIC = /øko|kolog|ø-?merk|organi|dynami|demeter|debio/iu;

/** «økologisk mangfold» and friends — the organic-looking word is not a claim there. */
const OTHER_MEANING_NEXT = /^(mangfold|balanse|fotavtrykk|kretsløp|prosess|sammenheng)/i;

function cleanToken(raw: string): string {
  return raw.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "");
}

/** The word parts of `text` (even indexes) and the separators between them (odd indexes). */
function splitWords(text: string): string[] {
  return joinOrganicHyphens(text).split(SEPARATORS);
}

/**
 * «Bio» and «Eco» in front of these are farm inputs, fuel, packaging or a way
 * of travelling («bio-gjødsel», «biogass» written with a hyphen, «Bio-olje»,
 * «Eco-pose», «Eco Lodge», «eco-friendly»), no claim that the goods are
 * organic. The first words are the ones rfb-owner-refresh.ts leaves alone.
 */
const BIO_ECO_INPUT_NEXT = new RegExp("^(" + [
  "gjødsel", "gjodsel", "gass", "brensel", "diesel", "drivstoff", "avfall", "kull", "energi", "varme", "rest",
  "olje", "ved", "pellets", "pellet", "briketter", "brikett", "etanol", "fyring", "fuel", "masse",
  "plast", "pose", "poser", "emballasje", "nedbrytbar", "nedbrytbare", "bag", "bags",
  "lodge", "turisme", "tourism", "friendly", "vennlig", "vennlige",
].join("|") + ")$", "i");

/**
 * Is word i of `parts` an organic claim (and not «økologisk mangfold» etc.)?
 *
 * Only when `listEntry` is set (an entry of a label list: certifications,
 * specialties, tags, categories; never the name of a product), two kinds of
 * words are claims besides the list in isOrganicToken:
 *
 *   - «KRAV» in capitals, the Swedish organic mark, alone or in «KRAV-merket»
 *     / «KRAV-godkjent». The ordinary word «krav» (a requirement) is not a
 *     hit.
 *   - «Bio» and «Eco» as words of their own, also in «Bio-egg» / «Eco-farm».
 *     In a list they are the organic label in German, French or English.
 *
 * In running text none of them is looked for here: a sentence in capitals
 * («VI STILLER STRENGE KRAV») is no claim, and free text is covered by its
 * own rules (rfb-owner-refresh.ts refuses «KRAV-godkjent» as a certification
 * mark, as before).
 */
function isClaimAt(parts: string[], i: number, listEntry = false): boolean {
  const t = cleanToken(parts[i]);
  if (listEntry && t === "KRAV") return true;
  if (listEntry && /^(bio|eco)$/i.test(t)) return !BIO_ECO_INPUT_NEXT.test(cleanToken(parts[i + 2] || ""));
  if (!isOrganicToken(t)) return false;
  // The next WORD is two steps on (a separator sits between).
  if (/økolog/i.test(t) && OTHER_MEANING_NEXT.test(cleanToken(parts[i + 2] || ""))) return false;
  return true;
}

/** Is this single word an organic claim word (regelbok §2)? */
export function isOrganicWord(word: string): boolean {
  const parts = splitWords(word);
  for (let i = 0; i < parts.length; i += 2) if (isOrganicToken(cleanToken(parts[i]))) return true;
  return false;
}

/**
 * Does `text` contain an organic claim word? Used by tests and callers that
 * only need a yes/no (e.g. the AC0.1 probe). Other-meaning phrases are not hits.
 */
export function containsOrganicClaim(text: unknown): boolean {
  if (typeof text !== "string" || !MAYBE_ORGANIC.test(text)) return false;
  const parts = splitWords(text);
  for (let i = 0; i < parts.length; i += 2) if (isClaimAt(parts, i)) return true;
  return false;
}

/**
 * Is this entry of a list field (a certification, a specialty, a tag, a
 * category) an organic claim? As containsOrganicClaim, and also the label
 * words that are claims only in a list («Bio», «Eco»: see isClaimAt).
 */
export function isOrganicListEntry(entry: unknown): boolean {
  if (typeof entry !== "string" || !entry) return false;
  const parts = splitWords(entry);
  for (let i = 0; i < parts.length; i += 2) if (isClaimAt(parts, i, true)) return true;
  return false;
}

/**
 * Words that carry no meaning of their own once the organic word is gone
 * («Økologisk produksjon» → «produksjon»): an entry left with only these is
 * dropped rather than shown as a stub.
 */
const LEFTOVER_FILLER = new Set([
  "og", "and", "&", "/", "-", "–", "+", "eller", "or", "med", "with", "i", "in", "av", "of", "for",
  "produksjon", "drift", "landbruk", "jordbruk", "dyrking", "dyrket", "dyrka", "produsert", "produsent",
  "production", "farming", "farm", "grown", "produced", "producer", "agriculture",
  "sertifisert", "sertifisering", "sertifikat", "certified", "certification", "godkjent", "approved",
  "merket", "merke", "label", "labelled", "labeled", "kontrollert", "verified", "verifisert",
  "gård", "gard", "mat", "food", "kvalitet", "quality", "prinsipper", "principles", "metoder", "methods",
  "hevder", "claims",
  // «Økologisk EU», «EU-økologisk», «EU organic»: what is left of the EU's organic logo says nothing alone.
  "eu",
]);

const isFillerWord = (w: string) => { const c = cleanToken(w).toLowerCase(); return !c || LEFTOVER_FILLER.has(c); };

/**
 * One list entry with the organic claim words taken out. Returns null when
 * nothing meaningful is left (the entry consisted only of organic words, or of
 * organic words plus filler), otherwise the remaining words — joined by the
 * separators that stood before them — with the first letter's case kept from
 * the original entry («Kortreist/økologisk» → «Kortreist»). An entry without
 * organic words is returned unchanged (same string).
 */
export function stripOrganicFromEntry(entry: string, kind: "label" | "name" = "label"): string | null {
  // "label": an entry of a label list (certifications, specialties, tags), where «KRAV», «Bio» and «Eco»
  // are label words. "name": the name of a product, which is running text to this filter: «Bio-olje»,
  // «Bio ved» and «Eco-pose» are goods, and a product name is cut by the words it was cut by before.
  const listEntry = kind === "label";
  const parts = splitWords(entry);
  let hit = false;
  // Kept words, each with the separator that stood before it.
  const kept: Array<{ sep: string; word: string }> = [];
  for (let i = 0; i < parts.length; i += 2) {
    if (!parts[i]) continue;
    if (isClaimAt(parts, i, listEntry)) { hit = true; continue; }
    kept.push({ sep: i > 0 ? parts[i - 1] : "", word: parts[i] });
  }
  if (!hit) return entry;
  const meaningful = kept.filter(({ word }) => {
    const c = cleanToken(word).toLowerCase();
    return c.length >= 2 && /\p{L}/u.test(c) && !LEFTOVER_FILLER.has(c);
  });
  if (meaningful.length === 0) return null;
  // Trim connectors left dangling at either end («og kortreist» → «kortreist»).
  while (kept.length && isFillerWord(kept[0].word)) kept.shift();
  while (kept.length && isFillerWord(kept[kept.length - 1].word)) kept.pop();
  let out = kept.map((k, idx) => (idx === 0 ? "" : k.sep) + k.word).join("")
    .replace(/^[\s,;:/&+|()%–—-]+|[\s,;:/&+|(%–—-]+$/gu, "").trim();
  if (!out) return null;
  const firstUpper = /^\p{Lu}/u.test(entry.trim());
  if (firstUpper) out = out.charAt(0).toUpperCase() + out.slice(1);
  return out;
}

/** A list of text entries with organic claims removed (entries that were only organic words dropped, duplicates collapsed). */
export function stripOrganicEntries(list: readonly unknown[] | null | undefined): string[] {
  if (!Array.isArray(list)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of list) {
    if (typeof item !== "string") continue;
    const cleaned = stripOrganicFromEntry(item);
    if (cleaned === null) continue;
    const key = cleaned.trim().toLowerCase();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(cleaned);
  }
  return out;
}

/** `agents.debio_verified` read leniently (older schemas: absent/NULL = 0). */
export function isDebioVerifiedValue(value: unknown): boolean {
  return value === 1 || value === "1" || value === true;
}

/**
 * Products with `organic` read as false — a copy; the caller's array and its
 * objects are not mutated. Product names are left as they are (S0, choice A).
 */
export function productsWithoutOrganicFlag<T>(products: readonly T[]): T[] {
  return products.map((p) => {
    if (p && typeof p === "object" && (p as { organic?: unknown }).organic) {
      return { ...(p as object), organic: false } as T;
    }
    return p;
  });
}

/** Tags of an unverified producer without organic tags; skill tags likewise. */
export function stripOrganicTags(tags: readonly unknown[] | null | undefined): string[] {
  if (!Array.isArray(tags)) return [];
  const out: string[] = [];
  for (const tag of tags) {
    if (typeof tag !== "string") continue;
    const cleaned = stripOrganicFromEntry(tag);
    if (cleaned !== null) out.push(cleaned);
  }
  return out;
}

/**
 * Økologi S0b: an unverified producer's categories without the organic ones.
 * A category is a key («vegetables», «organic»), so a value carrying an
 * organic word is dropped whole rather than trimmed; the others keep their
 * order.
 */
export function stripOrganicCategories(categories: readonly string[]): string[] {
  return categories.filter((c) => !isOrganicListEntry(c));
}

/**
 * Fix-up round 1 (review B2): is this umbrella membership an organic claim?
 * A certification-type umbrella (Debio, Demeter …), or an umbrella / label
 * carrying an organic word. Shown only for a producer with a valid Debio
 * status; inactive umbrellas are filtered by the callers' SQL.
 */
export function isOrganicClaimUmbrella(u: { umbrella_type?: unknown; name?: unknown; labels?: unknown }): boolean {
  if (u.umbrella_type === "certification") return true;
  return containsOrganicClaim(String(u.name ?? "")) || containsOrganicClaim(String(u.labels ?? ""));
}

/** Abbreviations whose period does not end a sentence. */
const ABBREVIATION_END = /(?<![\p{L}.])(bl\.a|f\.eks|ca|dvs|inkl|evt|pga|nr|st)\.$/iu;

/** Sentence-ending marks for dropOrganicSentences. */
const SENTENCE_END = new Set([".", "!", "?", "…"]);

/**
 * `text` cut into sentences, each with the whitespace that followed it in the
 * original. A sentence ends at a run of `.` `!` `?` `…` followed by
 * whitespace or the end of the text, or at a newline — so «1.5», «kr 49.90»,
 * «f.eks.» inside a sentence, «post@gard.no» and URLs never split a sentence.
 * Joining every piece's `body + sep` gives back `text` exactly.
 */
function splitSentencesVerbatim(text: string): Array<{ body: string; sep: string }> {
  const out: Array<{ body: string; sep: string }> = [];
  const isWs = (c: string | undefined) => c !== undefined && /\s/.test(c);
  let start = 0;
  let i = 0;
  // «bl.a. økologiske egg» is one sentence: cutting it after «bl.a.» would
  // leave a stub when the second half is dropped.
  const isInnerPeriod = (j: number) => ABBREVIATION_END.test(text.slice(Math.max(0, j - 8), j));
  const cut = (bodyEnd: number) => {
    let k = bodyEnd;
    while (k < text.length && isWs(text[k])) k++;
    out.push({ body: text.slice(start, bodyEnd), sep: text.slice(bodyEnd, k) });
    start = k;
    i = k;
  };
  while (i < text.length) {
    const c = text[i];
    if (SENTENCE_END.has(c)) {
      let j = i;
      while (j < text.length && SENTENCE_END.has(text[j])) j++;
      if (j === text.length || (isWs(text[j]) && !(c === "." && j === i + 1 && isInnerPeriod(j)))) { cut(j); continue; }
      i = j;
      continue;
    }
    if (c === "\n" || c === "\r") { cut(i); continue; }
    i++;
  }
  if (start < text.length) out.push({ body: text.slice(start), sep: "" });
  return out;
}

/**
 * Proper names that carry an organic word and are not a claim about the
 * producer (regelbok §2, category H).
 */
const ORGANIC_PROPER_NAMES = ["Økologisk Norge", "Hurdal Økolandsby"];

/**
 * `text` with the names in `names` and ORGANIC_PROPER_NAMES blanked, for
 * DETECTION only (regelbok § 1/§ 4: a producer's own name is kept as it is).
 * A name counts only with two words or more, so a one-word name such as
 * «Økogården» exempts nothing; the part before a « — place» tagline counts too.
 */
function withoutProperNames(text: string, names: readonly unknown[]): string {
  const all = [...ORGANIC_PROPER_NAMES];
  for (const n of names) {
    if (typeof n !== "string") continue;
    for (const candidate of [n.trim(), n.split(/\s[—–]\s/u)[0].trim()]) {
      if (/\S\s+\S/u.test(candidate)) all.push(candidate);
    }
  }
  return all.sort((a, b) => b.length - a.length).reduce((t, n) => t.split(n).join(" "), text);
}

/** containsOrganicClaim, not counting the producer's own name or another proper name. */
export function containsOrganicClaimOutsideNames(text: unknown, names: readonly unknown[] = []): boolean {
  return containsOrganicClaim(text) && containsOrganicClaim(withoutProperNames(text as string, names));
}

/**
 * Økologi S3c (read step): `text` without the sentences that carry an organic
 * claim (see splitSentencesVerbatim for where a sentence ends). Every kept
 * sentence comes back byte-for-byte, each followed by its own original
 * separator (space, line break, blank line); the result is trimmed at both
 * ends. Nothing left → "". Text without an organic claim comes back unchanged
 * (same string). A name in `names` (the producer's own) is not a claim.
 * The read filter for every free text a public surface shows about a producer
 * without a valid Debio status.
 */
export function dropOrganicSentences(text: unknown, names: readonly unknown[] = []): string {
  if (typeof text !== "string" || !text) return "";
  if (!containsOrganicClaimOutsideNames(text, names)) return text;
  const kept = splitSentencesVerbatim(text).filter((p) => p.body.trim() && !containsOrganicClaimOutsideNames(p.body, names));
  return kept.map((p) => p.body + p.sep).join("").trim();
}

/**
 * A product name without organic words («Økologiske egg» → «Egg», regelbok
 * § 4.8). «Produkt» when the name was nothing but the claim.
 */
export function publicProductName(name: string, names: readonly unknown[] = []): string {
  if (!containsOrganicClaimOutsideNames(name, names)) return name;
  return cleanProductName(name) ?? "Produkt";
}

const AMOUNT_WORDS = /(?<![\p{L}])(kg|g|gram|hg|l|liter|dl|cl|ml|stk|pk|pakke|pose|boks|kr|x|ca)(?![\p{L}])\.?/giu;
/** A negation and, optionally, «sertifisert»/«certified», up to the word it negates. */
const NEGATION = /(?<![\p{L}])(?:ikke|ikkje|inte|uten|utan|not|non)(?![\p{L}])[\s-]*(?:(?:sertifisert|sertifiserte|certified)(?![\p{L}])[\s-]*)?/giu;
/** Never a negation: cutting «ikke» from «Ikke pasteurisert …» would say the opposite. */
const DANGLING = "(?:fra|frå|på|av|hos|med|og|til|from|of|and|with)";

/** Separators and prepositions left at an end once the words after them are gone. */
function trimDangling(text: string): string {
  const edge = new RegExp(`(?:^(?:[\\s,;:/&+|–—-]|${DANGLING}(?![\\p{L}]))+)|(?:(?:[\\s,;:/&+|–—-]|(?<![\\p{L}])${DANGLING})+$)`, "giu");
  return text.replace(edge, "");
}

/** One part of a product name without its organic words («» when nothing is left). */
function cleanNamePart(part: string): string {
  let text = part;
  // Only a negation of the organic word itself goes with it: «Jordbær ikke
  // økologisk» → «Jordbær», «Ikke-økologiske egg» → «egg». Any other negation
  // stays («Ikke pasteurisert økologisk eplemost»).
  const neg = [...text.matchAll(NEGATION)].find((m) => containsOrganicClaim(text.slice(m.index + m[0].length).split(/\s/u)[0]));
  if (neg) {
    const before = text.slice(0, neg.index).trim();
    text = /\p{L}/u.test(before) ? before : text.slice(neg.index + neg[0].length);
  }
  if (!containsOrganicClaim(text)) return trimDangling(text);
  return trimDangling(stripOrganicFromEntry(text, "name") ?? "");
}

/**
 * stripOrganicFromEntry for a product name, keeping brackets whole: the parts
 * outside and inside them are cleaned one by one, so «Egg (6 stk) økologisk»
 * stays «Egg (6 stk)». Null when nothing outside the brackets is left.
 */
function cleanProductName(name: string): string | null {
  // Brackets, «– …» and «, …» tails are cleaned one by one.
  const parts = name.split(/([()]|\s[–—-]\s|,\s)/).map((part, i) => {
    if (i % 2 === 1 || !containsOrganicClaim(part)) return part;
    const cleaned = cleanNamePart(part.trim());
    return (/^\s/.test(part) ? " " : "") + cleaned + (/\s$/.test(part) ? " " : "");
  });
  const out = trimDangling(parts.join("").replace(/\(\s*\)/g, "")).replace(/\(\s+/g, "(").replace(/\s+\)/g, ")")
    .replace(/\s{2,}/g, " ");
  // Nothing but an amount («5 kg») names no good.
  if (!/\p{L}/u.test(out.replace(/\([^()]*\)/g, "").replace(AMOUNT_WORDS, ""))) return null;
  return /^\p{Lu}/u.test(name.trim()) ? out.charAt(0).toUpperCase() + out.slice(1) : out;
}

/**
 * The products of a producer without a valid Debio status, as public surfaces
 * show them: copies with organic words out of the name, organic sentences out
 * of note/description and `organic` false. An entry whose name was only the
 * claim is left out, as is one that becomes a second copy of another entry
 * («Økologiske egg» next to «Egg»). The caller's list is not mutated.
 */
export function publicOrganicProducts<T>(products: readonly T[], names: readonly unknown[] = []): T[] {
  const nameOf = (p: unknown): string => {
    if (typeof p === "string") return p;
    const n = (p as { name?: unknown } | null)?.name;
    return typeof n === "string" ? n : "";
  };
  const key = (n: string) => n.trim().toLowerCase();
  const untouched = new Set(products.map(nameOf).filter((n) => !containsOrganicClaimOutsideNames(n, names)).map(key));
  const out: T[] = [];
  for (const p of productsWithoutOrganicFlag(products)) {
    const name = nameOf(p);
    let next: unknown = p;
    if (containsOrganicClaimOutsideNames(name, names)) {
      const cleaned = cleanProductName(name);
      if (cleaned === null || untouched.has(key(cleaned))) continue;
      untouched.add(key(cleaned));
      next = typeof p === "string" ? cleaned : { ...(p as object), name: cleaned };
    }
    if (next && typeof next === "object") {
      for (const field of ["note", "description"] as const) {
        const v = (next as Record<string, unknown>)[field];
        if (containsOrganicClaimOutsideNames(v, names)) next = { ...(next as object), [field]: dropOrganicSentences(v, names) };
      }
    }
    out.push(next as T);
  }
  return out;
}
