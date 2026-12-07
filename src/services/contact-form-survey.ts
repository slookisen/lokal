// ─── Contact-form survey (kartlegging, tørrkjøring) ─────────────────────────
//
// dev-request 2026-10-03-rfb-kontaktskjema-henvendelser, slice 2 (endring 1,
// «Kartlegging (tørrkjøring først)», AC2): find RFB producers WITHOUT an
// e-mail address with a traceable source that have a contact form on their
// OWN website, count them and record each form's fields (name, e-mail,
// message, phone, consent box, captcha) and the detector's skip reason. The
// count is read back through GET /admin/contact-form-survey so it can be
// written into the dev-request before any submission lane exists.
//
// MAPPING ONLY. Nothing is ever submitted, posted or filled in:
//   • every request is an HTTP GET through the shared fetchPage() (SSRF guard,
//     timeout, one retry for transient failures, honest Lokal-RFB-Scraper UA);
//   • only the producer's own site: the front page plus at most
//     CONTACT_FORM_SURVEY_MAX_CONTACT_PAGES same-site pages its links name as
//     a contact page (rankContentLinks, contact score). A redirect is followed
//     by hand and only while it stays on the producer's own host
//     (urlIsOnProducerHost); anything else stops the fetch and is recorded.
//     A form that posts elsewhere is recorded by the detector (annet_domene),
//     never fetched;
//   • robots.txt is read first and honoured for every URL BEFORE it is
//     requested — also for each redirect hop, and a hop to a new host (e.g.
//     the www twin) loads that host's robots.txt first (the product
//     importer's parser, product-import/robots.ts, same UA token); a
//     robots.txt that cannot be read (other than 4xx = none published) stops
//     the site;
//   • per-host pacing (HostPacer, also per redirect hop), a per-run cap, and a response-size cap
//     (CONTACT_FORM_SURVEY_MAX_BYTES; a larger body is not read to the end);
//   • a website that is not the producer's own front page (producerOwnHost
//     null: hosted platform, portal path, own platform) is not fetched at all.
//
// Storage: only contact_form_survey_runs / contact_form_survey_results (this
// module's own tables). agents, agent_knowledge and the CRM are only READ.
// No e-mail address is stored, returned or logged: the candidate query never
// hands the address to the job, and every stored/returned string goes
// through redactEmails() (a form action such as formsubmit.co/<address> or a
// placeholder may carry one).
//
// Switch: RFB_CONTACT_FORM_SURVEY_ENABLED, default OFF; on for "on", "1" or
// "true" (trimmed, any case), read per call. Off → the admin routes answer
// 404 and nothing is selected, fetched or written; a running job checks it
// before each producer and stops (run status 'stopped') once it is off.

import { randomUUID } from "crypto";
import type Database from "better-sqlite3";
import { getDb } from "../database/init";
import { publicListableSql } from "./agent-visibility";
import {
  CONTENT_LINK_SCORE_CONTACT,
  fetchPage,
  isSafeFetchUrl,
  rankContentLinks,
  type FetchPageResult,
} from "./fetch-page";
import {
  detectContactForms,
  producerOwnHost,
  urlIsOnProducerHost,
  type ContactFormSkipReason,
  type DetectedContactForm,
} from "./contact-form-detector";
import { HostPacer, PRODUCT_IMPORT_USER_AGENT } from "./product-import/extractor";
import { getCachedRobots, isPathAllowed, parseRobotsTxt, setCachedRobots, type RobotsPolicy } from "./product-import/robots";

// ── Switch + tunables ───────────────────────────────────────────────────────

export const CONTACT_FORM_SURVEY_SWITCH_ENV = "RFB_CONTACT_FORM_SURVEY_ENABLED";

/** Whether the survey is on (default off; "on" / "1" / "true", trimmed, any case). Read per call. */
export function contactFormSurveyEnabled(env: Record<string, string | undefined> = process.env): boolean {
  const raw = (env[CONTACT_FORM_SURVEY_SWITCH_ENV] ?? "").trim().toLowerCase();
  return raw === "on" || raw === "1" || raw === "true";
}

/** Producers per run when the caller names none. */
export const CONTACT_FORM_SURVEY_DEFAULT_LIMIT = 25;
/** Hard per-run cap (also for an explicit agentIds list). */
export const CONTACT_FORM_SURVEY_MAX_LIMIT = 100;
/** Same-site contact pages fetched per producer, on top of the front page. */
export const CONTACT_FORM_SURVEY_MAX_CONTACT_PAGES = 3;
/** A response body larger than this (bytes) is not read to the end; the page is recorded as `for_stor`. */
export const CONTACT_FORM_SURVEY_MAX_BYTES = 1_500_000;
/** Minimum gap between two requests to the same host. */
export const CONTACT_FORM_SURVEY_HOST_INTERVAL_MS = 2000;
/** Producers processed at once (each on its own host). */
export const CONTACT_FORM_SURVEY_CONCURRENCY = 2;
/** Same-site redirects followed per request. */
export const CONTACT_FORM_SURVEY_MAX_REDIRECTS = 5;
export const CONTACT_FORM_SURVEY_FETCH_TIMEOUT_MS = 10_000;
/** Field names in the stored result are cut to this many characters. */
const FIELD_NAME_OUT_MAX = 60;

// ── E-mail redaction (PURE) ─────────────────────────────────────────────────

// local@domain.tld, also with the "@" URL-encoded (%40), as it appears in a
// form action path or query. Linear: character classes with no overlap
// around the separator, no nested quantifiers.
const EMAIL_LIKE_RE = /[A-Za-z0-9._%+\-]+(?:@|%40)[A-Za-z0-9\-]+(?:\.[A-Za-z0-9\-]+)+/g;

export const EMAIL_REDACTED = "[e-post]";

/** `s` with every e-mail-like token replaced by EMAIL_REDACTED. PURE. */
export function redactEmails(s: string): string {
  return s.replace(EMAIL_LIKE_RE, EMAIL_REDACTED);
}

/** Deep copy of `v` with every string passed through redactEmails(). PURE. */
export function redactEmailsDeep<T>(v: T): T {
  if (typeof v === "string") return redactEmails(v) as unknown as T;
  if (Array.isArray(v)) return v.map((x) => redactEmailsDeep(x)) as unknown as T;
  if (v && typeof v === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v as Record<string, unknown>)) out[k] = redactEmailsDeep(x);
    return out as T;
  }
  return v;
}

// ── Traceable e-mail source (PURE) ──────────────────────────────────────────

/**
 * Whether `email` has a traceable source (dev-request
 * 2026-10-03-rfb-epostkilde-sporbar-aldri-gjettet): agent_knowledge.
 * field_provenance.email holds a record with an http(s) `source_url` — the
 * page where the address was seen — whose `value` (when present) is this
 * address, case-insensitive. Reads every on-disk shape
 * (homepage-contact-provenance.ts): `{email: [rec…]}`, legacy
 * `{email: {sources: [rec…]}}` and a single bare record. Blank e-mail,
 * missing/malformed provenance → false. PURE.
 */
export function hasTraceableEmail(email: string | null | undefined, fieldProvenance: string | null | undefined): boolean {
  const addr = String(email ?? "").trim().toLowerCase();
  if (!addr) return false;
  if (!fieldProvenance) return false;
  let parsed: unknown;
  try {
    parsed = JSON.parse(fieldProvenance);
  } catch {
    return false;
  }
  if (!parsed || typeof parsed !== "object") return false;
  const raw = (parsed as Record<string, unknown>).email;
  let records: unknown[] = [];
  if (Array.isArray(raw)) records = raw;
  else if (raw && typeof raw === "object") {
    const sources = (raw as Record<string, unknown>).sources;
    records = Array.isArray(sources) ? sources : [raw];
  }
  return records.some((rec) => {
    if (!rec || typeof rec !== "object") return false;
    const r = rec as Record<string, unknown>;
    const url = typeof r.source_url === "string" ? r.source_url.trim() : "";
    if (!/^https?:\/\/[^\s/]+/i.test(url)) return false;
    if (r.value === undefined || r.value === null) return true;
    return String(r.value).trim().toLowerCase() === addr;
  });
}

// ── Candidate selection (read-only) ─────────────────────────────────────────

export interface SurveyCandidate {
  agent_id: string;
  agent_name: string;
  website: string;
}

export interface SurveySelectParams {
  agentIds?: string[];
  limit?: number;
  /** false (default): producers that already have a result row are left out, so runs cover the pool step by step. */
  recheck?: boolean;
}

export function clampSurveyLimit(n: unknown): number {
  const v = typeof n === "number" && Number.isFinite(n) ? Math.floor(n) : CONTACT_FORM_SURVEY_DEFAULT_LIMIT;
  return Math.max(1, Math.min(CONTACT_FORM_SURVEY_MAX_LIMIT, v));
}

/**
 * Every RFB producer in the survey pool, in id order: role producer, not an
 * umbrella, active, not in first-line quarantine (is_vetted NULL/1), publicly
 * listable (publicListableSql: not catalog-hidden, RFB vertical), not
 * terminal-unconfirmable, a website that is not our own platform — and NO
 * e-mail with a traceable source (hasTraceableEmail on
 * agent_knowledge.email). `verification_status = 'verified'` is deliberately
 * NOT required: the verifier's gate requires an e-mail (email_own_domain), so
 * a producer without one is never 'verified' and the pool would be empty.
 * The address itself never leaves this function. Read-only.
 */
export function selectSurveyPool(db: Database.Database = getDb()): SurveyCandidate[] {
  const rows = db
    .prepare(
      `SELECT a.id AS agent_id, a.name AS agent_name, TRIM(k.website) AS website,
              k.email AS k_email, k.field_provenance AS field_provenance
         FROM agents a
         JOIN agent_knowledge k ON k.agent_id = a.id
        WHERE a.role = 'producer'
          AND a.umbrella_type IS NULL
          AND COALESCE(a.is_active, 1) = 1
          AND (a.is_vetted IS NULL OR a.is_vetted = 1)
          AND ${publicListableSql("a", { ownerChoices: false })}
          AND COALESCE(k.verification_status, '') != 'terminal_unconfirmable'
          AND TRIM(COALESCE(k.website, '')) <> ''
          AND LOWER(k.website) NOT LIKE '%rettfrabonden.com%'
        ORDER BY a.id`,
    )
    .all() as Array<{ agent_id: string; agent_name: string | null; website: string; k_email: string | null; field_provenance: string | null }>;
  return rows
    .filter((r) => !hasTraceableEmail(r.k_email, r.field_provenance))
    .map((r) => ({ agent_id: String(r.agent_id), agent_name: String(r.agent_name ?? ""), website: r.website }));
}

/** The producers a run will check: the pool (or the named ids within it), minus already-mapped ones unless `recheck`, capped. */
export function selectSurveyCandidates(params: SurveySelectParams, db: Database.Database = getDb()): SurveyCandidate[] {
  const pool = selectSurveyPool(db);
  const limit = clampSurveyLimit(params.limit ?? (params.agentIds?.length || undefined));
  let rows = pool;
  if (params.agentIds && params.agentIds.length > 0) {
    const want = new Set(params.agentIds.map(String));
    rows = pool.filter((r) => want.has(r.agent_id));
  } else if (!params.recheck) {
    const mapped = new Set(
      (db.prepare(`SELECT DISTINCT agent_id FROM contact_form_survey_results`).all() as Array<{ agent_id: string }>).map((r) => r.agent_id),
    );
    rows = pool.filter((r) => !mapped.has(r.agent_id));
  }
  return rows.slice(0, limit);
}

// ── Guarded fetch: same-site redirects only, size cap ───────────────────────

export type GuardNote = "offsite_redirect" | "for_stor" | "for_mange_omdirigeringer" | "robots_blocked";

/** Optional per-hop hooks for guardedSurveyFetch. */
export interface GuardHooks {
  /**
   * Called for every redirect target BEFORE it is requested (after the
   * same-site + SSRF checks). true = go on; a string = do not request it
   * (the reason, e.g. "disallowed" or "robots_<reason>"): `notes` gets
   * "robots_blocked" and `blocked` the target URL + reason.
   */
  beforeHop?: (url: string) => Promise<true | string>;
  /** Called before every redirect hop is requested (per-host pacing). */
  pace?: (url: string) => Promise<void>;
  /** Filled for a request stopped by beforeHop: start URL → { url: the hop not requested, reason }. */
  blocked?: Map<string, { url: string; reason: string }>;
}

const NULL_BODY_STATUS = new Set([101, 103, 204, 205, 304]);

function emptyStub(): Response {
  return new Response("", { status: 200, headers: { "content-type": "text/plain" } });
}

/**
 * A fetch for fetchPage() that (1) follows redirects by hand, only while the
 * target is on the producer's own host and passes the SSRF guard — otherwise
 * the target is NOT requested and `notes` gets "offsite_redirect" for the
 * requested URL; (2) asks `hooks.beforeHop` (robots.txt) before each hop is
 * requested and paces it with `hooks.pace`; (3) never reads more than
 * `maxBytes` of a body ("for_stor").
 * A stopped request answers an empty 200, which fetchPage reports as
 * empty_body; the caller reads `notes` first.
 */
export function guardedSurveyFetch(
  base: typeof fetch,
  ownHost: string,
  maxBytes: number,
  notes: Map<string, GuardNote>,
  hooks: GuardHooks = {},
): typeof fetch {
  return (async (input: any, init?: RequestInit) => {
    const startUrl = String(typeof input === "string" ? input : input?.url ?? input);
    let url = startUrl;
    for (let hop = 0; ; hop++) {
      const resp = await base(url, { ...(init ?? {}), redirect: "manual" });
      const loc = resp.status >= 300 && resp.status < 400 ? resp.headers.get("location") : null;
      if (loc) {
        try {
          await resp.body?.cancel();
        } catch {
          /* already closed */
        }
        if (hop >= CONTACT_FORM_SURVEY_MAX_REDIRECTS) {
          notes.set(startUrl, "for_mange_omdirigeringer");
          return emptyStub();
        }
        let next: string;
        try {
          next = new URL(loc, url).toString();
        } catch {
          notes.set(startUrl, "offsite_redirect");
          return emptyStub();
        }
        if (!urlIsOnProducerHost(next, ownHost) || !isSafeFetchUrl(next)) {
          notes.set(startUrl, "offsite_redirect");
          return emptyStub();
        }
        if (hooks.beforeHop) {
          const ok = await hooks.beforeHop(next);
          if (ok !== true) {
            notes.set(startUrl, "robots_blocked");
            hooks.blocked?.set(startUrl, { url: next, reason: ok });
            return emptyStub();
          }
        }
        if (hooks.pace) await hooks.pace(next);
        url = next;
        continue;
      }
      const declared = Number(resp.headers.get("content-length"));
      if (Number.isFinite(declared) && declared > maxBytes) {
        try {
          await resp.body?.cancel();
        } catch {
          /* already closed */
        }
        notes.set(startUrl, "for_stor");
        return emptyStub();
      }
      let body: Uint8Array | null = null;
      if (resp.body && !NULL_BODY_STATUS.has(resp.status)) {
        const reader = resp.body.getReader();
        const chunks: Uint8Array[] = [];
        let total = 0;
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          total += value.byteLength;
          if (total > maxBytes) {
            try {
              await reader.cancel();
            } catch {
              /* already closed */
            }
            notes.set(startUrl, "for_stor");
            return emptyStub();
          }
          chunks.push(value);
        }
        body = new Uint8Array(total);
        let off = 0;
        for (const c of chunks) {
          body.set(c, off);
          off += c.byteLength;
        }
      }
      const out = new Response(body as ConstructorParameters<typeof Response>[0], { status: resp.status, statusText: resp.statusText, headers: resp.headers });
      Object.defineProperty(out, "url", { value: url });
      return out;
    }
  }) as typeof fetch;
}

// ── One producer site (network through injected deps) ──────────────────────

export type SurveyOutcome =
  | "skjema_paa_egen_side"
  | "skjema_annet_domene"
  | "ingen_skjema"
  | "ikke_egen_side"
  | "robots_blocked"
  | "offsite_redirect"
  | "for_stor"
  | `fetch_failed:${string}`;

export interface SurveyPageRecord {
  url: string;
  kind: "forside" | "kontaktside";
  status: "ok" | "robots_blocked" | "fetch_failed" | "offsite_redirect" | "for_stor";
  reason?: string;
  forms_total?: number;
  contact_forms?: number;
  untrusted_reason?: string | null;
  page_captcha?: boolean;
}

export interface SurveyFieldRecord {
  name: string | null;
  type: string;
  role: string;
  required: boolean;
  max_length: number | null;
}

export interface SurveyFormRecord {
  page_url: string;
  method: string;
  action_host: string | null;
  same_site: boolean;
  captcha: boolean;
  skip_reason: ContactFormSkipReason | null;
  has_name: boolean;
  has_email: boolean;
  has_message: boolean;
  has_phone: boolean;
  phone_required: boolean;
  has_company: boolean;
  has_subject: boolean;
  has_consent_required: boolean;
  has_optional_checkbox: boolean;
  message_max_length: number | null;
  unfillable_required: number;
  fields: SurveyFieldRecord[];
}

export interface SiteSurveyResult {
  outcome: SurveyOutcome;
  own_host: string | null;
  pages: SurveyPageRecord[];
  forms: SurveyFormRecord[];
  /** Length of the RFB first-contact text the lane would send (CRLF counted as two), or null when unknown. */
  message_length: number | null;
  duration_ms: number;
}

export interface SiteSurveyDeps {
  fetchImpl?: typeof fetch;
  pacer?: HostPacer;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  timeoutMs?: number;
  maxBytes?: number;
}

function hostOf(url: string | null): string | null {
  if (!url) return null;
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return null;
  }
}

function formRecord(f: DetectedContactForm, pageUrl: string): SurveyFormRecord {
  const has = (role: string) => f.fields.some((x) => x.role === role);
  return {
    page_url: pageUrl,
    method: f.method,
    action_host: hostOf(f.action),
    same_site: f.sameSiteAsProducer,
    captcha: f.captcha,
    skip_reason: f.skipReason,
    has_name: has("name"),
    has_email: f.hasEmailField,
    has_message: f.hasMessageField,
    has_phone: has("phone"),
    phone_required: f.phoneRequired,
    has_company: has("company"),
    has_subject: has("subject"),
    has_consent_required: has("consent_required_own_data"),
    has_optional_checkbox: has("optional_checkbox"),
    message_max_length: f.messageMaxLength,
    unfillable_required: f.unfillableRequired.length + f.unfillableRequiredOmitted,
    fields: f.fields
      .filter((x) => x.role !== "hidden")
      .map((x) => ({
        name: x.name === null ? null : x.name.slice(0, FIELD_NAME_OUT_MAX),
        type: x.type.slice(0, 20),
        role: x.role,
        required: x.required,
        max_length: x.maxLength,
      })),
  };
}

/** The same form seen on several pages (a footer form) counts once. */
function formKey(f: SurveyFormRecord): string {
  return JSON.stringify([f.action_host, f.method, f.fields.map((x) => [x.name, x.type, x.role])]);
}

/**
 * Survey one producer's own site: robots.txt, the front page, and up to
 * CONTACT_FORM_SURVEY_MAX_CONTACT_PAGES linked same-site contact pages. GET
 * only. Never throws for a network failure (recorded in the outcome).
 */
export async function surveyProducerSite(
  website: string,
  messageLength: number | null,
  deps: SiteSurveyDeps = {},
): Promise<SiteSurveyResult> {
  const now = deps.now ?? Date.now;
  const started = now();
  const ownHost = producerOwnHost(website);
  const result: SiteSurveyResult = { outcome: "ingen_skjema", own_host: ownHost, pages: [], forms: [], message_length: messageLength, duration_ms: 0 };
  const finish = (outcome: SurveyOutcome): SiteSurveyResult => {
    result.outcome = outcome;
    result.duration_ms = Math.max(0, now() - started);
    return result;
  };
  if (!ownHost) return finish("ikke_egen_side");

  const raw = website.trim();
  let homeUrl: string;
  try {
    homeUrl = new URL(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`).toString();
  } catch {
    return finish("ikke_egen_side");
  }
  if (!urlIsOnProducerHost(homeUrl, ownHost)) return finish("ikke_egen_side");

  const notes = new Map<string, GuardNote>();
  const blocked = new Map<string, { url: string; reason: string }>();
  const baseFetch = deps.fetchImpl ?? ((...a: Parameters<typeof fetch>) => globalThis.fetch(...a));
  const maxBytes = deps.maxBytes ?? CONTACT_FORM_SURVEY_MAX_BYTES;
  const pace = async (url: string): Promise<void> => {
    if (deps.pacer) await deps.pacer.wait(new URL(url).hostname);
  };
  // Pages: every redirect hop is checked against its host's robots.txt (loaded
  // first when the hop goes to a host not seen yet) and paced, BEFORE it is
  // requested. robots.txt itself: hops are paced only (robots.txt is always readable).
  const guardedPage = guardedSurveyFetch(baseFetch, ownHost, maxBytes, notes, {
    beforeHop: async (url) => {
      const ok = await robotsCheck(url);
      return ok === true ? true : ok === false ? "disallowed" : ok;
    },
    pace,
    blocked,
  });
  const guardedRobots = guardedSurveyFetch(baseFetch, ownHost, maxBytes, notes, { pace });
  const get = async (url: string, text: boolean): Promise<{ r: FetchPageResult; note: GuardNote | undefined }> => {
    await pace(url);
    const r = await fetchPage(url, {
      userAgent: PRODUCT_IMPORT_USER_AGENT,
      timeoutMs: deps.timeoutMs ?? CONTACT_FORM_SURVEY_FETCH_TIMEOUT_MS,
      fetchImpl: text ? guardedRobots : guardedPage,
      sleep: deps.sleep,
      now: deps.now,
      ...(text ? { accept: "text/plain,*/*;q=0.5", allowNonHtmlBody: true } : {}),
    });
    return { r, note: notes.get(url) };
  };
  const noteStatus = (note: GuardNote): SurveyPageRecord["status"] =>
    note === "for_stor" ? "for_stor" : note === "robots_blocked" ? "robots_blocked" : "offsite_redirect";
  /** The page record for a request the guard stopped (a robots-blocked hop names the hop URL that was not requested). */
  const notePage = (url: string, kind: SurveyPageRecord["kind"], note: GuardNote): SurveyPageRecord => {
    const hop = note === "robots_blocked" ? blocked.get(url) : undefined;
    return hop ? { url: hop.url, kind, status: "robots_blocked", reason: hop.reason } : { url, kind, status: noteStatus(note), reason: note };
  };

  // robots.txt per host (cached, as the product importer does). A host whose
  // robots.txt cannot be read (anything but 4xx = none published) is not read.
  const policies = new Map<string, RobotsPolicy | string>();
  const policyFor = async (url: string): Promise<RobotsPolicy | string> => {
    const u = new URL(url);
    const host = u.hostname;
    const known = policies.get(host) ?? getCachedRobots(host, now());
    if (known) return known;
    const { r, note } = await get(`${u.origin}/robots.txt`, true);
    let policy: RobotsPolicy | string;
    if (note) policy = `robots_${note}`;
    else if (r.ok) policy = parseRobotsTxt(r.html);
    else if (r.status !== null && r.status >= 400 && r.status < 500) policy = { rules: [], matched: "none" };
    else policy = `robots_${r.reason}`;
    policies.set(host, policy);
    if (typeof policy !== "string") setCachedRobots(host, policy, now());
    return policy;
  };
  /** true = allowed; a string = robots.txt unreadable (that reason); false = disallowed. */
  const robotsCheck = async (url: string): Promise<boolean | string> => {
    const policy = await policyFor(url);
    if (typeof policy === "string") return policy;
    const u = new URL(url);
    return isPathAllowed(policy, u.pathname + u.search);
  };

  const seenForms = new Set<string>();
  const surveyPage = (html: string, pageUrl: string, page: SurveyPageRecord): void => {
    const survey = detectContactForms(html, pageUrl, website, messageLength ?? 0);
    page.forms_total = survey.formsTotal;
    page.contact_forms = survey.forms.length;
    page.untrusted_reason = survey.untrustedReason;
    page.page_captcha = survey.pageCaptcha;
    for (const f of survey.forms) {
      const rec = formRecord(f, pageUrl);
      const key = formKey(rec);
      if (seenForms.has(key)) continue;
      seenForms.add(key);
      result.forms.push(rec);
    }
  };

  // Front page.
  const homeRobots = await robotsCheck(homeUrl);
  if (typeof homeRobots === "string") return finish(`fetch_failed:${homeRobots}`);
  if (!homeRobots) {
    result.pages.push({ url: homeUrl, kind: "forside", status: "robots_blocked" });
    return finish("robots_blocked");
  }
  const home = await get(homeUrl, false);
  if (home.note) {
    const page = notePage(homeUrl, "forside", home.note);
    result.pages.push(page);
    return finish(page.status as SurveyOutcome);
  }
  if (!home.r.ok) {
    result.pages.push({ url: homeUrl, kind: "forside", status: "fetch_failed", reason: home.r.reason });
    return finish(`fetch_failed:${home.r.reason}`);
  }
  const homeFinal = home.r.finalUrl;
  // Every hop was checked before it was requested; this re-check of the final URL is a cache hit (defence in depth).
  if (homeFinal !== homeUrl && (await robotsCheck(homeFinal)) !== true) {
    result.pages.push({ url: homeFinal, kind: "forside", status: "robots_blocked" });
    return finish("robots_blocked");
  }
  const homePage: SurveyPageRecord = { url: homeFinal, kind: "forside", status: "ok" };
  result.pages.push(homePage);
  surveyPage(home.r.html, homeFinal, homePage);

  // Linked same-site contact pages (never guessed paths).
  const contactLinks = rankContentLinks(home.r.html, homeFinal, 20)
    .filter((l) => l.score === CONTENT_LINK_SCORE_CONTACT && urlIsOnProducerHost(l.url, ownHost))
    .map((l) => l.url)
    .filter((u) => u !== homeFinal)
    .slice(0, CONTACT_FORM_SURVEY_MAX_CONTACT_PAGES);
  for (const url of contactLinks) {
    if ((await robotsCheck(url)) !== true) {
      result.pages.push({ url, kind: "kontaktside", status: "robots_blocked" });
      continue;
    }
    const p = await get(url, false);
    if (p.note) {
      result.pages.push(notePage(url, "kontaktside", p.note));
      continue;
    }
    if (!p.r.ok) {
      result.pages.push({ url, kind: "kontaktside", status: "fetch_failed", reason: p.r.reason });
      continue;
    }
    if (p.r.finalUrl !== url && (await robotsCheck(p.r.finalUrl)) !== true) {
      result.pages.push({ url: p.r.finalUrl, kind: "kontaktside", status: "robots_blocked" });
      continue;
    }
    const rec: SurveyPageRecord = { url: p.r.finalUrl, kind: "kontaktside", status: "ok" };
    result.pages.push(rec);
    surveyPage(p.r.html, p.r.finalUrl, rec);
  }

  if (result.forms.some((f) => f.same_site)) return finish("skjema_paa_egen_side");
  if (result.forms.length > 0) return finish("skjema_annet_domene");
  return finish("ingen_skjema");
}

// ── Aggregation (PURE) ──────────────────────────────────────────────────────

export interface SurveyResultRow {
  agent_id: string;
  agent_name: string;
  website: string;
  result: SiteSurveyResult;
}

const FIELD_COUNT_KEYS = [
  "has_name",
  "has_email",
  "has_message",
  "has_phone",
  "phone_required",
  "has_company",
  "has_subject",
  "has_consent_required",
  "has_optional_checkbox",
  "captcha",
] as const;

export interface SurveySummary {
  candidates_checked: number;
  by_outcome: Record<string, number>;
  /** Producers with ≥ 1 contact form on their own site. */
  with_form_on_own_site: number;
  /** Producers whose site was read but had no contact form on their own site. */
  without_form_on_own_site: number;
  /** Producers whose site could not be read (robots, fetch failure, not own site, redirect, too large). */
  not_read: number;
  /** Producers with an own-site form that has captcha / bot protection. */
  producers_with_captcha_form: number;
  /** Producers with an own-site form a later lane could use (no skip reason). */
  producers_with_usable_form: number;
  /** Per producer with an own-site form: null ("ingen") when one is usable, else the first own-site form's skip reason. */
  producers_by_skip_reason: Record<string, number>;
  forms_total: number;
  forms_on_own_site: number;
  forms_by_skip_reason: Record<string, number>;
  /** Over own-site forms: how many have each kind of field. */
  field_counts: Record<(typeof FIELD_COUNT_KEYS)[number], number>;
  pages_fetched_ok: number;
  pages_by_untrusted_reason: Record<string, number>;
}

const READ_OUTCOMES = new Set<string>(["skjema_paa_egen_side", "skjema_annet_domene", "ingen_skjema"]);

export function summarizeContactFormSurvey(rows: SurveyResultRow[]): SurveySummary {
  const inc = (o: Record<string, number>, k: string) => {
    o[k] = (o[k] ?? 0) + 1;
  };
  const s: SurveySummary = {
    candidates_checked: rows.length,
    by_outcome: {},
    with_form_on_own_site: 0,
    without_form_on_own_site: 0,
    not_read: 0,
    producers_with_captcha_form: 0,
    producers_with_usable_form: 0,
    producers_by_skip_reason: {},
    forms_total: 0,
    forms_on_own_site: 0,
    forms_by_skip_reason: {},
    field_counts: Object.fromEntries(FIELD_COUNT_KEYS.map((k) => [k, 0])) as SurveySummary["field_counts"],
    pages_fetched_ok: 0,
    pages_by_untrusted_reason: {},
  };
  for (const row of rows) {
    const r = row.result;
    inc(s.by_outcome, r.outcome);
    if (!READ_OUTCOMES.has(r.outcome)) s.not_read++;
    for (const p of r.pages ?? []) {
      if (p.status === "ok") s.pages_fetched_ok++;
      if (p.untrusted_reason) inc(s.pages_by_untrusted_reason, p.untrusted_reason);
    }
    const forms = r.forms ?? [];
    const own = forms.filter((f) => f.same_site);
    s.forms_total += forms.length;
    s.forms_on_own_site += own.length;
    for (const f of forms) inc(s.forms_by_skip_reason, f.skip_reason ?? "ingen");
    for (const f of own) for (const k of FIELD_COUNT_KEYS) if (f[k]) s.field_counts[k]++;
    if (own.length > 0) {
      s.with_form_on_own_site++;
      if (own.some((f) => f.captcha)) s.producers_with_captcha_form++;
      const usable = own.some((f) => f.skip_reason === null);
      if (usable) s.producers_with_usable_form++;
      inc(s.producers_by_skip_reason, usable ? "ingen" : own[0]!.skip_reason ?? "ingen");
    } else if (READ_OUTCOMES.has(r.outcome)) {
      s.without_form_on_own_site++;
    }
  }
  return s;
}

// ── Message length (the text the lane would send) ───────────────────────────

/**
 * Per-run factory: the length of the RFB first-contact text for a producer
 * (renderRfbOutreachEmail — the single source the lane must use), with CRLF
 * line breaks counted as two. null when it cannot be rendered (no canonical
 * profile URL, count too small); the detector then gets 0 and never reports
 * melding_for_lang. Loaded lazily: the marketing module is large.
 */
function defaultMessageLengthFactory(db: Database.Database): (c: SurveyCandidate) => number | null {
  let count: number | null = null;
  try {
    const daily = require("./rfb-marketing-daily") as typeof import("./rfb-marketing-daily");
    count = daily.countRfbProducersForSocialProof(db);
  } catch {
    count = null;
  }
  return (c) => {
    if (count === null) return null;
    try {
      const daily = require("./rfb-marketing-daily") as typeof import("./rfb-marketing-daily");
      const tpl = require("./rfb-outreach-template") as typeof import("./rfb-outreach-template");
      const profile = daily.resolveRfbCanonicalProfileUrl(c.agent_id);
      if (!profile.ok) return null;
      const text = tpl.renderRfbOutreachEmail({ agentId: c.agent_id, producerName: c.agent_name, profileUrl: profile.url, producerCountTotal: count }).text;
      return text.replace(/\r?\n/g, "\r\n").length;
    } catch {
      return null;
    }
  };
}

// ── Runs (background job) ───────────────────────────────────────────────────

export interface SurveyRunDeps extends SiteSurveyDeps {
  hostIntervalMs?: number;
  concurrency?: number;
  messageLengthFor?: (c: SurveyCandidate) => number | null;
  /** The switch, read before each producer (default contactFormSurveyEnabled()). */
  isEnabled?: () => boolean;
}

/** Run status when the switch was turned off during the run (the rest of the candidates were not checked). */
export const SURVEY_RUN_STATUS_STOPPED = "stopped";
const SURVEY_STOPPED_REASON = `switch_off: ${CONTACT_FORM_SURVEY_SWITCH_ENV} ble slått av under kjøringen; resten av kandidatene ble ikke sjekket`;

const jobs = new Map<string, Promise<void>>();
let testDeps: SurveyRunDeps | null = null;

export function activeSurveyRunId(): string | null {
  for (const id of jobs.keys()) return id;
  return null;
}

export function __setSurveyDepsForTesting(d: SurveyRunDeps | null): void {
  testDeps = d;
}

export function __awaitSurveyRunForTesting(runId: string): Promise<void> {
  return jobs.get(runId) ?? Promise.resolve();
}

export interface StartedSurvey {
  run_id: string;
  candidates_total: number;
}

/** Insert the run row, select the candidates and start the job in the background. Call only with the switch on. */
export function startContactFormSurvey(params: SurveySelectParams, deps: SurveyRunDeps = testDeps ?? {}): StartedSurvey {
  const db = getDb();
  const candidates = selectSurveyCandidates(params, db);
  const runId = `cfs-${new Date().toISOString().replace(/[-:]/g, "").slice(0, 15)}-${randomUUID().slice(0, 8)}`;
  db.prepare(
    `INSERT INTO contact_form_survey_runs (id, status, params_json, candidates_total) VALUES (?, 'running', ?, ?)`,
  ).run(
    runId,
    JSON.stringify({
      agentIds: params.agentIds ?? null,
      limit: clampSurveyLimit(params.limit ?? (params.agentIds?.length || undefined)),
      recheck: !!params.recheck,
    }),
    candidates.length,
  );
  const job = runSurveyJob(runId, candidates, deps).finally(() => jobs.delete(runId));
  jobs.set(runId, job);
  console.log(JSON.stringify({ event: "contact_form_survey_started", run_id: runId, candidates: candidates.length }));
  return { run_id: runId, candidates_total: candidates.length };
}

async function runSurveyJob(runId: string, candidates: SurveyCandidate[], deps: SurveyRunDeps): Promise<void> {
  const db = getDb();
  const pacer = deps.pacer ?? new HostPacer(deps.hostIntervalMs ?? CONTACT_FORM_SURVEY_HOST_INTERVAL_MS, deps.now, deps.sleep);
  const messageLengthFor = deps.messageLengthFor ?? defaultMessageLengthFactory(db);
  const insert = db.prepare(
    `INSERT OR IGNORE INTO contact_form_survey_results
       (run_id, agent_id, agent_name, website, outcome, own_host, pages_fetched, forms_found, own_site_forms,
        captcha, usable, duration_ms, result_json)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const progress = db.prepare(`UPDATE contact_form_survey_runs SET candidates_done = candidates_done + 1 WHERE id = ?`);
  const isEnabled = deps.isEnabled ?? (() => contactFormSurveyEnabled());
  let stopped = false;
  try {
    let next = 0;
    const worker = async () => {
      while (next < candidates.length) {
        // Switch read before each producer: off mid-run → stop, nothing more fetched.
        if (stopped || !isEnabled()) {
          stopped = true;
          return;
        }
        const c = candidates[next++]!;
        let res: SiteSurveyResult;
        try {
          res = await surveyProducerSite(c.website, messageLengthFor(c), { ...deps, pacer });
        } catch (err) {
          res = {
            outcome: "fetch_failed:unexpected",
            own_host: null,
            pages: [],
            forms: [],
            message_length: null,
            duration_ms: 0,
          };
          console.error(JSON.stringify({ event: "contact_form_survey_site_error", run_id: runId, agent_id: c.agent_id, error: redactEmails(String((err as Error)?.message ?? err)).slice(0, 200) }));
        }
        const safe = redactEmailsDeep(res);
        const own = safe.forms.filter((f) => f.same_site);
        insert.run(
          runId,
          c.agent_id,
          redactEmails(c.agent_name),
          redactEmails(c.website),
          safe.outcome,
          safe.own_host,
          safe.pages.filter((p) => p.status === "ok").length,
          safe.forms.length,
          own.length,
          own.some((f) => f.captcha) ? 1 : 0,
          own.some((f) => f.skip_reason === null) ? 1 : 0,
          safe.duration_ms,
          JSON.stringify(safe),
        );
        progress.run(runId);
      }
    };
    const n = Math.max(1, Math.min(deps.concurrency ?? CONTACT_FORM_SURVEY_CONCURRENCY, candidates.length || 1));
    await Promise.all(Array.from({ length: n }, worker));
    const summary = summarizeContactFormSurvey(storedRows(db, runId));
    db.prepare(
      `UPDATE contact_form_survey_runs SET status = ?, summary_json = ?, error = ?, finished_at = datetime('now') WHERE id = ?`,
    ).run(stopped ? SURVEY_RUN_STATUS_STOPPED : "completed", JSON.stringify(summary), stopped ? SURVEY_STOPPED_REASON : null, runId);
    console.log(
      JSON.stringify({
        event: stopped ? "contact_form_survey_stopped" : "contact_form_survey_completed",
        run_id: runId,
        checked: summary.candidates_checked,
        with_form_on_own_site: summary.with_form_on_own_site,
      }),
    );
  } catch (err) {
    try {
      db.prepare(`UPDATE contact_form_survey_runs SET status = 'failed', error = ?, finished_at = datetime('now') WHERE id = ?`).run(
        redactEmails(String((err as Error)?.message ?? err)).slice(0, 300),
        runId,
      );
    } catch {
      /* DB gone (a test closed it) — nothing left to record into */
    }
  }
}

function storedRows(db: Database.Database, runId?: string): SurveyResultRow[] {
  const sql = runId
    ? `SELECT run_id, agent_id, agent_name, website, result_json FROM contact_form_survey_results WHERE run_id = ? ORDER BY agent_id`
    : `SELECT run_id, agent_id, agent_name, website, result_json FROM contact_form_survey_results ORDER BY created_at, run_id`;
  const rows = (runId ? db.prepare(sql).all(runId) : db.prepare(sql).all()) as Array<{
    agent_id: string;
    agent_name: string | null;
    website: string | null;
    result_json: string;
  }>;
  return rows.map((r) => ({
    agent_id: r.agent_id,
    agent_name: r.agent_name ?? "",
    website: r.website ?? "",
    result: JSON.parse(r.result_json || "{}") as SiteSurveyResult,
  }));
}

function rowView(r: SurveyResultRow) {
  return redactEmailsDeep({
    agent_id: r.agent_id,
    agent_name: r.agent_name,
    website: r.website,
    outcome: r.result.outcome,
    own_host: r.result.own_host,
    message_length: r.result.message_length,
    duration_ms: r.result.duration_ms,
    pages: r.result.pages ?? [],
    forms: r.result.forms ?? [],
  });
}

function markInterrupted(db: Database.Database, run: Record<string, any>): string {
  if (run.status === "running" && !jobs.has(run.id)) {
    db.prepare(
      `UPDATE contact_form_survey_runs SET status = 'interrupted', finished_at = datetime('now') WHERE id = ? AND status = 'running'`,
    ).run(run.id);
    return "interrupted";
  }
  return String(run.status);
}

// ── Reads ───────────────────────────────────────────────────────────────────

/** One run: its summary and per-producer rows (no e-mail address anywhere). */
export function getSurveyRun(runId: string) {
  const db = getDb();
  const run = db.prepare(`SELECT * FROM contact_form_survey_runs WHERE id = ?`).get(runId) as Record<string, any> | undefined;
  if (!run) return null;
  const status = markInterrupted(db, run);
  const rows = storedRows(db, runId);
  return {
    run_id: run.id,
    status,
    params: JSON.parse(run.params_json || "{}"),
    candidates_total: run.candidates_total,
    candidates_done: run.candidates_done,
    created_at: run.created_at,
    finished_at: run.finished_at,
    error: run.error,
    summary: run.summary_json ? JSON.parse(run.summary_json) : summarizeContactFormSurvey(rows),
    results: rows.map(rowView),
  };
}

/**
 * The survey so far, across runs: the newest result per producer, its
 * summary (the AC2 count), the pool size now and how much of it is mapped,
 * and the recent runs. `includeRows` adds the per-producer rows.
 */
export function getSurveyOverview(opts: { includeRows?: boolean } = {}) {
  const db = getDb();
  const latest = new Map<string, SurveyResultRow>();
  for (const r of storedRows(db)) latest.set(r.agent_id, r);
  const pool = selectSurveyPool(db);
  const poolIds = new Set(pool.map((p) => p.agent_id));
  const rows = [...latest.values()].sort((a, b) => a.agent_id.localeCompare(b.agent_id));
  const runs = (
    db
      .prepare(
        `SELECT id, status, candidates_total, candidates_done, created_at, finished_at
           FROM contact_form_survey_runs ORDER BY created_at DESC, id DESC LIMIT 20`,
      )
      .all() as Array<Record<string, any>>
  ).map((run) => ({
    run_id: run.id,
    status: markInterrupted(db, run),
    candidates_total: run.candidates_total,
    candidates_done: run.candidates_done,
    created_at: run.created_at,
    finished_at: run.finished_at,
  }));
  return {
    pool: {
      candidates_now: pool.length,
      mapped: rows.filter((r) => poolIds.has(r.agent_id)).length,
      unmapped: pool.filter((p) => !latest.has(p.agent_id)).length,
    },
    summary: summarizeContactFormSurvey(rows),
    runs,
    ...(opts.includeRows ? { results: rows.map(rowView) } : {}),
  };
}
