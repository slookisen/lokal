/**
 * What the open pages and streams may show of a search or a conversation.
 *
 * A search can carry the position of the person who asks («Nær meg», an AI
 * assistant's lat/lng), and a conversation's opening message keeps the
 * asker's browser string for our own traffic classes. /api/interactions,
 * /api/live, /api/conversations, the AG-UI streams and tasks/get are open to
 * everyone, so neither belongs there, nor an e-mail address or a phone number
 * the asker wrote.
 *
 * Two uses:
 *  - when a search is stored: withoutPosition / withoutPositionText, so no
 *    position is written to the log;
 *  - when a row is shown: publicInteraction / publicMessage /
 *    publicConversation / publicTask, which also cover rows stored before.
 *
 * A producer's own position is public and lives in the profile, never in
 * these records' metadata.
 */
import { redactPII } from "./pii-redact";

const POSITION_KEY = /^(?:lat|lng|lon|long|latitude|longitude|coords|coordinates|position|geo)$/i;

const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);

/** Keys that hold a number, a list of numbers, or an object: `position: "daglig leder"` is not a place on the map. */
const holdsPosition = (key: string, value: unknown): boolean =>
  POSITION_KEY.test(key) && (typeof value === "number" || (typeof value === "string" && /^\s*-?\d+(?:[.,]\d+)?/.test(value)) || (!!value && typeof value === "object"));

/** `value` without any position, at every depth. An object with nothing else in it goes with it. The same value when there is none. */
export function withoutPosition<T>(value: T): T {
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

/** A text the asker wrote, as everyone may read it. */
export const publicText = (text: string): string => redactPII(withoutPositionText(text));

/** Every text in `value`, as everyone may read it, and no position. */
function publicValue<T>(value: T): T {
  if (typeof value === "string") return publicText(value) as T;
  if (Array.isArray(value)) return value.map((item) => publicValue(item)) as T;
  if (!isObject(value)) return value;
  return Object.fromEntries(Object.entries(value).map(([key, held]) => [key, publicValue(held)])) as T;
}

type Row = Record<string, any>;

/** A row of the interaction log, as everyone may read it. */
export function publicInteraction<T extends Row>(row: T): T {
  const shown: Row = { ...row, metadata: withoutPosition(row.metadata) };
  if (typeof row.query === "string") shown.query = publicText(row.query);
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

/** An A2A task, as anyone with its id may read it: `params` is what the asker sent; the result is our own answer. */
export function publicTask<T extends Row | null>(task: T): T {
  if (!task || !("params" in task) || !task.params) return task;
  return { ...task, params: publicValue(withoutPosition(task.params)) } as T;
}
