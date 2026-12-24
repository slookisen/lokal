// Which live DB files the offsite backup is reading right now (services/offsite-backup.ts).
// While it reads, a read transaction in a child process keeps the main DB file unchanged.
// `wal_checkpoint(TRUNCATE)` waits for such a reader, up to the busy timeout (5 s), and on the
// main thread that is a 5 s stop of all traffic. So every TRUNCATE in this process goes through
// truncateWal(), and VACUUM (which would write the whole DB to the WAL) is refused meanwhile.
import * as path from "path";

const reading = new Map<string, number>();

/** Marks a DB file as being read; returns the release function (safe to call twice). */
export function markDbBeingRead(dbPath: string): () => void {
  const key = path.resolve(dbPath);
  reading.set(key, (reading.get(key) ?? 0) + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const n = (reading.get(key) ?? 1) - 1;
    if (n > 0) reading.set(key, n);
    else reading.delete(key);
  };
}

export function isDbBeingRead(dbPath: string | undefined | null): boolean {
  return !!dbPath && reading.has(path.resolve(dbPath));
}

/** TRUNCATE checkpoint, or PASSIVE (never waits) while the offsite backup reads the file. */
export function truncateWal(db: { name: string; pragma: (sql: string) => unknown }): "truncate" | "passive" {
  const mode = isDbBeingRead(db.name) ? "passive" : "truncate";
  db.pragma(mode === "passive" ? "wal_checkpoint(PASSIVE)" : "wal_checkpoint(TRUNCATE)");
  return mode;
}

/** Throws while the offsite backup reads the file. Call before VACUUM. */
export function assertDbNotBeingRead(db: { name: string }): void {
  if (isDbBeingRead(db.name)) throw new Error("The offsite backup is reading this database; try again in a few minutes");
}
