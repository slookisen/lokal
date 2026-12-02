/**
 * admin-agents-content-correction-phone.test.ts — dev-request
 * 2026-11-30-rfb-gammelt-lager-om-oss-og-telefon-repareres, point 6 / AK4.
 *
 * POST /admin/agents/content-correction gains { field: "phone", remove: true }:
 * an audited, reason-carrying removal of agent_knowledge.phone. The audit row
 * is the mark services/admin-removed-phone.ts reads, so the automatic phone
 * writers do not fill the SAME number back in.
 *
 * Covers: dry-run writes nothing; reason required; apply empties the column,
 * writes one audit row (old number, NULL, admin, reason, sources); unchanged /
 * owner lock / verified claim / curated lock / invalid shapes / write pause;
 * owner consent; the re-fill guard on PUT /api/marketplace/agents/:id/knowledge
 * (admin lane), PUT /admin/knowledge, the Brreg backfill, the Places batch and
 * the Bondens marked harvest
 * (same number refused in any format, a different number still written by the
 * normal rules, the owner lane still wins, controls without a removal).
 *
 * Harness as admin-corrected-address-guard.test.ts: ":memory:" DB as the
 * global handle and the route's seam, router.handle() with fake req/res,
 * stubbed page fetch / global fetch — no network. Globals restored in finally.
 * Standalone: npx tsx src/routes/admin-agents-content-correction-phone.test.ts
 */

import Database from "better-sqlite3";
import * as initMod from "../database/init";

export interface TestSummary {
  passed: number;
  failed: number;
  failures: string[];
}

interface RouteResult {
  status: number;
  body: any;
}

function callRoute(
  router: any,
  opts: { method?: string; url: string; headers?: Record<string, string>; body?: any; query?: Record<string, string> },
): Promise<RouteResult> {
  return new Promise((resolve) => {
    const headers = opts.headers || {};
    const req: any = {
      method: opts.method || "POST",
      url: opts.url,
      originalUrl: opts.url,
      query: opts.query || {},
      headers,
      body: opts.body,
      ip: "127.0.0.1",
      get(name: string) {
        return headers[name.toLowerCase()];
      },
    };
    const res: any = {
      statusCode: 200,
      status(code: number) {
        this.statusCode = code;
        return this;
      },
      json(payload: any) {
        resolve({ status: this.statusCode, body: payload });
        return this;
      },
      end() {
        resolve({ status: this.statusCode, body: undefined });
        return this;
      },
    };
    router.handle(req, res, (err?: any) => {
      if (err) resolve({ status: 500, body: { error: String(err) } });
      else resolve({ status: 0, body: undefined });
    });
  });
}

function htmlResponse(html: string, status = 200, url = ""): any {
  const bytes = new TextEncoder().encode(html);
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: status === 200 ? "OK" : "ERR",
    url,
    redirected: false,
    headers: { get: (n: string) => (n.toLowerCase() === "content-type" ? "text/html; charset=utf-8" : null) },
    arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
  };
}

const OLD_PHONE = "+47 41 63 44 22";
const OTHER_PHONE = "+47 99 88 77 66";
const SRC = "https://planbi.example.no/blogg/stilling";
const SRC_PAGE = `<html><body><h1>Vi søker</h1><p>Ring 41 63 44 22 eller 99 88 77 66 for mer om stillingen.</p></body></html>`;
const REC = (value: string, source_type: string, source_url?: string) => ({
  value, source_type, fetched_at: "2026-05-02T00:00:00Z", ...(source_url ? { source_url } : {}),
});
const FP = JSON.stringify({ phone: [REC(OLD_PHONE, "google_places"), REC("41634422", "homepage", SRC), REC("+4722222222", "brreg")] });

export async function runContentCorrectionPhoneTests(opts: { log?: boolean } = {}): Promise<TestSummary> {
  const log = opts.log ?? false;
  let passed = 0;
  let failed = 0;
  const failures: string[] = [];
  function assertEq(actual: unknown, expected: unknown, label: string): void {
    if (JSON.stringify(actual) === JSON.stringify(expected)) {
      passed++;
      if (log) console.log(`  ok ${label}`);
    } else {
      failed++;
      const msg = `✗ ${label}\n    expected: ${JSON.stringify(expected)}\n    actual:   ${JSON.stringify(actual)}`;
      failures.push(msg);
      if (log) console.log("  " + msg);
    }
  }
  function assertTrue(cond: boolean, label: string): void {
    assertEq(!!cond, true, label);
  }

  const prevDb = initMod.__peekDbForTesting();
  const prevAdminKey = process.env.ADMIN_KEY;
  const prevAnalyticsAdminKey = process.env.ANALYTICS_ADMIN_KEY;
  const prevPlacesKey = process.env.GOOGLE_PLACES_API_KEY;
  const prevFetch = (globalThis as any).fetch;
  const ADMIN_KEY = "content-correction-phone-test-key";
  const db = new Database(":memory:");
  db.pragma("foreign_keys = OFF");
  let ccMod: any = null;
  let phoneGuard: any = null;
  try {
    initMod.__setDbForTesting(db as any);
    initMod.__initSchemaForTesting(db as any);
    process.env.ADMIN_KEY = ADMIN_KEY;
    delete process.env.ANALYTICS_ADMIN_KEY;
    process.env.GOOGLE_PLACES_API_KEY = "test-places-key";

    phoneGuard = require("../services/phone-source-write-guard");
    phoneGuard.__setPhoneGuardFetchImplForTesting((async (url: string) =>
      String(url) === SRC ? htmlResponse(SRC_PAGE, 200, SRC) : htmlResponse("<html><body>nei</body></html>", 404, String(url))) as any);
    phoneGuard.__resetPhoneGuardCooldownForTesting();
    const removedMod = require("../services/admin-removed-phone") as typeof import("../services/admin-removed-phone");

    const insertAgent = (id: string, claimedAt: string | null = null) =>
      db.prepare(
        `INSERT INTO agents (id, name, description, provider, contact_email, url, role, api_key, vertical_id, claimed_at, created_at)
         VALUES (?, ?, 't', 't', '', '', 'producer', ?, 'rfb', ?, '2026-01-01 00:00:00')`,
      ).run(id, `Gård ${id}`, `key-${id}`, claimedAt);
    const insertKnowledge = (id: string, phone: string | null, fp = FP, curated = "{}") =>
      db.prepare(`INSERT INTO agent_knowledge (agent_id, phone, field_provenance, curated_fields, postal_code) VALUES (?, ?, ?, ?, '3800')`)
        .run(id, phone, fp, curated);
    const agent = (id: string, phone: string | null, o: { claimed?: string; curated?: string; fp?: string } = {}) => {
      insertAgent(id, o.claimed ?? null);
      insertKnowledge(id, phone, o.fp ?? FP, o.curated ?? "{}");
    };
    const know = (id: string) =>
      db.prepare(`SELECT phone, field_provenance FROM agent_knowledge WHERE agent_id = ?`).get(id) as { phone: string | null; field_provenance: string };
    const audit = (id: string) =>
      db.prepare(`SELECT field_name, old_value, new_value, changed_by, notes FROM agent_knowledge_audit WHERE agent_id = ? ORDER BY rowid`).all(id) as any[];

    delete require.cache[require.resolve("./admin-agents-content-correction")];
    ccMod = require("./admin-agents-content-correction");
    ccMod.__setContentCorrectionDbForTesting(db as any);
    const ccRouter = ccMod.default;
    delete require.cache[require.resolve("./admin-knowledge")];
    const akRouter = require("./admin-knowledge").default as any;
    delete require.cache[require.resolve("./marketplace")];
    const mpRouter = require("./marketplace").default as any;
    delete require.cache[require.resolve("./admin-agents")];
    const adminAgents = require("./admin-agents") as typeof import("./admin-agents");

    const H = { "x-admin-key": ADMIN_KEY, "content-type": "application/json" };
    const REASON = "Daniel 2026-11-30: nummeret står ikke på produsentens nettsted";
    const post = (items: any[], apply = false, reason: unknown = REASON) =>
      callRoute(ccRouter, { url: "/", headers: H, body: { reason, items }, query: apply ? { apply: "1" } : {} });
    const rm = (agent_id: string, extra: Record<string, unknown> = {}) => ({ agent_id, field: "phone", remove: true, ...extra });
    const first = (r: RouteResult) => r.body?.results?.[0];
    const putMp = (id: string, body: any, headers: Record<string, string> = H) =>
      callRoute(mpRouter, { method: "PUT", url: `/agents/${id}/knowledge`, headers, body });
    const putAk = (body: any) => callRoute(akRouter, { method: "PUT", url: "/", headers: H, body });

    // ═══ A. the route ═════════════════════════════════════════════════════
    agent("pa", OLD_PHONE);
    let r = await post([rm("pa")]);
    assertEq([r.status, r.body?.dry_run, first(r)?.outcome, first(r)?.field], [200, true, "would_write", "phone"], "A01: dry-run -> would_write");
    assertEq([first(r)?.old_value_preview, first(r)?.new_value_preview], [OLD_PHONE, ""], "A02: dry-run previews old number -> empty");
    assertEq([know("pa").phone, know("pa").field_provenance, audit("pa").length], [OLD_PHONE, FP, 0], "A03: dry-run changed nothing, no audit");
    r = await callRoute(ccRouter, { url: "/", headers: H, body: { items: [rm("pa")] }, query: { apply: "1" } });
    assertEq([r.status, know("pa").phone, audit("pa").length], [400, OLD_PHONE, 0], "A04: no reason -> 400, nothing written");
    r = await post([rm("pa")], true, "   ");
    assertEq([r.status, know("pa").phone], [400, OLD_PHONE], "A05: blank reason -> 400");

    r = await post([rm("pa")], true);
    assertEq([r.status, r.body?.dry_run, first(r)?.outcome], [200, false, "written"], "A06: apply -> written");
    assertEq(know("pa").phone, null, "A07: phone column emptied (NULL)");
    assertEq(know("pa").field_provenance, FP, "A08: field_provenance byte-identical");
    const a = audit("pa");
    assertEq(a.map((x) => [x.field_name, x.old_value, x.new_value, x.changed_by]), [["phone", OLD_PHONE, null, "admin"]], "A09: one audit row phone/old/NULL/admin");
    assertTrue(String(a[0]?.notes).startsWith("content-correction-") && String(a[0]?.notes).includes(REASON), "A10: audit notes carry batch tag + reason");
    assertTrue(String(a[0]?.notes).includes(`google_places`) && String(a[0]?.notes).includes(`homepage ${SRC}`), "A11: audit notes name the removed number's sources");
    assertTrue(!String(a[0]?.notes).includes("brreg"), "A12: a source for another number is not listed");
    assertEq(removedMod.isAdminRemovedPhone(db as any, "pa"), OLD_PHONE, "A13: removal is marked");
    r = await post([rm("pa")], true);
    assertEq([first(r)?.outcome, audit("pa").length], ["skipped_unchanged", 1], "A14: nothing stored -> skipped_unchanged, no audit");

    agent("pa-claimed", OLD_PHONE, { claimed: "2026-01-01T00:00:00.000Z" });
    r = await post([rm("pa-claimed")], true);
    assertEq([first(r)?.outcome, know("pa-claimed").phone, audit("pa-claimed").length], ["skipped_claimed", OLD_PHONE, 0], "A15: claimed_at -> skipped_claimed, untouched");
    agent("pa-vclaim", OLD_PHONE);
    db.prepare(`INSERT INTO agent_claims (id, agent_id, claimant_name, claimant_email, status) VALUES ('vc1', 'pa-vclaim', 'Eier', 'e@x.no', 'verified')`).run();
    r = await post([rm("pa-vclaim")], true);
    assertEq([first(r)?.outcome, know("pa-vclaim").phone], ["skipped_claimed", OLD_PHONE], "A16: verified claim -> skipped_claimed");
    agent("pa-cur", OLD_PHONE, { curated: JSON.stringify({ phone: { by: "owner" } }) });
    r = await post([rm("pa-cur")], true);
    assertEq([first(r)?.outcome, know("pa-cur").phone, audit("pa-cur").length], ["skipped_curated", OLD_PHONE, 0], "A17: curated phone -> skipped_curated");
    agent("pa-cur-other", OLD_PHONE, { curated: JSON.stringify({ address: true }) });
    r = await post([rm("pa-cur-other")]);
    assertEq(first(r)?.outcome, "would_write", "A18: a curated lock on another field does not block phone");

    for (const [label, bad] of [
      ["remove false", { remove: false }], ["remove string", { remove: "true" }], ["no remove", { remove: undefined }],
      ["with text", { text: "+47 12 34 56 78" }], ["remove list", { remove: [OLD_PHONE] }],
    ] as const) {
      r = await post([rm("pa-cur-other", bad as any)], true);
      assertEq([first(r)?.outcome, know("pa-cur-other").phone], ["invalid_item", OLD_PHONE], `A19 ${label}: invalid_item, nothing written`);
    }

    // Owner-locked + valid owner consent (S2e) -> written_with_owner_consent.
    agent("pa-consent", OLD_PHONE, { claimed: "2026-01-01T00:00:00.000Z" });
    db.prepare(`INSERT INTO crm_contacts (id, type, agent_id, email) VALUES ('cc-ph', 'producer', 'pa-consent', 'eier@x.no')`).run();
    db.prepare(`INSERT INTO crm_threads (id, contact_id, subject) VALUES ('th-ph', 'cc-ph', 'Telefon')`).run();
    const msg = db.prepare(`INSERT INTO crm_messages (id, thread_id, direction, from_email, sent_at, received_at, delivery_status) VALUES (?, 'th-ph', ?, ?, ?, ?, 'sent')`);
    msg.run("m-ph-out", "out", "post@rettfrabonden.com", "2026-11-01T08:00:00.000Z", "2026-11-01 08:00:00");
    msg.run("m-ph-in", "in", "eier@x.no", "2026-11-01T10:00:00.000Z", "2026-11-01 10:00:00");
    r = await post([rm("pa-consent", { owner_consent: { crm_message_id: "m-ph-in" } })], true);
    assertEq([first(r)?.outcome, know("pa-consent").phone], ["written_with_owner_consent", null], "A20: owner consent -> written_with_owner_consent");

    // Write pause blocks the whole request (423), before the dry-run.
    const pause = require("../services/enrichment-write-pause") as typeof import("../services/enrichment-write-pause");
    agent("pa-pause", OLD_PHONE);
    pause.setEnrichmentWritePause(db as any, { vertical: "rfb", enabled: true, reason: "test" }, "test");
    r = await post([rm("pa-pause")], true);
    assertEq([r.status, know("pa-pause").phone], [423, OLD_PHONE], "A21: enrichment write pause -> 423, nothing written");
    pause.setEnrichmentWritePause(db as any, { vertical: "rfb", enabled: false, cleared_by: "test" } as any, "test");
    r = await post([rm("pa-pause")]);
    assertEq(r.status, 200, "A22: pause lifted -> 200 (A21 is not vacuous)");

    // ═══ U. the shared check ══════════════════════════════════════════════
    assertEq(removedMod.adminRemovedPhoneBlocks(db as any, "pa", "41634422"), true, "U01: same number, bare digits -> blocked");
    assertEq(removedMod.adminRemovedPhoneBlocks(db as any, "pa", "0047 416 34 422"), true, "U02: same number, 0047 + other grouping -> blocked");
    assertEq(removedMod.adminRemovedPhoneBlocks(db as any, "pa", OTHER_PHONE), false, "U03: a different number -> not blocked");
    assertEq(removedMod.adminRemovedPhoneBlocks(db as any, "pa", ""), false, "U04: empty -> not blocked");
    assertEq(removedMod.adminRemovedPhoneBlocks(db as any, "pa-cur-other", OLD_PHONE), false, "U05: no removal -> not blocked");
    db.prepare(`INSERT INTO agent_knowledge_audit (id, agent_id, field_name, old_value, new_value, changed_by, notes) VALUES ('nochg', 'pa', 'phone', NULL, NULL, 'system', 'provenance only')`).run();
    assertEq(removedMod.isAdminRemovedPhone(db as any, "pa"), OLD_PHONE, "U06: a later no-change audit row does not lift the mark");
    agent("pa-other-admin", null);
    db.prepare(`INSERT INTO agent_knowledge_audit (id, agent_id, field_name, old_value, new_value, changed_by, notes) VALUES ('oa', 'pa-other-admin', 'phone', ?, NULL, 'admin', 'retro-sweep')`).run(OLD_PHONE);
    assertEq(removedMod.isAdminRemovedPhone(db as any, "pa-other-admin"), null, "U07: an admin clear from another route is not a content-correction removal");

    // ═══ R. re-fill guard on the write paths ══════════════════════════════
    // R1 PUT /api/marketplace/agents/:id/knowledge, admin lane.
    agent("ctl-mp", null);
    r = await putMp("ctl-mp", { phone: "41634422", phone_source_url: SRC });
    assertEq([r.status, know("ctl-mp").phone], [200, "41634422"], "R1-00: control — without a removal the number IS written");
    r = await putMp("pa", { phone: "41634422", phone_source_url: SRC });
    assertEq([r.status, r.body?.phone_rejected_reason, know("pa").phone], [422, "rejected_admin_removed", null], "R1-01: same number from the same source -> refused, column stays empty");
    r = await putMp("pa", { phone: "+47 416 34 422", phone_source_url: SRC, about: "Gård pa selger honning fra egne bikuber." });
    assertEq([r.status, r.body?.phone_rejected_reason, know("pa").phone], [200, "rejected_admin_removed", null], "R1-02: same number reformatted, mixed write -> phone dropped, rest written");
    r = await putMp("pa", { phone: OLD_PHONE, dataSource: "owner", phone_source_url: SRC });
    assertEq(know("pa").phone, null, "R1-03: dataSource owner on the admin key is not the owner");

    // R2 PUT /admin/knowledge.
    agent("ctl-ak", null);
    r = await putAk({ agent_id: "ctl-ak", phone: "41634422", phone_source_url: SRC });
    assertEq(know("ctl-ak").phone, "41634422", "R2-00: control — PUT /admin/knowledge writes without a removal");
    r = await putAk({ agent_id: "pa", phone: "41634422", phone_source_url: SRC });
    assertEq([r.body?.phone_rejected_reason, know("pa").phone], ["rejected_admin_removed", null], "R2-01: PUT /admin/knowledge refuses the removed number");

    // R3 Brreg backfill (fill-empty).
    agent("ctl-br", null);
    adminAgents.applyAgentBrregContact(db as any, "ctl-br", { phone: OLD_PHONE }, "https://data.brreg.no/x");
    assertEq(know("ctl-br").phone, OLD_PHONE, "R3-00: control — Brreg fills an empty phone");
    adminAgents.applyAgentBrregContact(db as any, "pa", { phone: OLD_PHONE }, "https://data.brreg.no/x", { dryRun: true });
    assertEq(know("pa").phone, null, "R3-01: dry-run writes nothing");
    adminAgents.applyAgentBrregContact(db as any, "pa", { phone: OLD_PHONE }, "https://data.brreg.no/x");
    assertEq(know("pa").phone, null, "R3-02: Brreg does not re-fill the removed number");
    assertEq(removedMod.isAdminRemovedPhone(db as any, "pa"), OLD_PHONE, "R3-03: Brreg's provenance audit row does not lift the mark");

    // R4 Places batch (google_places — the old source).
    (require("../services/places-match") as typeof import("../services/places-match")).__setPlacesAddressFetchForTesting(true);
    let placesPhone = OLD_PHONE;
    (globalThis as any).fetch = async (url: string) => {
      const u = String(url);
      if (u.includes("places.googleapis.com")) {
        return {
          ok: true, status: 200,
          json: async () => ({ places: [{ id: "pl", displayName: { text: "Gård" }, rating: 4.5, userRatingCount: 10, internationalPhoneNumber: placesPhone,
            formattedAddress: "Gardsvegen 1, 3800 Bø",
            addressComponents: [
              { longText: "3800", shortText: "3800", types: ["postal_code"] },
              { longText: "Bø", shortText: "Bø", types: ["postal_town"] },
            ] }] }),
        } as any;
      }
      return { ok: false, status: 404, json: async () => ({}), text: async () => "" } as any;
    };
    const runPlaces = (id: string) =>
      callRoute(mpRouter, { url: "/admin/google-rating-batch", headers: H, body: { agentIds: [id], include_address_phone: true, max_details_calls: 0 } });
    // Other fixtures hold the same number; the Places batch refuses a number
    // another profile already has, which would make R4-01 vacuous — clear them.
    db.prepare(`UPDATE agent_knowledge SET phone = NULL WHERE agent_id <> 'pa'`).run();
    agent("pl", null);
    r = await runPlaces("pl");
    assertEq(know("pl").phone, "+4741634422", "R4-00: control — the Places batch fills an empty phone");
    r = await runPlaces("pa");
    assertEq([r.status, know("pa").phone], [200, null], "R4-01: Places batch does not re-fill the removed number");
    assertEq(r.body?.data?.results?.[0]?.phoneWritten, false, "R4-02: result says phone not written");

    // A different number from a newer source is still written by the normal rules.
    placesPhone = OTHER_PHONE;
    r = await runPlaces("pa");
    assertEq(know("pa").phone, "+4799887766", "R4-03: a different number is written (normal fill rules)");
    assertEq(removedMod.isAdminRemovedPhone(db as any, "pa"), null, "R4-04: a filled column lifts the mark");

    // R5 a different number through PUT, and the owner lane.
    agent("pb", OLD_PHONE);
    await post([rm("pb")], true);
    r = await putMp("pb", { phone: "99887766", phone_source_url: SRC });
    assertEq([r.status, know("pb").phone], [200, "99887766"], "R5-01: a different number seen on its source page is written");
    agent("pc", OLD_PHONE);
    await post([rm("pc")], true);
    r = await putMp("pc", { phone: OLD_PHONE }, { "x-api-key": "key-pc", "content-type": "application/json" });
    assertEq([r.status, know("pc").phone], [200, OLD_PHONE], "R5-02: the owner (API key) can put the number back");

    // R6 Bondens marked harvest (GET /admin/bm-producer-harvest, apply).
    const bmPage = (name: string) =>
      `<script type="application/ld+json">${JSON.stringify({
        "@context": "https://schema.org", "@type": "LocalBusiness", name,
        address: { "@type": "PostalAddress", addressLocality: "Bostad", addressCountry: "NO" },
      })}</script><a href="tel:+4741634422">+4741634422</a>`;
    const bmPages: Record<string, string> = { "fobm-gard": bmPage("Fobm Gård"), "foctl-gard": bmPage("Foctl Gård") };
    (globalThis as any).fetch = async (url: any) => {
      const u = String(url);
      if (u === "https://bondensmarked.no/sitemap.xml") {
        return new Response(`<urlset>${Object.keys(bmPages).map((s) => `<url><loc>https://bondensmarked.no/produsenter/${s}</loc></url>`).join("")}</urlset>`, { status: 200 });
      }
      const m = /\/produsenter\/([a-z0-9-]+)$/.exec(u);
      if (m && bmPages[m[1]]) return new Response(bmPages[m[1]], { status: 200, headers: { "content-type": "text/html" } });
      return new Response("not found", { status: 404 });
    };
    db.prepare(`UPDATE agent_knowledge SET phone = NULL WHERE agent_id <> 'pbm'`).run();
    const insBm = db.prepare(
      `INSERT INTO agents (id, name, description, provider, contact_email, url, role, api_key, city) VALUES (?, ?, 'd', 'p', '', '', 'producer', ?, 'Bostad')`,
    );
    insBm.run("pbm", "Fobm Gård", "k-pbm");
    insBm.run("pbm-ctl", "Foctl Gård", "k-pbm-ctl");
    insertKnowledge("pbm", OLD_PHONE);
    insertKnowledge("pbm-ctl", null);
    await post([rm("pbm")], true);
    assertEq(know("pbm").phone, null, "R6-00: fixture — pbm's phone removed");
    delete require.cache[require.resolve("./admin-bm-producer-harvest")];
    const bmRouter = require("./admin-bm-producer-harvest").default as any;
    r = await callRoute(bmRouter, { method: "GET", url: "/", headers: { "x-admin-key": ADMIN_KEY }, query: { dry_run: "false", limit: "10" } });
    const bmRes = (slug: string) => (r.body?.results ?? []).find((x: any) => x.slug === slug);
    assertEq([bmRes("foctl-gard")?.phone_outcome, know("pbm-ctl").phone], ["phone_written", "+4741634422"], "R6-01: control — the harvest fills an empty phone");
    assertEq([bmRes("fobm-gard")?.phone_outcome, know("pbm").phone], ["phone_skipped_admin_removed", null], "R6-02: the harvest does not re-fill the removed number");
  } finally {
    (globalThis as any).fetch = prevFetch;
    try { phoneGuard?.__setPhoneGuardFetchImplForTesting(null); } catch { /* ignore */ }
    try {
      (require("../services/places-match") as typeof import("../services/places-match")).__setPlacesAddressFetchForTesting(null);
    } catch { /* ignore */ }
    try { ccMod?.__setContentCorrectionDbForTesting(null); } catch { /* ignore */ }
    initMod.__setDbForTesting(prevDb as any);
    if (prevAdminKey === undefined) delete process.env.ADMIN_KEY;
    else process.env.ADMIN_KEY = prevAdminKey;
    if (prevAnalyticsAdminKey === undefined) delete process.env.ANALYTICS_ADMIN_KEY;
    else process.env.ANALYTICS_ADMIN_KEY = prevAnalyticsAdminKey;
    if (prevPlacesKey === undefined) delete process.env.GOOGLE_PLACES_API_KEY;
    else process.env.GOOGLE_PLACES_API_KEY = prevPlacesKey;
    try { db.close(); } catch { /* ignore */ }
  }
  return { passed, failed, failures };
}

if (require.main === module) {
  runContentCorrectionPhoneTests({ log: true }).then((s) => {
    console.log(`\n${s.passed} passed, ${s.failed} failed`);
    process.exit(s.failed > 0 ? 1 : 0);
  });
}
