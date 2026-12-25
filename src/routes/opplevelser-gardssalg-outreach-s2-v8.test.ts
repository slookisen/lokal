/**
 * opplevelser-gardssalg-outreach-s2-v8.test.ts — dev-request
 * 2026-12-13-oppfolgingstekster-uten-loftet-rfb-og-opplevagent-runde-2-3, slice 2
 * (Opplevagent round 2 and round 3 without the promise):
 *   AK1 — personal-v8-round2 / personal-v8-round3 are byte-identical with the code blocks
 *         «Opplevagent, runde 2» and «Opplevagent, runde 3» in marketing-drafts/
 *         2026-12-13-oppfolgingstekster-rfb-andre-henvendelse-og-opplevagent-runde-2-3.md
 *         (fenced text embedded below, placeholders filled).
 *   AK2 — the job picks only the new templates for rounds 2 and 3, and no new round-2/3 send
 *         contains «Det holder med ett ord» or «Jeg skriver ikke igjen om dette».
 *   Not promise templates; personal-v5-round2/-round3 stay known for history.
 *
 * Exported runOpplevelserGardssalgOutreachS2V8Tests({log}) -> TestSummary; wired into
 * tests/test.ts. Standalone: npx tsx src/routes/opplevelser-gardssalg-outreach-s2-v8.test.ts
 */

export interface TestSummary {
  passed: number;
  failed: number;
  failures: string[];
}

// Verbatim fenced text (byte for byte) of «Opplevagent, runde 2 (godkjent 2026-12-13)».
export const APPROVED_V8_ROUND2 = `Hei igjen,

Jeg skrev til dere {måned} om {navn} på Opplevagent. Siden er gratis markedsføring for dere. Jeg har bygget Opplevagent som en kunnskapsbase, så folk som leter etter et sted å besøke, kan finne dere når de søker på Google eller spør ChatGPT og lignende tjenester. Siden deres ligger her:

{profileUrl}

Gi gjerne en tilbakemelding om dere ønsker noe endret, eller om det ser bra ut slik det står nå. Skriv også gjerne om dere tar imot besøk, så fører jeg det inn.

Det koster ingenting å stå der. Vil dere ikke være med, svarer dere «fjern», så tar jeg siden ned innen et døgn.

Vennlig hilsen
Daniel Fredriksen
Opplevagent

Slik behandler jeg opplysningene: https://opplevagent.no/personvern`;

// Verbatim fenced text (byte for byte) of «Opplevagent, runde 3 (godkjent 2026-12-13)».
export const APPROVED_V8_ROUND3 = `Hei igjen,

Jeg har skrevet til dere før om {navn} på Opplevagent. Siden er gratis markedsføring for dere. Jeg har bygget Opplevagent som en kunnskapsbase, så folk som leter etter et sted å besøke, kan finne dere når de søker på Google eller spør ChatGPT og lignende tjenester. Siden deres ligger her:

{profileUrl}

Gi gjerne en tilbakemelding om dere ønsker noe endret, eller om det ser bra ut slik det står nå. Et kort svar på denne e-posten er nok. Dere kan også rette alt selv, uten passord: {eier_url}

Det koster ingenting å stå der. Vil dere ikke være med, svarer dere «fjern», så tar jeg siden ned innen et døgn.

Vennlig hilsen
Daniel Fredriksen
Opplevagent

Slik behandler jeg opplysningene: https://opplevagent.no/personvern`;

const VERIFIED_PROVENANCE = {
  hjemmeside_verification: { verified: true, classification: "verified", checked_at: "2026-09-01T00:00:00.000Z" },
};
const REALISTIC_ABOUT_TEXT =
  "Vi driver et lite gårdsbruk og lager drikke av råvarer fra vår egen gård. " +
  "Produktene selges direkte fra gårdsutsalget til besøkende gjennom hele sesongen.";

function fill(text: string, fields: Record<string, string>): string {
  let out = text;
  for (const [k, v] of Object.entries(fields)) out = out.split(`{${k}}`).join(v);
  return out;
}

const FORBIDDEN = ["Det holder med ett ord", "Jeg skriver ikke igjen om dette", "Jeg har ikke hørt fra dere"];

export function runOpplevelserGardssalgOutreachS2V8Tests(opts: { log?: boolean } = {}): Promise<TestSummary> {
  const log = opts.log ?? false;
  let passed = 0;
  let failed = 0;
  const failures: string[] = [];

  function assertEq(actual: unknown, expected: unknown, label: string): void {
    if (JSON.stringify(actual) === JSON.stringify(expected)) {
      passed++;
      if (log) console.log(`  ok ${label}`);
    } else {
      failed++;
      const msg = `✗ ${label}\n    expected: ${JSON.stringify(expected)}\n    actual:   ${JSON.stringify(actual)}`;
      failures.push(msg);
      if (log) console.log("  " + msg);
    }
  }

  return (async () => {
    const prevEnv = {
      EXPERIENCES_DB_PATH: process.env.EXPERIENCES_DB_PATH,
      OUTREACH_COOLDOWN_DAYS: process.env.OUTREACH_COOLDOWN_DAYS,
      DAILY_PREP_MAX_CANDIDATES: process.env.DAILY_PREP_MAX_CANDIDATES,
      EMAIL_FORCE_DRY_RUN: process.env.EMAIL_FORCE_DRY_RUN,
    };
    process.env.EXPERIENCES_DB_PATH = ":memory:";
    process.env.OUTREACH_COOLDOWN_DAYS = "40";
    process.env.EMAIL_FORCE_DRY_RUN = "true";
    delete process.env.DAILY_PREP_MAX_CANDIDATES;

    const dbFactoryPath = require.resolve("../database/db-factory");
    const emailPath = require.resolve("../services/email-service");
    const blocklistPath = require.resolve("../services/blocklist-service");
    const experienceStorePath = require.resolve("../services/experience-store");
    const opplevelserPath = require.resolve("./opplevelser");
    const cachePaths = [dbFactoryPath, emailPath, blocklistPath, experienceStorePath, opplevelserPath];
    const restoreModuleCache = (require("../../tests/module-cache") as typeof import("../../tests/module-cache")).swapOutModules(cachePaths);

    let prevRfbDb: any = null;
    try {
      try {
        (require("../config/vertical-config") as typeof import("../config/vertical-config")).loadConfigsAtBoot();
      } catch {
        // already loaded / not needed
      }
      const dbFactory = require("../database/db-factory") as typeof import("../database/db-factory");
      dbFactory.__resetDbFactoryForTesting();
      const expDb = dbFactory.getDb("experiences");
      const initMod = require("../database/init") as typeof import("../database/init");
      const Database = require("better-sqlite3") as typeof import("better-sqlite3");
      prevRfbDb = initMod.__peekDbForTesting();
      const rfbDb = new Database(":memory:");
      initMod.__setDbForTesting(rfbDb as any);
      initMod.__initSchemaForTesting(rfbDb as any);

      const m = require("./opplevelser") as typeof import("./opplevelser");
      const email = require("../services/email-service") as typeof import("../services/email-service");

      // ── AK1: golden texts ──
      const profileUrl = "https://opplevagent.no/kategori/gardssalg/produsent/testgard";
      const eierUrl = "https://opplevagent.no/kategori/gardssalg/eier/testgard";
      const r2 = email.renderGardssalgOutreachVariant("personal-v8-round2", "Testgård AS", profileUrl, { monthPhrase: "i oktober" });
      assertEq(r2.text, fill(APPROVED_V8_ROUND2, { "måned": "i oktober", navn: "Testgård", profileUrl }), "AK1a: round-2 body byte-identical with the approved code block");
      assertEq(r2.html, undefined, "AK1b: round 2 is plain text only");
      assertEq(r2.text.includes("/eier/"), false, "AK1c: round 2 has no owner link");
      const r3 = email.renderGardssalgOutreachVariant("personal-v8-round3", "Testgård AS", profileUrl, { eierUrl });
      assertEq(r3.text, fill(APPROVED_V8_ROUND3, { navn: "Testgård", profileUrl, eier_url: eierUrl }), "AK1d: round-3 body byte-identical with the approved code block");
      assertEq(r3.html, undefined, "AK1e: round 3 is plain text only");
      assertEq(r3.text.includes(eierUrl), true, "AK1f: round 3 has the owner link");
      assertEq(
        email.renderGardssalgOutreachVariant("personal-v8-round3", "Testgård AS", profileUrl, {}).text,
        r3.text,
        "AK1g: round 3 derives {eier_url} from the profile URL's slug",
      );
      assertEq(
        [r2.text, r3.text].map((t) => t.split("\n").slice(-4, -2).join("|")),
        ["Daniel Fredriksen|Opplevagent", "Daniel Fredriksen|Opplevagent"],
        "AK1h: the signature has «Opplevagent» on its own line",
      );
      assertEq(
        [
          email.renderGardssalgOutreachVariant("personal-v8-round2", "Testgård AS", profileUrl, { monthPhrase: "i mai", firstSubject: "Har vi riktig info om Testgård?" }).subject,
          email.renderGardssalgOutreachVariant("personal-v8-round3", "Testgård AS", profileUrl, { firstSubject: "Re: Spørsmål om besøk hos Testgård" }).subject,
          email.renderGardssalgOutreachVariant("personal-v8-round3", "Testgård AS", profileUrl, { firstSubject: null }).subject,
        ],
        ["Re: Har vi riktig info om Testgård?", "Re: Spørsmål om besøk hos Testgård", "Har vi riktig info om Testgård?"],
        "AK1i: subject and threading as before",
      );
      let threw = false;
      try {
        email.renderGardssalgOutreachVariant("personal-v8-round2", "X", profileUrl, {});
      } catch {
        threw = true;
      }
      assertEq(threw, true, "AK1j: round 2 without {måned} throws (never sent with a hole)");
      for (const t of [r2.text, r3.text]) {
        assertEq(FORBIDDEN.some((f) => t.includes(f)) || /\{[^}]+\}/.test(t), false, "AK1k: no promise/ord sentences and no unfilled placeholder");
      }

      // ── Types and sets ──
      const four = ["personal-v8-round2", "personal-v8-round3", "personal-v5-round2", "personal-v5-round3"];
      assertEq(four.map((t) => email.isGardssalgOutreachTemplate(t)), [true, true, true, true], "T1: new and old round-2/3 names are all known (old ones for history)");
      assertEq(four.map((t) => email.GARDSSALG_OUTREACH_FOLLOWUP_TEMPLATES.has(t)), [true, true, true, true], "T2: all four are follow-up (threaded) templates");
      assertEq(
        ["personal-v8-round2", "personal-v8-round3"].map((t) => m.GARDSSALG_OUTREACH_PROMISE_TEMPLATES.has(t)),
        [false, false],
        "T3: the new templates are not promise templates",
      );
      assertEq(
        [1, 2, 3, 4, 5].map((r) => m.GARDSSALG_OUTREACH_TEMPLATE_BY_ROUND[r] ?? null),
        ["personal-v7-synlighet", "personal-v8-round2", "personal-v8-round3", "personal-v6-round4", null],
        "T4: round table: 2 -> v8-round2, 3 -> v8-round3; first contact and round 4 untouched",
      );

      // ── AK2: the job picks only the new templates and the sent text is the approved one ──
      const insertProvider = expDb.prepare(
        `INSERT INTO experience_providers
           (id, navn, vertical, org_nr, kommune, rfb_seed_source, producer_type,
            epost, telefon, hjemmeside, about_text, visit_text, opening_hours_text,
            products, content_source, booking_live, catalog_hidden, slug, field_provenance,
            brreg_verified, antall_ansatte, naeringskode,
            enrichment_state, verification_status, source, confidence)
         VALUES
           (@id, @navn, 'experiences', @org_nr, 'Voss', 'rfb-seed', 'bryggeri',
            @epost, NULL, @hjemmeside, @about_text, NULL, NULL,
            'Øl, juleøl', 'provider_site', 0, 0, @slug, @field_provenance,
            1, 4, NULL,
            'raw', 'pending_verify', 'test-fixture', 'medium')`,
      );
      let seq = 0;
      const mk = (id: string): string => {
        seq++;
        const domain = `${id}.no`;
        insertProvider.run({
          id, navn: id, org_nr: String(600000000 + seq), epost: `post@${domain}`,
          hjemmeside: `https://${domain}`, about_text: REALISTIC_ABOUT_TEXT, slug: id,
          field_provenance: JSON.stringify({
            ...VERIFIED_PROVENANCE,
            epost: [{ source_type: "registry", value: `post@${domain}`, source_url: `https://data.brreg.no/enhetsregisteret/api/enheter/${600000000 + seq}` }],
          }),
        });
        return `post@${domain}`;
      };
      const addLog = (providerId: string, to: string, daysAgo: number, template: string | null): void => {
        const at = new Date(Date.now() - daysAgo * 86400_000).toISOString();
        expDb
          .prepare(
            `INSERT INTO experience_outreach_sent_log (provider_id, recipient_email, sent_at, message_id, notes, is_test, template)
             VALUES (?, ?, ?, ?, NULL, 0, ?)`,
          )
          .run(providerId, to, at, `msg-${providerId}-${daysAgo}`, template);
      };

      // Producers at round 2 (first text sent 60 days ago) and round 3 (after the new or the old round 2).
      const e2 = mk("s2-r2");
      addLog("s2-r2", e2, 60, "personal-v4");
      const e3a = mk("s2-r3-new");
      addLog("s2-r3-new", e3a, 100, "personal-v4");
      addLog("s2-r3-new", e3a, 60, "personal-v8-round2");
      const e3b = mk("s2-r3-old");
      addLog("s2-r3-old", e3b, 100, "personal-v4");
      addLog("s2-r3-old", e3b, 60, "personal-v5-round2");

      const ids = ["s2-r2", "s2-r3-new", "s2-r3-old"];
      const elig: any[] = m.computeGardssalgOutreachSendEligibility(expDb, ids, { skipRecipientDedupe: true });
      assertEq(
        elig.map((e) => [e.eligible, e.touch_round, e.template]),
        [[true, 2, "personal-v8-round2"], [true, 3, "personal-v8-round3"], [true, 3, "personal-v8-round3"]],
        "AK2a: rounds 2 and 3 are eligible with the new templates (also after an old round 2)",
      );
      const prep = m.computeGardssalgOutreachDailyPrep(expDb);
      const sel = prep.selected.filter((s: any) => ids.includes(s.provider_id));
      assertEq(
        sel.map((s: any) => s.template).filter((t: string) => t !== "personal-v8-round2" && t !== "personal-v8-round3"),
        [],
        "AK2b: daily-prep selects only new templates for rounds 2 and 3",
      );
      assertEq(sel.length > 0, true, "AK2c: daily-prep selected the fixture producers");

      for (const [i, id] of [[0, "s2-r2"], [1, "s2-r3-new"], [2, "s2-r3-old"]] as const) {
        const sent = await m.sendGardssalgOutreachToEligibleProvider(expDb, elig[i], { template: elig[i].template, isTest: false, source: "s2-v8-test" });
        assertEq(sent.status, "sent", `AK2d: ${id} is sent`);
        const filed = rfbDb
          .prepare(`SELECT body_text, raw_metadata FROM crm_messages WHERE thread_id = ? AND direction = 'out'`)
          .get(`opplevagent-outreach-${id}`) as { body_text: string; raw_metadata: string } | undefined;
        const body = filed?.body_text ?? "";
        const pUrl = `https://opplevagent.no/kategori/gardssalg/produsent/${id}`;
        if (i === 0) {
          const month = /^Jeg skrev til dere (.+?) om s2-r2 på Opplevagent/m.exec(body)?.[1] ?? "";
          assertEq(month.length > 0, true, "AK2e: round-2 text carries a month phrase");
          assertEq(body, fill(APPROVED_V8_ROUND2, { "måned": month, navn: id, profileUrl: pUrl }), "AK2f: filed round-2 body is the approved text, fields filled");
        } else {
          assertEq(body, fill(APPROVED_V8_ROUND3, { navn: id, profileUrl: pUrl, eier_url: pUrl.replace("/produsent/", "/eier/") }), `AK2g: filed round-3 body for ${id} is the approved text, fields filled`);
        }
        assertEq(FORBIDDEN.some((f) => body.includes(f)), false, `AK2h: ${id}: no «Det holder med ett ord» / «Jeg skriver ikke igjen om dette»`);
        const logRow = expDb
          .prepare(`SELECT template FROM experience_outreach_sent_log WHERE provider_id = ? AND is_test = 0 ORDER BY id DESC LIMIT 1`)
          .get(id) as { template: string };
        assertEq(logRow.template, i === 0 ? "personal-v8-round2" : "personal-v8-round3", `AK2i: ${id}: sent log carries the new template id`);
        assertEq(JSON.parse(filed?.raw_metadata ?? "{}").template, logRow.template, `AK2j: ${id}: raw_metadata.template is the new id`);
        rfbDb.prepare(`UPDATE crm_messages SET id = ? WHERE id = 'DRY_RUN'`).run(`dry-run-s2-${id}`);
      }

      // Not promise_given: a producer who got the new round 2 reaches round 3 after the cooldown.
      expDb.prepare(`UPDATE experience_outreach_sent_log SET sent_at = ? WHERE provider_id = ?`).run(new Date(Date.now() - 50 * 86400_000).toISOString(), "s2-r2");
      const after: any = m.computeGardssalgOutreachSendEligibility(expDb, ["s2-r2"], { skipRecipientDedupe: true })[0];
      assertEq([after.eligible, after.touch_round, after.template], [true, 3, "personal-v8-round3"], "AK2k: after the new round 2 the producer is not promise_given; next is round 3");
    } catch (err) {
      failed++;
      failures.push(`✗ s2-v8 suite threw: ${(err as Error)?.stack ?? err}`);
    } finally {
      try {
        if (prevRfbDb) (require("../database/init") as typeof import("../database/init")).__setDbForTesting(prevRfbDb);
      } catch {
        // best-effort
      }
      try {
        (require("../database/db-factory") as typeof import("../database/db-factory")).__resetDbFactoryForTesting();
      } catch {
        // best-effort
      }
      for (const [k, v] of Object.entries(prevEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      restoreModuleCache();
    }
    return { passed, failed, failures };
  })();
}

if (require.main === module) {
  runOpplevelserGardssalgOutreachS2V8Tests({ log: true }).then((summary) => {
    console.log(`\n${summary.passed} passed, ${summary.failed} failed`);
    for (const f of summary.failures) console.log(f);
    process.exit(summary.failed > 0 ? 1 : 0);
  });
}
