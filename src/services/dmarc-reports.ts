// ─── DMARC aggregate reports: read and stored ─────────────────────────────
// dev-request 2026-11-26-innsyn-i-levering-dmarc-leveringsstatus-og-kontrollkopier,
// point 1 («DMARC-rapportene leses», AK1 + AK2).
//
// The domains' DMARC records (rua=) send aggregate reports to our platform
// addresses. cs-inbound already classifies those mails as kind "report"; this
// module reads the report attachment of such a mail and stores, per report:
// submitter (reporter org), report_id, policy domain, period, message count and
// how many passed / failed DKIM and SPF WITH ALIGNMENT (row/policy_evaluated,
// weighted by row/count), plus DMARC pass (dkim OR spf aligned) / fail — the
// numbers point 2's daily alert line needs.
//
// The attachment comes from an unknown sender, so it is treated as data only:
//   • compressed ≤ 5 MB, decompressed ≤ 20 MB (zlib maxOutputLength — a gzip
//     or zip bomb stops at the cap, nothing is buffered past it);
//   • only gzip, or zip with ONE .xml entry (the first; everything else in the
//     archive is ignored); nothing is ever written to disk;
//   • the XML is read by a small streaming reader below: no DTD, no entity
//     declarations, no external anything — a <!DOCTYPE …> / <!ENTITY …> makes
//     the report rejected; only the five predefined entities and numeric
//     character references are decoded;
//   • only rettfrabonden.com and opplevagent.no (and their subdomains) are
//     stored; any other policy domain is ignored;
//   • no e-mail address is stored: report_metadata/email and
//     extra_contact_info are never read, and a reporter org written as an
//     address keeps only its domain part.
// Idempotent: UNIQUE(reporter_org, report_id) — the same report twice is one row.
//
// Per record (dev-request 2026-11-29-resend-hendelsespuls-og-dmarc-kilde-per-rad,
// point 5): each <record> is also stored as one row in dmarc_aggregate_report_rows
// (source IP, count, header_from / envelope_from, DKIM domain + selector + result,
// SPF domain + result, policy_evaluated), in the same transaction as the summary
// row, so «which server failed» can be answered. Every value is validated (IP via
// net.isIP, domains/selectors/results by a strict pattern) and stored as NULL when
// it does not fit. At most DMARC_MAX_ROWS_PER_REPORT rows are kept per report.

import zlib from "zlib";
import net from "net";
import { getDb } from "../database/init";

export const DMARC_MAX_COMPRESSED_BYTES = 5 * 1024 * 1024;
export const DMARC_MAX_DECOMPRESSED_BYTES = 20 * 1024 * 1024;
/** Attachments read per mail (a report mail carries one). */
export const DMARC_MAX_ATTACHMENTS_PER_MAIL = 3;
const ZIP_MAX_ENTRIES_SCANNED = 64;
const XML_MAX_DEPTH = 32;
const XML_MAX_ELEMENTS = 2_000_000;
const XML_MAX_TEXT = 1024;
const MAX_ROW_COUNT = 1_000_000_000;
/**
 * Per-record rows kept per report. The summary sums still count every record;
 * only the stored detail rows stop here, so one huge (or forged) report cannot
 * fill the database. Real reports for our volume have a handful of records.
 */
export const DMARC_MAX_ROWS_PER_REPORT = 500;
/** auth_results/dkim entries looked at per record. */
const MAX_DKIM_ENTRIES_PER_RECORD = 10;

export const DMARC_DOMAINS: readonly string[] = ["rettfrabonden.com", "opplevagent.no"];

/** The platform domain a policy domain belongs to (itself or a subdomain), else null. */
export function dmarcPlatformDomain(domain: string): string | null {
  const d = domain.trim().toLowerCase().replace(/\.$/, "");
  for (const root of DMARC_DOMAINS) {
    if (d === root || d.endsWith("." + root)) return root;
  }
  return null;
}

// ─── Decompression ────────────────────────────────────────────────────────

export type DecodeResult = { ok: true; xml: string; container: "gzip" | "zip" } | { ok: false; reason: string };

function isGzip(b: Buffer): boolean {
  return b.length >= 3 && b[0] === 0x1f && b[1] === 0x8b && b[2] === 0x08;
}
function isZip(b: Buffer): boolean {
  return b.length >= 4 && b.readUInt32LE(0) === 0x04034b50;
}

let CRC_TABLE: Uint32Array | null = null;
function crc32(buf: Buffer): number {
  if (!CRC_TABLE) {
    CRC_TABLE = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      CRC_TABLE[n] = c >>> 0;
    }
  }
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** The first .xml entry of a zip archive, decompressed in memory, or a reason. */
function readZipXmlEntry(b: Buffer): { ok: true; data: Buffer } | { ok: false; reason: string } {
  // End of central directory: 22 bytes + an optional comment of ≤ 65535.
  const minPos = Math.max(0, b.length - 22 - 0xffff);
  let eocd = -1;
  for (let p = b.length - 22; p >= minPos; p--) {
    if (b.readUInt32LE(p) === 0x06054b50) { eocd = p; break; }
  }
  if (eocd < 0) return { ok: false, reason: "zip: no end of central directory" };
  const entries = b.readUInt16LE(eocd + 10);
  const cdOffset = b.readUInt32LE(eocd + 16);
  if (entries === 0xffff || cdOffset === 0xffffffff) return { ok: false, reason: "zip: zip64 not supported" };
  let p = cdOffset;
  for (let i = 0; i < Math.min(entries, ZIP_MAX_ENTRIES_SCANNED); i++) {
    if (p + 46 > b.length || b.readUInt32LE(p) !== 0x02014b50) return { ok: false, reason: "zip: bad central directory" };
    const flags = b.readUInt16LE(p + 8);
    const method = b.readUInt16LE(p + 10);
    const crc = b.readUInt32LE(p + 16);
    const compSize = b.readUInt32LE(p + 20);
    const size = b.readUInt32LE(p + 24);
    const nameLen = b.readUInt16LE(p + 28);
    const extraLen = b.readUInt16LE(p + 30);
    const commentLen = b.readUInt16LE(p + 32);
    const localOffset = b.readUInt32LE(p + 42);
    if (p + 46 + nameLen > b.length) return { ok: false, reason: "zip: bad central directory" };
    const name = b.subarray(p + 46, p + 46 + nameLen).toString("latin1");
    p += 46 + nameLen + extraLen + commentLen;
    if (!/\.xml$/i.test(name)) continue; // everything but the report is ignored

    if (flags & 0x1) return { ok: false, reason: "zip: encrypted entry" };
    if (method !== 0 && method !== 8) return { ok: false, reason: `zip: unsupported method ${method}` };
    if (size > DMARC_MAX_DECOMPRESSED_BYTES) return { ok: false, reason: "zip: entry too large" };
    if (localOffset + 30 > b.length || b.readUInt32LE(localOffset) !== 0x04034b50) return { ok: false, reason: "zip: bad local header" };
    const start = localOffset + 30 + b.readUInt16LE(localOffset + 26) + b.readUInt16LE(localOffset + 28);
    if (start + compSize > b.length) return { ok: false, reason: "zip: truncated entry" };
    const raw = b.subarray(start, start + compSize);
    let data: Buffer;
    try {
      data = method === 0 ? Buffer.from(raw) : zlib.inflateRawSync(raw, { maxOutputLength: DMARC_MAX_DECOMPRESSED_BYTES });
    } catch {
      return { ok: false, reason: "zip: inflate failed or over the size cap" };
    }
    if (data.length !== size || crc32(data) !== crc) return { ok: false, reason: "zip: size/crc mismatch" };
    return { ok: true, data };
  }
  return { ok: false, reason: "zip: no .xml entry" };
}

/** gzip or zip bytes → the report XML text (caps enforced), or a reason. */
export function decodeReportAttachment(content: Buffer): DecodeResult {
  if (content.length > DMARC_MAX_COMPRESSED_BYTES) return { ok: false, reason: "attachment over the compressed size cap" };
  let data: Buffer;
  let container: "gzip" | "zip";
  if (isGzip(content)) {
    container = "gzip";
    try {
      data = zlib.gunzipSync(content, { maxOutputLength: DMARC_MAX_DECOMPRESSED_BYTES });
    } catch {
      return { ok: false, reason: "gzip: invalid or over the decompressed size cap" };
    }
  } else if (isZip(content)) {
    container = "zip";
    const z = readZipXmlEntry(content);
    if (!z.ok) return z;
    data = z.data;
  } else {
    return { ok: false, reason: "not gzip or zip" };
  }
  let xml = data.toString("utf8");
  if (xml.charCodeAt(0) === 0xfeff) xml = xml.slice(1);
  return { ok: true, xml, container };
}

// ─── XML (streaming, no DTD) ──────────────────────────────────────────────

const PREDEFINED: Record<string, string> = { lt: "<", gt: ">", amp: "&", quot: '"', apos: "'" };

function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-fA-F]{1,6}|#[0-9]{1,7}|[A-Za-z]{2,4});/g, (_m, e: string) => {
    if (e[0] === "#") {
      const cp = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      if (!Number.isFinite(cp) || cp > 0x10ffff) throw new Error("xml: bad character reference");
      return String.fromCodePoint(cp);
    }
    const v = PREDEFINED[e];
    if (v === undefined) throw new Error("xml: undeclared entity");
    return v;
  });
}

/**
 * A minimal, non-validating streaming reader: calls onOpen(path) for each
 * element and onClose(path, text) with the element's own direct text. Throws
 * on DOCTYPE/ENTITY/any other markup declaration, mismatched tags, or limits.
 */
export function walkXml(
  xml: string,
  onOpen: (path: string) => void,
  onClose: (path: string, text: string) => void,
): void {
  const stack: string[] = [];
  let text = "";
  let elements = 0;
  let sawRoot = false;
  let i = 0;
  const n = xml.length;
  const appendText = (t: string) => {
    if (!stack.length) {
      if (t.trim()) throw new Error("xml: text outside the root element");
      return;
    }
    if (text.length < XML_MAX_TEXT) text += t.slice(0, XML_MAX_TEXT - text.length);
  };
  while (i < n) {
    const lt = xml.indexOf("<", i);
    if (lt < 0) { appendText(xml.slice(i)); break; }
    if (lt > i) appendText(decodeEntities(xml.slice(i, lt)));
    if (xml.startsWith("<?", lt)) {
      const e = xml.indexOf("?>", lt + 2);
      if (e < 0) throw new Error("xml: unterminated processing instruction");
      i = e + 2;
    } else if (xml.startsWith("<!--", lt)) {
      const e = xml.indexOf("-->", lt + 4);
      if (e < 0) throw new Error("xml: unterminated comment");
      i = e + 3;
    } else if (xml.startsWith("<![CDATA[", lt)) {
      const e = xml.indexOf("]]>", lt + 9);
      if (e < 0) throw new Error("xml: unterminated CDATA");
      appendText(xml.slice(lt + 9, e));
      i = e + 3;
    } else if (xml.startsWith("<!", lt)) {
      throw new Error("xml: markup declarations (DOCTYPE/ENTITY) are not accepted");
    } else if (xml.startsWith("</", lt)) {
      const e = xml.indexOf(">", lt + 2);
      if (e < 0) throw new Error("xml: unterminated end tag");
      const name = localName(xml.slice(lt + 2, e).trim());
      if (!stack.length || stack[stack.length - 1] !== name) throw new Error("xml: mismatched end tag");
      onClose(stack.join("/"), text);
      stack.pop();
      text = "";
      i = e + 1;
    } else {
      // Start tag; attributes are skipped, quotes respected.
      let j = lt + 1;
      let quote = "";
      while (j < n) {
        const c = xml[j];
        if (quote) { if (c === quote) quote = ""; }
        else if (c === '"' || c === "'") quote = c;
        else if (c === ">") break;
        j++;
      }
      if (j >= n) throw new Error("xml: unterminated start tag");
      const inner = xml.slice(lt + 1, j);
      const selfClosing = inner.endsWith("/");
      const m = /^[^\s/>]+/.exec(inner);
      if (!m) throw new Error("xml: bad start tag");
      const name = localName(m[0]);
      if (!stack.length) {
        if (sawRoot) throw new Error("xml: more than one root element");
        sawRoot = true;
      }
      if (++elements > XML_MAX_ELEMENTS) throw new Error("xml: too many elements");
      stack.push(name);
      if (stack.length > XML_MAX_DEPTH) throw new Error("xml: too deep");
      text = "";
      onOpen(stack.join("/"));
      if (selfClosing) {
        onClose(stack.join("/"), "");
        stack.pop();
      }
      i = j + 1;
    }
  }
  if (stack.length) throw new Error("xml: unclosed elements");
  if (!sawRoot) throw new Error("xml: no root element");
}

function localName(qname: string): string {
  const c = qname.lastIndexOf(":");
  return (c >= 0 ? qname.slice(c + 1) : qname).toLowerCase();
}

// ─── Report ───────────────────────────────────────────────────────────────

export interface DmarcReportSummary {
  reporterOrg: string;
  reportId: string;
  policyDomain: string;
  dateBegin: number; // unix seconds
  dateEnd: number;
  recordCount: number;
  messageCount: number;
  dkimAlignedPass: number;
  dkimAlignedFail: number;
  spfAlignedPass: number;
  spfAlignedFail: number;
  dmarcPass: number;
  dmarcFail: number;
  /** One per <record>, at most DMARC_MAX_ROWS_PER_REPORT (the sums above count all records). */
  rows: DmarcReportRow[];
}

/** One <record> of a report. Values that do not validate are null. */
export interface DmarcReportRow {
  sourceIp: string | null;
  count: number;
  headerFrom: string | null;
  envelopeFrom: string | null;
  dkimDomain: string | null;
  dkimSelector: string | null;
  dkimResult: string | null;
  /** The first auth_results/spf entry of the record. */
  spfDomain: string | null;
  spfResult: string | null;
  disposition: string | null;
  policyDkim: string | null;
  policySpf: string | null;
  /** policy_evaluated dkim OR spf is «pass» — the same rule as dmarcPass/dmarcFail. */
  dmarcPass: boolean;
}

const cleanIp = (t: string): string | null => (net.isIP(t) ? t.toLowerCase() : null);
const cleanDomain = (t: string): string | null => {
  const d = t.toLowerCase().replace(/\.$/, "");
  return /^[a-z0-9_.-]{1,253}$/.test(d) ? d : null;
};
const cleanSelector = (t: string): string | null => (/^[A-Za-z0-9_.-]{1,128}$/.test(t) ? t : null);
const cleanWord = (t: string): string | null => {
  const w = t.toLowerCase();
  return /^[a-z]{1,20}$/.test(w) ? w : null;
};
/** a is b, or a subdomain of b, or the other way round (relaxed-alignment approximation). */
const relatedDomains = (a: string | null, b: string | null): boolean =>
  !!a && !!b && (a === b || a.endsWith("." + b) || b.endsWith("." + a));

/**
 * The one DKIM result stored for a record that has several auth_results/dkim
 * entries: the first passing entry whose domain is header_from (or a sub/parent
 * domain of it) — the signature that can make DMARC pass — else the first
 * passing entry, else the first entry. Kept simple on purpose: one DKIM
 * signature per row is what «which server/signature failed» needs.
 */
function pickDkim(
  entries: Array<{ domain: string | null; selector: string | null; result: string | null }>,
  headerFrom: string | null,
): { domain: string | null; selector: string | null; result: string | null } | null {
  return (
    entries.find((e) => e.result === "pass" && relatedDomains(e.domain, headerFrom)) ??
    entries.find((e) => e.result === "pass") ??
    entries[0] ??
    null
  );
}

/** A reporter org name without any mailbox: «x@y.com» → «y.com». */
export function sanitizeReporterOrg(s: string): string {
  let t = s.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
  if (t.includes("@")) t = t.split("@").filter(Boolean).pop() ?? "";
  t = t.replace(/@/g, "").replace(/^[<>"'\s]+|[<>"'\s]+$/g, "");
  return t.slice(0, 200);
}

/** The XML of one DMARC aggregate report → its sums, or a reason. Never throws. */
export function parseDmarcAggregateXml(xml: string): { ok: true; report: DmarcReportSummary } | { ok: false; reason: string } {
  let org = "";
  let reportId = "";
  let domain = "";
  let begin = "";
  let end = "";
  let root = "";
  let records = 0;
  let total = 0, dkimPass = 0, dkimFail = 0, spfPass = 0, spfFail = 0, dmarcPass = 0, dmarcFail = 0;
  const rows: DmarcReportRow[] = [];
  type Cur = {
    count: number | null; dkim: string; spf: string; disposition: string;
    sourceIp: string; headerFrom: string; envelopeFrom: string;
    dkims: Array<{ domain: string | null; selector: string | null; result: string | null }>;
    dkimSeen: number; spfDomain: string; spfResult: string; spfSeen: number;
  };
  let cur: Cur | null = null;
  try {
    walkXml(
      xml,
      (path) => {
        if (!root) root = path;
        if (path === "feedback/record") {
          cur = {
            count: null, dkim: "", spf: "", disposition: "", sourceIp: "", headerFrom: "", envelopeFrom: "",
            dkims: [], dkimSeen: 0, spfDomain: "", spfResult: "", spfSeen: 0,
          };
        } else if (cur) {
          const c: Cur = cur;
          if (path === "feedback/record/auth_results/dkim") {
            c.dkimSeen++;
            if (c.dkimSeen <= MAX_DKIM_ENTRIES_PER_RECORD) c.dkims.push({ domain: null, selector: null, result: null });
          } else if (path === "feedback/record/auth_results/spf") {
            c.spfSeen++;
          }
        }
      },
      (path, raw) => {
        const t = raw.trim();
        switch (path) {
          case "feedback/report_metadata/org_name": org = t; break;
          case "feedback/report_metadata/report_id": reportId = t; break;
          case "feedback/report_metadata/date_range/begin": begin = t; break;
          case "feedback/report_metadata/date_range/end": end = t; break;
          case "feedback/policy_published/domain": domain = t; break;
          case "feedback/record/row/count":
            if (cur) {
              if (!/^\d{1,10}$/.test(t)) throw new Error("bad row count");
              cur.count = Number(t);
            }
            break;
          case "feedback/record/row/policy_evaluated/dkim": if (cur) cur.dkim = t.toLowerCase(); break;
          case "feedback/record/row/policy_evaluated/spf": if (cur) cur.spf = t.toLowerCase(); break;
          case "feedback/record/row/policy_evaluated/disposition": if (cur) cur.disposition = t; break;
          case "feedback/record/row/source_ip": if (cur) cur.sourceIp = t; break;
          case "feedback/record/identifiers/header_from": if (cur) cur.headerFrom = t; break;
          case "feedback/record/identifiers/envelope_from": if (cur) cur.envelopeFrom = t; break;
          case "feedback/record/auth_results/dkim/domain":
          case "feedback/record/auth_results/dkim/selector":
          case "feedback/record/auth_results/dkim/result": {
            // Into the entry opened last; entries past the per-record cap are ignored.
            const c: Cur | null = cur;
            const open = c && c.dkimSeen > 0 && c.dkimSeen <= MAX_DKIM_ENTRIES_PER_RECORD ? c.dkims[c.dkimSeen - 1] : null;
            if (open) {
              if (path.endsWith("/domain")) open.domain = cleanDomain(t);
              else if (path.endsWith("/selector")) open.selector = cleanSelector(t);
              else open.result = cleanWord(t);
            }
            break;
          }
          case "feedback/record/auth_results/spf/domain": if (cur && cur.spfSeen === 1) cur.spfDomain = t; break;
          case "feedback/record/auth_results/spf/result": if (cur && cur.spfSeen === 1) cur.spfResult = t; break;
          case "feedback/record": {
            const r = cur;
            cur = null;
            if (!r || r.count === null) throw new Error("record without row/count");
            const c = r.count;
            if (c > MAX_ROW_COUNT) throw new Error("row count out of range");
            records++;
            total += c;
            const dk = r.dkim === "pass";
            const sp = r.spf === "pass";
            if (dk) dkimPass += c; else dkimFail += c;
            if (sp) spfPass += c; else spfFail += c;
            if (dk || sp) dmarcPass += c; else dmarcFail += c;
            if (rows.length < DMARC_MAX_ROWS_PER_REPORT) {
              const headerFrom = cleanDomain(r.headerFrom);
              const dkim = pickDkim(r.dkims, headerFrom);
              rows.push({
                sourceIp: cleanIp(r.sourceIp),
                count: c,
                headerFrom,
                envelopeFrom: cleanDomain(r.envelopeFrom),
                dkimDomain: dkim?.domain ?? null,
                dkimSelector: dkim?.selector ?? null,
                dkimResult: dkim?.result ?? null,
                spfDomain: cleanDomain(r.spfDomain),
                spfResult: cleanWord(r.spfResult),
                disposition: cleanWord(r.disposition),
                policyDkim: cleanWord(r.dkim),
                policySpf: cleanWord(r.spf),
                dmarcPass: dk || sp,
              });
            }
            break;
          }
        }
      },
    );
  } catch (e: any) {
    return { ok: false, reason: String(e?.message ?? e).slice(0, 200) };
  }
  if (root !== "feedback") return { ok: false, reason: "not a DMARC aggregate report (root is not <feedback>)" };
  const reporterOrg = sanitizeReporterOrg(org);
  if (!reporterOrg) return { ok: false, reason: "missing org_name" };
  if (!reportId || reportId.length > 255) return { ok: false, reason: "missing or oversized report_id" };
  const d = domain.toLowerCase().replace(/\.$/, "");
  if (!/^[a-z0-9.-]{1,253}$/.test(d)) return { ok: false, reason: "missing or invalid policy domain" };
  if (!/^\d{1,12}$/.test(begin) || !/^\d{1,12}$/.test(end)) return { ok: false, reason: "missing or invalid date_range" };
  const b = Number(begin);
  const en = Number(end);
  if (en < b) return { ok: false, reason: "date_range end before begin" };
  return {
    ok: true,
    report: {
      reporterOrg, reportId, policyDomain: d, dateBegin: b, dateEnd: en,
      recordCount: records, messageCount: total,
      dkimAlignedPass: dkimPass, dkimAlignedFail: dkimFail,
      spfAlignedPass: spfPass, spfAlignedFail: spfFail,
      dmarcPass, dmarcFail,
      rows,
    },
  };
}

export type IngestStatus = "stored" | "duplicate" | "ignored_domain" | "rejected";

/** One attachment's bytes → stored report (or why not). Never throws on bad input. */
export function ingestDmarcReportAttachment(input: { content: Buffer; inboundLogId?: string | null }): {
  status: IngestStatus;
  reason?: string;
  reportId?: string;
} {
  const dec = decodeReportAttachment(input.content);
  if (!dec.ok) return { status: "rejected", reason: dec.reason };
  const parsed = parseDmarcAggregateXml(dec.xml);
  if (!parsed.ok) return { status: "rejected", reason: parsed.reason };
  const r = parsed.report;
  if (!dmarcPlatformDomain(r.policyDomain)) return { status: "ignored_domain", reason: "policy domain is not one of ours" };
  const iso = (s: number) => new Date(s * 1000).toISOString();
  const db = getDb();
  // Summary row + its per-record rows in one transaction. A duplicate report
  // (UNIQUE(reporter_org, report_id) → INSERT OR IGNORE changes 0) adds no rows.
  const store = db.transaction((): boolean => {
    const res = db
      .prepare(
        `INSERT OR IGNORE INTO dmarc_aggregate_reports
           (reporter_org, report_id, policy_domain, date_begin, date_end, report_date,
            record_count, message_count, dkim_aligned_pass, dkim_aligned_fail,
            spf_aligned_pass, spf_aligned_fail, dmarc_pass, dmarc_fail, container, inbound_log_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        r.reporterOrg, r.reportId, r.policyDomain, iso(r.dateBegin), iso(r.dateEnd), iso(r.dateBegin).slice(0, 10),
        r.recordCount, r.messageCount, r.dkimAlignedPass, r.dkimAlignedFail,
        r.spfAlignedPass, r.spfAlignedFail, r.dmarcPass, r.dmarcFail, dec.container, input.inboundLogId ?? null,
      );
    if (res.changes !== 1) return false;
    const reportRef = Number(res.lastInsertRowid);
    const insRow = db.prepare(
      `INSERT INTO dmarc_aggregate_report_rows
         (report_ref, source_ip, count, header_from, envelope_from, dkim_domain, dkim_selector, dkim_result,
          spf_domain, spf_result, disposition, policy_dkim, policy_spf, dmarc_pass)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const row of r.rows.slice(0, DMARC_MAX_ROWS_PER_REPORT)) {
      insRow.run(
        reportRef, row.sourceIp, row.count, row.headerFrom, row.envelopeFrom, row.dkimDomain, row.dkimSelector,
        row.dkimResult, row.spfDomain, row.spfResult, row.disposition, row.policyDkim, row.policySpf, row.dmarcPass ? 1 : 0,
      );
    }
    return true;
  });
  const stored = store();
  return { status: stored ? "stored" : "duplicate", reportId: r.reportId };
}

// ─── From the inbound mail (Resend) ───────────────────────────────────────

interface AttachmentMeta {
  id?: unknown;
  filename?: unknown;
  content_type?: unknown;
  size?: unknown;
  content?: unknown;
}

function looksLikeReportFile(a: AttachmentMeta): boolean {
  const f = typeof a.filename === "string" ? a.filename.toLowerCase() : "";
  const ct = typeof a.content_type === "string" ? a.content_type.toLowerCase() : "";
  return /\.(gz|zip)$/.test(f) || /(gzip|zip)/.test(ct);
}

/** The response body, or null when it is over `max` bytes. */
export async function readCapped(res: any, max: number): Promise<Buffer | null> {
  const len = Number(res?.headers?.get?.("content-length"));
  if (Number.isFinite(len) && len > max) return null;
  const body = res?.body;
  if (body && typeof body.getReader === "function") {
    const reader = body.getReader();
    const chunks: Buffer[] = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > max) { try { await reader.cancel(); } catch { /* ignore */ } return null; }
      chunks.push(Buffer.from(value));
    }
    return Buffer.concat(chunks);
  }
  const ab: ArrayBuffer = await res.arrayBuffer();
  if (ab.byteLength > max) return null;
  return Buffer.from(ab);
}

/**
 * For an inbound mail classified as a machine report: read its gzip/zip
 * attachment(s) and store any DMARC aggregate report found. The attachment
 * list comes from the received e-mail Resend returned (or the webhook data);
 * the bytes from Resend's received-attachment endpoint (download_url), with
 * the same RESEND_API_KEY the webhook already uses for the body. Never throws.
 */
export async function ingestDmarcAttachmentsFromInbound(opts: {
  emailId: string | null;
  data: any;
  fetched: any;
  inboundLogId: string | null;
  resendKey: string | undefined;
  fetchImpl: typeof fetch;
  timeoutMs: number;
}): Promise<Array<{ filename: string; status: IngestStatus; reason?: string }>> {
  const out: Array<{ filename: string; status: IngestStatus; reason?: string }> = [];
  const list: AttachmentMeta[] = Array.isArray(opts.fetched?.attachments)
    ? opts.fetched.attachments
    : Array.isArray(opts.data?.attachments)
      ? opts.data.attachments
      : [];
  const candidates = list.filter((a) => a && typeof a === "object" && looksLikeReportFile(a)).slice(0, DMARC_MAX_ATTACHMENTS_PER_MAIL);
  for (const a of candidates) {
    const filename = typeof a.filename === "string" ? a.filename.replace(/[\u0000-\u001f\u007f]+/g, " ").slice(0, 200) : "(uten navn)";
    try {
      if (typeof a.size === "number" && a.size > DMARC_MAX_COMPRESSED_BYTES) {
        out.push({ filename, status: "rejected", reason: "attachment over the compressed size cap" });
        continue;
      }
      let content: Buffer | null = null;
      if (typeof a.content === "string" && a.content) {
        if (a.content.length > Math.ceil(DMARC_MAX_COMPRESSED_BYTES / 3) * 4 + 4) {
          out.push({ filename, status: "rejected", reason: "attachment over the compressed size cap" });
          continue;
        }
        content = Buffer.from(a.content, "base64");
      } else if (typeof a.id === "string" && a.id && opts.emailId && opts.resendKey) {
        const metaRes: any = await opts.fetchImpl(
          `https://api.resend.com/emails/receiving/${encodeURIComponent(opts.emailId)}/attachments/${encodeURIComponent(a.id)}`,
          { headers: { Authorization: `Bearer ${opts.resendKey}` }, signal: AbortSignal.timeout(opts.timeoutMs) },
        );
        if (!metaRes?.ok) {
          out.push({ filename, status: "rejected", reason: `attachment lookup failed (${metaRes?.status ?? "?"})` });
          continue;
        }
        const meta: any = await metaRes.json();
        const url = typeof meta?.download_url === "string" ? meta.download_url : "";
        if (!/^https:\/\//i.test(url)) {
          out.push({ filename, status: "rejected", reason: "no https download_url" });
          continue;
        }
        if (typeof meta?.size === "number" && meta.size > DMARC_MAX_COMPRESSED_BYTES) {
          out.push({ filename, status: "rejected", reason: "attachment over the compressed size cap" });
          continue;
        }
        // The signed download URL carries its own authorization; our API key is not sent there.
        const fileRes: any = await opts.fetchImpl(url, { signal: AbortSignal.timeout(opts.timeoutMs) });
        if (!fileRes?.ok) {
          out.push({ filename, status: "rejected", reason: `attachment download failed (${fileRes?.status ?? "?"})` });
          continue;
        }
        content = await readCapped(fileRes, DMARC_MAX_COMPRESSED_BYTES);
        if (!content) {
          out.push({ filename, status: "rejected", reason: "attachment over the compressed size cap" });
          continue;
        }
      } else {
        out.push({ filename, status: "rejected", reason: "attachment content not available" });
        continue;
      }
      const r = ingestDmarcReportAttachment({ content, inboundLogId: opts.inboundLogId });
      out.push({ filename, status: r.status, reason: r.reason });
    } catch (e: any) {
      out.push({ filename, status: "rejected", reason: String(e?.message ?? e).slice(0, 200) });
    }
  }
  return out;
}

// ─── Admin summary ────────────────────────────────────────────────────────

export interface DmarcSums {
  reports: number;
  messages: number;
  dkim_aligned_pass: number;
  dkim_aligned_fail: number;
  spf_aligned_pass: number;
  spf_aligned_fail: number;
  dmarc_pass: number;
  dmarc_fail: number;
}

const SUM_SQL = `COUNT(*) AS reports,
  COALESCE(SUM(message_count),0) AS messages,
  COALESCE(SUM(dkim_aligned_pass),0) AS dkim_aligned_pass,
  COALESCE(SUM(dkim_aligned_fail),0) AS dkim_aligned_fail,
  COALESCE(SUM(spf_aligned_pass),0) AS spf_aligned_pass,
  COALESCE(SUM(spf_aligned_fail),0) AS spf_aligned_fail,
  COALESCE(SUM(dmarc_pass),0) AS dmarc_pass,
  COALESCE(SUM(dmarc_fail),0) AS dmarc_fail`;

// The platform domain (a subdomain counts under its root) as SQL.
const DOMAIN_SQL = `CASE
  WHEN policy_domain = 'opplevagent.no' OR policy_domain LIKE '%.opplevagent.no' THEN 'opplevagent.no'
  ELSE 'rettfrabonden.com' END`;

const noAt = (s: string) => s.replace(/@/g, "");
const noAtOrNull = (s: string | null) => (s == null ? null : noAt(s));

/** Sources named in by_source (dev-request 2026-11-29-…-dmarc-kilde-per-rad, point 6). */
export const DMARC_BY_SOURCE_MAX = 20;

/** Messages that did NOT pass DMARC, per sending source. */
export interface DmarcFailingSource {
  source_ip: string | null;
  dkim_domain: string | null;
  header_from: string | null;
  count: number;
}

/**
 * Sums per day (UTC date of the report period's start) and per submitter, per
 * platform domain, plus by_source: per-record rows that did not pass DMARC in
 * the window, per (source_ip, dkim_domain, header_from), most messages first,
 * at most DMARC_BY_SOURCE_MAX. Reports stored before per-record rows existed
 * contribute nothing to by_source. No addresses.
 */
export function summarizeDmarcReports(days: number, now: Date = new Date()): {
  days: number;
  since: string;
  totals: DmarcSums;
  by_day: Array<{ date: string; domain: string } & DmarcSums>;
  by_reporter: Array<{ reporter: string; domain: string } & DmarcSums>;
  by_source: DmarcFailingSource[];
} {
  const since = new Date(now.getTime() - (days - 1) * 86_400_000).toISOString().slice(0, 10);
  const db = getDb();
  const totals = db.prepare(`SELECT ${SUM_SQL} FROM dmarc_aggregate_reports WHERE report_date >= ?`).get(since) as DmarcSums;
  const byDay = db
    .prepare(
      `SELECT report_date AS date, ${DOMAIN_SQL} AS domain, ${SUM_SQL}
         FROM dmarc_aggregate_reports WHERE report_date >= ?
        GROUP BY report_date, domain ORDER BY report_date DESC, domain`,
    )
    .all(since) as Array<{ date: string; domain: string } & DmarcSums>;
  const byReporter = db
    .prepare(
      `SELECT reporter_org AS reporter, ${DOMAIN_SQL} AS domain, ${SUM_SQL}
         FROM dmarc_aggregate_reports WHERE report_date >= ?
        GROUP BY reporter_org, domain ORDER BY messages DESC, reporter_org, domain`,
    )
    .all(since) as Array<{ reporter: string; domain: string } & DmarcSums>;
  const bySource = db
    .prepare(
      `SELECT rr.source_ip AS source_ip, rr.dkim_domain AS dkim_domain, rr.header_from AS header_from,
              COALESCE(SUM(rr.count),0) AS messages
         FROM dmarc_aggregate_report_rows rr
         JOIN dmarc_aggregate_reports r ON r.id = rr.report_ref
        WHERE r.report_date >= ? AND rr.dmarc_pass = 0
        GROUP BY rr.source_ip, rr.dkim_domain, rr.header_from
        ORDER BY messages DESC, rr.source_ip, rr.dkim_domain, rr.header_from
        LIMIT ?`,
    )
    .all(since, DMARC_BY_SOURCE_MAX) as Array<{ source_ip: string | null; dkim_domain: string | null; header_from: string | null; messages: number }>;
  return {
    days,
    since,
    totals,
    by_day: byDay,
    by_reporter: byReporter.map((r) => ({ ...r, reporter: noAt(r.reporter) })),
    by_source: bySource.map((r) => ({
      source_ip: noAtOrNull(r.source_ip),
      dkim_domain: noAtOrNull(r.dkim_domain),
      header_from: noAtOrNull(r.header_from),
      count: Number(r.messages || 0),
    })),
  };
}

// ─── Daily digest line (point 2: «Varsel ved feil») ───────────────────────
//
// The CS daily digest (cs-watchdog.ts buildDailyDigest) gets ONE line when
// messages from our own sendings failed DMARC in the last 24 h, per submitter.
//
// Window column: received_at (when WE stored the report), not date_begin/
// date_end. A report covers the reporter's previous day and arrives hours to
// a day after that period ends, so a window on the period would make the
// 07:00 digest miss most reports (their period ended > 24 h before they
// arrive) or count one twice on consecutive days. received_at gives each
// report exactly one digest: the first one after it came in. It is SQLite
// datetime('now') UTC («YYYY-MM-DD HH:MM:SS»), compared via julianday.
//
// Reviewer N5 (#1682): anyone can mail an aggregate report, so the numbers
// are «as reported», never verified. The submitter name is attacker-controlled
// text: it is sanitized again for display (no control/line-separator/bidi
// characters, ≤ 60 chars) and at most DMARC_DIGEST_MAX_REPORTERS are named,
// so a forged report cannot add lines to the digest or flood it.

export const DMARC_DIGEST_MAX_REPORTERS = 5;
export const DMARC_DIGEST_REPORTER_MAX_CHARS = 60;

/** A submitter name safe for one line of the digest. */
export function digestReporterName(s: string): string {
  let t = sanitizeReporterOrg(String(s ?? ""))
    // C1 controls, line/paragraph separators, bidi overrides/isolates, zero-width chars.
    .replace(/[\u0080-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069\u200b-\u200f\ufeff]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  const chars = Array.from(t);
  if (chars.length > DMARC_DIGEST_REPORTER_MAX_CHARS) t = chars.slice(0, DMARC_DIGEST_REPORTER_MAX_CHARS - 1).join("").trimEnd() + "…";
  return t || "ukjent innsender";
}

/** The largest failing sending source of the digest window (point 6). */
export interface DmarcTopSource {
  source_ip: string | null;
  dkim_domain: string | null;
  count: number;
}

export interface DmarcFailures24h {
  total: number;
  by_reporter: Array<{ reporter: string; fail: number }>;
  /** Largest (source_ip, dkim_domain) among rows that did not pass DMARC; null when no per-record rows failed. */
  top_source?: DmarcTopSource | null;
}

/**
 * DMARC failures (sum of dmarc_fail) in reports received in the 24 h before
 * `now`, per submitter, most first, plus the largest failing source from the
 * per-record rows of those reports (null for reports stored without rows).
 * Throws on a DB error.
 */
export function dmarcFailuresLast24h(now: Date = new Date()): DmarcFailures24h {
  const since = new Date(now.getTime() - 24 * 3600_000).toISOString();
  const db = getDb();
  const rows = db
    .prepare(
      `SELECT reporter_org AS reporter, COALESCE(SUM(dmarc_fail),0) AS fail
         FROM dmarc_aggregate_reports
        WHERE julianday(received_at) >= julianday(?) AND julianday(received_at) <= julianday(?) AND dmarc_fail > 0
        GROUP BY reporter_org`,
    )
    .all(since, now.toISOString()) as Array<{ reporter: string; fail: number }>;
  // Two raw names can sanitize to the same display name: merge them.
  const merged = new Map<string, number>();
  for (const r of rows) {
    const name = digestReporterName(r.reporter);
    merged.set(name, (merged.get(name) ?? 0) + Number(r.fail || 0));
  }
  const by = [...merged.entries()]
    .map(([reporter, fail]) => ({ reporter, fail }))
    .filter((r) => r.fail > 0)
    .sort((a, b) => b.fail - a.fail || a.reporter.localeCompare(b.reporter));
  const top = db
    .prepare(
      `SELECT rr.source_ip AS source_ip, rr.dkim_domain AS dkim_domain, COALESCE(SUM(rr.count),0) AS messages
         FROM dmarc_aggregate_report_rows rr
         JOIN dmarc_aggregate_reports r ON r.id = rr.report_ref
        WHERE julianday(r.received_at) >= julianday(?) AND julianday(r.received_at) <= julianday(?) AND rr.dmarc_pass = 0
        GROUP BY rr.source_ip, rr.dkim_domain
        ORDER BY messages DESC, rr.source_ip, rr.dkim_domain
        LIMIT 1`,
    )
    .get(since, now.toISOString()) as { source_ip: string | null; dkim_domain: string | null; messages: number } | undefined;
  const top_source = top && Number(top.messages) > 0
    ? { source_ip: top.source_ip, dkim_domain: top.dkim_domain, count: Number(top.messages) }
    : null;
  return { total: by.reduce((a, r) => a + r.fail, 0), by_reporter: by, top_source };
}

/** An IP or domain safe for the digest line (values are validated at ingest; this is a second guard). */
function digestToken(s: string | null | undefined): string | null {
  const t = String(s ?? "").replace(/[^A-Za-z0-9._:-]/g, "").slice(0, 80);
  return t || null;
}

/** The one digest line, or null when nothing failed. Worded «as reported» — the reports are not verified. */
// With a top_source the line gets one more sentence naming the largest failing
// source (sending server IP and DKIM domain); without it the line is unchanged.
export function dmarcDigestLine(f: DmarcFailures24h): string | null {
  if (!f || f.total <= 0) return null;
  const shown = f.by_reporter.slice(0, DMARC_DIGEST_MAX_REPORTERS).map((r) => `${r.reporter} ${r.fail}`);
  const rest = f.by_reporter.slice(DMARC_DIGEST_MAX_REPORTERS);
  if (rest.length > 0) shown.push(`andre ${rest.reduce((a, r) => a + r.fail, 0)}`);
  const what = f.total === 1 ? "1 melding" : `${f.total} meldinger`;
  let src = "";
  const ts = f.top_source;
  if (ts && ts.count > 0) {
    const ip = digestToken(ts.source_ip);
    const dkim = digestToken(ts.dkim_domain);
    src = ` Største kilde: server ${ip ?? "ukjent"}, ${dkim ? `DKIM-domene ${dkim}` : "uten DKIM-domene"} (${ts.count}).`;
  }
  return `DMARC: ${what} fra våre utsendinger besto ikke DMARC siste døgn ifølge mottatte rapporter (${shown.join(", ")}).${src}`;
}
