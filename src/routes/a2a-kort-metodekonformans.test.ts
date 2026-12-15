/**
 * a2a-kort-metodekonformans.test.ts — dev-request
 * 2026-12-07-a2a-registry-metodekonformans-feiler.
 *
 * AC1: rfb GET /a2a and GET /.well-known/agent-card.json declare
 *      supportsAuthenticatedExtendedCard === false and unchanged capabilities.
 * AC2: the OpenAPI doc's /a2a method enum is [...rfbJsonRpcMethods(), "agent/info"]
 *      (flag-dependent, computed per request) and the description names message/stream.
 *
 * Standalone: npx tsx src/routes/a2a-kort-metodekonformans.test.ts
 * Wired into the gate: tests/test.ts calls runA2aKortMetodekonformansTests().
 */

import Database from "better-sqlite3";
import { __setDbForTesting, __initSchemaForTesting, __peekDbForTesting } from "../database/init";

export interface TestSummary {
  passed: number;
  failed: number;
  failures: string[];
}

function callRoute(router: any, method: "GET" | "POST", url: string, body?: unknown, ip = "198.51.100.77"): Promise<{ status: number; body: any }> {
  return new Promise((resolve) => {
    const headers: Record<string, string> = { "content-type": "application/json", "user-agent": "curl/8.5.0" };
    const req: any = {
      method, url, originalUrl: url, path: url, query: {}, params: {}, headers, body, ip,
      socket: { remoteAddress: ip }, connection: { remoteAddress: ip },
      get: (name: string) => headers[name.toLowerCase()],
      header: (name: string) => headers[name.toLowerCase()],
    };
    const res: any = {
      statusCode: 200, headersSent: false, locals: {}, _headers: {} as Record<string, string>,
      setHeader(name: string, value: unknown) { this._headers[name.toLowerCase()] = String(value); return this; },
      getHeader(name: string) { return this._headers[name.toLowerCase()]; },
      header(name: string, value: unknown) { return this.setHeader(name, value); },
      set(name: string, value: unknown) { return this.setHeader(name, value); },
      removeHeader() {}, append() { return this; }, on() { return this; }, once() { return this; },
      status(code: number) { this.statusCode = code; return this; },
      json(payload: any) { this.headersSent = true; resolve({ status: this.statusCode, body: payload }); return this; },
      send(payload: any) {
        this.headersSent = true;
        let parsed = payload;
        if (typeof payload === "string") { try { parsed = JSON.parse(payload); } catch { /* text */ } }
        resolve({ status: this.statusCode, body: parsed });
        return this;
      },
      end() { this.headersSent = true; resolve({ status: this.statusCode, body: undefined }); return this; },
    };
    router.handle(req, res, (err?: any) => resolve({ status: err ? 500 : 404, body: err ? { error: String(err) } : undefined }));
  });
}

export async function runA2aKortMetodekonformansTests(opts: { log?: boolean } = {}): Promise<TestSummary> {
  const log = opts.log ?? false;
  let passed = 0;
  let failed = 0;
  const failures: string[] = [];
  function assertEq(actual: unknown, expected: unknown, label: string): void {
    if (JSON.stringify(actual) === JSON.stringify(expected)) { passed++; if (log) console.log(`  ok ${label}`); }
    else {
      failed++;
      failures.push(`✗ ${label} (expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)})`);
      if (log) console.log(`  ✗ ${label}`);
    }
  }

  const prevRfbDb = __peekDbForTesting();
  const rfbDb = new Database(":memory:");
  rfbDb.pragma("journal_mode = DELETE");
  __setDbForTesting(rfbDb as any);
  __initSchemaForTesting(rfbDb as any);
  const prevFlag = process.env.ORDER_AGENT_ACTIONS_ENABLED;
  const prevLog = console.log;
  const prevWarn = console.warn;
  if (!log) { console.log = () => { /* silence */ }; console.warn = () => { /* silence */ }; }

  try {
    try {
      const { loadConfigsAtBoot } = require("../config/vertical-config") as typeof import("../config/vertical-config");
      loadConfigsAtBoot();
    } catch { /* already loaded elsewhere */ }

    const rfbA2a = (require("./a2a") as any).default;
    const discovery = (require("./discovery") as any).default;
    const { rfbJsonRpcMethods } = require("../services/order-a2a-card") as typeof import("../services/order-a2a-card");
    const enumOf = (b: any) => b?.paths?.["/a2a"]?.post?.requestBody?.content?.["application/json"]?.schema?.properties?.method?.enum;

    delete process.env.ORDER_AGENT_ACTIONS_ENABLED;
    let n = 0;
    for (const path of ["/a2a", "/.well-known/agent-card.json"]) {
      const r = await callRoute(rfbA2a, "GET", path, undefined, `10.88.0.${++n}`);
      assertEq(r.status, 200, `GET ${path}: 200`);
      assertEq(r.body?.supportsAuthenticatedExtendedCard, false, `GET ${path}: supportsAuthenticatedExtendedCard is false`);
      assertEq(r.body?.capabilities, { streaming: false, pushNotifications: false, stateTransitionHistory: true }, `GET ${path}: capabilities unchanged`);
    }

    const off = await callRoute(discovery, "GET", "/openapi.json", undefined, `10.88.0.${++n}`);
    assertEq(enumOf(off.body), [...rfbJsonRpcMethods(), "agent/info"], "openapi /a2a enum = rfbJsonRpcMethods() + agent/info (flag off)");
    assertEq(enumOf(off.body), ["message/send", "tasks/get", "tasks/list", "agent/authenticatedExtendedCard", "agent/info"], "openapi /a2a enum literal (flag off)");
    assertEq(String(off.body?.paths?.["/a2a"]?.post?.description).includes("message/stream"), true, "openapi /a2a description mentions message/stream");

    process.env.ORDER_AGENT_ACTIONS_ENABLED = "true";
    const on = await callRoute(discovery, "GET", "/openapi.json", undefined, `10.88.0.${++n}`);
    assertEq(Array.isArray(enumOf(on.body)) && enumOf(on.body).includes("tasks/cancel"), true, "openapi /a2a enum includes tasks/cancel (flag on)");
    assertEq(enumOf(on.body), [...rfbJsonRpcMethods(), "agent/info"], "openapi /a2a enum = rfbJsonRpcMethods() + agent/info (flag on)");
  } finally {
    console.log = prevLog;
    console.warn = prevWarn;
    if (prevFlag === undefined) delete process.env.ORDER_AGENT_ACTIONS_ENABLED; else process.env.ORDER_AGENT_ACTIONS_ENABLED = prevFlag;
    __setDbForTesting(prevRfbDb as any);
    try { rfbDb.close(); } catch { /* ignore */ }
  }
  return { passed, failed, failures };
}

if (require.main === module) {
  runA2aKortMetodekonformansTests({ log: true }).then((r) => {
    console.log(`\n${r.passed} passed, ${r.failed} failed`);
    process.exit(r.failed ? 1 : 0);
  });
}
