/**
 * admin-field-spot-check-source-page.test.ts — POST /admin/field-spot-check
 * "measure right" (A2A dev-request
 * 2026-11-30-stikkproeve-leser-kildesiden-og-pause-paa-ferske-skrivinger,
 * del A):
 *   - the field's recorded source page (field_provenance) is fetched when it
 *     is on the producer's own site, never when it is on another host;
 *   - before an about mismatch stands, the judge's unsupported claims are
 *     searched for on further same-site pages and the judge gets ONE more
 *     look (at most two judge calls);
 *   - before a phone mismatch stands, the number is searched for on further
 *     same-site pages (matched_page_kind "other");
 *   - mismatch_kind: not_on_site | third_party_source | no_source;
 *   - at most FIELD_SPOT_CHECK_MAX_EXTRA_PAGES (8) further pages.
 *
 * Acceptance tests: AK1 (Korslund Gård, about on its source page /welcome),
 * AK2 (PlanBi-like phone on a blog post -> match "other"; a number on no
 * page -> mismatch not_on_site), AK3 (negative control: a claim on no page
 * -> still mismatch).
 *
 * No network: globalThis.fetch is stubbed for the pages (the route has no
 * fetch seam) and the LLM judge is replaced through the route's
 * __setFieldSpotCheckJudgeForTesting seam by a lexical stand-in: a claim is
 * supported when its marker word is on some page handed to the judge.
 *
 * Exported runAdminFieldSpotCheckSourcePageTests({log}) -> Promise<TestSummary>;
 * wired into tests/test.ts.
 * Standalone: npx tsx src/routes/admin-field-spot-check-source-page.test.ts
 */

import Database from "better-sqlite3";
import * as initMod from "../database/init";
import type { AboutJudgeVerdict } from "../services/about-spot-check-judge";

export interface TestSummary {
  passed: number;
  failed: number;
  failures: string[];
}

function callRoute(router: any, headers: Record<string, string>, body: any): Promise<{ status: number; body: any }> {
  return new Promise((resolve) => {
    const req: any = {
      method: "POST", url: "/", originalUrl: "/", query: {}, headers, body, ip: "127.0.0.1",
      get(name: string) { return headers[name.toLowerCase()]; },
    };
    const res: any = {
      statusCode: 200,
      status(code: number) { this.statusCode = code; return this; },
      json(payload: any) { resolve({ status: this.statusCode, body: payload }); return this; },
      end() { resolve({ status: this.statusCode, body: undefined }); return this; },
    };
    router.handle(req, res, (err?: any) => resolve({ status: err ? 500 : 0, body: err ? { error: String(err) } : undefined }));
  });
}

function htmlResponse(status: number, body: string): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: status === 200 ? "OK" : "Not Found",
    url: "",
    headers: { get: (h: string) => (h.toLowerCase() === "content-type" ? "text/html; charset=utf-8" : null) } as unknown as Headers,
    arrayBuffer: async () => new TextEncoder().encode(body).buffer,
    text: async () => body,
  } as unknown as Response;
}

// Neutral prose, so every site carries enough static text
// (FIELD_SPOT_CHECK_MIN_VISIBLE_CHARS) for a real verdict. Shares no
// distinctive word with any stored value below.
const FILLER =
  "<p>" +
  "Velkommen innom når det passer deg. Vi svarer på spørsmål så raskt vi kan, og setter pris på besøk fra både nære og fjerne naboer. ".repeat(12) +
  "</p>";

const page = (title: string, body: string, nav = ""): string =>
  `<html><head><title>${title}</title></head><body><nav>${nav}</nav><h1>${title}</h1>${body}${FILLER}</body></html>`;

// ── Korslund Gård (AK1, AK3): about written from /welcome, which no
//    om/kontakt-type link reaches (the root links /omoss and /om-oss-1).
const KORSLUND = "https://korslundgard.no/";
const KORSLUND_NAV = '<a href="/omoss">Om oss</a><a href="/om-oss-1">Mer om oss</a><a href="/nyheter">Nyheter</a>';
// ── PlanBi-like (AK2): phone only on a blog post.
const PLANBI = "https://planbi.no/";
const PLANBI_NAV = '<a href="/kontakt">Kontakt</a><a href="/blogg/honningsesongen">Blogg: honningsesongen</a><a href="/produkter">Produkter</a>';
// ── Ølmheim-like: a claim on a linked product page (second judge look).
const OLMHEIM = "https://olmheim.no/";
const OLMHEIM_NAV = '<a href="/kontaktoss">Kontakt</a><a href="/siderhagen">Siderhagen</a><a href="/produkt">Produkt</a>';
// ── Many-link site (cap).
const MANGE = "https://mangesider.no/";
const MANGE_NAV = Array.from({ length: 15 }, (_, i) => `<a href="/side-${i + 1}">Side ${i + 1}</a>`).join("") +
  '<a href="/handlekurv">Handlekurv</a><a href="/?add-to-cart=12">Kjøp</a><a href="/katalog.pdf">Katalog</a>' +
  '<a href="https://annet-domene.no/side">Partner</a>';

// ── PlanBi shop (AK6): a Shopify homepage whose link order spends the 8-page
//    cap on language roots and shop cards before the blog post that alone
//    carries the number (shape of the real https://planbi.no homepage).
const BISHOP = "https://bishop-planbi.no/";
const BISHOP_JOB_POST = "https://bishop-planbi.no/blogs/bikubenytt/er-du-var-nye-produksjonsmedarbeider";
const BISHOP_SHOP_LINKS = [
  "/collections/sommerhonning", "/collections/lynghonning", "/collections/flytende-honning", "/collections/smaksatt-honning",
  "/products/tradisjonell-lynghonning", "/products/presset-lynghonning-250-gram", "/products/smakspakke-3x125-gram",
  "/products/flytende-honning-350-g", "/products/honningeddik-250-ml", "/products/ra-propolis-50-gram",
  "/products/653e24a34c040b6446682248", "/collections/kosmetikk",
];
const BISHOP_NAV =
  '<a href="/.well-known/ucp">UCP</a>' +
  '<a href="/en">English</a><a href="/de">Deutsch</a><a href="/fr">Français</a><a href="/nl">Nederlands</a>' +
  '<a href="/pages/her-kan-du-kjope-honningen-var">Her kan du kjøpe honningen vår</a>' +
  BISHOP_SHOP_LINKS.map((h, i) => `<a href="${h}">Vare ${i + 1}</a>`).join("") +
  '<a href="/blogs/bikubenytt">Bikubenytt</a>' +
  '<a href="/blogs/bikubenytt/forjulskveld">Forjulskveld</a>' +
  '<a href="/blogs/bikubenytt/er-du-var-nye-produksjonsmedarbeider">Er du vår nye produksjonsmedarbeider?</a>' +
  '<a href="/pages/kontakt">Kontakt</a><a href="/pages/om-oss">Om oss</a>';

const PAGES: Record<string, string> = {
  [KORSLUND]: page("Korslund Gård", "<p>Korslund Gård ligger på Romedal i Stange.</p>", KORSLUND_NAV),
  "https://korslundgard.no/omoss": page("Om oss", "<p>Familien har drevet her i mange generasjoner.</p>"),
  "https://korslundgard.no/om-oss-1": page("Mer om oss", "<p>Vi tar imot grupper etter avtale.</p>"),
  "https://korslundgard.no/nyheter": page("Nyheter", "<p>Nytt fra gården kommer her.</p>"),
  "https://korslundgard.no/welcome": page(
    "Welcome",
    "<p>Velkommen til Korslund Gård i Stange. I gårdsbutikken selger vi lynghonning fra egne bikuber.</p>",
  ),
  [PLANBI]: page("PlanBi", "<p>PlanBi er en liten birøkter i Vestfold.</p>", PLANBI_NAV),
  "https://planbi.no/kontakt": page("Kontakt", "<p>Skriv til oss via skjemaet.</p>"),
  "https://planbi.no/blogg/honningsesongen": page(
    "Honningsesongen",
    "<p>Sesongen er i gang! Vil du bestille, ring 913 45 678 så ordner vi det.</p>",
  ),
  "https://planbi.no/produkter": page("Produkter", "<p>Lynghonning og sommerhonning.</p>"),
  [OLMHEIM]: page("Ølmheim", "<p>Ølmheim siderhage ligg i dei bratte liene langs Sognefjorden.</p>", OLMHEIM_NAV),
  "https://olmheim.no/kontaktoss": page("Kontakt", "<p>Send oss ein e-post.</p>"),
  "https://olmheim.no/siderhagen": page(
    "Siderhagen",
    "<p>Vi lagar tørr eplesider etter Champagne-metoden med andregangsgjæring på flaske. Gullfarga og frisk.</p>",
  ),
  "https://olmheim.no/produkt": page("Produkt", "<p>Sider i 75 cl flasker.</p>"),
  [MANGE]: page("Mange sider", "<p>Ein gard med mange sider.</p>", MANGE_NAV),
};
PAGES[BISHOP] = page("PlanBi", "<p>Honning fra egne bikuber.</p>", BISHOP_NAV);
PAGES["https://bishop-planbi.no/pages/kontakt"] = page("Kontakt", "<p>Skriv til oss via skjemaet.</p>");
PAGES["https://bishop-planbi.no/pages/om-oss"] = page("Om oss", "<p>Vi er birøktere.</p>");
PAGES["https://bishop-planbi.no/pages/her-kan-du-kjope-honningen-var"] = page("Forhandlere", "<p>Butikker som fører honningen.</p>");
PAGES["https://bishop-planbi.no/blogs/bikubenytt"] = page("Bikubenytt", "<p>Siste nytt fra bigården.</p>");
PAGES["https://bishop-planbi.no/blogs/bikubenytt/forjulskveld"] = page("Forjulskveld", "<p>Velkommen på forjulskveld.</p>");
PAGES[BISHOP_JOB_POST] = page(
  "Er du vår nye produksjonsmedarbeider?",
  "<p>Vi søker en produksjonsmedarbeider. Spørsmål? Ring Susanne på 918 20 501.</p>",
);
for (const l of ["/en", "/de", "/fr", "/nl", "/.well-known/ucp", ...BISHOP_SHOP_LINKS]) {
  PAGES[`https://bishop-planbi.no${l}`] = page("Butikk", "<p>Honning på glass.</p>");
}
for (let i = 1; i <= 15; i++) PAGES[`https://mangesider.no/side-${i}`] = page(`Side ${i}`, "<p>Ingenting særskilt her.</p>");

// Lexical stand-in for the LLM judge: about text -> claims with a marker.
const CLAIMS: Record<string, { claim: string; marker: string }[]> = {};
const KORSLUND_ABOUT = "Korslund Gård i Stange driv gardsbutikk og sel lynghonning frå eigne bikuber.";
CLAIMS[KORSLUND_ABOUT] = [
  { claim: "Korslund Gård i Stange", marker: "stange" },
  { claim: "lynghonning frå eigne bikuber", marker: "lynghonning" },
];
const KORSLUND_FALSE = "Korslund Gård i Stange har eit eige bryggeri som har vunne gull i Brussel.";
CLAIMS[KORSLUND_FALSE] = [
  { claim: "Korslund Gård i Stange", marker: "stange" },
  { claim: "eige bryggeri med gull i Brussel", marker: "brussel" },
];
const OLMHEIM_ABOUT = "Ølmheim ved Sognefjorden lagar tørr eplesider etter Champagne-metoden med andregangsgjæring på flaske.";
CLAIMS[OLMHEIM_ABOUT] = [
  { claim: "ved Sognefjorden", marker: "sognefjorden" },
  { claim: "tørr eplesider med andregangsgjæring på flaske", marker: "andregangsgjæring" },
];
// Second look still unsupported: "eplesider" and "gull" hit /siderhagen
// lexically, but the marker (Brussel) is on no page.
const OLMHEIM_FALSE = "Ølmheim ved Sognefjorden lagar eplesider som har vunne gull i Brussel.";
CLAIMS[OLMHEIM_FALSE] = [
  { claim: "ved Sognefjorden", marker: "sognefjorden" },
  { claim: "eplesider vunne gull i Brussel", marker: "brussel" },
];

export async function runAdminFieldSpotCheckSourcePageTests(opts: { log?: boolean } = {}): Promise<TestSummary> {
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
  function assertTrue(cond: boolean, label: string, detail = ""): void {
    if (cond) {
      passed++;
      if (log) console.log(`  ok ${label}`);
    } else {
      failed++;
      const msg = `✗ ${label}${detail ? `\n    ${detail}` : ""}`;
      failures.push(msg);
      if (log) console.log("  " + msg);
    }
  }

  const prevDb = initMod.getDb();
  const prevAdminKey = process.env.ADMIN_KEY;
  const prevFetch = (globalThis as any).fetch;
  const testKey = "field-spot-check-source-page-test-key";
  process.env.ADMIN_KEY = testKey;
  const fetched: string[] = [];
  let judgeCalls = 0;
  const judgePageSets: string[][] = [];
  let routeMod: typeof import("./admin-field-spot-check") | null = null;

  const db = new Database(":memory:");
  try {
    initMod.__setDbForTesting(db as any);
    initMod.__initSchemaForTesting(db as any);
    const insertAgent = db.prepare(
      `INSERT INTO agents (id, name, description, provider, contact_email, url, role, api_key, claimed_at)
       VALUES (?, ?, 'test agent', 'test', 'x@example.com', ?, 'producer', ?, NULL)`,
    );
    const insertKnowledge = db.prepare(
      `INSERT INTO agent_knowledge (agent_id, website, about, phone, verification_status, curated_fields, field_provenance)
       VALUES (?, ?, ?, ?, 'verified', '{}', ?)`,
    );
    const rec = (value: string, source_url: string, fetched_at = "2026-11-17T10:00:00Z") =>
      ({ value, source_type: "homepage", source_url, fetched_at });
    function seed(id: string, name: string, website: string, about: string | null, phone: string | null, prov: object): void {
      insertAgent.run(id, name, website, `key-${id}`);
      insertKnowledge.run(id, website, about, phone, JSON.stringify(prov));
    }
    seed("sp-korslund", "Korslund Gård", KORSLUND, KORSLUND_ABOUT, null, {
      // an older record for another value first: the latest record for the
      // stored value wins.
      about: [rec("eldre tekst", "https://korslundgard.no/omoss", "2026-01-01T00:00:00Z"), rec(KORSLUND_ABOUT, "https://www.korslundgard.no/welcome")],
    });
    seed("sp-korslund-nosrc", "Korslund Gård", KORSLUND, KORSLUND_ABOUT, null, {});
    seed("sp-korslund-false", "Korslund Gård", KORSLUND, KORSLUND_FALSE, null, {
      about: [rec(KORSLUND_FALSE, "https://korslundgard.no/welcome")],
    });
    seed("sp-korslund-offsite", "Korslund Gård", KORSLUND, KORSLUND_ABOUT, null, {
      about: [rec(KORSLUND_ABOUT, "https://www.visitnorway.no/korslund")],
    });
    seed("sp-planbi", "PlanBi", PLANBI, null, "+47 913 45 678", { phone: [rec("+47 913 45 678", PLANBI)] });
    seed("sp-planbi-nowhere", "PlanBi", PLANBI, null, "+47 400 11 222", { phone: [rec("+47 400 11 222", PLANBI)] });
    seed("sp-planbi-offsite", "PlanBi", PLANBI, null, "+47 400 11 222", {
      phone: { value: "+47 400 11 222", source_type: "gulesider", source_url: "https://www.gulesider.no/planbi/firma", fetched_at: "2026-11-20T00:00:00Z" },
    });
    seed("sp-olmheim", "Ølmheim", OLMHEIM, OLMHEIM_ABOUT, null, { about: [rec(OLMHEIM_ABOUT, OLMHEIM)] });
    seed("sp-olmheim-false", "Ølmheim", OLMHEIM, OLMHEIM_FALSE, null, { about: [rec(OLMHEIM_FALSE, OLMHEIM)] });
    seed("sp-bishop", "PlanBi", BISHOP, null, "+4791820501", { phone: [rec("+4791820501", BISHOP)] });
    seed("sp-bishop-nowhere", "PlanBi", BISHOP, null, "+47 400 11 222", { phone: [rec("+47 400 11 222", BISHOP)] });
    seed("sp-mange", "Mange Sider", MANGE, null, "+47 400 11 222", { phone: [rec("+47 400 11 222", MANGE)] });

    (globalThis as any).fetch = (async (url: string | URL | Request) => {
      const u = String(url);
      fetched.push(u);
      const key = u.replace("://www.", "://");
      const body = PAGES[key];
      return body ? htmlResponse(200, body) : htmlResponse(404, "<html><body>Not found</body></html>");
    }) as unknown as typeof fetch;

    delete require.cache[require.resolve("./admin-field-spot-check")];
    routeMod = require("./admin-field-spot-check") as typeof import("./admin-field-spot-check");
    routeMod.__setFieldSpotCheckJudgeForTesting(async ({ about, pages }): Promise<AboutJudgeVerdict> => {
      judgeCalls++;
      judgePageSets.push(pages.map((p) => p.url));
      const claims = CLAIMS[about];
      if (!claims) return { ok: false, failure: "error", reason: "unknown about text in test stand-in" };
      const texts = pages.map((p) => p.text.toLowerCase());
      const unsupported = claims.filter((c) => !texts.some((t) => t.includes(c.marker))).map((c) => c.claim);
      let bestPage: number | null = null;
      let bestScore = 0;
      texts.forEach((t, i) => {
        const score = claims.filter((c) => t.includes(c.marker)).length;
        if (score > bestScore) { bestScore = score; bestPage = i; }
      });
      return unsupported.length === 0
        ? { ok: true, supported: true, unsupportedClaims: [], bestPage, reason: "stand-in: all markers found" }
        : { ok: true, supported: false, unsupportedClaims: unsupported, bestPage: null, reason: "stand-in: marker missing" };
    });
    const router = (routeMod as any).default;
    const headers = { "x-admin-key": testKey, "content-type": "application/json" };
    const spotCheck = async (agent_id: string, field_name: string) => {
      fetched.length = 0;
      judgeCalls = 0;
      judgePageSets.length = 0;
      return callRoute(router, headers, { agent_id, field_name });
    };

    // ── AK1: about on the field's source page (/welcome) -> match ──────────
    let r = await spotCheck("sp-korslund", "about");
    assertEq(r.status, 200, "ak1-01: Korslund about -> 200");
    assertEq(r.body?.status, "match", "ak1-02: claims on the source page /welcome -> match");
    assertEq(r.body?.matched_page_kind, "source", "ak1-03: matched_page_kind 'source'");
    assertEq(r.body?.checked_url, "https://www.korslundgard.no/welcome", "ak1-04: checked_url is the source page");
    assertEq(r.body?.source_url, "https://www.korslundgard.no/welcome", "ak1-05: source_url = the latest record for the stored value");
    assertEq(r.body?.mismatch_kind, null, "ak1-06: no mismatch_kind on a match");
    assertTrue((r.body?.urls_tried ?? []).includes("https://www.korslundgard.no/welcome"),
      "ak1-07: the source page was fetched (www. and apex are the same site)", JSON.stringify(r.body?.urls_tried));
    assertEq((r.body?.urls_tried ?? []).slice(0, 2), [KORSLUND, "https://www.korslundgard.no/welcome"],
      "ak1-08: source page fetched right after the root");
    assertTrue(judgeCalls <= 1, "ak1-09: at most one judge call", `calls=${judgeCalls}`);

    // Control: same text, no recorded source -> the walk never reaches
    // /welcome (not linked) -> mismatch, no_source.
    r = await spotCheck("sp-korslund-nosrc", "about");
    assertEq(r.body?.status, "mismatch", "ak1-ctl-01: without the source record the same text is a mismatch (the W49 false positive)");
    assertEq(r.body?.mismatch_kind, "no_source", "ak1-ctl-02: mismatch_kind no_source");
    assertEq(r.body?.source_url, null, "ak1-ctl-03: source_url null");
    assertTrue(!fetched.some((u) => u.includes("/welcome")), "ak1-ctl-04: /welcome never fetched", JSON.stringify(fetched));
    assertEq(judgeCalls, 1, "ak1-ctl-05: no claim hit on further pages -> no second judge call");

    // ── AK3 (negative control): a claim on no page -> still mismatch ───────
    r = await spotCheck("sp-korslund-false", "about");
    assertEq(r.body?.status, "mismatch", "ak3-01: 'bryggeri ... gull i Brussel' on no page -> mismatch");
    assertEq(r.body?.mismatch_kind, "not_on_site", "ak3-02: source on the producer's own site -> not_on_site");
    assertEq(r.body?.unsupported_claims, ["eige bryggeri med gull i Brussel"], "ak3-03: the unsupported claim is reported");
    assertTrue(judgeCalls >= 1 && judgeCalls <= 2, "ak3-04: judge called at most twice", `calls=${judgeCalls}`);
    assertTrue((r.body?.urls_tried ?? []).includes("https://korslundgard.no/welcome"), "ak3-05: the source page was read");

    // Off-site source: never fetched; mismatch_kind third_party_source.
    r = await spotCheck("sp-korslund-offsite", "about");
    assertEq(r.body?.status, "mismatch", "off-01: about with an off-site source and the text not on the site -> mismatch");
    assertEq(r.body?.mismatch_kind, "third_party_source", "off-02: mismatch_kind third_party_source");
    assertTrue(!fetched.some((u) => u.includes("visitnorway")), "off-03: the off-site source is never fetched", JSON.stringify(fetched));

    // ── AK2: phone on a blog post on the same domain -> match "other" ─────
    r = await spotCheck("sp-planbi", "phone");
    assertEq(r.body?.status, "match", "ak2-01: phone on /blogg/honningsesongen -> match");
    assertEq(r.body?.matched_page_kind, "other", "ak2-02: matched_page_kind 'other'");
    assertEq(r.body?.checked_url, "https://planbi.no/blogg/honningsesongen", "ak2-03: checked_url is the blog post");
    assertEq(r.body?.mismatch_kind, null, "ak2-04: no mismatch_kind on a match");
    assertEq(judgeCalls, 0, "ak2-05: no judge for phone");

    r = await spotCheck("sp-planbi-nowhere", "phone");
    assertEq(r.body?.status, "mismatch", "ak2-06: a number on no page -> mismatch");
    assertEq(r.body?.mismatch_kind, "not_on_site", "ak2-07: mismatch_kind not_on_site");
    assertTrue((r.body?.urls_tried ?? []).includes("https://planbi.no/blogg/honningsesongen"),
      "ak2-08: the further same-site pages were searched", JSON.stringify(r.body?.urls_tried));

    r = await spotCheck("sp-planbi-offsite", "phone");
    assertEq(r.body?.status, "mismatch", "off-04: phone from a directory, on no page of the site -> mismatch");
    assertEq(r.body?.mismatch_kind, "third_party_source", "off-05: legacy single-record provenance, off-site source -> third_party_source");
    assertTrue(!fetched.some((u) => u.includes("gulesider")), "off-06: the directory page is never fetched", JSON.stringify(fetched));

    // ── about: claim on a linked page -> second (last) judge look ─────────
    r = await spotCheck("sp-olmheim", "about");
    assertEq(r.body?.status, "match", "olm-01: claim found on linked /siderhagen -> match after the second look");
    assertEq(r.body?.matched_page_kind, "other", "olm-02: matched_page_kind 'other'");
    assertEq(r.body?.checked_url, "https://olmheim.no/siderhagen", "olm-03: checked_url = the page that carried the claim");
    assertEq(judgeCalls, 2, "olm-04: exactly two judge calls");
    assertTrue((judgePageSets[1] ?? []).includes("https://olmheim.no/siderhagen") && !(judgePageSets[1] ?? []).includes("https://olmheim.no/produkt"),
      "olm-05: the second look gets the page with a claim hit, not the pages without", JSON.stringify(judgePageSets));

    r = await spotCheck("sp-olmheim-false", "about");
    assertEq(r.body?.status, "mismatch", "olm-06: lexical hit but the claim still unsupported -> mismatch");
    assertEq(judgeCalls, 2, "olm-07: still at most two judge calls");
    assertEq(r.body?.unsupported_claims, ["eplesider vunne gull i Brussel"], "olm-08: second look's unsupported claims reported");
    assertEq(r.body?.mismatch_kind, "not_on_site", "olm-09: mismatch_kind not_on_site");

    // ── cap: at most 8 further pages; no side-effect / file / off-site links
    r = await spotCheck("sp-mange", "phone");
    assertEq(r.body?.status, "mismatch", "cap-01: number on none of the pages -> mismatch");
    const extra = fetched.filter((u) => /\/side-\d+$/.test(u));
    assertEq(extra.length, 8, "cap-02: exactly 8 further pages fetched (cap), of 15 linked");
    assertTrue(!fetched.some((u) => /handlekurv|add-to-cart|\.pdf|annet-domene/.test(u)),
      "cap-03: cart, add-to-cart, file and off-site links never fetched", JSON.stringify(fetched));

    // ── AK6: PlanBi shop — number only on a blog post linked after the
    //    language roots and >= 9 shop cards -> found within the 8-page cap
    r = await spotCheck("sp-bishop", "phone");
    assertEq(r.body?.status, "match", "ak6-01: PlanBi shop phone on the job-ad blog post -> match");
    assertEq(r.body?.matched_page_kind, "other", "ak6-02: matched_page_kind 'other'");
    assertEq(r.body?.checked_url, BISHOP_JOB_POST, "ak6-03: checked_url is the blog post");
    assertEq(r.body?.mismatch_kind, null, "ak6-04: no mismatch_kind on a match");
    const bishopExtra = fetched.filter((u) => u !== BISHOP && !/\/pages\/(?:kontakt|om-oss)$/.test(u));
    assertTrue(bishopExtra.length <= 8, "ak6-05: within the 8-page cap", JSON.stringify(fetched));
    assertTrue(!fetched.some((u) => /\/(?:products|collections)\/|\/(?:en|de|fr|nl)$|well-known/.test(u)),
      "ak6-06: no shop card, language root or .well-known page fetched before the hit", JSON.stringify(fetched));

    r = await spotCheck("sp-bishop-nowhere", "phone");
    assertEq(r.body?.status, "mismatch", "ak6-07: negative control — number on no page -> mismatch");
    assertEq(r.body?.mismatch_kind, "not_on_site", "ak6-08: mismatch_kind not_on_site");
    const bishopExtra2 = fetched.filter((u) => u !== BISHOP && !/\/pages\/(?:kontakt|om-oss)$/.test(u));
    assertEq(bishopExtra2.length, 8, "ak6-09: still exactly 8 further pages (cap unchanged)");
    assertTrue(!fetched.some((u) => /well-known/.test(u)), "ak6-10: /.well-known/ never fetched", JSON.stringify(fetched));

    // ── pure helpers ──────────────────────────────────────────────────────
    const ss = require("../services/field-spot-check-site-search") as typeof import("../services/field-spot-check-site-search");
    assertEq(ss.sameSiteHostKey("https://WWW.Gard.no/x"), "gard.no", "pure-01: www. stripped, lowercased");
    assertEq(ss.sameSiteHostKey("gard.no:8080/x"), "gard.no:8080", "pure-02: non-default port kept");
    assertEq(ss.sameSiteHostKey("https://user:pw@gard.no/"), null, "pure-03: credentials -> no key");
    const keys = new Set(["gard.no"]);
    assertEq(ss.isSameSiteUrl("https://shop.gard.no/", keys), false, "pure-04: sibling subdomain is not the same site (strict host rule)");
    assertEq(ss.isSameSiteUrl("https://a.wixsite.com/", new Set(["b.wixsite.com"])), false, "pure-05: shared-host tenants are not the same site");
    assertEq(ss.isSameSiteUrl("javascript:alert(1)", keys), false, "pure-06: non-http(s) never same-site");
    assertEq(ss.latestFieldSourceUrl({ om_oss: { sources: [{ value: "x", source_url: "https://k.no/om" }] } }, ["about", "om_oss"], "x"),
      "https://k.no/om", "pure-07: dental { sources: [...] } shape under om_oss");
    assertEq(ss.latestFieldSourceUrl({ about: [{ value: "x", source_type: "manual", fetched_at: "2026-01-01" }] }, ["about"], "x"),
      null, "pure-08: a record without source_url -> null");
    assertEq(ss.latestFieldSourceUrl({ about: [
      { value: "a", source_url: "https://k.no/new", fetched_at: "2026-11-01T00:00:00Z" },
      { value: "a", source_url: "https://k.no/old", fetched_at: "2026-01-01T00:00:00Z" },
    ] }, ["about"], "a"), "https://k.no/new", "pure-09: latest fetched_at wins regardless of array order");
    assertEq(ss.pageHitsClaims("vi har lynghonning", ["lynghonning frå eigne bikuber"]), true, "pure-10: half of the distinctive tokens -> hit");
    assertEq(ss.pageHitsClaims("ingenting her", ["lynghonning frå eigne bikuber"]), false, "pure-11: no token -> no hit");

    // ── pure: page-type ranking for the capped contact search ─────────────
    const L = (path: string, text = "") => ({ url: `https://gard.no${path}`, text });
    const tierOf = (path: string, text = "") => ss.contactSearchTier(L(path, text));
    assertEq(tierOf("/pages/kontakt"), 0, "rank-01: contact path -> tier 0");
    assertEq(tierOf("/blogs/nytt/er-du-var-nye-produksjonsmedarbeider"), 0, "rank-02: job-ad post (compound 'medarbeider') -> tier 0");
    assertEq(tierOf("/ledige-stillinger"), 0, "rank-03: 'ledige stillinger' -> tier 0");
    assertEq(tierOf("/side-7", "Besøk oss"), 0, "rank-04: anchor text hint -> tier 0");
    assertEq(tierOf("/blogs/bikubenytt/forjulskveld"), 1, "rank-05: Shopify blog post -> tier 1");
    assertEq(tierOf("/blogg/honningsesongen"), 1, "rank-06: /blogg/<post> -> tier 1");
    assertEq(tierOf("/", ""), 3, "rank-07: plain root -> tier 3 (middle)");
    assertEq(ss.contactSearchTier({ url: "https://gard.no/?p=34", text: "" }), 1, "rank-08: WordPress ?p= post -> tier 1");
    assertEq(tierOf("/blogs/bikubenytt"), 2, "rank-09: Shopify blog index -> tier 2 (below its posts)");
    assertEq(tierOf("/nyheter"), 2, "rank-10: news index -> tier 2");
    assertEq(tierOf("/pages/bedriftskuber"), 2, "rank-11: Shopify /pages/ -> tier 2");
    assertEq(ss.contactSearchTier({ url: "https://gard.no/?page_id=12", text: "" }), 2, "rank-12: WordPress ?page_id= -> tier 2");
    assertEq(tierOf("/siderhagen"), 3, "rank-13: other page -> tier 3");
    assertEq(tierOf("/products/honning", "Kontakt oss for pris"), 4, "rank-14: product page -> tier 4 whatever its anchor text");
    assertEq(tierOf("/collections/lynghonning"), 4, "rank-15: collection -> tier 4");
    assertEq(tierOf("/produkt-kategori/x/kategori/y"), 4, "rank-16: kategori segment -> tier 4");
    assertEq(tierOf("/en"), 4, "rank-17: /en language root -> tier 4");
    assertEq(tierOf("/de/"), 4, "rank-18: /de/ language root -> tier 4");
    assertEq(tierOf("/en/pages/contact"), 0, "rank-19: a page under a language prefix is not a language root");
    assertEq(tierOf("/om"), 3, "rank-20: '/om' is not a language root");
    const ranked = ss.rankLinksForContactSearch([
      L("/en"), L("/products/a"), L("/siderhagen"), L("/blogs/nytt"), L("/products/b"),
      L("/blogs/nytt/post-1"), L("/pages/info"), L("/blogs/nytt/post-2"), L("/kontakt"), L("/annet"),
    ]).map((l) => new URL(l.url).pathname);
    assertEq(ranked, [
      "/kontakt", "/blogs/nytt/post-1", "/blogs/nytt/post-2", "/blogs/nytt", "/pages/info",
      "/siderhagen", "/annet", "/en", "/products/a", "/products/b",
    ], "rank-21: tiers in order, discovery order kept within a tier; posts before their index");
    const sameTier = [L("/c"), L("/a"), L("/b")];
    assertEq(ss.rankLinksForContactSearch(sameTier).map((l) => l.url), sameTier.map((l) => l.url), "rank-22: stable within a tier");
    const wk = ss.discoverSameSiteLinks(
      [{ url: "https://gard.no/", html: '<a href="/.well-known/ucp">u</a><a href="/.well-known/security.txt">s</a><a href="/kontakt">k</a>' }],
      new Set(["gard.no"]), new Set(),
    ).map((l) => l.url);
    assertEq(wk, ["https://gard.no/kontakt"], "rank-23: /.well-known/ links never discovered");
    // about: claim-token score first, page-type tier only breaks ties.
    const byClaims = ss.rankLinksByClaims(
      [L("/products/lynghonning"), L("/products/x"), L("/siderhagen"), L("/blogg/post")],
      ["lynghonning frå eigne bikuber"],
    ).map((l) => new URL(l.url).pathname);
    assertEq(byClaims, ["/products/lynghonning", "/blogg/post", "/siderhagen", "/products/x"],
      "rank-24: rankLinksByClaims — token hit wins even on a product page; ties by tier");
  } catch (err: any) {
    failed++;
    failures.push("admin-field-spot-check-source-page: unexpected error: " + String(err?.stack || err?.message || err));
  } finally {
    routeMod?.__setFieldSpotCheckJudgeForTesting(null);
    (globalThis as any).fetch = prevFetch;
    initMod.__setDbForTesting(prevDb as any);
    if (prevAdminKey === undefined) delete process.env.ADMIN_KEY;
    else process.env.ADMIN_KEY = prevAdminKey;
    delete require.cache[require.resolve("./admin-field-spot-check")];
  }
  return { passed, failed, failures };
}

if (require.main === module) {
  runAdminFieldSpotCheckSourcePageTests({ log: true }).then((summary) => {
    console.log(`\n${summary.passed} passed, ${summary.failed} failed`);
    if (summary.failed > 0) process.exit(1);
  });
}
