/**
 * init-outreach-pool-listing-source.test.ts — dev-request 2026-11-29-rfb-
 * uten-egen-nettside-trinn-1-bondens-marked-og-hanen, slice 4 (outreach).
 *
 * A website-less profile registered from its own Bondens marked / Hanen
 * listing and verified by the second line with that listing as evidence may
 * enter outreach_ready_pool on "listing seen within 30 days" instead of the
 * URL probe — only with RFB_OUTREACH_LISTING_SOURCE_ENABLED=true (read when
 * the VIEW is built). Covers:
 *   AK5  listing row in the pool with the flag on, not with it off;
 *        listing seen > 30 d ago → out; umbrella-domain e-mail → never in;
 *        not second-line verified with the listing → out.
 *   AK6  a producer with its own website: same result flag on and off (in on
 *        a fresh probe, out on a stale one).
 *   mode=second (computeOutreachCandidates) follows the same branch.
 *   GET /admin/outreach-candidates/listing-source-preview: admin-only, lists
 *        the would-be rows (name, city, source, listing_url, seen-at) while
 *        the flag is off, never e-mail or phone.
 *
 * Same in-memory-DB convention as init-outreach-pool-own-domain-exclusion.
 * Exported runInitOutreachPoolListingSourceTests({log}) -> TestSummary;
 * wired into tests/test.ts.
 * Standalone: npx tsx src/database/init-outreach-pool-listing-source.test.ts
 */

import Database from "better-sqlite3";
import { getDb, __setDbForTesting, __initSchemaForTesting } from "./init";
import {
  POOL_URL_PROBE_FRESH_SQL,
  listingUmbrellaEmailGuardSql,
  poolLinkFreshnessSql,
} from "../services/rfb-outreach-listing-pool";
import { RFB_PARAPLY_EMAIL_DOMAINS } from "../agents/lokal-agent-verifier";
import { RFB_PARAPLY_EMAIL_DOMAINS as LEAF_DOMAINS } from "../services/rfb-paraply-email-domains";

export interface TestSummary {
  passed: number;
  failed: number;
  failures: string[];
}

const FLAG = "RFB_OUTREACH_LISTING_SOURCE_ENABLED";
const BM = (slug: string) => `https://bondensmarked.no/produsenter/${slug}`;
const HANEN = (slug: string) => `https://hanen.no/bedrift/${slug}/`;

function isoDaysAgo(days: number): string {
  return new Date(Date.now() - days * 86_400_000).toISOString();
}

interface RouteResult {
  status: number;
  body: any;
}

function callRouteSync(
  router: any,
  url: string,
  opts: { query?: Record<string, string>; headers?: Record<string, string> } = {},
): RouteResult {
  let result: RouteResult = { status: 404, body: undefined };
  const req: any = { method: "GET", url, query: opts.query || {}, headers: opts.headers || {} };
  const res: any = {
    statusCode: 200,
    status(code: number) { this.statusCode = code; return this; },
    json(payload: any) { result = { status: this.statusCode, body: payload }; return this; },
  };
  router.handle(req, res, (err?: any) => {
    if (err) result = { status: 500, body: { error: String(err) } };
  });
  return result;
}

export function runInitOutreachPoolListingSourceTests(opts: { log?: boolean } = {}): TestSummary {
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

  // ── Pure checks ──────────────────────────────────────────────────────────
  assertEq(poolLinkFreshnessSql(false), POOL_URL_PROBE_FRESH_SQL, "ls-00: flag off -> freshness clause is the URL probe verbatim");
  assertTrue(poolLinkFreshnessSql(true).includes(POOL_URL_PROBE_FRESH_SQL), "ls-01: flag on -> the URL probe is still one branch");
  assertTrue(RFB_PARAPLY_EMAIL_DOMAINS === LEAF_DOMAINS, "ls-02: verifier re-exports the same umbrella domain set");
  const guard = listingUmbrellaEmailGuardSql();
  for (const d of LEAF_DOMAINS) assertTrue(guard.includes(`'${d}'`), `ls-03: umbrella guard covers ${d}`);

  const prevDb = getDb();
  const prevFlag = process.env[FLAG];
  const prevAdminKey = process.env.ADMIN_KEY;
  const testKey = "init-outreach-pool-listing-source-test-key";
  process.env.ADMIN_KEY = testKey;

  // One fresh DB per flag state: the VIEW reads the flag when it is built.
  function buildDb(flagOn: boolean): Database.Database {
    if (flagOn) process.env[FLAG] = "true";
    else delete process.env[FLAG];
    const db = new Database(":memory:");
    __setDbForTesting(db as any);
    __initSchemaForTesting(db as any);
    seed(db);
    return db;
  }

  function insertAgent(db: Database.Database, id: string, name: string, email: string, url: string, tags: string[]): void {
    db.prepare(
      `INSERT INTO agents (id, name, description, provider, contact_email, url, role, api_key, city, tags)
       VALUES (?, ?, 'test producer', 'test', ?, ?, 'producer', ?, 'Lillehammer', ?)`,
    ).run(id, name, email, url, `key-${id}`, JSON.stringify(tags));
  }

  function insertListing(
    db: Database.Database,
    id: string,
    o: {
      email: string;
      listing: string;
      kind?: "bondensmarked" | "hanen" | "smakfravest" | "osteloypa";
      seenDaysAgo?: number | null;
      status?: string;
      passes?: boolean;
      verifiedSecondLine?: 0 | 1;
      noMarker?: boolean;
      lastVerifiedDaysAgo?: number;
      verification?: string;
    },
  ): void {
    const kind = o.kind ?? "bondensmarked";
    insertAgent(db, id, `Gard ${id}`, o.email, "", [`source:${kind}`, `listing_url:${o.listing}`]);
    const marker: Record<string, unknown> = { kind, url: o.listing, status: o.status ?? "ok" };
    if (o.seenDaysAgo !== null && o.seenDaysAgo !== undefined) marker.seen_at = isoDaysAgo(o.seenDaysAgo);
    const reason = o.noMarker
      ? { second_line: { attempted: true, passes: o.passes ?? true } }
      : { second_line: { attempted: true, passes: o.passes ?? true, listing_evidence: marker } };
    db.prepare(
      `INSERT INTO agent_knowledge
         (agent_id, email, phone, website, field_provenance, verification_status, enrichment_status,
          url_last_status, url_last_probed, about, products, verification_review_reason,
          verified_second_line, last_verified_at)
       VALUES (?, ?, '+47 99 88 77 66', NULL, '{}', ?, 'rich', NULL, NULL, ?, ?, ?, ?, ?)`,
    ).run(
      id,
      o.email,
      o.verification ?? "verified",
      "x".repeat(200),
      JSON.stringify([{ name: "a" }, { name: "b" }, { name: "c" }]),
      JSON.stringify(reason),
      o.verifiedSecondLine ?? 1,
      isoDaysAgo(o.lastVerifiedDaysAgo ?? 1),
    );
  }

  function insertWebsite(db: Database.Database, id: string, email: string, probeDaysAgo: number): void {
    insertAgent(db, id, `Nettside ${id}`, email, `https://${id}.no`, []);
    db.prepare(
      `INSERT INTO agent_knowledge
         (agent_id, email, website, field_provenance, verification_status, enrichment_status,
          url_last_status, url_last_probed, about, products)
       VALUES (?, ?, ?, '{}', 'verified', 'rich', 200, datetime('now', ?), ?, ?)`,
    ).run(id, email, `https://${id}.no`, `-${probeDaysAgo} days`, "x".repeat(200), JSON.stringify([{ name: "a" }, { name: "b" }, { name: "c" }]));
  }

  function seed(db: Database.Database): void {
    // AK5: in with the flag on.
    insertListing(db, "ls-bm-fresh", { email: "kari.testgard@gmail.com", listing: BM("bm-fresh"), seenDaysAgo: 2 });
    insertListing(db, "ls-hanen-fresh", { email: "ola@gard-test.com", listing: HANEN("hanen-fresh"), kind: "hanen", seenDaysAgo: 5 });
    // Local part contains «hanen» — the guard looks at the domain only.
    insertListing(db, "ls-localpart", { email: "johanen@gmail.com", listing: BM("localpart"), seenDaysAgo: 3 });
    // Marker from before seen_at existed: last_verified_at (same UPDATE) counts.
    insertListing(db, "ls-legacy-marker", { email: "legacy@gmail.com", listing: BM("legacy"), seenDaysAgo: null, lastVerifiedDaysAgo: 4 });
    // Stale.
    insertListing(db, "ls-stale", { email: "stale@gmail.com", listing: BM("stale"), seenDaysAgo: 31 });
    insertListing(db, "ls-legacy-stale", { email: "legacystale@gmail.com", listing: BM("legacystale"), seenDaysAgo: null, lastVerifiedDaysAgo: 40 });
    // Umbrella e-mails.
    insertListing(db, "ls-umb-hanen", { email: "post@hanen.no", listing: HANEN("umb-hanen"), kind: "hanen", seenDaysAgo: 1 });
    insertListing(db, "ls-umb-bm", { email: "x@bondensmarked.no", listing: BM("umb-bm"), seenDaysAgo: 1 });
    insertListing(db, "ls-umb-minhanen", { email: "x@minhanen.no", listing: HANEN("umb-minhanen"), kind: "hanen", seenDaysAgo: 1 });
    insertListing(db, "ls-umb-bmtroms", { email: "x@Bondensmarkedtroms.NO", listing: BM("umb-bmtroms"), seenDaysAgo: 1 });
    insertListing(db, "ls-umb-reko-sub", { email: "x@lillehammer.reko.no", listing: BM("umb-reko"), seenDaysAgo: 1 });
    insertListing(db, "ls-umb-reko", { email: "x@reko.no", listing: BM("umb-reko2"), seenDaysAgo: 1 });
    // Not second-line verified with the listing.
    insertListing(db, "ls-no-marker", { email: "nomarker@gmail.com", listing: BM("nomarker"), noMarker: true });
    insertListing(db, "ls-marker-failed", { email: "failed@gmail.com", listing: BM("failed"), status: "fetch_failed", seenDaysAgo: null });
    insertListing(db, "ls-not-passed", { email: "notpassed@gmail.com", listing: BM("notpassed"), passes: false, seenDaysAgo: 1 });
    insertListing(db, "ls-no-2nd-stamp", { email: "nostamp@gmail.com", listing: BM("nostamp"), verifiedSecondLine: 0, seenDaysAgo: 1 });
    insertListing(db, "ls-pending", { email: "pending@gmail.com", listing: BM("pending"), verification: "pending_verify", seenDaysAgo: 1 });
    // Non-canonical tag (a listing URL parseListingUrl would not accept).
    insertListing(db, "ls-bad-tag", { email: "badtag@gmail.com", listing: "https://evil.example/produsenter/x", seenDaysAgo: 1 });
    // Smak fra Vest and Osteløypa are sources for the profile, not for outreach.
    insertListing(db, "ls-matarena", { email: "smak@gmail.com", listing: "https://matarena.no/portfolio/x/", kind: "smakfravest", seenDaysAgo: 1 });
    insertListing(db, "ls-osteloypa", { email: "ost@gmail.com", listing: "https://www.osteloypa.no/produsenter/#x", kind: "osteloypa", seenDaysAgo: 1 });
    // A listing row that is already in outreach_sent_log: out (existing gate).
    insertListing(db, "ls-sent", { email: "sent@gmail.com", listing: BM("sent"), seenDaysAgo: 1 });
    db.prepare(
      `INSERT INTO outreach_sent_log (agent_id, recipient_email, sent_at, channel, message_id, notes)
       VALUES ('ls-sent', 'sent@gmail.com', datetime('now', '-90 days'), 'email', 'msg-ls-sent', 'test:prior')`,
    ).run();
    // AK6: own website.
    insertWebsite(db, "web-fresh", "post@web-fresh.no", 1);
    insertWebsite(db, "web-stale", "post@web-stale.no", 45);
  }

  function poolIds(db: Database.Database): string[] {
    return (db.prepare(`SELECT agent_id FROM outreach_ready_pool ORDER BY agent_id`).all() as { agent_id: string }[]).map((r) => r.agent_id);
  }

  const expectedListingIn = ["ls-bm-fresh", "ls-hanen-fresh", "ls-legacy-marker", "ls-localpart"].sort();

  try {
    // ── Flag OFF ───────────────────────────────────────────────────────────
    const offDb = buildDb(false);
    const off = poolIds(offDb);
    assertEq(off, ["web-fresh"], "ls-10: flag off -> only the website row with a fresh probe (AK5 off, AK6)");

    // Preview works while the flag is off, admin only, no addresses.
    const router = require("../routes/admin-outreach-candidates").default;
    const noKey = callRouteSync(router, "/listing-source-preview");
    assertEq(noKey.status, 403, "ls-11: preview without X-Admin-Key -> 403");
    const wrongKey = callRouteSync(router, "/listing-source-preview", { headers: { "x-admin-key": "wrong" } });
    assertEq(wrongKey.status, 403, "ls-12: preview with a wrong key -> 403");
    const prev = callRouteSync(router, "/listing-source-preview", { headers: { "x-admin-key": testKey } });
    assertEq(prev.status, 200, "ls-13: preview with the admin key -> 200");
    assertEq(prev.body?.flag_enabled, false, "ls-14: preview reports the flag off");
    const prevIds = (prev.body?.rows ?? []).map((r: any) => r.agent_id).sort();
    assertEq(prevIds, expectedListingIn, "ls-15: preview lists exactly the rows the listing branch would admit");
    assertEq(prev.body?.count, expectedListingIn.length, "ls-16: preview count");
    const bmRow = (prev.body?.rows ?? []).find((r: any) => r.agent_id === "ls-bm-fresh");
    assertEq(
      bmRow && Object.keys(bmRow).sort(),
      ["agent_id", "city", "listing_seen_at", "listing_url", "name", "source"],
      "ls-17: preview row fields (no email / phone)",
    );
    assertEq(bmRow?.source, "bondensmarked", "ls-18: source bondensmarked");
    assertEq(bmRow?.listing_url, BM("bm-fresh"), "ls-19: listing_url from the tag");
    assertEq(bmRow?.city, "Lillehammer", "ls-20: city");
    assertTrue(typeof bmRow?.listing_seen_at === "string" && bmRow.listing_seen_at.length > 0, "ls-21: listing_seen_at present");
    const hanenRow = (prev.body?.rows ?? []).find((r: any) => r.agent_id === "ls-hanen-fresh");
    assertEq([hanenRow?.source, hanenRow?.listing_url], ["hanen", HANEN("hanen-fresh")], "ls-22: hanen source + url");
    const raw = JSON.stringify(prev.body);
    assertTrue(!raw.includes("@") && !raw.includes("99 88 77 66"), "ls-23: no e-mail address or phone anywhere in the preview body");

    // mode=second with the flag off: the listing row is not a re-touch candidate.
    const { computeOutreachCandidates } = require("../routes/admin-outreach-candidates");
    const m2off = computeOutreachCandidates(offDb, { mode: "second", cooldownDays: 60, limit: 100 });
    assertTrue(!(m2off.candidates ?? []).some((c: any) => c.agent_id === "ls-sent"), "ls-24: mode=second, flag off -> listing row not a candidate");
    offDb.close();

    // ── Flag ON ────────────────────────────────────────────────────────────
    const onDb = buildDb(true);
    const on = poolIds(onDb);
    assertEq(on, [...expectedListingIn, "web-fresh"].sort(), "ls-30: flag on -> fresh, verified listing rows join; website row unchanged");
    assertTrue(on.includes("ls-bm-fresh"), "ls-31: AK5 listing row (bondensmarked) in the pool with the flag on");
    assertTrue(on.includes("ls-hanen-fresh"), "ls-32: AK5 listing row (hanen) in the pool with the flag on");
    assertTrue(!on.includes("ls-matarena") && !on.includes("ls-osteloypa"), "ls-32b: Smak fra Vest and Osteløypa never enter the pool");
    assertTrue(!on.includes("ls-stale") && !on.includes("ls-legacy-stale"), "ls-33: listing seen > 30 d ago -> out even with the flag on");
    for (const id of ["ls-umb-hanen", "ls-umb-bm", "ls-umb-minhanen", "ls-umb-bmtroms", "ls-umb-reko-sub", "ls-umb-reko"]) {
      assertTrue(!on.includes(id), `ls-34: umbrella-domain e-mail never in the pool (${id})`);
    }
    for (const id of ["ls-no-marker", "ls-marker-failed", "ls-not-passed", "ls-no-2nd-stamp", "ls-pending"]) {
      assertTrue(!on.includes(id), `ls-35: not second-line verified with the listing -> out (${id})`);
    }
    assertTrue(!on.includes("ls-bad-tag"), "ls-36: non-canonical listing tag -> out");
    assertTrue(!on.includes("ls-sent"), "ls-37: outreach_sent_log exclusion still applies");
    assertTrue(on.includes("web-fresh") && !on.includes("web-stale"), "ls-38: AK6 website rows: fresh probe in, stale out (flag on)");
    assertTrue(off.includes("web-fresh") && !off.includes("web-stale"), "ls-39: AK6 website rows: fresh probe in, stale out (flag off)");

    const prevOn = callRouteSync(router, "/listing-source-preview", { headers: { "x-admin-key": testKey } });
    assertEq(prevOn.body?.flag_enabled, true, "ls-40: preview reports the flag on");
    assertEq((prevOn.body?.rows ?? []).map((r: any) => r.agent_id).sort(), expectedListingIn, "ls-41: preview rows identical with the flag on");

    // mode=second with the flag on: the sent listing row (contacted 90 d ago) is a re-touch candidate.
    const m2on = computeOutreachCandidates(onDb, { mode: "second", cooldownDays: 60, limit: 100 });
    assertTrue((m2on.candidates ?? []).some((c: any) => c.agent_id === "ls-sent"), "ls-42: mode=second, flag on -> listing row follows the same branch");
    // mode=first reads the VIEW.
    const m1on = computeOutreachCandidates(onDb, { mode: "first", cooldownDays: 60, limit: 100 });
    assertTrue((m1on.candidates ?? []).some((c: any) => c.agent_id === "ls-bm-fresh"), "ls-43: mode=first, flag on -> listing row is a candidate");
    onDb.close();
  } catch (err) {
    failed++;
    failures.push(`init-outreach-pool-listing-source: unexpected error: ${err instanceof Error ? (err.stack || err.message) : String(err)}`);
  } finally {
    if (prevFlag === undefined) delete process.env[FLAG];
    else process.env[FLAG] = prevFlag;
    if (prevAdminKey === undefined) delete process.env.ADMIN_KEY;
    else process.env.ADMIN_KEY = prevAdminKey;
    __setDbForTesting(prevDb as any);
  }

  return { passed, failed, failures };
}

if (require.main === module) {
  const r = runInitOutreachPoolListingSourceTests({ log: true });
  console.log(`\n${r.passed} passed, ${r.failed} failed`);
  for (const f of r.failures) console.log(f);
  // The routes module starts timers; exit explicitly.
  process.exit(r.failed > 0 ? 1 : 0);
}
