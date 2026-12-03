/**
 * outreach-dns-hold.test.ts — dev-request
 * 2026-11-29-resend-hendelsespuls-og-dmarc-kilde-per-rad (slookisen/A2A),
 * point 9 / AK8: «en adresse på et domene uten MX og uten svar holdes før
 * sending, med grunn i claims.»
 *
 * No real DNS: every lookup goes through the resolver seam.
 *
 *   d1-d3    flag parsing: OUTREACH_DNS_PRECHECK_ENABLED defaults off
 *   d4-d14   createOutreachDnsCheck: no MX + no A/AAAA → held no_mail_host;
 *            MX → live; NXDOMAIN → held domain_not_found; null MX → held
 *            null_mx; ETIMEOUT / ESERVFAIL / a hung lookup → NOT held (fail
 *            open, counted unknown); same domain twice → one lookup (cache)
 *   r1-r8    RFB daily job (runRfbMarketingDaily, apply): the dead-domain
 *            recipient is held before sending (no e-mail, reason
 *            dns_hold:no_mail_host), the live one is sent; the run's claims
 *            carry rfb_marketing_dns_hold with the reason; flag off → no DNS
 *            lookup at all and the claims are unchanged
 *   o1-o4    Opplevagent send path (sendGardssalgOutreachToEligibleProvider):
 *            a dead domain is a skip with reason dns_hold:<reason> and nothing
 *            sent; a live domain is sent; a test send is not checked
 *
 * Standalone:
 *   node node_modules/tsx/dist/cli.mjs src/services/outreach-dns-hold.test.ts
 */

import Database from "better-sqlite3";
import { useApproveAllAboutJudges } from "../../tests/helpers/hcr-about-judges";
import type { DnsResolverSeam } from "./email-domain-dns";

export interface TestSummary {
  passed: number;
  failed: number;
  failures: string[];
}

const GOOD_ABOUT =
  "Vi driver en liten gård i Valdres med sau og bier, og selger lammekjøtt, honning og ull direkte fra gården hele året.";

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
] as const;

function dnsErr(code: string): Error {
  return Object.assign(new Error(code), { code });
}

/**
 * Fake DNS. Per domain: "mx" (has MX), "a_only" (no MX, has A), "none" (exists,
 * no MX/A/AAAA → ENODATA), "nx" (NXDOMAIN → ENOTFOUND), "null_mx",
 * "timeout" (ETIMEOUT), "servfail" (ESERVFAIL), "hang" (never answers).
 * Unknown domains: "mx". Counts every call per domain.
 */
function fakeResolver(table: Record<string, string>): DnsResolverSeam & { calls: Record<string, number> } {
  const calls: Record<string, number> = {};
  const kind = (h: string): string => {
    calls[h] = (calls[h] ?? 0) + 1;
    return table[h] ?? "mx";
  };
  const fail = (k: string): Promise<never> | null => {
    if (k === "nx") return Promise.reject(dnsErr("ENOTFOUND"));
    if (k === "none") return Promise.reject(dnsErr("ENODATA"));
    if (k === "timeout") return Promise.reject(dnsErr("ETIMEOUT"));
    if (k === "servfail") return Promise.reject(dnsErr("ESERVFAIL"));
    if (k === "hang") return new Promise<never>(() => undefined);
    return null;
  };
  return {
    calls,
    resolveMx(h) {
      const k = kind(h);
      if (k === "mx") return Promise.resolve([{ exchange: `mx.${h}`, priority: 10 }]);
      if (k === "null_mx") return Promise.resolve([{ exchange: ".", priority: 0 }]);
      if (k === "a_only") return Promise.reject(dnsErr("ENODATA"));
      return fail(k) as Promise<never>;
    },
    resolve4(h) {
      const k = table[h] ?? "mx";
      if (k === "a_only" || k === "mx") return Promise.resolve(["192.0.2.1"]);
      return (fail(k) ?? Promise.resolve([])) as Promise<string[]>;
    },
    resolve6(h) {
      const k = table[h] ?? "mx";
      if (k === "a_only" || k === "mx") return Promise.resolve([]);
      return (fail(k) ?? Promise.resolve([])) as Promise<string[]>;
    },
  };
}

export async function runOutreachDnsHoldTests(opts: { log?: boolean } = {}): Promise<TestSummary> {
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

  const hold = require("./outreach-dns-hold") as typeof import("./outreach-dns-hold");
  const prevEnv: Record<string, string | undefined> = {};
  for (const k of ENV_KEYS) prevEnv[k] = process.env[k];
  function setEnv(values: Partial<Record<(typeof ENV_KEYS)[number], string>>): void {
    for (const k of ENV_KEYS) delete process.env[k];
    for (const [k, v] of Object.entries(values)) if (v !== undefined) process.env[k] = v;
  }

  try {
    // ── flag ──
    setEnv({});
    assertEq(hold.isOutreachDnsPrecheckEnabled(), false, "d1: OUTREACH_DNS_PRECHECK_ENABLED defaults OFF");
    setEnv({ OUTREACH_DNS_PRECHECK_ENABLED: "1" });
    assertEq(hold.isOutreachDnsPrecheckEnabled(), true, "d2: '1' turns it on");
    setEnv({ OUTREACH_DNS_PRECHECK_ENABLED: "false" });
    assertEq(hold.isOutreachDnsPrecheckEnabled(), false, "d3: 'false' stays off");

    // ── the checker (pure, fake resolver) ──
    {
      const res = fakeResolver({
        "dead.no": "none",
        "gone.no": "nx",
        "nullmx.no": "null_mx",
        "aonly.no": "a_only",
        "slow.no": "timeout",
        "broken.no": "servfail",
        "hung.no": "hang",
      });
      const c = hold.createOutreachDnsCheck({ resolver: res, timeoutMs: 30 });
      const v1 = await c.check("Post@Dead.no");
      assertEq(v1, { held: true, domain: "dead.no", reason: "no_mail_host" }, "d4 (AK8): no MX and no A/AAAA answer → held, reason no_mail_host");
      assertEq((await c.check("post@live.no")).held, false, "d5: a domain with MX → not held");
      assertEq((await c.check("post@aonly.no")).held, false, "d6: no MX but an A record → not held (implicit MX)");
      assertEq(await c.check("post@gone.no"), { held: true, domain: "gone.no", reason: "domain_not_found" }, "d7: NXDOMAIN → held, reason domain_not_found");
      assertEq(await c.check("post@nullmx.no"), { held: true, domain: "nullmx.no", reason: "null_mx" }, "d8: null MX '.' → held, reason null_mx");
      const slow = await c.check("post@slow.no");
      assertEq([slow.held, (slow as any).outcome], [false, "unknown"], "d9: ETIMEOUT → NOT held (fail open), outcome unknown");
      const broken = await c.check("post@broken.no");
      assertEq([broken.held, (broken as any).outcome], [false, "unknown"], "d10: ESERVFAIL → NOT held (fail open)");
      const t0 = Date.now();
      const hung = await c.check("post@hung.no");
      assertEq([hung.held, (hung as any).outcome, Date.now() - t0 < 2000], [false, "unknown", true], "d11: a lookup that never answers is cut off by the timeout and not held");
      const before = res.calls["dead.no"];
      const again = await c.check("annen@dead.no");
      assertEq([again.held, res.calls["dead.no"], before], [true, 1, 1], "d12: same domain again → cached, no second lookup");
      assertEq((await c.check("ikke-en-adresse")).held, false, "d13: no domain → not held");
      if (v1.held) c.recordHeld("agent-1", v1);
      const s = c.summary();
      assertEq(
        [s.held, s.by_reason, s.held_rows, s.unknown, s.unknown_domains.map((u) => u.domain).sort(), s.cache_hits, s.domains_looked_up],
        [1, { domain_not_found: 0, no_mail_host: 1, null_mx: 0 }, [{ id: "agent-1", domain: "dead.no", reason: "no_mail_host" }], 3, ["broken.no", "hung.no", "slow.no"], 1, 8],
        "d14: summary counts held (with reason), unknown domains separately, and cache hits",
      );
    }
  } catch (err) {
    failed++;
    failures.push(`outreach-dns-hold (checker): unexpected error: ${err instanceof Error ? err.stack || err.message : String(err)}`);
  }

  // ── RFB daily job ────────────────────────────────────────────────────────
  {
    const restoreAboutJudges = useApproveAllAboutJudges();
    try {
      (require("../config/vertical-config") as typeof import("../config/vertical-config")).loadConfigsAtBoot();
    } catch {
      // already loaded
    }
    const initMod = require("../database/init") as typeof import("../database/init");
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
      throw Object.assign(new Error("network disabled in outreach-dns-hold tests"), { name: "TimeoutError" });
    }) as unknown as typeof fetch;
    daily.__setRfbMarketingRefreshFetchForTesting(noNetworkFetch);
    const claimsOf = (): any[] => {
      const row = db
        .prepare(`SELECT claims FROM runs WHERE agent = ? ORDER BY rowid DESC LIMIT 1`)
        .get(daily.RFB_MARKETING_DAILY_AGENT) as { claims: string } | undefined;
      return row ? JSON.parse(row.claims) : [];
    };
    const seedBoth = (): void => {
      freshDb();
      seed("dns-dead", "Død Gård", "post@dead-farm.no");
      seed("dns-live", "Levende Gård", "post@live-farm.no");
    };
    try {
      // Flag on: AK8.
      {
        seedBoth();
        const res = fakeResolver({ "dead-farm.no": "none" });
        hold.__setOutreachDnsResolverForTesting(res);
        setEnv({ RFB_MARKETING_PLATFORM_ENABLED: "1", RFB_MARKETING_DAILY_CAP: "20", OUTREACH_DNS_PRECHECK_ENABLED: "1" });
        const t = makeTransport();
        const r = await daily.runRfbMarketingDaily({ apply: true, trigger: "manual", now: new Date(), deps: { sendRaw: t.sendRaw, healthProbe: healthy } });
        const byId = Object.fromEntries(r.results.map((x) => [x.agent_id, x]));
        assertEq(
          [byId["dns-dead"]?.status, byId["dns-dead"]?.reason],
          ["skipped", "dns_hold:no_mail_host"],
          "r1 (AK8): the address on a domain without MX and without an answer is held before sending, with the reason",
        );
        assertEq(byId["dns-live"]?.status, "sent", "r2: the address on a domain with MX is sent");
        assertEq(t.calls.map((c) => c.to), ["post@live-farm.no"], "r3: only the live address reached the transport");
        const ledger = db.prepare(`SELECT COUNT(*) AS n FROM rfb_marketing_send_ledger WHERE recipient_email = 'post@dead-farm.no'`).get() as { n: number };
        assertEq(ledger.n, 0, "r4: no ledger reservation for the held address");
        const claim = claimsOf().find((c) => c?.meta?.kind === "rfb_marketing_dns_hold");
        assertEq(
          [claim?.value, claim?.meta?.held, claim?.meta?.by_reason],
          [1, [{ agent_id: "dns-dead", domain: "dead-farm.no", reason: "no_mail_host" }], { domain_not_found: 0, no_mail_host: 1, null_mx: 0 }],
          "r5 (AK8): the run's claims count the held recipient with the reason",
        );
        assertEq(claim?.meta?.metric, true, "r5b: rfb_marketing_dns_hold carries meta.metric === true (no platform-verifier §4 probe)");
        assertEq([r.dns_hold?.held, r.dns_hold?.unknown], [1, 0], "r6: the run report carries the DNS hold summary");
      }
      // Flag on, transient DNS failure: sent as before, counted unknown.
      {
        seedBoth();
        hold.__setOutreachDnsResolverForTesting(fakeResolver({ "dead-farm.no": "servfail" }));
        setEnv({ RFB_MARKETING_PLATFORM_ENABLED: "1", RFB_MARKETING_DAILY_CAP: "20", OUTREACH_DNS_PRECHECK_ENABLED: "1" });
        const t = makeTransport();
        await daily.runRfbMarketingDaily({ apply: true, trigger: "manual", now: new Date(), deps: { sendRaw: t.sendRaw, healthProbe: healthy } });
        const claim = claimsOf().find((c) => c?.meta?.kind === "rfb_marketing_dns_hold");
        assertEq(
          [t.calls.map((c) => c.to).sort(), claim?.value, claim?.meta?.unknown],
          [["post@dead-farm.no", "post@live-farm.no"], 0, 1],
          "r7: SERVFAIL fails open — both sent, the domain counted as unknown",
        );
      }
      // Flag off: no lookup, claims unchanged.
      {
        seedBoth();
        const res = fakeResolver({ "dead-farm.no": "none" });
        hold.__setOutreachDnsResolverForTesting(res);
        setEnv({ RFB_MARKETING_PLATFORM_ENABLED: "1", RFB_MARKETING_DAILY_CAP: "20" });
        const t = makeTransport();
        const r = await daily.runRfbMarketingDaily({ apply: true, trigger: "manual", now: new Date(), deps: { sendRaw: t.sendRaw, healthProbe: healthy } });
        assertEq(
          [t.calls.length, Object.keys(res.calls).length, claimsOf().some((c) => c?.meta?.kind === "rfb_marketing_dns_hold"), r.dns_hold === undefined],
          [2, 0, false, true],
          "r8: flag off → no DNS lookup, both sent, no dns_hold claim or report field",
        );
      }
    } catch (err) {
      failed++;
      failures.push(`outreach-dns-hold (rfb): unexpected error: ${err instanceof Error ? err.stack || err.message : String(err)}`);
    } finally {
      hold.__setOutreachDnsResolverForTesting(null);
      daily.__setRfbMarketingRefreshFetchForTesting(null);
      restoreAboutJudges();
      if (prevDb) initMod.__setDbForTesting(prevDb);
    }
  }

  // ── Opplevagent send path ────────────────────────────────────────────────
  {
    const prevExp = process.env.EXPERIENCES_DB_PATH;
    const prevDry = process.env.EMAIL_FORCE_DRY_RUN;
    process.env.EXPERIENCES_DB_PATH = ":memory:";
    const cachePaths = [
      require.resolve("../database/db-factory"),
      require.resolve("./email-service"),
      require.resolve("./blocklist-service"),
      require.resolve("./experience-store"),
      require.resolve("../routes/opplevelser"),
    ];
    const restoreModuleCache = (require("../../tests/module-cache") as typeof import("../../tests/module-cache")).swapOutModules(cachePaths);
    const initMod = require("../database/init") as typeof import("../database/init");
    const prevRfbDb = initMod.__peekDbForTesting();
    const origWarn = console.warn;
    const origLog = console.log;
    let es: any = null;
    let prevT: unknown = null;
    let prevC: unknown = null;
    try {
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
      es.transporter = { sendMail: async (m: any) => { sent.push(m); return { messageId: `<dns-${sent.length}@test>` }; } };
      es.isConfigured = true;
      delete process.env.EMAIL_FORCE_DRY_RUN;
      console.warn = () => undefined;
      if (!log) console.log = () => undefined;

      const res = fakeResolver({ "opp-dead.no": "nx" });
      const dnsCheck = hold.createOutreachDnsCheck({ resolver: res, timeoutMs: 50 });
      const elig = (id: string, domain: string): any => ({
        provider_id: id,
        eligible: true,
        status: "would_send",
        navn: `Gård ${id}`,
        slug: id,
        epost: `post@${domain}`,
      });
      const held = await opp.sendGardssalgOutreachToEligibleProvider(expDb as any, elig("opp-dead", "opp-dead.no"), {
        template: "standard",
        isTest: false,
        source: "dns-test",
        dnsCheck,
      });
      assertEq([held.status, held.reason, sent.length], ["skipped", "dns_hold:domain_not_found", 0], "o1: Opplevagent — NXDOMAIN is held before sending, reason in the row");
      assertEq(
        dnsCheck.summary().held_rows,
        [{ id: "opp-dead", domain: "opp-dead.no", reason: "domain_not_found" }],
        "o2: the held provider is recorded on the run's checker (→ gardssalg_outreach_dns_hold claim)",
      );
      const ok = await opp.sendGardssalgOutreachToEligibleProvider(expDb as any, elig("opp-live", "opp-live.no"), {
        template: "standard",
        isTest: false,
        source: "dns-test",
        dnsCheck,
      });
      assertEq([ok.status, sent.length], ["sent", 1], "o3: Opplevagent — a domain with MX is sent");
      const before = res.calls["opp-dead.no"];
      const testSend = await opp.sendGardssalgOutreachToEligibleProvider(expDb as any, elig("opp-dead2", "opp-dead.no"), {
        template: "standard",
        isTest: true,
        source: "dns-test",
        dnsCheck,
      });
      assertEq(
        [testSend.reason?.startsWith("dns_hold:") ?? false, res.calls["opp-dead.no"] === before],
        [false, true],
        "o4: a test send (to the operator) is not DNS-checked",
      );
    } catch (err) {
      failed++;
      failures.push(`outreach-dns-hold (opplevagent): unexpected error: ${err instanceof Error ? err.stack || err.message : String(err)}`);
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
      if (prevExp === undefined) delete process.env.EXPERIENCES_DB_PATH;
      else process.env.EXPERIENCES_DB_PATH = prevExp;
      if (prevDry === undefined) delete process.env.EMAIL_FORCE_DRY_RUN;
      else process.env.EMAIL_FORCE_DRY_RUN = prevDry;
      restoreModuleCache();
    }
  }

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
  runOutreachDnsHoldTests({ log: true }).then((r) => {
    console.log(`\noutreach-dns-hold: ${r.passed} passed, ${r.failed} failed`);
    if (r.failed > 0) {
      for (const f of r.failures) console.log(f);
      process.exit(1);
    }
    process.exit(0);
  });
}
