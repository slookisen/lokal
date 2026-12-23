/**
 * What the open pages and streams may show of a search or a conversation.
 *
 * A search can carry the position of the person who asks («Nær meg», an AI
 * assistant's lat/lng), and a conversation's opening message keeps the
 * asker's browser string for our own traffic classes. /api/interactions,
 * /api/live, /api/conversations, the AG-UI streams and tasks/get are open to
 * everyone, so neither belongs there, nor an e-mail address or a phone number
 * the asker wrote. Nor do the producers a search near a position matched: they
 * come nearest first, and that order alone gives the place back.
 *
 * Two uses:
 *  - when a search is stored: withoutPosition / withoutPositionText /
 *    withoutAskersPlace, so no position is written to the log;
 *  - when a row is shown: publicInteraction / publicMessage /
 *    publicConversation / publicTask, which also cover rows stored before.
 *
 * A producer's own position is public and lives in the profile, never in
 * these records' metadata.
 */
import { redactPII } from "./pii-redact";

const POSITION_KEY = /^(?:(?:user_?|my_?)?(?:lat|lng|lon|long|latitude|longitude|position|location)|lat_?(?:lng|lon|long)|coords|coordinates|origin|center|centre|near|point|geo|gps|bbox|bounds)$/i;
/** A number as text, or two of them. Every repeat has a limit: the asker decides how long the text is. */
const NUMBERS_ONLY = /^\s{0,3}-?\d{1,4}(?:[.,]\d{1,20})?(?:\s{0,3}[,; ]\s{0,3}-?\d{1,4}(?:\.\d{1,20})?)?\s{0,3}$/;
/** «60.7912, 11.0634» in a sentence: a latitude and a longitude in Norway, with three decimals or more. */
const TYPED_POSITION = /(?<![\d.,])(?:5[7-9]|6\d|7[01])[.,]\d{3,15}[^\d\n]{1,12}(?:[4-9]|[12]\d|3[01])[.,]\d{3,15}(?!\d)/g;

const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);

/**
 * A number, or a list or an object with nothing but numbers in it. Not deeper
 * than `levels` (a box is a list of points): withoutPosition asks again at every
 * level, so without an end the work would be the size times the depth.
 */
const onlyNumbers = (value: unknown, levels = 4): boolean => {
  if (typeof value === "number") return true;
  if (typeof value === "string") return NUMBERS_ONLY.test(value);
  const held = levels > 0 && value && typeof value === "object" ? Object.values(value) : [];
  return held.length > 0 && held.every((item) => onlyNumbers(item, levels - 1));
};

/** `position: "daglig leder"` and `near: "Voss"` are no place on the map. */
const holdsPosition = (key: string, value: unknown): boolean => POSITION_KEY.test(key) && onlyNumbers(value);

/** `value` without any position, at every depth. An object with nothing else in it goes with it. The same value when there is none. */
export function withoutPosition<T>(value: T): T {
  if (typeof value === "string") return withoutPositionText(value) as T;
  if (Array.isArray(value)) {
    const items = value.map((item) => withoutPosition(item));
    return (items.some((item, i) => item !== value[i]) ? items : value) as T;
  }
  if (!isObject(value)) return value;
  let changed = false;
  const kept: Record<string, unknown> = {};
  for (const [key, held] of Object.entries(value)) {
    if (holdsPosition(key, held)) { changed = true; continue; }
    const clean = withoutPosition(held);
    if (clean !== held) {
      changed = true;
      if (isObject(clean) && Object.keys(clean).length === 0) continue;
    }
    kept[key] = clean;
  }
  return (changed ? kept : value) as T;
}

/** A structured query is kept as its JSON text: that text without the position. Any other text as it is. */
export function withoutPositionText<T extends string | null | undefined>(text: T): T {
  if (typeof text !== "string" || !/^\s*[{[]/.test(text)) return text;
  try {
    const read: unknown = JSON.parse(text);
    const clean = withoutPosition(read);
    return (clean === read ? text : JSON.stringify(clean)) as T;
  } catch {
    // Cut or broken JSON: the numbers after a position's key.
    return text.replace(/("(?:lat|lng|lon|long|latitude|longitude)"\s*:\s*"?)-?\d+(?:\.\d+)?/gi, "$1…") as T;
  }
}

/** A log row without the asker's position, or the place's when the search named one. Then only the number of producers that matched stays (`resultCount`). */
export function withoutAskersPlace<T extends { query?: any; metadata?: any; matchedAgentIds?: string[] }>(row: T): T {
  const query = withoutPositionText(row.query);
  const metadata = withoutPosition(row.metadata);
  return query === row.query && metadata === row.metadata ? row : { ...row, query, metadata, matchedAgentIds: [] };
}

/** A text the asker wrote, as everyone may read it. */
export const publicText = (text: string): string => redactPII(withoutPositionText(text).replace(TYPED_POSITION, "[skjult posisjon]"));

/** Every text in `value`, as everyone may read it. */
function publicValue<T>(value: T): T {
  if (typeof value === "string") return publicText(value) as T;
  if (Array.isArray(value)) return value.map((item) => publicValue(item)) as T;
  if (!isObject(value)) return value;
  return Object.fromEntries(Object.entries(value).map(([key, held]) => [key, publicValue(held)])) as T;
}

type Row = Record<string, any>;

/** The keys of a log row's metadata that hold what the asker sent. The others are ours, ids among them. */
const ASKED_KEYS = ["parsed", "parsedQuery", "query"];

/** A row of the interaction log, as everyone may read it. */
export function publicInteraction<T extends Row>(row: T): T {
  const shown: Row = { ...withoutAskersPlace(row) };
  if (typeof shown.query === "string") shown.query = publicText(shown.query);
  if (isObject(shown.metadata)) shown.metadata = Object.fromEntries(Object.entries(shown.metadata).map(([key, held]) => [key, ASKED_KEYS.includes(key) ? publicValue(held) : held]));
  return shown as T;
}

/** The asker's browser string: kept on the opening message for our own traffic classes, and nobody else's business. */
const BROWSER_KEY = "ua";

/**
 * A message, as everyone may read it. A seller message is the producer's own,
 * and only its e-mail line follows a rule (services/conversation-email-guard.ts).
 */
export function publicMessage<T extends Row>(message: T): T {
  if (!message || (message.senderRole !== "buyer" && message.senderRole !== "system")) return message;
  const shown: Row = { ...message };
  if (typeof message.content === "string") {
    // The opening message quotes the search: a structured one with its position.
    const asked = message.metadata?.queryText;
    const said = typeof asked === "string" && asked ? message.content.split(asked).join(withoutPositionText(asked)) : message.content;
    shown.content = publicText(said);
  }
  if (isObject(message.metadata)) {
    const metadata = withoutPosition(Object.fromEntries(Object.entries(message.metadata).filter(([key]) => key !== BROWSER_KEY)));
    if (typeof metadata.queryText === "string") metadata.queryText = publicText(metadata.queryText);
    shown.metadata = metadata;
  }
  return shown as T;
}

/** A conversation with its messages, as everyone may read it. */
export function publicConversation<T extends Row>(conversation: T): T {
  if (!conversation || typeof conversation !== "object") return conversation;
  const shown: Row = { ...conversation };
  if (typeof conversation.queryText === "string") shown.queryText = publicText(conversation.queryText);
  if (Array.isArray(conversation.messages)) shown.messages = conversation.messages.map((message: Row) => publicMessage(message));
  return shown as T;
}

/** Our answer to a search near a position, as it is kept: how many producers, not which. The asker got them all in the reply. */
export const answerWithoutPlace = (result: Row): Row => { const { agents: _agents, ...rest } = result; return rest; };

/** An A2A task, as anyone with its id may read it: how it went and our answer, not what the asker sent (`params`). */
export function publicTask<T extends Row | null>(task: T): T {
  if (!task || !("params" in task)) return task;
  const { params, ...shown } = task as Row;
  if (isObject(shown.result) && withoutPosition(params) !== params) shown.result = answerWithoutPlace(shown.result);
  return shown as T;
}
