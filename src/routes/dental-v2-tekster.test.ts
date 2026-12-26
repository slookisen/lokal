/**
 * dental-v2-tekster.test.ts — A2A dev-request
 * 2026-12-25-finn-tannlege-porselen-ny-nettside: the new words on
 * Finn-tannlege's new pages are approved word for word before anybody sees
 * them.
 *
 *   t1  every new text has the checksum it was put on the list with, and no
 *       text in the files is outside the list.
 *   t2  a switch that shows a text that waits for approval is off in fly.toml.
 *
 * The list for approval: A2A marketing-drafts/2026-12-25-finn-tannlege-nye-
 * tekster.md, and for the street map 2026-12-26-finn-tannlege-gatekart-
 * tekster.md. The checksums are sha256 of the text as UTF-8. A changed text is
 * a new text: it goes back to WAITING with its new checksum until it is
 * approved. `npx tsx src/routes/dental-v2-tekster.test.ts --list` prints the
 * texts with their checksums.
 *
 * Exported runDentalV2TeksterTests({log}) -> TestSummary; wired into tests/test.ts.
 */
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { KLINIKKORD } from "../utils/klinikkord";
import { KLINIKKER_TEKST } from "./dental-for-klinikker";
import { DENTAL_GATEKART_TEKST, DENTAL_V2_TEKST } from "./dental-v2-tekster";

export interface TestSummary {
  passed: number;
  failed: number;
  failures: string[];
}

/** Each list, and the switch that shows it. */
const PARTS = {
  v2: { texts: DENTAL_V2_TEKST as unknown, flag: "DENTAL_DESIGN_V2_ENABLED" },
  klinikker: { texts: KLINIKKER_TEKST as unknown, flag: "DENTAL_FOR_KLINIKKER_ENABLED" },
  ord: { texts: KLINIKKORD as unknown, flag: "DENTAL_DESIGN_V2_ENABLED" },
  gatekart: { texts: DENTAL_GATEKART_TEKST as unknown, flag: "DENTAL_GATEKART_ENABLED" },
} as const;

/** Every text under its path («v2.naer.knapp»); a text with a number in it is read with «%». */
export function leaves(node: unknown, at: string): Array<[string, string]> {
  if (typeof node === "string") return [[at, node]];
  if (typeof node === "function") return [[at, String((node as (...a: string[]) => string)("%", "%"))]];
  return Object.entries(node as Record<string, unknown>).flatMap(([k, v]) => leaves(v, `${at}.${k}`));
}
const sum = (text: string): string => crypto.createHash("sha256").update(text, "utf8").digest("hex").slice(0, 16);

/** Approved word for word: Daniel, live 2026-12-25 (A2A daniel-responses/2026-12-25-live-finn-tannlege-svar.md). */
const APPROVED: Record<string, string> = {
  "v2.meny.apne": "0ad80f4a0aafec07",
  "v2.meny.sok": "331aaeca530a7c19",
  "v2.meny.akutt": "bff19ec6637aa69a",
  "v2.meny.spesialister": "10c330778fb00b13",
  "v2.meny.fylker": "25f7be25eaf57108",
  "v2.meny.klinikker": "f28ee25692b196e6",
  "v2.meny.om": "3c815b4770735e66",
  "v2.forsiden.ingress": "6c0ac46e9c86f501",
  "v2.forsiden.felt": "62f57aa0e20f8c1a",
  "v2.forsiden.sok": "331aaeca530a7c19",
  "v2.forsiden.gull": "f3ef7c637c12af75",
  "v2.forsiden.gratis": "0e97287204a1b8af",
  "v2.naer.knapp": "d783253ea34b58f4",
  "v2.naer.note": "cbd918275adc21b9",
  "v2.naer.tittel": "8132803074a268bd",
  "v2.naer.leter": "0b2e51725fb8ae82",
  "v2.naer.nektet": "61d2f92808e5dee5",
  "v2.naer.luftlinje": "10cb723dbdc47075",
  "v2.treff.en": "f6f8a627bc4de5ef",
  "v2.treff.flere": "eaa88eb4c274a0d1",
  "v2.treff.ingen": "2068f7f2856bc130",
  "v2.treff.ingenHjelp": "8062b3380a0c33e9",
  "v2.treff.alle": "85dd93a42a390558",
  "v2.treff.kart": "6c4e6ad3112c70d3",
  "v2.treff.tilbake": "6e67893fc043e938",
  "v2.treff.leter": "1f62121a1e8d3a6b",
  "v2.treff.feil": "51dd37a31fa051ed",
  "v2.akutt.tittel": "b5904a33588dfe02",
  "v2.akutt.legevakt": "996c5dd1d798dac9",
  "v2.akutt.nod": "b06095f8cff52a56",
  "v2.akutt.klinikker": "f067b84baf31928a",
  "v2.spesialister.tittel": "7991ca5eb7ae7e13",
  "v2.spesialister.ingress": "6240a63fab3ed199",
  "v2.spesialister.dra": "6444c3bfd30ac601",
  "v2.spesialister.se": "e4f8d828dd0b266b",
  "v2.spesialister.rader.kjeveortopedi.0": "73b7da948725e40f",
  "v2.spesialister.rader.kjeveortopedi.1": "a4cff88275c42170",
  "v2.spesialister.rader.kjeveortopedi.2": "cf71e85aa91ca74f",
  "v2.spesialister.rader.oral-kirurgi-og-oral-medisin.0": "86b059cd0adc2776",
  "v2.spesialister.rader.oral-kirurgi-og-oral-medisin.1": "73055ac6306b6ce9",
  "v2.spesialister.rader.oral-kirurgi-og-oral-medisin.2": "96577c66c38a2f58",
  "v2.spesialister.rader.periodonti.0": "38571e8d2c938f97",
  "v2.spesialister.rader.periodonti.1": "7d9c35e85f3aac6d",
  "v2.spesialister.rader.periodonti.2": "48a9f4d73c17d89f",
  "v2.spesialister.rader.endodonti.0": "4d447025c364576f",
  "v2.spesialister.rader.endodonti.1": "ba3f86125ef8f9c0",
  "v2.spesialister.rader.endodonti.2": "6219469bddfadee0",
  "v2.spesialister.rader.pedodonti.0": "bbab82ebec5db253",
  "v2.spesialister.rader.pedodonti.1": "4d4ce2d4af04abff",
  "v2.spesialister.rader.pedodonti.2": "ab7efcbbefea31e5",
  "v2.spesialister.rader.oral-protetikk.0": "5e66b7028e90ac5d",
  "v2.spesialister.rader.oral-protetikk.1": "765888a8f3b66bae",
  "v2.spesialister.rader.oral-protetikk.2": "9846eb6e07024626",
  "v2.spesialister.rader.kjeve-og-ansiktsradiologi.0": "47139c76be05ece4",
  "v2.spesialister.rader.kjeve-og-ansiktsradiologi.1": "767951e2614a25dd",
  "v2.spesialister.rader.kjeve-og-ansiktsradiologi.2": "71dea03e07bdae00",
  "v2.kort.tittel": "408d27d0f61160ad",
  "v2.kort.rader.0.0": "f85ba45c8f63979b",
  "v2.kort.rader.0.1": "cb146af028d8d58d",
  "v2.kort.rader.1.0": "2bb1112acb913be5",
  "v2.kort.rader.1.1": "8eb8a3bc469a975c",
  "v2.kort.rader.2.0": "fb0a2ad3c58793d4",
  "v2.kort.rader.2.1": "de2c4de36be652db",
  "v2.kort.rader.3.0": "b9f5c7cd6b49ecf3",
  "v2.kort.rader.3.1": "82cac83a5ac453f9",
  "v2.kort.kilder": "82df1eaaec51347d",
  "v2.steder.tittel": "f952c4ae71d34724",
  "v2.steder.byer": "9ba5a4bdfccc9fd1",
  "v2.assistent.tittel": "b076ad70e9c08941",
  "v2.assistent.tekst": "1033462b2456946e",
  "v2.assistent.knapp": "aa7df273e8f2603f",
  "v2.assistent.kopier": "ca8dfa1af445699d",
  "v2.assistent.kopiert": "c2756e0294f8cf4c",
  "v2.klinikkbaand.tittel": "d06b84dc9e2421ca",
  "v2.klinikkbaand.tekst": "4ba4cd56221f122b",
  "v2.klinikkbaand.felt": "fe86c862daa1d277",
  "v2.klinikkbaand.knapp": "88335ef1ff17bca2",
  "v2.tall.tittel": "d99438b83df4287d",
  "v2.bilder": "3638a1bba5e1b9e8",
  "v2.liste.kart": "86457c4d091f9723",
  "v2.liste.sentrum": "b6ebf2e42a141e6f",
  "v2.profil.omtrent": "eac98650b504032c",
  "klinikker.tittel": "119638b8a945c50c",
  "klinikker.ingress": "a4dc7c1c60d69545",
  "klinikker.felt": "fe86c862daa1d277",
  "klinikker.knapp": "88335ef1ff17bca2",
  "klinikker.velg": "8922f3e9a27246c1",
  "klinikker.ingen": "b7c7c4f5e3639dcc",
  "klinikker.ingenHjelp": "9f52b630e7ee1b5a",
  "klinikker.viser": "80ceaa5fc11429cd",
  "klinikker.mangler": "fbdadbe3a70353c5",
  "klinikker.komplett": "61651d886bf45bb4",
  "klinikker.rett": "eaf36b431792e5d7",
  "klinikker.rettMer": "ee67cdf0c2f1c28b",
  "klinikker.profil": "54c44a43fbeae328",
  "klinikker.annen": "79c3a73113601573",
  "klinikker.vilkar.0.0": "12f1f58a8440677d",
  "klinikker.vilkar.0.1": "0e97287204a1b8af",
  "klinikker.vilkar.1.0": "6b27929dcedc6314",
  "klinikker.vilkar.1.1": "1b3aea891864cce4",
  "klinikker.vilkar.2.0": "a704190fe4e59982",
  "klinikker.vilkar.2.1": "b6581456ca7c5b66",
  "klinikker.vilkar.3.0": "4e1c0e4aeec6fea3",
  "klinikker.vilkar.3.1": "8103ad825bef4fc4",
  "klinikker.kilder": "dbcffbcc8b5bb19e",
  "klinikker.skriv": "c3dd57859058be2f",
  "klinikker.feltnavn.telefon": "fa6906d76ee94d4e",
  "klinikker.feltnavn.adresse": "79e5cf20de0ba454",
  "klinikker.feltnavn.nettside": "22d520315972be76",
  "klinikker.feltnavn.apningstider": "5be8fea34751b988",
  "klinikker.feltnavn.timebestilling": "ece0d2d44dd7e828",
  "klinikker.feltnavn.behandlinger": "c9f52d2aba420af7",
  "klinikker.feltnavn.om": "c788807d4b1b5912",
  "klinikker.feltnavn.sprak": "dc70ae06d46db7e9",
  "klinikker.feltnavn.betaling": "5ad9a630eab18708",
  "klinikker.feltnavn.tilgjengelighet": "669b7f4d3b75bcb9",
  "ord.sprak.no": "d06d1a96661665cc",
  "ord.sprak.nb": "d06d1a96661665cc",
  "ord.sprak.nn": "f5bc99b4519717ee",
  "ord.sprak.en": "4c5d6625849a0c85",
  "ord.sprak.pl": "b31f46d6316c8cf5",
  "ord.sprak.ar": "746311d8b0ceb97b",
  "ord.sprak.ru": "c48bd0873c05be17",
  "ord.sprak.uk": "bfa6d5c47f7bcc59",
  "ord.sprak.es": "0b5b452305a1dd97",
  "ord.sprak.de": "1ed7dfeb88b22fea",
  "ord.sprak.ur": "b39c553b2b51300c",
  "ord.sprak.sv": "a8de85c5e54de637",
  "ord.sprak.fa": "7c032a044594c582",
  "ord.sprak.fr": "341ac84e20e529f9",
  "ord.sprak.vi": "ad7485e9ed527f33",
  "ord.sprak.da": "585eea023eedca14",
  "ord.sprak.ro": "15e576f5adf64fca",
  "ord.sprak.hu": "100d2e2edd710e54",
  "ord.sprak.sq": "66633aca04d1be50",
  "ord.sprak.it": "90e5c1252879fc15",
  "ord.sprak.tr": "a754091b33eacf13",
  "ord.sprak.is": "677b543304d2a87c",
  "ord.sprak.hi": "4c3f366971998693",
  "ord.sprak.se": "3aa457840a852be5",
  "ord.sprak.lt": "b9cb3c7a2522b24b",
  "ord.sprak.lv": "9134096563739e1a",
  "ord.sprak.et": "8d8014fdcad690e7",
  "ord.sprak.pa": "b3a66184288d155a",
  "ord.sprak.pt": "66688cdf5d92fd82",
  "ord.sprak.fi": "c530c7ce90ecb69e",
  "ord.sprak.hr": "cbb4eb6d2e029947",
  "ord.sprak.ku": "5687962a08be0e98",
  "ord.sprak.ta": "d9614030c34f73f1",
  "ord.sprak.bg": "3fac3f112bef9f95",
  "ord.sprak.so": "bd4f4418c5744238",
  "ord.sprak.az": "3a5b2dc2ea9cb1f9",
  "ord.sprak.bs": "0f7a3dd4d9e855e3",
  "ord.sprak.sr": "b372fcdbd7463e89",
  "ord.sprak.mk": "9ea43d4764d597e5",
  "ord.sprak.ti": "90c74e392624b9d0",
  "ord.sprak.el": "b79d33c9fa9087ee",
  "ord.sprak.zh": "f8a80be075b36062",
  "ord.sprak.th": "3582ea097a77e45f",
  "ord.sprak.nl": "fa5a8166a6c18b49",
  "ord.sprak.cs": "0f05189039a4682d",
  "ord.sprak.sk": "e8d40844cdf8b1dd",
  "ord.tilgang.parking": "fd6f09843c62ecba",
  "ord.tilgang.elevator": "eb50e7a5b24d4613",
  "ord.tilgang.wheelchair": "02b5df7a54815b49",
  "ord.tilgang.public_transit": "48ddfc047621051d",
  "ord.tilgang.public_transport": "48ddfc047621051d",
  "ord.teknologi.panorama_xray": "1fbea0bd73138eb4",
  "ord.teknologi.sedation": "d778a17136f30669",
  "ord.teknologi.3d_scanner": "5543ea5081ffe7e8",
  "ord.teknologi.cbct": "e13d107dfa4503dc",
  "ord.teknologi.cad_cam": "ed1a2249a2358db5",
  "ord.teknologi.laser": "94d8fe2cffbe16b2",
  "ord.teknologi.microscope": "2a50cce6d94f31b3",
  "ord.teknologi.intraoral_camera": "3ca40d7e8bb5e6e7",
  "ord.betaling.helfo_direkte": "a6639c894f1f391f",
  "ord.betaling.helfo_refusjon": "6fd6f792bd2d9c64",
  "ord.betaling.vipps": "8c98ead1dc6f044d",
  "ord.betaling.helfo-direkteoppgjør": "a6639c894f1f391f",
  "ord.pasienter.adults": "07e1c584d73b0082",
  "ord.pasienter.odontophobia": "7531a8feaad48278",
  "ord.pris.rimelig": "88602a5466ceb9a7",
  "ord.pris.standard": "ef6691545d2c5523",
  "ord.pris.premium": "de88c121a82a0635",
  "ord.pris.low": "3250fa0ec2bf0125",
  "ord.pris.budget": "3250fa0ec2bf0125",
  "ord.pris.medium": "2c7a17cf890053a1",
  "ord.pris.mid": "2c7a17cf890053a1",
  "ord.pris.high": "b921ea86cb60df52",
  // Daniel, live 2026-12-26 (A2A daniel-responses/2026-12-26-live-finn-tannlege-gatekart.md).
  "gatekart.apne": "d02f23d20c573a47",
  "gatekart.tittel": "86457c4d091f9723",
  "gatekart.lukk": "fc23fb1977ee62a3",
  "gatekart.inn": "9b818d63f602c32a",
  "gatekart.ut": "58a3a638fb92cd4d",
  "gatekart.eksakt": "0d36ec66ebe839a4",
  "gatekart.omtrentlig": "2488c15a2507a786",
  "gatekart.omtrent": "eac98650b504032c",
  "gatekart.her": "7f3bb6e6bc0970d2",
  "gatekart.ring": "c553f73b160e8071",
  "gatekart.se": "1fc3ba11e8c7d087",
  "gatekart.lukkKort": "c55bebe062336d96",
  "gatekart.henter": "512cbd357818fccb",
  "gatekart.feilKlinikker": "f0fd3a22efcc2241",
  "gatekart.feilKart": "4efe167126db6b26",
  "gatekart.personvern": "3436c41e0f8c0d71",
};

/** On the list, but not approved yet. */
const WAITING: Record<string, string> = {};

export function runDentalV2TeksterTests(opts: { log?: boolean } = {}): TestSummary {
  const log = opts.log ?? false;
  let passed = 0;
  let failed = 0;
  const failures: string[] = [];
  const ok = (cond: boolean, name: string): void => {
    if (cond) { passed++; if (log) console.info(`  ✓ ${name}`); } else { failed++; failures.push(name); if (log) console.info(`  ✗ ${name}`); }
  };
  const fly = fs.readFileSync(path.join(__dirname, "../../fly.toml"), "utf8");
  const seen = new Set<string>();
  for (const [part, { texts, flag }] of Object.entries(PARTS)) {
    for (const [id, text] of leaves(texts, part)) {
      seen.add(id);
      ok(sum(text) === (APPROVED[id] ?? WAITING[id]), `t1: ${id} is the text on the list: «${text}»`);
    }
    const waiting = Object.keys(WAITING).filter((id) => id.startsWith(`${part}.`)).length;
    const on = new RegExp(`^\\s*${flag}\\s*=\\s*['"]?(?:1|true)\\b`, "im").test(fly);
    ok(!on || waiting === 0, `t2: ${flag} is off in fly.toml while a text it shows waits for approval (${waiting} waiting)`);
  }
  const listed = [...Object.keys(APPROVED), ...Object.keys(WAITING)];
  ok(new Set(listed).size === listed.length && listed.every((id) => seen.has(id)), "t1: every text on the list is in the files, once");
  return { passed, failed, failures };
}

if (require.main === module) {
  if (process.argv.includes("--list")) {
    for (const [part, { texts }] of Object.entries(PARTS)) for (const [id, text] of leaves(texts, part)) console.log(`${sum(text)}\t${id}\t${text}`);
    process.exit(0);
  }
  const r = runDentalV2TeksterTests({ log: process.argv.includes("--log") });
  console.log(`dental-v2-tekster: ${r.passed} passed, ${r.failed} failed`);
  for (const f of r.failures) console.log(`✗ ${f}`);
  process.exit(r.failed ? 1 : 0);
}
