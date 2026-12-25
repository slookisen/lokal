/**
 * mcp-modern-era.ts — MCP 2026-07-28 beside the handshake versions, on all
 * three `/mcp` endpoints (A2A dev-request 2026-07-13-mcp-2026-spec-server-card,
 * criterion 1).
 *
 * That revision has no `initialize`: every request carries its protocol
 * version, client and capabilities in `params._meta`, and a client starts with
 * `server/discover`. Our endpoints answered such a request with «Session not
 * found». 490 a day, measured 2026-12-25.
 *
 * How: a request in the older form goes exactly the way it went before, with
 * the same SDK (`@modelcontextprotocol/sdk`, version 1) and the same sessions.
 * Only a request in the new form comes here. SDK version 2
 * (`@modelcontextprotocol/server`) reads and writes the new form, and asks the
 * endpoint's own version 1 server for the content: its name, instructions,
 * tools, resources and results. So there is one set of tools, and both forms
 * give the same answers.
 *
 * Off unless MCP_2026_07_28_ENABLED=1. A client that knows both forms uses the
 * new one as soon as it is answered, so turning this on moves real traffic.
 */

import { createHash } from "node:crypto";
import type { IncomingHttpHeaders } from "node:http";
import type { Request, Response } from "express";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { LATEST_PROTOCOL_VERSION, type JSONRPCMessage, type InitializeResult } from "@modelcontextprotocol/sdk/types.js";
import type { Server } from "@modelcontextprotocol/server";
import { aiClientFromHeaders } from "../utils/url-utm";
import { isModernMcpMessage, mcpEnvelopeClient, mcpModernEraEnabled } from "./mcp-protocol-version";
import { setMcpSessionAssistant } from "./mcp-usage-logger";

// Loaded on the first request in the new form, so nothing of version 2 runs with the flag off.
const sdkTwo = () => require("@modelcontextprotocol/server") as typeof import("@modelcontextprotocol/server");
const sdkTwoNode = () => require("@modelcontextprotocol/node") as typeof import("@modelcontextprotocol/node");

/** The methods passed on, when the version 1 server has the capability. */
const PASSED_ON = {
  tools: ["tools/list", "tools/call"],
  resources: ["resources/list", "resources/templates/list", "resources/read"],
  prompts: ["prompts/list", "prompts/get"],
} as const;

/** How long a client may keep a list or the discovery answer. The same for everybody. */
const LISTS = { ttlMs: 60 * 60 * 1000, cacheScope: "public" } as const;

/**
 * What a tool gets as its session id. The new form has none, and «Med i
 * AI-svar» counts the same answer once per session (profile-ai-deliveries.ts),
 * so the caller stands in for it: the address and program, and ChatGPT's own
 * anonymous id for the conversation or the user when it sends one.
 */
function callerKey(req: Request): string {
  const meta = (req.body as { params?: { _meta?: Record<string, unknown> } })?.params?._meta;
  const caller = [req.ip, req.headers["user-agent"], meta?.["openai/session"] ?? meta?.["openai/subject"]];
  return `caller:${createHash("sha256").update(JSON.stringify(caller)).digest("hex").slice(0, 32)}`;
}

/** The version 1 server as a function: one request in, its result out. */
class VersionOneServer implements Transport {
  onclose?: () => void;
  onerror?: (error: Error) => void;
  onmessage?: Transport["onmessage"];
  private nextId = 0;
  private readonly waiting = new Map<number, (message: JSONRPCMessage) => void>();

  constructor(private readonly headers: IncomingHttpHeaders, readonly sessionId: string) {}

  async start(): Promise<void> { /* nothing to open */ }
  async close(): Promise<void> { this.onclose?.(); }

  /** From the server: the answer to a request. A notification has nobody to go to. */
  async send(message: JSONRPCMessage): Promise<void> {
    if (!("result" in message || "error" in message)) return;
    const id = Number(message.id);
    this.waiting.get(id)?.(message);
    this.waiting.delete(id);
  }

  async request(method: string, params: Record<string, unknown> | undefined): Promise<Record<string, unknown>> {
    const id = ++this.nextId;
    const answer = new Promise<JSONRPCMessage>((resolve) => this.waiting.set(id, resolve));
    this.onmessage?.({ jsonrpc: "2.0", id, method, ...(params ? { params } : {}) }, { requestInfo: { headers: this.headers } });
    const message = await answer;
    if ("error" in message) throw new (sdkTwo().ProtocolError)(message.error.code, message.error.message, message.error.data);
    return (message as { result: Record<string, unknown> }).result;
  }
}

/** A version 2 server that answers with what `build()`'s version 1 server says. */
async function versionTwoServer(build: () => McpServer, req: Request): Promise<Server> {
  const source = new VersionOneServer(req.headers, callerKey(req));
  const one = build();
  await one.connect(source);
  const about = await source.request("initialize", {
    protocolVersion: LATEST_PROTOCOL_VERSION,
    capabilities: {},
    clientInfo: { version: "0", ...(mcpEnvelopeClient(req.body) ?? { name: "unknown" }) },
  }) as unknown as InitializeResult;

  // No list changes while the server runs, so nothing to subscribe to.
  const has = (Object.keys(PASSED_ON) as Array<keyof typeof PASSED_ON>).filter((kind) => about.capabilities[kind]);
  const two = new (sdkTwo().Server)(about.serverInfo, {
    capabilities: Object.fromEntries(has.map((kind) => [kind, {}])),
    ...(about.instructions ? { instructions: about.instructions } : {}),
    cacheHints: { "server/discover": LISTS, "tools/list": LISTS, "resources/list": LISTS, "resources/templates/list": LISTS, "prompts/list": LISTS },
  });
  for (const method of has.flatMap((kind) => [...PASSED_ON[kind]])) {
    two.setRequestHandler(method, async (request) => await source.request(method, request.params as Record<string, unknown> | undefined) as never);
  }
  two.onclose = () => { void one.close().catch(() => undefined); };
  return two;
}

/**
 * Answers `req` and returns true when it is in the new form and the flag is
 * on; otherwise returns false and touches nothing. `build` gives a new
 * version 1 server with this endpoint's tools.
 */
export async function serveModernMcpRequest(req: Request, res: Response, build: () => McpServer): Promise<boolean> {
  if (!mcpModernEraEnabled() || !isModernMcpMessage(req.headers, req.body)) return false;
  const { createMcpHandler, isLegacyRequest } = sdkTwo();
  const { toNodeHandler, toWebRequest } = sdkTwoNode();
  if (await isLegacyRequest(await toWebRequest(req, req.body), req.body)) return false;
  // Usage log: the assistant from the headers or the client's name, as for a session.
  setMcpSessionAssistant(res, () => aiClientFromHeaders(req.headers, mcpEnvelopeClient(req.body)?.name ?? null));
  const handler = createMcpHandler(() => versionTwoServer(build, req), {
    legacy: "reject",
    maxSubscriptions: 0,
    // Quoted: the message can carry the caller's own text, line breaks included.
    onerror: (error) => console.warn(`[mcp-modern-era] ${JSON.stringify(error.message.slice(0, 200))}`),
  });
  await toNodeHandler(handler)(req, res, req.body);
  return true;
}
