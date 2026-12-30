// The words around a map search. The sentences themselves come from the page (its #v3-tekst); this only fills them in.

// The page's language: how it writes numbers, and where its other pages are. (No page at all in the tests.)
const english = globalThis.document?.documentElement.lang === "en";
export const number = (n) => Number(n).toLocaleString(english ? "en-GB" : "nb-NO");
export const home = english ? "/en" : "";

/** «{n} treff på {vare}» with the values set in. */
export const fill = (text, values) => text.replace(/\{(\w+)\}/g, (all, key) => (key in values ? String(values[key]) : all));

const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const END = "(?![\\p{L}\\p{N}])";
const START = "(?<![\\p{L}\\p{N}])";
const TIDY = /^[\s,.;:–-]+|[\s,.;:–?!-]+$/g;
const NEAR_ME = new RegExp(`${START}(?:i nærheten(?: av meg)?|nær(?:t)? meg|rundt meg|her|(?:near|around) me|nearby)${END}`, "giu");

/** What was asked for in a search, without the place: «egg og grønnsaker nær Hamar» in Hamar is «egg og grønnsaker». */
export function goodsIn(query, place) {
  let q = query.trim();
  if (place) {
    const names = [place, ...place.split(/[,(]/)].map((s) => s.trim()).filter(Boolean).sort((a, b) => b.length - a.length);
    const preposition = "(?:(?:i|på|ved|nær|rundt|omkring|in|near|around|i nærheten av)\\s+)?";
    q = q.replace(new RegExp(`${START}${preposition}(?:${names.map(escape).join("|")})${END}`, "giu"), " ")
      .replace(new RegExp(`${START}${preposition}\\d{4}${END}`, "giu"), " ");
  }
  return q.replace(NEAR_ME, " ").replace(/\s+/g, " ").replace(TIDY, "");
}

/** The sentence over the hits. `T`: the page's texts. `near`: the search used the visitor's own position. */
export function sentenceFor(answer, T, { near = false } = {}) {
  const place = near ? T.deg : answer.place?.name;
  if (answer.outside_norway) return fill(T.utenforNorge, { sted: answer.outside_norway });
  if (answer.unmatched_terms.length) return fill(T.ingenVare, { ord: answer.unmatched_terms.join(" ") });
  if (answer.needs_position) return T.trengerPosisjon;
  if (!answer.count) return fill(T.ingenResultater, { ord: answer.query || T.deg });
  const n = `${answer.total}${answer.total_is_minimum ? "+" : ""}`;
  const vare = goodsIn(answer.query, answer.place?.name);
  if (place && answer.radius_km) return fill(vare ? T.K3 : T.K3_uten_vare, { n, vare, km: answer.radius_km, sted: place });
  if (place && answer.widened) return fill(T.K21, { sted: place });
  // A fylke or a part of the country has no radius: «13 treff på honning i Vestfold.»
  if (place) return fill(T.K3_uten_sted, { n, vare: answer.query.replace(TIDY, "") });
  return fill(T.K3_uten_sted, { n, vare: vare || answer.query });
}
