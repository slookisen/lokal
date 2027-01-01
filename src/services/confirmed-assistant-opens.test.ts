/**
 * confirmed-assistant-opens.test.ts — dev-request
 * 2026-12-15-produsentloftet-p3-synlighetsrapporten-ut, F2.2.
 *
 *   N  which User-Agents are an assistant opening a page for someone who asked
 *   S  nothing is fetched or counted before startAssistantOpens()
 *   C  an open counts only from the assistant's own list: the name from another
 *      address, from another assistant's address, claude-code, crawlers, HEAD,
 *      our own traffic and pages that answer 3xx/4xx/5xx do not
 *   L  a list that cannot be fetched is no_list, never «no opens»; an open that
 *      waits for the list is counted; no_list does not hide a confirmed open
 *   R  repeats: 30 minutes, per address, profile and outcome
 *   F  the sums: added to, kept when a write fails, no address or User-Agent
 *   T  the totals: window, vertical, first counted day
 *   P  the producer page itself, Norwegian and English; a probe for a page that
 *      does not exist counts nothing
 *   A  GET /admin/analytics/confirmed-assistants: key, totals, no profile ids
 *   D  a deleted profile's rows go with it
 *   I  index.ts starts the counting and writes it at shutdown
 *
 * No network: every fetcher is a fake. Standalone:
 *   npx tsx src/services/confirmed-assistant-opens.test.ts
 * Wired into tests/test.ts via runConfirmedAssistantOpensTests().
 */

import { EventEmitter } from "events";
import * as fs from "fs";
import * as path from "path";
import {
  ASSISTANT_OPEN_DEDUP_MS,
  CONFIRMED_ASSISTANTS,
  __assistantOpensSettledForTesting,
  __resetAssistantOpensForTesting,
  assistantOf,
  computeConfirmedAssistantOpens,
  flushAssistantOpens,
  recordAssistantOpen,
  startAssistantOpens,
} from "./confirmed-assistant-opens";
import { AI_READER_IP_LISTS, AI_READER_REGISTRY, IP_LIST_RETRY_MS, type AiReaderIpListFetcher, type AiReaderIpListId, type IpListResponse } from "./email-reveal-ai-readers";

export interface TestSummary { passed: number; failed: number; failures: string[] }

const CHATGPT_USER = "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko); compatible; ChatGPT-User/1.0; +https://openai.com/bot";
const CLAUDE_USER = "Mozilla/5.0 (compatible; Claude-User/1.0; +https://claude.com/crawling)";
const CLAUDE_CODE = "Claude-User (claude-code/2.1.0; +https://claude.com/crawling)";
const PERPLEXITY_USER = "Mozilla/5.0 (compatible; Perplexity-User/1.0; +https://perplexity.ai/perplexity-user)";
const DUCKASSIST = "DuckAssistBot/1.2; (+http://duckduckgo.com/duckassistbot.html)";
const GPTBOT = "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko); compatible; GPTBot/1.2; +https://openai.com/gptbot";
const SEARCHBOT = "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko); compatible; OAI-SearchBot/1.0; +https://openai.com/searchbot";
const HUMAN = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/138.0.0.0 Safari/537.36";

// Documentation ranges only (RFC 5737 / RFC 3849).
const CHATGPT_IP = "198.51.100.5";
const CHATGPT_IP6 = "2001:db8:1::7";
const CLAUDE_IP = "203.0.113.70";
const PERPLEXITY_IP = "203.0.113.6";
const DUCK_IP = "192.0.2.44";
const OUTSIDE_IP = "203.0.113.200";

const listBody = (v4: string[], v6: string[] = []) => JSON.stringify({
  creationTime: "2026-12-01T00:00:00.000000",
  prefixes: [...v4.map((p) => ({ ipv4Prefix: p })), ...v6.map((p) => ({ ipv6Prefix: p }))],
});
const LISTS: Partial<Record<AiReaderIpListId, string>> = {
  "openai-chatgpt-user": listBody(["198.51.100.0/28"], ["2001:db8:1::/48"]),
  "anthropic-bots": listBody(["203.0.113.64/26"]),
  "perplexity-user": listBody(["203.0.113.6/32"]),
  "duckduckgo-duckassist": listBody(["192.0.2.44/32"]),
};
const resp = (body: string, status = 200) => new Response(body, { status }) as unknown as IpListResponse;

/** A fake fetcher of the published lists; `answer` can be changed while it is in use. */
function lists() {
  const f = {
    calls: [] as string[],
    answer: (id: AiReaderIpListId): IpListResponse | Promise<IpListResponse> => resp(LISTS[id] ?? "not found", LISTS[id] ? 200 : 404),
    fetcher: (async (url: string) => {
      f.calls.push(url);
      const id = (Object.keys(AI_READER_IP_LISTS) as AiReaderIpListId[]).find((k) => AI_READER_IP_LISTS[k].url === url)!;
      return f.answer(id);
    }) as AiReaderIpListFetcher,
  };
  return f;
}

export async function runConfirmedAssistantOpensTests(opts: { log?: boolean } = {}): Promise<TestSummary> {
  const log = opts.log ?? false;
  let passed = 0;
  let failed = 0;
  const failures: string[] = [];
  const ok = (cond: boolean, label: string) => {
    if (cond) { passed++; if (log) prevLog(`  ok ${label}`); }
    else { failed++; failures.push(`✗ ${label}`); if (log) prevLog(`  ✗ ${label}`); }
  };
  const eq = (actual: unknown, expected: unknown, label: string) => {
    const [a, b] = [JSON.stringify(actual), JSON.stringify(expected)];
    ok(a === b, a === b ? label : `${label} (expected ${b}, got ${a})`);
  };

  const prevLog = console.log;
  const prevWarn = console.warn;
  const prevError = console.error;
  const said: string[] = [];
  console.log = () => { /* silence registry chatter */ };
  console.warn = (...a: unknown[]) => { said.push(a.map(String).join(" ")); };
  console.error = (...a: unknown[]) => { said.push(a.map(String).join(" ")); };
  const envKeys = ["ADMIN_KEY", "ANALYTICS_ADMIN_KEY", "RFB_PROFIL_V2"];
  const prevEnv = Object.fromEntries(envKeys.map((k) => [k, process.env[k]]));

  const initMod = require("../database/init") as typeof import("../database/init");
  const restoreDb = initMod.__pinInMemoryDbForTesting();
  const registry = (require("./marketplace-registry") as any).marketplaceRegistry;

  try {
    const db = initMod.getDb();
    // 2026-12-30T12:00Z; moved by the tests.
    let now = Date.UTC(2026, 11, 30, 12, 0, 0);
    const start = (f: ReturnType<typeof lists>) => {
      __resetAssistantOpensForTesting();
      db.prepare("DELETE FROM confirmed_assistant_opens_daily").run();
      db.prepare("DELETE FROM assistant_open_checks_daily").run();
      startAssistantOpens({ fetcher: f.fetcher, now: () => now });
    };
    interface Open { ua?: string; ip?: string; profile?: string; status?: number; method?: string; cookie?: string; headers?: Record<string, string>; finish?: boolean }
    const send = (o: Open = {}) => {
      const headers: Record<string, string> = { "user-agent": o.ua ?? CHATGPT_USER, ...o.headers };
      if (o.cookie) headers.cookie = o.cookie;
      const res: any = Object.assign(new EventEmitter(), { statusCode: o.status ?? 200 });
      recordAssistantOpen({ method: o.method ?? "GET", headers, ip: o.ip ?? CHATGPT_IP } as any, res, o.profile ?? "p-1");
      if (o.finish !== false) res.emit("finish");
      return res;
    };
    const settle = async () => { await __assistantOpensSettledForTesting(); flushAssistantOpens(db as any); };
    const open = async (o: Open = {}) => { send(o); await settle(); };
    const opens = () => (db.prepare("SELECT profile_id AS p, assistant AS a, SUM(count) AS n FROM confirmed_assistant_opens_daily GROUP BY p, a ORDER BY p, a").all() as any[]).map((r) => `${r.p}/${r.a}/${r.n}`);
    const checks = () => (db.prepare("SELECT assistant AS a, outcome AS o, SUM(count) AS n FROM assistant_open_checks_daily GROUP BY a, o ORDER BY a, o").all() as any[]).map((r) => `${r.a}/${r.o}/${r.n}`);

    // ── N: the names ───────────────────────────────────────────────────
    eq([CHATGPT_USER, CLAUDE_USER, PERPLEXITY_USER, DUCKASSIST].map((ua) => assistantOf(ua)?.assistant), ["chatgpt", "claude", "perplexity", "duckduckgo"], "N1: the four fetchers that open a page for someone");
    eq([CLAUDE_CODE, GPTBOT, SEARCHBOT, "ClaudeBot/1.0", "Claude-SearchBot/1.0", "PerplexityBot/1.0", HUMAN, "curl/8.5.0", ""].map((ua) => assistantOf(ua)), Array(9).fill(null),
      "N2: claude-code, crawlers, indexers, people and scripts are none of them");
    ok(CONFIRMED_ASSISTANTS.every((a) => AI_READER_IP_LISTS[a.list].operator === ({ chatgpt: "openai", claude: "anthropic", perplexity: "perplexity", duckduckgo: "duckduckgo" } as const)[a.assistant]), "N3: each is checked against its own operator's list");
    eq(AI_READER_IP_LISTS["duckduckgo-duckassist"].url, "https://duckduckgo.com/duckassistbot.json", "N4: DuckDuckGo's published list");
    ok(!AI_READER_REGISTRY.some((e) => /duck/i.test(e.token)), "N5: DuckAssistBot gets no higher e-mail limit");

    // ── S: off until started ───────────────────────────────────────────
    __resetAssistantOpensForTesting();
    await open();
    eq([opens(), checks(), flushAssistantOpens(db as any)], [[], [], 0], "S1: nothing is counted before startAssistantOpens()");
    const f0 = lists();
    start(f0);
    startAssistantOpens({ fetcher: () => { throw new Error("second start"); } });
    eq(f0.calls, [], "S2: starting fetches nothing; the first open does");

    // ── C: what counts ─────────────────────────────────────────────────
    const f = lists();
    start(f);
    await open();
    eq([opens(), checks()], [["p-1/chatgpt/1"], ["chatgpt/confirmed/1"]], "C1: ChatGPT from an address on OpenAI's list counts");
    eq(f.calls, [AI_READER_IP_LISTS["openai-chatgpt-user"].url], "C2: only that list was fetched, once");
    await open({ ip: OUTSIDE_IP });
    eq([opens(), checks()], [["p-1/chatgpt/1"], ["chatgpt/confirmed/1", "chatgpt/not_listed/1"]], "C3: the name ChatGPT from an address outside the list does not count");
    await open({ ip: CLAUDE_IP });
    eq([opens(), checks()], [["p-1/chatgpt/1"], ["chatgpt/confirmed/1", "chatgpt/not_listed/2"]], "C4: nor from an address on another assistant's list");
    await open({ ua: CLAUDE_USER, ip: CLAUDE_IP });
    await open({ ua: PERPLEXITY_USER, ip: PERPLEXITY_IP });
    await open({ ua: DUCKASSIST, ip: DUCK_IP });
    eq(opens(), ["p-1/chatgpt/1", "p-1/claude/1", "p-1/duckduckgo/1", "p-1/perplexity/1"], "C5: Claude, Perplexity and DuckDuckGo from their own addresses");
    await open({ ip: CHATGPT_IP6, profile: "p-6" });
    await open({ ip: `::ffff:${CHATGPT_IP}`, profile: "p-7" });
    eq(opens().filter((r) => /p-[67]/.test(r)), ["p-6/chatgpt/1", "p-7/chatgpt/1"], "C6: an IPv6 address, and IPv4 in its IPv6 form");

    const before = JSON.stringify([opens(), checks()]);
    for (const [label, o] of [
      ["claude-code from an address on Anthropic's list", { ua: CLAUDE_CODE, ip: CLAUDE_IP }],
      ["GPTBot", { ua: GPTBOT }],
      ["OAI-SearchBot", { ua: SEARCHBOT }],
      ["a person", { ua: HUMAN }],
      ["no User-Agent", { ua: "" }],
      ["a HEAD request", { method: "HEAD" }],
      ["a page that does not exist (404)", { status: 404 }],
      ["a page that is gone (410)", { status: 410 }],
      ["a redirect (301)", { status: 301 }],
      ["a server error (500)", { status: 500 }],
      ["our own browser", { cookie: "_rfb_owner=1" }],
      ["our own probe that calls itself ChatGPT", { ua: `${CHATGPT_USER} RFB-HealthCheck` }],
      ["a request that never finished", { finish: false }],
    ] as Array<[string, Open]>) {
      await open({ profile: "p-none", ...o });
      eq(JSON.stringify([opens(), checks()]), before, `C7: ${label}: neither counted nor checked`);
    }
    await open({ profile: "p-304", status: 304 });
    ok(opens().includes("p-304/chatgpt/1"), "C8: 304 (not changed since last time) is an open");
    await open({ profile: "" });
    ok(!opens().some((r) => r.startsWith("/")), "C9: no profile, no row");

    // ── L: lists that fail or are on their way ─────────────────────────
    {
      const bad = lists();
      const good = bad.answer;
      bad.answer = () => resp("down", 503);
      start(bad);
      said.length = 0;
      await open();
      eq([opens(), checks()], [[], ["chatgpt/no_list/1"]], "L1: without a list the open is no_list, not «not listed»");
      ok(said.some((s) => s.includes("openai-chatgpt-user") && s.includes("http_status")) && !said.join().includes(CHATGPT_IP), "L2: the failed fetch is logged, without the address");
      // The list comes at the next attempt, an hour later; the same address was no_list 20 minutes before.
      now += IP_LIST_RETRY_MS - 20 * 60_000;
      await open();
      bad.answer = good;
      now += 20 * 60_000 + 1000;
      await open();
      eq([opens(), checks()], [["p-1/chatgpt/1"], ["chatgpt/confirmed/1", "chatgpt/no_list/2"]], "L3: a no_list 20 minutes earlier does not hide the confirmed open");

      const slow = lists();
      let release: () => void = () => {};
      const gate = new Promise<void>((r) => { release = r; });
      slow.answer = async (id) => { await gate; return resp(LISTS[id]!); };
      start(slow);
      send();
      send({ ip: OUTSIDE_IP });
      flushAssistantOpens(db as any);
      eq(checks(), [], "L4: while the list is being fetched nothing is decided");
      release();
      await settle();
      eq([opens(), checks(), slow.calls.length], [["p-1/chatgpt/1"], ["chatgpt/confirmed/1", "chatgpt/not_listed/1"], 1], "L5: the opens that waited are counted when it comes, from one fetch");

      const stuck = lists();
      let open501: () => void = () => {};
      const gate2 = new Promise<void>((r) => { open501 = r; });
      stuck.answer = async (id) => { await gate2; return resp(LISTS[id]!); };
      start(stuck);
      for (let i = 0; i < 501; i++) send({ profile: `w-${i}` });
      await new Promise((r) => setImmediate(r));
      flushAssistantOpens(db as any);
      eq(checks(), ["chatgpt/no_list/1"], "L6: at most 500 wait for a list; the next one is no_list");
      open501();
      await settle();
      eq(checks(), ["chatgpt/confirmed/500", "chatgpt/no_list/1"], "L7: and the 500 are counted when it comes");
    }

    // ── R: repeats ─────────────────────────────────────────────────────
    start(lists());
    await open();
    now += ASSISTANT_OPEN_DEDUP_MS - 1000;
    await open();
    await open({ ip: OUTSIDE_IP });
    await open({ ip: OUTSIDE_IP });
    eq([opens(), checks()], [["p-1/chatgpt/1"], ["chatgpt/confirmed/1", "chatgpt/not_listed/1"]], "R1: the same address on the same profile within 30 minutes counts once");
    await open({ profile: "p-2" });
    await open({ ip: "198.51.100.6" });
    eq(opens(), ["p-1/chatgpt/2", "p-2/chatgpt/1"], "R2: another profile and another address count on their own");
    now += 2000;
    await open();
    eq(opens(), ["p-1/chatgpt/3", "p-2/chatgpt/1"], "R3: after 30 minutes it counts again");

    // ── F: the sums ────────────────────────────────────────────────────
    start(lists());
    await open();
    await open({ ip: "198.51.100.6" });
    eq((db.prepare("SELECT COUNT(*) AS n FROM confirmed_assistant_opens_daily").get() as any).n, 1, "F1: two writes on one day are one row");
    send({ ip: "198.51.100.7" });
    await __assistantOpensSettledForTesting();
    said.length = 0;
    eq(flushAssistantOpens({ prepare: () => { throw new Error("database is locked"); } } as any), 0, "F2: a write that fails writes nothing and does not throw");
    ok(said.some((s) => s.includes("flush failed")), "F3: and is logged");
    eq(flushAssistantOpens(db as any), 2, "F4: the next write has the counts");
    eq([opens(), checks()], [["p-1/chatgpt/3"], ["chatgpt/confirmed/3"]], "F5: nothing lost, nothing counted twice");
    now = Date.UTC(2026, 11, 31, 23, 59, 0);
    await open({ profile: "p-midnight" });
    now += 2 * 60_000;
    await open({ profile: "p-midnight", ip: "198.51.100.8" });
    eq((db.prepare("SELECT day FROM confirmed_assistant_opens_daily WHERE profile_id = 'p-midnight' ORDER BY day").all() as any[]).map((r) => r.day), ["2026-12-31", "2027-01-01"], "F6: an open belongs to its UTC day");
    const cols = (t: string) => (db.prepare(`PRAGMA table_info(${t})`).all() as Array<{ name: string }>).map((c) => c.name).join(",");
    eq([cols("confirmed_assistant_opens_daily"), cols("assistant_open_checks_daily")], ["vertical_id,profile_id,day,assistant,count", "vertical_id,day,assistant,outcome,count"], "F7: the columns hold no address, User-Agent or session");
    const stored = JSON.stringify([db.prepare("SELECT * FROM confirmed_assistant_opens_daily").all(), db.prepare("SELECT * FROM assistant_open_checks_daily").all()]);
    ok(!/198\.51|2001:db8|Mozilla|ChatGPT-User/.test(stored), "F8: nor do the rows");

    // ── T: the totals ──────────────────────────────────────────────────
    {
      db.prepare("DELETE FROM confirmed_assistant_opens_daily").run();
      db.prepare("DELETE FROM assistant_open_checks_daily").run();
      const at = Date.UTC(2027, 2, 31, 12, 0, 0);
      const none = computeConfirmedAssistantOpens(db as any, 30, undefined, at);
      eq(none, { from: "2027-03-02", countingSince: null, opens: 0, profiles: 0, checks: [] }, "T1: nothing counted yet: zeros, and no first day");
      const o = db.prepare("INSERT INTO confirmed_assistant_opens_daily (vertical_id, profile_id, day, assistant, count) VALUES (?, ?, ?, ?, ?)");
      const c = db.prepare("INSERT INTO assistant_open_checks_daily (vertical_id, day, assistant, outcome, count) VALUES (?, ?, ?, ?, ?)");
      o.run("rfb", "a", "2027-03-02", "chatgpt", 3);
      o.run("rfb", "a", "2027-03-31", "claude", 2);
      o.run("rfb", "b", "2027-03-31", "chatgpt", 1);
      o.run("rfb", "a", "2027-03-01", "chatgpt", 100);
      o.run("experiences", "a", "2027-03-31", "chatgpt", 7);
      c.run("rfb", "2027-01-04", "chatgpt", "no_list", 1);
      c.run("rfb", "2027-03-31", "chatgpt", "not_listed", 4);
      c.run("rfb", "2027-03-31", "chatgpt", "confirmed", 4);
      c.run("experiences", "2027-01-02", "chatgpt", "confirmed", 7);
      eq(computeConfirmedAssistantOpens(db as any, 30, "rfb", at),
        { from: "2027-03-02", countingSince: "2027-01-04", opens: 6, profiles: 2, checks: [{ assistant: "chatgpt", outcome: "confirmed", count: 4 }, { assistant: "chatgpt", outcome: "not_listed", count: 4 }] },
        "T2: 30 days with today, one vertical; the day before the window is out");
      const all = computeConfirmedAssistantOpens(db as any, 30, undefined, at);
      eq([all.opens, all.profiles, all.countingSince], [13, 3, "2027-01-02"], "T3: every vertical; the same id in two of them is two profiles");
      eq([0, -5, 1, 400, 99_999, NaN].map((d) => computeConfirmedAssistantOpens(db as any, d, "rfb", at).from), ["2027-03-31", "2027-03-31", "2027-03-31", "2026-02-25", "2026-02-25", "2027-03-31"], "T4: between 1 and 400 days");
    }

    // ── P: the producer page ───────────────────────────────────────────
    const agent = db.prepare(
      `INSERT INTO agents (id, name, description, provider, contact_email, url, role, api_key, categories, tags, skills, capabilities, languages, city, lat, lng, trust_score, is_active, is_verified, is_vetted, created_at, last_seen_at)
       VALUES (?, ?, 'En beskrivelse', ?, ?, ?, 'producer', ?, '["vegetables"]', '[]', '[]', '{}', '["no"]', 'Oslo', 59.91, 10.75, 0.9, 1, 0, 1, datetime('now'), datetime('now'))`);
    agent.run("cao-1", "Aker Gaard En", "Aker Gaard En", "a@example.no", "https://a.example.no", "cao-key-1");
    agent.run("cao-2", "Aker Gaard To", "Aker Gaard To", "b@example.no", "https://b.example.no", "cao-key-2");
    registry._agentsCache = null;
    registry._statsCache = null;
    const invoke = (router: any, url: string, o: { ua?: string; ip?: string; method?: string; lang?: string; headers?: Record<string, string>; originalUrl?: string } = {}) =>
      new Promise<{ status: number; body: any }>((resolve) => {
        const headers: Record<string, string> = { "user-agent": o.ua ?? CHATGPT_USER, ...o.headers };
        const query = Object.fromEntries(new URLSearchParams(url.split("?")[1] || ""));
        const req: any = {
          method: o.method ?? "GET", url, originalUrl: o.originalUrl ?? url, path: url.split("?")[0], hostname: "example.test",
          query, params: {}, body: {}, headers, lang: o.lang ?? "no", ip: o.ip ?? CHATGPT_IP,
          get(h: string) { return headers[h.toLowerCase()]; },
        };
        const res: any = new EventEmitter();
        const done = (body: any) => { res.emit("finish"); resolve({ status: res.statusCode, body }); return res; };
        Object.assign(res, {
          statusCode: 200, locals: {},
          status(c: number) { res.statusCode = c; return res; },
          set() { return res; }, header() { return res; }, setHeader() { return res; }, getHeader() { return undefined; }, type() { return res; }, vary() { return res; },
          redirect(a: any) { res.statusCode = typeof a === "number" ? a : 302; return done(""); },
          send: done, json: done, end: done,
        });
        router.handle(req, res, (err?: any) => { res.statusCode = err ? 500 : 404; done(err ? String(err) : ""); });
      });
    {
      try { (require("../config/vertical-config") as typeof import("../config/vertical-config")).loadConfigsAtBoot(); } catch { /* already loaded by another suite */ }
      const seo = (require("../routes/seo") as any).default;
      start(lists());
      const no = await invoke(seo, "/produsent/aker-gaard-en");
      const en = await invoke(seo, "/produsent/aker-gaard-to", { lang: "en", originalUrl: "/en/produsent/aker-gaard-to" });
      await settle();
      eq([no.status, en.status, opens()], [200, 200, ["cao-1/chatgpt/1", "cao-2/chatgpt/1"]], "P1: the Norwegian and the English page count for their own producer");
      const fake = await invoke(seo, "/produsent/aker-gaard-en", { ip: OUTSIDE_IP });
      await invoke(seo, "/produsent/aker-gaard-en", { ua: HUMAN, ip: "198.51.100.9" });
      const sneaky = [];
      for (const slug of ["wp-login.php", ".env", "finnes-ikke"]) sneaky.push((await invoke(seo, `/produsent/${slug}`, { ip: "198.51.100.9" })).status);
      await settle();
      ok(fake.status === 200 && sneaky.every((s) => s === 404), `P2: a probe for a page that does not exist gets 404 (${sneaky.join(",")})`);
      eq([opens(), checks()], [["cao-1/chatgpt/1", "cao-2/chatgpt/1"], ["chatgpt/confirmed/2", "chatgpt/not_listed/1"]], "P3: none of them is counted: false name, person, probes");
    }

    // ── A: the admin read ──────────────────────────────────────────────
    {
      const analytics = (require("../routes/analytics") as any).default;
      const get = (url: string, key?: string) => invoke(analytics, url, { ua: HUMAN, headers: key ? { "x-admin-key": key } : {} });
      delete process.env.ADMIN_KEY;
      delete process.env.ANALYTICS_ADMIN_KEY;
      eq((await get("/confirmed-assistants")).status, 503, "A1: no key configured -> 503");
      process.env.ADMIN_KEY = "test-admin-key-cao";
      const wrong = await get("/confirmed-assistants", "wrong");
      eq([(await get("/confirmed-assistants")).status, wrong.status, "opens" in (wrong.body ?? {})], [401, 401, false], "A2: no key or a wrong one -> 401 and no numbers");
      // The rows in the table are from `now` (the tests' clock), which may lie outside the last 30 real days.
      db.prepare("UPDATE confirmed_assistant_opens_daily SET day = date('now')").run();
      db.prepare("UPDATE assistant_open_checks_daily SET day = date('now')").run();
      const r = await get("/confirmed-assistants?days=30&vertical=rfb", "test-admin-key-cao");
      eq([r.status, r.body.opens, r.body.profiles, r.body.checks.length, typeof r.body.countingSince], [200, 2, 2, 2, "string"], "A3: the totals");
      ok(!JSON.stringify(r.body).includes("cao-"), "A4: no profile is named");
      eq((await get("/confirmed-assistants?days=x&vertical=dental", "test-admin-key-cao")).body.opens, 0, "A5: another vertical has none");
      db.exec("ALTER TABLE confirmed_assistant_opens_daily RENAME TO cao_away");
      eq((await get("/confirmed-assistants", "test-admin-key-cao")).status, 500, "A6: a failed read is 500, not zeros");
      db.exec("ALTER TABLE cao_away RENAME TO confirmed_assistant_opens_daily");
    }

    // ── D: a deleted profile ───────────────────────────────────────────
    {
      const marketplace = (require("../routes/marketplace") as any).default;
      const gone = await invoke(marketplace, "/agents/cao-1", { method: "DELETE", ua: HUMAN, headers: { "x-admin-key": "test-admin-key-cao" } });
      eq([gone.status, opens()], [200, ["cao-2/chatgpt/1"]], "D1: its opens are deleted with it, the others stay");
    }

    // ── I: index.ts ────────────────────────────────────────────────────
    const index = fs.readFileSync(path.join(__dirname, "../index.ts"), "utf8");
    ok(/^\s*startAssistantOpens\(\);/m.test(index), "I1: index.ts starts the counting");
    const shutdown = index.split("\n").filter((l) => /^process\.on\("SIG(TERM|INT)"/.test(l));
    ok(shutdown.length === 2 && shutdown.every((l) => l.includes("flushAssistantOpens();") && l.indexOf("flushAssistantOpens();") < l.indexOf("closeDb();")), "I2: both shutdown handlers write the counts before the database closes");
  } catch (err: any) {
    failed++;
    failures.push("confirmed-assistant-opens: unexpected error: " + String(err?.stack || err));
  } finally {
    __resetAssistantOpensForTesting();
    for (const k of envKeys) { if (prevEnv[k] === undefined) delete process.env[k]; else process.env[k] = prevEnv[k]; }
    restoreDb();
    registry._agentsCache = null;
    registry._statsCache = null;
    console.log = prevLog;
    console.warn = prevWarn;
    console.error = prevError;
  }
  return { passed, failed, failures };
}

if (require.main === module) {
  runConfirmedAssistantOpensTests({ log: true }).then((r) => {
    console.log(`\nconfirmed-assistant-opens: ${r.passed} passed, ${r.failed} failed`);
    for (const f of r.failures) console.log(f);
    process.exit(r.failed > 0 ? 1 : 0);
  });
}
