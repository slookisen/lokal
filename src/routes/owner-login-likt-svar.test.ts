/**
 * owner-login-likt-svar.test.ts — punkt 5 A: the /eier login form does not
 * tell a visitor whether an address belongs to the producer profile, and
 * guessing is limited.
 *
 *   (5a)  POST /api/agents/:id/request-magic-link: a wrong address gets 200
 *         and a body byte-identical to the right address's body, no
 *         magic_links row and no mail; a failed send on the right address
 *         gets the same body too.
 *   (5b)  the attempt limit counts every attempt, right or wrong, before the
 *         address is looked at: the 11th attempt from one IP within the hour
 *         → 429 for any address; the 21st attempt against one profile from
 *         different IPs → 429; the 429 body is the same for every address.
 *         The store rolls over after an hour and stays bounded.
 *   (5c)  the no-JS POST /eier/:id/request makes no HTTP call (global fetch
 *         stubbed, never called), 303s to ?status=sent for both a right and a
 *         wrong address, and counts against the visitor's own IP.
 *   (page) /eier/:id?status=sent shows the neutral text.
 *
 * Fresh in-memory SQLite with the real schema, an in-process server with the
 * real owner-portal router and `trust proxy` on (as installClientIp sets it
 * in src/index.ts), so each request picks its visitor IP with
 * X-Forwarded-For. A stub transporter on the emailService singleton (nothing
 * leaves the process). Every global it touches is restored in finally.
 *
 * Exported runOwnerLoginLiktSvarTests({log}) -> TestSummary; wired into
 * tests/test.ts. Standalone: npx tsx src/routes/owner-login-likt-svar.test.ts
 */

import Database from "better-sqlite3";
import * as http from "http";

export interface TestSummary {
  passed: number;
  failed: number;
  failures: string[];
}

export async function runOwnerLoginLiktSvarTests(opts: { log?: boolean } = {}): Promise<TestSummary> {
  const log = opts.log ?? false;
  let passed = 0;
  let failed = 0;
  const failures: string[] = [];
  const eq = (actual: unknown, expected: unknown, label: string): void => {
    if (JSON.stringify(actual) === JSON.stringify(expected)) {
      passed++;
      if (log) console.log(`  ok ${label}`);
    } else {
      failed++;
      const msg = `✗ ${label}\n    expected: ${JSON.stringify(expected)}\n    actual:   ${JSON.stringify(actual)}`;
      failures.push(msg);
      if (log) console.log("  " + msg);
    }
  };
  const ok = (cond: boolean, label: string): void => eq(!!cond, true, label);

  const initMod = require("../database/init") as typeof import("../database/init");
  const attempts = require("../services/owner-login-attempts") as typeof import("../services/owner-login-attempts");
  const prevDb = initMod.__peekDbForTesting();
  const db = new Database(":memory:");
  db.pragma("journal_mode = DELETE");

  const savedAppUrl = process.env.APP_URL;
  const emailSvc = (require("../services/email-service") as typeof import("../services/email-service")).emailService as any;
  const origConfigured = emailSvc.isConfigured;
  const origTransporter = emailSvc.transporter;
  const origFetch = globalThis.fetch;
  const mails: string[] = [];
  let failSend = false;
  let server: http.Server | null = null;

  try {
    process.env.APP_URL = "https://rettfrabonden.com";
    emailSvc.isConfigured = true;
    emailSvc.transporter = {
      sendMail: async (m: Record<string, any>) => {
        if (failSend) throw new Error("stub send failure");
        mails.push(String(m.to));
        return { messageId: `stub-${mails.length}` };
      },
    };
    attempts.__resetOwnerLoginAttemptsForTesting();

    initMod.__setDbForTesting(db);
    initMod.__initSchemaForTesting(db);
    try { (require("../config/vertical-config") as typeof import("../config/vertical-config")).loadConfigsAtBoot(); } catch { /* already loaded */ }

    const ownerPortal = require("./owner-portal") as typeof import("./owner-portal");
    {
      const express = require("express");
      const app = express();
      app.set("trust proxy", true);
      app.use(express.json());
      app.use("/", ownerPortal.default);
      server = http.createServer(app);
      await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", () => resolve()));
    }
    const port = (server!.address() as any).port as number;
    type Resp = { status: number; text: string; json: any; location: string | undefined };
    function req(method: string, urlPath: string, o: { ip?: string; json?: unknown; form?: Record<string, string> } = {}): Promise<Resp> {
      return new Promise((resolve, reject) => {
        const headers: Record<string, string> = {};
        if (o.ip) headers["X-Forwarded-For"] = o.ip;
        let bodyStr: string | undefined;
        if (o.json !== undefined) { bodyStr = JSON.stringify(o.json); headers["Content-Type"] = "application/json"; }
        if (o.form !== undefined) { bodyStr = new URLSearchParams(o.form).toString(); headers["Content-Type"] = "application/x-www-form-urlencoded"; }
        if (bodyStr !== undefined) headers["Content-Length"] = String(Buffer.byteLength(bodyStr));
        const r = http.request({ method, host: "127.0.0.1", port, path: urlPath, headers }, (resp) => {
          const chunks: Buffer[] = [];
          resp.on("data", (c) => chunks.push(c as Buffer));
          resp.on("end", () => {
            const text = Buffer.concat(chunks).toString("utf8");
            let json: any = null;
            try { json = JSON.parse(text); } catch { /* html */ }
            resolve({ status: resp.statusCode || 0, text, json, location: resp.headers["location"] as string | undefined });
          });
        });
        r.on("error", reject);
        if (bodyStr) r.write(bodyStr);
        r.end();
      });
    }
    const requestLink = (agentId: string, email: string, ip: string) =>
      req("POST", `/api/agents/${encodeURIComponent(agentId)}/request-magic-link`, { json: { email }, ip });
    const linkCount = (agentId: string): number =>
      (db.prepare("SELECT COUNT(*) AS n FROM magic_links WHERE agent_id = ?").get(agentId) as { n: number }).n;
    function agent(id: string, email: string): void {
      db.prepare(`INSERT INTO agents (id, name, description, provider, contact_email, url, role, api_key, categories)
                  VALUES (?, ?, 'Testprodusent', 'test', ?, 'https://example.test', 'producer', ?, '["vegetables"]')`)
        .run(id, `Gård ${id}`, email, `k-${id}`);
      db.prepare("INSERT INTO agent_knowledge (agent_id, email) VALUES (?, ?)").run(id, email);
    }

    const ACCEPTED_TEXT = JSON.stringify({ success: true, message: "Hvis adressen er registrert for denne produsenten, har vi sendt en lenke." });
    const RATE_LIMITED = { success: false, error: "rate_limited", message: "For mange innloggingsforsøk. Prøv igjen senere." };

    // ══ (5a) same answer for a right and a wrong address ════════════════
    {
      agent("ls-a", "post@ls-a.example.test");
      const right = await requestLink("ls-a", "Post@LS-A.example.test", "203.0.113.1");
      eq([right.status, right.text], [200, ACCEPTED_TEXT], "5a: right address → 200, the neutral body");
      eq([mails.length, mails[0], linkCount("ls-a")], [1, "Post@LS-A.example.test", 1], "5a: … one mail, one magic_links row");
      const wrong = await requestLink("ls-a", "fremmed@example.test", "203.0.113.1");
      eq(wrong.status, right.status, "5a: wrong address → the same status (200)");
      ok(wrong.text === right.text, "5a: wrong address → a body byte-identical to the right address's body");
      eq([mails.length, linkCount("ls-a")], [1, 1], "5a: … no mail, no magic_links row");
      const noProfile = await requestLink("ls-finnes-ikke", "post@ls-a.example.test", "203.0.113.1");
      eq([noProfile.status, noProfile.text, linkCount("ls-finnes-ikke")], [200, ACCEPTED_TEXT, 0], "5a: an unknown profile id → the same body, no row");

      failSend = true;
      const failedSend = await requestLink("ls-a", "post@ls-a.example.test", "203.0.113.1");
      failSend = false;
      eq([failedSend.status, failedSend.text], [200, ACCEPTED_TEXT], "5a: a failed send on the right address → the same 200 body");

      const invalid = await requestLink("ls-a", "ikke-en-adresse", "203.0.113.1");
      eq([invalid.status, invalid.json?.error], [400, "invalid_email"], "5a: invalid input keeps its 400 invalid_email");
    }

    // ══ (5b) attempt limit: per IP and per profile, wrong attempts count ══
    {
      attempts.__resetOwnerLoginAttemptsForTesting();
      agent("ls-b", "post@ls-b.example.test");
      agent("ls-b2", "post@ls-b2.example.test");
      const IP = "198.51.100.7";
      const statuses: number[] = [];
      // Ten wrong attempts from one IP, spread over two profiles.
      for (let i = 0; i < 10; i++) statuses.push((await requestLink(i % 2 ? "ls-b" : "ls-b2", `gjett${i}@example.test`, IP)).status);
      eq(statuses, Array(10).fill(200), "5b: ten wrong attempts from one IP → 200 each");
      const mailsBefore = mails.length;
      const right11 = await requestLink("ls-b", "post@ls-b.example.test", IP);
      const wrong11 = await requestLink("ls-b", "fremmed@example.test", IP);
      eq([right11.status, right11.json], [429, RATE_LIMITED], "5b: 11th attempt from the same IP, right address → 429 rate_limited");
      eq([wrong11.status, wrong11.text], [429, right11.text], "5b: … a wrong address gets the byte-identical 429");
      eq([mails.length, linkCount("ls-b")], [mailsBefore, 0], "5b: … no mail, no link (checked before the address)");
      const other = await requestLink("ls-b", "post@ls-b.example.test", "198.51.100.8");
      eq([other.status, mails.length], [200, mailsBefore + 1], "5b: another IP still gets through on the same profile");

      attempts.__resetOwnerLoginAttemptsForTesting();
      agent("ls-c", "post@ls-c.example.test");
      const perProfile: number[] = [];
      for (let i = 0; i < 20; i++) perProfile.push((await requestLink("ls-c", `gjett${i}@example.test`, `192.0.2.${i + 1}`)).status);
      eq(perProfile, Array(20).fill(200), "5b: twenty wrong attempts against one profile from twenty IPs → 200 each");
      const c21 = await requestLink("ls-c", "post@ls-c.example.test", "192.0.2.99");
      eq([c21.status, c21.json, linkCount("ls-c")], [429, RATE_LIMITED, 0], "5b: 21st attempt against the profile, fresh IP, right address → 429, no link");
      const c21b = await requestLink("ls-b2", "post@ls-b2.example.test", "192.0.2.99");
      eq(c21b.status, 200, "5b: … that IP still gets through on another profile");

      // Store: rolling hour, IPv6 /56, bounded.
      attempts.__resetOwnerLoginAttemptsForTesting();
      const t0 = Date.UTC(2030, 0, 1);
      for (let i = 0; i < 10; i++) attempts.takeOwnerLoginAttempt("203.0.113.50", "ls-store", t0 + i);
      eq(attempts.takeOwnerLoginAttempt("203.0.113.50", "ls-store", t0 + 20), false, "5b store: 11th within the hour → refused");
      eq(attempts.takeOwnerLoginAttempt("203.0.113.50", "ls-store", t0 + attempts.OWNER_LOGIN_ATTEMPT_WINDOW_MS + 10), true, "5b store: after the hour → allowed again");
      attempts.__resetOwnerLoginAttemptsForTesting();
      for (let i = 0; i < 10; i++) attempts.takeOwnerLoginAttempt(`2001:db8:1:${i}::1`, `ls-v6-${i}`, t0);
      eq(attempts.takeOwnerLoginAttempt("2001:db8:1:ff::2", "ls-v6-x", t0), false, "5b store: IPv6 addresses in one /56 share one bucket");
      attempts.__resetOwnerLoginAttemptsForTesting();
      const MAX = attempts.OWNER_LOGIN_ATTEMPT_MAX_KEYS;
      for (let i = 0; i < MAX + 50; i++) attempts.takeOwnerLoginAttempt(`10.${(i >> 16) & 255}.${(i >> 8) & 255}.${i & 255}`, `ls-bound-${i}`, t0);
      const counts = attempts.ownerLoginAttemptKeyCounts();
      ok(counts.ip <= MAX + 1 && counts.profile <= MAX + 1, `5b store: bounded (${counts.ip} IP keys, ${counts.profile} profile keys, max ${MAX})`);
      attempts.takeOwnerLoginAttempt("10.255.255.255", "ls-bound-late", t0 + attempts.OWNER_LOGIN_ATTEMPT_WINDOW_MS + 1);
      for (let i = 0; i < 500; i++) attempts.takeOwnerLoginAttempt("10.254.0.1", "ls-bound-late", t0 + attempts.OWNER_LOGIN_ATTEMPT_WINDOW_MS + 2);
      const after = attempts.ownerLoginAttemptKeyCounts();
      ok(after.ip <= 2 && after.profile <= 2, `5b store: stale keys are swept (${after.ip} IP keys, ${after.profile} profile keys left)`);
      attempts.__resetOwnerLoginAttemptsForTesting();
    }

    // ══ (5c) the no-JS form route: no HTTP call to itself ════════════════
    {
      agent("ls-d", "post@ls-d.example.test");
      let fetchCalls = 0;
      (globalThis as any).fetch = async () => { fetchCalls++; throw new Error("fetch must not be called"); };
      const IP = "198.51.100.20";
      const mailsBefore = mails.length;
      const right = await req("POST", "/eier/ls-d/request", { form: { email: "post@ls-d.example.test" }, ip: IP });
      const wrong = await req("POST", "/eier/ls-d/request", { form: { email: "fremmed@example.test" }, ip: IP });
      eq([right.status, right.location], [303, "/eier/ls-d?status=sent"], "5c: no-JS, right address → 303 ?status=sent");
      eq([wrong.status, wrong.location], [303, "/eier/ls-d?status=sent"], "5c: no-JS, wrong address → the same 303 ?status=sent");
      eq([mails.length, linkCount("ls-d")], [mailsBefore + 1, 1], "5c: … only the right address got a mail and a link");
      eq(fetchCalls, 0, "5c: the no-JS route made no HTTP call (global fetch never called)");
      const bad = await req("POST", "/eier/ls-d/request", { form: { email: "uten-krokalfa" }, ip: IP });
      eq(bad.location, "/eier/ls-d?status=error&reason=invalid_email", "5c: invalid address → ?status=error&reason=invalid_email");
      for (let i = 0; i < 8; i++) await req("POST", "/eier/ls-d/request", { form: { email: `gjett${i}@example.test` }, ip: IP });
      const over = await req("POST", "/eier/ls-d/request", { form: { email: "post@ls-d.example.test" }, ip: IP });
      eq([over.status, over.location], [303, "/eier/ls-d?status=error&reason=rate_limited"],
        "5c: the visitor's IP is passed on — 11th attempt from it → ?status=error&reason=rate_limited");
      eq(fetchCalls, 0, "5c: … still no HTTP call");
      (globalThis as any).fetch = origFetch;
    }

    // ══ (page) the neutral ?status=sent text ═════════════════════════════
    {
      const page = await req("GET", "/eier/ls-d?status=sent");
      ok(page.status === 200 && page.text.includes("Hvis adressen er registrert for denne produsenten, har vi sendt en innloggingslenke."),
        "page: ?status=sent shows the neutral text");
      ok(page.text.includes("søppelpost") && page.text.includes("kontakt@rettfrabonden.com"), "page: … still says check spam and points to kontakt@");
      ok(!page.text.includes("Vi har sendt deg en innloggingslenke"), "page: … not the old text stating a link was sent");
    }
  } catch (err) {
    failed++;
    failures.push(`owner-login-likt-svar: unexpected error: ${err instanceof Error ? (err.stack || err.message) : String(err)}`);
  } finally {
    (globalThis as any).fetch = origFetch;
    if (server) await new Promise<void>((resolve) => server!.close(() => resolve()));
    attempts.__resetOwnerLoginAttemptsForTesting();
    emailSvc.isConfigured = origConfigured;
    emailSvc.transporter = origTransporter;
    if (savedAppUrl === undefined) delete process.env.APP_URL; else process.env.APP_URL = savedAppUrl;
    if (prevDb) initMod.__setDbForTesting(prevDb);
    try { db.close(); } catch { /* ignore */ }
  }

  return { passed, failed, failures };
}

if (require.main === module) {
  if (!process.env.NODE_ENV) process.env.NODE_ENV = "test";
  if (!process.env.EMAIL_FORCE_DRY_RUN) process.env.EMAIL_FORCE_DRY_RUN = "true";
  runOwnerLoginLiktSvarTests({ log: true }).then((r) => {
    console.log(`\nowner-login-likt-svar: ${r.passed} passed, ${r.failed} failed`);
    if (r.failed > 0) console.log(r.failures.join("\n"));
    process.exit(r.failed > 0 ? 1 : 0);
  });
}
