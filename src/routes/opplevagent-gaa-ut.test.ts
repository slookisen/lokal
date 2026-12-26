/**
 * opplevagent-gaa-ut.test.ts — A2A dev-request 2026-12-26-opplevagent-gaa-ut-
 * andre-opplevelser, U3: the entrance to the other experiences and the lists
 * behind it (routes/opplevagent-gaa-ut.ts), with the site's own router.
 *
 *   u1  off, whatever the switch is set to, or without the packed files: every
 *       page as it is today.
 *   u2  on: the same status, headers, head and structured data; one <h1>; the
 *       questions a machine reads are on the page; no script in an attribute.
 *   u3  every experience is on the first page of its list, once, with what the
 *       catalogue says about it, and a numbered page has the rows it has today.
 *   u4  every class the pages use is drawn, and every picture is there.
 *   u5  the facts in words: how long, when, what it costs.
 *   u6  the way in from the front page, after the producers of drinks.
 *   u7  what is not a page: llms.txt, the sitemap and the English pages.
 *   u8  the secret preview opens them for one browser.
 *   u9  the words: the checksum the owner's list has, not on in production
 *       before he has said yes, and nothing about drinking.
 *
 * Own :memory: database, files packed into a folder of its own, a loopback
 * server. Sets and restores the switches.
 *
 * Exported runOpplevagentGaaUtTests({log}) -> TestSummary; wired into tests/test.ts.
 * Standalone: npx tsx src/routes/opplevagent-gaa-ut.test.ts
 */
import express from "express";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import * as os from "node:os";
import * as path from "node:path";

export interface TestSummary {
  passed: number;
  failed: number;
  failures: string[];
}

/** The words of routes/opplevagent-gaa-ut-tekster.ts. The owner approved all of them on 2026-12-26, word for
 *  word, in two rounds. A changed word is a new one: `godkjent` goes back to null until he has read it. */
const ORD = { antall: 35, sha: "1ed3067ee8d94d6bd03c3b6ab36c8c58", godkjent: "2026-12-26" as string | null };

const FLAG = "OPPLEVAGENT_GAA_UT_ENABLED";
const ENV_KEYS = [
  FLAG, "OPPLEVAGENT_FORSIDE_V3_ENABLED", "OPPLEVAGENT_PROFIL_V2_ENABLED", "OPPLEVAGENT_FOR_PRODUSENTER_ENABLED", "OPPLEVAGENT_HANDVERKSFILM_ENABLED", "OPPLEVAGENT_ENKLE_SIDER_V2_ENABLED",
  "OPPLEVAGENT_LANG_SWITCHER_ENABLED", "RFB_FORHANDSVISNING_KEY", "PRODUSENTLOFTET_ENABLED", "EXPERIENCES_DB_PATH", "ENABLE_EXPERIENCES", "DB_PATH",
];

interface Svar { status: number; headers: http.IncomingHttpHeaders; body: string }

export async function runOpplevagentGaaUtTests(opts: { log?: boolean } = {}): Promise<TestSummary> {
  const log = opts.log ?? false;
  let passed = 0;
  let failed = 0;
  const failures: string[] = [];
  const ok = (cond: boolean, label: string, detail?: unknown): void => {
    if (cond) { passed++; if (log) console.info(`  ✓ ${label}`); return; }
    failed++;
    const msg = `✗ ${label}${detail === undefined ? "" : ` — ${JSON.stringify(detail)?.slice(0, 700)}`}`;
    failures.push(msg);
    if (log) console.info(`  ${msg}`);
  };

  const env = process.env;
  const prevEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, env[k]]));
  const setEnv = (key: string, value: string | null) => { if (value === null) delete env[key]; else env[key] = value; };
  // Modules of its own, on a database of its own, as in opplevagent-bankpaa.test.ts.
  const src = path.join(__dirname, "..") + path.sep;
  const loaded = Object.keys(require.cache).filter((k) => k.startsWith(src)).map((k) => [k, require.cache[k]] as const);
  const forget = () => { for (const k of Object.keys(require.cache)) if (k.startsWith(src)) delete require.cache[k]; };
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "oa-gaa-ut-"));
  const prevLog = console.log;
  let server: http.Server | null = null;
  let dbFactory: typeof import("../database/db-factory") | null = null;
  let filer: typeof import("../services/opplevagent-bankpaa-filer") | null = null;
  try {
    forget();
    for (const k of ENV_KEYS) setEnv(k, null);
    setEnv("DB_PATH", ":memory:");
    dbFactory = require("../database/db-factory") as typeof import("../database/db-factory");
    filer = require("../services/opplevagent-bankpaa-filer") as typeof import("../services/opplevagent-bankpaa-filer");
    if (!log) console.log = () => { /* silence route chatter */ };
    setEnv("EXPERIENCES_DB_PATH", ":memory:");
    setEnv("ENABLE_EXPERIENCES", "1");
    try { (require("../config/vertical-config") as typeof import("../config/vertical-config")).loadConfigsAtBoot(); } catch { /* loaded already */ }
    dbFactory.__resetDbFactoryForTesting();
    const db = dbFactory.getDb("experiences");
    db.prepare(`INSERT INTO experience_providers (id, navn, slug, vertical, fylke, kommune, producer_type, booking_live, brreg_active, org_nr, brreg_verified, content_source, enrichment_state, verification_status, source, confidence)
      VALUES ('p-a', 'Fossen Bryggeri', 'fossen-bryggeri', 'experiences', 'Vestland', 'Voss', 'bryggeri', 1, 1, '912345678', 1, 'manual', 'raw', 'pending_verify', 'test-fixture', 'medium')`).run();
    db.prepare(`INSERT INTO experience_providers (id, navn, slug, vertical, fylke, kommune, brreg_active, org_nr, brreg_verified, content_source, enrichment_state, verification_status, source, confidence)
      VALUES ('p-t', 'Turlaget <Test>', 'turlaget', 'experiences', 'Vestland', 'Voss', 1, '987654321', 1, 'manual', 'raw', 'pending_verify', 'test-fixture', 'medium')`).run();
    type Rad = { slug: string; title: string; category: string; fylke: string | null; kommune: string | null } & Record<string, unknown>;
    const rader: Rad[] = [];
    const e = (r: Partial<Rad> & { slug: string }): void => {
      const row: Rad = { title: `Tur ${r.slug}`, category: "natur_friluft", fylke: "Vestland", kommune: "Voss", ...r };
      rader.push(row);
      const all: Record<string, unknown> = { id: `e-${row.slug}`, provider_id: "p-t", provider_match_status: "matched", confidence: "high", enrichment_state: "enriched", verification_status: "verified",
        description: `En guidet tur med start ved elva og mål på toppen, for deg som vil se ${row.title} på nært hold sammen med andre.`, booking_url: "https://turlaget.example.no/bestill", ...row };
      const k = Object.keys(all);
      db.prepare(`INSERT INTO experiences (${k.join(",")}) VALUES (${k.map((x) => `@${x}`).join(",")})`).run(all);
    };
    for (let i = 0; i < 30; i++) e({ slug: `fjell-${i}`, title: `Fjelltur nummer ${i}`, kommune: ["Voss", "Bergen", "Stord"][i % 3], ...(i % 4 ? {} : { price_from: 200 + i * 10 }), ...(i % 5 ? {} : { season: JSON.stringify(["vinter"]) }) });
    e({ slug: "farlig", title: `Tur <b>& "utsikt"</b>`, price_from: 1500, duration_min: 90, season: JSON.stringify(["summer", "fall"]) });
    e({ slug: "museum", title: "Museum by the fjord", title_no: "Museet ved fjorden", category: "kultur_historie", kommune: "Bergen", price_from: 160, price_unit: "per_adult", duration_min: 60, duration_max: 120, season: JSON.stringify(["hele_aret"]) });
    e({ slug: "gratis", title: "Gratis byvandring", category: "kultur_historie", kommune: "Bergen", price_band: "gratis" });
    e({ slug: "sor", title: "Kysttur", fylke: "Østfold", kommune: "Hvaler" });
    e({ slug: "usikker", title: "Bretur", confidence: "medium" }); // last in the search of today, first by name
    e({ slug: "innland", title: "Åstur", fylke: "Innlandet", kommune: "Lom" });
    e({ slug: "uten-sted", title: "Tur uten sted", fylke: null, kommune: null });
    e({ slug: "nord", title: "Hvalsafari", category: "dyreliv_safari", fylke: "Nordland", kommune: "Andøy", duration_min: 1440 });
    e({ slug: "kokk", title: "Matkurs", category: "mat_drikke", kommune: "Bergen" });
    // Shown under a shorter address than the stored one: its provider is in no register of organic producers.
    e({ slug: "okologisk-setertur", title: "Økologisk setertur" }); Object.assign(rader[rader.length - 1], { slug: "setertur", title: "Setertur" });
    // Two places with one name, and one without a kind.
    e({ slug: "valer-1", title: "Skogstur", fylke: "Innlandet", kommune: "Våler" });
    e({ slug: "valer-2", title: "Elvetur", fylke: "Østfold", kommune: "Våler" });
    e({ slug: "uten-slag", title: "Noe annet", category: null as never, fylke: "Innlandet", kommune: "Lom" });
    // Where some of them are.
    for (let i = 0; i < 30; i++) db.prepare("UPDATE experiences SET loc_lat = ?, loc_lon = 5.32, geo_precision = 'address' WHERE slug = ?").run(60.39 + ((i * 7) % 30) / 100, `fjell-${i}`);
    // Not published: on no page.
    e({ slug: "skjult", title: "Skjult tur", verification_status: "pending_verify" }); rader.pop();

    const { buildBankpaa } = require("../bankpaa/build.js") as { buildBankpaa: (out: string) => unknown };
    buildBankpaa(folder);
    filer.__setBankpaaDirForTesting(folder);
    const css = fs.readFileSync(path.join(folder, "css/ut.css"), "utf8");

    const app = express();
    app.set("trust proxy", 1);
    app.use(express.json());
    app.use((require("../middleware/opplevagent-forhandsvisning") as typeof import("../middleware/opplevagent-forhandsvisning")).opplevagentForhandsvisning);
    app.use((require("../i18n/middleware") as typeof import("../i18n/middleware")).langMiddleware as any);
    app.use((require("./experiences-seo") as typeof import("./experiences-seo")).default as any);
    server = await new Promise<http.Server>((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
    const port = (server.address() as AddressInfo).port;
    let asked = 0;
    const net = `100.${64 + Math.floor(Math.random() * 64)}`;
    const ask = (address: string, headers: Record<string, string> = {}) => new Promise<Svar>((resolve, reject) => {
      http.get({
        host: "127.0.0.1", port, path: encodeURI(address), agent: false,
        headers: { Host: "opplevagent.no", Accept: "text/html", "User-Agent": "gaa-ut-test", "X-Forwarded-For": `${net}.${Math.floor(asked / 2500) % 250}.${1 + Math.floor(asked++ / 10) % 250}`, "Accept-Language": "nb", ...headers },
      }, (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => resolve({ status: res.statusCode || 0, headers: res.headers, body: Buffer.concat(chunks).toString("utf8") }));
      }).on("error", reject);
    });

    /** The page, and which experiences stand on it when it is on («= today»: the ones it has today). */
    const alle = (vil: (r: Rad) => boolean): string[] => rader.filter(vil).map((r) => r.slug);
    const pages: Array<[string, string, string[] | "= today" | null]> = [
      ["the entrance", "/opplevelser", "= today"],
      ["the entrance, page 2", "/opplevelser?page=2", "= today"],
      ["a category", "/kategori/natur_friluft", alle((r) => r.category === "natur_friluft")],
      ["a category, page 2", "/kategori/natur_friluft?page=2", "= today"],
      ["a small category", "/kategori/kultur_historie", alle((r) => r.category === "kultur_historie")],
      ["the category with food", "/kategori/mat_drikke", ["kokk"]],
      ["a county", "/fylke/Vestland", alle((r) => r.fylke === "Vestland")],
      ["a county, page 2", "/fylke/Vestland?page=2", "= today"],
      ["a county, the nearest first", "/fylke/Vestland?lat=60.39&lng=5.32&sort=distance", "= today"],
      ["a county with one", "/fylke/Nordland", ["nord"]],
      ["a county with one without a kind", "/fylke/Innlandet", ["innland", "valer-1", "uten-slag"]],
      ["a name two counties have", "/kommune/Våler", ["valer-1", "valer-2"]],
      ["a category in a name two counties have", "/kategori/natur_friluft/Våler", ["valer-1", "valer-2"]],
      ["a municipality", "/kommune/Bergen", alle((r) => r.kommune === "Bergen")],
      ["a municipality with one", "/kommune/Andøy", ["nord"]],
      ["a category in a municipality", "/kategori/natur_friluft/Voss", alle((r) => r.kommune === "Voss" && r.category === "natur_friluft")],
      ["the search, empty", "/sok", "= today"],
      ["the search", "/sok?q=fjelltur", "= today"],
      ["the search with a producer", "/sok?q=voss", "= today"],
      ["the search for one with a shorter address", "/sok?q=setertur", ["setertur"]],
      ["the search in a category first", "/sok?q=bergen&category=kultur_historie", "= today"],
      ["the search with a mark", "/sok?q=bergen&gratis=1", "= today"],
      ["the search without hits", "/sok?q=zzzqqq", []],
      ["the search with something nasty", '/sok?q="><script>alert(1)</script>', []],
      ["«Langs ruten»", "/reise", null],
    ];
    const read = async (list = pages): Promise<Svar[]> => { const out: Svar[] = []; for (const [, a] of list) out.push(await ask(a)); return out; };

    // ── u1: off ──
    const before = await read();
    pages.forEach(([name], i) => ok(before[i].status === 200 && !before[i].body.includes("/bankpaa/"), `u1: off, ${name} is as today`, before[i].status));
    for (const v of ["0", "nei", ""]) {
      setEnv(FLAG, v);
      ok((await read()).every((r, i) => r.body === before[i].body), `u1: «${v}» is off`);
    }
    setEnv(FLAG, "1");
    filer.__setBankpaaDirForTesting(path.join(folder, "ikke-her"));
    ok((await read()).every((r, i) => r.body === before[i].body), "u1: without the packed files the pages are as today");
    filer.__setBankpaaDirForTesting(folder);
    const gaaUt = require("./opplevagent-gaa-ut") as typeof import("./opplevagent-gaa-ut");
    const prevErr = console.error;
    let told = 0;
    console.error = () => { told++; };
    const broken = gaaUt.gaaUtListe("<style></style></head>today", { get side(): never { throw new Error("test"); } } as never);
    console.error = prevErr;
    ok(broken === "<style></style></head>today" && told === 1, "u1: when the new page fails, the page of today is shown and the log says so");

    // ── u2–u4: on ──
    const after = await read();
    const head = (s: string) => s.slice(0, s.indexOf("<style>"));
    const main = (s: string) => s.slice(s.indexOf("<main"), s.indexOf("</main>"));
    const data = (s: string) => (s.match(/<script type="application\/ld\+json"[^>]*>[\s\S]*?<\/script>/g) ?? []).join("\n");
    const tags = (s: string) => (s.match(/<(?:meta|link rel="(?:canonical|alternate|icon|manifest|describedby)|title)\b[^>]*>/g) ?? []).sort().join("\n");
    const slugs = (s: string) => [...main(s).matchAll(/href="\/opplevelse\/([^"?#']+)"/g)].map((m) => decodeURIComponent(m[1]));
    const once = (l: string[]) => [...new Set(l)];
    // The map is the one of today, word for word, with its own script and names; the rest is checked without it.
    const KART = /<div class="lys kartet"><div class="ramme">([\s\S]*?)<\/div><\/div>\n(?=<div class="lys etter">)/;
    const text = (s: string) => s.replace(/<[^>]+>/g, " ").replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/\s+/g, " ");
    const drawn = new Set([...css.matchAll(/\.([a-z][\w-]*)/gi)].map((m) => m[1]));
    // Names that say what a box is and look like the box itself. The first four belong to today's map and its list.
    const plain = new Set(["fylke-map-list", "map-list", "map-note", "reise-list-approx", "faq-list", "reise", "rf-range", "pos"]);
    pages.forEach(([name, , vil], i) => {
      const was = before[i];
      const kart = KART.exec(after[i].body)?.[1];
      ok(kart === undefined ? !was.body.includes('id="fylke-map"') : was.body.includes(kart), `u2: ${name} has the map it has today, or none`, kart?.length);
      const now = { ...after[i], body: after[i].body.replace(KART, "") };
      ok(now.status === 200 && ["cache-control", "content-type", "x-robots-tag", "vary", "link"].every((h) => now.headers[h] === was.headers[h]), `u2: ${name} answers with the same status and headers`, now.status);
      ok(now.body.startsWith(head(was.body)) && data(now.body) === data(was.body) && tags(now.body) === tags(was.body), `u2: ${name} has the same head and the same structured data`, [data(now.body).length, data(was.body).length]);
      ok(now.body.includes('<main id="main" class="ute"') && (now.body.match(/<h1\b/g) ?? []).length === 1 && now.body.includes('<header class="topp">') && now.body.includes('<footer class="bunn">'), `u2: ${name} has the menu, the footer and one <h1>`);
      const asked2 = [...data(was.body).matchAll(/"@type":"Question","name":"((?:[^"\\]|\\.)*)"/g)].map((m) => JSON.parse(`"${m[1]}"`) as string);
      const seen = text(main(was.body));
      ok(asked2.filter((q) => seen.includes(q)).every((q) => text(main(now.body)).includes(q)), `u2: ${name} shows the questions it shows today (${asked2.length})`, asked2);
      const body = now.body.slice(now.body.indexOf("<body>"));
      ok(!/\son[a-z]+="/.test(body) && !body.includes("<script>") && (body.match(/<script\b/g) ?? []).length === 1, `u2: ${name} has no script in its text`, body.match(/\son[a-z]+="[^"]*"|<script[^>]*>/g));
      ok(!/undefined|\bnull\b|NaN|\{[a-z]+\}|\[object/.test(text(main(now.body))), `u2: ${name} has no hole in its text`, text(main(now.body)).match(/.{30}(?:undefined|\bnull\b|NaN|\{[a-z]+\}|\[object).{10}/)?.[0]);

      if (vil) {
        const [har, skal] = [slugs(now.body), vil === "= today" ? once(slugs(was.body)) : vil];
        ok(har.length === skal.length && (vil === "= today" ? har.join() === skal.join() : [...har].sort().join() === [...skal].sort().join()), `u3: ${name} has its ${skal.length} experiences, once each`, [har.length, skal.length, skal.filter((s) => !har.includes(s))]);
      }
      const missing = once([...now.body.slice(now.body.indexOf("<body>")).replace(/<svg[\s\S]*?<\/svg>/g, "").matchAll(/class="([^"]+)"/g)].flatMap((m) => m[1].split(/\s+/))).filter((c) => !drawn.has(c) && !plain.has(c));
      ok(missing.length === 0, `u4: ${name}: every class is drawn`, missing);
      const files = once([...now.body.matchAll(/\/bankpaa\/[0-9a-f]+\/([\w./-]+)/g)].map((m) => m[1]));
      ok(files.length > 2 && files.every((f) => fs.existsSync(path.join(folder, f))), `u4: ${name}: every file is there`, files.filter((f) => !fs.existsSync(path.join(folder, f))));
    });
    const page = (name: string): string => after[pages.findIndex((x) => x[0] === name)].body;
    ok(page("a category").includes("Tur &lt;b&gt;&amp; &quot;utsikt&quot;&lt;/b&gt;") && !page("a category").includes("<b>& "), "u3: a title is text");
    ok(!after.some((r) => r.body.includes("Skjult tur")), "u3: what is not published is on no page");
    const rad = (name: string, slug: string) => text(new RegExp(`<li[^>]*><a class="opp" href="/opplevelse/${slug}">[\\s\\S]*?</li>`).exec(page(name))?.[0] ?? "").trim();
    ok(rad("a category", "farlig") === 'Tur <b>& "utsikt"</b> fra 1 500 kr Voss · ca. 1,5 timer · Sommer og høst'.replace("1 500", "1\u00a0500") || rad("a category", "farlig").replace(/\s/g, " ") === 'Tur <b>& "utsikt"</b> fra 1 500 kr Voss · ca. 1,5 timer · Sommer og høst', "u3: a row says the place, how long, when and what it costs", rad("a category", "farlig"));
    ok(rad("a municipality", "museum").replace(/\s/g, " ") === "Museet ved fjorden Voksenpris 160 kr 1–2 timer · Hele året", "u3: under a kind in a municipality, neither is said again; the Norwegian title is used", rad("a municipality", "museum"));
    ok(rad("the entrance", "museum").includes("Bergen · Kultur og historie") || slugs(page("the entrance, page 2")).includes("museum"), "u3: on the entrance the place and the kind are said", rad("the entrance", "museum"));
    ok(/<h2>Andre steder<\/h2>[\s\S]*?uten-sted/.test(page("a category")), "u3: an experience without a county stands last, under its own heading");
    ok(page("a county").indexOf("<h2>Kultur og historie</h2>") < page("a county").indexOf("<h2>Natur og friluft</h2>") && page("a county").includes('href="/kommune/Stord"'), "u3: a county is in kinds, and has its municipalities");
    ok(page("a municipality").includes('href="/kategori/natur_friluft/Bergen"') === before[pages.findIndex((x) => x[0] === "a municipality")].body.includes('href="/kategori/natur_friluft/Bergen"'), "u3: a municipality links to the same category pages as today");
    ok(/data-f="b"[^>]*>Under 300 kroner/.test(page("a category")) && /<li data-f="bv">/.test(page("a category")) && page("a category").includes('aria-pressed="false"'), "u3: the marks over a list, and what they pick");
    ok(!page("a small category").includes("data-f=\"b\" aria") && !page("a small category").includes('class="velg"'), "u3: a short list has no marks");
    ok(/>38 opplevelser i 6 kommuner\. Du bestiller hos tilbyderen\.</.test(page("a category")) && />38 opplevelser i 6 kommuner\./.test(page("a category, page 2")), "u3: how many, and in how many municipalities, also on page 2", /<p class="ingress">.*?<\/p>/.exec(page("a category"))?.[0]);
    ok(page("a county with one").includes('<p class="ingress">Én opplevelse. Du bestiller hos tilbyderen.</p>'), "u3: one is one", /<p class="ingress">.*?<\/p>/.exec(page("a county with one"))?.[0]);
    ok(page("a category").includes('id="antall" data-en="Én opplevelse. Du bestiller hos tilbyderen." data-flere="{antall} opplevelser. Du bestiller hos tilbyderen."') && !page("a small category").includes('id="antall"'), "u3: what the line over the list says while a mark is on");
    ok(rad("a name two counties have", "valer-2").includes("Østfold") && rad("a name two counties have", "valer-1").includes("Innlandet") && rad("a category in a name two counties have", "valer-2").includes("Østfold") && !page("a category in a municipality").includes('fakta-l">Vestland'), "u3: a name two counties have: each experience says which", rad("a name two counties have", "valer-2"));
    ok(/<h2>Andre opplevelser<\/h2>[\s\S]*?uten-slag/.test(page("a county with one without a kind")) && !page("a county with one without a kind").includes("Andre steder"), "u3: an experience without a kind stands last, under its own heading");
    const naer = page("a county, the nearest first");
    const km = [...naer.matchAll(/fakta-l">([\d,]+) km/g)].map((m) => Number(m[1].replace(",", ".")));
    ok(km.length > 5 && km.join() === [...km].sort((a, b) => a - b).join() && />\d+ opplevelser\. Du bestiller/.test(naer), "u3: the nearest first: each says how far, and no number of municipalities is said", [km.slice(0, 5), /<p class="ingress">.*?<\/p>/.exec(naer)?.[0]]);
    ok(naer.includes('class="geo-note"') && naer.includes('class="sort-toggle"') && page("a county").includes('class="lys kartet"') && page("a county").includes('id="fylke-map"'), "u3: the two lines about the sorting, and the map of a county", [naer.includes("geo-note"), naer.includes("sort-toggle")]);
    ok((await ask("/reise?from=x oninput=y")).body.includes('value="x oninput=y"') && !/<input type="range"[^>]*oninput/.test((await ask("/reise?from=x oninput=y")).body), "u3: «Langs ruten» keeps what was written, whatever it is");
    pages.forEach(([name], i) => { if (after[i].body.includes('class="utsyn"')) ok(after[i].body.includes('<p class="bildenote">Bildet er laget på datamaskin</p>'), `u4: ${name} says that the picture is made on a computer`); });
    ok(after.filter((r) => r.body.includes("bildenote")).length >= 12, "u4: and these are the entrance and the lists");
    ok(page("the search with a producer").includes("<h2>Produsenter</h2>") && page("the search with a producer").includes('href="/kategori/gardssalg/produsent/fossen-bryggeri"'), "u3: the search has the producers first");
    ok(page("the search in a category first").includes("<h2>Treff i Kultur og historie</h2>") && page("the search in a category first").includes('<input type="hidden" name="category" value="kultur_historie">'), "u3: what was asked for first stands first, and is asked for again");
    ok(/href="[^"]*gratis[^"]*" aria-current="true"|aria-current="true">/.test(page("the search with a mark")), "u3: the mark that is on is said to be on");
    ok(!page("«Langs ruten»").includes("oninput") && page("«Langs ruten»").includes('id="rf-detour"'), "u3: «Langs ruten» has its form");
    for (const f of ["kultur", "natur", "tur", "overnatting", "fart", "dyr", "vinter", "velvaere", "mat"]) ok(["avif", "jpg"].every((x) => fs.existsSync(path.join(folder, "bilder", `ut-${f}.${x}`))), `u4: the view «${f}» is there`);
    ok(!page("the entrance").includes('href="/kategori/mat_drikke"') && page("the entrance").includes('href="/kategori/dyreliv_safari"') && !page("the entrance").includes('href="/kategori/vinter_sno"'), "u4: the entrance shows the kinds that have something, and food waits for the owner's list");

    // ── u5: the facts ──
    for (const [min, max, skal] of [[45, null, "ca. 45 minutter"], [60, null, "ca. 1 time"], [90, 90, "ca. 1,5 timer"], [100, null, "ca. 1 t 40 min"], [120, 180, "2–3 timer"], [90, 120, "1,5 timer – 2 timer"], [30, 45, "30–45 minutter"], [1440, 2880, "1–2 døgn"], [2880, null, "ca. 2 døgn"], [null, 120, "ca. 2 timer"], [null, null, ""]] as const) ok(gaaUt.varighet(min, max) === skal, `u5: ${min}–${max} is «${skal}»`, gaaUt.varighet(min, max));
    for (const [inn, skal] of [[["winter"], "vinter"], [["fall", "høst", "autumn"], "høst"], [["autumn", "spring"], "vår og høst"], [["vaar", "summer", "host"], "vår, sommer og høst"], [["spring", "summer", "autumn", "winter"], "hele året"], [["hele_aret"], "hele året"], [["Year_Round"], "hele året"], [["pa_ske"], "pa ske"], [[], ""]] as Array<[string[], string]>) ok(gaaUt.sesong(inn) === skal, `u5: ${inn.join("+") || "nothing"} is «${skal}»`, gaaUt.sesong(inn));
    const tom = gaaUt.gaaUtRad({ slug: "x", title: "Bare et navn", title_no: null, category: null, fylke: null, kommune: null, season: [], duration_min: null, duration_max: null, price_from: null, price_unit: null, price_band: null } as never);
    ok(tom === '<li><a class="opp" href="/opplevelse/x"><b>Bare et navn</b></a></li>', "u5: what is not known is not said", tom);

    for (const [h1, skal] of [["Agder", ""], ["Namsskogan", "lang"], ["Natur og friluft", ""], ["Kultur og historie i Bergen", "lang"], ["Handverksbryggjeriet", "lengst"], ["Opplevelser for hele familien i Nordre Land kommune", "lengst"]] as const)
      ok(gaaUt.h1Str(h1) === (skal ? ` class="${skal}"` : ""), `u5: «${h1}» has the size its longest word fits in`, gaaUt.h1Str(h1));
    ok(gaaUt.h1Str(gaaUt.navnPa({ title: "Fjellturen", title_no: null }), [44, 13]) === "", "u5: a page can have limits of its own");

    // ── u10: the order, and the page that tells of it ──
    for (const name of ["a category", "a county", "a municipality", "a small category"]) {
      const deler = page(name).split('<section class="fylke"').slice(1).map((d) => ({ navn: /<h2>([^<]*)<\/h2>/.exec(d)?.[1] ?? "", titler: [...d.matchAll(/<b>([\s\S]*?)<\/b>/g)].map((m) => m[1]) }));
      ok(deler.length > 0 && deler.every((d) => d.titler.length > 0 && d.titler.join("|") === [...d.titler].sort((a, b) => a.localeCompare(b, "nb")).join("|")), `u10: ${name}: each group stands by name`, deler.map((d) => d.titler.slice(0, 4)));
      if (name === "a category") ok(deler.length === 4 && deler[deler.length - 1]?.navn === "Andre steder" && deler.slice(0, -1).map((d) => d.navn).join() === [...deler.slice(0, -1)].map((d) => d.navn).sort((a, b) => a.localeCompare(b, "nb")).join(), "u10: a category: the counties stand by name", deler.map((d) => d.navn));
    }
    // A page about all kinds in one place has the road: a view of a kind could pass for the place. A page about one kind has its view, also in one kommune.
    for (const [sted, bilde] of [["/kommune/Andøy", "port-annet"], ["/fylke/Nordland", "port-annet"], ["/kategori/dyreliv_safari", "ut-dyr"], ["/kategori/natur_friluft/Voss", "ut-natur"]] as const) {
      const r = (await ask(sted)).body;
      ok(new RegExp(`class="utsyn">[^>]*>?[\\s\\S]{0,400}?/${bilde}[.-]`).test(r) && new RegExp(`rel="preload"[^>]*/${bilde}[.-]`).test(r), `u10: ${sted}: the picture through the gate is ${bilde}, and it is the one that is fetched first`, [/class="utsyn">[\s\S]{0,260}/.exec(r)?.[0], /<link rel="preload"[^>]*>/.exec(r)?.[0]]);
    }
    const { GAA_UT } = require("./opplevagent-gaa-ut-tekster") as typeof import("./opplevagent-gaa-ut-tekster");
    setEnv("PRODUSENTLOFTET_ENABLED", "1");
    const medTekst = (await ask("/slik-rangerer-vi")).body;
    setEnv(FLAG, null);
    const utenTekst = (await ask("/slik-rangerer-vi")).body;
    setEnv(FLAG, "1");
    setEnv("PRODUSENTLOFTET_ENABLED", null);
    ok(medTekst.includes(`<p>${GAA_UT.rangering}</p>`) && !utenTekst.includes(GAA_UT.rangering) && utenTekst.includes("Opplevelsene vi er sikrest på opplysningene til, kommer først."), "u10: «Slik rangerer vi» tells of this order while the switch is on, and of today's while it is off");

    // ── u6: the front page ──
    setEnv("OPPLEVAGENT_FORSIDE_V3_ENABLED", "1");
    const withDoor = (await ask("/")).body;
    setEnv(FLAG, null);
    const without = (await ask("/")).body;
    const headOf = (s: string) => s.slice(0, s.indexOf("</head>"));
    const inn = withDoor.indexOf('<div class="gaaut">');
    ok(inn > withDoor.indexOf('id="dorer"') && withDoor.indexOf('id="dorer"') > 0 && /class="gaaut">[\s\S]*?<h2>Gå ut\.<\/h2>[\s\S]*?href="\/opplevelser">Se alle opplevelser/.test(withDoor), "u6: «Gå ut» stands after the doors, and leads to the entrance");
    ok(!without.includes("gaaut") && without.includes('<div class="ramme andre">') && headOf(without) === headOf(withDoor), "u6: without the switch the front page is as before", [headOf(without).length, headOf(withDoor).length]);
    const front = fs.readFileSync(path.join(folder, "css/forside.css"), "utf8");
    ok(front.includes(".gaaut") && withDoor.includes("Kultur og historie</a>"), "u6: it is drawn, and a category has the name its page has");
    setEnv("OPPLEVAGENT_FORSIDE_V3_ENABLED", null);

    // ── u7: what is not a page ──
    const rest: Array<[string, string, string[] | null]> = [["llms.txt", "/llms.txt", null], ["the sitemap", "/sitemap.xml", null], ["the English entrance", "/en/opplevelser", null], ["the English category", "/en/kategori/natur_friluft", null], ["the English search", "/en/sok?q=fjelltur", null], ["an experience", "/opplevelse/museum", null], ["a page that is not there", "/kategori/finnes-ikke", null]];
    const off = await read(rest);
    setEnv(FLAG, "1");
    const on = await read(rest);
    rest.forEach(([name], i) => ok(on[i].body === off[i].body && on[i].status === off[i].status, `u7: ${name} is as before`, [off[i].status, on[i].status]));

    // ── u8: the preview ──
    const flags = require("../services/opplevagent-bankpaa-flags") as typeof import("../services/opplevagent-bankpaa-flags");
    ok(flags.isAnyBankpaaPageEnabled(), "u8: with this switch alone the packed files are served");
    setEnv(FLAG, null);
    ok(!flags.isAnyBankpaaPageEnabled(), "u8: no page is on");
    const KEY = "en-hemmelig-nokkel-bare-for-denne-testen";
    setEnv("RFB_FORHANDSVISNING_KEY", KEY);
    const seer = String((await ask(`/forhandsvisning/${KEY}`)).headers["set-cookie"] ?? "").split(";")[0];
    ok(seer.length > 40, "u8: the link gives the cookie");
    for (const [name, address] of pages) {
      const [seen, others] = [await ask(address, { Cookie: seer }), await ask(address)];
      ok(seen.body.includes('class="ute"') && seen.headers["cache-control"] === "private, no-store" && seen.headers["x-robots-tag"] === "noindex", `u8: ${name} opens for the browser with the cookie, and is not kept`, [seen.status, seen.headers["cache-control"]]);
      ok(!others.body.includes('class="ute"'), `u8: ${name} is as today for everybody else`);
    }

    // ── u9: the words ──
    const { alleGaaUtTekster } = require("./opplevagent-gaa-ut-tekster") as typeof import("./opplevagent-gaa-ut-tekster");
    const { FORBUDT } = require("./opplevagent-bankpaa-tekster.test") as typeof import("./opplevagent-bankpaa-tekster.test");
    const ord = alleGaaUtTekster();
    const sha = crypto.createHash("sha256").update(ord.join("\n")).digest("hex").slice(0, 32);
    ok(ord.length === ORD.antall && sha === ORD.sha, "u9: the words are the ones on the owner's list", [ord.length, sha]);
    const fly = fs.readFileSync(path.join(__dirname, "../../fly.toml"), "utf8");
    ok(ORD.godkjent !== null || !new RegExp(`^\\s*${FLAG}\\s*=`, "m").test(fly), "u9: the switch is not in fly.toml while the words wait for the owner");
    for (const t of ord) ok(!FORBUDT.some((re) => re.test(t.toLowerCase())) && !/\b(øl|sider|vin|brennevin|alkohol|rus|gratis|garanti|book nå)\b/i.test(t), `u9: «${t.slice(0, 40)}» keeps the owner's rules`);
  } catch (err) {
    ok(false, "the tests threw", (err as Error).stack);
  } finally {
    console.log = prevLog;
    if (server) await new Promise<void>((r) => server!.close(() => r()));
    filer?.__setBankpaaDirForTesting(null);
    fs.rmSync(folder, { recursive: true, force: true });
    dbFactory?.__resetDbFactoryForTesting();
    for (const k of ENV_KEYS) setEnv(k, prevEnv[k] ?? null);
    forget();
    for (const [k, m] of loaded) require.cache[k] = m;
  }
  return { passed, failed, failures };
}

if (require.main === module) {
  runOpplevagentGaaUtTests({ log: true }).then((r) => {
    console.log(`\nopplevagent-gaa-ut: ${r.passed} passed, ${r.failed} failed`);
    process.exit(r.failed ? 1 : 0);
  });
}
