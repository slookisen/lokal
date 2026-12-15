/**
 * rfb-claim-gratis-epost-merke.test.ts — dev-request
 * 2026-11-06-rfb-krav-for-portal-og-okter-ved-eierskifte, slice 6 (punkt 4 A).
 *
 * A rule-1 claim code that went to the profile's known farm address on a
 * free-mail domain still gives ownership, but the «Verifisert» badge
 * (agents.is_verified) is withheld exactly like P2 (domain_code_sent):
 *   (AK6a) rule-1 code to a gmail farm address → verifyClaim succeeds, claim
 *          verified, claimed_at set, is_verified stays 0, recommendation
 *          farm_email_free_mail; the claimant's response and mail unchanged;
 *   (AK6b) rule-1 code to the farm's own (non-free-mail) domain → badge 1;
 *   (AK6c) an admin approval (approveClaimReview) of such a claim gives the badge;
 *   (AK6d) owner portal «Bestillinger» card: an owner with a withheld badge
 *          reads why, every other owner's card is byte-identical.
 *
 * Same harness as rfb-claim-domeneregel.test.ts: the real handlers off the
 * routers' stacks, fake req/res, an in-memory DB and a stub mail transporter.
 *
 * Exported runRfbClaimGratisEpostMerkeTests({log}) -> TestSummary; wired into
 * tests/test.ts. Standalone: npx tsx src/routes/rfb-claim-gratis-epost-merke.test.ts
 */

import Database from "better-sqlite3";

export interface TestSummary {
  passed: number;
  failed: number;
  failures: string[];
}

interface HandlerResult {
  status: number;
  body: any;
}

interface SentMail {
  to: string;
  subject: string;
  text: string;
}

export async function runRfbClaimGratisEpostMerkeTests(opts: { log?: boolean } = {}): Promise<TestSummary> {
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
  const prevDb = initMod.__peekDbForTesting();
  const db = new Database(":memory:");
  db.pragma("journal_mode = DELETE");

  const ENV_KEYS = ["CLAIM_DOMAIN_RULE_ENABLED", "CLAIM_CODE_MAX_FAILED_ATTEMPTS", "CLAIM_CODE_PROFILE_WINDOW_HOURS",
    "CLAIM_CODE_SENDS_PER_HOUR_MAX", "CLAIM_REVIEW_OPEN_PER_PROFILE_MAX", "CLAIM_REVIEW_INSERTS_PER_HOUR_MAX",
    "ADMIN_KEY", "ADMIN_NOTIFICATION_EMAIL", "NODE_ENV", "FLY_APP_NAME"] as const;
  const savedEnv: Record<string, string | undefined> = {};
  for (const k of ENV_KEYS) savedEnv[k] = process.env[k];
  for (const k of ENV_KEYS.slice(0, 6)) delete process.env[k];
  // This suite sends more codes than the platform's hourly default (10).
  process.env.CLAIM_CODE_SENDS_PER_HOUR_MAX = "100";
  process.env.CLAIM_REVIEW_INSERTS_PER_HOUR_MAX = "200";
  const ADMIN = process.env.ADMIN_KEY || process.env.ANALYTICS_ADMIN_KEY || "rfb-claim-gratis-epost-merke-standalone-key";
  if (!process.env.ADMIN_KEY && !process.env.ANALYTICS_ADMIN_KEY) process.env.ADMIN_KEY = ADMIN;
  delete process.env.ADMIN_NOTIFICATION_EMAIL;

  const emailSvc = (require("../services/email-service") as typeof import("../services/email-service")).emailService as any;
  const origConfigured = emailSvc.isConfigured;
  const origTransporter = emailSvc.transporter;
  const mails: SentMail[] = [];
  emailSvc.isConfigured = true;
  emailSvc.transporter = {
    sendMail: async (m: Record<string, any>) => {
      mails.push({ to: String(m.to), subject: String(m.subject), text: String(m.text ?? "") });
      return { messageId: `stub-${mails.length}` };
    },
  };
  const codeIn = (m: SentMail | undefined): string => (m?.text.match(/\b(\d{6})\b/) ?? [])[1] ?? "";

  function findRoute(router: any, path: string, method: "get" | "post"): any {
    const layer = (router.stack as any[]).find((l: any) => l.route && l.route.path === path && l.route.methods?.[method]);
    if (!layer) throw new Error(`route not found: ${method.toUpperCase()} ${path}`);
    return layer.route;
  }
  const handlerOf = (router: any, path: string, method: "get" | "post"): Function => {
    const route = findRoute(router, path, method);
    return route.stack[route.stack.length - 1].handle;
  };
  function makeReq(o: { params?: Record<string, string>; body?: any; headers?: Record<string, string> }): any {
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(o.headers || {})) headers[k.toLowerCase()] = v;
    return {
      params: o.params || {}, body: o.body, query: {}, headers, ip: "127.0.0.1", lang: "no", protocol: "https",
      get(name: string) { return name.toLowerCase() === "host" ? "rettfrabonden.com" : headers[name.toLowerCase()]; },
    };
  }
  function invoke(handler: Function, req: any): Promise<HandlerResult> {
    return new Promise((resolve) => {
      let status = 200;
      let settled = false;
      const done = (body: any) => { if (!settled) { settled = true; resolve({ status, body }); } };
      const res: any = {
        status(c: number) { status = c; return res; },
        json(p: any) { done(p); return res; },
        send(p: any) { done(p); return res; },
        end() { done(undefined); return res; },
        header() { return res; }, set() { return res; }, type() { return res; }, setHeader() { return res; },
      };
      try {
        const p = handler(req, res, () => done({ __next: true }));
        if (p && typeof p.catch === "function") p.catch((err: any) => done({ __error: String(err) }));
      } catch (err) {
        done({ __error: String(err) });
      }
    });
  }

  try {
    initMod.__setDbForTesting(db);
    initMod.__initSchemaForTesting(db);
    try { (require("../config/vertical-config") as typeof import("../config/vertical-config")).loadConfigsAtBoot(); } catch { /* already loaded */ }

    delete require.cache[require.resolve("./marketplace")];
    const marketplaceRouter = require("./marketplace").default as any;
    const { knowledgeService } = require("../services/knowledge-service") as typeof import("../services/knowledge-service");
    const { marketplaceRegistry } = require("../services/marketplace-registry") as typeof import("../services/marketplace-registry");
    const { maskEmail } = require("../services/gardssalg-claim") as typeof import("../services/gardssalg-claim");

    const claimH = handlerOf(marketplaceRouter, "/agents/:id/claim", "post");
    const verifyH = handlerOf(marketplaceRouter, "/agents/:id/claim/verify", "post");

    // ── fixtures ────────────────────────────────────────────────────────
    const insAgent = db.prepare(
      `INSERT INTO agents (id, name, description, provider, contact_email, url, role, api_key, origin, is_vetted)
       VALUES (?, ?, 'En gård med egne produkter.', 'test', ?, ?, 'producer', ?, 'discovery', 1)`,
    );
    function agent(id: string, listed: string): string {
      insAgent.run(id, `Gård ${id}`, `registrert@${id}.example.test`, `https://${id}.example.test`, `key-${id}`);
      db.prepare(`INSERT INTO agent_knowledge (agent_id, email, data_source, curated_fields, field_provenance) VALUES (?, ?, 'auto', '{}', '{}')`)
        .run(id, listed);
      marketplaceRegistry._agentsCache = null;
      return id;
    }
    const claimRow = (id: string): any => db.prepare("SELECT * FROM agent_claims WHERE id = ?").get(id);
    const agentRow = (id: string): any => db.prepare("SELECT is_verified, is_vetted, claimed_at, claimed_via FROM agents WHERE id = ?").get(id);
    const claim = (agentId: string, body: Record<string, unknown>) => invoke(claimH, makeReq({ params: { id: agentId }, body }));
    const verify = (agentId: string, claimId: string, code: unknown) => invoke(verifyH, makeReq({ params: { id: agentId }, body: { claimId, code } }));
    const logs: string[] = [];
    const origLog = console.log;
    console.log = (...a: unknown[]) => { logs.push(a.map(String).join(" ")); if (log) origLog(...a); };

    try {
      // ══ (AK6a) rule 1 to a gmail farm address → owner, no badge ══════════
      {
        agent("fm-gmail", "Gard.FmGmail@Gmail.com");
        const m0 = mails.length;
        const r = await claim("fm-gmail", { name: "Kari", email: "kari@noe-annet.no" });
        eq([r.status, r.body?.data?.status], [200, "code_sent"], "AK6a: rule-1 claim → 200 code_sent");
        eq([mails.length, mails[mails.length - 1]?.to], [m0 + 1, "gard.fmgmail@gmail.com"], "AK6a: one mail, to the known farm address");
        ok(String(r.body?.message).startsWith("Verifiseringskode sendt til gårdens e-post "), "AK6a: the response says the farm's address (as rule 1)");
        eq(r.body?.data?.sentTo, maskEmail("gard.fmgmail@gmail.com"), "AK6a: … masked, as before");
        const row = claimRow(r.body.data.claimId);
        eq([row.status, row.code_sent_to, row.recommendation, row.review_reason], ["code_sent", "gard.fmgmail@gmail.com", "farm_email_free_mail", null],
          "AK6a: claim row records recommendation farm_email_free_mail, no review reason");

        const v = await verify("fm-gmail", r.body.data.claimId, codeIn(mails[mails.length - 1]));
        eq(v.status, 200, "AK6a: the right code → 200");
        ok(String(v.body?.data?.claimToken ?? "").startsWith("claim_"), "AK6a: claim token issued");
        eq(claimRow(r.body.data.claimId).status, "verified", "AK6a: claim verified");
        const a = agentRow("fm-gmail");
        ok(!!a.claimed_at, "AK6a: agents.claimed_at stamped");
        eq([a.is_verified, a.claimed_via, a.is_vetted], [0, "claim", 1], "AK6a: is_verified stays 0, claimed_via 'claim', is_vetted untouched");
        ok(logs.some((l) => l.includes(`[claim-verify:free-mail-rule] withheld is_verified badge for fm-gmail: claim ${r.body.data.claimId} (rule 1 code went to a free-mail address)`)),
          "AK6a: the withheld badge is logged");
        eq(knowledgeService.createMagicLink("gard.fmgmail@gmail.com").agentId, "fm-gmail", "AK6a: e-mail login reaches the profile");

        // Also a Norwegian ISP domain and a subdomain of one count as free-mail.
        agent("fm-online", "post@mail.online.no");
        const ro = await claim("fm-online", { name: "Ola", email: "ola@x.no" });
        eq(claimRow(ro.body.data.claimId).recommendation, "farm_email_free_mail", "AK6a: mail.online.no is free-mail too");
      }

      // ══ (AK6b) rule 1 to the farm's own domain → badge as before ═════════
      {
        agent("fm-own", "post@gard-egen-domene.no");
        const r = await claim("fm-own", { name: "Per", email: "per@gard-egen-domene.no" });
        eq([r.status, mails[mails.length - 1]?.to], [200, "post@gard-egen-domene.no"], "AK6b: code to the farm's own-domain address");
        eq(claimRow(r.body.data.claimId).recommendation, null, "AK6b: recommendation stays NULL (as before)");
        const v = await verify("fm-own", r.body.data.claimId, codeIn(mails[mails.length - 1]));
        eq(v.status, 200, "AK6b: the right code → 200");
        eq([agentRow("fm-own").is_verified, agentRow("fm-own").claimed_via], [1, "claim"], "AK6b: is_verified = 1 (unchanged behaviour)");
      }

      // ══ (AK6c) admin approval of such a claim gives the badge ═════════════
      {
        agent("fm-admin", "gard.fmadmin@hotmail.com");
        const r = await claim("fm-admin", { name: "Siri", email: "siri@y.no" });
        const id = r.body.data.claimId;
        eq(claimRow(id).recommendation, "farm_email_free_mail", "AK6c: free-mail rule-1 claim");
        // The profile gets an owner after the code went out → verify queues it
        // (rule 3), the recommendation stays on the row.
        db.prepare("UPDATE agents SET claimed_at = ?, claimed_via = 'admin' WHERE id = 'fm-admin'").run(new Date().toISOString());
        const v = await verify("fm-admin", id, codeIn(mails[mails.length - 1]));
        eq([v.status === 200, claimRow(id).status, claimRow(id).recommendation], [false, "pending_review", "farm_email_free_mail"],
          "AK6c: queued for the admin, recommendation kept");
        eq(agentRow("fm-admin").is_verified, 0, "AK6c: no badge before the approval");
        const ap = knowledgeService.approveClaimReview(id);
        eq([ap.ok, ap.ok && ap.isVerified, agentRow("fm-admin").is_verified, claimRow(id).status], [true, true, 1, "verified"],
          "AK6c: approveClaimReview gives the badge (the free-mail gate is only for the code path)");
      }

      // ══ (AK6d) the «Bestillinger» card ═══════════════════════════════════
      {
        const portal = require("./owner-portal") as typeof import("./owner-portal");
        eq(portal.claimBadgeWithheld(db as any, "fm-gmail"), true, "AK6d: a free-mail rule-1 owner has a withheld badge");
        eq(portal.claimBadgeWithheld(db as any, "fm-own"), false, "AK6d: an own-domain owner (badge on) has not");
        eq(portal.claimBadgeWithheld(db as any, "fm-admin"), false, "AK6d: an admin-approved owner (badge on) has not");
        eq(portal.claimBadgeWithheld(db as any, "fm-online"), false, "AK6d: no verified claim yet → not withheld");
        // A P2 owner (domain_code_sent) is covered the same way.
        agent("p2-owner", "");
        db.prepare(`INSERT INTO agent_claims (id, agent_id, claimant_name, claimant_email, verification_method, status, recommendation, created_at)
                    VALUES ('p2c', 'p2-owner', 'P', 'p@p2.no', 'email', 'verified', 'domain_code_sent', ?)`).run(new Date().toISOString());
        eq(portal.claimBadgeWithheld(db as any, "p2-owner"), true, "AK6d: a P2 owner without the badge is withheld too");
        db.prepare("UPDATE agents SET is_verified = 1 WHERE id = 'p2-owner'").run();
        eq(portal.claimBadgeWithheld(db as any, "p2-owner"), false, "AK6d: … not once an admin has set the badge");

        const unverified = { id: "fm-gmail", order_notifications_opt_in: 0, is_verified: 0 };
        const card = portal.ordersCardHtml(unverified, "", true);
        ok(card.includes(portal.OWNER_BADGE_WITHHELD_TEXT), "AK6d: the withheld owner's card says the profile is theirs and when the badge comes");
        ok(card.includes("Profilen er din. Merket «Verifisert» kommer når vi har bekreftet gården (telefon, egen nettside, Brreg eller Bondens marked)."),
          "AK6d: … with the agreed text");
        ok(!card.includes("Bekreft først at du eier profilen") && !card.includes("/selger?agent="), "AK6d: … no «Bekreft først» text, no claim link");
        ok(portal.ordersCardHtml(unverified, "<p>x</p>", true).endsWith("<p>x</p>\n      </div>"), "AK6d: … extraHtml still appended inside the card");

        // Every other owner: byte-identical with or without the new argument.
        const others = [
          { id: "a", order_notifications_opt_in: 0, is_verified: 0 },
          { id: "a", order_notifications_opt_in: 1, is_verified: 0 },
          { id: "a", order_notifications_opt_in: 0, is_verified: 1 },
          { id: "a", order_notifications_opt_in: 1, is_verified: 1 },
          { id: "a" },
        ];
        for (const o of others) {
          eq(portal.ordersCardHtml(o, "", false), portal.ordersCardHtml(o), `AK6d: byte-identical when not withheld (${JSON.stringify(o)})`);
          eq(portal.ordersCardHtml(o, "<i>e</i>", false), portal.ordersCardHtml(o, "<i>e</i>"), `AK6d: byte-identical with extraHtml (${JSON.stringify(o)})`);
        }
        ok(portal.ordersCardHtml(others[0]!).includes("Bekreft først at du eier profilen"), "AK6d: a not-yet-owner still gets «Bekreft først…»");
        // badgeWithheld never overrides a verified or opted-in card.
        for (const o of others.slice(1, 4)) {
          eq(portal.ordersCardHtml(o, "", true), portal.ordersCardHtml(o), `AK6d: verified/opt-in card unchanged even if flagged (${JSON.stringify(o)})`);
        }
      }
    } finally {
      console.log = origLog;
    }
  } catch (err) {
    failed++;
    failures.push(`rfb-claim-gratis-epost-merke: unexpected error: ${err instanceof Error ? (err.stack || err.message) : String(err)}`);
  } finally {
    emailSvc.isConfigured = origConfigured;
    emailSvc.transporter = origTransporter;
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
    if (prevDb) initMod.__setDbForTesting(prevDb);
    try { delete require.cache[require.resolve("./marketplace")]; } catch { /* ignore */ }
  }

  return { passed, failed, failures };
}

if (require.main === module) {
  if (!process.env.NODE_ENV) process.env.NODE_ENV = "test";
  if (!process.env.EMAIL_FORCE_DRY_RUN) process.env.EMAIL_FORCE_DRY_RUN = "true";
  runRfbClaimGratisEpostMerkeTests({ log: true }).then((r) => {
    console.log(`\nrfb-claim-gratis-epost-merke: ${r.passed} passed, ${r.failed} failed`);
    if (r.failed > 0) console.log(r.failures.join("\n"));
    process.exit(r.failed > 0 ? 1 : 0);
  });
}
