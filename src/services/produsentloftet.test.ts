/**
 * produsentloftet.test.ts — «Produsentløftet», slice P1 (A2A dev-request
 * 2026-12-15-produsentloftet-p1-loftet-og-tekstene).
 *
 *   f-*  the flag, and the approved texts (the promise T1 and the two
 *        greetings T2, each held to the checksum of the wording Daniel
 *        approved).
 *   x-*  the texts: no promise of a placement, no word from rule 7.
 *   b-*  the profile banner (T3/T4): the variant without a number, the
 *        variant with the profile's own number filled in by the page's
 *        statistics script (run here against a fake element), the button's
 *        `ref=profilbanner`.
 *   k-*  the click counter: nothing while the flag is off, only ordinary
 *        browsers, only profiles that exist; the weekly report.
 *   p-*  «For produsenter»: off = as before; on = T6 at the top with the
 *        price visible outside any <details>, the price answer, the link to
 *        «Slik rangerer vi», the greeting, and no word from rule 7.
 *   o-*  «Om oss» (Rett fra Bonden): the greeting and the two wording changes.
 *   t-*  «For tilbydere» (Opplevagent), both page variants.
 *   w-*  wiring read from the source: the banner on both profile pages, the
 *        click counting, the table.
 *
 * Pure renders take an explicit env. The route blocks set process.env and
 * restore it in `finally`; the click counter uses its own :memory: database.
 * Standalone: npx tsx src/services/produsentloftet.test.ts — wired into
 * tests/test.ts.
 */

import crypto from "crypto";
import fs from "fs";
import path from "path";
import vm from "vm";
import Database from "better-sqlite3";

export interface TestSummary {
  passed: number;
  failed: number;
  failures: string[];
}

const FLAG = "PRODUSENTLOFTET_ENABLED";
const PAGE_FLAG = "FOR_PRODUSENTER_PAGE_ENABLED";
const FAQ_FLAG = "FOR_TILBYDERE_FAQ_ENABLED";
const ON = { [FLAG]: "1" } as NodeJS.ProcessEnv;
const OFF = {} as NodeJS.ProcessEnv;
const BROWSER_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";
const BOT_UA = "Mozilla/5.0 (compatible; GPTBot/1.2; +https://openai.com/gptbot)";

/** Rule 7: words that are not used on pages producers or buyers read. */
const RULE_7 = /\bMCP\b|\bA2A\b|protokoll|protocol|agent-kort|agentkort|agent card/i;
/** Rule 6: never a promise of a placement or of sales. */
const PLACEMENT_PROMISE = /øverst|garanter|guarantee|first place|førsteplass|flere kunder|more customers|mer salg|more sales/i;

function read(rel: string): string {
  return fs.readFileSync(path.join(__dirname, "..", rel), "utf8").replace(/\r\n/g, "\n");
}

function visibleText(html: string): string {
  return html.replace(/<script[\s\S]*?<\/script>/g, " ").replace(/<style[\s\S]*?<\/style>/g, " ").replace(/<[^>]+>/g, " ");
}

function mainOf(html: string): string {
  return (html.match(/<main[\s\S]*<\/main>/) || [""])[0];
}

function count(hay: string, needle: string): number {
  return hay.split(needle).length - 1;
}

function invokeGet(router: any, routePath: string, lang: "no" | "en" = "no"): { found: boolean; status: number; body: string; nextCalled: boolean } {
  const layer = (router.stack as any[]).find((l: any) => l.route && l.route.methods?.get &&
    (Array.isArray(l.route.path) ? l.route.path.includes(routePath) : l.route.path === routePath));
  if (!layer) return { found: false, status: 0, body: "", nextCalled: false };
  let status = 200;
  let body = "";
  let nextCalled = false;
  const res: any = {
    status(c: number) { status = c; return this; }, send(b: unknown) { body = String(b); return this; },
    setHeader() { return this; }, header() { return this; }, redirect() { return this; },
  };
  const req: any = { lang, path: routePath, params: {}, query: {}, headers: {}, get() { return undefined; } };
  layer.route.stack[layer.route.stack.length - 1].handle(req, res, () => { nextCalled = true; });
  return { found: true, status, body, nextCalled };
}

/** As withMemoryVerticalDb() in tests/test.ts: «For tilbydere» reads the site's counters while the flag is on. */
function withMemoryExperiencesDb<T>(fn: () => T): T {
  const prev = process.env.EXPERIENCES_DB_PATH;
  process.env.EXPERIENCES_DB_PATH = ":memory:";
  const dbFactory = require("../database/db-factory") as typeof import("../database/db-factory");
  dbFactory.__resetDbFactoryForTesting();
  try {
    return fn();
  } finally {
    if (prev === undefined) delete process.env.EXPERIENCES_DB_PATH; else process.env.EXPERIENCES_DB_PATH = prev;
    dbFactory.__resetDbFactoryForTesting();
  }
}

export async function runProdusentloftetTests(opts: { log?: boolean } = {}): Promise<TestSummary> {
  let passed = 0;
  let failed = 0;
  const failures: string[] = [];
  const log = opts.log !== false;
  const ok = (cond: boolean, name: string) => {
    if (cond) { passed++; if (log) console.info(`  ✓ ${name}`); }
    else { failed++; failures.push(name); if (log) console.info(`  ✗ ${name}`); }
  };

  const saved: Record<string, string | undefined> = {};
  for (const k of [FLAG, PAGE_FLAG, FAQ_FLAG]) saved[k] = process.env[k];
  try {
    const pl = require("./produsentloftet") as typeof import("./produsentloftet");
    const clicks = require("./claim-banner-clicks") as typeof import("./claim-banner-clicks");

    // ── f: the flag and the two choices ──────────────────────────────────
    for (const v of ["", "0", "false", "yes", "on", "2"]) ok(!pl.isProdusentloftetEnabled({ [FLAG]: v } as any), `f-00: flag value «${v}» = off`);
    ok(!pl.isProdusentloftetEnabled(OFF), "f-01: flag unset = off");
    for (const v of ["1", "true", "TRUE", " true "]) ok(pl.isProdusentloftetEnabled({ [FLAG]: v } as any), `f-02: flag value «${v}» = on`);
    const sha256 = (text: string) => crypto.createHash("sha256").update(text, "utf8").digest("hex");
    // The texts Daniel has approved word for word (A2A marketing-drafts/2026-12-15-produsentloftet-tekstutkast.md gives these sums).
    ok(Buffer.byteLength(pl.loftetText("no"), "utf8") === 142 && sha256(pl.loftetText("no")) === "a3674aa485c102c3efb4a709548f4fec453039ede44e0e391d44a647eb7beb16",
      "f-03: T1 is the sentence Daniel approved on 2026-12-15 (sha256)");
    ok(pl.loftetText("no") === pl.LOFTET_T1.no && pl.loftetText("en") === pl.LOFTET_T1.en && Object.keys(pl.LOFTET_T1).sort().join() === "en,no" && !/betaler mest/.test(JSON.stringify(pl.LOFTET_T1)),
      "f-04: one promise per language; the variant that was not chosen is gone");
    const hilsenRfb = pl.loftetGreeting("rfb", "no");
    const hilsenRfbText = [hilsenRfb.heading, "", hilsenRfb.paragraphs[0], "", hilsenRfb.paragraphs[1], "", hilsenRfb.signature].join("\n");
    ok(Buffer.byteLength(hilsenRfbText, "utf8") === 429 && sha256(hilsenRfbText) === "7e3b8db23dc4105acc2ac607a85ebf6a6741f4825cda4e36d37cb7e486a1c107",
      "f-05: T2 for Rett fra Bonden is the text Daniel approved on 2026-12-15, signature included (sha256)");
    ok(pl.loftetSignature("rfb") === "Daniel, Rett fra Bonden" && pl.loftetSignature("opplevagent") === "Daniel, Opplevagent", "f-06: the two signatures");
    const hilsenOa = pl.loftetGreeting("opplevagent", "no");
    const hilsenOaText = [hilsenOa.heading, "", hilsenOa.paragraphs[0], "", hilsenOa.paragraphs[1], "", hilsenOa.signature].join("\n");
    ok(Buffer.byteLength(hilsenOaText, "utf8") === 499 && sha256(hilsenOaText) === "66cf36821d0f6307557441c22bb7e31c9bf282e35801fe640780899fcab67a79",
      "f-07: T2 for Opplevagent is the text Daniel approved on 2026-12-15, signature included (sha256)");
    // The wording Daniel approved on 2026-12-18 («Godkjenn som anbefalt»; A2A
    // marketing-drafts/2026-12-18-produsentloftet-godkjente-tekster.json holds these checksums).
    const hilsenRfbEn = pl.loftetGreeting("rfb", "en");
    const hilsenRfbEnText = [hilsenRfbEn.heading, "", hilsenRfbEn.paragraphs[0], "", hilsenRfbEn.paragraphs[1], "", hilsenRfbEn.signature].join("\n");
    ok(Buffer.byteLength(hilsenRfbEnText, "utf8") === 451 && sha256(hilsenRfbEnText) === "2fae58fff374de65a42c74d99e48f275493f57447bc4a540c9347fbe5c0d2417",
      "f-07c: the English greeting for Rett fra Bonden is the text approved on 2026-12-18 (P1-08, sha256)");
    const prisOa = [pl.OPPLEVAGENT_PRICE_ANSWER_WITH_LOFTET.loftet, "", pl.OPPLEVAGENT_PRICE_ANSWER_WITH_LOFTET.price, "", "Opplevagent tar ikke imot betaling fra gjestene. Et besøk betales hos deg."].join("\n");
    ok(Buffer.byteLength(prisOa, "utf8") === 365 && sha256(prisOa) === "4d932551914a4b61a8ce713a138363a4e236a8b928fbd167cbcd2174546c4737",
      "f-07d: Opplevagent's answer to «Hva koster det?» with the promise on is the text approved on 2026-12-18 (P1-39, sha256)");
    ok(pl.OPPLEVAGENT_PRICE_ANSWER_WITH_LOFTET.loftet === pl.loftetText("no").replace("det kunden spør om", "det gjesten spør om")
      && pl.OPPLEVAGENT_PRICE_ANSWER_WITH_LOFTET.price === (require("../owner-features/price-message") as typeof import("../owner-features/price-message")).OPPLEVAGENT_PRICE_MESSAGE.replace(/^Det koster ingenting i dag\./, "Besøk koster ingenting i dag."),
      "f-07e: …and it is the promise with «gjesten» and the price message with «Besøk» first, nothing else changed");
    ok(JSON.stringify([pl.loftetTopText("rfb", "no").steps[0].text, pl.loftetTopText("rfb", "no").steps[1].text]) === JSON.stringify(["Mange står oppført allerede, uten å ha gjort noe selv.", "Ta over profilen på et par minutter. Da bestemmer du hva som står der: varer, åpningstider og kontaktinfo."]),
      "f-07f: the first two steps at the top of «For produsenter» (P1-01)");
    ok(JSON.stringify([pl.loftetTopText("rfb", "en").steps[0].text, pl.loftetTopText("rfb", "en").steps[1].text]) === JSON.stringify(["Many are listed already, without having done anything themselves.", "Take over the profile in a couple of minutes. Then you decide what it says: products, opening hours and contact details."]),
      "f-07g: …and in English (P1-05)");
    ok(JSON.stringify([pl.loftetTopText("opplevagent", "no").steps[0].text, pl.loftetTopText("opplevagent", "no").steps[1].text]) === JSON.stringify(["Mange bryggerier, siderier og gårdsutsalg står oppført allerede, uten å ha gjort noe selv.", "Ta over profilen på et par minutter. Da er det du som skriver om stedet, besøket og åpningstidene."]),
      "f-07h: the first two steps at the top of «For tilbydere» (P1-36; the second as approved on 2026-12-26)");
    ok(!/PRODUSENTLOFTET_VARIANT|PRODUSENTLOFTET_SIGNATUR/.test(read("services/produsentloftet.ts") + read("../testmiljo.env")),
      "f-07b: no environment variable can change an approved text");
    ok(pl.rfbPriceAnswer("no").startsWith(pl.LOFTET_T1.no) && pl.rfbPriceAnswer("no").includes("minst 30 dager før") && pl.rfbPriceAnswer("no").includes("bare hvis du godtar den")
      && !pl.rfbPriceAnswer("no").includes("Det koster ingenting i dag"), "f-08: the price answer: the promise first, the 30-day reservation for orders kept");
    ok(pl.rfbPriceAnswer("en").startsWith(pl.LOFTET_T1.en) && pl.rfbPriceAnswer("en").includes("at least 30 days in advance"), "f-09: the price answer in English");

    // ── x: the texts ─────────────────────────────────────────────────────
    const allTexts: string[] = [];
    for (const lang of ["no", "en"] as const) {
      allTexts.push(pl.LOFTET_T1[lang], pl.rfbPriceAnswer(lang));
      for (const brand of ["rfb", "opplevagent"] as const) {
        const g = pl.loftetGreeting(brand, lang);
        const t = pl.loftetTopText(brand, lang);
        allTexts.push(g.heading, ...g.paragraphs, t.lead, t.body, t.price, t.checkButton, t.loginButton, t.statsTemplate, ...t.steps.flatMap((s) => [s.title, s.text]));
      }
      const b = pl.claimBannerText(lang, "Gården");
      allTexts.push(b.plain, b.countTemplate, b.body, b.button);
    }
    const r7 = allTexts.find((t) => RULE_7.test(t));
    ok(!r7, `x-00: no text uses a word from rule 7${r7 ? ` («${r7}»)` : ""}`);
    const promise = allTexts.find((t) => PLACEMENT_PROMISE.test(t));
    ok(!promise, `x-01: no text promises a placement or sales${promise ? ` («${promise}»)` : ""}`);
    ok(allTexts.every((t) => !/\d{2,}/.test(t.replace("30", "").replace("{n}", ""))), "x-02: no count is written into a text (numbers are read live)");
    ok(!allTexts.some((t) => /anbefalt|recommended|\bvist\b|\bshown\b/i.test(t)), "x-03: «hentet», never «anbefalt» or «vist»");
    ok(pl.loftetTopText("rfb", "no").price === "Pris: 0 kr. Ingen binding." && pl.loftetTopText("opplevagent", "no").price === "Pris: 0 kr. Ingen binding.", "x-04: the price line");
    ok(pl.fillLoftetStats(pl.loftetTopText("rfb", "no"), 30637, "30 637", "siden 26. okt. 2026") === "Siden 26. okt. 2026 har AI-assistenter hentet produsentene våre 30 637 ganger.", "x-05: the count line, as in the draft");
    ok(pl.fillLoftetStats(pl.loftetTopText("rfb", "no"), 1, "1", "siste 12 måneder") === "De siste 12 månedene har AI-assistenter hentet produsentene våre 1 gang.", "x-06: the count line: 1 is singular");
    const gh = pl.loftetGreetingHtml("rfb", "no", "h-1");
    ok(gh.includes('data-loftet="hilsen"') && gh.includes('aria-labelledby="h-1"') && gh.includes('<h2 id="h-1">Hvorfor er dette gratis?</h2>') && gh.includes('<p class="pl-hilsen-sign">Daniel, Rett fra Bonden</p>')
      && (gh.match(/<p[ >]/g) || []).length === 3, "x-07: the greeting block: heading, two paragraphs and the signature");
    ok(pl.loftetGreeting("opplevagent", "no").paragraphs[0].includes("lokale opplevelser og besøk hos produsenter") && pl.loftetGreeting("opplevagent", "no").paragraphs[1].includes("stedet ditt"), "x-08: Opplevagent's greeting has its three substitutions");

    // ── b: the profile banner ────────────────────────────────────────────
    const tx = pl.claimBannerText("no", "Testgården");
    ok(tx.plain === "Kunder og AI-assistenter finner Testgården her." && tx.body === "Ta over profilen gratis, og bestem selv hva de får vite." && tx.button === "Ta over profilen", "b-00: T3 without a number, word for word");
    ok(pl.fillClaimBannerCount(tx, 12, "12", "siden 26. okt. 2026") === "AI-assistenter har hentet Testgården 12 ganger siden 26. okt. 2026.", "b-01: T3 with a number, word for word");
    ok(pl.fillClaimBannerCount(tx, 1, "1", "siden 26. okt. 2026") === "AI-assistenter har hentet Testgården 1 gang siden 26. okt. 2026.", "b-02: 1 is singular");
    ok(pl.claimBannerPeriod("en", "last 12 months") === "in the last 12 months" && pl.claimBannerPeriod("en", "since 26 Oct 2026") === "since 26 Oct 2026" && pl.claimBannerPeriod("no", "siste 12 måneder") === "de siste 12 månedene" && pl.claimBannerPeriod("no", "siden 26. okt. 2026") === "siden 26. okt. 2026", "b-03: the period wording inside a sentence");
    ok(pl.fillClaimBannerCount(tx, 12, "12", pl.claimBannerPeriod("no", "siste 12 måneder")) === "AI-assistenter har hentet Testgården 12 ganger de siste 12 månedene.", "b-03b: after a year: «de siste 12 månedene»");
    ok(pl.fillLoftetStats(pl.loftetTopText("rfb", "no"), 5, "5", "siste 12 måneder") === "De siste 12 månedene har AI-assistenter hentet produsentene våre 5 ganger."
      && pl.fillLoftetStats(pl.loftetTopText("rfb", "en"), 5, "5", "last 12 months") === "In the last 12 months, AI assistants have fetched our producers 5 times.", "b-03c: the count line on «For produsenter» after a year, NO and EN");
    const strip = (s: string) => s.replace(/\u2060/g, "");
    for (const odd of ["Gård {n}", "{ganger} & {periode}", "{n}{n} {ganger}"]) {
      const filled = pl.fillClaimBannerCount(pl.claimBannerText("no", odd), 3, "3", "siden 1. jan. 2026");
      ok(strip(filled) === `AI-assistenter har hentet ${odd} 3 ganger siden 1. jan. 2026.`, `b-05: a name that spells a placeholder («${odd}») is printed as it is`);
    }
    ok(pl.claimBannerText("no", "Vanlig Gård").countTemplate === "AI-assistenter har hentet Vanlig Gård {n} {ganger} {periode}." && !pl.claimBannerText("no", "Gård {x}").countTemplate.includes("\u2060"), "b-06: every other name is untouched");
    ok(pl.fillClaimBannerCount(pl.claimBannerText("no", "A$&B"), 2, "2", "p") === "AI-assistenter har hentet A$&B 2 ganger p.", "b-04: a name with «$&» is left alone");

    const { loadConfigsAtBoot } = require("../config/vertical-config") as typeof import("../config/vertical-config");
    try { loadConfigsAtBoot(); } catch { /* already loaded by another suite */ }
    const seo = require("../routes/seo") as any;
    const banner = seo.rfbClaimBannerLoftetHtml("agent-1", "Gård <Øst> & \"Vest\"", "no", true) as string;
    ok(banner.includes('<div class="claim-hero" data-loftet="banner">') && banner.includes("Kunder og AI-assistenter finner Gård &lt;Øst&gt; &amp; &quot;Vest&quot; her.") && !banner.includes("<Øst>"), "b-10: RFB banner: the plain headline, name escaped");
    ok(banner.includes('data-claim-banner-count="AI-assistenter har hentet Gård &lt;Øst&gt; &amp; &quot;Vest&quot; {n} {ganger} {periode}."') && banner.includes('data-claim-banner-one="gang"') && banner.includes('data-claim-banner-many="ganger"'), "b-11: with public counts: the number template is carried as attributes");
    ok(banner.includes('<a href="/selger?agent=agent-1&amp;ref=profilbanner" class="claim-hero-btn">Ta over profilen</a>'), "b-12: the button: «Ta over profilen», with ref=profilbanner");
    const bannerHidden = seo.rfbClaimBannerLoftetHtml("agent-1", "Gården", "no", false) as string;
    ok(!bannerHidden.includes("data-claim-banner-count") && bannerHidden.includes("Kunder og AI-assistenter finner Gården her."), "b-13: without public counts: no number template, the plain headline");
    const bannerEn = seo.rfbClaimBannerLoftetHtml("agent-1", "The Farm", "en", true) as string;
    ok(bannerEn.includes("Customers and AI assistants find The Farm here.") && bannerEn.includes(">Take over the profile</a>"), "b-14: English banner");
    ok(seo.rfbClaimBannerCountJs("no", OFF) === "" && seo.rfbClaimBannerCountJs("en", OFF) === "", "b-15: flag off: no script lines (the page is byte-identical)");

    // The gårdssalg card (Opplevagent), from the count its own tile shows.
    const oaSeo = require("../routes/experiences-seo") as any;
    const card = oaSeo.gardssalgClaimBannerLoftetCard("Bryggeri <Nord> & \"Sør\"", "bryggeri-nord", "no", { total: 1234, period: "siden 26. okt. 2026" }) as string;
    ok(card.includes(`<h2>AI-assistenter har hentet Bryggeri &lt;Nord&gt; &amp; &quot;Sør&quot; ${(1234).toLocaleString("nb")} ganger siden 26. okt. 2026.</h2>`) && !card.includes("<Nord>"),
      "b-16: gårdssalg card: the tile's own number and period, name escaped");
    ok(card.includes('data-loftet="banner"') && card.includes('href="/kategori/gardssalg/eier/bryggeri-nord?ref=profilbanner"') && card.includes(">Ta over profilen</a>") && card.includes("Ta over profilen gratis, og bestem selv hva de får vite."),
      "b-17: gårdssalg card: the line under, and the button with ref=profilbanner");
    const cardPlain = oaSeo.gardssalgClaimBannerLoftetCard("Gården", "garden", "no", null) as string;
    ok(cardPlain.includes("<h2>Kunder og AI-assistenter finner Gården her.</h2>") && !/\d/.test(cardPlain.match(/<h2>([^<]*)<\/h2>/)![1]), "b-18: gårdssalg card without a number: the plain headline");
    ok((oaSeo.gardssalgClaimBannerLoftetCard("Gården", "garden", "no", { total: 1, period: "siste 12 måneder" }) as string).includes("<h2>AI-assistenter har hentet Gården 1 gang de siste 12 månedene.</h2>"), "b-19: gårdssalg card: 1 is singular, and the rolling year reads «de siste 12 månedene»");
    ok((oaSeo.gardssalgClaimBannerLoftetCard("The Farm", "farm", "en", { total: 7, period: "last 12 months" }) as string).includes("<h2>AI assistants have fetched The Farm 7 times in the last 12 months.</h2>"), "b-19b: gårdssalg card, English");

    // The script lines, run with the values the tile gets.
    const runBannerJs = (lang: "no" | "en", html: string, value: number, label: string | undefined, fmtLocale: string): string => {
      const attr = (n: string) => {
        const m = html.match(new RegExp(`${n}="([^"]*)"`));
        return m ? m[1].replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&") : null;
      };
      const el = html.includes("data-claim-banner-count") ? { textContent: "PLAIN", getAttribute: attr } : null;
      const ctx = {
        document: { querySelector: (sel: string) => (sel === "[data-claim-banner-count]" ? el : null) },
        d: { value }, lb: { aiDeliveries: label }, fmt: (n: number) => n.toLocaleString(fmtLocale),
      };
      vm.runInNewContext(seo.rfbClaimBannerCountJs(lang, ON), ctx);
      return el ? el.textContent : "NO-ELEMENT";
    };
    ok(runBannerJs("no", banner, 1234, "siden 26. okt. 2026", "nb-NO")
      === pl.fillClaimBannerCount(pl.claimBannerText("no", "Gård <Øst> & \"Vest\""), 1234, (1234).toLocaleString("nb-NO"), "siden 26. okt. 2026"),
      "b-20: the script writes the same sentence as the server-side fill (name, number, period)");
    ok(runBannerJs("no", banner, 1, "siden 26. okt. 2026", "nb-NO").includes(" 1 gang siden 26. okt. 2026."), "b-21: script: 1 is singular");
    ok(runBannerJs("no", banner, 0, "siden 26. okt. 2026", "nb-NO") === "PLAIN", "b-22: script: no AI hit = the headline is left as it is");
    ok(runBannerJs("no", banner, 5, undefined, "nb-NO") === "PLAIN", "b-23: script: no period label (counts withheld) = the headline is left as it is");
    ok(runBannerJs("no", bannerHidden, 5, "siden 26. okt. 2026", "nb-NO") === "NO-ELEMENT", "b-24: script: without the template attribute nothing is touched");
    ok(runBannerJs("en", bannerEn, 7, "last 12 months", "en-GB") === "AI assistants have fetched The Farm 7 times in the last 12 months.", "b-25: script, English: «in the last 12 months»");
    ok(runBannerJs("no", banner, 12, "siste 12 måneder", "nb-NO")
      === pl.fillClaimBannerCount(pl.claimBannerText("no", "Gård <Øst> & \"Vest\""), 12, "12", pl.claimBannerPeriod("no", "siste 12 måneder")), "b-27: script and server agree on «de siste 12 månedene»");
    const oddBanner = seo.rfbClaimBannerLoftetHtml("agent-1", "Gård {n}", "no", true) as string;
    ok(runBannerJs("no", oddBanner, 4, "siden 26. okt. 2026", "nb-NO").replace(/\u2060/g, "") === "AI-assistenter har hentet Gård {n} 4 ganger siden 26. okt. 2026.", "b-28: script: a name that spells a placeholder is printed as it is");
    ok(runBannerJs("en", bannerEn, 7, "last 12 months", "en-GB")
      === pl.fillClaimBannerCount(pl.claimBannerText("en", "The Farm"), 7, "7", pl.claimBannerPeriod("en", "last 12 months")), "b-26: script and server agree in English");

    // ── k: the click counter ─────────────────────────────────────────────
    ok(!clicks.isClaimBannerClick("profilbanner", BROWSER_UA, OFF), "k-00: flag off: never a click to count");
    ok(clicks.isClaimBannerClick("profilbanner", BROWSER_UA, ON), "k-01: flag on, ref=profilbanner, a browser: counted");
    ok(!clicks.isClaimBannerClick("epost", BROWSER_UA, ON) && !clicks.isClaimBannerClick(undefined, BROWSER_UA, ON) && !clicks.isClaimBannerClick(["profilbanner"], BROWSER_UA, ON), "k-02: another ref, no ref or a repeated ref: not counted");
    ok(!clicks.isClaimBannerClick("profilbanner", BOT_UA, ON) && !clicks.isClaimBannerClick("profilbanner", "", ON) && !clicks.isClaimBannerClick("profilbanner", undefined, ON), "k-03: a crawler or no User-Agent: not counted");
    ok(clicks.weekStartOf("2026-12-15") === "2026-12-14" && clicks.weekStartOf("2026-12-14 08:00:00") === "2026-12-14" && clicks.weekStartOf("2026-12-20T23:59:59Z") === "2026-12-14"
      && clicks.weekStartOf("2026-12-21") === "2026-12-21" && clicks.weekStartOf("nonsense") === "", "k-04: weekStartOf: Monday (UTC) of the week");

    const db = new Database(":memory:");
    try {
      db.exec(`CREATE TABLE agents (id TEXT PRIMARY KEY);
        CREATE TABLE agent_claims (id INTEGER PRIMARY KEY, agent_id TEXT, status TEXT, source TEXT, created_at TEXT, verified_at TEXT);
        INSERT INTO agents (id) VALUES ('a1'), ('a2');`);
      clicks.ensureClaimBannerClicksSchema(db);
      clicks.ensureClaimBannerClicksSchema(db);
      const cols = (db.prepare("PRAGMA table_info(claim_banner_clicks)").all() as Array<{ name: string }>).map((c) => c.name).sort().join(",");
      ok(cols === "clicks,day,profile_id,site", "k-10: the table holds day, site, profile and a count, nothing else");
      const now = Date.parse("2026-12-16T12:00:00Z"); // a Wednesday; the week starts 2026-12-14
      clicks.recordClaimBannerClick(db, "rfb", "a1", now);
      clicks.recordClaimBannerClick(db, "rfb", "a1", now);
      clicks.recordClaimBannerClick(db, "rfb", "a2", now - 2 * 86_400_000);
      clicks.recordClaimBannerClick(db, "experiences", "p9", now - 8 * 86_400_000);
      clicks.recordClaimBannerClick(db, "rfb", "", now);
      clicks.recordClaimBannerClick(db, "rfb", "x".repeat(81), now);
      const rows = db.prepare("SELECT day, site, profile_id, clicks FROM claim_banner_clicks ORDER BY day, profile_id").all() as any[];
      ok(JSON.stringify(rows) === JSON.stringify([
        { day: "2026-12-08", site: "experiences", profile_id: "p9", clicks: 1 },
        { day: "2026-12-14", site: "rfb", profile_id: "a2", clicks: 1 },
        { day: "2026-12-16", site: "rfb", profile_id: "a1", clicks: 2 },
      ]), "k-11: one row per day, site and profile; the count goes up; empty and over-long ids are dropped");

      db.exec(`INSERT INTO agent_claims (agent_id, status, source, created_at, verified_at) VALUES
        ('a1', 'verified', 'profilbanner', '2026-12-15 10:00:00', '2026-12-15 10:05:00'),
        ('a1', 'pending',  'profilbanner', '2026-12-15 11:00:00', NULL),
        ('a2', 'pending',  'profilbanner', '2026-12-09 09:00:00', NULL),
        ('a2', 'verified', 'organic',      '2026-12-15 09:00:00', '2026-12-15 09:10:00');`);
      const report = clicks.claimBannerWeeklyReport(db, 3, now);
      ok(JSON.stringify(report) === JSON.stringify([
        { week_start: "2026-12-14", clicks_rfb: 3, clicks_opplevagent: 0, claims_started: 1, claims_verified: 1 },
        { week_start: "2026-12-07", clicks_rfb: 0, clicks_opplevagent: 1, claims_started: 1, claims_verified: 0 },
        { week_start: "2026-11-30", clicks_rfb: 0, clicks_opplevagent: 0, claims_started: 0, claims_verified: 0 },
      ]), "k-12: the weekly report: clicks per site, claims from the banner per profile, newest week first; other sources are left out");
      ok(clicks.claimBannerWeeklyReport(db, 0, now).length === 8 && clicks.claimBannerWeeklyReport(db, 999, now).length === 52, "k-13: the number of weeks is 8 by default and at most 52");

      // The middleware on /selger.
      const before = () => (db.prepare("SELECT COALESCE(SUM(clicks), 0) AS n FROM claim_banner_clicks").get() as { n: number }).n;
      const call = (env: NodeJS.ProcessEnv, query: Record<string, unknown>, ua: string | undefined, getDb: () => any = () => db): boolean => {
        let nexted = false;
        clicks.claimBannerClickMiddleware(getDb, env)({ query, headers: { "user-agent": ua } } as any, {} as any, () => { nexted = true; });
        return nexted;
      };
      let n = before();
      ok(call(OFF, { agent: "a1", ref: "profilbanner" }, BROWSER_UA) && before() === n, "k-20: middleware, flag off: next(), nothing written");
      ok(call(ON, { agent: "a1", ref: "profilbanner" }, BROWSER_UA) && before() === n + 1, "k-21: middleware, flag on: next(), one click");
      n = before();
      ok(call(ON, { agent: "nope", ref: "profilbanner" }, BROWSER_UA) && before() === n, "k-22: a profile that does not exist is not counted");
      ok(call(ON, { agent: "a1", ref: "profilbanner" }, BOT_UA) && before() === n, "k-23: a crawler is not counted");
      ok(call(ON, { agent: "a1" }, BROWSER_UA) && call(ON, { ref: "profilbanner" }, BROWSER_UA) && call(ON, { agent: ["a1", "a2"], ref: "profilbanner" }, BROWSER_UA) && before() === n, "k-24: without ref, without agent, or with a repeated agent: not counted");
      ok(call(ON, { agent: "a1", ref: "profilbanner" }, BROWSER_UA, () => { throw new Error("db down"); }), "k-25: a failing database never stops the page: next() is still called");
    } finally {
      db.close();
    }

    // ── p: «For produsenter» ─────────────────────────────────────────────
    const fp = require("../routes/rfb-for-produsenter") as typeof import("../routes/rfb-for-produsenter");
    const facts = fp.currentForProdusenterFacts();
    const url = (lang: "no" | "en") => `https://x${lang === "en" ? "/en" : ""}/for-produsenter`;
    const stats = { count: 30637, countText: "30 637", period: "siden 26. okt. 2026" };
    for (const lang of ["no", "en"] as const) {
      const off = fp.renderForProdusenterPage(lang, url(lang), facts, { env: OFF });
      const offWithStats = fp.renderForProdusenterPage(lang, url(lang), facts, { env: OFF, loftetStats: stats });
      ok(JSON.stringify(off) === JSON.stringify(offWithStats), `p-00 ${lang}: flag off: the count is not used`);
      ok(!off.content.includes("data-loftet") && !off.content.includes("fp-loftet") && !off.content.includes("pl-hilsen") && !off.content.includes("slik-rangerer-vi"), `p-01 ${lang}: flag off: nothing of the promise on the page`);
      ok(off.content.startsWith('\n  <section class="fp-hero">\n    <h1>') && JSON.stringify(off.jsonLd).includes(lang === "en" ? "It costs nothing today." : "Det koster ingenting i dag.")
        && JSON.stringify(off.jsonLd).includes(lang === "en" ? "(MCP, A2A and an API)" : "(MCP, A2A og et API)"), `p-02 ${lang}: flag off: the hero and the two answers are as before`);

      const on = fp.renderForProdusenterPage(lang, url(lang), facts, { env: ON, loftetStats: stats });
      const top = pl.loftetTopText("rfb", lang);
      const c = on.content;
      ok(c.startsWith('\n  <section class="fp-hero fp-loftet" data-loftet="topp">') && c.includes(`<h1>${top.lead}</h1>`) && count(c, "<h1") === 1, `p-10 ${lang}: flag on: T6 is the top of the page and holds the one <h1>`);
      ok(top.steps.every((s) => c.includes(`<li><strong>${s.title}</strong> ${s.text}</li>`)), `p-11 ${lang}: the three steps`);
      const priceAt = c.indexOf(`<p class="fp-loftet-price" data-loftet="pris">${top.price}</p>`);
      ok(priceAt > 0 && priceAt < c.indexOf("<details") && priceAt < c.indexOf('class="fp-menu"'), `p-12 ${lang}: the price is visible at the top, before the menu and outside any <details>`);
      ok(c.includes(`<a class="fp-btn fp-btn-primary" href="/selger#findSection">${top.checkButton}</a>`) && c.includes(`<a class="fp-btn" href="/selger#loginBanner">${top.loginButton}</a>`), `p-13 ${lang}: the two buttons`);
      ok(c.includes(`data-loftet="tall">${pl.fillLoftetStats(top, 30637, "30 637", "siden 26. okt. 2026")}</p>`), `p-14 ${lang}: the count line under the buttons`);
      const noStats = fp.renderForProdusenterPage(lang, url(lang), facts, { env: ON });
      const zeroStats = fp.renderForProdusenterPage(lang, url(lang), facts, { env: ON, loftetStats: { count: 0, countText: "0", period: "x" } });
      ok(!noStats.content.includes('data-loftet="tall"') && !zeroStats.content.includes('data-loftet="tall"'), `p-15 ${lang}: no count, or 0: the line is left out`);
      ok(c.includes(`<h2>${lang === "en" ? "How Rett fra Bonden works for producers" : "Slik fungerer Rett fra Bonden for produsenter"}</h2>`) && on.title === off.title && on.description === off.description, `p-16 ${lang}: the page's own heading follows as <h2>; title and description unchanged`);
      const ld = JSON.stringify(on.jsonLd);
      ok(ld.includes(JSON.stringify(pl.rfbPriceAnswer(lang, ON)).slice(1, -1)) && !ld.includes(lang === "en" ? "It costs nothing today." : "Det koster ingenting i dag."), `p-17 ${lang}: the price answer is the promise + the reservation for orders`);
      ok(!ld.includes("MCP") && !ld.includes("A2A"), `p-18 ${lang}: the answer about AI assistants no longer names MCP and A2A`);
      const rank = lang === "en" ? "/en/slik-rangerer-vi" : "/slik-rangerer-vi";
      ok(new RegExp(`<summary>${lang === "en" ? "Can I pay to rank higher\\?" : "Kan jeg betale for å komme høyere opp\\?"}</summary><p>[^<]*</p><p>[^<]*<a href="${rank}">`).test(c), `p-19 ${lang}: the answer about paid placement links to «Slik rangerer vi»`);
      ok(count(c, `href="${rank}"`) === 2 && !ld.includes("slik-rangerer-vi"), `p-20 ${lang}: two links on the page (section and answer); the JSON-LD answer stays plain`);
      const greeting = pl.loftetGreeting("rfb", lang);
      const closingAt = c.indexOf('class="fp-closing"');
      const hilsenAt = c.indexOf('data-loftet="hilsen"');
      ok(hilsenAt > closingAt && closingAt > 0 && c.includes(`<h2 id="fp-h-hilsen">${greeting.heading}</h2>`) && c.includes(`<p class="pl-hilsen-sign">Daniel, Rett fra Bonden</p>`), `p-21 ${lang}: the greeting is at the bottom, signed`);
      const hit = visibleText(c).match(RULE_7);
      ok(!hit, `p-22 ${lang}: no word from rule 7 in the visible text${hit ? ` (found «${hit[0]}»)` : ""}`);
      ok(count(c, "<details") === count(off.content, "<details") && count(c, 'class="fp-sec"') === count(off.content, 'class="fp-sec"'), `p-23 ${lang}: questions and sections are all still there`);
    }
    ok(fp.forProdusenterPageCss(OFF) === fp.FOR_PRODUSENTER_CSS && fp.forProdusenterPageCss(ON) === fp.FOR_PRODUSENTER_CSS + fp.FOR_PRODUSENTER_LOFTET_CSS, "p-30: the CSS for the top is added only while the flag is on");
    ok(!/(?:^|[^-])width:\s*\d{3,}px/.test(fp.FOR_PRODUSENTER_LOFTET_CSS), "p-31: the added CSS has no fixed pixel widths ≥100px (no sideways scroll at 375px)");
    const escQa = fp.renderForProdusenterQa([{ q: "a<b", a: "c&d" }], () => "<p>X</p>");
    ok(escQa.includes("<summary>a&lt;b</summary><p>c&amp;d</p><p>X</p></details>") && fp.renderForProdusenterQa([{ q: "q", a: "a" }]).includes("<p>a</p></details>"), "p-33: renderForProdusenterQa: escaped as before, the extra HTML only when asked for");

    // The route, and the front page's FAQ column that reads the same answers.
    const seoRouter = seo.default;
    process.env[PAGE_FLAG] = "1";
    delete process.env[FLAG];
    const routeOff = invokeGet(seoRouter, "/for-produsenter", "no");
    process.env[FLAG] = "1";
    const routeOn = invokeGet(seoRouter, "/for-produsenter", "no");
    ok(routeOff.status === 200 && !routeOff.body.includes("data-loftet") && !routeOff.body.includes("fp-loftet"), "p-40: route, flag off: as before (no markup and no CSS of the promise)");
    ok(routeOn.status === 200 && routeOn.body.includes('data-loftet="topp"') && routeOn.body.includes(".fp-loftet-price") && routeOn.body.includes("Pris: 0 kr. Ingen binding."), "p-41: route, flag on: T6 and its CSS");

    // ── o: «Om oss» ──────────────────────────────────────────────────────
    delete process.env[FLAG];
    const omOffNo = invokeGet(seoRouter, "/om", "no").body;
    const omOffEn = invokeGet(seoRouter, "/om", "en").body;
    ok(omOffNo.includes("via standardprotokoller som AI-systemer forstår") && omOffNo.includes("Gratis å være med i dag.") && !omOffNo.includes("pl-hilsen"), "o-00: NO, flag off: as before");
    ok(omOffEn.includes("through standard protocols that AI systems understand") && omOffEn.includes("Free to join today.") && !omOffEn.includes("pl-hilsen"), "o-01: EN, flag off: as before");
    process.env[FLAG] = "1";
    const omOnNo = invokeGet(seoRouter, "/om", "no").body;
    const omOnEn = invokeGet(seoRouter, "/om", "en").body;
    ok(omOnNo.includes('<h2 id="om-h-hilsen">Hvorfor er dette gratis?</h2>') && omOnNo.includes("Daniel, Rett fra Bonden") && omOnNo.includes(".pl-hilsen {"), "o-10: NO, flag on: the greeting and its CSS");
    ok(omOnEn.includes('<h2 id="om-h-hilsen">Why is this free?</h2>'), "o-11: EN, flag on: the greeting in English");
    ok(omOnNo.includes("i et format AI-systemer forstår") && omOnNo.includes("Gratis å stå oppført. Drevet av") && omOnEn.includes("in a format AI systems understand") && omOnEn.includes("Free to be listed. Run by"), "o-12: flag on: «gratis å stå oppført» without «i dag», and no «protokoll» (P1-10, P1-12)");
    ok(omOnEn.includes("collects information about local food producers \u2014 products") && !/local matprodusenter/.test(omOnEn.slice(omOnEn.indexOf("What we do")))
      && omOffEn.includes("collects information about local matprodusenter"), "o-12b: flag on: the English «What we do» says «food producers» (P1-11); flag off: as before");
    for (const [name, html] of [["NO", omOnNo], ["EN", omOnEn]] as const) {
      const hit = visibleText(mainOf(html) || html.replace(/<footer[\s\S]*<\/footer>/, "").replace(/<header[\s\S]*?<\/header>/, "")).match(RULE_7);
      ok(!hit, `o-13 ${name}: no word from rule 7 in the page's own text${hit ? ` (found «${hit[0]}»)` : ""}`);
    }

    // ── t: «For tilbydere» (Opplevagent) ─────────────────────────────────
    const oaRouter = (require("../routes/experiences-seo") as any).default;
    const { OPPLEVAGENT_PRICE_MESSAGE } = require("../owner-features/price-message") as typeof import("../owner-features/price-message");
    const topOa = pl.loftetTopText("opplevagent", "no");
    for (const faq of [false, true]) {
      const tag = faq ? "sectioned page" : "old page";
      if (faq) process.env[FAQ_FLAG] = "1"; else delete process.env[FAQ_FLAG];
      delete process.env[FLAG];
      const off = invokeGet(oaRouter, "/for-tilbydere").body;
      process.env[FLAG] = "0";
      ok(invokeGet(oaRouter, "/for-tilbydere").body === off, `t-00 ${tag}: flag «0» is byte-identical to flag unset`);
      ok(!off.includes("data-loftet") && !off.includes("pl-topp") && !off.includes("pl-hilsen") && count(off, "<h1") === 1 && !off.includes("slik-rangerer-vi"), `t-01 ${tag}: flag off: nothing of the promise`);
      process.env[FLAG] = "1";
      const on = withMemoryExperiencesDb(() => invokeGet(oaRouter, "/for-tilbydere").body);
      const m = mainOf(on);
      ok(count(on, "<h1") === 1 && m.includes(`<header class="head pl-topp" data-loftet="topp">\n    <h1>${topOa.lead}</h1>`), `t-10 ${tag}: flag on: T6 holds the one <h1>`);
      ok(m.indexOf('data-loftet="topp"') < m.indexOf('class="head ft-hero"') && /<header class="head ft-hero">\s*<h2>/.test(m), `t-11 ${tag}: T6 is above today's content, whose heading is now <h2>`);
      ok(topOa.steps.every((s) => m.includes(`<li><b>${s.title}</b> ${s.text}</li>`)) && m.includes("Besøk.") && m.includes("Du bekrefter selv."), `t-12 ${tag}: the three steps, the third about visits`);
      const priceAt = m.indexOf(`<p class="pl-topp-price" data-loftet="pris">${topOa.price}</p>`);
      ok(priceAt > 0 && (m.indexOf("<details") < 0 || priceAt < m.indexOf("<details")), `t-13 ${tag}: the price is visible at the top, outside any <details>`);
      ok(m.includes(`<a class="pl-topp-btn" href="/for-tilbydere/finn">${topOa.checkButton}</a>`) && !m.includes(">Logg inn</a></p>"), `t-14 ${tag}: one button, to the search for your own business`);
      ok(!m.includes('data-loftet="tall"'), `t-15 ${tag}: no count line while the site has no «Med i AI-søk» count`);
      ok(m.indexOf('data-loftet="hilsen"') > m.lastIndexOf("</section>", m.indexOf('data-loftet="hilsen"')) && m.includes('<h2 id="ft-hilsen-h">Hvorfor er dette gratis?</h2>') && m.includes('<p class="pl-hilsen-sign">Daniel, Opplevagent</p>'), `t-16 ${tag}: the greeting is at the bottom, signed`);
      ok(on.includes(".pl-topp-price{") && on.includes(".pl-hilsen {"), `t-17 ${tag}: the CSS is on the page`);
      const hit = visibleText(m).match(RULE_7);
      ok(!hit, `t-18 ${tag}: no word from rule 7 in the page's own text${hit ? ` (found «${hit[0]}»)` : ""}`);
      if (faq) {
        ok(m.includes(`<p class="ftf-price" data-loftet="loftet">${pl.OPPLEVAGENT_PRICE_ANSWER_WITH_LOFTET.loftet}</p>\n    <p class="ftf-price" data-price-message="1">${pl.OPPLEVAGENT_PRICE_ANSWER_WITH_LOFTET.price}</p>`)
          && m.includes("<p>Opplevagent tar ikke imot betaling fra gjestene. Et besøk betales hos deg.</p>"), "t-19: «Hva koster det?»: the promise with «gjesten» first, then «Besøk koster ingenting i dag. …», then the sentence about payment (P1-39)");
        ok(off.includes(`<p class="ftf-price" data-price-message="1">${OPPLEVAGENT_PRICE_MESSAGE}</p>`) && !off.includes('data-loftet="loftet"'), "t-19b: flag off: the price message as before, without the promise");
        // The answer that tells the owner which button to press names the button the profile has (part 3 point 6).
        const faqOf = (html: string): string => html.slice(html.indexOf('id="sporsmal"'));
        ok(faqOf(off).includes("Finn profilen din og trykk «Er dette din bedrift?».") && off.includes('"text":"Finn profilen din og trykk «Er dette din bedrift?».'),
          "t-19c: flag off: the answer and its structured data say «Er dette din bedrift?», as before");
        ok(faqOf(on).includes("Finn profilen din og trykk «Ta over profilen». Vi sender en innloggingslenke til e-postadressen som er registrert for bedriften. Klikk lenken, så er profilen din. Det er gratis.")
          && on.includes('"text":"Finn profilen din og trykk «Ta over profilen».') && !on.includes("Er dette din bedrift?"),
          "t-19d: flag on: the answer and its structured data say «Ta over profilen», and «Er dette din bedrift?» is nowhere on the page");
      }
    }

    // ── w: wiring, read from the source ──────────────────────────────────
    const seoSrc = read("routes/seo.ts");
    const oaSrc = read("routes/experiences-seo.ts");
    ok(seoSrc.includes("? isProdusentloftetEnabled() ? rfbClaimBannerLoftetHtml(agent.id, String(agent.name || \"\"), lang, publicCountsOn) : `<div class=\"claim-hero\">"), "w-00: the RFB profile shows the new banner only while the flag is on, with the profile's own public-counts gate");
    ok(seoSrc.includes("const heroClaimHtml = !isClaimed\n      ? isProdusentloftetEnabled() ? rfbClaimBannerLoftetHtml("), "w-00b: a profile with an owner gets no banner (AK1)");
    ok(count(seoSrc, "${rfbClaimBannerCountJs(lang)}") === 1 && seoSrc.includes("var partial = !!(d && d.since && lb.aiDeliveries && lb.aiDeliveriesFrom);${rfbClaimBannerCountJs(lang)}"), "w-01: the number is filled in by the statistics script, right where the tile's value is read");
    ok(oaSrc.includes(": isProdusentloftetEnabled() ? gardssalgClaimBannerLoftetHtml(String(provider.id), String(provider.navn || \"\"), slug, uiLang === \"en\" ? \"en\" : \"no\") : `<div class=\"aside-card\">\n        <h2>Driver du dette stedet?</h2>"), "w-02: the gårdssalg profile shows the new card only while the flag is on");
    ok(oaSrc.includes('aiDeliveriesCountFor("experiences", providerId,') && oaSrc.includes("?ref=${CLAIM_BANNER_REF}"), "w-03: the gårdssalg card reads the tile's own count and carries ref=profilbanner");
    ok(count(oaSrc, "Ta over profilen og aktiver booking") >= 1, "w-04: the sentence about booking at the visit form is kept");
    const tileSrc = read("services/profile-ai-deliveries-tile.ts");
    ok(count(tileSrc, "computeAiDeliveries(getDb(), vertical, profileId, TRAFFIC_YEAR_DAYS,") === 2 && tileSrc.includes("aiDeliveriesYearPeriodLabel(d.countingSince, nowMs, lang)"), "w-05: banner and tile use the same computation and the same period label");
    const claimSrc = read("routes/gardssalg-claim.ts");
    ok(claimSrc.includes('if (isClaimBannerClick(req.query.ref, req.headers["user-agent"])) {\n        recordClaimBannerClick(getMainDb(), "experiences", String(provider.id));'), "w-06: the gårdssalg claim page counts the click");
    const indexSrc = read("index.ts");
    const mw = indexSrc.indexOf('app.get(["/selger", "/selger.html"], claimBannerClickMiddleware(getDb));');
    ok(mw > 0 && mw < indexSrc.indexOf('app.use(express.static(path.join(__dirname, "public")'), "w-07: /selger counts the click before the static file is served");
    ok(read("database/init.ts").includes("ensureClaimBannerClicksSchema(db);"), "w-08: the table is created at start-up");
    ok(read("routes/marketplace.ts").includes("profile_banner = claimBannerWeeklyReport(db);") && read("routes/marketplace.ts").includes("      profile_banner,\n"), "w-09: GET /admin/claim-funnel carries the weekly banner numbers");
    const selger = read("public/selger.html");
    ok(/get\(['"]ref['"]\)/.test(selger), "w-10: /selger reads `ref` (stored as the claim's source)");
  } catch (err: any) {
    failed++;
    failures.push("unexpected error: " + String(err?.stack || err));
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  }
  return { passed, failed, failures };
}

if (require.main === module) {
  runProdusentloftetTests({ log: true }).then((r) => {
    console.info(`\n${r.passed} passed, ${r.failed} failed`);
    if (r.failed) { for (const f of r.failures) console.info("  - " + f); process.exit(1); }
    process.exit(0);
  });
}
