/**
 * rfb-mcp-email-reveal.test.ts — dev-request
 * 2026-09-09-epost-eksponering-skjerming-mot-masseinnhosting, S-A5 for the
 * Rett fra Bonden MCP: the producer e-mail in the RFB MCP answers follows
 * the per-IP limit of services/email-reveal-guard.ts on the rfb counter that
 * the profile page /produsent/:slug, REST and A2A already share (switch
 * EMAIL_REVEAL_GUARD_RFB, default off; mcp.ts rfbMcpEmailWithheldIds).
 *
 * Surfaces:
 *   info      lokal_info                   the ✉️ line of «## Kontakt»
 *   search    lokal_search                 the ✉️ entry of each result's contact line
 *   discover  lokal_discover               the ✉️ entry of each result's contact line
 *   cart      lokal_cart_submit            contact_handoffs[].email
 *   resource  lokal://producers/{agentId}  knowledge.email (handler only: R)
 *
 * Fixture: the made-up producers of rfb-api-email-reveal.test.ts (own
 * in-memory main DB): three named producers with an e-mail, one without, one
 * with an e-mail and no other contact, and 32 more with an e-mail. MCP over
 * HTTP (initialize, initialized, tools/call) on the real /mcp router, next to
 * the REST routers and the profile page, with trust proxy so X-Forwarded-For
 * picks the test IP (req.ip, as in index.ts).
 *
 *   O  switch off (unset and "off", limit 1, one IP): every surface gives
 *      every e-mail; each HTTP text is byte-identical to the text of the same
 *      handler with no request in reach (the path main has); CCBot and no IP
 *      the same; nothing logged, nothing counted
 *   U  switch on, under the limit: every text byte-identical to switch off
 *   L  switch on, over the limit: the e-mail is left out exactly as for a
 *      producer without one (info: no ✉️ line, an e-mail-only «## Kontakt»
 *      gone; lists: no ✉️ entry; cart: email null); the rest of the text is
 *      the switch-off text; a repeat view is free; another IP has its own
 *      budget
 *   M  lists: each producer with an e-mail counts on its own, in the order
 *      shown; 200 lokal_info calls from one IP give ≤ N e-mails
 *   N  a producer without an e-mail spends no budget (info, list, cart)
 *   C  CCBot: never an e-mail, on the first call, and no budget spent
 *   S  one rfb counter with REST and the profile page, both ways
 *   T  S-A4: an IP blocked by the trap path gets no e-mail over MCP
 *   A  S-A2: a ChatGPT-User call from an IP on OpenAI's (injected) list gets
 *      the AI-reader limit; the same User-Agent from another IP the base one
 *   H  switch on, no request in reach (not over HTTP), or no usable IP: no
 *      e-mail; the stateless answer to an unknown session id has the request
 *      in reach and follows the limit
 *   N  a request of MCP 2026-07-28 (no session) has the request in reach and
 *      follows the limit
 *   D  S-D2 (CONTACT_FORM_RFB): a contact-form-only producer has no e-mail
 *      over MCP and spends no budget; the flag is not read with the switch off
 *   R  the lokal://producers/{agentId} resource: resources/read with a real
 *      id is not served (the SDK matches the fixed URI string exactly), nor
 *      is the literal URI (its braces are percent-encoded when parsed), so it
 *      is unreachable over MCP; the handler itself follows the guard all the
 *      same (called directly with a real id)
 *   G  the guard's log lines carry no e-mail address and no IP
 *
 * Standalone: npx tsx src/routes/rfb-mcp-email-reveal.test.ts
 * Wired into tests/test.ts via runRfbMcpEmailRevealTests().
 */

import Database from "better-sqlite3";
import { RFB_EMAIL_FIXTURE } from "./rfb-profile-email-reveal.test";
import { EMAIL_ONLY, seedRfbApiEmailFixture } from "./rfb-api-email-reveal.test";
import { modernMcpRequest } from "../services/mcp-modern-era.test";
import { MCP_MODERN_ERA_ENV } from "../services/mcp-protocol-version";

export interface TestSummary {
  passed: number;
  failed: number;
  failures: string[];
}

interface HttpResult {
  status: number;
  text: string;
  headers: Record<string, string | string[] | undefined>;
  body: any;
}

const BROWSER = "Mozilla/5.0 (test)";
const CCBOT = "CCBot/2.0 (https://commoncrawl.org/faq/)";
const CHATGPT_USER = "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko); compatible; ChatGPT-User/1.0; +https://openai.com/bot";

const reEscape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** A lokal_search / lokal_discover text with `email`'s ✉️ entry removed (what a withheld e-mail looks like). */
export function dropListEmail(text: string, email: string): string {
  const e = reEscape(email);
  return text
    .replace(new RegExp(` {2}· {2}✉️ ${e}(?=  · |\\n|$)`, "g"), "")
    .replace(new RegExp(`^( +)✉️ ${e} {2}· {2}`, "gm"), "$1")
    .replace(new RegExp(`^ +✉️ ${e}\\n`, "gm"), "");
}

/** A lokal_info text without its ✉️ line; a «## Kontakt» left empty goes too (the no-e-mail shape). */
export function dropInfoEmail(text: string): string {
  const lines = text.split("\n").filter((l) => !l.startsWith("✉️ "));
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const next = lines[i + 1];
    if (lines[i] === "## Kontakt" && (next === undefined || !/^(📍|📞|🌐) /u.test(next))) {
      if (out[out.length - 1] === "") out.pop();
      continue;
    }
    out.push(lines[i]!);
  }
  return out.join("\n");
}

export async function runRfbMcpEmailRevealTests(opts: { log?: boolean } = {}): Promise<TestSummary> {
  const log = opts.log ?? false;
  let passed = 0;
  let failed = 0;
  const failures: string[] = [];
  const ok = (cond: boolean, label: string) => {
    if (cond) { passed++; if (log) console.log(`  ok ${label}`); }
    else { failed++; failures.push(`✗ ${label}`); if (log) console.log(`  ✗ ${label}`); }
  };
  const eq = (actual: unknown, expected: unknown, label: string) =>
    ok(JSON.stringify(actual) === JSON.stringify(expected), `${label} (expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)})`);

  const envKeys = [
    "EMAIL_REVEAL_GUARD_RFB", "EMAIL_REVEAL_PER_IP_PER_HOUR", "EMAIL_REVEAL_AI_READER_PER_HOUR", "CONTACT_FORM_RFB",
    "OWNER_PAUSE_ENABLED", "OWNER_FEATURES_ENFORCE", "OWNER_FEATURES_ALLOWED_SUBJECTS", "PAYMENTS_ENABLED", "BASE_URL", MCP_MODERN_ERA_ENV,
  ];
  const prevEnv = Object.fromEntries(envKeys.map((k) => [k, process.env[k]]));
  for (const k of envKeys) delete process.env[k];

  const initMod = require("../database/init") as typeof import("../database/init");
  const prevMainDb = initMod.__peekDbForTesting();
  const testDb = new Database(":memory:");
  testDb.pragma("journal_mode = DELETE");
  testDb.pragma("foreign_keys = OFF");
  testDb.function("random", () => 0);

  const guard = require("../services/email-reveal-guard") as typeof import("../services/email-reveal-guard");
  const logLines: string[] = [];
  let aiReaderOpts: Parameters<typeof guard.__resetEmailRevealGuardForTesting>[0] extends infer O ? (O extends { aiReaders?: infer A } ? A : never) : never;
  aiReaderOpts = undefined as any;
  const freshGuard = (limit?: number) => {
    guard.__resetEmailRevealGuardForTesting({ log: (l) => logLines.push(l), ...(aiReaderOpts ? { aiReaders: aiReaderOpts } : {}) });
    if (limit === undefined) delete process.env.EMAIL_REVEAL_PER_IP_PER_HOUR;
    else process.env.EMAIL_REVEAL_PER_IP_PER_HOUR = String(limit);
  };
  const switchOn = () => { process.env.EMAIL_REVEAL_GUARD_RFB = "on"; };
  const switchOff = (v?: string) => { if (v === undefined) delete process.env.EMAIL_REVEAL_GUARD_RFB; else process.env.EMAIL_REVEAL_GUARD_RFB = v; };
  const clearRegistry = () => {
    const reg = (require("../services/marketplace-registry") as any).marketplaceRegistry;
    reg._agentsCache = null;
    reg._statsCache = null;
    reg._slugIdMap = null;
  };

  let closeHttp: (() => Promise<void>) | null = null;
  const prevConsoleLog = console.log;
  if (!log) console.log = () => { /* silence registry chatter */ };

  try {
    initMod.__setDbForTesting(testDb as any);
    initMod.__initSchemaForTesting(testDb as any);
    const { loadConfigsAtBoot } = require("../config/vertical-config") as typeof import("../config/vertical-config");
    try { loadConfigsAtBoot(); } catch { /* already loaded by another suite */ }
    const fixture = seedRfbApiEmailFixture(testDb);
    clearRegistry();

    const P = fixture.slice(0, 3);                    // the three named producers with an e-mail
    const MASS = fixture.slice(3, 35);                // 32 more with an e-mail
    const NOEMAIL = RFB_EMAIL_FIXTURE.noEmail;
    const emailOf = new Map(fixture.map((p) => [p.id, p.email]));
    const allEmails = [...fixture.map((p) => p.email), RFB_EMAIL_FIXTURE.umbrella.email, RFB_EMAIL_FIXTURE.logistics.email];
    const emailsIn = (text: string) => allEmails.filter((e) => text.includes(e) || text.includes(JSON.stringify(e).slice(1, -1)));
    const { slugify } = require("../utils/slug") as typeof import("../utils/slug");

    // ── HTTP app: REST, profile page and MCP on one server ──────────────
    const express = require("express") as typeof import("express");
    const http = require("http") as typeof import("http");
    const mcp = require("./mcp") as typeof import("./mcp");
    const marketplaceRoutes = (require("./marketplace") as any).default;
    const { cartRouter } = require("./marketplace-cart") as any;
    const seoRoutes = (require("./seo") as any).default;
    const { langMiddleware } = require("../i18n/middleware") as any;
    const app = express();
    app.set("trust proxy", true);
    app.use(express.json());
    // H: a broken proxy chain (no usable req.ip), simulated per request.
    app.use((req: any, _res: any, next: any) => {
      if (req.headers["x-test-no-ip"]) Object.defineProperty(req, "ip", { value: "", configurable: true });
      next();
    });
    app.use("/mcp", mcp.default as any);
    app.use(langMiddleware);
    app.use("/api/marketplace", marketplaceRoutes);
    app.use("/api/marketplace", cartRouter);
    app.use("/", seoRoutes);
    const httpServer = http.createServer(app);
    await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
    closeHttp = () => new Promise<void>((resolve) => { httpServer.closeAllConnections?.(); httpServer.close(() => resolve()); });
    const port = (httpServer.address() as import("net").AddressInfo).port;
    const request = (method: "GET" | "POST", path: string, ip: string, headers: Record<string, string> = {}, body?: unknown): Promise<HttpResult> =>
      new Promise((resolve, reject) => {
        const payload = body === undefined ? undefined : JSON.stringify(body);
        const r = http.request({
          host: "127.0.0.1", port, path, method,
          headers: {
            "x-forwarded-for": ip, "user-agent": BROWSER,
            ...(payload ? { "content-type": "application/json", "content-length": Buffer.byteLength(payload) } : {}),
            ...headers,
          },
        }, (res) => {
          let text = "";
          res.setEncoding("utf8");
          res.on("data", (c) => { text += c; });
          res.on("end", () => {
            let parsed: any = null;
            if (String(res.headers["content-type"] || "").includes("text/event-stream")) {
              const line = text.split("\n").map((l) => l.trim()).filter((l) => l.startsWith("data:")).pop();
              try { parsed = line ? JSON.parse(line.slice("data:".length).trim()) : null; } catch { /* not JSON */ }
            } else {
              try { parsed = JSON.parse(text); } catch { /* not JSON */ }
            }
            resolve({ status: res.statusCode ?? 0, text, headers: res.headers, body: parsed });
          });
        });
        r.on("error", reject);
        if (payload) r.write(payload);
        r.end();
      });

    // One MCP session; the IP and User-Agent are per call (the counter keys on req.ip, not the session).
    const accept = { accept: "application/json, text/event-stream" };
    const init = await request("POST", "/mcp", "198.18.0.1", accept, {
      jsonrpc: "2.0", id: 1, method: "initialize",
      params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "rfb-mcp-email-reveal-test", version: "0.0.0" } },
    });
    const sid = String(init.headers["mcp-session-id"] ?? "");
    ok(init.status === 200 && sid !== "", `setup: MCP initialize over HTTP (status ${init.status})`);
    await request("POST", "/mcp", "198.18.0.1", { ...accept, "mcp-session-id": sid }, { jsonrpc: "2.0", method: "notifications/initialized" });
    let rpcId = 10;
    const rpc = (method: string, params: unknown, ip: string, headers: Record<string, string> = {}) =>
      request("POST", "/mcp", ip, { ...accept, "mcp-session-id": sid, ...headers }, { jsonrpc: "2.0", id: rpcId++, method, params });
    const callTool = async (name: string, args: unknown, ip: string, headers: Record<string, string> = {}): Promise<string> => {
      const r = await rpc("tools/call", { name, arguments: args }, ip, headers);
      return String(r.body?.result?.content?.[0]?.text ?? `no tool text: ${r.status} ${r.text.slice(0, 200)}`);
    };
    const ua = (u: string) => ({ "user-agent": u });

    // The same handlers with no HTTP request in reach (the duck-typed server of the replay tests).
    const tools = new Map<string, (args: any, extra?: any) => Promise<any>>();
    const resources = new Map<string, (uri: URL) => Promise<any>>();
    mcp.registerTools({
      registerTool(name: string, _config: any, handler: any) { tools.set(name, handler); },
      resource(name: string, _uri: string, _meta: any, handler: any) { resources.set(name, handler); },
      prompt() {}, registerResource() {}, registerPrompt() {},
    } as any, () => "test-client", () => undefined);
    const direct = async (name: string, args: unknown) => String((await tools.get(name)!(args))?.content?.[0]?.text ?? "");

    // ── surfaces ──────────────────────────────────────────────────────────
    const info = (id: string, ip: string, h?: Record<string, string>) => callTool("lokal_info", { agentId: id }, ip, h);
    const DISCOVER_ARGS = { categories: ["vegetables"], lat: 60.63, lng: 6.42, maxDistanceKm: 30, limit: 50 };
    const SEARCH_ARGS = { query: "grønnsaker Voss", limit: 50 };
    const discover = (ip: string, h?: Record<string, string>) => callTool("lokal_discover", DISCOVER_ARGS, ip, h);
    const search = (ip: string, h?: Record<string, string>) => callTool("lokal_search", SEARCH_ARGS, ip, h);
    const cart = require("../services/cart-service") as typeof import("../services/cart-service");
    const newCart = (ids: string[]) => {
      const { cart_id, buyer_ref } = cart.createCart();
      for (const id of ids) {
        const w = cart.addCartWish(cart_id, "poteter", 1);
        if (!w.success) throw new Error("addCartWish failed: " + w.error);
        const c = cart.chooseCartWishOffer(cart_id, w.wish.id, { agentId: id });
        if (!c.success) throw new Error("chooseCartWishOffer failed: " + c.error);
      }
      return { cart_id, buyer_ref };
    };
    const cartSubmit = (ids: string[], ip: string, h?: Record<string, string>) => callTool("lokal_cart_submit", newCart(ids), ip, h);
    const cartDirect = (ids: string[]) => direct("lokal_cart_submit", newCart(ids));
    /** A cart answer without its per-cart ids, so two submits compare byte for byte. */
    const cartComparable = (text: string) => text.replace(/"(cart_id|buyer_ref|id|created_at|submitted_at)": "[^"]*"/g, '"$1": "…"');
    const handoffEmails = (text: string) => { try { return (JSON.parse(text).contact_handoffs as any[]).map((h) => h.email); } catch { return `unparsable: ${text.slice(0, 120)}`; } };
    /** The producers of a list text with an ✉️ entry, in the order shown. */
    const listedEmails = (text: string) => [...text.matchAll(/✉️ (\S+)/gu)].map((m) => m[1]);
    const listedNames = (text: string) => [...text.matchAll(/^\*\*\d+\. (.+?)\*\*/gm)].map((m) => m[1]);

    // ── O: switch off ─────────────────────────────────────────────────────
    const INFO_IDS = [...P.map((p) => p.id), ...MASS.slice(0, 5).map((p) => p.id), EMAIL_ONLY.id, NOEMAIL.id];
    const offInfo = new Map<string, string>();
    let offDiscover = "";
    let offSearch = "";
    let offCart = "";
    const CART_IDS = [P[0]!.id, P[1]!.id, EMAIL_ONLY.id];
    for (const off of [undefined, "off"]) {
      switchOff(off);
      freshGuard(1);
      const tag = off ?? "unset";
      const ip = off === undefined ? "203.0.113.10" : "203.0.113.11";
      let allEmail = true;
      let same = true;
      for (const id of INFO_IDS) {
        const t = await info(id, ip);
        const want = emailOf.get(id);
        if (want ? !t.includes(`✉️ ${want}`) : t.includes("✉️")) allEmail = false;
        if (off === undefined) {
          offInfo.set(id, t);
          if (t !== await direct("lokal_info", { agentId: id })) same = false;
        } else if (t !== offInfo.get(id)) same = false;
      }
      ok(allEmail, `O1 (${tag}): switch off, limit 1 -> lokal_info gives each of ${INFO_IDS.length - 1} producers its ✉️ line to one IP`);
      ok(same, off === undefined
        ? "O2 (unset): each lokal_info text byte-identical to the handler's with no request in reach"
        : "O2 (off): each lokal_info text byte-identical to switch unset");
      const d = await discover(ip);
      const s = await search(ip);
      ok(listedEmails(d).length >= 20, `O3 (${tag}): lokal_discover lists ≥ 20 ✉️ entries with limit 1 (${listedEmails(d).length})`);
      ok(listedEmails(s).length >= 20, `O4 (${tag}): lokal_search lists ≥ 20 ✉️ entries with limit 1 (${listedEmails(s).length})`);
      const c = await cartSubmit(CART_IDS, ip);
      eq(handoffEmails(c), CART_IDS.map((id) => emailOf.get(id)), `O5 (${tag}): lokal_cart_submit's contact_handoffs carry every e-mail`);
      if (off === undefined) {
        offDiscover = d; offSearch = s; offCart = c;
        eq(d, await direct("lokal_discover", DISCOVER_ARGS), "O6: lokal_discover text byte-identical to the handler's with no request in reach");
        eq(s, await direct("lokal_search", SEARCH_ARGS), "O7: lokal_search text byte-identical to the handler's with no request in reach");
        eq(cartComparable(c), cartComparable(await cartDirect(CART_IDS)), "O8: lokal_cart_submit text byte-identical to the handler's with no request in reach");
      } else {
        eq([d === offDiscover, s === offSearch, cartComparable(c) === cartComparable(offCart)], [true, true, true], "O6 (off): lists and cart byte-identical to switch unset");
      }
      eq(await info(P[0]!.id, ip, ua(CCBOT)), offInfo.get(P[0]!.id), `O9 (${tag}): CCBot gets the same lokal_info text`);
      eq(await info(P[0]!.id, ip, { "x-test-no-ip": "1" }), offInfo.get(P[0]!.id), `O10 (${tag}): no usable IP gets the same lokal_info text`);
    }
    eq(logLines, [], "O11: switch off -> the guard logs nothing");
    switchOn();
    freshGuard(1);
    {
      // Nothing was counted while off: the store is fresh here anyway, so
      // count in a store that saw the switch-off calls instead.
      switchOff();
      await info(P[0]!.id, "203.0.113.12");
      switchOn();
      eq(await info(P[1]!.id, "203.0.113.12"), offInfo.get(P[1]!.id), "O12: calls with the switch off spend no budget (limit 1, then the first switch-on call gets the e-mail)");
    }

    // ── U: switch on, under the limit ─────────────────────────────────────
    freshGuard(1000);
    {
      const ip = "203.0.113.20";
      let same = true;
      for (const id of INFO_IDS) if (await info(id, ip) !== offInfo.get(id)) same = false;
      ok(same, "U1: switch on, under the limit -> every lokal_info text byte-identical to switch off");
      eq(await discover(ip), offDiscover, "U2: ... lokal_discover byte-identical to switch off");
      eq(await search(ip), offSearch, "U3: ... lokal_search byte-identical to switch off");
      eq(cartComparable(await cartSubmit(CART_IDS, ip)), cartComparable(offCart), "U4: ... lokal_cart_submit byte-identical to switch off");
    }

    // ── L: switch on, over the limit ──────────────────────────────────────
    freshGuard(2);
    {
      const ip = "198.51.100.40";
      const got = await Promise.all([P[0]!, P[1]!, P[2]!].map(async (p) => info(p.id, ip)));
      eq(got.slice(0, 2), [offInfo.get(P[0]!.id), offInfo.get(P[1]!.id)], "L1: limit 2 -> the first 2 lokal_info texts byte-identical to switch off");
      eq(got[2], dropInfoEmail(offInfo.get(P[2]!.id)!), "L2: ... the third: the switch-off text with only the ✉️ line left out");
      ok(got[2] !== offInfo.get(P[2]!.id) && !got[2]!.includes(P[2]!.email), "L3: ... the address is nowhere in it");
      eq(await info(EMAIL_ONLY.id, ip), dropInfoEmail(offInfo.get(EMAIL_ONLY.id)!), "L4: an e-mail-only producer over the limit -> no «## Kontakt» at all (as without an e-mail)");
      ok(!offInfo.get(EMAIL_ONLY.id)!.includes("## Kontakt") || !(await info(EMAIL_ONLY.id, ip)).includes("## Kontakt"), "L5: ... the empty «## Kontakt» is gone");
      eq(await info(NOEMAIL.id, ip), offInfo.get(NOEMAIL.id), "L6: a producer without an e-mail -> byte-identical to switch off");
      eq(await info(P[0]!.id, ip), offInfo.get(P[0]!.id), "L7: a repeat view of an allowed producer -> still the e-mail (free)");
      eq(await info(P[2]!.id, "198.51.100.41"), offInfo.get(P[2]!.id), "L8: another IP has its own budget");
      // cart: limit 2 over three handoffs
      freshGuard(2);
      const c = await cartSubmit([P[0]!.id, P[1]!.id, P[2]!.id], "198.51.100.42");
      eq(handoffEmails(c), [P[0]!.email, P[1]!.email, null], "L9: lokal_cart_submit, limit 2 -> the third handoff's email null");
      const parsed = JSON.parse(c);
      eq(Object.keys(parsed.contact_handoffs[2]), Object.keys(parsed.contact_handoffs[0]), "L10: ... same keys (no new field)");
      freshGuard(0);
      const c0 = await cartSubmit(CART_IDS, "198.51.100.43");
      eq(cartComparable(c0), cartComparable(offCart).replace(new RegExp(CART_IDS.map((id) => reEscape(JSON.stringify(emailOf.get(id)))).join("|"), "g"), "null"),
        "L11: limit 0 -> the switch-off cart text with each handoff e-mail null and nothing else changed");
    }

    // ── M: lists count per producer, in the order shown ───────────────────
    {
      const offD = listedEmails(offDiscover);
      const offS = listedEmails(offSearch);
      for (const k of [1, 3, 7]) {
        freshGuard(k);
        const d = await discover(`198.51.100.${50 + k}`);
        eq(listedEmails(d), offD.slice(0, k), `M1.${k}: lokal_discover, limit ${k} -> exactly the first ${k} producers with an e-mail keep their ✉️ entry`);
        eq(d, offD.slice(k).reduce((t, e) => dropListEmail(t, e!), offDiscover), `M2.${k}: ... the switch-off text with only the other ✉️ entries removed`);
        freshGuard(k);
        const s = await search(`198.51.100.${60 + k}`);
        eq(listedEmails(s), offS.slice(0, k), `M3.${k}: lokal_search, limit ${k} -> exactly the first ${k} shown producers with an e-mail keep theirs`);
        eq(s, offS.slice(k).reduce((t, e) => dropListEmail(t, e!), offSearch), `M4.${k}: ... the switch-off text with only the other ✉️ entries removed`);
      }
      freshGuard(3);
      const ip = "198.51.100.70";
      await discover(ip);
      const again = await discover(ip);
      eq(listedEmails(again), offD.slice(0, 3), "M5: the same list again -> the same 3 (repeat views free, no new ones)");
      eq(listedEmails(await search(ip)).filter((e) => !offD.slice(0, 3).includes(e)), [], "M6: lokal_search after it -> only those 3 (one budget for both lists)");
      // 200 lokal_info calls from one IP over the 35 producers with an e-mail.
      freshGuard(5);
      const seen = new Set<string>();
      const withEmail = fixture.map((p) => p.id);
      for (let i = 0; i < 200; i++) {
        const t = await info(withEmail[i % withEmail.length]!, "198.51.100.71");
        for (const e of emailsIn(t)) seen.add(e);
      }
      eq(seen.size, 5, "M7: 200 lokal_info calls from one IP (limit 5) -> e-mail for exactly 5 producers");
    }

    // ── N: no e-mail, no budget ───────────────────────────────────────────
    {
      freshGuard(1);
      await info(NOEMAIL.id, "198.51.100.80");
      eq(await info(P[0]!.id, "198.51.100.80"), offInfo.get(P[0]!.id), "N1: lokal_info of a producer without an e-mail spends no budget");
      freshGuard(1);
      const c = await cartSubmit([NOEMAIL.id, P[1]!.id], "198.51.100.81");
      eq(handoffEmails(c), [null, P[1]!.email], "N2: lokal_cart_submit: a handoff without an e-mail before one with -> no budget spent on it");
      const names = listedNames(offDiscover);
      const noIdx = names.indexOf(NOEMAIL.name);
      ok(noIdx >= 0, `N3: the producer without an e-mail is listed by lokal_discover (at ${noIdx})`);
      const before = listedNames(offDiscover).slice(0, noIdx).filter((n) => fixture.some((p) => p.name === n)).length;
      const offD = listedEmails(offDiscover);
      ok(before < offD.length, "N4: ... and producers with an e-mail come after it");
      freshGuard(before + 1);
      eq(listedEmails(await discover("198.51.100.82")), offD.slice(0, before + 1),
        `N5: lokal_discover, limit ${before + 1} -> the producer without an e-mail (at ${noIdx}) costs nothing: ${before + 1} ✉️ entries`);
    }

    // ── C: CCBot ──────────────────────────────────────────────────────────
    freshGuard(30);
    {
      const ip = "192.0.2.50";
      eq(await info(P[0]!.id, ip, ua(CCBOT)), dropInfoEmail(offInfo.get(P[0]!.id)!), "C1: CCBot, first call -> lokal_info without the ✉️ line");
      eq(listedEmails(await discover(ip, ua(CCBOT))), [], "C2: CCBot -> lokal_discover without any ✉️ entry");
      eq(listedEmails(await search(ip, ua(CCBOT))), [], "C3: CCBot -> lokal_search without any ✉️ entry");
      eq(handoffEmails(await cartSubmit(CART_IDS, ip, ua(CCBOT))), [null, null, null], "C4: CCBot -> lokal_cart_submit handoffs without e-mail");
      process.env.EMAIL_REVEAL_PER_IP_PER_HOUR = "1";
      eq(await info(P[1]!.id, ip), offInfo.get(P[1]!.id), "C5: the same IP as a browser, limit 1 -> the e-mail (CCBot's calls spent nothing)");
    }

    // ── S: one counter with REST and the profile page ─────────────────────
    {
      freshGuard(2);
      const ip = "198.51.100.90";
      const card0 = await request("GET", `/api/marketplace/agents/${P[0]!.id}/card`, ip, { accept: "application/json" });
      const card1 = await request("GET", `/api/marketplace/agents/${P[1]!.id}/card`, ip, { accept: "application/json" });
      eq([card0.body?.contact?.email, card1.body?.contact?.email], [P[0]!.email, P[1]!.email], "S1: REST card gives 2 e-mails (limit 2)");
      eq(await info(P[2]!.id, ip), dropInfoEmail(offInfo.get(P[2]!.id)!), "S2: ... then lokal_info of a third producer -> withheld (one budget with REST)");
      eq(await info(P[0]!.id, ip), offInfo.get(P[0]!.id), "S3: ... lokal_info of a producer REST already gave -> free");
      freshGuard(1);
      const ip2 = "198.51.100.91";
      eq(await info(P[0]!.id, ip2), offInfo.get(P[0]!.id), "S4: lokal_info first (limit 1) -> the e-mail");
      const card = await request("GET", `/api/marketplace/agents/${P[1]!.id}/card`, ip2, { accept: "application/json" });
      eq(card.body?.contact?.email, undefined, "S5: ... then REST card of another producer -> withheld (MCP spent the budget)");
      freshGuard(1);
      const ip3 = "198.51.100.92";
      const page = await request("GET", `/produsent/${slugify(P[0]!.name)}`, ip3, { accept: "text/html" });
      ok(page.status === 200 && page.text.includes(`mailto:${P[0]!.email}`), `S6: the profile page (limit 1) shows the e-mail (status ${page.status})`);
      eq(await info(P[1]!.id, ip3), dropInfoEmail(offInfo.get(P[1]!.id)!), "S7: ... then lokal_info of another producer -> withheld (one budget with the profile page)");
      eq(listedEmails(await discover(ip3)), [P[0]!.email], "S8: ... and lokal_discover keeps only the profile page's producer");
    }

    // ── T: S-A4 trap block ────────────────────────────────────────────────
    {
      freshGuard(30);
      const ip = "198.51.100.95";
      const trapReq = { ip, headers: { "user-agent": BROWSER } } as any;
      eq(guard.recordEmailRevealTrapHit(trapReq, "rfb"), "blocked", "T1: a trap hit blocks the IP on rfb");
      eq(await info(P[0]!.id, ip), dropInfoEmail(offInfo.get(P[0]!.id)!), "T2: the blocked IP -> lokal_info without the ✉️ line");
      eq(listedEmails(await discover(ip)), [], "T3: ... lokal_discover without any ✉️ entry");
      eq(handoffEmails(await cartSubmit(CART_IDS, ip)), [null, null, null], "T4: ... lokal_cart_submit handoffs without e-mail");
      eq(await info(P[0]!.id, "198.51.100.96"), offInfo.get(P[0]!.id), "T5: another IP is unaffected");
      ok(logLines.some((l) => l.includes('"reason":"trap_blocked"')), "T6: the withheld log line says trap_blocked");
    }

    // ── A: S-A2 verified AI reader (ChatGPT-User, OpenAI's list injected) ──
    {
      const { AI_READER_IP_LISTS } = require("../services/email-reveal-ai-readers") as typeof import("../services/email-reveal-ai-readers");
      const listUrl = AI_READER_IP_LISTS["openai-chatgpt-user"].url;
      const listJson = JSON.stringify({ creationTime: "2026-11-01T00:00:00.000000", prefixes: [{ ipv4Prefix: "198.51.100.128/28" }] });
      const fetched: string[] = [];
      aiReaderOpts = {
        resolver: {
          reverse: async () => { throw Object.assign(new Error("ENOTFOUND"), { code: "ENOTFOUND" }); },
          resolve4: async () => [], resolve6: async () => [],
        },
        ipListFetcher: async (url: string) => {
          fetched.push(url);
          return new Response(url === listUrl ? listJson : "not found", { status: url === listUrl ? 200 : 404 }) as any;
        },
      } as any;
      freshGuard(1);
      process.env.EMAIL_REVEAL_AI_READER_PER_HOUR = "4";
      const listed = "198.51.100.130";
      const outside = "198.51.100.200";
      // First call: list not loaded yet -> base limit for that call; the fetch starts in the background.
      await info(P[0]!.id, listed, ua(CHATGPT_USER));
      await guard.__emailRevealAiReadersSettledForTesting();
      const got = [];
      for (const p of [P[1]!, P[2]!, MASS[0]!, MASS[1]!]) got.push(emailsIn(await info(p.id, listed, ua(CHATGPT_USER))).length);
      eq(got, [1, 1, 1, 0], "A1: ChatGPT-User from an IP on OpenAI's list -> the AI-reader limit (4), then withheld");
      ok(fetched.includes(listUrl), "A2: ... verified against the injected list");
      const fromOutside = [];
      for (const p of [P[0]!, P[1]!]) fromOutside.push(emailsIn(await info(p.id, outside, ua(CHATGPT_USER))).length);
      eq(fromOutside, [1, 0], "A3: the same User-Agent from an IP outside the list -> the base limit (1)");
      delete process.env.EMAIL_REVEAL_AI_READER_PER_HOUR;
      aiReaderOpts = undefined as any;
    }

    // ── N: MCP 2026-07-28, no session ─────────────────────────────────────
    freshGuard(1);
    {
      process.env[MCP_MODERN_ERA_ENV] = "1";
      const modernInfo = async (id: string, ip: string) => {
        const [body, headers] = modernMcpRequest("tools/call", { name: "lokal_info", arguments: { agentId: id } });
        const r = await request("POST", "/mcp", ip, { ...accept, ...headers }, body);
        return String(r.body?.result?.content?.[0]?.text ?? `no tool text: ${r.status} ${r.text.slice(0, 200)}`);
      };
      eq(await modernInfo(P[0]!.id, "198.51.100.97"), offInfo.get(P[0]!.id), "N1: the new form shows the e-mail within the limit");
      eq(await modernInfo(P[1]!.id, "198.51.100.97"), dropInfoEmail(offInfo.get(P[1]!.id)!), "N2: ... and leaves it out over the limit");
      eq(await info(P[1]!.id, "198.51.100.97"), dropInfoEmail(offInfo.get(P[1]!.id)!), "N3: ... on the same count as a session from that IP");
      delete process.env[MCP_MODERN_ERA_ENV];
    }

    // ── H: switch on, no request in reach / no usable IP ──────────────────
    freshGuard(30);
    {
      eq(await direct("lokal_info", { agentId: P[0]!.id }), dropInfoEmail(offInfo.get(P[0]!.id)!), "H1: switch on, no request in reach -> lokal_info without the ✉️ line");
      eq(listedEmails(await direct("lokal_discover", DISCOVER_ARGS)), [], "H2: ... lokal_discover without any ✉️ entry");
      eq(handoffEmails(await cartDirect(CART_IDS)), [null, null, null], "H3: ... lokal_cart_submit handoffs without e-mail");
      eq(await info(P[0]!.id, "198.51.100.99", { "x-test-no-ip": "1" }), dropInfoEmail(offInfo.get(P[0]!.id)!), "H4: no usable req.ip -> no e-mail");
      // F1-3: a tools/call with an id this process does not know is answered without a session; the request is in reach there too.
      process.env.EMAIL_REVEAL_PER_IP_PER_HOUR = "1";
      const stale = { ...accept, "mcp-session-id": "00000000-0000-4000-8000-000000000000" };
      const statelessText = async (id: string, ip: string) => {
        const r = await request("POST", "/mcp", ip, stale, { jsonrpc: "2.0", id: rpcId++, method: "tools/call", params: { name: "lokal_info", arguments: { agentId: id } } });
        return String(r.body?.result?.content?.[0]?.text ?? `no tool text: ${r.status} ${r.text.slice(0, 200)}`);
      };
      eq(await statelessText(P[0]!.id, "198.51.100.98"), offInfo.get(P[0]!.id), "H5: switch on, an unknown session id (served without a session), under the limit -> the e-mail");
      eq(await statelessText(P[1]!.id, "198.51.100.98"), dropInfoEmail(offInfo.get(P[1]!.id)!), "H6: ... over the limit (1) -> withheld");
    }

    // ── D: S-D2 contact-form-only producer ────────────────────────────────
    {
      testDb.prepare("UPDATE agents SET contact_form_only = 1 WHERE id = ?").run(P[0]!.id);
      switchOff();
      freshGuard(1);
      eq(await info(P[0]!.id, "198.51.100.100"), offInfo.get(P[0]!.id), "D1: both switches off -> the flagged producer's text as before (flag not read)");
      process.env.CONTACT_FORM_RFB = "on";
      eq(await info(P[0]!.id, "198.51.100.100"), dropInfoEmail(offInfo.get(P[0]!.id)!), "D2: CONTACT_FORM_RFB on (guard off) -> no ✉️ line for the flagged producer");
      eq(await info(P[1]!.id, "198.51.100.100"), offInfo.get(P[1]!.id), "D3: ... an unflagged producer as before");
      eq(listedEmails(await discover("198.51.100.100")), listedEmails(offDiscover).filter((e) => e !== P[0]!.email), "D4: ... lokal_discover without the flagged producer's ✉️ entry only");
      eq(handoffEmails(await cartSubmit(CART_IDS, "198.51.100.100")), [null, P[1]!.email, EMAIL_ONLY.email], "D5: ... lokal_cart_submit: the flagged handoff's email null");
      switchOn();
      freshGuard(1);
      eq(await info(P[0]!.id, "198.51.100.101"), dropInfoEmail(offInfo.get(P[0]!.id)!), "D6: both on -> the flagged producer withheld");
      eq(await info(P[1]!.id, "198.51.100.101"), offInfo.get(P[1]!.id), "D7: ... and it spent no budget (limit 1, the next producer gets its e-mail)");
      testDb.prepare("UPDATE agents SET contact_form_only = 0 WHERE id = ?").run(P[0]!.id);
      delete process.env.CONTACT_FORM_RFB;
    }

    // ── R: the lokal://producers/{agentId} resource ──────────────────────
    {
      switchOff();
      freshGuard(30);
      const real = await rpc("resources/read", { uri: `lokal://producers/${P[0]!.id}` }, "198.51.100.110");
      ok(!!real.body?.error && !real.body?.result, `R1: resources/read with a real id is not served (error ${JSON.stringify(real.body?.error?.message ?? null)})`);
      ok(!real.text.includes(P[0]!.email), "R2: ... and carries no e-mail");
      const literal = await rpc("resources/read", { uri: "lokal://producers/{agentId}" }, "198.51.100.110");
      ok(!!literal.body?.error && !literal.body?.result,
        "R3: the literal template URI is not served either (the SDK looks up the parsed URI, braces percent-encoded): the resource is unreachable");
      // The handler itself, called with a real id (as a ResourceTemplate would).
      const handler = resources.get("producer-detail")!;
      const read = async () => JSON.parse(String((await handler(new URL(`lokal://producers/${P[0]!.id}`)))?.contents?.[0]?.text ?? "null"));
      const offRes = await read();
      eq(offRes?.knowledge?.email, P[0]!.email, "R4: handler, switch off -> knowledge.email");
      switchOn();
      freshGuard(30);
      const onRes = await read();
      eq(onRes?.knowledge?.email, null, "R5: handler, switch on, no request in reach -> knowledge.email null (as without one)");
      eq(JSON.stringify({ ...offRes, knowledge: { ...offRes.knowledge, email: null } }), JSON.stringify(onRes), "R6: ... nothing else changed");
      const req = { ip: "198.51.100.111", headers: { "user-agent": BROWSER } } as any;
      eq((await mcp.withRfbMcpRequest(req, read))?.knowledge?.email, P[0]!.email, "R7: handler with a request under the limit -> knowledge.email");
    }

    // ── G: log lines ──────────────────────────────────────────────────────
    ok(logLines.length > 0, `G1: the guard logged withheld e-mails (${logLines.length} lines)`);
    eq(logLines.filter((l) => emailsIn(l).length > 0 || /@/.test(l)), [], "G2: no log line carries an e-mail address");
    eq(logLines.filter((l) => /\b(192\.0\.2|198\.51\.100|203\.0\.113)\.\d+/.test(l)), [], "G3: no log line carries an IP");
  } catch (err: any) {
    failed++;
    failures.push("rfb mcp email reveal: unexpected error: " + String(err?.stack || err?.message || err));
  } finally {
    console.log = prevConsoleLog;
    if (closeHttp) await closeHttp();
    guard.__resetEmailRevealGuardForTesting();
    for (const k of envKeys) {
      if (prevEnv[k] === undefined) delete process.env[k];
      else process.env[k] = prevEnv[k];
    }
    clearRegistry();
    if (prevMainDb) initMod.__setDbForTesting(prevMainDb as any);
    testDb.close();
  }

  return { passed, failed, failures };
}

// Standalone runner: `npx tsx src/routes/rfb-mcp-email-reveal.test.ts`
if (require.main === module) {
  runRfbMcpEmailRevealTests({ log: process.argv.includes("--verbose") }).then((summary) => {
    console.log(`\n${summary.passed} passed, ${summary.failed} failed`);
    for (const f of summary.failures) console.log(f);
    process.exit(summary.failed > 0 ? 1 : 0);
  });
}
