/**
 * admin-field-spot-check-judge-text.test.ts — A2A dev-request
 * 2026-12-26-dental-stikkprove-dommer-del-2, part 1: which page text the
 * `about` judge is handed (src/services/about-spot-check-pages.ts), and which
 * of the claims it rejects count.
 *
 *   AK1  thirteen pages that are mostly menu, facts far down on a long front
 *        page: every fact reaches the judge within its two looks;
 *   AK2  a rejected head count the stored text does not give is no `mismatch`
 *        on its own, and never a `match`;
 *   AK3  negative control: invented and swapped claims still give `mismatch`,
 *        one by one, also when the judge uses none of the text's own words.
 *
 * The clinic, its people and its pages are invented; only the shape of the
 * site (page count, lengths, where the facts stand) is taken from the
 * measurement in the dev-request. The model is stubbed as a literal reader: it
 * rejects a claim exactly when the claim's evidence is not in the page text of
 * the prompt it was sent, and names the page the first claim's evidence stands
 * on. What the real model answers is measured in prod.
 * No network: globalThis.fetch serves the pages and api.anthropic.com.
 * Wired into tests/test.ts. Standalone:
 *   npx tsx src/routes/admin-field-spot-check-judge-text.test.ts
 */

import Database from "better-sqlite3";
import * as initMod from "../database/init";
import * as pagesMod from "../services/about-spot-check-pages";
import { ABOUT_JUDGE_TOTAL_PAGE_CHARS, allotPageBudgets, judgePageTextFromHtml } from "../services/about-spot-check-judge";

export interface TestSummary {
  passed: number;
  failed: number;
  failures: string[];
}

// ── an invented clinic site ─────────────────────────────────────────────────

const SITE = "https://lindevik-tannhelse.example/";
/** A site that is one page, longer than all the judge's first look can read. */
const LONG_SITE = "https://en-lang-side.example/";

/** Prose without any word a claim below is about, different in every paragraph
 *  (so nothing but the menu and the footer is shared between pages). */
function prose(page: string, chars: number): string {
  let out = "";
  for (let i = 1; out.length < chars; i++) {
    out += `<p>Avsnitt ${i} om ${page}: vi forklarer hva som skjer underveis, og du kan stille spørsmål når som helst i samtalen.</p>\n`;
  }
  return out;
}
const visibleLength = (html: string): number => judgePageTextFromHtml(html).length;
/** Prose that brings `before` to `at` visible characters. */
function padTo(before: string, page: string, at: number): string {
  let text = before;
  for (let i = 1; visibleLength(text) < at - 130; i++) {
    text += `<p>Avsnitt ${i} om ${page}: vi forklarer hva som skjer underveis, og du kan stille spørsmål når som helst i samtalen.</p>\n`;
  }
  return text;
}

const SUBPAGES = [
  // Four the walk follows from the front page, and eight for the further search.
  "om-oss", "kontakt", "personvern", "salgsvilkar", "behandlinger", "priser", "akutt", "bleking", "tannrens", "kroner", "nyheter", "finn-fram",
];
const MENU =
  "<nav><ul>" +
  SUBPAGES.map((p) => `<li><a href="/${p}">${p}</a></li>`).join("") +
  Array.from({ length: 45 }, (_, i) => `<li>Menyvalg ${i + 1}: les mer om dette temaet</li>`).join("") +
  "</ul></nav>";
const FOOTER = "<footer><p>Lindevik Tannhelse</p><p>Telefon 00 00 00 00</p><p>Bestill time på nett</p><p>Følg oss</p><p>Alle rettigheter forbeholdt</p></footer>";
const page = (body: string): string => `<html><body>${MENU}<main>${body}</main>${FOOTER}</body></html>`;

/** The facts of the site and the page they stand on, each once. */
const FACTS = {
  place: "Du finner oss på Lilleåsen, rett ved torget.",
  hours: "Lørdager holder vi åpent fra ti til to.",
  acute: "Har du akutte smerter, får du time innen 24 timer.",
  instalments: "Du kan velge delbetaling når behandlingen er dyr.",
  parking: "Pasientene våre har gratis gjesteparkering i bakgården.",
};

function buildSite(): Record<string, string> {
  const pages: Record<string, string> = {};
  // The front page: ~13 700 characters, the place at ~5 700 and the Saturday
  // hours at ~12 900, as measured.
  let root = `<html><body>${MENU}<main><h1>Velkommen til oss</h1>`;
  root = padTo(root, "forsiden", 5_700) + `<p>${FACTS.place}</p>`;
  root = padTo(root, "resten av forsiden", 12_900) + `<p>${FACTS.hours}</p>`;
  pages[SITE] = `${padTo(root, "slutten av forsiden", 13_600)}</main>${FOOTER}</body></html>`;
  for (const p of SUBPAGES) pages[SITE + p] = page(`<h1>${p}</h1>${prose(p, 1_500)}`);
  pages[`${SITE}akutt`] = page(`<h1>akutt</h1><p>${FACTS.acute}</p>${prose("akutt", 1_500)}`);
  pages[`${SITE}priser`] = page(`<h1>priser</h1>${prose("priser", 2_600)}<p>${FACTS.instalments}</p>`);
  pages[`${SITE}finn-fram`] = page(`<h1>finn fram</h1>${prose("veien hit", 2_600)}<p>${FACTS.parking}</p>`);
  pages[LONG_SITE] = `<html><body>${prose("den lange siden", 34_000)}<p>${FACTS.parking}</p>${prose("slutten", 3_000)}</body></html>`;
  return pages;
}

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

export async function runAdminFieldSpotCheckJudgeTextTests(opts: { log?: boolean } = {}): Promise<TestSummary> {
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
  process.env.ADMIN_KEY = "judge-text-test-key";
  process.env.ANTHROPIC_API_KEY = "test-anthropic-key";

  const judgeMod = require("../services/about-spot-check-judge") as typeof import("../services/about-spot-check-judge");
  const site = buildSite();
  /** The page text of each prompt sent, in order. */
  let looks: string[] = [];
  /** What the stubbed model checks: [the claim as it words it, its evidence].
   *  null = nothing on any page can support it. */
  let claims: Array<[string, string | null]> = [];

  const db = new Database(":memory:");
  try {
    initMod.__setDbForTesting(db as any);
    initMod.__initSchemaForTesting(db as any);
    for (const [id, url] of [["jt-1", SITE], ["jt-2", LONG_SITE]] as const) {
      db.prepare(
        `INSERT INTO agents (id, name, description, provider, contact_email, url, role, api_key, claimed_at)
         VALUES (?, 'Lindevik Tannhelse', 't', 't', 'x@example.com', ?, 'producer', ?, NULL)`,
      ).run(id, url, `key-${id}`);
      db.prepare(
        `INSERT INTO agent_knowledge (agent_id, website, about, verification_status, curated_fields, field_provenance)
         VALUES (?, ?, 'Tannklinikk.', 'verified', '{}', '{}')`,
      ).run(id, url);
    }

    (globalThis as any).fetch = (async (url: string | URL | Request, init?: any) => {
      const u = String(url);
      if (u.includes("api.anthropic.com")) {
        const prompt = String(JSON.parse(String(init?.body)).messages[0].content);
        const read = prompt.slice(prompt.indexOf("\nSidetekst:\n"), prompt.lastIndexOf("</side>"));
        looks.push(read);
        const rejected = claims.filter(([, evidence]) => evidence === null || !read.includes(evidence)).map(([c]) => c);
        const text = JSON.stringify(
          rejected.length === 0
            ? { verdict: "SUPPORTED", unsupported_claims: [], best_page: 1 + read.split("</side>").findIndex((p) => p.includes(claims[0]![1]!)), reason: "ok" }
            : { verdict: "NOT_SUPPORTED", unsupported_claims: rejected, best_page: null, reason: "ikke funnet" },
        );
        return response(200, JSON.stringify({ content: [{ type: "text", text }] }), "application/json");
      }
      return site[u] ? response(200, site[u]!) : response(404, "<html><body>Not found</body></html>");
    }) as unknown as typeof fetch;

    delete require.cache[require.resolve("./admin-field-spot-check")];
    const router = (require("./admin-field-spot-check") as any).default;
    /** POST /admin/field-spot-check for this about text. */
    const check = async (about: string, judged: typeof claims, agent_id = "jt-1") => {
      claims = judged;
      looks = [];
      judgeMod.__clearAboutJudgeCacheForTesting();
      return (await callRoute(router, { "x-admin-key": "judge-text-test-key" }, { agent_id, field_name: "about", candidate: about })).body;
    };

    // ── AK1 ────────────────────────────────────────────────────────────────
    {
      const clinicPages = Object.entries(site).filter(([url]) => url.startsWith(SITE)).map(([, html]) => html);
      const rootText = judgePageTextFromHtml(site[SITE]!);
      const at = (s: string): number => Math.round(rootText.indexOf(s) / 500) * 500;
      assertEq([clinicPages.length, at("Lilleåsen"), at("Lørdager"), Math.round(rootText.length / 500) * 500], [13, 5_500, 13_000, 13_500],
        "ak1-01: the site has the measured shape", String(rootText.length));
      // The text as it was built before: equal shares of 24 000 characters.
      const texts = clinicPages.map(judgePageTextFromHtml);
      const caps = allotPageBudgets(texts.map((t) => t.length), ABOUT_JUDGE_TOTAL_PAGE_CHARS);
      const before = texts.map((t, i) => t.slice(0, caps[i])).join("\n");
      assertEq([FACTS.place, FACTS.hours, FACTS.instalments, FACTS.parking].filter((f) => before.includes(f)), [],
        "ak1-02: before, these facts were outside what the judge got (the pages show the fault)");

      const facts: typeof claims = [
        ["holder til på Lilleåsen", FACTS.place],
        ["lørdagsåpent", FACTS.hours],
        ["akuttime innen 24 timer", FACTS.acute],
        ["mulighet for delbetaling", FACTS.instalments],
        ["gratis gjesteparkering", FACTS.parking],
      ];
      const b = await check(
        "Tannklinikken holder til på Lilleåsen og er lørdagsåpen. Den gir akuttime innen 24 timer, har gratis gjesteparkering for besøkende og gir mulighet for delbetaling.",
        facts,
      );
      const all = looks[looks.length - 1] ?? "";
      assertEq(facts.filter(([, e]) => !all.includes(e!)).map(([c]) => c), [], "ak1-03: all five facts are in the text the judge gets", b.reason);
      assertEq([b.status, b.judge, b.unsupported_claims, looks.length], ["match", "llm", [], 2], "ak1-04: match, in two looks", b.reason);
      assertEq(facts.every(([, e]) => !looks[0]!.includes(e!)), false, "ak1-05: the first look already has some of them");
      assertEq((looks[0]!.match(/Menyvalg 30:/g) ?? []).length, 1, "ak1-06: the menu is read once, not once per page");

      // The match is reported on the page the model named, in both looks.
      const byPage: Array<[string, string, string, string]> = [
        ["gratis gjesteparkering", FACTS.parking, `${SITE}finn-fram`, "other"],
        ["mulighet for delbetaling", FACTS.instalments, `${SITE}priser`, "other"],
      ];
      for (const [claim, , url, kind] of byPage) {
        // Both claims, so both pages are further pages of the second look.
        const both = byPage.map(([c, f]) => [c, f] as [string, string]).sort((x) => (x[0] === claim ? -1 : 1));
        const r = await check("Hos oss får du gratis gjesteparkering ved klinikken, og det er mulighet for delbetaling når du trenger mye behandling.", both);
        assertEq([r.status, r.checked_url, r.matched_page_kind, looks.length], ["match", url, kind, 2], `ak1: "${claim}" is reported on its own page`, r.reason);
      }
      const f = await check("Får du akutte smerter i helgen, setter klinikken av tid til deg innen et døgn eller 24 timer.", [["akuttime innen 24 timer", FACTS.acute]]);
      assertEq([f.status, f.checked_url, f.judge], ["match", `${SITE}akutt`, "llm"], "ak1: … also a page only the further search reads", f.reason);
      const r1 = await check("Klinikken forteller i avsnitt 3 om kontakt at pasienten bestemmer tempoet hele veien.", [["om kontakt", "Avsnitt 3 om kontakt:"]]);
      assertEq([r1.status, r1.checked_url, looks.length], ["match", `${SITE}kontakt`, 1], "ak1: … and a page of the first look", r1.reason);
    }

    // The place a claim is about, far down on one long page: the first look has
    // no room for it, and the second look is longer than the first may be.
    {
      const about = "Hos oss parkerer du uten å betale: gratis gjesteparkering for alle som skal til tannlegen.";
      const b = await check(about, [["gratis gjesteparkering", FACTS.parking]], "jt-2");
      assertEq([b.status, b.judge, looks.length, looks[0]!.includes(FACTS.parking), looks[1]?.includes(FACTS.parking)], ["match", "llm", 2, false, true],
        "ak1-07: an unread place on the page itself reaches the second look", b.reason);
      assertEq([looks[1]?.startsWith(looks[0]!.trimEnd()), (looks[1]?.length ?? 0) > looks[0]!.length], [true, true], "ak1-08: nothing the first look read is dropped for it");
      assertEq([b.checked_url, b.matched_page_kind], [LONG_SITE, "root"], "ak1-09: the match is reported on that page");
      const n = await check(about.replace("gratis", "bevoktet"), [["bevoktet gjesteparkering", null]], "jt-2");
      assertEq([n.status, n.unsupported_claims], ["mismatch", ["bevoktet gjesteparkering"]], "ak1-10: with the place read and the claim still wrong, a mismatch");
    }

    // ── AK3: each text alone, the same site ────────────────────────────────
    const invented: Array<[string, string, string]> = [
      // [what it is, the stored text, the claim as the judge words it]
      ["another place", "Tannklinikken holder til på Solvangen, rett ved torget.", "ligger på Solvangen"],
      ["another weekday", "Klinikken holder åpent på søndager for alle pasienter.", "søndagsåpent"],
      ["another number of hours", "Ved tannverk rykker klinikken ut til deg i løpet av 6 timer, også i helgen.", "utrykning innen 6 timer"],
      ["an invented founding year", "Klinikken ble etablert i 1987 og har holdt til her siden.", "grunnlagt i 1987"],
      ["an invented person", "Klinikken drives av tannlege Peder Ås, som bor i nabolaget.", "Peder Ås er tannlegen"],
      ["an invented specialty", "Klinikken har egen spesialist i kjeveortopedi.", "kjeveortoped"],
      ["an invented agreement", "Klinikken har driftsavtale med fylkeskommunen.", "avtale med fylket"],
      ["an invented award", "Klinikken ble kåret til årets tannklinikk i Norden.", "prisvinner i Norden"],
      ["a number word, the judge writes digits", "Hos oss jobber åtte tannleger.", "8 tannleger"],
      ["nynorsk, the judge writes bokmål", "Klinikken har eigen barnetannlege med røynsle frå sjukehus.", "erfaring fra sykehus som barnetannlege"],
      ["a product the site does not name", "Klinikken bruker laser i all tannbehandling.", "laserbehandling"],
      ["a swapped detail", "Gjesteparkeringen koster femti kroner timen.", "betalt gjesteparkering"],
      // The judge uses none of the text's own words.
      ["an award in other words", "Klinikken ble kåret til årets beste i fjor.", "prisvinnende"],
      ["nynorsk weekday", "Klinikken har ope kvar laurdag heile året.", "åpent på lørdager"],
      ["a number word above twelve", "Klinikken har seksten på jobb hver dag.", "16 medarbeidere"],
      ["a number with a space", "Klinikken har behandlet over 1 500 mennesker i år.", "1500 pasienter"],
      ["milk in nynorsk", "Garden driv med mjølkeproduksjon.", "melkeproduksjon"],
      ["an award on a product", "Gården lager prisbelønte oster.", "prisvinnende"],
      ["another word for the product", "Vi selger egg rett fra gården.", "eggproduksjon"],
      ["a wrong head count", "Klinikken har åtte tannleger.", "to tannleger"],
      ["staff the text does name", "Klinikken har egen tannpleier og god plass.", "én tannpleier på laget"],
    ];
    for (const [what, about, claim] of invented) {
      const n = await check(about, [[claim, null]]);
      assertEq([n.status, n.judge, n.unsupported_claims], ["mismatch", "llm", [claim]], `ak3: ${what} is a mismatch`, n.reason);
    }

    // ── AK2 ────────────────────────────────────────────────────────────────
    {
      const about = "Klinikken legger vekt på trygghet og god tid til hver enkelt pasient, og hjelper deg som gruer deg.";
      const a = await check(about, [["to tannleger", null], ["3 sekretærer", null]]);
      assertEq([a.status, a.judge, a.unsupported_claims], ["unverifiable", "llm", []],
        "ak2-01: only head counts the stored text does not give -> unverifiable, not mismatch and not match", a.reason);
      assertEq(['"to tannleger"', '"3 sekretærer"', "not counted"].filter((s) => !String(a.reason).includes(s)), [],
        "ak2-02: the reason says which claims were not counted", a.reason);
      assertEq(a.mismatch_kind, null, "ak2-03: no mismatch_kind without a mismatch");

      const one = await check(about, [["en tannpleier", null], ["fem tannhelsesekretærer", null]]);
      assertEq([one.status, one.unsupported_claims], ["unverifiable", []], "ak2-06: \"en\" is a number too (Askim, 2026-12-31)", one.reason);

      const m = await check(`${about} Klinikken ble etablert i 1987.`, [["to tannleger", null], ["etablert i 1987", null]]);
      assertEq([m.status, m.unsupported_claims], ["mismatch", ["etablert i 1987"]], "ak2-04: one real finding beside it is still a mismatch, and only that one is listed", m.reason);

      // The second look finds the text's own claim and rejects only a made-up one.
      const s = await check("Klinikken har mulighet for delbetaling når behandlingen er stor, og tar seg god tid til hver enkelt pasient.",
        [["mulighet for delbetaling", FACTS.instalments], ["fire sekretærer", null]]);
      assertEq([s.status, s.unsupported_claims, looks.length], ["unverifiable", [], 2], "ak2-05: also after the second look", s.reason);
    }

    // ── isInventedHeadCount: this narrow, nothing else ─────────────────────
    {
      const invented = pagesMod.isInventedHeadCount;
      // As measured: the stored text names treatments and the fear of dentists.
      const about = "Tannhelsesenteret tilbyr kirurgi og tannregulering, og har lystgass for den som har tannlegeskrekk.";
      for (const claim of ["Teamet består av tre tannleger", "fem tannhelsesekretærer", "3 tannleger og 5 sekretærer", "16 ansatte", "antall ansatte",
        "en tannpleier", "Én tannpleier", "teamet har en tannpleier og ei sekretær"])
        assertEq(invented(claim, about), true, `head-count: "${claim}" is not in a text without a word about who works there`);
      for (const [claim, text] of [
        ["tre tannleger", "Hos oss møter du tannlegene våre."],
        ["tre tannleger", "Hos oss jobber tre stykker."],
        ["13 ansatte", "Vi er tretten i alt."],
        ["to ansatte", "Klinikken drives av et ektepar."],
        ["tre tannleger", "Et erfarent team tar imot deg."],
        ["to sekretærer", "Søskenparet Vik driver klinikken."],
        ["to ansatte", "Gården drives av et ungt bondepar."],
        ["25 ansatte", "Gården sysselsetter tjuefem."],
        ["21 ansatte", "Gården sysselsetter tjueen."],
        ["to eiere", "Gården drives av far og sønn."],
        ["1 tannlege", "Kari Vik driver klinikken alene."],
        ["tannleger", about], // no number
        ["tannpleier", about],
        ["en tannlege", about], // "tannlegeskrekk": not sure enough
        ["en tannpleier", "Tannpleierteamet vårt tar seg god tid."],
        ["en tannpleier", "Klinikken har egen tannpleier."],
        ["en tannpleier og sekretær", about], // "sekretær" is no count
        ["en eier", "Gården eies av Kari Vik og ligger ved fjorden."],
        ["en leder", "Klinikken ledes av Kari Vik."],
        ["en tannlege", "Klinikken drives av Kari Vik."],
        ["en spesialist", "Klinikken er spesialisert innen rotfylling."],
        ["en tanntekniker", "Klinikken har eget tannteknisk laboratorium."],
        ["en lege", "Doktor Vik tar imot deg."],
        ["1 eier", "Gården eies av Kari Vik og ligger ved fjorden."],
        ["1 tannlege", about],
        ["en av tannpleierne", about],
        ["en erfaren tannpleier", about],
        ["tre behandlingsrom", about], // not people
        ["tre tannleger med spesialisering i kirurgi", about], // says more than a count
        ["tre tannleger fra Molde", about],
        ["Ola Vik er tannlege", about],
        ["grunnlagt i 1987", about],
        ["", about],
      ] as const) assertEq(invented(claim, text), false, `head-count: "${claim}" counts against "${text.slice(0, 40)}"`);
    }

    // ── image texts ────────────────────────────────────────────────────────
    {
      const lines = pagesMod.spotCheckPageLines;
      assertEq(lines('<p>Vi bruker</p><img src="a.png" alt="Fjordimplant &amp; co"><p>hver dag</p>'), ["Vi bruker", "[bilde: Fjordimplant & co]", "hver dag"].filter(Boolean),
        "alt-01: the image text stands where the image stands");
      assertEq(lines('<p><img alt="Logo"></p><p>A</p><p><img alt="Logo"></p>'), ["[bilde: Logo]", "A"], "alt-02: the same image text once per page");
      assertEq(lines("<p>A<img alt='1 > 0' src=x>B</p>"), ["A [bilde: 1 0] B"], "alt-03: a > inside the quotes does not end the tag");
      assertEq(lines('<script>var s = "<img alt=\'Skjult\'>";</script><!-- <img alt="Kommentar"> --><p>A</p>'), ["A"], "alt-04: images in scripts and comments are not read");
      assertEq(lines('<p>A<img alt="x] [Lenger ned på samme side:"> B</p>'), ["A [bilde: x Lenger ned på samme side:] B"], "alt-05: an image text cannot write our own marks");
      assertEq(lines('<p>A <img alt=""> <img alt="…"> <img src="alt=b"> B</p>'), ["A B"], "alt-06: empty image texts leave nothing");
      assertEq(lines('<p>A</p><img alt="aldri lukket><p>B</p>').join(" ").includes("B"), true, "alt-07: a tag whose quote never closes does not swallow the page");
    }

    // A stray quote opens nothing: before, the page was read on from inside the script.
    {
      const text = (img: string): string =>
        pagesMod.spotCheckPageText(`<p>Først</p>${img}<p>Vi har egen heis.</p><script>var c = "<div id='cb'><p>Vi bruker cookies</p></div>";</script><p>Sist</p>`);
      for (const img of [
        '<img src="logo.png" alt="Vår logo"">', '<img src="logo.png"" alt="Vår logo">', "<img src='logo.png'' alt='Vår logo'>", '<img " src="logo.png" alt="Vår logo">',
        '<img src = "logo.png" alt = "Vår logo" />', "<img src=logo.png alt='Vår logo'>",
      ]) assertEq(text(img), "Først [bilde: Vår logo] Vi har egen heis. Sist", `alt-08: ${img}`);
      assertEq(text('<img src="logo.png alt=">'), "Først Vi har egen heis. Sist", "alt-09: a quote that swallows the alt text costs only the alt text");
      assertEq(pagesMod.spotCheckPageText('<img src="a.png" alt="Logo"">Skilt: 10" bredt, > 5 cm<p>Sist</p>'), '[bilde: Logo] Skilt: 10" bredt, > 5 cm Sist', "alt-11: … also with a quote mark in the text after it");
      assertEq(pagesMod.spotCheckPageText('<script>var n = s.split("<img ").length;</script><p>Vi har egen heis.</p><script>x();</script><p>Sist</p>'), "Vi har egen heis. Sist", "alt-12: an image tag begun in a script does not take the script's end with it");
      const t0 = Date.now();
      pagesMod.spotCheckPageText("[bilde: ".repeat(50_000));
      assertEq(Date.now() - t0 < 5_000, true, "alt-10: a page full of our own mark takes no time");
    }

    // ── text the pages repeat ──────────────────────────────────────────────
    {
      const drop = pagesMod.dropRepeatedText;
      const menu = ["Hjem", "Priser", "Om oss", "Kontakt", "Bestill time", "Akutt", "Ansatte", "Personvern"];
      assertEq(drop([[...menu, "Tekst A"], [...menu, "Tekst B"], ["Tekst C"]]),
        [`${menu.join(" ")} Tekst A`, "[…] Akutt Ansatte Personvern Tekst B", "Tekst C"], "drop-01: the first copy stays, a later one leaves a mark and its last lines");
      assertEq(drop([[...menu, "Tekst A"], [...menu, "Tekst B"]], [1, 0]), ["[…] Akutt Ansatte Personvern Tekst A", `${menu.join(" ")} Tekst B`], "drop-02: the page first in order keeps it");
      const seven = menu.slice(1);
      assertEq(drop([[...seven, "A"], [...seven, "B"]]), [`${seven.join(" ")} A`, `${seven.join(" ")} B`], "drop-03: a shorter run is left alone");
      assertEq(drop([[...menu, "A", ...menu], ["B"], ["C"]])[0], [...menu, "A", ...menu].join(" "), "drop-04: a run repeated on ONE page is left alone");
      assertEq(drop([[...menu, "A"], [...menu, "B"], ["C"], ["D"], ["E"]]).slice(0, 2), [`${menu.join(" ")} A`, `${menu.join(" ")} B`], "drop-05: … and on fewer than half of the pages");
      const long = "Meny uten blokker ".repeat(12).trim();
      assertEq(drop([[long, "A"], [long, "B"]]), [`${long} A`, "[…] B"], "drop-06: a menu that is one long line");
      const line = long.slice(0, 199).replace(/ $/, "x");
      assertEq([line.length, ...drop([[line, "A"], [line, "B"]])], [199, `${line} A`, `${line} B`], "drop-07: a shorter line is left alone");

      // Presentations that two pages share stay beside the names they belong to.
      const bio = {
        kari: "Hun er spesialist i kjeveortopedi og har arbeidet med tannregulering for barn og unge i flere store og små byer i Norge gjennom mange år.",
        ola: "Han er allmenntannlege og har arbeidet med fyllinger, kroner og broer i flere store og små byer i Norge gjennom mange år som tannlege.",
      };
      const filler = prose("klinikken", 13_000);
      const staff = [
        { url: "a", html: `<h2>Kari Vik</h2><p>${bio.kari}</p><p>Les mer om Kari</p><h2>Ola Berg</h2><p>${bio.ola}</p><p>Les mer om Ola</p>${filler}` },
        { url: "b", html: `<h2>Kari Vik</h2><p>Telefon</p><p>${bio.kari}</p><p>E-post</p><h2>Ola Berg</h2><p>Telefon</p><p>${bio.ola}</p>${prose("de ansatte", 13_000)}` },
      ];
      const read = pagesMod.firstLookText(staff).pages.map((p) => p.text);
      assertEq([read[0]!.includes(`Kari Vik ${bio.kari}`), read[0]!.includes(`Ola Berg ${bio.ola}`), read[1]!.includes(`Kari Vik Telefon ${bio.kari}`), read[1]!.includes(`Ola Berg Telefon ${bio.ola}`)],
        [true, true, true, true], "drop-08: what is said about a person stays beside the name");

      // The page's own list of treatments, also when the menu has the same ones.
      const treatments = ["Undersøkelse", "Fyllinger", "Kroner og broer", "Implantater", "Rotfylling", "Bleking", "Proteser", "Tannrens"];
      const list = "Dette tilbyr vi på klinikken " + treatments.join(" ");
      const own = drop([["Hjem", ...treatments, "Kontakt", "Velkommen", "Dette tilbyr vi på klinikken", ...treatments, "Slutt"], ["Hjem", ...treatments, "Kontakt", "Om oss"], ["Hjem", ...treatments, "Kontakt", "Priser"]], [2, 1, 0]);
      assertEq([own[0]!.endsWith(`Velkommen ${list} Slutt`), own[1], own[2]], [true, "[…] Proteser Tannrens Kontakt Om oss", `Hjem ${treatments.join(" ")} Kontakt Priser`],
        "drop-10: a list in the page's own text stays, also when the menu holds the same", own[0]);
      const contact = ["Storgata 1", "1830 Lindevik", "Telefon 00 00 00 00", "Mandag 8-20", "Tirsdag 8-16", "Onsdag 8-16", "Torsdag 8-16", "Fredag 8-15"];
      const three = ["om", "kontakt", "priser"].map((u) => ({
        url: u, html: `${u === "kontakt" ? contact.map((c) => `<p>${c}</p>`).join("") : ""}${prose(u, 12_000)}${contact.map((c) => `<p>${c}</p>`).join("")}`,
      }));
      assertEq(pagesMod.firstLookText(three).pages[1]!.text.startsWith(contact.join(" ")), true, "drop-11: the contact page keeps the address and hours the other pages have in their footer");
      // Lines 2-9 stand on page a, line 10 on page b, but 3-10 together only on c.
      const nums = Array.from({ length: 10 }, (_, i) => `linje ${i + 1}`);
      assertEq(drop([nums.slice(0, 9), nums.slice(1), nums.slice(2)])[2], nums.slice(2).join(" "), "drop-12: a run is taken out only when it stands whole somewhere");
      const sized = [{ url: "long", html: `<ul>${menu.map((m) => `<li>${m}</li>`).join("")}</ul>${prose("lang", 30_000)}` }, { url: "short", html: `<ul>${menu.map((m) => `<li>${m}</li>`).join("")}</ul>${prose("kort", 1_000)}` }];
      assertEq(pagesMod.firstLookText(sized).pages.map((p) => p.text.startsWith(menu.join(" "))), [false, true], "drop-13: the shortest page keeps the menu and footer");

      const small = [{ url: "a", html: page("<p>A</p>") }, { url: "b", html: page("<p>B</p>") }];
      assertEq(pagesMod.firstLookText(small).pages.map((p) => p.text), small.map((p) => pagesMod.spotCheckPageText(p.html)), "drop-09: nothing is taken out when every page fits");
    }

    // ── the two looks ──────────────────────────────────────────────────────
    {
      const input = Object.entries(site).filter(([url]) => url.startsWith(SITE)).map(([url, html]) => ({ url, html }));
      const first = pagesMod.firstLookText(input);
      const size = (ps: Array<{ text: string }>): number => ps.reduce((n, p) => n + p.text.length, 0);
      assertEq([first.pages.length, size(first.pages) <= ABOUT_JUDGE_TOTAL_PAGE_CHARS, first.unsent.length], [13, true, 13], "look-01: one entry per page, within the limit");
      assertEq(first.pages.map((p) => p.url), input.map((p) => p.url), "look-02: the pages keep their order (best_page)");
      assertEq((first.pages.map((p) => p.text).join(" ").match(/Menyvalg 30:/g) ?? []).length, 1, "look-03: the menu once");

      const extra = [{ url: `${SITE}ekstra`, html: page(prose("ekstra", 40_000) + "<p>Vi har egen heis.</p>") }];
      const second = pagesMod.secondLookText(first, ["åpent på lørdager", "egen heis"], extra);
      assertEq(first.pages.every((p, i) => second.pages[i]!.text.startsWith(p.text)), true, "look-04: the second look keeps everything the first had");
      assertEq(second.pages.map((p) => p.text).join(" ").includes(FACTS.hours), true, "look-05: … plus the unread place a claim is about");
      const added = second.pages[13]!.text;
      assertEq([added.includes("Vi har egen heis."), added.length <= pagesMod.SECOND_LOOK_NEW_PAGE_CHARS + pagesMod.SECOND_LOOK_EXCERPT_CHARS], [true, true], "look-06: a further long page gives its start and the place a claim is about", String(added.length));
      assertEq([second.maxPageChars, second.excerpts], [size(second.pages), 1], "look-07: the judge's limit is the length of it all");
      assertEq(size(second.pages) - size(first.pages) <= 2 * pagesMod.SECOND_LOOK_EXCERPT_CHARS + pagesMod.SECOND_LOOK_NEW_PAGE_CHARS, true, "look-08: what is added is bounded");
      assertEq(pagesMod.secondLookText(first, ["romferge"], []).excerpts, 0, "look-09: nothing is added for words that stand nowhere");

      // Many further pages: none is read less than when all pages shared 24 000
      // characters. The fact stands behind the menu, at about character 2 600.
      const walked = [12_000, 8_000, 6_000].map((n, i) => ({ url: `w${i}`, html: `<p>${prose(`side ${i}`, n)}</p>` }));
      for (const n of [4, 5, 6, 8]) {
        const more = Array.from({ length: n }, (_, i) => ({ url: `n${i}`, html: page(`<h1>Side ${i}</h1><p>På rom ${i} har vi egen heis.</p>${prose(`nummer ${i}`, 4_000)}`) }));
        const all = pagesMod.secondLookText(pagesMod.firstLookText(walked), ["egen heis"], more);
        const lengths = [...walked, ...more].map((p) => judgePageTextFromHtml(p.html).length);
        const caps = allotPageBudgets(lengths, ABOUT_JUDGE_TOTAL_PAGE_CHARS).slice(walked.length);
        const text = all.pages.slice(walked.length).map((p) => p.text);
        assertEq([text.every((t, i) => t.includes(`På rom ${i} har vi egen heis.`)), text.filter((t, i) => t.length < Math.min(caps[i]!, 4_000)).length], [true, 0],
          `look-10: ${n} further pages, the fact on each is read`, JSON.stringify(text.map((t) => t.length)));
      }
    }
    {
      // The window starts 250 characters before the claim's word: inside "2020".
      const [x] = pagesMod.claimExcerpts([`siden 2020 ${"a".repeat(247)} heis ${"b".repeat(338)} 1987 slutt`], ["heis"], 6_000);
      assertEq([x!.includes("heis"), /\b(?:0|20|020|1|19|198)\b/.test(x!)], [true, false], "excerpt-01: whole words and numbers only", x);
      const [y] = pagesMod.claimExcerpts([`fra 30 000 ${"a".repeat(245)} heis ${"b".repeat(341)} 40 000 slutt`], ["heis"], 6_000);
      assertEq([y!.includes("heis"), /(?:^|[^\d ] ?)000\b|\b40(?! 000)/.test(y!)], [true, false], "excerpt-03: … also numbers with a space in them", y);
      // The limit falls on the space inside "30 000".
      const [z] = pagesMod.claimExcerpts([" er spesialist i kjeveortopedi."], ["kjeveortopedi"], 6_000);
      assertEq(z, " er spesialist i kjeveortopedi.", "excerpt-04: text from the very cut just reads on, without a mark");
      const cut = pagesMod.firstLookText([{ url: "a", html: `${"ord ".repeat(5_998)}siden 30 000 kroner` }]);
      assertEq([cut.pages[0]!.text.endsWith("ord siden"), cut.unsent[0]!.trim()], [true, "30 000 kroner"], "cut-01: a page is cut between words, never inside a number");
      const word = pagesMod.firstLookText([{ url: "a", html: `${"ord ".repeat(5_998)}siden kjeveortopedi kommer` }]);
      assertEq([word.pages[0]!.text.endsWith("ord siden"), word.unsent[0]!.trim()], [true, "kjeveortopedi kommer"], "cut-02: … nor inside a word");
      const many = Array.from({ length: 30 }, (_, i) => `sted${String(i).padStart(2, "0")}`);
      const texts = many.map((m) => `${"fyll ".repeat(200)}${m} ${"fyll ".repeat(200)}`);
      const out = pagesMod.claimExcerpts(texts, many, 3_000);
      assertEq([out.join("").length <= 3_000, out.filter(Boolean).length > 1], [true, true], "excerpt-02: one limit for all pages together", String(out.join("").length));
    }

    // ── the write gate's judge call is unchanged ───────────────────────────
    {
      claims = [["x", null]];
      looks = [];
      const long = [{ url: SITE, text: `${"ord ".repeat(9_000)}SLUTT` }];
      await judgeMod.judgeAboutAgainstPages({ about: "Tekst.", pages: long });
      await judgeMod.judgeAboutAgainstPages({ about: "Tekst.", pages: long, maxPageChars: 40_000 });
      assertEq(looks.map((l) => [l.includes("SLUTT"), l.length < ABOUT_JUDGE_TOTAL_PAGE_CHARS + 200]), [[false, true], [true, false]],
        "gate-01: without maxPageChars the page text is cut at 24 000 characters as before");
    }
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
  runAdminFieldSpotCheckJudgeTextTests({ log: true }).then((s) => {
    console.log(`\n${s.passed} passed, ${s.failed} failed`);
    process.exit(s.failed > 0 ? 1 : 0);
  });
}
