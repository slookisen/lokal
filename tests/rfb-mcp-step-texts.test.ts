/**
 * rfb-mcp-step-texts.test.ts — dev-request 2026-11-09-rfb-chatgpt-knapper-til-appen,
 * part B: every Rett fra Bonden MCP tool carries Norwegian step texts
 * (`_meta["openai/toolInvocation/invoking"|"invoked"]`), as the Opplevagent MCP does.
 *
 * Two ways to run:
 *   1. Standalone:  npx tsx tests/rfb-mcp-step-texts.test.ts
 *   2. Wired into the gate: tests/test.ts calls runRfbMcpStepTextsTests().
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

export interface TestSummary {
  passed: number;
  failed: number;
  failures: string[];
}

const INVOKING = "openai/toolInvocation/invoking";
const INVOKED = "openai/toolInvocation/invoked";

const EXPECTED: Record<string, [string, string]> = {
  lokal_search: ["Søker etter lokal mat …", "Fant lokal mat"],
  lokal_discover: ["Leter etter produsenter …", "Fant produsenter"],
  lokal_info: ["Henter produsentinfo …", "Hentet produsentinfo"],
  lokal_stats: ["Henter tall …", "Hentet tall"],
  lokal_list_umbrellas: ["Henter nettverk …", "Hentet nettverk"],
  lokal_get_umbrella_members: ["Henter medlemmer …", "Hentet medlemmer"],
  lokal_get_producer_affiliations: ["Henter tilknytninger …", "Hentet tilknytninger"],
  lokal_bm_next_markets: ["Ser etter Bondens marked …", "Fant markedsdager"],
  lokal_geocode: ["Finner stedet …", "Fant stedet"],
  lokal_find_offers: ["Ser etter varer å kjøpe …", "Fant tilbud"],
  lokal_plan_shopping: ["Lager handleplan …", "Handleplanen er klar"],
  lokal_cart_create: ["Lager handlekurv …", "Handlekurven er klar"],
  lokal_cart_add_item: ["Legger i kurven …", "Kurven er oppdatert"],
  lokal_cart_view: ["Henter handlekurven …", "Hentet handlekurven"],
  lokal_cart_submit: ["Sender inn henteordren …", "Henteordren er behandlet"],
  lokal_order_status: ["Henter ordrestatus …", "Hentet ordrestatus"],
  lokal_order_cancel: ["Avbestiller …", "Avbestillingen er behandlet"],
  lokal_order_picked_up: ["Melder henting …", "Hentingen er behandlet"],
  lokal_order_message: ["Sender melding …", "Meldingen er behandlet"],
};

const MUTATING = [
  "lokal_cart_create", "lokal_cart_add_item", "lokal_cart_submit",
  "lokal_order_cancel", "lokal_order_picked_up", "lokal_order_message",
];

/** tools/list of the RFB MCP as a client gets it, with every tool registered (order actions and the shopping planner on). */
async function liveTools(): Promise<Array<{ name: string; _meta?: Record<string, unknown> }>> {
  const prev = process.env.ORDER_AGENT_ACTIONS_ENABLED;
  const prevPlanner = process.env.SHOPPING_PLANNER_ENABLED;
  process.env.ORDER_AGENT_ACTIONS_ENABLED = "1";
  process.env.SHOPPING_PLANNER_ENABLED = "1";
  try {
    const { registerTools } = require("../src/routes/mcp") as typeof import("../src/routes/mcp");
    const server = new McpServer({ name: "rfb-step-texts", version: "0.0.0" });
    registerTools(server);
    const [clientT, serverT] = InMemoryTransport.createLinkedPair();
    await server.connect(serverT);
    const client = new Client({ name: "rfb-step-texts", version: "0.0.0" });
    await client.connect(clientT);
    try {
      return (await client.listTools()).tools as any;
    } finally {
      await client.close();
      await server.close();
    }
  } finally {
    if (prev === undefined) delete process.env.ORDER_AGENT_ACTIONS_ENABLED;
    else process.env.ORDER_AGENT_ACTIONS_ENABLED = prev;
    if (prevPlanner === undefined) delete process.env.SHOPPING_PLANNER_ENABLED;
    else process.env.SHOPPING_PLANNER_ENABLED = prevPlanner;
  }
}

export async function runRfbMcpStepTextsTests(opts: { log?: boolean } = {}): Promise<TestSummary> {
  const log = opts.log ?? false;
  let passed = 0;
  let failed = 0;
  const failures: string[] = [];
  const check = (cond: boolean, label: string) => {
    if (cond) { passed++; if (log) console.log(`  ✓ ${label}`); }
    else { failed++; failures.push(label); if (log) console.log(`  ✗ ${label}`); }
  };

  const tools = await liveTools();
  check(tools.length >= 19, `rfb-st-0: all ${tools.length} registered tools enumerated (>= 19)`);

  // 1. Every registered tool has both non-empty step texts.
  for (const t of tools) {
    const a = t._meta?.[INVOKING];
    const b = t._meta?.[INVOKED];
    check(typeof a === "string" && a.trim().length > 0 && typeof b === "string" && b.trim().length > 0,
      `rfb-st-1: ${t.name} has non-empty ${INVOKING} and ${INVOKED}`);
  }

  // 2. The exact strings, and the map covers exactly the registered tools.
  const byName = new Map(tools.map((t) => [t.name, t]));
  for (const [name, [invoking, invoked]] of Object.entries(EXPECTED)) {
    const t = byName.get(name);
    check(t?._meta?.[INVOKING] === invoking, `rfb-st-2: ${name} invoking is «${invoking}»`);
    check(t?._meta?.[INVOKED] === invoked, `rfb-st-2: ${name} invoked is «${invoked}»`);
  }
  check([...byName.keys()].sort().join(",") === Object.keys(EXPECTED).sort().join(","),
    "rfb-st-2b: the registered tools are exactly the 19 tools with expected texts");
  const { RFB_TOOL_STEP_TEXTS } = require("../src/routes/mcp") as typeof import("../src/routes/mcp");
  check(Object.entries(EXPECTED).every(([n, [a, b]]) => RFB_TOOL_STEP_TEXTS[n]?.invoking === a && RFB_TOOL_STEP_TEXTS[n]?.invoked === b)
    && Object.keys(RFB_TOOL_STEP_TEXTS).length === Object.keys(EXPECTED).length,
    "rfb-st-2c: RFB_TOOL_STEP_TEXTS equals the expected map");

  // 3. A mutating tool's `invoked` never claims sent / confirmed / cancelled.
  for (const name of MUTATING) {
    const invoked = String(byName.get(name)?._meta?.[INVOKED] ?? "");
    check(invoked.length > 0 && !/sendt|bekreftet|avbestilt/i.test(invoked),
      `rfb-st-3: ${name} invoked («${invoked}») has no sendt/bekreftet/avbestilt`);
  }

  // 4. Real æ/ø/å, not stripped.
  const text = (n: string, k: string) => String(byName.get(n)?._meta?.[k] ?? "");
  check(text("lokal_search", INVOKING).includes("Søker"), "rfb-st-4: «Søker» keeps ø");
  check(text("lokal_find_offers", INVOKING).includes("å kjøpe"), "rfb-st-4: «å kjøpe» keeps å and ø");
  const all = tools.map((t) => `${text(t.name, INVOKING)} ${text(t.name, INVOKED)}`).join(" ");
  check(/[æøå]/.test(all), "rfb-st-4: the step texts contain real æ/ø/å");
  check(!/\bn r\b/i.test(all), "rfb-st-4: no æ/ø/å stripped to a gap");

  return { passed, failed, failures };
}

if (require.main === module) {
  runRfbMcpStepTextsTests({ log: true }).then((s) => {
    console.log(`\n${s.passed} passed, ${s.failed} failed`);
    for (const f of s.failures) console.log(f);
    process.exit(s.failed > 0 ? 1 : 0);
  });
}
