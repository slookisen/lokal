// Stream helpers shared by services/offsite-backup.ts (main process) and
// services/offsite-backup-stream.ts (the child process that reads the DB file).
// Pure module: no database, no network, no config.
import * as fs from "fs";
import { Transform, Writable } from "stream";

/**
 * Passes chunks through unchanged but delays (timers, never a busy loop) so throughput stays
 * <= bytesPerSec. The nightly backup reads ~1.5 GB; unpaced it starves the main thread's
 * synchronous SQLite reads of disk (2026-12-06 freeze log).
 */
export class RateLimitTransform extends Transform {
  private total = 0;
  private startMs: number | null = null;
  constructor(
    private readonly bytesPerSec: number,
    private readonly clockMs: () => number = () => Number(process.hrtime.bigint() / 1_000_000n),
    private readonly sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
  ) {
    super();
  }
  _transform(chunk: Buffer, _enc: BufferEncoding, cb: (err?: Error | null, data?: Buffer) => void): void {
    const now = this.clockMs();
    if (this.startMs === null) this.startMs = now;
    this.total += chunk.length;
    let wait = this.startMs + (this.total / this.bytesPerSec) * 1000 - now;
    // Token-bucket style: after a downstream stall allow at most ~1 s of catch-up burst, not unlimited credit.
    if (wait < -1000) {
      this.startMs += -wait - 1000;
      wait = -1000;
    }
    if (wait > 0) this.sleep(Math.ceil(wait)).then(() => cb(null, chunk), (e) => cb(e));
    else cb(null, chunk);
  }
}

/** Passes chunks through until maxBytes, then fails, so a badly compressing DB cannot fill the volume. */
export class ByteCapTransform extends Transform {
  private total = 0;
  constructor(private readonly maxBytes: number) {
    super();
  }
  _transform(chunk: Buffer, _enc: BufferEncoding, cb: (err?: Error | null, data?: Buffer) => void): void {
    this.total += chunk.length;
    if (this.total > this.maxBytes) cb(new Error(`gzip file over its disk limit of ${this.maxBytes} B`));
    else cb(null, chunk);
  }
}

/** How much unwritten data a FlushingFileWriter lets build up before it waits for the disk. */
export const FLUSH_EVERY_BYTES = 4 * 1024 * 1024;

/**
 * Writes a new file and waits for the disk (fdatasync) after every flushEveryBytes, and at the
 * end. A plain write stream leaves everything in the page cache, and the kernel writes it out in
 * one go some 30 s later (dirty_expire_centisecs). For a ~490 MB gzip file that burst takes the
 * volume's whole bandwidth, and the server's own reads wait for it.
 */
export class FlushingFileWriter extends Writable {
  private fd: number | null = null;
  private unflushed = 0;
  private busy = false;
  private whenIdle: (() => void) | null = null;
  constructor(
    private readonly filePath: string,
    private readonly flushEveryBytes: number = FLUSH_EVERY_BYTES,
    private readonly io: {
      write: (fd: number, chunk: Buffer, cb: (err: Error | null, written: number) => void) => void;
      sync: (fd: number, cb: (err: Error | null) => void) => void;
    } = {
      write: (fd, chunk, cb) => fs.write(fd, chunk, 0, chunk.length, null, cb),
      sync: (fd, cb) => fs.fdatasync(fd, cb),
    },
  ) {
    super();
  }
  _construct(cb: (err?: Error | null) => void): void {
    fs.open(this.filePath, "w", (err, fd) => {
      if (!err) this.fd = fd;
      cb(err);
    });
  }
  _write(chunk: Buffer, _enc: BufferEncoding, cb: (err?: Error | null) => void): void {
    this.busy = true;
    this.store(chunk, (err) => this.idle(cb, err));
  }
  _final(cb: (err?: Error | null) => void): void {
    this.busy = true;
    this.flush((err) => this.idle(cb, err));
  }
  /** An abort can come while a write or a flush is running: the descriptor is closed after it. */
  _destroy(err: Error | null, cb: (err?: Error | null) => void): void {
    const close = () => {
      if (this.fd === null) return cb(err);
      fs.close(this.fd, (closeErr) => cb(err ?? closeErr));
      this.fd = null;
    };
    if (this.busy) this.whenIdle = close;
    else close();
  }
  private idle(cb: (err?: Error | null) => void, err?: Error | null): void {
    this.busy = false;
    cb(err);
    this.whenIdle?.();
    this.whenIdle = null;
  }
  private store(chunk: Buffer, cb: (err?: Error | null) => void): void {
    this.io.write(this.fd!, chunk, (err, written) => {
      if (err) return cb(err);
      this.unflushed += written;
      if (this.destroyed) return cb();
      if (written < chunk.length) return this.store(chunk.subarray(written), cb);
      if (this.unflushed < this.flushEveryBytes) return cb();
      this.flush(cb);
    });
  }
  private flush(cb: (err?: Error | null) => void): void {
    if (this.unflushed === 0) return cb();
    this.unflushed = 0;
    this.io.sync(this.fd!, cb);
  }
}
