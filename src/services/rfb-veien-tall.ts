/**
 * How often «Veien dit» is opened on a producer's profile, and how often a
 * visitor goes on from it to Google Maps (A2A dev-request
 * 2026-12-25-veien-dit-kart-paa-profilene, S3a, AK14).
 *
 * What is stored is a number per day, profile and kind. No position, no visit
 * id, no IP address (not a hash of it either) and no browser string. It stands
 * apart from contact_clicks on purpose: no number made from that table changes.
 * is_bot: robots are kept, marked, and never in the sums. The nightly job that
 * deletes old visits (analytics-service.ts) deletes the numbers after KEEP_DAYS.
 */
import type Database from "better-sqlite3";

export const VEIEN_KINDS = ["aapnet", "google_maps"] as const;
export type VeienKind = (typeof VEIEN_KINDS)[number];
export const VEIEN_TALL_KEEP_DAYS = 180;

export function ensureVeienTallTable(db: Database.Database): void {
  db.exec(`CREATE TABLE IF NOT EXISTS rfb_veien_dit_daily (
    day TEXT NOT NULL, agent_id TEXT NOT NULL, kind TEXT NOT NULL, is_bot INTEGER NOT NULL DEFAULT 0,
    n INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (day, agent_id, kind, is_bot)
  ) WITHOUT ROWID`);
}

/** Nothing is stored for an id without a profile, so the table cannot be filled with made-up ones. */
export function recordVeien(db: Database.Database, agentId: string, kind: VeienKind, isBot: boolean, now: Date = new Date()): void {
  db.prepare(`INSERT INTO rfb_veien_dit_daily (day, agent_id, kind, is_bot, n)
    SELECT ?, id, ?, ?, 1 FROM agents WHERE id = ? AND is_active = 1
    ON CONFLICT DO UPDATE SET n = n + 1`).run(now.toISOString().slice(0, 10), kind, isBot ? 1 : 0, agentId);
}

/** Also while the switch is off: what was counted before still has its last day. */
export function deleteOldVeienTall(db: Database.Database, now: Date = new Date()): void {
  db.prepare("DELETE FROM rfb_veien_dit_daily WHERE day < ?").run(new Date(now.getTime() - VEIEN_TALL_KEEP_DAYS * 86_400_000).toISOString().slice(0, 10));
}

type Counts = Record<VeienKind, number>;

/** People only, over whole days (UTC) from `from` up to but not including `to`; the profiles opened most first. */
export function summarizeVeien(db: Database.Database, from: string, to: string): Counts & { profiler: Array<{ id: string } & Counts> } {
  const profiler = db.prepare(`SELECT agent_id AS id, SUM(CASE kind WHEN 'aapnet' THEN n ELSE 0 END) AS aapnet, SUM(CASE kind WHEN 'google_maps' THEN n ELSE 0 END) AS google_maps
    FROM rfb_veien_dit_daily WHERE day >= ? AND day < ? AND is_bot = 0 GROUP BY 1 ORDER BY 2 DESC, 3 DESC, 1`).all(from, to) as Array<{ id: string } & Counts>;
  const sum = (kind: VeienKind) => profiler.reduce((n, p) => n + p[kind], 0);
  return { aapnet: sum("aapnet"), google_maps: sum("google_maps"), profiler };
}
