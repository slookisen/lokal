/**
 * contact-tracking.ts — Contact-click intent tracking
 * (dev-request 2026-07-03-agent-profile-conversations-stats, slice 1:
 *  work items 1+2 only — table + endpoints. NOT wired into any frontend
 *  yet, and does not remove/replace "Siste samtaler" — that's a later slice.)
 *
 * Exposes two independent routers:
 *
 *   trackRouter (default export)    → mount at "/api/track"
 *     POST /api/track/contact-click — beacon for mailto:/tel: clicks (and
 *     any other client-side "contact intent" the frontend wants to log).
 *     Body: { agentId, kind }. Always cheap/inert to the caller: malformed
 *     input gets 400/404, everything else 204. No PII beyond what the
 *     analytics_* tables already store (hashed IP + UA-derived flags —
 *     see analyticsService.getOrCreateSessionId / parseUserAgent).
 *
 *   redirectRouter (named export)   → mount at "/ut"
 *     GET /ut/:agentId/:kind — counting 302 redirect for website/social
 *     links, so profile pages can point contact-worthy links through a
 *     trackable URL without any client-side JS.
 *
 * ─── Open-redirect guard (read before touching redirectRouter) ──────────
 * :kind is a closed selector — "website" or "external:<type>" — checked
 * against a fixed regex BEFORE it ever touches a lookup. It is never
 * parsed as, decoded into, or concatenated with a URL. The actual redirect
 * target comes exclusively from `knowledgeService.getPublicKnowledge(agentId)`
 * (agent_knowledge.website / .externalLinks[].url), i.e. data this agent's
 * owner/enrichment pipeline already stored server-side. No query
 * parameter, header, or request body is ever consulted for the target.
 * If the agent doesn't exist, or has no URL stored under the requested
 * kind, this 404s — it never falls back to "redirect somewhere anyway".
 * A resolved URL is additionally required to parse as an absolute
 * http(s) URL (defense in depth against a corrupted/malformed stored
 * value) before res.redirect() ever sees it.
 */

import { Router, Request, Response } from "express";
import { getDb } from "../database/init";
import { knowledgeService, type ExternalLink } from "../services/knowledge-service";
import { analyticsService, parseUserAgent } from "../services/analytics-service";
import { addUtmParams } from "../utils/url-utm";
import { extractUtmFromUrl } from "../utils/utm-capture";
import { classifyContactAiSource, readContactAttribution } from "../services/contact-ai-attribution";
import { webshopLinkActiveFor, webshopProductLink } from "../services/webshop-link";
import { slugify } from "../utils/slug";

const PROFILE_BASE_URL = process.env.BASE_URL || "https://rettfrabonden.com";

// ─── Shared validation ───────────────────────────────────────────
// agentId is our own generated id (see routes/marketplace.ts registration) —
// always [A-Za-z0-9_-], bounded length. Reject anything else outright,
// before it ever reaches a SQL prepare().
const AGENT_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

// "external:<type>" — <type> mirrors agent_knowledge.external_links[].type
// (e.g. "facebook", "instagram", "schedule"). Bounded + alnum/dash/underscore
// only, so this can never smuggle a URL, path, or anything decode-able.
const EXTERNAL_KIND_RE = /^external:[a-z0-9_-]{1,40}$/i;

// Kinds valid for the POST beacon (intent-only, no URL resolution needed).
const POST_SIMPLE_KINDS = new Set(["email", "phone", "website"]);

function isValidPostKind(kind: string): boolean {
  return POST_SIMPLE_KINDS.has(kind) || EXTERNAL_KIND_RE.test(kind);
}

// Kinds valid for the GET redirect — only things that actually resolve to
// a stored URL. ("email"/"phone" are intentionally NOT accepted here —
// mailto:/tel: links aren't redirected server-side, only beaconed via POST.)
function isValidRedirectKind(kind: string): boolean {
  return kind === "website" || EXTERNAL_KIND_RE.test(kind);
}

function agentExists(agentId: string): boolean {
  const db = getDb();
  const row = db
    .prepare("SELECT 1 FROM agents WHERE id = ? AND (is_active IS NULL OR is_active = 1)")
    .get(agentId);
  return !!row;
}

/**
 * Resolve a GET /ut redirect target STRICTLY from the agent's own stored
 * agent_knowledge — never from anything caller-supplied. Returns null if
 * there's nothing to redirect to (agent has no such link, or the stored
 * value doesn't parse as an absolute http(s) URL).
 */
function resolveRedirectUrl(agentId: string, kind: string): string | null {
  const knowledge = knowledgeService.getPublicKnowledge(agentId);
  if (!knowledge) return null;

  let candidate: string | undefined;
  if (kind === "website") {
    candidate = knowledge.website;
  } else {
    const m = EXTERNAL_KIND_RE.exec(kind);
    if (!m) return null;
    const type = kind.slice("external:".length).toLowerCase();
    // Integration test 2026-10-17 (I-G): external_links is DB JSON. Stored
    // as text, or with a null entry or a type that is not text, `.find` /
    // `.toLowerCase` threw and this answered 500 instead of 404.
    const links: unknown[] = Array.isArray(knowledge.externalLinks) ? knowledge.externalLinks : [];
    const link = links.find((l): l is ExternalLink =>
      !!l && typeof (l as ExternalLink).type === "string" && (l as ExternalLink).type.toLowerCase() === type,
    );
    candidate = typeof link?.url === "string" ? link.url : undefined;
  }

  if (!candidate) return null;

  // Defense in depth: only ever hand res.redirect() an absolute http(s)
  // URL. This data is server-stored (not client input) but a malformed or
  // legacy row (e.g. "javascript:...", a bare domain, empty string) must
  // never reach res.redirect() unchecked.
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
  } catch {
    return null;
  }

  // Slice 2 (2026-07-06, work item 3): the producer profile page used to
  // link straight to agent_knowledge.website with addUtmParams() applied
  // (see seo.ts) so producers could see "sent by rettfrabonden.com" in
  // their own analytics. Now that the profile routes that same link
  // through here instead of linking directly, re-apply the exact same
  // default UTM tags at the redirect boundary so that behavior isn't lost.
  // Only the dedicated "website" kind gets this — external:<type> social
  // links were never UTM-tagged before this change either (see linksHtml
  // in seo.ts), so we don't start doing it for those here.
  if (kind === "website") {
    return addUtmParams(candidate);
  }
  return candidate;
}

/** True iff the Referer's host is this request's own host (same-origin beacon). */
function isOwnReferer(referer: string | undefined, host: string | undefined): boolean {
  if (!referer || !host) return false;
  try {
    return new URL(referer).hostname.toLowerCase() === host.toLowerCase();
  } catch {
    return false;
  }
}

/**
 * Record one contact_clicks row. Never throws — callers treat tracking as best-effort.
 * `client` is where the page put its remembered landing, first one wins per key (slice 4 of
 * 2026-10-14-klikk-fra-ai-svar-per-profil): the beacon body for POST, the
 * query string for GET /ut/. Only the whitelisted keys are read
 * (readContactAttribution); the AI key is classified here, never taken
 * from the client.
 */
function clickAttribution(req: Request, res: Response, client: unknown[]) {
  const ua = analyticsService.getUserAgent(req);
  const sessionId = analyticsService.getOrCreateSessionId(req, res);
  const isBot = parseUserAgent(ua).isBot ? 1 : 0;
  // B4: utm_source of the visit — the page's remembered landing first
  // (beacon body / /ut/ query), else the same-origin Referer (empty while
  // Referrer-Policy is no-referrer, kept for the day it is not).
  const sent = readContactAttribution(...client);
  const ref = isOwnReferer(req.get("referer"), req.hostname) ? extractUtmFromUrl(req.get("referer")) : null;
  const utmSource = sent.utm.utm_source || ref?.utm_source || null;
  const utmCampaign = sent.utm.utm_campaign || ref?.utm_campaign || null;
  const aiSource = classifyContactAiSource({ utm_source: utmSource, utm_campaign: utmCampaign, aiRef: sent.aiRef });
  return { sessionId, isBot, utmSource, aiSource };
}

function recordClick(req: Request, res: Response, agentId: string, kind: string, client: unknown[]): void {
  try {
    const db = getDb();
    const { sessionId, isBot, utmSource, aiSource } = clickAttribution(req, res, client);
    db.prepare(
      `INSERT INTO contact_clicks (agent_id, kind, session_id, is_bot, utm_source, ai_source) VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(agentId, kind, sessionId, isBot, utmSource, aiSource);
  } catch (err) {
    console.error("[contact-tracking] failed to record click:", err);
  }
}

// ─── POST /api/track/contact-click ───────────────────────────────
const trackRouter = Router();

trackRouter.post("/contact-click", (req: Request, res: Response): void => {
  try {
    const body = (req.body || {}) as Record<string, unknown>;
    const agentId = typeof body.agentId === "string" ? body.agentId.trim() : "";
    const kind = typeof body.kind === "string" ? body.kind.trim() : "";

    if (!agentId || !AGENT_ID_RE.test(agentId) || !kind || !isValidPostKind(kind)) {
      res.status(400).json({ success: false, error: "invalid_request" });
      return;
    }
    if (!agentExists(agentId)) {
      res.status(404).json({ success: false, error: "agent_not_found" });
      return;
    }

    recordClick(req, res, agentId, kind, [body, req.query]);
    res.status(204).end();
  } catch (err) {
    console.error("[contact-tracking] contact-click error:", err);
    // Beacon endpoint — never surface a 500 to a fire-and-forget client call.
    res.status(204).end();
  }
});

export default trackRouter;

// ─── GET /ut/:agentId/:kind ───────────────────────────────────────
export const redirectRouter = Router();

// ─── GET /ut/:agentId/vare/:productId ─────────────────────────────
// «Kjøp i nettbutikken» skive 3 (A2A dev-request 2026-11-21-rfb-kjop-i-
// nettbutikken-for-produsenter-med-egen-butikk, spec §5.2). Three path
// segments, so it never meets /:agentId/:kind (two). Same open-redirect
// guard as above: both ids are closed selectors checked against a fixed
// regex; the target is ONLY products.source_url of that product, read
// server-side, re-checked against the link rule on every click
// (services/webshop-link.ts: flag on, pilot list, the owner's switch on,
// product of this agent, own-domain product page). No query parameter,
// header or body is ever a target. When the rule does not hold (switched
// off, product changed or gone) the click goes to the producer's profile on
// Rett fra Bonden with 302, never a 404, so an old link in a chat still
// leads somewhere; only a sent-on click is stored (webshop_link_clicks, with
// the AI source and the robot flag as contact_clicks). Never indexed.
const PRODUCT_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

redirectRouter.get("/:agentId/vare/:productId", (req: Request, res: Response): void => {
  try {
    const agentId = String(req.params.agentId || "").trim();
    const productId = String(req.params.productId || "").trim();
    res.setHeader("X-Robots-Tag", "noindex, nofollow");
    // Re-checked on every click: a cached 302 would outlive the owner's switch.
    res.setHeader("Cache-Control", "no-store");

    if (!agentId || !AGENT_ID_RE.test(agentId) || !productId || !PRODUCT_ID_RE.test(productId)) {
      res.status(400).json({ success: false, error: "invalid_request" });
      return;
    }
    const db = getDb();
    const agent = db
      .prepare("SELECT name FROM agents WHERE id = ? AND (is_active IS NULL OR is_active = 1)")
      .get(agentId) as { name: string | null } | undefined;
    if (!agent) {
      res.status(404).json({ success: false, error: "not_found" });
      return;
    }

    let target: string | null = null;
    if (webshopLinkActiveFor(agentId, { db })) {
      try {
        const linked = webshopProductLink(db, agentId, productId);
        // Defense in depth: the rule already requires an absolute http(s) URL.
        if (linked && /^https?:\/\//i.test(linked.url)) {
          target = addUtmParams(linked.url, "rettfrabonden", "referral", "webshop_product");
        }
      } catch (err) {
        console.error("[contact-tracking] /ut vare lookup failed:", err);
        target = null;
      }
    }

    if (!target) {
      res.redirect(302, `${PROFILE_BASE_URL}/produsent/${slugify(agent.name ?? "")}`);
      return;
    }

    try {
      const { sessionId, isBot, utmSource, aiSource } = clickAttribution(req, res, [req.query]);
      db.prepare(
        `INSERT INTO webshop_link_clicks (agent_id, product_id, session_id, is_bot, utm_source, ai_source) VALUES (?, ?, ?, ?, ?, ?)`,
      ).run(agentId, productId, sessionId, isBot, utmSource, aiSource);
    } catch (err) {
      console.error("[contact-tracking] failed to record webshop click:", err);
    }
    res.redirect(302, target);
  } catch (err) {
    console.error("[contact-tracking] /ut vare redirect error:", err);
    res.status(500).json({ success: false, error: "internal_error" });
  }
});

redirectRouter.get("/:agentId/:kind", (req: Request, res: Response): void => {
  try {
    const agentId = String(req.params.agentId || "").trim();
    const kind = String(req.params.kind || "").trim();

    if (!agentId || !AGENT_ID_RE.test(agentId) || !kind || !isValidRedirectKind(kind)) {
      res.status(400).json({ success: false, error: "invalid_request" });
      return;
    }
    if (!agentExists(agentId)) {
      res.status(404).json({ success: false, error: "not_found" });
      return;
    }

    const target = resolveRedirectUrl(agentId, kind);
    if (!target) {
      res.status(404).json({ success: false, error: "not_found" });
      return;
    }

    recordClick(req, res, agentId, kind, [req.query]);
    res.redirect(302, target);
  } catch (err) {
    console.error("[contact-tracking] /ut redirect error:", err);
    res.status(500).json({ success: false, error: "internal_error" });
  }
});
