/**
 * dental-fritekst-email-reveal.test.ts — dev-request
 * 2026-09-09-epost-eksponering-skjerming-mot-masseinnhosting, slice S-A6a
 * («fritekst»), finn-tannlege.com.
 *
 * A clinic's om_oss free text can carry an address. Where the e-mail reveal
 * guard (or the contact-form-only flag) withholds the clinic's e-mail, an
 * address in om_oss is replaced by «(e-post skjult)» too, on every surface
 * that shows om_oss: the profile page («Om klinikken», <meta description>,
 * og/twitter description, JSON-LD `description`), REST
 * /api/tannlege/agents[/:id], A2A message/send (info and list) and MCP
 * tannlege_info.
 *
 * Fixture (in-memory dental DB, made-up names and addresses): three clinics
 * with an e-mail whose om_oss holds their own address and a mailto: to
 * another address, one clinic with an e-mail and plain om_oss.
 *
 *   O   switch off: every surface carries om_oss as stored, however many
 *       profiles one IP views (limit 1), CCBot too — the same bytes each time
 *   U   switch on, under the limit: page byte-identical to switch off but for
 *       the hidden trap link; REST, A2A and MCP byte-identical to switch off
 *   L   switch on, over the limit: no address of the clinic anywhere on the
 *       page (body, meta, JSON-LD) — the placeholder instead; REST / A2A /
 *       MCP: om_oss redacted, otherwise exactly the switch-off answer with
 *       epost null
 *   P   plain om_oss (no address) of a withheld clinic: unchanged
 *   C   CCBot: no address in om_oss on its first request
 *   F   contact-form-only (CONTACT_FORM_DENTAL on, guard off): om_oss
 *       redacted on the page and in REST
 *
 * Standalone: npx tsx src/routes/dental-fritekst-email-reveal.test.ts
 * Wired into tests/test.ts via runDentalFritekstEmailRevealTests().
 */

import Database from "better-sqlite3";
import { __setDbForTesting, __initSchemaForTesting, __peekDbForTesting } from "../database/init";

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
const P = "(e-post skjult)";

function jsonLdBlocks(html: string): any[] {
  return Array.from(html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)).map((m) => {
    try { return JSON.parse(m[1]!); } catch { return null; }
  });
}

function metaDescription(html: string): string {
  return /<meta name="description" content="([^"]*)">/.exec(html)?.[1] ?? "";
}

export async function runDentalFritekstEmailRevealTests(opts: { log?: boolean } = {}): Promise<TestSummary> {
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
  const { EMAIL_TRAP_LINK_HTML } = require("../services/email-reveal-trap") as typeof import("../services/email-reveal-trap");
  const noTrap = (html: string) => (html.split(EMAIL_TRAP_LINK_HTML).length === 2 ? html.replace(EMAIL_TRAP_LINK_HTML, "") : `[trap link count ${html.split(EMAIL_TRAP_LINK_HTML).length - 1}]`);

  const envKeys = ["DENTAL_DB_PATH", "EMAIL_REVEAL_GUARD_DENTAL", "EMAIL_REVEAL_PER_IP_PER_HOUR", "CONTACT_FORM_DENTAL"];
  const prevEnv = Object.fromEntries(envKeys.map((k) => [k, process.env[k]]));
  process.env.DENTAL_DB_PATH = ":memory:";
  for (const k of envKeys.slice(1)) delete process.env[k];
  const prevMainDb = __peekDbForTesting();
  const mainDb = new Database(":memory:");
  __setDbForTesting(mainDb as any);
  __initSchemaForTesting(mainDb as any);

  const cachePaths = [
    require.resolve("../database/db-factory"),
    require.resolve("../services/dental-store"),
    require.resolve("../services/dental-catalog-class"),
    require.resolve("../services/dental-search-gazetteer"),
    require.resolve("../services/dental-clinic-card"),
    require.resolve("../services/dental-contact-form-only"),
    require.resolve("./dental-seo"),
    require.resolve("./dental-mcp"),
    require.resolve("./dental-a2a"),
    require.resolve("./dental"),
  ];
  const restoreModuleCache = (require("../../tests/module-cache") as typeof import("../../tests/module-cache")).swapOutModules(cachePaths);
  const guard = require("../services/email-reveal-guard") as typeof import("../services/email-reveal-guard");
  const freshGuard = (limit?: number) => {
    guard.__resetEmailRevealGuardForTesting({ log: () => {} });
    if (limit === undefined) delete process.env.EMAIL_REVEAL_PER_IP_PER_HOUR;
    else process.env.EMAIL_REVEAL_PER_IP_PER_HOUR = String(limit);
  };
  let closeHttp: (() => Promise<void>) | null = null;

  try {
    const dbFactory = require("../database/db-factory") as typeof import("../database/db-factory");
    dbFactory.__resetDbFactoryForTesting();
    const db = dbFactory.getDb("dental");
    const store = require("../services/dental-store") as typeof import("../services/dental-store");
    (require("../services/dental-search-gazetteer") as typeof import("../services/dental-search-gazetteer")).__resetDentalSearchGazetteerForTesting();
    const dentalSeo = require("./dental-seo") as typeof import("./dental-seo");
    const restRouter = (require("./dental") as typeof import("./dental")).default as any;
    const a2aRouter = (require("./dental-a2a") as typeof import("./dental-a2a")).default as any;
    const dentalMcp = require("./dental-mcp") as typeof import("./dental-mcp");

    // ── Fixture ───────────────────────────────────────────────────────────
    const clinics = Array.from({ length: 4 }, (_, i) => ({
      navn: `Fritekstprøve Tannklinikk ${i + 1}`,
      org_nr: `91866040${i + 1}`,
      telefon: `+47223304${String(i + 1).padStart(2, "0")}`,
      adresse: `Fritekstveien ${i + 1}`,
      epost: `post${i + 1}@fritekst-klinikk.example`,
      om_oss: i === 3
        ? "Vi er en liten klinikk ved torget med lang erfaring og rolige behandlingsrom."
        : `Velkommen! Bestill på post${i + 1}@fritekst-klinikk.example eller <mailto:time${i + 1}@fritekst-klinikk.example?subject=Time>.`,
    }));
    const ids = clinics.map((c) => {
      const id = store.createDentalAgent({ poststed: "OSLO", fylke: "Oslo", postnummer: "0150", organisasjonsform: "AS", ...c } as any);
      // om_oss is not taken by createDentalAgent (the enrichment writes it).
      db.prepare("UPDATE dental_agents SET catalog_class = 'klinikk', om_oss = ? WHERE id = ?").run(c.om_oss, id);
      return id;
    });
    const plain = 3;
    const leaks = (text: string, i: number) => text.includes(`@fritekst-klinikk.example`) && (text.includes(`post${i + 1}@`) || text.includes(`time${i + 1}@`));
    const redacted = (s: string) => s.replace(/mailto:time\d@fritekst-klinikk\.example\?subject=Time/g, P).replace(/post\d@fritekst-klinikk\.example/g, P);

    // ── HTTP app: pages, REST, A2A and MCP on one server ──────────────────
    const express = require("express") as typeof import("express");
    const http = require("http") as typeof import("http");
    const app = express();
    app.set("trust proxy", true);
    app.use(express.json());
    app.use("/api/tannlege", restRouter);
    app.use(a2aRouter);
    app.use("/mcp", dentalMcp.default as any);
    app.use(dentalSeo.default as any);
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
    const page = (i: number, ip: string, ua = BROWSER) => request("GET", `/klinikk/id/${ids[i]}`, ip, { "user-agent": ua });
    const restOne = (i: number, ip: string) => request("GET", `/api/tannlege/agents/${ids[i]}`, ip);
    const restList = (ip: string) => request("GET", "/api/tannlege/agents?fylke=Oslo", ip);
    const a2aInfo = (i: number, ip: string) => request("POST", "/a2a", ip, {}, { jsonrpc: "2.0", id: "f", method: "message/send", params: { message: { text: `info om ${clinics[i]!.org_nr}` } } });
    const stable = (text: string) => text.replace(/"taskId":"[^"]*"/g, '"taskId":"-"').replace(/"timestamp":"[^"]*"/g, '"timestamp":"-"');
    const a2aClinic = (r: HttpResult) => r.body?.result?.artifacts?.[0]?.parts?.[0]?.data ?? {};

    const accept = { accept: "application/json, text/event-stream" };
    const init = await request("POST", "/mcp", "198.51.100.1", accept, {
      jsonrpc: "2.0", id: 1, method: "initialize",
      params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "dental-fritekst-test", version: "0.0.0" } },
    });
    const sid = String(init.headers["mcp-session-id"] ?? "");
    ok(init.status === 200 && sid !== "", `setup: MCP initialize over HTTP (status ${init.status})`);
    await request("POST", "/mcp", "198.51.100.1", { ...accept, "mcp-session-id": sid }, { jsonrpc: "2.0", method: "notifications/initialized" });
    let rpcId = 10;
    const mcpInfo = async (i: number, ip: string): Promise<string> => {
      const r = await request("POST", "/mcp", ip, { ...accept, "mcp-session-id": sid },
        { jsonrpc: "2.0", id: rpcId++, method: "tools/call", params: { name: "tannlege_info", arguments: { org_nr: clinics[i]!.org_nr } } });
      return String(r.body?.result?.content?.[0]?.text ?? `no tool text: ${r.status}`);
    };

    // ── O: switch off ─────────────────────────────────────────────────────
    freshGuard(1);
    const off: { page: HttpResult[]; rest: string[]; a2a: string[]; mcp: string[]; list: string } = { page: [], rest: [], a2a: [], mcp: [], list: "" };
    for (const i of clinics.keys()) {
      const p = await page(i, "203.0.113.10");
      off.page.push(p);
      ok(p.status === 200 && p.text.includes(`post${i + 1}@fritekst-klinikk.example`), `O1: switch off -> clinic ${i + 1} page carries its stored address`);
      if (i !== plain) {
        ok(p.text.includes(`time${i + 1}@fritekst-klinikk.example`) && !p.text.includes(P), `O2: switch off -> clinic ${i + 1} om_oss as stored, no placeholder`);
        eq(metaDescription(p.text), clinics[i]!.om_oss.replace(/</g, "&lt;").replace(/>/g, "&gt;"), `O3: switch off -> clinic ${i + 1} meta description is om_oss`);
        ok(jsonLdBlocks(p.text).some((b) => b?.["@type"] === "Dentist" && b.description === clinics[i]!.om_oss), `O4: switch off -> clinic ${i + 1} JSON-LD description is om_oss`);
      }
      off.rest.push((await restOne(i, "203.0.113.10")).text);
      off.a2a.push(stable((await a2aInfo(i, "203.0.113.10")).text));
      off.mcp.push(await mcpInfo(i, "203.0.113.10"));
    }
    off.list = (await restList("203.0.113.10")).text;
    ok(off.rest.every((t, i) => JSON.parse(t).agent.om_oss === clinics[i]!.om_oss), "O5: switch off -> REST om_oss as stored");
    ok(off.a2a.every((t, i) => JSON.parse(t).result.artifacts[0].parts[0].data.om_oss === clinics[i]!.om_oss), "O6: switch off -> A2A om_oss as stored");
    ok(off.mcp.every((t, i) => JSON.parse(t).om_oss === clinics[i]!.om_oss), "O7: switch off -> MCP om_oss as stored");
    {
      let same = true;
      for (let n = 0; n < 8; n++) {
        const i = n % clinics.length;
        same = same && (await page(i, "203.0.113.10")).text === off.page[i]!.text
          && (await restOne(i, "203.0.113.10")).text === off.rest[i]
          && stable((await a2aInfo(i, "203.0.113.10")).text) === off.a2a[i]
          && (await mcpInfo(i, "203.0.113.10")) === off.mcp[i];
      }
      ok(same, "O8: switch off, limit 1 -> 8 more rounds from one IP on page/REST/A2A/MCP are byte-identical");
      ok((await page(0, "203.0.113.11", CCBOT)).text === off.page[0]!.text, "O9: switch off -> CCBot gets the same page");
      ok((await restList("203.0.113.10")).text === off.list, "O10: switch off -> REST list byte-identical");
      eq(off.page[0]!.headers["cache-control"], undefined, "O11: switch off -> no Cache-Control on the page");
    }

    process.env.EMAIL_REVEAL_GUARD_DENTAL = "on";

    // ── U: under the limit ────────────────────────────────────────────────
    freshGuard();
    for (const i of clinics.keys()) {
      ok(noTrap((await page(i, "203.0.113.20")).text) === off.page[i]!.text, `U1: under the limit -> clinic ${i + 1} page byte-identical to switch off but for the trap link`);
      ok((await restOne(i, "203.0.113.20")).text === off.rest[i], `U2: under the limit -> clinic ${i + 1} REST byte-identical`);
      ok(stable((await a2aInfo(i, "203.0.113.20")).text) === off.a2a[i], `U3: under the limit -> clinic ${i + 1} A2A byte-identical`);
      ok((await mcpInfo(i, "203.0.113.20")) === off.mcp[i], `U4: under the limit -> clinic ${i + 1} MCP byte-identical`);
    }

    // ── L: over the limit (limit 1, one IP per surface) ──────────────────
    freshGuard(1);
    {
      const ip = "203.0.113.30";
      const first = await page(0, ip);
      ok(noTrap(first.text) === off.page[0]!.text, "L1: limit 1 -> the first clinic's page is unchanged (its e-mail is shown)");
      const p = await page(1, ip);
      ok(p.status === 200 && !leaks(p.text, 1), "L2: over the limit -> no address of the clinic anywhere on the page");
      ok(p.text.includes(`Velkommen! Bestill på ${P} eller &lt;${P}&gt;.`), "L3: over the limit -> «Om klinikken» shows the placeholders, escaping intact");
      eq(metaDescription(p.text), `Velkommen! Bestill på ${P} eller &lt;${P}&gt;.`, "L4: over the limit -> meta description redacted");
      ok(jsonLdBlocks(p.text).some((b) => b?.["@type"] === "Dentist" && b.description === redacted(clinics[1]!.om_oss) && !("email" in b)), "L5: over the limit -> JSON-LD description redacted, no email");
      ok(!p.text.includes("mailto:time2"), "L6: over the limit -> the mailto: in om_oss is gone");
      const pp = await page(plain, ip);
      ok(pp.text.includes(clinics[plain]!.om_oss) && !pp.text.includes(P), "P1: plain om_oss of a withheld clinic -> unchanged");
    }
    {
      const ip = "203.0.113.31";
      await restOne(0, ip);
      const r = await restOne(1, ip);
      const want = JSON.parse(off.rest[1]!);
      want.agent = { ...want.agent, epost: null, om_oss: redacted(clinics[1]!.om_oss) };
      eq(r.body, want, "L7: REST over the limit -> the switch-off answer with epost null and om_oss redacted");
      ok(!leaks(r.text, 1), "L8: REST over the limit -> no address");
      const l = await restList("203.0.113.32");
      const listed = (l.body?.agents ?? []) as any[];
      const shown = listed.filter((a) => a.epost);
      const hidden = listed.filter((a) => !a.epost && ids.includes(a.id));
      ok(shown.length === 1 && hidden.length === 3, `L9: REST list, limit 1 -> one clinic with e-mail, three withheld (got ${shown.length}/${hidden.length})`);
      ok(hidden.every((a) => !String(a.om_oss).includes("@")) && shown.every((a) => a.om_oss === clinics[ids.indexOf(a.id)]!.om_oss), "L10: REST list -> withheld clinics' om_oss redacted, the shown one unchanged");
    }
    {
      const ip = "203.0.113.33";
      await a2aInfo(0, ip);
      const r = await a2aInfo(2, ip);
      const want = JSON.parse(off.a2a[2]!).result.artifacts[0].parts[0].data;
      eq(a2aClinic(r), { ...want, epost: null, om_oss: redacted(clinics[2]!.om_oss) }, "L11: A2A over the limit -> epost null and om_oss redacted, the rest as switch off");
      ok(!leaks(r.text, 2), "L12: A2A over the limit -> no address");
    }
    {
      const ip = "203.0.113.34";
      await mcpInfo(0, ip);
      const t = await mcpInfo(2, ip);
      eq(t, JSON.stringify({ ...JSON.parse(off.mcp[2]!), epost: null, om_oss: redacted(clinics[2]!.om_oss) }, null, 2), "L13: MCP over the limit -> epost null and om_oss redacted, the rest as switch off");
      const tp = await mcpInfo(plain, ip);
      eq(tp, JSON.stringify({ ...JSON.parse(off.mcp[plain]!), epost: null }, null, 2), "P2: MCP, plain om_oss of a withheld clinic -> only epost null");
    }

    // ── C: CCBot ──────────────────────────────────────────────────────────
    freshGuard();
    {
      const p = await page(0, "203.0.113.40", CCBOT);
      ok(p.status === 200 && !leaks(p.text, 0) && p.text.includes(P), "C1: CCBot, first request -> no address in om_oss, the placeholder instead");
    }

    // ── F: contact-form-only, guard off ───────────────────────────────────
    delete process.env.EMAIL_REVEAL_GUARD_DENTAL;
    process.env.CONTACT_FORM_DENTAL = "on";
    freshGuard();
    db.prepare("UPDATE dental_agents SET contact_form_only = 1 WHERE id = ?").run(ids[0]);
    {
      const p = await page(0, "203.0.113.50");
      ok(p.status === 200 && !leaks(p.text, 0) && p.text.includes(P), "F1: contact-form-only -> no address in om_oss on the page");
      const r = await restOne(0, "203.0.113.50");
      eq([r.body?.agent?.epost, r.body?.agent?.om_oss], [null, redacted(clinics[0]!.om_oss)], "F2: contact-form-only -> REST epost null, om_oss redacted");
      ok((await page(1, "203.0.113.50")).text === off.page[1]!.text, "F3: an unflagged clinic with the guard off -> page byte-identical to switch off");
    }
    db.prepare("UPDATE dental_agents SET contact_form_only = 0 WHERE id = ?").run(ids[0]);
  } catch (err: any) {
    failed++;
    failures.push("dental fritekst email reveal: unexpected error: " + String(err?.stack || err?.message || err));
  } finally {
    if (closeHttp) await closeHttp().catch(() => {});
    try {
      (require("../services/profile-ai-deliveries") as typeof import("../services/profile-ai-deliveries")).__resetAiDeliveriesForTesting();
    } catch {
      // best-effort cleanup
    }
    for (const k of envKeys) {
      if (prevEnv[k] === undefined) delete process.env[k];
      else process.env[k] = prevEnv[k];
    }
    guard.__resetEmailRevealGuardForTesting();
    try {
      (require("../database/db-factory") as typeof import("../database/db-factory")).__resetDbFactoryForTesting();
    } catch {
      // best-effort cleanup
    }
    restoreModuleCache();
    if (prevMainDb) __setDbForTesting(prevMainDb as any);
  }

  return { passed, failed, failures };
}

if (require.main === module) {
  runDentalFritekstEmailRevealTests({ log: true }).then((r) => {
    console.log(`\n${r.passed} passed, ${r.failed} failed`);
    for (const f of r.failures) console.log(f);
    process.exit(r.failed > 0 ? 1 : 0);
  });
}
