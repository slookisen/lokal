/**
 * «Produsentløftet» P4-1 (A2A dev-request 2026-12-15-produsentloftet-p4-sjekk-
 * og-lavere-terskel-inn): «Se hva AI-assistenter får vite om gården din» on
 * /selger. Switch: RFB_AI_SJEKK_ENABLED (off = every route here answers as if
 * it did not exist, and /selger is served by express.static as before).
 *
 *  GET /api/marketplace/agents/:id/ai-sjekk
 *      The card lokal_info answers with for this producer — built by the SAME
 *      function the tool uses (buildLokalInfoCard in routes/mcp.ts; there is
 *      no second copy of the logic) — a list of what the card lacks, and the
 *      profile's public numbers when it shows them.
 *  GET /selger, /selger.html
 *      The static page with one line added in <head> that tells its script
 *      which of the P4 switches are on. Only while at least one is on.
 *
 * What the check shows is what an AI assistant is given, no more: a profile
 * hidden from AI assistants answers 404 here too, contact details the owner
 * hides are not in the card, and the e-mail line follows the same reveal
 * guard (with this request as the client). The page is for people: nothing is
 * counted as an AI delivery.
 */
import { Router, Request, Response, NextFunction } from "express";
import fs from "fs";
import path from "path";
import type Database from "better-sqlite3";
import { getDb } from "../database/init";
import { aiSjekkLimiter } from "../middleware/security";
import { marketplaceRegistry } from "../services/marketplace-registry";
import { readAgentStats } from "../services/agent-stats-reader";
import { isRfbAiSjekkEnabled, isRfbProfileRequestsEnabled } from "../services/veier-inn-flags";
import { slugify } from "../utils/slug";
import { publicStatsPayload } from "./agent-stats";
import { buildLokalInfoCard, withRfbMcpRequest, type LokalInfoCard } from "./mcp";

/** What the card can lack, in the order the page lists it. */
export type AiSjekkMissing = "opening_hours" | "products" | "phone" | "description";

/**
 * The parts the card lacks. A phone number the profile has but does not show
 * (the owner hides it) is not «missing»: it is neither shown nor asked for.
 */
export function aiSjekkMissing(card: Pick<LokalInfoCard, "shows" | "phoneHidden">): AiSjekkMissing[] {
  const out: AiSjekkMissing[] = [];
  if (!card.shows.openingHours) out.push("opening_hours");
  if (!card.shows.products) out.push("products");
  if (!card.shows.phone && !card.phoneHidden) out.push("phone");
  if (!card.shows.about) out.push("description");
  return out;
}

export interface AiSjekkStats {
  /** Page views from people, 12 months. */
  humanViews: number;
  humanViewsPeriod: string;
  /** «Med i AI-søk»: times the profile was among the results an AI assistant fetched. */
  aiDeliveries: number;
  aiDeliveriesPeriod: string;
}

/** The public numbers of the profile tiles, or null when the profile does not show them (threshold, or the owner's choice). */
export function aiSjekkStats(payload: any): AiSjekkStats | null {
  if (!payload || typeof payload !== "object" || payload.publicCounts === false) return null;
  const y = payload.year;
  const nb = y?.labels?.nb;
  if (!y || !nb || !y.humanViews || !y.aiDeliveries) return null;
  const human = Number(y.humanViews.value);
  const ai = Number(y.aiDeliveries.value);
  if (!Number.isFinite(human) || !Number.isFinite(ai)) return null;
  return { humanViews: human, humanViewsPeriod: String(nb.humanViews || ""), aiDeliveries: ai, aiDeliveriesPeriod: String(nb.aiDeliveries || "") };
}

// ─── Counting (AK7): how many checks per day. Nothing about who checked. ────

export function recordAiSjekk(db: Database.Database, now: Date = new Date()): void {
  try {
    db.prepare(`INSERT INTO ai_sjekk_daily (day, checks) VALUES (?, 1) ON CONFLICT(day) DO UPDATE SET checks = checks + 1`).run(now.toISOString().slice(0, 10));
  } catch {
    // The count is a measurement: a failure here must not break the check.
  }
}

// ─── /selger with the switches ──────────────────────────────────────────────

export const SELGER_FLAGS_MARK = "window.__SELGER_FLAGS";

/** The line added in <head>. Only literal true/false: nothing from the request is written. */
export function selgerFlagsScript(env: NodeJS.ProcessEnv = process.env): string {
  const flags = { aiSjekk: isRfbAiSjekkEnabled(env), profileRequests: isRfbProfileRequestsEnabled(env) };
  return `<script>${SELGER_FLAGS_MARK}=${JSON.stringify(flags)};</script>`;
}

/** selger.html with the line added before </head>. The file itself is not changed. */
export function selgerHtmlWithFlags(html: string, env: NodeJS.ProcessEnv = process.env): string {
  const at = html.indexOf("</head>");
  if (at < 0) return html;
  return html.slice(0, at) + selgerFlagsScript(env) + "\n" + html.slice(at);
}

const SELGER_FILE = path.join(__dirname, "..", "public", "selger.html");

/**
 * Mounted before express.static. With both switches off it calls next(), so
 * the file is served by express.static exactly as before.
 */
export function serveSelgerWithFlags(_req: Request, res: Response, next: NextFunction): void {
  if (!isRfbAiSjekkEnabled() && !isRfbProfileRequestsEnabled()) return next();
  fs.readFile(SELGER_FILE, "utf8", (err, html) => {
    if (err) return next();
    res.status(200);
    res.setHeader("Content-Type", "text/html; charset=UTF-8");
    res.setHeader("Cache-Control", "no-cache");
    res.send(selgerHtmlWithFlags(html));
  });
}

// ─── The API ────────────────────────────────────────────────────────────────

const router = Router();

router.get("/agents/:id/ai-sjekk", (req: Request, res: Response, next: NextFunction) => {
  if (!isRfbAiSjekkEnabled()) return next("route");
  next();
}, aiSjekkLimiter, async (req: Request, res: Response) => {
  const notFound = () => res.status(404).json({ success: false, error: "Agent ikke funnet" });
  try {
    const agentId = String(req.params.id || "").trim();
    if (!/^[0-9a-f-]{8,64}$/i.test(agentId)) return notFound();
    // The same rule as the public profile, the public stats and find-match:
    // a profile that is not public (awaiting review, paused, hidden) and one
    // the owner hides from AI assistants answer like an unknown id.
    if (marketplaceRegistry.isQuarantinedFromPublicView(agentId, { audience: "ai" })) return notFound();
    const card = withRfbMcpRequest(req, () => buildLokalInfoCard(agentId));
    if (!card) return notFound();

    let stats: AiSjekkStats | null = null;
    try {
      const pagePath = `/produsent/${slugify(card.name || "")}`;
      const read = await readAgentStats(agentId, pagePath);
      if (read.status === 200) stats = aiSjekkStats(publicStatsPayload(read.payload, agentId, pagePath));
    } catch {
      stats = null; // the numbers are an extra; the card is the answer
    }

    recordAiSjekk(getDb());
    res.setHeader("Cache-Control", "no-store");
    res.json({
      success: true,
      agentId: card.agentId,
      name: card.name,
      city: card.city,
      claimed: card.claimed,
      card: card.text,
      missing: aiSjekkMissing(card),
      stats,
    });
  } catch (err) {
    console.error("[ai-sjekk] failed:", err);
    res.status(500).json({ success: false, error: "Noe gikk galt" });
  }
});

export default router;
