/**
 * A look at Rett fra Bonden's two new pages in production before they are open
 * to everybody (A2A dev-request 2026-12-22-rfb-nye-forsider-kjopere-og-
 * produsenter, S5 part 1), so they can be tried on real phones with real data.
 *
 *  GET /forhandsvisning/<key>      sets the preview's cookie, on to «/»
 *  GET /forhandsvisning/avslutt    takes it away again
 *
 * The key is the Fly secret RFB_FORHANDSVISNING_KEY: at least 32 letters,
 * digits, «-» or «_», never in the repo. Unset, or anything else: nothing here
 * answers, and every request passes through untouched. A wrong key is the
 * site's ordinary 404.
 *
 * With the cookie, the two pages and what their map needs behave as if both
 * switches were on, for that browser only (services/rfb-nye-forsider-flags.ts);
 * no switch is touched. The answers are marked noindex and are not stored. The
 * cookie holds no key, only a signature made with it, so a new key ends every
 * preview. While a browser has it, its visits are counted as our own
 * (services/internal-traffic.ts), and its searches not for the producers.
 *
 * The address holds the key, also when it is written wrong, opened before the
 * key is set or on another site: isPreviewPath() keeps every such address out
 * of the page views, and redactPath() in event-loop-monitor.ts out of the log.
 */
import crypto from "node:crypto";
import type { NextFunction, Request, Response } from "express";
import { getVerticalFromHost } from "../services/analytics-service";
import { RFB_PREVIEW_COOKIE, RFB_PREVIEW_PATH, runNyeForsiderPreview } from "../services/rfb-nye-forsider-flags";

export const RFB_PREVIEW_END_PATH = `${RFB_PREVIEW_PATH}/avslutt`;
const KEY = /^[A-Za-z0-9_-]{32,}$/;
const DAYS = 14;

/** The new pages, in Norwegian and in English («/en/…»: this runs before the language is read), and what the map on them fetches. A place's page may have any name of one part; the site's other pages of one part are only marked as previewed. */
export const NYE_FORSIDER_DEKKET = /^(?=\/)(?:\/en(?=\/|$))?\/?(?:for-produsenter|produsent\/[^/]+(?:\/(?:epost|kontakt))?|kategori\/[^/]+|mat\/[^/]+\/[^/]+|samtale\/[^/]+|(?!(?:en|sv)\/?$)[^/.]+|api\/kart\/rfb(?:\/sok|\/kort\/[^/]+)?|kart3d\/(?:bakke\/[^/]+\/)?[^/]+)?$/;

/** The only writes that are previewed: what «Veien dit» on a profile asks, and its count (routes/veien-dit-api.ts). */
export const RFB_PREVIEW_POSTS = ["/api/marketplace/veien-dit", "/api/marketplace/veien-dit/tall"];

/** On the new pages while they are previewed, so nobody takes the preview for the open site. Never sent to others. */
export const RFB_PREVIEW_BADGE = `
  <p style="position:fixed;left:12px;bottom:12px;z-index:200;margin:0;padding:10px 14px;border-radius:10px;background:#fff;color:#1a1a1a;font-size:.85rem;box-shadow:0 2px 12px rgba(0,0,0,.35)">Forhåndsvisning. <a href="${RFB_PREVIEW_END_PATH}" style="color:#1f4d12;text-decoration:underline">Avslutt</a></p>`;

function previewKey(): string | null {
  const key = (process.env.RFB_FORHANDSVISNING_KEY || "").trim();
  return KEY.test(key) ? key : null;
}

function same(given: string, expected: string): boolean {
  const hash = (s: string) => crypto.createHash("sha256").update(s).digest();
  return crypto.timingSafeEqual(hash(given), hash(expected));
}

function signature(key: string, message: string): string {
  return crypto.createHmac("sha256", key).update(message).digest("hex");
}

function cookie(req: Request, name: string): string | null {
  for (const part of String(req.headers.cookie || "").split(";")) {
    const at = part.indexOf("=");
    if (at > 0 && part.slice(0, at).trim() === name) return part.slice(at + 1).trim();
  }
  return null;
}

/** Whatever the handler says later, a previewed answer is not stored and not indexed. (The hashed files: by this browser alone.) */
function pinHeaders(req: Request, res: Response): void {
  if (/^\/(?:kart3d|bankpaa)\//.test(req.path)) {
    const set = res.setHeader.bind(res);
    res.setHeader = (name, value) => set(name, String(name).toLowerCase() === "cache-control" ? String(value).replace("public", "private") : value);
    return;
  }
  const pinned: Record<string, string> = { "cache-control": "private, no-store", "x-robots-tag": "noindex" };
  const set = res.setHeader.bind(res);
  res.setHeader = (name, value) => set(name, pinned[String(name).toLowerCase()] ?? value);
  for (const [name, value] of Object.entries(pinned)) set(name, value);
}

/** What one site's preview consists of: its own signature, the paths it covers, and how its pages are told. */
export interface PreviewSite {
  message: string;
  covered: RegExp;
  /** The only writes that are previewed. */
  posts?: readonly string[];
  run: <T>(fn: () => T) => T;
}

/** The address with the key, the way out of the preview, and the covered pages for a browser with the cookie. The caller has checked the host. */
export function handlePreview(req: Request, res: Response, next: NextFunction, site: PreviewSite): void {
  const key = previewKey();
  const writes = req.method === "POST" && !!site.posts?.includes(req.path);
  if (!key || (req.method !== "GET" && req.method !== "HEAD" && !writes)) return next();

  if (req.path.startsWith(`${RFB_PREVIEW_PATH}/`)) {
    const options = { httpOnly: true, sameSite: "lax" as const, secure: !!req.secure, path: "/" };
    if (req.path === RFB_PREVIEW_END_PATH) {
      res.clearCookie(RFB_PREVIEW_COOKIE, options);
    } else if (same(req.path.slice(RFB_PREVIEW_PATH.length + 1), key)) {
      res.cookie(RFB_PREVIEW_COOKIE, signature(key, site.message), { ...options, maxAge: DAYS * 24 * 60 * 60 * 1000 });
    } else {
      return next();
    }
    pinHeaders(req, res);
    res.redirect(303, "/");
    return;
  }

  if (!writes && !site.covered.test(req.path)) return next();
  const given = cookie(req, RFB_PREVIEW_COOKIE);
  if (given === null || !same(given, signature(key, site.message))) return next();
  pinHeaders(req, res);
  site.run(() => next());
}

export function rfbForhandsvisning(req: Request, res: Response, next: NextFunction): void {
  if (getVerticalFromHost(req.hostname) !== "rfb") return next();
  handlePreview(req, res, next, { message: "rfb-nye-forsider-1", covered: NYE_FORSIDER_DEKKET, posts: RFB_PREVIEW_POSTS, run: runNyeForsiderPreview });
}
