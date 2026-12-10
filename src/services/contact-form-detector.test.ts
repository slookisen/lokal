/**
 * contact-form-detector.test.ts — pure unit tests for dev-request
 * 2026-10-03-rfb-kontaktskjema-henvendelser, slice 1: the offline contact-form
 * detector and its skip reasons (services/contact-form-detector.ts). No
 * network, no DB, nothing submitted. The robots.txt case uses the existing
 * pure parser in services/product-import/robots.ts on a form action URL.
 *
 * Two ways to run:
 *   1. Standalone:  npx tsx src/services/contact-form-detector.test.ts
 *   2. Wired into the gate: tests/test.ts imports runContactFormDetectorTests().
 */

import {
  detectContactForms,
  formSkipReason,
  producerOwnHost,
  urlIsOnProducerHost,
  parseMaxLength,
  decodeEntities,
  CONTACT_FORM_MAX_HTML_CHARS,
  CONTACT_FORM_MAX_DEPTH,
  CONTACT_FORM_MAX_ELEMENTS,
  CONTACT_FORM_MAX_END_TAGS,
  CONTACT_FORM_LABEL_BUDGET_MIN,
  UNFILLABLE_ENTRY_MAX_CHARS,
  UNFILLABLE_MAX_ENTRIES,
  CONTACT_FORM_MAX_ACTION_CHARS,
  SUBMIT_ACTIONS_MAX_ENTRIES,
  FIELD_NAME_MAX_CHARS,
  CONTACT_FORM_OUTPUT_FACTOR,
  CONTACT_FORM_OUTPUT_SLACK,
  sliceUnits,
  type ContactFormField,
  type ContactFormSurvey,
  type DetectedContactForm,
} from "./contact-form-detector";
import { parseRobotsTxt, isPathAllowed } from "./product-import/robots";

export interface TestSummary {
  passed: number;
  failed: number;
  failures: string[];
}

const PAGE = "https://www.gard.no/kontakt";
const SITE = "https://www.gard.no";

function page(body: string, head = ""): string {
  return `<!doctype html><html><head><meta charset="utf-8">${head}</head><body>${body}</body></html>`;
}

const PLAIN_FORM = `
<form action="/send" method="POST" accept-charset="UTF-8">
  <label for="f-navn">Navn *</label><input id="f-navn" name="navn" type="text" required>
  <label for="f-epost">E-post *</label><input id="f-epost" name="epost" type="email" required>
  <label for="f-tlf">Telefon</label><input id="f-tlf" name="telefon" type="tel">
  <label for="f-emne">Emne</label><input id="f-emne" name="emne" type="text">
  <label for="f-firma">Firma</label><input id="f-firma" name="firma" type="text">
  <label for="f-melding">Melding *</label><textarea id="f-melding" name="melding" required>forhåndstekst <b>ikke label</b></textarea>
  <input type="hidden" name="_token" value="abc">
  <label><input type="checkbox" name="samtykke" required> Jeg godtar at opplysningene mine lagres</label>
  <label><input type="checkbox" name="nyhetsbrev"> Ja, send meg nyhetsbrev</label>
  <button type="submit">Send</button>
</form>`;

export function runContactFormDetectorTests(opts: { log?: boolean } = {}): TestSummary {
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
  function roleOf(form: DetectedContactForm | undefined, name: string): string | null {
    return form?.fields.find((f) => f.name === name)?.role ?? null;
  }
  function only(html: string, pageUrl = PAGE, site = SITE, len = 0): DetectedContactForm | undefined {
    const s = detectContactForms(html, pageUrl, site, len);
    return s.forms.length === 1 ? s.forms[0] : undefined;
  }

  // Timing guards (review r5 B3). Fixed sub-second limits flaked on the slower CI runner
  // (as in about-page-candidate.test.ts): 1.8 MB inputs took 0.3 s locally but over 2 s in the
  // full CI suite, and 2 MB inputs under load also pay extra GC. The regressions
  // they guard against are quadratic and take far longer at the input cap (one 224 KB class
  // token took 12.6 s; the fuzzed tokenizer shapes ~1 s at 40 KB). linearGuard(label, make):
  //   1. runs make(1) (the full-size input) once — under FAST_MS it passes outright;
  //   2. otherwise times make(0.25) and make(1), each as the min of 3 runs: the full size must
  //      stay under SCALE_MAX × the quarter size (≈4–6 when linear — GC on the larger heap adds
  //      some — and ≈16 when quadratic; the quarter time floored at BASE_FLOOR_MS against timer
  //      noise), and always under the absolute BACKSTOP_MS.
  // A slow runner widens the limit; a quadratic path still fails. Returns the full-size survey.
  const FAST_MS = 3_000;
  const SCALE_MAX = 10;
  const BASE_FLOOR_MS = 20;
  const BACKSTOP_MS = 30_000;
  function timed(html: string): { ms: number; survey: ContactFormSurvey } {
    const t0 = performance.now();
    const survey = detectContactForms(html, PAGE, SITE);
    return { ms: performance.now() - t0, survey };
  }
  function minMs(html: string): number {
    let best = Infinity;
    for (let i = 0; i < 3; i++) {
      const { ms } = timed(html);
      best = Math.min(best, ms);
      if (ms > BACKSTOP_MS) break; // a real regression: do not repeat a multi-second run
    }
    return best;
  }
  function linearGuard(label: string, make: (scale: number) => string): ContactFormSurvey {
    const full = make(1);
    const first = timed(full);
    if (first.ms < FAST_MS) {
      if (log) console.log(`    timing ${label}: ${full.length} chars in ${first.ms.toFixed(0)} ms`);
      assertEq(true, true, `${label}: linear (${full.length} chars)`);
      return first.survey;
    }
    const quarter = make(0.25);
    const qMs = minMs(quarter);
    const fMs = Math.min(first.ms, minMs(full));
    const ok = fMs < BACKSTOP_MS && (fMs < FAST_MS || fMs < SCALE_MAX * Math.max(qMs, BASE_FLOOR_MS));
    if (log) console.log(`    timing ${label}: ${quarter.length} chars ${qMs.toFixed(0)} ms, ${full.length} chars ${fMs.toFixed(0)} ms`);
    assertEq(ok, true, `${label}: linear (${quarter.length} chars ${qMs.toFixed(0)} ms → ${full.length} chars ${fMs.toFixed(0)} ms, limit ×${SCALE_MAX})`);
    return first.survey;
  }

  // 1. Plain same-domain contact form with Norwegian names/labels: no skip.
  {
    const s = detectContactForms(page(PLAIN_FORM), PAGE, SITE, 600);
    const f = s.forms[0];
    assertEq(s.formsTotal, 1, "plain: one form on the page");
    assertEq(s.forms.length, 1, "plain: detected as contact form");
    assertEq(s.producerDomain, "gard.no", "plain: producer domain strips www.");
    assertEq(s.pageCharset, "utf-8", "plain: page charset read from <meta charset>");
    assertEq(f?.action, "https://www.gard.no/send", "plain: relative action resolved against page URL");
    assertEq(f?.method, "post", "plain: method lower-cased");
    assertEq(f?.acceptCharset, "utf-8", "plain: accept-charset");
    assertEq(f?.captcha, false, "plain: no captcha");
    assertEq(f?.sameSiteAsProducer, true, "plain: same site");
    assertEq(f?.phoneRequired, false, "plain: phone optional");
    assertEq(f?.messageMaxLength, null, "plain: no maxlength");
    assertEq(f?.skipReason, null, "plain: no skip reason");
    assertEq(
      f?.fields.map((x) => `${x.name}:${x.role}`),
      [
        "navn:name",
        "epost:email",
        "telefon:phone",
        "emne:subject",
        "firma:company",
        "melding:message",
        "_token:hidden",
        "samtykke:consent_required_own_data",
        "nyhetsbrev:optional_checkbox",
      ],
      "plain: Norwegian field roles (navn, e-post, telefon, emne, firma, melding) + hidden + checkboxes",
    );
    assertEq(f?.fields.find((x) => x.name === "navn")?.required, true, "plain: required attr read");
    assertEq(f?.fields.find((x) => x.name === "melding")?.label, "Melding *", "plain: textarea content is not label text");
    assertEq(f?.unfillableRequired, [], "plain: nothing required that rules cannot fill");
  }

  // 2. Consent vs newsletter checkbox.
  {
    const f = only(
      page(`<form method="post"><input name="name"><input name="email" type="email"><textarea name="message"></textarea>
        <input type="checkbox" id="c1" name="gdpr" required><label for="c1">I agree that my data is stored to answer my enquiry</label>
        <input type="checkbox" id="c2" name="consent-marketing"><label for="c2">Jeg samtykker til markedsføring</label>
        <input type="checkbox" id="c3" name="terms" required><label for="c3">Jeg har lest vilkårene</label></form>`),
    );
    assertEq(roleOf(f, "gdpr"), "consent_required_own_data", "consent: required own-data box");
    assertEq(roleOf(f, "consent-marketing"), "optional_checkbox", "consent: marketing box is optional even if it says samtykke");
    assertEq(roleOf(f, "terms"), "other", "consent: required terms box is not own-data consent");
    assertEq(f?.unfillableRequired, ["terms"], "consent: required non-consent box is reported as unfillable");
    assertEq(f?.method, "post", "consent: method post");
    assertEq(f?.action, PAGE, "consent: missing action = page URL");
  }

  // 3. reCAPTCHA (widget in form, and v3 script elsewhere on the page).
  {
    const f1 = only(page(PLAIN_FORM.replace("<button", '<div class="g-recaptcha" data-sitekey="x"></div><button')));
    assertEq(f1?.captcha, true, "recaptcha: widget in form → captcha");
    assertEq(f1?.skipReason, "captcha", "recaptcha: skip reason");
    const f2 = only(page(PLAIN_FORM, '<script src="https://www.google.com/recaptcha/api.js?render=abc"></script>'));
    assertEq(f2?.skipReason, "captcha", "recaptcha v3: page script → captcha");
    const f3 = only(page(PLAIN_FORM + "<script>grecaptcha.ready(function(){})</script>"));
    assertEq(f3?.skipReason, "captcha", "recaptcha: inline grecaptcha → captcha");
    const f4 = only(page(PLAIN_FORM.replace("<button", '<input type="text" name="captcha_code"><button')));
    assertEq(f4?.skipReason, "captcha", "captcha-named field → captcha");
    assertEq(roleOf(f4, "captcha_code"), "other", "captcha-named field role other");
  }

  // 4. hCaptcha / Turnstile / Friendly Captcha.
  {
    const h = only(page(PLAIN_FORM.replace("<button", '<div class="h-captcha" data-sitekey="y"></div><button')));
    assertEq(h?.skipReason, "captcha", "hcaptcha widget → captcha");
    const h2 = only(page(PLAIN_FORM, '<script src="https://js.hcaptcha.com/1/api.js" async defer></script>'));
    assertEq(h2?.skipReason, "captcha", "hcaptcha script → captcha");
    const t = only(page(PLAIN_FORM.replace("<button", '<div class="cf-turnstile" data-sitekey="z"></div><button')));
    assertEq(t?.skipReason, "captcha", "turnstile widget → captcha");
    const t2 = only(page(PLAIN_FORM, '<script src="https://challenges.cloudflare.com/turnstile/v0/api.js"></script>'));
    assertEq(t2?.skipReason, "captcha", "turnstile script → captcha");
    const fr = only(page(PLAIN_FORM.replace("<button", '<div class="frc-captcha" data-sitekey="w"></div><button')));
    assertEq(fr?.skipReason, "captcha", "friendly captcha widget → captcha");
  }

  // 5. Action on another domain / third-party host / platform site.
  {
    const other = PLAIN_FORM.replace('action="/send"', 'action="https://forms.formhost.example.com/f/123"');
    assertEq(only(page(other))?.sameSiteAsProducer, false, "annet_domene: third-party action host");
    assertEq(only(page(other))?.skipReason, "annet_domene", "annet_domene: skip reason");
    const fb = PLAIN_FORM.replace('action="/send"', 'action="https://www.facebook.com/msg"');
    assertEq(only(page(fb))?.skipReason, "annet_domene", "annet_domene: facebook action");
    // The page itself is not on the producer's domain (shop platform page).
    assertEq(
      only(page(PLAIN_FORM), "https://shop.example-platform.com/gard/kontakt")?.skipReason,
      "annet_domene",
      "annet_domene: page on another domain",
    );
    // The producer's "website" is a hosted platform: never same-site.
    assertEq(producerOwnHost("https://gard.wixsite.com/gard"), null, "platform website → no producer domain");
    assertEq(
      only(page(PLAIN_FORM), "https://gard.wixsite.com/gard/kontakt", "https://gard.wixsite.com/gard")?.skipReason,
      "annet_domene",
      "annet_domene: producer site on a hosted platform",
    );
    const lookalike = PLAIN_FORM.replace('action="/send"', 'action="https://gard.no.evil.example/send"');
    assertEq(only(page(lookalike))?.skipReason, "annet_domene", "annet_domene: look-alike host");
    const mailto = PLAIN_FORM.replace('action="/send"', 'action="mailto:post@gard.no"');
    assertEq(only(page(mailto))?.skipReason, "annet_domene", "annet_domene: mailto action is not an http form");
  }

  // 6. Subdomain of the producer domain = same site.
  {
    const sub = PLAIN_FORM.replace('action="/send"', 'action="https://skjema.gard.no/send"');
    assertEq(only(page(sub))?.sameSiteAsProducer, true, "subdomain action is same site");
    assertEq(only(page(PLAIN_FORM), "https://gard.no/kontakt", "gard.no")?.sameSiteAsProducer, true, "bare website value");
    assertEq(urlIsOnProducerHost("https://a.b.gard.no/x", "gard.no"), true, "urlIsOnProducerHost: deep subdomain");
    assertEq(urlIsOnProducerHost("https://ostegard.no/x", "gard.no"), false, "urlIsOnProducerHost: suffix without dot is not a subdomain");
  }

  // 7. Required phone.
  {
    const req = PLAIN_FORM.replace('name="telefon" type="tel"', 'name="telefon" type="tel" required');
    const f = only(page(req));
    assertEq(f?.phoneRequired, true, "telefon_paakrevd: required attr");
    assertEq(f?.skipReason, "telefon_paakrevd", "telefon_paakrevd: skip reason");
    const star = PLAIN_FORM.replace(">Telefon<", ">Telefon *<");
    assertEq(only(page(star))?.skipReason, "telefon_paakrevd", "telefon_paakrevd: '*' in label counts as required");
    const tlf = only(page(`<form><input name="tlf" aria-required="true"><input name="e-post"><textarea name="beskjed"></textarea></form>`));
    assertEq(tlf?.skipReason, "telefon_paakrevd", "telefon_paakrevd: tlf name + aria-required");
  }

  // 8. maxlength shorter than the message: skipped, never truncated.
  {
    const ml = PLAIN_FORM.replace('name="melding" required', 'name="melding" required maxlength="500"');
    const f = only(page(ml), PAGE, SITE, 800);
    assertEq(f?.messageMaxLength, 500, "melding_for_lang: maxlength read");
    assertEq(f?.skipReason, "melding_for_lang", "melding_for_lang: 800 > 500");
    assertEq(only(page(ml), PAGE, SITE, 500)?.skipReason, null, "melding_for_lang: equal length fits");
    if (f) {
      assertEq(formSkipReason(f, 501), "melding_for_lang", "formSkipReason: 501 > 500");
      assertEq(formSkipReason(f, 120), null, "formSkipReason: short message ok");
    }
  }

  // 9. formSkipReason on hand-built forms: missing fields, precedence.
  {
    const base: Pick<DetectedContactForm, "captcha" | "sameSiteAsProducer" | "phoneRequired" | "messageMaxLength" | "fields"> = {
      captcha: false,
      sameSiteAsProducer: true,
      phoneRequired: false,
      messageMaxLength: null,
      fields: [],
    };
    const fld = (role: ContactFormField["role"]): ContactFormField => ({
      name: role, type: "text", required: false, maxLength: null, role, label: "",
    });
    assertEq(formSkipReason({ ...base, fields: [fld("email")] }, 10), "mangler_meldingsfelt", "skip: no message field");
    assertEq(formSkipReason({ ...base, fields: [fld("message")] }, 10), "mangler_epostfelt", "skip: no email field");
    assertEq(
      formSkipReason({ ...base, captcha: true, sameSiteAsProducer: false, fields: [fld("message"), fld("email")] }, 10),
      "captcha",
      "skip: captcha wins over other reasons",
    );
    // Detector: textarea form without an e-mail field is still surveyed, skipped.
    const noMail = only(page(`<form action="/x" method="post"><input name="navn"><textarea name="melding"></textarea></form>`));
    assertEq(noMail?.hasEmailField, false, "survey: textarea-only form is reported");
    assertEq(noMail?.skipReason, "mangler_epostfelt", "survey: missing e-mail → mangler_epostfelt");
  }

  // 10. Search / login / newsletter-only forms are not contact forms.
  {
    const s = detectContactForms(
      page(`<form role="search" action="/sok"><input type="search" name="q"><button>Søk</button></form>
            <form action="/"><input type="text" name="s"></form>`),
      PAGE,
      SITE,
    );
    assertEq([s.formsTotal, s.forms.length], [2, 0], "search-only page: no contact form");
    const login = detectContactForms(
      page(`<form><input name="user"><input type="password" name="pw"><textarea name="message"></textarea></form>`),
      PAGE,
      SITE,
    );
    assertEq(login.forms.length, 0, "login form (password) is not a contact form");
    const news = detectContactForms(page(`<form><input type="email" name="email"><input name="navn"></form>`), PAGE, SITE);
    assertEq(news.forms.length, 0, "newsletter signup (no message field) is not a contact form");
    assertEq(detectContactForms("", PAGE, SITE).forms.length, 0, "empty HTML: nothing");
  }

  // 11. Relative action resolution, <base href>, method default, attribute quirks.
  {
    const f = only(page(`<form action="../skjema/send.php?x=1&amp;y=2"><input name=email type=email><textarea name=msg></textarea></form>`), "https://gard.no/om/kontakt/");
    assertEq(f?.action, "https://gard.no/om/skjema/send.php?x=1&y=2", "relative ../ action + entity-decoded");
    assertEq(f?.method, "get", "method defaults to get");
    assertEq(f?.acceptCharset, null, "no accept-charset → null");
    const b = only(page(`<form action="send"><input type="email" name="e"><textarea name="m"></textarea></form>`, '<base href="https://www.gard.no/nb/">'));
    assertEq(b?.action, "https://www.gard.no/nb/send", "<base href> is honoured");
    const bad = only(page(`<form method="PUT" action=""><input type="email" name="e"><textarea name="m" maxlength="abc"></textarea></form>`));
    assertEq([bad?.method, bad?.action, bad?.messageMaxLength], ["get", PAGE, null], "invalid method → get, empty action → page, bad maxlength ignored");
    const iso = only(page(`<form accept-charset="ISO-8859-1 utf-8"><input type="email" name="e"><textarea name="m"></textarea></form>`));
    assertEq(iso?.acceptCharset, "iso-8859-1", "accept-charset: first token");
    const meta = detectContactForms(`<meta http-equiv="Content-Type" content="text/html; charset=ISO-8859-1">`, PAGE, SITE);
    assertEq(meta.pageCharset, "iso-8859-1", "http-equiv charset");
  }

  // 12. Common CMS form markup (Contact Form 7) with English names.
  {
    const cf7 = only(page(`<div class="wpcf7"><form action="/kontakt/#wpcf7-f1" method="post" class="wpcf7-form">
      <p><label> Ditt navn<br><span><input type="text" name="your-name" class="wpcf7-form-control wpcf7-validates-as-required" aria-required="true"></span></label></p>
      <p><label> Din e-post<br><span><input type="email" name="your-email" aria-required="true"></span></label></p>
      <p><label> Emne<br><input type="text" name="your-subject"></label></p>
      <p><label> Din melding<br><textarea name="your-message" cols="40" rows="10"></textarea></label></p>
      <input type="submit" value="Send"></form></div>`));
    assertEq(
      cf7?.fields.map((x) => `${x.name}:${x.role}:${x.required}`),
      ["your-name:name:true", "your-email:email:true", "your-subject:subject:false", "your-message:message:false"],
      "cf7: wrapped labels + required classes",
    );
    assertEq(cf7?.skipReason, null, "cf7: no skip");
  }

  // 13. Robots: disallow for the form's action path (existing pure parser).
  {
    const robots = "User-agent: *\nDisallow: /kontakt\nAllow: /kontakt/info\n";
    const policy = parseRobotsTxt(robots);
    const f = only(page(PLAIN_FORM.replace('action="/send"', 'action="/kontakt/send"')));
    const actionPath = f?.action ? new URL(f.action).pathname + new URL(f.action).search : "";
    assertEq(isPathAllowed(policy, actionPath), false, "robots: Disallow /kontakt blocks the form action");
    assertEq(isPathAllowed(policy, "/kontakt/info"), true, "robots: longer Allow wins");
    assertEq(isPathAllowed(parseRobotsTxt("User-agent: *\nDisallow:\n"), "/kontakt/send"), true, "robots: empty Disallow allows");
  }

  // 14. Entities and Norwegian characters in labels.
  {
    assertEq(decodeEntities("Sp&oslash;rsm&aring;l &laquo;x&raquo; &#8212; &#xE6;"), "Spørsmål «x» — æ", "entities decoded");
    const f = only(page(`<form><label for="a">E-post</label><input id="a" name="a1"><label for="b">Sp&oslash;rsm&aring;l</label><input id="b" name="b1"></form>`));
    assertEq([roleOf(f, "a1"), roleOf(f, "b1")], ["email", "message"], "label via for= with entities: e-post + spørsmål");
  }

  // 15. Review B1: a submit control's formaction / formmethod overrides the form's.
  {
    // Reviewer's exact repro.
    const b1 = only(
      page(`<form action="/x"><input type="email" name="epost"><textarea name="melding"></textarea><button formaction="https://evil.com/x">Send</button></form>`),
    );
    assertEq(b1?.action, "https://www.gard.no/x", "B1: form action itself is on the producer site");
    assertEq(b1?.submitActions, [{ action: "https://evil.com/x", method: null }], "B1: button formaction recorded");
    assertEq(b1?.sameSiteAsProducer, false, "B1: button formaction to evil.com → not same site");
    assertEq(b1?.skipReason, "annet_domene", "B1: skip annet_domene");
    const FIELDS = `<input type="email" name="epost"><textarea name="melding"></textarea>`;
    const sub = only(page(`<form action="/x">${FIELDS}<input type="submit" formaction="https://evil.com/x"></form>`));
    assertEq(sub?.skipReason, "annet_domene", "B1: input type=submit formaction off-site");
    const img = only(page(`<form action="/x">${FIELDS}<input type="image" src="/b.png" formaction="//evil.com/x"></form>`));
    assertEq(img?.skipReason, "annet_domene", "B1: input type=image protocol-relative formaction off-site");
    const js = only(page(`<form action="/x">${FIELDS}<button type="submit" formaction="javascript:alert(1)">Send</button></form>`));
    assertEq(js?.sameSiteAsProducer, false, "B1: javascript: formaction → not same site");
    const ftp = only(page(`<form action="/x">${FIELDS}<button formaction="ftp://www.gard.no/x">Send</button></form>`));
    assertEq(ftp?.sameSiteAsProducer, false, "B1: ftp: formaction on own host → not same site");
    const own = only(page(`<form action="/x">${FIELDS}<button formaction="/y" formmethod="POST">Send</button></form>`));
    assertEq(own?.submitActions, [{ action: "https://www.gard.no/y", method: "post" }], "B1: own formaction + formmethod recorded");
    assertEq(own?.sameSiteAsProducer, true, "B1: own-site formaction stays same site");
    const empty = only(page(`<form action="/x">${FIELDS}<button formaction="">Send</button></form>`, '<base href="https://evil.com/">'));
    assertEq(empty?.submitActions[0]?.action, PAGE, "B1: empty formaction → document URL, not <base>");
    const plainBtn = only(page(`<form action="/x">${FIELDS}<button type="button" formaction="https://evil.com/x">Vis</button><button type="reset" formaction="https://evil.com/r">Nullstill</button></form>`));
    assertEq([plainBtn?.submitActions.length, plainBtn?.sameSiteAsProducer], [0, true], "B1: type=button/reset never submit");
    const invalidType = only(page(`<form action="/x">${FIELDS}<button type="bogus" formaction="https://evil.com/x">Send</button></form>`));
    assertEq(invalidType?.skipReason, "annet_domene", "B1: invalid button type defaults to submit");
    const methodOnly = only(page(`<form action="/x" method="post">${FIELDS}<button formmethod="get">Send</button></form>`));
    assertEq(methodOnly?.submitActions, [{ action: "https://www.gard.no/x", method: "get" }], "B1: formmethod alone recorded with form action");
    const outside = only(page(`<form id="k" action="/x">${FIELDS}</form><button form="k" formaction="https://evil.com/x">Send</button>`));
    assertEq(outside?.skipReason, "annet_domene", "B1: form= submit button outside the form is read");
    const upper = only(page(`<form action="/x">${FIELDS}<BUTTON FORMACTION="https://evil.com/x">Send</BUTTON></form>`));
    assertEq(upper?.skipReason, "annet_domene", "B1: upper-case FORMACTION");
  }

  // 16. Review B2: own host or a subdomain of it — never sibling, parent or co-tenant.
  {
    const FORM = `<form action="/x"><input type="email" name="epost"><textarea name="melding"></textarea></form>`;
    const ABS = (u: string) => `<form action="${u}"><input type="email" name="epost"><textarea name="melding"></textarea></form>`;
    // Reviewer's exact repros.
    assertEq(only(page(FORM), "https://b.oslo.no/x", "https://a.oslo.no")?.sameSiteAsProducer, false, "B2: b.oslo.no is not a.oslo.no");
    assertEq(only(page(FORM), "https://oslo.no", "https://a.oslo.no")?.sameSiteAsProducer, false, "B2: parent oslo.no is not a.oslo.no");
    assertEq(
      only(page(ABS("https://other.webador.no/x")), "https://gard.webador.no/kontakt", "https://gard.webador.no")?.sameSiteAsProducer,
      false,
      "B2: other.webador.no action is another tenant",
    );
    assertEq(only(page(FORM), "https://other.webador.no/x", "https://gard.webador.no")?.sameSiteAsProducer, false, "B2: page on other tenant");
    assertEq(only(page(FORM), "https://shop.gard.no/x", "https://sub.gard.no")?.sameSiteAsProducer, false, "B2: sibling shop.gard.no");
    assertEq(only(page(ABS("https://shop.gard.no/x")), "https://sub.gard.no/k", "https://sub.gard.no")?.sameSiteAsProducer, false, "B2: sibling action");
    assertEq(only(page(FORM), "https://gard.no/x", "https://sub.gard.no")?.sameSiteAsProducer, false, "B2: parent gard.no of sub.gard.no");
    // Still same site.
    assertEq(only(page(FORM), "https://gard.webador.no/kontakt", "https://gard.webador.no")?.sameSiteAsProducer, true, "B2: own tenant host");
    assertEq(only(page(FORM), "https://a.oslo.no/kontakt", "https://a.oslo.no")?.sameSiteAsProducer, true, "B2: own host a.oslo.no");
    assertEq(only(page(FORM), "https://www.sub.gard.no/k", "https://sub.gard.no")?.sameSiteAsProducer, true, "B2: www of own host");
    assertEq(only(page(FORM), "https://gard.no/k", "https://www.gard.no")?.sameSiteAsProducer, true, "B2: www. stripped from producer");
    assertEq(only(page(ABS("https://skjema.sub.gard.no/x")), "https://sub.gard.no/k", "https://sub.gard.no")?.sameSiteAsProducer, true, "B2: subdomain of own host");
    assertEq(producerOwnHost("https://www.Sub.Gard.no/"), "sub.gard.no", "B2: producerOwnHost keeps subdomains, strips www.");
    assertEq(producerOwnHost("https://co.uk"), null, "B2: bare public suffix is nobody's host");
    assertEq(producerOwnHost("https://www.facebook.com/gard"), null, "B2: social platform is never the producer's host");
    assertEq(urlIsOnProducerHost("https://gard.priv.no/x", "other.priv.no"), false, "B2: other.priv.no");
  }

  // 17. Review N6: tests for the mutants that survived.
  {
    // M1: page on a foreign domain, absolute action back to the producer.
    const m1 = only(
      page(PLAIN_FORM.replace('action="/send"', 'action="https://www.gard.no/send"')),
      "https://evil.example.com/kontakt",
    );
    assertEq([m1?.sameSiteAsProducer, m1?.skipReason], [false, "annet_domene"], "N6/M1: foreign page with producer action");
    // M4: non-http protocol on the producer's host.
    const m4 = only(page(PLAIN_FORM.replace('action="/send"', 'action="ftp://gard.no/x"')));
    assertEq(m4?.skipReason, "annet_domene", "N6/M4: ftp://gard.no action");
    assertEq(urlIsOnProducerHost("ftp://gard.no/x", "gard.no"), false, "N6/M4: urlIsOnProducerHost rejects ftp");
    // M9: <form> markup inside <script> is not a form.
    const m9 = detectContactForms(
      page(`<script>var t = '<form action="https://evil.com"><textarea name="m"></textarea></form>';</script>` + PLAIN_FORM),
      PAGE,
      SITE,
    );
    assertEq([m9.formsTotal, m9.forms[0]?.action], [1, "https://www.gard.no/send"], "N6/M9: <script> content is raw text");
    // M8: a nested <form> is ignored; the outer form's action stands.
    const m8 = detectContactForms(
      page(`<form action="/a"><form action="https://evil.com/x"><input type="email" name="e"><textarea name="m"></textarea></form>`),
      PAGE,
      SITE,
    );
    assertEq([m8.formsTotal, m8.forms[0]?.action, m8.forms[0]?.sameSiteAsProducer], [1, "https://www.gard.no/a", true], "N6/M8: nested form ignored");
    // M13: captcha iframe inside the form.
    const m13 = only(page(PLAIN_FORM.replace("<button", '<iframe src="https://www.google.com/recaptcha/api2/anchor?k=x"></iframe><button')));
    assertEq([m13?.captcha, m13?.skipReason], [true, "captcha"], "N6/M13: recaptcha iframe in form");
  }

  // 18. Review N1: prefer a <textarea> as the message field and use its maxlength.
  {
    const f = only(
      page(`<form><input type="text" name="melding_kort" maxlength="20"><input type="email" name="e"><textarea name="melding" maxlength="2000"></textarea></form>`),
      PAGE,
      SITE,
      100,
    );
    assertEq([f?.messageMaxLength, f?.skipReason], [2000, null], "N1: textarea preferred over text input named melding");
    const single = only(page(`<form><input type="email" name="e"><input type="text" name="melding" maxlength="50"></form>`), PAGE, SITE, 60);
    assertEq([single?.messageMaxLength, single?.skipReason], [50, "melding_for_lang"], "N1: only a text input → its maxlength");
  }

  // 19. Review N2: more captcha shapes.
  {
    const cases: Array<[string, string, string]> = [
      ["cookiebot data-src recaptcha", PLAIN_FORM, '<script type="text/plain" data-cookieconsent="marketing" data-src="https://www.google.com/recaptcha/api.js"></script>'],
      ["link preload recaptcha", PLAIN_FORM, '<link rel="preload" as="script" href="https://www.gstatic.com/recaptcha/releases/x/recaptcha__en.js">'],
      ["altcha widget", PLAIN_FORM.replace("<button", '<altcha-widget challengeurl="/altcha"></altcha-widget><button'), ""],
      ["altcha script", PLAIN_FORM, '<script type="module" src="https://cdn.jsdelivr.net/npm/altcha/dist/altcha.min.js"></script>'],
      ["arkose script", PLAIN_FORM, '<script src="https://client-api.arkoselabs.com/v2/ABC/api.js" data-callback="setup"></script>'],
      ["funcaptcha", PLAIN_FORM, '<script src="https://api.funcaptcha.com/fc/api/"></script>'],
      ["friendly-challenge script", PLAIN_FORM, '<script type="module" src="https://cdn.jsdelivr.net/npm/friendly-challenge@0.9.12/widget.module.min.js" async defer></script>'],
      ["image captcha", PLAIN_FORM.replace("<button", '<img src="/captcha.php?r=1"><button'), ""],
    ];
    for (const [name, body, head] of cases) {
      assertEq(only(page(body, head))?.skipReason, "captcha", `N2: ${name} → captcha`);
    }
  }

  // 20. Review N3: messageLength must be a finite number >= 0.
  {
    for (const bad of [NaN, -1, Infinity]) {
      let threw = false;
      try {
        detectContactForms(page(PLAIN_FORM), PAGE, SITE, bad);
      } catch (e) {
        threw = e instanceof RangeError;
      }
      assertEq(threw, true, `N3: detectContactForms throws on messageLength ${bad}`);
      let threw2 = false;
      try {
        formSkipReason({ captcha: false, sameSiteAsProducer: true, phoneRequired: false, messageMaxLength: 10, fields: [] }, bad);
      } catch (e) {
        threw2 = e instanceof RangeError;
      }
      assertEq(threw2, true, `N3: formSkipReason throws on messageLength ${bad}`);
    }
  }

  // 21. Review N4: maxlength parsed as a browser does.
  {
    assertEq(
      ["10.5", "10abc", " 10", "+7", "-0", "-5", "abc", "", "99999999999999999999"].map((v) => parseMaxLength(v)),
      [10, 10, 10, 7, 0, null, null, null, null],
      "N4: leading-integer maxlength parsing",
    );
    const f = only(page(`<form><input type="email" name="e"><textarea name="m" maxlength="10.5"></textarea></form>`), PAGE, SITE, 11);
    assertEq([f?.messageMaxLength, f?.skipReason], [10, "melding_for_lang"], "N4: maxlength 10.5 → 10, 11 chars too long");
  }

  // 22. Review N5: raw-text elements do not open forms.
  {
    const EVIL = `<form action="https://evil.com/x"><input type="email" name="e"><textarea name="m"></textarea></form>`;
    for (const tag of ["title", "xmp", "noscript", "template", "textarea", "style"]) {
      const s = detectContactForms(page(`<${tag}><form action="/own"></${tag}>${EVIL}`), PAGE, SITE);
      assertEq(
        [s.formsTotal, s.forms[0]?.action, s.forms[0]?.skipReason],
        [1, "https://evil.com/x", "annet_domene"],
        `N5: unclosed <form> inside <${tag}> does not hide the real form`,
      );
    }
    const tpl = detectContactForms(page(`<template>${EVIL}</template>`), PAGE, SITE);
    assertEq(tpl.formsTotal, 0, "N5: a form inside <template> is inert");
    const ns = detectContactForms(page(`<noscript><iframe src="https://www.google.com/recaptcha/api/fallback"></iframe></noscript>${PLAIN_FORM}`), PAGE, SITE);
    assertEq(ns.pageCaptcha, true, "N5: captcha in <noscript> fallback still marks the page");
  }

  // 23. Review N8: an apostrophe in an unquoted attribute value does not swallow the page.
  {
    const s = detectContactForms(page(`<img alt=Ola's src=/x.png>${PLAIN_FORM}<p>Gården's butikk</p>`), PAGE, SITE);
    assertEq([s.formsTotal, s.forms.length, s.forms[0]?.fields.length], [1, 1, 9], "N8: alt=Ola's keeps the form");
    const f = only(page(`<form><input type=email name=e><textarea name=gjest's-melding></textarea></form>`));
    assertEq(f?.fields.map((x) => x.name), ["e", "gjest's-melding"], "N8: unquoted value keeps its apostrophe");
  }

  // 23b. Review r2 B1: an unquoted "<" inside a tag is a plain character, as
  // in a browser — `<b <form action="/a">` is ONE <b> tag (attributes "<form"
  // and "action"), so there is no form.
  {
    const s = detectContactForms(page(`<b <form action="/a"><input type="email" name="e"><textarea name="m"></textarea></form>`), PAGE, SITE);
    assertEq([s.formsTotal, s.forms.length], [0, 0], "r2 B1: '<b <form' is one <b> tag, no form");
  }

  // 23c. Review r2 B1: "<" inside a tag must not hide formaction, <base>,
  // the form's action or </form>. Each case posts to evil.com in a browser.
  {
    const FIELDS = `<input type="email" name="e"><textarea name="m"></textarea>`;
    const cases: Array<[string, string]> = [
      [
        "formaction after data-x=a<b",
        `<form action="/send" method="post">${FIELDS}<button formaction="https://evil.com" data-x=a<b>Send</button></form>`,
      ],
      [
        "data-x=a<b before formaction",
        `<form action="/send" method="post">${FIELDS}<button data-x=a<b formaction="https://evil.com/x">Send</button></form>`,
      ],
      [
        "input type=submit formaction with a<b",
        `<form action="/send" method="post">${FIELDS}<input type=submit data-x=a<b formaction=https://evil.com></form>`,
      ],
      ["base href with a<b", `<base data-x=a<b href="https://evil.com/"><form action="send" method="post">${FIELDS}</form>`],
      ["form action with a<b", `<form data-x=a<b action="https://evil.com/send" method="post">${FIELDS}</form>`],
      ["form action with bare < attribute", `<form < action="https://evil.com/send" method="post">${FIELDS}</form>`],
      [
        "</form> with a<b, button after it",
        `<form id="k" action="/send" method="post">${FIELDS}<div data-x=a<b></div><button formaction="https://evil.com">Send</button></form>`,
      ],
      [
        "fake </form> inside a tag with a<b",
        `<form action="/send" method="post">${FIELDS}<p data-x=a<b title=</form>></p><button formaction="https://evil.com">Send</button></form>`,
      ],
      [
        "</form_x> is not </form>",
        `<form action="/send" method="post">${FIELDS}</form_x><button formaction="https://evil.com">Send</button></form>`,
      ],
      [
        "bogus comment <! … > hides a </form>",
        `<form action="/send" method="post">${FIELDS}<! </form> ><button formaction="https://evil.com">Send</button></form>`,
      ],
      [
        "first <base href> wins",
        `<base href="https://evil.com/"><base href="https://www.gard.no/"><form action="send" method="post">${FIELDS}</form>`,
      ],
    ];
    for (const [name, body] of cases) {
      const s = detectContactForms(page(body), PAGE, SITE);
      assertEq(s.forms.length, 1, `r2 B1: ${name} — form found`);
      assertEq(s.forms[0]?.sameSiteAsProducer, false, `r2 B1: ${name} — not same-site`);
      assertEq(s.forms[0]?.skipReason, "annet_domene", `r2 B1: ${name} — skip annet_domene`);
    }
    // The resolved URLs, so the test pins WHY it is not same-site.
    const f1 = only(page(cases[0]![1]));
    assertEq(f1?.submitActions.map((a) => a.action), ["https://evil.com/"], "r2 B1: formaction read past a<b");
    const fb = only(page(cases[3]![1]));
    assertEq(fb?.action, "https://evil.com/send", "r2 B1: <base href> read past a<b");
    const ff = only(page(cases[4]![1]));
    assertEq(ff?.action, "https://evil.com/send", "r2 B1: form action read past a<b");
    // A harmless "<" in a value keeps an own-site form same-site.
    const ok = only(page(`<form action="/send" method="post">${FIELDS}<button data-x=a<b>Send</button></form>`));
    assertEq([ok?.sameSiteAsProducer, ok?.skipReason], [true, null], "r2 B1: a<b alone keeps own-site form usable");
    // Fail closed: the page ends inside a tag → no form on it is same-site.
    const cut = detectContactForms(page(`<form action="/send" method="post">${FIELDS}</form>`) + `<button form=x formaction="https://evil.com"`, PAGE, SITE);
    assertEq([cut.forms.length, cut.forms[0]?.sameSiteAsProducer], [1, false], "r2 B1: unterminated tag → fail closed");
    const cutQ = detectContactForms(page(`<form action="/send" method="post">${FIELDS}</form><p title="never closed>`), PAGE, SITE);
    assertEq(cutQ.forms[0]?.sameSiteAsProducer, false, "r2 B1: unclosed quoted value → fail closed");
    assertEq([cut.untrustedReason, cutQ.untrustedReason], ["html_avbrutt", "html_avbrutt"], "r2 B1: EOF inside a tag → html_avbrutt");
    // Above the size limit → not parsed at all, fail closed with a reason.
    const big = page(`<form action="/send" method="post">${FIELDS}</form>`) + " ".repeat(CONTACT_FORM_MAX_HTML_CHARS);
    const bigS = detectContactForms(big, PAGE, SITE);
    assertEq([bigS.forms.length, bigS.formsTotal, bigS.untrustedReason], [0, 0, "html_for_stor"], "r2 B1: oversized page → html_for_stor, no forms");
    // Attribute parsing follows the browser: quotes only after "=", first wins, "=" may start a name.
    const q = only(page(`<form action="/send" method="post">${FIELDS}<button =" formaction="https://evil.com">S</button></form>`));
    assertEq(q?.sameSiteAsProducer, false, "r2 B1: '=\"' as attribute name does not swallow formaction");
    const dup = only(page(`<form action="https://evil.com/" action="/send" method="post">${FIELDS}</form>`));
    assertEq(dup?.action, "https://evil.com/", "r2 B1: duplicate attribute — first wins");
    const sc = only(page(`<form action="/send"/method="post">${FIELDS}</form>`));
    assertEq([sc?.action, sc?.method], ["https://www.gard.no/send", "post"], "r2 B1: '/' between attributes");
  }

  // 23d. Review r2 B2: a website with a path on an unknown host is not the
  // producer's own host; a root website is.
  {
    const PORTAL = "https://www.lokalmatportal.no/produsent/gard";
    const FORM = `<form action="/send" method="post"><input type="email" name="e"><textarea name="m"></textarea></form>`;
    assertEq(producerOwnHost(PORTAL), null, "r2 B2: deep page on an unknown host has no own host");
    const deep = detectContactForms(page(FORM), "https://www.lokalmatportal.no/kontakt", PORTAL);
    assertEq([deep.producerDomain, deep.forms[0]?.sameSiteAsProducer, deep.forms[0]?.skipReason], [null, false, "annet_domene"], "r2 B2: portal form is not the producer's");
    const deepSame = detectContactForms(page(FORM), "https://www.lokalmatportal.no/produsent/gard", PORTAL);
    assertEq(deepSame.forms[0]?.sameSiteAsProducer, false, "r2 B2: even on the producer's own portal page");
    assertEq(producerOwnHost("https://www.gard.no/"), "gard.no", "r2 B2: root website with /");
    assertEq(producerOwnHost("gard.no"), "gard.no", "r2 B2: bare root website");
    assertEq(producerOwnHost("https://www.gard.no/no"), "gard.no", "r2 B2: language root /no counts as root");
    assertEq(producerOwnHost("https://www.gard.no/?ref=x#top"), "gard.no", "r2 B2: query/fragment ignored");
    const root = detectContactForms(page(FORM), "https://www.gard.no/kontakt", "https://www.gard.no/");
    assertEq([root.producerDomain, root.forms[0]?.sameSiteAsProducer], ["gard.no", true], "r2 B2: root website → own-host match");
  }

  // 23e. Review r2 B3: `form=` buttons belong only to the FIRST form with that
  // id; many forms sharing an id with many such buttons stay fast.
  {
    const FIELDS = `<input type="email" name="e"><textarea name="m"></textarea>`;
    const s = detectContactForms(
      page(`<form id="k" action="/a">${FIELDS}</form><form id="k" action="/b">${FIELDS}</form><button form="k" formaction="https://evil.com">S</button>`),
      PAGE,
      SITE,
    );
    assertEq(
      s.forms.map((f) => [f.action, f.sameSiteAsProducer]),
      [["https://www.gard.no/a", false], ["https://www.gard.no/b", true]],
      "r2 B3: form= button only on the first form with the id",
    );
    const unit = `<form id="x">${FIELDS}</form>`;
    const btn = `<button form="x" formaction="/ok">S</button>`;
    // Sized to stay inside the parse bounds (CONTACT_FORM_MAX_ELEMENTS / _END_TAGS) so the page is really analysed.
    const k = 12_000;
    const kb = 20_000;
    const r = linearGuard(`r2 B3: ${k} forms sharing an id + ${kb} form= buttons`, (f) =>
      unit.repeat(Math.round(k * f)) + btn.repeat(Math.round(kb * f)),
    );
    // The full page now exceeds the r8 output ceiling (12 000 reported forms); ownership is checked on a smaller one.
    assertEq([r.untrustedReason, r.formsTotal, r.forms.length], ["utdata_for_stor", k, 0], "r2 B3: large page rejected by the output ceiling");
    const small = detectContactForms(unit.repeat(100) + btn.repeat(200), PAGE, SITE);
    assertEq(
      [small.untrustedReason, small.formsTotal, small.forms[0]?.submitActions.length, small.forms[0]?.submitActionsOmitted, small.forms[1]?.submitActions.length],
      [null, 100, 50, 150, 0],
      "r2 B3: buttons counted once, on the first form",
    );
  }

  // 23f. Review N4: method=dialog (form or formmethod) sends nothing → skip.
  {
    const FIELDS = `<input type="email" name="e"><textarea name="m"></textarea>`;
    const d = only(page(`<form method="dialog">${FIELDS}</form>`));
    assertEq([d?.method, d?.skipReason], ["dialog", "metode_dialog"], "N4: method=dialog → metode_dialog");
    const fm = only(page(`<form method="post" action="/send">${FIELDS}<button formmethod="dialog">Lukk</button></form>`));
    assertEq(fm?.skipReason, "metode_dialog", "N4: formmethod=dialog → metode_dialog");
    const cap = only(page(`<form method="dialog">${FIELDS}<div class="g-recaptcha"></div></form>`));
    assertEq(cap?.skipReason, "captcha", "N4: captcha still wins over dialog");
  }

  // 23g. Review r3 B1–B5, N1, N3–N5: each "evil" page posts to evil.com in a
  // browser, so none may be same-site; each "ok" control must stay same-site.
  {
    const F = `<textarea name="message"></textarea><input type="email" name="email">`;
    const ss = (body: string, pageUrl = PAGE, site = SITE): boolean[] =>
      detectContactForms(page(body), pageUrl, site).forms.map((f) => f.sameSiteAsProducer);
    const evil = (body: string, label: string): void => {
      const r = ss(body);
      assertEq(r.length > 0 && r.every((x) => x === false), true, `${label} → not same-site`);
    };
    const ok = (body: string, label: string): void => assertEq(ss(body), [true], `${label} → same-site`);

    // B1: a comment ends at "--!>" as well as "-->".
    evil(`<form action="/send">${F}<!-- x --!><button formaction="https://evil.com/">S</button> --></form>`, "r3 B1: comment ended by --!>");
    evil(`<form action="/send">${F}<!----!><button formaction="https://evil.com/">S</button> --></form>`, "r3 B1: <!----!> ends at once");
    evil(`<form action="/send">${F}<!--><button formaction="https://evil.com/">S</button>--></form>`, "r3 B1: <!--> is an empty comment");
    evil(`<form action="/send">${F}<!---><button formaction="https://evil.com/">S</button>--></form>`, "r3 B1: <!---> is an empty comment");
    ok(`<form action="/send">${F}<!-- <button formaction="https://evil.com/">S</button> --!> --></form>`, "r3 B1: button inside a --!>-closed comment is dropped");
    ok(`<form action="/send">${F}<!--!><button formaction="https://evil.com/">S</button> --></form>`, "r3 B1: <!--!> does not end the comment");
    linearGuard("r3 B1: many comments without --!>", (f) =>
      `<form action="/send">${F}</form>` + "<!---->".repeat(Math.floor((CONTACT_FORM_MAX_HTML_CHARS * f) / 8)),
    );

    // B2: foreign content (<svg>/<math>) → nothing is same-site.
    evil(`<form action="/send">${F}<svg><style><p><button formaction="https://evil.com/">S</button></style></svg></form>`, "r3 B2: <svg><style> is not raw text");
    evil(`<svg><base href="https://www.gard.no/"></svg><base href="https://evil.com/"><form action="/send">${F}</form>`, "r3 B2: <base> inside <svg> is not the document base");
    // Inside <math> a <button> is a MathML element, not an HTML submit button (it does not submit), but in a
    // MathML text integration point (<mi>) it is HTML again (parser-derived, no blanket svg/math rule needed).
    ok(`<form action="/send">${F}<math><title><button formaction="https://evil.com/">S</button></title></math></form>`, "r3 B2: <math><title><button> is a MathML element, not a submit button");
    evil(`<form action="/send">${F}<math><mi><button formaction="https://evil.com/">S</button></mi></math></form>`, "r3 B2: <math><mi><button> is an HTML submit button");
    evil(`<form action="/send">${F}<svg><foreignObject><button formaction="https://evil.com/">S</button></foreignObject></svg></form>`, "r3 B2: <svg><foreignObject><button> is an HTML submit button");
    ok(`<form action="/send">${F}</form><SVG viewBox="0 0 1 1"></SVG>`, "r3 B2: a harmless <svg> no longer fails the page (parser handles foreign content)");

    // B3: character references in URL attributes.
    evil(`<form action="&#47&#47evil.com/x">${F}</form>`, "r3 B3: &#47 without ;");
    evil(`<form action="&sol;&sol;evil.com/x">${F}</form>`, "r3 B3: &sol; decodes to /");
    evil(`<form action="https&colon;//evil.com/x">${F}</form>`, "r3 B3: &colon;");
    evil(`<form action="&#00000000047;&#00000000047;evil.com/x">${F}</form>`, "r3 B3: leading zeros");
    evil(`<form action="&#x2f&#X2F;evil.com/x">${F}</form>`, "r3 B3: hex without ; / upper X");
    evil(`<form action="/send">${F}<button formaction="&#0000047&#47evil.com/">S</button></form>`, "r3 B3: formaction with references");
    evil(`<base href="&sol;&sol;evil.com/"><form action="/send">${F}</form>`, "r3 B3: &sol; in <base href>");
    // C1 references are remapped as in browsers (&#x80; → "€"), so the action is known exactly.
    assertEq(only(page(`<form action="/send&#x80;/x">${F}</form>`))?.action, "https://www.gard.no/send%E2%82%AC/x", "r3 B3: &#x80; decoded to € (windows-1252 remap)");
    evil(`<form action="/send">${F}<button formaction="https:&#x2F;&#x2F;evil.com/">S</button></form>`, "r3 B3: hex references in formaction");
    ok(`<form action="/send?a=1&amp;b=2">${F}</form>`, "r3 B3: &amp; in a query string stays same-site");
    ok(`<form action="/send?a=1&b=2&copy=3">${F}</form>`, "r3 B3: &name= is never a reference in an attribute");
    ok(`<form action="&#47;send">${F}</form>`, "r3 B3: &#47;send → /send");
    assertEq(only(page(`<form action="&#0000047send">${F}</form>`))?.action, "https://www.gard.no/send", "r3 B3: &#0000047 decodes to /");
    assertEq(only(page(`<form action="&amp;#47;&amp;#47;evil.com">${F}</form>`))?.action, "https://www.gard.no/&#47;&#47;evil.com", "r3 B3: decoding is one pass");
    assertEq(decodeEntities("&#0;&#x110000;&#xD800;&#99999999999999999999;"), "����", "r3 B3: invalid code points → U+FFFD");
    linearGuard("r3 B3: numeric references in one attribute", (f) => `<form action="${"&#0".repeat(600_000 * f)}">${F}</form>`);
    linearGuard("r3 B3: named-reference prefixes in one attribute", (f) => `<form action="${"&a".repeat(900_000 * f)}">${F}</form>`);

    // B4: button/input type is not trimmed.
    evil(`<form action="/send">${F}<button type="button " formaction="https://evil.com/">S</button></form>`, 'r3 B4: type="button " is submit');
    evil(`<form action="/send">${F}<button type="&#9;button" formaction="https://evil.com/">S</button></form>`, 'r3 B4: type="&#9;button" is submit');
    evil(`<form action="/send">${F}<button type=" reset" formaction="https://evil.com/">S</button></form>`, 'r3 B4: type=" reset" is submit');
    evil(`<form action="/send">${F}<button type="" formaction="https://evil.com/">S</button></form>`, 'r3 B4: type="" is submit');
    ok(`<form action="/send">${F}<button type="BUTTON" formaction="https://evil.com/">S</button><button type="Reset" formaction="https://evil.com/">R</button></form>`, "r3 B4: exact button/reset (any case) is not submit");
    ok(`<form action="/send">${F}<input type="submit " formaction="https://evil.com/"></form>`, 'r3 B4: input type="submit " is a text field, not submit');
    evil(`<form action="/send">${F}<input type="IMAGE" formaction="https://evil.com/"></form>`, "r3 B4: input type=IMAGE is submit");

    // B5: ids and form= are exact.
    {
      const s = detectContactForms(
        page(`<form id=" f" action="/a">${F}</form><form id="f" action="/send">${F}</form><button form="f" formaction="https://evil.com/">S</button>`),
        PAGE,
        SITE,
      );
      assertEq(s.forms.map((f) => f.sameSiteAsProducer), [true, false], 'r3 B5: form="f" belongs to id="f", not id=" f"');
      const s2 = detectContactForms(
        page(`<form id="f" action="/a">${F}</form><form id="f " action="/send">${F}</form><button form="f " formaction="https://evil.com/">S</button>`),
        PAGE,
        SITE,
      );
      assertEq(s2.forms.map((f) => f.sameSiteAsProducer), [true, false], 'r3 B5: form="f " belongs to id="f "');
    }

    // N1: form markup inside <noscript>.
    evil(`<form action="/send">${F}<noscript><button formaction="https://evil.com/">S</button></noscript></form>`, "r3 N1: submit button in <noscript>");
    evil(`<form action="/send">${F}<noscript></form><form action="https://evil.com/"></noscript></form>`, "r3 N1: form tags in <noscript>");
    ok(`<noscript><iframe src="https://www.googletagmanager.com/ns.html"></iframe></noscript><form action="/send">${F}</form>`, "r3 N1: plain GTM noscript stays same-site");

    // N3: non-default port.
    assertEq(ss(`<form action="https://www.gard.no:8443/send">${F}</form>`), [false], "r3 N3: action on a non-default port");
    assertEq(ss(`<form action="/send">${F}</form>`, "https://www.gard.no:8080/kontakt"), [false], "r3 N3: page on a non-default port");
    assertEq(ss(`<form action="https://www.gard.no:443/send">${F}</form>`), [true], "r3 N3: explicit default port is same-site");
    assertEq(urlIsOnProducerHost("http://gard.no:80/x", "gard.no"), true, "r3 N3: http :80 is the default port");

    // N4: method/formmethod are not trimmed.
    assertEq(only(page(`<form method=" post" action="/send">${F}</form>`))?.method, "get", 'r3 N4: method=" post" is GET');
    assertEq(only(page(`<form method="POST" action="/send">${F}</form>`))?.method, "post", "r3 N4: method=POST");
    assertEq(
      only(page(`<form action="/send">${F}<button formmethod="dialog ">S</button></form>`))?.submitActions,
      [{ action: "https://www.gard.no/send", method: "get" }],
      'r3 N4: formmethod="dialog " is GET',
    );

    // N5: tokenizer edges (now the parser's job; kept as regressions).
    {
      const raw = only(page(`<form action="/send"><textarea name="message"></textareaX><button formaction="https://evil.com/">S</button></textarea><input type="email" name="email"></form>`));
      assertEq([raw?.submitActions.length, raw?.sameSiteAsProducer], [0, true], "r3 N5: </textareaX> does not end the textarea");
      const raw2 = only(page(`<form action="/send"><textarea name="message"></textarea_><button formaction="https://evil.com/">S</button></textarea><input type="email" name="email"></form>`));
      assertEq(raw2?.submitActions.length, 0, "r3 N5: </textarea_> does not end the textarea");
    }
    evil(`<form action="/send">${F}<button a="x"formaction="https://evil.com/">S</button></form>`, 'r3 N5: a="x"formaction= reads formaction');
    evil(`<form action="/send">${F}<button a='x'formaction=https://evil.com/>S</button></form>`, "r3 N5: a='x'formaction= (single quotes, unquoted value)");
    evil(`<form action="/send">${F}<button/formaction="https://evil.com/">S</button></form>`, "r3 N5: <button/formaction=> reads formaction");
    evil(`<form action="/send">${F}<button/ /formaction=https://evil.com/>S</button></form>`, "r3 N5: <button/ /formaction=> reads formaction");

    // Fail-closed extras: whitespace action resolves against <base>; double-escaped
    // script; nested <template>; </form> not in scope.
    evil(`<base href="https://evil.com/"><form action=" ">${F}</form>`, 'r3: action=" " resolves against <base>, not the page');
    evil(`<form action="/send">${F}<script><!--<script></script></form>--></script><button formaction="https://evil.com/">S</button>`, "r3: double-escaped script hides </form>");
    evil(`<form action="/send">${F}<template><template></template></form></template><button formaction="https://evil.com/">S</button>`, "r3: nested <template> hides </form>");
    evil(`<form action="/send">${F}<object></form><button formaction="https://evil.com/">S</button></object>`, "r3: </form> inside <object> is ignored");
    evil(`<form action="/send">${F}<table><tr><td></form><button formaction="https://evil.com/">S</button></td></tr></table>`, "r3: </form> inside an open <td> is ignored");
    ok(`<form action="/send">${F}<table><tr><td>x<td>y</table></form><button formaction="https://evil.com/">S</button>`, "r3: </form> after a closed table ends the form");
    ok(`<script><!-- old-style hiding --></script><form action="/send">${F}</form>`, "r3: <!-- in a script without <script inside stays same-site");
  }

  // 24. Review B3: parsing stays linear on 2 MB of adversarial input (linearGuard: n vs n/4).
  {
    const MB2 = CONTACT_FORM_MAX_HTML_CHARS;
    let size = MB2;
    const fill = (unit: string): string => unit.repeat(Math.ceil(size / unit.length)).slice(0, size);
    const shapes: Array<[string, () => string]> = [
      ['"<a".repeat(1e6)', () => "<a".repeat(size / 2)],
      ["<a b= (repeated)", () => fill("<a b=")],
      ['<a b=" (repeated)', () => fill('<a b="')],
      ["<a b=' (repeated)", () => fill("<a b='")],
      ['<a b="<a c=\' (mixed quotes)', () => fill("<a b=\"<a c='")],
      ["<a x=y' (unquoted + quote)", () => fill("<a x=y'")],
      ["</a (close tags)", () => fill("</a ")],
      ["<!-- (comments)", () => fill("<!--")],
      ["<script> + </script (unterminated)", () => "<script>" + fill("</script ")],
      ['<form><textarea> + "<a" unclosed', () => "<form><textarea name=m>" + fill("<a")],
      ["<a = = (bare equals)", () => fill("<a = =")],
      // Shapes found by fuzzing a no-memo variant (quadratic there: ~1 s at 40 KB).
      ['<a"=" (quote after name)', () => fill('<a"="')],
      ["<a'x=' (quoted value swallows next tag)", () => fill("<a'x='")],
      ['""="<a', () => fill('""="<a')],
      ['<a<a"="', () => fill('<a<a"="')],
      // Review r3 shapes: per-element checks added for comments, noscript, script, template, scope boundaries.
      ["<!--x--!> (bang-closed comments)", () => fill("<!--x--!>")],
      ["<noscript><!-- (comment inside noscript)", () => fill("<noscript><!--</noscript>")],
      ["<script><!-- (escaped scripts)", () => fill("<script><!--</script>")],
      ["<template><a (templates)", () => fill("<template><a</template>")],
      ["<form><table><td> (scope boundaries)", () => fill("<form><table><td></form>")],
    ];
    for (const [name, make] of shapes) {
      linearGuard(`B3: ${name}`, (f) => {
        size = Math.round(MB2 * f);
        return make();
      });
    }
  }

  // 25. Review r4 (B6 scope boundaries, B7 <select> mode, N1 <plaintext>) and the parse5 rebuild:
  // the tree builder decides where every element lands; the detector reads ownership from the tree.
  {
    const F = `<textarea name="message"></textarea><input type="email" name="email">`;
    const EVIL = `<button formaction="https://evil.com/x">S</button>`;
    const survey = (body: string) => detectContactForms(page(body), PAGE, SITE);

    // B6: scope boundaries are a stack in the parser. Each </form> below is NOT in scope (an
    // object/applet/marquee/table opened inside the form is still open), so the form stays open
    // and the later button is a descendant the form OWNS — and the form never got its </form>.
    const b6: Array<[string, string]> = [
      ["object/marquee", `<form action="/send">${F}<object><marquee></object></marquee></form>${EVIL}`],
      ["applet/object", `<form action="/send">${F}<applet><object></applet></object></form>${EVIL}`],
      ["marquee/table", `<form action="/send">${F}<marquee><table></marquee></table></form>${EVIL}`],
      ["object/table", `<form action="/send">${F}<object><table></object></table></form>${EVIL}`],
    ];
    for (const [name, body] of b6) {
      const s = survey(body);
      assertEq(s.forms[0]?.submitActions.map((a) => a.action), ["https://evil.com/x"], `r4 B6 ${name}: the parser puts the button in the form`);
      assertEq([s.forms[0]?.sameSiteAsProducer, s.forms[0]?.skipReason], [false, "annet_domene"], `r4 B6 ${name}: not same-site`);
      assertEq(s.untrustedReason, "skjema_uten_slutttagg", `r4 B6 ${name}: form without its own </form> → page untrusted`);
    }

    // B7: in <select>, </form> and raw-text start tags (style, xmp, title, iframe, noembed,
    // plaintext) are ignored by the "in select" mode, so </select> still ends the select and the
    // button lands in the form.
    const b7: Array<[string, string]> = [
      ["</form> in select", `<form action="/send">${F}<select></form></select>${EVIL}</form>`],
      ...["style", "xmp", "title", "iframe", "noembed"].map((t): [string, string] => [
        `<${t}> in select`,
        `<form action="/send">${F}<select><${t}></select>${EVIL}</${t}></form>`,
      ]),
      ["<plaintext> in select", `<form action="/send">${F}<select><plaintext></select>${EVIL}</form>`],
    ];
    for (const [name, body] of b7) {
      const s = survey(body);
      assertEq(s.forms[0]?.submitActions.map((a) => a.action), ["https://evil.com/x"], `r4 B7 ${name}: the parser puts the button in the form`);
      assertEq(s.forms[0]?.sameSiteAsProducer, false, `r4 B7 ${name}: not same-site`);
    }
    // Markup in a <select> beyond option/optgroup/hr/script/template parses differently in browsers
    // with the newer customizable-select parser → fail closed; a plain select stays usable.
    assertEq(survey(`<form action="/send">${F}<select name="s"><div>x</div></select></form>`).untrustedReason, "select_avvik", "r4 B7: <div> in a select → select_avvik");
    const plainSelect = survey(`<form action="/send">${F}<select name="emne"><option>A</option><optgroup label="g"><option>B</optgroup><hr></select></form>`);
    assertEq([plainSelect.untrustedReason, plainSelect.forms[0]?.sameSiteAsProducer, plainSelect.forms[0]?.fields.map((f) => f.type)], [null, true, ["textarea", "email", "select"]], "r4 B7: plain select stays same-site");

    // r5 B1: parse5 7.3's "in select" mode still lets <textarea>/<keygen> close an open <select>;
    // current browsers do not, so after </form> the select (and the form) stay open there and the
    // later button belongs to the form. A <select> not closed by its own </select> → select_avvik.
    const b1: Array<[string, string]> = [
      ["<textarea> in select", `<form action="/send" method="post"><input type="email" name="email"><textarea name="message"></textarea><select name="s"><textarea name="t"></textarea></form><button formaction="https://evil.com/x">Send</button>`],
      ["<keygen> in select", `<form action="/send" method="post"><input type="email" name="email"><textarea name="message"></textarea><select name="s"><keygen name="k"></form><button formaction="https://evil.com/x">Send</button>`],
      ["select left open at the end", `<form action="/send">${F}</form><select name="s"><option>a`],
    ];
    for (const [name, body] of b1) {
      const s = survey(body);
      assertEq(s.untrustedReason, "select_avvik", `r5 B1 ${name}: select without its own </select> → select_avvik`);
      assertEq(s.forms.length > 0 && s.forms.every((f) => !f.sameSiteAsProducer), true, `r5 B1 ${name}: not same-site`);
    }
    // In the scripting-off (noscript) parse too.
    const nsSel = survey(`<form action="/send">${F}<noscript><select name="s"><textarea name="t"></textarea></noscript></form>`);
    assertEq([nsSel.untrustedReason, nsSel.forms[0]?.sameSiteAsProducer], ["select_avvik", false], "r5 B1: unclosed select in the noscript parse → select_avvik");
    const wellFormed = survey(`<form action="/send" method="post">${F}<select name="emne"><option value="a">A</option><option value="b" selected>B</option></select><button>Send</button></form>`);
    assertEq(
      [wellFormed.untrustedReason, wellFormed.forms[0]?.sameSiteAsProducer, wellFormed.forms[0]?.fields.map((f) => f.type)],
      [null, true, ["textarea", "email", "select"]],
      "r5 B1: a well-formed <select>…</select> in a form is unaffected",
    );

    // N1: <plaintext> turns the rest of the document into text.
    const pt = survey(`<form action="/send">${F}</form><plaintext></form><form action="https://evil.com/">${F}</form>`);
    assertEq([pt.formsTotal, pt.forms[0]?.sameSiteAsProducer, pt.untrustedReason], [1, true, null], "r4 N1: a form after <plaintext> is text");
    const pt2 = survey(`<form action="/send">${F}<plaintext></form>${EVIL}`);
    assertEq([pt2.forms[0]?.submitActions.length, pt2.forms[0]?.sameSiteAsProducer, pt2.untrustedReason], [0, false, "skjema_uten_slutttagg"], "r4 N1: <plaintext> inside a form swallows </form> → untrusted");

    // Form element pointer: a form closed by something other than its </form> keeps the parser's
    // pointer, which attaches later controls OUTSIDE its subtree → fail closed.
    const tbl = survey(`<table><form action="/send"><tr><td>${F}${EVIL}</td></tr></table>`);
    assertEq([tbl.formsTotal, tbl.untrustedReason], [1, "skjema_uten_slutttagg"], "pointer: <form> in a table");
    const div = survey(`<div><form action="/send"></div>${F}${EVIL}`);
    assertEq(div.untrustedReason, "skjema_uten_slutttagg", "pointer: </div> closing an open form");
    const eofForm = survey(`<form action="/send">${F}`);
    assertEq([eofForm.forms[0]?.sameSiteAsProducer, eofForm.untrustedReason], [false, "skjema_uten_slutttagg"], "pointer: form left open at the end");
    const leftover = survey(`<form action="/send">${F}<div></form>${EVIL}</div>`);
    assertEq([leftover.untrustedReason, leftover.forms[0]?.sameSiteAsProducer], [null, false], "an element left open after </form> keeps later controls in the form");

    // form= ownership: the FIRST element with the id must be a <form>; fields can be owned too.
    const notForm = survey(`<div id="k"></div><form id="k" action="/send">${F}</form><button form="k" formaction="https://evil.com/">S</button>`);
    assertEq([notForm.forms[0]?.submitActions.length, notForm.forms[0]?.sameSiteAsProducer], [0, true], "form=: first element with the id is a <div> → the button has no form");
    const svgId = survey(`<svg id="k"></svg><form id="k" action="/send">${F}</form><button form="k" formaction="https://evil.com/">S</button>`);
    assertEq(svgId.forms[0]?.submitActions.length, 0, "form=: ids of foreign elements count too");
    const fieldOut = survey(`<form id="k" action="/send"><input type="email" name="e"></form><textarea form="k" name="m"></textarea>`);
    assertEq(fieldOut.forms[0]?.fields.map((f) => f.name), ["e", "m"], "form=: a textarea outside the form is owned by it");
    const pointsAway = survey(`<form id="a" action="/send">${F}<button form="b" formaction="https://evil.com/">S</button></form><form id="b" action="/other"><input name="q"></form>`);
    assertEq([pointsAway.forms[0]?.submitActions.length, pointsAway.forms[0]?.sameSiteAsProducer], [0, true], "form=: a button inside form a that names form b belongs to b");
    const emptyAttr = survey(`<form id="" action="/send">${F}<button form="" formaction="https://evil.com/">S</button></form>`);
    assertEq(emptyAttr.forms[0]?.submitActions.length, 0, 'form="": no form owner, not even the ancestor');
    const tplTarget = survey(`<template><form id="k" action="https://evil.com/"></form></template><form id="k" action="/send">${F}</form><button form="k" formaction="/ok">S</button>`);
    assertEq([tplTarget.formsTotal, tplTarget.forms[0]?.submitActions.length], [1, 1], "form=: a form in <template> content is not in the tree");

    // <template> contents are inert, also when nested.
    const tpl = survey(`<form action="/send">${F}<template><template></template></form></template>${EVIL}</form>`);
    assertEq([tpl.forms[0]?.submitActions.length, tpl.untrustedReason], [1, null], "template: nested template does not hide the real button");

    // <noscript>: parsed as raw text (scripting on); a scripting-off parse that yields other forms → untrusted.
    const ns = survey(`<form action="/send">${F}<noscript>${EVIL}</noscript></form>`);
    assertEq([ns.forms[0]?.submitActions.length, ns.untrustedReason], [0, "noscript_avvik"], "noscript: button only without scripting → noscript_avvik");
    assertEq(survey(`<noscript><img src="/pixel.gif"></noscript><form action="/send">${F}</form>`).untrustedReason, null, "noscript: a tracking pixel changes no form");

    // Ordinary pages carry no untrusted reason.
    assertEq(detectContactForms(page(PLAIN_FORM), PAGE, SITE).untrustedReason, null, "untrustedReason null on an ordinary page");
    assertEq(decodeEntities("a &lt;b&gt; &amp;amp; &#x2F;"), "a <b> &amp; /", "decodeEntities: one pass, markup stays text");
  }

  // 26. Parse bounds: depth, element count and size are capped, and a large adversarial page
  // (duplicate ids, many form= buttons, deep nesting) is analysed in well under 1 s.
  {
    const FIELDS = `<textarea name="m"></textarea><input type="email" name="e">`;
    const deep = "<div>".repeat(CONTACT_FORM_MAX_DEPTH + 10) + `<form action="/send">${FIELDS}</form>`;
    assertEq(detectContactForms(deep, PAGE, SITE).untrustedReason, "html_for_dyp", "bounds: nesting deeper than the cap → html_for_dyp");
    const many = "<br>".repeat(CONTACT_FORM_MAX_ELEMENTS + 1);
    assertEq(detectContactForms(many, PAGE, SITE).untrustedReason, "html_for_mange_tagger", "bounds: too many elements → html_for_mange_tagger");
    const ends = "</x>".repeat(CONTACT_FORM_MAX_END_TAGS + 1);
    assertEq(detectContactForms(ends, PAGE, SITE).untrustedReason, "html_for_mange_tagger", "bounds: too many end tags → html_for_mange_tagger");
    assertEq(detectContactForms("</x>".repeat(CONTACT_FORM_MAX_END_TAGS), PAGE, SITE).untrustedReason, null, "bounds: end tags at the cap are parsed");
    const atLimit = page(`<form action="/send">${FIELDS}</form>`);
    assertEq(detectContactForms(atLimit + " ".repeat(CONTACT_FORM_MAX_HTML_CHARS - atLimit.length), PAGE, SITE).untrustedReason, null, "bounds: exactly at the size limit is parsed");

    // The adversarial page: 200 nested divs, 10 000 forms sharing one id, 20 000 form= buttons.
    const unit = `<form id="x" action="/a">${FIELDS}</form>`;
    const btn = `<button form="x" formaction="/ok">S</button>`;
    const r = linearGuard("perf: 10000 forms sharing an id + 20000 form= buttons at depth 200", (f) =>
      "<div>".repeat(200) + unit.repeat(10_000 * f) + btn.repeat(20_000 * f),
    );
    assertEq([r.untrustedReason, r.formsTotal, r.forms.length], ["utdata_for_stor", 10_000, 0], "perf: large page rejected by the output ceiling (r8)");
    const smaller = detectContactForms("<div>".repeat(200) + unit.repeat(100) + btn.repeat(200), PAGE, SITE);
    assertEq(
      [smaller.untrustedReason, smaller.formsTotal, smaller.forms[0]?.submitActions.length, smaller.forms[0]?.submitActionsOmitted, smaller.forms[1]?.submitActions.length, smaller.forms[0]?.sameSiteAsProducer],
      [null, 100, 50, 150, 0, true],
      "perf: all buttons on the first form with the id",
    );

    // Shapes that are slow for a tree builder without bounds (stack scans per token).
    const MB2 = CONTACT_FORM_MAX_HTML_CHARS;
    let size = MB2;
    const fill = (prefix: string, u: string): string => prefix + u.repeat(Math.ceil((size - prefix.length) / u.length)).slice(0, size - prefix.length);
    const D = "<div>".repeat(CONTACT_FORM_MAX_DEPTH - 10);
    const shapes: Array<[string, () => string]> = [
      ["<div> repeated", () => fill("", "<div>")],
      ["deep + </h1>", () => fill(D, "</h1>")],
      ["deep + </li>", () => fill(D, "</li>")],
      ["deep + <dd>", () => fill(D, "<dd>")],
      ["deep + <button></button>", () => fill(D, "<button></button>")],
      ["deep + text/<i>", () => fill(D, "x<i>y</i>")],
      ["<b><p> repeated", () => fill("", "<b><p>")],
      ["<table> repeated", () => fill("", "<table>")],
      ["<select> repeated", () => fill("", "<select>")],
      ["<div><form></div> repeated", () => fill("", "<div><form></div>")],
      ["<form><textarea>", () => fill("<form><textarea>", "x")],
      ["<b> + deep + text/comments", () => fill("<b>" + D, "x<!---->")],
      ["deep + </h1> at the end-tag cap", () => D + "</h1>".repeat(Math.round((CONTACT_FORM_MAX_END_TAGS * size) / MB2))],
      ["deep svg + <g/>", () => fill("<svg>".repeat(CONTACT_FORM_MAX_DEPTH - 10), "<g/>")],
      ["deep + <p>", () => fill(D, "<p>")],
    ];
    for (const [name, make] of shapes) {
      linearGuard(`perf: ${name}`, (f) => {
        size = Math.round(MB2 * f);
        return make();
      });
    }
  }

  // 27. Review r5 B2: captcha class tokens are checked without a backtracking regex (one long
  // class token was quadratic: 224 KB → 12.6 s); detection semantics are kept.
  {
    const FIELDS = `<textarea name="m"></textarea><input type="email" name="e">`;
    const withClass = (cls: string): boolean | undefined => only(page(`<form action="/send">${FIELDS}<div class="${cls}"></div></form>`))?.captcha;
    assertEq(
      ["g-recaptcha", "x h-captcha", "cf-turnstile", "CF-Turnstile y", "frc-captcha", "my-Captcha-box", "a\tnocaptcha_widget\nb"].map(withClass),
      [true, true, true, true, true, true, true],
      "r5 B2: captcha class tokens still detected",
    );
    assertEq(["contact", "cf-turnstiles", "turnstile", "x-cf-turnstile"].map(withClass), [false, false, false, false], "r5 B2: non-captcha classes stay clean");
    const big = linearGuard("r5 B2: one long captcha-like class token", (f) => {
      const n = Math.floor((CONTACT_FORM_MAX_HTML_CHARS * f - 64) / 7);
      return `<div class="${"captcha".repeat(n)}."></div>`;
    });
    assertEq(big.pageCaptcha, true, "r5 B2: the long token still counts as a captcha marker");
    linearGuard("r5 N2: a very long label is classified quickly", (f) =>
      page(`<form action="/send"><label>${"navn epost ".repeat(Math.floor((CONTACT_FORM_MAX_HTML_CHARS * f - 400) / 11))}<input name="x"></label>${FIELDS}</form>`),
    );
  }

  // r6 B1: one long label covering many fields (and <label for> shared by many ids) must not copy
  // its whole text into every field: label text, fields and output scale together, stay bounded.
  {
    const F = `<textarea name="message"></textarea><input type="email" name="e">`;
    const CAP = 2000;
    const labelSum = (s: ContactFormSurvey): { n: number; sum: number; max: number } => {
      const fs = s.forms.flatMap((x) => x.fields);
      const lens = fs.map((x) => x.label.length);
      return { n: fs.length, sum: lens.reduce((a, b) => a + b, 0), max: Math.max(0, ...lens) };
    };
    const shapes: Array<[string, (f: number) => string]> = [
      ["label wrapping many fields", (f) => `<form action="/send"><label>${"x".repeat(Math.round(200_000 * f))}${"<input name=a>".repeat(Math.round(200 * f))}</label>${F}</form>`],
      ["label for= shared by many ids", (f) => `<form action="/send"><label for="x">${"x".repeat(Math.round(200_000 * f))}</label>${"<input id=x name=a>".repeat(Math.round(200 * f))}${F}</form>`],
      ["spaced label wrapping many fields", (f) => `<form action="/send"><label>${"x ".repeat(Math.round(500_000 * f))}${"<input name=a>".repeat(Math.round(1000 * f))}</label>${F}</form>`],
      ["nested labels on one field", (f) => `<form action="/send">${"<label>" + "y".repeat(5000)}`.repeat(Math.max(1, Math.round(100 * f))) + `<input name=a>${"</label>".repeat(Math.max(1, Math.round(100 * f)))}${F}</form>`],
    ];
    for (const [name, make] of shapes) {
      const s = linearGuard(`r6 B1: ${name}`, make);
      const { n, sum, max } = labelSum(s);
      assertEq(n > 2, true, `r6 B1: ${name}: form detected with its fields (${n})`);
      assertEq(max <= CAP, true, `r6 B1: ${name}: each field label ≤ ${CAP} chars (max ${max})`);
      assertEq(sum <= n * CAP, true, `r6 B1: ${name}: Σ label lengths ${sum} ≤ fields × ${CAP}`);
    }
    // A "*" past the cut in a long label still marks its field required.
    const star = only(page(`<form action="/send"><label>Navn ${"z".repeat(5000)} *<input name="navn"></label>${F}</form>`));
    assertEq(star?.fields.find((x) => x.name === "navn")?.required, true, "r6 B1: '*' beyond the label cut still means required");
    const starFor = only(page(`<form action="/send"><label for="nv">Navn ${"z".repeat(5000)} *</label><input id="nv" name="navn">${F}</form>`));
    assertEq(starFor?.fields.find((x) => x.name === "navn")?.required, true, "r6 B1: '*' beyond the label-for cut still means required");
  }

  // r7 B1: the label budget is per SURVEY, not only per field. One long label shared by 59 000
  // fields (wrapping them, or <label for> on 59 000 equal ids) gave 241 MB of JSON from 0.4–0.7 MB
  // of HTML: every field and every nameless required field carried a copy. Now Σ labels ≤
  // max(html, 64 KB) and unfillableRequired is ≤ 50 entries of ≤ 100 chars. The r7 claim "output ≤
  // 2 × html + 128 × CONTACT_FORM_MAX_ELEMENTS + slack" did not hold for many forms (review r8 N1);
  // it is superseded by the hard ceiling of r8 B1: output ≤ 2 × html + CONTACT_FORM_OUTPUT_SLACK,
  // else the page is rejected (untrustedReason "utdata_for_stor"). 59 000 tiny fields (≈85 JSON
  // chars per 7-char <input>) now hit that ceiling; 1 000 fields still show the label semantics.
  {
    const F = `<textarea name="message"></textarea><input type="email" name="e">`;
    const W = "Ord ".repeat(500);
    const shapes: Array<[string, boolean, (n: number, star: string) => string]> = [
      ["wrap", true, (n, star) => `<form action="/send"><label>${W}${star}${"<input>".repeat(n)}</label>${F}</form>`],
      ["for=", true, (n, star) => `<form action="/send"><label for=x>${W}${star}</label>${"<input id=x>".repeat(n)}${F}</form>`],
    ];
    const cases: Array<[string, number, string]> = [];
    for (const [name] of shapes) {
      cases.push([name, 1_000, "*"], [name, 1_000, ""], [name, 59_000, "*"]);
    }
    cases.push(["wrap", 59_000, ""]);
    for (const [name, n, star] of cases) {
      const make = shapes.find((x) => x[0] === name)![2];
      const html = make(n, star);
      const s = detectContactForms(html, PAGE, SITE);
      const out = JSON.stringify(s).length;
      const f = s.forms[0];
      const tag = `r7 B1: ${name} ${star ? "with" : "without"} '*', ${n} fields (${html.length} chars → ${out})`;
      assertEq(out <= CONTACT_FORM_OUTPUT_FACTOR * html.length + CONTACT_FORM_OUTPUT_SLACK, true, `${tag}: output ≤ 2 × html + slack`);
      if (n > 50_000) {
        assertEq([s.untrustedReason, s.forms.length, s.formsTotal], ["utdata_for_stor", 0, 1], `${tag}: rejected by the output ceiling`);
        continue;
      }
      assertEq(s.untrustedReason, null, `${tag}: not rejected`);
      assertEq(s.forms.length === 1 && f!.fields.length === n + 2, true, `${tag}: form and all fields reported`);
      const labels = s.forms.flatMap((x) => x.fields).reduce((a, x) => a + JSON.stringify(x.label).length - 2, 0);
      assertEq(labels <= Math.max(html.length, CONTACT_FORM_LABEL_BUDGET_MIN), true, `${tag}: Σ labels ${labels} ≤ max(html, 64 KB)`);
      // Semantics on the first fields are those of an ordinary page: full label, "*" = required.
      assertEq(f?.fields[0]?.label, (W + star).trim().slice(0, 2000).trim(), `${tag}: first field keeps its (per-field cut) label`);
      assertEq(f?.fields.every((x, i) => i >= n || x.required === !!star), true, `${tag}: '*' marks every shared-label field required`);
      assertEq(f?.fields.at(-2)?.role, "message", `${tag}: message field still classified`);
      assertEq(f?.fields.at(-1)?.role, "email", `${tag}: email field still classified`);
      if (star) {
        assertEq(f?.unfillableRequired.length, UNFILLABLE_MAX_ENTRIES, `${tag}: unfillableRequired capped at ${UNFILLABLE_MAX_ENTRIES}`);
        assertEq(f?.unfillableRequiredOmitted, n - UNFILLABLE_MAX_ENTRIES, `${tag}: omitted entries counted`);
        assertEq(f?.unfillableRequired.every((x) => x.length > 0 && x.length <= UNFILLABLE_ENTRY_MAX_CHARS), true, `${tag}: entries ≤ ${UNFILLABLE_ENTRY_MAX_CHARS} chars`);
      } else {
        assertEq([f?.unfillableRequired, f?.unfillableRequiredOmitted], [[], 0], `${tag}: nothing unfillable`);
      }
    }
    // An ordinary page is untouched by the budget: every label in full, the omitted count 0.
    const plain = only(page(PLAIN_FORM));
    assertEq(plain?.fields.map((x) => x.label.length > 0), [true, true, true, true, true, true, false, true, true], "r7 B1: plain form keeps all labels");
    assertEq(plain?.unfillableRequiredOmitted, 0, "r7 B1: plain form omits no unfillable entry");
    // A long name is cut in unfillableRequired; the field's own name is reported as null above
    // FIELD_NAME_MAX_CHARS (r8 N2: a cut name would submit under the wrong key).
    const longName = "n".repeat(500);
    const ln = only(page(`<form action="/send"><input name="${longName}" required>${F}</form>`));
    assertEq(ln?.unfillableRequired, [longName.slice(0, UNFILLABLE_ENTRY_MAX_CHARS)], "r7 B1: unfillable name cut to 100 chars");
    assertEq(ln?.fields[0]?.name, null, "r8 N2: a name over 200 chars is reported as null");
    const okName = "n".repeat(FIELD_NAME_MAX_CHARS);
    assertEq(only(page(`<form action="/send"><input name="${okName}">${F}</form>`))?.fields[0]?.name, okName, "r8 N2: a 200-char name is kept");
    // Escaping counts: labels of quote characters cost two JSON chars each and stay within budget.
    const q = `"`.repeat(1000);
    const qs = detectContactForms(`<form action="/send"><label>${q}${"<input>".repeat(1_000)}</label>${F}</form>`, PAGE, SITE);
    const qLabels = qs.forms[0]!.fields.reduce((a, x) => a + JSON.stringify(x.label).length - 2, 0);
    assertEq(qLabels <= CONTACT_FORM_LABEL_BUDGET_MIN, true, `r7 B1: escaped label chars charged to the budget (${qLabels})`);
  }

  // r8 B1: resolved action URLs were copied into every form and submit control: 148 KB of HTML gave
  // 200 MB of JSON (and a RangeError at 200 000 chars × 10 000 buttons). Now an action over
  // CONTACT_FORM_MAX_ACTION_CHARS is null (never same-site → fail closed), submitActions is cut to
  // SUBMIT_ACTIONS_MAX_ENTRIES per form after the same-site check has seen every button, and the
  // whole survey is capped at 2 × html + CONTACT_FORM_OUTPUT_SLACK (else "utdata_for_stor").
  {
    const F = `<textarea name="message"></textarea><input type="email" name="e">`;
    const bound = (html: string) => CONTACT_FORM_OUTPUT_FACTOR * html.length + CONTACT_FORM_OUTPUT_SLACK;
    const repros: Array<[string, string, boolean]> = [
      ["repro 1: long form action × 2 000 formmethod buttons", `<form action="/${"a".repeat(100_000)}">${F}${"<button formmethod=post>".repeat(2_000)}</form>`, true],
      ["repro 1b: 200 000-char action × 10 000 buttons", `<form action="/${"a".repeat(200_000)}">${F}${"<button formmethod=post>".repeat(10_000)}</form>`, true],
      ["repro 2: long <base> × 5 000 formaction buttons", `<base href="https://www.gard.no/${"a".repeat(100_000)}/"><form action="/send">${F}${"<button formaction=b>".repeat(5_000)}</form>`, false],
      ["repro 3: long <base> × 2 000 forms", `<base href="https://www.gard.no/${"a".repeat(100_000)}/">` + `<form action=x>${F}</form>`.repeat(2_000), true],
    ];
    for (const [name, html, formActionCut] of repros) {
      let s: ContactFormSurvey | undefined;
      let threw = "";
      try {
        s = detectContactForms(html, PAGE, SITE);
      } catch (e) {
        threw = String(e);
      }
      assertEq(threw, "", `r8 B1: ${name}: no exception`);
      let out = Infinity;
      try {
        out = JSON.stringify(s).length;
      } catch {
        /* RangeError: stays Infinity */
      }
      assertEq(out <= bound(html), true, `r8 B1: ${name}: output ${out} ≤ 2 × ${html.length} + slack`);
      assertEq(s?.forms.every((f) => !f.sameSiteAsProducer && f.skipReason !== null), true, `r8 B1: ${name}: no form trusted`);
      assertEq(
        s?.forms.every((f) => (f.action === null) === formActionCut && f.submitActions.every((a) => a.action === null)),
        true,
        `r8 B1: ${name}: over-long actions reported as null`,
      );
      assertEq(s?.forms.every((f) => f.submitActions.length <= SUBMIT_ACTIONS_MAX_ENTRIES), true, `r8 B1: ${name}: submitActions capped`);
    }
    // Repro 1 in detail: one form, cut to 50 submitActions with the rest counted, skipped as annet_domene.
    const r1 = detectContactForms(repros[0]![1], PAGE, SITE);
    assertEq(
      [r1.untrustedReason, r1.forms.length, r1.forms[0]?.submitActions.length, r1.forms[0]?.submitActionsOmitted, r1.forms[0]?.skipReason],
      [null, 1, SUBMIT_ACTIONS_MAX_ENTRIES, 2_000 - SUBMIT_ACTIONS_MAX_ENTRIES, "annet_domene"],
      "r8 B1: repro 1 → 50 submitActions, 1 950 omitted, annet_domene",
    );
    // An action of exactly the limit is kept and same-site; one char more is null.
    const path = (n: number) => "/" + "p".repeat(n - "https://www.gard.no/".length);
    const atLimit = only(page(`<form action="${path(CONTACT_FORM_MAX_ACTION_CHARS)}">${F}</form>`));
    assertEq([atLimit?.action?.length, atLimit?.sameSiteAsProducer], [CONTACT_FORM_MAX_ACTION_CHARS, true], "r8 B1: action at the limit kept");
    const overLimit = only(page(`<form action="${path(CONTACT_FORM_MAX_ACTION_CHARS + 1)}">${F}</form>`));
    assertEq([overLimit?.action, overLimit?.sameSiteAsProducer, overLimit?.skipReason], [null, false, "annet_domene"], "r8 B1: action over the limit → null, fail closed");
    // Fail closed after the cut: a foreign formaction (or a dialog formmethod) on a button past #50.
    const own = "<button formaction=/send>".repeat(60);
    const foreign = only(page(`<form action="/send">${F}${own}<button formaction="https://evil.example/x">Send</button></form>`));
    assertEq(
      [foreign?.submitActions.length, foreign?.submitActionsOmitted, foreign?.sameSiteAsProducer, foreign?.skipReason],
      [SUBMIT_ACTIONS_MAX_ENTRIES, 61 - SUBMIT_ACTIONS_MAX_ENTRIES, false, "annet_domene"],
      "r8 B1: foreign formaction on button #61 still makes the form untrusted",
    );
    assertEq(foreign?.submitActions.every((a) => a.action === "https://www.gard.no/send"), true, "r8 B1: the reported 50 are the first ones");
    const longBtn = only(page(`<form action="/send">${F}${own}<button formaction="${path(CONTACT_FORM_MAX_ACTION_CHARS + 1)}">Send</button></form>`));
    assertEq([longBtn?.sameSiteAsProducer, longBtn?.skipReason], [false, "annet_domene"], "r8 B1: over-long formaction on button #61 → untrusted");
    const dialog = only(page(`<form action="/send" method="post">${F}${own}<button formmethod="dialog">Lukk</button></form>`));
    assertEq(dialog?.skipReason, "metode_dialog", "r8 B1: dialog formmethod on button #61 still seen");
    // An ordinary page is unchanged.
    const plain = detectContactForms(page(PLAIN_FORM), PAGE, SITE);
    assertEq(
      [plain.untrustedReason, plain.forms[0]?.action, plain.forms[0]?.submitActions, plain.forms[0]?.submitActionsOmitted, plain.forms[0]?.sameSiteAsProducer],
      [null, "https://www.gard.no/send", [], 0, true],
      "r8 B1: plain form keeps its action, nothing omitted, not rejected",
    );
    const withBtn = only(page(PLAIN_FORM.replace('<button type="submit">', '<button type="submit" formaction="/send2">')));
    assertEq([withBtn?.submitActions, withBtn?.submitActionsOmitted], [[{ action: "https://www.gard.no/send2", method: null }], 0], "r8 B1: one formaction kept");
    // Total ceiling: many small forms, each under every per-field cap, together over 2 × html + slack.
    const many = `<form action="/send">${F}${"<input>".repeat(40)}</form>`.repeat(1_000);
    const big = detectContactForms(many, PAGE, SITE);
    assertEq(
      [big.untrustedReason, big.forms.length, big.formsTotal],
      ["utdata_for_stor", 0, 1_000],
      "r8 B1: survey over the ceiling → utdata_for_stor, no forms",
    );
    assertEq(JSON.stringify(big).length <= bound(many), true, "r8 B1: the rejection itself is small");
    const fewer = detectContactForms(`<form action="/send">${F}${"<input>".repeat(40)}</form>`.repeat(50), PAGE, SITE);
    assertEq([fewer.untrustedReason, fewer.forms.length], [null, 50], "r8 B1: 50 such forms stay under the ceiling");
    linearGuard("r8 B1: 10 000 buttons with a 200 000-char action", (f) =>
      `<form action="/${"a".repeat(200_000)}">${F}${"<button formmethod=post>".repeat(Math.round(10_000 * f))}</form>`,
    );
    // r8 N3: cuts never split a surrogate pair.
    assertEq(sliceUnits("ab\u{1F600}c", 3), "ab", "r8 N3: high surrogate at the cut is dropped");
    assertEq(sliceUnits("ab\u{1F600}c", 4), "ab\u{1F600}", "r8 N3: whole pair kept");
    assertEq(sliceUnits("abc", 5), "abc", "r8 N3: short string unchanged");
    const emoji = "\u{1F600}".repeat(1500); // 3 000 code units, the label cut is at 2 000 (even) → shift by one
    const em = only(page(`<form action="/send"><label>x${emoji}<input name=a></label>${F}</form>`));
    const lab = em?.fields[0]?.label ?? "";
    assertEq(lab.length > 0 && !/[\uD800-\uDBFF]$/.test(lab), true, "r8 N3: label cut does not end in a lone high surrogate");
  }

  return { passed, failed, failures };
}

if (require.main === module) {
  const r = runContactFormDetectorTests({ log: true });
  console.log(`\ncontact-form-detector: ${r.passed} passed, ${r.failed} failed`);
  if (r.failed > 0) {
    console.log(r.failures.join("\n"));
    process.exit(1);
  }
}
