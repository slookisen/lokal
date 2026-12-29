/**
 * cs-change-requests-dental.test.ts — A2A dev-request
 * 2026-12-28-cs-endringsvei-mangler-for-dental: customer service's change
 * requests for a clinic on finn-tannlege.com.
 *
 * The clinic page is the real one: a small server with the dental routers, so
 * «verified» means that the page a visitor gets shows the change. By prefix:
 *   P  planDentalField: what each field is stored as, and what is refused.
 *   A  who may ask (AK2): registered address, own domain, a domain several
 *      clinics share, another sender, the contact form; authority that is gone
 *      when the job runs.
 *   D  dry run (AK1) and a full correction (AK2): written, shown on the page in
 *      both designs, old address still works, snapshot.
 *   W  the enrichment write pause stops the PUT but not the clinic's own
 *      correction.
 *   L  the lock: every automatic writer leaves the corrected columns alone;
 *      the next correction passes.
 *   M  a new address: map point and fylke follow; no point → nothing written.
 *   K  «akutt»: ja never becomes «Akuttvakt» on an old quote; nei takes the
 *      badge away.
 *   T  cleared fields.
 *   V  a page that does not show the change is not «verified».
 *   R  removal, products, unknown fields and the switch; the HTTP route.
 *
 * Standalone: npx tsx src/services/cs-change-requests-dental.test.ts
 * Wired into tests/test.ts via runCsChangeRequestsDentalTests().
 */

import Database from "better-sqlite3";
import http from "http";
import express from "express";
import * as initMod from "../database/init";
import * as dbFactory from "../database/db-factory";

export interface TestSummary {
  passed: number;
  failed: number;
  failures: string[];
}

export async function runCsChangeRequestsDentalTests(opts: { log?: boolean } = {}): Promise<TestSummary> {
  const log = opts.log ?? false;
  let passed = 0;
  let failed = 0;
  const failures: string[] = [];
  const ok = (cond: boolean, label: string): void => {
    if (cond) { passed++; if (log) console.log(`  ok ${label}`); }
    else { failed++; failures.push(`✗ ${label}`); if (log) console.log(`  ✗ ${label}`); }
  };
  const eq = (actual: unknown, expected: unknown, label: string): void => {
    const a = JSON.stringify(actual);
    const e = JSON.stringify(expected);
    ok(a === e, `${label} (expected ${e}, got ${a})`);
  };

  const ENV_KEYS = ["DENTAL_DB_PATH", "ADMIN_KEY", "DENTAL_DESIGN_V2_ENABLED", "CS_CHANGE_REQUESTS_DENTAL", "CS_CHANGE_REQUESTS_ENABLED"] as const;
  const prevEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  const prevDb = initMod.__peekDbForTesting();
  process.env.DENTAL_DB_PATH = ":memory:";
  process.env.ADMIN_KEY = "test-admin";
  delete process.env.DENTAL_DESIGN_V2_ENABLED;
  delete process.env.CS_CHANGE_REQUESTS_DENTAL;
  dbFactory.__resetDbFactoryForTesting();
  const db = new Database(":memory:");
  let server: http.Server | null = null;
  try {
    initMod.__setDbForTesting(db as any);
    initMod.__initSchemaForTesting(db as any);
    const den = dbFactory.getDb("dental");
    const cq = require("./cs-change-requests") as typeof import("./cs-change-requests");
    const oc = require("./dental-owner-correction") as typeof import("./dental-owner-correction");
    const store = require("./dental-store") as typeof import("./dental-store");
    const { crmService } = require("./crm-service") as typeof import("./crm-service");
    const pause = require("./enrichment-write-pause") as typeof import("./enrichment-write-pause");

    const app = express();
    app.use(express.json());
    app.use("/api/tannlege", require("../routes/dental").default);
    app.use("/admin/cs", require("../routes/admin-cs-change-requests").default);
    app.use("/", require("../routes/dental-seo").default);
    server = http.createServer(app);
    await new Promise<void>((r) => server!.listen(0, "127.0.0.1", r));
    const port = (server.address() as { port: number }).port;
    const request = (method: string, path: string, body?: unknown): Promise<import("./cs-change-requests").HttpResult> =>
      new Promise((resolve, reject) => {
        const req = http.request({ host: "127.0.0.1", port, method, path, headers: { "Content-Type": "application/json", "X-Admin-Key": "test-admin", Host: "finn-tannlege.com" } }, (res) => {
          let text = "";
          res.setEncoding("utf8");
          res.on("data", (c) => (text += c));
          res.on("end", () => {
            let json: any = null;
            try { json = JSON.parse(text); } catch { /* html */ }
            resolve({ status: res.statusCode ?? 0, body: text, json, location: null });
          });
        });
        req.on("error", reject);
        req.end(body === undefined ? undefined : JSON.stringify(body));
      });

    const ON = { CS_CHANGE_REQUESTS_ENABLED: "1" } as unknown as NodeJS.ProcessEnv;
    const fetched: Array<{ path: string; host: string }> = [];
    const publicFetch = (path: string, host: string) => { fetched.push({ path, host }); return request("GET", path); };
    const oslo: import("./cs-change-requests").AddressGeocoder = async () => ({ lat: 59.9439, lon: 10.7588, confidence: "high" });
    const run = (over: Record<string, unknown> = {}) => cq.runCsChangeRequests({ env: ON, publicFetch, geocode: oslo, ...over });

    // ── fixtures ───────────────────────────────────────────────────────
    let n = 0;
    const clinic = (f: Record<string, unknown> = {}): string => {
      const id = `cl-${++n}`;
      const row: Record<string, unknown> = {
        id, org_nr: String(933203700 + n), navn: `KLINIKK ${n} AS`, adresse: "Stavangergata 44B", postnummer: "0467", poststed: "OSLO", fylke: "Oslo",
        organisasjonsform: "AS", naeringskode: "86.230", verification_status: "pending_verify", ...f,
      };
      den.prepare(`INSERT INTO dental_agents (${Object.keys(row).join(", ")}) VALUES (${Object.keys(row).map(() => "?").join(", ")})`).run(...Object.values(row));
      return id;
    };
    const row = (id: string): any => den.prepare("SELECT * FROM dental_agents WHERE id = ?").get(id);
    const page = async (id: string): Promise<string> => (await request("GET", `/klinikk/x--${row(id).org_nr}`)).body;
    let t = 0;
    const thread = (from: string, id = `dt-${++t}`): string => {
      crmService.ingestThread(
        { threadId: id, subject: "Endring", category: "innkommende", messages: [{ messageId: `${id}-in`, direction: "in", fromEmail: from, bodyText: "Vennligst endre", sentAt: new Date().toISOString() }] } as any,
        from, "dental" as any);
      return id;
    };
    const ask = (targetId: string, from: string, changes: Record<string, string>, over: Record<string, unknown> = {}) =>
      cq.createChangeRequest({ vertical: "dental", targetId, threadId: thread(from), requesterEmail: from, kind: "profile_update", changes, createdBy: "claude", apply: true, ...over } as any, { env: ON });
    const filed = (r: ReturnType<typeof ask>) => { if (!r.ok || r.dryRun) throw new Error(JSON.stringify(r)); return r.request; };

    // ── P: values ──────────────────────────────────────────────────────
    const plan = (f: string, v: string, c = {}) => { const p = oc.planDentalField(f, v, c); return p.ok ? p.set : p.reason; };
    eq(plan("name", " DiDent  Tannlegesenter "), { navn: "DiDent Tannlegesenter" }, "P1 name: spaces");
    eq(plan("openingHours", "Man–fre 09:00–18:00"), { opening_hours: ["mon", "tue", "wed", "thu", "fri"].map((day) => ({ day, open: "09:00", close: "18:00" })) }, "P2 hours: a range");
    eq(plan("openingHours", "lør 10-14, man 8.30-16, søn stengt"), { opening_hours: [{ day: "mon", open: "08:30", close: "16:00" }, { day: "sat", open: "10:00", close: "14:00" }] }, "P3 hours: sorted, a closed day has no row");
    for (const bad of ["etter avtale", "Man–fre 09–18, lør etter avtale", "man 18:00–09:00", "søn stengt"]) eq(plan("openingHours", bad), "apningstider_ikke_lest", `P4 hours refused: ${bad}`);
    eq(plan("website", "dident.no"), { hjemmeside: "https://dident.no" }, "P5 website: https added");
    ok(String(plan("website", "https://www.facebook.com/dident")).startsWith("ikke_klinikkens_egen_nettside"), "P6 website: social media refused");
    for (const bad of ["ikke en adresse", "javascript:alert(1)", "https://bruker:pw@dident.no", "localhost"]) eq(plan("website", bad), "ugyldig_nettadresse", `P7 website refused: ${bad}`);
    eq(plan("phone", "940 95 643"), { telefon: "940 95 643" }, "P8 phone");
    ok(String(plan("phone", "12345")).startsWith("telefon_avvist"), "P9 phone: not a number");
    ok(String(plan("phone", "93320371", { org_nr: "93320371" })).startsWith("telefon_avvist"), "P10 phone: the org.nr. refused");
    ok(String(plan("email", "ikke-epost")).startsWith("ugyldig_verdi"), "P11 e-mail refused");
    eq(plan("address", "DiDent, Stavangergata 44B, 0467 Oslo"), { adresse: "Stavangergata 44B", postnummer: "0467", poststed: "OSLO", fylke: "Oslo" }, "P12 address: the unit, with fylke");
    ok(typeof plan("address", "Stavangergata 44B") === "string" && typeof plan("address", "Stavangergata 44B, 0467 Bergen") === "string", "P13 address: refused without, or with the wrong, place");
    eq([plan("acute", "Ja"), plan("acute", "nei"), plan("acute", "vakt")], [{ acute_vakt: 1 }, { acute_vakt: 0 }, "ugyldig_verdi"], "P14 acute: ja or nei only");
    eq([plan("name", ""), plan("address", " "), plan("acute", ""), plan("phone", "")], ["kan_ikke_tommes", "kan_ikke_tommes", "kan_ikke_tommes", { telefon: null }], "P15 empty value");
    eq([plan("helfo", "ja"), plan("constructor", "x"), plan("about", "a\u0000b")], ["ukjent_felt", "ukjent_felt", "kontrolltegn"], "P16 unknown field, control character");

    eq([plan("about", "Vi er her."), plan("about", "Skriv til oss på post@klinikk.no for time.")], ["for_kort_tekst", "epost_i_teksten"], "P17 about: what the page would leave out is refused");

    // ── A: who may ask ─────────────────────────────────────────────────
    {
      const c = clinic({ epost: "post@klinikk-a.no", hjemmeside: "https://www.klinikk-a.no/" });
      eq([filed(ask(c, "post@klinikk-a.no", { phone: "22 20 58 49" })).authority, filed(ask(c, "lege@klinikk-a.no", { phone: "22 20 58 49" })).authority], ["registered_email", "own_domain"], "A1 registered address and own domain");
      const wrong = filed(ask(c, "noen@gmail.com", { phone: "99 99 99 99" }));
      eq([wrong.authority, wrong.status, wrong.status_reason], ["none", "approval_needed", "avsender_ikke_profilens_adresse"], "A2 another sender waits for Daniel");
      const rfbThread = `rfb-${++t}`;
      crmService.ingestThread({ threadId: rfbThread, subject: "x", category: "innkommende", messages: [{ messageId: `${rfbThread}-in`, direction: "in", fromEmail: "post@klinikk-a.no", bodyText: "x", sentAt: new Date().toISOString() }] } as any, "post@klinikk-a.no", "rfb" as any);
      eq(filed(ask(c, "post@klinikk-a.no", { phone: "99 99 99 99" }, { threadId: rfbThread })).status_reason, "feil_plattform", "A3 a thread on another platform is no proof");
      const form = filed(ask(c, "post@klinikk-a.no", { phone: "99 99 99 99" }, { threadId: thread("post@klinikk-a.no", `kontakt-${++t}`) }));
      eq([form.status, form.status_reason], ["approval_needed", "kontaktskjema"], "A4 the contact form is no proof");
      await run();
      eq(row(c).telefon, "22 20 58 49", "A5 only the clinic's own requests were written");
      eq([cq.getChangeRequest(wrong.id)!.status, cq.getChangeRequest(form.id)!.status], ["approval_needed", "approval_needed"], "A6 the others still wait");

      const k1 = clinic({ hjemmeside: "https://kjeden.no/" });
      clinic({ hjemmeside: "https://www.kjeden.no/bergen" });
      eq(filed(ask(k1, "ansatt@kjeden.no", { phone: "22 20 58 49" })).status, "approval_needed", "A7 a domain two clinics share does not say which clinic");

      const moved = clinic({ epost: "gammel@klinikk-m.no" });
      const q = filed(ask(moved, "gammel@klinikk-m.no", { phone: "22 20 58 49" }));
      den.prepare("UPDATE dental_agents SET epost = 'ny@klinikk-n.no' WHERE id = ?").run(moved);
      await run();
      const after = cq.getChangeRequest(q.id)!;
      eq([after.status, row(moved).telefon], ["failed", null], "A8 the authority was gone when the job ran: nothing written");
      ok((after.status_reason ?? "").includes("fullmakt_holder_ikke_lenger"), "A9 and the reason says so");
    }

    // ── D: dry run and a full correction, in both designs ──────────────
    const DIDENT = { name: "DiDent Tannlegesenter", phone: "940 95 643", website: "https://dident.no/", openingHours: "Man–fre 09:00–18:00", acute: "ja", email: "info@dident.no", about: "Vi er en <liten> klinikk & tar «alt».", bookingUrl: "https://dident.no/time", mobile: "+47 940 95 644" };
    for (const design of ["0", "1"]) {
      process.env.DENTAL_DESIGN_V2_ENABLED = design;
      const L = `D[v2=${design}]`;
      const c = clinic({ navn: "SMILECRAFT AS" });
      const before = row(c);
      const dry = ask(c, "info@dident.no", DIDENT, { apply: false, threadId: thread("info@dident.no", `kontakt-${++t}`) });
      ok(dry.ok && dry.dryRun, `${L}1 dry run gives a plan`);
      const p = (dry as any).plan;
      eq([p.would_be, p.reason, p.clinic.now.navn, p.clinic.will_store.navn, p.clinic.will_store.opening_hours.length], ["approval_needed", "kontaktskjema", "SMILECRAFT AS", "DiDent Tannlegesenter", 5], `${L}2 the plan shows now and after`);
      eq(row(c), before, `${L}3 the dry run wrote nothing`);
      const q = filed(ask(c, "info@dident.no", DIDENT, { threadId: thread("info@dident.no", `kontakt-${++t}`) }));
      await run();
      eq(row(c), before, `${L}4 nothing before Daniel's approval`);
      ok(cq.approveChangeRequest(q.id, "daniel", new Date(), ON).ok, `${L}5 approved`);
      fetched.length = 0;
      await run();
      const done = cq.getChangeRequest(q.id)!;
      eq([done.status, done.status_reason], ["verified", null], `${L}6 verified on the public page`);
      eq(fetched, [{ path: `/klinikk/dident-tannlegesenter--${before.org_nr}`, host: "finn-tannlege.com" }], `${L}7 read back at the clinic's new address`);
      const a = row(c);
      eq([a.navn, a.telefon, a.mobil, a.hjemmeside, a.epost, a.acute_vakt, a.om_oss, a.online_booking_url], ["DiDent Tannlegesenter", "940 95 643", "+47 940 95 644", "https://dident.no/", "info@dident.no", 1, DIDENT.about, "https://dident.no/time"], `${L}8 stored`);
      eq([a.adresse, a.postnummer, a.org_nr, a.verification_status], [before.adresse, before.postnummer, before.org_nr, before.verification_status], `${L}9 the rest is as before`);
      const old = await request("GET", `/klinikk/smilecraft-as--${before.org_nr}`);
      ok(old.status === 200 && old.body.includes("Tar imot akuttpasienter") && !old.body.includes("Akuttvakt<"), `${L}10 the old address works; the softer acute claim`);
      const snap = JSON.parse(done.snapshot!);
      eq([snap.name.old, snap.phone.old], ["SMILECRAFT AS", null], `${L}11 the old values are kept`);
      const prov = JSON.parse(a.field_provenance);
      eq([prov.navn[0].source_type, prov.telefon[0].value, prov.acute_vakt.length], ["owner", "940 95 643", 1], `${L}12 the source is the owner`);
      ok(!a.owner_corrected_fields.includes("@"), `${L}13 no sender address in the lock`);
      const pub = await request("GET", `/api/tannlege/agents/${c}`);
      ok(!pub.body.includes("owner_corrected_fields"), `${L}14 the lock is not in the public answer`);
    }

    // ── W: the enrichment write pause ──────────────────────────────────
    {
      const c = clinic({ epost: "post@klinikk-w.no" });
      pause.setEnrichmentWritePause(db as any, { vertical: "dental", enabled: true, reason: "test", triggered_by: "test" } as any);
      const put = await request("PUT", `/api/tannlege/agents/${c}`, { telefon: "22 22 22 22" });
      const q = filed(ask(c, "post@klinikk-w.no", { phone: "22 20 58 49" }));
      await run();
      eq([put.status, cq.getChangeRequest(q.id)!.status, row(c).telefon], [423, "verified", "22 20 58 49"], "W1 the pause stops the PUT, not the clinic's own correction");
      pause.setEnrichmentWritePause(db as any, { vertical: "dental", enabled: false, cleared_by: "test" } as any);
    }

    // ── L: the lock ────────────────────────────────────────────────────
    {
      const c = clinic({ epost: "post@klinikk-l.no", stage_v_pending_correction: JSON.stringify({ opening_hours: { value: "[]", observed_at: "x" }, treatments: { value: "[]", observed_at: "x" } }) });
      const q = filed(ask(c, "post@klinikk-l.no", { name: "Ny Klinikk", website: "https://nyklinikk.no", openingHours: "man 09:00–17:00", address: "Universitetsgata 2, 0164 Oslo" }));
      await run();
      eq(cq.getChangeRequest(q.id)!.status, "verified", "L1 corrected");
      eq(Object.keys(JSON.parse(row(c).stage_v_pending_correction)), ["treatments"], "L2 the parked hours are gone, the rest of Stage V's map stays");
      const before = row(c);
      const put = await request("PUT", `/api/tannlege/agents/${c}`, { navn: "SMILECRAFT AS", hjemmeside: "https://feil.no", adresse: "Feil vei 1", lat: 60, lng: 5, telefon: "22 22 22 22", enrichment_state: "enriched" });
      eq([put.status, put.json.owner_locked_fields, put.json.fields_updated], [200, ["navn", "adresse", "hjemmeside", "lat", "lng"], ["telefon", "enrichment_state"]], "L3 the PUT names what it left alone");
      const after = row(c);
      eq([after.navn, after.hjemmeside, after.adresse, after.lat, after.lng, after.telefon, after.enrichment_state], [before.navn, before.hjemmeside, before.adresse, before.lat, before.lng, "22 22 22 22", "enriched"], "L4 and writes the rest");
      store.updateDentalAgent(c, { lat: 59.9, lng: 10.7 });
      eq(row(c).lat, 59.9, "L5 a map point alone (the geocode worker) is written");
      const obs = [{ day: "mon", open: "08:00", close: "12:00" }];
      store.recordStageVFieldObservation(c, "opening_hours", obs);
      eq(store.recordStageVFieldObservation(c, "opening_hours", obs), { found: true, corrected: false, owner_locked: true }, "L6 Stage V: no correction");
      eq([row(c).opening_hours, row(c).stage_v_pending_correction], [before.opening_hours, before.stage_v_pending_correction], "L7 Stage V: nothing parked");
      ok("corrected" in (store.recordStageVFieldObservation(c, "treatments", ["rotfylling"]) as any) && row(c).stage_v_pending_correction.includes("rotfylling"), "L8 Stage V: other fields as before");

      const cleanup = require("../routes/admin-dental-hjemmeside-cleanup") as typeof import("../routes/admin-dental-hjemmeside-cleanup");
      const korr = require("../routes/admin-dental-offentlig-klinikk-hjemmeside-korrigering") as typeof import("../routes/admin-dental-offentlig-klinikk-hjemmeside-korrigering");
      const disc = require("../routes/admin-dental-hjemmeside-discovery") as typeof import("../routes/admin-dental-hjemmeside-discovery");
      disc.ensureDentalWebsiteReviewQueueTable(den as any);
      const site = (id: string, hjemmeside: string | null, locked: boolean) =>
        den.prepare("UPDATE dental_agents SET hjemmeside = ?, directory_url = NULL, catalog_class = 'offentlig_klinikk', owner_corrected_fields = ? WHERE id = ?").run(hjemmeside, locked ? '{"hjemmeside":{"at":"x","by":"x"}}' : null, id);
      const writers: Array<[string, string | null, (id: string) => boolean]> = [
        ["cleanup", "https://www.facebook.com/x", (id) => cleanup.applyHjemmesideCleanupToRow(den as any, { id, hjemmeside: "https://www.facebook.com/x" } as any, "2026-12-29T00:00:00Z").applied],
        ["offentlig klinikk", "https://fylke.no/x", (id) => korr.applyOffentligKlinikkKorrigeringToRow(den as any, { id, hjemmeside: "https://fylke.no/x" } as any, { found: true, candidate_url: "https://ny.no", final_url: "https://ny.no", confidence: 1, queue_reason: "brreg_field" }, "2026-12-29T00:00:00Z").action === "replaced"],
        ["discovery", null, (id) => disc.applyDentalWebsiteDiscovery(den as any, id, "https://ny.no", "https://ny.no", null, null).written],
      ];
      for (const [name, value, write] of writers) {
        const w = clinic();
        site(w, value, true);
        eq([write(w), row(w).hjemmeside], [false, value], `L9 ${name}: a locked website stays`);
        site(w, value, false);
        eq(write(w), true, `L10 ${name}: without the lock it writes, as before`);
      }
      const triage = require("./dental-triage") as typeof import("./dental-triage");
      for (const locks of ['{"hjemmeside":{"at":"x","by":"x"}}', null]) {
        const w = clinic({ hjemmeside: "https://www.facebook.com/x", verification_status: "needs_review", owner_corrected_fields: locks });
        const done = triage.applyDentalTriageDecision(den as any, row(w), { id: w, name: "x", decision: "directory_homepage", reason: "x", evidence: {} }, "2026-12-29T00:00:00Z");
        eq([done, row(w).hjemmeside], locks ? [false, "https://www.facebook.com/x"] : [true, null], `L10b triage: ${locks ? "a locked website stays" : "without the lock as before"}`);
      }
      const { dentalColumnNotOwnerLockedSql } = require("./dental-owner-lock") as typeof import("./dental-owner-lock");
      const free = (locks: string | null) => { const w = clinic({ owner_corrected_fields: locks }); return (den.prepare(`SELECT COUNT(*) AS n FROM dental_agents WHERE id = ? AND ${dentalColumnNotOwnerLockedSql("adresse")}`).get(w) as { n: number }).n; };
      eq([free(null), free("{}"), free("ikke json"), free('{"navn":{}}'), free('{"adresse":{"at":"x"}}')], [1, 1, 1, 1, 0], "L11 the SQL clause");

      const back = filed(ask(c, "post@klinikk-l.no", { name: "Klinikk Tilbake" }));
      await run();
      eq([cq.getChangeRequest(back.id)!.status, row(c).navn, Object.keys(JSON.parse(row(c).owner_corrected_fields)).length], ["verified", "Klinikk Tilbake", 7], "L12 the next correction passes the lock, and the other locks stay");
    }

    // ── M: a new address ───────────────────────────────────────────────
    {
      const c = clinic({ epost: "post@klinikk-f.no", lat: 1, lng: 2 });
      const before = row(c);
      const q = filed(ask(c, "post@klinikk-f.no", { address: "Bryggen 1, 5003 Bergen", phone: "22 20 58 49" }));
      await run({ geocode: async () => null });
      eq([cq.getChangeRequest(q.id)!.status, row(c)], ["failed", before], "M1 no map point: nothing written, the phone neither");
      const q2 = filed(ask(c, "post@klinikk-f.no", { address: "Bryggen 1, 5003 Bergen" }));
      await run({ geocode: async () => ({ lat: 60.397, lon: 5.324, confidence: "high" }) });
      const a = row(c);
      eq([cq.getChangeRequest(q2.id)!.status, a.adresse, a.postnummer, a.poststed, a.fylke, a.lat, a.lng, a.geocode_source], ["verified", "Bryggen 1", "5003", "BERGEN", "Vestland", 60.397, 5.324, "kartverket"], "M2 the whole place follows");
      eq(JSON.parse(cq.getChangeRequest(q2.id)!.snapshot!).address.old_columns.fylke, "Oslo", "M3 the old place is in the snapshot");
      eq(oc.applyDentalOwnerCorrection(c, { address: "Bryggen 1, 5003 Bergen" }, { changeRequestId: "x", now: new Date() }), { ok: false, reason: "address: kartpunkt_mangler" }, "M4 never an address without its point");
    }

    // ── K: akutt ───────────────────────────────────────────────────────
    {
      const quoted = JSON.stringify({ acute_vakt: [{ source_type: "own_homepage", value: "1", quote: "Tannlegevakt hver kveld", fetched_at: "x" }] });
      const c = clinic({ epost: "post@klinikk-k.no", acute_vakt: null, field_provenance: quoted });
      filed(ask(c, "post@klinikk-k.no", { acute: "ja" }));
      await run();
      ok((await page(c)).includes(">Tar imot akuttpasienter</span>") && !(await page(c)).includes(">Akuttvakt</span>"), "K1 ja: not «Akuttvakt» on an old quote");
      const v = clinic({ epost: "post@klinikk-v.no", acute_vakt: 1, field_provenance: quoted, patient_focus: JSON.stringify(["voksne", "Akutte pasienter"]) });
      ok((await page(v)).includes(">Akuttvakt</span>"), "K2 a quoted vakt is shown");
      const q = filed(ask(v, "post@klinikk-v.no", { acute: "nei" }));
      await run();
      eq([cq.getChangeRequest(q.id)!.status, row(v).acute_vakt, row(v).patient_focus], ["verified", 0, '["voksne"]'], "K3 nei: the badge is gone");
      ok(!(await page(v)).includes("badge-akutt\">Akutt"), "K4 also on the page");
    }

    // ── T: cleared ─────────────────────────────────────────────────────
    for (const design of ["0", "1"]) {
      process.env.DENTAL_DESIGN_V2_ENABLED = design;
      const c = clinic({ epost: "post@klinikk-t.no", telefon: "22 20 58 49", mobil: "940 95 643", hjemmeside: "https://klinikk-t.no", om_oss: "Vi er her.", online_booking_url: "https://klinikk-t.no/b", opening_hours: '[{"day":"mon","open":"09:00","close":"17:00"}]' });
      const q = filed(ask(c, "post@klinikk-t.no", { phone: "", mobile: "", website: "", about: "", bookingUrl: "", openingHours: "" }));
      await run();
      const a = row(c);
      eq([cq.getChangeRequest(q.id)!.status, a.telefon, a.mobil, a.hjemmeside, a.om_oss, a.online_booking_url, a.opening_hours], ["verified", null, null, null, null, null, null], `T1[v2=${design}] cleared and gone from the page`);
      store.updateDentalAgent(c, { telefon: "22 20 58 49" });
      eq(row(c).telefon, null, `T2[v2=${design}] and not filled in again`);
    }

    // ── V: a page that does not show it ────────────────────────────────
    {
      const c = clinic({ epost: "post@klinikk-x.no", telefon: "22 20 58 49", hjemmeside: "https://gammel.no", opening_hours: '[{"day":"mon","open":"09:00","close":"17:00"}]' });
      const stale = await page(c);
      const other = clinic({ epost: "nabo@klinikk-y.no", telefon: "940 95 643", acute_vakt: 1, field_provenance: '{"acute_vakt":[{"source_type":"x","value":"1"}]}' });
      ok(row(other) && (await page(c)).includes("Flere tannleger i "), "V0 the page lists neighbours");
      const q = filed(ask(c, "post@klinikk-x.no", { name: "Nytt Navn", phone: "940 95 643", website: "https://ny.no", openingHours: "man 09:00–18:00", acute: "ja", about: "En ny tekst om klinikken.", address: "Universitetsgata 2, 0164 Oslo", email: "ny@ny.no" }));
      const T0 = new Date();
      await cq.runCsChangeRequests({ env: ON, geocode: oslo, now: T0, publicFetch: async () => ({ status: 200, body: stale, json: null, location: null }) });
      const r = cq.getChangeRequest(q.id)!;
      const fields = JSON.parse(r.steps).filter((s: any) => s.step === "verify").pop().detail.fields;
      eq([r.status, fields], ["executed", { name: "ikke_synlig_ennaa", phone: "ikke_synlig_ennaa", website: "ikke_synlig_ennaa", openingHours: "ikke_synlig_ennaa", acute: "ikke_synlig_ennaa", about: "ikke_synlig_ennaa", address: "ikke_synlig_ennaa", email: "lagret (feltet vises ikke offentlig)" }], "V1 stored but not shown: not verified");
      await cq.runCsChangeRequests({ env: ON, now: new Date(T0.getTime() + 3 * 3600_000), publicFetch: async () => ({ status: 200, body: stale, json: null, location: null }) });
      eq(cq.getChangeRequest(q.id)!.status, "verify_failed", "V2 after the window: verify_failed");
      const near = (await page(c)).replace(/940 ?95 ?643/g, "");
      ok(!oc.dentalFieldShown("phone", "940 95 643", near.replace(/<a [^>]*href="tel:94095643"[^>]*>/g, "") + '<h2>Flere tannleger i Oslo</h2><a href="tel:94095643">', []), "V3 a neighbour's number does not count");
    }

    // ── R: refusals, the switch, the route ─────────────────────────────
    {
      const c = clinic({ epost: "post@klinikk-r.no" });
      const err = (r: any) => [r.status, r.error];
      eq(err(ask(c, "post@klinikk-r.no", {}, { kind: "removal" })), [422, "dental_removal_goes_to_daniel"], "R1 removal goes to Daniel");
      eq(err(ask(c, "post@klinikk-r.no", { helfo: "ja" })), [422, "unsupported_fields"], "R2 unknown field");
      eq(err(ask(c, "post@klinikk-r.no", {}, { products: [{ action: "remove", name: "x" }] })), [422, "products_rfb_only"], "R3 no products");
      const inv = ask(c, "post@klinikk-r.no", { openingHours: "når vi er her" }) as any;
      eq([inv.error, inv.detail.reason, typeof inv.detail.expected], ["invalid_value", "apningstider_ikke_lest", "string"], "R4 refused at filing, with the form it should have");
      eq(err(ask("finnes-ikke", "post@klinikk-r.no", { phone: "22 20 58 49" })), [404, "target_not_found"], "R5 no such clinic");

      const q = filed(ask(c, "post@klinikk-r.no", { phone: "22 20 58 49" }));
      const OFF = { ...ON, CS_CHANGE_REQUESTS_DENTAL: "0" } as unknown as NodeJS.ProcessEnv;
      eq(err(cq.createChangeRequest({ vertical: "dental", targetId: c, threadId: null, requesterEmail: "post@klinikk-r.no", kind: "profile_update", changes: { phone: "22 20 58 49" }, createdBy: "claude" }, { env: OFF })), [503, "dental_changes_off"], "R6 switch off: nothing taken");
      await run({ env: OFF });
      eq([cq.getChangeRequest(q.id)!.status, row(c).telefon], ["queued", null], "R7 switch off: a queued one waits");
      await run();
      eq(cq.getChangeRequest(q.id)!.status, "verified", "R8 switch on: it runs");

      const http1 = await request("POST", "/admin/cs/change-requests", { vertical: "dental", targetId: c, requesterEmail: "post@klinikk-r.no", kind: "profile_update", changes: { name: "Navn" } });
      eq([http1.status, http1.json.dryRun, http1.json.plan.clinic.will_store], [200, true, { navn: "Navn" }], "R9 the route takes vertical dental, dry run by default");
    }
  } catch (e: any) {
    failed++;
    failures.push(`✗ exception: ${e?.stack ?? e}`);
    if (log) console.log(e);
  } finally {
    await new Promise<void>((r) => (server ? server.close(() => r()) : r()));
    for (const k of ENV_KEYS) { if (prevEnv[k] === undefined) delete process.env[k]; else process.env[k] = prevEnv[k]; }
    dbFactory.__resetDbFactoryForTesting();
    initMod.__setDbForTesting(prevDb as any);
    db.close();
  }
  return { passed, failed, failures };
}

if (require.main === module) {
  runCsChangeRequestsDentalTests({ log: true }).then((s) => {
    console.log(`\n${s.passed} passed, ${s.failed} failed`);
    for (const f of s.failures) console.log(f);
    process.exit(s.failed ? 1 : 0);
  });
}
