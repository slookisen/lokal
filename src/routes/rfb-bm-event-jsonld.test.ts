/**
 * rfb-bm-event-jsonld.test.ts — dev-request
 * 2026-09-24-ai-sok-bli-svaret-rfb, slice B2 (Daniel-GO 2026-09-24, see
 * daniel-responses/2026-09-24-go-chatgpt-claude-spor-a-b-c.md in the A2A
 * repo).
 *
 * Covers `src/routes/seo.ts`'s `GET /produsent/:slug` umbrella branch: the
 * "Kommende markedsdager" card (bmEventsHtml, built from bm_market_events)
 * now also emits a parallel schema.org `Event` JSON-LD entry per upcoming
 * row, alongside the existing `Organization` jsonLd for the umbrella
 * itself. `jsonLd` widens from a single object to `[umbJsonLd, ...events]`
 * ONLY when there is at least one upcoming event — zero events must keep
 * emitting exactly today's single Organization object (no regression).
 *
 * Same synthetic router.handle()-less harness as
 * rfb-makesoffer-price-optional.test.ts / rfb-trust-score-public-display-
 * removed.test.ts (own `Database(":memory:")`, `__setDbForTesting`/
 * `__initSchemaForTesting`, the real `seo.ts` router's `/produsent/:slug`
 * handler pulled directly off the route stack — no HTTP server, no port).
 *
 * Exported runBmEventJsonLdTests({log}) -> TestSummary; wired into
 * tests/test.ts.
 *
 * Two ways to run:
 *   1. Standalone:  npx tsx src/routes/rfb-bm-event-jsonld.test.ts
 *   2. Wired into the gate: tests/test.ts imports runBmEventJsonLdTests()
 *      and folds its pass/fail counts into the `npm test` summary.
 */

import Database from "better-sqlite3";

export interface TestSummary {
  passed: number;
  failed: number;
  failures: string[];
}

export async function runBmEventJsonLdTests(opts: { log?: boolean } = {}): Promise<TestSummary> {
  const log = opts.log ?? false;
  let passed = 0;
  let failed = 0;
  const failures: string[] = [];

  function assertTrue(cond: boolean, label: string): void {
    if (cond) {
      passed++;
      if (log) console.log(`  ok ${label}`);
    } else {
      failed++;
      failures.push(`✗ ${label}`);
      if (log) console.log(`  ✗ ${label}`);
    }
  }

  const { __setDbForTesting, __initSchemaForTesting, getDb } = require("../database/init") as
    typeof import("../database/init");

  const prevDb = (() => {
    try { return getDb(); } catch { return undefined; }
  })();

  const testDb = new Database(":memory:");
  testDb.pragma("journal_mode = DELETE");
  testDb.pragma("foreign_keys = OFF");

  function seedVenueAgent(row: { id: string; name: string; city?: string | null; lat?: number | null; lng?: number | null }): void {
    testDb.prepare(
      `INSERT INTO agents (
        id, name, description, provider, contact_email, url, role, api_key,
        categories, tags, skills, capabilities, languages, city, lat, lng,
        umbrella_type,
        trust_score, is_active, is_verified, brreg_verified, discovery_count, interaction_count,
        total_interactions, created_at, last_seen_at
      ) VALUES (?, ?, ?, ?, ?, ?, 'producer', ?,
        '[]', '[]', '[]', '{}', '["no"]', ?, ?, ?,
        'venue',
        0.5, 1, 0, 0, 0, 0, 0, datetime('now'), datetime('now'))`,
    ).run(
      row.id, row.name, "En beskrivelse", row.name, `${row.id}@example.no`, `https://${row.id}.example.no`,
      `key-${row.id}`, row.city ?? null, row.lat ?? null, row.lng ?? null,
    );
  }

  function seedEvent(row: {
    venueAgentId: string; eventSlug: string; eventName: string;
    locationText?: string | null; startAt: string; endAt?: string | null; sourceUrl: string;
  }): void {
    testDb.prepare(
      `INSERT INTO bm_market_events (venue_agent_id, event_slug, event_name, location_text, start_at, end_at, source_url)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(row.venueAgentId, row.eventSlug, row.eventName, row.locationText ?? null, row.startAt, row.endAt ?? null, row.sourceUrl);
  }

  function resetRegistryCache(): void {
    const regMod = require("../services/marketplace-registry");
    regMod.marketplaceRegistry._agentsCache = null;
    regMod.marketplaceRegistry._statsCache = null;
  }

  try {
    __setDbForTesting(testDb as any);
    __initSchemaForTesting(testDb as any);

    const { loadConfigsAtBoot } = require("../config/vertical-config") as
      typeof import("../config/vertical-config");
    try { loadConfigsAtBoot(); } catch { /* already loaded by another suite, or dir missing in CI */ }

    const seoRoutePath = require.resolve("./seo");
    delete require.cache[seoRoutePath];
    const seoRouter = require("./seo").default as any;

    function findLayer(routePath: string) {
      return (seoRouter.stack as any[]).find(
        (l: any) => l.route && l.route.path === routePath && l.route.methods?.get,
      );
    }
    function invoke(routePath: string, req: any): { status: number; body: string } {
      const layer = findLayer(routePath);
      assertTrue(!!layer, `setup: GET ${routePath} layer is registered`);
      const handler = layer.route.stack[layer.route.stack.length - 1].handle;
      let status = 200;
      let body = "";
      const res: any = {
        status: (c: number) => { status = c; return res; },
        send: (b: unknown) => { body = typeof b === "string" ? b : String(b); return res; },
        redirect: (_c: number, _l: string) => { status = 301; return res; },
      };
      handler(req, res, (_e?: unknown) => {});
      return { status, body };
    }

    /** Extracts every JSON-LD <script> block on the page, parsed. */
    function extractJsonLdBlocks(body: string): any[] {
      const blocks = [...body.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)];
      const parsed: any[] = [];
      for (const b of blocks) {
        try { parsed.push(JSON.parse(b[1])); } catch { /* ignore unparsable block */ }
      }
      return parsed;
    }

    // A future date, well clear of "now" regardless of when this suite runs:
    // 1 December NEXT year, 11-23 months out. The venue query keeps rows with
    // start_at >= now and has no upper horizon; venues render up to 5 rows
    // ordered by start_at. Still 1 December, so the "Z label corrected" checks
    // below keep asserting the CET (+01:00) offset. A hardcoded
    // "2026-12-01T10:00:00.000Z" (2026-09-25 authored) would have dropped out
    // of that query from that instant on (dev-request
    // 2026-10-20-ci-tidsbombe-hardkodede-testdatoer).
    const FUTURE_DAY = `${new Date().getUTCFullYear() + 1}-12-01`;
    const FUTURE_START = `${FUTURE_DAY}T10:00:00.000Z`;
    const FUTURE_END = `${FUTURE_DAY}T14:00:00.000Z`;
    const PAST_START = "2020-01-01T10:00:00.000Z";

    // ══════════════════════════════════════════════════════════════
    // (a) Venue umbrella WITH an upcoming event -> jsonLd becomes an
    // array [Organization, Event], the Event carries startDate + location.
    // ══════════════════════════════════════════════════════════════
    {
      seedVenueAgent({ id: "bm-venue-with-event", name: "Torget Marked", city: "Oslo", lat: 59.91, lng: 10.75 });
      seedEvent({
        venueAgentId: "bm-venue-with-event",
        eventSlug: `torget-marked-${FUTURE_DAY}`,
        eventName: "Julemarked på Torget",
        locationText: "Torget",
        startAt: FUTURE_START,
        endAt: FUTURE_END,
        sourceUrl: `https://bondensmarked.no/marked/torget-${FUTURE_DAY}`,
      });
      resetRegistryCache();

      const r = invoke("/produsent/:slug", { params: { slug: "torget-marked" }, lang: "no", ip: "127.0.0.1" });
      assertTrue(r.status === 200, "with-event: renders 200");

      // shell() renders an ARRAY jsonLd as one <script> tag PER element
      // (see shell()'s jsonLdScript builder, ~line 551) — not one script
      // tag wrapping a JSON array. So [umbJsonLd, ...bmEventsJsonLd] with
      // 1 event produces 2 separate <script type="application/ld+json">
      // blocks, each a plain object.
      const blocks = extractJsonLdBlocks(r.body);
      assertTrue(blocks.length === 2, "with-event: exactly 2 <script type=application/ld+json> blocks (Organization + Event)");

      const org = blocks.find((x: any) => x["@type"] === "Organization");
      const ev = blocks.find((x: any) => x["@type"] === "Event");
      assertTrue(!!org, "with-event: an Organization entry is present");
      assertTrue(!!ev, "with-event: an Event entry is present");

      assertTrue(!!ev && ev.name === "Julemarked på Torget", "with-event: Event.name matches the seeded event_name");
      assertTrue(!!ev && ev.startDate === `${FUTURE_DAY}T10:00:00.000+01:00`, "with-event: Event.startDate is the seeded wall-clock with the real Oslo offset (Z label corrected)");
      assertTrue(!!ev && ev.endDate === `${FUTURE_DAY}T14:00:00.000+01:00`, "with-event: Event.endDate is the seeded wall-clock with the real Oslo offset (Z label corrected)");
      assertTrue(!!ev && ev.url === `https://bondensmarked.no/marked/torget-${FUTURE_DAY}`, "with-event: Event.url matches the seeded source_url");
      assertTrue(!!ev && typeof ev.location === "object" && ev.location !== null, "with-event: Event.location object is present");
      assertTrue(!!ev && ev.location["@type"] === "Place", "with-event: Event.location.@type is Place");
      assertTrue(!!ev && ev.location.name === "Torget Marked", "with-event: Event.location.name is the venue's name");
      assertTrue(!!ev && ev.location.address && ev.location.address["@type"] === "PostalAddress" && ev.location.address.addressLocality === "Oslo",
        "with-event: Event.location.address is a PostalAddress with the venue's city");
      assertTrue(!!ev && ev.location.geo && ev.location.geo["@type"] === "GeoCoordinates" && ev.location.geo.latitude === 59.91 && ev.location.geo.longitude === 10.75,
        "with-event: Event.location.geo carries the venue's lat/lng");
      assertTrue(!!ev && ev.organizer && ev.organizer["@type"] === "Organization" && ev.organizer.name === "Bondens marked Norge",
        "with-event: Event.organizer is Bondens marked Norge");
      assertTrue(!!ev && ev["@context"] === "https://schema.org", "with-event: Event carries its own @context");
    }

    // ══════════════════════════════════════════════════════════════
    // (b) Venue umbrella with ZERO upcoming events (none seeded) -> jsonLd
    // stays a single Organization object — no regression to today's shape.
    // ══════════════════════════════════════════════════════════════
    {
      seedVenueAgent({ id: "bm-venue-no-events", name: "Stille Marked", city: "Bergen", lat: 60.39, lng: 5.32 });
      resetRegistryCache();

      const r = invoke("/produsent/:slug", { params: { slug: "stille-marked" }, lang: "no", ip: "127.0.0.1" });
      assertTrue(r.status === 200, "no-events: renders 200");

      const blocks = extractJsonLdBlocks(r.body);
      assertTrue(blocks.length === 1, "no-events: exactly one <script type=application/ld+json> block");
      const ld = blocks[0];
      assertTrue(!Array.isArray(ld), "no-events: jsonLd is a single object, not an array (no regression)");
      assertTrue(!!ld && ld["@type"] === "Organization", "no-events: the single object is the Organization");
      assertTrue(!!ld && ld.name === "Stille Marked", "no-events: Organization.name matches the venue");
    }

    // ══════════════════════════════════════════════════════════════
    // (c) Venue umbrella with only a PAST event (before "now") -> same
    // no-regression shape as (b): the event query filters start_at >= now.
    // ══════════════════════════════════════════════════════════════
    {
      seedVenueAgent({ id: "bm-venue-past-event", name: "Fortid Marked", city: "Trondheim", lat: 63.43, lng: 10.39 });
      seedEvent({
        venueAgentId: "bm-venue-past-event",
        eventSlug: "fortid-marked-2020-01-01",
        eventName: "Gammelt marked",
        startAt: PAST_START,
        sourceUrl: "https://bondensmarked.no/marked/fortid-2020-01-01",
      });
      resetRegistryCache();

      const r = invoke("/produsent/:slug", { params: { slug: "fortid-marked" }, lang: "no", ip: "127.0.0.1" });
      assertTrue(r.status === 200, "past-event: renders 200");

      const blocks = extractJsonLdBlocks(r.body);
      assertTrue(blocks.length === 1, "past-event: exactly one <script type=application/ld+json> block");
      const ld = blocks[0];
      assertTrue(!Array.isArray(ld), "past-event: jsonLd stays a single object (past events are excluded)");
      assertTrue(!!ld && ld["@type"] === "Organization", "past-event: the single object is the Organization");
    }

    // ══════════════════════════════════════════════════════════════
    // (d) A place the event scraper found («bm_venue»), confirmed: a market
    // place like the others. Its page has its market day, no «bm_venue» and no
    // internal note; before it is confirmed there is nothing.
    // ══════════════════════════════════════════════════════════════
    {
      const { getOrCreateBmVenueAgent } = require("../services/bm-events-scraper") as typeof import("../services/bm-events-scraper");
      const { umbrellaHasContent } = require("../services/umbrella-indexability") as typeof import("../services/umbrella-indexability");
      const { isJunkDescription, stripInternalNotes } = require("../services/description-quality") as typeof import("../services/description-quality");
      const found = (await getOrCreateBmVenueAgent({
        event_name: "Digerneset", event_slug: `digerneset-${FUTURE_DAY}`, location_text: "Skodje", start_at: FUTURE_START, end_at: FUTURE_END,
        source_url: `https://bondensmarked.no/marked/digerneset-${FUTURE_DAY}`,
      })) as string;
      const text = (testDb.prepare("SELECT description FROM agents WHERE id = ?").get(found) as { description: string }).description;
      assertTrue(text === "", "found: a place the scraper finds gets no text, and no note to us");
      const note = "(Auto-opprettet fra Bondens marked-skraper 2026-11-02. Venter Daniel-bekreftelse.)";
      assertTrue(isJunkDescription(note) && stripInternalNotes(note) === "" && stripInternalNotes(`Marked hver lørdag. ${note}`) === "Marked hver lørdag.",
        "found: the note the scraper wrote before is an internal note, and a real sentence beside it stays");
      testDb.prepare("UPDATE agents SET description = ? WHERE id = ?").run(note, found);
      seedEvent({ venueAgentId: found, eventSlug: `digerneset-${FUTURE_DAY}`, eventName: "Digerneset", locationText: "Skodje", startAt: FUTURE_START, endAt: FUTURE_END, sourceUrl: `https://bondensmarked.no/marked/digerneset-${FUTURE_DAY}` });
      const page = (): { status: number; body: string } => { resetRegistryCache(); return invoke("/produsent/:slug", { params: { slug: "digerneset" }, lang: "no", ip: "127.0.0.1" }); };
      const waiting = page();
      assertTrue(waiting.status === 404 && !waiting.body.includes("Auto-opprettet"), "waiting: the page is not there before the place is confirmed");

      testDb.prepare("UPDATE agents SET agent_review_status = 'confirmed', is_active = 1 WHERE id = ?").run(found);
      const r = page();
      assertTrue(r.status === 200, "confirmed: renders 200");
      assertTrue(extractJsonLdBlocks(r.body).some((x: any) => x["@type"] === "Event" && x.startDate === `${FUTURE_DAY}T10:00:00.000+01:00`), "confirmed: its market day is on the page, also for machines");
      assertTrue(r.body.includes("Salgsvenue") && !/bm_venue/.test(r.body), "confirmed: the label is a market place's, not «bm_venue»");
      assertTrue(!/Auto-opprettet|Daniel-bekreftelse/.test(r.body), "confirmed: the internal note is not shown");
      assertTrue(!r.body.includes("med 0 medlemsprodusenter"), "confirmed: the page's description does not say that it has 0 producers");
      assertTrue(!r.body.includes("noreply@"), "confirmed: our own sender address is not shown as the market's");
      assertTrue(umbrellaHasContent(testDb as any, found), "confirmed: a page with a market day may be indexed, as for the other market places");

      seedVenueAgent({ id: "bm-national", name: "Bondens marked Norge" });
      testDb.prepare("UPDATE agents SET umbrella_type = 'market_network' WHERE id = 'bm-national'").run();
      const networks = invoke("/", { lang: "no", query: {}, ip: "127.0.0.1" }).body.match(/class="umb-card"/g) || [];
      assertTrue(networks.length === 1, `confirmed: the national networks on the front page are the network alone, not the market place (got ${networks.length})`);

      // «… markeder denne uka» on the national page counts the market days the page may show.
      const soon = new Date(Date.now() + 3 * 24 * 60 * 60 * 1000).toISOString();
      const other = (await getOrCreateBmVenueAgent({ event_name: "Ukjent Torg", event_slug: "ukjent-torg", location_text: "Moss", start_at: soon, end_at: null, source_url: "https://bondensmarked.no/marked/ukjent" })) as string;
      seedEvent({ venueAgentId: other, eventSlug: "ukjent-torg", eventName: "Ukjent Torg", locationText: "Moss", startAt: soon, sourceUrl: "https://bondensmarked.no/marked/ukjent" });
      seedEvent({ venueAgentId: found, eventSlug: "digerneset-snart", eventName: "Digerneset", locationText: "Skodje", startAt: soon, sourceUrl: "https://bondensmarked.no/marked/digerneset-snart" });
      resetRegistryCache();
      const national = invoke("/produsent/:slug", { params: { slug: "bondens-marked-norge" }, lang: "no", ip: "127.0.0.1" }).body;
      assertTrue(national.includes("<strong>1</strong> markeder denne uka") && national.includes("<strong>1</strong> markeder neste 30 dager") && !national.includes("Ukjent Torg"),
        "national: the number of markets counts the confirmed place, and not the one that waits");

      // The open API gives the same type everywhere, and the filter finds the place.
      const marketplace = require("./marketplace").default as any;
      const api = (routePath: string, params: Record<string, string> = {}, query: Record<string, string> = {}): string => {
        const layer = (marketplace.stack as any[]).find((l: any) => l.route?.path === routePath && l.route.methods?.get);
        let out = "";
        const res: any = { status: () => res, set: () => res, setHeader: () => res, header: () => res, type: () => res, json: (b: unknown) => { out = JSON.stringify(b); return res; }, send: (b: unknown) => { out = String(b); return res; } };
        layer.route.stack[layer.route.stack.length - 1].handle({ params, query, headers: {}, get: () => undefined, header: () => undefined, protocol: "https", hostname: "rettfrabonden.com", ip: "127.0.0.1", path: routePath, originalUrl: routePath }, res, () => {});
        return out;
      };
      seedVenueAgent({ id: "bm-producer", name: "Skodje Gard", city: "Skodje" });
      testDb.prepare("UPDATE agents SET umbrella_type = NULL WHERE id = 'bm-producer'").run();
      testDb.prepare("INSERT INTO agent_affiliations (producer_id, umbrella_id, status, source, labels, created_at) VALUES ('bm-producer', ?, 'active', 'admin', '[]', datetime('now'))").run(found);
      resetRegistryCache();
      const venues = (JSON.parse(api("/umbrellas", {}, { umbrella_type: "venue" })).umbrellas as any[]);
      assertTrue(venues.some((u) => u.id === found && u.umbrella_type === "venue") && venues.some((u) => u.id === "bm-venue-with-event") && !venues.some((u) => u.id === other || u.id === "bm-national"),
        "API /umbrellas?umbrella_type=venue: the confirmed place is there as a venue, the one that waits is not");
      const answers: Record<string, string> = {
        "/bm-events": api("/bm-events", {}, { to: `${FUTURE_DAY}T23:59:59Z`, limit: "200" }),
        "/umbrellas/:id/members": api("/umbrellas/:id/members", { id: found }),
        "/producers/:id/affiliations": api("/producers/:id/affiliations", { id: "bm-producer" }),
        "/agents/:id/card": api("/agents/:id/card", { id: "bm-producer" }),
      };
      for (const [routePath, answer] of Object.entries(answers)) {
        assertTrue(answer.includes("Digerneset") && /"(umbrella_)?type":"venue"/.test(answer) && !answer.includes("bm_venue"), `API ${routePath}: the place has the type «venue» (got: ${answer.slice(0, 200)})`);
      }
    }
  } catch (err) {
    failed++;
    failures.push(`rfb-bm-event-jsonld: unexpected error: ${err instanceof Error ? (err.stack || err.message) : String(err)}`);
  } finally {
    if (prevDb) __setDbForTesting(prevDb);
    try {
      const regModCleanup = require("../services/marketplace-registry");
      regModCleanup.marketplaceRegistry._agentsCache = null;
      regModCleanup.marketplaceRegistry._statsCache = null;
    } catch { /* ignore */ }
    try { delete require.cache[require.resolve("./seo")]; } catch { /* ignore */ }
    testDb.close();
  }

  return { passed, failed, failures };
}

// Standalone runner: `npx tsx src/routes/rfb-bm-event-jsonld.test.ts`
if (require.main === module) {
  console.log("── RFB Bondens marked Event JSON-LD (dev-request 2026-09-24-ai-sok-bli-svaret-rfb slice B2) unit tests ──");
  runBmEventJsonLdTests({ log: true }).then((r) => {
    console.log(`\nrfb-bm-event-jsonld: ${r.passed} passed, ${r.failed} failed`);
    if (r.failed > 0) {
      console.log(r.failures.join("\n"));
      process.exit(1);
    }
    process.exit(0);
  });
}
