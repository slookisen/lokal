/**
 * The street and number in a clinic's stored address (A2A dev-request
 * 2026-12-26-finn-tannlege-gatekart). Pure.
 *
 * `adresse` often holds more than the street: a floor («4. etasje,
 * Schweigaards gate 6»), a centre's name, who the post goes to («c/o …»), or
 * the postnummer and place once more. Two readers need the street alone: the
 * map, to see that two clinics share an address (dental-kart.ts), and the
 * address lookup, which finds nothing with the other words in it
 * (dental-geocode-worker.ts).
 */
import { gateadresse } from "../utils/klinikkord";

/** What stands before a number without being a street: a dwelling's number, a post box, a floor, a part of a building. */
const NOT_A_STREET = /^(?:\d+\.?\s*)?(?:bruksenhets?(?:nummer|nr)?|bolig(?:nummer|nr)|leilighet|leil|postboks|postb|pb|boks|etasje|etg|plan|inngang|oppgang|bygg|bygning|blokk|hus|seksjon|rom|port|lokale|enhet)(?![\p{L}])/iu;
/** Who the post goes to: the rest of that part is a name, not a street. */
const ADDRESSEE = /^(?:c\/o|v\/)/iu;
/** «Storgata 5», «17. mai gate 12 B», «Prinsens gate 3-5»: a name, then a number, and no more. */
const STREET = /^((?:\d{1,2}\. ?)?\p{L}[\p{L}\d .'’/-]*?)[ .]+(\d{1,4})(?:\s*[-–/]\s*\d{1,4})?\s*(\p{L})?$/u;

export interface DentalStreet { name: string; number: string; letter: string }

/** The street in the address, or null when it has none, or has two and does not say which. */
export function dentalStreet(adresse: string | null | undefined, postnummer: string | null | undefined): DentalStreet | null {
  if (!adresse) return null;
  const found = gateadresse(adresse, postnummer).split(",").map((part) => part.replace(/\s+/g, " ").trim())
    .filter((part) => !ADDRESSEE.test(part) && !NOT_A_STREET.test(part))
    .flatMap((part) => { const m = STREET.exec(part); return m ? [{ name: m[1]!.trim(), number: m[2]!, letter: (m[3] ?? "").toUpperCase() }] : []; });
  return found.length === 1 ? found[0]! : null;
}

/** «Storgata 5B», as the address lookup wants it. */
export const streetText = (s: DentalStreet): string => `${s.name} ${s.number}${s.letter}`;

/** The same for two clinics in the same doorway, or "" when the address does not say. */
export function dentalStreetKey(adresse: string | null | undefined, postnummer: string | null | undefined): string {
  const post = (postnummer ?? "").trim();
  const s = /^\d{4}$/.test(post) ? dentalStreet(adresse, post) : null;
  return s ? `${s.name.toLowerCase().replace(/[.\s]+/g, " ").trim()} ${s.number}${s.letter}|${post}` : "";
}
