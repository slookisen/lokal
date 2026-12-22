/**
 * organic-read-guarantee.test.ts — Daniel 2026-12-22: no producer is shown
 * with «økologisk» that is not verified. Every public read of a producer
 * without a valid Debio status loses the organic claim in free text and
 * product names, with no flag, whoever wrote the text. Stored data is never
 * changed. In-memory DB on the production schema.
 *
 * Standalone: npx tsx src/services/organic-read-guarantee.test.ts
 */

import Database from "better-sqlite3";
import { dropOrganicSentences, publicOrganicProducts, publicProductName } from "./organic-claims";

export interface TestSummary { passed: number; failed: number; failures: string[] }

const U = "okoles-uten";
const V = "okoles-med";
const ABOUT = "Vi er en økologisk gård. Gården ligger i Hurdal.";
const DESC = "Økologisk eggprodusent i Hyen.";

export async function runOrganicReadGuaranteeTests(opts: { log?: boolean } = {}): Promise<TestSummary> {
  let passed = 0;
  let failed = 0;
  const failures: string[] = [];
  const eq = (actual: unknown, expected: unknown, label: string) => {
    if (JSON.stringify(actual) === JSON.stringify(expected)) { passed++; return; }
    failed++;
    failures.push(`✗ ${label}\n    expected: ${JSON.stringify(expected)}\n    actual:   ${JSON.stringify(actual)}`);
    if (opts.log) console.info(failures[failures.length - 1]);
  };

  // ── pure rules ──
  eq(dropOrganicSentences("Vi selger bl.a. økologiske egg. Vi har gårdsbutikk."), "Vi har gårdsbutikk.", "abbreviation does not split a sentence");
  eq(dropOrganicSentences("Vi har f.eks. Økologiske egg. Kom innom."), "Kom innom.", "abbreviation before a capital");
  eq(dropOrganicSentences("Tilknyttet Hurdal Økolandsby. Økologisk mat."), "Tilknyttet Hurdal Økolandsby.", "proper name kept");
  const landsby = "Bergen Økologiske Landsby held til i Osterøy.";
  eq(dropOrganicSentences(landsby, ["Bergen Økologiske Landsby — Bruvik"]), landsby, "the producer's own name is kept");
  eq(dropOrganicSentences("Bergen Økologiske Landsby selger økologiske egg.", ["Bergen Økologiske Landsby — Bruvik"]), "", "a claim next to the own name is dropped");
  eq(dropOrganicSentences("Økogården selger egg.", ["Økogården"]), "", "a one-word name exempts nothing");
  eq(publicProductName("Økologiske egg"), "Egg", "product name");
  eq(publicProductName("Økologisk"), "Produkt", "name that was only the claim");
  const stored = [{ name: "Egg" }, { name: "Økologiske egg", organic: true }, { name: "Økologisk mel", note: "Økologisk dyrket. Males her." }, "Debio-sertifisert"];
  const frozen = JSON.stringify(stored);
  eq(publicOrganicProducts(stored as any[]), [{ name: "Egg" }, { name: "Mel", note: "Males her." }], "products");
  eq(JSON.stringify(stored), frozen, "stored list not mutated");

  // ── public reads ──
  const initMod = require("../database/init") as typeof import("../database/init");
  const prevDb = initMod.__peekDbForTesting();
  const ENV = ["RFB_ORGANIC_CLAIM_GATE", "RFB_ORGANIC_OWNER_GATE", "PROFILE_TRANSLATIONS_SERVE_ENABLED"];
  const prevEnv = ENV.map((k) => process.env[k]);
  const prevLog = console.log;
  if (!opts.log) console.log = () => { /* quiet */ };
  const db = new Database(":memory:");
  db.pragma("foreign_keys = OFF");
  try {
    initMod.__setDbForTesting(db as any);
    initMod.__initSchemaForTesting(db as any);
    for (const k of ENV) delete process.env[k];
    process.env.PROFILE_TRANSLATIONS_SERVE_ENABLED = "true";
    for (const [id, verified] of [[U, 0], [V, 1]] as const) {
      db.prepare(
        `INSERT INTO agents (id, name, description, provider, contact_email, url, role, api_key, city, categories, tags,
           trust_score, is_active, is_verified, origin, vertical_id, catalog_hidden, debio_verified)
         VALUES (?, ?, ?, 'test', 'a@example.no', 'https://example.no', 'producer', ?, 'Hurdal', '["eggs"]', '[]', 0.7, 1, 1, 'discovery', 'rfb', 0, ?)`,
      ).run(id, `${id} Testgard`, DESC, `key-${id}`, verified);
      db.prepare(
        "INSERT INTO agent_knowledge (agent_id, about, products, seasonality, curated_fields) VALUES (?, ?, ?, ?, '{}')",
      ).run(id, ABOUT, JSON.stringify([{ name: "Økologiske egg", category: "eggs" }]),
        JSON.stringify([{ product: "Økologiske egg", months: [6], note: "Økologisk fôr." }]));
      db.prepare(
        `INSERT INTO profile_translations (platform, entity_type, entity_id, field, lang, source_hash, source_text, translated_text, status)
         VALUES ('rfb', 'agent', ?, 'about', 'en', 'h', 'x', 'We are an organic farm. It is in Hurdal.', 'published')`,
      ).run(id);
    }
    const { marketplaceRegistry } = require("./marketplace-registry") as typeof import("./marketplace-registry");
    const { knowledgeService, publicOwnerAboutText } = require("./knowledge-service") as typeof import("./knowledge-service");
    const { getPublishedProfileTranslations, getPublishedProfileTranslationsBulk } = require("./profile-translations") as typeof import("./profile-translations");

    const info = (id: string) => knowledgeService.getAgentInfo(id)!.knowledge;
    eq([info(U).about, info(U).description], ["Gården ligger i Hurdal.", ""], "getAgentInfo: unverified free text");
    eq(info(U).products.map((p) => p.name), ["Egg"], "getAgentInfo: product name");
    eq(info(U).seasonality, [{ product: "Egg", months: [6], note: "" }], "getAgentInfo: season row");
    eq([info(V).about, info(V).description, info(V).products[0]!.name], [ABOUT, DESC, "Økologiske egg"], "getAgentInfo: verified unchanged");
    eq(knowledgeService.getAgentInfo(U, { ownerView: true })!.knowledge.about, ABOUT, "owner editor sees the stored text");
    eq([marketplaceRegistry.getAgent(U)!.description, marketplaceRegistry.getAgent(V)!.description], ["", DESC], "registry description");
    eq([publicOwnerAboutText(U, ABOUT), publicOwnerAboutText(V, ABOUT)], ["Gården ligger i Hurdal.", ABOUT], "direct about readers, scraped text");
    eq(getPublishedProfileTranslations(db as any, "rfb", "agent", U, "en").about, "It is in Hurdal.", "translation");
    eq(getPublishedProfileTranslationsBulk(db as any, "rfb", "agent", [U, V], "en").get(U)!.about, "It is in Hurdal.", "translation bulk");
    eq(getPublishedProfileTranslations(db as any, "rfb", "agent", V, "en").about, "We are an organic farm. It is in Hurdal.", "translation, verified");
    eq((db.prepare("SELECT about FROM agent_knowledge WHERE agent_id = ?").get(U) as any).about, ABOUT, "stored about unchanged");
  } catch (err: any) {
    failed++;
    failures.push("unexpected error: " + String(err?.stack || err));
  } finally {
    console.log = prevLog;
    ENV.forEach((k, i) => { if (prevEnv[i] === undefined) delete process.env[k]; else process.env[k] = prevEnv[i]; });
    if (prevDb) initMod.__setDbForTesting(prevDb);
    db.close();
  }
  return { passed, failed, failures };
}

if (require.main === module) {
  runOrganicReadGuaranteeTests({ log: true }).then((r) => {
    for (const f of r.failures) console.info(f);
    console.info(`${r.passed} passed, ${r.failed} failed`);
    process.exit(r.failed ? 1 : 0);
  });
}
