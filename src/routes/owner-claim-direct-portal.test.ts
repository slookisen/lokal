/**
 * owner-claim-direct-portal.test.ts — dev-request
 * 2026-11-29-rfb-varer-klare-ved-forste-innlogging, point 9 / AK9: an owner who
 * confirms the claim with the e-mailed code goes straight to /eier/<id>/portal
 * with a valid owner session, behind OWNER_CLAIM_DIRECT_PORTAL_ENABLED
 * (default off), and only where the owner page is on for the owner.
 *
 *   (on)      flag on + owner page on: the verify response carries
 *             redirectTo = /eier/<id>/portal and sets rfb_owner_session; the
 *             session opens the portal (200), shows «Varene dine er hentet»
 *             when the profile has pending suggestions, is bound to the address
 *             the code went to (= the e-mail login's address), and is the same
 *             session kind the claim-approval login link opens (mlsess_, used,
 *             7-day life with sliding off).
 *   (off)     flag off: the response body is exactly as before (no
 *             redirectTo), no cookie, no session row.
 *   (page)    owner page off for the profile (not on the allowlist, or
 *             OWNER_DASHBOARD_ENABLED off): as today.
 *   (deny)    wrong code, expired code, a replayed (already verified) claim,
 *             someone else's claim on this profile's route: never a session.
 *   (addr)    a verified claim whose code address is not its login address
 *             (claimant_email ≠ code_sent_to) gets no session.
 *   (again)   a request that already carries this owner's live session gets
 *             no second session row, but still the redirect.
 *   (ui)      selger.html keeps «Bekreft og gå til dashboardet» and only
 *             follows a redirectTo of the exact /eier/<id>/portal form.
 *
 * Fresh in-memory SQLite with the real schema, an in-process server with the
 * real marketplace and owner-portal routers, a stub transporter on the
 * emailService singleton (nothing leaves the process). Every global it touches
 * (getDb() singleton, env, transporter) is restored in finally.
 *
 * Exported runOwnerClaimDirectPortalTests({log}) -> TestSummary; wired into
 * tests/test.ts. Standalone: npx tsx src/routes/owner-claim-direct-portal.test.ts
 */

import Database from "better-sqlite3";
import * as http from "http";
import * as fs from "fs";
import * as path from "path";

export interface TestSummary {
  passed: number;
  failed: number;
  failures: string[];
}

const SAVED_ENV = [
  "OWNER_CLAIM_DIRECT_PORTAL_ENABLED", "OWNER_DASHBOARD_ENABLED", "OWNER_FEATURES_ALLOWED_SUBJECTS", "OWNER_FEATURE_TIERS",
  "PRODUCT_IMPORT_ENABLED", "PRODUCT_IMPORT_OUTREACH_ENABLED", "PRODUCT_PREFETCH_OWNER_ENABLED",
  "OWNER_VERIFIED_OWNER_GATE_ENABLED", "OWNER_UNIFIED_SESSION_ENABLED", "OWNER_SESSION_SLIDING_ENABLED",
  "CLAIM_DOMAIN_RULE_ENABLED", "CLAIM_AUTO_APPROVE_ENABLED", "CLAIM_AUTO_ASSESSMENT_ENABLED", "OWNER_BETA_MODE", "APP_URL",
] as const;

const DAY = 86_400_000;

export async function runOwnerClaimDirectPortalTests(opts: { log?: boolean } = {}): Promise<TestSummary> {
  const log = opts.log ?? false;
  let passed = 0;
  let failed = 0;
  const failures: string[] = [];
  const eq = (actual: unknown, expected: unknown, label: string): void => {
    if (JSON.stringify(actual) === JSON.stringify(expected)) {
      passed++;
      if (log) console.info(`  ok ${label}`);
    } else {
      failed++;
      const msg = `✗ ${label}\n    expected: ${JSON.stringify(expected)}\n    actual:   ${JSON.stringify(actual)}`;
      failures.push(msg);
      if (log) console.info("  " + msg);
    }
  };
  const ok = (cond: boolean, label: string): void => eq(!!cond, true, label);

  const initMod = require("../database/init") as typeof import("../database/init");
  const prevDb = initMod.__peekDbForTesting();
  const db = new Database(":memory:");
  db.pragma("journal_mode = DELETE");
  const savedEnv: Record<string, string | undefined> = {};
  for (const k of SAVED_ENV) savedEnv[k] = process.env[k];

  const emailSvc = (require("../services/email-service") as typeof import("../services/email-service")).emailService as any;
  const origConfigured = emailSvc.isConfigured;
  const origTransporter = emailSvc.transporter;
  const prevLog = console.log;
  const prevErr = console.error;
  let server: http.Server | null = null;

  try {
    if (!log) { console.log = () => undefined; console.error = () => undefined; }
    for (const k of SAVED_ENV) delete process.env[k];
    process.env.APP_URL = "https://rettfrabonden.com";
    emailSvc.isConfigured = true;
    emailSvc.transporter = { sendMail: async () => ({ messageId: "stub" }) };

    initMod.__setDbForTesting(db);
    initMod.__initSchemaForTesting(db);
    try { (require("../config/vertical-config") as typeof import("../config/vertical-config")).loadConfigsAtBoot(); } catch { /* already loaded */ }

    const ownerPortal = require("./owner-portal") as typeof import("./owner-portal");
    const { knowledgeService } = require("../services/knowledge-service") as typeof import("../services/knowledge-service");
    const { marketplaceRegistry } = require("../services/marketplace-registry") as typeof import("../services/marketplace-registry");
    {
      const express = require("express");
      const app = express();
      app.use(express.json());
      app.use("/api/marketplace", (require("./marketplace") as typeof import("./marketplace")).default);
      app.use("/", ownerPortal.default);
      server = http.createServer(app);
      await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", () => resolve()));
    }
    const port = (server!.address() as any).port as number;

    type Resp = { status: number; text: string; json: any; setCookie: string[] };
    function req(method: string, urlPath: string, o: { headers?: Record<string, string>; json?: unknown } = {}): Promise<Resp> {
      return new Promise((resolve, reject) => {
        const headers: Record<string, string> = { ...(o.headers || {}) };
        const bodyStr = o.json !== undefined ? JSON.stringify(o.json) : undefined;
        if (bodyStr !== undefined) { headers["Content-Type"] = "application/json"; headers["Content-Length"] = String(Buffer.byteLength(bodyStr)); }
        const r = http.request({ method, host: "127.0.0.1", port, path: urlPath, headers }, (resp) => {
          const chunks: Buffer[] = [];
          resp.on("data", (c) => chunks.push(c as Buffer));
          resp.on("end", () => {
            const text = Buffer.concat(chunks).toString("utf8");
            let json: any = null;
            try { json = JSON.parse(text); } catch { /* html */ }
            const sc = resp.headers["set-cookie"];
            resolve({ status: resp.statusCode || 0, text, json, setCookie: Array.isArray(sc) ? sc : sc ? [String(sc)] : [] });
          });
        });
        r.on("error", reject);
        if (bodyStr) r.write(bodyStr);
        r.end();
      });
    }
    const sessionFrom = (r: Resp): string => {
      for (const c of r.setCookie) {
        const m = /^rfb_owner_session=([^;]+)/.exec(c);
        if (m && m[1]) return m[1];
      }
      return "";
    };
    const verify = (agentId: string, claimId: string, code: string, headers: Record<string, string> = {}) =>
      req("POST", `/api/marketplace/agents/${encodeURIComponent(agentId)}/claim/verify`, { json: { claimId, code }, headers });
    const portal = (agentId: string, token: string) =>
      req("GET", `/eier/${encodeURIComponent(agentId)}/portal`, { headers: { Cookie: `rfb_owner_session=${token}` } });
    const sessionRows = (agentId: string): any[] => db.prepare("SELECT * FROM magic_links WHERE agent_id = ?").all(agentId) as any[];
    const hasCard = (r: Resp): boolean => r.text.includes('data-product-import-ready="1"');

    // ── fixtures ────────────────────────────────────────────────────────
    // A profile with no owner, its own farm address in agent_knowledge.email.
    // No website unless asked: the takeover prefetch then never starts a fetch.
    function agent(id: string, o: { website?: string } = {}): string {
      db.prepare(
        `INSERT INTO agents (id, name, description, provider, contact_email, url, role, api_key,
          categories, tags, skills, capabilities, languages, city, lat, lng,
          trust_score, is_active, is_verified, discovery_count, interaction_count,
          total_interactions, created_at, last_seen_at, claimed_at, vertical_id, origin)
         VALUES (?, ?, 'En liten gård.', 'p', ?, 'https://example.no', 'producer', ?,
          '["meat"]', '[]', '[]', '{}', '["no"]', 'Testby', 59.91, 10.75, 0.7, 1, 0, 0, 0, 0, datetime('now'), datetime('now'), NULL, 'rfb', 'discovery')`,
      ).run(id, `Gard ${id}`, `registrert@${id}.example.no`, `key-${id}`);
      db.prepare(
        `INSERT INTO agent_knowledge (agent_id, email, website, products, data_source, verification_status, verified_second_line)
         VALUES (?, ?, ?, '[]', 'auto', 'verified', 0)`,
      ).run(id, `Post@${id}.example.no`, o.website ?? null);
      marketplaceRegistry._agentsCache = null;
      return id;
    }
    const farmAddress = (id: string): string => `post@${id}.example.no`;
    /** A real claim through the service: the code goes to the farm's own address. */
    function openClaim(agentId: string, typed = "kari@typed.example.no"): { claimId: string; code: string } {
      const r = knowledgeService.requestClaim(agentId, { claimantName: "Kari", claimantEmail: typed }) as any;
      if (r.kind !== "code_sent") throw new Error(`claim for ${agentId} not sent: ${r.kind}`);
      return { claimId: r.claimId, code: r.verificationCode };
    }
    const sqlTs = (ms: number) => new Date(ms).toISOString().slice(0, 19).replace("T", " ");
    /** One fresh owner/takeover fetch with pending suggestions (the card's subject). */
    function stage(agentId: string, names: string[]): void {
      const runId = `p9-run-${agentId}`;
      const at = sqlTs(Date.now() - 1000);
      db.prepare(
        `INSERT INTO product_import_runs (id, mode, status, params_json, profiles_total, agent_id, campaign, outcome, created_at, finished_at)
         VALUES (?, 'owner_fetch', 'completed', ?, 1, ?, 'owner-prefetch', 'ok', ?, ?)`,
      ).run(runId, JSON.stringify({ website: null }), agentId, at, at);
      names.forEach((n, i) => {
        db.prepare(
          `INSERT INTO product_import_candidates (id, run_id, agent_id, position, name, name_norm, price_nok, price_text, unit, price_is_from, price_excl_vat, tier, rules_json, fetched_at, status, diff_kind, created_at)
           VALUES (?, ?, ?, ?, ?, ?, 50, '50 kr', 'stk', 0, 0, 'structured', '[]', ?, 'pending', NULL, ?)`,
        ).run(`${runId}-c${i}`, runId, agentId, i, n, n.toLowerCase(), at, at);
      });
    }

    const ON = ["p9-on", "p9-nocard", "p9-off", "p9-wrong", "p9-exp", "p9-replay", "p9-other", "p9-again", "p9-addr", "p9-dash"];
    for (const id of ON) agent(id, id === "p9-on" ? { website: "https://www.p9-gard.no/butikk" } : {});
    agent("p9-nopage");
    stage("p9-on", ["Honning", "Egg"]);

    process.env.OWNER_DASHBOARD_ENABLED = "1";
    process.env.OWNER_FEATURES_ALLOWED_SUBJECTS = ON.map((id) => `rfb:${id}`).join(",");
    process.env.PRODUCT_IMPORT_ENABLED = "pilot";
    process.env.PRODUCT_PREFETCH_OWNER_ENABLED = "1";

    // ══ (off) flag off: as today ═══════════════════════════════════════════
    {
      const { claimId, code } = openClaim("p9-off");
      const v = await verify("p9-off", claimId, code);
      eq(v.status, 200, "off: the right code → 200");
      eq(Object.keys(v.json?.data ?? {}), ["claimToken", "agentId", "trustScore"], "off: the response body has exactly today's keys (no redirectTo)");
      eq(v.json?.message, "Agenten er nå din! Bruk claim-token for å oppdatere informasjon.", "off: the message is unchanged");
      eq(sessionFrom(v), "", "off: no owner session cookie");
      eq(sessionRows("p9-off").length, 0, "off: no session row");
      eq(ownerPortal.ownerClaimDirectPortalEnabled(), false, "off: the flag reads off when unset");
    }

    process.env.OWNER_CLAIM_DIRECT_PORTAL_ENABLED = "1";

    // ══ (on) flag on + owner page on ═════════════════════════════════════
    {
      const { claimId, code } = openClaim("p9-on");
      const v = await verify("p9-on", claimId, code);
      eq(v.status, 200, "on: the right code → 200");
      eq(v.json?.data?.redirectTo, "/eier/p9-on/portal", "on: the response sends the owner to /eier/<id>/portal");
      ok(typeof v.json?.data?.claimToken === "string" && v.json.data.claimToken.startsWith("claim_"), "on: the claim token is still issued (/selger keeps working)");
      eq(v.json?.message, "Agenten er nå din! Bruk claim-token for å oppdatere informasjon.", "on: the message is unchanged");
      const token = sessionFrom(v);
      ok(/^[0-9a-f]{64}$/.test(token), "on: an rfb_owner_session cookie is set");
      const cookie = v.setCookie.find((c) => c.startsWith("rfb_owner_session=")) || "";
      ok(/HttpOnly/i.test(cookie) && /Secure/i.test(cookie) && /SameSite=Lax/i.test(cookie) && /Path=\//.test(cookie), "on: the cookie is HttpOnly, Secure, SameSite=Lax, Path=/ (as the login link's)");
      const rows = sessionRows("p9-on");
      eq(rows.length, 1, "on: one session row");
      const row = rows[0] || {};
      ok(String(row.id).startsWith("mlsess_") && row.used === 1 && row.token === token, "on: the row is an mlsess_ session (used), the same kind the claim-approval login link opens");
      eq(row.email, farmAddress("p9-on"), "on: the session is bound to the address the code went to");
      const life = Date.parse(row.expires_at) - Date.parse(row.created_at);
      ok(Math.abs(life - 7 * DAY) < 5000, "on: 7-day life with sliding off (the login link's rule)");
      const claim = db.prepare("SELECT status, claimant_email, code_sent_to FROM agent_claims WHERE id = ?").get(claimId) as any;
      eq([claim.status, claim.claimant_email, claim.code_sent_to], ["verified", farmAddress("p9-on"), farmAddress("p9-on")], "on: the claim is verified; its login address is the code address");
      eq(knowledgeService.createMagicLink(farmAddress("p9-on")).agentId, "p9-on", "addr: the /selger e-mail login would go to that same address");
      const p = await portal("p9-on", token);
      eq(p.status, 200, "on: the session opens /eier/<id>/portal (no second login)");
      ok(hasCard(p) && p.text.includes("Varene dine er hentet"), "on: the card «Varene dine er hentet» shows (pending suggestions)");
      eq((await portal("p9-other", token)).status, 403, "on: the session is for this profile only");
    }

    // The card is only there with pending suggestions; the redirect still is.
    {
      const { claimId, code } = openClaim("p9-nocard");
      const v = await verify("p9-nocard", claimId, code);
      eq(v.json?.data?.redirectTo, "/eier/p9-nocard/portal", "on: without suggestions the owner still goes to the owner page");
      const p = await portal("p9-nocard", sessionFrom(v));
      ok(p.status === 200 && !hasCard(p), "on: no card without pending suggestions");
    }

    // ══ (page) owner page off for the profile ══════════════════════════════
    {
      const { claimId, code } = openClaim("p9-nopage");
      const v = await verify("p9-nopage", claimId, code);
      eq(v.status, 200, "page: not on the allowlist → the claim still succeeds");
      eq(Object.keys(v.json?.data ?? {}), ["claimToken", "agentId", "trustScore"], "page: not on the allowlist → today's body");
      eq([sessionFrom(v), sessionRows("p9-nopage").length], ["", 0], "page: not on the allowlist → no session");
    }
    {
      process.env.OWNER_DASHBOARD_ENABLED = "0";
      const { claimId, code } = openClaim("p9-dash");
      const v = await verify("p9-dash", claimId, code);
      eq([v.status, v.json?.data?.redirectTo, sessionFrom(v), sessionRows("p9-dash").length], [200, undefined, "", 0],
        "page: OWNER_DASHBOARD_ENABLED off → today's flow, no session");
      process.env.OWNER_DASHBOARD_ENABLED = "1";
    }

    // ══ (deny) no confirmed code → never a session ═════════════════════════
    {
      const { claimId, code } = openClaim("p9-wrong");
      const wrong = code === "000000" ? "111111" : "000000";
      const v = await verify("p9-wrong", claimId, wrong);
      eq([v.status, v.json?.data?.status], [400, "invalid_code"], "deny: a wrong code → 400 invalid_code");
      eq([sessionFrom(v), v.json?.data?.redirectTo, sessionRows("p9-wrong").length], ["", undefined, 0], "deny: a wrong code → no cookie, no redirect, no session");
    }
    {
      const { claimId, code } = openClaim("p9-exp");
      db.prepare("UPDATE agent_claims SET expires_at = ? WHERE id = ?").run(new Date(Date.now() - 60_000).toISOString(), claimId);
      const v = await verify("p9-exp", claimId, code);
      eq([v.status, v.json?.data?.status], [400, "expired"], "deny: an expired code → 400 expired");
      eq([sessionFrom(v), sessionRows("p9-exp").length], ["", 0], "deny: an expired code → no session");
    }
    {
      const { claimId, code } = openClaim("p9-replay");
      const first = await verify("p9-replay", claimId, code);
      eq(first.json?.data?.redirectTo, "/eier/p9-replay/portal", "deny: (setup) the first confirmation opens a session");
      const again = await verify("p9-replay", claimId, code);
      eq([again.status, again.json?.data?.status], [400, "verified"], "deny: replaying the same code → 400 verified");
      eq([sessionFrom(again), sessionRows("p9-replay").length], ["", 1], "deny: a replay opens no new session");
    }
    {
      // Someone else's claim, presented on this profile's route.
      const { claimId, code } = openClaim("p9-other");
      const v = await verify("p9-wrong", claimId, code);
      eq([v.status, v.json?.data?.status], [400, "not_found"], "deny: another profile's claim on this route → not_found");
      eq([sessionFrom(v), sessionRows("p9-wrong").length, sessionRows("p9-other").length], ["", 0, 0], "deny: … and no session on either profile");
    }

    // ══ (again) an existing session for this owner is reused ═══════════════
    {
      const { claimId, code } = openClaim("p9-again");
      const live = "a".repeat(64);
      db.prepare("INSERT INTO magic_links (id, email, token, agent_id, used, created_at, expires_at) VALUES ('mlsess_p9again', ?, ?, 'p9-again', 1, ?, ?)")
        .run(farmAddress("p9-again"), live, new Date().toISOString(), new Date(Date.now() + DAY).toISOString());
      const v = await verify("p9-again", claimId, code, { Cookie: `rfb_owner_session=${live}` });
      eq([v.json?.data?.redirectTo, sessionFrom(v), sessionRows("p9-again").length], ["/eier/p9-again/portal", "", 1],
        "again: a live session for this owner → redirect, no second session");
    }

    // ══ (addr) the code address must be the login address ══════════════════
    {
      // A verified claim whose code went elsewhere than its login address.
      db.prepare(
        `INSERT INTO agent_claims (id, agent_id, claimant_name, claimant_email, status, verification_method, code_sent_to, verified_at, created_at)
         VALUES ('p9-addr-claim', 'p9-addr', 'Kari', 'kari@annen.example.no', 'verified', 'email', ?, ?, ?)`,
      ).run(farmAddress("p9-addr"), new Date().toISOString(), new Date().toISOString());
      db.prepare("UPDATE agents SET claimed_at = ? WHERE id = 'p9-addr'").run(new Date().toISOString());
      const fakeReq: any = { headers: {}, cookies: {} };
      let cookieSet = false;
      const fakeRes: any = { cookie() { cookieSet = true; return fakeRes; }, headersSent: false };
      eq(ownerPortal.issueOwnerSessionForClaimVerify(fakeReq, fakeRes, "p9-addr", "p9-addr-claim"), null, "addr: code address ≠ login address → no session");
      eq([cookieSet, sessionRows("p9-addr").length], [false, 0], "addr: … no cookie, no row");
      db.prepare("UPDATE agent_claims SET code_sent_to = NULL WHERE id = 'p9-addr-claim'").run();
      eq(ownerPortal.issueOwnerSessionForClaimVerify(fakeReq, fakeRes, "p9-addr", "p9-addr-claim"), null, "addr: no code address → no session");
      eq(ownerPortal.issueOwnerSessionForClaimVerify(fakeReq, fakeRes, "p9-nocard", "p9-addr-claim"), null, "addr: a claim of another profile → no session");
      eq(cookieSet, false, "addr: still no cookie");
    }

    // ══ (ui) selger.html ═════════════════════════════════════════════════
    {
      const html = fs.readFileSync(path.join(__dirname, "..", "public", "selger.html"), "utf8");
      ok(html.includes(`<button class="btn btn-primary" id="btnVerifyClaim">Bekreft og gå til dashboardet</button>`), "ui: the button keeps «Bekreft og gå til dashboardet»");
      ok(html.includes("/^\\/eier\\/[^\\/?#]+\\/portal$/.test(ownerPage)") && html.includes("window.location.href = ownerPage"),
        "ui: the page follows only a redirectTo of the form /eier/<id>/portal");
      ok(html.includes("setTimeout(function() { loadDashboard(); }, 1000);"), "ui: without redirectTo it loads the /selger dashboard as before");
    }
  } catch (err) {
    failed++;
    failures.push(`owner-claim-direct-portal: unexpected error: ${err instanceof Error ? (err.stack || err.message) : String(err)}`);
  } finally {
    // Let the takeover-prefetch setImmediate callbacks run against this DB before it is swapped back.
    await new Promise<void>((resolve) => setImmediate(() => resolve()));
    console.log = prevLog;
    console.error = prevErr;
    if (server) await new Promise<void>((resolve) => server!.close(() => resolve()));
    emailSvc.isConfigured = origConfigured;
    emailSvc.transporter = origTransporter;
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
    if (prevDb) initMod.__setDbForTesting(prevDb);
    try { db.close(); } catch { /* ignore */ }
  }

  return { passed, failed, failures };
}

if (require.main === module) {
  if (!process.env.NODE_ENV) process.env.NODE_ENV = "test";
  if (!process.env.EMAIL_FORCE_DRY_RUN) process.env.EMAIL_FORCE_DRY_RUN = "true";
  runOwnerClaimDirectPortalTests({ log: true }).then((r) => {
    console.log(`\nowner-claim-direct-portal: ${r.passed} passed, ${r.failed} failed`);
    if (r.failed > 0) console.log(r.failures.join("\n"));
    process.exit(r.failed > 0 ? 1 : 0);
  });
}
