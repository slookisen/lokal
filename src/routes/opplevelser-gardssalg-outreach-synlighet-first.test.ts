/**
 * opplevelser-gardssalg-outreach-synlighet-first.test.ts — dev-request
 * 2026-12-08-opplevagent-ny-forste-henvendelse-synlighet:
 *   AK1 — `personal-v7-synlighet` renders character for character the approved text
 *         «Første henvendelse, versjon 3 (godkjent 2026-12-08)» in marketing-drafts/
 *         2026-12-04-utkast-opplevagent-synlighet-forste-henvendelse-og-runde-4.md (fence
 *         content embedded below, placeholders filled), for every producer_type value and
 *         for the fallback.
 *   AK2 — subjects: arm A «Jeg vil gjøre {navn} lettere å finne», arm B «Spørsmål om besøk
 *         hos {navn}» (unchanged), alternation continues over E's first mails. Round 1 is the
 *         new template; producers who got E never get it. Rounds 2–4 keep their texts and
 *         thread on the first subject actually sent; without a usable first mail an E
 *         producer still gets E's subject A (unchanged).
 *   AK3 — the v4 measurement counts the new template as a first contact, apart from
 *         `personal-v4`, per subject arm; the run's first-touch claim names it (covered in
 *         opplevelser-gardssalg-outreach-daily-run.test.ts, e15b).
 *
 * Exported runOpplevelserGardssalgOutreachSynlighetFirstTests({log}) -> TestSummary;
 * wired into tests/test.ts. Standalone:
 * npx tsx src/routes/opplevelser-gardssalg-outreach-synlighet-first.test.ts
 */

import { createHash } from "crypto";

export interface TestSummary {
  passed: number;
  failed: number;
  failures: string[];
}

// Verbatim fenced text (code fence content, byte for byte) of «Første henvendelse, versjon 3 (godkjent 2026-12-08)».
const APPROVED_FIRST = `Hei,

Jeg heter Daniel Fredriksen og driver Opplevagent, som har en egen del for norske {type_flertall} som tar imot besøk. Jeg vil gjøre {navn} lettere å finne for folk som leter etter et sted å besøke.

Mange spør nå ChatGPT og lignende tjenester om hvor de kan dra på smaking. Små produsenter kommer sjelden med i svarene, fordi informasjonen om dem er spredt eller gammel. {navn} har allerede en gratis side hos oss:

{url}

Dette får dere ut av den:

– Dere kan bli funnet når folk spør Google, ChatGPT og lignende tjenester om {type_flertall} de kan besøke.
– Dere styrer teksten, åpningstidene og varene selv, uten passord.
– Dere ser hvor mange som har vært inne på siden.
– Dere kan selv slå på besøksforespørsler, og svare ja eller nei på e-post.

Ett spørsmål avgjør om siden er til nytte: tar dere imot besøk? Det holder med ja eller nei.

Det koster ingenting, og dere binder dere ikke til noe. Vil dere styre siden selv, kan dere ta den over her: {eier_url}

Vil dere ikke være med, svarer dere «fjern», så tar jeg siden ned innen et døgn.

Vennlig hilsen
Daniel Fredriksen
Opplevagent
{mobil}

Slik behandler jeg opplysningene: https://opplevagent.no/personvern`;
// sha256 of the fence content in the markdown file (guards this constant against edits).
const APPROVED_FIRST_SHA256 = "7a0c476d2f766c86f3b9ab2ba1bd29938fa7495265fb37b2c0395207c7f5f899";
const MOBIL = "905 737 34";
const FALLBACK = "bryggerier og destillerier";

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

export function runOpplevelserGardssalgOutreachSynlighetFirstTests(opts: { log?: boolean } = {}): Promise<TestSummary> {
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
      const corridor = require("../services/route-corridor-service") as typeof import("../services/route-corridor-service");

      // ── AK1: golden text ──
      assertEq(
        [APPROVED_FIRST.length, createHash("sha256").update(APPROVED_FIRST, "utf8").digest("hex")],
        [1176, APPROVED_FIRST_SHA256],
        "AK1-0: embedded approved text matches the markdown fence (1 176 chars, sha256)",
      );
      assertEq(email.GARDSSALG_OUTREACH_SYNLIGHET_FIRST_TEXT, APPROVED_FIRST, "AK1-0b: the source template is the approved text");
      assertEq(email.GARDSSALG_OUTREACH_SIGNATURE_PHONE, MOBIL, "AK1-0c: {mobil} is the signature number E uses");

      const profileUrl = "https://opplevagent.no/kategori/gardssalg/produsent/testgard";
      const eierUrl = "https://opplevagent.no/kategori/gardssalg/eier/testgard";
      const expectedWord: Record<string, string> = {
        bryggeri: "bryggerier",
        seltzeri: "bryggerier",
        destilleri: "destillerier",
        sideri: "siderier",
        cideri: "siderier",
        "vingård": "vingårder",
        vingard: "vingårder",
        "mjøderi": "mjøderier",
        mjoderi: "mjøderier",
      };
      assertEq(Array.from(corridor.DRINK_PRODUCER_TYPES).sort(), Object.keys(expectedWord).sort(), "AK1-1: every producer_type value is covered");
      for (const [t, w] of Object.entries(expectedWord)) {
        for (const arm of ["A", "B"] as const) {
          const r = email.renderGardssalgOutreachVariant("personal-v7-synlighet", "Testgård AS", profileUrl, { arm, eierUrl, producerType: t });
          assertEq(
            r.text,
            fill(APPROVED_FIRST, { type_flertall: w, navn: "Testgård", url: profileUrl, eier_url: eierUrl, mobil: MOBIL }),
            `AK1-2: producer_type ${t} (arm ${arm}) -> approved text with «${w}»`,
          );
        }
      }
      for (const t of [null, undefined, "", "gardsbutikk", "annet", "toString"]) {
        const r = email.renderGardssalgOutreachVariant("personal-v7-synlighet", "Testgård AS", profileUrl, { arm: "A", producerType: t as any });
        assertEq(
          r.text,
          fill(APPROVED_FIRST, { type_flertall: FALLBACK, navn: "Testgård", url: profileUrl, eier_url: eierUrl, mobil: MOBIL }),
          `AK1-3: producer_type ${JSON.stringify(t)} -> «${FALLBACK}»; {eier_url} derived from the profile URL`,
        );
      }
      const tricky = email.renderGardssalgOutreachVariant("personal-v7-synlighet", "Gård {url} — Voss", profileUrl, { producerType: "sideri" });
      assertEq(
        [tricky.text.includes("Gård {url} lettere å finne"), tricky.html, /\{(navn|eier_url|type_flertall|mobil)\}/.test(tricky.text)],
        [true, undefined, false],
        "AK1-4: one-pass substitution (a name with braces is not re-substituted), plain text only, no placeholder left",
      );

      // ── AK2: subjects ──
      const subj = (arm: "A" | "B" | undefined) =>
        email.renderGardssalgOutreachVariant("personal-v7-synlighet", "Testgård AS", profileUrl, arm ? { arm } : {}).subject;
      assertEq(
        [subj("A"), subj("B"), subj(undefined)],
        ["Jeg vil gjøre Testgård lettere å finne", "Spørsmål om besøk hos Testgård", "Jeg vil gjøre Testgård lettere å finne"],
        "AK2-1: arm A «Jeg vil gjøre {navn} lettere å finne», arm B unchanged, default A",
      );
      assertEq(
        [
          email.renderGardssalgOutreachVariant("personal-v4", "Testgård AS", profileUrl, { arm: "A" }).subject,
          email.renderGardssalgOutreachVariant("personal-v4", "Testgård AS", profileUrl, { arm: "B" }).subject,
        ],
        ["Har vi riktig info om Testgård?", "Spørsmål om besøk hos Testgård"],
        "AK2-2: E (personal-v4) still renders its own subjects",
      );
      // Rounds 2–4: same text whatever the first template; subject = Re: <first subject>,
      // and without a usable first mail the subject A of the text the producer got first.
      const followCtx = { monthPhrase: "i desember", eierUrl, producerType: "sideri" };
      for (const t of ["personal-v5-round2", "personal-v5-round3", "personal-v8-round2", "personal-v8-round3", "personal-v6-round4"] as const) {
        const base = email.renderGardssalgOutreachVariant(t, "Testgård AS", profileUrl, { ...followCtx, firstSubject: null });
        const afterNew = email.renderGardssalgOutreachVariant(t, "Testgård AS", profileUrl, { ...followCtx, firstSubject: null, firstTemplate: "personal-v7-synlighet" });
        const afterE = email.renderGardssalgOutreachVariant(t, "Testgård AS", profileUrl, { ...followCtx, firstSubject: null, firstTemplate: "personal-v4" });
        assertEq([afterNew.text === base.text, afterE.text === base.text], [true, true], `AK2-3: ${t} text does not depend on the first template`);
        assertEq(
          [
            base.subject,
            afterE.subject,
            afterNew.subject,
            email.renderGardssalgOutreachVariant(t, "Testgård AS", profileUrl, { ...followCtx, firstSubject: "Jeg vil gjøre Testgård lettere å finne", firstTemplate: "personal-v7-synlighet" }).subject,
            email.renderGardssalgOutreachVariant(t, "Testgård AS", profileUrl, { ...followCtx, firstSubject: "Har vi riktig info om Testgård?", firstTemplate: "personal-v4" }).subject,
          ],
          [
            "Har vi riktig info om Testgård?",
            "Har vi riktig info om Testgård?",
            "Jeg vil gjøre Testgård lettere å finne",
            "Re: Jeg vil gjøre Testgård lettere å finne",
            "Re: Har vi riktig info om Testgård?",
          ],
          `AK2-4: ${t} subject: Re: <first>; fallback E subject A unless the first text was personal-v7-synlighet`,
        );
      }
      assertEq(
        [1, 2, 3, 4, 5].map((r) => m.GARDSSALG_OUTREACH_TEMPLATE_BY_ROUND[r] ?? null),
        ["personal-v7-synlighet", "personal-v8-round2", "personal-v8-round3", "personal-v6-round4", null],
        "AK2-5: round 1 -> personal-v7-synlighet; rounds 2–4 unchanged; no round 5",
      );
      assertEq(
        [
          email.isGardssalgOutreachTemplate("personal-v7-synlighet"),
          email.GARDSSALG_OUTREACH_FOLLOWUP_TEMPLATES.has("personal-v7-synlighet"),
          m.GARDSSALG_OUTREACH_PROMISE_TEMPLATES.has("personal-v7-synlighet"),
          Array.from(email.GARDSSALG_OUTREACH_FIRST_TEMPLATES).sort(),
        ],
        [true, false, false, ["personal-v4", "personal-v7-synlighet"]],
        "AK2-6: known template, sent as a new mail (not a follow-up), no promise stop; first-contact set",
      );

      // ── Fixtures ──
      const insertProvider = expDb.prepare(
        `INSERT INTO experience_providers
           (id, navn, vertical, org_nr, kommune, rfb_seed_source, producer_type,
            epost, telefon, hjemmeside, about_text, visit_text, opening_hours_text,
            products, content_source, booking_live, catalog_hidden, slug, field_provenance,
            brreg_verified, antall_ansatte, naeringskode,
            enrichment_state, verification_status, source, confidence)
         VALUES
           (@id, @navn, 'experiences', @org_nr, 'Voss', 'rfb-seed', @producer_type,
            @epost, NULL, @hjemmeside, @about_text, NULL, NULL,
            'Øl, juleøl', 'provider_site', 0, 0, @slug, @field_provenance,
            1, 4, NULL,
            'raw', 'pending_verify', 'test-fixture', 'medium')`,
      );
      let seq = 0;
      const mk = (id: string, producerType: string | null): string => {
        seq++;
        const domain = `${id}.no`;
        insertProvider.run({
          id, navn: id, org_nr: String(520000000 + seq), epost: `post@${domain}`, producer_type: producerType,
          hjemmeside: `https://${domain}`, about_text: REALISTIC_ABOUT_TEXT, slug: id,
          field_provenance: JSON.stringify({
            ...VERIFIED_PROVENANCE,
            epost: [{ source_type: "registry", value: `post@${domain}`, source_url: `https://data.brreg.no/enhetsregisteret/api/enheter/${520000000 + seq}` }],
          }),
        });
        return `post@${domain}`;
      };
      const daysAgoIso = (d: number) => new Date(Date.now() - d * 86400_000).toISOString();
      const addLog = (providerId: string, to: string, daysAgo: number, template: string | null): void => {
        expDb
          .prepare(
            `INSERT INTO experience_outreach_sent_log (provider_id, recipient_email, sent_at, message_id, notes, is_test, template)
             VALUES (?, ?, ?, ?, NULL, 0, ?)`,
          )
          .run(providerId, to, daysAgoIso(daysAgo), `msg-${providerId}-${daysAgo}`, template);
      };
      const addFirstE = (providerId: string, to: string, daysAgo: number, msgId: string): void => {
        rfbDb.prepare(
          `INSERT INTO crm_contacts (id, type, agent_id, provider_id, email, name, status, vertical_id)
           VALUES (?, 'producer', NULL, NULL, ?, 'Kontakt', 'active', 'experiences')`,
        ).run(`c-${providerId}`, to);
        rfbDb.prepare(
          `INSERT INTO crm_threads (id, contact_id, subject, status, category, vertical_id)
           VALUES (?, ?, 'Henvendelse', 'new', 'marketing', 'experiences')`,
        ).run(`opplevagent-outreach-${providerId}`, `c-${providerId}`);
        rfbDb.prepare(
          `INSERT INTO crm_messages
             (id, thread_id, direction, from_email, to_emails, subject, body_text, sent_at, raw_metadata, delivery_status, vertical_id)
           VALUES (?, ?, 'out', 'kontakt@opplevagent.no', ?, ?, 'E', ?, ?, 'sent', 'experiences')`,
        ).run(
          msgId, `opplevagent-outreach-${providerId}`, JSON.stringify([to]), `Har vi riktig info om ${providerId}?`, daysAgoIso(daysAgo),
          JSON.stringify({ template: "personal-v4", provider_id: providerId, subject_arm: "A" }),
        );
      };
      const renameDryRun = (to: string) => rfbDb.prepare(`UPDATE crm_messages SET id = ? WHERE id = 'DRY_RUN'`).run(to);
      const filedOut = (providerId: string) =>
        rfbDb
          .prepare(`SELECT id, subject, body_text, raw_metadata FROM crm_messages WHERE thread_id = ? AND direction = 'out' ORDER BY sent_at ASC, rowid ASC`)
          .all(`opplevagent-outreach-${providerId}`) as Array<{ id: string; subject: string; body_text: string; raw_metadata: string }>;
      const pUrl = (slug: string) => `https://opplevagent.no/kategori/gardssalg/produsent/${slug}`;
      const eUrl = (slug: string) => `https://opplevagent.no/kategori/gardssalg/eier/${slug}`;

      // syn-e: got E 45 days ago (threadable first mail); syn-e-nothread: got E, no CRM first mail.
      const eE = mk("syn-e", "bryggeri");
      addLog("syn-e", eE, 45, "personal-v4");
      addFirstE("syn-e", eE, 45, "<first-syn-e@resend.dev>");
      const eENo = mk("syn-e-nothread", "bryggeri");
      addLog("syn-e-nothread", eENo, 45, "personal-v4");
      // Two producers never mailed.
      const eA = mk("syn-fresh-a", "sideri");
      const eB = mk("syn-fresh-b", null);

      const ids = ["syn-e", "syn-e-nothread", "syn-fresh-a", "syn-fresh-b"];
      const elig: any[] = m.computeGardssalgOutreachSendEligibility(expDb, ids, { skipRecipientDedupe: true });
      assertEq(
        elig.map((e) => [e.provider_id, e.eligible ? e.touch_round : e.reason, e.template ?? null]),
        [
          ["syn-e", 2, "personal-v8-round2"],
          ["syn-e-nothread", 2, "personal-v8-round2"],
          ["syn-fresh-a", 1, "personal-v7-synlighet"],
          ["syn-fresh-b", 1, "personal-v7-synlighet"],
        ],
        "AK2-7: never-mailed producers get personal-v7-synlighet at round 1; producers who got E are at round 2",
      );
      const prep = m.computeGardssalgOutreachDailyPrep(expDb);
      assertEq(
        prep.selected.filter((s) => ids.includes(s.provider_id)).map((s) => [s.provider_id, s.template]).sort(),
        [
          ["syn-e", "personal-v8-round2"],
          ["syn-e-nothread", "personal-v8-round2"],
          ["syn-fresh-a", "personal-v7-synlighet"],
          ["syn-fresh-b", "personal-v7-synlighet"],
        ],
        "AK2-8: daily-prep selects the same templates",
      );
      const byId = new Map(elig.map((e) => [e.provider_id, e]));
      const send = (id: string) =>
        m.sendGardssalgOutreachToEligibleProvider(expDb, byId.get(id), { template: byId.get(id).template, isTest: false, source: "synlighet-first-test" });

      // Arm alternation continues over E's first mails: one E first mail is filed -> B, then A.
      assertEq(m.nextGardssalgOutreachSubjectArm(rfbDb as any), "B", "AK2-9: alternation counts E's first mails (1 filed -> next is B)");
      const sA = await send("syn-fresh-a");
      renameDryRun("<first-syn-fresh-a@resend.dev>");
      const sB = await send("syn-fresh-b");
      renameDryRun("dry-run-syn-fresh-b"); // not a usable Message-ID: no thread for its later rounds
      assertEq(
        [sA.status, sA.template, sA.subject_arm, sB.status, sB.template, sB.subject_arm],
        ["sent", "personal-v7-synlighet", "B", "sent", "personal-v7-synlighet", "A"],
        "AK2-10: both first contacts sent with personal-v7-synlighet, arms alternate B then A",
      );
      const fA = filedOut("syn-fresh-a")[0];
      const fB = filedOut("syn-fresh-b")[0];
      assertEq(
        [fA?.subject, fA?.body_text],
        [
          "Spørsmål om besøk hos syn-fresh-a",
          fill(APPROVED_FIRST, { type_flertall: "siderier", navn: "syn-fresh-a", url: pUrl("syn-fresh-a"), eier_url: eUrl("syn-fresh-a"), mobil: MOBIL }),
        ],
        "AK1-5: the filed first contact (arm B) is the approved text, {type_flertall} from producer_type",
      );
      assertEq(
        [fB?.subject, fB?.body_text],
        [
          "Jeg vil gjøre syn-fresh-b lettere å finne",
          fill(APPROVED_FIRST, { type_flertall: FALLBACK, navn: "syn-fresh-b", url: pUrl("syn-fresh-b"), eier_url: eUrl("syn-fresh-b"), mobil: MOBIL }),
        ],
        "AK1-6: the filed first contact (arm A) uses the new subject; producer_type NULL -> fallback",
      );
      const metaA = JSON.parse(fA?.raw_metadata ?? "{}");
      assertEq([metaA.template, metaA.subject_arm, metaA.touch_round], ["personal-v7-synlighet", "B", 1], "AK3-1: CRM metadata names template, arm and round 1");
      const logTpl = expDb
        .prepare(`SELECT template FROM experience_outreach_sent_log WHERE provider_id = ? AND is_test = 0`)
        .get("syn-fresh-a") as { template: string };
      assertEq(logTpl.template, "personal-v7-synlighet", "AK3-2: the sent log carries the template name");
      assertEq(m.nextGardssalgOutreachSubjectArm(rfbDb as any), "B", "AK2-11: three first mails filed (E + 2 new) -> next is B");

      // ── AK2: round 2 threads on the first subject actually sent ──
      const r2E = await send("syn-e");
      renameDryRun("dry-run-syn-e-r2");
      const r2ENo = await send("syn-e-nothread");
      renameDryRun("dry-run-syn-e-nothread-r2");
      const eRows = filedOut("syn-e");
      const eNoRows = filedOut("syn-e-nothread");
      assertEq(
        [r2E.status, r2E.template, r2E.threaded, eRows[1]?.subject, JSON.parse(eRows[1]?.raw_metadata ?? "{}").in_reply_to],
        ["sent", "personal-v8-round2", true, "Re: Har vi riktig info om syn-e?", "<first-syn-e@resend.dev>"],
        "AK2-12: an E producer's round 2 threads on E's subject (unchanged)",
      );
      assertEq(
        [r2ENo.status, r2ENo.threaded, eNoRows[0]?.subject],
        ["sent", false, "Har vi riktig info om syn-e-nothread?"],
        "AK2-13: an E producer without a usable first mail still gets E's subject A (unchanged)",
      );

      // Move the new first contacts past the cooldown: round 2 for them.
      expDb.prepare(`UPDATE experience_outreach_sent_log SET sent_at = ? WHERE provider_id IN ('syn-fresh-a', 'syn-fresh-b')`).run(daysAgoIso(45));
      const elig2: any[] = m.computeGardssalgOutreachSendEligibility(expDb, ["syn-fresh-a", "syn-fresh-b"], { skipRecipientDedupe: true });
      assertEq(elig2.map((e) => [e.touch_round, e.template]), [[2, "personal-v8-round2"], [2, "personal-v8-round2"]], "AK2-14: after the new first contact, round 2 is personal-v8-round2");
      const r2A = await m.sendGardssalgOutreachToEligibleProvider(expDb, elig2[0], { template: elig2[0].template, isTest: false, source: "synlighet-first-test" });
      renameDryRun("dry-run-syn-fresh-a-r2");
      const r2B = await m.sendGardssalgOutreachToEligibleProvider(expDb, elig2[1], { template: elig2[1].template, isTest: false, source: "synlighet-first-test" });
      renameDryRun("dry-run-syn-fresh-b-r2");
      const aRows = filedOut("syn-fresh-a");
      const bRows = filedOut("syn-fresh-b");
      const round2Expected = (slug: string) =>
        email.renderGardssalgOutreachVariant("personal-v8-round2", slug, pUrl(slug), { monthPhrase: "tidligere denne måneden", firstSubject: null }).text;
      assertEq(
        [r2A.threaded, aRows[1]?.subject, JSON.parse(aRows[1]?.raw_metadata ?? "{}").in_reply_to],
        [true, "Re: Spørsmål om besøk hos syn-fresh-a", "<first-syn-fresh-a@resend.dev>"],
        "AK2-15: round 2 threads as Re: <the new first contact's subject>",
      );
      assertEq(
        [r2B.threaded, bRows[1]?.subject],
        [false, "Jeg vil gjøre syn-fresh-b lettere å finne"],
        "AK2-16: without a usable first mail, round 2 falls back to the new subject A (the text the producer got first)",
      );
      assertEq(
        [aRows[1]?.body_text?.split("\n\n").slice(2).join("\n\n"), bRows[1]?.body_text?.split("\n\n").slice(2).join("\n\n")],
        [round2Expected("syn-fresh-a").split("\n\n").slice(2).join("\n\n"), round2Expected("syn-fresh-b").split("\n\n").slice(2).join("\n\n")],
        "AK2-17: round 2 text unchanged (apart from {måned}, which follows the first send date)",
      );

      // ── AK3: measurement ──
      const meas: any = m.computeGardssalgV4Measurement(expDb, rfbDb as any, { days: 60 });
      assertEq(
        [meas.summary.first.sends, meas.summary.first_synlighet.sends, meas.summary.followup.sends],
        [1, 2, 0],
        "AK3-3: summary keeps E (`first`) and the new first contact (`first_synlighet`) apart",
      );
      assertEq(
        [
          meas.summary.first_by_arm["personal-v7-synlighet"].A.sends,
          meas.summary.first_by_arm["personal-v7-synlighet"].B.sends,
          meas.summary.first_by_arm["personal-v4"].A.sends,
          meas.summary.first_by_arm["personal-v4"].B.sends,
        ],
        [1, 1, 1, 0],
        "AK3-4: first contacts per template and subject arm",
      );
      assertEq(
        meas.sends.filter((s: any) => s.template === "personal-v7-synlighet").map((s: any) => [s.provider_id, s.arm]).sort(),
        [["syn-fresh-a", "B"], ["syn-fresh-b", "A"]],
        "AK3-5: each new first contact is a row in `sends` with its arm",
      );
      assertEq(
        [meas.by_round["1"]?.sends, meas.by_round["1"]?.templates, meas.by_round["2"]?.templates],
        [3, ["personal-v4", "personal-v7-synlighet"], ["personal-v8-round2"]],
        "AK3-6: by_round[1] counts the new template as a first contact next to E",
      );
    } catch (err) {
      failed++;
      failures.push(`✗ synlighet-first suite threw: ${(err as Error)?.stack ?? err}`);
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
  runOpplevelserGardssalgOutreachSynlighetFirstTests({ log: true }).then((summary) => {
    console.log(`\n${summary.passed} passed, ${summary.failed} failed`);
    for (const f of summary.failures) console.log(f);
    process.exit(summary.failed > 0 ? 1 : 0);
  });
}
