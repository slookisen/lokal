/**
 * owner-product-import-ready-card.test.ts — dev-request 2026-11-29-rfb-varer-klare-ved-forste-innlogging,
 * slice 2 (point 1 the card «Varene dine er hentet», point 7 the e-mail line).
 *
 *   AK1  a verified owner with pending suggestions (owner/takeover fetch, or a campaign list) sees the card
 *        without the e-mail link and reaches the suggestions page (token-less, session only); an owner without
 *        suggestions does not; a non-verified user never does and never gets the list.
 *   AK5  flag PRODUCT_PREFETCH_OWNER_ENABLED off → no card, no e-mail line, token-less page refused.
 *   text singular / plural, «Sjekk prisen» line on/off, date text (i dag / i går / «28. november»), escaping,
 *        dismissal (idempotent, hides until a NEWER run arrives), gone when nothing is pending / published.
 *   mail the «Vi ser nå etter varer på …» line: only with flag on AND a stored website; otherwise byte-identical.
 *
 * Real schema in an in-memory DB swapped in as the getDb() singleton; env restored in finally.
 * Exported runOwnerProductImportReadyCardTests({log}) -> TestSummary; wired into tests/test.ts.
 * Standalone: npx tsx src/routes/owner-product-import-ready-card.test.ts
 */

import Database from "better-sqlite3";

export interface TestSummary {
  passed: number;
  failed: number;
  failures: string[];
}

const SAVED_ENV = [
  "PRODUCT_IMPORT_ENABLED", "PRODUCT_IMPORT_OUTREACH_ENABLED", "PRODUCT_PREFETCH_OWNER_ENABLED", "OWNER_FEATURE_TIERS", "OWNER_LOCK_ENFORCE_WRITES",
  "OWNER_VERIFIED_OWNER_GATE_ENABLED", "OWNER_UNIFIED_SESSION_ENABLED", "OWNER_ORDERABILITY_PORTAL_ENABLED", "OWNER_FEATURES_ALLOWED_SUBJECTS",
  "OWNER_PAUSE_ENABLED", "OWNER_ORDER_EMAIL_ENABLED", "APP_URL",
];
const DAY = 86_400_000;

export async function runOwnerProductImportReadyCardTests(opts: { log?: boolean } = {}): Promise<TestSummary> {
  const log = opts.log ?? false;
  let passed = 0;
  let failed = 0;
  const failures: string[] = [];
  const assertTrue = (cond: boolean, label: string): void => {
    if (cond) { passed++; if (log) console.info(`  ok ${label}`); }
    else { failed++; failures.push(`✗ ${label}`); if (log) console.info(`  ✗ ${label}`); }
  };
  const assertEq = (actual: unknown, expected: unknown, label: string): void =>
    assertTrue(JSON.stringify(actual) === JSON.stringify(expected), `${label} (expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)})`);

  const initMod = require("../database/init") as typeof import("../database/init");
  const prevDb = initMod.__peekDbForTesting();
  const prevEnv: Record<string, string | undefined> = {};
  for (const k of SAVED_ENV) prevEnv[k] = process.env[k];
  const db = new Database(":memory:");
  db.pragma("foreign_keys = OFF");
  const prevLog = console.log;
  const prevErr = console.error;
  if (!log) { console.log = () => undefined; console.error = () => undefined; }

  try {
    initMod.__setDbForTesting(db as any);
    initMod.__initSchemaForTesting(db as any);
    for (const k of SAVED_ENV) delete process.env[k];
    const rc = require("../services/product-import/ready-card") as typeof import("../services/product-import/ready-card");
    const importRouter = (require("./owner-product-import") as any).default;
    const portalRouter = (require("./owner-portal") as any).default;
    const outreachRouter = (require("./owner-product-outreach") as any).default;
    try { (require("../config/vertical-config") as typeof import("../config/vertical-config")).loadConfigsAtBoot(); } catch { /* already loaded */ }
    const { emailService } = require("../services/email-service") as typeof import("../services/email-service");

    // ─── Harness ───────────────────────────────────────────────────────────
    const handlerOf = (r: any, path: string, method: "get" | "post"): Function => {
      const layer = (r.stack as any[]).find((l: any) => l.route && l.route.path === path && l.route.methods?.[method]);
      if (!layer) throw new Error(`route not found: ${method} ${path}`);
      return layer.route.stack[layer.route.stack.length - 1].handle;
    };
    const H = {
      portal: handlerOf(portalRouter, "/eier/:agentId/portal", "get"),
      kortIkkeNa: handlerOf(importRouter, "/eier/:agentId/produktimport/kort-ikke-na", "post"),
      forslag: handlerOf(outreachRouter, "/eier/:agentId/varer/forslag", "get"),
      forslagPost: handlerOf(outreachRouter, "/eier/:agentId/varer/forslag", "post"),
    };
    type Res = { status: number; body: any; location?: string };
    const invoke = (handler: Function, o: { params: Record<string, string>; token?: string; body?: any; headers?: Record<string, string>; query?: Record<string, string> }) =>
      new Promise<Res>((resolve) => {
        const headers: Record<string, string> = { host: "rettfrabonden.com", ...(o.headers || {}) };
        if (o.token) headers.authorization = `Bearer ${o.token}`;
        const req: any = { method: "GET", params: o.params, body: o.body, query: o.query || {}, headers, cookies: {}, ip: "127.0.0.1", get: (n: string) => headers[n.toLowerCase()] };
        let status = 200;
        let settled = false;
        const settle = (r: Res) => { if (!settled) { settled = true; resolve(r); } };
        const res: any = {
          status(c: number) { status = c; return res; },
          json(b: any) { settle({ status, body: b }); return res; },
          send(b: any) { settle({ status, body: b }); return res; },
          redirect(c: number, loc: string) { settle({ status: c, body: "", location: loc }); return res; },
          setHeader() { return res; }, set() { return res; }, header() { return res; }, type() { return res; },
          cookie() { return res; }, clearCookie() { return res; },
        };
        try {
          const p = handler(req, res, () => settle({ status: 0, body: "next" }));
          if (p && typeof p.catch === "function") p.catch((e: any) => settle({ status: -1, body: String(e) }));
        } catch (e) { settle({ status: -1, body: String(e) }); }
      });
    const html = (r: Res) => String(r.body ?? "");

    // ─── Fixture ───────────────────────────────────────────────────────────
    const addAgent = (id: string, o: { verified: number; claimed?: boolean; website?: string | null }) => {
      db.prepare(
        `INSERT INTO agents (id, name, description, provider, contact_email, url, role, api_key,
          categories, tags, skills, capabilities, languages, city, lat, lng,
          trust_score, is_active, is_verified, discovery_count, interaction_count,
          total_interactions, created_at, last_seen_at, claimed_at, vertical_id)
         VALUES (?, ?, 'En liten gård.', 'p', ?, 'https://example.no', 'producer', ?,
          '["meat"]', '[]', '[]', '{}', '["no"]', 'Testby', 59.91, 10.75, 0.7, 1, ?, 0, 0, 0, datetime('now'), datetime('now'), ?, 'rfb')`,
      ).run(id, `Gard ${id}`, `post@${id}.example.no`, `key-${id}`, o.verified, o.claimed === false ? null : "2026-10-01T00:00:00.000Z");
      db.prepare(
        `INSERT INTO agent_knowledge (agent_id, email, website, products, data_source, verification_status, verified_second_line)
         VALUES (?, ?, ?, '[]', 'hybrid', 'verified', 0)`,
      ).run(id, `post@${id}.example.no`, o.website === undefined ? `https://${id}.no` : o.website);
      if (o.claimed !== false) {
        db.prepare(`INSERT INTO agent_claims (id, agent_id, claimant_name, claimant_email, status, verified_at) VALUES (?, ?, 'Eier', ?, 'verified', '2026-10-01T00:00:00.000Z')`)
          .run(`claim-${id}`, id, `post@${id}.example.no`);
      }
    };
    const tokens: Record<string, string> = {};
    const session = (id: string) => {
      tokens[id] = `tok-${id}`;
      db.prepare("INSERT INTO magic_links (id, email, token, agent_id, used, created_at, expires_at) VALUES (?, ?, ?, ?, 1, ?, ?)")
        .run(`mlsess_${id}`, `post@${id}.example.no`, tokens[id], id, new Date().toISOString(), new Date(Date.now() + DAY).toISOString());
    };
    const sqlTs = (ms: number) => new Date(ms).toISOString().slice(0, 19).replace("T", " ");
    let runSeq = 0;
    /** One run with `names` as open suggestions; names starting with «llm:» are tier 'llm'. */
    const stage = (agentId: string, mode: "owner_fetch" | "outreach_prepare", names: string[], atMs: number, o: { campaign?: string | null; website?: string } = {}) => {
      const runId = `rc-run-${++runSeq}`;
      const at = sqlTs(atMs);
      const campaign = o.campaign === undefined ? (mode === "outreach_prepare" ? "pilot-test" : "owner-prefetch") : o.campaign;
      db.prepare(
        `INSERT INTO product_import_runs (id, mode, status, params_json, profiles_total, agent_id, campaign, outcome, created_at, finished_at)
         VALUES (?, ?, 'completed', ?, 1, ?, ?, 'ok', ?, ?)`,
      ).run(runId, mode, JSON.stringify({ website: o.website ?? null }), agentId, campaign, at, at);
      names.forEach((n, i) => {
        const llm = n.startsWith("llm:");
        const name = llm ? n.slice(4) : n;
        db.prepare(
          `INSERT INTO product_import_candidates (id, run_id, agent_id, position, name, name_norm, price_nok, price_text, unit, price_is_from, price_excl_vat, tier, rules_json, fetched_at, status, diff_kind, created_at)
           VALUES (?, ?, ?, ?, ?, ?, 50, '50 kr', 'stk', 0, 0, ?, '[]', ?, ?, ?, ?)`,
        ).run(`${runId}-c${i}`, runId, agentId, i, name, name.toLowerCase(), llm ? "llm" : "structured", at, mode === "owner_fetch" ? "pending" : "eligible", mode === "owner_fetch" ? null : "new", at);
      });
      return runId;
    };
    const hasReady = (r: Res) => html(r).includes('data-product-import-ready="1"');
    const portalFor = (id: string, token: string | undefined = tokens[id]) => invoke(H.portal, { params: { agentId: id }, token });
    const readyBlock = (h: string): string => {
      const i = h.indexOf('<div class="ep-card" data-product-import-ready="1"');
      if (i < 0) return "";
      const j = h.indexOf("</form>\n        </div>\n      </div>", i);
      return j < 0 ? "" : h.slice(i, j + "</form>\n        </div>\n      </div>".length);
    };
    const now = Date.now();

    addAgent("rc-take", { verified: 1, website: "https://www.gaarden-take.no/butikk" });
    addAgent("rc-one", { verified: 1 });
    addAgent("rc-none", { verified: 1 });
    addAgent("rc-unver", { verified: 0 });
    addAgent("rc-noowner", { verified: 1, claimed: false });
    addAgent("rc-camp", { verified: 1, website: "https://www.gaarden-camp.no" });
    addAgent("rc-other", { verified: 1 });
    addAgent("rc-evil", { verified: 1, website: "https://x<b>y&z.no" });
    addAgent("rc-llm", { verified: 1 });
    for (const id of ["rc-take", "rc-one", "rc-none", "rc-unver", "rc-noowner", "rc-camp", "rc-other", "rc-evil", "rc-llm"]) session(id);
    stage("rc-take", "owner_fetch", ["Honning", "Egg", "Syltetøy"], now - 1000);
    stage("rc-one", "owner_fetch", ["Honning"], now - 1000);
    stage("rc-unver", "owner_fetch", ["Honning"], now - 1000);
    stage("rc-noowner", "owner_fetch", ["Honning"], now - 1000);
    stage("rc-evil", "owner_fetch", ["Honning"], now - 1000);
    stage("rc-llm", "owner_fetch", ["Honning", "llm:Egg"], now - 1000);
    const campRun = stage("rc-camp", "outreach_prepare", ["Rabarbrasaft", "Gulrøtter"], now - 2 * DAY);

    // ─── AK5: flag off → no card anywhere, token-less page refused ──────────
    process.env.PRODUCT_IMPORT_ENABLED = "1";
    process.env.PRODUCT_IMPORT_OUTREACH_ENABLED = "1";
    {
      const p = await portalFor("rc-take");
      assertTrue(p.status === 200 && !hasReady(p) && !html(p).includes("Varene dine er hentet") && !html(p).includes("kort-ikke-na"), "AK5: flag off: the portal has no trace of the card");
      assertEq((await invoke(H.forslag, { params: { agentId: "rc-camp" }, token: tokens["rc-camp"] })).status, 404, "AK5: flag off: the suggestions page without the e-mail token is refused (404 as for a bad link)");
      assertEq(rc.getReadyCard("rc-take"), null, "AK5: flag off: no card view");
      assertEq((await invoke(H.kortIkkeNa, { params: { agentId: "rc-take" }, token: tokens["rc-take"], body: {} })).status, 303, "flag off: dismiss route is harmless (redirect), see below");
    }
    // The dismissal above stored nothing relevant to the tests below: clear it.
    db.prepare("DELETE FROM product_import_ready_card_dismissed").run();
    process.env.PRODUCT_PREFETCH_OWNER_ENABLED = "1";

    // ─── AK1: shown to the verified owner; texts verbatim ───────────────────
    {
      const p = await portalFor("rc-take");
      const b = readyBlock(html(p));
      assertTrue(p.status === 200 && hasReady(p), "AK1: the verified owner with pending suggestions sees the card (no e-mail link involved)");
      assertTrue(b.includes("<h2>Varene dine er hentet</h2>"), "text: heading verbatim");
      assertTrue(/<p>Vi har hentet 3 varer fra www\.gaarden-take\.no (i dag|i går|\d{1,2}\. [a-zæøå]+)\. Se over dem og bekreft de du selger\. Ingenting vises for kunder før du har bekreftet\. Mangler det noe, kan du legge det til selv\.<\/p>/.test(b), "text: plural body verbatim, domain without scheme and path");
      assertTrue(!b.includes("Sjekk prisen"), "text: no «Sjekk prisen» line without an LLM-read suggestion");
      assertTrue(/<a class="ep-btn ep-btn-primary" href="[^"]+">Se over varene<\/a>/.test(b), "text: primary button «Se over varene»");
      assertTrue(/<button type="submit" class="ep-btn ep-btn-secondary">Ikke nå<\/button>/.test(b) && b.includes(`action="/eier/rc-take/produktimport/kort-ikke-na"`), "text: «Ikke nå» posts to the dismiss route");
      assertTrue(b.includes(`href="/eier/rc-take/produktimport/rc-run-1"`), "button goes to the existing preview page of the run");
      assertTrue(html(p).indexOf('data-product-import-ready="1"') < html(p).indexOf("Profilinformasjon"), "card sits at the top, above the profile card");
    }
    {
      const b = readyBlock(html(await portalFor("rc-one")));
      assertTrue(b.includes("<p>Vi har hentet 1 vare fra rc-one.no ") && !b.includes("1 varer"), "text: singular «1 vare»");
    }
    {
      const b = readyBlock(html(await portalFor("rc-llm")));
      assertTrue(b.includes("Noen av varene er merket «Sjekk prisen».") && b.includes("Vi har hentet 2 varer"), "text: «Sjekk prisen» line when a suggestion is LLM-read");
      assertTrue(b.indexOf("Mangler det noe") < b.indexOf("Noen av varene") && b.indexOf("Noen av varene") < b.indexOf("Se over varene"), "text: the extra line sits between body and buttons");
    }
    {
      const b = readyBlock(html(await portalFor("rc-evil")));
      assertTrue(b.includes("x&lt;b&gt;y&amp;z.no") && !/<b>y/i.test(b), "escape: the domain is HTML-escaped");
    }

    // ─── Gates: none / unverified / foreign / no website ────────────────────
    {
      assertTrue(!hasReady(await portalFor("rc-none")), "AK1: owner without suggestions: no card");
      assertTrue(!hasReady(await portalFor("rc-unver")), "AK1: is_verified = 0: never a card");
      assertTrue(!hasReady(await portalFor("rc-noowner")), "AK1: no verified owner: never a card");
      assertTrue(!hasReady(await portalFor("rc-take", tokens["rc-other"])), "AK1: another owner's session never sees this profile's card");
      assertTrue(!hasReady(await portalFor("rc-take", "")), "AK1: no session: no card");
      assertEq(rc.getReadyCard("rc-none"), null, "no suggestions → no card view");
      db.prepare("UPDATE agent_knowledge SET website = '' WHERE agent_id = 'rc-one'").run();
      assertTrue(!hasReady(await portalFor("rc-one")), "no domain to name (no website, none on the run) → no card");
      db.prepare("UPDATE agent_knowledge SET website = 'https://rc-one.no' WHERE agent_id = 'rc-one'").run();
    }

    // ─── Date text ──────────────────────────────────────────────────────────
    {
      const n = Date.UTC(2026, 10, 30, 10, 0, 0);
      assertEq(rc.readyCardDateText("2026-11-30 08:00:00", n), "i dag", "date: same Oslo day → i dag");
      assertEq(rc.readyCardDateText("2026-11-29 12:00:00", n), "i går", "date: previous Oslo day → i går");
      assertEq(rc.readyCardDateText("2026-11-28 12:00:00", n), "28. november", "date: older → «28. november»");
      assertEq(rc.readyCardDateText("2026-12-01 21:00:00", Date.UTC(2026, 11, 2, 10, 0, 0)), "i går", "date: 21:00 UTC is already the next Oslo day (winter)");
      assertEq(rc.readyCardDateText("2026-11-30 23:30:00", Date.UTC(2026, 11, 1, 6, 0, 0)), "i dag", "date: 23:30 UTC = 00:30 Oslo next day → i dag at 07:00 Oslo");
      assertEq(rc.readyCardDateText("2026-03-01 08:00:00", Date.UTC(2026, 11, 1, 6, 0, 0)), "1. mars", "date: month names (mars)");
      const card = rc.getReadyCard("rc-one")!;
      const fixed = Date.parse(card.fetched_at.replace(" ", "T") + "Z") + 2 * DAY;
      const { productImportReadyCardHtml } = require("./owner-portal") as typeof import("./owner-portal");
      const h = productImportReadyCardHtml("rc-one", { valid: true, agentId: "rc-one" }, 1, fixed);
      // The card writes the Oslo calendar day (readyCardDateText), so the expected day is the Oslo day too —
      // getUTCDate() is one day behind Oslo between 23:00 and 24:00 UTC (22:00–24:00 in summer), lokal main red 2026-12-07.
      const osloDay = new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Oslo", day: "numeric" }).format(new Date(fixed - 2 * DAY));
      assertTrue(new RegExp(`fra rc-one\\.no ${osloDay}\\. [a-zæøå]+\\.`).test(h), "date: two days later the card names day and month");
    }

    // ─── Dismissal ──────────────────────────────────────────────────────────
    {
      const anon = await invoke(H.kortIkkeNa, { params: { agentId: "rc-take" }, token: "", body: {} });
      assertEq([anon.status, anon.location], [303, "/eier/rc-take"], "dismiss: no session → login redirect");
      assertEq((await invoke(H.kortIkkeNa, { params: { agentId: "rc-take" }, token: tokens["rc-other"], body: {} })).status, 403, "dismiss: another profile's session → 403");
      assertEq((await invoke(H.kortIkkeNa, { params: { agentId: "rc-take" }, token: tokens["rc-take"], body: {}, headers: { origin: "https://evil.example" } })).status, 403, "dismiss: cross-site → 403");
      assertEq((db.prepare("SELECT COUNT(*) AS n FROM product_import_ready_card_dismissed").get() as any).n, 0, "dismiss: refused calls store nothing");
      const r = await invoke(H.kortIkkeNa, { params: { agentId: "rc-take" }, token: tokens["rc-take"], body: {} });
      assertEq([r.status, r.location], [303, "/eier/rc-take/portal"], "dismiss: «Ikke nå» → back to the portal");
      assertTrue(!hasReady(await portalFor("rc-take")), "dismiss: the card is gone");
      await invoke(H.kortIkkeNa, { params: { agentId: "rc-take" }, token: tokens["rc-take"], body: {} });
      assertEq((db.prepare("SELECT COUNT(*) AS n FROM product_import_ready_card_dismissed WHERE agent_id = 'rc-take'").get() as any).n, 1, "dismiss: pressing twice stays one row");
      assertTrue(hasReady(await portalFor("rc-one")), "dismiss: other profiles keep their card");
      stage("rc-take", "owner_fetch", ["Ost", "Smør"], Date.now());
      const again = await portalFor("rc-take");
      assertTrue(hasReady(again) && readyBlock(html(again)).includes("Vi har hentet 2 varer"), "dismiss: a NEWER run with suggestions brings the card back");
    }

    // ─── Gone when nothing is pending / owner has published ─────────────────
    {
      db.prepare("UPDATE product_import_candidates SET status = 'rejected' WHERE agent_id = 'rc-one'").run();
      assertTrue(!hasReady(await portalFor("rc-one")), "all suggestions handled (rejected) → no card");
      db.prepare("UPDATE product_import_candidates SET status = 'pending' WHERE agent_id = 'rc-one'").run();
      assertTrue(hasReady(await portalFor("rc-one")), "pending again → card");
      db.prepare("UPDATE product_import_runs SET published_by_owner = 1 WHERE agent_id = 'rc-one'").run();
      assertTrue(!hasReady(await portalFor("rc-one")), "the owner has published from the run → no card");
    }

    // ─── AK1: campaign suggestions, token-less suggestions page ─────────────
    {
      const p = await portalFor("rc-camp");
      assertTrue(hasReady(p) && readyBlock(html(p)).includes("Vi har hentet 2 varer fra www.gaarden-camp.no"), "AK1: campaign suggestions (outreach_prepare, 2 days old) give the card");
      assertTrue(readyBlock(html(p)).includes(`href="/eier/rc-camp/varer/forslag"`), "AK1: the button goes to the suggestions page without the e-mail token");
      const page = await invoke(H.forslag, { params: { agentId: "rc-camp" }, token: tokens["rc-camp"] });
      assertTrue(page.status === 200 && html(page).includes("Rabarbrasaft") && html(page).includes("Gulrøtter"), "AK1: the logged-in owner reaches the list without t=");
      assertTrue(!html(page).includes('name="t"') || html(page).includes('name="t" value=""'), "AK1: the form carries no token");
      const noSession = await invoke(H.forslag, { params: { agentId: "rc-camp" } });
      assertTrue(noSession.status === 404 && !html(noSession).includes("Rabarbrasaft"), "no session, no token: no list");
      const foreign = await invoke(H.forslag, { params: { agentId: "rc-camp" }, token: tokens["rc-other"] });
      assertTrue(foreign.status === 404 && !html(foreign).includes("Rabarbrasaft"), "another owner's session: no list");
      db.prepare("UPDATE agents SET is_verified = 0 WHERE id = 'rc-camp'").run();
      const unver = await invoke(H.forslag, { params: { agentId: "rc-camp" }, token: tokens["rc-camp"] });
      assertTrue(unver.status === 404 && !html(unver).includes("Rabarbrasaft") && !hasReady(await portalFor("rc-camp")), "AK1: not verified (is_verified = 0): no list, no card");
      db.prepare("UPDATE agents SET is_verified = 1 WHERE id = 'rc-camp'").run();
      db.prepare("DELETE FROM agent_claims WHERE agent_id = 'rc-camp'").run();
      db.prepare("UPDATE agents SET claimed_at = NULL WHERE id = 'rc-camp'").run();
      const noOwner = await invoke(H.forslag, { params: { agentId: "rc-camp" }, token: tokens["rc-camp"] });
      assertTrue(noOwner.status === 404 && !html(noOwner).includes("Rabarbrasaft") && !hasReady(await portalFor("rc-camp")), "AK1: ownership not verified: no list, no card");
      db.prepare("INSERT INTO agent_claims (id, agent_id, claimant_name, claimant_email, status, verified_at) VALUES ('claim-rc-camp2', 'rc-camp', 'Eier', 'post@rc-camp.example.no', 'verified', '2026-10-01T00:00:00.000Z')").run();
      db.prepare("UPDATE agents SET claimed_at = '2026-10-01T00:00:00.000Z' WHERE id = 'rc-camp'").run();
      assertTrue(hasReady(await portalFor("rc-camp")), "campaign card back after ownership restored");
      // Outreach flag off for the profile: the campaign list cannot be opened, so it is not offered either.
      delete process.env.PRODUCT_IMPORT_OUTREACH_ENABLED;
      assertTrue(!hasReady(await portalFor("rc-camp")), "outreach landing off → campaign suggestions are not offered by the card");
      process.env.PRODUCT_IMPORT_OUTREACH_ENABLED = "1";
      void campRun;
    }

    // ─── N8: token-less SUBMIT of the suggestions page («Bekreft og legg inn») ──
    // The form the card leads to carries no `t`; the POST must accept only the logged-in verified owner of THIS
    // profile, with both flags on, from our own site. Every refused call must write nothing.
    {
      addAgent("rc-post", { verified: 1, website: "https://www.gaarden-post.no" });
      session("rc-post");
      const postRun = stage("rc-post", "outreach_prepare", ["Hjortepølse", "Lammelår"], now - DAY);
      const ids = [`${postRun}-c0`, `${postRun}-c1`];
      const submit = (token: string | undefined, headers?: Record<string, string>) =>
        invoke(H.forslagPost, { params: { agentId: "rc-post" }, token, body: { run: postRun, velg: [...ids] }, headers });
      /** Everything the submit can write: published products, candidate statuses, the run's published flag. */
      const writes = (): string => JSON.stringify([
        (db.prepare("SELECT products FROM agent_knowledge WHERE agent_id = 'rc-post'").get() as any)?.products,
        db.prepare("SELECT id, status FROM product_import_candidates WHERE agent_id = 'rc-post' ORDER BY id").all(),
        db.prepare("SELECT published_by_owner FROM product_import_runs WHERE id = ?").get(postRun),
      ]);
      const published = (): string[] =>
        (JSON.parse(((db.prepare("SELECT products FROM agent_knowledge WHERE agent_id = 'rc-post'").get() as any)?.products) || "[]") as any[]).map((p) => p.name);
      const before = writes();
      const SAME = { origin: "https://rettfrabonden.com" };

      // Flags off → 404, nothing written.
      delete process.env.PRODUCT_PREFETCH_OWNER_ENABLED;
      const offPrefetch = await submit(tokens["rc-post"], SAME);
      assertTrue(offPrefetch.status === 404 && writes() === before, "N8: PRODUCT_PREFETCH_OWNER_ENABLED off: token-less POST by the owner → 404, nothing written");
      process.env.PRODUCT_PREFETCH_OWNER_ENABLED = "1";
      delete process.env.PRODUCT_IMPORT_ENABLED;
      const offImport = await submit(tokens["rc-post"], SAME);
      assertTrue(offImport.status === 404 && writes() === before, "N8: PRODUCT_IMPORT_ENABLED off: token-less POST by the owner → 404, nothing written");
      process.env.PRODUCT_IMPORT_ENABLED = "1";
      delete process.env.PRODUCT_IMPORT_OUTREACH_ENABLED;
      const offOutreach = await submit(tokens["rc-post"], SAME);
      assertTrue(offOutreach.status === 404 && writes() === before, "N8: PRODUCT_IMPORT_OUTREACH_ENABLED off: token-less POST by the owner → 404, nothing written");
      process.env.PRODUCT_IMPORT_OUTREACH_ENABLED = "1";

      // No session / another profile's session → refused (same «invalid» 404 as a bad link), nothing written.
      const anon = await submit(undefined, SAME);
      assertTrue(anon.status === 404 && writes() === before, "N8: token-less POST without a session → 404, nothing written");
      const other = await submit(tokens["rc-other"], SAME);
      assertTrue(other.status === 404 && writes() === before, "N8: token-less POST with another owner's session → 404, nothing written");

      // Cross-site from the otherwise-valid owner → 403, nothing written.
      const evil = await submit(tokens["rc-post"], { origin: "https://evil.example" });
      assertTrue(evil.status === 403 && writes() === before, "N8: token-less POST with a foreign Origin → 403, nothing written");
      const sfs = await submit(tokens["rc-post"], { "sec-fetch-site": "cross-site" });
      assertTrue(sfs.status === 403 && writes() === before, "N8: token-less POST with Sec-Fetch-Site: cross-site (no Origin) → 403, nothing written");
      const sameSite = await submit(tokens["rc-post"], { "sec-fetch-site": "same-site", origin: "https://shop.rettfrabonden.com" });
      assertTrue(sameSite.status === 403 && writes() === before, "N8: token-less POST from a sibling subdomain (Sec-Fetch-Site: same-site) → 403, nothing written");

      // The verified owner, same site, both flags on → accepted: both suggestions are published.
      assertEq(published(), [], "N8: nothing published before the accepted submit");
      const ok = await submit(tokens["rc-post"], { ...SAME, "sec-fetch-site": "same-origin" });
      assertTrue(ok.status === 200 && html(ok).includes('data-outreach-confirmed="2"'), "N8: token-less POST by the verified owner, same site → 200 receipt with 2 published");
      assertEq(published().sort(), ["Hjortepølse", "Lammelår"], "N8: the accepted token-less submit publishes the ticked suggestions");
      assertTrue(writes() !== before, "N8: the accepted submit is the only call that wrote anything");
    }

    // ─── Point 7: the e-mail line ───────────────────────────────────────────
    {
      const gen = (id: string) => ({
        html: (emailService as any).generateClaimConfirmationHtml("Gard X", "https://rettfrabonden.com/login/abc", id) as string,
        text: (emailService as any).generateClaimConfirmationText("Gard X", "https://rettfrabonden.com/login/abc", id) as string,
      });
      const LINE = "Vi ser nå etter varer på www.gaarden-take.no. Finner vi noen, ligger de klare som forslag når du logger inn, og du velger selv hva som skal vises.";
      const on = gen("rc-take");
      assertTrue(on.text.includes(`- velge om du vil få bestillinger fra kunder på e-post\n\n${LINE}\n\nLogg inn i eierportalen:`), "mail: text has the line after the list and before «Logg inn i eierportalen:»");
      assertTrue(on.html.includes(`</ul>\n    <p>${LINE}</p>\n    `) && on.html.indexOf(LINE) < on.html.indexOf("Logg inn i eierportalen"), "mail: html has the line after the list and before the login button");
      // Without a website → byte-identical to the flag-off e-mail.
      db.prepare("UPDATE agent_knowledge SET website = '' WHERE agent_id = 'rc-none'").run();
      const noSite = gen("rc-none");
      delete process.env.PRODUCT_PREFETCH_OWNER_ENABLED;
      const off = gen("rc-take");
      const offNone = gen("rc-none");
      assertTrue(!off.text.includes("Vi ser nå etter varer") && !off.html.includes("Vi ser nå etter varer"), "AK5: flag off: no line");
      assertEq([noSite.text, noSite.html], [offNone.text, offNone.html], "mail: no stored website → byte-identical to the flag-off e-mail");
      assertEq(off.text, on.text.replace(`${LINE}\n\n`, ""), "AK5: flag off: the text e-mail equals today's (only the line removed)");
      assertEq(off.html, on.html.replace(`<p>${LINE}</p>\n    `, ""), "AK5: flag off: the html e-mail equals today's (only the line removed)");
      process.env.PRODUCT_PREFETCH_OWNER_ENABLED = "1";
    }
  } catch (err) {
    failed++;
    failures.push(`unexpected error: ${err instanceof Error ? (err.stack || err.message) : String(err)}`);
  } finally {
    console.log = prevLog;
    console.error = prevErr;
    for (const k of SAVED_ENV) { if (prevEnv[k] === undefined) delete process.env[k]; else process.env[k] = prevEnv[k]; }
    if (prevDb) initMod.__setDbForTesting(prevDb);
    db.close();
  }
  if (log) console.info(`\nowner-product-import-ready-card: ${passed} passed, ${failed} failed`);
  return { passed, failed, failures };
}

if (require.main === module) {
  runOwnerProductImportReadyCardTests({ log: true }).then((r) => {
    for (const f of r.failures) console.info(f);
    process.exit(r.failed > 0 ? 1 : 0);
  });
}
