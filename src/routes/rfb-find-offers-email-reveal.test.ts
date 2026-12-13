/**
 * rfb-find-offers-email-reveal.test.ts — dev-request
 * 2026-09-09-epost-eksponering-skjerming-mot-masseinnhosting, S-A5b: the
 * producer e-mail in the two offer lists follows the per-IP limit of
 * services/email-reveal-guard.ts on the rfb counter (switch
 * EMAIL_REVEAL_GUARD_RFB, default off), as S-A5 did for the other RFB MCP
 * answers and the REST lists.
 *
 * Surfaces:
 *   mcp   lokal_find_offers                     results[].offers[].producer.email
 *   rest  GET /api/marketplace/catalog/offers   offers[].producer.email
 *
 * Fixture: the made-up producers of rfb-api-email-reveal.test.ts (own
 * in-memory main DB); six with an e-mail and one without get a verified
 * knowledge row and a product «Poteter» (all at Voss). MCP over HTTP on the
 * real /mcp router and the catalog router on one server, trust proxy so
 * X-Forwarded-For picks the test IP.
 *
 *   O  switch off (unset and "off", limit 1, one IP): both answers
 *      byte-identical to the code path before S-A5b (findOffers +
 *      withStockNotes for MCP; res.json(findOffers(...)) for REST), every
 *      e-mail present, no Cache-Control: private, nothing logged
 *   U  switch on, under the limit: byte-identical to switch off
 *   L  switch on, over the limit: the first N producers with an e-mail (in
 *      the order shown) keep it, the rest have email null; the rest of the
 *      answer is the switch-off answer; a repeat view is free
 *   I  another IP has its own allowance
 *   M  a producer listed under two items counts once per answer
 *   N  a producer without an e-mail spends no budget
 *   S  one rfb counter: REST spends the budget MCP then sees, and back
 *   D  S-D2 (CONTACT_FORM_RFB): a contact-form-only producer is null on
 *      both surfaces and spends no budget
 *   H  helpers: category matches count after offers; nothing withheld →
 *      the same object
 *
 * Standalone: npx tsx src/routes/rfb-find-offers-email-reveal.test.ts
 * Wired into tests/test.ts via runRfbFindOffersEmailRevealTests().
 */

import Database from "better-sqlite3";
import { seedRfbApiEmailFixture, type HttpResult } from "./rfb-api-email-reveal.test";

export interface TestSummary {
  passed: number;
  failed: number;
  failures: string[];
}

const BROWSER = "Mozilla/5.0 (test)";

export async function runRfbFindOffersEmailRevealTests(opts: { log?: boolean } = {}): Promise<TestSummary> {
  const log = opts.log ?? false;
  let passed = 0;
  let failed = 0;
  const failures: string[] = [];
  const ok = (cond: boolean, label: string) => {
    if (cond) { passed++; if (log) console.log(`  ok ${label}`); }
    else { failed++; failures.push(`✗ ${label}`); if (log) console.log(`  ✗ ${label}`); }
  };
  const eq = (actual: unknown, expected: unknown, label: string) =>
    ok(JSON.stringify(actual) === JSON.stringify(expected), `${label} (expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)})`);

  const envKeys = [
    "EMAIL_REVEAL_GUARD_RFB", "EMAIL_REVEAL_PER_IP_PER_HOUR", "EMAIL_REVEAL_AI_READER_PER_HOUR", "CONTACT_FORM_RFB",
    "OWNER_PAUSE_ENABLED", "OWNER_FEATURES_ENFORCE", "OWNER_FEATURES_ALLOWED_SUBJECTS", "PAYMENTS_ENABLED",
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
  const logLines: string[] = [];
  const freshGuard = (limit?: number) => {
    guard.__resetEmailRevealGuardForTesting({ log: (l) => logLines.push(l) });
    if (limit === undefined) delete process.env.EMAIL_REVEAL_PER_IP_PER_HOUR;
    else process.env.EMAIL_REVEAL_PER_IP_PER_HOUR = String(limit);
  };
  const switchOn = () => { process.env.EMAIL_REVEAL_GUARD_RFB = "on"; };
  const switchOff = (v?: string) => { if (v === undefined) delete process.env.EMAIL_REVEAL_GUARD_RFB; else process.env.EMAIL_REVEAL_GUARD_RFB = v; };
  const clearRegistry = () => {
    const reg = (require("../services/marketplace-registry") as any).marketplaceRegistry;
    reg._agentsCache = null;
    reg._statsCache = null;
    reg._slugIdMap = null;
  };

  let closeHttp: (() => Promise<void>) | null = null;
  const prevConsoleLog = console.log;
  if (!log) console.log = () => { /* silence registry chatter */ };

  try {
    initMod.__setDbForTesting(testDb as any);
    initMod.__initSchemaForTesting(testDb as any);
    const { loadConfigsAtBoot } = require("../config/vertical-config") as typeof import("../config/vertical-config");
    try { loadConfigsAtBoot(); } catch { /* already loaded by another suite */ }
    const fixture = seedRfbApiEmailFixture(testDb);
    const { RFB_EMAIL_FIXTURE } = require("./rfb-profile-email-reveal.test") as typeof import("./rfb-profile-email-reveal.test");
    const NOEMAIL = RFB_EMAIL_FIXTURE.noEmail;
    const OFFERED = fixture.slice(0, 6);
    // Poteter for six producers with an e-mail and the one without; Honning for the first two only (M).
    for (const id of [...OFFERED.map((p) => p.id), NOEMAIL.id]) {
      testDb.prepare("UPDATE agent_knowledge SET verification_status = 'verified' WHERE agent_id = ?").run(id);
      testDb.prepare("INSERT INTO products (id, agent_id, name, name_norm, price_nok, unit, availability) VALUES (?, ?, 'Poteter', 'poteter', 30, 'kg', 'in_stock')").run(`s5b-pot-${id}`, id);
    }
    for (const p of OFFERED.slice(0, 2)) {
      testDb.prepare("INSERT INTO products (id, agent_id, name, name_norm, price_nok, unit, availability) VALUES (?, ?, 'Honning', 'honning', 120, 'stk', 'in_stock')").run(`s5b-hon-${p.id}`, p.id);
    }
    clearRegistry();

    // ── HTTP app: MCP and the catalog router on one server ──────────────
    const express = require("express") as typeof import("express");
    const http = require("http") as typeof import("http");
    const mcp = require("./mcp") as typeof import("./mcp");
    const { catalogRouter } = require("./marketplace-catalog") as typeof import("./marketplace-catalog");
    const offersSvc = require("../services/catalog-offers") as typeof import("../services/catalog-offers");
    const app = express();
    app.set("trust proxy", true);
    app.use(express.json());
    app.use("/mcp", mcp.default as any);
    app.use("/api/marketplace/catalog", catalogRouter);
    const httpServer = http.createServer(app);
    await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
    closeHttp = () => new Promise<void>((resolve) => { httpServer.closeAllConnections?.(); httpServer.close(() => resolve()); });
    const port = (httpServer.address() as import("net").AddressInfo).port;
    const request = (method: "GET" | "POST", path: string, ip: string, headers: Record<string, string> = {}, body?: unknown): Promise<HttpResult & { body: any }> =>
      new Promise((resolve, reject) => {
        const payload = body === undefined ? undefined : JSON.stringify(body);
        const r = http.request({
          host: "127.0.0.1", port, path, method,
          headers: {
            "x-forwarded-for": ip, "user-agent": BROWSER,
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
      params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "rfb-find-offers-email-reveal-test", version: "0.0.0" } },
    });
    const sid = String(init.headers["mcp-session-id"] ?? "");
    ok(init.status === 200 && sid !== "", `setup: MCP initialize over HTTP (status ${init.status})`);
    await request("POST", "/mcp", "198.18.0.1", { ...accept, "mcp-session-id": sid }, { jsonrpc: "2.0", method: "notifications/initialized" });
    let rpcId = 10;
    const MCP_ARGS = { items: ["poteter"], lat: 60.63, lng: 6.42 };
    const MCP_ARGS_2 = { items: ["honning", "poteter"], lat: 60.63, lng: 6.42 };
    const findOffersMcp = async (ip: string, args: unknown = MCP_ARGS): Promise<string> => {
      const r = await request("POST", "/mcp", ip, { ...accept, "mcp-session-id": sid }, {
        jsonrpc: "2.0", id: rpcId++, method: "tools/call", params: { name: "lokal_find_offers", arguments: args },
      });
      return String(r.body?.result?.content?.[0]?.text ?? `no tool text: ${r.status} ${r.text.slice(0, 200)}`);
    };
    const REST_PATH = "/api/marketplace/catalog/offers?q=poteter&lat=60.63&lng=6.42";
    const findOffersRest = (ip: string) => request("GET", REST_PATH, ip, { accept: "application/json" });

    // The answers as the code before S-A5b built them (findOffers, then withStockNotes for MCP).
    const findOffersParams = (q: string, audience?: "ai") => ({
      q, lat: 60.63, lng: 6.42,
      radiusKm: offersSvc.resolveOffersRadiusKm(undefined),
      limit: offersSvc.resolveOffersLimit(undefined),
      ...(audience ? { audience } : {}),
    });
    const baselineMcp = async (items: string[]) => {
      const results = [];
      for (const q of items) results.push(await offersSvc.findOffers(findOffersParams(q, "ai")));
      const text = JSON.stringify(results.map((r) => mcp.withStockNotes(r)), null, 2);
      // The transport boundary tags the profile links for AI (tagMcpToolResults; a browser UA, no named assistant).
      const { tagAiProfileLinks } = require("../utils/url-utm") as typeof import("../utils/url-utm");
      return tagAiProfileLinks({ content: [{ type: "text", text }] }, undefined, "mcp").content[0]!.text;
    };
    const baselineRest = async () => JSON.stringify(await offersSvc.findOffers(findOffersParams("poteter")));

    const mcpEmails = (text: string): Array<string | null> => {
      try { return (JSON.parse(text) as any[]).flatMap((r) => r.offers.map((o: any) => o.producer.email)); }
      catch { return [`unparsable: ${text.slice(0, 120)}`]; }
    };
    const restEmails = (r: { body: any }) => ((r.body?.offers ?? []) as any[]).map((o) => o.producer.email);
    /** `text` (an answer as JSON) with producer.email null after the first `keep` producers with an e-mail. */
    const withheldAfter = (json: any, keep: number): any => {
      const seen: string[] = [];
      const visit = (r: any) => {
        for (const o of [...(r.offers ?? []), ...(r.category_matches ?? [])]) {
          if (!o.producer?.email) continue;
          if (!seen.includes(o.producer.agent_id)) seen.push(o.producer.agent_id);
          if (seen.indexOf(o.producer.agent_id) >= keep) o.producer.email = null;
        }
      };
      const copy = JSON.parse(JSON.stringify(json));
      if (Array.isArray(copy)) copy.forEach(visit); else visit(copy);
      return copy;
    };

    // ── O: switch off ─────────────────────────────────────────────────────
    const offMcp = await baselineMcp(MCP_ARGS.items);
    const offMcp2 = await baselineMcp(MCP_ARGS_2.items);
    const offRest = await baselineRest();
    const offRestJson = JSON.parse(offRest);
    const withEmail = (offRestJson.offers as any[]).filter((o) => !!o.producer.email);
    // Nearest first, all at Voss: four producers with an e-mail and the one without (in fourth place).
    ok(withEmail.length === 4 && offRestJson.offers.length === 5 && offRestJson.offers.some((o: any) => o.producer.agent_id === NOEMAIL.id),
      `setup: REST lists four producers with an e-mail and the one without (${withEmail.length} of ${offRestJson.offers.length})`);
    ok((JSON.parse(offMcp) as any[])[0].offers.length === 5, "setup: lokal_find_offers lists five offers for «poteter»");
    for (const off of [undefined, "off"]) {
      switchOff(off);
      freshGuard(1);
      const tag = off ?? "unset";
      const ip = off === undefined ? "203.0.113.10" : "203.0.113.11";
      let same = true;
      for (let i = 0; i < 3; i++) if (await findOffersMcp(ip) !== offMcp) same = false;
      ok(same, `O1 (${tag}): limit 1, three lokal_find_offers calls from one IP -> each byte-identical to the pre-S-A5b answer`);
      eq(await findOffersMcp(ip, MCP_ARGS_2), offMcp2, `O2 (${tag}): two items -> byte-identical to the pre-S-A5b answer`);
      eq(mcpEmails(offMcp).filter((e) => e !== null).length, 4, `O3 (${tag}): ... and each of the four listed producers with an e-mail has it`);
      let restSame = true;
      let cacheHeader: unknown = undefined;
      for (let i = 0; i < 3; i++) {
        const r = await findOffersRest(ip);
        if (r.status !== 200 || r.text !== offRest) restSame = false;
        cacheHeader = r.headers["cache-control"];
      }
      ok(restSame, `O4 (${tag}): limit 1, three GET /catalog/offers from one IP -> each byte-identical to res.json(findOffers(...))`);
      ok(cacheHeader !== "private", `O5 (${tag}): no Cache-Control: private with the switch off (${String(cacheHeader)})`);
    }
    eq(logLines, [], "O6: switch off -> the guard logs nothing");

    // ── U: switch on, under the limit ─────────────────────────────────────
    switchOn();
    freshGuard(30);
    eq(await findOffersMcp("203.0.113.20"), offMcp, "U1: switch on, limit 30 -> lokal_find_offers byte-identical to switch off");
    const u2 = await findOffersRest("203.0.113.20");
    eq(u2.text, offRest, "U2: switch on, limit 30 -> GET /catalog/offers byte-identical to switch off");
    eq(u2.headers["cache-control"], "private", "U3: ... with Cache-Control: private (the answer depends on the client)");

    // ── L: switch on, over the limit ──────────────────────────────────────
    freshGuard(2);
    {
      const ip = "203.0.113.30";
      const t = await findOffersMcp(ip);
      eq(JSON.parse(t), withheldAfter(JSON.parse(offMcp), 2), "L1: limit 2 -> lokal_find_offers keeps the first two producers' e-mail, the rest null, nothing else changed");
      const emails = mcpEmails(t);
      eq([emails.filter((e) => e !== null).length, emails.filter((e) => e === null).length], [2, 3], "L2: ... two shown, two withheld, plus the producer without one");
      eq(await findOffersMcp(ip), t, "L3: a repeat lokal_find_offers from the same IP -> the same answer (repeat view free)");
      const r = await findOffersRest(ip);
      eq(r.body, withheldAfter(offRestJson, 2), "L4: GET /catalog/offers from the same IP -> the same two keep their e-mail, the rest null");
      ok(!logLines.some((l) => /@/.test(l) || /203\.0\.113/.test(l)), "L5: the guard's log lines carry no e-mail address and no IP");
    }
    freshGuard(2);
    {
      const ip = "203.0.113.31";
      const r = await findOffersRest(ip);
      eq(r.body, withheldAfter(offRestJson, 2), "L6: limit 2, fresh IP -> GET /catalog/offers keeps two e-mails, the rest null, nothing else changed");
      eq(r.headers["cache-control"], "private", "L7: ... Cache-Control: private");
    }

    // ── I: another IP has its own allowance ───────────────────────────────
    freshGuard(1);
    {
      const a = mcpEmails(await findOffersMcp("203.0.113.40"));
      const b = mcpEmails(await findOffersMcp("203.0.113.41"));
      eq([a.filter((e) => e !== null).length, b.filter((e) => e !== null).length], [1, 1], "I1: limit 1 -> each of two IPs gets one e-mail from lokal_find_offers");
      const c = restEmails(await findOffersRest("203.0.113.42"));
      eq(c.filter((e) => e !== null).length, 1, "I2: ... and a third IP one from GET /catalog/offers");
    }

    // ── M: a producer under two items counts once ─────────────────────────
    freshGuard(2);
    {
      const t = await findOffersMcp("203.0.113.50", MCP_ARGS_2);
      // honning lists OFFERED[0..1]; poteter lists them again first-ish: limit 2 is spent on the two honning producers only.
      eq(JSON.parse(t), withheldAfter(JSON.parse(offMcp2), 2), "M1: two items, limit 2 -> the honning producers keep their e-mail under poteter too (counted once per answer)");
      const kept = new Set(mcpEmails(t).filter((e) => e !== null));
      eq([...kept].sort(), OFFERED.slice(0, 2).map((p) => p.email).sort(), "M2: ... exactly those two addresses shown");
    }

    // ── N: no e-mail spends no budget ─────────────────────────────────────
    {
      const ids = offersSvc.offerProducerIdsWithEmail(JSON.parse(offMcp));
      ok(!ids.includes(NOEMAIL.id), "N1: a producer without an e-mail is not among the counted ids");
      eq(ids.length, new Set(ids).size, "N2: ... and each counted id is unique");
    }

    // ── S: one rfb counter for REST and MCP ───────────────────────────────
    freshGuard(2);
    {
      const ip = "203.0.113.60";
      await findOffersRest(ip); // spends the budget on the first two
      const t = await findOffersMcp(ip);
      eq(JSON.parse(t), withheldAfter(JSON.parse(offMcp), 2), "S1: REST spent the budget -> lokal_find_offers from the same IP shows only those two (repeat view)");
      freshGuard(1);
      const ip2 = "203.0.113.61";
      const m = mcpEmails(await findOffersMcp(ip2));
      const r = restEmails(await findOffersRest(ip2));
      eq([m.filter((e) => e !== null), r.filter((e) => e !== null)], [[m.find((e) => e !== null)], [m.find((e) => e !== null)]], "S2: MCP spent the one e-mail -> REST from the same IP shows that same one only");
    }

    // ── D: S-D2 contact-form-only ─────────────────────────────────────────
    {
      const flagged = (offRestJson.offers as any[]).find((o) => !!o.producer.email).producer.agent_id as string;
      testDb.prepare("UPDATE agents SET contact_form_only = 1 WHERE id = ?").run(flagged);
      process.env.CONTACT_FORM_RFB = "on";
      freshGuard(2);
      const ip = "203.0.113.70";
      const t = JSON.parse(await findOffersMcp(ip)) as any[];
      const rows = t[0].offers as any[];
      eq(rows.find((o) => o.producer.agent_id === flagged)?.producer.email, null, "D1: CONTACT_FORM_RFB on, flagged -> lokal_find_offers email null");
      eq(rows.filter((o) => o.producer.agent_id !== flagged && o.producer.email !== null).length, 2, "D2: ... and the flagged producer spent no budget (limit 2: two others still shown)");
      const r = await findOffersRest("203.0.113.71");
      const restRows = r.body.offers as any[];
      eq(restRows.find((o) => o.producer.agent_id === flagged)?.producer.email, null, "D3: GET /catalog/offers: flagged -> email null");
      eq(restRows.filter((o) => o.producer.agent_id !== flagged && o.producer.email !== null).length, 2, "D4: ... two others shown (limit 2)");
      switchOff();
      const r2 = await findOffersRest("203.0.113.72");
      const expected = JSON.parse(offRest);
      for (const o of expected.offers) if (o.producer.agent_id === flagged) o.producer.email = null;
      eq(r2.body, expected, "D5: guard off, CONTACT_FORM_RFB on -> REST as S-D2 had it (only the flagged producer null)");
      delete process.env.CONTACT_FORM_RFB;
      testDb.prepare("UPDATE agents SET contact_form_only = 0 WHERE id = ?").run(flagged);
    }

    // ── H: helpers ────────────────────────────────────────────────────────
    {
      const prod = (id: string, email: string | null) => ({ agent_id: id, name: id, city: null, distance_km: null, verifisert_av_eier: false, can_order: false, salgskanaler: [], delivery_text: null, phone: null, email, profile_url: "", vcard_url: "" });
      const offer = (id: string, email: string | null) => ({ product_id: null, product_name: "x", price_nok: null, unit: null, availability: "in_stock", producer: prod(id, email) });
      const cm = (id: string, email: string | null) => ({ match: "category" as const, category: "c", orderable: false as const, note: "n", producer: prod(id, email) });
      const r1 = { term: "a", offers: [offer("p1", "a@x.example"), offer("p2", null)], category_matches: [cm("p3", "c@x.example"), cm("p1", "a@x.example")] };
      const r2 = { term: "b", offers: [offer("p4", "d@x.example"), offer("p3", "c@x.example")] };
      eq(offersSvc.offerProducerIdsWithEmail([r1, r2]), ["p1", "p3", "p4"], "H1: ids with an e-mail, once each, offers before category matches, item by item");
      const w = offersSvc.withOfferEmailsWithheld(r1, new Set(["p3"]));
      eq(w.category_matches!.map((c) => c.producer.email), [null, "a@x.example"], "H2: a withheld category match -> email null");
      ok(w.offers === r1.offers, "H3: ... the untouched offers array is the same object");
      ok(offersSvc.withOfferEmailsWithheld(r1, null) === r1 && offersSvc.withOfferEmailsWithheld(r1, new Set()) === r1 && offersSvc.withOfferEmailsWithheld(r1, new Set(["p2", "p9"])) === r1,
        "H4: null / empty / only producers without an e-mail -> the same object");
      ok(!("category_matches" in offersSvc.withOfferEmailsWithheld(r2, new Set(["p4"]))), "H5: no category_matches key is added");
    }
  } catch (err: any) {
    failed++;
    failures.push("rfb find offers email reveal: unexpected error: " + String(err?.stack || err?.message || err));
  } finally {
    console.log = prevConsoleLog;
    if (closeHttp) await closeHttp();
    guard.__resetEmailRevealGuardForTesting();
    for (const k of envKeys) {
      if (prevEnv[k] === undefined) delete process.env[k];
      else process.env[k] = prevEnv[k];
    }
    clearRegistry();
    if (prevMainDb) initMod.__setDbForTesting(prevMainDb as any);
    testDb.close();
  }

  return { passed, failed, failures };
}

// Standalone runner: `npx tsx src/routes/rfb-find-offers-email-reveal.test.ts`
if (require.main === module) {
  runRfbFindOffersEmailRevealTests({ log: process.argv.includes("--verbose") }).then((summary) => {
    console.log(`\n${summary.passed} passed, ${summary.failed} failed`);
    for (const f of summary.failures) console.log(f);
    process.exit(summary.failed > 0 ? 1 : 0);
  });
}
