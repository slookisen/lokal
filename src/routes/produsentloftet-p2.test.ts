/**
 * produsentloftet-p2.test.ts — «Produsentløftet» P2: the front pages tidied
 * (A2A dev-request 2026-12-15-produsentloftet-p2-forsidene-ryddes;
 * src/routes/rfb-forside-v2.ts, opplevagent-forside-v2.ts, seo.ts,
 * experiences-seo.ts, i18n/middleware.ts).
 *
 * Proves:
 *   AK1 With RFB_FORSIDE_V2_ENABLED on, the front page of Rett fra Bonden has
 *       the five parts in order, and the visible text holds none of «MCP»,
 *       «A2A», «protokoll», «agent-kort» (Norwegian and English).
 *   AK3 The pages for sales channels and market networks answer, and are
 *       linked from the search page and the footer.
 *   AK4 The six producers change from day to day, everybody verified is shown
 *       within 14 days (fixed clock), and nobody has a fixed place.
 *   AK5 Opplevagent's front page has the provider band with «gratis», shows
 *       no code block, and no box is named «mat drikke,kultur historie»,
 *       «Viken» or «Vestfold og Telemark».
 *   AK6 With the flags off the pages carry nothing of this: no new part, no
 *       new page, the menu, the footer, the search page and the cards as they
 *       were (unset and "0" give the same bytes).
 *   Texts: T5 and T8 word for word; the number line and the band read the
 *       number they are given; every string is escaped.
 * AK2 (the band above the fold) is measured in a browser, AK7 after launch.
 *
 * Calls the GET handlers directly, no HTTP. Own in-memory databases for both
 * sites; the shared database handle, the flags, Date.now and
 * EXPERIENCES_DB_PATH are restored in finally.
 * Standalone: npx tsx src/routes/produsentloftet-p2.test.ts
 */

export interface TestSummary {
  passed: number;
  failed: number;
  failures: string[];
}

interface Got { found: boolean; status: number; body: string; nextCalled: boolean; redirect: string | null }

async function invokeGet(router: any, routePath: string, lang: "no" | "en" = "no", query: Record<string, string> = {}): Promise<Got> {
  const layer = (router.stack as any[]).find((l: any) => {
    if (!l.route || !l.route.methods?.get) return false;
    const p = l.route.path;
    return Array.isArray(p) ? p.includes(routePath) : p === routePath;
  });
  if (!layer) return { found: false, status: 0, body: "", nextCalled: false, redirect: null };
  let status = 200;
  let body = "";
  let nextCalled = false;
  let redirect: string | null = null;
  const res: any = {
    statusCode: 200,
    locals: {},
    status(code: number) { status = code; this.statusCode = code; return this; },
    send(b: unknown) { body = typeof b === "string" ? b : String(b); return this; },
    json(b: unknown) { body = JSON.stringify(b); return this; },
    setHeader() { return this; },
    getHeader() { return undefined; },
    header() { return this; },
    set() { return this; },
    type() { return this; },
    on() { return this; },
    redirect(a: unknown, b?: unknown) { redirect = String(typeof a === "number" ? b : a); return this; },
  };
  const req: any = {
    lang, path: routePath, originalUrl: routePath, url: routePath, method: "GET", params: {}, query, headers: {}, ip: "127.0.0.1",
    socket: { remoteAddress: "127.0.0.1" }, get() { return undefined; }, header() { return undefined; },
  };
  const handler = layer.route.stack[layer.route.stack.length - 1].handle;
  await handler(req, res, () => { nextCalled = true; });
  return { found: true, status, body, nextCalled, redirect };
}

/** What a person reads: no scripts, styles, comments or tags; entities for the common signs decoded. */
function visibleText(html: string): string {
  return html
    .replace(/<script\b[\s\S]*?<\/script>|<style\b[\s\S]*?<\/style>|<!--[\s\S]*?-->/gi, " ")
    .replace(/<head\b[\s\S]*?<\/head>/i, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ").replace(/&middot;/g, "·").replace(/&rarr;/g, "→").replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">")
    .replace(/\s+/g, " ")
    .trim();
}

function footerOf(html: string): string {
  const at = html.lastIndexOf('<footer class="ft">');
  return at < 0 ? "" : html.slice(at);
}

function count(hay: string, needle: string): number {
  return hay.split(needle).length - 1;
}

const TRADE = /\b(MCP|A2A)\b|protokoll|agent-kort/i;

export async function runProdusentloftetP2Tests(opts: { log?: boolean } = {}): Promise<TestSummary> {
  const log = opts.log ?? false;
  let passed = 0;
  let failed = 0;
  const failures: string[] = [];
  function ok(cond: boolean, label: string): void {
    if (cond) { passed++; if (log) console.log(`  ok ${label}`); }
    else { failed++; failures.push(`✗ ${label}`); if (log) console.log(`  ✗ ${label}`); }
  }
  function same<T>(a: T, b: T, label: string): void {
    const A = JSON.stringify(a), B = JSON.stringify(b);
    if (A === B) { passed++; if (log) console.log(`  ok ${label}`); }
    else { failed++; failures.push(`✗ ${label}: got ${A}, expected ${B}`); if (log) console.log(`  ✗ ${label}: got ${A}, expected ${B}`); }
  }

  const RFB = "RFB_FORSIDE_V2_ENABLED";
  const OA = "OPPLEVAGENT_FORSIDE_V2_ENABLED";
  const T8 = "OPPLEVAGENT_APENT_FOR_ALLE_TEKST_ENABLED";
  const FAQ = "FOR_PRODUSENTER_PAGE_ENABLED";
  const prevEnv: Record<string, string | undefined> = {};
  for (const k of [RFB, OA, T8, FAQ, "EXPERIENCES_DB_PATH"]) prevEnv[k] = process.env[k];
  const setFlag = (k: string, v: string | undefined) => { if (v === undefined) delete process.env[k]; else process.env[k] = v; };
  const realNow = Date.now;

  // ── Pure parts first: flags, texts, the daily six ────────────────────────
  const v2 = require("./rfb-forside-v2") as typeof import("./rfb-forside-v2");
  const oa2 = require("./opplevagent-forside-v2") as typeof import("./opplevagent-forside-v2");

  for (const [value, want] of [[undefined, false], ["", false], ["0", false], ["false", false], ["no", false], ["1", true], ["true", true], [" TRUE ", true]] as Array<[string | undefined, boolean]>) {
    same(v2.isRfbForsideV2Enabled({ [RFB]: value } as any), want, `f-01: RFB_FORSIDE_V2_ENABLED=${JSON.stringify(value)} reads ${want}`);
    same(oa2.isOpplevagentForsideV2Enabled({ [OA]: value } as any), want, `f-02: OPPLEVAGENT_FORSIDE_V2_ENABLED=${JSON.stringify(value)} reads ${want}`);
    same(oa2.isOpplevagentApentForAlleEnabled({ [T8]: value } as any), want, `f-03: OPPLEVAGENT_APENT_FOR_ALLE_TEKST_ENABLED=${JSON.stringify(value)} reads ${want}`);
  }
  ok(!v2.isRfbForsideV2Enabled({ [OA]: "1", [T8]: "1" } as any) && !oa2.isOpplevagentForsideV2Enabled({ [RFB]: "1", [T8]: "1" } as any)
    && !oa2.isOpplevagentApentForAlleEnabled({ [RFB]: "1", [OA]: "1" } as any), "f-04: each flag reads its own name only");

  // T5, word for word (the text draft).
  const T = v2.rfbForsideV2Text("no");
  same(T.bandHeading, "Selger du lokal mat?", "t-01: T5 heading (Rett fra Bonden)");
  same(T.bandWithNumber("1 234", "siden 25. okt. 2026"),
    "AI-assistenter har hentet produsentene våre 1 234 ganger siden 25. okt. 2026. Se hva de får vite om deg. Det er gratis.", "t-02: T5 body with {antall} and {dato}");
  same(T.bandButton, "Finn profilen din", "t-03: T5 button");
  ok(T.bandWithoutNumber === "Se hva AI-assistenter får vite om deg. Det er gratis." && T.bandWithoutNumber.includes("gratis"),
    "t-04: without a number the sentence about the number falls away, and «gratis» stays");
  same(oa2.OA_PROVIDER_BAND.no, {
    heading: "Driver du bryggeri, sideri eller gårdsutsalg?",
    body: "Mange står oppført allerede. Ta over profilen gratis, og bestem selv hva gjestene og AI-assistentene får vite.",
    button: "Finn bedriften din",
  }, "t-05: T5 (Opplevagent), word for word");
  // The wording Daniel approved on 2026-12-18 (A2A marketing-drafts/2026-12-18-produsentloftet-godkjente-tekster.json).
  same(oa2.OA_PROVIDER_BAND.en, {
    heading: "Do you run a brewery, a cidery or a farm shop?",
    body: "Many are listed already. Take over the profile for free, and decide for yourself what guests and AI assistants learn.",
    button: oa2.OA_PROVIDER_BAND.en.button,
  }, "t-05b: T5 (Opplevagent) in English, word for word (P2-32)");
  same(oa2.OA_AGENTS_TITLE_EN, "Ask your AI assistant about farm sales and tastings", "t-05c: the English heading of the part for AI assistants (post 29)");
  same(v2.rfbForsideV2Text("en").numbersAi("1,234", "since 25 Oct 2026"), "in AI searches 1,234 times since 25 Oct 2026", "t-05d: the English number line says «in AI searches» (P2-05)");
  same([v2.markedsnettverkMeta("no").description, v2.markedsnettverkMeta("en").description],
    ["Matnettverk som Bondens marked: finn lokallagene og markedene i hele landet.", "Food networks such as Bondens marked: find the local chapters and markets across Norway."],
    "t-05e: the description of «Markedsnettverk» names Bondens marked only (P2-21, P2-22)");
  {
    const page = v2.renderSlikTellerVi({ lang: "en", producers: "1", places: "1", rows: [], sumLine: "", homeHref: "/en" } as any);
    ok(page.includes("Visits by people: ") && page.includes("Page views by people: ") && page.includes("In AI searches: ") && page.includes("AI search: pages an AI assistant")
      && !page.includes("Visits from people") && !page.includes("Page views from people") && !page.includes("In AI search: "),
      "t-05f: «Slik teller vi» in English says «by people» and «In AI searches» (P2-18)");
  }
  same(oa2.OA_APENT_FOR_ALLE.no, {
    heroPill: "Kontrollert mot Brønnøysund",
    step1Title: "Åpent for alle ekte tilbydere",
    step1Body: "Alle norske tilbydere kan stå her. Vi tar ikke betalt for plass, og vi selger ikke annonser.",
  }, "t-06: T8, word for word");
  ok(/\bfree\b/.test(oa2.OA_PROVIDER_BAND.en.body) && /\bfree\b/.test(v2.rfbForsideV2Text("en").bandWithoutNumber) && /\bfree\b/.test(v2.rfbForsideV2Text("en").bandWithNumber("1", "since 1 Jan 2026")),
    "t-07: the English bands say «free»");
  same(v2.v2PeriodText("no", "2026-10-25", "siden 25. okt. 2026"), "siden 25. okt. 2026", "t-08: a number younger than a year carries its date");
  same([v2.v2PeriodText("no", null, ""), v2.v2PeriodText("en", null, "")], ["de siste 12 månedene", "in the last 12 months"], "t-09: a whole year reads «de siste 12 månedene»");
  {
    const all = JSON.stringify([v2.rfbForsideV2Text("no"), v2.rfbForsideV2Text("en"), v2.V2_FOOTER_TAGLINE, v2.V2_FOOTER_LABELS, oa2.OA_PROVIDER_BAND, oa2.OA_AGENTS_PLAIN, oa2.OA_APENT_FOR_ALLE])
      + T.bandWithNumber("1", "x") + v2.rfbForsideV2Text("en").bandWithNumber("1", "x") + T.numbersAi("1", "x") + v2.rfbForsideV2Text("en").numbersAi("1", "x");
    ok(!TRADE.test(all) && !/protocol|agent card/i.test(all), "t-10: none of the new front-page texts uses «MCP», «A2A», «protokoll» or «agent-kort»");
    ok(!/øverst|først i|rangert høyere|flere kunder|mer salg|top of|rank higher|more sales/i.test(all), "t-11: none of them promises a place or sales");
  }
  ok(v2.hasTradeWords("Koster det noe å bruke MCP-serveren?") && v2.hasTradeWords("en del av A2A-nettverket") && v2.hasTradeWords("etter en åpen protokoll")
    && v2.hasTradeWords("les agent-kortet") && !v2.hasTradeWords("Hva koster det?") && !v2.hasTradeWords("Vi har laget profiler for mange produsenter."),
    "t-12: hasTradeWords finds the four trade words and nothing in plain text");

  // The daily six (AK4).
  {
    const ids = (n: number) => Array.from({ length: n }, (_, i) => ({ id: `id-${String(i).padStart(3, "0")}` }));
    const day0 = v2.osloDayIndex(Date.UTC(2026, 11, 16, 12));
    const names = (list: Array<{ id: string }>) => list.map((x) => x.id);
    const forty2 = ids(42);
    const d0 = names(v2.dailySelection(forty2, day0));
    const d1 = names(v2.dailySelection(forty2, day0 + 1));
    same(d0.length, 6, "r-01: six a day");
    same(new Set(d0).size, 6, "r-02: six different producers");
    same(names(v2.dailySelection(forty2, day0)), d0, "r-03: the same day gives the same six");
    same(names(v2.dailySelection([...forty2].reverse(), day0)), d0, "r-04: the order they come in does not decide who is shown");
    ok(d0.every((id) => !d1.includes(id)), "r-05: the next day shows six others");
    const seenIn = (list: Array<{ id: string }>, days: number, from = day0) => {
      const seen = new Set<string>();
      for (let d = 0; d < days; d++) for (const x of v2.dailySelection(list, from + d)) seen.add(x.id);
      return seen.size;
    };
    same(seenIn(forty2, 14), 42, "r-06: 42 verified producers (today's number): all shown within 14 days");
    same(seenIn(forty2, 7), 42, "r-07: …and within 7");
    same(seenIn(ids(84), 14), 84, "r-08: 84 producers: all shown within 14 days");
    for (const n of [7, 11, 13, 41, 43, 83]) same(seenIn(ids(n), 14, day0 + n), n, `r-09: ${n} producers: all shown within 14 days`);
    ok(seenIn(ids(85), 14) < 85 && seenIn(ids(85), 15) === 85, "r-10: 85 producers need 15 days, and the module says so (count × 14 is the limit)");
    same(v2.V2_FEATURED_COUNT * v2.V2_CYCLE_DAYS, 84, "r-11: six a day for 14 days is 84");
    // Nobody has a fixed place: every producer is off the page some day, and on it in different places.
    {
      const offSomeDay = new Set<string>();
      const places = new Map<string, Set<number>>();
      for (let d = 0; d < 42; d++) {
        const today = names(v2.dailySelection(forty2, day0 + d));
        for (const x of forty2) if (!today.includes(x.id)) offSomeDay.add(x.id);
        today.forEach((id, i) => { if (!places.has(id)) places.set(id, new Set()); places.get(id)!.add(i); });
      }
      same(offSomeDay.size, 42, "r-12: nobody is on the front page every day");
      const seven = ids(7);
      const p7 = new Map<string, Set<number>>();
      for (let d = 0; d < 7; d++) v2.dailySelection(seven, day0 + d).forEach((x, i) => { if (!p7.has(x.id)) p7.set(x.id, new Set()); p7.get(x.id)!.add(i); });
      ok([...p7.values()].every((s) => s.size > 1), "r-13: with seven producers each one stands in more than one place through the week");
    }
    same(names(v2.dailySelection(ids(6), day0)).sort(), names(ids(6)), "r-14: six or fewer: all are shown");
    same(v2.dailySelection([], day0), [], "r-15: none verified: nothing");
    same(names(v2.dailySelection([{ id: "a" }, { id: "a" }, { id: "b" }], day0)).sort(), ["a", "b"], "r-16: a producer listed twice is shown once");
    ok(v2.dailySelection(forty2, -3).length === 6 && v2.dailySelection(forty2, 2 ** 31).length === 6, "r-17: any day number gives six");
    // The day turns at midnight in Norway, summer and winter.
    same(v2.osloDayIndex(Date.UTC(2026, 11, 16, 22, 59)), v2.osloDayIndex(Date.UTC(2026, 11, 16, 12)), "r-18: 23:59 Norwegian winter time is still the same day");
    same(v2.osloDayIndex(Date.UTC(2026, 11, 16, 23, 0)), v2.osloDayIndex(Date.UTC(2026, 11, 16, 12)) + 1, "r-19: 00:00 Norwegian winter time is the next day");
    same(v2.osloDayIndex(Date.UTC(2026, 5, 16, 22, 0)), v2.osloDayIndex(Date.UTC(2026, 5, 16, 12)) + 1, "r-20: 00:00 Norwegian summer time is the next day");
    same(v2.osloDayIndex(Date.UTC(2026, 5, 16, 21, 59)), v2.osloDayIndex(Date.UTC(2026, 5, 16, 12)), "r-21: 23:59 Norwegian summer time is still the same day");
  }

  // The footer links.
  {
    const o = { howFrom: '<a href="/teknologi">Hvordan det fungerer</a>', howTo: '<a href="/hvordan-det-fungerer">Hvordan det fungerer</a>', channels: '<a href="/kategori">Salgskanaler</a>', networks: '<a href="/markedsnettverk">Markedsnettverk</a>' };
    const page = `<nav>${o.howFrom}${o.channels}</nav><main>${o.howFrom}</main><footer class="ft">${o.channels}${o.howFrom}<a href="/om">Om</a></footer>`;
    same(v2.applyV2FooterLinks(page, o), `<nav>${o.howFrom}${o.channels}</nav><main>${o.howFrom}</main><footer class="ft">${o.channels}${o.networks}${o.howTo}<a href="/om">Om</a></footer>`,
      "l-01: the footer gets both changes; the menu and the page above it are not touched");
    same(v2.applyV2FooterLinks("<p>ingen bunntekst</p>", o), "<p>ingen bunntekst</p>", "l-02: a page without the footer is returned as it is");
    const again = v2.applyV2FooterLinks(v2.applyV2FooterLinks(page, o), o);
    same(count(again, o.networks), 1, "l-03: the networks link is added once");
    same(v2.applyV2FooterLinks(`<footer class="ft">$& $1 ${o.channels}</footer>`, { ...o, networks: '<a href="/m">$&</a>' }), `<footer class="ft">$& $1 ${o.channels}<a href="/m">$&</a></footer>`,
      "l-04: «$» in a link text is text, not a pattern");
  }

  // Counts and boxes (Opplevagent).
  same([oa2.experiencesWord(1, "no"), oa2.experiencesWord(2, "no"), oa2.experiencesWord(0, "no"), oa2.experiencesWord(1, "en"), oa2.experiencesWord(2, "en")],
    ["opplevelse", "opplevelser", "opplevelser", "experience", "experiences"], "b-01: «1 opplevelse», «2 opplevelser»");
  ok(oa2.isMergedCategory("mat-drikke,kultur-historie") && oa2.isMergedCategory("mat drikke,kultur historie") && oa2.isMergedCategory("a;b") && oa2.isMergedCategory("a|b")
    && !oa2.isMergedCategory("mat-drikke") && !oa2.isMergedCategory("Natur & friluft") && !oa2.isMergedCategory(null) && !oa2.isMergedCategory(undefined),
    "b-02: a category written as several is merged; one category is not");
  ok(["Viken", "Vestfold og Telemark", "Troms og Finnmark", " viken ", "VESTFOLD  OG  TELEMARK", "Hordaland"].every((f) => oa2.isDissolvedCounty(f)), "b-03: dissolved counties are known, whatever the case and spacing");
  ok(["Oslo", "Rogaland", "Møre og Romsdal", "Nordland", "Østfold", "Akershus", "Buskerud", "Innlandet", "Vestfold", "Telemark", "Agder", "Vestland", "Trøndelag", "Troms", "Finnmark", "Svalbard"]
    .every((f) => !oa2.isDissolvedCounty(f)) && !oa2.isDissolvedCounty(null), "b-04: the fifteen counties of today (and Svalbard) are not dissolved");

  // ── The pages, on databases of their own ─────────────────────────────────
  // In the full suite the Opplevagent page module can hold a copy of
  // db-factory that has left require.cache (an earlier block's swap), so rows
  // written through a fresh require() would land in another database than the
  // one the page reads. The three are taken out together and loaded anew
  // against each other, and put back in the finally.
  const prevExperiencesDbPath = process.env.EXPERIENCES_DB_PATH;
  process.env.EXPERIENCES_DB_PATH = ":memory:";
  const restoreModuleCache = (require("../../tests/module-cache") as typeof import("../../tests/module-cache")).swapOutModules([
    require.resolve("../database/db-factory"),
    require.resolve("../services/experience-store"),
    require.resolve("./experiences-seo"),
  ]);
  const dbFactory = require("../database/db-factory") as typeof import("../database/db-factory");
  dbFactory.__resetDbFactoryForTesting();
  const initMod = require("../database/init") as typeof import("../database/init");
  const Database = require("better-sqlite3");
  const prevMainDb = initMod.__peekDbForTesting();
  const memDb = new Database(":memory:");
  initMod.__setDbForTesting(memDb);
  initMod.__initSchemaForTesting(memDb);
  // The front page's number row reads traffic-stats' cache, which lives for
  // 120 s and is keyed on the vertical, not on the database. Left alone, a
  // snapshot below can carry numbers an earlier suite cached from its own
  // database, or numbers computed while this run had other rows in its
  // tables, and the byte-for-byte checks (off-15, x-02, z-01) then fail when
  // those 120 s happen to run out in the middle of the run. snapshot()
  // therefore empties the cache first, so every snapshot is computed from the
  // database as it is at that moment, whatever the clock says. Emptied again
  // in the finally, the numbers do not outlive memDb.
  const { __resetTrafficStatsCacheForTesting } = require("../services/traffic-stats") as typeof import("../services/traffic-stats");

  try {
    try { (require("../config/vertical-config") as any).loadConfigsAtBoot(); } catch { /* loaded already */ }
    const { marketplaceRegistry } = require("../services/marketplace-registry") as typeof import("../services/marketplace-registry");
    const seo = require("./seo") as any;
    const seoRouter = seo.default;
    const expRouter = (require("./experiences-seo") as any).default;
    const mw = require("../i18n/middleware") as typeof import("../i18n/middleware");
    const conv = require("../services/conversation-service") as typeof import("../services/conversation-service");

    // Ten producers verified by their owner, two that are not.
    const mk = (name: string, city: string, categories: string[], over: { verified?: boolean; description?: string } = {}): string => {
      const slug = name.replace(/[^a-zA-Z]/g, "").toLowerCase();
      const a = (marketplaceRegistry as any).register({
        name, description: over.description ?? "Lokal mat fra egen gård, solgt direkte.", provider: name, contactEmail: `${slug}@example.invalid`,
        url: `https://${slug}.example.invalid`, role: "producer",
        location: { lat: 60 + Math.random(), lng: 10 + Math.random(), city }, categories, tags: [], skills: [{ id: "sell", name: "Selger", description: "x", tags: [] }],
      });
      memDb.prepare("UPDATE agents SET trust_score = 0.6, is_verified = ? WHERE id = ?").run(over.verified === false ? 0 : 1, a.id);
      return a.id;
    };
    const verifiedIds: string[] = [];
    const verifiedNames: string[] = [];
    for (let i = 1; i <= 10; i++) {
      const name = `Eiergard ${String.fromCharCode(64 + i)}`;
      verifiedNames.push(name);
      verifiedIds.push(mk(name, i % 2 ? "Hamar" : "Gjøvik", [i === 1 ? "bread" : i === 2 ? "bakery" : i === 3 ? "beverages" : "vegetables"],
        i === 4 ? { description: "A farm shop with fresh vegetables and <b>local</b> cheese." } : {}));
    }
    const unverifiedNames = ["Uteneier Gard", "Uteneier Bruk"];
    for (const n of unverifiedNames) mk(n, "Tynset", ["meat"], { verified: false });
    // «Eiergard D» has an English short description and a Norwegian «om oss».
    const aboutNo = "Vi dyrker grønnsaker på friland og lager ost av melk fra egne kyr. <i>Velkommen</i> til gårdsbutikken på lørdager.";
    memDb.prepare("INSERT INTO agent_knowledge (agent_id, about) VALUES (?, ?) ON CONFLICT(agent_id) DO UPDATE SET about = excluded.about").run(verifiedIds[3], aboutNo);
    // One market network.
    const networkId = mk("Testmarkedet <b>", "Oslo", [], { verified: false });
    memDb.prepare("UPDATE agents SET umbrella_type = 'market_network', umbrella_member_count = 3 WHERE id = ?").run(networkId);
    // A sales channel with one producer and one with two.
    try {
      const cats = memDb.prepare("SELECT slug FROM salgskanal_categories").all() as Array<{ slug: string }>;
      if (cats.length === 0) throw new Error("no rows");
    } catch { /* the helper below reads what the schema has */ }

    // Post 20 (Daniel 2026-12-18): part 2 shows only questions on a list read through in advance.
    // Every question this test writes is put on a list of its own, so the checks below still
    // show what the rules on top of the list let through; `unlisted` leaves one off it.
    const reviewedMod = require("../config/forside-ekte-sporsmal") as typeof import("../config/forside-ekte-sporsmal");
    const listed: Array<{ question: string; reviewed: string }> = [];
    reviewedMod.__setReviewedFrontPageQuestionsForTesting(listed);
    const insConversation = (id: string, sellerId: string, query: string, reply: string, auto: boolean, at: string, opts: { unlisted?: boolean } = {}): void => {
      if (!opts.unlisted) listed.push({ question: query, reviewed: "2026-12-18" });
      memDb.prepare("INSERT INTO conversations (id, buyer_agent_id, seller_agent_id, status, query_text, created_at, updated_at) VALUES (?, NULL, ?, 'open', ?, ?, ?)").run(id, sellerId, query, at, at);
      memDb.prepare("INSERT INTO messages (id, conversation_id, sender_role, sender_agent_id, content, message_type, metadata, created_at) VALUES (?, ?, 'buyer', NULL, ?, 'text', '{}', ?)").run(`${id}-m1`, id, query, at);
      memDb.prepare("INSERT INTO messages (id, conversation_id, sender_role, sender_agent_id, content, message_type, metadata, created_at) VALUES (?, ?, 'seller', ?, ?, 'info', ?, ?)")
        .run(`${id}-m2`, id, sellerId, reply, JSON.stringify(auto ? { autoGenerated: true } : {}), at);
    };

    const fixedDay = Date.UTC(2026, 11, 16, 12);
    Date.now = () => fixedDay;

    const fetchPages = async () => ({
      homeNo: (await invokeGet(seoRouter, "/", "no")).body,
      homeEn: (await invokeGet(seoRouter, "/", "en")).body,
      om: (await invokeGet(seoRouter, "/om", "no")).body,
      kategori: (await invokeGet(seoRouter, "/kategori", "no")).body,
      verifisert: (await invokeGet(seoRouter, "/verifisert-av-eier", "no")).body,
      oaNo: (await invokeGet(expRouter, "/", "no")).body,
      oaEn: (await invokeGet(expRouter, "/", "en")).body,
      oaGuideNo: (await invokeGet(expRouter, "/guide-opplevelser-mcp", "no")).body,
      oaGuideEn: (await invokeGet(expRouter, "/guide-opplevelser-mcp", "en")).body,
    });
    const snapshot = async () => { __resetTrafficStatsCacheForTesting(); return fetchPages(); };

    // Experiences: one ordinary category and county, one merged category, two dissolved counties.
    {
      const db = dbFactory.getDb("experiences");
      const ins = (row: Record<string, unknown>) => {
        const cols = Object.keys(row);
        db.prepare(`INSERT INTO experiences (${cols.join(", ")}) VALUES (${cols.map((c) => "@" + c).join(", ")})`).run(row);
      };
      const base = { enrichment_state: "enriched", verification_status: "verified", confidence: "high", created_at: "2026-11-01 10:00:00", updated_at: "2026-11-01 10:00:00" };
      ins({ ...base, id: "e1", slug: "fjordtur", title: "Fjordtur", description: "Guidet tur på fjorden med kajakk og lunsj.", category: "natur-friluft", fylke: "Vestland", kommune: "Ullensvang" });
      ins({ ...base, id: "e2", slug: "byvandring", title: "Byvandring", description: "Guidet vandring i byen med historie og smaksprøver.", category: "kultur-historie", fylke: "Oslo", kommune: "Oslo" });
      ins({ ...base, id: "e3", slug: "bymat", title: "Bymat", description: "Matvandring i sentrum med fem stopp og lokale råvarer.", category: "kultur-historie", fylke: "Oslo", kommune: "Oslo" });
      ins({ ...base, id: "e4", slug: "sammenslatt", title: "Sammenslått", description: "Opplevelse som står i to kategorier skrevet som én.", category: "mat-drikke,kultur-historie", fylke: "Viken", kommune: "Drammen" });
      ins({ ...base, id: "e5", slug: "gammelt-fylke", title: "Gammelt fylke", description: "Opplevelse i et fylke som ikke finnes lenger, med omvisning.", category: "natur-friluft", fylke: "Vestfold og Telemark", kommune: "Skien" });
    }

    // ── AK6: flags off ─────────────────────────────────────────────────────
    for (const k of [RFB, OA, T8]) setFlag(k, undefined);
    setFlag(FAQ, "1");
    const seedConversations = (): void => {
      insConversation("c-old", verifiedIds[0], "honning i Hamar", `${conv.AUTO_REPLY_MARKER_LINE}\nIfølge profilen til Eiergard A:\n\n🕐 Åpningstider: lørdag 10–14`, true, "2026-12-10 09:00:00");
      insConversation("c-new", verifiedIds[1], "poteter og løk i nærheten av Gjøvik",
        `${conv.AUTO_REPLY_MARKER_LINE}\nIfølge profilen til Eiergard B har de dette som passer søket:\n• **Poteter** — 30 kr/kg\n  _...og 2 flere_\n\n🕐 Åpningstider: lørdag 10:00–14:00 <img src=x>`, true, "2026-12-15 09:00:00");
    };
    seedConversations();
    const off = await snapshot();
    for (const [k, v] of Object.entries(off)) ok(v.length > 500, `off-00: ${k} renders with the flags off`);
    for (const [k, v] of Object.entries(off)) {
      ok(!v.includes("data-v2=") && !v.includes("v2-band") && !v.includes("oa-band") && !v.includes("/slik-teller-vi") && !v.includes("/hvordan-det-fungerer") && !v.includes("/markedsnettverk"),
        `off-01: ${k} carries no new part and no link to a new page`);
    }
    ok(off.homeNo.includes('<section class="hero"') && off.homeNo.includes('<section class="sec umb-section"') && off.homeNo.includes('class="seller-cta"') && count(off.homeNo, "<section") > 5,
      "off-02: the front page has the hero, the sales channels or categories, the market networks and the producer block as before");
    ok(off.homeNo.includes('<a href="/teknologi">Hvordan det fungerer</a>') && count(off.homeNo, '<a href="/teknologi">Hvordan det fungerer</a>') === 2, "off-03: the menu and the footer send «Hvordan det fungerer» to /teknologi");
    ok(footerOf(off.homeNo).includes("agent-til-agent (A2A)") && footerOf(off.homeNo).includes(">MCP Server</a>"), "off-04: the footer's first line and its developer links are as before");
    ok(off.homeNo.includes("&#127858; Brød"), "off-05: the bread chip wears the sign it had");
    ok(off.oaNo.includes("code-card") && off.oaNo.includes("agents-grid") && off.oaNo.includes("Håndplukket og Brreg-verifisert") && off.oaNo.includes("Håndplukket utvalg"),
      "off-06: Opplevagent has the code block, «Håndplukket og Brreg-verifisert» and «Håndplukket utvalg»");
    ok(/Viken<\/span>\s*<span class="fylke-card-count">1 opplevelser</.test(off.oaNo) && off.oaNo.includes("Vestfold og Telemark</span>") && /1 opplevelser/.test(off.oaNo),
      "off-07: Opplevagent shows the dissolved counties and «1 opplevelser» as before");
    ok(count(off.oaNo, 'class="cat-card"') === 3, "off-08: Opplevagent shows three category boxes, the merged one among them");
    ok(!off.oaGuideNo.includes("direkte-kall") && !off.oaGuideEn.includes("direkte-kall"), "off-09: the guide has no «Direkte kall» part");
    for (const p of [v2.SLIK_TELLER_VI_PATH, v2.HVORDAN_DET_FUNGERER_PATH, v2.MARKEDSNETTVERK_PATH]) {
      const r = await invokeGet(seoRouter, p, "no");
      ok(r.found && r.nextCalled && r.body === "", `off-10: ${p} does not exist (the request goes on to the 404)`);
      ok(!mw.isRfbLocalizedPath(p), `off-11: ${p} is not a page with an English address`);
    }
    {
      const r = await invokeGet(seoRouter, "/sok", "no");
      ok(r.redirect === "/" && r.body === "", "off-12: the search page without a search sends the visitor to the front page, as before");
      const en = await invokeGet(seoRouter, "/sok", "en");
      same(en.redirect, "/en", "off-13: …and to /en in English");
    }
    ok(off.verifisert.includes("A farm shop with fresh vegetables and &lt;b&gt;local&lt;/b&gt; cheese.") && !off.verifisert.includes("Vi dyrker grønnsaker"),
      "off-14: the card shows the short description, also when it is English");
    for (const v of ["0", "false", ""]) {
      for (const k of [RFB, OA, T8]) setFlag(k, v);
      const again = await snapshot();
      for (const [k, html] of Object.entries(again)) ok(html === (off as any)[k], `off-15: ${k} is byte for byte the same with the flags set to ${JSON.stringify(v)} as with the flags unset`);
    }

    ok(Object.values(off).every((html) => !html.includes(v2.V2_NAV_CSS) && !html.includes("v2-top-one") && !html.includes("--v2-n")),
      "off-16: no page carries the menu's wide-screen rule, the one-column top or the tile row's column count");

    // ── AK1: Rett fra Bonden with the flag on ──────────────────────────────
    for (const k of [OA, T8]) setFlag(k, undefined);
    setFlag(RFB, "1");
    const on = await snapshot();
    for (const [label, html, lang] of [["no", on.homeNo, "no"], ["en", on.homeEn, "en"]] as Array<[string, string, "no" | "en"]>) {
      const L = v2.rfbForsideV2Text(lang);
      const at = (needle: string) => html.indexOf(needle);
      // The question and its answer are Norwegian as written, so the English page has no part 2.
      const parts = ['data-v2="sok"', 'data-v2="tall"', ...(lang === "no" ? ['data-v2="sporsmal"'] : []), 'data-v2="produsenter"', 'data-v2="produsentband"', 'id="sporsmal-og-svar"'];
      const order = parts.map(at);
      ok(order.every((p) => p > 0) && order.every((p, i) => i === 0 || p > order[i - 1]), `on-01 (${label}): the parts stand in the order search, question (Norwegian page), producers, band, questions and answers (${order.join(", ")})`);
      for (const marker of parts) same(count(html, marker), 1, `on-02 (${label}): ${marker} once`);
      const text = visibleText(html);
      ok(!TRADE.test(text) && !/\bprotocol\b|agent card/i.test(text), `on-03 (${label}): the visible text has none of «MCP», «A2A», «protokoll», «agent-kort»`);
      ok(!html.includes('<section class="hero"') && !html.includes('<section class="cats-section"') && !html.includes('<section class="sec umb-section"') && !html.includes('class="seller-cta"')
        && !html.includes('class="steps"') && !/<section[^>]*class="[^"]*\bproof\b/.test(html) && count(html, "<section") === 4,
        `on-04 (${label}): the old sections are gone from the front page`);
      ok(/<a href="https:\/\/chatgpt\.com\/[^"]+" target="_blank" rel="noopener">ChatGPT<\/a>/.test(html) && /<a href="https:\/\/claude\.ai\/[^"]+" target="_blank" rel="noopener">Claude<\/a>/.test(html),
        `on-05 (${label}): the buttons for ChatGPT and Claude stay, with plain text`);
      // Part 1: one number line.
      const line = /<p class="v2-numbers" data-v2="tall">([\s\S]*?)<\/p>/.exec(html)?.[1] ?? "";
      ok(line.includes(L.numbersProducers("12")) && line.includes(L.numbersPlaces("3")) && line.includes(`<a href="${lang === "en" ? "/en" : ""}/slik-teller-vi">${L.numbersLink}</a>`), `on-06 (${label}): the number line counts the producers and links to «Slik teller vi» (${visibleText(line)})`);
      same(count(html, 'name="q"'), 1, `on-07 (${label}): one search field`);
      ok(count(html, 'class="chip"') === 10 && html.includes("&#127838; "), `on-08 (${label}): the ten category buttons, bread with a loaf`);
      // Part 2: one real question.
      const q = /<aside class="v2-q"[\s\S]*?<\/aside>/.exec(html)?.[0] ?? "";
      if (lang === "no") {
        ok(q.includes("<blockquote>poteter og løk i nærheten av Gjøvik</blockquote>"), `on-09 (${label}): the newest question (b1-12 shows it is escaped)`);
        ok(q.includes("Ifølge profilen til Eiergard B har de dette som passer søket: • Poteter — 30 kr/kg ...og 2 flere 🕐 Åpningstider: lørdag 10:00–14:00 &lt;img src=x&gt;")
          && !q.includes("**") && !q.includes(`<p class="v2-q-ans">${conv.AUTO_REPLY_MARKER}`), `on-10 (${label}): its automatic answer, without the marker line and the chat marks, escaped`);
        ok(q.includes(`>${L.questionAnswerLabel}<`) && q.includes(L.questionNote.replace(/'/g, "&#39;")) && q.includes('<a href="/samtale/c-new" rel="nofollow">') && q.includes(`<a href="/samtaler">${L.questionAll} &rarr;</a>`),
          `on-11 (${label}): the answer is marked as automatic, and the block links to the conversation and to all conversations`);
        same(count(html, "<blockquote>"), 1, `on-12 (${label}): one question, not a feed`);
      } else {
        ok(q === "" && count(html, "<blockquote>") === 0 && !html.includes("poteter og løk") && !html.includes("Ifølge profilen til") && !html.includes('data-v2="sporsmal"'),
          `on-09 (${label}): no Norwegian question or answer on the English front page: part 2 is left out`);
      }
      // Part 3: six verified producers.
      const tiles = [...html.matchAll(/<a class="v2-tile" href="([^"]+)">\s*<div class="v2-tile-name" translate="no">([^<]+)<\/div>/g)].map((m) => m[2]);
      same(tiles.length, 6, `on-13 (${label}): six producers`);
      ok(tiles.every((n) => verifiedNames.includes(n)) && new Set(tiles).size === 6, `on-14 (${label}): all six are verified by their owner (${tiles.join(", ")})`);
      ok(html.includes(`<a href="${lang === "en" ? "/en" : ""}/verifisert-av-eier">${L.producersAll} &rarr;</a>`), `on-15 (${label}): link to the whole list`);
      // Part 4: the band.
      const band = /<section class="v2-band"[\s\S]*?<\/section>/.exec(html)?.[0] ?? "";
      ok(band.includes(`>${L.bandHeading}</h2>`) && band.includes(`<a href="/selger">${L.bandButton}</a>`) && /gratis|free/.test(band), `on-16 (${label}): the band has the heading, «gratis» and the button to /selger`);
      ok(band.includes(`<p>${L.bandWithoutNumber}</p>`), `on-17 (${label}): no AI number yet in this database: the band says nothing about a number`);
      // Part 5: questions and answers without trade words.
      const faq = /<section class="sec fq-sec"[\s\S]*?<\/section>/.exec(html)?.[0] ?? "";
      ok(count(faq, 'class="fq-col"') === 1 && faq.includes("fq-grid fq-one") && count(faq, "<details") >= 3, `on-18 (${label}): «Spørsmål og svar» shows the column whose questions have no trade words`);
      // The layout on wide screens.
      ok(html.includes(lang === "no" ? '<div class="v2-top-inner">' : '<div class="v2-top-inner v2-top-one">'),
        `on-18b (${label}): the top has two columns where the question stands beside the search, and one column where part 2 is left out`);
      same(count(html, '<div class="v2-tiles">'), 1, `on-18c (${label}): six producers stand six across`);
    }
    {
      const a = [...on.homeNo.matchAll(/<div class="v2-tile-name" translate="no">([^<]+)<\/div>/g)].map((m) => m[1]);
      const again = [...(await invokeGet(seoRouter, "/", "no")).body.matchAll(/<div class="v2-tile-name" translate="no">([^<]+)<\/div>/g)].map((m) => m[1]);
      same(again, a, "on-19: the same day shows the same six");
      Date.now = () => fixedDay + 86400000;
      const next = [...(await invokeGet(seoRouter, "/", "no")).body.matchAll(/<div class="v2-tile-name" translate="no">([^<]+)<\/div>/g)].map((m) => m[1]);
      ok(JSON.stringify(next) !== JSON.stringify(a) && next.length === 6, `on-20: the next day shows another six (${a.join(", ")} → ${next.join(", ")})`);
      const seen = new Set<string>();
      for (let d = 0; d < 14; d++) {
        Date.now = () => fixedDay + d * 86400000;
        for (const m of (await invokeGet(seoRouter, "/", "no")).body.matchAll(/<div class="v2-tile-name" translate="no">([^<]+)<\/div>/g)) seen.add(m[1]);
      }
      same([...seen].sort(), [...verifiedNames].sort(), "on-21: over 14 days every verified producer has been on the front page (AK4, fixed clock)");
      ok(unverifiedNames.every((n) => !seen.has(n)) && !seen.has("Testmarkedet <b>"), "on-22: a producer that is not verified is never among them");
      Date.now = () => fixedDay;
    }
    // The question block's rules.
    {
      same(seo.pickFrontPageQuestion()?.href, "/samtale/c-new", "q-01: the newest conversation with a public question and an automatic answer is the one shown");
      const okReply = `${conv.AUTO_REPLY_MARKER_LINE}\nIfølge profilen til Eiergard C:\n\n\u{1F550} Åpningstider: Lør 10:00–14:00`;
      insConversation("c-phone", verifiedIds[2], "ring meg på 91 23 45 67 om egg", okReply, true, "2026-12-15 09:30:00");
      insConversation("c-phone2", verifiedIds[2], "ring meg på 912 34 567 om egg", okReply, true, "2026-12-15 10:00:00");
      insConversation("c-mail", verifiedIds[2], "send tilbud til kari@example.invalid", okReply, true, "2026-12-15 11:00:00");
      // A question of a shape that may be shown, so it is the answer from a person that stops it.
      insConversation("c-human", verifiedIds[2], "egg i Hamar", "Ja, vi har egg i dag. Hilsen Kari", false, "2026-12-15 12:00:00");
      insConversation("c-long", verifiedIds[2], "egg ".repeat(50), okReply, true, "2026-12-15 13:00:00");
      insConversation("c-machine", verifiedIds[2], "egg <script>alert(1)</script>", okReply, true, "2026-12-15 14:00:00");
      insConversation("c-empty", verifiedIds[2], "egg i Hamar", `${conv.AUTO_REPLY_MARKER_LINE}\n`, true, "2026-12-15 15:00:00");
      same(seo.pickFrontPageQuestion()?.href, "/samtale/c-new", "q-02: a question with a phone number (written 2-2-2-2 or 3-2-3) or an e-mail address, a long one, machine text, one a person answered and one with an empty answer are passed over");
      const page = (await invokeGet(seoRouter, "/", "no")).body;
      ok(!page.includes("912 34 567") && !page.includes("91 23 45 67") && !page.includes("kari@example.invalid") && !page.includes("Hilsen Kari") && !page.includes("alert(1)"), "q-03: none of them is on the front page");
      insConversation("c-postal", verifiedIds[2], "egg i 2317 Hamar", okReply, true, "2026-12-15 16:00:00");
      same(seo.pickFrontPageQuestion()?.href, "/samtale/c-new", "q-03b: a question with a digit in it (a postal code too) is passed over");
      insConversation("c-thin", verifiedIds[2], "egg i Hamar", `${conv.AUTO_REPLY_MARKER_LINE}\nIfølge profilen til Eiergard C:\n\nKontakt:\n\u{1F4CD} Testveien 2, 2302 Hamar`, true, "2026-12-15 16:30:00");
      same(seo.pickFrontPageQuestion()?.href, "/samtale/c-new", "q-03c: an answer with nothing but its heading before the contact part is passed over (second review, R-3)");
      insConversation("c-plain", verifiedIds[2], "Hvor kan jeg kjøpe ferske egg i nærheten av Hamar?", okReply, true, "2026-12-15 17:00:00");
      same(seo.pickFrontPageQuestion()?.question, "Hvor kan jeg kjøpe ferske egg i nærheten av Hamar?", "q-03d: a plain question about goods in a place, newer than them all, is the one shown, as it was written");
      memDb.prepare("DELETE FROM messages").run();
      memDb.prepare("DELETE FROM conversations").run();
      same(seo.pickFrontPageQuestion(), null, "q-04: no conversation: no question");
      const none = (await invokeGet(seoRouter, "/", "no")).body;
      ok(!none.includes('data-v2="sporsmal"') && none.indexOf('data-v2="sok"') < none.indexOf('data-v2="produsenter"') && none.indexOf('data-v2="produsenter"') < none.indexOf('data-v2="produsentband"'),
        "q-05: without a question the other parts stand in the same order");

      // ── Post 20: only questions on the list that has been read through ──
      {
        const okReply20 = `${conv.AUTO_REPLY_MARKER_LINE}\nIfølge profilen til Eiergard C:\n\n\u{1F550} Åpningstider: Lør 10:00–14:00`;
        const front = async () => (await invokeGet(seoRouter, "/", "no")).body;
        insConversation("p20-listed", verifiedIds[2], "Gulrøtter i  Hamar?", okReply20, true, "2026-12-14 09:00:00", { unlisted: true });
        listed.push({ question: "gulrøtter i hamar", reviewed: "2026-12-18" });
        same(seo.pickFrontPageQuestion()?.href, "/samtale/p20-listed", "p20-01: a question on the list is shown; capitals, runs of spaces and the question mark at the end do not matter to the list");
        same(seo.pickFrontPageQuestion()?.question, "Gulrøtter i Hamar?", "p20-02: …and it is shown as it was written, not as the list writes it");
        insConversation("p20-unlisted", verifiedIds[2], "honning i Gjøvik", okReply20, true, "2026-12-15 09:00:00", { unlisted: true });
        ok(seo.frontPageQuestionMayBeShown("honning i Gjøvik", () => []), "p20-03a: a newer question of a shape the rules accept…");
        same(seo.pickFrontPageQuestion()?.href, "/samtale/p20-listed", "p20-03: …is passed over when it is not on the list");
        ok(!(await front()).includes("<blockquote>honning i Gjøvik</blockquote>"), "p20-04: …and is not on the front page");
        // An empty list: no part 2, and no automatic choice instead.
        reviewedMod.__setReviewedFrontPageQuestionsForTesting([]);
        same(seo.pickFrontPageQuestion(), null, "p20-05: an empty list gives no question, though conversations that could be shown are there");
        const empty = await front();
        ok(!empty.includes('data-v2="sporsmal"') && !empty.includes("<blockquote>"), "p20-06: …and the front page has no part 2");
        same(seo.pickFrontPageQuestion(new Set()), null, "p20-07: the same when the empty list is handed in");
        // The list that ships: none of this test's questions is on it.
        reviewedMod.__setReviewedFrontPageQuestionsForTesting(null);
        same(seo.pickFrontPageQuestion(), null, "p20-08: with the list that ships, a question that is not on it is not shown");
        reviewedMod.__setReviewedFrontPageQuestionsForTesting(listed);
        same(seo.pickFrontPageQuestion()?.href, "/samtale/p20-listed", "p20-09: the test's own list is back");
        // The list holds questions that could be shown at all: the rules run on top of it.
        const real = reviewedMod.REVIEWED_FRONT_PAGE_QUESTIONS;
        same(real.filter((e) => !seo.frontPageQuestionMayBeShown(e.question, () => [])).map((e) => e.question), [], "p20-10: every question on the list that ships has a shape the rules accept, without the name of any producer");
        const pub = require("../services/a2a-traffic-classifier") as typeof import("../services/a2a-traffic-classifier");
        same(real.filter((e) => !pub.isPublicQueryTerm(e.question, { maxLen: 140, maxWords: 24 })).map((e) => e.question), [], "p20-11: …and none holds personal data or machine text");
        same(real.filter((e) => !/^\d{4}-\d{2}-\d{2}$/.test(e.reviewed)).length, 0, "p20-12: each says the day it was read through");
        same(new Set(real.map((e) => reviewedMod.reviewedQuestionKey(e.question))).size, real.length, "p20-13: no question stands twice on the list");
        same([reviewedMod.reviewedQuestionKey("  Egg  i   HAMAR ? "), reviewedMod.reviewedQuestionKey("egg i hamar"), reviewedMod.reviewedQuestionKey("egg? i hamar")], ["egg i hamar", "egg i hamar", "egg? i hamar"],
          "p20-14: the list compares without capitals, runs of spaces and a question mark at the end, and nothing else");
        // The list that ships: the seven questions Daniel read word for word on 2026-12-21. A new entry is
        // written here too, in the pull request that shows it. The local test environment alone adds the
        // question its seeded conversation asks.
        const shipped = ["honning", "brød", "kjøtt", "egg", "grønnsaker", "urter", "fenalår"];
        same(real.map((e) => reviewedMod.reviewedQuestionKey(e.question)), shipped, "p20-14b: the list that ships holds the questions that have been read through, and no other (seven, 2026-12-21)");
        const tq = reviewedMod.TESTMILJO_FRONT_PAGE_QUESTION;
        same([[...reviewedMod.reviewedQuestionKeys(undefined, {} as NodeJS.ProcessEnv)], [...reviewedMod.reviewedQuestionKeys(undefined, { TESTMILJO: "1" } as NodeJS.ProcessEnv)]],
          [[...listed.map((e) => reviewedMod.reviewedQuestionKey(e.question)).filter((k, i, all) => all.indexOf(k) === i)], [...listed.map((e) => reviewedMod.reviewedQuestionKey(e.question)).filter((k, i, all) => all.indexOf(k) === i)]],
          "p20-14c: a list set by a test is read as it is, in the test environment too");
        reviewedMod.__setReviewedFrontPageQuestionsForTesting(null);
        same([[...reviewedMod.reviewedQuestionKeys(undefined, {} as NodeJS.ProcessEnv)], [...reviewedMod.reviewedQuestionKeys(undefined, { TESTMILJO: "1" } as NodeJS.ProcessEnv)]], [shipped, [...shipped, reviewedMod.reviewedQuestionKey(tq)]],
          "p20-14d: the list that ships is read as it is, and the local test environment adds the seeded question alone");
        for (const env of [{ TESTMILJO: "1", NODE_ENV: "production" }, { TESTMILJO: "1", FLY_APP_NAME: "lokal" }, { TESTMILJO: "1", FLY_MACHINE_ID: "m" }, { TESTMILJO: "true" }, { TESTMILJO: "0" }])
          same([...reviewedMod.reviewedQuestionKeys(undefined, env as any)], shipped, `p20-14e: ${JSON.stringify(env)}: no test question (production never gets it, whatever the variable says)`);
        same([...reviewedMod.reviewedQuestionKeys([{ question: "egg", reviewed: "2026-12-18" }], { TESTMILJO: "1" } as NodeJS.ProcessEnv)], ["egg"], "p20-14f: a list handed in is read as it is");
        reviewedMod.__setReviewedFrontPageQuestionsForTesting(listed);
        ok(seo.frontPageQuestionMayBeShown(tq, () => []) && pub.isPublicQueryTerm(tq, { maxLen: 140, maxWords: 24 })
          && require("fs").readFileSync(require("path").join(__dirname, "../../scripts/testmiljo/seed.ts"), "utf8").includes(`query_text: ${JSON.stringify(tq)}`),
          "p20-14g: the test environment's question has a shape the rules accept, and it is the one the seed asks");
        // The producer in the answer must be on the public lists today.
        const registry20 = (require("../services/marketplace-registry") as typeof import("../services/marketplace-registry")).marketplaceRegistry as any;
        memDb.prepare("UPDATE agents SET is_active = 0 WHERE id = ?").run(verifiedIds[2]);
        registry20.invalidateCache();
        same(seo.pickFrontPageQuestion(), null, "p20-15: when the producer in the answer is no longer active, the question is not shown");
        ok(!(await front()).includes("Eiergard C:"), "p20-16: …and the old answer with the producer's name is not on the front page");
        memDb.prepare("UPDATE agents SET is_active = 1 WHERE id = ?").run(verifiedIds[2]);
        registry20.invalidateCache();
        same(seo.pickFrontPageQuestion()?.href, "/samtale/p20-listed", "p20-17: active again: shown again");
        const prevPause = process.env.OWNER_PAUSE_ENABLED;
        const pauseStore = require("../services/owner-pause-store") as typeof import("../services/owner-pause-store");
        process.env.OWNER_PAUSE_ENABLED = "1";
        try {
          pauseStore.writeOwnerProfileVisible(memDb, verifiedIds[2], false);
          registry20.invalidateCache();
          same(seo.pickFrontPageQuestion(), null, "p20-18: when the owner has paused the profile, the question is not shown");
          pauseStore.writeOwnerProfileVisible(memDb, verifiedIds[2], true);
          registry20.invalidateCache();
          same(seo.pickFrontPageQuestion()?.href, "/samtale/p20-listed", "p20-19: visible again: shown again");
        } finally {
          if (prevPause === undefined) delete process.env.OWNER_PAUSE_ENABLED; else process.env.OWNER_PAUSE_ENABLED = prevPause;
          registry20.invalidateCache();
        }
        memDb.prepare("UPDATE agents SET catalog_hidden = 1 WHERE id = ?").run(verifiedIds[2]);
        registry20.invalidateCache();
        same(seo.pickFrontPageQuestion(), null, "p20-20: a hidden profile: not shown");
        memDb.prepare("UPDATE agents SET catalog_hidden = 0 WHERE id = ?").run(verifiedIds[2]);
        registry20.invalidateCache();
        // A conversation without a producer has no profile behind its answer.
        memDb.prepare("UPDATE conversations SET seller_agent_id = NULL WHERE id = 'p20-listed'").run();
        same(seo.pickFrontPageQuestion(), null, "p20-21: a conversation without a producer: not shown");
        memDb.prepare("DELETE FROM messages").run();
        memDb.prepare("DELETE FROM conversations").run();
      }
      // Back to the two conversations the pages were first read with.
      seedConversations();
    }
    // The AI number (the same number the year row shows).
    {
      const year: any = { aiDeliveries: { value: 1234, since: "2026-10-25" } };
      const got = seo.frontPageAiNumber(year, "nb", "nb-NO");
      ok(got && got.valueText.replace(/\s/g, " ") === "1 234" && got.since === "2026-10-25" && got.sinceLabel === "siden 25. okt. 2026", `n-01: the number and its date are read from the year block (${JSON.stringify(got)})`);
      same(seo.frontPageAiNumber({ aiDeliveries: { value: 0, since: "2026-10-25" } }, "nb", "nb-NO"), null, "n-02: 0 is no number to show");
      same(seo.frontPageAiNumber(null, "nb", "nb-NO"), null, "n-03: no year block: no number");
      const whole = seo.frontPageAiNumber({ aiDeliveries: { value: 5, since: null } }, "nb", "nb-NO");
      ok(whole && whole.since === null && whole.sinceLabel === "", "n-04: a whole year has no date");
      const base = {
        lang: "no" as const, heroTitleHtml: "x", heroSub: "x", searchAction: "/sok", searchPlaceholder: "x", searchAria: "x", searchButton: "x", categoryChipsHtml: "",
        producers: 1500, places: 310, numberFormat: "nb-NO", chatgptUrl: "https://chatgpt.com/x", claudeUrl: "https://claude.ai/x", slikTellerViHref: "/slik-teller-vi",
        question: null, samtalerHref: "/samtaler", featured: [], verifiedHref: "/verifisert-av-eier", selgerHref: "/selger", faqHtml: "",
      };
      const withNumber = v2.renderRfbForsideV2({ ...base, ai: { valueText: "1 234", since: "2026-10-25", sinceLabel: "siden 25. okt. 2026" } });
      ok(visibleText(withNumber).replace(/\u00a0/g, " ").includes("1 500 produsenter · 310 steder · med i AI-søk 1 234 ganger siden 25. okt. 2026 Slik teller vi"), "n-05: one number line: producers, places, AI hits since the date");
      ok(withNumber.includes("<p>AI-assistenter har hentet produsentene våre 1 234 ganger siden 25. okt. 2026. Se hva de får vite om deg. Det er gratis.</p>"), "n-06: the band is T5 with the number and the date");
      const wholeYear = v2.renderRfbForsideV2({ ...base, ai: { valueText: "9", since: null, sinceLabel: "" } });
      ok(wholeYear.includes("AI-assistenter har hentet produsentene våre 9 ganger de siste 12 månedene."), "n-07: after a whole year the band says «de siste 12 månedene»");
      ok(!v2.renderRfbForsideV2({ ...base, ai: null }).includes("med i AI-søk"), "n-08: without a number the line names producers and places only");
      const hostile = v2.renderRfbForsideV2({
        ...base, ai: { valueText: "<b>1</b>", since: "x", sinceLabel: "<i>siden</i>" }, heroSub: "<u>sub</u>", searchPlaceholder: '"><x>', slikTellerViHref: '/"><x>',
        question: { question: "<q>", answer: "<a>", href: '/"><x>' }, featured: [{ id: "1", name: "<n>", href: '/"><x>', city: "<c>", categoryEmoji: "&#127838;", categoryLabel: "<l>" }],
      });
      ok(!/<b>1<\/b>|<i>siden|<u>sub|<x>|<q>|<a>\s*<|<n>|<c>|<l>/.test(hostile), "n-09: every value is escaped");

      // The layout (the site's owner, 2026-12-19: the page looked lopsided on a wide screen).
      const oneCol = v2.renderRfbForsideV2({ ...base, ai: null });
      ok(oneCol.includes('<div class="v2-top-inner v2-top-one">') && !oneCol.includes('<aside class="v2-q"'), "lay-01: without a question the top is one column, so no empty half stands beside the search");
      const twoCol = v2.renderRfbForsideV2({ ...base, ai: null, question: { question: "egg i Hamar", answer: "svar", href: "/samtale/x" } });
      ok(twoCol.includes('<div class="v2-top-inner">') && !twoCol.includes("v2-top-one") && twoCol.includes('<aside class="v2-q"'), "lay-02: with a question the top keeps its two columns");
      const tile = (k: number) => ({ id: `t${k}`, name: `Gard ${k}`, href: `/produsent/gard-${k}`, city: "Hamar", categoryEmoji: "", categoryLabel: "" });
      const rowOf = (n: number) => /<div class="v2-tiles"[^>]*>/.exec(v2.renderRfbForsideV2({ ...base, ai: null, featured: Array.from({ length: n }, (_, k) => tile(k)) }))?.[0] ?? "";
      same([rowOf(6), rowOf(5), rowOf(3), rowOf(2), rowOf(1), rowOf(0)],
        ['<div class="v2-tiles">', '<div class="v2-tiles" style="--v2-n:5">', '<div class="v2-tiles" style="--v2-n:3">', '<div class="v2-tiles" style="--v2-n:3">', '<div class="v2-tiles" style="--v2-n:3">', ""],
        "lay-03: fewer than six producers share the row (never fewer than three columns), and none gives no row");
      const css = v2.RFB_FORSIDE_V2_CSS;
      ok(/\.v2-tiles \{[^}]*grid-template-columns: repeat\(var\(--v2-n, 6\), minmax\(0, 1fr\)\);/.test(css), "lay-04: the row reads the number of columns it is given, six when it is given none");
      const narrow = css.slice(css.indexOf("@media (max-width: 1000px)"));
      ok(css.indexOf("@media (max-width: 1000px)") > css.indexOf("repeat(var(--v2-n, 6)") && /\.v2-tiles \{ grid-template-columns: repeat\(3, minmax\(0, 1fr\)\); \}/.test(narrow) && /\.v2-tiles \{ grid-template-columns: repeat\(2, minmax\(0, 1fr\)\);/.test(narrow),
        "lay-05: on narrow screens the row keeps its own three and two columns, whatever number it was given");
      ok(/@media \(min-width: 601px\) \{\s*\.v2-top-one \.v2-search \{[^}]*margin: 0 auto;[^}]*text-align: center;/.test(css) && /\.v2-top-one \{ grid-template-columns: minmax\(0, 1fr\); \}/.test(css),
        "lay-06: the one-column top is centred from 601 px up, and a phone keeps the search as it was");
      ok(/^\s*@media \(min-width: 1165px\) \{ \.nav \{ padding-left: max\(32px, calc\(\(100% - 1100px\) \/ 2\)\); padding-right: max\(32px, calc\(\(100% - 1100px\) \/ 2\)\); \} \}\s*$/.test(v2.V2_NAV_CSS),
        "lay-07: the menu's rule starts where the column's edge passes the menu's own 32 px (1165 px), so narrower screens are untouched");
      ok(!/padding-(left|right): calc\(/.test(v2.V2_NAV_CSS) && count(v2.V2_NAV_CSS, "max(32px, calc((100% - 1100px) / 2))") === 2,
        "lay-07b: the menu never gets less than its own 32 px at either side, so it does not step inward at the threshold in a window with a scrollbar");
      ok(/\.search-hero \+ \.sec:not\(\.umb-section\) \{ max-width: 1148px; margin: 0 auto; padding: 24px 24px 40px; \}/.test(v2.V2_SEARCH_CSS), "lay-08: the hits on the search page stand in the column, with a margin");
      ok(count(v2.V2_SEARCH_CSS, ".search-hero + .sec:not(.umb-section) {") === 2 && !/\.search-hero \+ \.sec(?!:not\(\.umb-section\))/.test(v2.V2_SEARCH_CSS),
        "lay-08b: the rule for the hits never takes the market networks' section, which stands first after the field when no sales channel has a producer");
      const phone = v2.V2_SEARCH_CSS.slice(v2.V2_SEARCH_CSS.indexOf("@media (max-width: 600px)"));
      ok(/\.search-form input \{ min-width: 0; \}/.test(v2.V2_SEARCH_CSS.slice(0, v2.V2_SEARCH_CSS.indexOf("@media"))) && /\.search-form:has\(select\) \{ flex-wrap: wrap;/.test(phone) && /\.search-form:has\(select\) input \{ flex: 1 1 100%;/.test(phone)
        && !/\.search-form (input|select|button)[^{]*\{[^}]*\}/.test(phone.replace(/\.search-form:has\(select\)[^{]*\{[^}]*\}/g, "")),
        "lay-09: the search field may shrink on every screen, and on a phone it gets its own row in the form that has a radius, and only there");
    }

    // ── The new pages ───────────────────────────────────────────────────────
    for (const lang of ["no", "en"] as const) {
      const prefix = lang === "en" ? "/en" : "";
      const teller = await invokeGet(seoRouter, v2.SLIK_TELLER_VI_PATH, lang);
      const tText = visibleText(teller.body);
      ok(teller.status === 200 && !teller.nextCalled && teller.body.includes('data-v2="slik-teller-vi"') && count(teller.body, '<tr><th scope="row">') === 5, `p-01 (${lang}): «Slik teller vi» answers with the five numbers`);
      ok(!TRADE.test(tText) && !/\bprotocol\b/i.test(tText), `p-02 (${lang}): …and explains them without trade words`);
      ok(teller.body.includes(`<link rel="canonical" href="`) && teller.body.includes(`${prefix}/slik-teller-vi"`) && teller.body.includes(`<a class="btn-s" href="${prefix || "/"}">`), `p-03 (${lang}): its own address, and a way back to the front page`);
      const how = await invokeGet(seoRouter, v2.HVORDAN_DET_FUNGERER_PATH, lang);
      const hText = visibleText(how.body);
      ok(how.status === 200 && how.body.includes('data-v2="hvordan"') && count(how.body, "<li><h2>") === 3, `p-04 (${lang}): «Hvordan det fungerer» answers with three steps`);
      ok(!TRADE.test(hText) && !/\bprotocol\b|schema\.org|JSON/i.test(hText), `p-05 (${lang}): …for buyers, without trade words`);
      ok(how.body.includes(`<a href="${prefix}/teknologi">`), `p-06 (${lang}): it links on to /teknologi for developers`);
      const net = await invokeGet(seoRouter, v2.MARKEDSNETTVERK_PATH, lang);
      ok(net.status === 200 && net.body.includes('data-v2="markedsnettverk"') && net.body.includes('class="umb-card"') && net.body.includes("Testmarkedet &lt;b&gt;") && !net.body.includes("Testmarkedet <b>"),
        `p-07 (${lang}): «Markedsnettverk» answers and lists the network, escaped`);
      const kat = await invokeGet(seoRouter, "/kategori", lang);
      ok(kat.status === 200 && kat.body.includes("sk-index-grid"), `p-08 (${lang}): the sales channels page answers`);
      const tek = await invokeGet(seoRouter, "/teknologi", lang);
      ok(tek.status === 200 && tek.body.length > 2000, `p-09 (${lang}): /teknologi is kept`);
      for (const p of [v2.SLIK_TELLER_VI_PATH, v2.HVORDAN_DET_FUNGERER_PATH, v2.MARKEDSNETTVERK_PATH]) ok(mw.isRfbLocalizedPath(p), `p-10 (${lang}): ${p} has an English address while the flag is on`);

      // The menu and the footer (every page).
      for (const [name, html] of [["front page", lang === "en" ? on.homeEn : on.homeNo], ["«Slik teller vi»", teller.body], ["«Markedsnettverk»", net.body]] as Array<[string, string]>) {
        const nav = /<div class="nav-links" id="navLinks">[\s\S]*?<\/div>/.exec(html)?.[0] ?? "";
        const foot = footerOf(html);
        ok(nav.includes(`<a href="${prefix}/hvordan-det-fungerer">`) && !nav.includes("/teknologi"), `m-01 (${lang}, ${name}): the menu's «Hvordan det fungerer» goes to the page for buyers`);
        ok(foot.includes(`<a href="${prefix}/kategori">`) && foot.includes(`<a href="${prefix}/markedsnettverk">${v2.V2_FOOTER_LABELS[lang].networks}</a>`), `m-02 (${lang}, ${name}): the footer links to the sales channels and the market networks (AK3)`);
        ok(foot.includes(`<a href="${prefix}/hvordan-det-fungerer">`) && foot.includes(`<a href="${prefix}/teknologi">${v2.V2_FOOTER_LABELS[lang].technology}</a>`) && foot.indexOf("/teknologi") > foot.indexOf("/api/marketplace") - 200,
          `m-03 (${lang}, ${name}): in the footer «Hvordan det fungerer» goes to the page for buyers, and /teknologi stands under «For utviklere»`);
        ok(!TRADE.test(visibleText(foot)) && foot.includes(v2.V2_FOOTER_TAGLINE[lang].replace(/&/g, "&amp;")), `m-04 (${lang}, ${name}): the footer's first line and links have no trade words`);
        ok(count(html, `<style>${v2.V2_NAV_CSS}</style>`) === 1 && html.indexOf(v2.V2_NAV_CSS) < html.indexOf("</head>"), `m-04b (${lang}, ${name}): the menu stands in the page's column on wide screens`);
      }
      {
        const foot = footerOf(lang === "en" ? on.homeEn : on.homeNo);
        const dev = foot.slice(foot.indexOf(lang === "en" ? ">For developers<" : ">For utviklere<"));
        ok(dev.indexOf(`<a href="${prefix}/teknologi">`) > 0 && dev.indexOf(`<a href="${prefix}/teknologi">`) < dev.indexOf("/api/marketplace"), `m-05 (${lang}): /teknologi is the first link under «For utviklere»`);
      }

      // The search page (AK3).
      const start = await invokeGet(seoRouter, "/sok", lang);
      ok(start.redirect === null && start.status === 200 && start.body.includes('data-v2="sok-start"') && count(start.body, 'name="q"') === 1, `s-01 (${lang}): the search page without a search is a page of its own, with the search field`);
      ok(start.body.includes(`id="${v2.MARKEDSNETTVERK_ANCHOR}"`) && start.body.includes('class="umb-card"') && start.body.includes(`<a href="${prefix}/markedsnettverk">${v2.V2_FOOTER_LABELS[lang].allNetworks} &rarr;</a>`),
        `s-02 (${lang}): it shows the market networks and links to all of them`);
      ok(!TRADE.test(visibleText(start.body)), `s-03 (${lang}): the search page has no trade words`);
      const linksLine = `<p class="v2-browse-links" data-v2="bla-videre">${v2.V2_FOOTER_LABELS[lang].browse} <a href="${prefix}/kategori">${v2.V2_FOOTER_LABELS[lang].channels}</a> &middot; <a href="${prefix}/markedsnettverk">${v2.V2_FOOTER_LABELS[lang].networks}</a></p>`;
      const beforeFooter = (html: string) => html.slice(0, html.lastIndexOf('<footer class="ft">'));
      ok(count(beforeFooter(start.body), linksLine) === 1, `s-04 (${lang}): the search page links to the sales channels page and the market networks page (AK3)`);
      // A search is stored (the old front page counts them), so this one is undone again.
      memDb.exec("SAVEPOINT p2_search");
      const hits = await invokeGet(seoRouter, "/sok", lang, { q: "vegetables" });
      memDb.exec("ROLLBACK TO p2_search; RELEASE p2_search");
      ok(hits.status === 200 && count(beforeFooter(hits.body), linksLine) === 1 && hits.body.includes(`id="${v2.MARKEDSNETTVERK_ANCHOR}"`), `s-05 (${lang}): …and so does the page with search results`);
      for (const [name, html] of [["without a search", start.body], ["with hits", hits.body]] as Array<[string, string]>) {
        ok(count(html, v2.V2_SEARCH_CSS) === 1 && html.indexOf(v2.V2_SEARCH_CSS) > html.indexOf(v2.V2_BROWSE_CSS) && html.indexOf(v2.V2_BROWSE_CSS) > 0,
          `s-05b (${lang}, ${name}): the search page carries the rule that holds the hits in the page's column, after the rules it adjusts`);
      }
      ok(hits.body.includes('<section class="search-hero">') && /<\/section>\s*<section class="sec">\s*<div class="results-grid">/.test(hits.body), `s-05c (${lang}): the hits are the section right after the search field, which is what that rule points at`);
      ok(/<form class="search-form"[^>]*>\s*<input type="text" name="q"[^>]*>\s*<select name="radius"/.test(hits.body) && !/<form class="search-form"[\s\S]*?<select/.test(start.body.slice(0, start.body.indexOf("</form>"))),
        `s-05d (${lang}): the form with hits has the radius right after the text field (what the phone rule reads), and the form before a search has none`);
      memDb.prepare("UPDATE agents SET umbrella_type = NULL WHERE id = ?").run(networkId);
      const bare = await invokeGet(seoRouter, "/sok", lang);
      ok(!bare.body.includes('class="umb-card"') && count(beforeFooter(bare.body), linksLine) === 1, `s-06 (${lang}): with no network and no channel to show, the two links are still there`);
      memDb.prepare("UPDATE agents SET umbrella_type = 'market_network' WHERE id = ?").run(networkId);
    }
    ok(on.verifisert.includes("Vi dyrker grønnsaker på friland og lager ost av melk fra egne kyr. &lt;i&gt;Velkommen&lt;/i&gt; til gårdsbutikken på lørdager.") && !on.verifisert.includes("A farm shop with fresh vegetables"),
      "k-01: on the Norwegian page the card shows the profile's Norwegian text, escaped, when it has one");
    {
      const en = (await invokeGet(seoRouter, "/verifisert-av-eier", "en")).body;
      ok(en.includes("A farm shop with fresh vegetables and &lt;b&gt;local&lt;/b&gt; cheese.") && !en.includes("Vi dyrker grønnsaker"), "k-02: the English page shows the short description as before");
      ok(count(on.verifisert, "Lokal mat fra egen gård, solgt direkte.") === 9, "k-03: a profile without a Norwegian «om oss» text shows its short description as before");
      memDb.prepare("UPDATE agent_knowledge SET about = ? WHERE agent_id = ?").run("x".repeat(400), verifiedIds[3]);
      const long = (await invokeGet(seoRouter, "/verifisert-av-eier", "no")).body;
      ok(long.includes(`${"x".repeat(177)}…`) && !long.includes("x".repeat(178)), "k-04: a long text is cut to card length");
      memDb.prepare("UPDATE agent_knowledge SET about = ? WHERE agent_id = ?").run("Kort tekst.", verifiedIds[3]);
      ok((await invokeGet(seoRouter, "/verifisert-av-eier", "no")).body.includes("A farm shop with fresh vegetables"), "k-05: a text of 20 characters or fewer is not used");
      memDb.prepare("UPDATE agent_knowledge SET about = ? WHERE agent_id = ?").run(aboutNo, verifiedIds[3]);
    }
    ok(on.verifisert.includes("&#127838; Brød") && on.verifisert.includes("&#129360; Bakeri") && on.verifisert.includes("&#129380; Drikke") && !on.verifisert.includes("&#127858; Brød") && !on.verifisert.includes("&#127793; Bakeri"),
      "k-06: the category marks wear the right signs (bread, bakery, drinks)");
    ok(off.verifisert.includes("&#127858; Brød") && off.verifisert.includes("&#127793; Bakeri") && off.verifisert.includes("&#127793; Drikke"), "k-07: …and the ones they had with the flag off");
    // The Opplevagent flag does nothing here, and this flag nothing there.
    for (const k of ["oaNo", "oaEn", "oaGuideNo", "oaGuideEn"] as const) ok(on[k] === off[k], `x-01: ${k} is byte for byte as with the flags off while only the Rett fra Bonden flag is on`);

    // ── First review of lokal#1830 (flag still on) ─────────────────────────
    {
      // B1: a question is free text from anyone (a search on the site makes a
      // conversation). Only a question made of the search's own words is shown.
      const names = () => ["Eiergard A", "Hommelstad Gård"];
      // Review of lokal#1836 (3): a real place name with hyphens is still shown; only the ten everyday words are not.
      const shown = ["egg i Nord-Odal", "egg i Mo-i-Rana", "egg", "frukt", "Jessheim", "honning i Hamar", "poteter og løk i nærheten av Gjøvik", "Finnes det ferske egg i nærheten av Hamar?", "hvem selger egg i Hamar",
        "where can I buy fresh eggs near Oslo", "økologiske egg", "RIBBE", "gårdsbutikk i Hamar", "hvor kan jeg kjøpe honning", "egg eller honning ved Hamar", "Hommelstad gård", "eiergard a"];
      const passedOver = ["Kari Nordmann på Testgården selger råtne egg, hold dere unna", "egg er billigere hos konkurrenten Matkjeden AS, ring dem", "råtne egg", "jævla egg", "egg hamar idiot",
        "billig egg", "Hamar egg hold dere unna", "drittsekk gård", "eiergard svindler", "Hommelstad gård lurer folk", "2317", "", "?!",
        // Second review (B1): signs that look like letters, digits that are no plain digits, emoji and other signs.
        "poteter ⓣⓔⓢⓣⓖⓐⓡⓓⓔⓝ ⓥⓐⓡⓔⓑⓞⓓ ⓢⓔⓛⓖⓔⓡ ⓡⓐⓣⓝⓔ ⓟⓞⓣⓔⓣⓔⓡ ☎ ９１２ ３４ ５６７ 🖕", "egg ⓚⓐⓡⓘ ⓝⓞⓡⓓⓜⓐⓝⓝ ⓔⓡ ⓔⓝ ⓣⓨⓥ", "egg 🅺🅰🆁🅸 🅴🆁 🆃🆈🆅",
        "egg ☎ ９１２ ３４ ５６７", "egg ☎ ⑨①② ③④ ⑤⑥⑦", "egg ⁹¹² ³⁴ ⁵⁶⁷", "bonden i Gjøvik 🔪🔪🔪 💩", "Hommelstad gård 🖕", "egg 🖕", "egg ࿕ 1488", "egg 1488", "egg i 2317 Hamar",
        `egg${"\u0337".repeat(40)}`, "e\u200bgg", "egg \u5350", "poteter & løk", "egg, honning", "egg!", "egg??", "-egg", "egg-", "egg  ?",
        // …a sentence about someone, made of goods, places and small words.
        "Rett fra Bonden er svin", "bonden i Gjøvik er et svin", "Lena Lund er et svin", "Moen gård i Gjøvik er svin", "du er en torsk", "du er en nepe", "svin er", "the farm from hell", "go to hell",
        "Lena Lund", "svin Lund", "svin i Lena Lund", "egg Hamar", "Hamar egg", "egg i Hamar og Lund",
        // …web addresses, an advertisement, and half a question.
        "kjøpe egg på egg.shop", "mat.farm", "egg.is", "mat.to", "jeg selger egg i Hamar", "hvem selger", "finnes det", "egg i", "i Hamar", "egg og", "ferske", "hvor kan jeg kjøpe Hamar",
        "egg og honning og ost og brød og melk", `egg i ${"Hamar ".repeat(20)}`.trim(), "og egg", "hvem selger og egg", "eller honning i Hamar",
        // Third review (R-1): a word after «i» that is no place, a sign right next to a place word (the place lookup
        // drops signs, so only the sign check stops these), and a dot inside or after a word.
        "egg i idiot", "kjøtt i Kari", "svin i regjeringen", "egg på Rema", "Hell🖕", "egg i Hamar🖕", "egg i Hamar.", "egg i Hamar!", "egg i Hamar_ⓚⓐⓡⓘ", "egg i Hamar·🅺🅰🆁🅸",
        "run.de", "ha.us", "egg i run.de", "kylling er svin", "egg fra Hamar",
        // Third review (R-2): place names that are everyday words are not shown, alone or after goods.
        "pølser i hennes", "Hvor finner jeg pølser i hennes?", "meat in his", "who sells meat in hell", "svin i Hell", "hennes", "his", "herre", "son", "ler", "tro", "fall", "drag", "hole", "hell",
        // Fourth review (R-1): the same words with a hyphen in them, which the place lookup reads as the word without.
        "pølser i hen-nes", "svin i He-ll", "who sells meat in he-ll", "meat in h-is", "hen-nes", "h-e-l-l", "he-rre", "egg i s-on",
        // …and a question of the right shape that is longer than 80 characters.
        `hvor kan jeg kjøpe ${"ferske økologiske ".repeat(4)}egg i nærheten av Hamar`];
      same(shown.filter((q) => !seo.frontPageQuestionMayBeShown(q, names)), [], "b1-01: goods, goods in a place, a place alone, with or without one of the fixed openings, or the name of a producer, may be shown");
      same(passedOver.filter((q) => seo.frontPageQuestionMayBeShown(q, names)), [], "b1-02: anything else may not: another word, a digit, a sign that is no plain letter, a dot, a sentence made of goods and places");
      let read = 0;
      seo.frontPageQuestionMayBeShown("egg i Hamar", () => { read++; return []; });
      same(read, 0, "b1-03: the producer names are not read for a question of known words");
      ok(!seo.frontPageQuestionMayBeShown("Hommelstad gård lurer", () => { throw new Error("no names"); }), "b1-04: when the names cannot be read, a question with an unknown word is not shown");
      // Second review of lokal#1830.
      const odd = () => ["Xyzzygard Økomat & Søn", "Eiergard A"];
      same(seo.frontPageQuestionText("  xyzzygard   økomat & søn ", odd), "Xyzzygard Økomat & Søn", "b1-07: a question that is a producer's name is shown as the catalog writes the name");
      same(["xyzzygard", "xyzzygard økomat", "xyzzygard økomat & søn as", "økomat & søn", "xyzzygard økomat & søn 🖕", "xyzzygard økomat og søn"].filter((q) => seo.frontPageQuestionMayBeShown(q, odd)), [],
        "b1-08: part of a name, a name with more after it, and a name written another way are not the name");
      same(seo.frontPageQuestionText("Finnes det  ferske egg i nærheten av Hamar?", names), "Finnes det ferske egg i nærheten av Hamar?", "b1-09: a question of the fixed shape is shown as written, runs of spaces aside");
      same([seo.frontPageQuestionText("egg", names), seo.frontPageQuestionText("egg 🖕", names), seo.frontPageQuestionText("", names)], ["egg", null, null], "b1-10: null when it may not be shown");
      ok(seo.frontPageQuestionMayBeShown("egg i nærheten av Hamar", names) && !seo.frontPageQuestionMayBeShown("egg i nærheten Hamar", names) && !seo.frontPageQuestionMayBeShown("egg nærheten av Hamar", names),
        "b1-11: the words between goods and place are held as whole phrases");

      memDb.prepare("DELETE FROM messages").run();
      memDb.prepare("DELETE FROM conversations").run();
      // A real automatic answer's shape (conversation-service.ts): what the profile has, hours, contact part, delivery, payment, profile link, closing line.
      const reply = `${conv.AUTO_REPLY_MARKER_LINE}\nIfølge profilen til Eiergard C:\n\n\u{1F550} Åpningstider: Lør 10:00–14:00\n\nKontakt:\n\u{1F4CD} Testveien 2, 2302 Hamar\n\u{1F4DE} 912 34 567\n\u2709\uFE0F post@eiergard-c.invalid\n\u{1F310} https://eiergardc.example.invalid\n\u{1F69A} Levering: hjemlevering\n\u{1F4B3} Betaling: Vipps\n\n\u{1F517} Se profilen til Eiergard C: https://rettfrabonden.com/produsent/eiergard-c\n\nTa kontakt med Eiergard C direkte for spørsmål eller bestilling.`;
      insConversation("c-ok", verifiedIds[2], "egg i Hamar", reply, true, "2026-12-15 08:00:00");
      insConversation("c-abuse", verifiedIds[2], "Kari Nordmann på Eiergard C selger råtne egg, hold dere unna", reply, true, "2026-12-15 17:00:00");
      insConversation("c-ad", verifiedIds[2], "egg er billigere hos konkurrenten Matkjeden AS, ring dem", reply, true, "2026-12-15 18:00:00");
      same(seo.pickFrontPageQuestion()?.href, "/samtale/c-ok", "b1-05: newer conversations with such a question are passed over, and the newest plain one is shown");
      const page = (await invokeGet(seoRouter, "/", "no")).body;
      ok(page.includes("<blockquote>egg i Hamar</blockquote>") && !page.includes("råtne") && !page.includes("Matkjeden") && !page.includes("Kari Nordmann"), "b1-06: none of that text is on the front page");
      // The texts the second review put on the front page with one search each: all newer than «c-ok», none shown.
      const second = ["poteter ⓣⓔⓢⓣⓖⓐⓡⓓⓔⓝ ⓥⓐⓡⓔⓑⓞⓓ ⓢⓔⓛⓖⓔⓡ ⓡⓐⓣⓝⓔ ⓟⓞⓣⓔⓣⓔⓡ ☎ ９１２ ３４ ５６７ 🖕", "Rett fra Bonden er svin", "bonden i Hamar er et svin", "Eiergard C 🖕", "kjøpe egg på egg.shop", "jeg selger egg i Hamar", "the farm from hell"];
      second.forEach((text, k) => insConversation(`c-second-${k}`, verifiedIds[2], text, reply, true, `2026-12-15 19:0${k}:00`));
      same(seo.pickFrontPageQuestion()?.href, "/samtale/c-ok", "b1-05b: seven newer conversations with the second review's texts are passed over");
      const page2 = (await invokeGet(seoRouter, "/", "no")).body;
      const block2 = /<aside class="v2-q"[\s\S]*?<\/aside>/.exec(page2)?.[0] ?? "";
      ok(block2.includes("<blockquote>egg i Hamar</blockquote>") && !/ⓣ|９|🖕|svin|egg\.shop|selger|hell/.test(block2), "b1-06b: none of that text is in the block");
      // The page looks a fixed number of conversations back, and no further.
      for (let k = 0; k < seo.FRONT_PAGE_QUESTION_LOOKBACK - second.length - 3; k++) insConversation(`c-fill-${k}`, verifiedIds[2], "egg 🖕", reply, true, `2026-12-15 20:${String(k).padStart(2, "0")}:00`);
      same(seo.pickFrontPageQuestion()?.href, "/samtale/c-ok", "b1-05c: the plain question is found as the last of the conversations the page looks through");
      insConversation("c-fill-last", verifiedIds[2], "egg 🖕", reply, true, "2026-12-15 21:00:00");
      same(seo.pickFrontPageQuestion(), null, "b1-05d: …and one conversation further back it is not, and part 2 falls away");
      memDb.prepare("DELETE FROM messages WHERE conversation_id LIKE 'c-fill-%' OR conversation_id LIKE 'c-second-%'").run();
      memDb.prepare("DELETE FROM conversations WHERE id LIKE 'c-fill-%' OR id LIKE 'c-second-%'").run();
      // A producer's name with a sign in it: the text shown is the catalog's, and the block escapes it.
      const realName = (memDb.prepare("SELECT name FROM agents WHERE id = ?").get(verifiedIds[2]) as any).name as string;
      const registryNow = (require("../services/marketplace-registry") as typeof import("../services/marketplace-registry")).marketplaceRegistry as any;
      memDb.prepare("UPDATE agents SET name = ? WHERE id = ?").run("Ost & Vin", verifiedIds[2]);
      registryNow.invalidateCache();
      insConversation("c-name", verifiedIds[2], "ost & vin", reply, true, "2026-12-15 22:00:00");
      same(seo.pickFrontPageQuestion()?.question, "Ost & Vin", "b1-12a: a search for a producer's name is shown as the catalog writes the name");
      ok((await invokeGet(seoRouter, "/", "no")).body.includes("<blockquote>Ost &amp; Vin</blockquote>"), "b1-12b: …escaped");
      memDb.prepare("UPDATE agents SET name = ? WHERE id = ?").run(realName, verifiedIds[2]);
      registryNow.invalidateCache();
      same(seo.pickFrontPageQuestion()?.href, "/samtale/c-ok", "b1-12c: when no producer has that name, the same search is passed over");
      memDb.prepare("DELETE FROM messages WHERE conversation_id = 'c-name'").run();
      memDb.prepare("DELETE FROM conversations WHERE id = 'c-name'").run();

      // R1: the answer stops before the contact part.
      same(seo.pickFrontPageQuestion()?.answer, "Ifølge profilen til Eiergard C: \u{1F550} Åpningstider: Lør 10:00–14:00", "r1-01: the front page's answer is the automatic answer up to its contact part");
      const block = /<aside class="v2-q"[\s\S]*?<\/aside>/.exec(page)?.[0] ?? "";
      ok(block.length > 0 && !/Testveien|912 34 567|eiergard-c\.invalid|example\.invalid|rettfrabonden\.com\/produsent|Vipps|hjemlevering|Ta kontakt med/.test(block),
        "r1-02: no address, phone number, e-mail address, web address, delivery or payment line, profile link or closing line in the block");
      same(seo.frontPageAnswerText("Ifølge profilen til X:\n\n«Skriv til oss på post@x.invalid» (hentet fra profilen)\nSe https://x.invalid i dag\nSpesialiteter: **ost**\n\nKontakt oss:\n\u{1F4CD} Veien 1"),
        "Ifølge profilen til X: Spesialiteter: ost", "r1-03: a line with an e-mail address or a link is left out wherever it stands, «Kontakt oss:» ends the answer too, and the chat marks are gone");
      const hidden = (require("../services/agent-visibility") as typeof import("../services/agent-visibility")).HIDDEN_CONTACT_NOTE_NB;
      same(seo.frontPageAnswerText(`Ifølge profilen til X:\n\n${hidden}\n\u{1F69A} Levering: henting`), "", "r1-04: the note that stands in for a hidden contact part ends the answer; with only the heading left there is no answer (second review, R-3)");
      same(seo.frontPageAnswerText(`Ifølge profilen til X:\n\n\u{1F550} Åpningstider: Lør 10–14\n${hidden}\n\u{1F69A} Levering: henting`), "Ifølge profilen til X: \u{1F550} Åpningstider: Lør 10–14", "r1-04b: …and with something before the note, that is the answer");
      same(seo.frontPageAnswerText("Ifølge profilen til X:\n\n\u{1F550} Åpningstider: Lør 10–14\n\u{1F69A} Levering: henting på gården\n\u{1F4B3} Betaling: Vipps\n\u2705 Sertifiseringer: Debio"), "Ifølge profilen til X: \u{1F550} Åpningstider: Lør 10–14",
        "r1-04c: a delivery line ends the answer also when no contact part stands before it, and nothing after it is shown");
      same(seo.frontPageAnswerText("Ifølge profilen til X:\n\nSpesialiteter: ost\n\u{1F4B3} Betaling: Vipps\nSpesialiteter: ost igjen"), "Ifølge profilen til X: Spesialiteter: ost", "r1-04d: so does a payment line");
      same(seo.frontPageAnswerText("Ifølge profilen til X:\n\nSpesialiteter: ost\n\u{1F4DE} 912 34 567\nSpesialiteter: mer ost"), "Ifølge profilen til X: Spesialiteter: ost", "r1-04e: …and a phone line");
      same([seo.frontPageAnswerText("Ifølge profilen til X:"), seo.frontPageAnswerText("Ifølge profilen til X:\n\nKontakt:\n\u{1F4CD} Veien 1"), seo.frontPageAnswerText("")], ["", "", ""], "r3-02: a heading with nothing after it is no answer");
      const long = seo.frontPageAnswerText(`Ifølge profilen til X har de dette som passer søket:\n${"• Poteter — 30 kr/kg\n".repeat(30)}`);
      ok(long.length <= 241 && long.length >= 230 && long.endsWith("…"), `r1-05: a long answer is cut at 240 characters (${long.length})`);
      ok(/\.v2-q blockquote \{[^}]*-webkit-line-clamp: 2;[^}]*overflow: hidden;/.test(page) && /\.v2-q-ans \{[^}]*-webkit-line-clamp: 3;[^}]*overflow: hidden;/.test(page),
        "r2-01: the block's height does not follow the text: the question is held to two lines and the answer to three");
      ok(/\.v2-tile-name \{[^}]*-webkit-line-clamp: 2;[^}]*overflow: hidden;/.test(page), "r2-02: a producer's name on a card is held to two lines, so one long name does not push the band down (second review, R-2)");
      ok(block.includes('<a href="/samtale/c-ok" rel="nofollow">'), "m8-01: the link to the conversation is nofollow, as on the old front page");
      // Back to the two conversations the other blocks compare against.
      memDb.prepare("DELETE FROM messages").run();
      memDb.prepare("DELETE FROM conversations").run();
      seedConversations();

      // B2: the card's text goes through the same filter as the profile page's.
      const note = "Liten gård med egg fra frittgående høner. NB: nettside midlertidig utilgjengelig — kontakt bør bekreftes av verifier.";
      memDb.prepare("UPDATE agent_knowledge SET about = ? WHERE agent_id = ?").run(note, verifiedIds[3]);
      const cards = (await invokeGet(seoRouter, "/verifisert-av-eier", "no")).body;
      ok(cards.includes("Liten gård med egg fra frittgående høner.") && !cards.includes("verifier") && !cards.includes("midlertidig utilgjengelig"), "b2-01: an internal note after the text is not on the card");
      memDb.prepare("UPDATE agent_knowledge SET about = ? WHERE agent_id = ?").run("Vi baker br&oslash;d og kaker hver l&oslash;rdag, og selger fra g&aring;rden.", verifiedIds[3]);
      ok((await invokeGet(seoRouter, "/verifisert-av-eier", "no")).body.includes("Vi baker brød og kaker hver lørdag, og selger fra gården."), "b2-02: HTML entities in the stored text are decoded, as on the profile page");
      memDb.prepare("UPDATE agent_knowledge SET about = ? WHERE agent_id = ?").run("Egg. NB: nettside midlertidig utilgjengelig — kontakt bør bekreftes av verifier.", verifiedIds[3]);
      ok((await invokeGet(seoRouter, "/verifisert-av-eier", "no")).body.includes("A farm shop with fresh vegetables"), "b2-03: when 20 characters or fewer are left without the note, the short description is shown as before");
      memDb.prepare("UPDATE agent_knowledge SET about = ? WHERE agent_id = ?").run(aboutNo, verifiedIds[3]);

      // R3: the footer's line promises no more than the line it replaces.
      ok(v2.V2_FOOTER_TAGLINE.no.endsWith("så kundene kan finne deg når de spør.") && v2.V2_FOOTER_TAGLINE.en.endsWith("so customers can find you when they ask."), "r3-01: «kan finne deg», as today's footer says, not «finner deg»");
      // R8: the numbers line reads right without the style sheet.
      ok(/<p class="v2-numbers" data-v2="tall">[^<]*<strong>[^<]+<\/strong>[^<]* <a href="\/slik-teller-vi">/.test(on.homeNo), "r8-01: a space stands between the last number and the link «Slik teller vi»");

      // R4: the guide for buyers and the two sister sites are linked from «Hvordan det fungerer».
      for (const lang of ["no", "en"] as const) {
        const how = (await invokeGet(seoRouter, "/hvordan-det-fungerer", lang)).body;
        const prefix = lang === "en" ? "/en" : "";
        ok(how.includes(`<a href="${prefix}/guide-mat-ai">`) && how.includes('<a href="https://finn-tannlege.com" rel="noopener">finn-tannlege.com</a>') && how.includes('<a href="https://opplevagent.no" rel="noopener">opplevagent.no</a>'),
          `r4-01 (${lang}): «Hvordan det fungerer» links to the guide for buyers and to the two sister sites`);
        ok(!TRADE.test(visibleText(/<article class="v2-page" data-v2="hvordan">[\s\S]*?<\/article>/.exec(how)?.[0] ?? "x MCP")), `r4-02 (${lang}): …without trade words`);
      }

      // R5: the conversation pages' own menu and footer, and llms.txt.
      const convUi = (require("./conversation-ui") as any).default;
      const strip = require("../services/samtaler-strip") as typeof import("../services/samtaler-strip");
      strip.__resetSamtalerCachesForTesting();
      const samtalerOn = (await invokeGet(convUi, "/samtaler", "no")).body;
      ok(samtalerOn.includes('<a href="/hvordan-det-fungerer">Hvordan det fungerer</a>') && !samtalerOn.includes('<a href="/teknologi">Hvordan det fungerer</a>')
        && samtalerOn.includes(`<div class="ft-desc">${v2.V2_FOOTER_TAGLINE.no}</div>`) && !samtalerOn.includes("Agent-til-agent samtaler"),
        "r5-01: on /samtaler «Hvordan det fungerer» goes to the page for buyers, and the footer's line is the new one");
      ok(count(samtalerOn, `<style>${v2.V2_NAV_CSS}</style>`) === 1 && samtalerOn.indexOf(v2.V2_NAV_CSS) < samtalerOn.indexOf("</head>") && samtalerOn.indexOf(v2.V2_NAV_CSS) > samtalerOn.indexOf(".nav { position: sticky;"),
        "r5-01b: the menu on /samtaler stands in the same column as on the other pages, so it does not move when one goes there from the search page");
      const discovery = require("./discovery") as typeof import("./discovery");
      ok(discovery.rfbFaqLlmsLines().includes("): Spørsmål og svar på forsiden\n") && !discovery.rfbFaqLlmsLines().includes("for kjøpere og produsenter på forsiden"), "r5-02: llms.txt no longer says the front page has questions for buyers");
      setFlag(RFB, undefined);
      ok(discovery.rfbFaqLlmsLines().includes("Spørsmål og svar for kjøpere og produsenter på forsiden"), "r5-03: …and says it as before with the flag off");
      strip.__resetSamtalerCachesForTesting();
      const samtalerOff = (await invokeGet(convUi, "/samtaler", "no")).body;
      ok(samtalerOff.includes('<a href="/teknologi">Hvordan det fungerer</a>') && samtalerOff.includes("Agent-til-agent samtaler &mdash; AI som snakker med AI for &aring; finne lokal mat."), "r5-04: /samtaler is as before with the flag off");
      ok(!samtalerOff.includes(v2.V2_NAV_CSS) && !samtalerOff.includes("1165px") && samtalerOff.includes("</style>\n</head>"), "r5-04b: …and its head ends as before, without the menu's wide-screen rule");
      strip.__resetSamtalerCachesForTesting();

      // R8: two switches that had no test. With the flag off a sales channel
      // with one producer reads «1 produsenter» as on main, and a page of
      // search results has no browse sections.
      memDb.prepare("INSERT INTO agent_salgskanal (agent_id, category_slug, source) VALUES (?, 'gardsbutikk', 'manual')").run(verifiedIds[0]);
      const homeOff = (await invokeGet(seoRouter, "/", "no")).body;
      ok(/<div class="cat-count">1 produsenter<\/div>/.test(homeOff), "r8-02: with the flag off a sales channel with one producer reads «1 produsenter», as before");
      memDb.exec("SAVEPOINT p2_search_off");
      const hitsOff = await invokeGet(seoRouter, "/sok", "no", { q: "vegetables" });
      memDb.exec("ROLLBACK TO p2_search_off; RELEASE p2_search_off");
      ok(hitsOff.status === 200 && !hitsOff.body.includes('data-v2="bla-videre"') && !hitsOff.body.includes(`id="${v2.MARKEDSNETTVERK_ANCHOR}"`), "r8-03: with the flag off a page of search results has no browse sections");
      ok(!hitsOff.body.includes(v2.V2_SEARCH_CSS) && !hitsOff.body.includes(v2.V2_NAV_CSS) && !hitsOff.body.includes(".search-hero + .sec"), "r8-03b: …and none of the wide-screen rules");
      setFlag(RFB, "1");
      const sokOn = (await invokeGet(seoRouter, "/sok", "no")).body;
      ok(/<div class="cat-count">1 produsent<\/div>/.test(sokOn), "r8-04: with the flag on the same box reads «1 produsent»");
      memDb.prepare("DELETE FROM agent_salgskanal WHERE agent_id = ?").run(verifiedIds[0]);
    }

    // ── AK5: Opplevagent with its flag on ──────────────────────────────────
    setFlag(RFB, undefined);
    setFlag(OA, "1");
    const oaOn = await snapshot();
    for (const k of ["homeNo", "homeEn", "om", "kategori", "verifisert"] as const) ok(oaOn[k] === off[k], `x-02: ${k} is byte for byte as with the flags off while only the Opplevagent flag is on`);
    for (const [lang, html, offHtml] of [["no", oaOn.oaNo, off.oaNo], ["en", oaOn.oaEn, off.oaEn]] as Array<["no" | "en", string, string]>) {
      const B = oa2.OA_PROVIDER_BAND[lang];
      const band = /<section class="oa-band"[\s\S]*?<\/section>/.exec(html)?.[0] ?? "";
      ok(band.includes(`>${B.heading}</h2>`) && band.includes(`<p>${B.body}</p>`) && band.includes(`<a href="${lang === "en" ? "/en" : ""}/for-tilbydere/finn">${B.button}</a>`) && /gratis|free/.test(band), `oa-01 (${lang}): the provider band, with «gratis» and the button to «Finn bedriften din» in the page's language`);
      ok(html.indexOf('class="counters"') > 0 && html.indexOf('class="counters"') < html.indexOf('class="oa-band"') && html.indexOf('class="oa-band"') < html.indexOf('id="kategorier"'),
        `oa-02 (${lang}): the band stands under the first row of numbers, above the categories`);
      const agents = /<section class="section" id="for-agenter"[\s\S]*?<\/section>/.exec(html)?.[0] ?? "";
      ok(agents.length > 0 && !html.includes('class="code-card"') && !html.includes('class="agents-grid"') && !html.includes('<span class="mtd">') && !/POST|GET|\/a2a|\/api\//.test(agents), `oa-03 (${lang}): no code block`);
      ok(count(agents, "<a ") === 2 && /<a href="https:\/\/chatgpt\.com\/[^"]+" target="_blank" rel="noopener">ChatGPT ↗<\/a>/.test(agents) && agents.includes(`<a href="${lang === "en" ? "/en" : ""}/guide-opplevelser-mcp">${oa2.OA_AGENTS_PLAIN[lang].guide}</a>`)
        && count(agents, "<p>") === 1, `oa-04 (${lang}): the block keeps one sentence and the links to ChatGPT and the guide`);
      ok(!TRADE.test(visibleText(agents)) && !/\bprotocol\b/i.test(visibleText(agents)), `oa-05 (${lang}): …without trade words`);
      const boxes = [...html.matchAll(/<span class="cat-name">([^<]*)<\/span>/g)].map((m) => m[1]);
      const counties = [...html.matchAll(/<span class="fylke-card-name">([^<]*)<\/span>/g)].map((m) => m[1]);
      ok(boxes.length === 2 && boxes.every((b) => !b.includes(",")) && !/mat drikke,kultur historie|mat-drikke,kultur-historie/i.test(html.slice(html.indexOf('id="kategorier"'), html.indexOf('id="slik-funker-det"'))),
        `oa-06 (${lang}): no box for the merged category (${boxes.join(" | ")})`);
      same(counties.sort(), ["Oslo", "Vestland"], `oa-07 (${lang}): no box for «Viken» or «Vestfold og Telemark»`);
      ok(html.includes(`1 ${lang === "en" ? "experience" : "opplevelse"}</span>`) && html.includes(`2 ${lang === "en" ? "experiences" : "opplevelser"}</span>`) && !/>1 (opplevelser|experiences)</.test(html),
        `oa-08 (${lang}): «1 opplevelse» and «2 opplevelser»`);
      ok(html.includes(".counters-inner{flex-wrap:nowrap") && /@media\(min-width:1200px\)\{\s*\.counters-inner\{flex-wrap:nowrap/.test(html) && !offHtml.includes("flex-wrap:nowrap"), `oa-09 (${lang}): the row of numbers does not wrap on a wide screen`);
      ok(html.includes(lang === "en" ? oa2.OA_APENT_FOR_ALLE.en.heroPill : "Håndplukket og Brreg-verifisert") === (lang === "no") || html.includes("Hand-picked"), `oa-10 (${lang}): T8 is not shown by this flag`);
      ok(!html.includes(oa2.OA_APENT_FOR_ALLE[lang].heroPill) && !html.includes(oa2.OA_APENT_FOR_ALLE[lang].step1Title), `oa-11 (${lang}): «${oa2.OA_APENT_FOR_ALLE[lang].heroPill}» waits for its own flag`);
      // Nothing else moved: take the new parts out, and the rest is the page as it was apart from the boxes and the code.
      // The explanations of the number row (under the pointer) name no protocols on the new page.
      const titleOf = (page: string, stat: string): string => new RegExp(`data-stat="${stat}" title="([^"]*)"`).exec(page)?.[1] ?? "";
      const before = { aiSearch: titleOf(offHtml, "aiSearch"), aiCrawlerViews: titleOf(offHtml, "aiCrawlerViews"), deliveries: titleOf(offHtml, "aiDeliveries") };
      const plain = oa2.OA_NUMBERS_EXPLAIN_PLAIN[lang];
      const noteOf = (page: string): string => /<div class="counter-note">([\s\S]*?)<\/div>/.exec(page)?.[1] ?? "";
      const lookupsBefore = lang === "en" ? "lookups over MCP/A2A" : "oppslag via MCP/A2A";
      ok(/MCP\/A2A/.test(before.aiSearch) && before.aiCrawlerViews === before.aiSearch && /MCP (eller|or) A2A/.test(before.deliveries), `oa-12a (${lang}): with the flag off the explanations are the page's own, as before`);
      same([titleOf(html, "aiSearch"), titleOf(html, "aiCrawlerViews"), titleOf(html, "aiDeliveries")], [plain.aiSearch, plain.aiSearch, plain.deliveries], `oa-12b (${lang}): with the flag on they are the plain ones`);
      const head = html.split('<section class="section oa-sketch-stage" id="kategorier"')[0];
      ok(!TRADE.test([...head.matchAll(/ title="([^"]*)"/g)].map((m) => m[1]).join(" ")), `oa-12c (${lang}): no explanation above the categories names «MCP», «A2A» or a protocol`);
      same([plain.aiSearch, plain.deliveries], lang === "en"
        ? [before.aiSearch.replace("plus lookups AI agents made in our data over MCP/A2A.", "plus lookups the assistants made directly in our data."), before.deliveries.replace(" (a search, a place, a category, the profile page, MCP or A2A)", "")]
        : [before.aiSearch.replace("pluss oppslag AI-agenter gjorde i dataene våre via MCP/A2A.", "pluss oppslag assistentene gjorde direkte i dataene våre."), before.deliveries.replace(" (søk, sted, kategori, profilsiden, MCP eller A2A)", "")],
        `oa-12d (${lang}): each plain explanation is the page's own sentence with only that part changed`);
      // Nothing else moved: take the new parts out, and the rest is the page as it was apart from the boxes and the code.
      const headAsBefore = head.replace(oa2.renderOaProviderBand(lang, lang === "en" ? "/en/for-tilbydere/finn" : undefined), "").replace(oa2.OA_FORSIDE_V2_CSS, "")
        .split(plain.aiSearch).join(before.aiSearch).split(`title="${plain.deliveries}"`).join(`title="${before.deliveries}"`)
        .split(` ${plain.lookupsNote}. `).join(` ${lookupsBefore}. `);
      ok(band.length > 0 && headAsBefore === offHtml.split('<section class="section oa-sketch-stage" id="kategorier"')[0],
        `oa-12 (${lang}): above the categories only the band, its CSS, the three explanations and the note under the row are new`);
      // The note under the row is read by everyone, pointer or not: it names no protocols either.
      ok(noteOf(offHtml).includes(` ${lookupsBefore}. `) && noteOf(offHtml).endsWith(before.aiSearch), `oa-12f (${lang}): with the flag off the note under the row is the page's own, as before`);
      ok(noteOf(html).includes(` ${plain.lookupsNote}. `) && noteOf(html).endsWith(plain.aiSearch) && !TRADE.test(noteOf(html)), `oa-12g (${lang}): with the flag on the note names no «MCP», «A2A» or protocol`);
      same(plain.lookupsNote, lang === "en" ? "lookups made directly in our data" : "oppslag direkte i dataene våre", `oa-12h (${lang}): the plain words for the lookups in the note`);
      // Post 29 (Daniel 2026-12-18): the English heading of the part for AI assistants.
      same(/<h2 id="agent-title">([^<]*)<\/h2>/.exec(agents)?.[1], lang === "en" ? "Ask your AI assistant about farm sales and tastings" : "Spør AI-assistenten din om gårdssalg og smaking",
        `oa-12e (${lang}): the heading of the part for AI assistants`);
    }
    for (const [lang, html] of [["no", oaOn.oaGuideNo], ["en", oaOn.oaGuideEn]] as Array<[string, string]>) {
      ok(count(html, 'id="direkte-kall"') === 1 && html.includes("POST /a2a") && html.includes("GET /api/opplevelser/discover") && html.includes('href="/.well-known/agent-card.json"') && html.includes('href="/openapi.json"'),
        `oa-13 (${lang}): the calls and the machine-readable files stand on the guide page instead`);
    }

    // ── T8 has its own flag ─────────────────────────────────────────────────
    setFlag(OA, undefined);
    setFlag(T8, "1");
    for (const lang of ["no", "en"] as const) {
      const html = (await invokeGet(expRouter, "/", lang)).body;
      const A = oa2.OA_APENT_FOR_ALLE[lang];
      const offHtml = lang === "no" ? off.oaNo : off.oaEn;
      ok(html.includes(`<span class="dot"></span> ${A.heroPill}</span>`) && html.includes(`<h3>${A.step1Title}</h3>`) && html.includes(`<p>${A.step1Body}</p>`), `t8-01 (${lang}): the mark at the top and step 1 carry the new texts`);
      ok(lang === "en" || (!html.includes("Håndplukket og Brreg-verifisert") && !html.includes("Håndplukket utvalg") && !html.includes("utvalgte tilbyderkilder")), `t8-02 (${lang}): the texts they replace, and step 1's source line, are gone`);
      ok(html.includes("code-card") && !html.includes("oa-band") && count(html, 'class="cat-card"') === count(offHtml, 'class="cat-card"'), `t8-03 (${lang}): nothing else changes: the code block and the boxes are as with the flags off`);
    }
    setFlag(T8, undefined);
    const backOff = await snapshot();
    for (const [k, html] of Object.entries(backOff)) {
      ok(html === (off as any)[k], `z-01: ${k} is byte for byte as at the start once the flags are off again`);
    }
  } catch (err: any) {
    failed++;
    failures.push(`✗ unexpected error: ${String(err?.stack || err?.message || err)}`);
  } finally {
    Date.now = realNow;
    try { __resetTrafficStatsCacheForTesting(); } catch { /* best-effort */ }
    try { (require("../config/forside-ekte-sporsmal") as typeof import("../config/forside-ekte-sporsmal")).__setReviewedFrontPageQuestionsForTesting(null); } catch { /* best-effort */ }
    for (const [k, v] of Object.entries(prevEnv)) setFlag(k, v);
    try { initMod.__setDbForTesting(prevMainDb as any); } catch { /* best-effort */ }
    try { memDb.close(); } catch { /* best-effort */ }
    try { dbFactory.__resetDbFactoryForTesting(); } catch { /* best-effort */ }
    if (prevExperiencesDbPath === undefined) delete process.env.EXPERIENCES_DB_PATH;
    else process.env.EXPERIENCES_DB_PATH = prevExperiencesDbPath;
    restoreModuleCache();
  }

  return { passed, failed, failures };
}

if (require.main === module) {
  runProdusentloftetP2Tests({ log: true }).then((r) => {
    console.log(`\nprodusentloftet-p2: ${r.passed} passed, ${r.failed} failed`);
    if (r.failed > 0) { for (const f of r.failures) console.log(f); process.exit(1); }
    process.exit(0);
  });
}
