#!/usr/bin/env node

// ─── Lokal MCP Server ────────────────────────────────────────
// This makes Lokal available as a tool in Claude Desktop.
//
// How it works:
//   1. Claude Desktop spawns this process via stdio
//   2. This server exposes 4 tools: search, discover, register, agent-info
//   3. When a user asks Claude "finn lokale grønnsaker i Oslo",
//      Claude calls our search tool, we hit the Lokal API,
//      and return structured results.
//
// Two modes:
//   - Local: talks to http://localhost:3000 (dev)
//   - Remote: talks to the deployed URL (production)
//
// Install: Add to claude_desktop_config.json:
//   { "mcpServers": { "lokal": { "command": "npx", "args": ["tsx", "src/mcp/server.ts"] } } }

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod/v3";

const API_BASE = process.env.LOKAL_API_URL || "http://localhost:3000";

// ─── Create MCP Server ──────────────────────────────────────

const server = new McpServer({
  name: "lokal",
  version: "0.11.0",
  description: "Local food marketplace for Norway — search 350+ farms, shops and producers. " +
    "Find fresh vegetables, fruit, meat, fish, dairy, honey, bread and more. " +
    "A2A-compatible agent marketplace. Lokal mat-markedsplass for Norge.",
});

// ─── Tool 1: Search (Natural Language) ──────────────────────
// The most important tool. Users say things like:
//   "finn ferske grønnsaker nær Grünerløkka"
//   "honning i Oslo"
//   "hvor kan jeg kjøpe egg lokalt?"

server.tool(
  "lokal_search",
  "Search for local food in Norway using natural language. Supports Norwegian and English. " +
  "Find fresh vegetables, fruit, meat, fish, dairy, honey, bread, berries, eggs, and herbs " +
  "from 350+ local farms and producers across Oslo, Bergen, Trondheim, and more. " +
  "USE THIS FOR PROXIMITY / 'near me' / 'nær meg' QUESTIONS: if you know the user's coordinates, " +
  "pass lat + lng (and optionally radius_km) and results are filtered and ranked by real distance; " +
  "query may then be empty. " +
  "Examples: 'fresh vegetables near Grünerløkka', 'honey Oslo', 'local eggs'.",
  {
    query: z.string().default("").describe("Naturlig språk søk etter lokal mat (norsk eller engelsk). Kan være tom når lat/lng er oppgitt."),
    lat: z.number().min(-90).max(90).optional().describe("Brukerens breddegrad (WGS84) for nærhetssøk"),
    lng: z.number().min(-180).max(180).optional().describe("Brukerens lengdegrad (WGS84). Må oppgis sammen med lat."),
    radius_km: z.number().min(1).max(500).optional().describe("Søkeradius i km rundt lat/lng. Standard 30."),
    limit: z.number().min(1).max(50).default(10).describe("Maks antall resultater"),
  },
  async ({ query, lat, lng, radius_km, limit }) => {
    try {
      // dev-request 2026-07-25-reisesok fix 0g(i): forward the caller's
      // position so the REST endpoint can do a real proximity search. Keeps
      // this stdio server's signature aligned with the hosted /mcp tool.
      const params = new URLSearchParams();
      if (query) params.set("q", query);
      if (typeof lat === "number" && typeof lng === "number") {
        params.set("lat", String(lat));
        params.set("lng", String(lng));
        if (typeof radius_km === "number") params.set("radius", String(radius_km));
      }
      if (!params.has("q") && !params.has("lat")) {
        return { content: [{ type: "text", text: "Oppgi enten `query` eller `lat` + `lng`. / Supply either `query` or `lat` + `lng`." }] };
      }
      params.set("limit", String(limit));
      const url = `${API_BASE}/api/marketplace/search?${params.toString()}`;
      const response = await fetch(url);
      const data = (await response.json()) as any;

      if (!data.success) {
        return { content: [{ type: "text", text: `Søk feilet: ${data.error}` }] };
      }

      // fix 0e: the search asked for "near me" but the server has no position.
      if (data.needs_location) {
        return { content: [{ type: "text", text: `📍 ${data.note}` }] };
      }

      // Format results for Claude
      let text = query
        ? `🥬 **Lokal mat-søk: "${query}"**\n`
        : `🥬 **Lokal mat nær deg**\n`;
      text += `Forstått som: ${formatParsed(data.parsed)}\n`;
      // fix 0b: never let the caller believe a nationwide fallback was a
      // local hit — the server now says so, so repeat it verbatim.
      if (data.note) text += `⚠️ ${data.note}\n`;
      // A search for a market by name («bondens marked oslo»): the markets come before the producers.
      if (data.markets?.length) {
        text += `Markeder:\n${data.markets.map((m: any) => `- **${m.name}**${m.city ? ` — ${m.city}` : ""}${m.nextMarketDay ? ` — neste markedsdag ${String(m.nextMarketDay.startAt).slice(0, 16).replace("T", " kl. ")}` : ""}\n  ${m.profileUrl}`).join("\n")}\n\n`;
      }
      if (data.count > 0 || !data.markets?.length) text += `Fant ${data.count} resultater:\n\n`;

      for (const r of data.results) {
        const a = r.agent;
        // dev-request 2026-07-25 Fase 1c (review B1 / follow-up 8): distanceKm
        // is present ONLY for address-precision producers. A city/kommune
        // centroid row carries distanceLabel («i Vadsø-området») instead —
        // surface it, or this tool silently drops the location line entirely
        // for every centroid row once the km figure is (correctly) withheld.
        const dist = a.location?.distanceKm ? `${a.location.distanceKm.toFixed(1)} km unna` : "";
        const approx = !dist && a.location?.distanceLabel
          ? `${a.location.distanceLabel} (omtrentlig posisjon)`
          : "";
        text += `**${a.name}** (score: ${(r.relevanceScore * 100).toFixed(0)}%)`;
        if (dist) text += ` — ${dist}`;
        else if (approx) text += ` — ${approx}`;
        text += `\n`;
        text += `  ${a.description.slice(0, 150)}\n`;
        if (a.categories.length) text += `  Kategorier: ${a.categories.join(", ")}\n`;
        if (a.tags.length) text += `  Tags: ${a.tags.join(", ")}\n`;
        if (r.matchReasons.length) text += `  Match: ${r.matchReasons.join(" · ")}\n`;
        text += `\n`;
      }

      return { content: [{ type: "text", text }] };
    } catch (err: any) {
      return { content: [{ type: "text", text: `Feil ved søk: ${err.message}. Er Lokal-serveren kjørende på ${API_BASE}?` }] };
    }
  }
);

// ─── Tool 2: Discover (Structured Query) ────────────────────
// For when Claude needs precise filtering:
//   categories, tags, geo-location, role

server.tool(
  "lokal_discover",
  "Structured search in the Lokal food agent registry. Filter by food categories " +
  "(vegetables, fruit, honey, dairy, eggs, meat, fish, bread, berries, herbs), " +
  "tags (seasonal, fresh, local, budget; \"organic\" matches only Debio-approved producers from Debio's public register), agent role, and geographic distance. " +
  "Returns ranked agents with trust scores and A2A endpoints.",
  {
    categories: z.array(z.string()).optional().describe("Kategorier: vegetables, fruit, berries, dairy, eggs, meat, fish, bread, honey, herbs"),
    tags: z.array(z.string()).optional().describe("Tags: seasonal, budget, local, fresh. The tag \"organic\" matches only Debio-approved producers (from Debio's public register)."),
    role: z.enum(["producer", "consumer", "logistics", "quality", "price-intel"]).default("producer").describe("Agentrolle"),
    lat: z.number().optional().describe("Breddegrad for avstandsfilter"),
    lng: z.number().optional().describe("Lengdegrad for avstandsfilter"),
    maxDistanceKm: z.number().optional().describe("Maks avstand i km"),
    limit: z.number().min(1).max(50).default(10).describe("Maks resultater"),
  },
  async ({ categories, tags, role, lat, lng, maxDistanceKm, limit }) => {
    try {
      const body: any = { role, limit };
      if (categories?.length) body.categories = categories;
      if (tags?.length) body.tags = tags;
      if (lat && lng) {
        body.location = { lat, lng };
        body.maxDistanceKm = maxDistanceKm || 15;
      }

      const response = await fetch(`${API_BASE}/api/marketplace/discover`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const data = (await response.json()) as any;

      let text = `🔍 **Strukturert søk**\n`;
      text += `Filter: ${JSON.stringify({ categories, tags, role, maxDistanceKm })}\n`;
      text += `Fant ${data.count} agenter:\n\n`;

      for (const r of data.results) {
        const a = r.agent;
        text += `**${a.name}** — ${a.role}\n`;
        text += `  ${a.description.slice(0, 150)}\n`;
        // Fase 1c — same rule as lokal_search above.
        if (a.location?.distanceKm) text += `  Avstand: ${a.location.distanceKm.toFixed(1)} km\n`;
        else if (a.location?.distanceLabel) text += `  Posisjon: ${a.location.distanceLabel} (omtrentlig)\n`;
        text += `  Verifisert av eier: ${a.isVerified ? "Ja" : "Nei"}\n\n`;
      }

      return { content: [{ type: "text", text }] };
    } catch (err: any) {
      return { content: [{ type: "text", text: `Feil: ${err.message}` }] };
    }
  }
);

// ─── Tool 2.5: Salgskanal (sales channel) ───────────────────
// dev-request 2026-07-06-rfb-salgskanal-kategorier (public slice, work item 5).
// Browse producers by HOW you get the goods (self-picking, farm shop, home
// delivery, farm café, REKO-ring) — a grouping distinct from product category
// or umbrella membership. Membership is auto-derived from producer profiles.

server.tool(
  "lokal_salgskanal",
  "Browse Norwegian food producers by SALES CHANNEL — how you actually get the goods, " +
  "rather than what they sell. Categories: selvplukk (self-picking of berries/fruit/vegetables), " +
  "hjemlevering (home delivery), gardsbutikk (farm shop), gardskafe-servering (farm café/serving), " +
  "reko-ring (REKO-ring pickup network). Call with no category to list all channels and their " +
  "producer counts; pass a category slug to get the producers in that channel.",
  {
    category: z
      .enum(["selvplukk", "hjemlevering", "gardsbutikk", "gardskafe-servering", "reko-ring"])
      .optional()
      .describe("Salgskanal-slug. Utelat for å liste alle kanaler med antall."),
    limit: z.number().min(1).max(200).default(50).describe("Maks produsenter (kun ved valgt kategori)"),
  },
  async ({ category, limit }) => {
    try {
      if (!category) {
        const response = await fetch(`${API_BASE}/api/marketplace/salgskanal`);
        const data = (await response.json()) as any;
        let text = `🧺 **Salgskanaler** (${data.count})\n\n`;
        for (const c of data.categories || []) {
          text += `**${c.name}** (\`${c.slug}\`) — ${c.count} produsenter\n  ${c.page_url}\n`;
        }
        text += `\nBruk \`category\` for å hente produsentene i én kanal.`;
        return { content: [{ type: "text", text }] };
      }

      const response = await fetch(
        `${API_BASE}/api/marketplace/salgskanal/${category}?limit=${limit}`,
      );
      const data = (await response.json()) as any;
      if (!data.success) {
        return { content: [{ type: "text", text: `❌ ${data.error || "Ukjent kategori"}` }] };
      }
      let text = `🧺 **${data.name}** — ${data.count} produsenter\n${data.page_url}\n\n`;
      for (const p of data.producers || []) {
        text += `**${p.name}**${p.city ? ` — ${p.city}` : ""}\n`;
        text += `  Verifisert av eier: ${p.isVerified ? "Ja" : "Nei"}\n`;
        text += `  ${p.profile_url}\n`;
      }
      return { content: [{ type: "text", text }] };
    } catch (err: any) {
      return { content: [{ type: "text", text: `Feil: ${err.message}` }] };
    }
  },
);

// ─── Tool 3: Register Agent ─────────────────────────────────
// Let producers register directly from Claude

server.tool(
  "lokal_register",
  "Register a new food producer, farm, shop, or cooperative as an agent in the Lokal marketplace. " +
  "Returns an API key for future updates. Once registered, the agent becomes discoverable " +
  "by consumer agents and can participate in A2A negotiations.",
  {
    name: z.string().describe("Agentens navn"),
    description: z.string().min(10).describe("Beskrivelse av hva agenten tilbyr"),
    provider: z.string().describe("Organisasjon bak agenten"),
    contactEmail: z.string().email().describe("Kontakt-epost"),
    url: z.string().url().describe("Agentens URL/endepunkt"),
    role: z.enum(["producer", "consumer", "logistics", "quality", "price-intel"]).describe("Agentrolle"),
    categories: z.array(z.string()).describe("Kategorier: vegetables, fruit, honey, etc."),
    tags: z.array(z.string()).describe("Tags: local, fresh, seasonal, etc."),
    city: z.string().default("Oslo").describe("By"),
    lat: z.number().optional().describe("Breddegrad"),
    lng: z.number().optional().describe("Lengdegrad"),
  },
  async ({ name, description, provider, contactEmail, url, role, categories, tags, city, lat, lng }) => {
    try {
      const body: any = {
        name, description, provider, contactEmail, url, role, categories, tags,
        skills: [{ id: "default", name: name, description: description, tags: [...categories, ...tags] }],
      };
      if (lat && lng) body.location = { lat, lng, city };

      const response = await fetch(`${API_BASE}/api/marketplace/register`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const data = (await response.json()) as any;

      if (data.success) {
        return {
          content: [{
            type: "text",
            text: `✅ **Agent registrert!**\nID: ${data.data.id}\nAPI-nøkkel: ${data.data.apiKey}\nAgent Card: ${data.data.agentCardUrl}\n\n⚠️ Ta vare på API-nøkkelen — den trengs for å oppdatere agenten.`,
          }],
        };
      }
      return { content: [{ type: "text", text: `❌ Registrering feilet: ${JSON.stringify(data)}` }] };
    } catch (err: any) {
      return { content: [{ type: "text", text: `Feil: ${err.message}` }] };
    }
  }
);

// ─── Tool 4: Platform Info ──────────────────────────────────
// Quick overview of the registry

server.tool(
  "lokal_info",
  "Get Rett fra Bonden platform statistics: total agents, active producers, cities covered, " +
  "health status, and A2A endpoint info. Use to verify the platform is running.",
  {},
  async () => {
    try {
      const [statsRes, healthRes] = await Promise.all([
        fetch(`${API_BASE}/api/marketplace/stats`),
        fetch(`${API_BASE}/health`),
      ]);
      const stats = (await statsRes.json()) as any;
      const health = (await healthRes.json()) as any;

      const s = stats.data;
      let text = `📊 **Rett fra Bonden: plattforminfo**\n`;
      text += `Status: ${health.status} | Versjon: ${health.version} | DB: ${health.database}\n`;
      text += `Oppetid: ${Math.floor(health.uptime / 60)} min\n\n`;
      text += `Agenter: ${s.totalAgents} totalt, ${s.activeProducers} aktive produsenter\n`;
      text += `Byer: ${s.cities.join(", ")}\n`;
      text += `Listings: ${s.totalListings}\n`;
      text += `\nA2A endpoint: ${API_BASE}/a2a\n`;
      text += `Agent Card: ${API_BASE}/.well-known/agent.json\n`;

      return { content: [{ type: "text", text }] };
    } catch (err: any) {
      return { content: [{ type: "text", text: `Kan ikke nå Lokal-serveren på ${API_BASE}: ${err.message}` }] };
    }
  }
);

// ─── Tool 5: A2A JSON-RPC (raw) ────────────────────────────
// For power users / other agent frameworks

server.tool(
  "lokal_jsonrpc",
  "Send a raw JSON-RPC 2.0 request to the Lokal A2A endpoint. " +
  "For advanced agent-to-agent communication using the A2A protocol standard.",
  {
    method: z.string().describe("JSON-RPC metode: message/send, tasks/get, tasks/list"),
    params: z.record(z.any()).describe("Metode-parametere som JSON objekt"),
  },
  async ({ method, params }) => {
    try {
      const response = await fetch(`${API_BASE}/a2a`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", method, params, id: Date.now().toString() }),
      });
      const data = (await response.json()) as any;

      return {
        content: [{ type: "text", text: `JSON-RPC Response:\n\`\`\`json\n${JSON.stringify(data, null, 2)}\n\`\`\`` }],
      };
    } catch (err: any) {
      return { content: [{ type: "text", text: `JSON-RPC feil: ${err.message}` }] };
    }
  }
);

// ─── Helper ─────────────────────────────────────────────────

function formatParsed(parsed: any): string {
  const parts: string[] = [];
  if (parsed.categories?.length) parts.push(`kategorier=[${parsed.categories.join(",")}]`);
  if (parsed.tags?.length) parts.push(`tags=[${parsed.tags.join(",")}]`);
  if (parsed.location) parts.push(`lokasjon=(${parsed.location.lat.toFixed(2)}, ${parsed.location.lng.toFixed(2)})`);
  if (parsed.maxDistanceKm) parts.push(`maks ${parsed.maxDistanceKm}km`);
  return parts.join(", ") || "alle produsenter";
}

// ─── Connect via stdio ──────────────────────────────────────

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error("🥬 Lokal MCP Server connected via stdio");
  console.error(`   API: ${API_BASE}`);
}

main().catch(err => {
  console.error("Fatal:", err);
  process.exit(1);
});
