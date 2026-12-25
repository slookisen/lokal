/**
 * opplevelser-gardssalg-outreach-round4-a3.test.ts — dev-request
 * 2026-11-15-opplevagent-fem-henvendelser, slice A3 (text for round 4):
 *   AK-a — `personal-v6-round4` renders byte-identical with «Runde 4 (godkjent)» in
 *          marketing-drafts/2026-12-04-utkast-opplevagent-synlighet-forste-henvendelse-og-
 *          runde-4.md (fenced text embedded below, placeholders filled); missing
 *          producer_type -> «bryggerier og destillerier». {type_flertall} mapping per value.
 *   AK-b — 3 real sends (last round 3, past cooldown) -> eligible at round 4 with
 *          personal-v6-round4 in daily-prep; the send threads like rounds 2/3 and files
 *          the approved text. Round 4 is the last (Daniel live 2026-12-05 12:15Z): cap 4,
 *          so 4 real sends -> max_touch_reached, nothing reserved.
 *   AK-c — round 4 is not a promise template; an unknown name never falls back to standard.
 *   AK-d — the v4 measurement's `by_round` counts round-4 sends.
 *
 * Exported runOpplevelserGardssalgOutreachRound4A3Tests({log}) -> TestSummary;
 * wired into tests/test.ts. Standalone:
 * npx tsx src/routes/opplevelser-gardssalg-outreach-round4-a3.test.ts
 */

import { createHash } from "crypto";

export interface TestSummary {
  passed: number;
  failed: number;
  failures: string[];
}

// Verbatim fenced text (code fence content, byte for byte) of «Runde 4 (godkjent)».
const APPROVED_ROUND4 = `Hei,

Opplevagent har en egen del for norske {type_flertall} som tar imot besøk, og {navn} har allerede en gratis side der. Dette får dere ut av den:

– Dere kan bli funnet når folk spør Google, ChatGPT og lignende tjenester om {type_flertall} de kan besøke.
– Dere styrer teksten, åpningstidene og varene selv, uten passord.
– Dere ser hvor mange som har vært inne på siden.
– Dere kan selv slå på besøksforespørsler, og svare ja eller nei på e-post.

Siden deres: {profileUrl}
Ta den over her: {eier_url}

Ett spørsmål uansett: tar dere imot besøk? Svar «ja» eller «nei», så fører jeg det inn.

Vil dere ikke stå der, svarer dere «fjern».

Vennlig hilsen
Daniel Fredriksen

Slik behandler jeg opplysningene: https://opplevagent.no/personvern`;
// sha256 of the fence content in the markdown file (guards this constant against edits).
const APPROVED_ROUND4_SHA256 = "91dafb880d8874220b5377ad0f9318778e5472834b86cf4fd548e966571ec81e";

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

export function runOpplevelserGardssalgOutreachRound4A3Tests(opts: { log?: boolean } = {}): Promise<TestSummary> {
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

      // ── AK-a: {type_flertall} mapping (every producer_type value in DRINK_PRODUCER_TYPES) ──
      const corridor = require("../services/route-corridor-service") as typeof import("../services/route-corridor-service");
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
      assertEq(
        Array.from(corridor.DRINK_PRODUCER_TYPES).sort(),
        Object.keys(expectedWord).sort(),
        "map0: the mapping covers exactly DRINK_PRODUCER_TYPES",
      );
      for (const [t, w] of Object.entries(expectedWord)) {
        assertEq(email.gardssalgOutreachTypeFlertall(t), w, `map1: ${t} -> ${w}`);
      }
      assertEq(
        [
          email.gardssalgOutreachTypeFlertall(" Bryggeri "),
          email.gardssalgOutreachTypeFlertall("VINGÅRD"),
        ],
        ["bryggerier", "vingårder"],
        "map2: trimmed and case-insensitive",
      );
      const FALLBACK = "bryggerier og destillerier";
      assertEq(email.GARDSSALG_OUTREACH_TYPE_FLERTALL_FALLBACK, FALLBACK, "map3: fallback constant");
      assertEq(
        [null, undefined, "", "   ", "gardsbutikk", "annet", "test-gardssalg", "ikke-en-gyldig-type", "toString", "__proto__"].map((t) =>
          email.gardssalgOutreachTypeFlertall(t as string | null | undefined),
        ),
        Array(10).fill(FALLBACK),
        "map4: null/missing/unknown/non-drink type -> «bryggerier og destillerier»",
      );

      // ── AK-a: golden text ──
      assertEq(createHash("sha256").update(APPROVED_ROUND4, "utf8").digest("hex"), APPROVED_ROUND4_SHA256, "AKa0: embedded approved text matches the markdown fence (sha256)");
      const profileUrl = "https://opplevagent.no/kategori/gardssalg/produsent/testgard";
      const eierUrl = "https://opplevagent.no/kategori/gardssalg/eier/testgard";
      const r4 = email.renderGardssalgOutreachVariant("personal-v6-round4", "Testgård AS", profileUrl, { eierUrl, producerType: "sideri" });
      assertEq(
        r4.text,
        fill(APPROVED_ROUND4, { type_flertall: "siderier", navn: "Testgård", profileUrl, eier_url: eierUrl }),
        "AKa1: round-4 body byte-identical with «Runde 4 (godkjent)»",
      );
      assertEq(r4.html, undefined, "AKa2: round 4 is plain text only");
      const r4NoType = email.renderGardssalgOutreachVariant("personal-v6-round4", "Testgård AS", profileUrl, {});
      assertEq(
        r4NoType.text,
        fill(APPROVED_ROUND4, { type_flertall: FALLBACK, navn: "Testgård", profileUrl, eier_url: eierUrl }),
        "AKa3: no producer_type -> «bryggerier og destillerier»; {eier_url} derived from the profile URL",
      );
      assertEq(/\{[a-z_]+\}/.test(r4.text) || /\{[a-z_]+\}/.test(r4NoType.text), false, "AKa4: no placeholder left");
      assertEq(
        [
          email.renderGardssalgOutreachVariant("personal-v6-round4", "Testgård AS", profileUrl, { firstSubject: "Har vi riktig info om Testgård?" }).subject,
          email.renderGardssalgOutreachVariant("personal-v6-round4", "Testgård AS", profileUrl, { firstSubject: "Re: Spørsmål om besøk hos Testgård" }).subject,
          email.renderGardssalgOutreachVariant("personal-v6-round4", "Testgård AS", profileUrl, { firstSubject: null }).subject,
        ],
        ["Re: Har vi riktig info om Testgård?", "Re: Spørsmål om besøk hos Testgård", "Har vi riktig info om Testgård?"],
        "AKa5: subject `Re: <first subject>` when the first mail exists, else subject A",
      );

      // ── AK-c: constants and no fallback ──
      assertEq(
        [1, 2, 3, 4, 5].map((r) => m.GARDSSALG_OUTREACH_TEMPLATE_BY_ROUND[r] ?? null),
        ["personal-v7-synlighet", "personal-v8-round2", "personal-v8-round3", "personal-v6-round4", null],
        "AKc1: round 4 -> personal-v6-round4; no round 5 (round 1 personal-v7-synlighet since 2026-12-08)",
      );
      assertEq(m.GARDSSALG_OUTREACH_MAX_TOUCHES, 4, "AKc1b: cap is 4 (round 4 is the last)");
      assertEq(m.GARDSSALG_OUTREACH_PROMISE_TEMPLATES.has("personal-v6-round4"), false, "AKc2: round 4 is not a promise template");
      assertEq(email.GARDSSALG_OUTREACH_FOLLOWUP_TEMPLATES.has("personal-v6-round4"), true, "AKc3: round 4 is sent in the first mail's thread");
      assertEq(
        [email.isGardssalgOutreachTemplate("personal-v6-round4"), email.isGardssalgOutreachTemplate("personal-v6-round5")],
        [true, false],
        "AKc4: known-template set has round 4, not a round-5 name",
      );
      let unknownErr: unknown = null;
      let unknownOut: unknown = null;
      try {
        unknownOut = email.renderGardssalgOutreachVariant("personal-v6-round5" as any, "Testgård AS", profileUrl, {});
      } catch (err) {
        unknownErr = err;
      }
      assertEq(
        [unknownOut, unknownErr instanceof email.UnknownGardssalgOutreachTemplateError],
        [null, true],
        "AKc5: an unknown template name throws, never falls back to standard",
      );

      // ── Fixture helpers ──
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
          id, navn: id, org_nr: String(510000000 + seq), epost: `post@${domain}`, producer_type: producerType,
          hjemmeside: `https://${domain}`, about_text: REALISTIC_ABOUT_TEXT, slug: id,
          field_provenance: JSON.stringify({
            ...VERIFIED_PROVENANCE,
            epost: [{ source_type: "registry", value: `post@${domain}`, source_url: `https://data.brreg.no/enhetsregisteret/api/enheter/${510000000 + seq}` }],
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
      const sentLogCount = (): number =>
        (expDb.prepare(`SELECT COUNT(*) AS n FROM experience_outreach_sent_log`).get() as { n: number }).n;
      const reasonOf = (e: any) => (e.eligible ? "eligible" : e.reason);
      const daysAgoIso = (d: number) => new Date(Date.now() - d * 86400_000).toISOString();

      // ── AK-b: round 4 eligible; 4 sends capped ──
      // a3-r4: three real sends, the first one in the CRM with a real Message-ID -> threads.
      const eR4 = mk("a3-r4", "sideri");
      addLog("a3-r4", eR4, 150, "personal-v4");
      addLog("a3-r4", eR4, 100, "personal-v5-round2");
      addLog("a3-r4", eR4, 60, "personal-v5-round3");
      rfbDb.prepare(
        `INSERT INTO crm_contacts (id, type, agent_id, provider_id, email, name, status, vertical_id)
         VALUES ('a3-c-1', 'producer', NULL, NULL, ?, 'Kontakt', 'active', 'experiences')`,
      ).run(eR4);
      rfbDb.prepare(
        `INSERT INTO crm_threads (id, contact_id, subject, status, category, vertical_id)
         VALUES ('opplevagent-outreach-a3-r4', 'a3-c-1', 'Henvendelse', 'new', 'marketing', 'experiences')`,
      ).run();
      rfbDb.prepare(
        `INSERT INTO crm_messages
           (id, thread_id, direction, from_email, to_emails, subject, body_text, sent_at, raw_metadata, delivery_status, vertical_id)
         VALUES ('<first-a3-r4@resend.dev>', 'opplevagent-outreach-a3-r4', 'out', 'kontakt@opplevagent.no', ?, 'Har vi riktig info om a3-r4?', 'E', ?, ?, 'sent', 'experiences')`,
      ).run(JSON.stringify([eR4]), daysAgoIso(150), JSON.stringify({ template: "personal-v4", provider_id: "a3-r4" }));
      // a3-r4-notype: three real sends, producer_type NULL, no first mail in the CRM.
      const eNoType = mk("a3-r4-notype", null);
      addLog("a3-r4-notype", eNoType, 150, "personal-v4");
      addLog("a3-r4-notype", eNoType, 100, "personal-v5-round2");
      addLog("a3-r4-notype", eNoType, 60, "personal-v5-round3");
      // a3-r5: four real sends -> cap 4 reached.
      const eR5 = mk("a3-r5", "bryggeri");
      addLog("a3-r5", eR5, 200, "personal-v4");
      addLog("a3-r5", eR5, 150, "personal-v5-round2");
      addLog("a3-r5", eR5, 100, "personal-v5-round3");
      addLog("a3-r5", eR5, 60, "personal-v6-round4");

      const ids = ["a3-r4", "a3-r4-notype", "a3-r5"];
      const beforeElig = sentLogCount();
      const elig = m.computeGardssalgOutreachSendEligibility(expDb, ids, { skipRecipientDedupe: true });
      assertEq(elig.map(reasonOf), ["eligible", "eligible", "max_touch_reached"], "AKb1: round 4 eligible; 4 real sends max_touch_reached");
      const r4Elig: any = elig[0];
      assertEq([r4Elig.touch_round, r4Elig.template], [4, "personal-v6-round4"], "AKb2: round 4 uses personal-v6-round4");

      const prep = m.computeGardssalgOutreachDailyPrep(expDb);
      const cand: any = prep.response.candidates.find((c: any) => c.provider_id === "a3-r4");
      const selR4: any = prep.selected.find((s) => s.provider_id === "a3-r4");
      assertEq([cand?.touch_round, selR4?.touch_round, selR4?.template], [4, 4, "personal-v6-round4"], "AKb3: daily-prep candidate at round 4 with personal-v6-round4");
      const exReason = new Map(prep.response.excluded.map((x: any) => [x.provider_id, x.reason]));
      assertEq(exReason.get("a3-r5"), "max_touch_reached", "AKb4: daily-prep shows 4 real sends as max_touch_reached");
      assertEq(prep.selected.some((s) => s.provider_id === "a3-r5"), false, "AKb5: a producer with 4 sends is never selected");
      assertEq(sentLogCount(), beforeElig, "AKb6: eligibility and daily-prep reserve nothing");

      // The send helper still refuses a round the table has no template for (no round 5):
      // skipped, no reservation.
      const r5Skip = await m.sendGardssalgOutreachToEligibleProvider(
        expDb,
        { ...r4Elig, provider_id: "a3-r5", epost: eR5, navn: "a3-r5", slug: "a3-r5", touch_round: 5, template: undefined as any },
        { template: m.GARDSSALG_OUTREACH_TEMPLATE_BY_ROUND[5] as any, isTest: false, source: "round4-a3-test" },
      );
      assertEq([r5Skip.status, r5Skip.reason], ["skipped", "no_template_for_touch"], "AKb7: send helper skips a round without a template (no round 5)");
      assertEq(sentLogCount(), beforeElig, "AKb8: no sent-log row written");

      // Round-4 send (dry-run transport): reserves, files the exact text, threads on the first mail.
      const sent = await m.sendGardssalgOutreachToEligibleProvider(expDb, r4Elig, { template: r4Elig.template, isTest: false, source: "round4-a3-test" });
      assertEq([sent.status, sent.template, sent.threaded], ["sent", "personal-v6-round4", true], "AKb9: round-4 send is sent and threaded");
      const logRow = expDb
        .prepare(`SELECT template FROM experience_outreach_sent_log WHERE provider_id = ? AND is_test = 0 ORDER BY id DESC LIMIT 1`)
        .get("a3-r4") as { template: string };
      assertEq(logRow.template, "personal-v6-round4", "AKb10: sent log carries personal-v6-round4");
      const filed = rfbDb
        .prepare(`SELECT subject, body_text, raw_metadata FROM crm_messages WHERE thread_id = ? AND direction = 'out' AND raw_metadata LIKE '%personal-v6-round4%'`)
        .get("opplevagent-outreach-a3-r4") as { subject: string; body_text: string; raw_metadata: string };
      assertEq(
        filed?.body_text,
        fill(APPROVED_ROUND4, {
          type_flertall: "siderier",
          navn: "a3-r4",
          profileUrl: "https://opplevagent.no/kategori/gardssalg/produsent/a3-r4",
          eier_url: "https://opplevagent.no/kategori/gardssalg/eier/a3-r4",
        }),
        "AKb11: the filed round-4 body is the approved text, {type_flertall} from producer_type",
      );
      const filedMeta = JSON.parse(filed?.raw_metadata ?? "{}");
      assertEq(
        [filed?.subject, filedMeta.touch_round, filedMeta.in_reply_to],
        ["Re: Har vi riktig info om a3-r4?", 4, "<first-a3-r4@resend.dev>"],
        "AKb12: Re: <first subject>, touch_round 4, In-Reply-To the first mail",
      );
      // The dry-run transport answers messageId 'DRY_RUN' for every send; rename the filed
      // row so the next dry-run send is not dropped as a duplicate message id.
      rfbDb.prepare(`UPDATE crm_messages SET id = 'dry-run-a3-r4' WHERE id = 'DRY_RUN'`).run();

      const noTypeElig: any = elig[1];
      const sentNoType = await m.sendGardssalgOutreachToEligibleProvider(expDb, noTypeElig, { template: noTypeElig.template, isTest: false, source: "round4-a3-test" });
      assertEq([sentNoType.status, sentNoType.threaded], ["sent", false], "AKb13: round 4 without a usable first mail goes out as a new mail");
      const filedNoType = rfbDb
        .prepare(`SELECT subject, body_text FROM crm_messages WHERE thread_id = ? AND direction = 'out'`)
        .get("opplevagent-outreach-a3-r4-notype") as { subject: string; body_text: string };
      assertEq(
        [filedNoType?.subject, filedNoType?.body_text],
        [
          "Har vi riktig info om a3-r4-notype?",
          fill(APPROVED_ROUND4, {
            type_flertall: FALLBACK,
            navn: "a3-r4-notype",
            profileUrl: "https://opplevagent.no/kategori/gardssalg/produsent/a3-r4-notype",
            eier_url: "https://opplevagent.no/kategori/gardssalg/eier/a3-r4-notype",
          }),
        ],
        "AKb14: producer_type NULL -> «bryggerier og destillerier»; subject A",
      );
      rfbDb.prepare(`UPDATE crm_messages SET id = 'dry-run-a3-r4-notype' WHERE id = 'DRY_RUN'`).run();

      // After round 4 the producer has 4 real sends: the lane is done for it.
      expDb.prepare(`UPDATE experience_outreach_sent_log SET sent_at = ? WHERE provider_id = ? AND template = 'personal-v6-round4'`).run(daysAgoIso(50), "a3-r4");
      const after4: any = m.computeGardssalgOutreachSendEligibility(expDb, ["a3-r4"], { skipRecipientDedupe: true })[0];
      assertEq(reasonOf(after4), "max_touch_reached", "AKb15: after round 4 the producer is max_touch_reached (cap 4)");

      // ── AK-d: the per-round measurement counts round-4 sends ──
      const measurement = m.computeGardssalgV4Measurement(expDb, rfbDb as any, { days: 30 });
      const byRound4: any = (measurement.by_round as Record<string, any>)["4"];
      assertEq([byRound4?.sends, byRound4?.templates], [2, ["personal-v6-round4"]], "AKd1: by_round[4] counts both round-4 sends under personal-v6-round4");
      assertEq(measurement.summary.total_sends, 0, "AKd2: the v4 summary (texts E/F only) is unchanged by round-4 sends");
    } catch (err) {
      failed++;
      failures.push(`✗ round4-a3 suite threw: ${(err as Error)?.stack ?? err}`);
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
  runOpplevelserGardssalgOutreachRound4A3Tests({ log: true }).then((summary) => {
    console.log(`\n${summary.passed} passed, ${summary.failed} failed`);
    for (const f of summary.failures) console.log(f);
    process.exit(summary.failed > 0 ? 1 : 0);
  });
}
