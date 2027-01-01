/**
 * profile-google-numbers.test.ts — A2A dev-request
 * 2026-12-15-produsentloftet-p3-synlighetsrapporten-ut, slice F2.1.
 *
 *   M  the three whole months: year change, leap year, and the hour a month is final
 *   U  which addresses are a producer's page
 *   G  the request: dates, final data, search and AI answers apart, 25 000 rows at a time
 *   J  the job: stored once, fetched again after 7 days, a failed fetch leaves what is
 *      stored, search stored when the AI request fails; an answer without producer pages or
 *      without numbers, a list that may be cut short, and a second fetch with far fewer
 *      impressions than the first, are failed fetches, never 0
 *   K  old periods are deleted, other months are not
 *   V  the sums per profile are Google's own rows, with the English address and an earlier name
 *   R  the admin view: key, month, site, 0 against unknown, no e-mail address in the answer
 *   D  the scheduler and index.ts
 *   X  no key, token or service-account address in a log line or an answer
 *
 * No network: every call passes a fetch stub, and the service-account key is made here.
 * Standalone: npx tsx src/services/profile-google-numbers.test.ts
 * Wired into tests/test.ts via runProfileGoogleNumbersTests().
 */
import Database from "better-sqlite3";
import * as crypto from "crypto";
import { EventEmitter } from "events";
import * as fs from "fs";
import * as path from "path";
import { SEARCH_INSIGHTS_ROW_LIMIT } from "../config/search-insights";
import { AI_CITATION_PANEL_BOOT_DELAY_MS, PROFILE_GOOGLE_BOOT_DELAY_MS, SEARCH_INSIGHTS_BOOT_DELAY_MS } from "./boot-job-gate";
import {
  PROFILE_GOOGLE_KEEP_PERIODS,
  PROFILE_GOOGLE_MAX_REQUESTS,
  __resetProfileGoogleForTesting,
  ensureProfileGoogleTables,
  isProfileGoogleMonth,
  ownersGoogleView,
  profileGoogleNumbers,
  profileGooglePeriod,
  profileSlugOf,
  runProfileGoogleJob,
  startProfileGoogleScheduler,
  storedProfileGooglePeriod,
  targetProfileGooglePeriod,
} from "./profile-google-numbers";
import { GSC_API_BASE, GSC_TOKEN_URL } from "./search-console-fetch";

export interface TestSummary { passed: number; failed: number; failures: string[] }

const { privateKey: PRIV_PEM } = crypto.generateKeyPairSync("rsa", {
  modulusLength: 2048,
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
  publicKeyEncoding: { type: "spki", format: "pem" },
});
const CLIENT_EMAIL = "gsc-reader@rfb-test-proj.iam.gserviceaccount.com";
const SA_JSON = JSON.stringify({ type: "service_account", private_key: PRIV_PEM, client_email: CLIENT_EMAIL });
const ACCESS_TOKEN = "ya29.c.test-access-token-9876543210-abcdefghijklmnop";
const ENV = { GSC_SERVICE_ACCOUNT_JSON: SA_JSON } as NodeJS.ProcessEnv;
const ADMIN_KEY = "test-admin-key-pgn";
const RFB = "rettfrabonden.com";
const HOST = `https://${RFB}`;
// 5 January 2027, 12:00 UTC: December has been over for more than three of Google's days.
const NOW = new Date("2027-01-05T12:00:00.000Z");

const api = (page: string, clicks: number, impressions: number) => ({ keys: [page], clicks, impressions, ctr: 0, position: 4 });
const SEARCH = [
  api(`${HOST}/oslo`, 90, 9000),
  api(`${HOST}/produsent/solbakken-gard`, 7, 1200),
  api(`${HOST}/en/produsent/solbakken-gard`, 1, 300),
  api(`${HOST}/produsent/gamle-solbakken`, 2, 50),
  api(`${HOST}/produsent/nordre-gard`, 0, 40),
  api(`${HOST}/produsent/uten-eier`, 3, 999),
  api(`${HOST}/produsent/finnes-ikke`, 0, 12),
  api(`${HOST}/en/honey`, 1, 5),
];
const AI = [api(`${HOST}/produsent/solbakken-gard`, 1, 131), api(`${HOST}/en/produsent/solbakken-gard`, 0, 9), api(`${HOST}/oslo`, 5, 800)];

interface Reply { status: number; body?: unknown }
interface Scenario { query?: (body: any, n: number) => Reply | null; sites?: Reply; token?: Reply }

/** A fetch stub that answers as Google. */
function google(scn: Scenario = {}) {
  const queries: any[] = [];
  const calls: string[] = [];
  const fetchImpl = (async (input: any, init: any) => {
    const url = new URL(String(input));
    calls.push(url.href);
    let r: Reply;
    if (url.href === GSC_TOKEN_URL) r = scn.token ?? { status: 200, body: { access_token: ACCESS_TOKEN } };
    else if (url.href === `${GSC_API_BASE}sites`) r = scn.sites ?? { status: 200, body: { siteEntry: [{ siteUrl: `${HOST}/`, permissionLevel: "siteRestrictedUser" }] } };
    else if (/\/searchAnalytics\/query$/.test(url.pathname)) {
      const body = JSON.parse(init.body);
      queries.push({ site: decodeURIComponent(/\/sites\/([^/]+)\//.exec(url.pathname)![1]), ...body });
      r = scn.query?.(body, queries.length) ?? { status: 200, body: { rows: body.scope === "generativeAi" ? AI : SEARCH } };
    } else throw new Error(`unexpected call: ${url.href}`);
    return new Response(JSON.stringify(r.body ?? {}), { status: r.status });
  }) as typeof fetch;
  return { fetchImpl, calls, queries };
}

export async function runProfileGoogleNumbersTests(opts: { log?: boolean } = {}): Promise<TestSummary> {
  let passed = 0;
  let failed = 0;
  const failures: string[] = [];
  const t = (ok: boolean, name: string) => {
    if (ok) { passed++; if (opts.log) console.log("  ✓ " + name); }
    else { failed++; failures.push(name); if (opts.log) console.log("  ✗ " + name); }
  };
  const eq = (a: unknown, b: unknown, name: string) => {
    const [x, y] = [JSON.stringify(a), JSON.stringify(b)];
    t(x === y, x === y ? name : `${name} (got ${x}, want ${y})`);
  };
  const emitted: string[] = [];
  const log = (m: string) => { emitted.push(m); };
  const dbs: Database.Database[] = [];
  const newDb = () => { const d = new Database(":memory:"); dbs.push(d); return d; };
  const run = (db: Database.Database, g: { fetchImpl: typeof fetch }, now = NOW, env = ENV) =>
    runProfileGoogleJob({ db, env, fetchImpl: g.fetchImpl, now: () => now, log });
  const stored = (db: Database.Database, kind: string, month = "2026-12") =>
    (db.prepare("SELECT page, clicks, impressions FROM profile_google_pages WHERE month = ? AND kind = ? ORDER BY impressions DESC").all(month, kind) as any[])
      .map((r) => [String(r.page).replace(HOST, ""), r.clicks, r.impressions]);
  const PROFILES = SEARCH.filter((r) => r.keys[0].includes("/produsent/")).map((r) => [r.keys[0].replace(HOST, ""), r.clicks, r.impressions]).sort((a, b) => Number(b[2]) - Number(a[2]));

  try {
    __resetProfileGoogleForTesting();

    // ── M: the months ──────────────────────────────────────────────────
    eq(profileGooglePeriod("2027-03"), { month: "2027-03", start: "2027-01-01", end: "2027-03-31" }, "M1: three whole months, January to March");
    eq(["2027-01", "2027-02", "2028-02", "2026-12"].map((m) => { const p = profileGooglePeriod(m); return [p.start, p.end]; }),
      [["2026-11-01", "2027-01-31"], ["2026-12-01", "2027-02-28"], ["2027-12-01", "2028-02-29"], ["2026-10-01", "2026-12-31"]], "M2: across a year change, and February in an ordinary and a leap year");
    // Google's day ends at midnight Pacific Time, counted as UTC-8 all year (search-consoles.ts). Final three days later.
    const target = (iso: string) => targetProfileGooglePeriod(new Date(iso)).month;
    eq([target("2027-01-04T07:59:59Z"), target("2027-01-04T08:00:00Z")], ["2026-11", "2026-12"], "M3: December is used from 4 January 08:00 UTC, the hour its last day has been over for three days");
    eq([target("2026-07-04T07:59:59Z"), target("2026-07-04T08:00:00Z")], ["2026-05", "2026-06"], "M4: the same hour in summer: an hour later than Google's own midnight, never before it");
    eq([target("2027-04-01T00:30:00Z"), target("2027-04-03T12:00:00Z"), target("2027-04-30T23:59:00Z")], ["2027-02", "2027-02", "2027-03"], "M5: the month before, until the last one is final");
    eq(["2026-12", "2026-00", "2026-13", "2026-1", "26-12", "2026-12-01", "", " 2026-12"].map(isProfileGoogleMonth), [true, false, false, false, false, false, false, false], "M6: what a month looks like");

    // ── U: the addresses ───────────────────────────────────────────────
    eq([`${HOST}/produsent/solbakken-gard`, `${HOST}/en/produsent/solbakken-gard`, `${HOST}/produsent/Solbakken-Gard/`, `https://www.${RFB}/produsent/solbakken-gard?utm_source=x#kart`].map(profileSlugOf), Array(4).fill("solbakken-gard"), "U1: Norwegian, English, capital letters, www and a tracking parameter are the same profile");
    eq([`${HOST}/`, `${HOST}/oslo`, `${HOST}/produsent`, `${HOST}/produsent/`, `${HOST}/produsent/a/epost`, `${HOST}/sv/produsent/a`, `${HOST}/mat/ost/oslo`, "https://opplevagent.no/produsent/a", "nope"].map(profileSlugOf), Array(9).fill(null), "U2: no other page is one");

    // ── G + J: one run ─────────────────────────────────────────────────
    {
      const db = newDb();
      const g = google();
      eq(await run(db, g), { month: "2026-12", kinds: { search: "stored", ai: "stored" } }, "J1: both lists are fetched and stored");
      eq(g.queries.map((q) => [q.site, q.startDate, q.endDate, q.type, q.dataState, q.dimensions, q.scope ?? null, q.rowLimit, q.startRow]), [
        [`${HOST}/`, "2026-10-01", "2026-12-31", "web", "final", ["page"], null, SEARCH_INSIGHTS_ROW_LIMIT, 0],
        [`${HOST}/`, "2026-10-01", "2026-12-31", "web", "final", ["page"], "generativeAi", SEARCH_INSIGHTS_ROW_LIMIT, 0],
      ], "G1: one request for search and one for AI answers, for exactly the three months, final data only");
      eq(stored(db, "search"), PROFILES, "J2: every producer page is stored as Google gave it, no other page");
      eq(stored(db, "ai"), [["/produsent/solbakken-gard", 1, 131], ["/en/produsent/solbakken-gard", 0, 9]], "J3: the AI numbers are stored on their own");
      eq(db.prepare("SELECT month, kind, period_start, period_end, fetched_at FROM profile_google_periods ORDER BY kind").all(),
        ["ai", "search"].map((kind) => ({ month: "2026-12", kind, period_start: "2026-10-01", period_end: "2026-12-31", fetched_at: NOW.toISOString() })), "J4: with the period and when it was fetched");

      const again = google();
      eq([(await run(db, again)).kinds, again.calls], [{ search: "already_stored", ai: "already_stored" }, []], "J5: the next day's run asks Google for nothing");
      const sixDays = google();
      await run(db, sixDays, new Date("2027-01-08T07:59:00Z"));
      eq(sixDays.calls, [], "J6: nor just before the month has been over for seven days");
      const later = new Date("2027-01-08T08:00:00Z");
      const g7 = google({ query: (b) => (b.scope ? null : { status: 200, body: { rows: [api(`${HOST}/produsent/solbakken-gard`, 8, 2700)] } }) });
      eq((await run(db, g7, later)).kinds, { search: "stored", ai: "stored" }, "J7: then it is fetched once more");
      eq(stored(db, "search"), [["/produsent/solbakken-gard", 8, 2700]], "J8: and the new rows replace the old ones, also those Google no longer lists");
      const done = google();
      await run(db, done, new Date("2027-01-31T12:00:00Z"));
      eq(done.calls, [], "J9: after that the month is never fetched again");
    }

    // ── J: failures ────────────────────────────────────────────────────
    {
      const db = newDb();
      const half = await run(db, google({ query: (b) => (b.scope ? { status: 500, body: {} } : null) }));
      t(half.kinds?.search === "stored" && typeof half.kinds.ai === "object" && stored(db, "search").length === PROFILES.length && stored(db, "ai").length === 0, "J10: search is stored although the AI request failed");
      eq([storedProfileGooglePeriod(db)?.fetchedAt.search, storedProfileGooglePeriod(db)?.fetchedAt.ai], [NOW.toISOString(), null], "J11: and the AI numbers are unknown, not fetched");
      const retry = google();
      eq([(await run(db, retry)).kinds, retry.queries.map((q) => q.scope ?? null)], [{ search: "already_stored", ai: "stored" }, ["generativeAi"]], "J12: the next run fetches only what was missing");

      const before = JSON.stringify([stored(db, "search"), stored(db, "ai")]);
      const settled = new Date("2027-01-09T12:00:00Z");
      for (const [label, scn] of [
        ["Google answers 500", { query: () => ({ status: 500, body: {} }) }],
        ["the key may not read the numbers (403)", { query: () => ({ status: 403, body: {} }) }],
        ["an answer in another form", { query: () => ({ status: 200, body: { rows: "x" } }) }],
        ["a 200 answer without rows", { query: () => ({ status: 200, body: {} }) }],
        ["an empty list", { query: () => ({ status: 200, body: { rows: [] } }) }],
        ["a list without one producer page", { query: () => ({ status: 200, body: { rows: [api(`${HOST}/oslo`, 9, 900)] } }) }],
        ["a row without impressions", { query: () => ({ status: 200, body: { rows: [api(`${HOST}/produsent/solbakken-gard`, 7, 1200), { keys: [`${HOST}/produsent/nordre-gard`], clicks: 1 }] } }) }],
        ["a row with clicks as text", { query: () => ({ status: 200, body: { rows: [{ ...api(`${HOST}/produsent/solbakken-gard`, 7, 1200), clicks: "7" }] } }) }],
        ["no access token", { token: { status: 401, body: { error: "invalid_grant" } } }],
        ["the site is not on the key's list", { sites: { status: 200, body: { siteEntry: [{ siteUrl: "sc-domain:opplevagent.no", permissionLevel: "siteFullUser" }] } } }],
        ["a list that never ends", { query: () => ({ status: 200, body: { rows: Array.from({ length: SEARCH_INSIGHTS_ROW_LIMIT }, () => api(`${HOST}/produsent/lang`, 0, 1)) } }) }],
      ] as Array<[string, Scenario]>) {
        const r = await run(db, google(scn), settled);
        const kinds = Object.values(r.kinds ?? {});
        t(!!r.failure || (kinds.length === 2 && kinds.every((k) => typeof k === "object")), `J13: ${label}: the run says so`);
        eq(JSON.stringify([stored(db, "search"), stored(db, "ai")]), before, `J14: ${label}: what was stored stays`);
      }
      const access = await run(db, google({ query: () => ({ status: 403, body: {} }) }), settled);
      eq(access.kinds?.search, { status: "no_access", reason: "http_403" }, "J15: 403 is «no access», not a passing error");
      eq(storedProfileGooglePeriod(db)?.fetchedAt.search, NOW.toISOString(), "J18: a failed fetch does not count as the second one");
      t(storedProfileGooglePeriod(db)?.provisional === true, "J19: and the numbers are still marked as not final");
      const healed = await run(db, google(), settled);
      eq([healed.kinds, storedProfileGooglePeriod(db)?.provisional], [{ search: "stored", ai: "stored" }, false], "J20: the next run that gets an answer fetches them, and they are final");
      const first = newDb();
      eq([(await run(first, google({ query: () => ({ status: 200, body: {} }) }))).kinds, storedProfileGooglePeriod(first)],
        [{ search: { status: "error", reason: "no_rows" }, ai: { status: "error", reason: "no_rows" } }, null], "J21: the same the first time: unknown, not a period of zeros");
    }

    // ── J: a second fetch with far fewer impressions ───────────────────
    {
      const settled = new Date("2027-01-09T12:00:00Z");
      const total = PROFILES.reduce((n, r) => n + Number(r[2]), 0); // 2601
      const second = (search: number, ai: number) => google({ query: (b) => ({ status: 200, body: { rows: [api(`${HOST}/produsent/solbakken-gard`, 1, b.scope ? ai : search)] } }) });
      const db = newDb();
      await run(db, google());
      const before = JSON.stringify([stored(db, "search"), stored(db, "ai")]);
      eq((await run(db, second(Math.ceil(total * 0.8) - 1, 111), settled)).kinds, { search: { status: "error", reason: "total_dropped" }, ai: { status: "error", reason: "total_dropped" } },
        "J22: fewer than 80 % of the stored impressions is a failed fetch, for each kind");
      eq([JSON.stringify([stored(db, "search"), stored(db, "ai")]), storedProfileGooglePeriod(db)?.fetchedAt.search, storedProfileGooglePeriod(db)?.provisional], [before, NOW.toISOString(), true], "J23: what was stored stays, still not final");
      eq([(await run(db, second(Math.ceil(total * 0.8), 20), settled)).kinds, stored(db, "search").length, stored(db, "ai").length], [{ search: "stored", ai: { status: "error", reason: "total_dropped" } }, 1, 2],
        "J24: from 80 % on it is stored; the kinds are judged apart");
      eq((await run(newDb(), second(1, 1))).kinds, { search: "stored", ai: "stored" }, "J25: a first fetch has nothing to be compared with");
    }

    // ── J: when the numbers are final ──────────────────────────────────
    {
      const late = new Date("2027-01-09T12:00:00Z");
      const noAi = newDb();
      await run(noAi, google({ query: (b) => (b.scope ? { status: 500, body: {} } : null) }), late);
      eq([storedProfileGooglePeriod(noAi)?.fetchedAt, storedProfileGooglePeriod(noAi)?.provisional], [{ search: late.toISOString(), ai: null }, true], "J26: final search numbers, AI numbers never fetched: the period is not final");
      const aiEarly = newDb();
      await run(aiEarly, google({ query: (b) => (b.scope ? null : { status: 500, body: {} }) }));
      await run(aiEarly, google({ query: (b) => (b.scope ? { status: 500, body: {} } : null) }), late);
      eq([storedProfileGooglePeriod(aiEarly)?.fetchedAt, storedProfileGooglePeriod(aiEarly)?.provisional], [{ search: late.toISOString(), ai: NOW.toISOString() }, true], "J27: final search numbers, AI numbers from before the month settled: the period is not final");
    }

    // ── G: more rows than one answer holds ─────────────────────────────
    {
      const db = newDb();
      const many = Array.from({ length: SEARCH_INSIGHTS_ROW_LIMIT + 7 }, (_, i) => api(`${HOST}/${i % 2 ? "produsent" : "sted"}/p${i}`, 0, 5));
      const g = google({ query: (b) => (b.scope ? null : { status: 200, body: { rows: many.slice(b.startRow, b.startRow + b.rowLimit) } }) });
      eq((await run(db, g)).kinds, { search: "stored", ai: "stored" }, "G2: a list over 25 000 rows is fetched in parts");
      eq([g.queries.filter((q) => !q.scope).map((q) => q.startRow), (db.prepare("SELECT COUNT(*) AS n, SUM(impressions) AS i FROM profile_google_pages WHERE kind = 'search'").get())],
        [[0, SEARCH_INSIGHTS_ROW_LIMIT], { n: 12_503, i: 62_515 }], "G3: each part starts where the last ended, and no producer page is lost");
      const cap = Array.from({ length: 2 * SEARCH_INSIGHTS_ROW_LIMIT }, (_, i) => api(`${HOST}/produsent/p${i}`, 0, 5));
      const capDb = newDb();
      eq((await run(capDb, google({ query: (b) => (b.scope ? null : { status: 200, body: { rows: cap.slice(b.startRow, b.startRow + b.rowLimit) } }) }))).kinds?.search,
        { status: "error", reason: "too_many_rows" }, "G4: exactly 50 000 rows, where Google stops, may be a list that was cut");

      const endless = google({ query: (b) => ({ status: 200, body: { rows: many.slice(0, b.rowLimit) } }) });
      const edb = newDb();
      const r = await run(edb, endless);
      eq([r.kinds?.search, endless.queries.filter((q) => !q.scope).length, stored(edb, "search").length, storedProfileGooglePeriod(edb)], [{ status: "error", reason: "too_many_rows" }, PROFILE_GOOGLE_MAX_REQUESTS, 0, null],
        `G5: a list that does not end is given up after ${PROFILE_GOOGLE_MAX_REQUESTS} requests, and nothing is stored`);
    }

    // ── K: how long it is kept ─────────────────────────────────────────
    {
      const db = newDb();
      ensureProfileGoogleTables(db);
      const old = profileGooglePeriod("2026-12");
      const row = db.prepare("INSERT INTO profile_google_pages VALUES (?, 'search', ?, 1, 1)");
      const per = db.prepare("INSERT INTO profile_google_periods VALUES (?, 'search', ?, ?, '2026-01-01T00:00:00.000Z')");
      for (const m of ["2025-08", "2025-09", "2026-11"]) { row.run(m, `${HOST}/produsent/x`); per.run(m, old.start, old.end); }
      await run(db, google());
      eq([(db.prepare("SELECT DISTINCT month FROM profile_google_pages ORDER BY month").all() as any[]).map((r) => r.month), (db.prepare("SELECT DISTINCT month FROM profile_google_periods ORDER BY month").all() as any[]).map((r) => r.month)],
        [["2025-09", "2026-11", "2026-12"], ["2025-09", "2026-11", "2026-12"]], `K1: ${PROFILE_GOOGLE_KEEP_PERIODS} periods are kept, older ones deleted`);
    }

    // ── J: switched off, no key, two at once ───────────────────────────
    {
      const db = newDb();
      const g = google();
      eq([await run(db, g, NOW, {}), await run(db, g, NOW, { ...ENV, SEARCH_INSIGHTS_ENABLED: "0" }), g.calls], [{ skipped: "unconfigured" }, { skipped: "disabled" }, []], "J16: no key or switched off: no call");
      const [a, b] = await Promise.all([run(db, g), run(db, g)]);
      eq([a.kinds?.search, b], ["stored", { skipped: "already_running" }], "J17: two runs at once: the second does nothing");
    }

    // ── V: the sums ────────────────────────────────────────────────────
    {
      const db = newDb();
      const idOf = (slug: string) => ({ "solbakken-gard": "s", "gamle-solbakken": "s", "nordre-gard": "n", "uten-eier": "u", "aerlig-gard": "z", "bakken-gard": "b" } as Record<string, string>)[slug] ?? null;
      const owners = [{ id: "n", name: "Nordre Gård" }, { id: "s", name: "Solbakken Gård" }, { id: "z", name: "Ærlig Gård" }, { id: "b", name: "Bakken Gård" }];
      const empty = ownersGoogleView(db, { limit: 10 }, owners, idOf);
      eq([empty.period, empty.rows, empty.total], [null, [], 0], "V1: nothing stored yet: no rows, rather than zeros");
      await run(db, google());
      const numbers = profileGoogleNumbers(db, "2026-12", idOf);
      eq(numbers.get("s"), {
        search: { clicks: 10, impressions: 1550 },
        ai: { clicks: 1, impressions: 140 },
        pages: [
          { kind: "search", page: `${HOST}/produsent/solbakken-gard`, clicks: 7, impressions: 1200 },
          { kind: "search", page: `${HOST}/en/produsent/solbakken-gard`, clicks: 1, impressions: 300 },
          { kind: "ai", page: `${HOST}/produsent/solbakken-gard`, clicks: 1, impressions: 131 },
          { kind: "search", page: `${HOST}/produsent/gamle-solbakken`, clicks: 2, impressions: 50 },
          { kind: "ai", page: `${HOST}/en/produsent/solbakken-gard`, clicks: 0, impressions: 9 },
        ],
      }, "V2: the Norwegian and the English address and the earlier name are one profile, each address listed with Google's own numbers");
      const sum = (kind: "search" | "ai", rows: typeof SEARCH) => {
        const inMap = [...numbers.values()].reduce((n, v) => n + v[kind].impressions, 0);
        return inMap === rows.filter((r) => idOf(profileSlugOf(r.keys[0]) ?? "")).reduce((n, r) => n + r.impressions, 0);
      };
      t(sum("search", SEARCH) && sum("ai", AI), "V3: the sums add up to Google's rows, nothing counted twice");
      t(![...numbers.keys()].includes("null") && numbers.size === 3, "V4: an address that leads to no profile is left out");
      const view = ownersGoogleView(db, { limit: 10 }, owners, idOf);
      eq([view.unmatched, empty.unmatched], [{ search: { pages: 1, impressions: 12 }, ai: { pages: 0, impressions: 0 } }, { search: null, ai: null }], "V13: what Google lists that leads to no profile is reported per kind; null when nothing is stored");
      eq(view.rows.map((r) => [r.name, r.search?.impressions, r.ai?.impressions, r.pages.length]), [["Solbakken Gård", 1550, 140, 5], ["Nordre Gård", 40, 0, 1], ["Bakken Gård", 0, 0, 0], ["Ærlig Gård", 0, 0, 0]],
        "V5: most seen first, then by name in Norwegian order; a producer Google does not list has 0");
      eq([ownersGoogleView(db, { limit: 1 }, owners, idOf).rows.length, ownersGoogleView(db, { limit: 1 }, owners, idOf).total], [1, 4], "V6: limit cuts the list, total does not change");
      t(!view.rows.some((r) => r.agentId === "u"), "V7: a profile without an owner is not in the view");
      const twin = ownersGoogleView(db, { limit: 9 }, [{ id: "n", name: "Nordre Gård" }, { id: "n2", name: "Nordre gård" }], idOf).rows;
      eq(twin.map((r) => [r.agentId, r.search?.impressions ?? null, r.ai?.impressions ?? null]), [["n", 40, 0], ["n2", null, null]], "V10: two profiles with one address: the one it does not show is unknown, not 0");
      const aiOnly = newDb();
      await run(aiOnly, google({ query: (b) => (b.scope ? null : { status: 500, body: {} }) }));
      eq(storedProfileGooglePeriod(aiOnly), null, "V11: a month with only the AI numbers is not the newest period");
      eq(ownersGoogleView(aiOnly, { month: "2026-12", limit: 9 }, owners, idOf).rows.map((r) => [r.search, r.ai?.impressions]), [[null, 0], [null, 0], [null, 140], [null, 0]], "V12: asked for by month, the search numbers are null, never 0");
      eq(ownersGoogleView(aiOnly, { month: "2026-12", limit: 9 }, owners, idOf).unmatched, { search: null, ai: { pages: 0, impressions: 0 } }, "V14: unmatched is unknown for the kind that was not fetched");
      db.prepare("DELETE FROM profile_google_periods WHERE kind = 'ai'").run();
      eq(ownersGoogleView(db, { limit: 1 }, owners, idOf).rows[0].ai, null, "V8: AI numbers that were not fetched are null, never 0");
      eq([storedProfileGooglePeriod(db, "2026-11"), ownersGoogleView(db, { month: "2026-11", limit: 9 }, owners, idOf).rows], [null, []], "V9: a month that is not stored gives nothing, not another month");
    }

    // ── R: the admin view ──────────────────────────────────────────────
    {
      const initMod = require("../database/init") as typeof import("../database/init");
      const restoreDb = initMod.__pinInMemoryDbForTesting();
      const { marketplaceRegistry } = require("./marketplace-registry") as any;
      const prev = { a: process.env.ADMIN_KEY, b: process.env.ANALYTICS_ADMIN_KEY };
      const prevError = console.error;
      try {
        const db = initMod.getDb();
        const agent = db.prepare(
          "INSERT INTO agents (id, name, description, provider, contact_email, url, role, api_key, city, is_active, is_vetted, claimed_at, vertical_id, umbrella_type) VALUES (?, ?, 'd', 'p', ?, 'u', 'producer', ?, 'Oslo', ?, 1, ?, ?, NULL)");
        agent.run("s", "Solbakken Gård", "eier-s@example.no", "k1", 1, null, "rfb");
        agent.run("n", "Nordre Gård", "eier-n@example.no", "k2", 1, "2026-12-01", "rfb");
        agent.run("u", "Uten Eier", "eier-u@example.no", "k3", 1, null, "rfb");
        agent.run("v", "Venter Gård", "eier-v@example.no", "k4", 1, null, "rfb");
        agent.run("i", "Skjult Gård", "eier-i@example.no", "k5", 0, "2026-12-01", "rfb");
        agent.run("q", "Ikke Godkjent Gård", "eier-q@example.no", "k6", 1, "2026-12-01", "rfb");
        db.prepare("UPDATE agents SET is_vetted = 0, origin = 'self' WHERE id = 'q'").run();
        db.prepare("UPDATE agents SET catalog_hidden = 1 WHERE id = 'q'").run();
        const claim = db.prepare("INSERT INTO agent_claims (id, agent_id, claimant_name, claimant_email, status) VALUES (?, ?, 'Kari Eier', ?, ?)");
        claim.run("c1", "s", "kari@example.no", "verified");
        claim.run("c2", "v", "ola@example.no", "pending");
        marketplaceRegistry.updateAgent?.("s", {});
        db.exec("CREATE TABLE IF NOT EXISTS agent_slug_aliases (old_slug TEXT PRIMARY KEY, agent_id TEXT NOT NULL, created_at TEXT)");
        db.prepare("INSERT INTO agent_slug_aliases (old_slug, agent_id) VALUES ('gamle-solbakken', 's')").run();
        marketplaceRegistry._agentsCache = null;
        await run(db as any, google());

        const router = (require("../routes/admin-search-insights") as typeof import("../routes/admin-search-insights")).default as any;
        const get = (url: string, key: string | null = ADMIN_KEY) => new Promise<{ status: number; body: any }>((resolve) => {
          const headers: Record<string, string> = key === null ? {} : { "x-admin-key": key };
          const req: any = { method: "GET", url, originalUrl: url, path: url.split("?")[0], hostname: "x", query: Object.fromEntries(new URLSearchParams(url.split("?")[1] || "")), params: {}, headers, get: (h: string) => headers[h.toLowerCase()] };
          const res: any = Object.assign(new EventEmitter(), { statusCode: 200, locals: {}, setHeader() { return res; }, set() { return res; }, status(c: number) { res.statusCode = c; return res; } });
          res.json = res.send = (body: any) => { emitted.push(JSON.stringify(body)); resolve({ status: res.statusCode, body }); return res; };
          router.handle(req, res, (err: any) => resolve({ status: err ? 500 : 404, body: String(err ?? "") }));
        });
        const URL_ = `/?view=owners&domain=${RFB}`;
        delete process.env.ADMIN_KEY;
        delete process.env.ANALYTICS_ADMIN_KEY;
        eq((await get(URL_)).status, 503, "R1: no admin key configured -> 503");
        process.env.ADMIN_KEY = ADMIN_KEY;
        const shut = [await get(URL_, "wrong"), await get(URL_, null)];
        t(shut.every((r) => r.status === 401 && !JSON.stringify(r.body).includes("Solbakken")), "R2: a wrong or missing key -> 401 and no data");
        const ok = await get(URL_);
        eq([ok.status, ok.body.period?.month, ok.body.period?.start, ok.body.period?.end, ok.body.lastRun?.month], [200, "2026-12", "2026-10-01", "2026-12-31", "2026-12"], "R3: the newest stored period, with its dates and the last run");
        eq(ok.body.rows.map((r: any) => [r.agentId, r.search, r.ai]), [
          ["s", { clicks: 10, impressions: 1550 }, { clicks: 1, impressions: 140 }],
          ["n", { clicks: 0, impressions: 40 }, { clicks: 0, impressions: 0 }],
        ], "R4: producers with an owner only, also one taken over by link; not a pending claim, a closed or a hidden profile; the earlier name counts");
        t(!/@example\.no|Kari Eier/.test(JSON.stringify(ok.body)), "R5: no owner's name or e-mail address in the answer");
        eq([(await get(`${URL_}&month=2026-12`)).body.rows.length, (await get(`${URL_}&month=2026-09`)).body.rows.length], [2, 0], "R6: a month can be asked for; one that is not stored is empty");
        eq(ok.body.unmatched, { search: { pages: 1, impressions: 12 }, ai: { pages: 0, impressions: 0 } }, "R9: the addresses that lead to no profile are in the answer");
        const prevPause = process.env.OWNER_PAUSE_ENABLED;
        process.env.OWNER_PAUSE_ENABLED = "1";
        try {
          db.prepare(`INSERT INTO owner_profile_pause (agent_id, paused_at) VALUES ('n', '2026-12-20T00:00:00Z')`).run();
          eq([marketplaceRegistry.isQuarantinedFromPublicView("n"), (await get(URL_)).body.rows.map((r: any) => r.agentId)], [true, ["s", "n"]], "R10: a producer paused by its owner is out of public view and still in the list, as in the report job");
        } finally {
          if (prevPause === undefined) delete process.env.OWNER_PAUSE_ENABLED; else process.env.OWNER_PAUSE_ENABLED = prevPause;
        }
        const bad: number[] = [];
        for (const u of [`${URL_}&month=2026-13`, `${URL_}&month=des`, `${URL_}&limit=0`, "/?view=owners", "/?view=owners&domain=opplevagent.no", "/?view=owners&domain=evil.no"]) bad.push((await get(u)).status);
        eq(bad, Array(6).fill(400), "R7: a wrong month, limit or site -> 400");
        console.error = () => { /* the failed read is expected */ };
        db.exec("DROP TABLE profile_google_pages");
        eq((await get(URL_)).status, 500, "R8: a failed read is 500, not zeros");
      } finally {
        console.error = prevError;
        if (prev.a === undefined) delete process.env.ADMIN_KEY; else process.env.ADMIN_KEY = prev.a;
        if (prev.b === undefined) delete process.env.ANALYTICS_ADMIN_KEY; else process.env.ANALYTICS_ADMIN_KEY = prev.b;
        restoreDb();
        marketplaceRegistry._agentsCache = null;
      }
    }

    // ── D: the scheduler and index.ts ──────────────────────────────────
    {
      const timers: number[] = [];
      const s = startProfileGoogleScheduler({ getDb: newDb, env: ENV, log, setTimeoutFn: (_f, ms) => { timers.push(ms); }, setIntervalFn: (_f, ms) => { timers.push(ms); } });
      eq([s.started, timers], [true, [PROFILE_GOOGLE_BOOT_DELAY_MS, 86_400_000]], "D1: first run after the boot delay, then every 24 h");
      t(SEARCH_INSIGHTS_BOOT_DELAY_MS < PROFILE_GOOGLE_BOOT_DELAY_MS && PROFILE_GOOGLE_BOOT_DELAY_MS < AI_CITATION_PANEL_BOOT_DELAY_MS, "D2: between the job it shares a key with and the citation panel");
      t(!startProfileGoogleScheduler({ getDb: newDb, env: {} }).started && !startProfileGoogleScheduler({ getDb: newDb, env: { ...ENV, SEARCH_INSIGHTS_ENABLED: "0" } }).started, "D3: no key or switched off: nothing is scheduled");
      let tick: () => void = () => {};
      const sdb = newDb();
      startProfileGoogleScheduler({ getDb: () => sdb, env: ENV, log, setTimeoutFn: (f) => { tick = f; }, setIntervalFn: () => {}, run: { fetchImpl: google().fetchImpl, now: () => NOW } });
      tick();
      for (let i = 0; i < 400 && storedProfileGooglePeriod(sdb)?.fetchedAt.ai == null; i++) await new Promise((r) => setTimeout(r, 5));
      eq(storedProfileGooglePeriod(sdb)?.month, "2026-12", "D4: the timer runs the job");
      const index = fs.readFileSync(path.join(__dirname, "../index.ts"), "utf8");
      t(index.includes("startProfileGoogleScheduler({ getDb: () => getDb() });"), "D5: index.ts starts it");
    }

    const out = emitted.join("\n");
    t(emitted.length > 15 && ![SA_JSON, PRIV_PEM.split("\n")[5], CLIENT_EMAIL, ACCESS_TOKEN].some((s) => out.includes(s)), "X1: no key, service-account address or token in any log line or answer");
  } catch (err: any) {
    failed++;
    failures.push("profile-google-numbers: unexpected error: " + String(err?.stack || err?.message || err));
  } finally {
    __resetProfileGoogleForTesting();
    for (const d of dbs) { try { d.close(); } catch { /* ignore */ } }
  }
  return { passed, failed, failures };
}

if (require.main === module) {
  runProfileGoogleNumbersTests({ log: true }).then((r) => {
    console.log(`\nprofile-google-numbers: ${r.passed} passed, ${r.failed} failed`);
    for (const f of r.failures) console.log(f);
    process.exit(r.failed > 0 ? 1 : 0);
  });
}
