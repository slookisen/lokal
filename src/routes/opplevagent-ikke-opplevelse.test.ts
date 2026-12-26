/**
 * opplevagent-ikke-opplevelse.test.ts — A2A dev-request 2026-12-26-opplevagent-
 * gaa-ut-andre-opplevelser, U0: the old address of a shop or a place to eat, once
 * its page is taken down as «not an experience», with the site's own router.
 *
 *   i1  before: the pages are there, and nothing leads on.
 *   i2  hidden with the reason, and the shop's page on Rett fra Bonden as the
 *       source: the experience and its provider lead there, also in English, by
 *       id, and for a row merged into it.
 *   i3  hidden with another source: they lead to the list of experiences. Only a
 *       producer's page on rettfrabonden.com is ever led to.
 *   i4  a municipality that only had shops leads to the list; one with others
 *       keeps its page, also when asked for in a category it no longer has.
 *   i5  hidden for another reason, or never there: still a 404.
 *   i6  shown again: the page is back, and nothing leads on.
 *
 * Own :memory: database and a loopback server. Rows are hidden and shown through
 * the service behind POST /admin/experiences-data-corrections.
 *
 * Exported runOpplevagentIkkeOpplevelseTests({log}) -> TestSummary; wired into tests/test.ts.
 * Standalone: npx tsx src/routes/opplevagent-ikke-opplevelse.test.ts
 */
import express from "express";
import http from "node:http";
import type { AddressInfo } from "node:net";
import * as path from "node:path";

export interface TestSummary {
  passed: number;
  failed: number;
  failures: string[];
}

const UUID = "11111111-2222-4333-8444-555555555556";
const RFB = "https://rettfrabonden.com/produsent/";
const ENV_KEYS = [
  "OPPLEVAGENT_GAMLE_SIDER_VIDERE_ENABLED", "OPPLEVAGENT_FORSIDE_V3_ENABLED", "OPPLEVAGENT_PROFIL_V2_ENABLED", "OPPLEVAGENT_LANG_SWITCHER_ENABLED",
  "EXPERIENCES_DB_PATH", "ENABLE_EXPERIENCES", "DB_PATH", "PRODUKT_BY_MIN_EXPERIENCES",
];

export async function runOpplevagentIkkeOpplevelseTests(opts: { log?: boolean } = {}): Promise<TestSummary> {
  const log = opts.log ?? false;
  let passed = 0;
  let failed = 0;
  const failures: string[] = [];
  const ok = (cond: boolean, label: string, detail?: unknown): void => {
    if (cond) { passed++; if (log) console.info(`  ✓ ${label}`); return; }
    failed++;
    const msg = `✗ ${label}${detail === undefined ? "" : ` — ${JSON.stringify(detail)?.slice(0, 700)}`}`;
    failures.push(msg);
    if (log) console.info(`  ${msg}`);
  };

  const env = process.env;
  const prevEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, env[k]]));
  const setEnv = (key: string, value: string | null) => { if (value === null) delete env[key]; else env[key] = value; };
  // Modules of its own, on a database of its own, as in opplevagent-gamle-sider.test.ts.
  const src = path.join(__dirname, "..") + path.sep;
  const loaded = Object.keys(require.cache).filter((k) => k.startsWith(src)).map((k) => [k, require.cache[k]] as const);
  const forget = () => { for (const k of Object.keys(require.cache)) if (k.startsWith(src)) delete require.cache[k]; };
  const prevLog = console.log;
  let server: http.Server | null = null;
  let dbFactory: typeof import("../database/db-factory") | null = null;
  try {
    forget();
    for (const k of ENV_KEYS) setEnv(k, null);
    setEnv("DB_PATH", ":memory:");
    dbFactory = require("../database/db-factory") as typeof import("../database/db-factory");
    if (!log) console.log = () => { /* silence route chatter */ };
    setEnv("EXPERIENCES_DB_PATH", ":memory:");
    setEnv("ENABLE_EXPERIENCES", "1");
    try { (require("../config/vertical-config") as typeof import("../config/vertical-config")).loadConfigsAtBoot(); } catch { /* loaded already */ }
    dbFactory.__resetDbFactoryForTesting();
    const db = dbFactory.getDb("experiences");
    const provider = db.prepare(
      `INSERT INTO experience_providers (id, navn, vertical, fylke, kommune, brreg_active, slug, hjemmeside, enrichment_state, verification_status, source, confidence)
       VALUES (@id, @navn, 'experiences', 'Vestland', 'Voss', 1, @slug, 'https://' || @slug || '.example.no', 'raw', 'pending_verify', 'test-fixture', 'medium')`);
    for (const [id, navn, slug] of [["p-butikk", "Tunet Gardsbutikk", "tunet-gardsbutikk"], [UUID, "Nord Ysteri", "nord-ysteri"], ["p-kafe", "Kafé Fossen", "kafe-fossen"], ["p-guide", "Fjellguiden", "fjellguiden"], ["p-slutt", "Nedlagt", "nedlagt"]])
      provider.run({ id, navn, slug });
    const exp = db.prepare(
      `INSERT INTO experiences (id, title, category, kommune, fylke, provider_id, slug, description, booking_url, canonical_id, verification_status)
       VALUES (@id, @title, @category, @kommune, 'Vestland', @provider, @slug, @text, 'https://' || @provider || '.example.no/tur', @canonical, 'verified')`);
    const e = (id: string, title: string, provider: string, kommune: string, o: Record<string, unknown> = {}) => exp.run({
      id, title, provider, kommune, slug: id, category: "mat_drikke", canonical: null,
      text: `${title}. En lang nok beskrivelse av stedet, hva gjesten får se, hvor lenge det varer og hvordan man kommer dit fra sentrum.`, ...o,
    });
    e("gardsbutikken-pa-tunet", "Gardsbutikken på tunet", "p-butikk", "Fitjar");
    e("butikken-pa-tunet", "Butikken på tunet", "p-butikk", "Fitjar", { canonical: "gardsbutikken-pa-tunet" });
    e("osteutsalg-nord", "Osteutsalg nord", UUID, "Voss");
    e("lunsj-ved-fossen", "Lunsj ved fossen", "p-kafe", "Sveio");
    e("fottur-med-guide", "Fottur med guide", "p-guide", "Voss", { category: "natur_friluft" });
    e("lukket-tur", "Lukket tur", "p-slutt", "Modalen", { category: "natur_friluft" });

    const app = express();
    app.set("trust proxy", 1);
    app.use((req: any, _res, next) => {
      req.lang = /^\/en(\/|$)/.test(req.path) ? "en" : "no";
      if (req.lang === "en") req.url = req.url.replace(/^\/en\/?/, "/");
      next();
    });
    app.use((require("./experiences-seo") as typeof import("./experiences-seo")).default as any);
    app.use((_req, res) => { res.status(404).send("not found"); });
    server = await new Promise<http.Server>((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
    const port = (server.address() as AddressInfo).port;
    const ask = (address: string) => new Promise<{ status: number; to: string; cache: string }>((resolve, reject) => {
      http.get({ host: "127.0.0.1", port, path: address, agent: false, headers: { Host: "opplevagent.no", "User-Agent": "ikke-opplevelse-test" } }, (res) => {
        res.resume();
        res.on("end", () => resolve({ status: res.statusCode || 0, to: String(res.headers.location ?? ""), cache: String(res.headers["cache-control"] ?? "") }));
      }).on("error", reject);
    });
    const leads = async (from: string, to: string, label: string) => {
      const r = await ask(from);
      ok(r.status === 301 && r.to === to && r.cache === "no-cache", label, r);
    };
    const answers = async (address: string, status: number, label: string) => { const r = await ask(address); ok(r.status === status, label, r); };

    const opp = require("./opplevelser") as typeof import("./opplevelser");
    const correct = async (id: string, action: "hide" | "unhide", source_url: string, reason = "not_an_experience") => {
      const out: any = await opp.applyExperienceDataCorrections(db as any, { items: [{
        id, field: "visibility", action, expected_current: action === "hide" ? "visible" : "hidden", ...(action === "hide" ? { new_value: reason } : {}),
        source_url, quote: "Åpent hver dag. Velkommen inn til oss.", confidence: "high",
      }] }, { dryRun: false });
      ok(out.ok && out.results[0].result === "applied", `${action} ${id}`, out);
      return out.batch_id as string;
    };

    // ── i1: before ──
    const pages = ["/opplevelse/gardsbutikken-pa-tunet", "/opplevelse/osteutsalg-nord", "/opplevelse/lunsj-ved-fossen", "/tilbyder/tunet-gardsbutikk", "/tilbyder/nord-ysteri", "/kommune/Fitjar", "/kommune/Sveio"];
    for (const a of pages) await answers(a, 200, `i1: ${a} is there`);

    // ── i2: to the shop's page on Rett fra Bonden ──
    const batch = await correct("gardsbutikken-pa-tunet", "hide", `${RFB}tunet-gardsbutikk`);
    await correct("osteutsalg-nord", "hide", `${RFB}nord-ysteri-voss`);
    await leads("/opplevelse/gardsbutikken-pa-tunet", `${RFB}tunet-gardsbutikk`, "i2: the shop's page leads to its page on Rett fra Bonden");
    await leads("/opplevelse/gardsbutikken-pa-tunet?utm_source=epost", `${RFB}tunet-gardsbutikk`, "i2: without what the address carried");
    await leads("/en/opplevelse/gardsbutikken-pa-tunet", `${RFB}tunet-gardsbutikk`, "i2: in English too");
    await leads("/tilbyder/tunet-gardsbutikk", `${RFB}tunet-gardsbutikk`, "i2: so does its provider's page");
    await leads(`/tilbyder/${UUID}`, `${RFB}nord-ysteri-voss`, "i2: also by the provider's id");
    let next = await ask("/opplevelse/butikken-pa-tunet");
    if (next.to.startsWith("/opplevelse/")) next = await ask(next.to);
    ok(next.status === 301 && next.to === `${RFB}tunet-gardsbutikk`, "i2: and a row merged into it", next);

    // ── i3: any other source ──
    await correct("lunsj-ved-fossen", "hide", "https://kafe-fossen.example.no/meny");
    await leads("/opplevelse/lunsj-ved-fossen?utm_source=epost", "/opplevelser?utm_source=epost", "i3: a place to eat leads to the list of experiences");
    await leads("/tilbyder/kafe-fossen", "/opplevelser", "i3: and its provider too");
    const set = db.prepare("UPDATE experience_data_corrections SET source_url = ? WHERE experience_id = 'osteutsalg-nord'");
    for (const url of [`${RFB}nord-ysteri/../../ut`, "https://rettfrabonden.com.example.no/produsent/nord-ysteri", "http://rettfrabonden.com/produsent/nord-ysteri", "https://rettfrabonden.com/ut/nord-ysteri", `${RFB}nord-ysteri?til=https://example.no`, "https://example.no/https://rettfrabonden.com/produsent/nord-ysteri", `${RFB}nord-ysteri\r\nSet-Cookie: a=b`]) {
      set.run(url);
      await leads("/opplevelse/osteutsalg-nord", "/opplevelser", `i3: ${JSON.stringify(url)} is not a producer's page`);
    }
    set.run(`${RFB}nord-ysteri-voss`);

    // ── i4: the municipalities ──
    await leads("/kommune/Fitjar", "/opplevelser", "i4: a municipality with nothing but a shop leads to the list");
    await leads("/kommune/fitjar", "/opplevelser", "i4: however it is written");
    await leads("/kategori/mat_drikke/Fitjar", "/opplevelser", "i4: also in a category");
    await answers("/kommune/Voss", 200, "i4: one with other experiences keeps its page");
    await leads("/kategori/mat_drikke/Voss", "/kommune/Voss", "i4: and a category it no longer has leads to that page");
    await answers("/kategori/overnatting/Voss", 404, "i4: a category it never had is still a 404");

    // ── i5: everything else ──
    await correct("lukket-tur", "hide", `${RFB}nedlagt`, "discontinued");
    for (const a of ["/opplevelse/lukket-tur", "/tilbyder/nedlagt", "/kommune/Modalen", "/opplevelse/finnes-ikke", "/tilbyder/finnes-ikke", "/kommune/Finnesikke"]) await answers(a, 404, `i5: ${a} is a 404`);

    // ── i6: shown again ──
    await correct("lunsj-ved-fossen", "unhide", "https://kafe-fossen.example.no/meny");
    await answers("/opplevelse/lunsj-ved-fossen", 200, "i6: shown again, the page is back");
    await answers("/kommune/Sveio", 200, "i6: and its municipality");
    await correct("lunsj-ved-fossen", "hide", `${RFB}kafe-fossen`);
    await leads("/opplevelse/lunsj-ved-fossen", `${RFB}kafe-fossen`, "i6: hidden once more, the last source decides");
    const back: any = opp.revertExperienceDataCorrections(db as any, { batch_id: batch }, { dryRun: false });
    ok(back.ok, "i6: the hide is reverted", back);
    await answers("/opplevelse/gardsbutikken-pa-tunet", 200, "i6: a hide taken back leaves the page where it was");
    await answers("/tilbyder/tunet-gardsbutikk", 200, "i6: and its provider's");
    await correct("gardsbutikken-pa-tunet", "hide", "https://tunet.example.no/apningstider");
    await leads("/opplevelse/gardsbutikken-pa-tunet", "/opplevelser", "i6: also after one that was taken back");
    // Hidden with one source, shown, hidden with another, and the last two taken back: the first one stands.
    await correct("osteutsalg-nord", "unhide", "https://nord-ysteri.example.no/om");
    const again = await correct("osteutsalg-nord", "hide", `${RFB}et-annet-sted`);
    await leads("/opplevelse/osteutsalg-nord", `${RFB}et-annet-sted`, "i6: the last source decides");
    opp.revertExperienceDataCorrections(db as any, { batch_id: again }, { dryRun: false });
    db.prepare("UPDATE experiences SET catalog_hidden = 1, hidden_reason = 'not_an_experience' WHERE id = 'osteutsalg-nord'").run();
    await leads("/opplevelse/osteutsalg-nord", `${RFB}nord-ysteri-voss`, "i6: a source that was taken back decides nothing");

    // ── i7: several shops of one provider ──
    e("hyllebutikken", "Hyllebutikken", UUID, "Bokn");
    await correct("hyllebutikken", "hide", `${RFB}hyllebutikken`);
    await leads("/opplevelse/hyllebutikken", `${RFB}hyllebutikken`, "i7: each shop leads to its own page");
    await leads("/tilbyder/nord-ysteri", "/opplevelser", "i7: and a provider with two of them to the list");
    db.prepare("UPDATE experiences SET canonical_id = 'osteutsalg-nord' WHERE id = 'hyllebutikken'").run();
    db.prepare("UPDATE experiences SET canonical_id = 'hyllebutikken' WHERE id = 'osteutsalg-nord'").run();
    ok((await ask("/opplevelse/hyllebutikken")).status === 301, "i7: two rows merged into each other end somewhere");
    db.prepare("UPDATE experiences SET canonical_id = NULL WHERE id IN ('hyllebutikken', 'osteutsalg-nord')").run();

    // ── i8: the provider itself is taken down ──
    for (const [column, value, back] of [["catalog_hidden", 1, 0], ["brreg_active", 0, 1]] as const) {
      const to = db.prepare(`UPDATE experience_providers SET ${column} = ? WHERE id = ?`);
      to.run(value, UUID);
      for (const a of ["/opplevelse/osteutsalg-nord", "/tilbyder/nord-ysteri", `/tilbyder/${UUID}`, "/kommune/Bokn"]) await answers(a, 404, `i8: ${column} = ${value}: ${a} is a 404`);
      to.run(back, UUID);
    }
    await leads("/opplevelse/osteutsalg-nord", `${RFB}nord-ysteri-voss`, "i8: and leads on when it is back");
  } catch (err) {
    ok(false, "the tests threw", (err as Error).stack);
  } finally {
    console.log = prevLog;
    if (server) await new Promise<void>((r) => server!.close(() => r()));
    dbFactory?.__resetDbFactoryForTesting();
    for (const k of ENV_KEYS) setEnv(k, prevEnv[k] ?? null);
    forget();
    for (const [k, m] of loaded) require.cache[k] = m;
  }
  return { passed, failed, failures };
}

if (require.main === module) {
  runOpplevagentIkkeOpplevelseTests({ log: true }).then((r) => {
    console.log(`\nopplevagent-ikke-opplevelse: ${r.passed} passed, ${r.failed} failed`);
    process.exit(r.failed ? 1 : 0);
  });
}
