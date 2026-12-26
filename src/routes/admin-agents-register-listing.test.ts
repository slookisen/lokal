/**
 * admin-agents-register-listing.test.ts — dev-request 2026-11-29-rfb-uten-
 * egen-nettside-trinn-1-bondens-marked-og-hanen, slice 2 (server part).
 * POST /admin/agents/register with `listing_url` and no `url` (rfb only)
 * creates a profile without a website: the Bondens marked / Hanen listing is
 * stored as SOURCE (tag + field_provenance.listing_source), agents.url stays
 * "", and the body e-mail is kept only under the e-mail rule.
 *
 *   L.AK2  own domain tied to the name, MX yes, verbatim in listing → stored
 *   L.AK3  umbrella domain / another active profile's domain → not stored
 *   L.AK4  free-mail verbatim → stored; «bondensmarked»/«hanen» domain → not
 *          stored; free-mail NOT in listing → not stored
 *   L.AK6  url present → unchanged path; bad listing host → 400; no url and no
 *          listing_url → 400 as before; non-rfb + listing_url → 400 as before
 *   L.x    listing dedup, fetch failure (502, nothing written), Hanen canonical
 *          form, own domain without MX / not tied to the name, verbatim helper
 *   R      source cs-profilforesporsel (a profile its producer asked for, A2A
 *          dev-request 2026-12-18-cs-profilforesporsler-rutinen-lager-profilen):
 *          the Enhetsregisteret check, registration without a website, no contact
 *          data without one, the default text; other sources unchanged
 *
 * The listing fetch and MX lookup are stubbed (no network).
 * Exported runAdminAgentsRegisterListingTests({log}) -> TestSummary; wired into
 * tests/test.ts. Standalone: npx tsx src/routes/admin-agents-register-listing.test.ts
 */

import Database from "better-sqlite3";

export interface TestSummary {
  passed: number;
  failed: number;
  failures: string[];
}

function fakeRes() {
  const r: any = { statusCode: 200, body: undefined };
  r.status = (c: number) => { r.statusCode = c; return r; };
  r.json = (b: any) => { r.body = b; return r; };
  return r;
}

export async function runAdminAgentsRegisterListingTests(opts: { log?: boolean } = {}): Promise<TestSummary> {
  const log = opts.log ?? false;
  let passed = 0;
  let failed = 0;
  const failures: string[] = [];
  const eq = (actual: unknown, expected: unknown, label: string): void => {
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

  const initMod = require("../database/init") as typeof import("../database/init");
  const listingMod = require("../services/rfb-listing-source") as typeof import("../services/rfb-listing-source");
  const precheckMod = require("../services/registration-precheck") as typeof import("../services/registration-precheck");
  const regMod = require("../services/profile-request-register") as typeof import("../services/profile-request-register");
  const prevDb = initMod.__peekDbForTesting();
  const db = new Database(":memory:");

  const ENV_KEYS = ["ADMIN_KEY", "ANALYTICS_ADMIN_KEY", "REGISTER_SIBLING_DEDUP_ENABLED", "REGISTER_DUPLICATE_FILL_ENABLED",
    "BRREG_VERIFY_ON_REGISTER", "RFB_ORGANIC_CLAIM_GATE"] as const;
  const prevEnv: Record<string, string | undefined> = {};
  for (const k of ENV_KEYS) { prevEnv[k] = process.env[k]; delete process.env[k]; }
  const ADMIN_KEY = "listing-test-admin-key";

  // Stubbed listing pages and MX answers.
  const pages = new Map<string, string>();
  const fetched: string[] = [];
  const mxDomains = new Set<string>(["solbakkenost.no", "annengard.no"]);
  const page = (body: string) => `<!doctype html><html><head><title>Produsent</title></head><body>${body}</body></html>`;

  try {
    initMod.__setDbForTesting(db as any);
    initMod.__initSchemaForTesting(db as any);
    process.env.ADMIN_KEY = ADMIN_KEY;
    listingMod.__setListingFetchForTesting(async (url) => {
      fetched.push(url);
      const html = pages.get(url);
      return html === undefined ? { ok: false, detail: "http_404" } : { ok: true, html };
    });
    precheckMod.__setRegistrationPrecheckDepsForTesting({
      resolveMx: async (d: string) => {
        if (mxDomains.has(d)) return [{ exchange: `mx.${d}`, priority: 10 }];
        throw Object.assign(new Error("none"), { code: "ENODATA" });
      },
    });

    delete require.cache[require.resolve("./admin-agents")];
    const router = require("./admin-agents").default;
    const layer = router.stack.find((l: any) => l.route && l.route.path === "/register" && l.route.methods?.post);
    eq(!!layer, true, "setup: POST /register handler found");
    const handler = layer.route.stack[0].handle;

    async function register(body: Record<string, unknown>): Promise<{ status: number; body: any }> {
      const res = fakeRes();
      await handler({ headers: { "x-admin-key": ADMIN_KEY }, body, query: {} } as any, res as any);
      return { status: res.statusCode, body: res.body };
    }
    const agentRow = (id: string) =>
      db.prepare("SELECT url, contact_email, tags FROM agents WHERE id = ?").get(id) as
        { url: string; contact_email: string; tags: string } | undefined;
    const knowledgeRow = (id: string) =>
      db.prepare("SELECT email, website, field_provenance FROM agent_knowledge WHERE agent_id = ?").get(id) as
        { email: string | null; website: string | null; field_provenance: string } | undefined;
    const count = (): number => (db.prepare("SELECT COUNT(*) AS n FROM agents").get() as { n: number }).n;

    // Another active RFB business on annengard.no (website + e-mail).
    db.prepare(`INSERT INTO agents (id, name, description, provider, contact_email, url, role, api_key, city, tags, vertical_id)
                VALUES ('other-1', 'Annen Gård', 'En gård.', 'test', 'post@annengard.no', 'https://annengard.no', 'producer',
                        'key-other-1', 'Bø', '[]', 'rfb')`).run();

    const BM = (slug: string) => `https://bondensmarked.no/produsenter/${slug}`;
    const HANEN = (slug: string) => `https://hanen.no/bedrift/${slug}/`;
    const base = (o: Record<string, unknown>) => ({ city: "Bø", vertical_id: "rfb", source: "lokal-agent-discovery", ...o });

    // ── L.AK2: own domain tied to the name, MX yes, verbatim → stored + source ──
    {
      pages.set(BM("solbakken-ost"), page(`<h1>Solbakken Ost</h1><a href="mailto:Post@Solbakkenost.no">Post@Solbakkenost.no</a><p>Tlf: +47&nbsp;912 34 567</p>`));
      const r = await register(base({ name: "Solbakken Ost", listing_url: BM("solbakken-ost"), email: "post@solbakkenost.no", phone: "91234567" }));
      eq(r.body?.phone_stored, true, "N1: phone shown on the listing → stored");
      eq(r.status, 201, "AK2: 201");
      eq(r.body?.email_stored, true, "AK2: response email_stored true");
      eq(r.body?.listing_source?.kind, "bondensmarked", "AK2: response listing_source.kind");
      eq(r.body?.listing_source?.url, BM("solbakken-ost"), "AK2: response listing_source.url");
      const id = r.body?.agent_id as string;
      const a = agentRow(id);
      eq(a?.url, "", "AK2: agents.url is empty — not the listing URL");
      eq(a?.contact_email, "post@solbakkenost.no", "AK2: agents.contact_email is the address");
      const tags = JSON.parse(a?.tags ?? "[]") as string[];
      eq(tags.includes("source:bondensmarked"), true, "AK2: tag source:bondensmarked");
      eq(tags.includes(`listing_url:${BM("solbakken-ost")}`), true, "AK2: tag listing_url:<url>");
      const k = knowledgeRow(id);
      eq(k?.email, "post@solbakkenost.no", "AK2: agent_knowledge.email stored");
      eq(k?.website ?? null, null, "AK2: agent_knowledge.website not set");
      const prov = JSON.parse(k?.field_provenance ?? "{}");
      eq(prov.listing_source?.[0]?.value, BM("solbakken-ost"), "AK2: provenance listing_source value");
      eq(prov.listing_source?.[0]?.source_type, "bondensmarked_listing", "AK2: provenance listing_source source_type");
      eq(prov.listing_source?.[0]?.source_url, BM("solbakken-ost"), "AK2: provenance listing_source source_url");
      eq(typeof prov.listing_source?.[0]?.fetched_at, "string", "AK2: provenance listing_source dated");
      eq(prov.email?.[0]?.source_type, "bondensmarked_listing", "AK2: email provenance points at the listing");
      eq(prov.email?.[0]?.source_url, BM("solbakken-ost"), "AK2: email provenance source_url = listing");
    }

    // ── L.x: own domain without MX / not tied to the name ──
    {
      pages.set(BM("nordli-honning"), page(`<h1>Nordli Honning</h1><p>Kontakt: salg@nordlihonning.no</p>`));
      const r = await register(base({ name: "Nordli Honning", listing_url: BM("nordli-honning"), email: "salg@nordlihonning.no", phone: "99887766" }));
      eq([r.body?.phone_stored, r.body?.phone_rejected_reason], [false, "not_in_listing"], "N1: phone not on the listing → dropped");
      eq(db.prepare("SELECT phone FROM agent_knowledge WHERE agent_id = ?").get(r.body?.agent_id), { phone: null }, "N1: no phone stored");
      eq([r.status, r.body?.email_stored, r.body?.email_rejected_reason], [201, false, "no_mx"], "no MX → profile without e-mail");
      eq(agentRow(r.body?.agent_id)?.contact_email, "kontakt@rettfrabonden.com", "no MX → placeholder contact_email");
      eq(knowledgeRow(r.body?.agent_id)?.email ?? null, null, "no MX → agent_knowledge.email null");

      mxDomains.add("fjordmail.no");
      pages.set(BM("liabakken-baer"), page(`<h1>Liabakken Bær</h1><p>ola@fjordmail.no</p>`));
      const r2 = await register(base({ name: "Liabakken Bær", listing_url: BM("liabakken-baer"), email: "ola@fjordmail.no" }));
      eq([r2.status, r2.body?.email_stored, r2.body?.email_rejected_reason], [201, false, "domain_not_tied_to_name"],
        "domain not tied to the name → not stored");
    }

    // ── L.AK3: umbrella domain / another business's domain ──
    {
      pages.set(HANEN("fjellgard-kjott"), page(`<h1>Fjellgard Kjøtt</h1><a href="mailto:post@hanen.no">post@hanen.no</a>`));
      const r = await register(base({ name: "Fjellgard Kjøtt", listing_url: HANEN("fjellgard-kjott"), email: "post@hanen.no" }));
      eq([r.status, r.body?.email_stored, r.body?.email_rejected_reason], [201, false, "umbrella_domain"], "AK3: hanen.no → not stored");
      eq(agentRow(r.body?.agent_id)?.contact_email, "kontakt@rettfrabonden.com", "AK3: umbrella → placeholder");
      eq(knowledgeRow(r.body?.agent_id)?.email ?? null, null, "AK3: umbrella → no agent_knowledge.email");
      eq(r.body?.listing_source?.kind, "hanen", "AK3: hanen listing kind");

      pages.set(BM("reko-gard"), page(`<h1>Rekogarden Mat</h1><p>ring@rekonorge.no</p>`));
      const r2 = await register(base({ name: "Rekogarden Mat", listing_url: BM("reko-gard"), email: "ring@rekonorge.no" }));
      eq([r2.status, r2.body?.email_rejected_reason], [201, "umbrella_domain"], "AK3: RFB_PARAPLY_EMAIL_DOMAINS entry → not stored");

      // B1: the e-mail's domain is another active profile's WEBSITE → duplicate, nothing written.
      pages.set(BM("annen-gard-ost"), page(`<h1>Annen Gård Ost</h1><p>salg@annengard.no</p>`));
      const before3 = count();
      const r3 = await register(base({ name: "Annen Gård Ost", listing_url: BM("annen-gard-ost"), email: "salg@annengard.no" }));
      eq([r3.status, r3.body?.duplicate, r3.body?.existing_id, r3.body?.match], [200, true, "other-1", "website_domain"],
        "B1: e-mail domain = existing profile's website domain → duplicate");
      eq(count(), before3, "B1: duplicate → nothing written");

      // AK3: the domain belongs to another business only through ITS e-mail → profile without e-mail.
      db.prepare(`INSERT INTO agents (id, name, description, provider, contact_email, url, role, api_key, city, tags, vertical_id)
                  VALUES ('other-2', 'Fjordkjøkken', 'En gård.', 'test', 'ordre@gardsfellesskap.no', 'https://fjordkjokken.no',
                          'producer', 'key-other-2', 'Voss', '[]', 'rfb')`).run();
      mxDomains.add("gardsfellesskap.no");
      pages.set(BM("gardsfellesskap-lam"), page(`<h1>Gardsfellesskap Lam</h1><p>lam@gardsfellesskap.no</p>`));
      const r4 = await register(base({ name: "Gardsfellesskap Lam", listing_url: BM("gardsfellesskap-lam"), email: "lam@gardsfellesskap.no" }));
      eq([r4.status, r4.body?.email_stored, r4.body?.email_rejected_reason], [201, false, "other_business_domain"],
        "AK3: another active profile's e-mail domain → not stored");
      eq(knowledgeRow(r4.body?.agent_id)?.email ?? null, null, "AK3: other business → no agent_knowledge.email");

      // B1 (review repro): «Hauge Ost» listing with post@haugeost.no next to «Hauge Gård AS» on haugeost.no.
      db.prepare(`INSERT INTO agents (id, name, description, provider, contact_email, url, role, api_key, city, tags, vertical_id)
                  VALUES ('other-3', 'Hauge Gård AS', 'En gård.', 'test', 'kontakt@rettfrabonden.com', 'https://www.haugeost.no',
                          'producer', 'key-other-3', 'Stryn', '[]', 'rfb')`).run();
      mxDomains.add("haugeost.no");
      pages.set(BM("hauge-ost"), page(`<h1>Hauge Ost</h1><a href="mailto:post@haugeost.no">post@haugeost.no</a>`));
      const before5 = count();
      const r5 = await register(base({ name: "Hauge Ost", listing_url: BM("hauge-ost"), email: "post@haugeost.no" }));
      eq([r5.status, r5.body?.duplicate, r5.body?.existing_id], [200, true, "other-3"], "B1: review repro → duplicate");
      eq(count(), before5, "B1: review repro → nothing written");
    }

    // ── L.AK4: free-mail verbatim → stored; «bondensmarked»/«hanen» domain → not; free-mail not in listing → not ──
    {
      pages.set(BM("bakkebo"), page(`<h1>Bakkebo</h1><p>E-post: bakkebo.gard&#64;gmail.com</p>`));
      const r = await register(base({ name: "Bakkebo", listing_url: BM("bakkebo"), email: "bakkebo.gard@gmail.com" }));
      eq([r.status, r.body?.email_stored], [201, true], "AK4: free-mail verbatim → stored");
      eq(knowledgeRow(r.body?.agent_id)?.email, "bakkebo.gard@gmail.com", "AK4: free-mail in agent_knowledge.email");

      mxDomains.add("bondensmarkedvest.no");
      pages.set(BM("vestgard"), page(`<h1>Bondensmarkedvest Gård</h1><p>post@bondensmarkedvest.no</p>`));
      const r2 = await register(base({ name: "Bondensmarkedvest Gård", listing_url: BM("vestgard"), email: "post@bondensmarkedvest.no" }));
      eq([r2.status, r2.body?.email_rejected_reason], [201, "umbrella_domain"], "AK4: domain containing «bondensmarked» → not stored");

      mxDomains.add("hanenvestfold.no");
      pages.set(HANEN("vestfold-gard"), page(`<h1>Hanenvestfold Gård</h1><p>mail@hanenvestfold.no</p>`));
      const r3 = await register(base({ name: "Hanenvestfold Gård", listing_url: HANEN("vestfold-gard"), email: "mail@hanenvestfold.no" }));
      eq([r3.status, r3.body?.email_rejected_reason], [201, "umbrella_domain"], "AK4: domain containing «hanen» → not stored");

      pages.set(BM("tomt-ark"), page(`<h1>Tomt Ark</h1><p>Ingen e-post her. Se kari@gmail.com.no for mer.</p>`));
      const r4 = await register(base({ name: "Tomt Ark", listing_url: BM("tomt-ark"), email: "kari@gmail.com" }));
      eq([r4.status, r4.body?.email_stored, r4.body?.email_rejected_reason], [201, false, "not_in_listing"],
        "AK4: free-mail not in listing → not stored");
      eq(agentRow(r4.body?.agent_id)?.contact_email, "kontakt@rettfrabonden.com", "AK4: not in listing → placeholder");
    }

    // ── L.x: listing dedup, fetch failure, Hanen canonical form, no e-mail ──
    {
      const before = count();
      // B1: the same address as an existing profile (stored on «Solbakken Ost» above) → duplicate on e-mail.
      pages.set(BM("solbakken-ysteri"), page(`<h1>Solbakken Ysteri</h1><p>post@solbakkenost.no</p>`));
      const rs = await register(base({ name: "Solbakken Ysteri", listing_url: BM("solbakken-ysteri"), email: "post@solbakkenost.no" }));
      eq([rs.status, rs.body?.duplicate], [200, true], "B1: same e-mail as an existing profile → duplicate");
      eq(count(), before, "B1: e-mail duplicate → nothing written");

      // B2: soft 404 — generic page (200) without the producer name → 422, nothing written.
      pages.set(BM("finnes-ikke-xyz123"), page(`<h1>Produsenter</h1><p>Finn produsenter på Bondens marked.</p>`));
      const rg = await register(base({ name: "Oppdiktet Gård", listing_url: BM("finnes-ikke-xyz123") }));
      eq([rg.status, rg.body?.error], [422, "listing_not_found"], "B2: generic page without the name → 422 listing_not_found");
      eq(count(), before, "B2: soft 404 → nothing written");

      const r = await register(base({ name: "Helt Annet Navn", listing_url: `${BM("solbakken-ost")}/` }));
      eq([r.status, r.body?.duplicate, r.body?.match], [200, true, "listing_url"], "listing dedup → duplicate listing_url");
      eq(count(), before, "listing dedup → nothing written");

      const n = fetched.length;
      const r2 = await register(base({ name: "Finnes Ikke", listing_url: BM("finnes-ikke"), email: "x@gmail.com" }));
      eq([r2.status, r2.body?.error], [502, "listing_unavailable"], "fetch failure → 502 listing_unavailable");
      eq(count(), before, "fetch failure → nothing written");
      eq(fetched.length, n + 1, "the server fetched the listing itself");

      pages.set(HANEN("fjellbu"), page(`<p>Fjellbu</p>`));
      const r3 = await register(base({ name: "Fjellbu", listing_url: "https://www.hanen.no/bedrift/fjellbu" }));
      eq([r3.status, r3.body?.listing_source?.url, r3.body?.email_stored], [201, HANEN("fjellbu"), false],
        "Hanen www/no-slash → canonical URL; no e-mail given");
      eq(r3.body?.email_rejected_reason, undefined, "no e-mail given → no reject reason");
      eq(agentRow(r3.body?.agent_id)?.url, "", "Hanen: agents.url empty");
    }

    // ── L.AK6: existing callers unchanged; strict 400s ──
    {
      const fetchesBefore = fetched.length;
      const r = await register(base({ name: "Nettside Gård", url: "https://nettsidegard.no", listing_url: BM("nettside-gard"),
        email: "post@nettsidegard.no" }));
      eq(r.status, 201, "AK6: url present → 201");
      eq(Object.keys(r.body).sort(), ["agent_id", "contact_email", "id", "message", "slug", "success"],
        "AK6: url present → response shape as before");
      const a = agentRow(r.body.agent_id);
      eq(a?.url, "https://nettsidegard.no", "AK6: agents.url = url");
      eq(a?.contact_email, "post@nettsidegard.no", "AK6: e-mail stored as before (no listing rule)");
      eq((JSON.parse(a?.tags ?? "[]") as string[]).some((t) => t.startsWith("listing_url:")), false, "AK6: no listing tag");
      eq(fetched.length, fetchesBefore, "AK6: url present → listing not fetched");

      const bad = [
        "https://example.com/produsenter/x",
        "http://bondensmarked.no/produsenter/x",
        "https://bondensmarked.no/om-oss",
        "https://bondensmarked.no/produsenter/x?y=1",
        "https://hanen.no/medlemmer/",
        "https://evil.hanen.no.example.com/bedrift/x/",
        "https://bondensmarked.no:8443/produsenter/x",
      ];
      for (const u of bad) {
        const rb = await register(base({ name: "Feil Vert", listing_url: u }));
        eq([rb.status, rb.body?.error], [400, "Invalid listing_url"], `AK6: ${u} → 400`);
      }
      const missing = { error: "Missing required fields", detail: "name, url, city, vertical_id are all required" };
      const rm = await register(base({ name: "Ingen Url" }));
      eq([rm.status, rm.body], [400, missing], "AK6: no url and no listing_url → 400 as before");
      const rd = await register(base({ name: "Tannlege", vertical_id: "dental", listing_url: BM("tannlege") }));
      eq([rd.status, rd.body], [400, missing], "AK6: non-rfb + listing_url, no url → 400 as before");
      eq(fetched.length, fetchesBefore, "AK6: rejected requests fetch nothing");
    }

    // ── R: a profile made on the producer's own request (source cs-profilforesporsel) ──
    // A2A dev-request 2026-12-18-cs-profilforesporsler-rutinen-lager-profilen.
    // The Enhetsregisteret lookup is stubbed (no network).
    {
      const SRC = regMod.PROFILE_REQUEST_REGISTER_SOURCE;
      eq(SRC, "cs-profilforesporsel", "R0: the source value the routine's instruction names");
      const unit = (o: Record<string, unknown> = {}) => ({
        kind: "found", orgNr: "911111111", navn: "REGISTERGARDEN", konkurs: false, underAvvikling: false, underTvangsavvikling: false,
        slettet: false, active: true, naeringskode1: "01.130", nace: ["01.130", "47.220", "10.130"], orgForm: "ENK", adresse: null,
        postnummer: "3800", poststed: "BØ I TELEMARK", kommune: "MIDT-TELEMARK", kommunenummer: "4020", ...o,
      });
      const units = new Map<string, any>([
        ["911111111", unit()],
        ["922222222", unit({ orgNr: "922222222", navn: "KONTAKTLØS GARD ENK", nace: ["10.510"], naeringskode1: "10.510" })],
        ["944444444", unit({ orgNr: "944444444", navn: "MED NETTSIDE AS", nace: ["01.451"], naeringskode1: "01.451" })],
        ["955555555", unit({ orgNr: "955555555", konkurs: true, active: false })],
        ["966666666", unit({ orgNr: "966666666", underAvvikling: true, active: false })],
        ["977777777", unit({ orgNr: "977777777", nace: ["01.130", "55.200"], naeringskode1: "01.130" })],
        ["933333333", unit({ orgNr: "933333333", navn: "SOLBAKKEN YSTERI AS", poststed: "LOM", kommune: "LOM", nace: ["10.510"], naeringskode1: "10.510" })],
        ["912345678", unit({ orgNr: "912345678", navn: "LIA GARD ENK", nace: ["10.510"], naeringskode1: "10.510" })],
        ["923456789", unit({ orgNr: "923456789", navn: "KJØTTBUA AS", nace: ["47.220"], naeringskode1: "47.220" })],
        ["934567890", unit({ orgNr: "934567890", navn: "MATBUA AS", nace: ["47.270", "47.220"], naeringskode1: "47.270" })],
        ["945678901", unit({ orgNr: "945678901", navn: "DYREHAGEN ENK", nace: ["01.489"], naeringskode1: "01.489" })],
        ["956789012", unit({ orgNr: "956789012", navn: "DYR OG KJØTT AS", nace: ["47.220", "01.489", "55.200"], naeringskode1: "47.220" })],
        ["967890123", unit({ orgNr: "967890123", navn: "VILTGARDEN ENK", nace: ["01.489", "10.130"], naeringskode1: "01.489" })],
        ["988888888", { kind: "error" }],
      ]);
      const lookedUp: string[] = [];
      regMod.__setProfileRequestRegistryLookupForTesting(async (orgNr) => {
        lookedUp.push(orgNr);
        if (orgNr === "999999990") throw new Error("boom");
        return units.get(orgNr) ?? { kind: "not_found" };
      });
      const fetchesBefore = fetched.length;
      const missing = { error: "Missing required fields", detail: "name, url, city, vertical_id are all required" };
      const req = (o: Record<string, unknown>) => ({ city: "Bø", vertical_id: "rfb", source: SRC, ...o });

      // R1: no website → registry mode.
      const r = await register(req({ name: "Registergarden", org_nr: "911111111", nace_code: "99.999" }));
      eq(r.status, 201, "R1: active food unit, no url → 201");
      eq(Object.keys(r.body).sort(), ["agent_id", "contact_email", "food_code", "id", "message", "registry_only", "slug", "success"], "R1: response shape");
      eq([r.body?.registry_only, r.body?.food_code], [true, "10.130"], "R1: registry_only, and the unit's own food code (a production code before a shop-trade one)");
      const a = agentRow(r.body.agent_id);
      eq(a?.url, "", "R1: agents.url is empty");
      eq(a?.contact_email, "kontakt@rettfrabonden.com", "R1: the placeholder contact address");
      const tags = JSON.parse(a?.tags ?? "[]") as string[];
      eq([tags.includes(`source:${SRC}`), tags.includes("org_nr:911111111"), tags.includes("nace:10.130"), tags.some((t) => t === "nace:99.999")], [true, true, true, false],
        "R1: tags source and org_nr; nace is the unit's food code, never the body's");
      eq(db.prepare("SELECT org_nr, is_active, is_verified, description FROM agents WHERE id = ?").get(r.body.agent_id),
        { org_nr: "911111111", is_active: 1, is_verified: 0, description: "Registergarden er en matprodusent fra Bø." }, "R1: org.nr column, active, not verified, and a plain sentence instead of «Oppdaget via …»");
      eq(knowledgeRow(r.body.agent_id) ?? null, null, "R1: no agent_knowledge row (no contact data)");

      // R2: e-mail and phone are never stored without a website.
      const rc = await register(req({ name: "Kontaktløs Gard", org_nr: "922222222", email: "eier@gmail.com", phone: "91234567", description: "Gården lager ost av egen melk." }));
      eq(rc.status, 201, "R2: e-mail and phone in the body → still 201");
      eq([rc.body?.email_stored, rc.body?.email_rejected_reason, rc.body?.phone_stored, rc.body?.phone_rejected_reason], [false, "no_website", false, "no_website"], "R2: neither is stored, and the response says why");
      eq([agentRow(rc.body.agent_id)?.contact_email, rc.body?.contact_email], ["kontakt@rettfrabonden.com", "kontakt@rettfrabonden.com"], "R2: the placeholder, in the row and in the response");
      eq(knowledgeRow(rc.body.agent_id) ?? null, null, "R2: no agent_knowledge row");
      eq((db.prepare("SELECT description FROM agents WHERE id = ?").get(rc.body.agent_id) as any)?.description, "Gården lager ost av egen melk.", "R2: a description that is sent is kept");

      // R3: refused before anything is looked up or written.
      const before = count();
      const lookupsBefore = lookedUp.length;
      const orgNr = { error: "org_nr_required", detail: `source ${SRC} needs org_nr: the nine digits of the unit in Enhetsregisteret, as a string` };
      const rfbOnly = { error: "profile_request_rfb_only", detail: `source ${SRC} registers profiles on Rett fra Bonden only` };
      const nearMiss = { error: "profile_request_source_malformed", detail: `source must be exactly ${SRC}` };
      const knowledgeCount = (): number => (db.prepare("SELECT COUNT(*) AS n FROM agent_knowledge").get() as { n: number }).n;
      const knowledgeBefore = knowledgeCount();
      const refused: Array<[string, Record<string, unknown>, unknown]> = [
        ["another source, no url", req({ name: "Annen Kilde", org_nr: "911111111", source: "lokal-agent-discovery" }), missing],
        ["no source, no url", { city: "Bø", vertical_id: "rfb", name: "Uten Kilde", org_nr: "911111111" }, missing],
        // This source's own 400s come before the generic one: the caller is told which field is wrong.
        ["no org.nr, no url", req({ name: "Uten Orgnr" }), orgNr],
        ["eight digits, no url", req({ name: "Åtte Siffer", org_nr: "91111111" }), orgNr],
        ["org.nr with spaces, no url", req({ name: "Med Mellomrom", org_nr: "911 111 111" }), orgNr],
        ["org.nr as a number, no url", req({ name: "Tall", org_nr: 911111111 }), orgNr],
        ["another vertical, no url", req({ name: "Opplevelse", org_nr: "911111111", vertical_id: "experiences" }), rfbOnly],
        ["another vertical, with url", req({ name: "Opplevelse", org_nr: "911111111", vertical_id: "experiences", url: "https://opplevelse.no" }), rfbOnly],
        ["no vertical, no url", { city: "Bø", source: SRC, name: "Uten Vertikal", org_nr: "911111111" }, rfbOnly],
        ["no name, no url", req({ org_nr: "911111111" }), missing],
        ["no city, no url", { vertical_id: "rfb", source: SRC, name: "Uten Sted", org_nr: "911111111" }, missing],
        ["the source with a trailing space, with url", req({ name: "Nesten Kilde", org_nr: "911111111", url: "https://nestenkilde.no", source: `${SRC} ` }), nearMiss],
        ["the source in capitals, no url", req({ name: "Nesten Kilde", org_nr: "911111111", source: SRC.toUpperCase() }), nearMiss],
        ["with url, no org.nr", req({ name: "Uten Orgnr", url: "https://utenorgnr.no" }), orgNr],
        ["with url, eight digits", req({ name: "Åtte", url: "https://atte.no", org_nr: "91111111" }), orgNr],
        ["with listing_url, no org.nr", req({ name: "Solbakken Ost To", listing_url: BM("solbakken-ost") }), orgNr],
      ];
      for (const [label, body, expected] of refused) {
        const rr = await register(body);
        eq([rr.status, rr.body], [400, expected], `R3: ${label} → 400`);
      }
      eq([count(), knowledgeCount(), lookedUp.length], [before, knowledgeBefore, lookupsBefore], "R3: a 400 writes nothing and looks nothing up");

      // R4: the registry check, with and without a website.
      const failed422 = (reason: string, nace: string[]) => ({ error: "registry_check_failed", reason, nace, detail: "the unit is not an active food business in Enhetsregisteret; nothing was registered" });
      const noProducer = (reason: string, nace: string[]) => ({ error: "registry_check_failed", reason, nace, detail: "the unit's only food codes are shop trade (47.x) or 01.489 (livestock not named elsewhere) and no website was given, so nothing shows that it makes food; nothing was registered" });
      const shopOnly = (nace: string[]) => noProducer("shop_code_without_website", nace);
      const livestockOnly = (nace: string[]) => noProducer("livestock_code_without_website", nace);
      const mismatch = (nace: string[]) => ({ error: "registry_check_failed", reason: "name_or_place_mismatch", nace, detail: "name and city do not fit the unit with this org_nr in Enhetsregisteret; nothing was registered" });
      const checks: Array<[string, Record<string, unknown>, number, unknown]> = [
        ["unknown org.nr", req({ name: "Finnes Ikke", org_nr: "900000000" }), 422, failed422("not_found", [])],
        ["bankrupt", req({ name: "Konkurs Gard", org_nr: "955555555" }), 422, failed422("not_active", ["01.130", "47.220", "10.130"])],
        ["being wound up, with url", req({ name: "Avvikling Gard", org_nr: "966666666", url: "https://avvikling.no" }), 422, failed422("not_active", ["01.130", "47.220", "10.130"])],
        ["no food code", req({ name: "Kennel Gard", org_nr: "977777777" }), 422, failed422("not_a_food_code", ["01.130", "55.200"])],
        ["no food code, with url", req({ name: "Kennel Gard", org_nr: "977777777", url: "https://kennelgard.no" }), 422, failed422("not_a_food_code", ["01.130", "55.200"])],
        ["the register does not answer", req({ name: "Nede Gard", org_nr: "988888888" }), 502, { error: "registry_unavailable", detail: "Enhetsregisteret did not answer; nothing was registered" }],
        ["the lookup throws", req({ name: "Kast Gard", org_nr: "999999990" }), 502, { error: "registry_unavailable", detail: "Enhetsregisteret did not answer; nothing was registered" }],
        // A wrong org.nr that is another active food business: name and place must both fit the unit.
        ["another unit's org.nr (name and place differ)", req({ name: "Registergarden To", org_nr: "933333333" }), 422, mismatch(["10.510"])],
        ["the unit's name, another place", req({ name: "Solbakken Ysteri", city: "Bø", org_nr: "933333333" }), 422, mismatch(["10.510"])],
        ["the unit's place, another name, with url", req({ name: "Nordre Li", city: "Lom", org_nr: "933333333", url: "https://nordreli.no" }), 422, mismatch(["10.510"])],
        ["only «gård» in common", req({ name: "Gården", org_nr: "912345678" }), 422, mismatch(["10.510"])],
        // Shop trade only (47.x) and no website: nothing shows that the unit makes food.
        ["a meat shop without a website", req({ name: "Kjøttbua", org_nr: "923456789" }), 422, shopOnly(["47.220"])],
        ["two shop-trade codes, no website", req({ name: "Matbua", org_nr: "934567890" }), 422, shopOnly(["47.270", "47.220"])],
        // 01.489 (livestock not named elsewhere) alone does not show it either; the reason names it when the unit has it.
        ["only 01.489, no website", req({ name: "Dyrehagen", org_nr: "945678901" }), 422, livestockOnly(["01.489"])],
        ["shop trade and 01.489, no website", req({ name: "Dyr og Kjøtt", org_nr: "956789012" }), 422, livestockOnly(["47.220", "01.489", "55.200"])],
      ];
      for (const [label, body, status, expected] of checks) {
        const rr = await register(body);
        eq([rr.status, rr.body], [status, expected], `R4: ${label} → ${status}`);
      }
      eq([count(), knowledgeCount()], [before, knowledgeBefore], "R4: a failed registry check writes nothing");

      // R5: with a website the e-mail is stored as on the website path, after the same check.
      const rw = await register(req({ name: "Med Nettside", org_nr: "944444444", url: "https://mednettside.no", email: "post@mednettside.no" }));
      eq([rw.status, rw.body?.registry_only ?? null, rw.body?.food_code, agentRow(rw.body.agent_id)?.url, agentRow(rw.body.agent_id)?.contact_email],
        [201, null, "01.451", "https://mednettside.no", "post@mednettside.no"], "R5: with url → the website path (e-mail stored, no registry_only), food code from the register");
      eq((db.prepare("SELECT description FROM agents WHERE id = ?").get(rw.body.agent_id) as any)?.description, "Med Nettside er en matprodusent fra Bø.", "R5: the default text on the website path too");

      // With a website a shop-trade-only unit is registered: the routine's content check has settled that it makes food.
      const rs = await register(req({ name: "Kjøttbua", org_nr: "923456789", url: "https://kjottbua.no" }));
      eq([rs.status, rs.body?.food_code, rs.body?.registry_only ?? null], [201, "47.220", null], "R5: shop-trade code with a website → registered on the website path");

      // 01.489 and a production code, no website: the production code carries it.
      const rv = await register(req({ name: "Viltgarden", org_nr: "967890123" }));
      eq([rv.status, rv.body?.food_code, rv.body?.registry_only], [201, "10.130", true], "R5: 01.489 with a production code → registered without a website");
      // Only 01.489 with a website: registered on the website path, as for a shop-trade-only unit.
      const rk = await register(req({ name: "Dyrehagen", org_nr: "945678901", url: "https://dyrehagen.no" }));
      eq([rk.status, rk.body?.food_code, rk.body?.registry_only ?? null], [201, "01.489", null], "R5: only 01.489 with a website → registered on the website path");

      // A listing page is not the unit's own website: the same refusal with `listing_url`.
      pages.set(BM("matbua"), page(`<h1>Matbua</h1><p>Butikk i Bø.</p>`));
      const rl = await register(req({ name: "Matbua", org_nr: "934567890", listing_url: BM("matbua") }));
      eq([rl.status, rl.body?.reason, count()], [422, "shop_code_without_website", before + 4], "R5: shop-trade code with only a listing page → refused, nothing written");

      // R6: a duplicate is answered before the lookup.
      const lookupsBeforeDup = lookedUp.length;
      const rd = await register(req({ name: "Registergarden Igjen", org_nr: "911111111" }));
      eq([rd.status, rd.body?.duplicate, rd.body?.existing_id], [200, true, r.body.agent_id], "R6: the same org.nr again → duplicate");
      eq([count(), lookedUp.length], [before + 4, lookupsBeforeDup], "R6: nothing written, nothing looked up");
      // With the duplicate fill on, a body e-mail is still never filled into the existing profile without a website.
      const fillWas = process.env.REGISTER_DUPLICATE_FILL_ENABLED;
      process.env.REGISTER_DUPLICATE_FILL_ENABLED = "true";
      try {
        const rf = await register(req({ name: "Registergarden", org_nr: "911111111", email: "eier@gmail.com", source_url: "https://eksempel.no/kontakt" }));
        eq([rf.status, rf.body?.duplicate, "filled" in (rf.body ?? {}), knowledgeRow(r.body.agent_id) ?? null, agentRow(r.body.agent_id)?.contact_email],
          [200, true, false, null, "kontakt@rettfrabonden.com"], "R6: duplicate fill on → nothing filled from a request without a website");
      } finally {
        if (fillWas === undefined) delete process.env.REGISTER_DUPLICATE_FILL_ENABLED; else process.env.REGISTER_DUPLICATE_FILL_ENABLED = fillWas;
      }

      // R7: other sources: no lookup, and no text of ours in place of a description.
      const ro = await register(base({ name: "Vanlig Kilde", url: "https://vanligkilde.no", org_nr: "900000001" }));
      eq([ro.status, lookedUp.length, (db.prepare("SELECT description FROM agents WHERE id = ?").get(ro.body.agent_id) as any)?.description],
        [201, lookupsBeforeDup, ""], "R7: another source → no lookup, and an empty description instead of a note about the source");
      eq(Object.keys(ro.body).sort(), ["agent_id", "contact_email", "id", "message", "slug", "success"], "R7: response shape as before");
      eq(fetched.length, fetchesBefore + 1, "R: no listing page is fetched, apart from the one listing call above");

      // R8: the verdict function itself, and the food codes it reads.
      const j = await regMod.judgeProfileRequestUnit("922222222");
      eq([j.ok, j.ok && j.foodCode, j.ok && j.producerCode, j.ok && j.poststed], [true, "10.510", true, "BØ I TELEMARK"], "R8: ok verdict carries the food code and the place");
      const js = await regMod.judgeProfileRequestUnit("934567890");
      const jb = await regMod.judgeProfileRequestUnit("911111111");
      eq([js.ok && js.foodCode, js.ok && js.producerCode, jb.ok && jb.foodCode, jb.ok && jb.producerCode], ["47.270", false, "10.130", true], "R8: shop trade only → no production code; both kinds → the production code");
      const jl = await regMod.judgeProfileRequestUnit("945678901");
      const jv = await regMod.judgeProfileRequestUnit("967890123");
      eq([jl.ok && jl.foodCode, jl.ok && jl.producerCode, jv.ok && jv.foodCode, jv.ok && jv.producerCode], ["01.489", false, "10.130", true], "R8: only 01.489 → no production code; 01.489 and a production code → the production code");
      eq([regMod.noProducerCodeReason(["47.220"]), regMod.noProducerCodeReason(["47.220", "01.489"])], ["shop_code_without_website", "livestock_code_without_website"], "R8: the reason names 01.489 when the unit has it");
      const fits = regMod.profileRequestUnitFitsProfile;
      const u = { navn: "SOLBAKKEN YSTERI AS", poststed: "BØ I TELEMARK", kommune: "MIDT-TELEMARK" };
      eq([fits(u, "Solbakken Ysteri", "Bø"), fits(u, "Solbakken gardsost", "Midt-Telemark"), fits(u, "Solbakken", "Bø i Telemark"), fits(u, "Solbakken", "Bøverdalen"),
          fits(u, "Nordre Li", "Bø"), fits(u, "AS", "Bø"), fits(u, "Solbakken", ""), fits({ navn: "SOLBAKKEN", poststed: null, kommune: null }, "Solbakken", "Bø")],
        [true, true, true, false, false, false, false, false], "R8: name shares a word and the place is the unit's poststed or kommune; both must hold");
      eq([regMod.isProfileRequestSourceNearMiss(`${SRC} `), regMod.isProfileRequestSourceNearMiss(SRC), regMod.isProfileRequestSourceNearMiss("lokal-agent-discovery"), regMod.isProfileRequestSourceNearMiss(undefined)],
        [true, false, false, false], "R8: only a miswritten form of this source is a near miss");
      eq(regMod.isProfileRequestOrgNr("911111111") && !regMod.isProfileRequestOrgNr("91111111a") && !regMod.isProfileRequestOrgNr(911111111) && !regMod.isProfileRequestOrgNr(" 911111111"), true, "R8: nine digits as a string, nothing else");
      eq((require("../services/brreg-discovery-candidates") as typeof import("../services/brreg-discovery-candidates")).BRREG_DISCOVERY_NACE_CODES.length, 13, "R8: the thirteen harvested food codes");
    }

    // ── helper: verbatim match is a whole address ──
    {
      const h = (s: string) => page(s);
      eq(listingMod.listingShowsEmail(h("post@gard.no."), "post@gard.no"), true, "verbatim: trailing sentence dot ok");
      eq(listingMod.listingShowsEmail(h("xpost@gard.no"), "post@gard.no"), false, "verbatim: no prefix match");
      eq(listingMod.listingShowsEmail(h("post@gard.no.annen.no"), "post@gard.no"), false, "verbatim: no suffix-domain match");
      eq(listingMod.listingShowsEmail(h(`<a href="mailto:POST@GARD.NO">`), "post@gard.no"), true, "verbatim: mailto, case-insensitive");
    }
  } catch (err) {
    failed++;
    failures.push(`admin-agents-register-listing: unexpected error: ${err instanceof Error ? (err.stack || err.message) : String(err)}`);
  } finally {
    listingMod.__setListingFetchForTesting(null);
    precheckMod.__setRegistrationPrecheckDepsForTesting(null);
    regMod.__setProfileRequestRegistryLookupForTesting(null);
    for (const k of ENV_KEYS) { if (prevEnv[k] === undefined) delete process.env[k]; else process.env[k] = prevEnv[k]; }
    if (prevDb) initMod.__setDbForTesting(prevDb);
    try { delete require.cache[require.resolve("./admin-agents")]; } catch { /* ignore */ }
    db.close();
  }
  return { passed, failed, failures };
}

if (require.main === module) {
  console.log("── admin-agents-register-listing (RFB profile without own website, BM/Hanen listing) ──");
  runAdminAgentsRegisterListingTests({ log: true }).then((r) => {
    console.log(`\nadmin-agents-register-listing: ${r.passed} passed, ${r.failed} failed`);
    if (r.failed > 0) {
      console.log(r.failures.join("\n"));
      process.exit(1);
    }
    process.exit(0);
  });
}
