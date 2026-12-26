/**
 * How Rett fra Bonden's two new pages do on the machines people have (A2A
 * dev-request 2026-12-22-rfb-nye-forsider-kjopere-og-produsenter, S5 part 3):
 * was the 3D picture shown, or did the still picture stay, and how soon could
 * the page be used, by kind of browser.
 *
 * What is stored is a number: how many reports this day said exactly this. No
 * id, no IP address (not a hash of it either), no address of a page, no time
 * of day and no browser string. The nightly job that deletes old visits
 * (AnalyticsService.runAutoPruneAsync) deletes the numbers after KEEP_DAYS.
 */
import type Database from "better-sqlite3";

export const PAGES = ["kjopere", "produsenter"] as const;
/** 3d: shown. still: the machine or the visitor's settings ask for the still picture. slow, lost: given up after it began. error: could not start. waiting: left before it was decided. */
export const PICTURES = ["3d", "still", "slow", "lost", "error", "waiting"] as const;
/** Seconds from the visit began until the search or the check could be used, up to this. */
export const READY = ["1", "2", "3", "5", "10", "over"] as const;
export const BROWSERS = ["ios", "samsung", "android", "edge", "firefox", "safari", "chrome", "other"] as const;
export type BrowserKind = (typeof BROWSERS)[number];
export const KEEP_DAYS = 180;

export interface PageReport {
  page: (typeof PAGES)[number];
  picture: (typeof PICTURES)[number];
  ready: (typeof READY)[number];
}

/** Every browser on an iPhone or iPad draws with Safari's engine, so they are one kind. */
export function browserKind(userAgent: string): BrowserKind {
  if (/iPhone|iPad|iPod/.test(userAgent)) return "ios";
  if (/SamsungBrowser/.test(userAgent)) return "samsung";
  if (/Firefox\//.test(userAgent)) return "firefox";
  if (/Android/.test(userAgent)) return "android";
  if (/Edg\//.test(userAgent)) return "edge";
  if (/Chrome\//.test(userAgent)) return "chrome";
  return /Safari\//.test(userAgent) ? "safari" : "other";
}

/** The report when it is one of the few it can be, otherwise null. */
export function readReport(body: unknown): PageReport | null {
  if (!body || typeof body !== "object") return null;
  const { page, picture, ready } = body as Record<string, unknown>;
  const known = (list: readonly string[], value: unknown) => typeof value === "string" && list.includes(value);
  return known(PAGES, page) && known(PICTURES, picture) && known(READY, ready) ? { page, picture, ready } as PageReport : null;
}

export function ensureSidemaalingTable(db: Database.Database): void {
  db.exec(`CREATE TABLE IF NOT EXISTS rfb_sidemaaling_daily (
    day TEXT NOT NULL, page TEXT NOT NULL, picture TEXT NOT NULL, ready TEXT NOT NULL, browser TEXT NOT NULL,
    reports INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (day, page, picture, ready, browser)
  ) WITHOUT ROWID`);
}

/** Also while the switch is off: what was counted before still has its last day. */
export function deleteOldReports(db: Database.Database, now: Date = new Date()): void {
  db.prepare(`DELETE FROM rfb_sidemaaling_daily WHERE day < ?`).run(new Date(now.getTime() - KEEP_DAYS * 86_400_000).toISOString().slice(0, 10));
}

export function recordReport(db: Database.Database, report: PageReport, userAgent: string, now: Date = new Date()): void {
  db.prepare(`INSERT INTO rfb_sidemaaling_daily (day, page, picture, ready, browser, reports) VALUES (?, ?, ?, ?, ?, 1)
    ON CONFLICT DO UPDATE SET reports = reports + 1`).run(now.toISOString().slice(0, 10), report.page, report.picture, report.ready, browserKind(userAgent));
}

export interface BrowserSummary {
  reports: number;
  picture: Partial<Record<PageReport["picture"], number>>;
  ready: Partial<Record<PageReport["ready"], number>>;
}

/** Per page and kind of browser, over whole days (UTC) from `from` up to but not including `to`. */
export function summarizeReports(db: Database.Database, from: string, to: string): Record<PageReport["page"], Partial<Record<BrowserKind, BrowserSummary>>> {
  const rows = db.prepare(`SELECT page, browser, picture, ready, SUM(reports) AS n FROM rfb_sidemaaling_daily
    WHERE day >= ? AND day < ? GROUP BY 1, 2, 3, 4 ORDER BY 1, 2, 3, 4`).all(from, to) as Array<PageReport & { browser: BrowserKind; n: number }>;
  const all: ReturnType<typeof summarizeReports> = { kjopere: {}, produsenter: {} };
  for (const { page, browser, picture, ready, n } of rows) {
    const one = (all[page][browser] ??= { reports: 0, picture: {}, ready: {} });
    one.reports += n;
    one.picture[picture] = (one.picture[picture] ?? 0) + n;
    one.ready[ready] = (one.ready[ready] ?? 0) + n;
  }
  return all;
}
