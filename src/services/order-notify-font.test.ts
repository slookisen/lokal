/**
 * order-notify-font.test.ts — dev-request
 * 2026-11-29-rfb-smaafeil-fra-testen-av-eiersidene, punkt 6 (AK6).
 *
 * The «Ny henteordre» e-mail (v2, the default) uses one font family in its
 * HTML part: the whole body sits in a sans-serif wrapper and no serif family
 * is named anywhere. The plain-text part and the wording are byte-for-byte
 * what they were before the change: the sha256 snapshots below were taken
 * from the pre-change renderer for fixed inputs (APP_URL normalised to
 * "{APP}"), and the HTML with the wrapper removed must hash the same too.
 *
 * Pure render functions, no DB, no network.
 * Standalone: npx tsx src/services/order-notify-font.test.ts
 * Wired into `npm test` by tests/test.ts.
 */

import { createHash } from "crypto";

export interface TestSummary {
  passed: number;
  failed: number;
  failures: string[];
}

export async function runOrderNotifyFontTests(opts: { log?: boolean } = {}): Promise<TestSummary> {
  let passed = 0;
  let failed = 0;
  const failures: string[] = [];
  const log = opts.log !== false;
  const ok = (cond: boolean, name: string) => {
    if (cond) { passed++; if (log) console.log(`  ✓ ${name}`); }
    else { failed++; failures.push(name); if (log) console.log(`  ✗ ${name}`); }
  };

  const svc = require("./order-notify-service") as typeof import("./order-notify-service");
  const APP = process.env.APP_URL || "https://rettfrabonden.com";
  const hash = (s: string) => createHash("sha256").update(s.split(APP).join("{APP}")).digest("hex");
  const unwrap = (html: string) =>
    html.replace(svc.ORDER_MAIL_FONT_OPEN + "\n", "").replace("\n" + svc.ORDER_MAIL_FONT_CLOSE, "");

  const base = {
    order_id: "0123456789abcdef", agent_id: "ag-font", producer_name: "Font Gård",
    buyer_ref: "bref_font_000000000", confirm_token: "ctok_font", pickup_time: null, total_nok: 120,
    items: [{ name: "Egg", qty: 2, unit: "brett", line_total: 120 }],
  };
  const cases: Array<{ name: string; input: any; autoclose?: boolean; text: string; html: string }> = [
    { name: "plain", input: base,
      text: "d779ab5d81c7fd727b8cbcc61ee7d5abf7f04ec9a61c0048d7fa1283c88af277",
      html: "0e0c6688e984ca93f47bfd62bde123c4530a20693da3e42d90f19a5e8b677ffb" },
    { name: "buyer block + pickup + partial sum", input: {
      ...base, pickup_time: "torsdag 16-18", total_is_partial: true, buyer_name: "Kari <Test>", buyer_phone: "+47 91234567",
      buyer_email: "kari@example.com", delivery_note: "Etter kl 16",
      items: [...base.items, { name: "Honning", qty: 1, unit: null, line_total: null }],
    },
      text: "7e8ac55cf3315a6628e489f8b82ff7b4847e1a0cf20869c759bce2227c86a7e7",
      html: "3b1e742c3b1e73e69510c4b64082c2088bd7d7c23cda189e6ce46b3398a67947" },
    { name: "prepaid", input: { ...base, payment: { status: "authorized", amount_nok: 120, confirm_by: "fredag kl 12" } },
      text: "d1101f256124696089c47017f0b6b66494df087bc3dd1cc76943e6389df94528",
      html: "560816e70e49dd1ec41a6126b4489f7cb00f61942c642edd0aaa1c9f6a09e4b5" },
    { name: "reminder", input: { ...base, reminder: true },
      text: "73b9fb7f97474b52385cbc4f58cdb2daddc19490a3d690044f5d40e1ac0064af",
      html: "15d27b24cec409d1850c13c11b1135b55f21ea2bfa20af0d13d623d8b1d57c42" },
    { name: "auto-close on", input: base, autoclose: true,
      text: "e3d420abc62f98099ad2305ea37fab45a219dd6d68d3ed1d910570febf965640",
      html: "b6cefad0939afdd9456c14c01d5ce982e6c7489203080a5f9259a44563589909" },
  ];

  const prevAuto = process.env.ORDER_AUTOCOMPLETE_ENABLED;
  try {
    for (const c of cases) {
      if (c.autoclose) process.env.ORDER_AUTOCOMPLETE_ENABLED = "1"; else delete process.env.ORDER_AUTOCOMPLETE_ENABLED;
      const r = svc.renderOrderNotificationEmailV2(c.input);
      const html = r.htmlContent;
      ok(html.startsWith(svc.ORDER_MAIL_FONT_OPEN + "\n") && html.endsWith("\n" + svc.ORDER_MAIL_FONT_CLOSE),
        `AK6 ${c.name}: the whole HTML body sits in the one-font wrapper`);
      ok(svc.ORDER_MAIL_FONT_OPEN.includes("font-family:sans-serif"), `AK6 ${c.name}: the wrapper font is the sans-serif the tables use`);
      const families = Array.from(html.matchAll(/font-family:\s*([^;"]+)/gi)).map((m) => m[1].trim().toLowerCase());
      ok(families.length > 0 && families.every((f) => f === "sans-serif"), `AK6 ${c.name}: every font-family in the HTML is sans-serif (got ${JSON.stringify(families)})`);
      ok(!/georgia|times|(?<!sans-)serif/i.test(html), `AK6 ${c.name}: no serif font named in the HTML`);
      ok(hash(r.textContent) === c.text, `AK6 ${c.name}: the plain-text part is byte-for-byte unchanged`);
      ok(hash(unwrap(html)) === c.html, `AK6 ${c.name}: the HTML is unchanged apart from the font wrapper (same wording)`);
    }
    // v1 (the pinned rollback template) is not touched.
    const v1 = svc.renderOrderNotificationEmailV1(base);
    ok(!v1.htmlContent.includes(svc.ORDER_MAIL_FONT_OPEN), "v1 (pinned rollback) stays the old template");
  } finally {
    if (prevAuto === undefined) delete process.env.ORDER_AUTOCOMPLETE_ENABLED; else process.env.ORDER_AUTOCOMPLETE_ENABLED = prevAuto;
  }

  return { passed, failed, failures };
}

if (require.main === module) {
  runOrderNotifyFontTests().then((r) => {
    console.log(`\norder-notify-font: ${r.passed} passed, ${r.failed} failed`);
    process.exit(r.failed ? 1 : 0);
  });
}
