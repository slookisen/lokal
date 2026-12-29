// Child process for src/services/offsite-backup.ts: writes a gzip of a live SQLite DB file
// without a raw copy on the volume (A2A dev-request 2026-12-24-rfb-offsite-backup-uten-mellomkopi).
//
// How a plain read of the main file gives a consistent snapshot (WAL mode):
//   1. BEGIN + a read: this connection holds a read mark in the WAL index.
//   2. If the WHOLE WAL is in the main file at that moment (nBackfill == mxFrame), the main file
//      IS the snapshot, and it stays byte for byte the same until this transaction ends: a
//      checkpoint may not copy frames past a live reader's mark. Other connections keep writing;
//      their frames go to the WAL. (https://www.sqlite.org/wal.html 2.2, walformat.html 2.)
//      "nBackfill has reached our own snapshot" is NOT enough: a checkpoint skips a page whose
//      newest frame is past the reader's mark, also when an older frame of that page belongs to
//      the snapshot, and still moves nBackfill up. Copies made on that weaker rule were corrupt
//      (integrity_check, 8 of 8, 2026-12-24).
//   3. Step 2 is proved, not assumed: lockSnapshot() reads mxFrame and nBackfill from the WAL
//      index. Not proved -> roll back, checkpoint, try again; after lockTimeoutMs the job fails.
//      Nothing is written before that. The checkpoint itself is run by the parent (a worker
//      thread there): this connection is read-only.
// A second, independent check: size and mtime of the main file must be the same after the last
// byte as before the first one.
//
// Why a separate process and not a worker thread: POSIX locks belong to the process. Closing any
// descriptor of a file drops all of the process' locks on it, SQLite's included. The raw reads
// below would do that to the server's own connections. For the same reason the descriptors here
// are closed only after the transaction has ended.
// Why read-only: the last connection to close a WAL database deletes the -wal file. A read-only
// connection can never do that, whatever state the other process' locks are in.
import * as fs from "fs";
import * as zlib from "zlib";
import { promisify } from "util";
import { pipeline } from "stream/promises";
import Database from "better-sqlite3";
import { lowerCurrentThreadPriority } from "./thread-priority";
import { ByteCapTransform, FlushingFileWriter, RateLimitTransform } from "./offsite-streams";

export interface StreamJob {
  dbPath: string;
  gzPath: string;
  /** The gzip file fails past this size. null = no limit known. */
  maxGzBytes: number | null;
  /** Read pacing in bytes/s; 0 = off. */
  ioBytesPerSec: number;
  /** The job stops when the -wal file has grown by more than this while the snapshot is held. */
  walGrowthMaxBytes: number;
  /** Give up when the snapshot cannot be proved within this time. */
  lockTimeoutMs: number;
}

export type ChildMessage =
  | { type: "checkpoint" }
  | { type: "locked"; dbBytes: number; lockMs: number }
  | { type: "done"; dbBytes: number }
  | { type: "error"; error: string };

export type ParentMessage = { type: "start"; job: StreamJob } | { type: "checkpointed" };

export interface WalIndexState {
  mxFrame: number;
  nBackfill: number;
  salt: string;
}

/**
 * The fields of the WAL-index header this job needs (walformat.html, "The WAL-Index File
 * Format"; native byte order). null when the two header copies differ (a commit is in progress)
 * or the header is not initialised.
 */
export function parseWalIndex(buf: Buffer): WalIndexState | null {
  if (buf.length < 100 || !buf.subarray(0, 48).equals(buf.subarray(48, 96))) return null;
  const u32 = (off: number) => new Uint32Array(new Uint8Array(buf.subarray(off, off + 4)).buffer)[0];
  if (u32(0) !== 3007000 || buf[12] === 0) return null;
  return { mxFrame: u32(16), nBackfill: u32(96), salt: buf.subarray(32, 40).toString("hex") };
}

/**
 * True when the main file holds exactly the snapshot of the read transaction that was open during
 * both reads, `a` before `b`. The WAL only grows within one generation (salt), so nBackfill at `a`
 * equal to mxFrame at the later `b` means that nothing was missing from the main file at `a`.
 */
export function snapshotIsInMainFile(a: WalIndexState | null, b: WalIndexState | null): boolean {
  return !!a && !!b && a.salt === b.salt && a.nBackfill === b.mxFrame;
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function walSize(dbPath: string): number {
  try {
    return fs.statSync(dbPath + "-wal").size; // stat, never open: see the lock note at the top
  } catch {
    return 0;
  }
}

const readAsync = promisify(fs.read);

/** The first `total` bytes of fd. Not a ReadStream: an aborted pipeline would close the descriptor. */
async function* readRange(fd: number, total: number): AsyncGenerator<Buffer> {
  for (let pos = 0; pos < total; ) {
    const buf = Buffer.allocUnsafe(Math.min(256 * 1024, total - pos));
    const { bytesRead } = await readAsync(fd, buf, 0, buf.length, pos);
    if (bytesRead === 0) throw new Error(`the DB file ended at ${pos} B of a ${total} B snapshot`);
    pos += bytesRead;
    yield buf.subarray(0, bytesRead);
  }
}

/** Opens the read transaction and returns once the main file is proved to be its snapshot. */
export async function lockSnapshot(
  db: Database.Database,
  readShm: () => WalIndexState | null,
  checkpoint: () => Promise<void>,
  lockTimeoutMs: number,
): Promise<void> {
  const deadline = Date.now() + lockTimeoutMs;
  for (let attempt = 0; ; attempt++) {
    db.exec("BEGIN");
    db.prepare("SELECT COUNT(*) FROM sqlite_schema").get(); // BEGIN alone takes no read mark
    if (snapshotIsInMainFile(readShm(), readShm())) return;
    db.exec("ROLLBACK");
    // Either a commit came in between, or an older reader (e.g. a statistics worker) holds the
    // checkpoint back. Wait first, then checkpoint, so that BEGIN follows it at once.
    if (Date.now() >= deadline) throw new Error("could not prove a locked snapshot of the DB file; nothing was read");
    if (attempt > 0) await sleep(Math.min(250, 10 * attempt));
    await checkpoint();
  }
}

export async function streamDbToGzip(
  job: StreamJob,
  checkpoint: () => Promise<void>,
  onLocked: (dbBytes: number, lockMs: number) => void,
): Promise<number> {
  const started = Date.now();
  const db = new Database(job.dbPath, { readonly: true, fileMustExist: true });
  const fds: number[] = [];
  try {
    const mode = db.pragma("journal_mode", { simple: true });
    if (mode !== "wal") throw new Error(`the DB is not in WAL mode (${String(mode)})`);
    db.prepare("SELECT COUNT(*) FROM sqlite_schema").get(); // opens the WAL index
    const shmFd = fs.openSync(job.dbPath + "-shm", "r");
    fds.push(shmFd);
    const head = Buffer.alloc(100);
    const readShm = () => (fs.readSync(shmFd, head, 0, 100, 0) === 100 ? parseWalIndex(head) : null);

    await lockSnapshot(db, readShm, checkpoint, job.lockTimeoutMs);

    const dbBytes = Number(db.pragma("page_count", { simple: true })) * Number(db.pragma("page_size", { simple: true }));
    const dbFd = fs.openSync(job.dbPath, "r");
    fds.push(dbFd);
    const before = fs.fstatSync(dbFd, { bigint: true });
    if (!(dbBytes > 0) || before.size < BigInt(dbBytes)) {
      throw new Error(`the DB file is ${before.size} B, its snapshot is ${dbBytes} B`);
    }
    onLocked(dbBytes, Date.now() - started);

    const walLimit = walSize(job.dbPath) + job.walGrowthMaxBytes;
    const abort = new AbortController();
    const walTimer = setInterval(() => {
      if (walSize(job.dbPath) > walLimit) abort.abort();
    }, 200);
    try {
      await pipeline(
        [
          readRange(dbFd, dbBytes),
          ...(job.ioBytesPerSec > 0 ? [new RateLimitTransform(job.ioBytesPerSec)] : []),
          zlib.createGzip({ level: 1 }),
          new ByteCapTransform(job.maxGzBytes ?? Infinity),
          new FlushingFileWriter(job.gzPath),
        ],
        { signal: abort.signal },
      );
    } catch (err) {
      if (abort.signal.aborted) throw new Error(`the WAL grew by more than ${job.walGrowthMaxBytes} B during the backup`);
      throw err;
    } finally {
      clearInterval(walTimer);
    }
    const after = fs.fstatSync(dbFd, { bigint: true });
    if (after.mtimeNs !== before.mtimeNs || after.size !== before.size) {
      throw new Error("the DB file changed while it was read");
    }
    return dbBytes;
  } finally {
    try {
      if (db.inTransaction) db.exec("ROLLBACK");
    } finally {
      db.close();
      for (const fd of fds) fs.closeSync(fd); // after the transaction: closing drops this process' locks
    }
  }
}

/** Entry point when forked by offsite-backup.ts. */
function runAsChild(): void {
  // Linux only; the whole process steps back, since nothing else runs in it.
  lowerCurrentThreadPriority(undefined, { isMainThread: false });
  let resolveCheckpoint: (() => void) | null = null;
  const send = (m: ChildMessage) => new Promise<void>((r) => process.send!(m, () => r()));
  const checkpoint = () =>
    new Promise<void>((resolve) => {
      resolveCheckpoint = resolve;
      void send({ type: "checkpoint" });
    });
  process.on("disconnect", () => process.exit(1)); // the server is gone: release the lock
  process.on("message", (m: ParentMessage) => {
    if (m.type === "checkpointed") {
      resolveCheckpoint?.();
      resolveCheckpoint = null;
      return;
    }
    streamDbToGzip(m.job, checkpoint, (dbBytes, lockMs) => void send({ type: "locked", dbBytes, lockMs }))
      .then(
        (dbBytes) => send({ type: "done", dbBytes }),
        (err) => send({ type: "error", error: err instanceof Error ? err.message : String(err) }),
      )
      .then(() => process.exit(0));
  });
}

if (process.env.OFFSITE_BACKUP_STREAM_CHILD === "1" && process.send) runAsChild();
