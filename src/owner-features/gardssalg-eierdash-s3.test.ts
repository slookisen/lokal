/**
 * gardssalg-eierdash-s3.test.ts — dev-request 2026-11-24-opplevagent-
 * eierdashbord-lyst-tema-og-testfunn, slice 3 («Forklaring på
 * oppmøteknappene»; texts approved verbatim, board decision T4, 2026-12-06).
 *
 * Covers:
 *   (m) «Mine besøk» page (renderGardssalgMineBesokPage):
 *       1. a confirmed visit still ahead shows visits.attended.hint;
 *       2. a confirmed visit after its time shows «Møtte» / «Møtte ikke»
 *          and not the hint;
 *       3. pending, suggested, declined, expired and cancelled visits do not
 *          show the hint.
 *   (e) producer e-mail «Gjesten aksepterte det nye tidspunktet»
 *       (sendGuestDecisionToProducer, accepted):
 *       4. owner dashboard on (GARDSSALG_OWNER_DASHBOARD_ENABLED=1 + a live
 *          claim) → the new sentence, not the old;
 *       5. dashboard off (flag unset, or flag on without a claim) → the old
 *          sentence, not the new. The text e-mail is unchanged either way.
 *
 * Fixtures: in-memory experiences DB (example.no), stubbed mailer.
 * Exported runGardssalgEierdashS3Tests({log}) -> TestSummary; wired into
 * tests/test.ts. Standalone: npx tsx src/owner-features/gardssalg-eierdash-s3.test.ts
 */

import type { GardssalgBooking } from "../services/booking-store";
import { GARDSSALG_VISITS_TEXTS, renderGardssalgMineBesokPage } from "./gardssalg-mine-besok";

export interface TestSummary {
  passed: number;
  failed: number;
  failures: string[];
}

const HINT = "Etter besøket registrerer du her om gjesten møtte.";
const MAIL_NEW = "Etter besøket registrerer du oppmøte under «Mine besøk» i eierportalen.";
const MAIL_OLD = "Bekreft oppmøte etter besøket via lenken i den opprinnelige e-posten.";

const NOW = new Date("2026-12-07T12:00:00.000Z");
const HOUR = 3600_000;
const at = (h: number): string => new Date(NOW.getTime() + h * HOUR).toISOString();

let seq = 0;
function booking(over: Partial<GardssalgBooking> = {}): GardssalgBooking {
  seq++;
  return {
    booking_id: `s3-${seq}`,
    experience_id: null,
    provider_id: "s3-prov",
    slot_at: at(48),
    party_size: 2,
    guest_name: "Kari Nordmann",
    guest_email: "kari@example.no",
    guest_phone: null,
    booking_ref: `GS3-${String(seq).padStart(4, "0")}`,
    confirm_token: `s3ctok${seq}`,
    source: "web",
    status: "reserved",
    resolved_by: null,
    resolved_at: null,
    commission_rate: null,
    billable: 0,
    notes: null,
    created_at: at(-24),
    pre_status: "awaiting_provider",
    respond_token: `s3rtok${seq}`,
    respond_token_expires_at: at(24),
    respond_token_used_at: null,
    suggested_slot_at: null,
    guest_decision_token: null,
    guest_status_token: `s3gtok${seq}`,
    reminder_sent_at: null,
    expired_guest_notified_at: null,
    is_test: 0,
    ...over,
  } as GardssalgBooking;
}

function card(html: string, ref: string): string {
  const start = html.indexOf(`data-booking-ref="${ref}"`);
  if (start < 0) return "";
  return html.slice(start, html.indexOf("</li>", start));
}

export async function runGardssalgEierdashS3Tests(opts: { log?: boolean } = {}): Promise<TestSummary> {
  const log = opts.log ?? false;
  let passed = 0;
  let failed = 0;
  const failures: string[] = [];
  const check = (name: string, cond: boolean, detail = ""): void => {
    if (cond) {
      passed++;
      if (log) console.log(`  ✓ ${name}`);
    } else {
      failed++;
      failures.push(detail ? `${name} — ${detail}` : name);
      if (log) console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ""}`);
    }
  };

  // ── (m) «Mine besøk» ─────────────────────────────────────────────────────
  check("m0: visits.attended.hint is the approved text verbatim", GARDSSALG_VISITS_TEXTS["visits.attended.hint"] === HINT);
  {
    const confirmedAhead = booking({ pre_status: "provider_confirmed", respond_token_used_at: at(-2), slot_at: at(30) });
    const legacyAhead = booking({ respond_token: null, respond_token_expires_at: null, pre_status: null as any, slot_at: at(10) });
    const confirmedPast = booking({ pre_status: "provider_confirmed", respond_token_used_at: at(-40), slot_at: at(-2) });
    const pending = booking({ pre_status: "awaiting_provider", slot_at: at(72) });
    const suggested = booking({ pre_status: "time_suggested", suggested_slot_at: at(80), slot_at: at(70) });
    const declined = booking({ pre_status: "provider_declined", respond_token_used_at: at(-2), slot_at: at(50) });
    const expired = booking({ pre_status: "expired", slot_at: at(60) });
    const cancelled = booking({ status: "cancelled", pre_status: "provider_confirmed", slot_at: at(20) });
    const all = [confirmedAhead, legacyAhead, confirmedPast, pending, suggested, declined, expired, cancelled];
    const html = renderGardssalgMineBesokPage(all, NOW, { actionPath: "/test/besok/handling" });

    const cA = card(html, confirmedAhead.booking_ref);
    check("m1: confirmed upcoming visit shows the hint", cA.includes(`<p class="besok-hint">${HINT}</p>`), cA);
    check("m1: confirmed upcoming visit has no Møtte/Møtte ikke buttons", !cA.includes('data-action="attended"') && !cA.includes('data-action="no_show"'));
    check("m1: the hint appears exactly once on the card", cA.split(HINT).length === 2);
    check("m1b: a legacy (pre-answer-loop) confirmed visit ahead shows the hint", card(html, legacyAhead.booking_ref).includes(HINT));

    const cP = card(html, confirmedPast.booking_ref);
    check("m2: confirmed visit after its time shows «Møtte»", cP.includes('data-action="attended">Møtte</button>'), cP);
    check("m2: confirmed visit after its time shows «Møtte ikke»", cP.includes('data-action="no_show">Møtte ikke</button>'));
    check("m2: confirmed visit after its time has no hint", !cP.includes(HINT));

    for (const [name, b] of [["pending", pending], ["suggested", suggested], ["declined", declined], ["expired", expired], ["cancelled", cancelled]] as const) {
      const c = card(html, b.booking_ref);
      check(`m3: ${name} visit card is rendered`, c.length > 0);
      check(`m3: ${name} visit shows no hint`, !c.includes(HINT));
    }
    check("m4: the hint appears only on the two confirmed upcoming cards", html.split(HINT).length === 3);
  }

  // ── (e) producer e-mail: the guest accepted the new time ─────────────────
  const { withEmailFixture } = require("../services/gardssalg-email-texts.test") as
    typeof import("../services/gardssalg-email-texts.test");
  const PROVIDER_ID = "et-p1"; // the fixture producer of withEmailFixture
  const prevFlag = process.env.GARDSSALG_OWNER_DASHBOARD_ENABLED;
  try {
    await withEmailFixture(async () => {
      // gardssalg-claim reads the fixture's fresh db-factory: load it fresh too.
      const restore = (require("../../tests/module-cache") as typeof import("../../tests/module-cache")).swapOutModules([
        require.resolve("../services/gardssalg-claim"),
      ]);
      try {
        const emailSvc = (require("../services/email-service") as typeof import("../services/email-service")).emailService as any;
        const bs = require("../services/booking-store") as typeof import("../services/booking-store");
        const db = (require("../database/db-factory") as typeof import("../database/db-factory")).getDb("experiences");
        const origSend = emailSvc.sendEmail;
        let last: { html: string; text: string; subject: string } | null = null;
        emailSvc.sendEmail = async (o: any) => {
          last = { html: String(o.htmlContent ?? ""), text: String(o.textContent ?? ""), subject: String(o.subject ?? "") };
          return { success: true, messageId: "stub" };
        };
        const send = async () => {
          last = null;
          const b = booking({
            provider_id: PROVIDER_ID, booking_ref: "GS3-MAIL", pre_status: "provider_confirmed", respond_token_used_at: at(-1), slot_at: at(48),
          });
          await bs.sendGuestDecisionToProducer(b, true);
          return last as { html: string; text: string; subject: string } | null;
        };
        try {
          // 5a. flag unset → old sentence.
          delete process.env.GARDSSALG_OWNER_DASHBOARD_ENABLED;
          const off = await send();
          check("e5: dashboard off — the e-mail is sent", !!off);
          check("e5: dashboard off — old attendance sentence", !!off && off.html.includes(`<p>${MAIL_OLD}</p>`));
          check("e5: dashboard off — no new sentence", !!off && !off.html.includes(MAIL_NEW) && !off.text.includes(MAIL_NEW));

          // 5b. flag on, no claim → the owner cannot open the dashboard → old sentence.
          process.env.GARDSSALG_OWNER_DASHBOARD_ENABLED = "1";
          const unclaimed = await send();
          check("e5b: flag on without a live claim — old sentence", !!unclaimed && unclaimed.html.includes(MAIL_OLD) && !unclaimed.html.includes(MAIL_NEW));

          // 4. flag on + live claim → new sentence.
          db.prepare(
            `INSERT INTO gardssalg_claims (id, provider_id, email, email_source, token, used, created_at, expires_at)
             VALUES ('gsc_s3', ?, 'eier@et-testsideri.example.no', 'verified_domain_address', 'tok-s3', 1, datetime('now'), datetime('now','+7 days'))`,
          ).run(PROVIDER_ID);
          const on = await send();
          check("e4: dashboard on — the e-mail is sent", !!on);
          check("e4: dashboard on — new attendance sentence", !!on && on.html.includes(`<p>${MAIL_NEW}</p>`), on?.html ?? "");
          check("e4: dashboard on — no old sentence", !!on && !on.html.includes(MAIL_OLD));
          check("e4: dashboard on — subject unchanged", !!on && !!off && on.subject === off.subject);
          check("e4: dashboard on — text e-mail unchanged (no attendance line)", !!on && !!off && on.text === off.text);

          // pilot mode without the allowlist entry → old sentence.
          process.env.GARDSSALG_OWNER_DASHBOARD_ENABLED = "pilot";
          const prevAllow = process.env.OWNER_FEATURES_ALLOWED_SUBJECTS;
          process.env.OWNER_FEATURES_ALLOWED_SUBJECTS = "gardssalg:some-other-producer";
          const pilotOut = await send();
          process.env.OWNER_FEATURES_ALLOWED_SUBJECTS = `gardssalg:${PROVIDER_ID}`;
          const pilotIn = await send();
          if (prevAllow === undefined) delete process.env.OWNER_FEATURES_ALLOWED_SUBJECTS;
          else process.env.OWNER_FEATURES_ALLOWED_SUBJECTS = prevAllow;
          check("e5c: pilot mode, producer not on the allowlist — old sentence", !!pilotOut && pilotOut.html.includes(MAIL_OLD) && !pilotOut.html.includes(MAIL_NEW));
          check("e4b: pilot mode, producer on the allowlist (claimed) — new sentence", !!pilotIn && pilotIn.html.includes(MAIL_NEW) && !pilotIn.html.includes(MAIL_OLD));
        } finally {
          emailSvc.sendEmail = origSend;
        }
      } finally {
        restore();
      }
    });
  } catch (err: any) {
    check("e: e-mail fixture ran without error", false, String(err?.stack || err));
  } finally {
    if (prevFlag === undefined) delete process.env.GARDSSALG_OWNER_DASHBOARD_ENABLED;
    else process.env.GARDSSALG_OWNER_DASHBOARD_ENABLED = prevFlag;
  }

  return { passed, failed, failures };
}

if (require.main === module) {
  runGardssalgEierdashS3Tests({ log: true }).then((r) => {
    console.log(`\n${r.passed} passed, ${r.failed} failed`);
    if (r.failed > 0) {
      for (const f of r.failures) console.log("  - " + f);
      process.exit(1);
    }
  });
}
