/**
 * opplevelser-gardssalg-outreach-batch-lookups-f2.test.ts — serverheng F2
 * (dev-request 2026-09-19-prod-event-loop-stall-mcp-unhealthy).
 *
 * GET /admin/gardssalg-outreach-candidates and GET /admin/gardssalg-outreach-
 * daily-prep used to run one query (several of them full scans) per candidate
 * row. They now read per-run maps built by createGardssalgOutreachBatchLookups
 * (one query per lookup kind per run) and batch daily-prep's recipient_email
 * enrichment.
 *
 *   AK-F2a (same answers): over a fixture with every edge the lookups know
 *     (bounces with case/space/non-ASCII variants and every bounce type, CRM
 *     replies incl. the retention_last_inbound_at fallback and other-vertical
 *     contacts, owned via content_source/claimed_at/live claim and a revoked
 *     claim, own sends in and out of cooldown, test sends, 1-4 touches, promise
 *     templates incl. the legacy CRM fallback, expired holds, blocklisted,
 *     shared address):
 *       a) every batched lookup equals its single-row helper / the old inline SQL,
 *          for every provider and every address in the fixture;
 *       b) computeGardssalgOutreachSendEligibility with the batched lookups equals
 *          the same call driven by a reference implementation of the old per-row
 *          queries (deep equal, in order);
 *       c) daily-prep's recipient_email / last_sent_at enrichment equals the old
 *          per-row statements, row by row;
 *       d) the candidates route (both modes) and daily-prep return the snapshot
 *          below — captured from origin/main ed86fef on the same fixture
 *          (timestamps normalised).
 *   AK-F2b (O(1) queries): with statement executions counted per SQL text, the
 *     candidates route (both modes) and daily-prep run the same number of
 *     queries for every statement at N and at 4×N providers — except
 *     isBlocked()'s indexed point lookup on agent_blocklist, which is not part of
 *     this slice (prepared once per connection already, PK-index hit).
 *
 * Exported runOpplevelserGardssalgOutreachBatchLookupsF2Tests({log}) ->
 * TestSummary; wired into tests/test.ts. Standalone:
 * npx tsx src/routes/opplevelser-gardssalg-outreach-batch-lookups-f2.test.ts
 */

import type Database from "better-sqlite3";

export interface TestSummary {
  passed: number;
  failed: number;
  failures: string[];
}

function callRoute(router: any, path: string, query: Record<string, string>): Promise<{ status: number; body: any }> {
  return new Promise((resolve) => {
    const qs = Object.entries(query)
      .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
      .join("&");
    const url = path + (qs ? `?${qs}` : "");
    const req: any = {
      method: "GET",
      url,
      originalUrl: url,
      path,
      query,
      headers: { "x-admin-key": process.env.ADMIN_KEY },
      body: {},
      get() {
        return undefined;
      },
    };
    const res: any = {
      statusCode: 200,
      status(code: number) {
        this.statusCode = code;
        return this;
      },
      json(payload: any) {
        resolve({ status: this.statusCode, body: payload });
        return this;
      },
    };
    router.handle(req, res, (err?: any) => {
      if (err) resolve({ status: 500, body: { error: String(err) } });
    });
  });
}

const VERIFIED_STAMP = JSON.stringify({
  hjemmeside_verification: { verified: true, classification: "verified" },
});

/**
 * One provider of every kind, ids `${prefix}-<kind>`. Returns the provider ids and
 * every address the fixture touches (provider addresses plus stored variants).
 * Exported so the snapshot can be re-captured against another revision.
 */
export function buildF2Fixture(
  expDb: Database.Database,
  rfbDb: Database.Database,
  blocklistSvc: { addManualEntry: (e: { identifierType: any; identifierValue: string }) => unknown },
  prefix: string,
): { ids: string[]; emails: string[] } {
  const ids: string[] = [];
  const emails = new Set<string>();
  const insert = expDb.prepare(`
    INSERT INTO experience_providers
      (id, navn, vertical, hjemmeside, epost, about_text, products, brreg_verified,
       catalog_hidden, slug, field_provenance, producer_type,
       enrichment_state, verification_status, source, confidence, created_at)
    VALUES
      (@id, @navn, 'experiences', @hjemmeside, @epost, 'Vi er en liten familiegård som presser eplemost og lager sider av egne epler, og har gårdsbutikk åpen i helgene.', 'Cider, sider', 1,
       0, @id, @fp, 'sideri', 'raw', 'pending_verify', 'test-fixture', 'medium', @created_at)
  `);
  let seq = 0;
  const mk = (kind: string, epost?: string): { id: string; email: string } => {
    seq++;
    const id = `${prefix}-${kind}`;
    const email = epost ?? `post@${id}.example.no`;
    insert.run({
      id,
      navn: `Gård ${id}`,
      hjemmeside: `https://${id}.example.no`,
      epost: email,
      fp: VERIFIED_STAMP,
      created_at: `2026-01-01 00:00:${String(seq % 60).padStart(2, "0")}`,
    });
    ids.push(id);
    emails.add(email);
    return { id, email };
  };
  const send = (providerId: string, email: string, daysAgo: number, template: string | null, isTest = 0): void => {
    expDb
      .prepare(
        `INSERT INTO experience_outreach_sent_log (provider_id, recipient_email, sent_at, channel, is_test, template)
         VALUES (?, ?, datetime('now', '-${daysAgo} days'), 'email', ?, ?)`,
      )
      .run(providerId, email, isTest, template);
  };
  let bounceSeq = 0;
  const bounce = (email: string, type: string): void => {
    bounceSeq++;
    rfbDb
      .prepare(`INSERT INTO email_bounces (email, bounced_at, bounce_type, resend_email_id) VALUES (?, ?, ?, ?)`)
      .run(email, `2026-11-0${(bounceSeq % 9) + 1}T00:00:00Z`, type, `${prefix}-re-${bounceSeq}`);
    emails.add(email);
  };
  const hold = (email: string): void => {
    rfbDb
      .prepare(`INSERT INTO email_expired_holds (email, first_expired_at, last_expired_at) VALUES (?, '2026-11-01T00:00:00Z', '2026-11-02T00:00:00Z')`)
      .run(email);
  };
  let crmSeq = 0;
  const crm = (
    providerId: string,
    email: string,
    opts: { vertical?: string; inbound?: boolean; retention?: boolean; threadId?: string; outMeta?: string },
  ): void => {
    crmSeq++;
    const cid = `${prefix}-cid-${crmSeq}`;
    const vertical = opts.vertical ?? "experiences";
    rfbDb
      .prepare(
        `INSERT INTO crm_contacts (id, type, agent_id, provider_id, email, name, status, vertical_id, retention_last_inbound_at)
         VALUES (?, 'producer', NULL, ?, ?, 'Kontakt', 'active', ?, ?)`,
      )
      // A provider_id is only allowed on an experiences contact (trigger); another
      // vertical's contact for the same address carries none.
      .run(cid, vertical === "experiences" ? providerId : null, email, vertical, opts.retention ? "2024-01-01T00:00:00Z" : null);
    const tid = opts.threadId ?? `${prefix}-tid-${crmSeq}`;
    rfbDb
      .prepare(`INSERT INTO crm_threads (id, contact_id, subject, status, category, vertical_id) VALUES (?, ?, 'Hei', 'new', 'innkommende', ?)`)
      .run(tid, cid, vertical);
    if (opts.inbound) {
      rfbDb
        .prepare(
          `INSERT INTO crm_messages (id, thread_id, direction, from_email, to_emails, subject, body_text, sent_at, delivery_status)
           VALUES (?, ?, 'in', ?, '[]', 'Re', 'Takk', datetime('now', '-1 days'), 'sent')`,
        )
        .run(`${prefix}-mid-in-${crmSeq}`, tid, email);
    }
    if (opts.outMeta !== undefined) {
      rfbDb
        .prepare(
          `INSERT INTO crm_messages (id, thread_id, direction, from_email, to_emails, subject, body_text, sent_at, raw_metadata, delivery_status)
           VALUES (?, ?, 'out', 'kontakt@rettfrabonden.com', ?, 'Hei', 'Hei', datetime('now', '-45 days'), ?, 'sent')`,
        )
        .run(`${prefix}-mid-out-${crmSeq}`, tid, JSON.stringify([email]), opts.outMeta);
    }
  };

  mk("plain");
  mk("plain2");
  const bTrim = mk("bounce-trim");
  bounce(`  ${bTrim.email.toUpperCase()}  `, "hard");
  const bExact = mk("bounce-exact");
  bounce(bExact.email, "unsubscribe");
  bounce(bExact.email, "complaint");
  const bSoft = mk("bounce-soft");
  bounce(bSoft.email, "soft");
  const bAscii = mk("bounce-nonascii", `post@gård-${prefix}.example.no`);
  bounce(`POST@GÅRD-${prefix.toUpperCase()}.EXAMPLE.NO`, "hard");
  const rep = mk("reply");
  crm(rep.id, rep.email, { inbound: true });
  const repRet = mk("reply-retention");
  crm(repRet.id, repRet.email, { retention: true });
  const repOther = mk("reply-other-vertical");
  crm(repOther.id, repOther.email, { vertical: "rfb", inbound: true });
  const ownedCa = mk("owned-claimed-at");
  expDb.prepare(`UPDATE experience_providers SET claimed_at = datetime('now') WHERE id = ?`).run(ownedCa.id);
  const ownedCs = mk("owned-content-source");
  expDb.prepare(`UPDATE experience_providers SET content_source = 'claim' WHERE id = ?`).run(ownedCs.id);
  const ownedCl = mk("owned-claim");
  expDb
    .prepare(
      `INSERT INTO gardssalg_claims (id, provider_id, email, email_source, token, used, used_at, expires_at)
       VALUES (?, ?, ?, 'brreg_contact', ?, 1, datetime('now'), datetime('now', '+7 days'))`,
    )
    .run(`${ownedCl.id}-c`, ownedCl.id, ownedCl.email, `${ownedCl.id}-tok`);
  const revoked = mk("claim-revoked");
  expDb
    .prepare(
      `INSERT INTO gardssalg_claims (id, provider_id, email, email_source, token, used, used_at, revoked_at, expires_at)
       VALUES (?, ?, ?, 'brreg_contact', ?, 1, datetime('now'), datetime('now'), datetime('now', '+7 days'))`,
    )
    .run(`${revoked.id}-c`, revoked.id, revoked.email, `${revoked.id}-tok`);
  const s10 = mk("sent-10d");
  send(s10.id, s10.email, 10, "personal-v4");
  const s45 = mk("sent-45d");
  send(s45.id, s45.email, 45, "personal-v4");
  const s80 = mk("sent-80d");
  send(s80.id, s80.email, 80, "personal-v5-round2");
  const s3 = mk("sent-3x");
  send(s3.id, s3.email, 300, "personal-v4");
  send(s3.id, s3.email, 200, "personal-v5-round2");
  send(s3.id, s3.email, 100, "personal-v5-round3");
  const s4 = mk("sent-4x");
  for (const d of [400, 300, 200, 100]) send(s4.id, s4.email, d, "personal-v4");
  const pr = mk("promise");
  send(pr.id, pr.email, 45, "personal-v4-followup");
  const lp = mk("legacy-promise");
  send(lp.id, lp.email, 45, null);
  crm(lp.id, `legacy-${lp.email}`, { threadId: `opplevagent-outreach-${lp.id}`, outMeta: JSON.stringify({ template: "personal-v4-followup" }) });
  const ln = mk("legacy-no-crm");
  send(ln.id, ln.email, 45, null);
  const lb = mk("legacy-bad-json");
  send(lb.id, lb.email, 45, null);
  crm(lb.id, `legacy-${lb.email}`, { threadId: `opplevagent-outreach-${lb.id}`, outMeta: `{"template": broken` });
  const eh = mk("expired-hold");
  hold(eh.email);
  const ehCase = mk("expired-hold-case");
  hold(ehCase.email.toUpperCase()); // stored un-normalised: the exact-key lookup never matches it
  const bl = mk("blocked");
  send(bl.id, bl.email, 45, "personal-v4");
  blocklistSvc.addManualEntry({ identifierType: "email", identifierValue: bl.email });
  const up = mk("upper-email", `Post@${prefix}-upper-email.example.no`);
  send(up.id, up.email.toLowerCase(), 10, "personal-v4");
  emails.add(up.email.toLowerCase());
  const s45r = mk("sent-45d-replied");
  send(s45r.id, s45r.email, 45, "personal-v4");
  crm(s45r.id, s45r.email, { inbound: true });
  const s45h = mk("sent-45d-hold");
  send(s45h.id, s45h.email, 45, "personal-v4");
  hold(s45h.email);
  const s45b = mk("sent-45d-bounce");
  send(s45b.id, s45b.email, 45, "personal-v4");
  bounce(s45b.email, "hard");
  const ts = mk("test-send-only");
  send(ts.id, ts.email, 5, "personal-v4", 1);
  const sharedEmail = `post@${prefix}-shared.example.no`;
  mk("shared-a", sharedEmail);
  mk("shared-b", sharedEmail);
  emails.add("nobody@nowhere.example.no");
  return { ids, emails: [...emails] };
}

/** Collapses `?, ?, ?` IN-lists so the same statement at N and 4×N counts under one key. */
function normSql(sql: string): string {
  return sql.replace(/\?(\s*,\s*\?)+/g, "?…").replace(/\s+/g, " ").trim();
}

function instrument(db: Database.Database, counts: Map<string, number>): () => void {
  const orig = db.prepare;
  (db as any).prepare = function (this: Database.Database, sql: string) {
    const st: any = orig.call(db, sql);
    const key = normSql(sql);
    for (const m of ["get", "all", "run", "iterate"]) {
      const f = st[m];
      st[m] = (...a: unknown[]) => {
        counts.set(key, (counts.get(key) ?? 0) + 1);
        return f.apply(st, a);
      };
    }
    return st;
  };
  return () => {
    (db as any).prepare = orig;
  };
}

export function runOpplevelserGardssalgOutreachBatchLookupsF2Tests(opts: { log?: boolean } = {}): Promise<TestSummary> {
  const log = opts.log ?? false;
  let passed = 0;
  let failed = 0;
  const failures: string[] = [];
  function assertEq(actual: unknown, expected: unknown, label: string): void {
    if (JSON.stringify(actual) === JSON.stringify(expected)) {
      passed++;
      if (log) console.log(`  ok ${label}`);
    } else {
      failed++;
      const msg = `✗ ${label}\n    expected: ${JSON.stringify(expected)}\n    actual:   ${JSON.stringify(actual)}`;
      failures.push(msg);
      if (log) console.log("  " + msg);
    }
  }
  function assertTrue(cond: boolean, label: string): void {
    assertEq(cond, true, label);
  }

  return (async () => {
    const envKeys = [
      "EXPERIENCES_DB_PATH",
      "ADMIN_KEY",
      "GARDSSALG_SECOND_TOUCH_COOLDOWN_DAYS",
      "OUTREACH_COOLDOWN_DAYS",
      "DAILY_PREP_MAX_CANDIDATES",
      "GARDSSALG_OUTREACH_EXCLUDE_OWNED",
      "GARDSSALG_OUTREACH_FULL_SUPPRESSION_ENABLED",
    ];
    const prevEnv = new Map(envKeys.map((k) => [k, process.env[k]]));
    process.env.EXPERIENCES_DB_PATH = ":memory:";
    process.env.ADMIN_KEY = process.env.ADMIN_KEY || "gardssalg-f2-test-key";
    process.env.GARDSSALG_SECOND_TOUCH_COOLDOWN_DAYS = "30";
    process.env.OUTREACH_COOLDOWN_DAYS = "60";
    process.env.DAILY_PREP_MAX_CANDIDATES = "3";
    delete process.env.GARDSSALG_OUTREACH_EXCLUDE_OWNED;
    delete process.env.GARDSSALG_OUTREACH_FULL_SUPPRESSION_ENABLED;

    const dbFactoryPath = require.resolve("../database/db-factory");
    const blocklistPath = require.resolve("../services/blocklist-service");
    const opplevelserPath = require.resolve("./opplevelser");
    const restoreModuleCache = (require("../../tests/module-cache") as typeof import("../../tests/module-cache")).swapOutModules([
      dbFactoryPath,
      blocklistPath,
      opplevelserPath,
    ]);
    let prevRfbDb: any = null;

    try {
      try {
        (require("../config/vertical-config") as typeof import("../config/vertical-config")).loadConfigsAtBoot();
      } catch {
        /* already loaded */
      }
      const dbFactory = require("../database/db-factory") as typeof import("../database/db-factory");
      dbFactory.__resetDbFactoryForTesting();
      const expDb = dbFactory.getDb("experiences");
      const initMod = require("../database/init") as typeof import("../database/init");
      const BetterSqlite = require("better-sqlite3") as typeof import("better-sqlite3");
      prevRfbDb = initMod.__peekDbForTesting();
      const rfbDb = new BetterSqlite(":memory:");
      initMod.__setDbForTesting(rfbDb as any);
      initMod.__initSchemaForTesting(rfbDb as any);
      const blocklistSvc = require("../services/blocklist-service") as typeof import("../services/blocklist-service");
      const m = require("./opplevelser") as typeof import("./opplevelser");
      const router = (m as any).default;

      const { ids, emails } = buildF2Fixture(expDb, rfbDb, blocklistSvc, "f2a");

      // ── AK-F2a a) lookup-level equivalence ─────────────────────────────
      const lookups = m.createGardssalgOutreachBatchLookups(expDb, rfbDb, ids);
      const cutoff = new Date(Date.now() - 60 * 86400_000).toISOString();
      const oldProviderRow = expDb.prepare(`SELECT navn, slug, epost, org_nr, hjemmeside FROM experience_providers WHERE id = ?`);
      const oldTouch = expDb.prepare(`SELECT COUNT(*) AS n FROM experience_outreach_sent_log WHERE provider_id = ? AND is_test = 0`);
      const oldCooldown = expDb.prepare(
        `SELECT sent_at FROM experience_outreach_sent_log
          WHERE LOWER(recipient_email) = LOWER(?) AND sent_at >= ? AND is_test = 0
          ORDER BY sent_at DESC LIMIT 1`,
      );
      const oldExactBounce = rfbDb.prepare(
        `SELECT 1 FROM email_bounces WHERE LOWER(email) = LOWER(?) AND bounce_type IN ('hard', 'complaint', 'unsubscribe') LIMIT 1`,
      );
      const { findExpiredHold } = require("../services/expired-address-hold") as typeof import("../services/expired-address-hold");
      let lookupMismatches = 0;
      const check = (a: unknown, b: unknown, label: string) => {
        if (JSON.stringify(a) !== JSON.stringify(b)) {
          lookupMismatches++;
          failures.push(`✗ a: ${label}: batched ${JSON.stringify(a)} != per-row ${JSON.stringify(b)}`);
        }
      };
      for (const id of [...ids, "f2a-unknown-id"]) {
        check(lookups.isOwned(id), m.isGardssalgOwnedForOutreach(expDb, id), `isOwned(${id})`);
        check(lookups.providerRow(id), oldProviderRow.get(id), `providerRow(${id})`);
        check(lookups.hasCrmReply(id), m.gardssalgProducerHasCrmReply(rfbDb, id), `hasCrmReply(${id})`);
        check(lookups.touchCount(id), (oldTouch.get(id) as { n: number }).n, `touchCount(${id})`);
        check(lookups.latestTemplate(id), m.latestGardssalgOutreachSendTemplate(expDb, rfbDb, id), `latestTemplate(${id})`);
      }
      for (const e of emails) {
        for (const probe of [e, e.trim(), e.toUpperCase(), ` ${e} `]) {
          check(lookups.hardBounce(probe), m.findGardssalgOutreachHardBounce(probe), `hardBounce(${probe})`);
          check(lookups.isHardBouncedExact(probe), oldExactBounce.get(probe) !== undefined, `isHardBouncedExact(${probe})`);
          check(lookups.expiredHold(probe), findExpiredHold(probe, rfbDb), `expiredHold(${probe})`);
          check(lookups.ownCooldownPrior(probe, cutoff), oldCooldown.get(probe, cutoff), `ownCooldownPrior(${probe})`);
        }
      }
      assertEq(lookupMismatches, 0, "a1: every batched lookup equals its single-row helper over the whole fixture");
      // The fixture really exercises the edges (guards against a vacuous a1).
      assertTrue(lookups.hardBounce("post@f2a-bounce-trim.example.no") !== null, "a2: TRIM+case bounce found (LOWER(TRIM()))");
      assertEq(lookups.isHardBouncedExact("post@f2a-bounce-trim.example.no"), false, "a3: …but not by the exact LOWER(email) check");
      assertEq(lookups.hardBounce("post@gård-f2a.example.no"), null, "a4: non-ASCII case differs: SQLite LOWER is ASCII-only");
      assertEq(lookups.hasCrmReply("f2a-reply-retention"), true, "a5: retention_last_inbound_at fallback counts as a reply");
      assertEq(lookups.hasCrmReply("f2a-reply-other-vertical"), false, "a6: a reply on another vertical is not this guard's reply");
      assertEq(lookups.latestTemplate("f2a-legacy-promise"), "personal-v4-followup", "a7: legacy NULL template read from CRM");
      assertEq(lookups.isOwned("f2a-claim-revoked"), false, "a8: a revoked claim does not own");
      assertEq(lookups.expiredHold("post@f2a-expired-hold-case.example.no"), null, "a9: an un-normalised stored hold is not matched");

      // Flag OFF: owned is never true, batched or not.
      process.env.GARDSSALG_OUTREACH_EXCLUDE_OWNED = "0";
      assertEq(lookups.isOwned("f2a-owned-claim"), m.isGardssalgOwnedForOutreach(expDb, "f2a-owned-claim"), "a10: owned flag read at call time");
      delete process.env.GARDSSALG_OUTREACH_EXCLUDE_OWNED;

      // ── AK-F2a b) eligibility: batched vs the old per-row queries ─────────
      const reference: import("./opplevelser").GardssalgOutreachBatchLookups = {
        isOwned: (id) => m.isGardssalgOwnedForOutreach(expDb, id),
        providerRow: (id) => oldProviderRow.get(id) as any,
        hardBounce: (e) => m.findGardssalgOutreachHardBounce(e),
        isHardBouncedExact: (e) => oldExactBounce.get(e) !== undefined,
        expiredHold: (e) => findExpiredHold(e, rfbDb),
        hasCrmReply: (id) => m.gardssalgProducerHasCrmReply(rfbDb, id),
        touchCount: (id) => (oldTouch.get(id) as { n: number }).n,
        latestTemplate: (id) => m.latestGardssalgOutreachSendTemplate(expDb, rfbDb, id),
        ownCooldownPrior: (e, c) => oldCooldown.get(e, c) as { sent_at: string } | undefined,
      };
      for (const flag of ["false", "true"]) {
        process.env.GARDSSALG_OUTREACH_FULL_SUPPRESSION_ENABLED = flag;
        const shadowA = m.createGardssalgFullSuppressionShadow();
        const shadowB = m.createGardssalgFullSuppressionShadow();
        const batched = m.computeGardssalgOutreachSendEligibility(expDb, ids, { skipRecipientDedupe: true, fullSuppressionShadow: shadowA });
        const perRow = m.computeGardssalgOutreachSendEligibility(expDb, ids, {
          skipRecipientDedupe: true,
          fullSuppressionShadow: shadowB,
          lookups: reference,
        });
        assertEq(batched, perRow, `b1: eligibility rows identical (full suppression ${flag})`);
        assertEq(shadowA, shadowB, `b2: shadow report identical (full suppression ${flag})`);
        const reasons = new Set(batched.map((e) => (e.eligible ? "eligible" : e.reason)));
        for (const r of ["eligible", "owner_claimed", "hard_bounced", "expired_hold", "replied", "max_touch_reached", "promise_given", "cooldown_suppressed", "blocklisted"]) {
          assertTrue(reasons.has(r), `b3: fixture reaches reason ${r} (full suppression ${flag})`);
        }
      }
      delete process.env.GARDSSALG_OUTREACH_FULL_SUPPRESSION_ENABLED;

      // ── AK-F2a c) daily-prep enrichment vs the old per-row statements ─────
      const prep = m.computeGardssalgOutreachDailyPrep(expDb).response as any;
      const oldCooldownSend = expDb.prepare(
        `SELECT l.recipient_email FROM experience_outreach_sent_log l
           JOIN experience_providers p ON p.id = ?
          WHERE l.is_test = 0 AND l.sent_at = ?
            AND LOWER(l.recipient_email) = LOWER(TRIM(p.epost))
          ORDER BY l.id DESC LIMIT 1`,
      );
      const oldLatestOwn = expDb.prepare(
        `SELECT recipient_email, sent_at FROM experience_outreach_sent_log
          WHERE provider_id = ? AND is_test = 0
          ORDER BY sent_at DESC, id DESC LIMIT 1`,
      );
      const roundReasons = new Set(["max_touch_reached", "promise_given", "no_template_for_touch", "round_stopped_optout_rate"]);
      let enrichChecked = 0;
      let enrichMismatch = 0;
      for (const row of prep.excluded as any[]) {
        let expectEmail: string | undefined;
        if (row.reason === "cooldown_suppressed" && !row.cross_platform && row.last_sent_at) {
          expectEmail = (oldCooldownSend.get(row.provider_id, row.last_sent_at) as any)?.recipient_email;
        } else if (roundReasons.has(row.reason)) {
          expectEmail = (oldLatestOwn.get(row.provider_id) as any)?.recipient_email;
        } else continue;
        enrichChecked++;
        if (row.recipient_email !== expectEmail) {
          enrichMismatch++;
          failures.push(`✗ c: ${row.provider_id} recipient_email ${row.recipient_email} != ${expectEmail}`);
        }
      }
      assertTrue(enrichChecked >= 4, "c1: daily-prep has cooldown and cap/round rows to enrich");
      assertEq(enrichMismatch, 0, "c2: daily-prep recipient_email enrichment equals the old per-row statements");
      const upper = (prep.excluded as any[]).find((r) => r.provider_id === "f2a-upper-email");
      assertEq(upper?.recipient_email, "post@f2a-upper-email.example.no", "c3: cooldown match is LOWER(TRIM(p.epost)) on an upper-case provider address");

      // ── AK-F2a d) snapshot from origin/main on the same fixture ───────────
      const first = await callRoute(router, "/admin/gardssalg-outreach-candidates", { mode: "first", limit: "100" });
      const second = await callRoute(router, "/admin/gardssalg-outreach-candidates", { mode: "second", limit: "100" });
      const snap = snapshotF2(first.body, second.body, prep);
      assertEq(snap, F2_SNAPSHOT_FROM_MAIN, "d1: candidates (first/second) + daily-prep equal the origin/main snapshot");

      // ── AK-F2b) statement executions do not grow with N ─────────────────
      const measure = async (): Promise<Map<string, number>> => {
        const counts = new Map<string, number>();
        const undoExp = instrument(expDb, counts);
        const undoRfb = instrument(rfbDb, counts);
        try {
          await callRoute(router, "/admin/gardssalg-outreach-candidates", { mode: "first", limit: "100" });
          await callRoute(router, "/admin/gardssalg-outreach-candidates", { mode: "second", limit: "100" });
          m.computeGardssalgOutreachDailyPrep(expDb);
        } finally {
          undoExp();
          undoRfb();
        }
        return counts;
      };
      const atN = await measure();
      const nIds = ids.length;
      for (const p of ["f2b1", "f2b2", "f2b3"]) buildF2Fixture(expDb, rfbDb, blocklistSvc, p);
      const at4N = await measure();
      const isBlocklistPoint = (sql: string) => /FROM agent_blocklist WHERE identifier_type = \? AND identifier_value = \?/.test(sql);
      const grown: string[] = [];
      for (const key of new Set([...atN.keys(), ...at4N.keys()])) {
        if (isBlocklistPoint(key)) continue;
        if ((atN.get(key) ?? 0) !== (at4N.get(key) ?? 0)) grown.push(`${atN.get(key) ?? 0} -> ${at4N.get(key) ?? 0}: ${key.slice(0, 160)}`);
      }
      if (log) console.log(`  (N=${nIds} -> ${nIds * 4}: ${[...atN.values()].reduce((a, b) => a + b, 0)} -> ${[...at4N.values()].reduce((a, b) => a + b, 0)} executions in total)`);
      assertEq(grown, [], `F2b-1: no statement runs more often at ${nIds * 4} providers than at ${nIds} (isBlocked point lookups excepted)`);
      for (const needle of ["FROM email_bounces", "crm_messages cm", "gardssalg_claims", "experience_outreach_sent_log WHERE provider_id IN", "email_expired_holds"]) {
        assertTrue([...at4N.keys()].some((k) => k.includes(needle)), `F2b-2: a batched query on ${needle} actually ran`);
      }
    } catch (err: any) {
      failed++;
      failures.push("opplevelser-gardssalg-outreach-batch-lookups-f2: unexpected error: " + String(err?.stack || err?.message || err));
    } finally {
      for (const [k, v] of prevEnv) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      try {
        const initMod = require("../database/init") as typeof import("../database/init");
        if (prevRfbDb) initMod.__setDbForTesting(prevRfbDb);
      } catch {
        /* best-effort */
      }
      try {
        (require("../database/db-factory") as typeof import("../database/db-factory")).__resetDbFactoryForTesting();
      } catch {
        /* best-effort */
      }
      restoreModuleCache();
    }
    return { passed, failed, failures };
  })();
}

/**
 * Route output with the run's clock taken out: generated_at dropped, every
 * timestamp the fixture wrote relative to now replaced by <ts>. Everything else
 * (rows, order, counts, reasons, addresses) is kept as is.
 */
export function snapshotF2(first: any, second: any, prep: any): unknown {
  const ts = /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}(\.\d+)?Z?$/;
  // The fixture's fixed dates are all midnight in early November 2026 and
  // stay in the snapshot. They were told apart by the date alone, so the
  // snapshot broke on the days «now minus 45 days» falls in 1–9 November
  // 2026 (16–24 December 2026): a timestamp written relative to now carries
  // the run's time of day, a fixed one is midnight.
  const fixed = /^2026-11-0\d[ T]00:00:00(\.0+)?Z?$/;
  const scrub = (v: any): any => {
    if (Array.isArray(v)) return v.map(scrub);
    if (v && typeof v === "object") {
      const o: Record<string, unknown> = {};
      for (const [k, x] of Object.entries(v)) {
        if (k === "generated_at") continue;
        o[k] = scrub(x);
      }
      return o;
    }
    if (typeof v === "string" && ts.test(v) && !fixed.test(v)) return "<ts>";
    return v;
  };
  return scrub({ first, second, prep });
}

// Captured from origin/main ed86fef with buildF2Fixture(…, "f2a") and snapshotF2().
// (GARDSSALG_OUTREACH_FULL_SUPPRESSION_ENABLED unset; the flag-on output was checked equal too.)
// prettier-ignore
const F2_SNAPSHOT_FROM_MAIN: unknown = {
  "first": {
    "success": true,
    "mode": "first",
    "cooldown_days": 30,
    "count": 9,
    "candidates": [
      {
        "provider_id": "f2a-plain",
        "navn": "Gård f2a-plain",
        "epost": "post@f2a-plain.example.no"
      },
      {
        "provider_id": "f2a-plain2",
        "navn": "Gård f2a-plain2",
        "epost": "post@f2a-plain2.example.no"
      },
      {
        "provider_id": "f2a-bounce-soft",
        "navn": "Gård f2a-bounce-soft",
        "epost": "post@f2a-bounce-soft.example.no"
      },
      {
        "provider_id": "f2a-bounce-nonascii",
        "navn": "Gård f2a-bounce-nonascii",
        "epost": "post@gård-f2a.example.no"
      },
      {
        "provider_id": "f2a-reply-other-vertical",
        "navn": "Gård f2a-reply-other-vertical",
        "epost": "post@f2a-reply-other-vertical.example.no"
      },
      {
        "provider_id": "f2a-claim-revoked",
        "navn": "Gård f2a-claim-revoked",
        "epost": "post@f2a-claim-revoked.example.no"
      },
      {
        "provider_id": "f2a-expired-hold-case",
        "navn": "Gård f2a-expired-hold-case",
        "epost": "post@f2a-expired-hold-case.example.no"
      },
      {
        "provider_id": "f2a-test-send-only",
        "navn": "Gård f2a-test-send-only",
        "epost": "post@f2a-test-send-only.example.no"
      },
      {
        "provider_id": "f2a-shared-a",
        "navn": "Gård f2a-shared-a",
        "epost": "post@f2a-shared.example.no"
      }
    ],
    "dedupe_by_email": true,
    "dedupe_suppressed_count": 1,
    "suppressed_counts": {
      "contacted_or_cooldown": 8,
      "replied": 3,
      "hard_bounced": 3,
      "expired_hold": 2,
      "blocklisted": 1,
      "cross_platform_cooldown": 0,
      "preflight_no_go": 0,
      "personal_address": 0,
      "owner_claimed": 3,
      "round_rule": 2,
      "replied_cross_platform": 0
    },
    "full_suppression_shadow": {
      "flag_enabled": false,
      "counts": {
        "blocklist_extended": 0,
        "blocklist_extended_name_only": 0,
        "replied_cross_platform": 1,
        "providers_total": 1
      },
      "examples": {
        "blocklist_extended": [],
        "replied_cross_platform": [
          {
            "provider_id": "f2a-reply-other-vertical",
            "provider_name": "Gård f2a-reply-other-vertical",
            "reply_verticals": [
              "rfb"
            ]
          }
        ]
      }
    },
    "cross_platform_cooldown_matches": [],
    "recipient_address_types": {
      "general_role_address": 9,
      "personal_local_part": 0,
      "free_mail_domain": 0,
      "malformed_or_empty": 0
    }
  },
  "second": {
    "success": true,
    "mode": "second",
    "cooldown_days": 30,
    "count": 8,
    "candidates": [
      {
        "provider_id": "f2a-sent-3x",
        "navn": "Gård f2a-sent-3x",
        "epost": "post@f2a-sent-3x.example.no"
      },
      {
        "provider_id": "f2a-sent-4x",
        "navn": "Gård f2a-sent-4x",
        "epost": "post@f2a-sent-4x.example.no"
      },
      {
        "provider_id": "f2a-sent-80d",
        "navn": "Gård f2a-sent-80d",
        "epost": "post@f2a-sent-80d.example.no"
      },
      {
        "provider_id": "f2a-sent-45d",
        "navn": "Gård f2a-sent-45d",
        "epost": "post@f2a-sent-45d.example.no"
      },
      {
        "provider_id": "f2a-promise",
        "navn": "Gård f2a-promise",
        "epost": "post@f2a-promise.example.no"
      },
      {
        "provider_id": "f2a-legacy-promise",
        "navn": "Gård f2a-legacy-promise",
        "epost": "post@f2a-legacy-promise.example.no"
      },
      {
        "provider_id": "f2a-legacy-no-crm",
        "navn": "Gård f2a-legacy-no-crm",
        "epost": "post@f2a-legacy-no-crm.example.no"
      },
      {
        "provider_id": "f2a-legacy-bad-json",
        "navn": "Gård f2a-legacy-bad-json",
        "epost": "post@f2a-legacy-bad-json.example.no"
      }
    ],
    "dedupe_by_email": true,
    "dedupe_suppressed_count": 0,
    "suppressed_counts": {
      "contacted_or_cooldown": 17,
      "replied": 1,
      "hard_bounced": 1,
      "expired_hold": 1,
      "blocklisted": 1,
      "cross_platform_cooldown": 0,
      "preflight_no_go": 0,
      "personal_address": 0,
      "owner_claimed": 3,
      "round_rule": 0,
      "replied_cross_platform": 0
    },
    "full_suppression_shadow": {
      "flag_enabled": false,
      "counts": {
        "blocklist_extended": 0,
        "blocklist_extended_name_only": 0,
        "replied_cross_platform": 0,
        "providers_total": 0
      },
      "examples": {
        "blocklist_extended": [],
        "replied_cross_platform": []
      }
    },
    "cross_platform_cooldown_matches": [],
    "recipient_address_types": {
      "general_role_address": 8,
      "personal_local_part": 0,
      "free_mail_domain": 0,
      "malformed_or_empty": 0
    }
  },
  "prep": {
    "candidates": [
      {
        "provider_id": "f2a-sent-3x",
        "name": "Gård f2a-sent-3x",
        "profile_url": "https://opplevagent.no/kategori/gardssalg/produsent/f2a-sent-3x",
        "recipient_email": "post@f2a-sent-3x.example.no",
        "touch_round": 4,
        "address_basis": "same_domain_as_website",
        "address_published": false,
        "producer_type": "sideri",
        "antall_ansatte": null,
        "kommune": null,
        "checks": {
          "readiness_tier": "outreach_ready",
          "size_gate": "ukjent",
          "preflight": "go",
          "dedupe": "pass",
          "blocklist": "pass",
          "cooldown_own": "pass",
          "cooldown_cross_platform": "pass",
          "pilot_send_dry_run": "would_send",
          "address_domain": "pass",
          "profile_text": "pass",
          "industry": "pass"
        }
      }
    ],
    "excluded": [
      {
        "provider_id": "f2a-blocked",
        "name": "Gård f2a-blocked",
        "reason": "blocklisted",
        "blocklist_matched_on": "email"
      },
      {
        "provider_id": "f2a-bounce-exact",
        "name": "Gård f2a-bounce-exact",
        "reason": "hard_bounced"
      },
      {
        "provider_id": "f2a-bounce-trim",
        "name": "Gård f2a-bounce-trim",
        "reason": "hard_bounced"
      },
      {
        "provider_id": "f2a-expired-hold",
        "name": "Gård f2a-expired-hold",
        "reason": "expired_hold"
      },
      {
        "provider_id": "f2a-legacy-bad-json",
        "name": "Gård f2a-legacy-bad-json",
        "reason": "cooldown_suppressed",
        "last_sent_at": "<ts>",
        "suppressed_by": "experiences",
        "quarantine_until": "<ts>",
        "recipient_email": "post@f2a-legacy-bad-json.example.no"
      },
      {
        "provider_id": "f2a-legacy-no-crm",
        "name": "Gård f2a-legacy-no-crm",
        "reason": "cooldown_suppressed",
        "last_sent_at": "<ts>",
        "suppressed_by": "experiences",
        "quarantine_until": "<ts>",
        "recipient_email": "post@f2a-legacy-no-crm.example.no"
      },
      {
        "provider_id": "f2a-legacy-promise",
        "name": "Gård f2a-legacy-promise",
        "reason": "promise_given",
        "last_sent_at": "<ts>",
        "recipient_email": "post@f2a-legacy-promise.example.no"
      },
      {
        "provider_id": "f2a-owned-claim",
        "name": "Gård f2a-owned-claim",
        "reason": "owner_claimed"
      },
      {
        "provider_id": "f2a-owned-claimed-at",
        "name": "Gård f2a-owned-claimed-at",
        "reason": "owner_claimed"
      },
      {
        "provider_id": "f2a-owned-content-source",
        "name": "Gård f2a-owned-content-source",
        "reason": "owner_claimed"
      },
      {
        "provider_id": "f2a-promise",
        "name": "Gård f2a-promise",
        "reason": "promise_given",
        "last_sent_at": "<ts>",
        "recipient_email": "post@f2a-promise.example.no"
      },
      {
        "provider_id": "f2a-reply",
        "name": "Gård f2a-reply",
        "reason": "replied"
      },
      {
        "provider_id": "f2a-reply-retention",
        "name": "Gård f2a-reply-retention",
        "reason": "replied"
      },
      {
        "provider_id": "f2a-sent-10d",
        "name": "Gård f2a-sent-10d",
        "reason": "cooldown_suppressed",
        "last_sent_at": "<ts>",
        "suppressed_by": "experiences",
        "quarantine_until": "<ts>",
        "recipient_email": "post@f2a-sent-10d.example.no"
      },
      {
        "provider_id": "f2a-sent-45d",
        "name": "Gård f2a-sent-45d",
        "reason": "cooldown_suppressed",
        "last_sent_at": "<ts>",
        "suppressed_by": "experiences",
        "quarantine_until": "<ts>",
        "recipient_email": "post@f2a-sent-45d.example.no"
      },
      {
        "provider_id": "f2a-sent-45d-bounce",
        "name": "Gård f2a-sent-45d-bounce",
        "reason": "hard_bounced"
      },
      {
        "provider_id": "f2a-sent-45d-hold",
        "name": "Gård f2a-sent-45d-hold",
        "reason": "expired_hold"
      },
      {
        "provider_id": "f2a-sent-45d-replied",
        "name": "Gård f2a-sent-45d-replied",
        "reason": "replied"
      },
      {
        "provider_id": "f2a-sent-4x",
        "name": "Gård f2a-sent-4x",
        "reason": "max_touch_reached",
        "last_sent_at": "<ts>",
        "recipient_email": "post@f2a-sent-4x.example.no"
      },
      {
        "provider_id": "f2a-upper-email",
        "name": "Gård f2a-upper-email",
        "reason": "cooldown_suppressed",
        "last_sent_at": "<ts>",
        "suppressed_by": "experiences",
        "quarantine_until": "<ts>",
        "recipient_email": "post@f2a-upper-email.example.no"
      },
      {
        "provider_id": "f2a-bounce-nonascii",
        "name": "Gård f2a-bounce-nonascii",
        "reason": "first_touch_address_not_published",
        "address_basis": "same_domain_as_website",
        "address_published": false
      },
      {
        "provider_id": "f2a-bounce-soft",
        "name": "Gård f2a-bounce-soft",
        "reason": "first_touch_address_not_published",
        "address_basis": "same_domain_as_website",
        "address_published": false
      },
      {
        "provider_id": "f2a-claim-revoked",
        "name": "Gård f2a-claim-revoked",
        "reason": "first_touch_address_not_published",
        "address_basis": "same_domain_as_website",
        "address_published": false
      },
      {
        "provider_id": "f2a-expired-hold-case",
        "name": "Gård f2a-expired-hold-case",
        "reason": "first_touch_address_not_published",
        "address_basis": "same_domain_as_website",
        "address_published": false
      },
      {
        "provider_id": "f2a-plain",
        "name": "Gård f2a-plain",
        "reason": "first_touch_address_not_published",
        "address_basis": "same_domain_as_website",
        "address_published": false
      },
      {
        "provider_id": "f2a-plain2",
        "name": "Gård f2a-plain2",
        "reason": "first_touch_address_not_published",
        "address_basis": "same_domain_as_website",
        "address_published": false
      },
      {
        "provider_id": "f2a-reply-other-vertical",
        "name": "Gård f2a-reply-other-vertical",
        "reason": "first_touch_address_not_published",
        "address_basis": "same_domain_as_website",
        "address_published": false
      },
      {
        "provider_id": "f2a-shared-a",
        "name": "Gård f2a-shared-a",
        "reason": "first_touch_address_not_published",
        "address_basis": "same_domain_as_website",
        "address_published": false
      },
      {
        "provider_id": "f2a-shared-b",
        "name": "Gård f2a-shared-b",
        "reason": "first_touch_address_not_published",
        "address_basis": "same_domain_as_website",
        "address_published": false
      },
      {
        "provider_id": "f2a-test-send-only",
        "name": "Gård f2a-test-send-only",
        "reason": "first_touch_address_not_published",
        "address_basis": "same_domain_as_website",
        "address_published": false
      },
      {
        "provider_id": "f2a-sent-80d",
        "name": "Gård f2a-sent-80d",
        "reason": "preflight_no_go",
        "preflight_reason": "duplikat_epost_domene"
      }
    ],
    "pool": {
      "outreach_ready_total": 32,
      "eligible_total": 12,
      "selected": 1,
      "excluded_total": 31,
      "daily_cap": 3
    },
    "dry": false,
    "missing": {
      "count": 2,
      "reason": "fewer_than_cap"
    },
    "note": "2 of 3 missing — only 1 eligible candidate(s) exist right now (never padded).",
    "active_contact_email_overrides": 0,
    "second_line_verified_count": 0,
    "first_touch_address_not_published_count": 10,
    "recipient_address_types": {
      "general_role_address": 1,
      "personal_local_part": 0,
      "free_mail_domain": 0,
      "malformed_or_empty": 0
    },
    "full_suppression_shadow": {
      "flag_enabled": false,
      "counts": {
        "blocklist_extended": 0,
        "blocklist_extended_name_only": 0,
        "replied_cross_platform": 1,
        "providers_total": 1
      },
      "examples": {
        "blocklist_extended": [],
        "replied_cross_platform": [
          {
            "provider_id": "f2a-reply-other-vertical",
            "provider_name": "Gård f2a-reply-other-vertical",
            "reply_verticals": [
              "rfb"
            ]
          }
        ]
      }
    }
  }
};

if (require.main === module) {
  runOpplevelserGardssalgOutreachBatchLookupsF2Tests({ log: true }).then((s) => {
    for (const f of s.failures) console.log(f);
    console.log(`\n${s.passed} passed, ${s.failed} failed`);
    process.exit(s.failed > 0 ? 1 : 0);
  });
}
