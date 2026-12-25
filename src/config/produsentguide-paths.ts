/**
 * produsentguide-paths.ts — the addresses of the guides for producers
 * («Produsentløftet» P5-4, A2A dev-request
 * 2026-12-15-produsentloftet-p5-ai-flatene-svarer-produsenter).
 *
 * Kept apart from the texts (routes/produsentguider-tekster.ts) so a service
 * can name the guides without importing a route module: the weekly search
 * report asks Google for each guide's own numbers (P5-5,
 * services/search-console-fetch.ts).
 */

export const PRODUSENT_GUIDE_PATHS = {
  rfb: {
    ai: "/guide-bli-funnet-av-ai",
    opplysninger: "/guide-sju-opplysninger",
    reko: "/guide-reko-uten-nettside",
  },
  opplevagent: {
    ai: "/guide-bli-funnet-av-ai",
  },
} as const;

export type ProdusentGuideSite = keyof typeof PRODUSENT_GUIDE_PATHS;

/**
 * What the guides' links to the check page carry, so a visit that came from a
 * guide can be counted. The page-view log keeps utm_source, utm_medium and
 * utm_campaign and nothing else from the query (utils/utm-capture.ts), and the
 * site sends no referrer, so this is the one way to see it.
 * utm_campaign is the guide's key. Read it in GET /admin/analytics/utm.
 */
export const PRODUSENT_GUIDE_UTM = { source: "produsentguide", medium: "guide" } as const;

/** Every guide path of a site, in the order of the texts. */
export function produsentGuidePaths(site: ProdusentGuideSite): string[] {
  return Object.values(PRODUSENT_GUIDE_PATHS[site]);
}
