/**
 * contact-form-survey.test.ts — dev-request 2026-10-03-rfb-kontaktskjema-
 * henvendelser, slice 2 (kartlegging, tørrkjøring): the contact-form survey
 * (services/contact-form-survey.ts) and its admin routes
 * (routes/admin-contact-form-survey.ts). Fake network only (an injected
 * fetch), an in-memory DB pinned for the route part (restored in finally).
 *
 * Covers: the switch (off = 404, nothing fetched or written), candidate
 * selection (traceable e-mail source), robots.txt denial, the same-site
 * restriction (links, redirects, form actions), the response-size cap,
 * aggregation, and that no e-mail address reaches a stored row or an answer.
 *
 * Two ways to run:
 *   1. Standalone:  npx tsx src/services/contact-form-survey.test.ts
 *   2. Wired into the gate: tests/test.ts calls runContactFormSurveyTests().
 */

import type { SiteSurveyResult, SurveyFormRecord, SurveyResultRow } from "./contact-form-survey";

export interface TestSummary {
  passed: number;
  failed: number;
  failures: string[];
}

type FakeRoute = { status?: number; body?: string; contentType?: string; headers?: Record<string, string>; stream?: number };

function makeFetch(routes: Record<string, FakeRoute>) {
  const calls: Array<{ url: string; method: string; redirect: string | undefined }> = [];
  const impl = (async (input: any, init?: RequestInit) => {
    const url = String(typeof input === "string" ? input : input?.url ?? input);
    calls.push({ url, method: String(init?.method ?? "GET"), redirect: init?.redirect });
    const r: FakeRoute = routes[url] ?? { status: 404, body: "<html><body>404</body></html>" };
    const headers: Record<string, string> = { "content-type": r.contentType ?? "text/html; charset=utf-8", ...(r.headers ?? {}) };
    let body: BodyInitLike = r.body ?? "";
    if (r.stream) {
      // A body of `stream` bytes in 64 KB chunks, no content-length.
      const total = r.stream;
      let sent = 0;
      body = new ReadableStream<Uint8Array>({
        pull(ctrl) {
          if (sent >= total) return ctrl.close();
          const n = Math.min(65536, total - sent);
          sent += n;
          ctrl.enqueue(new Uint8Array(n).fill(0x61));
        },
      });
    }
    const status = r.status ?? 200;
    return new Response([204, 304].includes(status) ? null : (body as any), { status, headers });
  }) as unknown as typeof fetch;
  return { impl, calls };
}
type BodyInitLike = string | ReadableStream<Uint8Array>;

function callRoute(
  router: any,
  opts: { method?: string; path: string; headers?: Record<string, string>; body?: any; query?: Record<string, string> },
): Promise<{ status: number; body: any }> {
  return new Promise((resolve) => {
    const req: any = {
      method: opts.method || "GET",
      url: opts.path,
      originalUrl: opts.path,
      path: opts.path,
      params: {},
      query: opts.query ?? {},
      headers: opts.headers || {},
      body: opts.body,
      get() {
        return undefined;
      },
    };
    const res: any = {
      statusCode: 200,
      status(code: number) {
        this.statusCode = code;
        return this;
      },
      json(payload: any) {
        resolve({ status: this.statusCode, body: payload });
        return this;
      },
      set() {
        return this;
      },
    };
    router.handle(req, res, (err?: any) => {
      resolve({ status: err ? 500 : 404, body: { error: String(err ?? "no route") } });
    });
  });
}

const HTML = (body: string) => `<!doctype html><html><head><meta charset="utf-8"><title>t</title></head><body>${body}</body></html>`;
const ROBOTS_OPEN: FakeRoute = { body: "User-agent: *\nDisallow:\n", contentType: "text/plain" };
const CONTACT_FORM = (action = "/send", extra = "") =>
  `<form action="${action}" method="post">
     <label for="n">Navn</label><input id="n" name="navn" type="text" required>
     <label for="e">E-post</label><input id="e" name="epost" type="email" required>
     <label for="t">Telefon</label><input id="t" name="telefon" type="tel">
     <label for="m">Melding</label><textarea id="m" name="melding" required></textarea>
     ${extra}
     <button type="submit">Send</button>
   </form>`;
const CONSENT = `<label><input type="checkbox" name="samtykke" required> Jeg godtar at opplysningene mine lagres</label>`;
const EMAIL_IN_TEXT_RE = /[A-Za-z0-9._%+\-]+(?:@|%40)[A-Za-z0-9\-]+(?:\.[A-Za-z0-9\-]+)+/;

export async function runContactFormSurveyTests(opts: { log?: boolean } = {}): Promise<TestSummary> {
  const log = opts.log ?? false;
  let passed = 0;
  let failed = 0;
  const failures: string[] = [];
  const assertEq = (actual: unknown, expected: unknown, label: string): void => {
    if (JSON.stringify(actual) === JSON.stringify(expected)) {
      passed++;
      if (log) console.log(`  ok ${label}`);
    } else {
      failed++;
      const msg = `✗ ${label}\n    expected: ${JSON.stringify(expected)}\n    actual:   ${JSON.stringify(actual)}`;
      failures.push(msg);
      if (log) console.log("  " + msg);
    }
  };
  const assertTrue = (c: boolean, label: string) => assertEq(c, true, label);

  const svc = require("./contact-form-survey") as typeof import("./contact-form-survey");
  const robots = require("./product-import/robots") as typeof import("./product-import/robots");
  const noSleep = async () => {};

  try {
    // ── switch ─────────────────────────────────────────────────────────────
    for (const [v, want] of [
      [undefined, false], ["", false], ["0", false], ["off", false], ["false", false], ["yes", false],
      ["1", true], ["on", true], ["true", true], [" ON ", true], ["True", true],
    ] as Array<[string | undefined, boolean]>) {
      assertEq(svc.contactFormSurveyEnabled({ RFB_CONTACT_FORM_SURVEY_ENABLED: v }), want, `switch ${JSON.stringify(v)} → ${want}`);
    }

    // ── traceable e-mail source ────────────────────────────────────────────
    const prov = (o: unknown) => JSON.stringify({ email: o });
    const T: Array<[string | null, string | null, boolean, string]> = [
      [null, prov([{ value: "a@b.no", source_type: "homepage", source_url: "https://b.no/kontakt" }]), false, "no e-mail → not traceable"],
      ["post@gard.no", null, false, "no provenance → not traceable"],
      ["post@gard.no", "{not json", false, "malformed provenance → not traceable"],
      ["post@gard.no", prov([{ value: "post@gard.no", source_type: "homepage", source_url: "https://gard.no/kontakt" }]), true, "array record with source_url and same value → traceable"],
      ["Post@Gard.no", prov([{ value: "post@gard.no", source_url: "https://gard.no/" }]), true, "value compare is case-insensitive"],
      ["post@gard.no", prov([{ value: "annen@gard.no", source_url: "https://gard.no/" }]), false, "source for another address → not traceable"],
      ["post@gard.no", prov([{ value: "post@gard.no", source_type: "homepage" }]), false, "record without source_url → not traceable"],
      ["post@gard.no", prov([{ value: "post@gard.no", source_url: "gard.no/kontakt" }]), false, "source_url not http(s) → not traceable"],
      ["post@gard.no", prov({ sources: [{ source_url: "https://gard.no/kontakt" }] }), true, "legacy {sources:[…]} shape without value → traceable"],
      ["post@gard.no", prov({ value: "post@gard.no", source_url: "http://gard.no/" }), true, "single bare record → traceable"],
      ["post@gard.no", JSON.stringify({ phone: [{ source_url: "https://gard.no" }] }), false, "provenance only on another field → not traceable"],
    ];
    for (const [email, p, want, label] of T) assertEq(svc.hasTraceableEmail(email, p), want, `traceable: ${label}`);

    // ── redaction ──────────────────────────────────────────────────────────
    assertEq(svc.redactEmails("https://formsubmit.co/post@gard.no?x=1"), "https://formsubmit.co/[e-post]?x=1", "redact: address in a URL path");
    assertEq(svc.redactEmails("mailto:ola%40gard.no"), "mailto:[e-post]", "redact: URL-encoded @");
    assertEq(svc.redactEmails("ingen adresse her"), "ingen adresse her", "redact: plain text unchanged");
    assertEq(svc.redactEmailsDeep({ a: ["x@y.no", 3, null], b: { c: "z@w.com" } }), { a: ["[e-post]", 3, null], b: { c: "[e-post]" } }, "redact: deep");

    // ── surveyProducerSite: happy path, own-site contact page ─────────────
    {
      robots.__clearRobotsCacheForTesting();
      const f = makeFetch({
        "https://gard.no/robots.txt": ROBOTS_OPEN,
        "https://gard.no/": {
          body: HTML(`<a href="/kontakt">Kontakt oss</a> <a href="https://annen.no/kontakt">Kontakt annen</a> <a href="/om-oss">Om oss</a>`),
        },
        "https://gard.no/kontakt": { body: HTML(CONTACT_FORM("/send", CONSENT)) },
      });
      const r = await svc.surveyProducerSite("https://gard.no", 900, { fetchImpl: f.impl, sleep: noSleep });
      assertEq(r.outcome, "skjema_paa_egen_side", "site: form on the own contact page");
      assertEq(f.calls.map((c) => c.url), ["https://gard.no/robots.txt", "https://gard.no/", "https://gard.no/kontakt"], "site: robots, front page, own contact page only (no other host, no about page)");
      assertTrue(f.calls.every((c) => c.method === "GET"), "site: GET only");
      assertTrue(f.calls.every((c) => c.redirect === "manual"), "site: redirects are followed by hand");
      const form = r.forms[0]!;
      assertEq(
        [form.has_name, form.has_email, form.has_message, form.has_phone, form.phone_required, form.has_consent_required, form.captcha, form.same_site, form.skip_reason],
        [true, true, true, true, false, true, false, true, null],
        "site: field flags + no skip reason",
      );
      assertEq(r.forms.length, 1, "site: one form");
      assertEq(r.message_length, 900, "site: message length carried");
    }

    // ── robots.txt denial ──────────────────────────────────────────────────
    {
      robots.__clearRobotsCacheForTesting();
      const f = makeFetch({
        "https://nekt.no/robots.txt": { body: "User-agent: *\nDisallow: /\n", contentType: "text/plain" },
        "https://nekt.no/": { body: HTML(CONTACT_FORM()) },
      });
      const r = await svc.surveyProducerSite("https://nekt.no/", null, { fetchImpl: f.impl, sleep: noSleep });
      assertEq(r.outcome, "robots_blocked", "robots: Disallow / → robots_blocked");
      assertEq(f.calls.map((c) => c.url), ["https://nekt.no/robots.txt"], "robots: only robots.txt fetched");

      robots.__clearRobotsCacheForTesting();
      const f2 = makeFetch({
        "https://delvis.no/robots.txt": { body: "User-agent: lokal-rfb-scraper\nDisallow: /kontakt\n", contentType: "text/plain" },
        "https://delvis.no/": { body: HTML(`<a href="/kontakt">Kontakt</a>`) },
        "https://delvis.no/kontakt": { body: HTML(CONTACT_FORM()) },
      });
      const r2 = await svc.surveyProducerSite("https://delvis.no", null, { fetchImpl: f2.impl, sleep: noSleep });
      assertEq(r2.outcome, "ingen_skjema", "robots: disallowed contact page not read");
      assertEq(f2.calls.map((c) => c.url), ["https://delvis.no/robots.txt", "https://delvis.no/"], "robots: disallowed contact page not fetched");
      assertEq(r2.pages.map((p) => p.status), ["ok", "robots_blocked"], "robots: page recorded as robots_blocked");

      robots.__clearRobotsCacheForTesting();
      const f3 = makeFetch({ "https://nede.no/robots.txt": { status: 503, body: "down", contentType: "text/plain" } });
      const r3 = await svc.surveyProducerSite("https://nede.no", null, { fetchImpl: f3.impl, sleep: noSleep });
      assertEq(r3.outcome, "fetch_failed:robots_http_5xx", "robots: unreadable robots.txt → stop (fail closed)");
      assertTrue(f3.calls.every((c) => c.url.endsWith("/robots.txt")), "robots: nothing else fetched after a 5xx robots.txt");

      robots.__clearRobotsCacheForTesting();
      const f4 = makeFetch({ "https://ingen-robots.no/": { body: HTML(CONTACT_FORM()) } });
      const r4 = await svc.surveyProducerSite("https://ingen-robots.no", null, { fetchImpl: f4.impl, sleep: noSleep });
      assertEq(r4.outcome, "skjema_paa_egen_side", "robots: 404 robots.txt = allowed");
    }

    // ── same-site restriction ──────────────────────────────────────────────
    {
      robots.__clearRobotsCacheForTesting();
      const f = makeFetch({
        "https://flytt.no/robots.txt": ROBOTS_OPEN,
        "https://flytt.no/": { status: 301, headers: { location: "https://annet-domene.no/" } },
        "https://annet-domene.no/": { body: HTML(CONTACT_FORM()) },
      });
      const r = await svc.surveyProducerSite("https://flytt.no", null, { fetchImpl: f.impl, sleep: noSleep });
      assertEq(r.outcome, "offsite_redirect", "same-site: redirect to another domain → offsite_redirect");
      assertTrue(!f.calls.some((c) => c.url.includes("annet-domene.no")), "same-site: the other domain is never requested");

      robots.__clearRobotsCacheForTesting();
      const f2 = makeFetch({
        "https://www.www-gard.no/robots.txt": ROBOTS_OPEN,
        "https://www.www-gard.no/": { status: 302, headers: { location: "/hjem" } },
        "https://www.www-gard.no/hjem": { body: HTML(CONTACT_FORM()) },
      });
      const r2 = await svc.surveyProducerSite("https://www.www-gard.no", null, { fetchImpl: f2.impl, sleep: noSleep });
      assertEq(r2.outcome, "skjema_paa_egen_side", "same-site: same-host redirect is followed");
      assertEq(r2.pages[0]?.url, "https://www.www-gard.no/hjem", "same-site: final URL recorded");

      robots.__clearRobotsCacheForTesting();
      const f2b = makeFetch({
        "https://tvilling.no/robots.txt": ROBOTS_OPEN,
        "https://tvilling.no/": { status: 301, headers: { location: "https://www.tvilling.no/" } },
        "https://www.tvilling.no/robots.txt": { body: "User-agent: *\nDisallow: /\n", contentType: "text/plain" },
        "https://www.tvilling.no/": { body: HTML(CONTACT_FORM()) },
      });
      const r2b = await svc.surveyProducerSite("https://tvilling.no", null, { fetchImpl: f2b.impl, sleep: noSleep });
      assertEq(r2b.outcome, "robots_blocked", "robots: the redirect target host's own robots.txt is honoured");
      assertEq(r2b.forms.length, 0, "robots: nothing recorded from a page its host disallows");
      assertTrue(!f2b.calls.some((c) => c.url === "https://www.tvilling.no/"), "robots: the disallowed redirect target is never requested");
    }

    // ── robots.txt checked BEFORE each redirect hop is requested (r1 B1) ───
    {
      // (1) Same host: /kontakt → 302 /privat/kontakt, robots Disallow: /privat/.
      robots.__clearRobotsCacheForTesting();
      const f = makeFetch({
        "https://gard.no/robots.txt": { body: "User-agent: *\nDisallow: /privat/\n", contentType: "text/plain" },
        "https://gard.no/": { body: HTML(`<a href="/kontakt">Kontakt oss</a>`) },
        "https://gard.no/kontakt": { status: 302, headers: { location: "/privat/kontakt" } },
        "https://gard.no/privat/kontakt": { body: HTML(CONTACT_FORM()) },
      });
      const r = await svc.surveyProducerSite("https://gard.no", null, { fetchImpl: f.impl, sleep: noSleep });
      assertTrue(!f.calls.some((c) => c.url === "https://gard.no/privat/kontakt"), "hop robots: /privat/kontakt (disallowed redirect target) is never requested");
      assertEq(f.calls.map((c) => c.url), ["https://gard.no/robots.txt", "https://gard.no/", "https://gard.no/kontakt"], "hop robots: same-host — only robots, front page and the redirecting URL");
      assertEq(r.pages[1], { url: "https://gard.no/privat/kontakt", kind: "kontaktside", status: "robots_blocked", reason: "disallowed" }, "hop robots: blocked hop recorded with its own URL");
      assertEq([r.outcome, r.forms.length], ["ingen_skjema", 0], "hop robots: nothing read from the blocked hop");

      // (2) New host: gard2.no/ → 301 https://www.gard2.no/, www robots Disallow: /.
      robots.__clearRobotsCacheForTesting();
      const f2 = makeFetch({
        "https://gard2.no/robots.txt": ROBOTS_OPEN,
        "https://gard2.no/": { status: 301, headers: { location: "https://www.gard2.no/" } },
        "https://www.gard2.no/robots.txt": { body: "User-agent: *\nDisallow: /\n", contentType: "text/plain" },
        "https://www.gard2.no/": { body: HTML(CONTACT_FORM()) },
      });
      const r2 = await svc.surveyProducerSite("https://gard2.no", null, { fetchImpl: f2.impl, sleep: noSleep });
      assertTrue(!f2.calls.some((c) => c.url === "https://www.gard2.no/"), "hop robots: https://www.gard2.no/ (disallowed on the new host) is never requested");
      assertEq(
        f2.calls.map((c) => c.url),
        ["https://gard2.no/robots.txt", "https://gard2.no/", "https://www.gard2.no/robots.txt"],
        "hop robots: the new host's robots.txt is fetched before any page on it",
      );
      assertEq([r2.outcome, r2.pages[0]?.url, r2.pages[0]?.status], ["robots_blocked", "https://www.gard2.no/", "robots_blocked"], "hop robots: new host → robots_blocked");

      // (2b) New host allowed: www robots.txt is still read before the www page.
      robots.__clearRobotsCacheForTesting();
      const f2c = makeFetch({
        "https://gard3.no/robots.txt": ROBOTS_OPEN,
        "https://gard3.no/": { status: 301, headers: { location: "https://www.gard3.no/" } },
        "https://www.gard3.no/robots.txt": ROBOTS_OPEN,
        "https://www.gard3.no/": { body: HTML(CONTACT_FORM()) },
      });
      const r2c = await svc.surveyProducerSite("https://gard3.no", null, { fetchImpl: f2c.impl, sleep: noSleep });
      assertEq(
        f2c.calls.map((c) => c.url),
        ["https://gard3.no/robots.txt", "https://gard3.no/", "https://www.gard3.no/robots.txt", "https://www.gard3.no/"],
        "hop robots: allowed new host — its robots.txt before its page",
      );
      assertEq(r2c.outcome, "skjema_paa_egen_side", "hop robots: allowed new host is read");

      // (3) Intermediate hop: / → 302 /a/ → 302 /mellom/ → 302 /slutt, robots Disallow: /mellom/.
      robots.__clearRobotsCacheForTesting();
      const f3 = makeFetch({
        "https://mellom.no/robots.txt": { body: "User-agent: *\nDisallow: /mellom/\n", contentType: "text/plain" },
        "https://mellom.no/": { status: 302, headers: { location: "/a/" } },
        "https://mellom.no/a/": { status: 302, headers: { location: "/mellom/" } },
        "https://mellom.no/mellom/": { status: 302, headers: { location: "/slutt" } },
        "https://mellom.no/slutt": { body: HTML(CONTACT_FORM()) },
      });
      const r3 = await svc.surveyProducerSite("https://mellom.no", null, { fetchImpl: f3.impl, sleep: noSleep });
      assertTrue(!f3.calls.some((c) => c.url === "https://mellom.no/mellom/" || c.url === "https://mellom.no/slutt"), "hop robots: disallowed intermediate hop (and beyond) never requested");
      assertEq(f3.calls.map((c) => c.url), ["https://mellom.no/robots.txt", "https://mellom.no/", "https://mellom.no/a/"], "hop robots: allowed hops before it are followed");
      assertEq([r3.outcome, r3.pages[0]?.url], ["robots_blocked", "https://mellom.no/mellom/"], "hop robots: intermediate hop → robots_blocked");

      // (4) Unreadable robots.txt on the hop's new host → stop before the hop.
      robots.__clearRobotsCacheForTesting();
      const f4 = makeFetch({
        "https://gard4.no/robots.txt": ROBOTS_OPEN,
        "https://gard4.no/": { status: 301, headers: { location: "https://www.gard4.no/" } },
        "https://www.gard4.no/robots.txt": { status: 503, body: "down", contentType: "text/plain" },
        "https://www.gard4.no/": { body: HTML(CONTACT_FORM()) },
      });
      const r4 = await svc.surveyProducerSite("https://gard4.no", null, { fetchImpl: f4.impl, sleep: noSleep });
      assertTrue(!f4.calls.some((c) => c.url === "https://www.gard4.no/"), "hop robots: unreadable robots.txt on the new host → page never requested");
      assertEq([r4.outcome, r4.pages[0]?.reason], ["robots_blocked", "robots_http_5xx"], "hop robots: unreadable → robots_blocked with the reason");
    }

    // ── per-host pacing applies to each redirect hop (r1 N3) ──────────────
    {
      robots.__clearRobotsCacheForTesting();
      let clock = 0;
      const slept: number[] = [];
      const fakeNow = () => clock;
      const fakeSleep = async (ms: number) => {
        slept.push(ms);
        clock += ms;
      };
      const f = makeFetch({
        "https://takt.no/robots.txt": ROBOTS_OPEN,
        "https://takt.no/": { status: 302, headers: { location: "/hjem" } },
        "https://takt.no/hjem": { body: HTML(CONTACT_FORM()) },
      });
      const at: Array<[string, number]> = [];
      const timed = (async (input: any, init?: RequestInit) => {
        at.push([String(input), clock]);
        return f.impl(input, init);
      }) as unknown as typeof fetch;
      const { HostPacer } = require("./product-import/extractor") as typeof import("./product-import/extractor");
      const r = await svc.surveyProducerSite("https://takt.no", null, {
        fetchImpl: timed,
        sleep: fakeSleep,
        now: fakeNow,
        pacer: new HostPacer(2000, fakeNow, fakeSleep),
      });
      assertEq(r.outcome, "skjema_paa_egen_side", "pacing: site read");
      assertEq(at, [["https://takt.no/robots.txt", 0], ["https://takt.no/", 2000], ["https://takt.no/hjem", 4000]], "pacing: the redirect hop waits its turn too");
      assertEq(slept, [2000, 2000], "pacing: one wait per request incl. the hop (fake clock, no real sleep)");
    }

    {

      robots.__clearRobotsCacheForTesting();
      const f3 = makeFetch({
        "https://ekstern.no/robots.txt": ROBOTS_OPEN,
        "https://ekstern.no/": { body: HTML(CONTACT_FORM("https://formsubmit.co/post@ekstern.no")) },
      });
      const r3 = await svc.surveyProducerSite("https://ekstern.no", null, { fetchImpl: f3.impl, sleep: noSleep });
      assertEq(r3.outcome, "skjema_annet_domene", "same-site: form posting to another domain is recorded");
      assertEq([r3.forms[0]?.same_site, r3.forms[0]?.skip_reason, r3.forms[0]?.action_host], [false, "annet_domene", "formsubmit.co"], "same-site: annet_domene + action host only");
      assertTrue(!f3.calls.some((c) => c.url.includes("formsubmit")), "same-site: the form action is never requested");

      const f4 = makeFetch({});
      for (const w of ["https://lokalmatportal.no/produsent/gard", "https://gard.wixsite.com/", "", "ftp://gard.no/"]) {
        const r4 = await svc.surveyProducerSite(w, null, { fetchImpl: f4.impl, sleep: noSleep });
        assertEq(r4.outcome, "ikke_egen_side", `same-site: «${w}» is not the producer's own front page`);
      }
      assertEq(f4.calls.length, 0, "same-site: nothing fetched for a site that is not the producer's own");
    }

    // ── response-size cap ──────────────────────────────────────────────────
    {
      robots.__clearRobotsCacheForTesting();
      const f = makeFetch({
        "https://stor.no/robots.txt": ROBOTS_OPEN,
        "https://stor.no/": { body: HTML(CONTACT_FORM()), headers: { "content-length": "5000000" } },
      });
      const r = await svc.surveyProducerSite("https://stor.no", null, { fetchImpl: f.impl, sleep: noSleep, maxBytes: 100_000 });
      assertEq(r.outcome, "for_stor", "size cap: declared content-length above the cap → for_stor");

      robots.__clearRobotsCacheForTesting();
      const f2 = makeFetch({
        "https://strom.no/robots.txt": ROBOTS_OPEN,
        "https://strom.no/": { stream: 400_000 },
      });
      const r2 = await svc.surveyProducerSite("https://strom.no", null, { fetchImpl: f2.impl, sleep: noSleep, maxBytes: 100_000 });
      assertEq(r2.outcome, "for_stor", "size cap: streamed body without content-length is cut at the cap");
      assertEq(f2.calls.filter((c) => c.url === "https://strom.no/").length, 1, "size cap: not retried");

      robots.__clearRobotsCacheForTesting();
      const f3 = makeFetch({
        "https://liten.no/robots.txt": ROBOTS_OPEN,
        "https://liten.no/": { body: HTML(CONTACT_FORM()) },
      });
      const r3 = await svc.surveyProducerSite("https://liten.no", null, { fetchImpl: f3.impl, sleep: noSleep, maxBytes: 100_000 });
      assertEq(r3.outcome, "skjema_paa_egen_side", "size cap: a page below the cap is read");
    }

    // ── captcha, dedupe, melding_for_lang ──────────────────────────────────
    {
      robots.__clearRobotsCacheForTesting();
      const footer = CONTACT_FORM("/send");
      const f = makeFetch({
        "https://bot.no/robots.txt": ROBOTS_OPEN,
        "https://bot.no/": { body: HTML(`<a href="/kontakt">Kontakt</a>${footer}`) },
        "https://bot.no/kontakt": { body: HTML(footer) },
      });
      const r = await svc.surveyProducerSite("https://bot.no", 100, { fetchImpl: f.impl, sleep: noSleep });
      assertEq(r.forms.length, 1, "dedupe: the same footer form on two pages counts once");

      robots.__clearRobotsCacheForTesting();
      const f2 = makeFetch({
        "https://cap.no/robots.txt": ROBOTS_OPEN,
        "https://cap.no/": { body: HTML(CONTACT_FORM("/send", `<div class="g-recaptcha" data-sitekey="x"></div>`)) },
      });
      const r2 = await svc.surveyProducerSite("https://cap.no", 100, { fetchImpl: f2.impl, sleep: noSleep });
      assertEq([r2.forms[0]?.captcha, r2.forms[0]?.skip_reason], [true, "captcha"], "captcha: recorded with skip reason");

      robots.__clearRobotsCacheForTesting();
      const f3 = makeFetch({
        "https://kort.no/robots.txt": ROBOTS_OPEN,
        "https://kort.no/": { body: HTML(CONTACT_FORM("/send").replace('name="melding"', 'name="melding" maxlength="200"')) },
      });
      const r3 = await svc.surveyProducerSite("https://kort.no", 1500, { fetchImpl: f3.impl, sleep: noSleep });
      assertEq([r3.forms[0]?.message_max_length, r3.forms[0]?.skip_reason], [200, "melding_for_lang"], "message length feeds melding_for_lang");
    }

    // ── aggregation (pure) ─────────────────────────────────────────────────
    {
      const form = (o: Partial<SurveyFormRecord>): SurveyFormRecord => ({
        page_url: "https://x.no/", method: "post", action_host: "x.no", same_site: true, captcha: false, skip_reason: null,
        has_name: true, has_email: true, has_message: true, has_phone: false, phone_required: false, has_company: false,
        has_subject: false, has_consent_required: false, has_optional_checkbox: false, message_max_length: null,
        unfillable_required: 0, fields: [], ...o,
      });
      const row = (id: string, outcome: SiteSurveyResult["outcome"], forms: SurveyFormRecord[], pages: SiteSurveyResult["pages"] = []): SurveyResultRow => ({
        agent_id: id, agent_name: id, website: `https://${id}.no`,
        result: { outcome, own_host: `${id}.no`, pages, forms, message_length: 1000, duration_ms: 1 },
      });
      const s = svc.summarizeContactFormSurvey([
        row("a", "skjema_paa_egen_side", [form({ has_phone: true, has_consent_required: true })], [{ url: "u", kind: "forside", status: "ok" }]),
        row("b", "skjema_paa_egen_side", [form({ captcha: true, skip_reason: "captcha" })]),
        row("c", "skjema_annet_domene", [form({ same_site: false, skip_reason: "annet_domene" })]),
        row("d", "ingen_skjema", [], [{ url: "u", kind: "forside", status: "ok", untrusted_reason: "html_avbrutt" }]),
        row("e", "robots_blocked", []),
        row("f", "fetch_failed:timeout", []),
        row("g", "skjema_paa_egen_side", [form({ captcha: true, skip_reason: "captcha" }), form({ phone_required: true, has_phone: true, skip_reason: "telefon_paakrevd" })]),
      ]);
      assertEq(s.candidates_checked, 7, "agg: checked");
      assertEq([s.with_form_on_own_site, s.without_form_on_own_site, s.not_read], [3, 2, 2], "agg: with / without own-site form / not read");
      assertEq([s.producers_with_captcha_form, s.producers_with_usable_form], [2, 1], "agg: captcha producers, usable producers");
      assertEq(s.producers_by_skip_reason, { ingen: 1, captcha: 2 }, "agg: producers by skip reason (first own-site form when none usable)");
      assertEq(s.forms_by_skip_reason, { ingen: 1, captcha: 2, annet_domene: 1, telefon_paakrevd: 1 }, "agg: forms by skip reason");
      assertEq([s.forms_total, s.forms_on_own_site], [5, 4], "agg: form counts");
      assertEq(
        [s.field_counts.has_email, s.field_counts.has_phone, s.field_counts.phone_required, s.field_counts.has_consent_required, s.field_counts.captcha],
        [4, 2, 1, 1, 2],
        "agg: field counts over own-site forms",
      );
      assertEq(s.by_outcome, { skjema_paa_egen_side: 3, skjema_annet_domene: 1, ingen_skjema: 1, robots_blocked: 1, "fetch_failed:timeout": 1 }, "agg: by outcome");
      assertEq([s.pages_fetched_ok, s.pages_by_untrusted_reason], [2, { html_avbrutt: 1 }], "agg: pages");
    }

    // ── DB: candidate selection, routes, switch, no e-mail in output ──────
    const prevKey = process.env.ADMIN_KEY;
    const prevAnalyticsKey = process.env.ANALYTICS_ADMIN_KEY;
    const prevSwitch = process.env.RFB_CONTACT_FORM_SURVEY_ENABLED;
    const initMod = require("../database/init") as typeof import("../database/init");
    const restoreDb = initMod.__pinInMemoryDbForTesting();
    try {
      const key = "cfs-test-key";
      process.env.ADMIN_KEY = key;
      delete process.env.ANALYTICS_ADMIN_KEY;
      const db = initMod.getDb();
      const add = (id: string, o: { website?: string | null; kEmail?: string | null; contactEmail?: string | null; prov?: string; umbrella?: string | null; active?: number; vetted?: number }) => {
        db.prepare(
          `INSERT INTO agents (id, name, description, provider, contact_email, url, role, api_key, is_verified, umbrella_type, is_active, is_vetted)
           VALUES (?, ?, 'd', 'p', ?, 'https://x', 'producer', ?, 0, ?, ?, ?)`,
        ).run(id, `Gård ${id}`, o.contactEmail ?? "", `key-${id}`, o.umbrella ?? null, o.active ?? 1, o.vetted ?? 1);
        db.prepare(`INSERT INTO agent_knowledge (agent_id, website, email, field_provenance) VALUES (?, ?, ?, ?)`).run(
          id, o.website ?? null, o.kEmail ?? null, o.prov ?? "{}",
        );
      };
      const traced = JSON.stringify({ email: [{ value: "post@sporet.no", source_type: "homepage", source_url: "https://sporet.no/kontakt" }] });
      add("cfs-a-uten-epost", { website: "https://uten.no" });
      add("cfs-b-usporet", { website: "https://usporet.no", kEmail: "gjettet@usporet.no", contactEmail: "gjettet@usporet.no" });
      add("cfs-c-sporet", { website: "https://sporet.no", kEmail: "post@sporet.no", prov: traced });
      add("cfs-d-paraply", { website: "https://paraply.no", umbrella: "venue" });
      add("cfs-e-inaktiv", { website: "https://inaktiv.no", active: 0 });
      add("cfs-f-karantene", { website: "https://karantene.no", vetted: 0 });
      add("cfs-g-ingen-side", { website: "  " });
      add("cfs-h-egen-plattform", { website: "https://rettfrabonden.com/produsent/x" });
      add("cfs-i-robots", { website: "https://robots-nei.no" });

      const pool = svc.selectSurveyPool(db).map((r) => r.agent_id);
      assertEq(pool, ["cfs-a-uten-epost", "cfs-b-usporet", "cfs-i-robots"], "select: no traceable e-mail, active, vetted, not umbrella, has own website");
      assertTrue(svc.selectSurveyPool(db).every((r) => Object.keys(r).sort().join(",") === "agent_id,agent_name,website"), "select: rows carry no e-mail field");
      assertEq(svc.selectSurveyCandidates({ limit: 2 }, db).map((r) => r.agent_id), ["cfs-a-uten-epost", "cfs-b-usporet"], "select: per-run cap");
      assertEq(svc.selectSurveyCandidates({ agentIds: ["cfs-c-sporet", "cfs-b-usporet"] }, db).map((r) => r.agent_id), ["cfs-b-usporet"], "select: agentIds stay inside the pool");
      assertEq(svc.clampSurveyLimit(10_000), svc.CONTACT_FORM_SURVEY_MAX_LIMIT, "select: limit clamped to the max");

      const snapshot = () =>
        JSON.stringify({
          a: db.prepare(`SELECT * FROM agents ORDER BY id`).all(),
          k: db.prepare(`SELECT * FROM agent_knowledge ORDER BY agent_id`).all(),
        });
      const before = snapshot();

      robots.__clearRobotsCacheForTesting();
      const f = makeFetch({
        "https://uten.no/robots.txt": ROBOTS_OPEN,
        "https://uten.no/": { body: HTML(`<a href="/kontakt-oss">Kontakt</a>`) },
        "https://uten.no/kontakt-oss": {
          body: HTML(CONTACT_FORM("/send", `${CONSENT}<input type="text" name="ola.nordmann@uten.no" placeholder="ola@uten.no">`)),
        },
        "https://usporet.no/robots.txt": ROBOTS_OPEN,
        "https://usporet.no/": { body: HTML(`<p>Skriv til gjettet@usporet.no</p>` + CONTACT_FORM("https://formsubmit.co/gjettet@usporet.no")) },
        "https://robots-nei.no/robots.txt": { body: "User-agent: *\nDisallow: /\n", contentType: "text/plain" },
      });
      svc.__setSurveyDepsForTesting({ fetchImpl: f.impl, sleep: noSleep, hostIntervalMs: 0, messageLengthFor: () => 1200 });
      const router = (require("../routes/admin-contact-form-survey") as { default: any }).default;

      // Switch off → 404 everywhere, nothing fetched, nothing written.
      delete process.env.RFB_CONTACT_FORM_SURVEY_ENABLED;
      const offPost = await callRoute(router, { method: "POST", path: "/", headers: { "x-admin-key": key }, body: {} });
      const offGet = await callRoute(router, { method: "GET", path: "/", headers: { "x-admin-key": key } });
      const offRun = await callRoute(router, { method: "GET", path: "/runs/x", headers: { "x-admin-key": key } });
      assertEq([offPost.status, offGet.status, offRun.status], [404, 404, 404], "switch off: every route → 404");
      process.env.RFB_CONTACT_FORM_SURVEY_ENABLED = "0";
      const offPost2 = await callRoute(router, { method: "POST", path: "/", headers: { "x-admin-key": key }, body: {} });
      assertEq(offPost2.status, 404, "switch '0': POST → 404");
      assertEq(f.calls.length, 0, "switch off: nothing fetched");
      assertEq(
        [db.prepare(`SELECT COUNT(*) AS n FROM contact_form_survey_runs`).get(), db.prepare(`SELECT COUNT(*) AS n FROM contact_form_survey_results`).get()],
        [{ n: 0 }, { n: 0 }],
        "switch off: nothing written",
      );

      process.env.RFB_CONTACT_FORM_SURVEY_ENABLED = "on";
      const noKey = await callRoute(router, { method: "POST", path: "/", body: {} });
      assertEq(noKey.status, 403, "switch on: no key → 403");
      const noKeyGet = await callRoute(router, { method: "GET", path: "/" });
      assertEq(noKeyGet.status, 403, "switch on: GET without key → 403");
      const bad = await callRoute(router, { method: "POST", path: "/", headers: { "x-admin-key": key }, body: { limit: -1 } });
      assertEq(bad.status, 400, "body validation: limit");
      const bad2 = await callRoute(router, { method: "POST", path: "/", headers: { "x-admin-key": key }, body: { agentIds: "x" } });
      assertEq(bad2.status, 400, "body validation: agentIds");

      const started = await callRoute(router, { method: "POST", path: "/", headers: { "x-admin-key": key }, body: {} });
      assertEq([started.status, started.body.candidates_total], [202, 3], "run: 202, three candidates");
      const runId = String(started.body.run_id);
      const busy = await callRoute(router, { method: "POST", path: "/", headers: { "x-admin-key": key }, body: {} });
      assertEq(busy.status, 409, "run: one at a time → 409");
      await svc.__awaitSurveyRunForTesting(runId);

      assertTrue(f.calls.every((c) => c.method === "GET"), "run: GET only");
      assertEq(snapshot(), before, "run: agents / agent_knowledge untouched");

      const got = await callRoute(router, { method: "GET", path: `/runs/${runId}`, headers: { "x-admin-key": key } });
      assertEq([got.status, got.body.status], [200, "completed"], "run: completed");
      const byId = Object.fromEntries((got.body.results as any[]).map((r) => [r.agent_id, r]));
      assertEq(
        [byId["cfs-a-uten-epost"]?.outcome, byId["cfs-b-usporet"]?.outcome, byId["cfs-i-robots"]?.outcome],
        ["skjema_paa_egen_side", "skjema_annet_domene", "robots_blocked"],
        "run: per-producer outcomes",
      );
      assertEq([got.body.summary.with_form_on_own_site, got.body.summary.candidates_checked], [1, 3], "run: summary");

      const overview = await callRoute(router, { method: "GET", path: "/", headers: { "x-admin-key": key }, query: { rows: "1" } });
      assertEq(overview.status, 200, "overview: 200");
      assertEq(overview.body.pool, { candidates_now: 3, mapped: 3, unmapped: 0 }, "overview: pool fully mapped");
      assertEq(overview.body.summary.with_form_on_own_site, 1, "overview: AC2 count");
      assertEq(overview.body.results.length, 3, "overview: ?rows=1 adds rows");

      // No e-mail address in any answer or stored row.
      const stored = JSON.stringify(db.prepare(`SELECT * FROM contact_form_survey_results`).all()) + JSON.stringify(db.prepare(`SELECT * FROM contact_form_survey_runs`).all());
      for (const [label, text] of [["run answer", JSON.stringify(got.body)], ["overview answer", JSON.stringify(overview.body)], ["stored rows", stored]] as const) {
        assertTrue(!EMAIL_IN_TEXT_RE.test(text), `no e-mail: ${label} has no address`);
      }
      assertTrue(JSON.stringify(got.body).includes("[e-post]"), "no e-mail: the field name holding an address is redacted, not dropped");

      // Next run without recheck: nothing left to map.
      const again = await callRoute(router, { method: "POST", path: "/", headers: { "x-admin-key": key }, body: {} });
      assertEq(again.body.candidates_total, 0, "recheck off: mapped producers are not taken again");
      await svc.__awaitSurveyRunForTesting(String(again.body.run_id));
      const re = await callRoute(router, { method: "POST", path: "/", headers: { "x-admin-key": key }, body: { recheck: true, limit: 1 } });
      assertEq(re.body.candidates_total, 1, "recheck on: taken again, capped by limit");
      await svc.__awaitSurveyRunForTesting(String(re.body.run_id));
      const unknown = await callRoute(router, { method: "GET", path: "/runs/nope", headers: { "x-admin-key": key } });
      assertEq(unknown.status, 404, "unknown run → 404");

      // Switch turned off mid-run → the job stops before the next producer (r1 N1).
      const callsBefore = f.calls.length;
      let offAfterFirst = false;
      const switching = (async (input: any, init?: RequestInit) => {
        if (!offAfterFirst) {
          offAfterFirst = true;
          process.env.RFB_CONTACT_FORM_SURVEY_ENABLED = "0";
        }
        return f.impl(input, init);
      }) as unknown as typeof fetch;
      robots.__clearRobotsCacheForTesting();
      svc.__setSurveyDepsForTesting({ fetchImpl: switching, sleep: noSleep, hostIntervalMs: 0, concurrency: 1, messageLengthFor: () => 1200 });
      const mid = await callRoute(router, { method: "POST", path: "/", headers: { "x-admin-key": key }, body: { recheck: true, limit: 3 } });
      assertEq([mid.status, mid.body.candidates_total], [202, 3], "switch off mid-run: started with three");
      await svc.__awaitSurveyRunForTesting(String(mid.body.run_id));
      const midRun = svc.getSurveyRun(String(mid.body.run_id))!;
      assertEq([midRun.status, midRun.candidates_done, midRun.results.length], ["stopped", 1, 1], "switch off mid-run: status stopped, only the producer in progress finished");
      assertTrue(String(midRun.error ?? "").startsWith("switch_off:"), "switch off mid-run: clear reason recorded");
      assertTrue(midRun.finished_at !== null, "switch off mid-run: finished_at set");
      assertTrue(f.calls.slice(callsBefore).every((c) => c.url.includes("uten.no")), "switch off mid-run: no later producer fetched");
      assertEq(svc.activeSurveyRunId(), null, "switch off mid-run: no job left running");
      process.env.RFB_CONTACT_FORM_SURVEY_ENABLED = "on";
    } finally {
      svc.__setSurveyDepsForTesting(null);
      robots.__clearRobotsCacheForTesting();
      restoreDb();
      if (prevKey === undefined) delete process.env.ADMIN_KEY;
      else process.env.ADMIN_KEY = prevKey;
      if (prevAnalyticsKey === undefined) delete process.env.ANALYTICS_ADMIN_KEY;
      else process.env.ANALYTICS_ADMIN_KEY = prevAnalyticsKey;
      if (prevSwitch === undefined) delete process.env.RFB_CONTACT_FORM_SURVEY_ENABLED;
      else process.env.RFB_CONTACT_FORM_SURVEY_ENABLED = prevSwitch;
    }
  } catch (err: any) {
    failed++;
    failures.push("✗ unexpected error: " + String(err?.stack || err?.message || err));
  }
  return { passed, failed, failures };
}

if (require.main === module) {
  runContactFormSurveyTests({ log: true }).then((r) => {
    console.log(`\ncontact-form-survey: ${r.passed} passed, ${r.failed} failed`);
    for (const f of r.failures) console.log(f);
    process.exit(r.failed ? 1 : 0);
  });
}
