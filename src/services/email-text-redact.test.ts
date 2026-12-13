/**
 * email-text-redact.test.ts — dev-request
 * 2026-09-09-epost-eksponering-skjerming-mot-masseinnhosting, slice S-A6a
 * («fritekst»): the pure helper that takes e-mail addresses out of a
 * profile's free text (services/email-text-redact.ts).
 *
 *   A   plain addresses: replaced, the prose around them kept
 *   M   mailto: links (with a ?subject= query) go as a whole
 *   U   Unicode letters, subdomains, plus tags, upper case
 *   P   punctuation around an address stays (trailing «.», «,», «)», «>»)
 *   F   not addresses: no «@», «@» alone, a handle, «kl. 10@11.30», a TLD
 *       of one letter or digits — unchanged and the same value
 *   S   same value / same object when nothing changes; non-strings as given
 *   H   HTML: the placeholder has nothing escapeHtml changes, so redacting
 *       raw text and escaping after gives no address and no broken entity
 *   R   a long text without an address is scanned quickly (no backtracking)
 *
 * Standalone: npx tsx src/services/email-text-redact.test.ts
 * Wired into tests/test.ts via runEmailTextRedactTests().
 */

import { EMAIL_TEXT_PLACEHOLDER, containsEmailAddress, redactEmailsInText, withEmailsRedactedIn } from "./email-text-redact";

export interface TestSummary {
  passed: number;
  failed: number;
  failures: string[];
}

export async function runEmailTextRedactTests(opts: { log?: boolean } = {}): Promise<TestSummary> {
  const log = opts.log ?? false;
  let passed = 0;
  let failed = 0;
  const failures: string[] = [];
  const ok = (cond: boolean, label: string) => {
    if (cond) { passed++; if (log) console.log(`  ok ${label}`); }
    else { failed++; failures.push(`✗ ${label}`); if (log) console.log(`  ✗ ${label}`); }
  };
  const eq = (actual: unknown, expected: unknown, label: string) =>
    ok(JSON.stringify(actual) === JSON.stringify(expected), `${label} (expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)})`);
  const P = EMAIL_TEXT_PLACEHOLDER;

  // ── A: plain addresses ────────────────────────────────────────────────
  eq(redactEmailsInText("Kontakt oss på post@gard.no for bestilling."), `Kontakt oss på ${P} for bestilling.`, "A1: one address in a sentence");
  eq(redactEmailsInText("post@gard.no"), P, "A2: the text is only an address");
  eq(redactEmailsInText("Skriv til a@b.no eller c.d@e.com"), `Skriv til ${P} eller ${P}`, "A3: two addresses");
  eq(redactEmailsInText("Linje 1\npost@gard.no\nLinje 3"), `Linje 1\n${P}\nLinje 3`, "A4: on its own line, line breaks kept");

  // ── M: mailto: ────────────────────────────────────────────────────────
  eq(redactEmailsInText("Send en <a href=\"mailto:post@gard.no\">e-post</a>"), `Send en <a href="${P}">e-post</a>`, "M1: mailto: link in markup goes as a whole");
  eq(redactEmailsInText("mailto:post@gard.no?subject=Bestilling%20egg&body=Hei"), P, "M2: mailto: with a query goes with its query");
  eq(redactEmailsInText("MAILTO:Post@Gard.NO"), P, "M3: MAILTO in upper case");
  eq(redactEmailsInText("mailto://post@gard.no"), P, "M4: mailto:// form");

  // ── U: shapes of addresses ───────────────────────────────────────────
  eq(redactEmailsInText("ola@gård.no"), P, "U1: Unicode letter in the domain");
  eq(redactEmailsInText("bjørn.ås@example.no"), P, "U2: Unicode letters in the local part");
  eq(redactEmailsInText("x+tag@mail.sub.example.co.uk"), P, "U3: plus tag and subdomains");
  eq(redactEmailsInText("POST@GARD.NO"), P, "U4: upper case");
  eq(redactEmailsInText("ola_nordmann-1%x@gard-2.no"), P, "U5: _ - % and digits");

  // ── P: punctuation around an address ─────────────────────────────────
  eq(redactEmailsInText("Mail: post@gard.no."), `Mail: ${P}.`, "P1: trailing full stop stays");
  eq(redactEmailsInText("(post@gard.no)"), `(${P})`, "P2: parentheses stay");
  eq(redactEmailsInText("<post@gard.no>, neste"), `<${P}>, neste`, "P3: angle brackets and comma stay");
  eq(redactEmailsInText("«post@gard.no»"), `«${P}»`, "P4: guillemets stay");

  // ── F: not addresses ──────────────────────────────────────────────────
  for (const [i, text] of [
    "Ingen adresse her, bare tekst.",
    "Følg oss @gardsbutikken på Instagram",
    "Åpent kl. 10@11.30 på lørdager",
    "post@localhost",
    "post@gard.n",
    "post@gard.123",
    "@ alene",
    "a @ b.no",
  ].entries()) {
    const r = redactEmailsInText(text);
    ok(r === text, `F${i + 1}: ${JSON.stringify(text)} is unchanged (got ${JSON.stringify(r)})`);
    ok(!containsEmailAddress(text), `F${i + 1}b: containsEmailAddress(${JSON.stringify(text)}) is false`);
  }
  ok(containsEmailAddress("se post@gard.no") && containsEmailAddress("mailto:a@b.no"), "F9: containsEmailAddress finds an address and a mailto:");
  ok(containsEmailAddress("se post@gard.no") && containsEmailAddress("se post@gard.no"), "F10: containsEmailAddress is stable across calls (no lastIndex carry-over)");

  // ── S: same value / object ────────────────────────────────────────────
  {
    const s = "Gården ligger ved fjorden.";
    ok(redactEmailsInText(s) === s, "S1: a text without an address is the same value");
    eq([redactEmailsInText(null), redactEmailsInText(undefined), redactEmailsInText(""), redactEmailsInText(42)], [null, undefined, "", 42], "S2: null, undefined, empty and a number come back as given");
    const o = { id: "1", about: "Ingen adresse.", description: null };
    ok(withEmailsRedactedIn(o, ["about", "description", "missing"]) === o, "S3: an object with nothing to replace is the same object");
    const o2 = { id: "1", epost: null, om_oss: "Skriv til post@klinikk.no.", navn: "K" };
    const r2 = withEmailsRedactedIn(o2, ["om_oss"]);
    ok(r2 !== o2 && o2.om_oss === "Skriv til post@klinikk.no.", "S4: a changed object is a copy; the input is not mutated");
    eq(Object.keys(r2), ["id", "epost", "om_oss", "navn"], "S5: keys keep their order");
    eq(r2.om_oss, `Skriv til ${P}.`, "S6: the named key is redacted");
    const o3 = { about: "post@a.no", other: "post@b.no" };
    eq(withEmailsRedactedIn(o3, ["about"]), { about: P, other: "post@b.no" }, "S7: only the named keys are touched");
    ok(!("missing" in withEmailsRedactedIn(o2, ["missing", "om_oss"])), "S8: an absent key stays absent");
  }

  // ── H: HTML escaping after redaction ──────────────────────────────────
  {
    const esc = (t: string) => t.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
    ok(esc(P) === P, "H1: the placeholder has no character HTML escaping changes");
    const raw = `Bestill på <b>post@gard.no</b> & «mailto:post@gard.no?subject=a&b=c»`;
    const html = esc(redactEmailsInText(raw));
    ok(!html.includes("@") && html.includes("&amp;") && html.includes("&lt;b&gt;"), `H2: redact then escape -> no address, other escaping intact (${html})`);
    ok(JSON.stringify(P) === `"${P}"`, "H3: the placeholder needs no JSON escaping");
    ok(!/[\\,;]/.test(P), "H4: the placeholder has no vCard-escaped character");
  }

  // ── R: performance on hostile input ───────────────────────────────────
  {
    const long = "a".repeat(50_000) + "@" + "b.".repeat(20_000) + "1";
    const t0 = Date.now();
    redactEmailsInText(long);
    redactEmailsInText("x".repeat(100_000));
    redactEmailsInText(("a.".repeat(5_000) + "@").repeat(10));
    ok(Date.now() - t0 < 2000, `R1: long hostile texts are handled in well under 2 s (${Date.now() - t0} ms)`);
  }

  return { passed, failed, failures };
}

if (require.main === module) {
  runEmailTextRedactTests({ log: true }).then((r) => {
    console.log(`\n${r.passed} passed, ${r.failed} failed`);
    for (const f of r.failures) console.log(f);
    process.exit(r.failed > 0 ? 1 : 0);
  });
}
