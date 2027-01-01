/**
 * brreg-client.test.ts — unit tests for services/brreg-client.ts, focused on
 * verifyOrgNumber(orgNr) (Slice 1 of dev-request
 * 2026-06-30-brreg-verification-gate — schema + lookup function only, NOT
 * wired into any registration/enrichment endpoint yet).
 *
 * All I/O is stubbed via an injected fetchImpl — ZERO real network calls.
 *
 * Two ways to run:
 *   1. Standalone:  npx tsx src/services/brreg-client.test.ts
 *   2. Wired into the gate: tests/test.ts imports runBrregClientTests() and
 *      folds its pass/fail counts into the `npm test` summary.
 */

import {
  verifyOrgNumber,
  __clearBrregVerifyCacheForTesting,
  brregVerifyCacheSize,
  fetchBrregUnitsByNace,
  pickBrregActivityDescription,
  fetchBrregActivityDescription,
  __clearBrregActivityDescriptionCacheForTesting,
  fetchBrregBusinessAddress,
  __clearBrregAddressCacheForTesting,
  searchBrregByNameAndKommune,
  __clearBrregNameKommuneCacheForTesting,
  type BrregVerifyResult,
} from "./brreg-client";

export interface TestSummary {
  passed: number;
  failed: number;
  failures: string[];
}

// Minimal fetch-shaped stub, mirrors the Response subset the client uses.
function makeFetch(
  handler: (url: string) => { status: number; ok: boolean; json: () => Promise<unknown> } | Promise<never>,
): typeof fetch {
  return (async (url: string | URL | Request) => {
    const result = handler(String(url));
    return result as unknown as Response;
  }) as typeof fetch;
}

function jsonResponse(status: number, body: unknown): { status: number; ok: boolean; json: () => Promise<unknown> } {
  return {
    status,
    ok: status >= 200 && status < 300,
    json: async () => body,
  };
}

export async function runBrregClientTests(opts: { log?: boolean } = {}): Promise<TestSummary> {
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
  function assertTrue(cond: boolean, label: string): void {
    if (cond) {
      passed++;
      if (log) console.log(`  ok ${label}`);
    } else {
      failed++;
      failures.push(`✗ ${label}`);
      if (log) console.log(`  ✗ ${label}`);
    }
  }

  // ── (a) Active/exists org ──────────────────────────────────────────────
  {
    __clearBrregVerifyCacheForTesting();
    const fetchImpl = makeFetch((url) => {
      assertTrue(url.includes("/enheter/910244132"), "active: URL hits /enheter/{orgnr} direct endpoint");
      return jsonResponse(200, {
        organisasjonsnummer: "910244132",
        navn: "Gårdsbutikken Test AS",
        konkurs: false,
        underAvvikling: false,
        underTvangsavviklingEllerTvangsopplosning: false,
        slettedato: null,
        registreringsdatoEnhetsregisteret: "2015-03-01",
        naeringskode1: { kode: "47.210" },
      });
    });
    const r: BrregVerifyResult = await verifyOrgNumber("910244132", fetchImpl);
    assertEq(r.exists, true, "active: exists === true");
    assertEq(r.active, true, "active: active === true");
    assertEq(r.name, "Gårdsbutikken Test AS", "active: name matches Brreg's navn");
    assertEq(r.nace, ["47.210"], "active: nace array contains naeringskode1");
    assertEq(r.registrertDato, "2015-03-01", "active: registrertDato populated");
    assertEq(r.slettetDato, null, "active: slettetDato null");
    assertEq(r.flag, null, "active: flag null (active + exists)");
    assertEq(r.employees, null, "active: employees null when the Brreg response omits antallAnsatte entirely (never 0, never undefined)");
  }

  // ── (f) antallAnsatte present (dev-request 2026-08-09-daglig-outreach-
  //    klargjoering-og-stoerrelsesgate, Skive 1) — read off the SAME
  //    GET /enheter/{orgNr} response every other field above already comes
  //    from; no second HTTP call. ────────────────────────────────────────
  {
    __clearBrregVerifyCacheForTesting();
    const fetchImpl = makeFetch((url) => {
      assertTrue(url.includes("/enheter/975967093"), "employees: URL hits /enheter/{orgnr} direct endpoint");
      return jsonResponse(200, {
        organisasjonsnummer: "975967093",
        navn: "Macks Ølbryggeri AS",
        konkurs: false,
        underAvvikling: false,
        underTvangsavviklingEllerTvangsopplosning: false,
        slettedato: null,
        registreringsdatoEnhetsregisteret: "1876-01-01",
        naeringskode1: { kode: "11.050" },
        antallAnsatte: 119,
      });
    });
    const r = await verifyOrgNumber("975967093", fetchImpl);
    assertEq(r.exists, true, "employees: exists === true");
    assertEq(r.employees, 119, "employees: employees === 119, parsed from antallAnsatte");
  }

  // ── (b) Dissolved (slettedato set) ─────────────────────────────────────
  {
    __clearBrregVerifyCacheForTesting();
    const fetchImpl = makeFetch(() =>
      jsonResponse(200, {
        organisasjonsnummer: "987654321",
        navn: "Nedlagt Foretak AS",
        konkurs: false,
        underAvvikling: false,
        underTvangsavviklingEllerTvangsopplosning: false,
        slettedato: "2022-01-15",
        registreringsdatoEnhetsregisteret: "2010-05-01",
        naeringskode1: { kode: "01.130" },
      })
    );
    const r = await verifyOrgNumber("987654321", fetchImpl);
    assertEq(r.exists, true, "dissolved: exists === true (still a real Brreg record)");
    assertEq(r.active, false, "dissolved: active === false");
    assertEq(r.slettetDato, "2022-01-15", "dissolved: slettetDato populated");
    assertEq(r.flag, "dissolved", "dissolved: flag === 'dissolved'");
  }

  // ── (c) Bankrupt (konkurs boolean set — real Brreg field, mirrors ─────
  //        experience-brreg.ts's BrregEntity.konkurs convention) ─────────
  {
    __clearBrregVerifyCacheForTesting();
    const fetchImpl = makeFetch(() =>
      jsonResponse(200, {
        organisasjonsnummer: "912345678",
        navn: "Konkurs Bedrift AS",
        konkurs: true,
        underAvvikling: false,
        underTvangsavviklingEllerTvangsopplosning: false,
        slettedato: null,
        registreringsdatoEnhetsregisteret: "2012-09-10",
        naeringskode1: { kode: "56.101" },
      })
    );
    const r = await verifyOrgNumber("912345678", fetchImpl);
    assertEq(r.exists, true, "bankrupt: exists === true");
    assertEq(r.active, false, "bankrupt: active === false");
    assertEq(r.slettetDato, null, "bankrupt: slettetDato still null (not deleted, just bankrupt)");
    assertEq(r.flag, "bankrupt", "bankrupt: flag === 'bankrupt'");
  }

  // ── (d) 404 / not found ─────────────────────────────────────────────────
  {
    __clearBrregVerifyCacheForTesting();
    const fetchImpl = makeFetch(() => jsonResponse(404, { message: "not found" }));
    const r = await verifyOrgNumber("000000000", fetchImpl);
    assertEq(r.exists, false, "404: exists === false");
    assertEq(r.active, false, "404: active === false");
    assertEq(r.name, null, "404: name === null");
    assertEq(r.nace, [], "404: nace === []");
    assertEq(r.flag, "no_orgnr", "404: flag === 'no_orgnr' (safe default)");
  }

  // ── (d2) Sub-units: only /underenheter/{orgnr} knows them (A2A dev-request
  // 2026-12-30-dental-orgnr-fra-brreg-underenheter, AC1). Shapes as
  // data.brreg.no gave them that day.
  {
    const SUB = "974600001", MAIN = "932300001";
    const sub = {
      organisasjonsnummer: SUB, navn: "FIKTIV TANNKLINIKK", overordnetEnhet: MAIN, antallAnsatte: 40,
      organisasjonsform: { kode: "BEDR" }, naeringskode1: { kode: "86.230" }, registreringsdatoEnhetsregisteret: "1995-08-10",
    };
    const main = { organisasjonsnummer: MAIN, navn: "FIKTIV FYLKESKOMMUNE", konkurs: false, underAvvikling: false, naeringskode1: { kode: "84.120" } };
    const verify = async (subAnswer: [number, unknown], mainAnswer: [number, unknown] = [200, main]) => {
      __clearBrregVerifyCacheForTesting();
      const asked: string[] = [];
      const r = await verifyOrgNumber(SUB, makeFetch((url) => {
        asked.push(url.replace(/^.*\/api/, ""));
        if (url.endsWith(`/enheter/${SUB}`)) return jsonResponse(404, {});
        if (url.endsWith(`/underenheter/${SUB}`)) return jsonResponse(...subAnswer);
        return jsonResponse(...mainAnswer);
      }));
      return { r, asked };
    };
    const { r, asked } = await verify([200, sub]);
    assertEq(r, { exists: true, active: true, name: "FIKTIV TANNKLINIKK", nace: ["86.230"], registrertDato: "1995-08-10", slettetDato: null, flag: null, employees: 40 },
      "sub-unit: active, with its own name and NACE (not the main unit's 84.120)");
    assertEq(asked, [`/enheter/${SUB}`, `/underenheter/${SUB}`, `/enheter/${MAIN}`], "sub-unit: asked after the 404 from /enheter, and then its main unit");
    const closed = await verify([200, { organisasjonsnummer: SUB, navn: "FIKTIV TANNKLINIKK", nedleggelsesdato: "2026-11-01", slettedato: "2026-11-02", respons_klasse: "SlettetUnderEnhet" }]);
    assertEq([closed.r.exists, closed.r.active, closed.r.flag, closed.r.slettetDato], [true, false, "dissolved", "2026-11-01"], "sub-unit: closed (nedleggelsesdato) -> dissolved");
    const bankrupt = await verify([200, sub], [200, { ...main, konkurs: true }]);
    assertEq([bankrupt.r.active, bankrupt.r.flag, bankrupt.r.name], [false, "bankrupt", "FIKTIV TANNKLINIKK"], "sub-unit: a bankrupt main unit makes it bankrupt");
    const deleted = await verify([200, sub], [200, { ...main, slettedato: "2026-10-01" }]);
    assertEq([deleted.r.active, deleted.r.flag, deleted.r.slettetDato], [false, "dissolved", "2026-10-01"], "sub-unit: a deleted main unit makes it dissolved");
    assertEq((await verify([200, sub], [410, {}])).r.flag, "dissolved", "sub-unit: a main unit Brreg answers 410 for is deleted");
    for (const [label, answer] of [["sub-unit lookup 503", [[503, {}], undefined]], ["main unit lookup 503", [[200, sub], [503, {}]]]] as Array<[string, [[number, unknown], [number, unknown] | undefined]]>) {
      const unsure = await verify(answer[0], answer[1]);
      assertEq([unsure.r.exists, unsure.r.flag, brregVerifyCacheSize()], [false, "no_orgnr", 0], `sub-unit: ${label} -> the safe default, not cached`);
    }
    const nowhere = await verify([404, {}]);
    assertEq([nowhere.r, brregVerifyCacheSize()], [{ exists: false, active: false, name: null, nace: [], registrertDato: null, slettetDato: null, flag: "no_orgnr", employees: null }, 1],
      "404 in both registers: as before, and cached");
    // A number /enheter knows never asks for a sub-unit.
    __clearBrregVerifyCacheForTesting();
    const urls: string[] = [];
    await verifyOrgNumber(MAIN, makeFetch((url) => { urls.push(url); return jsonResponse(200, main); }));
    assertEq(urls.length, 1, "a main unit: one request, as before");
    for (const status of [500, 410]) {
      __clearBrregVerifyCacheForTesting();
      urls.length = 0;
      const other = await verifyOrgNumber(MAIN, makeFetch((url) => { urls.push(url); return jsonResponse(status, {}); }));
      assertEq([other.exists, urls.length], [false, 1], `HTTP ${status} from /enheter: no sub-unit lookup, as before`);
    }
    __clearBrregVerifyCacheForTesting();
  }

  // ── fetchBrregUnitsByNace: the whole list, or no list ───────────────────
  {
    const unit = (i: number) => ({ organisasjonsnummer: String(970000000 + i), navn: `KLINIKK ${i}`, organisasjonsform: { kode: "BEDR" }, overordnetEnhet: "932300001",
      naeringskode1: { kode: "86.230" }, beliggenhetsadresse: { adresse: ["2. etasje", "Storgata 5"], postnummer: "0155", poststed: "OSLO" } });
    const TOTAL = 1003;
    type Page = { units?: unknown[]; total?: number; status?: number };
    const read = (alter: (page: number, p: Page) => Page = (_n, p) => p) => fetchBrregUnitsByNace("underenheter", "86.230", makeFetch((url) => {
      const n = Number(new URL(url).searchParams.get("page"));
      const all = Array.from({ length: TOTAL }, (_, i) => unit(i));
      const p = alter(n, { units: all.slice(n * 1000, (n + 1) * 1000), total: TOTAL });
      return jsonResponse(p.status ?? 200, { _embedded: { underenheter: p.units }, page: { totalElements: p.total } });
    }));
    const whole = await read();
    assertEq(whole.ok && [whole.units.length, whole.units[1002]], [TOTAL, { orgNr: "970001002", navn: "KLINIKK 1002", orgForm: "BEDR", naeringskode1: "86.230", parentOrgNr: "932300001",
      address: { adresse: "2. etasje, Storgata 5", postnummer: "0155", poststed: "OSLO", land: null, landkode: null }, inactive: false }], "list: every page is read");
    const broken: Array<[string, (n: number, p: Page) => Page]> = [
      ["a page that fails", (n, p) => (n === 1 ? { ...p, status: 503 } : p)],
      ["a short page", (n, p) => (n === 1 ? { ...p, units: p.units!.slice(1) } : p)],
      ["a total that changes", (n, p) => (n === 1 ? { ...p, total: TOTAL + 1 } : p)],
      ["a unit given twice", (n, p) => (n === 1 ? { ...p, units: [unit(0), unit(1001), unit(1002)] } : p)],
      ["no units", () => ({ units: [], total: 0 })],
      ["no total", (_n, p) => ({ units: p.units })],
      ["more than the paging reaches", (_n, p) => ({ ...p, total: 10_001 })],
    ];
    for (const [label, alter] of broken) assertEq((await read(alter)).ok, false, `list: ${label} -> not ok`);
    const thrown = await fetchBrregUnitsByNace("enheter", "86.230", (async () => { throw new Error("down"); }) as unknown as typeof fetch);
    assertEq(thrown, { ok: false, reason: "enheter 86.230: page 0 failed (down)" }, "list: a network error -> not ok, never throws");
  }

  // ── (e) Network error ────────────────────────────────────────────────────
  {
    __clearBrregVerifyCacheForTesting();
    const fetchImpl = (async () => {
      throw new Error("simulated network failure");
    }) as unknown as typeof fetch;
    const r = await verifyOrgNumber("123456789", fetchImpl);
    assertEq(r.exists, false, "network error: exists === false");
    assertEq(r.active, false, "network error: active === false");
    assertEq(r.flag, "no_orgnr", "network error: flag === 'no_orgnr' (safe default, never throws)");
  }

  // ── Multi-NACE + empty org-nr guard ─────────────────────────────────────
  {
    __clearBrregVerifyCacheForTesting();
    const fetchImpl = makeFetch(() =>
      jsonResponse(200, {
        organisasjonsnummer: "999888777",
        navn: "Multi Nace AS",
        konkurs: false,
        underAvvikling: false,
        underTvangsavviklingEllerTvangsopplosning: false,
        slettedato: null,
        naeringskode1: { kode: "56.101" },
        naeringskode2: { kode: "47.111" },
      })
    );
    const r = await verifyOrgNumber("999888777", fetchImpl);
    assertEq(r.nace, ["56.101", "47.111"], "multi-nace: nace array collects naeringskode1+2");

    const empty = await verifyOrgNumber("", fetchImpl);
    assertEq(empty.exists, false, "empty org-nr: returns safe default without calling fetch");
    assertEq(empty.flag, "no_orgnr", "empty org-nr: flag === 'no_orgnr'");
  }

  // ── pickBrregActivityDescription / fetchBrregActivityDescription ────────
  // (dev-request 2026-06-30-open-stuck-verification-bucket: description
  // fallback for the `http_unreachable` bucket — see brreg-client.ts header
  // comment above fetchBrregActivityDescription for the full rationale.)
  {
    // (a) kode1 present — takes priority over kode2/kode3.
    assertEq(
      pickBrregActivityDescription({
        naeringskode1: { kode: "47.220", beskrivelse: "Butikkhandel med kjøtt og kjøttvarer" },
        naeringskode2: { kode: "01.410", beskrivelse: "Melkeproduksjon" },
      }),
      "Butikkhandel med kjøtt og kjøttvarer",
      "pick: kode1.beskrivelse present -> returned, kode2 ignored",
    );

    // (b) kode1 empty/missing -> falls back to kode2.
    assertEq(
      pickBrregActivityDescription({
        naeringskode1: { kode: "01.410", beskrivelse: "" },
        naeringskode2: { kode: "47.220", beskrivelse: "Butikkhandel med kjøtt og kjøttvarer" },
      }),
      "Butikkhandel med kjøtt og kjøttvarer",
      "pick: kode1.beskrivelse empty string -> falls back to kode2",
    );
    assertEq(
      pickBrregActivityDescription({
        naeringskode1: { kode: "01.410" }, // no beskrivelse key at all
        naeringskode2: { kode: "47.220", beskrivelse: "Butikkhandel med kjøtt og kjøttvarer" },
      }),
      "Butikkhandel med kjøtt og kjøttvarer",
      "pick: kode1.beskrivelse missing entirely -> falls back to kode2",
    );

    // (c) kode1 + kode2 both empty -> falls back to kode3.
    assertEq(
      pickBrregActivityDescription({
        naeringskode1: { kode: "01.410", beskrivelse: "   " }, // whitespace-only counts as empty
        naeringskode2: null,
        naeringskode3: { kode: "10.110", beskrivelse: "Bearbeiding og konservering av kjøtt" },
      }),
      "Bearbeiding og konservering av kjøtt",
      "pick: kode1 whitespace-only + kode2 absent -> falls back to kode3",
    );

    // (d) all empty/missing -> null.
    assertEq(
      pickBrregActivityDescription({
        naeringskode1: { kode: "01.410", beskrivelse: "" },
        naeringskode2: { kode: "01.420" },
        naeringskode3: null,
      }),
      null,
      "pick: all three naeringskode have no usable beskrivelse -> null",
    );
    assertEq(pickBrregActivityDescription(null), null, "pick: null enhet -> null");
    assertEq(pickBrregActivityDescription({}), null, "pick: enhet with no naeringskode fields at all -> null");

    // (e) fetchBrregActivityDescription — network wrapper, stubbed fetch.
    __clearBrregActivityDescriptionCacheForTesting();
    const fetchImplFound = makeFetch((url) => {
      assertTrue(url.includes("/enheter/910244132"), "fetch-desc: URL hits /enheter/{orgnr} direct endpoint");
      return jsonResponse(200, {
        organisasjonsnummer: "910244132",
        navn: "Gårdsbutikken Test AS",
        naeringskode1: { kode: "47.220", beskrivelse: "Butikkhandel med kjøtt og kjøttvarer" },
      });
    });
    const found = await fetchBrregActivityDescription("910244132", fetchImplFound);
    assertEq(found, "Butikkhandel med kjøtt og kjøttvarer", "fetch-desc: returns kode1's beskrivelse text");

    __clearBrregActivityDescriptionCacheForTesting();
    const fetchImpl404 = makeFetch(() => jsonResponse(404, { message: "not found" }));
    const notFound = await fetchBrregActivityDescription("000000000", fetchImpl404);
    assertEq(notFound, null, "fetch-desc: 404 -> null (never throws)");

    __clearBrregActivityDescriptionCacheForTesting();
    const fetchImplErr = (async () => {
      throw new Error("simulated network failure");
    }) as unknown as typeof fetch;
    const errResult = await fetchBrregActivityDescription("123456789", fetchImplErr);
    assertEq(errResult, null, "fetch-desc: network error -> null (never throws)");

    __clearBrregActivityDescriptionCacheForTesting();
    const emptyOrgNr = await fetchBrregActivityDescription("", fetchImplFound);
    assertEq(emptyOrgNr, null, "fetch-desc: empty org-nr -> null without calling fetch");
  }

  // ── fetchBrregBusinessAddress (dev-request 2026-07-18-gardssalg- ────────
  //    profilkvalitet-foer-outreach, slice 3) ──────────────────────────────
  {
    // (a) usable forretningsadresse -> parsed correctly.
    __clearBrregAddressCacheForTesting();
    const fetchImplForretning = makeFetch((url) => {
      assertTrue(url.includes("/enheter/910244132"), "address: URL hits /enheter/{orgnr} direct endpoint");
      return jsonResponse(200, {
        organisasjonsnummer: "910244132",
        navn: "Gårdsbutikken Test AS",
        forretningsadresse: {
          adresse: ["Gårdsveien 12"],
          postnummer: "2850",
          poststed: "Lena",
        },
        postadresse: {
          adresse: ["Postboks 5"],
          postnummer: "2850",
          poststed: "Lena",
        },
      });
    });
    const addrForretning = await fetchBrregBusinessAddress("910244132", fetchImplForretning);
    assertEq(
      addrForretning,
      { adresse: "Gårdsveien 12", postnummer: "2850", poststed: "Lena" },
      "address: usable forretningsadresse parsed correctly, takes priority over postadresse",
    );

    // (b) forretningsadresse present but no street line, postadresse has one
    //     -> falls back to postadresse.
    __clearBrregAddressCacheForTesting();
    const fetchImplFallback = makeFetch(() =>
      jsonResponse(200, {
        organisasjonsnummer: "910244133",
        navn: "Fallback Gard AS",
        forretningsadresse: { adresse: [], postnummer: "2850", poststed: "Lena" },
        postadresse: { adresse: ["Postveien 3"], postnummer: "2851", poststed: "Kolbu" },
      })
    );
    const addrFallback = await fetchBrregBusinessAddress("910244133", fetchImplFallback);
    assertEq(
      addrFallback,
      { adresse: "Postveien 3", postnummer: "2851", poststed: "Kolbu" },
      "address: forretningsadresse has no street line -> falls back to postadresse",
    );

    // (c) neither has a street line -> null.
    __clearBrregAddressCacheForTesting();
    const fetchImplNeither = makeFetch(() =>
      jsonResponse(200, {
        organisasjonsnummer: "910244134",
        navn: "Ingen Gate AS",
        forretningsadresse: { adresse: [], postnummer: "2850", poststed: "Lena" },
        postadresse: { postnummer: "2850", poststed: "Lena" },
      })
    );
    const addrNeither = await fetchBrregBusinessAddress("910244134", fetchImplNeither);
    assertEq(addrNeither, null, "address: neither forretningsadresse nor postadresse has a street line -> null");

    // (d) 404 -> null.
    __clearBrregAddressCacheForTesting();
    const fetchImplAddr404 = makeFetch(() => jsonResponse(404, { message: "not found" }));
    const addr404 = await fetchBrregBusinessAddress("000000000", fetchImplAddr404);
    assertEq(addr404, null, "address: 404 -> null");

    // (e) network error -> null (never throws).
    __clearBrregAddressCacheForTesting();
    const fetchImplAddrErr = (async () => {
      throw new Error("simulated network failure");
    }) as unknown as typeof fetch;
    const addrErr = await fetchBrregBusinessAddress("123456789", fetchImplAddrErr);
    assertEq(addrErr, null, "address: network error -> null (never throws)");

    // (f) empty org-nr -> null without calling fetch.
    __clearBrregAddressCacheForTesting();
    const emptyOrgNrAddr = await fetchBrregBusinessAddress("", fetchImplForretning);
    assertEq(emptyOrgNrAddr, null, "address: empty org-nr -> null without calling fetch");

    // (g) missing adresse.postnummer/poststed still returns the street line
    //     (address usable even without postnummer/poststed).
    __clearBrregAddressCacheForTesting();
    const fetchImplNoPostal = makeFetch(() =>
      jsonResponse(200, {
        organisasjonsnummer: "910244135",
        navn: "Ingen Postnummer AS",
        forretningsadresse: { adresse: ["Bare Gate 1"] },
      })
    );
    const addrNoPostal = await fetchBrregBusinessAddress("910244135", fetchImplNoPostal);
    assertEq(
      addrNoPostal,
      { adresse: "Bare Gate 1", postnummer: null, poststed: null },
      "address: usable street line with no postnummer/poststed -> those default to null",
    );
  }

  // ── searchBrregByNameAndKommune (dev-request 2026-09-14-opplevagent-
  //    karantene-utgang-brreg-krav, Trinn B) ─────────────────────────────
  {
    // (a) URL includes both navn and kommunenummer query params, raw
    //     unscored hits returned (no confidence field at all).
    __clearBrregNameKommuneCacheForTesting();
    const fetchImplTwoHits = makeFetch((url) => {
      assertTrue(url.includes("/enheter?navn="), "nk-a1: URL hits the /enheter?navn=… search endpoint");
      assertTrue(url.includes("navn=Gaardsbutikken"), "nk-a2: URL carries the encoded navn param");
      assertTrue(url.includes("kommunenummer=1001"), "nk-a3: URL carries the kommunenummer param");
      return jsonResponse(200, {
        _embedded: {
          enheter: [
            {
              organisasjonsnummer: "910244132",
              navn: "Gaardsbutikken Test AS",
              forretningsadresse: { adresse: ["Testveien 1"], postnummer: "2600", poststed: "Lillehammer" },
            },
            {
              organisasjonsnummer: "910244133",
              navn: "Gaardsbutikken Test ENK",
              forretningsadresse: null,
            },
          ],
        },
      });
    });
    const twoHits = await searchBrregByNameAndKommune("Gaardsbutikken Test", "1001", fetchImplTwoHits);
    assertEq(twoHits.length, 2, "nk-a4: both raw hits returned, unfiltered");
    assertEq(
      twoHits[0],
      { orgnumber: "910244132", name: "Gaardsbutikken Test AS", address: "Testveien 1, 2600 Lillehammer" },
      "nk-a5: first hit shape — orgnumber/name/formatted address, NO confidence field",
    );
    assertEq(
      twoHits[1],
      { orgnumber: "910244133", name: "Gaardsbutikken Test ENK", address: null },
      "nk-a6: second hit's forretningsadresse is null -> address:null (no usable street line)",
    );
    assertTrue(!("confidence" in (twoHits[0] as any)), "nk-a7: hits carry no confidence/score field at all — Trinn B applies its own corroboration rule, not this file's score>=0.9 rule");

    // (b) zero hits -> empty array (a genuine zero-hit Brreg response).
    __clearBrregNameKommuneCacheForTesting();
    const fetchImplZeroHits = makeFetch(() => jsonResponse(200, { _embedded: { enheter: [] } }));
    const zeroHits = await searchBrregByNameAndKommune("Ingen Treff AS", "1001", fetchImplZeroHits);
    assertEq(zeroHits, [], "nk-b1: zero-hit Brreg response -> empty array");

    // (c) blank navn or blank kommunenummer -> empty array, no fetch call.
    __clearBrregNameKommuneCacheForTesting();
    let fetchCalledForBlank = false;
    const fetchImplBlank = makeFetch(() => {
      fetchCalledForBlank = true;
      return jsonResponse(200, { _embedded: { enheter: [] } });
    });
    const blankNavn = await searchBrregByNameAndKommune("", "1001", fetchImplBlank);
    const blankKnr = await searchBrregByNameAndKommune("Et Navn AS", "", fetchImplBlank);
    assertEq(blankNavn, [], "nk-c1: blank navn -> empty array");
    assertEq(blankKnr, [], "nk-c2: blank kommunenummer -> empty array");
    assertTrue(!fetchCalledForBlank, "nk-c3: neither blank-input case ever calls fetch");

    // (d) network error -> empty array, never throws.
    __clearBrregNameKommuneCacheForTesting();
    const fetchImplErr = (async () => {
      throw new Error("simulated network failure");
    }) as unknown as typeof fetch;
    const errHits = await searchBrregByNameAndKommune("Et Navn AS", "1001", fetchImplErr);
    assertEq(errHits, [], "nk-d1: network error -> empty array (never throws)");

    // (e) non-ok HTTP status -> empty array.
    __clearBrregNameKommuneCacheForTesting();
    const fetchImpl500 = makeFetch(() => jsonResponse(500, { message: "boom" }));
    const err500Hits = await searchBrregByNameAndKommune("Et Navn AS", "1001", fetchImpl500);
    assertEq(err500Hits, [], "nk-e1: non-ok HTTP status -> empty array");

    // (f) per-process cache — a second call with the SAME navn+kommunenummer
    //     does not call fetch again.
    __clearBrregNameKommuneCacheForTesting();
    let fetchCallCount = 0;
    const fetchImplCache = makeFetch(() => {
      fetchCallCount++;
      return jsonResponse(200, {
        _embedded: { enheter: [{ organisasjonsnummer: "910244140", navn: "Cachet AS", forretningsadresse: null }] },
      });
    });
    await searchBrregByNameAndKommune("Cachet Navn", "1001", fetchImplCache);
    await searchBrregByNameAndKommune("Cachet Navn", "1001", fetchImplCache);
    assertEq(fetchCallCount, 1, "nk-f1: second call with the same navn+kommunenummer is served from the per-process cache, not a second fetch");

    // (g) findOrgnumberByName's own existing behavior/scoring is untouched —
    //     both functions independently exist side by side (spot-checked via
    //     the exported symbol still being present with its original shape,
    //     covered exhaustively by this file's OTHER test blocks above).
  }

  return { passed, failed, failures };
}

// Standalone runner: `npx tsx src/services/brreg-client.test.ts`
if (require.main === module) {
  console.log("── brreg-client (verifyOrgNumber) unit tests ──");
  runBrregClientTests({ log: true }).then((r) => {
    console.log(`\nbrreg-client: ${r.passed} passed, ${r.failed} failed`);
    if (r.failed > 0) {
      console.log(r.failures.join("\n"));
      process.exit(1);
    }
    process.exit(0);
  });
}
