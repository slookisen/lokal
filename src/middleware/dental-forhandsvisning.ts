/**
 * A look at Finn-tannlege's new pages in production before they are open to
 * everybody (A2A dev-request 2026-12-25-finn-tannlege-porselen-ny-nettside),
 * on real phones with the real clinics. As rfb-forhandsvisning.ts, for
 * finn-tannlege.com:
 *
 *  GET /forhandsvisning/<key>      sets the preview's cookie, on to «/»
 *  GET /forhandsvisning/avslutt    takes it away again
 *
 * The key is the Fly secret DENTAL_FORHANDSVISNING_KEY: at least 32 letters,
 * digits, «-» or «_», never in the repo. Unset, or anything else: nothing here
 * answers, and every request passes through untouched. A wrong key is the
 * site's ordinary 404.
 *
 * With the cookie, every page behaves as if both switches were on, for that
 * browser only (services/dental-design-flags.ts). The answers are marked
 * noindex and are not stored. The cookie holds no key, only a signature made
 * with it, so a new key ends every preview. isPreviewPath() and redactPath()
 * keep the address, which holds the key, out of the page views and the log.
 */
import crypto from "node:crypto";
import type { NextFunction, Request, Response } from "express";
import { getVerticalFromHost } from "../services/analytics-service";
import { DENTAL_PREVIEW_COOKIE, runDentalPreview } from "../services/dental-design-flags";
import { RFB_PREVIEW_PATH } from "../services/rfb-nye-forsider-flags";

export const DENTAL_PREVIEW_END_PATH = `${RFB_PREVIEW_PATH}/avslutt`;
const KEY = /^[A-Za-z0-9_-]{32,}$/;
const DAYS = 14;

/** Addresses no person looks at: agents, feeds and the open API answer as always. */
const NOT_PAGES = /^\/(?:api\/(?!kart\/tannlege(?:\/|$))|mcp(?:\/|$)|a2a(?:\/|$)|admin(?:\/|$)|\.well-known\/|health$|llms|robots\.txt|sitemap)/;

/** On the previewed pages, so nobody takes the preview for the open site. Never sent to others. */
export const DENTAL_PREVIEW_BADGE = `
<p style="position:fixed;left:12px;bottom:12px;z-index:200;margin:0;padding:10px 14px;border-radius:10px;background:#fff;color:#0B2E2A;font-size:.85rem;box-shadow:0 2px 12px rgba(0,0,0,.3)">Forhåndsvisning. <a href="${DENTAL_PREVIEW_END_PATH}" style="color:#0B2E2A;text-decoration:underline">Avslutt</a></p>`;

function previewKey(): string | null {
  const key = (process.env.DENTAL_FORHANDSVISNING_KEY || "").trim();
  return KEY.test(key) ? key : null;
}

function same(given: string, expected: string): boolean {
  const hash = (s: string) => crypto.createHash("sha256").update(s).digest();
  return crypto.timingSafeEqual(hash(given), hash(expected));
}

function signature(key: string): string {
  return crypto.createHmac("sha256", key).update("finn-tannlege-porselen-1").digest("hex");
}

function cookie(req: Request, name: string): string | null {
  for (const part of String(req.headers.cookie || "").split(";")) {
    const at = part.indexOf("=");
    if (at > 0 && part.slice(0, at).trim() === name) return part.slice(at + 1).trim();
  }
  return null;
}

/** Whatever the handler says later, a previewed answer is not stored and not indexed. (The map's hashed files: by this browser alone.) */
function pinHeaders(req: Request, res: Response): void {
  const set = res.setHeader.bind(res);
  if (req.path.startsWith("/porselen/")) {
    res.setHeader = (name, value) => set(name, String(name).toLowerCase() === "cache-control" ? String(value).replace("public", "private") : value);
    return;
  }
  const pinned: Record<string, string> = { "cache-control": "private, no-store", "x-robots-tag": "noindex" };
  res.setHeader = (name, value) => set(name, pinned[String(name).toLowerCase()] ?? value);
  for (const [name, value] of Object.entries(pinned)) set(name, value);
}

export function dentalForhandsvisning(req: Request, res: Response, next: NextFunction): void {
  const key = previewKey();
  if (!key || (req.method !== "GET" && req.method !== "HEAD") || getVerticalFromHost(req.hostname) !== "dental") return next();

  if (req.path.startsWith(`${RFB_PREVIEW_PATH}/`)) {
    const options = { httpOnly: true, sameSite: "lax" as const, secure: !!req.secure, path: "/" };
    if (req.path === DENTAL_PREVIEW_END_PATH) {
      res.clearCookie(DENTAL_PREVIEW_COOKIE, options);
    } else if (same(req.path.slice(RFB_PREVIEW_PATH.length + 1), key)) {
      res.cookie(DENTAL_PREVIEW_COOKIE, signature(key), { ...options, maxAge: DAYS * 24 * 60 * 60 * 1000 });
    } else {
      return next();
    }
    pinHeaders(req, res);
    res.redirect(303, "/");
    return;
  }

  if (NOT_PAGES.test(req.path)) return next();
  const given = cookie(req, DENTAL_PREVIEW_COOKIE);
  if (given === null || !same(given, signature(key))) return next();
  pinHeaders(req, res);
  runDentalPreview(() => next());
}
