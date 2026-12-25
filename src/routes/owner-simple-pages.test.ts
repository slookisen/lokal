/**
 * owner-simple-pages.test.ts — dev-request
 * 2026-11-29-eiersider-enklere-kom-i-gang-og-innstillinger, skive 1+2:
 * «Kom i gang» on «Oversikt», a shorter «Oversikt» and the «Profil» page,
 * behind OWNER_SIMPLE_PAGES_ENABLED (off / pilot / 1).
 *
 *   unit   texts verbatim (tekstpakke section 1 + the T5 corrections), the
 *          pure view, the flag modes, no fixed width in the card's CSS
 *          (375 px), no style= / on*= / script in the card.
 *   AK2    an owner without varer and with orders off sees «Kom i gang» with
 *          the right step 1 for each situation (forslag hentet → «Se over
 *          varene»; nettside lagret → «Hent varer fra nettsiden min»; neither
 *          → «Legg inn en vare»); «Alt er i orden» is absent for an owner who
 *          cannot take orders, present after contact-only (level «Minst
 *          mulig» or «Lukk dette kortet»), and for an owner who can.
 *   ready  «Du er klar» exactly once, then the normal overview.
 *   short  with the flag on: no profile form, no «Alt i eierportalen», no
 *          change log on «Oversikt»; «Endre profilen din» → «Profil»; «Profil»
 *          has «Profilen din», the form and «Dette har endret seg».
 *   AK7    flag unset / "0" / "Pilot" / pilot with the owner off the list:
 *          portal byte-identical; «Profil» is not a route (next()); the
 *          close POST is 404.
 *   pilot  `pilot` turns it on only for owners on the pilot list.
 *
 * Real routers on the production schema in an in-memory DB (same harness as
 * owner-overview-t15b). Exported runOwnerSimplePagesTests({log}); wired into
 * tests/test.ts. Standalone: npx tsx src/routes/owner-simple-pages.test.ts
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
  FLAG, ALLOW_ENV, "RFB_ORGANIC_CLAIM_GATE", "RFB_ORGANIC_OWNER_GATE", "OWNER_DASHBOARD_ENABLED", "OWNER_VERIFIED_OWNER_GATE_ENABLED", "ORDER_MESSAGES_ENABLED", "OWNER_UNIFIED_SESSION_ENABLED",
  "OWNER_ORDERABILITY_PORTAL_ENABLED", "PAYMENTS_ENABLED", "PAYMENTS_ALLOWED_AGENT_IDS", "STRIPE_SECRET_KEY",
  "OWNER_PAUSE_ENABLED", "OWNER_FEATURES_ENFORCE", "STOCK_SOFT_EXPIRY_ENABLED", "PRODUCT_IMPORT_ENABLED",
  "PRODUCT_PREFETCH_OWNER_ENABLED", "PRODUCT_IMPORT_OUTREACH_ENABLED", "OWNER_FEATURE_TIERS", "OWNER_BETA_MODE",
];
const ADD = "sp-add";
const WEB = "sp-web";
const READY = "sp-ready";
const CONTACT = "sp-contact";
const CLOSE = "sp-close";
const SELLS = "sp-sells";
const OFFLIST = "sp-offlist";
const DAY = 86_400_000;

function sqlTs(d: Date): string {
  return d.toISOString().slice(0, 19).replace("T", " ");
}

function seedProducer(db: Database.Database, id: string, o: { website: boolean; optIn: 0 | 1 }): void {
  const site = o.website ? `https://www.${id}.example.no/butikk` : null;
  db.prepare(
    `INSERT INTO agents
       (id, name, description, provider, contact_email, url, role, api_key, lat, lng, city,
        categories, tags, trust_score, is_active, is_verified, origin, vertical_id, catalog_hidden, claimed_at,
        order_notifications_opt_in)
     VALUES (?, ?, 'Testprodusent.', 'test', ?, ?, 'producer', ?, 59.9139, 10.7522, 'Oslo', '["vegetables"]', '[]', 0.7, 1, 1, 'discovery', 'rfb', 0, '2026-10-01T00:00:00.000Z', ?)`,
  ).run(id, `Enkelgard ${id}`, `post@${id}.example.no`, `https://${id}.example.no`, `key-${id}`, o.optIn);
  db.prepare(
    `INSERT INTO agent_knowledge (agent_id, email, website, about, verification_status, verified_second_line)
     VALUES (?, ?, ?, 'Liten familiegård.', 'verified', 0)`,
  ).run(id, `post@${id}.example.no`, site);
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

function count(h: string, needle: string): number {
  return h.split(needle).length - 1;
}

export async function runOwnerSimplePagesTests(opts: { log?: boolean } = {}): Promise<TestSummary> {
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
      const msg = `✗ ${label}\n    first difference at ${at}\n    expected: …${e.slice(Math.max(0, at - 60), at + 120)}\n    actual:   …${a.slice(Math.max(0, at - 60), at + 120)}`;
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

  const gsMod = require("../owner-ui/get-started") as typeof import("../owner-ui/get-started");
  const ovr = require("../owner-ui/overview") as typeof import("../owner-ui/overview");
  const G = gsMod.OWNER_GET_STARTED_TEXTS;

  // ── Unit: texts (tekstpakke section 1 with the T5 corrections) ───────────
  assertEq([G.title, G.status.notYet, G.status.onNoItems, G.status.contactOnly],
    ["Kom i gang", "Kundene finner deg, men de kan ikke bestille ennå.", "Bestillinger er på, men ingen varer kan bestilles ennå.",
      "Kundene finner deg og tar kontakt med deg. Du trenger ikke gjøre noe mer."], "unit: title and status sentences verbatim");
  assertEq([G.step1Website.button, G.step1Ready.button, G.step1Add.button, G.step2Button, G.step2Locked, G.optOutButton],
    ["Hent varer fra nettsiden min", "Se over varene", "Legg inn en vare", "Velg hvordan du vil selge", "Gjør steg 1 først.", "Lukk dette kortet"],
    "unit: button texts (T5: «Hent varer…», not «…produkter…»)");
  assertEq([G.readyTitle, G.readyBody], ["Du er klar", "Du er klar. Kundene kan bestille varene dine, og du får e-post for hver bestilling."], "unit: «Du er klar» verbatim");
  const allText = JSON.stringify(G);
  assertTrue(!allText.includes("Se hvordan e-posten ser ut"), "unit: T5 — step 3 has no button");
  assertTrue(!/produkt/i.test(allText) && !/ordre/i.test(allText), "unit: «varer»/«bestilling», never «produkter»/«ordre» in the new texts");
  assertTrue(!/14|på vent/.test(allText), "unit: T5 — nothing about the 14-day e-mail or «på vent»");
  assertEq([ovr.OWNER_OVERVIEW_TEXTS.editProfile], ["Endre profilen din"], "unit: «Endre profilen din» verbatim");

  // ── Unit: the pure view ─────────────────────────────────────────────────
  const add = { kind: "add" as const, href: "/eier/x/varer" };
  const base = {
    ordersEnabled: false, orderableCount: 0, orderPortReady: true, hasItems: false, contactOnlyChosen: false,
    dismissed: false, readyShown: false, step1: add, step2Href: "/eier/x/valg#valg-orders.enabled",
  };
  const v0 = gsMod.ownerGetStartedView(base);
  assertTrue(v0.kind === "card" && v0.status === "not_yet" && !v0.step1Done && !v0.step2Done, "view: no varer, orders off → the card, step 1 open");
  assertTrue(!gsMod.ownerAllClearAllowed(base), "view: no varer, orders off → «Alt er i orden» not allowed");
  assertTrue(gsMod.ownerAllClearAllowed({ ...base, contactOnlyChosen: true }) && gsMod.ownerAllClearAllowed({ ...base, dismissed: true }),
    "view: contact-only (level or closed card) → allowed");
  const onNo = gsMod.ownerGetStartedView({ ...base, ordersEnabled: true, hasItems: true });
  assertTrue(onNo.kind === "card" && onNo.status === "on_no_items" && onNo.step2Done, "view: orders on, nothing orderable → «…ingen varer kan bestilles ennå»");
  assertTrue(!gsMod.ownerAllClearAllowed({ ...base, ordersEnabled: true, orderableCount: 2, orderPortReady: false }),
    "view: the order port refuses (isEligibleForRealOrder false) → cannot take orders");
  assertEq(gsMod.ownerGetStartedView({ ...base, ordersEnabled: true, orderableCount: 1, hasItems: true }).kind, "ready_once", "view: can take orders → «Du er klar» once");
  assertEq(gsMod.ownerGetStartedView({ ...base, ordersEnabled: true, orderableCount: 1, hasItems: true, readyShown: true }).kind, "none", "view: …then nothing");
  assertEq(gsMod.ownerGetStartedView({ ...base, dismissed: true }).kind, "none", "view: closed → no card");
  const cardHtml = gsMod.renderOwnerGetStarted("x", v0);
  assertTrue(cardHtml.includes(">Gjør steg 1 først.<") && !cardHtml.includes(G.step2Button), "render: step 2 greyed with «Gjør steg 1 først.» while step 1 is open");
  assertTrue(!cardHtml.includes(G.step3Body), "render: step 3 only once orders are on");
  const onHtml = gsMod.renderOwnerGetStarted("x", onNo);
  {
    const at3 = onHtml.indexOf(`data-step="3"`);
    const li3 = at3 < 0 ? "" : onHtml.slice(at3, onHtml.indexOf("</li>", at3));
    assertTrue(li3.includes(G.step3Body) && !li3.includes("ep-btn") && !li3.includes("<a ") && !li3.includes("<button"), "render: step 3 shown with orders on, without a button (T5)");
  }
  assertTrue(!/\son[a-z]+\s*=/i.test(cardHtml + onHtml) && !/\sstyle="/.test(cardHtml + onHtml) && !/<script/i.test(cardHtml + onHtml), "render: no on*=, no style=, no script");
  // 375 px: no fixed width anywhere in the card's CSS.
  assertTrue(!/(^|[^-])width\s*:/.test(gsMod.OWNER_GET_STARTED_CSS) && !/\d{3,}px/.test(gsMod.OWNER_GET_STARTED_CSS), "375 px: no fixed width in the card CSS");
  const tk = require("../owner-ui/tokens") as typeof import("../owner-ui/tokens");
  const tokenNames = new Set(tk.OWNER_TOKENS.map((t) => t.name));
  assertEq([...gsMod.OWNER_GET_STARTED_CSS.matchAll(/var\(--([\w-]+)\)/g)].map((m) => m[1]).filter((n) => !tokenNames.has(n)), [], "unit: every colour is a T6 token");

  // ── Unit: flag modes ────────────────────────────────────────────────────
  const envOf = (o: Record<string, string>) => o as unknown as NodeJS.ProcessEnv;
  assertEq(["", "0", "Pilot", "pilot ", "yes"].map((v) => gsMod.ownerSimplePagesEnabledFor("p1", envOf({ [FLAG]: v, [ALLOW_ENV]: "rfb:p1" }))), [false, false, false, false, false],
    "flag: anything but 1/true/pilot is off");
  assertEq([gsMod.ownerSimplePagesEnabledFor("p1", envOf({ [FLAG]: "pilot", [ALLOW_ENV]: "rfb:p1" })), gsMod.ownerSimplePagesEnabledFor("p2", envOf({ [FLAG]: "pilot", [ALLOW_ENV]: "rfb:p1" })),
    gsMod.ownerSimplePagesEnabledFor("p2", envOf({ [FLAG]: "1" }))], [true, false, true], "flag: pilot = only the pilot list; 1 = everyone");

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
  function makeReq(id: string, tokenOf: string | null, body?: any): any {
    const headers: Record<string, string> = { host: "rettfrabonden.com" };
    if (tokenOf) headers.authorization = `Bearer tok-${tokenOf}`;
    if (body) headers.origin = "https://rettfrabonden.com";
    return {
      method: body ? "POST" : "GET", url: "/", path: "/", originalUrl: "/",
      params: { agentId: id }, body, query: {}, headers, cookies: {},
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
    process.env.PRODUCT_IMPORT_ENABLED = "1";
    process.env.PRODUCT_PREFETCH_OWNER_ENABLED = "1";

    const now = new Date();
    seedProducer(db, ADD, { website: false, optIn: 0 });
    seedProducer(db, WEB, { website: true, optIn: 0 });
    seedProducer(db, READY, { website: true, optIn: 0 });
    seedProducer(db, CONTACT, { website: false, optIn: 0 });
    seedProducer(db, CLOSE, { website: false, optIn: 0 });
    seedProducer(db, SELLS, { website: false, optIn: 1 });
    seedProducer(db, OFFLIST, { website: false, optIn: 0 });
    seedProduct(db, SELLS, "s-egg", "Egg", sqlTs(new Date(now.getTime() - DAY)));
    // READY: an owner fetch with two open suggestions (the «varer klare» card's data).
    const at = sqlTs(new Date(now.getTime() - 60_000));
    db.prepare(
      `INSERT INTO product_import_runs (id, mode, status, params_json, profiles_total, agent_id, campaign, outcome, created_at, finished_at)
       VALUES ('sp-run-1', 'owner_fetch', 'completed', ?, 1, ?, 'owner-prefetch', 'ok', ?, ?)`,
    ).run(JSON.stringify({ website: `https://www.${READY}.example.no/butikk` }), READY, at, at);
    ["Honning", "Syltetøy"].forEach((n, i) => db.prepare(
      `INSERT INTO product_import_candidates (id, run_id, agent_id, position, name, name_norm, price_nok, price_text, unit, price_is_from, price_excl_vat, tier, rules_json, fetched_at, status, diff_kind, created_at)
       VALUES (?, 'sp-run-1', ?, ?, ?, ?, 50, '50 kr', 'stk', 0, 0, 'structured', '[]', ?, 'pending', NULL, ?)`,
    ).run(`sp-run-1-c${i}`, READY, i, n, n.toLowerCase(), at, at));
    // CONTACT: the owner chose the contact-only level («Minst mulig»).
    db.prepare(`INSERT INTO owner_feature_level_choice (vertical, subject_id, level, chosen_at, actor_detail, batch_id) VALUES ('rfb', ?, 'minst_mulig', ?, NULL, NULL)`)
      .run(CONTACT, now.toISOString());
    setEnv(ALLOW_ENV, [ADD, WEB, READY, CONTACT, CLOSE, SELLS].map((id) => `rfb:${id}`).join(","));

    const portalMod = require("./owner-portal") as typeof import("./owner-portal");
    const H = {
      portal: findRouteHandler(portalMod.default, "/eier/:agentId/portal", "get"),
      profil: findRouteHandler(portalMod.default, "/eier/:agentId/profil", "get"),
      lukk: findRouteHandler(portalMod.default, "/eier/:agentId/kom-i-gang/lukk", "post"),
    };
    // The pickup field's min is "now" to the minute, so it is masked like the key: two snapshots taken
    // across a minute boundary differ (determinism gate, run 51704560362). Same mask as owner-shell-t15a.
    const noIdem = (h: string) => h
      .replace(/name="idem" value="[^"]*"/g, `name="idem" value="*"`)
      .replace(/name="pickup_time" min="[^"]*"/g, `name="pickup_time" min="*"`);
    const page = async (h: Function, id: string) => {
      const r = await invoke(h, makeReq(id, id));
      return { status: r.status, html: typeof r.body === "string" ? noIdem(r.body) : JSON.stringify(r.body) };
    };
    const IDS = [ADD, WEB, READY, CONTACT, CLOSE, SELLS, OFFLIST];
    const snapshot = async () => {
      const out: Record<string, { status: number; html: string }> = {};
      for (const id of IDS) {
        out[`portal:${id}`] = await page(H.portal, id);
        out[`profil:${id}`] = await page(H.profil, id);
      }
      return out;
    };
    const readyRows = () => (db.prepare("SELECT COUNT(*) AS n FROM owner_get_started").get() as { n: number }).n;

    // ── AK7: flag off → pages as before ─────────────────────────────────────
    setEnv(FLAG, null);
    const before = await snapshot();
    assertTrue(IDS.every((id) => before[`profil:${id}`].html.includes(`"__next":true`)), "AK7: flag unset → /profil is not a route (next())");
    assertTrue(IDS.every((id) => !before[`portal:${id}`].html.includes(`id="kom-i-gang"`) && !before[`portal:${id}`].html.includes("/profil")),
      "AK7: flag unset → no «Kom i gang», no link to /profil");
    assertTrue(before[`portal:${ADD}`].html.includes(`id="ep-profile-form"`) && before[`portal:${ADD}`].html.includes(`data-ov="parts"`)
      && before[`portal:${ADD}`].html.includes("<h2>Endringslogg</h2>") && before[`portal:${ADD}`].html.includes("Alt er i orden. Du har ingenting som venter."),
      "AK7: flag unset → «Oversikt» keeps the form, the parts, the change log and «Alt er i orden» (as today)");
    for (const v of ["0", "Pilot", "true "]) {
      setEnv(FLAG, v);
      const snap = await snapshot();
      for (const k of Object.keys(before)) assertEq(snap[k], before[k], `AK7: ${FLAG}=${JSON.stringify(v)} — ${k} byte-identical to the flag unset`);
    }
    setEnv(FLAG, null);
    assertEq((await invoke(H.lukk, makeReq(ADD, ADD, {}))).status, 404, "AK7: flag off → the close POST is 404");
    assertEq(readyRows(), 0, "AK7: flag off → nothing written");

    // ── pilot: only owners on the pilot list ────────────────────────────────
    setEnv(FLAG, "pilot");
    setEnv(ALLOW_ENV, [WEB, READY, CONTACT, CLOSE, SELLS].map((id) => `rfb:${id}`).join(","));
    {
      const offList = await page(H.portal, ADD);
      const onList = await page(H.portal, WEB);
      assertTrue(!offList.html.includes(`id="kom-i-gang"`) && onList.html.includes(`id="kom-i-gang"`), "pilot: on the list → «Kom i gang»; off the list → not");
      assertTrue((await page(H.profil, ADD)).html.includes(`"__next":true`), "pilot: off the list → /profil is not a route");
    }
    setEnv(ALLOW_ENV, [ADD, WEB, READY, CONTACT, CLOSE, SELLS].map((id) => `rfb:${id}`).join(","));

    // ── AK2: step 1 follows the owner's situation ───────────────────────────
    const gsBlock = (h: string) => {
      const i = h.indexOf(`<section class="ep-card" id="kom-i-gang"`);
      return i < 0 ? "" : h.slice(i, h.indexOf("</section>", i) + "</section>".length);
    };
    {
      const a = (await page(H.portal, ADD)).html;
      const b = gsBlock(a);
      assertTrue(b.includes(`data-gs-status="not_yet"`) && b.includes(`>${G.status.notYet}<`), "AK2 add: status «Kundene finner deg, men de kan ikke bestille ennå.»");
      assertTrue(b.includes(`data-step1="add"`) && b.includes(`>Legg inn den første varen din<`) && b.includes(`>Legg inn en vare</a>`), "AK2 add: step 1 «Legg inn en vare»");
      assertTrue(b.includes(`data-locked="1"`) && b.includes(`>Gjør steg 1 først.<`), "AK2 add: step 2 greyed");
      assertTrue(!b.includes(`data-step="3"`), "AK2 add: no step 3 with orders off");
      assertTrue(b.includes(`>${G.optOut}<`) && b.includes(`action="/eier/${ADD}/kom-i-gang/lukk"`) && b.includes(">Lukk dette kortet</button>"), "AK2 add: «Hvis du ikke vil selge her» + «Lukk dette kortet»");
      assertTrue(!a.includes("Alt er i orden. Du har ingenting som venter."), "AK2: «Alt er i orden» absent for an owner who cannot take orders");
      assertTrue(a.indexOf(`id="kom-i-gang"`) < a.indexOf(`id="oversikt"`), "AK2: «Kom i gang» is at the top of «Oversikt»");

      const w = (await page(H.portal, WEB)).html;
      const wb = gsBlock(w);
      assertTrue(wb.includes(`data-step1="website"`) && wb.includes(`>Hent varene dine fra nettsiden din<`)
        && wb.includes(`Vi kan lese varer og priser fra www.${WEB}.example.no og legge dem klare til deg.`)
        && wb.includes(`action="/eier/${WEB}/produktimport/hent"`) && wb.includes(">Hent varer fra nettsiden min</button>")
        && wb.includes(`action="/eier/${WEB}/produktimport/ikke-na"`), "AK2 website: step 1 «Hent varer fra nettsiden min» (today's offer, same POST)");
      assertTrue(!w.includes(`data-product-import-offer="1"`), "AK2 website: the separate offer card is not repeated above");
      assertTrue(!w.includes("Alt er i orden. Du har ingenting som venter."), "AK2 website: no «Alt er i orden»");

      const r = (await page(H.portal, READY)).html;
      const rb = gsBlock(r);
      assertTrue(rb.includes(`data-step1="ready"`) && rb.includes(">Varene dine ligger klare<")
        && /Vi har hentet 2 varer fra www\.sp-ready\.example\.no (i dag|i går|\d{1,2}\. [a-zæøå]+)\. Se over dem og velg hvilke som skal vises på profilen din\./.test(rb)
        && rb.includes(`href="/eier/${READY}/produktimport/sp-run-1"`) && rb.includes(">Se over varene</a>")
        && rb.includes(`action="/eier/${READY}/produktimport/kort-ikke-na"`), "AK2 ready: step 1 «Se over varene» from the fetched suggestions");
      assertTrue(!r.includes(`data-product-import-ready="1"`), "AK2 ready: the separate «varer klare» card is not repeated above");
    }

    // ── AK2: contact-only may say «Alt er i orden» ──────────────────────────
    {
      const c = (await page(H.portal, CONTACT)).html;
      assertTrue(gsBlock(c).includes(`data-gs-status="contact_only"`) && gsBlock(c).includes(`>${G.status.contactOnly}<`), "contact-only (level): status «…Du trenger ikke gjøre noe mer.»");
      assertTrue(c.includes("Alt er i orden. Du har ingenting som venter."), "AK2: contact-only (level) → «Alt er i orden» shown");
      const before = (await page(H.portal, CLOSE)).html;
      assertTrue(!before.includes("Alt er i orden") && before.includes(`id="kom-i-gang"`), "close: before → card, no «Alt er i orden»");
      const xsite = await invoke(H.lukk, { ...makeReq(CLOSE, CLOSE, {}), headers: { host: "rettfrabonden.com", authorization: `Bearer tok-${CLOSE}`, origin: "https://evil.example" },
        get(n: string) { return ({ host: "rettfrabonden.com", origin: "https://evil.example" } as Record<string, string>)[n.toLowerCase()]; } });
      assertEq(xsite.status, 403, "close: a cross-site POST is refused");
      assertEq((await invoke(H.lukk, makeReq(CLOSE, null, {}))).status, 303, "close: no session → login redirect");
      assertEq(readyRows(), 0, "close: refused POSTs write nothing");
      const ok = await invoke(H.lukk, makeReq(CLOSE, CLOSE, {}));
      assertEq([ok.status, ok.body?.__redirect], [303, `/eier/${CLOSE}/portal`], "close: «Lukk dette kortet» → 303 to «Oversikt»");
      const after = (await page(H.portal, CLOSE)).html;
      assertTrue(!after.includes(`id="kom-i-gang"`) && after.includes("Alt er i orden. Du har ingenting som venter."), "close: after → no card; contact-only → «Alt er i orden»");
      const other = await invoke(H.lukk, makeReq(ADD, CLOSE, {}));
      assertTrue(other.status !== 303 || String(other.body?.__redirect).indexOf(`/eier/${ADD}/portal`) < 0 || gsBlock((await page(H.portal, ADD)).html) !== "",
        "close: another producer's session cannot close the card");
      assertTrue(gsBlock((await page(H.portal, ADD)).html) !== "", "close: the other owner's card is still there");
    }

    // ── ready: «Du er klar» once, then the normal overview ──────────────────
    {
      const first = (await page(H.portal, SELLS)).html;
      assertTrue(first.includes(`data-gs="ready"`) && first.includes(">Du er klar<") && first.includes(`>${G.readyBody}<`), "ready: «Du er klar» the first time");
      assertTrue(first.includes("Alt er i orden. Du har ingenting som venter."), "ready: an owner who can take orders → «Alt er i orden»");
      const second = (await page(H.portal, SELLS)).html;
      assertTrue(!second.includes(`data-gs="ready"`) && !second.includes(`id="kom-i-gang"`), "ready: not again the second time");
    }

    // ── short «Oversikt» and «Profil» ───────────────────────────────────────
    {
      const o = (await page(H.portal, ADD)).html;
      assertTrue(!o.includes(`id="ep-profile-form"`) && !o.includes(`data-ov="parts"`) && !o.includes("Endringslogg") && !o.includes("<h2>Statistikk</h2>"),
        "short: no profile form, no «Alt i eierportalen», no change log, no second stats card on «Oversikt»");
      assertEq(count(o, `data-ov="stats"`), 1, "short: statistics in one place");
      assertTrue(o.includes(`data-ov="stats-link"><a class="ow-ov-link" href="/eier/${ADD}/statistikk">Statistikk</a>`), "short: the stats card links to «Statistikk»");
      assertTrue(o.includes(`<a href="/eier/${ADD}/profil">Endre profilen din</a>`) && o.lastIndexOf("Endre profilen din") > o.indexOf(`data-ov="help"`), "short: «Endre profilen din» at the bottom");
      assertTrue(o.includes(`href="/eier/${ADD}/profil"`) && o.includes(">Profil</a>"), "short: Mer → Profil goes to /profil");
      assertTrue(!/<script/i.test(o.slice(o.indexOf(`id="innhold"`))), "short: no script on «Oversikt»");
      const p = await page(H.profil, ADD);
      assertEq(p.status, 200, "profil: 200 for the owner");
      const ph = p.html;
      assertTrue(ph.indexOf("<h2>Profilen din</h2>") >= 0 && ph.indexOf("<h2>Profilen din</h2>") < ph.indexOf("<h2>Dette har endret seg</h2>"),
        "profil: «Profilen din», then «Dette har endret seg»");
      assertTrue(ph.includes(`id="ep-profile-form"`) && ph.includes(`action="/eier/${ADD}/save"`) && ph.includes(`id="ep-audit"`) && ph.includes(`data-ov="parts"`),
        "profil: the form, the change log and the link cards");
      assertTrue(/<a class="ow-more-item" href="\/eier\/sp-add\/profil" aria-current="page">Profil<\/a>/.test(ph), "profil: Mer → Profil is the current page");
      assertTrue(!ph.includes(`id="kom-i-gang"`) && !ph.includes(`id="oversikt"`), "profil: no «Kom i gang» / overview");
      const nos = await invoke(H.profil, makeReq(ADD, null));
      assertEq([nos.status, nos.body?.__redirect], [302, `/eier/${ADD}`], "profil: no session → login");
      const oth = await invoke(H.profil, makeReq(ADD, WEB));
      assertEq(oth.status, 403, "profil: another producer → 403");
    }

    // ── B1 (lokal#1752 r1): /save and /org-nr redirect via one helper ───────
    {
      const saveH = findRouteHandler(portalMod.default, "/eier/:agentId/save", "post");
      const orgH = findRouteHandler(portalMod.default, "/eier/:agentId/org-nr", "post");
      const prevFetch = globalThis.fetch;
      globalThis.fetch = (async () => ({ ok: true, status: 200, json: async () => ({}) })) as unknown as typeof fetch;
      setEnv("RFB_ORGANIC_CLAIM_GATE", "1");
      setEnv("RFB_ORGANIC_OWNER_GATE", "1");
      try {
        for (const [on, dest] of [[true, "profil"], [false, "portal"]] as const) {
          setEnv(FLAG, on ? "1" : null);
          const s = await invoke(saveH, makeReq(ADD, ADD, { field_about: "Ny tekst" }));
          assertEq([s.status, s.body?.__redirect], [303, `/eier/${ADD}/${dest}?status=saved`], `B1: /save flag ${on ? "on" : "off"} → /${dest}`);
          const o = await invoke(orgH, makeReq(ADD, ADD, { org_nr: "12345" }));
          assertEq([o.status, o.body?.__redirect], [303, `/eier/${ADD}/${dest}?organic=1&orgnr=invalid`], `B1: /org-nr flag ${on ? "on" : "off"} → /${dest}`);
        }
      } finally {
        globalThis.fetch = prevFetch;
        setEnv("RFB_ORGANIC_CLAIM_GATE", null);
        setEnv("RFB_ORGANIC_OWNER_GATE", null);
        setEnv(FLAG, null);
      }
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
  runOwnerSimplePagesTests({ log: true }).then((r) => {
    console.info(`\n${r.passed} passed, ${r.failed} failed`);
    for (const f of r.failures) console.info(f);
    process.exit(r.failed ? 1 : 0);
  });
}
