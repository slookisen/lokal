/**
 * A clinic's name as one writes it. Brønnøysundregistrene keep names in
 * capitals («BERGEN TANNHELSESENTER AS»), and so does the store; the new pages
 * of Finn-tannlege (A2A dev-request 2026-12-25-finn-tannlege-porselen-ny-
 * nettside) show «Bergen Tannhelsesenter AS». Only how the name is shown:
 * the head, JSON-LD, the API, MCP and A2A keep the registered spelling.
 *
 * Word for word, and only words written in capitals throughout: company forms
 * and letters without a vowel («AS», «MNTF») stay, small words are small
 * inside a name, a web address is in small letters.
 */
const AS_IS = new Set(["AS", "ASA", "ANS", "DA", "ENK", "NUF", "KF", "SA", "HF", "BA", "SF", "IKS", "AB", "MNTF"]);
const SMALL = new Set(["og", "i", "på", "av", "ved", "for", "til", "med"]);
const OTHER: Record<string, string> = { GMBH: "GmbH", DR: "Dr", CO: "Co", PHD: "PhD", MR: "Mr", MRS: "Mrs", FRK: "Frk", KR: "Kr", CHR: "Chr", ST: "St", JR: "Jr", LTD: "Ltd" };

export function klinikknavn(name: string): string {
  let first = true;
  return name.replace(/\s+/g, " ").trim().split(" ").map((word) => {
    const letters = word.replace(/[^\p{L}]/gu, "");
    const wasFirst = first;
    if (letters) first = false;
    if (letters.length < 2 && !(letters === "I" && !wasFirst && word === "I")) return word;
    if (letters !== letters.toLocaleUpperCase("nb")) return word;
    if (AS_IS.has(letters)) return word;
    const low = word.toLocaleLowerCase("nb");
    if (/\p{L}\.(no|com|org|net)$/u.test(low)) return low;
    if (!wasFirst && SMALL.has(low)) return low;
    // Each part of «Berg-Hansen», «O'Brien» and «Smil/Tann»; a part without a vowel is letters, not a word.
    return low.replace(/\p{L}+/gu, (part, at: number) => OTHER[part.toLocaleUpperCase("nb")] ?? (part === "v" && at === 0 && low[1] === "/" ? part : part.length < 5 && part.length > 1 && !/[aeiouyæøåäöüé]/u.test(part) ? part.toLocaleUpperCase("nb") : part[0]!.toLocaleUpperCase("nb") + part.slice(1)));
  }).join(" ");
}

/** A Norwegian number as one reads it aloud: «22 19 18 00», «912 34 567». Any other is shown as stored. */
export function telefonVist(stored: string): string {
  const digits = stored.replace(/[\s-]/g, "").replace(/^(?:\+47|0047)(?=\d{8}$)/, "");
  if (!/^\d{8}$/.test(digits)) return stored.trim();
  return /^[49]/.test(digits) ? digits.replace(/^(...)(..)(...)$/, "$1 $2 $3") : digits.replace(/^(..)(..)(..)(..)$/, "$1 $2 $3 $4");
}
