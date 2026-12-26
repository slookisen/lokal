/**
 * testmiljo.test.ts — the local test environment (src/testmiljo).
 *
 * dev-request 2026-11-25-testmiljo-lokal-kopi-med-testdata-foer-prodsetting
 * (points 2, 3 and 4; AK3 and AK4).
 *
 * Covers:
 *   g1-g9   the switch: off by default, on only for TESTMILJO=1 outside
 *           production; in production the variable is ignored and logged and
 *           never stops boot; outside it, boot is refused for a wrong value /
 *           mail credentials / no own database files / a network listen
 *           address; loopback check.
 *   s1-s3   wiring: the boot check is the first import of src/index.ts; the
 *           rate limiters are skipped in the test environment only; the
 *           modules src/index.ts imports from here load no app module.
 *   h1-h6   local host names: mapping, production URLs rewritten in Location
 *           and HTML only, self-removing service worker, no effect when off.
 *   o1-o6   outbound guard: a non-loopback connection is refused before DNS
 *           (net, tls, http and https; global fetch too when run standalone,
 *           since the suite stubs fetch), loopback passes, uninstall restores.
 *   x1-x5   outbox: capture, list, read, clear; EmailService uses it in the
 *           test environment and is unchanged outside it; the launcher's reset
 *           removes the outbox file the app writes.
 *   r1-r9   /testmiljo pages over a real HTTP server: 404 when off, 403 for a
 *           non-loopback peer, a foreign Host, a proxy header or a cross-site
 *           write, owner
 *           list per site, same-origin login redirect, refusals, outbox pages
 *           with the e-mail in a sandboxed frame, no policy header of its
 *           own, nothing mounted when off.
 *   d1-d4   the real dependencies against in-memory databases: owners are
 *           read from verified claims, and login issues an ordinary unused
 *           login link (no session is written directly).
 *   f1-f5   the flag file (point 2, «flaggfilen»): testmiljo.env sets each
 *           key once, lists every feature flag the app code reads, and has
 *           fly.toml [env]'s value for each flag set there, except the
 *           listed network/timer jobs (FLAG_FILE_PROD_EXCEPTIONS).
 *
 * Standalone: npx tsx src/testmiljo/testmiljo.test.ts
 * Wired into tests/test.ts via runTestmiljoTests().
 */

import fs from "fs";
import http from "http";
import https from "https";
import net from "net";
import os from "os";
import path from "path";
import tls from "tls";

export interface TestSummary {
  passed: number;
  failed: number;
  failures: string[];
}

const ENV_KEYS = [
  "TESTMILJO", "NODE_ENV", "FLY_APP_NAME", "FLY_MACHINE_ID", "FLY_ALLOC_ID", "SMTP_HOST", "SMTP_PORT", "SMTP_USER", "SMTP_PASS",
  "DB_PATH", "DENTAL_DB_PATH", "EXPERIENCES_DB_PATH", "EMAIL_FORCE_DRY_RUN", "TESTMILJO_RATE_LIMITS", "HOST",
] as const;

// ── The flag file (f1-f5) ──────────────────────────────────────────────────

/**
 * A feature-flag name: on/off switches (`*_ENABLED`, `*_DISABLED`, `ENABLE_*`,
 * `RFB_DISABLE_*`, `*_LIVE`, `*_PAUSED`, `*_GATE`, `*_SYNC`, `*_OVERRIDE`,
 * `*_DRY_RUN`, `*_ENFORCE*`, `SKIP_*`), modes (`*_MODE`) and the owner-feature
 * and pilot lists (`OWNER_FEATURE(S)_*`, `*_ALLOWED_*`).
 */
const FLAG_NAME_RE = /(_ENABLED|_DISABLED|_LIVE|_PAUSED|_GATE|_MODE|_SYNC|_OVERRIDE|_DRY_RUN)$|_ENFORCE(_|$)|^(ENABLE|DISABLE|SKIP)_|_DISABLE_|^OWNER_FEATURES?_|_ALLOWED_/;

/** Flag-type switches whose names do not follow the patterns above (each must still be read in src). */
export const FLAG_FILE_EXTRA_FLAGS = [
  "ANALYTICS_ROLLUP_READ", "BRREG_VERIFY_ON_REGISTER", "DENTAL_PUBLIC_CATALOG_CLASS_FILTER", "DENTAL_REPEAT_PARK_TO_REVIEW",
  "GARDSSALG_OUTREACH_EXCLUDE_OWNED", "OPPLEVAGENT_PLACEHOLDER_NOINDEX", "RFB_NAME_FTS", "TRIGGER_REQUIRE_SIGNATURE",
  "WRITE_GUARD_FETCH_METADATA",
] as const;

/** Upper-case string literals that match FLAG_NAME_RE but are not environment variables. */
const NOT_ENV_LITERALS = new Set([
  "SERVICE_DISABLED", // a Google API error reason (services/search-console-fetch.ts)
]);

/**
 * Flags fly.toml [env] sets that testmiljo.env deliberately sets otherwise.
 * Only network / LLM / timer jobs belong here.
 */
export const FLAG_FILE_PROD_EXCEPTIONS: Record<string, string> = {
  RFB_ENRICHMENT_NIGHTLY_ENABLED: "nightly enrichment fetches web pages and calls an LLM",
  VERIFIER_SCHEDULER_ENABLED: "the verifier fetches producers' websites on a timer",
  DENTAL_VERIFIER_SCHEDULER_ENABLED: "the dental verifier fetches clinics' websites and Brreg on a timer",
  DENTAL_TRIAGE_JOB_ENABLED: "the dental triage job reads Brreg and clinic homepages on a timer",
  DENTAL_TRIAGE_JUDGEMENT_JOB_ENABLED: "the dental triage judgement job reads judgement files from GitHub on a timer",
  CATALOG_SYNC_SCHEDULER_ENABLED: "the catalog sync fetches web shops on a timer",
  INDEXNOW_SYNC_ENABLED: "pings IndexNow (search engines) on a timer",
  RFB_WD_HEADLESS_FALLBACK_ENABLED: "starts a headless browser against websites (child process, outside the outbound guard)",
  HOMEPAGE_PROVENANCE_HEADLESS_FALLBACK_ENABLED: "starts a headless browser against websites (child process, outside the outbound guard)",
  RFB_SECOND_LINE_VERIFICATION_ENABLED: "the second-line check calls an LLM",
  GS_SECOND_LINE_VERIFICATION_ENABLED: "the gårdssalg second-line check calls an LLM",
  CLAIM_AUTO_ASSESSMENT_ENABLED: "each new claim fetches the farm's website, Brreg, RDAP and DNS",
  RFB_DEBIO_CERT_DETAIL_SYNC: "calls Debio's register and certificate API on a 6-hour timer",
  EXPERIENCE_ORGNR_JOB_ENABLED: "the org.nr job (step 3n) looks providers up in Brreg on a daily timer",
  GARDSSALG_WEBSITE_VERIFICATION_JOB_ENABLED: "the website verification job (step 3f) fetches providers' websites on a daily timer",
  GARDSSALG_WEBSITE_REVIEW_QUEUE_PARK_JOB_ENABLED: "the review-queue park job (step 3m) writes on a daily timer",
  GARDSSALG_GUEST_CONTACT_SWEEP_LIVE: "the guest-contact sweep deletes contact data on a daily timer",
  EXPERIENCE_FACTS_PROPOSALS_JOB_ENABLED: "the catalogue facts proposals job reads proposal files from GitHub and fetches providers' pages on an hourly timer",
};

/**
 * Every feature-flag name the app code reads: `process.env.X`, `env.X`,
 * `env["X"]`, and names held in string literals (a name constant such as
 * `const OWNER_PAUSE_FLAG = "OWNER_PAUSE_ENABLED"`, or a helper call such as
 * `ownerFlagMode("PRODUCT_IMPORT_ENABLED")`). src/**\/*.ts without tests.
 */
export function extractCodeFlags(srcDir: string): Set<string> {
  const found = new Set<string>();
  const patterns = [/\benv\.([A-Z][A-Z0-9_]+)\b/g, /\benv\[\s*["'`]([A-Z][A-Z0-9_]+)["'`]\s*\]/g, /["'`]([A-Z][A-Z0-9_]+)["'`]/g];
  const walk = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, entry.name);
      if (entry.isDirectory()) { if (entry.name !== "node_modules") walk(p); continue; }
      if (!entry.name.endsWith(".ts") || entry.name.endsWith(".test.ts") || entry.name.endsWith(".d.ts")) continue;
      const text = fs.readFileSync(p, "utf8");
      for (const re of patterns) {
        re.lastIndex = 0;
        let m: RegExpExecArray | null;
        while ((m = re.exec(text))) if (FLAG_NAME_RE.test(m[1]) && !NOT_ENV_LITERALS.has(m[1])) found.add(m[1]);
      }
      for (const name of FLAG_FILE_EXTRA_FLAGS) if (new RegExp(`\\b${name}\\b`).test(text)) found.add(name);
    }
  };
  walk(srcDir);
  return found;
}

/** testmiljo.env as KEY=VALUE (the launcher's rules), plus every key set more than once. */
export function parseFlagFile(text: string): { values: Record<string, string>; duplicates: string[] } {
  const values: Record<string, string> = {};
  const duplicates: string[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    if (key in values) duplicates.push(key);
    values[key] = line.slice(eq + 1).trim();
  }
  return { values, duplicates };
}

/** fly.toml's [env] table: `KEY = 'value'` / `KEY = "value"` lines. */
export function parseFlyEnv(toml: string): Record<string, string> {
  const out: Record<string, string> = {};
  let inEnv = false;
  for (const raw of toml.split(/\r?\n/)) {
    const line = raw.trim();
    if (line.startsWith("[")) { inEnv = line === "[env]"; continue; }
    if (!inEnv || !line || line.startsWith("#")) continue;
    const m = /^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(?:'([^']*)'|"([^"]*)")/.exec(line);
    if (m) out[m[1]] = m[2] ?? m[3] ?? "";
  }
  return out;
}

export async function runTestmiljoTests(opts: { log?: boolean; realFetch?: boolean } = {}): Promise<TestSummary> {
  const log = opts.log ?? false;
  let passed = 0;
  let failed = 0;
  const failures: string[] = [];

  function assertTrue(cond: boolean, label: string): void {
    if (cond) { passed++; if (log) console.log(`  ok ${label}`); }
    else { failed++; failures.push(`✗ ${label}`); if (log) console.log(`  ✗ ${label}`); }
  }
  function assertEq(actual: unknown, expected: unknown, label: string): void {
    if (JSON.stringify(actual) === JSON.stringify(expected)) { passed++; if (log) console.log(`  ok ${label}`); }
    else {
      failed++;
      const msg = `✗ ${label}\n    expected: ${JSON.stringify(expected)}\n    actual:   ${JSON.stringify(actual)}`;
      failures.push(msg);
      if (log) console.log("  " + msg);
    }
  }

  const savedEnv: Record<string, string | undefined> = {};
  for (const key of ENV_KEYS) savedEnv[key] = process.env[key];
  function restoreEnv(): void {
    for (const key of ENV_KEYS) {
      if (savedEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedEnv[key];
    }
  }
  /** process.env as the test environment sees it: on, not production, own database files. */
  function enterTestmiljo(dbDir: string): void {
    process.env.TESTMILJO = "1";
    process.env.NODE_ENV = "test";
    for (const key of ["FLY_APP_NAME", "FLY_MACHINE_ID", "FLY_ALLOC_ID", "SMTP_HOST", "SMTP_PORT", "SMTP_USER", "SMTP_PASS", "TESTMILJO_RATE_LIMITS"]) delete process.env[key];
    process.env.DB_PATH = path.join(dbDir, "lokal.db");
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "testmiljo-test-"));

  const guard = require("./guard") as typeof import("./guard");
  const hosts = require("./hosts") as typeof import("./hosts");
  const outbound = require("./outbound-guard") as typeof import("./outbound-guard");
  const outbox = require("./outbox") as typeof import("./outbox");
  const routerMod = require("./router") as typeof import("./router");

  try {
    // ── g: the switch ─────────────────────────────────────────────────
    const dbs = { DB_PATH: "/t/lokal.db", DENTAL_DB_PATH: "/t/dental.db", EXPERIENCES_DB_PATH: "/t/experiences.db" };
    const throws = (env: NodeJS.ProcessEnv): string => {
      try { guard.assertTestmiljoBootSafe(env); return ""; } catch (err) { return String((err as Error).message); }
    };
    assertTrue(!guard.isTestmiljo({}) && guard.testmiljoBootProblems({}).length === 0 && throws({ NODE_ENV: "production", FLY_APP_NAME: "lokal" }) === "",
      "g1 unset: off, and production boots untouched");
    assertTrue(guard.isTestmiljo({ TESTMILJO: "1", ...dbs }) && throws({ TESTMILJO: "1", ...dbs }) === "", "g2 TESTMILJO=1 with own databases: on, boot allowed");
    for (const production of [{ NODE_ENV: "production" }, { FLY_APP_NAME: "x" }, { FLY_MACHINE_ID: "x" }, { FLY_ALLOC_ID: "x" }]) {
      for (const value of ["1", "true", "0"]) {
        // Everything that would refuse a local boot is present too: production still starts.
        const env: NodeJS.ProcessEnv = { TESTMILJO: value, SMTP_HOST: "smtp.example", HOST: "0.0.0.0", ...production };
        assertTrue(!guard.isTestmiljo(env) && throws(env) === "" && guard.testmiljoBootProblems(env).length === 0 && /IGNORED/.test(String(guard.testmiljoProductionNotice(env))),
          `g3 ${Object.keys(production)[0]} with TESTMILJO=${value}: off, boot not refused, and the notice says it is ignored`);
      }
    }
    assertEq([guard.testmiljoProductionNotice({ NODE_ENV: "production", FLY_APP_NAME: "lokal" }), guard.testmiljoProductionNotice({ TESTMILJO: "1", ...dbs }), guard.testmiljoProductionNotice({})],
      [null, null, null], "g4 no notice without the variable, or outside production");
    {
      // boot.ts itself, as production would load it with the variable set.
      const bootPath = require.resolve("./boot");
      const connectBefore = net.Socket.prototype.connect;
      const errorSpy = console.error;
      const logSpy = console.log;
      const errors: string[] = [];
      const logs: string[] = [];
      let threw = "";
      delete require.cache[bootPath];
      process.env.TESTMILJO = "1";
      process.env.NODE_ENV = "production";
      delete process.env.HOST;
      console.error = (...args: unknown[]) => { errors.push(args.map(String).join(" ")); };
      console.log = (...args: unknown[]) => { logs.push(args.map(String).join(" ")); };
      try {
        require("./boot");
      } catch (err) {
        threw = String((err as Error).message);
      } finally {
        console.error = errorSpy;
        console.log = logSpy;
        delete require.cache[bootPath];
        restoreEnv();
      }
      assertEq([threw, errors.length, /TESTMILJO is set in production and is IGNORED/.test(errors[0] ?? ""), logs.length, net.Socket.prototype.connect === connectBefore, process.env.HOST === savedEnv.HOST],
        ["", 1, true, 0, true, true], "g4 booted in production with the variable set: one error line, no throw, nothing installed");
    }
    for (const value of ["true", "0", "on", "yes"]) {
      assertTrue(!guard.isTestmiljo({ TESTMILJO: value, ...dbs }) && /exactly/.test(throws({ TESTMILJO: value, ...dbs })), `g5 TESTMILJO=${value}: off, boot refused (not silently ignored)`);
    }
    for (const smtp of ["SMTP_HOST", "SMTP_USER", "SMTP_PASS"]) {
      assertTrue(new RegExp(smtp).test(throws({ TESTMILJO: "1", [smtp]: "x", ...dbs })), `g6 ${smtp} set: boot refused`);
    }
    for (const key of Object.keys(dbs)) {
      const env: NodeJS.ProcessEnv = { TESTMILJO: "1", ...dbs };
      delete env[key];
      assertTrue(new RegExp(key).test(throws(env)), `g7 ${key} missing: boot refused`);
    }
    assertEq(["127.0.0.1", "127.8.9.10", "::1", "::ffff:127.0.0.1", "10.0.0.5", "192.168.1.20", "fdaa:0:1::3", "::ffff:10.0.0.5", "", undefined].map((a) => guard.isLoopbackAddress(a)),
      [true, true, true, true, false, false, false, false, false, false], "g8 loopback addresses only");

    for (const host of ["0.0.0.0", "::", "192.168.1.20", "minmaskin.lan"]) {
      assertTrue(/HOST=/.test(throws({ TESTMILJO: "1", HOST: host, ...dbs })), `g9 HOST=${host}: boot refused`);
    }
    assertEq(["127.0.0.1", "localhost", "::1", ""].map((host) => throws({ TESTMILJO: "1", HOST: host, ...dbs })), ["", "", "", ""], "g9 a loopback or unset HOST: boot allowed");

    // ── s: wiring ─────────────────────────────────────────────────────
    {
      const indexSource = fs.readFileSync(path.join(__dirname, "..", "index.ts"), "utf8");
      const firstImport = indexSource.split(/\r?\n/).find((line) => /^import\b/.test(line));
      assertEq(firstImport, 'import "./testmiljo/boot";', "s1 the boot check is the first import of src/index.ts");
    }
    {
      // src/index.ts imports guard, hosts and router near its top (boot, which
      // it imports first, pulls in outbound-guard). An eager import of an app
      // module from any of them would move that module, and what it imports,
      // ahead of its usual place in production's boot order.
      const EAGER_APP_IMPORT = [
        /^import\s+(?!type\b)(?:[^;'"]*?\sfrom\s+)?["']\.\.\//m, // named, default, namespace, multi-line and side-effect imports
        /^import\s+\w+\s*=\s*require\(\s*["']\.\.\//m,
        /^export\s+(?!type\b)(?:\*|\{[^}]*\})[^;'"]*?\sfrom\s+["']\.\.\//m,
        /^(?:const|let|var)\s[^\n;]*=\s*require\(\s*["']\.\.\//m, // a require at column 0 runs at import
      ];
      const sources = fs.readdirSync(__dirname).filter((file) => file.endsWith(".ts") && !file.endsWith(".test.ts") && !file.endsWith(".d.ts")).sort();
      const eager = sources.filter((file) => {
        const text = fs.readFileSync(path.join(__dirname, file), "utf8");
        return EAGER_APP_IMPORT.some((pattern) => pattern.test(text));
      });
      const wouldCatch = ['import { a } from "../x";', 'import {\n  a,\n  b,\n} from "../x";', 'import "../x";', 'import x = require("../x");', 'export { a } from "../x";', 'export * from "../x";', 'const x = require("../x");', 'import d, { type T } from "../x";']
        .map((sample) => EAGER_APP_IMPORT.some((pattern) => pattern.test(sample)));
      const wouldAllow = ['import type { A } from "../x";', 'import { a } from "./x";', 'import fs from "fs";', '  const { a } = require("../x");', 'export function f() {\n  return require("../x");\n}', 'export type { A } from "../x";']
        .map((sample) => EAGER_APP_IMPORT.some((pattern) => pattern.test(sample)));
      assertEq([sources.includes("router.ts") && sources.includes("boot.ts") && sources.length >= 6, wouldCatch, wouldAllow],
        [true, wouldCatch.map(() => true), wouldAllow.map(() => false)], "s3 the scan reads every module in the folder and tells eager app imports from lazy and type-only ones");
      assertEq(eager, [], "s3 the modules index.ts imports from src/testmiljo import no app module eagerly");
    }
    {
      const express = require("express") as typeof import("express");
      const { rfbClaimRequestLimiter } = require("../middleware/security") as typeof import("../middleware/security");
      const app = express();
      app.get("/limited", rfbClaimRequestLimiter, (_req: any, res: any) => res.send("ok"));
      const server = http.createServer(app);
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
      const port = (server.address() as net.AddressInfo).port;
      const hit = (): Promise<number> =>
        new Promise((resolve, reject) => {
          const req = http.request({ host: "127.0.0.1", port, method: "GET", path: "/limited", agent: false }, (res) => { res.resume(); res.on("end", () => resolve(res.statusCode ?? 0)); });
          req.on("error", reject);
          req.end();
        });
      const burst = async (): Promise<string> => {
        try { await rfbClaimRequestLimiter.resetKey("127.0.0.1"); } catch { /* ignore */ }
        const codes: number[] = [];
        try {
          for (let i = 0; i < 12; i++) codes.push(await hit());
        } finally {
          try { await rfbClaimRequestLimiter.resetKey("127.0.0.1"); } catch { /* ignore */ }
        }
        return `${codes.filter((c) => c === 200).length} ok, ${codes.filter((c) => c === 429).length} limited`;
      };
      try {
        enterTestmiljo(tmpDir);
        const inTest = await burst();
        process.env.TESTMILJO_RATE_LIMITS = "on";
        const inTestKept = await burst();
        delete process.env.TESTMILJO;
        delete process.env.TESTMILJO_RATE_LIMITS;
        const outside = await burst();
        assertEq([inTest, inTestKept, outside], ["12 ok, 0 limited", "10 ok, 2 limited", "10 ok, 2 limited"],
          "s2 the limiters are skipped in the test environment, kept with TESTMILJO_RATE_LIMITS=on, and unchanged outside it");
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
        restoreEnv();
      }
    }

    // ── h: local host names ───────────────────────────────────────────
    assertEq(["rettfrabonden.localhost", "opplevagent.localhost", "finn-tannlege.localhost", "OPPLEVAGENT.localhost", "localhost", "opplevagent.no", "evil.opplevagent.localhost"].map(hosts.prodHostFor),
      ["rettfrabonden.com", "opplevagent.no", "finn-tannlege.com", "opplevagent.no", null, null, null], "h1 local name → production name, nothing else");
    assertEq([hosts.splitHostPort("opplevagent.localhost:4310"), hosts.splitHostPort("localhost"), hosts.splitHostPort(undefined)],
      [{ hostname: "opplevagent.localhost", port: "4310" }, { hostname: "localhost", port: "" }, { hostname: "", port: "" }], "h2 host and port split");
    assertEq(
      hosts.rewriteProdUrls(
        'a href="https://opplevagent.no/kategori/gardssalg" b https://www.rettfrabonden.com/sok c http://finn-tannlege.com d https://opplevagent.no.example.com/x e kontakt@opplevagent.no f https://opplevagent.no',
        "4310",
      ),
      'a href="http://opplevagent.localhost:4310/kategori/gardssalg" b http://rettfrabonden.localhost:4310/sok c http://finn-tannlege.localhost:4310 d https://opplevagent.no.example.com/x e kontakt@opplevagent.no f http://opplevagent.localhost:4310',
      "h3 scheme-qualified production URLs are rewritten; look-alikes and bare names are not",
    );

    type FakeRes = { headers: Record<string, unknown>; body: unknown; ended: unknown; setHeader(n: string, v: any): any; getHeader(n: string): any; send(b?: unknown): any; end(b?: unknown): any };
    const fakeRes = (): FakeRes => {
      const res: FakeRes = {
        headers: {}, body: undefined, ended: undefined,
        setHeader(n, v) { this.headers[n.toLowerCase()] = v; return this; },
        getHeader(n) { return this.headers[n.toLowerCase()]; },
        send(b) { this.body = b; return this; },
        end(b) { this.ended = b; return this; },
      };
      return res;
    };
    const runHost = (hostHeader: string, pathName: string, extraHeaders: Record<string, string> = {}) => {
      const req: any = { headers: { host: hostHeader, ...extraHeaders }, path: pathName };
      const res = fakeRes();
      let nexted = false;
      hosts.testmiljoHostMiddleware()(req, res as any, () => { nexted = true; });
      return { req, res, nexted };
    };

    enterTestmiljo(tmpDir);
    {
      const { req, res, nexted } = runHost("opplevagent.localhost:4310", "/kategori/gardssalg", { "x-forwarded-host": "spoofed.example" });
      res.setHeader("Location", "https://opplevagent.no/kategori/gardssalg/eier/x/portal");
      res.setHeader("X-Other", "https://opplevagent.no/");
      res.send('<a href="https://rettfrabonden.com/">x</a>');
      assertTrue(nexted && req.headers["x-forwarded-host"] === "opplevagent.no" && req.headers[hosts.CLIENT_FORWARDED_HOST_MARK] === "1",
        "h4 the local name reaches the app as the production host; a client-sent X-Forwarded-Host is dropped and marked");
      assertEq([res.headers["location"], res.headers["x-other"], res.body],
        ["http://opplevagent.localhost:4310/kategori/gardssalg/eier/x/portal", "https://opplevagent.no/", '<a href="http://rettfrabonden.localhost:4310/">x</a>'],
        "h4 Location and HTML are rewritten, other headers are not");
      const json = runHost("rettfrabonden.localhost:4310", "/api/x");
      json.res.setHeader("Content-Type", "application/json; charset=utf-8");
      json.res.send('{"url":"https://rettfrabonden.com/p"}');
      assertEq(json.res.body, '{"url":"https://rettfrabonden.com/p"}', "h4 JSON bodies are left alone");
      const plain = runHost("localhost:4310", "/");
      assertTrue(plain.nexted && plain.req.headers["x-forwarded-host"] === undefined && plain.req.headers[hosts.CLIENT_FORWARDED_HOST_MARK] === undefined && json.req.headers[hosts.CLIENT_FORWARDED_HOST_MARK] === undefined,
        "h4 plain localhost is not mapped, and an ordinary request carries no mark");
    }
    {
      const sw = runHost("rettfrabonden.localhost:4310", "/sw.js");
      assertTrue(!sw.nexted && String(sw.res.ended).includes("registration.unregister") && /javascript/.test(String(sw.res.headers["content-type"])),
        "h5 /sw.js is a service worker that removes itself");
    }
    delete process.env.TESTMILJO;
    {
      const off = runHost("opplevagent.localhost:4310", "/sw.js", { "x-forwarded-host": "kept.example" });
      off.res.setHeader("Location", "https://opplevagent.no/x");
      assertTrue(off.nexted && off.req.headers["x-forwarded-host"] === "kept.example" && off.res.headers["location"] === "https://opplevagent.no/x" && off.res.ended === undefined,
        "h6 outside the test environment the middleware does nothing");
    }

    // ── o: outbound guard ─────────────────────────────────────────────
    assertEq(["localhost", "x.localhost", "127.0.0.1", "[::1]", "::ffff:127.0.0.1", "example.no", "127.0.0.1.example.no", "10.0.0.1"].map(outbound.isLoopbackHost),
      [true, true, true, true, true, false, false, false], "o1 loopback host names");
    assertEq([outbound.parseAllowList(" api.anthropic.com , .Example.NO ,,"), outbound.parseAllowList(undefined)], [["api.anthropic.com", ".example.no"], []], "o2 allow-list parsing");
    const allow = [".example.no", "api.anthropic.com"];
    assertEq(["api.anthropic.com", "x.api.anthropic.com", "example.no", "www.example.no", "notexample.no", "example.no.evil.com"].map((h) => outbound.hostAllowed(h, allow)),
      [true, false, true, true, false, false], "o3 exact host, or subdomains with a leading dot");
    assertEq(
      [outbound.connectTarget([{ host: "a.example", port: 443 }]), outbound.connectTarget([[{ host: "b.example", port: 80 }, null]]), outbound.connectTarget([8080, "c.example"]),
        outbound.connectTarget([8080]), outbound.connectTarget([{ path: "/tmp/sock" }]), outbound.connectTarget(["/tmp/sock"]), outbound.connectTarget([{ port: 25 }])],
      [{ host: "a.example", port: 443 }, { host: "b.example", port: 80 }, { host: "c.example", port: 8080 }, { host: "localhost", port: 8080 }, null, null, { host: "localhost", port: 25 }],
      "o4 connect() targets in every call form",
    );
    {
      const originalConnect = net.Socket.prototype.connect;
      outbound.resetOutboundAttempts();
      const uninstall = outbound.installOutboundGuard({ allow: [] });
      const local = net.createServer((socket) => socket.end());
      try {
        await new Promise<void>((resolve) => local.listen(0, "127.0.0.1", () => resolve()));
        const localPort = (local.address() as net.AddressInfo).port;
        const viaSocket = (connect: () => net.Socket): Promise<string> =>
          new Promise<string>((resolve) => {
            const socket = connect();
            socket.on("error", (err: any) => resolve(String(err?.code)));
            socket.on("connect", () => { socket.destroy(); resolve("CONNECTED"); });
          });
        const viaRequest = (mod: typeof http | typeof https, url: string): Promise<string> =>
          new Promise<string>((resolve) => {
            const req = mod.request(url, { agent: false }, (res) => { res.resume(); resolve("RESPONDED"); });
            req.on("error", (err: any) => resolve(String(err?.code)));
            req.end();
          });
        const rawCode = await viaSocket(() => net.connect({ host: "raw.example.invalid", port: 443 }));
        const tlsCode = await viaSocket(() => tls.connect({ host: "tls.example.invalid", port: 443 }));
        const httpCode = await viaRequest(http, "http://http.example.invalid/x");
        const httpsCode = await viaRequest(https, "https://https.example.invalid/x");
        const loopbackResult = await viaSocket(() => net.connect({ host: "127.0.0.1", port: localPort }));
        assertEq([rawCode, tlsCode, httpCode, httpsCode, loopbackResult], ["ETESTMILJO_BLOCKED", "ETESTMILJO_BLOCKED", "ETESTMILJO_BLOCKED", "ETESTMILJO_BLOCKED", "CONNECTED"],
          "o5 net, tls, http and https are refused before DNS; this machine is reachable");
        const seen = outbound.outboundAttempts().map((a) => `${a.host}:${a.allowed}`).sort();
        assertEq(seen, ["http.example.invalid:false", "https.example.invalid:false", "raw.example.invalid:false", "tls.example.invalid:false"], "o5 refused hosts are recorded, loopback is not");
        if (opts.realFetch) {
          const fetchCode = await fetch("http://fetch.example.invalid/x").then(() => "FETCHED", (err: any) => String(err?.cause?.code ?? err?.code));
          assertEq(fetchCode, "ETESTMILJO_BLOCKED", "o5 (standalone only) global fetch is refused too");
        }
      } finally {
        uninstall();
        await new Promise<void>((resolve) => local.close(() => resolve()));
        outbound.resetOutboundAttempts();
      }
      assertTrue(net.Socket.prototype.connect === originalConnect, "o6 uninstall puts the original connect back");
    }

    // ── x: outbox ─────────────────────────────────────────────────────
    const outboxPath = path.join(tmpDir, "outbox.jsonl");
    {
      const transport = outbox.createOutboxTransport(() => outboxPath);
      const first = await transport.sendMail({
        from: { name: "Opplevagent", address: "ikke-svar@opplevagent.invalid" }, to: ["eier@gard.invalid", "to@gard.invalid"], replyTo: "kontakt@opplevagent.invalid",
        subject: "Ny forespørsel", text: "Hei", html: '<p>Hei <a href="https://opplevagent.no/x">lenke</a></p>',
        headers: { "X-Lokal-Agent": "outreach-system/v1" }, attachments: [{ filename: "a.pdf", content: Buffer.from("12345"), contentType: "application/pdf" }],
      });
      const second = await transport.sendMail({ from: "a@b.invalid", to: "c@d.invalid", subject: "Nummer to", text: "T" });
      const all = outbox.listOutbox(outboxPath);
      assertTrue(/^<[0-9a-f]{16}@testmiljo\.invalid>$/.test(first.messageId) && first.messageId !== second.messageId && first.accepted.length === 1, "x1 a captured send returns a real-looking message id");
      assertEq(all.map((m) => m.subject), ["Nummer to", "Ny forespørsel"], "x1 the outbox lists newest first");
      const stored = all[1];
      assertEq([stored.from, stored.to, stored.replyTo, stored.headers["X-Lokal-Agent"], stored.attachments, stored.text],
        ["Opplevagent <ikke-svar@opplevagent.invalid>", "eier@gard.invalid, to@gard.invalid", "kontakt@opplevagent.invalid", "outreach-system/v1", [{ filename: "a.pdf", contentType: "application/pdf", bytes: 5 }], "Hei"],
        "x2 addresses, headers and attachment sizes are kept; attachment content is not");
      assertTrue(outbox.getOutboxMail(stored.id, outboxPath)?.subject === "Ny forespørsel" && outbox.getOutboxMail("nope", outboxPath) === null, "x2 one e-mail can be read by id");
      fs.appendFileSync(outboxPath, "{torn line\n", "utf8");
      assertEq(outbox.listOutbox(outboxPath).length, 2, "x2 a torn line is skipped");
      outbox.clearOutbox(outboxPath);
      assertEq([outbox.listOutbox(outboxPath).length, fs.existsSync(outboxPath)], [0, false], "x3 clearing empties the outbox");
    }
    {
      const { EmailService } = require("../services/email-service") as typeof import("../services/email-service");
      const { loadConfigsAtBoot } = require("../config/vertical-config") as typeof import("../config/vertical-config");
      try { loadConfigsAtBoot(); } catch { /* already loaded by another suite */ }
      enterTestmiljo(tmpDir);
      process.env.EMAIL_FORCE_DRY_RUN = ""; // the suite forces dry-run on the env transport; a test environment never has NODE_ENV=test
      const inTest = new EmailService();
      const sent = await inTest.sendRaw({ to: "eier@gard.invalid", subject: "Fra tjenesten", textContent: "Hei" });
      const captured = outbox.listOutbox(outboxPath);
      assertTrue(sent.success === true && /@testmiljo\.invalid>$/.test(String(sent.messageId)) && inTest.isLiveTransport() && captured.length === 1 && captured[0].subject === "Fra tjenesten" && captured[0].to === "eier@gard.invalid",
        "x4 in the test environment EmailService captures to the outbox and reports a real send");
      outbox.clearOutbox(outboxPath);
      delete process.env.TESTMILJO;
      const outside = new EmailService();
      const dry = await outside.sendRaw({ to: "eier@gard.invalid", subject: "Utenfor", textContent: "Hei" });
      assertTrue(dry.messageId === "DRY_RUN" && !outside.isLiveTransport() && outbox.listOutbox(outboxPath).length === 0, "x4 outside it, an unconfigured EmailService is the same dry-run as before");
      restoreEnv();
    }

    {
      const launch = require("../../scripts/testmiljo/launch") as typeof import("../../scripts/testmiljo/launch");
      const resetDir = path.join(tmpDir, ".testmiljo");
      fs.mkdirSync(resetDir, { recursive: true });
      const resetDb = path.join(resetDir, "lokal.db");
      const written = outbox.outboxFile({ DB_PATH: resetDb });
      await outbox.createOutboxTransport(() => written).sendMail({ from: "a@b.invalid", to: "c@d.invalid", subject: "Før nullstilling", text: "T" });
      const before = fs.existsSync(written);
      launch.removeOutbox(resetDb);
      launch.removeOutbox(resetDb); // nothing left to remove: no error
      let refusedOutside = false;
      try { launch.removeOutbox(path.join(tmpDir, "lokal.db")); } catch { refusedOutside = true; }
      assertEq([launch.outboxFileBeside(resetDb) === written, before, fs.existsSync(written), refusedOutside], [true, true, false, true],
        "x5 the launcher's reset removes the very file the app writes, and only inside a .testmiljo folder");
    }

    // ── r: the /testmiljo pages ───────────────────────────────────────
    {
      const express = require("express") as typeof import("express");
      const issued: string[] = [];
      const deps: import("./router").TestmiljoDeps = {
        rfbOwners: () => [{ id: "rfb-1", name: "Solgården <b>", email: "eier@solgarden.invalid" }],
        gardssalgOwners: () => [{ id: "gs-1", name: "Fjordsider", email: "besok@fjordsider.invalid", detail: "fjordsider" }],
        issueRfbLogin: (id, email) => { issued.push(`rfb:${id}:${email}`); return "tok rfb/1"; },
        issueGardssalgLogin: (id, email) => { issued.push(`gs:${id}:${email}`); return id === "gs-1" ? "tok-gs-1" : null; },
      };
      const app = express();
      app.use("/testmiljo", routerMod.createTestmiljoRouter(deps));
      const server = http.createServer(app);
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
      const port = (server.address() as net.AddressInfo).port;
      const call = (method: string, urlPath: string, form?: Record<string, string>, extraHeaders: Record<string, string> = {}): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> =>
        new Promise((resolve, reject) => {
          const payload = form ? new URLSearchParams(form).toString() : "";
          const req = http.request(
            { host: "127.0.0.1", port, method, path: urlPath, headers: { Host: "rettfrabonden.localhost:4310", ...(form ? { "Content-Type": "application/x-www-form-urlencoded", "Content-Length": Buffer.byteLength(payload) } : {}), ...extraHeaders } },
            (res) => { let body = ""; res.setEncoding("utf8"); res.on("data", (c) => (body += c)); res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body })); },
          );
          req.on("error", reject);
          req.end(payload);
        });
      try {
        delete process.env.TESTMILJO;
        const off = await call("GET", "/testmiljo");
        const offPost = await call("POST", "/testmiljo/logg-inn", { site: "rfb", id: "rfb-1" });
        assertEq((await call("GET", "/testmiljo/ruter/route/v1/driving/10,60;11,60")).status, 404, "r1b nor is there a road router");
        assertEq([off.status, offPost.status, issued.length], [404, 404, 0], "r1 outside the test environment every /testmiljo route is a 404 and no login is issued");

        enterTestmiljo(tmpDir);
        const remote = await new Promise<{ status: number; nexted: boolean }>((resolve) => {
          const res: any = { statusCode: 200, status(c: number) { this.statusCode = c; return this; }, type() { return this; }, setHeader() { return this; }, send() { resolve({ status: this.statusCode, nexted: false }); return this; } };
          (routerMod.createTestmiljoRouter(deps) as any).handle({ method: "GET", url: "/", headers: { host: "rettfrabonden.localhost:4310" }, socket: { remoteAddress: "10.0.0.9" } }, res, () => resolve({ status: 0, nexted: true }));
        });
        assertEq(remote, { status: 403, nexted: false }, "r2 a request that does not come from this machine is refused");
        // The invented road router (road-router.ts), for «Veien dit» and /reise.
        const ruter = "/testmiljo/ruter/route/v1/driving/";
        const { hasFerry } = require("../services/veien-dit-service") as typeof import("../services/veien-dit-service");
        const [land, ferry, wrong] = [await call("GET", `${ruter}10.752,59.914;11.9977,60.1906?steps=true`), await call("GET", `${ruter}10.752,59.914;10.939,60.881`), await call("GET", `${ruter}her;der`)];
        const [byLand, byFerry] = [land, ferry].map((r) => JSON.parse(r.body).routes[0]);
        assertEq([hasFerry(byLand), hasFerry(byFerry), Math.round(byLand.distance / 1000), byLand.geometry.coordinates.length, wrong.status], [false, true, 101, 41, 400], "r2b the invented router: a line, a distance, and a ferry to one of the two exact farms");
        const rebound = await call("GET", "/testmiljo", undefined, { Host: "rebound.attacker.example:4310" });
        const lookalike = await call("GET", "/testmiljo", undefined, { Host: "evil.opplevagent.localhost:4310" });
        const crossPost = await call("POST", "/testmiljo/logg-inn", { site: "rfb", id: "rfb-1" }, { "Sec-Fetch-Site": "cross-site" });
        const sameSitePost = await call("POST", "/testmiljo/logg-inn", { site: "rfb", id: "rfb-1" }, { "Sec-Fetch-Site": "same-site" });
        const crossGet = await call("GET", "/testmiljo", undefined, { "Sec-Fetch-Site": "cross-site" });
        const plainLocalhost = await call("GET", "/testmiljo", undefined, { Host: "localhost:4310" });
        assertEq([rebound.status, lookalike.status, crossPost.status, sameSitePost.status, crossGet.status, plainLocalhost.status, issued.length], [403, 403, 403, 403, 200, 200, 0],
          "r2 a Host that is not a local name, or a write another site started, is refused; reading from a followed link is not");
        const tunnelled = [];
        const proxyHeaders = ["X-Forwarded-For", "Forwarded", "X-Real-IP", "Via", "X-Forwarded-Proto", "X-Forwarded-Port", "X-Original-Host", "CF-Connecting-IP", "True-Client-IP", hosts.CLIENT_FORWARDED_HOST_MARK];
        for (const header of proxyHeaders) {
          tunnelled.push((await call("GET", "/testmiljo/epost", undefined, { Host: "localhost:4310", [header]: "203.0.113.9" })).status);
          tunnelled.push((await call("POST", "/testmiljo/logg-inn", { site: "rfb", id: "rfb-1" }, { [header]: "203.0.113.9" })).status);
        }
        assertEq([tunnelled, issued.length], [proxyHeaders.flatMap(() => [403, 403]), 0], "r2 a request that came through a proxy or tunnel is refused, read or write");
        const foreignOrigin = await call("POST", "/testmiljo/logg-inn", { site: "rfb", id: "rfb-1" }, { Origin: "https://evil.example" });
        const otherLocalOrigin = await call("POST", "/testmiljo/logg-inn", { site: "rfb", id: "rfb-1" }, { Origin: "http://opplevagent.localhost:4310" });
        const badOrigin = await call("POST", "/testmiljo/logg-inn", { site: "rfb", id: "rfb-1" }, { Origin: "not a url" });
        assertEq([foreignOrigin.status, otherLocalOrigin.status, badOrigin.status, issued.length], [403, 403, 403, 0], "r2 without Sec-Fetch-Site, a write whose Origin is not this host is refused");
        const ownOrigin = await call("POST", "/testmiljo/logg-inn", { site: "rfb", id: "rfb-1" }, { Origin: "http://rettfrabonden.localhost:4310" });
        const nullOrigin = await call("POST", "/testmiljo/logg-inn", { site: "rfb", id: "rfb-1" }, { Origin: "null", "Sec-Fetch-Site": "same-origin" });
        assertEq([ownOrigin.status, nullOrigin.status, issued.length], [303, 303, 2], "r2 this host's own Origin, and the opaque Origin of a same-origin form post, are let through");
        issued.length = 0;

        const start = await call("GET", "/testmiljo");
        const onOpplevagent = await call("GET", "/testmiljo", undefined, { Host: "opplevagent.localhost:4310" });
        const onLocalhost = await call("GET", "/testmiljo", undefined, { Host: "localhost:4310" });
        assertTrue(start.status === 200 && start.body.includes("Solgården &lt;b&gt;") && !start.body.includes("Solgården <b>") && start.body.includes("eier@solgarden.invalid") && start.body.includes('name="id" value="rfb-1"'),
          "r3 on a site's own name the start page lists that site's owners, escaped");
        assertTrue(!start.body.includes('value="gs-1"') && start.body.includes('href="http://opplevagent.localhost:4310/testmiljo"') && start.body.includes("http://finn-tannlege.localhost:4310/")
          && onOpplevagent.body.includes('name="id" value="gs-1"') && !onOpplevagent.body.includes('value="rfb-1"') && onOpplevagent.body.includes('href="http://rettfrabonden.localhost:4310/testmiljo"')
          && !onLocalhost.body.includes('action="/testmiljo/logg-inn"'),
          "r3 the other site's owners are one link away, and plain localhost offers links only");
        assertEq([start.headers["content-security-policy"], start.headers["cache-control"]], [undefined, "no-store"], "r3 the pages set no policy header of their own");

        const rfbLogin = await call("POST", "/testmiljo/logg-inn", { site: "rfb", id: "rfb-1" });
        const gsLogin = await call("POST", "/testmiljo/logg-inn", { site: "opplevagent", id: "gs-1" }, { Host: "opplevagent.localhost:4310" });
        assertEq([rfbLogin.status, rfbLogin.headers.location, gsLogin.status, gsLogin.headers.location],
          [303, "/magic-link-verify?token=tok%20rfb%2F1", 303, "/kategori/gardssalg/eier/magic-link-verify?token=tok-gs-1"],
          "r4 logging in issues a link and follows it to the site's ordinary verify route, on the same origin");
        assertEq(issued, ["rfb:rfb-1:eier@solgarden.invalid", "gs:gs-1:besok@fjordsider.invalid"], "r4 the link is issued for the listed owner's own address");

        issued.length = 0;
        const unknownOwner = await call("POST", "/testmiljo/logg-inn", { site: "rfb", id: "someone-else" });
        const otherSitesOwner = await call("POST", "/testmiljo/logg-inn", { site: "rfb", id: "gs-1" });
        const wrongHost = await call("POST", "/testmiljo/logg-inn", { site: "opplevagent", id: "gs-1" });
        const fromLocalhost = await call("POST", "/testmiljo/logg-inn", { site: "rfb", id: "rfb-1" }, { Host: "localhost:4310" });
        const dental = await call("POST", "/testmiljo/logg-inn", { site: "dental", id: "rfb-1" });
        const noSite = await call("POST", "/testmiljo/logg-inn", { id: "rfb-1" });
        assertEq([unknownOwner.status, otherSitesOwner.status, wrongHost.status, fromLocalhost.status, dental.status, noSite.status, issued.length], [404, 404, 400, 400, 400, 400, 0],
          "r5 an id that is not a listed owner of that site, another site's name, or an unknown site, issues nothing");
        assertTrue(wrongHost.body.includes('href="http://opplevagent.localhost:4310/testmiljo"'), "r5 a login from the wrong name points to the right one");

        const transport = outbox.createOutboxTransport();
        await transport.sendMail({ from: "a@b.invalid", to: "eier@gard.invalid", subject: "Besøk <script>", text: "Ren tekst", html: '<p>Hei</p><a href="https://opplevagent.no/x">Bekreft</a><script>alert(1)</script>' });
        await transport.sendMail({ from: "a@b.invalid", to: "eier@gard.invalid", subject: "Bare tekst", text: "Linje <1>" });
        const [textOnly, withHtml] = outbox.listOutbox();
        const list = await call("GET", "/testmiljo/epost");
        assertTrue(list.status === 200 && list.body.includes("Besøk &lt;script&gt;") && !list.body.includes("<script>") && list.body.includes(`/testmiljo/epost/${withHtml.id}`), "r6 the outbox page lists captured e-mail, escaped");
        const one = await call("GET", `/testmiljo/epost/${withHtml.id}`);
        const textOne = await call("GET", `/testmiljo/epost/${textOnly.id}`);
        const sandbox = /<iframe title="E-posten" sandbox="([^"]*)" srcdoc="/.exec(one.body)?.[1] ?? "MISSING";
        assertTrue(one.status === 200 && sandbox === "allow-top-navigation-by-user-activation" && one.body.includes("Ren tekst"),
          "r7 one e-mail shows its headers, the text version, and the HTML in a frame that cannot run script or read this origin");
        assertTrue(one.body.includes("&lt;a href=&quot;https://opplevagent.no/x&quot;&gt;Bekreft&lt;/a&gt;&lt;script&gt;alert(1)&lt;/script&gt;") && !one.body.includes("<script>") && one.headers["content-security-policy"] === undefined,
          "r7 the e-mail's HTML is only ever inside the frame's escaped srcdoc");
        assertTrue(textOne.body.includes("Linje &amp;lt;1&amp;gt;") && textOne.body.includes("<pre>Linje &lt;1&gt;</pre>"), "r7 a text-only e-mail is shown escaped, in the frame and as text");
        const noHtmlRoute = await call("GET", `/testmiljo/epost/${withHtml.id}/html`);
        const missing = await call("GET", "/testmiljo/epost/ffffffffffffffff");
        const cleared = await call("POST", "/testmiljo/epost/tom");
        assertEq([missing.status, noHtmlRoute.status, cleared.status, cleared.headers.location, outbox.listOutbox().length], [404, 404, 303, "/testmiljo/epost", 0], "r8 unknown id is a 404, there is no separate HTML route; emptying the outbox works");
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
        outbox.clearOutbox();
        restoreEnv();
      }
      const mounted: string[] = [];
      const fakeApp: any = { use(p: string) { mounted.push(p); } };
      delete process.env.TESTMILJO;
      routerMod.mountTestmiljo(fakeApp);
      enterTestmiljo(tmpDir);
      const logSpy = console.log;
      console.log = () => {};
      try { routerMod.mountTestmiljo(fakeApp); } finally { console.log = logSpy; }
      restoreEnv();
      assertEq(mounted, ["/testmiljo"], "r9 the router is mounted only in the test environment");
    }

    // ── d: the real dependencies, in-memory databases ─────────────────
    {
      // A fresh db-factory with the services bound to it (see tests/module-cache.ts):
      // earlier blocks may have left copies of gardssalg-claim bound to another
      // db-factory, whose in-memory database is not the one seeded below.
      const prevExperiences = process.env.EXPERIENCES_DB_PATH;
      let restoreDb: (() => void) | null = null;
      let swappedFactory: typeof import("../database/db-factory") | null = null;
      const restoreModuleCache = (require("../../tests/module-cache") as typeof import("../../tests/module-cache")).swapOutModules([
        require.resolve("../database/db-factory"), require.resolve("../services/gardssalg-claim"),
        require.resolve("../services/experience-store"), require.resolve("../services/booking-store"), require.resolve("../services/blocklist-service"),
      ]);
      try {
        process.env.EXPERIENCES_DB_PATH = ":memory:";
        const initMod = require("../database/init") as typeof import("../database/init");
        const dbFactory = require("../database/db-factory") as typeof import("../database/db-factory");
        swappedFactory = dbFactory;
        restoreDb = initMod.__pinInMemoryDbForTesting();
        const db = initMod.__peekDbForTesting()!;
        const insertAgent = db.prepare(`INSERT INTO agents (id, name, description, provider, contact_email, url, role, api_key, categories)
                                        VALUES (?, ?, 'Testprodusent', 'test', ?, 'https://example.test', 'producer', ?, '["vegetables"]')`);
        insertAgent.run("tm-owned", "Åkergården", "post@akergarden.invalid", "k-tm-owned");
        insertAgent.run("tm-unowned", "Uten eier", "post@uteneier.invalid", "k-tm-unowned");
        insertAgent.run("tm-pending", "Venter", "post@venter.invalid", "k-tm-pending");
        const insertClaim = db.prepare(`INSERT INTO agent_claims (id, agent_id, claimant_name, claimant_email, status, verified_at) VALUES (?, ?, 'Eier', ?, ?, ?)`);
        insertClaim.run("tm-c1", "tm-owned", "gammel@akergarden.invalid", "verified", "2026-01-01 10:00:00");
        insertClaim.run("tm-c2", "tm-owned", "eier@akergarden.invalid", "verified", "2026-06-01 10:00:00");
        insertClaim.run("tm-c3", "tm-pending", "noen@venter.invalid", "pending", null);

        const deps = routerMod.defaultTestmiljoDeps();
        assertEq(deps.rfbOwners(), [{ id: "tm-owned", name: "Åkergården", email: "eier@akergarden.invalid" }], "d1 RFB owners are profiles with a verified claim, with the latest verified address");
        const rfbToken = deps.issueRfbLogin("tm-owned", "eier@akergarden.invalid");
        const link = db.prepare(`SELECT agent_id, email, used, id FROM magic_links WHERE token = ?`).get(rfbToken) as any;
        assertTrue(/^[0-9a-f]{64}$/.test(rfbToken) && link?.agent_id === "tm-owned" && link?.email === "eier@akergarden.invalid" && link?.used === 0 && String(link?.id).startsWith("ml_"),
          "d2 RFB login issues an ordinary unused login link (the verify route makes the session)");

        const expDb = dbFactory.getDb("experiences");
        const insertProvider = expDb.prepare(`
          INSERT INTO experience_providers
            (id, navn, slug, vertical, org_nr, brreg_verified, brreg_active, hjemmeside, epost, content_source, products,
             producer_type, enrichment_state, verification_status, source, confidence, booking_live, is_test_provider, claimed_at)
          VALUES (?, ?, ?, 'experiences', ?, 1, 1, 'https://example.test', ?, 'claim', '[]', 'cideri', 'raw', 'pending_verify', 'test-fixture', 'medium', 1, 0, '2026-11-01 10:00:00')`);
        insertProvider.run("tm-gs-owned", "Fjordsider", "fjordsider", "900000001", "besok@fjordsider.invalid");
        insertProvider.run("tm-gs-revoked", "Tilbakekalt", "tilbakekalt", "900000002", "post@tilbakekalt.invalid");
        insertProvider.run("tm-gs-unowned", "Uten eier", "uten-eier", "900000003", "post@uteneier.invalid");
        const insertGsClaim = expDb.prepare(`INSERT INTO gardssalg_claims (id, provider_id, email, email_source, token, used, created_at, expires_at, revoked_at)
                                             VALUES (?, ?, ?, 'verified_domain_address', ?, ?, datetime('now'), datetime('now','+7 days'), ?)`);
        insertGsClaim.run("gsc_tm1", "tm-gs-owned", "eier@fjordsider.invalid", "tm-token-1", 1, null);
        insertGsClaim.run("gsc_tm2", "tm-gs-revoked", "eier@tilbakekalt.invalid", "tm-token-2", 1, "2026-11-02 10:00:00");
        insertGsClaim.run("gsc_tm3", "tm-gs-unowned", "eier@uteneier.invalid", "tm-token-3", 0, null);
        assertEq(deps.gardssalgOwners(), [{ id: "tm-gs-owned", name: "Fjordsider", detail: "fjordsider", email: "eier@fjordsider.invalid" }],
          "d3 gårdssalg owners are providers with a used, unrevoked claim");
        const gsToken = deps.issueGardssalgLogin("tm-gs-owned", "eier@fjordsider.invalid");
        const gsRow = expDb.prepare(`SELECT provider_id, email, used FROM gardssalg_claims WHERE token = ?`).get(gsToken) as any;
        assertTrue(typeof gsToken === "string" && gsToken.length >= 32 && gsRow?.provider_id === "tm-gs-owned" && gsRow?.email === "eier@fjordsider.invalid" && gsRow?.used === 0,
          "d4 gårdssalg login issues an ordinary unused login link");
      } finally {
        if (restoreDb) restoreDb();
        try { swappedFactory?.__resetDbFactoryForTesting(); } catch { /* best effort */ }
        if (prevExperiences === undefined) delete process.env.EXPERIENCES_DB_PATH;
        else process.env.EXPERIENCES_DB_PATH = prevExperiences;
        restoreModuleCache();
      }
    }

    // ── f: the flag file (testmiljo.env lists every feature flag) ─────
    {
      const repoRoot = path.resolve(__dirname, "..", "..");
      const flagFile = parseFlagFile(fs.readFileSync(path.join(repoRoot, "testmiljo.env"), "utf8"));
      const codeFlags = extractCodeFlags(path.join(repoRoot, "src"));
      const fly = parseFlyEnv(fs.readFileSync(path.join(repoRoot, "fly.toml"), "utf8"));

      assertEq(flagFile.duplicates, [], "f1 testmiljo.env sets each key once");
      assertTrue(
        codeFlags.size > 150 &&
          ["OWNER_DASHBOARD_ENABLED", "OWNER_PAUSE_ENABLED", "RFB_DISABLE_AUTO_PRUNE", "ENABLE_DENTAL", "OWNER_FEATURES_ALLOWED_SUBJECTS", "PAYMENTS_ALLOWED_AGENT_IDS", "OWNER_FEATURE_TIERS"]
            .every((f) => codeFlags.has(f)) &&
          !codeFlags.has("SERVICE_DISABLED") && !codeFlags.has("TESTMILJO"),
        `f2 the extraction finds flags read directly, through a name constant and through a helper (found ${codeFlags.size})`,
      );
      assertEq([...codeFlags].filter((f) => !(f in flagFile.values)).sort(), [],
        "f3 every feature flag the app code reads is a key in testmiljo.env (a PR adding a flag adds it there)");
      const mismatches = Object.entries(fly)
        .filter(([k, v]) => codeFlags.has(k) && !(k in FLAG_FILE_PROD_EXCEPTIONS) && flagFile.values[k] !== v)
        .map(([k, v]) => `${k}: fly.toml '${v}', testmiljo.env '${flagFile.values[k] ?? "(missing)"}'`);
      assertEq(mismatches, [], "f4 every flag fly.toml [env] sets has the same value in testmiljo.env, unless it is a listed exception");
      const staleExceptions = Object.keys(FLAG_FILE_PROD_EXCEPTIONS).filter((k) => !(k in fly) || flagFile.values[k] === fly[k]);
      assertEq(staleExceptions, [], "f5 every exception is a flag fly.toml [env] sets and testmiljo.env really sets otherwise");
    }
  } catch (err: any) {
    failed++;
    failures.push("✗ unexpected error: " + String(err?.stack || err?.message || err));
  } finally {
    restoreEnv();
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* best effort */ }
  }

  return { passed, failed, failures };
}

if (require.main === module) {
  runTestmiljoTests({ log: true, realFetch: true }).then((r) => {
    console.log(`\ntestmiljo: ${r.passed} passed, ${r.failed} failed`);
    for (const f of r.failures) console.log(f);
    process.exit(r.failed ? 1 : 0);
  });
}
