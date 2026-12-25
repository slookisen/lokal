// Worker thread for src/services/offsite-backup.ts. Keeps the heavy SQLite work off the
// main thread (the event loop serves all traffic):
//   op "checkpoint": wal_checkpoint(PASSIVE) on the live DB file, once per "checkpoint"
//                   message until "stop", for the child process that reads the file
//                   (offsite-backup-stream.ts). PASSIVE never waits
//                   for readers or writers; the copying and its fsync happen here.
//   op "integrity": PRAGMA integrity_check on a restored temp copy. Not opened read-only:
//                   the copy may be in WAL mode without -shm/-wal files, and it is a
//                   throwaway file the caller deletes afterwards.
import { parentPort, workerData } from "worker_threads";
import Database from "better-sqlite3";
import { lowerCurrentThreadPriority } from "./thread-priority";

// Serverheng skive 6 (A2A dev-request 2026-10-08-serverheng-hovedtraad-oppstart-statistikk-
// samtaler): on one vCPU this thread competes with the main thread; the stall log showed request
// handlers slowing to 4–5 s during the 04:04Z backup and the 04:11Z restore test. A lower
// thread priority keeps request handling ahead (Linux nice is per thread).
lowerCurrentThreadPriority();

const { op, dbPath } = workerData as { op: "checkpoint" | "integrity"; dbPath: string };

/** One connection for all checkpoints of a backup: the child reads right after the answer. */
function serveCheckpoints(): void {
  const db = new Database(dbPath, { fileMustExist: true });
  parentPort!.on("message", (m: "checkpoint" | "stop") => {
    if (m === "stop") {
      db.close();
      parentPort!.close();
      return;
    }
    try {
      db.pragma("wal_checkpoint(PASSIVE)");
      parentPort!.postMessage({ ok: true });
    } catch (err) {
      parentPort!.postMessage({ ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  });
}

async function integrityCheck(): Promise<string[]> {
  const db = new Database(dbPath, { fileMustExist: true });
  try {
    const rows = db.pragma("integrity_check") as Array<{ integrity_check: string }>;
    return rows.map((r) => String(r.integrity_check));
  } finally {
    db.close();
  }
}

if (op === "checkpoint") serveCheckpoints();
else {
  integrityCheck().then(
    (result) => parentPort!.postMessage({ ok: true, result }),
    (err) => parentPort!.postMessage({ ok: false, error: err instanceof Error ? err.message : String(err) }),
  );
}
