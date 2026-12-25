/**
 * mcp-umbrella-and-price-reality.test.ts — dev-request
 * 2026-08-24-rfb-mcp-verktoybeskrivelser-vs-virkelighet.
 *
 * Funn A: `lokal_get_umbrella_members` requires `umbrellaId` (its own
 *   description says "Use lokal_list_umbrellas to find IDs"), but
 *   `lokal_list_umbrellas` never rendered the `id` it already SELECTed —
 *   so the two-step list -> members chain a model is told to use could
 *   never actually complete. Fix: expose the existing agents.id (already a
 *   UUID) in the list output; no new identifier scheme, no schema change to
 *   lokal_get_umbrella_members's input validation.
 *
 * Funn B: `lokal_info` / `lokal_search` tool descriptions promised a
 *   guaranteed "full price list" / "exact prices in NOK" for every product,
 *   but prices are free text embedded in the product name and present for
 *   only a small minority of listings. Fix: reword both descriptions to say
 *   price is included only when the producer wrote one into the listing
 *   text — no guarantee.
 *
 * Same duck-typed-server harness as mcp-search-geo.test.ts: registerTools()
 * is exercised with a fake server that just captures each tool's config +
 * handler, against the real production schema in an in-memory DB.
 *
 * Exported runMcpUmbrellaAndPriceRealityTests({log}) -> TestSummary; wired
 * into tests/test.ts.
 * Standalone: npx tsx src/routes/mcp-umbrella-and-price-reality.test.ts
 */

import Database from "better-sqlite3";
import { __setDbForTesting, __initSchemaForTesting, __peekDbForTesting } from "../database/init";
import { __setGeocodingFetchForTesting, __clearGeocodeCacheForTesting } from "../services/geocoding-service";

export interface TestSummary {
  passed: number;
  failed: number;
  failures: string[];
}

interface CapturedTool {
  config: any;
  handler: (args: any, extra?: any) => Promise<any>;
}

function seedUmbrellaAndMembers(db: Database.Database): { umbrellaId: string; producerId: string } {
  const umbrellaId = "11111111-1111-4111-8111-111111111111";
  const producerId = "22222222-2222-4222-8222-222222222222";

  const agentStmt = db.prepare(`
    INSERT OR REPLACE INTO agents
      (id, name, description, provider, contact_email, url, version, role, api_key,
       city, categories, tags, skills, capabilities, languages,
       trust_score, is_active, is_verified, discovery_count, interaction_count,
       total_interactions, created_at, last_seen_at,
       umbrella_type, umbrella_member_count)
    VALUES (?, ?, ?, 'test', ?, ?, '1.0.0', ?, ?,
            ?, '[]', '[]', '[]', '{}', '["no"]',
            0.5, 1, 0, 0, 0, 0, datetime('now'), datetime('now'),
            ?, ?)
  `);
  agentStmt.run(
    umbrellaId, "Bondens marked Oslo", "Markedsnettverk", `${umbrellaId}@example.no`,
    `https://${umbrellaId}.example.no`, "producer", "key-" + umbrellaId,
    "Oslo", "market_network", 1
  );
  agentStmt.run(
    producerId, "Lyngdal Gårdsmat", "Lokal produsent", `${producerId}@example.no`,
    `https://${producerId}.example.no`, "producer", "key-" + producerId,
    "Lyngdal", null, null
  );

  // The descriptions deliberately assert reindeer products that the broad
  // catalogue rows do not list: the search must not turn prose into evidence.
  for (let i = 0; i < 5; i++) {
    const id = `product-match-fixture-${i}`;
    agentStmt.run(id, i === 0 ? "Dokumentert Reinsdyrutsalg" : `Nordlys Gård ${i}`,
      i === 0 ? "Dokumentert produsentbeskrivelse" : `Beskrivelsesbasert reinkjøtt ${i}`,
      `${id}@example.no`, `https://${id}.example.no`, "producer", `key-${id}`,
      "Karasjok", null, null);
    db.prepare("UPDATE agents SET categories = '[\"meat\"]' WHERE id = ?").run(id);
    db.prepare(`INSERT INTO agent_knowledge (agent_id, address, phone, email, website, products)
      VALUES (?, 'Karasjokveien 1', '91234567', ?, ?, ?)`).run(id, `${id}@example.no`,
      `https://${id}.example.no`, JSON.stringify([{ name: i === 0 ? "Reinsdyrkjøtt" : "Kjøtt" }]));
  }

  db.prepare(`
    INSERT INTO agent_affiliations (producer_id, umbrella_id, status, source, labels, created_at)
    VALUES (?, ?, 'active', 'admin', '[]', datetime('now'))
  `).run(producerId, umbrellaId);

  return { umbrellaId, producerId };
}

export async function runMcpUmbrellaAndPriceRealityTests(opts: { log?: boolean } = {}): Promise<TestSummary> {
  const log = opts.log ?? false;
  let passed = 0;
  let failed = 0;
  const failures: string[] = [];

  function assertTrue(cond: boolean, label: string): void {
    if (cond) { passed++; if (log) console.log(`  ✓ ${label}`); }
    else { failed++; failures.push(`✗ ${label}`); if (log) console.log(`  ✗ ${label}`); }
  }

  const prevDb = __peekDbForTesting();
  const db = new Database(":memory:");
  db.pragma("journal_mode = DELETE");
  db.pragma("foreign_keys = ON");
  __setDbForTesting(db as any);
  __initSchemaForTesting(db as any);
  const { umbrellaId, producerId } = seedUmbrellaAndMembers(db);
  __setGeocodingFetchForTesting((async () => ({ ok: false, status: 404,
    json: async () => ({}) } as Response)) as typeof fetch);
  __clearGeocodeCacheForTesting();

  const prevLog = console.log;
  if (!log) console.log = () => { /* silence registry chatter */ };

  try {
    const { registerTools } = require("./mcp") as typeof import("./mcp");

    const tools = new Map<string, CapturedTool>();
    const fakeServer: any = {
      registerTool(name: string, config: any, handler: any) { tools.set(name, { config, handler }); },
      resource() { /* no-op */ },
      prompt() { /* no-op */ },
      registerResource() { /* no-op */ },
      registerPrompt() { /* no-op */ },
    };
    registerTools(fakeServer, () => "test-client", () => undefined);

    const textOf = (r: any) => String(r?.content?.[0]?.text ?? "");

    // ══════════════════════════════════════════════════════════════
    // Funn A — real two-step lokal_list_umbrellas -> lokal_get_umbrella_members
    // ══════════════════════════════════════════════════════════════
    const listUmbrellas = tools.get("lokal_list_umbrellas");
    const getMembers = tools.get("lokal_get_umbrella_members");
    assertTrue(!!listUmbrellas, "Funn A: lokal_list_umbrellas is registered");
    assertTrue(!!getMembers, "Funn A: lokal_get_umbrella_members is registered");

    if (listUmbrellas && getMembers) {
      const listResult = await listUmbrellas.handler({ limit: 200 });
      const listText = textOf(listResult);
      assertTrue(/Bondens marked Oslo/.test(listText), "Funn A: the seeded umbrella appears in the list");

      // Extract the umbrellaId the tool actually rendered for that row —
      // this is the crux of the bug: `id` was SELECTed in the SQL all along
      // but never made it into the response text.
      const idMatch = listText.match(/umbrellaId:\s*(\S+)/);
      assertTrue(!!idMatch, `Funn A: lokal_list_umbrellas renders a per-row umbrellaId (got: ${listText.slice(0, 300)})`);

      if (idMatch) {
        const exposedId = idMatch[1];
        assertTrue(exposedId === umbrellaId,
          `Funn A: the exposed id is the umbrella's real, existing agents.id (expected ${umbrellaId}, got ${exposedId})`);

        // The real two-step chain: feed the id straight from step 1 into step 2.
        const membersResult = await getMembers.handler({ umbrellaId: exposedId, limit: 100 });
        const membersText = textOf(membersResult);
        assertTrue(!/Fant ingen paraply/.test(membersText),
          `Funn A: lokal_get_umbrella_members accepts the id lokal_list_umbrellas just gave it (got: ${membersText.slice(0, 200)})`);
        assertTrue(/Lyngdal Gårdsmat/.test(membersText),
          "Funn A: the two-step chain surfaces the real affiliated producer end-to-end");
      }

      // Regression guard: the previously-unreachable failure mode from the
      // dev-request (passing a slug/name instead of the UUID) still fails
      // cleanly rather than crashing — it's the id that's newly exposed,
      // not a relaxation of what lokal_get_umbrella_members accepts.
      // A market place the event scraper found is a market place to an assistant once it is confirmed.
      db.prepare(`INSERT INTO agents (id, name, description, provider, contact_email, url, role, api_key, city, umbrella_type, agent_review_status, is_active)
        VALUES ('found-market', 'Digerneset', '', 'x', 'x@example.no', 'https://x.example.no', 'producer', 'key-found-market', 'Skodje', 'bm_venue', 'confirmed', 1)`).run();
      const venues = textOf(await listUmbrellas.handler({ umbrellaType: "venue", limit: 200 }));
      assertTrue(/Salgs-venue \(1\)/.test(venues) && /Digerneset/.test(venues) && !/bm_venue/.test(venues) && !/Bondens marked Oslo/.test(venues),
        `a confirmed market place is listed among the venues (got: ${venues.slice(0, 300)})`);
      // … and one that waits is not listed, even if its row is active.
      db.prepare("UPDATE agents SET agent_review_status = 'pending_review' WHERE id = 'found-market'").run();
      assertTrue(!/Digerneset/.test(textOf(await listUmbrellas.handler({ limit: 200 }))), "a market place that waits for review is not listed");
      db.prepare("UPDATE agents SET agent_review_status = 'confirmed' WHERE id = 'found-market'").run();
      db.prepare("INSERT INTO agent_affiliations (producer_id, umbrella_id, status, source, labels, created_at) VALUES (?, 'found-market', 'active', 'admin', '[]', datetime('now'))").run(producerId);
      const affiliations = textOf(await tools.get("lokal_get_producer_affiliations")!.handler({ producerId }));
      assertTrue(/\*\*Digerneset\*\* \(Salgs-venue\)/.test(affiliations), `the producer's affiliation to it has the label of a market place (got: ${affiliations.slice(0, 300)})`);
      const day = new Date(Date.now() + 5 * 24 * 60 * 60 * 1000).toISOString();
      const addDay = db.prepare("INSERT INTO bm_market_events (venue_agent_id, event_slug, event_name, location_text, start_at, source_url) VALUES (?, ?, ?, 'x', ?, 'https://x.example.no')");
      addDay.run("found-market", "found-day", "Digerneset", day);
      addDay.run(umbrellaId, "oslo-day", "Oslomarkedet", day);
      const days = textOf(await tools.get("lokal_bm_next_markets")!.handler({ lokallag_slug: "digerneset", days: 30 }));
      assertTrue(/Digerneset/.test(days) && !/Oslomarkedet/.test(days), `its market days can be asked for by its name (got: ${days.slice(0, 300)})`);
      db.prepare("DELETE FROM bm_market_events").run();
      db.prepare("DELETE FROM agent_affiliations WHERE umbrella_id = 'found-market'").run();
      db.prepare("DELETE FROM agents WHERE id = 'found-market'").run();

      const bySlug = textOf(await getMembers.handler({ umbrellaId: "bondens-marked-oslo", limit: 100 }));
      assertTrue(/Fant ingen paraply/.test(bySlug),
        "Funn A: a slug still isn't accepted — the fix is exposing the real id, not loosening validation");
    }

    // ══════════════════════════════════════════════════════════════
    // Funn B — tool descriptions no longer overpromise price data
    // ══════════════════════════════════════════════════════════════
    const search = tools.get("lokal_search");
    const info = tools.get("lokal_info");
    assertTrue(!!search, "Funn B: lokal_search is registered");
    assertTrue(!!info, "Funn B: lokal_info is registered");

    if (search) {
      const desc = String(search.config.description || "");
      assertTrue(!/complete product catalog with current prices/i.test(desc),
        "Funn B: lokal_search no longer claims a complete catalog with current prices");
      assertTrue(!/full product list with prices/i.test(desc),
        "Funn B: lokal_search no longer promises the full product list has prices");
      assertTrue(/when the producer/i.test(desc) || /only where the producer/i.test(desc),
        `Funn B: lokal_search description conditions price on the producer having provided it (got: ${desc})`);
    }

    if (info) {
      const desc = String(info.config.description || "");
      assertTrue(!/full price list/i.test(desc),
        "Funn B: lokal_info no longer promises 'the full price list'");
      assertTrue(!/exact prices in NOK/i.test(desc),
        "Funn B: lokal_info no longer guarantees 'exact prices in NOK'");
      assertTrue(/most producers do not list exact prices/i.test(desc) || /price included when the producer/i.test(desc),
        `Funn B: lokal_info description is honest about partial price coverage (got: ${desc})`);
    }

    if (search) {
      const specificProduct = textOf(await search.handler({ query: "reindeer meat", limit: 20 }));
      assertTrue(/Dokumentert Reinsdyrutsalg/.test(specificProduct) && /Reinsdyrkjøtt/.test(specificProduct),
        "Product search preserves the explicitly listed product");
      assertTrue(specificProduct.indexOf("Dokumentert Reinsdyrutsalg") < specificProduct.indexOf("Nordlys Gård 1"),
        "Explicit product evidence ranks before category-only fixtures");
      assertTrue(/\*\*\d+\. Nordlys Gård 1 — Kategoritreff \/ category-only:/.test(specificProduct),
        "A category-only match is identified in its heading");
      assertTrue(!/Beskrivelsesbasert reinkjøtt/.test(specificProduct),
        "A category-only product search omits persuasive background product claims");
      assertTrue(/91234567/.test(specificProduct) && /product-match-fixture-1@example.no/.test(specificProduct),
        "Category-only results preserve known contact details");
      assertTrue(/\/produsent\/nordlys-gard-1\?/.test(specificProduct),
        "Heading labels do not change the producer profile slug");
      assertTrue(/Category match only: the listed products don't mention/.test(specificProduct),
        "Category-only results still explain the missing product listing");

      const named = textOf(await search.handler({ query: 'Nordlys Gård reinsdyr', limit: 20 }));
      assertTrue([1, 2, 3, 4].every((i) => named.includes(`Nordlys Gård ${i}`)),
        "A named query exercises the compact branch with more than three results");
      assertTrue(/Beskrivelsesbasert reinkjøtt/.test(named) && !/category-only/.test(named),
        "Named matches preserve descriptions and are not misclassified by absent product scoring");

      // Slice I-N (A2A dev-request 2026-10-17-integrasjonstest-oppfolging,
      // AI-3a): «meat» is a category word, and a producer resting only on the
      // label «Kjøtt» is a category match too (its prose claim omitted, as in
      // a product search). The producer listing «Reinsdyrkjøtt» stays explicit,
      // first, with its description.
      const general = textOf(await search.handler({ query: "meat", limit: 20 }));
      assertTrue(/^\*\*1\. Dokumentert Reinsdyrutsalg\*\*$/m.test(general) && /Dokumentert produsentbeskrivelse/.test(general),
        "Broad category discovery keeps an explicit match first, with its description");
      assertTrue([1, 2, 3, 4].every((i) => general.includes(`. Nordlys Gård ${i} — Kategoritreff / category-only: «kjøtt» bare som kategorinavn / category name only**`))
        && !/Beskrivelsesbasert reinkjøtt/.test(general),
        "Broad category discovery labels producers resting on the label «Kjøtt» and omits their prose claims");
    }
  } finally {
    __setGeocodingFetchForTesting();
    __clearGeocodeCacheForTesting();
    console.log = prevLog;
    if (prevDb) __setDbForTesting(prevDb as any);
  }

  return { passed, failed, failures };
}

// Standalone runner
if (require.main === module) {
  runMcpUmbrellaAndPriceRealityTests({ log: true }).then((s) => {
    console.log(`\n${s.passed} passed, ${s.failed} failed`);
    process.exit(s.failed > 0 ? 1 : 0);
  });
}
