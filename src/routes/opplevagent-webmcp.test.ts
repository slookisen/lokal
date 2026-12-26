/**
 * opplevagent-webmcp.test.ts — A2A dev-request
 * 2026-12-21-webmcp-forsok-leseverktoy-for-sok-paa-nettsidene, S3 + S4
 * (Opplevagent; AK7 = AK2–AK6 for this site).
 *
 *   ak1  switch off: Opplevagent's front page and /sok carry no WebMCP script
 *        tag and nothing else differs from the page with the switch on but the
 *        two tags; the endpoint and the two scripts answer 404.
 *   ak2  switch on: the pages carry the two tags once; the scripts, run with a
 *        fake document.modelContext and a fake window.toolManager, register
 *        exactly one tool in each interface's shape, with readOnlyHint and
 *        untrustedContentHint true; the name and description pass the MCP
 *        description lint (mcp-description-policy.test.ts, experiences).
 *   ak3  neither interface: the scripts do nothing and throw nothing (also
 *        with an interface that throws or rejects).
 *   ak4  «fjord»: the endpoint, and the tool's execute() through it, give the
 *        experiences of /sok?q=fjord in the page's order; same-origin links to
 *        the experience pages; price from with its unit; no e-mail, phone or
 *        address; the gårdssalg producers of the page's «Produsenter» part and
 *        a hidden experience are not in the answer.
 *   ak5  a call opens no conversation, makes no visit request and sends no
 *        e-mail.
 *   ak6  each call is one analytics_queries row with protocol 'webmcp' and
 *        vertical_id 'experiences'; computeQueryStats counts it apart.
 *
 * Own :memory: databases: the main one (__setDbForTesting: analytics,
 * conversations) and the experiences one (db-factory, swapped out of
 * require.cache as in experiences-seo-sok-gardssalg.test.ts). A real loopback
 * server whose Opplevagent host gate does what src/index.ts does for these
 * paths. Sets and restores OPPLEVAGENT_WEBMCP_ENABLED. No network.
 *
 * Exported runOpplevagentWebMcpTests({log}) -> TestSummary; wired into tests/test.ts.
 * Standalone: npx tsx src/routes/opplevagent-webmcp.test.ts
 */

import Database from "better-sqlite3";
import express from "express";
import http from "node:http";
import type { AddressInfo } from "node:net";
import * as vm from "vm";
import { readFileSync } from "fs";
import { join } from "path";
import { __setDbForTesting, __initSchemaForTesting, __peekDbForTesting } from "../database/init";

export interface TestSummary {
  passed: number;
  failed: number;
  failures: string[];
}

const CHROME = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const SCRIPT_DIR = join(__dirname, "..", "webmcp");
const TAGS = `\n<script defer src="/webmcp.js"></script>\n<script defer src="/opplevagent-webmcp-sok.js"></script>`;
const OA_HOST = "opplevagent.no";

interface FakeInterface {
  calls: Array<{ tool: any; options: any }>;
  registerTool: (tool: any, options: any) => any;
}

function fakeInterface(behaviour: "ok" | "throw" | "reject" = "ok"): FakeInterface {
  const calls: Array<{ tool: any; options: any }> = [];
  return {
    calls,
    registerTool(tool: any, options: any) {
      calls.push({ tool, options });
      if (behaviour === "throw") throw new Error("refused");
      if (behaviour === "reject") return Promise.reject(new Error("refused"));
      return Promise.resolve(undefined);
    },
  };
}

/** Runs the shared module and Opplevagent's tool script in a fresh context with the given globals; returns the context. */
function runScripts(globals: Record<string, any>): any {
  const ctx: any = {
    URL, URLSearchParams, Promise, Error, Math, String, isFinite,
    location: { origin: "http://opplevagent.localhost:3100" },
    document: { documentElement: { lang: "nb" } },
    ...globals,
  };
  ctx.window = ctx;
  vm.createContext(ctx);
  vm.runInContext(readFileSync(join(SCRIPT_DIR, "webmcp.js"), "utf8"), ctx, { filename: "webmcp.js" });
  vm.runInContext(readFileSync(join(SCRIPT_DIR, "opplevagent-webmcp-sok.js"), "utf8"), ctx, { filename: "opplevagent-webmcp-sok.js" });
  return ctx;
}

export async function runOpplevagentWebMcpTests(opts: { log?: boolean } = {}): Promise<TestSummary> {
  const log = opts.log ?? false;
  let passed = 0;
  let failed = 0;
  const failures: string[] = [];
  const ok = (cond: boolean, label: string, detail?: unknown): void => {
    if (cond) { passed++; if (log) console.log(`  ✓ ${label}`); }
    else {
      failed++;
      const msg = `✗ ${label}${detail === undefined ? "" : ` — ${JSON.stringify(detail).slice(0, 600)}`}`;
      failures.push(msg);
      if (log) console.log(`  ${msg}`);
    }
  };

  // ── The browser scripts on their own (ak2 shape, ak3) ──────────────────
  try {
    let threw: unknown = null;
    let ctx: any = null;
    try { ctx = runScripts({}); } catch (e) { threw = e; }
    ok(threw === null && !!ctx?.LokalWebMcp, "ak3a: neither interface: the scripts run without throwing (the module is still defined)", String(threw));

    const throwing = fakeInterface("throw");
    const rejecting = fakeInterface("reject");
    let unhandled = 0;
    const onUnhandled = () => { unhandled++; };
    process.on("unhandledRejection", onUnhandled);
    let threw2: unknown = null;
    try { runScripts({ document: { modelContext: throwing, documentElement: { lang: "nb" } }, toolManager: rejecting }); } catch (e) { threw2 = e; }
    await new Promise((r) => setTimeout(r, 20));
    process.off("unhandledRejection", onUnhandled);
    ok(threw2 === null && throwing.calls.length === 1 && rejecting.calls.length === 1 && unhandled === 0,
      "ak3b: one interface throws, the other rejects: nothing thrown, no unhandled rejection, both were tried", { threw2: String(threw2), unhandled });

    // ak2: Chrome's shape (document.modelContext).
    const mc = fakeInterface();
    runScripts({ document: { modelContext: mc, documentElement: { lang: "nb" } } });
    const t = mc.calls[0]?.tool;
    ok(mc.calls.length === 1, "ak2a: document.modelContext.registerTool is called exactly once", mc.calls.length);
    ok(!!t && t.name === "search_experiences" && typeof t.description === "string" && t.description.length > 100 &&
       t.inputSchema?.type === "object" && t.inputSchema?.required?.[0] === "query" && t.inputSchema?.properties?.limit?.maximum === 10 &&
       typeof t.execute === "function" && !!t.outputSchema && !("naturalLanguageProperties" in t),
      "ak2b: modelContext gets the flat shape: name, description, inputSchema (query required, limit ≤ 10), outputSchema, execute", t && Object.keys(t));
    ok(t?.annotations?.readOnlyHint === true && t?.annotations?.untrustedContentHint === true && t?.annotations?.consequentialHint !== true,
      "ak2c: modelContext annotations: readOnlyHint true, untrustedContentHint true", t?.annotations);

    // ak2: the draft's shape (window.toolManager).
    const tm = fakeInterface();
    runScripts({ toolManager: tm });
    const d = tm.calls[0]?.tool;
    const nl = d?.naturalLanguageProperties;
    ok(tm.calls.length === 1, "ak2d: window.toolManager.registerTool is called exactly once", tm.calls.length);
    ok(!!d && d.name === "search_experiences" && typeof d.execute === "function" && !("description" in d) && !("inputSchema" in d) &&
       nl?.description === t?.description && nl?.inputSchema?.required?.[0] === "query" && nl?.outputSchema?.type === "object",
      "ak2e: toolManager gets name + execute at the top and description, inputSchema, outputSchema under naturalLanguageProperties", d && Object.keys(d));
    ok(nl?.annotations?.readOnlyHint === true && nl?.annotations?.untrustedContentHint === true,
      "ak2f: toolManager annotations (under naturalLanguageProperties): readOnlyHint true, untrustedContentHint true", nl?.annotations);

    const mc2 = fakeInterface();
    const tm2 = fakeInterface();
    runScripts({ document: { modelContext: mc2, documentElement: { lang: "nb" } }, toolManager: tm2 });
    ok(mc2.calls.length === 1 && tm2.calls.length === 1, "ak2g: with both interfaces each registers the one tool once", [mc2.calls.length, tm2.calls.length]);

    const { descriptionPolicyViolations } = require("./mcp-description-policy.test") as typeof import("./mcp-description-policy.test");
    const v = descriptionPolicyViolations("experiences", { name: t?.name, title: t?.title ?? null, description: t?.description ?? "" });
    ok(v.length === 0, "ak2h: the tool's title and description pass the mcp-description-policy lint (experiences)", v);
    ok(/\bread-only\b/i.test(t?.description || "") && /no e-mail, phone number or address/.test(t?.description || "") && /per_adult is the adult price/.test(t?.description || ""),
      "ak2i: the description says the tool is read-only, returns no contact details, and what per_adult means", t?.description);

    const noFetch: string[] = [];
    const ctxE = runScripts({ document: { modelContext: fakeInterface(), documentElement: { lang: "nb" } }, fetch: (u: string) => { noFetch.push(u); return Promise.reject(new Error("x")); } });
    let errMsg = "";
    try { await ctxE.document.modelContext.calls[0].tool.execute({ query: "  " }); } catch (e) { errMsg = (e as Error).message; }
    ok(/`query` is empty/.test(errMsg) && noFetch.length === 0, "ak2j: execute({query: ''}) rejects with a message naming `query`, no request made", errMsg);
  } catch (e) {
    ok(false, "scripts: tests threw", (e as Error).stack);
  }

  // ── Pages, endpoint, logging, conversations (real loopback server) ─────
  const prevDb = __peekDbForTesting();
  const db = new Database(":memory:");
  const prevFlag = process.env.OPPLEVAGENT_WEBMCP_ENABLED;
  const prevExperiences = process.env.EXPERIENCES_DB_PATH;
  const prevDental = process.env.DENTAL_DB_PATH;
  process.env.EXPERIENCES_DB_PATH = ":memory:";
  if (!prevDental) process.env.DENTAL_DB_PATH = ":memory:";
  const cachePaths = [
    require.resolve("../database/db-factory"), require.resolve("../services/experience-store"),
    require.resolve("./experiences-seo"), require.resolve("./opplevagent-webmcp"),
  ];
  const restoreModuleCache = (require("../../tests/module-cache") as typeof import("../../tests/module-cache")).swapOutModules(cachePaths);
  const prevLog = console.log;
  let server: http.Server | null = null;
  const { emailService } = require("../services/email-service") as typeof import("../services/email-service");
  const { conversationService } = require("../services/conversation-service") as typeof import("../services/conversation-service");
  const es = emailService as any;
  const origSendEmail = es.sendEmail;
  const origSendRaw = es.sendRaw;
  const origStart = conversationService.startConversation;
  let emailsSent = 0;
  let conversationsStarted = 0;
  let dbFactory: typeof import("../database/db-factory") | null = null;
  try {
    __setDbForTesting(db as any);
    if (!log) console.log = () => { /* silence schema chatter */ };
    __initSchemaForTesting(db as any);
    es.sendEmail = async (...args: unknown[]) => { emailsSent++; return origSendEmail.apply(es, args); };
    if (typeof origSendRaw === "function") es.sendRaw = async (...args: unknown[]) => { emailsSent++; return origSendRaw.apply(es, args); };
    (conversationService as any).startConversation = (...args: unknown[]) => { conversationsStarted++; return (origStart as any).apply(conversationService, args); };

    dbFactory = require("../database/db-factory") as typeof import("../database/db-factory");
    dbFactory.__resetDbFactoryForTesting();
    const xdb = dbFactory.getDb("experiences") as any;
    const ins = (row: Record<string, unknown>) => {
      const cols = Object.keys(row);
      xdb.prepare(`INSERT INTO experiences (${cols.join(", ")}) VALUES (${cols.map((c) => "@" + c).join(", ")})`).run(row);
    };
    const base = { enrichment_state: "enriched", verification_status: "verified", created_at: "2026-11-01 10:00:00", updated_at: "2026-11-01 10:00:00" };
    ins({ ...base, id: "x1", slug: "fjordsafari-i-ulvik", title: "Fjordsafari i Ulvik", category: "natur_friluft", fylke: "Vestland", kommune: "Ulvik",
      description: "RIB-tur på fjorden. Kontakt post@fjordsafari.example.invalid eller 91234567, Fjordvegen 3, 5730 Ulvik.", confidence: "high", price_from: 890, price_unit: "per_adult" });
    ins({ ...base, id: "x2", slug: "kajakk-pa-fjorden", title: "Kajakk på fjorden", category: "natur_friluft", fylke: "Vestland", kommune: "Eidfjord",
      description: "Padletur for nybegynnere.", confidence: "medium", price_from: 650, price_unit: "per_person" });
    ins({ ...base, id: "x3", slug: "fjordmuseet", title: "Fjordmuseet", category: "kultur_historie", fylke: "Vestland", kommune: null,
      description: "Museum om livet langs fjorden.", confidence: "high" });
    ins({ ...base, id: "x4", slug: "skjult-fjordtur", title: "Skjult fjordtur", category: "natur_friluft", fylke: "Vestland", kommune: "Voss",
      description: "Tatt av lista.", confidence: "high", catalog_hidden: 1 });
    ins({ ...base, id: "x6", slug: "lofoten-havorn", title: "Lofoten sea eagle safari", title_no: "Havørnsafari i Lofoten", category: "dyreliv_safari", fylke: "Nordland", kommune: "Vågan",
      description: "Havørn fra båt.", confidence: "high" });
    ins({ ...base, id: "x7", slug: "lofoten-fisketur", title: "Lofoten fiskeritur", category: "natur_friluft", fylke: "Nordland", kommune: "Vestvågøy",
      description: "Fisketur.", confidence: "high" });
    ins({ ...base, id: "x5", slug: "hvalsafari", title: "Hvalsafari", category: "dyreliv_safari", fylke: "Troms", kommune: "Tromsø",
      description: "Hval i Nord-Norge.", confidence: "high", price_from: 1500, price_unit: "per_adult" });
    // A gårdssalg drink producer whose name has the same word: on /sok's «Produsenter» part, not in the tool.
    xdb.prepare(`INSERT INTO experience_providers
        (id, navn, vertical, fylke, kommune, poststed, producer_type, slug, enrichment_state, verification_status, source, confidence)
      VALUES ('gs-1', 'Fjordsideriet', 'experiences', 'Vestland', 'Ulvik', 'Ulvik', 'cideri', 'fjordsideriet', 'raw', 'pending_verify', 'test-fixture', 'medium')`).run();

    const { analyticsService } = require("../services/analytics-service") as typeof import("../services/analytics-service");
    const seoRouter = (require("./experiences-seo") as typeof import("./experiences-seo")).default as any;
    const oaWebMcp = require("./opplevagent-webmcp") as typeof import("./opplevagent-webmcp");
    const rfbWebMcpRouter = (require("./rfb-webmcp") as typeof import("./rfb-webmcp")).default as any;
    const app = express();
    app.set("trust proxy", true); // the rate-limit test gives each run its own X-Forwarded-For key
    app.use(analyticsService.middleware());
    app.use((req: any, _res, next) => {
      if (req.url.startsWith("/en/") || req.url === "/en") { req.lang = "en"; req.url = req.url.slice(3) || "/"; }
      else req.lang = "no";
      next();
    });
    // What src/index.ts's Opplevagent host gate does for these paths (ENABLE_EXPERIENCES=1).
    app.use((req: any, res: any, next: any) => {
      if (req.hostname !== OA_HOST) return next();
      if (oaWebMcp.OPPLEVAGENT_WEBMCP_PATHS.includes(req.path)) {
        return oaWebMcp.default(req, res, (err?: unknown) => {
          if (err) return next(err);
          return req.path.startsWith("/api/") ? next() : seoRouter(req, res, next);
        });
      }
      if (req.path.startsWith("/api/")) return next();
      return seoRouter(req, res, next);
    });
    // The routes mounted later in src/index.ts that see the same paths on other hosts.
    // The webmcp router itself reaches a non-Opplevagent host here, so the route's own host check is exercised.
    app.use((req: any, res: any, next: any) => (req.hostname === OA_HOST ? next() : oaWebMcp.default(req, res, next)));
    app.use(rfbWebMcpRouter);
    app.use((_req, res) => { res.status(404).send("not found"); });
    server = await new Promise<http.Server>((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
    const port = (server.address() as AddressInfo).port;
    const get = (path: string, host = OA_HOST, extraHeaders: Record<string, string> = {}) => new Promise<{ status: number; body: string; type: string }>((resolve) => {
      const req = http.request({ host: "127.0.0.1", port, path, method: "GET", headers: { "User-Agent": CHROME, Host: host, Accept: "application/json, text/html", ...extraHeaders } }, (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (c) => { body += c; });
        res.on("end", () => resolve({ status: res.statusCode || 0, body, type: String(res.headers["content-type"] || "") }));
      });
      req.on("error", () => resolve({ status: 0, body: "", type: "" }));
      req.end();
    });

    // ── ak1 + ak2: each page rendered with the switch off and right after with it on ──
    for (const p of ["/", "/en", "/sok", "/sok?q=fjord", "/sok?q=xyzzy"]) {
      delete process.env.OPPLEVAGENT_WEBMCP_ENABLED;
      const offR = await get(p);
      process.env.OPPLEVAGENT_WEBMCP_ENABLED = "1";
      const onR = await get(p);
      ok(offR.status === 200 && !offR.body.includes("webmcp") && !offR.body.includes("modelContext") && !offR.body.includes("toolManager"),
        `ak1a: switch off: ${p} answers 200 with no WebMCP script tag`, { status: offR.status });
      const count = onR.body.split(TAGS).length - 1;
      ok(onR.status === 200 && count === 1, `ak2k: switch on: ${p} carries the two script tags once`, { status: onR.status, count });
      const a = onR.body.replace(TAGS, ""), b = offR.body;
      let i = 0; while (i < a.length && a[i] === b[i]) i++;
      ok(a === b, `ak1d: ${p}: the page with the switch on is the switch-off page plus the two tags, nothing else`, { on: a.slice(i - 80, i + 120), off: b.slice(i - 80, i + 120) });
    }
    delete process.env.OPPLEVAGENT_WEBMCP_ENABLED;
    for (const p of ["/api/webmcp/opplevagent/sok?q=fjord", "/webmcp.js", "/opplevagent-webmcp-sok.js"]) {
      const r = await get(p);
      ok(r.status === 404, `ak1b: switch off: ${p} answers 404`, r.status);
    }
    process.env.OPPLEVAGENT_WEBMCP_ENABLED = "0";
    ok((await get("/api/webmcp/opplevagent/sok?q=fjord")).status === 404 && !(await get("/")).body.includes("webmcp"), "ak1c: OPPLEVAGENT_WEBMCP_ENABLED=0 is off too");
    process.env.OPPLEVAGENT_WEBMCP_ENABLED = "1";
    const js1 = await get("/webmcp.js");
    const js2 = await get("/opplevagent-webmcp-sok.js");
    ok(js1.status === 200 && /javascript/.test(js1.type) && js1.body.includes("naturalLanguageProperties") &&
       js2.status === 200 && /javascript/.test(js2.type) && js2.body.includes("search_experiences"),
      "ak2l: switch on: /webmcp.js and /opplevagent-webmcp-sok.js are served same-origin as JavaScript", { s1: js1.status, t1: js1.type, s2: js2.status });
    const prevRfb = process.env.RFB_WEBMCP_ENABLED;
    delete process.env.RFB_WEBMCP_ENABLED;
    try {
      ok((await get("/api/webmcp/opplevagent/sok?q=fjord", "rettfrabonden.com")).status === 404 &&
         (await get("/opplevagent-webmcp-sok.js", "rettfrabonden.com")).status === 404 &&
         (await get("/api/webmcp/opplevagent/sok?q=fjord", "finn-tannlege.com")).status === 404,
        "ak2m: on another site's host the endpoint and the tool script answer 404");
    } finally {
      if (prevRfb === undefined) delete process.env.RFB_WEBMCP_ENABLED; else process.env.RFB_WEBMCP_ENABLED = prevRfb;
    }
    const other = await get("/opplevelser");
    ok(other.status === 200 && !other.body.includes("webmcp.js"), "ak2n: a page other than the front page and /sok carries no tag", other.status);

    // ── ak4 + ak5 + ak6 ──
    const convBefore = (db.prepare("SELECT COUNT(*) AS n FROM conversations").get() as { n: number }).n;
    const startedBefore = conversationsStarted;
    const emailsBefore = emailsSent;
    const rowsBefore = (db.prepare("SELECT COUNT(*) AS n FROM analytics_queries").get() as { n: number }).n;
    const visitTables = (xdb.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND (name LIKE '%booking%' OR name LIKE '%visit%' OR name LIKE '%request%')").all() as Array<{ name: string }>).map((r) => r.name);
    const visitCount = () => visitTables.reduce((n, t) => n + (xdb.prepare(`SELECT COUNT(*) AS n FROM "${t}"`).get() as { n: number }).n, 0);
    const visitsBefore = visitCount();

    const api = await get("/api/webmcp/opplevagent/sok?q=fjord");
    let body: any = null;
    try { body = JSON.parse(api.body); } catch { /* checked below */ }
    const names: string[] = (body?.experiences || []).map((e: any) => e.name);
    await new Promise((r) => setTimeout(r, 20));
    const convAfterApi = (db.prepare("SELECT COUNT(*) AS n FROM conversations").get() as { n: number }).n;
    ok(convAfterApi === convBefore && conversationsStarted === startedBefore && emailsSent === emailsBefore && visitCount() === visitsBefore,
      "ak5a: a call opens no conversation, makes no visit or booking request and sends no e-mail",
      { convBefore, convAfterApi, started: conversationsStarted - startedBefore, emails: emailsSent - emailsBefore, visitTables });

    const sokPage = await get("/sok?q=fjord");
    const expPart = sokPage.body.includes('<h2 class="sok-section-title">Opplevelser</h2>')
      ? sokPage.body.split('<h2 class="sok-section-title">Opplevelser</h2>')[1] : sokPage.body;
    const order = [...expPart.matchAll(/<span class="c-title">([^<]*)<\/span>/g)].map((m) => m[1]);
    const links = [...expPart.matchAll(/<a class="card card-cat"[^>]*href="([^"]+)"/g)].map((m) => m[1]);
    ok(sokPage.body.includes("Fjordsideriet"), "ak4a: the page's «Produsenter» part shows the gårdssalg producer (the check can see it)");
    ok(api.status === 200 && names.length === 3 && JSON.stringify(names) === JSON.stringify(order),
      "ak4b: «fjord»: the endpoint gives the experiences of /sok?q=fjord in the page's order", { names, order });
    ok(!names.includes("Fjordsideriet") && !names.includes("Skjult fjordtur") && !names.includes("Hvalsafari"),
      "ak4c: no gårdssalg producer, no hidden experience and no experience without the word", names);
    const raw = api.body;
    ok(!/@/.test(raw) && !/91234567/.test(raw) && !/Fjordvegen|5730/.test(raw) && !/"(email|phone|address|contact|description)"/.test(raw),
      "ak4d: no e-mail address, phone number or street address in the answer", raw.slice(0, 400));
    ok(JSON.stringify((body?.experiences || []).map((e: any) => e.experience_path)) === JSON.stringify(links) &&
       (body?.experiences || []).every((e: any) => /^\/opplevelse\/[a-z0-9-]+$/.test(e.experience_path)),
      "ak4e: every link is the same-origin /opplevelse/<slug> the page's card links to", { api: (body?.experiences || []).map((e: any) => e.experience_path), links });
    const byName = new Map<string, any>((body?.experiences || []).map((e: any) => [e.name, e]));
    const safari = byName.get("Fjordsafari i Ulvik");
    const museum = byName.get("Fjordmuseet");
    ok(safari?.place === "Ulvik, Vestland" && safari?.category === "Natur & friluft" && safari?.price_from === 890 && safari?.price_unit === "per_adult" && safari?.currency === "NOK" &&
       museum?.place === "Vestland" && museum?.category === "Kultur & historie" && !("price_from" in museum) && !("price_unit" in museum),
      "ak4f: name, place, category as on the card; price from with its unit only when the experience lists one", { safari, museum });
    ok(typeof body?.note === "string" && /per_adult/.test(body.note), "ak4g: with an adult price in the list, the note says what per_adult means", body?.note);

    // The same through the tool itself: execute() → fetch of the endpoint on the page's origin.
    const pageFetch = (url: string, init: any) => new Promise<any>((resolve, reject) => {
      const u = new URL(url, `http://127.0.0.1:${port}`);
      const req = http.request({ host: "127.0.0.1", port, path: u.pathname + u.search, method: "GET", headers: { ...(init?.headers || {}), "User-Agent": CHROME, Host: OA_HOST } }, (res) => {
        let b = "";
        res.setEncoding("utf8");
        res.on("data", (c) => { b += c; });
        res.on("end", () => resolve({ ok: (res.statusCode || 0) < 400, status: res.statusCode, json: () => Promise.resolve().then(() => JSON.parse(b)) }));
      });
      req.on("error", reject);
      req.end();
    });
    const mcT = fakeInterface();
    runScripts({ document: { modelContext: mcT, documentElement: { lang: "nb" } }, fetch: pageFetch, location: { origin: "https://opplevagent.no" } });
    const toolAnswer = await mcT.calls[0].tool.execute({ query: "fjord", limit: 2 });
    ok(JSON.stringify(toolAnswer.experiences.map((e: any) => e.name)) === JSON.stringify(order.slice(0, 2)) && toolAnswer.count === 2,
      "ak4h: the tool's execute({query: 'fjord', limit: 2}) gives the first two experiences of /sok", toolAnswer);
    ok(toolAnswer.experiences.every((e: any) => e.experience_url.startsWith("https://opplevagent.no/opplevelse/")),
      "ak4i: the tool's links are full URLs on the page's own origin", toolAnswer.experiences.map((e: any) => e.experience_url));
    const tooMany = await get("/api/webmcp/opplevagent/sok?q=fjord&limit=50");
    ok(JSON.parse(tooMany.body).experiences.length <= 10, "ak4j: limit is at most 10");
    const empty = await get("/api/webmcp/opplevagent/sok?q=");
    ok(empty.status === 400 && /`query`/.test(JSON.parse(empty.body).message), "ak4k: an empty query is a 400 whose message names `query`", empty.body);
    const none = JSON.parse((await get("/api/webmcp/opplevagent/sok?q=xyzzy")).body);
    ok(none.count === 0 && /No experiences found/.test(none.note || ""), "ak4l: no hits: an empty list with a note", none);

    // ak6: one 'webmcp' row per call (the /sok page's own row is 'web').
    await new Promise((r) => setTimeout(r, 20));
    const rows = db.prepare("SELECT protocol, query, vertical_id FROM analytics_queries ORDER BY id").all().slice(rowsBefore) as any[];
    const webmcpRows = rows.filter((r) => r.protocol === "webmcp");
    ok(webmcpRows.length === 4 && webmcpRows.every((r) => r.vertical_id === "experiences") && webmcpRows.filter((r) => r.query === "fjord").length === 3 &&
       rows.filter((r) => r.protocol === "web").length === 1 && !rows.some((r) => r.protocol === "api"),
      "ak6a: each tool call is one analytics_queries row with protocol 'webmcp' and vertical_id 'experiences' (the page's search stays 'web')", rows);
    const { computeQueryStats } = require("../services/search-stats-compute") as typeof import("../services/search-stats-compute");
    const stats = computeQueryStats(db as any, 24, "experiences", Date.now());
    const webTotal = (db.prepare("SELECT COUNT(*) AS n FROM analytics_queries WHERE protocol = 'web' AND vertical_id = 'experiences'").get() as { n: number }).n;
    ok(stats.webmcpQueries === 4 && stats.byChannel?.api === 0 && stats.byChannel?.web === webTotal && stats.totalQueries === webTotal,
      "ak6b: computeQueryStats counts 'webmcp' apart for experiences (webmcpQueries), not in the api or web bucket or the total", stats);
    const rfbStats = computeQueryStats(db as any, 24, "rfb", Date.now());
    ok(!rfbStats.webmcpQueries, "ak6c: Opplevagent's calls are not counted for Rett fra Bonden", rfbStats.webmcpQueries);

    const convEnd = (db.prepare("SELECT COUNT(*) AS n FROM conversations").get() as { n: number }).n;
    ok(convEnd === convBefore && emailsSent === emailsBefore && conversationsStarted === startedBefore && visitCount() === visitsBefore,
      "ak5b: over all the calls, no conversation, no visit request and no e-mail", { convBefore, convEnd });

    // N1: the route's own host check (the router is reached on a non-Opplevagent host, switch on).
    const foreign = await get("/api/webmcp/opplevagent/sok?q=fjord", "rettfrabonden.com");
    ok(foreign.status === 404 && foreign.body === "not found",
      "ak7a: the route itself answers 404 (falls through) on a non-Opplevagent host, switch on", foreign);

    // N2: lang=en uses the original title; lang=no (default) uses title_no when present, else the title.
    const noL = JSON.parse((await get("/api/webmcp/opplevagent/sok?q=lofoten")).body);
    const enL = JSON.parse((await get("/api/webmcp/opplevagent/sok?q=lofoten&lang=en")).body);
    const noNames: string[] = noL.experiences.map((e: any) => e.name).sort();
    const enNames: string[] = enL.experiences.map((e: any) => e.name).sort();
    ok(JSON.stringify(noNames) === JSON.stringify(["Havørnsafari i Lofoten", "Lofoten fiskeritur"]) &&
       JSON.stringify(enNames) === JSON.stringify(["Lofoten fiskeritur", "Lofoten sea eagle safari"]),
      "ak7b: lang=no shows title_no (falling back to title); lang=en shows the original title", { noNames, enNames });

    // B1: the route carries generalLimiter. Structural check, then the real 429 on a private key.
    const { generalLimiter } = require("../middleware/security") as typeof import("../middleware/security");
    const layer = (oaWebMcp.default as any).stack.find((l: any) => l.route?.path === oaWebMcp.OPPLEVAGENT_WEBMCP_SEARCH_PATH);
    ok(!!layer && layer.route.stack.some((l: any) => l.handle === generalLimiter),
      "ak8a: generalLimiter is mounted on /api/webmcp/opplevagent/sok");
    const rlHeaders = { "X-Forwarded-For": "203.0.113.77" }; // own limiter key; no other test shares it
    const statuses: number[] = [];
    for (let i = 0; i < 301; i++) statuses.push((await get("/api/webmcp/opplevagent/sok?q=fjord", OA_HOST, rlHeaders)).status);
    ok(statuses.slice(0, 300).every((s) => s === 200) && statuses[300] === 429,
      "ak8b: the 301st call from one caller within the window answers 429", { first: statuses[0], last: statuses[300], non200: statuses.filter((s) => s !== 200).length });
  } catch (e) {
    ok(false, "pages/endpoint: tests threw", (e as Error).stack);
  } finally {
    console.log = prevLog;
    if (server) await new Promise<void>((r) => server!.close(() => r()));
    es.sendEmail = origSendEmail;
    if (typeof origSendRaw === "function") es.sendRaw = origSendRaw;
    (conversationService as any).startConversation = origStart;
    if (prevFlag === undefined) delete process.env.OPPLEVAGENT_WEBMCP_ENABLED;
    else process.env.OPPLEVAGENT_WEBMCP_ENABLED = prevFlag;
    try { dbFactory?.__resetDbFactoryForTesting(); } catch { /* best effort */ }
    if (prevExperiences === undefined) delete process.env.EXPERIENCES_DB_PATH;
    else process.env.EXPERIENCES_DB_PATH = prevExperiences;
    if (prevDental === undefined) delete process.env.DENTAL_DB_PATH;
    restoreModuleCache();
    __setDbForTesting(prevDb as any);
    db.close();
  }

  return { passed, failed, failures };
}

// Standalone runner: `npx tsx src/routes/opplevagent-webmcp.test.ts`
if (require.main === module) {
  runOpplevagentWebMcpTests({ log: true }).then((summary) => {
    for (const f of summary.failures) console.log(f);
    console.log(`\n${summary.passed} passed, ${summary.failed} failed`);
    process.exit(summary.failed > 0 ? 1 : 0);
  });
}
