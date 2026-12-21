/**
 * rfb-webmcp.test.ts — A2A dev-request
 * 2026-12-21-webmcp-forsok-leseverktoy-for-sok-paa-nettsidene, S1 + S2 + S4
 * (Rett fra Bonden).
 *
 *   ak1  switch off: front page and /sok (no and en) carry no WebMCP script
 *        tag and nothing else differs from the page with the switch on but the
 *        two tags; the endpoint and the two scripts answer 404.
 *   ak2  switch on: the pages carry the two tags once; the scripts, run with a
 *        fake document.modelContext and a fake window.toolManager, register
 *        exactly one tool in each interface's shape, with readOnlyHint and
 *        untrustedContentHint true; the name and description pass the MCP
 *        description lint (mcp-description-policy.test.ts).
 *   ak3  neither interface: the scripts do nothing and throw nothing (also
 *        with an interface that throws or rejects).
 *   ak4  «honning»: the endpoint, and the tool's execute() through it, give the
 *        producers of /sok?q=honning in the page's order; same-origin profile
 *        links; no e-mail, phone or address; the listed-product vs. category
 *        distinction of lokal_search.
 *   ak5  a call opens no conversation and sends no e-mail (/sok does open one,
 *        which shows the check can see it).
 *   ak6  each call is one analytics_queries row with protocol 'webmcp' and the
 *        site's vertical_id; computeQueryStats keeps it out of the api bucket.
 *
 * Own :memory: database (__setDbForTesting), producers made with register()
 * as in marketplace-tags-within-distance.test.ts; a real loopback server.
 * Sets and restores RFB_WEBMCP_ENABLED. No network («honning» names no place).
 *
 * Exported runRfbWebMcpTests({log}) -> TestSummary; wired into tests/test.ts.
 * Standalone: npx tsx src/routes/rfb-webmcp.test.ts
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
const TAGS = `\n  <script defer src="/webmcp.js"></script>\n  <script defer src="/rfb-webmcp-sok.js"></script>`;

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

/** Runs the two browser scripts in a fresh context with the given globals; returns the context. */
function runScripts(globals: Record<string, any>): any {
  const ctx: any = {
    URL, URLSearchParams, Promise, Error, Math, String, isFinite,
    location: { origin: "http://rettfrabonden.localhost:3100" },
    document: { documentElement: { lang: "nb" } },
    ...globals,
  };
  ctx.window = ctx;
  vm.createContext(ctx);
  vm.runInContext(readFileSync(join(SCRIPT_DIR, "webmcp.js"), "utf8"), ctx, { filename: "webmcp.js" });
  vm.runInContext(readFileSync(join(SCRIPT_DIR, "rfb-webmcp-sok.js"), "utf8"), ctx, { filename: "rfb-webmcp-sok.js" });
  return ctx;
}

export async function runRfbWebMcpTests(opts: { log?: boolean } = {}): Promise<TestSummary> {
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

  // ── S1: the shared module, on its own (ak2 shape, ak3) ─────────────────
  try {
    // ak3: no interface at all.
    let threw: unknown = null;
    let ctx: any = null;
    try { ctx = runScripts({}); } catch (e) { threw = e; }
    ok(threw === null && !!ctx?.LokalWebMcp, "ak3a: neither interface: the scripts run without throwing (the module is still defined)", String(threw));
    const used = ctx?.LokalWebMcp?.registerTool({ name: "x", description: "y", inputSchema: { type: "object" }, execute: async () => ({}) });
    ok(Array.isArray(used) && used.length === 0, "ak3b: registerTool with neither interface hands the tool to nobody and returns []", used);
    let threw2: unknown = null;
    try { ctx.LokalWebMcp.registerTool(null); ctx.LokalWebMcp.registerTool(undefined, {}); } catch (e) { threw2 = e; }
    ok(threw2 === null, "ak3c: registerTool never throws, even without a tool", String(threw2));

    // ak3: an interface that throws or rejects reaches no console and the other interface still gets the tool.
    const throwing = fakeInterface("throw");
    const rejecting = fakeInterface("reject");
    let unhandled = 0;
    const onUnhandled = () => { unhandled++; };
    process.on("unhandledRejection", onUnhandled);
    let threw3: unknown = null;
    try { runScripts({ document: { modelContext: throwing, documentElement: { lang: "nb" } }, toolManager: rejecting }); } catch (e) { threw3 = e; }
    await new Promise((r) => setTimeout(r, 20));
    process.off("unhandledRejection", onUnhandled);
    ok(threw3 === null && throwing.calls.length === 1 && rejecting.calls.length === 1 && unhandled === 0,
      "ak3d: one interface throws, the other rejects: nothing thrown, no unhandled rejection, both were tried", { threw3: String(threw3), unhandled });

    // ak2: Chrome's shape (document.modelContext).
    const mc = fakeInterface();
    runScripts({ document: { modelContext: mc, documentElement: { lang: "nb" } } });
    const t = mc.calls[0]?.tool;
    ok(mc.calls.length === 1, "ak2a: document.modelContext.registerTool is called exactly once", mc.calls.length);
    ok(!!t && t.name === "search_producers" && typeof t.description === "string" && t.description.length > 100 &&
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
    ok(!!d && d.name === "search_producers" && typeof d.execute === "function" && !("description" in d) && !("inputSchema" in d) &&
       nl?.description === t?.description && nl?.inputSchema?.required?.[0] === "query" && nl?.outputSchema?.type === "object",
      "ak2e: toolManager gets name + execute at the top and description, inputSchema, outputSchema under naturalLanguageProperties", d && Object.keys(d));
    ok(nl?.annotations?.readOnlyHint === true && nl?.annotations?.untrustedContentHint === true,
      "ak2f: toolManager annotations (under naturalLanguageProperties): readOnlyHint true, untrustedContentHint true", nl?.annotations);

    // Both interfaces on one page: each gets the tool once.
    const mc2 = fakeInterface();
    const tm2 = fakeInterface();
    runScripts({ document: { modelContext: mc2, documentElement: { lang: "nb" } }, toolManager: tm2 });
    ok(mc2.calls.length === 1 && tm2.calls.length === 1, "ak2g: with both interfaces each registers the one tool once", [mc2.calls.length, tm2.calls.length]);

    // The tool text follows the MCP description lint.
    const { descriptionPolicyViolations } = require("./mcp-description-policy.test") as typeof import("./mcp-description-policy.test");
    const v = descriptionPolicyViolations("rfb", { name: t?.name, title: t?.title ?? null, description: t?.description ?? "" });
    ok(v.length === 0, "ak2h: the tool's title and description pass the mcp-description-policy lint (rfb)", v);
    ok(/\bread-only\b/i.test(t?.description || "") && /no e-mail, phone number or address/.test(t?.description || ""),
      "ak2i: the description says the tool is read-only and returns no contact details", t?.description);

    // An empty query is an error the model can act on, without a request.
    const noFetch: string[] = [];
    const ctxE = runScripts({ document: { modelContext: fakeInterface(), documentElement: { lang: "nb" } }, fetch: (u: string) => { noFetch.push(u); return Promise.reject(new Error("x")); } });
    const tE = ctxE.document.modelContext.calls[0].tool;
    let errMsg = "";
    try { await tE.execute({ query: "  " }); } catch (e) { errMsg = (e as Error).message; }
    ok(/`query` is empty/.test(errMsg) && noFetch.length === 0, "ak2j: execute({query: ''}) rejects with a message naming `query`, no request made", errMsg);
  } catch (e) {
    ok(false, "S1: module tests threw", (e as Error).stack);
  }

  // ── S2/S4: pages, endpoint, logging, conversations (real loopback server) ──
  const prevDb = __peekDbForTesting();
  const db = new Database(":memory:");
  const prevFlag = process.env.RFB_WEBMCP_ENABLED;
  // The pages must not open the production dental/experiences files (tests/test.ts, «dental/experiences DBs»).
  const prevDental = process.env.DENTAL_DB_PATH;
  const prevExperiences = process.env.EXPERIENCES_DB_PATH;
  if (!prevDental) process.env.DENTAL_DB_PATH = ":memory:";
  if (!prevExperiences) process.env.EXPERIENCES_DB_PATH = ":memory:";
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
  try {
    __setDbForTesting(db as any);
    if (!log) console.log = () => { /* silence registry chatter */ };
    __initSchemaForTesting(db as any);
    const cfgMod = require("../config/vertical-config") as typeof import("../config/vertical-config");
    try { cfgMod.loadConfigsAtBoot({ dir: "./verticals" }); } catch { /* loaded already */ }
    es.sendEmail = async (...args: unknown[]) => { emailsSent++; return origSendEmail.apply(es, args); };
    if (typeof origSendRaw === "function") es.sendRaw = async (...args: unknown[]) => { emailsSent++; return origSendRaw.apply(es, args); };
    (conversationService as any).startConversation = (...args: unknown[]) => { conversationsStarted++; return (origStart as any).apply(conversationService, args); };

    const { marketplaceRegistry } = require("../services/marketplace-registry") as typeof import("../services/marketplace-registry");
    const { knowledgeService } = require("../services/knowledge-service") as typeof import("../services/knowledge-service");
    const mk = (name: string, city: string, pos: { lat: number; lng: number }, categories: string[], products: Array<Record<string, unknown>>, trust: number): string => {
      const slug = name.replace(/[^a-zA-Z]/g, "").toLowerCase();
      const a = (marketplaceRegistry as any).register({
        name, description: `${name} selger mat fra egen gård.`, provider: name, contactEmail: `${slug}@example.invalid`,
        url: `https://${slug}.example.invalid`, role: "producer",
        location: { ...pos, city }, categories, tags: [], skills: [{ id: "sell", name: "Selger", description: "x", tags: [] }],
      });
      db.prepare("UPDATE agents SET trust_score = ? WHERE id = ?").run(trust, a.id);
      knowledgeService.upsertKnowledge(a.id, {
        products: products as any, email: `post@${slug}.example.invalid`, phone: "91234567", address: "Gardsvegen 12, 1234 Testbygd",
      } as any);
      return a.id;
    };
    mk("Lyngbigården", "Hamar", { lat: 60.79, lng: 11.07 }, ["honey"], [{ name: "Lynghonning", category: "honey" }, { name: "Bivoks", category: "other" }], 0.6);
    mk("Søtgården", "Elverum", { lat: 60.88, lng: 11.56 }, ["honey", "vegetables"], [{ name: "Sommerhonning 500 g", category: "honey" }, { name: "Gulrøtter", category: "vegetables" }], 0.5);
    mk("Bredgården", "Gjøvik", { lat: 60.8, lng: 10.69 }, ["honey", "meat"], [{ name: "Lammekjøtt", category: "meat" }], 0.4);
    mk("Kjøttgården", "Lillehammer", { lat: 61.11, lng: 10.47 }, ["meat"], [{ name: "Spekepølse", category: "meat" }], 0.7);
    (marketplaceRegistry as any).invalidateCache?.();

    const { analyticsService } = require("../services/analytics-service") as typeof import("../services/analytics-service");
    const seoRouter = (require("./seo") as typeof import("./seo")).default as any;
    const webmcpRouter = (require("./rfb-webmcp") as typeof import("./rfb-webmcp")).default as any;
    const app = express();
    app.use(analyticsService.middleware());
    app.use((req: any, _res, next) => {
      if (req.url.startsWith("/en/") || req.url === "/en") { req.lang = "en"; req.url = req.url.slice(3) || "/"; }
      else req.lang = "no";
      next();
    });
    app.use(webmcpRouter);
    app.use(seoRouter);
    app.use((_req, res) => { res.status(404).send("not found"); });
    server = await new Promise<http.Server>((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
    const port = (server.address() as AddressInfo).port;
    const get = (path: string, host = "rettfrabonden.com") => new Promise<{ status: number; body: string; type: string }>((resolve) => {
      const req = http.request({ host: "127.0.0.1", port, path, method: "GET", headers: { "User-Agent": CHROME, Host: host, Accept: "application/json, text/html" } }, (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (c) => { body += c; });
        res.on("end", () => resolve({ status: res.statusCode || 0, body, type: String(res.headers["content-type"] || "") }));
      });
      req.on("error", () => resolve({ status: 0, body: "", type: "" }));
      req.end();
    });
    const PAGES = ["/", "/sok", "/sok?q=honning", "/en", "/en/sok", "/en/sok?q=honning"];
    // Normalise the page parts that may legitimately differ between two renders.
    const norm = (html: string) => html.replace(/\/samtale\/[0-9a-f-]{36}/g, "/samtale/X");

    // ── ak1 + ak2: each page rendered with the switch off and right after with it on ──
    // Both front pages (RFB_FORSIDE_V2_ENABLED off and on, as in prod). Without
    // v2, a bare /sok redirects to the front page, with and without the switch.
    const prevV2 = process.env.RFB_FORSIDE_V2_ENABLED;
    try {
      for (const v2 of ["0", "1"]) {
        process.env.RFB_FORSIDE_V2_ENABLED = v2;
        for (const p of PAGES) {
          delete process.env.RFB_WEBMCP_ENABLED;
          const offR = await get(p);
          process.env.RFB_WEBMCP_ENABLED = "1";
          const onR = await get(p);
          if (v2 === "0" && /\/sok$/.test(p)) {
            ok(offR.status === 302 && onR.status === 302, `ak1e: v2 off: bare ${p} redirects with and without the switch`, [offR.status, onR.status]);
            continue;
          }
          ok(offR.status === 200 && !offR.body.includes("webmcp") && !offR.body.includes("modelContext") && !offR.body.includes("toolManager"),
            `ak1a: v2=${v2}, switch off: ${p} answers 200 with no WebMCP script tag`, { status: offR.status });
          const count = onR.body.split(TAGS).length - 1;
          ok(onR.status === 200 && count === 1, `ak2k: v2=${v2}, switch on: ${p} carries the two script tags once`, { status: onR.status, count });
          const a = norm(onR.body.replace(TAGS, "")), b = norm(offR.body);
          let i = 0; while (i < a.length && a[i] === b[i]) i++;
          ok(a === b, `ak1d: v2=${v2}, ${p}: the page with the switch on is the switch-off page plus the two tags, nothing else`, { on: a.slice(i - 80, i + 120), off: b.slice(i - 80, i + 120) });
        }
      }
    } finally {
      if (prevV2 === undefined) delete process.env.RFB_FORSIDE_V2_ENABLED;
      else process.env.RFB_FORSIDE_V2_ENABLED = prevV2;
    }
    delete process.env.RFB_WEBMCP_ENABLED;
    for (const p of ["/api/webmcp/rfb/sok?q=honning", "/webmcp.js", "/rfb-webmcp-sok.js"]) {
      const r = await get(p);
      ok(r.status === 404, `ak1b: switch off: ${p} answers 404`, r.status);
    }
    process.env.RFB_WEBMCP_ENABLED = "0";
    ok((await get("/api/webmcp/rfb/sok?q=honning")).status === 404 && !(await get("/")).body.includes("webmcp"), "ak1c: RFB_WEBMCP_ENABLED=0 is off too");
    process.env.RFB_WEBMCP_ENABLED = "1";
    const js1 = await get("/webmcp.js");
    const js2 = await get("/rfb-webmcp-sok.js");
    ok(js1.status === 200 && /javascript/.test(js1.type) && js1.body.includes("naturalLanguageProperties") &&
       js2.status === 200 && js2.body.includes("search_producers"),
      "ak2l: switch on: /webmcp.js and /rfb-webmcp-sok.js are served same-origin as JavaScript", { s1: js1.status, t1: js1.type, s2: js2.status });
    const other = await get("/api/webmcp/rfb/sok?q=honning", "opplevagent.no");
    ok(other.status === 404 && (await get("/webmcp.js", "finn-tannlege.com")).status === 404,
      "ak2m: on another site's host the endpoint and the scripts answer 404", other.status);
    // Other pages carry no tag.
    const kat = await get("/kategori");
    ok(!kat.body.includes("webmcp.js"), "ak2n: a page other than the front page and /sok carries no tag", kat.status);

    // ── ak4 + ak5 + ak6 ──
    const convBefore = (db.prepare("SELECT COUNT(*) AS n FROM conversations").get() as { n: number }).n;
    const startedBefore = conversationsStarted;
    const emailsBefore = emailsSent;
    const rowsBefore = (db.prepare("SELECT COUNT(*) AS n FROM analytics_queries").get() as { n: number }).n;

    const api = await get("/api/webmcp/rfb/sok?q=honning");
    let body: any = null;
    try { body = JSON.parse(api.body); } catch { /* checked below */ }
    const names: string[] = (body?.producers || []).map((p: any) => p.name);
    await new Promise((r) => setTimeout(r, 20));
    const convAfterApi = (db.prepare("SELECT COUNT(*) AS n FROM conversations").get() as { n: number }).n;
    ok(convAfterApi === convBefore && conversationsStarted === startedBefore && emailsSent === emailsBefore,
      "ak5a: a call opens no conversation (no row, startConversation not called) and sends no e-mail",
      { convBefore, convAfterApi, started: conversationsStarted - startedBefore, emails: emailsSent - emailsBefore });

    const sokPage = await get("/sok?q=honning");
    const order = [...sokPage.body.matchAll(/<div class="pc-name" translate="no">([^<]*)<\/div>/g)].map((m) => m[1]);
    ok(api.status === 200 && names.length >= 3 && JSON.stringify(names) === JSON.stringify(order.slice(0, names.length)) && order.length === names.length,
      "ak4a: «honning»: the endpoint gives the producers of /sok?q=honning in the page's order", { names, order });
    ok(!names.includes("Kjøttgården"), "ak4b: a producer with no honey is not in the answer", names);
    const raw = api.body;
    ok(!/@/.test(raw) && !/91234567|912 34 567/.test(raw) && !/Gardsvegen|1234 Testbygd/.test(raw) && !/"(email|phone|address|contact)"/.test(raw),
      "ak4c: no e-mail address, phone number or street address in the answer", raw.slice(0, 400));
    ok((body?.producers || []).every((p: any) => typeof p.profile_path === "string" && /^\/produsent\/[a-z0-9-]+$/.test(p.profile_path)),
      "ak4d: every profile link is a same-origin /produsent/<slug> path", (body?.producers || []).map((p: any) => p.profile_path));
    const byName = new Map<string, any>((body?.producers || []).map((p: any) => [p.name, p]));
    ok(byName.get("Lyngbigården")?.category_match_only === false && byName.get("Lyngbigården")?.products?.[0] === "Lynghonning" &&
       byName.get("Bredgården")?.category_match_only === true && typeof body?.note === "string" && /category_match_only/.test(body.note),
      "ak4e: a listed honey product is a product match, a honey category without such a product is category_match_only (lokal_search's distinction), with a note",
      { lyng: byName.get("Lyngbigården"), bred: byName.get("Bredgården"), note: body?.note });
    ok(byName.get("Lyngbigården")?.place === "Hamar", "ak4f: each producer has its place", byName.get("Lyngbigården"));

    // The same through the tool itself: execute() → fetch of the endpoint on the page's origin.
    const origin = `http://127.0.0.1:${port}`;
    const pageFetch = (url: string, init: any) => new Promise<any>((resolve, reject) => {
      const u = new URL(url, origin);
      const req = http.request({ host: "127.0.0.1", port, path: u.pathname + u.search, method: "GET", headers: { ...(init?.headers || {}), "User-Agent": CHROME, Host: "rettfrabonden.com" } }, (res) => {
        let b = "";
        res.setEncoding("utf8");
        res.on("data", (c) => { b += c; });
        res.on("end", () => resolve({ ok: (res.statusCode || 0) < 400, status: res.statusCode, json: () => Promise.resolve().then(() => JSON.parse(b)) }));
      });
      req.on("error", reject);
      req.end();
    });
    const mcT = fakeInterface();
    runScripts({ document: { modelContext: mcT, documentElement: { lang: "nb" } }, fetch: pageFetch, location: { origin: "https://rettfrabonden.com" } });
    const toolAnswer = await mcT.calls[0].tool.execute({ query: "honning", limit: 2 });
    ok(JSON.stringify(toolAnswer.producers.map((p: any) => p.name)) === JSON.stringify(order.slice(0, 2)) && toolAnswer.count === 2,
      "ak4g: the tool's execute({query: 'honning', limit: 2}) gives the first two producers of /sok", toolAnswer);
    ok(toolAnswer.producers.every((p: any) => p.profile_url.startsWith("https://rettfrabonden.com/produsent/")),
      "ak4h: the tool's profile links are full URLs on the page's own origin", toolAnswer.producers.map((p: any) => p.profile_url));
    const tooMany = await get("/api/webmcp/rfb/sok?q=honning&limit=50");
    ok(JSON.parse(tooMany.body).producers.length <= 10, "ak4i: limit is at most 10");
    const empty = await get("/api/webmcp/rfb/sok?q=");
    ok(empty.status === 400 && /`query`/.test(JSON.parse(empty.body).message), "ak4j: an empty query is a 400 whose message names `query`", empty.body);

    // ak6: one 'webmcp' row per call (the /sok page's own row is 'web').
    await new Promise((r) => setTimeout(r, 20));
    const rows = db.prepare("SELECT protocol, query, vertical_id FROM analytics_queries ORDER BY id").all().slice(rowsBefore) as any[];
    const webmcpRows = rows.filter((r) => r.protocol === "webmcp");
    ok(webmcpRows.length === 3 && webmcpRows.every((r) => r.query === "honning" && r.vertical_id === "rfb") &&
       rows.filter((r) => r.protocol === "web").length === 1 && !rows.some((r) => r.protocol === "api"),
      "ak6a: each tool call is one analytics_queries row with protocol 'webmcp' and vertical_id 'rfb' (the page's search stays 'web')", rows);
    const { computeQueryStats } = require("../services/search-stats-compute") as typeof import("../services/search-stats-compute");
    const stats = computeQueryStats(db as any, 24, "rfb", Date.now());
    const webTotal = (db.prepare("SELECT COUNT(*) AS n FROM analytics_queries WHERE protocol = 'web'").get() as { n: number }).n;
    ok(stats.webmcpQueries === 3 && stats.byChannel?.api === 0 && stats.byChannel?.web === webTotal && stats.totalQueries === webTotal &&
       stats.topSearchTerms.find((t) => t.query === "honning")?.count === (db.prepare("SELECT COUNT(*) AS n FROM analytics_queries WHERE protocol = 'web' AND query = 'honning'").get() as { n: number }).n,
      "ak6b: computeQueryStats counts 'webmcp' apart (webmcpQueries), not in the api or web bucket or the total", stats);

    const convEnd = (db.prepare("SELECT COUNT(*) AS n FROM conversations").get() as { n: number }).n;
    ok(convEnd === convBefore + 1 && emailsSent === emailsBefore,
      "ak5b: over all the calls, the only new conversation is the /sok page's own (the check sees conversations), and no e-mail", { convBefore, convEnd });
  } catch (e) {
    ok(false, "S2/S4: route tests threw", (e as Error).stack);
  } finally {
    console.log = prevLog;
    if (server) await new Promise<void>((r) => server!.close(() => r()));
    es.sendEmail = origSendEmail;
    if (typeof origSendRaw === "function") es.sendRaw = origSendRaw;
    (conversationService as any).startConversation = origStart;
    if (prevFlag === undefined) delete process.env.RFB_WEBMCP_ENABLED;
    else process.env.RFB_WEBMCP_ENABLED = prevFlag;
    if (prevDental === undefined) delete process.env.DENTAL_DB_PATH;
    if (prevExperiences === undefined) delete process.env.EXPERIENCES_DB_PATH;
    __setDbForTesting(prevDb as any);
    db.close();
  }

  return { passed, failed, failures };
}

// Standalone runner: `npx tsx src/routes/rfb-webmcp.test.ts`
if (require.main === module) {
  runRfbWebMcpTests({ log: true }).then((summary) => {
    for (const f of summary.failures) console.log(f);
    console.log(`\n${summary.passed} passed, ${summary.failed} failed`);
    process.exit(summary.failed > 0 ? 1 : 0);
  });
}
