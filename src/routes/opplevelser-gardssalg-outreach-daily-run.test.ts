/**
 * opplevelser-gardssalg-outreach-daily-run.test.ts — tests for the
 * platform-side daily gårdssalg outreach send (dev-request
 * 2026-09-03-opplevagent-sending-uten-llm-i-sendestien, option A):
 * runGardssalgOutreachDaily + shouldRunGardssalgOutreachDaily + the lane
 * switch (GET/POST /admin/gardssalg-outreach-lane) + POST
 * /admin/gardssalg-outreach-daily-run, all in src/routes/opplevelser.ts.
 *
 * Same harness as opplevelser-gardssalg-outreach-pilot-send.test.ts: fresh
 * in-memory EXPERIENCES db, fresh in-memory RFB db via database/init's
 * __setDbForTesting, and a fake nodemailer transporter injected onto the
 * emailService singleton so send assertions are made against the real
 * envelope that would leave the process.
 *
 * Covers:
 *   (a) shouldRunGardssalgOutreachDaily: only inside the 08:xx UTC window,
 *       at most once per ~day
 *   (b) lane switch: default unpaused; POST validates `paused`; GET reflects it
 *   (c) paused lane: apply run sends nothing, still records an envelope
 *   (d) dry run: candidates + would_send rows, zero writes, no envelope
 *   (e) real run: sends exactly the selected candidates with the personal
 *       template, logs them, records an envelope with the sent count
 *   (f) budget: a second run the same day cannot exceed daily_cap
 *       (no_candidates while cooldown holds; daily_cap_already_sent once the
 *       cap is reached), so restarts / double ticks never double-send
 *   (g) fresh hard bounce on a recent recipient → auto-pause + skip
 *   (h) routes: daily-run needs the admin key and defaults to dry run; the
 *       daily-prep route still returns its unchanged shape after extraction
 *   (i)-(k) dev-request 2026-09-05-opplevagent-autosvar-apply-inn-i-
 *       plattformjobben: runGardssalgAutosvarApply (extracted from POST
 *       /admin/gardssalg-autosvar-apply, src/routes/opplevelser.ts) now runs
 *       INSIDE runGardssalgOutreachDaily, right after Guard 4 and before
 *       candidate selection —
 *         (i)  AC1: a domain_match autosvar candidate is reflected in the
 *              SAME daily run's `autosvar_apply` outcome counts (dry run:
 *              would_apply > 0)
 *         (j)  AC2: a domain_mismatch candidate lands in
 *              gardssalg_autosvar_review_queue, never auto-written to epost,
 *              on an apply:true daily run
 *         (k)  AC3: the daily job's own dry run (apply:false) writes NOTHING
 *              — neither an epost write nor a review-queue row — even though
 *              autosvar candidates (domain_match + domain_mismatch) exist
 *       ANTHROPIC_API_KEY is explicitly unset for these three so the shared
 *       LLM contact gate (only reachable on an apply:true domain_match
 *       write) fails closed without any network call, same fail-closed
 *       contract as contact-candidate-judge.ts's own doc comment — none of
 *       (i)-(k) exercises that combination directly, but a prior section's
 *       domain_match fixture can be re-scanned by a later apply:true run
 *       here (the scan pool isn't date-scoped), so this is a deliberate
 *       belt-and-suspenders rather than a AC requirement.
 *   (l) dev-request 2026-10-03-opplevagent-lane-bounce-kvittering: the
 *       bounce_ack_max_id migration; an auto-pause acknowledges its bounce;
 *       a pause set by hand/routine and then lifted via POST
 *       .../gardssalg-outreach-lane {"paused": false} acknowledges every bounce
 *       known at the lift (dry + real run do not re-pause — AC1/AC2); a NEW
 *       bounce after the lift still auto-pauses; a no-op lift acks nothing
 *   (m) tickGardssalgOutreachDaily: no run yet today -> runs and persists
 *       the stamp (boot_job_state); a restart later in the window (memory
 *       empty) -> skipped; the next day -> runs
 */

export interface TestSummary {
  passed: number;
  failed: number;
  failures: string[];
}

interface RouteResult {
  status: number;
  body: any;
}

function callRoute(
  router: any,
  opts: { method?: string; url?: string; headers?: Record<string, string>; body?: any } = {},
): Promise<RouteResult> {
  return new Promise((resolve) => {
    const method = opts.method ?? "GET";
    const url = opts.url ?? "/admin/gardssalg-outreach-lane";
    const req: any = {
      method,
      url,
      originalUrl: url,
      path: url,
      query: {},
      headers: opts.headers || {},
      body: opts.body ?? {},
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

const VERIFIED_PROVENANCE = JSON.stringify({
  hjemmeside_verification: { verified: true, classification: "verified", checked_at: "2026-09-01T00:00:00.000Z" },
});
const REALISTIC_ABOUT_TEXT =
  "Vi driver et lite gårdsbruk og lager drikke av råvarer fra vår egen gård. " +
  "Produktene selges direkte fra gårdsutsalget til besøkende gjennom hele sesongen.";

export function runOpplevelserGardssalgOutreachDailyRunTests(
  opts: { log?: boolean } = {},
): Promise<TestSummary> {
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
    if (cond) {
      passed++;
      if (log) console.log(`  ok ${label}`);
    } else {
      failed++;
      failures.push(`✗ ${label}`);
      if (log) console.log(`  ✗ ${label}`);
    }
  }

  return (async () => {
    const prevExperiencesDbPath = process.env.EXPERIENCES_DB_PATH;
    const prevAdminKey = process.env.ADMIN_KEY;
    const prevCooldownDays = process.env.OUTREACH_COOLDOWN_DAYS;
    const prevMaxCandidates = process.env.DAILY_PREP_MAX_CANDIDATES;
    const prevDisabled = process.env.GARDSSALG_OUTREACH_DAILY_DISABLED;
    // (i)-(k) below: unset so the shared LLM contact gate fails closed
    // without any network call (see the header comment's belt-and-suspenders
    // note) regardless of what an earlier suite in this same process left
    // ANTHROPIC_API_KEY set to.
    const prevAnthropicKey = process.env.ANTHROPIC_API_KEY;
    const testKey = process.env.ADMIN_KEY || "gardssalg-outreach-daily-run-test-key";

    process.env.EXPERIENCES_DB_PATH = ":memory:";
    process.env.ADMIN_KEY = testKey;
    process.env.OUTREACH_COOLDOWN_DAYS = "60";
    delete process.env.DAILY_PREP_MAX_CANDIDATES; // default cap = 4
    delete process.env.GARDSSALG_OUTREACH_DAILY_DISABLED;
    delete process.env.ANTHROPIC_API_KEY;

    const dbFactoryPath = require.resolve("../database/db-factory");
    const emailPath = require.resolve("../services/email-service");
    const blocklistPath = require.resolve("../services/blocklist-service");
    // dev-request 2026-09-05-opplevagent-autosvar-apply-inn-i-plattformjobben:
    // runGardssalgOutreachDaily now calls runGardssalgAutosvarApply, which
    // (for a domain_match/domain_mismatch candidate) writes through
    // applyGardssalgSetContactEmail / upsertGardssalgAutosvarReviewQueue —
    // both defined in experience-store, same module opplevelser-gardssalg-
    // autosvar-apply.test.ts already cache-clears for exactly this reason
    // (see that file's own comment): left cached, a stale experience-store
    // from an earlier suite in this same process stays bound to ITS OLD
    // db-factory instance, and a write against THIS test's fresh :memory:
    // db then fails with `FOREIGN KEY constraint failed` the moment it looks
    // up a provider_id that only exists in the other, disconnected db.
    const experienceStorePath = require.resolve("../services/experience-store");
    const opplevelserPath = require.resolve("./opplevelser");
    const cachePaths = [dbFactoryPath, emailPath, blocklistPath, experienceStorePath, opplevelserPath];
    const restoreModuleCache = (require("../../tests/module-cache") as typeof import("../../tests/module-cache")).swapOutModules(cachePaths);

    let emailSvc: any = null;
    let origConfigured: unknown;
    let origTransporter: unknown;
    let prevRfbDb: any = null;

    try {
      try {
        (require("../config/vertical-config") as typeof import("../config/vertical-config")).loadConfigsAtBoot();
      } catch {
        // config already loaded / not needed
      }
      const dbFactory = require("../database/db-factory") as typeof import("../database/db-factory");
      dbFactory.__resetDbFactoryForTesting();
      const expDb = dbFactory.getDb("experiences");

      const initMod = require("../database/init") as typeof import("../database/init");
      const Database = require("better-sqlite3") as typeof import("better-sqlite3");
      prevRfbDb = initMod.__peekDbForTesting();
      const rfbDb = new Database(":memory:");
      initMod.__setDbForTesting(rfbDb as any);
      initMod.__initSchemaForTesting(rfbDb as any);

      const emailMod = require("../services/email-service") as typeof import("../services/email-service");
      const opplevelserMod = require("./opplevelser") as typeof import("./opplevelser");
      const opplevelserRouter = opplevelserMod.default as any;
      const {
        shouldRunGardssalgOutreachDaily,
        runGardssalgOutreachDaily,
        tickGardssalgOutreachDaily,
        getGardssalgOutreachLaneState,
        setGardssalgOutreachLanePaused,
        findGardssalgOutreachRecentBounces,
        GARDSSALG_OUTREACH_DAILY_AGENT,
      } = opplevelserMod;

      emailSvc = emailMod.emailService as any;
      origConfigured = emailSvc.isConfigured;
      origTransporter = emailSvc.transporter;
      const sent: Array<Record<string, any>> = [];
      let stubMessageSeq = 0;
      emailSvc.isConfigured = true;
      emailSvc.transporter = {
        sendMail: async (mailOptions: Record<string, any>) => {
          sent.push(mailOptions);
          stubMessageSeq += 1;
          return { messageId: `stub-daily-${stubMessageSeq}` };
        },
      };

      // dev-request 2026-10-13: these fixtures are first touches, which now need
      // the exact address documented as published; a Brreg record for the
      // producer's own org_nr satisfies the gate without changing anything else.
      const withBrregEmail = (fp: string, email: string, orgNr: string): string =>
        JSON.stringify({
          ...JSON.parse(fp),
          epost: [{ source_type: "registry", value: email, source_url: `https://data.brreg.no/enhetsregisteret/api/enheter/${orgNr}` }],
        });

      const insertProvider = expDb.prepare(
        `INSERT INTO experience_providers
           (id, navn, vertical, org_nr, kommune, rfb_seed_source, producer_type,
            epost, telefon, hjemmeside, about_text, visit_text, opening_hours_text,
            products, content_source, booking_live, catalog_hidden, slug, field_provenance,
            brreg_verified, antall_ansatte, naeringskode,
            enrichment_state, verification_status, source, confidence)
         VALUES
           (@id, @navn, 'experiences', @org_nr, @kommune, 'rfb-seed', @producer_type,
            @epost, NULL, @hjemmeside, @about_text, NULL, NULL,
            @products, 'provider_site', 0, 0, @slug, @field_provenance,
            1, 4, NULL,
            'raw', 'pending_verify', 'test-fixture', 'medium')`,
      );
      insertProvider.run({
        id: "prov-alpha", navn: "Alpha Sideri", org_nr: "200000001", kommune: "Voss", producer_type: "sideri",
        epost: "post@alpha-sideri.no", hjemmeside: "https://alpha-sideri.no",
        about_text: REALISTIC_ABOUT_TEXT, products: "Sider, eplemost", slug: "alpha-sideri",
        field_provenance: withBrregEmail(VERIFIED_PROVENANCE, "post@alpha-sideri.no", "200000001"),
      });
      insertProvider.run({
        id: "prov-beta", navn: "Beta Bryggeri", org_nr: "200000002", kommune: "Ulvik", producer_type: "bryggeri",
        epost: "post@beta-bryggeri.no", hjemmeside: "https://beta-bryggeri.no",
        about_text: REALISTIC_ABOUT_TEXT, products: "Øl, juleøl", slug: "beta-bryggeri",
        field_provenance: withBrregEmail(VERIFIED_PROVENANCE, "post@beta-bryggeri.no", "200000002"),
      });

      const auth = { "x-admin-key": testKey };
      const sentLogCount = () =>
        (expDb.prepare(`SELECT COUNT(*) AS n FROM experience_outreach_sent_log WHERE is_test = 0`).get() as { n: number }).n;
      const runsFor = () =>
        rfbDb
          .prepare(`SELECT run_id, agent, status, claims, notes FROM runs WHERE agent = ? ORDER BY rowid`)
          .all(GARDSSALG_OUTREACH_DAILY_AGENT) as Array<{ run_id: string; agent: string; status: string; claims: string; notes: string }>;

      // ── (i)-(k) fixture helpers — same minimal shape as
      // opplevelser-gardssalg-autosvar-apply.test.ts's own mkProvider/
      // mkInboundMessage, kept separate from this file's richer
      // insertProvider above (which fills in the full readiness/verification
      // columns a real outreach candidate needs) since these autosvar-only
      // fixtures deliberately stay ineligible for outreach selection itself
      // — only the SAME run's autosvar_apply outcome is under test here.
      const insertMinimalProvider = expDb.prepare(
        `INSERT INTO experience_providers (id, navn, vertical, hjemmeside, epost, created_at)
         VALUES (@id, @navn, 'experiences', @hjemmeside, @epost, @created_at)`,
      );
      function mkAutosvarProvider(p: { id: string; navn: string; hjemmeside?: string | null; epost?: string | null }): void {
        insertMinimalProvider.run({ hjemmeside: null, epost: null, created_at: "2026-01-01 00:00:00", ...p });
      }
      function getAutosvarProviderEpost(id: string): string | null {
        return (expDb.prepare(`SELECT epost FROM experience_providers WHERE id = ?`).get(id) as { epost: string | null }).epost;
      }
      function getAutosvarQueueRow(providerId: string): any {
        return expDb.prepare(`SELECT * FROM gardssalg_autosvar_review_queue WHERE provider_id = ?`).get(providerId);
      }
      function countAutosvarQueueRows(): number {
        return (expDb.prepare(`SELECT COUNT(*) AS n FROM gardssalg_autosvar_review_queue`).get() as { n: number }).n;
      }
      let autosvarContactIdSeq = 0;
      function mkAutosvarInboundMessage(o: { providerId: string; contactEmail: string; bodyText: string; sentAt: string }): void {
        autosvarContactIdSeq++;
        const contactId = `autosvar-cid-${autosvarContactIdSeq}`;
        const threadId = `autosvar-tid-${autosvarContactIdSeq}`;
        const msgId = `autosvar-mid-${autosvarContactIdSeq}`;
        rfbDb
          .prepare(
            `INSERT INTO crm_contacts (id, type, agent_id, provider_id, email, name, status, vertical_id)
             VALUES (?, 'producer', NULL, ?, ?, 'Test Contact', 'active', 'experiences')`,
          )
          .run(contactId, o.providerId, o.contactEmail);
        rfbDb
          .prepare(
            `INSERT INTO crm_threads (id, contact_id, subject, status, category, vertical_id)
             VALUES (?, ?, 'Re: outreach', 'new', 'innkommende', 'experiences')`,
          )
          .run(threadId, contactId);
        rfbDb
          .prepare(
            `INSERT INTO crm_messages
               (id, thread_id, direction, from_email, to_emails, subject, body_text, sent_at, delivery_status, vertical_id)
             VALUES (?, ?, 'in', ?, '["outreach@opplevagent.no"]', 'Re: outreach', ?, ?, 'sent', 'experiences')`,
          )
          .run(msgId, threadId, o.contactEmail, o.bodyText, o.sentAt);
      }

      // ── (a) scheduling guard ───────────────────────────────────────────
      assertEq(shouldRunGardssalgOutreachDaily({ now: new Date("2026-09-08T07:59:00Z"), lastRunAt: null }), false, "a1: 07:59Z -> not in window");
      assertEq(shouldRunGardssalgOutreachDaily({ now: new Date("2026-09-08T08:00:00Z"), lastRunAt: null }), true, "a2: Tuesday 08:00Z, never run -> run");
      assertEq(
        shouldRunGardssalgOutreachDaily({ now: new Date("2026-09-08T08:30:00Z"), lastRunAt: new Date("2026-09-08T08:05:00Z") }),
        false,
        "a3: 08:30Z, ran 25 min ago -> no second run",
      );
      assertEq(
        shouldRunGardssalgOutreachDaily({ now: new Date("2026-09-10T08:10:00Z"), lastRunAt: new Date("2026-09-08T08:50:00Z") }),
        true,
        "a4: Thursday 08:10Z, ran 47h20m ago -> run",
      );
      assertEq(shouldRunGardssalgOutreachDaily({ now: new Date("2026-09-08T09:00:00Z"), lastRunAt: null }), false, "a5: 09:00Z -> not in window");
      assertEq(shouldRunGardssalgOutreachDaily({ now: new Date("2026-12-24T08:00:00Z"), lastRunAt: null }), false, "a6: Thursday 24.12 -> christmas blackout");
      assertEq(shouldRunGardssalgOutreachDaily({ now: new Date("2026-12-29T08:00:00Z"), lastRunAt: null }), true, "a7: Tuesday 29.12 -> sends again");

      // ── (b) lane switch ────────────────────────────────────────────────
      const laneDefault = await callRoute(opplevelserRouter, { headers: auth });
      assertEq(laneDefault.status, 200, "b1: GET lane -> 200");
      assertEq(laneDefault.body.paused, false, "b2: lane unpaused by default");
      assertEq(laneDefault.body.daily_cap, 4, "b3: GET lane reports the default daily cap");
      assertEq(laneDefault.body.window_hour_utc, 8, "b4: GET lane reports the 08:xx UTC window");
      const laneBad = await callRoute(opplevelserRouter, { method: "POST", headers: auth, body: { paused: "yes" } });
      assertEq(laneBad.status, 400, "b5: POST lane with non-boolean paused -> 400");
      const lanePause = await callRoute(opplevelserRouter, {
        method: "POST", headers: auth, body: { paused: true, by: "test-suite", reason: "manual pause" },
      });
      assertEq(lanePause.status, 200, "b6: POST lane paused:true -> 200");
      assertEq(lanePause.body.paused, true, "b7: lane now paused");
      assertEq(lanePause.body.changed_by, "test-suite", "b8: changed_by recorded");
      assertEq(getGardssalgOutreachLaneState(expDb).paused, true, "b9: state readable from the helper too");

      // ── (c) paused lane: nothing sent, envelope still written ──────────
      const pausedRun = await runGardssalgOutreachDaily({ apply: true, trigger: "manual" });
      assertEq(pausedRun.skipped_reason, "paused", "c1: paused lane -> skipped_reason paused");
      assertEq(pausedRun.summary.sent, 0, "c2: paused lane sends nothing");
      assertEq(sent.length, 0, "c3: transporter untouched while paused");
      assertEq(pausedRun.envelope_recorded, true, "c4: envelope recorded for a real (apply) run even when skipped");
      assertEq(runsFor().length, 1, "c5: exactly one runs row so far");
      assertTrue(runsFor()[0].notes.includes("skipped: paused"), "c6: envelope notes carry the skip reason");

      // ── (d) dry run: list, no writes, no envelope ───────────────────────
      setGardssalgOutreachLanePaused(expDb, { paused: false, by: "test-suite", reason: null });
      const dry = await runGardssalgOutreachDaily({ apply: false, trigger: "manual" });
      assertEq(dry.skipped_reason, null, "d1: dry run not skipped");
      assertEq(dry.candidates.map((c) => c.provider_id), ["prov-alpha", "prov-beta"], "d2: dry run lists both eligible providers");
      assertEq(dry.candidates.map((c) => c.touch), ["first", "first"], "d3: both are first-touch");
      assertEq(dry.results.map((r) => r.status), ["would_send", "would_send"], "d4: dry run rows are would_send");
      assertEq(dry.budget, 4, "d5: full budget when nothing sent today");
      assertEq(sentLogCount(), 0, "d6: dry run writes no sent_log rows");
      assertEq(sent.length, 0, "d7: dry run touches no transporter");
      assertEq(runsFor().length, 1, "d8: dry run records no envelope");

      // dev-request 2026-11-29-resend-hendelsespuls-og-dmarc-kilde-per-rad, point 9:
      // with OUTREACH_DNS_PRECHECK_ENABLED on, the dry run holds a dead domain
      // (fake resolver — no real DNS) and reports it; off again afterwards.
      {
        const dnsHold = require("../services/outreach-dns-hold") as typeof import("../services/outreach-dns-hold");
        const prevFlag = process.env.OUTREACH_DNS_PRECHECK_ENABLED;
        process.env.OUTREACH_DNS_PRECHECK_ENABLED = "1";
        const noData = () => Promise.reject(Object.assign(new Error("ENODATA"), { code: "ENODATA" }));
        dnsHold.__setOutreachDnsResolverForTesting({
          resolveMx: (h: string) => (h === "beta-bryggeri.no" ? noData() : Promise.resolve([{ exchange: `mx.${h}`, priority: 10 }])),
          resolve4: (h: string) => (h === "beta-bryggeri.no" ? noData() : Promise.resolve(["192.0.2.1"])),
          resolve6: () => noData(),
        });
        try {
          const dnsDry = await runGardssalgOutreachDaily({ apply: false, trigger: "manual" });
          assertEq(
            dnsDry.results.map((r) => [r.provider_id, r.status, r.reason ?? null]),
            [["prov-alpha", "would_send", null], ["prov-beta", "skipped", "dns_hold:no_mail_host"]],
            "d9: DNS check on — a domain without MX/A is held in the dry run with the reason",
          );
          assertEq(
            [dnsDry.dns_hold?.held, dnsDry.dns_hold?.held_rows],
            [1, [{ id: "prov-beta", domain: "beta-bryggeri.no", reason: "no_mail_host" }]],
            "d10: the run report counts the DNS hold",
          );
          assertEq([sent.length, runsFor().length], [0, 1], "d11: still nothing sent, no envelope");
        } finally {
          dnsHold.__setOutreachDnsResolverForTesting(null);
          if (prevFlag === undefined) delete process.env.OUTREACH_DNS_PRECHECK_ENABLED;
          else process.env.OUTREACH_DNS_PRECHECK_ENABLED = prevFlag;
        }
      }

      // ── (e) real run ───────────────────────────────────────────────────
      const real = await runGardssalgOutreachDaily({ apply: true, trigger: "manual" });
      assertEq(real.skipped_reason, null, "e1: real run not skipped");
      assertEq(real.summary.sent, 2, "e2: real run sent both candidates");
      assertEq(real.summary.error, 0, "e3: no errors");
      assertEq(sentLogCount(), 2, "e4: two real sent_log rows");
      assertEq(sent.length, 2, "e5: two envelopes left the transporter");
      assertEq(
        sent.map((m) => String(m.to)).sort(),
        ["post@alpha-sideri.no", "post@beta-bryggeri.no"],
        "e6: sent to the two producers' own addresses",
      );
      assertEq(
        sent.map((m) => String(m.subject)),
        ["Jeg vil gjøre Alpha Sideri lettere å finne", "Spørsmål om besøk hos Beta Bryggeri"],
        "e7: first mails alternate subject arm A then B (dev-request 2026-10-22-opplevagent-utsending-v4; arm A text since 2026-12-08-…-synlighet)",
      );
      assertTrue(real.results.every((r) => r.status === "sent" && r.crm_recorded === true), "e8: every row sent + CRM-filed");
      assertTrue(real.run_id.includes("-manual-"), "e9: manual run ids are distinct from the cron id");
      const runs = runsFor();
      assertEq(runs.length, 2, "e10: second runs row recorded");
      const claims = JSON.parse(runs[1].claims) as Array<{ type: string; value: number; meta?: Record<string, unknown> }>;
      assertEq(runs[1].status, "completed", "e11: envelope status completed");
      assertEq(claims[0].type, "emails_sent", "e12: first claim is emails_sent");
      assertEq(claims[0].value, 2, "e13: emails_sent = 2");
      // AC7 (dev-request 2026-10-22-opplevagent-utsending-v4): the run-ledger names template and subject arm per send.
      // dev-request 2026-12-08-…-synlighet: round 1 is personal-v7-synlighet (was personal-v4).
      assertEq(claims[0].meta?.template, "personal-v7-synlighet", "e13b: emails_sent claim carries template personal-v7-synlighet");
      assertEq(
        claims[0].meta?.sends,
        [
          { provider_id: "prov-alpha", template: "personal-v7-synlighet", subject_arm: "A" },
          { provider_id: "prov-beta", template: "personal-v7-synlighet", subject_arm: "B" },
        ],
        "e13c: emails_sent claim lists template + subject arm for every send",
      );
      assertTrue(String(runs[1].notes).includes("template=personal-v7-synlighet"), "e13d: envelope notes name template=personal-v7-synlighet");
      assertEq(real.results.map((r) => [r.template, r.subject_arm]), [["personal-v7-synlighet", "A"], ["personal-v7-synlighet", "B"]], "e13e: result rows carry template + arm");
      assertEq(claims[1].meta?.kind, "gardssalg_outreach_first_touch_sent", "e14: first-touch claim present");
      assertEq(claims[1].value, 2, "e15: first_touch_sent = 2");
      assertEq(claims[1].meta?.by_template_arm, { "personal-v7-synlighet": { A: 1, B: 1 } }, "e15b: first-touch claim per template and subject arm");
      // dev-request 2026-11-29-verifier-krav-uten-probe-merkes-metrikk slice 2b: emails_sent keeps its
      // platform-verifier §4.2 probe; the custom gardssalg_outreach_* claims have none and are metrics.
      assertEq(claims[0].meta?.metric, undefined, "e15e: emails_sent is not metric-marked");
      assertEq(
        claims.slice(1).map((c) => [c.type, c.meta?.kind, c.meta?.metric]),
        [
          ["custom", "gardssalg_outreach_first_touch_sent", true],
          ["custom", "gardssalg_outreach_second_touch_sent", true],
          ["custom", "gardssalg_outreach_sent_by_round", true],
          ["custom", "gardssalg_outreach_recipient_address_types", true],
          // S6 (dev-request 2026-12-05-utsending-havner-i-soppelpost-hos-microsoft): hold on by default.
          ["custom", "gardssalg_outreach_microsoft_hold", true],
        ],
        "e15f: every custom claim carries meta.metric === true",
      );
      // dev-request 2026-10-08-mottakerpolicy-alle-adresser: address types of the run's candidates.
      assertEq(
        real.recipient_address_types,
        { general_role_address: 2, personal_local_part: 0, free_mail_domain: 0, malformed_or_empty: 0 },
        "e15b: report.recipient_address_types counts the 2 candidates",
      );
      const typesClaim = claims.find((c) => c.meta?.kind === "gardssalg_outreach_recipient_address_types");
      assertEq(typesClaim?.value, 2, "e15c: envelope carries the address-type claim, value = candidates");
      assertEq(typesClaim?.meta?.counts, real.recipient_address_types, "e15d: envelope counts equal the report's");

      // ── (f) budget / idempotency ───────────────────────────────────────
      const again = await runGardssalgOutreachDaily({ apply: true, trigger: "cron" });
      assertEq(again.skipped_reason, "no_candidates", "f1: same day again -> both in cooldown -> no_candidates");
      assertEq(
        again.recipient_address_types,
        { general_role_address: 0, personal_local_part: 0, free_mail_domain: 0, malformed_or_empty: 0 },
        "f1b: a skipped run reports every address type at 0",
      );
      assertEq(again.sent_today_before, 2, "f2: reports the two already sent today");
      assertEq(again.budget, 2, "f3: budget is cap minus sent today");
      assertEq(sentLogCount(), 2, "f4: nothing re-sent");
      process.env.DAILY_PREP_MAX_CANDIDATES = "2";
      const capped = await runGardssalgOutreachDaily({ apply: true, trigger: "cron" });
      assertEq(capped.skipped_reason, "daily_cap_already_sent", "f5: cap reached -> daily_cap_already_sent");
      assertEq(capped.budget, 0, "f6: zero budget at cap");
      assertEq(sent.length, 2, "f7: transporter still at two");
      delete process.env.DAILY_PREP_MAX_CANDIDATES;

      // ── (g) fresh hard bounce -> auto-pause ────────────────────────────
      rfbDb
        .prepare(`INSERT INTO email_bounces (email, bounced_at, bounce_type, reason) VALUES (?, ?, 'hard', 'test')`)
        .run("post@alpha-sideri.no", new Date().toISOString());
      const bounced = await runGardssalgOutreachDaily({ apply: true, trigger: "cron" });
      assertEq(bounced.skipped_reason, "bounce_or_complaint_recent", "g1: fresh hard bounce -> skipped");
      assertEq(bounced.auto_paused, true, "g2: lane auto-paused");
      assertEq(bounced.recent_bounces.map((b) => b.recipient_email), ["post@alpha-sideri.no"], "g3: bounce identified");
      assertEq(getGardssalgOutreachLaneState(expDb).paused, true, "g4: pause persisted in the DB");
      assertTrue(String(getGardssalgOutreachLaneState(expDb).reason).startsWith("auto-pause"), "g5: reason explains the auto-pause");
      assertTrue(runsFor()[runsFor().length - 1].notes.includes("AUTO-PAUSED"), "g6: envelope notes flag the auto-pause");
      assertEq(sent.length, 2, "g7: nothing sent after the bounce");

      // ── (h) routes ─────────────────────────────────────────────────────
      const noKey = await callRoute(opplevelserRouter, { method: "POST", url: "/admin/gardssalg-outreach-daily-run", body: { apply: true } });
      assertEq(noKey.status, 403, "h1: daily-run without X-Admin-Key -> 403");
      const viaRoute = await callRoute(opplevelserRouter, { method: "POST", url: "/admin/gardssalg-outreach-daily-run", headers: auth, body: {} });
      assertEq(viaRoute.status, 200, "h2: daily-run with key -> 200");
      assertEq(viaRoute.body.apply, false, "h3: daily-run defaults to dry run");
      assertEq(viaRoute.body.skipped_reason, "paused", "h4: dry run reports the (auto-)paused lane");
      const prep = await callRoute(opplevelserRouter, { url: "/admin/gardssalg-outreach-daily-prep", headers: auth });
      assertEq(prep.status, 200, "h5: daily-prep route still 200 after extraction");
      assertEq(
        Object.keys(prep.body).filter((k) => k !== "refill_hints"),
        ["generated_at", "candidates", "excluded", "pool", "dry", "missing", "note", "active_contact_email_overrides", "second_line_verified_count", "first_touch_address_not_published_count", "recipient_address_types", "full_suppression_shadow", "microsoft_hold"],
        "h6: daily-prep response shape (recipient_address_types 2026-10-08; first_touch_address_not_published_count 2026-10-13; full_suppression_shadow 2026-11-20; microsoft_hold appended last 2026-12-06, S6)",
      );
      assertEq(prep.body.pool.daily_cap, 4, "h7: daily-prep still reports the cap");
      assertEq(prep.body.candidates.length, 0, "h8: both providers now in cooldown -> no candidates");
      // Owner decision 2026-09-29 «1B»: prov-alpha's address was hard-bounced
      // in (g); eligibility checks email_bounces before the cooldown, so it
      // is now excluded as hard_bounced, prov-beta still as cooldown.
      assertEq(
        prep.body.excluded
          .filter((e: any) => e.provider_id === "prov-alpha" || e.provider_id === "prov-beta")
          .map((e: any) => [e.provider_id, e.reason])
          .sort(),
        [["prov-alpha", "hard_bounced"], ["prov-beta", "cooldown_suppressed"]],
        "h9: alpha excluded as hard_bounced (bounced in g), beta as cooldown_suppressed",
      );
      const pilotDry = await callRoute(opplevelserRouter, {
        method: "POST", url: "/admin/gardssalg-outreach-pilot-send", headers: auth, body: { provider_ids: ["prov-alpha", "prov-beta"] },
      });
      assertEq(pilotDry.status, 200, "h10: pilot-send route still answers after extraction");
      assertEq(
        (pilotDry.body.results as any[]).map((r) => [r.provider_id, r.status, r.reason]),
        [["prov-alpha", "skipped", "hard_bounced"], ["prov-beta", "skipped", "cooldown_suppressed"]],
        "h11: pilot-send dry run skips the bounced address as hard_bounced",
      );
      assertEq(pilotDry.body.results[1].suppressed_by, "experiences", "h12: ...and the cooldown skip keeps its reason/suppressed_by");

      // ── (i) AC1: a domain_match autosvar candidate is reflected in the
      // SAME daily run's outcome counts (dry run: would_apply > 0) ───────
      setGardssalgOutreachLanePaused(expDb, { paused: false, by: "test-suite", reason: null });
      // ac1Now-ac3Now: 08:10Z on three consecutive days a week out, computed
      // from the real clock. (e)'s sends and (g)'s bounce happened at real
      // now, so each is a fresh calendar day (full budget) and far past (g)'s
      // bounce lookback: the 48h window starts after those sends, so Guard 3
      // has nothing to see even without (g)'s bounce ack. The hardcoded
      // 2026-10-15/16/17 they replace stopped being "far past" once the real
      // clock came within 48h of them (dev-request
      // 2026-10-20-ci-tidsbombe-hardkodede-testdatoer).
      const realNow = new Date();
      const ac1Now = new Date(Date.UTC(realNow.getUTCFullYear(), realNow.getUTCMonth(), realNow.getUTCDate() + 7, 8, 10));
      assertEq(
        findGardssalgOutreachRecentBounces(expDb, rfbDb, ac1Now, null),
        [],
        "i0: ac1Now is far past (g)'s bounce lookback — no recent bounce at ac1Now even with the bounce ack ignored",
      );
      mkAutosvarProvider({ id: "prov-ac1-match", navn: "AC1 Match Gård", hjemmeside: "https://ac1match.no", epost: "gammel@ac1match.no" });
      mkAutosvarInboundMessage({
        providerId: "prov-ac1-match",
        contactEmail: "gammel@ac1match.no",
        bodyText: "Vennligst ta kontakt med ny@ac1match.no fremover, takk.",
        sentAt: "2026-10-01 09:00:00",
      });
      const ac1 = await runGardssalgOutreachDaily({ apply: false, trigger: "manual", now: ac1Now });
      assertTrue(ac1.autosvar_apply !== null, "i1: the daily run's report carries an autosvar_apply outcome");
      assertEq(ac1.autosvar_apply?.dry_run, true, "i2: autosvar_apply itself ran dry (mirrors the daily job's own apply:false)");
      assertTrue(
        (ac1.autosvar_apply?.counts.would_apply ?? 0) > 0,
        "i3 (AC1): a domain_match candidate shows up as would_apply in THIS SAME run's counts",
      );
      assertEq(getAutosvarProviderEpost("prov-ac1-match"), "gammel@ac1match.no", "i4: dry run wrote nothing to the candidate's epost");

      // ── (j) AC2: a domain_mismatch candidate lands in the review queue,
      // never auto-written to epost, on an apply:true daily run ──────────
      const ac2Now = new Date(ac1Now.getTime() + 24 * 3600 * 1000);
      mkAutosvarProvider({ id: "prov-ac2-mismatch", navn: "AC2 Mismatch Gård", hjemmeside: "https://ac2mismatch.no", epost: "post@ac2mismatch.no" });
      mkAutosvarInboundMessage({
        providerId: "prov-ac2-mismatch",
        contactEmail: "post@ac2mismatch.no",
        bodyText: "Vennligst henvend deg til ny-kontakt@et-helt-annet-domene.no i stedet.",
        sentAt: "2026-10-02 09:00:00",
      });
      // NB: this apply:true run also re-scans (i)'s domain_match fixture
      // (the autosvar pool isn't date-scoped) — with ANTHROPIC_API_KEY
      // unset, its contact-gate call fails closed (contact_gate_rejected),
      // never applied, never queued (domain_match candidates never queue) —
      // so it cannot leak into this test's assertions either way.
      const ac2 = await runGardssalgOutreachDaily({ apply: true, trigger: "manual", now: ac2Now });
      assertEq(ac2.autosvar_apply?.dry_run, false, "j1: apply:true daily run's autosvar_apply also ran for real");
      const ac2QueueRow = getAutosvarQueueRow("prov-ac2-mismatch");
      assertTrue(!!ac2QueueRow, "j2 (AC2): domain_mismatch candidate landed in gardssalg_autosvar_review_queue");
      assertEq(ac2QueueRow?.classification, "domain_mismatch", "j3: queued with the right classification");
      assertEq(
        getAutosvarProviderEpost("prov-ac2-mismatch"),
        "post@ac2mismatch.no",
        "j4 (AC2): epost NEVER auto-written for a domain_mismatch candidate, even on an apply:true daily run",
      );
      assertTrue((ac2.autosvar_apply?.counts.queued ?? 0) > 0, "j5: reflected in this same run's queued count");

      // ── (k) AC3: the daily job's own dry run (apply:false) writes
      // NOTHING — neither an epost write nor a review-queue row — even
      // though autosvar candidates (domain_match + domain_mismatch from (i)
      // and (j)) already exist ───────────────────────────────────────────
      const ac3Now = new Date(ac1Now.getTime() + 2 * 24 * 3600 * 1000);
      const queueSizeBeforeAc3 = countAutosvarQueueRows();
      const ac1EpostBeforeAc3 = getAutosvarProviderEpost("prov-ac1-match");
      const ac2EpostBeforeAc3 = getAutosvarProviderEpost("prov-ac2-mismatch");
      const ac3 = await runGardssalgOutreachDaily({ apply: false, trigger: "manual", now: ac3Now });
      assertEq(ac3.autosvar_apply?.dry_run, true, "k1 (AC3): the daily job's own dry run also dry-runs autosvar_apply");
      assertEq(
        countAutosvarQueueRows(),
        queueSizeBeforeAc3,
        "k2 (AC3): review-queue size UNCHANGED by a dry daily run, even though a domain_mismatch candidate already exists",
      );
      assertEq(
        getAutosvarProviderEpost("prov-ac1-match"),
        ac1EpostBeforeAc3,
        "k3 (AC3): domain_match candidate's epost UNCHANGED by a dry daily run",
      );
      assertEq(
        getAutosvarProviderEpost("prov-ac2-mismatch"),
        ac2EpostBeforeAc3,
        "k4 (AC3): domain_mismatch candidate's epost UNCHANGED by a dry daily run",
      );
      assertTrue(
        (ac3.autosvar_apply?.counts.would_apply ?? 0) + (ac3.autosvar_apply?.counts.already_set ?? 0) > 0,
        "k5: autosvar candidates are still genuinely detected in this dry run (not silently empty)",
      );

      // ── (l) dev-request 2026-10-03-opplevagent-lane-bounce-kvittering:
      // the lane remembers bounces a human has already lifted a pause for.
      // Real clock again: alpha + beta were mailed in (e), alpha bounced in
      // (g), all inside the 48h lookback ──────────────────────────────────
      {
        const initExp = require("../database/init-experiences") as typeof import("../database/init-experiences");
        const oldDb = new Database(":memory:");
        oldDb.exec(
          `CREATE TABLE experience_outreach_lane_state (
             id INTEGER PRIMARY KEY CHECK (id = 1), paused INTEGER NOT NULL DEFAULT 0,
             changed_at TEXT, changed_by TEXT, reason TEXT)`,
        );
        oldDb.prepare(`INSERT INTO experience_outreach_lane_state (id, paused, changed_by) VALUES (1, 1, 'old')`).run();
        initExp.initExperiencesSchema(oldDb as any);
        initExp.initExperiencesSchema(oldDb as any);
        assertEq(
          oldDb.prepare(`SELECT paused, changed_by, bounce_ack_max_id FROM experience_outreach_lane_state`).get(),
          { paused: 1, changed_by: "old", bounce_ack_max_id: null },
          "l0: migration adds bounce_ack_max_id to an existing lane table, idempotently, keeping the row",
        );
        oldDb.close();
      }
      const sentBeforeL = sent.length;
      const insBounce = rfbDb.prepare(
        `INSERT INTO email_bounces (email, bounced_at, resend_email_id, bounce_type, reason) VALUES (?, ?, ?, ?, 'test')`,
      );
      const alphaBounceId = (
        rfbDb.prepare(`SELECT MAX(id) AS id FROM email_bounces WHERE email = 'post@alpha-sideri.no'`).get() as { id: number }
      ).id;
      assertEq(getGardssalgOutreachLaneState(expDb).bounce_ack_max_id, alphaBounceId, "l1: (g)'s auto-pause recorded the bounce it acted on");
      assertEq(
        findGardssalgOutreachRecentBounces(expDb, rfbDb, new Date(), null).map((b) => [b.bounce_id, b.recipient_email]),
        [[alphaBounceId, "post@alpha-sideri.no"]],
        "l2: without the ack the (g) bounce is still inside the 48h lookback",
      );
      const lDry1 = await runGardssalgOutreachDaily({ apply: false, trigger: "manual" });
      assertEq(
        [lDry1.skipped_reason === "bounce_or_complaint_recent", lDry1.recent_bounces],
        [false, []],
        "l3 (AC1): pause lifted in (i) -> the SAME bounce does not trip Guard 3 again",
      );

      // The 2026-10-03 case: the ROUTINE (not Guard 3) paused on a bounce, so
      // no ack existed; Daniel lifts it.
      const betaBounceId = Number(insBounce.run("post@beta-bryggeri.no", new Date().toISOString(), "em-l-beta-1", "hard").lastInsertRowid);
      const lPause = await callRoute(opplevelserRouter, {
        method: "POST", headers: auth, body: { paused: true, by: "opplevagent-outreach", reason: "bounce on beta" },
      });
      assertEq([lPause.body.paused, lPause.body.bounce_ack_max_id], [true, alphaBounceId], "l4: a pause set by hand/routine writes no ack");
      assertEq(lPause.body.acknowledged_bounces, undefined, "l5: a pause response carries no acknowledged_bounces");
      const lLift = await callRoute(opplevelserRouter, { method: "POST", headers: auth, body: { paused: false, by: "daniel" } });
      assertEq(
        [lLift.status, lLift.body.paused, lLift.body.changed_by, lLift.body.bounce_ack_max_id],
        [200, false, "daniel", betaBounceId],
        "l6: lifting the pause acknowledges the highest bounce id among the lane's recent recipients",
      );
      assertEq(
        (lLift.body.acknowledged_bounces as any[]).map((b) => [b.bounce_id, b.recipient_email]).sort((a, b) => a[0] - b[0]),
        [[alphaBounceId, "post@alpha-sideri.no"], [betaBounceId, "post@beta-bryggeri.no"]],
        "l7: the lift response lists the bounces it acknowledged",
      );
      const lDry2 = await runGardssalgOutreachDaily({ apply: false, trigger: "manual" });
      assertEq(
        [lDry2.skipped_reason === "bounce_or_complaint_recent", lDry2.recent_bounces],
        [false, []],
        "l8 (AC2): a dry run right after the lift reports no bounce that was known at the lift",
      );
      const lApply = await runGardssalgOutreachDaily({ apply: true, trigger: "manual" });
      assertEq(
        [lApply.skipped_reason === "bounce_or_complaint_recent", lApply.auto_paused, getGardssalgOutreachLaneState(expDb).paused],
        [false, false, false],
        "l9 (AC1): a real run after the lift does not re-pause on the same bounce",
      );

      // A NEW bounce after the lift still pauses — and a paused:false on a lane
      // that is not paused must not silence it.
      const betaComplaintId = Number(
        insBounce.run("post@beta-bryggeri.no", new Date().toISOString(), "em-l-beta-2", "complaint").lastInsertRowid,
      );
      const lNoop = await callRoute(opplevelserRouter, { method: "POST", headers: auth, body: { paused: false, by: "some-routine" } });
      assertEq(
        [lNoop.body.bounce_ack_max_id, lNoop.body.acknowledged_bounces],
        [betaBounceId, []],
        "l10: paused:false on a lane that is not paused acknowledges nothing",
      );
      const lNew = await runGardssalgOutreachDaily({ apply: true, trigger: "manual" });
      assertEq(
        [lNew.skipped_reason, lNew.auto_paused, lNew.recent_bounces.map((b) => [b.bounce_id, b.recipient_email])],
        ["bounce_or_complaint_recent", true, [[betaComplaintId, "post@beta-bryggeri.no"]]],
        "l11 (AC1): a NEW complaint after the lift auto-pauses, naming only the new bounce",
      );
      assertEq(getGardssalgOutreachLaneState(expDb).bounce_ack_max_id, betaComplaintId, "l12: …and the auto-pause acknowledges it");
      assertEq(sent.length, sentBeforeL, "l13: nothing was e-mailed anywhere in (l)");

      // ── (m) the 08:00Z tick persists "ran today": a deploy/restart later in
      // the window does not run the job a second time that day ───────────
      {
        const stateKey = opplevelserMod.GARDSSALG_OUTREACH_DAILY_JOB_STATE_KEY;
        const stamp = () =>
          (rfbDb.prepare(`SELECT last_completed_at FROM boot_job_state WHERE job = ?`).get(stateKey) as { last_completed_at: string } | undefined)
            ?.last_completed_at ?? null;
        const runsBefore = runsFor().length;
        const early = await tickGardssalgOutreachDaily({ now: new Date("2026-11-03T07:59:00Z"), lastRunAt: null });
        assertEq([early.report, stamp()], [null, null], "m1: 07:59Z -> outside the window, nothing run, nothing stamped");
        const first = await tickGardssalgOutreachDaily({ now: new Date("2026-11-03T08:09:00Z"), lastRunAt: null });
        assertEq(
          [first.report?.trigger, first.report?.envelope_recorded, first.lastRunAt?.toISOString(), stamp()],
          ["cron", true, "2026-11-03T08:09:00.000Z", "2026-11-03T08:09:00.000Z"],
          "m2: no run yet today -> the tick runs the job and persists the stamp",
        );
        const restarted = await tickGardssalgOutreachDaily({ now: new Date("2026-11-03T08:52:00Z"), lastRunAt: null });
        assertEq(
          [restarted.report, restarted.lastRunAt?.toISOString(), runsFor().length],
          [null, "2026-11-03T08:09:00.000Z", runsBefore + 1],
          "m3: restart at 08:52Z (memory empty) after the 08:09Z run -> skipped, no second envelope",
        );
        const wednesday = await tickGardssalgOutreachDaily({ now: new Date("2026-11-04T08:05:00Z"), lastRunAt: null });
        assertEq([wednesday.report, stamp()], [null, "2026-11-03T08:09:00.000Z"], "m4a: Wednesday 08:05Z -> not a send day, nothing run, stamp unchanged");
        const nextDay = await tickGardssalgOutreachDaily({ now: new Date("2026-11-05T08:05:00Z"), lastRunAt: null });
        assertEq([nextDay.report !== null, stamp()], [true, "2026-11-05T08:05:00.000Z"], "m4: Thursday 08:05Z -> runs again");
        const indexSrc = require("fs").readFileSync(require("path").join(__dirname, "..", "index.ts"), "utf8") as string;
        assertTrue(
          indexSrc.includes("tickGardssalgOutreachDaily({ now, lastRunAt: lastGardssalgOutreachRunAt })"),
          "m5: the 08:00Z tick in index.ts goes through tickGardssalgOutreachDaily",
        );
      }

      // ── (n) dev-request 2026-10-10-gardssalg-outreach-bounce-sjekk-kun-for-sending:
      // Guard 3 re-checks between every send, so a bounce that lands MID-batch
      // stops the rest of the SAME run. Real clock; cap raised so budget is no
      // limit; the lane is still paused + acked (betaComplaintId) from (l) ──
      {
        process.env.DAILY_PREP_MAX_CANDIDATES = "20";
        const mkN = (id: string, n: number): string => {
          const email = `post@${id}.no`;
          insertProvider.run({
            id: `prov-${id}`, navn: id, org_nr: `30000000${n}`, kommune: "Voss", producer_type: "sideri",
            epost: email, hjemmeside: `https://${id}.no`, about_text: REALISTIC_ABOUT_TEXT, products: "Sider",
            slug: id, field_provenance: withBrregEmail(VERIFIED_PROVENANCE, email, `30000000${n}`),
          });
          return email;
        };
        setGardssalgOutreachLanePaused(expDb, { paused: false, by: "test-suite", reason: null });
        const ackBeforeN = getGardssalgOutreachLaneState(expDb).bounce_ack_max_id;
        // n1 (+ acked case): no new bounce -> every candidate sent; the acked
        // (l) bounces inside the 48h lookback do NOT re-trip the mid-batch check.
        mkN("nord-sideri", 1); mkN("sor-sideri", 2); mkN("ost-sideri", 3);
        const sentBeforeN1 = sent.length;
        const n1 = await runGardssalgOutreachDaily({ apply: true, trigger: "manual" });
        assertEq([n1.summary.sent, n1.summary.skipped, n1.auto_paused, n1.recent_bounces], [3, 0, false, []], "n1: no new bounce -> all 3 sent, not paused");
        assertEq(sent.length - sentBeforeN1, 3, "n2: three mails left the transporter");
        assertEq(getGardssalgOutreachLaneState(expDb).paused, false, "n3: acked (l) bounces do not re-trip the mid-batch check");
        assertEq(getGardssalgOutreachLaneState(expDb).bounce_ack_max_id, ackBeforeN, "n4: ack unchanged by a clean run");

        // n5+: a hard bounce on the FIRST recipient arrives right after it is sent.
        mkN("vest-sideri", 4); mkN("midt-sideri", 5); mkN("fjell-sideri", 6);
        const realSendMail = emailSvc.transporter.sendMail;
        let nCalls = 0;
        let nBounceId = 0;
        emailSvc.transporter = {
          sendMail: async (mailOptions: Record<string, any>) => {
            const r = await realSendMail(mailOptions);
            nCalls += 1;
            if (nCalls === 1) {
              nBounceId = Number(
                rfbDb
                  .prepare(`INSERT INTO email_bounces (email, bounced_at, bounce_type, reason) VALUES (?, ?, 'hard', 'test')`)
                  .run(String(mailOptions.to), new Date().toISOString()).lastInsertRowid,
              );
            }
            return r;
          },
        };
        const sentBeforeN2 = sent.length;
        const n2 = await runGardssalgOutreachDaily({ apply: true, trigger: "manual" });
        emailSvc.transporter = { sendMail: realSendMail };
        assertEq(nCalls, 1, "n5: only the first send happened before the mid-batch bounce stopped the run");
        assertEq(sent.length - sentBeforeN2, 1, "n6: exactly one mail left the transporter");
        assertEq([n2.summary.sent, n2.summary.skipped], [1, 2], "n7: 1 sent, remaining 2 skipped");
        assertEq(
          n2.results.filter((r) => r.status === "skipped").map((r) => r.reason),
          ["not_attempted_after_bounce_recheck", "not_attempted_after_bounce_recheck"],
          "n8: skipped rows carry the mid-batch bounce reason",
        );
        assertEq([n2.auto_paused, n2.skipped_reason], [true, null], "n9: report says auto_paused, run itself not a Guard-3 skip");
        assertEq(n2.recent_bounces.map((b) => b.bounce_id), [nBounceId], "n10: report names the mid-batch bounce");
        const laneN = getGardssalgOutreachLaneState(expDb);
        assertEq([laneN.paused, laneN.changed_by, laneN.bounce_ack_max_id], [true, GARDSSALG_OUTREACH_DAILY_AGENT, nBounceId], "n11: lane paused as Guard 3 does, bounce acked");
        const nRun = runsFor().filter((r) => r.run_id === n2.run_id)[0];
        assertTrue(
          !!nRun && nRun.notes.includes("AUTO-PAUSED") && nRun.notes.includes("mid_batch_bounce_skipped=2"),
          "n12: envelope notes carry AUTO-PAUSED + mid_batch_bounce_skipped",
        );
        // Next run stays paused (a human lifts it).
        const n3 = await runGardssalgOutreachDaily({ apply: true, trigger: "manual" });
        assertEq(n3.skipped_reason, "paused", "n13: next run is paused until a human lifts it");
        delete process.env.DAILY_PREP_MAX_CANDIDATES;
      }

      // ── (o) dev-request 2026-11-26-innsyn-i-levering-dmarc-leveringsstatus-og-
      // kontrollkopier, point 3 (AK3/AK4): seed copies. With OUTREACH_SEED_RECIPIENTS
      // set, a real run sends ONE copy of its first real mail to each seed address —
      // same From/Reply-To/subject/text/headers — and the copies touch no send log,
      // CRM row, daily cap, cooldown or measurement. Without it: no copies, report
      // and envelope exactly as before. The pilot-send route does the same. ──
      {
        const prevSeeds = process.env.OUTREACH_SEED_RECIPIENTS;
        const prevUnsub = process.env.OUTREACH_UNSUBSCRIBE_ENABLED;
        process.env.DAILY_PREP_MAX_CANDIDATES = "20";
        process.env.OUTREACH_UNSUBSCRIBE_ENABLED = "1";
        const avmeld = require("../services/avmeld-service") as typeof import("../services/avmeld-service");
        const SEED_A = "seed.one@kontroll-test.example";
        const SEED_B = "seed-two@kontroll-test.example";
        let oSeq = 0;
        const mkO = (id: string): string => {
          oSeq += 1;
          const email = `post@${id}.no`;
          insertProvider.run({
            id: `prov-${id}`, navn: `Gård ${id}`, org_nr: `40000000${oSeq}`, kommune: "Voss", producer_type: "sideri",
            epost: email, hjemmeside: `https://${id}.no`, about_text: REALISTIC_ABOUT_TEXT, products: "Sider",
            slug: id, field_provenance: withBrregEmail(VERIFIED_PROVENANCE, email, `40000000${oSeq}`),
          });
          return email;
        };
        const tableCount = (t: string) => (rfbDb.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get() as { n: number }).n;
        const seedRowsAnywhere = () =>
          (expDb
            .prepare(`SELECT COUNT(*) AS n FROM experience_outreach_sent_log WHERE LOWER(recipient_email) LIKE '%kontroll-test.example%'`)
            .get() as { n: number }).n +
          (rfbDb.prepare(`SELECT COUNT(*) AS n FROM crm_contacts WHERE LOWER(email) LIKE '%kontroll-test.example%'`).get() as { n: number }).n +
          (rfbDb.prepare(`SELECT COUNT(*) AS n FROM crm_messages WHERE to_emails LIKE '%kontroll-test.example%'`).get() as { n: number }).n +
          (rfbDb.prepare(`SELECT COUNT(*) AS n FROM email_bounces WHERE LOWER(email) LIKE '%kontroll-test.example%'`).get() as { n: number }).n;
        const claimsOf = (runId: string) =>
          JSON.parse(runsFor().filter((r) => r.run_id === runId)[0]?.claims ?? "[]") as Array<{ type: string; value: number; meta?: Record<string, any> }>;
        const headersWithoutUnsub = (h: Record<string, string> | undefined) => {
          const { ["List-Unsubscribe"]: _a, ["List-Unsubscribe-Post"]: _b, ...rest } = h ?? {};
          return rest;
        };
        const tokenEmail = (headerValue: string | undefined) => {
          const m = /\/avmeld\/([^>]+)>$/.exec(headerValue ?? "");
          return m ? avmeld.verifyUnsubscribeToken(m[1])?.email ?? null : null;
        };
        // Earlier sections spent today's cap (clamped to 10): move their sent_log
        // rows one day back (still inside the cooldown, so nobody is re-sent).
        const shiftSentLogBack = () => expDb.prepare(`UPDATE experience_outreach_sent_log SET sent_at = datetime(replace(substr(sent_at, 1, 19), 'T', ' '), '-1 day')`).run();
        setGardssalgOutreachLanePaused(expDb, { paused: false, by: "test-suite", reason: null });

        try {
          // Drain what (n) left eligible, so each run below has only its own producers.
          delete process.env.OUTREACH_SEED_RECIPIENTS;
          shiftSentLogBack();
          await runGardssalgOutreachDaily({ apply: true, trigger: "manual" });
          shiftSentLogBack();
          // o1-o4 (AK4): no secret → no copies; report and envelope carry no seed field.
          delete process.env.OUTREACH_SEED_RECIPIENTS;
          mkO("o-uten-a");
          const before0 = sent.length;
          const o0 = await runGardssalgOutreachDaily({ apply: true, trigger: "manual" });
          assertEq([o0.summary.sent, sent.length - before0], [1, 1], "o1 (AK4): no secret -> only the real mail left the transporter");
          assertEq(
            ["seed_copies_sent" in o0, "seed_copies_failed" in o0],
            [false, false],
            "o2 (AK4): no secret -> report has no seed field (unchanged shape)",
          );
          assertTrue(
            claimsOf(o0.run_id).every((c) => c.meta?.kind !== "outreach_seed_copies_sent"),
            "o3 (AK4): no secret -> envelope claims unchanged (no seed claim)",
          );
          process.env.OUTREACH_SEED_RECIPIENTS = "  ,ikke-en-adresse, ";
          mkO("o-uten-b");
          const beforeInvalid = sent.length;
          const oInvalid = await runGardssalgOutreachDaily({ apply: true, trigger: "manual" });
          assertEq(
            [oInvalid.summary.sent, sent.length - beforeInvalid, "seed_copies_sent" in oInvalid],
            [1, 1, false],
            "o4 (AK4): a secret with no valid address behaves as no secret",
          );

          // o5-o20 (AK3): two seed addresses (plus junk and a case-duplicate).
          process.env.OUTREACH_SEED_RECIPIENTS = ` Seed.One@Kontroll-Test.example ,ugyldig,${SEED_B}, seed.one@kontroll-test.example`;
          shiftSentLogBack();
          const realA = mkO("o-med-a");
          const realB = mkO("o-med-b");
          const dryBefore = await runGardssalgOutreachDaily({ apply: false, trigger: "manual" });
          const beforeSent = sent.length;
          const sentLogBefore = sentLogCount();
          const contactsBefore = tableCount("crm_contacts");
          const messagesBefore = tableCount("crm_messages");
          const o1 = await runGardssalgOutreachDaily({ apply: true, trigger: "manual" });
          const wire = sent.slice(beforeSent);
          assertEq(dryBefore.results.length, 2, "o5: dry run with seeds set lists only the two producers");
          assertEq([o1.summary.sent, o1.summary.error], [2, 0], "o6 (AK3): both real mails sent");
          assertEq(wire.length, 4, "o7 (AK3): 2 real mails + 2 seed copies left the transporter");
          assertEq(wire.slice(0, 2).map((m) => String(m.to)), [realA, realB], "o8: the real mails went first, to the producers");
          assertEq(wire.slice(2).map((m) => String(m.to)), [SEED_A, SEED_B], "o9 (AK3): one copy per seed address (trimmed, lowercased, deduped, junk dropped)");
          const model = wire[0];
          // dev-request 2026-12-05-utsending-havner-i-soppelpost-hos-microsoft: the real mail
          // carries no X-Lokal-Agent (S2) and keeps base64 (S1 withdrawn); o10/o11 below
          // show the copies mirror it.
          assertEq([model.textEncoding, "X-Lokal-Agent" in (model.headers ?? {})], ["base64", false], "o9b: real gårdssalg mail is base64 without X-Lokal-Agent");
          for (const [i, copy] of wire.slice(2).entries()) {
            assertEq(
              [copy.from, copy.replyTo, copy.subject, copy.text, copy.html, copy.textEncoding],
              [model.from, model.replyTo, model.subject, model.text, model.html, model.textEncoding],
              `o10.${i} (AK3): copy has the first real mail's From/Reply-To/subject/text/(no) HTML`,
            );
            assertEq(headersWithoutUnsub(copy.headers), headersWithoutUnsub(model.headers), `o11.${i} (AK3): copy carries the same headers`);
            assertEq(
              [copy.headers?.["List-Unsubscribe-Post"], tokenEmail(copy.headers?.["List-Unsubscribe"])],
              [model.headers?.["List-Unsubscribe-Post"], String(copy.to)],
              `o12.${i}: List-Unsubscribe is present like the real mail's, but signed for the seed address (never a producer)`,
            );
            assertTrue(!/\[TEST\]|test/i.test(String(copy.subject)), `o13.${i}: no test marking in the copy's subject`);
          }
          assertEq(tokenEmail(model.headers?.["List-Unsubscribe"]), realA, "o14: the real mail's own token is unchanged (producer's address)");
          assertEq([o1.seed_copies_sent, o1.seed_copies_failed], [2, 0], "o15 (AK3): report counts the copies");
          const o1Claims = claimsOf(o1.run_id);
          const seedClaim = o1Claims.find((c) => c.meta?.kind === "outreach_seed_copies_sent");
          assertEq([seedClaim?.value, seedClaim?.meta?.failed], [2, 0], "o16 (AK3): envelope claims carry the count");
          assertEq(seedClaim?.meta?.metric, true, "o16b: outreach_seed_copies_sent carries meta.metric === true (no platform-verifier §4 probe)");
          assertTrue(!JSON.stringify(o1Claims).includes("kontroll-test.example") && !JSON.stringify(o1).includes("kontroll-test.example"), "o17: no seed address in claims or report");
          assertEq(o1Claims[0].value, 2, "o18 (AK3): emails_sent counts only the real mails");
          assertEq(o1.sent_by_round, { "1": 2 }, "o19 (AK3): measurement (sent_by_round) counts only the real mails");
          assertEq(
            [sentLogCount() - sentLogBefore, tableCount("crm_contacts") - contactsBefore, tableCount("crm_messages") - messagesBefore, seedRowsAnywhere()],
            [2, 2, 2, 0],
            "o20 (AK3): send log, CRM contacts and CRM messages grow only by the real mails; no seed address anywhere",
          );
          const dryAfter = await runGardssalgOutreachDaily({ apply: false, trigger: "manual" });
          assertEq(dryAfter.sent_today_before - dryBefore.sent_today_before, 2, "o21 (AK3): daily cap consumed only by the 2 real mails");
          assertEq(sent.length - beforeSent, 4, "o22: a dry run with seeds set sends no copy");

          // o23-o25: a run with no real send sends no copy; a failing copy never fails the run.
          const beforeNone = sent.length;
          const oNone = await runGardssalgOutreachDaily({ apply: true, trigger: "manual" });
          assertEq([oNone.skipped_reason, sent.length - beforeNone], ["no_candidates", 0], "o23: nothing real sent -> no copy");
          mkO("o-feil");
          const okSendMail = emailSvc.transporter.sendMail;
          emailSvc.transporter = {
            sendMail: async (mo: Record<string, any>) => {
              if (String(mo.to).includes("kontroll-test.example")) throw new Error(`smtp refused ${String(mo.to)}`);
              return okSendMail(mo);
            },
          };
          const oFail = await runGardssalgOutreachDaily({ apply: true, trigger: "manual" });
          emailSvc.transporter = { sendMail: okSendMail };
          assertEq(
            [oFail.summary.sent, oFail.summary.error, oFail.seed_copies_sent, oFail.seed_copies_failed, runsFor().find((r) => r.run_id === oFail.run_id)?.status],
            [1, 0, 0, 2, "completed"],
            "o24: failing copies are counted, the real run is unaffected",
          );

          // o25-o27: the pilot-send route sends the same copies (key only when seeds are set).
          mkO("o-pilot");
          const beforePilot = sent.length;
          const pilot = await callRoute(opplevelserRouter, {
            method: "POST",
            url: "/admin/gardssalg-outreach-pilot-send",
            headers: auth,
            body: { provider_ids: ["prov-o-pilot"], apply: true },
          });
          const pilotWire = sent.slice(beforePilot);
          assertEq(
            [pilot.status, pilot.body.summary?.sent, pilot.body.seed_copies_sent, pilotWire.map((m) => String(m.to))],
            [200, 1, 2, ["post@o-pilot.no", SEED_A, SEED_B]],
            "o25: pilot-send apply -> real mail + one copy per seed address",
          );
          assertEq(
            [pilotWire[1].subject, pilotWire[1].text, pilotWire[1].from, pilotWire[1].replyTo],
            [pilotWire[0].subject, pilotWire[0].text, pilotWire[0].from, pilotWire[0].replyTo],
            "o26: pilot-send copy is identical to its real mail",
          );
          delete process.env.OUTREACH_SEED_RECIPIENTS;
          mkO("o-pilot-uten");
          const beforePilot2 = sent.length;
          const pilot2 = await callRoute(opplevelserRouter, {
            method: "POST",
            url: "/admin/gardssalg-outreach-pilot-send",
            headers: auth,
            body: { provider_ids: ["prov-o-pilot-uten"], apply: true },
          });
          assertEq(
            [pilot2.body.summary?.sent, sent.length - beforePilot2, "seed_copies_sent" in pilot2.body],
            [1, 1, false],
            "o27 (AK4): pilot-send without the secret -> no copy, response unchanged",
          );

          // o28: an apply run with the DNS pre-check on records gardssalg_outreach_dns_hold,
          // marked as a metric (dev-request 2026-11-29-verifier-krav-uten-probe-merkes-metrikk slice 2b).
          {
            const dnsHoldSvc = require("../services/outreach-dns-hold") as typeof import("../services/outreach-dns-hold");
            const prevDnsFlag = process.env.OUTREACH_DNS_PRECHECK_ENABLED;
            process.env.OUTREACH_DNS_PRECHECK_ENABLED = "1";
            const noData = () => Promise.reject(Object.assign(new Error("ENODATA"), { code: "ENODATA" }));
            dnsHoldSvc.__setOutreachDnsResolverForTesting({
              resolveMx: (h: string) => (h === "o-dns-dead.no" ? noData() : Promise.resolve([{ exchange: `mx.${h}`, priority: 10 }])),
              resolve4: (h: string) => (h === "o-dns-dead.no" ? noData() : Promise.resolve(["192.0.2.1"])),
              resolve6: () => noData(),
            });
            try {
              shiftSentLogBack();
              mkO("o-dns-dead");
              mkO("o-dns-live");
              const oDns = await runGardssalgOutreachDaily({ apply: true, trigger: "manual" });
              const dnsClaims = claimsOf(oDns.run_id);
              const dnsClaim = dnsClaims.find((c) => c.meta?.kind === "gardssalg_outreach_dns_hold");
              assertEq(
                [oDns.summary.sent, dnsClaim?.value, dnsClaim?.meta?.metric, dnsClaims[0]?.type, dnsClaims[0]?.meta?.metric],
                [1, 1, true, "emails_sent", undefined],
                "o28: DNS hold claim recorded with meta.metric === true; emails_sent stays unmarked",
              );
            } finally {
              dnsHoldSvc.__setOutreachDnsResolverForTesting(null);
              if (prevDnsFlag === undefined) delete process.env.OUTREACH_DNS_PRECHECK_ENABLED;
              else process.env.OUTREACH_DNS_PRECHECK_ENABLED = prevDnsFlag;
            }
          }
        } finally {
          if (prevSeeds === undefined) delete process.env.OUTREACH_SEED_RECIPIENTS;
          else process.env.OUTREACH_SEED_RECIPIENTS = prevSeeds;
          if (prevUnsub === undefined) delete process.env.OUTREACH_UNSUBSCRIBE_ENABLED;
          else process.env.OUTREACH_UNSUBSCRIBE_ENABLED = prevUnsub;
          delete process.env.DAILY_PREP_MAX_CANDIDATES;
        }
      }
    } catch (err) {
      failed++;
      failures.push(`✗ harness error: ${err instanceof Error ? err.stack || err.message : String(err)}`);
      if (log) console.log(`  ✗ harness error: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      if (emailSvc) {
        emailSvc.isConfigured = origConfigured;
        emailSvc.transporter = origTransporter;
      }
      try {
        const initMod = require("../database/init") as typeof import("../database/init");
        initMod.__setDbForTesting(prevRfbDb);
      } catch {
        // ignore
      }
      if (prevExperiencesDbPath === undefined) delete process.env.EXPERIENCES_DB_PATH;
      else process.env.EXPERIENCES_DB_PATH = prevExperiencesDbPath;
      if (prevAdminKey === undefined) delete process.env.ADMIN_KEY;
      else process.env.ADMIN_KEY = prevAdminKey;
      if (prevCooldownDays === undefined) delete process.env.OUTREACH_COOLDOWN_DAYS;
      else process.env.OUTREACH_COOLDOWN_DAYS = prevCooldownDays;
      if (prevMaxCandidates === undefined) delete process.env.DAILY_PREP_MAX_CANDIDATES;
      else process.env.DAILY_PREP_MAX_CANDIDATES = prevMaxCandidates;
      if (prevDisabled === undefined) delete process.env.GARDSSALG_OUTREACH_DAILY_DISABLED;
      else process.env.GARDSSALG_OUTREACH_DAILY_DISABLED = prevDisabled;
      if (prevAnthropicKey === undefined) delete process.env.ANTHROPIC_API_KEY;
      else process.env.ANTHROPIC_API_KEY = prevAnthropicKey;
      restoreModuleCache();
    }
    return { passed, failed, failures };
  })();
}
