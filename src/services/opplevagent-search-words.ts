/**
 * opplevagent-search-words.ts — other words for what a visitor asks for, for
 * the free-text search of Opplevagent (buildDiscoverWhere() in
 * experience-store.ts: the website, MCP, REST and A2A).
 *
 * The catalogue names one activity in many ways, in Norwegian or English:
 * «Husky Safari», «Hundekjøring», «Dog sledding». Measured 2026-12-28 on the
 * published experiences: «hundesledetur», «snøscooter», «trehytte» and
 * «akvarium» found none or one, although each has several. The texts of a
 * group are the same activity, not a wider one: salmon fishing is not every
 * fishing trip, and a cable car is no zipline. For AI assistants a title with
 * the visitor's own word comes first; the website only looks for these when
 * the visitor's own words give few hits (runOpplevagentSokTextSearch).
 *
 * Pure: no DB, no network.
 */

import { key as fold } from "./norway-fylke";

/** [the words a visitor may write, what to look for in the texts]. A leading space means the start of a word (« rib» is not «Caribbean»). */
const GROUPS: ReadonlyArray<readonly [words: string, texts: readonly string[]]> = [
  ["hundekjøring hundekjøringstur hundesledetur hundesledekjøring hundeslede hundespann husky huskytur huskysafari dog dogs sled sledding dogsledding dogsled",
    ["dog sled", "dogsled", "husky", "hundekjør", "hundeslede", "hundespann"]],
  ["hval hvaler hvalsafari hvaltur whale whales", ["whale", "hvalsafari", "hvaltur"]],
  ["nordlys nordlyset nordlysjakt nordlystur nordlyssafari aurora northern", ["aurora", "northern lights", "nordlys"]],
  ["lights", ["aurora", "nordlys"]],
  ["watching spotting", ["safari", "whale", "bird", "puffin"]],
  ["klatring klatre klatretur fjellklatring climbing climb", ["climb", "klatr"]],
  ["isklatring", ["isklatring", "ice climb"]],
  ["klatrepark klatreparken", ["climbing park", "klatrepark"]],
  ["kajakk kajak kajakktur padling padletur havpadling kayak kayaking paddling", ["kayak", "kajakk", " padl", "padling"]],
  ["kano kanotur kanopadling canoe canoeing", [" canoe", "kanotur", "kanopadling", " kano "]],
  ["badstue badstu badstuer sauna saunaer", ["sauna", "badstu"]],
  ["elg elgsafari moose elk", ["moose", " elg ", "elgsafari"]],
  ["ørnesafari ørn havørn sjøørn sjøørnsafari havørnsafari eagle eagles", ["eagle", "ørnesafari", "sjøørn", "havørn"]],
  ["fuglesafari fuglekikking fugletitting fugl fugler bird birds birdwatching birding", ["bird", "fuglesafari", "fugleliv", "puffin", "lundefugl", "lundesafari"]],
  ["lundefugl lunde puffin puffins", ["puffin", "lundefugl", "lundesafari"]],
  ["ridetur rideturer ridning hesteridning hestetur hest hester horse horses horseback riding", ["horse", " hest ", " hester", " ridetur", " rideskole", "hesterygg"]],
  ["brevandring bretur isbre isbreen isbrevandring blåis blåistur glacier glaciers", ["glacier", "brevandring", "breen", "blåis"]],
  ["skitur skiing skikjøring", ["skiing", " ski tour", " skitur", "skisenter", "langrenn", "cross-country", "alpinanlegg", "alpinsenter"]],
  ["slalåm slalom alpint skisenter skianlegg skiheis", ["alpin", "skisenter", " skianlegg", "downhill ski", "ski resort"]],
  ["langrenn", ["langrenn", "cross-country", "cross country"]],
  ["snøscooter snøscootertur snøscootersafari snøskuter snøskutertur scooter scootersafari snowmobile snowmobiles snowmobiling", ["snowmobil", "snøscooter", "snøskuter"]],
  ["truger truge trugetur snowshoe snowshoes snowshoeing", ["snowshoe", " truge"]],
  ["zipline zip ziplining", [" zip"]],
  ["taubane kabelbane gondol gondolbane", ["taubane", "cable car", "cableway", " gondol", "kabelbane"]],
  ["fallskjerm fallskjermhopp fallskjermhopping skydive skydiving tandemhopp", ["skydiv", "fallskjerm"]],
  ["vindtunnel", ["vindtunnel", "wind tunnel", "skydiv"]],
  ["fisketur fisketurer fisking fiske fishing", ["fishing trip", "fishing tour", "sea fishing", "ice fishing", "go fishing", "fisketur", "havfiske", "isfiske", "laksefiske", "fiskeguid", "fiskeopplevelse"]],
  ["havfiske", ["havfiske", "sea fishing", "fishing trip", "fishing tour", "go fishing", "fisketur", "fiskeopplevelse"]],
  ["laksefiske laksefisking", ["laksefiske", "salmon fishing"]],
  ["isfiske isfisking", ["isfiske", "ice fishing"]],
  ["dykking dykketur dykkekurs snorkling diving scuba snorkeling snorkelling", [" diving", " dykk", "snorkel", "snorkl"]],
  ["rib ribtur ribbåt ribsafari havrafting", [" rib"]],
  ["båttur båtturer båtturen boat boats", ["cruise", "boat t", "by boat", "båttur", " rib"]],
  ["fjordcruise fjordtur fjordsafari fjordsafarier", ["fjord cruise", "fjordcruise", "fjordtur", "fjord tour", "fjord safari", "fjordsafari"]],
  ["seiltur seiling seile seilbåt sailing sail", ["sailing", " seiltur", " seilbåt", " seile "]],
  ["sykkeltur sykkelturer sykling sykkel elsykkel bike biking bicycle cycling", [" sykkel", " sykl", "sykling", " bike", "fatbike", " cycling"]],
  ["fottur fotturer vandring vandretur fjelltur hike hikes hiking", [" hike", "hiking", "fottur", " vandr", "topptur", "fjelltur"]],
  ["topptur toppturer", ["topptur", "summit"]],
  ["trehytte trehytter tretopphytte treehouse treetop treetops", ["tree-top", "treetop", "tretopp", " trehytte", "treehouse"]],
  ["ishotell snøhotell igloo igloos iglo", ["igloo", " iglo", "snow hotel", "snowhotel", "snøhotell", "ishotell"]],
  ["grotte grotter grottetur cave caves", [" cave", " grotte"]],
  ["akvarium akvariet aquarium", ["aquarium", "akvari"]],
  ["dyrepark dyreparken dyrehage zoo", ["dyrepark", " zoo"]],
  ["fornøyelsespark tivoli amusement", ["amusement", "fornøyelsespark", "tivoli"]],
  ["krigsmuseum krigshistorie krigsminne krigsminner krig war", ["krigshistorie", "krigsmuseum", "krigsminne", "verdenskrig", " krigen", " war "]],
  ["gruve gruver gruvetur mine mines", ["gruve", " mine "]],
  ["fyr fyrtårn lighthouse", ["lighthouse", " fyr ", " fyret"]],
  ["stavkirke stavkirken stavkirker stave", ["stave church", "stavkirke"]],
  ["preikestolen pulpit", ["preikestolen", "pulpit rock"]],
  ["glamping", ["glamping", " dome", "igloo"]],
  ["rafting elverafting elvrafting raftingtur", ["rafting"]],
  ["ferrata", ["via ferrata"]],
  ["museum museer museums", ["museum"]],
  ["badeland vannpark waterpark", ["badeland", "water park", "vannpark"]],
  ["reinsdyr reindeer", ["reindeer", "reinsdyr", "reindrift"]],
  ["surfing surfekurs surfe surf", [" surf"]],
  ["gårdsbesøk gardsbesøk besøksgård", ["gårdsbesøk", "gardsbesøk", "besøksgård", "farm visit"]],
  ["cabin cabins hytte hytter", [" cabin", " hytte", " rorbu"]],
];

const byWord: ReadonlyMap<string, readonly string[]> = new Map(
  GROUPS.flatMap(([words, texts]) => words.split(" ").map((w) => [fold(w), texts] as const)));

const DRINK_WORDS: ReadonlyMap<string, string> = new Map(([
  ["øl", "ølsmaking ølprøving ølbrygging bryggerier bryggeriet bryggeribesøk bryggeriomvisning brewery breweries beer beers"],
  ["vin", "vinsmaking vingårder vingården vingårdsbesøk wine wines winery wineries vineyard vineyards"],
  ["sider", "sidersmaking siderprodusent siderprodusenter siderier siderhus cidery cideries"],
  ["destilleri", "destillerier destilleriet brenneri brennerier ginsmaking distillery distilleries spirits"],
  ["mjød", "mjødsmaking mjøderi mead"],
] as const).flatMap(([drink, words]) => words.split(" ").map((w) => [w, drink] as const)));

/** The drink in «ølsmaking» and «breweries», for drinkWordProducerTypes(); any other word is returned as it is. */
export function drinkWordIn(word: string): string {
  return DRINK_WORDS.get(word.toLocaleLowerCase("nb-NO")) ?? word;
}

/** Words that say who comes along, why, or nothing about what to do, besides the shared QUERY_STOPWORDS («familie», «aktiviteter»). */
export const COMPANY_WORDS: ReadonlySet<string> = new Set([
  "familieaktivitet", "familieaktiviteter", "familietur", "familieopplevelse", "familieopplevelser", "familievennlig", "familievennlige",
  "familieferie", "familieferien", "familieferier", "familieferiene",
  "utdrikningslag", "utdrikkingslag", "teambuilding", "vennetur", "venninnetur", "jentetur", "guttetur", "kjærestetur",
  "nærmeste", "nærmaste", "kva", "kvar", "gjere", "finst",
  "barneaktivitet", "barneaktiviteter", "barnevennlig", "barnevennlige",
]);

/** «kajakktur», «alpakkatur», «krabbesafari»: the activity is the first part. */
const TAILS = ["turer", "turen", "tur", "safarier", "safari"] as const;
const MIN_HEAD_LENGTH = 5;
/** Ends in «tur» without being one, or a tour whose first part says when, not what («vintertur» is not all of winter). */
const NO_TOURS: ReadonlySet<string> = new Set(["skulptur", "arkitektur", "litteratur", "temperatur", "struktur", "infrastruktur", "karikatur",
  "vintertur", "vinterturer", "sommertur", "sommerturer", "høsttur", "dagstur", "dagsturer", "helgetur", "helgeturer", "ukestur", "kveldstur"]);

/** Whether `word` is an activity this list knows («snowmobile» in «snowmobile safari»). */
export function isKnownActivityWord(word: string): boolean {
  return byWord.has(fold(word));
}

/** A known word of at most three letters stands at the start of a word: «rib» is in «tribunen», «elg» in «helg». */
export function isWholeWordStart(word: string): boolean {
  return word.length <= 3 && isKnownActivityWord(word);
}

/** What else to look for when a visitor writes `word`; also for the spelling without æ, ø and å («hundekjoring»). */
export function searchWordVariants(word: string): string[] {
  const lower = word.toLocaleLowerCase("nb-NO");
  const known = byWord.get(fold(lower));
  if (known) return [...known];
  if (NO_TOURS.has(lower)) return [];
  // Farm in bokmål and nynorsk: «gårdsutsalg» and «gardsutsal».
  if (/^g[åa]rds/.test(lower)) return [`${lower[1] === "å" ? "ga" : "gå"}${lower.slice(2)}`];
  const tail = TAILS.find((t) => lower.endsWith(t) && lower.length - t.length >= MIN_HEAD_LENGTH);
  if (!tail) return [];
  const head = lower.slice(0, -tail.length);
  return [head, ...(byWord.get(fold(head)) ?? [])];
}
