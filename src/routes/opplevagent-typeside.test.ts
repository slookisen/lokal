/**
 * opplevagent-typeside.test.ts — A2A dev-request 2026-12-26-opplevagent-gamle-sider-nytt-design-og-videresending,
 * G1b: the page of one kind of producer in the look of «Bank på», through the site's own router.
 *
 *   t1  off, whatever the switch is set to, in English, without the packed files, or when the doors cannot be
 *       read: the page of today, byte for byte.
 *   t2  on: status and headers as today; in the head only the title, the description and the way back are new,
 *       and the same three everywhere they stand.
 *   t3  every producer of the kind is a door on the first page, also those today's page has on page 2, and nobody
 *       else: not a hidden one, not another kind. By name. Today's facts about each one are there.
 *   t4  one place, several places, and somebody who takes requests: the words fit.
 *   t5  the way to the other kinds, to all the doors and to the search; the map is today's; every class is drawn;
 *       every file is there; it can be used without a script.
 *   t6  aliases, unknown and empty kinds, the sitemap and llms.txt are as before, and the old list is untouched.
 *   t7  the preview: this browser only, and not kept.
 *   t8  the words are the ones on the owner's list and keep the owner's rules; the switch is not in fly.toml while they wait.
 *
 * Own :memory: database, files packed into a folder of its own, a loopback server. Sets and restores the switches.
 *
 * Exported runOpplevagentTypesideTests({log}) -> TestSummary; wired into tests/test.ts.
 * Standalone: npx tsx src/routes/opplevagent-typeside.test.ts
 */
import * as crypto from "node:crypto";
import express from "express";
import * as fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import * as os from "node:os";
import * as path from "node:path";

export interface TestSummary { passed: number; failed: number; failures: string[] }

/** The list the site's owner reads. `godkjent`: the date he said yes, word for word; null while it waits. */
const ORD = { antall: 9, sha: "6924b5d95a20bf0bbaf513e399bbada1", godkjent: "2026-12-26" as string | null };
const FLAG = "OPPLEVAGENT_TYPESIDER_V2_ENABLED";
const FORSIDE = "OPPLEVAGENT_FORSIDE_V3_ENABLED";
const ENV_KEYS = [FLAG, FORSIDE, "OPPLEVAGENT_PROFIL_V2_ENABLED", "OPPLEVAGENT_GAMLE_SIDER_VIDERE_ENABLED", "OPPLEVAGENT_LANG_SWITCHER_ENABLED", "EXPERIENCES_DB_PATH", "ENABLE_EXPERIENCES", "DB_PATH", "RFB_FORHANDSVISNING_KEY", "BOOKING_DISPATCH_ENABLED"];

interface Svar { status: number; headers: http.IncomingHttpHeaders; body: string }

export async function runOpplevagentTypesideTests(opts: { log?: boolean } = {}): Promise<TestSummary> {
  const log = opts.log ?? false;
  let passed = 0;
  const failures: string[] = [];
  const ok = (cond: boolean, label: string, detail?: unknown): void => {
    if (cond) { passed++; if (log) console.info(`  ✓ ${label}`); return; }
    const msg = `✗ ${label}${detail === undefined ? "" : ` — ${JSON.stringify(detail)?.slice(0, 700)}`}`;
    failures.push(msg);
    if (log) console.info(`  ${msg}`);
  };
  const prevEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  const setEnv = (k: string, v: string | null): void => { if (v === null) delete process.env[k]; else process.env[k] = v; };
  const src = path.join(__dirname, "..") + path.sep;
  const loaded = Object.keys(require.cache).filter((k) => k.startsWith(src)).map((k) => [k, require.cache[k]] as const);
  const forget = () => { for (const k of Object.keys(require.cache)) if (k.startsWith(src)) delete require.cache[k]; };
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "oa-typeside-"));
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
    setEnv("BOOKING_DISPATCH_ENABLED", "true");
    try { (require("../config/vertical-config") as typeof import("../config/vertical-config")).loadConfigsAtBoot(); } catch { /* loaded already */ }
    dbFactory.__resetDbFactoryForTesting();
    const db = dbFactory.getDb("experiences");
    const inn = db.prepare(
      `INSERT INTO experience_providers (id, navn, vertical, fylke, kommune, poststed, producer_type, booking_live, catalog_hidden, brreg_active, slug, epost, hjemmeside, lat, lon, geocode_confidence, enrichment_state, verification_status, source, confidence)
       VALUES (@id, @navn, 'experiences', 'Vestland', @kommune, @kommune, @type, @live, @hidden, 1, @id, @epost, @side, @lat, @lon, @conf, 'raw', 'pending_verify', 'test-fixture', 'medium')`);
    const p = (id: string, navn: string, type: string | null, o: Record<string, unknown> = {}) =>
      inn.run({ id, navn, type, kommune: "Voss", live: null, hidden: null, epost: null, side: `https://${id}.example.no`, lat: null, lon: null, conf: null, ...o });
    const BRYGGERIER = Array.from({ length: 30 }, (_, i) => ({ id: `brygg-${i}`, navn: `${String.fromCharCode(65 + ((i * 7) % 26))}${i} Bryggeri` }));
    BRYGGERIER.forEach((b, i) => p(b.id, b.navn, "bryggeri", { kommune: ["Voss", "Ås", "Florø"][i % 3], ...(i < 3 ? { lat: 60.6 + i / 10, lon: 6.4, conf: "high" } : {}) }));
    p("farlig", `Ære <b onclick="x">& "Øl"</b>`, "bryggeri");
    p("skjult", "Skjult Bryggeri", "bryggeri", { hidden: 1 });
    p("sideri-1", "Tunet Sideri", "sideri", { live: 1, epost: "post@tunet.example.no" });
    p("sideri-2", "Hagen Cideri", "cideri");
    p("mjod-1", "Honninghuset", "mjøderi");
    p("uten-type", "Ukjent Slag", null);

    const { buildBankpaa } = require("../bankpaa/build.js") as { buildBankpaa: (out: string) => unknown };
    buildBankpaa(folder);
    filer.__setBankpaaDirForTesting(folder);
    const css = fs.readFileSync(path.join(folder, "css/typeside.css"), "utf8");

    const app = express();
    app.set("trust proxy", 1);
    app.use((require("../middleware/opplevagent-forhandsvisning") as typeof import("../middleware/opplevagent-forhandsvisning")).opplevagentForhandsvisning);
    app.use((req: any, _res, next) => {
      req.lang = /^\/en(\/|$)/.test(req.path) ? "en" : "no";
      if (req.lang === "en") req.url = req.url.replace(/^\/en\/?/, "/");
      next();
    });
    app.use((require("./experiences-seo") as typeof import("./experiences-seo")).default as any);
    app.use((_req, res) => { res.status(404).send("not found"); });
    server = await new Promise<http.Server>((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
    const port = (server.address() as AddressInfo).port;
    let asked = 0;
    const net = `100.${64 + Math.floor(Math.random() * 64)}`;
    const ask = (address: string, headers: Record<string, string> = {}) => new Promise<Svar>((resolve, reject) => {
      http.get({
        host: "127.0.0.1", port, path: encodeURI(address), agent: false,
        headers: { Host: "opplevagent.no", Accept: "text/html", "User-Agent": "typeside-test", "X-Forwarded-For": `${net}.0.${1 + Math.floor(asked++ / 10) % 250}`, "Accept-Language": "nb", ...headers },
      }, (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => resolve({ status: res.statusCode || 0, headers: res.headers, body: Buffer.concat(chunks).toString("utf8") }));
      }).on("error", reject);
    });
    const K = "/kategori/gardssalg";
    const pages = [`${K}/bryggeri`, `${K}/bryggeri?page=2`, `${K}/sider`, `${K}/mjod`];
    const rest = [K, `${K}/sideri`, `${K}/kombucha`, `${K}/finnes-ikke`, `/en${K}/bryggeri`, "/sitemap.xml", "/llms.txt"];
    const seo = require("./experiences-seo") as typeof import("./experiences-seo");
    const read = async (list: readonly string[]): Promise<Svar[]> => { const out: Svar[] = []; for (const a of list) { seo.__resetExperiencesSitemapCacheForTesting(); out.push(await ask(a)); } return out; };

    // ── t1: off ──
    const before = await read(pages);
    const restBefore = await read(rest);
    const same = async (label: string) => { const now = await read(pages); ok(now.every((r, i) => r.body === before[i].body && r.status === before[i].status), label); };
    ok(before.every((r) => r.status === 200 && !r.body.includes("/bankpaa/")), "t1: off, the pages are as today", before.map((r) => r.status));
    for (const v of ["0", "nei", ""]) { setEnv(FLAG, v); await same(`t1: «${v}» is off`); }
    setEnv(FLAG, "1");
    filer.__setBankpaaDirForTesting(path.join(folder, "ikke-her"));
    await same("t1: without the packed files the pages are as today");
    filer.__setBankpaaDirForTesting(folder);

    // ── t2: the head ──
    const after = await read(pages);
    const { TYPESIDE } = require("./opplevagent-typeside") as typeof import("./opplevagent-typeside");
    const plain = (s: string) => s.replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">");
    const text = (s: string) => plain(s.replace(/<(script|style|noscript)\b[\s\S]*?<\/\1>/g, " ").replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").replace(/ ([.,:])/g, "$1");
    const main = (s: string) => s.slice(s.indexOf("<main"), s.indexOf("</main>"));
    const head = (s: string) => s.slice(0, s.indexOf("<style>") < 0 ? undefined : s.indexOf("<style>"));
    const navn = ["bryggeri", "bryggeri", "sider", "mjod"] as const;
    const antall = [31, 31, 2, 1];
    pages.forEach((name, i) => {
      const [was, now] = [before[i], after[i]];
      ok(now.status === 200 && ["cache-control", "content-type", "x-robots-tag", "vary", "link"].every((h) => now.headers[h] === was.headers[h]), `t2: ${name}: status and headers as today`);
      const tittel = `${TYPESIDE[navn[i]]} | Opplevagent`;
      const om = antall[i] === 1 ? TYPESIDE.beskrivelseEn : TYPESIDE.beskrivelse.replace("{antall}", String(antall[i]));
      const h = now.body.slice(0, now.body.indexOf('<link rel="preload"'));
      const gammelTittel = /<title>([^<]+)/.exec(was.body)![1];
      const gammelOm = /name="description" content="([^"]+)"/.exec(was.body)![1];
      const ventet = head(was.body).replaceAll(gammelTittel, tittel).replaceAll(gammelTittel.replace(" | Opplevagent", ""), TYPESIDE[navn[i]]).replaceAll(gammelOm, om)
        .replace(/\{"@type":"ListItem","position":2,"name":"Gårdssalg og smaking","item":"[^"]+"\},/, "").replace('"position":3', '"position":2');
      ok(h.trim() === ventet.trim() && !h.includes("smaking"), `t2: ${name}: only the title, the description and the way back are new in the head`, [h.length, ventet.length]);
      ok((now.body.match(/<h1\b/g) ?? []).length === 1 && now.body.includes(`<h1>${TYPESIDE[navn[i]]}</h1>`) && now.body.includes('<header class="topp">') && now.body.includes('<footer class="bunn">') && !/\son[a-z]+="/.test(now.body.slice(now.body.indexOf("<body>"))), `t2: ${name}: one heading, the menu, the footer, no script in an attribute`);
      ok(!/undefined|\bnull\b|NaN|\{[a-z]+\}|\[object/.test(text(main(now.body))), `t2: ${name}: no hole in the text`);
    });

    // ── t3: who stands there ──
    const dorer = (s: string) => [...main(s).matchAll(/<a class="hus h\d" href="\/kategori\/gardssalg\/produsent\/([^"]+)">[\s\S]*?<b>([\s\S]*?)<\/b>(?:<small>([^<]*)<\/small>)?/g)].map((m) => ({ slug: decodeURIComponent(m[1]), navn: plain(m[2]), under: plain(m[3] ?? "") }));
    const gamle = (s: string) => [...new Set([...s.matchAll(/href="\/kategori\/gardssalg\/produsent\/([^"]+)"/g)].map((m) => decodeURIComponent(m[1])))];
    const brygg = dorer(after[0].body);
    ok(brygg.length === 31 && brygg.map((d) => d.slug).sort().join() === [...new Set([...gamle(before[0].body.replace(/<script[\s\S]*?<\/script>/g, "")), ...gamle(before[1].body.replace(/<script[\s\S]*?<\/script>/g, ""))])].sort().join(), "t3: every brewery of today's two pages is a door on the first", brygg.length);
    ok(!main(after[0].body).includes("skjult") && !brygg.some((d) => d.slug.startsWith("sideri") || d.slug === "uten-type"), "t3: nobody hidden, and nobody of another kind");
    const iRekke = (l: string[]) => l.join("|") === [...l].sort((a, b) => a.localeCompare(b, "nb")).join("|");
    ok(dorer(after[2].body).map((d) => d.slug).join() === "sideri-2,sideri-1" && iRekke(dorer(after[2].body).map((d) => d.navn)), "t3: both spellings of a kind, by name");
    ok(brygg.map((d) => d.slug).join() === [...gamle(before[0].body.replace(/<script[\s\S]*?<\/script>/g, "")), ...gamle(before[1].body.replace(/<script[\s\S]*?<\/script>/g, ""))].join(), "t3: in today's order");
    ok(brygg.every((d) => d.under.includes("Voss") || d.under.includes("Ås") || d.under.includes("Florø")), "t3: where each one is", brygg.find((d) => !d.under));
    ok(after[0].body.includes("&lt;b onclick=&quot;x&quot;&gt;") && !after[0].body.includes("<b onclick"), "t3: a name is text");
    ok(dorer(after[1].body).length === 31, "t3: an address with ?page=2 has them all too");

    // ── t4: the words fit ──
    const [mange, , par, en] = after.map((r) => text(main(r.body)));
    ok(mange.includes("31 steder. Åpne ei dør") && !mange.includes("Da står det på døra") && !mange.includes("Tar imot forespørsler"), "t4: several, and nobody takes requests here");
    ok(par.includes("2 steder. Åpne ei dør") && par.includes("Noen tar imot forespørsler om besøk her. Da står det på døra.") && (after[2].body.match(/<em class="tar">/g) ?? []).length === 1, "t4: one of them takes requests, and it stands on that door");
    ok(en.includes(TYPESIDE.beskrivelseEn) && !en.includes("1 steder"), "t4: one place is not «1 steder»");

    // ── t5: the ways out, the map, the look ──
    const hrefs = (s: string) => [...new Set([...s.replace(/<noscript>[\s\S]*?<\/noscript>/g, "").matchAll(/href="([^"]+)"/g)].map((m) => m[1]))];
    ok([`${K}/bryggeri`, `${K}/sider`, `${K}/mjod`].every((h) => hrefs(main(after[0].body)).includes(h)) && !after[0].body.includes(`${K}/kombucha`) && (main(after[0].body).match(/aria-current="page"/g) ?? []).length === 1, "t5: the way to the other kinds there are, and which one this is");
    ok(after[0].body.includes(`<a href="${K}">${TYPESIDE.alle}</a>`), "t5: without the new front page, «Alle dørene» leads to the list");
    setEnv(FORSIDE, "1");
    ok((await ask(pages[0])).body.includes(`<a href="/#dorer">${TYPESIDE.alle}</a>`), "t5: with it, to the doors there");
    setEnv(FORSIDE, null);
    ok(/<form class="sok" action="\/sok" method="get"[\s\S]*?name="q"[\s\S]*?name="category" value="gardssalg"/.test(after[0].body), "t5: the search, among the producers as today");
    const kart = (s: string) => /<section class="map-section"[\s\S]*?<\/section>/.exec(s)?.[0] ?? "";
    ok(kart(after[0].body).length > 500 && kart(after[0].body) === kart(before[0].body) && after[0].body.includes(".fylke-map{") && !kart(after[3].body), "t5: the map is today's, and there is none without a position");
    ok([0, 3].every((i) => ["dorerLaget", "regel1", "regel2", "regel3"].every((k) => after[i].body.includes(`>${(require("./opplevagent-bankpaa-tekster") as typeof import("./opplevagent-bankpaa-tekster")).FORSIDE[k as "regel1"]}</p>`))), "t5: that the doors are made on a computer, and the three rules of a visit");
    ok(after[0].body.includes('<a href="#gardssalg-map-h">Se stedene på kart</a>') && after[0].body.includes('id="gardssalg-map-h"') && !after[3].body.includes("gardssalg-map-h"), "t5: a way down to the map, where there is one");
    ok(/\.typeside \.dorer li\{content-visibility:visible\}/.test(css), "t5: the doors have their real height from the start, so that the way down ends at the map and not past it");
    const drawn = new Set([...css.matchAll(/\.([a-z][\w-]*)/gi)].map((m) => m[1]));
    pages.forEach((name, i) => {
      const missing = [...new Set([...after[i].body.slice(after[i].body.indexOf("<body>")).replace(/<(svg|script)[\s\S]*?<\/\1>/g, "").matchAll(/class="([^"]+)"/g)].flatMap((m) => m[1].split(/\s+/)))].filter((c) => !drawn.has(c) && !["dot", "dot-address", "dot-kommune", "map-loading"].includes(c));
      ok(missing.length === 0, `t5: ${name}: every class is drawn`, missing);
      const files = [...new Set([...after[i].body.matchAll(/\/bankpaa\/[0-9a-f]+\/([\w./-]+)/g)].map((m) => m[1]))];
      ok(files.length > 1 && files.every((f) => fs.existsSync(path.join(folder, f))), `t5: ${name}: every file is there`, files);
    });
    ok(/html:not\(\.js\) \.typeside \.dorer \.hus \.b\{display:block\}/.test(css) && after[0].body.includes('class="gata las"'), "t5: the doors are drawn without a script");

    // ── t6: the rest ──
    const restAfter = await read(rest);
    rest.forEach((name, i) => ok(restAfter[i].body === restBefore[i].body && restAfter[i].status === restBefore[i].status && restAfter[i].headers.location === restBefore[i].headers.location, `t6: ${name} is as before`, [restBefore[i].status, restAfter[i].status]));

    // ── «Med i AI-svar» ──
    const { getDb: hoved } = require("../database/init") as typeof import("../database/init");
    const levert = require("../services/profile-ai-deliveries") as typeof import("../services/profile-ai-deliveries");
    const talt = () => { levert.flushAiDeliveries(); return (hoved().prepare("SELECT profile_id FROM profile_ai_deliveries WHERE vertical_id = 'experiences' AND channel = 'ai_page_list' ORDER BY profile_id").all() as Array<{ profile_id: string }>).map((r) => r.profile_id); };
    levert.__resetAiDeliveriesForTesting();
    const chatgpt = { "User-Agent": "Mozilla/5.0 (compatible; ChatGPT-User/1.0; +https://openai.com/bot)" };
    await ask(pages[0], chatgpt);
    ok(JSON.stringify(talt()) === JSON.stringify([...BRYGGERIER.map((b) => b.id), "farlig"].sort()), "t3: an assistant that reads the page is counted for every producer on it, and for no hidden one", talt());
    hoved().prepare("DELETE FROM profile_ai_deliveries").run();
    levert.__resetAiDeliveriesForTesting();
    setEnv(FLAG, null);
    await ask(pages[0], chatgpt);
    ok(talt().length === 24, "t1: off, for the 24 on today's page", talt().length);
    setEnv(FLAG, "1");

    // ── t7: the preview ──
    const flags = require("../services/opplevagent-bankpaa-flags") as typeof import("../services/opplevagent-bankpaa-flags");
    ok(flags.isAnyBankpaaPageEnabled(), "t7: with this switch alone the packed files are served");
    setEnv(FLAG, null);
    ok(!flags.isAnyBankpaaPageEnabled(), "t7: no page is on");
    const KEY = "en-hemmelig-nokkel-bare-for-denne-testen";
    setEnv("RFB_FORHANDSVISNING_KEY", KEY);
    const seer = String((await ask(`/forhandsvisning/${KEY}`)).headers["set-cookie"] ?? "").split(";")[0];
    const [seen, others] = [await ask(pages[0], { Cookie: seer }), await ask(pages[0])];
    ok(seen.body.includes('class="typeside"') && seen.headers["cache-control"] === "private, no-store" && others.body === before[0].body, "t7: the page opens for the browser with the cookie only, and is not kept", seen.headers["cache-control"]);

    // ── t8: the words ──
    const { FORBUDT } = require("./opplevagent-bankpaa-tekster.test") as typeof import("./opplevagent-bankpaa-tekster.test");
    const ord = Object.values(TYPESIDE) as string[];
    const sha = crypto.createHash("sha256").update(ord.join("\n")).digest("hex").slice(0, 32);
    ok(ord.length === ORD.antall && sha === ORD.sha, "t8: the words are the ones on the owner's list", [ord.length, sha]);
    const fly = fs.readFileSync(path.join(__dirname, "../../fly.toml"), "utf8");
    ok(ORD.godkjent !== null || !new RegExp(`^\\s*["']?${FLAG}["']?\\s*=`, "m").test(fly), "t8: the switch is not in fly.toml while the words wait for the owner");
    for (const t of ord) ok(!FORBUDT.some((re) => re.test(t.toLowerCase())) && !/smaking|gratis|gårdssalg/i.test(t), `t8: «${t.slice(0, 40)}» keeps the owner's rules`);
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
  runOpplevagentTypesideTests({ log: true }).then((r) => {
    console.log(`\nopplevagent-typeside: ${r.passed} passed, ${r.failed} failed`);
    process.exit(r.failed ? 1 : 0);
  });
}
