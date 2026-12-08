/**
 * rfb-fritekst-email-reveal.test.ts — dev-request
 * 2026-09-09-epost-eksponering-skjerming-mot-masseinnhosting, slice S-A6a
 * («fritekst»), rettfrabonden.com.
 *
 * A producer's free text (agents.description, agent_knowledge.about) can
 * carry an address. Where the rfb guard (or the contact-form-only flag)
 * withholds the producer's e-mail, an address in that free text is replaced
 * by «(e-post skjult)» too:
 *
 *   page     /produsent/:slug          body, <meta description>, JSON-LD
 *   card     GET /agents/:id/card       description, x-lokal.about
 *   info     GET /agents/:id/info       data.agent.description, data.knowledge.about
 *   vcard    GET /agents/:id/vcard      NOTE
 *   discover POST /discover             results[].agent.description
 *   search   GET /search                results[].agent.description
 *   agentjs  GET /agents/:id/agent.json description, x-knowledge.about
 *   a2ainfo  POST /a2a agent/info       agent.description, knowledge.about
 *   mcp      lokal_info (about), lokal_search + lokal_discover (description)
 *
 * Fixture: the made-up producers of rfb-profile-email-reveal.test.ts (own
 * in-memory main DB); producers 1 and 2 get an address (and a mailto:) in
 * description and about, producer 3 keeps plain text.
 *
 *   O  switch off: every surface carries the free text as stored, the same
 *      bytes however many reads one IP makes (limit 1), CCBot too
 *   U  switch on, under the limit: every body byte-identical to switch off
 *      (the page but for the hidden trap link; per-request timestamps aside)
 *   L  switch on, limit 0 (every e-mail withheld): no free-text address on
 *      any surface, the placeholder instead; limit 1 on the page: the
 *      producer that got its e-mail keeps its text, the next one is redacted
 *   P  plain free text of a withheld producer: unchanged
 *   C  CCBot: no free-text address on its first request
 *   R  the related-producer cards on a profile page show other producers'
 *      free text but never their e-mail: with the switch on their previews
 *      never carry an address (client-independent, no budget spent)
 *   F  contact-form-only (CONTACT_FORM_RFB on, guard off): free text
 *      redacted on the page and in /info
 *
 * Standalone: npx tsx src/routes/rfb-fritekst-email-reveal.test.ts
 * Wired into tests/test.ts via runRfbFritekstEmailRevealTests().
 */

import Database from "better-sqlite3";
import { RFB_EMAIL_FIXTURE, seedRfbEmailFixture } from "./rfb-profile-email-reveal.test";

export interface TestSummary {
  passed: number;
  failed: number;
  failures: string[];
}

interface HttpResult {
  status: number;
  text: string;
  headers: Record<string, string | string[] | undefined>;
  body: any;
}

const BROWSER = "Mozilla/5.0 (test)";
const CCBOT = "CCBot/2.0 (https://commoncrawl.org/faq/)";
const PH = "(e-post skjult)";

function jsonLdBlocks(html: string): any[] {
  return Array.from(html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)).map((m) => {
    try { return JSON.parse(m[1]!); } catch { return null; }
  });
}

export async function runRfbFritekstEmailRevealTests(opts: { log?: boolean } = {}): Promise<TestSummary> {
  const log = opts.log ?? false;
  let passed = 0;
  let failed = 0;
  const failures: string[] = [];
  const ok = (cond: boolean, label: string) => {
    if (cond) { passed++; if (log) console.log(`  ok ${label}`); }
    else { failed++; failures.push(`✗ ${label}`); if (log) console.log(`  ✗ ${label}`); }
  };
  const { EMAIL_TRAP_LINK_HTML } = require("../services/email-reveal-trap") as typeof import("../services/email-reveal-trap");
  const noTrap = (html: string) => (html.split(EMAIL_TRAP_LINK_HTML).length === 2 ? html.replace(EMAIL_TRAP_LINK_HTML, "") : `[trap link count ${html.split(EMAIL_TRAP_LINK_HTML).length - 1}]`);

  const envKeys = [
    "EMAIL_REVEAL_GUARD_RFB", "EMAIL_REVEAL_PER_IP_PER_HOUR", "EMAIL_REVEAL_AI_READER_PER_HOUR", "CONTACT_FORM_RFB",
    "OWNER_PAUSE_ENABLED", "OWNER_FEATURES_ENFORCE", "OWNER_FEATURES_ALLOWED_SUBJECTS", "PAYMENTS_ENABLED", "BASE_URL",
  ];
  const prevEnv = Object.fromEntries(envKeys.map((k) => [k, process.env[k]]));
  for (const k of envKeys) delete process.env[k];

  const initMod = require("../database/init") as typeof import("../database/init");
  const prevMainDb = initMod.__peekDbForTesting();
  const testDb = new Database(":memory:");
  testDb.pragma("journal_mode = DELETE");
  testDb.pragma("foreign_keys = OFF");
  testDb.function("random", () => 0);

  const guard = require("../services/email-reveal-guard") as typeof import("../services/email-reveal-guard");
  const freshGuard = (limit?: number) => {
    guard.__resetEmailRevealGuardForTesting({ log: () => {} });
    if (limit === undefined) delete process.env.EMAIL_REVEAL_PER_IP_PER_HOUR;
    else process.env.EMAIL_REVEAL_PER_IP_PER_HOUR = String(limit);
  };
  const clearRegistry = () => {
    const reg = (require("../services/marketplace-registry") as any).marketplaceRegistry;
    reg._agentsCache = null;
    reg._statsCache = null;
    reg._slugIdMap = null;
  };
  const { store } = require("../services/store") as typeof import("../services/store");

  let closeHttp: (() => Promise<void>) | null = null;
  const prevConsoleLog = console.log;
  if (!log) console.log = () => { /* silence registry chatter */ };

  try {
    initMod.__setDbForTesting(testDb as any);
    initMod.__initSchemaForTesting(testDb as any);
    const { loadConfigsAtBoot } = require("../config/vertical-config") as typeof import("../config/vertical-config");
    try { loadConfigsAtBoot(); } catch { /* already loaded by another suite */ }
    seedRfbEmailFixture(testDb);
    const P = RFB_EMAIL_FIXTURE.producers;
    const descOf = (n: number) => `Liten gård ved fjorden som selger grønnsaker. Bestill på bestill${n}@fritekst-gard.example i dag.`;
    const aboutOf = (n: number) => `Vi dyrker poteter og gulrøtter. Skriv til ordre${n}@fritekst-gard.example eller mailto:svar${n}@fritekst-gard.example?subject=Ordre for spørsmål.`;
    for (const n of [1, 2]) {
      testDb.prepare("UPDATE agents SET description = ? WHERE id = ?").run(descOf(n), P[n - 1]!.id);
      testDb.prepare("UPDATE agent_knowledge SET about = ? WHERE agent_id = ?").run(aboutOf(n), P[n - 1]!.id);
    }
    const now = "2026-10-01T00:00:00.000Z";
    for (const p of P) {
      store.addProducer({
        id: p.id, name: p.name, description: "", type: "farm", location: { lat: 60.63, lng: 6.42, city: "Voss" },
        openingHours: [], tags: [], certifications: [], deliveryOptions: ["pickup"], trustScore: 0.5, totalTransactions: 0,
        availabilityAccuracy: 0.5, registeredAt: now, lastActiveAt: now, isActive: true,
      } as any);
    }
    clearRegistry();
    /** Any free-text address of producers 1 and 2 (not their stored e-mail, which the guard suites cover). */
    const freeLeak = (text: string) => /(bestill|ordre|svar)[12]@fritekst-gard/.test(text) || /(bestill|ordre|svar)[12]%40fritekst-gard/.test(text);
    const { slugify } = require("../utils/slug") as typeof import("../utils/slug");
    /** A page without the related-producer previews (other producers' free text, redacted whenever the switch is on — R below). */
    const RP_RE = /<p class="rp-preview"[^>]*>[^<]*<\/p>/g;
    const withoutPreviews = (html: string) => html.replace(RP_RE, "<p class=\"rp-preview\">…</p>");
    const previews = (html: string) => html.match(RP_RE) ?? [];

    // ── HTTP app: REST, A2A, profile page and MCP on one server ─────────
    const express = require("express") as typeof import("express");
    const http = require("http") as typeof import("http");
    const mcp = require("./mcp") as typeof import("./mcp");
    const marketplaceRoutes = (require("./marketplace") as any).default;
    const { cartRouter } = require("./marketplace-cart") as any;
    const a2aRoutes = (require("./a2a") as any).default;
    const seoRoutes = (require("./seo") as any).default;
    const { langMiddleware } = require("../i18n/middleware") as any;
    const app = express();
    app.set("trust proxy", true);
    app.use(express.json());
    app.use("/mcp", mcp.default as any);
    app.use(langMiddleware);
    app.use("/api/marketplace", marketplaceRoutes);
    app.use("/api/marketplace", cartRouter);
    app.use("/", a2aRoutes);
    app.use("/", seoRoutes);
    const httpServer = http.createServer(app);
    await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
    closeHttp = () => new Promise<void>((resolve) => { httpServer.closeAllConnections?.(); httpServer.close(() => resolve()); });
    const port = (httpServer.address() as import("net").AddressInfo).port;
    const request = (method: "GET" | "POST", path: string, ip: string, headers: Record<string, string> = {}, body?: unknown): Promise<HttpResult> =>
      new Promise((resolve, reject) => {
        const payload = body === undefined ? undefined : JSON.stringify(body);
        const r = http.request({
          host: "127.0.0.1", port, path, method,
          headers: {
            "x-forwarded-for": ip, "user-agent": BROWSER, accept: "application/json",
            ...(payload ? { "content-type": "application/json", "content-length": Buffer.byteLength(payload) } : {}),
            ...headers,
          },
        }, (res) => {
          let text = "";
          res.setEncoding("utf8");
          res.on("data", (c) => { text += c; });
          res.on("end", () => {
            let parsed: any = null;
            if (String(res.headers["content-type"] || "").includes("text/event-stream")) {
              const line = text.split("\n").map((l) => l.trim()).filter((l) => l.startsWith("data:")).pop();
              try { parsed = line ? JSON.parse(line.slice("data:".length).trim()) : null; } catch { /* not JSON */ }
            } else {
              try { parsed = JSON.parse(text); } catch { /* not JSON */ }
            }
            resolve({ status: res.statusCode ?? 0, text, headers: res.headers, body: parsed });
          });
        });
        r.on("error", reject);
        if (payload) r.write(payload);
        r.end();
      });

    const accept = { accept: "application/json, text/event-stream" };
    const init = await request("POST", "/mcp", "198.18.0.1", accept, {
      jsonrpc: "2.0", id: 1, method: "initialize",
      params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "rfb-fritekst-test", version: "0.0.0" } },
    });
    const sid = String(init.headers["mcp-session-id"] ?? "");
    ok(init.status === 200 && sid !== "", `setup: MCP initialize over HTTP (status ${init.status})`);
    await request("POST", "/mcp", "198.18.0.1", { ...accept, "mcp-session-id": sid }, { jsonrpc: "2.0", method: "notifications/initialized" });
    let rpcId = 10;
    const callTool = async (name: string, args: unknown, ip: string, headers: Record<string, string> = {}): Promise<string> => {
      const r = await request("POST", "/mcp", ip, { ...accept, "mcp-session-id": sid, ...headers },
        { jsonrpc: "2.0", id: rpcId++, method: "tools/call", params: { name, arguments: args } });
      return String(r.body?.result?.content?.[0]?.text ?? `no tool text: ${r.status} ${r.text.slice(0, 200)}`);
    };

    /** A body without per-request values (vCard REV, A2A timestamps). */
    const stable = (text: string) => text.replace(/^REV:.*$/m, "REV:…").replace(/"timestamp":"[^"]*"/g, '"timestamp":"…"');
    // Surface readers: (producer index, ip, ua) → stable text.
    type Read = (i: number, ip: string, ua?: string) => Promise<string>;
    const pageOf: Read = async (i, ip, ua = BROWSER) => (await request("GET", `/produsent/${slugify(P[i]!.name)}`, ip, { "user-agent": ua, accept: "text/html" })).text;
    const SINGLE: Array<[string, Read]> = [
      ["card", async (i, ip, ua = BROWSER) => (await request("GET", `/api/marketplace/agents/${P[i]!.id}/card`, ip, { "user-agent": ua })).text],
      ["info", async (i, ip, ua = BROWSER) => (await request("GET", `/api/marketplace/agents/${P[i]!.id}/info`, ip, { "user-agent": ua })).text],
      ["vcard", async (i, ip, ua = BROWSER) => stable((await request("GET", `/api/marketplace/agents/${P[i]!.id}/vcard`, ip, { "user-agent": ua })).text)],
      ["agent.json", async (i, ip, ua = BROWSER) => (await request("GET", `/agents/${P[i]!.id}/agent.json`, ip, { "user-agent": ua })).text],
      ["a2a agent/info", async (i, ip, ua = BROWSER) => stable((await request("POST", "/a2a", ip, { "user-agent": ua }, { jsonrpc: "2.0", method: "agent/info", params: { agentId: P[i]!.id }, id: `info-${i}` })).text)],
      ["mcp lokal_info", async (i, ip, ua = BROWSER) => callTool("lokal_info", { agentId: P[i]!.id }, ip, { "user-agent": ua })],
    ];
    const LISTS: Array<[string, (ip: string, ua?: string) => Promise<string>]> = [
      ["discover", async (ip, ua = BROWSER) => (await request("POST", "/api/marketplace/discover", ip, { "user-agent": ua }, { categories: ["vegetables"] })).text],
      ["search", async (ip, ua = BROWSER) => (await request("GET", "/api/marketplace/search?q=" + encodeURIComponent("grønnsaker") + "&lat=60.63&lng=6.42", ip, { "user-agent": ua })).text],
      ["mcp lokal_discover", (ip, ua = BROWSER) => callTool("lokal_discover", { categories: ["vegetables"], lat: 60.63, lng: 6.42, maxDistanceKm: 30, limit: 50 }, ip, { "user-agent": ua })],
      ["mcp lokal_search", (ip, ua = BROWSER) => callTool("lokal_search", { query: "grønnsaker Voss", limit: 50 }, ip, { "user-agent": ua })],
    ];

    // ── O: switch off ─────────────────────────────────────────────────────
    freshGuard(1);
    const offPage: string[] = [];
    const offSingle = new Map<string, string[]>();
    const offList = new Map<string, string>();
    for (const i of [0, 1, 2]) offPage.push(await pageOf(i, "203.0.113.10"));
    ok(offPage[0]!.includes("bestill1@fritekst-gard.example") && offPage[0]!.includes("ordre1@fritekst-gard.example"), "O1: switch off -> the page carries description and about as stored");
    ok(jsonLdBlocks(offPage[0]!).some((b) => typeof b?.description === "string" && b.description.includes("bestill1@fritekst-gard.example")), "O2: switch off -> JSON-LD description as stored");
    ok(!offPage.some((t) => t.includes(PH)), "O3: switch off -> no placeholder on any page");
    for (const [name, read] of SINGLE) {
      const texts: string[] = [];
      for (const i of [0, 1, 2]) texts.push(await read(i, "203.0.113.10"));
      offSingle.set(name, texts);
      ok(freeLeak(texts[0]!) && !texts.some((t) => t.includes(PH)), `O4: switch off -> ${name} carries the free text as stored`);
    }
    for (const [name, read] of LISTS) {
      const t = await read("203.0.113.10");
      offList.set(name, t);
      ok(/bestill[12]@fritekst-gard/.test(t) && !t.includes(PH), `O5: switch off -> ${name} carries the descriptions as stored`);
    }
    {
      let same = true;
      for (let round = 0; round < 3; round++) {
        for (const i of [0, 1, 2]) same = same && (await pageOf(i, "203.0.113.10")) === offPage[i];
        for (const [name, read] of SINGLE) for (const i of [0, 1, 2]) same = same && (await read(i, "203.0.113.10")) === offSingle.get(name)![i];
        for (const [name, read] of LISTS) same = same && (await read("203.0.113.10")) === offList.get(name);
      }
      ok(same, "O6: switch off, limit 1 -> 3 more rounds over every surface from one IP are byte-identical");
      ok((await pageOf(0, "203.0.113.11", CCBOT)) === offPage[0], "O7: switch off -> CCBot gets the same page");
    }

    process.env.EMAIL_REVEAL_GUARD_RFB = "on";

    // ── U: under the limit ────────────────────────────────────────────────
    freshGuard();
    for (const i of [0, 1, 2]) {
      const t = await pageOf(i, "203.0.113.20");
      ok(withoutPreviews(noTrap(t)) === withoutPreviews(offPage[i]!), `U1: under the limit -> page ${i + 1} byte-identical to switch off but for the trap link and the related previews`);
      if (i === 2) {
        ok(previews(offPage[2]!).some((p) => /bestill[12]@/.test(p)), "R1: switch off -> producer 3's related previews carry the other producers' text as stored");
        ok(previews(t).length === previews(offPage[2]!).length && previews(t).every((p) => !p.includes("@")) && previews(t).some((p) => p.includes(PH)), "R2: switch on -> the related previews never carry an address (other producers' e-mail is never shown there)");
      }
    }
    for (const [name, read] of SINGLE) {
      let same = true;
      for (const i of [0, 1, 2]) same = same && (await read(i, "203.0.113.21")) === offSingle.get(name)![i];
      ok(same, `U2: under the limit -> ${name} byte-identical to switch off`);
    }
    for (const [name, read] of LISTS) ok((await read("203.0.113.22")) === offList.get(name), `U3: under the limit -> ${name} byte-identical to switch off`);

    // ── L: every e-mail withheld (limit 0) ────────────────────────────────
    freshGuard(0);
    for (const i of [0, 1]) {
      const t = await pageOf(i, "203.0.113.30");
      ok(!freeLeak(t) && withoutPreviews(t).includes(PH), `L1: limit 0 -> page ${i + 1}: no free-text address, the placeholder instead`);
      const meta = /<meta name="description" content="([^"]*)">/.exec(t)?.[1] ?? "";
      ok(!meta.includes("@"), `L2: limit 0 -> page ${i + 1} meta description has no address`);
      ok(jsonLdBlocks(t).every((b) => !JSON.stringify(b ?? {}).match(/(bestill|ordre|svar)[12]@/)), `L3: limit 0 -> page ${i + 1} JSON-LD has no free-text address`);
    }
    ok(!withoutPreviews(await pageOf(2, "203.0.113.30")).includes(PH), "P1: limit 0 -> producer 3 (plain text) gets no placeholder outside the related previews");
    for (const [name, read] of SINGLE) {
      const t = await read(0, "203.0.113.31");
      ok(!freeLeak(t) && t.includes(PH), `L4: limit 0 -> ${name}: no free-text address, the placeholder instead`);
      ok(!(await read(2, "203.0.113.31")).includes(PH), `P2: limit 0 -> ${name} of producer 3 (plain text) has no placeholder`);
    }
    {
      const want = JSON.parse(offSingle.get("info")![0]!);
      want.data.knowledge.email = null;
      want.data.knowledge.about = aboutOf(1).replace("mailto:svar1@fritekst-gard.example?subject=Ordre", PH).replace("ordre1@fritekst-gard.example", PH);
      want.data.knowledge.description = descOf(1).replace("bestill1@fritekst-gard.example", PH);
      if (typeof want.data.agent?.description === "string") want.data.agent.description = descOf(1).replace("bestill1@fritekst-gard.example", PH);
      ok(JSON.stringify(JSON.parse(await SINGLE[1]![1](0, "203.0.113.32"))) === JSON.stringify(want), "L5: limit 0 -> /info is the switch-off answer with email null and the free text redacted, nothing else");
    }
    for (const [name, read] of LISTS) {
      const t = await read("203.0.113.33");
      ok(!freeLeak(t) && t.includes(PH), `L6: limit 0 -> ${name}: no free-text address, the placeholder instead`);
    }

    // ── L (limit 1, page): the one that got its e-mail keeps its text ─────
    freshGuard(1);
    {
      const ip = "203.0.113.34";
      ok(withoutPreviews(noTrap(await pageOf(0, ip))) === withoutPreviews(offPage[0]!), "L7: limit 1 -> producer 1's page unchanged but for the related previews (its e-mail shown)");
      const t = await pageOf(1, ip);
      ok(!freeLeak(t) && withoutPreviews(t).includes(PH), "L8: limit 1 -> producer 2's page redacted");
    }

    // ── C: CCBot ──────────────────────────────────────────────────────────
    freshGuard();
    {
      const t = await pageOf(0, "203.0.113.40", CCBOT);
      ok(!freeLeak(t) && t.includes(PH), "C1: CCBot, first request -> no free-text address on the page");
      const c = await SINGLE[0]![1](1, "203.0.113.41", CCBOT);
      ok(!freeLeak(c) && c.includes(PH), "C2: CCBot -> no free-text address on the card");
    }

    // ── F: contact-form-only, guard off ───────────────────────────────────
    delete process.env.EMAIL_REVEAL_GUARD_RFB;
    process.env.CONTACT_FORM_RFB = "on";
    freshGuard();
    testDb.prepare("UPDATE agents SET contact_form_only = 1 WHERE id = ?").run(P[0]!.id);
    clearRegistry();
    {
      const t = await pageOf(0, "203.0.113.50");
      ok(!/(bestill|ordre|svar)1@/.test(t) && withoutPreviews(t).includes(PH), "F1: contact-form-only -> no free-text address of its own on the page");
      const info = await SINGLE[1]![1](0, "203.0.113.50");
      ok(!freeLeak(info) && info.includes(PH), "F2: contact-form-only -> no free-text address in /info");
      ok((await pageOf(1, "203.0.113.50")) === offPage[1], "F3: an unflagged producer, guard off -> page byte-identical to switch off");
    }
    testDb.prepare("UPDATE agents SET contact_form_only = 0 WHERE id = ?").run(P[0]!.id);
  } catch (err: any) {
    failed++;
    failures.push("rfb fritekst email reveal: unexpected error: " + String(err?.stack || err?.message || err));
  } finally {
    console.log = prevConsoleLog;
    if (closeHttp) await closeHttp();
    guard.__resetEmailRevealGuardForTesting();
    for (const k of envKeys) {
      if (prevEnv[k] === undefined) delete process.env[k];
      else process.env[k] = prevEnv[k];
    }
    for (const p of RFB_EMAIL_FIXTURE.producers) {
      try { (store as any).producers?.delete?.(p.id); } catch { /* best effort */ }
    }
    clearRegistry();
    if (prevMainDb) initMod.__setDbForTesting(prevMainDb as any);
    testDb.close();
  }

  return { passed, failed, failures };
}

if (require.main === module) {
  runRfbFritekstEmailRevealTests({ log: process.argv.includes("--verbose") }).then((summary) => {
    console.log(`\n${summary.passed} passed, ${summary.failed} failed`);
    for (const f of summary.failures) console.log(f);
    process.exit(summary.failed > 0 ? 1 : 0);
  });
}
