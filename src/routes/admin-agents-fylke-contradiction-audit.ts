// ─── Admin: GET /admin/agents/fylke-contradiction-audit ─────────────────────
//
// dev-request 2026-10-06-rfb-brreg-navnetreff-feil-adresse, Mål 1 (read-only
// revisjon). Snill Bie (Bømlo) had the address of an unrelated Brreg company
// in Fåberg written onto it through a plain name hit. Mål 3 (the guard,
// lokal#998) stops new cases; this report finds the existing ones.
//
// For every active RFB producer it resolves the fylke each place signal points
// to and lists the rows where at least two signals disagree:
//   - name_suffix: the trailing place in the name ("Snill Bie — Bømlo")
//   - city:        agents.city
//   - postal:      agent_knowledge.postal_code -> kommune -> fylke
//                  (resolveKommuneFromPostnummer(); invalid or unknown codes
//                  give no fylke)
// A row is a contradiction when at least two signals resolve and any two
// resolved ones differ; "agree" when at least two resolve and all match.
// Signals are compared strictly (fylkerStrictlyEqual(): same canonical 2024
// fylke), so sibling fylker of the 2020-2023 merged fylker (Buskerud vs
// Østfold, Vestfold vs Telemark, Troms vs Finnmark) count as a
// contradiction, and a merged legacy suffix ("— Viken") never agrees.
// Each flagged row carries the sources that delivered the address
// (agent_knowledge.auto_sources + field_provenance keys for address/postal
// code), the org.nr, the postal code, and which signals disagree, so a human
// can decide per row. Signals that cannot be resolved to a fylke are never
// counted as a contradiction; rows with fewer than two resolved signals are
// only counted (`unresolved_signal_rows`).
//
// Read-only: no writes anywhere. Fixing rows is Mål 2 and stays a separate,
// per-row, sourced step. Geocoded-point signals and the Brreg kommune for rows
// with an org.nr are not part of this slice.

import { Router, Request, Response } from "express";
import { getDb } from "../database/init";
import { cityToFylke, fylkerStrictlyEqual, normaliseFylke } from "../services/norway-fylke";
import { parseNameLocationSuffix } from "../services/location-suffix-parser";
import { resolveKommuneFromPostnummer } from "../services/norway-postnummer";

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

export interface FylkeSignals {
  name: string | null;
  city: string | null;
  postal_code?: string | null;
}

export type FylkeSignalName = "name_suffix" | "city" | "postal";

export interface FylkeVerdict {
  nameSuffixFylke: string | null;
  cityFylke: string | null;
  postalFylke: string | null;
  /**
   * "contradiction" when at least two signals resolve and any two resolved
   * ones differ; "agree" when at least two resolve and all match.
   */
  status: "contradiction" | "agree" | "unresolved";
  /** Resolved signals that disagree with at least one other resolved signal. */
  disagreeing: FylkeSignalName[];
}

function fylkeForPostal(postal: string | null | undefined): string | null {
  const v = (postal || "").trim();
  if (!/^\d{4}$/.test(v)) return null;
  const r = resolveKommuneFromPostnummer(v);
  return "fylke" in r ? r.fylke : null;
}

/** PURE: resolve each place signal to a fylke and compare. */
export function classifyFylkeSignals(s: FylkeSignals): FylkeVerdict {
  const hint = parseNameLocationSuffix(s.name).location_hint;
  const nameSuffixFylke = hint ? (cityToFylke(hint) ?? normaliseFylke(hint)) : null;
  const cityFylke = cityToFylke(s.city);
  const postalFylke = fylkeForPostal(s.postal_code);
  const resolved = ([
    ["name_suffix", nameSuffixFylke],
    ["city", cityFylke],
    ["postal", postalFylke],
  ] as Array<[FylkeSignalName, string | null]>).filter((e): e is [FylkeSignalName, string] => !!e[1]);
  const disagreeing = new Set<FylkeSignalName>();
  for (let a = 0; a < resolved.length; a++) {
    for (let b = a + 1; b < resolved.length; b++) {
      if (!fylkerStrictlyEqual(resolved[a][1], resolved[b][1])) {
        disagreeing.add(resolved[a][0]);
        disagreeing.add(resolved[b][0]);
      }
    }
  }
  const status = resolved.length < 2 ? "unresolved" : disagreeing.size > 0 ? "contradiction" : "agree";
  return {
    nameSuffixFylke,
    cityFylke,
    postalFylke,
    status,
    disagreeing: resolved.map((e) => e[0]).filter((n) => disagreeing.has(n)),
  };
}

interface Row {
  id: string;
  name: string;
  city: string | null;
  org_nr: string | null;
  postal_code: string | null;
  address: string | null;
  auto_sources: string | null;
  field_provenance: string | null;
}

const ROW_LIMIT_DEFAULT = 200;
const ROW_LIMIT_MAX = 1000;

function provenanceSources(raw: string | null, field: string): string[] {
  if (!raw) return [];
  try {
    const p = JSON.parse(raw);
    const v = p && typeof p === "object" ? (p as Record<string, unknown>)[field] : null;
    const list = Array.isArray(v) ? v : v ? [v] : [];
    return list
      .map((x) => (x && typeof x === "object" ? String((x as any).source_type ?? "") : ""))
      .filter(Boolean);
  } catch {
    return [];
  }
}

router.get("/", (req: Request, res: Response) => {
  if (!requireAdmin(req, res)) return;
  try {
    let limit = ROW_LIMIT_DEFAULT;
    if (req.query.limit !== undefined) {
      const n = parseInt(String(req.query.limit), 10);
      if (Number.isFinite(n) && n >= 1) limit = Math.min(n, ROW_LIMIT_MAX);
    }
    const rows = getDb()
      .prepare(
        `SELECT a.id, a.name, a.city, a.org_nr,
                k.postal_code, k.address, k.auto_sources, k.field_provenance
           FROM agents a
           LEFT JOIN agent_knowledge k ON k.agent_id = a.id
          WHERE COALESCE(a.vertical_id, 'rfb') = 'rfb'
            AND a.role = 'producer'
            AND a.is_active = 1`,
      )
      .all() as Row[];

    let agree = 0;
    let unresolved = 0;
    const flagged: Array<Record<string, unknown>> = [];
    let contradictionCount = 0;
    for (const r of rows) {
      const v = classifyFylkeSignals({ name: r.name, city: r.city, postal_code: r.postal_code });
      if (v.status === "agree") agree++;
      else if (v.status === "unresolved") unresolved++;
      else {
        contradictionCount++;
        if (flagged.length < limit) {
          let autoSources: unknown = [];
          try { autoSources = r.auto_sources ? JSON.parse(r.auto_sources) : []; } catch { /* keep [] */ }
          flagged.push({
            id: r.id,
            name: r.name,
            city: r.city,
            org_nr: r.org_nr,
            postal_code: r.postal_code,
            address: r.address,
            name_suffix_fylke: v.nameSuffixFylke,
            city_fylke: v.cityFylke,
            postal_fylke: v.postalFylke,
            disagreeing: v.disagreeing,
            auto_sources: autoSources,
            address_provenance: provenanceSources(r.field_provenance, "address"),
            postal_code_provenance: provenanceSources(r.field_provenance, "postal_code"),
          });
        }
      }
    }

    res.json({
      success: true,
      scanned_count: rows.length,
      agree_count: agree,
      unresolved_signal_rows: unresolved,
      contradiction_count: contradictionCount,
      returned: flagged.length,
      contradictions: flagged,
    });
  } catch (err) {
    console.error("[admin-agents] fylke-contradiction-audit failed:", err);
    res.status(500).json({ success: false, error: "internal error" });
  }
});

export default router;
