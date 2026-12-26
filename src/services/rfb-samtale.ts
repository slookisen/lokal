/**
 * The conversation on Rett fra Bonden's new front page (A2A dev-request
 * 2026-12-22-rfb-nye-forsider-kjopere-og-produsenter, S2): today's question
 * from config/rfb-samtale-eksempler.ts and two real producers who answer it.
 *
 * The hits come from runSokSearch(), the search of /sok, within RADIUS_KM of
 * the place. Only producers whose product list names the goods count
 * (namesGoods(): stricter than the search, because the page says about named
 * producers that they have it; a bare category name, «Honning», is a guess), and dailySelection() picks today's two among
 * them, so nobody has a fixed place in the conversation. Nothing is stored and
 * no discovery counter is raised.
 *
 * It is shown as what an AI assistant answers, so a producer whose owner has
 * switched visibility.ai_assistants off is never in it, as in the answers the
 * assistants get for real.
 */
import { CONVERSATION_EXAMPLES, type ConversationExample } from "../config/rfb-samtale-eksempler";
import { getDb } from "../database/init";
import { debioSwitchOffAgentIds, publicFieldChoicesForMany } from "../owner-features/enforce";
import { getAgentKnowledgeSummary, isCategoryLabelProduct } from "../routes/mcp";
import { dailySelection, osloDayIndex } from "../routes/rfb-forside-v2";
import { showableProductName } from "../routes/rfb-webmcp";
import { activeVettedListableSql, isAsPublicView, notOwnerHiddenSql, ownerHiddenAgentIds } from "./agent-visibility";
import { translateProductName } from "../i18n/product-glossary";
import { VARER_EN, type SideLang } from "../routes/rfb-engelske-tekster";
import { knowledgeService } from "./knowledge-service";
import { producerPath } from "./rfb-kart";
import { runSokSearch } from "./rfb-sok-search";

export interface ConversationHit {
  id: string;
  name: string;
  path: string;
  place: string;
  /** Up to two of the producer's listed products that name the goods. */
  products: string[];
  /** Those of them that are in Norwegian, on a page that is not. */
  productsNb?: string[];
}

export interface DailyConversation {
  goods: string;
  place: string;
  lat: number;
  lng: number;
  /** «22. desember 2026», Norwegian time; «22 December 2026» on the English pages. */
  date: string;
  hits: ConversationHit[];
}

const RADIUS_KM = 100;
const HITS_SHOWN = 2;
const PRODUCTS_SHOWN = 2;
const MAX_AGE_MS = 5 * 60_000;

/** What stands before «ost» in words that are no cheese: (eple)most, (hverdags)kost, (lamme)rost, frost, post. The cheeses among them are named. */
const NO_CHEESE = /(?:(?<!kre|pri|bri)m|(?<!fers|mel|røy)k|(?<!kloste|skjø|peppe)r|^l|^t|h|p)$/iu;

/**
 * Does the product's name say it is the goods? One of its words is the goods, or ends with it: in Norwegian the last
 * part of a word says what the thing is, so «Lynghonning» is honey and «Honningkake» is not.
 */
export function namesGoods(product: string, goods: string): boolean {
  const words = product.matchAll(new RegExp(`(?<!\\p{L})(\\p{L}*)${goods}(?:en|er|et|ene)?(?!\\p{L})`, "giu"));
  return [...words].some(([, before]) => goods !== "ost" || !NO_CHEESE.test(before));
}

/** `turn`: how many times the question has come round. It moves the window, so everybody who fits has a turn. */
async function hitsFor(example: ConversationExample, turn: number): Promise<ConversationHit[]> {
  const sok = await runSokSearch({
    q: example.goods, coords: { lat: example.lat, lng: example.lng }, radiusKm: RADIUS_KM, heleNorge: false, trackDiscovery: false,
  });
  if (sok.geoDropped || (sok.appliedRadiusKm ?? Infinity) > RADIUS_KM || sok.unmatchedTerms?.length) return [];
  const choices = publicFieldChoicesForMany(sok.results.map((r: any) => r.agent.id));
  const notForAssistants = ownerHiddenAgentIds("ai_assistants");
  const hits: ConversationHit[] = [];
  for (const r of sok.results) {
    const agent = r.agent;
    if (notForAssistants.has(agent.id)) continue;
    const { products = [] } = getAgentKnowledgeSummary("samtale", agent.id, choices.get(agent.id));
    const shown = products.filter((p) => !isCategoryLabelProduct(p)).map(showableProductName).filter((name) => name && namesGoods(name, example.goods));
    if (!shown.length) continue;
    hits.push({
      id: agent.id, name: String(agent.name), path: producerPath(agent.name),
      place: agent.location?.city || agent.city || "", products: [...new Set(shown)].slice(0, PRODUCTS_SHOWN),
    });
  }
  return dailySelection(hits, turn, HITS_SHOWN);
}

let cached: { db: unknown; day: number; builtAt: number; answer: DailyConversation | null } | null = null;

/** Asked of the database itself, on every view: the lists have their own copies, and their own clocks. */
function stillListed(db: ReturnType<typeof getDb>, answer: DailyConversation | null): boolean {
  if (!answer) return true;
  const ids = answer.hits.map((h) => h.id);
  const row = db.prepare(`SELECT COUNT(*) AS n FROM agents WHERE id IN (${ids.map(() => "?").join(",")}) AND ${activeVettedListableSql()}${notOwnerHiddenSql("ai_assistants")}`).get(...ids) as { n: number };
  return row.n === ids.length;
}

const dateOf = (nowMs: number, locale: string): string =>
  new Intl.DateTimeFormat(locale, { timeZone: "Europe/Oslo", day: "numeric", month: "long", year: "numeric" }).format(new Date(nowMs));

/** The same conversation for a page in this language: the same question and the same producers. */
export async function conversationOfTheDayIn(lang: SideLang, nowMs: number = Date.now()): Promise<DailyConversation | null> {
  const c = await conversationOfTheDay(nowMs);
  if (!c || lang === "no") return c;
  const debioOff = debioSwitchOffAgentIds(c.hits.map((h) => h.id));
  return {
    ...c, goods: VARER_EN[c.goods] ?? c.goods, date: dateOf(nowMs, "en-GB"),
    hits: c.hits.map((h) => {
      // «Økologisk» is said in English of the approved ones only, as on the profile and the map's card.
      const organicAllowed = knowledgeService.getAgentInfo(h.id, { debioSwitchOff: debioOff.has(h.id) })?.agent?.debioVerified === true;
      const products = h.products.map((p) => translateProductName(p, lang, { organicAllowed }));
      return { ...h, path: producerPath(h.name, lang), products, productsNb: products.filter((p, n) => p === h.products[n]) };
    }),
  };
}

/** Today's conversation; null when no question has two producers who list the goods (a small catalogue). */
export async function conversationOfTheDay(nowMs: number = Date.now()): Promise<DailyConversation | null> {
  const db = getDb();
  const day = osloDayIndex(nowMs);
  const fresh = cached && cached.db === db && cached.day === day && nowMs >= cached.builtAt && nowMs - cached.builtAt < MAX_AGE_MS;
  // Somebody in it who has been hidden, paused or kept from the assistants since is gone from here at once, as from the lists.
  if (fresh && !isAsPublicView() && stillListed(db, cached!.answer)) return cached!.answer;

  // The whole round, starting one step further each day. A question shown a day early (`i`), because the day's own had
  // too few hits, takes the next producers, so tomorrow is not the same conversation again.
  const n = CONVERSATION_EXAMPLES.length;
  let answer: DailyConversation | null = null;
  for (let i = 0; i < n; i++) {
    const example = CONVERSATION_EXAMPLES[(day + i) % n];
    const hits = await hitsFor(example, Math.floor((day + i) / n) + i).catch((err) => {
      console.error("[samtale] a question was passed over:", err); // the page stands without it
      return [];
    });
    if (hits.length < HITS_SHOWN) continue;
    answer = { goods: example.goods, place: example.place, lat: example.lat, lng: example.lng, date: dateOf(nowMs, "nb-NO"), hits };
    break;
  }
  if (!isAsPublicView()) cached = { db, day, builtAt: nowMs, answer };
  return answer;
}

export function __resetConversationForTesting(): void {
  cached = null;
}
