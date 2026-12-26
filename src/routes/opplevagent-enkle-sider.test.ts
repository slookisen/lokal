/**
 * opplevagent-enkle-sider.test.ts — A2A dev-request 2026-12-26-opplevagent-
 * gamle-sider-nytt-design-og-videresending, G2: the small pages around a visit
 * in the look of «Bank på» (routes/opplevagent-enkle-sider.ts), with the site's
 * own routers, in one process.
 *
 *   e1  off, whatever the switch is set to, or without the packed files: every
 *       page as it is today.
 *   e2  on: the same status, the same answer headers and the same head, and the
 *       page's own content letter for letter, with its scripts after it.
 *   e3  the picture: the door is open only for a visit the producer has said yes
 *       to, and never a room with equipment beside a producer's name.
 *   e4  every class the content uses is drawn, and every page has one <h1>.
 *   e5  every page of the signed-in owner keeps the look it has (that is G4).
 *   e7  the secret preview (middleware/opplevagent-forhandsvisning.ts itself)
 *       opens the new pages for one browser, and not the owner's.
 *   e6  what the pages send works as before.
 *
 * Own :memory: database, files packed into a folder of its own, a loopback
 * server. Sets and restores the switches.
 *
 * Exported runOpplevagentEnkleSiderTests({log}) -> TestSummary; wired into tests/test.ts.
 * Standalone: npx tsx src/routes/opplevagent-enkle-sider.test.ts
 */
import express from "express";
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

const FLAG = "OPPLEVAGENT_ENKLE_SIDER_V2_ENABLED";
const ENV_KEYS = [
  FLAG, "OPPLEVAGENT_FORSIDE_V3_ENABLED", "OPPLEVAGENT_PROFIL_V2_ENABLED", "OPPLEVAGENT_FOR_PRODUSENTER_ENABLED", "OPPLEVAGENT_HANDVERKSFILM_ENABLED",
  "OPPLEVAGENT_LANG_SWITCHER_ENABLED", "GARDSSALG_HONEST_RECEIPT_ENABLED", "GARDSSALG_CANCEL_ENABLED", "GARDSSALG_CLAIM_CONFIRM_STEP_ENABLED",
  "GARDSSALG_SELF_REGISTER_ENABLED", "OA_OWNER_FEATURES_ENABLED", "GARDSSALG_OWNER_DASHBOARD_ENABLED", "OWNER_FEATURES_ALLOWED_SUBJECTS", "RFB_FORHANDSVISNING_KEY", "OPPLEVAGENT_PROFILE_REQUESTS_ENABLED", "PRODUSENTLOFTET_ENABLED", "EXPERIENCES_DB_PATH", "ENABLE_EXPERIENCES", "BOOKING_DISPATCH_ENABLED", "DB_PATH",
];

interface Svar { status: number; headers: http.IncomingHttpHeaders; body: string }

export async function runOpplevagentEnkleSiderTests(opts: { log?: boolean } = {}): Promise<TestSummary> {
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
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "oa-enkle-"));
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
    setEnv("GARDSSALG_HONEST_RECEIPT_ENABLED", "true");
    setEnv("GARDSSALG_CANCEL_ENABLED", "true");
    setEnv("GARDSSALG_CLAIM_CONFIRM_STEP_ENABLED", "true");
    setEnv("OA_OWNER_FEATURES_ENABLED", "1");
    setEnv("OWNER_FEATURES_ALLOWED_SUBJECTS", "gardssalg:p-a");
    setEnv("GARDSSALG_OWNER_DASHBOARD_ENABLED", "1");
    try { (require("../config/vertical-config") as typeof import("../config/vertical-config")).loadConfigsAtBoot(); } catch { /* loaded already */ }
    dbFactory.__resetDbFactoryForTesting();
    const db = dbFactory.getDb("experiences");
    const p = (id: string, navn: string, slug: string, o: Record<string, unknown> = {}) => db.prepare(
      `INSERT INTO experience_providers (id, navn, slug, vertical, fylke, kommune, producer_type, booking_live, brreg_active, org_nr, brreg_verified, epost, content_source,
         enrichment_state, verification_status, source, confidence)
       VALUES (@id, @navn, @slug, 'experiences', 'Vestland', 'Voss', 'bryggeri', @live, 1, @org, 1, @epost, 'manual', 'raw', 'pending_verify', 'test-fixture', 'medium')`)
      .run({ id, navn, slug, live: 1, org: null, epost: null, ...o });
    p("p-a", "Fossen Bryggeri", "fossen-bryggeri", { org: "912345678", epost: "post@fossen.example.no" });
    p("p-b", "Tunet Bryggeri", "tunet-bryggeri", { live: null });

    const store = require("../services/booking-store") as typeof import("../services/booking-store");
    const claims = require("../services/gardssalg-claim") as typeof import("../services/gardssalg-claim");
    const besok = (o: Record<string, string | null> = {}) => {
      const b = store.createBooking({ provider_id: "p-a", slot_at: "2030-06-01T13:00", party_size: 2, guest_name: "Kari <Test>", guest_email: "kari@gjest.invalid", notes: "Vi er to" } as Parameters<typeof store.createBooking>[0]);
      for (const [k, v] of Object.entries(o)) db.prepare(`UPDATE gardssalg_bookings SET ${k} = ? WHERE booking_id = ?`).run(v, b.booking_id);
      return b;
    };
    const venter = besok();
    const ja = besok({ pre_status: "provider_confirmed", respond_token_used_at: "2030-01-01T00:00:00.000Z" });
    const nei = besok({ pre_status: "provider_declined", respond_token_used_at: "2030-01-01T00:00:00.000Z" });
    const ny = besok({ pre_status: "time_suggested", suggested_slot_at: "2030-06-02T11:00:00.000Z", guest_decision_token: "beslutning-0123456789abcdef" });
    const utlopt = besok({ pre_status: "expired" });
    const avlyst = besok({ pre_status: "provider_confirmed", status: "cancelled", cancelled_by: "guest", cancelled_at: "2030-01-01T00:00:00.000Z" });
    const link = await claims.issueClaimMagicLink("p-a", undefined, { isTest: true });
    if (!link.ok) throw new Error(`no claim link: ${link.error}`);

    const { buildBankpaa } = require("../bankpaa/build.js") as { buildBankpaa: (out: string) => unknown };
    buildBankpaa(folder);
    filer.__setBankpaaDirForTesting(folder);
    const css = fs.readFileSync(path.join(folder, "css/enkel.css"), "utf8");

    const app = express();
    app.set("trust proxy", 1);
    app.use(express.json());
    app.use((require("../middleware/opplevagent-forhandsvisning") as typeof import("../middleware/opplevagent-forhandsvisning")).opplevagentForhandsvisning);
    app.use((require("./gardssalg-claim") as typeof import("./gardssalg-claim")).default as any);
    app.use((require("./experiences-seo") as typeof import("./experiences-seo")).default as any);
    server = await new Promise<http.Server>((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
    const port = (server.address() as AddressInfo).port;
    let asked = 0;
    const net = `100.${64 + Math.floor(Math.random() * 64)}`;
    const ask = (address: string, o: { form?: string; headers?: Record<string, string> } = {}) => new Promise<Svar>((resolve, reject) => {
      const req = http.request({
        host: "127.0.0.1", port, path: address, agent: false, method: o.form === undefined ? "GET" : "POST",
        headers: {
          Host: "opplevagent.no", Accept: "text/html", "User-Agent": "enkle-sider-test", "X-Forwarded-For": `${net}.${Math.floor(asked / 2500) % 250}.${1 + Math.floor(asked++ / 10) % 250}`, "Accept-Language": "nb",
          ...(o.form === undefined ? {} : { "Content-Type": "application/x-www-form-urlencoded", "Content-Length": Buffer.byteLength(o.form) }), ...o.headers,
        },
      }, (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => resolve({ status: res.statusCode || 0, headers: res.headers, body: Buffer.concat(chunks).toString("utf8") }));
      });
      req.on("error", reject);
      req.end(o.form);
    });

    const K = "/kategori/gardssalg";
    const status = (b: { booking_ref: string; guest_status_token: string | null }) => `${K}/status/${b.booking_ref}/${b.guest_status_token}`;
    /** Every page, the door beside it, and the status it answers with. */
    const pages: Array<[string, string, "lukket" | "apen" | "ring", number]> = [
      ["the form, after an error", `${K}/book/fossen-bryggeri?error=ugyldig`, "lukket", 200],
      ["the form of one that takes no visits", `${K}/book/tunet-bryggeri`, "lukket", 200],
      ["the receipt", `${K}/book/fossen-bryggeri/confirm/${venter.booking_ref}?t=${venter.guest_status_token}`, "lukket", 200],
      ["the receipt without the guest's token", `${K}/book/fossen-bryggeri/confirm/${venter.booking_ref}`, "lukket", 200],
      ["the receipt of a confirmed visit", `${K}/book/fossen-bryggeri/confirm/${ja.booking_ref}`, "apen", 200],
      ["the status while waiting", status(venter), "lukket", 200],
      ["the status when it is yes", status(ja), "apen", 200],
      ["the status when it is no", status(nei), "lukket", 200],
      ["the status when nobody answered", status(utlopt), "lukket", 200],
      ["the status of a visit called off", status(avlyst), "lukket", 200],
      ["calling a confirmed visit off, the guest", `${status(ja)}/avlys`, "apen", 200],
      ["taking a request back, the guest", `${status(venter)}/avlys`, "lukket", 200],
      ["calling a visit off, the producer", `${K}/svar/${ja.respond_token}/avlys`, "apen", 200],
      ["the producer's answer", `${K}/svar/${venter.respond_token}`, "lukket", 200],
      ["the producer's answer, given", `${K}/svar/${ja.respond_token}?done=bekreftet`, "apen", 200],
      ["the guest's answer to a new time", `${K}/gjestesvar/beslutning-0123456789abcdef`, "lukket", 200],
      ["attendance", `${K}/bekreft/${ja.confirm_token}`, "apen", 200],
      ["«Ta over profilen»", `${K}/eier/fossen-bryggeri`, "lukket", 200],
      ["«Ta over profilen», sent", `${K}/eier/fossen-bryggeri?status=sent`, "lukket", 200],
      ["«Ta over profilen» without an address", `${K}/eier/tunet-bryggeri`, "lukket", 200],
      ["«Ta over profilen», the link", `${K}/eier/magic-link-verify?token=${link.claim.token}`, "lukket", 200],
      ["«Ta over profilen», a link that is used up", `${K}/eier/magic-link-verify?token=${"0".repeat(64)}`, "lukket", 200],
      ["«Ta over profilen», an unknown producer", `${K}/eier/finnes-ikke`, "lukket", 404],
      ["the search for a business", "/for-tilbydere/finn", "lukket", 200],
      ["the search, with hits", "/for-tilbydere/finn?q=bryggeri", "lukket", 200],
      ["the search, without hits", "/for-tilbydere/finn?q=zzzqqq", "lukket", 200],
      ["a page that is not there", "/finnes-ikke", "ring", 404],
    ];
    const time = (s: string) => s.replace(/\d{4}-\d\d-\d\dT\d\d:\d\d/g, "<time>");
    const read = async () => { const out: Svar[] = []; for (const [, a] of pages) out.push(await ask(a)); return out; };

    // ── e1: off ──
    const before = await read();
    pages.forEach(([name, , , code], i) => ok(before[i].status === code && !before[i].body.includes("bankpaa"), `e1: off, ${name} is as today`, before[i].status));
    for (const v of ["0", "nei"]) {
      setEnv(FLAG, v);
      const now = await read();
      ok(now.every((r, i) => time(r.body) === time(before[i].body)), `e1: «${v}» is off`);
    }
    setEnv(FLAG, "1");
    filer.__setBankpaaDirForTesting(path.join(folder, "ikke-her"));
    ok((await read()).every((r, i) => time(r.body) === time(before[i].body)), "e1: without the packed files the pages are as today");
    filer.__setBankpaaDirForTesting(folder);

    // ── e2–e4: on ──
    const after = await read();
    const head = (s: string) => s.slice(0, s.indexOf("<style>"));
    /** What a page writes inside its frame today. */
    const inner = (s: string) => {
      if (s.includes("<main")) { const i = s.indexOf(">", s.indexOf("<main")) + 1; return s.slice(i, s.indexOf("</main>", i)); }
      const bar = s.indexOf('<div class="gc-topbar">');
      const i = s.indexOf("</div>", bar) + "</div>".length;
      return s.slice(i, s.lastIndexOf("</div>")).trim();
    };
    const kept = ["cache-control", "content-type", "referrer-policy", "x-robots-tag", "location"];
    const named = new Set([...css.matchAll(/[{;](--[a-z0-9-]+):/g)].map((m) => m[1]));
    const drawn = new Set([...css.matchAll(/\.([a-z][\w-]*)/gi)].map((m) => m[1]));
    // Names that say what a box is and look like the box itself.
    const plain = new Set(["confirm-panel", "container", "name", "field", "ok", "gc-alert-ok", "ft-hero"]);
    pages.forEach(([name, , dor, code], i) => {
      const [was, now] = [before[i], after[i]];
      ok(now.status === code && kept.every((h) => now.headers[h] === was.headers[h]), `e2: ${name} answers with the same status and headers`, now.status);
      ok(now.body.startsWith(head(was.body)) && head(was.body).includes("noindex"), `e2: ${name} has the same head`);
      const content = inner(was.body);
      ok(content.length > 60 && time(now.body).includes(time(content)), `e2: ${name} has its content letter for letter`, content.slice(0, 200));
      // The old menu brings a script of its own; it goes with the menu.
      const own = was.body.replace(/<header class="site-nav[\s\S]*?<\/header>/, "");
      const outside = was.body.includes("<main") ? was.body.slice(was.body.indexOf("</main>")).match(/<script\b[^>]*>[\s\S]*?<\/script>/g) ?? [] : [];
      ok(outside.every((s) => now.body.includes(s) && now.body.indexOf(s) > now.body.indexOf("</main>")) && (now.body.match(/<script\b/g) ?? []).length === (own.match(/<script\b/g) ?? []).length, `e2: ${name} has its scripts, and no other`);
      ok((now.body.match(/<main\b/g) ?? []).length === 1 && now.body.includes('<header class="topp">') && now.body.includes('<footer class="bunn">') && !now.body.includes("<style>"), `e2: ${name} has the menu and the footer of the new pages`);

      const pictures = [...new Set([...now.body.matchAll(/bilder\/([a-z-]+)-[bh]\.(?:avif|jpg)/g)].map((m) => m[1]))];
      ok(pictures.join() === { lukket: "navnedor-lukket", apen: "navnedor", ring: "ring" }[dor], `e3: ${name}: the door is ${dor}`, pictures);

      const missing = [...new Set([...content.replace(/<svg[\s\S]*?<\/svg>/g, "").matchAll(/class="([^"]+)"/g)].flatMap((m) => m[1].split(/\s+/)))].filter((c) => !drawn.has(c) && !plain.has(c));
      ok(missing.length === 0, `e4: ${name}: every class is drawn`, missing);
      const unnamed = [...new Set([...content.matchAll(/style="[^"]*"/g)].flatMap((m) => [...m[0].matchAll(/var\((--[a-z0-9-]+)/g)].map((v) => v[1])))].filter((v) => !named.has(v));
      ok(unnamed.length === 0, `e4: ${name}: the new style knows every colour its content asks for`, unnamed);
      ok((now.body.match(/<h1\b/g) ?? []).length === 1, `e4: ${name} has one <h1>`);
    });
    for (const f of ["navnedor-lukket", "navnedor", "ring"]) ok(["-b.avif", "-h.avif", "-b.jpg"].every((x) => fs.existsSync(path.join(folder, "bilder", f + x))), `e3: ${f} is there in every version`);

    // ── e5: the owner, the preview ──
    const session = await ask(`${K}/eier/magic-link-confirm`, { form: `token=${link.claim.token}&action=confirm` });
    const cookie = String(session.headers["set-cookie"] ?? "").split(";")[0];
    ok(session.status >= 300 && session.status < 400 && cookie !== "", "e5: the link signs the owner in, from the new page too", [session.status, session.headers.location, inner(session.body)]);
    const mine = { headers: { Cookie: cookie } };
    const tabs = ["portal", "besok", "statistikk", "valg"].map((x) => `${K}/eier/fossen-bryggeri/${x}`);
    const own = async () => { const out: Svar[] = []; for (const x of tabs) out.push(await ask(x, mine)); return out; };
    const ownOn = await own();
    setEnv(FLAG, null);
    const ownOff = await own();
    tabs.forEach((x, i) => ok(ownOn[i].status === 200 && ownOn[i].body.includes('class="gc-shell"') && time(ownOn[i].body) === time(ownOff[i].body), `e5: the signed-in owner's ${x.split("/").pop()} is as before`, ownOn[i].status));

    // ── e7: the preview ──
    const flags = require("../services/opplevagent-bankpaa-flags") as typeof import("../services/opplevagent-bankpaa-flags");
    ok(!flags.isAnyBankpaaPageEnabled(), "e7: no page is on");
    setEnv(FLAG, "1");
    ok(flags.isAnyBankpaaPageEnabled(), "e7: with this switch alone the packed files are served");
    setEnv(FLAG, null);
    const KEY = "en-hemmelig-nokkel-bare-for-denne-testen";
    setEnv("RFB_FORHANDSVISNING_KEY", KEY);
    const seer = String((await ask(`/forhandsvisning/${KEY}`)).headers["set-cookie"] ?? "").split(";")[0];
    ok(seer.length > 40, "e7: the link gives the cookie");
    for (const [name, address] of pages) {
      if (address === "/finnes-ikke") continue; // no address of its own to open
      const [seen, others] = [await ask(address, { headers: { Cookie: seer } }), await ask(address)];
      ok(seen.body.includes('class="enkel lys"') && seen.headers["cache-control"] === "private, no-store" && seen.headers["x-robots-tag"] === "noindex", `e7: ${name} opens for the browser with the cookie, and is not kept`, [seen.status, seen.headers["cache-control"]]);
      ok(!others.body.includes('class="enkel lys"'), `e7: ${name} is as today for everybody else`);
    }
    const both = await ask(tabs[0], { headers: { Cookie: `${cookie}; ${seer}` } });
    ok(both.status === 200 && time(both.body) === time(ownOff[0].body) && both.headers["x-robots-tag"] === ownOff[0].headers["x-robots-tag"], "e7: and the owner's page is as before there too", both.status);
    setEnv("RFB_FORHANDSVISNING_KEY", null);
    setEnv(FLAG, "1");

    // ── e6: what the pages send ──
    const yes = await ask(`${K}/gjestesvar/beslutning-0123456789abcdef`, { form: "action=aksepter" });
    ok(yes.status === 303 && (await ask(String(yes.headers.location))).body.includes("bilder/navnedor-b.jpg"), "e6: the guest accepts the new time, and the door opens", [yes.status, yes.headers.location]);
    const answered = await ask(`${K}/svar/${venter.respond_token}`, { form: "action=bekreft" });
    ok(answered.status === 303 && String(answered.headers.location).endsWith("done=bekreftet"), "e6: the producer can say yes", [answered.status, answered.headers.location]);
    const then = await ask(status(venter));
    ok(then.body.includes("bilder/navnedor-b.jpg") && !then.body.includes("navnedor-lukket"), "e6: and the guest's page opens the door");
    const off = await ask(`${status(venter)}/avlys`, { form: "" });
    ok(off.status === 303 && (await ask(status(venter))).body.includes("navnedor-lukket"), "e6: a visit called off shuts it again", [off.status, off.headers.location]);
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
  runOpplevagentEnkleSiderTests({ log: true }).then((r) => {
    console.log(`\nopplevagent-enkle-sider: ${r.passed} passed, ${r.failed} failed`);
    process.exit(r.failed ? 1 : 0);
  });
}
