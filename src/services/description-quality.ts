// ─── description-quality — dev-request 2026-07-04-rfb-datakvalitet item 1 ─────
//
// RENDER-TIME GUARD ONLY. This module does not touch the DB, does not queue
// re-enrichment, and does not backfill anything — it mirrors the incremental
// scoping used by item 3 (contact-normalizer.isDisplayablePhone): a pure,
// conservative predicate that every display/output call site consults before
// showing `agent.description` / `knowledge.about` to a human or an AI agent.
//
// WHY THIS EXISTS
// ───────────────
// The build-quality DoD's richness gate only checks length (egen-kilde-
// beskrivelse ≥120 tegn), so scraped page chrome that happens to be long
// enough sails through as if it were a real description. Live example
// (Homme Gård, Øvrebø — the case that triggered this dev-request):
//   "Skip to content Homme 8, 4715 Øvrebø 41360545 john@hommegaard.no
//    Facebook-f Instagram Forside Gårdsutsalg Produksjon … Meny …"
// That is nav-menu boilerplate + a contact block dumped by the scraper,
// not a description — but it is 140+ characters, so it passed.
//
// SAFETY POSTURE (read before changing the heuristics)
// ──────────────────────────────────────────────────────
// Bias toward NOT flagging normal prose. A false positive here just means a
// perfectly fine description gets replaced by the same category-line/generic
// fallback every call site already uses when a description is *missing* —
// mildly worse copy, never wrong data. A false negative lets a rendering
// annoyance (nav junk) through — also not a guardrail-tier failure (unlike
// wrong_contact_rate, which governs phone/address correctness). So the bar
// here is "reasonably conservative", not "zero false positives/negatives".
// Each rule below is deliberately narrow (an unambiguous boilerplate/nav
// signal, or several weaker nav-word signals *clustered together*) rather
// than penalizing any single normal-sounding word in isolation.

import { containsOrganicClaim, isDebioVerifiedValue, isOrganicListEntry, stripOrganicFromEntry } from "./organic-claims";

// Strong, near-unambiguous nav/menu tokens that legitimately show up on
// scraped nav bars and skip-links, but essentially never as ordinary words
// in a farm/producer self-description written in flowing prose. Used for
// the opening segment" signal — general words like "kontakt"/"produkter"
// are excluded here because they are common enough in normal prose
// ("Vi selger produkter rett fra gården") that clustering them would risk
// false positives; the words below are near-exclusively menu-label tokens.
const STRONG_NAV_TOKENS = [
  "forside", "meny", "produksjon", "facebook-f", "instagram", "gårdsutsalg",
];

// Broader nav-word list used only for the word-density ratio (signal 4
// below); this one DOES include generic-sounding menu labels because it is
// gated by a density threshold over the whole opening segment, not a raw
// substring match. Single tokens only (the density check below matches word
// by word) — multi-word labels like "Om oss" are intentionally left out
// since a bigram can't be matched by the per-word scan, and splitting it
// into "om"/"oss" would flag two extremely common, unrelated Norwegian
// words ("om" = about/if, "oss" = us).
const DENSITY_NAV_WORDS = [
  "forside", "kontakt", "meny", "produkter", "tjenester", "nyheter", "blogg",
];

// Matches an email address anywhere in the string.
const EMAIL_RE = /[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/i;

// Matches a Norwegian phone-number-shaped substring: 8 digits, optionally
// grouped/spaced/dashed, with an optional +47/0047 prefix. Deliberately
// loose (this is a "does this look like a phone number" scan for the junk
// heuristic, NOT the strict validator in contact-normalizer.ts).
const PHONE_SHAPE_RE = /(?:\+?47[\s-]?)?(?:\d[\s-]?){8}/;

/**
 * Heuristically detect scraped website boilerplate/nav junk masquerading as
 * a real agent description. See module doc comment for the safety posture.
 *
 * Any ONE of the following is treated as a strong-enough signal on its own:
 *   0. looksLikeCodeArtifact(text) below returns true — a DIFFERENT failure
 *      mode (raw scraped JS/markup, not nav-menu boilerplate) that gets its
 *      own detector with its own, freer safety posture (see that function's
 *      doc comment for why). Folded into this predicate as an additional
 *      early rule so every existing isJunkDescription() call site picks it
 *      up automatically — see that function's own module note for the
 *      dev-request this rule was added for.
 *   1. Contains the classic screen-reader skip-link text ("Skip to content" /
 *      "Hopp til innhold").
 *   2. Several distinct STRONG_NAV_TOKENS (menu labels like "Forside",
 *      "Meny", "Produksjon", "Facebook-f", "Instagram", "Gårdsutsalg")
 *      appear clustered within the first ~200 characters (>=3 distinct
 *      tokens = "clustered").
 *   3. The "contact block dumped as description" pattern: an email address
 *      AND a phone-number-shaped substring AND a social-platform name
 *      ("facebook"/"instagram") all within the first ~150 characters.
 *   4. High nav-word density in the opening segment: >=4 occurrences of
 *      DENSITY_NAV_WORDS AND those words make up more than ~18% of the
 *      opening segment's word count (guards against one-off mentions like
 *      "Følg oss på Facebook og Instagram!" at the end of otherwise-normal
 *      prose, which should NOT flag — see borderline test cases).
 *
 * Examples (see tests/test.ts "description-junk-guard" section for the full
 * table, including the exact borderline calls made and why):
 *   - Homme Gård junk string above           -> true  (rules 1, 2 and 3 all fire)
 *   - "Vi driver med økologisk grønnsaks-
 *      dyrking og selger direkte fra gården
 *      hver lørdag."                          -> false (plain prose, no signals)
 *   - "Følg oss på Facebook og Instagram for
 *      oppdateringer! Vi selger egg, honning
 *      og bær rett fra gårdsbutikken."         -> false (mentions Facebook/
 *      Instagram once each, no email/phone/nav-menu clustering — judgement
 *      call: a single social-media call-to-action inside otherwise normal
 *      prose is common and NOT junk on its own)
 */
export function isJunkDescription(text: string | null | undefined): boolean {
  if (!text || typeof text !== "string") return false;
  const trimmed = text.trim();
  if (!trimmed) return false;

  // Rule -1: the value is nothing but an internal pipeline note (Daniel
  // 2026-09-03, "Interne notater skal ikke vises") — e.g. "Importert fra
  // Hanen-medlemslisten — venter på verifisering", which is the ENTIRE
  // description on several live producers. Reporting it as junk here makes
  // every existing display guard suppress it with no new call site.
  // A note APPENDED to real prose is deliberately NOT junk: that case keeps
  // the prose and loses only the note, via stripInternalNotes() at the
  // render sites. See the internal-note section at the end of this file.
  if (stripInternalNotes(trimmed) === "") return true;

  // Rule 0: scraped JS/markup code artifact (dev-request 2026-08-24-
  // produsentbeskrivelser-skrapt-js-opprydding) — a DIFFERENT failure mode
  // from the nav-boilerplate rules below, checked FIRST via its own
  // dedicated, freer-threshold detector (see looksLikeCodeArtifact's doc
  // comment further down this file for the full rationale/signal classes).
  if (looksLikeCodeArtifact(trimmed)) return true;

  // Rule 0b: gambling/"theme spam" copied from a hijacked or lapsed producer
  // domain (dev-request 2026-09-16-kaprede-produsentdomener-kasino-spam-i-
  // beskrivelser) — see looksLikeThemeSpam's doc comment at the end of this
  // file. Checked here, before the nav rules, so every existing display call
  // site (lokal_search/lokal_info, producer pages, GET /agents, llms-full)
  // suppresses it with no new wiring.
  if (looksLikeThemeSpam(trimmed)) return true;

  const lower = trimmed.toLowerCase();
  const opening200 = lower.slice(0, 200);
  const opening150 = lower.slice(0, 150);

  // Rule 1: classic skip-link boilerplate, anywhere (it's never legitimate
  // prose no matter where in the string it lands).
  if (lower.includes("skip to content") || lower.includes("hopp til innhold")) {
    return true;
  }

  // Rule 2: clustered strong nav tokens in the opening segment.
  const distinctStrongTokens = new Set(
    STRONG_NAV_TOKENS.filter((tok) => opening200.includes(tok))
  );
  if (distinctStrongTokens.size >= 3) return true;

  // Rule 3: contact-block-dumped-as-description — email + phone-shape +
  // social-platform name, all within the opening 150 chars.
  const hasEmail = EMAIL_RE.test(opening150);
  const hasPhoneShape = PHONE_SHAPE_RE.test(opening150);
  const hasSocial = opening150.includes("facebook") || opening150.includes("instagram");
  if (hasEmail && hasPhoneShape && hasSocial) return true;

  // Rule 4: nav-word density in the opening segment.
  const words = opening200.split(/\s+/).filter(Boolean);
  if (words.length >= 6) {
    let navWordCount = 0;
    for (const w of words) {
      const clean = w.replace(/[^\p{L}\d-]/gu, "");
      if (DENSITY_NAV_WORDS.includes(clean)) navWordCount++;
    }
    const density = navWordCount / words.length;
    if (navWordCount >= 4 && density > 0.18) return true;
  }

  return false;
}

// ─── looksLikeCodeArtifact — scraped JS/CMS-bootstrap code in a description ─
//
// dev-request 2026-08-24-produsentbeskrivelser-skrapt-js-opprydding. A THIRD
// failure mode in this module (distinct from isJunkDescription's nav-
// boilerplate above and looksTruncatedMidWord's cut-mid-word slice below): a
// scraped page's raw <script>/CMS-bootstrap JavaScript landed verbatim in
// `agents.description` instead of being stripped. Root cause (confirmed in
// code, not assumed): the automatic enrichment sweep (search-enrich.ts)
// ALWAYS strips <script>/<style>/<noscript>/<template> before ever storing
// text (extractVisibleText/extractProseText) — it structurally cannot
// produce this defect. The actual unsanitized write path is
// `PATCH /api/marketplace/agents/:id` (marketplace.ts), which — before this
// dev-request — had NO validation on `description` at all before writing;
// this is also the exact path `lokal-agent-enrichment` documents for manual/
// agent-driven enrichment (an agent reads a producer's site and PATCHes in
// its own composed text). Live example that triggered this: "Helios
// Trondheim" (found via `lokal_search` "økologiske grønnsaker Trøndelag")
// had a description that was a wall of scraped Squarespace bootstrap JS.
//
// SAFETY POSTURE — deliberately FREER than isJunkDescription() above, not
// copied from it. isJunkDescription's nav-word signals can each appear as an
// ordinary word in real Norwegian prose ("produkter", "kontakt"), so that
// detector needs clustering/density thresholds to stay conservative. Real
// executable JS syntax (a literal `<script>` tag, `function(){...}`,
// `var x = 1;`, a minified brace/semicolon density) is, by contrast,
// practically NEVER legitimate content in a farm/producer self-description —
// nobody writes "function(){var a=1;}" as prose. So this detector can fire on
// a single unambiguous signal (a literal script/style tag) OR on just two
// independently-weaker signal CLASSES together, instead of the heavier
// clustering isJunkDescription needs. Still THRESHOLD- and CLASS-based, never
// a single keyword match — Daniel's explicit requirement: a description that
// merely NAMES a technology in flowing prose, e.g. "Vi bruker moderne
// teknologi og JavaScript-baserte verktøy i gårdsdriften vår", must NOT flag;
// only actual code SYNTAX does. (This is a stronger guard than
// GENERIC_ABOUT_MARKERS's single-word "javascript" check in
// search-enrich.ts:1279-1284, which catches only the word, never the syntax
// — that check is not reused here.)
//
// Five independent signal classes (reworked post-review — round 1 shipped
// with only classes 2-4 below plus the <script>/<style> class; an
// independent code-reviewer then actually RAN the detector against 5
// extremely common real-world bootstrap/analytics snippets — WordPress
// `_wpemojiSettings`, a Google Tag Manager snippet, a jQuery
// `$(document).ready(...)` theme inline script, a Shopify `Shopify.shop`/
// `Shopify.locale` bootstrap, and a Next.js hydration payload
// (`self.__next_f.push(...)`) — and found all 5 were FALSE NEGATIVES. Root
// cause the reviewer traced in class 3 below: real minified/bundled JS from
// Terser/UglifyJS downlevels almost everything to `var` alone, so a class
// that required 2 DISTINCT declaration keywords (var/let/const) could
// structurally never reach its own threshold on realistic minified code, and
// classes 2/4 alone were not consistently enough either. Fixed two ways at
// once, deliberately not just special-cased for the 5 named snippets:
//   - class 1b below (new): known-ubiquitous provider/CMS bootstrap
//     signatures that are unambiguous alone, the same posture the literal
//     `<script>` tag already had in class 1 — nobody writes
//     "_wpemojiSettings" or "self.__next_f.push(...)" as prose either.
//   - class 3 below (reworked): the "assignment activity" half now accepts
//     var-only minified shapes (repeated `var x =` declarations, or an IIFE
//     wrapper), not only >=2 DISTINCT keywords.
//
//   1. UNAMBIGUOUS ALONE: a literal `<script`/`</script>`/`<style` tag
//      substring anywhere in the text — enough on its own (mirrors
//      isJunkDescription's rule-1 skip-link pattern: real code markup is
//      never legitimate prose no matter where it lands).
//   1b. UNAMBIGUOUS ALONE: a known-ubiquitous provider/CMS bootstrap
//      signature — `_wpemojiSettings` (WordPress), `dataLayer` together with
//      a `gtag(`/`ga(` call (Google Tag Manager/Analytics), `Shopify.shop`/
//      `Shopify.locale` (Shopify storefront bootstrap), `__next_f.push`
//      (Next.js App Router hydration payload), a jQuery/`$`
//      `(document).ready(` call (classic theme inline script), or
//      `Y.Squarespace`/`Static.SQUARESPACE_CONTEXT` (Squarespace storefront
//      bootstrap — moved here from class 2 on 2026-08-25 after the live
//      Helios Trondheim description, the actual case that motivated this
//      whole detector, was found to still slip through with it in the
//      weaker class: a real `SQUARESPACE_CONTEXT` payload is a large,
//      mostly-flat JSON literal that typically has neither the brace
//      density of class 4 nor the function/assignment shape of class 3, so
//      requiring a companion class structurally under-catches it). Same
//      unambiguous-alone posture as class 1 — these are provider-specific
//      code tokens, structurally impossible to appear in Norwegian
//      producer prose, so no second class is required.
//   2. CMS/framework bootstrap tokens: `window.<name>` followed by `.`/`(`,
//      `document.<name>` followed by `.`/`(` (anchored the same way as the
//      `window.` check — a bare "document.pdf"/"document.docx" mention
//      must NOT contribute; the identifier immediately after `document.`
//      must itself be immediately followed by `.` or `(`, i.e. an actual
//      member-access/call shape), `!function(`, `typeof exports`. Any one of
//      these makes this ONE class true (not one class per token) — several
//      appearing together still only counts once here.
//   3. JS-syntax density: `function(`/`function (` present AND semicolon
//      density over the whole string > 1.5 per 100 chars AND some
//      "assignment activity" — now ANY of: (a) >=2 DISTINCT declaration
//      keywords among var/let/const, each followed by `=` (source mixing
//      declaration forms), (b) >=2 REPEATED `var <name> =` declarations
//      (the var-only minified shape most Terser/UglifyJS output actually
//      produces), (c) an IIFE wrapper shape `(function(...){...})(...)`
//      (the single most common minified-bundle wrapper, present regardless
//      of which declaration keyword the body uses), or (d) a UNARY-operator
//      IIFE wrapper shape `!function(...){...}(...)` (also `+function(`/
//      `-function(`/`~function(`) — the classic Facebook-Pixel-bootstrap
//      form, used instead of the parenthesized form to avoid ASI hazards
//      when the expression opens a statement. All three of
//      function()-present / assignment-activity / semicolon-density must
//      hold together — this is what keeps a sentence merely naming
//      "function" or "variabel" from flagging on its own.
//   4. Brace density: `{`/`}` count >= 4 AND > 2.0 per 100 chars (minified-
//      JS shape) over a string of at least 40 chars — Norwegian prose
//      essentially never contains curly braces at all, so this stays
//      conservative even at a low absolute threshold.
// Flags true when class 1 or 1b fires alone, OR when >=2 of classes {2,3,4}
// fire together — never on any single one of classes 2-4 alone.
//
// Examples (see tests/test.ts "description-junk-guard" section for the full
// table, including the 5 real-world snippets named above):
//   - The real live Helios Trondheim text that motivated this detector,
//     captured verbatim via `lokal_info` 2026-08-25 (not a same-shape
//     stand-in): `Grønn Guide Trondheim Static = window.Static || {};
//     Static.SQUARESPACE_CONTEXT = {"betaFeatureFlags":
//     ["supports_versioned_template_assets","campaigns_merch_state", …]`
//     -> true (class 1b [`Static.SQUARESPACE_CONTEXT`] alone, unambiguous —
//     this string has only 3 braces and no function()/assignment shape, so
//     it would NOT have fired at all under the old class-2-only placement;
//     see tests/test.ts for the full byte-for-byte fixture)
//   - A generic minified-JS shape like
//     `function(){var a=1;var b=2;let c=3;const d=4;if(a){b=c;}return
//     a+b+c+d;}` -> true (class 3 [JS-syntax density] + class 4 [brace
//     density] both fire, no CMS tokens needed)
//   - A WordPress-shaped `window._wpemojiSettings = {...}; !function(window,
//     document,navigator){var Util,i,tests;...}(window,document,navigator);`
//     -> true (class 1b [`_wpemojiSettings`] alone, unambiguous)
//   - A GTM-shaped `window.dataLayer = window.dataLayer || [];
//     function gtag(){dataLayer.push(arguments);} gtag('js', new Date());`
//     -> true (class 1b [`dataLayer` + `gtag(`] alone, unambiguous)
//   - A jQuery theme inline script `$(document).ready(function() {
//     $('.nav-toggle').on('click', function(){ $('.menu').slideToggle();
//     }); });` -> true (class 1b [`$(document).ready(`] alone, unambiguous)
//   - A Shopify bootstrap `var Shopify = Shopify || {}; Shopify.shop =
//     "example.myshopify.com"; Shopify.locale = "en";`
//     -> true (class 1b [`Shopify.shop`] alone, unambiguous)
//   - A Next.js hydration payload `self.__next_f.push([1,"ad:I[47690,[],
//     \"ClientPageRoot\"]\n"])` -> true (class 1b [`__next_f.push`] alone,
//     unambiguous)
//   - "Vi bruker moderne teknologi og JavaScript-baserte verktøy i
//      gårdsdriften vår."                                     -> false
//     (names a technology in plain prose; no code syntax at all)
//   - "Vi driver med økologisk grønnsaksdyrking og selger direkte fra
//      gården hver lørdag."                                   -> false
//     (ordinary description, zero signals)
//   - "Vi driver en liten nettbutikk med lokale produkter fra gården, og
//      frakt kan bestilles direkte via telefon."                -> false
//     (names "nettbutikk"; no code syntax)
//   - "Vi tilbyr digital markedsføring og rådgivning til andre bønder i
//      regionen vår."                                          -> false
//     (names "digital markedsføring"; no code syntax)
//   - "Vi bruker moderne verktøy og teknologi for å sikre kvalitet i alle
//      ledd av produksjonen."                                  -> false
//     (names "moderne verktøy"; no code syntax)
//
// Judges the text as given AND with its HTML codes decoded, so a gate or a
// reader gives the same verdict whichever of the two it holds
// («&lt;script&gt;…» is what a page would show as «<script>…»).
export function looksLikeCodeArtifact(text: string | null | undefined): boolean {
  if (!text || typeof text !== "string") return false;
  if (isCodeArtifactAsWritten(text)) return true;
  return hasHtmlEntity(text) && isCodeArtifactAsWritten(decodeEntitiesFully(text));
}

/**
 * «{» and a CSS property (or a custom one, «--min-viewport») with its value, up
 * to the «;». Words a person could put in braces («{min: 10; maks: 40}») count
 * only in their CSS form with a hyphen («min-width»).
 */
const CSS_RULE_BODY =
  /\{\s*(?:--[a-z]|(?:align|box|flex|grid|justify|letter|line|list|max|min|object|text|vertical|white|word|-webkit|-moz|-ms)-[a-z]|(?:background|border|bottom|clear|color|content|cursor|display|filter|flex|float|font|gap|grid|height|left|margin|opacity|outline|overflow|padding|position|right|top|transform|transition|visibility|width|z-index)(?:-[a-z]|\s*:))[^{};]{0,300};/i;

function isCodeArtifactAsWritten(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;

  // Class 1 — unambiguous alone: a literal script/style tag substring.
  if (/<\/?script\b|<style\b/i.test(trimmed)) return true;

  // Class 1b — unambiguous alone: known-ubiquitous provider/CMS bootstrap
  // signatures. See the module doc comment above for why each is safe to
  // trust alone (structurally impossible in Norwegian producer prose).
  const providerSignatureSignal =
    trimmed.includes("_wpemojiSettings") ||
    (trimmed.includes("dataLayer") && /\b(?:gtag|ga)\s*\(/.test(trimmed)) ||
    trimmed.includes("Shopify.shop") ||
    trimmed.includes("Shopify.locale") ||
    trimmed.includes("__next_f.push") ||
    /(?:\$|jQuery)\(\s*document\s*\)\.ready\s*\(/.test(trimmed) ||
    // Squarespace bootstrap tokens — moved here from class 2 (2026-08-25,
    // Helios Trondheim live-verification gap). These were left in class 2
    // (needs a class-3/4 companion) when round 1 promoted the other five
    // providers' tokens to this unambiguous-alone class; a real Squarespace
    // `SQUARESPACE_CONTEXT` payload is typically a large, mostly-flat JSON
    // literal (string/array-heavy), so it structurally tends to miss both
    // the brace-density threshold (class 4) and the function/assignment
    // shape (class 3) — exactly what happened to the live Helios Trondheim
    // description this whole detector was built to catch (confirmed via
    // `POST /admin/agents/description-code-artifact-sweep {"apply":false}`
    // returning 0 candidates against prod, then reproducing class-by-class
    // against the real captured text). Same "structurally impossible in
    // Norwegian producer prose" reasoning as the other five class-1b
    // members applies identically here.
    trimmed.includes("Y.Squarespace") ||
    trimmed.includes("Static.SQUARESPACE_CONTEXT");
  if (providerSignatureSignal) return true;

  // Class 1c — unambiguous alone: page code that is not a script tag. Found
  // live 2026-12-22 in 11 of 1721 descriptions, where the scrape took the
  // page title and then the first inline style, script or template («Fokhol
  // Gård – … :root{--wp--preset--aspect-ratio--square»). Each pattern is
  // syntax, never a word: a CSS rule body with a CSS property («{font-size:
  // 16px;»), a CSS root, font or media block, an unfilled template field
  // («{{product.name}}»), a strict-mode directive, or a named function with
  // its body. Two neighbouring `\s*` around an optional word is quadratic on
  // a long run of spaces; none of these has that.
  const pageCodeSignal =
    CSS_RULE_BODY.test(trimmed) ||
    /:root\s*\{|--wp--|@font-face\s*\{|@media[^{}()]{0,60}\(\s*(?:min-|max-|width|height|orientation|prefers-|hover|pointer)/i.test(trimmed) ||
    /\{\{\s*[A-Za-z_$][\w$.]*\s*(?:\|[^{}]*)?\}\}/.test(trimmed) ||
    /["']use strict["']\s*;/.test(trimmed) ||
    /\bfunction\s+[A-Za-z_$][\w$]*\s*\([\w$,\s]*\)\s*\{/.test(trimmed);
  if (pageCodeSignal) return true;

  // Class 2 — CMS/framework bootstrap tokens. `document.` is anchored the
  // same way `window.` already was — the identifier right after the dot
  // must itself be immediately followed by `.`/`(` (an actual member-
  // access/call shape), so a stray "document.pdf" mention can't contribute.
  // NOTE: `Y.Squarespace` / `Static.SQUARESPACE_CONTEXT` used to live here
  // but were promoted to class 1b (unambiguous alone) — dev-request
  // 2026-08-25-agent-knowledge-about-code-artifact-gap. The real live Helios
  // Trondheim text only ever trips this one Squarespace token (no
  // `function(`, and not enough braces to cross class 4's density bar), so
  // requiring a second class alongside it left the actual live case
  // undetected even after this class existed. A Norwegian producer bio
  // structurally cannot contain the literal string
  // `Static.SQUARESPACE_CONTEXT` any more than it can contain
  // `_wpemojiSettings` — same posture as the other five provider signatures
  // above, so no second class should be required for this one either.
  const cmsBootstrapSignal =
    /window\.[A-Za-z_$][\w$]*\s*[.(]/.test(trimmed) ||
    /document\.[A-Za-z_$][\w$]*\s*[.(]/.test(trimmed) ||
    trimmed.includes("!function(") ||
    trimmed.includes("typeof exports");

  // Class 3 — JS-syntax density: function() present AND some "assignment
  // activity" AND high semicolon density, ALL three together (see class
  // comment above for why this guards against prose that merely names a
  // technology, and for why the assignment-activity check now has 3 ways
  // to fire instead of requiring 2 distinct declaration keywords).
  const hasFunctionParen = /function\s*\(/.test(trimmed);
  const distinctAssignmentKeywords =
    (/\bvar\s+\w+\s*=/.test(trimmed) ? 1 : 0) +
    (/\blet\s+\w+\s*=/.test(trimmed) ? 1 : 0) +
    (/\bconst\s+\w+\s*=/.test(trimmed) ? 1 : 0);
  const repeatedVarDeclarations = (trimmed.match(/\bvar\s+\w+\s*=/g) ?? []).length;
  // Paren-wrapped IIFE: `(function(...){ ... })(...)`.
  // `[^()]*`, not `[^)]*`: a scan stops at the next «(», so «function(» written
  // ten thousand times is read once and not once per repetition.
  const isParenIifeWrapper = /\(\s*function\s*\([^()]*\)\s*\{/.test(trimmed) && /\}\s*\)\s*\(/.test(trimmed);
  // Unary-operator IIFE: `!function(...){ ... }(...)` (the classic Facebook
  // Pixel bootstrap shape) and its siblings `+function(`/`-function(`/
  // `~function(` — all four unary operators are used interchangeably in
  // minified/concatenated JS bundles purely to defeat ASI (automatic-
  // semicolon-insertion) hazards when a `function` expression opens a
  // statement; none has any special meaning here beyond "not a function
  // DECLARATION". Requires the operator immediately before `function` (not
  // just present anywhere in the string) AND a matching `}(` call-shape
  // afterward, so a stray `!` earlier in the text plus an unrelated
  // `function(...)`/`}(` elsewhere can't combine into a false match on their
  // own — same unanchored-but-practically-safe posture as the paren-form
  // check above (an unrelated `}(` substring could in principle exist
  // elsewhere in a very large string, but that shape essentially never
  // occurs in Norwegian prose).
  const isUnaryIifeWrapper = /[!+\-~]\s*function\s*\([^()]*\)\s*\{/.test(trimmed) && /\}\s*\(/.test(trimmed);
  const isIifeWrapper = isParenIifeWrapper || isUnaryIifeWrapper;
  const hasAssignmentActivity =
    distinctAssignmentKeywords >= 2 || repeatedVarDeclarations >= 2 || isIifeWrapper;
  const semicolonDensity = (trimmed.match(/;/g)?.length ?? 0) / (trimmed.length / 100);
  const jsSyntaxDensitySignal = hasFunctionParen && hasAssignmentActivity && semicolonDensity > 1.5;

  // Class 4 — brace density (minified-JS shape). A minimum length AND a
  // minimum raw count are required in addition to the density ratio, so a
  // short string with one stray brace pair can't cross the density bar on a
  // tiny denominator.
  const braceCount = (trimmed.match(/[{}]/g) ?? []).length;
  const braceDensity = braceCount / (trimmed.length / 100);
  const braceDensitySignal = trimmed.length >= 40 && braceCount >= 4 && braceDensity > 2.0;

  const classCount = [cmsBootstrapSignal, jsSyntaxDensitySignal, braceDensitySignal].filter(Boolean).length;
  return classCount >= 2;
}

// ─── looksTruncatedMidWord — dev-request
//     2026-07-19-opplevagent-forside-seksjoner-design, arbeidspunkt 5 ────────
//
// A DIFFERENT failure mode than isJunkDescription() above (nav-boilerplate
// dumped as a description): this one is a byte/char-range scrape slice that
// began and ended INSIDE words, not at a nav-menu problem. Real live example
// found in a gårdssalg producer's opening_hours_text (paraphrased faithfully):
//   "g håndverk. Bli med på en smaksreise! åPNINGSTIDER … åpent H"
// — starts mid-word ("g " is the tail of a cut-off word) and ends mid-word
// too (a lone trailing capital "H", no terminal punctuation). Apply this
// guard IN ADDITION TO isJunkDescription(), not instead of it — a field can
// fail either or both.
//
// SAFETY POSTURE: same as isJunkDescription() above — bias toward NOT
// flagging normal prose. A false positive costs the same as there (the field
// falls back to the same honest generic copy / the fact row is omitted) —
// never wrong data, just missed real content. So each signal below is
// narrow and allowlist-guarded rather than a blunt length/case check.

// Deliberately generous allowlist of short (1-2 character) Norwegian words
// that are completely normal sentence/fragment openers on their own.
// NOT an exhaustive dictionary — just enough common short words that a
// legitimate prose opener never gets misread as a cut-off word remnant.
// Erring generous here only REDUCES false positives (a real truncated
// fragment's leading remnant is essentially never one of these specific
// words), matching the "bias toward NOT flagging normal prose" posture.
//
// 2026-08-12 fix (CHANGES-REQUESTED review of arbeidspunkt 5): the original
// list was ad-hoc and missed several everyday bokmål words that are, if
// anything, MORE frequent in real Norwegian producer copy than some of the
// words that were already here — most visibly "kl" (opening-hours strings
// routinely start "kl 10-18…"), plus "så"/"da"/"er", three of the most
// common words in the language. Every entry below was individually
// sanity-checked as a genuine, common, standalone bokmål word or
// abbreviation that could plausibly open a short sentence/fragment — this
// is not a pasted-in dictionary dump:
//   kl  — "klokken/klokka" (o'clock), near-universal in hours strings
//         ("kl 10-18 alle dager…")
//   så  — adverb/conjunction "so/then", one of the most common words in
//         Norwegian ("Så lenge lageret rekker, …")
//   da  — conjunction/adverb "when/then", likewise extremely common
//         ("Da vi startet i 1990 …")
//   er  — present tense of "å være" (is/am/are), routinely opens a
//         question or statement ("Er dette stedet du leter etter…")
//   jo  — adverb "indeed/yes", a common confirmatory opener
//         ("Jo, vi har fortsatt…")
//   må  — present tense of the modal verb "å måtte" (must), common in
//         invitational marketing copy ("Må prøve!")
//   ok  — everyday loanword interjection, common as a casual opener
//   nb  — abbreviation of "nota bene", used as a heads-up prefix
//   ut  — adverb "out" ("Ut på tunet finner du…")
//   ny  — adjective "new" ("Ny åpningstid fra 1. juni…")
//   få  — verb "to get" / adjective "few", both common
//         ("Få med deg høstens…")
//   la  — imperative of "å la" (let) ("La oss vise deg gården.")
//   be  — imperative of "å be" (ask/request) ("Be om en omvisning…")
//   ta  — imperative of "å ta" (take), a very common marketing opener
//         ("Ta turen innom oss!")
//   gi  — imperative of "å gi" (give) ("Gi bort en opplevelse…")
//   øl  — noun "beer" ("Øl smakes her hver lørdag…") — directly relevant to
//         this platform's drikkeprodusent (drink-producer) domain, where a
//         short opener naming the product itself is routine copy
//
// 2026-08-12 fix, round 2 (CHANGES-REQUESTED review of the round-1 fix
// above): round 1 was STILL bokmål-only, and this route's own test fixtures
// are Vestland/Voss — nynorsk-dominant territory — so nynorsk short openers
// are squarely in scope, not a corner case. This round also went beyond the
// 5 reported strings to a systematic audit of BOTH bokmål and nynorsk 1-2
// char words/abbreviations, plus measurement/currency/commerce abbreviations
// (this route's fields carry prices, quantities and opening hours, so "kr
// 50…"/"pr stykk…"-shaped openers are realistic, not exotic). Every entry
// below was individually checked against the same bar as round 1: a
// genuine, common word/abbreviation that could plausibly be the literal
// FIRST token of a real about_text/visit_text/opening_hours_text value —
// not just "a word that exists in a dictionary somewhere":
//   eg  — nynorsk 1st-person pronoun "jeg" (I) ("Eg driv gard saman med
//         familien min i tredje generasjon.") — bokmål "jeg" is 3 chars so
//         never needed an entry; nynorsk "eg" is exactly the 2-char gap.
//   no  — nynorsk adverb "nå" (now) ("No sel vi eple og pære frå garden
//         kvar haust.") — bokmål already had "nå"; this is the nynorsk
//         spelling of the same word, a distinct token.
//   ca  — abbreviation "circa/omtrent" (approximately), routine in
//         distance/quantity openers ("Ca 200 meter frå hovudvegen finn du
//         garden vår.")
//   kr  — currency abbreviation "kroner", routine in price openers ("Kr 50
//         per kilo, betaling på staden eller vipps.") — this route's fields
//         include prices, so a value that IS just a price line is realistic.
//   pr  — abbreviation "per" ("Pr stykk koster eggene 5 kroner, henting i
//         utsalget.") — routine in per-unit pricing, same rationale as "kr".
//   ho  — nynorsk 3rd-person-fem pronoun "hun" (she), routine in bios
//         describing a female farmer/owner ("Ho driv garden saman med
//         mannen sin.")
//   me  — nynorsk 1st-person-plural pronoun "vi" (we) ("Me sel egg og
//         grønsaker rett frå garden kvar laurdag.")
//   so  — TWO independent, both-plausible readings: (a) nynorsk
//         conjunction/adverb "så" (so/then) ("So kjem hausten og me
//         haustar eplene."), AND (b) the literal noun "so" = a female pig
//         — directly on-domain for farm/gårdssalg copy ("So og grisar går
//         fritt på beite.")
//   då  — nynorsk spelling of "da" (when/then) — bokmål "da" was already
//         allowlisted in round 1; this is the distinct nynorsk-spelled
//         token ("Då eg var liten, dreiv bestefar garden.")
//   kg  — unit abbreviation "kilogram", routine in per-weight pricing
//         openers ("Kg-pris på eplene er 20 kr i haust.") — same
//         commerce-abbreviation rationale as "kr"/"pr".
//   nr  — abbreviation "nummer" (number), plausible in short address/list-
//         position openers ("Nr 12 i Bygdevegen, rett bak fjøset.")
//
// Candidates explicitly CONSIDERED and REJECTED (documented so this isn't
// re-litigated as an oversight next round): "mm"/"cm" (millimeter/
// centimeter) — real Norwegian abbreviations, but not plausible as the
// literal FIRST token of a farm about/visit/hours field; measurements at
// that scale show up mid-sentence describing a product ("epler på ca 7 cm
// i diameter"), essentially never as the opening word of a fragment, so
// adding them would only shrink true-positive coverage without closing a
// realistic gap. "bl" (short for "bl.a." = blant annet) — in real usage
// this is written as the single glued token "bl.a." (which the {1,2}-char
// regex here doesn't even match), not as a bare 2-char "bl" opener; too
// contrived to justify. "jf" (jamfør = cf./compare) — a citation/reference
// abbreviation, not a register that opens informal farm-producer prose.
// "m"/"l" (meter/liter as bare single letters) — too ambiguous standalone
// (collides with many possible truncated-word remnants) and not how these
// units are actually written as sentence openers in practice (the number
// leads: "5 liter…", not "l 5…").
const SHORT_WORD_ALLOWLIST = new Set([
  "og", "en", "et", "ei", "i", "på", "å", "av", "om", "nå",
  "de", "du", "vi", "ja", "to", "gå", "se",
  "kl", "så", "da", "er", "jo", "må", "ok", "nb",
  "ut", "ny", "få", "la", "be", "ta", "gi", "øl",
  "eg", "no", "ca", "kr", "pr", "ho", "me", "so", "då", "kg", "nr",
]);

// Sentence-ending punctuation, including common closing-quote glyphs —
// used by the "end" check below to tell a real sentence boundary apart
// from a raw cut mid-sentence.
const TERMINAL_PUNCT_RE = /[.!?"'”’»]$/;

/**
 * Heuristically detect a value that looks like a scraper grabbed a raw
 * char-range slice of a source page that began and/or ended inside a word
 * — see the module comment above for the motivating live example. Pure,
 * conservative, render-time-guard predicate — same category as
 * isJunkDescription() (no DB/queue access), apply both to a given field.
 *
 * Signals (either end alone is enough to flag true):
 *   - START: the first whitespace-delimited token is 1-2 characters, all
 *     lowercase Norwegian letters, and NOT in SHORT_WORD_ALLOWLIST — e.g.
 *     the "g" in "g håndverk…" above. A normal short opener ("på gården…",
 *     "og vi selger…") is allowlisted; a normal LONGER first word ("åpent
 *     hele uken…") never even reaches this check since it's already >2
 *     characters — length + allowlist together, not length alone, is what
 *     keeps this from flagging real short Norwegian words.
 *   - END: the last whitespace-delimited token is exactly one uppercase
 *     letter (e.g. the trailing "H" above), AND the token immediately
 *     before it does NOT already end with sentence-ending punctuation
 *     (`.`, `!`, `?`, or a closing quote). A lone capital letter right
 *     after a real, already-finished sentence reads as a plausible
 *     abbreviation/initial rather than a cut — so that case is NOT flagged.
 *     Known limitation (non-blocking, per 2026-08-12 review): a bare
 *     trailing capital letter with no preceding terminal punctuation at all
 *     (e.g. a short fragment like "kategori A") can still false-positive on
 *     this signal alone; left as-is since it's narrower and lower-impact
 *     than the START gap this fix addresses.
 *
 * Examples (see the accompanying test coverage for the full table):
 *   - "g håndverk. Bli med på en smaksreise! åPNINGSTIDER … åpent H" -> true
 *     (both the start AND end signal fire independently)
 *   - "Åpent hele uken, kontakt oss for avtale."                     -> false
 *   - "på gården selger vi egg og honning hver lørdag."              -> false
 *     (allowlisted opener, no suspicious ending)
 *   - "Vi holder åpent fra kl 10 til 18 alle dager unntatt søndag."  -> false
 */
export function looksTruncatedMidWord(text: string | null | undefined): boolean {
  if (!text || typeof text !== "string") return false;
  const trimmed = text.trim();
  if (!trimmed) return false;

  const tokens = trimmed.split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return false;

  // START check.
  const first = tokens[0];
  if (/^[a-zæøå]{1,2}$/.test(first) && !SHORT_WORD_ALLOWLIST.has(first)) {
    return true;
  }

  // END check — needs a token before the last one for the "was there
  // already a sentence boundary" context.
  if (tokens.length >= 2) {
    const last = tokens[tokens.length - 1];
    const beforeLast = tokens[tokens.length - 2];
    if (/^[A-ZÆØÅ]$/.test(last) && !TERMINAL_PUNCT_RE.test(beforeLast)) {
      return true;
    }
  }

  return false;
}

// ─── Internal pipeline notes ────────────────────────────────────────────────
//
// Daniel 2026-09-03: «Interne notater skal ikke vises.»
//
// The English translation run on 2026-09-03 read every RFB prose field word
// for word and surfaced a class of content no display guard had caught: an
// enrichment routine writing its OWN working notes into `agents.description`,
// where they render to customers as if the producer had written them. Live
// examples, all confirmed in production that day:
//
//   Negarden Linge / Bugarden / Vollan Gård / Torheim Gard / Beiarmat
//     "Importert fra Hanen-medlemslisten — venter på verifisering"
//   Sirdal Tradisjonsmat — Tjørhom
//     "… Orgnr 933084353. NB: nettside midlertidig utilgjengelig — kontakt
//      bør bekreftes av verifier."
//   Hagan Gartneri — Kolvereid
//     "… Lokalt besøksmål for hele Nærøysund. Kontakt ikke verifisert —
//      verifisering pågår."
//
// Two shapes, needing two different answers — which is why this is NOT folded
// into isJunkDescription's whole-field suppression:
//
//   1. The note IS the whole value  → nothing to show; suppress the field.
//   2. The note is APPENDED to real producer prose → suppressing the field
//      would throw away good content. Strip the note sentence, keep the rest.
//
// So the unit of work is the SENTENCE, not the field. stripInternalNotes()
// drops offending sentences and returns what remains; when that is empty the
// value was note-only and isJunkDescription() reports it as junk, so every
// existing display guard suppresses it with no new call site needed.
//
// SAFETY POSTURE — same bias as the rest of this module: never eat normal
// prose. Each predicate below is an internal verification-status phrase that
// a farmer writing about their own farm has no reason to produce. Words that
// DO occur in ordinary prose are deliberately excluded: an earlier draft of
// this scan keyed on "oppdatert", which matched perfectly legitimate copy
// ("åpningstider oppdateres hver onsdag kveld", "abonnere på nyheitsbrevet
// vårt for å halde deg oppdatert") — that word is not in the rules below.

/** Sentence-level predicates for an internal verification/pipeline note. */
const INTERNAL_NOTE_SENTENCE_RULES: readonly RegExp[] = [
  // What the market scraper wrote as the text of a place it found, until 2026-12-25.
  /^\(auto-opprettet fra bondens marked-skraper\b/i,
  /^venter daniel-bekreftelse\b/i,
  // "NB: … verifier …" — an editorial aside addressed at the fleet.
  /\bnb:\s*[^]*?\bverifier\b/i,
  // "… bør bekreftes av verifier" (with or without the NB: prefix).
  /\bbekreftes av\s+verifier\b/i,
  // Queue-status clauses: "venter på verifisering", "verifisering pågår".
  /\bventer på verifisering\b/i,
  /\bverifisering pågår\b/i,
  // "Kontakt(en) (er) ikke verifisert".
  /\bkontakt(?:en)?\s+(?:er\s+)?ikke verifisert\b/i,
  // «Oppdaget via <routine or register>»: what /admin/agents/register wrote as
  // the text of a new profile without one until 2026-12-25. 27 public profiles
  // had it as their whole description that day, in the page's description, in
  // search and in the answers to AI assistants.
  // Known sources only (a routine's or a file's name, a register), so a
  // producer's own «Oppdaget via Instagram …» stays.
  /^oppdaget via (?:[a-z0-9]+(?:[-_][a-z0-9]+)+|(?:brreg|brønnøysund|debio|hanen|bondens marked|openstreetmap|osm)\b[^!?]{0,60}|discovery|automatisk registrering)[.!?]?$/i,
];

/** True iff ONE sentence is an internal verification/pipeline note. */
function isInternalNoteSentence(sentence: string): boolean {
  const s = sentence.trim();
  if (!s) return false;
  return INTERNAL_NOTE_SENTENCE_RULES.some((re) => re.test(s));
}

/**
 * Split into sentences for note-stripping. Deliberately simple: break after
 * `.`/`!`/`?` followed by whitespace. Norwegian producer prose in this corpus
 * does not lean on abbreviations that would fool it, and a mis-split can only
 * ever cost us a slightly narrower strip — never a wrongly deleted sentence,
 * since each fragment still has to match a rule above to be dropped.
 */
function splitSentences(text: string): string[] {
  return text.split(/(?<=[.!?])\s+/);
}

/** True iff the text carries at least one internal-note sentence. */
export function hasInternalNote(text: string | null | undefined): boolean {
  if (!text || typeof text !== "string") return false;
  return splitSentences(text).some(isInternalNoteSentence);
}

/**
 * Remove internal verification/pipeline notes, keeping the producer's own
 * prose. Returns "" when the value was nothing BUT a note (case 1 above) —
 * callers should then treat the field as absent, which isJunkDescription()
 * already arranges for every existing display guard.
 *
 * Idempotent, and a no-op (returns the input trimmed) when no rule matches,
 * so it is safe to wrap around any description/about at render time.
 */
export function stripInternalNotes(text: string | null | undefined): string {
  if (!text || typeof text !== "string") return "";
  if (!hasInternalNote(text)) return text.trim();
  return splitSentences(text)
    .filter((s) => !isInternalNoteSentence(s))
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();
}

// ─── HTML entities left over from scraping ────────────────────────────────
//
// Daniel 2026-09-03 (screenshot, Gvarv Frukt og Bær): the stored description
// read "you&#039;ll find locally produced products" — the scraper kept the
// page's HTML entity instead of the apostrophe, and every render site then
// escapes the `&` again, so the customer sees the entity verbatim. Same class
// as an internal note: not the producer's words, must never reach a page.
// Decoded at render (normalizeProse below) and, through the same helper, at
// the write doors that already gate on notes/code artifacts.
//
// Only the entities a scrape realistically leaves behind. Idempotent, and a
// no-op on text without entities, so it is safe to wrap around any prose.

/**
 * Letters and punctuation scraped copy spells as named entities. Shared with
 * search-enrich.ts's decoder (the homepage refresh that writes `about`), so a
 * name added here is decoded where the text is stored as well as where it is
 * shown. `amp`, `lt` and `gt` are NOT here: the two decoders treat them
 * differently on purpose.
 */
export const TEXT_NAMED_ENTITIES: Readonly<Record<string, string>> = Object.freeze({
  aring: "å", Aring: "Å", oslash: "ø", Oslash: "Ø", aelig: "æ", AElig: "Æ",
  aacute: "á", Aacute: "Á", agrave: "à", acirc: "â", auml: "ä", Auml: "Ä",
  ccedil: "ç", eacute: "é", Eacute: "É", egrave: "è", Egrave: "È", ecirc: "ê", euml: "ë",
  ntilde: "ñ", oacute: "ó", ograve: "ò", Ograve: "Ò", ocirc: "ô", Ocirc: "Ô", ouml: "ö", Ouml: "Ö",
  uacute: "ú", uuml: "ü", Uuml: "Ü", yacute: "ý", eth: "ð", thorn: "þ", szlig: "ß",
  ndash: "–", mdash: "—", hellip: "…", laquo: "«", raquo: "»",
  lsquo: "‘", rsquo: "’", ldquo: "“", rdquo: "”",
  acute: "´", middot: "·", bull: "•", deg: "°", frac12: "½", times: "×", euro: "€",
});

const NAMED_ENTITIES: Readonly<Record<string, string>> = Object.freeze({
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ",
  ...TEXT_NAMED_ENTITIES,
});

/** Decode numeric (&#39; &#039; &#x27;) and common named HTML entities. */
export function decodeHtmlEntities(text: string | null | undefined): string {
  if (!text || typeof text !== "string") return "";
  if (!text.includes("&")) return text;
  return text
    .replace(/&#x([0-9a-f]{1,6});/gi, (_, hex) => safeFromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d{1,7});/g, (_, dec) => safeFromCodePoint(parseInt(dec, 10)))
    .replace(/&([a-zA-Z]{2,8}|frac12);/g, (m, name) => (Object.hasOwn(NAMED_ENTITIES, name) ? NAMED_ENTITIES[name] : m));
}

function safeFromCodePoint(cp: number): string {
  // Never decode into control characters (C0, DEL, C1) or the surrogate range.
  if (!Number.isFinite(cp) || cp < 0x20 || (cp >= 0x7f && cp <= 0x9f) || (cp >= 0xd800 && cp <= 0xdfff) || cp > 0x10ffff) return "";
  // The private-use area is where icon fonts keep their glyphs («&#xE145;» in
  // front of a phone number): an empty box in every other font, never text.
  if (isPrivateUse(cp)) return "";
  // A numeric non-breaking space reads as the named one does.
  if (cp === 0xa0) return " ";
  return String.fromCodePoint(cp);
}

/** The BMP private-use area, U+E000–U+F8FF (icon fonts). */
export function isPrivateUse(cp: number): boolean {
  return cp >= 0xe000 && cp <= 0xf8ff;
}

/**
 * decodeHtmlEntities until nothing more decodes. Text scraped twice carries
 * its codes twice («&amp;#229;» is «å»), and prose can pass through more than
 * one of the steps below, so the result must not depend on how many times it
 * was decoded. A chain of encoded ampersands («&amp;amp;amp;») is taken in one
 * step; the bound on the rounds is a stop for hostile input, not a limit real
 * copy reaches.
 */
function decodeEntitiesFully(text: string | null | undefined): string {
  if (!text || typeof text !== "string") return "";
  let current = decodeHtmlEntities(text.replace(/&(?:(?:amp|#0{0,4}38|#[xX]0{0,4}26);)+/g, "&"));
  for (let i = 0; i < 4 && current.includes("&"); i++) {
    const next = decodeHtmlEntities(current);
    if (next === current) break;
    current = next;
  }
  return current;
}

/**
 * Remove the HTML tags scraped text can carry («Liamyrane 6<br />5132
 * Nyborg»): a line break tag and the end of a block (</p>, </div>, </li>,
 * </h1>…) become `lineBreak`, other tags are removed, and the lines are
 * trimmed, with empty ones dropped. Only tag-shaped text counts as a tag
 * («<b>», «</p>», «<a href=…>»), so «a < b» and «<3» stay; each pattern is
 * linear in the text. Text without a tag is returned exactly as given.
 *
 * A stored description can end inside a tag, cut off before its «>»
 * («<div data-…», «<link rel='stylesheet' …»). A «<» (or «</») and a letter
 * with no «<» or «>» after it, to the end of the text, is such a fragment and
 * is removed too. The trade-off: a tag left unclosed in the middle of the text
 * looks the same, so the text after it goes with it («Velkommen <img src="x"
 * Vi selger lam» keeps «Velkommen»). Showing less is the safer side; a tag's
 * attributes never reach the text.
 *
 * This makes text readable. It is not a sanitizer: whoever puts the text on a
 * page still escapes it.
 */
export function stripHtmlTags(text: string, lineBreak = "\n"): string {
  const withBreaks = text
    .replace(/<br\s*\/?>|<\/(?:p|div|li|h[1-6]|tr)\s*>/gi, "\n")
    .replace(/<\/?[a-zA-Z][a-zA-Z0-9-]*(?:\s[^<>]*)?\/?>/g, "")
    .replace(/<\/?[a-zA-Z][^<>]*$/, "");
  if (withBreaks === text) return text;
  return withBreaks
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .join(lineBreak);
}

/** One code decodeHtmlEntities replaces: a number, or a name it knows. */
const KNOWN_ENTITY = new RegExp(`&(?:#[xX][0-9a-fA-F]{1,6}|#\\d{1,7}|${Object.keys(NAMED_ENTITIES).join("|")});`);

/** Does the text carry an HTML code (entity) that decodes to something? Stops at the first one. */
export function hasHtmlEntity(text: string | null | undefined): boolean {
  return typeof text === "string" && KNOWN_ENTITY.test(text);
}

const HTML_TAG_NAMES =
  "a|abbr|address|article|aside|audio|b|big|blockquote|body|br|button|canvas|center|cite|code|col|colgroup|dd|div|dl|dt|em|embed|fieldset|figcaption|figure|font|footer|form|h[1-6]|head|header|hr|html|i|iframe|img|input|ins|label|legend|li|link|main|mark|meta|nav|noscript|object|ol|option|p|path|picture|pre|q|s|script|section|select|small|source|span|strike|strong|style|sub|sup|svg|table|tbody|td|textarea|tfoot|th|thead|title|tr|u|ul|video|wbr";
const HTML_TAG = new RegExp(`</?(?:${HTML_TAG_NAMES})(?:\\s[^<>]*)?/?>`, "gi");
/** «<br», «</p» or «<div» as the last thing in the text. */
const BARE_TAG_AT_END = new RegExp(`</?(?:${HTML_TAG_NAMES})\\s*/?$`, "i");
/**
 * An HTML tag with an attribute, cut off before its «>» at the end of the text
 * («Findal Gård | Et godt sted å være <link rel='stylesheet' id=…»): a scrape
 * that stopped inside the page's markup.
 */
const CUT_OFF_TAG = new RegExp(`<(?:${HTML_TAG_NAMES})\\s+[a-zA-Z][\\w:-]*\\s*=[^<>]*$`, "i");

function hasCutOffTag(text: string | null | undefined): boolean {
  return typeof text === "string" && text.includes("<") && CUT_OFF_TAG.test(text);
}

/**
 * Takes away HTML tags, and only those. Stricter than stripHtmlTags (which MCP
 * uses on the text of one answer) because the result is also stored: a name in
 * angle brackets («<Kari Hansen>») and a stray «<» with words after it
 * («barn <b år gratis. Åpent hver lørdag») are a person's text and stay.
 */
function stripKnownHtmlTags(text: string): string {
  const withBreaks = text
    .replace(/<br\s*\/?>|<\/(?:p|div|li|h[1-6]|tr)\s*>/gi, "\n")
    .replace(HTML_TAG, "")
    .replace(CUT_OFF_TAG, "")
    .replace(BARE_TAG_AT_END, "");
  if (withBreaks === text) return text;
  return withBreaks.split("\n").map((line) => line.trim()).filter(Boolean).join("\n");
}

/**
 * A stored producer text as every reader should get it: HTML codes decoded,
 * and the tags that were written as codes («&lt;p&gt;Vi selger…») removed, as
 * is a tag the scrape cut off at the end (CUT_OFF_TAG). Text with neither is
 * returned exactly as it is, so this is safe around any value. The result is
 * plain text and can contain «<»: a page escapes it, as it does with every
 * other text.
 *
 * Page code is returned exactly as it is too. Taking the tags out of
 * «<script>fbq('init')…</script>» would leave the script as prose, with
 * nothing left for looksLikeCodeArtifact / isJunkDescription to recognise.
 *
 * Used where rows become the agent every surface reads (marketplace-registry
 * rowToAgent), because rows an owner has locked keep their stored text.
 */
export function readableProse<T extends string | null | undefined>(text: T): T | string {
  return cleanedProse(text) ?? text;
}

/** The text readableProse gives, or null when it is to be left exactly as it is. */
function cleanedProse(text: string | null | undefined): string | null {
  if (typeof text !== "string") return null;
  const coded = hasHtmlEntity(text);
  if (!coded && !hasCutOffTag(text)) return null;
  let plain = coded ? decodeEntitiesFully(text) : text;
  if (isCodeArtifactAsWritten(text) || (coded && isCodeArtifactAsWritten(plain))) return null;
  // Again while it changes: «<scr<b>ipt>» is a tag only once «<b>» is gone.
  for (let i = 0; i < 4; i++) {
    const next = stripKnownHtmlTags(plain);
    if (next === plain) break;
    plain = next;
  }
  return plain.replace(/[ \t]{2,}/g, " ").trim();
}

/**
 * readableProse for a value about to be STORED. The one difference: a «<» that
 * could open a tag is kept as «&lt;», so decoding on the way in can never put
 * markup in the database that was not there before. (readableProse shows it as
 * «<» again.) Idempotent; text readableProse would leave alone is stored exactly
 * as given, page code included: the write doors refuse that by its own check.
 */
export function storableProse<T extends string | null | undefined>(text: T): T | string {
  const cleaned = cleanedProse(text);
  return cleaned === null ? text : cleaned.replace(/<(?=[a-zA-Z/!?])/g, "&lt;");
}

/** storableProse for a name. A name of nothing but icon codes is kept as given, never stored empty. */
export function storableName(name: string): string {
  return storableProse(name) || name;
}

/**
 * Everything a display site should do to stored prose before showing it:
 * decode scraped entities, then drop internal pipeline notes. Returns "" for
 * a note-only value, exactly like stripInternalNotes.
 */
export function normalizeProse(text: string | null | undefined): string {
  return stripInternalNotes(decodeEntitiesFully(text));
}

// ─── looksLikeThemeSpam — gambling/"theme spam" from a hijacked domain ───────
//
// dev-request 2026-09-16-kaprede-produsentdomener-kasino-spam-i-beskrivelser.
// A FOURTH failure mode in this module, distinct from nav boilerplate (rules
// 1–4), scraped code (looksLikeCodeArtifact) and internal notes: a producer's
// domain lapsed or was hijacked and now serves an online-casino affiliate
// site, and the homepage-content-refresh copied that site's meta description
// into `agent_knowledge.about` (and from there into every public surface).
// Live 2026-09-16, four producers (mollerensylvia.no, mosboengaard.no,
// valdresvilt.com, halaas-gardsutsalg.com — all HTTP 200): «Se vår guide til
// beste casino på nett i 2026 …», «Casino med Paysafecard lar deg gjøre
// trygge innskudd uten kort …», «Hvorfor free spins er nøkkelen til de beste
// casinoer …», «Ginja Casino i Norge tilbyr et profesjonelt nettcasino …».
//
// SAFETY POSTURE (same spirit as the rules above, read before editing):
// a phrase LEXICON with word boundaries — never a bare substring on a common
// word. Two signal classes:
//   STRONG — ONE hit is enough: gambling vocabulary that has no place in a
//            farm/producer self-description. Word-boundary anchored with the
//            usual Norwegian inflections/compounds, so a street name like
//            «Kasinoveien» does NOT match while «casinoer», «nettcasino»,
//            «casinobonus» do.
//   WEAK   — THREE distinct hits required: words gambling copy leans on but
//            that also occur in ordinary prose one at a time (bonus,
//            innskudd, uttak, odds, gevinst, spillere, lisensiert,
//            spilltilbud). «spill» on its own is deliberately in NEITHER
//            list — «spillbryggeri», «spill for barna» are normal producer
//            text.
// Validated 2026-09-17 against every live producer description/about
// (1 616 non-empty rows): fires on exactly the four hijacked profiles and on
// nothing else. A false positive here only costs a description its render
// (same fallback as a missing one); a false negative leaves gambling copy on
// a food-producer profile — so the bar sits at "high precision, decent
// recall", with the page-level detector in search-enrich.ts
// (pageLooksLikeThemeSpam) adding recall at the SOURCE.

const THEME_SPAM_STRONG_RE: readonly RegExp[] = [
  /\b(?:nett|live|online|mobil)?(?:casino|kasino)(?:er|et|ene|a|s|bonus|bonuser|guide|guiden|spill|side|sider|sidene|tilbud|anmeldelse|anmeldelser)?\b/i,
  /\bspilleautomat(?:er|en|ene)?\b/i,
  /\bfree ?spins?\b/i,
  /\bgratis ?spinn\b/i,
  /\bgambling\b/i,
  /\bbookmaker(?:e|en|s|ne)?\b/i,
  /\bpengespill(?:et|ene)?\b/i,
  /\b(?:innskudds|velkomst)bonus(?:er|en|ene)?\b/i,
  /\b(?:sports)?betting\b/i,
  /\bpaysafecard\b/i,
  /\bspillelisens(?:en|er)?\b/i,
  /\bbankid-?uttak\b/i,
];

const THEME_SPAM_WEAK_RE: readonly RegExp[] = [
  /\bbonus(?:er|en|ene)?\b/i,
  /\binnskudd(?:et|ene)?\b/i,
  /\buttak(?:et|ene)?\b/i,
  /\bodds(?:en)?\b/i,
  /\bgevinst(?:er|en|ene)?\b/i,
  /\bspillere?\b/i,
  /\blisensierte?\b/i,
  /\bspilltilbud(?:et)?\b/i,
];

/** Distinct WEAK-list hits needed when no STRONG phrase is present. */
export const THEME_SPAM_WEAK_MIN_DISTINCT = 3;

/**
 * True when `text` reads like online-gambling marketing copy — the content a
 * hijacked/lapsed producer domain serves — rather than a producer
 * description. PURE; see the doc comment above for the two-class rule.
 */
export function looksLikeThemeSpam(text: string | null | undefined): boolean {
  if (!text || typeof text !== "string") return false;
  const t = text.trim();
  if (!t) return false;
  if (THEME_SPAM_STRONG_RE.some((re) => re.test(t))) return true;
  let weak = 0;
  for (const re of THEME_SPAM_WEAK_RE) if (re.test(t)) weak++;
  return weak >= THEME_SPAM_WEAK_MIN_DISTINCT;
}

/**
 * Number of STRONG gambling-phrase occurrences in `text` (all matches, not
 * distinct patterns). Used by the page-level detector in search-enrich.ts to
 * require a DENSITY of gambling vocabulary in a fetched page's visible text
 * before calling the whole page spam — one incidental mention never counts.
 * PURE.
 */
export function countThemeSpamStrongHits(text: string | null | undefined): number {
  if (!text || typeof text !== "string") return 0;
  let n = 0;
  for (const re of THEME_SPAM_STRONG_RE) {
    const g = new RegExp(re.source, "gi");
    const m = text.match(g);
    if (m) n += m.length;
  }
  return n;
}

// ─── Organic-claim write gate (økologi S3b) ────────────────────────────────
// A2A dev-request 2026-10-28-rfb-okologisk-merking-debio-register-og-
// tekstrevisjon, S3 punkt 1 (automatic doors only). S0/S0b hide organic
// claims at render time for a producer without a valid Debio status, S2
// cleaned the stored texts; this is the WRITE-time half for the automated /
// admin content doors (enrichment, sweeps, harvest, content-correction), so
// new claims stop being stored in the first place. The owner portal is a
// later slice (S3c) and does not use these helpers.
//
// "Valid status" is the S0 criterion every list-field read filter uses
// (organic-claims.ts isDebioVerifiedValue on `agents.debio_verified`), which
// the S1 register sync derives (= 1 iff debio_status 'okologisk' with a
// valid certificate). The word list is organic-claims.ts's — no new list.
//
// Rules (dev-request S3.1 «Automatiske dører»):
//   - list fields (tags, specialties, certifications, categories, product
//     names, products[].organic): the organic words are stripped with the
//     existing deterministic entry rule (stripOrganicFromEntry); an entry
//     left empty is dropped, `organic: true` becomes false;
//   - free text (about, description, a product note): never cut — a text
//     with an organic claim is refused with REFUSED_ORGANIC_CLAIM_UNVERIFIED.
//
// Behind RFB_ORGANIC_CLAIM_GATE (default off). Off = every door behaves
// byte-identically to before. PURE (no DB): callers pass the agents row's
// debio_verified.

export const ORGANIC_CLAIM_GATE_ENV = "RFB_ORGANIC_CLAIM_GATE";
/** Outcome code of a refused free-text write (logged + returned by the doors). */
export const REFUSED_ORGANIC_CLAIM_UNVERIFIED = "refused_organic_claim_unverified";
/** Outcome code logged when list entries were stripped of organic words. */
export const STRIPPED_ORGANIC_CLAIM_UNVERIFIED = "stripped_organic_claim_unverified";

/** Is the organic-claim write gate on? Read per call (same spelling as RFB_DEBIO_REGISTER_SYNC). */
export function organicClaimGateEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const v = env[ORGANIC_CLAIM_GATE_ENV];
  return v === "1" || v === "true";
}

/** The agent fields the gate reads: the agents row's debio_verified. */
export interface OrganicGateAgent {
  debio_verified?: unknown;
}

/** Does this producer have a valid Debio status (the S0 rule)? */
export function hasValidDebioStatus(agent: OrganicGateAgent | null | undefined): boolean {
  return !!agent && isDebioVerifiedValue(agent.debio_verified);
}

/**
 * Does `text` carry an organic claim for a producer WITHOUT a valid Debio
 * status? false for a verified producer, for empty/non-string text and for
 * the other-meaning phrases (økonomi, økosystem, økologisk mangfold …).
 * Does not look at the flag — callers check organicClaimGateEnabled().
 */
export function hasUnverifiedOrganicClaim(text: unknown, agent: OrganicGateAgent | null | undefined): boolean {
  if (hasValidDebioStatus(agent)) return false;
  return containsOrganicClaim(text);
}

/**
 * Økologi S3c: the owner-portal half of the gate (save notice, portal message,
 * POST /eier/:agentId/org-nr, the read step for owner-written `about`).
 * Default OFF; every S3c behaviour needs BOTH this and RFB_ORGANIC_CLAIM_GATE.
 */
export const ORGANIC_OWNER_GATE_ENV = "RFB_ORGANIC_OWNER_GATE";

/** Is RFB_ORGANIC_OWNER_GATE on ("1"/"true")? Read per call. */
export function organicOwnerGateEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const v = env[ORGANIC_OWNER_GATE_ENV];
  return v === "1" || v === "true";
}

/** S3c is active: RFB_ORGANIC_CLAIM_GATE and RFB_ORGANIC_OWNER_GATE both on. */
export function organicOwnerGateActive(env: NodeJS.ProcessEnv = process.env): boolean {
  return organicClaimGateEnabled(env) && organicOwnerGateEnabled(env);
}

/**
 * Should the gate act on a write for this agent right now? Flag on AND no
 * valid status. When false the caller writes exactly what it was given.
 */
export function organicClaimGateApplies(
  agent: OrganicGateAgent | null | undefined,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return organicClaimGateEnabled(env) && !hasValidDebioStatus(agent);
}

/**
 * A list of text entries (tags, specialties, certifications) with the organic
 * words stripped: an entry left with nothing meaningful is dropped, every
 * other entry — and every non-string element — is kept in place, unchanged.
 * No de-duplication (a list without organic words comes back equal).
 * `changed` = something was stripped.
 *
 * `kind` is "name" for a list of product names: «KRAV», «Bio» and «Eco» are
 * label words in a label list only (organic-claims.ts), and a product name
 * is cut by the words it was cut by before («Bio-egg» stays).
 */
export function stripOrganicListForWrite<T>(list: readonly T[], kind: "label" | "name" = "label"): { list: T[]; changed: boolean } {
  const out: T[] = [];
  let changed = false;
  for (const item of list) {
    if (typeof item !== "string") { out.push(item); continue; }
    const cleaned = stripOrganicFromEntry(item, kind);
    if (cleaned === null) { changed = true; continue; }
    if (cleaned !== item) changed = true;
    out.push(cleaned as unknown as T);
  }
  return { list: out, changed };
}

/**
 * Categories are keys («vegetables», «organic»): a key carrying an organic
 * word is dropped whole (S0b's stripOrganicCategories rule), others kept.
 */
export function stripOrganicCategoriesForWrite<T>(list: readonly T[]): { list: T[]; changed: boolean } {
  const out = list.filter((c) => !(typeof c === "string" && isOrganicListEntry(c)));
  return { list: out, changed: out.length !== list.length };
}

export type OrganicProductsGate<T> =
  | { ok: true; products: T[]; changed: boolean }
  | { ok: false; field: string };

/**
 * A products list for an unverified producer: names stripped of organic words
 * (a product whose name is left empty is dropped), `organic: true` → false.
 * A product whose free-text `note` (or `description`) carries an organic
 * claim cannot be cut deterministically, so the whole list is refused
 * ({ ok: false, field: "products[i].note" }). Plain-string entries are
 * treated as names. Non-object/non-string entries are kept as they are.
 */
export function gateOrganicProductsForWrite<T>(products: readonly T[]): OrganicProductsGate<T> {
  const out: T[] = [];
  let changed = false;
  for (let i = 0; i < products.length; i++) {
    const p = products[i] as unknown;
    if (typeof p === "string") {
      const cleaned = stripOrganicFromEntry(p, "name");
      if (cleaned === null) { changed = true; continue; }
      if (cleaned !== p) changed = true;
      out.push(cleaned as unknown as T);
      continue;
    }
    if (!p || typeof p !== "object" || Array.isArray(p)) { out.push(p as T); continue; }
    const obj = p as Record<string, unknown>;
    for (const textKey of ["note", "description"]) {
      if (containsOrganicClaim(obj[textKey])) return { ok: false, field: `products[${i}].${textKey}` };
    }
    let next: Record<string, unknown> = obj;
    if (typeof obj.name === "string") {
      const cleaned = stripOrganicFromEntry(obj.name, "name");
      if (cleaned === null) { changed = true; continue; }
      if (cleaned !== obj.name) { next = { ...next, name: cleaned }; changed = true; }
    }
    if (obj.organic) { next = { ...next, organic: false }; changed = true; }
    out.push(next as T);
  }
  return { ok: true, products: out, changed };
}

export interface OrganicFieldsGate {
  /** A shallow copy of the input with the list fields stripped (text fields left as given). */
  data: Record<string, unknown>;
  /** Free-text fields with an organic claim: `key` is the body key, `field` the exact path. */
  refused: Array<{ key: string; field: string }>;
  /** Body keys whose list entries were stripped. */
  stripped: string[];
}

/** Body keys the gate reads as free text (refused whole) and as lists (stripped). */
const ORGANIC_GATE_TEXT_KEYS = ["about", "description"] as const;
const ORGANIC_GATE_LIST_KEYS = ["specialties", "certifications", "tags"] as const;

/**
 * The organic-claim gate over one write body for a producer WITHOUT a valid
 * Debio status (the caller checks organicClaimGateApplies first): about /
 * description with an organic claim are listed in `refused`; specialties,
 * certifications and tags are stripped (stripOrganicListForWrite), categories
 * lose organic keys, products go through gateOrganicProductsForWrite (a note
 * with a claim → refused key "products"), skills[].tags are stripped. Keys
 * that are absent or not arrays are left exactly as given. Never mutates the
 * input.
 */
export function gateOrganicFieldsForWrite(input: Record<string, unknown>): OrganicFieldsGate {
  const data: Record<string, unknown> = { ...input };
  const refused: Array<{ key: string; field: string }> = [];
  const stripped: string[] = [];
  for (const k of ORGANIC_GATE_TEXT_KEYS) {
    if (typeof data[k] === "string" && containsOrganicClaim(data[k])) refused.push({ key: k, field: k });
  }
  for (const k of ORGANIC_GATE_LIST_KEYS) {
    const v = data[k];
    if (!Array.isArray(v)) continue;
    const g = stripOrganicListForWrite(v);
    if (g.changed) { data[k] = g.list; stripped.push(k); }
  }
  if (Array.isArray(data.categories)) {
    const g = stripOrganicCategoriesForWrite(data.categories as unknown[]);
    if (g.changed) { data.categories = g.list; stripped.push("categories"); }
  }
  if (Array.isArray(data.products)) {
    const g = gateOrganicProductsForWrite(data.products as unknown[]);
    if (!g.ok) refused.push({ key: "products", field: g.field });
    else if (g.changed) { data.products = g.products; stripped.push("products"); }
  }
  if (Array.isArray(data.skills)) {
    let changed = false;
    const skills = (data.skills as unknown[]).map((sk) => {
      if (!sk || typeof sk !== "object" || !Array.isArray((sk as { tags?: unknown }).tags)) return sk;
      const g = stripOrganicListForWrite((sk as { tags: unknown[] }).tags);
      if (!g.changed) return sk;
      changed = true;
      return { ...(sk as object), tags: g.list };
    });
    if (changed) { data.skills = skills; stripped.push("skills"); }
  }
  return { data, refused, stripped };
}

/** One log line per gate outcome (agent id + field), the doors' shared spelling. */
export function logOrganicClaimGate(door: string, outcome: string, agentId: string, field: string): void {
  console.log(`[organic-claim-gate] ${door}: ${outcome} agent=${agentId} field=${field}`);
}
