/**
 * mcp-plan-shopping.test.ts — shopping planner, slice S3: lokal_plan_shopping
 * as an MCP client gets it (in-memory transport), and what the flag changes.
 * No routing service, no network.
 *
 * Standalone: npx tsx src/routes/mcp-plan-shopping.test.ts
 */
import express from "express";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import Database from "better-sqlite3";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { __setDbForTesting, __initSchemaForTesting, __peekDbForTesting } from "../database/init";

export interface TestSummary { passed: number; failed: number; failures: string[] }

const FLAGS = ["SHOPPING_PLANNER_ENABLED", "HANDLELISTE_ENABLED", "ROUTING_PROVIDER", "PRODUSENTLOFTET_ENABLED"] as const;

export async function runMcpPlanShoppingTests(opts: { log?: boolean } = {}): Promise<TestSummary> {
  let passed = 0, failed = 0;
  const failures: string[] = [];
  const ok = (cond: boolean, label: string): void => { if (cond) passed++; else { failed++; failures.push(`✗ ${label}`); } if (opts.log) console.info(`  ${cond ? "✓" : "✗"} ${label}`); };
  const eq = (a: unknown, b: unknown, label: string): void => ok(JSON.stringify(a) === JSON.stringify(b), `${label} (expected ${JSON.stringify(b)}, got ${JSON.stringify(a)})`);

  const prevDb = __peekDbForTesting();
  const saved = Object.fromEntries(FLAGS.map((f) => [f, process.env[f]]));
  const db = new Database(":memory:");
  __setDbForTesting(db as any);
  const prevLog = console.log;
  console.log = () => { /* quiet */ };
  let server: Server | undefined;
  try {
    __initSchemaForTesting(db as any);
    const add = (id: string, lat: number, products: string[]): void => {
      db.prepare(`INSERT INTO agents (id, name, description, provider, contact_email, url, role, api_key, lat, lng, city, geo_precision, is_active, is_verified)
        VALUES (?, ?, 't', 't', ?, 'https://example.com', 'producer', ?, ?, 10.75, 'Oslo', 'address', 1, 0)`).run(id, `${id} gård`, `${id}@example.com`, `k-${id}`, lat);
      db.prepare("INSERT INTO agent_knowledge (agent_id, verification_status, email) VALUES (?, 'verified', ?)").run(id, `${id}@example.com`);
      products.forEach((p, i) => db.prepare("INSERT INTO products (id, agent_id, name, name_norm) VALUES (?, ?, ?, ?)").run(`${id}-${i}`, id, p, p.toLowerCase()));
    };
    add("gront", 59.95, ["Poteter", "Gulrøtter"]);
    add("meieri", 59.97, ["Hemsmør", "Gårdsost"]);
    process.env.ROUTING_PROVIDER = "none";

    const mcp = require("./mcp") as typeof import("./mcp");
    const connect = async (): Promise<Client> => {
      const server = new McpServer({ name: "t", version: "0" });
      mcp.registerTools(server);
      const [a, b] = InMemoryTransport.createLinkedPair();
      await server.connect(b);
      const client = new Client({ name: "t", version: "0" });
      await client.connect(a);
      return client;
    };

    delete process.env.SHOPPING_PLANNER_ENABLED;
    const off = await connect();
    const offTools = (await off.listTools()).tools;
    ok(!offTools.some((t) => t.name === "lokal_plan_shopping") && !mcp.rfbMcpInstructions().includes("lokal_plan_shopping"), "flag off: the tool is not there and nothing names it");

    process.env.SHOPPING_PLANNER_ENABLED = "1";
    delete process.env.HANDLELISTE_ENABLED;
    const client = await connect();
    const tools = (await client.listTools()).tools;
    const tool = tools.find((t) => t.name === "lokal_plan_shopping")!;
    ok(!!tool, "flag on: the tool is listed");
    eq([tool.annotations?.readOnlyHint, tool.annotations?.destructiveHint], [true, false], "read-only");
    eq(tool.inputSchema.required, ["items"], "only the list is required, so a missing place gives a question, not an error");
    ok(/lokal_plan_shopping/.test(tools.find((t) => t.name === "lokal_find_offers")?.description ?? "") && !/one local food item or a shopping list/.test(tools.find((t) => t.name === "lokal_find_offers")?.description ?? ""), "lokal_find_offers sends a whole list to the planner");
    ok(/call lokal_plan_shopping once with the whole list/.test(mcp.rfbMcpInstructions()), "the server instructions name it");

    const call = async (args: Record<string, unknown>): Promise<{ text: string; json: any; isError: boolean }> => {
      const r = await client.callTool({ name: "lokal_plan_shopping", arguments: args }) as any;
      const text = String(r.content?.[0]?.text ?? "");
      let json: any = null;
      try { json = JSON.parse(text); } catch { /* a plain text answer */ }
      return { text, json, isError: r.isError === true };
    };
    const plan = await call({ items: ["2 kg poteter", "gulrøtter", "smør", "kaffe"], lat: 59.93, lng: 10.75 });
    eq([plan.json?.status, plan.json?.plans?.[0]?.items_covered, plan.json?.plans?.[0]?.missing], ["ok", 3, ["kaffe"]], "a plan with what it covers and what it does not");
    ok(plan.json.plans[0].drive_minutes === null && !!plan.json.plans[0].drive_note, "no routing service: no driving time, and it says so");
    ok(/utm_medium=mcp/.test(plan.json.plans[0].stops[0].profile_url), "profile links are tagged like in the other tools");
    ok(!/@example\.com/.test(plan.text), "no e-mail address");
    ok(!("list_url" in plan.json), "no link to a page that is off");
    process.env.HANDLELISTE_ENABLED = "1";
    const linked = await call({ items: ["2 kg poteter", "smør & brød"], lat: 59.93, lng: 10.75 });
    const url = new URL(linked.json.list_url);
    eq([url.pathname, url.search, new URLSearchParams(url.hash.slice(1)).get("varer")], ["/handleliste", "", "2 kg poteter\nsmør & brød"], "the link carries the list after «#» only");
    ok(!url.hash.includes("59.93"), "coordinates are not in the link");

    eq((await call({ items: ["egg"] })).json?.status, "needs_place", "no place: the assistant is told to ask");
    const abroad = await call({ items: ["egg"], near: "Stockholm" });
    ok(/utenfor|outside/.test(abroad.text) && !abroad.json, "a place outside Norway gets no producers");
    ok((await call({ items: Array.from({ length: 51 }, (_, i) => `vare ${i}`), lat: 59.93, lng: 10.75 })).isError, "more than 50 items is refused");
    const long = Array.from({ length: 20 }, (_, i) => ["poteter", "gulrøtter", "smør", "ost", "egg", "honning", "brød", "melk", "løk", "kål", "epler", "laks", "salami", "rømme", "kjøttdeig", "lammekjøtt", "tomater", "salat", "syltetøy", "eplejuice"][i]!);
    const big = await call({ items: long, lat: 59.93, lng: 10.75 });
    ok(big.text.length < 7000, `20 items stay under about 2 000 tokens (${big.text.length} characters)`);

    // The ranking page says how a plan is chosen, only while the planner is on.
    const { renderSlikRangererViRfb } = require("./slik-rangerer-vi") as typeof import("./slik-rangerer-vi");
    ok(/handleplan/.test(renderSlikRangererViRfb("no", { SHOPPING_PLANNER_ENABLED: "1" } as any)) && /shopping plan/.test(renderSlikRangererViRfb("en", { SHOPPING_PLANNER_ENABLED: "1" } as any)), "«Slik rangerer vi» explains the plan");
    ok(!/handleplan/.test(renderSlikRangererViRfb("no", {} as any)), "and says nothing while it is off");
    await client.close();
    await off.close();

    // ── Its own quota, on the real router (the chain in index.ts is not mounted here) ──
    const app = express();
    app.use(express.json());
    app.use("/mcp", mcp.default);
    server = app.listen(0, "127.0.0.1");
    await new Promise((r) => server!.once("listening", r));
    const url2 = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;
    const send = async (body: object, sid?: string): Promise<{ status: number; limit: string | null; sid: string | null; text: string }> => {
      const r = await fetch(url2, { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...(sid ? { "Mcp-Session-Id": sid } : {}) }, body: JSON.stringify({ jsonrpc: "2.0", ...body }) });
      return { status: r.status, limit: r.headers.get("ratelimit-limit"), sid: r.headers.get("mcp-session-id"), text: await r.text() };
    };
    const session = async (): Promise<string> => {
      const r = await send({ id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "0" } } });
      await send({ method: "notifications/initialized" }, r.sid!);
      return r.sid!;
    };
    const planCall = (id: number) => ({ id, method: "tools/call", params: { name: "lokal_plan_shopping", arguments: { items: ["poteter"] } } });
    const one = await session();
    const first = await send(planCall(2), one);
    eq([first.status, first.limit], [200, String(mcp.PLAN_SHOPPING_LIMIT.max)], "the tool has its own quota");
    let last = first;
    for (let i = 1; i <= mcp.PLAN_SHOPPING_LIMIT.max; i++) last = await send(planCall(100 + i), one);
    eq([last.status, JSON.parse(last.text)], [429, { jsonrpc: "2.0", error: { code: -32000, message: "Rate limit exceeded" }, id: 160 }], "call 61 within the hour is refused, as a JSON-RPC error");
    const list = await send({ id: 200, method: "tools/list" }, one);
    eq([list.status, list.limit], [200, null], "every other request from the same session goes on as before");
    eq((await send(planCall(3), await session())).status, 200, "another user at the same address is not affected");
    delete process.env.SHOPPING_PLANNER_ENABLED;
    eq((await send(planCall(4), one)).limit, null, "flag off: no quota and no header");
  } catch (e: any) {
    failed++; failures.push("✗ unexpected: " + String(e?.stack || e));
  } finally {
    server?.closeAllConnections();
    server?.close();
    console.log = prevLog;
    for (const f of FLAGS) { if (saved[f] === undefined) delete process.env[f]; else process.env[f] = saved[f]; }
    __setDbForTesting(prevDb as any);
    db.close();
  }
  return { passed, failed, failures };
}

if (require.main === module) {
  runMcpPlanShoppingTests({ log: true }).then((s) => { console.log(`\n  mcp-plan-shopping: ${s.passed} passed, ${s.failed} failed`); for (const f of s.failures) console.log("  " + f); process.exit(s.failed ? 1 : 0); });
}
