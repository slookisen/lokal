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
 *          reads why, every other owner's card is byte-identical;
 *   (AK6e) finding merke-vurdering-uten-avslag: claim-review-reject on a
 *          badge_review entry declines the badge — the owner keeps the
 *          profile and access, the entry leaves the queue, and an approval
 *          can still give the badge later; the owner's card then reads
 *          OWNER_BADGE_DECLINED_TEXT (wording approved by Daniel 2026-12-21).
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
    "ADMIN_KEY", "ADMIN_NOTIFICATION_EMAIL", "NODE_ENV", "FLY_APP_NAME", "OWNER_FEATURES_ALLOWED_SUBJECTS"] as const;
  const savedEnv: Record<string, string | undefined> = {};
  for (const k of ENV_KEYS) savedEnv[k] = process.env[k];
  for (const k of ENV_KEYS.slice(0, 6)) delete process.env[k];
  // This suite sends more codes than the platform's hourly default (10).
  process.env.CLAIM_CODE_SENDS_PER_HOUR_MAX = "100";
  process.env.CLAIM_REVIEW_INSERTS_PER_HOUR_MAX = "200";
  const ADMIN = process.env.ADMIN_KEY || process.env.ANALYTICS_ADMIN_KEY || "rfb-claim-gratis-epost-merke-standalone-key";
  if (!process.env.ADMIN_KEY && !process.env.ANALYTICS_ADMIN_KEY) process.env.ADMIN_KEY = ADMIN;
  delete process.env.ADMIN_NOTIFICATION_EMAIL;
  delete process.env.OWNER_FEATURES_ALLOWED_SUBJECTS;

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
    delete require.cache[require.resolve("./admin-agents")];
    const marketplaceRouter = require("./marketplace").default as any;
    const adminAgentsRouter = require("./admin-agents").default as any;
    const { knowledgeService } = require("../services/knowledge-service") as typeof import("../services/knowledge-service");
    const { marketplaceRegistry } = require("../services/marketplace-registry") as typeof import("../services/marketplace-registry");
    const { maskEmail } = require("../services/gardssalg-claim") as typeof import("../services/gardssalg-claim");

    const claimH = handlerOf(marketplaceRouter, "/agents/:id/claim", "post");
    const verifyH = handlerOf(marketplaceRouter, "/agents/:id/claim/verify", "post");
    const queueH = handlerOf(adminAgentsRouter, "/claim-review-queue", "get");
    const approveH = handlerOf(adminAgentsRouter, "/claim-review-approve", "post");
    const rejectH = handlerOf(adminAgentsRouter, "/claim-review-reject", "post");
    const admin = { "x-admin-key": ADMIN };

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

      // ══ (AK6c, fix-up r1) a code-verified owner without the badge is in the
      //    admin queue as «Manuell vurdering av merket»; approval sets only the badge
      {
        const ks = require("../services/knowledge-service") as typeof import("../services/knowledge-service");
        const queue = () => knowledgeService.listClaimReviewQueue();
        const entryOf = (claimId: string) => queue().entries.find((e) => e.claim_id === claimId);

        // A rule-1 claim to gmail, verified with the code.
        agent("bq-gmail", "bq.gard@gmail.com");
        const r = await claim("bq-gmail", { name: "Bo", email: "bo@z.no" });
        const id = r.body.data.claimId;
        eq((await verify("bq-gmail", id, codeIn(mails[mails.length - 1]))).status, 200, "AK6c-q: setup — gmail rule-1 claim verified with the code");
        const before = claimRow(id);
        const e = entryOf(id);
        eq([e?.kind, e?.reason, e?.label, e?.recommendation, e?.has_owner], ["badge_review", "badge_withheld", "Manuell vurdering av merket", "farm_email_free_mail", 1],
          "AK6c-q: the owner is in listClaimReviewQueue, marked «Manuell vurdering av merket»");
        const q = await invoke(queueH, makeReq({ headers: admin }));
        ok((q.body?.entries ?? []).some((x: any) => x.claim_id === id && x.kind === "badge_review"), "AK6c-q: … also in GET /admin/agents/claim-review-queue");
        eq(q.body?.count, queue().total, "AK6c-q: … and counted");
        ok((q.body?.entries ?? []).filter((x: any) => x.kind !== "badge_review").every((x: any) => x.kind === "claim"), "AK6c-q: queued claims are kind 'claim'");

        eq(knowledgeService.approveClaimReview(id, undefined, "auto_assessment").ok, false, "AK6c-q: the green auto-approval never sets the badge");
        const m0 = mails.length;
        const ap = await invoke(approveH, makeReq({ headers: admin, body: { claimId: id } }));
        eq([ap.status, ap.body?.isVerified, ap.body?.badgeOnly, ap.body?.loginLinkSent], [200, true, true, false],
          "AK6c-q: claim-review-approve on it → 200, badge set, badge only");
        await new Promise<void>((res) => setTimeout(res, 20));
        eq(mails.length, m0, "AK6c-q: … no login mail (the owner already has access)");
        eq(agentRow("bq-gmail").is_verified, 1, "AK6c-q: is_verified = 1 after the admin approval");
        const after = claimRow(id);
        eq([after.status, after.claim_token, after.verified_at, after.claimant_email, agentRow("bq-gmail").claimed_via],
          [before.status, before.claim_token, before.verified_at, before.claimant_email, "claim"],
          "AK6c-q: no new grant: same claim token, verified_at, owner address, claimed_via");
        eq(entryOf(id), undefined, "AK6c-q: … and it leaves the queue");
        eq(knowledgeService.approveClaimReview(id).ok, false, "AK6c-q: a second approval → refused (badge already set)");

        // P2 (domain_code_sent) the same.
        agent("bq-p2", "");
        db.prepare(`INSERT INTO agent_claims (id, agent_id, claimant_name, claimant_email, verification_method, status, recommendation, created_at, verified_at, code_sent_to)
                    VALUES ('bq-p2c', 'bq-p2', 'P', 'p@bq-p2.no', 'email', 'verified', 'domain_code_sent', ?, ?, 'p@bq-p2.no')`).run(new Date().toISOString(), new Date().toISOString());
        db.prepare("UPDATE agents SET claimed_at = ?, claimed_via = 'claim' WHERE id = 'bq-p2'").run(new Date().toISOString());
        eq(entryOf("bq-p2c")?.kind, "badge_review", "AK6c-q: a P2 owner without the badge is in the queue too");
        const ap2 = knowledgeService.approveClaimReview("bq-p2c");
        eq([ap2.ok, ap2.ok && ap2.isVerified, ap2.ok && ap2.badgeOnly, agentRow("bq-p2").is_verified], [true, true, true, 1], "AK6c-q: approving the P2 owner sets the badge");

        // self_registered: the quarantine gate holds.
        db.prepare(`INSERT INTO agents (id, name, description, provider, contact_email, url, role, api_key, origin, is_vetted)
                    VALUES ('bq-self', 'Gård bq-self', 'x', 'test', 'r@bq-self.example.test', 'https://bq-self.example.test', 'producer', 'key-bq-self', 'self_registered', 0)`).run();
        db.prepare(`INSERT INTO agent_claims (id, agent_id, claimant_name, claimant_email, verification_method, status, recommendation, created_at, verified_at)
                    VALUES ('bq-selfc', 'bq-self', 'S', 's@bq-self.no', 'email', 'verified', 'domain_code_sent', ?, ?)`).run(new Date().toISOString(), new Date().toISOString());
        eq(entryOf("bq-selfc"), undefined, "AK6c-q: a self_registered owner is not listed (an approval never gives it the badge)");
        const aps = knowledgeService.approveClaimReview("bq-selfc");
        eq([aps.ok, aps.ok && aps.isVerified, agentRow("bq-self").is_verified], [true, false, 0], "AK6c-q: approving it anyway → is_verified stays 0 (quarantine gate)");

        // An ordinary verified claim with the badge already set → unchanged.
        const ownClaim = (db.prepare("SELECT id FROM agent_claims WHERE agent_id = 'fm-own' AND status = 'verified'").get() as any).id;
        eq(knowledgeService.approveClaimReview(ownClaim), { ok: false, error: "not_pending_review" }, "AK6c-q: an ordinary verified claim (badge on) → not_pending_review, as before");
        eq(entryOf(ownClaim), undefined, "AK6c-q: … and it is not in the queue");

        // N1: only the current owner's claim counts.
        agent("bq-n1", "");
        db.prepare(`INSERT INTO agent_claims (id, agent_id, claimant_name, claimant_email, verification_method, status, recommendation, created_at, verified_at)
                    VALUES ('bq-n1-old', 'bq-n1', 'O', 'o@bq-n1.no', 'email', 'verified', 'domain_code_sent', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z'),
                           ('bq-n1-new', 'bq-n1', 'N', 'n@bq-n1.no', 'email', 'verified', NULL, '2026-02-01T00:00:00.000Z', '2026-02-01T00:00:00.000Z')`).run();
        const portalN1 = require("./owner-portal") as typeof import("./owner-portal");
        eq([portalN1.claimBadgeWithheld(db as any, "bq-n1"), entryOf("bq-n1-old")], [false, undefined],
          "AK6c-q (N1): an older P2 claim does not count when the current owner's claim is an ordinary one");
        eq(knowledgeService.approveClaimReview("bq-n1-old").ok, false, "AK6c-q (N1): … and it cannot be badge-approved");
        ok(ks.CLAIM_REVIEW_QUEUE_LIST_MAX > 0, "AK6c-q: queue cap unchanged");
      }

      // ══ (AK6e) claim-review-reject on a badge_review entry declines the
      //    badge: ownership and access kept, entry leaves the queue ═════════
      {
        const queue = () => knowledgeService.listClaimReviewQueue();
        const entryOf = (claimId: string) => queue().entries.find((e) => e.claim_id === claimId);
        const portal = require("./owner-portal") as typeof import("./owner-portal");

        agent("bd-gmail", "bd.gard@gmail.com");
        const r = await claim("bd-gmail", { name: "Dina", email: "dina@w.no" });
        const id = r.body.data.claimId;
        eq((await verify("bd-gmail", id, codeIn(mails[mails.length - 1]))).status, 200, "AK6e: setup — gmail rule-1 claim verified with the code");
        eq(entryOf(id)?.kind, "badge_review", "AK6e: setup — the owner is a badge_review entry");
        const before = claimRow(id);
        const agentBefore = agentRow("bd-gmail");
        const total0 = queue().total;

        const m0 = mails.length;
        const rj = await invoke(rejectH, makeReq({ headers: admin, body: { claimId: id, note: "ikke bekreftet mot Brreg" } }));
        eq([rj.status, rj.body?.status, rj.body?.badgeOnly, rj.body?.agentId], [200, "badge_declined", true, "bd-gmail"],
          "AK6e: claim-review-reject on it → 200, status badge_declined, badge only");
        await new Promise<void>((res) => setTimeout(res, 20));
        eq(mails.length, m0, "AK6e: … no mail");
        const after = claimRow(id);
        eq([after.status, after.claim_token, after.verified_at, after.claimant_email, after.notes],
          [before.status, before.claim_token, before.verified_at, before.claimant_email, before.notes],
          "AK6e: the claim stays verified: same token, verified_at, owner address, notes");
        ok(!!after.badge_declined_at && !Number.isNaN(Date.parse(after.badge_declined_at)), "AK6e: badge_declined_at stamped (ISO)");
        eq(after.badge_decline_note, "ikke bekreftet mot Brreg", "AK6e: the note is kept in badge_decline_note");
        eq(agentRow("bd-gmail"), agentBefore, "AK6e: the profile is untouched (is_verified 0, claimed_at, claimed_via, is_vetted)");
        eq(knowledgeService.createMagicLink("bd.gard@gmail.com").agentId, "bd-gmail", "AK6e: the owner can still log in");
        eq([entryOf(id), queue().total], [undefined, total0 - 1], "AK6e: the entry leaves the queue and the count drops by one");
        const q = await invoke(queueH, makeReq({ headers: admin }));
        ok(!(q.body?.entries ?? []).some((x: any) => x.claim_id === id), "AK6e: … also gone from GET /admin/agents/claim-review-queue");
        eq([portal.claimBadgeWithheld(db as any, "bd-gmail"), portal.claimBadgeDeclined(db as any, "bd-gmail")], [true, true],
          "AK6e: the badge is still withheld, and now declined (the owner's card says so)");
        ok(logs.some((l) => l.includes(`[claim-review:badge] badge declined for bd-gmail by admin review of claim ${id}; ownership kept`)), "AK6e: the decline is logged");

        const again = await invoke(rejectH, makeReq({ headers: admin, body: { claimId: id } }));
        eq([again.status, again.body?.error], [409, "not_pending_review"], "AK6e: a second decline → 409 not_pending_review");
        eq(claimRow(id).badge_decline_note, "ikke bekreftet mot Brreg", "AK6e: … and the first note is kept");

        const ap = await invoke(approveH, makeReq({ headers: admin, body: { claimId: id } }));
        eq([ap.status, ap.body?.isVerified, ap.body?.badgeOnly, agentRow("bd-gmail").is_verified], [200, true, true, 1],
          "AK6e: the admin can still give the badge after a decline");
        eq([portal.claimBadgeWithheld(db as any, "bd-gmail"), portal.claimBadgeDeclined(db as any, "bd-gmail")], [false, false],
          "AK6e: … after which the badge is neither withheld nor declined");

        // A decline with no note stores NULL.
        agent("bd-p2", "");
        db.prepare(`INSERT INTO agent_claims (id, agent_id, claimant_name, claimant_email, verification_method, status, recommendation, created_at, verified_at, code_sent_to)
                    VALUES ('bd-p2c', 'bd-p2', 'P', 'p@bd-p2.no', 'email', 'verified', 'domain_code_sent', ?, ?, 'p@bd-p2.no')`).run(new Date().toISOString(), new Date().toISOString());
        const r2 = knowledgeService.rejectClaimReview("bd-p2c");
        eq([r2.ok, r2.ok && r2.badgeOnly, claimRow("bd-p2c").badge_decline_note, claimRow("bd-p2c").status, agentRow("bd-p2").is_verified],
          [true, true, null, "verified", 0], "AK6e: a P2 owner's badge can be declined too, without a note");

        // Not a badge_review entry → refused, nothing written.
        db.prepare(`INSERT INTO agents (id, name, description, provider, contact_email, url, role, api_key, origin, is_vetted)
                    VALUES ('bd-self', 'Gård bd-self', 'x', 'test', 'r@bd-self.example.test', 'https://bd-self.example.test', 'producer', 'key-bd-self', 'self_registered', 0)`).run();
        db.prepare(`INSERT INTO agent_claims (id, agent_id, claimant_name, claimant_email, verification_method, status, recommendation, created_at, verified_at)
                    VALUES ('bd-selfc', 'bd-self', 'S', 's@bd-self.no', 'email', 'verified', 'farm_email_free_mail', ?, ?)`).run(new Date().toISOString(), new Date().toISOString());
        eq([knowledgeService.rejectClaimReview("bd-selfc"), claimRow("bd-selfc").badge_declined_at, claimRow("bd-selfc").status],
          [{ ok: false, error: "not_pending_review" }, null, "verified"], "AK6e: a self_registered owner (not listed) → not_pending_review, nothing stamped");
        const ownClaim = (db.prepare("SELECT id FROM agent_claims WHERE agent_id = 'fm-own' AND status = 'verified'").get() as any).id;
        const own = await invoke(rejectH, makeReq({ headers: admin, body: { claimId: ownClaim } }));
        eq([own.status, own.body?.error, claimRow(ownClaim).status, claimRow(ownClaim).badge_declined_at, agentRow("fm-own").is_verified],
          [409, "not_pending_review", "verified", null, 1], "AK6e: an ordinary verified owner (badge on) → 409, unchanged");
        eq([knowledgeService.rejectClaimReview("bq-n1-old"), claimRow("bq-n1-old").badge_declined_at],
          [{ ok: false, error: "not_pending_review" }, null], "AK6e: an older P2 claim behind a newer ordinary owner → not_pending_review");

        // A queued claim (pending_review) is still rejected as before.
        agent("bd-queued", "");
        const rq = await claim("bd-queued", { name: "Q", email: "q@bd-queued.no" });
        const qid = rq.body?.data?.claimId ?? (db.prepare("SELECT id FROM agent_claims WHERE agent_id = 'bd-queued' ORDER BY created_at DESC LIMIT 1").get() as any)?.id;
        eq(claimRow(qid)?.status, "pending_review", "AK6e: setup — a claim on a profile without a known address is queued");
        const rqj = await invoke(rejectH, makeReq({ headers: admin, body: { claimId: qid, note: "nei" } }));
        eq([rqj.status, rqj.body?.status, rqj.body?.badgeOnly, claimRow(qid).status, claimRow(qid).notes, claimRow(qid).badge_declined_at],
          [200, "rejected", undefined, "rejected", "nei", null], "AK6e: a queued claim is still rejected as before (status rejected, note in notes)");

        // Signed one-click links never decline a badge (reject needs pending_review).
        const LINK_ENV = ["CLAIM_ACTION_LINK_SECRET", "CLAIM_ACTION_LINKS_ENABLED"] as const;
        const savedLinkEnv = LINK_ENV.map((k) => process.env[k]);
        process.env.CLAIM_ACTION_LINK_SECRET = "rfb-claim-gratis-epost-merke-link-secret-0123456789";
        process.env.CLAIM_ACTION_LINKS_ENABLED = "true";
        try {
          const cal = require("../services/claim-action-link") as typeof import("../services/claim-action-link");
          agent("bd-link", "bd.link@gmail.com");
          const now = new Date().toISOString();
          db.prepare(`INSERT INTO agent_claims (id, agent_id, claimant_name, claimant_email, verification_method, status, recommendation, created_at, verified_at)
                      VALUES ('bd-linkc', 'bd-link', 'L', 'bd.link@gmail.com', 'email', 'verified', 'farm_email_free_mail', ?, ?)`).run(now, now);
          eq(entryOf("bd-linkc")?.kind, "badge_review", "AK6e-link: setup — a badge_review entry");
          const m = cal.createClaimActionLinks("bd-linkc", ["reject"]);
          eq([m.ok, !m.ok && m.reason], [false, "action_not_valid_for_status"], "AK6e-link: no reject link can be minted for it");

          agent("bd-link2", "bd.link2@gmail.com");
          db.prepare(`INSERT INTO agent_claims (id, agent_id, claimant_name, claimant_email, verification_method, status, recommendation, created_at)
                      VALUES ('bd-link2c', 'bd-link2', 'L', 'bd.link2@gmail.com', 'email', 'pending_review', 'farm_email_free_mail', ?)`).run(now);
          const m2 = cal.createClaimActionLinks("bd-link2c", ["reject"]);
          ok(m2.ok, "AK6e-link: setup — a reject link minted while the claim was queued");
          db.prepare("UPDATE agent_claims SET status = 'verified', verified_at = ? WHERE id = 'bd-link2c'").run(now);
          eq(entryOf("bd-link2c")?.kind, "badge_review", "AK6e-link: setup — the claim is now a badge_review entry");
          const token = m2.ok ? decodeURIComponent(String(m2.links[0].url).split("?t=")[1]) : "";
          const red = cal.redeemClaimActionLink(token);
          const used = db.prepare("SELECT used_at FROM claim_action_links WHERE claim_id = 'bd-link2c'").get() as any;
          eq([red.state, claimRow("bd-link2c").status, claimRow("bd-link2c").badge_declined_at, used?.used_at ?? null],
            ["wrong_state", "verified", null, null], "AK6e-link: the old reject link cannot decline the badge, and is not used up");
        } finally {
          LINK_ENV.forEach((k, i) => { if (savedLinkEnv[i] === undefined) delete process.env[k]; else process.env[k] = savedLinkEnv[i]; });
        }
      }

      // ══ (AK6c, fix-up r1) the «Ny verifisert produsent» admin notice ══════
      {
        process.env.ADMIN_NOTIFICATION_EMAIL = "admin@plattform.example.test";
        try {
          const lastAdminMail = () => mails.filter((m) => m.to === "admin@plattform.example.test").pop();
          agent("an-gmail", "an.gard@gmail.com");
          const r = await claim("an-gmail", { name: "A", email: "a@an.no" });
          await verify("an-gmail", r.body.data.claimId, codeIn(mails.filter((m) => m.to === "an.gard@gmail.com").pop()));
          await new Promise<void>((res) => setTimeout(res, 20));
          const n1 = lastAdminMail();
          ok(!!n1 && n1.text.startsWith("Ny verifisert produsent") && n1.text.includes("Merket «Verifisert» er holdt tilbake og venter på manuell vurdering"),
            "AK6c-n: the notice says the badge is withheld and awaits manual review");
          agent("an-own", "post@an-own-gard.no");
          const r2 = await claim("an-own", { name: "B", email: "b@an-own-gard.no" });
          await verify("an-own", r2.body.data.claimId, codeIn(mails.filter((m) => m.to === "post@an-own-gard.no").pop()));
          await new Promise<void>((res) => setTimeout(res, 20));
          const n2 = lastAdminMail();
          ok(!!n2 && n2 !== n1 && !n2.text.includes("holdt tilbake"), "AK6c-n: an owner with the badge gets the notice without that line");
          ok(!!n2 && /\nTidspunkt: [^\n]+\n\nProfil: /.test(n2.text), "AK6c-n: … whose text layout is as before");
        } finally {
          delete process.env.ADMIN_NOTIFICATION_EMAIL;
        }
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
        const dcard = portal.ordersCardHtml(unverified, "<p>x</p>", "declined");
        ok(dcard.includes(portal.OWNER_BADGE_DECLINED_TEXT) && !dcard.includes(portal.OWNER_BADGE_WITHHELD_TEXT) && dcard.endsWith("<p>x</p>\n      </div>"),
          "AK6d: a declined owner's card has the declined text instead, extraHtml still inside");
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
          eq(portal.ordersCardHtml(o, "", "declined"), portal.ordersCardHtml(o), `AK6d: verified/opt-in card unchanged even if declined (${JSON.stringify(o)})`);
        }
      }

      // ══ (AK6d) the portal page computes badgeWithheld (renderOwnerPortalPage) ══
      {
        const http = require("http") as typeof import("http");
        const express = require("express") as typeof import("express");
        const portal = require("./owner-portal") as typeof import("./owner-portal");
        // ctl-own: an owner (verified claim, recommendation NULL) whose profile has
        // no badge for another reason — must keep the old «Bekreft først…» card.
        agent("ctl-own", "post@ctl-own-gard.no");
        db.prepare(`INSERT INTO agent_claims (id, agent_id, claimant_name, claimant_email, verification_method, status, created_at, verified_at)
                    VALUES ('ctl-c', 'ctl-own', 'C', 'post@ctl-own-gard.no', 'email', 'verified', ?, ?)`).run(new Date().toISOString(), new Date().toISOString());
        db.prepare("UPDATE agents SET claimed_at = ?, claimed_via = 'claim', is_verified = 0 WHERE id = 'ctl-own'").run(new Date().toISOString());
        db.exec(`INSERT INTO magic_links (id, email, token, agent_id, used, expires_at) VALUES
          ('ml-fm', 'gard.fmgmail@gmail.com', 'tok-fm', 'fm-gmail', 1, datetime('now', '+1 day')),
          ('ml-ctl', 'post@ctl-own-gard.no', 'tok-ctl', 'ctl-own', 1, datetime('now', '+1 day')),
          ('ml-bd', 'p@bd-p2.no', 'tok-bd', 'bd-p2', 1, datetime('now', '+1 day'))`);
        db.prepare("UPDATE agents SET claimed_at = ?, claimed_via = 'claim' WHERE id = 'bd-p2'").run(new Date().toISOString());
        const app = express();
        app.use(express.json());
        app.use("/", portal.default);
        const server = http.createServer(app);
        await new Promise<void>((res) => server.listen(0, "127.0.0.1", () => res()));
        try {
          const port = (server.address() as any).port;
          const get = (p: string, tok: string): Promise<{ status: number; text: string }> => new Promise((resolve, reject) => {
            initMod.__setDbForTesting(db);
            const rq = http.request({ method: "GET", host: "127.0.0.1", port, path: p, headers: { Cookie: `rfb_owner_session=${tok}` } }, (resp) => {
              const chunks: Buffer[] = [];
              resp.on("data", (c) => chunks.push(c as Buffer));
              resp.on("end", () => resolve({ status: resp.statusCode || 0, text: Buffer.concat(chunks).toString("utf8") }));
            });
            rq.on("error", reject);
            rq.end();
          });
          const fm = await get("/eier/fm-gmail/portal", "tok-fm");
          eq(fm.status, 200, "AK6d-p: the portal renders for the free-mail owner");
          ok(fm.text.includes('id="bestillinger"') && fm.text.includes(portal.OWNER_BADGE_WITHHELD_TEXT) && !fm.text.includes("Bekreft først at du eier profilen"),
            "AK6d-p: … with the withheld-badge text on the Bestillinger card");
          const ctl = await get("/eier/ctl-own/portal", "tok-ctl");
          eq(ctl.status, 200, "AK6d-p: the portal renders for the control owner");
          ok(ctl.text.includes('id="bestillinger"') && ctl.text.includes("Bekreft først at du eier profilen") && !ctl.text.includes(portal.OWNER_BADGE_WITHHELD_TEXT),
            "AK6d-p: an owner without the badge for another reason keeps «Bekreft først…»");
          eq(claimRow("bd-p2c").badge_declined_at !== null, true, "AK6d-p: setup — bd-p2's badge was declined (AK6e)");
          const bd = await get("/eier/bd-p2/portal", "tok-bd");
          eq(bd.status, 200, "AK6d-p: the portal renders for the owner whose badge was declined");
          ok(bd.text.includes('id="bestillinger"') && bd.text.includes(portal.OWNER_BADGE_DECLINED_TEXT)
              && !bd.text.includes(portal.OWNER_BADGE_WITHHELD_TEXT) && !bd.text.includes("Bekreft først at du eier profilen"),
            "AK6d-p: … with the declined text (Daniel's wording) on the Bestillinger card, not the withheld one");
          eq(portal.OWNER_BADGE_DECLINED_TEXT, "Vi har ikke kunnet bekrefte gården ennå. Send oss lenke til nettsiden eller org.nr., så ser vi på det igjen.",
            "AK6d-p: the declined text is the approved wording");
        } finally {
          await new Promise<void>((res) => server.close(() => res()));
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
    try { delete require.cache[require.resolve("./admin-agents")]; } catch { /* ignore */ }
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
