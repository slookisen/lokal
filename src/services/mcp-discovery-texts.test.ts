/**
 * mcp-discovery-texts.test.ts — the public discovery texts of Opplevagent and
 * Finn-tannlege, and Rett fra Bonden's privacy page, follow the MCP 2026-07-28 switch (A2A dev-request
 * 2026-07-13-mcp-2026-spec-server-card).
 *
 *   off  No text names the new version, and each text is the switched-on one
 *        with the new sentences taken out: nothing else follows the switch.
 *   on   The new sentences are there, each where it belongs.
 *   hs   The handshake examples show the SDK's newest handshake version, and
 *        a client that sends it is answered with it.
 *   f    What the Opplevagent texts say about headers, error codes and limits
 *        is what the endpoint answers; so is what the privacy page says about
 *        how Rett fra Bonden's own limiter counts.
 *
 * The three routers over real HTTP on a loopback port, databases in memory.
 * Standalone: npx tsx src/services/mcp-discovery-texts.test.ts
 */

import express from "express";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { LATEST_PROTOCOL_VERSION, SUPPORTED_PROTOCOL_VERSIONS } from "@modelcontextprotocol/sdk/types.js";
import { mcpModernEraText, MCP_MODERN_ERA_ENV, MCP_MODERN_ERA_FIRST_VERSION } from "./mcp-protocol-version";

export interface TestSummary { passed: number; failed: number; failures: string[] }

const NEW = MCP_MODERN_ERA_FIRST_VERSION;

/** What each text says only while the switch is on, exactly as served. */
const ADDED: Record<string, string[]> = {
  "opplevagent llms.txt": [
    "Dette gjelder klienter på de eldre MCP-versjonene (med håndtrykk):\n",
    `\nEn klient på MCP ${NEW} bruker verken initialize eller sesjon. Den kaller\ndirekte, med protokollversjon, klientnavn og capabilities i params._meta, og\nstarter med server/discover. Headerne MCP-Protocol-Version og Mcp-Method må\nogså være med og si det samme som meldingen, og ved tools/call og\nresources/read også Mcp-Name (verktøyets navn eller ressursens uri). Mangler\nen av dem, svarer serveren 400 med JSON-RPC-feil -32020.\n`,
    `\n(Gjelder de eldre MCP-versjonene. På MCP ${NEW} kalles verktøyet direkte.)`,
    `\n  Unntak: på \`/mcp\` med MCP ${NEW} er grensen 1000 per IP uten nøkkel og 600 per nøkkel.`,
    ` Exception: on \`/mcp\` with MCP ${NEW} the limit is 1000 per IP without\na key and 600 per key.`,
  ],
  "opplevagent agent card": [
    `Unntak: på /mcp med MCP ${NEW} er grensen 1000 per IP uten nøkkel og 600 per nøkkel. `,
    ` Exception: on /mcp with MCP ${NEW} the limit is 1000 per IP without a key and 600 per key.`,
  ],
  "finn-tannlege llms.txt": [
    ` Forespørsler i MCP ${NEW} har ingen økt og telles per IP på \`/mcp\` (med gyldig nøkkel per nøkkel).`,
    ` Requests of MCP ${NEW} have no session and are counted per IP on \`/mcp\` (per key with a valid key).`,
  ],
  "finn-tannlege agents.txt": [`; MCP ${NEW} has no session and is counted per IP, or per API key`],
  "finn-tannlege agent card": [
    `Forespørsler i MCP ${NEW} har ingen økt og telles per IP på /mcp (med gyldig nøkkel per nøkkel). `,
    ` Requests of MCP ${NEW} have no session and are counted per IP on /mcp (per key with a valid key).`,
  ],
  "rettfrabonden /personvern": [`; forespørsler i MCP ${NEW} har ingen økt og telles per IP-adresse uten nøkkel`],
  "rettfrabonden /en/personvern": [`; requests of MCP ${NEW} have no session and are counted per IP address without a key`],
};

export async function runMcpDiscoveryTextsTests(opts: { log?: boolean } = {}): Promise<TestSummary> {
  const s: TestSummary = { passed: 0, failed: 0, failures: [] };
  const ok = (cond: boolean, label: string): void => {
    if (cond) s.passed++;
    else { s.failed++; s.failures.push(`✗ ${label}`); }
    if (opts.log) console.log(cond ? `  ok ${label}` : `  ✗ ${label}`);
  };

  const keep = new Map([MCP_MODERN_ERA_ENV, "DENTAL_DB_PATH", "EXPERIENCES_DB_PATH", "DB_PATH"].map((k) => [k, process.env[k]]));
  for (const k of ["DENTAL_DB_PATH", "EXPERIENCES_DB_PATH", "DB_PATH"]) if (process.env[k] === undefined) process.env[k] = ":memory:";
  let server: http.Server | undefined;
  try {
    const app = express();
    app.use((req, _res, next) => { if (req.headers["x-test-key"]) req.consumerKeyId = 20261226; next(); });
    app.use("/oa/mcp", express.json(), (require("../routes/experiences-mcp") as any).default);
    app.use("/oa", (require("../routes/experiences-seo") as any).default);
    app.use("/ft", (require("../routes/dental-seo") as any).default);
    for (const lang of ["no", "en"] as const) app.use(`/rfb-${lang}`, (req, _res, next) => { req.lang = lang; next(); }, (require("../routes/seo") as any).default);
    server = await new Promise<http.Server>((resolve) => { const x = app.listen(0, "127.0.0.1", () => resolve(x)); });
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const { getDentalAgentCard } = require("./dental-agent-card") as typeof import("./dental-agent-card");
    const { getExperiencesAgentCard } = require("./experiences-agent-card") as typeof import("./experiences-agent-card");
    const get = async (path: string): Promise<string> => {
      const r = await fetch(base + path);
      if (r.status !== 200) throw new Error(`${path} answered ${r.status}`);
      return (await r.text()).replace(/<!-- generated-at: [^>]*-->/, ""); // the time of the request
    };
    /** The key description of the card: signing leaves the rest of it time-dependent. */
    const keyText = (card: object): string => {
      const schemes = (card as any).securitySchemes;
      return Object.values(schemes).map((x: any) => x.description ?? x.apiKeySecurityScheme?.description ?? "").join("\n");
    };
    const texts = async (flag: string | undefined): Promise<Record<string, string>> => {
      if (flag === undefined) delete process.env[MCP_MODERN_ERA_ENV]; else process.env[MCP_MODERN_ERA_ENV] = flag;
      return {
        "opplevagent llms.txt": await get("/oa/llms.txt"),
        "finn-tannlege llms.txt": await get("/ft/llms.txt"),
        "finn-tannlege agents.txt": await get("/ft/agents.txt"),
        "finn-tannlege agent card": keyText(getDentalAgentCard(100)),
        "opplevagent agent card": keyText(getExperiencesAgentCard(100)),
        "rettfrabonden /personvern": await get("/rfb-no/personvern"),
        "rettfrabonden /en/personvern": await get("/rfb-en/personvern"),
      };
    };

    const on = await texts("1");
    const off = await texts("0");
    const unset = await texts(undefined);
    for (const [name, added] of Object.entries(ADDED)) {
      ok(off[name]!.length > 100 && !off[name]!.includes(NEW), `off: ${name} does not name ${NEW}`);
      ok(off[name] === unset[name], `off: ${name} is the same with the switch at 0 and left out`);
      ok(added.every((t) => on[name]!.split(t).length === 2), `on: ${name} has each new sentence once`);
      ok(added.reduce((text, t) => text.replace(t, ""), on[name]!) === off[name], `off: ${name} differs from the switched-on text by those sentences only`);
      ok(!on[name]!.replace(new RegExp(added.map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|"), "g"), "").includes(NEW), `on: ${name} names ${NEW} nowhere else`);
    }
    ok(mcpModernEraText("x") === "", "mcpModernEraText is empty with the switch left out");

    // The two handshake examples, with the switch on and off.
    for (const [state, text] of [["on", on], ["off", off]] as const) {
      const shown = [...text["opplevagent llms.txt"]!.matchAll(/"method":"initialize","params":\{"protocolVersion":"([^"]+)"/g)].map((m) => m[1]);
      ok(JSON.stringify(shown) === JSON.stringify([LATEST_PROTOCOL_VERSION, LATEST_PROTOCOL_VERSION]), `hs: ${state}: both examples show ${LATEST_PROTOCOL_VERSION} (got ${shown.join(", ")})`);
    }
    ok(SUPPORTED_PROTOCOL_VERSIONS.includes(LATEST_PROTOCOL_VERSION) && LATEST_PROTOCOL_VERSION < NEW, "hs: it is a handshake version, not the new one");
    const example = off["opplevagent llms.txt"]!.match(/-d '(\{"jsonrpc":"2\.0","method":"initialize".*?\})' \\/)?.[1] ?? "{}";
    const init = await fetch(`${base}/oa/mcp`, {
      method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" }, body: example,
    });
    ok(init.status === 200 && !!init.headers.get("mcp-session-id") && (await init.text()).includes(`"protocolVersion":"${LATEST_PROTOCOL_VERSION}"`), "hs: the example as written gets a session in that version");

    // f: the endpoint does what the texts say.
    const call = async (headers: Record<string, string>, meta?: Record<string, unknown>, method = "tools/call", params: Record<string, unknown> = { name: "list_experience_categories", arguments: {} }) => {
      const r = await fetch(`${base}/oa/mcp`, {
        method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...headers },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: { ...params, ...(meta ? { _meta: meta } : {}) } }),
      });
      const text = await r.text();
      return { status: r.status, code: Number(text.match(/"code":(-\d+)/)?.[1] ?? 0), limit: r.headers.get("ratelimit-limit") };
    };
    const bare = await call({});
    ok(bare.status === 404 && bare.code === -32001, `f: tools/call without initialize gets 404 / -32001 (got ${bare.status} / ${bare.code})`);
    for (const text of [on, off]) ok(text["opplevagent llms.txt"]!.includes("svarer 404 med JSON-RPC-feil -32001\n(\"Session not found\")"), "f: and llms.txt says so");
    process.env[MCP_MODERN_ERA_ENV] = "1";
    const meta = { "io.modelcontextprotocol/protocolVersion": NEW, "io.modelcontextprotocol/clientInfo": { name: "test", version: "1" }, "io.modelcontextprotocol/clientCapabilities": {} };
    const all: Record<string, string> = { "MCP-Protocol-Version": NEW, "Mcp-Method": "tools/call", "Mcp-Name": "list_experience_categories" };
    const anonymous = await call(all, meta);
    ok(anonymous.status === 200 && anonymous.limit === "1000", `f: a ${NEW} call with the three headers is answered, limit 1000 (got ${anonymous.status}, ${anonymous.limit})`);
    const keyed = await call({ ...all, "x-test-key": "1" }, meta);
    ok(keyed.status === 200 && keyed.limit === "600", `f: with a recognized key the limit is 600 (got ${keyed.status}, ${keyed.limit})`);
    for (const missing of Object.keys(all)) {
      const { [missing]: _left, ...rest } = all;
      const r = await call(rest, meta);
      ok(r.status === 400 && r.code === -32020, `f: without ${missing} it is 400 / -32020 (got ${r.status} / ${r.code})`);
    }
    const read = await call({ "MCP-Protocol-Version": NEW, "Mcp-Method": "resources/read" }, meta, "resources/read", { uri: "finnes://ikke" });
    ok(read.status === 400 && read.code === -32020, `f: resources/read without Mcp-Name is 400 / -32020 (got ${read.status} / ${read.code})`);
    const named = await call({ "MCP-Protocol-Version": NEW, "Mcp-Method": "resources/read", "Mcp-Name": "finnes://ikke" }, meta, "resources/read", { uri: "finnes://ikke" });
    ok(named.code !== -32020, `f: with Mcp-Name = the uri, resources/read passes the header check (got ${named.status} / ${named.code})`);

    // The privacy page: Rett fra Bonden's limiter, asked with the same kind of request.
    const { mcpPrimaryKey } = require("../middleware/mcp-rate-limit") as typeof import("../middleware/mcp-rate-limit");
    const keyOf = (extra: object): string => mcpPrimaryKey({ headers: { "mcp-protocol-version": NEW }, body: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "lokal_search", _meta: meta } }, ip: "203.0.113.7", socket: {}, ...extra } as any);
    ok(keyOf({}) === "modern:203.0.113.7", `f: a ${NEW} request without a key is counted per IP address (got ${keyOf({})})`);
    ok(keyOf({ consumerKeyId: 7 }) === "key:7", `f: with a recognized key it is counted per key (got ${keyOf({ consumerKeyId: 7 })})`);
  } catch (err: any) {
    s.failed++;
    s.failures.push(`✗ unexpected error — ${err?.stack || err}`);
  } finally {
    if (server) {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server!.close(() => resolve()));
    }
    for (const [k, value] of keep) { if (value === undefined) delete process.env[k]; else process.env[k] = value; }
  }
  return s;
}

if (require.main === module) {
  runMcpDiscoveryTextsTests({ log: true }).then((r) => {
    console.log(`\nmcp-discovery-texts: ${r.passed} passed, ${r.failed} failed`);
    for (const f of r.failures) console.log(f);
    process.exit(r.failed === 0 ? 0 : 1);
  });
}
