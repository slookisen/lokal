/**
 * rfb-nye-forsider-tekster.test.ts — A2A dev-request
 * 2026-12-22-rfb-nye-forsider-kjopere-og-produsenter, AK12: the words on Rett
 * fra Bonden's two new pages are the words that were approved on 2026-12-22,
 * letter for letter.
 *
 *   o1  every text in rfb-nye-forsider-tekster.ts has the checksum of its
 *       approved entry.
 *   o2  nothing in that file is outside the list: every single string is
 *       accounted for, by its place in the file, also inside the entries that
 *       are several lines. A new text fails here until it is approved.
 *   o3  every approved text is in the code.
 *   o4  the texts that are on the site today are the ones that were read there.
 *   o5  the films say «Et ysteri i Aurland» and «En bigård i Melhus»: no
 *       producer is named without having said yes.
 *
 * That the pages show texts from this file and today's, and no others, is
 * tested where the pages are (rfb-forside-v3.test.ts,
 * rfb-for-produsenter-v2.test.ts). Neither reads the browser scripts, which
 * are to hold no words, nor whether a text stands in the right place.
 *
 * The checksums are sha256 of the entry's text as UTF-8. An entry that is
 * several short lines on the page is joined the way the list writes it.
 *
 * Exported runRfbNyeForsiderTeksterTests({log}) -> TestSummary; wired into tests/test.ts.
 * Standalone: npx tsx src/routes/rfb-nye-forsider-tekster.test.ts
 */

import * as crypto from "node:crypto";
import * as texts from "./rfb-nye-forsider-tekster";

const { FILM_SVAR, FILM_TEKST, I_DRIFT, KJOPER_TEKST: K, PRODUSENT_TEKST: B } = texts;

export interface TestSummary {
  passed: number;
  failed: number;
  failures: string[];
}

/** All 51 approved entries (A2A marketing-drafts/2026-12-22-rfb-nye-forsider-godkjente-tekster.json). */
const APPROVED: Record<string, string> = {
  "K1": "81d17e337c3fae07be4325122bb24140ad5c39e8bf530fe7f408da2c5f01adee",
  "K2": "b73fe0726733bd04c01e5de70425098b2772f78ecfc4b3d3ea7d1c135ce7632b",
  "K3": "f5524b6983998e4f2bcaa0a4a91aaaf3876931aaea410495b54117165301f000",
  "K4": "5a56e093d9236964039e283bfb992b44765e764d1b289ca564a8ea935069062c",
  "K5": "805c5a6105521d06c9466718f1b3275a0e9613306a4a60429a06452ac154d57a",
  "K6": "b5326fc3fa139fd3b15267a59d5cbbb9d44de5788a35d6f22a0ac514b37d3bb7",
  "K7": "159d69597abf690a4727dc5f0e415b5d5404dfbde4747386c79f3208b48ef5ed",
  "K8": "967cdf31792cc5346cee02192062ef836d210578d95b3db60fc221e286757d28",
  "K9": "f44ae41d83aebeb234dbe2e259f63b3a4023b32fb01f75af69e1e1ed5e83628c",
  "K10": "0fc1d222b3b43c67b44a05860d14a0ab847279936736c76801c20e3fb2c8f78a",
  "K11": "f616bef224c7e1f6366bd46b23456e5088818b2e148812f90d91ec615369d0b4",
  "K12": "3498d3eda85f393ed5ab49846cc4d0ce713360cb607dba3491cb7138947dd1b4",
  "K13": "67c69c3628e61ba8c8bbaf8267ea28ea1f53aafadbe3ef3464c159efdb7762d6",
  "K14": "8847599a55c776bec0522e8df45cde536af84dbc8bffdda2956716245ad713ea",
  "K16": "8fe54634305b464018e51dc38b3e6c36af42a611e346795abe40e51a235ec0b8",
  "K17": "8a6146b6159b787d7ea51d9386fbcda21f930cd9c7bfb3978396542e52dc2c2d",
  "K19": "bf15f97359f486498b9e8b22d5deed45f8c94c41784ca3d37363cbe9fa5286db",
  "K20": "d621f7e535b52257b7e0ee4df7e6d4a4a06be6a46b3ce710633697082f105314",
  "B1": "d30a1d18eebb18bcc0f8b000b700f4bd5ea459f5a77d320a2d4c2063da33e783",
  "B2": "f263304489d825feb1791e343ee92a8a70b78f071a5a0e95296edd6956c709b9",
  "B3": "83635cfb84f596fdcfcbc3d80e0e877e035a11ebede5d9071a1ea956c3b454b9",
  "B4": "0d697cdc3c24f7fa7d80df8aba97a247deeba8080b9029c5f37e7dcb06ce10dc",
  "B5": "ac5c511b4ebd882111ba020890d2951c1c6b0b9628e0b7252534282abca70cc2",
  "B7": "fbe8345e5e8a1b9deb5e1453d7bdfdee199ff8a392538c84ba621b1683e741b5",
  "B8": "c520f7a3c1e2a6b6b72a0d62daf7f89b21cd891d48f313778d55b0a55ed13977",
  "B9": "c1aef04310fc9b12679c24e252ecbe4b23e49103c8ed727534bc66e003f68b77",
  "B10": "63520fd14bfedea97e413e178e2e2cf9c070c83d33387a22d8451ff39463b87f",
  "B11": "8922f3e9a27246c1ad52f5764dd22f864fd8aacca13199e7b815a05c4158ff2d",
  "B12": "727cec9fcf9bc697d7ab128a397d9d6d9204d1d332499b86386f568ee1f21714",
  "B13": "788604ea76e87dfd4812389db878f7a14f82d818d88584f61b319b586fc974a5",
  "B14": "42eb3b58453bd94de100ec27f78e4e65f220ddb9db1db5faca29ec21b0ee786e",
  "B15": "40f58e6de22aab38cf424b516e1abfc750e520c8fce07b0e9b92e5738ba4bac5",
  "B16": "7160e2b2c7e1eb19465e70f326a5a4302a3e01d24bd1ff64f1e19145357f701e",
  "F1": "de5d1bb9fac60b47ae1211e2c7ea49b5916a3ef2a2a53084bff1d4b6a25aa930",
  "F2": "f140389ee229992a36a2bb27b03416906e3c4808818b5f5e3fc53d597b50537c",
  "F3": "4653d1159eb7bac13340e4ffa147eeecfe6c00d53e58fdcb1e7a5e4df292ac51",
  "F4": "2c78b5c26ccb880b3b8b5fcdb1b551b99f0945aea937a5db944036d0bffb0074",
  "F5": "b7a5d349b387c1076ee7e48803f59e3b75789aa5a3ba1c266a6a76cd4726c414",
  "F6": "eccdf84713c1763f52aff736e672cbe98d5ba9f26450d6209f39900363836761",
  "F7": "a833ffdad004dd4537afc250d6d26b8cf5088ddbfe85f33ce3f006345d956f8c",
  "F8": "e0545cca2185239056dec3b489dee3010c85241b9291d2553c6ea2116b6329f1",
  "F9": "7d57f1a39019e696b9bb196edffb440719d7d9a3ca4360bba885ad85da0997b4",
  "F10": "b130988e81a6cec10a90b8c3be9ccb7eb3c5750c99b647f67b24d00762427967",
  "F11": "b2409408970863d90e3d08592285091872d164585cf5783ba8a40e55a32abc4c",
  "K3-tillegg": "3ae18cf777f23c1e94a151a7c46e709c4e39714c25717d74285d3a4e565e8edb",
  "K21": "3980279db5aaefdd58ea460523481f36f7179bbad32b7c772fd4ab417491f98e",
  "K22": "329e9e616731fd0386a25a60431e9003b2ab078f5d660d56ad31105621e66fa6",
  "K23": "81186473df76bcfd149069645a8f83843429a0c516c3ce62d19e0948e98927be",
  "K24": "f021e9d52088644ddf075c233905a58b4c8872ac34fb3981da5c741d8cbdbdef",
  "K25": "dd0128cc03b54cc8663f87928544792e2408efdfe8bf975cb5073e017ecc4fd1",
  "B17": "7b1b037399fd31d1c989cccd2fbf9b1c08d03ee8ec2e67d25975cfbf8343b6d2",
};
/** Taken off the list before it was approved. */
const TAKEN_OFF = ["K15", "K18", "B6"];

/** The strings that together are one approved entry. entriesInCode() joins every one of them. */
const PARTS = [
  "K3_uten_vare", "K3_uten_sted", "deg",
  "B3.eksempel", "B3.hva", "B3.fra", "B3.rettet", "B3.til",
  "B4.eksempel", "B4.hva", "B4.varer.0.0", "B4.varer.0.1", "B4.varer.1.0", "B4.varer.1.1", "B4.hentes", "B4.knapp",
  ...[0, 1, 2].flatMap((n) => [`steg.${n}.nr`, `steg.${n}.tittel`, `steg.${n}.tekst`]),
  "B12.sporsmal", "B12.svar", "B13.sporsmal", "B13.svar", "B14.sporsmal", "B14.lenke", "B14.rest",
];

/** On the site before the new pages, or approved in another entry (F4), so not on the list by their own names. */
const ON_THE_SITE = {
  ingenKanBetale: "Ingen kan betale for å komme foran.",
  slikRangererVi: "Slik rangerer vi",
  tilBordet: "Direkte fra bonden til bordet ditt.",
  trengerPosisjon: "For å vise hva som er nær deg trenger vi posisjonen din — tillat den i nettleseren, eller skriv inn et stedsnavn.",
  ingenResultater: "Ingen resultater for «{ord}»",
  verifisertAvEier: "Verifisert av eier",
  nullKroner: "0 kr",
};

/** Where every value in the file stands: «B4.varer.0.1». */
const places = (value: unknown, at = ""): string[] =>
  value !== null && typeof value === "object" ? Object.entries(value).flatMap(([key, inner]) => places(inner, at ? `${at}.${key}` : key)) : [at];

/** A line of its own starts with a capital letter; in the list's sentence it does not. */
const inSentence = (line: string): string => line.charAt(0).toLowerCase() + line.slice(1);

/** The code's texts, written as the list writes them. A list, so that no text can be written over by another of the same name. */
function entriesInCode(): [string, string][] {
  const { K3_uten_vare, K3_uten_sted, deg, ...buyers } = K;
  const { B3, B4, B12, B13, B14, steg, ...producers } = B;
  const steps = steg.map((s): [string, string] => [s.nr, `${s.tittel} ${s.tekst}`]);
  return [...Object.entries(buyers), ...Object.entries(producers), ...steps, ...Object.entries(FILM_TEKST), ...Object.entries({
    "K3-tillegg": `«${K3_uten_vare}» og «${K3_uten_sted}» Søker noen med «Finn i nærheten», står det «${deg}» der stedsnavnet ellers står.`,
    B3: `${B3.eksempel}: ${B3.hva}, ${inSentence(B3.fra)}, ${B3.rettet} ${inSentence(B3.til)}`,
    B4: `${B4.eksempel}: ${B4.hva}. ${B4.varer.map((v) => `${v.join(", ")}.`).join(" ")} ${B4.hentes}. ${B4.knapp}`,
    B12: `${B12.sporsmal} ${B12.svar}`,
    B13: `${B13.sporsmal} ${B13.svar}`,
    B14: `${B14.sporsmal} ${B14.lenke}${B14.rest}`,
  })];
}

export async function runRfbNyeForsiderTeksterTests(opts: { log?: boolean } = {}): Promise<TestSummary> {
  const log = opts.log ?? true;
  let passed = 0;
  let failed = 0;
  const failures: string[] = [];
  const ok = (cond: boolean, name: string) => {
    if (cond) { passed++; if (log) console.info(`  ✓ ${name}`); }
    else { failed++; failures.push(name); if (log) console.info(`  ✗ ${name}`); }
  };

  const entries = entriesInCode();
  const inCode = Object.fromEntries(entries);
  for (const [id, text] of entries) {
    const approved = Object.prototype.hasOwnProperty.call(APPROVED, id) ? APPROVED[id] : null;
    if (approved === null) { ok(false, `o2: ${id} is not among the approved texts: «${text}»`); continue; }
    ok(crypto.createHash("sha256").update(String(text), "utf8").digest("hex") === approved, `o1: ${id} is the approved text: «${text}»`);
  }
  const all = [...places(K), ...places(B), ...places(FILM_TEKST)];
  const strays = all.filter((at) => !PARTS.includes(at) && !Object.prototype.hasOwnProperty.call(APPROVED, at));
  ok(strays.length === 0, `o2: every string in the file belongs to an approved entry (${strays.join(", ")})`);
  ok(PARTS.every((at) => all.includes(at)) && B.steg.map((s) => s.nr).join() === "B8,B9,B10", "o2: the three steps are B8, B9 and B10, in that order");
  const exported = Object.entries(texts).filter(([, value]) => typeof value !== "function").map(([name]) => name).sort().join();
  ok(exported === "FILM_SVAR,FILM_TEKST,I_DRIFT,KJOPER_TEKST,PRODUSENT_TEKST", `o2: the file has no list of texts that this test does not read (${exported})`);
  ok(TAKEN_OFF.every((id) => !(id in inCode)), "o2: none of the texts that were taken off the list");
  const missing = Object.keys(APPROVED).filter((id) => !(id in inCode));
  ok(missing.length === 0, `o3: every approved text is in the code${missing.length ? ` (not ${missing.join(", ")})` : ""}`);
  ok(JSON.stringify(I_DRIFT) === JSON.stringify(ON_THE_SITE), "o4: the texts from the site today are unchanged, and none is added");
  ok(JSON.stringify(FILM_SVAR) === JSON.stringify({ kjopere: "Et ysteri i Aurland", produsenter: "En bigård i Melhus" }), "o5: the films name no producer: the two names from the terms of the approval");

  return { passed, failed, failures };
}

if (require.main === module) {
  runRfbNyeForsiderTeksterTests({ log: true }).then((r) => {
    console.log(`\nrfb-nye-forsider-tekster: ${r.passed} passed, ${r.failed} failed`);
    process.exit(r.failed ? 1 : 0);
  });
}
