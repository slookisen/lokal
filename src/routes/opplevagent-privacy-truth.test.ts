/**
 * opplevagent-privacy-truth.test.ts — dev-request
 * 2026-10-13-opplevagent-personvern-utsending.
 *
 * Proves Opplevagent's /personvern (experiences-seo.ts) truthfully covers the
 * outreach e-mail sent to providers, and that each claim matches the code:
 *
 *   1. The page mentions the outreach, the legal basis (legitimate interest,
 *      art. 6(1)(f)), the sources, the «fjern» objection reply, the
 *      do-not-contact list, the Datatilsynet complaint and the stored
 *      correspondence — in Norwegian and English.
 *   2. «fjern» HIDES the profile (catalog_hidden) — the page must say
 *      «skjules»/«hidden» and never «slettes»/«deleted» about that flow.
 *   3. The old claim that the provider e-mail is kept only until ownership is
 *      confirmed or rejected is gone.
 *   4. The privacy line the outreach e-mail links to, and the objection
 *      sentence, exist in the e-mail templates and match the page.
 *   5. Every vendor named on the page exists in the code (and the central
 *      ones are all named). OpenAI is NOT named: for Opplevagent it is only a
 *      stub in vision-provider.ts, so naming it would be an overclaim.
 *   6. Norwegian and English have the same structure (h2, li, tr counts).
 *
 * Standalone: npx tsx src/routes/opplevagent-privacy-truth.test.ts
 */

import fs from "fs";
import path from "path";
import os from "os";

export interface TestSummary {
  passed: number;
  failed: number;
  failures: string[];
}

function invokeGet(router: any, routePath: string): { found: boolean; status: number; body: string } {
  const layer = (router.stack as any[]).find((l: any) => {
    if (!l.route || !l.route.methods?.get) return false;
    const p = l.route.path;
    return Array.isArray(p) ? p.includes(routePath) : p === routePath;
  });
  if (!layer) return { found: false, status: 0, body: "" };
  let status = 200;
  let body = "";
  const res: any = {
    status(code: number) { status = code; return this; },
    send(b: unknown) { body = typeof b === "string" ? b : String(b); return this; },
    setHeader() { return this; },
    header() { return this; },
    redirect() { return this; },
  };
  const req: any = { lang: "no", params: {}, query: {}, headers: {}, get() { return undefined; } };
  layer.route.stack[layer.route.stack.length - 1].handle(req, res, () => { /* next() */ });
  return { found: true, status, body };
}

const count = (s: string, re: RegExp): number => (s.match(re) || []).length;

export async function runOpplevagentPrivacyTruthTests(opts: { log?: boolean } = {}): Promise<TestSummary> {
  const log = opts.log ?? false;
  let passed = 0;
  let failed = 0;
  const failures: string[] = [];

  function assertTrue(cond: boolean, label: string): void {
    if (cond) { passed++; if (log) console.log(`  ok ${label}`); }
    else { failed++; failures.push(`✗ ${label}`); if (log) console.log(`  ✗ ${label}`); }
  }

  try {
    const { loadConfigsAtBoot } = require("../config/vertical-config") as typeof import("../config/vertical-config");
    try { loadConfigsAtBoot(); } catch { /* already loaded elsewhere, or dir missing in CI */ }
  } catch { /* routes fall back to defaults */ }

  const expRouter = require("./experiences-seo").default as any;
  const src = (...p: string[]) => fs.readFileSync(path.join(__dirname, ...p), "utf8");

  // ── Ground truth from the code ──────────────────────────────────────────
  const initExp = src("..", "database", "init-experiences.ts");
  const initDb = src("..", "database", "init.ts");
  const emailSvc = src("..", "services", "email-service.ts");
  const offsite = src("..", "services", "offsite-backup.ts");
  const inbound = src("..", "services", "inbound-email-webhook.ts");
  const contentJudge = src("..", "services", "experience-content-judge.ts");
  const translations = src("..", "services", "profile-translations.ts");
  const vision = src("..", "services", "vision-provider.ts");
  const opplevelser = src("opplevelser.ts");
  const dbBackupRoute = src("admin-db-backup.ts");
  const searchEnrich = src("..", "services", "search-enrich.ts");
  const geocodeWorker = src("..", "services", "experiences-geocode-worker.ts");
  const flyToml = fs.readFileSync(path.join(__dirname, "..", "..", "fly.toml"), "utf8");

  assertTrue(
    /CREATE TABLE IF NOT EXISTS experience_providers[\s\S]{0,1500}epost TEXT/.test(initExp) &&
      /CREATE TABLE IF NOT EXISTS experience_outreach_sent_log[\s\S]{0,400}recipient_email TEXT NOT NULL[\s\S]{0,200}sent_at[\s\S]{0,200}message_id/.test(initExp),
    "ground truth: provider e-mail is stored on experience_providers and every send is logged (recipient, time, message id)"
  );
  assertTrue(
    /ALTER TABLE crm_contacts ADD COLUMN provider_id/.test(initDb) && /from: crmFromHeader\("experiences"\)/.test(emailSvc),
    "ground truth: outreach is sent as the experiences CRM identity and filed against crm_contacts.provider_id"
  );
  assertTrue(
    /GARDSSALG_OUTREACH_REPLY_TO = "kontakt@opplevagent\.no"/.test(emailSvc),
    "ground truth: replies go to kontakt@opplevagent.no"
  );
  assertTrue(
    /ALTER TABLE experience_providers ADD COLUMN catalog_hidden INTEGER DEFAULT 0/.test(initExp) &&
      /gardssalg-provider-visibility/.test(initExp) && /real-producer delist/.test(initExp),
    "ground truth: delisting a real producer sets experience_providers.catalog_hidden (admin visibility lever), it is not a row delete"
  );
  assertTrue(
    /isBlocked/.test(opplevelser) && /agent_blocklist/.test(initDb),
    "ground truth: the experiences intake checks the do-not-re-add list (agent_blocklist)"
  );
  assertTrue(
    /OFFSITE_VERTICALS = \["rfb", "dental", "experiences"\]/.test(offsite) &&
      /selectBackupsToDelete\(objects: S3Object\[\], keepDays = 7, keepWeeks = 4\)/.test(offsite) &&
      /for \(const k of selectBackupsToDelete\(objs\)\)/.test(offsite),
    "ground truth: experiences.db is in the Tigris offsite backup with 7 daily + 4 weekly copies"
  );
  assertTrue(
    /pruneBackups\(dir, 10, config\.filenameRe\)/.test(dbBackupRoute) && /\?db=experiences/.test(dbBackupRoute) &&
      /DEFAULT_BACKUP_MAX_AGE_DAYS = 30;/.test(dbBackupRoute),
    "ground truth: manual experiences.db copies on the volume keep the ten newest, max 30 days"
  );
  assertTrue(
    /primary_region = 'arn'/.test(flyToml),
    "ground truth: the server runs on Fly.io in region ARN (Stockholm)"
  );
  assertTrue(
    /api\.resend\.com\/emails\/receiving/.test(inbound) && /process\.env\.ADMIN_EMAIL \|\| "[^"]*@gmail\.com"/.test(inbound),
    "ground truth: inbound e-mail comes in via Resend and is forwarded to a Gmail admin mailbox"
  );
  assertTrue(
    /connectors\.resend_domain/.test(emailSvc) && /Resend verifies one domain/.test(emailSvc),
    "ground truth: outgoing e-mail is sent through Resend (resend_domain connector; SMTP transport configured by env)"
  );
  assertTrue(
    /https:\/\/api\.anthropic\.com\/v1\/messages/.test(contentJudge) &&
      /https:\/\/api\.anthropic\.com\/v1\/messages/.test(translations) && /"opplevagent"/.test(translations),
    "ground truth: experience checks and Opplevagent profile translation call Anthropic"
  );
  assertTrue(
    /OpenAIVisionProvider[\s\S]{0,80}STUB|OpenAI Vision Provider \(STUB/.test(vision) && !/openai/i.test(opplevelser),
    "ground truth: OpenAI is only a stub (vision-provider.ts) and unused by the Opplevagent routes, so the page must not name it"
  );
  // The e-mail the page is linked from (both variants).
  const personalTpl = emailSvc.slice(emailSvc.indexOf("export function renderGardssalgOutreachPersonal"));
  const standardTpl = emailSvc.slice(emailSvc.indexOf("function buildGardssalgOutreachText"), emailSvc.indexOf("export type GardssalgOutreachTemplate"));
  for (const [name, tpl] of [["standard", standardTpl], ["personal", personalTpl]] as const) {
    assertTrue(
      /Slik behandler vi opplysningene: https:\/\/opplevagent\.no\/personvern/.test(tpl) && /svar «fjern», så fjerner jeg profilen/.test(tpl),
      `ground truth: the ${name} outreach e-mail links /personvern and says reply «fjern»`
    );
  }

  // ── Page content ────────────────────────────────────────────────────────
  const r = invokeGet(expRouter, "/personvern");
  assertTrue(r.found, "setup: GET /personvern is registered on experiences-seo.ts");
  if (!r.found) return { passed, failed, failures };
  assertTrue(r.status === 200, "/personvern renders 200");
  for (const alias of ["/privacy", "/privacy-policy"]) {
    assertTrue(invokeGet(expRouter, alias).found, `${alias} is served by the same route`);
  }

  const html = r.body;
  const split = html.indexOf('<h1 id="en">');
  assertTrue(split > 0, "setup: the page has a Norwegian part and an English part (#en)");
  const no = html.slice(0, split);
  const en = html.slice(split);

  // Strip tags for sentence-level checks.
  const text = (s: string) => s.replace(/<[^>]+>/g, "");
  const noT = text(no);
  const enT = text(en);

  // 1. Outreach, legal basis, sources, objection, blocklist, complaint, correspondence.
  assertTrue(/e-post vi sender uten at du har bedt om det/.test(noT) && /emails we send without being asked/.test(enT),
    "both parts have the outreach section");
  assertTrue(/berettiget interesse \(personvernforordningen art\. 6 nr\. 1 bokstav f\)/.test(noT) &&
    /legitimate interest \(GDPR art\. 6\(1\)\(f\)\)/.test(enT), "both parts name legitimate interest, art. 6(1)(f)");
  assertTrue(/Brønnøysundregistrene, tilbyderens egen nettside, Visit Norway \/ CBIS, Rett fra Bondens produsentregister, nettsøk \(Brave Search\) og kataloger og oppføringssider/.test(noT) &&
    /Norwegian business registry, the provider's own website, Visit Norway \/ CBIS, the Rett fra Bonden producer register, web search \(Brave Search\) and directory and listing pages/.test(enT), "both parts name the sources");
  assertTrue(/Svar «fjern» på e-posten/.test(noT) && /Reply “fjern” to the email/.test(enT),
    "both parts tell the provider to reply «fjern»");
  assertTrue(/protestere \(art\. 21\)/.test(noT) && /object at any time \(art\. 21\)/.test(enT),
    "both parts state the right to object, art. 21");
  assertTrue(/sperreliste/.test(noT) && /do-not-contact list/.test(enT), "both parts mention the do-not-contact list");
  assertTrue(/Datatilsynet/.test(noT) && /Datatilsynet/.test(enT), "both parts mention the Datatilsynet complaint right");
  assertTrue(/utsendingslogg/.test(noT) && /send log/.test(enT) && /korrespondansen/.test(noT) && /correspondence/.test(enT),
    "both parts say the send log and the correspondence are stored");
  assertTrue(/kontakt@opplevagent\.no/.test(noT) && /kontakt@opplevagent\.no/.test(enT), "deletion/objection contact address is on the page in both parts");
  assertTrue(/26\. desember 2026/.test(noT) && /26 December 2026/.test(enT), "both parts show the updated date, 26 December 2026");

  // 1b. AI-answer marker (dev-request 2026-10-14-klikk-fra-ai-svar-per-profil, slice 6).
  {
    const noA = noT.replace(/&amp;/g, "&"), enA = enT.replace(/&amp;/g, "&");
    assertTrue(/utm_campaign=ai_search/.test(noA) && /utm_campaign=ai_search/.test(enA) && /utm_medium/.test(noA) && /utm_medium/.test(enA),
      "both parts name the utm_* marker on links given to AI assistants");
    assertTrue(/det inneholder ingenting om deg/.test(noA) && /it contains nothing about you/.test(enA),
      "both parts say the marker holds nothing about the person");
    assertTrue(/telle besøk som kom fra et AI-svar/.test(noA) && /count visits that came from an AI answer/.test(enA),
      "both parts say the marker is used to count visits from AI answers");
    assertTrue(/summeres per dag, side og AI-tjeneste, uten IP-hash eller annen kobling til den besøkende, og summene vises på opplevelsessidene\. Summene slettes ikke automatisk i dag/.test(noA) &&
      /summed per day, page and AI service, with no IP hash or other link to the visitor, and the totals are shown on the experience pages\. The totals are not deleted automatically today/.test(enA),
      "both parts: totals without the IP hash, shown on experience pages, no automatic deletion");
    // S4 (dev-request 2026-10-23-admin-ordre-og-henvisningsdashbord): clicks on to the provider are
    // now counted (profile_link_clicks); the page says so, in the same terms as the code.
    assertTrue(!/kontaktknapp/i.test(noA) && !/contact button/i.test(enA), "no RFB contact-button wording on Opplevagent");
    assertTrue(/<strong>Klikk videre til tilbyderen:<\/strong> når du klikker på en lenke på en opplevelses-, tilbyder- eller produsentside videre til tilbyderen \(booking, nettside, telefon eller e-post\), teller vi klikket uten cookies og uten navn eller kontaktopplysninger om deg/.test(no) &&
      /<strong>Clicks on to the provider:<\/strong> when you click a link on an experience, provider or producer page that leads on to the provider \(booking, website, phone or email\), we count the click without cookies and without your name or contact details/.test(en),
      "both parts say clicks on to the provider are counted without cookies or contact details");
    assertTrue(/samme pseudonyme besøks-ID-en som sidebesøkene \(med en saltet, forkortet hash av IP-adressen, aldri hele IP-adressen\), og klikkene slettes ikke automatisk i dag/.test(noA) &&
      /same pseudonymous visit ID as the page visits \(with a salted, truncated hash of the IP address, never the full IP address\), and the clicks are not deleted automatically today/.test(enA),
      "both parts: pseudonymous visit ID (salted IP hash), no automatic deletion");
    {
      const root = path.join(__dirname, "..");
      const initSrc = fs.readFileSync(path.join(root, "database", "init.ts"), "utf8");
      const t = initSrc.match(/CREATE TABLE IF NOT EXISTS profile_link_clicks \(([\s\S]*?)\)\s*`/);
      assertTrue(!!t && !/\bip\b|ip_hash|email|epost|navn|\bname\b|cookie/i.test(t[1]) && /session_id/.test(t[1]),
        "code: profile_link_clicks holds the visit ID but no IP, name, e-mail or cookie column");
      const plcSrc = fs.readFileSync(path.join(root, "services", "profile-link-clicks.ts"), "utf8");
      assertTrue(/analyticsService\.getOrCreateSessionId\(req, res\)/.test(plcSrc), "code: the visit ID is the page-visit session id");
      const walk = (d: string): string[] => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) =>
        e.isDirectory() ? walk(path.join(d, e.name)) : (e.name.endsWith(".ts") && !e.name.endsWith(".test.ts") ? [path.join(d, e.name)] : []));
      assertTrue(!walk(root).some((f) => /DELETE\s+FROM\s+profile_link_clicks/i.test(fs.readFileSync(f, "utf8"))),
        "code: no automatic deletion of profile_link_clicks (as the page says) — update /personvern if one is added");
    }
  }

  // 2. «fjern» hides, does not delete.
  assertTrue(/<strong>skjules<\/strong>/.test(no) && /<strong>hidden<\/strong>/.test(en), "both parts say the profile is hidden after «fjern»");
  assertTrue(/<strong>slettes ikke<\/strong>/.test(no) && /<strong>not deleted<\/strong>/.test(en),
    "both parts say the row is NOT deleted by «fjern»");
  for (const [label, t, delRe] of [["no", noT, /slettes/], ["en", enT, /\bdeleted\b/]] as const) {
    // Every sentence that mentions «fjern» (or the objection reply) must not say it is deleted,
    // except the explicit negation «slettes ikke» / «not deleted».
    const sentences = t.split(/(?<=[.!?])\s+/).filter((s) => /fjern/i.test(s));
    const bad = sentences.filter((s) => delRe.test(s.replace(/slettes ikke|not deleted/g, "")));
    assertTrue(sentences.length > 0 && bad.length === 0,
      `(${label}) no sentence about the «fjern» flow claims deletion${bad.length ? ": " + bad[0] : ""}`);
  }
  assertTrue(!/automatisk sletting av/.test(noT) && !/automatically deleted/.test(enT) &&
    /Ingen automatisk sletting i dag/.test(noT) && /No automatic deletion today/.test(enT),
    "both parts do not promise automatic deletion (and say there is none today)");

  // Hardening: no automatic-deletion promise anywhere; ownership claim pinned; legal-basis table pinned.
  // The one exception is the visit/search statistics and the technical MCP/A2A
  // log (dev-request 2026-10-13-statistikk-riktig-for-investorer, S2): the
  // nightly prune does delete those rows after RFB_AUTO_PRUNE_DAYS (default 60).
  const indexSrc = src("..", "index.ts");
  const analyticsSvc = src("..", "services", "analytics-service.ts");
  assertTrue(/RFB_AUTO_PRUNE_DAYS \|\| "60"/.test(indexSrc) &&
    /rollupAndPrunePageViews/.test(analyticsSvc) && /rollupAndPruneQueries/.test(analyticsSvc) && /pruneAnalyticsMcpCalls/.test(analyticsSvc),
    "ground truth: the nightly prune deletes page views, searches and the MCP/A2A log after 60 days by default");
  const statsRow = /<tr><td>(Besøks- og søkestatistikk(?:, agent-forespørsler)? og teknisk MCP\/A2A-logg|Visit and search statistics(?:, agent requests)? and the technical MCP\/A2A log)<\/td><td>[^<]*<\/td><\/tr>/g;
  assertTrue((html.match(statsRow) ?? []).length === 4, "both parts have the statistics rows (legal basis and retention)");
  // The visit-request rows are the second sanctioned auto-deletion (dev-request
  // 2026-10-23-opplevagent-besoksforesporsler-automatisk-sletting): backed by
  // services/gardssalg-guest-contact-sweep.ts.
  const visitRow = /<tr><td>(Besøksforespørsler|Visit requests)<\/td><td>[^<]*<\/td><\/tr>/g;
  const rest = html.replace(statsRow, "").replace(visitRow, "");
  assertTrue(!/slettes automatisk/i.test(rest) && !/automatically deleted/i.test(rest) && !/slettes etter \d/i.test(rest) && !/deleted after \d/i.test(rest),
    "the page contains no 'slettes automatisk' / 'automatically deleted' promise outside the statistics rows");
  assertTrue(!/eierskap[^.]{0,80}(lagres|lagret)/i.test(html) && !/(lagres|lagret)[^.]{0,80}eierskap/i.test(html) &&
    !/(stored|kept)[^.]{0,80}ownership/i.test(html) && !/ownership[^.]{0,80}(stored|kept)/i.test(html),
    "no sentence ties storage of the provider e-mail to ownership (eierskap/ownership near lagres/stored)");
  assertTrue(/sletting gjør vi manuelt; det finnes ingen automatisk eller selvbetjent sletting/.test(noT) &&
    /we do the deletion manually; there is no automatic or self-service deletion/.test(enT), "both parts say deletion on request is manual");
  assertTrue(/som også lagrer e-postadressen du svarte fra og årsaken/.test(noT) && /also stores the email address you replied from and the reason/.test(enT),
    "both parts say the do-not-contact list stores the sender e-mail and the reason");
  for (const [label, part, rows] of [["no", no, ["E-post til tilbydere om profilen", "Tilbyderprofiler fra offentlige kilder", "Sperreliste etter «fjern»"]], ["en", en, ["Emails to providers about the profile", "Provider profiles from public sources", "Do-not-contact list after “fjern”"]]] as const) {
    const basis = label === "no" ? "Berettiget interesse" : "Legitimate interest";
    for (const row of rows) {
      assertTrue(part.includes(`<tr><td>${row}</td><td>${basis}</td></tr>`), `(${label}) legal-basis table: "${row}" is on ${basis}`);
    }
    // The voluntary API key is the one row that rests on consent.
    const others = part.replace(/<tr><td>(?:API-nøkler<\/td><td>Samtykke|API keys<\/td><td>Consent): [^<]*<\/td><\/tr>/, "");
    assertTrue(others.length < part.length && !/Samtykke/.test(others) && !/<td>Consent\b/.test(others), `(${label}) legal-basis table has no consent row for outreach, only for API keys`);
  }

  // 3. Old ownership-only claim gone.
  assertTrue(
    !/Tilbyder-henvendelser/.test(html) && !/Provider claims/.test(html) &&
      !/til eierskapet er bekreftet eller avvist/.test(html) && !/så lenge det er nødvendig for å bekrefte eierskap/.test(html) &&
      !/until ownership is confirmed or rejected/.test(html) && !/only as long as needed to confirm ownership/.test(html),
    "the old claim that the provider e-mail is kept only until ownership is confirmed/rejected is gone"
  );

  // 4. Retention matches the backup code.
  assertTrue(/beholdes i 7 dager, og én kopi per uke i 4 uker til/.test(noT) && /kept for 7 days, and one copy per week for 4 more weeks/.test(enT) &&
    /Tigris/.test(noT) && /Tigris/.test(enT), "both parts state Tigris 7 days + 4 weeks");
  assertTrue(/de ti nyeste beholdes, og ingen kopi lever lenger enn 30 dager/.test(noT) && /the ten newest are kept, and never longer than 30 days/.test(enT),
    "both parts state the manual on-volume copies (ten newest, 30-day limit)");

  // 5. Vendors: each named vendor exists in code; the central ones are all named; OpenAI is not.
  const vendors: Array<{ name: string; proof: boolean }> = [
    { name: "Fly.io", proof: /primary_region = 'arn'/.test(flyToml) },
    { name: "Tigris", proof: /Tigris/i.test(offsite) && /experiences/.test(offsite) },
    { name: "Resend", proof: /connectors\.resend_domain/.test(emailSvc) && /api\.resend\.com\/emails\/receiving/.test(inbound) },
    { name: "Google", proof: /const forwardTo = process\.env\.ADMIN_EMAIL \|\| "[^"]*@gmail\.com"/.test(inbound) && /to: forwardTo/.test(inbound) },
    { name: "Brave Search", proof: /https:\/\/api\.search\.brave\.com\/res\/v1\/web\/search/.test(searchEnrich) && /braveSearch\(query, braveKey/.test(opplevelser) && /<kommune\/poststed>/.test(opplevelser) },
    { name: "Kartverket", proof: /KARTVERKET_ADRESSE_BASE = "https:\/\/ws\.geonorge\.no\/adresser\/v1\/sok"/.test(geocodeWorker) },
    { name: "Anthropic", proof: /api\.anthropic\.com/.test(contentJudge) && /api\.anthropic\.com/.test(translations) },
  ];
  for (const v of vendors) {
    assertTrue(v.proof, `vendor in code: ${v.name} is really used`);
    assertTrue(no.includes(v.name) && en.includes(v.name), `vendor on page: ${v.name} is named in both parts`);
  }
  assertTrue(/Gmail/.test(noT) && /Gmail/.test(enT), "both parts name Gmail (where e-mail to us is read)");
  const vendorListNo = (no.match(/Leverandører vi bruker:[\s\S]*?<\/li>/) || [""])[0];
  const vendorListEn = (en.match(/Providers we use:[\s\S]*?<\/li>/) || [""])[0];
  assertTrue(vendorListNo.length > 0 && vendorListEn.length > 0, "setup: both parts have the vendor list");
  for (const v of vendors) {
    assertTrue(vendorListNo.includes(`>${v.name}<`) && vendorListEn.includes(`>${v.name}<`),
      `vendor list: ${v.name} is in the "vendors we use" list in both parts`);
  }
  assertTrue(!/OpenAI/.test(html), "OpenAI is not named as a processor (stub only, unused for Opplevagent)");
  const namedNo = (vendorListNo.match(/<span translate="no">([^<]+)<\/span>/g) || []).map((m) => text(m));
  const namedEn = (vendorListEn.match(/<span translate="no">([^<]+)<\/span>/g) || []).map((m) => text(m));
  assertTrue(
    namedNo.every((n) => vendors.some((v) => v.name === n)) && namedEn.every((n) => vendors.some((v) => v.name === n)),
    "every vendor in the vendor list is one that is verified in code"
  );
  assertTrue(JSON.stringify(namedNo) === JSON.stringify(namedEn), "the vendor list is identical in NO and EN");

  // 5a. The log of agent requests and the voluntary API key (review of lokal#1942, 2026-12-26).
  {
    const conv = src("..", "services", "conversation-service.ts");
    const mcp = src("experiences-mcp.ts");
    const a2a = src("experiences-a2a.ts");
    assertTrue(/queryText: Object\.keys\(logged\)\.length \? JSON\.stringify\(logged\) : undefined/.test(mcp) && /text_terms_count: loggedTerms\.length/.test(mcp) &&
      /skill: "opplevelser_discover", queryText: messageText/.test(a2a) && /skill: "get_experience",\s+queryText: id,/.test(mcp) && /queryText: opts\.queryText \|\| opts\.skill/.test(mcp),
      "code: the agent log holds the filters (MCP) or the text that was sent (A2A), else the experience or the tool");
    assertTrue(/ctx\.logInteraction\(booking\.booking_ref\)/.test(mcp) && /queryText: bookingRef/.test(mcp) && /queryText: bookingRef/.test(a2a),
      "code: a visit request through an assistant leaves its reference number in the agent log");
    assertTrue(/ua: opts\.requestMeta\.userAgent/.test(conv) && /clientIdentity: opts\.clientIdentity/.test(conv) && !/\bip\b|ip_hash|hashIP/i.test((conv.match(/startConversation\(opts[\s\S]*?\n  \}\n/) || ["ip"])[0]),
      "code: the agent log holds the client name and the full client string, and no IP address");
    const walk = (d: string): string[] => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) =>
      e.isDirectory() ? walk(path.join(d, e.name)) : (e.name.endsWith(".ts") && !e.name.endsWith(".test.ts") ? [path.join(d, e.name)] : []));
    const files = walk(path.join(__dirname, "..")).map((f) => fs.readFileSync(f, "utf8"));
    assertTrue(!files.some((f) => /DELETE FROM conversations WHERE (?!task_id IN)/.test(f)), "code: nothing deletes the agent log by age");
    assertTrue(noT.includes("Agent-forespørsler: når en AI-agent bruker tjenesten, lagrer vi filtrene eller søketeksten som ble sendt (eller hvilket verktøy eller hvilken opplevelse det gjaldt, når det ikke er noe søk), navnet på AI-klienten og hele klientstrengen. Sender du en besøksforespørsel gjennom en AI-assistent, lagrer vi også referansenummeret til forespørselen.") &&
      enT.includes("Agent requests: when an AI agent uses the service, we store the filters or the search text that was sent (or which tool or experience it was about, when there is no search), the name of the AI client and the full client string. If you send a visit request through an AI assistant, we also store the reference number of the request."),
      "both parts say what the agent log holds");
    assertTrue(noT.includes("med mindre de står i selve søketeksten.") && enT.includes("unless they are in the search text itself.") && !/uten personopplysninger, slettes|without personal data, is not/.test(noT + enT),
      "neither part calls the agent log free of personal data");
    assertTrue(no.includes("<tr><td>Agent-forespørsler</td><td>Søketekst, filtre, klientstreng og referansenummer til besøksforespørsler slettes ikke automatisk i dag. Vi sletter på forespørsel.</td></tr>") &&
      en.includes("<tr><td>Agent requests</td><td>Search text, filters, client string and reference numbers of visit requests are not deleted automatically today. We delete them on request.</td></tr>") &&
      /<td>Besøks- og søkestatistikk, agent-forespørsler og teknisk MCP\/A2A-logg<\/td><td>Berettiget interesse/.test(no) && /<td>Visit and search statistics, agent requests and the technical MCP\/A2A log<\/td><td>Legitimate interest/.test(en),
      "both parts give the agent log its retention and its basis");
    // The key routes are shared by the three sites: index.ts lets /api/ through on this host.
    const keyRoutes = src("consumer-keys.ts");
    const identity = src("..", "middleware", "consumer-identity.ts");
    assertTrue(/INSERT INTO consumer_api_keys \(key_hash, label, contact_email, rate_tier\)/.test(keyRoutes) && /INSERT INTO consumer_usage_ledger \(key_id, endpoint_or_tool, day, call_count\)/.test(identity) &&
      /SET label = NULL, contact_email = NULL, deleted_at = datetime\('now'\)/.test(keyRoutes) && !files.some((f) => /DELETE FROM consumer_(api_keys|usage_ledger)/.test(f)),
      "code: a key stores a hash, a name and an email address; an erase removes the name and the address, and nothing deletes the hash or the count");
    assertTrue(noT.includes("API-nøkkel (frivillig): henter du en gratis API-nøkkel, lagrer vi en hash av nøkkelen og navnet og e-postadressen du eventuelt oppgir. Vi teller også kall per dag for hvert verktøy eller hver nettadresse nøkkelen brukes på.") &&
      enT.includes("API key (optional): if you get a free API key, we store a hash of the key and the name and email address you may give. We also count calls per day for each tool or web address the key is used on.") &&
      no.includes("Du kan slette dem selv med <code>POST /api/keys/erase</code>, eller be oss om det. Hashen av nøkkelen og tellingen av kall blir liggende.") &&
      en.includes("You can delete them yourself with <code>POST /api/keys/erase</code>, or ask us to. The hash of the key and the count of calls stay."),
      "both parts say what an API key stores, how the name and address are deleted, and what stays");
  }

  // 5b. Del B (dev-request 2026-10-06-personvernerklaeringer-del-a-na-del-b-pa-t): Turnstile, Google
  // Fonts, our contact form, Anthropic's two roles, and visit-request deletion that follows its switch.
  {
    const expSeo = src("experiences-seo.ts");
    const contactSrc = src("contact.ts");
    assertTrue(/challenges\.cloudflare\.com\/turnstile/.test(expSeo) && /verifyTurnstile\(cfToken\)/.test(contactSrc) && /createContactThread\(\{ name, email, subject, message, platform \}\)/.test(contactSrc) && /sendAdminContactFormCopy/.test(contactSrc),
      "ground truth: /kontakt loads Turnstile, and the message is stored in the CRM and copied by e-mail");
    assertTrue(/fonts\.googleapis\.com/.test(html), "ground truth: the page itself loads Google Fonts");
    assertTrue(/Cloudflare \(Turnstile\) sjekker at det ikke er en robot/.test(noT) && /Cloudflare \(Turnstile\) checks that the contact form/.test(enT), "both parts name Cloudflare Turnstile");
    assertTrue(/Google Fonts\. Nettsiden henter en skrifttype fra Google\. Da får Google IP-adressen din/.test(noT) && /Google Fonts\. The website loads a font from Google\. Google then receives your IP address/.test(enT), "both parts say Google Fonts gives Google the IP address");
    assertTrue(/tile\.openstreetmap\.org/.test(expSeo) && /henter kartbildene fra OpenStreetMap/.test(noT) && /load the map images from OpenStreetMap/.test(enT), "map pages load tiles from OpenStreetMap, and both parts say so");
    assertTrue(/Meldinger i kontaktskjemaet vårt: navn, e-postadresse, emne og meldingen/.test(noT) && /Messages in our contact form: the name, email address, subject and message/.test(enT), "both parts describe our own contact form");
    assertTrue(/på våre vegne, som databehandler/.test(noT) && /Anthropic Ireland, Limited, som er selvstendig behandlingsansvarlig/.test(noT) &&
      /on our behalf, as a data processor/.test(enT) && /Anthropic Ireland, Limited, which is an independent data controller/.test(enT), "both parts state Anthropic's two roles");
    // Profile text is translated in Claude, not through the API (fly.toml: Daniel 2026-09-03).
    assertTrue(/PROFILE_TRANSLATIONS_ENABLED = 'false'/.test(flyToml) && /PROFILE_TRANSLATIONS_WORKER_ENABLED = 'false'/.test(flyToml) &&
      /arbeider i Claude med å kontrollere og oversette profiler og lese og besvare henvendelser/.test(noT) && /work in Claude ourselves to check and translate profiles and to read and answer enquiries/.test(enT),
      "the API translates no profile text, and both parts say we translate profiles in Claude");
    // The contact form lands in the same customer-service system as the e-mail, so what is read in Claude includes it.
    assertTrue(/kan profilopplysninger og innholdet i e-poster og skjemaer gå til Anthropic Ireland, Limited/.test(noT) && /profile data and the content of emails and forms can go to Anthropic Ireland, Limited/.test(enT) &&
      /håndtering av e-post og skjemaer hos Anthropic \(USA\)/.test(noT) && /handling of emails and forms at Anthropic \(USA\)/.test(enT),
      "both parts say that the content of forms, not only e-mail, can go to Anthropic");
    assertTrue(/<td>E-post og meldinger i kontaktskjemaet du sender oss, og svarene våre<\/td><td>Berettiget interesse<\/td>/.test(no) && /<td>Email and contact-form messages you send us, and our replies<\/td><td>Legitimate interest<\/td>/.test(en) &&
      /<td>E-postkorrespondanse, meldinger i kontaktskjemaet og utsendingslogg<\/td><td>Ingen automatisk sletting i dag/.test(no) && /<td>Email correspondence, contact-form messages and send log<\/td><td>No automatic deletion today/.test(en),
      "both tables (basis and retention) name the contact-form messages");
    assertTrue(/Meldinger via kontaktskjema på en profil:/.test(noT) && /Messages through the contact form on a profile:/.test(enT), "both parts have the paragraph on messages to a provider");

    assertTrue(/const gsLive = process\.env\.GARDSSALG_GUEST_CONTACT_SWEEP_LIVE === "true"/.test(indexSrc) && /sweepExpiredGardssalgGuestContact\([^;]*!gsLive\s*\)/.test(indexSrc),
      "ground truth: the nightly job deletes only when GARDSSALG_GUEST_CONTACT_SWEEP_LIVE is exactly \"true\"");
    const prev = process.env.GARDSSALG_GUEST_CONTACT_SWEEP_LIVE;
    const rows = (v: string | undefined): string[] => {
      if (v === undefined) delete process.env.GARDSSALG_GUEST_CONTACT_SWEEP_LIVE;
      else process.env.GARDSSALG_GUEST_CONTACT_SWEEP_LIVE = v;
      return (invokeGet(expRouter, "/personvern").body.match(visitRow) ?? []).filter((m) => !/<td>(Avtale|Contract)</.test(m));
    };
    try {
      for (const off of [undefined, "false", "1"]) {
        const [n = "", e = ""] = rows(off);
        assertTrue(/Slettes ikke automatisk i dag/.test(n) && !/30 dager/.test(n) && /Not deleted automatically today/.test(e) && !/30 days/.test(e),
          `sweep switch ${off ?? "unset"}: neither part promises automatic deletion of visit requests`);
      }
      const [n = "", e = ""] = rows("true");
      assertTrue(/Navn, e-post, telefon, kommentar og en eventuell grunn til avlysning slettes automatisk 30 dager etter/.test(n) && /eller 30 dager etter besøksdatoen hvis forespørselen ble avslått eller aldri ble avgjort/.test(n) && !/grunn ved avlysning, beholdes/.test(n) &&
        /Name, email, phone, comment and any reason given for cancelling are deleted automatically 30 days after/.test(e) && /or 30 days after the visit date if the request was declined or never resolved/.test(e) && !/reason when cancelling, it is kept/.test(e),
        "sweep switch true: both parts state 30 days, and that the cancel reason is deleted too");
      assertTrue(/E-postadressen din kan fortsatt ligge i utsendingsloggen vår, som ikke slettes automatisk i dag\./.test(n) && /Your email address can still be in our send log, which is not deleted automatically today\./.test(e),
        "sweep switch true: both parts say the guest's e-mail address stays in the send log");
      assertTrue(/blir liggende i forespørselen, uten navnet ditt og kontaktopplysningene dine/.test(n) && /stay in the request, without your name and contact details/.test(e) && !/kansellert/.test(n),
        "sweep switch true: «without your contact details» is said about the request only");
      // Ground truth for the send log: guest mail goes to guest_email, a delivery stores the recipient, and
      // the visit-request job reaches neither table. The one job that can delete from them only counts today.
      const hook = src("..", "services", "resend-webhook.ts");
      const sweepSrc = src("..", "services", "gardssalg-guest-contact-sweep.ts");
      const { resolvePrivacyRetentionMode } = require("../services/privacy-retention") as typeof import("../services/privacy-retention");
      const retentionMode = (flyToml.match(/^\s*PRIVACY_RETENTION_MODE\s*=\s*['"]([^'"]*)['"]/m) || [])[1];
      assertTrue(/to: booking\.guest_email/.test(src("..", "services", "booking-store.ts")) &&
        /INTO resend_webhook_events \(svix_id, event_type, email,/.test(hook) && /INTO email_delivery_events \(svix_id, resend_email_id, email,/.test(hook) &&
        !/resend_webhook_events|email_delivery_events/.test(sweepSrc) && resolvePrivacyRetentionMode(retentionMode ?? "") !== "apply",
        "ground truth: a delivered guest mail leaves the address in the send log, and nothing deletes it automatically today");
      assertTrue(/SET guest_name = \?, guest_email = \?, guest_phone = NULL, notes = NULL, cancel_reason = NULL/.test(sweepSrc),
        "ground truth: the sweep clears the four guest fields and cancel_reason, as the page says");
      assertTrue(/SET pre_status = 'provider_declined', respond_token_used_at/.test(src("..", "services", "booking-store.ts")) &&
        /RESOLVED_STATUSES: ReadonlySet<string> = new Set\(\["confirmed_attended", "no_show", "cancelled"\]\)/.test(src("..", "services", "gardssalg-guest-contact-sweep.ts")),
        "ground truth: a declined request keeps status «reserved», so its 30 days run from the visit date, as the page says");
    } finally {
      if (prev === undefined) delete process.env.GARDSSALG_GUEST_CONTACT_SWEEP_LIVE;
      else process.env.GARDSSALG_GUEST_CONTACT_SWEEP_LIVE = prev;
    }
  }

  // 5c. Route search, «nær meg», producer sign-in, the robot check and the rights (review of lokal#1942, 2026-12-26).
  {
    const expSeo = src("experiences-seo.ts");
    const corridor = src("..", "services", "route-corridor-service.ts");
    const geocoding = src("..", "services", "geocoding-service.ts");
    assertTrue(/api\.mapbox\.com\/directions\/v5\/mapbox\/driving\//.test(corridor) && /geocodingService\.geocode\(opts\.from\)/.test(corridor) && /geocodingService\.geocode\(opts\.to\)/.test(corridor) &&
      /await this\.lookupKartverket\(key\)/.test(geocoding) && /geocodingService\.geocode\(typedPlace\)/.test(expSeo),
      "ground truth: a route search asks Mapbox from the server, and place names we do not know are looked up at Kartverket");
    assertTrue(!/api\.mapbox\.com/.test(expSeo), "ground truth: no page asks the visitor's browser to call Mapbox");
    const prevVeien = process.env.VEIEN_DIT_OPPLEVAGENT_ENABLED;
    try {
      delete process.env.VEIEN_DIT_OPPLEVAGENT_ENABLED;
      const body = text(invokeGet(expRouter, "/personvern").body);
      assertTrue(body.includes("Når du søker langs en reiserute, kan Kartverket få stedsnavnene du skriver, og Mapbox (USA) får koordinatene til stedene for å regne ut kjøreruta. Søket går fra serveren vår, så de får ikke IP-adressen din.") &&
        body.includes("When you search along a route, Kartverket (the Norwegian Mapping Authority) may get the place names you type, and Mapbox (USA) gets the coordinates of the places to work out the driving route. The search goes from our server, so they do not get your IP address."),
        "both parts name Kartverket and Mapbox for the route search, with every switch off");
      assertTrue(/utenfor EU\/EØS:[^.]*beregning av kjøreruter hos Mapbox \(USA\)/.test(body) && /outside the EU\/EEA:[^.]*working out driving routes at Mapbox \(USA\)/.test(body),
        "both parts list Mapbox among what is processed outside the EEA");
      assertTrue(/nær et sted du skriver inn, kan Kartverket få stedsnavnet/.test(body) && /near a place you type in, Kartverket may get the place name/.test(body),
        "both parts say a typed place in the ordinary search can go to Kartverket");
    } finally {
      if (prevVeien !== undefined) process.env.VEIEN_DIT_OPPLEVAGENT_ENABLED = prevVeien;
    }

    assertTrue(/params\.set\('lat', String\(pos\.coords\.latitude\)\)/.test(expSeo) && /\|\| "\[nær meg\]"/.test(expSeo),
      "ground truth: «nær meg» puts the whole position in the page address, and the search log gets «[nær meg]»");
    assertTrue(/Posisjonen din: nettsiden bruker posisjonen din bare hvis du sier ja når nettleseren spør\./.test(noT) && /Vi lagrer ikke posisjonen\. Den står i adressen til siden, så deler du lenken, deler du også hvor du er\./.test(noT) &&
      /Your location: the website uses your location only if you say yes when your browser asks\./.test(enT) && /We do not store the location\. It is part of the page address, so if you share the link, you also share where you are\./.test(enT),
      "both parts explain «nær meg»: only on yes, not stored, part of the page address");
    // The front page of OPPLEVAGENT_FORSIDE_V3_ENABLED sorts the doors in the browser; the other pages still use the address.
    const doors = src("..", "bankpaa", "js", "forside.js");
    assertTrue(/here = \[coords\.latitude, coords\.longitude\]/.test(doors) && !/fetch\(|sendBeacon|XMLHttpRequest|location\.(href|search|assign|replace)/.test(doors.slice(doors.indexOf('$("#naer").onclick'), doors.indexOf("const street"))) &&
      doors.split("coords.").length === 3 && !/fetch\(|sendBeacon|XMLHttpRequest/.test(doors),
      "ground truth: «Nærmest meg» on the new front page reads the position in one place and sends it nowhere");
    const { __setBankpaaDirForTesting } = require("../services/opplevagent-bankpaa-filer") as typeof import("../services/opplevagent-bankpaa-filer");
    const built = fs.mkdtempSync(path.join(os.tmpdir(), "bankpaa-privacy-"));
    fs.writeFileSync(path.join(built, "manifest.json"), JSON.stringify({ version: "0000000000", files: {} }));
    const prevV3 = process.env.OPPLEVAGENT_FORSIDE_V3_ENABLED;
    try {
      for (const [on, dir] of [[false, built], [true, path.join(built, "none")], [true, built]] as const) {
        __setBankpaaDirForTesting(dir);
        if (on) process.env.OPPLEVAGENT_FORSIDE_V3_ENABLED = "1";
        else delete process.env.OPPLEVAGENT_FORSIDE_V3_ENABLED;
        const body = text(invokeGet(expRouter, "/personvern").body);
        const inBrowser = on && dir === built; // not built: «/» stays the old page
        assertTrue(body.includes(`Vi lagrer ikke posisjonen. ${inBrowser ? "På forsiden blir den i nettleseren din. Ellers står den" : "Den står"} i adressen til siden, så deler du lenken, deler du også hvor du er.`) &&
          body.includes(`We do not store the location. ${inBrowser ? "On the Norwegian front page it stays in your browser. Elsewhere it" : "It"} is part of the page address, so if you share the link, you also share where you are.`),
          `new front page ${on ? "on" : "off"}${dir === built ? "" : ", not built"}: both parts say where the position goes`);
      }
    } finally {
      if (prevV3 === undefined) delete process.env.OPPLEVAGENT_FORSIDE_V3_ENABLED;
      else process.env.OPPLEVAGENT_FORSIDE_V3_ENABLED = prevV3;
      __setBankpaaDirForTesting(null);
      fs.rmSync(built, { recursive: true, force: true });
    }

    const claim = src("..", "services", "gardssalg-claim.ts");
    const walk = (d: string): string[] => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) =>
      e.isDirectory() ? walk(path.join(d, e.name)) : (e.name.endsWith(".ts") && !e.name.endsWith(".test.ts") ? [path.join(d, e.name)] : []));
    assertTrue(/CLAIM_MAGIC_LINK_VALID_HOURS = 7 \* 24;/.test(claim) && /INSERT INTO gardssalg_claims \(id, provider_id, email, email_source, token, used, created_at, expires_at, is_test\)/.test(claim) &&
      !walk(path.join(__dirname, "..")).some((f) => /DELETE\s+FROM\s+gardssalg_claims/i.test(fs.readFileSync(f, "utf8"))),
      "ground truth: a sign-in link works for 7 days, its row holds the e-mail address, and no code deletes the row");
    assertTrue(/Innlogging for produsenter: [^<]*Vi lagrer hvilken profil lenken gjelder, e-postadressen, hvor vi har adressen fra, og når lenken ble laget og brukt\. Lenken virker i 7 dager\./.test(noT) &&
      /Sign-in for producers: [^<]*We store which profile the link is for, the email address, where we got the address from, and when the link was created and used\. The link works for 7 days\./.test(enT) &&
      /<tr><td>Innlogging for produsenter<\/td><td>Opplysningene om innloggingslenken, også e-postadressen, slettes ikke automatisk i dag\./.test(no) && /<tr><td>Sign-in for producers<\/td><td>The details of the sign-in link, including the email address, are not deleted automatically today\./.test(en),
      "both parts say what a producer sign-in stores, and that it is not deleted automatically");
    // Every cookie an Opplevagent page can set: the producer sign-in, and the draft of the self-registration, which is off.
    const setters = walk(path.join(__dirname, "..")).filter((f) => /(gardssalg|experiences|opplev)/.test(path.basename(f)) && /\bres\.cookie\(/.test(fs.readFileSync(f, "utf8"))).map((f) => path.basename(f)).sort();
    assertTrue(JSON.stringify(setters) === JSON.stringify(["gardssalg-claim.ts", "gardssalg-self-register.ts"]) && !/GARDSSALG_SELF_REGISTER_ENABLED\s*=\s*['"](1|true)['"]/.test(flyToml),
      `ground truth: the producer sign-in is the only cookie in use (found: ${setters.join(", ")}) — update /personvern when another is set`);
    assertTrue(/Ingen sporingscookies\. Vi setter bare en informasjonskapsel når en produsent logger inn\./.test(noT) && /No tracking cookies\. We set a cookie only when a producer signs in\./.test(enT),
      "both parts name the one cookie");
    const prevSliding = process.env.GARDSSALG_OWNER_SESSION_SLIDING_ENABLED;
    try {
      delete process.env.GARDSSALG_OWNER_SESSION_SLIDING_ENABLED;
      const fixed = invokeGet(expRouter, "/personvern").body;
      assertTrue(/Den virker i høyst 7 dager, og den slettes når du logger ut\./.test(fixed) && /It works for at most 7 days, and it is deleted when you sign out\./.test(fixed) && !/dager uten bruk/.test(fixed),
        "sliding sign-in off: both parts say at most 7 days");
      process.env.GARDSSALG_OWNER_SESSION_SLIDING_ENABLED = "1";
      const slides = invokeGet(expRouter, "/personvern").body;
      assertTrue(/Den utløper etter 30 dager uten bruk og senest etter 90 dager/.test(slides) && /It expires after 30 days without use and after 90 days at the latest/.test(slides) && !/høyst 7 dager/.test(slides),
        "sliding sign-in on: both parts say 30 days without use and at most 90 days");
    } finally {
      if (prevSliding === undefined) delete process.env.GARDSSALG_OWNER_SESSION_SLIDING_ENABLED;
      else process.env.GARDSSALG_OWNER_SESSION_SLIDING_ENABLED = prevSliding;
    }

    assertTrue(/<tr><td>Robotsjekk på kontaktskjemaet<\/td><td>Berettiget interesse: å hindre spam og misbruk av skjemaet<\/td><\/tr>/.test(no) && /<tr><td>Robot check on the contact form<\/td><td>Legitimate interest: preventing spam and misuse of the form<\/td><\/tr>/.test(en),
      "both parts give the basis of the robot check");
    assertTrue(/<strong>Begrense bruken<\/strong>/.test(no) && /<strong>Få med deg opplysningene \(dataportabilitet\)<\/strong>/.test(no) && /<strong>Restrict the use<\/strong>/.test(en) && /<strong>Take your data with you \(data portability\)<\/strong>/.test(en),
      "both parts state the right to restriction (art. 18) and to data portability (art. 20)");
    assertTrue(/<strong>Trekke tilbake samtykke<\/strong>[^\n]*når som helst trekke samtykket tilbake[^\n]*POST \/api\/keys\/erase/.test(no) && /<strong>Withdraw consent<\/strong>[^\n]*withdraw your consent at any time[^\n]*POST \/api\/keys\/erase/.test(en),
      "both parts say that consent for the API key details can be withdrawn (art. 13(2)(c))");
  }

  // 6. Same structure NO / EN.
  assertTrue(count(no, /<h2>/g) === count(en, /<h2>/g) && count(no, /<h2>/g) >= 9,
    `NO and EN have the same number of h2 (${count(no, /<h2>/g)} vs ${count(en, /<h2>/g)})`);
  assertTrue(count(no, /<li>/g) === count(en, /<li>/g) && count(no, /<li>/g) >= 15,
    `NO and EN have the same number of li (${count(no, /<li>/g)} vs ${count(en, /<li>/g)})`);
  assertTrue(count(no, /<tr>/g) === count(en, /<tr>/g) && count(no, /<tr>/g) >= 10,
    `NO and EN have the same number of tr (${count(no, /<tr>/g)} vs ${count(en, /<tr>/g)})`);

  // Contact-form forwarding paragraph (Daniel-approved wording 2026-12-14), Norwegian section only.
  const plain = (h: string) => h.replace(/<[^>]+>/g, "").replace(/&amp;/g, "&").replace(/\s+/g, " ");
  assertTrue(plain(html.slice(0, split)).includes('Meldinger via kontaktskjema på en profil: Når du sender en melding via skjemaet på en tilbyders profil, videresender vi navnet ditt, e-postadressen din og meldingen til tilbyderens e-postadresse via Resend (USA). Vi lagrer ikke meldingen selv. Vi fører en teknisk logg uten navn, e-postadresse eller meldingstekst. Grunnlaget er vår berettigede interesse i å formidle henvendelsen du ber oss sende.'),
    "the Norwegian section carries the approved contact-form forwarding paragraph (tilbyder)");
  assertTrue(/<strong>Meldinger via kontaktskjema på en profil:<\/strong>/.test(html.slice(0, split)), "the paragraph lead-in is bold");

  return { passed, failed, failures };
}

if (require.main === module) {
  runOpplevagentPrivacyTruthTests({ log: true }).then((s) => {
    console.log(`\n${s.passed} passed, ${s.failed} failed`);
    for (const f of s.failures) console.log(f);
    process.exit(s.failed > 0 ? 1 : 0);
  });
}
