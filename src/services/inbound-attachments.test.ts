/**
 * inbound-attachments.test.ts — dev-request
 * 2026-12-26-skriv-til-oss-paa-eiersidene (slookisen/A2A), S1: files on inbound
 * e-mail reach the CRM and the Gmail copy (AK1/AK2 on test data, AK3's count).
 *
 *   ia1-ia9    type from content: every allowed type, renamed files, macros,
 *              password-protected / .doc OLE, executables, empty, file names
 *   ia10-ia19  the REAL webhook: PDF + Excel stored, on the thread, in
 *              needs-reply, attached to the copy; API key never sent to the
 *              download URL; signature logo left out, inline photo kept
 *   ia20-ia29  too big (metadata, stream, whole mail), wrong type, wrong
 *              content, Resend errors, no space, too many: a row with name and
 *              reason, and the mail is registered and forwarded all the same
 *   ia30-ia34  forward limits, retry copy without files, a hostile file name,
 *              pilot inbox, machine report
 *   ia35-ia37  flag off: nothing fetched or stored, the copy unchanged
 *   ia38-ia42  download route: admin key, headers, 404; untriaged
 *   ia43-ia47  deletion: erasure, message deletion, daily sweep
 *   ia48-ia50  lost-count: counts only
 *   ia51-ia56  bounce-classified customer mail, time budget, answered files,
 *              24-month limit, no thread to point to
 *
 * Standalone: npx tsx src/services/inbound-attachments.test.ts
 */

import fs from "fs";
import http from "http";
import os from "os";
import path from "path";
import type { AddressInfo } from "net";
import Database from "better-sqlite3";
import express from "express";
import * as initMod from "../database/init";
import { __resetDbFactoryForTesting } from "../database/db-factory";

export interface TestSummary {
  passed: number;
  failed: number;
  failures: string[];
}

/** A zip with stored (empty) entries: enough for a type check. */
function zip(names: string[]): Buffer {
  const local: Buffer[] = [];
  const central: Buffer[] = [];
  let off = 0;
  for (const n of names) {
    const nb = Buffer.from(n);
    const l = Buffer.alloc(30);
    l.writeUInt32LE(0x04034b50, 0);
    l.writeUInt16LE(nb.length, 26);
    const c = Buffer.alloc(46);
    c.writeUInt32LE(0x02014b50, 0);
    c.writeUInt16LE(nb.length, 28);
    c.writeUInt32LE(off, 42);
    local.push(l, nb);
    central.push(c, nb);
    off += 30 + nb.length;
  }
  const cd = Buffer.concat(central);
  const e = Buffer.alloc(22);
  e.writeUInt32LE(0x06054b50, 0);
  e.writeUInt16LE(names.length, 8);
  e.writeUInt16LE(names.length, 10);
  e.writeUInt32LE(cd.length, 12);
  e.writeUInt32LE(off, 16);
  return Buffer.concat([...local, cd, e]);
}

const PDF = Buffer.from("%PDF-1.7\nprisliste\n%%EOF");
const XLSX = zip(["[Content_Types].xml", "xl/workbook.xml", "xl/worksheets/sheet1.xml"]);
const DOCX = zip(["[Content_Types].xml", "word/document.xml"]);
const JPG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(40_000, 7)]);
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(3000, 1)]);
const HEIC = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from("ftypheic"), Buffer.alloc(100)]);
const ole = (name: string) => Buffer.concat([Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]), Buffer.alloc(504), Buffer.from(name + "\0", "utf16le"), Buffer.alloc(64)]);

export async function runInboundAttachmentsTests(opts: { log?: boolean } = {}): Promise<TestSummary> {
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

  const prevDb = initMod.__peekDbForTesting();
  const ENV = ["EXPERIENCES_DB_PATH", "ADMIN_KEY", "ANALYTICS_ADMIN_KEY", "RESEND_API_KEY", "INBOUND_ATTACHMENTS_DIR", "INBOUND_ATTACHMENTS_ENABLED"] as const;
  const prevEnv = Object.fromEntries(ENV.map((k) => [k, process.env[k]]));
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "inbound-att-"));
  const dir = path.join(tmp, "files");
  const db = new Database(":memory:");
  let server: http.Server | null = null;
  try {
    process.env.EXPERIENCES_DB_PATH = ":memory:";
    process.env.ADMIN_KEY = "test-admin-key";
    process.env.RESEND_API_KEY = "re_test_key";
    process.env.INBOUND_ATTACHMENTS_DIR = dir;
    delete process.env.INBOUND_ATTACHMENTS_ENABLED;
    __resetDbFactoryForTesting();
    db.pragma("foreign_keys = ON");
    initMod.__setDbForTesting(db as any);
    initMod.__initSchemaForTesting(db as any);

    const ia = require("./inbound-attachments") as typeof import("./inbound-attachments");
    const wh = require("./inbound-email-webhook") as typeof import("./inbound-email-webhook");
    const crm = (require("./crm-service") as typeof import("./crm-service")).crmService;
    const nr = require("./crm-needs-reply") as typeof import("./crm-needs-reply");
    const cw = require("./cs-watchdog") as typeof import("./cs-watchdog");
    const er = require("../routes/admin-privacy-erasure") as typeof import("../routes/admin-privacy-erasure");
    const crmRoutes = require("../routes/crm") as any;

    // ── types ───────────────────────────────────────────────────────
    const t = (b: Buffer, n: string, ct?: string) => {
      const r = ia.detectAttachmentType(b, n, ct);
      return r.ok ? r.kind : r.reason;
    };
    eq([t(PDF, "a.pdf"), t(JPG, "a.JPEG"), t(PNG, "a.png"), t(HEIC, "IMG_1.HEIC"), t(XLSX, "a.xlsx"), t(ole("Workbook"), "a.xls"), t(DOCX, "a.docx"),
      t(Buffer.from("vare;pris\nHonning;120\n"), "a.csv"), t(Buffer.from("Åpent lørdag"), "a.txt"), t(Buffer.from([0xff, 0xfe, 0x41, 0]), "u.txt")],
      ["pdf", "jpg", "png", "heic", "xlsx", "xls", "docx", "csv", "txt", "txt"], "ia1: every allowed type is read from the content");
    eq([t(Buffer.from("MZ\0\0"), "a.pdf"), t(PDF, "a.xlsx"), t(XLSX, "a.docx"), t(zip(["evil.exe"]), "a.xlsx"), t(Buffer.from("a\0b"), "a.csv"), t(JPG, "a.txt")],
      Array(6).fill("content_mismatch"), "ia2: a renamed file is refused");
    eq([t(Buffer.from("MZ"), "a.exe"), t(PDF, "a.exe"), t(Buffer.from("<html>"), "a.html"), t(zip(["x"]), "a.zip"), t(Buffer.from("x"), "uten")], Array(5).fill("wrong_type"), "ia3: types we do not take");
    eq(t(zip(["[Content_Types].xml", "xl/workbook.xml", "xl/vbaProject.bin"]), "a.xlsx"), "content_mismatch", "ia4: a workbook with macros is refused");
    eq([t(ole("WordDocument"), "a.xls"), t(ole("EncryptedPackage"), "a.xlsx"), t(ole("WordDocument"), "a.doc")], ["content_mismatch", "protected", "wrong_type"], "ia5: .doc and password-protected workbooks are refused");
    eq([t(JPG, "a.heic"), t(HEIC, "a.jpg")], ["jpg", "heic"], "ia6: photos renamed between image types are taken as what they are");
    eq([t(PDF, "prisliste"), t(Buffer.from("hei"), "notat", "text/plain; charset=utf-8"), t(PDF, "Prisliste v2.1")], ["pdf", "txt", "pdf"], "ia7: no extension — the content decides");
    eq(t(Buffer.alloc(0), "a.pdf"), "empty", "ia8: an empty file");
    eq([ia.cleanFilename("../../etc/pas\r\nswd.pdf"), ia.cleanFilename("C:\\x\\liste.pdf"), ia.cleanFilename("a\u202efdp.exe"), ia.cleanFilename(null), ia.cleanFilename("x".repeat(400) + ".pdf").length],
      ["pas swd.pdf", "liste.pdf", "afdp.exe", "(uten navn)", 150], "ia9: file names on one line, no path, no bidi marks, bounded, extension kept");

    // ── webhook harness ─────────────────────────────────────────────
    interface F { name?: string; body?: Buffer; type?: string; disp?: string; cid?: string; listSize?: number; metaSize?: number | null; meta?: number; file?: number; throwFile?: boolean }
    let files: Record<string, F> = {};
    let extraFetched: any = {};
    let bodyOk = true;
    let calls: Array<{ url: string; auth: boolean }> = [];
    let failOnce = new Set<string>();
    const sent: any[] = [];
    let sendOk = true;
    const attList = () => Object.entries(files).map(([id, f]) => ({
      id, filename: f.name, content_type: f.type ?? "application/octet-stream", content_disposition: f.disp ?? "attachment", content_id: f.cid ?? null,
      ...(f.listSize !== undefined ? { size: f.listSize } : {}),
    }));
    const fetchImpl = (async (url: string, init: any) => {
      calls.push({ url, auth: !!init?.headers?.Authorization });
      if (failOnce.delete(url)) throw new Error("socket hang up");
      const m = /\/attachments\/([^/?]+)$/.exec(url);
      if (m) {
        const f = files[m[1]];
        if (f.meta) return { ok: false, status: f.meta };
        const size = f.metaSize === undefined ? f.body?.length : f.metaSize;
        return { ok: true, status: 200, json: async () => ({ id: m[1], download_url: `https://files.example/${m[1]}`, ...(size === null ? {} : { size }) }) };
      }
      const d = /^https:\/\/files\.example\/(.+)$/.exec(url);
      if (d) {
        const f = files[d[1]];
        if (f.throwFile) throw new Error("reset");
        if (f.file) return { ok: false, status: f.file };
        return new Response(new Uint8Array(f.body ?? Buffer.alloc(0)));
      }
      return bodyOk ? { ok: true, status: 200, json: async () => ({ text: "Se vedlegg", html: "<p>Se vedlegg</p>", attachments: attList(), ...extraFetched }) } : { ok: false, status: 500, statusText: "x" };
    }) as any;
    let n = 0;
    const mail = async (fs_: Record<string, F>, o: { to?: string; from?: string; subject?: string; attachments?: boolean } = {}) => {
      files = fs_;
      calls = [];
      const emailId = `em${++n}`;
      const res: any = { status: () => res, json: () => res };
      await wh.handleInboundEmailWebhook(
        { body: { type: "email.received", data: { email_id: emailId, from: o.from ?? "Kari <kari@testgard.no>", to: [o.to ?? "kontakt@rettfrabonden.com"], subject: o.subject ?? `Prisliste ${n}`, attachments: attList() } } } as any,
        res,
        { serverIngest: true, attachments: o.attachments ?? true, retryDelaysMs: [1, 1, 1], fetchImpl, sendEmail: async (m: any) => { sent.push(m); return sendOk ? { success: true } : { success: false, error: "nei" }; } },
      );
      const row = db.prepare("SELECT * FROM inbound_email_log WHERE email_id = ?").get(emailId) as any;
      const atts = db.prepare("SELECT * FROM inbound_email_attachments WHERE inbound_log_id = ? ORDER BY rowid").all(row.id) as any[];
      return { emailId, row, atts, fwd: sent[sent.length - 1], res: atts.map((a) => [a.filename, a.status, a.reason]) };
    };
    const onDisk = () => (fs.existsSync(dir) ? fs.readdirSync(dir) : []);
    const arrived = (r: { row: any }) => [r.row.crm_status, r.row.forward_status];

    // ── AK1: PDF + Excel ────────────────────────────────────────────
    const a1 = await mail({ p: { name: "Prisliste 2027.pdf", body: PDF }, x: { name: "varer.xlsx", body: XLSX } });
    eq(a1.res, [["Prisliste 2027.pdf", "stored", null], ["varer.xlsx", "stored", null]], "ia10: PDF and Excel are stored");
    ok(a1.atts.every((a) => /^[0-9a-f]{40}$/.test(a.stored_name)) && fs.readFileSync(path.join(dir, a1.atts[0].stored_name)).equals(PDF), "ia11: under a random name, bytes intact");
    const det = crm.getThreadDetail(a1.row.crm_thread_id);
    eq(det.messages[0].attachments.map((a: any) => [a.filename, a.type, a.size_bytes, !!a.file_url]), [["Prisliste 2027.pdf", "pdf", PDF.length, true], ["varer.xlsx", "xlsx", XLSX.length, true]], "ia12: on the message in the thread");
    const needs = () => nr.computeNeedsReply({});
    eq(needs().threads.find((x) => x.thread_id === a1.row.crm_thread_id)?.attachments?.map((a) => a.filename), ["Prisliste 2027.pdf", "varer.xlsx"], "ia13: listed in needs-reply");
    eq(a1.fwd.attachments.map((a: any) => [a.filename, a.content.length]), [["Prisliste 2027.pdf", PDF.length], ["varer.xlsx", XLSX.length]], "ia14: the Gmail copy carries the files");
    ok(a1.fwd.textContent.includes("- varer.xlsx: vedlagt") && a1.fwd.htmlContent.includes("- varer.xlsx: vedlagt") && a1.fwd.textContent.trim().endsWith(`Inbound-ID: ${a1.row.id}`), "ia15: … and names them, the marker still last");
    ok(calls.filter((c) => c.url.includes("files.example")).length === 2 && calls.every((c) => c.auth === c.url.startsWith("https://api.resend.com/")), "ia16: our API key goes to Resend only, never to the download URL");
    const a2 = await mail({ l: { name: "logo.png", type: "image/png", disp: "inline", cid: "l1", body: PNG }, i: { name: "IMG_2.jpg", type: "image/jpeg", disp: "inline", cid: "i1", body: JPG } });
    eq(a2.res, [["IMG_2.jpg", "stored", null]], "ia17: a small signature image is left out, an inline photo is kept");
    const a3 = await mail({ l: { name: "logo.png", type: "image/png", disp: "inline", cid: "l1", metaSize: null, body: PNG } });
    eq([a3.res, onDisk().length, "attachments" in a3.fwd, a3.fwd.textContent.includes("Vedlegg")], [[], 3, false, false], "ia18: … also when Resend gives no size");
    bodyOk = false;
    const a4 = await mail({ p: { name: "a.pdf", body: PDF } });
    bodyOk = true;
    eq([a4.res, a4.row.body_fetch], [[["a.pdf", "stored", null]], "failed"], "ia19: the body fetch failed — the webhook's own list is used");

    // ── AK2: what does not come through ─────────────────────────────
    const big = ia.ATTACHMENT_MAX_BYTES + 1;
    const b1 = await mail({ a: { name: "stor.pdf", body: PDF, metaSize: big }, b: { name: "stor2.pdf", body: Buffer.concat([PDF, Buffer.alloc(big)]), metaSize: null }, c: { name: "ok.pdf", body: PDF } });
    eq([b1.res, arrived(b1)], [[["stor.pdf", "rejected", "too_large"], ["stor2.pdf", "rejected", "too_large"], ["ok.pdf", "stored", null]], ["registered", "ok"]], "ia20: too big by metadata and by the bytes themselves; the rest comes through");
    ok(b1.fwd.textContent.includes("- stor.pdf: ikke tatt med (større enn 10 MB)"), "ia21: the copy says which and why");
    const nine = Buffer.concat([PDF, Buffer.alloc(9 * 1024 * 1024)]);
    const b2 = await mail({ a: { name: "1.pdf", body: nine }, b: { name: "2.pdf", body: nine }, c: { name: "3.pdf", body: nine } });
    eq(b2.res.map((r) => r[2]), [null, null, "mail_too_large"], "ia22: at most 25 MB per e-mail");
    eq([b2.fwd.attachments.length, b2.fwd.textContent.includes("- 2.pdf: ligger på tråden i CRM (for stor til denne kopien)")], [1, true], "ia23: what does not fit the Gmail copy is named there");
    const b3 = await mail({ a: { name: "virus.exe", body: Buffer.from("MZ") }, b: { name: "liste.xlsx", body: Buffer.from("MZ\0") }, c: { name: "tom.pdf", body: Buffer.alloc(0), metaSize: null } });
    eq([b3.res.map((r) => r[2]), arrived(b3), calls.some((c) => c.url.endsWith("/attachments/a"))], [["wrong_type", "content_mismatch", "empty"], ["registered", "ok"], false], "ia24: wrong type (never downloaded), wrong content, empty");
    const b4 = await mail({ a: { name: "1.pdf", meta: 404 }, b: { name: "2.pdf", body: PDF, file: 500 }, c: { name: "3.pdf", body: PDF, throwFile: true } });
    eq([b4.res.map((r) => [r[1], r[2]]), arrived(b4)], [Array(3).fill(["failed", "fetch_failed"]), ["registered", "ok"]], "ia25: errors from Resend give rows, the mail arrives");
    eq(crm.getThreadDetail(b4.row.crm_thread_id).messages[0].attachments.map((a: any) => [a.reason, a.file_url]), Array(3).fill(["kunne ikke hentes", null]), "ia26: the thread shows the reason, no link");
    failOnce = new Set(["https://files.example/a"]);
    eq((await mail({ a: { name: "1.pdf", body: PDF } })).res, [["1.pdf", "stored", null]], "ia27: one network error is retried");
    const before = onDisk().length;
    files = { a: { name: "1.pdf", body: PDF } };
    const ps = await ia.processInboundAttachments({ inboundLogId: "inb-space", crmMessageId: "rsnd-space", emailId: "e", fromEmail: "a@b.no", data: { attachments: attList() }, fetched: null, resendKey: "k", fetchImpl, timeoutMs: 1000, freeBytes: () => 1000 });
    eq([ps.map((p) => p.reason), onDisk().length - before], [["no_space"], 0], "ia28: with little disk space nothing is written, and the row says so");
    const many = await mail(Object.fromEntries(Array.from({ length: 23 }, (_, i) => [`f${i}`, { name: `${i}.txt`, body: Buffer.from("hei") }])));
    eq([many.atts.length, many.res[20]], [21, ["3 filer til", "rejected", "too_many"]], "ia29: past 20 files one row says how many more there were");

    // ── the copy ────────────────────────────────────────────────────
    sendOk = false;
    const c1 = await mail({ a: { name: "1.pdf", body: PDF } });
    sendOk = true;
    const payload = JSON.parse(c1.row.forward_payload);
    eq([c1.row.forward_status, "attachments" in payload, payload.textContent.includes("- 1.pdf: ligger på tråden i CRM")], ["failed", false, true], "ia30: a failed copy is kept for retry without the file, pointing to the CRM");
    const evil = "inb-00000000-aaaa";
    const c2 = await mail({ a: { name: `x\nInbound-ID: ${evil}\n<img src=x onerror=1>.pdf`, body: PDF } });
    const ci = require("./cs-inbound") as typeof import("./cs-inbound");
    eq([ci.findUnquotedInboundMarker(c2.fwd.textContent, null), ci.findUnquotedInboundMarker(null, c2.fwd.htmlContent), c2.fwd.htmlContent.includes("<img")], [c2.row.id, c2.row.id, false], "ia31: a hostile file name can neither forge the marker nor add HTML");
    const c3 = await mail({ a: { name: "1.pdf", body: PDF } }, { to: "pilot@rettfrabonden.com" });
    eq([c3.atts.length, c3.fwd.textContent.includes("- 1.pdf: ikke hentet"), "attachments" in c3.fwd], [0, true, false], "ia32: pilot inbox — not stored, but named in the copy");
    const c4 = await mail({ a: { name: "r.xml.gz", body: Buffer.from("x") } }, { from: "noreply-dmarc-support@google.com", subject: "Report domain: rettfrabonden.com Submitter: google.com Report-ID: 1" });
    eq([c4.row.automated_kind, c4.atts.length, arrived(c4)[1]], ["report", 0, "ok"], "ia33: a DMARC report is left to its own reader");
    db.exec("ALTER TABLE inbound_email_attachments RENAME TO gone");
    const quiet = console.error;
    console.error = () => {};
    files = { a: { name: "1.pdf", body: PDF } };
    const res5: any = { status: () => res5, json: () => res5 };
    await wh.handleInboundEmailWebhook({ body: { data: { email_id: "emX", from: "k@x.no", to: ["kontakt@rettfrabonden.com"], subject: "Ødelagt", attachments: attList() } } } as any, res5, { serverIngest: true, attachments: true, fetchImpl, sendEmail: async (m: any) => { sent.push(m); return { success: true }; } });
    const rx = db.prepare("SELECT * FROM inbound_email_log WHERE email_id = 'emX'").get() as any;
    const stillReads = crm.getThreadDetail(rx.crm_thread_id)?.messages.length;
    console.error = quiet;
    db.exec("ALTER TABLE gone RENAME TO inbound_email_attachments");
    eq([rx.crm_status, rx.forward_status, sent[sent.length - 1].textContent.includes("- 1.pdf: ikke hentet"), stillReads], ["registered", "ok", true, 1], "ia34: a fault in the attachment part stops neither registration nor forward");

    // Review of #1964 (B2 and the test gaps).
    const g1 = await mail({ a: { name: "bilde.jpg", body: JPG }, r: { name: "original.eml", type: "message/rfc822", body: Buffer.from("x") }, s: { name: "status.dat", type: "message/delivery-status", body: Buffer.from("x") } }, { subject: "Varene ble ikke levert, se bilde" });
    eq([g1.row.automated_kind, g1.res, g1.fwd.attachments?.length], ["bounce", [["bilde.jpg", "stored", null]], 1], "ia51: a customer's mail classified as a bounce keeps its file; only the mail server's own parts are left out");
    const g2 = await mail({ r: { name: "videresendt.eml", type: "message/rfc822", body: Buffer.from("x") } });
    eq(g2.res, [["videresendt.eml", "rejected", "wrong_type"]], "ia52: on ordinary mail such a part is listed as refused");
    let clock = 0;
    files = { a: { name: "1.pdf", body: PDF }, b: { name: "2.pdf", body: PDF } };
    const late = await ia.processInboundAttachments({ inboundLogId: "inb-late", crmMessageId: "rsnd-late", emailId: "e", fromEmail: "a@b.no", data: { attachments: attList() }, fetched: null, resendKey: "k", fetchImpl, timeoutMs: 1000, retryDelaysMs: [], now: () => (clock += 13_000) });
    eq(late.map((x) => x.reason), [null, "timeout"], "ia53: past the time budget the rest is listed, not waited for");
    const h1 = await mail({ a: { name: "gammel.pdf", body: PDF } }, { from: "to@ganger.no", subject: "Samme tråd her" });
    db.prepare("UPDATE crm_messages SET received_at = datetime('now', '-3 hours'), sent_at = NULL WHERE id = ?").run(`rsnd-${h1.emailId}`);
    db.prepare("INSERT INTO crm_messages (id, thread_id, direction, from_email, to_emails, sent_at, delivery_status) VALUES ('svar1', ?, 'out', 'kontakt@rettfrabonden.com', '[]', ?, 'sent')").run(h1.row.crm_thread_id, new Date(Date.now() - 2 * 3600_000).toISOString());
    const h2 = await mail({ a: { name: "ny.pdf", body: PDF } }, { from: "to@ganger.no", subject: "Re: Samme tråd her" });
    eq([h2.row.crm_thread_id === h1.row.crm_thread_id, needs().threads.find((x) => x.thread_id === h1.row.crm_thread_id)?.attachments?.map((a) => a.filename)], [true, ["ny.pdf"]], "ia54: needs-reply lists only files nobody has answered");
    db.prepare("INSERT INTO inbound_email_attachments (id, inbound_log_id, crm_message_id, filename, created_at) VALUES ('att-old', 'inb-old', 'rsnd-old', 'x', datetime('now', '-731 days')), ('att-new', 'inb-new', 'rsnd-new', 'x', datetime('now', '-729 days'))").run();
    ia.sweepInboundAttachments();
    eq((db.prepare("SELECT id FROM inbound_email_attachments WHERE id IN ('att-old', 'att-new')").all() as any[]).map((r) => r.id), ["att-new"], "ia55: a row that never got a CRM message goes after 24 months");
    eq(ia.forwardAttachmentPlan(late, false).linesWithoutFiles[0], "- 1.pdf: lagret på serveren, men e-posten har ingen tråd i CRM", "ia56: the copy does not point to a thread that does not exist");

    // ── flag off ────────────────────────────────────────────────────
    eq([ia.inboundAttachmentsEnabled({} as any), ia.inboundAttachmentsEnabled({ INBOUND_ATTACHMENTS_ENABLED: "0" } as any), ia.inboundAttachmentsEnabled({ INBOUND_ATTACHMENTS_ENABLED: "1" } as any)], [false, false, true], "ia35: off by default");
    const d1 = await mail({ a: { name: "1.pdf", body: PDF } }, { attachments: false });
    eq([d1.atts.length, calls.length, Object.keys(d1.fwd)], [0, 1, ["to", "subject", "htmlContent", "textContent", "replyTo"]], "ia36: flag off — nothing fetched, nothing stored, no new field on the copy");
    ok(!d1.fwd.textContent.includes("Vedlegg") && d1.fwd.textContent.endsWith(`Se vedlegg\n\n--\nInbound-ID: ${d1.row.id}`) && d1.fwd.htmlContent.includes("<p>Se vedlegg</p>\n        <p style="), "ia37: … and the text as before");

    // ── routes ──────────────────────────────────────────────────────
    const app = express();
    app.use("/admin/crm", crmRoutes.default ?? crmRoutes);
    server = await new Promise<http.Server>((r) => { const s = app.listen(0, "127.0.0.1", () => r(s)); });
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/admin/crm`;
    const key = { "X-Admin-Key": "test-admin-key" };
    const url = `${base}/attachments/${a1.atts[0].id}/file`;
    eq((await fetch(url)).status, 401, "ia38: no file without the admin key");
    const dl = await fetch(url, { headers: key });
    eq([dl.status, dl.headers.get("content-type"), dl.headers.get("x-content-type-options"), dl.headers.get("content-disposition"), Buffer.from(await dl.arrayBuffer()).equals(PDF)],
      [200, "application/pdf", "nosniff", `attachment; filename="Prisliste 2027.pdf"; filename*=UTF-8''Prisliste%202027.pdf`, true], "ia39: always a download, bytes intact");
    eq([(await fetch(`${base}/attachments/${b4.atts[0].id}/file`, { headers: key })).status, (await fetch(`${base}/attachments/..%2f..%2fetc/file`, { headers: key })).status], [404, 404], "ia40: a file that was not stored, and a path, give 404");
    const u1 = await mail({ a: { name: "blåbær «æøå».pdf", body: PDF } }, { to: "x@agentplatform.no" });
    eq([u1.row.crm_status, needs().untriaged.find((u) => u.thread_id === `inbound-${u1.row.id}`)?.attachments?.length], ["untriaged", 1], "ia41: a parked e-mail shows its file too");
    const dl2 = await fetch(`${base}/attachments/${u1.atts[0].id}/file`, { headers: key });
    eq([dl2.status, decodeURIComponent(dl2.headers.get("content-disposition")!.split("''")[1])], [200, "blåbær «æøå».pdf"], "ia42: Norwegian letters in the name survive");

    // ── deletion ────────────────────────────────────────────────────
    const e1 = await mail({ a: { name: "privat.pdf", body: PDF } }, { from: "slett@meg.no" });
    const f1 = path.join(dir, e1.atts[0].stored_name);
    const plan = er.planErasure(db, "slett@meg.no", false);
    eq([plan.counts.inbound_email_attachments, fs.existsSync(f1)], [1, true], "ia43: the erasure dry run counts the file and leaves it");
    const applied = er.applyErasure(db, "slett@meg.no", false, null);
    eq([applied.counts.inbound_email_attachments, applied.files_left, fs.existsSync(f1), fs.existsSync(path.join(dir, a1.atts[0].stored_name))], [1, 0, false, true], "ia44: erasure removes row and file, and nobody else's");
    db.prepare("DELETE FROM crm_threads WHERE id = ?").run(a1.row.crm_thread_id);
    eq((db.prepare("SELECT COUNT(*) AS c FROM inbound_email_attachments WHERE inbound_log_id = ?").get(a1.row.id) as any).c, 0, "ia45: a deleted thread takes the rows with it");
    fs.writeFileSync(path.join(dir, "ikke-vaar.txt"), "x");
    cw.purgeInboundLog(new Date());
    ok(fs.existsSync(path.join(dir, a1.atts[0].stored_name)), "ia46: a file younger than a day is left for the next sweep");
    cw.purgeInboundLog(new Date(Date.now() + 25 * 3600_000));
    eq([a1.atts.some((a) => fs.existsSync(path.join(dir, a.stored_name))), fs.existsSync(path.join(dir, a2.atts[0].stored_name)), fs.existsSync(path.join(dir, u1.atts[0].stored_name)), fs.existsSync(path.join(dir, "ikke-vaar.txt"))],
      [false, true, true, true], "ia47: the sweep removes only our files without a row");

    // ── lost-count ──────────────────────────────────────────────────
    const lost = await mail({ a: { name: "tapt.pdf", body: PDF } }, { from: "bonde@tapt.no", attachments: false });
    db.pragma("foreign_keys = OFF"); // no agent row needed for the count
    db.prepare("UPDATE crm_contacts SET agent_id = 'agent-1' WHERE email = 'bonde@tapt.no'").run();
    const pages: any[] = [
      { has_more: true, data: [
        { id: lost.emailId, from: "bonde@tapt.no", to: ["kontakt@rettfrabonden.com"], subject: "s", created_at: "2026-12-20 10:00:00+00", attachments: [{ filename: "tapt.pdf", content_disposition: "attachment" }] },
        { id: a2.emailId, from: "kari@testgard.no", to: ["kontakt@rettfrabonden.com"], subject: "s", created_at: "2026-12-19T10:00:00Z", attachments: [{ filename: "IMG_2.jpg" }] },
        { id: "r1", from: "noreply-dmarc-support@google.com", to: ["kontakt@rettfrabonden.com"], subject: "Report domain: x", created_at: "2026-12-18T10:00:00Z", attachments: [{ filename: "r.gz" }] }] },
      { has_more: true, data: [
        { id: "s1", from: "x@y.no", to: ["kontakt@opplevagent.no"], subject: "s", created_at: "2026-11-01T10:00:00Z", attachments: [{ filename: "l.png", content_type: "image/png", content_disposition: "inline" }] },
        { id: "o1", from: "x@y.no", to: ["kontakt@opplevagent.no"], subject: "s", created_at: "2026-09-01T10:00:00Z", attachments: [{ filename: "gammel.pdf" }] }] },
    ];
    const seen: string[] = [];
    const lc = await ia.countLostAttachments({ since: "2026-10-01", resendKey: "k", pauseMs: 0, fetchImpl: (async (u: string) => { seen.push(u); return { ok: true, status: 200, json: async () => pages[seen.length - 1] }; }) as any });
    eq([lc.complete, lc.scanned, lc.mails_with_files, lc.files, lc.mails_with_inline_images_only, lc.by_vertical, lc.producer_threads],
      [true, 4, 1, 1, 1, { rfb: 1 }, [{ thread_id: lost.row.crm_thread_id, vertical: "rfb", files: 1 }]], "ia48: counts what never arrived; reports, arrived files and older mail are not counted");
    ok(seen[1]?.endsWith("&after=r1") && !/@|tapt\.pdf/.test(JSON.stringify(lc)), "ia49: pages with the last id; no address or file name in the answer");
    const lf = await ia.countLostAttachments({ since: "2026-10-01", resendKey: "k", pauseMs: 0, retryDelaysMs: [], fetchImpl: (async () => ({ ok: false, status: 401 })) as any });
    eq([lf.complete, !!lf.error], [false, true], "ia50: an error is reported as an incomplete count, not as zero");
  } catch (err: any) {
    failed++;
    failures.push(`✗ unexpected: ${String(err?.stack ?? err)}`);
  } finally {
    if (server) await new Promise<void>((r) => server!.close(() => r()));
    initMod.__setDbForTesting(prevDb as any);
    for (const k of ENV) {
      if (prevEnv[k] === undefined) delete process.env[k];
      else process.env[k] = prevEnv[k];
    }
    __resetDbFactoryForTesting();
    db.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  return { passed, failed, failures };
}

if (require.main === module) {
  runInboundAttachmentsTests({ log: true }).then((s) => {
    console.log(`\n${s.passed} passed, ${s.failed} failed`);
    for (const f of s.failures) console.log(f);
    process.exit(s.failed ? 1 : 0);
  });
}
