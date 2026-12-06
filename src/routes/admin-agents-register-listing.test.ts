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
