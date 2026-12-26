// ─── KPI: what the catalogue holds right now, per site ─────────────────────
// A2A dev-request 2026-12-26-kpi-dashbord-per-nettsted.
//
// State numbers from the three sites' own databases: published profiles (the
// one catalogue number, honest-count.ts), how many of them can be contacted,
// and owners. They have no history of their own, so the KPI job stores one
// value per day (kpi_snapshots). Main thread: a handful of small COUNTs.

import { getDb } from "../database/init";
import type { VerticalId } from "./analytics-service";
import { computeGardssalgOwnerCounts, computeRfbOwnerCounts } from "./admin-order-stats";
import { publicListableSql } from "./agent-visibility";
import { honestCatalogCount } from "./honest-count";

export interface CatalogNumbers {
  /** Published profiles: the number the site itself states. */
  profiler: number | null;
  /** Of those: with at least one of website, phone, e-mail or booking link. */
  kontaktbare: number | null;
  medNettside: number | null;
  medTelefon: number | null;
  medEpost: number | null;
  medBooking: number | null;
  /** Profiles taken over by their owner, test profiles left out; null where owners cannot take over. */
  eiere: number | null;
  /** Owners who take orders (rfb) or can be booked (gårdssalg). */
  eiereMedSalg: number | null;
}

const EMPTY: CatalogNumbers = {
  profiler: null, kontaktbare: null, medNettside: null, medTelefon: null, medEpost: null, medBooking: null, eiere: null, eiereMedSalg: null,
};

export interface ContactCounts { total: number; any: number; website: number; phone: number; email: number; booking: number }

const has = (col: string) => `(TRIM(COALESCE(${col}, '')) <> '')`;

/** SELECT list counting contact routes over any FROM clause. Columns are ours, never input. */
export function contactCountsSelect(c: { website: string; phone: string; email: string; booking: string | null }): string {
  const booking = c.booking ? has(c.booking) : "0";
  const [w, p, e] = [has(c.website), has(c.phone), has(c.email)];
  return `SELECT COUNT(*) AS total, COALESCE(SUM(${w}), 0) AS website, COALESCE(SUM(${p}), 0) AS phone, COALESCE(SUM(${e}), 0) AS email,
    COALESCE(SUM(${booking}), 0) AS booking, COALESCE(SUM(${w} OR ${p} OR ${e} OR ${booking}), 0) AS any`;
}

function rfbContact(): ContactCounts {
  // Same rows as countHonestRfbProducers (honest-count.ts).
  return getDb().prepare(`
    ${contactCountsSelect({ website: "k.website", phone: "k.phone", email: "k.email", booking: null })}
      FROM agents a LEFT JOIN agent_knowledge k ON k.agent_id = a.id
     WHERE a.is_active = 1 AND a.umbrella_type IS NULL AND a.is_vetted = 1 AND ${publicListableSql("a")}
  `).get() as ContactCounts;
}

function contactCounts(vertical: VerticalId): ContactCounts {
  if (vertical === "dental") return (require("./dental-store") as typeof import("./dental-store")).countHonestDentalContact();
  if (vertical === "experiences") return (require("./experience-store") as typeof import("./experience-store")).countPublishedExperienceContact();
  return rfbContact();
}

export function verticalDb(vertical: "dental" | "experiences"): ReturnType<typeof getDb> | null {
  if (process.env[vertical === "dental" ? "ENABLE_DENTAL" : "ENABLE_EXPERIENCES"] !== "1") return null;
  try {
    return (require("../database/db-factory") as typeof import("../database/db-factory")).getDb(vertical) as ReturnType<typeof getDb>;
  } catch {
    return null;
  }
}

/** Never throws: a number that cannot be read is null, never 0. */
export function readCatalogNumbers(vertical: VerticalId, now: Date = new Date()): CatalogNumbers {
  const out: CatalogNumbers = { ...EMPTY };
  if (vertical !== "rfb" && !verticalDb(vertical)) return out;
  try { out.profiler = honestCatalogCount(vertical); } catch { /* stays null */ }
  try {
    const c = contactCounts(vertical);
    // The share is only honest over the same rows as the catalogue number.
    if (out.profiler !== null && c.total === out.profiler) {
      out.kontaktbare = c.any;
      out.medNettside = c.website;
      out.medTelefon = c.phone;
      out.medEpost = c.email;
      out.medBooking = c.booking;
    }
  } catch { /* stays null */ }
  try {
    if (vertical === "rfb") {
      const o = computeRfbOwnerCounts(getDb(), now);
      out.eiere = o.tatt_over;
      out.eiereMedSalg = o.bestilling_paa;
    } else if (vertical === "experiences") {
      const o = computeGardssalgOwnerCounts(verticalDb("experiences")!, now);
      out.eiere = o.tatt_over;
      out.eiereMedSalg = o.bookbare;
    }
  } catch { /* stays null */ }
  return out;
}
