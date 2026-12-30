/**
 * rfb-engelske-tekster.test.ts — A2A dev-request
 * 2026-12-26-rfb-gamle-sider-nytt-design, N4 and AK6: the English words of the
 * new look are approved word for word before anybody sees them.
 *
 *   e1  every text in rfb-engelske-tekster.ts has the checksum it was put on the
 *       list with, and nothing in that file is outside the list.
 *   e2  RFB_ENGELSK_V2_ENABLED is off in fly.toml while a text waits.
 *   e3  a text has the same places to fill in as the Norwegian one, and no
 *       Norwegian letters outside a name.
 *
 * The checksums are sha256 of the text as UTF-8. A changed text is a new text:
 * it goes back to WAITING with its new checksum until it is approved.
 *
 * Exported runRfbEngelskeTeksterTests({log}) -> TestSummary; wired into tests/test.ts.
 * Standalone: npx tsx src/routes/rfb-engelske-tekster.test.ts
 */

import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { SELGER_AI_SJEKK_TEXTS, SELGER_PROFILE_REQUEST_TEXTS } from "./rfb-ai-sjekk";
import * as texts from "./rfb-engelske-tekster";
import { I_DRIFT, KJOPER_TEKST, PRODUSENT_TEKST } from "./rfb-nye-forsider-tekster";
import { KART_TEKST, LISTE_TEKST, PROFIL_TEKST, SIDE_TEKST } from "./rfb-undersider-tekster";

export interface TestSummary {
  passed: number;
  failed: number;
  failures: string[];
}

/** The lists in the file, each with the Norwegian one it follows. */
const PARTS: Record<string, { list: string; en: unknown; no?: unknown }> = {
  kjoper: { list: "KJOPER_EN", en: texts.KJOPER_EN, no: KJOPER_TEKST },
  produsent: { list: "PRODUSENT_EN", en: texts.PRODUSENT_EN, no: PRODUSENT_TEKST },
  drift: { list: "I_DRIFT_EN", en: texts.I_DRIFT_EN, no: I_DRIFT },
  kart: { list: "KART_EN", en: texts.KART_EN, no: KART_TEKST },
  profil: { list: "PROFIL_EN", en: texts.PROFIL_EN, no: PROFIL_TEKST },
  liste: { list: "LISTE_EN", en: texts.LISTE_EN, no: LISTE_TEKST },
  side: { list: "SIDE_EN", en: texts.SIDE_EN, no: SIDE_TEKST },
  sjekk: { list: "SJEKK_EN", en: texts.SJEKK_EN, no: SELGER_AI_SJEKK_TEXTS },
  foresporsel: { list: "PROFILFORESPORSEL_EN", en: texts.PROFILFORESPORSEL_EN, no: SELGER_PROFILE_REQUEST_TEXTS },
  deler: { list: "DELER_EN", en: texts.DELER_EN },
  reise: { list: "REISE_EN", en: texts.REISE_EN },
  varer: { list: "VARER_EN", en: texts.VARER_EN },
};
/** What else the file gives. */
const REST = ["adresse", "tekster"];

/** On the English pages before the new look, word for word. */
const BEFORE: Record<string, string> = {
  "produsent.B3.hva": "7c01795782fe2bc4b9761e5639e43ab5d0afaa45dd926063eaac7053e6f0a92b",
  "produsent.B14.lenke": "47aaf31b83d6bfd705b80bcd5b6269be4caa3cf54cfa546b0ae7bc4078b39b0f",
  "drift.slikRangererVi": "1e064790eb9285a12828cdb5595eb9f8d2ab8532923e5c094891c2a16ceaee49",
  "drift.tilBordet": "c1d2e3ef398e3cbdfe0de50c64c6bb40c083b60fdb0023d2fbf15b8789abd7b9",
  "drift.trengerPosisjon": "981b276a5be6e352ee0421ad6f7fd2840aec68ac8380c2bd46c23114ff1ce619",
  "drift.verifisertAvEier": "88e9dcc17b5456043b18c7d829b44100758b096feb1bdab27f267f1320095fc0",
  "kart.lukk": "7d9eb7acb13e24625c404401d8e88b2350e32162455885f18276cf802f7701ed",
  "kart.sokIKart": "8b112acf0b8b1389cb194c89481b28770d981327e720e8347ba00d275faab7ca",
  "profil.ring": "d6e645b7d2b2da646d44130464143171935ffa47558b4e36c05df175de7197ba",
  "profil.skriv": "937883d2dea629b396f4f88aedb08b400f8df6da0a7dcc4ab46fcf739b0a4425",
  "profil.nettside": "b5a229ac8becc6035511f432ca6018f581f0627233eada6ae8e12b505d44af7f",
  "profil.kontaktkort": "87138b0314f85bac09931ae76c8655f6713ea3edd25f9192bd87a367b332a171",
  "profil.produkter": "4edc8bfafc6bd936b849f38c009454eac0febc8982f990e734724156584d56f9",
  "sjekk.aiSearch": "0ec5a8e9cde3417ea4c666dc5a6e967ebceb076c846f89be88348f6f608899cc",
  "sjekk.takeOver": "f72d5c12a3070623e1444204605be8ac91dc7c8745f0b9ea7cec03ec5b2437eb",
  "deler.kontakt": "2b5c3d26721ae9c350cf3009318b626f0fc8a90b4a2ac0ca8099c05aa849282e",
  "deler.antallProdusenter": "cd14f4034ca2bb6a4c35d0dcac12038781a226e84d20eaf0f8a4af5fe1ef14b4",
  "deler.nettverk": "1409bf2288a9b52ff55c675aaac9a71a92ceb9e0c0ce4b155839fc62829567f6",
};

/** Approved word for word by Daniel on 26 December 2026: 128 lines on his list, eight of them with other words than were proposed. */
const APPROVED: Record<string, string> = {
  "kjoper.K1": "85fa628035bff2ed6b2014b96a3d813a6004c4b9c4b682e28e36819b39bec016",
  "kjoper.K2": "01d74e0bb39e9a9e3b0037fd946a7e699f5c158f0c650eaee87afbe3450885f8",
  "kjoper.K3": "21602c6abd5b9af60656cd458014e58c349f295f08152cc725f45a012d561583",
  "kjoper.K3_uten_vare": "4ca9e9b4750e211c6ef1f03c1285ebb4efcf4b10551ce4f223b8e3d4d09acdbc",
  "kjoper.K3_uten_sted": "6da50edf8e1ce913f1ea1c6177812724de1e7b0f06ca62aa40c692c601333266",
  "kjoper.K4": "8eb01c28aec19d97dc0512b9c6eeff2d160699db0ac6a7c49b111c1579da81b9",
  "kjoper.K5": "0542c5dc9d8239903f116307d0e6fa43583fcc2ff7f5662d031acab67acc5956",
  "kjoper.K6": "70250d0af33c439de5ca41ca873d8d430213fba6744705456098a4104b662014",
  "kjoper.K7": "d253a9658c942960468b04255e4bf3b528b75f962c9188f1c6556721aa10c39a",
  "kjoper.K8": "dce0e09bab72f07d07dca1a7b0b1ab0ddf1c6792069ca14d7c65f31995aef6fa",
  "kjoper.K9": "c3d2c557a615b02e91e955a4b216a0bfa0c0c0f25ec1b74c7188cf0509cb4e03",
  "kjoper.K10": "b16a359209f3422f240f2c53c6e39e91d6ea5ad250d1b34642a314cec55bcbaf",
  "kjoper.K11": "c6e54378a6f26d025365f1a3b56ec9b5f4bb3db9bbd995d5cbe8aa0fc9ca59b2",
  "kjoper.K14": "ecfbc321fcdfbd05a99573b4ad2dd9cecc0642154ff9875ff77ccd678ceaa772",
  "kjoper.K16": "1598404628a90e32dc9b58bef46ab8c374e4a090af3baa1ec57ce44afe47070f",
  "kjoper.K17": "5733388145a141b66628daee7efc5960d6b607010adfd990f0ef3b3586f13a16",
  "kjoper.K19": "24d901edd8e5890b8a040ea9e9c5306ffe77cf34990665f7f19b3752c889e929",
  "kjoper.K20": "6eea11b65aeeaf498078b0ad29c7dbeab1f51ab256e285d987c45c0e6bda22aa",
  "kjoper.deg": "bb0347a468d97e98a9c00e37cebec1ab930f6f1221cae0f1fbb92b07e1900ba2",
  "kjoper.K21": "49169f71f96cb3b6d911bbd5aa5cd2260d2069c46835c3089bd636c7b258bd05",
  "kjoper.K22": "b8c76ffd6e21de3e579338a8a5692b743a6e93da47c653ede5dcb0702c74aba8",
  "kjoper.K23": "fa42062581283683a732a6eea426fd4bf6b66dce99630dd2b2a5d380b64bbfbf",
  "kjoper.K24": "9b5da4aea84593e178ff5c1219a4373cc73d5a386a0a3d0431fde251495f030c",
  "kjoper.K25": "d46b82ccc5b445a23eea41819a3960e3b039a24cfce5265656eedbfc7054a862",
  "produsent.B1": "a1cbff9af06818ca779b9fd81f43d8357c689fac8411ea068fab21ab43d03645",
  "produsent.B2": "c42e6a29ac900a295f6262f642c36a69778512d258d74022478e12d379804599",
  "produsent.B3.eksempel": "d029f87e3d80f8fd9b1be67c7426b4cc1ff47b4a9d0a8461c826a59d8c5eb6cd",
  "produsent.B3.fra": "0e4edac5a3e8bea79567511612f7f03caf1bb80df82a88910477a39cb02b0709",
  "produsent.B3.rettet": "cd956a1975666abfa579dcdc18100aa06637b7b04c778ec1fe9c686c9d5b840d",
  "produsent.B3.til": "46dcc9928e780920dc37be324c48935f07afaebf85ddfe8ad6517b0a5efb64dd",
  "produsent.B4.eksempel": "d029f87e3d80f8fd9b1be67c7426b4cc1ff47b4a9d0a8461c826a59d8c5eb6cd",
  "produsent.B4.hva": "d634ac9f84db33061c6cd4397601642321bb864de9a6f90e7ebff45df3f1b4e9",
  "produsent.B4.varer.0.0": "4215c815d99b8e2f579773e8fe469232db1f13b9c53888e73e09c2110fb0db42",
  "produsent.B4.varer.0.1": "ec42b6d3f42581958f0ad6d98493eda403c8fe18a5bd4657adac5f607cca1bef",
  "produsent.B4.varer.1.0": "d82da1e0650a7a283aaac372657c0f750f82654e69d178d682ea178b2d7b88d5",
  "produsent.B4.varer.1.1": "ec072005a3bc5ddf2d29f05b5353728e68293ebe0fe4efe4cd135eca53049eca",
  "produsent.B4.hentes": "aee22d016dba3c737a4ea688c576e4d6cf40cfbcf603b75f5d42f5a43a9781e7",
  "produsent.B4.knapp": "2bd3ab32cca02c039e286cb83c9ef0ceb7bea74339ef23caa4070499caea8a0d",
  "produsent.B7": "c9c27af9724ef08d6af4912eac9802c87fc0bf7532aecd5ab3ad2b9799733a12",
  "produsent.steg.0.tittel": "5261db7edc77377eca1433c9faa21a3ab3bc60f24e7dfbc0527842ec97cb1be5",
  "produsent.steg.0.tekst": "07c8f3386739f3be6a500c62e9d892286bb03508b1145c31b304db3a8a419db6",
  "produsent.steg.1.tittel": "53de7bf9f974463a3196aaddcf617da70f62dcfa44032a3c9b5f7fd849577fa6",
  "produsent.steg.1.tekst": "f374a6c412ea771684dabee8ca5b725da28f3ad08020841a5726fb85eb549947",
  "produsent.steg.2.tittel": "d9bdc74c9cc0377afc8a722d00f846acce019bfde93f5c69926047e771237d75",
  "produsent.steg.2.tekst": "d07c23d4200b4e989db64bfee250755d239a598b32162f9a0f2848452bd16631",
  "produsent.B11": "53c6a25b02b98097d6b4caa96b9a535d51a3f8d9412ec43196afdf8cc3dad7d4",
  "produsent.B12.sporsmal": "152a73a81b32409ecd75d8e561095d270772f88184e750b5f4768abd66b73406",
  "produsent.B12.svar": "d594ac0a17ff751a287f008433c42df88ce7e046e84bd0a495653e1fda841f21",
  "produsent.B13.sporsmal": "47e67e41f62779a8d557308dcbaeb464fa002cb8b31bd876d416832649162569",
  "produsent.B13.svar": "8b5f5047eee3e19f4280f0bd7212f4e7583cfeee1ed32688ea616f1907da7bf6",
  "produsent.B14.sporsmal": "cc29795a8193ce752dba9c3c75b79b6a3998ffcb2d548316f37ea32558ce2285",
  "produsent.B14.rest": "73749150001a2264bd256eb72be953caf7769ff4c767426cf4e4680287284892",
  "produsent.B15": "741a418b467ddf3e6f14006c97d0d202f86622fba6af1139ef16e4dd2069b0a1",
  "produsent.B16": "a31621515a28337d98ddcd0ed11c7b3ce7368b27696dd9f73770d096766152bf",
  "produsent.B17": "998195e4aaa239367674bd741d6a935e02b49b0cd221eafb8a729adb58182852",
  "drift.ingenKanBetale": "1b04799c49ccaca9e64f8e45dd1afc96b8bf0357e7288c918325e0ee1edaa3d9",
  "drift.ingenResultater": "8b93c8c96835dec17ff9f98e4137d8de8591811961cc28a02c6b3d848a398f6e",
  "drift.nullKroner": "8625a3023bd037557bd7bc82154e097ed578c644fff73d422d5c5f324223a180",
  "kart.seProfilen": "d4788f256f730423b529aea4112d63000109e84253f2588a340df4d827821d81",
  "kart.forrige": "a57b08a480b822a0a572b993391c292ede593bf8000b406675b180bbb16260fa",
  "kart.neste": "1ff57a29d7c9d11bdf61c1b80f2b289b44c1ea844824d4b94a0d52b6ba5fc858",
  "kart.utforsk": "2a25dd7fb517f912ae68087110271b6e5337ef76d46846e8a60ee542a2260096",
  "kart.utforskHint": "7622efc39931038706b398e858570966565ff75c6ad9f48344c14dd5e6ffaf10",
  "kart.alle": "a52ace420f2175d08b1577a1bea5445e36801229c074ef9ed6c55a73401fd9c2",
  "kart.inn": "0e47f09a748fa1321dbaee5c8983f8e8f2880b1212956fb4f21ae9d60b88a8b2",
  "kart.ut": "bc7b631a689b45ca5c51923515d31eb3597b2d9b129d88d0dbee066ee5c35453",
  "profil.veien": "c95356784006777154fdebbc10ec36864b423178e099b73ba653df94e5d129a1",
  "profil.omtrent": "cbbd3a61c556f342756935158e78277e65111d0b4d12a7c0fe8cab1318737664",
  "profil.omraade": "1ca6be82ad71d2b4ef4950f8d3b6a2673144c0078ff0749df86ed284547d364a",
  "profil.naboene": "56a084d23b3d9df057dc5853a9e76be620769651e270783fd490e772b157f6bb",
  "profil.naboeneUnder": "d36e86a96ac21d03b3732fb4f8ae456f95154d8a29b8e85d03ae0e88b0be63de",
  "profil.naboeneTrykk": "45ff0378b5f52759d85a8631d7984089adfadc8129a683e979f8059b6e6d28b0",
  "profil.bakken": "2c63ca570fdf1201dacb3a427c1df69fefd60d220e6e11d1536bfd331ece9c61",
  "liste.visFlere": "e4e44409b10b3805d1638bf5489ddf37999ba81255c441db431ddc28844032a6",
  "liste.visBare": "a8d71c9610054181b21d8c21669a9a71e72b0f5e0872b981eb72db084eb68d62",
  "liste.illustrasjon": "c659a0d0edc26cd3f94c4cd097b65ffd1bd0fbcaa291fbb09604749dc2c5122c",
  "side.innhold": "b5658fc8edda24f9c94eabac9e536e0a18e3055a8ca255f9d1b8f256ea02a6cc",
  "side.tomt": "1ac61637bb8d09d062a56d0a35e6bd02ae0e2bf825963298179552b57d3fdba7",
  "sjekk.lede": "e0d13d04832d60fe6f6400f3104b2befd384fde9af890128a5f00ff3510fd888",
  "sjekk.button": "9d60841e0a7891df0fd55b24d5c883a5d92ae544808675c2ec84537c12589c49",
  "sjekk.loading": "112d64cc9b8556df87139317eecfff07b13132846e0c55b8e25fbfce5cc4ac62",
  "sjekk.cardLead": "86b857887ff9baf2b3a67d151ad355e3dd335b24df6989f3c7a2ceb99646efae",
  "sjekk.cardFailed": "f13ec2e1ee159cbaf378c9b447c41c5428d14d4dab31d46590b5da68f0ab9ec5",
  "sjekk.noCard": "8f46feec86694416b867db6f51e43a0333cf41ea75f1819aac00eec3d8baa335",
  "sjekk.views": "fbd70afd774a1ec73264aa5c41c7f571a07f506e4e146a67c38cfe12005fcb10",
  "sjekk.missingLead": "ca38c6aae3229b82a608669eada03e3f48cd11c833b190755547cb09f8cc4e33",
  "sjekk.missing.opening_hours": "e3977319934152129e66e4c30e1389e61d2ee4a5087a66fb422635915ea42e68",
  "sjekk.missing.products": "0a3e27b8ca818264d75c8d816c12922c0e6d1c919204e329c580fbc9429ab4f9",
  "sjekk.missing.phone": "3e7a939e96c40090be3f2102375e51dd6f02974323b80aef8860c85ea1b9c52b",
  "sjekk.missing.description": "c9046f7a37ad0ea7cee73355984fa5428982f8b37c8f7bcec91f7ac71a7cd104",
  "sjekk.free": "77ab6f59e312b1ad4e463dbe392a523f6b171ff7a01bf91636480b9480624d09",
  "sjekk.notFound": "6ed9552d2380a90de128befeb40f650d560f297248b311b6031919ce21e1204a",
  "sjekk.selfRegister": "31469cf1e69666bcfa998ed628e99f05a5c67959e0f029238f2355fffcb35b93",
  "foresporsel.makeProfile": "55cdf57d588bb6e8d8c7f499453f0b0e7c4f2b21fef30883632e9e5d3975bc1f",
  "deler.bilder": "1e6245009d6770359aa1b1876ba50934316e7da4a22cd516deebcbe60eaf70c4",
  "deler.finnOss": "66fcde0b29e3b23403126b6d2cca1f0068b487dc8ca8b51dca737986e6e163c9",
  "deler.sprak": "318655cea4bd2096fbfad433d7c019bac40750d1a456fc34d366df41fcc77197",
  "deler.markedsdager": "1778eb6c703b54f681f8658fa9c68af0b477c6217ee49fdceb387a9640479fd4",
  "deler.markederUka": "8c0787c12dce3e2d68e4d11ee000f27e397cc9f14962762ffe86b62a69391dc5",
  "deler.markeder30": "f630406062d9cc495e4dda7a9c71a23555ccb3d320147008ad9c1bbad0ffadba",
  "deler.lokallag": "ff527d92ee684adc19c19ef9a694f12b816a5801d726e0cce0c59f156647c965",
  "deler.markedsplasser": "25e49b9907d973ba6c1ea7d23df55e5d4e34efb6837b1224cc1b20530166e2ba",
  "deler.lokallagOgMarkedsplasser": "dd5d05f4c0aec1bbd7ac2e2fc6b04dd113885da8aa933091b9a60646d2e5c2c7",
  "deler.produsenterINettverket": "8c39fa084a3a4717d70a63e2c810adbe0eeea5ac5d76efa7260803417df14980",
  "deler.antallMarkedsplasser": "77690860b3b2dc99d9270a7caf60778ff51612c87d06c8dea5336f6efd7fa77e",
  "deler.ingenMedlemmer": "040e34428cb4949eb530c86ae8196987e22bf66d54ab94b9bdac15939629904f",
  "deler.ingenBeskrivelse": "328f2de5abae2cec3a7b92a80c816ceb4cb30b55d0100c0d5d393d25298c5332",
  "deler.norskeTekster": "71b5ec99e16882baa8541cca9aad6f82807f54d1d2a0e1d4c7cf9c2f6d749e40",
  "deler.vanligeVarer": "1eedf1339cf16d2dd2fbf673036ee43de7de541581ca82967c88cbabad1ff80f",
  "deler.enVerifisert": "d318cdb6b26a6acebd6f5ee80a0e92abf7c990c889940beb651e2192c5e6b3eb",
  "deler.flereVerifisert": "1df902bbf6fc112ae7b4d1455b8ce1a03c6fcd9fd0f432392140ed3d383a9d2e",
  "deler.taKontakt": "10c913e5a93dad80c093e222a8726188223404077be0288462ad3f6dc526f143",
  "deler.hjemskjerm": "1d4b34eff080b359d6a1564945ffde72503f6764459c3e1a73c1ef7750b86718",
  "deler.salgssted": "1cc0861eff49a1191420b59933d31886ec9a7d7069e392c9d43fd9d35ce493cd",
  "deler.bransjeorganisasjon": "c927d63befae5de445438f1171315e0012a2c437f76d9d4f067428e2cbd9113e",
  "deler.sertifisering": "305ca8b3a0650f0f482608ac54baf72aabb6196418b5b4a8c77ac7d20d5b0a6a",
  "deler.samvirke": "2ba147f4089632cec120beb25111785d3a30208c42a2ce9e4c41fdece1507da4",
  "reise.ingenRute": "c49dac1b174b61c80e8ba66a8a112638c153081eaeee7a2d07e7c9a369a766b4",
  "reise.ukjentSted": "cb71e5e3a8b77d6e85d4eb24f5a07711d13cf27b0e33f185c1b2de50c01042bb",
  "reise.ikkeSvar": "225a3673eb3605ca1064afa6e820d43d9f9464755f56632dc961ef3c64bbf1d0",
  "reise.luftlinje": "9008883bc70eb5259ce139fb25cb5371615dd904184c947b7b9b8e808647aee0",
  "reise.luftlinjeKvote": "d3442fda14608cc49f11c4f56564a092b37c6716cc7f97dfb7423295a3d09a60",
  "reise.bareOmtrent": "0dcd29bd86ed9c316ef218b9c522297a22ae335901fe0a44293cc40f6b179d70",
  "varer.ost": "873ac9ffea4dd04fa719e8920cd6938f0c23cd678af330939cff53c3d2855f34",
  "varer.honning": "a55e2e3846a51f6ad0abfdfbdea2ba0e5e0c76b5ccfa8a920895fedeae89a8b6",
  "varer.brød": "985604c2b60243122c24d4e18363e6434c535923be05f760204a1aef023aae9b",
  "varer.eplemost": "3a619726d53bc8d670e0b897f7400812b9ce8bb6c3231a61d8bf9df3c45fc425",
  "varer.spekemat": "08b250a37d7eba788791af637e0fa894e39a5152326a891c0d3b9480f632af79",
  "varer.syltetøy": "7152e6ec048e24fadb1076257daa655ab198bc310e44f5531b5a02e544613d49",
};

/** On the list, but not approved yet. */
const WAITING: Record<string, string> = {};

const flat = (o: unknown, at = ""): Array<[string, string]> =>
  typeof o === "string" ? [[at, o]] : Object.entries(o as object).flatMap(([k, v]) => flat(v, at ? `${at}.${k}` : k));
const places = (s: string): string => (s.match(/\{\w+\}/g) ?? []).sort().join();
/** The Norwegian names of what the page has under a Norwegian name: the choices in the owner's portal, the goods as keys. */
const NAMES = /“Mine valg”/g;

export function runRfbEngelskeTeksterTests(opts: { log?: boolean } = {}): TestSummary {
  const log = opts.log ?? true;
  let passed = 0;
  let failed = 0;
  const failures: string[] = [];
  const ok = (cond: boolean, name: string) => {
    if (cond) { passed++; if (log) console.info(`  ✓ ${name}`); }
    else { failed++; failures.push(name); if (log) console.info(`  ✗ ${name}`); }
  };

  const seen = new Set<string>();
  for (const [part, { en, no }] of Object.entries(PARTS)) {
    const nb = new Map(flat(no ?? {}));
    for (const [key, text] of flat(en)) {
      const id = `${part}.${key}`;
      if (/\.nr$/.test(id)) { ok(text === nb.get(key), `e1: ${id} is the number of the step, as in Norwegian`); continue; }
      seen.add(id);
      const sum = crypto.createHash("sha256").update(text, "utf8").digest("hex");
      ok([BEFORE[id], APPROVED[id], WAITING[id]].includes(sum), `e1: ${id} is the text on the list: «${text}»`);
      if (no) ok(nb.has(key) && places(text) === places(nb.get(key)!), `e3: ${id} has the places of the Norwegian text`);
      ok(!/[æøå«»]/i.test(text.replace(NAMES, "")), `e3: ${id} is in English`);
    }
  }
  const listed = [BEFORE, APPROVED, WAITING].flatMap((list) => Object.keys(list));
  ok(new Set(listed).size === listed.length && listed.every((id) => seen.has(id)), "e1: every text on the list is in the file, once");
  ok(Object.keys(texts).sort().join() === [...Object.values(PARTS).map((p) => p.list), ...REST].sort().join(), "e1: the file has no list of texts that this test does not read");
  const waiting = Object.keys(WAITING).length;
  const on = /^\s*RFB_ENGELSK_V2_ENABLED\s*=\s*['"]?(?:1|true)\b/im.test(fs.readFileSync(path.join(__dirname, "../../fly.toml"), "utf8"));
  ok(!on || waiting === 0, `e2: RFB_ENGELSK_V2_ENABLED is off in fly.toml while a text waits for approval (${waiting} waiting)`);

  return { passed, failed, failures };
}

if (require.main === module) {
  const r = runRfbEngelskeTeksterTests({ log: true });
  console.log(`\nrfb-engelske-tekster: ${r.passed} passed, ${r.failed} failed`);
  process.exit(r.failed ? 1 : 0);
}
