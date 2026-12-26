/**
 * rfb-listing-source.test.ts — Smak fra Vest (matarena.no) and Osteløypa as
 * listing sources (Daniel 2026-12-25). Pure functions and readListing() with an
 * injected page reader; no network, no DB. Both sites name other producers on
 * the same page, so the checks must see only the producer's own block.
 * (Bondens marked / Hanen registration: routes/admin-agents-register-listing.test.ts.)
 */

import * as src from "./rfb-listing-source";
import { isDirectoryHost } from "../routes/admin-agents-url-write";
import { RFB_WD_DIRECTORY_HOSTS } from "../routes/admin-rfb-website-discovery";
import { isHostedPlatformHost } from "./claim-domain-rule";
import { categoriesLackWebsiteCorroboration } from "./cross-source-validator";
import { buildListingEvidence, LISTING_SOURCE_TYPES, listingMainText, listingRefForAgent } from "./rfb-listing-evidence";
import { LISTING_RERUN_TAG_PREFIXES, matchesListingRerunTag } from "../agents/lokal-agent-verifier";

export interface TestSummary {
  passed: number;
  failed: number;
  failures: string[];
}

const MATARENA_PAGE = `<html><head><title>Testgard - Matarena</title></head><body>
<header id="grve-header"><nav><a href="/">Matarena</a></nav></header>
<article id="post-1" class="grve-single-porfolio post-1 portfolio type-portfolio"><h1>Testgard</h1>
<p>Fakta Sted: Testvegen 1 5912 Seim Tlf. 911 11 111 post@testgard.no</p><p>Vi sel honning frå garden, saman med Granne Gard.</p></article>
<footer id="grve-footer"><article class="grve-isotope-item"><h2>Nabo Gard</h2><p>Tlf. 922 22 222 nabo@example.com</p></article></footer>
</body></html>`;

const OSTELOYPA_JSON = JSON.stringify([
  { name: "Test Ysteri", address: "Støl&nbsp;veien 2, 3580 Geilo", phone: "933 33 333", email: "test.ysteri@gmail.com", text: "<p>Kvit &amp; brun geitost p&aring; st&oslash;len. Sj&aring; &quot;Granne Støl&quot;</p><script>x()</script>", web: null },
  { name: "Nabo Støl", address: "Annen vei 3", phone: "944 44 444", email: "nabo@gmail.com", text: "Rømme" },
  { name: "Dobbel Gard", phone: "1" },
  { name: "Dobbel gard", phone: "2" },
  { address: "uten navn" },
]);

export async function runRfbListingSourceTests(opts: { log?: boolean } = {}): Promise<TestSummary> {
  let passed = 0;
  let failed = 0;
  const failures: string[] = [];
  const eq = (a: unknown, b: unknown, label: string) => {
    const ok = JSON.stringify(a) === JSON.stringify(b);
    if (ok) passed++;
    else {
      failed++;
      failures.push(`✗ ${label}\n    expected: ${JSON.stringify(b)}\n    actual:   ${JSON.stringify(a)}`);
    }
    if (opts.log) console.log(`  ${ok ? "ok" : "✗"} ${label}`);
  };

  const MAT = "https://matarena.no/portfolio/testgard/";
  const OST = "https://www.osteloypa.no/produsenter/#test-ysteri";

  // URL forms
  eq(src.parseListingUrl("https://www.matarena.no/portfolio/testgard"), { kind: "smakfravest", url: MAT }, "parse: Smak fra Vest, canonical form");
  eq(src.parseListingUrl("https://osteloypa.no/produsenter#test-ysteri"), { kind: "osteloypa", url: OST }, "parse: Osteløypa entry, canonical form");
  eq(src.parseListingUrl(MAT)?.url, MAT, "parse: Smak fra Vest canonical is stable");
  eq(src.parseListingUrl(OST)?.url, OST, "parse: Osteløypa canonical is stable");
  for (const bad of [
    "https://www.osteloypa.no/produsenter/", "https://www.osteloypa.no/produsenter/#", "https://www.osteloypa.no/produsenter/#Test Ysteri",
    "https://www.osteloypa.no/om/#test-ysteri", "https://www.osteloypa.no/produsenter/?x=1#test-ysteri", "http://www.osteloypa.no/produsenter/#test-ysteri",
    "https://matarena.no/portfolio/testgard/#x", "https://matarena.no/produsenter/testgard/", "https://matarena.no/", "https://evil-matarena.no/portfolio/testgard/",
    "https://hanen.no/bedrift/testgard/#x", "https://bondensmarked.no/produsenter/testgard#x",
  ]) eq(src.parseListingUrl(bad), null, `parse: rejects ${bad}`);

  // readListing: what is fetched, and only the producer's own block comes back
  const reads: { url: string; accept?: string; allowNonHtmlBody?: boolean }[] = [];
  const reader = (body: string, finalUrl?: string) => async (url: string, o: any) => {
    reads.push({ url, accept: o?.accept, allowNonHtmlBody: o?.allowNonHtmlBody });
    return { ok: true as const, html: body, finalUrl: finalUrl ?? url };
  };
  const mat = await src.readListing(MAT, reader(MATARENA_PAGE));
  eq(mat.ok, true, "Smak fra Vest: read");
  const matHtml = mat.ok ? mat.html : "";
  eq(src.listingShowsProducer(matHtml, "Testgard", "smakfravest"), true, "Smak fra Vest: the producer is shown");
  eq(src.listingShowsProducer(MATARENA_PAGE, "Nabo Gard", "hanen"), true, "fixture: the raw page names a neighbour too");
  eq(src.listingShowsProducer(matHtml, "Nabo Gard", "smakfravest"), false, "Smak fra Vest: a neighbour in the footer is not this page's producer");
  eq([matHtml.includes("Granne Gard"), src.listingShowsProducer(matHtml, "Granne Gard", "smakfravest")], [true, false], "Smak fra Vest: a neighbour the text mentions is not this page's producer");
  eq([src.listingShowsPhone(matHtml, "+47 911 11 111"), src.listingShowsPhone(matHtml, "922 22 222")], [true, false], "Smak fra Vest: only the producer's phone");
  eq([src.listingShowsEmail(matHtml, "post@testgard.no"), src.listingShowsEmail(matHtml, "nabo@example.com")], [true, false], "Smak fra Vest: only the producer's e-mail");
  eq(listingMainText(matHtml).includes("Vi sel honning"), true, "Smak fra Vest: evidence text is the producer's");
  eq(await src.readListing(MAT, reader("<html><body><p>Testgard</p></body></html>")), { ok: false, detail: "listing_format_unknown" }, "Smak fra Vest: a page without the block gives nothing");
  const related = MATARENA_PAGE.replace('"grve-single-porfolio post-1', '"grve-single-porfolio-related post-1');
  for (const [html, why] of [[related, "a class that only starts alike"], [`<!-- ${MATARENA_PAGE} -->`, "a block inside a comment"]] as const) {
    eq(src.smakFraVestBlock(html), null, `Smak fra Vest: ${why} is not the block`);
  }
  eq(await src.readListing(MAT, reader(MATARENA_PAGE, "https://matarena.no/portfolio/testgard-2/")), { ok: false, detail: "redirected_to_other_page" }, "Smak fra Vest: an old slug that redirects is not a second listing URL");
  eq((await src.readListing(MAT, reader(MATARENA_PAGE, "https://www.matarena.no/portfolio/testgard"))).ok, true, "Smak fra Vest: www and the last slash do not matter");
  eq(await src.readListing(MAT, reader(MATARENA_PAGE, "https://example.com/")), { ok: false, detail: "redirected_off_listing_host" }, "Smak fra Vest: a redirect off the site gives nothing");

  reads.length = 0;
  const ost = await src.readListing(OST, reader(OSTELOYPA_JSON));
  eq(reads, [{ url: "https://www.osteloypa.no/Umbraco/Api/ProducerApi/GetProducers?lang=nb", accept: "application/json", allowNonHtmlBody: true }], "Osteløypa: reads the map's own JSON once");
  const ostHtml = ost.ok ? ost.html : "";
  eq(ostHtml, "<main><h1>Test Ysteri</h1><p>Støl veien 2, 3580 Geilo</p><p>933 33 333</p><p>test.ysteri@gmail.com</p><p>Kvit &amp; brun geitost på stølen. Sjå &quot;Granne Støl&quot; x()</p></main>", "Osteløypa: one entry as a small page, tags out, text escaped");
  eq([src.listingShowsProducer(ostHtml, "Test Ysteri", "osteloypa"), src.listingShowsProducer(ostHtml, "Nabo Støl", "osteloypa")], [true, false], "Osteløypa: only this producer is shown");
  eq([ostHtml.includes("Granne Støl"), src.listingShowsProducer(ostHtml, "Granne Støl", "osteloypa")], [true, false], "Osteløypa: a neighbour the text mentions is not this entry's producer");
  eq([src.listingShowsPhone(ostHtml, "93333333"), src.listingShowsPhone(ostHtml, "94444444")], [true, false], "Osteløypa: only this producer's phone");
  for (const [slug, why] of [["finnes-ikke", "unknown entry"], ["dobbel-gard", "two entries with the same name"]] as const) {
    eq(await src.readListing(`https://www.osteloypa.no/produsenter/#${slug}`, reader(OSTELOYPA_JSON)), { ok: false, detail: "listing_block_not_found" }, `Osteløypa: ${why} gives nothing`);
  }
  for (const body of ["<html>nede</html>", '{"feil":true}', "[]", '[{"feil":1}]']) {
    eq(await src.readListing(OST, reader(body)), { ok: false, detail: "listing_format_unknown" }, `Osteløypa: ${body} is not the list, which says nothing about the entry`);
  }
  eq(src.osteloypaBlock([{ name: "A <b>x</b>", text: "&lt;img src=x onerror=1&gt;" }], "a-b-x-b"), "<main><h1>A x</h1><p>&amp;lt;img src=x onerror=1&amp;gt;</p></main>", "Osteløypa: an encoded tag stays text");

  // Bondens marked and Hanen are read as before: the whole page.
  reads.length = 0;
  eq(await src.readListing("https://hanen.no/bedrift/testgard/", reader("<html>hele siden</html>")), { ok: true, html: "<html>hele siden</html>" }, "Hanen: the page unchanged");
  eq(reads, [{ url: "https://hanen.no/bedrift/testgard/" }], "Hanen: plain page read");
  eq(await src.readListing(MAT, async () => ({ ok: false as const, reason: "timeout" })), { ok: false, detail: "timeout" }, "a failed read keeps its reason");

  // The lists' own addresses are never a producer's
  for (const d of ["matarena.no", "smakfravest.no", "osteloypa.no", "post.osteloypa.no", "hanen.no", "bondensmarked.no"]) eq(src.isUmbrellaEmailDomain(d), true, `umbrella e-mail domain: ${d}`);
  eq(src.isUmbrellaEmailDomain("testgard.no"), false, "umbrella e-mail domain: a farm's own is not");

  // Provenance and the verifier know both kinds
  eq([...LISTING_SOURCE_TYPES].sort(), ["bondensmarked_listing", "hanen_listing", "osteloypa_listing", "smakfravest_listing"], "source types");
  for (const url of [MAT, OST]) {
    const tags = JSON.stringify(["source:x", src.listingUrlTag(url)]);
    eq(listingRefForAgent("", tags)?.url, url, `evidence: finds ${url} from the tag`);
    eq(matchesListingRerunTag(tags), true, `verifier: selects ${url}`);
  }
  // An answer we cannot read does not take a verified profile down; a missing entry does.
  const evidence = (detail: string) => buildListingEvidence({ listing: src.parseListingUrl(OST)!, producer_name: "Test Ysteri" }, { listingFetch: async () => ({ ok: false, detail }) });
  eq([(await evidence("listing_format_unknown")).blocked, (await evidence("listing_block_not_found")).blocked], [true, undefined], "evidence: unknown format is not a removed listing");

  // Categories the listing shows count for the profile, as for the two older kinds.
  for (const [kind, url] of [["smakfravest", MAT], ["osteloypa", OST]] as const) {
    const rec = (value: string) => [{ value, source_type: src.LISTING_SOURCE_TYPE[kind], source_url: url, fetched_at: "2026-12-25T00:00:00Z" }];
    const cats = JSON.stringify(["dairy"]);
    eq(categoriesLackWebsiteCorroboration(cats, JSON.stringify({ listing_source: rec(url), categories: rec(cats) })), false, `categories: a ${kind} listing counts`);
  }

  // Neither site is ever a producer's own website.
  for (const url of [MAT, "https://www.osteloypa.no/produsenter/"]) {
    const host = new URL(url).hostname.replace(/^www\./, "");
    eq([isDirectoryHost(url), RFB_WD_DIRECTORY_HOSTS.has(host), isHostedPlatformHost(host)], [true, true, true], `not an own website: ${host}`);
  }
  eq(LISTING_RERUN_TAG_PREFIXES.length, 4, "verifier: one prefix per kind");
  return { passed, failed, failures };
}

if (require.main === module) {
  runRfbListingSourceTests({ log: true }).then((r) => {
    console.log(`\nrfb-listing-source: ${r.passed} passed, ${r.failed} failed`);
    if (r.failed) { console.log(r.failures.join("\n")); process.exit(1); }
    process.exit(0);
  });
}
