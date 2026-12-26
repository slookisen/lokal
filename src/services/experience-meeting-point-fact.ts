// ─── Where an experience is: the address its provider gives guests ─────────
//
// «Gå ut», slice U5 (A2A dev-request 2026-12-26-opplevagent-gaa-ut-andre-
// opplevelser): the page of an experience has a map only when the address is
// certain. The look-up at Kartverket already exists (experiences-geocode-
// worker.ts, Step F reads `experiences.meeting_point`); what was missing is a
// way for an address to get there with its source.
//
// This is the validator for that one field in the catalogue facts write path
// (FACT_VALIDATORS in routes/opplevelser.ts, which also fetches the
// provider's own verified website and requires the excerpt verbatim in it).
//
// The registered office in Brønnøysundregistrene is NOT a source here: of 95
// providers looked up on 2026-12-26, 20 were registered in another kommune
// than their experience, and 9 were sole traders, where it is a home address.
// Nor is an address that only stands somewhere on the page: it can be an
// office, a home or another company's. The page must call it the place to
// meet, in the words right before it, and that is read on the page itself: a
// quote can be cut so that «ikke» is left out.
//
// Pure, no network. Off unless EXPERIENCE_FACTS_MEETING_POINT_ENABLED is "1"
// or "true"; off, the write path has the same six fields as before.

import { kommuneNames, parseAddressLike } from "./experiences-geocode-worker";
import { poststedForPostnummer, resolveKommuneFromPostnummer } from "./norway-postnummer";
import { extractVisibleText } from "./search-enrich";

export function experienceMeetingPointFactEnabled(env: Record<string, string | undefined> = process.env): boolean {
  const v = (env.EXPERIENCE_FACTS_MEETING_POINT_ENABLED ?? "").trim().toLowerCase();
  return v === "1" || v === "true";
}

const L = "\\p{L}";
/** «Sjøgata 21, 8006 Bodø» and nothing else: street and number, postnummer, poststed. */
const WHOLE_ADDRESS = new RegExp(`^${L}[${L}\\d .'’/-]{1,60} \\d{1,4} ?[A-Za-z]?, \\d{4} (${L}[${L} .-]{1,40})$`, "u");
/** The same shape anywhere in a page, with or without the comma. */
const ADDRESS_IN_TEXT = new RegExp(`\\p{Lu}[${L}.'’-]*(?: [${L}\\d.'’-]+){0,3} \\d{1,4} ?[A-Za-z]?,? \\d{4} \\p{Lu}[${L}-]+`, "gu");
const POST_BOX = /\b(?:post)?boks\b|\bbox\b|\bp\W?b\b/iu;

/** The words that say guests meet there. A visiting address or «finn oss» is not enough: for a tour it is mostly the office. */
const MEET_HERE =
  "oppmøte(?:t|sted(?:et)?|adressen?|punkt(?:et)?)?|møte(?:sted(?:et)?|plass(?:en)?|punkt(?:et)?)|møt (?:opp|oss)|vi møtes|meeting (?:point|place)|we meet|meet us";
/** All that may stand between those words and the address: «Oppmøte kl. 10.00 er i Havnegata 7», or a heading and
 *  the paragraph under it. Another address, a name or a sentence may not: then it is somebody else's address. */
const BETWEEN = "(?:[\\s,:–—¦-]+(?:er|på|i|ved|hos|vår|is|at|in|our|adressen?|address|kl\\.? ?\\d{1,2}(?:[.:]\\d{2})?))*[\\s,:–—¦-]+";
/** In the same sentence, before the words… */
const DENIED_BEFORE = /(?<!\p{L})(?:ikke|ikkje|ingen|aldri|tidligere|gamle?|gammelt|unntatt|not|no|never|don.t|former|old|previous|except)(?!\p{L})/iu;
/** …or after the address: «er ikke lenger i bruk», «- kun kontor». */
const DENIED_AFTER = /(?<!\p{L})(?:ikke|ikkje|tidligere|stengt|privat|not|no longer|former|closed|private)(?!\p{L})|kontor|office/iu;
const SENTENCE_END = /[.!?](?=\s|$)|[¦‖]/u;

const quote = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const written = (address: string): string => `${quote(address).replace(", ", ",?[ ¦]+")}(?![${L}\\d-])`;

/** True when the text sends guests to this address, in the words right before it, and takes nothing back around it. */
export function sendsGuestsTo(address: string, text: string): boolean {
  const flat = text.replace(/\s+/g, " ");
  for (const m of flat.matchAll(new RegExp(`(?<![${L}])(?:${MEET_HERE})(${BETWEEN})${written(address)}`, "giu"))) {
    // «Oppmøte: Ved Dammen 5» is not «Dammen 5»: a word with a capital belongs to the address.
    if (/\p{Lu}/u.test(m[1])) continue;
    const before = flat.slice(Math.max(0, m.index - 120), m.index).split(new RegExp(SENTENCE_END, "gu")).pop() ?? "";
    const after = flat.slice(m.index + m[0].length, m.index + m[0].length + 120).split(SENTENCE_END)[0];
    if (!DENIED_BEFORE.test(before) && !DENIED_AFTER.test(after)) return true;
  }
  return false;
}

/**
 * A page's text with its blocks still visible: «¦» where one ends or begins,
 * «‖» where what comes next is something else (a map, a menu, the footer, an
 * empty box a script fills, or more than three blocks). A heading «Oppmøte»
 * over a map must not take the address in the footer.
 */
export function textWithBlocks(html: string): string {
  const other = "iframe|footer|header|nav|aside|section|article|main|form|button|input|select|map|object|embed|video|canvas|ul|ol|table";
  const marked = (html || "")
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<(script|style|noscript|template)\b[\s\S]*?<\/\1>/gi, " ")
    .replace(/<(div|figure)\b[^>]*>\s*<\/\1>/gi, " ‖ ")
    .replace(new RegExp(`</?(?:${other})\\b[^>]*>|</a>`, "gi"), " ‖ ")
    .replace(/<\/?(?:p|div|h[1-6]|li|dl|dt|dd|tr|td|th|br|hr|address|figure|figcaption|blockquote)\b[^>]*>/gi, " ¦ ");
  return extractVisibleText(marked).replace(/¦(?: ¦){3,}/g, "‖");
}

export function validateMeetingPointAddress(
  value: unknown,
  excerpt: string,
  row: { kommune?: string | null; fylke?: string | null },
): { ok: true; stored: string } | { ok: false; reason: string } {
  const no = (reason: string) => ({ ok: false as const, reason });
  if (typeof value !== "string") return no("invalid_value");
  const address = value.replace(/\s+/g, " ").trim();
  const parsed = parseAddressLike(address);
  const poststed = WHOLE_ADDRESS.exec(address)?.[1];
  if (!poststed || !parsed?.postnummer || POST_BOX.test(address)) return no("not_a_street_address");
  if (!new RegExp(`(?<![${L}\\d-])${written(address)}`, "iu").test(excerpt.replace(/\s+/g, " "))) return no("address_not_in_excerpt");
  if (!sendsGuestsTo(address, excerpt)) return no("not_given_as_the_place_to_meet");

  const place = resolveKommuneFromPostnummer(parsed.postnummer);
  if (!("kommune" in place)) return no("postnummer_unknown");
  if (poststedForPostnummer(parsed.postnummer)?.toLowerCase() !== poststed.toLowerCase()) return no("other_poststed");
  // Two kommuner are called Herøy and two Våler, so the fylke must fit too.
  const same = (a: string, b: string | null | undefined) => kommuneNames(a).some((n) => kommuneNames(b).includes(n));
  if (!same(place.kommune, row.kommune) || !same(place.fylke, row.fylke)) return no("other_kommune");
  return { ok: true, stored: address };
}

/** The places in a page's text that look like an address, each with the words around it. */
export function addressHints(text: string, max = 6): string[] {
  const flat = (text || "").replace(/\s+/g, " ");
  const hints: string[] = [];
  const seen = new Set<string>();
  for (const m of flat.matchAll(ADDRESS_IN_TEXT)) {
    const key = m[0].toLowerCase().replace(/,/g, "");
    if (seen.has(key)) continue;
    seen.add(key);
    hints.push(flat.slice(Math.max(0, m.index - 140), m.index + m[0].length + 40).trim());
    if (hints.length >= max) break;
  }
  return hints;
}
