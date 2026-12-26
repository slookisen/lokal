/**
 * opplevagent-bankpaa-tekster.test.ts — A2A dev-request 2026-12-25-opplevagent-
 * bank-paa-forside-produsentside-og-besoksside, AK4 and AK5: the words on
 * Opplevagent's «Bank på» pages.
 *
 *   t1  every group of texts has the checksum it had on the list that was sent
 *       to the site's owner. A new or changed text fails here until its group
 *       is read again.
 *   t2  none of the four switches is on in fly.toml while a group waits for
 *       the owner's approval.
 *   t3  the browser scripts hold no sentences of their own.
 *   t4  the owner's rules for a catalogue that names makers of alcohol: no
 *       taste, strength, medal, price of a drink or invitation to drink, no
 *       bottle, glass or label, no word about children, no commission without
 *       the notice that goes with it.
 *
 * To approve: move the date in when the owner has answered. To change a text:
 * run this file, read the new checksum in the failure, set `godkjent` to null.
 *
 * Exported runOpplevagentBankpaaTeksterTests({log}) -> TestSummary; wired into tests/test.ts.
 * Standalone: npx tsx src/routes/opplevagent-bankpaa-tekster.test.ts
 */
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { BANKPAA_FLAGS } from "../services/opplevagent-bankpaa-flags";
import { alleBankpaaTekster } from "./opplevagent-bankpaa-tekster";

export interface TestSummary {
  passed: number;
  failed: number;
  failures: string[];
}

/** Group: number of texts, checksum, and the day the owner approved them word for word (null: waiting).
 *  On 2026-12-25 he approved the list of 420, and later that day the eleven that were changed or added
 *  when every door was to be one that can be opened. In the evening he approved the 18 inside the films. */
const LISTE: Record<string, { antall: number; sha: string; godkjent: string | null }> = {
  FELLES: { antall: 27, sha: "57731b08ca5e8b619573388c46f8a854", godkjent: "2026-12-25" },
  HANDVERK: { antall: 42, sha: "6fa95991493f9eb34e92c3c502d99cc6", godkjent: "2026-12-25" },
  STEDSTYPE: { antall: 6, sha: "ab1403c5b95a239561aeb004a50e87b8", godkjent: "2026-12-25" },
  FORSIDE: { antall: 81, sha: "dbabc66e90740dc63f44897551a4a6d9", godkjent: "2026-12-25" },
  FORSIDE_SKRIPT: { antall: 9, sha: "f802711563dc3e62c8fa768594f4dec5", godkjent: "2026-12-25" },
  BREV: { antall: 14, sha: "eca98eb35f9bd6e88568e35f02cff163", godkjent: "2026-12-25" },
  PRODUSENT: { antall: 75, sha: "ed45816faae10e5122674bb90c4e7cf0", godkjent: "2026-12-25" },
  PRODUSENT_SKRIPT: { antall: 20, sha: "bec761407d53ef3463c8c192a7a817fc", godkjent: "2026-12-25" },
  EKSEMPEL: { antall: 106, sha: "e9ace59d6c5d1405a93e31c76fbb4a16", godkjent: "2026-12-25" },
  EKSEMPEL_SKRIPT: { antall: 9, sha: "5294012c07c8a39c7d1f6f0185312c38", godkjent: "2026-12-25" },
  PROFIL: { antall: 28, sha: "21595f6dc00f4a876c07f1e974c190aa", godkjent: "2026-12-25" },
  PROFIL_SKRIPT: { antall: 5, sha: "6aae61c539439a44b445b7e3f35ae853", godkjent: "2026-12-25" },
  FILMORD: { antall: 18, sha: "aaa9d6364f2149b2ff1b36f759826399", godkjent: "2026-12-25" },
};

/** What the rules are about. Read as whole words or beginnings of words, whatever the case. */
export const FORBUDT = [
  /\bsmak/, /\baroma/, /\bduft/, /\bdeilig/, /\bnydelig/, /\bherlig/, /\bnyt\b/, /\bskål/, /\bkos(e|elig|er)?\b/, /\bmedalje/, /\bprisbelønt/, /\bbest(e)?\b/,
  /\d\s*%/, /\bprosent/, /\bvol\b/, /\bpromille/, /\bbarn/, /\bfamilie/, /\bdrikk(e)? (en|ett|et|med|opp)\b/, /\bflaske/, /\bglass/, /\betikett/, /\bpils\b/, /\bwhisky/, /\bgin\b/, /\bakevitt/, /\bkjøp (øl|sider|vin)/,
];
/** The only places those words may stand: the advice to the producer on what a picture must not show. */
const UNNTAK = new Set(["EKSEMPEL.eget.rammer.1.1"]);
/** Every sum of money in the texts: our own price, and an example of what a visit may cost. */
const BELOP = new Map([["PRODUSENT.far4", "0 kr"], ["EKSEMPEL.prisV", "250 kr"]]);

export function runOpplevagentBankpaaTeksterTests(opts: { log?: boolean } = {}): TestSummary {
  let passed = 0;
  let failed = 0;
  const failures: string[] = [];
  const ok = (cond: boolean, label: string, detail = ""): void => {
    if (cond) { passed++; if (opts.log) console.info(`  ✓ ${label}`); return; }
    failed++;
    failures.push(`✗ ${label}${detail ? ` — ${detail}` : ""}`);
    if (opts.log) console.info(`  ✗ ${label}${detail ? ` — ${detail}` : ""}`);
  };

  const all = alleBankpaaTekster();
  const groups = new Map<string, Array<[string, string]>>();
  for (const [id, text] of all) {
    const name = id.split(".")[0];
    groups.set(name, [...(groups.get(name) ?? []), [id, text]]);
  }
  for (const [name, texts] of groups) {
    const sha = crypto.createHash("sha256").update(JSON.stringify(texts), "utf8").digest("hex").slice(0, 32);
    const want = LISTE[name];
    ok(want?.sha === sha && want.antall === texts.length, `t1: ${name} is as on the list`, `${name}: { antall: ${texts.length}, sha: "${sha}", godkjent: null },`);
  }
  ok(Object.keys(LISTE).every((name) => groups.has(name)), "t1: every group on the list is in the file");
  ok(all.every(([, text]) => text === text.trim() && text !== "" && !/ {2}|&\w+;|<\/?\w/.test(text)), "t1: plain text, no markup",
    JSON.stringify(all.filter(([, text]) => text !== text.trim() || / {2}|&\w+;|<\/?\w/.test(text)).slice(0, 5)));

  const waiting = Object.entries(LISTE).filter(([, g]) => g.godkjent === null).map(([name]) => name);
  const fly = fs.readFileSync(path.join(__dirname, "../../fly.toml"), "utf8");
  for (const flag of BANKPAA_FLAGS) {
    const on = new RegExp(`^\\s*${flag}\\s*=\\s*['"]?(?:1|true)\\b`, "im").test(fly);
    ok(!on || waiting.length === 0, `t2: ${flag} is off in fly.toml while texts wait for approval`, waiting.join(", "));
  }

  const narrow = ["ol", "destillat", "sider"].filter((k) => !fs.existsSync(path.join(__dirname, `../bankpaa/film/${k}-b.mp4`)));
  ok(!/^\s*OPPLEVAGENT_HANDVERKSFILM_ENABLED\s*=\s*['"]?(?:1|true)\b/im.test(fly) || narrow.length === 0, "t2: the films are off in fly.toml until each is there in a wide version too", narrow.join(", "));

  const scripts = path.join(__dirname, "../bankpaa/js");
  for (const file of fs.readdirSync(scripts).filter((f) => f.endsWith(".js"))) {
    const code = fs.readFileSync(path.join(scripts, file), "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
    // A sentence or a Norwegian word in quotes. Selectors, names of events and attributes have neither capital and space nor æøå.
    const words = [...code.matchAll(/"([^"\n]*)"|'([^'\n]*)'|`([^`]*)`/g)].map((m) => m[1] ?? m[2] ?? m[3] ?? "")
      .filter((s) => /[æøåÆØÅ]/.test(s) || /^[A-Z][a-z]+ [a-z]+/.test(s));
    ok(words.length === 0, `t3: js/${file} has no words of its own`, JSON.stringify(words.slice(0, 5)));
  }

  for (const [id, text] of all) {
    const low = text.toLowerCase();
    const hits = UNNTAK.has(id) ? [] : FORBUDT.filter((r) => r.test(low)).map(String);
    if (hits.length) ok(false, `t4: ${id} keeps to the rules`, `${hits.join(" ")} in «${text}»`);
    const sums = [...text.matchAll(/\d+ kr/g)].map((m) => m[0]);
    if (sums.length || BELOP.has(id)) ok(sums.join() === BELOP.get(id), `t4: ${id} names the price it is known for`, text);
    if (/provisjon/.test(low)) ok(/minst 30 dager før/.test(text), `t4: ${id} speaks of commission only with the notice`, text);
  }
  ok(UNNTAK.size === [...UNNTAK].filter((id) => /^.*Ikke flasker, glass eller etiketter\.$/.test(all.find(([x]) => x === id)?.[1] ?? "")).length, "t4: the one exception says what a picture must not show");
  return { passed, failed, failures };
}

if (require.main === module) {
  const r = runOpplevagentBankpaaTeksterTests({ log: true });
  console.log(`\nopplevagent-bankpaa-tekster: ${r.passed} passed, ${r.failed} failed`);
  process.exit(r.failed ? 1 : 0);
}
