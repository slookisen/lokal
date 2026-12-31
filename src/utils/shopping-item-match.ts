/**
 * Shopping planner, slice S1: what a shopping-list line means, and whether a
 * product name is that item.
 *
 * productNameMatch() (utils/product-name-match.ts) compares letters: «smør»
 * finds «Smørkniv av einer», «egg» finds «Påskeegg - Flåklypa», and «gulrot»
 * does not find «gulrøtter». A plan that says «these two stops cover your
 * list» needs a stricter answer, so the everyday foods below are described
 * one by one: their word forms, the compounds that are something else
 * («surmelk» is not milk) and the forms a buyer may accept but must be told
 * about («Røkt laks» for «laks»).
 *
 * judgeItemName() gives
 * - "exact":   the item itself. Only this may count as covered in a plan;
 * - "variant": another form of it, shown as «spør produsenten»;
 * - null:      another product.
 *
 * What is never done here:
 * - a line with a negation, a zero or a reduced amount («melk uten laktose»,
 *   «glutenfritt brød») is not interpreted: `key` is null and the caller
 *   searches for the text as it stands (utils/search-claim-guard.ts);
 * - «økologisk» is a protected claim. It is never dropped: `organic` is set,
 *   and the caller must only accept a name that still carries the claim after
 *   publicAgentProductName() (Debio status);
 * - a word this module does not know («blå poteter») makes `key` null too,
 *   so an unknown wish is never quietly turned into a simpler one.
 *
 * Pure: no DB, no network. The answer keys are
 * tests/fixtures/shopping/item-match-*.json.
 */

import { norwegianTermsForEnglishProduct } from "../i18n/product-glossary";
import { hasProtectedSearchClaim, isPlainSearchText } from "./search-claim-guard";
import { productNameMatch } from "./product-name-match";
import { quantityIsNonZero, splitEdgeQuantity } from "./query-quantity";

export type ItemVerdict = "exact" | "variant" | null;

/** A shopping-list line longer than this is not interpreted (the callers cap free text as well). */
export const SHOPPING_LINE_MAX_LENGTH = 80;

interface ItemDef {
  /** Whole-word forms; the first is the item's name on a list. A compound may also end in one (see `deny`). */
  forms: readonly string[];
  /** Platform categories (search-enrich.ts) the item is sold under. */
  categories: readonly string[];
  /** Word endings that are another product although they end in a form («eplemost» for «ost»). */
  deny?: RegExp;
  /** Exceptions from `deny` («kremost»). */
  allow?: RegExp;
  /** Words that are another form of the item. */
  variant?: RegExp;
  /** Whole words that name another form of the item without holding one of its forms («karbonadedeig»). */
  also?: RegExp;
  /** Words that, next to the item, make it another product («Syrnet melk»). */
  notWith?: RegExp;
  /** Whole names that are another product («Frø og løk», «Eple & bringebær» — a juice). */
  notName?: RegExp;
  /** Words from VARIANT_WORD that are normal for this item («røkt» bacon). */
  normal?: RegExp;
  /** Fresh produce: a drink, jam or cake word anywhere before «med»/«av» makes it another product. */
  raw?: boolean;
  /** Text after the form that keeps the item («laksefilet»): exact, or variant when in `cutVariant`. */
  cut?: RegExp;
  cutVariant?: RegExp;
  /** The kind word whose brackets may name the item: «Fersk fisk (torsk, sei)» for «torsk». */
  family?: RegExp;
  /** Animal words for «Kjøtt fra lam», «Grytekjøtt av elg». */
  animal?: RegExp;
  /** SQL pre-filter stems, when the forms do not contain each other. */
  stems?: readonly string[];
}

const re = (words: string): RegExp => new RegExp(`(?:${words})$`, "u");

/** A name that starts with a fruit and «&», or a drink brand: a bottle, not berries. */
const BERRY_DRINK = /^(?:(?:eple|rips|sval-eple|sprudlende eple)\s?(?:&|\+|og)\s|anikonic)|\sgose(?:\s|$)/u;

const ITEMS: Readonly<Record<string, ItemDef>> = {
  egg: { forms: ["egg", "eggene"], categories: ["eggs"], deny: re("pålegg|vegg|påskeegg|vaktelegg|andeegg|gåseegg|sjokoladeegg|strutseegg"), notName: /(?:^|\s)eggen(?:\s|$)/u },
  melk: { forms: ["melk", "mjølk", "mælk"], categories: ["dairy"], raw: true,
    deny: re("(?:sur|kultur|geite?|sau[e]?|tjukk|tykk|kokos|havre|soya|mandel|setere?|smør|kjerne|rå)m[ej]ø?lk"), variant: /^rå(?:melk|mjølk)$/u, notWith: /^(?:syrnet|syrna|kondensert)$/u },
  smør: { forms: ["smør", "smøret"], categories: ["dairy"],
    deny: re("(?:lauk|løk|krydder|kropps|peanøtt|nøtte|kakao|eple|urte)smør"), variant: /^(?:røkt|røykt|kokt)$/u, normal: /^saltet$/u },
  fløte: { forms: ["fløte", "fløyte", "kremfløte", "matfløte"], categories: ["dairy"] },
  rømme: { forms: ["rømme"], categories: ["dairy"] },
  yoghurt: { forms: ["yoghurt", "yogurt", "jogurt"], categories: ["dairy"], variant: /^geite?(?:yoghurt|yogurt|jogurt)$/u },
  ost: { forms: ["ost", "oster", "osten", "ostene"], categories: ["dairy"],
    deny: re("(?:m|k|p|fr|r|t[oø]|hv)ost(?:er|en|ene)?"), allow: re("(?:krem|smøre|rømme|bruk|økt|bufar|for)ost(?:er|en|ene)?"), normal: /^(?:røkt|røykt)$/u },
  brunost: { forms: ["brunost", "mysost", "geitost", "geitmysost"], categories: ["dairy"],
    variant: /geitost(?:en)?$/u, notWith: /^(?:kvit|hvit|fersk|kvite|hvite)$/u, family: /ost$/u },
  syltetøy: { forms: ["syltetøy", "syltetøyer", "syltety"], categories: ["preserves"], normal: /^rørte?$/u },
  honning: { forms: ["honning"], categories: ["honey"], variant: /^(?:blåbær|bringebær|chili|ingefær)honning$/u },
  saft: { forms: ["saft", "safter"], categories: ["beverages"] },
  eplejuice: { forms: ["eplejuice", "eplemost", "eplesaft", "eplajuice", "eplesmost"], categories: ["beverages"], stems: ["eple", "epla"] },
  poteter: { forms: ["potet", "poteter", "potetene"], categories: ["vegetables"], raw: true, stems: ["potet"] },
  gulrøtter: { forms: ["gulrot", "gulrøtter", "gulerøtter", "gulerot", "gulrøttene"], categories: ["vegetables"], raw: true, stems: ["gulrot", "gulrøt", "gulerot", "gulerøt"] },
  løk: { forms: ["løk", "lauk", "løken"], categories: ["vegetables"], raw: true,
    deny: re("(?:ram[s]?|hvit|kvit|gress|gras|grill|purre|blomster)l(?:øk|auk)"), variant: /^(?:rødløk|rødlauk|sjalottløk|rød|vårløk)$/u, notWith: /^(?:syltet|syltede|grill)$/u, notName: /^frø(?:\s|$)/u, stems: ["løk", "lauk"] },
  hvitløk: { forms: ["hvitløk", "kvitløk", "kvitlauk"], categories: ["vegetables"], raw: true },
  kål: { forms: ["kål", "hodekål", "hvitkål", "kvitkål"], categories: ["vegetables"], raw: true,
    deny: re("(?:grønn|sur|blom|rosen|rød|kina|savoy|palme|fåri|får|s|knute)kål"), family: /kål$/u, stems: ["kål"], cutVariant: /^(?:vekster|vekstar)$/u },
  blomkål: { forms: ["blomkål"], categories: ["vegetables"], raw: true, variant: /^stilkblomkål$/u, family: /(?:kål|fioretto)$/u },
  brokkoli: { forms: ["brokkoli"], categories: ["vegetables"], raw: true, cutVariant: /^(?:ni)$/u, family: /kål$/u, stems: ["brokkoli", "brokkolini"] },
  tomater: { forms: ["tomat", "tomater", "tomatene"], categories: ["vegetables"], raw: true, deny: re("automat(?:er)?"), stems: ["tomat"] },
  agurk: { forms: ["agurk", "agurker"], categories: ["vegetables"], raw: true, deny: re("sylteagurk(?:er)?") },
  salat: { forms: ["salat", "salater"], categories: ["vegetables"], raw: true,
    deny: re("(?:egg|frukt|reke|vestkyst|potet|crabstick|waldorf|rødbet|pasta|skalldyr|tunfisk|kylling|italiensk|majones|tex-?mex|cole\\s?slaw)salat(?:er)?"), notWith: /^(?:majonesbaserte|italiensk)$/u, stems: ["salat"] },
  purre: { forms: ["purre", "purreløk"], categories: ["vegetables"], raw: true },
  squash: { forms: ["squash", "zucchini"], categories: ["vegetables"], raw: true },
  rødbeter: { forms: ["rødbeter", "rødbete", "beter", "bete", "raudbeter"], categories: ["vegetables"], raw: true, stems: ["bete"], deny: re("(?:sukker|for)beter?") },
  urter: { forms: ["urter", "kryddeurter", "krydderurter"], categories: ["herbs", "vegetables"], raw: true, deny: re("yogh?urt(?:er)?") },
  sopp: { forms: ["sopp", "kantarell", "kantareller", "sjampinjong"], categories: ["vegetables"], raw: true },
  epler: { forms: ["eple", "epler", "eplene"], categories: ["fruit"], raw: true, stems: ["eple"], deny: re("(?:is|lier|gran|stein|jord)epler?"), notName: /^(?:eple\s?(?:&|\+|og)\s|sval)/u },
  plommer: { forms: ["plomme", "plommer"], categories: ["fruit"], raw: true, stems: ["plomme"], deny: re("eggeplommer?"), variant: /^krydderplommer?$/u },
  jordbær: { forms: ["jordbær", "jordbæra", "jordbærene"], categories: ["fruit"], raw: true, notName: BERRY_DRINK, family: /^bær$/u },
  bringebær: { forms: ["bringebær", "bringebæra", "bringebærene"], categories: ["fruit"], raw: true, notName: BERRY_DRINK, family: /^bær$/u },
  blåbær: { forms: ["blåbær", "blåbæra", "blåbærene"], categories: ["fruit"], raw: true, notName: BERRY_DRINK, family: /^bær$/u },
  brød: { forms: ["brød", "brødet", "brau", "brødene"], categories: ["bakery"], stems: ["brød", "brau"],
    deny: re("(?:smør|flat|knekke|wiener|pølse|morgedals|rømme|pepper|sukker|skole|bi)br(?:ød|au)"), variant: /^(?:hamburger|burger)brød$|^glutenfri(?:tt|e)?$/u, normal: /^bakte?$/u, notWith: /^påsmurte?$/u },
  flatbrød: { forms: ["flatbrød", "flatbrau"], categories: ["bakery"], normal: /^bakt$/u },
  lefse: { forms: ["lefse", "lefser", "lefsa"], categories: ["bakery"], stems: ["lefse", "lefsa"], deny: re("fiskelefser?") },
  mel: { forms: ["mel", "mjøl"], categories: ["bakery"], deny: re("(?:him|kim|skim|kara|cara|ka|gam|kum|sem|trom|fiske)mel|kveitskimmel"), variant: /^(?:mandel|kokos|potet)mel$/u },
  kjøttdeig: { forms: ["kjøttdeig", "kjøtdeig", "kjøttdeigen"], categories: ["meat"], stems: ["deig"],
    deny: re("tacokjøttdeig"), variant: /^(?:hjorte?kjøttdeig|elgkjøttdeig|lammekjøttdeig|elg|lam|sau|geite?|kje|gris|svin|hjort|rein|vilt|keto)$/u,
    also: /^(?:karbonade|biff|elg|hjorte|lamme|rein|svine|vilt)deig$/u },
  kylling: { forms: ["kylling", "kyllinger"], categories: ["meat"], raw: true, cutVariant: /^(?:filet|filét|lår|bryst|vinger|lårfilet)(?:er)?$/u },
  lammekjøtt: { forms: ["lammekjøtt", "lam", "lammet", "lammeskrott"], categories: ["meat"], animal: /^(?:lam|lammet|sau)$/u, stems: ["lam", "sau", "får"],
    cutVariant: /^(?:me)?(?:lår|bog|kotelett|koteletter|steik|stek|filet|carre|skank|skanker|ribbe|nakke|gryte?kjøtt)$/u,
    also: /^(?:villsaukjøtt|sauekjøtt|fårekjøtt|fårikålkjøtt)$/u, variant: /^(?:kjøttdeig|mørbrad|stek|steik|bokna|spekelam)$/u, deny: re("islam|dielam") },
  elgkjøtt: { forms: ["elgkjøtt", "elg"], categories: ["meat"], animal: /^elg$/u, stems: ["elg"],
    variant: /^(?:indrefilet|ytrefilet|kjøttdeig|mørbrad)$/u, notWith: /^(?:chorizo|salami)$/u, cutVariant: /^(?:kjøtt)?(?:steik|stek|biff|biffer|filet|kotelett|koteletter|pakke|kasse|kjøttpakke)$/u, deny: re("helg|velg|belg") },
  ribbe: { forms: ["ribbe", "ribba"], categories: ["meat"], family: /^kjøtt$/u, stems: ["ribb"], cutVariant: /^(?:biter|bein)$/u, variant: /^(?:grillribbe|lammeribbe|geiteribbe|geit[e]?)$/u, deny: re("sauribbe") },
  skinke: { forms: ["skinke", "skinker", "skinka"], categories: ["meat"], stems: ["skink"], variant: /^(?:grill|speke|spekt)skinker?$/u, normal: /^kokt$/u },
  bacon: { forms: ["bacon"], categories: ["meat"], normal: /^(?:røkt|røykt|eldhusrøykt|tørrsaltet|saltet)$/u, cut: /^(?:stykke|stykker)$/u, cutVariant: /^(?:skalker|terninger)$/u, notWith: /(?:burger|burgere|pølse|pølser|grill)$/u },
  pølser: { forms: ["pølse", "pølser", "pølsen", "pølsene"], categories: ["meat"], stems: ["pølse"], variant: /(?:speke|morr|spikkji)pølser?$|^(?:speka|chorizo)$/u, deny: re("(?:blod|rulle)pølser?"), normal: /røkte?$|^kokte?$/u },
  laks: { forms: ["laks", "laksen", "villaks"], categories: ["fish"], raw: true, family: /laks$/u, cut: /^(?:e)?(?:filet|fileter|loin|loins|side|sider|skive|skiver)$/u,
    variant: /^(?:røke|røyke|røyka|røykte?|krydder|pepper|grav)laks$|^(?:røke|røyke)$/u, deny: re("flaks|slaks|seilaks") },
  ørret: { forms: ["ørret", "aure", "ørreten", "auren"], categories: ["fish"], raw: true, family: /(?:ørret|aure)$/u, cut: /^(?:filet|fileter)$/u, stems: ["ørret", "aure"], deny: re("sløret") },
  torsk: { forms: ["torsk", "torsken", "skrei"], categories: ["fish"], raw: true, family: /^(?:fisk|kvitfisk|hvitfisk)$/u, cut: /^(?:e)?(?:filet|fileter|file|filé|loins?|rygg)$/u, stems: ["torsk", "skrei"], deny: re("klippfisk") },
  reker: { forms: ["reke", "reker", "rekene"], categories: ["fish"], raw: true, stems: ["reke"], normal: /^(?:kokt|kokte|ferdigkokte)$/u, family: /^(?:helgepose|sjømat|skalldyr)$/u },
};

/** Other names a list may use for an item above. Everything in `forms` counts by itself. */
const ALIASES: Readonly<Record<string, string>> = {
  gårdsegg: "egg", gardsegg: "egg", helmelk: "melk", lettmelk: "melk", kumelk: "melk", gårdsmelk: "melk", gardsmjølk: "melk",
  meierismør: "smør", hvitost: "ost", gulost: "ost", nypoteter: "poteter", mandelpoteter: "poteter", "gul løk": "løk", kepaløk: "løk",
  storfekjøttdeig: "kjøttdeig", karbonadedeig: "kjøttdeig", lammelår: "lammekjøtt", fårikålkjøtt: "lammekjøtt",
  grillpølser: "pølser", grillpølse: "pølser", laksefilet: "laks", torskefilet: "torsk", kyllingfilet: "kylling", hvetemel: "mel",
  cherrytomater: "tomater", "syltetøy og gelé": "syltetøy",
};

/** The words a buyer adds that change the item: the product name must say the same. */
const REQUIREMENTS: ReadonlyArray<{ word: RegExp; name: RegExp }> = [
  { word: /^frittg[åa]ende?$/u, name: /frittg[åa]|utegående/u },
  { word: /^usalta?(?:et)?$/u, name: /usalt/u },
  { word: /^(?:røkt|røykt)$/u, name: /røkt|røykt|røke|røyk/u },
  { word: /^fersk[et]?$/u, name: /^(?!.*(?:røkt|røykt|røke|gravet|tørket|tørka|frosset|frossen|hermeti)).*$/u },
];
/** Words on a list that say nothing about the product. */
const LIST_FILLER = /^(?:en|et|ei|noen|nokre|norsk|norske|lokal|lokale|lokalt|kortreist|kortreiste|gode?|pakke|pakker|pose|poser|brett|glass|flaske|flasker|kartong|kartonger|boks|bokser|beger|bunt|bunter|ca)$/u;
const ORGANIC_WORD = /^økologiske?$/u;

export interface ShoppingItem {
  /** The line as given. */
  raw: string;
  /** The line without its quantity; `raw` trimmed when nothing was taken out. */
  product: string;
  /** The quantity as written («2 kg», «12»), or null. Shown to the buyer, never used to match. */
  quantity: string | null;
  /** The item this module knows, or null: search for `product` as it stands. */
  key: string | null;
  /** The buyer asked for organic: a name must carry the claim (see the module comment). */
  organic: boolean;
  /** What the name must also say («frittgående»). */
  requires: readonly RegExp[];
  /** Lower-case texts one of which every match contains (the SQL pre-filter). */
  stems: readonly string[];
}

const FORM_TO_KEY: ReadonlyMap<string, string> = (() => {
  const m = new Map<string, string>();
  // An item's own name wins over a form another item shares («geitost» is brunost here, «ost» is ost).
  for (const [key, def] of Object.entries(ITEMS)) for (const f of def.forms) if (!m.has(f)) m.set(f, key);
  for (const key of Object.keys(ITEMS)) m.set(key, key);
  for (const [alias, key] of Object.entries(ALIASES)) m.set(alias, key);
  return m;
})();

export function isKnownShoppingItem(key: string): boolean {
  return Object.prototype.hasOwnProperty.call(ITEMS, key);
}

export function shoppingItemCategories(key: string): readonly string[] {
  return isKnownShoppingItem(key) ? ITEMS[key]!.categories : [];
}

/** «poteter (2 kg)», «poteter: 2 kg», «2 x egg», «12 egg»: the quantity and the rest. */
function takeQuantity(line: string): { product: string; quantity: string | null } {
  const bracket = /^([^()]+)\(([^()]{1,20})\)$/u.exec(line);
  if (bracket) {
    const inner = splitEdgeQuantity(bracket[2]!.trim());
    const count = /^\d{1,4}$/u.test(bracket[2]!.trim());
    if ((inner.product === "" && inner.quantities.length === 1) || (count && Number(bracket[2]) > 0)) {
      return { product: bracket[1]!.trim(), quantity: bracket[2]!.trim() };
    }
    return { product: line, quantity: null };
  }
  const split = splitEdgeQuantity(line);
  if (split.quantities.length > 0) return { product: split.product, quantity: split.quantities.join(" + ") };
  const count = /^(\d{1,4}) ?(?:x |× ?)?(\p{L}.*)$/u.exec(line);
  if (count && quantityIsNonZero(count[1]!)) return { product: count[2]!.trim(), quantity: count[1]! };
  // «egg 12», «brød x 2»: a count at the end, only after a word known here («mel type 1» is left alone).
  const last = /^(\p{L}[\p{L} ]*?) (?:x ?)?(\d{1,4})$/u.exec(line);
  if (last && quantityIsNonZero(last[2]!) && FORM_TO_KEY.has(last[1]!.toLowerCase())) return { product: last[1]!, quantity: last[2]! };
  return { product: line, quantity: null };
}

/** Reads one shopping-list line. Never throws. */
export function readShoppingItem(text: string): ShoppingItem {
  const raw = String(text ?? "");
  const line = raw.normalize("NFC").replace(/^[\s\-–•*]+/u, "").replace(/\s+/gu, " ").trim();
  const unread = (product: string, quantity: string | null = null): ShoppingItem =>
    ({ raw, product, quantity, key: null, organic: false, requires: [], stems: [] });
  if (!line || line.length > SHOPPING_LINE_MAX_LENGTH || hasProtectedSearchClaim(raw)) return unread(line);
  const { product, quantity } = takeQuantity(line);
  if (!product || !isPlainSearchText(product)) return unread(line);

  const words = product.toLowerCase().split(" ");
  let organic = false;
  const requires: RegExp[] = [];
  const rest: string[] = [];
  for (const w of words) {
    if (ORGANIC_WORD.test(w)) { organic = true; continue; }
    const requirement = REQUIREMENTS.find((r) => r.word.test(w));
    if (requirement) { requires.push(requirement.name); continue; }
    if (words.length > 1 && LIST_FILLER.test(w)) continue;
    rest.push(w);
  }
  const wanted = rest.join(" ");
  let key = FORM_TO_KEY.get(wanted) ?? null;
  if (!key) {
    // An English line is read as the glossary's Norwegian word («eggs», «potatoes»).
    for (const no of norwegianTermsForEnglishProduct(wanted)) {
      key = FORM_TO_KEY.get(no.toLowerCase()) ?? null;
      if (key) break;
    }
  }
  if (!key) return unread(product, quantity);
  // «mandelpoteter» is potatoes, but only names that say so are what was asked for.
  if (ALIASES[wanted] && NARROW_ALIAS.has(wanted)) requires.push(new RegExp(NARROW_ALIAS.get(wanted)!, "u"));
  const def = ITEMS[key]!;
  return { raw, product, quantity, key, organic, requires, stems: def.stems ?? def.forms };
}

/** Aliases that ask for one kind only: the name must hold this text. */
const NARROW_ALIAS: ReadonlyMap<string, string> = new Map([
  ["mandelpoteter", "mandelpotet"], ["nypoteter", "nypotet"], ["lammelår", "lammelår"], ["karbonadedeig", "karbonade"],
  ["laksefilet", "laksefilet"], ["torskefilet", "torskefil"], ["kyllingfilet", "kyllingfilet"], ["grillpølser", "grillpølse"],
  ["grillpølse", "grillpølse"], ["cherrytomater", "cherrytomat"], ["hvetemel", "hvetemel|kveitemjøl"], ["lettmelk", "lettmelk"],
  ["hvitost", "hvitost|kvitost|hvit |kvit "], ["gulost", "gulost"],
]);

// ─── Product names ──────────────────────────────────────────────────────────

/** From here on a name describes the product, it does not name it: «Kryddersmør til fisk», «Egg fra Fana». */
const DESCRIPTION_START = /\s(?:m\/|m\.|u\/|(?:m|med|til|av|fra|frå|for|i|uten|utan|på|with|from)\s|[-–—]\s)/u;
/** A drink measure: «Eple 75 cl» is a bottle of juice. */
const VOLUME = /\d\s?(?:cl|ml|l|liter)(?![\p{L}])/u;
/** Words (or word endings) that name a processed product. */
const PROCESSED = re(
  "kaker?|sorbet|iskrem|softis|gårdsis|iskake|saft(?:er)?|juicer?|most|must|honning|pinne|røre|sider|cider|sirup|gel[eé]|geleer|geléer|syltetøy|marmelade|chutney|eddik|"
  + "suppe|saus|sauser|burger|burgere|burgar|burgeren|pesto|dressing|krydder|såpe|såper|kniv|kinne|krem|vin|mjød|øl|surøl|brennevin|akevitt|"
  + "drikk|brus|gløgg|sjokolade|graut|grøt|vaffel|vafler|boller?|chips|stuing|smekk|fruktsmekk|snipp|likør|gin|sprudlende|glede|passata|rømmegrøt|utstyr|pressing",
);
/** Words that make a name another form of the item it holds. */
const VARIANT_WORD = /(?:røkte?|røykte?|røket|røykt|marinerte?|marinert)$|^(?:røyke|røke|gravet|gravede|grava|spekt|tørket|tørka|tørkede|saltet|salta|lettsaltet|lettsalta|kokt|kokte|stekt|stekte|bakt|bakte|rørte|syltede|sursyltede|hermetisk|hermetiske|hermetiserte|selvplukk|sjølvplukk|sjølplukk|abonnement|sousvide|servering)$/u;
const SPICED = /(?:\s|\/)(?:chili|kakao|kanel|ingefær|gurkemeie|lakris|sitron|bringebær|blåbær|koriander)(?![\p{L}])/u;

const WORD = /[\p{L}\p{N}%]+/gu;
const LIST_SPLIT = /[,/&+]|\s(?:og|samt|and)\s/u;

interface ParsedName {
  /** The words that name the product, by list part: «Poteter, gulrot og løk» → three parts. */
  parts: string[][];
  /** What stands in the first brackets, by list part. */
  bracket: string[][];
  after: string;
  full: string;
}

function parseName(name: string): ParsedName {
  const full = name.normalize("NFC").toLowerCase().replace(/[®™©"«»]/gu, "").slice(0, 200).trim();
  const open = full.indexOf("(");
  const close = open >= 0 ? full.indexOf(")", open) : -1;
  const inner = open >= 0 ? full.slice(open + 1, close > open ? close : undefined) : "";
  const outside = (open >= 0 ? `${full.slice(0, open)} ${close > open ? full.slice(close + 1) : ""}` : full).trim();
  const cut = DESCRIPTION_START.exec(outside);
  const head = cut ? outside.slice(0, cut.index) : outside;
  const words = (s: string): string[][] => s.split(LIST_SPLIT).map((p) => p.match(WORD) ?? []).filter((p) => p.length > 0);
  return { parts: words(head), bracket: words(inner), after: cut ? outside.slice(cut.index) : "", full };
}

/** How one word stands to the item: the item, another form of it, another product, or nothing to do with it. */
function judgeWord(def: ItemDef, w: string): "exact" | "variant" | "other" | null {
  if (def.also?.test(w)) return "variant";
  if (def.variant?.test(w) && def.forms.some((f) => w.endsWith(f))) return "variant";
  if (def.deny?.test(w) && !def.allow?.test(w)) return "other";
  if (def.forms.includes(w)) return "exact";
  for (const f of def.forms) {
    if (w.length > f.length && w.endsWith(f)) return "exact";
    if (w.length > f.length && (w.startsWith(f) || w.includes(f))) {
      const tail = w.slice(w.indexOf(f) + f.length);
      if (/^(?:en|et|ene|ane)$/u.test(tail)) return "exact";
      if (def.cut?.test(tail)) return "exact";
      if (def.cutVariant?.test(tail)) return "variant";
    }
  }
  return def.forms.some((f) => w.includes(f)) ? "other" : null;
}

function judgePart(def: ItemDef, part: readonly string[]): ItemVerdict {
  if (def.notWith && part.some((w) => def.notWith!.test(w))) return null;
  let verdict: ItemVerdict = null;
  let at = -1;
  for (let i = 0; i < part.length; i++) {
    const v = judgeWord(def, part[i]!);
    if (v === "other") return null;
    if (v && (verdict === null || v === "variant")) { verdict = v; at = i; }
  }
  if (verdict === null) return null;
  // «Brunost iskake», «Smørlilja ost»: a later word that names a processed product is the product.
  if (part.slice(at + 1).some((w) => PROCESSED.test(w) && judgeWord(def, w) === null)) return null;
  const changed = part.some((w, i) => i !== at && !def.normal?.test(w) && (VARIANT_WORD.test(w) || !!def.variant?.test(w)));
  return changed ? "variant" : verdict;
}

const best = (a: ItemVerdict, b: ItemVerdict): ItemVerdict => (a === "exact" || b === "exact" ? "exact" : a ?? b);

/**
 * Is `productName` the item `key`? `categories` are the platform categories
 * the row is filed under, when known: a compound this module has never seen
 * («Sunnmørsegg») is only believed when they do not say otherwise.
 */
export function judgeItemName(key: string, productName: string, categories: readonly string[] = []): ItemVerdict {
  if (!isKnownShoppingItem(key)) return null;
  const def = ITEMS[key]!;
  const n = parseName(productName);
  if (def.notName?.test(n.full)) return null;
  if (n.parts.length === 0) return null;
  const headWords = n.parts.flat();
  if (def.raw) {
    if (VOLUME.test(n.full) && key !== "melk") return null;
    if (headWords.some((w) => PROCESSED.test(w) && judgeWord(def, w) !== "exact")) return null;
    if (n.bracket.flat().some((w) => /^(?:brus|juice|saft|most|vin|servering)$/u.test(w))) return null;
  }
  let verdict: ItemVerdict = null;
  for (const part of n.parts) verdict = best(verdict, judgePart(def, part));

  const lastHead = n.parts[n.parts.length - 1]!.slice(-1)[0]!;
  if (verdict === null && def.family?.test(lastHead) && !headWords.some((w) => judgeWord(def, w) === "other" && !def.family!.test(w))) {
    for (const part of n.bracket) verdict = best(verdict, judgePart(def, part));
    if (verdict === "exact" && /^(?:helgepose)$/u.test(lastHead)) verdict = "variant";
  }
  if (verdict === null && def.animal && n.parts.length === 1) {
    const from = /^\s(?:av|fra|frå)\s(?:norsk\s)?(\p{L}+)$/u.exec(n.after);
    if (from && def.animal.test(from[1]!)) {
      if (/^(?:kjøtt|grytekjøtt|gryte|kjøttstykker)$/u.test(lastHead)) verdict = "exact";
      else if (/(?:filet|steik|stek|biff|kotelett|koteletter)$/u.test(lastHead)) verdict = "variant";
    }
  }
  if (verdict === null) return null;

  if (key === "brunost" && verdict === "variant" && /(?:^|[\s(])brun\s/u.test(n.full)) verdict = "exact";
  if (key === "kjøttdeig" && /\s(?:av|fra|frå)\s(?:gris|svin|lam|sau|geit|kje|elg|hjort|rein)/u.test(n.after)) verdict = "variant";
  if (verdict === "exact" && n.bracket.length === 1 && n.bracket[0]!.some((w) => VARIANT_WORD.test(w) && !def.normal?.test(w))) verdict = "variant";
  if (verdict === "exact" && (/abonnement|selvplukk|sjølvplukk/u.test(n.full))) verdict = "variant";
  if (verdict === "exact" && (key === "honning" || key === "eplejuice") && SPICED.test(` ${n.full}`)) verdict = "variant";
  if (verdict === "exact" && /^\s(?:i\solje|til\sbakst)/u.test(n.after)) verdict = "variant";
  if (verdict === "exact" && categories.length > 0 && !categories.some((c) => def.categories.includes(c))) {
    // A whole word is the item whatever the row is filed under; a compound is not.
    if (!headWords.some((w) => def.forms.includes(w))) return null;
  }
  return verdict;
}

/**
 * judgeItemName() for a list line: also what the buyer asked for beyond the
 * item («frittgående», «fersk»). The organic claim is the caller's to check,
 * on the public product name (see the module comment).
 */
export function judgeShoppingItem(item: ShoppingItem, productName: string, categories: readonly string[] = []): ItemVerdict {
  if (!item.key) return null;
  const verdict = judgeItemName(item.key, productName, categories);
  if (!verdict || item.requires.length === 0) return verdict;
  const name = productName.normalize("NFC").toLowerCase();
  if (!item.requires.every((r) => r.test(name))) return null;
  // What made it a variant is what was asked for («røkt laks», «lammelår»).
  return "exact";
}

/**
 * An item this module does not know («reddik», «melk uten laktose»), against a
 * product name: "exact" only when the name, or one part of a list in it, is
 * the wanted text itself; a name that merely holds it as a word is "variant",
 * so the buyer is asked. Nothing is taken out of the wanted text first.
 */
export function judgeUnknownItem(wanted: string, productName: string): ItemVerdict {
  const want = (wanted.normalize("NFC").toLowerCase().match(WORD) ?? []).join(" ");
  if (!want) return null;
  const full = productName.normalize("NFC").toLowerCase().slice(0, 200);
  if ((full.match(WORD) ?? []).join(" ") === want) return "exact";
  if (!hasProtectedSearchClaim(wanted) && parseName(productName).parts.some((p) => p.join(" ") === want)) return "exact";
  return productNameMatch(full, wanted) >= 2 ? "variant" : null;
}
