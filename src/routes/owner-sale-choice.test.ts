/**
 * owner-sale-choice.test.ts — dev-request
 * 2026-11-29-eiersider-enklere-kom-i-gang-og-innstillinger, skive 3:
 * «Slik vil du selge» on «Mine valg», behind OWNER_SIMPLE_PAGES_ENABLED.
 *
 *   unit   texts verbatim (tekstpakke section 3), answer 2 is not offered,
 *          unknown answers map to nothing, no fixed width / style= / on*= /
 *          script in the card.
 *   AK3    answer 1 writes exactly what the level «Utnytte mulighetene» (the
 *          level picker + the «Ta imot bestillinger» switch) writes today;
 *          answer 3 writes the same registry keys/values as turning the
 *          switch off and exactly what the level «Minst mulig» writes; an
 *          owner who already has orders on sees answer 1 and nothing is
 *          written when the flag is turned on (GET).
 *   gate   «Du kan ikke ta imot bestillinger ennå. Dette mangler:» with one
 *          line per real reason (ORDER_REQUIREMENT_TEXTS); «Du har ingen varer
 *          som kan bestilles ennå.» + «Gå til varene» only when that is the
 *          reason; nothing for an owner who is ready; a confirmed POST for an
 *          owner who is not ready writes nothing; never the bare «Dette valget
 *          kan ikke endres nå.» (F9).
 *   auth   no session 401, another producer 403 (no IDOR), cross-site 403,
 *          off the allowlist 404, unknown answer → «ugyldig»; none writes.
 *   AK7    flag unset / "0" / "Pilot" / pilot off the list: «Mine valg»
 *          byte-identical, no card; the POST is 404 and writes nothing.
 *   step2  «Kom i gang» step 2 goes to «Mine valg» #salg.
 *
 * Real routers on the production schema in an in-memory DB (same harness as
 * owner-simple-pages). Exported runOwnerSaleChoiceTests({log}); wired into
 * tests/test.ts. Standalone: npx tsx src/routes/owner-sale-choice.test.ts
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

const FLAG = "OWNER_SIMPLE_PAGES_ENABLED";
const ALLOW_ENV = "OWNER_FEATURES_ALLOWED_SUBJECTS";
const ENV_KEYS = [
  FLAG, ALLOW_ENV, "OWNER_DASHBOARD_ENABLED", "OWNER_VERIFIED_OWNER_GATE_ENABLED", "ORDER_MESSAGES_ENABLED", "OWNER_UNIFIED_SESSION_ENABLED",
  "OWNER_ORDERABILITY_PORTAL_ENABLED", "PAYMENTS_ENABLED", "PAYMENTS_ALLOWED_AGENT_IDS", "STRIPE_SECRET_KEY",
  "OWNER_PAUSE_ENABLED", "OWNER_FEATURES_ENFORCE", "STOCK_SOFT_EXPIRY_ENABLED", "PRODUCT_IMPORT_ENABLED",
  "PRODUCT_PREFETCH_OWNER_ENABLED", "PRODUCT_IMPORT_OUTREACH_ENABLED", "OWNER_FEATURE_TIERS", "OWNER_BETA_MODE",
  "OWNER_ORDER_EMAIL_ENABLED", "ORDER_CAP_V2_ENABLED",
];
// AK3 pairs: the sale choice on A, today's level / switch on B / C (identical fixtures).
const A = "sc-a";
const B = "sc-b";
const C = "sc-c";
const ON = "sc-on";          // orders already on, an orderable vare
const NOTVER = "sc-notver";  // agents.is_verified = 0 → owner_not_verified, and no varer
const NOITEMS = "sc-noitems"; // gate ready, no varer
const OTHER = "sc-other";
const OFFLIST = "sc-offlist";
const DAY = 86_400_000;

function sqlTs(d: Date): string {
  return d.toISOString().slice(0, 19).replace("T", " ");
}

function seedProducer(db: Database.Database, id: string, o: { optIn: 0 | 1; verified?: 0 | 1 }): void {
  db.prepare(
    `INSERT INTO agents
       (id, name, description, provider, contact_email, url, role, api_key, lat, lng, city,
        categories, tags, trust_score, is_active, is_verified, origin, vertical_id, catalog_hidden, claimed_at,
        order_notifications_opt_in)
     VALUES (?, ?, 'Testprodusent.', 'test', ?, ?, 'producer', ?, 59.9139, 10.7522, 'Oslo', '["vegetables"]', '[]', 0.7, 1, ?, 'discovery', 'rfb', 0, '2026-10-01T00:00:00.000Z', ?)`,
  ).run(id, `Salgsgard ${id}`, `post@${id}.example.no`, `https://${id}.example.no`, `key-${id}`, o.verified ?? 1, o.optIn);
  db.prepare(
    `INSERT INTO agent_knowledge (agent_id, email, website, about, verification_status, verified_second_line)
     VALUES (?, ?, NULL, 'Liten familiegård.', 'verified', 0)`,
  ).run(id, `post@${id}.example.no`);
  db.prepare(
    `INSERT INTO agent_claims (id, agent_id, claimant_name, claimant_email, status, verified_at)
     VALUES (?, ?, 'Eier', ?, 'verified', '2026-10-01T00:00:00.000Z')`,
  ).run(`claim-${id}`, id, `post@${id}.example.no`);
  db.prepare("INSERT INTO magic_links (id, email, token, agent_id, used, created_at, expires_at) VALUES (?, ?, ?, ?, 1, ?, ?)")
    .run(`mlsess_${id}`, `post@${id}.example.no`, `tok-${id}`, id, new Date().toISOString(), new Date(Date.now() + DAY).toISOString());
}

function seedProduct(db: Database.Database, agentId: string, pid: string, name: string, updated: string): void {
  db.prepare(
    `INSERT INTO products (id, agent_id, name, name_norm, price_nok, unit, availability, availability_source, availability_updated_at)
     VALUES (?, ?, ?, ?, 30, 'stk', 'in_stock', 'producer_dashboard', ?)`,
  ).run(pid, agentId, name, name.toLowerCase(), updated);
}

export async function runOwnerSaleChoiceTests(opts: { log?: boolean } = {}): Promise<TestSummary> {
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
      const a = JSON.stringify(actual);
      const e = JSON.stringify(expected);
      let at = 0;
      while (at < a.length && at < e.length && a[at] === e[at]) at++;
      const msg = `✗ ${label}\n    first difference at ${at}\n    expected: …${e.slice(Math.max(0, at - 60), at + 160)}\n    actual:   …${a.slice(Math.max(0, at - 60), at + 160)}`;
      failures.push(msg);
      if (log) console.info("  " + msg);
    }
  }
  function assertTrue(cond: boolean, label: string): void {
    if (cond) {
      passed++;
      if (log) console.info(`  ok ${label}`);
    } else {
      failed++;
      failures.push(`✗ ${label}`);
      if (log) console.info(`  ✗ ${label}`);
    }
  }

  const sc = require("../owner-ui/sale-choice") as typeof import("../owner-ui/sale-choice");
  const rs = require("../owner-features/resolve") as typeof import("../owner-features/resolve");
  const T = sc.OWNER_SALE_CHOICE_TEXTS;

  // ── Unit: texts verbatim (tekstpakke section 3) ──────────────────────────
  assertEq([T.title, T.help], ["Slik vil du selge", "Velg ett. Du kan bytte når som helst. Det du har skrevet inn, endres ikke."], "unit: heading and help text verbatim");
  assertEq([T.answers.bestillinger.title, T.answers.bestillinger.body],
    ["Ta imot bestillinger for henting", "Kunden bestiller hos oss og henter varene hos deg. Du får bestillingen på e-post. Kunden betaler når varene hentes. Rett fra Bonden tar ikke betalt."],
    "unit: answer 1 verbatim");
  assertEq([T.answers.kontakt.title, T.answers.kontakt.body],
    ["Bare vis kontaktinformasjon", "Kunden ser profilen og kontaktinformasjonen din, og tar kontakt selv. Ingen bestillinger."], "unit: answer 3 verbatim");
  assertEq([T.missingIntro, T.noItems, T.noItemsButton],
    ["Du kan ikke ta imot bestillinger ennå. Dette mangler:", "Du har ingen varer som kan bestilles ennå.", "Gå til varene"], "unit: requirement texts verbatim");
  assertEq(Object.fromEntries(Object.entries(rs.ORDER_REQUIREMENT_TEXTS).map(([k, v]) => [k, v.no])), {
    owner_not_verified: "Profilen er ikke verifisert. Bekreft eierskapet ditt først.",
    order_email_missing: "Det finnes ingen e-postadresse som bestillingene kan sendes til.",
    order_email_suppressed: "E-postadressen for bestillinger kan ikke motta e-post fra oss.",
    profile_not_checked: "Rett fra Bonden har ikke kontrollert profilen ennå. Kontakt kontakt@rettfrabonden.com.",
    producer_not_eligible: "Profilen kan ikke ta imot bestillinger ennå. Kontakt kontakt@rettfrabonden.com.",
  }, "unit: the requirement lines are today's ORDER_REQUIREMENT_TEXTS («uendret» in the text package)");
  const allText = JSON.stringify(T);
  assertTrue(!allText.includes("nettbutikk"), "unit: answer 2 («Send kunden til nettbutikken min») is not offered in this slice");
  assertTrue(!/produkt/i.test(allText) && !/ordre/i.test(allText), "unit: «varer»/«bestilling», never «produkter»/«ordre»");
  assertEq(sc.OWNER_SALE_ANSWERS.map((a) => [a.key, a.level]), [["bestillinger", "utnytte_mulighetene"], ["kontakt", "minst_mulig"]], "unit: the answers are today's two levels");
  assertEq(["bestillinger", "kontakt", "nettbutikk", "__proto__", "constructor", "", null, 1, ["kontakt"]].map((v) => sc.ownerSaleAnswerLevel(v)),
    ["utnytte_mulighetene", "minst_mulig", null, null, null, null, null, null, null], "unit: unknown answers map to nothing");
  {
    const base = { agentId: "x", selected: "kontakt" as const, lockedReason: null, missing: [], noItems: false, itemsHref: "/eier/x/varer", action: "/eier/x/valg/salg" };
    const h = sc.renderOwnerSaleChoice(base) + sc.renderOwnerSaleChoice({ ...base, selected: "bestillinger", missing: ["a"], noItems: true });
    assertTrue(!/\son[a-z]+\s*=/i.test(h) && !/\sstyle="/.test(h) && !/<script/i.test(h), "render: no on*=, no style=, no script");
    assertTrue(!/(^|[^-])width\s*:/.test(sc.OWNER_SALE_CHOICE_CSS) && !/\d{3,}px/.test(sc.OWNER_SALE_CHOICE_CSS), "375 px: no fixed width in the card CSS");
    const tk = require("../owner-ui/tokens") as typeof import("../owner-ui/tokens");
    const names = new Set(tk.OWNER_TOKENS.map((t) => t.name));
    assertEq([...sc.OWNER_SALE_CHOICE_CSS.matchAll(/var\(--([\w-]+)\)/g)].map((m) => m[1]).filter((n) => !names.has(n)), [], "unit: every colour is a T6 token");
    const locked = sc.renderOwnerSaleChoice({ ...base, lockedReason: "Låst av Rett fra Bonden. Kontakt kontakt@rettfrabonden.com hvis du vil endre dette." });
    assertTrue(locked.includes(`data-sale-locked="1"`) && !locked.includes("<form"), "render: a locked choice shows the resolver's reason and no buttons");
  }

  // ── Routes ───────────────────────────────────────────────────────────────
  const initMod = require("../database/init") as typeof import("../database/init");
  const cartSvc = require("../services/cart-service") as typeof import("../services/cart-service");
  const prevDb = initMod.__peekDbForTesting();
  const prevEnv: Record<string, string | undefined> = {};
  for (const k of ENV_KEYS) prevEnv[k] = process.env[k];
  const setEnv = (k: string, v: string | null) => { if (v === null) delete process.env[k]; else process.env[k] = v; };

  function findRouteHandler(router: any, path: string, method: "get" | "post"): Function {
    const layer = (router.stack as any[]).find((l: any) => l.route && l.route.path === path && l.route.methods?.[method]);
    if (!layer) throw new Error(`route not found: ${method.toUpperCase()} ${path}`);
    return layer.route.stack[layer.route.stack.length - 1].handle;
  }
  function makeReq(id: string, tokenOf: string | null, body?: any, query: Record<string, string> = {}, origin = "https://rettfrabonden.com"): any {
    const headers: Record<string, string> = { host: "rettfrabonden.com" };
    if (tokenOf) headers.authorization = `Bearer tok-${tokenOf}`;
    if (body) headers.origin = origin;
    return {
      method: body ? "POST" : "GET", url: "/", path: "/", originalUrl: "/",
      params: { agentId: id }, body, query, headers, cookies: {},
      ip: "127.0.0.1", lang: "no", protocol: "https", hostname: "rettfrabonden.com",
      get(name: string) { return headers[name.toLowerCase()]; },
    };
  }
  function invoke(handler: Function, req: any): Promise<HandlerResult> {
    return new Promise((resolve) => {
      let status = 200;
      let settled = false;
      const settle = (body: any) => { if (!settled) { settled = true; resolve({ status, body }); } };
      const res: any = {
        req,
        status(c: number) { status = c; return res; },
        json(p: any) { settle(p); return res; },
        send(p: any) { settle(p); return res; },
        redirect(c: number, loc: string) { status = c; settle({ __redirect: loc }); return res; },
        end() { settle(undefined); return res; },
        header() { return res; }, set() { return res; }, type() { return res; }, cookie() { return res; },
        setHeader() { return res; },
      };
      try {
        const p = handler(req, res, (err?: any) => settle({ __next: true, err: err ? String(err) : undefined }));
        if (p && typeof p.catch === "function") p.catch((err: any) => settle({ __error: String(err) }));
      } catch (err) {
        settle({ __error: String(err) });
      }
    });
  }

  const db = new Database(":memory:");
  db.pragma("journal_mode = DELETE");
  const prevLog = console.log;
  if (!log) console.log = () => { /* silence route chatter */ };

  try {
    initMod.__setDbForTesting(db as any);
    initMod.__initSchemaForTesting(db as any);
    cartSvc.__setCartTestDb(db as any);
    for (const k of ENV_KEYS) delete process.env[k];
    process.env.ORDER_MESSAGES_ENABLED = "1";
    process.env.OWNER_ORDERABILITY_PORTAL_ENABLED = "1";
    process.env.OWNER_DASHBOARD_ENABLED = "1";

    const now = new Date();
    const fresh = sqlTs(new Date(now.getTime() - DAY));
    for (const id of [A, B, C]) { seedProducer(db, id, { optIn: 0 }); seedProduct(db, id, `${id}-egg`, "Egg", fresh); }
    seedProducer(db, ON, { optIn: 1 });
    seedProduct(db, ON, `${ON}-egg`, "Egg", fresh);
    seedProducer(db, NOTVER, { optIn: 0, verified: 0 });
    seedProducer(db, NOITEMS, { optIn: 0 });
    seedProducer(db, OTHER, { optIn: 0 });
    seedProducer(db, OFFLIST, { optIn: 0 });
    const LISTED = [A, B, C, ON, NOTVER, NOITEMS, OTHER];
    setEnv(ALLOW_ENV, LISTED.map((id) => `rfb:${id}`).join(","));

    const featMod = require("./owner-features") as typeof import("./owner-features");
    const portalMod = require("./owner-portal") as typeof import("./owner-portal");
    const H = {
      valg: findRouteHandler(featMod.default, "/eier/:agentId/valg", "get"),
      salg: findRouteHandler(featMod.default, "/eier/:agentId/valg/salg", "post"),
      niva: findRouteHandler(featMod.default, "/eier/:agentId/valg/niva", "post"),
      sett: findRouteHandler(featMod.default, "/eier/:agentId/valg/sett", "post"),
      portal: findRouteHandler(portalMod.default, "/eier/:agentId/portal", "get"),
    };
    const reset = () => featMod.__resetOwnerFeaturesRateLimitForTesting();
    const page = async (id: string, query: Record<string, string> = {}) => {
      const r = await invoke(H.valg, makeReq(id, id, undefined, query));
      return { status: r.status, html: typeof r.body === "string" ? r.body : JSON.stringify(r.body) };
    };
    const card = (h: string) => {
      const i = h.indexOf(`<section class="ep-card" id="salg"`);
      return i < 0 ? "" : h.slice(i, h.indexOf("</section>", i) + "</section>".length);
    };
    /** Everything a choice can write for one owner (registry rows, the adapter column, audit, batch, level choice). */
    const stateOf = (id: string) => ({
      settings: db.prepare(`SELECT key, value_json, set_by, admin_locked FROM owner_feature_settings WHERE vertical = 'rfb' AND subject_id = ? ORDER BY key`).all(id),
      optIn: (db.prepare(`SELECT order_notifications_opt_in AS v FROM agents WHERE id = ?`).get(id) as any)?.v,
      audit: db.prepare(`SELECT key, old_json, new_json, actor FROM owner_feature_audit WHERE vertical = 'rfb' AND subject_id = ? ORDER BY id`).all(id),
      batches: db.prepare(`SELECT kind, level FROM owner_feature_change_batch WHERE vertical = 'rfb' AND subject_id = ? ORDER BY id`).all(id),
      level: (db.prepare(`SELECT level FROM owner_feature_level_choice WHERE vertical = 'rfb' AND subject_id = ?`).get(id) as any)?.level ?? null,
    });
    /** The registry keys/values only (settings rows + the orders.enabled column + audit key/new values). */
    const keysOf = (id: string) => {
      const s = stateOf(id);
      return { settings: s.settings, optIn: s.optIn, audit: (s.audit as any[]).map((r) => [r.key, r.new_json]) };
    };
    const totalWrites = () => (db.prepare(`SELECT (SELECT COUNT(*) FROM owner_feature_settings) + (SELECT COUNT(*) FROM owner_feature_audit)
      + (SELECT COUNT(*) FROM owner_feature_change_batch) + (SELECT COUNT(*) FROM owner_feature_level_choice) AS n`).get() as any).n
      + ":" + (db.prepare(`SELECT GROUP_CONCAT(id || '=' || COALESCE(order_notifications_opt_in, 'null')) AS s FROM (SELECT id, order_notifications_opt_in FROM agents ORDER BY id)`).get() as any).s;

    // ── AK7: flag off → «Mine valg» as before, the POST is not there ────────
    setEnv(FLAG, null);
    const IDS = [A, ON, NOTVER, NOITEMS];
    const before: Record<string, string> = {};
    for (const id of IDS) before[id] = (await page(id)).html;
    assertTrue(IDS.every((id) => !before[id].includes(`id="salg"`) && !before[id].includes("Slik vil du selge") && !before[id].includes("/valg/salg")),
      "AK7: flag unset → no «Slik vil du selge» on «Mine valg»");
    assertTrue(before[A].includes(`id="niva"`) && before[A].includes("Hvor aktiv vil du være?"), "AK7: flag unset → the level picker as today");
    for (const v of ["0", "Pilot", "true "]) {
      setEnv(FLAG, v);
      for (const id of IDS) assertEq((await page(id)).html, before[id], `AK7: ${FLAG}=${JSON.stringify(v)} — «Mine valg» for ${id} byte-identical to the flag unset`);
    }
    {
      const w0 = totalWrites();
      for (const v of [null, "0", "Pilot"]) {
        setEnv(FLAG, v);
        reset();
        const r = await invoke(H.salg, makeReq(A, A, { svar: "bestillinger" }));
        assertEq(r.status, 404, `AK7: ${FLAG}=${JSON.stringify(v)} → POST /valg/salg is 404`);
      }
      // pilot with the owner off the pilot list (OWNER_FEATURES_ALLOWED_SUBJECTS): 404.
      setEnv(FLAG, "pilot");
      setEnv(ALLOW_ENV, LISTED.filter((x) => x !== A).map((id) => `rfb:${id}`).join(","));
      reset();
      assertEq((await invoke(H.salg, makeReq(A, A, { svar: "bestillinger" }))).status, 404, "pilot: off the list → POST /valg/salg is 404");
      setEnv(ALLOW_ENV, LISTED.map((id) => `rfb:${id}`).join(","));
      // OWNER_DASHBOARD_ENABLED off (no owner shell): no card, POST 404.
      setEnv("OWNER_DASHBOARD_ENABLED", null);
      reset();
      assertEq((await invoke(H.salg, makeReq(A, A, { svar: "bestillinger" }))).status, 404, "shell off → POST /valg/salg is 404");
      assertTrue(!(await page(A)).html.includes(`id="salg"`), "shell off → no card on «Mine valg»");
      setEnv("OWNER_DASHBOARD_ENABLED", "1");
      assertEq(totalWrites(), w0, "AK7/pilot: refused POSTs wrote nothing");
    }

    setEnv(FLAG, "pilot");

    // ── AK3: an owner with orders on → answer 1, nothing written by the flag ─
    {
      const s0 = stateOf(ON);
      const w0 = totalWrites();
      const h = (await page(ON)).html;
      const c = card(h);
      assertTrue(c.includes(`data-sale-selected="bestillinger"`) && /data-sale-answer="bestillinger" aria-current="true"/.test(c), "AK3: orders already on → answer 1 is marked");
      assertTrue(!c.includes(`value="bestillinger"`) && c.includes(`value="kontakt"`), "AK3: orders on → only answer 3 has a button");
      assertTrue(!c.includes(`data-sale="missing"`), "gate: an owner who can take orders sees no «Dette mangler»");
      assertTrue(h.indexOf(`id="salg"`) < h.indexOf(`id="statistikk"`) && h.indexOf(`id="salg"`) < h.indexOf(`id="niva"`), "entry: the sale choice stands above the statistics and the level picker");
      assertEq(stateOf(ON), s0, "AK3: showing the page with the flag on changes no stored choice for an owner with orders on");
      assertEq(totalWrites(), w0, "AK3: …and writes nothing at all");
    }

    // ── AK3: answer 1 = level «Utnytte mulighetene» ──────────────────────────
    {
      const c0 = card((await page(A)).html);
      assertTrue(c0.includes(`data-sale-selected="kontakt"`) && c0.includes(`value="bestillinger"`) && !c0.includes(`data-sale="missing"`),
        "gate: ready owner with an orderable vare, orders off → answer 3 marked, answer 1 has a button, nothing missing");
      assertTrue(c0.includes(`action="/eier/${A}/valg/salg"`), "the form posts to /valg/salg");
      reset();
      const r = await invoke(H.salg, makeReq(A, A, { svar: "bestillinger" }));
      assertEq(r.status, 303, "AK3: answer 1 → 303");
      assertTrue(/^\/eier\/sc-a\/valg\?endret=\d+&ved=salg#salg$/.test(String(r.body?.__redirect)), `AK3: answer 1 → back to the card with the saved change (${r.body?.__redirect})`);
      reset();
      const rb = await invoke(H.niva, makeReq(B, B, { level: "utnytte_mulighetene", confirmed: "1" }));
      assertEq(rb.status, 303, "AK3: today's level picker on the twin → 303");
      const sa = stateOf(A);
      const sb = stateOf(B);
      assertEq(sa, sb, "AK3: answer 1 writes exactly what the level «Utnytte mulighetene» writes (settings, column, audit, batch, level choice)");
      assertEq(sa.optIn, 1, "AK3: answer 1 → orders.enabled is on (order_notifications_opt_in = 1)");
      assertTrue((sa.audit as any[]).some((x) => x.key === "orders.enabled" && x.new_json === "true"), "AK3: answer 1 → the orders.enabled audit row (the switch's key)");
      const h = (await page(A, { endret: String(r.body.__redirect).match(/endret=(\d+)/)![1], ved: "salg" })).html;
      const c1 = card(h);
      assertTrue(c1.includes(`data-sale-selected="bestillinger"`) && c1.includes("mv-toast-ok"), "AK3: after answer 1 the card marks it and shows the saved message in the card");
      // The same answer again: no change, nothing written.
      const w0 = totalWrites();
      reset();
      const again = await invoke(H.salg, makeReq(A, A, { svar: "bestillinger" }));
      assertEq(again.body?.__redirect, `/eier/${A}/valg?melding=ingen_endring&ved=salg#salg`, "AK3: the same answer again → «Ingen endring»");
      assertEq(totalWrites().split(":")[1], w0.split(":")[1], "AK3: …and no registry value changes");
    }

    // ── AK3: answer 3 = switch off (keys) = level «Minst mulig» (all) ────────
    {
      reset();
      const ra = await invoke(H.salg, makeReq(A, A, { svar: "kontakt" }));
      assertTrue(/^\/eier\/sc-a\/valg\?endret=\d+&ved=salg#salg$/.test(String(ra.body?.__redirect)), "AK3: answer 3 → back to the card");
      reset();
      await invoke(H.niva, makeReq(B, B, { level: "minst_mulig", confirmed: "1" }));
      assertEq(stateOf(A), stateOf(B), "AK3: answer 3 writes exactly what the level «Minst mulig» writes");
      // C: today's switch on, then off (the «Ta imot bestillinger» row).
      reset();
      await invoke(H.niva, makeReq(C, C, { level: "utnytte_mulighetene", confirmed: "1" }));
      reset();
      const off = await invoke(H.sett, makeReq(C, C, { key: "orders.enabled", value: "false", confirmed: "1" }));
      assertEq(off.status, 303, "AK3: today's switch off on the twin → 303");
      assertEq(keysOf(A), keysOf(C), "AK3: answer 3 writes the same registry keys and values as turning «Ta imot bestillinger» off");
      assertEq(stateOf(A).optIn, 0, "AK3: answer 3 → orders.enabled off");
      const c = card((await page(A)).html);
      assertTrue(c.includes(`data-sale-selected="kontakt"`), "AK3: after answer 3 the card marks it");
    }

    // ── gate: what is missing, only real reasons ─────────────────────────────
    {
      const c = card((await page(NOTVER)).html);
      assertTrue(c.includes(`<p>${T.missingIntro}</p>`), "gate: not verified → «Du kan ikke ta imot bestillinger ennå. Dette mangler:»");
      assertTrue(c.includes(`<li data-sale-missing="1">${rs.ORDER_REQUIREMENT_TEXTS.owner_not_verified.no}</li>`), "gate: not verified → the «ikke verifisert» line");
      assertTrue(!c.includes(rs.ORDER_REQUIREMENT_TEXTS.order_email_missing.no) && !c.includes(rs.ORDER_REQUIREMENT_TEXTS.order_email_suppressed.no),
        "gate: no line for a requirement that is met (the order address)");
      assertTrue(c.includes(`data-sale-no-items="1">${T.noItems}`) && c.includes(`>${T.noItemsButton}</a>`), "gate: no varer → «Du har ingen varer…» + «Gå til varene»");
      assertTrue(!c.includes(`value="bestillinger"`), "gate: a hard requirement missing → no button for answer 1");
      assertTrue(!c.includes("Dette valget kan ikke endres nå."), "F9: the bare «Dette valget kan ikke endres nå.» is not on the card");
      const w0 = totalWrites();
      reset();
      const r = await invoke(H.salg, makeReq(NOTVER, NOTVER, { svar: "bestillinger" }));
      assertEq([r.status, r.body?.__redirect], [303, `/eier/${NOTVER}/valg#salg`], "gate: answer 1 while not ready → back to the card (which lists what is missing)");
      assertEq(totalWrites(), w0, "gate: answer 1 while not ready writes nothing (order gate unchanged)");

      const n = card((await page(NOITEMS)).html);
      assertTrue(n.includes(`data-sale-no-items="1"`) && !n.includes(`data-sale-missing="1"`), "gate: ready but no varer → only the «ingen varer» line");
      assertTrue(n.includes(`href="/eier/${NOITEMS}/varer">${T.noItemsButton}</a>`), "gate: «Gå til varene» goes to «Varer» (the same target as «Mine valg»'s own items link)");
      assertTrue(n.includes(`value="bestillinger"`), "gate: no varer is not a hard requirement today → answer 1 can still be chosen (as the level)");
      const on = card((await page(ON)).html);
      assertTrue(!on.includes(T.noItems), "gate: «ingen varer» is not said when the owner has an orderable vare");
    }

    // ── auth: same checks as the other «Mine valg» POSTs ─────────────────────
    {
      const w0 = totalWrites();
      reset();
      const nos = await invoke(H.salg, makeReq(NOITEMS, null, { svar: "bestillinger" }));
      assertEq(nos.status, 401, "auth: no session → 401");
      reset();
      const idor = await invoke(H.salg, makeReq(NOITEMS, OTHER, { svar: "bestillinger" }));
      assertEq(idor.status, 403, "auth: another producer's session → 403 (no IDOR)");
      reset();
      const xs = await invoke(H.salg, makeReq(NOITEMS, NOITEMS, { svar: "bestillinger" }, {}, "https://evil.example"));
      assertEq(xs.status, 403, "auth: cross-site POST → 403");
      reset();
      const off = await invoke(H.salg, makeReq(OFFLIST, OFFLIST, { svar: "bestillinger" }));
      assertEq(off.status, 404, "auth: off the allowlist → 404");
      for (const bad of ["nettbutikk", "__proto__", "", "kontakt,bestillinger"]) {
        reset();
        const r = await invoke(H.salg, makeReq(NOITEMS, NOITEMS, { svar: bad }));
        assertEq(r.body?.__redirect, `/eier/${NOITEMS}/valg?melding=ugyldig&ved=salg#salg`, `auth: unknown answer ${JSON.stringify(bad)} → «ugyldig»`);
      }
      reset();
      const none = await invoke(H.salg, makeReq(NOITEMS, NOITEMS, {}));
      assertEq(none.body?.__redirect, `/eier/${NOITEMS}/valg?melding=ugyldig&ved=salg#salg`, "auth: no answer → «ugyldig»");
      assertEq(totalWrites(), w0, "auth: refused and invalid POSTs write nothing");
      const msg = card((await page(NOITEMS, { melding: "ugyldig", ved: "salg" })).html);
      assertTrue(msg.includes("Verdien er ikke gyldig."), "auth: the «ugyldig» message stands in the card (T5 anchor)");
    }

    // ── step 2 of «Kom i gang» goes to the sale choice ──────────────────────
    {
      const r = await invoke(H.portal, makeReq(NOITEMS, NOITEMS));
      const h = String(r.body);
      seedProduct(db, NOITEMS, `${NOITEMS}-egg`, "Egg", fresh);
      const h2 = String((await invoke(H.portal, makeReq(NOITEMS, NOITEMS))).body);
      assertTrue(h.includes(`id="kom-i-gang"`) || h2.includes(`id="kom-i-gang"`), "step2: «Kom i gang» is shown");
      assertTrue(h2.includes(`href="/eier/${NOITEMS}/valg#salg"`) && h2.includes(">Velg hvordan du vil selge</a>"), "step2: «Velg hvordan du vil selge» → «Mine valg» #salg");
      assertTrue(!h2.includes("valg#valg-orders.enabled"), "step2: no longer the bare «Ta imot bestillinger» row");
    }
  } catch (err: any) {
    failed++;
    failures.push(`✗ unexpected error: ${String(err?.stack || err)}`);
  } finally {
    console.log = prevLog;
    cartSvc.__setCartTestDb(null);
    for (const k of ENV_KEYS) { if (prevEnv[k] === undefined) delete process.env[k]; else process.env[k] = prevEnv[k]; }
    if (prevDb) initMod.__setDbForTesting(prevDb);
    try { db.close(); } catch { /* ignore */ }
  }

  return { passed, failed, failures };
}

if (require.main === module) {
  runOwnerSaleChoiceTests({ log: true }).then((r) => {
    console.info(`\n${r.passed} passed, ${r.failed} failed`);
    for (const f of r.failures) console.info(f);
    process.exit(r.failed ? 1 : 0);
  });
}
