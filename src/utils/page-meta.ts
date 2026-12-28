/**
 * page-meta.ts — what a page is called in a search result, for both Rett fra
 * Bonden and Opplevagent: a longer text as a description, a name without the
 * place that is about to be added, and a name with the towns it covers. Pure.
 */

/** A search result shows about this much of a title. */
const TITLE_ROOM = 60;

/**
 * A market network's name with the towns it holds markets in: «Bondens marked
 * Trøndelag: Trondheim, Levanger og Steinkjer». People search for the town, and
 * the network is named after the region. The network's own town comes first,
 * then the others in the page's order, as many as fit (at most four), and
 * «m.fl.» when there are more. A name that has its own town already («Bondens
 * marked Oslo») is left as it is.
 */
export function networkNameWithTowns(name: string, ownTown: string, towns: string[]): string {
  const key = (s: string) => s.normalize("NFKC").toLowerCase().trim();
  const inName = (t: string) => ` ${key(name).replace(/[^\p{L}\p{N}]+/gu, " ")} `.includes(` ${key(t)} `);
  const all = [...new Map(towns.filter((t) => t && t.trim()).map((t) => [key(t), t.trim()])).values()];
  if (!all.length || (ownTown && inName(ownTown)) || all.some(inName)) return name;
  const own = all.find((t) => key(t) === key(ownTown || ""));
  const ordered = own ? [own, ...all.filter((t) => t !== own)] : all;
  const listed = (l: string[]) => (l.length < ordered.length ? `${l.join(", ")} m.fl.` : l.length < 2 ? l[0] : `${l.slice(0, -1).join(", ")} og ${l[l.length - 1]}`);
  for (let n = Math.min(4, ordered.length); n > 0; n--) {
    const title = `${name}: ${listed(ordered.slice(0, n))}`;
    if (title.length <= TITLE_ROOM) return title;
  }
  return name;
}
/** «ved St. Olavs plass», «ca. to timer»: a stop that ends no sentence. */
const SHORTENED = /(?:^|[\s(])(?:St|Mt|Dr|ca|kl|nr|inkl|evt|min|maks|bl\.a|f\.eks|dvs|approx|incl)\.$/i;

/**
 * A producer's longer text as a page description: whole sentences up to
 * `max` characters, or the first sentence cut at a word when it alone is longer.
 */
export function aboutAsMetaDescription(about: string, max = 200): string {
  const text = about.replace(/\s+/g, " ").trim();
  if (text.length <= max) return text;
  const head = text.slice(0, max);
  const end = Math.max(-1, ...[...head.matchAll(/[.!?] /g)].map((m) => m.index).filter((at) => !SHORTENED.test(head.slice(0, at + 1))));
  return end >= 60 ? head.slice(0, end + 1) : `${head.slice(0, head.lastIndexOf(" ")).replace(/[\s,;:–-]+$/, "")}…`;
}

// ─── dev-request 2026-10-27-produsentside-sted-dobbelt-i-navn-og-tekst ─────
// Producer names deliberately carry a « — Sted» suffix to tell same-named
// producers apart (dev-request 2026-09-03-rfb-korrigering-navn-sted-
// kategorier; the geocoder also reads it), so the NAME must not change. The
// sentence builders below, however, append « i {sted}» themselves, which gave
// «Tverås Gårdsmat — Malm i Malm» (~600 pages, 2026-10-27). This helper drops
// the place only where the sentence is about to add it again:
//   - the suffix after the LAST « — » / « – » (spaced dash) is compared,
//     normalised (NFKC, lower-case, inner whitespace collapsed);
//   - a trailing «(…)» qualifier is ignored only when one side lacks it
//     («Drøbak (Akershus)» matches «Drøbak»); when both sides carry one, the
//     qualifiers must be equal («Herøy (Nordland)» ≠ «Herøy (Møre og
//     Romsdal)»);
//   - the whole suffix is dropped when it equals cityName, or when the part
//     before one of its «,» / «/» / « i » separators does («Nes, Hedmark»,
//     «Kabelvåg/Lofoten» in Kabelvåg, «Husøy i Senja» in Husøy, «Mo i Rana,
//     Nordland» in Mo i Rana);
//   - otherwise, when the part after its LAST «,» / «/» / « i » separator
//     equals cityName, only that «{sep}{city}» tail is dropped and the rest is
//     kept, mirroring how the geocoder reads these suffixes
//     (agents-geocode-worker.ts placeSuffixCandidates): «— Svelvik, Drammen»
//     → «— Svelvik», «— Husøy i Senja» → «— Husøy», so the sentence reads
//     «… — Husøy i Senja»;
//   - anything else is left alone («— Gårdsis», «— Agder» in Arendal,
//     «— Fisketorget Bergen», «— Kafé og Bakeri, Telemark» in Sauherad): the
//     name is returned unchanged, so a name without a place suffix renders
//     byte-identically to before.
// The helper can only shorten the name; it never adds text.
// Used only where a sentence or title suffix adds the place; h1, JSON-LD
// `name`, slug and sitemap keep the full name.
function splitPlaceToken(s: string): { base: string; qualifier: string | null } {
  const norm = s.normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim();
  const q = /^(.*?)\s*\(([^()]*)\)$/.exec(norm);
  if (q && q[1]) return { base: q[1].trim(), qualifier: q[2].trim() };
  return { base: norm, qualifier: null };
}

function samePlace(a: string, b: string): boolean {
  const x = splitPlaceToken(a);
  const y = splitPlaceToken(b);
  if (!x.base || x.base !== y.base) return false;
  return x.qualifier === null || y.qualifier === null || x.qualifier === y.qualifier;
}

export function nameForPlaceSentence(name: string, cityName: string): string {
  if (!name || !cityName || !cityName.trim()) return name;
  const m = /^(.*\S)(\s+[—–]\s+)(\S.*)$/.exec(name);
  if (!m) return name;
  const base = m[1];
  const separator = m[2];
  const rawSuffix = m[3];
  if (samePlace(rawSuffix, cityName)) return base;
  const seps = [...rawSuffix.matchAll(/\s*[,/]\s*|\s+i\s+/g)];
  // Head rule: try the separators left-to-right; when everything before one
  // of them is the city («Mo i Rana, Nordland» in Mo i Rana, «Husøy i Senja»
  // in Husøy), the whole suffix goes.
  for (const sep of seps) {
    const at = sep.index ?? -1;
    if (at > 0 && samePlace(rawSuffix.slice(0, at), cityName)) return base;
  }
  // Tail rule: try the separators right-to-left; drop «{sep}{city}» only.
  for (let i = seps.length - 1; i >= 0; i--) {
    const sep = seps[i];
    const at = sep.index ?? -1;
    if (at <= 0) continue;
    const tail = rawSuffix.slice(at + sep[0].length);
    if (!samePlace(tail, cityName)) continue;
    const kept = rawSuffix.slice(0, at).trim();
    if (kept) return `${base}${separator}${kept}`;
  }
  return name;
}
