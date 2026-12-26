/**
 * rfb-privacy-terms-truth.test.ts — dev-request
 * 2026-09-24-mcp-rate-limit-og-personvern-sannhet, track C2.
 *
 * Proves /personvern (src/routes/seo.ts) and /vilkar (src/routes/discovery.ts)
 * match what the code actually does, and that the old dead/stale duplicate
 * privacy page (discovery.ts's /privacy, /privacy-policy) no longer serves
 * diverging content:
 *
 *   1. /privacy and /privacy-policy now 301-redirect to /personvern instead
 *      of serving their own stale, diverging copy.
 *   2. /personvern (both NO and EN) no longer claims IP/UA hashing is
 *      "irreversible anonymisation" — it correctly says "salted hash /
 *      pseudonymisation", cross-checked against analytics-service.ts
 *      actually salting hashIP() with IP_HASH_SALT.
 *   3. /personvern discloses MCP/A2A tool-call logging storing a RAW
 *      User-Agent, cross-checked against analytics_mcp_calls' actual
 *      schema (database/init.ts) having a `user_agent` column (not just a
 *      hash) and mcp-usage-logger.ts actually writing the raw string.
 *   4. /personvern discloses that ChatGPT/Claude usage routes through
 *      OpenAI/Anthropic's own infrastructure, and that lokal_geocode calls
 *      Kartverket.
 *   5. /personvern discloses cart/order/buyer-token data and retention,
 *      cross-checked against createCart()'s real 7-day expiry and
 *      sweepExpiredCartContactData()'s real 30-day default cutoff.
 *   6. /vilkar no longer claims RFB "does not process transactions" — it
 *      accurately says RFB does not process PAYMENTS (the platform does
 *      create real orders and send order emails).
 *   7. Both pages' "Sist oppdatert"/"Last updated" date reflects this
 *      change (no longer the stale April 2026 dates).
 *   8. (Daniel live 2026-10-11 «fiks personvernsiden») /personvern no longer
 *      claims producer profiles rest on consent: profiles built from public
 *      sources are on legitimate interest, with the sources, the recipients
 *      (AI assistants), Anthropic checks/translation, Tigris backups and
 *      their real 7-day + 4-week retention, the «fjern» removal reply, the
 *      do-not-re-add list and the right to object all disclosed, each
 *      cross-checked against the code that does it.
 *
 * Standalone: npx tsx src/routes/rfb-privacy-terms-truth.test.ts
 */

import fs from "fs";
import path from "path";

export interface TestSummary {
  passed: number;
  failed: number;
  failures: string[];
}

interface InvokeResult {
  found: boolean;
  status: number;
  body: string;
  redirectedTo?: string;
}

function invokeGet(router: any, routePath: string, lang: "no" | "en" = "no"): InvokeResult {
  const layer = (router.stack as any[]).find((l: any) => {
    if (!l.route || !l.route.methods?.get) return false;
    const p = l.route.path;
    return Array.isArray(p) ? p.includes(routePath) : p === routePath;
  });
  if (!layer) return { found: false, status: 0, body: "" };

  let status = 200;
  let body = "";
  let redirectedTo: string | undefined;
  const res: any = {
    status(code: number) { status = code; return this; },
    send(b: unknown) { body = typeof b === "string" ? b : String(b); return this; },
    setHeader() { return this; },
    header() { return this; },
    redirect(codeOrUrl: number | string, maybeUrl?: string) {
      if (typeof codeOrUrl === "number") { status = codeOrUrl; redirectedTo = maybeUrl; }
      else { status = 302; redirectedTo = codeOrUrl; }
      return this;
    },
  };
  const req: any = { lang, params: {}, query: {}, headers: {}, get() { return undefined; } };
  const handler = layer.route.stack[layer.route.stack.length - 1].handle;
  handler(req, res, () => { /* next() */ });
  return { found: true, status, body, redirectedTo };
}

export async function runRfbPrivacyTermsTruthTests(opts: { log?: boolean } = {}): Promise<TestSummary> {
  const log = opts.log ?? false;
  let passed = 0;
  let failed = 0;
  const failures: string[] = [];

  function assertTrue(cond: boolean, label: string): void {
    if (cond) { passed++; if (log) console.log(`  ok ${label}`); }
    else { failed++; failures.push(`✗ ${label}`); if (log) console.log(`  ✗ ${label}`); }
  }
  function assertEq(actual: unknown, expected: unknown, label: string): void {
    if (JSON.stringify(actual) === JSON.stringify(expected)) { passed++; if (log) console.log(`  ok ${label}`); }
    else {
      failed++;
      const msg = `✗ ${label}\n    expected: ${JSON.stringify(expected)}\n    actual:   ${JSON.stringify(actual)}`;
      failures.push(msg);
      if (log) console.log("  " + msg);
    }
  }

  try {
    const { loadConfigsAtBoot } = require("../config/vertical-config") as typeof import("../config/vertical-config");
    try { loadConfigsAtBoot(); } catch { /* already loaded elsewhere, or dir missing in CI */ }
  } catch { /* config module not resolvable standalone; routes fall back to defaults */ }

  const seoRouter = require("./seo").default as any;
  const discoveryRouter = require("./discovery").default as any;

  // ── Ground truth pulled from the actual code, so this test fails if the
  // code and the privacy page's claims about it ever drift apart again. ────
  const dbInitSrc = fs.readFileSync(path.join(__dirname, "..", "database", "init.ts"), "utf8");
  const analyticsServiceSrc = fs.readFileSync(path.join(__dirname, "..", "services", "analytics-service.ts"), "utf8");
  const cartServiceSrc = fs.readFileSync(path.join(__dirname, "..", "services", "cart-service.ts"), "utf8");
  const cartSweepSrc = fs.readFileSync(path.join(__dirname, "..", "services", "cart-contact-sweep.ts"), "utf8");

  assertTrue(
    /CREATE TABLE IF NOT EXISTS analytics_mcp_calls[\s\S]{0,600}user_agent\s+TEXT/.test(dbInitSrc),
    "ground truth: analytics_mcp_calls really does have a user_agent column (raw, per its own schema comment)"
  );
  assertTrue(
    /const IP_HASH_SALT = process\.env\.IP_HASH_SALT/.test(analyticsServiceSrc) &&
      /createHash\("sha256"\)\.update\(IP_HASH_SALT\)\.update\(ip\)/.test(analyticsServiceSrc),
    "ground truth: hashIP() really is salted with IP_HASH_SALT (C2's own code fix)"
  );
  assertTrue(
    /expires_at = new Date\(Date\.now\(\) \+ 7 \* 24 \* 60 \* 60 \* 1000\)/.test(cartServiceSrc),
    "ground truth: createCart() really does set a 7-day expiry"
  );
  assertTrue(
    /cutoffDays: number = 30/.test(cartSweepSrc),
    "ground truth: sweepExpiredCartContactData() really does default to a 30-day cutoff"
  );
  const offsiteBackupSrc = fs.readFileSync(path.join(__dirname, "..", "services", "offsite-backup.ts"), "utf8");
  const outreachTemplateSrc = fs.readFileSync(path.join(__dirname, "..", "services", "rfb-outreach-template.ts"), "utf8");
  const blocklistSrc = fs.readFileSync(path.join(__dirname, "..", "services", "blocklist-service.ts"), "utf8");
  const secondLineJudgeSrc = fs.readFileSync(path.join(__dirname, "..", "services", "second-line-profile-judge.ts"), "utf8");
  assertTrue(
    /export function selectBackupsToDelete\(objects: S3Object\[\], keepDays = 7, keepWeeks = 4\)/.test(offsiteBackupSrc),
    "ground truth: offsite backups keep 7 daily + 4 weekly copies (selectBackupsToDelete defaults)"
  );
  assertTrue(
    /svarer dere bare «fjern», så tar jeg siden ned innen et døgn/.test(outreachTemplateSrc) && /https:\/\/rettfrabonden\.com\/personvern/.test(outreachTemplateSrc),
    "ground truth: the outreach e-mail links /personvern and tells producers to reply «fjern» to have the profile taken down within a day"
  );
  assertTrue(
    /CREATE TABLE IF NOT EXISTS agent_blocklist/.test(dbInitSrc) &&
      /"website_domain" \| "email" \| "email_domain" \| "name_normalized" \| "agent_id" \| "org_nr"/.test(blocklistSrc),
    "ground truth: removed producers go on agent_blocklist by website domain, e-mail, name and org.nr"
  );
  assertTrue(
    /https:\/\/api\.anthropic\.com\/v1\/messages/.test(secondLineJudgeSrc),
    "ground truth: profile checks really call Anthropic's API (second-line-profile-judge.ts)"
  );
  // Review of lokal#1039: the page must not promise more deletion than the code does.
  const dbBackupRouteSrc = fs.readFileSync(path.join(__dirname, "admin-db-backup.ts"), "utf8");
  const deactivateSrc = fs.readFileSync(path.join(__dirname, "admin-agents-deactivate.ts"), "utf8");
  const inboundEmailSrc = fs.readFileSync(path.join(__dirname, "..", "services", "inbound-email-webhook.ts"), "utf8");
  assertTrue(
    /for \(const k of selectBackupsToDelete\(objs\)\)/.test(offsiteBackupSrc),
    "ground truth: the nightly Tigris job prunes with selectBackupsToDelete's defaults (7 days + 4 weeks)"
  );
  assertTrue(
    /pruneBackups\(dir, 10, config\.filenameRe\)/.test(dbBackupRouteSrc),
    "ground truth: manual on-volume backups keep the 10 newest"
  );
  assertTrue(
    /DEFAULT_BACKUP_MAX_AGE_DAYS = 30;/.test(dbBackupRouteSrc) && /createBackupAgeSweepTick/.test(dbBackupRouteSrc) &&
      /createBackupAgeSweepTick/.test(fs.readFileSync(path.join(__dirname, "..", "index.ts"), "utf8")),
    "ground truth: manual on-volume backups are deleted after at most 30 days (default age limit, nightly sweep wired in index.ts)"
  );
  assertTrue(
    /SET is_active = 0/.test(deactivateSrc) && !/DELETE FROM agents/.test(deactivateSrc),
    "ground truth: closed or wrongly registered businesses are deactivated (is_active = 0), never deleted"
  );
  const translationsSrc = fs.readFileSync(path.join(__dirname, "..", "services", "profile-translations.ts"), "utf8");
  const marketplaceSrc = fs.readFileSync(path.join(__dirname, "marketplace.ts"), "utf8");
  assertTrue(
    /DELETE FROM profile_translations/.test(translationsSrc) && /deleteAgentProfileTranslations\(db, agentId\)/.test(marketplaceSrc),
    "ground truth: permanently deleting a profile also deletes its profile_translations + audit rows (slettefrist slice B)"
  );
  assertTrue(
    /CREATE TABLE IF NOT EXISTS crm_contacts[\s\S]{0,300}agent_id TEXT REFERENCES agents\(id\) ON DELETE SET NULL/.test(dbInitSrc) &&
      /CREATE TABLE IF NOT EXISTS rfb_marketing_send_ledger/.test(dbInitSrc),
    "ground truth: CRM contacts survive profile deletion (ON DELETE SET NULL) and the send log exists"
  );
  assertTrue(
    /api\.resend\.com\/emails\/receiving/.test(inboundEmailSrc) && /process\.env\.ADMIN_EMAIL/.test(inboundEmailSrc),
    "ground truth: inbound email is received via Resend and forwarded to the admin mailbox"
  );

  // 2026-12-23: what the page says about searches, positions and Kartverket.
  const seoSrc = fs.readFileSync(path.join(__dirname, "seo.ts"), "utf8");
  const conversationUiSrc = fs.readFileSync(path.join(__dirname, "conversation-ui.ts"), "utf8");
  assertTrue(
    /query: q\.trim\(\) \|\| "\[nær meg\]"/.test(seoSrc) && /if \(results\.length > 0 && !searcherIsBot && !hasBrowserCoords\) \{/.test(seoSrc),
    "ground truth: a search with the visitor's position is counted as words, and is no open conversation"
  );
  {
    const { filterQueryText } = require("../services/search-tracking") as typeof import("../services/search-tracking");
    const stored = filterQueryText({ lat: 60.123, lng: 10.456, location: { lat: 60.123, lng: 10.456 }, radius: 30 });
    assertTrue(!/60\.|10\.4/.test(stored), `ground truth: an API search by position stores no position (${stored})`);
  }
  assertTrue(
    /escapeHtml\(publicText\(group\.queryText\)\)/.test(conversationUiSrc),
    "ground truth: /samtaler shows the search text, with e-mail addresses and phone numbers hidden"
  );
  {
    const app = fs.readFileSync(path.join(__dirname, "..", "public", "app.html"), "utf8");
    assertTrue(app.includes("'&lat=' + userLat.toFixed(3) + '&lng=' + userLng.toFixed(3)") && !/\+ user(?:Lat|Lng)(?!\.toFixed\(3\))/.test(app), "ground truth: /app sends the position to about a hundred metres, no closer");
    // Every place that writes the log goes through one function, which stores no position (src/utils/public-record.test.ts, p2 and p3).
    const loggerSrc = fs.readFileSync(path.join(__dirname, "..", "services", "interaction-logger.ts"), "utf8");
    assertTrue(/const \{ query, metadata, matchedAgentIds \} = withoutAskersPlace\(/.test(loggerSrc) && /hashIP\(opts\.ipAddress\)/.test(loggerSrc) && (loggerSrc.match(/INSERT INTO interactions/g) ?? []).length === 1, "ground truth: the interaction log stores no position, and the address only as the salted hash");
  }
  for (const file of ["seo.ts", "rfb-forside-v2.ts"]) {
    const src = fs.readFileSync(path.join(__dirname, file), "utf8");
    assertTrue(!/coords\.(latitude|longitude)(?!\.toFixed\(3\))/.test(src), `ground truth: ${file} puts the position in an address to about a hundred metres, no closer`);
  }

  // ── 1. /privacy, /privacy-policy: redirect, no more duplicate content ──
  for (const p of ["/privacy", "/privacy-policy"]) {
    const r = invokeGet(discoveryRouter, p);
    assertTrue(r.found, `setup: GET ${p} is registered on discovery.ts`);
    if (!r.found) continue;
    assertEq(r.status, 301, `${p}: 301 redirect (no longer serves its own stale privacy text)`);
    assertEq(r.redirectedTo, "/personvern", `${p}: redirects to /personvern (single source of truth)`);
  }

  // ── 2-5. /personvern content, both languages ────────────────────────────
  for (const lang of ["no", "en"] as const) {
    const r = invokeGet(seoRouter, "/personvern", lang);
    assertTrue(r.found, `setup: GET /personvern (${lang}) is registered`);
    if (!r.found) continue;
    assertEq(r.status, 200, `/personvern (${lang}): renders 200`);
    const body = r.body;

    // No more "irreversible anonymisation" overclaim.
    assertTrue(
      !/ikke-reversibel anonymisering/i.test(body) && !/irreversible anonymisation/i.test(body),
      `/personvern (${lang}): no longer claims IP/UA hashing is "irreversible anonymisation"`
    );
    // Correctly reframed as salted hash / pseudonymisation.
    assertTrue(
      lang === "no"
        ? /saltet SHA-256-hash/.test(body) && /pseudonymisering/.test(body)
        : /salted SHA-256 hash/.test(body) && /pseudonymisation/.test(body),
      `/personvern (${lang}): IP hashing correctly described as a salted hash / pseudonymisation`
    );

    // MCP/A2A tool-call logging disclosed, including the raw User-Agent.
    assertTrue(
      lang === "no"
        ? /MCP\/A2A-verktøykall/.test(body) && /User-Agent/.test(body) && /klartekst/.test(body)
        : /MCP\/A2A tool calls/.test(body) && /User-Agent/.test(body) && /as-is/.test(body),
      `/personvern (${lang}): discloses MCP/A2A tool-call logging stores the raw User-Agent`
    );

    // ChatGPT/Claude route through OpenAI/Anthropic infrastructure.
    assertTrue(
      /OpenAI/.test(body) && /Anthropic/.test(body) && (/ChatGPT/.test(body) && /Claude/.test(body)),
      `/personvern (${lang}): discloses that ChatGPT/Claude usage routes through OpenAI/Anthropic`
    );

    // Kartverket geocoding disclosed.
    assertTrue(
      /Kartverket/.test(body) && /lokal_geocode/.test(body),
      `/personvern (${lang}): discloses that lokal_geocode calls Kartverket`
    );

    // Cart/order/buyer-token data + retention disclosed, matching the real
    // 7-day cart expiry and 30-day contact-data retention.
    assertTrue(
      lang === "no"
        ? /buyer_ref/.test(body) && /7 dager/.test(body) && /30 dager/.test(body)
        : /buyer_ref/.test(body) && /7 days/.test(body) && /30 days/.test(body),
      `/personvern (${lang}): discloses cart/order/buyer-token data with the real 7-day/30-day windows`
    );
    assertTrue(
      lang === "no" ? /vi belaster aldri kort/.test(body) : /we never charge a card/.test(body),
      `/personvern (${lang}): correctly states no payment is charged for orders`
    );

    // "Last updated" no longer the stale date.
    assertTrue(
      !/16\. april 2026/.test(body) && !/16 April 2026/.test(body),
      `/personvern (${lang}): no longer shows the stale 16 April 2026 "last updated" date`
    );
    assertTrue(
      // 2026-10-09: controller changed to AGENTPLATFORM.NO AS (dev-request 2026-10-08-juridisk-info-nettsteder-agentplatform-as).
      // 2026-10-11: legal basis, sources, recipients, AI, backups and the right to object (Daniel live «fiks personvernsiden»).
      // 2026-11-08: AI-answer marker and contact clicks (dev-request 2026-10-14-klikk-fra-ai-svar-per-profil, slice 6).
      // 2026-12-23: open searches, place names, position and what the browser remembers (dev-request 2026-12-22-rfb-nye-forsider-kjopere-og-produsenter).
      // 2026-12-26: part B (dev-request 2026-10-06-personvernerklaeringer-del-a-na-del-b-pa-t).
      lang === "no" ? /Sist oppdatert: 26\. desember 2026/.test(body) : /Last updated: 26 December 2026/.test(body),
      `/personvern (${lang}): "last updated" date reflects this change`
    );

    // ── 9. AI-answer marker and contact clicks (klikk-fra-ai-svar slice 6) ──
    const text = body.replace(/<[^>]+>/g, " ").replace(/&amp;/g, "&").replace(/\s+/g, " ");
    assertTrue(
      /utm_source/.test(text) && /utm_medium/.test(text) && /utm_campaign/.test(text) && /utm_campaign=ai_search/.test(text),
      `/personvern (${lang}): names the utm_* marker on links given to AI assistants`
    );
    assertTrue(
      lang === "no"
        ? /det inneholder ingenting om deg/.test(text) && /telle besøk som kom fra et AI-svar/.test(text)
        : /it contains nothing about you/.test(text) && /count visits that came from an AI answer/.test(text),
      `/personvern (${lang}): says the marker holds nothing about the person and is used to count visits from AI answers`
    );
    assertTrue(
      lang === "no"
        ? /teller vi klikket/.test(text) && /Besøks-ID-en inneholder den samme saltede, forkortede hashen av IP-adressen din/.test(text) && /slettes kontakt-klikk ikke automatisk i dag/.test(text)
        : /we count the click/.test(text) && /The visit ID contains the same salted, truncated hash of your IP address/.test(text) && /contact clicks are not deleted automatically today/.test(text),
      `/personvern (${lang}): discloses contact-click counting, that the visit ID carries the IP hash, and no automatic deletion`
    );
    assertTrue(!/lagres ikke sammen med klikket|not stored with the click|Lagres uten IP-adresse|Stored without IP address/.test(text),
      `/personvern (${lang}): no claim that contact clicks are stored without the IP hash`);
    assertTrue(
      lang === "no"
        ? /<td>Kontakt-klikk<\/td><td>Lagres med besøks-ID-en \(som inneholder den saltede IP-hashen\)\. Slettes ikke automatisk i dag\.<\/td>/.test(body)
          && /<td>Besøk fra AI-svar<\/td><td>Lagres bare som summer per dag, side og AI-tjeneste, uten IP-hash eller annen kobling til den besøkende\. Slettes ikke automatisk i dag\.<\/td>/.test(body)
        : /<td>Contact clicks<\/td><td>Stored with the visit ID \(which contains the salted IP hash\)\. Not deleted automatically today\.<\/td>/.test(body)
          && /<td>Visits from AI answers<\/td><td>Kept only as daily totals per page and AI service, with no IP hash or other link to the visitor\. Not deleted automatically today\.<\/td>/.test(body),
      `/personvern (${lang}): retention rows for contact clicks and AI-answer visits`
    );
    assertTrue(
      lang === "no"
        ? /summeres per dag, side og AI-tjeneste, uten IP-hash eller annen kobling til den besøkende, og summene vises på produsentsidene/.test(text)
        : /summed per day, page and AI service, without the IP hash or any other link to the visitor, and the totals are shown on the producer pages/.test(text),
      `/personvern (${lang}): AI-answer visits summed without the IP hash and shown on producer pages`
    );
    assertTrue(
      lang === "no"
        ? /En klassifisering av klienten \(menneske, AI-assistent, søkemotor eller annen robot\)/.test(text)
        : /A classification of the client \(human, AI assistant, search engine or other bot\)/.test(text),
      `/personvern (${lang}): NO and EN both list the client classification`
    );

    // ── 10. Searches shown openly, place names, position, what the browser remembers ──
    for (const said of lang === "no"
      ? ["Søk fra søkesiden og fra AI-assistenter kan vises åpent på nettsiden, for eksempel på siden «Samtaler». Der står søketeksten, tidspunktet, en produsent som passet og hvilken AI-assistent som spurte når vi kjenner den igjen, men ikke hvem du er.",
        "kan serveren vår slå opp ord fra søket hos Kartverket for å finne ut om de er et sted. Kartverket får ikke vite hvem som søkte.",
        "Nettsiden bruker posisjonen din bare hvis du sier ja når nettleseren spør.", "Vi lagrer ikke posisjonen. På søkesiden står den i adressen til siden", "er det assistenten som avgjør om den sender oss et sted eller en posisjon.",
        "Søk som kan vises åpent Søketeksten, tidspunktet og produsentene som passet, i «Samtaler» og i loggen bak. Vi lagrer også en pseudonymisert IP-hash og hele nettleser-strengen, som viser nettleser og type enhet, men viser dem ikke. Slettes ikke automatisk i dag.",
        "språket, handlelista di og om du har stanset bevegelsen på siden", "Kartverket får ord fra søket når vi leter etter et sted, og søketeksten når verktøyet lokal_geocode brukes."]
      : ["Searches from the search page and from AI assistants can be shown openly on the website, for example on the “Samtaler” (conversations) page. It shows the search text, the time, a producer that matched and which AI assistant asked when we recognise it, but not who you are.",
        "to find out whether they are a place. The authority is not told who searched.",
        "The website uses your location only if you say yes when your browser asks.", "We do not store the location. On the search page it is part of the page address", "the assistant decides whether it sends us a place or a location.",
        "Searches that can be shown openly The search text, the time and the producers that matched, in “Samtaler” (conversations) and in the log behind it. We also store a pseudonymised IP hash and the full browser string, which shows the browser and the type of device, but do not show them. Not deleted automatically today.",
        "the language, your shopping list and whether you have stopped the motion on the page", "receives words from the search when we look for a place, and the search text when the lokal_geocode tool is used."]) {
      assertTrue(text.replace(/\s+([.,])/g, "$1").includes(said), `/personvern (${lang}): says «${said.slice(0, 60)}…»`);
    }

    // ── 8. Producer profiles: real legal basis, sources, recipients, AI, backups, objection ──
    assertTrue(
      !/Selgerprofil \(offentlig info\)/.test(body) && !/Seller profile \(public info\)/.test(body),
      `/personvern (${lang}): no longer claims producer profiles rest on consent ("Selgerprofil (offentlig info)" row gone)`
    );
    assertTrue(
      lang === "no"
        ? /<td>Produsentprofiler fra offentlige kilder<\/td><td>Berettiget interesse<\/td>/.test(body)
        : /<td>Producer profiles from public sources<\/td><td>Legitimate interest<\/td>/.test(body),
      `/personvern (${lang}): profiles built from public sources are on legitimate interest`
    );
    assertTrue(
      (lang === "no" ? /Brønnøysundregistrene/.test(body) : /Brønnøysund Register Centre/.test(body)) &&
        /Debio/.test(body) && /Google Places/.test(body),
      `/personvern (${lang}): names the public sources profiles are built from (same as /proveniens)`
    );
    assertTrue(
      lang === "no"
        ? /Hvem som får opplysningene/.test(body) && /KI-assistenter/.test(body)
        : /Who receives the data/.test(body) && /AI assistants/.test(body),
      `/personvern (${lang}): discloses recipients, including AI assistants fetching public profiles`
    );
    assertTrue(
      lang === "no" ? /<h3>KI hos Anthropic<\/h3>/.test(body) : /<h3>AI at Anthropic<\/h3>/.test(body),
      `/personvern (${lang}): discloses profile checks and translation at Anthropic`
    );
    assertTrue(
      /Tigris/.test(body) &&
        (lang === "no" ? /beholdes i 7 dager, og én kopi per uke i 4 uker til/.test(body) : /kept for 7 days, and one copy per week for 4 more weeks/.test(body)),
      `/personvern (${lang}): discloses Tigris backups with the real 7-day + 4-week retention`
    );
    assertTrue(
      lang === "no" ? /«fjern»/.test(body) && /sperreliste/.test(body) : /\u201cfjern\u201d/.test(body) && /do-not-re-add list/.test(body),
      `/personvern (${lang}): discloses the «fjern» removal reply and the do-not-re-add list`
    );
    assertTrue(
      lang === "no" ? /<strong>Protestere<\/strong>/.test(body) : /<strong>Object<\/strong>/.test(body),
      `/personvern (${lang}): states the right to object`
    );
    // Review of lokal#1039: deletion and retention claims match the code.
    assertTrue(
      !/inntil ca\. 5 uker/.test(body) && !/up to about 5 weeks/.test(body) &&
        (lang === "no" ? /de ti nyeste beholdes, og ingen kopi lever lenger enn 30 dager/.test(body) : /the ten newest are kept, and never longer than 30 days/.test(body)),
      `/personvern (${lang}): backups disclose the manual on-volume copies with the 30-day limit`
    );
    assertTrue(
      !/profilen og tilknyttet data/.test(body) && !/your profile and associated data removed/.test(body) &&
        (lang === "no" ? /<td>E-postkorrespondanse, meldinger i kontaktskjemaet og utsendingslogg<\/td><td>Ingen automatisk sletting i dag/.test(body)
          : /<td>Email correspondence, contact-form messages and send log<\/td><td>No automatic deletion today/.test(body)),
      `/personvern (${lang}): says e-mail correspondence and the send log are not deleted with the profile`
    );
    assertTrue(
      lang === "no" ? /skjules, men blir liggende i databasen/.test(body) : /are hidden, but stay in the database/.test(body),
      `/personvern (${lang}): closed or wrongly registered businesses are hidden, not deleted`
    );
    assertTrue(
      /Resend/.test(body) && /Gmail/.test(body),
      `/personvern (${lang}): names Resend and Gmail for sending and receiving e-mail`
    );
    assertTrue(
      lang === "no"
        ? /Oversatte utgaver av profilteksten \(engelsk og svensk\) slettes sammen med profilen\./.test(body) &&
            /oversatte utgaver av profilteksten slettes sammen med den\./.test(body) &&
            !/blir liggende til vi sletter dem/.test(body)
        : /Translated versions of the profile text \(English and Swedish\) are deleted together with the profile\./.test(body) &&
            /translated versions of the profile text are deleted with it\./.test(body) &&
            !/stay in the database until we delete them/.test(body) &&
            !/stay until we delete them on request/.test(body),
      `/personvern (${lang}): says translated profile text is deleted together with the profile (matches deleteAgentProfileTranslations ground truth)`
    );
    assertTrue(
      lang === "no"
        ? /<td>Hentebestillinger<\/td><td>Avtale<\/td>/.test(body)
        : /<td>Pickup orders<\/td><td>Contract<\/td>/.test(body),
      `/personvern (${lang}): pickup orders listed on contract (both languages)`
    );
    // ChatGPT app re-review 2026-10-03: lokal_cart_submit takes optional
    // buyer contact fields that reach a producer only with contact_consent.
    assertTrue(
      lang === "no"
        ? /sendes videre til en produsent bare hvis du samtykker/.test(body)
        : /passed to a producer only if you agree to share them/.test(body),
      `/personvern (${lang}): says buyer contact details reach a producer only with consent`
    );
    // ChatGPT app re-review 2026-10-03: the page said page visits had "no
    // automatic expiry" while the MCP log "followed the same 60-day window"
    // as them — contradictory, and both wrong against index.ts's daily
    // auto-prune (RFB_AUTO_PRUNE_DAYS, default 60), which rolls up and
    // deletes raw page views, searches and MCP calls.
    assertTrue(
      !/Ingen automatisk utløp/.test(body) && !/No automatic expiry/.test(body),
      `/personvern (${lang}): no longer claims page visits have no automatic expiry`
    );
    assertTrue(
      lang === "no"
        ? /Enkeltbesøk \(med pseudonymisert IP-hash\) slettes automatisk etter 60 dager/.test(body)
        : /Individual page visits \(with the pseudonymised IP hash\) are deleted automatically after 60 days/.test(body),
      `/personvern (${lang}): states the 60-day automatic deletion of raw page visits`
    );
  }

  // ── 6. /vilkar: no more "does not process transactions" overclaim ──────
  {
    const r = invokeGet(discoveryRouter, "/vilkar");
    assertTrue(r.found, "setup: GET /vilkar is registered");
    if (r.found) {
      assertEq(r.status, 200, "/vilkar: renders 200");
      assertTrue(
        !/gjennomfører ikke transaksjoner/.test(r.body) && !/does not process transactions/.test(r.body),
        "/vilkar: no longer claims the platform does not process transactions (it does create orders)"
      );
      assertTrue(
        /betalingsformidler/.test(r.body) && /payment processor/.test(r.body),
        "/vilkar: correctly narrows the claim to \"not a payment processor\" (both languages present, same page)"
      );
      assertTrue(
        !/20\. april 2026/.test(r.body) && !/20 April 2026/.test(r.body),
        "/vilkar: no longer shows the stale 20 April 2026 \"last updated\" date"
      );
      assertTrue(
        // 2026-10-09: operator changed to AGENTPLATFORM.NO AS (dev-request 2026-10-08-juridisk-info-nettsteder-agentplatform-as).
        /Sist oppdatert:<\/strong> 9\. oktober 2026/.test(r.body) && /Last updated:<\/strong> 9 October 2026/.test(r.body),
        "/vilkar: \"last updated\" date reflects this change (both languages)"
      );
    }
  }

  // ── 9b. The slice-6 text matches the code ──
  {
    const root = path.join(__dirname, "..");
    const utmSrc = fs.readFileSync(path.join(root, "utils", "url-utm.ts"), "utf8");
    assertTrue(/addUtmParams\(url, aiSourceFromClient\(clientIdentity\), medium, "ai_search"\)/.test(utmSrc),
      "code: links given to AI assistants carry utm_campaign=ai_search (addAiUtmParams)");
    const initSrc = fs.readFileSync(path.join(root, "database", "init.ts"), "utf8");
    const cc = initSrc.match(/CREATE TABLE IF NOT EXISTS contact_clicks \(([\s\S]*?)\)\s*`/);
    assertTrue(!!cc && !/\bip\b|ip_hash/i.test(cc[1]), "code: contact_clicks has no IP column");
    assertTrue(!/ALTER TABLE contact_clicks ADD COLUMN ip/i.test(initSrc), "code: no IP column is added to contact_clicks later");
    const pac = initSrc.match(/CREATE TABLE IF NOT EXISTS profile_ai_clicks \(([\s\S]*?)\)\s*`/);
    assertTrue(!!pac && /\bday\b/.test(pac[1]) && /\bai_vendor\b/.test(pac[1]) && !/session|ip/i.test(pac[1]),
      "code: profile_ai_clicks holds daily totals per AI service, no session or IP");
    const analyticsSrc = fs.readFileSync(path.join(root, "services", "analytics-service.ts"), "utf8");
    assertTrue(/return `\$\{ipHash\}:\$\{humanDeviceBucket\(ua\)\}:\$\{uniqueSuffix\}`/.test(analyticsSrc) && /return sessionManager\.getOrCreate\(ipHash, userAgent\)|sessionIdFor\(/.test(analyticsSrc),
      "code: the visit ID starts with the salted IP hash (as the page says)");
    const walk = (d: string): string[] => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) =>
      e.isDirectory() ? walk(path.join(d, e.name)) : (e.name.endsWith(".ts") && !e.name.endsWith(".test.ts") ? [path.join(d, e.name)] : []));
    const prodSrc = walk(root).map((f) => fs.readFileSync(f, "utf8")).join("\n");
    assertTrue(!/DELETE\s+FROM\s+contact_clicks/i.test(prodSrc) && !/DELETE\s+FROM\s+profile_ai_clicks/i.test(prodSrc),
      "code: no automatic deletion of contact_clicks or profile_ai_clicks (as the page says) — update /personvern if one is added");
    const pfSrc = fs.readFileSync(path.join(root, "routes", "seo.ts"), "utf8");
    assertTrue(/aiClicksPfStatFor\(/.test(pfSrc), "code: producer pages render the AI-click totals");
    const trackSrc = fs.readFileSync(path.join(root, "routes", "contact-tracking.ts"), "utf8");
    assertTrue(/INSERT INTO contact_clicks \(agent_id, kind, session_id, is_bot, utm_source, ai_source\)/.test(trackSrc),
      "code: a contact click stores producer, button, visit ID and source (as the page says)");
  }

  // ── Contact-form forwarding paragraph (Daniel-approved wording 2026-12-14; English since 2026-12-26) ──
  {
    const r = invokeGet(seoRouter, "/personvern", "no");
    const plainNo = r.body.replace(/<[^>]+>/g, "").replace(/&amp;/g, "&").replace(/\s+/g, " ");
    assertTrue(plainNo.includes('Meldinger via kontaktskjema på en profil: Når du sender en melding via skjemaet på en produsents profil, videresender vi navnet ditt, e-postadressen din og meldingen til produsentens e-postadresse via Resend (USA). Vi lagrer ikke meldingen selv. Vi fører en teknisk logg uten navn, e-postadresse eller meldingstekst. Grunnlaget er vår berettigede interesse i å formidle henvendelsen du ber oss sende.'),
      "/personvern (no): carries the approved contact-form forwarding paragraph (produsent)");
    assertTrue(/<strong>Meldinger via kontaktskjema på en profil:<\/strong>/.test(r.body), "/personvern (no): the paragraph lead-in is bold");
    const en = invokeGet(seoRouter, "/personvern", "en");
    assertTrue(!en.body.includes("Meldinger via kontaktskjema"), "/personvern (en): no Norwegian paragraph");
    const plainEn = en.body.replace(/<[^>]+>/g, "").replace(/&amp;/g, "&").replace(/\s+/g, " ");
    assertTrue(plainEn.includes("Messages through the contact form on a profile: When you send a message through the form on a producer's profile, we forward your name, your email address and the message to the producer's email address via Resend (USA). We do not store the message itself. We keep a technical log without names, email addresses or message text. The basis is our legitimate interest in passing on the enquiry you ask us to send."),
      "/personvern (en): carries the same paragraph in English");
  }

  // ── 11. Part B: Anthropic's two roles, Turnstile, the forms, Brave Search ──
  {
    const root = path.join(__dirname, "..");
    const read = (...p: string[]) => fs.readFileSync(path.join(root, ...p), "utf8");
    const flyToml = fs.readFileSync(path.join(root, "..", "fly.toml"), "utf8");
    const walk = (d: string): string[] => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) =>
      e.isDirectory() ? walk(path.join(d, e.name)) : (e.name.endsWith(".ts") && !e.name.endsWith(".test.ts") ? [path.join(d, e.name)] : []));
    const prodSrc = walk(root).map((f) => fs.readFileSync(f, "utf8")).join("\n");

    // What the code does.
    const requests = read("services", "profile-requests.ts");
    const requestPages = read("routes", "profile-requests.ts");
    const contact = read("routes", "contact.ts");
    const seo = read("routes", "seo.ts");
    const turnstile = /<script src="https:\/\/challenges\.cloudflare\.com\/turnstile\/v0\/api\.js" async defer><\/script>/g;
    assertTrue((seo.match(turnstile) ?? []).length === 1 && (requestPages.match(turnstile) ?? []).length === 1 && /RFB_PROFILE_REQUESTS_ENABLED = '1'/.test(flyToml),
      "code: Turnstile loads on the contact page and on the two profile-request forms, which are on");
    assertTrue(/INSERT INTO crm_contacts/.test(contact) && /INSERT INTO crm_messages/.test(contact) && /sendAdminContactFormCopy\(/.test(contact) && !/DELETE\s+FROM\s+crm_(messages|contacts)/i.test(prodSrc),
      "code: a contact-form message is stored in the customer-service system and copied by e-mail, and nothing deletes it automatically");
    assertTrue(/INSERT INTO profile_requests \(id, platform, kind, name, place, link_or_phone, reply_email, status, created_at\)/.test(requests) &&
      /kind === "lag_profil" \? input\.linkOrPhone : null, kind === "lag_profil" \? input\.email : null/.test(requests),
      "code: a tip holds a name and a place only; a profile request also a link or phone number and an e-mail address");
    assertTrue(/SET status = 'closed'[^`]*reply_email = NULL/.test(requests) && /CHECK \(status = 'open' OR reply_email IS NULL\)/.test(requests) && !/DELETE\s+FROM\s+profile_requests/i.test(prodSrc),
      "code: closing a request deletes the e-mail address, and nothing deletes the rest automatically");
    assertTrue(/https:\/\/api\.search\.brave\.com\/res\/v1\/web\/search/.test(read("services", "search-enrich.ts")) && /braveSearch\(query, braveKey/.test(read("routes", "admin-rfb-website-discovery.ts")) &&
      /const query = `"\$\{t\.name\}" \$\{geo\}`\.trim\(\)/.test(read("services", "search-enrich-sweep.ts")),
      "code: Brave Search is asked with the name and place of the business");
    assertTrue(/https:\/\/api\.anthropic\.com\/v1\/messages/.test(read("services", "second-line-profile-judge.ts")) && /https:\/\/api\.anthropic\.com\/v1\/messages/.test(read("routes", "admin-agents.ts")),
      "code: AI checks and short descriptions go through the API of Anthropic");
    assertTrue(/PROFILE_TRANSLATIONS_ENABLED = 'false'/.test(flyToml) && /PROFILE_TRANSLATIONS_WORKER_ENABLED = 'false'/.test(flyToml),
      "code: the API translates no profile text (we do it in Claude, as the page says)");
    const places = require("../services/places-match") as typeof import("../services/places-match");
    assertTrue(places.GOOGLE_RATING_FETCH_ENABLED === false && places.PLACES_ADDRESS_FETCH_ENABLED === false,
      "code: no lookups at Google Places today (name it as a recipient on /personvern if a switch is turned on)");
    const pageSrc = fs.readdirSync(path.join(root, "routes")).filter((f) => (f === "seo.ts" || f.startsWith("rfb-")) && f.endsWith(".ts") && !f.endsWith(".test.ts")).map((f) => read("routes", f)).join("\n");
    assertTrue(!/tile\.openstreetmap|api\.mapbox\.com|fonts\.(googleapis|gstatic)|unpkg\.com/.test(pageSrc),
      "code: the pages load no map images or fonts from others (name them on /personvern if they do)");

    // What the page says.
    const say = (lang: "no" | "en") => {
      const html = invokeGet(seoRouter, "/personvern", lang).body;
      return { html, text: html.replace(/<[^>]+>/g, "").replace(/\s+/g, " ") };
    };
    const [no, en] = [say("no"), say("en")];
    for (const [lang, page, sentences] of [
      ["no", no, [
        "Anthropic i to roller. KI-kontroll og korte beskrivelser på serveren vår går via API-et til Anthropic. Da behandler Anthropic opplysningene på våre vegne, som databehandler. Når vi selv arbeider i Claude med å kontrollere og oversette profiler og lese og besvare henvendelser, kan profilopplysninger og innholdet i e-poster og skjemaer gå til Anthropic Ireland, Limited, som er selvstendig behandlingsansvarlig for det de mottar, og som kan overføre det videre til USA.",
        "Cloudflare (Turnstile) sjekker at det ikke er en robot som bruker kontaktskjemaet, tipsskjemaet eller skjemaet der du ber oss lage en profil.",
        "Kontaktskjemaet vårt: navn, e-postadresse, emne og meldingen du skriver på kontaktsiden. Vi lagrer dem i kundeservicesystemet vårt og får en kopi på e-post, slik at vi kan svare deg.",
        "Tips om en produsent: navnet og stedet du skriver. Vi lagrer ingenting om deg sammen med tipset.",
        "Vi bruker e-postadressen til å svare deg og til å sjekke om forespørselen er sendt før eller er sperret, og sletter den fra forespørselen når den er ferdig behandlet. Navnet, stedet og lenken eller telefonnummeret blir liggende. Har vi svart deg på e-post, kan adressen fortsatt ligge i utsendingsloggen.",
        "Claude hjelper oss også med å lese og besvare e-post og skjemaer som sendes til oss. Da kan profilopplysninger, tekst fra offentlige nettsider og innholdet i e-poster og skjemaer behandles hos Anthropic i USA.",
        "KI-kontroll, beskrivelser, oversettelse og håndtering av e-post og skjemaer skjer hos Anthropic (USA)",
        "Når du søker langs en reiserute, kan Kartverket få stedsnavnene du skriver, og Mapbox (USA) får koordinatene til stedene for å regne ut kjøreruta. Søket går fra serveren vår, så de får ikke IP-adressen din.",
        "Kjøreruter regnes ut hos Mapbox (USA) når du søker langs en reiserute",
        "Hvilken kanal som ble brukt (nettsiden, API, MCP, A2A)", "Pseudonymisert IP-hash og samme klassifisering av klienten som for sidebesøk (slik at søk fra roboter kan holdes utenfor tallene)",
        "Begrense bruken \u2014 du kan be oss om å begrense bruken av opplysninger om deg", "Få med deg opplysningene (dataportabilitet) \u2014 opplysninger du selv har gitt oss med samtykke eller for en avtale",
        "Brave Search (nettsøk etter produsentens nettside; søket inneholder virksomhetens navn og sted)",
        "Nettsøk etter produsentens nettside går via Brave Search (USA)", "Robotsjekken på skjemaene leveres av Cloudflare, som er et amerikansk selskap",
      ]],
      ["en", en, [
        "Anthropic in two roles. AI checks and short descriptions on our server go through the API of Anthropic. Anthropic then processes the data on our behalf, as a data processor. When we work in Claude ourselves to check and translate profiles and to read and answer enquiries, profile data and the content of emails and forms can go to Anthropic Ireland, Limited, which is an independent data controller for what it receives and may transfer it on to the USA.",
        "Cloudflare (Turnstile) checks that the contact form, the tip form or the form for asking us to create a profile is not being used by a robot.",
        "Our contact form: the name, email address, subject and message you write on the contact page. We store them in our customer-service system and get a copy by email, so that we can answer you.",
        "Tips about a producer: the name and the place you write. We store nothing about you together with the tip.",
        "We use the email address to answer you and to check whether the request has been sent before or is blocked, and delete it from the request when the request has been dealt with. The name, the place and the link or phone number stay. If we have answered you by email, the address can still be in the send log.",
        "Claude also helps us read and answer emails and forms sent to us. Profile data, text from public web pages and the content of emails and forms can then be processed by Anthropic in the USA.",
        "AI checks, descriptions, translation and handling of emails and forms take place at Anthropic (USA)",
        "When you search along a route, Kartverket (the Norwegian Mapping Authority) may get the place names you type, and Mapbox (USA) gets the coordinates of the places to work out the driving route. The search goes from our server, so they do not get your IP address.",
        "Driving routes are worked out at Mapbox (USA) when you search along a route",
        "Which channel was used (the website, API, MCP, A2A)", "Pseudonymised IP hash and the same classification of the client as for page visits (so that searches by robots can be kept out of the figures)",
        "Restrict the use \u2014 you can ask us to restrict the use of data about you", "Take your data with you (data portability) \u2014 data you have given us yourself, with your consent or for a contract",
        "Brave Search (web search for the producer's website; the query contains the name and place of the business)",
        "Web searches for the producer's website go through Brave Search (USA)", "The robot check on the forms is provided by Cloudflare, which is a US company",
      ]],
    ] as Array<["no" | "en", { html: string; text: string }, string[]]>) {
      for (const said of sentences) assertTrue(page.text.includes(said), `/personvern (${lang}): says «${said.slice(0, 60)}…»`);
      assertTrue(!/24 måneder|24 months/i.test(page.text), `/personvern (${lang}): promises no deletion after 24 months`);
      const providers = (page.html.match(/<strong>(?:Leverandører vi bruker|Providers we use):<\/strong>[\s\S]*?<\/li>/) || [""])[0];
      assertTrue(providers.length > 0 && !/Google Places|OpenStreetMap|Google Fonts/.test(providers), `/personvern (${lang}): the provider list names no lookups or map images we do not use`);
    }
    assertTrue(/<td>E-post og skjemaer du sender oss, og svarene våre<\/td><td>Berettiget interesse<\/td>/.test(no.html) && /<td>Emails and forms you send us, and our replies<\/td><td>Legitimate interest<\/td>/.test(en.html),
      "/personvern: both languages state the basis for forms sent to us");
    assertTrue(/<td>Tips om produsenter og forespørsler om å lage en profil<\/td><td>E-postadressen din slettes fra forespørselen når den er ferdig behandlet\. Navnet, stedet og lenken eller telefonnummeret blir liggende og slettes ikke automatisk i dag\./.test(no.html) &&
      /<td>Tips about producers and requests to create a profile<\/td><td>Your email address is deleted from the request when the request has been dealt with\. The name, the place and the link or phone number stay and are not deleted automatically today\./.test(en.html),
      "/personvern: both languages state how long tips and requests are kept");

    // Review of lokal#1945 (2026-12-26).
    assertTrue(/isBlocked\(\{ email: input\.email \}\)/.test(requests) && /return \{ status: "duplicate" \}/.test(requests) && /r\.reply_email\) === wanted/.test(requests),
      "code: the address of a profile request is also compared with the blocklist and with the open requests");
    assertTrue(/<td>Robotsjekk på skjemaene<\/td><td>Berettiget interesse<\/td>/.test(no.html) && /<td>Robot check on the forms<\/td><td>Legitimate interest<\/td>/.test(en.html),
      "/personvern: both languages state the basis of the robot check");
    assertTrue(/<td>Bildeopplasting<\/td>/.test(no.html) && !/Bildeoppasting/.test(no.html), "/personvern (no): «Bildeopplasting» is spelled right");
    const corridor = read("services", "route-corridor-service.ts");
    assertTrue(/api\.mapbox\.com\/directions\/v5\/mapbox\/driving\//.test(corridor) && /geocodingService\.geocode\(opts\.from\)/.test(corridor) && /await this\.lookupKartverket\(key\)/.test(read("services", "geocoding-service.ts")),
      "code: a route search asks Mapbox from the server, and place names we do not know are looked up at Kartverket");

    const knowledge = read("services", "knowledge-service.ts");

    // Ownership claims: the code lives 24 hours, and nothing prunes the claimant's details.
    assertTrue(/export const CLAIM_CODE_VALID_HOURS = 24;/.test(knowledge), "code: a verification code works for 24 hours");
    assertTrue(no.text.includes("Koden virker i 24 timer. Navnet, e-postadressen og telefonnummeret du oppga, slettes ikke automatisk i dag") && en.text.includes("The code works for 24 hours. The name, email address and phone number you gave are not deleted automatically today") && !/Uverifiserte claims|Unverified claims/.test(no.text + en.text),
      "/personvern: both languages give the code its real lifetime and say the claimant's details stay");

    // Sign-in links: 15 minutes for the seller page and an approved claim, 7 days for the owner page.
    const portal = read("routes", "owner-portal.ts");
    assertTrue(/const MAGIC_LINK_VALID_HOURS = 7 \* 24;/.test(portal) && /const OWNER_CLAIM_LINK_VALID_MS = 15 \* 60 \* 1000;/.test(portal) && /createMagicLink[\s\S]{0,1500}?Date\.now\(\) \+ 15 \* 60 \* 1000/.test(knowledge),
      "code: the owner-page link lives 7 days, the seller link and the claim-approval link 15 minutes");
    assertTrue(/verifyMagicLink[\s\S]{0,2500}?DELETE FROM magic_links WHERE datetime\(expires_at\) < datetime\('now', '-1 hour'\)/.test(knowledge),
      "code: links that expired over an hour ago are deleted at a seller sign-in");
    assertTrue(no.text.includes("Lenken til eiersiden virker i 7 dager.") && en.text.includes("The link to the owner page works for 7 days.") && !/Lenken er gyldig i 15 minutter|The link is valid for 15 minutes/.test(no.text + en.text),
      "/personvern: both languages give the owner-page link its real lifetime");

    // Images: no page has an upload field, and the producer's own pages do not offer images. The API keeps the files
    // in a temporary folder, removes none of them itself, and can pass them on to Anthropic or OpenAI.
    const scan = read("routes", "scan.ts");
    const vision = read("services", "vision-provider.ts");
    const sources = (dir: string): string[] => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
      e.isDirectory() ? sources(path.join(dir, e.name)) : /\.(ts|js|html)$/.test(e.name) && !/\.test\.ts$/.test(e.name) ? [path.join(dir, e.name)] : []);
    const uploadFields = sources(path.join(__dirname, "..")).filter((f) => /<input[^>]*type=\\?["']?file\b/i.test(fs.readFileSync(f, "utf8")));
    assertEq(uploadFields.length, 0, "code: no page has a file field");
    assertTrue(/const uploadDir = "\/tmp\/lokal-uploads";/.test(scan) && /multer\.diskStorage/.test(scan) && !/unlink|rmSync|fs\.rm\b/.test(scan + vision),
      "code: images sent to the API land in a temporary folder and are not deleted by a timer");
    assertTrue(/https:\/\/api\.anthropic\.com\/v1\/messages/.test(vision) && /https:\/\/api\.openai\.com\/v1\//.test(vision), "code: the images can go to Anthropic or OpenAI");
    for (const [lang, page, said] of [
      ["no", no, ["Nettsiden har ingen opplasting av bilder i dag. API-et kan ta imot bilder for å kjenne igjen produkter. Bildene legges i en midlertidig mappe på serveren og kan sendes til en ekstern AI-tjeneste (Anthropic Claude eller OpenAI).", "Ligger i en midlertidig mappe på serveren, uten fast slettefrist. Vi sletter på forespørsel.", "Du velger selv om du sender bilder til API-et."]],
      ["en", en, ["The website has no image upload today. The API can accept images to recognise products. The images are placed in a temporary folder on the server and may be sent to an external AI service (Anthropic Claude or OpenAI).", "Placed in a temporary folder on the server, with no fixed deletion date. We delete them on request.", "You choose yourself whether to send images to the API."]],
    ] as Array<["no" | "en", { html: string; text: string }, string[]]>)
      assertTrue(said.every((s) => page.text.includes(s)) && !/Selgere kan laste opp|laster selv opp bilder|beskrivelse, bilder|Sellers can upload|upload images yourself|description, images/.test(page.text),
        `/personvern (${lang}): says where images come from and go, and no longer that producers upload them`);

    // API keys: what is stored, what the count holds, and what an erase removes.
    const keyRoutes = read("routes", "consumer-keys.ts");
    const identity = read("middleware", "consumer-identity.ts");
    assertTrue(/INSERT INTO consumer_api_keys \(key_hash, label, contact_email, rate_tier\)/.test(keyRoutes) && /INSERT INTO consumer_usage_ledger \(key_id, endpoint_or_tool, day, call_count\)/.test(identity) && /return `\$\{req\.method\} \$\{req\.path\}`;/.test(identity),
      "code: a key stores a hash, a name and an email address, and calls are counted per day and tool or address");
    assertTrue(/router\.post\("\/keys\/erase"/.test(keyRoutes) && /SET label = NULL, contact_email = NULL, deleted_at = datetime\('now'\)/.test(keyRoutes) &&
      !sources(path.join(__dirname, "..")).some((f) => /DELETE FROM consumer_(api_keys|usage_ledger)/.test(fs.readFileSync(f, "utf8"))),
      "code: an erase removes the name and the address, and nothing deletes the key's hash or its count");
    assertTrue(no.text.includes("API-nøkkel (frivillig): Henter du en gratis API-nøkkel, lagrer vi en hash av nøkkelen og navnet og e-postadressen du eventuelt oppgir. Vi teller også kall per dag for hvert verktøy eller hver adresse nøkkelen brukes på.") &&
      en.text.includes("API key (optional): If you get a free API key, we store a hash of the key and the name and email address you may give. We also count calls per day for each tool or address the key is used on."),
      "/personvern: both languages say what an API key stores");
    assertTrue(no.html.includes("<tr><td>API-nøkler</td><td>Navnet og e-postadressen du eventuelt oppga, slettes ikke automatisk i dag. Du kan slette dem selv med <code>POST /api/keys/erase</code>, eller be oss om det. Hashen av nøkkelen og tellingen av kall blir liggende.</td></tr>") &&
      en.html.includes("<tr><td>API keys</td><td>The name and email address you may have given are not deleted automatically today. You can delete them yourself with <code>POST /api/keys/erase</code>, or ask us to. The hash of the key and the count of calls stay.</td></tr>") &&
      /<td>API-nøkler<\/td><td>Samtykke<\/td>/.test(no.html) && /<td>API keys<\/td><td>Consent<\/td>/.test(en.html),
      "/personvern: both languages say how the name and address on an API key are deleted, what stays, and the basis");

    // Carts and orders: only the buyer (or a producer's answer) changes them, and the nightly job clears contact details only.
    const deletesOrders = sources(path.join(__dirname, "..")).filter((f) => /DELETE FROM (carts|orders|order_items|order_events)\b/.test(fs.readFileSync(f, "utf8")));
    assertEq(deletesOrders.length, 0, "code: nothing deletes carts or orders");
    assertTrue(!/DELETE FROM/.test(cartSweepSrc), "code: the nightly job for buyers' contact details deletes no rows");
    assertTrue(no.text.includes("Innholdet i kurver og bestillinger (produkter, produsenter, hentetid og status) slettes ikke automatisk i dag.") && en.text.includes("The contents of carts and orders (products, producers, pickup time and status) are not deleted automatically today."),
      "/personvern: both languages say that carts and orders stay");

    // What the browser remembers for a producer: the sign-in, and a claim that is waiting for its code.
    const sellerPage = read("public", "selger.html");
    assertTrue(/localStorage\.setItem\('lokal_session'/.test(sellerPage) && /localStorage\.setItem\('rfb_open_claim'/.test(sellerPage), "code: the seller page keeps the sign-in and an open claim in the browser");
    assertTrue(no.text.includes("Er du produsent, husker den også innloggingen din og et påbegynt krav om en profil.") && en.text.includes("If you are a producer, it also remembers your sign-in and a claim to a profile that you have started."),
      "/personvern: both languages say that the browser remembers a started claim");

    // The retention tables: the same rows in the same order, and the same facts in each row.
    const history = read("services", "traffic-history-compute.ts");
    assertTrue(/analytics_mcp_calls is pruned after 60 days/.test(history) && /lookups\.mcp, a2a: lookups\.a2a/.test(history) && /period TEXT NOT NULL,\s*-- 'day' \| 'week' \| 'month'/.test(read("database", "init.ts")),
      "code: counts from the MCP/A2A log are kept per day, week and month, per channel");
    const retention = (html: string): Array<[string, string]> => {
      const table = html.slice(html.search(/<h2>(Hvor lenge vi lagrer data|How long we keep data)<\/h2>/)).split("</table>")[0]!;
      return [...table.matchAll(/<tr><td>([\s\S]*?)<\/td><td>([\s\S]*?)<\/td><\/tr>/g)].map((m) => [m[1]!.replace(/<[^>]+>/g, ""), m[2]!.replace(/<[^>]+>/g, "")]);
    };
    const SAME_ROW: Array<[string, string]> = [
      ["Sidebesøk-analytikk", "Page-visit analytics"], ["Søkelogger", "Search logs"], ["Søk som kan vises åpent", "Searches that can be shown openly"],
      ["Besøk fra AI-svar", "Visits from AI answers"], ["Kontakt-klikk", "Contact clicks"], ["Krav om å overta en profil, og verifiseringskoder", "Claims to take over a profile, and verification codes"], ["Innloggingslenker", "Sign-in links"],
      ["Claim-token (innlogging)", "Claim token (sign-in)"], ["Produsentprofil", "Producer profile"], ["Bilder sendt til API-et", "Images sent to the API"], ["API-nøkler", "API keys"],
      ["MCP/A2A-verktøykall-logg", "MCP/A2A tool-call log"], ["Handlekurv (uten kontaktinfo ennå)", "Shopping cart (no contact details yet)"],
      ["Kjøperkontaktinfo (navn/e-post/telefon/merknad)", "Buyer contact details (name/email/phone/note)"], ["Sikkerhetskopier av databasen", "Database backups"],
      ["E-postkorrespondanse, meldinger i kontaktskjemaet og utsendingslogg", "Email correspondence, contact-form messages and send log"],
      ["Tips om produsenter og forespørsler om å lage en profil", "Tips about producers and requests to create a profile"], ["Sperreliste", "Do-not-re-add list"],
    ];
    /** What a row promises, in a form the two languages share. */
    const NEVER = /slettes ikke automatisk|ikke slettes automatisk|Ingen automatisk sletting|not deleted automatically|No automatic deletion/gi;
    const facts = (s: string): string => JSON.stringify({
      numbers: (s.match(/\d+/g) ?? []).sort(),
      dayWeekMonth: /dag, uke og måned|day, week and month/.test(s),
      perChannel: /per kanal|per channel/.test(s),
      ipHash: /IP-hash|IP hash/.test(s),
      deletedByItself: /slettes automatisk|deleted automatically|auto-deleted/i.test(s.replace(NEVER, "")),
      notDeletedByItself: s.search(NEVER) >= 0,
      onRequest: /på forespørsel|on request|Ber du oss|If you ask us/.test(s),
      sendLog: /utsendingslogg/.test(s) || /send log/.test(s),
    });
    const sweepBefore = process.env.CART_CONTACT_SWEEP_LIVE;
    try {
      for (const live of [undefined, "false", "1", "true"]) {
        if (live === undefined) delete process.env.CART_CONTACT_SWEEP_LIVE;
        else process.env.CART_CONTACT_SWEEP_LIVE = live;
        const [n, e] = [say("no"), say("en")];
        const [rowsNo, rowsEn] = [retention(n.html), retention(e.html)];
        assertEq(JSON.stringify(rowsNo.map((r, i) => [r[0], rowsEn[i]?.[0]])), JSON.stringify(SAME_ROW), `/personvern, sweep ${live ?? "unset"}: the retention tables have the same rows in both languages`);
        assertEq(rowsEn.length, SAME_ROW.length, `/personvern, sweep ${live ?? "unset"}: no extra retention row in English`);
        for (const [i, [label, said]] of rowsNo.entries()) assertEq(facts(rowsEn[i]?.[1] ?? ""), facts(said), `/personvern, sweep ${live ?? "unset"}: «${label}» says the same in both languages`);
        const buyer = [rowsNo, rowsEn].map((rows) => rows.find((r) => /^(Kjøperkontaktinfo|Buyer contact details)/.test(r[0]))![1]);
        if (live === "true") {
          assertTrue(/^Slettes automatisk 30 dager etter/.test(buyer[0]!) && /Har vi sendt deg e-post om bestillingen, kan adressen din fortsatt ligge i utsendingsloggen vår, som ikke slettes automatisk i dag\.$/.test(buyer[0]!) &&
            /^Deleted automatically 30 days after/.test(buyer[1]!) && /If we have emailed you about the order, your address can still be in our send log, which is not deleted automatically today\.$/.test(buyer[1]!) &&
            /slettes deretter automatisk 30 dager senere/.test(n.text) && /then deleted automatically 30 days after that/.test(e.text),
            "/personvern, sweep on: both languages promise 30 days, and say that the address can stay in the send log");
        } else {
          assertTrue(buyer[0] === "Slettes ikke automatisk i dag. Vi sletter på forespørsel." && buyer[1] === "Not deleted automatically today. We delete it on request." &&
            /lagrer vi den sammen med bestillingen\. Den slettes ikke automatisk i dag, men du kan be oss slette den\./.test(n.text) && /we store them with the order\. They are not deleted automatically today, but you can ask us to delete them\./.test(e.text) &&
            !/automatisk 30 dager/.test(n.text) && !/automatically 30 days/.test(e.text),
            `/personvern, sweep ${live ?? "unset"}: neither language promises that buyers' contact details are deleted by themselves`);
        }
        const mcp = [rowsNo, rowsEn].map((rows) => rows.find((r) => /^MCP\/A2A/.test(r[0]))![1]);
        assertTrue(/beholdes bare antall søk per dag, uke og måned per kanal \(MCP eller A2A\)/.test(mcp[0]!) && /we keep only the number of searches per day, week and month per channel \(MCP or A2A\), with no client string, IP hash or other link to the caller\./.test(mcp[1]!) && !/No daily counts/.test(e.text),
          "/personvern: both languages say what is kept from the MCP/A2A log");
      }
    } finally {
      if (sweepBefore === undefined) delete process.env.CART_CONTACT_SWEEP_LIVE;
      else process.env.CART_CONTACT_SWEEP_LIVE = sweepBefore;
    }
    // The send log: a delivery stores the recipient, the sweep of orders does not reach it, and the one job that can delete from it only counts today.
    const { resolvePrivacyRetentionMode } = require("../services/privacy-retention") as typeof import("../services/privacy-retention");
    const retentionMode = (flyToml.match(/^\s*PRIVACY_RETENTION_MODE\s*=\s*['"]([^'"]*)['"]/m) || [])[1];
    assertTrue(/INTO email_delivery_events \(svix_id, resend_email_id, email,/.test(read("services", "resend-webhook.ts")) && !/email_delivery_events|resend_webhook_events/.test(cartSweepSrc) && resolvePrivacyRetentionMode(retentionMode ?? "") !== "apply",
      "code: a delivered mail leaves the address in the send log, and nothing deletes it automatically today");
  }

  return { passed, failed, failures };
}

if (require.main === module) {
  runRfbPrivacyTermsTruthTests({ log: true }).then((s) => {
    console.log(`\n${s.passed} passed, ${s.failed} failed`);
    process.exit(s.failed > 0 ? 1 : 0);
  });
}
