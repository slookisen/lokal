// ─── Admin: GET /admin/agents/location-coherence ────────────────────────────
//
// dev-request 2026-12-04-rfb-gamle-feil-i-sted-og-avstand, slice S1 (read-only
// audit). The September guard (extractEmbeddedPostnummer in the geocode worker)
// stops NEW location errors; rows that already carry a wrong postnummer, city
// or point stay as they are. This report lists them so S3 can fix the ones a
// public source confirms.
//
// Over active RFB producer rows it reports:
//   - postnummer_mismatch: the postnummer written in the address text differs
//     from the stored agent_knowledge.postal_code.
//   - city_mismatch: agents.city is neither the poststed nor the kommune of a
//     postnummer the row carries — the stored one, and also the one written in
//     the address text when that is a known, different postnummer (the address
//     text is the stronger signal and is what S3 sets city from). Rows with no
//     known postnummer are never flagged; they are counted separately.
//   - missing_precision: count of rows that have coordinates but no
//     agents.geo_precision (shouldSuppressDistance() lets their km figure
//     through). Count only — not listed per row.
//
// The response carries id, classes and the postnummer/city values compared.
// No contact data (email, phone, owner/person names). No network calls and no
// writes anywhere: the postnummer register is the bundled open-data file read
// by norway-postnummer.ts.

import { Router, Request, Response } from "express";
import { getDb } from "../database/init";
import { extractEmbeddedPostnummer } from "../services/agents-geocode-worker";
import {
  PLACEHOLDER_POSTNUMMER,
  poststedForPostnummer,
  resolveKommuneFromPostnummer,
} from "../services/norway-postnummer";
import { sameKommuneName } from "../services/fylke-2024-migration";

const router = Router();

function requireAdmin(req: Request, res: Response): boolean {
  const expected = process.env.ADMIN_KEY || process.env.ANALYTICS_ADMIN_KEY || "";
  if (!expected) {
    res.status(503).json({ error: "Admin not configured" });
    return false;
  }
  if (((req.headers["x-admin-key"] as string) || "") !== expected) {
    res.status(403).json({ error: "Krever X-Admin-Key header" });
    return false;
  }
  return true;
}

export type LocationCoherenceClass = "postnummer_mismatch" | "city_mismatch";

export interface LocationSignals {
  address: string | null;
  postal_code: string | null;
  city: string | null;
}

export interface LocationVerdict {
  classes: LocationCoherenceClass[];
  stored_postnummer: string | null;
  address_postnummer: string | null;
  /** Poststed + kommune for each known postnummer the city was compared with. */
  expected_city: Array<{ postnummer: string; poststed: string | null; kommune: string | null }>;
  /** "none": no stored postnummer; "unknown": stored but not in the register. */
  stored_postnummer_status: "known" | "none" | "unknown";
}

function storedPostnummer(raw: string | null): string | null {
  if (typeof raw !== "string") return null;
  const v = raw.trim();
  return v === "" || v === PLACEHOLDER_POSTNUMMER ? null : v;
}

function placeFor(pnr: string): { postnummer: string; poststed: string | null; kommune: string | null } | null {
  const poststed = poststedForPostnummer(pnr);
  const k = resolveKommuneFromPostnummer(pnr);
  const kommune = "kommune" in k ? k.kommune : null;
  if (!poststed && !kommune) return null;
  return { postnummer: pnr, poststed, kommune };
}

/** Case/diacritic-insensitive match of city against poststed or kommune. */
function cityMatchesPlace(
  city: string,
  place: { poststed: string | null; kommune: string | null },
): boolean {
  return [place.poststed, place.kommune].some((n) => !!n && sameKommuneName(city, n));
}

/** PURE (reads only the bundled register file): classify one row. */
export function classifyLocationCoherence(s: LocationSignals): LocationVerdict {
  const stored = storedPostnummer(s.postal_code);
  const embedded = extractEmbeddedPostnummer(s.address);
  const classes: LocationCoherenceClass[] = [];
  if (stored && embedded && stored !== embedded) classes.push("postnummer_mismatch");

  const storedPlace = stored ? placeFor(stored) : null;
  const status: LocationVerdict["stored_postnummer_status"] = !stored ? "none" : storedPlace ? "known" : "unknown";

  const expected: LocationVerdict["expected_city"] = [];
  if (storedPlace) expected.push(storedPlace);
  if (embedded && embedded !== stored) {
    const embeddedPlace = placeFor(embedded);
    if (embeddedPlace) expected.push(embeddedPlace);
  }

  const city = typeof s.city === "string" ? s.city.trim() : "";
  // Only judged when the row has a known stored postnummer (no stored or an
  // unknown postnummer is counted separately, never flagged).
  if (city && storedPlace && expected.some((p) => !cityMatchesPlace(city, p))) {
    classes.push("city_mismatch");
  }

  return {
    classes,
    stored_postnummer: stored,
    address_postnummer: embedded,
    expected_city: expected,
    stored_postnummer_status: status,
  };
}

interface Row {
  id: string;
  city: string | null;
  lat: number | null;
  lng: number | null;
  geo_precision: string | null;
  postal_code: string | null;
  address: string | null;
}

const ROW_LIMIT_DEFAULT = 500;
const ROW_LIMIT_MAX = 5000;

router.get("/", (req: Request, res: Response) => {
  if (!requireAdmin(req, res)) return;
  try {
    let limit = ROW_LIMIT_DEFAULT;
    if (req.query?.limit !== undefined) {
      const n = parseInt(String(req.query.limit), 10);
      if (Number.isFinite(n) && n >= 0) limit = Math.min(n, ROW_LIMIT_MAX);
    }
    const rows = getDb()
      .prepare(
        `SELECT a.id, a.city, a.lat, a.lng, a.geo_precision,
                k.postal_code, k.address
           FROM agents a
           LEFT JOIN agent_knowledge k ON k.agent_id = a.id
          WHERE COALESCE(a.vertical_id, 'rfb') = 'rfb'
            AND a.role = 'producer'
            AND a.is_active = 1
          ORDER BY a.id`,
      )
      .all() as Row[];

    const counts = {
      postnummer_mismatch: 0,
      city_mismatch: 0,
      missing_precision: 0,
      no_postnummer: 0,
      unknown_postnummer: 0,
    };
    let flaggedTotal = 0;
    const flagged: Array<Record<string, unknown>> = [];
    for (const r of rows) {
      const hasCoords = typeof r.lat === "number" && typeof r.lng === "number";
      if (hasCoords && !(typeof r.geo_precision === "string" && r.geo_precision.trim())) {
        counts.missing_precision++;
      }
      const v = classifyLocationCoherence({ address: r.address, postal_code: r.postal_code, city: r.city });
      if (v.stored_postnummer_status === "none") counts.no_postnummer++;
      else if (v.stored_postnummer_status === "unknown") counts.unknown_postnummer++;
      if (v.classes.length === 0) continue;
      for (const c of v.classes) counts[c]++;
      flaggedTotal++;
      if (flagged.length < limit) {
        flagged.push({
          id: r.id,
          classes: v.classes,
          stored_postnummer: v.stored_postnummer,
          address_postnummer: v.address_postnummer,
          city: r.city,
          expected_city: v.expected_city,
        });
      }
    }

    res.json({
      success: true,
      scanned_count: rows.length,
      counts,
      flagged_total: flaggedTotal,
      limit,
      returned: flagged.length,
      truncated: flagged.length < flaggedTotal,
      rows: flagged,
    });
  } catch (err) {
    console.error("[admin-agents] location-coherence failed:", err);
    res.status(500).json({ success: false, error: "internal error" });
  }
});

export default router;
