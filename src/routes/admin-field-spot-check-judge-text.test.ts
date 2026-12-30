/**
 * admin-field-spot-check-judge-text.test.ts — A2A dev-request
 * 2026-12-26-dental-stikkprove-dommer-del-2, part 1: which page text the
 * `about` judge is handed (src/services/about-spot-check-pages.ts), and which
 * of the claims it rejects count.
 *
 *   AK1  thirteen pages that are mostly menu, facts far down on a long front
 *        page: every fact reaches the judge within its two looks;
 *   AK2  a rejected claim the stored text does not make gives no `mismatch`
 *        on its own, and never a `match`;
 *   AK3  negative control: invented and swapped claims still give `mismatch`,
 *        one by one, also when the judge words them differently.
 *
 * The clinic, its people and its pages are invented; only the shape of the
 * site (page count, lengths, where the facts stand) is taken from the
 * measurement in the dev-request. The model is stubbed as a literal reader: it
 * rejects a claim exactly when the claim's evidence is not in the page text of
 * the prompt it was sent. What the real model answers is measured in prod.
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
            ? { verdict: "SUPPORTED", unsupported_claims: [], best_page: 1, reason: "ok" }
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
      assertEq((all.match(/Menyvalg 30:/g) ?? []).length <= 1 + SUBPAGES.length - 2, true, "ak1-06: the menu is not repeated for the pages the first look read");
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
        "ak2-01: only claims the stored text does not make -> unverifiable, not mismatch and not match", a.reason);
      assertEq(['"to tannleger"', '"3 sekretærer"', "not counted"].filter((s) => !String(a.reason).includes(s)), [],
        "ak2-02: the reason says which claims were not counted", a.reason);
      assertEq(a.mismatch_kind, null, "ak2-03: no mismatch_kind without a mismatch");

      const m = await check(`${about} Klinikken ble etablert i 1987.`, [["to tannleger", null], ["etablert i 1987", null]]);
      assertEq([m.status, m.unsupported_claims], ["mismatch", ["etablert i 1987"]], "ak2-04: one real finding beside it is still a mismatch, and only that one is listed", m.reason);

      // The second look finds the text's own claim and rejects only a made-up one.
      const s = await check("Klinikken har mulighet for delbetaling når behandlingen er stor, og tar seg god tid til hver enkelt pasient.",
        [["mulighet for delbetaling", FACTS.instalments], ["fire sekretærer", null]]);
      assertEq([s.status, s.unsupported_claims, looks.length], ["unverifiable", [], 2], "ak2-05: also after the second look", s.reason);
    }

    // ── claimIsInText ──────────────────────────────────────────────────────
    {
      const inText = pagesMod.claimIsInText;
      for (const [claim, text] of [
        ["4 tannleger", "Hos oss jobber fire behandlere."],
        ["kveldsåpent", "Vi har åpent på kveldstid."],
        ["sekretær", "Tre sekretærer tar imot deg."],
        ["kurs", "Vi arrangerer ystekurs."],
        ["kjeveortoped", "Egen spesialist i kjeveortopedi."],
        ["laserbehandling", "Vi bruker laser."],
        ["laser", "Vi tilbyr laserbehandling."],
        ["etablering i Molde", "Klinikken ble etablert av to søsken."],
        ["tretti års erfaring", "Tannlegen har jobbet i 30 år."],
        ["3 tannleger", "Hos oss møter du tannlegene våre."],
        ["tannlegeskrekken", "Vi hjelper deg med tannlegeskrekk."],
        ["klinikken", "Noe helt annet."], // nothing of its own to compare: counts
        ["", "Noe helt annet."],
      ] as const) assertEq(inText(claim, text), true, `in-text: "${claim}" counts against "${text}"`);
      for (const [claim, text] of [
        ["4 tannleger", "Hos oss jobber 14 behandlere."],
        ["tannlege", "Vi hjelper deg med tannlegeskrekk."],
        // as measured: a made-up count, a stored text that only names the fear
        ["Teamet består av tre tannleger", "Tannhelsesenteret hjelper deg som har tannlegeskrekk, med lystgass."],
        ["fem tannhelsesekretærer", "Tannhelsesenteret hjelper deg som har tannlegeskrekk, med lystgass."],
        ["to sekretærer på klinikken", "Klinikken ligger ved torget og har god plass."],
      ] as const) assertEq(inText(claim, text), false, `in-text: "${claim}" is not in "${text}"`);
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

    // ── shared text ────────────────────────────────────────────────────────
    {
      const menu = ["Hjem", "Priser", "Om oss", "Kontakt", "Bestill time"];
      const r = pagesMod.splitSharedText([[...menu, "Tekst A", "Kari Vik"], [...menu, "Tekst B", "Kari Vik", "Tannpleier"], ["Tekst C"]]);
      assertEq(r.shared, "Hjem Priser Om oss Kontakt Bestill time", "shared-01: the menu once");
      assertEq(r.pages, ["[…] Bestill time Tekst A Kari Vik", "[…] Bestill time Tekst B Kari Vik Tannpleier", "Tekst C"],
        "shared-02: a name on two pages stays beside what each page says; the last shared line stays as a heading");
      assertEq(pagesMod.splitSharedText([[...menu, ...menu], ["B"]]).shared, "", "shared-03: a run repeated on ONE page is not shared text");
      const long = "Meny uten blokker ".repeat(8).trim();
      assertEq(pagesMod.splitSharedText([[long, "A"], [long, "B"]]), { shared: long, pages: ["[…] A", "[…] B"] }, "shared-04: one long identical line is shared text");
      const small = [{ url: "a", html: page("<p>A</p>") }, { url: "b", html: page("<p>B</p>") }];
      assertEq(pagesMod.firstLookText(small).pages.map((p) => p.text), small.map((p) => pagesMod.spotCheckPageText(p.html)), "shared-05: nothing is taken out when every page fits");
    }

    // ── the two looks ──────────────────────────────────────────────────────
    {
      const input = Object.entries(site).filter(([url]) => url.startsWith(SITE)).map(([url, html]) => ({ url, html }));
      const first = pagesMod.firstLookText(input);
      const size = (ps: Array<{ text: string }>): number => ps.reduce((n, p) => n + p.text.length, 0);
      assertEq([first.pages.length, size(first.pages) <= ABOUT_JUDGE_TOTAL_PAGE_CHARS, first.unsent.length], [14, true, 14], "look-01: one entry per page and one shared, within the limit");
      assertEq(first.pages.slice(0, 13).map((p) => p.url), input.map((p) => p.url), "look-02: the pages keep their order (best_page)");
      assertEq((first.pages.map((p) => p.text).join(" ").match(/Menyvalg 30:/g) ?? []).length, 1, "look-03: the menu once");

      const extra = [{ url: `${SITE}ekstra`, html: page(prose("ekstra", 20_000) + "<p>Vi har egen heis.</p>") }];
      const second = pagesMod.secondLookText(first, ["åpent på lørdager", "egen heis"], extra);
      assertEq(first.pages.every((p, i) => second.pages[i]!.text.startsWith(p.text)), true, "look-04: the second look keeps everything the first had");
      assertEq(second.pages.map((p) => p.text).join(" ").includes(FACTS.hours), true, "look-05: … plus the unread place a claim is about");
      const added = second.pages[14]!.text;
      assertEq([added.includes("Vi har egen heis."), added.length <= pagesMod.SECOND_LOOK_NEW_PAGE_CHARS + 200], [true, true], "look-06: a further long page gives its start and the place a claim is about", String(added.length));
      assertEq([second.maxPageChars, second.excerpts], [size(second.pages), 1], "look-07: the judge's limit is the length of it all");
      assertEq(size(second.pages) - size(first.pages) <= pagesMod.SECOND_LOOK_EXCERPT_CHARS + pagesMod.SECOND_LOOK_NEW_PAGE_CHARS + 400, true, "look-08: what is added is bounded");
      assertEq(pagesMod.secondLookText(first, ["romferge"], []).excerpts, 0, "look-09: nothing is added for words that stand nowhere");
    }
    {
      const [x] = pagesMod.claimExcerpts([`${"ord ".repeat(100)}siden 2020 ${"mer ".repeat(200)}`], ["siden 2020"], 6_000);
      assertEq([/(?:^|\s)siden 2020(?:\s|$)/.test(x!), /\b20\b/.test(x!)], [true, false], "excerpt-01: whole words and numbers only");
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
