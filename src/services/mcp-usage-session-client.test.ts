/**
 * mcp-usage-session-client.test.ts — dev-request
 * 2026-12-06-brukslogg-chatgpt-kall-uten-klientnavn, slice S1 (AK2).
 *
 * A tools/call carries no clientInfo, and ChatGPT's User-Agent names no
 * assistant, so analytics_mcp_calls.client_name was "unknown" (NULL) for
 * sessions the order statistics label "chatgpt". The usage logger now falls
 * back to the session's recognised assistant (after the initialize client
 * name and the UA name), over the real MCP routers:
 *
 *   (c) a ChatGPT session (initialize clientInfo.name "openai-mcp", UA naming
 *       no assistant) → its tools/call is stored as "ChatGPT" (rfb,
 *       experiences, dental); the initialize row keeps "openai-mcp".
 *   (u) an unknown session → tools/call stays unnamed (NULL).
 *   (g) a session recognised only as a generic SDK ("Python SDK") → NULL.
 *
 * Standalone: npx tsx src/services/mcp-usage-session-client.test.ts
 * Wired into the gate via tests/test.ts.
 */

import express from "express";
import http from "node:http";
import type { AddressInfo } from "node:net";
import Database from "better-sqlite3";

export interface TestSummary {
  passed: number;
  failed: number;
  failures: string[];
}

const PYTHON_UA = "python-httpx/0.27.0";
const NEUTRAL_UA = "mcp-gateway/2.0";

export async function runMcpUsageSessionClientTests(opts: { log?: boolean } = {}): Promise<TestSummary> {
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

  const initMod = require("../database/init") as typeof import("../database/init");
  const prevDb = initMod.__peekDbForTesting();
  const db = new Database(":memory:");
  let server: http.Server | undefined;

  try {
    initMod.__setDbForTesting(db as any);
    initMod.__initSchemaForTesting(db as any);
    const { loadConfigsAtBoot } = require("../config/vertical-config") as typeof import("../config/vertical-config");
    try { loadConfigsAtBoot(); } catch { /* already loaded by another suite */ }

    const { mcpUsageLogger } = require("./mcp-usage-logger") as typeof import("./mcp-usage-logger");
    const rfbRouter = (require("../routes/mcp") as typeof import("../routes/mcp")).default;
    const expRouter = (require("../routes/experiences-mcp") as typeof import("../routes/experiences-mcp")).default;
    const dentalRouter = (require("../routes/dental-mcp") as typeof import("../routes/dental-mcp")).default;

    // Mounted as in index.ts: the logger first, then the vertical's router.
    const app = express();
    app.use(express.json());
    app.use("/mcp", mcpUsageLogger("mcp", "rfb"), rfbRouter);
    app.use("/e", (req, res, next) => mcpUsageLogger("mcp", "experiences")(req, res, () => expRouter(req, res, next)));
    app.use("/d", (req, res, next) => mcpUsageLogger("mcp", "dental")(req, res, () => dentalRouter(req, res, next)));
    server = http.createServer(app);
    await new Promise<void>((r) => server!.listen(0, "127.0.0.1", r));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    // node:http, not the global fetch: other suites in the gate stub globalThis.fetch.
    function request(path: string, headers: Record<string, string>, payload: unknown): Promise<{ headers: http.IncomingHttpHeaders; text: string }> {
      return new Promise((resolve, reject) => {
        const data = JSON.stringify(payload);
        const req = http.request(`${base}${path}`, { method: "POST", headers: { ...headers, "Content-Length": String(Buffer.byteLength(data)) } }, (res) => {
          let text = "";
          res.setEncoding("utf8");
          res.on("data", (c) => { text += c; });
          res.on("end", () => resolve({ headers: res.headers, text }));
        });
        req.on("error", reject);
        req.end(data);
      });
    }

    // initialize + notifications/initialized + one tools/call; returns the
    // client_name of the initialize row and of the tools/call row.
    let n = 0;
    async function sessionCall(path: string, ua: string, clientName: string, tool: string): Promise<{ init: unknown; call: unknown }> {
      const h: Record<string, string> = { "Content-Type": "application/json", Accept: "application/json, text/event-stream", "User-Agent": ua };
      const init = await request(path, h, {
        jsonrpc: "2.0", method: "initialize", id: String(++n),
        params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: clientName, version: "1.0.0" } },
      });
      const sid = init.headers["mcp-session-id"];
      if (typeof sid !== "string") throw new Error(`${path}: initialize returned no mcp-session-id: ${init.text.slice(0, 300)}`);
      const sh = { ...h, "mcp-session-id": sid };
      await request(path, sh, { jsonrpc: "2.0", method: "notifications/initialized" });
      await request(path, sh, { jsonrpc: "2.0", method: "tools/call", id: String(++n), params: { name: tool, arguments: {} } });
      const rows = db.prepare("SELECT tool_name, client_name FROM analytics_mcp_calls WHERE user_agent = ? ORDER BY id DESC LIMIT 3")
        .all(ua) as Array<{ tool_name: string; client_name: string | null }>;
      return {
        init: rows.find((r) => r.tool_name === "initialize")?.client_name,
        call: rows.find((r) => r.tool_name === tool)?.client_name,
      };
    }
    const clear = () => db.prepare("DELETE FROM analytics_mcp_calls").run();

    // ── (c) ChatGPT session → "ChatGPT" ────────────────────────────────
    clear();
    const rfbChat = await sessionCall("/mcp", PYTHON_UA, "openai-mcp", "lokal_stats");
    assertEq(rfbChat.init, "openai-mcp", "c1: rfb initialize row keeps the initialize client name");
    assertEq(rfbChat.call, "ChatGPT", "c2: rfb tools/call in a ChatGPT session (openai-mcp, Python UA) → 'ChatGPT'");
    clear();
    const expChat = await sessionCall("/e", NEUTRAL_UA, "openai-mcp", "list_experience_categories");
    assertEq(expChat.call, "ChatGPT", "c3: experiences tools/call in a ChatGPT session → 'ChatGPT'");
    clear();
    const dentalChat = await sessionCall("/d", NEUTRAL_UA, "openai-mcp", "tannlege_stats");
    assertEq(dentalChat.call, "ChatGPT", "c4: dental tools/call in a ChatGPT session → 'ChatGPT'");

    // ── (u) unknown session → unnamed ──────────────────────────────────
    clear();
    const rfbUnknown = await sessionCall("/mcp", NEUTRAL_UA, "Kari Nordmann laptop", "lokal_stats");
    assertEq(rfbUnknown.call, null, "u1: rfb tools/call in an unknown session → NULL (as before)");
    clear();
    const expUnknown = await sessionCall("/e", NEUTRAL_UA, "Kari Nordmann laptop", "list_experience_categories");
    assertEq(expUnknown.call, null, "u2: experiences tools/call in an unknown session → NULL");

    // ── (g) only a generic SDK → unnamed ───────────────────────────────
    clear();
    const rfbSdk = await sessionCall("/mcp", PYTHON_UA, "mcp-python-client", "lokal_stats");
    assertEq(rfbSdk.call, null, "g1: rfb tools/call recognised only as 'Python SDK' → NULL");
    clear();
    const expSdk = await sessionCall("/e", PYTHON_UA, "mcp-python-client", "list_experience_categories");
    assertEq(expSdk.call, null, "g2: experiences tools/call recognised only as 'Python SDK' → NULL");
    clear();
    const dentalSdk = await sessionCall("/d", "node-fetch/1.0", "mcp-node-client", "tannlege_stats");
    assertEq(dentalSdk.call, null, "g3: dental tools/call recognised only as 'Node SDK' → NULL");
  } catch (err: any) {
    failed++;
    failures.push(`✗ unexpected error: ${String(err?.stack || err)}`);
  } finally {
    if (server) await new Promise<void>((r) => server!.close(() => r()));
    initMod.__setDbForTesting(prevDb as any);
    try { db.close(); } catch { /* already closed */ }
  }

  return { passed, failed, failures };
}

if (require.main === module) {
  runMcpUsageSessionClientTests({ log: true }).then((s) => {
    console.log(`\n${s.passed} passed, ${s.failed} failed`);
    if (s.failed > 0) {
      for (const f of s.failures) console.log(f);
      process.exit(1);
    }
    process.exit(0);
  });
}
