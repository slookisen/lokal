// Offsite DB backup to Fly Tigris — slice S2 of dev-request
// 2026-10-09-rfb-grunnmur-wal-backup-fts-spillbok (Daniel live 2026-10-09: backup off the
// machine to Fly Tigris; 2026-10-10: «start S2 backup nå»).
//
// Until now every backup lived on the same Fly volume as the live DBs
// (src/routes/admin-db-backup.ts), so losing the volume or the machine lost both.
//
// Nightly, in the 04–05 UTC window (after the 03 UTC prune + WAL checkpoint, never 07–09 UTC),
// for each DB file — rfb (lokal.db), dental.db, experiences.db — one after the other:
//   child process reads the DB file under a proved read lock (offsite-backup-stream.ts)
//   -> gzip level 1 -> gzip file on the volume (never a raw copy of the DB)
//   -> streamed sha256 -> PUT to the private Tigris bucket (up to 3 attempts)
//   -> temp files removed (async) -> bucket retention: the newest object of each of the
//      7 most recent UTC days + the newest of each of the 4 most recent older ISO weeks.
//      Retention runs only after a successful upload.
// Weekly (Sunday, same window): restore test — download the newest object per DB, check its
// sha256, gunzip to a temp file, PRAGMA integrity_check in a worker thread, delete the file.
// The temp files go to the machine's own disk when it has room, else to the volume.
// Nothing heavy runs on the main thread: reading and compressing the DB is in the child
// process, checkpoints and integrity_check in a worker, gunzip on the threadpool, file
// deletes via fs.promises.
//
// Credentials come only from the five secrets `fly storage create` defines
// (AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY, AWS_ENDPOINT_URL_S3, AWS_REGION, BUCKET_NAME).
// If any is missing the job is a no-op and reports `configured: false`. Credential values
// are never logged or returned.
//
// No AWS SDK: a small SigV4 signer (checked in the tests against AWS's documented example
// and against botocore) and node:https keep the image unchanged. Tigris only accepts
// virtual-hosted URLs for buckets created after 2025-02-19, so every request goes to
// https://<bucket>.<endpoint-host>/<key>.
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as crypto from "crypto";
import * as http from "http";
import * as https from "https";
import * as zlib from "zlib";
import { pipeline } from "stream/promises";
import { fork } from "child_process";
import { Worker } from "worker_threads";
import { ensureThreadPoolStartedOnMainThread, lowerPriorityBootstrapSource } from "./thread-priority";
import { getJobLastCompletedAt, markJobCompleted } from "./boot-job-gate";
import { markDbBeingRead } from "./db-read-lock";
import { RateLimitTransform } from "./offsite-streams";
import type { ChildMessage, ParentMessage, StreamJob } from "./offsite-backup-stream";

export { ByteCapTransform, RateLimitTransform } from "./offsite-streams";

// ── Config ────────────────────────────────────────────────────────────

export interface S3Config {
  accessKeyId: string;
  secretAccessKey: string;
  endpoint: URL;
  region: string;
  bucket: string;
}

export function readS3Config(env: NodeJS.ProcessEnv = process.env): S3Config | null {
  const accessKeyId = (env.AWS_ACCESS_KEY_ID || "").trim();
  const secretAccessKey = (env.AWS_SECRET_ACCESS_KEY || "").trim();
  const endpointRaw = (env.AWS_ENDPOINT_URL_S3 || "").trim();
  const bucket = (env.BUCKET_NAME || "").trim();
  const region = (env.AWS_REGION || "").trim() || "auto";
  if (!accessKeyId || !secretAccessKey || !endpointRaw || !bucket) return null;
  if (!/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(bucket)) return null;
  let endpoint: URL;
  try {
    endpoint = new URL(endpointRaw);
  } catch {
    return null;
  }
  if (endpoint.protocol !== "https:" && endpoint.protocol !== "http:") return null;
  return { accessKeyId, secretAccessKey, endpoint, region, bucket };
}

// ── SigV4 ─────────────────────────────────────────────────────────────

export const EMPTY_SHA256 = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

export function sha256Hex(data: string | Buffer): string {
  return crypto.createHash("sha256").update(data).digest("hex");
}

function hmac(key: crypto.BinaryLike, data: string): Buffer {
  return crypto.createHmac("sha256", key).update(data, "utf8").digest();
}

/** SigV4 URI encoding: every byte except A-Z a-z 0-9 - _ . ~ is %XX; '/' kept only when keepSlash. */
export function awsUriEncode(s: string, keepSlash: boolean): string {
  let out = "";
  for (const b of Buffer.from(s, "utf8")) {
    const c = String.fromCharCode(b);
    if (/[A-Za-z0-9\-_.~]/.test(c)) out += c;
    else if (c === "/" && keepSlash) out += c;
    else out += "%" + b.toString(16).toUpperCase().padStart(2, "0");
  }
  return out;
}

export function canonicalQueryString(query: Record<string, string> | undefined): string {
  return Object.entries(query ?? {})
    .map(([k, v]) => [awsUriEncode(k, false), awsUriEncode(v, false)] as const)
    .sort((a, b) => (a[0] === b[0] ? (a[1] < b[1] ? -1 : 1) : a[0] < b[0] ? -1 : 1))
    .map(([k, v]) => `${k}=${v}`)
    .join("&");
}

export interface SignInput {
  method: string;
  /** Host header value (with :port when it is not the protocol default). */
  host: string;
  /** Already URI-encoded path, e.g. "/db/rfb/x.db.gz". */
  canonicalPath: string;
  query?: Record<string, string>;
  /** Extra headers to sign. */
  headers?: Record<string, string>;
  payloadHash: string;
  accessKeyId: string;
  secretAccessKey: string;
  region: string;
  service?: string;
  now: Date;
}

/** Returns every header to send (lower-case names), including authorization. */
export function signV4(input: SignInput): Record<string, string> {
  const service = input.service ?? "s3";
  const amzDate = input.now.toISOString().replace(/\.\d{3}Z$/, "Z").replace(/[-:]/g, "");
  const dateStamp = amzDate.slice(0, 8);
  const hdrs: Record<string, string> = {};
  for (const [k, v] of Object.entries(input.headers ?? {})) {
    hdrs[k.toLowerCase()] = String(v).trim().replace(/\s+/g, " ");
  }
  hdrs["host"] = input.host;
  hdrs["x-amz-content-sha256"] = input.payloadHash;
  hdrs["x-amz-date"] = amzDate;
  const names = Object.keys(hdrs).sort();
  const canonicalHeaders = names.map((n) => `${n}:${hdrs[n]}\n`).join("");
  const signedHeaders = names.join(";");
  const canonicalRequest = [
    input.method,
    input.canonicalPath,
    canonicalQueryString(input.query),
    canonicalHeaders,
    signedHeaders,
    input.payloadHash,
  ].join("\n");
  const scope = `${dateStamp}/${input.region}/${service}/aws4_request`;
  const stringToSign = ["AWS4-HMAC-SHA256", amzDate, scope, sha256Hex(canonicalRequest)].join("\n");
  const kSigning = hmac(hmac(hmac(hmac("AWS4" + input.secretAccessKey, dateStamp), input.region), service), "aws4_request");
  const signature = crypto.createHmac("sha256", kSigning).update(stringToSign, "utf8").digest("hex");
  return {
    ...hdrs,
    authorization: `AWS4-HMAC-SHA256 Credential=${input.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
  };
}

// ── Minimal S3 client (virtual-hosted) ────────────────────────────────

export interface S3Deps {
  /** Test seam: open the TCP connection here; the Host header stays the virtual host. */
  connectHost?: string;
  now?: () => Date;
  /** Socket idle timeout. */
  timeoutMs?: number;
  /** Waits between PUT attempts (default 5 s, 15 s → 3 attempts). */
  retryDelaysMs?: number[];
  /** Disk-read pacing in bytes/s (0 or negative = off). Default: env OFFSITE_IO_MAX_BYTES_PER_SEC, else 16 MiB/s. */
  ioMaxBytesPerSec?: number;
  /** Test seams for the pacing (monotonic ms clock, timer-based sleep). */
  ioClockMs?: () => number;
  ioSleep?: (ms: number) => Promise<void>;
}

// ── Disk I/O pacing ───────────────────────────────────────────────────

/**
 * A third of the volume's bandwidth limit, 48 MiB/s on performance-1x
 * (https://docs.fly.io/volumes/overview), taken to cover reads and writes together. At 32 MiB/s plus the gzip file's writes the backup came
 * close to it, and the main thread's own reads waited: 1.4 s stall 2026-12-28 04:12Z with 0.2 s of
 * CPU. ~2 GB takes about 2 min at this rate; the WAL limit below still bounds the lock.
 */
export const OFFSITE_IO_DEFAULT_BYTES_PER_SEC = 16 * 1024 * 1024;

/** Env parse: unset/invalid -> default; integer <= 0 -> 0 (off). */
export function parseOffsiteIoRate(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === "" || !/^-?\d+$/.test(raw.trim())) return OFFSITE_IO_DEFAULT_BYTES_PER_SEC;
  const n = parseInt(raw.trim(), 10);
  return n > 0 ? n : 0;
}

/** The configured pacing rate in bytes/s; 0 = off. */
function ioRate(deps: S3Deps): number {
  const rate = deps.ioMaxBytesPerSec ?? parseOffsiteIoRate(process.env.OFFSITE_IO_MAX_BYTES_PER_SEC);
  return rate > 0 ? rate : 0;
}

/** A pacing transform for these deps, or null when pacing is off. */
export function makeIoLimiter(deps: S3Deps = {}): RateLimitTransform | null {
  const rate = ioRate(deps);
  if (rate === 0) return null;
  return new RateLimitTransform(rate, deps.ioClockMs, deps.ioSleep);
}

/** Read stream of a file, paced when a limiter is configured. */
function pacedRead(filePath: string, deps: S3Deps): NodeJS.ReadableStream {
  const rs = fs.createReadStream(filePath);
  const lim = makeIoLimiter(deps);
  if (!lim) return rs;
  rs.on("error", (e) => lim.destroy(e));
  // .pipe() never destroys its source: when the consumer tears the chain down (failed PUT, socket
  // reset, timeout) lim is destroyed, so tie rs's lifetime to it or the fd (and a deleted gz) leaks.
  lim.once("close", () => rs.destroy());
  return rs.pipe(lim);
}

export interface S3Response {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
}

export function virtualHost(cfg: S3Config): { hostname: string; port: number; hostHeader: string } {
  const hostname = `${cfg.bucket}.${cfg.endpoint.hostname}`;
  const defaultPort = cfg.endpoint.protocol === "https:" ? 443 : 80;
  const port = cfg.endpoint.port ? Number(cfg.endpoint.port) : defaultPort;
  return { hostname, port, hostHeader: port === defaultPort ? hostname : `${hostname}:${port}` };
}

export function objectPath(key: string): string {
  return "/" + awsUriEncode(key, true);
}

interface SendOpts {
  query?: Record<string, string>;
  headers?: Record<string, string>;
  payloadHash?: string;
  bodyFile?: string;
  /** Stream a 200 response body to this file instead of buffering it. */
  toFile?: string;
}

const MAX_BUFFERED_BODY = 8 * 1024 * 1024;

export class S3Error extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}

async function s3Send(cfg: S3Config, method: string, key: string, opts: SendOpts, deps: S3Deps): Promise<S3Response> {
  const vh = virtualHost(cfg);
  const canonicalPath = key ? objectPath(key) : "/";
  const payloadHash = opts.payloadHash ?? EMPTY_SHA256;
  const headers: Record<string, string> = signV4({
    method,
    host: vh.hostHeader,
    canonicalPath,
    query: opts.query,
    headers: opts.headers,
    payloadHash,
    accessKeyId: cfg.accessKeyId,
    secretAccessKey: cfg.secretAccessKey,
    region: cfg.region,
    now: (deps.now ?? (() => new Date()))(),
  });
  if (opts.bodyFile) headers["content-length"] = String(fs.statSync(opts.bodyFile).size);
  const qs = canonicalQueryString(opts.query);
  const transport = cfg.endpoint.protocol === "https:" ? https : http;

  return new Promise<S3Response>((resolve, reject) => {
    let settled = false;
    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      reject(err);
    };
    const req = transport.request(
      {
        hostname: deps.connectHost ?? vh.hostname,
        servername: vh.hostname,
        port: vh.port,
        method,
        path: canonicalPath + (qs ? "?" + qs : ""),
        headers,
      },
      (res) => {
        const status = res.statusCode ?? 0;
        if (opts.toFile && status === 200) {
          pipeline(res, fs.createWriteStream(opts.toFile)).then(
            () => {
              if (settled) return;
              settled = true;
              resolve({ status, headers: res.headers, body: Buffer.alloc(0) });
            },
            (err) => fail(err instanceof Error ? err : new Error(String(err))),
          );
          return;
        }
        const chunks: Buffer[] = [];
        let size = 0;
        res.on("data", (c: Buffer) => {
          size += c.length;
          if (size <= MAX_BUFFERED_BODY) chunks.push(c);
        });
        res.on("end", () => {
          if (settled) return;
          const body = Buffer.concat(chunks);
          if (status < 200 || status >= 300) {
            settled = true;
            // Only the S3 error <Code> — never the raw body (it can echo request details).
            const code = /<Code>([A-Za-z0-9.]{1,64})<\/Code>/.exec(body.toString("utf8"))?.[1];
            reject(new S3Error(`S3 ${method} ${key || "/"} -> HTTP ${status}${code ? " " + code : ""}`, status));
            return;
          }
          settled = true;
          resolve({ status, headers: res.headers, body });
        });
        res.on("error", fail);
      },
    );
    req.setTimeout(deps.timeoutMs ?? 120_000, () => req.destroy(new Error(`S3 ${method} ${key || "/"} timed out`)));
    req.on("error", fail);
    if (opts.bodyFile) {
      pipeline(pacedRead(opts.bodyFile, deps), req).catch((err) => fail(err instanceof Error ? err : new Error(String(err))));
    } else {
      req.end();
    }
  });
}

export function sha256File(filePath: string, deps: S3Deps = {}): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash("sha256");
    const stream = pacedRead(filePath, deps);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("end", () => resolve(hash.digest("hex")));
    stream.on("error", reject);
  });
}

/** Network errors and 5xx are retried; a 4xx is not (it will not fix itself). */
function isRetryable(err: unknown): boolean {
  return !(err instanceof S3Error) || err.status >= 500;
}

/** PUT is idempotent (same key, same body), so a failed attempt is simply repeated. */
export async function putObjectFromFile(
  cfg: S3Config,
  key: string,
  filePath: string,
  deps: S3Deps = {},
): Promise<{ size: number; sha256: string; attempts: number }> {
  const size = fs.statSync(filePath).size;
  const sha256 = await sha256File(filePath, deps);
  const delays = deps.retryDelaysMs ?? [5_000, 15_000];
  for (let attempt = 1; ; attempt++) {
    try {
      await s3Send(cfg, "PUT", key, {
        payloadHash: sha256,
        bodyFile: filePath,
        headers: { "content-type": "application/gzip", "x-amz-meta-sha256": sha256 },
      }, deps);
      return { size, sha256, attempts: attempt };
    } catch (err) {
      if (attempt > delays.length || !isRetryable(err)) throw err;
      await new Promise((r) => setTimeout(r, delays[attempt - 1]));
    }
  }
}

export interface S3Object {
  key: string;
  size: number;
  lastModified: Date;
}

function xmlUnescape(s: string): string {
  return s
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

export function parseListObjectsXml(xml: string): { objects: S3Object[]; nextToken: string | null } {
  const objects: S3Object[] = [];
  for (const m of xml.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)) {
    const body = m[1];
    const key = /<Key>([\s\S]*?)<\/Key>/.exec(body)?.[1];
    if (key === undefined) continue;
    const size = Number(/<Size>(\d+)<\/Size>/.exec(body)?.[1] ?? 0);
    const lm = Date.parse(/<LastModified>([^<]+)<\/LastModified>/.exec(body)?.[1] ?? "");
    objects.push({ key: xmlUnescape(key), size, lastModified: new Date(Number.isNaN(lm) ? 0 : lm) });
  }
  const truncated = /<IsTruncated>\s*true\s*<\/IsTruncated>/i.test(xml);
  const token = /<NextContinuationToken>([\s\S]*?)<\/NextContinuationToken>/.exec(xml)?.[1];
  return { objects, nextToken: truncated && token ? xmlUnescape(token) : null };
}

export async function listObjects(cfg: S3Config, prefix: string, deps: S3Deps = {}): Promise<S3Object[]> {
  const out: S3Object[] = [];
  let token: string | null = null;
  for (let page = 0; page < 20; page++) {
    const query: Record<string, string> = { "list-type": "2", prefix };
    if (token) query["continuation-token"] = token;
    const res = await s3Send(cfg, "GET", "", { query }, deps);
    const parsed = parseListObjectsXml(res.body.toString("utf8"));
    out.push(...parsed.objects);
    token = parsed.nextToken;
    if (!token) break;
  }
  return out;
}

export async function deleteObject(cfg: S3Config, key: string, deps: S3Deps = {}): Promise<void> {
  await s3Send(cfg, "DELETE", key, {}, deps);
}

export async function getObjectToFile(
  cfg: S3Config,
  key: string,
  dest: string,
  deps: S3Deps = {},
): Promise<{ metaSha256: string | null }> {
  const res = await s3Send(cfg, "GET", key, { toFile: dest }, deps);
  const meta = res.headers["x-amz-meta-sha256"];
  return { metaSha256: typeof meta === "string" ? meta : null };
}

// ── Keys and retention ────────────────────────────────────────────────

export const OFFSITE_VERTICALS = ["rfb", "dental", "experiences"] as const;
export type OffsiteVertical = (typeof OFFSITE_VERTICALS)[number];

export function isOffsiteVertical(v: unknown): v is OffsiteVertical {
  return typeof v === "string" && (OFFSITE_VERTICALS as readonly string[]).includes(v);
}

export const OBJECT_KEY_RE = /^db\/(rfb|dental|experiences)\/(rfb|dental|experiences)-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}(-\d{3})?Z\.db\.gz$/;

export function backupObjectKey(vertical: OffsiteVertical, now: Date): string {
  return `db/${vertical}/${vertical}-${now.toISOString().replace(/:/g, "-").replace(".", "-")}.db.gz`;
}

/** ISO-8601 week of a UTC date, e.g. "2026-W41". */
export function isoWeekKey(d: Date): string {
  const t = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  const day = t.getUTCDay() || 7;
  t.setUTCDate(t.getUTCDate() + 4 - day);
  const yearStart = Date.UTC(t.getUTCFullYear(), 0, 1);
  const week = Math.ceil(((t.getTime() - yearStart) / 86_400_000 + 1) / 7);
  return `${t.getUTCFullYear()}-W${String(week).padStart(2, "0")}`;
}

/**
 * Keys to delete: everything except the newest object of each of the `keepDays` most recent
 * UTC days, and the newest object of each of the `keepWeeks` most recent ISO weeks among the
 * older days. Several runs on one day (e.g. manual ones) therefore never push out older days.
 * Only backup keys (OBJECT_KEY_RE) are ever considered, so a foreign object is never deleted.
 */
export function selectBackupsToDelete(objects: S3Object[], keepDays = 7, keepWeeks = 4): string[] {
  const ours = objects
    .filter((o) => OBJECT_KEY_RE.test(o.key))
    .sort((a, b) => b.lastModified.getTime() - a.lastModified.getTime() || (a.key < b.key ? 1 : -1));
  const dayOf = (o: S3Object) => o.lastModified.toISOString().slice(0, 10);
  const keep = new Set<string>();
  const days = new Set<string>();
  for (const o of ours) {
    if (days.has(dayOf(o))) continue;
    if (days.size >= keepDays) break;
    days.add(dayOf(o));
    keep.add(o.key);
  }
  const weeks = new Set<string>();
  for (const o of ours) {
    if (days.has(dayOf(o))) continue;
    const w = isoWeekKey(o.lastModified);
    if (weeks.has(w)) continue;
    if (weeks.size >= keepWeeks) break;
    weeks.add(w);
    keep.add(o.key);
  }
  return ours.filter((o) => !keep.has(o.key)).map((o) => o.key);
}

// ── Schedule ──────────────────────────────────────────────────────────

/** 04–05 UTC: after the 03 UTC prune + WAL checkpoint, before the 07–09 UTC send window.
 * Two hours so a restart or a late tick inside the window still catches up that night. */
export const OFFSITE_WINDOW_START_UTC = 4;
export const OFFSITE_WINDOW_END_UTC = 5;
/** Scheduler tick interval (src/index.ts). */
export const OFFSITE_TICK_MS = 15 * 60_000;

function inOffsiteWindow(now: Date): boolean {
  const h = now.getUTCHours();
  return h >= OFFSITE_WINDOW_START_UTC && h <= OFFSITE_WINDOW_END_UTC;
}

/** Manual runs are refused at 03 UTC (prune + WAL checkpoint, which a long read snapshot in the
 * backup worker would make wait) and 07–09 UTC (send window). */
export function isOffsiteBlockedHour(now: Date): boolean {
  const h = now.getUTCHours();
  return h === 3 || (h >= 7 && h <= 9);
}

/** Scheduled attempts per DB per night (in memory): one retry later in the window, no more. */
export const OFFSITE_MAX_ATTEMPTS_PER_NIGHT = 2;
const nightAttempts = new Map<string, { night: string; n: number }>();

function attemptsTonight(v: OffsiteVertical, now: Date): number {
  const a = nightAttempts.get(v);
  return a && a.night === now.toISOString().slice(0, 10) ? a.n : 0;
}

function noteAttempt(v: OffsiteVertical, now: Date): void {
  const night = now.toISOString().slice(0, 10);
  const a = nightAttempts.get(v);
  nightAttempts.set(v, { night, n: a && a.night === night ? a.n + 1 : 1 });
}

/**
 * Due when inside tonight's window and the last success is from before the window opened.
 * A success earlier the same day (e.g. a manual run at 14 UTC after a deploy) therefore never
 * skips the next night; a success inside the window counts as tonight's backup.
 */
export function shouldRunOffsiteBackup(now: Date, lastSuccessAt: Date | null): boolean {
  if (!inOffsiteWindow(now)) return false;
  const windowStart = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), OFFSITE_WINDOW_START_UTC);
  return !lastSuccessAt || lastSuccessAt.getTime() < windowStart;
}

export function shouldRunRestoreTest(now: Date, lastRunAt: Date | null): boolean {
  if (now.getUTCDay() !== 0 || !inOffsiteWindow(now)) return false;
  return !lastRunAt || now.getTime() - lastRunAt.getTime() >= 6 * 24 * 3600_000;
}

// ── One DB ────────────────────────────────────────────────────────────

export interface BackupTarget {
  vertical: OffsiteVertical;
  /** Only the file path is used: the child process has its own connection. */
  db: { name: string };
}

export interface OffsiteDeps extends S3Deps {
  /** Directory for temp files; default <db dir>/backups/offsite-tmp. */
  tmpDir?: string;
  /** Free bytes at a directory; null = unknown (check skipped). */
  freeBytes?: (dir: string) => number | null;
  /** Test seams for the child process that reads the DB file. */
  walGrowthMaxBytes?: number;
  lockTimeoutMs?: number;
  /** Called when the snapshot is locked and reading starts. */
  onLocked?: () => void;
  /** Directory off the volume for the restore test; default <os tmp dir>/offsite-restore. */
  scratchDir?: string;
}

/** Never used by the backup's temp files: the live DBs write to the same volume. */
export const OFFSITE_FREE_SPACE_MARGIN_BYTES = 256 * 1024 * 1024;

/**
 * Space set aside for the gzip file, as a share of the live DB. Level 1 gave 22 % for rfb
 * (1.03 GB -> 223 MB, 2026-10-10). No raw copy is written, so nothing else is needed.
 */
export const OFFSITE_GZ_RESERVE_SHARE = 0.35;

/**
 * How much the -wal file may grow while the DB is read (checkpoints wait for the reader). At the
 * limit the backup stops and lets go of the lock. Half the free-space margin.
 */
export const OFFSITE_WAL_GROWTH_MAX_BYTES = 128 * 1024 * 1024;

/** Free bytes needed before a backup starts: the gzip reserve and the margin. */
export function offsiteBackupNeededBytes(liveBytes: number): number {
  return Math.floor(OFFSITE_GZ_RESERVE_SHARE * liveBytes) + OFFSITE_FREE_SPACE_MARGIN_BYTES;
}

function freeBytesAt(dir: string): number | null {
  try {
    const s = fs.statfsSync(dir);
    return s.bavail * s.bsize;
  } catch {
    return null;
  }
}

function fileSize(p: string): number {
  try {
    return fs.statSync(p).size;
  } catch {
    return 0;
  }
}

/** Deleting a ~1 GB file can take hundreds of ms in the kernel: always off the main thread. */
async function rmQuiet(p: string): Promise<void> {
  try {
    await fs.promises.rm(p, { force: true });
  } catch {
    /* already gone */
  }
}

function errMsg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * The temp dir is used only by this module and runs never overlap (`running`), so anything
 * left there is from a run that died (OOM, restart, deploy) and is removed before a new run.
 */
async function prepareTmpDir(dbFile: string, deps: OffsiteDeps): Promise<string> {
  return emptyDir(deps.tmpDir ?? path.join(path.dirname(dbFile), "backups", "offsite-tmp"));
}

async function emptyDir(dir: string): Promise<string> {
  await fs.promises.mkdir(dir, { recursive: true, mode: 0o700 });
  for (const name of await fs.promises.readdir(dir)) await rmQuiet(path.join(dir, name));
  return dir;
}

/** Starts offsite-backup-worker.ts in a fresh worker thread. */
function startWorker(data: { op: "checkpoint" | "integrity"; dbPath: string }): Worker {
  const script = path.join(__dirname, "offsite-backup-worker" + path.extname(__filename));
  const options = { workerData: data, resourceLimits: { maxOldGenerationSizeMb: 128 } };
  // Same bootstrap as offthread-stats.ts: tsx's hooks do not reach worker threads, so a .ts
  // entry registers tsx's require hook inside the worker first.
  ensureThreadPoolStartedOnMainThread();
  return script.endsWith(".ts")
    ? new Worker(`${lowerPriorityBootstrapSource()}require(${JSON.stringify(require.resolve("tsx/cjs"))});\nrequire(${JSON.stringify(script)});`, {
        ...options,
        eval: true,
      })
    : new Worker(script, options);
}

/** PRAGMA integrity_check on a DB file, in a worker thread. */
export function integrityCheckInWorker(dbPath: string, timeoutMs = 30 * 60_000): Promise<string[]> {
  const w = startWorker({ op: "integrity", dbPath });
  return new Promise<string[]>((resolve, reject) => {
    let settled = false;
    const finish = (fn: () => void, waitForExit: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const stopped = w.terminate().catch(() => 0);
      // After a normal answer the thread is gone before the caller continues, so nothing of it
      // lingers into the next step. A timeout does not wait: terminate() cannot interrupt a
      // native SQLite call that is still running.
      if (waitForExit) void stopped.then(fn);
      else fn();
    };
    const timer = setTimeout(() => finish(() => reject(new Error("integrity worker timed out")), false), timeoutMs);
    w.on("message", (m: { ok: boolean; result?: string[]; error?: string }) =>
      finish(() => (m.ok ? resolve(m.result ?? []) : reject(new Error(m.error || "integrity failed"))), true),
    );
    w.on("error", (e: Error) => finish(() => reject(e), false));
    w.on("exit", (code) => finish(() => reject(new Error(`integrity worker exited (code ${code})`)), false));
  });
}

/** Runs wal_checkpoint(PASSIVE), which never waits for readers or writers, in one worker thread. */
function startCheckpointer(dbPath: string): { checkpoint: () => Promise<void>; stop: () => Promise<void> } {
  const w = startWorker({ op: "checkpoint", dbPath });
  let dead: Error | null = null;
  let waiting: { resolve: () => void; reject: (err: Error) => void } | null = null;
  const settle = (err: Error | null) => {
    const p = waiting;
    waiting = null;
    if (err) p?.reject(err);
    else p?.resolve();
  };
  w.on("message", (m: { ok: boolean; error?: string }) => settle(m.ok ? null : new Error(m.error || "checkpoint failed")));
  w.on("error", (err: Error) => settle((dead = err)));
  const exited = new Promise<void>((r) => w.on("exit", () => { settle((dead ??= new Error("checkpoint worker exited"))); r(); }));
  return {
    checkpoint: () =>
      new Promise<void>((resolve, reject) => {
        if (dead) return reject(dead);
        waiting = { resolve, reject };
        w.postMessage("checkpoint");
      }),
    stop: async () => {
      w.postMessage("stop");
      await exited;
    },
  };
}

/**
 * Gzips a consistent snapshot of a live DB file to job.gzPath in a child process
 * (offsite-backup-stream.ts). The checkpoints it asks for run in this process, in a worker.
 */
export function streamDbInChild(
  job: StreamJob,
  opts: { timeoutMs?: number; onLocked?: () => void } = {},
): Promise<{ dbBytes: number; lockMs: number }> {
  const script = path.join(__dirname, "offsite-backup-stream" + path.extname(__filename));
  const wal = startCheckpointer(job.dbPath);
  const release = markDbBeingRead(job.dbPath);
  return new Promise<{ dbBytes: number; lockMs: number }>((resolve, reject) => {
    const child = fork(script, [], {
      // The child needs no secrets, so it gets none.
      env: {
        PATH: process.env.PATH,
        OFFSITE_BACKUP_STREAM_CHILD: "1",
        ...(process.env.WORKER_THREAD_NICE_DISABLED ? { WORKER_THREAD_NICE_DISABLED: process.env.WORKER_THREAD_NICE_DISABLED } : {}),
      },
      execArgv: ["--max-old-space-size=128", ...(script.endsWith(".ts") ? ["--require", require.resolve("tsx/cjs")] : [])],
      stdio: ["ignore", "ignore", "inherit", "ipc"],
    });
    let lockMs = 0;
    let outcome: { dbBytes: number } | Error | null = null;
    const timer = setTimeout(() => {
      outcome = new Error("backup process timed out");
      child.kill("SIGKILL");
    }, opts.timeoutMs ?? 30 * 60_000);
    const fail = (err: unknown) => {
      outcome ??= err instanceof Error ? err : new Error(String(err));
      child.kill("SIGKILL");
    };
    const tell = (m: ParentMessage) => {
      if (child.connected) child.send(m, () => { /* a dead child is reported by "exit" */ });
    };
    child.on("message", (m: ChildMessage) => {
      if (m.type === "checkpoint") wal.checkpoint().then(() => tell({ type: "checkpointed" }), fail);
      else if (m.type === "locked") {
        lockMs = m.lockMs;
        opts.onLocked?.();
      } else if (m.type === "done") outcome ??= { dbBytes: m.dbBytes };
      else outcome ??= new Error(m.error);
    });
    child.on("error", (err) => {
      outcome ??= err;
      if (child.pid === undefined) settle(null, null); // never started: no "exit" follows
    });
    // Settle on exit, not on the answer: only then are the child's locks certainly gone.
    child.on("exit", (code, signal) => settle(code, signal));
    function settle(code: number | null, signal: NodeJS.Signals | null): void {
      clearTimeout(timer);
      if (outcome instanceof Error) reject(outcome);
      else if (outcome) resolve({ dbBytes: outcome.dbBytes, lockMs });
      else reject(new Error(`backup process exited early (${signal ?? `code ${code}`})`));
    }
    tell({ type: "start", job });
  }).finally(async () => {
    // What was written meanwhile is still in the WAL. Copy it here, off the main thread, so the
    // next commit on the main thread does not have to.
    await wal.checkpoint().catch(() => { /* the next automatic checkpoint does it */ });
    await wal.stop();
    release();
  });
}

export interface DbBackupResult {
  vertical: OffsiteVertical;
  ok: boolean;
  key?: string;
  dbBytes?: number;
  gzBytes?: number;
  sha256?: string;
  attempts?: number;
  deleted?: string[];
  retentionError?: string;
  skipped?: "low_disk";
  error?: string;
  durationMs: number;
  /** Per-phase wall time (ms); on failure only the phases that completed. */
  phasesMs?: Partial<PhasesMs>;
}

/** lock = until the snapshot was proved; gzip = the rest of the child process. */
export interface PhasesMs { lock: number; gzip: number; upload: number; retention: number }

export async function backupOneDb(t: BackupTarget, cfg: S3Config, deps: OffsiteDeps = {}): Promise<DbBackupResult> {
  const started = Date.now();
  const now = (deps.now ?? (() => new Date()))();
  const phasesMs: Partial<PhasesMs> = {};
  const done = (r: Omit<DbBackupResult, "vertical" | "durationMs" | "phasesMs">): DbBackupResult => ({
    vertical: t.vertical,
    ...r,
    durationMs: Date.now() - started,
    phasesMs: { ...phasesMs },
  });
  const timed = async <T>(phase: keyof PhasesMs, fn: () => Promise<T>): Promise<T> => {
    const t0 = Date.now();
    const out = await fn();
    phasesMs[phase] = Date.now() - t0;
    return out;
  };
  let gzPath = "";
  try {
    const dbFile = t.db.name;
    const dir = await prepareTmpDir(dbFile, deps);
    const liveBytes = fileSize(dbFile) + fileSize(dbFile + "-wal");
    const needed = offsiteBackupNeededBytes(liveBytes);
    const free = (deps.freeBytes ?? freeBytesAt)(dir);
    if (free !== null && free < needed) {
      return done({ ok: false, skipped: "low_disk", error: `free ${free} B < needed ${needed} B` });
    }
    const key = backupObjectKey(t.vertical, now);
    gzPath = path.join(dir, path.basename(key));
    const t0 = Date.now();
    const freeNow = (deps.freeBytes ?? freeBytesAt)(dir);
    const { dbBytes, lockMs } = await streamDbInChild(
      {
        dbPath: path.resolve(dbFile),
        gzPath: path.resolve(gzPath),
        maxGzBytes: freeNow === null ? null : Math.max(0, freeNow - OFFSITE_FREE_SPACE_MARGIN_BYTES),
        ioBytesPerSec: ioRate(deps),
        walGrowthMaxBytes: deps.walGrowthMaxBytes ?? OFFSITE_WAL_GROWTH_MAX_BYTES,
        lockTimeoutMs: deps.lockTimeoutMs ?? 120_000,
      },
      { onLocked: deps.onLocked },
    );
    phasesMs.lock = lockMs;
    phasesMs.gzip = Date.now() - t0 - lockMs;
    const { size: gzBytes, sha256, attempts } = await timed("upload", () => putObjectFromFile(cfg, key, gzPath, deps));
    await rmQuiet(gzPath);

    // Retention only after a successful upload; a retention error never fails the backup.
    const deleted: string[] = [];
    let retentionError: string | undefined;
    const retStart = Date.now();
    try {
      const objs = await listObjects(cfg, `db/${t.vertical}/`, deps);
      for (const k of selectBackupsToDelete(objs)) {
        if (k === key) continue;
        await deleteObject(cfg, k, deps);
        deleted.push(k);
      }
    } catch (err) {
      retentionError = errMsg(err);
    }
    phasesMs.retention = Date.now() - retStart;
    return done({ ok: true, key, dbBytes, gzBytes, sha256, attempts, deleted, ...(retentionError ? { retentionError } : {}) });
  } catch (err) {
    return done({ ok: false, error: errMsg(err) });
  } finally {
    if (gzPath) await rmQuiet(gzPath);
  }
}

// ── Restore test ──────────────────────────────────────────────────────

export interface RestoreTestResult {
  vertical: OffsiteVertical;
  ok: boolean;
  key?: string;
  integrity?: string;
  /** Where the copy was unpacked: the machine's own disk or the DB volume. */
  scratch?: "machine" | "volume";
  skipped?: "no_backup" | "low_disk";
  error?: string;
  durationMs: number;
}

const TMPFS_MAGIC = 0x01021994;

/** Refused: the DB's own file system, tmpfs (it would be the server's memory), too little or unknown room. */
export function isScratchUsable(s: { dirDev: number; dbDev: number; fsType: number; free: number | null; needed: number }): boolean {
  return s.dirDev !== s.dbDev && s.fsType !== TMPFS_MAGIC && s.free !== null && s.free >= s.needed;
}

/**
 * An empty directory on the machine's own disk with room for the unpacked copy, or null. The
 * volume can only grow (fly.toml extends it at 80 % use), so a test copy should not be on it.
 */
export async function machineScratchDir(liveDbFile: string, needed: number, deps: OffsiteDeps = {}): Promise<string | null> {
  const dir = deps.scratchDir ?? path.join(os.tmpdir(), "offsite-restore");
  try {
    await emptyDir(dir);
    const usable = isScratchUsable({
      dirDev: fs.statSync(dir).dev,
      dbDev: fs.statSync(liveDbFile).dev,
      fsType: fs.statfsSync(dir).type,
      free: (deps.freeBytes ?? freeBytesAt)(dir),
      needed,
    });
    return usable ? dir : null;
  } catch {
    return null;
  }
}

export async function restoreTestOne(
  vertical: OffsiteVertical,
  liveDbFile: string,
  cfg: S3Config,
  deps: OffsiteDeps = {},
): Promise<RestoreTestResult> {
  const started = Date.now();
  let scratch: RestoreTestResult["scratch"];
  const done = (r: Omit<RestoreTestResult, "vertical" | "durationMs" | "scratch">): RestoreTestResult => ({
    vertical,
    ...r,
    ...(scratch ? { scratch } : {}),
    durationMs: Date.now() - started,
  });
  let gzPath = "";
  let rawPath = "";
  try {
    const objs = (await listObjects(cfg, `db/${vertical}/`, deps)).filter((o) => OBJECT_KEY_RE.test(o.key));
    if (objs.length === 0) return done({ ok: false, skipped: "no_backup" });
    objs.sort((a, b) => b.lastModified.getTime() - a.lastModified.getTime() || (a.key < b.key ? 1 : -1));
    const newest = objs[0];
    const volumeDir = await prepareTmpDir(liveDbFile, deps);
    const needed = newest.size + Math.ceil(1.2 * fileSize(liveDbFile)) + OFFSITE_FREE_SPACE_MARGIN_BYTES;
    const machineDir = await machineScratchDir(liveDbFile, needed, deps);
    const dir = machineDir ?? volumeDir;
    scratch = machineDir ? "machine" : "volume";
    const free = machineDir ? null : (deps.freeBytes ?? freeBytesAt)(dir);
    if (free !== null && free < needed) {
      return done({ ok: false, key: newest.key, skipped: "low_disk", error: `free ${free} B < needed ${needed} B` });
    }
    gzPath = path.join(dir, "restore-" + path.basename(newest.key));
    rawPath = gzPath.replace(/\.gz$/, "");
    const { metaSha256 } = await getObjectToFile(cfg, newest.key, gzPath, deps);
    if (metaSha256) {
      const actual = await sha256File(gzPath);
      if (actual !== metaSha256) return done({ ok: false, key: newest.key, error: "sha256 mismatch after download" });
    }
    await pipeline(fs.createReadStream(gzPath), zlib.createGunzip(), fs.createWriteStream(rawPath));
    await rmQuiet(gzPath);
    const rows = await integrityCheckInWorker(rawPath);
    const integrity = rows.join("; ") || "(empty)";
    return done({ ok: integrity === "ok", key: newest.key, integrity });
  } catch (err) {
    return done({ ok: false, error: errMsg(err) });
  } finally {
    if (gzPath) await rmQuiet(gzPath);
    if (rawPath) {
      await rmQuiet(rawPath);
      await rmQuiet(rawPath + "-wal");
      await rmQuiet(rawPath + "-shm");
    }
  }
}

// ── Runs, state and status ────────────────────────────────────────────

export const JOB_BACKUP = "offsite-backup";
export const JOB_RESTORE = "offsite-restore-test";

type StateDb = Parameters<typeof getJobLastCompletedAt>[0];

let running: "backup" | "restore" | null = null;
let lastBackupResults: DbBackupResult[] = [];
let lastRestoreResults: RestoreTestResult[] = [];
let statusCache: { lastSuccessAt: Record<string, string | null>; lastRestoreOkAt: Record<string, string | null> } | null = null;

function defaultTarget(vertical: OffsiteVertical): BackupTarget {
  // Lazy require: keeps this module loadable in tests without opening the prod DBs.
  const factory = require("../database/db-factory") as typeof import("../database/db-factory");
  return { vertical, db: { name: factory.getDb(vertical).name } };
}

function defaultStateDb(): StateDb {
  const init = require("../database/init") as typeof import("../database/init");
  return init.getDb();
}

function loadStatusCache(stateDb: StateDb): NonNullable<typeof statusCache> {
  if (statusCache) return statusCache;
  const lastSuccessAt: Record<string, string | null> = {};
  const lastRestoreOkAt: Record<string, string | null> = {};
  for (const v of OFFSITE_VERTICALS) {
    lastSuccessAt[v] = getJobLastCompletedAt(stateDb, `${JOB_BACKUP}:${v}`)?.toISOString() ?? null;
    lastRestoreOkAt[v] = getJobLastCompletedAt(stateDb, `${JOB_RESTORE}:${v}`)?.toISOString() ?? null;
  }
  statusCache = { lastSuccessAt, lastRestoreOkAt };
  return statusCache;
}

export interface OffsiteRunOptions {
  verticals?: OffsiteVertical[];
  /** Scheduled runs also stamp the whole-run job so a restart inside the window does not re-run it. */
  scheduled?: boolean;
  env?: NodeJS.ProcessEnv;
  getTarget?: (v: OffsiteVertical) => BackupTarget;
  stateDb?: StateDb;
  deps?: OffsiteDeps;
}

export type OffsiteRunSkip = "not_configured" | "already_running";

export async function runOffsiteBackupNow(
  opts: OffsiteRunOptions = {},
): Promise<{ skipped?: OffsiteRunSkip; results: DbBackupResult[] }> {
  const cfg = readS3Config(opts.env);
  if (!cfg) return { skipped: "not_configured", results: [] };
  if (running) return { skipped: "already_running", results: [] };
  running = "backup";
  try {
    const stateDb = opts.stateDb ?? defaultStateDb();
    const cache = loadStatusCache(stateDb);
    const results: DbBackupResult[] = [];
    for (const v of opts.verticals ?? OFFSITE_VERTICALS) {
      let r: DbBackupResult;
      try {
        r = await backupOneDb((opts.getTarget ?? defaultTarget)(v), cfg, opts.deps);
      } catch (err) {
        r = { vertical: v, ok: false, error: errMsg(err), durationMs: 0 };
      }
      if (r.ok) {
        const at = (opts.deps?.now ?? (() => new Date()))();
        markJobCompleted(stateDb, `${JOB_BACKUP}:${v}`, at);
        cache.lastSuccessAt[v] = at.toISOString();
      }
      results.push(r);
    }
    if (opts.scheduled) markJobCompleted(stateDb, JOB_BACKUP, (opts.deps?.now ?? (() => new Date()))());
    lastBackupResults = results;
    return { results };
  } finally {
    running = null;
  }
}

export async function runRestoreTestNow(
  opts: OffsiteRunOptions = {},
): Promise<{ skipped?: OffsiteRunSkip; results: RestoreTestResult[] }> {
  const cfg = readS3Config(opts.env);
  if (!cfg) return { skipped: "not_configured", results: [] };
  if (running) return { skipped: "already_running", results: [] };
  running = "restore";
  try {
    const stateDb = opts.stateDb ?? defaultStateDb();
    const cache = loadStatusCache(stateDb);
    const results: RestoreTestResult[] = [];
    for (const v of opts.verticals ?? OFFSITE_VERTICALS) {
      let r: RestoreTestResult;
      try {
        r = await restoreTestOne(v, (opts.getTarget ?? defaultTarget)(v).db.name, cfg, opts.deps);
      } catch (err) {
        r = { vertical: v, ok: false, error: errMsg(err), durationMs: 0 };
      }
      if (r.ok) {
        const at = (opts.deps?.now ?? (() => new Date()))();
        markJobCompleted(stateDb, `${JOB_RESTORE}:${v}`, at);
        cache.lastRestoreOkAt[v] = at.toISOString();
      }
      results.push(r);
    }
    if (opts.scheduled) markJobCompleted(stateDb, JOB_RESTORE, (opts.deps?.now ?? (() => new Date()))());
    lastRestoreResults = results;
    return { results };
  } finally {
    running = null;
  }
}

export function isOffsiteRunning(): boolean {
  return running !== null;
}

/** Public subset for /health: timestamps and ok flags only (no keys, sizes or error text). */
export function getOffsiteBackupHealth(opts: { env?: NodeJS.ProcessEnv; stateDb?: StateDb } = {}) {
  const full = getOffsiteBackupStatus(opts);
  return {
    configured: full.configured,
    running: full.running,
    lastSuccessAt: full.lastSuccessAt,
    lastRestoreOkAt: full.lastRestoreOkAt,
    lastBackupOk: Object.fromEntries(lastBackupResults.map((r) => [r.vertical, r.ok])),
    lastRestoreOk: Object.fromEntries(lastRestoreResults.map((r) => [r.vertical, r.ok])),
  };
}

/** Hours without a successful backup before /health warns. Two good nights are at most
 * about 26 h apart (04–05 UTC window), so 30 h means a night was missed. */
export const OFFSITE_BACKUP_STALE_HOURS = 30;

/** /health warning naming each DB with no successful backup for OFFSITE_BACKUP_STALE_HOURS, else null.
 * Quiet when the job is not configured or its state cannot be read. No keys, sizes or error text. */
export function offsiteBackupStaleWarning(
  health: Pick<ReturnType<typeof getOffsiteBackupHealth>, "configured" | "lastSuccessAt">,
  now: Date = new Date(),
): string | null {
  if (!health.configured || !health.lastSuccessAt) return null;
  const stale: string[] = [];
  for (const v of OFFSITE_VERTICALS) {
    const at = health.lastSuccessAt[v];
    if (!at) stale.push(`${v} (never)`);
    else {
      const hours = (now.getTime() - Date.parse(at)) / 3600_000;
      if (hours > OFFSITE_BACKUP_STALE_HOURS) stale.push(`${v} (${Math.floor(hours)} h ago)`);
    }
  }
  return stale.length > 0 ? `Offsite backup overdue: last success ${stale.join(", ")}` : null;
}

/** Full status for the admin route (no network; boot_job_state read once). */
export function getOffsiteBackupStatus(opts: { env?: NodeJS.ProcessEnv; stateDb?: StateDb } = {}) {
  const configured = readS3Config(opts.env) !== null;
  let cache: typeof statusCache = null;
  try {
    cache = loadStatusCache(opts.stateDb ?? defaultStateDb());
  } catch {
    cache = null;
  }
  return {
    configured,
    running,
    lastSuccessAt: cache?.lastSuccessAt ?? null,
    lastRestoreOkAt: cache?.lastRestoreOkAt ?? null,
    lastBackup: lastBackupResults.map((r) => ({
      vertical: r.vertical,
      ok: r.ok,
      ...(r.key ? { key: r.key, dbBytes: r.dbBytes, gzBytes: r.gzBytes, attempts: r.attempts } : {}),
      ...(r.skipped ? { skipped: r.skipped } : {}),
      ...(r.error ? { error: r.error.slice(0, 200) } : {}),
      ...(r.retentionError ? { retentionError: r.retentionError.slice(0, 200) } : {}),
    })),
    lastRestore: lastRestoreResults.map((r) => ({
      vertical: r.vertical,
      ok: r.ok,
      ...(r.key ? { key: r.key } : {}),
      ...(r.integrity ? { integrity: r.integrity.slice(0, 200) } : {}),
      ...(r.scratch ? { scratch: r.scratch } : {}),
      ...(r.skipped ? { skipped: r.skipped } : {}),
      ...(r.error ? { error: r.error.slice(0, 200) } : {}),
    })),
  };
}

function logBackup(r: DbBackupResult): void {
  console.log(
    `[offsite-backup] ${r.vertical} ok=${r.ok} key=${r.key ?? "-"} dbBytes=${r.dbBytes ?? "-"} gzBytes=${r.gzBytes ?? "-"} ` +
      `attempts=${r.attempts ?? "-"} deleted=${r.deleted?.length ?? 0} ms=${r.durationMs}` +
      (r.phasesMs ? ` phasesMs=${JSON.stringify(r.phasesMs)}` : "") +
      (r.skipped ? ` skipped=${r.skipped}` : "") +
      (r.error ? ` error=${r.error}` : "") +
      (r.retentionError ? ` retentionError=${r.retentionError}` : ""),
  );
}

function logRestore(r: RestoreTestResult): void {
  console.log(
    `[offsite-restore-test] ${r.vertical} ok=${r.ok} key=${r.key ?? "-"} integrity=${r.integrity ?? "-"} scratch=${r.scratch ?? "-"} ms=${r.durationMs}` +
      (r.skipped ? ` skipped=${r.skipped}` : "") +
      (r.error ? ` error=${r.error}` : ""),
  );
}

/** Starts a manual run in the background (admin route). Never throws. */
export function startManualRun(kind: "backup" | "restore", verticals: OffsiteVertical[]): void {
  const run = kind === "backup"
    ? runOffsiteBackupNow({ verticals }).then((s) => s.results.forEach(logBackup))
    : runRestoreTestNow({ verticals }).then((s) => s.results.forEach(logRestore));
  run.catch((err) => console.error(`[offsite-${kind}] manual run failed (non-fatal):`, err));
}

export interface OffsiteTickOptions {
  getStateDb?: () => StateDb;
  now?: () => Date;
  /** Passed through to the runs (tests: env, targets, deps). */
  run?: Omit<OffsiteRunOptions, "scheduled" | "stateDb">;
}

/**
 * Scheduler tick for src/index.ts (every OFFSITE_TICK_MS). Never throws.
 * Each DB is due on its own success stamp, so a DB whose backup failed (e.g. a short Tigris
 * outage) is tried once more later in the window; the others are not copied again.
 */
export function createOffsiteBackupTick(opts: OffsiteTickOptions = {}): () => Promise<void> {
  return async () => {
    try {
      if (!readS3Config(opts.run?.env) || running) return;
      const now = (opts.now ?? (() => new Date()))();
      const stateDb = (opts.getStateDb ?? defaultStateDb)();
      const due = (opts.run?.verticals ?? OFFSITE_VERTICALS).filter(
        (v) =>
          shouldRunOffsiteBackup(now, getJobLastCompletedAt(stateDb, `${JOB_BACKUP}:${v}`)) &&
          attemptsTonight(v, now) < OFFSITE_MAX_ATTEMPTS_PER_NIGHT,
      );
      if (due.length > 0) {
        due.forEach((v) => noteAttempt(v, now));
        const s = await runOffsiteBackupNow({ ...opts.run, verticals: due, scheduled: true, stateDb });
        s.results.forEach(logBackup);
      }
      if (shouldRunRestoreTest(now, getJobLastCompletedAt(stateDb, JOB_RESTORE))) {
        const s = await runRestoreTestNow({ ...opts.run, scheduled: true, stateDb });
        s.results.forEach(logRestore);
      }
    } catch (err) {
      console.error("[offsite-backup] tick failed (non-fatal):", err);
    }
  };
}

/** Test-only: reset module state. */
export function __resetOffsiteBackupForTesting(): void {
  running = null;
  lastBackupResults = [];
  lastRestoreResults = [];
  statusCache = null;
  nightAttempts.clear();
}
