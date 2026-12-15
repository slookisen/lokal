/**
 * produsentloftet-p4.test.ts — «Produsentløftet», slice P4 (A2A dev-request
 * 2026-12-15-produsentloftet-p4-sjekk-og-lavere-terskel-inn): the check on /selger
 * and the two lighter ways in («Vi lager profilen for deg», «Tips oss»).
 *
 *   f-*  the three switches, and that everything is as before while they are off.
 *   q-*  the queue: reading a form, storing, the same request twice, a blocked
 *        address, a full queue, closing (the reply address is deleted).
 *   k-*  AK6: no profile is made or changed by a request, a tip or a closing.
 *   d-*  AK5: the age of the oldest open row in working days, the line and the
 *        finding in the morning report.
 *   r-*  the forms over real HTTP: texts T11/T12, receipt, 422, the origin
 *        check, the honeypot, the rate limit, both sites.
 *   a-*  the admin queue and the reply e-mail.
 *   c-*  the check: AK1 (the card is lokal_info's answer for the same
 *        producer), AK2 (a phone number the owner hides is neither shown nor
 *        listed as missing), a profile that is not public answers 404.
 *   s-*  /selger: the page as served with and without the switches, and the
 *        page's own script run against a fake page (T10, escaping, the two
 *        choices without a hit, the source of a take-over from the check).
 *   l-*  the links from the footer, the empty search and «For tilbydere».
 *
 * Sets process.env and the main database for the run, restored in `finally`.
 * Standalone: npx tsx src/routes/produsentloftet-p4.test.ts — wired into
 * tests/test.ts.
 */

import fs from "fs";
import http from "http";
import path from "path";
import express from "express";
import Database from "better-sqlite3";
import { jsonResponse, runPage, settle } from "../../tests/helpers/fake-page";

export interface TestSummary {
  passed: number;
  failed: number;
  failures: string[];
}

const FLAGS = ["RFB_AI_SJEKK_ENABLED", "RFB_PROFILE_REQUESTS_ENABLED", "OPPLEVAGENT_PROFILE_REQUESTS_ENABLED"] as const;
const ENV_KEYS = [...FLAGS, "ADMIN_KEY", "SKIP_TURNSTILE", "OWNER_FEATURES_ENFORCE", "OWNER_FEATURES_ALLOWED_SUBJECTS", "BASE_URL"];
const KEY = "p4-test-admin-key";

/** The inline script of selger.html that holds the search (the one the page test of the escaping also runs). */
function selgerScript(): string {
  const html = fs.readFileSync(path.join(__dirname, "..", "public", "selger.html"), "utf8");
  const scripts = [...html.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
  const hit = scripts.find((s) => s.includes("function escHtml"));
  if (!hit) throw new Error("selger.html: the inline script was not found");
  return hit;
}

function visibleText(html: string): string {
  return html.replace(/<script[\s\S]*?<\/script>/g, " ").replace(/<style[\s\S]*?<\/style>/g, " ").replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, "\"").replace(/&#39;/g, "'").replace(/\s+/g, " ").trim();
}

export async function runProdusentloftetP4Tests(opts: { log?: boolean } = {}): Promise<TestSummary> {
  let passed = 0;
  let failed = 0;
  const failures: string[] = [];
  const log = opts.log !== false;
  const ok = (cond: boolean, name: string) => {
    if (cond) { passed++; if (log) console.info(`  ✓ ${name}`); }
    else { failed++; failures.push(name); if (log) console.info(`  ✗ ${name}`); }
  };
  const same = (actual: unknown, expected: unknown, name: string) => {
    const a = JSON.stringify(actual);
    const e = JSON.stringify(expected);
    ok(a === e, a === e ? name : `${name}\n      got:      ${a}\n      expected: ${e}`);
  };

  const prevEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  const initMod = require("../database/init") as typeof import("../database/init");
  const prevDb = initMod.__peekDbForTesting();
  const db = new Database(":memory:");
  let server: http.Server | null = null;
  const emailMod = require("../services/email-service") as typeof import("../services/email-service");
  const realSendRaw = emailMod.emailService.sendRaw;
  const setFlags = (on: Partial<Record<(typeof FLAGS)[number], boolean>>) => {
    for (const f of FLAGS) { if (on[f]) process.env[f] = "1"; else delete process.env[f]; }
  };

  try {
    initMod.__setDbForTesting(db as any);
    initMod.__initSchemaForTesting(db as any);
    try { (require("../config/vertical-config") as any).loadConfigsAtBoot(); } catch { /* loaded already */ }
    process.env.ADMIN_KEY = KEY;
    process.env.SKIP_TURNSTILE = "true";
    process.env.BASE_URL = "https://rettfrabonden.test";
    setFlags({});

    const flags = require("../services/veier-inn-flags") as typeof import("../services/veier-inn-flags");
    const reqs = require("../services/profile-requests") as typeof import("../services/profile-requests");
    const texts = require("../services/profile-request-texts") as typeof import("../services/profile-request-texts");
    const links = require("../services/profile-request-links") as typeof import("../services/profile-request-links");
    const sjekk = require("./rfb-ai-sjekk") as typeof import("./rfb-ai-sjekk");
    const routes = require("./profile-requests") as typeof import("./profile-requests");
    const mcp = require("./mcp") as typeof import("./mcp");
    const { marketplaceRegistry } = require("../services/marketplace-registry") as typeof import("../services/marketplace-registry");
    const watchdog = require("../services/cs-watchdog") as typeof import("../services/cs-watchdog");

    // ── f: the switches ──────────────────────────────────────────────────
    ok(!flags.isRfbAiSjekkEnabled({}) && !flags.isRfbProfileRequestsEnabled({}) && !flags.isOpplevagentProfileRequestsEnabled({}), "f-01: the three switches are off unless set");
    ok(flags.isRfbAiSjekkEnabled({ RFB_AI_SJEKK_ENABLED: "1" }) && flags.isRfbProfileRequestsEnabled({ RFB_PROFILE_REQUESTS_ENABLED: "true" })
      && flags.isOpplevagentProfileRequestsEnabled({ OPPLEVAGENT_PROFILE_REQUESTS_ENABLED: "1" }) && !flags.isRfbAiSjekkEnabled({ RFB_AI_SJEKK_ENABLED: "0" })
      && !flags.isRfbProfileRequestsEnabled({ RFB_PROFILE_REQUESTS_ENABLED: "yes" }), "f-02: «1» and «true» switch on; anything else is off");
    ok(!flags.isOpplevagentProfileRequestsEnabled({ RFB_PROFILE_REQUESTS_ENABLED: "1" }) && !flags.isRfbProfileRequestsEnabled({ OPPLEVAGENT_PROFILE_REQUESTS_ENABLED: "1" }),
      "f-03: each site has its own switch for the forms");
    same([links.rfbFooterTipsLinkHtml("no", {}), links.rfbSearchTipsHtml("no", "x", {}), links.opplevagentEntryLinksHtml({ selfRegisterPath: "/x", q: "y" }, {})], ["", "", ""],
      "f-04: off: the footer link, the line under an empty search and the links on «For tilbydere» are empty strings");

    // ── q: the queue ─────────────────────────────────────────────────────
    const good = { name: "  Nygården   Testbruk ", place: "Lom", link_or_phone: "nygarden.example.no", email: "Eier@Nygarden.Example.no" };
    const parsed = reqs.parseProfileRequestForm("lag_profil", good);
    same(parsed, { ok: true, input: { name: "Nygården Testbruk", place: "Lom", linkOrPhone: "nygarden.example.no", email: "eier@nygarden.example.no" } },
      "q-01: a request is read: spaces collapsed, the address in lower case");
    const bad = reqs.parseProfileRequestForm("lag_profil", { name: "", place: "Lom", link_or_phone: "ring meg", email: "ikke-en-adresse" });
    ok(!bad.ok && !!bad.errors.name && !!bad.errors.link_or_phone && !!bad.errors.email && !bad.errors.place, "q-02: an empty name, a text that is neither link nor phone, and a bad address are refused, field by field");
    ok(reqs.isLinkOrPhone("+47 912 34 567") && reqs.isLinkOrPhone("https://facebook.com/nygarden") && !reqs.isLinkOrPhone("<script>") && !reqs.isLinkOrPhone("12345"),
      "q-03: a phone number or a link passes; markup and a short number do not");
    const junk = reqs.parseProfileRequestForm("tips", { name: "Kjøp nå https://spam.example", place: "Oslo" });
    ok(!junk.ok && !!junk.errors.name, "q-04: a name with a link in it is refused");
    const tip = reqs.parseProfileRequestForm("tips", { name: "Tipsgården", place: "Skjåk", email: "noen@example.no", link_or_phone: "91234567" });
    same(tip, { ok: true, input: { name: "Tipsgården", place: "Skjåk", linkOrPhone: null, email: null } }, "q-05: a tip keeps the name and the place only; an address sent along is dropped");

    const agentsBefore = () => JSON.stringify(db.prepare("SELECT * FROM agents ORDER BY id").all());
    const agent = (name: string, city: string): string => {
      const slug = name.replace(/[^a-zA-Z]/g, "").toLowerCase();
      return (marketplaceRegistry as any).register({
        name, description: "Lokal mat fra egen gård, solgt direkte.", provider: name, contactEmail: `${slug}@example.invalid`,
        url: `https://${slug}.example.invalid`, role: "producer",
        location: { lat: 61.84, lng: 8.57, city }, categories: ["honey"], tags: [], skills: [{ id: "sell", name: "Selger", description: "x", tags: [] }],
      }).id as string;
    };
    const bare = agent("Testgården Uteneier", "Lom");
    const withPhone = agent("Testgården Medtelefon", "Lom");
    const snapshot = agentsBefore();

    const thu = new Date("2026-11-12T09:00:00Z");
    if (!parsed.ok || !tip.ok) throw new Error("fixture: the forms did not parse");
    const stored = reqs.submitProfileRequest(db as any, "rfb", "lag_profil", parsed.input, thu);
    ok(stored.status === "stored", "q-10: a request is stored");
    same(reqs.submitProfileRequest(db as any, "rfb", "lag_profil", { ...parsed.input, name: "NYGÅRDEN TESTBRUK", place: "lom" }, thu), { status: "duplicate" },
      "q-11: the same name and place from the same address again, while the first is open, is not stored twice");
    const other = reqs.submitProfileRequest(db as any, "rfb", "lag_profil", { ...parsed.input, email: "en-annen@nygarden.example.no" }, thu);
    ok(other.status === "stored", "q-11b: the same name and place from another address is stored: that person is promised an answer too");
    if (other.status === "stored") db.prepare("DELETE FROM profile_requests WHERE id = ?").run(other.id);
    const tipTwice = [reqs.submitProfileRequest(db as any, "opplevagent", "tips", { ...tip.input, name: "Åsen Østre" }, thu).status, reqs.submitProfileRequest(db as any, "opplevagent", "tips", { ...tip.input, name: "åsen østre" }, thu).status];
    same(tipTwice, ["stored", "duplicate"], "q-11c: a tip with the same name and place is stored once, also when only Å and Ø differ in case");
    db.prepare("DELETE FROM profile_requests WHERE platform = 'opplevagent' AND kind = 'tips'").run();
    ok(reqs.submitProfileRequest(db as any, "opplevagent", "lag_profil", parsed.input, thu).status === "stored" && reqs.submitProfileRequest(db as any, "rfb", "tips", tip.input, thu).status === "stored",
      "q-12: the other site and the other kind have their own rows");
    db.prepare("INSERT INTO agent_blocklist (identifier_type, identifier_value, reason) VALUES ('email', 'sperret@example.no', 'test')").run();
    same(reqs.submitProfileRequest(db as any, "rfb", "lag_profil", { name: "Sperret Gård", place: "Lom", linkOrPhone: null, email: "sperret@example.no" }, thu), { status: "blocked" },
      "q-13: an address on the blocklist is not stored");
    const row = () => db.prepare("SELECT * FROM profile_requests WHERE id = ?").get((stored as any).id) as any;
    same([row().reply_email, row().link_or_phone, row().status], ["eier@nygarden.example.no", "nygarden.example.no", "open"], "q-14: the row holds the reply address and the link while it is open");
    const tipRow = db.prepare("SELECT * FROM profile_requests WHERE kind = 'tips'").get() as any;
    same([tipRow.reply_email, tipRow.link_or_phone], [null, null], "q-15: a tip stores nothing about the person who sent it");

    // ── d: AK5, the age of the queue ─────────────────────────────────────
    const open = (now: Date) => reqs.listProfileRequests(db as any, { platform: "rfb" }, now).find((r) => r.id === (stored as any).id)!;
    const tue = new Date("2026-11-17T07:00:00Z");
    const wed = new Date("2026-11-18T07:00:00Z");
    same([open(tue).age_business_days, open(tue).overdue, open(wed).age_business_days, open(wed).overdue], [3, false, 4, true],
      "d-01: sent Thursday: three working days on Tuesday (the weekend is not counted) is within the limit, four on Wednesday is over");
    ok(reqs.profileRequestQueueAges(db as any, wed, {})?.length === 0, "d-02: with both form switches off the morning report reads no queue");
    const both = { RFB_PROFILE_REQUESTS_ENABLED: "1", OPPLEVAGENT_PROFILE_REQUESTS_ENABLED: "1" };
    const onTue = reqs.profileRequestDigestLines(reqs.profileRequestQueueAges(db as any, tue, both));
    const onWed = reqs.profileRequestDigestLines(reqs.profileRequestQueueAges(db as any, wed, both));
    ok(onTue.findings.length === 0 && onTue.lines.some((l) => l.includes("Rett fra Bonden: 2 åpne, eldste 3 virkedager (2026-11-12)") && !l.includes("⚠"))
      && onTue.lines.some((l) => l.includes("Opplevagent: 1 åpen, eldste 3 virkedager")), `d-03: Tuesday: a line per site, no finding (${JSON.stringify(onTue)})`);
    ok(onWed.findings.length === 2 && onWed.findings[0].startsWith("FUNN: Forespørsler og tips, Rett fra Bonden har en rad som har ventet 4 virkedager (over 3)")
      && onWed.lines.every((l) => l.includes("⚠")), `d-04: Wednesday: a finding per site (${JSON.stringify(onWed.findings)})`);
    setFlags({});
    const digestOff = watchdog.buildDailyDigest(wed).text;
    setFlags({ RFB_PROFILE_REQUESTS_ENABLED: true, OPPLEVAGENT_PROFILE_REQUESTS_ENABLED: true });
    const digestOn = watchdog.buildDailyDigest(wed).text;
    ok(!digestOff.includes("Forespørsler og tips") && digestOn.includes("Forespørsler og tips, Rett fra Bonden: 2 åpne, eldste 4 virkedager (2026-11-12) ⚠")
      && digestOn.includes("FUNN: Forespørsler og tips, Opplevagent har en rad som har ventet 4 virkedager"),
      "d-05: the morning report itself: nothing about the queue while the switches are off; the lines and the findings while they are on");

    // ── a: closing, the admin queue and the reply ────────────────────────
    const sent: Array<{ to: string; subject: string; textContent: string }> = [];
    let transport: "ok" | "refuse" | "dry" = "ok";
    (emailMod.emailService as any).sendRaw = async (m: any) => {
      if (transport === "refuse") return { success: false, error: "refused" };
      if (transport === "dry") return { success: true, messageId: "DRY_RUN" };
      sent.push({ to: m.to, subject: m.subject, textContent: m.textContent });
      return { success: true, messageId: `<m${sent.length}@rettfrabonden.test>` };
    };
    const id = (stored as any).id as string;
    same((await routes.closeProfileRequestAction("nope", { outcome: "no_action" })).status, 404, "a-01: an unknown row: 404");
    same((await routes.closeProfileRequestAction(id, { outcome: "ferdig" })).status, 400, "a-02: an outcome that is not on the list: 400");
    same((await routes.closeProfileRequestAction(id, { outcome: "profile_ready", notify: true })).body.error, "agentId_required", "a-03: a reply needs the profile it is about");
    same((await routes.closeProfileRequestAction(id, { outcome: "profile_ready", notify: true, agentId: "00000000-0000-0000-0000-000000000000" })).body.error, "unknown_agent", "a-04: an agent id that does not exist is refused");
    same((await routes.closeProfileRequestAction(id, { outcome: "spam", notify: true, agentId: bare })).body.error, "notify_needs_a_profile_outcome", "a-05: no reply is sent for an outcome without a profile");
    transport = "refuse";
    const refused = await routes.closeProfileRequestAction(id, { outcome: "profile_ready", notify: true, agentId: bare });
    transport = "dry";
    const dry = await routes.closeProfileRequestAction(id, { outcome: "profile_ready", notify: true, agentId: bare });
    same([refused.status, refused.body.error, dry.status, dry.body.detail, row().status, row().reply_email], [502, "send_failed", 502, "no_transport", "open", "eier@nygarden.example.no"],
      "a-06: a reply that is refused, or that only would be logged, leaves the row open with its address");
    transport = "ok";
    db.prepare("UPDATE agents SET catalog_hidden = 1 WHERE id = ?").run(bare);
    same((await routes.closeProfileRequestAction(id, { outcome: "profile_ready", notify: true, agentId: bare })).body.error, "profile_not_public",
      "a-07: the reply links only to a profile that is public today (a hidden one is refused, and the row stays open)");
    db.prepare("UPDATE agents SET catalog_hidden = 0 WHERE id = ?").run(bare);
    const closed = await routes.closeProfileRequestAction(id, { outcome: "profile_ready", notify: true, agentId: bare, note: "laget for hånd" });
    same([closed.status, closed.body.emailed, sent.length, sent[0]?.to, row().status, row().reply_email, row().outcome, row().profile_ref],
      [200, true, 1, "eier@nygarden.example.no", "closed", null, "profile_ready", bare], "a-08: closed with a reply: one e-mail to the submitter, and the reply address is deleted from the row");
    ok(sent[0].subject === "Profilen til Nygården Testbruk er klar" && sent[0].textContent.includes("https://rettfrabonden.test/produsent/testgarden-uteneier")
      && sent[0].textContent.includes(`https://rettfrabonden.test/selger?agent=${bare}`), `a-09: the reply names the profile and where to take it over (${sent[0].subject})`);
    same((await routes.closeProfileRequestAction(id, { outcome: "no_action" })).status, 409, "a-10: a closed row cannot be closed again");
    ok(reqs.closeProfileRequest(db as any, tipRow.id, { outcome: "already_listed" }) && !reqs.closeProfileRequest(db as any, tipRow.id, { outcome: "spam" }), "a-11: the service closes a row once");

    // ── k: AK6 ───────────────────────────────────────────────────────────
    same(agentsBefore(), snapshot, "k-01 (AK6): after requests, tips, replies and closings, the table of profiles is byte for byte as before: nothing was made, changed or published");
    ok(!/INSERT INTO agents|UPDATE agents|marketplaceRegistry\.(register|update|setActive|approve)/.test(
      fs.readFileSync(path.join(__dirname, "..", "services", "profile-requests.ts"), "utf8") + fs.readFileSync(path.join(__dirname, "profile-requests.ts"), "utf8")),
      "k-02 (AK6): neither the queue service nor its routes write to the table of profiles");

    // A full queue.
    const fill = db.prepare("INSERT INTO profile_requests (id, platform, kind, name, place, status, created_at) VALUES (?, 'opplevagent', 'tips', ?, 'Oslo', 'open', ?)");
    db.transaction(() => { for (let i = 0; i < reqs.PROFILE_REQUESTS_MAX_OPEN; i++) fill.run(`fill-${i}`, `Fyll ${i}`, thu.toISOString()); })();
    same(reqs.submitProfileRequest(db as any, "opplevagent", "tips", { name: "En til", place: "Oslo", linkOrPhone: null, email: null }), { status: "queue_full" }, "q-16: a site's queue takes no more than 500 open rows");
    ok(reqs.submitProfileRequest(db as any, "rfb", "tips", { name: "En til", place: "Oslo", linkOrPhone: null, email: null }).status === "stored", "q-17: the other site's queue is not affected");
    db.prepare("DELETE FROM profile_requests WHERE id LIKE 'fill-%'").run();

    // ── r: the forms over HTTP ───────────────────────────────────────────
    const app = express();
    app.use((req, _res, next) => { if (req.headers["x-test-lang"] === "en") (req as any).lang = "en"; next(); });
    const render = (o: { title: string; main: string }) => `<!doctype html><title>${o.title}</title><main>${o.main}</main>`;
    app.get(["/selger", "/selger.html"], sjekk.serveSelgerWithFlags);
    app.use("/api/marketplace", sjekk.default);
    app.use("/admin/profile-requests", routes.adminProfileRequestsRouter);
    app.use("/", routes.createProfileRequestsRouter("rfb", render as any));
    app.use("/", routes.createProfileRequestsRouter("opplevagent", render as any));
    app.use((_req, res) => { res.status(404).send("FELL THROUGH"); });
    server = await new Promise<http.Server>((resolve) => { const srv = app.listen(0, "127.0.0.1", () => resolve(srv)); });
    const port = (server.address() as any).port as number;
    const call = (method: string, p: string, o: { form?: Record<string, string>; json?: unknown; headers?: Record<string, string> } = {}): Promise<{ status: number; text: string; location: string; json: any }> =>
      new Promise((resolve, reject) => {
        const payload = o.form ? new URLSearchParams(o.form).toString() : o.json !== undefined ? JSON.stringify(o.json) : null;
        const headers: Record<string, string> = { ...(o.headers || {}) };
        if (payload !== null) { headers["content-type"] = o.form ? "application/x-www-form-urlencoded" : "application/json"; headers["content-length"] = String(Buffer.byteLength(payload)); }
        const req = http.request({ host: "127.0.0.1", port, path: p, method, headers }, (res) => {
          let data = "";
          res.on("data", (c) => (data += c));
          res.on("end", () => { let json: any; try { json = JSON.parse(data); } catch { json = undefined; } resolve({ status: res.statusCode || 0, text: data, location: String(res.headers.location || ""), json }); });
        });
        req.on("error", reject);
        if (payload !== null) req.write(payload);
        req.end();
      });
    const count = (where = "1=1") => (db.prepare(`SELECT COUNT(*) AS n FROM profile_requests WHERE ${where}`).get() as { n: number }).n;

    setFlags({});
    const offPaths = ["/lag-profilen", "/tips-oss", "/for-tilbydere/lag-profilen", "/for-tilbydere/tips"];
    const offGets = await Promise.all(offPaths.map((p) => call("GET", p)));
    const offPost = await call("POST", "/lag-profilen", { form: { name: "Av Gård", place: "Lom", link_or_phone: "91234567", email: "a@example.no" } });
    ok(offGets.every((r) => r.status === 404 && r.text === "FELL THROUGH") && offPost.text === "FELL THROUGH" && count("name = 'Av Gård'") === 0,
      "r-01: off: the four pages and the POST are passed on as if the routes were not there, and nothing is stored");
    setFlags({ RFB_PROFILE_REQUESTS_ENABLED: true });
    ok((await call("GET", "/tips-oss")).status === 200 && (await call("GET", "/for-tilbydere/tips")).text === "FELL THROUGH", "r-02: the switch for Rett fra Bonden opens only Rett fra Bonden's forms");
    setFlags({ RFB_PROFILE_REQUESTS_ENABLED: true, OPPLEVAGENT_PROFILE_REQUESTS_ENABLED: true });

    const t11 = texts.requestFormText("rfb", "lag_profil");
    const t12 = texts.requestFormText("rfb", "tips");
    const lag = await call("GET", "/lag-profilen?navn=" + encodeURIComponent("Ola's <b>Gård</b>") + "&sted=Lom");
    const lagText = visibleText(lag.text);
    ok(lag.status === 200 && lagText.includes("Har du ikke tid? Vi lager profilen for deg.")
      && lagText.includes("Send oss navnet på gården og én lenke (nettside eller Facebook) eller et telefonnummer. Vi lager profilen og sender den til deg, slik at du kan se over og godkjenne. Det er gratis.")
      && t11.submit === "Send", "r-03 (T11): the heading and the text are the draft's, word for word");
    ok(!lag.text.includes("<b>Gård</b>") && lag.text.includes("Ola&#39;s &lt;b&gt;Gård&lt;/b&gt;") && /name="place"[^>]*value="Lom"/.test(lag.text),
      "r-04: the name and place from the search fill the form, escaped");
    const tipsNo = visibleText((await call("GET", "/tips-oss")).text);
    const tipsEn = visibleText((await call("GET", "/tips-oss", { headers: { "x-test-lang": "en" } })).text);
    ok(tipsNo.includes("Savner du en produsent?") && tipsNo.includes("Skriv navnet og stedet, så sjekker vi om de kan stå her.") && t12.submit === "Send tips"
      && tipsEn.includes("Are we missing a producer?") && tipsEn.includes("Write the name and the place, and we will check whether they can be listed here."),
      "r-05 (T12): the tip form in Norwegian is the draft's text, and it has an English version");
    const oaLag = visibleText((await call("GET", "/for-tilbydere/lag-profilen")).text);
    const oaTips = visibleText((await call("GET", "/for-tilbydere/tips")).text);
    ok(oaLag.includes("Send oss navnet på bedriften og én lenke") && oaLag.includes("Navn på bedriften") && oaTips.includes("Savner du en tilbyder?"), "r-06: Opplevagent's two forms say «bedriften» and «tilbyder»");
    const rule7 = /\bMCP\b|\bA2A\b|protokoll|agent-kort|agentkort/i;
    ok(![lagText, tipsNo, tipsEn, oaLag, oaTips].some((t) => rule7.test(t)), "r-07: no word from rule 7 on the four forms");

    const before = count();
    const okPost = await call("POST", "/lag-profilen", { form: { name: "Http Gård", place: "Lom", link_or_phone: "+47 912 34 567", email: "http@example.no" } });
    ok(okPost.status === 303 && okPost.location === "/lag-profilen?sendt=1" && count() === before + 1 && count("name = 'Http Gård' AND platform = 'rfb' AND kind = 'lag_profil' AND reply_email = 'http@example.no'") === 1,
      "r-10 (AK3): a request sent through the form is in the queue, and the browser is sent to the receipt");
    ok(visibleText((await call("GET", okPost.location)).text).includes("Vi har fått forespørselen. Vi svarer deg på e-post når profilen er klar."), "r-11: the receipt");
    const again = await call("POST", "/lag-profilen", { form: { name: "http gård", place: "LOM", link_or_phone: "91234567", email: "HTTP@example.no" } });
    ok(again.status === 303 && count() === before + 1, "r-12: the same request again gets the same answer and is not stored twice");
    const invalid = await call("POST", "/lag-profilen", { form: { name: "Feil Gård", place: "Lom", link_or_phone: "ring meg", email: "x" } });
    ok(invalid.status === 422 && /value="Feil Gård"/.test(invalid.text) && count("name = 'Feil Gård'") === 0, "r-13: a form with errors comes back with what was written, and nothing is stored");
    const cross = await call("POST", "/lag-profilen", { form: { name: "Fremmed Gård", place: "Lom", link_or_phone: "91234567", email: "f@example.no" }, headers: { origin: "https://evil.example" } });
    ok(cross.status === 403 && count("name = 'Fremmed Gård'") === 0, "r-14: a POST from another site is refused by the shared origin check");
    const bot = await call("POST", "/tips-oss", { form: { name: "Robot Gård", place: "Lom", [(require("../services/contact-form-only") as typeof import("../services/contact-form-only")).CONTACT_FORM_HONEYPOT_FIELD]: "x" } });
    ok(bot.status === 303 && count("name = 'Robot Gård'") === 0, "r-15: a filled honeypot gets the same answer as a person, and nothing is stored");
    const enInvalid = await call("POST", "/tips-oss", { form: { name: "", place: "" }, headers: { "x-test-lang": "en" } });
    ok(enInvalid.status === 422 && enInvalid.text.includes("Write the name.") && enInvalid.text.includes("Write the place.") && !/Skriv (navnet|stedet)/.test(enInvalid.text) && enInvalid.text.includes('action="/en/tips-oss"'),
      "r-15b: the English tip form answers a form with errors in English");
    const tipPost = await call("POST", "/tips-oss", { form: { name: "Http Tips", place: "Skjåk" }, headers: { "x-test-lang": "en" } });
    ok(tipPost.status === 303 && tipPost.location === "/en/tips-oss?sendt=1" && count("name = 'Http Tips' AND kind = 'tips' AND reply_email IS NULL") === 1, "r-16 (AK4): a tip is in the queue; the English form goes to the English receipt");
    const oaPost = await call("POST", "/for-tilbydere/lag-profilen", { form: { name: "Http Opplevelser", place: "Lom", link_or_phone: "opplev.example.no", email: "oa@example.no" } });
    const oaTipPost = await call("POST", "/for-tilbydere/tips", { form: { name: "Http Tilbyder", place: "Lom" } });
    ok(oaPost.status === 303 && oaTipPost.status === 303 && count("platform = 'opplevagent' AND name IN ('Http Opplevelser', 'Http Tilbyder')") === 2, "r-17 (AK3, AK4): Opplevagent's two forms store in Opplevagent's queue");
    // Nine POSTs so far passed the limiter (the first, sent while the switch was off, never reached it).
    const more = [await call("POST", "/tips-oss", { form: { name: "Grense 10", place: "Lom" } }), await call("POST", "/tips-oss", { form: { name: "Grense 11", place: "Lom" } })];
    same([more.map((r) => r.status), count("name = 'Grense 11'")], [[303, 429], 0], "r-18: the eleventh submission from one address within the hour is refused");

    // The admin queue.
    const noKey = await call("GET", "/admin/profile-requests");
    const list = await call("GET", "/admin/profile-requests?platform=rfb", { headers: { "x-admin-key": KEY } });
    ok(noKey.status === 403 && list.status === 200 && list.json.success === true && list.json.due_business_days === 3 && list.json.requests.some((r: any) => r.name === "Http Gård")
      && list.json.requests.every((r: any) => r.platform === "rfb" && r.status === "open"), "a-20: the queue is read with the admin key only, per site");
    const httpRow = list.json.requests.find((r: any) => r.name === "Http Gård");
    const closeHttp = await call("POST", `/admin/profile-requests/${httpRow.id}/close`, { json: { outcome: "already_listed", agentId: withPhone }, headers: { "x-admin-key": KEY } });
    const closeNoKey = await call("POST", `/admin/profile-requests/${httpRow.id}/close`, { json: { outcome: "spam" } });
    ok(closeHttp.status === 200 && closeHttp.json.emailed === false && closeNoKey.status === 403 && count(`id = '${httpRow.id}' AND status = 'closed' AND reply_email IS NULL`) === 1 && sent.length === 1,
      "a-21: closing over the admin route without a reply: closed, the address deleted, no e-mail");
    const stats = await call("GET", "/admin/profile-requests/stats?weeks=2", { headers: { "x-admin-key": KEY } });
    ok(stats.status === 200 && stats.json.weeks.length === 2 && stats.json.weeks.reduce((n: number, w: any) => n + w.requests + w.tips, 0) >= 6, "a-22 (AK7): requests and tips are counted per week");

    // ── c: the check ─────────────────────────────────────────────────────
    setFlags({});
    same((await call("GET", `/api/marketplace/agents/${bare}/ai-sjekk`)).text, "FELL THROUGH", "c-01: off: the check's route is passed on");
    setFlags({ RFB_AI_SJEKK_ENABLED: true });
    db.prepare("UPDATE agent_knowledge SET phone = ? WHERE agent_id = ?").run("+47 912 34 567", withPhone).changes
      || db.prepare("INSERT INTO agent_knowledge (agent_id, phone) VALUES (?, ?)").run(withPhone, "+47 912 34 567");
    const tools = new Map<string, (args: any, extra?: any) => Promise<any>>();
    mcp.registerTools({ registerTool(name: string, _c: unknown, handler: any) { tools.set(name, handler); }, resource() {}, prompt() {}, registerResource() {}, registerPrompt() {} } as any, () => "test-client", () => undefined);
    const lokalInfo = async (agentId: string): Promise<string> => String((await tools.get("lokal_info")!({ agentId }, {})).content[0].text);
    for (const [label, agentId] of [["a profile without an owner", bare], ["a profile with a phone number", withPhone]] as const) {
      const viaCheck = await call("GET", `/api/marketplace/agents/${agentId}/ai-sjekk`);
      const viaTool = await lokalInfo(agentId);
      ok(viaCheck.status === 200 && viaCheck.json.success === true && viaCheck.json.card === viaTool && viaTool.length > 50,
        `c-02 (AK1): ${label}: the card of the check is, character for character, what lokal_info answers for the same producer`);
    }
    const shown = (await call("GET", `/api/marketplace/agents/${withPhone}/ai-sjekk`)).json;
    ok(shown.card.includes("912 34 567") && !shown.missing.includes("phone") && shown.missing.includes("products") && shown.missing.includes("opening_hours"),
      `c-03: a stored phone number is in the card, and «mangler» lists what the card lacks (${JSON.stringify(shown.missing)})`);
    same((await call("GET", `/api/marketplace/agents/${bare}/ai-sjekk`)).json.missing.includes("phone"), true, "c-04: a profile without a phone number: «telefon» is listed as missing");
    process.env.OWNER_FEATURES_ENFORCE = "1";
    process.env.OWNER_FEATURES_ALLOWED_SUBJECTS = `rfb:${withPhone}`;
    db.prepare("INSERT INTO owner_feature_settings (vertical, subject_id, key, value_json, set_by, admin_locked, set_at) VALUES ('rfb', ?, 'contact.phone', 'false', 'admin', 1, ?)").run(withPhone, new Date().toISOString());
    const hidden = (await call("GET", `/api/marketplace/agents/${withPhone}/ai-sjekk`)).json;
    ok(hidden.success === true && !hidden.card.includes("912 34 567") && !hidden.card.replace(/\D/g, "").includes("91234567") && !hidden.missing.includes("phone") && hidden.card === await lokalInfo(withPhone),
      "c-05 (AK2): a phone number the owner hides is not in the card, is not listed as missing, and the card is still lokal_info's answer");
    delete process.env.OWNER_FEATURES_ENFORCE;
    delete process.env.OWNER_FEATURES_ALLOWED_SUBJECTS;
    db.prepare("UPDATE agents SET catalog_hidden = 1 WHERE id = ?").run(withPhone);
    const gone = await call("GET", `/api/marketplace/agents/${withPhone}/ai-sjekk`);
    const unknown = await call("GET", "/api/marketplace/agents/00000000-0000-0000-0000-000000000000/ai-sjekk");
    db.prepare("UPDATE agents SET catalog_hidden = 0 WHERE id = ?").run(withPhone);
    ok(gone.status === 404 && unknown.status === 404 && gone.text === unknown.text && (await call("GET", "/api/marketplace/agents/not-an-id!/ai-sjekk")).status === 404,
      "c-06: a profile that is hidden answers exactly like an id that does not exist");
    const visibility = require("../services/agent-visibility") as typeof import("../services/agent-visibility");
    const prevById = process.env[visibility.BY_ID_VISIBILITY_FLAG];
    process.env[visibility.BY_ID_VISIBILITY_FLAG] = "1";
    db.prepare("UPDATE agents SET is_active = 0 WHERE id = ?").run(withPhone);
    const inactive = await call("GET", `/api/marketplace/agents/${withPhone}/ai-sjekk`);
    db.prepare("UPDATE agents SET is_active = 1 WHERE id = ?").run(withPhone);
    if (prevById === undefined) delete process.env[visibility.BY_ID_VISIBILITY_FLAG]; else process.env[visibility.BY_ID_VISIBILITY_FLAG] = prevById;
    ok(inactive.status === 404 && inactive.text === unknown.text, "c-06b: with the shared by-id rule switched on, a profile that is not active answers the same way");
    const day = new Date().toISOString().slice(0, 10);
    ok((db.prepare("SELECT checks FROM ai_sjekk_daily WHERE day = ?").get(day) as any)?.checks >= 5 && Object.keys(db.prepare("SELECT * FROM ai_sjekk_daily").get() as object).join() === "day,checks",
      "c-07 (AK7): the checks are counted per day, and nothing else about them is stored");
    same(sjekk.aiSjekkStats({ publicCounts: false, year: {} }), null, "c-08: no numbers for a profile that does not show public numbers");
    same(sjekk.aiSjekkStats({ year: { humanViews: { value: 120 }, aiDeliveries: { value: 34 }, labels: { nb: { humanViews: "siden januar", aiDeliveries: "siden januar" } } } }),
      { humanViews: 120, humanViewsPeriod: "siden januar", aiDeliveries: 34, aiDeliveriesPeriod: "siden januar" }, "c-09: the numbers are the profile's public numbers, with their period");
    same(snapshot.length, agentsBefore().length, "k-03 (AK6): the check changes no profile either");

    // ── s: /selger ───────────────────────────────────────────────────────
    const raw = fs.readFileSync(path.join(__dirname, "..", "public", "selger.html"), "utf8");
    setFlags({});
    same((await call("GET", "/selger")).text, "FELL THROUGH", "s-01: off: /selger is passed on to the file as it is");
    ok(sjekk.selgerHtmlWithFlags(raw, {}) === raw || !sjekk.selgerHtmlWithFlags(raw, {}).includes('"aiSjekk":true'), "s-02: off: no switch is written into the page");
    setFlags({ RFB_AI_SJEKK_ENABLED: true });
    const served = await call("GET", "/selger");
    ok(served.status === 200 && served.text.includes(sjekk.SELGER_FLAGS_MARK) && /"aiSjekk":true/.test(served.text) && /"profileRequests":false/.test(served.text)
      && served.text.replace(sjekk.selgerFlagsScript() + "\n", "") === raw, "s-03: on: the page is the file plus one line with the switches");

    const script = selgerScript();
    const matches = [{ id: bare, name: "Testgården <i>Uteneier</i>", city: "Lom", categories: ["honey"], similarity: 96, isClaimed: false, isVerified: false }];
    const fetched: string[] = [];
    const pageFetch = (hits: unknown[], card: Record<string, unknown>) => async (url: string) => {
      fetched.push(String(url));
      if (String(url).includes("/find-match")) return jsonResponse({ success: true, matches: hits });
      if (String(url).includes("/ai-sjekk")) return jsonResponse(card);
      return jsonResponse({ success: false }, 404);
    };
    const cardBody = { success: true, agentId: bare, name: "Testgården <i>Uteneier</i>", city: "Lom", claimed: false, card: "# Testgården <b>Uteneier</b>\n📍 Lom", missing: ["products", "phone"], stats: { humanViews: 1200, humanViewsPeriod: "siden januar", aiDeliveries: 340, aiDeliveriesPeriod: "siden januar" } };
    const flagsOn = "var __SELGER_FLAGS = { aiSjekk: true, profileRequests: true };\n";
    {
      const page = runPage(flagsOn + script, pageFetch(matches, cardBody), { pathname: "/selger" });
      same([page.el("findTitle").textContent, page.el("findLede").textContent, page.el("btnFind").textContent],
        ["Se hva AI-assistenter får vite om gården din", "Skriv navnet på gården, butikken eller bedriften.", "Sjekk"], "s-10 (T10): the heading, the field text and the button are the draft's");
      page.el("findName").value = "Testgården";
      page.el("btnFind").click();
      await settle();
      const panel = page.el("aiSjekkSlot").innerHTML;
      ok(fetched.some((u) => u.endsWith(`/agents/${bare}/ai-sjekk`)), "s-11: one hit: the page fetches the card for it at once");
      ok(panel.includes("# Testgården &lt;b&gt;Uteneier&lt;/b&gt;") && !panel.includes("<b>Uteneier</b>"), "s-12: the card is shown as text (markup in it is escaped)");
      const panelText = visibleText(panel);
      ok(panelText.includes("Dette mangler: varer, telefon") && panelText.includes("Det er gratis og tar to minutter.") && panel.includes('id="btnAiSjekkClaim">Ta over profilen</button>'),
        `s-13 (T10): «Dette mangler», the button «Ta over profilen» and «Det er gratis og tar to minutter.» (${panelText.slice(-160)})`);
      ok(panelText.includes("Sidevisninger: 1 200 (siden januar)") && panelText.includes("Med i AI-søk: 340 (siden januar)"), "s-14: the profile's public numbers, with their period");
      ok(!/øverst|først i|flere kunder|garanter/i.test(panelText), "s-15: the panel promises no placement and no sales");
      const list = page.el("findMatchList").innerHTML;
      ok(list.includes("Testgården &lt;i&gt;Uteneier&lt;/i&gt;") && !list.includes("<i>Uteneier</i>") && list.includes(`data-sjekk-id="${bare}"`) && list.includes("Se kortet"), "s-16: the hit is listed as text, with «Se kortet»");
      ok(/href="\/lag-profilen\?navn=Testg%C3%A5rden&amp;sted="[^>]*>La oss lage profilen for deg<\/a>/.test(list), "s-17: under the hits: «La oss lage profilen for deg», with the search filled in");
      same(page.context.claimSource, "organic", "s-18: before the button: the source of a take-over is the ordinary one");
      page.el("btnAiSjekkClaim").click();
      await settle();
      same(page.context.claimSource, "ai_sjekk", "s-19 (AK7): a take-over started from the check is marked as such");
    }
    {
      const page = runPage(flagsOn + script, pageFetch([], cardBody), { pathname: "/selger" });
      page.el("findName").value = "Ola's <b>Gård</b>";
      page.el("findCity").value = "Lom";
      page.el("btnFind").click();
      await settle();
      same([page.el("findNoMatchTitle").textContent, page.el("btnShowRegForm").textContent], ["Vi fant ikke Ola's <b>Gård</b>. Da står du ikke oppført ennå.", "Registrer deg selv"],
        "s-20 (T10): no hit: «Vi fant ikke {navn}. Da står du ikke oppført ennå.» and «Registrer deg selv»");
      ok(!page.el("findNoMatchTitle").innerHTML.includes("<b>"), "s-21: the name in that sentence is text");
      const extra = page.el("findNoMatchExtra").innerHTML;
      ok(extra.includes(">La oss lage profilen for deg</a>") && extra.includes("navn=Ola's%20%3Cb%3EG%C3%A5rd%3C%2Fb%3E&amp;sted=Lom".replace("'", "&#39;")) && !extra.includes("<b>"),
        `s-22: the second choice, «La oss lage profilen for deg», carries the name and the place, escaped (${extra.slice(0, 200)})`);
    }
    {
      const page = runPage("var __SELGER_FLAGS = { aiSjekk: true, profileRequests: false };\n" + script, pageFetch([], cardBody), { pathname: "/selger" });
      page.el("findName").value = "Ingen Gård";
      page.el("btnFind").click();
      await settle();
      same(page.el("findNoMatchExtra").innerHTML, "", "s-23: with the forms switched off, the check shows no link to them");
    }
    {
      // Without the switches the page is the old one.
      fetched.length = 0;
      const page = runPage(script, pageFetch(matches, cardBody), { pathname: "/selger" });
      page.el("findName").value = "Testgården";
      page.el("btnFind").click();
      await settle();
      const list = page.el("findMatchList").innerHTML;
      ok(!fetched.some((u) => u.includes("/ai-sjekk")) && !list.includes("Se kortet") && !list.includes("aiSjekkSlot") && !list.includes("lag-profilen") && page.el("btnFind").textContent === "Sjekk registeret",
        "s-24: off: no card is fetched, no «Se kortet», no link to the form, and the button reads as before");
      const none = runPage(script, pageFetch([], cardBody), { pathname: "/selger" });
      none.el("findName").value = "Ingen Gård";
      none.el("btnFind").click();
      await settle();
      same([none.el("findNoMatchExtra").innerHTML, none.el("findNoMatchTitle").innerHTML], ["", ""], "s-25: off, no hit: the block is left as the file has it");
    }

    // ── l: the links ─────────────────────────────────────────────────────
    const on = { RFB_PROFILE_REQUESTS_ENABLED: "1", OPPLEVAGENT_PROFILE_REQUESTS_ENABLED: "1" };
    ok(links.rfbFooterTipsLinkHtml("no", on).includes('href="/tips-oss"') && links.rfbFooterTipsLinkHtml("en", on).includes('href="/en/tips-oss"')
      && visibleText(links.rfbFooterTipsLinkHtml("no", on)) === texts.tipsLinkLabel("rfb", "no"), "l-01: the footer link, per language");
    const empty = links.rfbSearchTipsHtml("no", "finnes ikke", on);
    ok(visibleText(empty).includes(texts.tipsLinkLead("rfb", "no")) && empty.includes('href="/tips-oss'), `l-02: under an empty search: the question and the link (${visibleText(empty)})`);
    const oaLinks = links.opplevagentEntryLinksHtml({ selfRegisterPath: null, q: "Ola's <b>" }, on);
    ok(oaLinks.includes('href="/for-tilbydere/lag-profilen') && oaLinks.includes('href="/for-tilbydere/tips') && !oaLinks.includes("<b>"), "l-03: «For tilbydere»: both links, the search escaped");
    same(links.opplevagentEntryLinksHtml({ selfRegisterPath: null }, { RFB_PROFILE_REQUESTS_ENABLED: "1" }), "", "l-04: Rett fra Bonden's switch does not open Opplevagent's links");
    ok(![links.rfbFooterTipsLinkHtml("no", on), empty, oaLinks].some((h) => rule7.test(visibleText(h))), "l-05: no word from rule 7 in the links");
  } catch (err: any) {
    failed++;
    failures.push("unexpected error: " + String(err?.stack || err));
  } finally {
    (emailMod.emailService as any).sendRaw = realSendRaw;
    if (server) await new Promise<void>((resolve) => server!.close(() => resolve()));
    for (const k of ENV_KEYS) { if (prevEnv[k] === undefined) delete process.env[k]; else process.env[k] = prevEnv[k]; }
    initMod.__setDbForTesting(prevDb as any);
    try { db.close(); } catch { /* closed */ }
  }
  return { passed, failed, failures };
}

if (require.main === module) {
  runProdusentloftetP4Tests({ log: true }).then((r) => {
    console.info(`\n${r.passed} passed, ${r.failed} failed`);
    if (r.failed) { for (const f of r.failures) console.info("  - " + f); process.exit(1); }
    process.exit(0);
  });
}
