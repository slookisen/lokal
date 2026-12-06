// ─── Distribution channels: ONE source for the three agent cards ────────────
// Each vertical's `x-distribution` (rfb marketplace-registry, dental-agent-card,
// experiences-agent-card) is mapped from this list (A2A dev-request
// 2026-10-16-distribusjon-synk, slice G1-S4). `probe` is exactly what the
// visibility routine should fetch to check the channel; `verifiedAt` is the date
// the URL last answered. No version numbers or catalogue counts in `description`
// (they go stale — the numbers live in distribution/catalog-claims.json).
//
// `install: AGENT_CARD` means "the vertical's own /.well-known/agent-card.json",
// resolved per request by `distributionFor`.

export type DistributionVertical = "rfb" | "dental" | "experiences";

export const AGENT_CARD = "agent-card" as const;

export interface DistributionChannel {
  channel: string;
  url: string;
  install: string;
  status: "live";
  description: string;
  verifiedAt: string;
  probe: { url: string; expect: number };
}

type Entry = Omit<DistributionChannel, "status" | "verifiedAt" | "probe"> & {
  verifiedAt?: string;
};

// Opplevagent's ChatGPT app (published plugin). Replaces the Opplevagent Custom GPT, which
// OpenAI retires on 2026-12-11. Single source for the homepage link and llms.txt
// (experiences-seo.ts) and the experiences distribution channel.
export const OPPLEVAGENT_CHATGPT_APP_URL =
  "https://chatgpt.com/plugins/plugin_asdk_app_6acbf2d0f8e88191bd6bdacea7f13fa1";

const VERIFIED = "2026-10-16";
const STDIO_DESC = "Stdio-transport package for local Claude Desktop / Cursor / Cline installs.";
const A2A_DESC = "A2A protocol registry listing — direct JSON-RPC at /a2a.";

// Rett fra Bonden's ChatGPT app (MCP on rettfrabonden.com/mcp). Replaces the RFB Custom
// GPT, which OpenAI retires on 2026-12-11. Single source for every "ChatGPT" link on the
// RFB site (seo.ts homepage buttons, discovery.ts llms.txt); src/public/app.html is static
// and carries the same literal.
export const RFB_CHATGPT_APP_URL =
  "https://chatgpt.com/plugins/plugin_asdk_app_6acbf3965a9881918afbcacd99a8e157";
// Rett fra Bonden in Claude — single source for every "Claude" link on the RFB site (seo.ts
// homepage buttons + /teknologi#claude-mcp + /guide-mat-ai, discovery.ts llms.txt);
// src/public/app.html is static and carries the same literal. RFB is not yet published in
// Claude's connector directory (in review), so this opens Claude's pre-filled "Add custom
// connector" dialog (name + https://rettfrabonden.com/mcp). Once published, replace it with
// "https://claude.ai/directory/connectors/rett-fra-bonden" (one line; update app.html too).
// Deliberately NOT a CHANNELS entry: x-distribution probes expect 200, and claude.ai
// answers 403 to robots, so a claude.ai probe would always read as broken.
export const RFB_CLAUDE_CONNECTOR_URL =
  "https://claude.ai/customize/connectors?modal=add-custom-connector&connectorName=Rett%20fra%20Bonden&connectorUrl=https%3A%2F%2Frettfrabonden.com%2Fmcp";
// No dental custom-gpt entry (removed 2026-12-05, dev-request
// 2026-12-05-finn-tannlege-fra-egendefinert-gpt-til-chatgpt-plugin S1): OpenAI retires
// custom GPTs on 2026-12-11 and the Finn tannlege GPT page goes away. Add a ChatGPT channel
// back only as a ChatGPT app/plugin listing that answers 200.
// No Smithery entry (removed 2026-11-29, dev-request 2026-11-29-gjennomgang-fem-kodefeil K4):
// Smithery shut down its hosted proxy on 2026-10-31, and the listing page
// https://smithery.ai/servers/@slookisen/rettfrabonden answers 404 «Not found». Add the
// channel back only with a listing that answers 200 (x-distribution probes expect 200).

const CHANNELS: Record<DistributionVertical, Entry[]> = {
  rfb: [
    {
      channel: "npm",
      url: "https://www.npmjs.com/package/lokal-mcp",
      install: "npx lokal-mcp",
      description: STDIO_DESC,
    },
    {
      channel: "a2a-registry",
      url: "https://a2aregistry.org/agents/00157ca1-450f-4341-91a5-dbcab7a667ef/",
      install: AGENT_CARD,
      description: A2A_DESC,
    },
    {
      channel: "official-mcp-registry",
      url: "https://registry.modelcontextprotocol.io/v0/servers?search=lokal",
      install: "npx lokal-mcp",
      description: "Official Model Context Protocol Registry — io.github.slookisen/lokal-mcp.",
    },
    {
      channel: "glama",
      url: "https://glama.ai/mcp/servers/slookisen/lokal",
      install: "npx lokal-mcp",
      description: "Glama MCP servers directory listing.",
    },
    {
      channel: "mcp-so",
      url: "https://mcp.so/servers/rett-fra-bonden-lokal",
      install: "npx lokal-mcp",
      description: "mcp.so MCP servers directory listing.",
    },
    {
      channel: "custom-gpt",
      url: RFB_CHATGPT_APP_URL,
      install: RFB_CHATGPT_APP_URL,
      description: "ChatGPT app — Rett fra Bonden local-food discovery (MCP on rettfrabonden.com).",
    },
    {
      channel: "agenstry",
      url: "https://agenstry.com/agents/rettfrabonden.com",
      install: AGENT_CARD,
      description: "Agenstry A2A agent directory — auto-indexed from agent-card.json; drift-monitored.",
    },
  ],
  dental: [
    {
      channel: "npm",
      url: "https://www.npmjs.com/package/finn-tannlege-mcp",
      install: "npx finn-tannlege-mcp",
      description: STDIO_DESC,
    },
    {
      channel: "official-mcp-registry",
      url: "https://registry.modelcontextprotocol.io/v0/servers?search=finn-tannlege",
      install: "npx finn-tannlege-mcp",
      description: "Official Model Context Protocol Registry — io.github.slookisen/finn-tannlege-mcp.",
    },
    {
      channel: "glama",
      url: "https://glama.ai/mcp/connectors/com.finn-tannlege/finn-tannlege",
      install: "npx finn-tannlege-mcp",
      description: "Glama MCP servers directory listing.",
    },
    {
      channel: "mcp-so",
      url: "https://mcp.so/servers/finn-tannlege",
      install: "npx finn-tannlege-mcp",
      description: "mcp.so MCP servers directory listing.",
    },
    {
      channel: "a2a-registry",
      url: "https://a2aregistry.org/agents/cd035cbe-46f9-4591-889e-e4fa20663113/",
      install: AGENT_CARD,
      description: A2A_DESC,
    },
    {
      channel: "agenstry",
      url: "https://agenstry.com/agents/finn-tannlege.com",
      install: AGENT_CARD,
      description: "Agenstry A2A agent directory — auto-indexed from agent-card.json.",
    },
  ],
  experiences: [
    {
      channel: "custom-gpt",
      url: OPPLEVAGENT_CHATGPT_APP_URL,
      install: OPPLEVAGENT_CHATGPT_APP_URL,
      description: "ChatGPT app — Opplevagent experiences discovery (published ChatGPT plugin).",
    },
    {
      channel: "npm",
      url: "https://www.npmjs.com/package/opplevagent-mcp",
      install: "npx opplevagent-mcp",
      description: STDIO_DESC,
    },
    {
      channel: "official-mcp-registry",
      url: "https://registry.modelcontextprotocol.io/v0/servers?search=opplevagent",
      install: "npx opplevagent-mcp",
      description: "Official Model Context Protocol Registry — io.github.slookisen/opplevagent-mcp.",
    },
    {
      channel: "mcp-so",
      url: "https://mcp.so/servers/opplevagent-mcp",
      install: "npx opplevagent-mcp",
      description: "mcp.so MCP servers directory listing.",
    },
    {
      channel: "a2a-registry",
      url: "https://a2aregistry.org/agents/38eee4e2-cb59-4562-90d1-416ce91ca2bd/",
      install: AGENT_CARD,
      description: A2A_DESC,
    },
    {
      channel: "agenstry",
      url: "https://agenstry.com/agents/opplevagent.no",
      install: AGENT_CARD,
      description: "Agenstry A2A agent directory — auto-indexed from agent-card.json.",
    },
  ],
};

/** The `x-distribution` list for one vertical; `agentCardUrl` fills `install: AGENT_CARD`. */
export function distributionFor(vertical: DistributionVertical, agentCardUrl: string): DistributionChannel[] {
  return CHANNELS[vertical].map((e) => ({
    channel: e.channel,
    url: e.url,
    install: e.install === AGENT_CARD ? agentCardUrl : e.install,
    status: "live" as const,
    description: e.description,
    verifiedAt: e.verifiedAt ?? VERIFIED,
    probe: { url: e.url, expect: 200 },
  }));
}
