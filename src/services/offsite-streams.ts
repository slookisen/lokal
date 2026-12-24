// Stream helpers shared by services/offsite-backup.ts (main process) and
// services/offsite-backup-stream.ts (the child process that reads the DB file).
// Pure module: no database, no network, no config.
import { Transform } from "stream";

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
