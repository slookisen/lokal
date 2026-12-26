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
import { isBusinessAddressee, isPrivateEnkAddress } from "./dental-places-display";

/** A floor, an entrance or a room for work, with its number or letter: «4. etasje», «Inngang C», «Kontor 5». */
const PART_OF_BUILDING = /^(?:u|\d{1,2})?[.\s]*(?:(?:og|-|–|&)\s*\d{1,2}[.\s]*)?(?:etasje|etg|plan|inngang|bygg|bygning|lokale|kontor|butikk|avdeling|avd)\.?(?:\s*\p{L}?\d{0,3}\p{L}?)?$/iu;
/** A post box, the postnummer and place once more («6509 KRISTIANSUND N»), or the country. */
const POST = /^(?:(?:postboks|postb|pb|boks)\.?\s*\d+(?:\s+(?:\p{L}+\s+)?sentrum)?|\d{4}\s+\p{L}[\p{L}.-]*(?:\s+\p{L})?|norge)$/iu;
/** What has a number as a street does, and may be part of where somebody lives. */
const NOT_A_STREET = /^(?:enhet|seksjon|oppgang|blokk|hus|rom|port|nr|nummer|stand|suite|unit)$/iu;
/** A word no person is called: a centre, a clinic, a hospital, a chain. */
const WORKPLACE = /(?:sent(?:er|eret|ret)|klinikk(?:en|ene)?|helsepark|legevakt|sykehus(?:et)?|fakultet(?:et)?|oralkirurgi|(?<!\p{L})(?:odontia|colosseum))(?!\p{L})/iu;
/** A building's name. Several of the endings are surnames too («Huset»), so: one word, or the ending as a word of its own after another. */
const BUILDING = /^(?:\p{L}[\p{L}-]*(?:gården|bygget|huset|torget|parken|bryggen|piren)|\p{L}[\p{L}-]* (?:gården|torg|torget|bygget))$/iu;
/** A dwelling's number, however it is written, anywhere. */
const DWELLING = /(?<!\p{L})(?:bruksenhet|bolig(?:enhet|nummer|nr)|leil(?:ighet)?(?:s?(?:nummer|nr))?(?!\p{L})|hybel)/iu;
/** Who the post goes to: that part is a name, not a street. */
const ADDRESSEE = /^(?:c\s*[/.]?\s*o\s*[/.]|v\/|att\b)/iu;
/** «Storgata 5», «17. mai gate 12 B», «Prinsens gate 3-5»: a name, then a number, and no more. */
const STREET = /^((?:\d{1,2}\. ?)?\p{L}[\p{L}\d .'’/-]*?)[ .]+(\d{1,4})(?:\s*[-–/]\s*\d{1,4})?\s*(\p{L})?$/u;

export interface DentalStreet { name: string; number: string; letter: string }

/** Whether a part of an address, beside the street, is one a place of work has. */
const ofWork = (part: string): boolean => PART_OF_BUILDING.test(part) || POST.test(part) || WORKPLACE.test(part) || BUILDING.test(part) || isBusinessAddressee(part);

/**
 * The street in the address, or null when it has none, or has two and does not
 * say which. Null too when the rest of the address may say that somebody lives
 * there: a dwelling's number, or anything that is not known to belong to a
 * place of work, such as a person's name.
 */
export function dentalStreet(adresse: string | null | undefined, postnummer: string | null | undefined): DentalStreet | null {
  if (!adresse || DWELLING.test(adresse) || isPrivateEnkAddress({ adresse, organisasjonsform: "ENK" })) return null;
  const found: DentalStreet[] = [];
  for (const part of gateadresse(adresse, postnummer).split(",").map((p) => p.replace(/\s+/g, " ").trim()).filter(Boolean)) {
    const m = ADDRESSEE.test(part) || PART_OF_BUILDING.test(part) || POST.test(part) ? null : STREET.exec(part);
    if (m && NOT_A_STREET.test(m[1]!)) return null;
    if (m) found.push({ name: m[1]!.trim(), number: m[2]!, letter: (m[3] ?? "").toUpperCase() });
    else if (!ofWork(part)) return null;
  }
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
