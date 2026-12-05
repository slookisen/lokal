/**
 * email-transfer-encoding.test.ts — dev-request
 * 2026-12-05-utsending-havner-i-soppelpost-hos-microsoft, slices S1 + S2.
 *
 * S1: outreach (RFB + Opplevagent gårdssalg), their seed copies and CS replies
 * go out with `Content-Transfer-Encoding: quoted-printable` on the text parts
 * (base64 plain text is a spam signal at Microsoft); any mail whose text or
 * HTML carries a link with `=` (one-time links) keeps base64, even when the
 * caller asked for quoted-printable; every other caller keeps base64.
 * S2: those mails carry no `X-Lokal-Agent` header.
 *
 * Wire level: the real emailService singleton with its transporter swapped for
 * nodemailer's streamTransport (buffer: true), so each send is rendered to the
 * exact raw RFC 5322 message that would leave the process. The swap and the
 * isConfigured flag are restored in finally (the repo-wide pattern).
 *
 * Exported runEmailTransferEncodingTests({log}) -> TestSummary; wired into
 * tests/test.ts. Standalone: npx tsx src/services/email-transfer-encoding.test.ts
 *
 * Also exports withWireTransport() / textParts() for the caller-level wire
 * checks in cs-reply-proposals.test.ts, contact-form-cs.test.ts and
 * rfb-marketing-daily.test.ts.
 */

export interface TestSummary {
  passed: number;
  failed: number;
  failures: string[];
}

export interface WireMessage {
  /** The options handed to transporter.sendMail(). */
  options: any;
  /** The rendered raw message (CRLF normalised to LF). */
  raw: string;
}

/**
 * Run `fn` with emailService's transporter replaced by a nodemailer
 * streamTransport that renders every message; returns what was rendered.
 * The previous transporter and isConfigured are always restored.
 */
export async function withWireTransport(fn: () => Promise<unknown>): Promise<WireMessage[]> {
  const nodemailer = require("nodemailer");
  const { emailService } = require("./email-service") as typeof import("./email-service");
  const svc: any = emailService;
  const stream = nodemailer.createTransport({ streamTransport: true, buffer: true, newline: "unix" });
  const wire: WireMessage[] = [];
  const prevConfigured = svc.isConfigured;
  const prevTransporter = svc.transporter;
  svc.isConfigured = true;
  svc.transporter = {
    sendMail: async (o: any) => {
      const info = await stream.sendMail(o);
      wire.push({ options: o, raw: (info.message as Buffer).toString("utf8").replace(/\r\n/g, "\n") });
      return { messageId: info.messageId };
    },
  };
  try {
    await fn();
  } finally {
    svc.isConfigured = prevConfigured;
    svc.transporter = prevTransporter;
  }
  return wire;
}

/** Decode quoted-printable (soft line breaks + =XX) to a UTF-8 string. */
function decodeQuotedPrintable(body: string): string {
  const joined = body.replace(/=\r?\n/g, "");
  const bytes: number[] = [];
  for (let i = 0; i < joined.length; i++) {
    const c = joined[i];
    if (c === "=" && /^[0-9A-F]{2}$/i.test(joined.slice(i + 1, i + 3))) {
      bytes.push(parseInt(joined.slice(i + 1, i + 3), 16));
      i += 2;
    } else {
      bytes.push(...Buffer.from(c, "utf8"));
    }
  }
  return Buffer.from(bytes).toString("utf8");
}

export interface TextPart {
  contentType: string;
  encoding: string;
  decoded: string;
}

/** The top-level headers of a raw message (unfolded, as one string). */
export function topHeaders(raw: string): string {
  const end = raw.indexOf("\n\n");
  return (end >= 0 ? raw.slice(0, end) : raw).replace(/\n[ \t]+/g, " ");
}

/**
 * Every text/plain and text/html part of a raw message (LF line endings, as
 * withWireTransport() stores it): its Content-Transfer-Encoding and its decoded body.
 */
export function textParts(raw: string): TextPart[] {
  const out: TextPart[] = [];
  const boundaries = Array.from(raw.matchAll(/boundary="?([^";\n]+)"?/g)).map((m) => m[1]);
  // A single-part message is the whole raw; a multipart one splits on its boundaries.
  let chunks: string[] = [raw];
  for (const b of boundaries) {
    chunks = chunks.flatMap((c) => c.split(`--${b}`));
  }
  for (const chunk of chunks) {
    const trimmed = chunk.replace(/^\n/, "");
    const sep = trimmed.indexOf("\n\n");
    if (sep < 0) continue;
    const head = trimmed.slice(0, sep).replace(/\n[ \t]+/g, " ");
    const ct = /^Content-Type:\s*(text\/(?:plain|html))/im.exec(head);
    if (!ct) continue;
    const enc = (/^Content-Transfer-Encoding:\s*(\S+)/im.exec(head)?.[1] ?? "7bit").toLowerCase();
    const body = trimmed.slice(sep + 2).replace(/\n$/, "");
    let decoded: string;
    if (enc === "base64") decoded = Buffer.from(body.replace(/\s+/g, ""), "base64").toString("utf8");
    else if (enc === "quoted-printable") decoded = decodeQuotedPrintable(body);
    else decoded = body;
    out.push({ contentType: ct[1].toLowerCase(), encoding: enc, decoded });
  }
  return out;
}

export async function runEmailTransferEncodingTests(opts: { log?: boolean } = {}): Promise<TestSummary> {
  const log = opts.log ?? false;
  let passed = 0;
  let failed = 0;
  const failures: string[] = [];
  const assertEq = (actual: unknown, expected: unknown, label: string) => {
    if (JSON.stringify(actual) === JSON.stringify(expected)) {
      passed++;
      if (log) console.log(`  ok ${label}`);
    } else {
      failed++;
      const msg = `✗ ${label}\n    expected: ${JSON.stringify(expected)}\n    actual:   ${JSON.stringify(actual)}`;
      failures.push(msg);
      if (log) console.log("  " + msg);
    }
  };
  const assertTrue = (cond: boolean, label: string) => assertEq(cond, true, label);
  const prevUnsub = process.env.OUTREACH_UNSUBSCRIBE_ENABLED;

  try {
    const es = require("./email-service") as typeof import("./email-service");
    const { emailService } = es;
    try { require("../config/vertical-config").loadConfigsAtBoot(); } catch { /* already loaded */ }
    const { renderRfbOutreachEmail } = require("./rfb-outreach-template") as typeof import("./rfb-outreach-template");
    const { plainTextToEmailHtml } = require("../utils/plain-text-to-html") as typeof import("../utils/plain-text-to-html");
    const noAgentHeader = (raw: string) => !/^X-Lokal-Agent:/im.test(topHeaders(raw));

    // ── resolveTextEncoding / containsUrlWithEquals (the safety rule) ────────
    assertEq(es.resolveTextEncoding(undefined, "Hei", undefined), "base64", "u1: nothing asked → base64 (unchanged default)");
    assertEq(es.resolveTextEncoding("base64", "Hei", undefined), "base64", "u2: base64 asked → base64");
    assertEq(es.resolveTextEncoding("quoted-printable", "Hei æøå https://rettfrabonden.com/produsent/x", undefined), "quoted-printable", "u3: quoted-printable asked, no `=` link → quoted-printable");
    assertEq(es.resolveTextEncoding("quoted-printable", "Logg inn: https://rettfrabonden.com/magic-link-verify?token=abc", undefined), "base64", "u4: `=` link in text → base64");
    assertEq(es.resolveTextEncoding("quoted-printable", "Hei", `<a href="https://x.no/a?magic=t">x</a>`), "base64", "u5: `=` link in HTML → base64");
    assertEq(es.resolveTextEncoding("quoted-printable", "Se rettfrabonden.com/selger?agent=abc", undefined), "base64", "u6: scheme-less `host.tld/…?a=b` link → base64");
    assertEq(es.resolveTextEncoding("quoted-printable", "www.x.no/?a=b", undefined), "base64", "u7: www. link with `=` → base64");
    assertEq(
      es.resolveTextEncoding("quoted-printable", "1 + 1 = 2", `<p style="margin:0;color:#333"><a href="https://opplevagent.no/personvern" style="color:#0f5a50">x</a></p><meta name="viewport" content="width=device-width, initial-scale=1.0">`),
      "quoted-printable",
      "u8: `=` outside links (prose, HTML attributes) does not count",
    );

    // ── Gårdssalg outreach (standard = text + HTML; personal-v4 = text only) ──
    process.env.OUTREACH_UNSUBSCRIBE_ENABLED = "1";
    const navn = "Bær & Brygg Gårdsbryggeri Ølstøl";
    const profileUrl = "https://opplevagent.no/kategori/gardssalg/produsent/baer-brygg";
    const stdRendered = es.renderGardssalgOutreachVariant("standard", navn, profileUrl);
    const v4Rendered = es.renderGardssalgOutreachVariant("personal-v4", navn, profileUrl, { arm: "A" });
    const gWire = await withWireTransport(async () => {
      await emailService.sendGardssalgOutreach("produsent@example.no", navn, profileUrl, { template: "standard" });
      await emailService.sendGardssalgOutreach("produsent@example.no", navn, profileUrl, { template: "personal-v4", ctx: { arm: "A" } });
      await emailService.sendGardssalgOutreachSeedCopy("seed@kontroll-test.example", { providerName: navn, profileUrl, template: "personal-v4", ctx: { arm: "A" } });
    });
    assertEq(gWire.length, 3, "g0: three gårdssalg mails rendered");
    {
      const parts = textParts(gWire[0]?.raw ?? "");
      const plain = parts.find((p) => p.contentType === "text/plain");
      const html = parts.find((p) => p.contentType === "text/html");
      assertEq([plain?.encoding, html?.encoding], ["quoted-printable", "quoted-printable"], "g1 (AK1): standard gårdssalg outreach — text and HTML parts are quoted-printable on the wire");
      assertEq(plain?.decoded, stdRendered.text, "g2 (AK1): decoded text is byte-identical to the template (æøå, links)");
      assertEq(html?.decoded, stdRendered.html, "g3 (AK1): decoded HTML is byte-identical to the template");
      assertTrue(!!plain && plain.decoded.includes(profileUrl) && plain.decoded.includes("Brønnøysundregistrene") && plain.decoded.includes(navn), "g4: profile link and æøå arrive unchanged");
      assertTrue(noAgentHeader(gWire[0]?.raw ?? ""), "g5 (AK2): no X-Lokal-Agent header");
      assertTrue(/^List-Unsubscribe:/im.test(topHeaders(gWire[0]?.raw ?? "")), "g6: List-Unsubscribe (a header, not the body) is still there");
    }
    {
      const parts = textParts(gWire[1]?.raw ?? "");
      assertEq(parts.map((p) => [p.contentType, p.encoding]), [["text/plain", "quoted-printable"]], "g7 (AK1): personal-v4 gårdssalg outreach — text-only, quoted-printable");
      assertEq(parts[0]?.decoded, v4Rendered.text, "g8 (AK1): decoded text identical to the template (æøå, both links)");
      assertTrue(noAgentHeader(gWire[1]?.raw ?? ""), "g9 (AK2): no X-Lokal-Agent header");
    }
    {
      const copy = gWire[2];
      const parts = textParts(copy?.raw ?? "");
      assertEq(parts.map((p) => [p.contentType, p.encoding]), [["text/plain", "quoted-printable"]], "g10 (AK1/AK2): gårdssalg seed copy — quoted-printable like the real mail");
      assertEq(parts[0]?.decoded, v4Rendered.text, "g11: seed copy text identical to the real mail");
      assertTrue(noAgentHeader(copy?.raw ?? ""), "g12 (AK2): seed copy has no X-Lokal-Agent header");
      assertEq([copy?.options.textEncoding, copy?.options.headers?.["X-Lokal-Agent"]], [gWire[1]?.options.textEncoding, gWire[1]?.options.headers?.["X-Lokal-Agent"]], "g13: seed copy mirrors the real mail (encoding, header)");
    }

    // ── RFB outreach: the exact sendRaw options rfb-marketing-daily → executeCompose
    // builds (text-only template, plainTextToEmailHtml alternative, textEncoding
    // asked), and the seed copy built from them ─────────────────────────────
    const rfb = renderRfbOutreachEmail({ agentId: "a-1", producerName: "Søndre Øvrebø Gård", profileUrl: "https://rettfrabonden.com/produsent/sondre-ovrebo-gard", producerCountTotal: 1234 });
    const rfbOptions = {
      to: "post@sondre.example.no",
      subject: rfb.subject,
      textContent: rfb.text,
      htmlContent: plainTextToEmailHtml(rfb.text),
      from: `"${es.GARDSSALG_OUTREACH_FROM_NAME}" <kontakt@rettfrabonden.com>`,
      replyTo: "kontakt@rettfrabonden.com",
      listUnsubscribe: "<https://rettfrabonden.com/avmeld/tok>",
      listUnsubscribePost: "List-Unsubscribe=One-Click",
      textEncoding: "quoted-printable" as const,
    };
    const { sendRfbMarketingRunSeedCopies } = require("./rfb-marketing-daily") as typeof import("./rfb-marketing-daily");
    const prevSeeds = process.env.OUTREACH_SEED_RECIPIENTS;
    const rWire = await withWireTransport(async () => {
      await emailService.sendRaw(rfbOptions);
      process.env.OUTREACH_SEED_RECIPIENTS = "seed@kontroll-test.example";
      try {
        await sendRfbMarketingRunSeedCopies(rfbOptions);
      } finally {
        if (prevSeeds === undefined) delete process.env.OUTREACH_SEED_RECIPIENTS;
        else process.env.OUTREACH_SEED_RECIPIENTS = prevSeeds;
      }
    });
    assertEq(rWire.length, 2, "r0: RFB mail + one seed copy rendered");
    for (const [i, label] of ["RFB outreach", "RFB seed copy"].entries()) {
      const parts = textParts(rWire[i]?.raw ?? "");
      const plain = parts.find((p) => p.contentType === "text/plain");
      const html = parts.find((p) => p.contentType === "text/html");
      assertEq([plain?.encoding, html?.encoding], ["quoted-printable", "quoted-printable"], `r${i}.1 (AK1): ${label} — text and HTML quoted-printable`);
      assertEq([plain?.decoded, html?.decoded], [rfb.text, rfbOptions.htmlContent], `r${i}.2 (AK1): ${label} — decoded text/HTML identical (æøå, profile link)`);
      assertTrue(noAgentHeader(rWire[i]?.raw ?? ""), `r${i}.3 (AK2): ${label} — no X-Lokal-Agent header`);
    }

    // ── CS reply shape (free text with æøå and a plain link) through sendRaw ──
    const csText = "Hei Åse,\n\nTakk for meldingen! Vi har rettet åpningstidene på siden: https://rettfrabonden.com/produsent/bjork-gard\n\nVennlig hilsen\nRett fra Bonden";
    const csWire = await withWireTransport(async () => {
      await emailService.sendRaw({ to: "kunde@example.no", subject: "Re: Åpningstider", textContent: csText, htmlContent: plainTextToEmailHtml(csText), textEncoding: "quoted-printable" });
    });
    {
      const parts = textParts(csWire[0]?.raw ?? "");
      assertEq(parts.map((p) => p.encoding), ["quoted-printable", "quoted-printable"], "c1 (AK1): CS reply — quoted-printable");
      assertEq(parts.find((p) => p.contentType === "text/plain")?.decoded, csText, "c2 (AK1): CS reply text arrives unchanged");
      assertTrue(noAgentHeader(csWire[0]?.raw ?? ""), "c3 (AK2): CS reply — no X-Lokal-Agent header (sendRaw never sets it)");
    }

    // ── Safety rule + unchanged mails ────────────────────────────────────────
    const magic = "https://rettfrabonden.com/magic-link-verify?token=AbC123xyz_lang-token-som-ikke-maa-brytes-0123456789abcdef";
    const sWire = await withWireTransport(async () => {
      // A caller asking for quoted-printable with a `=` link in the body (sendRaw and sendEmail).
      await emailService.sendRaw({ to: "kunde@example.no", subject: "Lenke", textContent: `Hei, logg inn her: ${magic}`, textEncoding: "quoted-printable" });
      await emailService.sendEmail({ to: "kunde@example.no", subject: "Lenke", textContent: "Hei på deg", htmlContent: `<a href="${magic}">Logg inn på eierportalen</a>`, textEncoding: "quoted-printable", omitAgentHeader: true });
      // The owner magic-link mail (one-time link) — no option, unchanged.
      await emailService.sendOwnerMagicLink({ to: "eier@example.no", agentName: "Bjørk Gård", verifyUrl: magic });
      // Any other sendEmail caller — unchanged (base64 + the outreach header).
      await emailService.sendEmail({ to: "a@example.no", subject: "s", textContent: "Hei æøå" });
    });
    assertEq(sWire.length, 4, "s0: four mails rendered");
    {
      const parts = textParts(sWire[0]?.raw ?? "");
      assertEq(parts.map((p) => p.encoding), ["base64"], "s1 (AK1): sendRaw — quoted-printable asked but a `=` link in the text → base64");
      assertTrue(parts[0]?.decoded.includes(magic) === true, "s2: the one-time link arrives intact");
      assertEq(textParts(sWire[1]?.raw ?? "").map((p) => p.encoding), ["base64", "base64"], "s3 (AK1): sendEmail — `=` link in the HTML → base64");
      const ml = textParts(sWire[2]?.raw ?? "");
      assertTrue(ml.length === 2 && ml.every((p) => p.encoding === "base64"), "s4 (AK1): owner magic-link mail still base64");
      assertTrue(ml.find((p) => p.contentType === "text/plain")?.decoded.includes(magic) === true, "s5: magic link intact");
      assertEq(textParts(sWire[3]?.raw ?? "").map((p) => p.encoding), ["base64"], "s6: any other caller → base64 (unchanged default)");
      assertEq(/^X-Lokal-Agent:\s*(.*)$/im.exec(topHeaders(sWire[3]?.raw ?? ""))?.[1]?.trim(), "outreach-system/v1", "s7: other sendEmail mail keeps its X-Lokal-Agent header (unchanged)");
    }

  } catch (err: any) {
    failed++;
    failures.push("unexpected error: " + String(err?.stack || err?.message || err));
  } finally {
    if (prevUnsub === undefined) delete process.env.OUTREACH_UNSUBSCRIBE_ENABLED;
    else process.env.OUTREACH_UNSUBSCRIBE_ENABLED = prevUnsub;
  }
  return { passed, failed, failures };
}

if (require.main === module) {
  process.env.NODE_ENV = "test";
  process.env.EMAIL_FORCE_DRY_RUN = "true";
  runEmailTransferEncodingTests({ log: true }).then((r) => {
    console.log(`\nemail-transfer-encoding: ${r.passed} passed, ${r.failed} failed`);
    for (const f of r.failures) console.log(f);
    process.exit(r.failed > 0 ? 1 : 0);
  });
}
