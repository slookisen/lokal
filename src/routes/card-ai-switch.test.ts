/**
 * card-ai-switch.test.ts — dev-request 2026-12-05-rfb-produsentkort-foelger-ki-bryteren
 * (slookisen/A2A), S1: GET /api/marketplace/agents/:id/card follows the owner's
 * visibility.ai_assistants choice (audience "ai", like /agents/:id/agent.json).
 *
 *   AK1  OWNER_FEATURES_ENFORCE on + the profile allowlisted: AI off and
 *        profile on → card 404, profile page 200 (and /info, vCard unchanged);
 *        both on → card 200. The platform's admin-key read skips only the AI
 *        audience (profile off → still 404; a wrong key → 404).
 *   AK2  OWNER_FEATURES_ENFORCE off: the card is byte-identical with the AI
 *        choice stored off.
 *   AK3  a customer-service change request for an owner with AI off is
 *        verified as before (the confirmation reads the card with the admin
 *        key), through the real card and profile routes.
 *   AK4  the registry declares rest_card on visibility.ai_assistants.
 *
 * Real routers/services on the production schema in an in-memory DB; handlers
 * pulled off the router stacks (same harness as owner-features-s2c2.test.ts).
 * Exported runCardAiSwitchTests({log}) -> TestSummary; wired into tests/test.ts.
 * Standalone: npx tsx src/routes/card-ai-switch.test.ts
 */

import Database from "better-sqlite3";
import { slugify } from "../utils/slug";

export interface TestSummary {
  passed: number;
  failed: number;
  failures: string[];
}

interface HandlerResult {
  status: number;
  body: any;
  headers: Record<string, string>;
}

const ALLOW_ENV = "OWNER_FEATURES_ALLOWED_SUBJECTS";
const ENFORCE_ENV = "OWNER_FEATURES_ENFORCE";
const ADMIN_ENV = "ADMIN_KEY";
const CS_ENV = "CS_CHANGE_REQUESTS_ENABLED";
const ENV_KEYS = [ALLOW_ENV, ENFORCE_ENV, ADMIN_ENV, "ANALYTICS_ADMIN_KEY", CS_ENV, "EXPERIENCES_DB_PATH"];
const ID = "card-ai-owned";
const NAME = "Kortprove Gard Eier";
const OWNER_MAIL = "post@kortprove.example.no";
const ADMIN = "card-ai-test-admin-key";

function seedProducer(db: Database.Database): void {
  db.prepare(
    `INSERT INTO agents
       (id, name, description, provider, contact_email, url, role, api_key, lat, lng, city,
        categories, tags, trust_score, is_active, is_verified, origin, vertical_id, catalog_hidden, claimed_at)
     VALUES (?, ?, ?, 'test', ?, 'https://kortprove.example.no', 'producer', 'key-card-ai', 59.9139, 10.7522, 'Oslo', '["vegetables"]', '[]', 0.7, 1, 1, 'discovery', 'rfb', 0, '2026-10-01T00:00:00.000Z')`,
  ).run(ID, NAME, "Lokal produsent av poteter og grønnsaker i Oslo-området, med gårdsutsalg hver lørdag.", OWNER_MAIL);
  db.prepare(
    `INSERT INTO agent_knowledge
       (agent_id, email, website, phone, address, postal_code, about, products, verification_status, verified_second_line,
        enrichment_status, url_last_status, url_last_probed, last_verified_at)
     VALUES (?, ?, 'https://kortprove.example.no', '+47 912 34 567', 'Gardsvegen 12', '0150', ?, ?, 'verified', 0, 'rich', 200, datetime('now'), '2026-01-01T00:00:00.000Z')`,
  ).run(
    ID, OWNER_MAIL,
    "Vi er en liten familiegård som dyrker poteter, gulrøtter og kål, og selger direkte fra gården hele året.",
    JSON.stringify([{ name: "Listepoteter", price: "30 kr/kg", category: "vegetables" }]),
  );
}

export async function runCardAiSwitchTests(opts: { log?: boolean } = {}): Promise<TestSummary> {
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
  function assertTrue(cond: boolean, label: string): void {
    if (cond) { passed++; if (log) console.info(`  ok ${label}`); }
    else { failed++; failures.push(`✗ ${label}`); if (log) console.info(`  ✗ ${label}`); }
  }

  const initMod = require("../database/init") as typeof import("../database/init");
  const dbFactory = require("../database/db-factory") as typeof import("../database/db-factory");
  const prevDb = initMod.__peekDbForTesting();
  const prevEnv: Record<string, string | undefined> = {};
  for (const k of ENV_KEYS) prevEnv[k] = process.env[k];
  const setEnv = (name: string, v: string | null) => { if (v === null) delete process.env[name]; else process.env[name] = v; };

  function findRouteHandler(router: any, path: string, method: "get" | "post" | "put"): Function {
    const layer = (router.stack as any[]).find((l: any) => l.route && l.route.path === path && l.route.methods?.[method]);
    if (!layer) throw new Error(`route not found: ${method.toUpperCase()} ${path}`);
    return layer.route.stack[layer.route.stack.length - 1].handle;
  }
  function makeReq(o: { params?: Record<string, string>; headers?: Record<string, string> }): any {
    const headers: Record<string, string> = { ...(o.headers || {}) };
    return {
      method: "GET", url: "/", path: "/", originalUrl: "/",
      params: o.params || {}, body: undefined, query: {}, headers, cookies: {},
      ip: "127.0.0.1", lang: "no", protocol: "https", hostname: "rettfrabonden.com",
      get(name: string) { return name.toLowerCase() === "host" ? "rettfrabonden.com" : headers[name.toLowerCase()]; },
    };
  }
  function invoke(handler: Function, req: any): Promise<HandlerResult> {
    return new Promise((resolve) => {
      let status = 200;
      let settled = false;
      const headers: Record<string, string> = {};
      const settle = (body: any) => { if (!settled) { settled = true; resolve({ status, body, headers }); } };
      const res: any = {
        status(c: number) { status = c; return res; },
        json(p: any) { settle(p); return res; },
        send(p: any) { settle(p); return res; },
        redirect(c: number, loc: string) { status = c; settle({ __redirect: loc }); return res; },
        end() { settle(undefined); return res; },
        header(k: string, v: string) { headers[String(k).toLowerCase()] = String(v); return res; },
        set() { return res; }, type() { return res; },
        setHeader(k: string, v: string) { headers[k.toLowerCase()] = String(v); return res; },
      };
      try {
        const p = handler(req, res, (err?: any) => settle({ __next: true, err: err ? String(err) : undefined }));
        if (p && typeof p.catch === "function") p.catch((err: any) => settle({ __error: String(err) }));
      } catch (err) {
        settle({ __error: String(err) });
      }
    });
  }

  const { marketplaceRegistry } = require("../services/marketplace-registry") as typeof import("../services/marketplace-registry");
  const clearRegistryCaches = () => {
    marketplaceRegistry._agentsCache = null;
    marketplaceRegistry._statsCache = null;
    marketplaceRegistry._agentsCacheTime = 0;
    marketplaceRegistry._statsCacheTime = 0;
  };

  const db = new Database(":memory:");
  db.pragma("journal_mode = DELETE");
  db.pragma("foreign_keys = ON");
  const prevLog = console.log;
  if (!log) console.log = () => { /* silence registry/seo chatter */ };

  try {
    for (const k of ENV_KEYS) setEnv(k, null);
    setEnv("EXPERIENCES_DB_PATH", ":memory:");
    dbFactory.__resetDbFactoryForTesting();
    initMod.__setDbForTesting(db as any);
    initMod.__initSchemaForTesting(db as any);
    const { loadConfigsAtBoot } = require("../config/vertical-config") as typeof import("../config/vertical-config");
    try { loadConfigsAtBoot(); } catch { /* already loaded by another suite */ }
    clearRegistryCaches();

    const marketplaceRouter = require("./marketplace").default as any;
    const seoRouter = (require("./seo") as typeof import("./seo")).default as any;
    const reg = require("../owner-features/registry") as typeof import("../owner-features/registry");
    const rs = require("../owner-features/resolve") as typeof import("../owner-features/resolve");
    const H = {
      card: findRouteHandler(marketplaceRouter, "/agents/:id/card", "get"),
      info: findRouteHandler(marketplaceRouter, "/agents/:id/info", "get"),
      vcard: findRouteHandler(marketplaceRouter, "/agents/:id/vcard", "get"),
      produsent: findRouteHandler(seoRouter, "/produsent/:slug", "get"),
    };
    seedProducer(db);

    const setChoice = (key: string, value: unknown) => {
      const r = rs.setOwnerFeatureValue("rfb", ID, key, value, { actor: "owner" }, { db });
      if (r.kind !== "ok") throw new Error(`setOwnerFeatureValue(${key}) → ${r.kind}`);
      clearRegistryCaches();
    };
    const clearChoices = () => {
      db.prepare("DELETE FROM owner_feature_settings WHERE subject_id = ?").run(ID);
      db.prepare("DELETE FROM owner_profile_pause WHERE agent_id = ?").run(ID);
      clearRegistryCaches();
    };
    const card = (headers: Record<string, string> = {}) => { clearRegistryCaches(); return invoke(H.card, makeReq({ params: { id: ID }, headers })); };
    const pageRes = () => invoke(H.produsent, makeReq({ params: { slug: slugify(NAME) } }));
    const isProfilePage = (html: string) => html.includes(NAME) && html.includes("familiegård") && !html.includes("Midlertidig pause");

    // ── AK4: the registry ─────────────────────────────────────────────────
    assertTrue(reg.getOwnerFeature("visibility.ai_assistants").surfaces.includes("rest_card"), "ak4-1: visibility.ai_assistants declares rest_card");

    // ── AK2: enforce off → the card as today ─────────────────────────────
    const baseline = await card();
    assertEq(baseline.status, 200, "ak2-0: baseline card → 200");
    setEnv(ALLOW_ENV, `rfb:${ID}`);
    setChoice("visibility.ai_assistants", false);
    for (const [label, v] of [["unset", null], ["\"0\"", "0"]] as const) {
      setEnv(ENFORCE_ENV, v);
      const r = await card();
      assertEq([r.status, JSON.stringify(r.body)], [200, JSON.stringify(baseline.body)], `ak2-1: enforce ${label}, AI choice stored off → the card byte-identical`);
    }

    // ── AK1: enforce on + allowlisted ─────────────────────────────────────
    setEnv(ENFORCE_ENV, "1");
    {
      const r = await card();
      assertEq([r.status, r.body], [404, { error: "Agent ikke funnet" }], "ak1-1: AI off, profile on → card 404 like an unknown id");
      const p = await pageRes();
      assertTrue(p.status === 200 && isProfilePage(String(p.body ?? "")), "ak1-2: …and the profile page 200 with the full profile");
      assertEq((await invoke(H.info, makeReq({ params: { id: ID } }))).status, 200, "ak1-3: …/info (the /selger lookup) stays 200");
      assertTrue(String((await invoke(H.vcard, makeReq({ params: { id: ID } }))).body ?? "").includes("BEGIN:VCARD"), "ak1-4: …the vCard stays");
      setEnv(ADMIN_ENV, ADMIN);
      const admin = await card({ "x-admin-key": ADMIN });
      assertEq([admin.status, JSON.stringify(admin.body)], [200, JSON.stringify(baseline.body)], "ak1-5: the admin-key read skips only the AI audience → the same card");
      assertEq((await card({ "x-admin-key": "wrong-key" })).status, 404, "ak1-6: a wrong admin key → 404");
      const { runAsPublicView } = require("../services/agent-visibility") as typeof import("../services/agent-visibility");
      assertEq((await runAsPublicView(() => card({ "x-admin-key": ADMIN }))).status, 404,
        "ak1-6b: the admin's «Vis som offentlig» view (as_public, the switch probe) keeps the AI audience → 404");
      setEnv(ADMIN_ENV, null);
      assertEq((await card({ "x-admin-key": "" })).status, 404, "ak1-7: no ADMIN_KEY configured → an empty header never matches");
      setEnv(ADMIN_ENV, ADMIN);
      setChoice("visibility.profile", false);
      assertEq((await card({ "x-admin-key": ADMIN })).status, 404, "ak1-8: profile off → 404 even for the admin-key read (only the AI audience is skipped)");
      setChoice("visibility.profile", true);
      setChoice("visibility.ai_assistants", true);
      const both = await card();
      assertEq([both.status, JSON.stringify(both.body)], [200, JSON.stringify(baseline.body)], "ak1-9: both on → card 200, as before");
      setEnv(ALLOW_ENV, null);
      setChoice("visibility.ai_assistants", false);
      assertEq((await card()).status, 200, "ak1-10: a profile outside the allowlist is never hidden");
      setEnv(ALLOW_ENV, `rfb:${ID}`);
    }

    // ── AK3: a change request for an owner with AI off is verified as before
    {
      setEnv(CS_ENV, "1");
      clearChoices();
      setChoice("visibility.ai_assistants", false);
      assertEq((await card()).status, 404, "ak3-0: precondition — the public card is 404 for this owner");
      const cq = require("../services/cs-change-requests") as typeof import("../services/cs-change-requests");
      const crm = require("../services/crm-service") as typeof import("../services/crm-service");
      const ago = new Date(Date.now() - 2 * 3600_000).toISOString();
      const threadId = "card-ai-t1";
      db.prepare(`INSERT INTO inbound_email_log (id, email_id, from_email, subject, crm_status, crm_thread_id, received_at) VALUES (?, ?, ?, 'Endring', 'registered', ?, ?)`)
        .run(`inb-${threadId}`, `${threadId}-em`, OWNER_MAIL, threadId, ago);
      crm.crmService.ingestThread(
        { threadId, subject: "Endring", category: "innkommende",
          messages: [{ messageId: `rsnd-${threadId}-em`, direction: "in", fromEmail: OWNER_MAIL, bodyText: "Vennligst endre", sentAt: ago, rawMetadata: { source: "resend_inbound" } }] },
        OWNER_MAIL, "rfb");
      const NEW_ABOUT = "Ny tekst om familiegården vår ved fjorden";
      const created = cq.createChangeRequest(
        { vertical: "rfb", targetId: ID, threadId, requesterEmail: OWNER_MAIL, kind: "profile_update", createdBy: "claude", apply: true, changes: { about: NEW_ABOUT } } as any,
        { env: { [CS_ENV]: "1" } as unknown as NodeJS.ProcessEnv },
      );
      const reqId = created.ok && !created.dryRun ? created.request.id : "";
      assertEq(created.ok && !created.dryRun && created.request.status, "queued", "ak3-1: the owner's request is queued");

      const calls: Array<{ method: string; path: string }> = [];
      // The server's own admin routes: the knowledge write as the real route stores it, the card through the REAL handler.
      const adminCall: import("../services/cs-change-requests").AdminCall = async (method, path, body: any) => {
        calls.push({ method, path });
        const res = (status: number, json: any) => ({ status, body: JSON.stringify(json), json, location: null });
        if (method === "PUT" && path === `/api/marketplace/agents/${ID}/knowledge`) {
          if (body.about !== undefined) db.prepare("UPDATE agent_knowledge SET about = ? WHERE agent_id = ?").run(body.about, ID);
          return res(200, { success: true });
        }
        if (/curated-fields$/.test(path)) return res(200, { success: true });
        if (method === "GET" && path === `/api/marketplace/agents/${ID}/card`) {
          const r = await card({ "x-admin-key": ADMIN });
          return { status: r.status, body: JSON.stringify(r.body), json: r.body, location: null };
        }
        return res(404, { error: "no stub" });
      };
      // The public surfaces: the REAL card and profile page handlers.
      const publicFetch: import("../services/cs-change-requests").PublicFetch = async (path) => {
        let m = /^\/api\/marketplace\/agents\/([^/]+)\/card$/.exec(path);
        if (m) { const r = await card(); return { status: r.status, body: typeof r.body === "string" ? r.body : JSON.stringify(r.body), json: null, location: null }; }
        m = /^\/produsent\/(.+)$/.exec(path);
        if (m) {
          clearRegistryCaches();
          const r = await invoke(H.produsent, makeReq({ params: { slug: decodeURIComponent(m[1]) } }));
          return { status: r.status, body: String(r.body ?? ""), json: null, location: null };
        }
        return { status: 404, body: "", json: null, location: null };
      };
      await cq.runCsChangeRequests({ adminCall, publicFetch });
      const row = cq.getChangeRequest(reqId)!;
      assertEq([row?.status, row?.status_reason ?? null], ["verified", null], "ak3-2: AI off → the change is verified as before");
      assertTrue(calls.some((c) => c.method === "GET" && c.path === `/api/marketplace/agents/${ID}/card`), "ak3-3: …the confirmation read the card with the admin key");
      assertEq((await card()).status, 404, "ak3-4: …and the public card stays 404");
    }
  } catch (err: any) {
    failed++;
    failures.push(`✗ unexpected error: ${String(err?.stack || err)}`);
  } finally {
    console.log = prevLog;
    for (const k of ENV_KEYS) setEnv(k, prevEnv[k] ?? null);
    if (prevDb) initMod.__setDbForTesting(prevDb as any);
    dbFactory.__resetDbFactoryForTesting();
    clearRegistryCaches();
    try { db.close(); } catch { /* ignore */ }
  }
  return { passed, failed, failures };
}

if (require.main === module) {
  runCardAiSwitchTests({ log: true }).then((r) => {
    console.info(`\ncard-ai-switch: ${r.passed} passed, ${r.failed} failed`);
    for (const f of r.failures) console.info(f);
    process.exit(r.failed > 0 ? 1 : 0);
  });
}
