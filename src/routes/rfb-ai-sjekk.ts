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
 *      which of the P4 switches are on, and gives it the texts they show.
 *      Only while at least one is on: the file itself holds none of those
 *      texts, so what is served with the switches off has no text that is
 *      not approved.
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
import { isRfbEngelskV2Enabled, isRfbSiderV2Enabled } from "../services/rfb-nye-forsider-flags";
import { selgerV2 } from "./rfb-selger-v2";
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
export function aiSjekkStats(payload: any, lang: "nb" | "en" = "nb"): AiSjekkStats | null {
  if (!payload || typeof payload !== "object" || payload.publicCounts === false) return null;
  const y = payload.year;
  const labels = y?.labels?.[lang];
  if (!y || !labels || !y.humanViews || !y.aiDeliveries) return null;
  const human = Number(y.humanViews.value);
  const ai = Number(y.aiDeliveries.value);
  if (!Number.isFinite(human) || !Number.isFinite(ai)) return null;
  return { humanViews: human, humanViewsPeriod: String(labels.humanViews || ""), aiDeliveries: ai, aiDeliveriesPeriod: String(labels.aiDeliveries || "") };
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

/**
 * The texts of the check on /selger (text draft T10) and of the link to the
 * form (T11). They are sent with the switches and are not in selger.html.
 * «{navn}» is replaced by the page, as text.
 */
export const SELGER_AI_SJEKK_TEXTS = {
  title: "Se hva AI-assistenter får vite om gården din",
  lede: "Skriv navnet på gården, butikken eller bedriften.",
  button: "Sjekk",
  showCard: "Se kortet",
  loading: "Henter …",
  cardLead: "Dette får en AI-assistent når noen spør om {navn}:",
  cardFailed: "Vi fikk ikke hentet kortet akkurat nå. Prøv igjen om litt.",
  /** The check answered 404 for a profile that is in the list: the owner has turned «Synlig for AI-assistenter» off, or it waits for review. */
  noCard: "AI-assistenter får ikke kortet til {navn} fra oss nå. Enten er det slått av under «Mine valg», eller så er profilen ny og ikke gjennomgått ennå.",
  views: "Sidevisninger",
  aiSearch: "Med i AI-søk",
  missingLead: "Dette mangler:",
  missing: { opening_hours: "åpningstider", products: "varer", phone: "telefon", description: "beskrivelse" } as Record<AiSjekkMissing, string>,
  takeOver: "Ta over profilen",
  free: "Det er gratis og tar et par minutter.",
  notFound: "Vi fant ikke {navn}. Prøv en annen skrivemåte. Finner vi deg ikke da heller, står du trolig ikke oppført ennå.",
  selfRegister: "Registrer deg selv",
} as const;

export const SELGER_PROFILE_REQUEST_TEXTS = { makeProfile: "La oss lage profilen for deg" } as const;

/** What the page's script is given: the switches, and the texts of those that are on. */
export function selgerFlags(env: NodeJS.ProcessEnv = process.env): { aiSjekk: boolean; profileRequests: boolean; texts: Record<string, unknown> } {
  const aiSjekk = isRfbAiSjekkEnabled(env);
  const profileRequests = isRfbProfileRequestsEnabled(env);
  return { aiSjekk, profileRequests, texts: { ...(aiSjekk ? SELGER_AI_SJEKK_TEXTS : {}), ...(profileRequests ? SELGER_PROFILE_REQUEST_TEXTS : {}) } };
}

/** The line added in <head>. Only the switches and fixed texts: nothing from the request is written. «<» is written as \u003c, so no text can end the script. */
export function selgerFlagsScript(env: NodeJS.ProcessEnv = process.env): string {
  return `<script>${SELGER_FLAGS_MARK}=${JSON.stringify(selgerFlags(env)).replace(/</g, "\\u003c")};</script>`;
}

/** selger.html with the line added before </head>. The file itself is not changed. */
export function selgerHtmlWithFlags(html: string, env: NodeJS.ProcessEnv = process.env): string {
  const at = html.indexOf("</head>");
  if (at < 0) return html;
  return html.slice(0, at) + selgerFlagsScript(env) + "\n" + html.slice(at);
}

const SELGER_FILE = path.join(__dirname, "..", "public", "selger.html");

/**
 * Mounted before express.static. With the switches off it calls next(), so
 * the file is served by express.static exactly as before.
 */
export function serveSelgerWithFlags(req: Request, res: Response, next: NextFunction): void {
  const flags = isRfbAiSjekkEnabled() || isRfbProfileRequestsEnabled();
  const newLook = isRfbSiderV2Enabled(); // rfb-selger-v2.ts
  if (!flags && !newLook) return next();
  fs.readFile(SELGER_FILE, "utf8", (err, html) => {
    if (err) return next();
    res.status(200);
    res.setHeader("Content-Type", "text/html; charset=UTF-8");
    res.setHeader("Cache-Control", "no-cache");
    const page = flags ? selgerHtmlWithFlags(html) : html;
    res.send(newLook ? selgerV2(page, req.query.agent) : page);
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
      if (read.status === 200) stats = aiSjekkStats(publicStatsPayload(read.payload, agentId, pagePath), req.lang === "en" && isRfbEngelskV2Enabled() ? "en" : "nb"); // /en/… is asked by the English page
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
