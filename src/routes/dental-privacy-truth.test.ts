/**
 * dental-privacy-truth.test.ts — dev-request
 * 2026-10-06-personvernerklaeringer-del-a-na-del-b-pa-t, del A.
 *
 * Proves Finn-tannlege.com's /personvern (dental-seo.ts) no longer carries the
 * published factual errors, and that each claim it makes about hosting, data
 * and vendors matches the code:
 *
 *   1. Hosting region: the page says Stockholm / arn, never Frankfurt; fly.toml
 *      has primary_region = 'arn'.
 *   2. «utelukkende virksomhetsdata» is gone: dental_persons stores personal
 *      data (navn, hpr_nr, specialties, own_orgnr, fylke_residence) and the
 *      page says so.
 *   3. «Ingen persondata overføres utenfor EU/EØS» is gone: the page names the
 *      US vendors and says personal data may be transferred to the USA. Each
 *      vendor is checked in code (Turnstile on /kontakt, Anthropic judge,
 *      Resend inbound + outgoing, Gmail admin mailbox).
 *   4. The page does not claim a specific transfer mechanism (DPF/SCC) that the
 *      code cannot prove, and does not describe itself as ehandelsloven § 8.
 *
 * Standalone: npx tsx src/routes/dental-privacy-truth.test.ts
 */

import fs from "fs";
import path from "path";

export interface TestSummary {
  passed: number;
  failed: number;
  failures: string[];
}

function invokeGet(router: any, routePath: string): { found: boolean; body: string } {
  const layer = (router.stack as any[]).find((l: any) => {
    if (!l.route || !l.route.methods?.get) return false;
    const p = l.route.path;
    return Array.isArray(p) ? p.includes(routePath) : p === routePath;
  });
  if (!layer) return { found: false, body: "" };
  let body = "";
  const res: any = {
    status() { return this; },
    send(b: unknown) { body = typeof b === "string" ? b : String(b); return this; },
    setHeader() { return this; },
    header() { return this; },
    redirect() { return this; },
  };
  const req: any = { lang: "no", params: {}, query: {}, headers: {}, get() { return undefined; } };
  layer.route.stack[layer.route.stack.length - 1].handle(req, res, () => { /* next() */ });
  return { found: true, body };
}

export async function runDentalPrivacyTruthTests(opts: { log?: boolean } = {}): Promise<TestSummary> {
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
    try { loadConfigsAtBoot(); } catch { /* already loaded elsewhere */ }
  } catch { /* routes fall back to defaults */ }

  const read = (...p: string[]) => fs.readFileSync(path.join(__dirname, ...p), "utf8");
  const flyToml = read("..", "..", "fly.toml");
  const initDental = read("..", "database", "init-dental.ts");
  const dentalSeoSrc = read("dental-seo.ts");
  const judge = read("..", "services", "dental-catalog-class-judge.ts");
  const inbound = read("..", "services", "inbound-email-webhook.ts");
  const emailSvc = read("..", "services", "email-service.ts");
  const contactSrc = read("contact.ts");

  // ── Ground truth from the code ──────────────────────────────────────────
  assertTrue(/primary_region = 'arn'/.test(flyToml), "ground truth: fly.toml primary_region is arn (Stockholm)");
  assertTrue(
    /CREATE TABLE IF NOT EXISTS dental_persons[\s\S]{0,300}navn TEXT NOT NULL[\s\S]{0,100}hpr_nr TEXT UNIQUE[\s\S]{0,100}primary_specialty[\s\S]{0,100}all_specialties[\s\S]{0,100}own_orgnr[\s\S]{0,100}fylke_residence/.test(initDental),
    "ground truth: dental_persons stores navn, hpr_nr, specialties, own_orgnr, fylke_residence"
  );
  assertTrue(
    /challenges\.cloudflare\.com\/turnstile/.test(dentalSeoSrc) && /verifyTurnstile/.test(contactSrc) && /createContactThread/.test(contactSrc),
    "ground truth: the /kontakt form loads Cloudflare Turnstile and the message is stored as a CRM thread"
  );
  assertTrue(
    /https:\/\/api\.anthropic\.com\/v1\/messages/.test(judge) && /navn, naeringskode, organisasjonsform/.test(judge),
    "ground truth: the dental catalog-class judge sends Brreg facts (navn, naeringskode, organisasjonsform, hjemmeside) to Anthropic"
  );
  assertTrue(
    /api\.resend\.com\/emails\/receiving/.test(inbound) && /@gmail\.com/.test(inbound) && /Resend verifies one domain/.test(emailSvc),
    "ground truth: e-mail goes through Resend and is forwarded to a Gmail mailbox"
  );

  // ── The page ────────────────────────────────────────────────────────────
  const router = require("./dental-seo").default as any;
  const r = invokeGet(router, "/personvern");
  assertTrue(r.found && r.body.length > 500, "GET /personvern renders");
  const html = r.body;
  const text = html.replace(/<[^>]+>/g, " ").replace(/&mdash;/g, "-").replace(/\s+/g, " ");

  // 1. Region.
  assertTrue(!/Frankfurt/i.test(html), "no «Frankfurt» (the app runs in arn)");
  assertTrue(/arn \(Stockholm, Sverige\)/.test(text), "hosting is stated as arn (Stockholm, Sverige)");

  // 2. dental_persons.
  assertTrue(!/utelukkende (offentlig tilgjengelige )?virksomhetsdata/i.test(html), "«utelukkende virksomhetsdata» is gone");
  assertTrue(/navn, HPR-nummer, spesialitet\(er\)/.test(text), "the page says HPR data about dentists (navn, HPR-nummer, spesialitet) is stored");
  assertTrue(/enkeltpersonforetak/.test(text), "the page says sole-proprietorship names can be personal names");
  assertTrue(/\bFly\.io\b/.test(text) && /Cloudflare/.test(text) && /Anthropic/.test(text) && /Google \(Gmail\)/.test(text) && /Resend/.test(text),
    "all verified vendors are named: Fly.io, Cloudflare, Anthropic, Google (Gmail), Resend");

  // 3. Transfers.
  assertTrue(!/Ingen persondata overføres/i.test(html), "«Ingen persondata overføres utenfor EU/EØS» is gone");
  assertTrue(/overført til og behandlet i USA, utenfor EU\/EØS/.test(text), "the page says personal data may be transferred to the USA");
  assertTrue(/GDPR kapittel V/.test(text), "the page points to GDPR chapter V for the transfer basis");

  // 4. Nothing unverifiable.
  assertTrue(!/Data Privacy Framework|standardkontrakt|SCC/i.test(html), "no specific transfer mechanism is claimed (not provable from the code)");
  assertTrue(!/ehandelsloven/i.test(html), "the privacy page is not presented as ehandelsloven § 8 compliance");
  assertTrue(!/Frankfurt|Daniel Fredriksen/.test(html), "no stale Frankfurt / personal controller name");

  // 5. AI-answer marker (dev-request 2026-10-14-klikk-fra-ai-svar-per-profil, slice 6).
  const t2 = text.replace(/&amp;/g, "&");
  assertTrue(/utm_source/.test(t2) && /utm_medium/.test(t2) && /utm_campaign/.test(t2) && /utm_campaign=ai_search/.test(t2),
    "the page names the utm_* marker on links given to AI assistants");
  assertTrue(/det inneholder ingenting om deg/.test(t2) && /telle besøk som kom fra et AI-svar/.test(t2),
    "the page says the marker holds nothing about the person and is used to count visits from AI answers");
  assertTrue(/summeres per dag, klinikkside og AI-tjeneste, uten IP-hash eller annen kobling til den besøkende, og summene vises på klinikksidene\. Summene slettes ikke automatisk i dag/.test(t2),
    "totals without the IP hash, shown on clinic pages, no automatic deletion");
  assertTrue(!/kontaktknapp/i.test(t2), "no RFB contact-button wording on Finn-tannlege");
  const dentalSrc = fs.readFileSync(path.join(__dirname, "dental-seo.ts"), "utf8");
  assertTrue(!/api\/track\/contact-click/.test(dentalSrc) && /recordAiProfileClick/.test(dentalSrc),
    "code: dental counts AI-answer visits and never uses the RFB contact-click beacon");
  // 6. Clicks on to the clinic (dev-request 2026-10-23-admin-ordre-og-henvisningsdashbord, S4).
  assertTrue(/Når du klikker på en lenke på en klinikkside videre til klinikken \(timebestilling, nettside, telefon eller e-post\), teller vi klikket uten cookies og uten navn eller kontaktopplysninger om deg - bare hvilken klinikk, hvilken lenke, tidspunktet og den samme pseudonyme besøks-ID-en som sidebesøkene \(med en saltet, forkortet hash av IP-adressen, aldri hele IP-adressen\), og klikkene slettes ikke automatisk i dag\./.test(t2),
    "the page says clicks on to the clinic are counted with the pseudonymous visit ID, not deleted automatically");
  assertTrue(/profileLinkRedirectHandler\(\["klinikk"\]\)/.test(dentalSrc) && /profileLinkBeaconAttrs\("klinikk"/.test(dentalSrc),
    "code: clinic pages count clicks (redirect + beacon), as the page says");
  assertTrue(/Sist oppdatert: 2026-12-26/.test(text), "updated date is 2026-12-26");
  // 7. Offsite backups (dev-request 2026-12-04-dental-personvern-nevner-backup-og-guidebook-ferskhet, S1).
  const offsiteSrc = read("..", "services", "offsite-backup.ts");
  assertTrue(/OFFSITE_VERTICALS = \["rfb", "dental", "experiences"\]/.test(offsiteSrc) && /selectBackupsToDelete\(objects: S3Object\[\], keepDays = 7, keepWeeks = 4\)/.test(offsiteSrc),
    "ground truth: dental.db is in the Tigris offsite backup, pruned with 7 daily + 4 weekly copies");
  assertTrue(/Tigris/.test(text) && /beholdes i 7 dager, og én kopi per uke i 4 uker til/.test(text),
    "the page discloses the Tigris backups with the real 7-day + 4-week retention");

  // 8. Contact-form forwarding paragraph (Daniel-approved wording 2026-12-14).
  const plain = (h: string) => h.replace(/<[^>]+>/g, "").replace(/&amp;/g, "&").replace(/\s+/g, " ");
  assertTrue(plain(html).includes('Meldinger via kontaktskjema på en profil: Når du sender en melding via skjemaet på en klinikks profil, videresender vi navnet ditt, e-postadressen din og meldingen til klinikkens e-postadresse via Resend (USA). Vi lagrer ikke meldingen selv. Vi fører en teknisk logg uten navn, e-postadresse eller meldingstekst. Grunnlaget er vår berettigede interesse i å formidle henvendelsen du ber oss sende.'),
    "the page carries the approved contact-form forwarding paragraph (klinikk)");
  assertTrue(/<strong>Meldinger via kontaktskjema på en profil:<\/strong>/.test(html), "the paragraph lead-in is bold");

  // 9. Del B: Anthropic's two roles, Brave Search, retention, the right to complain.
  const places = require("../services/places-match") as typeof import("../services/places-match");
  assertTrue(places.DENTAL_PLACES_CONTACT_FIELDS_FETCH_ENABLED === false && places.PLACES_ADDRESS_FETCH_ENABLED === false && !/Google \(Places\)/.test(text),
    "Google Places lookups are off for dental, and the page does not name them (name Places on /personvern if a switch is turned on)");
  assertTrue(/braveSearch\(query, braveKey/.test(read("admin-dental-hjemmeside-discovery.ts")), "ground truth: Brave Search looks for the clinic website");
  assertTrue(/på våre vegne, som databehandler/.test(text) && /Anthropic Ireland, Limited, som er selvstendig behandlingsansvarlig/.test(text),
    "the page states Anthropic's two roles");
  assertTrue(/lese og besvare henvendelser, kan profilopplysninger og innholdet i e-poster og skjemaer gå til Anthropic Ireland, Limited/.test(text),
    "the page says that the content of forms, not only e-mail, can go to Anthropic");
  assertTrue(/Brave Search - nettsøk etter klinikkens nettside\. Søket inneholder klinikkens navn og sted/.test(text), "Brave Search is named with what the search holds");
  assertTrue(/Hvor lenge vi lagrer opplysningene/.test(text) && /så lenge de er relevante for katalogen\. De slettes ikke automatisk i dag\./.test(text) &&
    /Henvendelser og e-post - slettes ikke automatisk i dag\. Vi sletter manuelt når du ber om det\./.test(text), "retention is stated for the catalogue and for enquiries, with no automatic deletion promised");
  assertTrue(!/24 måneder|24 months/i.test(text), "no 24-month deletion is promised");
  assertTrue(/Klage - du kan klage til Datatilsynet/.test(text), "the right to complain to Datatilsynet is stated");
  assertTrue(/Begrensning - be oss om å begrense bruken/.test(text) && /Dataportabilitet - få utlevert opplysninger du selv har gitt oss/.test(text), "the rights to restriction (art. 18) and data portability (art. 20) are stated");
  assertTrue(/Trekke tilbake samtykke - har du oppgitt navn eller e-postadresse til en API-nøkkel, kan du når som helst trekke samtykket tilbake\./.test(text), "withdrawing consent for the API key details is explained (art. 13(2)(c))");
  assertTrue(/Det samme gjelder robotsjekken på kontaktskjemaet, som skal hindre spam og misbruk av skjemaet\./.test(text), "the basis of the robot check is stated");

  // 9b. The manual copies on the server hold the shared database (enquiries, API keys, statistics), not dental.db.
  const { backupMaxAgeDays } = require("./admin-db-backup") as typeof import("./admin-db-backup");
  const backupSrc = read("admin-db-backup.ts");
  const mainDb = read("..", "database", "init.ts");
  const flyDays = (flyToml.match(/^\s*DB_BACKUP_MAX_AGE_DAYS\s*=\s*['"]([^'"]*)['"]/m) || [])[1];
  assertTrue(backupMaxAgeDays(flyDays === undefined ? {} : { DB_BACKUP_MAX_AGE_DAYS: flyDays }) === 30 && /type DbKey = "lokal" \| "experiences";/.test(backupSrc) &&
    /trackJob\("db-backup-age-sweep", createBackupAgeSweepTick\(\)\)/.test(read("..", "index.ts")),
    "ground truth: a nightly job deletes manual copies older than 30 days, and the copies are of the shared database, not of dental.db");
  assertTrue(["crm_threads", "consumer_api_keys", "analytics_page_views", "analytics_queries"].every((t) => mainDb.includes(`CREATE TABLE IF NOT EXISTS ${t} (`)),
    "ground truth: enquiries, API keys and statistics are in the shared database");
  assertTrue(/Før større endringer tar vi av og til også en manuell kopi på serveren av databasen med henvendelser, API-nøkler og statistikk\. Den lever ikke lenger enn 30 dager\./.test(text),
    "the page discloses the manual copies, what they hold and the 30-day limit");

  // 9c. The voluntary API key.
  const keyRoutes = read("consumer-keys.ts");
  assertTrue(/INSERT INTO consumer_api_keys \(key_hash, label, contact_email, rate_tier\)/.test(keyRoutes) && /SET label = NULL, contact_email = NULL, deleted_at = datetime\('now'\)/.test(keyRoutes) &&
    /INSERT INTO consumer_usage_ledger \(key_id, endpoint_or_tool, day, call_count\)/.test(read("..", "middleware", "consumer-identity.ts")),
    "ground truth: a key stores a hash, a name and an email address, calls are counted per day, and an erase removes the name and the address");
  assertTrue(/API-nøkkel \(frivillig\) - henter du en gratis API-nøkkel, lagrer vi en hash av nøkkelen og navnet og e-postadressen du eventuelt oppgir\. Vi teller også kall per dag for hvert verktøy eller hver nettadresse nøkkelen brukes på\./.test(text) &&
    /API-nøkler - navnet og e-postadressen du eventuelt oppga, slettes ikke automatisk i dag\. Du kan slette dem selv med POST \/api\/keys\/erase ?, eller be oss om det\. Hashen av nøkkelen og tellingen av kall blir liggende\./.test(text) &&
    /For API-nøkler er grunnlaget samtykke: nøkkelen er frivillig/.test(text) && /Utover henvendelser du selv sender oss, og en API-nøkkel du eventuelt henter,/.test(text),
    "the page says what an API key stores, how the name and address are deleted, what stays, and the basis");

  // 10. The e-mail guard paragraph follows EMAIL_REVEAL_GUARD_DENTAL.
  {
    const guard = require("../services/email-reveal-guard") as typeof import("../services/email-reveal-guard");
    const guardSrc = read("..", "services", "email-reveal-guard.ts");
    assertTrue(guard.EMAIL_REVEAL_WINDOW_MS === 3_600_000 && guard.EMAIL_REVEAL_TRAP_BLOCK_MS === 86_400_000 && /const LOGGED_IDS = 5;/.test(guardSrc) && /profile_ids: withheld\.slice\(0, LOGGED_IDS\)/.test(guardSrc),
      "ground truth: one-hour count, 24-hour trap block, at most five clinics in the log line");
    const prev = process.env.EMAIL_REVEAL_GUARD_DENTAL;
    const page = (v: string | undefined): string => {
      if (v === undefined) delete process.env.EMAIL_REVEAL_GUARD_DENTAL;
      else process.env.EMAIL_REVEAL_GUARD_DENTAL = v;
      return plain(invokeGet(router, "/personvern").body);
    };
    try {
      const off = page(undefined);
      assertTrue(/lagrer vi om deg som besøker siden bare besøks- og søkestatistikken beskrevet under\./.test(off) && !/Vern mot masseinnhenting/.test(off),
        "guard off: «bare» stands and the guard paragraph is absent");
      const on = page("1");
      assertTrue(on.includes("Serveren teller hvor mange klinikkers e-postadresse som er vist til samme IP-adresse den siste timen.") &&
        on.includes("Telleren ligger i minnet. Den husker hvilke klinikker det gjelder, og en kode laget av IP-adressen, men ikke selve IP-adressen.") &&
        on.includes("viser vi normalt ingen e-postadresser til den IP-adressen i inntil 24 timer") &&
        on.includes("Når noen åpner den skjulte siden, eller en adresse holdes tilbake, skriver vi koden i serverloggen. Holdes en adresse tilbake, skriver vi også inntil fem av klinikkene det gjaldt."),
        "guard on: the paragraph describes the count, the 24-hour block and the log line");
      assertTrue(!/besøker siden bare besøks- og søkestatistikken/.test(on), "guard on: «bare» is gone");
    } finally {
      if (prev === undefined) delete process.env.EMAIL_REVEAL_GUARD_DENTAL;
      else process.env.EMAIL_REVEAL_GUARD_DENTAL = prev;
    }
  }

  return { passed, failed, failures };
}

if (require.main === module) {
  runDentalPrivacyTruthTests({ log: true }).then((s) => {
    console.log(`\n${s.passed} passed, ${s.failed} failed`);
    for (const f of s.failures) console.log(f);
    process.exit(s.failed > 0 ? 1 : 0);
  });
}
