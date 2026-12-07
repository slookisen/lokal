/**
 * rfb-sok-treffvisning.test.ts — A2A dev-request
 * 2026-11-06-rfb-sok-mengde-flerord-og-treffvisning, slice C: lokal_search's
 * compact view names the listed products that made a match.
 *
 * Found live (query «biff», no coordinates): Annis Pølsemakeri and Dyster Gård
 * were listed with no product line at all, although lokal_find_offers finds
 * «Tørrmodnet biff» and «Biff langtidsmørnet». «biff» is a word the parser
 * cannot read, so discover() step 3c (slice I-W) matched it in the catalog
 * (`products` rows) and handed the names over in DiscoverMeta.productMatches;
 * the «🛒 …» line is built from agent_knowledge.products only, which is empty
 * (or names other things) for those producers, so the matched names were
 * never shown. Now a documented match gets one line, «🎯 Treff / match: …»,
 * with at most three of those names, when the «🛒 …» line does not already
 * show every one of them (then the result stays exactly as before: the
 * byte-for-byte goldens of the earlier slices hold).
 *
 * Covered: the 3c path (catalog names not in the product list), the step-6b
 * path (product terms, «honning»), a match beyond the first five products,
 * the cap of three, category labels («Honning», «Egg») never shown as a
 * product (the category labelling unchanged), a category-only producer
 * unchanged, a price in a name never shown, and the owner's choices: hidden
 * prices («Mine valg» products.show_prices) and a profile hidden from AI
 * assistants (visibility.ai_assistants) — such a producer and its products
 * never appear.
 *
 * Data: own fixtures through seedCategoryLabelOfferFixtures in an in-memory
 * DB (enterFixtures, restored in finally), geocoding offline.
 *
 * Exported runRfbSokTreffvisningTests({log}) -> TestSummary; wired into tests/test.ts.
 * Standalone: npx tsx src/routes/rfb-sok-treffvisning.test.ts
 */

import type { Seed } from "./rfb-kategorietiketter-ikke-tilbud.test";
import { enterFixtures, captureTools, textOf } from "./rfb-sok-ukjente-ord-bakeri-sted.test";

export interface TestSummary {
  passed: number;
  failed: number;
  failures: string[];
}

const id = (n: number) => `1c000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const ANNIS = id(1), DYSTER = id(2), KRINGLER = id(3), DEEP = id(4), MANY = id(5);
const LABELS = id(6), LYNG = id(7), BIVOKS = id(8), PRICED = id(9), HIDDEN = id(10);

const NAMES: Record<string, string> = {
  [ANNIS]: "Annis Pølsemakeri Fixture",
  [DYSTER]: "Dyster Gård Fixture",
  [KRINGLER]: "Kringler Gjestegård Fixture",
  [DEEP]: "Dypt Nede Gård Fixture",
  [MANY]: "Mangfold Gård Fixture",
  [LABELS]: "Etikettgården Fixture",
  [LYNG]: "Lyngbie Fixture",
  [BIVOKS]: "Bivoksbua Fixture",
  [PRICED]: "Prisgården Fixture",
  [HIDDEN]: "Skjult Gård Fixture",
};

const p = (name: string, category = "meat", price?: string) => ({ name, category, ...(price ? { price } : {}) });

/** The fixtures, all in and around Oslo. */
const SEEDS: Seed[] = [
  // 3c: the product list is empty, the catalog has the product (the live case).
  { id: ANNIS, name: NAMES[ANNIS], lat: 59.92, lng: 10.75, city: "Oslo", categories: ["meat"],
    products: [], catalog: [{ name: "Tørrmodnet biff", priceNok: 459 }, { name: "Grillpølser", priceNok: 129 }] },
  // 3c: the product list names other things than the catalog.
  { id: DYSTER, name: NAMES[DYSTER], lat: 59.66, lng: 10.79, city: "Ås", categories: ["meat"],
    products: [p("Langtidsmørnet kvalitetskjøtt")], catalog: [{ name: "Biff langtidsmørnet", priceNok: 520 }, { name: "Kjøttdeig", priceNok: 159 }] },
  // 3c: the product list has a near name, the catalog the matching one.
  { id: KRINGLER, name: NAMES[KRINGLER], lat: 60.03, lng: 11.13, city: "Sørum", categories: ["meat", "beverages"],
    products: [p("Gårdsøl (fra gårdsbryggeriet)", "beverages"), p("Gårdsmat av høylandsfe")],
    catalog: [{ name: "Biff av høylandsfe" }, { name: "Gårdsøl (fra gårdsbryggeriet)" }] },
  // The match is the 7th product: beyond the first five of the 🛒 line.
  { id: DEEP, name: NAMES[DEEP], lat: 59.95, lng: 10.8, city: "Oslo", categories: ["meat"],
    products: ["Lammelår", "Lammeskank", "Kjøttdeig", "Pølser", "Karbonader", "Lammerull", "Mørbrad av storfe – biff"].map((n) => p(n)),
    catalog: ["Lammelår", "Lammeskank", "Kjøttdeig", "Pølser", "Karbonader", "Lammerull", "Mørbrad av storfe – biff"].map((name) => ({ name })) },
  // Five matching names in the catalog: three are shown; a price in a name is not.
  { id: MANY, name: NAMES[MANY], lat: 59.9, lng: 10.7, city: "Oslo", categories: ["meat"],
    products: [p("Kjøttdeig")],
    catalog: [{ name: "Entrecote biff – kr 499" }, { name: "Flatbiff" }, { name: "Indrefilet biff" }, { name: "Rundbiff" }, { name: "Ytrefilet biff" }] },
  // «honning» (product term, step 6b): only category labels.
  { id: LABELS, name: NAMES[LABELS], lat: 59.93, lng: 10.76, city: "Oslo", categories: ["honey", "eggs"],
    products: [p("Honning", "honey"), p("Egg", "eggs")], catalog: [{ name: "Honning" }, { name: "Egg" }] },
  // «honning»: a listed product next to a label.
  { id: LYNG, name: NAMES[LYNG], lat: 59.94, lng: 10.77, city: "Oslo", categories: ["honey"],
    products: [p("Honning", "honey"), p("Lynghonning", "honey", "150 kr")], catalog: [{ name: "Honning" }, { name: "Lynghonning", priceNok: 150 }] },
  // «honning»: kept for its category only.
  { id: BIVOKS, name: NAMES[BIVOKS], lat: 59.91, lng: 10.74, city: "Oslo", categories: ["honey"],
    products: [p("Bivokslys", "honey")], catalog: [{ name: "Bivokslys" }] },
  // The owner hides prices («Mine valg»): the names stay, the prices go.
  { id: PRICED, name: NAMES[PRICED], lat: 59.97, lng: 10.72, city: "Oslo", categories: ["meat"],
    products: [p("Lammelår", "meat", "120 kr")], catalog: [{ name: "Høyrygg biff – kr 389", priceNok: 389 }] },
  // The owner hides the profile from AI assistants.
  { id: HIDDEN, name: NAMES[HIDDEN], lat: 59.96, lng: 10.73, city: "Oslo", categories: ["meat"],
    products: [], catalog: [{ name: "Skjult biff", priceNok: 300 }] },
];

/** One producer's block of a lokal_search text ("" when it is not listed). */
function blockOf(text: string, name: string): string {
  return text.split(/\n\n(?=\*\*\d+\. )/).find((b) => b.includes(`. ${name}`)) ?? "";
}
const MATCH_PREFIX = "   🎯 Treff / match: ";
function matchLineOf(block: string): string | null {
  return block.split("\n").find((l) => l.startsWith(MATCH_PREFIX)) ?? null;
}

const ENV_KEYS = ["OWNER_FEATURES_ENFORCE", "OWNER_FEATURES_ALLOWED_SUBJECTS"] as const;

export async function runRfbSokTreffvisningTests(opts: { log?: boolean } = {}): Promise<TestSummary> {
  const log = opts.log ?? false;
  let passed = 0;
  let failed = 0;
  const failures: string[] = [];
  function assertTrue(cond: boolean, label: string): void {
    if (cond) { passed++; if (log) console.log(`  ✓ ${label}`); }
    else { failed++; failures.push(`✗ ${label}`); if (log) console.log(`  ✗ ${label}`); }
  }
  function assertEq(actual: unknown, expected: unknown, label: string): void {
    assertTrue(JSON.stringify(actual) === JSON.stringify(expected),
      `${label} (expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)})`);
  }

  const prevEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  for (const k of ENV_KEYS) delete process.env[k];
  const fixtures = enterFixtures(SEEDS);
  const db = fixtures.db;
  const prevLog = console.log;
  const prevError = console.error;
  if (!log) { console.log = () => { /* silence module chatter */ }; console.error = () => { /* idem */ }; }
  const enforce = require("../owner-features/enforce") as typeof import("../owner-features/enforce");
  const vis = require("../owner-features/visibility") as typeof import("../owner-features/visibility");
  const registry = () => (require("../services/marketplace-registry") as typeof import("../services/marketplace-registry")).marketplaceRegistry;
  try {
    const mcp = require("./mcp") as typeof import("./mcp");
    const tools = captureTools();
    const search = async (query: string) => textOf(await tools.get("lokal_search")!({ query, limit: 20 }));

    // ── matchedProductsLine (the unit) ─────────────────────────────────────
    {
      const line = mcp.matchedProductsLine;
      assertEq(line(["Tørrmodnet biff"], []), "🎯 Treff / match: Tørrmodnet biff", "unit: a catalog name not in the product list is shown");
      assertEq(line(["A biff", "B biff", "C biff", "D biff"], undefined), "🎯 Treff / match: A biff, B biff, C biff +1 flere", "unit: at most three names, then how many more");
      assertEq(line(["Biff", "biff ", "BIFF"], []), "🎯 Treff / match: Biff", "unit: each name once (case-insensitive)");
      assertEq(line(["Honning", "Egg", "Bakervarer"], []), undefined, "unit: category labels («Honning», «Egg») are never shown as products");
      assertEq(line(["Honning", "Lynghonning"], [p("Honning", "honey"), p("Lynghonning", "honey")]), "🎯 Treff / match: Lynghonning",
        "unit: a label among the names is left out, the product stays");
      assertEq(line(["Egg"], [p("Egg", "eggs", "60 kr/brett")]), "🎯 Treff / match: Egg",
        "unit: a category name the producer listed with a price is a product (isCategoryLabelProduct, as lokal_info lists it)");
      assertEq(line(["Entrecote biff – kr 499", "Høyrygg kr 389"], []), "🎯 Treff / match: Entrecote biff, Høyrygg",
        "unit: the price part of a name is never shown");
      assertEq(line(["HONNING", "❌ Tomt for biff", "   "], []), undefined, "unit: section headers, noise and blank names are not shown");
      assertEq(line([], []), undefined, "unit: no names, no line");
      assertEq(line(["Lynghonning – kr 150"], [], new Set(["lynghonning"])), undefined,
        "unit: no line when the 🛒 line already shows every matched name (the result stays as it was)");
      assertEq(line(["Lynghonning", "Skogshonning"], [], new Set(["lynghonning"])), "🎯 Treff / match: Lynghonning, Skogshonning",
        "unit: one matched name the 🛒 line does not show → the line, with every matched name");
    }

    // ── 3c («biff»): the live case ─────────────────────────────────────────
    const biff = await search("biff");
    {
      const annis = blockOf(biff, NAMES[ANNIS]);
      const dyster = blockOf(biff, NAMES[DYSTER]);
      assertEq(matchLineOf(annis), `${MATCH_PREFIX}Tørrmodnet biff`, "AC7: «biff» shows «Tørrmodnet biff» at Annis (catalog only, empty product list)");
      assertEq(matchLineOf(dyster), `${MATCH_PREFIX}Biff langtidsmørnet`, "AC7: «biff» shows «Biff langtidsmørnet» at Dyster (the product list names other things)");
      assertEq(matchLineOf(blockOf(biff, NAMES[KRINGLER])), `${MATCH_PREFIX}Biff av høylandsfe`,
        "3c: Kringler shows «Biff av høylandsfe», not only «Gårdsmat av høylandsfe»");
      assertTrue(!annis.includes("Kategoritreff") && !dyster.includes("Kategoritreff"), "3c: a documented match carries no category label");
      assertTrue(!annis.includes("Grillpølser") && !dyster.includes("Kjøttdeig"), "3c: only the products that made the match are named");
      const deep = blockOf(biff, NAMES[DEEP]);
      assertTrue(deep.includes("🛒 Mørbrad av storfe – biff"), "beyond five: the 7th product, which made the match, is shown first on the 🛒 line (I-N)");
      assertEq(matchLineOf(deep), null, "beyond five: the 🛒 line names the match already, so no extra line (the result as before)");
      assertEq(matchLineOf(blockOf(biff, NAMES[MANY])), `${MATCH_PREFIX}Entrecote biff, Indrefilet biff, Ytrefilet biff +2 flere`,
        "max three: five matching names → three shown (discover() order: whole words before compounds), «+2 flere», no price");
      const lines = annis.split("\n");
      assertTrue(lines.indexOf(`${MATCH_PREFIX}Tørrmodnet biff`) === lines.findIndex((l) => l.includes("✉️")) + 1,
        "layout: the match line follows the contact line, in the place of the 🛒 line");
    }

    // ── 6b («honning»): labels, a listed product, category only ───────────
    {
      const honning = await search("honning");
      const labels = blockOf(honning, NAMES[LABELS]);
      assertTrue(labels !== "" && matchLineOf(labels) === null, "labels: a producer matched only by «Honning»/«Egg» gets no match line");
      assertTrue(labels.includes("Kategoritreff / category-only: «honning» bare som kategorinavn"), "labels: its category labelling is kept");
      const lyng = blockOf(honning, NAMES[LYNG]);
      assertTrue(lyng.includes("🛒 Lynghonning") && matchLineOf(lyng) === null,
        "6b: a listed product in the product list is named on the 🛒 line, as before; no extra line");
      const bivoks = blockOf(honning, NAMES[BIVOKS]);
      assertTrue(bivoks !== "" && matchLineOf(bivoks) === null && bivoks.includes("Kategoritreff / category-only: «honning» ikke oppført"),
        "category only: no match line, the labelling as before");
      assertTrue(!honning.includes("🎯 Treff / match: Honning") && !honning.includes("🎯 Treff / match: Egg"),
        "labels: «Honning» and «Egg» are never shown as a product anywhere");
    }

    // ── The owner's choices («Mine valg») ──────────────────────────────────
    {
      const reg = require("../owner-features/registry") as typeof import("../owner-features/registry");
      const rs = require("../owner-features/resolve") as typeof import("../owner-features/resolve");
      const LIVE = reg.OWNER_FEATURE_REGISTRY.map((e) =>
        e.key === "products.show_prices" || e.key === "visibility.ai_assistants" ? { ...e, status: "live" as const } : e);
      for (const agentId of [PRICED, HIDDEN]) {
        db.prepare("UPDATE agents SET claimed_at = ?, vertical_id = 'rfb' WHERE id = ?").run("2026-10-01T00:00:00.000Z", agentId);
        db.prepare("INSERT INTO agent_claims (id, agent_id, claimant_email, claimant_name, status, claim_token, claim_token_expires_at) VALUES (?, ?, ?, ?, 'verified', ?, ?)")
          .run(`claim-${agentId}`, agentId, `${agentId}@example.no`, "Eier", `tok-${agentId}`, new Date(Date.now() + 86_400_000).toISOString());
      }
      enforce.__setEnforceRegistryForTesting(LIVE);
      vis.__setVisibilityRegistryForTesting(LIVE);
      process.env.OWNER_FEATURES_ENFORCE = "1";
      process.env.OWNER_FEATURES_ALLOWED_SUBJECTS = `rfb:${PRICED},rfb:${HIDDEN}`;
      const set = (agentId: string, key: string, value: unknown) => {
        const r = rs.setOwnerFeatureValue("rfb", agentId, key, value, { actor: "owner" }, { db, registry: LIVE });
        assertEq(r.kind, "ok", `owner setup: ${key} stored for ${NAMES[agentId]}`);
      };
      const before = await search("biff");
      assertTrue(blockOf(before, NAMES[HIDDEN]).includes(`${MATCH_PREFIX}Skjult biff`), "owner setup: without a choice the producer is listed with its match");
      assertTrue(blockOf(before, NAMES[PRICED]).includes("🛒 Lammelår (120 kr)"), "owner setup: without a choice the 🛒 line shows the price");
      assertEq(matchLineOf(blockOf(before, NAMES[PRICED])), `${MATCH_PREFIX}Høyrygg biff`, "price in a name: the match line never shows it");
      set(PRICED, "products.show_prices", false);
      set(HIDDEN, "visibility.ai_assistants", false);
      registry()._agentsCache = null;
      const after = await search("biff");
      const priced = blockOf(after, NAMES[PRICED]);
      assertEq(matchLineOf(priced), `${MATCH_PREFIX}Høyrygg biff`, "hidden prices: the matched name is shown without its price");
      assertTrue(!priced.includes("389") && !priced.includes("120"), "hidden prices: no price anywhere in the producer's block");
      assertTrue(blockOf(after, NAMES[HIDDEN]) === "" && !after.includes("Skjult biff"),
        "hidden from AI assistants: the producer and its matched product never appear");
      assertTrue(matchLineOf(blockOf(after, NAMES[ANNIS])) === `${MATCH_PREFIX}Tørrmodnet biff`, "owner choices: other producers unchanged");
    }
  } catch (err: any) {
    failed++;
    failures.push(`✗ unexpected error: ${err?.stack || err}`);
  } finally {
    console.log = prevLog;
    console.error = prevError;
    enforce.__setEnforceRegistryForTesting(null);
    vis.__setVisibilityRegistryForTesting(null);
    for (const k of ENV_KEYS) {
      if (prevEnv[k] === undefined) delete process.env[k];
      else process.env[k] = prevEnv[k];
    }
    fixtures.restore();
  }
  return { passed, failed, failures };
}

if (require.main === module) {
  runRfbSokTreffvisningTests({ log: true }).then((r) => {
    console.log(`\nrfb-sok-treffvisning: ${r.passed} passed, ${r.failed} failed`);
    for (const f of r.failures) console.log(f);
    process.exit(r.failed ? 1 : 0);
  });
}
