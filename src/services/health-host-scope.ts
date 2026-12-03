// ─── Host-scoped catalog / agent fields for GET /health ─────────────────────
// dev-request 2026-11-29-health-endpoint-ikke-host-isolert (A2A).
//
// The server answers /health on all three brand hosts (rettfrabonden.com,
// finn-tannlege.com, opplevagent.no). /health used to return every vertical's
// catalog count and RFB's `agents`-table numbers on every host, so a visitor
// of one brand could read the other brands' numbers. Same isolation principle
// as GET /api/stats (routes/a2a.ts lockedVerticalForStatsHost):
//
//   host contains "finn-tannlege" → dental:       catalog = { dental }
//   host contains "opplevagent"   → experiences:  catalog = { experiences }
//   every other host (rettfrabonden.com, lokal.fly.dev, localhost, Fly's
//   internal health checker)       → rfb:         catalog = { rfb }
//
// database.agents / traffic.totalAgents / traffic.activeCities are RFB
// `agents`-table numbers. On the rfb (default) host they are returned exactly as
// before; on the dental/experiences hosts they are omitted (those verticals'
// own stats — getDentalMarketplaceStats()/getExperiencesMarketplaceStats() —
// are uncached multi-query reads, too costly for this hot path).
//
// Pure function: index.ts passes in the already-computed values, so it adds no
// queries. The RFB agent count is a thunk so the dental/experiences hosts skip
// that COUNT(*).

import { catalogVerticalForHost, type CatalogVertical } from "./honest-count";

export interface HostScopedHealthInput {
  hostname: string | undefined;
  /** Cached getHealthCatalog() result (null per vertical until the first background fill). */
  catalog: Record<CatalogVertical, number | null>;
  /** RFB: SELECT COUNT(*) FROM agents WHERE is_active = 1 — only called on the rfb host. */
  rfbAgentCount: () => number;
  /** RFB: marketplaceRegistry.getStats() (already called by /health for database.latencyMs). */
  rfbStats: { totalAgents: number; cities: unknown[] };
}

export interface HostScopedHealthFields {
  vertical: CatalogVertical;
  catalog: Partial<Record<CatalogVertical, number | null>>;
  /** Present only on the rfb host. */
  databaseAgents?: number;
  /** Present only on the rfb host. */
  traffic?: { totalAgents: number; activeCities: number };
}

export function hostScopedHealthFields(input: HostScopedHealthInput): HostScopedHealthFields {
  const vertical = catalogVerticalForHost(input.hostname);
  const catalog = { [vertical]: input.catalog[vertical] ?? null } as Partial<Record<CatalogVertical, number | null>>;
  if (vertical !== "rfb") return { vertical, catalog };
  return {
    vertical,
    catalog,
    databaseAgents: input.rfbAgentCount(),
    traffic: { totalAgents: input.rfbStats.totalAgents, activeCities: input.rfbStats.cities.length },
  };
}
