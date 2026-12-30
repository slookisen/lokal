/**
 * opplevagent-opplevelse.test.ts — A2A dev-request 2026-12-26-opplevagent-gaa-
 * ut-andre-opplevelser, U4: the page of one experience and of one provider
 * (routes/opplevagent-opplevelse.ts, and the provider's list in
 * opplevagent-gaa-ut.ts), with the site's own router.
 *
 *   o1  off, whatever the switch is set to, or without the packed files: every
 *       page as it is today, also with «Gå ut» on.
 *   o2  on: the same status, headers, head and structured data; one <h1>.
 *   o3  every fact and every way out of today's page is on the new one, for 48
 *       experiences with different fields filled in, and nothing else is said.
 *   o4  the way to the provider: «Bestill» only where the address is one for
 *       booking; the counting address; a name one can say on a button.
 *   o5  where it is: a map for a known point, otherwise the kommune in words.
 *   o6  more in the same fylke, and the page of a provider.
 *   o7  every class is drawn, every file is there; English and AI as before.
 *   o8  the secret preview.
 *   o9  the words, as in opplevagent-gaa-ut.test.ts.
 *
 * Exported runOpplevagentOpplevelseTests({log}) -> TestSummary; wired into tests/test.ts.
 * Standalone: npx tsx src/routes/opplevagent-opplevelse.test.ts
 */
import express from "express";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import type { TestSummary } from "./opplevagent-gaa-ut.test";

/** The words OPPLEVELSE in routes/opplevagent-gaa-ut-tekster.ts. The owner approved 30 of the words on the two lists on
 *  2026-12-26, word for word; `godkjent` is the date when all of this one are. */
const ORD = { antall: 11, sha: "57ac288cee1d430576c747ea780c011e", godkjent: "2026-12-26" as string | null };

const FLAG = "OPPLEVAGENT_OPPLEVELSE_V2_ENABLED";
const GAA_UT = "OPPLEVAGENT_GAA_UT_ENABLED";
const ENV_KEYS = [
  FLAG, GAA_UT, "OPPLEVAGENT_FORSIDE_V3_ENABLED", "OPPLEVAGENT_PROFIL_V2_ENABLED", "OPPLEVAGENT_FOR_PRODUSENTER_ENABLED", "OPPLEVAGENT_HANDVERKSFILM_ENABLED", "OPPLEVAGENT_ENKLE_SIDER_V2_ENABLED",
  "OPPLEVAGENT_LANG_SWITCHER_ENABLED", "RFB_FORHANDSVISNING_KEY", "PRODUSENTLOFTET_ENABLED", "EXPERIENCES_DB_PATH", "ENABLE_EXPERIENCES", "DB_PATH",
];

interface Svar { status: number; headers: http.IncomingHttpHeaders; body: string }
type Rad = Record<string, unknown> & { slug: string; title: string };

export async function runOpplevagentOpplevelseTests(opts: { log?: boolean } = {}): Promise<TestSummary> {
  const log = opts.log ?? false;
  let passed = 0;
  const failures: string[] = [];
  const ok = (cond: boolean, label: string, detail?: unknown): void => {
    if (cond) { passed++; if (log) console.info(`  ✓ ${label}`); return; }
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
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "oa-opplevelse-"));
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
    const put = (table: string, row: Record<string, unknown>): void => {
      const k = Object.keys(row);
      db.prepare(`INSERT INTO ${table} (${k.join(",")}) VALUES (${k.map((x) => `@${x}`).join(",")})`).run(row);
    };
    const tilbyder = (id: string, navn: string, r: Record<string, unknown> = {}): void => put("experience_providers", {
      id, navn, slug: id, vertical: "experiences", fylke: "Vestland", kommune: "Voss", brreg_active: 1, org_nr: "987654321", brreg_verified: 1,
      content_source: "manual", enrichment_state: "raw", verification_status: "pending_verify", source: "test-fixture", confidence: "medium", ...r,
    });
    tilbyder("alt", "Turlaget <Test> AS", { hjemmeside: "https://turlaget.example.no", telefon: "+47 55 00 11 22", adresse: "Elvegata 1", postnummer: "5700", poststed: "Voss" });
    tilbyder("lite", "Nordland Adventures (Nordland Turselskap AS)", { brreg_verified: 0, org_nr: null, fylke: "Nordland", kommune: "Bodø" });
    tilbyder("langt", "Stiftelsen for bevaring av gamle båter og sjøhus langs kysten av Helgeland", { org_nr: "912345678", hjemmeside: "https://sjohus.example.no" });

    const rader: Rad[] = [];
    const e = (r: Partial<Rad> & { slug: string }): Rad => {
      const row: Rad = { title: `Tur ${r.slug}`, category: "natur_friluft", fylke: "Vestland", kommune: "Voss", provider_id: "alt",
        description: `En guidet tur med start ved elva og mål på toppen, for deg som vil se ${r.title ?? r.slug} på nært hold sammen med andre.`, booking_url: "https://turlaget.example.no/bestill", ...r };
      rader.push(row);
      put("experiences", { id: `e-${row.slug}`, provider_match_status: "matched", confidence: "high", enrichment_state: "enriched", verification_status: "verified", evidence_url: "https://www.kilde.example.no/side", updated_at: "2026-10-07 10:00:00", ...row });
      return row;
    };
    const velg = <T>(i: number, liste: readonly T[]): T => liste[i % liste.length];
    const kinds = ["natur_friluft", "kultur_historie", "sightseeing_transport", "overnatting_opplevelse", "adrenalin_action", "dyreliv_safari", "vinter_sno", "velvaere_spa"];
    for (let i = 0; i < 42; i++) {
      e({
        slug: `tur-${i}`, title: `Tur nummer ${i}`, title_no: i % 7 ? null : `Norsk tur ${i}`, category: velg(i, kinds), kommune: velg(i, ["Voss", "Bergen", "Stord"]), provider_id: velg(i, ["alt", "alt", "langt", "lite"]),
        duration_min: velg(i, [null, 45, 90, 180, 1440]), duration_max: velg(i, [null, null, 120, 240]), price_from: velg(i, [null, 350, 1490, null]), price_unit: velg(i, [null, "per_person", "per_adult", "per_group"]),
        price_band: velg(i, [null, "rimelig", "ukjent", "premium", "gratis"]), season: velg(i, [null, '["summer"]', '["hele_aret"]', '["winter","fall"]']), indoor_outdoor: velg(i, [null, "outdoor", "indoor", "both"]),
        group_min: velg(i, [null, 2, null]), group_max: velg(i, [null, 12, 60, null]), min_age: velg(i, [null, null, 12]), age_suitability: velg(i, [null, "family", null, "all"]),
        languages: velg(i, [null, '["Norsk","Engelsk"]', null]), accessibility: velg(i, [null, null, '["Rullestol"]']), meeting_point: velg(i, [null, null, null, "Ved kaia i sentrum"]),
        booking_type: velg(i, [null, "request", "none", "instant", "external"]), booking_url: velg(i, ["https://turlaget.example.no/bestill", "https://turlaget.example.no/", null]),
      });
    }
    e({ slug: "bare-navn", title: "Bare et navn", category: null, fylke: null, kommune: null, provider_id: "lite", description: null, booking_url: null, evidence_url: null, updated_at: null });
    e({ slug: "farlig", title: `Tur <b>& "utsikt"</b>`, description: `Første del av teksten om turen <b onclick="x">langs</b> elva & fossen.\n\nAndre del, om toppen og veien ned igjen.`, meeting_point: "Ved <i>kaia</i>" });
    e({ slug: "adresse", title: "Museet i gata", category: "kultur_historie", loc_lat: 60.63, loc_lon: 6.42, geo_precision: "address" });
    e({ slug: "bare-kommune", title: "Tur med kommunepunkt", loc_lat: 60.6287, loc_lon: 6.4148, geo_precision: "kommune" });
    e({ slug: "oslo", title: "Byvandring", kommune: "Oslo", fylke: "Oslo", category: "kultur_historie", loc_lat: 0, loc_lon: 0, geo_precision: "address" });
    e({ slug: "nord", title: "Hvalsafari i nord med en veldig lang tittel som ikke tar slutt før den har sagt hvor man skal møte opp og når båten går", fylke: "Nordland", kommune: "Andøy", category: "dyreliv_safari", provider_id: "lite", booking_url: null });
    e({ slug: "kokk", title: "Matkurs", category: "mat_drikke" });
    e({ slug: "uten-fylke", title: "Tur uten fylke", fylke: null, kommune: null });
    e({ slug: "vilkar", title: "Alpint", booking_url: "https://turlaget.example.no/en/booking-conditions/" });
    e({ slug: "skummel", title: "Tur med dårlige adresser", provider_id: "lite", booking_url: "javascript:alert(1)//book", evidence_url: "data:text/html,book" });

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
        headers: { Host: "opplevagent.no", Accept: "text/html", "User-Agent": "opplevelse-test", "X-Forwarded-For": `${net}.${Math.floor(asked / 2500) % 250}.${1 + Math.floor(asked++ / 10) % 250}`, "Accept-Language": "nb", ...headers },
      }, (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => resolve({ status: res.statusCode || 0, headers: res.headers, body: Buffer.concat(chunks).toString("utf8") }));
      }).on("error", reject);
    });
    const turer = rader.map((r) => `/opplevelse/${r.slug}`);
    const pages = [...turer, "/tilbyder/alt", "/tilbyder/alt?page=2", "/tilbyder/lite", "/tilbyder/langt"];
    const read = async (list = pages): Promise<Svar[]> => { const out: Svar[] = []; for (const a of list) out.push(await ask(a)); return out; };

    // ── o1: off ──
    const before = await read();
    ok(before.every((r) => r.status === 200 && !r.body.includes("/bankpaa/")), "o1: off, the pages are as today", before.map((r) => r.status));
    for (const v of ["0", "nei", ""]) { setEnv(FLAG, v); ok((await read()).every((r, i) => r.body === before[i].body), `o1: «${v}» is off`); }
    setEnv(FLAG, null); setEnv(GAA_UT, "1");
    ok((await read()).every((r, i) => r.body === before[i].body), "o1: «Gå ut» alone does not change them");
    const liste = (await ask("/opplevelser")).body;
    setEnv(GAA_UT, null); setEnv(FLAG, "1");
    ok(!(await ask("/opplevelser")).body.includes("/bankpaa/") && liste.includes("/bankpaa/"), "o1: and this switch alone does not change the lists");
    filer.__setBankpaaDirForTesting(path.join(folder, "ikke-her"));
    ok((await read()).every((r, i) => r.body === before[i].body), "o1: without the packed files the pages are as today");
    filer.__setBankpaaDirForTesting(folder);
    const ny = require("./opplevagent-opplevelse") as typeof import("./opplevagent-opplevelse");
    const prevErr = console.error;
    let told = 0;
    console.error = () => { told++; };
    const broken = ny.gaaUtOpplevelse("<style></style></head>today", () => { throw new Error("test"); });
    console.error = prevErr;
    ok(broken === "<style></style></head>today" && told === 1, "o1: when the new page fails, the page of today is shown and the log says so");

    // ── o2, o3, o7: on ──
    const after = await read();
    const head = (s: string) => s.slice(0, s.indexOf("<style>"));
    const main = (s: string) => s.slice(s.indexOf("<main"), s.indexOf("</main>"));
    const data = (s: string) => (s.match(/<script type="application\/ld\+json"[^>]*>[\s\S]*?<\/script>/g) ?? []).join("\n");
    const once = <T>(l: T[]) => [...new Set(l)];
    const plainText = (s: string) => s.replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">");
    const text = (s: string) => plainText(s.replace(/<(script|noscript)\b[\s\S]*?<\/\1>/g, " ").replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").replace(/ ([.,:])/g, "$1");
    const hrefs = (s: string) => once([...s.replace(/<noscript>[\s\S]*?<\/noscript>/g, "").matchAll(/href="([^"]+)"/g)].map((m) => m[1]));
    const drawn = new Set([...css.matchAll(/\.([a-z][\w-]*)/gi)].map((m) => m[1]));
    const plain = new Set(["prov-contact", "map-loading", "mini-map-wrap", "dot", "pos"]);
    const sider = new Map(pages.map((p, i) => [p, { was: before[i].body, now: after[i].body }]));
    const side = (slug: string): string => sider.get(`/opplevelse/${slug}`)!.now;
    pages.forEach((name, i) => {
      const [was, now] = [before[i], after[i]];
      ok(now.status === 200 && ["cache-control", "content-type", "x-robots-tag", "vary", "link"].every((h) => now.headers[h] === was.headers[h]) && now.body.startsWith(head(was.body)) && data(now.body) === data(was.body) && data(was.body).length > 100,
        `o2: ${name} has the same status, headers, head and structured data`, now.status);
      ok(now.body.includes('<main id="main" class="ute"') && (now.body.match(/<h1\b/g) ?? []).length === 1 && now.body.includes('<header class="topp">') && now.body.includes('<footer class="bunn">') && !/\son[a-z]+="/.test(now.body.slice(now.body.indexOf("<body>"))), `o2: ${name} has the menu, the footer and one <h1>`);
      ok(!/undefined|\bnull\b|NaN|\{[a-z]+\}|\[object/.test(text(main(now.body))), `o2: ${name} has no hole in its text`, text(main(now.body)).match(/.{30}(?:undefined|\bnull\b|NaN|\{[a-z]+\}|\[object).{10}/)?.[0]);
      const missing = once([...now.body.slice(now.body.indexOf("<body>")).replace(/<(svg|script)[\s\S]*?<\/\1>/g, "").matchAll(/class="([^"]+)"/g)].flatMap((m) => m[1].split(/\s+/))).filter((c) => !drawn.has(c) && !plain.has(c));
      ok(missing.length === 0, `o7: ${name}: every class is drawn`, missing);
      const files = once([...now.body.matchAll(/\/bankpaa\/[0-9a-f]+\/([\w./-]+)/g)].map((m) => m[1]));
      ok(now.body.includes('<p class="bildenote">Bildet er laget på datamaskin</p>'), `o7: ${name} says that the picture is made on a computer`);
      ok(files.length > 2 && files.every((f) => fs.existsSync(path.join(folder, f))), `o7: ${name}: every file is there`, files.filter((f) => !fs.existsSync(path.join(folder, f))));
    });

    const gaaUt = require("./opplevagent-gaa-ut") as typeof import("./opplevagent-gaa-ut");
    rader.forEach((r, i) => {
      const [was, now] = [before[i].body, after[i].body];
      const ord = text(main(now)).toLowerCase();
      // Today's facts, as the page of today writes them: the table and «Kort fortalt».
      const fakta = [...main(was).matchAll(/<th scope="row">([^<]+)<\/th><td>([\s\S]*?)<\/td>|<dt>([^<]+)<\/dt><dd>([\s\S]*?)<\/dd>/g)].map((m) => [m[1] ?? m[3], text(m[2] ?? m[4]).trim()] as const);
      const borte = fakta.filter(([navn, verdi]) => {
        if (navn === "Varighet") return !ord.includes(gaaUt.varighet(r.duration_min as number, r.duration_max as number));
        if (navn === "Sesong") return !ord.includes(gaaUt.sesong(JSON.parse(String(r.season))));
        if (navn === "Kategori") return !hrefs(main(now)).includes(`/kategori/${r.category}`);
        if (navn === "Pris") return verdi === "Pris ikke oppgitt" ? ord.includes("pris") : !ord.replace(/\s/g, "").includes(verdi.toLowerCase().replace(/\s/g, ""));
        if (navn === "Bestilling") return Boolean(r.booking_type) && !ord.includes(verdi.toLowerCase());
        if (navn === "Tilbyder") return !ord.includes(verdi.replace(" (Brreg-verifisert)", "").toLowerCase()) || verdi.includes("(Brreg") !== ord.includes(`verifisert mot brønnøysundregistrene, org.nr. ${r.provider_id === "langt" ? "912 345 678" : "987 654 321"}.`);
        return !(navn === "Sted" ? verdi.split(", ") : [verdi]).every((v) => ord.includes(v.toLowerCase()));
      });
      ok(borte.length === 0, `o3: ${r.slug}: every fact is there (${fakta.length})`, borte);
      const vei = hrefs(main(was).replace(/<section class="related"[\s\S]*?<\/section>/, "")).filter((h) => h !== "/" && !h.includes("openstreetmap") && !(r.kommune === r.fylke && h.startsWith("/fylke/")) // Oslo is linked once
        && !(h.endsWith("/website") && r.provider_id === "alt" && r.booking_url === "https://turlaget.example.no/")); // the same page as «booking»: one name (o4)
      ok(vei.every((h) => hrefs(main(now)).includes(h)), `o3: ${r.slug}: every way out is there (${vei.length})`, vei.filter((h) => !hrefs(main(now)).includes(h)));
      const beskrivelse = String(r.description ?? "").replace(/\s+/g, " ").toLowerCase();
      ok(ord.includes(beskrivelse) && ord.includes(plainText(String(r.title_no ?? r.title)).toLowerCase()) && !ord.includes("publiseres fortløpende"), `o3: ${r.slug}: the title and the description are there`);
      ok(ord.includes("sist oppdatert 7. oktober 2026") === Boolean(r.updated_at === undefined) && ord.includes("kilde:") === (r.evidence_url === undefined), `o3: ${r.slug}: when it was updated, and the source`);
    });
    ok((side("tur-1").match(/<dt>/g) ?? []).length >= 5 && !side("tur-0").includes("<dt>") && !main(side("bare-navn")).includes('class="fakt"') && !main(side("bare-navn")).includes("Hvor er det?") && !main(side("bare-navn")).includes('class="hvor"') && !main(side("bare-navn")).includes('class="knapper"'), "o3: what is not known has no heading", (side("tur-1").match(/<dt>[^<]+/g) ?? []));
    ok(side("farlig").includes("&lt;b onclick=&quot;x&quot;&gt;langs") && !side("farlig").includes("<b onclick") && side("farlig").includes("Ved &lt;i&gt;kaia") && (side("farlig").match(/<p class="tekst-u">/g) ?? []).length === 2, "o3: the text is text, in its own paragraphs");
    ok(side("bare-navn").includes("Tilbyder under verifisering.") && !side("tur-0").includes("under verifisering"), "o3: a provider that is not checked is said to be so");

    // ── o4: the way to the provider ──
    const knapp = (slug: string) => /<p class="knapper"><a class="knapp" href="([^"]+)"[^>]*>([^<]+)<\/a>/.exec(side(slug))?.slice(1).map(plainText) ?? [];
    ok(knapp("farlig").join() === "/ut/opplevelse/e-farlig/booking,Bestill hos Turlaget <Test>" && (side("farlig").match(/\/booking"/g) ?? []).length === 3 && side("farlig").includes("Gå til bestillingen"), "o4: an address for booking: «Bestill»", knapp("farlig"));
    ok(knapp("tur-1").join() === "/ut/opplevelse/e-tur-1/booking,Gå til nettsiden" && !side("tur-1").includes("Gå til bestillingen"), "o4: a front page: «Gå til nettsiden»", knapp("tur-1"));
    ok(knapp("tur-5").join() === "/ut/opplevelse/e-tur-5/website,Gå til nettsiden" && (side("tur-5").match(/\/website"/g) ?? []).length === 3 && !side("tur-5").includes("Tilbyderens nettside"), "o4: only a website: the button, the bar and the list lead there, by one name", knapp("tur-5"));
    ok(!side("tur-1").includes("Tilbyderens nettside") && !side("tur-1").includes("/website"), "o4: an address for booking that is the provider's website is there once");
    ok(side("farlig").includes("/ut/opplevelse/e-farlig/website") && side("farlig").includes("Tilbyderens nettside"), "o4: two pages have two names");
    for (const [a, b, skal] of [["https://a.no", "https://www.a.no/", true], ["https://a.no/tur/?utm_source=x", "http://a.no/tur", true], ["https://a.no/tur", "https://a.no/", false], ["https://a.no/?id=1", "https://a.no/?id=2", false], ["https://a.no/", "ikke en adresse", false]] as const) ok(ny.sammeSide(a, b) === skal, `o4: ${a} and ${b} are ${skal ? "one page" : "two"}`);
    ok(!side("nord").includes('class="knapper"') && !side("nord").includes('class="fast'), "o4: no address, no button");
    ok(side("tur-1").includes('class="fast nede"') && side("tur-1").includes('href="tel:+4755001122" data-track-'), "o4: the bar on a phone, and the phone number is counted as today");
    for (const [url, skal] of [["https://a.no/book", true], ["https://booking.a.no/", true], ["https://a.no/nn/bestilling?x=1", true], ["https://a.no/billetter", true], ["https://www.facebook.com/a", false], ["https://a.no/", false], ["https://a.no/no/handbook", false], ["https://ticketmaster.no/x", true]] as const) ok(ny.erBestilling(url) === skal, `o4: ${url} is ${skal ? "" : "not "}for booking`);
    for (const url of ["https://www.rivernorth.no/bestillingsvilkar/", "https://www.vossresort.no/en/booking-conditions/", "https://dolmsundet-marina.no/bestilling-og-betalingsvilkar/", "https://a.no/bestillingsvilk%C3%A5r", "https://www.museumstavanger.no/billettpriser", "https://www.varangermuseum.no/prisliste-billetter-og-tjenester/",
      "https://booking.foldvik.no/min-side/logg-inn", "https://tusenfryd.no/kjop-billetter/for-bedrifter", "https://vestfossen.com/besok-oss/apningstider-billetter", "https://a.no/booking/login"]) ok(!ny.erBestilling(url), `o4: nobody books at ${url}`);
    for (const url of ["https://booking.gausta.com/no/pakker/2885639", "https://online.bookvisit.com/accommodation?channelId=1", "https://fareharbor.com/embeds/book/senjawild/", "https://booking.vitensenteret.com/no-no/inngangsbilletter", "https://www.nisser.no/bestilling"]) ok(ny.erBestilling(url), `o4: one books at ${url}`);
    ok(knapp("vilkar").join() === "/ut/opplevelse/e-vilkar/booking,Gå til nettsiden" && !side("vilkar").includes("Gå til bestillingen"), "o4: the terms are no place to book", knapp("vilkar"));
    ok(!main(side("skummel")).includes("javascript:") && !main(side("skummel")).includes("data:text") && !side("skummel").includes('class="knapper"') && !main(side("skummel")).includes("Kilde"), "o4: an address that is not http is no way out, and no source");
    for (const [navn, skal] of [["NJORD", "NJORD"], ["Nordland Adventures (Nordland Turselskap AS)", "Nordland Adventures"], ["Romsdalen AS", "Romsdalen"], ["Rødne Fjord Cruise / Hardangerfjord Express", "Rødne Fjord Cruise"], ["Vassfjellet — Trondheim", "Vassfjellet"], ["Stiftelsen for bevaring av gamle båter og sjøhus", "tilbyderen"], ["(uten navn)", "tilbyderen"], ["AS", "AS"], ["Sør-Trøndelag/Nord", "Sør-Trøndelag/Nord"]]) ok(ny.kortNavn(navn) === skal, `o4: «${navn}» is called «${skal}» on a button`, ny.kortNavn(navn));
    ok(!text(main(side("tur-4"))).includes("Du bestiller og betaler") && side("tur-4").includes("Gratis") && !text(main(side("tur-2"))).includes("Du bestiller og betaler") && side("tur-2").includes("Ingen forhåndsbestilling") && side("tur-1").includes("Du bestiller og betaler hos dem."), "o4: nobody books or pays for what is free or needs no booking");

    // ── o5: where ──
    ok(side("adresse").includes('id="mini-map"') && side("adresse").includes(".mini-map{") && !side("adresse").includes("ikke nøyaktig hvor"), "o5: a known point has its map");
    const kartlenke = (slug: string) => /href="(https:\/\/www\.openstreetmap\.org[^"]*)"/.exec(side(slug))?.[1] ?? "";
    ok(!side("bare-kommune").includes("mini-map") && text(side("bare-kommune")).includes("Voss i Vestland. Vi vet ikke nøyaktig hvor det er. Spør tilbyderen. Se Voss på kartet") && decodeURIComponent(kartlenke("bare-kommune")) === "https://www.openstreetmap.org/search?query=Voss, Vestland, Norge" && !side("bare-kommune").includes("60.6287"), "o5: the middle of a kommune is never drawn as the place: the link is a search for its name, not the stored point", kartlenke("bare-kommune"));
    ok(!side("oslo").includes("mini-map") && kartlenke("oslo") === "https://www.openstreetmap.org/search?query=Oslo%2C%20Norge" && !side("uten-fylke").includes("openstreetmap") && /<p class="hvor">Oslo<\/p>/.test(side("oslo")) && text(side("oslo")).includes("Hvor er det? Oslo. Vi vet"), "o5: a point in the sea is no point, and Oslo is said once");
    ok(text(side("tur-3")).includes("Oppmøte: Ved kaia i sentrum") && !side("tur-3").includes("ikke nøyaktig hvor"), "o5: a meeting place is an answer");

    // ── o6: more, and the provider ──
    const mer = (slug: string) => { const s = /<section class="fler">[\s\S]*?<\/section>/.exec(side(slug))?.[0] ?? ""; return { tittel: /<h2>([^<]*)/.exec(s)?.[1], slugs: [...s.matchAll(/\/opplevelse\/([^"]+)"/g)].map((m) => m[1]) }; };
    const rad = new Map(rader.map((r) => [r.slug, r]));
    const m0 = mer("tur-0");
    ok(m0.tittel === "Mer i Vestland" && m0.slugs.length === 6 && !m0.slugs.includes("tur-0") && m0.slugs.every((s) => rad.get(s)?.category === "natur_friluft") && rad.get(m0.slugs[0])?.kommune === "Voss", "o6: the same kind in the same fylke, the same kommune first", m0);
    ok(!rader.some((r) => r.category !== "mat_drikke" && mer(r.slug).slugs.includes("kokk")), "o6: the shops and places to eat are not shown to others yet");
    ok(mer("nord").slugs.length === 0 && !side("nord").includes('class="fler"'), "o6: nothing more there, no heading");
    ok(mer("oslo").slugs.length === 0, "o6: nor in Oslo");
    ok(mer("uten-fylke").slugs.length === 0 && !side("uten-fylke").includes('class="fler"'), "o6: without a fylke there are no others in the same fylke");
    const hos = (id: string, p = "") => sider.get(`/tilbyder/${id}${p}`)!;
    const slugs = (s: string) => [...main(s).matchAll(/href="\/opplevelse\/([^"?#]+)"/g)].map((m) => decodeURIComponent(m[1]));
    for (const id of ["alt", "lite", "langt"]) {
      const skal = rader.filter((r) => r.provider_id === id).map((r) => r.slug);
      ok(slugs(hos(id).now).sort().join() === skal.sort().join() && text(hos(id).now).includes(`${skal.length} opplevelser. Du bestiller hos tilbyderen.`), `o6: the page of «${id}» has its ${skal.length}`, slugs(hos(id).now).length);
      const vei = hrefs(main(hos(id).was)).filter((h) => !h.startsWith("/opplevelse/") && !h.includes("?page=") && h !== "/" && h !== "#");
      ok(vei.every((h) => hrefs(main(hos(id).now)).includes(h)), `o6: «${id}»: every way out is there`, vei.filter((h) => !hrefs(main(hos(id).now)).includes(h)));
    }
    const { GAA_UT_SLAG } = require("./opplevagent-gaa-ut-tekster") as typeof import("./opplevagent-gaa-ut-tekster");
    for (const id of ["lite", "langt"]) {
      const antall = new Map<string, number>();
      for (const r of rader) if (r.provider_id === id && r.category) antall.set(r.category, (antall.get(r.category) ?? 0) + 1);
      const flest = Math.max(...antall.values());
      const bilde = /class="utsyn">[\s\S]*?bilder\/([\w-]+)\.avif/.exec(hos(id).now)?.[1];
      ok([...antall].some(([k, n]) => n === flest && GAA_UT_SLAG[k].bilde === bilde), `o6: «${id}» has the picture of what it has most of`, [bilde, [...antall]]);
    }
    ok(slugs(hos("alt", "?page=2").now).join() === once(slugs(hos("alt", "?page=2").was)).join(), "o6: page 2 has the rows it has today");
    const alt = text(main(hos("alt").now));
    ok(["Turlaget <Test> AS", "Voss, Vestland", "Adresse: Elvegata 1, 5700 Voss", "Telefon: +47 55 00 11 22", "Nettside: turlaget.example.no", "Org.nr.: 987654321", "Verifisert mot Brønnøysundregistrene."].every((t) => alt.includes(t)) && !alt.includes("håndplukkede"), "o6: who it is, where, and how to reach them", alt.slice(-600));
    ok(!hos("lite").now.includes("Verifisert mot") && !hos("lite").now.includes('class="knapper"'), "o6: what is not known is not said");

    // ── o10: the order, and the page that tells of it ──
    const navn = (s: string) => [...s.matchAll(/class="opp"[^>]*><b>([\s\S]*?)<\/b>/g)].map((m) => m[1]);
    const stigende = (l: readonly string[]) => l.join("|") === [...l].sort((a, b) => a.localeCompare(b, "nb")).join("|");
    for (const id of ["alt", "lite", "langt"]) {
      const deler = main(hos(id).now).split('<section class="fylke"').slice(1).map(navn);
      ok(deler.length > 0 && deler.every((d) => d.length > 0 && stigende(d)), `o10: the page of «${id}» stands by name, each kind by itself`, deler.map((d) => d.slice(0, 5)));
    }
    for (const r of rader) {
      const l = mer(r.slug).slugs.map((s) => rad.get(s)!);
      const plass = l.map((x) => (x.category === r.category ? 0 : 2) + (x.kommune === r.kommune ? 0 : 1));
      if (l.length) ok(plass.join() === [...plass].sort().join() && [0, 1, 2, 3].every((p) => stigende(l.filter((_, i) => plass[i] === p).map((x) => String(x.title_no ?? x.title)))), `o10: ${r.slug}: the same kind first, then the same municipality, then by name`, l.map((x) => [x.category, x.kommune, x.title]));
    }
    const { OPPLEVELSE } = require("./opplevagent-gaa-ut-tekster") as typeof import("./opplevagent-gaa-ut-tekster");
    setEnv("PRODUSENTLOFTET_ENABLED", "1");
    const medTekst = (await ask("/slik-rangerer-vi")).body;
    setEnv(FLAG, null);
    const utenTekst = (await ask("/slik-rangerer-vi")).body;
    setEnv(FLAG, "1");
    setEnv("PRODUSENTLOFTET_ENABLED", null);
    ok(medTekst.replace(` ${OPPLEVELSE.rangering}`, "") === utenTekst && medTekst !== utenTekst && utenTekst.includes("Opplevelsene vi er sikrest på opplysningene til, kommer først."), "o10: «Slik rangerer vi» tells of this order while the switch is on");

    // ── o7: what is not a page ──
    const rest = ["/llms.txt", "/sitemap.xml", "/en/opplevelse/tur-1", "/en/tilbyder/alt", "/opplevelse/finnes-ikke", "/tilbyder/finnes-ikke"];
    setEnv(FLAG, null);
    const off = await read(rest);
    setEnv(FLAG, "1");
    const on = await read(rest);
    rest.forEach((name, i) => ok(on[i].body === off[i].body && on[i].status === off[i].status, `o7: ${name} is as before`, [off[i].status, on[i].status]));

    // ── o8: the preview ──
    const flags = require("../services/opplevagent-bankpaa-flags") as typeof import("../services/opplevagent-bankpaa-flags");
    ok(flags.isAnyBankpaaPageEnabled(), "o8: with this switch alone the packed files are served");
    setEnv(FLAG, null);
    ok(!flags.isAnyBankpaaPageEnabled(), "o8: no page is on");
    const KEY = "en-hemmelig-nokkel-bare-for-denne-testen";
    setEnv("RFB_FORHANDSVISNING_KEY", KEY);
    const seer = String((await ask(`/forhandsvisning/${KEY}`)).headers["set-cookie"] ?? "").split(";")[0];
    for (const address of ["/opplevelse/tur-1", "/tilbyder/alt"]) {
      const [seen, others] = [await ask(address, { Cookie: seer }), await ask(address)];
      ok(seen.body.includes('class="ute"') && seen.headers["cache-control"] === "private, no-store" && seen.headers["x-robots-tag"] === "noindex" && !others.body.includes('class="ute"'), `o8: ${address} opens for the browser with the cookie only, and is not kept`, seen.headers["cache-control"]);
    }

    // ── o9: the words ──
    const { alleOpplevelseTekster } = require("./opplevagent-gaa-ut-tekster") as typeof import("./opplevagent-gaa-ut-tekster");
    const { FORBUDT } = require("./opplevagent-bankpaa-tekster.test") as typeof import("./opplevagent-bankpaa-tekster.test");
    const ord = alleOpplevelseTekster();
    const sha = crypto.createHash("sha256").update(ord.join("\n")).digest("hex").slice(0, 32);
    ok(ord.length === ORD.antall && sha === ORD.sha, "o9: the words are the ones on the owner's list", [ord.length, sha]);
    const fly = fs.readFileSync(path.join(__dirname, "../../fly.toml"), "utf8");
    ok(ORD.godkjent !== null || !new RegExp(`^\\s*${FLAG}\\s*=`, "m").test(fly), "o9: the switch is not in fly.toml while the words wait for the owner");
    const isOn = (flag: string) => new RegExp(`^\\s*${flag}\\s*=\\s*['"](?:1|true)['"]`, "m").test(fly);
    ok(isOn(FLAG) === isOn(GAA_UT), "o9: «Gå ut» and the page of one experience are on or off together in fly.toml");
    ok(!isOn(GAA_UT) || isOn("OPPLEVAGENT_GAMLE_SIDER_VIDERE_ENABLED"), "o9: «Gå ut» is not on in fly.toml while its lists still show the old pages of producers of drinks (G1)");
    for (const t of ord) ok(!FORBUDT.some((re) => re.test(t.toLowerCase())) && !/\b(øl|sider|vin|brennevin|alkohol|rus|gratis|garanti|book nå)\b/i.test(t), `o9: «${t.slice(0, 40)}» keeps the owner's rules`);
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
  return { passed, failed: failures.length, failures };
}

if (require.main === module) {
  runOpplevagentOpplevelseTests({ log: true }).then((r) => {
    console.log(`\nopplevagent-opplevelse: ${r.passed} passed, ${r.failed} failed`);
    process.exit(r.failed ? 1 : 0);
  });
}
