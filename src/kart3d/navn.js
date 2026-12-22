// Which farm the visitor meant, from the answer of GET /api/marketplace/find-match. The card opens by itself only when
// there is no doubt: another farm's card would look like theirs.

const plain = (name) => String(name).toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
/** Many are listed as «Name — place». */
const names = (name) => [plain(name), plain(String(name).split(" — ")[0])];

const CONTAINS = 85; // find-match gives this when the name holds what was written, also inside a longer word
const RESEMBLES = 60;
const SHOWN = 6;

/** Words that say what kind of place it is, not which one. */
const KIND = /^(går|gard|bruk|butikk|baker|fisker|ysteri|kloster|mat|marked|økologisk)/;
/** Begins some word of the name as a telling word of what was written does? find-match also counts «på» and «gården». */
const alike = (wanted, name) => {
  const begins = wanted.split(" ").filter((w) => w.length > 3 && !KIND.test(w)).map((w) => w.slice(0, 4));
  return plain(name).split(" ").some((w) => begins.includes(w.slice(0, 4)));
};

/** «Tesas eplegard» for «Tessas Eplegård»: rings over letters and doubled letters are easily left out. */
const loose = (words) => words.normalize("NFD").replace(/\p{M}/gu, "").replace(/(.)\1+/gu, "$1");
/** Is every word that was written a whole word of the name? «Ness gård» is not Nesseby, and «Berg» is not Bergan. */
const means = (wanted, name) => {
  const there = loose(plain(name)).split(" ");
  return loose(wanted).split(" ").every((w) => there.includes(w));
};

/**
 * { one, same } when the name is the same, or when there is a single hit and it holds the words that were written;
 * otherwise { list }, which may have one row, or none.
 */
export function choose(matches, written) {
  const wanted = plain(written);
  const same = matches.filter((m) => names(m.name).includes(wanted));
  if (same.length === 1) return { one: same[0], same: true, list: [] };
  const holds = matches.filter((m) => m.similarity >= CONTAINS);
  if (holds.length === 1 && !same.length && means(wanted, holds[0].name)) return { one: holds[0], same: false, list: [] };
  const list = same.length ? same : holds.length ? holds : matches.filter((m) => m.similarity >= RESEMBLES && alike(wanted, m.name));
  return { one: null, same: false, list: list.slice(0, SHOWN) };
}
