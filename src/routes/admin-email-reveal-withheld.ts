// ─── GET /admin/email-reveal/withheld?days=N ─────────────────────────────────
// dev-request 2026-12-26-epostvern-teller-for-avviste-visninger.
//
// How many answers had an e-mail held back by the guard, per UTC day, host and
// reason (services/email-reveal-withheld-store.ts), for the last N days
// including today (N: 1–90, default 7). Stored rows plus this process's counts
// not yet written; `writer` tells "nothing withheld" from "writes failing"
// (per process). Counts only: no IP, client id, profile id or e-mail.
//
// Requires the X-Admin-Key header (the same requireAdmin pattern as
// admin-dental-contact-form-only.ts).

import { Router, Request, Response } from "express";
import { emailRevealGuardEnabled, type EmailRevealHost } from "../services/email-reveal-guard";
import {
  emailRevealWithheldStore,
  utcDay,
  type EmailRevealWithheldReason,
  type EmailRevealWithheldRow,
} from "../services/email-reveal-withheld-store";

const HOSTS: readonly EmailRevealHost[] = ["dental", "rfb", "experiences"];
const REASONS: readonly EmailRevealWithheldReason[] = ["limit", "trap_blocked", "ccbot", "no_ip"];

function getAdminKey(): string {
  return process.env.ADMIN_KEY || process.env.ANALYTICS_ADMIN_KEY || "";
}

function requireAdmin(req: Request, res: Response): boolean {
  const expected = getAdminKey();
  if (!expected) {
    res.status(503).json({ error: "Admin not configured" });
    return false;
  }
  const provided = (req.headers["x-admin-key"] as string) || "";
  if (provided !== expected) {
    res.status(403).json({ error: "Krever X-Admin-Key header" });
    return false;
  }
  return true;
}

interface Sum { requests: number; emails_withheld: number }

function sumOf(rows: readonly EmailRevealWithheldRow[]): Sum {
  return rows.reduce<Sum>(
    (s, r) => ({ requests: s.requests + r.requests, emails_withheld: s.emails_withheld + r.emails_withheld }),
    { requests: 0, emails_withheld: 0 }
  );
}

/** Every reason, also those with nothing withheld. */
function sumsByReason(rows: readonly EmailRevealWithheldRow[]) {
  return Object.fromEntries(REASONS.map((reason) => [reason, sumOf(rows.filter((r) => r.reason === reason))]));
}

const router = Router();

router.get("/withheld", (req: Request, res: Response) => {
  res.set("Cache-Control", "no-store");
  if (!requireAdmin(req, res)) return;
  const raw = req.query.days ?? "7";
  const days = typeof raw === "string" && /^\d{1,2}$/.test(raw) ? Number(raw) : NaN;
  if (!(days >= 1 && days <= 90)) {
    res.status(400).json({ error: "days must be a whole number from 1 to 90" });
    return;
  }
  try {
    const today = Date.now();
    const from = utcDay(today - (days - 1) * 86_400_000);
    const to = utcDay(today);
    const store = emailRevealWithheldStore();
    const rows = store.read(from, to);
    res.json({
      days,
      from,
      to,
      switches: Object.fromEntries(HOSTS.map((h) => [h, emailRevealGuardEnabled(h)])),
      totals: sumOf(rows),
      by_host: Object.fromEntries(HOSTS.map((h) => {
        const own = rows.filter((r) => r.host === h);
        return [h, { ...sumOf(own), by_reason: sumsByReason(own) }];
      })),
      by_reason: sumsByReason(rows),
      rows,
      writer: store.writerStats(),
    });
  } catch {
    res.status(500).json({ error: "withheld read failed" });
  }
});

export default router;
