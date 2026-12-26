// ─── «Skriv til oss» on the owner pages: routes and page parts ─────────────
// dev-request 2026-12-26-skriv-til-oss-paa-eiersidene (slookisen/A2A), slice S2.
//
//   POST /eier/:agentId/skriv-til-oss                            Rett fra Bonden
//   POST /kategori/gardssalg/eier/:providerSlug/skriv-til-oss    Opplevagent
//
// Only for a logged-in, verified owner of exactly that profile. The existing
// sessions are used, never changed. Flag off for the owner → the route does
// not exist (next()) and the page parts below are "" / null, so the owner
// pages are byte-identical to before. A sent message → 303 back to the card;
// a refused one → the card again with the text kept.

import { randomUUID } from "crypto";
import express, { Router, type NextFunction, type Request, type Response } from "express";
import { rateLimit } from "express-rate-limit";
import { getDb } from "../database/init";
import { getDb as getVerticalDb } from "../database/db-factory";
import { isCrossSiteWrite, writeGuardRefusedBody, WRITE_GUARD_CONTACT_OPPLEVAGENT, WRITE_GUARD_CONTACT_RFB, WRITE_GUARD_REFUSED_TITLE } from "../middleware/same-origin-write";
import {
  OWNER_MESSAGE_BOX_ANCHOR, OWNER_MESSAGE_BOX_PARAM, renderOwnerMessageBox, type OwnerMessageBoxError,
} from "../owner-ui/message-box";
import { getClaimProviderBySlug, isGardssalgProviderClaimed } from "../services/gardssalg-claim";
import {
  ownerPageMessagesMode, ownerPageMessagesOnFor, ownerPageThreadView, postOwnerPageMessage, recordOwnerPageVisit, sendOwnerPageReceipt,
  type OwnerPageAuthor, type OwnerPageVertical,
} from "../services/owner-page-messages";

type Session = { valid: boolean; token?: string };

const PLATFORM = {
  rfb: { prefix: "ep", contact: WRITE_GUARD_CONTACT_RFB, name: "Rett fra Bonden" },
  experiences: { prefix: "gc", contact: WRITE_GUARD_CONTACT_OPPLEVAGENT, name: "Opplevagent" },
} as const;

/** The owner page itself (where the card stands). */
export function ownerMessageBoxPage(vertical: OwnerPageVertical, id: string): string {
  return vertical === "rfb" ? `/eier/${encodeURIComponent(id)}/portal` : `/kategori/gardssalg/eier/${encodeURIComponent(id)}/portal`;
}

/** The address this session was opened with, for exactly this profile. */
function sessionEmail(vertical: OwnerPageVertical, targetId: string, session: Session): string | null {
  if (!session.valid || !session.token) return null;
  const row = (vertical === "rfb"
    ? getDb().prepare("SELECT email FROM magic_links WHERE token = ? AND agent_id = ? AND used = 1").get(session.token, targetId)
    : getVerticalDb("experiences").prepare("SELECT email FROM gardssalg_claims WHERE token = ? AND provider_id = ? AND used = 1 AND revoked_at IS NULL").get(session.token, targetId)
  ) as { email?: string | null } | undefined;
  const email = String(row?.email ?? "").trim().toLowerCase();
  return email.includes("@") ? email : null;
}

/**
 * The owner behind this request, or null when there is no box for them. The
 * caller has checked that the session is this profile's and, in
 * `verifiedOwner`, that the profile has a verified owner.
 */
export function ownerPageAuthorFor(vertical: OwnerPageVertical, targetId: string, targetName: string, session: Session, verifiedOwner: boolean): OwnerPageAuthor | null {
  if (!verifiedOwner || !ownerPageMessagesOnFor(vertical, targetId)) return null;
  const ownerEmail = sessionEmail(vertical, targetId, session);
  return ownerEmail ? { vertical, targetId, targetName, ownerEmail } : null;
}

/** The card. `pageId` is the id or slug in the page's own URL. */
function boxHtml(author: OwnerPageAuthor, pageId: string, state: { sent?: boolean; error?: OwnerMessageBoxError | null; draft?: string } = {}): string {
  const P = PLATFORM[author.vertical];
  return renderOwnerMessageBox({
    prefix: P.prefix,
    action: ownerMessageBoxPage(author.vertical, pageId).replace(/portal$/, "skriv-til-oss"),
    idempotencyKey: randomUUID(),
    contactEmail: P.contact,
    platformName: P.name,
    thread: ownerPageThreadView(author),
    ...state,
  });
}

/** The card for an owner page, or "" (flag off, no verified owner, or a failure — the page always renders). */
export function ownerMessageBoxHtml(
  vertical: OwnerPageVertical, target: { id: string; name: string; pageId: string }, session: Session, verifiedOwner: () => boolean, query: Record<string, unknown>,
): string {
  try {
    if (!ownerPageMessagesOnFor(vertical, target.id)) return "";
    const author = ownerPageAuthorFor(vertical, target.id, target.name, session, verifiedOwner());
    return author ? boxHtml(author, target.pageId, { sent: query[OWNER_MESSAGE_BOX_PARAM] === "sendt" }) : "";
  } catch (err) {
    console.error("[owner-page-messages] card failed:", err instanceof Error ? err.message : "error");
    return "";
  }
}

/**
 * The link the help line uses on the other owner pages, or null (the address
 * as before). Same conditions as the card.
 */
export function ownerMessageBoxHref(vertical: OwnerPageVertical, target: { id: string; pageId: string }, session: Session, verifiedOwner: () => boolean): string | null {
  try {
    if (!ownerPageMessagesOnFor(vertical, target.id)) return null;
    return ownerPageAuthorFor(vertical, target.id, "", session, verifiedOwner()) ? `${ownerMessageBoxPage(vertical, target.pageId)}#${OWNER_MESSAGE_BOX_ANCHOR}` : null;
  } catch {
    return null;
  }
}

const limiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 60,
  standardHeaders: true,
  legacyHeaders: false,
  validate: { trustProxy: false },
  message: "For mange forespørsler. Prøv igjen om litt.",
});

type Shell = (title: string, body: string) => string;

/** One POST from an author the route has already let in. */
function handlePost(req: Request, res: Response, author: OwnerPageAuthor, pageId: string, shell: Shell): void {
  const P = PLATFORM[author.vertical];
  const page = ownerMessageBoxPage(author.vertical, pageId);
  res.setHeader("Cache-Control", "no-store");
  if (isCrossSiteWrite(req)) {
    res.status(403).send(shell(WRITE_GUARD_REFUSED_TITLE, `<div class="${P.prefix}-card">${writeGuardRefusedBody({ contact: P.contact, backHref: page, backLabel: "Tilbake til eiersiden" })}</div>`));
    return;
  }
  const body = (req.body || {}) as Record<string, unknown>;
  const text = typeof body["message"] === "string" ? body["message"] : "";
  const idem = typeof body["idem"] === "string" && /^[A-Za-z0-9-]{8,64}$/.test(body["idem"]) ? body["idem"] : null;
  const again = (status: number, error: OwnerMessageBoxError) =>
    void res.status(status).send(shell("Skriv til oss", `${boxHtml(author, pageId, { error, draft: text })}<p><a href="${page}">Tilbake til eiersiden</a></p>`));
  try {
    const r = postOwnerPageMessage(author, text, { idempotencyKey: idem });
    if (!r.ok) {
      const code = r.code === "empty" || r.code === "too_long" || r.code === "rate_limited" ? r.code : "failed";
      return again(r.status, code);
    }
    if (!r.replayed) void sendOwnerPageReceipt({ vertical: author.vertical, ownerEmail: author.ownerEmail, messageId: r.messageId });
    res.redirect(303, `${page}?${OWNER_MESSAGE_BOX_PARAM}=sendt#${OWNER_MESSAGE_BOX_ANCHOR}`);
  } catch (err) {
    // Never the text or the address in the log.
    console.error("[owner-page-messages] message not stored:", err instanceof Error ? err.name : "error");
    again(500, "failed");
  }
}

const form = express.urlencoded({ extended: false, limit: "64kb" });

export interface RfbOwnerMessagesDeps {
  shell: Shell;
  verifyOwnerSession: (req: Request) => { valid: boolean; agentId?: string; token?: string };
  isVerifiedOwner: (agentId: string, session: { valid: boolean; agentId?: string }) => boolean;
}

export function createRfbOwnerMessagesRouter(deps: RfbOwnerMessagesDeps): Router {
  const router = Router();
  const gate = (req: Request, _res: Response, next: NextFunction) => (ownerPageMessagesOnFor("rfb", String(req.params["agentId"] ?? "")) ? next() : next("route"));
  router.post("/eier/:agentId/skriv-til-oss", gate, limiter, form, (req: Request, res: Response) => {
    const agentId = String(req.params["agentId"] ?? "");
    const session = deps.verifyOwnerSession(req);
    if (!session.valid) return res.redirect(303, `/eier/${encodeURIComponent(agentId)}`);
    const agent = getDb().prepare("SELECT name FROM agents WHERE id = ?").get(agentId) as { name: string } | undefined;
    const author = agent && session.agentId === agentId ? ownerPageAuthorFor("rfb", agentId, agent.name, session, deps.isVerifiedOwner(agentId, session)) : null;
    if (!author) return res.status(403).send(deps.shell("Ingen tilgang", `<div class="ep-card"><h1>Ingen tilgang</h1><p>Du kan bare skrive herfra som bekreftet eier av profilen.</p></div>`));
    return handlePost(req, res, author, agentId, deps.shell);
  });
  return router;
}

export interface GardssalgOwnerMessagesDeps {
  shell: Shell;
  sessionFromRequest: (req: Request) => { valid: boolean; providerId?: string; token?: string };
}

export function createGardssalgOwnerMessagesRouter(deps: GardssalgOwnerMessagesDeps): Router {
  const router = Router();
  const gate = (_req: Request, _res: Response, next: NextFunction) => (ownerPageMessagesMode() === "off" ? next("route") : next());
  router.post("/kategori/gardssalg/eier/:providerSlug/skriv-til-oss", gate, limiter, form, (req: Request, res: Response, next: NextFunction) => {
    const slug = String(req.params["providerSlug"] ?? "");
    const provider = getClaimProviderBySlug(slug);
    if (!provider || !ownerPageMessagesOnFor("experiences", provider.id)) return next();
    const session = deps.sessionFromRequest(req);
    if (!session.valid) return res.redirect(303, `/kategori/gardssalg/eier/${encodeURIComponent(slug)}`);
    const author = session.providerId === provider.id
      ? ownerPageAuthorFor("experiences", provider.id, provider.navn, session, isGardssalgProviderClaimed(provider.id)) : null;
    if (!author) return res.status(403).send(deps.shell("Ingen tilgang", `<div class="gc-card"><h1>Ingen tilgang</h1><p>Du kan bare skrive herfra som bekreftet eier av profilen.</p></div>`));
    return handlePost(req, res, author, slug, deps.shell);
  });
  return router;
}

// ── Point 9: how many owners use the owner pages ───────────────────────────

const RFB_OWNER_PAGE = /^\/eier\/([^/]+)\/(?:portal|profil|varer|ordrer|valg|statistikk)\/?$/;
const GS_OWNER_PAGE = /^\/kategori\/gardssalg\/eier\/([^/]+)\/(?:portal|besok|valg|statistikk)\/?$/;

/**
 * Counts an owner page that was actually shown: these pages answer 200 only
 * to the logged-in owner (302/401/403/404 to everyone else). Reads no session
 * and never changes the answer. Flag off → nothing is counted.
 */
export function ownerPageVisitCounter(req: Request, res: Response, next: NextFunction): void {
  if (req.method !== "GET" || ownerPageMessagesMode() === "off") return next();
  const rfb = RFB_OWNER_PAGE.exec(req.path);
  const gs = rfb ? null : GS_OWNER_PAGE.exec(req.path);
  if (rfb || gs) {
    res.on("finish", () => {
      if (res.statusCode !== 200) return;
      try {
        const id = decodeURIComponent((rfb ?? gs)![1]);
        if (rfb) recordOwnerPageVisit("rfb", id);
        else {
          const p = getClaimProviderBySlug(id);
          if (p) recordOwnerPageVisit("experiences", p.id);
        }
      } catch { /* a visit that cannot be counted is not an error */ }
    });
  }
  next();
}
