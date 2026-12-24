/**
 * rfb-undersider-tekster.test.ts — A2A dev-request
 * 2026-12-24-rfb-nye-undersider-kart-og-profiler, AK8: the words on Rett fra
 * Bonden's map and subpages are approved word for word before anybody sees
 * them.
 *
 *   u1  every text in rfb-undersider-tekster.ts has the checksum it was put on
 *       the list with, and nothing in that file is outside the list.
 *   u2  a part whose texts are not all approved is switched off in fly.toml.
 *
 * The checksums are sha256 of the text as UTF-8. A changed text is a new
 * text: it goes back to WAITING with its new checksum until it is approved.
 *
 * Exported runRfbUndersiderTeksterTests({log}) -> TestSummary; wired into tests/test.ts.
 * Standalone: npx tsx src/routes/rfb-undersider-tekster.test.ts
 */

import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import * as texts from "./rfb-undersider-tekster";

export interface TestSummary {
  passed: number;
  failed: number;
  failures: string[];
}

/** The lists of texts in the file: what they are called here, and the switch that shows them. */
const PARTS = {
  kart: { texts: texts.KART_TEKST, list: "KART_TEKST", flag: "RFB_KARTKORT_ENABLED" },
} as const;

/** Approved word for word. */
const APPROVED: Record<string, string> = {};

/** On the list, but not approved yet. */
const WAITING: Record<string, string> = {
  "kart.seProfilen": "a70bc002b703e721f1a05da97de08e433101351e3d833499ca06f8b24349744b",
  "kart.lukk": "fc23fb1977ee62a3a063d217945ac82d0ee3a7d2e2f32b1709523df63f09c796",
  "kart.forrige": "dbf85c79d30c8c427e330ae0d7f5deb3216d925cf2aba4d8a85f102ac587f1fa",
  "kart.neste": "76f4431cc429830584e8b6cdbfea3f036449fdedffc90420da47555bfc8eeca7",
  "kart.utforsk": "cceb5b7fe2bc29557d232a2fb5ac44436de02e70559c5bb47251e69fac5c455b",
  "kart.utforskHint": "6f6a2358202ca48724d5709c74e6a2bf4d51b87efd5ef74dfeb82b25828d6499",
  "kart.sokIKart": "6b310bad2e901feb976a933d5c7c41bbc62a3dbdb79f580fa825ab299365b078",
  "kart.alle": "3801a35c5182283990f6c7e7cbe137e58d6d7f750f6ab2522b687dcc9aa1d91d",
  "kart.inn": "9b818d63f602c32a8f33e76be5231b02e2afcadd8229482afcfeda50f21f0ce0",
  "kart.ut": "58a3a638fb92cd4d17db395ddac5c5c6204e857931dd1a1e67378a5b8a901ccd",
};

export function runRfbUndersiderTeksterTests(opts: { log?: boolean } = {}): TestSummary {
  const log = opts.log ?? true;
  let passed = 0;
  let failed = 0;
  const failures: string[] = [];
  const ok = (cond: boolean, name: string) => {
    if (cond) { passed++; if (log) console.info(`  ✓ ${name}`); }
    else { failed++; failures.push(name); if (log) console.info(`  ✗ ${name}`); }
  };

  const seen = new Set<string>();
  const fly = fs.readFileSync(path.join(__dirname, "../../fly.toml"), "utf8");
  for (const [part, { texts: list, flag }] of Object.entries(PARTS)) {
    for (const [key, text] of Object.entries(list)) {
      const id = `${part}.${key}`;
      seen.add(id);
      const sum = crypto.createHash("sha256").update(text, "utf8").digest("hex");
      ok(sum === APPROVED[id] || sum === WAITING[id], `u1: ${id} is the text on the list: «${text}»`);
    }
    const waiting = Object.keys(WAITING).filter((id) => id.startsWith(`${part}.`));
    const on = new RegExp(`^\\s*${flag}\\s*=\\s*['"]?(?:1|true)\\b`, "im").test(fly);
    ok(!on || waiting.length === 0, `u2: ${flag} is off in fly.toml while a text it shows waits for approval (${waiting.length} waiting)`);
  }
  const listed = [...Object.keys(APPROVED), ...Object.keys(WAITING)];
  ok(new Set(listed).size === listed.length && listed.every((id) => seen.has(id)), "u1: every text on the list is in the file, once");
  ok(Object.keys(texts).sort().join() === Object.values(PARTS).map((p) => p.list).sort().join(), "u1: the file has no list of texts that this test does not read");

  return { passed, failed, failures };
}

if (require.main === module) {
  const r = runRfbUndersiderTeksterTests({ log: true });
  console.log(`\nrfb-undersider-tekster: ${r.passed} passed, ${r.failed} failed`);
  process.exit(r.failed ? 1 : 0);
}
