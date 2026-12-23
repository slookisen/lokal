/**
 * merged-duplicate-visibility.test.ts — dev-request 2026-12-22-rfb-
 * sammenslatt-dublett-svarer-paa-info-og-card.
 *
 * A merged-away duplicate (is_active = 0 AND merged_into set) is 404 like an
 * unknown id on every public by-id surface, with OWNER_VISIBILITY_ENFORCE_BY_ID
 * off and on. The admin-key read of card/info/vcard/trust (not «Vis som
 * offentlig») and the owner's claim-token read of /info still serve it. Every
 * other row answers as before.
 *
 * Same harness as owner-visibility-s1a.test.ts. Exported
 * runMergedDuplicateVisibilityTests({log}) -> TestSummary; wired into
 * tests/test.ts. Standalone: npx tsx src/routes/merged-duplicate-visibility.test.ts
 */

import Database from "better-sqlite3";

export interface TestSummary {
  passed: number;
  failed: number;
  failures: string[];
}

interface HandlerResult {
  status: number;
  body: any;
}

const VIS_FLAG = "OWNER_VISIBILITY_ENFORCE_BY_ID";

const ACTIVE_ID = "dup-active"; // the survivor
const MERGED_ID = "dup-merged"; // is_active = 0 + merged_into
const INACTIVE_ID = "dup-inactive"; // is_active = 0, no merged_into
const STRAY_ID = "dup-stray"; // is_active = 1 + merged_into
const ALL = [ACTIVE_ID, MERGED_ID, INACTIVE_ID, STRAY_ID];
const OWNER_TOKEN = "dup-owner-token";
const OTHER_TOKEN = "dup-other-token";

function seedProducer(db: Database.Database, id: string, o: { active: number; mergedInto?: string }): void {
  db.prepare(
    `INSERT INTO agents
       (id, name, description, provider, contact_email, url, role, api_key, lat, lng, city,
        categories, tags, trust_score, is_active, is_verified, origin, vertical_id, catalog_hidden, merged_into)
     VALUES (?, ?, 'Gard med grønnsaker.', 'test', ?, ?, 'producer', ?, 59.9, 10.7, 'Oslo',
             '["vegetables"]', '[]', 0.7, ?, 1, 'discovery', 'rfb', 0, ?)`,
  ).run(id, `Gard ${id}`, `post@${id}.example.no`, `https://${id}.example.no`, `key-${id}`, o.active, o.mergedInto ?? null);
  db.prepare(`INSERT INTO agent_knowledge (agent_id, email, about, verification_status) VALUES (?, ?, 'Familiegård.', 'verified')`)
    .run(id, `post@${id}.example.no`);
}

export async function runMergedDuplicateVisibilityTests(opts: { log?: boolean } = {}): Promise<TestSummary> {
  const log = opts.log ?? false;
  let passed = 0;
  let failed = 0;
  const failures: string[] = [];

  function assertEq(actual: unknown, expected: unknown, label: string): void {
    if (JSON.stringify(actual) === JSON.stringify(expected)) {
      passed++;
      if (log) console.info(`  ok ${label}`);
    } else {
      failed++;
      const msg = `✗ ${label}\n    expected: ${JSON.stringify(expected)}\n    actual:   ${JSON.stringify(actual)}`;
      failures.push(msg);
      if (log) console.info("  " + msg);
    }
  }

  const initMod = require("../database/init") as typeof import("../database/init");
  const prevDb = initMod.__peekDbForTesting();
  const prevVisFlag = process.env[VIS_FLAG];
  const setFlag = (on: boolean) => { if (on) process.env[VIS_FLAG] = "1"; else delete process.env[VIS_FLAG]; };

  const ambientKey = process.env.ADMIN_KEY || process.env.ANALYTICS_ADMIN_KEY || "";
  const setKeyOurselves = ambientKey === "";
  if (setKeyOurselves) process.env.ADMIN_KEY = "merged-duplicate-standalone-key";
  const adminKey = () => process.env.ADMIN_KEY || process.env.ANALYTICS_ADMIN_KEY || "";

  function findRouteHandler(router: any, path: string, method = "get"): Function {
    const layer = (router.stack as any[]).find((l: any) => l.route && l.route.path === path && l.route.methods?.[method]);
    if (!layer) throw new Error(`route not found: ${method} ${path}`);
    return layer.route.stack[layer.route.stack.length - 1].handle;
  }
  // A new IP per call, so the per-IP e-mail budget never changes an answer.
  let calls = 0;
  function invoke(handler: Function, id: string, headers: Record<string, string> = {}, body?: unknown): Promise<HandlerResult> {
    const req: any = {
      method: "GET", url: "/", path: "/", originalUrl: "/",
      params: { id }, query: {}, body, headers, ip: `10.0.${Math.floor(++calls / 250)}.${calls % 250}`, lang: "no", protocol: "https", hostname: "rettfrabonden.com",
      get(name: string) { return name.toLowerCase() === "host" ? "rettfrabonden.com" : headers[name.toLowerCase()]; },
    };
    return new Promise((resolve) => {
      let status = 200;
      let settled = false;
      const settle = (body: any) => { if (!settled) { settled = true; resolve({ status, body }); } };
      const res: any = {
        status(c: number) { status = c; return res; },
        json(p: any) { settle(p); return res; },
        send(p: any) { settle(p); return res; },
        end() { settle(undefined); return res; },
        header() { return res; }, set() { return res; }, type() { return res; }, setHeader() { return res; },
      };
      try {
        const p = handler(req, res, (err?: any) => { status = 599; settle({ err: err ? String(err) : "next" }); });
        if (p && typeof p.catch === "function") p.catch((err: any) => { status = 599; settle({ err: String(err) }); });
      } catch (err) {
        status = 599;
        settle({ err: String(err) });
      }
    });
  }

  const db = new Database(":memory:");
  db.pragma("journal_mode = DELETE");
  db.pragma("foreign_keys = ON");

  // /agents/:id/agent.json builds its card from the seed store only (empty
  // here), so the card builder is stubbed: what is tested is the route's gate.
  const { agentCardService } = require("../services") as typeof import("../services");
  const prevGenerateCard = agentCardService.generateCard;
  (agentCardService as any).generateCard = (id: string) => ({ name: id, skills: [] });

  const prevLog = console.log;
  if (!log) console.log = () => { /* silence registry chatter */ };

  try {
    initMod.__setDbForTesting(db as any);
    initMod.__initSchemaForTesting(db as any);
    const { loadConfigsAtBoot } = require("../config/vertical-config") as typeof import("../config/vertical-config");
    try { loadConfigsAtBoot(); } catch { /* already loaded by another suite */ }

    for (const m of ["./marketplace", "./marketplace-catalog", "./a2a", "./agent-stats"]) {
      try { delete require.cache[require.resolve(m)]; } catch { /* not loaded yet */ }
    }
    const marketplaceRouter = require("./marketplace").default as any;
    const a2aRouter = require("./a2a").default as any;
    const catalogRouter = require("./marketplace-catalog").catalogRouter as any;
    const statsRouter = require("./agent-stats").default as any;
    const visibility = require("../services/agent-visibility") as typeof import("../services/agent-visibility");

    const tools = new Map<string, (args: any) => Promise<any>>();
    const resources = new Map<string, (uri: URL) => Promise<any>>();
    const { registerTools } = require("./mcp") as typeof import("./mcp");
    registerTools({
      registerTool(name: string, _config: any, handler: any) { tools.set(name, handler); },
      resource(name: string, _tpl: any, _meta: any, handler: any) { resources.set(name, handler); },
      prompt() { /* no-op */ },
      registerResource() { /* no-op */ },
      registerPrompt() { /* no-op */ },
    } as any, () => "test-client", () => undefined);

    seedProducer(db, ACTIVE_ID, { active: 1 });
    seedProducer(db, MERGED_ID, { active: 0, mergedInto: ACTIVE_ID });
    seedProducer(db, INACTIVE_ID, { active: 0 });
    seedProducer(db, STRAY_ID, { active: 1, mergedInto: ACTIVE_ID });
    const claim = db.prepare(
      `INSERT INTO agent_claims (id, agent_id, claimant_name, claimant_email, status, claim_token)
       VALUES (?, ?, 'Eier', 'eier@example.no', 'verified', ?)`,
    );
    claim.run("claim-merged", MERGED_ID, OWNER_TOKEN);
    claim.run("claim-active", ACTIVE_ID, OTHER_TOKEN);

    const rest: Record<string, Function> = {
      card: findRouteHandler(marketplaceRouter, "/agents/:id/card"),
      info: findRouteHandler(marketplaceRouter, "/agents/:id/info"),
      vcard: findRouteHandler(marketplaceRouter, "/agents/:id/vcard"),
      trust: findRouteHandler(marketplaceRouter, "/agents/:id/trust"),
    };
    const stats = findRouteHandler(statsRouter, "/api/agents/:id/stats");
    const metrics = findRouteHandler(a2aRouter, "/api/agents/:id/metrics");
    const a2aCard = findRouteHandler(a2aRouter, "/agents/:id/agent.json");

    const products = findRouteHandler(catalogRouter, "/agents/:id/products");
    const a2aRpc = findRouteHandler(a2aRouter, "/a2a", "post");
    const agentInfo = async (id: string) =>
      (await invoke(a2aRpc, id, {}, { jsonrpc: "2.0", id: 1, method: "agent/info", params: { agentId: id } })).body;

    const conversations = findRouteHandler(a2aRouter, "/api/conversations", "post");
    const startConversation = (id: string) =>
      invoke(conversations, id, {}, { sellerAgentId: id, queryText: "Har dere poteter i Oslo?" });

    const status = (h: Function) => async (id: string) => (await invoke(h, id)).status;
    const surfaces: Record<string, (id: string) => Promise<number>> = {
      card: status(rest.card), info: status(rest.info), vcard: status(rest.vcard), trust: status(rest.trust),
      metrics: status(metrics), a2a_card: status(a2aCard),
      lokal_info: async (id) =>
        String((await tools.get("lokal_info")!({ agentId: id }))?.content?.[0]?.text ?? "").startsWith("Fant ingen produsent") ? 404 : 200,
      mcp_resource: async (id) =>
        (await resources.get("producer-detail")!(new URL(`lokal://producers/${id}`)))?.contents?.[0]?.mimeType === "application/json" ? 200 : 404,
    };

    // These three never looked at the by-id flag: an inactive profile that was
    // not merged is served in both states.
    const flagless: Record<string, (id: string) => Promise<number>> = {
      a2a_info: async (id) => { const b = await agentInfo(id); return b?.result ? 200 : b?.error?.code === -32602 ? 404 : 599; },
      products: status(products),
      conversations: async (id) => (await startConversation(id)).status,
    };

    for (const on of [false, true]) {
      setFlag(on);
      for (const [name, call] of Object.entries(flagless)) {
        assertEq(await call(MERGED_ID), 404, `${on ? "on" : "off"}: ${name}: merged-away duplicate → not found`);
        for (const id of [ACTIVE_ID, STRAY_ID, INACTIVE_ID]) {
          assertEq(await call(id), 200, `${on ? "on" : "off"}: ${name}: ${id} as before`);
        }
      }
      const f = on ? "on" : "off";
      for (const [name, call] of Object.entries(surfaces)) {
        assertEq(await call(MERGED_ID), 404, `${f}: ${name}: merged-away duplicate → 404`);
        assertEq(await call(ACTIVE_ID), 200, `${f}: ${name}: active profile → 200`);
        assertEq(await call(STRAY_ID), 200, `${f}: ${name}: active with merged_into stays visible`);
        assertEq(await call(INACTIVE_ID), on ? 404 : 200, `${f}: ${name}: inactive without merged_into as before`);
      }
      assertEq((await invoke(stats, MERGED_ID)).status, 404, `${f}: stats: merged-away duplicate → 404`);
      assertEq((await invoke(stats, ACTIVE_ID)).status, 200, `${f}: stats: active profile → 200`);
    }
    setFlag(false);

    // Same 404 body as an unknown id. (/trust and the A2A card answer an unknown
    // id otherwise here: their bodies are pinned literally.)
    for (const [name, h] of Object.entries({ card: rest.card, info: rest.info, vcard: rest.vcard, stats })) {
      assertEq((await invoke(h, MERGED_ID)).body, (await invoke(h, "no-such-agent")).body, `body: ${name}: same 404 as an unknown id`);
    }
    assertEq(
      JSON.stringify(await agentInfo(MERGED_ID)).replaceAll(MERGED_ID, "X"),
      JSON.stringify(await agentInfo("no-such-agent")).replaceAll("no-such-agent", "X"),
      "body: a2a_info: same error as an unknown id",
    );
    const rowsBefore = (db.prepare("SELECT COUNT(*) AS c FROM conversations").get() as { c: number }).c;
    assertEq((await startConversation(MERGED_ID)).body, { success: false, error: "Agent ikke funnet" }, "body: conversations: 404 without the profile");
    assertEq((db.prepare("SELECT COUNT(*) AS c FROM conversations").get() as { c: number }).c, rowsBefore, "conversations: nothing stored for a merged profile");
    assertEq((await invoke(products, MERGED_ID)).body, (await invoke(products, "no-such-agent")).body, "body: products: same 404 as an unknown id");
    assertEq((await invoke(rest.trust, MERGED_ID)).body, { success: false, error: "Agent ikke funnet" }, "body: trust: the route's 404");
    assertEq((await invoke(a2aCard, MERGED_ID)).body, { error: "Agent not found" }, "body: a2a_card: the route's 404");
    assertEq(visibility.isAgentIdPubliclyVisible(db as any, "no-such-agent", { surface: "ungated" }), true, "off: unknown id on ungated stays true");

    // The active profile's answer does not change with the columns the rule reads.
    for (const [name, h] of Object.entries(rest)) {
      const before = await invoke(h, ACTIVE_ID);
      db.prepare("UPDATE agents SET merged_into = 'x' WHERE id = ?").run(ACTIVE_ID);
      const after = await invoke(h, ACTIVE_ID);
      db.prepare("UPDATE agents SET merged_into = NULL WHERE id = ?").run(ACTIVE_ID);
      // The vCard stamps the moment it was built (REV:).
      const stable = (r: HandlerResult) => JSON.stringify(r).replace(/REV:[0-9TZ:.-]+/, "REV:");
      assertEq(stable(after), stable(before), `same: ${name}: active profile's answer unchanged`);
    }

    // Admin read, and «Vis som offentlig».
    for (const [name, h] of Object.entries(rest)) {
      const admin = { "x-admin-key": adminKey() };
      assertEq((await invoke(h, MERGED_ID, admin)).status, 200, `admin: ${name}: admin key reads the merged profile`);
      assertEq((await visibility.runAsPublicView(() => invoke(h, MERGED_ID, admin))).status, 404, `admin: ${name}: as_public → 404`);
      assertEq((await invoke(h, MERGED_ID, { "x-admin-key": "wrong" })).status, 404, `admin: ${name}: wrong key → 404`);
    }

    // The owner's /selger read of /info.
    assertEq((await invoke(rest.info, MERGED_ID, { "x-claim-token": OWNER_TOKEN })).status, 200, "owner: claim token still reads /info");
    assertEq((await invoke(rest.info, MERGED_ID, { "x-claim-token": OTHER_TOKEN })).status, 404, "owner: another profile's token → 404");
    assertEq((await invoke(rest.card, MERGED_ID, { "x-claim-token": OWNER_TOKEN })).status, 404, "owner: the token opens /info only");
  } finally {
    console.log = prevLog;
    (agentCardService as any).generateCard = prevGenerateCard;
    if (prevDb) initMod.__setDbForTesting(prevDb);
    if (prevVisFlag === undefined) delete process.env[VIS_FLAG]; else process.env[VIS_FLAG] = prevVisFlag;
    if (setKeyOurselves) delete process.env.ADMIN_KEY;
    db.close();
  }

  return { passed, failed, failures };
}

if (require.main === module) {
  runMergedDuplicateVisibilityTests({ log: true }).then((r) => {
    console.info(`\nmerged-duplicate-visibility: ${r.passed} passed, ${r.failed} failed`);
    process.exit(r.failed ? 1 : 0);
  });
}
