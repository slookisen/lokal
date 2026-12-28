// ─── Is an umbrella page worth indexing? — ONE shared predicate ─────────────
// dev-request 2026-10-06-rfb-sitemap-rollesperre-bm-event-og-paraply-canonical
// (Skive B, option A). An umbrella page (/produsent/<slug> for an agent with a
// non-null umbrella_type: market networks, lokallag, venues, orgs) is "empty"
// when it shows NO members and has had NO market day in the last season (SEASON_MS) or ahead.
// An empty umbrella page answers 200 but carries robots noindex, and it is left
// out of the sitemap. The year back (dev-request 2026-12-28-titler-og-
// markedssider): a market place is as real in January as in May. With upcoming
// days only, every one of them left the search engines each winter and had to
// be found again each spring.
//
// The membership and event clauses mirror, clause for clause, what the
// umbrella render in routes/seo.ts lists:
//   members  = direct children (agents.parent_umbrella_id = umbrella, active,
//              publicly listable)
//            + active agent_affiliations rows whose producer is active and
//              publicly listable;
//   events   = bm_market_events since SEASON_MS ago, only for the
//              Bondens marked tree, like the page's «Kommende markedsdager» card:
//                venue    -> its own events,
//                lokallag -> events at its venues (or at itself),
//                national («Bondens marked Norge») -> any BM event,
//              each with the page's bm_venue review condition.
// Both the route (one id) and the sitemap (all umbrellas in ONE query, never
// one SELECT per umbrella) run the same SQL below.

import { publicListableSql, activeVettedListableSql } from "./agent-visibility";

/**
 * The type a public surface shows and groups by. A market place the event
 * scraper found is stored as «bm_venue» (public once it is confirmed); to
 * everybody else it is a market place like the others.
 */
export function shownUmbrellaType(type: string | null | undefined): string {
  return type === "bm_venue" ? "venue" : type || "";
}

/** How far back a market day still says that the market place is in use: a year, and room for a market that is held on the same Saturday every year. */
const SEASON_MS = 400 * 24 * 60 * 60 * 1000;
const seasonStart = (nowIso: string): string => new Date(Date.parse(nowIso) - SEASON_MS).toISOString();

type Db = { prepare(sql: string): { all(...params: unknown[]): unknown[] } };

/** Name of the national Bondens marked umbrella, lower-cased (the page compares agent.name.toLowerCase()). */
const BM_NATIONAL_NAME_LOWER = "bondens marked norge";

/**
 * Wrap-safe SQL: the umbrella row aliased `u` has at least one member or one
 * market day since `@since` (ISO timestamp, used when `withEvents` is true).
 */
export function umbrellaHasContentSql(withEvents: boolean = true): string {
  const members = `EXISTS (SELECT 1 FROM agents c
        WHERE c.parent_umbrella_id = u.id AND c.is_active = 1 AND ${publicListableSql("c")})
    OR EXISTS (SELECT 1 FROM agent_affiliations aff INNER JOIN agents p ON p.id = aff.producer_id
        WHERE aff.umbrella_id = u.id AND aff.status = 'active' AND p.is_active = 1 AND ${publicListableSql("p")})`;
  if (!withEvents) return `(${members})`;
  // Same review condition as the page's three event queries.
  const reviewed = (v: string) => `(${v}.umbrella_type != 'bm_venue' OR ${v}.agent_review_status = 'confirmed')`;
  const events = `
    OR (u.umbrella_type IN ('venue', 'bm_venue') AND EXISTS (SELECT 1 FROM bm_market_events e
        WHERE e.venue_agent_id = u.id AND e.start_at >= @since AND ${reviewed("u")}))
    OR (u.umbrella_type = 'market_network' AND COALESCE(u.parent_umbrella_id, '') <> ''
        AND EXISTS (SELECT 1 FROM bm_market_events e INNER JOIN agents v ON v.id = e.venue_agent_id
          WHERE (v.parent_umbrella_id = u.id OR e.venue_agent_id = u.id) AND e.start_at >= @since AND ${reviewed("v")}))
    OR (LOWER(u.name) = '${BM_NATIONAL_NAME_LOWER}'
        AND EXISTS (SELECT 1 FROM bm_market_events e INNER JOIN agents v ON v.id = e.venue_agent_id
          WHERE e.start_at >= @since AND ${reviewed("v")}))`;
  return `(${members}${events})`;
}

/**
 * Runs `SELECT u.id, u.name FROM agents u WHERE <where> AND <has content>`.
 * If the event table is missing (fresh deploy before the BM scraper, minimal
 * schemas) the page silently omits events, so this retries without the event
 * clause. Returns null when even that fails.
 */
function selectWithContent(db: Db, where: string, params: Record<string, unknown>, nowIso: string): Array<{ id: string; name: string }> | null {
  try {
    return db.prepare(`SELECT u.id AS id, u.name AS name FROM agents u WHERE ${where} AND ${umbrellaHasContentSql(true)}`)
      .all({ ...params, since: seasonStart(nowIso) }) as Array<{ id: string; name: string }>;
  } catch {
    try {
      return db.prepare(`SELECT u.id AS id, u.name AS name FROM agents u WHERE ${where} AND ${umbrellaHasContentSql(false)}`)
        .all(params) as Array<{ id: string; name: string }>;
    } catch (e) {
      console.error("[umbrella-indexability] content query failed:", e);
      return null;
    }
  }
}

/** Those of this network and its market places that are in use: a market day in the last season or ahead. The network itself is one when a day is stored on it (no market place was found for it). */
export function marketPlacesInUse(db: Db, networkId: string, nowIso: string = new Date().toISOString()): Set<string> {
  try {
    const rows = db.prepare(`SELECT DISTINCT e.venue_agent_id AS id FROM bm_market_events e INNER JOIN agents v ON v.id = e.venue_agent_id
      WHERE (v.id = @networkId OR v.parent_umbrella_id = @networkId) AND e.start_at >= @since AND (v.umbrella_type != 'bm_venue' OR v.agent_review_status = 'confirmed')`)
      .all({ networkId, since: seasonStart(nowIso) }) as Array<{ id: string }>;
    return new Set(rows.map((r) => r.id));
  } catch {
    return new Set(); // no event table yet
  }
}

/**
 * Route side: true = the umbrella has members or market days (last year or ahead),
 * false = empty (page gets noindex), null = could not tell (fail-open: the
 * page stays indexable, exactly as before this predicate existed).
 */
export function umbrellaHasContent(db: Db, umbrellaId: string, nowIso: string = new Date().toISOString()): boolean | null {
  const rows = selectWithContent(db, "u.id = @id", { id: umbrellaId }, nowIso);
  return rows === null ? null : rows.length > 0;
}

/**
 * Sitemap side, ONE query: every umbrella whose /produsent/<slug> page answers
 * 200 under the route's gates (active, vetted, publicly listable; umbrellas
 * pass the role gate by definition) AND is not empty. Ordered like the route's
 * slug lookup scan. null = query failed (the caller lists no umbrellas).
 */
export function indexableUmbrellas(db: Db, nowIso: string = new Date().toISOString()): Array<{ id: string; name: string }> | null {
  return selectWithContent(db, `COALESCE(u.umbrella_type, '') <> '' AND ${activeVettedListableSql("u")}`, {}, nowIso);
}
