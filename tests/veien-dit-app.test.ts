/**
 * veien-dit-app.test.ts — «Veien dit» in the running app (A2A dev-request
 * 2026-12-25-veien-dit-kart-paa-profilene, slice S2): what the tests of the
 * routes alone (src/routes/veien-dit-api.test.ts) cannot see, since every
 * middleware, limiter and log of src/index.ts is in play here.
 *
 *   1. (AK7) a known position is sent to both platforms, on every way through:
 *      answered, «ingen», unknown id, refused body, broken JSON, a router that
 *      hangs up. The app is stopped, and its whole output and every file it
 *      wrote (three databases) are searched for the position.
 *   2. (AK4) the platform whose flag is off answers as an unknown address.
 *   3. (S3a) the app started again with the flags the other way round:
 *      Opplevagent answers, Rett fra Bonden does not.
 *
 * Builds the test environment's data and starts the real app on it, as
 * rfb-ai-surfaces-contract.test.ts does. The router is a local stub: a
 * self-hosted OSRM (ROUTING_PROVIDER), which is asked as Mapbox is.
 *
 * Standalone: npx tsx tests/veien-dit-app.test.ts
 * In the gate: tests/test.ts calls runVeienDitAppTests().
 */

import { spawn, type ChildProcess } from "child_process";
import * as fs from "fs";
import * as http from "http";
import type { AddressInfo } from "net";
import * as os from "os";
import * as path from "path";
import Database from "better-sqlite3";
import { ENV_FILE, buildAppEnv, parseEnvFile, tsxCli } from "../scripts/testmiljo/launch";
import { baseEnv, cannotSpawn, freePort, installEmergencyCleanup, runSeed, spawnFailureVerdict, stopChild, type TestSummary } from "./testmiljo-ci.test";

const REPO_ROOT = path.resolve(__dirname, "..");
const RFB_HOST = "rettfrabonden.localhost";
const OA_HOST = "opplevagent.localhost";
const VAREBOD = "00000000-0000-4000-8001-000000000003";
const BRYGGERI = "00000000-0000-4000-8006-000000000002";
const CHROME = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const POS = { lat: 60.4387261, lng: 10.7193482 };
/** The position as sent, and as the router gets it. */
const TRACES = ["60.43872", "10.71934", "60.439", "10.719"];

function filesUnder(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    return e.isDirectory() ? filesUnder(p) : e.isFile() ? [p] : [];
  });
}

/** Files that hold a trace, as text or as the 8 bytes SQLite stores a number in. */
function filesWithTrace(dir: string): string[] {
  const needles = TRACES.map((t) => Buffer.from(t));
  for (const n of [POS.lat, POS.lng, 60.439, 10.719]) { const b = Buffer.alloc(8); b.writeDoubleBE(n); needles.push(b); }
  return filesUnder(dir).filter((f) => { const data = fs.readFileSync(f); return needles.some((n) => data.includes(n)); }).map((f) => path.basename(f));
}

export async function runVeienDitAppTests(opts: { log?: boolean } = {}): Promise<TestSummary> {
  let passed = 0;
  let failed = 0;
  const failures: string[] = [];
  const check = (cond: boolean, label: string, detail: unknown = ""): void => {
    if (cond) { passed++; if (opts.log) console.log(`  ok ${label}`); return; }
    failed++;
    failures.push(`${label} ${typeof detail === "string" ? detail : JSON.stringify(detail)}`.slice(0, 1500));
    if (opts.log) console.log(`  FAIL ${failures[failures.length - 1]}`);
  };

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "veien-dit-app-"));
  const dir = path.join(tmpRoot, ".testmiljo");
  let child: ChildProcess | null = null;
  const removeCleanup = installEmergencyCleanup(tmpRoot, () => child);
  const asked: string[] = [];
  let hangUp = false;
  const router = http.createServer((req, res) => {
    asked.push(String(req.url));
    if (hangUp) { req.socket.destroy(); return; }
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ routes: [{
      distance: 51_200, duration: 2700, geometry: { coordinates: [[10.8, 60.5], [11.0, 60.7], [11.07, 60.79]] }, legs: [{ steps: [{ mode: "driving" }] }],
    }] }));
  });

  try {
    fs.mkdirSync(dir);
    const seed = await runSeed(dir, { ...baseEnv(process.env), NODE_ENV: "development" });
    if (seed.spawnError && cannotSpawn(seed.spawnError) && spawnFailureVerdict(seed.spawnError) === "skip") {
      console.log(`  veien-dit-app: SKIPPED — this machine cannot start a child process (${seed.spawnError.code})`);
      return { passed, failed, failures };
    }
    check(seed.code === 0, "vda-0: the test data is built", (seed.stderr || seed.stdout).slice(-800));
    if (seed.code !== 0) return { passed, failed, failures };
    const db = new Database(path.join(dir, "lokal.db"));
    db.prepare("UPDATE agents SET geo_precision = 'address', lat = 60.794523, lng = 11.067923 WHERE id = ?").run(VAREBOD);
    db.close();
    const oaDb = new Database(path.join(dir, "experiences.db"));
    oaDb.prepare("UPDATE experience_providers SET geocode_confidence = 'high' WHERE id = ?").run(BRYGGERI);
    oaDb.close();
    check(filesWithTrace(dir).length === 0, "vda-0b: the test data does not have the position from before", filesWithTrace(dir));

    await new Promise<void>((resolve) => router.listen(0, "127.0.0.1", () => resolve()));
    const port = await freePort();
    const fileEnv = parseEnvFile(fs.readFileSync(ENV_FILE, "utf8"));
    Object.assign(fileEnv, {
      PORT: String(port), HOST: "127.0.0.1", BASE_URL: `http://${RFB_HOST}:${port}`, TESTMILJO: "1",
      DB_PATH: path.join(dir, "lokal.db"), DENTAL_DB_PATH: path.join(dir, "dental.db"), EXPERIENCES_DB_PATH: path.join(dir, "experiences.db"),
      VEIEN_DIT_RFB_ENABLED: "1", VEIEN_DIT_OPPLEVAGENT_ENABLED: "0",
      ROUTING_PROVIDER: "osrm", OSRM_BASE_URL: `http://127.0.0.1:${(router.address() as AddressInfo).port}`,
    });
    const output: string[] = [];
    const send = (host: string, p: string, payload: string | null, headers: Record<string, string> = {}) =>
      new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }>((resolve, reject) => {
        const req = http.request({
          host: "127.0.0.1", port, path: p, method: payload === null ? "GET" : "POST", agent: false,
          headers: { Host: `${host}:${port}`, "User-Agent": CHROME, ...(payload === null ? {} : { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) }), ...headers },
        }, (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (c: Buffer) => chunks.push(c));
          res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString("utf8") }));
        });
        req.setTimeout(30_000, () => req.destroy(new Error("timeout")));
        req.on("error", reject);
        req.end(payload ?? undefined);
      });

    /** Starts the app and waits until it answers. */
    const start = async (): Promise<boolean> => {
      const app = child = spawn(process.execPath, [tsxCli(), path.join(REPO_ROOT, "src", "index.ts")], {
        cwd: REPO_ROOT, env: buildAppEnv(baseEnv(process.env), fileEnv), stdio: ["ignore", "pipe", "pipe"], detached: process.platform !== "win32",
      });
      let spawnError: Error | null = null;
      app.on("error", (e) => { spawnError = e; });
      for (const stream of [app.stdout!, app.stderr!]) stream.on("data", (d) => { output.push(String(d)); });
      const deadline = Date.now() + 90_000;
      while (Date.now() < deadline && !spawnError && app.exitCode === null && app.signalCode === null) {
        try { if ((await send(RFB_HOST, "/health", null)).status === 200) return true; } catch { /* not listening yet */ }
        await new Promise((r) => setTimeout(r, 150));
      }
      return false;
    };
    const healthy = await start();
    check(healthy, "vda-1: the app answers", output.join("").slice(-1200));
    if (!healthy) return { passed, failed, failures };

    // ── 1. Every way through on the platform that is on ──
    const RFB = "/api/marketplace/veien-dit";
    const OA = "/api/opplevelser/veien-dit";
    const body = (id: string, extra: object = {}) => JSON.stringify({ id, ...POS, ...extra });
    const answered = await send(RFB_HOST, RFB, body(VAREBOD), { Origin: `http://${RFB_HOST}:${port}`, "Sec-Fetch-Site": "same-origin" });
    check(answered.status === 200 && answered.body.startsWith('{"resultat":"rute"') && answered.headers["cache-control"] === "no-store", "vda-2: the answer with a line, no-store", answered);
    check(asked.length === 1 && asked[0].startsWith("/route/v1/driving/10.719,60.439;11.067923,60.794523?"), "vda-3: the router got the rounded position", asked);
    hangUp = true;
    const silent = await send(RFB_HOST, RFB, body(VAREBOD));
    check(silent.status === 200 && silent.body === '{"resultat":"ingen"}' && asked.length === 2, "vda-4: the router hangs up: «ingen»", silent);
    check((await send(RFB_HOST, RFB, body("finnes-ikke"))).status === 404, "vda-5: an unknown id");
    check((await send(RFB_HOST, RFB, body(VAREBOD), { Origin: "https://example.invalid" })).status === 403, "vda-6: another site");
    check((await send(RFB_HOST, RFB, body(VAREBOD, { x: 1 }))).status === 400, "vda-7: an unknown field");
    const broken = `{"id":"${VAREBOD}","lat":${POS.lat},"lng":${POS.lng},}`;
    for (const p of [RFB, `/en${RFB}`]) {
      const r = await send(RFB_HOST, p, broken);
      check(r.status === 400 && r.body === '{"feil":"ugyldig"}', `vda-8: ${p}: broken JSON is refused with a code`, r);
    }
    check((await send(RFB_HOST, RFB, body(VAREBOD), { "User-Agent": "ChatGPT-User/1.0" })).body === '{"resultat":"ingen"}', "vda-9: an assistant's fetcher");

    // ── 2. The platform that is off ──
    const unknown = OA.replace("veien-dit", "finnes-ikke");
    const plain = (r: { status: number; headers: http.IncomingHttpHeaders; body: string }, p: string) => {
      const h = Object.fromEntries(Object.entries(r.headers).filter(([k]) => !/^(date|content-length|ratelimit-.*)$/.test(k)));
      return JSON.stringify([r.status, h, r.body.split(p).join("<path>")]);
    };
    const [off, never] = [await send(OA_HOST, OA, body("x")), await send(OA_HOST, unknown, body("x"))];
    check(off.status === 404 && plain(off, OA) === plain(never, unknown), "vda-10: flag off: as an unknown address", { off: plain(off, OA), never: plain(never, unknown) });
    check(asked.length === 2, "vda-11: nothing else asked the router", asked);

    // ── 3. The other way round ──
    await stopChild(child!);
    hangUp = false;
    Object.assign(fileEnv, { VEIEN_DIT_RFB_ENABLED: "0", VEIEN_DIT_OPPLEVAGENT_ENABLED: "1" });
    const again = await start();
    check(again, "vda-15: the app answers with Opplevagent on", output.join("").slice(-1200));
    if (!again) return { passed, failed, failures };
    const drinks = await send(OA_HOST, OA, body(BRYGGERI), { Origin: `http://${OA_HOST}:${port}`, "Sec-Fetch-Site": "same-origin" });
    check(drinks.status === 200 && drinks.body.startsWith('{"resultat":"rute"') && drinks.headers["cache-control"] === "no-store" && asked.length === 3, "vda-16: Opplevagent's profile is answered with a line", { drinks, asked });
    check((await send(OA_HOST, OA, body(VAREBOD))).status === 404, "vda-17: and a producer of Rett fra Bonden is unknown there");
    check((await send(RFB_HOST, RFB, body(VAREBOD))).status === 404 && (await send(RFB_HOST, `${RFB}/tall`, JSON.stringify({ id: VAREBOD, kind: "aapnet" }))).status === 404, "vda-18: Rett fra Bonden's addresses are 404");

    // Past the writers that flush on a timer; the rest is written when the app stops.
    await new Promise((r) => setTimeout(r, 1500));
    await stopChild(child!);
    const text = output.join("");
    check(text.includes("[veien-dit] router did not answer"), "vda-12: the failure is in the log …");
    check(TRACES.every((t) => !text.includes(t)), "vda-13: … and the position is not, on any way through", text.split("\n").filter((l) => TRACES.some((t) => l.includes(t))));
    check(filesWithTrace(dir).length === 0, "vda-14: no file the app wrote has the position", filesWithTrace(dir));
  } catch (err: any) {
    failed++;
    failures.push("unexpected error: " + String(err?.stack || err));
  } finally {
    if (child) await stopChild(child);
    router.closeAllConnections();
    await new Promise<void>((resolve) => { router.close(() => resolve()); });
    removeCleanup();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
  return { passed, failed, failures };
}

if (require.main === module) {
  runVeienDitAppTests({ log: true }).then((r) => {
    console.log(`veien-dit-app: ${r.passed} passed, ${r.failed} failed`);
    process.exit(r.failed > 0 ? 1 : 0);
  });
}
