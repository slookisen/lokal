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
  profil: { texts: texts.PROFIL_TEKST, list: "PROFIL_TEKST", flag: "RFB_PROFIL_V2_ENABLED" },
  liste: { texts: texts.LISTE_TEKST, list: "LISTE_TEKST", flag: "RFB_LISTER_V2_ENABLED" },
  side: { texts: texts.SIDE_TEKST, list: "SIDE_TEKST", flag: "RFB_SIDER_V2_ENABLED" },
  veien: { texts: texts.VEIEN_TEKST, list: "VEIEN_TEKST", flag: "VEIEN_DIT_RFB_ENABLED" },
} as const;

/** Approved word for word: 27 on 24 December 2026, the 15 of «Veien dit» on 27 December 2026. */
const APPROVED: Record<string, string> = {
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
  "profil.ring": "b3f952e8b6787ce08c5b04c6969fa74919a86c47008d9130cce38483541337b1",
  "profil.skriv": "d71535991fae2a84d31784a4501f34198f3b17759a853d894bf3913128d1872b",
  "profil.nettside": "22d520315972be765dd9ee8b139ee212c3df63c1d60f757ff1ecc3eaf5d00457",
  "profil.veien": "e376ffd0f8572a02ecefc7c5b92288ee455e9d90df36364aa89a1eaebe75fcde",
  "profil.kontaktkort": "0f2b13c9cd6cf115460543c8fcfb5a9aaa969a7b1b717178ddaca5435061662c",
  "profil.produkter": "1f7d30b74180224e4921e44501a6e3476189a93dff535ac96bd201f0cf572ebe",
  "profil.omtrent": "cdad0bf3b9d78db0432824ca4f0585a5c77184081d1eb607e33cf40dfe27ce11",
  "profil.omraade": "40afb96af9a5cef741e133fd7345aa1df6571b1a78501b06f4c2e30e5265ab9f",
  "profil.naboene": "17990f1e4cc3416e7c92d48823a0b05ec57a9203785cf281c8f9b1719302ff09",
  "profil.naboeneUnder": "e11cc24f54a6d0ba75e6a67663126e6ef9fc51fb3074db74da24a0beb051cd25",
  "profil.naboeneTrykk": "1bb8abd274c732c895eba3bfbaa57cc7f0a1bc8d0a4eebeb82dca3cbeeba28e1",
  "profil.bakken": "92660286cb30d56f56de7afef96d021497b22b4e1c515e929de6163c0e40c9ec",
  "liste.visFlere": "3a1f96ab4b23c35300e5d38451f11976949d75ea76ccc18a89c030b5b178ac9a",
  "liste.visBare": "2300941c0019518e9d1df77c945792605e16e6e655fe50c34e66f44461362825",
  "liste.illustrasjon": "d98804f374a982628bf5026f02c621451bd9d3b77445c11e05fdbadc36cafef9",
  "side.innhold": "eeac75d2894e31f38498d66b3028397e24283daba03982780ebec32cb87a37a0",
  "side.tomt": "fbd802b75726b25b6ad2f5cc2244a6555eeec9277d00063a9ec018fc7bc288d6",
  // «Veien dit», 27 December 2026.
  "veien.sporsmaal": "25fd5342d664e1a44077829fceef4a8824b0b73a30d51af60280a9dfa16f9802",
  "veien.ja": "e5b6227b112b584855cdba93aa6474dbcaaf8e5399b0c2dfbdf2ceb0366cc971",
  "veien.venter": "6ef41d3363c2dbcd9891539082ae06d853ecf00032a220bb3b9df00703aab6c1",
  "veien.rute": "c1512c5cc55c9e66bbfec2c902e85479055eeee86a258dc360cbcf8cbb6de37a",
  "veien.timer": "9779027c71456b4f7b3a48fa1c83352ba2780aec43c293070a369e129db9f519",
  "veien.minutter": "b8b9f90dff4f16729624f2b43fcddd7d688c8ef5d30189e97624fa0099ca443c",
  "veien.ferge": "ba4ef24c9a5213dbbcade920bfbfe5e41f4fca0527602c528f4b12908480bbd9",
  "veien.omraade": "ca85d423259c5f64dc24df8868573c29beb3acf909e4ecb329b7993c113432b1",
  "veien.omraadeNaer": "0dd1637dba4b20a2491554eb137e5ff0dfe3a34f68a088b4849bdb7386a6359b",
  "veien.aapne": "fc7f9b89ff13235f6ea4bfd2189767ea654370c15c2adf7bb5b05038d12abd28",
  "veien.uten": "96ca5602a13c20221f22ed52d36013475acf0322ebf24df6cc54d6140296456f",
  "veien.ikke": "d6e34b1303e56774caa5469f993762b48552b08829455dadb71228b931ba76d9",
  "veien.personvern": "78c55cbe177d171853f64902154e0349f87aa811585593e65d8d831c8d193359",
  "veien.personvernMottaker": "778d01cfbe8712bb0efcbb0aa62caac1a67ba332c8e8b43792e090559f9ae725",
  "veien.personvernUtenfor": "5fd1709fc2bc750d45ea8f70051535f03f7959df88066c44f02d0965c3dd55be",
};

/** On the list, but not approved yet. */
const WAITING: Record<string, string> = {};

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
