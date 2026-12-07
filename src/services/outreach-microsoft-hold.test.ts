/**
 * outreach-microsoft-hold.test.ts — dev-request
 * 2026-12-05-utsending-havner-i-soppelpost-hos-microsoft (slookisen/A2A), S6 /
 * AK6: «en mottaker på Microsofts egne domener og en med MX hos Microsoft velges
 * ikke ut og får ingen rad i CRM; en mottaker hos en annen leverandør velges som
 * før; ukjent MX holdes; holdet av gir samme utvalg som før S6.»
 *
 * No real DNS: every lookup goes through the resolver seam.
 *
 *   p1-p4    pure rules (recipient-policy.ts): consumer domains, MX hosts,
 *            classifyMxProvider, microsoftHoldBucket
 *   c1-c10   createMicrosoftHoldCheck: private / m365 / other / mx_unknown,
 *            ENODATA = none; fresh cache reused without lookup; a cache entry
 *            older than 30 days is looked up again; persist:false writes
 *            nothing; an unknown is never cached; summary buckets
 *   l1-l2    lane switch: default on (no row / row written by the pause);
 *            the setter flips only microsoft_hold
 *   r1-r9    RFB daily job (runRfbMarketingDaily): held recipients are not
 *            sent, get no ledger / CRM / sent_log row, counted in two buckets;
 *            dry run writes no cache; hold off = everyone sent as before; a
 *            held recipient is still a candidate afterwards
 *   o1-o10   Opplevagent: daily prep fills the cap past held rows; hold off =
 *            the plain prep's selection; daily run sends only to the
 *            non-Microsoft producers, no CRM / sent_log row for the held ones;
 *            the send function's backstop
 *
 * Standalone:
 *   node node_modules/tsx/dist/cli.mjs src/services/outreach-microsoft-hold.test.ts
 */

import Database from "better-sqlite3";
import { useApproveAllAboutJudges } from "../../tests/helpers/hcr-about-judges";
import type { MxResolverSeam } from "./outreach-microsoft-hold";

export interface TestSummary {
  passed: number;
  failed: number;
  failures: string[];
}

const GOOD_ABOUT =
  "Vi driver en liten gård i Valdres med sau og bier, og selger lammekjøtt, honning og ull direkte fra gården hele året.";
const REALISTIC_ABOUT_TEXT =
  "Vi driver et lite gårdsbruk og lager drikke av råvarer fra vår egen gård. " +
  "Produktene selges direkte fra gårdsutsalget til besøkende gjennom hele sesongen.";
const VERIFIED_PROVENANCE = {
  hjemmeside_verification: { verified: true, classification: "verified", checked_at: "2026-09-01T00:00:00.000Z" },
};

const ENV_KEYS = [
  "RFB_MARKETING_PLATFORM_ENABLED",
  "RFB_MARKETING_DAILY_CAP",
  "RFB_THIN_PROFILE_TEXT_ENABLED",
  "OUTREACH_MAX_PER_DAY",
  "OUTREACH_COOLDOWN_DAYS",
  "OUTREACH_PAUSED",
  "RFB_OUTREACH_SIBLING_DOMAIN_HOLD_ENABLED",
  "OUTREACH_SEED_RECIPIENTS",
  "OUTREACH_DNS_PRECHECK_ENABLED",
  "EXPERIENCES_DB_PATH",
  "DAILY_PREP_MAX_CANDIDATES",
  "GARDSSALG_OUTREACH_DAILY_DISABLED",
  "ANTHROPIC_API_KEY",
  "EMAIL_FORCE_DRY_RUN",
] as const;

function dnsErr(code: string): Error {
  return Object.assign(new Error(code), { code });
}

/**
 * Fake MX. Per domain: "ms" (MX at Exchange Online), "ms_new" (*.mx.microsoft),
 * "other" (Google), "nodata" (ENODATA), "servfail", "timeout", "hang".
 * Unknown domains: "other". Counts every call per domain.
 */
function fakeMx(table: Record<string, string>): MxResolverSeam & { calls: Record<string, number> } {
  const calls: Record<string, number> = {};
  return {
    calls,
    resolveMx(h: string) {
      calls[h] = (calls[h] ?? 0) + 1;
      const k = table[h] ?? "other";
      if (k === "ms") return Promise.resolve([{ exchange: `${h.replace(/\./g, "-")}.mail.protection.outlook.com`, priority: 0 }]);
      if (k === "ms_new") return Promise.resolve([{ exchange: `${h.replace(/\./g, "-")}.f-v1.mx.microsoft`, priority: 0 }]);
      if (k === "nodata") return Promise.reject(dnsErr("ENODATA"));
      if (k === "servfail") return Promise.reject(dnsErr("ESERVFAIL"));
      if (k === "timeout") return Promise.reject(dnsErr("ETIMEOUT"));
      if (k === "hang") return new Promise<never>(() => undefined);
      return Promise.resolve([{ exchange: "aspmx.l.google.com", priority: 1 }]);
    },
  };
}

export async function runOutreachMicrosoftHoldTests(opts: { log?: boolean } = {}): Promise<TestSummary> {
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

  const policy = require("./recipient-policy") as typeof import("./recipient-policy");
  const hold = require("./outreach-microsoft-hold") as typeof import("./outreach-microsoft-hold");
  const initMod = require("../database/init") as typeof import("../database/init");
  const prevEnv: Record<string, string | undefined> = {};
  for (const k of ENV_KEYS) prevEnv[k] = process.env[k];
  function setEnv(values: Partial<Record<(typeof ENV_KEYS)[number], string>>): void {
    for (const k of ENV_KEYS) delete process.env[k];
    for (const [k, v] of Object.entries(values)) if (v !== undefined) process.env[k] = v;
  }
  // The suite-wide hermetic resolver (tests/test.ts) — put back at the end.
  const suiteResolver = hold.__setOutreachMxResolverForTesting(null);

  // ── pure rules ────────────────────────────────────────────────────────────
  try {
    assertEq(
      ["hotmail.com", "Hotmail.NO", "hotmail.co.uk", "outlook.com", "outlook.no", "live.no", "live.com", "live.co.uk", "outlook.com.au", "msn.com", "windowslive.com"].map(
        policy.isMicrosoftConsumerDomain,
      ),
      Array(11).fill(true),
      "p1: Microsoft consumer domains (hotmail.*, outlook.*, live.*, msn.com, windowslive.com) are recognised",
    );
    assertEq(
      ["gmail.com", "live.gard.no", "liveevents.no", "outlook-gard.no", "gard-hotmail.no", "online.no", "", "msn.com.example.no"].map(
        policy.isMicrosoftConsumerDomain,
      ),
      Array(8).fill(false),
      "p2: other domains (incl. look-alikes and subdomains of somebody else's domain) are not",
    );
    assertEq(
      [
        policy.classifyMxProvider([{ exchange: "gard-no.mail.protection.outlook.com" }]),
        policy.classifyMxProvider([{ exchange: "hotmail-com.olc.protection.outlook.com." }]),
        policy.classifyMxProvider(["gard-no.f-v1.mx.microsoft"]),
        policy.classifyMxProvider([{ exchange: "aspmx.l.google.com" }, { exchange: "gard-no.mail.protection.outlook.com" }]),
        policy.classifyMxProvider([{ exchange: "aspmx.l.google.com" }]),
        policy.classifyMxProvider([{ exchange: "mx1.proofpoint.com" }]),
        policy.classifyMxProvider([]),
        policy.classifyMxProvider([{ exchange: "." }]),
      ],
      ["microsoft", "microsoft", "microsoft", "microsoft", "other", "other", "none", "none"],
      "p3: MX classification — Exchange Online / Outlook.com / mx.microsoft → microsoft; a filter in front (Proofpoint) is NOT caught (known limitation)",
    );
    assertEq(
      [
        policy.microsoftHoldBucket("post@hotmail.com", null),
        policy.microsoftHoldBucket("post@gard.no", "microsoft"),
        policy.microsoftHoldBucket("post@gard.no", "other"),
        policy.microsoftHoldBucket("post@gard.no", "none"),
        policy.microsoftHoldBucket("post@gard.no", "unknown"),
        policy.microsoftHoldBucket("post@gard.no", null),
        policy.microsoftHoldBucket("ikke-en-adresse", "microsoft"),
      ],
      ["private", "m365", null, null, "mx_unknown", "mx_unknown", null],
      "p4: hold decision — private / m365 / pass / pass / mx_unknown / not-looked-up = mx_unknown / malformed left to the policy",
    );
  } catch (err) {
    failed++;
    failures.push(`outreach-microsoft-hold (pure): unexpected error: ${err instanceof Error ? err.stack || err.message : String(err)}`);
  }

  // ── the checker + the 30-day cache ────────────────────────────────────────
  try {
    const db = new Database(":memory:");
    initMod.__initSchemaForTesting(db as any);
    const now = new Date("2026-12-06T08:00:00.000Z");
    const res = fakeMx({ "m365-gard.no": "ms", "nyms-gard.no": "ms_new", "slow-gard.no": "servfail", "hung-gard.no": "hang", "nomx-gard.no": "nodata" });
    const c = hold.createMicrosoftHoldCheck({ db: db as any, persist: true, resolver: res, timeoutMs: 30, now: () => now });
    assertEq(await c.check("Ola@Hotmail.com"), { held: true, domain: "hotmail.com", bucket: "private" }, "c1: hotmail.com → held, private");
    assertEq(res.calls["hotmail.com"], undefined, "c1b: a consumer domain needs no MX lookup");
    assertEq(await c.check("post@m365-gard.no"), { held: true, domain: "m365-gard.no", bucket: "m365" }, "c2: MX at Exchange Online → held, m365");
    assertEq((await c.check("post@nyms-gard.no")).held, true, "c2b: MX at *.mx.microsoft → held");
    assertEq(await c.check("post@google-gard.no"), { held: false, domain: "google-gard.no", provider: "other" }, "c3: MX elsewhere → not held");
    assertEq(await c.check("post@slow-gard.no"), { held: true, domain: "slow-gard.no", bucket: "mx_unknown" }, "c4: SERVFAIL → held, mx_unknown (on purpose)");
    const t0 = Date.now();
    const hung = await c.check("post@hung-gard.no");
    assertEq([hung.held && hung.bucket, Date.now() - t0 < 2000], ["mx_unknown", true], "c4b: a lookup that never answers is cut off and held mx_unknown");
    assertEq(await c.check("post@nomx-gard.no"), { held: false, domain: "nomx-gard.no", provider: "none" }, "c5: no MX (ENODATA) → not Microsoft, not held");
    const cached = db.prepare(`SELECT domain, provider FROM outreach_mx_provider_cache ORDER BY domain`).all();
    assertEq(
      cached,
      [
        { domain: "google-gard.no", provider: "other" },
        { domain: "m365-gard.no", provider: "microsoft" },
        { domain: "nomx-gard.no", provider: "none" },
        { domain: "nyms-gard.no", provider: "microsoft" },
      ],
      "c6: definitive answers are cached (domain, provider); a failed lookup is NOT (retried next run)",
    );
    const callsBefore = res.calls["m365-gard.no"];
    await c.check("annen@m365-gard.no");
    assertEq(res.calls["m365-gard.no"], callsBefore, "c6b: same domain again in the run → no second lookup");

    // Fresh cache entry (10 days) → reused without lookup.
    const db2 = new Database(":memory:");
    initMod.__initSchemaForTesting(db2 as any);
    const ins = db2.prepare(`INSERT INTO outreach_mx_provider_cache (domain, provider, checked_at) VALUES (?, ?, ?)`);
    ins.run("fresh-gard.no", "microsoft", new Date(now.getTime() - 10 * 86400_000).toISOString());
    ins.run("stale-gard.no", "microsoft", new Date(now.getTime() - 31 * 86400_000).toISOString());
    const res2 = fakeMx({});
    const c2 = hold.createMicrosoftHoldCheck({ db: db2 as any, persist: true, resolver: res2, now: () => now });
    const fresh = await c2.check("post@fresh-gard.no");
    assertEq([fresh.held && fresh.bucket, res2.calls["fresh-gard.no"]], ["m365", undefined], "c7: a fresh cached provider (10 days) is reused without lookup");
    const stale = await c2.check("post@stale-gard.no");
    const staleRow = db2.prepare(`SELECT provider, checked_at FROM outreach_mx_provider_cache WHERE domain = 'stale-gard.no'`).get() as any;
    assertEq(
      [stale.held, res2.calls["stale-gard.no"], staleRow.provider, staleRow.checked_at],
      [false, 1, "other", now.toISOString()],
      "c8: an entry older than 30 days is looked up again and the cache row is refreshed",
    );
    // persist:false (dry runs, read-only routes) → reads, never writes.
    const res3 = fakeMx({});
    const c3 = hold.createMicrosoftHoldCheck({ db: db2 as any, persist: false, resolver: res3, now: () => now });
    await c3.check("post@ny-gard.no");
    const nyRow = db2.prepare(`SELECT COUNT(*) AS n FROM outreach_mx_provider_cache WHERE domain = 'ny-gard.no'`).get() as { n: number };
    assertEq([res3.calls["ny-gard.no"], nyRow.n, (await c3.check("x@fresh-gard.no")).held], [1, 0, true], "c9: persist:false looks up but writes no cache row; still reads the cache");

    // prefetch + peek + summary
    const res4 = fakeMx({ "a-ms.no": "ms", "b-slow.no": "timeout" });
    const c4 = hold.createMicrosoftHoldCheck({ db: null, persist: false, resolver: res4 });
    assertEq(c4.peek("post@a-ms.no"), undefined, "c10a: peek before lookup → undefined (needs MX)");
    await c4.prefetch(["post@a-ms.no", "post@b-slow.no", "post@c-other.no", "x@live.no", "post@a-ms.no"]);
    assertEq(res4.calls, { "a-ms.no": 1, "b-slow.no": 1, "c-other.no": 1 }, "c10b: prefetch looks each unknown domain up once, consumer domains not at all");
    for (const [id, e] of [["1", "x@live.no"], ["2", "post@a-ms.no"], ["3", "post@b-slow.no"]] as const) {
      const v = c4.peek(e);
      if (v && v.held) c4.recordHeld(id, v);
    }
    const s = c4.summary();
    assertEq(
      [s.held, s.held_microsoft, s.held_mx_unknown, s.held_rows.map((r) => r.bucket), s.domains_looked_up],
      [3, { private: 1, m365: 1 }, 1, ["private", "m365", "mx_unknown"], 3],
      "c10c: summary counts held_microsoft {private, m365} and held_mx_unknown",
    );
  } catch (err) {
    failed++;
    failures.push(`outreach-microsoft-hold (checker): unexpected error: ${err instanceof Error ? err.stack || err.message : String(err)}`);
  }

  // ── lane switch ────────────────────────────────────────────────
  try {
    const daily = require("./rfb-marketing-daily") as typeof import("./rfb-marketing-daily");
    const db = new Database(":memory:");
    initMod.__initSchemaForTesting(db as any);
    assertEq(daily.getRfbMarketingLaneState(db as any).microsoft_hold, true, "l1: no lane row → microsoft_hold on (default)");
    daily.setRfbMarketingLanePaused(db as any, { paused: true, by: "test", reason: "x" });
    assertEq(daily.getRfbMarketingLaneState(db as any).microsoft_hold, true, "l1b: a lane row written by the pause switch → microsoft_hold still on");
    const st = daily.setRfbMarketingLaneMicrosoftHold(db as any, { on: false, by: "daniel" });
    assertEq(
      [st.microsoft_hold, st.microsoft_hold_changed_by, st.paused, st.changed_by],
      [false, "daniel", true, "test"],
      "l2: switching microsoft_hold off touches only that switch (pause and its audit unchanged)",
    );

  } catch (err) {
    failed++;
    failures.push(`outreach-microsoft-hold (lane): unexpected error: ${err instanceof Error ? err.stack || err.message : String(err)}`);
  }

  // ── RFB daily job ─────────────────────────────────────────────────────────
  {
    const restoreAboutJudges = useApproveAllAboutJudges();
    try {
      (require("../config/vertical-config") as typeof import("../config/vertical-config")).loadConfigsAtBoot();
    } catch {
      // already loaded
    }
    const daily = require("./rfb-marketing-daily") as typeof import("./rfb-marketing-daily");
    const prevDb = initMod.__peekDbForTesting();
    let db: any = null;
    let seq = 0;
    const freshDb = (): void => {
      seq = 0;
      db = new Database(":memory:");
      db.pragma("journal_mode = DELETE");
      db.pragma("foreign_keys = OFF");
      initMod.__setDbForTesting(db);
      initMod.__initSchemaForTesting(db);
      const insA = db.prepare(
        `INSERT INTO agents (id, name, description, provider, contact_email, url, role, api_key)
         VALUES (?, ?, 'filler', 'test', '', 'https://filler-farm.no', 'producer', ?)`,
      );
      const insK = db.prepare(`INSERT INTO agent_knowledge (agent_id, verification_status) VALUES (?, 'pending_verify')`);
      db.transaction(() => {
        for (let i = 0; i < 150; i++) {
          insA.run(`filler-${i}`, `Filler ${i}`, `key-filler-${i}`);
          insK.run(`filler-${i}`);
        }
      })();
    };
    const seed = (id: string, name: string, email: string): void => {
      seq += 1;
      db.prepare(
        `INSERT INTO agents (id, name, description, provider, contact_email, url, role, api_key, categories)
         VALUES (?, ?, 'Gård', 'test', ?, ?, 'producer', ?, '[]')`,
      ).run(id, name, email, `https://${id}.gard-test.no`, `key-${id}`);
      db.prepare(
        `INSERT INTO agent_knowledge
           (agent_id, email, about, products, field_provenance, verification_status, enrichment_status,
            url_last_status, url_last_probed, outreach_eligible_at)
         VALUES (?, ?, ?, ?, '{}', 'verified', 'rich', 200, datetime('now'), ?)`,
      ).run(
        id,
        email,
        GOOD_ABOUT,
        JSON.stringify([
          { name: "Lammeskank fra Valdres", category: "meat", seasonal: false },
          { name: "Lynghonning 250 g", category: "honey", seasonal: false },
        ]),
        `2026-01-01 00:00:${String(seq % 60).padStart(2, "0")}`,
      );
    };
    const makeTransport = () => {
      const calls: Array<Record<string, any>> = [];
      const sendRaw = async (o: any) => {
        calls.push(o);
        return { success: true, messageId: `stub-msg-${calls.length}@mail.rettfrabonden.com` };
      };
      return { calls, sendRaw };
    };
    const healthy = () => ({ red: false, reasons: [] as string[], rss_mb: 100, disk_used_pct: 10 });
    const noNetworkFetch = (async () => {
      throw Object.assign(new Error("network disabled in outreach-microsoft-hold tests"), { name: "TimeoutError" });
    }) as unknown as typeof fetch;
    daily.__setRfbMarketingRefreshFetchForTesting(noNetworkFetch);
    const claimsOf = (): any[] => {
      const row = db
        .prepare(`SELECT claims FROM runs WHERE agent = ? ORDER BY rowid DESC LIMIT 1`)
        .get(daily.RFB_MARKETING_DAILY_AGENT) as { claims: string } | undefined;
      return row ? JSON.parse(row.claims) : [];
    };
    const HELD = ["ola@hotmail.com", "post@m365-farm.no", "post@slow-farm.no"];
    const traces = (email: string): number[] => [
      (db.prepare(`SELECT COUNT(*) AS n FROM rfb_marketing_send_ledger WHERE recipient_email = ?`).get(email) as { n: number }).n,
      (db.prepare(`SELECT COUNT(*) AS n FROM crm_contacts WHERE LOWER(email) = ?`).get(email) as { n: number }).n,
      (db.prepare(`SELECT COUNT(*) AS n FROM crm_messages WHERE to_emails LIKE ?`).get(`%${email}%`) as { n: number }).n,
      (db.prepare(`SELECT COUNT(*) AS n FROM outreach_sent_log WHERE LOWER(recipient_email) = ?`).get(email) as { n: number }).n,
    ];
    const seedAll = (): void => {
      freshDb();
      seed("ms-private", "Privat Gård", "ola@hotmail.com");
      seed("ms-m365", "M365 Gård", "post@m365-farm.no");
      seed("ms-other", "Google Gård", "post@other-farm.no");
      seed("ms-unknown", "Ukjent Gård", "post@slow-farm.no");
    };
    const ENV = { RFB_MARKETING_PLATFORM_ENABLED: "1", RFB_MARKETING_DAILY_CAP: "20" };
    try {
      // Dry run, hold on (default): the preview shows the hold, writes no cache.
      {
        seedAll();
        hold.__setOutreachMxResolverForTesting(fakeMx({ "m365-farm.no": "ms", "slow-farm.no": "servfail" }));
        setEnv(ENV);
        const r = await daily.runRfbMarketingDaily({ apply: false, trigger: "manual", now: new Date(), deps: { healthProbe: healthy } });
        const byId = Object.fromEntries(r.results.map((x) => [x.agent_id, [x.status, x.reason ?? null]]));
        assertEq(
          byId,
          {
            "ms-private": ["skipped", "microsoft_hold:private"],
            "ms-m365": ["skipped", "microsoft_hold:m365"],
            "ms-other": ["would_send", null],
            "ms-unknown": ["skipped", "microsoft_hold:mx_unknown"],
          },
          "r1 (AK6): dry run — private and M365 recipients and unknown MX are held; the other provider would be sent",
        );
        const mh = r.microsoft_hold as any;
        assertEq([mh?.enabled, mh?.held_microsoft, mh?.held_mx_unknown], [true, { private: 1, m365: 1 }, 1], "r2: dry run reports held_microsoft {private, m365} and held_mx_unknown");
        assertEq((db.prepare(`SELECT COUNT(*) AS n FROM outreach_mx_provider_cache`).get() as { n: number }).n, 0, "r3: a dry run writes no MX cache row");
      }
      // Apply, hold on.
      {
        seedAll();
        hold.__setOutreachMxResolverForTesting(fakeMx({ "m365-farm.no": "ms", "slow-farm.no": "servfail" }));
        setEnv(ENV);
        const t = makeTransport();
        const r = await daily.runRfbMarketingDaily({ apply: true, trigger: "manual", now: new Date(), deps: { sendRaw: t.sendRaw, healthProbe: healthy } });
        assertEq(t.calls.map((c) => c.to), ["post@other-farm.no"], "r4 (AK6): only the recipient at another provider reached the transport");
        assertEq(r.results.find((x) => x.agent_id === "ms-other")?.status, "sent", "r5 (AK6): the other provider is sent as before");
        assertEq(HELD.map(traces), [[0, 0, 0, 0], [0, 0, 0, 0], [0, 0, 0, 0]], "r6 (AK6): held recipients get no ledger reservation, no CRM contact/message, no sent_log row");
        const claim = claimsOf().find((c) => c?.meta?.kind === "rfb_marketing_microsoft_hold");
        assertEq(
          [claim?.value, claim?.meta?.held_microsoft, claim?.meta?.held_mx_unknown, claim?.meta?.metric],
          [3, { private: 1, m365: 1 }, 1, true],
          "r7: the run envelope carries rfb_marketing_microsoft_hold with the two buckets",
        );
        const cache = db.prepare(`SELECT domain, provider FROM outreach_mx_provider_cache ORDER BY domain`).all();
        assertEq(
          cache,
          [
            { domain: "m365-farm.no", provider: "microsoft" },
            { domain: "other-farm.no", provider: "other" },
          ],
          "r8: an apply run caches the definitive MX answers (not hotmail, not the failed lookup)",
        );
        // Not used up: with the hold switched off, the same recipients are sent next run.
        daily.setRfbMarketingLaneMicrosoftHold(db, { on: false, by: "test" });
        const t2 = makeTransport();
        await daily.runRfbMarketingDaily({ apply: true, trigger: "manual", now: new Date(), deps: { sendRaw: t2.sendRaw, healthProbe: healthy } });
        assertEq(t2.calls.map((c) => c.to).sort(), [...HELD].sort(), "r9: a held recipient was not used up — still a candidate on a later run");
      }
      // Hold off: same as before S6 (no lookup, everyone sent, no claim).
      {
        seedAll();
        const res = fakeMx({ "m365-farm.no": "ms", "slow-farm.no": "servfail" });
        hold.__setOutreachMxResolverForTesting(res);
        daily.setRfbMarketingLaneMicrosoftHold(db, { on: false, by: "test" });
        setEnv(ENV);
        const dry = await daily.runRfbMarketingDaily({ apply: false, trigger: "manual", now: new Date(), deps: { healthProbe: healthy } });
        assertEq(
          [dry.results.map((x) => [x.agent_id, x.status]).sort(), Object.keys(res.calls).length, dry.microsoft_hold],
          [[["ms-m365", "would_send"], ["ms-other", "would_send"], ["ms-private", "would_send"], ["ms-unknown", "would_send"]], 0, { enabled: false }],
          "r10 (AK6): hold off → the selection is everyone, as before S6, with no MX lookup",
        );
        const t = makeTransport();
        await daily.runRfbMarketingDaily({ apply: true, trigger: "manual", now: new Date(), deps: { sendRaw: t.sendRaw, healthProbe: healthy } });
        assertEq(
          [t.calls.length, claimsOf().some((c) => c?.meta?.kind === "rfb_marketing_microsoft_hold")],
          [4, false],
          "r11: hold off → all four sent, no microsoft_hold claim (envelope as before S6)",
        );
      }
    } catch (err) {
      failed++;
      failures.push(`outreach-microsoft-hold (rfb): unexpected error: ${err instanceof Error ? err.stack || err.message : String(err)}`);
    } finally {
      hold.__setOutreachMxResolverForTesting(null);
      daily.__setRfbMarketingRefreshFetchForTesting(null);
      restoreAboutJudges();
      if (prevDb) initMod.__setDbForTesting(prevDb);
    }
  }

  // ── Opplevagent (gårdssalg lane) ──────────────────────────────────────────
  {
    setEnv({ EXPERIENCES_DB_PATH: ":memory:", OUTREACH_COOLDOWN_DAYS: "60" });
    const cachePaths = [
      require.resolve("../database/db-factory"),
      require.resolve("./email-service"),
      require.resolve("./blocklist-service"),
      require.resolve("./experience-store"),
      require.resolve("../routes/opplevelser"),
    ];
    const restoreModuleCache = (require("../../tests/module-cache") as typeof import("../../tests/module-cache")).swapOutModules(cachePaths);
    const prevRfbDb = initMod.__peekDbForTesting();
    const origWarn = console.warn;
    const origLog = console.log;
    let es: any = null;
    let prevT: unknown = null;
    let prevC: unknown = null;
    try {
      try {
        (require("../config/vertical-config") as typeof import("../config/vertical-config")).loadConfigsAtBoot();
      } catch {
        // already loaded
      }
      const dbFactory = require("../database/db-factory") as typeof import("../database/db-factory");
      dbFactory.__resetDbFactoryForTesting();
      const expDb = dbFactory.getDb("experiences");
      const rfbDb = new Database(":memory:");
      initMod.__setDbForTesting(rfbDb as any);
      initMod.__initSchemaForTesting(rfbDb as any);
      const opp = require("../routes/opplevelser") as typeof import("../routes/opplevelser");
      es = (require("./email-service") as typeof import("./email-service")).emailService as any;
      prevT = es.transporter;
      prevC = es.isConfigured;
      const sent: any[] = [];
      es.transporter = { sendMail: async (m: any) => { sent.push(m); return { messageId: `<ms-${sent.length}@test>` }; } };
      es.isConfigured = true;
      console.warn = () => undefined;
      if (!log) console.log = () => undefined;

      const insertProvider = expDb.prepare(
        `INSERT INTO experience_providers
           (id, navn, vertical, org_nr, kommune, rfb_seed_source, producer_type,
            epost, telefon, hjemmeside, about_text, visit_text, opening_hours_text,
            products, content_source, booking_live, catalog_hidden, slug, field_provenance,
            brreg_verified, antall_ansatte, naeringskode,
            enrichment_state, verification_status, source, confidence)
         VALUES
           (@id, @navn, 'experiences', @org_nr, 'Voss', 'rfb-seed', 'bryggeri',
            @epost, NULL, @hjemmeside, @about_text, NULL, NULL,
            'Øl, juleøl', 'provider_site', 0, 0, @slug, @field_provenance,
            1, 4, NULL,
            'raw', 'pending_verify', 'test-fixture', 'medium')`,
      );
      let seq = 0;
      const mk = (id: string, email: string): void => {
        seq++;
        const orgNr = String(300000000 + seq);
        insertProvider.run({
          id,
          navn: `Gård ${id}`,
          org_nr: orgNr,
          epost: email,
          hjemmeside: `https://${id}.no`,
          about_text: REALISTIC_ABOUT_TEXT,
          slug: id,
          field_provenance: JSON.stringify({
            ...VERIFIED_PROVENANCE,
            epost: [{ source_type: "registry", value: email, source_url: `https://data.brreg.no/enhetsregisteret/api/enheter/${orgNr}` }],
          }),
        });
      };
      mk("ms-a-private", "gardsbruket@hotmail.com");
      mk("ms-b-m365", "post@ms-b-m365.no");
      mk("ms-c-other", "post@ms-c-other.no");
      mk("ms-d-other", "post@ms-d-other.no");
      mk("ms-e-unknown", "post@ms-e-unknown.no");
      const ids = (rows: Array<{ provider_id: string }>) => rows.map((r) => r.provider_id);
      const mxTable = { "ms-b-m365.no": "ms", "ms-e-unknown.no": "servfail" };

      // Pre-S6 selection (the plain prep) and the hold-off wrapper.
      const plain = opp.computeGardssalgOutreachDailyPrep(expDb as any);
      assertEq(ids(plain.selected), ["ms-a-private", "ms-b-m365", "ms-c-other", "ms-d-other"], "o1: fixture — the plain prep (pre-S6) selects the first four by the daily cap");
      const res0 = fakeMx(mxTable);
      hold.__setOutreachMxResolverForTesting(res0);
      const offPrep = await opp.computeGardssalgOutreachDailyPrepWithMicrosoftHold(expDb as any, null);
      assertEq(
        [ids(offPrep.selected), offPrep.response.microsoft_hold, Object.keys(res0.calls).length],
        [ids(plain.selected), { enabled: false }, 0],
        "o2 (AK6): hold off → the same selection as before S6, no MX lookup",
      );

      // Hold on: held rows take no slot.
      const c = hold.createMicrosoftHoldCheck({ db: rfbDb as any, persist: false, resolver: fakeMx(mxTable) });
      const onPrep = await opp.computeGardssalgOutreachDailyPrepWithMicrosoftHold(expDb as any, c);
      const mh = onPrep.response.microsoft_hold as any;
      assertEq(
        [ids(onPrep.selected), mh.held_microsoft, mh.held_mx_unknown],
        [["ms-c-other", "ms-d-other"], { private: 1, m365: 1 }, 1],
        "o3 (AK6): hold on → private, M365 and unknown-MX producers are not selected; the others are, as before",
      );
      const excl = (onPrep.response.excluded as Array<{ provider_id: string; reason: string }>).filter((x) => x.reason.startsWith("microsoft_hold:"));
      assertEq(
        excl.map((x) => [x.provider_id, x.reason]),
        [["ms-a-private", "microsoft_hold:private"], ["ms-b-m365", "microsoft_hold:m365"], ["ms-e-unknown", "microsoft_hold:mx_unknown"]],
        "o4: the prep lists the held producers under excluded with reason microsoft_hold:<bucket>",
      );

      // Daily run, dry then apply (hold on by default).
      hold.__setOutreachMxResolverForTesting(fakeMx(mxTable));
      const dry = await opp.runGardssalgOutreachDaily({ apply: false, trigger: "manual" });
      assertEq(
        [dry.candidates.map((x) => x.provider_id), (dry.microsoft_hold as any)?.held_microsoft, (dry.microsoft_hold as any)?.held_mx_unknown],
        [["ms-c-other", "ms-d-other"], { private: 1, m365: 1 }, 1],
        "o5 (AK7 shape): the Opplevagent dry run shows zero Microsoft recipients in the selection, and the two held buckets",
      );
      const real = await opp.runGardssalgOutreachDaily({ apply: true, trigger: "manual" });
      assertEq(
        [sent.map((m) => String(m.to)).sort(), real.summary.sent],
        [["post@ms-c-other.no", "post@ms-d-other.no"], 2],
        "o6 (AK6): the daily run sends only to the producers at another provider",
      );
      const heldEmails = ["gardsbruket@hotmail.com", "post@ms-b-m365.no", "post@ms-e-unknown.no"];
      const oppTraces = (email: string): number[] => [
        (expDb.prepare(`SELECT COUNT(*) AS n FROM experience_outreach_sent_log WHERE LOWER(recipient_email) = ?`).get(email) as { n: number }).n,
        (rfbDb.prepare(`SELECT COUNT(*) AS n FROM crm_contacts WHERE LOWER(email) = ?`).get(email) as { n: number }).n,
        (rfbDb.prepare(`SELECT COUNT(*) AS n FROM crm_messages WHERE to_emails LIKE ?`).get(`%${email}%`) as { n: number }).n,
      ];
      assertEq(heldEmails.map(oppTraces), [[0, 0, 0], [0, 0, 0], [0, 0, 0]], "o7 (AK6): held producers get no sent_log row and no CRM row");
      const runRow = rfbDb
        .prepare(`SELECT claims FROM runs WHERE agent = ? ORDER BY rowid DESC LIMIT 1`)
        .get(opp.GARDSSALG_OUTREACH_DAILY_AGENT) as { claims: string } | undefined;
      const claim = (runRow ? JSON.parse(runRow.claims) : []).find((x: any) => x?.meta?.kind === "gardssalg_outreach_microsoft_hold");
      assertEq(
        [claim?.value, claim?.meta?.held_microsoft, claim?.meta?.held_mx_unknown],
        [3, { private: 1, m365: 1 }, 1],
        "o8: the run envelope carries gardssalg_outreach_microsoft_hold with the two buckets",
      );

      // Lane switch off → admin field; the next dry run selects the held producers again.
      const st = opp.setGardssalgOutreachLaneMicrosoftHold(expDb as any, { on: false, by: "daniel" });
      assertEq([st.microsoft_hold, st.paused], [false, false], "o9: the gårdssalg lane's microsoft_hold switch flips without touching the pause");
      const dryOff = await opp.runGardssalgOutreachDaily({ apply: false, trigger: "manual" });
      assertEq(
        [ids(opp.computeGardssalgOutreachDailyPrep(expDb as any).selected), dryOff.candidates.map((x) => x.provider_id), dryOff.microsoft_hold],
        [["ms-a-private", "ms-b-m365", "ms-e-unknown"], ["ms-a-private", "ms-b-m365"], { enabled: false }],
        "o10: hold off → the held producers are candidates again (not used up); today's remaining budget is 2",
      );

      // The send function's backstop.
      const bc = hold.createMicrosoftHoldCheck({ db: null, persist: false, resolver: fakeMx(mxTable) });
      const before = sent.length;
      const row = await opp.sendGardssalgOutreachToEligibleProvider(
        expDb as any,
        { provider_id: "ms-b-m365", eligible: true, status: "would_send", navn: "Gård", slug: "ms-b-m365", epost: "post@ms-b-m365.no" } as any,
        { template: "standard", isTest: false, source: "ms-test", microsoftHold: bc },
      );
      assertEq([row.status, row.reason, sent.length - before], ["skipped", "microsoft_hold:m365", 0], "o11: the send-time backstop holds an M365 recipient — nothing sent");
    } catch (err) {
      failed++;
      failures.push(`outreach-microsoft-hold (opplevagent): unexpected error: ${err instanceof Error ? err.stack || err.message : String(err)}`);
    } finally {
      console.warn = origWarn;
      console.log = origLog;
      if (es) {
        es.transporter = prevT;
        es.isConfigured = prevC;
      }
      try {
        if (prevRfbDb) initMod.__setDbForTesting(prevRfbDb);
      } catch {
        // best effort
      }
      try {
        (require("../database/db-factory") as typeof import("../database/db-factory")).__resetDbFactoryForTesting();
      } catch {
        // best effort
      }
      restoreModuleCache();
    }
  }

  hold.__setOutreachMxResolverForTesting(suiteResolver);
  for (const k of ENV_KEYS) {
    if (prevEnv[k] === undefined) delete process.env[k];
    else process.env[k] = prevEnv[k];
  }
  return { passed, failed, failures };
}

if (require.main === module) {
  process.env.NODE_ENV = "test";
  process.env.EMAIL_FORCE_DRY_RUN = "true";
  process.env.OFFTHREAD_STATS_DISABLED = "1";
  runOutreachMicrosoftHoldTests({ log: true }).then((r) => {
    console.log(`\noutreach-microsoft-hold: ${r.passed} passed, ${r.failed} failed`);
    if (r.failed > 0) {
      for (const f of r.failures) console.log(f);
      process.exit(1);
    }
    process.exit(0);
  });
}
