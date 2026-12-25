/**
 * mcp-modern-era.test.ts — MCP 2026-07-28 beside the handshake versions
 * (services/mcp-modern-era.ts; A2A dev-request
 * 2026-07-13-mcp-2026-spec-server-card, criterion 1).
 *
 * The three real /mcp routers over real HTTP, each behind the usage logger as
 * in index.ts, RFB behind its exported rate limits too:
 *   off    With the flag off a request in the new form is answered exactly as
 *          before it existed, and version 2 of the SDK is not loaded.
 *   a      The answers: server/discover, the lists, tool calls, resources and
 *          errors are the ones a session in the older form gets.
 *   b      Requests that do not agree with themselves are refused; nothing in
 *          the older form is taken over.
 *   c      Usage log: who asks, from `params._meta`, also with the flag off.
 *   d      Rate limits: a bucket of its own, side-effect quota unchanged.
 *   e      What the discovery surfaces declare, and CORS.
 *   f      What a tool is handed, and that nothing is left open.
 *
 * Standalone: npx tsx src/services/mcp-modern-era.test.ts
 * Wired into `npm test` from tests/test.ts (runSerial).
 */

import express from "express";
import http from "node:http";
import type { AddressInfo } from "node:net";
import Database from "better-sqlite3";
import * as initMod from "../database/init";
import { seedRfbApiEmailFixture } from "../routes/rfb-api-email-reveal.test";
import {
  isModernMcpMessage, mcpEnvelopeClient, mcpProtocolDeclaration, MCP_MODERN_ERA_ENV, MCP_MODERN_ERA_FIRST_VERSION,
} from "./mcp-protocol-version";

export interface TestSummary {
  passed: number;
  failed: number;
  failures: string[];
}

const NEW = MCP_MODERN_ERA_FIRST_VERSION;
const CLIENT = { name: "modern-era-test", version: "3.1" };

interface Answer { status: number; headers: http.IncomingHttpHeaders; text: string; json: any }

function post(port: number, host: string, body: unknown, headers: Record<string, string> = {}): Promise<Answer> {
  const data = JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: "127.0.0.1", port, path: `/${host}`, method: "POST",
      headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(data), Accept: "application/json, text/event-stream", ...headers },
    }, (res) => {
      let text = "";
      res.setEncoding("utf8");
      res.on("data", (c) => { text += c; });
      res.on("end", () => {
        const line = text.split("\n").filter((l) => l.startsWith("data:")).pop();
        let json: any;
        try { json = JSON.parse(line ? line.slice(5) : text); } catch { json = undefined; }
        resolve({ status: res.statusCode ?? 0, headers: res.headers, text, json });
      });
    });
    req.on("error", reject);
    req.end(data);
  });
}

/** A request in the new form, body and headers. */
export function modernMcpRequest(method: string, params: Record<string, unknown> = {}, client: unknown = CLIENT): [unknown, Record<string, string>] {
  const name = params.name ?? params.uri;
  return [
    {
      jsonrpc: "2.0", id: 1, method,
      params: {
        ...params,
        _meta: { "io.modelcontextprotocol/protocolVersion": NEW, "io.modelcontextprotocol/clientInfo": client, "io.modelcontextprotocol/clientCapabilities": {} },
      },
    },
    { "MCP-Protocol-Version": NEW, "Mcp-Method": method, ...(typeof name === "string" ? { "Mcp-Name": name } : {}) },
  ];
}

const modern = modernMcpRequest;

/** A result without what only the new form has. */
function content(result: any): unknown {
  if (!result) return result;
  const { resultType: _r, ttlMs: _t, cacheScope: _c, _meta, ...rest } = result;
  const { "io.modelcontextprotocol/serverInfo": _s, ...meta } = _meta ?? {};
  return Object.keys(meta).length ? { ...rest, _meta: meta } : rest;
}

const VERTICALS = [
  {
    label: "rfb", route: "../routes/mcp", tool: "lokal_search",
    requests: [
      ["tools/list", {}], ["resources/list", {}], ["resources/templates/list", {}],
      ["tools/call", { name: "lokal_search", arguments: { query: "honning" } }],
      ["tools/call", { name: "lokal_search", arguments: { query: "grønnsaker Voss" } }],
      ["tools/call", { name: "lokal_info", arguments: { agentId: "rer-p1" } }],
      ["tools/call", { name: "lokal_search", arguments: {} }],
      ["tools/call", { name: "lokal_info", arguments: { agentId: "finnes-ikke" } }],
      ["tools/call", { name: "finnes_ikke", arguments: {} }],
      ["resources/read", { uri: "finnes://ikke" }],
      ["prompts/list", {}],
    ],
  },
  {
    label: "experiences", route: "../routes/experiences-mcp", tool: "discover_experiences",
    requests: [["tools/list", {}], ["resources/list", {}], ["tools/call", { name: "list_experience_categories", arguments: {} }], ["tools/call", { name: "discover_gardssalg", arguments: {} }]],
  },
  {
    label: "dental", route: "../routes/dental-mcp", tool: "tannlege_search",
    requests: [["tools/list", {}], ["resources/list", {}], ["tools/call", { name: "tannlege_stats", arguments: {} }], ["tools/call", { name: "tannlege_search", arguments: { query: "Oslo" } }]],
  },
] as Array<{ label: "rfb" | "experiences" | "dental"; route: string; tool: string; requests: Array<[string, Record<string, unknown>]> }>;

export async function runMcpModernEraTests(opts: { log?: boolean } = {}): Promise<TestSummary> {
  const log = opts.log ?? false;
  let passed = 0;
  let failed = 0;
  const failures: string[] = [];
  const ok = (cond: boolean, label: string): void => {
    if (cond) { passed++; if (log) console.log(`  ok ${label}`); }
    else { failed++; failures.push(`✗ ${label}`); if (log) console.log(`  ✗ ${label}`); }
  };
  const eq = (actual: unknown, expected: unknown, label: string): void =>
    ok(JSON.stringify(actual) === JSON.stringify(expected), `${label} (expected ${JSON.stringify(expected)?.slice(0, 300)}, got ${JSON.stringify(actual)?.slice(0, 300)})`);

  const keep = new Map(["DENTAL_DB_PATH", "EXPERIENCES_DB_PATH", "DB_PATH", "MCP_RATE_LIMIT_GOOGLE_RANGES_ENABLED", MCP_MODERN_ERA_ENV].map((k) => [k, process.env[k]]));
  for (const k of ["DENTAL_DB_PATH", "EXPERIENCES_DB_PATH", "DB_PATH"]) process.env[k] = ":memory:";
  const prevDb = initMod.getDb();
  const db = new Database(":memory:");
  const warn = console.warn;
  const registry = (require("./marketplace-registry") as any).marketplaceRegistry;
  const clearRegistry = () => { registry._agentsCache = null; registry._statsCache = null; registry._slugIdMap = null; };
  let server: http.Server | undefined;
  try {
    initMod.__setDbForTesting(db as any);
    initMod.__initSchemaForTesting(db as any);
    seedRfbApiEmailFixture(db);
    clearRegistry();
    const { mcpUsageLogger } = require("./mcp-usage-logger") as typeof import("./mcp-usage-logger");
    const limits = require("../middleware/mcp-rate-limit") as typeof import("../middleware/mcp-rate-limit");
    const app = express();
    app.set("trust proxy", true);
    app.use(express.json());
    app.use((req, _res, next) => { if (req.headers["x-test-key"]) req.consumerKeyId = 20260728; next(); });
    for (const v of VERTICALS) {
      const chain = v.label === "rfb" ? [limits.mcpIpEmergencyBrakeLimiter, limits.mcpPrimaryLimiter, limits.mcpCartToolLimiter] : [];
      app.use(`/${v.label}`, ...chain, mcpUsageLogger("mcp", v.label), (require(v.route) as { default: express.Router }).default);
    }
    app.use("/a2a-log", mcpUsageLogger("a2a", "rfb"), (_req, res) => { res.json({}); });
    // A server of our own, to see what a tool and a resource are handed (f).
    const { McpServer } = require("@modelcontextprotocol/sdk/server/mcp.js") as typeof import("@modelcontextprotocol/sdk/server/mcp.js");
    const { McpError } = require("@modelcontextprotocol/sdk/types.js") as typeof import("@modelcontextprotocol/sdk/types.js");
    const { serveModernMcpRequest } = require("./mcp-modern-era") as typeof import("./mcp-modern-era");
    const { z } = require("zod") as typeof import("zod");
    let closed = 0;
    let started = () => undefined as void;
    app.post("/own", async (req, res) => {
      const served = await serveModernMcpRequest(req, res, () => {
        const one = new McpServer({ name: "own", version: "1" });
        one.registerTool("who", { inputSchema: {} }, async (_args: unknown, extra: any) => ({
          content: [{ type: "text", text: JSON.stringify([extra.requestInfo?.headers?.["user-agent"], one.server.getClientVersion()]) }],
        }));
        one.registerTool("session", { inputSchema: {}, outputSchema: { id: z.string() } }, async (_args: unknown, extra: any) => ({
          content: [], structuredContent: { id: String(extra.sessionId) },
        }));
        one.registerTool("slow", { inputSchema: {} }, async () => { started(); return await new Promise<never>(() => undefined); });
        one.registerResource("bad", "own://bad", {}, async () => { throw new McpError(-32050, "gone", { uri: "own://bad" }); });
        one.server.onclose = () => { closed++; };
        return one;
      });
      if (!served) res.status(418).end();
    });
    server = http.createServer(app);
    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;
    // An address of its own per scenario (198.18.0.0/15, for tests), so no bucket is shared with another suite.
    let addresses = Math.floor(Math.random() * 60_000);
    const address = () => { addresses++; return { "X-Forwarded-For": `198.18.${(addresses >> 8) % 256}.${addresses % 256}` }; };
    const logged = () => {
      const rows = db.prepare("SELECT vertical_id v, tool_name t, client_name c, client_version cv, status_code s, is_owner o FROM analytics_mcp_calls ORDER BY rowid").all() as Array<Record<string, unknown>>;
      db.prepare("DELETE FROM analytics_mcp_calls").run();
      return rows;
    };
    const warnings: string[] = [];
    console.warn = (...parts: unknown[]) => { warnings.push(parts.join(" ")); }; // the refusals below are logged, on purpose

    // ── off ────────────────────────────────────────────────────────────
    delete process.env[MCP_MODERN_ERA_ENV];
    const twoLoaded = () => Object.keys(require.cache).some((k) => /@modelcontextprotocol[\\/](server|node)[\\/]/.test(k));
    const loadedBefore = twoLoaded();
    for (const v of VERTICALS) {
      for (const flag of [undefined, "0", "true"]) {
        if (flag === undefined) delete process.env[MCP_MODERN_ERA_ENV]; else process.env[MCP_MODERN_ERA_ENV] = flag;
        const [body, headers] = modern("server/discover");
        const a = await post(port, v.label, body, { ...headers, ...address() });
        eq([a.status, a.json], [404, { jsonrpc: "2.0", error: { code: -32001, message: "Session not found" }, id: null }], `off1 ${v.label}, flag ${flag}: server/discover gets the 404 it always got`);
      }
      const [body, headers] = modern("tools/list");
      eq((await post(port, v.label, body, { ...headers, ...address() })).status, 404, `off2 ${v.label}: tools/list in the new form without a session is still 404`);
    }
    ok(loadedBefore || !twoLoaded(), "off3: SDK version 2 is not loaded while the flag is off");
    const offRows = logged();
    eq(offRows[0], { v: "rfb", t: "server/discover", c: CLIENT.name, cv: CLIENT.version, s: 404, o: 0 }, "off4: the usage log names the client of server/discover, also with the flag off");

    // ── a: the same answers as a session ─────────────────────────────
    process.env[MCP_MODERN_ERA_ENV] = "1";
    // How Opplevagent wrote down its last two searches, in the main database (its own can be another suite's copy).
    const callers = () => db.prepare(`SELECT json_extract(m.metadata, '$.clientIdentity') c, json_extract(m.metadata, '$.ua') ua, c.is_internal i
      FROM conversations c JOIN messages m ON m.conversation_id = c.id WHERE c.vertical_id = 'experiences' ORDER BY c.rowid DESC LIMIT 2`).all().map((x: any) => [x.c, x.ua, x.i]);
    for (const v of VERTICALS) {
      const at = { ...address(), "User-Agent": v.label === "experiences" ? "Cursor/1.0" : "ChatGPT-User/1.0" };
      const init = await post(port, v.label, { jsonrpc: "2.0", id: 0, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: CLIENT } }, at);
      const session = { ...at, "Mcp-Session-Id": String(init.headers["mcp-session-id"]) };
      ok(init.status === 200 && !!init.headers["mcp-session-id"], `a1 ${v.label}: initialize still opens a session with the flag on`);

      const found = await post(port, v.label, ...((([b, h]) => [b, { ...h, ...at }] as const)(modern("server/discover"))));
      const about = init.json?.result;
      eq([found.status, found.json?.result?.supportedVersions, found.json?.result?.resultType], [200, [NEW], "complete"], `a2 ${v.label}: server/discover answers with the version`);
      eq(found.json?.result?._meta?.["io.modelcontextprotocol/serverInfo"], about?.serverInfo, `a3 ${v.label}: … with the same name, title, version and icons as initialize`);
      eq(found.json?.result?.instructions, about?.instructions, `a4 ${v.label}: … and the same instructions`);
      ok(typeof about?.instructions === "string" && about.instructions.length > 200, `a5 ${v.label}: … which are not empty`);
      eq(found.json?.result?.capabilities, Object.fromEntries(Object.keys(about?.capabilities ?? {}).map((k) => [k, {}])), `a6 ${v.label}: … and the same kinds of content, without list changes`);
      eq([found.json?.result?.ttlMs, found.json?.result?.cacheScope], [3_600_000, "public"], `a7 ${v.label}: … that a client may keep for an hour`);
      ok(found.headers["mcp-session-id"] === undefined, `a8 ${v.label}: … and no session id`);

      for (const [method, params] of v.requests) {
        const label = `${v.label} ${method} ${params.name ?? params.uri ?? ""}`;
        const older = await post(port, v.label, { jsonrpc: "2.0", id: 1, method, params }, session);
        const newer = await post(port, v.label, ...((([b, h]) => [b, { ...h, ...at }] as const)(modern(method, params))));
        // `execution` is a field of the older form (tasks); 2026-07-28 has no such field.
        const tools = older.json?.result?.tools;
        if (method === "tools/list") {
          for (const t of tools) delete t.execution;
          ok(tools.some((t: any) => t.name === v.tool), `a9 ${v.label}: the older form lists ${v.tool}`);
          eq([newer.json?.result?.ttlMs, newer.json?.result?.cacheScope], [3_600_000, "public"], `a10 ${v.label}: the tool list may be kept for an hour`);
        }
        ok(!!(older.json?.result ?? older.json?.error), `a11 ${label}: the session answers`);
        eq(newer.json?.error ?? content(newer.json?.result), older.json?.error ?? older.json?.result, `a12 ${label}: same answer in both forms`);
        if (params.name === "lokal_info" && (params.arguments as any).agentId === "rer-p1") {
          ok(/Visprøve Gård En/.test(older.text) && /utm_source=chatgpt/.test(older.text), `a17 ${v.label}: … with a real producer and links marked with the assistant from the headers`);
        }
        if (params.name === "discover_gardssalg") {
          eq(callers(), [["Cursor", "Cursor/1.0", 0], ["Cursor", "Cursor/1.0", 0]], `a19 ${v.label}: … and the caller is written down the same way`);
          const [b, h] = modern(method, params);
          await post(port, v.label, b, { ...h, ...at, "User-Agent": "rfb-verifier/1.0" });
          eq(callers()[0]?.slice(1), ["rfb-verifier/1.0", 1], `a20 ${v.label}: … and our own calls are marked as ours`);
        }
        if (method === "tools/call") ok(newer.json?.result?.ttlMs === undefined, `a13 ${label}: … and nothing says a result may be kept`);
      }

      const uri = (await post(port, v.label, { jsonrpc: "2.0", id: 1, method: "resources/list", params: {} }, session)).json?.result?.resources?.[0]?.uri;
      if (uri) {
        const older = await post(port, v.label, { jsonrpc: "2.0", id: 1, method: "resources/read", params: { uri } }, session);
        const newer = await post(port, v.label, ...((([b, h]) => [b, { ...h, ...at }] as const)(modern("resources/read", { uri }))));
        ok(older.json?.result?.contents?.[0]?.text?.length > 0, `a14 ${v.label}: ${uri} has content`);
        eq(content(newer.json?.result), older.json?.result, `a15 ${v.label}: … the same in both forms`);
        eq([newer.json?.result?.ttlMs, newer.json?.result?.cacheScope], [0, "private"], `a18 ${v.label}: … and nobody is told to keep it`);
      } else {
        eq(v.label, "dental", `a16 ${v.label}: only Finn-tannlege has no resources`);
      }
    }

    // ── b: what is refused, and what is left alone ─────────────────────
    {
      const at = address();
      const send = (b: unknown, h: Record<string, string> = {}) => post(port, "rfb", b, { ...h, ...at });
      const [list, listHeaders] = modern("tools/list");
      const noHeaders = await send(list);
      eq([noHeaders.status, noHeaders.json?.error?.code], [400, -32020], "b1: the body says the new form, the headers do not: refused");
      const [call, callHeaders] = modern("tools/call", { name: "lokal_stats", arguments: {} });
      const wrongName = await send(call, { ...callHeaders, "Mcp-Name": "lokal_search" });
      eq([wrongName.status, wrongName.json?.error?.code], [400, -32020], "b2: Mcp-Name names another tool than the body: refused");
      const later = await send(JSON.parse(JSON.stringify(list).replace(NEW, "2099-01-01")), { ...listHeaders, "MCP-Protocol-Version": "2099-01-01" });
      eq([later.status, later.json?.error?.code, later.json?.error?.data?.supported], [400, -32022, [NEW]], "b3: a version we do not speak: refused, with the one we do");
      const listen = await send(...modern("subscriptions/listen", { notifications: { toolsListChanged: true } }));
      ok(!!listen.json?.error, "b4: a subscription is refused at once, so no connection is held open");
      const ping = await send(...modern("ping"));
      eq([ping.status, ping.json?.error?.code], [404, -32601], "b5: ping is not in the new form");
      warnings.length = 0;
      const [odd, oddHeaders] = modern("tools/list");
      await send({ ...(odd as object), method: "a\nb\u001b[31mc" }, oddHeaders);
      ok(warnings.length > 0 && warnings.every((w) => w.startsWith("[mcp-modern-era] \"") && !/[\n\u001b]/.test(w)), `b15: the caller's own text stays on one quoted line in the log (${JSON.stringify(warnings)})`);

      const note = await send({ jsonrpc: "2.0", method: "notifications/initialized" });
      eq(note.status, 404, "b6: a notification without a session is still 404");
      const bare = await send({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} });
      eq([bare.status, bare.json?.error?.code], [404, -32001], "b7: tools/list in the older form without a session is still 404");
      const init = await send({ jsonrpc: "2.0", id: 0, method: "initialize", params: { protocolVersion: NEW, capabilities: {}, clientInfo: CLIENT } }, { "MCP-Protocol-Version": NEW });
      eq([init.status, init.json?.result?.protocolVersion], [200, "2025-11-25"], "b8: initialize is the older form whatever its header says, and gets the newest version of it");
      const stale = await send({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }, { "Mcp-Session-Id": "before-a-deploy" });
      eq(stale.status, 200, "b9: an id from before a deploy is still answered without a session");
    }
    eq(isModernMcpMessage({ "mcp-protocol-version": "2025-11-25" }, { method: "tools/list" }), false, "b10: the newest older version is not the new form");
    eq(isModernMcpMessage({ "mcp-protocol-version": "newest" }, { method: "tools/list" }), false, "b11: … nor is a header that is not a date");
    eq([undefined, null, "x", [], [modern("tools/list")[0]]].map((b) => isModernMcpMessage({ "mcp-protocol-version": NEW }, b)), [false, false, false, false, false], "b12: … nor a body that is not one message");
    eq([undefined, {}, { params: { _meta: [] } }, modern("x", {}, { name: "" })[0], modern("x", {}, { name: 5 })[0]].map(mcpEnvelopeClient), [null, null, null, null, null].map(() => undefined), "b13: no client name, no client");
    eq(mcpEnvelopeClient(modern("x", {}, { name: "n", version: 2 })[0]), { name: "n" }, "b14: a version that is not text is left out");

    // ── c: the usage log ───────────────────────────────────────────────
    logged();
    {
      const at = address();
      const asks = async (method: string, params: Record<string, unknown>, client: unknown, headers: Record<string, string> = {}) => {
        const [b, h] = modern(method, params, client);
        await post(port, "rfb", b, { ...h, ...at, ...headers });
        return logged().map((r) => [r.t, r.c, r.cv, r.s, r.o]);
      };
      const stats = { name: "lokal_stats", arguments: {} };
      eq(await asks("server/discover", {}, { name: "openai-mcp", version: "2" }), [["server/discover", "openai-mcp", "2", 200, 0]], "c1: server/discover is logged under the client's own name, as initialize is");
      eq(await asks("tools/call", stats, { name: "claude-ai", version: "1" }), [["lokal_stats", "Claude", "1", 200, 0]], "c2: a tool call is logged as the assistant the client's name belongs to, as in a session");
      eq(await asks("tools/call", stats, { name: "ukjent-klient", version: "1" }), [["lokal_stats", "ukjent-klient", "1", 200, 0]], "c3: … else under the client's own name");
      eq(await asks("tools/call", stats, { name: "ukjent-klient", version: "1" }, { "User-Agent": "ChatGPT-User/1.0" }), [["lokal_stats", "ChatGPT", "1", 200, 0]], "c5: … and as the assistant the headers tell of, before its own name");
      eq(await asks("tools/call", stats, { name: "ukjent-klient", version: "1" }, { "User-Agent": "openai-mcp/1.0.0" }), [["lokal_stats", "ChatGPT", "1", 200, 0]], "c8: … also when only the assistant step knows the header");
      await post(port, "rfb", { jsonrpc: "2.0", id: 0, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "tom", version: "" } } }, at);
      eq(logged().map((x) => [x.c, x.cv]), [["tom", ""]], "c6: initialize is logged as before, an empty version included");
      const [b] = modern("message/send", {}, { name: "a2a-klient", version: "1" });
      await post(port, "a2a-log", b, at);
      eq(logged().map((x) => [x.t, x.c, x.cv]), [["message/send", null, null]], "c7: a request that is not MCP gets no name from _meta");
      eq(await asks("tools/call", stats, { name: "rfb-verifier", version: "1" }), [["lokal_stats", "rfb-verifier", "1", 200, 1]], "c4: … and a client of our own is marked as ours");
    }

    // ── d: rate limits ─────────────────────────────────────────────────
    {
      const at = address();
      const limit = (a: Answer) => [a.headers["ratelimit-limit"], a.headers["ratelimit-remaining"]].map(Number);
      const bare = { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} };
      const [b, h] = modern("tools/list");
      const first = limit(await post(port, "rfb", b, { ...h, ...at }));
      eq(first, [limits.MODERN_ERA_MAX, limits.MODERN_ERA_MAX - 1], "d1: the new form has its own, higher ceiling per address");
      eq(limit(await post(port, "rfb", bare, at)), [200, 199], "d2: … counted apart from requests without a session");
      eq(limit(await post(port, "rfb", b, { ...h, ...at }))[1], limits.MODERN_ERA_MAX - 2, "d3: … and shared by all in the new form from that address");
      eq(limit(await post(port, "rfb", b, { ...h, ...at, "X-Test-Key": "1" })), [600, 599], "d4: a key has its own quota, as before");
      const keyOf = (ip: string, client: unknown) => { const [kb, kh] = modern("tools/list", {}, client); return limits.mcpPrimaryKey({ headers: Object.fromEntries(Object.entries(kh).map(([k, x]) => [k.toLowerCase(), x])), body: kb, ip, get: () => undefined, header: () => undefined } as any); };
      eq([keyOf("198.18.0.1", { name: "a", version: "1" }), keyOf("198.18.0.1", { name: "b", version: "2" })], ["modern:198.18.0.1", "modern:198.18.0.1"], "d8: a new client name gives no new quota");
      process.env[limits.GOOGLE_RANGES_FLAG_ENV] = "true";
      const google = keyOf("74.125.232.5", CLIENT);
      eq([google, limits.googleRangesAwareMax(limits.MODERN_ERA_MAX, () => google)({} as any)], [`modern:${limits.GOOGLE_RANGES_BUCKET}`, limits.MODERN_ERA_MAX * limits.GOOGLE_RANGES_LIMIT_MULTIPLIER], "d9: Google's shared bucket has its multiple here too");
      delete process.env[limits.GOOGLE_RANGES_FLAG_ENV];
      ok(limits.MODERN_ERA_MAX < limits.MCP_RATE_LIMIT_PROFILES.rfb.brake.max, "d5: the emergency brake is still above it");
      const cart = () => { const [cb, ch] = modern("tools/call", { name: "lokal_cart_create", arguments: { ukjent: 1 } }); return post(port, "rfb", cb, { ...ch, ...at }); };
      const statuses: number[] = [];
      for (let i = 0; i < 21; i++) statuses.push((await cart()).status);
      eq([statuses.slice(0, 20).every((s) => s !== 429), statuses[20]], [true, 429], "d6: the cart quota (20 a minute) holds in the new form too");
      process.env[MCP_MODERN_ERA_ENV] = "0";
      eq(limits.mcpPrimaryKey({ headers: h, body: b, ip: "198.18.0.1", get: () => undefined, header: () => undefined } as any), "ip:198.18.0.1", "d7: with the flag off the key is the address, as before");
      process.env[MCP_MODERN_ERA_ENV] = "1";
    }

    // ── f: what the version 1 server gets to see ───────────────────────
    {
      const [who, whoHeaders] = modern("tools/call", { name: "who", arguments: {} });
      const a = await post(port, "own", who, { ...whoHeaders, "User-Agent": "ChatGPT-User/1.0" });
      eq(a.json?.result?.content?.[0]?.text, JSON.stringify(["ChatGPT-User/1.0", CLIENT]), "f1: a tool sees the caller's headers and the client's name, as in a session");
      const bad = await post(port, "own", ...modern("resources/read", { uri: "own://bad" }));
      eq([bad.json?.error?.code, /gone/.test(bad.json?.error?.message ?? ""), bad.json?.error?.data], [-32050, true, { uri: "own://bad" }], "f2: an error keeps its code, message and data");
      const [, h] = modern("tools/call", { name: "who" });
      const noMeta = await post(port, "own", { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "who" } }, h);
      eq([noMeta.status, noMeta.json?.error?.code], [400, -32602], "f3: the header alone is refused, with what is missing");
      await new Promise((r) => setTimeout(r, 20));
      eq(closed, 2, "f4: the version 1 server is closed after each answer");

      // The session id a tool sees: one per caller, the same from call to call.
      const at = address();
      const idFor = async (headers: Record<string, string>, meta: Record<string, unknown> = {}) => {
        const [b, bh] = modern("tools/call", { name: "session", arguments: {} }) as [any, Record<string, string>];
        Object.assign(b.params._meta, meta);
        const got = (await post(port, "own", b, { ...bh, ...at, ...headers })).json?.result?.structuredContent?.id;
        return /^caller:[0-9a-f]{32}$/.test(got) ? got : `not an id: ${got}`;
      };
      const gpt = { "User-Agent": "openai-mcp/1.0" };
      const ids = [await idFor(gpt), await idFor({ "User-Agent": "Claude-User" }), await idFor({ ...gpt, ...address() }), await idFor(gpt, { "openai/session": "s1" }), await idFor(gpt, { "openai/session": "s2" }), await idFor(gpt, { "openai/subject": "u1" })];
      eq(new Set(ids).size, ids.length, "f5: another program, address or ChatGPT conversation is another caller");
      eq([await idFor(gpt), await idFor(gpt, { "openai/session": "s1", "openai/subject": "u1" })], [ids[0], ids[3]], "f6: … and the same one is the same caller again");

      const before = closed;
      const running = new Promise<void>((resolve) => { started = resolve; });
      const [slow, slowHeaders] = modern("tools/call", { name: "slow", arguments: {} });
      const hanging = http.request({ host: "127.0.0.1", port, path: "/own", method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...slowHeaders } });
      hanging.on("error", () => undefined);
      hanging.end(JSON.stringify(slow));
      await running;
      hanging.destroy();
      for (let i = 0; i < 100 && closed === before; i++) await new Promise((x) => setTimeout(x, 10));
      eq(closed, before + 1, "f7: … also when the caller hangs up before the answer");
    }

    // ── g: «Med i AI-svar» counts the same as with sessions ────────────
    {
      const deliveries = require("./profile-ai-deliveries") as typeof import("./profile-ai-deliveries");
      const client = { name: "claude-ai", version: "1" };
      const ask = { name: "lokal_info", arguments: { agentId: "rer-p1" } };
      const count = async (run: () => Promise<void>) => {
        deliveries.__resetAiDeliveriesForTesting();
        db.prepare("DELETE FROM profile_ai_deliveries").run();
        await run();
        deliveries.flushAiDeliveries(db as any);
        return (db.prepare("SELECT COALESCE(SUM(count), 0) n FROM profile_ai_deliveries WHERE profile_id = 'rer-p1' AND channel = 'mcp'").get() as { n: number }).n;
      };
      const callers = Array.from({ length: 5 }, address);
      const inSessions = await count(async () => {
        for (const at of callers) {
          const init = await post(port, "rfb", { jsonrpc: "2.0", id: 0, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: client } }, at);
          for (let i = 0; i < 2; i++) await post(port, "rfb", { jsonrpc: "2.0", id: 1, method: "tools/call", params: ask }, { ...at, "Mcp-Session-Id": String(init.headers["mcp-session-id"]) });
        }
      });
      const without = await count(async () => {
        for (const at of callers) for (let i = 0; i < 2; i++) { const [b, h] = modern("tools/call", ask, client); await post(port, "rfb", b, { ...h, ...at }); }
      });
      eq([inSessions, without], [5, 5], "g1: five callers who ask twice each count five, in both forms");
      deliveries.__resetAiDeliveriesForTesting();
    }

    // ── e: what we declare ─────────────────────────────────────────────
    const on = mcpProtocolDeclaration();
    process.env[MCP_MODERN_ERA_ENV] = "0";
    const off = mcpProtocolDeclaration();
    eq([on.protocolVersion, on.modernEraSupported, on.supportedProtocolVersions], [NEW, true, [NEW, ...off.supportedProtocolVersions]], "e1: with the flag on the server card says both forms");
    eq([off.modernEraSupported, off.supportedProtocolVersions.includes(NEW)], [false, false], "e2: with the flag off it does not");
    const { corsOptions } = require("../middleware/security") as typeof import("../middleware/security");
    ok(["Mcp-Method", "Mcp-Name", "Mcp-Protocol-Version"].every((x) => (corsOptions.allowedHeaders as string[]).includes(x)), "e3: a browser client may send the headers of the new form");
  } catch (err: any) {
    failed++;
    failures.push(`✗ unexpected error — ${err?.stack || err}`);
  } finally {
    console.warn = warn;
    if (server) {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server!.close(() => resolve()));
    }
    initMod.__setDbForTesting(prevDb);
    clearRegistry();
    db.close();
    for (const [k, value] of keep) { if (value === undefined) delete process.env[k]; else process.env[k] = value; }
  }
  return { passed, failed, failures };
}

if (require.main === module) {
  runMcpModernEraTests({ log: true }).then((s) => {
    console.log(`\n${s.passed} passed, ${s.failed} failed`);
    for (const f of s.failures) console.log(f);
    process.exit(s.failed > 0 ? 1 : 0);
  });
}
