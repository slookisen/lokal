// ─── Product import: «Varene dine er hentet» card — data side ───────────────
//
// dev-request 2026-11-29-rfb-varer-klare-ved-forste-innlogging, slice 2
// (spec point 1). READ-ONLY apart from the dismissal row.
//
// A verified owner with unprocessed suggestions (a campaign list staged by
// outreach-prepare, status 'eligible', or an owner/takeover fetch, status
// 'pending') sees a card at the top of the portal. The card's subject is the
// NEWEST run that still has open suggestions and that the owner has not
// published from (published_by_owner = 0). It disappears when no such run is
// left or when the owner pressed «Ikke nå» for that run.
//
// Dismissal: one row per profile in product_import_ready_card_dismissed
// (agent_id PRIMARY KEY, run_id = the dismissed run). Idempotent upsert. The
// card reappears only when a NEWER run with open suggestions arrives.
//
// Flag: PRODUCT_PREFETCH_OWNER_ENABLED (productPrefetchOwnerEnabledFor, which
// also follows the product_import tier). Flag off = no card.

import { getDb } from "../../database/init";
import { productImportOutreachEnabledFor } from "./outreach-prepare";
import { profileWebsite, siteDomain } from "./owner-import";
import { productPrefetchOwnerEnabledFor } from "./takeover-prefetch";

export interface ReadyCardView {
  run_id: string;
  mode: "owner_fetch" | "outreach_prepare";
  count: number;
  /** At least one open suggestion was read by the LLM layer (tier 'llm' = «Sjekk prisen»). */
  has_check_price: boolean;
  domain: string;
  /** SQL UTC timestamp of the fetch (finished_at, else created_at). */
  fetched_at: string;
  /** Where «Se over varene» goes. */
  href: string;
}

const NB_MONTHS = ["januar", "februar", "mars", "april", "mai", "juni", "juli", "august", "september", "oktober", "november", "desember"];

const parseSqlTs = (ts: string): number => new Date(/T/.test(ts) ? ts : `${ts.replace(" ", "T")}Z`).getTime();

/** Europe/Oslo calendar date of `ms` as {y, m (1-12), d}. */
function osloDate(ms: number): { y: number; m: number; d: number } {
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Oslo", year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(new Date(ms));
  const get = (t: string) => Number(parts.find((p) => p.type === t)?.value);
  return { y: get("year"), m: get("month"), d: get("day") };
}

/** «i dag», «i går» or «28. november» (Europe/Oslo dates). PURE. */
export function readyCardDateText(fetchedAtSql: string, nowMs: number = Date.now()): string {
  const at = parseSqlTs(fetchedAtSql);
  if (!Number.isFinite(at)) return "";
  const a = osloDate(at);
  const n = osloDate(nowMs);
  const dayNo = (x: { y: number; m: number; d: number }) => Math.round(Date.UTC(x.y, x.m - 1, x.d) / 86_400_000);
  const diff = dayNo(n) - dayNo(a);
  if (diff === 0) return "i dag";
  if (diff === 1) return "i går";
  return `${a.d}. ${NB_MONTHS[a.m - 1]}`;
}

export function readyCardDismissedRunId(agentId: string): string | null {
  const row = getDb().prepare(`SELECT run_id FROM product_import_ready_card_dismissed WHERE agent_id = ?`).get(agentId) as { run_id: string | null } | undefined;
  return row ? row.run_id ?? "" : null;
}

/** «Ikke nå»: hides the card for the profile's current newest run. Idempotent. */
export function dismissReadyCard(agentId: string): void {
  const run = newestOpenRun(agentId);
  getDb()
    .prepare(
      `INSERT INTO product_import_ready_card_dismissed (agent_id, run_id, dismissed_at) VALUES (?, ?, ?)
       ON CONFLICT(agent_id) DO UPDATE SET run_id = excluded.run_id, dismissed_at = excluded.dismissed_at`,
    )
    .run(agentId, run?.id ?? "", new Date().toISOString());
}

interface OpenRunRow { id: string; mode: "owner_fetch" | "outreach_prepare"; created_at: string; finished_at: string | null; params_json: string | null; n: number; llm: number }

/** The newest run with open suggestions the owner has not published from. Campaign lists only when the outreach landing is on for the profile. */
function newestOpenRun(agentId: string): OpenRunRow | null {
  const modes = productImportOutreachEnabledFor(agentId) ? ["owner_fetch", "outreach_prepare"] : ["owner_fetch"];
  return (getDb()
    .prepare(
      `SELECT r.id AS id, r.mode AS mode, r.created_at AS created_at, r.finished_at AS finished_at, r.params_json AS params_json,
              COUNT(c.id) AS n, COALESCE(SUM(CASE WHEN c.tier = 'llm' THEN 1 ELSE 0 END), 0) AS llm
         FROM product_import_runs r
         JOIN product_import_candidates c ON c.run_id = r.id AND c.agent_id = r.agent_id
          AND ((r.mode = 'owner_fetch' AND c.status = 'pending') OR (r.mode = 'outreach_prepare' AND c.status = 'eligible'))
        WHERE r.agent_id = ? AND r.mode IN (${modes.map(() => "?").join(",")}) AND r.published_by_owner = 0
        GROUP BY r.id
        ORDER BY r.created_at DESC, r.id DESC
        LIMIT 1`,
    )
    .get(agentId, ...modes) as OpenRunRow | undefined) ?? null;
}

/**
 * The card for this profile, or null. The caller has already checked that the
 * session is the verified owner of the profile (agents.is_verified = 1).
 */
export function getReadyCard(agentId: string, env: NodeJS.ProcessEnv = process.env): ReadyCardView | null {
  if (!productPrefetchOwnerEnabledFor(agentId, env)) return null;
  const run = newestOpenRun(agentId);
  if (!run || run.n < 1) return null;
  if (readyCardDismissedRunId(agentId) === run.id) return null;
  let website = profileWebsite(agentId);
  if (!website) {
    try { website = (JSON.parse(run.params_json || "{}") as { website?: string | null }).website ?? null; } catch { website = null; }
  }
  const domain = website ? siteDomain(website) : "";
  if (!domain) return null;
  const id = encodeURIComponent(agentId);
  return {
    run_id: run.id,
    mode: run.mode,
    count: run.n,
    has_check_price: run.llm > 0,
    domain,
    fetched_at: run.finished_at ?? run.created_at,
    href: run.mode === "owner_fetch" ? `/eier/${id}/produktimport/${encodeURIComponent(run.id)}` : `/eier/${id}/varer/forslag`,
  };
}
