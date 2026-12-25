// ─── Does a Brønnøysund unit say that it sells food directly? ───────────────
// (dev-request 2026-12-25-discovery-direktesalg-forst-og-ko)
//
// Brønnøysund's `aktivitet` / `vedtektsfestetFormaal` are the business's own
// words. «Gårdsbutikk», «gårdsutsalg», «selvplukk», «markedshage», «REKO» …
// say far more about whether a unit belongs in the catalogue than its NACE
// code does. Used by the nightly harvest (services/brreg-discovery-
// candidates.ts) to pick and order candidates. Pure: no DB, no HTTP.
//
// It is a hint for ordering and selection, never evidence: the routine's
// content check on the producer's own site still decides.

const GARDS = "g(?:å|aa|a)rds?";

/** Words that by themselves mean direct food sales from a farm or small producer. */
const FARM_SALES = new RegExp(
  // «gårdsbutikk», «gårds butikk», «gårdsprodukter»; not «Nygård butikk», nor «gårdssal» (a hall; «gardssal» is a sale)
  `(?:${GARDS}-?|(?<![a-zæøå])g(?:å|aa|a)rds\\s)(?:s?utsalg?|butikk|salg(?![a-zæøå])|selg|mat(?![a-zæøå])|ysteri|produkt)|gards?-?sal(?![a-zæøå])` +
    "|s(?:elv|jølv|jøl)plukk|andels(?:land|jord)bruk|mark(?:eds|nads)hage|bondens mark(?:ed|nad)" +
    "|(?<![a-zæøå])reko(?:-?ring|(?![a-zæøå]))",
  "i",
);

/** Words that mean direct sales only when the text also names a food. */
const GENERAL_SALES =
  /direktes[ae]lg?(?![a-zæøå])|direkte (?:til|frå|fra) (?:for)?bruk[ea]r|direkte til (?:slutt)?kund|direkte frå gard|direkte fra gård|lokal ?mat(?!er)|kortreist|torg(?:salg?(?![a-zæøå])|handel)|(?<![a-zæøå])salg?(?: av)?(?: [^.;]{1,60})? (?:fra|frå) (?:egen |eigen )?g(?:å|a)rd(?:en)?(?![a-zæøå])/i;

const FOOD =
  /(?<![a-zæøå])mat(?:v|pr|sp|kultur|(?![a-zæøå]))|kjøt|(?<![a-zæøå])egg|honning|birøkt|grønn?sak|(?<![a-zæøå])bær|frukt|potet|mjølk|melk|(?<![a-zæøå])ost|yster|fisk|kylling|lamme|saft|eple|(?<![a-zæøå])urte|bakervar|bakst|bakeri|brød|sopp|vilt|pølse|syltetøy|næringsmid/i;

/** Stored activity text is cut here (a few units have a page of articles of association). */
export const BRREG_ACTIVITY_MAX_CHARS = 600;

function textParts(v: unknown): string[] {
  if (typeof v === "string") return [v];
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
}

/**
 * The unit's own description: `aktivitet`, then `vedtektsfestetFormaal` when it
 * says something else. Brønnøysund delivers both as lines broken at a fixed
 * width («grønn-» + «saker»), so a hyphen at a line break is joined
 * («frukt- og bær» keeps its own).
 */
export function brregActivityText(e: { aktivitet?: unknown; vedtektsfestetFormaal?: unknown }): string | null {
  const join = (v: unknown) =>
    textParts(v)
      .join(" ")
      .replace(/([a-zæøå])-\s+(?!(?:og|eller|samt)\s)([a-zæøå])/gi, "$1$2")
      .replace(/\s+/g, " ")
      .trim();
  const a = join(e.aktivitet);
  const f = join(e.vedtektsfestetFormaal);
  const text = f && !a.includes(f) ? `${a} ${f}`.trim() : a;
  return text ? text.slice(0, BRREG_ACTIVITY_MAX_CHARS) : null;
}

/** The word that shows direct food sales, lower-cased, or null. `name` counts too («Dalheim Gårdsysteri AS»). */
export function directSalesWord(activity: string | null, name: string | null): string | null {
  const farm = FARM_SALES.exec(activity ?? "") ?? FARM_SALES.exec(name ?? "");
  if (farm) return farm[0].toLowerCase();
  const text = activity ?? "";
  const general = GENERAL_SALES.exec(text);
  return general && FOOD.test(text.replace(/lokal ?mat(?!er)/gi, " mat ")) ? general[0].toLowerCase() : null;
}
