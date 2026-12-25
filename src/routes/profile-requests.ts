/**
 * «Produsentløftet» P4-2 / P4-3 / P4-4 (A2A dev-request 2026-12-15-
 * produsentloftet-p4-sjekk-og-lavere-terskel-inn): the pages of «Vi lager
 * profilen for deg» (T11) and «Tips oss om en produsent» (T12) on both sites,
 * and the admin routes of the queue (services/profile-requests.ts).
 *
 * Switches: RFB_PROFILE_REQUESTS_ENABLED / OPPLEVAGENT_PROFILE_REQUESTS_ENABLED
 * (services/veier-inn-flags.ts). Off = the pages do not exist (the request
 * falls through to the site's own 404).
 *
 *   Rett fra Bonden   GET/POST /lag-profilen   GET/POST /tips-oss  (also /en/tips-oss)
 *   Opplevagent       GET/POST /for-tilbydere/lag-profilen   GET/POST /for-tilbydere/tips
 *   Admin             GET  /admin/profile-requests              the queue (X-Admin-Key)
 *                     GET  /admin/profile-requests/stats        per week (AK7)
 *                     POST /admin/profile-requests/:id/close    close a row, optionally with the reply
 *
 * The forms are plain HTML forms (no script needed to send). The protection
 * is the contact form's and the registration's: a rate limit of their own
 * (profileRequestLimiter, ten submissions an hour per address; stricter than
 * the general limiter, which is not mounted here), the one same-origin check (middleware/
 * same-origin-write.ts), the honeypot field, field limits, the junk-text
 * checks of the registration, the blocklist for the submitter's address, and
 * Turnstile (routes/contact.ts verifyTurnstile). A tip stores a name and a
 * place and nothing about the sender.
 *
 * Nothing here creates or publishes a profile. Closing a row with
 * `notify: true` sends the submitter ONE e-mail with a link to a profile, and
 * on Rett fra Bonden only when that profile is public already.
 */
import express, { Router, Request, Response, NextFunction } from "express";
import { getDb } from "../database/init";
import { checkSameOriginWrite, writeGuardRefusedBody, WRITE_GUARD_CONTACT_OPPLEVAGENT, WRITE_GUARD_CONTACT_RFB, WRITE_GUARD_REFUSED_TITLE } from "../middleware/same-origin-write";
import { profileRequestLimiter } from "../middleware/security";
import { CONTACT_FORM_HONEYPOT_FIELD } from "../services/contact-form-only";
import { crmFromHeader, resolveCrmIdentity } from "../services/crm-platform-identity";
import { emailService } from "../services/email-service";
import { marketplaceRegistry } from "../services/marketplace-registry";
import {
  closeProfileRequest, getProfileRequest, listProfileRequests, parseProfileRequestForm, profileRequestsEnabled, submitProfileRequest,
  PROFILE_REQUEST_DUE_BUSINESS_DAYS, PROFILE_REQUEST_LIMITS, PROFILE_REQUEST_OUTCOMES,
  type ProfileRequestField, type ProfileRequestKind, type ProfileRequestOutcome, type ProfileRequestPlatform,
} from "../services/profile-requests";
import { PROFILE_REQUEST_PATHS, requestFormText, requestReplyMail, type RequestLang } from "../services/profile-request-texts";
import { plainTextToEmailHtml } from "../utils/plain-text-to-html";
import { slugify } from "../utils/slug";
import { verifyTurnstile } from "./contact";

/** Wraps the page's main HTML in the site's own shell. */
export type RequestPageRenderer = (o: { title: string; main: string; css: string; lang: RequestLang; path: string }) => string;

/** The Turnstile site key the three contact pages use. */
const TURNSTILE_SITE_KEY = "0x4AAAAAADr56qDaUM0XWoTF";

export const PROFILE_REQUEST_CSS = `
  .pr-wrap{max-width:560px;margin:0 auto;padding:40px 20px 64px}
  .pr-wrap h1{font-size:1.6rem;line-height:1.25;margin:0 0 12px}
  .pr-lede{margin:0 0 24px;line-height:1.6}
  .pr-field{margin-bottom:18px}
  .pr-field label{display:block;font-weight:600;margin-bottom:6px}
  .pr-field input{width:100%;box-sizing:border-box;padding:10px 12px;font-size:1rem;border:1px solid #9ca3af;border-radius:8px;background:#fff;color:#111827}
  .pr-field .pr-err{color:#991b1b;font-size:.9rem;margin-top:4px}
  .pr-hp{position:absolute;left:-9999px;width:1px;height:1px;overflow:hidden}
  .pr-btn{display:inline-flex;align-items:center;justify-content:center;min-height:44px;padding:10px 24px;font-size:1rem;font-weight:700;border:none;border-radius:8px;cursor:pointer;background:#15803d;color:#fff}
  .pr-alert{border:1px solid #d1d5db;border-left:4px solid #b91c1c;border-radius:0 8px 8px 0;padding:12px 16px;margin:0 0 20px;background:#fff}
  .pr-back{margin-top:28px}
`;

function esc(s: unknown): string {
  return String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

function fieldHtml(o: { name: ProfileRequestField; label: string; value: string; error?: string; type?: string; maxlength: number; autocomplete?: string }): string {
  const id = `pr-${o.name}`;
  return `<div class="pr-field">
      <label for="${id}">${esc(o.label)}</label>
      <input id="${id}" name="${o.name}" type="${o.type || "text"}" value="${esc(o.value)}" maxlength="${o.maxlength}" required${o.autocomplete ? ` autocomplete="${o.autocomplete}"` : ""}${o.error ? ` aria-invalid="true" aria-describedby="${id}-err"` : ""}>
      ${o.error ? `<div class="pr-err" id="${id}-err">${esc(o.error)}</div>` : ""}
    </div>`;
}

/** The form page's main HTML. `values` come back from a refused submission. */
export function profileRequestFormHtml(
  platform: ProfileRequestPlatform,
  kind: ProfileRequestKind,
  lang: RequestLang,
  values: Partial<Record<ProfileRequestField, string>> = {},
  errors: Partial<Record<ProfileRequestField, string>> = {},
  alert = "",
): string {
  const t = requestFormText(platform, kind, lang);
  const action = (lang === "en" ? "/en" : "") + PROFILE_REQUEST_PATHS[platform][kind];
  const v = (k: ProfileRequestField) => values[k] ?? "";
  return `<div class="pr-wrap" data-profile-request="${kind}">
    <h1>${esc(t.title)}</h1>
    <p class="pr-lede">${esc(t.lede)}</p>
    ${alert ? `<div class="pr-alert" role="alert">${esc(alert)}</div>` : ""}
    <form method="post" action="${action}" novalidate>
      <div class="pr-hp" aria-hidden="true">
        <label for="pr-hp">${lang === "en" ? "Leave this field empty" : "La dette feltet stå tomt"}</label>
        <input id="pr-hp" type="text" name="${CONTACT_FORM_HONEYPOT_FIELD}" value="" tabindex="-1" autocomplete="off">
      </div>
      ${fieldHtml({ name: "name", label: t.labels.name, value: v("name"), error: errors.name, maxlength: PROFILE_REQUEST_LIMITS.name, autocomplete: "off" })}
      ${fieldHtml({ name: "place", label: t.labels.place, value: v("place"), error: errors.place, maxlength: PROFILE_REQUEST_LIMITS.place, autocomplete: "off" })}
      ${kind === "lag_profil" ? fieldHtml({ name: "link_or_phone", label: t.labels.link_or_phone || "", value: v("link_or_phone"), error: errors.link_or_phone, maxlength: PROFILE_REQUEST_LIMITS.linkOrPhone, autocomplete: "off" }) : ""}
      ${kind === "lag_profil" ? fieldHtml({ name: "email", label: t.labels.email || "", value: v("email"), error: errors.email, type: "email", maxlength: PROFILE_REQUEST_LIMITS.email, autocomplete: "email" }) : ""}
      <div class="cf-turnstile" data-sitekey="${TURNSTILE_SITE_KEY}" data-theme="light" style="margin-bottom:20px"></div>
      <script src="https://challenges.cloudflare.com/turnstile/v0/api.js" async defer></script>
      <button type="submit" class="pr-btn">${esc(t.submit)}</button>
    </form>
    <p class="pr-back"><a href="${esc(t.back.href)}">${esc(t.back.label)}</a></p>
  </div>`;
}

export function profileRequestThanksHtml(platform: ProfileRequestPlatform, kind: ProfileRequestKind, lang: RequestLang): string {
  const t = requestFormText(platform, kind, lang);
  return `<div class="pr-wrap" data-profile-request="${kind}-sendt">
    <h1>${esc(t.thanksTitle)}</h1>
    <p class="pr-lede">${esc(t.thanksBody)}</p>
    <p class="pr-back"><a href="${esc(t.back.href)}">${esc(t.back.label)}</a></p>
  </div>`;
}

function send(res: Response, status: number, html: string): void {
  res.status(status);
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.setHeader("X-Robots-Tag", "noindex, nofollow");
  res.setHeader("Cache-Control", "no-store");
  res.send(html);
}

/**
 * The two forms of one site. `render` is the site's shell (injected, so this
 * file imports neither seo.ts nor experiences-seo.ts).
 */
export function createProfileRequestsRouter(platform: ProfileRequestPlatform, render: RequestPageRenderer): Router {
  const router = Router();
  const flagGate = (_req: Request, _res: Response, next: NextFunction) => (profileRequestsEnabled(platform) ? next() : next("route"));
  const langOf = (req: Request, kind: ProfileRequestKind): RequestLang =>
    platform === "rfb" && kind === "tips" && (req as any).lang === "en" ? "en" : "no";

  for (const kind of ["lag_profil", "tips"] as const) {
    const path = PROFILE_REQUEST_PATHS[platform][kind];
    const page = (lang: RequestLang, main: string) => render({ title: requestFormText(platform, kind, lang).title, main, css: PROFILE_REQUEST_CSS, lang, path });

    router.get(path, flagGate, (req: Request, res: Response) => {
      const lang = langOf(req, kind);
      if (req.query.sendt === "1") return send(res, 200, page(lang, profileRequestThanksHtml(platform, kind, lang)));
      // «navn» and «sted» fill the form from the search the visitor came from (shown escaped, stored only when sent).
      const pre = (k: string, max: number) => (typeof req.query[k] === "string" ? String(req.query[k]).replace(/[\u0000-\u001f\u007f]+/g, " ").trim().slice(0, max) : "");
      send(res, 200, page(lang, profileRequestFormHtml(platform, kind, lang, { name: pre("navn", PROFILE_REQUEST_LIMITS.name), place: pre("sted", PROFILE_REQUEST_LIMITS.place) })));
    });

    // The limiter's refusal as a page (the limiter runs before the body is read, so what was written cannot be shown again).
    const limitPage = (req: Request, res: Response, next: NextFunction) => {
      const lang = langOf(req, kind);
      const t = requestFormText(platform, kind, lang);
      res.locals.profileRequestLimitPage = (status: number) => send(res, status, page(lang,
        `<div class="pr-wrap" data-profile-request="${kind}-grense"><h1>${esc(t.title)}</h1><div class="pr-alert" role="alert">${esc(t.limit)}</div><p class="pr-back"><a href="${esc(t.back.href)}">${esc(t.back.label)}</a></p></div>`));
      next();
    };

    router.post(path, flagGate, limitPage, profileRequestLimiter, express.urlencoded({ extended: false, limit: "8kb" }), async (req: Request, res: Response) => {
      const lang = langOf(req, kind);
      const t = requestFormText(platform, kind, lang);
      const done = () => res.redirect(303, `${(lang === "en" ? "/en" : "") + path}?sendt=1`);
      try {
        if (checkSameOriginWrite(req, path).refused) {
          return send(res, 403, render({
            title: WRITE_GUARD_REFUSED_TITLE,
            main: `<div class="pr-wrap">${writeGuardRefusedBody({ contact: platform === "rfb" ? WRITE_GUARD_CONTACT_RFB : WRITE_GUARD_CONTACT_OPPLEVAGENT, backHref: (lang === "en" ? "/en" : "") + path, backLabel: lang === "en" ? "Back to the form" : "Tilbake til skjemaet" })}</div>`,
            css: PROFILE_REQUEST_CSS, lang, path,
          }));
        }
        const body = (req.body || {}) as Record<string, unknown>;
        // A filled honeypot is a bot: it gets the same answer as a person and nothing is stored.
        if (typeof body[CONTACT_FORM_HONEYPOT_FIELD] === "string" && String(body[CONTACT_FORM_HONEYPOT_FIELD]).trim() !== "") return done();
        const parsed = parseProfileRequestForm(kind, body, lang);
        if (!parsed.ok) return send(res, 422, page(lang, profileRequestFormHtml(platform, kind, lang, parsed.values, parsed.errors)));
        const values = { name: parsed.input.name, place: parsed.input.place, link_or_phone: parsed.input.linkOrPhone ?? "", email: parsed.input.email ?? "" };
        if (!(await verifyTurnstile(typeof body["cf-turnstile-response"] === "string" ? String(body["cf-turnstile-response"]) : ""))) {
          return send(res, 403, page(lang, profileRequestFormHtml(platform, kind, lang, values, {}, t.captcha)));
        }
        const result = submitProfileRequest(getDb(), platform, kind, parsed.input);
        if (result.status === "queue_full") return send(res, 503, page(lang, profileRequestFormHtml(platform, kind, lang, values, {}, t.full)));
        // stored, duplicate and blocked answer alike.
        return done();
      } catch (err) {
        console.error(`[profile-requests] ${platform}/${kind} failed:`, (err as any)?.message || err);
        return send(res, 500, page(lang, profileRequestFormHtml(platform, kind, lang, {}, {}, lang === "en" ? "Something went wrong. Please try again." : "Noe gikk galt. Prøv igjen.")));
      }
    });
  }
  return router;
}

// ─── Admin ──────────────────────────────────────────────────────────────────

function requireAdmin(req: Request, res: Response): boolean {
  const expected = process.env.ADMIN_KEY || process.env.ANALYTICS_ADMIN_KEY || "";
  if (!expected) { res.status(503).json({ success: false, error: "admin key not configured" }); return false; }
  if (req.headers["x-admin-key"] !== expected) { res.status(403).json({ success: false, error: "forbidden" }); return false; }
  return true;
}

const RFB_BASE = () => (process.env.BASE_URL || "https://rettfrabonden.com").replace(/\/$/, "");
const OA_BASE = () => (process.env.OPPLEVAGENT_BASE_URL || "https://opplevagent.no").replace(/\/$/, "");

/**
 * Whether a path on Opplevagent is a profile page that is public today. Read
 * with the same lookups the three pages themselves use, so a page that
 * answers 404 to a visitor is «not_public» here. The store is required when
 * asked for: this file is also loaded where only Rett fra Bonden runs.
 */
export function opplevagentPublicPage(p: string): "public" | "not_public" | "not_a_profile_page" {
  const m = /^\/(opplevelse|tilbyder|kategori\/gardssalg\/produsent)\/([a-z0-9_-]{1,160})$/.exec(p);
  if (!m) return "not_a_profile_page";
  try {
    const store = require("../services/experience-store") as typeof import("../services/experience-store");
    const hit = m[1] === "opplevelse" ? store.getPublishedExperienceBySlug(m[2])
      : m[1] === "tilbyder" ? store.getPublishedProviderBySlug(m[2])
      : store.getGardssalgProviderBySlug(m[2]);
    return hit ? "public" : "not_public";
  } catch {
    return "not_public";
  }
}

export const adminProfileRequestsRouter = Router();

adminProfileRequestsRouter.get("/", (req: Request, res: Response) => {
  if (!requireAdmin(req, res)) return;
  const platform = req.query.platform === "rfb" || req.query.platform === "opplevagent" ? (req.query.platform as ProfileRequestPlatform) : undefined;
  const status = req.query.status === "closed" ? "closed" : "open";
  const rows = listProfileRequests(getDb(), { platform, status, limit: Number(req.query.limit) || undefined });
  res.setHeader("Cache-Control", "no-store");
  res.json({
    success: true,
    status,
    due_business_days: PROFILE_REQUEST_DUE_BUSINESS_DAYS,
    count: rows.length,
    overdue: rows.filter((r) => r.overdue).length,
    requests: rows,
  });
});

/** Per ISO week (Monday, UTC): checks on /selger, claims started from the check, and requests and tips received. */
adminProfileRequestsRouter.get("/stats", (req: Request, res: Response) => {
  if (!requireAdmin(req, res)) return;
  const db = getDb();
  const weeks = Math.min(Math.max(1, Math.floor(Number(req.query.weeks) || 8)), 52);
  const monday = (d: Date) => { const x = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate())); x.setUTCDate(x.getUTCDate() - ((x.getUTCDay() + 6) % 7)); return x; };
  const first = monday(new Date());
  first.setUTCDate(first.getUTCDate() - 7 * (weeks - 1));
  const from = first.toISOString().slice(0, 10);
  const out = new Map<string, { week_start: string; checks: number; claims_from_check: number; requests: number; tips: number }>();
  for (let i = 0; i < weeks; i++) {
    const d = new Date(first); d.setUTCDate(d.getUTCDate() + 7 * i);
    const k = d.toISOString().slice(0, 10);
    out.set(k, { week_start: k, checks: 0, claims_from_check: 0, requests: 0, tips: 0 });
  }
  const weekOf = (day: string) => { const d = new Date(`${String(day).slice(0, 10)}T00:00:00Z`); return Number.isNaN(d.getTime()) ? "" : monday(d).toISOString().slice(0, 10); };
  const add = (sql: string, params: unknown[], put: (w: NonNullable<ReturnType<typeof out.get>>, r: any) => void) => {
    try { for (const r of db.prepare(sql).all(...params) as any[]) { const w = out.get(weekOf(r.day)); if (w) put(w, r); } } catch { /* table missing in this database */ }
  };
  add(`SELECT day, checks AS n FROM ai_sjekk_daily WHERE day >= ?`, [from], (w, r) => { w.checks += Number(r.n) || 0; });
  add(`SELECT substr(created_at, 1, 10) AS day, COUNT(*) AS n FROM agent_claims WHERE source = ? AND substr(created_at, 1, 10) >= ? GROUP BY day`, [AI_SJEKK_CLAIM_SOURCE, from], (w, r) => { w.claims_from_check += Number(r.n) || 0; });
  add(`SELECT substr(created_at, 1, 10) AS day, kind, COUNT(*) AS n FROM profile_requests WHERE substr(created_at, 1, 10) >= ? GROUP BY day, kind`, [from], (w, r) => {
    if (r.kind === "tips") w.tips += Number(r.n) || 0; else w.requests += Number(r.n) || 0;
  });
  res.setHeader("Cache-Control", "no-store");
  res.json({ success: true, weeks: [...out.values()] });
});

/** agent_claims.source of a claim started from the check on /selger (the page sends it). */
export const AI_SJEKK_CLAIM_SOURCE = "ai_sjekk";

/**
 * Closes one open row, with the reply to the submitter when `notify` is true.
 * Input: { outcome, agentId? (Rett fra Bonden) | profilePath? (Opplevagent), note?, notify? }.
 * With notify, profilePath must be /opplevelse/<slug>, /tilbyder/<slug> or
 * /kategori/gardssalg/produsent/<slug> and the page must be public today.
 * Used by the admin route below and by the test environment's queue page.
 */
export async function closeProfileRequestAction(id: string, input: unknown): Promise<{ status: number; body: Record<string, unknown> }> {
  const db = getDb();
  const row = getProfileRequest(db, String(id || ""));
  if (!row) return { status: 404, body: { success: false, error: "not_found" } };
  if (row.status !== "open") return { status: 409, body: { success: false, error: "already_closed" } };
  const b = (input || {}) as Record<string, unknown>;
  const outcome = b.outcome as ProfileRequestOutcome;
  if (!PROFILE_REQUEST_OUTCOMES.includes(outcome)) return { status: 400, body: { success: false, error: "outcome", allowed: PROFILE_REQUEST_OUTCOMES } };
  const note = typeof b.note === "string" ? b.note : null;
  const notify = b.notify === true;

  // The profile the row led to: an agent id on Rett fra Bonden, a path on Opplevagent.
  let profileRef: string | null = null;
  let profileUrl = "";
  let takeOverUrl = "";
  if (row.platform === "rfb" && typeof b.agentId === "string" && b.agentId.trim()) {
    const agentId = b.agentId.trim();
    const agent = marketplaceRegistry.getAgent(agentId);
    if (!agent) return { status: 400, body: { success: false, error: "unknown_agent" } };
    profileRef = agentId;
    // The reply links only to a profile that is public today. The queue never makes one public.
    if (notify && marketplaceRegistry.isQuarantinedFromPublicView(agentId)) return { status: 409, body: { success: false, error: "profile_not_public" } };
    profileUrl = `${RFB_BASE()}/produsent/${slugify(agent.name || "")}`;
    takeOverUrl = `${RFB_BASE()}/selger?agent=${encodeURIComponent(agentId)}`;
  } else if (row.platform === "opplevagent" && typeof b.profilePath === "string" && b.profilePath.trim()) {
    const p = b.profilePath.trim();
    if (!/^\/[a-z0-9/_-]{1,200}$/.test(p) || p.includes("//")) return { status: 400, body: { success: false, error: "profile_path" } };
    // The reply links only to a page that is public today, as on Rett fra Bonden: an experience, a provider or a farm-sale producer.
    if (notify) {
      const shown = opplevagentPublicPage(p);
      if (shown === "not_a_profile_page") return { status: 400, body: { success: false, error: "profile_path_not_a_profile_page" } };
      if (shown === "not_public") return { status: 409, body: { success: false, error: "profile_not_public" } };
    }
    profileRef = p;
    profileUrl = `${OA_BASE()}${p}`;
    takeOverUrl = `${OA_BASE()}/for-tilbydere`;
  }

  let emailed = false;
  if (notify) {
    if (row.kind !== "lag_profil" || !row.reply_email) return { status: 400, body: { success: false, error: "no_reply_address" } };
    if (outcome !== "profile_ready" && outcome !== "already_listed") return { status: 400, body: { success: false, error: "notify_needs_a_profile_outcome" } };
    if (!profileRef) return { status: 400, body: { success: false, error: row.platform === "rfb" ? "agentId_required" : "profilePath_required" } };
    const vertical = row.platform === "rfb" ? "rfb" : "experiences";
    const mail = requestReplyMail(row.platform, { name: row.name, profileUrl, takeOverUrl });
    const sent = await emailService.sendRaw({
      to: row.reply_email,
      subject: mail.subject,
      textContent: mail.text,
      htmlContent: plainTextToEmailHtml(mail.text),
      from: crmFromHeader(vertical),
      replyTo: resolveCrmIdentity(vertical).replyTo,
      // The submitter's address is deleted from the row when it is closed; it is not kept in the program log either.
      redactRecipientInLogs: true,
    });
    // Not sent: the row stays open with its address, so the reply can be tried again.
    // An e-mail service without a transport only logs the mail (messageId "DRY_RUN"); that is not a send either.
    if (!sent.success || sent.messageId === "DRY_RUN") {
      return { status: 502, body: { success: false, error: "send_failed", detail: sent.success ? "no_transport" : sent.error || null } };
    }
    emailed = true;
  }
  if (!closeProfileRequest(db, row.id, { outcome, profileRef, note })) return { status: 409, body: { success: false, error: "already_closed" } };
  return { status: 200, body: { success: true, id: row.id, outcome, emailed, reply_address_deleted: true } };
}

adminProfileRequestsRouter.post("/:id/close", express.json({ limit: "8kb" }), async (req: Request, res: Response) => {
  if (!requireAdmin(req, res)) return;
  try {
    const r = await closeProfileRequestAction(String(req.params.id || ""), req.body);
    res.status(r.status).json(r.body);
  } catch (err) {
    console.error("[profile-requests] close failed:", (err as any)?.message || err);
    res.status(500).json({ success: false, error: "internal" });
  }
});
