/**
 * offsite-backup.test.ts — slice S2 of 2026-10-09-rfb-grunnmur-wal-backup-fts-spillbok.
 *
 * SigV4 vectors: the two GET examples from AWS's S3 SigV4 documentation, plus three
 * virtual-hosted Tigris requests whose expected signatures were generated with botocore
 * (S3SigV4Auth) for exactly the inputs below.
 */
import Database from "better-sqlite3";
import * as os from "os";
import * as fs from "fs";
import * as path from "path";
import * as http from "http";
import * as zlib from "zlib";
import * as crypto from "crypto";

export interface TestSummary { passed: number; failed: number; failures: string[]; }

type Stored = { body: Buffer; lastModified: Date; meta: string | null };

/** Calls an Express router directly (same seam as src/routes/admin-db-backup.test.ts). */
function callRoute(router: any, method: string, url: string, headers: Record<string, string> = {}): Promise<{ status: number; body: any }> {
  return new Promise((resolve) => {
    const query: Record<string, string> = {};
    const qi = url.indexOf("?");
    if (qi !== -1) for (const pair of url.slice(qi + 1).split("&")) { const [k, v] = pair.split("="); query[k] = decodeURIComponent(v ?? ""); }
    const req: any = { method, url, query, headers };
    const res: any = {
      statusCode: 200,
      status(code: number) { this.statusCode = code; return this; },
      json(payload: any) { resolve({ status: this.statusCode, body: payload }); return this; },
    };
    router.handle(req, res, (err?: any) => resolve({ status: err ? 500 : 404, body: { error: String(err ?? "no route") } }));
  });
}

function startFakeS3(bucket: string, secret: string, ob: typeof import("./offsite-backup")) {
  const store = new Map<string, Stored>();
  const log: Array<{ method: string; key: string; status: number }> = [];
  const state = { failPut: false, failPutTimes: 0, putStatus: 500, failList: false, now: new Date("2026-10-10T04:00:05Z"), pageSize: 2 };
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const body = Buffer.concat(chunks);
      const url = new URL(req.url || "/", "http://x");
      const key = decodeURIComponent(url.pathname.slice(1));
      const send = (status: number, payload = "", headers: Record<string, string> = {}) => {
        log.push({ method: req.method || "", key, status });
        res.writeHead(status, headers);
        res.end(payload);
      };
      // Host must be the virtual host, and the signature must match the request as sent.
      const port = (server.address() as any).port;
      if (req.headers.host !== `${bucket}.127.0.0.1:${port}`) return send(400, "bad host");
      const auth = String(req.headers.authorization || "");
      const m = /Credential=([^/]+)\/(\d{8})\/([^/]+)\/s3\/aws4_request, SignedHeaders=([^,]+), Signature=([0-9a-f]{64})$/.exec(auth);
      if (!m) return send(403, "no auth");
      const extra: Record<string, string> = {};
      for (const h of m[4].split(";")) {
        if (h !== "host" && h !== "x-amz-content-sha256" && h !== "x-amz-date") extra[h] = String(req.headers[h]);
      }
      const query: Record<string, string> = {};
      url.searchParams.forEach((v, k) => { query[k] = v; });
      const amz = String(req.headers["x-amz-date"]);
      const expect = ob.signV4({
        method: req.method || "GET",
        host: String(req.headers.host),
        canonicalPath: url.pathname,
        query,
        headers: extra,
        payloadHash: String(req.headers["x-amz-content-sha256"]),
        accessKeyId: m[1],
        secretAccessKey: secret,
        region: m[3],
        now: new Date(`${amz.slice(0, 4)}-${amz.slice(4, 6)}-${amz.slice(6, 8)}T${amz.slice(9, 11)}:${amz.slice(11, 13)}:${amz.slice(13, 15)}Z`),
      });
      if (expect.authorization !== auth) return send(403, "<Error><Code>SignatureDoesNotMatch</Code></Error>");

      if (req.method === "PUT") {
        if (state.failPut || state.failPutTimes > 0) {
          if (state.failPutTimes > 0) state.failPutTimes--;
          const code = state.putStatus === 403 ? "AccessDenied" : "InternalError";
          return send(state.putStatus, `<Error><Code>${code}</Code><Message>details tid_LOCAL req-123</Message></Error>`);
        }
        if (crypto.createHash("sha256").update(body).digest("hex") !== req.headers["x-amz-content-sha256"]) {
          return send(400, "<Error><Code>XAmzContentSHA256Mismatch</Code></Error>");
        }
        store.set(key, { body, lastModified: new Date(state.now), meta: (req.headers["x-amz-meta-sha256"] as string) || null });
        return send(200);
      }
      if (req.method === "DELETE") {
        store.delete(key);
        return send(204);
      }
      if (req.method === "GET" && query["list-type"] === "2") {
        if (state.failList) return send(500, "<Error><Code>InternalError</Code></Error>");
        const all = [...store.keys()].filter((k) => k.startsWith(query.prefix || "")).sort();
        const start = query["continuation-token"] ? Number(query["continuation-token"].replace("tok/", "")) : 0;
        const page = all.slice(start, start + state.pageSize);
        const more = start + state.pageSize < all.length;
        const xml = `<?xml version="1.0" encoding="UTF-8"?><ListBucketResult><IsTruncated>${more}</IsTruncated>` +
          page.map((k) => `<Contents><Key>${k.replace(/&/g, "&amp;")}</Key><LastModified>${store.get(k)!.lastModified.toISOString()}</LastModified><Size>${store.get(k)!.body.length}</Size></Contents>`).join("") +
          (more ? `<NextContinuationToken>tok/${start + state.pageSize}</NextContinuationToken>` : "") + `</ListBucketResult>`;
        return send(200, xml, { "content-type": "application/xml" });
      }
      if (req.method === "GET") {
        const o = store.get(key);
        if (!o) return send(404, "<Error><Code>NoSuchKey</Code></Error>");
        log.push({ method: "GET", key, status: 200 });
        res.writeHead(200, o.meta ? { "x-amz-meta-sha256": o.meta } : {});
        return res.end(o.body);
      }
      return send(405);
    });
  });
  return { server, store, log, state };
}

export async function runOffsiteBackupTests(opts: { log?: boolean } = {}): Promise<TestSummary> {
  let passed = 0;
  let failed = 0;
  const failures: string[] = [];
  function ok(cond: boolean, label: string): void {
    if (cond) passed++;
    else { failed++; failures.push(`✗ ${label}`); if (opts.log) console.log(`  ✗ ${label}`); }
  }
  const ob = require("./offsite-backup") as typeof import("./offsite-backup");
  ob.__resetOffsiteBackupForTesting();

  // ── (1) SigV4 ─────────────────────────────────────────────────
  const E = ob.EMPTY_SHA256;
  const sigOf = (h: Record<string, string>) => /Signature=([0-9a-f]{64})$/.exec(h.authorization)?.[1];
  const awsDoc = { accessKeyId: "AKIAIOSFODNN7EXAMPLE", secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY", region: "us-east-1", now: new Date("2013-05-24T00:00:00Z") };
  ok(sigOf(ob.signV4({ ...awsDoc, method: "GET", host: "examplebucket.s3.amazonaws.com", canonicalPath: "/test.txt", headers: { Range: "bytes=0-9" }, payloadHash: E })) ===
    "f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41", "SigV4: AWS doc example GET Object");
  ok(sigOf(ob.signV4({ ...awsDoc, method: "GET", host: "examplebucket.s3.amazonaws.com", canonicalPath: "/", query: { "max-keys": "2", prefix: "J" }, payloadHash: E })) ===
    "34b48302e7b5fa45bde8084f4b7868a86f0a534bc59db6670ed5711ef69dc6f7", "SigV4: AWS doc example GET Bucket (list)");
  const tig = { accessKeyId: "tid_TESTKEY", secretAccessKey: "tsec_TESTSECRET/+abc", region: "auto", now: new Date("2026-10-10T04:00:05Z"), host: "lokal.fly.storage.tigris.dev" };
  const sha = "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08";
  ok(sigOf(ob.signV4({ ...tig, method: "PUT", canonicalPath: ob.objectPath("db/rfb/rfb-2026-10-10T04-00-05-123Z.db.gz"), headers: { "content-type": "application/gzip", "x-amz-meta-sha256": sha }, payloadHash: sha })) ===
    "da55b12812bae9d9cd46a67ab1aefa5fa74ec7f61c29bad9f7bb1f58c2003213", "SigV4: Tigris PUT matches botocore");
  ok(sigOf(ob.signV4({ ...tig, method: "GET", canonicalPath: "/", query: { "list-type": "2", prefix: "db/rfb/", "continuation-token": "ab/+c=" }, payloadHash: E })) ===
    "d12bbbc08807c95a9907af72db9a00e7f6435257367116dceb370c09681e673a", "SigV4: Tigris LIST (encoded query, sorted) matches botocore");
  ok(sigOf(ob.signV4({ ...tig, method: "DELETE", canonicalPath: ob.objectPath("db/dental/test$file x.db.gz"), payloadHash: E })) ===
    "c52012d7c7647603f401546919a650a9faa624293abc6d6ffb0f0f5040e2a802", "SigV4: Tigris DELETE (encoded key) matches botocore");
  ok(ob.awsUriEncode("a b/ø~-_.", true) === "a%20b/%C3%B8~-_." && ob.awsUriEncode("a/b", false) === "a%2Fb", "awsUriEncode: RFC 3986, slash only when kept");

  // ── (2) config ────────────────────────────────────────────────
  const goodEnv = { AWS_ACCESS_KEY_ID: "k", AWS_SECRET_ACCESS_KEY: "s", AWS_ENDPOINT_URL_S3: "https://fly.storage.tigris.dev", AWS_REGION: "auto", BUCKET_NAME: "lokal" };
  const cfg = ob.readS3Config(goodEnv as any);
  ok(!!cfg && cfg.bucket === "lokal" && cfg.region === "auto" && cfg.endpoint.hostname === "fly.storage.tigris.dev", "readS3Config: the five fly-storage secrets");
  ok(ob.readS3Config({ ...goodEnv, BUCKET_NAME: "" } as any) === null, "readS3Config: missing bucket -> null");
  ok(ob.readS3Config({ ...goodEnv, AWS_SECRET_ACCESS_KEY: "" } as any) === null, "readS3Config: missing secret -> null");
  ok(ob.readS3Config({ ...goodEnv, BUCKET_NAME: "Bad_Name" } as any) === null, "readS3Config: invalid bucket -> null");
  ok(ob.readS3Config({ ...goodEnv, AWS_REGION: "" } as any)?.region === "auto", "readS3Config: region defaults to auto");
  ok(!!cfg && ob.virtualHost(cfg).hostHeader === "lokal.fly.storage.tigris.dev", "virtual-hosted host header for Tigris");

  // ── (3) list parsing ──────────────────────────────────────────
  const parsed = ob.parseListObjectsXml(
    "<ListBucketResult><IsTruncated>true</IsTruncated><Contents><Key>db/rfb/a&amp;b</Key><LastModified>2026-10-01T04:00:00.000Z</LastModified><Size>12</Size></Contents>" +
    "<NextContinuationToken>t&amp;1</NextContinuationToken></ListBucketResult>",
  );
  ok(parsed.objects.length === 1 && parsed.objects[0].key === "db/rfb/a&b" && parsed.objects[0].size === 12 &&
    parsed.objects[0].lastModified.toISOString() === "2026-10-01T04:00:00.000Z", "parseListObjectsXml: key unescaped, size, date");
  ok(parsed.nextToken === "t&1", "parseListObjectsXml: continuation token when truncated");
  ok(ob.parseListObjectsXml("<ListBucketResult><IsTruncated>false</IsTruncated></ListBucketResult>").nextToken === null, "parseListObjectsXml: no token when not truncated");

  // ── (4) retention ─────────────────────────────────────────────
  const day = (d: string) => new Date(`${d}T04:00:00Z`);
  const k = (d: string) => ob.backupObjectKey("rfb", day(d));
  ok(ob.OBJECT_KEY_RE.test(k("2026-10-10")), "backupObjectKey matches OBJECT_KEY_RE");
  ok(ob.isoWeekKey(day("2026-10-10")) === "2026-W41" && ob.isoWeekKey(day("2026-01-01")) === "2026-W01" && ob.isoWeekKey(day("2027-01-01")) === "2026-W53", "isoWeekKey");
  const objs: any[] = [];
  for (let i = 0; i < 40; i++) {
    const d = new Date(Date.UTC(2026, 9, 10) - i * 86_400_000);
    objs.push({ key: ob.backupObjectKey("rfb", d), size: 1, lastModified: d });
  }
  objs.push({ key: "db/rfb/notes.txt", size: 1, lastModified: new Date("2020-01-01T00:00:00Z") });
  const del = ob.selectBackupsToDelete(objs);
  const kept = objs.filter((o) => !del.includes(o.key));
  ok(!del.includes("db/rfb/notes.txt"), "retention never deletes a foreign key");
  ok(kept.length === 7 + 4 + 1, "retention keeps 7 daily + 4 weekly (+ the foreign object)");
  ok(objs.slice(0, 7).every((o) => !del.includes(o.key)), "retention keeps the 7 newest");
  const weeklyKept = kept.filter((o) => o.key !== "db/rfb/notes.txt").slice(7).map((o) => ob.isoWeekKey(o.lastModified));
  ok(new Set(weeklyKept).size === 4, "retention: weekly copies are in 4 distinct ISO weeks");
  ok(ob.selectBackupsToDelete(objs.slice(0, 5)).length === 0, "retention: nothing deleted below the daily cap");
  const sameDay: any[] = [];
  for (let h = 0; h < 6; h++) {
    const d = new Date(Date.UTC(2026, 9, 10, 4 + h));
    sameDay.push({ key: ob.backupObjectKey("rfb", d), size: 1, lastModified: d });
  }
  const delSame = ob.selectBackupsToDelete([...sameDay, ...objs.slice(1)]);
  ok(delSame.length === 5 + (objs.length - 1 - 6 - 4 - 1) && !delSame.includes(sameDay[5].key) &&
    objs.slice(1, 7).every((o) => !delSame.includes(o.key)),
    "retention is per UTC day: 6 runs on one day keep only that day's newest and push out no older day");

  // ── (5) schedule ──────────────────────────────────────────────
  const at = (s: string) => new Date(s);
  ok(ob.shouldRunOffsiteBackup(at("2026-10-10T04:10:00Z"), null), "backup runs in the 04 UTC hour");
  ok(ob.shouldRunOffsiteBackup(at("2026-10-10T05:50:00Z"), null), "backup still catches up at 05:50 UTC");
  ok(!ob.shouldRunOffsiteBackup(at("2026-10-10T03:59:00Z"), null) && !ob.shouldRunOffsiteBackup(at("2026-10-10T06:00:00Z"), null), "backup does not run outside 04–05 UTC");
  ok(!ob.shouldRunOffsiteBackup(at("2026-10-10T04:40:00Z"), at("2026-10-10T04:05:00Z")), "backup not twice in the same window");
  ok(ob.shouldRunOffsiteBackup(at("2026-10-11T04:01:00Z"), at("2026-10-10T04:20:00Z")), "backup runs again the next night");
  ok(ob.shouldRunOffsiteBackup(at("2026-10-11T04:05:00Z"), at("2026-10-10T14:00:00Z")) &&
    ob.shouldRunOffsiteBackup(at("2026-10-11T04:05:00Z"), at("2026-10-11T02:30:00Z")),
    "a daytime or 02 UTC manual success does not skip the next night");
  ok(ob.shouldRunRestoreTest(at("2026-10-11T04:10:00Z"), null) && !ob.shouldRunRestoreTest(at("2026-10-10T04:10:00Z"), null), "restore test only Sunday 04–05 UTC");
  ok(!ob.shouldRunRestoreTest(at("2026-10-11T04:10:00Z"), at("2026-10-06T04:00:00Z")), "restore test at most weekly");
  ok(ob.isOffsiteBlockedHour(at("2026-10-10T08:00:00Z")) && ob.isOffsiteBlockedHour(at("2026-10-10T03:30:00Z")) &&
    !ob.isOffsiteBlockedHour(at("2026-10-10T04:00:00Z")) && !ob.isOffsiteBlockedHour(at("2026-10-10T12:00:00Z")),
    "03 UTC and 07–09 UTC are blocked for manual runs");

  // ── (6) admin routes: auth, validation, not configured (no DB, no network) ──
  {
    const keys = ["ADMIN_KEY", "ANALYTICS_ADMIN_KEY", "AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_ENDPOINT_URL_S3", "AWS_REGION", "BUCKET_NAME"];
    const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
    try {
      for (const k of keys) delete process.env[k];
      process.env.ADMIN_KEY = "test-admin";
      const router = (require("../routes/admin-db-backup") as typeof import("../routes/admin-db-backup")).default;
      ok((await callRoute(router, "POST", "/offsite-backup?vertical=dental")).status === 403, "admin POST without key -> 403");
      ok((await callRoute(router, "GET", "/offsite-backup")).status === 403, "admin GET without key -> 403");
      ok((await callRoute(router, "POST", "/offsite-backup/restore-test?vertical=dental", { "x-admin-key": "wrong" })).status === 403, "admin restore-test with wrong key -> 403");
      const auth = { "x-admin-key": "test-admin" };
      ok((await callRoute(router, "POST", "/offsite-backup", auth)).status === 400, "admin POST without vertical -> 400");
      ok((await callRoute(router, "POST", "/offsite-backup?vertical=lokal", auth)).status === 400, "admin POST with unknown vertical -> 400");
      const nc = await callRoute(router, "POST", "/offsite-backup?vertical=all", auth);
      ok(nc.status === 503 && /not configured/.test(nc.body?.error || ""), "admin POST without Tigris secrets -> 503, nothing started");
      ok(!ob.isOffsiteRunning(), "no run started by the refused requests");
    } finally {
      for (const k of keys) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
    }
  }

  // ── (7) end-to-end against a fake S3 ──────────────────────────
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "offsite-s2-"));
  const SECRET = "tsec_LOCAL/+secret";
  const fake = startFakeS3("bkt", SECRET, ob);
  await new Promise<void>((r) => fake.server.listen(0, "127.0.0.1", () => r()));
  const port = (fake.server.address() as any).port;
  const env = { AWS_ACCESS_KEY_ID: "tid_LOCAL", AWS_SECRET_ACCESS_KEY: SECRET, AWS_ENDPOINT_URL_S3: `http://127.0.0.1:${port}`, AWS_REGION: "auto", BUCKET_NAME: "bkt" };
  const lcfg = ob.readS3Config(env as any)!;
  const tmpDir = path.join(tmp, "work");
  const deps = { connectHost: "127.0.0.1", tmpDir, retryDelaysMs: [0, 0], now: () => new Date("2026-10-10T04:00:05.123Z") };
  const live = new Database(path.join(tmp, "dental.db"));
  try {
    live.pragma("journal_mode = WAL");
    live.exec("CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)");
    const ins = live.prepare("INSERT INTO t (v) VALUES (?)");
    for (let i = 0; i < 500; i++) ins.run("row-" + i + "-" + "x".repeat(50));
    const target = { vertical: "dental" as const, db: live as any };

    // seed older backups (W36 + W37) and a foreign object
    for (let d = 1; d <= 10; d++) {
      const date = new Date(Date.UTC(2026, 8, d, 4));
      fake.store.set(ob.backupObjectKey("dental", date), { body: Buffer.from("old"), lastModified: date, meta: null });
    }
    fake.store.set("db/dental/notes.txt", { body: Buffer.from("keep"), lastModified: new Date("2020-01-01T00:00:00Z"), meta: null });

    fs.mkdirSync(tmpDir, { recursive: true });
    fs.writeFileSync(path.join(tmpDir, "dental-orphan-from-a-dead-run.db"), "x".repeat(1000));
    const r = await ob.backupOneDb(target, lcfg, deps);
    ok(r.ok && r.key === "db/dental/dental-2026-10-10T04-00-05-123Z.db.gz", `backup ok with dated key (${r.error ?? r.key})`);
    ok(r.attempts === 1, "backup uploaded on the first attempt");
    // AK-F3b: per-phase timings
    const ph = r.phasesMs;
    ok(!!ph && (["lock", "gzip", "upload", "retention"] as const).every((k) => typeof ph[k] === "number" && ph[k]! >= 0), "AK-F3b: successful run returns phasesMs {lock,gzip,upload,retention}");

    // AK-F3a: pacing
    {
      const inPath = path.join(tmp, "f3-in.bin");
      const data = crypto.randomBytes(300_000);
      fs.writeFileSync(inPath, Buffer.concat([data, Buffer.alloc(300_000, 7)]));
      const gzWith = async (lim: any, out: string) => {
        const { pipeline: pl } = require("stream/promises");
        const stages: any[] = [fs.createReadStream(inPath, { highWaterMark: 64 * 1024 })];
        if (lim) stages.push(lim);
        stages.push(zlib.createGzip({ level: 1 }), fs.createWriteStream(out));
        await pl(...stages);
        return fs.readFileSync(out);
      };
      let fakeNow = 0; let slept = 0;
      const sleep = async (ms: number) => { slept += ms; fakeNow += ms; };
      const limited = await gzWith(new ob.RateLimitTransform(100_000, () => fakeNow, sleep), path.join(tmp, "f3-a.gz"));
      const plain = await gzWith(null, path.join(tmp, "f3-b.gz"));
      ok(limited.equals(plain) && crypto.createHash("sha256").update(limited).digest("hex") === crypto.createHash("sha256").update(plain).digest("hex"),
        "AK-F3a: gz output byte-identical (same sha256) with limiter on vs off");
      ok(slept >= 5800 && slept <= 6100, `AK-F3a: 600000 B at 100000 B/s paces ~6 s on the fake clock (slept ${slept} ms)`);
      ok(ob.makeIoLimiter({ ioMaxBytesPerSec: 0 }) === null && ob.makeIoLimiter({ ioMaxBytesPerSec: -5 }) === null, "AK-F3a: 0/negative disables the limiter");
      ok(ob.makeIoLimiter({ ioMaxBytesPerSec: 1000 }) !== null, "AK-F3a: positive rate enables the limiter");
      ok(ob.parseOffsiteIoRate(undefined) === 16 * 1024 * 1024 && ob.parseOffsiteIoRate("abc") === 16 * 1024 * 1024 && ob.parseOffsiteIoRate("1.5") === 16 * 1024 * 1024,
        "AK-F3a: env unset/invalid -> default 16 MiB/s");
      ok(ob.parseOffsiteIoRate("1048576") === 1048576 && ob.parseOffsiteIoRate("0") === 0 && ob.parseOffsiteIoRate("-1") === 0, "AK-F3a: env integer parsed; 0/negative -> off");
      // The gzip file reaches the disk bit by bit, never as one burst (stall 2026-12-28 04:12Z).
      {
        const os2 = require("./offsite-streams") as typeof import("./offsite-streams");
        const { pipeline: pl } = require("stream/promises");
        const { Readable } = require("stream");
        const out = path.join(tmp, "flush.bin");
        const want = crypto.randomBytes(1_000_000);
        const chunks: Buffer[] = [];
        for (let i = 0; i < want.length; i += 30_000) chunks.push(want.subarray(i, i + 30_000));
        const sizes: number[] = [];
        let syncing = false; let wroteWhileSyncing = false; let fdSeen = -1;
        const realWrite = (fd: number, b: Buffer, cb: (e: Error | null, n: number) => void) => fs.write(fd, b, 0, b.length, null, cb);
        const realSync = (fd: number, cb: (e: Error | null) => void) => fs.fdatasync(fd, cb);
        const sync = (fd: number, cb: (e: Error | null) => void) => {
          fdSeen = fd; syncing = true;
          const size = fs.fstatSync(fd).size;
          sizes.push(size);
          setTimeout(() => { if (fs.fstatSync(fd).size !== size) wroteWhileSyncing = true; syncing = false; cb(null); }, 2);
        };
        await pl(Readable.from(chunks), new os2.FlushingFileWriter(out, 100_000, { write: realWrite, sync }));
        const steps = sizes.map((n, i) => n - (sizes[i - 1] ?? 0));
        ok(fs.readFileSync(out).equals(want), "flush: the file has exactly the bytes written");
        ok(sizes.length === 9 && Math.max(...steps) === 120_000 && sizes[sizes.length - 1] === want.length,
          `flush: at most the limit and one chunk is ever unwritten, and the tail is flushed (${steps.join(",")})`);
        ok(!syncing && !wroteWhileSyncing, "flush: nothing more is written until the disk has answered");
        let closed = false;
        try { fs.fstatSync(fdSeen); } catch { closed = true; }
        ok(closed, "flush: the descriptor is closed at the end");
        let e1 = "";
        let fdErr = -1;
        await pl(Readable.from(chunks), new os2.FlushingFileWriter(out, 100_000, { write: realWrite, sync: (fd, cb) => { fdErr = fd; cb(new Error("EIO")); } })).catch((e: any) => { e1 = e.message; });
        closed = false;
        try { fs.fstatSync(fdErr); } catch { closed = true; }
        ok(e1 === "EIO" && closed, "flush: a disk error fails the write and closes the descriptor");
        let e2 = "";
        await pl(Readable.from(chunks), new os2.FlushingFileWriter(path.join(tmp, "no-dir", "x"))).catch((e: any) => { e2 = e.code; });
        ok(e2 === "ENOENT", "flush: a file that cannot be opened fails the write");
        // the disk is full: the write fails instead of leaving a broken gzip file behind
        let writes = 0;
        let e3 = "";
        await pl(Readable.from(chunks), new os2.FlushingFileWriter(out, 100_000, {
          write: (fd, b, cb) => (++writes === 5 ? void setImmediate(() => cb(new Error("ENOSPC"), 0)) : realWrite(fd, b, cb)), sync: realSync,
        })).catch((e: any) => { e3 = e.message; });
        ok(e3 === "ENOSPC" && writes === 5, `flush: a write error stops the write (${e3}, ${writes})`);
        await pl(Readable.from(chunks), new os2.FlushingFileWriter(out, 100_000, {
          write: (fd, b, cb) => realWrite(fd, b.subarray(0, 7_000), cb), sync: realSync,
        }));
        ok(fs.readFileSync(out).equals(want), "flush: a write the system cuts short is continued, and an old file is replaced");
        const rawFs = require("fs"); // the module itself, not this file's import copy
        const realFdatasync = rawFs.fdatasync;
        let real = 0;
        rawFs.fdatasync = (fd: number, cb: any) => { real++; realFdatasync(fd, cb); };
        try { await pl(Readable.from(chunks), new os2.FlushingFileWriter(out, 100_000)); } finally { rawFs.fdatasync = realFdatasync; }
        ok(real === 9 && fs.readFileSync(out).equals(want), `flush: fdatasync is what runs by default (${real})`);
        // aborted while a write or a flush is running: no call on a closed descriptor, and it is closed
        for (const during of ["write", "sync"] as const) {
          const ac = new AbortController();
          let fdAbort = -1; let openDuring = false; let after = 0;
          const slow = (fd: number, then: () => void) => {
            if (fdAbort !== -1) { after++; return then(); }
            fdAbort = fd;
            ac.abort();
            setTimeout(() => { try { fs.fstatSync(fd); openDuring = true; } catch { /* closed too early */ } then(); }, 5);
          };
          const w = new os2.FlushingFileWriter(out, 10_000, {
            write: (fd, b, cb) => (during === "write" ? slow(fd, () => realWrite(fd, b, cb)) : realWrite(fd, b, cb)),
            sync: (fd, cb) => (during === "sync" ? slow(fd, () => realSync(fd, cb)) : (after++, realSync(fd, cb))),
          });
          const shut = new Promise<void>((res) => w.once("close", () => res()));
          let name = "";
          await pl([Readable.from(chunks), w], { signal: ac.signal }).catch((e: any) => { name = e.name; });
          await shut;
          closed = false;
          try { fs.fstatSync(fdAbort); } catch { closed = true; }
          ok(name === "AbortError" && openDuring && closed && after === 0,
            `flush: aborted during a ${during}, the descriptor is closed only after it (${name}, ${openDuring}, ${closed}, ${after})`);
        }
        ok(os2.FLUSH_EVERY_BYTES <= 8 * 1024 * 1024 && /new FlushingFileWriter\(job\.gzPath\)/.test(fs.readFileSync(path.join(__dirname, "offsite-backup-stream.ts"), "utf8")),
          "flush: the backup's gzip file is written this way, a few MB at a time");
      }
      // real run end-to-end with pacing on gives identical uploaded bytes to the unpaced run above
      const paced = await ob.backupOneDb(target, lcfg, { ...deps, ioMaxBytesPerSec: 50_000_000, now: () => new Date("2026-10-10T04:00:05.123Z") });
      ok(paced.ok && paced.key === r.key && typeof paced.phasesMs?.upload === "number", "AK-F3a: backupOneDb with pacing on succeeds (same key, upload via paced read)");

      // N1: limiter wiring on a real backupOneDb. The gzip phase runs in the child process, so its
      // pacing is measured on the clock; the sha256 and upload reads use the injected recorder.
      {
        let postSleeps = 0;
        const rec = async (_ms: number) => { postSleeps++; };
        const dbBytes = r.dbBytes ?? 0;
        const w = await ob.backupOneDb(target, lcfg, { ...deps, ioMaxBytesPerSec: Math.ceil(dbBytes / 1.5), ioClockMs: () => 0, ioSleep: rec, now: () => new Date("2026-10-10T04:00:05.123Z") });
        ok(w.ok === true, `AK-F3a: backupOneDb with recorded ioSleep succeeds (${w.error ?? "ok"})`);
        ok((w.phasesMs?.gzip ?? 0) >= 1400, `AK-F3a: gzip phase is paced (${dbBytes} B at 1.5 s/DB took ${w.phasesMs?.gzip} ms)`);
        ok(postSleeps >= 2, `AK-F3a: sha256 and upload reads are both paced (sleeps ${postSleeps})`);
      }

      // B1: failed PUT mid-body with pacing on must not leak the source read stream's fd
      if (fs.existsSync("/proc/self/fd")) {
        const big = path.join(tmp, "f3-leak.bin");
        fs.writeFileSync(big, crypto.randomBytes(4_000_000));
        const srv = http.createServer((rq) => {
          let n = 0;
          rq.on("data", (c) => { n += c.length; if (n > 200_000) rq.socket.destroy(); });
          rq.on("error", () => {});
        });
        await new Promise<void>((res) => srv.listen(0, "127.0.0.1", () => res()));
        const lport = (srv.address() as any).port;
        const lc = ob.readS3Config({ ...env, AWS_ENDPOINT_URL_S3: `http://127.0.0.1:${lport}` } as any)!;
        const openOn = () => fs.readdirSync("/proc/self/fd").filter((fd) => {
          try { return fs.readlinkSync("/proc/self/fd/" + fd).startsWith(big); } catch { return false; }
        }).length;
        let threw = false;
        try { await ob.putObjectFromFile(lc, "db/dental/leak.db.gz", big, { connectHost: "127.0.0.1", retryDelaysMs: [10, 10], ioMaxBytesPerSec: 4_000_000 }); }
        catch { threw = true; }
        await new Promise((res) => setTimeout(res, 100));
        const open = openOn();
        ok(threw, "AK-F3a: PUT reset mid-body rejects after retries");
        ok(open === 0, `AK-F3a: no fd left open on the source file after failed paced PUTs (open: ${open})`);
        await new Promise<void>((res) => srv.close(() => res()));
        fs.rmSync(big, { force: true });
      }
    }
    const stored = r.key ? fake.store.get(r.key) : undefined;
    ok(!!stored && stored.meta === r.sha256 && crypto.createHash("sha256").update(stored.body).digest("hex") === r.sha256, "uploaded object sha256 = meta = result");
    let restoredRows = -1;
    if (stored) {
      const p = path.join(tmp, "check.db");
      fs.writeFileSync(p, zlib.gunzipSync(stored.body));
      const c = new Database(p, { readonly: true });
      restoredRows = (c.prepare("SELECT COUNT(*) AS n FROM t").get() as any).n;
      c.close();
    }
    ok(restoredRows === 500, "uploaded object gunzips to a valid DB with all rows");
    ok(fs.readdirSync(tmpDir).length === 0, "temp files (and a dead run's orphan) removed after a successful backup");
    const expectDeleted = [1, 2, 3].map((d) => ob.backupObjectKey("dental", new Date(Date.UTC(2026, 8, d, 4)))).sort();
    ok(JSON.stringify([...(r.deleted ?? [])].sort()) === JSON.stringify(expectDeleted), "retention after upload: deletes only the 3 oldest W36 copies (list paginated)");
    ok(fake.store.has("db/dental/notes.txt"), "foreign object in the bucket untouched");
    ok(fake.log.some((l) => l.method === "GET" && l.status === 200) && fake.log.every((l) => l.status !== 403), "every request passed the fake server's signature check");

    // restore test on the newest object
    const rt = await ob.restoreTestOne("dental", live.name, lcfg, deps);
    ok(rt.ok && rt.integrity === "ok" && rt.key === r.key, `restore test: newest object passes integrity_check in a worker (${rt.error ?? rt.integrity})`);
    ok(fs.readdirSync(tmpDir).length === 0, "temp files removed after the restore test");

    // tampered object -> sha mismatch; garbage DB -> not ok
    const newest = fake.store.get(r.key!)!;
    fake.store.set(r.key!, { ...newest, body: zlib.gzipSync(Buffer.from("not a database at all".repeat(100))) });
    const bad = await ob.restoreTestOne("dental", live.name, lcfg, deps);
    ok(!bad.ok && /sha256 mismatch/.test(bad.error || ""), "restore test: sha256 mismatch detected");
    fake.store.set(r.key!, { body: zlib.gzipSync(Buffer.from("not a database at all".repeat(100))), lastModified: newest.lastModified, meta: null });
    const bad2 = await ob.restoreTestOne("dental", live.name, lcfg, deps);
    ok(!bad2.ok && !!bad2.error, "restore test: a non-DB object fails");
    ok(fs.readdirSync(tmpDir).length === 0, "temp files removed after failed restore tests");

    // transient 5xx: retried, then succeeds
    const putsOf = () => fake.log.filter((l) => l.method === "PUT").length;
    fake.state.failPutTimes = 1;
    let p0 = putsOf();
    const retried = await ob.backupOneDb(target, lcfg, { ...deps, now: () => new Date("2026-10-10T05:00:05.000Z") });
    ok(retried.ok && retried.attempts === 2 && putsOf() - p0 === 2, "a transient 500 is retried and the upload succeeds");

    // persistent 5xx: 3 attempts, then failure; no retention, temp files gone, no raw S3 body
    fake.state.failPut = true;
    const before = fake.store.size;
    p0 = putsOf();
    const f = await ob.backupOneDb(target, lcfg, { ...deps, now: () => new Date("2026-10-11T04:00:05.000Z") });
    ok(!f.ok && f.error === "S3 PUT db/dental/dental-2026-10-11T04-00-05-000Z.db.gz -> HTTP 500 InternalError", `backup reports an upload failure with status + code only (${f.error})`);
    ok(putsOf() - p0 === 3, "persistent 500: exactly 3 attempts");
    ok(!/tid_LOCAL|req-123|details/.test(f.error || ""), "S3 error body text is not echoed");
    ok(fake.store.size === before, "no object deleted when the upload fails");
    ok(fs.readdirSync(tmpDir).length === 0, "temp files removed after a failed upload");

    // 4xx: not retried
    fake.state.putStatus = 403;
    p0 = putsOf();
    const f403 = await ob.backupOneDb(target, lcfg, deps);
    ok(!f403.ok && /HTTP 403 AccessDenied$/.test(f403.error || "") && putsOf() - p0 === 1, "a 403 is not retried");
    fake.state.failPut = false;
    fake.state.putStatus = 500;

    // the copy itself fails (source file missing): nothing uploaded, temp dir clean
    p0 = putsOf();
    const gone = await ob.backupOneDb({ vertical: "dental", db: { name: path.join(tmp, "missing.db") } }, lcfg, deps);
    ok(!gone.ok && !!gone.error && putsOf() === p0 && fs.readdirSync(tmpDir).length === 0, "copy failure: no upload, temp dir clean");

    // listing fails after a good upload: backup ok, retention skipped
    fake.state.failList = true;
    const sizeBefore = fake.store.size;
    const lf = await ob.backupOneDb(target, lcfg, { ...deps, now: () => new Date("2026-10-11T04:30:05.000Z") });
    ok(lf.ok && /HTTP 500/.test(lf.retentionError || "") && (lf.deleted ?? []).length === 0 && fake.store.size === sizeBefore + 1,
      "listing failure after upload: backup ok, nothing deleted, retentionError reported");
    fake.state.failList = false;

    // low disk: nothing written, nothing sent
    const puts = fake.log.filter((l) => l.method === "PUT").length;
    const low = await ob.backupOneDb(target, lcfg, { ...deps, freeBytes: () => 1 });
    ok(!low.ok && low.skipped === "low_disk" && fake.log.filter((l) => l.method === "PUT").length === puts, "low disk: skipped before any copy or upload");

    // disk need = the gzip reserve + margin: no raw copy
    const liveBytes = fs.statSync(target.db.name).size + (fs.existsSync(target.db.name + "-wal") ? fs.statSync(target.db.name + "-wal").size : 0);
    const need = ob.offsiteBackupNeededBytes(liveBytes);
    ok(need <= 0.35 * liveBytes + ob.OFFSITE_FREE_SPACE_MARGIN_BYTES && need > 0.34 * liveBytes + ob.OFFSITE_FREE_SPACE_MARGIN_BYTES,
      "disk need: at most 0.35 x live DB + margin");
    ok(ob.offsiteBackupNeededBytes(1_914_633_332) < 4_078_567_424, "disk need: the rfb DB skipped on 2026-12-24 now fits");
    const under = await ob.backupOneDb(target, lcfg, { ...deps, freeBytes: () => need - 1 });
    ok(!under.ok && under.skipped === "low_disk" && fake.log.filter((l) => l.method === "PUT").length === puts, "one byte short: skipped, nothing sent");
    const fits = await ob.backupOneDb(target, lcfg, { ...deps, freeBytes: () => need, now: () => new Date("2026-10-11T04:40:05.000Z") });
    ok(fits.ok && fake.log.filter((l) => l.method === "PUT").length === puts + 1, "exactly enough under the new rule: backed up");
    // the volume fills while the copy runs: the gzip file stops at the margin, nothing is uploaded, temp files go
    const putsCap = fake.log.filter((l) => l.method === "PUT").length;
    for (const ioMaxBytesPerSec of [50_000_000, 0]) {
      let asked = 0;
      const capped = await ob.backupOneDb(target, lcfg, {
        ...deps, ioMaxBytesPerSec, freeBytes: () => (asked++ === 0 ? need : ob.OFFSITE_FREE_SPACE_MARGIN_BYTES + 10),
      });
      ok(!capped.ok && /over its disk limit of 10 B/.test(capped.error || "") && asked === 2 &&
        fake.log.filter((l) => l.method === "PUT").length === putsCap && fs.readdirSync(tmpDir).length === 0,
        `gzip over its disk limit (pacing ${ioMaxBytesPerSec > 0 ? "on" : "off"}): stopped, not uploaded, temp dir clean`);
    }
    ok(ob.OFFSITE_FREE_SPACE_MARGIN_BYTES === 268_435_456, "disk margin is 256 MiB");

    // /health warning when a DB has had no successful backup for more than 30 h
    {
      const at = (h: number) => new Date(Date.parse("2026-12-24T12:00:00.000Z") - h * 3600_000).toISOString();
      const nowW = new Date("2026-12-24T12:00:00.000Z");
      const warn = (rfb: string | null, configured = true) =>
        ob.offsiteBackupStaleWarning({ configured, lastSuccessAt: { rfb, dental: at(8), experiences: at(8) } }, nowW);
      ok(warn(at(8)) === null && warn(at(30)) === null, "stale warning: quiet up to and including 30 h");
      ok(warn(at(30.1)) === "Offsite backup overdue: last success rfb (30 h ago)", "stale warning: fires just past 30 h");
      ok(warn(at(32)) === "Offsite backup overdue: last success rfb (32 h ago)", "stale warning: names only the overdue DB");
      ok(warn(null) === "Offsite backup overdue: last success rfb (never)", "stale warning: a configured DB with no backup at all");
      ok(warn(at(99), false) === null && ob.offsiteBackupStaleWarning({ configured: true, lastSuccessAt: null }, nowW) === null,
        "stale warning: quiet when not configured or the state is unreadable");
      const idx = fs.readFileSync(path.join(__dirname, "..", "index.ts"), "utf8");
      ok(/const backupWarning = offsiteBackupStaleWarning\(getOffsiteBackupHealth\(\)\);\s*if \(backupWarning\) \{ if \(status !== "critical"\) status = "warning"; warnings\.push\(backupWarning\); \}/.test(idx),
        "/health pushes the stale-backup warning");
    }

    // ── snapshot lock (A2A dev-request 2026-12-24-rfb-offsite-backup-uten-mellomkopi) ──
    {
      const st = require("./offsite-backup-stream") as typeof import("./offsite-backup-stream");
      const lk = require("./db-read-lock") as typeof import("./db-read-lock");

      // the proof itself
      const s = (mxFrame: number, nBackfill: number, salt = "a") => ({ mxFrame, nBackfill, salt });
      ok(st.snapshotIsInMainFile(s(5, 5), s(5, 5)) && st.snapshotIsInMainFile(s(0, 0), s(0, 0)),
        "snapshot proof: the whole WAL is in the main file");
      ok(!st.snapshotIsInMainFile(s(5, 4), s(5, 4)) && !st.snapshotIsInMainFile(s(5, 5), s(6, 5)) && !st.snapshotIsInMainFile(s(9, 5), s(9, 5)) &&
        !st.snapshotIsInMainFile(s(5, 5), s(5, 5, "b")) && !st.snapshotIsInMainFile(null, s(5, 5)) && !st.snapshotIsInMainFile(s(5, 5), null),
        "snapshot proof: refused when frames are missing, a commit came in between, the WAL was restarted or the header is unreadable");
      const idx = Buffer.alloc(100);
      new Uint32Array(idx.buffer, idx.byteOffset, 1)[0] = 3007000;
      idx[12] = 1;
      idx.copy(idx, 48, 0, 48);
      ok(st.parseWalIndex(idx)?.mxFrame === 0, "WAL index: a valid header is read");
      idx[16] ^= 1;
      ok(st.parseWalIndex(idx) === null && st.parseWalIndex(Buffer.alloc(100)) === null, "WAL index: differing copies or an unset header give null");

      const bigFile = path.join(tmp, "big.db");
      const big = new Database(bigFile);
      big.pragma("journal_mode = WAL");
      big.exec("CREATE TABLE t (id INTEGER PRIMARY KEY, v BLOB, gen INTEGER)");
      const add = big.prepare("INSERT INTO t (v, gen) VALUES (?, ?)");
      big.transaction(() => { for (let i = 0; i < 3000; i++) add.run(crypto.randomBytes(2000), 0); })();
      const digest = (d: InstanceType<typeof Database>) => {
        const h = crypto.createHash("sha256");
        for (const row of d.prepare("SELECT id, v, gen FROM t ORDER BY id").iterate() as Iterable<any>) h.update(`${row.id}:${row.gen}:`).update(row.v);
        return h.digest("hex");
      };
      const bigTarget = { vertical: "rfb" as const, db: big as any };
      const restored = (key: string) => {
        const p = path.join(tmp, "big-restored.db");
        fs.rmSync(p, { force: true });
        fs.writeFileSync(p, zlib.gunzipSync(fake.store.get(key)!.body));
        const d = new Database(p);
        const out = { integrity: d.pragma("integrity_check", { simple: true }), digest: digest(d) };
        d.close();
        return out;
      };
      // Rewrites, inserts and deletes all over the file, with checkpoints, every few ms.
      let gen = 0;
      const change = big.transaction(() => {
        gen++;
        big.prepare("UPDATE t SET v = ?, gen = ? WHERE id % 97 = ?").run(crypto.randomBytes(2000), gen, gen % 97);
        big.prepare("DELETE FROM t WHERE id % 211 = ?").run(gen % 211);
        for (let i = 0; i < 5; i++) add.run(crypto.randomBytes(2000), gen);
      });
      const names = new Set<string>();
      const startWriter = (checkpoints: boolean) => setInterval(() => {
        change();
        if (checkpoints) big.pragma("wal_checkpoint(PASSIVE)");
        for (const n of fs.readdirSync(tmpDir)) names.add(n);
      }, 10);

      // AC1: the copy equals the snapshot although the DB is rewritten and checkpointed meanwhile
      const want = digest(big);
      let writer: NodeJS.Timeout | null = null;
      let modeWhile = ""; let refused = ""; let waited = -1;
      const c1 = await ob.backupOneDb(bigTarget, lcfg, {
        ...deps, ioMaxBytesPerSec: 6_000_000,
        onLocked: () => {
          change(); // so that a checkpoint has something to wait for
          const t0 = Date.now();
          modeWhile = lk.truncateWal(big);
          waited = Date.now() - t0;
          try { lk.assertDbNotBeingRead(big); } catch (e: any) { refused = e.message; }
          writer = startWriter(true);
        },
      });
      clearInterval(writer!);
      const r1 = c1.key ? restored(c1.key) : null;
      ok(c1.ok && gen > 20, `snapshot: backup under heavy writes ok, ${gen} write transactions while reading (${c1.error ?? "ok"})`);
      ok(r1?.integrity === "ok" && r1?.digest === want && digest(big) !== want, "snapshot: integrity_check ok and the same content as when the lock was taken");
      ok(names.size > 0 && [...names].every((n) => n.endsWith(".db.gz")), `AC2: only a gzip file is ever on the volume (${[...names].join(", ")})`);
      ok(modeWhile === "passive" && waited < 1000, `a TRUNCATE checkpoint is downgraded while the file is read (${modeWhile}, ${waited} ms)`);
      ok(/reading this database/.test(refused), "VACUUM is refused while the file is read");
      ok(!lk.isDbBeingRead(bigFile) && lk.truncateWal(big) === "truncate" && fs.statSync(bigFile + "-wal").size === 0,
        "after the backup: mark gone, lock released, TRUNCATE works and the WAL file is still the live one");

      // writes from before the start: the copy is some consistent state (the lock may need a checkpoint)
      writer = startWriter(false);
      const c2 = await ob.backupOneDb(bigTarget, lcfg, { ...deps, ioMaxBytesPerSec: 12_000_000 });
      clearInterval(writer);
      ok(c2.ok && !!c2.key && restored(c2.key).integrity === "ok", `snapshot: ok when writes never pause (${c2.error ?? "ok"})`);

      // AC1: an older reader holds the checkpoint back -> no proof -> nothing read, nothing uploaded
      const old = new Database(bigFile, { readonly: true });
      change();
      old.exec("BEGIN");
      old.prepare("SELECT COUNT(*) FROM t").get();
      change();
      p0 = putsOf();
      let lockedCalls = 0;
      const c3 = await ob.backupOneDb(bigTarget, lcfg, { ...deps, lockTimeoutMs: 300, onLocked: () => { lockedCalls++; } });
      ok(!c3.ok && /could not prove a locked snapshot/.test(c3.error || "") && lockedCalls === 0 && putsOf() === p0 && fs.readdirSync(tmpDir).length === 0,
        `no proof: backup stops before reading (${c3.error})`);
      old.exec("ROLLBACK");
      old.close();
      ok((await ob.backupOneDb(bigTarget, lcfg, deps)).ok, "…and works again when the older reader is gone");

      // AC3: WAL limit
      writer = null;
      const c4 = await ob.backupOneDb(bigTarget, lcfg, {
        ...deps, ioMaxBytesPerSec: 1_500_000, walGrowthMaxBytes: 500_000, onLocked: () => { writer = startWriter(false); },
      });
      clearInterval(writer!);
      ok(!c4.ok && /the WAL grew by more than 500000 B/.test(c4.error || "") && c4.durationMs < 4000 && putsOf() === p0 + 1 && fs.readdirSync(tmpDir).length === 0,
        `WAL limit: backup stops, nothing uploaded (${c4.error}, ${c4.durationMs} ms)`);
      big.pragma("wal_checkpoint(TRUNCATE)");
      ok(fs.statSync(bigFile + "-wal").size === 0, "WAL limit: the lock is released");
      big.close();

      const rollbackDb = new Database(path.join(tmp, "norm.db"));
      rollbackDb.exec("CREATE TABLE t (id INTEGER)");
      const c5 = await ob.backupOneDb({ vertical: "rfb", db: rollbackDb as any }, lcfg, deps);
      ok(!c5.ok && /not in WAL mode/.test(c5.error || ""), "a DB outside WAL mode is refused");
      rollbackDb.close();

      // restore test: where the copy may be unpacked
      const u = { dirDev: 1, dbDev: 2, fsType: 0xef53, free: 100, needed: 100 };
      ok(ob.isScratchUsable(u) && !ob.isScratchUsable({ ...u, dirDev: 2 }) && !ob.isScratchUsable({ ...u, fsType: 0x01021994 }) &&
        !ob.isScratchUsable({ ...u, free: 99 }) && !ob.isScratchUsable({ ...u, free: null }),
        "restore scratch: own disk with room only; never the DB volume or memory");
      ok(rt.scratch === "volume", "restore scratch: falls back to the volume");
    }

    // run wrapper + status
    ob.__resetOffsiteBackupForTesting();
    const stateDb = new Database(":memory:");
    const nc = await ob.runOffsiteBackupNow({ env: {} as any, stateDb });
    ok(nc.skipped === "not_configured" && nc.results.length === 0, "run: not configured -> no-op");
    const run = await ob.runOffsiteBackupNow({
      env: env as any, stateDb, verticals: ["dental"], getTarget: () => target,
      deps: { ...deps, now: () => new Date("2026-10-12T04:00:05.000Z") },
    });
    ok(!run.skipped && run.results.length === 1 && run.results[0].ok, "run: dental backed up");
    const st = ob.getOffsiteBackupStatus({ env: env as any, stateDb });
    ok(st.configured && st.running === null && st.lastSuccessAt?.dental === "2026-10-12T04:00:05.000Z" && st.lastSuccessAt?.rfb === null,
      "status: configured, last success per DB from boot_job_state");
    ok(!JSON.stringify(st).includes(SECRET) && !JSON.stringify(st).includes("tid_LOCAL"), "status never contains credentials");
    const pub = ob.getOffsiteBackupHealth({ env: env as any, stateDb });
    ok(pub.configured && pub.lastSuccessAt?.dental === "2026-10-12T04:00:05.000Z" && pub.lastBackupOk.dental === true &&
      !/db\/dental\/|gzBytes|error/.test(JSON.stringify(pub)), "/health subset: timestamps and ok flags only, no keys/sizes/errors");
    const rr = await ob.runRestoreTestNow({ env: env as any, stateDb, verticals: ["dental"], getTarget: () => target, deps });
    ok(rr.results[0]?.ok === true && ob.getOffsiteBackupStatus({ env: env as any, stateDb }).lastRestoreOkAt?.dental !== null, "run: restore test recorded");
    stateDb.close();

    // scheduler tick: once per night in 04–05 UTC, restore test on Sunday, catch-up after a missed tick
    ob.__resetOffsiteBackupForTesting();
    const tickDb = new Database(":memory:");
    let tickNow = new Date("2026-10-10T04:10:00.000Z"); // Saturday
    const tick = ob.createOffsiteBackupTick({
      getStateDb: () => tickDb,
      now: () => tickNow,
      run: { env: env as any, verticals: ["dental"], getTarget: () => target, deps: { ...deps, now: () => tickNow } },
    });
    const gets = () => fake.log.filter((l) => l.method === "GET" && l.key.endsWith(".db.gz")).length;
    p0 = putsOf();
    await tick();
    ok(putsOf() - p0 === 1, "tick at 04:10 Saturday: one backup");
    tickNow = new Date("2026-10-10T04:25:00.000Z");
    await tick();
    ok(putsOf() - p0 === 1, "tick at 04:25: no second backup that night");
    tickNow = new Date("2026-10-10T12:00:00.000Z");
    await tick();
    ok(putsOf() - p0 === 1, "tick at noon: nothing");
    const g0 = gets();
    tickNow = new Date("2026-10-11T05:40:00.000Z"); // Sunday, late in the window (e.g. after a restart)
    await tick();
    ok(putsOf() - p0 === 2 && gets() - g0 === 1, "tick at 05:40 Sunday: catches up the backup, then runs the restore test");
    ok(ob.getOffsiteBackupStatus({ env: env as any, stateDb: tickDb }).lastRestoreOkAt?.dental === "2026-10-11T05:40:00.000Z", "tick: restore test stamped");
    ok((await ob.runOffsiteBackupNow({ env: {} as any, stateDb: tickDb })).skipped === "not_configured", "tick/run without secrets stays a no-op");
    tickDb.close();

    // a manual success at 14 UTC must not skip the next night (review round 3)
    ob.__resetOffsiteBackupForTesting();
    const manDb = new Database(":memory:");
    tickNow = new Date("2026-10-15T14:00:00.000Z");
    const man = await ob.runOffsiteBackupNow({ env: env as any, stateDb: manDb, verticals: ["dental"], getTarget: () => target, deps: { ...deps, now: () => tickNow } });
    ok(man.results[0]?.ok === true, "manual run at 14:00 succeeded");
    const tick3 = ob.createOffsiteBackupTick({
      getStateDb: () => manDb,
      now: () => tickNow,
      run: { env: env as any, verticals: ["dental"], getTarget: () => target, deps: { ...deps, now: () => tickNow } },
    });
    p0 = putsOf();
    tickNow = new Date("2026-10-16T04:05:00.000Z");
    await tick3();
    ok(putsOf() - p0 === 1, "night after a 14:00 manual run: the scheduled backup still runs");
    tickNow = new Date("2026-10-16T04:20:00.000Z");
    await tick3();
    ok(putsOf() - p0 === 1, "…and only once that night");
    manDb.close();

    // a failed night: one retry later in the window, then no more attempts that night
    ob.__resetOffsiteBackupForTesting();
    const failDb = new Database(":memory:");
    tickNow = new Date("2026-10-13T04:05:00.000Z");
    const tick2 = ob.createOffsiteBackupTick({
      getStateDb: () => failDb,
      now: () => tickNow,
      run: { env: env as any, verticals: ["dental"], getTarget: () => target, deps: { ...deps, now: () => tickNow } },
    });
    fake.state.failPut = true;
    p0 = putsOf();
    await tick2();
    ok(putsOf() - p0 === 3, "failed night: first scheduled attempt (3 PUT tries)");
    tickNow = new Date("2026-10-13T04:20:00.000Z");
    await tick2();
    ok(putsOf() - p0 === 6, "failed night: one retry at the next tick");
    tickNow = new Date("2026-10-13T04:35:00.000Z");
    await tick2();
    ok(putsOf() - p0 === 6, "failed night: no third attempt");
    fake.state.failPut = false;
    tickNow = new Date("2026-10-14T04:05:00.000Z");
    await tick2();
    ok(putsOf() - p0 === 7 && ob.getOffsiteBackupStatus({ env: env as any, stateDb: failDb }).lastSuccessAt?.dental === "2026-10-14T04:05:00.000Z",
      "next night: backed up again");
    failDb.close();
  } finally {
    try { live.close(); } catch { /* ignore */ }
    fake.server.closeAllConnections(); // keep-alive sockets from the client agent
    await new Promise<void>((r) => fake.server.close(() => r()));
    ob.__resetOffsiteBackupForTesting();
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
  }
  return { passed, failed, failures };
}
