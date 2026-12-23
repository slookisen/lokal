/**
 * Clears the positions that searches left in the database before
 * utils/public-record.ts stopped writing them: the interaction log, the
 * conversations a structured query started, and the A2A tasks. The rest of
 * each row stays: the words, the filters, the time and the counts.
 *
 * Runs once, from initSchema (database/init.ts), inside one transaction. The
 * profiles' own positions are in other tables and are not touched.
 */
import type Database from "better-sqlite3";
import { withoutDistances, withoutPosition, withoutPositionText } from "../utils/public-record";

type Cells = Record<string, string | null>;

const cleanJson = (text: string | null): string | null => (text === null ? null : withoutPositionText(text));

/** A message quotes the query it was started by: once in its text, once in its metadata. */
function cleanMessage({ content, metadata }: Cells): Cells {
  let read: any;
  try { read = JSON.parse(metadata ?? ""); } catch { return { content, metadata }; }
  const asked = read?.queryText;
  if (typeof asked !== "string" || !asked) return { content, metadata: JSON.stringify(withoutPosition(read)) };
  const clean = withoutPositionText(asked);
  return { content: content === null ? null : content.split(asked).join(clean), metadata: JSON.stringify({ ...withoutPosition(read), queryText: clean }) };
}

/** A task whose question held a position also keeps an answer with the distances from it. */
function cleanTask({ params, result }: Cells): Cells {
  const asked = cleanJson(params);
  if (asked === params || result === null) return { params: asked, result };
  try { return { params: asked, result: JSON.stringify(withoutDistances(JSON.parse(result))) }; } catch { return { params: asked, result }; }
}

/** `look`: the columns that tell whether the row holds a position (default: all it cleans). */
const PLACES: Array<{ table: string; columns: string[]; look?: string[]; only?: string; clean: (row: Cells) => Cells }> = [
  { table: "interactions", columns: ["query", "metadata"], clean: (r) => ({ query: cleanJson(r.query), metadata: cleanJson(r.metadata) }) },
  { table: "conversations", columns: ["query_text"], clean: (r) => ({ query_text: cleanJson(r.query_text) }) },
  { table: "messages", columns: ["content", "metadata"], only: "sender_role = 'system'", clean: cleanMessage },
  { table: "tasks", columns: ["params", "result"], look: ["params"], clean: cleanTask },
];

/** The keys of utils/public-record.ts (POSITION_KEY), as they stand in JSON text. A row with one is read; whether it is changed is decided there. */
const KEYS = ['lat"', 'lng"', 'lon"', '"long"', 'itude"', '"geo"', '"coord', '"position"', '"cent', '"near"', '"lat_'];

/** How many rows were changed, per table. */
export function clearStoredPositions(db: Database.Database): Record<string, number> {
  const changed: Record<string, number> = {};
  db.transaction(() => {
    for (const { table, columns, look = columns, only, clean } of PLACES) {
      const some = look.flatMap((c) => KEYS.map((key) => `instr(${c}, '${key}')`)).join(" OR ");
      const rows = db.prepare(`SELECT rowid AS row, ${columns.join(", ")} FROM ${table} WHERE ${only ? `${only} AND ` : ""}(${some})`).all() as Array<Cells & { row: number }>;
      const write = db.prepare(`UPDATE ${table} SET ${columns.map((c) => `${c} = ?`).join(", ")} WHERE rowid = ?`);
      changed[table] = 0;
      for (const { row, ...cells } of rows) {
        const after = clean(cells as Cells);
        if (columns.every((c) => after[c] === (cells as Cells)[c])) continue;
        write.run(...columns.map((c) => after[c] ?? null), row);
        changed[table]++;
      }
    }
  })();
  return changed;
}
