// ─── Attachments on inbound e-mail ───────────────────────────────────────
// dev-request 2026-12-26-skriv-til-oss-paa-eiersidene (slookisen/A2A), S1.
//
// The inbound webhook only fetched the text of an e-mail, so a price list or a
// photo a producer sent us disappeared without anyone knowing. This module
// fetches the files from Resend, checks them, stores them and links them to
// the CRM message:
//
//   • A row per file, written BEFORE anything is downloaded ('pending'), so a
//     file that is too big, of the wrong type or cannot be fetched is still
//     listed with its name and the reason.
//   • The type is read from the CONTENT. The file name must agree with it.
//   • Files are kept outside every folder the site serves, under a random
//     name, next to the database. They are only handed out by the admin CRM
//     routes. File names and contents are data from outside: never logged,
//     never interpreted here.
//   • A small image that belongs to a signature is not listed; a larger inline
//     image is (iPhone sends ordinary photos inline).
//
// Flag INBOUND_ATTACHMENTS_ENABLED ("1"/"true"; default off): off = nothing is
// fetched or stored and the forward is exactly as before.

import { createHash, randomBytes, randomUUID } from "crypto";
import fs from "fs";
import path from "path";
import type Database from "better-sqlite3";
import { getDb } from "../database/init";
import { classifyAutomated, deriveInboundVertical, addressesOf, readInboundHeaders } from "./cs-inbound";
import { readCapped } from "./dmarc-reports";

export const INBOUND_ATTACHMENTS_FLAG = "INBOUND_ATTACHMENTS_ENABLED";

export function inboundAttachmentsEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const v = env[INBOUND_ATTACHMENTS_FLAG];
  return v === "1" || v === "true";
}

const MB = 1024 * 1024;
export const ATTACHMENT_MAX_BYTES = 10 * MB;
export const ATTACHMENTS_MAX_BYTES_PER_MAIL = 25 * MB;
export const ATTACHMENTS_MAX_FILES_PER_MAIL = 20;
/** Gmail takes 25 MB per mail INCLUDING base64 (+37 %); the rest is named in the copy instead. */
export const ATTACHMENTS_MAX_FORWARD_BYTES = 15 * MB;
/** An inline image up to this size is taken for a signature logo. */
export const SIGNATURE_IMAGE_MAX_BYTES = 25 * 1024;
/** The databases live on the same volume: never store a file below this much free space. */
export const ATTACHMENTS_MIN_FREE_BYTES = 750 * MB;
/** All downloads for one mail together, so the forward is never held up for long. */
export const ATTACHMENTS_TIME_BUDGET_MS = 60_000;

export type AttachmentKind = "pdf" | "jpg" | "png" | "heic" | "xlsx" | "xls" | "csv" | "docx" | "txt";
export type AttachmentStatus = "pending" | "stored" | "rejected" | "failed";

const KIND_MIME: Record<AttachmentKind, string> = {
  pdf: "application/pdf",
  jpg: "image/jpeg",
  png: "image/png",
  heic: "image/heic",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  xls: "application/vnd.ms-excel",
  csv: "text/csv; charset=utf-8",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  txt: "text/plain; charset=utf-8",
};

const EXT_KIND: Record<string, AttachmentKind> = {
  pdf: "pdf", jpg: "jpg", jpeg: "jpg", png: "png", heic: "heic", heif: "heic",
  xlsx: "xlsx", xls: "xls", csv: "csv", docx: "docx", txt: "txt",
};

export const ATTACHMENT_REASON_TEXT: Record<string, string> = {
  too_large: "større enn 10 MB",
  mail_too_large: "vedleggene er til sammen større enn 25 MB",
  too_many: "flere enn 20 filer i samme e-post",
  wrong_type: "filtypen tas ikke imot",
  content_mismatch: "innholdet stemmer ikke med filtypen",
  protected: "filen er beskyttet med passord",
  empty: "filen er tom",
  fetch_failed: "kunne ikke hentes",
  timeout: "hentingen tok for lang tid",
  no_space: "for lite lagringsplass på serveren",
  store_failed: "kunne ikke lagres",
};

export function attachmentReasonText(reason: string | null | undefined): string | null {
  if (!reason) return null;
  return ATTACHMENT_REASON_TEXT[reason] ?? reason;
}

// ─── Names and types ──────────────────────────────────────────────────

/** A file name on one line: no path, no control or bidi characters, at most 150 characters. */
export function cleanFilename(v: unknown): string {
  const s = (typeof v === "string" ? v : "")
    .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ")
    .replace(/[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, "")
    .replace(/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g, "")
    .replace(/^.*[\\/]/, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!s) return "(uten navn)";
  const chars = Array.from(s);
  if (chars.length <= 150) return s;
  const ext = /\.[A-Za-z0-9]{1,8}$/.exec(s)?.[0] ?? "";
  return chars.slice(0, 149 - ext.length).join("") + "…" + ext;
}

function extensionOf(filename: string): string | null {
  const ext = /\.([A-Za-z0-9]{1,8})$/.exec(filename)?.[1]?.toLowerCase() ?? null;
  return ext && /[a-z]/.test(ext) ? ext : null; // «Prisliste v2.1» has no extension
}

/** Entry names in a zip's central directory (bounded); null when it is not a readable zip. */
function zipEntryNames(buf: Buffer): string[] | null {
  const from = Math.max(0, buf.length - 65_557);
  const eocd = buf.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  if (eocd < from || eocd + 22 > buf.length) return null;
  const count = Math.min(buf.readUInt16LE(eocd + 10), 10_000);
  let p = buf.readUInt32LE(eocd + 16);
  const names: string[] = [];
  for (let i = 0; i < count; i++) {
    if (p + 46 > buf.length || buf.readUInt32LE(p) !== 0x02014b50) return null;
    const n = buf.readUInt16LE(p + 28);
    if (p + 46 + n > buf.length) return null;
    names.push(buf.toString("utf8", p + 46, p + 46 + n));
    p += 46 + n + buf.readUInt16LE(p + 30) + buf.readUInt16LE(p + 32);
  }
  return names;
}

function looksLikeText(buf: Buffer): boolean {
  const utf16 = buf.length >= 2 && ((buf[0] === 0xff && buf[1] === 0xfe) || (buf[0] === 0xfe && buf[1] === 0xff));
  if (utf16) return true;
  let control = 0;
  for (const b of buf) {
    if (b === 0) return false;
    if (b < 0x20 && b !== 0x09 && b !== 0x0a && b !== 0x0d) control++;
  }
  return control * 200 <= buf.length;
}

/** The binary type the content itself shows, "other" for a known type we do not take, or null (maybe text). */
function sniffBinary(buf: Buffer): AttachmentKind | "other" | "protected" | null {
  if (buf.subarray(0, 1024).includes("%PDF-")) return "pdf";
  if (buf.length > 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "jpg";
  if (buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "png";
  if (buf.length >= 12 && buf.toString("latin1", 4, 8) === "ftyp") {
    return /^(heic|heix|heim|heis|hevc|hevx|mif1|msf1)$/.test(buf.toString("latin1", 8, 12)) ? "heic" : "other";
  }
  if (buf.length >= 4 && buf.readUInt32LE(0) === 0x04034b50) {
    const names = zipEntryNames(buf);
    if (!names || !names.includes("[Content_Types].xml")) return "other";
    if (names.some((n) => /vbaProject\.bin$/i.test(n))) return "other"; // macros
    if (names.includes("xl/workbook.xml")) return "xlsx";
    if (names.some((n) => /^word\/document\d*\.xml$/.test(n))) return "docx";
    return "other";
  }
  if (buf.subarray(0, 8).equals(Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]))) {
    // OLE container: .xls, but also .doc, .msg and password-protected .xlsx.
    const has = (name: string) => buf.includes(Buffer.from(name + "\0", "utf16le"));
    if (has("EncryptedPackage")) return "protected";
    if (has("WordDocument")) return "other";
    return has("Workbook") || has("Book") ? "xls" : "other";
  }
  return null;
}

/** The type of a file from its content; the name must not claim another type. */
export function detectAttachmentType(
  buf: Buffer,
  filename: string,
  declaredType?: string | null,
): { ok: true; kind: AttachmentKind; contentType: string } | { ok: false; reason: "empty" | "wrong_type" | "content_mismatch" | "protected" } {
  if (buf.length === 0) return { ok: false, reason: "empty" };
  const ext = extensionOf(filename);
  const byName = ext ? EXT_KIND[ext] ?? null : null;
  if (ext && !byName) return { ok: false, reason: "wrong_type" };
  const found = sniffBinary(buf);
  if (found === "protected") return { ok: false, reason: "protected" };
  if (found === "other") return { ok: false, reason: byName ? "content_mismatch" : "wrong_type" };
  if (found) {
    const image = (k: AttachmentKind) => k === "jpg" || k === "png" || k === "heic";
    // Phones rename photos between image types; anything else must agree.
    if (byName && byName !== found && !(image(byName) && image(found))) return { ok: false, reason: "content_mismatch" };
    return { ok: true, kind: found, contentType: KIND_MIME[found] };
  }
  const declared = (declaredType ?? "").toLowerCase().split(";")[0].trim();
  const text: AttachmentKind | null =
    byName === "csv" || byName === "txt" ? byName : byName ? null : declared === "text/csv" ? "csv" : declared === "text/plain" ? "txt" : null;
  if (!text) return { ok: false, reason: byName ? "content_mismatch" : "wrong_type" };
  if (!looksLikeText(buf)) return { ok: false, reason: "content_mismatch" };
  return { ok: true, kind: text, contentType: KIND_MIME[text] };
}

// ─── Storage ──────────────────────────────────────────────────────────

export function inboundAttachmentsDir(env: NodeJS.ProcessEnv = process.env): string {
  return env.INBOUND_ATTACHMENTS_DIR || path.join(path.dirname(env.DB_PATH || "./data/lokal.db"), "inbound-attachments");
}

const STORED_NAME_RE = /^[0-9a-f]{40}$/;

function storedPath(name: string): string | null {
  return STORED_NAME_RE.test(name) ? path.join(inboundAttachmentsDir(), name) : null;
}

function defaultFreeBytes(dir: string): number | null {
  try {
    const s = fs.statfsSync(dir);
    return s.bavail * s.bsize;
  } catch {
    return null;
  }
}

/** Remove files by stored name. Returns how many could NOT be removed (a missing file counts as removed). */
export function deleteStoredFiles(names: readonly string[]): number {
  let left = 0;
  for (const n of names) {
    const p = storedPath(n);
    if (!p) continue;
    try {
      fs.rmSync(p, { force: true });
    } catch {
      left++;
    }
  }
  return left;
}

export const ORPHAN_ATTACHMENT_DAYS = 730;

/**
 * Daily: remove files whose row is gone (the row goes with its CRM message, by
 * trigger, whichever job deletes that), and rows that never got a CRM message
 * and are past the 24-month limit for correspondence. A file younger than a
 * day is left alone — its row may just be being written.
 */
export function sweepInboundAttachments(now: Date = new Date()): { rows: number; files: number } {
  const db = getDb();
  const rows = db
    .prepare(
      `DELETE FROM inbound_email_attachments
        WHERE julianday(created_at) < julianday(?) - ?
          AND NOT EXISTS (SELECT 1 FROM crm_messages m WHERE m.id = inbound_email_attachments.crm_message_id)`,
    )
    .run(now.toISOString(), ORPHAN_ATTACHMENT_DAYS).changes;
  let files = 0;
  const dir = inboundAttachmentsDir();
  let names: string[] = [];
  try {
    names = fs.readdirSync(dir).filter((n) => STORED_NAME_RE.test(n));
  } catch {
    return { rows, files }; // no folder yet
  }
  const known = db.prepare("SELECT 1 FROM inbound_email_attachments WHERE stored_name = ?");
  for (const n of names) {
    if (known.get(n)) continue;
    try {
      if (now.getTime() - fs.statSync(path.join(dir, n)).mtimeMs < 24 * 3600_000) continue;
      fs.rmSync(path.join(dir, n), { force: true });
      files++;
    } catch {
      // tried again tomorrow
    }
  }
  return { rows, files };
}

// ─── Reading ──────────────────────────────────────────────────────────

export interface AttachmentView {
  id: string;
  filename: string;
  type: string | null;
  size_bytes: number | null;
  status: AttachmentStatus;
  reason: string | null;
  /** Path to the file (X-Admin-Key), only when it is stored. */
  file_url: string | null;
}

interface AttachmentRow {
  id: string;
  filename: string;
  kind: string | null;
  size_bytes: number | null;
  status: AttachmentStatus;
  reason: string | null;
}

function toView(r: AttachmentRow): AttachmentView {
  return {
    id: r.id,
    filename: r.filename,
    type: r.kind,
    size_bytes: r.size_bytes,
    status: r.status,
    reason: r.status === "pending" ? "ikke hentet" : attachmentReasonText(r.reason),
    file_url: r.status === "stored" ? `/admin/crm/attachments/${r.id}/file` : null,
  };
}

const VIEW_COLS = "a.id, a.filename, a.kind, a.size_bytes, a.status, a.reason";

/** Attachments per CRM message id in one thread. */
export function attachmentsByMessage(threadId: string): Map<string, AttachmentView[]> {
  const out = new Map<string, AttachmentView[]>();
  const rows = getDb()
    .prepare(
      `SELECT ${VIEW_COLS}, a.crm_message_id AS mid FROM inbound_email_attachments a
         JOIN crm_messages m ON m.id = a.crm_message_id
        WHERE m.thread_id = ? ORDER BY a.rowid`,
    )
    .all(threadId) as Array<AttachmentRow & { mid: string }>;
  for (const r of rows) out.set(r.mid, [...(out.get(r.mid) ?? []), toView(r)]);
  return out;
}

/** Attachments of a mail that is parked as untriaged (thread id `inbound-<log id>`). */
export function attachmentsForInboundThreadId(threadId: string): AttachmentView[] {
  if (!threadId.startsWith("inbound-")) return [];
  const rows = getDb()
    .prepare(`SELECT ${VIEW_COLS} FROM inbound_email_attachments a WHERE a.inbound_log_id = ? ORDER BY a.rowid`)
    .all(threadId.slice("inbound-".length)) as AttachmentRow[];
  return rows.map(toView);
}

export function readStoredAttachment(id: string): { filename: string; contentType: string; content: Buffer } | null {
  const r = getDb()
    .prepare("SELECT filename, content_type, stored_name FROM inbound_email_attachments WHERE id = ? AND status = 'stored'")
    .get(id) as { filename: string; content_type: string; stored_name: string } | undefined;
  const p = r?.stored_name ? storedPath(r.stored_name) : null;
  if (!r || !p) return null;
  try {
    return { filename: r.filename, contentType: r.content_type, content: fs.readFileSync(p) };
  } catch {
    return null;
  }
}

// ─── Intake ───────────────────────────────────────────────────────────

interface ResendAttachment {
  id?: unknown;
  filename?: unknown;
  size?: unknown;
  content_type?: unknown;
  content_disposition?: unknown;
  content_id?: unknown;
}

function listFrom(fetched: any, data: any): ResendAttachment[] {
  const l = Array.isArray(fetched?.attachments) ? fetched.attachments : Array.isArray(data?.attachments) ? data.attachments : [];
  return l.filter((a: unknown) => a && typeof a === "object");
}

function isInlineImage(a: ResendAttachment): boolean {
  const type = String(a.content_type ?? "").toLowerCase();
  const image = type.startsWith("image/") || /\.(png|jpe?g|gif|bmp|webp|svg)$/i.test(String(a.filename ?? ""));
  return image && (String(a.content_disposition ?? "").toLowerCase().startsWith("inline") || (a.content_disposition == null && !!a.content_id));
}

/**
 * The parts a mail server adds to a bounce. Everything else on a mail that is
 * classified as a bounce is still listed: a customer's «Varene ble ikke
 * levert, se bilde» gets that classification too.
 */
function isBouncePart(a: ResendAttachment): boolean {
  return /^(message\/|text\/rfc822-headers)/i.test(String(a.content_type ?? "").trim());
}

const sizeOf = (a: { size?: unknown }): number | null => (typeof a.size === "number" && Number.isFinite(a.size) && a.size >= 0 ? a.size : null);

export interface ProcessedAttachment {
  filename: string;
  status: AttachmentStatus;
  reason: string | null;
  size: number | null;
  contentType: string | null;
  content: Buffer | null;
}

export interface ProcessAttachmentsInput {
  inboundLogId: string;
  /** The id registerInboundInCrm gives the message, also when it is parked and filed later. */
  crmMessageId: string;
  emailId: string | null;
  fromEmail: string;
  data: any;
  fetched: any;
  resendKey: string | undefined;
  fetchImpl: typeof fetch;
  timeoutMs: number;
  /** The mail was classified as a bounce: the returned mail itself is not a file from the customer. */
  bounce?: boolean;
  /** Test seam: waits between tries. */
  retryDelaysMs?: readonly number[];
  freeBytes?: (dir: string) => number | null;
  now?: () => number;
}

class AttachmentError extends Error {
  constructor(readonly reason: string, readonly status: "rejected" | "failed", readonly size: number | null = null) {
    super(reason);
  }
}

const RETRY_DELAYS_MS: readonly number[] = [500, 1500, 3000];

/** Tries again on a network error, a 429 or a 5xx (Resend limits calls per second): a file that is lost here is lost for the customer. */
async function getWithRetry(fetchImpl: typeof fetch, url: string, init: () => RequestInit, delays: readonly number[] = RETRY_DELAYS_MS): Promise<any> {
  for (let attempt = 0; ; attempt++) {
    try {
      const r: any = await fetchImpl(url, init());
      if (r?.ok) return r;
      if (attempt >= delays.length || !(r?.status === 429 || r?.status >= 500)) throw new AttachmentError("fetch_failed", "failed");
    } catch (e) {
      if (attempt >= delays.length || e instanceof AttachmentError) throw e;
    }
    await new Promise((res) => setTimeout(res, delays[attempt]));
  }
}

/**
 * Fetch, check and store every file on one inbound e-mail. Never throws: a
 * failure is a row with a reason. Returns the listed files in mail order (a
 * signature image is left out).
 */
export async function processInboundAttachments(input: ProcessAttachmentsInput): Promise<ProcessedAttachment[]> {
  const clock = input.now ?? Date.now;
  const deadline = clock() + ATTACHMENTS_TIME_BUDGET_MS;
  const list = listFrom(input.fetched, input.data).filter((a) => {
    if (input.bounce && isBouncePart(a)) return false;
    const size = sizeOf(a);
    return !(isInlineImage(a) && size !== null && size <= SIGNATURE_IMAGE_MAX_BYTES);
  });
  if (list.length === 0) return [];
  const db = getDb();

  const insert = db.prepare(
    `INSERT INTO inbound_email_attachments
       (id, inbound_log_id, crm_message_id, from_email, filename, declared_type, size_bytes, status, reason)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const update = db.prepare(
    `UPDATE inbound_email_attachments
        SET filename = ?, status = ?, reason = ?, size_bytes = ?, kind = ?, content_type = ?, stored_name = ?, sha256 = ?, updated_at = datetime('now')
      WHERE id = ?`,
  );

  // Every file gets its row first. Past the file limit there is one row that says how many more there were.
  const items = list.slice(0, ATTACHMENTS_MAX_FILES_PER_MAIL).map((a) => ({
    a,
    id: `att-${randomUUID()}`,
    filename: cleanFilename(a.filename),
    declared: typeof a.content_type === "string" ? a.content_type.replace(/[^\x20-\x7e]/g, "").slice(0, 120) : null,
  }));
  const extra = list.length - items.length;
  const extraName = `${extra} ${extra === 1 ? "fil" : "filer"} til`;
  db.transaction(() => {
    for (const it of items) {
      insert.run(it.id, input.inboundLogId, input.crmMessageId, input.fromEmail, it.filename, it.declared, sizeOf(it.a), "pending", null);
    }
    if (extra > 0) insert.run(`att-${randomUUID()}`, input.inboundLogId, input.crmMessageId, input.fromEmail, extraName, null, null, "rejected", "too_many");
  })();

  const out: ProcessedAttachment[] = [];
  let mailBytes = 0;
  for (const it of items) {
    let stored: string | null = null;
    try {
      const got = await fetchOne(it.a, it.filename, mailBytes, input, () => deadline - clock());
      if (got === "signature") {
        db.prepare("DELETE FROM inbound_email_attachments WHERE id = ?").run(it.id);
        continue;
      }
      mailBytes += got.content.length;
      const filename = extensionOf(it.filename) ? it.filename : `${it.filename}.${got.kind}`;
      const dir = inboundAttachmentsDir();
      try {
        fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
        const free = (input.freeBytes ?? defaultFreeBytes)(dir);
        if (free !== null && free - got.content.length < ATTACHMENTS_MIN_FREE_BYTES) throw new AttachmentError("no_space", "failed", got.content.length);
        stored = randomBytes(20).toString("hex");
        fs.writeFileSync(path.join(dir, stored), got.content, { mode: 0o600, flag: "wx" });
      } catch (e) {
        throw e instanceof AttachmentError ? e : new AttachmentError("store_failed", "failed", got.content.length);
      }
      update.run(filename, "stored", null, got.content.length, got.kind, got.contentType, stored, createHash("sha256").update(got.content).digest("hex"), it.id);
      out.push({ filename, status: "stored", reason: null, size: got.content.length, contentType: got.contentType, content: got.content });
    } catch (e) {
      if (stored) deleteStoredFiles([stored]);
      const err = e instanceof AttachmentError ? e : new AttachmentError("fetch_failed", "failed");
      const size = err.size ?? sizeOf(it.a);
      try {
        update.run(it.filename, err.status, err.reason, size, null, null, null, null, it.id);
      } catch {
        // the row stays 'pending' = «ikke hentet»
      }
      out.push({ filename: it.filename, status: err.status, reason: err.reason, size, contentType: null, content: null });
    }
  }
  if (extra > 0) out.push({ filename: extraName, status: "rejected", reason: "too_many", size: null, contentType: null, content: null });
  return out;
}

async function fetchOne(
  a: ResendAttachment,
  filename: string,
  mailBytes: number,
  input: ProcessAttachmentsInput,
  timeLeft: () => number,
): Promise<{ kind: AttachmentKind; contentType: string; content: Buffer } | "signature"> {
  const inline = isInlineImage(a);
  const ext = extensionOf(filename);
  const knownWrong = !!ext && !EXT_KIND[ext];
  if (knownWrong && !inline) throw new AttachmentError("wrong_type", "rejected");
  const checkSize = (n: number | null) => {
    if (n === null) return;
    if (n > ATTACHMENT_MAX_BYTES) throw new AttachmentError("too_large", "rejected", n);
    if (mailBytes + n > ATTACHMENTS_MAX_BYTES_PER_MAIL) throw new AttachmentError("mail_too_large", "rejected", n);
  };
  checkSize(sizeOf(a));
  if (typeof a.id !== "string" || !a.id || !input.emailId || !input.resendKey) throw new AttachmentError("fetch_failed", "failed");
  const signal = (factor = 1) => {
    const left = timeLeft();
    if (left <= 0) throw new AttachmentError("timeout", "failed");
    return AbortSignal.timeout(Math.min(input.timeoutMs * factor, left));
  };
  const metaRes = await getWithRetry(
    input.fetchImpl,
    `https://api.resend.com/emails/receiving/${encodeURIComponent(input.emailId)}/attachments/${encodeURIComponent(a.id)}`,
    () => ({ headers: { Authorization: `Bearer ${input.resendKey}` }, signal: signal() }),
    input.retryDelaysMs,
  );
  const meta: any = await metaRes.json();
  const size = sizeOf(meta ?? {});
  if (inline && size !== null && size <= SIGNATURE_IMAGE_MAX_BYTES) return "signature";
  if (knownWrong) throw new AttachmentError("wrong_type", "rejected", size);
  checkSize(size);
  const url = typeof meta?.download_url === "string" ? meta.download_url : "";
  if (!/^https:\/\//i.test(url)) throw new AttachmentError("fetch_failed", "failed");
  // The signed download URL carries its own authorization; our API key is not sent there.
  const fileRes = await getWithRetry(input.fetchImpl, url, () => ({ signal: signal(3) }), input.retryDelaysMs);
  const content = await readCapped(fileRes, ATTACHMENT_MAX_BYTES);
  if (!content) throw new AttachmentError("too_large", "rejected", size);
  if (inline && content.length <= SIGNATURE_IMAGE_MAX_BYTES) return "signature";
  checkSize(content.length);
  const type = detectAttachmentType(content, filename, typeof a.content_type === "string" ? a.content_type : null);
  if (!type.ok) throw new AttachmentError(type.reason, "rejected", content.length);
  return { kind: type.kind, contentType: type.contentType, content };
}

// ─── The Gmail copy ───────────────────────────────────────────────────

/**
 * What the forward carries: the files that fit, and one line per file saying
 * where it is. `linesWithoutFiles` is for the retry copy, which is stored as
 * text in the database and therefore never carries the files themselves.
 */
export function forwardAttachmentPlan(files: readonly ProcessedAttachment[], inCrmThread = true): {
  attachments: Array<{ filename: string; content: Buffer; contentType: string }>;
  lines: string[];
  linesWithoutFiles: string[];
} {
  const attachments: Array<{ filename: string; content: Buffer; contentType: string }> = [];
  const lines: string[] = [];
  const linesWithoutFiles: string[] = [];
  let total = 0;
  for (const f of files) {
    if (f.status !== "stored" || !f.content) {
      const line = `- ${f.filename}: ikke tatt med (${attachmentReasonText(f.reason) ?? "ukjent grunn"})`;
      lines.push(line);
      linesWithoutFiles.push(line);
      continue;
    }
    const inCrm = `- ${f.filename}: ${inCrmThread ? "ligger på tråden i CRM" : "lagret på serveren, men e-posten har ingen tråd i CRM"}`;
    linesWithoutFiles.push(inCrm);
    if (total + f.content.length <= ATTACHMENTS_MAX_FORWARD_BYTES) {
      total += f.content.length;
      attachments.push({ filename: f.filename, content: f.content, contentType: f.contentType ?? "application/octet-stream" });
      lines.push(`- ${f.filename}: vedlagt`);
    } else {
      lines.push(`${inCrm} (for stor til denne kopien)`);
    }
  }
  return { attachments, lines, linesWithoutFiles };
}

/** Names only, for mail whose files are not fetched (pilot inbox). */
export function attachmentNames(fetched: any, data: any): string[] {
  return listFrom(fetched, data).slice(0, ATTACHMENTS_MAX_FILES_PER_MAIL).map((a) => cleanFilename(a.filename));
}

// ─── One-off count: attachments that never arrived (S1 point 7) ───────

export interface LostAttachmentCount {
  since: string;
  /** False when a page failed or the page limit was reached: the numbers are then a minimum. */
  complete: boolean;
  error: string | null;
  scanned: number;
  oldest_at: string | null;
  mails_with_files: number;
  files: number;
  /** Mails whose only files are images inside the text (often a signature). */
  mails_with_inline_images_only: number;
  by_vertical: Record<string, number>;
  /** Threads of known producers, so customer service can ask for the file. Ids only. */
  producer_threads: Array<{ thread_id: string; vertical: string; files: number }>;
}

const LOST_COUNT_MAX_PAGES = 60;

/** Read-only: walks Resend's list of received e-mail back to `since`. Returns counts and thread ids, never addresses or names. */
export async function countLostAttachments(opts: {
  since: string;
  resendKey: string;
  fetchImpl?: typeof fetch;
  pauseMs?: number;
  retryDelaysMs?: readonly number[];
}): Promise<LostAttachmentCount> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const db: Database.Database = getDb();
  const sinceMs = Date.parse(opts.since);
  const out: LostAttachmentCount = {
    since: opts.since, complete: false, error: null, scanned: 0, oldest_at: null, mails_with_files: 0, files: 0,
    mails_with_inline_images_only: 0, by_vertical: {}, producer_threads: [],
  };
  const arrived = db.prepare("SELECT 1 FROM inbound_email_attachments WHERE crm_message_id = ? LIMIT 1");
  const producer = db.prepare(
    `SELECT m.thread_id, t.vertical_id AS vertical FROM crm_messages m
       JOIN crm_threads t ON t.id = m.thread_id JOIN crm_contacts c ON c.id = t.contact_id
      WHERE m.id = ? AND (c.agent_id IS NOT NULL OR c.provider_id IS NOT NULL)`,
  );
  let after: string | null = null;
  for (let page = 0; page < LOST_COUNT_MAX_PAGES; page++) {
    if (page > 0) await new Promise((r) => setTimeout(r, opts.pauseMs ?? 600));
    let body: any;
    try {
      const res: any = await getWithRetry(
        fetchImpl,
        `https://api.resend.com/emails/receiving?limit=100${after ? `&after=${encodeURIComponent(after)}` : ""}`,
        () => ({ headers: { Authorization: `Bearer ${opts.resendKey}` }, signal: AbortSignal.timeout(10_000) }),
        opts.retryDelaysMs,
      );
      body = await res.json();
    } catch {
      out.error = "Resend svarte ikke";
      return out;
    }
    const mails: any[] = Array.isArray(body?.data) ? body.data : [];
    for (const m of mails) {
      const at = Date.parse(String(m?.created_at ?? "").replace(" ", "T"));
      if (Number.isFinite(at) && at < sinceMs) {
        out.complete = true;
        return out;
      }
      out.scanned++;
      if (Number.isFinite(at)) out.oldest_at = new Date(at).toISOString();
      const fromEmail = addressesOf(m?.from)[0] ?? "";
      const kind = classifyAutomated({ subject: m?.subject ?? null, fromEmail, headers: readInboundHeaders(m) }).kind;
      if (kind === "report") continue;
      const list = listFrom(m, null).filter((a) => !(kind === "bounce" && isBouncePart(a)));
      if (list.length === 0 || arrived.get(`rsnd-${m.id}`)) continue;
      const files = list.filter((a) => !isInlineImage(a)).length;
      if (files === 0) {
        out.mails_with_inline_images_only++;
        continue;
      }
      out.mails_with_files++;
      out.files += files;
      const vertical = deriveInboundVertical([...addressesOf(m?.to), ...addressesOf(m?.cc)]).vertical ?? "ukjent";
      out.by_vertical[vertical] = (out.by_vertical[vertical] ?? 0) + 1;
      const p = producer.get(`rsnd-${m.id}`) as { thread_id: string; vertical: string } | undefined;
      if (p) out.producer_threads.push({ thread_id: p.thread_id, vertical: p.vertical, files });
    }
    const last = mails[mails.length - 1]?.id;
    if (!body?.has_more || typeof last !== "string") {
      out.complete = true;
      return out;
    }
    after = last;
  }
  out.error = "sidegrensen er nådd";
  return out;
}
