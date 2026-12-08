/**
 * experiences-fritekst-email-reveal.test.ts — dev-request
 * 2026-09-09-epost-eksponering-skjerming-mot-masseinnhosting, slice S-A6a
 * («fritekst»), opplevagent.no.
 *
 * A gårdssalg producer's free text (about_text, visit_text,
 * opening_hours_text) can carry an address. Where the experiences guard (or
 * the contact-form-only flag) withholds the producer's e-mail, an address in
 * that free text is replaced by «(e-post skjult)» too, on the profile page
 * /kategori/gardssalg/produsent/:slug (body, JSON-LD `description`).
 * Opplevagent's MCP / REST / A2A give no producer e-mail (S-A0), so the guard
 * decides nothing there and they are not part of this slice.
 *
 * Fixture: the made-up producers of experiences-profile-email-reveal.test.ts
 * (in-memory experiences DB); producers 1 and 2 get an address in
 * about_text (with a mailto:), visit_text and opening_hours_text, producer 3
 * keeps plain text.
 *
 *   O  switch off: the free text as stored, the same bytes however many views
 *      (limit 1), CCBot too
 *   U  switch on, under the limit: byte-identical to switch off but for the
 *      hidden trap link
 *   L  switch on, over the limit: no free-text address in the body or the
 *      JSON-LD, the placeholder instead; the producer that got its e-mail
 *      keeps its text; a long about cut for JSON-LD is redacted before the cut
 *   P  plain free text of a withheld producer: unchanged
 *   C  CCBot: no free-text address on its first request
 *   F  contact-form-only (CONTACT_FORM_EXPERIENCES on, guard off): redacted
 *
 * Standalone: npx tsx src/routes/experiences-fritekst-email-reveal.test.ts
 * Wired into tests/test.ts via runExperiencesFritekstEmailRevealTests().
 */

import { EXPERIENCES_EMAIL_FIXTURE, seedExperiencesEmailFixture } from "./experiences-profile-email-reveal.test";

export interface TestSummary {
  passed: number;
  failed: number;
  failures: string[];
}

const BROWSER = "Mozilla/5.0 (test)";
const CCBOT = "CCBot/2.0 (https://commoncrawl.org/faq/)";
const PH = "(e-post skjult)";

function jsonLdBlocks(html: string): any[] {
  return Array.from(html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)).map((m) => {
    try { return JSON.parse(m[1]!); } catch { return null; }
  });
}

export async function runExperiencesFritekstEmailRevealTests(opts: { log?: boolean } = {}): Promise<TestSummary> {
  const log = opts.log ?? false;
  let passed = 0;
  let failed = 0;
  const failures: string[] = [];
  const ok = (cond: boolean, label: string) => {
    if (cond) { passed++; if (log) console.log(`  ok ${label}`); }
    else { failed++; failures.push(`✗ ${label}`); if (log) console.log(`  ✗ ${label}`); }
  };
  const { EMAIL_TRAP_LINK_HTML } = require("../services/email-reveal-trap") as typeof import("../services/email-reveal-trap");
  const noTrap = (html: string) => (html.split(EMAIL_TRAP_LINK_HTML).length === 2 ? html.replace(EMAIL_TRAP_LINK_HTML, "") : `[trap link count ${html.split(EMAIL_TRAP_LINK_HTML).length - 1}]`);

  const envKeys = ["EMAIL_REVEAL_GUARD_EXPERIENCES", "EMAIL_REVEAL_PER_IP_PER_HOUR", "EXPERIENCES_DB_PATH", "OPPLEVAGENT_LANG_SWITCHER_ENABLED", "CONTACT_FORM_EXPERIENCES"];
  const prevEnv = Object.fromEntries(envKeys.map((k) => [k, process.env[k]]));
  for (const k of envKeys) delete process.env[k];
  process.env.EXPERIENCES_DB_PATH = ":memory:";

  const restoreModuleCache = (require("../../tests/module-cache") as typeof import("../../tests/module-cache")).swapOutModules([
    require.resolve("../database/db-factory"),
    require.resolve("../services/experience-store"),
    require.resolve("../services/experiences-contact-form-only"),
    require.resolve("./experiences-seo"),
  ]);
  const guard = require("../services/email-reveal-guard") as typeof import("../services/email-reveal-guard");
  const freshGuard = (limit?: number) => {
    guard.__resetEmailRevealGuardForTesting({ log: () => {} });
    if (limit === undefined) delete process.env.EMAIL_REVEAL_PER_IP_PER_HOUR;
    else process.env.EMAIL_REVEAL_PER_IP_PER_HOUR = String(limit);
  };
  let closeHttp: (() => Promise<void>) | null = null;
  const prevConsoleLog = console.log;
  if (!log) console.log = () => { /* silence route chatter */ };

  try {
    const dbFactory = require("../database/db-factory") as typeof import("../database/db-factory");
    dbFactory.__resetDbFactoryForTesting();
    const db = dbFactory.getDb("experiences");
    seedExperiencesEmailFixture(db);
    const P = EXPERIENCES_EMAIL_FIXTURE.producers;
    const aboutOf = (n: number) => `Sideriet ligger ved fjorden og presser eple fra egne trær hver høst. Ring eller skriv til salg${n}@fritekst-sideri.example, eller bruk mailto:sal${n}@fritekst-sideri.example?subject=Besok for omvisning.`;
    const visitOf = (n: number) => `Besøk etter avtale. Meld fra på besok${n}@fritekst-sideri.example dagen før.`;
    const hoursOf = (n: number) => `Lørdager 11–15, ellers etter avtale (aapent${n}@fritekst-sideri.example).`;
    // A long about where the 300-character JSON-LD cut falls right after «sideri.» in the address
    // (cut first, the rest «langadresse@fritekst-sideri.» would no longer look like an address).
    const longAbout = `Hei du ${"Gården har drevet med frukt i mange generasjoner og tar imot gjester hele sommeren. ".repeat(3)}Spørsmål til langadresse@fritekst-sideri.example eller ring oss.`;
    for (const n of [1, 2]) {
      db.prepare("UPDATE experience_providers SET about_text = ?, visit_text = ?, opening_hours_text = ? WHERE id = ?")
        .run(n === 2 ? longAbout : aboutOf(n), visitOf(n), hoursOf(n), P[n - 1]!.id);
    }
    db.prepare("UPDATE experience_providers SET about_text = ?, visit_text = ? WHERE id = ?")
      .run("Sideriet presser eple fra egne trær og selger rett fra gården hver lørdag.", "Besøk etter avtale med eieren.", P[2]!.id);
    const freeLeak = (text: string) => /(salg|sal|besok|aapent)[12]@fritekst-sideri|langadresse@|langadresse%40/.test(text);
    const seoRouter = (require("./experiences-seo") as typeof import("./experiences-seo")).default;
    const { langMiddleware } = require("../i18n/middleware") as typeof import("../i18n/middleware");

    const express = require("express") as typeof import("express");
    const http = require("http") as typeof import("http");
    const app = express();
    app.set("trust proxy", true);
    app.use(langMiddleware);
    app.use("/", seoRouter as any);
    const httpServer = http.createServer(app);
    await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
    closeHttp = () => new Promise<void>((resolve) => { httpServer.closeAllConnections?.(); httpServer.close(() => resolve()); });
    const port = (httpServer.address() as import("net").AddressInfo).port;
    const page = (i: number, ip: string, ua = BROWSER): Promise<{ status: number; text: string; headers: Record<string, unknown> }> =>
      new Promise((resolve, reject) => {
        const r = http.request({ host: "127.0.0.1", port, path: `/kategori/gardssalg/produsent/${P[i]!.slug}`, method: "GET", headers: { "x-forwarded-for": ip, "user-agent": ua } }, (res) => {
          let text = "";
          res.setEncoding("utf8");
          res.on("data", (chunk) => { text += chunk; });
          res.on("end", () => resolve({ status: res.statusCode ?? 0, text, headers: res.headers }));
        });
        r.on("error", reject);
        r.end();
      });
    const ldDesc = (html: string) => jsonLdBlocks(html).find((b) => b?.["@type"] === "LocalBusiness")?.description as string | undefined;

    // ── O: switch off ─────────────────────────────────────────────────────
    freshGuard(1);
    const off: string[] = [];
    for (const i of [0, 1, 2]) off.push((await page(i, "203.0.113.10")).text);
    ok(off[0]!.includes("salg1@fritekst-sideri.example") && off[0]!.includes("besok1@fritekst-sideri.example") && off[0]!.includes("aapent1@fritekst-sideri.example"), "O1: switch off -> about, visit and opening hours as stored");
    ok((ldDesc(off[0]!) ?? "").includes("salg1@fritekst-sideri.example"), "O2: switch off -> JSON-LD description as stored");
    ok(!off.some((t) => t.includes(PH)), "O3: switch off -> no placeholder");
    ok((ldDesc(off[1]!) ?? "").endsWith("langadresse@fritekst-sideri.…"), "O3b: switch off -> producer 2's JSON-LD description is cut inside the address (the case L3 covers)");
    {
      let same = true;
      for (let n = 0; n < 6; n++) same = same && (await page(n % 3, "203.0.113.10")).text === off[n % 3];
      ok(same, "O4: switch off, limit 1 -> 6 more views from one IP are byte-identical");
      ok((await page(0, "203.0.113.11", CCBOT)).text === off[0], "O5: switch off -> CCBot gets the same page");
    }

    process.env.EMAIL_REVEAL_GUARD_EXPERIENCES = "on";

    // ── U: under the limit ────────────────────────────────────────────────
    freshGuard();
    for (const i of [0, 1, 2]) ok(noTrap((await page(i, "203.0.113.20")).text) === off[i], `U1: under the limit -> page ${i + 1} byte-identical to switch off but for the trap link`);

    // ── L: over the limit ─────────────────────────────────────────────────
    freshGuard(1);
    {
      const ip = "203.0.113.30";
      ok(noTrap((await page(0, ip)).text) === off[0], "L1: limit 1 -> producer 1 (e-mail shown) keeps its free text");
      const t = (await page(1, ip)).text;
      ok(!freeLeak(t) && t.includes(PH), "L2: over the limit -> producer 2: no free-text address, the placeholder instead");
      const d = ldDesc(t) ?? "";
      ok(!d.includes("@") && !/langadresse/.test(d), `L3: over the limit -> JSON-LD description cut after redaction, no partial address (${d.slice(-60)})`);
      ok(t.includes(`Meld fra på ${PH} dagen før.`) && t.includes(`(${PH})`), "L4: over the limit -> visit and opening-hours text redacted, escaping intact");
      const p3 = (await page(2, ip)).text;
      ok(!p3.includes(PH) && p3.includes("Sideriet presser eple fra egne trær"), "P1: over the limit -> producer 3's plain text unchanged");
    }
    freshGuard(0);
    {
      const t = (await page(0, "203.0.113.31")).text;
      ok(!freeLeak(t) && t.includes(`skriv til ${PH}, eller bruk ${PH} for omvisning.`), "L5: limit 0 -> producer 1: address and mailto: (with query) both replaced");
      ok(!(ldDesc(t) ?? "").includes("@"), "L6: limit 0 -> JSON-LD description without address");
    }

    // ── C: CCBot ──────────────────────────────────────────────────────────
    freshGuard();
    {
      const t = (await page(0, "203.0.113.40", CCBOT)).text;
      ok(!freeLeak(t) && t.includes(PH), "C1: CCBot, first request -> no free-text address");
    }

    // ── F: contact-form-only, guard off ───────────────────────────────────
    delete process.env.EMAIL_REVEAL_GUARD_EXPERIENCES;
    process.env.CONTACT_FORM_EXPERIENCES = "on";
    freshGuard();
    db.prepare("UPDATE experience_providers SET contact_form_only = 1 WHERE id = ?").run(P[0]!.id);
    {
      const t = (await page(0, "203.0.113.50")).text;
      ok(!freeLeak(t) && t.includes(PH), "F1: contact-form-only -> no free-text address");
      ok((await page(1, "203.0.113.50")).text === off[1], "F2: an unflagged producer, guard off -> byte-identical to switch off");
    }
    db.prepare("UPDATE experience_providers SET contact_form_only = 0 WHERE id = ?").run(P[0]!.id);
  } catch (err: any) {
    failed++;
    failures.push("experiences fritekst email reveal: unexpected error: " + String(err?.stack || err?.message || err));
  } finally {
    console.log = prevConsoleLog;
    if (closeHttp) await closeHttp().catch(() => {});
    for (const k of envKeys) {
      if (prevEnv[k] === undefined) delete process.env[k];
      else process.env[k] = prevEnv[k];
    }
    guard.__resetEmailRevealGuardForTesting();
    try {
      (require("../database/db-factory") as typeof import("../database/db-factory")).__resetDbFactoryForTesting();
    } catch { /* ignore */ }
    restoreModuleCache();
  }

  return { passed, failed, failures };
}

if (require.main === module) {
  runExperiencesFritekstEmailRevealTests({ log: true }).then((r) => {
    console.log(`\n${r.passed} passed, ${r.failed} failed`);
    for (const f of r.failures) console.log(f);
    process.exit(r.failed > 0 ? 1 : 0);
  });
}
