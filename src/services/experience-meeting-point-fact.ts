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
// meet, in the words right before it.
//
// Pure, no network. Off unless EXPERIENCE_FACTS_MEETING_POINT_ENABLED is "1"
// or "true"; off, the write path has the same six fields as before.

import { kommuneNames, parseAddressLike } from "./experiences-geocode-worker";
import { poststedForPostnummer, resolveKommuneFromPostnummer } from "./norway-postnummer";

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

/** What the address is called when it is the place itself. */
const THE_PLACE =
  "oppmøte(?:t|sted(?:et)?|adressen?|punkt(?:et)?)?|møte(?:sted(?:et)?|plass(?:en)?|punkt(?:et)?)|besøksadressen?|besøks- og postadresse|meeting (?:point|place|address)|visit(?:ing|or) address";
/** What a page says when it sends guests to an address. */
const COME_HERE =
  "møt (?:opp|oss)|vi møtes|besøk oss|finn oss|(?:du finner|her finner du|slik finner du) oss|slik kommer du (?:hit|til oss)|we meet|meet us|visit us|find us|getting here";
/** All that may stand between those words and the address: «Oppmøte kl. 10.00 er i Havnegata 7». Another
 *  address, a name, a sentence or the next block of the page may not: then it is somebody else's address. */
const BETWEEN = "(?:[\\s,:–—-]+(?:er|på|i|ved|hos|vår|is|at|in|our|adressen?|address|kl\\.? ?\\d{1,2}(?:[.:]\\d{2})?))*[\\s,:–—-]+";
const NO_LONGER = "(?<!(?:ikke|tidligere|gamle?|gammelt|not|former|old|previous) )";
/** «(kontor)», «er ikke møtestedet» right after it. */
const TAKEN_BACK = /^\W{0,3}(?:(?:er|is) |\()[^.)]{0,40}?(?:ikke|kontor|post|faktura|lager|privat|not|office|invoice|private)/iu;

const quote = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** The row the address is for. */
export interface MeetingPointRow {
  kommune?: string | null;
  fylke?: string | null;
  /** A sole trader's address is often a home: only an address called the place itself counts. */
  soleTrader?: boolean;
}

export function validateMeetingPointAddress(
  value: unknown,
  excerpt: string,
  row: MeetingPointRow,
): { ok: true; stored: string } | { ok: false; reason: string } {
  const no = (reason: string) => ({ ok: false as const, reason });
  if (typeof value !== "string") return no("invalid_value");
  const address = value.replace(/\s+/g, " ").trim();
  const parsed = parseAddressLike(address);
  const poststed = WHOLE_ADDRESS.exec(address)?.[1];
  if (!poststed || !parsed?.postnummer || POST_BOX.test(address)) return no("not_a_street_address");

  const text = excerpt.replace(/\s+/g, " ");
  const written = quote(address).replace(", ", ",? ") + `(?![${L}\\d-])`;
  if (!new RegExp(`(?<![${L}\\d-])${written}`, "iu").test(text)) return no("address_not_in_excerpt");
  const called = row.soleTrader ? THE_PLACE : `${THE_PLACE}|${COME_HERE}`;
  const given = new RegExp(`(?<![${L}])${NO_LONGER}(?:${called})(${BETWEEN})${written}`, "iu").exec(text);
  // «Oppmøte: Ved Dammen 5» is not «Dammen 5»: a word with a capital belongs to the address.
  if (!given || /\p{Lu}/u.test(given[1]) || TAKEN_BACK.test(text.slice(given.index + given[0].length))) return no("not_given_as_the_place_to_meet");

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
