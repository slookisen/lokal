/**
 * opplevagent-lesesider.test.ts — A2A dev-request 2026-12-26-opplevagent-
 * gamle-sider-nytt-design-og-videresending, G3: the pages people read, in the
 * new look, with the site's own routers.
 *
 *   l1  off, whatever the switch is set to: every page as it is, byte for byte.
 *   l2  on: the head is the same down to its first <style>, the content is the
 *       same HTML, every link and script of the old page is there, and nothing of
 *       the old look is left.
 *   l3  English addresses, and pages without packed files, are left as they are.
 *   l4  the pages behind the link for no more e-mail: Opplevagent's at its own
 *       address only, the form still sends, and Rett fra Bonden's keep their look.
 *       And with the switches production has on.
 *   l5  every class the content uses is drawn by the page's own styles, or needs
 *       no drawing.
 *   l6  the three switches for the old pages are on or off together in fly.toml.
 *   l7  the secret preview shows them to one browser while the switch is off.
 *
 * Own :memory: databases, files packed into a folder of its own, a loopback
 * server. Sets and restores the switches.
 *
 * Exported runOpplevagentLesesiderTests({log}) -> TestSummary; wired into tests/test.ts.
 * Standalone: npx tsx src/routes/opplevagent-lesesider.test.ts
 */
import express from "express";
import * as fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import * as os from "node:os";
import * as path from "node:path";

export interface TestSummary {
  passed: number;
  failed: number;
  failures: string[];
}

const FLAG = "OPPLEVAGENT_LESESIDER_V2_ENABLED";
const PAGES = [
  "/kontakt", "/personvern", "/vilkar", "/slik-rangerer-vi", "/proveniens", "/for-tilbydere", "/slik-fungerer-det", "/guide-bli-funnet-av-ai", "/guide-opplevelser-mcp",
];
const ENV_KEYS = [
  FLAG, "OPPLEVAGENT_FORSIDE_V3_ENABLED", "OPPLEVAGENT_ENKLE_SIDER_V2_ENABLED", "OPPLEVAGENT_PROFIL_V2_ENABLED", "OPPLEVAGENT_FOR_PRODUSENTER_ENABLED",
  "OPPLEVAGENT_LANG_SWITCHER_ENABLED", "FOR_TILBYDERE_FAQ_ENABLED", "PRODUSENTLOFTET_ENABLED", "PRODUSENTGUIDER_ENABLED", "OPPLEVAGENT_FORSIDE_V2_ENABLED",
  "OPPLEVAGENT_HANDVERKSFILM_ENABLED", "OPPLEVAGENT_VISNING_PA_NETT_ENABLED", "RFB_FORHANDSVISNING_KEY", "OUTREACH_UNSUBSCRIBE_ENABLED", "RFB_SMASIDER_V2_ENABLED", "EXPERIENCES_DB_PATH", "ENABLE_EXPERIENCES", "DB_PATH", "UNSUBSCRIBE_TOKEN_SECRET", "ADMIN_KEY",
];

export async function runOpplevagentLesesiderTests(opts: { log?: boolean } = {}): Promise<TestSummary> {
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
  // Modules of its own, on databases of its own, as in opplevagent-gamle-sider.test.ts.
  const src = path.join(__dirname, "..") + path.sep;
  const loaded = Object.keys(require.cache).filter((k) => k.startsWith(src)).map((k) => [k, require.cache[k]] as const);
  const forget = () => { for (const k of Object.keys(require.cache)) if (k.startsWith(src)) delete require.cache[k]; };
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "oa-lese-"));
  const prevLog = console.log;
  let server: http.Server | null = null;
  let dbFactory: typeof import("../database/db-factory") | null = null;
  let filer: typeof import("../services/opplevagent-bankpaa-filer") | null = null;
  try {
    forget();
    for (const k of ENV_KEYS) setEnv(k, null);
    setEnv("DB_PATH", ":memory:");
    dbFactory = require("../database/db-factory") as typeof import("../database/db-factory");
    filer = require("../services/opplevagent-bankpaa-filer") as typeof import("../services/opplevagent-bankpaa-filer");
    if (!log) console.log = () => { /* silence route chatter */ };
    for (const [k, v] of [["EXPERIENCES_DB_PATH", ":memory:"], ["ENABLE_EXPERIENCES", "1"], ["PRODUSENTLOFTET_ENABLED", "1"], ["PRODUSENTGUIDER_ENABLED", "1"], ["OUTREACH_UNSUBSCRIBE_ENABLED", "1"], ["UNSUBSCRIBE_TOKEN_SECRET", "lesesider-test"], ["ADMIN_KEY", "lesesider-test"]]) setEnv(k, v);
    try { (require("../config/vertical-config") as typeof import("../config/vertical-config")).loadConfigsAtBoot(); } catch { /* loaded already */ }
    dbFactory.__resetDbFactoryForTesting();
    dbFactory.getDb("experiences");
    const { buildBankpaa } = require("../bankpaa/build.js") as { buildBankpaa: (out: string) => unknown };
    buildBankpaa(folder);
    filer.__setBankpaaDirForTesting(folder);

    const app = express();
    app.set("trust proxy", 1);
    app.use((req: any, _res, next) => {
      req.lang = /^\/en(\/|$)/.test(req.path) ? "en" : "no";
      if (req.lang === "en") req.url = req.url.replace(/^\/en\/?/, "/");
      next();
    });
    app.use((require("../middleware/opplevagent-forhandsvisning") as typeof import("../middleware/opplevagent-forhandsvisning")).opplevagentForhandsvisning);
    app.use((require("./avmeld") as typeof import("./avmeld")).default as any);
    app.use((require("./experiences-seo") as typeof import("./experiences-seo")).default as any);
    server = await new Promise<http.Server>((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
    const port = (server.address() as AddressInfo).port;
    const ask = (address: string, o: { host?: string; post?: boolean; cookie?: string } = {}) => new Promise<{ status: number; body: string; cookie: string }>((resolve, reject) => {
      const req = http.request({ host: "127.0.0.1", port, path: address, agent: false, method: o.post ? "POST" : "GET", headers: { Host: o.host ?? "opplevagent.no", "User-Agent": "lesesider-test", ...(o.cookie ? { Cookie: o.cookie } : {}) } }, (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => resolve({ status: res.statusCode || 0, body: Buffer.concat(chunks).toString("utf8"), cookie: String(res.headers["set-cookie"] ?? "").split(";")[0]! }));
      });
      req.on("error", reject);
      req.end();
    });
    const { makeUnsubscribeToken } = require("../services/avmeld-service") as typeof import("../services/avmeld-service");
    const token = (vertical: "experiences" | "rfb") => String(makeUnsubscribeToken("post@fossen.example.no", vertical));
    const { innholdAv } = require("./opplevagent-lesesider") as typeof import("./opplevagent-lesesider");
    const nytt = (h: string) => /<main id="main" class="enkel lese lys"/.test(h);

    // ── l1: off ──
    const all = async () => Object.fromEntries(await Promise.all([...PAGES, ...PAGES.map((p) => `/en${p}`), `/avmeld/${token("experiences")}`, "/avmeld/feil"].map(async (p) => { const r = await ask(p); return [p, `${r.status}\n${r.body}`] as const; })));
    const before = await all();
    ok(PAGES.every((p) => before[p]!.startsWith("200\n") && !nytt(before[p]!)), "l1a: off, every page is there, in the old look", PAGES.filter((p) => !before[p]!.startsWith("200\n")));
    for (const v of ["0", "false", "", "nei"]) {
      setEnv(FLAG, v);
      const now = await all();
      ok(Object.keys(before).every((k) => now[k] === before[k]), `l1b: «${v}» is off: every page is the same`, Object.keys(before).filter((k) => now[k] !== before[k]));
    }

    // ── l2: on ──
    setEnv(FLAG, "1");
    const css = fs.readFileSync(path.join(folder, "css/lese.css"), "utf8");
    const links = (h: string) => new Set([...h.matchAll(/<a\b[^>]*\shref="([^"]+)"/g)].map((m) => m[1]!));
    const drawn = new Set<string>();
    const newOnes = async (address: string, old: string, more: { host?: string } = {}) => {
      const now = (await ask(address, more)).body;
      const hode = old.slice(0, old.indexOf("<style>"));
      ok(nytt(now), `l2: ${address} has the new look`);
      ok(now.startsWith(hode) && hode.includes("<title>"), `l2: ${address}: the head is letter for letter the same`);
      const said = innholdAv(old) ?? "";
      ok(said.replace(/<[^>]+>/g, "").trim().length > 20 && now.includes(`<div class="ark">${said}</div></main>`), `l2: ${address}: so is what the page says`);
      ok(!/site-nav|site-footer|gom-nav|gom-footer|legal-company|--fjord|fonts\.googleapis/.test(now), `l2: ${address}: nothing of the old look is left`, now.match(/site-nav|site-footer|gom-nav|gom-footer|legal-company|--fjord|fonts\.googleapis/g));
      // Two places on the old front page: the new header leads to the same one under its own name, and the questions stand on «For tilbydere» itself.
      // With the front page's switch on, the header leads to the doors on it in place of the list of producers.
      const moved = new Set(["#main", "/#slik-funker-det", "/#sporsmal-og-svar", ...(now.includes('href="/#dorer"') && !said.includes('href="/kategori/gardssalg"') ? ["/kategori/gardssalg"] : [])]);
      const lost = [...links(old)].filter((h) => !links(now).has(h) && !moved.has(h));
      ok(lost.length === 0, `l2: ${address}: every link of the old page is there`, lost);
      const scripts = (h: string) => (h.slice(h.indexOf("<body")).match(/<script\b[^>]*>[\s\S]*?<\/script>/g) ?? []).filter((s) => !/nav-toggle|navToggle|nt-toggle/.test(s));
      ok(scripts(old).every((s) => now.split(s).length === 2), `l2: ${address}: and every script, once`, scripts(old).filter((s) => now.split(s).length !== 2).map((s) => s.slice(0, 200)));
      ok((now.match(/<main\b/g) ?? []).length === 1 && (now.match(/<\/main>/g) ?? []).length === 1 && (now.match(/<h1\b/g) ?? []).length === (old.match(/<h1\b/g) ?? []).length && (now.match(/<\/html>/g) ?? []).length === 1, `l2: ${address}: one main, the same headings, one page`);
      for (const m of said.matchAll(/\sclass="([^"]+)"/g)) for (const c of m[1]!.split(/\s+/)) if (c) drawn.add(c);
    };
    for (const p of PAGES) await newOnes(p, before[p]!.slice(4));
    setEnv("FOR_TILBYDERE_FAQ_ENABLED", "1");
    setEnv(FLAG, null);
    const faq = (await ask("/for-tilbydere")).body;
    setEnv(FLAG, "1");
    await newOnes("/for-tilbydere", faq);
    setEnv("FOR_TILBYDERE_FAQ_ENABLED", null);
    // The switches as production has them, read from the file it is deployed with. One of them turned off there is no fault here: the round then goes without it.
    const fly = fs.readFileSync(path.join(__dirname, "../../fly.toml"), "utf8");
    const valg = ["OPPLEVAGENT_FORSIDE_V2_ENABLED", "OPPLEVAGENT_FORSIDE_V3_ENABLED", "OPPLEVAGENT_FOR_PRODUSENTER_ENABLED", "OPPLEVAGENT_PROFIL_V2_ENABLED", "OPPLEVAGENT_HANDVERKSFILM_ENABLED", "PRODUSENTLOFTET_ENABLED", "PRODUSENTGUIDER_ENABLED"];
    for (const k of valg) setEnv(k, new RegExp(`^\\s*${k} = '(?:1|true)'`, "m").test(fly) ? "1" : null);
    for (const p of PAGES) {
      setEnv(FLAG, null);
      const { status, body: old } = await ask(p);
      setEnv(FLAG, "1");
      if (status === 404) continue; // The guide, with its own switch off.
      await newOnes(p, old);
    }
    setEnv("PRODUSENTGUIDER_ENABLED", "1");
    ok((await ask("/for-tilbydere")).body.includes('<ul style="margin:0 0 24px 22px;padding:0;list-style:disc">') && /\.pg-links ul\{list-style:none!important/.test(css), "l2: the list of guides brings its own dots, and has one kind");
    for (const k of valg) setEnv(k, before[k] === undefined && !["PRODUSENTLOFTET_ENABLED", "PRODUSENTGUIDER_ENABLED"].includes(k) ? null : "1");

    // ── l3: left as they are ──
    for (const p of PAGES) { const r = await ask(`/en${p}`); ok(`${r.status}\n${r.body}` === before[`/en${p}`], `l3: /en${p} is as it was`); }
    filer.__setBankpaaDirForTesting(path.join(folder, "finnes-ikke"));
    ok((await ask("/kontakt")).body === before["/kontakt"]!.slice(4), "l3: without the packed files the page is as it was");
    filer.__setBankpaaDirForTesting(folder);
    const { medLesekropp } = require("./opplevagent-lesesider") as typeof import("./opplevagent-lesesider");
    const nb = before["/kontakt"]!.slice(4);
    ok(["en", "sv"].every((l) => medLesekropp(nb, "ring", l) === nb) && [undefined, "no"].every((l) => nytt(medLesekropp(nb, "ring", l))), "l3: only the Norwegian addresses");
    ok(innholdAv("<html><head></head><p>uten kropp</p></html>") === null, "l3: a page whose content cannot be told is left alone");

    // ── l4: no more e-mail ──
    const link = `/avmeld/${token("experiences")}`;
    const q = await ask(link);
    ok(q.status === 200 && nytt(q.body) && /<form method="post" action=""><button type="submit">/.test(q.body) && /<meta name="robots" content="noindex,nofollow">/.test(q.body), "l4: the question is asked in the new look, and the form sends to the same address", q.body.slice(0, 300));
    const wrong = await ask("/avmeld/feil");
    ok(wrong.status === 400 && nytt(wrong.body), "l4: so is a link that is wrong");
    ok(!nytt((await ask(link, { host: "rettfrabonden.com" })).body), "l4: at another address, where the files do not answer, it keeps the old look");
    ok(!nytt((await ask(`/avmeld/${token("rfb")}`)).body), "l4: Rett fra Bonden's own page does not get ours");
    ok(!nytt((await ask(link, { host: "www.opplevagent.no" })).body), "l4: and at www, where the files are a redirect to another address, it keeps the old look");
    const done = await ask(link, { post: true });
    ok(done.status === 200 && nytt(done.body) && done.body.includes("Du er avmeldt"), "l4: and the answer", [done.status, done.body.slice(-300)]);

    // ── l5: the classes ──
    // Names the scripts and tests look for, or that carry nothing to draw.
    const PLAIN = new Set(["container", "pg-links", "pg-guide", "pg-faq", "pg-about", "ft-section", "ft-veier-inn", "cf-turnstile", "co-sec", "main-content", "head", "ft-hero", "pl-topp", "gom-sec", "gom-examples", "ft-cta"]);
    const undrawn = [...drawn].filter((c) => !PLAIN.has(c) && !css.includes(`.${c}`));
    ok(drawn.size > 25 && undrawn.length === 0, "l5: every class of the content is drawn", undrawn);

    // ── l7: the preview ──
    setEnv(FLAG, null);
    setEnv("RFB_FORHANDSVISNING_KEY", "bare-for-testen-0123456789abcdef");
    const { cookie } = await ask("/forhandsvisning/bare-for-testen-0123456789abcdef");
    for (const p of [...PAGES, link]) ok(nytt((await ask(p, { cookie })).body) && !nytt((await ask(p)).body), `l7: ${p.startsWith("/avmeld") ? "/avmeld/…" : p}: the preview shows it to one browser`);
    ok(!nytt((await ask("/en/kontakt", { cookie })).body), "l7: not the English one");

    // ── l6 ──
    // Their pages link to each other: with one of them off, a visitor goes from the new look to the old and back.
    const three = [FLAG, "OPPLEVAGENT_ENKLE_SIDER_V2_ENABLED", "OPPLEVAGENT_TYPESIDER_V2_ENABLED"].map((k) => new RegExp(`^\\s*${k} = '(?:1|true)'`, "m").test(fly));
    ok(three.every((x) => x === three[0]), "l6: the switches for the old pages are on or off together in fly.toml", three);
  } catch (err) {
    ok(false, "the tests threw", (err as Error).stack);
  } finally {
    console.log = prevLog;
    if (server) await new Promise<void>((r) => server!.close(() => r()));
    filer?.__setBankpaaDirForTesting(null);
    fs.rmSync(folder, { recursive: true, force: true });
    dbFactory?.__resetDbFactoryForTesting();
    for (const k of ENV_KEYS) setEnv(k, prevEnv[k] ?? null);
    forget();
    for (const [k, m] of loaded) require.cache[k] = m;
  }
  return { passed, failed, failures };
}

if (require.main === module) {
  runOpplevagentLesesiderTests({ log: true }).then((r) => {
    console.log(`\nopplevagent-lesesider: ${r.passed} passed, ${r.failed} failed`);
    process.exit(r.failed ? 1 : 0);
  });
}
