/**
 * Clears what searches left in the database about where the asker was, before
 * utils/public-record.ts stopped writing it: the positions in the interaction
 * log, in the conversations a structured query started and in the A2A tasks,
 * and which producers matched such a search (they come nearest first). The
 * rest of each row stays: the words, the filters, the time and the counts.
 *
 * And the address hashes in the log and in the contact clicks up to and with 24
 * September 2026: they were made without the secret salt the privacy page
 * promises (services/analytics-service.ts, hashIP), and the clicks' session ids
 * held the whole browser string beside it. Nothing reads them.
 *
 * Runs once, from initSchema (database/init.ts), inside one transaction. The
 * profiles' own positions are in other tables and are not touched.
 */
import type Database from "better-sqlite3";
import { answerWithoutPlace, withoutPosition, withoutPositionText } from "../utils/public-record";

type Cells = Record<string, string | null>;

const cleanJson = (text: string | null): string | null => (text === null ? null : withoutPositionText(text));

function cleanSearch({ query, metadata, matched_agent_ids }: Cells): Cells {
  const clean = { query: cleanJson(query), metadata: cleanJson(metadata) };
  return { ...clean, matched_agent_ids: clean.query === query && clean.metadata === metadata ? matched_agent_ids : "[]" };
}

/** A message quotes the query it was started by: once in its text, once in its metadata. */
function cleanMessage({ content, metadata }: Cells): Cells {
  let asked: unknown;
  try { asked = JSON.parse(metadata ?? "")?.queryText; } catch { return { content, metadata }; }
  const quoted = typeof asked === "string" && asked !== "" && content !== null;
  return { content: quoted ? content.split(asked as string).join(withoutPositionText(asked as string)) : content, metadata: cleanJson(metadata) };
}

function cleanTask({ params, result }: Cells): Cells {
  const asked = cleanJson(params);
  if (asked === params || result === null) return { params: asked, result };
  try { return { params: asked, result: JSON.stringify(answerWithoutPlace(JSON.parse(result))) }; } catch { return { params: asked, result: null }; }
}

/** `look`: the columns that tell whether the row holds a position. */
const PLACES: Array<{ table: string; columns: string[]; look: string[]; only?: string; clean: (row: Cells) => Cells }> = [
  { table: "interactions", columns: ["query", "metadata", "matched_agent_ids"], look: ["query", "metadata"], clean: cleanSearch },
  { table: "conversations", columns: ["query_text"], look: ["query_text"], clean: (r) => ({ query_text: cleanJson(r.query_text) }) },
  { table: "messages", columns: ["content", "metadata"], look: ["metadata"], only: "sender_role = 'system'", clean: cleanMessage },
  { table: "tasks", columns: ["params", "result"], look: ["params"], clean: cleanTask },
];

/**
 * The ends of the keys in utils/public-record.ts (POSITION_KEY) before the quote
 * that closes them, escaped in a text inside the JSON. A row with one is read;
 * whether it is changed is decided there.
 */
const KEY = /(?:lat|lng|lon|long|itude|coords|coordinates|position|location|origin|cent(?:er|re)|near|point|geo|gps|bbox|bounds)\\?"/i;

/** How many rows were changed, per table. */
export function clearStoredPositions(db: Database.Database): Record<string, number> {
  const changed: Record<string, number> = {};
  db.function("has_position_key", (text: unknown) => (typeof text === "string" && KEY.test(text) ? 1 : 0));
  db.transaction(() => {
    for (const { table, columns, look, only, clean } of PLACES) {
      const some = look.map((c) => `has_position_key(${c})`).join(" OR ");
      // The ids first, then one row at a time: an answer can be long, and they are not all to be in memory at once.
      const ids = db.prepare(`SELECT rowid FROM ${table} WHERE ${only ? `${only} AND ` : ""}(${some})`).pluck().all() as number[];
      const read = db.prepare(`SELECT ${columns.join(", ")} FROM ${table} WHERE rowid = ?`);
      const write = db.prepare(`UPDATE ${table} SET ${columns.map((c) => `${c} = ?`).join(", ")} WHERE rowid = ?`);
      changed[table] = 0;
      for (const id of ids) {
        const cells = read.get(id) as Cells;
        const after = clean(cells);
        if (columns.every((c) => after[c] === cells[c])) continue;
        write.run(...columns.map((c) => after[c] ?? null), id);
        changed[table]++;
      }
    }
    const cleared = (table: string, column: string) => db.prepare(`UPDATE ${table} SET ${column} = NULL WHERE ${column} IS NOT NULL AND created_at < '2026-09-25'`).run().changes;
    changed.addressHashes = cleared("interactions", "ip_hash") + cleared("contact_clicks", "session_id");
  })();
  return changed;
}
