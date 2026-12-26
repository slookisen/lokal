/**
 * owner-audit-log.test.ts — dev-request 2026-11-02-rfb-endringslogg-lettlest
 * (E1–E3): the owner portal's «Endringslogg» (GET /api/agents/:id/my-audit +
 * the portal script) reads like plain Norwegian, for all owners.
 *
 *   (t) the table: the form fields carry the portal form's own labels (read
 *       off the rendered form), the «Mine valg» names are the registry's, the
 *       category names are seo.ts formatCat's; technical and unknown fields
 *       are not in it (fail closed).
 *   (v) values: Norwegian date and time (Europe/Oslo, summer and winter, ISO
 *       and SQLite text, zone-less text read as UTC also under TZ=Europe/Oslo),
 *       «Ja» / «Nei», «(tom)», lists, «N varer», opening hours, long text cut
 *       by code point with «…» after the address strip, internal pipeline
 *       notes out of about/description, every e-mail form stripEmailAddresses
 *       promises (and handles / prices / versions left alone); the text is
 *       returned normalised only when an address was replaced; timing: long
 *       values (200k code points, adversarial shapes) stay far under 50 ms.
 *   (w) who: «Du» / «Rett fra Bonden» / «Automatisk fra nettsiden din» for
 *       the notes the real writers store.
 *   (a) AC1–AC3, the API on the real router and the real writers, in-memory
 *       production schema: the portal save (update-profile), the product
 *       audit writer, the owner-relay phone writer, rows exactly as the
 *       order-activation / pause / order-e-mail / customer-service / sweep
 *       writers store them, technical rows, a no-op row; the LIMIT counts
 *       only shown rows; no notes, no e-mail address, no hidden field in the
 *       JSON; auth unchanged.
 *   (n) the nightly owner refresh (rfb-owner-refresh.ts applyOwnerRefreshWrites)
 *       → three rows «Automatisk fra nettsiden din», without the note text.
 *   (c) the claim-test fixture (POST /admin/test-claim-fixture, create + arm,
 *       a claim, arm again): is_verified / claimed_at / is_active / the
 *       e-mail row shown; agents.row, origin, catalog_hidden, claimed_via,
 *       agent_knowledge.data_source, agent_claims, magic_links hidden.
 *   (p) the portal script, run in a fake DOM on the real API answer.
 *   (e) AC4: empty feed (no rows, only hidden rows) → «Ingen endringer ennå.».
 *
 * Restores the getDb() singleton, env vars, console.log, fetch, the fixture
 * route's DB override and the registry caches in finally.
 * Exported runOwnerAuditLogTests({log}) -> TestSummary; wired into
 * tests/test.ts. Standalone: npx tsx src/routes/owner-audit-log.test.ts
 */

import Database from "better-sqlite3";
import * as vm from "vm";
import { inlineJsScripts } from "./owner-pages-inline-script-syntax-t0c.test";

export interface TestSummary {
  passed: number;
  failed: number;
  failures: string[];
}

interface HandlerResult {
  status: number;
  body: any;
}

const A = "al-owner";
const B = "al-night";
const D = "al-hidden";
const E = "al-empty";
const OWNER_EMAIL = `post@${A}.example.no`;
const FARM_EMAIL = "gard@al-fixture.example.no";
const NIGHT_ABOUT =
  "Vi driver en liten gård i Valdres med sau og bier, og selger lammekjøtt, honning og ull direkte fra gården hele året.";
const NIGHT_ABOUT_SHOWN = "Vi driver en liten gård i Valdres med sau og bier, og selger lammekjøtt, honnin…";
const TYNNE_ABOUT =
  "Familiegården ligger ved Strandavatnet og har produsert lammekjøtt, egg og grønnsaker i fire generasjoner.";
const ENV_KEYS = ["OWNER_VERIFIED_OWNER_GATE_ENABLED", "OWNER_AUTO_UPDATES_ENABLED", "OWNER_LOCK_ENFORCE_WRITES",
  "OWNER_FEATURES_ALLOWED_SUBJECTS", "OWNER_UNIFIED_SESSION_ENABLED", "OWNER_PAUSE_ENABLED", "ADMIN_KEY",
  "ADMIN_NOTIFICATION_EMAIL", "CLAIM_DOMAIN_RULE_ENABLED"] as const;

export async function runOwnerAuditLogTests(opts: { log?: boolean } = {}): Promise<TestSummary> {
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
  function assertTrue(cond: boolean, label: string, detail?: string): void {
    if (cond) { passed++; if (log) console.info(`  ok ${label}`); return; }
    failed++;
    const msg = `✗ ${label}${detail ? `\n    ${detail}` : ""}`;
    failures.push(msg);
    if (log) console.info("  " + msg);
  }

  function findRouteHandler(router: any, path: string, method: "get" | "post"): Function {
    const layer = (router.stack as any[]).find((l: any) => l.route && l.route.path === path && l.route.methods?.[method]);
    if (!layer) throw new Error(`route not found: ${method.toUpperCase()} ${path}`);
    return layer.route.stack[layer.route.stack.length - 1].handle;
  }
  function makeReq(o: { method?: string; params?: Record<string, string>; body?: any; query?: Record<string, string>; token?: string; headers?: Record<string, string> }): any {
    const headers: Record<string, string> = { host: "rettfrabonden.com" };
    for (const [k, v] of Object.entries(o.headers || {})) headers[k.toLowerCase()] = v;
    if (o.token) headers.authorization = `Bearer ${o.token}`;
    return {
      method: o.method || "GET", url: "/", path: "/", originalUrl: "/",
      params: o.params || {}, body: o.body ?? {}, query: o.query || {}, headers, cookies: {},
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
        redirect(c: number, loc?: string) { if (typeof c === "number") status = c; settle({ __redirect: loc ?? c }); return res; },
        end() { settle(undefined); return res; },
        header() { return res; }, set() { return res; }, type() { return res; }, cookie() { return res; },
        setHeader() { return res; }, clearCookie() { return res; },
      };
      try {
        const p = handler(req, res, (err?: any) => settle({ __next: true, err: err ? String(err) : undefined }));
        if (p && typeof p.catch === "function") p.catch((err: any) => settle({ __error: String(err) }));
      } catch (err) {
        settle({ __error: String(err) });
      }
    });
  }

  const initMod = require("../database/init") as typeof import("../database/init");
  const prevDb = initMod.__peekDbForTesting();
  const prevEnv: Record<string, string | undefined> = {};
  for (const k of ENV_KEYS) prevEnv[k] = process.env[k];
  const prevLog = console.log;
  const prevWarn = console.warn;
  const prevFetch = globalThis.fetch;
  if (!log) { console.log = () => { /* route chatter */ }; console.warn = () => { /* idem */ }; }

  const db = new Database(":memory:");
  db.pragma("journal_mode = DELETE");
  db.pragma("foreign_keys = ON");
  let cfMod: typeof import("./admin-test-claim-fixture") | null = null;
  let registry: any = null;
  const clearRegistryCaches = () => {
    if (!registry) return;
    registry._agentsCache = null;
    registry._statsCache = null;
    registry._agentsCacheTime = 0;
    registry._statsCacheTime = 0;
  };

  try {
    initMod.__setDbForTesting(db as any);
    initMod.__initSchemaForTesting(db as any);
    try { (require("../config/vertical-config") as typeof import("../config/vertical-config")).loadConfigsAtBoot(); } catch { /* already loaded */ }
    for (const k of ENV_KEYS) delete process.env[k];
    // No block may reach the network.
    (globalThis as any).fetch = async (url: any) => { throw new Error(`unexpected real fetch: ${String(url)}`); };
    for (const m of ["./owner-portal", "./admin-test-claim-fixture"]) {
      try { delete require.cache[require.resolve(m)]; } catch { /* not loaded yet */ }
    }
    const lg = require("./owner-audit-log") as typeof import("./owner-audit-log");
    const portalMod = require("./owner-portal") as typeof import("./owner-portal");
    const myAudit = findRouteHandler(portalMod.default, "/api/agents/:agentId/my-audit", "get");
    const updateProfile = findRouteHandler(portalMod.default, "/api/agents/:id/update-profile", "post");
    const portalPage = findRouteHandler(portalMod.default, "/eier/:agentId/portal", "get");
    const feed = (agentId: string, token: string, limit = "20") =>
      invoke(myAudit, makeReq({ params: { agentId }, token, query: { limit } }));

    // ── seed ─────────────────────────────────────────────────────────────
    const insAgent = db.prepare(
      `INSERT INTO agents (id, name, description, provider, contact_email, url, role, api_key, lat, lng, city,
                           categories, tags, trust_score, is_active, is_verified, origin, vertical_id, catalog_hidden, claimed_at)
       VALUES (?, ?, 'Testprodusent.', 'test', ?, ?, 'producer', ?, 59.9139, 10.7522, 'Oslo', ?, '[]', 0.7, 1, ?, 'discovery', 'rfb', 0, ?)`,
    );
    const insKnowledge = db.prepare(
      `INSERT INTO agent_knowledge (agent_id, email, phone, address, postal_code, website, about, verification_status, verified_second_line)
       VALUES (?, ?, '+47 400 00 000', 'Gardsveien 1', '0150', ?, ?, 'verified', 0)`,
    );
    const session = (id: string, email: string) => {
      const token = `tok-al-${id}-${Math.random().toString(36).slice(2)}`;
      db.prepare("INSERT INTO magic_links (id, email, token, agent_id, used, created_at, expires_at) VALUES (?, ?, ?, ?, 1, ?, ?)")
        .run(`mlsess_${token}`, email, token, id, new Date().toISOString(), new Date(Date.now() + 86_400_000).toISOString());
      return token;
    };
    for (const [id, cats, about] of [[A, '["vegetables"]', "Liten familiegård."], [B, "[]", ""], [D, "[]", "Tekst."], [E, "[]", "Tekst."]] as const) {
      insAgent.run(id, `Gård ${id}`, `post@${id}.example.no`, `https://${id}.example.no`, `key-${id}`, cats, id === B ? 0 : 1, "2026-10-01T00:00:00.000Z");
      insKnowledge.run(id, `post@${id}.example.no`, `https://${id}.example.no`, about);
    }
    // dev-request 2026-11-06-rfb-krav-for-portal-og-okter-ved-eierskifte (AC 3):
    // the owner's save changes the profile e-mail, so A's session is the verified claimant's.
    db.prepare("INSERT INTO agent_claims (id, agent_id, claimant_email, claimant_name, status, verified_at) VALUES (?, ?, ?, 'Eier', 'verified', '2026-10-01T00:00:00.000Z')")
      .run(`claim-al-${A}`, A, OWNER_EMAIL);
    const tokA = session(A, OWNER_EMAIL);
    const tokB = session(B, `post@${B}.example.no`);
    const tokD = session(D, `post@${D}.example.no`);
    const tokE = session(E, `post@${E}.example.no`);

    let seq = 0;
    const insAudit = db.prepare(
      `INSERT INTO agent_knowledge_audit (id, agent_id, field_name, old_value, new_value, changed_by, changed_by_email, changed_at, notes)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const audit = (agentId: string, field: string, oldV: string | null, newV: string | null, by: "owner" | "admin" | "system", at: string, notes: string | null, email: string | null = null) =>
      insAudit.run(`al_${++seq}`, agentId, field, oldV, newV, by, email, at, notes);

    // ── (t) the table ────────────────────────────────────────────────────
    {
      const page = await invoke(portalPage, makeReq({ params: { agentId: A }, token: tokA }));
      const html = String(page.body || "");
      const formLabels: Record<string, string> = {};
      for (const m of html.matchAll(/<label for="field_([a-z_]+)">([^<]+)<\/label>/g)) formLabels[m[1] === "description" ? "about" : m[1]] = m[2];
      assertEq(Object.keys(formLabels).sort(), ["about", "address", "email", "opening_hours", "phone", "postal_code", "website"], "t1: the portal form renders its seven fields");
      for (const [dbField, label] of Object.entries(formLabels)) {
        assertEq(lg.OWNER_AUDIT_FIELDS[dbField]?.label, label, `t1: «${label}» — the log names ${dbField} with the form's own label`);
      }
      assertEq([lg.OWNER_AUDIT_FIELDS["agent_knowledge.email"].label, lg.OWNER_AUDIT_FIELDS.contact_email.label, lg.OWNER_AUDIT_FIELDS.url.label],
        [formLabels.email, formLabels.email, formLabels.website], "t1: the same facts under other writers' names carry the form label too");
      const reg = require("../owner-features/registry") as typeof import("../owner-features/registry");
      for (const [field, key] of [["visibility.profile", "visibility.profile"], ["order_notifications_opt_in", "orders.enabled"], ["order_notification_email", "orders.email"]] as const) {
        assertEq(lg.OWNER_AUDIT_FIELDS[field].label, reg.getOwnerFeature(key).label.no, `t2: ${field} uses the «Mine valg» label of ${key}`);
      }
      const seo = require("./seo") as typeof import("./seo");
      const { PLATFORM_CATEGORIES } = require("../services/search-enrich") as typeof import("../services/search-enrich");
      const catKeys = [...new Set([...PLATFORM_CATEGORIES, "bread", "berries", ...Object.keys(lg.OWNER_AUDIT_CATEGORY_NAMES), "organic", "unknown_key"])];
      for (const key of catKeys) {
        assertEq(lg.formatOwnerAuditValue("categories", JSON.stringify([key])), seo.formatCat(key), `t3: category ${key} reads as on the public profile (formatCat)`);
      }
      assertTrue(PLATFORM_CATEGORIES.every((k) => Object.prototype.hasOwnProperty.call(lg.OWNER_AUDIT_CATEGORY_NAMES, k)), "t3: every platform category has a Norwegian name in the copy");
      assertEq(["constructor", "__proto__", "toString"].map((k) => lg.formatOwnerAuditValue("categories", JSON.stringify([k]))), ["constructor", "__proto__", "toString"],
        "t3: an inherited object key is never looked up as a category name (no function text)");
      const technical = ["data_source", "agent_knowledge.data_source", "origin", "agent_claims", "catalog_hidden", "field_provenance",
        "field_provenance.address", "curated_fields", "owner_locks", "claimed_via", "agents.row", "magic_links", "owner_profile_pause",
        "owner_order_email_change.pending", "business_type", "retail_focus", "verification_status", "merge", "tags", "notes",
        "version", "last_enriched_at", "data_enriched_at", "products.availability", "products.availability_updated_at", "some_future_column"];
      assertEq(technical.filter((f) => f in lg.OWNER_AUDIT_FIELDS), [], "t4: no technical field is in the table");
      assertEq(lg.ownerAuditFeedRows(technical.map((f, i) => ({ id: `x${i}`, field_name: f, old_value: "a", new_value: "b", changed_by: "admin", changed_at: "2026-10-01T00:00:00Z", notes: null }))), [],
        "t4: rows for technical and unknown fields are dropped (fail closed)");
      assertEq(lg.ownerAuditFeedRows([{ id: "p", field_name: "__proto__", old_value: "a", new_value: "b", changed_by: "owner", changed_at: "2026-10-01T00:00:00Z", notes: null },
        { id: "c", field_name: "constructor", old_value: "a", new_value: "b", changed_by: "owner", changed_at: "2026-10-01T00:00:00Z", notes: null }]), [],
        "t4: inherited object keys are not fields");
      const labels = Object.values(lg.OWNER_AUDIT_FIELDS).map((f) => f.label);
      assertTrue(labels.every((l) => /^[A-ZÆØÅ][a-zæøå -]+$/.test(l)), "t5: every name is plain Norwegian words (no dots, underscores or code)", JSON.stringify(labels));
    }

    // ── (v) values ───────────────────────────────────────────────────────
    {
      const f = lg.formatOwnerAuditValue;
      assertEq([f("bool", "1"), f("bool", "0"), f("bool", "true"), f("bool", "false"), f("bool", "TRUE"), f("bool", null), f("bool", "")],
        ["Ja", "Nei", "Ja", "Nei", "Ja", "(tom)", "(tom)"], "v1: 1/0 and true/false → «Ja»/«Nei»; empty → «(tom)»");
      assertEq([f("visible", "on"), f("visible", "off (pause)"), f("visible", "off (pause til 2026-12-01)")], ["Ja", "Nei", "Nei"],
        "v2: the pause card's on/off values → «Ja»/«Nei»");
      assertEq([f("time", "2026-10-05T08:00:00.000Z"), f("time", "2026-07-02 10:15:00"), f("time", "2026-12-01T23:30:00Z"), f("time", "2026-11-02")],
        ["05.10.2026, 10:00", "02.07.2026, 12:15", "02.12.2026, 00:30", "02.11.2026"],
        "v3: timestamps as Norwegian date and time in Europe/Oslo (summer +2, winter +1; zone-less SQLite text is UTC; a date alone stays a date)");
      assertEq(lg.formatOwnerAuditTime("ikke en dato"), "ikke en dato", "v3: text that is no time stays text");
      assertEq([f("hours", JSON.stringify("Man–fre 10–17")), f("hours", "Lør 10–14"), f("hours", "[]"), f("hours", JSON.stringify([{ day: "mon", open: "10:00", close: "17:00" }]))],
        ["Man–fre 10–17", "Lør 10–14", "(tom)", "Man 10:00–17:00"], "v4: opening hours: the owner's text (JSON or raw), empty, structured");
      assertEq([f("categories", '["vegetables","honey"]'), f("categories", "[]")], ["Grønnsaker, Honning", "(tom)"], "v5: categories → the public names");
      const five = JSON.stringify(["Egg", "Lam", "Honning", "Ull", "Poteter"].map((name) => ({ name, category: "other" })));
      assertEq([f("products", five), f("products", '[{"name":"Poteter"},"Gulrøtter"]'), f("products", "[]")], ["5 varer", "Poteter, Gulrøtter", "(tom)"],
        "v6: products: up to three names, else «N varer»; empty → «(tom)»");
      assertEq([f("list", '["Lammekjøtt","Honning"]'), f("list", "ikke json")], ["Lammekjøtt, Honning", "ikke json"], "v7: a word list reads as a list; non-JSON as text");
      const long = f("text", TYNNE_ABOUT);
      assertTrue(long.length === lg.OWNER_AUDIT_TEXT_MAX && long.endsWith("…") && TYNNE_ABOUT.startsWith(long.slice(0, -1).trimEnd()), "v8: long text is cut to 80 characters with «…»", long);
      assertEq(f("text", "  Linje én\r\n\r\n  linje to  "), "Linje én linje to", "v8: whitespace and line breaks collapse");
      assertEq([f("text", "Skriv til Post.Gård@Gård-Eksempel.no eller ring"), f("text", "Kontakt: ola@gard"), f("text", "Følg oss @gardsbutikk")],
        ["Skriv til … eller ring", "Kontakt: …", "Følg oss @gardsbutikk"], "v9: e-mail addresses (also with æøå, also cut) become «…»; a handle is not an address");
      assertEq(f("products", JSON.stringify([{ name: "Bestill på ost@gard.no" }])), "Bestill på …", "v9: … also inside list items");
      // B1: every form stripEmailAddresses promises (lg comment), one by one.
      const forms: Array<[string, string, string]> = [
        ["[at]", "Skriv ola [at] gard.no nå", "Skriv … nå"],
        ["(at)", "Skriv ola(at)gard.no nå", "Skriv … nå"],
        ["«at»", "Skriv ola «at» gard.no nå", "Skriv … nå"],
        ["«[at]»", "Skriv ola«[at]»gard.no nå", "Skriv … nå"],
        ["{at}", "Skriv ola {at} gard.no nå", "Skriv … nå"],
        ["<at>", "Skriv ola <at> gard.no nå", "Skriv … nå"],
        ["(at) … (dot)", "Skriv ola (at) gard (dot) no nå", "Skriv … nå"],
        ["spaced @", "Skriv ola @ gard.no nå", "Skriv … nå"],
        ["fullwidth ＠", "Skriv ola\uFF20gard.no nå", "Skriv … nå"],
        ["small ﹫", "Skriv ola\uFE6Bgard.no nå", "Skriv … nå"],
        ["&#64;", "Skriv ola&#64;gard.no nå", "Skriv … nå"],
        ["&#x40;", "Skriv ola&#x40;gard.no nå", "Skriv … nå"],
        ["&commat;", "Skriv ola&commat;gard.no nå", "Skriv … nå"],
        ["%40", "Se https://x.no/?r=ola%40gard.no nå", "Se https://x.no/?r=… nå"],
        ["cut local@ at the end", "Kontakt ola@", "Kontakt …"],
        ["cut local@ before punctuation", "Kontakt ola@, takk", "Kontakt …, takk"],
        ["zero-width space in the local part", "Skriv ol\u200Ba@gard.no nå", "Skriv … nå"],
        ["zero-width space in the domain", "Skriv ola@ga\u200Brd.no nå", "Skriv … nå"],
        ["soft hyphen in the domain", "Skriv ola@ga\u00ADrd.no nå", "Skriv … nå"],
        ["word joiner (other \\p{Cf})", "Skriv ola@gard\u2060.no nå", "Skriv … nå"],
        ["decomposed å in the domain", "Skriv ola@ga\u030Ard.no nå", "Skriv … nå"],
        ["decomposed å in the local part", "Skriv pa\u030Al@gard.no nå", "Skriv … nå"],
        ["quoted local part", 'Skriv "ola nordmann"@gard.no nå', "Skriv … nå"],
        ["IP-literal domain", "Skriv ola@[127.0.0.1] nå", "Skriv … nå"],
        ["apostrophe in the local part", "Skriv o'brien@gard.no nå", "Skriv … nå"],
        ["two addresses", "a@b.no, c@d.no", "…, …"],
        ["survivor: handle", "Følg oss @gardsbutikk", "Følg oss @gardsbutikk"],
        ["survivor: «@ kveld»", "Ring 4740000000 @ kveld", "Ring 4740000000 @ kveld"],
        ["survivor: price", "Pris 50 kr @ 2 stk", "Pris 50 kr @ 2 stk"],
        ["survivor: «at» in prose / brackets without a dotted domain", "Vi håper at du kommer (at) gården", "Vi håper at du kommer (at) gården"],
        // review round 2
        ["[@]", "Skriv ola[@]gard.no nå", "Skriv … nå"],
        ["(@)", "Skriv ola (@) gard.no nå", "Skriv … nå"],
        ["@ then a space", "Skriv ola@ gard.no nå", "Skriv … nå"],
        ["%2540 (double-encoded)", "Skriv ola%2540gard.no nå", "Skriv … nå"],
        ["&#064; / &#X40;", "Skriv ola&#064;gard.no eller ola&#X40;gard.no", "Skriv … eller …"],
        ["survivor: handle with a dot", "Følg oss @gard.butikk på Instagram", "Følg oss @gard.butikk på Instagram"],
        ["survivor: decimal price", "Pris 50 kr @ 2.50 per stk", "Pris 50 kr @ 2.50 per stk"],
        ["survivor: clock time", "Åpent fra kl @ 10.00", "Åpent fra kl @ 10.00"],
        ["survivor: version numbers", "Versjon 1.2.3 @ 4.5", "Versjon 1.2.3 @ 4.5"],
        ["survivor: «40%40»", "Rabatt 40%40 kr", "Rabatt 40%40 kr"],
        ["survivor: an encoded «@» without a host after it", "Rabattkode SOMMER%4020 og A&#64;B", "Rabattkode SOMMER%4020 og A&#64;B"],
        ["not caught (documented): cut «ola@» before more words", "Kontakt ola@ og mer", "Kontakt ola@ og mer"],
        ["normalised text unchanged without an address: m², ½, ﬁ, ZWJ emoji", "Areal 10 m² og ½ kg, ﬁne varer 👨\u200D👩\u200D👧", "Areal 10 m² og ½ kg, ﬁne varer 👨\u200D👩\u200D👧"],
        ["normalised only when an address was replaced", "10 m² ola@gard.no", "10 m2 …"],
      ];
      for (const [what, input, expected] of forms) {
        assertEq(f("text", input), expected, `v9 (B1): ${what}`);
      }
      // M6: strip before cut — an address across the 80-character boundary leaves nothing behind.
      const boundary = f("text", "x".repeat(70) + " ola.nordmann@gard.no og mer tekst her");
      assertTrue(!boundary.includes("@") && !boundary.includes("ola") && !boundary.includes("nordmann"), "v9 (M6): the address is stripped before the cut, so no part of it survives", boundary);
      // Truncation by code point: an emoji at the cut is never split.
      const emoji = f("text", "a".repeat(78) + "😀😀😀");
      assertEq([emoji, Array.from(emoji).length, /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(emoji)],
        ["a".repeat(78) + "😀…", 80, false], "v11: text is cut by code point — 80 characters, no half emoji");
      // N5: internal pipeline notes are not shown in about/description.
      assertEq([f("prose", "Gård i Valdres. Kontakt ikke verifisert."), f("prose", "Venter på verifisering."), lg.OWNER_AUDIT_FIELDS.about.kind, lg.OWNER_AUDIT_FIELDS.description.kind],
        ["Gård i Valdres.", "(tom)", "prose", "prose"], "v12 (N5): about/description read without internal pipeline notes");
      // M20: zone-less SQLite text is UTC even when the process runs in Oslo time.
      const prevTz = process.env.TZ;
      try {
        process.env.TZ = "Europe/Oslo";
        const naiveShifted = new Date("2026-07-02 10:15:00").toISOString() !== "2026-07-02T10:15:00.000Z";
        assertEq([lg.parseOwnerAuditTime("2026-07-02 10:15:00")?.toISOString(), lg.formatOwnerAuditTime("2026-07-02 10:15:00"), lg.parseOwnerAuditTime("2026-01-02")?.toISOString()],
          ["2026-07-02T10:15:00.000Z", "02.07.2026, 12:15", "2026-01-02T00:00:00.000Z"],
          `v13 (M20): under TZ=Europe/Oslo zone-less text is still read as UTC (a plain Date parse ${naiveShifted ? "is" : "would be"} shifted)`);
      } finally {
        if (prevTz === undefined) delete process.env.TZ; else process.env.TZ = prevTz;
      }
      // Round 2, ReDoS: long values without an address stay linear, through shortText (cap) and stripEmailAddresses alone.
      // A fixed time limit alone goes red on a slow runner (lokal#1877: 248 ms in CI, 5–20 ms locally), so past 50 ms
      // the growth decides: 4x the text costs about 4x when linear and about 16x when quadratic.
      // CPU time of this thread only. process.cpuUsage() sums every thread, so concurrent GC marking or a worker is
      // charged to the long text and hardly to the short one: a linear 1.7 → 7.1 ms read as 1.7 → 30.4 ms with three
      // busy threads (dev-request 2026-12-26-lokal-redos-tidstest-tredje-gang-stopper-deploy; CI showed 1.7 → 60.1 ms).
      const cpuMs = (fn: () => void) => { const t0 = process.threadCpuUsage(); fn(); const d = process.threadCpuUsage(t0); return (d.user + d.system) / 1e3; };
      const N = 200_000, SHORT = N / 4, FAST_MS = 50, MAX_GROWTH = 8, MIN_ROUNDS = 3, MAX_ROUNDS = 10, HOPELESS_MS = 1000;
      /** A text over HOPELESS_MS is timed once more before it counts: one GC pause on this thread can take a second. */
      const cpuMsConfirmed = (fn: () => void) => { const ms = cpuMs(fn); return ms > HOPELESS_MS ? Math.min(ms, cpuMs(fn)) : ms; };
      /** Lowest CPU time of each size over the rounds: other load on the machine only ever adds time. */
      const growth = (fn: (v: string) => void, short: string, long: string) => {
        let tShort = Infinity, tLong = Infinity, ok = false;
        for (let round = 1; round <= MAX_ROUNDS && !ok; round++) {
          tShort = Math.min(tShort, cpuMsConfirmed(() => fn(short)));
          if (tShort > HOPELESS_MS) break; // about 1 ms when linear: do not start on a text that takes minutes
          tLong = Math.min(tLong, cpuMsConfirmed(() => fn(long)));
          if (tLong > HOPELESS_MS && tLong >= MAX_GROWTH * tShort) break;
          ok = tLong < FAST_MS || (round >= MIN_ROUNDS && tLong < MAX_GROWTH * tShort);
        }
        return { ok, text: `${tShort.toFixed(1)} → ${tLong.toFixed(1)} ms` };
      };
      const shapes: Array<[string, (n: number) => string]> = [
        ["letters", (n) => "a".repeat(n)], ["«a.»", (n) => "a.".repeat(n / 2)], ["«a-»", (n) => "a-".repeat(n / 2)], ["letters + « @»", (n) => "a".repeat(n - 2) + " @"],
        ["«a @ »", (n) => "a @ ".repeat(n / 4)], ["«a [at] »", (n) => "a [at] ".repeat(Math.floor(n / 7))], ["«a (at) a (dot) »", (n) => "a (at) a (dot) ".repeat(Math.floor(n / 15))],
        ["quotes", (n) => '"' + "a".repeat(63) + '" '.repeat(n / 2)], ["«æø.»", (n) => "æø.".repeat(Math.floor(n / 3))], ["«@a.»", (n) => "@a.".repeat(Math.floor(n / 3))],
        ["«x @ a.a.…1»", (n) => "x @ " + "a.".repeat(n / 2 - 4) + "1"],
      ];
      for (const [what, make] of shapes) {
        const short = make(SHORT), long = make(N);
        f("text", short); // warm
        const viaFormat = growth((v) => { f("text", v); }, short, long);
        const viaStrip = growth((v) => { lg.stripEmailAddresses(v); }, short, long);
        assertTrue(viaFormat.ok && viaStrip.ok, `v14 (ReDoS): 200k ${what} — the shown value and stripEmailAddresses alone each fast, or growing linearly from 50k`, `format ${viaFormat.text}, strip ${viaStrip.text}`);
      }
      // The cap keeps what the owner sees: an early address is still stripped, the cut word is dropped, the value ends with «…».
      const longText = `Skriv til ola@gard.no. ${"Lang tekst om gården vår. ".repeat(100)}`;
      const shownLong = f("text", longText);
      assertTrue(shownLong.startsWith("Skriv til …. Lang tekst") && shownLong.endsWith("…") && Array.from(shownLong).length <= lg.OWNER_AUDIT_TEXT_MAX && !shownLong.includes("@"),
        "v15: a value longer than the strip cap: early address stripped, cut to 80 with «…»", shownLong);
      assertEq([f("text", "x".repeat(5000)), lg.OWNER_AUDIT_STRIP_MAX], ["…", 1000], "v15: one word longer than the cap is dropped whole (no half token, no half address) and shows «…»");
      const row = (field_name: string, old_value: string | null, new_value: string | null) =>
        ({ id: field_name, field_name, old_value, new_value, changed_by: "system", changed_at: "2026-10-01T00:00:00Z", notes: null });
      assertEq(lg.ownerAuditFeedRows([row("is_verified", "1", "true"), row("opening_hours", "[]", null), row("about", "Tekst  her", "Tekst her"),
        row("categories", '["honey"]', '[ "honey" ]'), row("email", " a@b.no ", "a@b.no"),
        row("description", "Gård i Valdres. Kontakt ikke verifisert.", "Gård i Valdres.")]), [],
        "v10: a row whose values read the same before and after (raw text differs) is not shown — nothing changed for the owner");
      assertEq(lg.ownerAuditFeedRows([row("email", "a@b.no", "c@d.no")]).map((x) => [x.label, x.values_hidden, x.old_value, x.new_value]), [["E-post", true, null, null]],
        "v10: … while a real e-mail change is shown, without values");
    }

    // ── (w) who ──────────────────────────────────────────────────────────
    {
      const w = lg.ownerAuditWho;
      assertEq([
        w("owner", null),
        w("owner", "owner confirmed in stock: Pølse (B1)"),
        w("admin", "admin/test-claim-fixture arm (existing)"),
        w("admin", "cs-batch-1: kunden ba om retting · owner_consent=crm_msg_1"),
        w("admin", "batch:manual source:rfb-website-review-approve"),
        w("admin", "auto.updates=fill_empty; kilde=website_homepage https://x.no; run"),
        w("system", "auto.updates=automatic; kilde=website_homepage https://al.example.no; run-1"),
        w("system", 'tynne_profiler_slice2: godkjent av dommer ("ok") — kilde: https://al.example.no'),
        w("system", "rfb-contact-extraction https://al.example.no/kontakt batch:b2"),
        w("system", "batch:b-brreg source:brreg"),
        w("system", "batch-y: internal note removed"),
        w("system", null),
        w("unknown", "auto.updates=fill_empty; kilde=website_homepage"),
      ], ["Du", "Du", "Rett fra Bonden", "Rett fra Bonden", "Rett fra Bonden", "Rett fra Bonden",
        "Automatisk fra nettsiden din", "Automatisk fra nettsiden din", "Automatisk fra nettsiden din",
        "Rett fra Bonden", "Rett fra Bonden", "Rett fra Bonden", "Rett fra Bonden"],
      "w1: owner → «Du»; admin / CS / support → «Rett fra Bonden»; a system write with a website source → «Automatisk fra nettsiden din»; other system → «Rett fra Bonden»");
      // N2: only the writers' own note formats count; a free-text reason that mentions a website does not.
      assertEq([
        w("system", "batch-y: Daniel ba om retting — kilde: https://gard.example.no"),
        w("system", "batch-x: fjernet tekst, kilde=website_homepage https://gard.example.no"),
        w("system", "address-sweep kind=x kilde=website_about https://gard.example.no/om-oss"),
        w("system", "batch-z: rfb-contact-extraction https://gard.example.no batch:b1"),
        w("system", " auto.updates=fill_empty; kilde=website_homepage https://x.no; run"),
        w("system", "AUTO.UPDATES=fill_empty; kilde=website_homepage https://x.no; run"),
        w("system", "auto.updates=fill_empty"),
        w("system", 'tynne_profiler_slice2: godkjent av dommer ("ok") — kilde: https://x.no og mer'),
        w("system", "rfb-contact-extraction https://x.no/kontakt"),
      ], Array(9).fill("Rett fra Bonden"), "w2 (N2): a reason that only mentions «kilde: https://…» / «kilde=website_…», or a writer prefix not at the start or not in its own format, stays «Rett fra Bonden»");
    }

    // ── (a) the API on the real writers ──────────────────────────────────
    {
      // The portal save (owner) — real handler.
      const save = await invoke(updateProfile, makeReq({
        method: "POST", params: { id: A }, token: tokA,
        body: { phone: "+47 400 00 001", opening_hours: "Man–fre 10–17", description: `Ny tekst om gården. Skriv til ${OWNER_EMAIL} for bestilling.`, email: `ny@${A}.example.no` },
      }));
      assertEq([save.status, [...(save.body?.updated_fields || [])].sort()], [200, ["about", "email", "opening_hours", "phone"]], "a0: the owner's portal save writes four fields");
      // The product writer and the owner-relay phone writer — real functions.
      const { auditOwnerProductChange } = require("../services/owner-orderability") as typeof import("../services/owner-orderability");
      auditOwnerProductChange(db, A, "products.added", null, "Pølse", OWNER_EMAIL, "owner added a product (B1)");
      auditOwnerProductChange(db, A, "products.imported", null, "Ost, Smør", OWNER_EMAIL, "owner published 2 imported product(s) from run r1 (produktimport skive 3)");
      auditOwnerProductChange(db, A, "products.removed", "Brød", null, OWNER_EMAIL, "owner removed 1 product(s) in import run r1 (produktimport skive 3)");
      auditOwnerProductChange(db, A, "products.availability", null, "in_stock", OWNER_EMAIL, "owner confirmed in stock: Pølse (B1)");
      const { recordOwnerRelayPhoneAudit } = require("../services/phone-source-write-guard") as typeof import("../services/phone-source-write-guard");
      recordOwnerRelayPhoneAudit(db as any, A, "+47 400 00 001", "+47 400 00 002", { channel: "email", ref: "<msg-1@mail.example.com>", received_at: "2026-11-01T10:00:00Z" }, "cs");
      // Rows exactly as the other writers store them.
      const actNote = "order-activation-link:abcdef0123456789 (activated)";
      audit(A, "is_verified", "0", "1", "owner", "2026-10-05T08:00:00.000Z", actNote, OWNER_EMAIL);
      audit(A, "claimed_at", null, "2026-10-05T08:00:00.000Z", "owner", "2026-10-05T08:00:00.000Z", actNote, OWNER_EMAIL);
      audit(A, "claimed_via", null, "order_activation_link", "owner", "2026-10-05T08:00:00.000Z", actNote, OWNER_EMAIL);
      audit(A, "order_notifications_opt_in", "0", "1", "owner", "2026-10-05T08:00:00.000Z", actNote, OWNER_EMAIL);
      audit(A, "visibility.profile", "on", "off (pause til 2026-12-01)", "owner", "2026-10-06T09:00:00.000Z", "owner paused profile (S1b punkt 6)", OWNER_EMAIL);
      audit(A, "order_notification_email", OWNER_EMAIL, `ordre@${A}.example.no`, "owner", "2026-10-07T09:00:00.000Z",
        "owner confirmed new order e-mail from the new address (S1b punkt 7); previous recipient was contact_email", OWNER_EMAIL);
      const csNote = "cs-batch-1: kunden ba om retting · owner_consent=crm_msg_1";
      audit(A, "products", JSON.stringify(["Egg", "Lam", "Honning", "Ull", "Poteter"].map((name) => ({ name }))), JSON.stringify([{ name: "Poteter" }, { name: "Gulrøtter" }]), "admin", "2026-10-08T09:00:00.000Z", csNote);
      audit(A, "specialties", "[]", '["Lammekjøtt","Honning"]', "admin", "2026-10-08T09:00:01.000Z", csNote);
      audit(A, "certifications", '["Debio"]', "[]", "admin", "2026-10-08T09:00:02.000Z", csNote);
      audit(A, "address", null, "Gardsveien 1", "system", "2026-07-02 10:15:00", "batch:b-brreg source:brreg");
      audit(A, "address", "Gardsveien 1", "Gardsveien 1", "system", "2026-10-15 10:00:00", "batch:b-brreg source:brreg"); // a no-op row
      audit(A, "description", "Gård i Valdres. INTERN: ring først", "Gård i Valdres.", "system", "2026-10-09T09:00:00.000Z", "batch-y: internal note removed");
      audit(A, "about", "", TYNNE_ABOUT, "system", "2026-10-10T09:00:00.000Z", 'tynne_profiler_slice2: godkjent av dommer ("ok") — kilde: https://al-owner.example.no');
      audit(A, "contact_email", "", OWNER_EMAIL, "system", "2026-10-11T09:00:00.000Z", "rfb-contact-extraction https://al-owner.example.no/kontakt batch:b2");
      audit(A, "url", "", `https://${A}.example.no`, "system", "2026-10-28T09:00:00.000Z", "batch-u: url fix");
      audit(A, "is_active", "1", "0", "system", "2026-09-01T09:00:00.000Z", "batch-d: duplicate | evidence: x");
      // Technical rows, newer than most shown rows (they must not eat the LIMIT).
      const tech: Array<[string, string | null, string | null, "owner" | "admin" | "system"]> = [
        ["agents.row", null, "created", "admin"], ["origin", null, "claim_test_fixture", "admin"], ["catalog_hidden", null, "1", "admin"],
        ["agent_knowledge.data_source", "hybrid", "auto", "admin"], ["data_source", "owner", "auto", "system"], ["agent_claims", "1", "0", "admin"],
        ["magic_links", "2", "0", "admin"], ["owner_profile_pause", "1", "0", "admin"], ["owner_order_email_change.pending", "1", "0", "admin"],
        ["business_type", "farm", "shop", "admin"], ["retail_focus", "0", "1", "admin"], ["verification_status", "terminal_unconfirmable", "pending_verify", "system"],
        ["field_provenance", "{}", `{"email":[{"value":"${OWNER_EMAIL}"}]}`, "system"], ["field_provenance.address", "[]", '[{"a":1}]', "admin"],
        ["merge", A, "al-survivor", "system"], ["tags", "[]", '["lam"]', "admin"], ["curated_fields", "{}", '{"about":{"by":"owner"}}', "owner"],
        ["owner_locks", "[]", '["about"]', "owner"], ["notes", null, "Intern merknad", "admin"], ["version", "1", "2", "system"],
        ["last_enriched_at", null, "2026-10-20T00:00:00Z", "system"], ["products.availability_updated_at", null, "2026-10-20 00:00:00", "owner"],
        ["some_future_column", "a", "b", "system"],
      ];
      tech.forEach(([field, o, n, by], i) => audit(A, field, o, n, by, `2026-10-20T00:00:${String(i).padStart(2, "0")}.000Z`, `technical ${OWNER_EMAIL}`));

      const r = await feed(A, tokA, "200");
      const rows: any[] = r.body?.audits ?? [];
      const byField = (f: string) => rows.filter((x) => x.field_name === f);
      const one = (f: string) => byField(f)[0] ?? {};
      assertEq([r.status, r.body?.success, r.body?.count, rows.length, r.body?.agent_id], [200, true, 22, 22, A], "a1: 200, the 22 rows the owner sees (the no-op and technical rows are not among them)");
      assertEq(Object.keys(rows[0] || {}), ["id", "field_name", "label", "old_value", "new_value", "values_hidden", "who", "changed_at", "when"],
        "a1: each row carries only what the log shows (no notes, no changed_by_email, no raw changed_by)");
      const expectRow = (f: string, label: string, oldV: string | null, newV: string | null, who: string, what: string) =>
        assertEq([one(f).label, one(f).old_value, one(f).new_value, one(f).who], [label, oldV, newV, who], what);
      // AC1 — Norwegian names, readable values.
      expectRow("is_verified", "Bekreftet eier", "Nei", "Ja", "Du", "a2 (AC1): is_verified → «Bekreftet eier: Nei → Ja», by the owner (order activation)");
      expectRow("claimed_at", "Eierskap bekreftet", "(tom)", "05.10.2026, 10:00", "Du", "a2 (AC1): claimed_at → a Norwegian date and time");
      expectRow("opening_hours", "Åpningstider", "(tom)", "Man–fre 10–17", "Du", "a2 (AC1): opening_hours → «Åpningstider» (the owner's save)");
      assertEq(byField("about").map((x) => [x.label, x.old_value, x.new_value, x.who]), [
        ["Om produsenten", "Liten familiegård.", "Ny tekst om gården. Skriv til … for bestilling.", "Du"],
        ["Om produsenten", "(tom)", lg.formatOwnerAuditValue("text", TYNNE_ABOUT), "Automatisk fra nettsiden din"],
      ], "a2 (AC1): about → «Om produsenten»; the address inside the text is gone; a long text is cut with «…»");
      const ownerPhone = byField("phone").find((x) => x.who === "Du") ?? {};
      assertEq([ownerPhone.label, ownerPhone.old_value, ownerPhone.new_value], ["Telefon", "+47 400 00 000", "+47 400 00 001"], "a2: the owner's phone save");
      assertEq(byField("phone").map((x) => x.who).sort(), ["Du", "Rett fra Bonden"], "a2 (AC2): the owner-relay phone write (customer service) → «Rett fra Bonden»");
      expectRow("order_notifications_opt_in", "Ta imot bestillinger", "Nei", "Ja", "Du", "a2: order notifications → «Ta imot bestillinger: Nei → Ja»");
      expectRow("visibility.profile", "Profilen er synlig", "Ja", "Nei", "Du", "a2: the pause → «Profilen er synlig: Ja → Nei»");
      expectRow("products", "Varer", "5 varer", "Poteter, Gulrøtter", "Rett fra Bonden", "a2 (AC2): a customer-service product correction → «Varer: 5 varer → Poteter, Gulrøtter», «Rett fra Bonden»");
      expectRow("specialties", "Spesialiteter", "(tom)", "Lammekjøtt, Honning", "Rett fra Bonden", "a2: specialties as a list");
      expectRow("certifications", "Sertifiseringer", "Debio", "(tom)", "Rett fra Bonden", "a2: an emptied list → «(tom)»");
      expectRow("description", "Kort beskrivelse", "Gård i Valdres. INTERN: ring først", "Gård i Valdres.", "Rett fra Bonden", "a2 (AC2): a system sweep → «Rett fra Bonden»");
      expectRow("url", "Nettside", "(tom)", `https://${A}.example.no`, "Rett fra Bonden", "a2: url → «Nettside»");
      expectRow("is_active", "Aktiv profil", "Ja", "Nei", "Rett fra Bonden", "a2: is_active → «Aktiv profil»");
      expectRow("address", "Adresse", "(tom)", "Gardsveien 1", "Rett fra Bonden", "a2: a Brreg system write → «Rett fra Bonden»; the no-op row is left out");
      assertEq(byField("address").length, 1, "a2: … exactly one address row");
      expectRow("products.added", "Ny vare", "(tom)", "Pølse", "Du", "a2: products.added → «Ny vare»");
      expectRow("products.imported", "Varer hentet fra nettsiden", "(tom)", "Ost, Smør", "Du", "a2: products.imported");
      expectRow("products.removed", "Varer fjernet", "Brød", "(tom)", "Du", "a2: products.removed");
      // E-mail fields: shown, without values.
      for (const [f, label, who] of [["email", "E-post", "Du"], ["order_notification_email", "Bestillinger sendes til", "Du"], ["contact_email", "E-post", "Automatisk fra nettsiden din"]] as const) {
        assertEq([one(f).label, one(f).values_hidden, one(f).old_value, one(f).new_value, one(f).who], [label, true, null, null, who], `a3 (AC3): ${f} → «${label}» without values, ${who}`);
      }
      assertTrue(rows.filter((x) => x.values_hidden).length === 3 && rows.filter((x) => !x.values_hidden).every((x) => typeof x.old_value === "string" && typeof x.new_value === "string"),
        "a3: only the three e-mail rows hide values; every other row has text values");
      // AC1/AC3 — hidden rows.
      assertEq(rows.filter((x) => !(x.field_name in lg.OWNER_AUDIT_FIELDS)).length, 0, "a4 (AC1): no row outside the table");
      for (const f of ["claimed_via", "agent_knowledge.data_source", "origin", "agent_claims", "catalog_hidden", "field_provenance", "products.availability", "some_future_column"]) {
        assertEq(byField(f).length, 0, `a4 (AC1): no ${f} row`);
      }
      // AC3 — the JSON carries no address, no notes, no hidden field.
      const json = JSON.stringify(r.body);
      assertTrue(!json.includes("@"), "a5 (AC3): no e-mail address anywhere in the my-audit JSON", json.match(/.{20}@.{20}/)?.[0]);
      for (const leak of ["notes", "changed_by_email", "order-activation-link", "owner_consent", "owner_relay", "batch", "source:brreg", "kilde", "tynne_profiler", "rfb-contact-extraction", "technical", "claim_test_fixture", "order_activation_link", "hybrid", "terminal_unconfirmable", "Intern merknad"]) {
        assertTrue(!json.includes(leak), `a5 (AC3): «${leak}» is not in the JSON`);
      }
      // Time and order.
      assertEq([one("is_verified").when, one("url").when, one("address").when, one("url").changed_at], ["05.10.2026, 10:00", "28.10.2026, 10:00", "02.07.2026, 12:15", "2026-10-28T09:00:00.000Z"],
        "a6: «when» is Norwegian time in Europe/Oslo (CEST, CET, SQLite text as UTC); changed_at is ISO");
      const times = rows.map((x) => Date.parse(x.changed_at));
      assertTrue(times.every((t, i) => i === 0 || times[i - 1] >= t), "a6: newest first, whatever the stored time format");
      assertEq(rows.slice(-2).map((x) => x.field_name), ["is_active", "address"], "a6: the oldest two rows are last");
      // The LIMIT counts only shown rows.
      const r20 = await feed(A, tokA);
      assertEq([r20.body?.count, (r20.body?.audits ?? []).map((x: any) => x.field_name).slice(-1)[0], (r20.body?.audits ?? []).some((x: any) => x.field_name === "address" || x.field_name === "is_active")],
        [20, "is_verified", false], "a7: limit 20 → the 20 newest shown rows (23 newer technical rows do not count)");
      assertEq([(await feed(A, tokA, "2")).body?.count, (await feed(A, tokA, "-1")).body?.count, (await feed(A, tokA, "abc")).body?.count, (await feed(A, tokA, "999")).body?.count],
        [2, 1, 20, 22], "a7: limit 2 → 2; a negative limit → 1 (never «no limit»); junk → 20; above 200 → capped");
      // N1: rows that read the same are dropped after SQL, yet the owner still gets `limit` rows.
      const F = "al-noop";
      insAgent.run(F, `Gård ${F}`, `post@${F}.example.no`, `https://${F}.example.no`, `key-${F}`, "[]", 1, "2026-10-01T00:00:00.000Z");
      for (let i = 0; i < 3; i++) audit(F, "phone", `+47 1${i}`, `+47 2${i}`, "owner", `2026-09-0${i + 1}T09:00:00.000Z`, null);
      // 60 newer look-alike rows sharing ONE timestamp: the second batch continues on rowid (keyset).
      for (let i = 0; i < 60; i++) audit(F, "is_verified", "1", "true", "system", "2026-10-01T00:00:00.000Z", "noop");
      assertEq([lg.readOwnerAuditFeed(db, F, 3).length, lg.readOwnerAuditFeed(db, F, 2).map((x) => x.old_value), lg.readOwnerAuditFeed(db, F, 200).length],
        [3, ["+47 12", "+47 11"], 3], "a7b (N1): 60 newer rows that read the same do not shrink the answer — limit 3 → 3, limit 2 → the 2 newest shown rows");
      audit(F, "phone", "+47 30", "+47 31", "owner", "ikke en tid", null);
      assertEq(lg.readOwnerAuditFeed(db, F, 200).map((x) => [x.old_value, x.when]), [["+47 12", "03.09.2026, 11:00"], ["+47 11", "02.09.2026, 11:00"], ["+47 10", "01.09.2026, 11:00"], ["+47 30", ""]],
        "a7c: a row with an unreadable time sorts last and is still read (keyset on -1)");
      // The keyset continuation reaches a row with an unreadable time (COALESCE -1), not only the first batch.
      const H = "al-badtime";
      insAgent.run(H, `Gård ${H}`, `post@${H}.example.no`, `https://${H}.example.no`, `key-${H}`, "[]", 1, "2026-10-01T00:00:00.000Z");
      for (let i = 0; i < 60; i++) audit(H, "is_verified", "1", "true", "system", "2026-10-01T00:00:00.000Z", "noop");
      audit(H, "phone", "+47 40", "+47 41", "owner", "ikke en tid", null);
      assertEq(lg.readOwnerAuditFeed(db, H, 1).map((x) => [x.new_value, x.changed_at]), [["+47 41", ""]],
        "a7c: past a first batch of look-alike rows, the second query still reaches the row with an unreadable time");
      // Technical rows never use up the scan window: SQL drops them before the bound applies.
      const J = "al-technical";
      insAgent.run(J, `Gård ${J}`, `post@${J}.example.no`, `https://${J}.example.no`, `key-${J}`, "[]", 1, "2026-10-01T00:00:00.000Z");
      audit(J, "phone", "+47 50", "+47 51", "owner", "2026-06-01T09:00:00.000Z", null);
      db.transaction(() => { for (let i = 0; i < 1100; i++) audit(J, "origin", "a", `b${i}`, "admin", "2026-10-01T00:00:00.000Z", "x"); })();
      assertEq(lg.readOwnerAuditFeed(db, J, 20).map((x) => x.new_value), ["+47 51"], "a7e: 1100 newer technical rows do not fill the scan window (filtered in SQL)");
      // Round 2: the refill is bounded. An owner re-saving with different whitespace makes rows SQL keeps and JS drops.
      const G = "al-bounded";
      insAgent.run(G, `Gård ${G}`, `post@${G}.example.no`, `https://${G}.example.no`, `key-${G}`, "[]", 1, "2026-10-01T00:00:00.000Z");
      audit(G, "phone", "+47 1", "+47 2", "owner", "2026-06-01T09:00:00.000Z", null); // older than the scan window
      const insMany = db.transaction(() => {
        for (let i = 0; i < 3000; i++) audit(G, "about", "Vi  har egg", "Vi har  egg", "owner", "2026-07-01T09:00:00.000Z", null);
      });
      insMany();
      audit(G, "phone", "+47 2", "+47 3", "owner", "2026-08-01T09:00:00.000Z", null); // newest
      const t0 = process.hrtime.bigint();
      const bounded = lg.readOwnerAuditFeed(db, G, 20);
      const took = Number(process.hrtime.bigint() - t0) / 1e6;
      assertEq([bounded.map((x) => x.new_value), lg.OWNER_AUDIT_SCAN_MAX], [["+47 3"], 1000],
        "a7d (round 2): 3000 look-alike rows — the scan stops after OWNER_AUDIT_SCAN_MAX rows and returns the newest shown rows found (the row beyond the window is not reached)");
      assertTrue(took < 500, "a7d: … in bounded time", `${took.toFixed(1)} ms`);
      // Auth unchanged.
      assertEq((await invoke(myAudit, makeReq({ params: { agentId: A } }))).status, 401, "a8: no session → 401");
      assertEq((await feed(A, tokB)).status, 403, "a8: another agent's session → 403");
    }

    // ── (n) the nightly owner refresh ────────────────────────────────────
    {
      const orf = require("../services/rfb-owner-refresh") as typeof import("../services/rfb-owner-refresh");
      db.prepare("UPDATE agents SET claimed_at = '2026-10-01T00:00:00.000Z', description = '' WHERE id = ?").run(B);
      db.prepare("UPDATE agent_knowledge SET verification_status = 'pending_verify', about = '' WHERE agent_id = ?").run(B);
      const hp = (field: string, table: "agent_knowledge" | "agents", value: string) => ({
        agent_id: B, field, table, column_value: value,
        provenance: { source_type: "website_homepage", value, fetched_at: "2026-11-02T03:00:00.000Z", source_url: `https://${B}.example.no` },
      });
      process.env.OWNER_AUTO_UPDATES_ENABLED = "1";
      const out = orf.applyOwnerRefreshWrites(db as any, B, [
        hp("about", "agent_knowledge", NIGHT_ABOUT),
        hp("description", "agents", NIGHT_ABOUT),
        hp("categories", "agents", JSON.stringify(["vegetables", "organic", "honey"])),
      ] as any, { runId: "run-al-night", now: new Date("2026-11-02T03:15:00.000Z") } as any);
      delete process.env.OWNER_AUTO_UPDATES_ENABLED;
      assertEq(out.written.map((x: any) => x.field), ["about", "description", "categories"], "n0: the real owner refresh writes about, description, categories (fill_empty)");
      const stored = db.prepare("SELECT field_name, changed_by, notes FROM agent_knowledge_audit WHERE agent_id = ? ORDER BY rowid").all(B) as any[];
      assertTrue(stored.length === 3 && stored.every((x) => x.changed_by === "system" && x.notes.startsWith("auto.updates=fill_empty; kilde=website_homepage")),
        "n0: … as system rows with the «auto.updates=…; kilde=website_homepage …» note");
      const r = await feed(B, tokB);
      assertEq((r.body?.audits ?? []).map((x: any) => [x.field_name, x.label, x.old_value, x.new_value, x.who, x.when]), [
        ["categories", "Kategorier", "(tom)", "Grønnsaker, Honning", "Automatisk fra nettsiden din", "02.11.2026, 04:15"],
        ["description", "Kort beskrivelse", "(tom)", NIGHT_ABOUT_SHOWN, "Automatisk fra nettsiden din", "02.11.2026, 04:15"],
        ["about", "Om produsenten", "(tom)", NIGHT_ABOUT_SHOWN, "Automatisk fra nettsiden din", "02.11.2026, 04:15"],
      ], "n1 (AC1/AC2): the nightly rows → «Kategorier» (public names), «Kort beskrivelse», «Om produsenten», «Automatisk fra nettsiden din»");
      const json = JSON.stringify(r.body);
      assertTrue(!/auto\.updates|kilde|website_homepage|run-al-night|example\.no/.test(json), "n2 (AC3): the note (choice, source, URL, run id) is not in the JSON", json);
    }

    // ── (c) the claim-test fixture ───────────────────────────────────────
    {
      process.env.ADMIN_KEY = "owner-audit-log-test-admin-key";
      registry = (require("../services/marketplace-registry") as typeof import("../services/marketplace-registry")).marketplaceRegistry as any;
      clearRegistryCaches();
      cfMod = require("./admin-test-claim-fixture") as typeof import("./admin-test-claim-fixture");
      cfMod.__setTestClaimFixtureDbForTesting(db as any);
      const fixtureRoute = findRouteHandler(cfMod.default, "/", "post");
      const call = (body: Record<string, unknown>) => invoke(fixtureRoute, makeReq({ method: "POST", body: { ...body, apply: true }, headers: { "x-admin-key": process.env.ADMIN_KEY! } }));
      const created = await call({ mode: "arm", farm_email: FARM_EMAIL });
      const C = String(created.body?.agent_id || "");
      assertEq([created.status, created.body?.target, !!C], [200, "create", true], "c0: the real fixture route creates the claim-test profile");
      // A verified claim on it, then «arm» again (the reset).
      db.prepare("UPDATE agents SET is_verified = 1, claimed_at = '2026-11-01T09:00:00.000Z', claimed_via = 'claim_code' WHERE id = ?").run(C);
      db.prepare("UPDATE agent_knowledge SET data_source = 'hybrid' WHERE agent_id = ?").run(C);
      db.prepare(`INSERT INTO agent_claims (id, agent_id, claimant_name, claimant_email, status, verified_at) VALUES ('al-claim-1', ?, 'Kari', ?, 'verified', '2026-11-01T09:00:00.000Z')`).run(C, FARM_EMAIL);
      session(C, FARM_EMAIL); // a magic link the reset removes
      const rearmed = await call({ mode: "arm", farm_email: FARM_EMAIL, agent_id: C });
      assertEq([rearmed.status, rearmed.body?.target], [200, "existing"], "c0: arm again resets the claimed fixture");
      const storedFields = (db.prepare("SELECT field_name FROM agent_knowledge_audit WHERE agent_id = ? ORDER BY rowid").all(C) as any[]).map((x) => x.field_name);
      assertEq(storedFields, ["agents.row", "origin", "catalog_hidden", "is_active", "is_verified", "agent_knowledge.email",
        "is_verified", "claimed_at", "claimed_via", "agent_knowledge.data_source", "agent_claims", "magic_links"],
        "c1: the fixture's admin writes store these rows (all still in the database)");
      const tokC = session(C, FARM_EMAIL);
      const r = await feed(C, tokC);
      assertEq((r.body?.audits ?? []).map((x: any) => [x.field_name, x.label, x.old_value, x.new_value, x.values_hidden, x.who]), [
        ["claimed_at", "Eierskap bekreftet", "01.11.2026, 10:00", "(tom)", false, "Rett fra Bonden"],
        ["is_verified", "Bekreftet eier", "Ja", "Nei", false, "Rett fra Bonden"],
        ["agent_knowledge.email", "E-post", null, null, true, "Rett fra Bonden"],
        ["is_verified", "Bekreftet eier", "(tom)", "Nei", false, "Rett fra Bonden"],
        ["is_active", "Aktiv profil", "(tom)", "Ja", false, "Rett fra Bonden"],
      ], "c2 (AC1/AC2/AC5): the fixture's log shows only readable rows, «Rett fra Bonden»; agents.row, origin, catalog_hidden, claimed_via, agent_knowledge.data_source, agent_claims, magic_links are hidden");
      const json = JSON.stringify(r.body);
      assertTrue(!json.includes("@") && !/test-claim-fixture|claim_test_fixture|claim_code|hybrid|data_source|agent_claims|magic_links|origin|catalog_hidden|agents\.row/.test(json),
        "c3 (AC3): no farm e-mail, note or hidden field in the fixture's JSON", json);
    }

    // ── (p) the portal script on the real API answer ─────────────────────
    async function runScript(agentId: string, token: string, override?: unknown): Promise<string> {
      const page = await invoke(portalPage, makeReq({ params: { agentId }, token }));
      const code = inlineJsScripts(String(page.body || "")).find((c) => c.includes("my-audit")) || "";
      const answer = override ?? (await feed(agentId, token)).body;
      const ul: any = { innerHTML: "" };
      const form: any = { addEventListener() { /* save not exercised here */ }, querySelector() { return {}; }, submit() { /* idem */ } };
      const document = { getElementById(x: string) { return x === "ep-audit" ? ul : x === "ep-profile-form" ? form : null; } };
      const fetch = (url: string) => Promise.resolve({ ok: true, json: () => Promise.resolve(url.includes("my-audit") ? answer : { success: true }) });
      class FormData { get() { return null; } }
      const window: any = { fetch, location: { pathname: `/eier/${agentId}/portal`, href: "" } };
      vm.runInContext(code, vm.createContext({ window, document, fetch, FormData, JSON, String, Date, Promise, console: { log() {}, error() {} } }));
      for (let i = 0; i < 6; i++) await new Promise<void>((r) => setImmediate(r));
      return String(ul.innerHTML);
    }
    {
      const html = await runScript(A, tokA);
      assertEq((html.match(/<li class="ep-audit-item">/g) || []).length, 20, "p1: the portal script renders the 20 newest shown rows");
      for (const part of ["<strong>Telefon</strong>: +47 400 00 000 → +47 400 00 001", "<strong>E-post</strong> endret<div", "<strong>Åpningstider</strong>: (tom) → Man–fre 10–17",
        "· Du</div>", "· Rett fra Bonden</div>", "· Automatisk fra nettsiden din</div>", "<strong>Bestillinger sendes til</strong> endret"]) {
        assertTrue(html.includes(part), `p1 (AC1/AC2): the log shows «${part}»`, html);
      }
      assertTrue(!html.includes("@") && !html.includes("endret av") && !html.includes("Support") && !html.includes("(tomt)") && !html.includes("null") && !html.includes("undefined") && !/<strong>[a-z_.]+<\/strong>/.test(html),
        "p2: no address, no old wording, no raw field name, no null/undefined", html);
      // M22: the script escapes every field it renders, the label included.
      const evil = { success: true, audits: [{ id: "x", field_name: "phone", label: '<img src=x onerror="a">&', old_value: "<b>", new_value: "&", values_hidden: false, who: "<i>", changed_at: "2026-10-01T00:00:00.000Z", when: "<u>" },
        { id: "y", field_name: "email", label: "<script>E</script>", old_value: null, new_value: null, values_hidden: true, who: "Du", changed_at: "2026-10-01T00:00:00.000Z", when: "01.10.2026, 02:00" }] };
      const esc = await runScript(A, tokA, evil);
      assertTrue(esc.includes("<strong>&lt;img src=x onerror=&quot;a&quot;&gt;&amp;</strong>: &lt;b&gt; → &amp;") && esc.includes("&lt;u&gt; · &lt;i&gt;") && esc.includes("<strong>&lt;script&gt;E&lt;/script&gt;</strong> endret")
        && !/<img|<script|<b>|<i>|<u>/.test(esc), "p3 (M22): label, values, when and who are HTML-escaped by the portal script", esc);
    }

    // ── (e) AC4: the empty state ─────────────────────────────────────────
    {
      audit(D, "origin", null, "discovery", "admin", "2026-10-01T00:00:00.000Z", "x");
      audit(D, "agent_knowledge.data_source", "auto", "hybrid", "admin", "2026-10-01T00:00:01.000Z", "x");
      audit(D, "phone", "+47 1", "+47 1", "system", "2026-10-01T00:00:02.000Z", "no-op");
      for (const [id, tok, what] of [[D, tokD, "only hidden and no-op rows"], [E, tokE, "no rows at all"]] as const) {
        const r = await feed(id, tok);
        assertEq([r.status, r.body?.success, r.body?.count, r.body?.audits], [200, true, 0, []], `e1 (AC4): ${what} → an empty list`);
        const html = await runScript(id, tok);
        assertEq(html, '<li class="ep-audit-item ep-audit-meta">Ingen endringer ennå.</li>', `e2 (AC4): ${what} → «Ingen endringer ennå.»`);
      }
    }
  } catch (err: any) {
    failed++;
    failures.push(`owner-audit-log: unexpected error: ${String(err?.stack || err)}`);
  } finally {
    try { cfMod?.__setTestClaimFixtureDbForTesting(null); } catch { /* ignore */ }
    clearRegistryCaches();
    (globalThis as any).fetch = prevFetch;
    for (const k of ENV_KEYS) { if (prevEnv[k] === undefined) delete process.env[k]; else process.env[k] = prevEnv[k]; }
    console.log = prevLog;
    console.warn = prevWarn;
    if (prevDb) initMod.__setDbForTesting(prevDb);
    try { db.close(); } catch { /* best-effort */ }
  }
  return { passed, failed, failures };
}

if (require.main === module) {
  runOwnerAuditLogTests({ log: true }).then((r) => {
    console.info(`owner-audit-log: ${r.passed} passed, ${r.failed} failed`);
    for (const f of r.failures) console.info(f);
    process.exit(r.failed ? 1 : 0);
  });
}
