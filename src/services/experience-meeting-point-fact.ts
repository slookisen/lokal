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
//
// Pure, no network. Off unless EXPERIENCE_FACTS_MEETING_POINT_ENABLED is "1"
// or "true"; off, the write path has the same six fields as before.

import { parseAddressLike } from "./experiences-geocode-worker";
import { resolveKommuneFromPostnummer } from "./norway-postnummer";

export function experienceMeetingPointFactEnabled(env: Record<string, string | undefined> = process.env): boolean {
  const v = (env.EXPERIENCE_FACTS_MEETING_POINT_ENABLED ?? "").trim().toLowerCase();
  return v === "1" || v === "true";
}

const L = "\\p{L}";
/** «Sjøgata 21, 8006 Bodø» and nothing else: street and number, postnummer, poststed. */
const WHOLE_ADDRESS = new RegExp(`^${L}[${L}\\d .'’/-]{1,60} \\d{1,4} ?[A-Za-z]?, \\d{4} ${L}[${L} .-]{1,40}$`, "u");
/** The same shape anywhere in a page, with or without the comma. */
const ADDRESS_IN_TEXT = new RegExp(`\\p{Lu}[${L}.'’-]*(?: [${L}\\d.'’-]+){0,3} \\d{1,4} ?[A-Za-z]?,? \\d{4} \\p{Lu}[${L}-]+`, "gu");

/** Words that say guests go there. A bare address can be an office, so one of these must stand before it. */
const GUESTS_GO_THERE =
  /oppmøte|møtested|møteplass|møtepunkt|møt opp|vi møtes|besøksadresse|besøk oss|finn oss|(?:finner|finn) (?:du )?oss|her finner du|slik kommer du|kom deg hit|veibeskrivelse|adkomst|start(?:er|sted|punkt)|avgang|avreise|meeting (?:point|place)|we meet|meet (?:us|at)|visiting address|visit us|find us|where to find|how to (?:get|find)|getting here|start(?:s|ing point)|depart(?:s|ure)/iu;
/** Words that say the address is for something else. */
const NOT_FOR_GUESTS =
  /postadresse|postboks|kontoradresse|forretningsadresse|faktura|hovedkontor|organisasjonsnummer|org\.? ?nr|facebook|instagram|postal address|mailing address|p\.? ?o\.? ?box|invoice|head office/iu;

const fold = (s: string): string => s.toLowerCase().replace(/,/g, " ").replace(/\s+/g, " ").trim();
/** «Kåfjord – Gáivuotna – Kaivuono» is one kommune with three names. */
const names = (s: string): string[] => s.toLowerCase().split(/\s+[-–/]\s+|\//).map((x) => x.trim()).filter(Boolean);

export function validateMeetingPointAddress(
  value: unknown,
  excerpt: string,
  kommune: string | null | undefined,
): { ok: true; stored: string } | { ok: false; reason: string } {
  const no = (reason: string) => ({ ok: false as const, reason });
  if (typeof value !== "string") return no("invalid_value");
  const address = value.replace(/\s+/g, " ").trim();
  const parsed = parseAddressLike(address);
  if (!WHOLE_ADDRESS.test(address) || !parsed?.postnummer) return no("not_a_street_address");

  const text = fold(excerpt);
  const at = text.indexOf(fold(address));
  if (at < 0) return no("address_not_in_excerpt");
  const before = text.slice(0, at);
  if (NOT_FOR_GUESTS.test(before)) return no("address_not_for_guests");
  if (!GUESTS_GO_THERE.test(before)) return no("no_word_that_guests_go_there");

  const place = resolveKommuneFromPostnummer(parsed.postnummer);
  if (!("kommune" in place)) return no("postnummer_unknown");
  const own = names(kommune ?? "");
  if (!names(place.kommune).some((n) => own.includes(n))) return no("other_kommune");
  return { ok: true, stored: address };
}

/** The places in a page's text that look like an address, each with the words around it. */
export function addressHints(text: string, max = 6): string[] {
  const flat = (text || "").replace(/\s+/g, " ");
  const hints: string[] = [];
  const seen = new Set<string>();
  for (const m of flat.matchAll(ADDRESS_IN_TEXT)) {
    const key = fold(m[0]);
    if (seen.has(key)) continue;
    seen.add(key);
    hints.push(flat.slice(Math.max(0, m.index - 140), m.index + m[0].length + 40).trim());
    if (hints.length >= max) break;
  }
  return hints;
}
