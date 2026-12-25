/**
 * admin-field-spot-check-pages-and-provenance.test.ts — A2A dev-request
 * 2026-12-22-dental-stikkprove-dommer-falske-avslag, part 1:
 *
 *   spec 3  the extra-page search for `about` reads the pages about the
 *           business and its people first, side pages (cookies, privacy,
 *           jobs, courses) last;
 *   spec 4  value_provenance for address/phone, verdict unchanged;
 *   spec 1  the judge prompt no longer assumes a food producer, and its rules
 *           for what counts as support are not loosened.
 *
 * Page texts are written for these tests. The model is stubbed: what the new
 * wording makes the real model answer is measured in prod.
 * No network: globalThis.fetch serves the pages and api.anthropic.com.
 * Not wired into tests/test.ts yet. Standalone:
 *   npx tsx src/routes/admin-field-spot-check-pages-and-provenance.test.ts
 */

import Database from "better-sqlite3";
import * as initMod from "../database/init";
import * as ss from "../services/field-spot-check-site-search";

export interface TestSummary {
  passed: number;
  failed: number;
  failures: string[];
}

// Neutral prose past FIELD_SPOT_CHECK_MIN_VISIBLE_CHARS; no stored word in it.
const FILLER = "<p>" + "Velkommen innom når det passer deg. Vi svarer på spørsmål så raskt vi kan, og setter pris på besøk. ".repeat(16) + "</p>";
const html = (body: string, nav = ""): string => `<html><body><nav>${nav}</nav><p>${body}</p>${FILLER}</body></html>`;

function response(status: number, body: string, type = "text/html; charset=utf-8"): Response {
  return {
    ok: status < 300, status, statusText: "", url: "",
    headers: { get: (h: string) => (h.toLowerCase() === "content-type" ? type : null) } as unknown as Headers,
    arrayBuffer: async () => new TextEncoder().encode(body).buffer,
    text: async () => body,
    json: async () => JSON.parse(body),
  } as unknown as Response;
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
    };
    router.handle(req, res, (err?: any) => resolve({ status: 500, body: { error: String(err) } }));
  });
}

export async function runAdminFieldSpotCheckPagesAndProvenanceTests(opts: { log?: boolean } = {}): Promise<TestSummary> {
  let passed = 0;
  let failed = 0;
  const failures: string[] = [];
  function assertEq(actual: unknown, expected: unknown, label: string, detail = ""): void {
    const ok = JSON.stringify(actual) === JSON.stringify(expected);
    if (ok) passed++;
    else {
      failed++;
      failures.push(`✗ ${label}\n    expected: ${JSON.stringify(expected)}\n    actual:   ${JSON.stringify(actual)}${detail ? `\n    ${detail}` : ""}`);
    }
    if (opts.log) console.log(ok ? `  ok ${label}` : `  ${failures[failures.length - 1]}`);
  }

  const prevDb = initMod.getDb();
  const prevAdminKey = process.env.ADMIN_KEY;
  const prevApiKey = process.env.ANTHROPIC_API_KEY;
  const prevFetch = (globalThis as any).fetch;
  process.env.ADMIN_KEY = "pages-provenance-test-key";
  process.env.ANTHROPIC_API_KEY = "test-anthropic-key";

  const judgeMod = require("../services/about-spot-check-judge") as typeof import("../services/about-spot-check-judge");
  const pages: Record<string, string> = {};
  const fetched: string[] = [];
  let prompts: string[] = [];
  /** The stubbed model supports the text only when this is in the prompt. */
  let evidence = "";
  let claim = "";

  const db = new Database(":memory:");
  try {
    initMod.__setDbForTesting(db as any);
    initMod.__initSchemaForTesting(db as any);
    let seq = 0;
    const seed = (site: string, row: { about?: string; phone?: string; address?: string; prov?: object }): string => {
      const id = `pp-${++seq}`;
      db.prepare(
        `INSERT INTO agents (id, name, description, provider, contact_email, url, role, api_key, claimed_at)
         VALUES (?, 'Tannklinikken', 't', 't', 'x@example.com', ?, 'producer', ?, NULL)`,
      ).run(id, site, `key-${id}`);
      db.prepare(
        `INSERT INTO agent_knowledge (agent_id, website, about, phone, address, verification_status, curated_fields, field_provenance)
         VALUES (?, ?, ?, ?, ?, 'verified', '{}', ?)`,
      ).run(id, site, row.about ?? null, row.phone ?? null, row.address ?? null, JSON.stringify(row.prov ?? {}));
      return id;
    };

    (globalThis as any).fetch = (async (url: string | URL | Request, init?: any) => {
      const u = String(url);
      if (u.includes("api.anthropic.com")) {
        const prompt = String(JSON.parse(String(init?.body)).messages[0].content);
        prompts.push(prompt);
        const text = JSON.stringify(
          evidence && prompt.includes(evidence)
            ? { verdict: "SUPPORTED", unsupported_claims: [], best_page: 1, reason: "ok" }
            : { verdict: "NOT_SUPPORTED", unsupported_claims: [claim], best_page: null, reason: "ikke funnet" },
        );
        return response(200, JSON.stringify({ content: [{ type: "text", text }] }), "application/json");
      }
      fetched.push(u);
      return pages[u] ? response(200, pages[u]!) : response(404, "<html><body>Not found</body></html>");
    }) as unknown as typeof fetch;

    delete require.cache[require.resolve("./admin-field-spot-check")];
    const router = (require("./admin-field-spot-check") as any).default;
    const check = async (agent_id: string, field_name: string, extra: object = {}) => {
      fetched.length = 0;
      prompts = [];
      judgeMod.__clearAboutJudgeCacheForTesting();
      return (await callRoute(router, { "x-admin-key": "pages-provenance-test-key" }, { agent_id, field_name, ...extra })).body;
    };

    // ── spec 3 (Sandviken): the staff page is behind more links than the cap ─
    {
      const site = "https://sandviken.example/";
      const paths = [
        "cookies", "personvern-info", "jobb-hos-oss", "kurs", "priser", "behandlinger", "nyheter", "galleri", "blogg/a", "blogg/b",
        "parkering", "garanti", "hvemervi", "omoss",
      ];
      pages[site] = html("Tannlegene i Sandviken.", paths.map((p) => `<a href="/${p}">${p}</a>`).join(""));
      for (const p of paths) pages[`${site}${p}`] = html("Lite å melde.");
      evidence = "Tannlege Kari Vik åpnet dørene i 1979.";
      pages[`${site}hvemervi`] = html(evidence);
      claim = "Kari Vik startet klinikken i 1979";
      const agent = seed(site, { about: "Klinikken i Sandviken ble etablert av Kari Vik i 1979." });
      const b = await check(agent, "about");
      const got = (p: string): boolean => fetched.includes(`${site}${p}`);
      assertEq([got("hvemervi"), got("omoss")], [true, true], "pages-01: /hvemervi and /omoss are fetched", JSON.stringify(fetched));
      assertEq(["cookies", "jobb-hos-oss", "kurs"].filter(got), [], "pages-02: cookie, job and course pages do not use the cap", JSON.stringify(fetched));
      assertEq([b.status, b.judge, prompts.length], ["match", "llm", 2], "pages-03: the second look has the staff page and supports the text", b.reason);
      assertEq(b.value_provenance, null, "pages-04: value_provenance is null for about");

      // Negative control: the same page with another founder stays a mismatch.
      pages[`${site}hvemervi`] = html("Tannlege Nina Dahl åpnet dørene i 1979.");
      const n = await check(agent, "about");
      assertEq([n.status, n.unsupported_claims], ["mismatch", [claim]], "pages-05: a rejection stays a mismatch", n.reason);
    }

    // ── spec 4: value_provenance ───────────────────────────────────────────
    {
      const site = "https://proveniens.example/";
      pages[site] = html("Ring oss på 913 45 678.");
      const prov = async (field: string, row: Parameters<typeof seed>[1], extra: object = {}) => {
        const b = await check(seed(site, row), field, extra);
        return [b.status, b.value_provenance];
      };
      const rec = (value: string) => [{ value, source_type: "homepage", source_url: site, fetched_at: "2026-11-01T00:00:00Z" }];
      assertEq(await prov("phone", { phone: "+47 913 45 678" }), ["match", "none"], "prov-01: no entry");
      assertEq(await prov("phone", { phone: "+47 913 45 678", prov: { phone: rec("91345678") } }), ["match", "for_value"], "prov-02: same number, other format");
      assertEq(await prov("phone", { phone: "+47 400 11 222", prov: { phone: rec("91345678") } }), ["mismatch", "not_for_value"], "prov-03: an entry for another number");
      assertEq(await prov("address", { address: "Storgata 1, 6413 Molde" }), ["mismatch", "none"], "prov-04: address without an entry is still a mismatch");
      assertEq(await prov("address", { address: "Storgata 1, 6413 Molde", prov: { adresse: { sources: rec("Storgata 1,  6413 MOLDE") } } }), ["mismatch", "for_value"], "prov-05: dental key and shape");
      assertEq(await prov("address", { address: "Storgata 1, 6413 Molde", prov: { address: [{ source_url: site }] } }), ["mismatch", "not_for_value"], "prov-06: an entry without a value");
      assertEq(await prov("phone", { phone: "+47 400 11 222", prov: { phone: rec("40011222") } }, { candidate: "+47 913 45 678" }), ["match", "for_value"],
        "prov-08: about the stored value, also when a candidate is checked");
      assertEq(prompts.length, 0, "prov-07: no model call for phone/address");
    }

    // ── spec 1: the prompt ─────────────────────────────────────────────────
    {
      prompts = [];
      evidence = "";
      claim = "tre tannleger";
      const v = await judgeMod.judgeAboutAgainstPages({ about: "Tannklinikk i Askim.", pages: [{ url: "https://x.example/", text: "Askim" }] });
      assertEq([v.ok, v.ok && v.supported, v.ok && v.unsupportedClaims], [true, false, [claim]], "prompt-01: the judge's rejection is passed on as it is");
      const p = prompts[0]!;
      assertEq(["lokale matprodusenter", "Produsentens"].filter((x) => p.includes(x)), [], "prompt-02: no food-producer wording");
      assertEq(
        [
          "tannklinikker",
          '"økologisk" er ikke det samme som "naturlig"',
          '"tannlege" er ikke det samme som "spesialist"',
          "En påstand er IKKE støttet hvis den inneholder et konkret faktum som sidene ikke nevner i det hele tatt",
          "støtter ikke påstanden",
        ].filter((x) => !p.includes(x)),
        [], "prompt-03: the strict rules are still there",
      );
    }

    // ── pure helpers ───────────────────────────────────────────────────────
    const tier = (path: string, text = "") => ss.aboutSearchTier({ url: `https://k.no${path}`, text });
    for (const p of ["/hvemervi", "/omoss", "/om-oss-2", "/ansatte", "/team", "/folkene", "/våre-ansatte/", "/om-oss.html", "/vi-som-jobber-her", "/tannleger", "/om-tannklinikken"]) assertEq(tier(p), 0, `tier: ${p} first`);
    for (const p of ["/cookies", "/personvern", "/jobb", "/jobbe-hos-oss", "/kurs/bleking", "/ledige-stillinger", "/om-oss/personvern"]) assertEq(tier(p), 2, `tier: ${p} last`);
    for (const p of ["/behandlinger", "/ansatte/kari-vik", "/kontakt", "/ekskursjon"]) assertEq(tier(p), 1, `tier: ${p} in between`);
    assertEq(tier("/side-3", "Hvem er vi?"), 0, "tier: anchor text counts");
    assertEq(tier("/side-4", "Hvem jobber her?"), 0, "tier: a staff page is not a job page");
    const L = (path: string) => ({ url: `https://k.no${path}`, text: "" });
    const order = (paths: string[], claims: string[]) => ss.rankLinksByClaims(paths.map(L), claims).map((l) => new URL(l.url).pathname);
    assertEq(order(["/personvern", "/kurs", "/priser", "/hvemervi"], ["holder kurs i ysting"]), ["/hvemervi", "/kurs", "/priser", "/personvern"],
      "tier: a course page is not a side page when a claim is about courses");
    assertEq(order(["/personvern", "/kurs", "/priser"], ["arrangerer ystekurs"]), ["/kurs", "/priser", "/personvern"],
      "tier: also when the claim has the word in a compound");
    assertEq(order(["/priser", "/narkose"], ["tilbyr narkose"]), ["/narkose", "/priser"], "tier: a page a claim names comes first within its tier");
    assertEq(order(["/personvern", "/priser", "/omoss"], []), ["/omoss", "/priser", "/personvern"], "tier: also without a claim token");
    assertEq(ss.contactSearchTier(L("/jobb")), 0, "tier: the phone search still reads job pages first");
  } catch (err: any) {
    failed++;
    failures.push("unexpected error: " + String(err?.stack || err));
    if (opts.log) console.log(failures[failures.length - 1]);
  } finally {
    (globalThis as any).fetch = prevFetch;
    initMod.__setDbForTesting(prevDb as any);
    if (prevAdminKey === undefined) delete process.env.ADMIN_KEY;
    else process.env.ADMIN_KEY = prevAdminKey;
    if (prevApiKey === undefined) delete process.env.ANTHROPIC_API_KEY;
    else process.env.ANTHROPIC_API_KEY = prevApiKey;
    judgeMod.__clearAboutJudgeCacheForTesting();
    delete require.cache[require.resolve("./admin-field-spot-check")];
  }
  return { passed, failed, failures };
}

if (require.main === module) {
  runAdminFieldSpotCheckPagesAndProvenanceTests({ log: true }).then((s) => {
    console.log(`\n${s.passed} passed, ${s.failed} failed`);
    process.exit(s.failed > 0 ? 1 : 0);
  });
}
